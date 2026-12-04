// The event loop: libuv's phases, over kernel calls.
//
//   timers -> pending callbacks -> poll (epoll, signals) -> check (immediates) -> close callbacks
//
// It runs while something keeps it alive: an active handle that is
// referenced, a request in flight, a referenced timer or immediate, or host
// work the runtime waits for (WebAssembly compilation). The poll phase waits
// in the kernel with wait_events, asynchronously (sys.ts): the worker's own
// event loop keeps running, and any state change made meanwhile (a timer, a
// callback, a watched descriptor) cancels the wait.
//
// Messages between threads (bindings/messaging.ts) are delivered in the poll
// phase; while it waits, the loop also waits on this thread's word in the
// program's wake table, which a thread posting to a port here notifies.
//
// JavaScript cannot run the microtask queue synchronously (V8's
// PerformMicrotaskCheckpoint has no JavaScript equivalent), so promise jobs
// run when the loop yields to the host, at the end of every phase in which
// JavaScript ran and between due timers in runTimers(); nextTick callbacks
// still run after every callback.

import { inFrame, resetFrame } from './asynccontext.ts';
import * as A from '../shared/abi.ts';
import { E } from '../shared/errno.ts';
import { K } from '../shared/kcalls.ts';
import type { Host } from './host.ts';
import type { Sys } from './sys.ts';

/** Something a watched descriptor reports to. */
export type ReadyCallback = (revents: number) => void;

/** Placeholder handler for signals the runtime catches (any value but SIG_DFL and SIG_IGN). */
const CAUGHT = 1;
const MAX_EVENTS = 256;
/** How often a worker thread with children looks whether one ended (it cannot catch SIGCHLD). */
const CHILD_POLL_MS = 20;

interface Watch {
  events: number;
  cb: ReadyCallback;
}

/** The ports of this thread (bindings/messaging.ts). */
export interface MessageSource {
  /** Whether there is something to deliver. */
  pending(): boolean;
  deliver(): void;
  /** The thread ends: the other ends of its channels learn it. */
  shutdown(): void;
}

export interface LoopHooks {
  /** Runs a callback into JavaScript and reports what it throws (Node's MakeCallback). */
  call(fn: () => void): void;
  /** Runs process.nextTick callbacks and pending rejection reports. */
  ticks(): void;
  /** True when ticks() has something to do. */
  ticksPending(): boolean;
  /** Before the loop would stop: emits 'beforeExit'. */
  beforeExit(): void;
}

/** An enabled monitorEventLoopDelay() handle sampled by the loop (bindings/histogram.ts). */
export interface EldMonitor {
  readonly resolution: number;
  readonly samplePerIteration: boolean;
  lastMs: number;
  record(ns: number): void;
}

export class Loop {
  private readonly sys: Sys;
  private readonly host: Host;
  private readonly epfd: number;
  private readonly start: number;
  hooks!: LoopHooks;

  /** Loop time (uv_now): milliseconds, updated once per iteration. */
  now = 0;
  /** Cumulative time spent waiting in poll() (milliseconds, for performance.nodeTiming.idleTime / ELU). */
  idleTimeMs = 0;
  /** Event loop metrics (uv_metrics_info). */
  loopCount = 0;
  events = 0;
  eventsWaiting = 0;
  onLoopStart: (() => void) | null = null;
  onLoopExit: (() => void) | null = null;
  readonly eldMonitors = new Set<EldMonitor>();
  /** Referenced active handles and requests. */
  private refs = 0;
  private readonly handleWraps = new Set<{ resourceName: string; hasRef(): boolean; [key: string | symbol]: unknown }>();
  private readonly activeRequests = new Map<object, string>();
  private readonly watches = new Map<number, Watch>();
  private readonly pending: (() => void)[] = [];
  private readonly closing: (() => void)[] = [];
  /** Bindings' work for the check phase, before JavaScript's immediates (Environment::SetImmediate). */
  private readonly immediates: (() => void)[] = [];
  /** Work libuv's thread pool would do, done: reported in the poll phase, as uv_async is. */
  private readonly poolDone: (() => void)[] = [];
  private readonly signals = new Map<number, Set<(signo: number) => void>>();
  /** A signal callback as it runs: in the frame of its registration. */
  private readonly signalFrames = new WeakMap<(signo: number) => void, (signo: number) => void>();
  private readonly takenSignals: number[] = [];
  /**
   * Set in a worker thread while it has children: called each round, which waits
   * CHILD_POLL_MS at most. Signals go to the main thread, which may be blocked
   * (in Atomics.wait, waiting for this very thread), so SIGCHLD cannot tell.
   */
  childPoll: (() => void) | null = null;
  private waiting = false;
  /** Counts waits, so that a notification of the wake word only cancels the wait it was for. */
  private waits = 0;

  messages: MessageSource | null = null;
  /** This thread's word in the program's wake table (bindings/messaging.ts). */
  wakeWord: { words: Int32Array; slot: number } | null = null;

  // Node's timers (one libuv timer) and immediates (a check handle).
  private timerDue: number | null = null;
  /** Whether a referenced timer is pending (unreferenced at start, as Node's timer handle). */
  private timerRef = false;
  private immediateRef = false;
  private static readonly YIELD_MICROTASKS = Symbol('yieldMicrotasks');
  private yieldMicrotasks = false;
  processTimers: ((now: number) => number) | null = null;
  processImmediate: (() => void) | null = null;
  /** Node's immediateInfo (timers binding): [kCount, kRefCount, kHasOutstanding]. */
  readonly immediateInfo = new Uint32Array(3);
  /** Node's timeoutInfo (timers binding): [refCount] of active referenced Timeout objects. */
  readonly timeoutInfo = new Int32Array(1);

  constructor(sys: Sys, host: Host) {
    this.sys = sys;
    this.host = host;
    this.start = host.now();
    this.epfd = sys.n(K.epoll_create, A.EPOLL_CLOEXEC);
    if (this.epfd < 0) throw new Error(`epoll_create: ${this.epfd}`);
    // Writes to a closed pipe/socket fail with EPIPE and writes past RLIMIT_FSIZE with EFBIG (node.cc ignores SIGPIPE and SIGXFSZ).
    sys.call(K.sigaction, A.SIG.PIPE, { handler: A.SIG_IGN, flags: 0, mask: 0n, restorer: 0 });
    sys.call(K.sigaction, A.SIG.XFSZ, { handler: A.SIG_IGN, flags: 0, mask: 0n, restorer: 0 });
    this.updateTime();
  }

  updateTime(): void {
    this.now = Math.floor(this.host.now() - this.start);
  }

  /** Something the poll phase would not notice changed while it waits. */
  wake(): void {
    if (this.waiting) this.sys.cancelWait();
  }

  // --- references ---------------------------------------------------------------------

  ref(): void {
    this.refs++;
  }

  unref(): void {
    this.refs--;
  }

  trackHandle(handle: { resourceName: string; hasRef(): boolean; [key: string | symbol]: unknown }): void {
    this.handleWraps.add(handle);
  }

  untrackHandle(handle: { resourceName: string; hasRef(): boolean; [key: string | symbol]: unknown }): void {
    this.handleWraps.delete(handle);
  }

  addRequest(req: object, resourceName: string): void {
    this.activeRequests.set(req, resourceName);
  }

  removeRequest(req: object): void {
    this.activeRequests.delete(req);
  }

  handles(ownerSymbol: symbol): object[] {
    const out: object[] = [];
    this.handleWraps.forEach((h) => {
      if (h.hasRef()) out.push((h[ownerSymbol] as object | undefined) ?? h);
    });
    return out;
  }

  requests(): object[] {
    const out: object[] = [];
    this.activeRequests.forEach((_name, req) => out.push(req));
    return out;
  }

  activeResources(): string[] {
    const out: string[] = [];
    this.handleWraps.forEach((h) => {
      if (h.hasRef()) out.push(h.resourceName);
    });
    this.activeRequests.forEach((name) => out.push(name));
    for (let i = 0; i < this.timeoutInfo[0]; i++) out.push('Timeout');
    for (let i = 0; i < this.immediateInfo[1]; i++) out.push('Immediate');
    return out;
  }

  /** Keeps the loop alive until `promise` settles (host work, such as WebAssembly compilation). */
  hold<T>(promise: Promise<T>): Promise<T> {
    this.ref();
    const done = (): void => {
      this.unref();
      this.wake();
    };
    promise.then(done, done);
    return promise;
  }

  private alive(): boolean {
    return (
      this.refs > 0 ||
      (this.timerDue !== null && this.timerRef) ||
      (this.immediateRef && this.immediateInfo[0] > 0) ||
      this.pending.length > 0 ||
      this.immediates.length > 0 ||
      this.poolDone.length > 0 ||
      this.closing.length > 0 ||
      this.takenSignals.length > 0
    );
  }

  // --- timers and immediates ----------------------------------------------------------

  scheduleTimer(ms: number): void {
    this.timerDue = this.now + Math.max(1, ms);
    this.wake();
  }

  toggleTimerRef(on: boolean): void {
    this.timerRef = on;
  }

  toggleImmediateRef(on: boolean): void {
    this.immediateRef = on;
    if (on) this.wake();
  }

  /** Called by task_queue.runMicrotasks(): yields to drain host microtasks between due timers. */
  onRunMicrotasks(): void {
    if (this.yieldMicrotasks) throw Loop.YIELD_MICROTASKS;
  }

  withoutMicrotaskYield(fn: () => void): void {
    const prev = this.yieldMicrotasks;
    this.yieldMicrotasks = false;
    try {
      fn();
    } finally {
      this.yieldMicrotasks = prev;
    }
  }

  private async runTimers(): Promise<void> {
    if (this.timerDue === null || this.timerDue > this.now || !this.processTimers) return;
    this.timerDue = null;
    // As Environment::RunTimers: when a callback throws (reported to 'uncaughtException'), the other due timers still run.
    // Apply the next expiry immediately after processTimers returns (before hooks.call runs nextTicks), so timers scheduled
    // from a nextTick callback (e.g. stream.resume() -> 'data' -> setTimeout) are not overwritten by the stale return value.
    // When multiple timers are due at the same `now`, unwind at runMicrotasks() between them so promise jobs and
    // queueMicrotask callbacks (e.g. Next.js Cache Components staged prerendering) drain before the next timer runs.
    const now = this.now;
    let done = false;
    while (!done) {
      let yielded = false;
      this.invoke(() => {
        this.yieldMicrotasks = true;
        try {
          const next = this.processTimers!(now);
          done = true;
          // 0: no timers left; otherwise the next expiry, negative when no timer left is referenced.
          if (next === 0) {
            this.timerDue = null;
            this.timerRef = false;
          } else {
            this.timerDue = Math.abs(next);
            this.timerRef = next > 0;
          }
        } catch (err) {
          if (err === Loop.YIELD_MICROTASKS) yielded = true;
          else throw err;
        } finally {
          this.yieldMicrotasks = false;
        }
      });
      if (yielded) await this.drain();
    }
  }

  // --- callbacks ------------------------------------------------------------------------

  // Each callback runs in the async context frame of its registration (asynccontext.ts), as an AsyncWrap's
  // callbacks run in the frame it was made in.

  /** Runs `cb` in the next pending phase; the loop stays alive until then. */
  defer(cb: () => void): void {
    this.pending.push(inFrame(cb));
    this.wake();
  }

  /** Runs `cb` in the next poll phase: what libuv's thread pool completes (getaddrinfo) arrives there. */
  afterPool(cb: () => void): void {
    this.poolDone.push(inFrame(cb));
    this.wake();
  }

  /** Runs `cb` in the next check phase, before JavaScript's immediates; the loop stays alive until then. */
  setImmediate(cb: () => void): void {
    this.immediates.push(inFrame(cb));
    this.wake();
  }

  /** Runs `cb` in the close phase (a handle's close callback). */
  closed(cb: () => void): void {
    this.closing.push(inFrame(cb));
    this.wake();
  }

  // --- descriptors -------------------------------------------------------------------------

  /** Whether `fd` is currently watched on this loop (libuv's uv__fd_exists). */
  hasWatch(fd: number): boolean {
    return this.watches.has(fd);
  }

  /** Calls `cb` while `fd` is ready for `events` (level-triggered); events 0 stops watching. */
  watch(fd: number, events: number, cb: ReadyCallback): void {
    cb = inFrame(cb);
    const old = this.watches.get(fd);
    if (events === 0) {
      if (old) {
        this.watches.delete(fd);
        this.sys.call(K.epoll_ctl, this.epfd, A.EPOLL_CTL_DEL, fd, 0, 0n);
      }
      return;
    }
    if (old && old.events === events) {
      old.cb = cb;
      return;
    }
    const op = old ? A.EPOLL_CTL_MOD : A.EPOLL_CTL_ADD;
    const r = this.sys.n(K.epoll_ctl, this.epfd, op, fd, events, BigInt(fd));
    if (r < 0) throw new Error(`epoll_ctl(${fd}): ${r}`);
    this.watches.set(fd, { events, cb });
    this.wake();
  }

  // --- signals -------------------------------------------------------------------------------

  /** Catches `signo` while at least one callback wants it. */
  watchSignal(signo: number, cb: (signo: number) => void): number {
    let set = this.signals.get(signo);
    if (!set) {
      const r = this.sys.call(K.sigaction, signo, { handler: CAUGHT, flags: A.SA_RESTART, mask: 0n, restorer: 0 });
      if (typeof r === 'number' && r < 0) return r;
      set = new Set();
      this.signals.set(signo, set);
    }
    set.add(cb);
    this.signalFrames.set(cb, inFrame(cb));
    return 0;
  }

  unwatchSignal(signo: number, cb: (signo: number) => void): void {
    const set = this.signals.get(signo);
    if (!set || !set.delete(cb) || set.size > 0) return;
    this.signals.delete(signo);
    const handler = signo === A.SIG.PIPE || signo === A.SIG.XFSZ ? A.SIG_IGN : A.SIG_DFL;
    this.sys.call(K.sigaction, signo, { handler, flags: 0, mask: 0n, restorer: 0 });
  }

  /**
   * Takes the signals pending for this thread. The kernel has carried out
   * default actions already; the caught ones are dispatched by the loop.
   */
  takeSignals(): void {
    for (;;) {
      const r = this.sys.call(K.sig_take);
      if (r === null || typeof r !== 'object') break;
      const s = r as { signo: number; oldMask: bigint };
      this.sys.call(K.sig_done, s.oldMask);
      this.takenSignals.push(s.signo);
    }
  }

  private dispatchSignals(): void {
    if (this.sys.signalPending()) this.takeSignals();
    while (this.takenSignals.length > 0) {
      const signo = this.takenSignals.shift()!;
      const listeners = this.signals.get(signo);
      if (!listeners || listeners.size === 0) continue;
      const copy: ((s: number) => void)[] = [];
      listeners.forEach((cb) => copy.push(cb));
      for (let i = 0; i < copy.length; i++) {
        const cb = copy[i];
        this.invoke(() => (this.signalFrames.get(cb) ?? cb)(signo));
      }
    }
  }

  // --- running ----------------------------------------------------------------------------------

  /** Whether JavaScript ran since the last drain (it may have queued promise jobs). */
  private ran = false;

  private invoke(fn: () => void): void {
    this.ran = true;
    // None of the frame that promise jobs since the last callback left behind.
    resetFrame();
    this.hooks.call(fn);
  }

  /** Lets promise jobs run and runs nextTick callbacks until neither has anything left. */
  private async drain(): Promise<void> {
    while (this.ran || this.hooks.ticksPending()) {
      this.ran = false;
      if (this.hooks.ticksPending()) this.invoke(this.hooks.ticks);
      await this.host.macrotask();
    }
  }

  private pollTimeout(): number {
    if (!this.alive()) return 0;
    if (this.pending.length > 0 || this.immediates.length > 0 || this.poolDone.length > 0 || this.closing.length > 0) return 0;
    if (this.takenSignals.length > 0) return 0;
    if (this.immediateRef && this.immediateInfo[0] > 0) return 0;
    if (this.sys.signalPending()) return 0;
    if (this.messages?.pending()) return 0;
    if (this.timerDue === null) return this.childPoll ? CHILD_POLL_MS : -1;
    this.updateTime();
    const due = Math.max(0, this.timerDue - this.now);
    return this.childPoll ? Math.min(due, CHILD_POLL_MS) : due;
  }

  private async poll(): Promise<void> {
    let timeout = this.pollTimeout();
    const wake = this.wakeWord;
    let notified: { async: true; value: Promise<unknown> } | null = null;
    if (timeout !== 0 && wake) {
      // A post from now on notifies the word; one made before, pending() sees. One in between
      // leaves the word set, so that the wait on it does not even start.
      Atomics.store(wake.words, wake.slot, 0);
      const w = this.messages?.pending() ? null : this.sys.waitAsync(wake.words, wake.slot, 0);
      if (w?.async) notified = w;
      else timeout = 0;
    }
    let r;
    if (timeout === 0) {
      // Nothing to wait for: a synchronous look costs no trip through the host's task queue.
      r = this.sys.call(K.epoll_wait, this.epfd, MAX_EVENTS, 0, null);
    } else {
      this.waiting = true;
      const wait = ++this.waits;
      void notified?.value.then(() => wait === this.waits && this.wake());
      const t0 = this.host.now();
      r = await this.sys.waitEvents(this.epfd, MAX_EVENTS, timeout);
      this.idleTimeMs += Math.max(0, this.host.now() - t0);
      this.waiting = false;
      this.waits++;
      // Releases the wait on the word if nothing notified it.
      if (notified) Atomics.notify(wake!.words, wake!.slot);
    }
    this.updateTime();
    let ready = Array.isArray(r) ? (r as { events: number; data: bigint }[]) : [];
    if (r === -E.INTR) {
      const polled = this.sys.call(K.epoll_wait, this.epfd, MAX_EVENTS, 0, null);
      if (Array.isArray(polled)) ready = polled as { events: number; data: bigint }[];
    }
    this.events += ready.length;
    for (let i = 0; i < ready.length; i++) {
      const ev = ready[i];
      const w = this.watches.get(Number(ev.data));
      if (w) this.invoke(() => w.cb(ev.events));
    }
    if (ready.length > 0 && (this.sys.signalPending() || this.takenSignals.length > 0)) {
      const more = this.sys.call(K.epoll_wait, this.epfd, MAX_EVENTS, 0, null);
      if (Array.isArray(more) && more.length > 0) {
        const extra = more as { events: number; data: bigint }[];
        this.events += extra.length;
        for (let i = 0; i < extra.length; i++) {
          const ev = extra[i];
          const w = this.watches.get(Number(ev.data));
          if (w) this.invoke(() => w.cb(ev.events));
        }
      }
    }
    if (r === -E.INTR || this.sys.signalPending() || this.takenSignals.length > 0) this.dispatchSignals();
    this.runAll(this.poolDone);
    const messages = this.messages;
    if (messages?.pending()) this.invoke(() => messages.deliver());
    const children = this.childPoll;
    if (children) this.invoke(children);
  }

  /** Runs the callbacks queued so far (those they queue wait for the next turn, as in libuv); no array iterator. */
  private runAll(queue: (() => void)[]): void {
    const cbs = queue.splice(0);
    for (let i = 0; i < cbs.length; i++) this.invoke(cbs[i]);
  }

  private sampleEld(turnStartMs: number): void {
    if (this.eldMonitors.size === 0) return;
    const nowMs = this.host.now();
    this.eldMonitors.forEach((m) => {
      if (m.samplePerIteration) {
        m.record(Math.max(1, Math.round((nowMs - turnStartMs) * 1e6)));
        m.lastMs = nowMs;
      } else if (nowMs - m.lastMs >= m.resolution) {
        const delayMs = Math.max(0, nowMs - m.lastMs - m.resolution);
        m.record(Math.max(1, Math.round(delayMs * 1e6)));
        m.lastMs = nowMs;
      }
    });
  }

  /** The thread ends: its descriptors (those watched, its epoll's) go with it, as a worker's handles do in Node. */
  close(): void {
    this.watches.forEach((_w, fd) => {
      if (fd > 2) this.sys.call(K.close, fd);
    });
    this.sys.call(K.close, this.epfd);
  }

  /** Runs until nothing keeps the loop alive. */
  async run(): Promise<void> {
    this.onLoopStart?.();
    this.ran = true;
    await this.drain();
    try {
      for (;;) {
        if (!this.alive()) {
          this.invoke(() => this.hooks.beforeExit());
          await this.drain();
          if (!this.alive()) return;
        }
        const turnStartMs = this.host.now();
        this.loopCount++;
        this.updateTime();
        if (this.timerDue !== null && this.timerDue <= this.now && this.processTimers) await this.runTimers();
        await this.drain();
        this.runAll(this.pending);
        await this.drain();
        await this.poll();
        await this.drain();
        // As RunAndClearNativeImmediates: those queued meanwhile run now too.
        while (this.immediates.length > 0) {
          this.invoke(this.immediates.shift()!);
          if (this.immediates.length === 0) await this.drain();
        }
        if (this.immediateInfo[0] > 0 && this.processImmediate) {
          // As CheckImmediate: after an immediate throws (reported), the rest of the queue still runs now.
          do this.invoke(this.processImmediate);
          while (this.immediateInfo[2] !== 0);
        }
        await this.drain();
        this.runAll(this.closing);
        await this.drain();
        this.sampleEld(turnStartMs);
      }
    } finally {
      this.onLoopExit?.();
    }
  }
}
