// Pipes and FIFOs.

import {
  FIONREAD,
  O_ACCMODE,
  O_NONBLOCK,
  O_RDONLY,
  O_RDWR,
  O_WRONLY,
  POLLERR,
  POLLHUP,
  POLLIN,
  POLLOUT,
  SIG,
  S_IFIFO,
} from '../shared/abi.ts';
import { REPLY_READY, type SyscallServer } from '../shared/channel.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn, type Wakeable } from './wait.ts';

export const PIPE_BUF = 4096;
export const DEFAULT_PIPE_CAPACITY = 65536;
/** Linux /proc/sys/fs/pipe-max-size: largest single pipe buffer (1 MiB). */
export const PIPE_MAX_SIZE = 1 << 20;
/** Per-user pipe capacity soft/hard caps (bytes): past soft, new pipes get PIPE_BUF and F_SETPIPE_SZ refuses growth; past hard, EMFILE. */
export const PIPE_USER_SOFT = 16 * 1024 * 1024;
export const PIPE_USER_HARD = 64 * 1024 * 1024;

const EMPTY = new Uint8Array(0);

/** Hooks for accounting a pipe's backing buffer bytes (alloc) and per-user logical capacity (reserve). */
export interface PipeHooks {
  /** Backing buffer bytes changed by `delta` (+grow, -shrink/drop). Throwing ENOMEM aborts growth. */
  alloc?(delta: number): void;
  /** Logical capacity changed by `delta` (`grow` is true for F_SETPIPE_SZ raising capacity). */
  reserve?(delta: number, grow: boolean): void;
}

/** A byte ring buffer allocated on demand, with reader/writer accounting. */
export class Pipe {
  private buf: Uint8Array = EMPTY;
  private cap: number;
  private head = 0; // read position
  private len = 0;
  private reserved = 0;
  private readonly hooks: PipeHooks | null;
  private writerWaiter: Wakeable | null = null;
  private writerNeed = 0;
  readers = 0;
  writers = 0;
  readonly readWait = new WaitQueue();
  readonly writeWait = new WaitQueue();
  /** Woken when the number of readers or writers changes (FIFO opens). */
  readonly openWait = new WaitQueue();

  constructor(capacity = DEFAULT_PIPE_CAPACITY, hooks: PipeHooks | null = null) {
    this.cap = capacity;
    this.hooks = hooks;
    if (hooks?.reserve && capacity > 0) {
      hooks.reserve(capacity, false);
      this.reserved = capacity;
    }
  }

  get capacity(): number {
    return this.cap;
  }
  get allocated(): number {
    return this.buf.byteLength;
  }
  get available(): number {
    return this.len;
  }
  get space(): number {
    return this.cap - this.len;
  }

  private grow(need: number): void {
    let nextCap = this.buf.byteLength || Math.min(PIPE_BUF, this.cap);
    if (nextCap === 0) nextCap = need;
    while (nextCap < need) nextCap *= 2;
    if (nextCap > this.cap) nextCap = this.cap;
    const delta = nextCap - this.buf.byteLength;
    if (delta <= 0) return;
    this.hooks?.alloc?.(delta);
    const next = new Uint8Array(nextCap);
    if (this.len > 0) this.copyOut(next, 0, this.len);
    this.buf = next;
    this.head = 0;
    this.writerWaiter = null;
    this.writerNeed = 0;
    this.writeWait.wake();
  }

  /** Records the minimum free space needed by the sole blocked PipeEnd.write waiter `w`. */
  setWriterNeed(w: Wakeable, need: number): void {
    this.writerWaiter = w;
    this.writerNeed = need;
  }

  /** Clears `writerWaiter` if it still points to `w` (e.g. after EINTR or task exit). */
  clearWriterNeed(w: Wakeable): void {
    if (this.writerWaiter === w) {
      this.writerWaiter = null;
      this.writerNeed = 0;
    }
  }

  /** Wakes blocked writers and poll/epoll watchers when space may satisfy them. */
  wakeWriters(): void {
    if (this.writerWaiter !== null && this.writeWait.isOnly(this.writerWaiter) && this.space < this.writerNeed) {
      return;
    }
    this.writerWaiter = null;
    this.writerNeed = 0;
    this.writeWait.wake();
  }

  setCapacity(capacity: number): void {
    if (capacity < this.len) throw new KError(E.BUSY);
    const prevCap = this.cap;
    if (this.hooks?.reserve) {
      const delta = capacity - this.reserved;
      if (delta !== 0) {
        this.hooks.reserve(delta, delta > 0);
        this.reserved = capacity;
      }
    }
    this.cap = capacity;
    if (this.buf.byteLength > capacity) {
      const prev = this.buf.byteLength;
      if (this.len === 0) {
        this.buf = EMPTY;
        this.head = 0;
      } else {
        const next = new Uint8Array(capacity);
        this.copyOut(next, 0, this.len);
        this.buf = next;
        this.head = 0;
      }
      this.hooks?.alloc?.(this.buf.byteLength - prev);
    }
    if (capacity > prevCap) this.wakeWriters();
  }

  /** Wakes all waiters on writeWait unconditionally (e.g. reader closed or capacity grown). */
  wakeAllWriters(): void {
    this.writerWaiter = null;
    this.writerNeed = 0;
    this.writeWait.wake();
  }

  /** Lets go of the bytes, the backing buffer and any reserved capacity (no one reads it any more). */
  drop(): void {
    const prev = this.buf.byteLength;
    this.buf = EMPTY;
    this.cap = 0;
    this.head = this.len = 0;
    this.writerWaiter = null;
    this.writerNeed = 0;
    if (prev > 0) this.hooks?.alloc?.(-prev);
    if (this.reserved > 0) {
      const r = this.reserved;
      this.reserved = 0;
      this.hooks?.reserve?.(-r, false);
    }
  }

  private copyOut(dst: Uint8Array, offset: number, n: number): void {
    const cap = this.buf.byteLength;
    const first = Math.min(n, cap - this.head);
    dst.set(this.head === 0 && first === cap ? this.buf : this.buf.subarray(this.head, this.head + first), offset);
    if (first < n) dst.set(this.buf.subarray(0, n - first), offset + first);
  }

  /** Returns a copy of up to `max` bytes without consuming them. */
  peek(max: number): Uint8Array {
    const n = Math.min(max, this.len);
    if (n === 0) return EMPTY;
    const out = new Uint8Array(n);
    this.copyOut(out, 0, n);
    return out;
  }

  /** Removes up to `max` bytes, copying them into `dst` at `offset`, and returns the count. */
  takeInto(dst: Uint8Array, offset: number, max: number): number {
    const n = Math.min(max, this.len);
    if (n === 0) return 0;
    this.copyOut(dst, offset, n);
    this.head = (this.head + n) % this.buf.byteLength;
    this.len -= n;
    if (this.len === 0) this.head = 0;
    return n;
  }

  /** Removes and returns up to `max` bytes. */
  take(max: number): Uint8Array {
    const n = Math.min(max, this.len);
    if (n === 0) return EMPTY;
    const out = new Uint8Array(n);
    this.takeInto(out, 0, n);
    return out;
  }

  /** Removes up to `max` bytes without copying them out. */
  discard(max: number): void {
    const n = Math.min(max, this.len);
    if (n === 0) return;
    this.head = (this.head + n) % this.buf.byteLength;
    this.len -= n;
    if (this.len === 0) this.head = 0;
  }

  /** Appends as much of `data` as fits; returns the number of bytes stored. */
  put(data: Uint8Array): number {
    const n = Math.min(data.byteLength, this.cap - this.len);
    if (n === 0) return 0;
    const need = this.len + n;
    if (need > this.buf.byteLength) this.grow(need);
    const cap = this.buf.byteLength;
    const tail = (this.head + this.len) % cap;
    const first = Math.min(n, cap - tail);
    if (first === data.byteLength) {
      this.buf.set(data, tail);
    } else {
      this.buf.set(data.subarray(0, first), tail);
      if (first < n) this.buf.set(data.subarray(first, n), 0);
    }
    this.len += n;
    return n;
  }
}

export class PipeEnd extends File {
  readonly pipe: Pipe;
  private readonly canRead: boolean;
  private readonly canWrite: boolean;
  private readonly kill: (task: Task, sig: number) => void;

  constructor(pipe: Pipe, flags: number, kill: (task: Task, sig: number) => void) {
    super(flags);
    this.pipe = pipe;
    this.kill = kill;
    const acc = flags & O_ACCMODE;
    this.canRead = acc === O_RDONLY || acc === O_RDWR;
    this.canWrite = acc === O_WRONLY || acc === O_RDWR;
    if (this.canRead) pipe.readers++;
    if (this.canWrite) pipe.writers++;
    pipe.openWait.wake();
  }

  protected anonMode(): number {
    return S_IFIFO | 0o600;
  }

  /** Another end of the same pipe, as Linux opens a pipe's /proc/<pid>/fd/<n> as a FIFO (without waiting for the other end). */
  reopen(flags: number): PipeEnd {
    return new PipeEnd(this.pipe, flags, this.kill);
  }

  read(task: Task | null, len: number): Uint8Array | Promise<Uint8Array> {
    if (!this.canRead) throw new KError(E.BADF);
    if (len === 0) return EMPTY;
    const pipe = this.pipe;
    if (pipe.available > 0) {
      const data = pipe.take(len);
      pipe.wakeWriters();
      return data;
    }
    if (pipe.writers === 0) return EMPTY;
    if (this.nonblock) throw new KError(E.AGAIN);
    return this.readWait(task, len);
  }

  private async readWait(task: Task | null, len: number): Promise<Uint8Array> {
    const pipe = this.pipe;
    while (pipe.available === 0) {
      if (pipe.writers === 0) return EMPTY;
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, pipe.readWait);
    }
    const data = pipe.take(len);
    pipe.wakeWriters();
    return data;
  }

  /** Reads directly into `server`'s channel response buffer without an intermediate allocation. */
  readInto(task: Task, len: number, server: SyscallServer): KValue | Promise<KValue> {
    if (!this.canRead) throw new KError(E.BADF);
    if (len === 0) return EMPTY;
    const pipe = this.pipe;
    if (pipe.available > 0) {
      const n = Math.min(len, pipe.available);
      const off = server.prepareBytesReply(n);
      pipe.takeInto(server.channel.data, off, n);
      pipe.wakeWriters();
      return REPLY_READY;
    }
    if (pipe.writers === 0) return EMPTY;
    if (this.nonblock) throw new KError(E.AGAIN);
    return this.readIntoWait(task, len, server);
  }

  private async readIntoWait(task: Task, len: number, server: SyscallServer): Promise<KValue> {
    const pipe = this.pipe;
    while (pipe.available === 0) {
      if (pipe.writers === 0) return EMPTY;
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, pipe.readWait);
    }
    if (task.exited || task.proc.state !== 'running') return 0;
    const n = Math.min(len, pipe.available);
    const off = server.prepareBytesReply(n);
    pipe.takeInto(server.channel.data, off, n);
    pipe.wakeWriters();
    return REPLY_READY;
  }

  /**
   * Writes `data` to the pipe. When `pinned` is true, `data` lives in the calling task's
   * syscall channel and stays immutable while the task is blocked, avoiding `data.slice()`.
   */
  write(task: Task | null, data: Uint8Array, pinned = false): number | Promise<number> {
    if (!this.canWrite) throw new KError(E.BADF);
    const pipe = this.pipe;
    const total = data.byteLength;
    if (total === 0) return 0;
    if (pipe.readers === 0) {
      if (task) this.kill(task, SIG.PIPE);
      throw new KError(E.PIPE);
    }
    // Writes of up to PIPE_BUF bytes are atomic: all or nothing.
    const atomic = total <= PIPE_BUF;
    let written = 0;
    if (pipe.space >= (atomic ? total : 1)) {
      written = pipe.put(data);
      pipe.readWait.wake();
      if (written === total) return written;
    }
    if (this.nonblock) {
      if (written > 0) return written;
      throw new KError(E.AGAIN);
    }
    // The source view may be reused once we go to sleep unless pinned by a blocked syscall.
    const rest = pinned ? (written === 0 ? data : data.subarray(written)) : data.slice(written);
    return this.writeWait(task, rest, written, total, atomic);
  }

  private async writeWait(
    task: Task | null,
    rest: Uint8Array,
    written: number,
    total: number,
    atomic: boolean,
  ): Promise<number> {
    const pipe = this.pipe;
    let off = 0;
    for (;;) {
      const need = atomic ? total - written : 1;
      const waiting = sleepOn(task, pipe.writeWait);
      const w = task?.waiter ?? null;
      if (w) pipe.setWriterNeed(w, need);
      try {
        await waiting;
      } catch (err) {
        if (written > 0) return written;
        throw err;
      } finally {
        if (w) pipe.clearWriterNeed(w);
      }
      if (task?.exited) return written;
      for (;;) {
        if (pipe.readers === 0) {
          if (task) this.kill(task, SIG.PIPE);
          if (written > 0) return written;
          throw new KError(E.PIPE);
        }
        const remaining = total - written;
        if (pipe.space >= (atomic ? remaining : 1)) {
          let n: number;
          try {
            n = pipe.put(off === 0 ? rest : rest.subarray(off));
          } catch (err) {
            if (written > 0) return written;
            throw err;
          }
          written += n;
          off += n;
          pipe.readWait.wake();
          if (written === total) return written;
          continue;
        }
        if (this.nonblock) {
          if (written > 0) return written;
          throw new KError(E.AGAIN);
        }
        break;
      }
    }
  }

  ioctl(_task: Task | null, request: number): KValue {
    if (request === FIONREAD) return this.pipe.available;
    throw new KError(E.NOTTY);
  }

  poll(): number {
    const pipe = this.pipe;
    let mask = 0;
    if (this.canRead) {
      if (pipe.available > 0) mask |= POLLIN;
      if (pipe.writers === 0) mask |= POLLHUP;
    }
    if (this.canWrite) {
      if (pipe.readers === 0) mask |= POLLERR;
      else if (pipe.space >= PIPE_BUF) mask |= POLLOUT;
    }
    return mask;
  }

  pollQueues(): WaitQueue[] {
    return [this.pipe.readWait, this.pipe.writeWait, this.pipe.openWait];
  }

  protected release(): void {
    const pipe = this.pipe;
    if (this.canRead) pipe.readers--;
    if (this.canWrite) pipe.writers--;
    if (pipe.readers === 0 && pipe.writers === 0) pipe.drop();
    pipe.readWait.wake();
    pipe.wakeAllWriters();
    pipe.openWait.wake();
  }

  describe(): string {
    return this.path ? super.describe() : `pipe:[${this.stat().ino}]`;
  }
}

/** Opens one end of a named pipe, with the blocking rules of fifo(7). */
export async function openFifo(
  pipe: Pipe,
  flags: number,
  task: Task | null,
  kill: (task: Task, sig: number) => void,
): Promise<File> {
  const acc = flags & O_ACCMODE;
  const end = new PipeEnd(pipe, flags, kill);
  // Hold a reference while we may sleep so release() accounting stays right.
  end.ref();
  try {
    if (acc === O_RDONLY) {
      while (pipe.writers === 0 && !(flags & O_NONBLOCK)) await sleepOn(task, pipe.openWait);
    } else if (acc === O_WRONLY) {
      if (pipe.readers === 0 && flags & O_NONBLOCK) throw new KError(E.NXIO);
      while (pipe.readers === 0) await sleepOn(task, pipe.openWait);
    }
  } catch (err) {
    end.unref();
    throw err;
  }
  end.refs--; // hand the object back un-referenced; the fd table takes over
  return end;
}
