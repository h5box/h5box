// Memory layouts of the WALI kernel ABI (see the "Types and ABI" page of the
// WALI specification). They mirror x86-64 Linux, except that pointers and
// size_t are 32 bits wide.

import * as A from '../../shared/abi.ts';
import { decodeOsBytes, encodeOsBytes, utf8Encode } from '../../shared/codec.ts';
import { FDOP_CHDIR, FDOP_DUP2, FDOP_OPEN, SPAWN_MAX_ACTIONS, type KDirent, type KStat } from '../../shared/kcalls.ts';
import type { Mem } from '../mem.ts';

export const SIZEOF_STAT = 144;
export const SIZEOF_TIMESPEC = 16;
export const SIZEOF_TIMEVAL = 16;
export const SIZEOF_RUSAGE = 272;
export const SIZEOF_STATFS = 120;
export const SIZEOF_SYSINFO = 368;
export const SIZEOF_STATX = 256;
export const SIZEOF_KSIGACTION = 24;
export const SIZEOF_POLLFD = 8;
export const SIZEOF_IOVEC = 8;
export const SIZEOF_TERMIOS_KERNEL = 36;
export const UTS_FIELD = 65;

/** Milliseconds as seconds and nanoseconds. */
export function splitMs(ms: number): [number, number] {
  let sec = Math.floor(ms / 1000);
  let nsec = Math.round((ms - sec * 1000) * 1e6);
  if (nsec >= 1e9) {
    sec += 1;
    nsec -= 1e9;
  }
  return [sec, nsec];
}

export function writeTimespec(mem: Mem, ptr: number, ms: number): void {
  const [sec, nsec] = splitMs(ms);
  mem.setI64(ptr, sec);
  mem.setI64(ptr + 8, nsec);
}

/** Reads a timespec as milliseconds. */
export function readTimespec(mem: Mem, ptr: number): number {
  return mem.i64n(ptr) * 1000 + mem.i64n(ptr + 8) / 1e6;
}

export function writeTimeval(mem: Mem, ptr: number, ms: number): void {
  const sec = Math.floor(ms / 1000);
  const usec = Math.floor((ms - sec * 1000) * 1000);
  mem.setI64(ptr, sec);
  mem.setI64(ptr + 8, usec);
}

export function readTimeval(mem: Mem, ptr: number): number {
  return mem.i64n(ptr) * 1000 + mem.i64n(ptr + 8) / 1000;
}

export function writeStat(mem: Mem, ptr: number, st: KStat): void {
  mem.zero(ptr, SIZEOF_STAT);
  mem.setU64(ptr, st.dev);
  mem.setU64(ptr + 8, st.ino);
  mem.setU64(ptr + 16, st.nlink);
  mem.setU32(ptr + 24, st.mode);
  mem.setU32(ptr + 28, st.uid);
  mem.setU32(ptr + 32, st.gid);
  mem.setU64(ptr + 40, st.rdev);
  mem.setI64(ptr + 48, st.size);
  mem.setI64(ptr + 56, st.blksize);
  mem.setI64(ptr + 64, st.blocks);
  writeTimespec(mem, ptr + 72, st.atime);
  writeTimespec(mem, ptr + 88, st.mtime);
  writeTimespec(mem, ptr + 104, st.ctime);
}

function writeStatxTime(mem: Mem, ptr: number, ms: number): void {
  const [sec, nsec] = splitMs(ms);
  mem.setI64(ptr, sec);
  mem.setU32(ptr + 8, nsec);
}

export function writeStatx(mem: Mem, ptr: number, st: KStat): void {
  mem.zero(ptr, SIZEOF_STATX);
  mem.setU32(ptr, 0x7ff); // STATX_BASIC_STATS
  mem.setU32(ptr + 4, st.blksize);
  mem.setU32(ptr + 16, st.nlink);
  mem.setU32(ptr + 20, st.uid);
  mem.setU32(ptr + 24, st.gid);
  mem.setU16(ptr + 28, st.mode);
  mem.setU64(ptr + 32, st.ino);
  mem.setU64(ptr + 40, st.size);
  mem.setU64(ptr + 48, st.blocks);
  writeStatxTime(mem, ptr + 64, st.atime);
  writeStatxTime(mem, ptr + 80, st.ctime); // btime: creation time is not tracked
  writeStatxTime(mem, ptr + 96, st.ctime);
  writeStatxTime(mem, ptr + 112, st.mtime);
  mem.setU32(ptr + 128, (st.rdev >>> 8) & 0xfff);
  mem.setU32(ptr + 132, st.rdev & 0xff);
  mem.setU32(ptr + 136, (st.dev >>> 8) & 0xfff);
  mem.setU32(ptr + 140, st.dev & 0xff);
}

/**
 * Packs directory entries as linux_dirent64 records. Returns the number of
 * bytes written.
 */
export function writeDirents(mem: Mem, ptr: number, entries: KDirent[]): number {
  let p = ptr;
  for (const e of entries) {
    const name = encodeOsBytes(e.name);
    const reclen = (19 + name.byteLength + 1 + 7) & ~7;
    mem.setU64(p, e.ino);
    mem.setI64(p + 8, e.off);
    mem.setU16(p + 16, reclen);
    mem.setU8(p + 18, e.type);
    mem.u8.set(name, p + 19);
    mem.u8.fill(0, p + 19 + name.byteLength, p + reclen);
    p += reclen;
  }
  return p - ptr;
}

export function writeUtsField(mem: Mem, ptr: number, s: string): void {
  const bytes = utf8Encode(s).subarray(0, UTS_FIELD - 1);
  mem.zero(ptr, UTS_FIELD);
  mem.u8.set(bytes, ptr);
}

export interface KSigaction {
  handler: number;
  flags: number;
  restorer: number;
  mask: bigint;
}

export function readKSigaction(mem: Mem, ptr: number): KSigaction {
  return {
    handler: mem.u32(ptr),
    flags: mem.u32(ptr + 4),
    restorer: mem.u32(ptr + 12),
    mask: mem.u64(ptr + 16),
  };
}

export function writeKSigaction(mem: Mem, ptr: number, a: KSigaction): void {
  mem.setU32(ptr, a.handler);
  mem.setU64(ptr + 4, a.flags >>> 0);
  mem.setU32(ptr + 12, a.restorer);
  mem.setU64(ptr + 16, a.mask);
}

export interface TermiosValue {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  line: number;
  cc: Uint8Array;
  /** With a struct termios2: the line's speed (c_ospeed; c_ispeed is the same on a serial line of the box). */
  ospeed?: number;
}

export function readTermios(mem: Mem, ptr: number): TermiosValue {
  return {
    iflag: mem.u32(ptr),
    oflag: mem.u32(ptr + 4),
    cflag: mem.u32(ptr + 8),
    lflag: mem.u32(ptr + 12),
    line: mem.u8[ptr + 16],
    cc: mem.u8.slice(ptr + 17, ptr + 17 + A.NCCS_KERNEL),
  };
}

/** struct termios2: struct termios (36 bytes), then c_ispeed and c_ospeed. */
export const TERMIOS2_OSPEED = 40;

export function writeTermios(mem: Mem, ptr: number, t: TermiosValue): void {
  mem.setU32(ptr, t.iflag);
  mem.setU32(ptr + 4, t.oflag);
  mem.setU32(ptr + 8, t.cflag);
  mem.setU32(ptr + 12, t.lflag);
  mem.setU8(ptr + 16, t.line);
  mem.u8.set(t.cc.subarray(0, A.NCCS_KERNEL), ptr + 17);
  // A struct termios2 (TCGETS2): a serial line has one speed both ways.
  if (t.ospeed !== undefined) {
    mem.setU32(ptr + 36, t.ospeed);
    mem.setU32(ptr + TERMIOS2_OSPEED, t.ospeed);
  }
}

// --- socket addresses ---------------------------------------------------------

export interface SockAddr {
  family: number;
  /** AF_INET / AF_INET6 */
  port?: number;
  addr?: string;
  /** AF_UNIX */
  path?: string;
  /** AF_NETLINK */
  pid?: number;
  groups?: number;
}

// --- posix_spawn (begin) ---
// musl's posix_spawn structures, as wali-musl's posix_spawn() hands them to SYS_h5box_spawn (musl's
// src/process/fdop.h and include/spawn.h; tools/toolchain/patches/wali-musl-posix-spawn-fork.patch).

/**
 * The file actions, the oldest first: musl's list of struct fdop (next@0 prev@4 cmd@8 fd@12 srcfd@16 oflag@20
 * mode@24 path@28), `head` the newest, `next` the one added before. As the kernel takes them (sys/spawn.ts
 * SpawnAction); null past SPAWN_MAX_ACTIONS (a list that goes round, too).
 */
export function readFileActions(mem: Mem, head: number): [number, number, number, number, string][] | null {
  const out: [number, number, number, number, string][] = [];
  for (let p = head; p !== 0; p = mem.u32(p)) {
    if (out.length === SPAWN_MAX_ACTIONS) return null;
    const cmd = mem.i32at(p + 8);
    const path = cmd === FDOP_OPEN || cmd === FDOP_CHDIR ? mem.cstr(p + 28) : '';
    out.push([cmd, mem.i32at(p + 12), mem.i32at(p + (cmd === FDOP_DUP2 ? 16 : 20)), mem.u32(p + 24), path]);
  }
  return out.reverse();
}

const SPAWN_RESETIDS = 1;
const SPAWN_SETPGROUP = 2;
const SPAWN_SETSIGDEF = 4;
const SPAWN_SETSIGMASK = 8;
const SPAWN_SETSID = 128;

/**
 * What the kernel's spawn takes of a posix_spawnattr_t at `ptr` (0: none): __flags@0, __pgrp@4 and the signals 1-64
 * of the 128-byte sigset_ts __def@8 and __mask@136. The scheduling flags and POSIX_SPAWN_USEVFORK do nothing, as in
 * musl. Null for a negative group (EINVAL).
 */
export function readSpawnattr(mem: Mem, ptr: number): { pgid: number; setsid: boolean; sigmask: bigint | null; sigdef: bigint; resetids: boolean } | null {
  const flags = ptr ? mem.i32at(ptr) : 0;
  const pgid = flags & SPAWN_SETPGROUP ? mem.i32at(ptr + 4) : -1;
  if (flags & SPAWN_SETPGROUP && pgid < 0) return null;
  return {
    pgid,
    setsid: (flags & SPAWN_SETSID) !== 0,
    sigmask: flags & SPAWN_SETSIGMASK ? mem.u64(ptr + 136) : null,
    sigdef: flags & SPAWN_SETSIGDEF ? mem.u64(ptr + 8) : 0n,
    resetids: (flags & SPAWN_RESETIDS) !== 0,
  };
}
// --- posix_spawn (end) ---

export function readSockaddr(mem: Mem, ptr: number, len: number): SockAddr | null {
  if (ptr === 0 || len < 2) return null;
  const family = mem.u16(ptr);
  if (family === A.AF_INET && len >= 8) {
    const port = (mem.u8[ptr + 2] << 8) | mem.u8[ptr + 3];
    const addr = `${mem.u8[ptr + 4]}.${mem.u8[ptr + 5]}.${mem.u8[ptr + 6]}.${mem.u8[ptr + 7]}`;
    return { family, port, addr };
  }
  if (family === A.AF_INET6 && len >= 24) {
    const port = (mem.u8[ptr + 2] << 8) | mem.u8[ptr + 3];
    const parts: string[] = [];
    for (let i = 0; i < 16; i += 2) parts.push(((mem.u8[ptr + 8 + i] << 8) | mem.u8[ptr + 9 + i]).toString(16));
    return { family, port, addr: parts.join(':') };
  }
  if (family === A.AF_UNIX) {
    let end = ptr + 2;
    const limit = ptr + len;
    if (end >= limit) return { family, path: '' };
    if (mem.u8[end] === 0) {
      // Abstract socket name: keep the leading NUL as a marker.
      const bytes = mem.u8.slice(ptr + 3, limit);
      return { family, path: '\0' + String.fromCharCode(...bytes) };
    }
    while (end < limit && mem.u8[end] !== 0) end++;
    return { family, path: decodeOsBytes(mem.u8.subarray(ptr + 2, end)) };
  }
  if (family === A.AF_NETLINK && len >= 12) {
    return { family, pid: mem.u32(ptr + 4), groups: mem.u32(ptr + 8) };
  }
  return { family };
}

/** Writes a socket address and its length (truncating to the caller's buffer). */
export function writeSockaddr(mem: Mem, ptr: number, lenPtr: number, sa: SockAddr | null): void {
  if (ptr === 0 || lenPtr === 0) return;
  // No address (an unbound sender, recvfrom on a stream): the length is 0.
  if (!sa) {
    mem.setU32(lenPtr, 0);
    return;
  }
  const cap = mem.u32(lenPtr);
  const buf = new Uint8Array(110);
  let len = 2;
  if (sa) {
    buf[0] = sa.family & 0xff;
    buf[1] = (sa.family >> 8) & 0xff;
    if (sa.family === A.AF_INET) {
      const port = sa.port ?? 0;
      buf[2] = port >> 8;
      buf[3] = port & 0xff;
      const parts = (sa.addr ?? '0.0.0.0').split('.');
      for (let i = 0; i < 4; i++) buf[4 + i] = Number(parts[i]) & 0xff;
      len = 16;
    } else if (sa.family === A.AF_INET6) {
      const port = sa.port ?? 0;
      buf[2] = port >> 8;
      buf[3] = port & 0xff;
      const groups = (sa.addr ?? '0:0:0:0:0:0:0:0').split(':');
      for (let i = 0; i < 8; i++) {
        const v = parseInt(groups[i] ?? '0', 16) || 0;
        buf[8 + i * 2] = v >> 8;
        buf[9 + i * 2] = v & 0xff;
      }
      len = 28;
    } else if (sa.family === A.AF_UNIX) {
      const path = sa.path ?? '';
      if (path.length === 0) {
        len = 2;
      } else if (path.startsWith('\0')) {
        const n = Math.min(path.length, 108);
        for (let i = 0; i < n; i++) buf[2 + i] = path.charCodeAt(i) & 0xff;
        len = 2 + n;
      } else {
        const bytes = encodeOsBytes(path);
        const n = Math.min(bytes.byteLength, 107);
        buf.set(bytes.subarray(0, n), 2);
        buf[2 + n] = 0;
        len = 2 + n + 1;
      }
    } else if (sa.family === A.AF_NETLINK) {
      const dv = new DataView(buf.buffer);
      dv.setUint32(4, (sa.pid ?? 0) >>> 0, true);
      dv.setUint32(8, (sa.groups ?? 0) >>> 0, true);
      len = 12;
    }
  }
  mem.u8.set(buf.subarray(0, Math.min(len, cap)), ptr);
  mem.setU32(lenPtr, len);
}
