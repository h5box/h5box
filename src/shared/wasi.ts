// WASI preview1 as kernel calls: the one implementation behind the WASI
// programs the kernel runs itself (src/runtime/wasi.ts) and node:wasi
// (src/nodejs/bindings/wasi.ts). It follows uvwasi (MIT licence, Copyright (c)
// 2019 Colin Ihrig and Contributors): the checks of each call, their order,
// and the errors they give.
//
// What the two differ in is mostly behind WasiTable: which descriptor of the
// process a WASI descriptor is, what it may do, and where a path given with
// it leads. node:wasi keeps uvwasi's table and resolves paths as uvwasi does;
// a WASI program's descriptors are the process's own, and the kernel resolves
// its paths. The rest is createWasi()'s `uvwasi`, which a build without
// node:wasi leaves out (H5BOX_UVWASI).
//
// Every function blocks the calling thread until it is done.

import * as A from './abi.ts';
import { MAX_IO_BYTES } from './channel.ts';
import { CLOCK_RES_NS, ClockReadings } from './clock.ts';
import type { KValue } from './codec.ts';
import { E } from './errno.ts';
import { K, type KDirent, type KStat } from './kcalls.ts';
import * as CLOCK from './wasi-types/clockid.ts';
import * as W from './wasi-types/errno.ts';
import * as EVENTTYPE from './wasi-types/eventtype.ts';
import * as FDFLAG from './wasi-types/fdflags.ts';
import * as FT from './wasi-types/filetype.ts';
import * as FST from './wasi-types/fstflags.ts';
import * as O from './wasi-types/oflags.ts';
import * as R from './wasi-types/rights.ts';
import * as SIZE from './wasi-types/sizes.ts';

// --- WASI constants (wasi_types.h) ---------------------------------------------------------------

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
export const werr = (r: number): number => FROM_LINUX[-r] ?? W.NOSYS;

// wasi_rights.h
export const RIGHTS_ALL = (1 << 30) - 1;
const RIGHTS_REGULAR_FILE_BASE =
  R.FD_DATASYNC | R.FD_READ | R.FD_SEEK | R.FD_FDSTAT_SET_FLAGS | R.FD_SYNC | R.FD_TELL | R.FD_WRITE | R.FD_ADVISE |
  R.FD_ALLOCATE | R.FD_FILESTAT_GET | R.FD_FILESTAT_SET_SIZE | R.FD_FILESTAT_SET_TIMES | R.POLL_FD_READWRITE;
export const RIGHTS_DIRECTORY_BASE =
  R.FD_FDSTAT_SET_FLAGS | R.FD_SYNC | R.FD_ADVISE | R.PATH_CREATE_DIRECTORY | R.PATH_CREATE_FILE |
  R.PATH_LINK_SOURCE | R.PATH_LINK_TARGET | R.PATH_OPEN | R.FD_READDIR | R.PATH_READLINK | R.PATH_RENAME_SOURCE |
  R.PATH_RENAME_TARGET | R.PATH_FILESTAT_GET | R.PATH_FILESTAT_SET_SIZE | R.PATH_FILESTAT_SET_TIMES |
  R.FD_FILESTAT_GET | R.FD_FILESTAT_SET_TIMES | R.PATH_SYMLINK | R.PATH_UNLINK_FILE | R.PATH_REMOVE_DIRECTORY |
  R.POLL_FD_READWRITE;
export const RIGHTS_DIRECTORY_INHERITING = RIGHTS_DIRECTORY_BASE | RIGHTS_REGULAR_FILE_BASE;
export const RIGHTS_SOCKET_BASE =
  R.FD_READ | R.FD_FDSTAT_SET_FLAGS | R.FD_WRITE | R.FD_FILESTAT_GET | R.POLL_FD_READWRITE | R.SOCK_SHUTDOWN | R.SOCK_ACCEPT;
const RIGHTS_TTY_BASE = R.FD_READ | R.FD_FDSTAT_SET_FLAGS | R.FD_WRITE | R.FD_FILESTAT_GET | R.POLL_FD_READWRITE;
/** The rights to change the file system: to write, to make, link, rename and remove, to set sizes and times. */
export const RIGHTS_CHANGE =
  R.FD_DATASYNC | R.FD_WRITE | R.FD_ALLOCATE | R.FD_FILESTAT_SET_SIZE | R.FD_FILESTAT_SET_TIMES | R.PATH_CREATE_DIRECTORY |
  R.PATH_CREATE_FILE | R.PATH_LINK_TARGET | R.PATH_RENAME_SOURCE | R.PATH_RENAME_TARGET | R.PATH_FILESTAT_SET_SIZE |
  R.PATH_FILESTAT_SET_TIMES | R.PATH_SYMLINK | R.PATH_REMOVE_DIRECTORY | R.PATH_UNLINK_FILE;

/** Each fdflag but RSYNC and its bit of Linux's open flags: SYNC's is the bit O_SYNC has besides O_DSYNC's. */
const FDFLAGS: [number, number][] = [[FDFLAG.APPEND, A.O_APPEND], [FDFLAG.DSYNC, A.O_DSYNC], [FDFLAG.NONBLOCK, A.O_NONBLOCK], [FDFLAG.SYNC, A.O_SYNC & ~A.O_DSYNC]];
/** Linux's open flags for these fdflags: RSYNC is SYNC (O_RSYNC is O_SYNC), and SYNC is DSYNC as well. */
const openFlags = (fdflags: number): number => {
  if (fdflags & (FDFLAG.RSYNC | FDFLAG.SYNC)) fdflags |= FDFLAG.DSYNC | FDFLAG.SYNC;
  let flags = 0;
  for (const [wasi, linux] of FDFLAGS) if (fdflags & wasi) flags |= linux;
  return flags;
};
/** The fdflags of Linux's open flags (F_GETFL's): O_SYNC is DSYNC | SYNC. */
export const fdflagsOf = (flags: number): number => {
  let fdflags = 0;
  for (const [wasi, linux] of FDFLAGS) if (flags & linux) fdflags |= wasi;
  return fdflags;
};

const RECV_PEEK = 1;
export const LOOKUP_SYMLINK_FOLLOW = 1;
const SUBSCRIPTION_CLOCK_ABSTIME = 1;
const EVENT_FD_READWRITE_HANGUP = 1;
const NS_PER_MS = 1_000_000;
const NS_PER_S = 1_000_000_000n;

/** WASI signal -> Linux signal (uvwasi__translate_to_uv_signal); the rest are ENOSYS. */
const SIGNALS: Record<number, number> = {
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, 11: 11, 12: 12, 13: 13, 14: 14, 15: 15,
  16: 17, 17: 18, 18: 19, 19: 20, 20: 21, 21: 22, 22: 23, 23: 24, 24: 25, 25: 26, 30: 31,
};

/** uv_dirent types (the kernel's d_type) -> WASI file types, as uvwasi_fd_readdir maps them. */
const DIRENT_TYPES: Record<number, number> = {
  [A.DT_REG]: FT.REGULAR_FILE,
  [A.DT_DIR]: FT.DIRECTORY,
  [A.DT_SOCK]: FT.SOCKET_STREAM,
  [A.DT_LNK]: FT.SYMBOLIC_LINK,
  [A.DT_CHR]: FT.CHARACTER_DEVICE,
  [A.DT_BLK]: FT.BLOCK_DEVICE,
};

// --- what the calls are given --------------------------------------------------------------------

/** What the calls need of the thread they run in. */
export interface WasiHost {
  /** A kernel call: its result, or a negative errno. */
  call(nr: number, ...args: KValue[]): KValue;
  /** CLOCK_REALTIME, CLOCK_MONOTONIC and the CPU time the clocks of that name report, in ms. */
  realtime(): number;
  monotonic(): number;
  cputime(): number;
  /** Fills `bytes` (not shared memory, at most 64 KiB) with random bytes. */
  random(bytes: Uint8Array): void;
  /** Sleeps for `ms` without the kernel. */
  sleep(ms: number): void;
  /** Strings of the program (paths, names) from and to its bytes. */
  decode(bytes: Uint8Array): string;
  encode(s: string): Uint8Array;
  /** proc_raise: sends a signal to the thread that raises it, as raise(3) does (uvwasi: to the process). A kernel call's result. */
  raise(signal: number): KValue;
}

/** fd_fdstat_get's answer. */
export interface WasiFdstat {
  type: number;
  flags: number;
  base: number;
  inheriting: number;
}

/** The descriptors of a WASI instance, and where paths given with them lead. */
export interface WasiTable {
  /** The process's descriptor that `id` is, with these rights (uvwasi_fd_table_get): or minus a WASI errno. */
  fd(id: number, base: number, inheriting?: bigint): number;
  fdstat(id: number): WasiFdstat | number;
  /** fd_fdstat_set_rights: a WASI errno. */
  setRights(id: number, base: bigint, inheriting: bigint): number;
  /** The name `id` was preopened under; null when it is not a preopened directory. */
  preopen(id: number): string | null;
  /**
   * Where `path`, given with `id`, leads: a directory descriptor and a path for the kernel, and whether it fell back
   * to the root (a WASI program's wasi-libc paths, runtime/wasi.ts); or a WASI errno. `change`: for a call that changes
   * the file system there, which never falls back.
   */
  resolve(id: number, path: string, lookup: number, change: boolean): Place | number;
  /** uvwasi's path_symlink: its check of the link's contents (`arg`: it as a path argument, or why it is not one), a WASI errno. */
  target?(id: number, target: string, arg: string | number): number;
  /** uvwasi's fd_readdir: the directory `id` is, as resolve() gives places. */
  dir?(id: number): [number, string];
  /**
   * For a call that changes the file system and found nothing at `place`: another place its path names (a WASI
   * program's wasi-libc paths from the root, runtime/wasi.ts), or null.
   */
  instead?(place: Place): Place | null;
  /**
   * The WASI descriptor for one the process just opened, or minus a WASI errno (the caller closes it): by
   * path_open (`wantDir`: only a directory will do), or by sock_accept (no `opened`).
   */
  add(fd: number, opened?: { path: string; wantDir: boolean; accmode: number; base: bigint; inheriting: bigint; dir: number; fallback?: number }): number;
  /** fd_close closed the descriptor `id` was. */
  closed(id: number): void;
  /** fd_renumber: a WASI errno. */
  renumber(from: number, to: number): number;
}

/** Where a path leads: a directory descriptor and a path for the kernel; when it fell back to the root, the mode (lstat) of what is there. */
export type Place = [dir: number, path: string, fallback?: number];

/** The program's memory: views of it that refresh() makes anew once it has grown (the runtime's Mem). */
export interface WasiMemory {
  readonly u8: Uint8Array;
  readonly dv: DataView;
  refresh(): void;
}

/** A WASI instance's state: uvwasi_t. */
export class WasiState {
  readonly fds: WasiTable;
  /** Null until the program's memory is known. */
  mem: WasiMemory | null = null;
  argv: Uint8Array[] = [];
  env: Uint8Array[] = [];

  constructor(fds: WasiTable) {
    this.fds = fds;
  }

  get u8(): Uint8Array {
    return this.mem!.u8;
  }
  get dv(): DataView {
    return this.mem!.dv;
  }

  /** Makes the memory's views current; false before there is a memory. */
  views(): boolean {
    this.mem?.refresh();
    return this.mem !== null;
  }
}

/** One preview1 function, after the checks of its arguments' types. */
export type WasiImpl = (st: WasiState, ...args: any[]) => number | void;

export interface Wasi {
  /** The preview1 functions by name: one letter per argument (i: a uint32 as a number, I: 64 bits as a BigInt), and the function. */
  readonly functions: Record<string, [string, WasiImpl]>;
  /** uvwasi__get_filetype_by_fd: the WASI file type of a descriptor of the process, or minus a WASI errno. */
  typeOf(fd: number): number;
  /** uvwasi__get_rights: the base and inheriting rights of a descriptor of that type, opened that way. */
  rightsOf(fd: number, accmode: number | null, type: number): [number, number];
}

/** A bounds check of the C++ wrappers (uvwasi_serdes_check_bounds). */
const inBounds = (st: WasiState, offset: number, size: number): boolean => st.u8.length > offset && size <= st.u8.length - offset;

/**
 * False in a build that has no node:wasi: scripts/build.mjs defines it for its bundles, the process worker's among them
 * (node:wasi is the Node.js runtime's, tools/nodejs/build.mjs). Elsewhere it is not defined.
 */
declare const H5BOX_UVWASI: boolean;

/**
 * `uvwasi`: the calls do what uvwasi does where that is not what Linux would do (node:wasi): fd_readdir leaves out "."
 * and ".." and inode numbers, times are set in whole seconds, a socket at its end reads as EAGAIN, symbolic links the
 * lookup flags ask for are followed by the table's resolve() (otherwise by the kernel), and so on.
 */
export function createWasi(host: WasiHost, uvwasi: boolean): Wasi {
  /** `uvwasi`, and false where H5BOX_UVWASI is: a constant there, and the bundle leaves out what it would do. */
  const uv = (typeof H5BOX_UVWASI !== 'boolean' || H5BOX_UVWASI) && uvwasi;
  const call =(nr: number, ...args: KValue[]): KValue => host.call(nr, ...args);
  /** For calls whose only successful result is a number. */
  const n = (nr: number, ...args: KValue[]): number => host.call(nr, ...args) as number;
  const ns = (ms: number): bigint => BigInt(Math.round(ms * NS_PER_MS));
  /** This thread's readings of the clocks. */
  const clocks = new ClockReadings();
  let scratch: Uint8Array | null = null;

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
  const isTty = (fd: number): boolean => call(K.ioctl, fd, A.TCGETS, null) instanceof Object;
  const typeOf = (fd: number): number => {
    const st = call(K.fstat, fd);
    if (typeof st === 'number') return -st === E.BADF ? -W.BADF : FT.CHARACTER_DEVICE;
    const mode = (st as unknown as KStat).mode;
    const type = fileType(mode);
    if (type === FT.SOCKET_STREAM && (mode & A.S_IFMT) === A.S_IFSOCK) {
      const t = call(K.getsockopt, fd, A.SOL_SOCKET, A.SO_TYPE);
      if (t === A.SOCK_DGRAM) return FT.SOCKET_DGRAM;
    }
    return type;
  };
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

  /** Reads a string argument: EINVAL when it has a NUL before its last byte (uvwasi__resolve_path's check). */
  const pathArg = (st: WasiState, ptr: number, len: number): string | number => {
    const raw = st.u8.slice(ptr, ptr + len);
    const nul = raw.indexOf(0);
    if (len === 0 || (nul >= 0 && nul !== len - 1)) return W.INVAL;
    return host.decode(nul >= 0 ? raw.subarray(0, nul) : raw);
  };

  /**
   * The times of a set-times call as utimensat takes them: milliseconds, each with UTIME_NOW, UTIME_OMIT or 0.
   * uvwasi (uvwasi__get_filestat_set_times) reads the clock and the file's times itself, and sets whole
   * seconds, as libuv takes them.
   */
  const setTimes = (atim: bigint, mtim: bigint, flags: number, current: () => KStat | number): number[] | number => {
    if (uv) {
      let now = 0n;
      if (flags & (FST.ATIM_NOW | FST.MTIM_NOW)) now = ns(host.realtime());
      let old: KStat | null = null;
      if ((flags & (FST.ATIM | FST.ATIM_NOW)) === 0 || (flags & (FST.MTIM | FST.MTIM_NOW)) === 0) {
        const r = current();
        if (typeof r === 'number') return r;
        old = r;
      }
      const pick = (given: bigint, set: number, setNow: number, was: number): number => {
        const t = flags & setNow ? now : flags & set ? given : ns(was);
        return Number(t / NS_PER_S) * 1000;
      };
      return [pick(atim, FST.ATIM, FST.ATIM_NOW, old?.atime ?? 0), 0, pick(mtim, FST.MTIM, FST.MTIM_NOW, old?.mtime ?? 0), 0];
    }
    const one = (given: bigint, set: number, setNow: number): number[] =>
      flags & setNow ? [0, A.UTIME_NOW] : flags & set ? [Number(given) / NS_PER_MS, 0] : [0, A.UTIME_OMIT];
    return [...one(atim, FST.ATIM, FST.ATIM_NOW), ...one(mtim, FST.MTIM, FST.MTIM_NOW)];
  };
  const badFstFlags = (f: number): boolean =>
    (f & ~(FST.ATIM | FST.ATIM_NOW | FST.MTIM | FST.MTIM_NOW)) !== 0 ||
    (f & (FST.ATIM | FST.ATIM_NOW)) === (FST.ATIM | FST.ATIM_NOW) ||
    (f & (FST.MTIM | FST.MTIM_NOW)) === (FST.MTIM | FST.MTIM_NOW);

  const writeFilestat = (st: WasiState, ptr: number, s: KStat): void => {
    const dv = st.dv;
    dv.setBigUint64(ptr, BigInt(s.dev), true);
    dv.setBigUint64(ptr + 8, BigInt(s.ino), true);
    dv.setUint8(ptr + 16, fileType(s.mode));
    dv.setBigUint64(ptr + 24, BigInt(s.nlink), true);
    dv.setBigUint64(ptr + 32, BigInt(s.size), true);
    dv.setBigUint64(ptr + 40, ns(s.atime), true);
    dv.setBigUint64(ptr + 48, ns(s.mtime), true);
    dv.setBigUint64(ptr + 56, ns(s.ctime), true);
  };

  /** The (iovec) buffers of a call, after uvwasi_serdes_readv_iovec_t's checks: [ptr, len] pairs or EOVERFLOW. */
  const iovecs = (st: WasiState, ptr: number, count: number): number[] | number => {
    const out: number[] = [];
    for (let i = 0; i < count; i++) {
      const buf = st.dv.getUint32(ptr + i * SIZE.iovec, true);
      const len = st.dv.getUint32(ptr + i * SIZE.iovec + 4, true);
      if (!inBounds(st, buf, len)) return W.OVERFLOW;
      out.push(buf, len);
    }
    return out;
  };
  const sizeOf = (bufs: number[]): number => {
    let total = 0;
    for (let i = 0; i < bufs.length; i += 2) total += bufs[i + 1];
    return total;
  };
  /** Puts `data` into the buffers from byte `skip` of them on. */
  const scatter = (st: WasiState, bufs: number[], data: Uint8Array, skip: number): void => {
    let from = 0;
    for (let i = 0; i < bufs.length && from < data.length; i += 2) {
      const len = bufs[i + 1];
      if (skip >= len) {
        skip -= len;
        continue;
      }
      const take = Math.min(len - skip, data.length - from);
      st.u8.set(data.subarray(from, from + take), bufs[i] + skip);
      from += take;
      skip = 0;
    }
  };
  /** Whether reading `fd` never waits: a regular file or a block device, not a pipe, socket or terminal. */
  const waitless = (fd: number): boolean => {
    const s = stat(call(K.fstat, fd));
    const type = typeof s === 'number' ? 0 : s.mode & A.S_IFMT;
    return type === A.S_IFREG || type === A.S_IFBLK;
  };
  /**
   * Reads into the buffers (readv / preadv): one kernel read per MAX_IO_BYTES; a short read ends it, and so does a whole one
   * from what a read may wait on (a pipe gives what it has, and the next read would wait for more).
   */
  const readv = (st: WasiState, fd: number, bufs: number[], pos: number): number => {
    const total = sizeOf(bufs);
    let done = 0;
    // With nothing to read, the kernel still says whether the descriptor is one to read from (uvwasi's table has said).
    for (let first = !uv; first || done < total; first = false) {
      const want = Math.min(total - done, MAX_IO_BYTES);
      const r = pos < 0 ? call(K.read, fd, want) : call(K.pread, fd, want, pos + done);
      if (typeof r === 'number') {
        if (done > 0) break;
        return -werr(r);
      }
      const data = r as Uint8Array;
      scatter(st, bufs, data, done);
      done += data.length;
      if (data.length < want || (pos < 0 && done < total && !waitless(fd))) break;
    }
    return done;
  };
  /** Writes the buffers (writev / pwritev). */
  const writev = (st: WasiState, fd: number, bufs: number[], pos: number): number => {
    const total = sizeOf(bufs);
    let data: Uint8Array;
    if (bufs.length === 2) data = st.u8.subarray(bufs[0], bufs[0] + total);
    else {
      data = new Uint8Array(total);
      for (let i = 0, at = 0; i < bufs.length; i += 2) {
        data.set(st.u8.subarray(bufs[i], bufs[i] + bufs[i + 1]), at);
        at += bufs[i + 1];
      }
    }
    let done = 0;
    for (let first = !uv; first || done < total; first = false) {
      const chunk = data.subarray(done, done + MAX_IO_BYTES);
      const r = pos < 0 ? n(K.write, fd, chunk) : n(K.pwrite, fd, chunk, pos + done);
      if (r < 0) {
        if (done > 0) break;
        return -werr(r);
      }
      done += r;
      if (r < chunk.length) break;
    }
    return done;
  };

  const functions: Record<string, [string, WasiImpl]> = {};
  const def = (name: string, sig: string, impl: WasiImpl): void => {
    functions[name] = [sig, impl];
  };
  const result = (r: unknown): number => (typeof r === 'number' && r < 0 ? werr(r) : W.SUCCESS);

  // --- args, environment, clocks, random ---
  const strings = (list: Uint8Array[]) => ({ count: list.length, size: list.reduce((sum, s) => sum + s.length + 1, 0) });
  const putStrings = (st: WasiState, list: Uint8Array[], ptrs: number, buf: number): number => {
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
  const putSizes = (st: WasiState, list: Uint8Array[], countPtr: number, sizePtr: number): number => {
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
    // uvwasi says 1 ns, which is what Linux says of these clocks; a WASI program is told what WALI's clock_getres says.
    st.dv.setBigUint64(ptr, uv ? 1n : BigInt(CLOCK_RES_NS), true);
    return W.SUCCESS;
  });
  def('clock_time_get', 'iIi', (st, id: number, _precision: bigint, ptr: number) => {
    if (!inBounds(st, ptr, 8)) return W.OVERFLOW;
    let t: number;
    if (id === CLOCK.MONOTONIC) t = host.monotonic();
    else if (id === CLOCK.REALTIME) t = host.realtime();
    else if (id === CLOCK.PROCESS_CPUTIME_ID || id === CLOCK.THREAD_CPUTIME_ID) t = host.cputime();
    else return W.INVAL;
    clocks.read(id, t);
    st.dv.setBigUint64(ptr, BigInt(clocks.sec) * NS_PER_S + BigInt(clocks.nsec), true);
    return W.SUCCESS;
  });
  def('random_get', 'ii', (st, ptr: number, len: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    // getRandomValues takes neither shared memory nor more than 64 KiB at a time.
    scratch ??= new Uint8Array(65536);
    for (let done = 0; done < len; done += scratch.length) {
      const take = Math.min(scratch.length, len - done);
      host.random(scratch.subarray(0, take));
      st.u8.set(scratch.subarray(0, take), ptr + done);
    }
    return W.SUCCESS;
  });
  def('sched_yield', '', () => W.SUCCESS);
  def('proc_exit', 'i', (_st, code: number) => {
    call(K.exit_group, code | 0);
  });
  def('proc_raise', 'i', (_st, sig: number) => {
    const signal = SIGNALS[sig];
    if (signal === undefined) return W.NOSYS;
    return result(host.raise(signal));
  });

  // --- descriptors ---
  def('fd_advise', 'iIIi', (st, id: number, _offset: bigint, _len: bigint, advice: number) => {
    if (advice > 5) return W.INVAL;
    const fd = st.fds.fd(id, R.FD_ADVISE);
    if (fd < 0) return -fd;
    const s = stat(call(K.fstat, fd));
    if (typeof s === 'number') return s;
    return (s.mode & A.S_IFMT) === A.S_IFDIR ? W.BADF : W.SUCCESS;
  });
  def('fd_allocate', 'iII', (st, id: number, offset: bigint, len: bigint) => {
    const fd = st.fds.fd(id, R.FD_ALLOCATE);
    if (fd < 0) return -fd;
    return result(call(K.fallocate, fd, 0, Number(offset), Number(len)));
  });
  def('fd_close', 'i', (st, id: number) => {
    const fd = st.fds.fd(id, 0);
    if (fd < 0) return -fd;
    const r = n(K.close, fd);
    if (r < 0) return werr(r);
    st.fds.closed(id);
    return W.SUCCESS;
  });
  const sync = (right: number) => (st: WasiState, id: number) => {
    const fd = st.fds.fd(id, right);
    return fd < 0 ? -fd : result(call(K.fsync, fd));
  };
  def('fd_datasync', 'i', sync(R.FD_DATASYNC));
  def('fd_sync', 'i', sync(R.FD_SYNC));
  def('fd_fdstat_get', 'ii', (st, id: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.fdstat)) return W.OVERFLOW;
    const s = st.fds.fdstat(id);
    if (typeof s === 'number') return s;
    st.dv.setUint8(ptr, s.type);
    st.dv.setUint16(ptr + 2, s.flags, true);
    st.dv.setBigUint64(ptr + 8, BigInt(s.base), true);
    st.dv.setBigUint64(ptr + 16, BigInt(s.inheriting), true);
    return W.SUCCESS;
  });
  def('fd_fdstat_set_flags', 'ii', (st, id: number, flags: number) => {
    const fd = st.fds.fd(id, R.FD_FDSTAT_SET_FLAGS);
    if (fd < 0) return -fd;
    return result(call(K.fcntl, fd, A.F_SETFL, openFlags(flags)));
  });
  def('fd_fdstat_set_rights', 'iII', (st, id: number, base: bigint, inheriting: bigint) => st.fds.setRights(id, base, inheriting));
  def('fd_filestat_get', 'ii', (st, id: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.filestat)) return W.OVERFLOW;
    const fd = st.fds.fd(id, R.FD_FILESTAT_GET);
    if (fd < 0) return -fd;
    const s = stat(call(K.fstat, fd));
    if (typeof s === 'number') return s;
    writeFilestat(st, ptr, s);
    return W.SUCCESS;
  });
  def('fd_filestat_set_size', 'iI', (st, id: number, size: bigint) => {
    const fd = st.fds.fd(id, R.FD_FILESTAT_SET_SIZE);
    return fd < 0 ? -fd : result(call(K.ftruncate, fd, Number(BigInt.asIntN(64, size))));
  });
  def('fd_filestat_set_times', 'iIIi', (st, id: number, atim: bigint, mtim: bigint, flags: number) => {
    if (badFstFlags(flags)) return W.INVAL;
    const fd = st.fds.fd(id, R.FD_FILESTAT_SET_TIMES);
    if (fd < 0) return -fd;
    const times = setTimes(atim, mtim, flags, () => stat(call(K.fstat, fd)));
    if (typeof times === 'number') return times;
    return result(call(K.utimensat, fd, null, times, 0));
  });
  const io = (rights: number, positioned: boolean, write: boolean) => (st: WasiState, id: number, iovs: number, count: number, ...rest: any[]) => {
    const offset: bigint = positioned ? rest[0] : 0n;
    const resultPtr: number = positioned ? rest[1] : rest[0];
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, resultPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    if (positioned && offset > 0x7fffffffffffffffn) return W.INVAL;
    const fd = st.fds.fd(id, rights);
    if (fd < 0) return -fd;
    let done = 0;
    if (count > 0 || !uv) {
      done = (write ? writev : readv)(st, fd, bufs, positioned ? Number(offset) : -1);
      if (done < 0) return -done;
    }
    st.dv.setUint32(resultPtr, done, true);
    return W.SUCCESS;
  };
  def('fd_read', 'iiii', io(R.FD_READ, false, false));
  def('fd_pread', 'iiiIi', io(R.FD_READ | R.FD_SEEK, true, false));
  def('fd_write', 'iiii', io(R.FD_WRITE, false, true));
  def('fd_pwrite', 'iiiIi', io(R.FD_WRITE | R.FD_SEEK, true, true));
  def('fd_prestat_get', 'ii', (st, id: number, ptr: number) => {
    if (!inBounds(st, ptr, SIZE.prestat)) return W.OVERFLOW;
    const fd = st.fds.fd(id, 0);
    if (fd < 0) return -fd;
    const name = st.fds.preopen(id);
    // A descriptor that is not a preopened directory: wasi-libc looks for them from 3 up until EBADF.
    if (name === null) return uv ? W.INVAL : W.BADF;
    st.dv.setUint8(ptr, 0);
    st.dv.setUint32(ptr + 4, host.encode(name).length, true);
    return W.SUCCESS;
  });
  def('fd_prestat_dir_name', 'iii', (st, id: number, ptr: number, len: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const fd = st.fds.fd(id, 0);
    if (fd < 0) return -fd;
    const path = st.fds.preopen(id);
    if (path === null) return W.BADF;
    const name = host.encode(path);
    if (name.length > len) return uv ? W.NOBUFS : W.NAMETOOLONG;
    st.u8.set(name, ptr);
    return W.SUCCESS;
  });
  def('fd_readdir', 'iiiIi', (st, id: number, ptr: number, len: number, cookie: bigint, usedPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, usedPtr, 4)) return W.OVERFLOW;
    const fd = st.fds.fd(id, R.FD_READDIR);
    if (fd < 0) return -fd;
    let used = 0;
    /** Writes an entry (as much of its name as fits); false once there is no room: the buffer is then all used. */
    const put = (d: KDirent, next: bigint, ino: bigint): boolean => {
      if (used + SIZE.dirent > len) {
        used = len;
        return false;
      }
      const name = host.encode(d.name);
      const ent = ptr + used;
      st.dv.setBigUint64(ent, next, true);
      st.dv.setBigUint64(ent + 8, ino, true);
      st.dv.setUint32(ent + 16, name.length, true);
      st.dv.setUint8(ent + 20, DIRENT_TYPES[d.type] ?? FT.UNKNOWN);
      st.u8.fill(0, ent + 21, ent + 24);
      used += SIZE.dirent;
      const take = Math.min(name.length, len - used);
      st.u8.set(name.subarray(0, take), ptr + used);
      used += take;
      return used < len;
    };
    let err = 0;
    if (uv) {
      // As uvwasi does: open the directory anew by its path, skip `cookie` entries; no "." and "..", no inode numbers.
      const [at, path] = st.fds.dir!(id);
      const dir = n(K.openat, at, path, A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC, 0);
      if (dir < 0) return werr(dir);
      const entries: KDirent[] = [];
      for (;;) {
        const batch = call(K.getdents, dir, 65536) as unknown as KDirent[] | number;
        if (typeof batch === 'number') err = werr(batch);
        if (typeof batch === 'number' || batch.length === 0) break;
        for (const d of batch) if (d.name !== '.' && d.name !== '..') entries.push(d);
      }
      call(K.close, dir);
      if (err) return err;
      for (let i = Number(cookie > BigInt(entries.length) ? BigInt(entries.length) : cookie); i < entries.length && put(entries[i], BigInt(i + 1), 0n); i++);
    } else {
      // The program's own descriptor, from the position the cookie is (an entry's d_off): what is removed meanwhile
      // moves nothing. A directory opened only as a path (a preopened one the process may not read) is read anew.
      let dir = fd;
      const from = Number(cookie > 0x7fffffffn ? 0x7fffffffn : cookie);
      let r = n(K.lseek, dir, from, A.SEEK_SET);
      if (r === -E.BADF) {
        dir = n(K.openat, fd, '.', A.O_RDONLY | A.O_DIRECTORY | A.O_CLOEXEC, 0);
        if (dir < 0) return werr(dir);
        r = n(K.lseek, dir, from, A.SEEK_SET);
      }
      for (;;) {
        if (r < 0) {
          err = werr(r);
          break;
        }
        // About as many entries as fit (a record takes about what a WASI entry does), and never too few for one.
        const batch = call(K.getdents, dir, Math.max(len - used, 512)) as unknown as KDirent[] | number;
        if (typeof batch === 'number') r = batch;
        else if (batch.length === 0 || !batch.every((d) => put(d, BigInt(d.off), BigInt(d.ino)))) break;
      }
      if (dir !== fd) call(K.close, dir);
      if (err) return err;
    }
    st.dv.setUint32(usedPtr, used, true);
    return W.SUCCESS;
  });
  def('fd_renumber', 'ii', (st, from: number, to: number) => st.fds.renumber(from, to));
  const seek = (st: WasiState, id: number, right: number, offset: bigint, whence: number, ptr: number): number => {
    if (!inBounds(st, ptr, 8)) return W.OVERFLOW;
    const fd = st.fds.fd(id, right);
    if (fd < 0) return -fd;
    if (whence > 2) return W.INVAL;
    const r = n(K.lseek, fd, Number(offset), whence === 0 ? A.SEEK_SET : whence === 1 ? A.SEEK_CUR : A.SEEK_END);
    if (r < 0) return werr(r);
    st.dv.setBigUint64(ptr, BigInt(r), true);
    return W.SUCCESS;
  };
  def('fd_seek', 'iIii', (st, id: number, offset: bigint, whence: number, ptr: number) =>
    seek(st, id, R.FD_SEEK, BigInt.asIntN(64, offset), whence, ptr),
  );
  def('fd_tell', 'ii', (st, id: number, ptr: number) => seek(st, id, R.FD_TELL, 0n, 1, ptr));

  // --- paths ---
  /** Where the path of a path call leads (a directory descriptor and a path for the kernel), or a WASI errno. */
  const at = (st: WasiState, id: number, right: number, ptr: number, len: number, flags: number): Place | number => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const fd = st.fds.fd(id, right);
    if (fd < 0) return -fd;
    const p = pathArg(st, ptr, len);
    return typeof p === 'number' ? p : st.fds.resolve(id, p, flags, (right & RIGHTS_CHANGE) !== 0);
  };
  /**
   * run() at `places`, for a call that changes the file system there. When it finds nothing (ENOENT), it runs again
   * with the other place a path names (WasiTable.instead): one path that way, then the next, then all; so a path
   * found where it was given stays there.
   */
  const change = (st: WasiState, places: Place[], run: (...at: Place[]) => KValue): KValue => {
    let r = run(...places);
    if (r !== -E.NOENT || !st.fds.instead) return r;
    const other = places.map((p) => st.fds.instead!(p));
    for (let m = 1; m < 1 << places.length && r === -E.NOENT; m++) {
      const at = places.map((p, i) => (m & (1 << i) ? other[i] : p));
      if (at.every((p) => p)) r = run(...(at as Place[]));
    }
    return r;
  };
  /** AT_SYMLINK_NOFOLLOW, unless the kernel is to follow the link the lookup flags say to follow. */
  const nofollow = (flags: number): number => (uv || !(flags & LOOKUP_SYMLINK_FOLLOW) ? A.AT_SYMLINK_NOFOLLOW : 0);
  def('path_create_directory', 'iii', (st, id: number, ptr: number, len: number) => {
    const p = at(st, id, R.PATH_CREATE_DIRECTORY, ptr, len, 0);
    return typeof p === 'number' ? p : result(change(st, [p], (q) => call(K.mkdirat, q[0], q[1], 0o777)));
  });
  def('path_filestat_get', 'iiiii', (st, id: number, flags: number, ptr: number, len: number, buf: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, buf, SIZE.filestat)) return W.OVERFLOW;
    const p = at(st, id, R.PATH_FILESTAT_GET, ptr, len, flags);
    if (typeof p === 'number') return p;
    const s = stat(call(K.fstatat, p[0], p[1], nofollow(flags)));
    if (typeof s === 'number') return s;
    writeFilestat(st, buf, s);
    return W.SUCCESS;
  });
  def('path_filestat_set_times', 'iiiiIIi', (st, id: number, flags: number, ptr: number, len: number, atim: bigint, mtim: bigint, fst: number) => {
    if (!inBounds(st, ptr, len)) return W.OVERFLOW;
    const fd = st.fds.fd(id, R.PATH_FILESTAT_SET_TIMES);
    if (fd < 0) return -fd;
    if (badFstFlags(fst)) return W.INVAL;
    const p = at(st, id, R.PATH_FILESTAT_SET_TIMES, ptr, len, flags);
    if (typeof p === 'number') return p;
    const follow = nofollow(flags);
    const times = setTimes(atim, mtim, fst, () => stat(call(K.fstatat, p[0], p[1], follow)));
    if (typeof times === 'number') return times;
    return result(change(st, [p], (q) => call(K.utimensat, q[0], q[1], times, follow)));
  });
  /** Two paths, as path_link and path_rename take them: the rights of both, on one descriptor when they are the same. */
  const two = (st: WasiState, oldId: number, oldRight: number, oldPtr: number, oldLen: number, oldFlags: number, newId: number, newRight: number, newPtr: number, newLen: number): [Place, Place] | number => {
    if (!inBounds(st, oldPtr, oldLen) || !inBounds(st, newPtr, newLen)) return W.OVERFLOW;
    const check = oldId === newId ? st.fds.fd(oldId, oldRight | newRight) : st.fds.fd(oldId, oldRight);
    if (check < 0) return -check;
    if (oldId !== newId) {
      const other = st.fds.fd(newId, newRight);
      if (other < 0) return -other;
    }
    const a = at(st, oldId, oldRight, oldPtr, oldLen, oldFlags);
    if (typeof a === 'number') return a;
    const b = at(st, newId, newRight, newPtr, newLen, 0);
    if (typeof b === 'number') return b;
    return [a, b];
  };
  def('path_link', 'iiiiiii', (st, oldId: number, oldFlags: number, oldPtr: number, oldLen: number, newId: number, newPtr: number, newLen: number) => {
    const p = two(st, oldId, R.PATH_LINK_SOURCE, oldPtr, oldLen, oldFlags, newId, R.PATH_LINK_TARGET, newPtr, newLen);
    if (typeof p === 'number') return p;
    // Only the new name changes anything: the file is looked for as any is.
    const [a, b] = p;
    return result(change(st, [b], (q) => call(K.linkat, a[0], a[1], q[0], q[1], nofollow(oldFlags) ? 0 : A.AT_SYMLINK_FOLLOW)));
  });
  def('path_rename', 'iiiiii', (st, oldId: number, oldPtr: number, oldLen: number, newId: number, newPtr: number, newLen: number) => {
    const p = two(st, oldId, R.PATH_RENAME_SOURCE, oldPtr, oldLen, 0, newId, R.PATH_RENAME_TARGET, newPtr, newLen);
    return typeof p === 'number' ? p : result(change(st, p, (a, b) => call(K.renameat, a[0], a[1], b[0], b[1], 0)));
  });
  def('path_open', 'iiiiiIIii', (st, dirId: number, dirflags: number, ptr: number, len: number, oflags: number, base: bigint, inheriting: bigint, fdflags: number, fdPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, fdPtr, 4)) return W.OVERFLOW;
    const wantDir = (oflags & O.DIRECTORY) !== 0;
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
    if (wantDir) flags |= A.O_DIRECTORY;
    if (oflags & O.EXCL) flags |= A.O_EXCL;
    if (oflags & O.TRUNC) {
      flags |= A.O_TRUNC;
      neededBase |= R.PATH_FILESTAT_SET_SIZE;
    }
    flags |= openFlags(fdflags);
    if (fdflags & FDFLAG.DSYNC) neededInheriting |= BigInt(R.FD_DATASYNC);
    if (fdflags & (FDFLAG.RSYNC | FDFLAG.SYNC)) neededInheriting |= BigInt(R.FD_SYNC);
    if (wantWrite && (flags & (A.O_APPEND | A.O_TRUNC)) === 0) neededInheriting |= BigInt(R.FD_SEEK);
    const dir = st.fds.fd(dirId, neededBase, neededInheriting);
    if (dir < 0) return -dir;
    const p = pathArg(st, ptr, len);
    if (typeof p === 'number') return p;
    const changes = wantWrite || (oflags & (O.CREAT | O.EXCL | O.TRUNC)) !== 0;
    const where = st.fds.resolve(dirId, p, dirflags, changes);
    if (typeof where === 'number') return where;
    if (!uv && !(dirflags & LOOKUP_SYMLINK_FOLLOW)) flags |= A.O_NOFOLLOW;
    let used = where;
    const open = (q: Place): number => n(K.openat, (used = q)[0], q[1], flags | A.O_CLOEXEC, 0o666);
    const fd = changes ? (change(st, [where], open) as number) : open(where);
    if (fd < 0) return werr(fd);
    const id = st.fds.add(fd, { path: used[1], wantDir, accmode, base, inheriting, dir: dirId, fallback: used[2] });
    if (id < 0) {
      call(K.close, fd);
      return -id;
    }
    st.dv.setUint32(fdPtr, id, true);
    return W.SUCCESS;
  });
  def('path_readlink', 'iiiiii', (st, id: number, ptr: number, len: number, buf: number, bufLen: number, usedPtr: number) => {
    if (!inBounds(st, ptr, len) || !inBounds(st, buf, bufLen) || !inBounds(st, usedPtr, 4)) return W.OVERFLOW;
    const p = at(st, id, R.PATH_READLINK, ptr, len, 0);
    if (typeof p === 'number') return p;
    const target = call(K.readlinkat, p[0], p[1]);
    if (typeof target === 'number') return werr(target);
    const bytes = host.encode(target as string);
    if (uv) {
      if (bytes.length >= bufLen) return W.NOBUFS;
      st.u8[buf + bytes.length] = 0;
    }
    // readlink(2): what does not fit is cut off.
    const take = Math.min(bytes.length, bufLen);
    st.u8.set(bytes.subarray(0, take), buf);
    st.dv.setUint32(usedPtr, take, true);
    return W.SUCCESS;
  });
  def('path_remove_directory', 'iii', (st, id: number, ptr: number, len: number) => {
    const p = at(st, id, R.PATH_REMOVE_DIRECTORY, ptr, len, 0);
    return typeof p === 'number' ? p : result(change(st, [p], (q) => call(K.unlinkat, q[0], q[1], A.AT_REMOVEDIR)));
  });
  def('path_unlink_file', 'iii', (st, id: number, ptr: number, len: number) => {
    const p = at(st, id, R.PATH_UNLINK_FILE, ptr, len, 0);
    return typeof p === 'number' ? p : result(change(st, [p], (q) => call(K.unlinkat, q[0], q[1], 0)));
  });
  def('path_symlink', 'iiiii', (st, oldPtr: number, oldLen: number, id: number, newPtr: number, newLen: number) => {
    if (!inBounds(st, oldPtr, oldLen) || !inBounds(st, newPtr, newLen)) return W.OVERFLOW;
    const fd = st.fds.fd(id, R.PATH_SYMLINK);
    if (fd < 0) return -fd;
    const raw = st.u8.slice(oldPtr, oldPtr + oldLen);
    const nul = raw.indexOf(0);
    const target = host.decode(nul >= 0 ? raw.subarray(0, nul) : raw);
    if (uv) {
      const refused = st.fds.target!(id, target, pathArg(st, oldPtr, oldLen));
      if (refused) return refused;
    }
    const p = at(st, id, R.PATH_SYMLINK, newPtr, newLen, 0);
    return typeof p === 'number' ? p : result(change(st, [p], (q) => call(K.symlinkat, target, q[0], q[1])));
  });

  // --- poll_oneoff ---
  def('poll_oneoff', 'iiii', (st, inPtr: number, outPtr: number, count: number, neventsPtr: number) => {
    if (!inBounds(st, inPtr, count * SIZE.subscription) || !inBounds(st, outPtr, count * SIZE.event) || !inBounds(st, neventsPtr, 4)) return W.OVERFLOW;
    if (count === 0) return W.INVAL;
    const dv = st.dv;
    let timeout = -1;
    let timerUserdata = 0n;
    const watched: { userdata: bigint; type: number; fd: number; error: number }[] = [];
    for (let i = 0; i < count; i++) {
      const s = inPtr + i * SIZE.subscription;
      const userdata = dv.getBigUint64(s, true);
      const type = dv.getUint8(s + 8);
      if (type === EVENTTYPE.CLOCK) {
        let t = dv.getBigUint64(s + 24, true);
        if (dv.getUint16(s + 40, true) & SUBSCRIPTION_CLOCK_ABSTIME) {
          const now = ns(dv.getUint32(s + 16, true) === CLOCK.MONOTONIC ? host.monotonic() : host.realtime());
          t = t > now ? t - now : 0n;
        }
        const ms = Number(t) / NS_PER_MS;
        if (timeout < 0 || ms < timeout) {
          timeout = ms;
          timerUserdata = userdata;
        }
      } else if (type === EVENTTYPE.FD_READ || type === EVENTTYPE.FD_WRITE) {
        const fd = st.fds.fd(dv.getUint32(s + 16, true), R.POLL_FD_READWRITE | (type === EVENTTYPE.FD_READ ? R.FD_READ : R.FD_WRITE));
        if (fd < 0 && fd !== -W.BADF) return -fd;
        watched.push({ userdata, type, fd: fd < 0 ? -1 : fd, error: fd < 0 ? -fd : 0 });
      } else return W.INVAL;
    }
    let events = 0;
    const put = (userdata: bigint, error: number, type: number, flags: number): void => {
      const ev = outPtr + events++ * SIZE.event;
      st.u8.fill(0, ev, ev + SIZE.event);
      dv.setBigUint64(ev, userdata, true);
      dv.setUint16(ev + 8, error, true);
      dv.setUint8(ev + 10, type);
      dv.setUint16(ev + 24, flags, true);
    };
    const live = watched.filter((w) => w.fd >= 0);
    let revents: number[] = [];
    if (live.length > 0 && !watched.some((w) => w.error)) {
      const r = call(K.poll, live.map((w) => w.fd), live.map((w) => (w.type === EVENTTYPE.FD_READ ? A.POLLIN : A.POLLOUT)), timeout < 0 ? -1 : Math.ceil(timeout), null);
      if (typeof r === 'number') return werr(r);
      revents = r as number[];
    } else if (watched.length === 0 && timeout > 0) {
      host.sleep(timeout);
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
    if (events === 0 && timeout >= 0) put(timerUserdata, 0, EVENTTYPE.CLOCK, 0);
    dv.setUint32(neventsPtr, events, true);
    return W.SUCCESS;
  });

  // --- sockets (uvwasi only has the preopened sockets Node never makes: here they are the process's sockets) ---
  def('sock_accept', 'iii', (st, id: number, flags: number, ptr: number) => {
    if (!inBounds(st, ptr, 4)) return W.OVERFLOW;
    if (flags & ~FDFLAG.NONBLOCK) return W.NOTSUP;
    const fd = st.fds.fd(id, RIGHTS_SOCKET_BASE);
    if (fd < 0) return -fd;
    const r = call(K.accept, fd, A.SOCK_CLOEXEC | (flags & FDFLAG.NONBLOCK ? A.SOCK_NONBLOCK : 0));
    if (typeof r === 'number') return werr(r);
    st.dv.setUint32(ptr, st.fds.add((r as { fd: number }).fd), true);
    return W.SUCCESS;
  });
  def('sock_recv', 'iiiiii', (st, id: number, iovs: number, count: number, riFlags: number, lenPtr: number, flagsPtr: number) => {
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, lenPtr, 4) || !inBounds(st, flagsPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    // uvwasi reads into the first buffer and takes no flags; the kernel peeks (it does not wait for all, RECV_WAITALL).
    if (riFlags & ~(uv ? 0 : RECV_PEEK)) return W.NOTSUP;
    const fd = st.fds.fd(id, RIGHTS_SOCKET_BASE);
    if (fd < 0) return -fd;
    if (count === 0) return W.INVAL;
    const want = uv ? bufs[1] : Math.min(sizeOf(bufs), MAX_IO_BYTES);
    const r = call(K.recvfrom, fd, want, riFlags & RECV_PEEK ? A.MSG_PEEK : 0);
    if (typeof r === 'number') return werr(r);
    const data = (r as { data: Uint8Array }).data;
    if (data.length === 0 && uv) return W.AGAIN;
    scatter(st, bufs, data, 0);
    st.dv.setUint32(lenPtr, data.length, true);
    if (!uv) st.dv.setUint16(flagsPtr, 0, true);
    return W.SUCCESS;
  });
  def('sock_send', 'iiiii', (st, id: number, iovs: number, count: number, siFlags: number, lenPtr: number) => {
    if (!inBounds(st, iovs, count * SIZE.iovec) || !inBounds(st, lenPtr, 4)) return W.OVERFLOW;
    const bufs = iovecs(st, iovs, count);
    if (typeof bufs === 'number') return bufs;
    if (siFlags !== 0) return W.INVAL;
    const fd = st.fds.fd(id, RIGHTS_SOCKET_BASE);
    if (fd < 0) return -fd;
    const done = writev(st, fd, bufs, -1);
    if (done < 0) return -done;
    st.dv.setUint32(lenPtr, done, true);
    return W.SUCCESS;
  });
  def('sock_shutdown', 'ii', (st, id: number, how: number) => {
    // uvwasi shuts down the writing side only.
    if (uv ? how & ~2 : how > 3) return W.NOTSUP;
    const fd = st.fds.fd(id, RIGHTS_SOCKET_BASE);
    if (fd < 0) return -fd;
    if (uv) return how ? result(call(K.shutdown, fd, A.SHUT_WR)) : W.SUCCESS;
    // SDFLAGS: 1 the reading side, 2 the writing side.
    return how ? result(call(K.shutdown, fd, how - 1)) : W.INVAL;
  });

  return { functions, typeOf, rightsOf };
}
