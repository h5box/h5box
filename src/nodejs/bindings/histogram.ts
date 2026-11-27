// perf_hooks' createHistogram() and monitorEventLoopDelay() (node_perf.cc's
// HdrHistogram / ELDHistogram, which the performance binding exports): keeps
// the recorded samples directly for exact percentiles and confidence intervals.

import type { EldMonitor } from '../loop.ts';
import type { Binding, Runtime } from '../runtime.ts';

/** What an empty HdrHistogram reports as its minimum. */
const EMPTY_MIN = 2 ** 63;

/** Milliseconds of the host's clock (bindings must not use the global performance: lib/ replaces it). */
let now = (): number => 0;

/** Inverse standard normal CDF (Acklam's rational approximation, |err| < 1.15e-9). */
function normInv(p: number): number {
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.383577518672690e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const pLow = 0.02425;
  const pHigh = 1 - pLow;
  if (p < pLow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p <= pHigh) {
    const q = p - 0.5;
    const r = q * q;
    return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  }
  const q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}

/** Upper quantile of Student's t distribution with `df` degrees of freedom. */
function tCrit(p: number, df: number): number {
  if (df === 1) return Math.tan(Math.PI * (p - 0.5));
  if (df === 2) {
    const u = 2 * p - 1;
    return Math.sqrt(2 / (1 - u * u) - 2);
  }
  const z = normInv(p);
  const z2 = z * z;
  const z3 = z2 * z;
  const z5 = z3 * z2;
  const z7 = z5 * z2;
  return z + (z3 + z) / (4 * df) + (5 * z5 + 16 * z3 + 3 * z) / (96 * df * df) + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df * df * df);
}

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

  skewness(): number {
    const n = this.samples.length;
    if (n < 3) return 0;
    const m = this.mean();
    const s = this.stddev();
    if (!s) return 0;
    let sum3 = 0;
    for (let i = 0; i < n; i++) sum3 += ((this.samples[i] - m) / s) ** 3;
    return sum3 / n;
  }

  kurtosis(): number {
    const n = this.samples.length;
    if (n < 4) return 0;
    const m = this.mean();
    const s = this.stddev();
    if (!s) return 0;
    let sum4 = 0;
    for (let i = 0; i < n; i++) sum4 += ((this.samples[i] - m) / s) ** 4;
    return sum4 / n - 3;
  }

  meanCI(confidence = 0.95): [number, number, number] | undefined {
    const n = this.samples.length;
    if (n === 0) return undefined;
    const m = this.mean();
    if (n === 1) return [m, m, m];
    let sumSq = 0;
    for (let i = 0; i < n; i++) sumSq += (this.samples[i] - m) ** 2;
    const se = Math.sqrt(sumSq / ((n - 1) * n));
    const margin = tCrit(1 - (1 - confidence) / 2, n - 1) * se;
    return [m, m - margin, m + margin];
  }

  percentileCI(percentile: number, confidence = 0.95): [number, number, number] | undefined {
    const s = this.sortedSamples();
    const n = s.length;
    if (n === 0) return undefined;
    const val = this.percentile(percentile);
    if (n === 1) return [val, val, val];
    const p = percentile / 100;
    const z = normInv(1 - (1 - confidence) / 2);
    const se = Math.sqrt(n * p * (1 - p));
    const loIdx = Math.max(0, Math.min(n - 1, Math.floor(n * p - z * se)));
    const hiIdx = Math.max(0, Math.min(n - 1, Math.ceil(n * p + z * se) - 1));
    return [val, Math.min(val, s[loIdx]), Math.max(val, s[hiIdx])];
  }

  ewmaMean(): number {
    return NaN;
  }

  ewmaStddev(): number {
    return NaN;
  }

  ewmaErrorRate(): number {
    return NaN;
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
  return {
    Histogram,
    createELDHistogram(resolution: number, samplePerIteration: boolean, lowest: bigint, highest: bigint) {
      const hist = new Histogram(Number(lowest), Number(highest));
      const monitor: EldMonitor = {
        resolution,
        samplePerIteration,
        lastMs: 0,
        record: (ns: number) => hist.record(ns),
      };
      return Object.assign(hist, {
        start() {
          monitor.lastMs = rt.host.now();
          rt.loop.eldMonitors.add(monitor);
        },
        stop() {
          rt.loop.eldMonitors.delete(monitor);
        },
      });
    },
  };
}
