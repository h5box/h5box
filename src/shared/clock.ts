// The clocks as programs read them, WALI (clock_gettime, clock_getres) and WASI (clock_time_get, clock_res_get) alike.

/** Milliseconds as seconds and nanoseconds. */
export function splitMs(ms: number): [number, number] {
  let sec = Math.floor(ms / 1000);
  let nsec = Math.round((ms - sec * 1000) * 1e6);
  if (nsec >= 1e9) {
    sec += 1;
    nsec -= 1e9;
  }
  return [sec, nsec];
}

/**
 * The resolution every clock is said to have, in ns. The host's clocks move in steps of 5 or 20 µs in a browser and finer in
 * Node; the wall clock, a double of ms, in steps of about a quarter of a microsecond. Readings in between differ all the same
 * (ClockReadings).
 */
export const CLOCK_RES_NS = 1000;

/**
 * A thread's readings of its clocks: each at least a nanosecond after the one before, as on Linux in practice. The host's clock
 * is coarse, so two readings in a row would be equal, and programs count on them not to be: musl's res_mkquery() makes a DNS
 * query's id of the nanoseconds, and BusyBox nslookup then takes the answer to its AAAA query, with the id of its A query, for
 * a repeat of the first answer.
 */
export class ClockReadings {
  /** The last reading of each clock (ids 0 to 7): seconds at [2 * id], nanoseconds at [2 * id + 1]. */
  private readonly last = new Float64Array(16);
  /** The reading read() took: seconds and nanoseconds. */
  sec = 0;
  nsec = 0;

  /**
   * Reads clock `id`, which the host has at `ms`. Not after the last reading by less than a millisecond, the host's clock has
   * not moved, and this one is a nanosecond after it; more than that behind is the clock set back, and is what the program gets.
   */
  read(id: number, ms: number): void {
    let [sec, nsec] = splitMs(ms);
    const at = 2 * id;
    const behind = (this.last[at] - sec) * 1e9 + (this.last[at + 1] - nsec);
    if (behind >= 0 && behind < 1e6) {
      sec = this.last[at];
      nsec = this.last[at + 1] + 1;
      if (nsec >= 1e9) {
        sec += 1;
        nsec = 0;
      }
    }
    this.sec = this.last[at] = sec;
    this.nsec = this.last[at + 1] = nsec;
  }
}
