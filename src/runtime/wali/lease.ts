// Files this thread reads without the kernel: the process's side of kernel/lease.ts.
//
// openat's answer may come with a lease on the file: its attributes, its
// bytes if it is small, and a word of the thread's channel that holds the
// file's offset (shared/channel.ts, the lease words). While the lease holds,
// read, readv, pread, lseek, fstat and close of that descriptor are answered
// here, from what the kernel sent; bytes not here are fetched as they are
// read (K.lease_pread), which moves nothing in the kernel.
//
// The kernel ends a lease by swapping the word for LEASE_NONE, at any moment.
// So every answer given here ends with a look at the word: a call that moves
// the offset does it with a compare-and-swap from the value this thread left
// there, one that does not compares the word with that value. If the word is
// another, the lease is over and the answer is thrown away: the call goes to
// the kernel like any other, which by then has the offset. An answer that
// passes was true when the word was read, which is as good as a call the
// kernel served just before it took the file back.
//
// What is known of a file is forgotten with its lease. A record can outlive
// its lease unnoticed (the kernel took the file back, another thread closed
// the descriptor): the word tells, since the kernel hands a word out again
// only in an answer to this thread, which drops what it knew of it (opened()).
//
// Bytes of a file come in the kernel's answers (with the lease, and to K.lease_pread). They are read where they
// lie, in the channel, for as long as they lie there: until this thread's next call, which first has what is
// still to be read of them copied out (SyscallClient.beforeCall). A file read and closed before the thread asks
// the kernel anything else is copied once from the channel to the program, as a read by the kernel is.

import { SEEK_CUR, SEEK_END, SEEK_SET } from '../../shared/abi.ts';
import { LEASE_CLOSED, LEASE_MAX_POS, MAX_IO_BYTES, type SyscallClient } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { K } from '../../shared/kcalls.ts';
import type { Mem } from '../mem.ts';

/**
 * A read of this many bytes or more, or one that reaches the end of the file, has what it lacks fetched for itself
 * alone. A smaller one fetches a window ahead of it, AHEAD times its size (within the bounds), which the reads
 * after it are answered from. The windows are small: the kernel serves one thread at a time, and a thread that
 * waits for many bytes to be copied (some 0.5 µs for each KiB the caches do not hold) goes to sleep waiting.
 * They also bound what a thread keeps of its files: a window for each lease word at most.
 */
const THROUGH_BYTES = 32 * 1024;
const AHEAD = 8;
const WINDOW_MIN_BYTES = 16 * 1024;
const WINDOW_MAX_BYTES = 32 * 1024;

interface Leased {
  fd: number;
  /** The lease word (Channel.leases). */
  slot: number;
  /** The offset: the word holds it plus one for as long as the lease holds. */
  pos: number;
  size: number;
  /** The file's attributes, as packStat gives them. */
  stat: number[];
  /** Bytes of the file at hand, if any (in the channel, or in a buffer of the file's own): `len` of them, from offset `at` of the file on. */
  buf: Uint8Array | null;
  at: number;
  len: number;
}

export interface FileLeases {
  /** Takes the answer to K.openat: the descriptor, or the error. */
  opened(r: KValue): number;
  /** read(): the bytes read; null if the kernel is to answer (as for every call below). */
  read(fd: number, buf: number, count: number): number | null;
  /** readv(): as one read into the buffers in turn, of bytes that follow one another in the file. */
  readv(fd: number, vecs: readonly { base: number; len: number }[]): number | null;
  pread(fd: number, buf: number, count: number, offset: number): number | null;
  lseek(fd: number, offset: number, whence: number): number | null;
  /** fstat(): the fields in packStat's order. */
  fstat(fd: number): number[] | null;
  close(fd: number): number | null;
}

/** What the leases use of the thread's syscall client: its calls, its lease words, and its hooks before a call and before a wait. */
export type LeaseSys = Pick<SyscallClient, 'call' | 'leases' | 'beforeCall' | 'beforeWait'>;

export function createFileLeases(sys: LeaseSys, mem: Mem): FileLeases {
  const words = sys.leases;
  const call = (nr: number, ...args: KValue[]): KValue => sys.call(nr, ...args);
  const byFd: (Leased | undefined)[] = [];
  const bySlot: (Leased | undefined)[] = [];
  /** The file whose bytes at hand lie in the channel, in the kernel's last answer: the thread's next call writes over them (save). */
  let resident: Leased | null = null;
  /** The buffer the last file to let go of one had, for the next that needs one. */
  let spare: Uint8Array | null = null;
  /**
   * A file was closed here, which the kernel learns at the process's next call: before this thread waits without
   * the kernel, for as long as it may, it makes one (SyscallClient.beforeWait is set for as long).
   */
  const tell = (): void => {
    sys.beforeWait = null;
    call(K.lease_sync);
  };

  /** `l` has no bytes at hand any more. */
  const drop = (l: Leased): void => {
    if (resident === l) {
      resident = null;
      sys.beforeCall = null;
    } else if (l.buf !== null && (spare === null || spare.byteLength < l.buf.byteLength)) spare = l.buf;
    l.buf = null;
  };

  /** The lease is over: what was known of the file goes. Null, for the caller to hand on. */
  const forget = (l: Leased): null => {
    if (byFd[l.fd] === l) byFd[l.fd] = undefined;
    if (bySlot[l.slot] === l) bySlot[l.slot] = undefined;
    drop(l);
    return null;
  };

  /** Copies `bytes`, the file's from offset `at` on, to a buffer of its own. */
  const keep = (l: Leased, bytes: Uint8Array, at: number): void => {
    const need = bytes.byteLength;
    let buf: Uint8Array;
    if (spare !== null && spare.byteLength >= need) {
      buf = spare;
      spare = null;
    } else buf = new Uint8Array(need);
    buf.set(bytes);
    l.buf = buf;
    l.at = at;
    l.len = need;
  };

  /**
   * Before the thread's next call: what the file that reads from the channel has still to read there moves to a
   * buffer of its own (from its offset on, if that is within the bytes; nothing if it is past them).
   */
  const save = (): void => {
    const l = resident!;
    resident = null;
    sys.beforeCall = null;
    const bytes = l.buf!;
    l.buf = null;
    const end = l.at + l.len;
    if (l.pos >= end) return;
    const from = l.pos > l.at ? l.pos : l.at;
    keep(l, bytes.subarray(from - l.at, l.len), from);
  };

  /** `bytes`, in the answer the kernel just gave, are the file's from offset `at` on: read from there until the next call. */
  const lodge = (l: Leased, bytes: Uint8Array, at: number): void => {
    drop(l);
    l.buf = bytes;
    l.at = at;
    l.len = bytes.byteLength;
    resident = l;
    sys.beforeCall = save;
  };

  // A lease table that an earlier image of this thread left behind (execve) left its hooks too.
  sys.beforeCall = null;
  sys.beforeWait = null;

  /** Copies `n` bytes of the file from `pos` to `dst` (they are within its size); false if the kernel says the lease is over. */
  const copy = (l: Leased, pos: number, n: number, dst: number): boolean => {
    let done = 0;
    while (done < n) {
      const q = pos + done;
      const left = n - done;
      if (l.buf !== null && q >= l.at && q < l.at + l.len) {
        const from = q - l.at;
        const take = Math.min(left, l.len - from);
        mem.u8.set(l.buf.subarray(from, from + take), dst + done);
        done += take;
        continue;
      }
      const rest = l.size - q;
      const through = n >= THROUGH_BYTES || left >= rest;
      const want = through ? Math.min(left, MAX_IO_BYTES) : Math.min(rest, Math.max(WINDOW_MIN_BYTES, Math.min(WINDOW_MAX_BYTES, n * AHEAD)));
      // (What it has at hand and has read past, or is about to replace, is not worth keeping through the call.)
      if (!through || (l.buf !== null && l.at + l.len <= q)) drop(l);
      const r = call(K.lease_pread, l.fd, want, q);
      // (The kernel has seen what was closed here: it looks before it serves a call.)
      sys.beforeWait = null;
      if (typeof r === 'number') return false;
      const got = r as Uint8Array;
      if (got.byteLength === 0) return false;
      if (through) {
        mem.u8.set(got, dst + done);
        done += got.byteLength;
      } else lodge(l, got, q);
    }
    return true;
  };

  return {
    opened(r) {
      sys.beforeWait = null;
      if (typeof r === 'number') {
        // The descriptor is another file's now: a lease this number had is over.
        if (r >= 0 && byFd[r] !== undefined) forget(byFd[r]!);
        return r;
      }
      const a = r as [number, number, number[], Uint8Array];
      const fd = a[0];
      const slot = a[1];
      if (bySlot[slot] !== undefined) forget(bySlot[slot]!);
      if (byFd[fd] !== undefined) forget(byFd[fd]!);
      const stat = a[2];
      const l: Leased = { fd, slot, pos: 0, size: stat[7], stat, buf: null, at: 0, len: 0 };
      if (a[3].byteLength > 0) lodge(l, a[3], 0);
      byFd[fd] = l;
      bySlot[slot] = l;
      return fd;
    },

    read(fd, buf, count) {
      const l = byFd[fd];
      if (l === undefined) return null;
      const p = l.pos;
      let n = l.size - p;
      if (n > count) n = count;
      if (n > 0) {
        if (!copy(l, p, n, buf)) return forget(l);
      } else n = 0;
      if (Atomics.compareExchange(words, l.slot, p + 1, p + n + 1) !== p + 1) return forget(l);
      l.pos = p + n;
      return n;
    },

    readv(fd, vecs) {
      const l = byFd[fd];
      if (l === undefined) return null;
      // One offset to start from and one move of it at the end: no other reader's bytes come in between.
      const p = l.pos;
      let n = 0;
      for (const v of vecs) {
        const take = Math.min(v.len, l.size - p - n);
        if (take <= 0) break;
        if (!copy(l, p + n, take, v.base)) return forget(l);
        n += take;
      }
      if (Atomics.compareExchange(words, l.slot, p + 1, p + n + 1) !== p + 1) return forget(l);
      l.pos = p + n;
      return n;
    },

    pread(fd, buf, count, offset) {
      const l = byFd[fd];
      if (l === undefined) return null;
      // (A negative offset is the kernel's to refuse.)
      if (!(offset >= 0)) return forget(l);
      let n = l.size - offset;
      if (n > count) n = count;
      if (n > 0) {
        if (!copy(l, offset, n, buf)) return forget(l);
      } else n = 0;
      if (Atomics.load(words, l.slot) !== l.pos + 1) return forget(l);
      return n;
    },

    lseek(fd, offset, whence) {
      const l = byFd[fd];
      if (l === undefined) return null;
      const to = whence === SEEK_SET ? offset : whence === SEEK_CUR ? l.pos + offset : whence === SEEK_END ? l.size + offset : -1;
      // The kernel's: an error, SEEK_DATA and SEEK_HOLE, an offset the lease word cannot hold.
      if (!Number.isInteger(to) || to < 0 || to > LEASE_MAX_POS) return forget(l);
      if (Atomics.compareExchange(words, l.slot, l.pos + 1, to + 1) !== l.pos + 1) return forget(l);
      l.pos = to;
      return to;
    },

    fstat(fd) {
      const l = byFd[fd];
      if (l === undefined) return null;
      if (Atomics.load(words, l.slot) !== l.pos + 1) return forget(l);
      return l.stat;
    },

    close(fd) {
      const l = byFd[fd];
      if (l === undefined) return null;
      forget(l);
      if (Atomics.compareExchange(words, l.slot, l.pos + 1, LEASE_CLOSED) !== l.pos + 1) return null;
      sys.beforeWait = tell;
      return 0;
    },
  };
}
