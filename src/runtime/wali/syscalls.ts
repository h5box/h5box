// The WALI personality: implements the `wali.*` imports of a Linux program
// compiled to WebAssembly by translating them into kernel calls.
//
// Every function here takes plain JS numbers (the runtime converts i64
// arguments) and returns a number: the syscall result, or a negative errno.

import * as A from '../../shared/abi.ts';
import { MAX_IO_BYTES, hostNow, type SyscallClient } from '../../shared/channel.ts';
import { CLOCK_RES_NS, ClockReadings } from '../../shared/clock.ts';
import type { KValue } from '../../shared/codec.ts';
import { encodeOsBytes, utf8Decode, utf8Encode } from '../../shared/codec.ts';
import { E } from '../../shared/errno.ts';
import { K, readsOn, unpackStat, type KDirent, type KFlock, type KStat } from '../../shared/kcalls.ts';
import type { Mem } from '../mem.ts';
import { createAdminSyscalls } from './admin.ts';
import { createFileLeases, type LeaseSys } from './lease.ts';
// --- kernel gaps (begin) ---
import { createSocketSyscalls } from './sockets.ts';
// --- kernel gaps (end) ---
// --- webcodecs (begin) ---
import { createWebCodecsIoctl } from './webcodecs.ts';
// --- webcodecs (end) ---
// --- sound (begin) ---
import { createOssIoctl } from './oss.ts';
// --- sound (end) ---
import * as S from './structs.ts';

/** What the syscall layer needs from the process runtime. */
/** The kernel's getrusage(): CPU times in ms, the largest memory in bytes (kernel/acct.ts). */
type Rusage = {
  utime: number;
  stime: number;
  maxrss: number;
};

/**
 * What the syscall layer uses of the thread's syscall client: not the channel under it, which a caller may not have
 * (the Node.js runtime's native library: nodejs/bindings/native.ts).
 */
export type WaliSys = Pick<SyscallClient, 'call' | 'realtime' | 'signalPending' | 'sleep' | 'enterWait' | 'leaveWait'> &
  /** The channel's lease words and its hooks, where the caller has them: files are then read without the kernel (lease.ts). */
  Partial<Pick<SyscallClient, 'leases' | 'beforeCall' | 'beforeWait'>>;

export interface WaliHost {
  readonly mem: Mem;
  readonly sys: WaliSys;
  readonly pid: number;
  readonly tid: number;
  readonly argv: string[];
  readonly envFile: string;
  /** Wall-clock ms at kernel boot; origin of the monotonic clock. */
  readonly bootTime: number;
  readonly cpuCount: number;
  exit(code: number): never;
  exitThread(code: number): never;
  /** Unwinds the current program so the worker can load the exec'd image. */
  execUnwind(): never;
  fork(): number;
  setjmp(env: number, saveMask: boolean): number;
  longjmp(env: number, value: number): never;
  log(message: string): void;
  /** Whether the program's function table holds a function at `index`. */
  hasFunction(index: number): boolean;
  /** fcntl's record locks belong to this thread, not to the process (the Node.js runtime's native library). */
  readonly threadLocks?: boolean;
  // --- dynamic loading (begin) ---
  /** The loader, in images that can load libraries (runtime/dl.ts). */
  readonly dl?: DlImports | null;
  // --- dynamic loading (end) ---
}

// --- dynamic loading (begin) ---
/** What the four imports of dlopen() and its family call (runtime/dl.ts). */
export interface DlImports {
  dlopen(file: number, mode: number, search: number, registry: number): number;
  dlsym(index: number, name: number, out: number): number;
  dlerror(buf: number, cap: number): number;
  dlclose(index: number): number;
}
// --- dynamic loading (end) ---

export type WaliImpl = (...args: number[]) => number;

const IOV_GATHER_LIMIT = 256 * 1024;
/** fcntl's record lock commands, F_OFD_* included. */
const LOCK_CMDS = new Set([A.F_GETLK, A.F_SETLK, A.F_SETLKW, A.F_OFD_GETLK, A.F_OFD_SETLK, A.F_OFD_SETLKW]);

/**
 * Reads up to `count` bytes at the file's own offset (`at` null) or at `at`, one kernel read per MAX_IO_BYTES, into memory
 * at `buf`, or with `vecs` into those buffers in turn as one. A short read ends it, and so does a whole one at the file's
 * own offset when the next would wait (readsOn). An error after some bytes (EAGAIN of an O_NONBLOCK descriptor too) gives
 * those bytes.
 */
function readChunks(
  call: (nr: number, ...args: KValue[]) => KValue,
  mem: Mem,
  fd: number,
  count: number,
  at: number | null,
  buf: number,
  vecs: { base: number; len: number }[] | null,
): number {
  if (count === 0) {
    const r = at === null ? call(K.read, fd, 0) : call(K.pread, fd, 0, at);
    return typeof r === 'number' ? r : 0;
  }
  let done = 0;
  while (done < count) {
    const want = Math.min(count - done, MAX_IO_BYTES);
    const r = at === null ? call(K.read, fd, want) : call(K.pread, fd, want, at + done);
    if (typeof r === 'number') return done > 0 ? done : r;
    const data = r as Uint8Array;
    if (vecs === null) mem.u8.set(data, buf + done);
    else scatter(mem, vecs, data, done);
    done += data.byteLength;
    if (data.byteLength < want || (at === null && done < count && !readsOn(call, fd))) break;
  }
  return done;
}

/** Puts `data` into the buffers `vecs` taken as one, from `skip` bytes in. */
function scatter(mem: Mem, vecs: { base: number; len: number }[], data: Uint8Array, skip: number): void {
  let off = 0;
  for (const v of vecs) {
    if (off >= data.byteLength) break;
    if (skip >= v.len) {
      skip -= v.len;
      continue;
    }
    const take = Math.min(v.len - skip, data.byteLength - off);
    mem.u8.set(data.subarray(off, off + take), v.base + skip);
    off += take;
    skip = 0;
  }
}

export function createWaliSyscalls(host: WaliHost): Record<string, WaliImpl> {
  const mem = host.mem;
  const sys = host.sys;
  const call = (nr: number, ...args: KValue[]): KValue => sys.call(nr, ...args);
  /** For calls whose only successful result is a number. */
  const n = (nr: number, ...args: KValue[]): number => sys.call(nr, ...args) as number;
  const str = (ptr: number): string => mem.cstr(ptr >>> 0);
  /** CLOCK_REALTIME (BoxRealtime). */
  const now = (): number => sys.realtime.now();
  const monotonic = (): number => hostNow() - host.bootTime;

  /** Where fstat_fixed and fstatat_fixed results are read into. */
  const stat: KStat = { dev: 0, ino: 0, mode: 0, nlink: 0, uid: 0, gid: 0, rdev: 0, size: 0, blksize: 0, blocks: 0, atime: 0, mtime: 0, ctime: 0 };

  const statTo = (r: KValue, ptr: number): number => {
    if (typeof r === 'number') return r;
    S.writeStat(mem, ptr >>> 0, unpackStat(r as number[], stat));
    return 0;
  };

  const ids = (): Record<string, number> => call(K.getids) as Record<string, number>;

  /** The files this thread reads without the kernel (lease.ts): what it answers itself comes back non-null. */
  const leases = sys.leases ? createFileLeases(sys as LeaseSys, mem) : null;

  const open = (dirfd: number, path: number, flags: number, mode: number): number =>
    leases !== null ? leases.opened(call(K.openat, dirfd, str(path), flags, mode, true)) : n(K.openat, dirfd, str(path), flags, mode);

  /** fstat() of a descriptor as the thread itself knows it, if it does. */
  const leasedStat = (fd: number): number[] | null => (leases !== null ? leases.fstat(fd) : null);

  // --- reading and writing ---------------------------------------------------

  const read = (fd: number, buf: number, count: number): number => {
    buf >>>= 0;
    count >>>= 0;
    if (leases !== null) {
      const r = leases.read(fd, buf, count);
      if (r !== null) return r;
    }
    return readChunks(call, mem, fd, count, null, buf, null);
  };

  const write = (fd: number, buf: number, count: number): number => {
    buf >>>= 0;
    count >>>= 0;
    if (count === 0) return n(K.write, fd, mem.bytes(buf, 0));
    let done = 0;
    while (done < count) {
      const want = Math.min(count - done, MAX_IO_BYTES);
      const r = n(K.write, fd, mem.bytes(buf + done, want));
      if (r < 0) return done > 0 ? done : r;
      done += r;
      if (r < want) break;
    }
    return done;
  };

  const pread = (fd: number, buf: number, count: number, offset: number): number => {
    buf >>>= 0;
    count >>>= 0;
    if (leases !== null) {
      const r = leases.pread(fd, buf, count, offset);
      if (r !== null) return r;
    }
    return readChunks(call, mem, fd, count, offset, buf, null);
  };

  const pwrite = (fd: number, buf: number, count: number, offset: number): number => {
    buf >>>= 0;
    count >>>= 0;
    if (count === 0) return n(K.pwrite, fd, mem.bytes(buf, 0), offset);
    let done = 0;
    while (done < count) {
      const want = Math.min(count - done, MAX_IO_BYTES);
      const r = n(K.pwrite, fd, mem.bytes(buf + done, want), offset + done);
      if (r < 0) return done > 0 ? done : r;
      done += r;
      if (r < want) break;
    }
    return done;
  };

  const IOV_MAX = 1024;
  const SSIZE_MAX = 0x7fffffff;

  const iovecs = (iov: number, cnt: number): { base: number; len: number }[] => {
    const out: { base: number; len: number }[] = [];
    for (let i = 0; i < cnt; i++) {
      const p = (iov >>> 0) + i * S.SIZEOF_IOVEC;
      const len = mem.u32(p + 4);
      if (len > 0) out.push({ base: mem.u32(p), len });
    }
    return out;
  };

  /** Reads and validates an iovec array for readv/writev/preadv/pwritev; null on EINVAL. */
  const readIovecs = (iov: number, cnt: number): { vecs: { base: number; len: number }[]; total: number } | null => {
    if (cnt < 0 || cnt > IOV_MAX) return null;
    const vecs: { base: number; len: number }[] = [];
    let total = 0;
    for (let i = 0; i < cnt; i++) {
      const p = (iov >>> 0) + i * S.SIZEOF_IOVEC;
      const len = mem.u32(p + 4);
      total += len;
      if (total > SSIZE_MAX) return null;
      if (len > 0) vecs.push({ base: mem.u32(p), len });
    }
    return { vecs, total };
  };

  /**
   * What preadv2/pwritev2 refuse because of `flags`: 0 for none (and no call to the kernel for no flags). RWF_NOWAIT, which
   * the kernel allows on pipes and sockets only, makes the call fail with EAGAIN where it would have to wait.
   */
  const rwfRefused = (fd: number, flags: number, write: boolean): number => {
    if (flags === 0) return 0;
    const r = n(K.rwf_check, fd, flags, write ? 1 : 0);
    if (r < 0 || !(flags & A.RWF_NOWAIT)) return r;
    const ready = call(K.poll, [fd], [write ? A.POLLOUT : A.POLLIN], 0, null);
    if (typeof ready === 'number') return ready;
    return (ready as number[])[0] & (write ? A.POLLOUT | A.POLLERR : A.POLLIN | A.POLLHUP | A.POLLERR) ? 0 : -E.AGAIN;
  };

  /** Validates fd open mode when a vectored read/write has zero total bytes. */
  const checkFdAccess = (fd: number, forWrite: boolean): number => {
    const fl = n(K.fcntl, fd, A.F_GETFL, 0);
    if (fl < 0) return fl;
    if (fl & A.O_PATH) return -E.BADF;
    const acc = fl & A.O_ACCMODE;
    if (forWrite ? acc === A.O_RDONLY : acc === A.O_WRONLY) return -E.BADF;
    return 0;
  };

  const readv = (fd: number, iov: number, cnt: number): number => {
    const parsed = readIovecs(iov, cnt);
    if (!parsed) return -E.INVAL;
    const { vecs, total } = parsed;
    if (total === 0) return checkFdAccess(fd, false);
    if (leases !== null) {
      const got = leases.readv(fd, vecs);
      if (got !== null) return got;
    }
    return readChunks(call, mem, fd, total, null, 0, vecs);
  };

  const writev = (fd: number, iov: number, cnt: number): number => {
    const parsed = readIovecs(iov, cnt);
    if (!parsed) return -E.INVAL;
    const { vecs, total } = parsed;
    if (total === 0) return checkFdAccess(fd, true);
    if (vecs.length === 1) return write(fd, vecs[0].base, vecs[0].len);
    if (total <= IOV_GATHER_LIMIT) {
      // Gather so the write is a single, atomic kernel call.
      const tmp = new Uint8Array(total);
      let off = 0;
      for (const v of vecs) {
        tmp.set(mem.bytes(v.base, v.len), off);
        off += v.len;
      }
      return n(K.write, fd, tmp);
    }
    let done = 0;
    for (const v of vecs) {
      const r = write(fd, v.base, v.len);
      if (r < 0) return done > 0 ? done : r;
      done += r;
      if (r < v.len) break;
    }
    return done;
  };

  // --- time --------------------------------------------------------------------

  /** This thread's readings of the clocks clockNow() knows, from its first. */
  let clocks: ClockReadings | undefined;
  const clockNow = (clk: number): number | null => {
    switch (clk) {
      case A.CLOCK_REALTIME:
      case A.CLOCK_REALTIME_COARSE:
        return now();
      case A.CLOCK_MONOTONIC:
      case A.CLOCK_MONOTONIC_RAW:
      case A.CLOCK_MONOTONIC_COARSE:
      case A.CLOCK_BOOTTIME:
        return monotonic();
      case A.CLOCK_PROCESS_CPUTIME_ID:
      case A.CLOCK_THREAD_CPUTIME_ID: {
        // The kernel samples CPU time (kernel/acct.ts).
        const r = rusage(clk === A.CLOCK_THREAD_CPUTIME_ID ? A.RUSAGE_THREAD : A.RUSAGE_SELF);
        return r ? r.utime + r.stime : 0;
      }
      default:
        return null;
    }
  };

  /** Dynamic POSIX CPU clock IDs (pthread_getcpuclockid / clock_getcpuclockid). */
  const dynCpuClock = (clk: number): number | null => {
    if (clk >= 0 || (clk & 3) === 3) return null;
    const r = call(K.getrusage, 0, clk);
    return typeof r === 'number' ? null : (r as unknown as Rusage).utime;
  };

  /** The kernel's getrusage(): times in ms, maxrss in bytes; null if it failed. */
  const rusage = (who: number): Rusage | null => {
    const r = call(K.getrusage, who);
    return typeof r === 'number' ? null : (r as unknown as Rusage);
  };

  /** Fills a struct rusage (zero where nothing is measured). */
  const writeRusage = (p: number, r: Rusage | null): void => {
    mem.zero(p, S.SIZEOF_RUSAGE);
    if (!r) return;
    S.writeTimeval(mem, p, r.utime);
    S.writeTimeval(mem, p + 16, r.stime);
    mem.setI64(p + 32, BigInt(Math.floor(r.maxrss / 1024)));
  };

  /** Sleeps until `deadline` (monotonic ms). Returns the ms left if interrupted. */
  const sleepUntil = (deadline: number): number => {
    for (;;) {
      const left = deadline - monotonic();
      if (left <= 0) return 0;
      if (sys.sleep(Math.min(left, 0x7fffffff))) return Math.max(0, deadline - monotonic());
    }
  };

  // --- polling -------------------------------------------------------------------

  const poll = (fdsPtr: number, nfds: number, timeoutMs: number, mask: bigint | null): number => {
    fdsPtr >>>= 0;
    const fds: number[] = [];
    const events: number[] = [];
    for (let i = 0; i < nfds; i++) {
      const p = fdsPtr + i * S.SIZEOF_POLLFD;
      fds.push(mem.i32at(p));
      events.push(mem.u16(p + 4));
    }
    const r = call(K.poll, fds, events, timeoutMs, mask);
    if (typeof r === 'number') return r;
    const revents = r as number[];
    let ready = 0;
    for (let i = 0; i < nfds; i++) {
      mem.setU16(fdsPtr + i * S.SIZEOF_POLLFD + 6, revents[i]);
      if (revents[i]) ready++;
    }
    return ready;
  };

  const select = (
    nfds: number,
    rp: number,
    wp: number,
    ep: number,
    timeoutMs: number,
    mask: bigint | null,
  ): number => {
    rp >>>= 0;
    wp >>>= 0;
    ep >>>= 0;
    const bit = (set: number, fd: number): boolean => set !== 0 && (mem.u8[set + (fd >> 3)] & (1 << (fd & 7))) !== 0;
    const fds: number[] = [];
    const events: number[] = [];
    for (let fd = 0; fd < nfds; fd++) {
      let ev = 0;
      if (bit(rp, fd)) ev |= A.POLLIN;
      if (bit(wp, fd)) ev |= A.POLLOUT;
      if (bit(ep, fd)) ev |= A.POLLPRI;
      if (ev) {
        fds.push(fd);
        events.push(ev);
      }
    }
    const r = call(K.poll, fds, events, timeoutMs, mask);
    if (typeof r === 'number') return r;
    const revents = r as number[];
    for (const rv of revents) if (rv & A.POLLNVAL) return -E.BADF;
    const bytes = (nfds + 7) >> 3;
    for (const set of [rp, wp, ep]) if (set) mem.zero(set, bytes);
    let count = 0;
    for (let i = 0; i < fds.length; i++) {
      const fd = fds[i];
      const rv = revents[i];
      const ev = events[i];
      if (ev & A.POLLIN && rv & (A.POLLIN | A.POLLHUP | A.POLLERR)) {
        mem.u8[rp + (fd >> 3)] |= 1 << (fd & 7);
        count++;
      }
      if (ev & A.POLLOUT && rv & (A.POLLOUT | A.POLLERR)) {
        mem.u8[wp + (fd >> 3)] |= 1 << (fd & 7);
        count++;
      }
      if (ev & A.POLLPRI && rv & A.POLLPRI) {
        mem.u8[ep + (fd >> 3)] |= 1 << (fd & 7);
        count++;
      }
    }
    return count;
  };

  // --- futex ---------------------------------------------------------------------

  const futex = (uaddr: number, op: number, val: number, timeout: number, _uaddr2: number, val3: number): number => {
    uaddr >>>= 0;
    const cmd = op & ~(A.FUTEX_PRIVATE | A.FUTEX_CLOCK_REALTIME);
    const index = uaddr >>> 2;
    switch (cmd) {
      case A.FUTEX_WAIT:
      case A.FUTEX_WAIT_BITSET: {
        let deadline = Infinity;
        if (timeout >>> 0 !== 0) {
          const ms = S.readTimespec(mem, timeout >>> 0);
          if (cmd === A.FUTEX_WAIT) deadline = monotonic() + ms;
          else deadline = op & A.FUTEX_CLOCK_REALTIME ? monotonic() + (ms - now()) : ms;
        }
        if (!(mem.memory.buffer instanceof SharedArrayBuffer)) return -E.AGAIN;
        // Tells the kernel this thread is not running user code (see channel.ts).
        sys.enterWait();
        try {
          for (;;) {
            if (sys.signalPending()) return -E.INTR;
            const left = deadline - monotonic();
            if (left <= 0) return -E.TIMEDOUT;
            // Wait in short slices so that signals are noticed promptly.
            const r = Atomics.wait(mem.i32, index, val, Math.min(left, 10));
            if (r === 'ok') return 0;
            if (r === 'not-equal') return -E.AGAIN;
          }
        } finally {
          sys.leaveWait();
        }
      }
      case A.FUTEX_WAKE:
      case A.FUTEX_WAKE_BITSET:
        if (!(mem.memory.buffer instanceof SharedArrayBuffer)) return 0;
        return Atomics.notify(mem.i32, index, val >>> 0 > 0x7fffffff ? Infinity : val);
      case A.FUTEX_REQUEUE:
      case A.FUTEX_CMP_REQUEUE:
        if (cmd === A.FUTEX_CMP_REQUEUE && mem.i32[index] !== val3) return -E.AGAIN;
        // Waiters cannot be moved between queues; waking them all is a
        // correct (if less efficient) implementation.
        return Atomics.notify(mem.i32, index, Infinity);
      default:
        return -E.NOSYS;
    }
  };

  // --- ioctl -----------------------------------------------------------------------

  // --- webcodecs (begin) ---
  const webcodecsIoctl = createWebCodecsIoctl(mem, call);
  // --- webcodecs (end) ---
  // --- sound (begin) ---
  const ossIoctl = createOssIoctl(mem, call);
  // --- sound (end) ---
  const ioctl = (fd: number, request: number, argp: number): number => {
    argp >>>= 0;
    const req = request >>> 0;
    switch (req) {
      case A.TCGETS:
      case A.TCGETS2: {
        // A serial line's struct termios2 (src/serial/driver.ts) has its speeds after struct termios: the kernel gives them.
        const r = call(K.ioctl, fd, req, null);
        if (typeof r === 'number') return r;
        S.writeTermios(mem, argp, r as unknown as S.TermiosValue);
        return 0;
      }
      case A.TCSETS:
      case A.TCSETSW:
      case A.TCSETSF:
      case A.TCSETS2:
      case A.TCSETSW2:
      case A.TCSETSF2:
        // struct termios2 (the three whose number has its size): c_ospeed at 40 (S.writeTermios); struct termios may end at 36.
        return n(K.ioctl, fd, req, { ...S.readTermios(mem, argp), ospeed: req >> 16 && mem.u32(argp + 40) } as unknown as KValue);
      case A.TIOCGICOUNT: {
        // struct serial_icounter_struct is ints all through: the kernel gives them in its order.
        const r = call(K.ioctl, fd, req, null);
        if (typeof r === 'number') return r;
        (r as number[]).forEach((count, i) => mem.setI32(argp + 4 * i, count));
        return 0;
      }
      case A.TIOCGWINSZ: {
        const r = call(K.ioctl, fd, req, null);
        if (typeof r === 'number') return r;
        const w = r as Record<string, number>;
        mem.setU16(argp, w.rows);
        mem.setU16(argp + 2, w.cols);
        mem.setU16(argp + 4, w.xpixel);
        mem.setU16(argp + 6, w.ypixel);
        return 0;
      }
      case A.TIOCSWINSZ:
        return n(K.ioctl, fd, req, {
          rows: mem.u16(argp),
          cols: mem.u16(argp + 2),
          xpixel: mem.u16(argp + 4),
          ypixel: mem.u16(argp + 6),
        });
      case A.TIOCGPGRP:
      case A.TIOCGSID:
      case A.FIONREAD:
      case A.TIOCGPTN: // pty
      case A.TIOCGPTLCK: // pty
      case A.TIOCMGET: // serial lines
      case A.TIOCOUTQ: {
        const r = n(K.ioctl, fd, req, null);
        if (r < 0) return r;
        mem.setI32(argp, r);
        return 0;
      }
      case A.TIOCSPGRP:
      case A.TIOCSPTLCK: // pty
      case A.TIOCMSET: // serial lines
      case A.TIOCMBIS:
      case A.TIOCMBIC:
      case A.FIONBIO:
        return n(K.ioctl, fd, req, mem.i32at(argp));
      case A.SIOCGIFINDEX:
      case A.SIOCGIFTXQLEN: {
        // struct ifreq: char ifr_name[16] at 0, int ifr_ifindex / ifr_qlen at 16.
        if (argp === 0 || argp + 20 > mem.u8.byteLength) return -E.FAULT;
        const raw = mem.u8.subarray(argp, argp + 16);
        const nul = raw.indexOf(0);
        const name = utf8Decode(nul >= 0 ? raw.subarray(0, nul) : raw);
        const r = n(K.ioctl, fd, req, name);
        if (r < 0) return r;
        mem.setI32(argp + 16, r);
        return 0;
      }
      case A.SIOCGIFNAME: {
        if (argp === 0 || argp + 20 > mem.u8.byteLength) return -E.FAULT;
        const r = call(K.ioctl, fd, req, mem.i32at(argp + 16));
        if (typeof r === 'number') return r;
        const bytes = utf8Encode(r as string);
        mem.u8.fill(0, argp, argp + 16);
        mem.u8.set(bytes.subarray(0, 15), argp);
        return 0;
      }
      default:
        return webcodecsIoctl(fd, req, argp) ?? ossIoctl(fd, req, argp) ?? n(K.ioctl, fd, req, argp);
    }
  };

  // --- fcntl -----------------------------------------------------------------------

  const fcntl = (fd: number, cmd: number, arg: number): number => {
    if (!LOCK_CMDS.has(cmd)) return n(K.fcntl, fd, cmd, arg);
    // struct flock: l_type, l_whence (short), l_start, l_len (off_t), l_pid.
    const p = arg >>> 0;
    const lk: KFlock = { type: mem.i16(p), whence: mem.i16(p + 2), start: mem.i64n(p + 8), len: mem.i64n(p + 16), pid: mem.i32at(p + 24) };
    if (host.threadLocks) lk.thread = 1;
    const r = call(K.fcntl, fd, cmd, lk as unknown as KValue);
    if (typeof r === 'number') return r;
    const got = r as unknown as KFlock;
    mem.setU16(p, got.type);
    if (got.type !== A.F_UNLCK) {
      mem.setU16(p + 2, A.SEEK_SET);
      mem.setI64(p + 8, got.start ?? 0);
      mem.setI64(p + 16, got.len ?? 0);
      mem.setI32(p + 24, got.pid ?? 0);
    }
    return 0;
  };

  // --- timestamps ------------------------------------------------------------------

  /** Converts a `struct timespec[2]` into the kernel's utimensat argument. */
  const utimeSpec = (ptr: number): number[] | null => {
    ptr >>>= 0;
    if (ptr === 0) return null;
    const one = (p: number): [number, number] => {
      const nsec = mem.i64n(p + 8);
      if (nsec === A.UTIME_NOW || nsec === A.UTIME_OMIT) return [0, nsec];
      return [S.readTimespec(mem, p), 0];
    };
    const [at, af] = one(ptr);
    const [mt, mf] = one(ptr + S.SIZEOF_TIMESPEC);
    return [at, af, mt, mf];
  };

  const utimeVals = (ptr: number): number[] | null => {
    ptr >>>= 0;
    if (ptr === 0) return null;
    return [S.readTimeval(mem, ptr), 0, S.readTimeval(mem, ptr + S.SIZEOF_TIMEVAL), 0];
  };

  // --- sockets -----------------------------------------------------------------------

  const sockaddrArg = (ptr: number, len: number): KValue => S.readSockaddr(mem, ptr >>> 0, len >>> 0) as unknown as KValue;

  const accept = (fd: number, addr: number, lenPtr: number, flags: number): number => {
    const r = call(K.accept, fd, flags);
    if (typeof r === 'number') return r;
    const res = r as { fd: number; addr: S.SockAddr | null };
    S.writeSockaddr(mem, addr >>> 0, lenPtr >>> 0, res.addr);
    return res.fd;
  };

  const recvfrom = (fd: number, buf: number, len: number, flags: number, addr: number, lenPtr: number): number => {
    const r = call(K.recvfrom, fd, Math.min(len >>> 0, MAX_IO_BYTES), flags);
    if (typeof r === 'number') return r;
    const res = r as { data: Uint8Array; addr: S.SockAddr | null };
    mem.u8.set(res.data, buf >>> 0);
    S.writeSockaddr(mem, addr >>> 0, lenPtr >>> 0, res.addr);
    return res.data.byteLength;
  };

  const sendto = (fd: number, buf: number, len: number, flags: number, addr: number, addrlen: number): number => {
    const size = Math.min(len >>> 0, MAX_IO_BYTES);
    return n(K.sendto, fd, mem.bytes(buf >>> 0, size), flags, sockaddrArg(addr, addrlen));
  };

  const sockname = (nr: number, fd: number, addr: number, lenPtr: number): number => {
    const r = call(nr, fd);
    if (typeof r === 'number') return r;
    S.writeSockaddr(mem, addr >>> 0, lenPtr >>> 0, r as unknown as S.SockAddr);
    return 0;
  };

  // --- epoll -------------------------------------------------------------------------

  const epollWait = (epfd: number, events: number, max: number, timeout: number, mask: bigint | null): number => {
    events >>>= 0;
    if (max <= 0) return -E.INVAL;
    const r = call(K.epoll_wait, epfd, max, timeout, mask);
    if (typeof r === 'number') return r;
    const list = r as { events: number; data: bigint }[];
    for (let i = 0; i < list.length; i++) {
      const p = events + i * 12;
      mem.setU32(p, list[i].events);
      mem.setU64(p + 4, list[i].data);
    }
    return list.length;
  };

  /** True if the timeval at `ptr` is valid as setitimer() takes it (Linux's timeval_valid: sec >= 0, 0 <= usec < 1e6). */
  const timevalValid = (ptr: number): boolean => {
    const usec = mem.i64n(ptr + 8);
    return mem.i64n(ptr) >= 0 && usec >= 0 && usec < 1e6;
  };

  // --- timerfd, epoll_pwait2 (begin) ---------------------------------------------------

  /** True if the timespec at `ptr` is a valid duration or time (sec >= 0, nsec < 1e9). */
  const timespecValid = (ptr: number): boolean => {
    const nsec = mem.i64n(ptr + 8);
    return mem.i64n(ptr) >= 0 && nsec >= 0 && nsec < 1e9;
  };

  /** struct itimerspec: { it_interval, it_value }, two timespecs. */
  const writeItimerspec = (ptr: number, spec: KValue): void => {
    const t = spec as { interval: number; value: number };
    S.writeTimespec(mem, ptr, t.interval);
    S.writeTimespec(mem, ptr + S.SIZEOF_TIMESPEC, t.value);
  };

  const timerfdSettime = (fd: number, flags: number, newPtr: number, oldPtr: number): number => {
    newPtr >>>= 0;
    oldPtr >>>= 0;
    if (newPtr === 0) return -E.FAULT;
    const valuePtr = newPtr + S.SIZEOF_TIMESPEC;
    if (!timespecValid(newPtr) || !timespecValid(valuePtr)) return -E.INVAL;
    const r = call(K.timerfd_settime, fd, flags, S.readTimespec(mem, valuePtr), S.readTimespec(mem, newPtr));
    if (typeof r === 'number') return r;
    if (oldPtr !== 0) writeItimerspec(oldPtr, r);
    return 0;
  };

  const timerfdGettime = (fd: number, cur: number): number => {
    const r = call(K.timerfd_gettime, fd);
    if (typeof r === 'number') return r;
    writeItimerspec(cur >>> 0, r);
    return 0;
  };

  /** epoll_pwait2(): like epoll_pwait with a timespec timeout (NULL: forever). */
  const epollPwait2 = (epfd: number, events: number, max: number, tmo: number, mask: number): number => {
    tmo >>>= 0;
    if (tmo !== 0 && !timespecValid(tmo)) return -E.INVAL;
    return epollWait(epfd, events, max, tmo === 0 ? -1 : S.readTimespec(mem, tmo), sigset(mask));
  };

  // --- timerfd, epoll_pwait2 (end) -----------------------------------------------------

  // --- resource limits ---------------------------------------------------------------

  const prlimit = (pid: number, resource: number, newPtr: number, oldPtr: number): number => {
    newPtr >>>= 0;
    oldPtr >>>= 0;
    const r = call(
      K.prlimit,
      pid,
      resource,
      newPtr ? mem.u64(newPtr) : null,
      newPtr ? mem.u64(newPtr + 8) : null,
    );
    if (typeof r === 'number') return r;
    const old = r as { cur: bigint; max: bigint };
    if (oldPtr) {
      mem.setU64(oldPtr, old.cur);
      mem.setU64(oldPtr + 8, old.max);
    }
    return 0;
  };

  const sigset = (ptr: number): bigint | null => (ptr >>> 0 === 0 ? null : mem.u64(ptr >>> 0));

  const impl: Record<string, WaliImpl> = {
    // --- WALI auxiliary functions ----------------------------------------------
    __init: () => 0,
    __deinit: () => 0,
    __proc_exit: (code) => host.exit(code),
    __cl_get_argc: () => host.argv.length,
    __cl_get_argv_len: (i) => (i >>> 0 < host.argv.length ? encodeOsBytes(host.argv[i]).byteLength : 0),
    __cl_copy_argv: (buf, i) => {
      if (i >>> 0 >= host.argv.length) return -1;
      const bytes = encodeOsBytes(host.argv[i]);
      mem.u8.set(bytes, buf >>> 0);
      mem.u8[(buf >>> 0) + bytes.byteLength] = 0;
      return 0;
    },
    __get_init_envfile: (buf, size) => (mem.writeCstr(buf >>> 0, host.envFile, size >>> 0) > 0 ? 1 : 0),
    __wasm_thread_spawn: (fn, arg) => n(K.thread_spawn, fn >>> 0, arg >>> 0),
    setjmp: (env) => host.setjmp(env >>> 0, false),
    _setjmp: (env) => host.setjmp(env >>> 0, false),
    sigsetjmp: (env, save) => host.setjmp(env >>> 0, save !== 0),
    longjmp: (env, val) => host.longjmp(env >>> 0, val),
    _longjmp: (env, val) => host.longjmp(env >>> 0, val),
    siglongjmp: (env, val) => host.longjmp(env >>> 0, val),
    __restore: () => 0,
    __restore_rt: () => 0,

    // --- files -------------------------------------------------------------------
    SYS_read: read,
    SYS_write: write,
    SYS_pread64: pread,
    SYS_pwrite64: pwrite,
    SYS_readv: readv,
    SYS_writev: writev,
    SYS_preadv: (fd, iov, cnt, offset) => {
      const parsed = readIovecs(iov, cnt);
      if (!parsed) return -E.INVAL;
      if (parsed.total === 0) return checkFdAccess(fd, false);
      let done = 0;
      for (const v of parsed.vecs) {
        const r = pread(fd, v.base, v.len, offset + done);
        if (r < 0) return done > 0 ? done : r;
        done += r;
        if (r < v.len) break;
      }
      return done;
    },
    SYS_pwritev: (fd, iov, cnt, offset) => {
      const parsed = readIovecs(iov, cnt);
      if (!parsed) return -E.INVAL;
      if (parsed.total === 0) return checkFdAccess(fd, true);
      let done = 0;
      for (const v of parsed.vecs) {
        const r = pwrite(fd, v.base, v.len, offset + done);
        if (r < 0) return done > 0 ? done : r;
        done += r;
        if (r < v.len) break;
      }
      return done;
    },
    // --- preadv2, pwritev2 (begin) ---
    // As preadv/pwritev, with an offset of -1 for the file's own, and the flags (kernel/sys/fs.ts: rwf_check).
    SYS_preadv2: (fd, iov, cnt, offset, _poshigh, flags) => {
      if (offset < -1) return -E.INVAL;
      const bad = rwfRefused(fd, flags, false);
      if (bad !== 0) return bad;
      return offset === -1 ? readv(fd, iov, cnt) : impl.SYS_preadv(fd, iov, cnt, offset);
    },
    SYS_pwritev2: (fd, iov, cnt, offset, _poshigh, flags) => {
      if (offset < -1) return -E.INVAL;
      const bad = rwfRefused(fd, flags, true);
      if (bad !== 0) return bad;
      if (flags & (A.RWF_APPEND | A.RWF_NOAPPEND)) {
        const parsed = readIovecs(iov, cnt);
        if (!parsed) return -E.INVAL;
        const data = new Uint8Array(Math.min(parsed.total, MAX_IO_BYTES));
        let off = 0;
        for (const v of parsed.vecs) {
          const take = Math.min(v.len, data.byteLength - off);
          data.set(mem.bytes(v.base, take), off);
          off += take;
        }
        return n(K.rwf_write, fd, data, offset, flags);
      }
      return offset === -1 ? writev(fd, iov, cnt) : impl.SYS_pwritev(fd, iov, cnt, offset);
    },
    // --- preadv2, pwritev2 (end) ---
    SYS_open: (path, flags, mode) => open(A.AT_FDCWD, path, flags, mode),
    SYS_openat: open,
    SYS_creat: (path, mode) => open(A.AT_FDCWD, path, A.O_CREAT | A.O_WRONLY | A.O_TRUNC, mode),
    SYS_close: (fd) => (leases !== null ? leases.close(fd) : null) ?? n(K.close, fd),
    SYS_lseek: (fd, offset, whence) => (leases !== null ? leases.lseek(fd, offset, whence) : null) ?? n(K.lseek, fd, offset, whence),
    SYS_stat: (path, buf) => statTo(call(K.fstatat_fixed, A.AT_FDCWD, str(path), 0), buf),
    SYS_lstat: (path, buf) => statTo(call(K.fstatat_fixed, A.AT_FDCWD, str(path), A.AT_SYMLINK_NOFOLLOW), buf),
    SYS_fstat: (fd, buf) => statTo(leasedStat(fd) ?? call(K.fstat_fixed, fd), buf),
    SYS_newfstatat: (dirfd, path, buf, flags) => {
      const p = str(path);
      return statTo((p === '' && flags & A.AT_EMPTY_PATH ? leasedStat(dirfd) : null) ?? call(K.fstatat_fixed, dirfd, p, flags), buf);
    },
    SYS_statx: (dirfd, path, flags, _mask, buf) => {
      const p = str(path);
      const r = (p === '' && flags & A.AT_EMPTY_PATH ? leasedStat(dirfd) : null) ?? call(K.fstatat_fixed, dirfd, p, flags & (A.AT_SYMLINK_NOFOLLOW | A.AT_EMPTY_PATH));
      if (typeof r === 'number') return r;
      S.writeStatx(mem, buf >>> 0, unpackStat(r as number[], stat));
      return 0;
    },
    SYS_getdents64: (fd, dirp, count) => {
      const r = call(K.getdents, fd, count >>> 0);
      if (typeof r === 'number') return r;
      return S.writeDirents(mem, dirp >>> 0, r as unknown as KDirent[]);
    },
    SYS_access: (path, mode) => n(K.faccessat, A.AT_FDCWD, str(path), mode, 0),
    SYS_faccessat: (dirfd, path, mode) => n(K.faccessat, dirfd, str(path), mode, 0),
    SYS_faccessat2: (dirfd, path, mode, flags) => n(K.faccessat, dirfd, str(path), mode, flags),
    SYS_readlink: (path, buf, size) => impl.SYS_readlinkat(A.AT_FDCWD, path, buf, size),
    SYS_readlinkat: (dirfd, path, buf, size) => {
      const r = call(K.readlinkat, dirfd, str(path));
      if (typeof r === 'number') return r;
      const bytes = encodeOsBytes(r as string);
      const len = Math.min(bytes.byteLength, size >>> 0);
      mem.u8.set(bytes.subarray(0, len), buf >>> 0);
      return len;
    },
    SYS_mkdir: (path, mode) => n(K.mkdirat, A.AT_FDCWD, str(path), mode),
    SYS_mkdirat: (dirfd, path, mode) => n(K.mkdirat, dirfd, str(path), mode),
    SYS_mknod: (path, mode, dev) => n(K.mknodat, A.AT_FDCWD, str(path), mode, dev),
    SYS_mknodat: (dirfd, path, mode, dev) => n(K.mknodat, dirfd, str(path), mode, dev),
    SYS_rmdir: (path) => n(K.unlinkat, A.AT_FDCWD, str(path), A.AT_REMOVEDIR),
    SYS_unlink: (path) => n(K.unlinkat, A.AT_FDCWD, str(path), 0),
    SYS_unlinkat: (dirfd, path, flags) => n(K.unlinkat, dirfd, str(path), flags),
    SYS_rename: (oldp, newp) => n(K.renameat, A.AT_FDCWD, str(oldp), A.AT_FDCWD, str(newp), 0),
    SYS_renameat: (od, oldp, nd, newp) => n(K.renameat, od, str(oldp), nd, str(newp), 0),
    SYS_renameat2: (od, oldp, nd, newp, flags) => n(K.renameat, od, str(oldp), nd, str(newp), flags),
    SYS_link: (oldp, newp) => n(K.linkat, A.AT_FDCWD, str(oldp), A.AT_FDCWD, str(newp), 0),
    SYS_linkat: (od, oldp, nd, newp, flags) => n(K.linkat, od, str(oldp), nd, str(newp), flags),
    SYS_symlink: (target, path) => n(K.symlinkat, str(target), A.AT_FDCWD, str(path)),
    SYS_symlinkat: (target, dirfd, path) => n(K.symlinkat, str(target), dirfd, str(path)),
    SYS_chmod: (path, mode) => n(K.fchmodat, A.AT_FDCWD, str(path), mode, 0),
    SYS_fchmod: (fd, mode) => n(K.fchmod, fd, mode),
    SYS_fchmodat: (dirfd, path, mode, flags) => n(K.fchmodat, dirfd, str(path), mode, flags | 0),
    SYS_chown: (path, uid, gid) => n(K.fchownat, A.AT_FDCWD, str(path), uid, gid, 0),
    SYS_lchown: (path, uid, gid) => n(K.fchownat, A.AT_FDCWD, str(path), uid, gid, A.AT_SYMLINK_NOFOLLOW),
    SYS_fchown: (fd, uid, gid) => n(K.fchown, fd, uid, gid),
    SYS_fchownat: (dirfd, path, uid, gid, flags) => n(K.fchownat, dirfd, str(path), uid, gid, flags),
    SYS_utimensat: (dirfd, path, times, flags) =>
      n(K.utimensat, dirfd, path >>> 0 === 0 ? null : str(path), utimeSpec(times), flags),
    SYS_utimes: (path, times) => n(K.utimensat, A.AT_FDCWD, str(path), utimeVals(times), 0),
    SYS_futimesat: (dirfd, path, times) =>
      n(K.utimensat, dirfd, path >>> 0 === 0 ? null : str(path), utimeVals(times), 0),
    SYS_utime: (path, buf) => {
      const p = buf >>> 0;
      const times = p ? [mem.i64n(p) * 1000, 0, mem.i64n(p + 8) * 1000, 0] : null;
      return n(K.utimensat, A.AT_FDCWD, str(path), times, 0);
    },
    SYS_truncate: (path, len) => n(K.truncate, str(path), len),
    SYS_ftruncate: (fd, len) => n(K.ftruncate, fd, len),
    SYS_fallocate: (fd, mode, offset, len) => n(K.fallocate, fd, mode, offset, len),
    SYS_memfd_create: (name, flags) => n(K.memfd_create, str(name), flags >>> 0),
    SYS_fsync: (fd) => n(K.fsync, fd),
    SYS_fdatasync: (fd) => n(K.fsync, fd),
    SYS_sync: () => 0,
    SYS_flock: (fd, op) => n(K.flock, fd, op),
    SYS_statfs: (path, buf) => writeStatfs(call(K.statfs, str(path)), buf),
    SYS_fstatfs: (fd, buf) => writeStatfs(call(K.fstatfs, fd), buf),
    SYS_chdir: (path) => n(K.chdir, str(path)),
    SYS_fchdir: (fd) => n(K.fchdir, fd),
    SYS_chroot: (path) => n(K.chroot, str(path)),
    SYS_getcwd: (buf, size) => {
      const r = call(K.getcwd);
      if (typeof r === 'number') return r;
      const len = mem.writeCstr(buf >>> 0, r as string, size >>> 0);
      return len < 0 ? -E.RANGE : len;
    },
    SYS_umask: (mask) => n(K.umask, mask),
    SYS_dup: (fd) => n(K.dup, fd),
    SYS_dup2: (oldfd, newfd) => {
      if (oldfd === newfd) {
        const r = n(K.fcntl, oldfd, A.F_GETFD, 0);
        return r < 0 ? r : newfd;
      }
      return n(K.dup3, oldfd, newfd, 0);
    },
    SYS_dup3: (oldfd, newfd, flags) => n(K.dup3, oldfd, newfd, flags),
    SYS_fcntl: fcntl,
    SYS_ioctl: ioctl,
    SYS_pipe: (fds) => impl.SYS_pipe2(fds, 0),
    SYS_pipe2: (fds, flags) => {
      const r = call(K.pipe2, flags);
      if (typeof r === 'number') return r;
      const pair = r as number[];
      mem.setI32(fds >>> 0, pair[0]);
      mem.setI32((fds >>> 0) + 4, pair[1]);
      return 0;
    },
    SYS_getxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), 0);
      return typeof r === 'number' ? r : -E.NODATA;
    },
    SYS_lgetxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), A.AT_SYMLINK_NOFOLLOW);
      return typeof r === 'number' ? r : -E.NODATA;
    },
    SYS_fgetxattr: (fd) => {
      const fl = n(K.fcntl, fd, A.F_GETFL, 0);
      return fl < 0 ? fl : fl & A.O_PATH ? -E.BADF : -E.NODATA;
    },
    SYS_listxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), 0);
      return typeof r === 'number' ? r : 0;
    },
    SYS_llistxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), A.AT_SYMLINK_NOFOLLOW);
      return typeof r === 'number' ? r : 0;
    },
    SYS_flistxattr: (fd) => {
      const fl = n(K.fcntl, fd, A.F_GETFL, 0);
      return fl < 0 ? fl : fl & A.O_PATH ? -E.BADF : 0;
    },
    SYS_setxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), 0);
      return typeof r === 'number' ? r : -E.OPNOTSUPP;
    },
    SYS_lsetxattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), A.AT_SYMLINK_NOFOLLOW);
      return typeof r === 'number' ? r : -E.OPNOTSUPP;
    },
    SYS_fsetxattr: (fd) => {
      const fl = n(K.fcntl, fd, A.F_GETFL, 0);
      return fl < 0 ? fl : fl & A.O_PATH ? -E.BADF : -E.OPNOTSUPP;
    },
    SYS_removexattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), 0);
      return typeof r === 'number' ? r : -E.NODATA;
    },
    SYS_lremovexattr: (path) => {
      const r = call(K.fstatat_fixed, A.AT_FDCWD, str(path), A.AT_SYMLINK_NOFOLLOW);
      return typeof r === 'number' ? r : -E.NODATA;
    },
    SYS_fremovexattr: (fd) => {
      const fl = n(K.fcntl, fd, A.F_GETFL, 0);
      return fl < 0 ? fl : fl & A.O_PATH ? -E.BADF : -E.NODATA;
    },

    // --- polling -------------------------------------------------------------------
    SYS_poll: (fds, nfds, timeout) => poll(fds, nfds, timeout, null),
    SYS_ppoll: (fds, nfds, tmo, mask) =>
      poll(fds, nfds, tmo >>> 0 === 0 ? -1 : S.readTimespec(mem, tmo >>> 0), sigset(mask)),
    SYS_select: (nfds, r, w, e, tv) => select(nfds, r, w, e, tv >>> 0 === 0 ? -1 : S.readTimeval(mem, tv >>> 0), null),
    SYS_pselect6: (nfds, r, w, e, ts, sig) => {
      let mask: bigint | null = null;
      const sp = sig >>> 0;
      if (sp !== 0) mask = sigset(mem.u32(sp));
      return select(nfds, r, w, e, ts >>> 0 === 0 ? -1 : S.readTimespec(mem, ts >>> 0), mask);
    },
    SYS_epoll_create: (size) => (size <= 0 ? -E.INVAL : n(K.epoll_create, 0)),
    SYS_epoll_create1: (flags) => n(K.epoll_create, flags),
    SYS_epoll_ctl: (epfd, op, fd, ev) => {
      const p = ev >>> 0;
      if (p === 0 && op !== A.EPOLL_CTL_DEL) return -E.FAULT;
      return n(K.epoll_ctl, epfd, op, fd, p ? mem.u32(p) : 0, p ? mem.u64(p + 4) : 0n);
    },
    SYS_epoll_wait: (epfd, ev, max, timeout) => epollWait(epfd, ev, max, timeout, null),
    SYS_epoll_pwait: (epfd, ev, max, timeout, mask) => epollWait(epfd, ev, max, timeout, sigset(mask)),
    SYS_epoll_pwait2: epollPwait2,
    SYS_eventfd: (init) => n(K.eventfd, init >>> 0, 0),
    SYS_eventfd2: (init, flags) => n(K.eventfd, init >>> 0, flags),
    // --- inotify ---
    SYS_inotify_init: () => n(K.inotify_init1, 0),
    SYS_inotify_init1: (flags) => n(K.inotify_init1, flags),
    SYS_inotify_add_watch: (fd, path, mask) => n(K.inotify_add_watch, fd, str(path), mask >>> 0),
    SYS_inotify_rm_watch: (fd, wd) => n(K.inotify_rm_watch, fd, wd),
    // --- end inotify ---

    // --- memory ----------------------------------------------------------------------
    SYS_mmap: (addr, len, prot, flags, fd, offset) => {
      const r = n(K.mmap, addr >>> 0, len >>> 0, prot, flags, fd, offset);
      mem.refresh();
      return r;
    },
    SYS_munmap: (addr, len) => n(K.munmap, addr >>> 0, len >>> 0),
    SYS_mremap: (addr, oldLen, newLen, flags) => {
      const r = n(K.mremap, addr >>> 0, oldLen >>> 0, newLen >>> 0, flags);
      mem.refresh();
      return r;
    },
    SYS_msync: (addr, len, flags) => n(K.msync, addr >>> 0, len >>> 0, flags),
    // The break never moves: libc falls back to mmap for all allocations.
    SYS_brk: () => 0,
    // Pages have no protection; only access given to a mapping that had none is the kernel's business (mm.ts).
    SYS_mprotect: (addr, len, prot) => (prot === 0 ? 0 : n(K.mprotect, addr >>> 0, len >>> 0, prot)),
    SYS_madvise: () => 0,
    SYS_mlock: () => 0,
    SYS_munlock: () => 0,
    SYS_mlockall: () => 0,
    SYS_munlockall: () => 0,
    SYS_mincore: () => -E.NOSYS,
    // No membarrier, as on a Linux built without it: a program linked with the whole libc (wali-cc -rdynamic, a
    // python3 that loads extension modules) registers for it at its first pthread_create() and goes on without it.
    SYS_membarrier: () => -E.NOSYS,

    // --- processes -------------------------------------------------------------------
    SYS_getpid: () => host.pid,
    SYS_gettid: () => host.tid,
    SYS_getppid: () => ids().ppid,
    SYS_getuid: () => ids().uid,
    SYS_geteuid: () => ids().euid,
    SYS_getgid: () => ids().gid,
    SYS_getegid: () => ids().egid,
    SYS_getpgrp: () => ids().pgid,
    SYS_getpgid: (pid) => n(K.getpgid, pid),
    SYS_getsid: (pid) => n(K.getsid, pid),
    SYS_setpgid: (pid, pgid) => n(K.setpgid, pid, pgid),
    SYS_setsid: () => n(K.setsid),
    SYS_setuid: (uid) => n(K.setids, 'setuid', uid, -1, -1),
    SYS_setgid: (gid) => n(K.setids, 'setgid', gid, -1, -1),
    SYS_setreuid: (r, e) => n(K.setids, 'setreuid', r, e, -1),
    SYS_setregid: (r, e) => n(K.setids, 'setregid', r, e, -1),
    SYS_setresuid: (r, e, s) => n(K.setids, 'setresuid', r, e, s),
    SYS_setresgid: (r, e, s) => n(K.setids, 'setresgid', r, e, s),
    SYS_setfsuid: () => ids().euid,
    SYS_setfsgid: () => ids().egid,
    SYS_getresuid: (r, e, s) => {
      const i = ids();
      mem.setU32(r >>> 0, i.uid);
      mem.setU32(e >>> 0, i.euid);
      mem.setU32(s >>> 0, i.suid);
      return 0;
    },
    SYS_getresgid: (r, e, s) => {
      const i = ids();
      mem.setU32(r >>> 0, i.gid);
      mem.setU32(e >>> 0, i.egid);
      mem.setU32(s >>> 0, i.sgid);
      return 0;
    },
    SYS_getgroups: (size, list) => {
      const groups = call(K.getgroups) as number[];
      if (size === 0) return groups.length;
      if (size < groups.length) return -E.INVAL;
      for (let i = 0; i < groups.length; i++) mem.setU32((list >>> 0) + i * 4, groups[i]);
      return groups.length;
    },
    SYS_setgroups: (size, list) => {
      const groups: number[] = [];
      for (let i = 0; i < size; i++) groups.push(mem.u32((list >>> 0) + i * 4));
      return n(K.setgroups, groups);
    },
    SYS_fork: () => host.fork(),
    SYS_vfork: () => host.fork(),
    SYS_execve: (path, argv, envp) => {
      const r = call(K.execve, str(path), mem.cstrArray(argv >>> 0), mem.cstrArray(envp >>> 0));
      if (typeof r === 'number') return r;
      return host.execUnwind();
    },
    SYS_exit: (code) => host.exitThread(code),
    SYS_exit_group: (code) => host.exit(code),
    SYS_wait4: (pid, statusPtr, options, rusage) => {
      const r = call(K.wait4, pid, options);
      if (typeof r === 'number') return r;
      const res = r as { pid: number; status: number; rusage: Rusage };
      if (res.pid > 0 && statusPtr >>> 0 !== 0) mem.setI32(statusPtr >>> 0, res.status);
      if (rusage >>> 0 !== 0) writeRusage(rusage >>> 0, res.pid > 0 ? res.rusage : null);
      return res.pid;
    },
    SYS_kill: (pid, sig) => n(K.kill, pid, sig),
    SYS_tkill: (tid, sig) => n(K.tkill, tid, sig),
    SYS_tgkill: (tgid, tid, sig) => n(K.tkill, tid, sig, tgid),
    SYS_set_tid_address: (ptr) => n(K.set_tid_address, ptr >>> 0),
    SYS_set_robust_list: () => 0,
    SYS_get_robust_list: () => -E.NOSYS,
    SYS_prctl: (option, arg2) => {
      if (option === A.PR_SET_NAME) return n(K.prctl, option, str(arg2));
      if (option === A.PR_GET_NAME) {
        const r = call(K.prctl, option, null);
        if (typeof r === 'number') return r;
        mem.writeCstr(arg2 >>> 0, (r as string).slice(0, 15), 16);
        return 0;
      }
      return n(K.prctl, option, arg2);
    },
    SYS_uname: (buf) => {
      const r = call(K.uname) as Record<string, string>;
      const p = buf >>> 0;
      const fields = ['sysname', 'nodename', 'release', 'version', 'machine', 'domainname'];
      for (let i = 0; i < fields.length; i++) S.writeUtsField(mem, p + i * S.UTS_FIELD, r[fields[i]]);
      return 0;
    },
    SYS_sysinfo: (buf) => {
      const r = call(K.sysinfo) as Record<string, number>;
      const p = buf >>> 0;
      mem.zero(p, S.SIZEOF_SYSINFO);
      mem.setI64(p, r.uptime);
      mem.setU64(p + 32, r.totalram);
      mem.setU64(p + 40, r.freeram);
      mem.setU16(p + 80, r.procs);
      mem.setU32(p + 104, 1);
      return 0;
    },
    // CPU time and the largest memory, as the kernel measures them (kernel/acct.ts).
    SYS_getrusage: (who, buf) => {
      const r = call(K.getrusage, who);
      if (typeof r === 'number') return r;
      writeRusage(buf >>> 0, r as unknown as Rusage);
      return 0;
    },
    SYS_times: (buf) => {
      const p = buf >>> 0;
      if (p) {
        const self = rusage(A.RUSAGE_SELF);
        const children = rusage(A.RUSAGE_CHILDREN);
        // Clock ticks of 10 ms (sysconf(_SC_CLK_TCK) is 100).
        const ticks = (ms: number | undefined): bigint => BigInt(Math.floor((ms ?? 0) / 10));
        mem.setI64(p, ticks(self?.utime));
        mem.setI64(p + 8, ticks(self?.stime));
        mem.setI64(p + 16, ticks(children?.utime));
        mem.setI64(p + 24, ticks(children?.stime));
      }
      return Math.floor(monotonic() / 10);
    },
    SYS_getrlimit: (resource, buf) => prlimit(0, resource, 0, buf),
    SYS_setrlimit: (resource, buf) => prlimit(0, resource, buf, 0),
    SYS_prlimit64: prlimit,
    SYS_sched_yield: () => 0,
    SYS_personality: () => 0,
    SYS_capget: () => -E.NOSYS,
    SYS_capset: () => -E.NOSYS,

    // --- signals ---------------------------------------------------------------------
    SYS_rt_sigaction: (sig, act, oldact) => {
      const a = act >>> 0;
      const k = a ? S.readKSigaction(mem, a) : null;
      // WALI spells SIG_IGN -2 because 1 can be a function-table index; code
      // that spells it the Linux way (Rust's libc crate: std ignores SIGPIPE
      // at startup) means "ignore" when there is no function at index 1, as
      // in everything linked with --table-base=2.
      if (k && k.handler === 1 && !host.hasFunction(1)) k.handler = A.SIG_IGN;
      const r = call(K.sigaction, sig, k as unknown as KValue);
      if (typeof r === 'number') return r;
      if (oldact >>> 0 !== 0) S.writeKSigaction(mem, oldact >>> 0, r as unknown as S.KSigaction);
      return 0;
    },
    SYS_rt_sigprocmask: (how, set, oldset) => {
      const r = call(K.sigprocmask, how, sigset(set));
      if (typeof r === 'number') return r;
      if (oldset >>> 0 !== 0) mem.setU64(oldset >>> 0, r as bigint);
      return 0;
    },
    SYS_rt_sigpending: (set) => {
      mem.setU64(set >>> 0, call(K.sigpending) as bigint);
      return 0;
    },
    SYS_rt_sigsuspend: (mask) => n(K.sigsuspend, mem.u64(mask >>> 0)),
    SYS_rt_sigreturn: () => 0,
    SYS_rt_sigqueueinfo: (pid, sig, info) => {
      const p = info >>> 0;
      if (p === 0) return -E.FAULT;
      return n(K.kill, pid, sig, {
        errno: mem.i32at(p + 4),
        code: mem.i32at(p + 8),
        pid: mem.i32at(p + 16),
        uid: mem.u32(p + 20),
        value: BigInt(mem.u32(p + 24)),
      });
    },
    SYS_rt_tgsigqueueinfo: (tgid, tid, sig, info) => {
      const p = info >>> 0;
      if (p === 0) return -E.FAULT;
      return n(K.tkill, tid, sig, tgid, {
        errno: mem.i32at(p + 4),
        code: mem.i32at(p + 8),
        pid: mem.i32at(p + 16),
        uid: mem.u32(p + 20),
        value: BigInt(mem.u32(p + 24)),
      });
    },
    SYS_sigaltstack: (ss, old) => {
      const s = ss >>> 0;
      const r = call(
        K.sigaltstack,
        s ? { sp: mem.u32(s), flags: mem.i32at(s + 4), size: mem.u32(s + 8) } : null,
      );
      if (typeof r === 'number') return r;
      const o = old >>> 0;
      if (o) {
        const prev = r as { sp: number; flags: number; size: number };
        mem.setU32(o, prev.sp);
        mem.setI32(o + 4, prev.flags);
        mem.setU32(o + 8, prev.size);
      }
      return 0;
    },
    SYS_pause: () => n(K.pause),
    SYS_setitimer: (which, newv, oldv) => {
      const p = newv >>> 0;
      if (p && !(timevalValid(p) && timevalValid(p + S.SIZEOF_TIMEVAL))) return -E.INVAL;
      const interval = p ? S.readTimeval(mem, p) : 0;
      const value = p ? S.readTimeval(mem, p + S.SIZEOF_TIMEVAL) : 0;
      const r = call(K.setitimer, which, value, interval);
      if (typeof r === 'number') return r;
      const o = oldv >>> 0;
      if (o) {
        const prev = r as { interval: number; value: number };
        S.writeTimeval(mem, o, prev.interval);
        S.writeTimeval(mem, o + S.SIZEOF_TIMEVAL, prev.value);
      }
      return 0;
    },
    SYS_getitimer: (which, cur) => {
      const r = call(K.getitimer, which);
      if (typeof r === 'number') return r;
      const prev = r as { interval: number; value: number };
      S.writeTimeval(mem, cur >>> 0, prev.interval);
      S.writeTimeval(mem, (cur >>> 0) + S.SIZEOF_TIMEVAL, prev.value);
      return 0;
    },
    SYS_alarm: (seconds) => {
      const r = call(K.setitimer, A.ITIMER_REAL, (seconds >>> 0) * 1000, 0);
      if (typeof r === 'number') return r;
      return Math.ceil((r as { value: number }).value / 1000);
    },
    SYS_timerfd_create: (clk, flags) => n(K.timerfd_create, clk, flags),
    SYS_timerfd_settime: timerfdSettime,
    SYS_timerfd_gettime: timerfdGettime,
    SYS_timer_create: () => -E.NOSYS,

    // --- time ------------------------------------------------------------------------
    SYS_clock_gettime: (clk, ts) => {
      const t = clockNow(clk);
      if (t === null) {
        const dt = dynCpuClock(clk);
        if (dt === null) return -E.INVAL;
        S.writeTimespec(mem, ts >>> 0, dt);
        return 0;
      }
      const c = (clocks ??= new ClockReadings());
      c.read(clk, t);
      mem.setI64(ts >>> 0, c.sec);
      mem.setI64((ts >>> 0) + 8, c.nsec);
      return 0;
    },
    SYS_clock_getres: (clk, ts) => {
      if (clockNow(clk) === null && dynCpuClock(clk) === null) return -E.INVAL;
      if (ts >>> 0 !== 0) {
        mem.setI64(ts >>> 0, 0);
        mem.setI64((ts >>> 0) + 8, CLOCK_RES_NS);
      }
      return 0;
    },
    SYS_gettimeofday: (tv, tz) => {
      if (tv >>> 0 !== 0) S.writeTimeval(mem, tv >>> 0, now());
      if (tz >>> 0 !== 0) mem.zero(tz >>> 0, 8);
      return 0;
    },
    SYS_time: (tloc) => {
      const t = Math.floor(now() / 1000);
      if (tloc >>> 0 !== 0) mem.setI64(tloc >>> 0, t);
      return t;
    },
    SYS_nanosleep: (req, rem) => {
      const ms = S.readTimespec(mem, req >>> 0);
      if (ms < 0) return -E.INVAL;
      const left = sleepUntil(monotonic() + ms);
      if (left > 0 || sys.signalPending()) {
        if (rem >>> 0 !== 0) S.writeTimespec(mem, rem >>> 0, left);
        return -E.INTR;
      }
      return 0;
    },
    SYS_clock_nanosleep: (clk, flags, req, rem) => {
      const base = clockNow(clk);
      if (base === null) return -E.INVAL;
      const ms = S.readTimespec(mem, req >>> 0);
      const deadline = flags & A.TIMER_ABSTIME ? monotonic() + (ms - base) : monotonic() + ms;
      const left = sleepUntil(deadline);
      if (left > 0 || sys.signalPending()) {
        if (rem >>> 0 !== 0 && !(flags & A.TIMER_ABSTIME)) S.writeTimespec(mem, rem >>> 0, left);
        return -E.INTR;
      }
      return 0;
    },
    SYS_futex: futex,
    SYS_getrandom: (buf, len) => {
      const size = len >>> 0;
      const tmp = new Uint8Array(Math.min(size, 65536));
      for (let off = 0; off < size; off += tmp.byteLength) {
        const chunk = Math.min(tmp.byteLength, size - off);
        const view = chunk === tmp.byteLength ? tmp : tmp.subarray(0, chunk);
        crypto.getRandomValues(view);
        mem.u8.set(view, (buf >>> 0) + off);
      }
      return size;
    },

    // --- sockets ---------------------------------------------------------------------
    SYS_socket: (domain, type, protocol) => n(K.socket, domain, type, protocol),
    SYS_socketpair: (domain, type, protocol, sv) => {
      const r = call(K.socketpair, domain, type, protocol);
      if (typeof r === 'number') return r;
      const pair = r as number[];
      mem.setI32(sv >>> 0, pair[0]);
      mem.setI32((sv >>> 0) + 4, pair[1]);
      return 0;
    },
    SYS_bind: (fd, addr, len) => n(K.bind, fd, sockaddrArg(addr, len)),
    SYS_connect: (fd, addr, len) => n(K.connect, fd, sockaddrArg(addr, len)),
    SYS_listen: (fd, backlog) => n(K.listen, fd, backlog),
    SYS_accept: (fd, addr, len) => accept(fd, addr, len, 0),
    SYS_accept4: (fd, addr, len, flags) => accept(fd, addr, len, flags),
    SYS_sendto: sendto,
    SYS_recvfrom: recvfrom,
    SYS_shutdown: (fd, how) => n(K.shutdown, fd, how),
    SYS_getsockname: (fd, addr, len) => sockname(K.getsockname, fd, addr, len),
    SYS_getpeername: (fd, addr, len) => sockname(K.getpeername, fd, addr, len),
  };

  function writeStatfs(r: KValue, buf: number): number {
    if (typeof r === 'number') return r;
    const s = r as Record<string, number>;
    const p = buf >>> 0;
    mem.zero(p, S.SIZEOF_STATFS);
    mem.setU64(p, s.type);
    mem.setU64(p + 8, s.bsize);
    mem.setU64(p + 16, s.blocks);
    mem.setU64(p + 24, s.bfree);
    mem.setU64(p + 32, s.bavail);
    mem.setU64(p + 40, s.files);
    mem.setU64(p + 48, s.ffree);
    mem.setI32(p + 56, s.fsid ?? 0);
    mem.setU64(p + 64, s.namelen);
    mem.setU64(p + 72, s.bsize);
    mem.setU64(p + 80, s.flags ?? 0);
    return 0;
  }

  // --- administration, kernel log, SysV IPC, signalfd, sendfile (begin) ---
  Object.assign(impl, createAdminSyscalls({ mem, call, n, now, euid: () => ids().euid, leasedStat }));
  // --- administration, kernel log, SysV IPC, signalfd, sendfile (end) ---
  // --- python (begin) ---
  // waitid(type, id, siginfo_t *info, options, struct rusage *ru): the kernel
  // reports the child, this fills in the siginfo_t (si_signo, si_code, then
  // si_pid, si_uid, si_status at 16, 20, 24). Without a child to report
  // (WNOHANG) the whole siginfo_t is zero.
  impl.SYS_waitid = (idtype, id, infop, options, rusage) => {
    const r = call(K.waitid, idtype, id, options);
    if (typeof r === 'number') return r;
    const res = r as { pid: number; uid: number; code: number; status: number; rusage?: Rusage };
    const ip = infop >>> 0;
    if (ip !== 0) {
      mem.zero(ip, 128);
      if (res.pid > 0) {
        mem.setI32(ip, A.SIG.CHLD);
        mem.setI32(ip + 8, res.code);
        mem.setI32(ip + 16, res.pid);
        mem.setI32(ip + 20, res.uid);
        mem.setI32(ip + 24, res.status);
      }
    }
    if (rusage >>> 0 !== 0) writeRusage(rusage >>> 0, res.rusage ?? null);
    return 0;
  };
  // --- python (end) ---
  // --- pidfd, preadv2 (begin) ---
  impl.SYS_pidfd_open = (pid, flags) => n(K.pidfd_open, pid, flags >>> 0);
  // pidfd_send_signal(pidfd, sig, siginfo_t *info, flags): passes caller siginfo_t fields, or null for SI_USER.
  impl.SYS_pidfd_send_signal = (fd, sig, info, flags) => {
    const p = info >>> 0;
    let q: KValue = null;
    if (p !== 0) {
      if (mem.i32at(p) !== sig) return -E.INVAL;
      q = {
        errno: mem.i32at(p + 4),
        code: mem.i32at(p + 8),
        pid: mem.i32at(p + 16),
        uid: mem.u32(p + 20),
        value: BigInt(mem.u32(p + 24)),
      };
    }
    return n(K.pidfd_send_signal, fd, sig, flags >>> 0, q);
  };
  // --- pidfd, preadv2 (end) ---
  // --- kernel gaps (begin) ---
  // sendmsg, recvmsg, setsockopt, getsockopt: sockets.ts.
  Object.assign(impl, createSocketSyscalls({ mem, call, n, iovecs }));

  // copy_file_range(fd_in, loff_t *off_in, fd_out, loff_t *off_out, len, flags)
  impl.SYS_copy_file_range = (fdIn, offIn, fdOut, offOut, len, flags) => {
    const pin = offIn >>> 0;
    const pout = offOut >>> 0;
    const r = call(K.copy_file_range, fdIn, pin ? mem.i64n(pin) : null, fdOut, pout ? mem.i64n(pout) : null, len >>> 0, flags);
    if (typeof r === 'number') return r;
    const res = r as { n: number; offIn: number; offOut: number };
    if (pin) mem.setI64(pin, res.offIn);
    if (pout) mem.setI64(pout, res.offOut);
    return res.n;
  };

  // splice(fd_in, loff_t *off_in, fd_out, loff_t *off_out, len, flags)
  impl.SYS_splice = (fdIn, offIn, fdOut, offOut, len, flags) => {
    const pin = offIn >>> 0;
    const pout = offOut >>> 0;
    const r = call(K.splice, fdIn, pin ? mem.i64n(pin) : null, fdOut, pout ? mem.i64n(pout) : null, len >>> 0, flags >>> 0);
    if (typeof r === 'number') return r;
    const res = r as { n: number; offIn: number; offOut: number };
    if (pin) mem.setI64(pin, res.offIn);
    if (pout) mem.setI64(pout, res.offOut);
    return res.n;
  };

  // Named semaphores, which the kernel keeps (src/kernel/sys/psem.ts), for
  // the patched wali-musl (tools/toolchain/patches/wali-musl-process-shared.patch).
  // A sem_t's first int holds the value sem_open() started it with.
  const semInit = (sem: number): number => mem.i32at(sem >>> 0);
  // h5box_sem_wait(sem, at, flags): at is an absolute CLOCK_REALTIME timespec
  // or 0 (for ever), flags 1 is sem_trywait.
  impl.SYS_h5box_sem_wait = (sem, at, flags) => {
    let timeout = -1;
    if (flags & 1) timeout = 0;
    else if (at >>> 0 !== 0) {
      const nsec = mem.i64n((at >>> 0) + 8);
      if (nsec < 0 || nsec >= 1e9) return -E.INVAL;
      timeout = Math.max(0, S.readTimespec(mem, at >>> 0) - now());
    }
    const r = n(K.psem_wait, sem >>> 0, semInit(sem), timeout);
    return r === -E.TIMEDOUT && flags & 1 ? -E.AGAIN : r;
  };
  impl.SYS_h5box_sem_post = (sem) => n(K.psem_post, sem >>> 0, semInit(sem));
  impl.SYS_h5box_sem_getvalue = (sem) => n(K.psem_getvalue, sem >>> 0, semInit(sem));
  // --- kernel gaps (end) ---
  // --- posix_spawn (begin) ---
  // posix_spawn() and posix_spawnp() of the patched wali-musl (tools/toolchain/patches/wali-musl-posix-spawn-fork.patch)
  // start the child in one kernel call, without fork: h5box_spawn(path, actions, attr, argv, envp, search), with musl's
  // file actions (the newest struct fdop, or 0) and attributes (or 0) as they are, and posix_spawnp's PATH (or 0).
  // The child's pid, or -errno; the kernel does what musl's child did (sys/spawn.ts). Not restarted: the file
  // actions may have made something.
  impl.SYS_h5box_spawn = (path, actions, attr, argv, envp, search) => {
    const fa = S.readFileActions(mem, actions >>> 0);
    if (fa === null) return -E.NOMEM;
    const a = S.readSpawnattr(mem, attr >>> 0);
    if (a === null) return -E.INVAL;
    const { pgid, setsid, ...posix } = a;
    return n(K.spawn, {
      path: str(path),
      argv: mem.cstrArray(argv >>> 0),
      env: mem.cstrArray(envp >>> 0),
      cwd: null,
      fds: [],
      pgid,
      setsid,
      uid: -1,
      gid: -1,
      posix: { actions: fa, ...posix, search: search >>> 0 ? str(search) : null },
    });
  };
  // --- posix_spawn (end) ---
  // --- dynamic loading (begin) ---
  // dlopen() and its family (tools/toolchain/patches/wali-musl-dlopen.patch)
  // ask the runtime through these four: the loader (runtime/dl.ts) in a program
  // that can load libraries (wali-cc -rdynamic). One linked otherwise has no
  // registry, so its dlopen() fails, with an error dlerror() reports. The last
  // error is this thread's: every thread has its own instance.
  const dl = host.dl ?? null;
  let dlError = '';
  const dlFail = (what: string): number => {
    dlError = `${what}: dynamic loading is not set up in this program (link it with wali-cc -rdynamic)`;
    return -1;
  };
  // h5box_dlopen(file, mode, search, registry): the entry it loaded, or -1.
  impl.h5box_dlopen = (file, mode, search, reg) => (dl ? dl.dlopen(file, mode, search, reg) : dlFail(str(file)));
  // h5box_dlsym(index, name, void **out): 0, or -1.
  impl.h5box_dlsym = (index, name, out) => (dl ? dl.dlsym(index, name, out) : dlFail(str(name)));
  impl.h5box_dlclose = (index) => (dl ? dl.dlclose(index) : dlFail('dlclose'));
  // h5box_dlerror(buf, cap): copies at most cap - 1 bytes and a NUL, clears
  // the error; its length, 0 if there is none.
  impl.h5box_dlerror = (buf, cap) => {
    if (dl) return dl.dlerror(buf, cap);
    const bytes = utf8Encode(dlError);
    dlError = '';
    if (cap > 0) {
      const len = Math.min(bytes.byteLength, cap - 1);
      mem.u8.set(bytes.subarray(0, len), buf >>> 0);
      mem.u8[(buf >>> 0) + len] = 0;
    }
    return bytes.byteLength;
  };
  // --- dynamic loading (end) ---

  // Looked up by the names a module imports (any string): nothing comes from Object.prototype.
  return Object.assign(Object.create(null) as Record<string, WaliImpl>, impl);
}

/** Syscalls that are transparently restarted after a SA_RESTART handler. */
export const RESTARTABLE = new Set([
  'SYS_read', 'SYS_readv', 'SYS_write', 'SYS_writev', 'SYS_pread64', 'SYS_pwrite64', 'SYS_open',
  'SYS_openat', 'SYS_wait4', 'SYS_ioctl', 'SYS_accept', 'SYS_accept4', 'SYS_connect', 'SYS_recvfrom',
  'SYS_recvmsg', 'SYS_sendto', 'SYS_sendmsg', 'SYS_futex', 'SYS_flock', 'SYS_fcntl',
  'SYS_sendfile',
]);
// --- python (begin) ---
RESTARTABLE.add('SYS_waitid');
// --- python (end) ---
// --- kernel gaps (begin) ---
RESTARTABLE.add('SYS_h5box_sem_wait');
RESTARTABLE.add('SYS_splice');
// --- kernel gaps (end) ---
