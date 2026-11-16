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
// thread parks forever instead. The value DEAD replaced therefore tells the
// kernel whether the thread could still run user code: only IDLE means it
// might. That is what makes the memory of a dead process safe to reuse.

import { Decoder, Encoder, type KValue } from './codec.ts';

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

export const DEFAULT_CHANNEL_BYTES = 1 << 20;
/** Largest single read/write payload that is guaranteed to fit. */
export const MAX_IO_BYTES = DEFAULT_CHANNEL_BYTES - CH_HEADER_BYTES - 4096;

const SPIN_ITERATIONS = 4000;

export class Channel {
  readonly sab: SharedArrayBuffer;
  readonly hdr: Int32Array;
  readonly data: Uint8Array;

  constructor(sab: SharedArrayBuffer = new SharedArrayBuffer(DEFAULT_CHANNEL_BYTES)) {
    this.sab = sab;
    this.hdr = new Int32Array(sab, 0, CH_HEADER_BYTES / 4);
    this.data = new Uint8Array(sab, CH_HEADER_BYTES);
  }
}

/**
 * The doorbell page is shared by the kernel and every worker. Word 0 is the
 * doorbell; the Float64 at this byte offset is the box's wall-clock offset in
 * ms (clock_settime), added to the host's clock for CLOCK_REALTIME.
 */
export const DOORBELL_CLOCK_OFFSET = 8;

/**
 * The host's wall clock in ms, as the kernel and every process read it. One
 * source for all of them: Date.now() and performance.timeOrigin +
 * performance.now() differ by up to a millisecond either way in Firefox, so
 * a time the kernel sets (clock_settime) or stamps (file times) could
 * otherwise read as earlier in a process.
 */
export const hostNow = (): number => performance.timeOrigin + performance.now();

export function createDoorbell(): SharedArrayBuffer {
  return new SharedArrayBuffer(16);
}

/** Process side: issues synchronous calls into the kernel. */
export class SyscallClient {
  readonly channel: Channel;
  private readonly hdr: Int32Array;
  private readonly doorbell: Int32Array;
  private readonly clockOffset: Float64Array;
  private readonly enc: Encoder;
  private readonly dec: Decoder;

  constructor(channel: Channel, doorbell: SharedArrayBuffer) {
    this.channel = channel;
    this.hdr = channel.hdr;
    this.doorbell = new Int32Array(doorbell);
    this.clockOffset = new Float64Array(doorbell, DOORBELL_CLOCK_OFFSET, 1);
    this.enc = new Encoder(channel.data);
    this.dec = new Decoder(channel.data);
  }

  /** Milliseconds the box's wall clock is ahead of the host's (see DOORBELL_CLOCK_OFFSET). */
  realtimeOffset(): number {
    return this.clockOffset[0];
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
    this.transition(ST_IDLE, ST_WAITING);
  }

  leaveWait(): void {
    this.transition(ST_WAITING, ST_IDLE);
  }

  private transition(from: number, to: number): void {
    if (Atomics.compareExchange(this.hdr, CH_STATE, from, to) !== from) this.park();
  }

  /** The process is dead: block until the worker is terminated. */
  private park(): never {
    for (;;) Atomics.wait(this.hdr, CH_STATE, Atomics.load(this.hdr, CH_STATE));
  }

  call(nr: number, ...args: KValue[]): KValue {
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
      if (state === ST_RESPONSE) break;
    }
    while (state !== ST_RESPONSE) {
      if (state === ST_DEAD) this.park();
      Atomics.wait(hdr, CH_STATE, ST_REQUEST);
      state = Atomics.load(hdr, CH_STATE);
    }
    const result = this.dec.reset().value();
    this.transition(ST_RESPONSE, ST_IDLE);
    return result;
  }
}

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

  readRequest(): { nr: number; args: KValue[] } {
    const nr = this.hdr[CH_NR];
    const args = this.dec.reset().value() as KValue[];
    return { nr, args };
  }

  respond(value: KValue): void {
    const enc = this.enc.reset();
    enc.value(value);
    this.hdr[CH_RES_LEN] = enc.pos;
    // Never revive a dead thread.
    if (Atomics.compareExchange(this.hdr, CH_STATE, ST_REQUEST, ST_RESPONSE) !== ST_REQUEST) return;
    Atomics.notify(this.hdr, CH_STATE);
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
}
