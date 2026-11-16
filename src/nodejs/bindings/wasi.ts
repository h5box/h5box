// The wasi binding (node_wasi.cc over uvwasi): WASI preview1 for node:wasi,
// as kernel calls. It follows uvwasi (MIT licence, Copyright (c) 2019 Colin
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

import * as A from '../../shared/abi.ts';
import { E } from '../../shared/errno.ts';
import type { KDirent, KStat } from '../../shared/kcalls.ts';
import { K } from '../../shared/kcalls.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { realpathOf } from './fs.ts';

// --- WASI constants (wasi_types.h) ---------------------------------------------------------------

const ERRNO_NAMES = [
  'ESUCCESS', 'E2BIG', 'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EAGAIN', 'EALREADY', 'EBADF',
  'EBADMSG', 'EBUSY', 'ECANCELED', 'ECHILD', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EDEADLK',
  'EDESTADDRREQ', 'EDOM', 'EDQUOT', 'EEXIST', 'EFAULT', 'EFBIG', 'EHOSTUNREACH', 'EIDRM', 'EILSEQ', 'EINPROGRESS',
  'EINTR', 'EINVAL', 'EIO', 'EISCONN', 'EISDIR', 'ELOOP', 'EMFILE', 'EMLINK', 'EMSGSIZE', 'EMULTIHOP',
  'ENAMETOOLONG', 'ENETDOWN', 'ENETRESET', 'ENETUNREACH', 'ENFILE', 'ENOBUFS', 'ENODEV', 'ENOENT', 'ENOEXEC',
  'ENOLCK', 'ENOLINK', 'ENOMEM', 'ENOMSG', 'ENOPROTOOPT', 'ENOSPC', 'ENOSYS', 'ENOTCONN', 'ENOTDIR', 'ENOTEMPTY',
  'ENOTRECOVERABLE', 'ENOTSOCK', 'ENOTSUP', 'ENOTTY', 'ENXIO', 'EOVERFLOW', 'EOWNERDEAD', 'EPERM', 'EPIPE',
  'EPROTO', 'EPROTONOSUPPORT', 'EPROTOTYPE', 'ERANGE', 'EROFS', 'ESPIPE', 'ESRCH', 'ESTALE', 'ETIMEDOUT',
  'ETXTBSY', 'EXDEV', 'ENOTCAPABLE',
];
const W = Object.fromEntries(ERRNO_NAMES.map((name, i) => [name.slice(1), i])) as Record<string, number>;

/** Linux errno -> WASI errno, for the codes uvwasi__translate_uv_error knows; the rest are ENOSYS. */
const FROM_LINUX: Record<number, number> = {
  7: W['2BIG'], 13: W.ACCES, 98: W.ADDRINUSE, 99: W.ADDRNOTAVAIL, 97: W.AFNOSUPPORT, 11: W.AGAIN, 114: W.ALREADY,
  9: W.BADF, 16: W.BUSY, 125: W.CANCELED, 103: W.CONNABORTED, 111: W.CONNREFUSED, 104: W.CONNRESET,
  89: W.DESTADDRREQ, 17: W.EXIST, 14: W.FAULT, 27: W.FBIG, 113: W.HOSTUNREACH, 4: W.INTR, 22: W.INVAL, 5: W.IO,
  106: W.ISCONN, 21: W.ISDIR, 40: W.LOOP, 24: W.MFILE, 31: W.MLINK, 90: W.MSGSIZE, 36: W.NAMETOOLONG,
  100: W.NETDOWN, 101: W.NETUNREACH, 23: W.NFILE, 105: W.NOBUFS, 19: W.NODEV, 2: W.NOENT, 12: W.NOMEM,
  92: W.NOPROTOOPT, 28: W.NOSPC, 38: W.NOSYS, 107: W.NOTCONN, 20: W.NOTDIR, 39: W.NOTEMPTY, 88: W.NOTSOCK,
  95: W.NOTSUP, 6: W.NXIO, 1: W.PERM, 32: W.PIPE, 71: W.PROTO, 93: W.PROTONOSUPPORT, 91: W.PROTOTYPE,
  34: W.RANGE, 30: W.ROFS, 29: W.SPIPE, 3: W.SRCH, 110: W.TIMEDOUT, 26: W.TXTBSY, 18: W.XDEV,
};
/** A kernel result's errno (negative) as a WASI errno. */
const werr = (r: number): number => FROM_LINUX[-r] ?? W.NOSYS;

const FT = { UNKNOWN: 0, BLOCK_DEVICE: 1, CHARACTER_DEVICE: 2, DIRECTORY: 3, REGULAR_FILE: 4, SOCKET_DGRAM: 5, SOCKET_STREAM: 6, SYMBOLIC_LINK: 7 };

const R = {
  FD_DATASYNC: 1 << 0, FD_READ: 1 << 1, FD_SEEK: 1 << 2, FD_FDSTAT_SET_FLAGS: 1 << 3, FD_SYNC: 1 << 4,
  FD_TELL: 1 << 5, FD_WRITE: 1 << 6, FD_ADVISE: 1 << 7, FD_ALLOCATE: 1 << 8, PATH_CREATE_DIRECTORY: 1 << 9,
  PATH_CREATE_FILE: 1 << 10, PATH_LINK_SOURCE: 1 << 11, PATH_LINK_TARGET: 1 << 12, PATH_OPEN: 1 << 13,
  FD_READDIR: 1 << 14, PATH_READLINK: 1 << 15, PATH_RENAME_SOURCE: 1 << 16, PATH_RENAME_TARGET: 1 << 17,
  PATH_FILESTAT_GET: 1 << 18, PATH_FILESTAT_SET_SIZE: 1 << 19, PATH_FILESTAT_SET_TIMES: 1 << 20,
  FD_FILESTAT_GET: 1 << 21, FD_FILESTAT_SET_SIZE: 1 << 22, FD_FILESTAT_SET_TIMES: 1 << 23, PATH_SYMLINK: 1 << 24,
  PATH_REMOVE_DIRECTORY: 1 << 25, PATH_UNLINK_FILE: 1 << 26, POLL_FD_READWRITE: 1 << 27, SOCK_SHUTDOWN: 1 << 28,
  SOCK_ACCEPT: 1 << 29,
};
// wasi_rights.h
const RIGHTS_ALL = (1 << 30) - 1;
const RIGHTS_REGULAR_FILE_BASE =
  R.FD_DATASYNC | R.FD_READ | R.FD_SEEK | R.FD_FDSTAT_SET_FLAGS | R.FD_SYNC | R.FD_TELL | R.FD_WRITE | R.FD_ADVISE |
  R.FD_ALLOCATE | R.FD_FILESTAT_GET | R.FD_FILESTAT_SET_SIZE | R.FD_FILESTAT_SET_TIMES | R.POLL_FD_READWRITE;
const RIGHTS_DIRECTORY_BASE =
  R.FD_FDSTAT_SET_FLAGS | R.FD_SYNC | R.FD_ADVISE | R.PATH_CREATE_DIRECTORY | R.PATH_CREATE_FILE |
  R.PATH_LINK_SOURCE | R.PATH_LINK_TARGET | R.PATH_OPEN | R.FD_READDIR | R.PATH_READLINK | R.PATH_RENAME_SOURCE |
  R.PATH_RENAME_TARGET | R.PATH_FILESTAT_GET | R.PATH_FILESTAT_SET_SIZE | R.PATH_FILESTAT_SET_TIMES |
  R.FD_FILESTAT_GET | R.FD_FILESTAT_SET_TIMES | R.PATH_SYMLINK | R.PATH_UNLINK_FILE | R.PATH_REMOVE_DIRECTORY |
  R.POLL_FD_READWRITE;
const RIGHTS_DIRECTORY_INHERITING = RIGHTS_DIRECTORY_BASE | RIGHTS_REGULAR_FILE_BASE;
const RIGHTS_SOCKET_BASE =
  R.FD_READ | R.FD_FDSTAT_SET_FLAGS | R.FD_WRITE | R.FD_FILESTAT_GET | R.POLL_FD_READWRITE | R.SOCK_SHUTDOWN | R.SOCK_ACCEPT;
const RIGHTS_TTY_BASE = R.FD_READ | R.FD_FDSTAT_SET_FLAGS | R.FD_WRITE | R.FD_FILESTAT_GET | R.POLL_FD_READWRITE;

const O = { CREAT: 1, DIRECTORY: 2, EXCL: 4, TRUNC: 8 };
const FDFLAG = { APPEND: 1, DSYNC: 2, NONBLOCK: 4, RSYNC: 8, SYNC: 16 };
const FST = { ATIM: 1, ATIM_NOW: 2, MTIM: 4, MTIM_NOW: 8 };
const LOOKUP_SYMLINK_FOLLOW = 1;
const EVENTTYPE = { CLOCK: 0, FD_READ: 1, FD_WRITE: 2 };
const SUBSCRIPTION_CLOCK_ABSTIME = 1;
const EVENT_FD_READWRITE_HANGUP = 1;
const CLOCK = { REALTIME: 0, MONOTONIC: 1, PROCESS_CPUTIME_ID: 2, THREAD_CPUTIME_ID: 3 };
const SIZE = { iovec: 8, dirent: 24, fdstat: 24, filestat: 64, prestat: 8, event: 32, subscription: 48 };
const MAX_SYMLINK_FOLLOWS = 32;
const NS_PER_MS = 1_000_000;

/** WASI signal -> Linux signal (uvwasi__translate_to_uv_signal); the rest are ENOSYS. */
const SIGNALS: Record<number, number> = {
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, 11: 11, 12: 12, 13: 13, 14: 14, 15: 15,
  16: 17, 17: 18, 18: 19, 19: 20, 20: 21, 21: 22, 22: 23, 23: 24, 24: 25, 25: 26, 30: 31,
};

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

/** A WASI instance's state: uvwasi_t. */
class State {
  readonly fds: (Entry | null)[] = [];
  memory: WebAssembly.Memory | null = null;
  argv: Uint8Array[] = [];
  env: Uint8Array[] = [];
  /** The last buffer seen and its views; a grown memory has a new buffer. */
  private buffer: ArrayBufferLike | null = null;
  u8 = new Uint8Array(0);
  dv = new DataView(new ArrayBuffer(0));

  /** The memory's current views; false before _setMemory (the caller throws ERR_WASI_NOT_STARTED). */
  views(): boolean {
    const m = this.memory;
    if (!m) return false;
    const buffer = m.buffer;
    if (buffer !== this.buffer) {
      this.buffer = buffer;
      this.u8 = new Uint8Array(buffer);
      this.dv = new DataView(buffer);
    }
    return true;
  }

  /** uvwasi_fd_table_insert: the lowest free slot. */
  insert(e: Omit<Entry, 'id' | 'norm'>): Entry {
    let id = this.fds.indexOf(null);
    if (id < 0) id = this.fds.length;
    const entry: Entry = { ...e, id, norm: e.type === FT.SOCKET_STREAM && !e.path ? '' : normalizePath(e.path) };
    this.fds[id] = entry;
    return entry;
  }

  /** uvwasi_fd_table_get: the entry, EBADF, or ENOTCAPABLE without the rights asked for. */
  get(id: number, base: number, inheriting: number): Entry | number {
    const e = this.fds[id];
    if (!e) return W.BADF;
    if ((~e.base & base) !== 0 || (~e.inheriting & inheriting) !== 0) return W.NOTCAPABLE;
    return e;
  }
}

/** A bounds check of the C++ wrappers (uvwasi_serdes_check_bounds). */
const inBounds = (st: State, offset: number, size: number): boolean => st.u8.length > offset && size <= st.u8.length - offset;

/** Reads a string argument: EINVAL when it has a NUL before its last byte (uvwasi__resolve_path's check). */
function pathArg(st: State, ptr: number, len: number): string | number {
  const raw = st.u8.slice(ptr, ptr + len);
  const nul = raw.indexOf(0);
  if (len === 0 || (nul >= 0 && nul !== len - 1)) return W.INVAL;
  return utf8Decode(nul >= 0 ? raw.subarray(0, nul) : raw);
}

export function createWasiBinding(rt: Runtime): Binding {
  const { sys, host } = rt;
  const states = new WeakMap<object, State>();
  const started = host.now();
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const scratch = new Uint8Array(65536);

  const stat = (r: unknown): KStat | number => (typeof r === 'number' ? werr(r) : (r as KStat));
  const fileType = (mode: number): number => {
    switch (mode & A.S_IFMT) {
      case A.S_IFREG: return FT.REGULAR_FILE;
      case A.S_IFDIR: return FT.DIRECTORY;
      case A.S_IFCHR: return FT.CHARACTER_DEVICE;
      case A.S_IFLNK: return FT.SYMBOLIC_LINK;
      case A.S_IFSOCK: return FT.SOCKET_STREAM;
      case A.S_IFIFO: return FT.SOCKET_STREAM;
      case A.S_IFBLK: return FT.BLOCK_DEVICE;
      default: return FT.UNKNOWN;
    }
  };
  const isTty = (fd: number): boolean => sys.call(K.ioctl, fd, A.TCGETS, null) instanceof Object;
  /** uvwasi__get_filetype_by_fd. */
  const typeOf = (fd: number): number => {
    const st = sys.call(K.fstat, fd);
    if (typeof st === 'number') return -st === E.BADF ? -W.BADF : FT.CHARACTER_DEVICE;
    const mode = (st as unknown as KStat).mode;
    const type = fileType(mode);
    if (type === FT.SOCKET_STREAM && (mode & A.S_IFMT) === A.S_IFSOCK) {
      const t = sys.call(K.getsockopt, fd, A.SOL_SOCKET, A.SO_TYPE);
      if (t === A.SOCK_DGRAM) return FT.SOCKET_DGRAM;
    }
    return type;
  };
  /** uvwasi__get_rights. */
  const rightsOf = (fd: number, accmode: number | null, type: number): [number, number] => {
    let base = 0;
    let inheriting = 0;
    switch (type) {
      case FT.REGULAR_FILE: base = RIGHTS_REGULAR_FILE_BASE; break;
      case FT.DIRECTORY: base = RIGHTS_DIRECTORY_BASE; inheriting = RIGHTS_DIRECTORY_INHERITING; break;
      case FT.SOCKET_STREAM:
      case FT.SOCKET_DGRAM: base = RIGHTS_SOCKET_BASE; inheriting = RIGHTS_ALL; break;
      case FT.CHARACTER_DEVICE:
        if (isTty(fd)) base = RIGHTS_TTY_BASE;
        else [base, inheriting] = [RIGHTS_ALL, RIGHTS_ALL];
        break;
      case FT.BLOCK_DEVICE: [base, inheriting] = [RIGHTS_ALL, RIGHTS_ALL]; break;
    }
    if (accmode === A.O_RDONLY) base &= ~R.FD_WRITE;
    else if (accmode === A.O_WRONLY) base &= ~R.FD_READ;
    return [base, inheriting];
  };
  const realtimeNs = (): bigint => BigInt(Math.round((Date.now() + sys.realtimeOffset()) * NS_PER_MS));
  const monotonicNs = (): bigint => BigInt(Math.round((host.timeOrigin + host.now() - rt.ctx.bootTime) * NS_PER_MS));
  const cpuNs = (): bigint => BigInt(Math.round((host.now() - started) * NS_PER_MS));

  /** uvwasi__resolve_path: the absolute path in the box, or a WASI errno. */
  const resolve = (fd: Entry, path: string, flags: number): string | number => {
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
      if ((flags & LOOKUP_SYMLINK_FOLLOW) === 0) return host;
      const target = sys.call(K.readlinkat, A.AT_FDCWD, host);
      if (typeof target === 'number') return target === -E.INVAL || target === -E.NOENT ? host : werr(target);
      if (++follows >= MAX_SYMLINK_FOLLOWS) return W.LOOP;
      input = (target as string).startsWith('/') ? (target as string) : `${normalized}/../${target}`;
    }
  };

  /** uvwasi__get_filestat_set_times: times in milliseconds for utimensat, whole seconds as libuv takes them. */
  const setTimes = (atim: bigint, mtim: bigint, flags: number, current: () => KStat | number): number[] | number => {
    let now = 0n;
    if (flags & (FST.ATIM_NOW | FST.MTIM_NOW)) now = realtimeNs();
    let st: KStat | null = null;
    if ((flags & (FST.ATIM | FST.ATIM_NOW)) === 0 || (flags & (FST.MTIM | FST.MTIM_NOW)) === 0) {
      const r = current();
      if (typeof r === 'number') return r;
      st = r;
    }
    const pick = (given: bigint, set: number, setNow: number, old: number): number => {
      const ns = flags & setNow ? now : flags & set ? given : BigInt(Math.round(old * NS_PER_MS));
      return Number(ns / 1_000_000_000n) * 1000;
    };
    return [pick(atim, FST.ATIM, FST.ATIM_NOW, st?.atime ?? 0), 0, pick(mtim, FST.MTIM, FST.MTIM_NOW, st?.mtime ?? 0), 0];
  };
  const badFstFlags = (f: number): boolean =>
    (f & ~(FST.ATIM | FST.ATIM_NOW | FST.MTIM | FST.MTIM_NOW)) !== 0 ||
    (f & (FST.ATIM | FST.ATIM_NOW)) === (FST.ATIM | FST.ATIM_NOW) ||
    (f & (FST.MTIM | FST.MTIM_NOW)) === (FST.MTIM | FST.MTIM_NOW);

  const writeFilestat = (st: State, ptr: number, s: KStat): void => {
    const dv = st.dv;
    dv.setBigUint64(ptr, BigInt(s.dev), true);
    dv.setBigUint64(ptr + 8, BigInt(s.ino), true);
    dv.setUint8(ptr + 16, fileType(s.mode));
    dv.setBigUint64(ptr + 24, BigInt(s.nlink), true);
    dv.setBigUint64(ptr + 32, BigInt(s.size), true);
    dv.setBigUint64(ptr + 40, BigInt(Math.round(s.atime * NS_PER_MS)), true);
    dv.setBigUint64(ptr + 48, BigInt(Math.round(s.mtime * NS_PER_MS)), true);
    dv.setBigUint64(ptr + 56, BigInt(Math.round(s.ctime * NS_PER_MS)), true);
  };

  /** The (iovec) buffers of a call, after uvwasi_serdes_readv_iovec_t's checks: [ptr, len] pairs or EOVERFLOW. */
  const iovecs = (st: State, ptr: number, count: number): number[] | number => {
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const buf = st.dv.getUint32(ptr + i * SIZE.iovec, true);
      const len = st.dv.getUint32(ptr + i * SIZE.iovec + 4, true);
      if (!inBounds(st, buf, len)) return W.OVERFLOW;
      out.push(buf, len);
    }
    return out;
  };
  /** Reads into the buffers (readv / preadv): one kernel read per MAX_IO_BYTES; a short read ends it. */
  const readv = (st: State, fd: number, bufs: number[], pos: number): number => {
    let total = 0;
    for (let i = 0; i < bufs.length; i += 2) total += bufs[i + 1];
    let done = 0;
    while (done < total) {
      const want = Math.min(total - done, MAX_IO_BYTES);
      const r = pos < 0 ? sys.call(K.read, fd, want) : sys.call(K.pread, fd, want, pos + done);
      if (typeof r === 'number') {
        if (done > 0) break;
        return -werr(r);
      }
      const data = r as Uint8Array;
      // Scatter into the buffers from offset `done`.
      let skip = done;
      let from = 0;
      for (let i = 0; i < bufs.length && from < data.length; i += 2) {
        const len = bufs[i + 1];
        if (skip >= len) {
          skip -= len;
          continue;
        }
        const n = Math.min(len - skip, data.length - from);
        st.u8.set(data.subarray(from, from + n), bufs[i] + skip);
        from += n;
        skip = 0;
      }
      done += data.length;
      if (data.length < want) break;
    }
    return done;
  };
  /** Writes the buffers (writev / pwritev). */
  const writev = (st: State, fd: number, bufs: number[], pos: number): number => {
    let total = 0;
    for (let i = 0; i < bufs.length; i += 2) total += bufs[i + 1];
    const data = new Uint8Array(total);
    for (let i = 0, at = 0; i < bufs.length; i += 2) {
      data.set(st.u8.subarray(bufs[i], bufs[i] + bufs[i + 1]), at);
      at += bufs[i + 1];
    }
    let done = 0;
    while (done < total) {
      const chunk = data.subarray(done, done + MAX_IO_BYTES);
      const r = pos < 0 ? sys.n(K.write, fd, chunk) : sys.n(K.pwrite, fd, chunk, pos + done);
      if (r < 0) {
        if (done > 0) break;
        return -werr(r);
      }
      done += r;
      if (r < chunk.length) break;
    }
    return done;
  };

  /** One preview1 function: argument checks of WasiFunction::SlowCallback, then `impl`. */
  type Impl = (st: State, ...args: any[]) => number | void;
  const methods: Record<string, (...args: unknown[]) => number | void> = {};
  /** `sig`: one letter per argument, i = uint32 (a number), I = 64-bit (a BigInt). */
  const def = (name: string, sig: string, impl: Impl): void => {
    const n = sig.length;
    methods[name] = function (this: object, ...args: unknown[]): number | void {
      const st = states.get(this);
      if (!st) return W.INVAL;
      if (args.length !== n) return W.INVAL;
      for (let i = 0; i < n; i++) {
        const a = args[i];
        if (sig.charCodeAt(i) === 105 /* i */) {
          if (typeof a !== 'number') return W.INVAL;
          args[i] = a >>> 0;
        } else if (typeof a !== 'bigint') return W.INVAL;
      }
      if (!st.views()) throw Object.assign(new Error('wasi.start() has not been called'), { code: 'ERR_WASI_NOT_STARTED' });
      return impl(st, ...args);
    };
  };

  // --- args, environment, clocks, random ---
  const strings = (list: Uint8Array[]) => ({ count: list.length, size: list.reduce((n, s) => n + s.length + 1, 0) });
  const putStrings = (st: State, list: Uint8Array[], ptrs: number, buf: number): number => {
    const { count, size } = strings(list);
    if (!inBounds(st, buf, size) || !inBounds(st, ptrs, count * 4)) return W.OVERFLOW;
    let at = buf;
    for (let i = 0; i < count; i++) {
      st.dv.setUint32(ptrs + i * 4, at, true);
      st.u8.set(list[i], at);
      st.u8[at + list[i].length] = 0;
      at += list[i].length + 1;
    }
    return W.SUCCESS;
  };
  const putSizes = (st: State, list: Uint8Array[], countPtr: number, sizePtr: number): number => {
    if (!inBounds(st, countPtr, 4) || !inBounds(st, sizePtr, 4)) return W.OVERFLOW;
    const { count, size } = strings(list);
    st.dv.setUint32(countPtr, count, true);
    st.dv.setUint32(sizePtr, size, true);
    return W.SUCCESS;
  };
  def('args_get', 'ii', (st, argv: number, buf: number) => putStrings(st, st.argv, argv, buf));
  def('args_sizes_get', 'ii', (st, c: number, s: number) => putSizes(st, st.argv, c, s));
  def('environ_get', 'ii', (st, env: number, buf: number) => putStrings(st, st.env, env, buf));
  def('environ_sizes_get', 'ii', (st, c: number, s: number) => putSizes(st, st.env, c, s));
  def('clock_res_get', 'ii', (st, id: number, ptr: number) => {
    if (!inBounds(st, ptr, 8)) return W.OVERFLOW;
    if (id > CLOCK.THREAD_CPUTIME_ID) return W.INVAL;
    st.dv.setBigUint64(ptr, 1n, true);
    return W.SUCCESS;
  });
  def('clock_time_get', 'iIi', (st, id: number, _precision: bigint, ptr: number) => {
    if (!inBounds(st, ptr, 8)) return W.OVERFLOW;
    let t: bigint;
    if (id === CLOCK.MONOTONIC) t = monotonicNs();
    else if (id === CLOCK.REALTIME) t = realtimeNs();
    else if (id === CLOCK.PROCESS_CPUTIME_ID || id === CLOCK.THREAD_CPUTIME_ID) t = cpuNs();
    else return W.INVAL;
    st.dv.setBigUint64(ptr, t, true);
    return W.SUCCESS;
  });
  def('random_get', 'ii', (st, ptr: number, len: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    // getRandomValues takes neither shared memory nor more than 64 KiB at a time.
    for (let done = 0; done < len; done += scratch.length) {
      const n = Math.min(scratch.length, len - done);
      host.getRandomValues(scratch.subarray(0, n));
      st.u8.set(scratch.subarray(0, n), ptr + done);
    }
    return W.SUCCESS;
  });
  def('sched_yield', '', () => W.SUCCESS);
  def('proc_exit', 'i', (_st, code: number) => {
    sys.call(K.exit_group, code | 0);
  });
  def('proc_raise', 'i', (_st, sig: number) => {
    const signal = SIGNALS[sig];
    if (signal === undefined) return W.NOSYS;
    const r = sys.n(K.kill, rt.ctx.pid, signal);
    return r < 0 ? werr(r) : W.SUCCESS;
  });

  // --- descriptors ---
  def('fd_advise', 'iIIi', (st, fd: number, _offset: bigint, _len: bigint, advice: number) => {
    if (advice > 5) return W.INVAL;
    const e = st.get(fd, R.FD_ADVISE, 0);
    if (typeof e === 'number') return e;
    const s = stat(sys.call(K.fstat, e.fd));
    if (typeof s === 'number') return s;
    return (s.mode & A.S_IFMT) === A.S_IFDIR ? W.BADF : W.SUCCESS;
  });
  def('fd_allocate', 'iII', (st, fd: number, offset: bigint, len: bigint) => {
    const e = st.get(fd, R.FD_ALLOCATE, 0);
    if (typeof e === 'number') return e;
    const r = sys.n(K.fallocate, e.fd, 0, Number(offset), Number(len));
    return r < 0 ? werr(r) : W.SUCCESS;
  });
  def('fd_close', 'i', (st, fd: number) => {
    const e = st.get(fd, 0, 0);
    if (typeof e === 'number') return e;
    const r = sys.n(K.close, e.fd);
    if (r < 0) return werr(r);
    st.fds[fd] = null;
    return W.SUCCESS;
  });
  const sync = (right: number) => (st: State, fd: number) => {
    const e = st.get(fd, right, 0);
    if (typeof e === 'number') return e;
    const r = sys.n(K.fsync, e.fd);
    return r < 0 ? werr(r) : W.SUCCESS;
  };
  def('fd_datasync', 'i', sync(R.FD_DATASYNC));
  def('fd_sync', 'i', sync(R.FD_SYNC));
  def('fd_fdstat_get', 'ii', (st, fd: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.fdstat)) return W.OVERFLOW;
    const e = st.get(fd, 0, 0);
    if (typeof e === 'number') return e;
    const flags = sys.n(K.fcntl, e.fd, A.F_GETFL, 0);
    if (flags < 0) return werr(flags);
    st.dv.setUint8(ptr, e.type);
    st.dv.setUint16(ptr + 2, flags & 0xffff, true);
    st.dv.setBigUint64(ptr + 8, BigInt(e.base), true);
    st.dv.setBigUint64(ptr + 16, BigInt(e.inheriting), true);
    return W.SUCCESS;
  });
  def('fd_fdstat_set_flags', 'ii', (st, fd: number, flags: number) => {
    const e = st.get(fd, R.FD_FDSTAT_SET_FLAGS, 0);
    if (typeof e === 'number') return e;
    let mapped = 0;
    if (flags & FDFLAG.APPEND) mapped |= A.O_APPEND;
    if (flags & FDFLAG.DSYNC) mapped |= A.O_DSYNC;
    if (flags & FDFLAG.NONBLOCK) mapped |= A.O_NONBLOCK;
    if (flags & FDFLAG.RSYNC) mapped |= A.O_SYNC;
    if (flags & FDFLAG.SYNC) mapped |= A.O_SYNC;
    const r = sys.n(K.fcntl, e.fd, A.F_SETFL, mapped);
    return r < 0 ? werr(r) : W.SUCCESS;
  });
  def('fd_fdstat_set_rights', 'iII', (st, fd: number, base: bigint, inheriting: bigint) => {
    const e = st.get(fd, 0, 0);
    if (typeof e === 'number') return e;
    if ((base | BigInt(e.base)) > BigInt(e.base) || (inheriting | BigInt(e.inheriting)) > BigInt(e.inheriting)) return W.NOTCAPABLE;
    e.base = Number(base);
    e.inheriting = Number(inheriting);
    return W.SUCCESS;
  });
  def('fd_filestat_get', 'ii', (st, fd: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.filestat)) return W.OVERFLOW;
    const e = st.get(fd, R.FD_FILESTAT_GET, 0);
    if (typeof e === 'number') return e;
    const s = stat(sys.call(K.fstat, e.fd));
    if (typeof s === 'number') return s;
    writeFilestat(st, ptr, s);
    return W.SUCCESS;
  });
  def('fd_filestat_set_size', 'iI', (st, fd: number, size: bigint) => {
    const e = st.get(fd, R.FD_FILESTAT_SET_SIZE, 0);
    if (typeof e === 'number') return e;
    const r = sys.n(K.ftruncate, e.fd, Number(BigInt.asIntN(64, size)));
    return r < 0 ? werr(r) : W.SUCCESS;
  });
  def('fd_filestat_set_times', 'iIIi', (st, fd: number, atim: bigint, mtim: bigint, flags: number) => {
    if (badFstFlags(flags)) return W.INVAL;
    const e = st.get(fd, R.FD_FILESTAT_SET_TIMES, 0);
    if (typeof e === 'number') return e;
    const times = setTimes(atim, mtim, flags, () => stat(sys.call(K.fstat, e.fd)));
    if (typeof times === 'number') return times;
    const r = sys.n(K.utimensat, e.fd, null, times, 0);
    return r < 0 ? werr(r) : W.SUCCESS;
  });
  const io = (rights: number, positioned: boolean, write: boolean) => (st: State, fd: number, iovs: number, count: number, ...rest: any[]) => {
    const offset: bigint = positioned ? rest[0] : 0n;
    const resultPtr: number = positioned ? rest[1] : rest[0];
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, resultPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    if (positioned && offset > 0x7fffffffffffffffn) return W.INVAL;
    const e = st.get(fd, rights, 0);
    if (typeof e === 'number') return e;
    let n = 0;
    if (count > 0) {
      n = (write ? writev : readv)(st, e.fd, bufs, positioned ? Number(offset) : -1);
      if (n < 0) return -n;
    }
    st.dv.setUint32(resultPtr, n, true);
    return W.SUCCESS;
  };
  def('fd_read', 'iiii', io(R.FD_READ, false, false));
  def('fd_pread', 'iiiIi', io(R.FD_READ | R.FD_SEEK, true, false));
  def('fd_write', 'iiii', io(R.FD_WRITE, false, true));
  def('fd_pwrite', 'iiiIi', io(R.FD_WRITE | R.FD_SEEK, true, true));
  def('fd_prestat_get', 'ii', (st, fd: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.prestat)) return W.OVERFLOW;
    const e = st.get(fd, 0, 0);
    if (typeof e === 'number') return e;
    if (!e.preopen) return W.INVAL;
    st.dv.setUint8(ptr, 0);
    st.dv.setUint32(ptr + 4, utf8Encode(e.path).length, true);
    return W.SUCCESS;
  });
  def('fd_prestat_dir_name', 'iii', (st, fd: number, ptr: number, len: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const e = st.get(fd, 0, 0);
    if (typeof e === 'number') return e;
    if (!e.preopen) return W.BADF;
    const name = utf8Encode(e.path);
    if (name.length > len) return W.NOBUFS;
    st.u8.set(name, ptr);
    return W.SUCCESS;
  });
  def('fd_readdir', 'iiiIi', (st, fd: number, ptr: number, len: number, cookie: bigint, usedPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, usedPtr, 4)) return W.OVERFLOW;
    const e = st.get(fd, R.FD_READDIR, 0);
    if (typeof e === 'number') return e;
    // As uvwasi does: open the directory by its path, skip `cookie` entries ('.' and '..' are not listed).
    const dir = sys.n(K.openat, A.AT_FDCWD, e.real, A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC, 0);
    if (dir < 0) return werr(dir);
    const entries: KDirent[] = [];
    let err = 0;
    for (;;) {
      const batch = sys.call(K.getdents, dir, 65536) as unknown as KDirent[] | number;
      if (typeof batch === 'number') {
        err = werr(batch);
        break;
      }
      if (batch.length === 0) break;
      for (const d of batch) if (d.name !== '.' && d.name !== '..') entries.push(d);
    }
    sys.call(K.close, dir);
    if (err) return err;
    let used = 0;
    for (let i = Number(cookie > BigInt(entries.length) ? BigInt(entries.length) : cookie); i < entries.length; i++) {
      const name = utf8Encode(entries[i].name);
      if (used + SIZE.dirent > len) {
        used = len;
        break;
      }
      const at = ptr + used;
      st.dv.setBigUint64(at, BigInt(i + 1), true);
      st.dv.setBigUint64(at + 8, 0n, true);
      st.dv.setUint32(at + 16, name.length, true);
      st.dv.setUint8(at + 20, DIRENT_TYPES[entries[i].type] ?? FT.UNKNOWN);
      st.u8.fill(0, at + 21, at + 24);
      used += SIZE.dirent;
      const n = Math.min(name.length, len - used);
      st.u8.set(name.subarray(0, n), ptr + used);
      used += n;
      if (used === len) break;
    }
    st.dv.setUint32(usedPtr, used, true);
    return W.SUCCESS;
  });
  def('fd_renumber', 'ii', (st, from: number, to: number) => {
    if (from === to) return W.SUCCESS;
    const src = st.fds[from];
    const dst = st.fds[to];
    if (!src || !dst) return W.BADF;
    const r = sys.n(K.close, dst.fd);
    if (r < 0) return werr(r);
    st.fds[to] = src;
    src.id = to;
    st.fds[from] = null;
    return W.SUCCESS;
  });
  const seek = (st: State, fd: number, right: number, offset: bigint, whence: number, ptr: number): number => {
    if (!inBounds(st, ptr, 8)) return W.OVERFLOW;
    const e = st.get(fd, right, 0);
    if (typeof e === 'number') return e;
    if (whence > 2) return W.INVAL;
    const r = sys.n(K.lseek, e.fd, Number(offset), whence === 0 ? A.SEEK_SET : whence === 1 ? A.SEEK_CUR : A.SEEK_END);
    if (r < 0) return werr(r);
    st.dv.setBigUint64(ptr, BigInt(r), true);
    return W.SUCCESS;
  };
  def('fd_seek', 'iIii', (st, fd: number, offset: bigint, whence: number, ptr: number) =>
    seek(st, fd, R.FD_SEEK, BigInt.asIntN(64, offset), whence, ptr),
  );
  def('fd_tell', 'ii', (st, fd: number, ptr: number) => seek(st, fd, R.FD_TELL, 0n, 1, ptr));

  // --- paths ---
  /** The entry and resolved path of a path call, or a WASI errno. */
  const at = (st: State, fd: number, right: number, ptr: number, len: number, flags: number): [Entry, string] | number => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const e = st.get(fd, right, 0);
    if (typeof e === 'number') return e;
    const p = pathArg(st, ptr, len);
    if (typeof p === 'number') return p;
    const host = resolve(e, p, flags);
    return typeof host === 'number' ? host : [e, host];
  };
  const result = (r: unknown): number => (typeof r === 'number' && r < 0 ? werr(r) : W.SUCCESS);
  def('path_create_directory', 'iii', (st, fd: number, ptr: number, len: number) => {
    const p = at(st, fd, R.PATH_CREATE_DIRECTORY, ptr, len, 0);
    return typeof p === 'number' ? p : result(sys.call(K.mkdirat, A.AT_FDCWD, p[1], 0o777));
  });
  def('path_filestat_get', 'iiiii', (st, fd: number, flags: number, ptr: number, len: number, buf: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, buf, SIZE.filestat)) return W.OVERFLOW;
    const p = at(st, fd, R.PATH_FILESTAT_GET, ptr, len, flags);
    if (typeof p === 'number') return p;
    const s = stat(sys.call(K.fstatat, A.AT_FDCWD, p[1], A.AT_SYMLINK_NOFOLLOW));
    if (typeof s === 'number') return s;
    writeFilestat(st, buf, s);
    return W.SUCCESS;
  });
  def('path_filestat_set_times', 'iiiiIIi', (st, fd: number, flags: number, ptr: number, len: number, atim: bigint, mtim: bigint, fst: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const e = st.get(fd, R.PATH_FILESTAT_SET_TIMES, 0);
    if (typeof e === 'number') return e;
    if (badFstFlags(fst)) return W.INVAL;
    const p = at(st, fd, R.PATH_FILESTAT_SET_TIMES, ptr, len, flags);
    if (typeof p === 'number') return p;
    const times = setTimes(atim, mtim, fst, () => stat(sys.call(K.fstatat, A.AT_FDCWD, p[1], A.AT_SYMLINK_NOFOLLOW)));
    if (typeof times === 'number') return times;
    return result(sys.call(K.utimensat, A.AT_FDCWD, p[1], times, A.AT_SYMLINK_NOFOLLOW));
  });
  /** Two paths, as path_link and path_rename take them: the rights of both, on one entry when the descriptors are the same. */
  const two = (st: State, oldFd: number, oldRight: number, oldPtr: number, oldLen: number, oldFlags: number, newFd: number, newRight: number, newPtr: number, newLen: number): [string, string] | number => {
    if (!inBounds(st, oldPtr, oldLen) || !inBounds(st, newPtr, newLen)) return W.OVERFLOW;
    const check = oldFd === newFd ? st.get(oldFd, oldRight | newRight, 0) : st.get(oldFd, oldRight, 0);
    if (typeof check === 'number') return check;
    if (oldFd !== newFd) {
      const n = st.get(newFd, newRight, 0);
      if (typeof n === 'number') return n;
    }
    const a = at(st, oldFd, oldRight, oldPtr, oldLen, oldFlags);
    if (typeof a === 'number') return a;
    const b = at(st, newFd, newRight, newPtr, newLen, 0);
    if (typeof b === 'number') return b;
    return [a[1], b[1]];
  };
  def('path_link', 'iiiiiii', (st, oldFd: number, oldFlags: number, oldPtr: number, oldLen: number, newFd: number, newPtr: number, newLen: number) => {
    const p = two(st, oldFd, R.PATH_LINK_SOURCE, oldPtr, oldLen, oldFlags, newFd, R.PATH_LINK_TARGET, newPtr, newLen);
    return typeof p === 'number' ? p : result(sys.call(K.linkat, A.AT_FDCWD, p[0], A.AT_FDCWD, p[1], 0));
  });
  def('path_rename', 'iiiiii', (st, oldFd: number, oldPtr: number, oldLen: number, newFd: number, newPtr: number, newLen: number) => {
    const p = two(st, oldFd, R.PATH_RENAME_SOURCE, oldPtr, oldLen, 0, newFd, R.PATH_RENAME_TARGET, newPtr, newLen);
    return typeof p === 'number' ? p : result(sys.call(K.renameat, A.AT_FDCWD, p[0], A.AT_FDCWD, p[1], 0));
  });
  def('path_open', 'iiiiiIIii', (st, dirfd: number, dirflags: number, ptr: number, len: number, oflags: number, base: bigint, inheriting: bigint, fdflags: number, fdPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, fdPtr, 4)) return W.OVERFLOW;
    const wantRead = (base & BigInt(R.FD_READ | R.FD_READDIR)) !== 0n;
    const wantWrite = (base & BigInt(R.FD_DATASYNC | R.FD_WRITE | R.FD_ALLOCATE | R.FD_FILESTAT_SET_SIZE)) !== 0n;
    const accmode = wantWrite ? (wantRead ? A.O_RDWR : A.O_WRONLY) : A.O_RDONLY;
    let flags = accmode;
    let neededBase = R.PATH_OPEN;
    let neededInheriting = base | inheriting;
    if (oflags & O.CREAT) {
      flags |= A.O_CREAT;
      neededBase |= R.PATH_CREATE_FILE;
    }
    if (oflags & O.DIRECTORY) flags |= A.O_DIRECTORY;
    if (oflags & O.EXCL) flags |= A.O_EXCL;
    if (oflags & O.TRUNC) {
      flags |= A.O_TRUNC;
      neededBase |= R.PATH_FILESTAT_SET_SIZE;
    }
    if (fdflags & FDFLAG.APPEND) flags |= A.O_APPEND;
    if (fdflags & FDFLAG.DSYNC) {
      flags |= A.O_DSYNC;
      neededInheriting |= BigInt(R.FD_DATASYNC);
    }
    if (fdflags & FDFLAG.NONBLOCK) flags |= A.O_NONBLOCK;
    if (fdflags & (FDFLAG.RSYNC | FDFLAG.SYNC)) {
      flags |= A.O_SYNC;
      neededInheriting |= BigInt(R.FD_SYNC);
    }
    if (wantWrite && (flags & (A.O_APPEND | A.O_TRUNC)) === 0) neededInheriting |= BigInt(R.FD_SEEK);
    const dir = st.get(dirfd, neededBase, 0);
    if (typeof dir === 'number') return dir;
    if ((neededInheriting & ~BigInt(dir.inheriting)) !== 0n) return W.NOTCAPABLE;
    const p = pathArg(st, ptr, len);
    if (typeof p === 'number') return p;
    const host = resolve(dir, p, dirflags);
    if (typeof host === 'number') return host;
    const fd = sys.n(K.openat, A.AT_FDCWD, host, flags | A.O_CLOEXEC, 0o666);
    if (fd < 0) return werr(fd);
    const type = typeOf(fd);
    let err = type < 0 ? -type : 0;
    if (!err && type !== FT.DIRECTORY && ((oflags & O.DIRECTORY) !== 0 || host.endsWith('/'))) err = W.NOTDIR;
    if (err) {
      sys.call(K.close, fd);
      return err;
    }
    const [maxBase, maxInheriting] = rightsOf(fd, accmode, type);
    const e = st.insert({
      fd,
      path: host,
      real: host,
      type,
      base: Number(base & BigInt(maxBase)),
      inheriting: Number(inheriting & BigInt(maxInheriting)),
      preopen: false,
    });
    st.dv.setUint32(fdPtr, e.id, true);
    return W.SUCCESS;
  });
  def('path_readlink', 'iiiiii', (st, fd: number, ptr: number, len: number, buf: number, bufLen: number, usedPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, buf, bufLen) || !inBounds(st, usedPtr, 4)) return W.OVERFLOW;
    const p = at(st, fd, R.PATH_READLINK, ptr, len, 0);
    if (typeof p === 'number') return p;
    const target = sys.call(K.readlinkat, A.AT_FDCWD, p[1]);
    if (typeof target === 'number') return werr(target);
    const bytes = utf8Encode(target as string);
    if (bytes.length >= bufLen) return W.NOBUFS;
    st.u8.set(bytes, buf);
    st.u8[buf + bytes.length] = 0;
    st.dv.setUint32(usedPtr, bytes.length, true);
    return W.SUCCESS;
  });
  def('path_remove_directory', 'iii', (st, fd: number, ptr: number, len: number) => {
    const p = at(st, fd, R.PATH_REMOVE_DIRECTORY, ptr, len, 0);
    return typeof p === 'number' ? p : result(sys.call(K.unlinkat, A.AT_FDCWD, p[1], A.AT_REMOVEDIR));
  });
  def('path_unlink_file', 'iii', (st, fd: number, ptr: number, len: number) => {
    const p = at(st, fd, R.PATH_UNLINK_FILE, ptr, len, 0);
    return typeof p === 'number' ? p : result(sys.call(K.unlinkat, A.AT_FDCWD, p[1], 0));
  });
  def('path_symlink', 'iiiii', (st, oldPtr: number, oldLen: number, fd: number, newPtr: number, newLen: number) => {
    if (!inBounds(st, oldPtr, oldLen) || !inBounds(st, newPtr, newLen)) return W.OVERFLOW;
    const e = st.get(fd, R.PATH_SYMLINK, 0);
    if (typeof e === 'number') return e;
    const raw = st.u8.slice(oldPtr, oldPtr + oldLen);
    const nul = raw.indexOf(0);
    const target = utf8Decode(nul >= 0 ? raw.subarray(0, nul) : raw);
    if (oldLen > 0 && raw[0] === 0x2f /* / */) return W.PERM;
    // The target must resolve inside the sandbox too, though it is stored as given.
    const old = at(st, fd, R.PATH_SYMLINK, oldPtr, oldLen, 0);
    if (typeof old === 'number') return old;
    const p = at(st, fd, R.PATH_SYMLINK, newPtr, newLen, 0);
    return typeof p === 'number' ? p : result(sys.call(K.symlinkat, target, A.AT_FDCWD, p[1]));
  });

  // --- poll_oneoff ---
  def('poll_oneoff', 'iiii', (st, inPtr: number, outPtr: number, n: number, neventsPtr: number) => {
    if (!inBounds(st, inPtr, n * SIZE.subscription) || !inBounds(st, outPtr, n * SIZE.event) || !inBounds(st, neventsPtr, 4)) return W.OVERFLOW;
    if (n === 0) return W.INVAL;
    const dv = st.dv;
    let timeout = -1;
    let timerUserdata = 0n;
    const watched: { userdata: bigint; type: number; fd: number; error: number }[] = [];
    for (let i = 0; i < n; i++) {
      const s = inPtr + i * SIZE.subscription;
      const userdata = dv.getBigUint64(s, true);
      const type = dv.getUint8(s + 8);
      if (type === EVENTTYPE.CLOCK) {
        let t = dv.getBigUint64(s + 24, true);
        if (dv.getUint16(s + 40, true) & SUBSCRIPTION_CLOCK_ABSTIME) {
          const id = dv.getUint32(s + 16, true);
          const now = id === CLOCK.MONOTONIC ? monotonicNs() : realtimeNs();
          t = t > now ? t - now : 0n;
        }
        const ms = Number(t) / NS_PER_MS;
        if (timeout < 0 || ms < timeout) {
          timeout = ms;
          timerUserdata = userdata;
        }
      } else if (type === EVENTTYPE.FD_READ || type === EVENTTYPE.FD_WRITE) {
        const id = dv.getUint32(s + 16, true);
        const e = st.get(id, R.POLL_FD_READWRITE | (type === EVENTTYPE.FD_READ ? R.FD_READ : R.FD_WRITE), 0);
        if (typeof e === 'number' && e !== W.BADF) return e;
        watched.push({ userdata, type, fd: typeof e === 'number' ? -1 : e.fd, error: typeof e === 'number' ? e : 0 });
      } else return W.INVAL;
    }
    let count = 0;
    const put = (userdata: bigint, error: number, type: number, flags: number): void => {
      const ev = outPtr + count++ * SIZE.event;
      st.u8.fill(0, ev, ev + SIZE.event);
      dv.setBigUint64(ev, userdata, true);
      dv.setUint16(ev + 8, error, true);
      dv.setUint8(ev + 10, type);
      dv.setUint16(ev + 24, flags, true);
    };
    const live = watched.filter((w) => w.fd >= 0);
    let revents: number[] = [];
    if (live.length > 0 && !watched.some((w) => w.error)) {
      const r = sys.call(K.poll, live.map((w) => w.fd), live.map((w) => (w.type === EVENTTYPE.FD_READ ? A.POLLIN : A.POLLOUT)), timeout < 0 ? -1 : Math.ceil(timeout), null);
      if (typeof r === 'number') return werr(r);
      revents = r as number[];
    } else if (watched.length === 0 && timeout > 0) {
      Atomics.wait(sleeper, 0, 0, timeout);
    }
    let k = 0;
    for (const w of watched) {
      if (w.error) {
        put(w.userdata, w.error, w.type, 0);
        continue;
      }
      const re = revents[k++] ?? 0;
      if (re & A.POLLNVAL) put(w.userdata, W.BADF, w.type, 0);
      else if (re & (A.POLLHUP | A.POLLRDHUP)) put(w.userdata, 0, w.type, EVENT_FD_READWRITE_HANGUP);
      else if (re & (A.POLLIN | A.POLLOUT | A.POLLERR)) put(w.userdata, 0, w.type, 0);
    }
    if (count === 0 && timeout >= 0) put(timerUserdata, 0, EVENTTYPE.CLOCK, 0);
    dv.setUint32(neventsPtr, count, true);
    return W.SUCCESS;
  });

  // --- sockets (uvwasi only has the preopened sockets Node never makes: here they are the process's sockets) ---
  def('sock_accept', 'iii', (st, fd: number, flags: number, ptr: number) => {
    if (flags & ~FDFLAG.NONBLOCK) return W.NOTSUP;
    const e = st.get(fd, RIGHTS_SOCKET_BASE, 0);
    if (typeof e === 'number') return e;
    const r = sys.call(K.accept, e.fd, A.SOCK_CLOEXEC | (flags & FDFLAG.NONBLOCK ? A.SOCK_NONBLOCK : 0));
    if (typeof r === 'number') return werr(r);
    const conn = (r as { fd: number }).fd;
    const entry = st.insert({ fd: conn, path: '', real: '', type: FT.SOCKET_STREAM, base: RIGHTS_SOCKET_BASE, inheriting: RIGHTS_ALL, preopen: false });
    st.dv.setUint32(ptr, entry.id, true);
    return W.SUCCESS;
  });
  def('sock_recv', 'iiiiii', (st, fd: number, iovs: number, count: number, riFlags: number, lenPtr: number, flagsPtr: number) => {
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, lenPtr, 4) || !inBounds(st, flagsPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    if (riFlags !== 0) return W.NOTSUP;
    const e = st.get(fd, RIGHTS_SOCKET_BASE, 0);
    if (typeof e === 'number') return e;
    if (count === 0) return W.INVAL;
    const r = sys.call(K.recvfrom, e.fd, bufs[1], 0);
    if (typeof r === 'number') return werr(r);
    const data = (r as { data: Uint8Array }).data;
    if (data.length === 0) return W.AGAIN;
    st.u8.set(data, bufs[0]);
    st.dv.setUint32(lenPtr, data.length, true);
    return W.SUCCESS;
  });
  def('sock_send', 'iiiii', (st, fd: number, iovs: number, count: number, siFlags: number, lenPtr: number) => {
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, lenPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    if (siFlags !== 0) return W.INVAL;
    const e = st.get(fd, RIGHTS_SOCKET_BASE, 0);
    if (typeof e === 'number') return e;
    const n = writev(st, e.fd, bufs, -1);
    if (n < 0) return -n;
    st.dv.setUint32(lenPtr, n, true);
    return W.SUCCESS;
  });
  def('sock_shutdown', 'ii', (st, fd: number, how: number) => {
    if (how & ~2 /* SHUT_WR */) return W.NOTSUP;
    const e = st.get(fd, RIGHTS_SOCKET_BASE, 0);
    if (typeof e === 'number') return e;
    return how ? result(sys.call(K.shutdown, e.fd, A.SHUT_WR)) : W.SUCCESS;
  });

  /** The WASI class: `new WASI(args, env, preopens, stdio)` (WASI::New). */
  function WASI(this: AnyObject, args: string[], env: string[], preopens: string[], stdio: number[]): void {
    if (!new.target) throw new TypeError("Class constructor WASI cannot be invoked without 'new'");
    const st = new State();
    st.argv = args.map((a) => utf8Encode(String(a)));
    st.env = env.map((a) => utf8Encode(String(a)));
    const fail = (errno: number, syscall: string): never => {
      const code = `UVWASI_${ERRNO_NAMES[errno] ?? 'UNKNOWN_ERROR'}`;
      throw Object.assign(new Error(`${code}, ${syscall}`), { errno, code, syscall });
    };
    // Stdio: the descriptors themselves (uvwasi__insert_stdio).
    for (const fd of stdio.map((x) => x | 0)) {
      const type = typeOf(fd);
      if (type < 0 || type === FT.UNKNOWN) fail(type < 0 ? -type : W.INVAL, 'uvwasi_init');
      const [base, inheriting] = rightsOf(fd, A.O_RDWR, type);
      st.insert({ fd, path: '<stdio>', real: '<stdio>', type, base, inheriting, preopen: false });
    }
    for (let i = 0; i < preopens.length; i += 2) {
      const real = realpathOf(sys, String(preopens[i + 1]));
      if (typeof real === 'number') fail(werr(real), 'uvwasi_init');
      const fd = sys.n(K.openat, A.AT_FDCWD, real as string, A.O_RDONLY | A.O_CLOEXEC, 0o666);
      if (fd < 0) fail(werr(fd), 'uvwasi_init');
      const type = typeOf(fd);
      if (type !== FT.DIRECTORY) {
        sys.call(K.close, fd);
        fail(type < 0 ? -type : W.NOTDIR, 'uvwasi_init');
      }
      st.insert({ fd, path: String(preopens[i]), real: real as string, type, base: RIGHTS_DIRECTORY_BASE, inheriting: RIGHTS_DIRECTORY_INHERITING, preopen: true });
    }
    states.set(this, st);
    // WASI::_SetMemory, an own property (lib/wasi.js takes it off the import object).
    this._setMemory = function (this: object, memory: unknown): void {
      const s = states.get(this);
      if (!s) return;
      if (!(memory instanceof WebAssembly.Memory)) {
        throw Object.assign(new TypeError('"instance.exports.memory" property must be a WebAssembly.Memory object'), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      s.memory = memory;
    };
  }
  // The functions are enumerable prototype properties, as a FunctionTemplate's are: lib/wasi.js binds each with for-in.
  for (const [name, fn] of Object.entries(methods)) {
    Object.defineProperty(fn, 'name', { value: name });
    WASI.prototype[name] = fn;
  }
  return { WASI };
}

/** uv_dirent types (the kernel's d_type) -> WASI file types, as uvwasi_fd_readdir maps them. */
const DIRENT_TYPES: Record<number, number> = {
  [A.DT_REG]: FT.REGULAR_FILE,
  [A.DT_DIR]: FT.DIRECTORY,
  [A.DT_SOCK]: FT.SOCKET_STREAM,
  [A.DT_LNK]: FT.SYMBOLIC_LINK,
  [A.DT_CHR]: FT.CHARACTER_DEVICE,
  [A.DT_BLK]: FT.BLOCK_DEVICE,
};
