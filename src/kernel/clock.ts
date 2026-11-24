// Wall clocks of filesystems. A box's own (Kernel.clock) is the host's clock
// plus an offset that clock_settime() (and so `date -s`) moves: BoxRealtime
// in shared/channel.ts, which every process worker reads as well.
// CLOCK_MONOTONIC and CLOCK_BOOTTIME never move.

export interface WallClock {
  /** Milliseconds since the epoch. */
  now(): number;
}

/** The clock of filesystems that are not (yet) part of a box. */
export const HOST_CLOCK: WallClock = { now: () => Date.now() }; // wall clock: file times
