// eventfd(2): a 64-bit counter that can be waited on.

import { EFD_NONBLOCK, EFD_SEMAPHORE, O_RDWR, POLLIN, POLLOUT } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

/** The largest value the counter may hold; writing would overflow past it. */
const COUNT_MAX = 0xfffffffffffffffen;
const U64_MAX = 0xffffffffffffffffn;

/** Encodes `v` as the 8 bytes a read(2) of the counter returns (host order: little-endian). */
export function u64Bytes(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, v, true);
  return out;
}

export class EventFile extends File {
  private count: bigint;
  private readonly semaphore: boolean;
  /** Woken whenever the counter changes: readers and writers both wait here. */
  readonly wait = new WaitQueue();

  constructor(initval: number, flags: number) {
    super(O_RDWR | (flags & EFD_NONBLOCK));
    this.count = BigInt(initval >>> 0);
    this.semaphore = (flags & EFD_SEMAPHORE) !== 0;
  }

  read(task: Task | null, len: number): Uint8Array | Promise<Uint8Array> {
    if (len < 8) throw new KError(E.INVAL);
    if (this.count > 0n) return this.take();
    if (this.nonblock) throw new KError(E.AGAIN);
    return this.readSlow(task);
  }

  private async readSlow(task: Task | null): Promise<Uint8Array> {
    while (this.count === 0n) {
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.wait);
    }
    return this.take();
  }

  private take(): Uint8Array {
    const v = this.semaphore ? 1n : this.count;
    this.count -= v;
    this.wait.wake();
    return u64Bytes(v);
  }

  write(task: Task | null, data: Uint8Array): number | Promise<number> {
    if (data.byteLength < 8) throw new KError(E.INVAL);
    // Read the value now: the caller's buffer is not ours once we sleep.
    const v = new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true);
    if (v === U64_MAX) throw new KError(E.INVAL);
    if (COUNT_MAX - this.count >= v) return this.add(v);
    if (this.nonblock) throw new KError(E.AGAIN);
    return this.writeSlow(task, v);
  }

  private async writeSlow(task: Task | null, v: bigint): Promise<number> {
    while (COUNT_MAX - this.count < v) {
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.wait);
    }
    return this.add(v);
  }

  private add(v: bigint): number {
    this.count += v;
    this.wait.wake();
    return 8;
  }

  poll(): number {
    let mask = 0;
    if (this.count > 0n) mask |= POLLIN;
    if (this.count < COUNT_MAX) mask |= POLLOUT;
    return mask;
  }

  pollQueues(): WaitQueue[] {
    return [this.wait];
  }

  protected release(): void {
    this.wait.wake();
  }

  protected anonMode(): number {
    return 0o600;
  }

  protected anonName(): string {
    return 'eventfd';
  }
}
