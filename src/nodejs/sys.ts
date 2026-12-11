// Kernel calls of the Node.js runtime. A JavaScript process has no linear
// memory: arguments and results (bytes included) travel as values through the
// thread's syscall channel (shared/channel.ts), as for every ABI.
//
// Calls are synchronous (Atomics.wait), as in a WebAssembly process, except
// the event loop's wait for events (wait_events), which is asynchronous
// (Atomics.waitAsync) so that the worker keeps serving what the host resolves
// meanwhile. When code that runs then makes a synchronous call, the wait is
// cancelled first; its result is kept for the event loop.

import {
  BoxRealtime,
  CH_CANCEL,
  CH_NR,
  CH_REQ_LEN,
  CH_SIGNAL,
  CH_STATE,
  Channel,
  ST_DEAD,
  ST_IDLE,
  ST_REQUEST,
  ST_RESPONSE,
} from '../shared/channel.ts';
import { Decoder, Encoder, type KValue } from '../shared/codec.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import type { WaitAsync } from '../shared/wait-async.ts';

const SPIN = 2000;

interface PendingWait {
  done: boolean;
  result: KValue;
}

export class Sys {
  private readonly hdr: Int32Array;
  private readonly doorbell: Int32Array;
  private readonly enc: Encoder;
  private readonly dec: Decoder;
  private pending: PendingWait | null = null;

  /** Atomics.waitAsync as the host gives it to programs (ScriptContext): not every browser's own works. */
  readonly waitAsync: WaitAsync;
  /** CLOCK_REALTIME, read without the kernel. */
  readonly realtime: BoxRealtime;

  /** `hostNow`: the host's clock in ms (the global performance is gone by now: host.ts). */
  constructor(channel: SharedArrayBuffer, doorbell: SharedArrayBuffer, waitAsync: WaitAsync, hostNow: () => number) {
    this.waitAsync = waitAsync;
    const ch = new Channel(channel);
    this.hdr = ch.hdr;
    this.doorbell = new Int32Array(doorbell, 0, 1);
    this.realtime = new BoxRealtime(doorbell, hostNow);
    this.enc = new Encoder(ch.data);
    this.dec = new Decoder(ch.data);
  }

  signalPending(): boolean {
    return Atomics.load(this.hdr, CH_SIGNAL) !== 0;
  }

  /** The process is dead: the kernel terminates this worker shortly. */
  private park(): never {
    for (;;) Atomics.wait(this.hdr, CH_STATE, Atomics.load(this.hdr, CH_STATE));
  }

  private send(nr: number, args: KValue[]): void {
    const hdr = this.hdr;
    this.enc.reset().value(args);
    hdr[CH_NR] = nr;
    hdr[CH_REQ_LEN] = this.enc.pos;
    if (Atomics.compareExchange(hdr, CH_STATE, ST_IDLE, ST_REQUEST) !== ST_IDLE) this.park();
    Atomics.add(this.doorbell, 0, 1);
    Atomics.notify(this.doorbell, 0);
  }

  /** Waits (blocking the worker) for the response to the call in progress and decodes it. */
  private receive(): KValue {
    const hdr = this.hdr;
    let state = ST_REQUEST;
    for (let i = 0; i < SPIN && state === ST_REQUEST; i++) state = Atomics.load(hdr, CH_STATE);
    while (state === ST_REQUEST) {
      Atomics.wait(hdr, CH_STATE, ST_REQUEST);
      state = Atomics.load(hdr, CH_STATE);
    }
    return this.finish(state);
  }

  private finish(state: number): KValue {
    if (state !== ST_RESPONSE) this.park();
    // Back to IDLE whether the reply reads or not, as SyscallClient.call (shared/channel.ts).
    try {
      return copy(this.dec.reset().value());
    } finally {
      if (Atomics.compareExchange(this.hdr, CH_STATE, ST_RESPONSE, ST_IDLE) !== ST_RESPONSE) this.park();
    }
  }

  /**
   * Called when a synchronous call was interrupted by a signal: takes the
   * pending signals for the event loop, which runs their JavaScript handlers
   * later. The call is then restarted (SA_RESTART, as libuv installs them).
   */
  onInterrupt: (() => void) | null = null;

  private callArgs(nr: number, args: KValue[]): KValue {
    const p = this.pending;
    if (p && !p.done) {
      this.cancelWait();
      p.result = this.receive();
      p.done = true;
    }
    for (;;) {
      this.send(nr, args);
      const r = this.receive();
      if (r !== -E.INTR || !this.onInterrupt) return r;
      this.onInterrupt();
    }
  }

  /** A synchronous call. Results are plain values (byte arrays are copies); errors are negative errnos. */
  call(nr: number, ...args: KValue[]): KValue {
    return this.callArgs(nr, args);
  }

  /**
   * Makes the wait_events call in progress, if any, return now. The doorbell
   * rings too: without it the kernel took up to ~150 ms (Node.js and Chromium
   * alike) to see a cancel its loop had no other reason to look at.
   */
  cancelWait(): void {
    if (!this.pending || this.pending.done) return;
    Atomics.store(this.hdr, CH_CANCEL, 1);
    Atomics.notify(this.hdr, CH_CANCEL);
    Atomics.add(this.doorbell, 0, 1);
    Atomics.notify(this.doorbell, 0);
  }

  /** A call whose only successful result is a number. */
  n(nr: number, ...args: KValue[]): number {
    return this.callArgs(nr, args) as number;
  }

  /**
   * epoll_wait on `epfd` for up to `timeoutMs` (negative: no limit) without
   * blocking the worker. Resolves with the events, or a negative errno
   * (EINTR when a signal arrived). A synchronous call cancels it.
   */
  async waitEvents(epfd: number, max: number, timeoutMs: number): Promise<KValue> {
    const hdr = this.hdr;
    Atomics.store(hdr, CH_CANCEL, 0);
    const p: PendingWait = { done: false, result: 0 };
    this.pending = p;
    this.send(K.wait_events, [epfd, max, timeoutMs]);
    for (;;) {
      if (p.done) break;
      const state = Atomics.load(hdr, CH_STATE);
      if (state === ST_REQUEST) {
        const w = this.waitAsync(hdr, CH_STATE, ST_REQUEST);
        if (w.async) await w.value;
        continue;
      }
      if (state === ST_DEAD) this.park();
      // The response may already have been taken by a synchronous call that cancelled us.
      if (!p.done) {
        p.result = this.finish(state);
        p.done = true;
      }
    }
    if (this.pending === p) this.pending = null;
    return p.result;
  }
}

const objectKeys = Object.keys;

/** Byte arrays in a decoded value are views of the channel: copy them out. */
function copy(v: KValue): KValue {
  if (v instanceof Uint8Array) return v.slice();
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = copy(v[i]);
    return v;
  }
  if (v !== null && typeof v === 'object') {
    const keys = objectKeys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      v[k] = copy(v[k]);
    }
  }
  return v;
}
