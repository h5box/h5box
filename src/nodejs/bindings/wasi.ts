// The wasi binding (node_wasi.cc over uvwasi): WASI preview1 for node:wasi,
// as kernel calls. The calls themselves are src/shared/wasi.ts, which the
// WASI programs the kernel runs itself use too; here is what is uvwasi's and
// Node's alone. It follows uvwasi (MIT licence, Copyright (c) 2019 Colin
// Ihrig and Contributors), whose notice tools/nodejs/build.mjs puts in the
// runtime's header.
//
// Like uvwasi, an instance keeps its own descriptor table: WASI descriptor ->
// a descriptor of this process with a type, rights and paths. Stdio maps to
// the descriptors the options name (not duplicated, as in uvwasi); each
// preopen opens its directory. Paths are resolved the way uvwasi does it: the
// path is normalized against the descriptor's mapped path, must stay inside
// it, is rewritten onto the descriptor's real path, and the last component's
// symbolic links are followed in the same way when the lookup flags say so;
// the call then goes to the kernel with that absolute path.
//
// Every function blocks the calling thread until it is done, as in Node:
// poll_oneoff sleeps in Atomics.wait or the kernel's poll. Values that do not
// fit the binding's type checks (count, uint32 as a number, 64-bit values as
// BigInts) get EINVAL, as the C++ slow path gives them.

import { Mem } from '../../runtime/mem.ts';
import * as A from '../../shared/abi.ts';
import { E } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import {
  LOOKUP_SYMLINK_FOLLOW,
  RIGHTS_ALL,
  RIGHTS_DIRECTORY_BASE,
  RIGHTS_DIRECTORY_INHERITING,
  RIGHTS_SOCKET_BASE,
  WasiState,
  createWasi,
  werr,
  type Wasi,
  type WasiFdstat,
  type WasiTable,
} from '../../shared/wasi.ts';
import * as W from '../../shared/wasi-types/errno.ts';
import * as FT from '../../shared/wasi-types/filetype.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import type { Sys } from '../sys.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { realpathOf } from './fs.ts';

const MAX_SYMLINK_FOLLOWS = 32;

// --- paths (path_resolver.c) ---------------------------------------------------------------------

/** uvwasi__normalize_path. */
export function normalizePath(path: string): string {
  const absolute = path.startsWith('/');
  let out = '';
  const parts = path.split('/');
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    if (cur === '') {
      if (out === '' && i < parts.length - 1 && absolute) out = '/';
    } else if (cur === '.') {
      // Consumed.
    } else if (cur === '..') {
      const last = Math.max(out.lastIndexOf('/'), 0);
      if (out === '' || out === '..' || (last === out.length - 3 && out.endsWith('/..'))) {
        out += out !== '' && !out.endsWith('/') ? '/..' : '..';
      } else {
        out = last === 0 && out[0] === '/' ? '/' : out.slice(0, last);
      }
    } else {
      out += out !== '' && !out.endsWith('/') ? `/${cur}` : cur;
    }
  }
  if (out === '') out = absolute ? '/' : '.';
  if (path.endsWith('/') && !out.endsWith('/')) out += '/';
  return out;
}

/** uvwasi__is_path_sandboxed: does `path` stay inside the descriptor's (normalized) path? */
function sandboxed(path: string, fdPath: string): boolean {
  if (fdPath.startsWith('/')) return path.startsWith(fdPath);
  if (fdPath === '.' || fdPath === './') return !(path === '..' || path.startsWith('../'));
  if (!path.startsWith(fdPath)) return false;
  let rest = path.slice(fdPath.length);
  if (rest.length < 2) return true;
  if (rest[0] === '/') rest = rest.slice(1);
  return !(rest === '..' || rest.startsWith('../'));
}

interface Entry {
  /** The WASI descriptor. */
  id: number;
  /** The process's descriptor. */
  fd: number;
  /** What the program sees (fd_prestat_dir_name), normalized for resolving paths, and where it really is. */
  path: string;
  norm: string;
  real: string;
  type: number;
  base: number;
  inheriting: number;
  preopen: boolean;
}


/** An instance's descriptors: uvwasi's fd table, with its rights and its paths. */
class Table implements WasiTable {
  readonly entries: (Entry | null)[] = [];
  private readonly sys: Sys;
  private readonly wasi: Wasi;

  constructor(sys: Sys, wasi: Wasi) {
    this.sys = sys;
    this.wasi = wasi;
  }

  /** uvwasi_fd_table_insert: the lowest free slot. */
  insert(e: Omit<Entry, 'id' | 'norm'>): Entry {
    let id = this.entries.indexOf(null);
    if (id < 0) id = this.entries.length;
    const entry: Entry = { ...e, id, norm: e.type === FT.SOCKET_STREAM && !e.path ? '' : normalizePath(e.path) };
    this.entries[id] = entry;
    return entry;
  }

  /** uvwasi_fd_table_get: the entry, EBADF, or ENOTCAPABLE without the rights asked for. */
  private get(id: number, base: number, inheriting = 0n): Entry | number {
    const e = this.entries[id];
    if (!e) return W.BADF;
    if ((~e.base & base) !== 0 || (inheriting & ~BigInt(e.inheriting)) !== 0n) return W.NOTCAPABLE;
    return e;
  }

  fd(id: number, base: number, inheriting = 0n): number {
    const e = this.get(id, base, inheriting);
    return typeof e === 'number' ? -e : e.fd;
  }

  /** uvwasi_fd_fdstat_get: the flags are fcntl's, as they are. */
  fdstat(id: number): WasiFdstat | number {
    const e = this.get(id, 0);
    if (typeof e === 'number') return e;
    const flags = this.sys.n(K.fcntl, e.fd, A.F_GETFL, 0);
    if (flags < 0) return werr(flags);
    return { type: e.type, flags: flags & 0xffff, base: e.base, inheriting: e.inheriting };
  }

  setRights(id: number, base: bigint, inheriting: bigint): number {
    const e = this.get(id, 0);
    if (typeof e === 'number') return e;
    if ((base | BigInt(e.base)) > BigInt(e.base) || (inheriting | BigInt(e.inheriting)) > BigInt(e.inheriting)) return W.NOTCAPABLE;
    e.base = Number(base);
    e.inheriting = Number(inheriting);
    return W.SUCCESS;
  }

  preopen(id: number): string | null {
    const e = this.entries[id];
    return e && e.preopen ? e.path : null;
  }

  /** uvwasi__resolve_path: the absolute path in the box, or a WASI errno. */
  resolve(id: number, path: string, flags: number): [number, string] | number {
    const fd = this.entries[id]!;
    if (path.startsWith('/')) return W.NOTCAPABLE;
    let input = path;
    let host = '';
    for (let follows = 0; ; ) {
      if (input.indexOf('\0') >= 0) return W.INVAL;
      const normalized = normalizePath(input.startsWith('/') ? input : `${fd.norm}/${input}`);
      if (!sandboxed(normalized, fd.norm)) return W.NOTCAPABLE;
      // uvwasi__resolve_path_to_host.
      const fake = fd.norm === '.' || fd.norm === './' ? 0 : fd.norm.length;
      const stripped = normalized.slice(fake);
      host = fd.real;
      if (stripped.length > 1 || (stripped.length === 1 && stripped !== '/')) host += stripped[0] === '/' ? stripped : `/${stripped}`;
      if ((flags & LOOKUP_SYMLINK_FOLLOW) === 0) return [A.AT_FDCWD, host];
      const target = this.sys.call(K.readlinkat, A.AT_FDCWD, host);
      if (typeof target === 'number') return target === -E.INVAL || target === -E.NOENT ? [A.AT_FDCWD, host] : werr(target);
      if (++follows >= MAX_SYMLINK_FOLLOWS) return W.LOOP;
      input = (target as string).startsWith('/') ? (target as string) : `${normalized}/../${target}`;
    }
  }

  /** uvwasi_path_symlink: no absolute targets, and the target must resolve inside the sandbox too, though it is stored as given. */
  target(id: number, target: string, arg: string | number): number {
    if (target.startsWith('/')) return W.PERM;
    if (typeof arg === 'number') return arg;
    const r = this.resolve(id, arg, 0);
    return typeof r === 'number' ? r : W.SUCCESS;
  }

  /** uvwasi_fd_readdir opens the directory by its path. */
  dir(id: number): [number, string] {
    return [A.AT_FDCWD, this.entries[id]!.real];
  }

  add(fd: number, opened?: { path: string; wantDir: boolean; accmode: number; base: bigint; inheriting: bigint }): number {
    if (!opened) return this.insert({ fd, path: '', real: '', type: FT.SOCKET_STREAM, base: RIGHTS_SOCKET_BASE, inheriting: RIGHTS_ALL, preopen: false }).id;
    const type = this.wasi.typeOf(fd);
    if (type < 0) return type;
    if (type !== FT.DIRECTORY && (opened.wantDir || opened.path.endsWith('/'))) return -W.NOTDIR;
    const [maxBase, maxInheriting] = this.wasi.rightsOf(fd, opened.accmode, type);
    return this.insert({
      fd,
      path: opened.path,
      real: opened.path,
      type,
      base: Number(opened.base & BigInt(maxBase)),
      inheriting: Number(opened.inheriting & BigInt(maxInheriting)),
      preopen: false,
    }).id;
  }

  closing(id: number): void {
    this.entries[id] = null;
  }

  renumber(from: number, to: number): number {
    // uvwasi_fd_table_renumber: the same number is done before it is looked at.
    if (from === to) return W.SUCCESS;
    const src = this.entries[from];
    const dst = this.entries[to];
    if (!src || !dst) return W.BADF;
    const r = this.sys.n(K.close, dst.fd);
    if (r < 0) return werr(r);
    this.entries[to] = src;
    src.id = to;
    this.entries[from] = null;
    return W.SUCCESS;
  }
}

export function createWasiBinding(rt: Runtime): Binding {
  const { sys, host } = rt;
  const states = new WeakMap<object, WasiState>();
  const started = host.now();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const wasi = createWasi({
    call: (nr, ...args) => sys.call(nr, ...args),
    realtime: () => sys.realtime.now(),
    monotonic: () => host.timeOrigin + host.now() - rt.ctx.bootTime,
    cputime: () => host.now() - started,
    random: (bytes) => void host.getRandomValues(bytes),
    sleep: (ms) => void Atomics.wait(sleeper, 0, 0, ms),
    decode: utf8Decode,
    encode: utf8Encode,
    raise: (signal) => sys.call(K.kill, rt.ctx.pid, signal),
  }, true);

  /** One preview1 function: argument checks of WasiFunction::SlowCallback, then the call. */
  const methods: Record<string, (...args: unknown[]) => number | void> = {};
  for (const [name, [sig, impl]] of Object.entries(wasi.functions)) {
    const count = sig.length;
    methods[name] = function (this: object, ...args: unknown[]): number | void {
      const st = states.get(this);
      if (!st) return W.INVAL;
      if (args.length !== count) return W.INVAL;
      for (let i = 0; i < count; i++) {
        const a = args[i];
        if (sig.charCodeAt(i) === 105 /* i */) {
          if (typeof a !== 'number') return W.INVAL;
          args[i] = a >>> 0;
        } else if (typeof a !== 'bigint') return W.INVAL;
      }
      if (!st.views()) throw Object.assign(new Error('wasi.start() has not been called'), { code: 'ERR_WASI_NOT_STARTED' });
      return impl(st, ...args);
    };
  }

  /** The WASI class: `new WASI(args, env, preopens, stdio)` (WASI::New). */
  function WASI(this: AnyObject, args: string[], env: string[], preopens: string[], stdio: number[]): void {
    if (!new.target) throw new TypeError("Class constructor WASI cannot be invoked without 'new'");
    const table = new Table(sys, wasi);
    const st = new WasiState(table);
    st.argv = args.map((a) => utf8Encode(String(a)));
    st.env = env.map((a) => utf8Encode(String(a)));
    const fail = (errno: number, syscall: string): never => {
      const name = Object.keys(W).find((key) => W[key as keyof typeof W] === errno);
      const code = name ? `UVWASI_E${name}` : 'UVWASI_UNKNOWN_ERROR';
      throw Object.assign(new Error(`${code}, ${syscall}`), { errno, code, syscall });
    };
    // Stdio: the descriptors themselves (uvwasi__insert_stdio).
    for (const fd of stdio.map((x) => x | 0)) {
      const type = wasi.typeOf(fd);
      if (type < 0 || type === FT.UNKNOWN) fail(type < 0 ? -type : W.INVAL, 'uvwasi_init');
      const [base, inheriting] = wasi.rightsOf(fd, A.O_RDWR, type);
      table.insert({ fd, path: '<stdio>', real: '<stdio>', type, base, inheriting, preopen: false });
    }
    for (let i = 0; i < preopens.length; i += 2) {
      const real = realpathOf(sys, String(preopens[i + 1]));
      if (typeof real === 'number') fail(werr(real), 'uvwasi_init');
      const fd = sys.n(K.openat, A.AT_FDCWD, real as string, A.O_RDONLY | A.O_CLOEXEC, 0o666);
      if (fd < 0) fail(werr(fd), 'uvwasi_init');
      const type = wasi.typeOf(fd);
      if (type !== FT.DIRECTORY) {
        sys.call(K.close, fd);
        fail(type < 0 ? -type : W.NOTDIR, 'uvwasi_init');
      }
      table.insert({ fd, path: String(preopens[i]), real: real as string, type, base: RIGHTS_DIRECTORY_BASE, inheriting: RIGHTS_DIRECTORY_INHERITING, preopen: true });
    }
    states.set(this, st);
    // WASI::_SetMemory, an own property (lib/wasi.js takes it off the import object).
    this._setMemory = function (this: object, memory: unknown): void {
      const s = states.get(this);
      if (!s) return;
      if (!(memory instanceof WebAssembly.Memory)) {
        throw Object.assign(new TypeError('"instance.exports.memory" property must be a WebAssembly.Memory object'), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      s.mem = new Mem(memory);
    };
  }
  // The functions are enumerable prototype properties, as a FunctionTemplate's are: lib/wasi.js binds each with for-in.
  for (const [name, fn] of Object.entries(methods)) {
    Object.defineProperty(fn, 'name', { value: name });
    WASI.prototype[name] = fn;
  }
  return { WASI };
}
