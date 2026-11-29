// Wait queues: how kernel code blocks a thread until something happens.
//
// A blocked syscall is an unresolved promise inside the kernel while the
// calling worker sits in Atomics.wait(). Sleeps are interruptible: delivering
// a signal to the thread rejects its current sleep with EINTR.

import { E, KError } from '../shared/errno.ts';

export interface Sleeper {
  /** The sleep currently in progress for this thread, if any. */
  waiter: Waiter | null;
  /** True if a signal that would interrupt a sleep is pending. */
  hasInterruptingSignal(): boolean;
}

/** The longest delay a host timer takes; anything above it fires immediately. */
export const MAX_TIMER_MS = 0x7fffffff;

export class Waiter {
  private queues: WaitQueue[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settle: ((timedOut: boolean, err?: Error) => void) | null = null;
  readonly promise: Promise<boolean>;
  private owner: Sleeper | null;

  constructor(owner: Sleeper | null, queues: WaitQueue[], timeoutMs?: number) {
    this.owner = owner;
    this.promise = new Promise<boolean>((resolve, reject) => {
      this.settle = (timedOut, err) => (err ? reject(err) : resolve(timedOut));
    });
    for (const q of queues) {
      q.add(this);
      this.queues.push(q);
    }
    if (timeoutMs !== undefined && timeoutMs >= 0 && Number.isFinite(timeoutMs)) this.arm(timeoutMs);
    if (owner) owner.waiter = this;
  }

  /** Arms the timeout in stages, since one host timer cannot cover more than MAX_TIMER_MS. */
  private arm(remainingMs: number): void {
    const stage = Math.min(remainingMs, MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      if (remainingMs > stage) this.arm(remainingMs - stage);
      else this.finish(true);
    }, stage);
  }

  private finish(timedOut: boolean, err?: Error): void {
    const settle = this.settle;
    if (!settle) return;
    this.settle = null;
    for (const q of this.queues) q.remove(this);
    this.queues.length = 0;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.owner && this.owner.waiter === this) this.owner.waiter = null;
    settle(timedOut, err);
  }

  wake(): void {
    this.finish(false);
  }

  interrupt(err: Error = new KError(E.INTR)): void {
    this.finish(false, err);
  }
}

/**
 * Anything a wait queue can wake: a sleeping thread's Waiter, or a callback
 * that stays registered across wake-ups (an epoll entry watching a file).
 */
export interface Wakeable {
  wake(): void;
}

export class WaitQueue {
  private waiters = new Set<Wakeable>();

  add(w: Wakeable): void {
    this.waiters.add(w);
  }

  remove(w: Wakeable): void {
    this.waiters.delete(w);
  }

  get size(): number {
    return this.waiters.size;
  }

  /** Wakes every sleeper on this queue. */
  wake(): void {
    if (this.waiters.size === 0) return;
    const all = [...this.waiters];
    for (const w of all) w.wake();
  }
}

/**
 * Blocks until one of `queues` is woken, the timeout expires, or (if
 * `sleeper` is given) a signal interrupts the sleep.
 *
 * Resolves to true on timeout, false when woken. Rejects with EINTR when
 * interrupted. Callers must re-check their condition in a loop.
 */
export function sleepOn(
  sleeper: Sleeper | null,
  queues: WaitQueue | WaitQueue[],
  timeoutMs?: number,
): Promise<boolean> {
  if (sleeper && sleeper.hasInterruptingSignal()) {
    return Promise.reject(new KError(E.INTR));
  }
  if (timeoutMs !== undefined && timeoutMs <= 0) return Promise.resolve(true);
  const w = new Waiter(sleeper, Array.isArray(queues) ? queues : [queues], timeoutMs);
  return w.promise;
}
