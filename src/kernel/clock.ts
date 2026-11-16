// The box's wall clock: the host's clock plus an offset that clock_settime()
// (and so `date -s`) moves. CLOCK_MONOTONIC and CLOCK_BOOTTIME never move.
//
// The offset lives in the doorbell page that the kernel shares with every
// process worker, so clock_gettime(CLOCK_REALTIME) stays a local call there.

import { DOORBELL_CLOCK_OFFSET, hostNow } from '../shared/channel.ts';

export interface WallClock {
  /** Milliseconds since the epoch. */
  now(): number;
}

/** The clock of filesystems that are not (yet) part of a box. */
export const HOST_CLOCK: WallClock = { now: () => Date.now() };

export class BoxClock implements WallClock {
  private readonly offset: Float64Array;

  constructor(doorbell: SharedArrayBuffer) {
    this.offset = new Float64Array(doorbell, DOORBELL_CLOCK_OFFSET, 1);
  }

  now(): number {
    return hostNow() + this.offset[0];
  }

  /** Sets the wall clock to `ms` since the epoch. */
  set(ms: number): void {
    this.offset[0] = ms - hostNow();
  }
}
