// The runtime's native library: the C libraries under some bindings (Mbed
// TLS for crypto and tls: mbedtls.ts; Brotli and Zstandard for zlib:
// brotli.ts, zstd.ts; nghttp2 for http2: http2.ts), one
// WebAssembly module built by tools/toolchain/build-node-native.sh from
// tools/toolchain/node-native/. tools/nodejs/build.mjs embeds it in the
// runtime when it is there. A process instantiates it once, on first use and
// synchronously (Node's crypto and zlib APIs are synchronous): one memory per
// process, whatever uses it, as Chromium caps a page's WebAssembly memories.
// The process's JavaScript copies bytes in and out.
//
// The library is a WALI program linked against wali-musl: its _start runs
// musl's start-up and returns through exit(). Its memory, clock and process
// calls (anonymous mmap for malloc, the clock for certificate validity) are
// served here; the file calls of SQLite's unix VFS go to the kernel through
// the WALI layer on the library's memory (KERNEL_CALLS), so its files and
// fcntl locks are the box's, as in a WebAssembly process. Its locks belong
// to this thread (fs/locks.ts in the kernel): every thread of the process
// has its own library, and with it its own SQLite. PSA's entropy comes from
// the host's crypto.getRandomValues (env.random). Its other imports from
// "env" are callbacks into a binding (nghttp2's h2cb_*, SQLite's sqcb_*),
// which the binding registers with setCallbacks().

import { K } from '../../shared/kcalls.ts';
import { Mem } from '../../runtime/mem.ts';
import { createWaliSyscalls, type WaliImpl } from '../../runtime/wali/syscalls.ts';
import type { Runtime } from '../runtime.ts';
import { encodeString } from './buffer.ts';

/** The library (base64) when the runtime was built with it; null otherwise. */
declare const NODE_NATIVE_WASM: string | null;

const ENOMEM = -12;
const ENOTTY = -25;
const ENOSYS = -38;
const MAP_FAILED = -1;

type Fn = (...args: number[]) => number;

/** The library: its exports and memory, and copying in and out. */
export class Lib {
  readonly x: Record<string, Fn>;
  private readonly memory: WebAssembly.Memory;

  constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as Record<string, Fn>;
    this.memory = instance.exports.memory as WebAssembly.Memory;
  }

  u8(): Uint8Array {
    return new Uint8Array(this.memory.buffer);
  }

  /** Copies `data` into the library's memory; free it with free(). NUL-terminates strings. */
  put(data: Uint8Array | string | null): number {
    if (data === null) return 0;
    const bytes = typeof data === 'string' ? encodeString(`${data}\0`, 1) : data;
    const p = this.alloc(bytes.length);
    this.u8().set(bytes, p);
    return p;
  }

  alloc(n: number): number {
    const p = this.x.native_alloc(n);
    if (!p) throw new RangeError('native library: out of memory');
    return p;
  }

  free(...ptrs: number[]): void {
    for (const p of ptrs) if (p) this.x.native_free(p);
  }

  take(p: number, len: number): Uint8Array {
    return this.u8().slice(p, p + len);
  }

  cstr(p: number): string {
    if (!p) return '';
    const u8 = this.u8();
    let end = p;
    while (u8[end]) end++;
    let s = '';
    for (let i = p; i < end; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  /**
   * Calls `fn` with `inputs` copied in and an output buffer of `outSize`
   * bytes; fn returns a length or a negative error. Returns the output.
   */
  run(inputs: (Uint8Array | string | null)[], outSize: number, fn: (ptrs: number[], out: number) => number): Uint8Array | number {
    const ptrs = inputs.map((b) => this.put(b));
    const out = outSize > 0 ? this.alloc(outSize) : 0;
    try {
      const r = fn(ptrs, out);
      return r < 0 ? r : this.take(out, r);
    } finally {
      this.free(out, ...ptrs);
    }
  }
}

/** Thrown by the library's exit (end of its start-up). */
const EXIT = { exit: true };

/** The system calls SQLite's unix VFS makes (os_unix.c), which the kernel serves. */
const KERNEL_CALLS = (
  'open openat close read write writev pread64 pwrite64 lseek stat lstat fstat newfstatat access faccessat ' +
  'readlink readlinkat mkdir rmdir unlink unlinkat fchmod chmod fchown chown fsync fdatasync ftruncate fcntl getcwd ' +
  'geteuid getuid utimensat utimes futimesat'
).split(' ');

/** The WALI layer of a WebAssembly process (runtime/wali/syscalls.ts) on the library's memory: its file calls. */
function kernelCalls(rt: Runtime, mem: () => WebAssembly.Memory): Record<string, WaliImpl> {
  let impl: Record<string, WaliImpl> | null = null;
  let view: Mem;
  const no = (): never => {
    throw new Error('native library: unsupported system call');
  };
  const sys = rt.sys;
  const layer = (): Record<string, WaliImpl> => {
    if (!impl) {
      view = new Mem(mem());
      impl = createWaliSyscalls({
        mem: view,
        // The file calls of SQLite's VFS (KERNEL_CALLS) neither sleep nor wait in the process.
        sys: { call: sys.call.bind(sys), realtime: sys.realtime, signalPending: () => sys.signalPending(), sleep: no, enterWait: no, leaveWait: no },
        pid: rt.ctx.pid,
        tid: rt.ctx.tid,
        argv: [],
        envFile: '',
        bootTime: rt.ctx.bootTime,
        cpuCount: rt.ctx.cpuCount,
        exit: no,
        exitThread: no,
        execUnwind: no,
        fork: no,
        setjmp: no,
        longjmp: no,
        log: () => {},
        hasFunction: () => false,
        threadLocks: true,
      });
    }
    view.refresh();
    return impl;
  };
  const out: Record<string, WaliImpl> = {};
  for (const name of KERNEL_CALLS) out[`SYS_${name}`] = (...a) => layer()[`SYS_${name}`](...a);
  return out;
}

/** System calls the library makes, on its own memory. */
function wali(rt: Runtime, mem: () => WebAssembly.Memory): Record<string, (...a: (number | bigint)[]) => number | bigint> {
  // Anonymous mappings: carved from the end of memory; freed ranges are reused (first fit).
  let top = -1;
  const holes: [number, number][] = [];
  const PAGE = 4096;
  const mmap = (len: number): number => {
    len = Math.ceil(len / PAGE) * PAGE;
    for (let i = 0; i < holes.length; i++) {
      const [at, size] = holes[i];
      if (size < len) continue;
      if (size === len) holes.splice(i, 1);
      else holes[i] = [at + len, size - len];
      new Uint8Array(mem().buffer, at, len).fill(0);
      return at;
    }
    const m = mem();
    if (top < 0) top = m.buffer.byteLength;
    const at = top;
    const need = at + len - m.buffer.byteLength;
    if (need > 0) {
      // The kernel counts this memory as the process's, and may refuse it (a memory limit).
      if (held(rt, m.buffer.byteLength + Math.ceil(need / 65536) * 65536) < 0) return ENOMEM;
      try {
        m.grow(Math.ceil(need / 65536));
      } catch {
        return ENOMEM;
      }
    }
    top += len;
    return at;
  };
  const munmap = (at: number, len: number): number => {
    holes.push([at, Math.ceil(len / PAGE) * PAGE]);
    return 0;
  };
  const exit = (): never => {
    throw EXIT;
  };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const sleep = (req: number): number => {
    const v = new DataView(mem().buffer);
    const ms = Number(v.getBigInt64(req, true)) * 1000 + Number(v.getBigInt64(req + 8, true)) / 1e6;
    Atomics.wait(pause, 0, 0, ms);
    return 0;
  };
  const sys: Record<string, (...a: number[]) => number> = {
    SYS_brk: () => 0,
    SYS_mmap: (_addr, len, _prot, flags) => (flags & 0x20 /* MAP_ANONYMOUS */ ? mmap(len) : MAP_FAILED),
    SYS_munmap: munmap,
    SYS_mremap: () => ENOMEM,
    SYS_madvise: () => 0,
    SYS_mprotect: () => 0,
    SYS_clock_gettime: (clock, ts) => {
      const ms = clock === 0 ? rt.sys.realtime.now() : rt.host.now();
      const v = new DataView(mem().buffer);
      v.setBigInt64(ts, BigInt(Math.floor(ms / 1000)), true);
      v.setBigInt64(ts + 8, BigInt(Math.floor((ms % 1000) * 1e6)), true);
      return 0;
    },
    // SQLite's clock (unixCurrentTimeInt64).
    SYS_gettimeofday: (tv) => {
      const ms = rt.sys.realtime.now();
      const v = new DataView(mem().buffer);
      v.setBigInt64(tv, BigInt(Math.floor(ms / 1000)), true);
      v.setBigInt64(tv + 8, BigInt(Math.floor((ms % 1000) * 1000)), true);
      return 0;
    },
    SYS_getpid: () => rt.ctx?.pid ?? 1,
    // SQLite's busy handler: the thread waits, as in Node (the kernel is not involved).
    SYS_nanosleep: (req) => sleep(req),
    SYS_clock_nanosleep: (_clock, flags, req) => (flags & 1 /* TIMER_ABSTIME */ ? ENOSYS : sleep(req)),
    SYS_ioctl: () => ENOTTY,
    SYS_set_tid_address: () => 1,
    SYS_rt_sigprocmask: () => 0,
    SYS_exit: exit,
    SYS_exit_group: exit,
    ...kernelCalls(rt, mem),
  };
  const aux: Record<string, (...a: number[]) => number> = {
    __init: () => 0,
    __deinit: () => 0,
    __proc_exit: exit,
    __cl_get_argc: () => 0,
    __cl_get_argv_len: () => 0,
    __cl_copy_argv: () => -1,
    __get_init_envfile: () => 0,
  };
  const out: Record<string, (...a: (number | bigint)[]) => number | bigint> = {};
  for (const [name, f] of Object.entries(sys)) out[name] = (...a) => BigInt(f(...a.map(Number)));
  for (const [name, f] of Object.entries(aux)) out[name] = (...a) => f(...a.map(Number));
  return out;
}

let lib: Lib | null = null;
/** The library's callbacks into bindings (imports of module "env"), by name. */
const callbacks: Record<string, Fn> = {};

/** Registers callbacks the library makes into a binding (it may be instantiated before the binding loads). */
export function setCallbacks(fns: Record<string, Fn>): void {
  Object.assign(callbacks, fns);
}

/** The SQLite release in the library (build-node-native.sh): process.versions.sqlite. */
export const SQLITE_VERSION = '3.54.1';

/** Whether this runtime was built with the library. */
export function haveNative(): boolean {
  return typeof NODE_NATIVE_WASM === 'string';
}

/** Tells the kernel the library's memory is about to be `bytes` (kernel/limits.ts); negative: refused. */
function held(rt: Runtime, bytes: number): number {
  // (A runtime without a kernel, as the unit tests make one, has nothing to tell.)
  if (typeof rt.sys?.call !== 'function') return 0;
  const r = rt.sys.call(K.memory_held, bytes);
  return typeof r === 'number' ? r : 0;
}

/** The library, instantiated on first use; throws where the runtime was built without it. */
export function native(rt: Runtime): Lib {
  if (lib) return lib;
  if (!haveNative()) {
    throw Object.assign(new Error('this Node.js runtime was built without its native library (tools/toolchain/build-node-native.sh)'), {
      code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
    });
  }
  const module = new WebAssembly.Module(encodeString(NODE_NATIVE_WASM as string, 2) as Uint8Array<ArrayBuffer>);
  let memory: WebAssembly.Memory | null = null;
  const imports: Record<string, Record<string, unknown>> = {
    env: {
      // The memory is shared, and browsers fill only unshared views.
      random: (p: number, len: number) => {
        const tmp = new Uint8Array(len);
        for (let at = 0; at < len; at += 65536) rt.host.getRandomValues(tmp.subarray(at, Math.min(len, at + 65536)));
        new Uint8Array(memory!.buffer).set(tmp, p);
      },
    },
  };
  const calls = wali(rt, () => memory!);
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.module === 'env' && !(imp.name in imports.env)) {
      const name = imp.name;
      imports.env[name] = (...a: number[]) => callbacks[name](...a);
    }
    if (imp.module !== 'wali') continue;
    imports.wali ??= {};
    imports.wali[imp.name] = calls[imp.name] ?? (imp.name.startsWith('SYS_') ? () => BigInt(ENOSYS) : () => ENOSYS);
  }
  const instance = new WebAssembly.Instance(module, imports as WebAssembly.Imports);
  memory = instance.exports.memory as WebAssembly.Memory;
  if (held(rt, memory.buffer.byteLength) < 0) throw new RangeError('native library: out of memory (a memory limit)');
  try {
    (instance.exports._start as () => void)();
  } catch (e) {
    if (e !== EXIT) throw e;
  }
  lib = new Lib(instance);
  return lib;
}
