// A stream of /dev/dsp between the kernel (kernel/dsp.ts) and what plays it: the page's or the frame document's
// audio.js (page.ts), or a sink the host gives under Node. The kernel makes a MessageChannel for each stream, keeps
// one port and has the platform hand the other over (Platform.requestAudio); the samples go through the ring
// (ring.ts), never through the port.

/** The AudioWorkletProcessor's name (worklet.ts). */
export const PROCESSOR = 'h5box-pcm';

export type ToSink =
  /** Play `ring` (its format and channels are in its header) at `rate`, at `gain` (the box's volume, 0 when muted). */
  | { type: 'start'; ring: SharedArrayBuffer; rate: number; gain: number }
  | { type: 'gain'; gain: number }
  /** The embedder asks for the sound (box.audio.resume()): resume what the browser holds for a gesture. */
  | { type: 'resume' }
  /** The stream is over: the ring's STATE says how (DRAIN: play what is queued; STOP). Answer `ended` once done. */
  | { type: 'end' };

export type FromSink =
  /**
   * Whether the sound goes out (the context runs), and the seconds a sample takes from the ring to the output
   * (baseLatency + outputLatency); `error`: it cannot play here at all.
   */
  | { type: 'state'; running: boolean; latency: number; error?: string }
  /** The sink let go of the stream: nothing of it plays any more, it holds no thread for it. */
  | { type: 'ended' };
