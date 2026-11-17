// Kernel-call statistics (KernelOptions.stats), off by default. They answer
// where the time of a syscall goes: the kernel's handler, the round trip
// through the channel, or the queue in front of the kernel's single thread;
// and what starting a program costs (docs/compat.md).
//
// When they are on, the kernel creates one SharedArrayBuffer, hands it to
// every thread in its StartMessage, and the process side writes into it:
//
//   BigInt64 words [0, 2·CALLS)            per kernel call: count, ns of whole round trips
//   BigInt64 words [2·CALLS, +2·PHASES)    per start-up phase: count, ns
//   Float64 slots  (SLOTS of them)         per thread (tid % SLOTS): host time the call
//                                          in flight was sent, 0 when none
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
] as const;
export type ProcessPhase = (typeof PROCESS_PHASES)[number];

const PHASE_BASE = 2 * STAT_CALLS;
const WORDS = PHASE_BASE + 2 * PROCESS_PHASES.length;

/** What a StartMessage carries when statistics are on. */
export interface ThreadStats {
  sab: SharedArrayBuffer;
  /** Host time (ms, hostNow) the kernel posted the message. */
  posted: number;
}

export function createStatsBuffer(): SharedArrayBuffer {
  return new SharedArrayBuffer(WORDS * 8 + SLOTS * 8);
}

/** The shared counters, as both sides see them. */
export class StatsBuffer {
  readonly words: BigInt64Array;
  readonly slots: Float64Array;

  constructor(sab: SharedArrayBuffer) {
    this.words = new BigInt64Array(sab, 0, WORDS);
    this.slots = new Float64Array(sab, WORDS * 8, SLOTS);
  }

  add(word: number, ms: number): void {
    Atomics.add(this.words, word, 1n);
    Atomics.add(this.words, word + 1, BigInt(Math.round(ms * 1e6)));
  }

  /** When the call `tid` has in flight was sent (ms), or 0. */
  sentAt(tid: number): number {
    return this.slots[tid % SLOTS];
  }

  /** [count, ms] of the round trips of kernel call `nr`. */
  call(nr: number): [number, number] {
    return this.read(2 * nr);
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
    client.call = function (this: SyscallClient, nr: number, ...args: KValue[]): KValue {
      const t0 = hostNow();
      buf.slots[slot] = t0;
      const r = call.apply(this, [nr, ...args]);
      buf.slots[slot] = 0;
      buf.add(2 * nr, hostNow() - t0);
      return r;
    };
  }
}
