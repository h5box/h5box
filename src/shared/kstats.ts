// Kernel-call statistics (KernelOptions.stats), off by default. They answer
// where the time of a syscall goes: the queue in front of the kernel's single
// thread (sent → dispatched), the kernel's handler (dispatched → answered),
// or picking the answer up (answered → back in the caller: waking up and
// decoding); and what starting a program costs (docs/compat.md).
//
// When they are on, the kernel creates one SharedArrayBuffer, hands it to
// every thread in its StartMessage, and both sides write into it:
//
//   BigInt64 words [0, 3·CALLS)            per kernel call: count, ns of whole round trips,
//                                          ns from the kernel's answer to the caller's return
//   BigInt64 words [3·CALLS, +2·PHASES)    per start-up phase: count, ns
//   BigInt64 words, then (WAKE_BUCKETS)    histogram of answer → return, as the kernel's of queue times
//   Float64 slots  (2·SLOTS of them)       per thread (tid % SLOTS): host time the call in flight
//                                          was sent (0 when none), and when the kernel answered it
//
// When they are off nothing here runs: the process side times its calls only
// if its StartMessage carries `stats`, by replacing SyscallClient.call on that
// one instance, and the kernel wraps its dispatch the same way.

import { hostNow, type SyscallClient } from './channel.ts';
import type { KValue } from './codec.ts';

/** Kernel call numbers are below this. */
export const STAT_CALLS = 256;
/** Thread slots for the send time; two live threads whose tids differ by a multiple of this would share one. */
const SLOTS = 4096;

/** Upper bounds (µs) of the buckets of the queue and wake-up histograms; a last bucket holds the rest. */
export const TIME_BUCKETS_US = [2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000];

/** Start-up phases timed by the process side. */
export const PROCESS_PHASES = [
  // From the kernel posting the start message to a worker beginning to load it.
  'start.wait',
  'exec.wait',
  'fork.wait',
  'thread.wait',
  // new WebAssembly.Instance.
  'start.instantiate',
  'exec.instantiate',
  'fork.instantiate',
  'thread.instantiate',
  // fork(), parent: unwinding the stack before the call, rewinding it after.
  'fork.unwind',
  'fork.rewind',
  // fork(), child: waiting for the parent's memory, then rewinding into it.
  'fork.copy',
  'fork.resume',
  // --- dynamic loading (begin) ---
  // dlopen() that loaded something (runtime/dl.ts); a library compiled in a worker; one instantiated by a
  // thread that catches up, starts or is a forked child.
  'dl.open',
  'dl.compile',
  'dl.replay',
  // --- dynamic loading (end) ---
] as const;
export type ProcessPhase = (typeof PROCESS_PHASES)[number];

const PHASE_BASE = 3 * STAT_CALLS;
const WAKE_HIST = PHASE_BASE + 2 * PROCESS_PHASES.length;
const WORDS = WAKE_HIST + TIME_BUCKETS_US.length + 1;

/** The bucket of TIME_BUCKETS_US that `ms` falls in (the first for a negative time: clocks that differ). */
export function timeBucket(ms: number): number {
  let b = 0;
  while (b < TIME_BUCKETS_US.length && ms * 1000 > TIME_BUCKETS_US[b]) b++;
  return b;
}

/** What a StartMessage carries when statistics are on. */
export interface ThreadStats {
  sab: SharedArrayBuffer;
  /** Host time (ms, hostNow) the kernel posted the message. */
  posted: number;
}

export function createStatsBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(WORDS * 8 + 2 * SLOTS * 8);
}

/** The shared counters, as both sides see them. */
export class StatsBuffer {
  readonly words: BigInt64Array;
  readonly slots: Float64Array;

  constructor(sab: SharedArrayBuffer) {
    this.words = new BigInt64Array(sab, 0, WORDS);
    this.slots = new Float64Array(sab, WORDS * 8, 2 * SLOTS);
  }

  add(word: number, ms: number): void {
    Atomics.add(this.words, word, 1n);
    Atomics.add(this.words, word + 1, BigInt(Math.round(ms * 1e6)));
  }

  /** When the call `tid` has in flight was sent (ms), or 0. */
  sentAt(tid: number): number {
    return this.slots[2 * (tid % SLOTS)];
  }

  /** The kernel: it is answering `tid`'s call now. */
  answered(tid: number): void {
    this.slots[2 * (tid % SLOTS) + 1] = hostNow();
  }

  /** [count, ms of round trips, ms from the answer to the return] of kernel call `nr`. */
  call(nr: number): [number, number, number] {
    const [n, rt] = this.read(3 * nr);
    return [n, rt, Number(Atomics.load(this.words, 3 * nr + 2)) / 1e6];
  }

  /** Calls per bucket of answer → return times (TIME_BUCKETS_US). */
  wakeHist(): number[] {
    return Array.from({ length: TIME_BUCKETS_US.length + 1 }, (_, i) => Number(Atomics.load(this.words, WAKE_HIST + i)));
  }

  phase(i: number): [number, number] {
    return this.read(PHASE_BASE + 2 * i);
  }

  private read(word: number): [number, number] {
    return [Number(Atomics.load(this.words, word)), Number(Atomics.load(this.words, word + 1)) / 1e6];
  }

  reset(): void {
    for (let i = 0; i < WORDS; i++) Atomics.store(this.words, i, 0n);
  }
}

/** Process side: the statistics of one thread. */
export class ProcessStats {
  private readonly buf: StatsBuffer;
  private readonly slot: number;

  constructor(sab: SharedArrayBuffer, tid: number) {
    this.buf = new StatsBuffer(sab);
    this.slot = tid % SLOTS;
  }

  phase(name: ProcessPhase, ms: number): void {
    this.buf.add(PHASE_BASE + 2 * PROCESS_PHASES.indexOf(name), ms);
  }

  /** Times every call `client` makes from now on, and stamps when each was sent. */
  timeCalls(client: SyscallClient): void {
    const call = client.call;
    const { buf, slot } = this;
    const words = buf.words;
    client.call = function (this: SyscallClient, nr: number, ...args: KValue[]): KValue {
      const t0 = hostNow();
      buf.slots[2 * slot] = t0;
      buf.slots[2 * slot + 1] = 0;
      const r = call.apply(this, [nr, ...args]);
      const t1 = hostNow();
      buf.slots[2 * slot] = 0;
      buf.add(3 * nr, t1 - t0);
      // Signed: the kernel's clock and this worker's may differ by a few µs (a browser's by up to
      // 5 µs), so that queue + kernel + way back still add up to the round trip.
      const answered = buf.slots[2 * slot + 1];
      if (answered > 0) {
        Atomics.add(words, 3 * nr + 2, BigInt(Math.round((t1 - answered) * 1e6)));
        Atomics.add(words, WAKE_HIST + timeBucket(t1 - answered), 1n);
      }
      return r;
    };
  }
}
