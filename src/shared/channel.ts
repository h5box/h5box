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

export const ST_IDLE = 0;
export const ST_REQUEST = 1;
export const ST_RESPONSE = 2;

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

export function createDoorbell(): SharedArrayBuffer {
  return new SharedArrayBuffer(16);
}

/** Process side: issues synchronous calls into the kernel. */
export class SyscallClient {
  readonly channel: Channel;
  private readonly hdr: Int32Array;
  private readonly doorbell: Int32Array;
  private readonly enc: Encoder;
  private readonly dec: Decoder;

  constructor(channel: Channel, doorbell: SharedArrayBuffer) {
    this.channel = channel;
    this.hdr = channel.hdr;
    this.doorbell = new Int32Array(doorbell);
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
    Atomics.wait(this.hdr, CH_SIGNAL, 0, ms);
    return Atomics.load(this.hdr, CH_SIGNAL) !== 0;
  }

  call(nr: number, ...args: KValue[]): KValue {
    const hdr = this.hdr;
    const enc = this.enc.reset();
    enc.value(args);
    hdr[CH_NR] = nr;
    hdr[CH_REQ_LEN] = enc.pos;
    Atomics.store(hdr, CH_STATE, ST_REQUEST);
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
      Atomics.wait(hdr, CH_STATE, ST_REQUEST);
      state = Atomics.load(hdr, CH_STATE);
    }
    const result = this.dec.reset().value();
    Atomics.store(hdr, CH_STATE, ST_IDLE);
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

  readRequest(): { nr: number; args: KValue[] } {
    const nr = this.hdr[CH_NR];
    const args = this.dec.reset().value() as KValue[];
    return { nr, args };
  }

  respond(value: KValue): void {
    const enc = this.enc.reset();
    enc.value(value);
    this.hdr[CH_RES_LEN] = enc.pos;
    Atomics.store(this.hdr, CH_STATE, ST_RESPONSE);
    Atomics.notify(this.hdr, CH_STATE);
  }

  setSignalPending(pending: boolean): void {
    const v = pending ? 1 : 0;
    if (Atomics.exchange(this.hdr, CH_SIGNAL, v) !== v && pending) {
      Atomics.notify(this.hdr, CH_SIGNAL);
    }
  }
}
