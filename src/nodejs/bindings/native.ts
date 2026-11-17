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
// musl's start-up and returns through exit(). The few system calls it makes
// (anonymous mmap for malloc, the clock for certificate validity) are served
// here, not by the kernel: the library never touches the box. PSA's entropy
// comes from the host's crypto.getRandomValues (env.random). Its other
// imports from "env" are callbacks into a binding (nghttp2's, h2cb_*), which
// the binding registers with setCallbacks().

import type { Runtime } from '../runtime.ts';
import { encodeString } from './buffer.ts';

/** The library (base64) when the runtime was built with it; null otherwise. */
declare const NODE_NATIVE_WASM: string | null;

const ENOENT = -2;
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
    SYS_open: () => ENOENT,
    SYS_close: () => 0,
    SYS_fcntl: () => 0,
    SYS_ioctl: () => ENOTTY,
    SYS_set_tid_address: () => 1,
    SYS_rt_sigprocmask: () => 0,
    SYS_getpid: () => 1,
    SYS_exit: exit,
    SYS_exit_group: exit,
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

/** Whether this runtime was built with the library. */
export function haveNative(): boolean {
  return typeof NODE_NATIVE_WASM === 'string';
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
  try {
    (instance.exports._start as () => void)();
  } catch (e) {
    if (e !== EXIT) throw e;
  }
  lib = new Lib(instance);
  return lib;
}
