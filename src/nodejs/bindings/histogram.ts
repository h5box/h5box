// perf_hooks' createHistogram() (node_perf.cc's HdrHistogram, which the
// performance binding exports): the samples themselves, which gives exact
// percentiles.
// Statistics beyond the common ones (tests, buckets, EWMA) are not there.

import type { Binding, Runtime } from '../runtime.ts';

/** What an empty HdrHistogram reports as its minimum. */
const EMPTY_MIN = 2 ** 63;

/** Milliseconds of the host's clock (bindings must not use the global performance: lib/ replaces it). */
let now = (): number => 0;

class Histogram {
  private samples: number[] = [];
  private sorted = true;
  private over = 0;
  private last = 0;
  private readonly highest: number;

  constructor(_lowest = 1, highest = Number.MAX_SAFE_INTEGER) {
    this.highest = Number(highest);
  }

  record(v: number | bigint): void {
    const n = Number(v);
    if (n > this.highest) {
      this.over++;
      return;
    }
    if (this.samples.length && n < this.samples[this.samples.length - 1]) this.sorted = false;
    this.samples.push(n);
  }

  recordDelta(): void {
    const t = now() * 1e6;
    if (this.last) this.record(Math.round(t - this.last));
    this.last = t;
  }

  private sortedSamples(): number[] {
    if (!this.sorted) {
      this.samples.sort((a, b) => a - b);
      this.sorted = true;
    }
    return this.samples;
  }

  count(): number {
    return this.samples.length;
  }

  min(): number {
    return this.samples.length ? this.sortedSamples()[0] : EMPTY_MIN;
  }

  max(): number {
    return this.samples.length ? this.sortedSamples()[this.samples.length - 1] : 0;
  }

  mean(): number {
    return this.samples.length ? this.samples.reduce((a, b) => a + b, 0) / this.samples.length : NaN;
  }

  stddev(): number {
    if (!this.samples.length) return NaN;
    const m = this.mean();
    return Math.sqrt(this.samples.reduce((a, b) => a + (b - m) ** 2, 0) / this.samples.length);
  }

  exceeds(): number {
    return this.over;
  }

  percentile(p: number): number {
    const s = this.sortedSamples();
    if (!s.length) return 0;
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
  }

  percentiles(map: Map<number, number | bigint>, big = false): void {
    for (const p of [0, 25, 50, 75, 90, 99, 99.9, 100]) {
      if (this.samples.length || p === 100) map.set(p, big ? BigInt(this.percentile(p)) : this.percentile(p));
    }
  }

  countBigInt(): bigint {
    return BigInt(this.count());
  }

  minBigInt(): bigint {
    return this.samples.length ? BigInt(this.min()) : 2n ** 63n - 1n;
  }

  maxBigInt(): bigint {
    return BigInt(this.max());
  }

  exceedsBigInt(): bigint {
    return BigInt(this.over);
  }

  percentileBigInt(p: number): bigint {
    return BigInt(this.percentile(p));
  }

  percentilesBigInt(map: Map<number, bigint>): void {
    this.percentiles(map, true);
  }

  reset(): void {
    this.samples = [];
    this.sorted = true;
    this.over = 0;
    this.last = 0;
  }

  add(other: Histogram): void {
    for (const v of other.samples) this.record(v);
    this.over += other.over;
  }
}

export function createHistogramBinding(rt: Runtime): Binding {
  now = () => rt.host.now();
  return { Histogram };
}
