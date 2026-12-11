// The syscall channel: one SharedArrayBuffer per thread, shared between the
// worker that runs the thread and the kernel.
//
//   process worker                      kernel
//   --------------                      ------
//   encode request into data area
//   STATE := REQUEST, ring doorbell --> sees REQUEST, runs the syscall
//   Atomics.wait(STATE)                 encode response, STATE := RESPONSE
//   decode response              <----- Atomics.notify(STATE)
//   STATE := IDLE
//
// The process side blocks synchronously, which is what lets unmodified,
// blocking Linux code run on a platform whose only primitives are async.
//
// When a process dies the kernel swaps STATE to DEAD. A thread re-enters
// user code only by moving STATE from RESPONSE (end of a call) or WAITING
// (end of a local wait) back to IDLE; if that compare-and-swap fails the
// thread parks instead. The value DEAD replaced therefore tells the kernel
// whether the thread could still run user code: only IDLE means it might.
// That is what makes the memory of a dead process safe to reuse, and its
// worker: the kernel then swaps DEAD for RELEASED, and the parked thread
// unwinds to its worker's event loop (ThreadReleased) to take another image.

import { Decoder, Encoder, type KValue } from './codec.ts';
import { unwind } from './unwind.ts';

/**
 * The version of what a kernel and the threads it serves exchange: this channel, the codec's wire format (codec.ts)
 * and the messages that start a thread (kernel/platform.ts). A kernel and a process worker of different builds (a
 * cache that serves one of each) refuse each other at the worker's start, and a JavaScript executable, which carries
 * its own copy of the codec, names it on its first line (jsexe.ts). Raise it with any change to one of them.
 */
export const CHANNEL_PROTOCOL = 2;

/** What a kernel or a process worker says when the other's CHANNEL_PROTOCOL is `theirs`, not its own. */
export function protocolMismatch(theirs: unknown): string {
  return `the kernel and its process workers are from different builds (channel protocol ${theirs ?? 'none'}, not ${CHANNEL_PROTOCOL}): load both again, not from a cache`;
}

export const CH_HEADER_BYTES = 64;
/** Header word indexes (Int32). */
export const CH_STATE = 0;
export const CH_NR = 1;
export const CH_REQ_LEN = 2;
export const CH_RES_LEN = 3;
/** Non-zero while the thread has deliverable signals pending. Also the wait
 *  word for interruptible sleeps performed locally by the process side. */
export const CH_SIGNAL = 4;
// --- nodejs (begin) ---
/** Set by the process side to cancel its wait_events call in progress (sys/spawn.ts). */
export const CH_CANCEL = 15;
// --- nodejs (end) ---

export const ST_IDLE = 0;
export const ST_REQUEST = 1;
export const ST_RESPONSE = 2;
/** Blocked in a wait the process side performs itself (futex, sleep). */
export const ST_WAITING = 3;
/** The thread's process is gone: it must never run user code again. */
export const ST_DEAD = 4;
/** DEAD, and its worker is to serve another thread: a parked thread unwinds (ThreadReleased). */
export const ST_RELEASED = 5;

/**
 * Thrown on a thread of a dead process whose worker the kernel reuses: it
 * unwinds the stack to the worker's event loop without running any of the
 * program's code (unwind.ts: past its catch_all handlers too).
 */
export class ThreadReleased {}

/**
 * Default per-thread syscall channel size: 1 MiB payload plus 8 KiB for header,
 * lease words, codec framing/alignment and socket metadata, so 1 MiB I/O never splits.
 */
export const DEFAULT_CHANNEL_BYTES = (1 << 20) + 8192;
/** Largest single read/write payload that is guaranteed to fit (exact 1 MiB). */
export const MAX_IO_BYTES = 1 << 20;

/**
 * The lease words: the last LEASE_SLOTS Int32 of the channel, one for each file the thread reads without the
 * kernel (kernel/lease.ts, runtime/wali/lease.ts). LEASE_NONE: no lease; the file's offset plus one while the
 * thread holds one (its only writer then: it moves the offset with a compare-and-swap from the value it left);
 * LEASE_CLOSED once the thread closed the file, until the kernel has closed it too. The kernel takes a file back
 * by swapping in LEASE_NONE: what it finds there is the offset, or that the file is closed. A channel starts as zeros.
 */
export const LEASE_SLOTS = 64;
export const LEASE_NONE = 0;
export const LEASE_CLOSED = -1;
/** The largest offset a lease word holds. */
export const LEASE_MAX_POS = 0x7ffffffe;
/**
 * A file of up to this many bytes comes with its lease, whole (K.openat): most files a program opens to read are
 * read, and are smaller; the copy costs little where one is not. Of a larger file, which may as well be opened to
 * be mapped, or read in a few large reads, nothing is sent before it is asked for.
 */
export const LEASE_INLINE_BYTES = 16 * 1024;

const SPIN_ITERATIONS = 4000;

export class Channel {
  readonly sab: SharedArrayBuffer;
  readonly hdr: Int32Array;
  readonly data: Uint8Array;
  /** The lease words (LEASE_SLOTS). */
  readonly leases: Int32Array;

  constructor(sab: SharedArrayBuffer = new SharedArrayBuffer(DEFAULT_CHANNEL_BYTES)) {
    this.sab = sab;
    this.hdr = new Int32Array(sab, 0, CH_HEADER_BYTES / 4);
    const tail = sab.byteLength - LEASE_SLOTS * 4;
    this.data = new Uint8Array(sab, CH_HEADER_BYTES, tail - CH_HEADER_BYTES);
    this.leases = new Int32Array(sab, tail, LEASE_SLOTS);
  }
}

/**
 * The doorbell page is shared by the kernel and every worker. Word 0 is the
 * doorbell; from this byte offset on lies the box's wall clock (BoxRealtime).
 */
const DOORBELL_REALTIME = 8;

/** How long a reading of the time origin serves, in ms. */
const ORIGIN_MS = 100;

/**
 * How far the host's wall clock gets from the host clock before the box's clock is moved after it, in ms;
 * and how far a process worker's host clock may be from the kernel's before it is moved to the kernel's.
 */
const FOLLOW_MS = 100;

/** The host's clock in ms, as one worker reads it; `fresh`: with the time origin read now. */
export type HostClock = (fresh?: boolean) => number;

/** A worker's own host clock (hostClock). */
export interface WorkerClock extends HostClock {
  /** Moves it `ms` on, or back, for good: a process worker's to the kernel's (alignHostClock). */
  shift(ms: number): void;
  /** How far the kernel's was ahead of it after the last round trip (alignHostClock): what was left unmoved, in ms. */
  apart: number;
}

/**
 * hostNow() over `perf`: the global, or a stand-in in a test.
 *
 * The origin is read every ORIGIN_MS, twice, and the smaller reading taken.
 * In Chromium, Firefox and Node.js it is a constant. WebKit works it out at
 * each reading, from the monotonic clock and then the wall clock: a thread
 * taken off the processor between the two gets an origin too late by as long
 * as it waited, and the sum read next is that much earlier (docs/architecture.md,
 * 浏览器差异: 20 to 40 ms in a worker of a busy machine, some thirty times in
 * 8 s of reading). A reading can only be late, so the smaller of two is the
 * one that is not; and a host clock that is set is still followed.
 */
export function hostClock(perf: Pick<Performance, 'now' | 'timeOrigin'>): WorkerClock {
  let origin = 0;
  let readAt = Number.NEGATIVE_INFINITY;
  let skew = 0;
  const clock = (fresh?: boolean): number => {
    const t = perf.now();
    if (fresh || t - readAt >= ORIGIN_MS) {
      origin = Math.min(perf.timeOrigin, perf.timeOrigin) + skew;
      readAt = t;
    }
    return origin + t;
  };
  clock.shift = (ms: number): void => {
    skew += ms;
    readAt = Number.NEGATIVE_INFINITY;
  };
  clock.apart = 0;
  return clock;
}

/** Round trips to the kernel hostSkew makes at most, while what they tell leaves more than ALIGN_WITHIN_MS open. */
const ALIGN_TRIES = 3;
const ALIGN_WITHIN_MS = 1;

/**
 * How much to add to a process worker's host clock (`read`, afresh) for it to read the kernel's (`by`: 0 where the
 * two are less than FOLLOW_MS apart), and how far apart they are left (`left`). `kernel` asks the kernel for its
 * clock, a round trip: the kernel read its clock between the worker's two readings, so the difference lies between
 * what it is taken for at either end; up to ALIGN_TRIES round trips narrow that down, and the answer is the middle
 * (good to half of the narrowest trip, or better).
 *
 * Each worker's performance.timeOrigin is its own. Chromium takes it from the wall clock as the worker starts: in a
 * worker started after the host's wall clock was set (time synchronisation, a sleep), the host clock is ahead of the
 * kernel's by as much as it was set since the kernel started, or behind, for as long as the worker lives
 * (docs/architecture.md, 缺口 19: 2.4 to 4.9 s on a workstation whose clock is set ahead every half minute), and
 * with it CLOCK_MONOTONIC, CLOCK_REALTIME and the absolute times a process gives the kernel (timerfd). Smaller
 * differences are left as they are: Firefox's workers and WebKit's (whose origin follows the wall clock) did not
 * differ across a step, Node.js's worker threads by 0.9 ms, and a late reading of WebKit's origin is no step; nor is
 * a difference the round trip's length could account for taken for one.
 */
export function hostSkew(read: () => number, kernel: () => number): { by: number; left: number } {
  let low = Number.NEGATIVE_INFINITY;
  let high = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ALIGN_TRIES && high - low >= ALIGN_WITHIN_MS; i++) {
    const sent = read();
    const k = kernel();
    const back = read();
    low = Math.max(low, k - back);
    high = Math.min(high, k - sent);
  }
  const skew = (low + high) / 2;
  const by = Math.abs(skew) - (high - low) / 2 >= FOLLOW_MS ? skew : 0;
  return { by, left: skew - by };
}

/**
 * How far the host's wall clock (`wall`: Date.now()) is ahead of `clock`, read afresh. Two workers whose host clocks
 * agree find the same, to the millisecond Date.now() is rounded to (Firefox's two differ by up to one, 浏览器差异);
 * the kernel sends its own with each image (StartMessage), and a process worker asks the kernel for its clock only
 * where the two differ by FOLLOW_MS / 2 more than they did after its last round trip (alignHostClock): none where the
 * host's clock was never set, one where it was and the worker started after.
 */
export function wallAhead(clock: HostClock, wall?: () => number): number {
  return (wall ? wall() : Date.now()) - clock(true); // wall clock: compared with another worker's, to tell whether the host clocks differ
}

/**
 * Process side, before each image: moves this worker's host clock to the kernel's (hostSkew) where the two may differ
 * more than they did. `kernelAhead` is the kernel's wallAhead() as it sent the image, `ask` the round trip to it
 * (K.host_time). How far it moved it. Again at each image: where the host's wall clock was set between the kernel's
 * reading and this worker's, two clocks that differ can look alike, and the next image tells; a difference too small
 * to move (`apart`) is not asked about again.
 */
export function alignHostClock(clock: WorkerClock, kernelAhead: number, ask: () => number, wall?: () => number): number {
  if (Math.abs(wallAhead(clock, wall) - kernelAhead - clock.apart) < FOLLOW_MS / 2) return 0;
  const { by, left } = hostSkew(() => clock(true), ask);
  clock.shift(by);
  clock.apart = left;
  return by;
}

/**
 * The host's wall clock in ms, as the kernel and every process read it. One
 * source for all of them: Date.now() and performance.timeOrigin +
 * performance.now() differ by up to a millisecond either way in Firefox, so
 * a time the kernel sets (clock_settime) or stamps (file times) could
 * otherwise read as earlier in a process. The same source still differs a
 * little from one worker to the next: see BoxRealtime.
 */
export const hostNow = hostClock(performance);

export function createDoorbell(): SharedArrayBuffer {
  return new SharedArrayBuffer(DOORBELL_REALTIME + 16);
}

/** Words of BoxRealtime: Float64 bit patterns (Atomics has no Float64Array). */
const RT_OFFSET = 0;
const RT_FLOOR = 1;

/** How often the kernel compares the host's wall clock with the host clock (FOLLOW_MS), in ms. */
const FOLLOW_EVERY_MS = 1000;

/**
 * CLOCK_REALTIME of a box, as the kernel and every process read it: the
 * reader's host clock plus an offset that clock_settime() moves, never less
 * than the time set last. It lives in the doorbell page, so that reading it
 * stays local to each worker.
 *
 * The floor, because each worker's host clock is its own: performance.timeOrigin
 * is taken as the worker starts, and two workers' clocks differ by up to about
 * a millisecond, either way (docs/architecture.md, 浏览器差异). The kernel
 * computes the offset on its clock; a process whose clock is behind would read,
 * right after its clock_settime() returned, a time before the one it set.
 * The floor is simply the time set last, earlier or later than the one before
 * it: within about a millisecond of the set, every worker's host clock plus
 * the offset has passed it, and it no longer matters until the next set.
 * What it does not remove is the skew itself: a process may still read a time
 * slightly after one another worker reads later (a file time the kernel
 * stamps, say), or slightly before.
 *
 * The set stores the floor first, the offset second; a read loads the offset
 * first, the floor second (Atomics: sequentially consistent). A reader that
 * sees the new offset sees the new floor, so the only mix it can see is the
 * old offset with the new floor: that reads as the time set when the clock
 * moves forward, and as the clock before the set (host clock plus old offset)
 * when it moves back, as if the read had come just after or just before the
 * set. A reader ordered after the set (the caller of clock_settime once it has
 * returned, anyone it told through the kernel since) sees both new values.
 *
 * The host clock counts from a fixed origin (Chromium, Firefox, Node.js): it
 * does not see the host's wall clock set, stepped by time synchronisation,
 * or carried on through the machine's sleep. The kernel compares the two
 * (follow) whenever it reads the clock, at most once in FOLLOW_EVERY_MS, and
 * sets the box's clock as much further on, or back, as the host's wall clock
 * has moved: Date.now() is not read for the time (see hostNow), only for how
 * far it has moved. A process reads the clock without the kernel: while
 * threads run, the kernel's accounting tick has it compared (sync).
 */
export class BoxRealtime {
  private readonly words: BigInt64Array;
  private readonly host: HostClock;
  private readonly wall: (() => number) | undefined;
  private readonly bits = new BigInt64Array(1);
  private readonly value = new Float64Array(this.bits.buffer);
  /** How far ahead of the host clock the host's wall clock was when it was last followed. */
  private ahead = 0;
  /** When the two were last compared (the host clock). */
  private comparedAt = Number.NEGATIVE_INFINITY;

  /**
   * `host` reads the host's clock in ms as this worker sees it: hostNow, where the global is at hand.
   * `wall` is the kernel's alone: the host's wall clock (Date.now()), which its box's clock follows.
   */
  constructor(doorbell: SharedArrayBuffer, host: HostClock, wall?: () => number) {
    this.words = new BigInt64Array(doorbell, DOORBELL_REALTIME, 2);
    this.host = host;
    this.wall = wall;
  }

  private load(word: number): number {
    this.bits[0] = Atomics.load(this.words, word);
    return this.value[0];
  }

  private store(word: number, v: number): void {
    this.value[0] = v;
    Atomics.store(this.words, word, this.bits[0]);
  }

  /** Milliseconds since the epoch. */
  now(): number {
    let host = this.host();
    if (this.wall !== undefined && Math.abs(host - this.comparedAt) >= FOLLOW_EVERY_MS) {
      this.comparedAt = host;
      this.follow(this.wall());
      host = this.host();
    }
    const offset = this.load(RT_OFFSET);
    return Math.max(host + offset, this.load(RT_FLOOR));
  }

  /** The kernel, while threads run and it may read no time itself: has the clock compared with the host's when it is due. */
  sync(): void {
    this.now();
  }

  /** Sets the clock to `ms` since the epoch (the kernel, for clock_settime). */
  set(ms: number): void {
    this.store(RT_FLOOR, ms);
    this.store(RT_OFFSET, ms - this.host());
  }

  /**
   * `wall` is the host's wall clock (Date.now()): where that has moved FOLLOW_MS or more from the
   * host clock since the last time, the box's clock is set as much further on or back (a clock set
   * with clock_settime stays as far from the host's as it was set). Whether it moved.
   * The host clock is read afresh: WebKit's follows the wall clock by itself, some 100 ms late (hostClock).
   */
  follow(wall: number): boolean {
    const ahead = wall - this.host(true);
    const by = ahead - this.ahead;
    if (Math.abs(by) < FOLLOW_MS) return false;
    this.ahead = ahead;
    this.set(this.now() + by);
    return true;
  }
}

/** Process side: issues synchronous calls into the kernel. */
export class SyscallClient {
  readonly channel: Channel;
  /** CLOCK_REALTIME, read without the kernel. */
  readonly realtime: BoxRealtime;
  /** The channel's lease words (Channel.leases). */
  readonly leases: Int32Array;
  /**
   * Called before a call writes its request over the last answer, while someone still reads bytes of that answer
   * where they lie in the channel (runtime/wali/lease.ts keeps a file's there for as long as it can).
   */
  beforeCall: (() => void) | null = null;
  /**
   * Called before the thread waits without the kernel (enterWait), while it has something to tell the kernel
   * first: it may not call for as long as it likes from there (runtime/wali/lease.ts: the files it closed).
   */
  beforeWait: (() => void) | null = null;
  private readonly hdr: Int32Array;
  private readonly doorbell: Int32Array;
  private readonly enc: Encoder;
  private readonly dec: Decoder;

  constructor(channel: Channel, doorbell: SharedArrayBuffer) {
    this.channel = channel;
    this.leases = channel.leases;
    this.hdr = channel.hdr;
    this.doorbell = new Int32Array(doorbell, 0, 1);
    this.realtime = new BoxRealtime(doorbell, hostNow);
    this.enc = new Encoder(channel.data);
    this.dec = new Decoder(channel.data);
  }

  /** True when the kernel has flagged pending signals for this thread. */
  signalPending(): boolean {
    return Atomics.load(this.hdr, CH_SIGNAL) !== 0;
  }

  /**
   * Sleeps for up to `ms` milliseconds, waking early if a signal arrives.
   * Returns true when interrupted by a signal.
   */
  sleep(ms: number): boolean {
    if (Atomics.load(this.hdr, CH_SIGNAL) !== 0) return true;
    this.enterWait();
    Atomics.wait(this.hdr, CH_SIGNAL, 0, ms);
    this.leaveWait();
    return Atomics.load(this.hdr, CH_SIGNAL) !== 0;
  }

  /**
   * Brackets a wait performed without the kernel (futex, sleep). In between,
   * the thread must not write to or run code in the process's memory.
   */
  enterWait(): void {
    if (this.beforeWait !== null) this.beforeWait();
    this.transition(ST_IDLE, ST_WAITING);
  }

  leaveWait(): void {
    this.transition(ST_WAITING, ST_IDLE);
  }

  private transition(from: number, to: number): void {
    if (Atomics.compareExchange(this.hdr, CH_STATE, from, to) !== from) this.park();
  }

  /** The process is dead: block until the worker is terminated, or unwind when it is released. */
  private park(): never {
    for (;;) {
      const state = Atomics.load(this.hdr, CH_STATE);
      if (state === ST_RELEASED) unwind(new ThreadReleased());
      Atomics.wait(this.hdr, CH_STATE, state);
    }
  }

  call(nr: number, ...args: KValue[]): KValue {
    if (this.beforeCall !== null) this.beforeCall();
    const hdr = this.hdr;
    const enc = this.enc.reset();
    enc.value(args);
    hdr[CH_NR] = nr;
    hdr[CH_REQ_LEN] = enc.pos;
    this.transition(ST_IDLE, ST_REQUEST);
    Atomics.add(this.doorbell, 0, 1);
    Atomics.notify(this.doorbell, 0);

    // Most syscalls complete within microseconds: spin briefly before
    // paying for a futex-style sleep.
    let state = ST_REQUEST;
    for (let i = 0; i < SPIN_ITERATIONS; i++) {
      state = Atomics.load(hdr, CH_STATE);
      // Answered, or the process is gone (DEAD, RELEASED: see below).
      if (state !== ST_REQUEST) break;
    }
    while (state !== ST_RESPONSE) {
      if (state !== ST_REQUEST) this.park();
      Atomics.wait(hdr, CH_STATE, ST_REQUEST);
      state = Atomics.load(hdr, CH_STATE);
    }
    // Back to IDLE whether the reply reads or not (one from a kernel of another build may not): the thread runs on
    // either way, which only IDLE tells the kernel (kill()).
    try {
      return this.dec.reset().value();
    } finally {
      this.transition(ST_RESPONSE, ST_IDLE);
    }
  }
}

/** Sentinel returned by a kernel handler that already encoded its reply into `task.server`'s channel buffer. */
export const REPLY_READY = '\u0000reply-ready\u0000';

/** Kernel side of one channel. */
export class SyscallServer {
  readonly channel: Channel;
  private readonly hdr: Int32Array;
  private readonly enc: Encoder;
  private readonly dec: Decoder;

  constructor(channel: Channel) {
    this.channel = channel;
    this.hdr = channel.hdr;
    this.enc = new Encoder(channel.data);
    this.dec = new Decoder(channel.data);
  }

  hasRequest(): boolean {
    return Atomics.load(this.hdr, CH_STATE) === ST_REQUEST;
  }

  /** The channel's state word (ST_*), for diagnostics. */
  state(): number {
    return Atomics.load(this.hdr, CH_STATE);
  }

  /** The number of the call the thread made (readable when its arguments are not). */
  requestNr(): number {
    return this.hdr[CH_NR];
  }

  readArgs(): KValue[] {
    return this.dec.reset().value() as KValue[];
  }

  /** Reserves an 8-byte-aligned T_BYTES reply of `len` bytes in `channel.data` and returns the payload offset. */
  prepareBytesReply(len: number): number {
    return this.enc.reset().writeBytesHeader(len);
  }

  /** Byte length of the T_BYTES payload prepared by `prepareBytesReply()` (for trace logging). */
  encodedBytesLen(): number {
    return this.enc.pos - 5 - (-(this.channel.data.byteOffset + 5) & 7);
  }

  /** Publishes an already-encoded reply in `channel.data`. */
  publishEncoded(): void {
    this.hdr[CH_RES_LEN] = this.enc.pos;
    // Never revive a dead thread.
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_REQUEST, ST_RESPONSE) !== ST_REQUEST) return;
    Atomics.notify(this.hdr, CH_STATE);
  }

  respond(value: KValue): void {
    const enc = this.enc.reset();
    enc.value(value);
    this.publishEncoded();
  }

  setSignalPending(pending: boolean): void {
    const v = pending ? 1 : 0;
    if (Atomics.exchange(this.hdr, CH_SIGNAL, v) !== v && pending) {
      Atomics.notify(this.hdr, CH_SIGNAL);
    }
  }

  /**
   * Marks the thread dead. Returns false if it may have been running user
   * code at that moment (it can then still touch the process's memory until
   * its worker is gone); true if it was inside a call or a local wait.
   */
  kill(): boolean {
    return Atomics.exchange(this.hdr, CH_STATE, ST_DEAD) !== ST_IDLE;
  }

  /**
   * After kill() said true: has the thread unwind to its worker's event loop,
   * wherever it waits (for the answer to a call, or in a futex wait or a
   * sleep: those see a signal, end, and park on their way back).
   */
  release(): void {
    Atomics.store(this.hdr, CH_STATE, ST_RELEASED);
    Atomics.notify(this.hdr, CH_STATE);
    Atomics.store(this.hdr, CH_SIGNAL, 1);
    Atomics.notify(this.hdr, CH_SIGNAL);
  }
}
