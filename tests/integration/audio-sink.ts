// A sink for /dev/dsp under Node.js (NodePlatformOptions.audio): plays each stream as the browser's worklet does
// (audio/ring.ts's Renderer, a quantum of 128 frames at a time, at the stream's rate) and keeps what it rendered,
// so tests can check the samples that reached "the output". `running: false` holds every stream as a browser
// without a gesture does, until the embedder asks for the sound (resume).

import { Renderer, Ring } from '../../src/audio/ring.ts';
import type { FromSink, ToSink } from '../../src/audio/protocol.ts';

const QUANTUM = 128;

export interface SinkStream {
  rate: number;
  ring: Ring;
  /** What was rendered, a channel each (as many as the stream has). */
  out: number[][];
  gains: number[];
  running: boolean;
  /** The kernel said the stream is over. */
  endAsked: boolean;
  /** The sink let it go. */
  ended: boolean;
  /** When it let go (performance.now()). */
  endedAt: number;
  resumes: number;
}

export interface Sink {
  request(port: MessagePort): void;
  streams: SinkStream[];
  /** Ends every stream still open (its timer and port): call before the test ends. */
  close(): void;
}

export function createSink(opts: { running?: boolean; latency?: number } = {}): Sink {
  const streams: SinkStream[] = [];
  const closers = new Set<() => void>();
  return {
    streams,
    close: () => {
      for (const c of [...closers]) c();
    },
    request(port) {
      let s: SinkStream | null = null;
      let renderer: Renderer | null = null;
      let timer: ReturnType<typeof setInterval> | null = null;
      let gain = 1;
      let t0 = 0;
      let rendered = 0;
      const post = (m: FromSink): void => port.postMessage(m);
      const close = (): void => {
        if (timer) clearInterval(timer);
        timer = null;
        if (s) {
          s.ended = true;
          s.endedAt = performance.now();
        }
        closers.delete(close);
        post({ type: 'ended' });
        port.close();
      };
      closers.add(close);
      const tick = (): void => {
        const due = Math.floor((((performance.now() - t0) / 1000) * s!.rate) / QUANTUM);
        for (; rendered < due; rendered++) {
          const out = s!.out.map(() => new Float32Array(QUANTUM));
          const going = renderer!.render(out, gain);
          out.forEach((ch, c) => s!.out[c].push(...ch));
          if (!going) return close();
        }
      };
      const run = (): void => {
        s!.running = true;
        t0 = performance.now();
        rendered = 0;
        timer = setInterval(tick, 5);
        post({ type: 'state', running: true, latency: opts.latency ?? 0 });
      };
      port.onmessage = (ev: MessageEvent<ToSink>) => {
        const m = ev.data;
        if (m.type === 'start') {
          const ring = new Ring(m.ring);
          renderer = new Renderer(ring, m.rate);
          gain = m.gain;
          s = { rate: m.rate, ring, out: Array.from({ length: ring.channels }, () => []), gains: [m.gain], running: false, endAsked: false, ended: false, endedAt: 0, resumes: 0 };
          streams.push(s);
          if (opts.running === false) post({ type: 'state', running: false, latency: 0 });
          else run();
        } else if (m.type === 'gain') {
          gain = m.gain;
          s?.gains.push(m.gain);
        } else if (m.type === 'resume') {
          if (s && !s.running) {
            s.resumes++;
            run();
          }
        } else if (m.type === 'end') {
          if (s) s.endAsked = true;
          // Held: nothing plays, it lets go at once; playing: once the renderer has ended (drained or faded out).
          if (!timer) close();
        }
      };
    },
  };
}

const median = (v: number[]): number => v.sort((a, b) => a - b)[v.length >> 1] ?? 0;

/**
 * The frequency of a sine in `x` (rate `rate`) and its RMS level: the median period between rising zero crossings and
 * the median level of blocks of 1024 frames, so that a gap (an underrun on a loaded machine) changes neither.
 */
export function measure(x: number[], rate: number): { hz: number; rms: number } {
  const crossings: number[] = [];
  for (let i = 1; i < x.length; i++) if (x[i - 1] < 0 && x[i] >= 0) crossings.push(i - x[i] / (x[i] - x[i - 1]));
  const periods = crossings.slice(1).map((c, i) => c - crossings[i]);
  const levels: number[] = [];
  for (let b = 0; b + 1024 <= x.length; b += 1024) {
    let sum = 0;
    for (let i = b; i < b + 1024; i++) sum += x[i] * x[i];
    levels.push(Math.sqrt(sum / 1024));
  }
  return { hz: periods.length ? rate / median(periods) : 0, rms: median(levels) };
}
