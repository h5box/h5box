// The document's side of a box's sound (audio.js, docs/audio.md): loaded the first time a program plays, in the
// page, or in the frame's document for a box in a frame. Each stream of /dev/dsp gets an AudioContext at its own
// rate (the browser resamples to the device, natively) with the worklet (worklet.ts) reading its ring, and is
// closed when the stream ends. While a context waits for a user's gesture, a press or a key anywhere on the
// document resumes it: the listeners are there only then.

import { PROCESSOR, type FromSink, type ToSink } from './protocol.ts';
import { KERNEL, OWNER, Ring } from './ring.ts';

/** What counts as a user's gesture for the browser (activation-triggering), and is listened for while sound waits. */
const GESTURES = ['pointerdown', 'pointerup', 'keydown', 'touchend'];
/** Past what is left to drain, how long a stream that ended may take to fade out before its context is closed anyway. */
const END_GRACE_MS = 500;
/**
 * How long a new context that the browser lets play may take to start before it is said to wait for a gesture:
 * Firefox's begins suspended and starts a moment later, which would otherwise show the embedder a 'waiting' it
 * need not act on.
 */
const START_GRACE_MS = 500;

interface Stream {
  ctx: AudioContext;
  node: AudioWorkletNode | null;
  port: MessagePort;
  ring: Ring;
  rate: number;
  gain: number;
  closed: boolean;
}

/** A box's streams on this document. */
export interface Player {
  /** Plays the stream the kernel offers on `port` (audio/protocol.ts). */
  play(port: MessagePort): void;
  /** Resumes every context that waits: call it in a user's gesture. */
  resume(): void;
  /** The box is gone: every stream stops, every context is closed. */
  close(): void;
}

/** A player whose worklet is loaded from `workletUrl` (audio.worklet.js). */
export function createPlayer(workletUrl: string): Player {
  const streams = new Set<Stream>();
  let listening = false;
  /** The box is gone: a stream offered after that is let go at once. */
  let gone = false;

  /** Held: suspended, or (WebKit) interrupted. */
  const held = (s: Stream): boolean => s.ctx.state !== 'running' && s.ctx.state !== 'closed';
  const resume = (): void => {
    for (const s of streams) if (held(s)) s.ctx.resume().catch(() => {});
  };
  /** Listens for gestures while a context waits for one, and only then. */
  const watch = (): void => {
    const want = [...streams].some(held);
    if (want === listening) return;
    listening = want;
    for (const type of GESTURES) {
      if (want) addEventListener(type, resume, true);
      else removeEventListener(type, resume, true);
    }
  };
  const post = (s: Stream, m: FromSink): void => {
    if (!s.closed) s.port.postMessage(m);
  };
  const report = (s: Stream): void =>
    post(s, { type: 'state', running: s.ctx.state === 'running', latency: (s.ctx.baseLatency || 0) + (s.ctx.outputLatency || 0) });

  const close = (s: Stream): void => {
    if (s.closed) return;
    post(s, { type: 'ended' });
    s.closed = true;
    streams.delete(s);
    if (s.node) {
      s.node.port.onmessage = null;
      s.node.disconnect();
    }
    s.ctx.onstatechange = null;
    s.ctx.close().catch(() => {});
    s.port.onmessage = null;
    s.port.close();
    watch();
  };

  /** The stream, its context made at once; what loads after that (load()) the kernel does not wait for. */
  const start = (port: MessagePort, m: Extract<ToSink, { type: 'start' }>): Stream | null => {
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate: m.rate, latencyHint: 'interactive' });
    } catch (err) {
      port.postMessage({ type: 'state', running: false, latency: 0, error: String(err) } satisfies FromSink);
      return null;
    }
    const ring = new Ring(m.ring);
    const s: Stream = { ctx, node: null, port, ring, rate: m.rate, gain: m.gain, closed: false };
    streams.add(s);
    let measured = false;
    ctx.onstatechange = () => {
      // Not rendering: the kernel takes the samples off at their rate meanwhile.
      if (held(s)) Atomics.store(ring.h, OWNER, KERNEL);
      report(s);
      watch();
      // outputLatency is known once it has played a little.
      if (ctx.state === 'running' && !measured) {
        measured = true;
        setTimeout(() => report(s), 1000);
      }
    };
    void load(s, m);
    return s;
  };

  const load = async (s: Stream, m: Extract<ToSink, { type: 'start' }>): Promise<void> => {
    const { ctx, ring } = s;
    try {
      await ctx.audioWorklet.addModule(workletUrl);
      if (s.closed) return;
      const node = new AudioWorkletNode(ctx, PROCESSOR, { numberOfInputs: 0, outputChannelCount: [ring.channels], processorOptions: { ring: m.ring } });
      node.parameters.get('gain')!.value = s.gain;
      // It ended (drained, or stopped and faded out).
      node.port.onmessage = () => close(s);
      node.connect(ctx.destination);
      s.node = node;
    } catch (err) {
      post(s, { type: 'state', running: false, latency: 0, error: String(err) });
      return close(s);
    }
    // Where the browser lets it start without a gesture (it may allow autoplay), it does, before it is said to wait.
    if (held(s)) await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, START_GRACE_MS))]);
    if (s.closed) return;
    report(s);
    watch();
  };

  return {
    play(port) {
      if (gone) {
        port.postMessage({ type: 'ended' } satisfies FromSink);
        return port.close();
      }
      /** Not started yet (undefined), or no context could be made (null). */
      let stream: Stream | null | undefined;
      port.onmessage = (ev: MessageEvent<ToSink>) => {
        const m = ev.data;
        if (m.type === 'start') {
          stream = start(port, m);
          return;
        }
        const s = stream;
        if (s === undefined) return;
        if (s === null) {
          // No context could be made (the kernel took the samples off): let go of the port.
          if (m.type === 'end') {
            port.postMessage({ type: 'ended' } satisfies FromSink);
            port.close();
          }
          return;
        }
        if (s.closed) return;
        if (m.type === 'gain') {
          // A 20 ms ramp from the last one's target: no click. Not loaded yet: the node starts at s.gain.
          const gain = s.node?.parameters.get('gain');
          const t = s.ctx.currentTime;
          gain?.cancelScheduledValues(t);
          gain?.setValueAtTime(s.gain, t);
          gain?.linearRampToValueAtTime(m.gain, t + 0.02);
          s.gain = m.gain;
        } else if (m.type === 'resume') s.ctx.resume().catch(() => {});
        else if (m.type === 'end') {
          // Playing: the worklet says when it is done; held or still loading (K10: the kernel counts the context
          // until it is closed, and a slow worklet must not outlast that), nothing more will sound: closed at once.
          if (!s.node || s.ctx.state !== 'running') return close(s);
          const left = (s.ring.queued() / (s.ring.frameBytes * s.rate)) * 1000;
          setTimeout(() => close(s), left + END_GRACE_MS);
        }
      };
    },
    resume,
    close() {
      gone = true;
      for (const s of [...streams]) close(s);
    },
  };
}
