// timerfd(2): a timer whose expirations are read from a file descriptor.
//
// Expirations are counted lazily from the deadline and the interval, so a
// late host timer never loses ticks; the host timer only wakes sleepers.

import {
  CLOCK_BOOTTIME,
  CLOCK_BOOTTIME_ALARM,
  CLOCK_MONOTONIC,
  CLOCK_REALTIME,
  CLOCK_REALTIME_ALARM,
  O_RDWR,
  POLLIN,
  TFD_NONBLOCK,
  TFD_TIMER_ABSTIME,
} from '../shared/abi.ts';
import { hostNow } from '../shared/channel.ts';
import { E, KError } from '../shared/errno.ts';
import type { WallClock } from './clock.ts';
import { u64Bytes } from './eventfd.ts';
import { File } from './fs/file.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

/** Longest delay a host timer accepts; longer waits are re-armed on expiry. */
const MAX_HOST_DELAY = 0x7fffffff;

/** A timer setting in ms: time to the next expiration (0 = disarmed) and the period. */
export interface TimerSpec {
  value: number;
  interval: number;
}

export class TimerFile extends File {
  readonly clockid: number;
  private readonly bootTime: number;
  private readonly realtime: WallClock;
  /** Expirations not yet read. */
  private ticks = 0;
  private armed = false;
  /** Next expiration on the performance clock, while armed. */
  private deadline = 0;
  private intervalMs = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Woken when expirations become readable. */
  readonly wait = new WaitQueue();

  static validClock(clockid: number): boolean {
    return (
      clockid === CLOCK_REALTIME ||
      clockid === CLOCK_MONOTONIC ||
      clockid === CLOCK_BOOTTIME ||
      clockid === CLOCK_REALTIME_ALARM ||
      clockid === CLOCK_BOOTTIME_ALARM
    );
  }

  /** `bootTime` is the origin of the box's CLOCK_MONOTONIC (hostNow()), `realtime` its CLOCK_REALTIME. */
  constructor(clockid: number, flags: number, bootTime: number, realtime: WallClock) {
    super(O_RDWR | (flags & TFD_NONBLOCK));
    this.clockid = clockid;
    this.bootTime = bootTime;
    this.realtime = realtime;
  }

  /** The timer's clock now, in ms: what a process reads with clock_gettime(). */
  private clockMs(): number {
    const realtime = this.clockid === CLOCK_REALTIME || this.clockid === CLOCK_REALTIME_ALARM;
    return realtime ? this.realtime.now() : hostNow() - this.bootTime;
  }

  /** Folds the expirations that have happened by now into `ticks`. */
  private update(): void {
    if (!this.armed) return;
    const now = performance.now();
    if (now < this.deadline) return;
    if (this.intervalMs > 0) {
      const n = 1 + Math.floor((now - this.deadline) / this.intervalMs);
      this.ticks += n;
      this.deadline += n * this.intervalMs;
    } else {
      this.ticks++;
      this.armed = false;
    }
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (!this.armed) return;
    const delay = Math.min(MAX_HOST_DELAY, Math.max(0, Math.ceil(this.deadline - performance.now())));
    this.timer = setTimeout(() => this.expire(), delay);
  }

  private expire(): void {
    this.timer = null;
    const before = this.ticks;
    this.update();
    this.schedule();
    if (this.ticks !== before) this.wait.wake();
  }

  /** The current setting, as timerfd_gettime(2) reports it. */
  gettime(): TimerSpec {
    this.update();
    const value = this.armed ? Math.max(0, this.deadline - performance.now()) : 0;
    return { value, interval: this.intervalMs };
  }

  /**
   * Arms (valueMs > 0) or disarms (valueMs == 0) the timer and returns the
   * previous setting. With TFD_TIMER_ABSTIME, `valueMs` is a time on the
   * timer's clock; otherwise it is relative to now. Pending expirations are
   * discarded.
   */
  settime(flags: number, valueMs: number, intervalMs: number): TimerSpec {
    const old = this.gettime();
    this.ticks = 0;
    this.intervalMs = Math.max(0, intervalMs);
    this.armed = valueMs > 0;
    if (this.armed) {
      const delay = flags & TFD_TIMER_ABSTIME ? valueMs - this.clockMs() : valueMs;
      this.deadline = performance.now() + delay;
      if (delay <= 0) {
        this.update();
        if (this.ticks > 0) this.wait.wake();
      }
    }
    this.schedule();
    return old;
  }

  read(task: Task | null, len: number): Uint8Array | Promise<Uint8Array> {
    if (len < 8) throw new KError(E.INVAL);
    this.update();
    if (this.ticks > 0) return this.take();
    if (this.nonblock) throw new KError(E.AGAIN);
    return this.readSlow(task);
  }

  private async readSlow(task: Task | null): Promise<Uint8Array> {
    for (;;) {
      await sleepOn(task, this.wait);
      this.update();
      if (this.ticks > 0) return this.take();
      if (this.nonblock) throw new KError(E.AGAIN);
    }
  }

  private take(): Uint8Array {
    const n = this.ticks;
    this.ticks = 0;
    return u64Bytes(BigInt(n));
  }

  poll(): number {
    this.update();
    return this.ticks > 0 ? POLLIN : 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.wait];
  }

  protected release(): void {
    this.armed = false;
    this.schedule();
    this.wait.wake();
  }

  protected anonMode(): number {
    return 0o600;
  }

  protected anonName(): string {
    return 'timerfd';
  }
}
