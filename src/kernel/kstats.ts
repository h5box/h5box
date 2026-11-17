// Kernel side of the kernel-call statistics (shared/kstats.ts): per call,
// how often, how long its handler ran, how long until it answered, how long
// it waited for the kernel's thread, and which errors it returned; per kind
// of start, how long until the new image made its first call.

import { errnoName } from '../shared/errno.ts';
import { hostNow } from '../shared/channel.ts';
import { kcallName } from '../shared/kcalls.ts';
import { PROCESS_PHASES, STAT_CALLS, StatsBuffer, createStatsBuffer, type ThreadStats } from '../shared/kstats.ts';

interface Thread {
  readonly tid: number;
}

/** Upper bounds (µs) of the buckets of the queue-time histogram; the last bucket is everything above. */
const QUEUE_BUCKETS_US = [2, 5, 10, 20, 50, 100, 200, 500, 1000, 5000];

class CallCounters {
  n = 0;
  /** Handler time up to its return (ms). */
  sync = 0;
  /** From dispatch to the answer (ms): the handler plus whatever it waited for. */
  wall = 0;
  /** Calls not answered by the time the handler returned (it returned a promise). */
  async = 0;
  /** Calls whose send time the process stamped, and the ms they waited before dispatch. */
  queued = 0;
  queue = 0;
  errors = new Map<number, number>();
}

export interface CallStat {
  /** Count. */
  n: number;
  /** Process side: whole round trips (ms); absent for threads that do not time their calls (JavaScript executables). */
  rt?: number;
  rtN?: number;
  /** Kernel side, ms: handler up to its return; dispatch to answer; queue before dispatch (over `queuedN` calls). */
  sync: number;
  wall: number;
  async: number;
  queue: number;
  queuedN: number;
  errors: Record<string, number>;
}

export interface StatsSnapshot {
  calls: Record<string, CallStat>;
  /** Start-up phases: count and total ms. */
  phases: Record<string, { n: number; ms: number }>;
  /** Queue time histogram: bucket upper bound in µs (Infinity last) → calls. */
  queueHist: [number, number][];
}

export class KernelStats {
  private readonly sab = createStatsBuffer();
  private readonly buf = new StatsBuffer(this.sab);
  private calls = new Map<number, CallCounters>();
  private phases = new Map<string, { n: number; ms: number }>();
  private queueHist = new Array<number>(QUEUE_BUCKETS_US.length + 1).fill(0);
  /** Calls in progress: when dispatched. */
  private readonly inFlight = new Map<Thread, number>();
  /** Threads given a new image: how, and when the message was posted. */
  private readonly starting = new Map<Thread, { type: string; posted: number }>();

  /** The StartMessage part for `thread`, starting as `type`. */
  thread(thread: Thread, type: string): ThreadStats {
    const posted = hostNow();
    this.starting.set(thread, { type, posted });
    return { sab: this.sab, posted };
  }

  private counters(nr: number): CallCounters {
    let c = this.calls.get(nr);
    if (!c) this.calls.set(nr, (c = new CallCounters()));
    return c;
  }

  phase(name: string, ms: number): void {
    const p = this.phases.get(name);
    if (p) {
      p.n++;
      p.ms += ms;
    } else this.phases.set(name, { n: 1, ms });
  }

  /** Runs `dispatch` for `thread`'s request: kernel call `nr`. */
  dispatch(thread: Thread, nr: number, dispatch: () => void): void {
    const t0 = hostNow();
    const c = this.counters(nr);
    c.n++;
    const sent = this.buf.sentAt(thread.tid);
    if (sent > 0 && sent <= t0) {
      const q = t0 - sent;
      c.queued++;
      c.queue += q;
      let b = 0;
      while (b < QUEUE_BUCKETS_US.length && q * 1000 > QUEUE_BUCKETS_US[b]) b++;
      this.queueHist[b]++;
    }
    const start = this.starting.get(thread);
    if (start) {
      this.starting.delete(thread);
      this.phase(`${start.type}.first`, t0 - start.posted);
    }
    this.inFlight.set(thread, t0);
    dispatch();
    c.sync += hostNow() - t0;
    if (this.inFlight.get(thread) === t0) c.async++;
  }

  /** The handler of `thread`'s call `nr` has its answer. */
  complete(thread: Thread, nr: number, value: unknown): void {
    const t0 = this.inFlight.get(thread);
    if (t0 === undefined) return;
    this.inFlight.delete(thread);
    const c = this.counters(nr);
    c.wall += hostNow() - t0;
    if (typeof value === 'number' && value < 0) c.errors.set(-value, (c.errors.get(-value) ?? 0) + 1);
  }

  snapshot(): StatsSnapshot {
    const calls: Record<string, CallStat> = {};
    for (let nr = 0; nr < STAT_CALLS; nr++) {
      const c = this.calls.get(nr);
      const [rtN, rt] = this.buf.call(nr);
      if (!c && rtN === 0) continue;
      const k = c ?? new CallCounters();
      const errors: Record<string, number> = {};
      for (const [errno, count] of k.errors) errors[errnoName(errno)] = count;
      calls[kcallName(nr)] = {
        n: k.n,
        ...(rtN > 0 ? { rt, rtN } : {}),
        sync: k.sync,
        wall: k.wall,
        async: k.async,
        queue: k.queue,
        queuedN: k.queued,
        errors,
      };
    }
    const phases: StatsSnapshot['phases'] = {};
    for (const [name, p] of this.phases) phases[name] = { ...p };
    PROCESS_PHASES.forEach((name, i) => {
      const [n, ms] = this.buf.phase(i);
      if (n > 0) phases[name] = { n, ms };
    });
    const queueHist: [number, number][] = this.queueHist.map((n, i) => [QUEUE_BUCKETS_US[i] ?? Infinity, n]);
    return { calls, phases, queueHist };
  }

  /** Zeroes every counter; calls in flight now are left out (their dispatch was before). */
  reset(): void {
    this.inFlight.clear();
    this.calls = new Map();
    this.phases = new Map();
    this.queueHist.fill(0);
    this.buf.reset();
  }
}
