// The ring a stream of /dev/dsp plays through (docs/audio.md): a SharedArrayBuffer the kernel writes the samples
// into, as the program wrote them (kernel/dsp.ts), and the AudioWorklet reads them from (worklet.ts), each quantum
// as the context renders it. While the worklet does not run (no gesture yet, or no page), the kernel takes the
// samples off at the stream's rate instead, so that a program keeps time: the two consumers hand over with OWNER.
//
// Header, Int32 words: WRITE and READ count bytes (modulo 2^32: their difference is what is queued); the data
// follows, CAPACITY bytes (a power of two, at least what the stream may queue).

export const HEADER_BYTES = 64;
/** Header words. */
export const WRITE = 0;
export const READ = 1;
/** What the kernel asks of the worklet: PLAY, PAUSE (SNDCTL_DSP_SETTRIGGER off), DRAIN (play what is queued, then end), STOP. */
export const STATE = 2;
/** Who takes the samples off: KERNEL (at the stream's rate, without playing them) or WORKLET. */
export const OWNER = 3;
/** Times the worklet found the ring empty while it played (one each time, however long). */
export const UNDERRUNS = 4;
/** Render quanta the worklet has rendered. */
export const QUANTA = 5;
/** Set by the worklet once it has ended (DRAIN, STOP) and faded out. */
export const DONE = 6;
export const CAPACITY = 7;
export const FORMAT = 8;
export const CHANNELS = 9;

export const PLAY = 0;
export const PAUSE = 1;
export const DRAIN = 2;
export const STOP = 3;
export const KERNEL = 0;
export const WORKLET = 1;

/** Sample formats in the ring, as SNDCTL_DSP_SETFMT names them (shared/oss.ts). */
export const U8 = 0x08;
export const S16LE = 0x10;

/** A ring over `sab` (made by createRing). */
export class Ring {
  readonly sab: SharedArrayBuffer;
  readonly h: Int32Array;
  readonly data: Uint8Array;
  readonly capacity: number;
  readonly format: number;
  readonly channels: number;
  /** Bytes of a frame: a sample of each channel. */
  readonly frameBytes: number;

  constructor(sab: SharedArrayBuffer) {
    this.sab = sab;
    this.h = new Int32Array(sab, 0, HEADER_BYTES >> 2);
    this.capacity = this.h[CAPACITY];
    this.data = new Uint8Array(sab, HEADER_BYTES, this.capacity);
    this.format = this.h[FORMAT];
    this.channels = this.h[CHANNELS];
    this.frameBytes = (this.format === S16LE ? 2 : 1) * this.channels;
  }

  /** Bytes written and not yet taken off. */
  queued(): number {
    return (Atomics.load(this.h, WRITE) - Atomics.load(this.h, READ)) >>> 0;
  }

  /** Bytes taken off since the ring was made (modulo 2^32). */
  taken(): number {
    return Atomics.load(this.h, READ) >>> 0;
  }

  /** Copies `src` in after what is queued (the caller has checked there is room): the one copy of the samples. */
  put(src: Uint8Array): void {
    const w = Atomics.load(this.h, WRITE) >>> 0;
    const at = w & (this.capacity - 1);
    const first = Math.min(src.byteLength, this.capacity - at);
    this.data.set(first === src.byteLength ? src : src.subarray(0, first), at);
    if (first < src.byteLength) this.data.set(src.subarray(first), 0);
    Atomics.store(this.h, WRITE, (w + src.byteLength) | 0);
  }

  /** Takes `bytes` off from `from` (READ as it was read), unless someone else moved it since: whether it did. */
  advance(from: number, bytes: number): boolean {
    return Atomics.compareExchange(this.h, READ, from | 0, (from + bytes) | 0) === (from | 0);
  }
}

/** The smallest power of two at least `n`. */
const pow2 = (n: number): number => 2 ** Math.ceil(Math.log2(Math.max(n, 2)));

/** A new ring that holds at least `bytes`, of samples in `format` (U8, S16LE) with `channels` (1, 2). */
export function createRing(bytes: number, format: number, channels: number): Ring {
  const capacity = pow2(bytes);
  const sab = new SharedArrayBuffer(HEADER_BYTES + capacity);
  const h = new Int32Array(sab, 0, HEADER_BYTES >> 2);
  h[CAPACITY] = capacity;
  h[FORMAT] = format;
  h[CHANNELS] = channels;
  return new Ring(sab);
}

/** The sample at byte `at` of `data`, as a float in [-1, 1). */
export function sampleAt(data: Uint8Array, at: number, format: number): number {
  if (format === U8) return (data[at] - 128) / 128;
  return (((data[(at + 1) & (data.length - 1)] << 24) | (data[at] << 16)) >> 16) / 32768;
}

/**
 * The worklet's side: renders the ring into a quantum's channels. Never a jump in what it outputs: at the start,
 * after the ring ran dry and at the end it fades in or out over a few milliseconds, holding the last sample while
 * it fades out (an underrun, a stop, the end of a drain), so none of these click.
 */
export class Renderer {
  private readonly ring: Ring;
  /** Gain of the fade: 0 to 1, by `step` a frame. */
  private level = 0;
  private readonly step: number;
  /** The last frame played, held while fading out. */
  private readonly last: number[];
  /** Has played since it took over the ring: an empty ring counts as an underrun only after that. */
  private playing = false;
  /** In an underrun now: counted once. */
  private dry = false;
  private done = false;

  constructor(ring: Ring, rate: number) {
    this.ring = ring;
    // 4 ms: well past a period of what can be heard, too short to hear as a fade.
    this.step = 1 / Math.max(16, Math.round(rate * 0.004));
    this.last = new Array(ring.channels).fill(0);
  }

  /**
   * Fills `out` (a channel each; mono written to every one) with the next frames, times `gain` (one value, or one a
   * frame). Returns false once it has ended (DONE): nothing more will come.
   */
  render(out: Float32Array[], gain: Float32Array | number): boolean {
    const { ring, last, step } = this;
    const h = ring.h;
    const n = out[0].length;
    if (this.done) {
      for (const ch of out) ch.fill(0);
      return false;
    }
    if (Atomics.load(h, OWNER) !== WORKLET) {
      Atomics.store(h, OWNER, WORKLET);
      this.playing = false;
    }
    const state = Atomics.load(h, STATE);
    const r = Atomics.load(h, READ) >>> 0;
    const fb = ring.frameBytes;
    const frames = state === PLAY || state === DRAIN ? Math.min(n, Math.floor(ring.queued() / fb)) : 0;
    if (state === PLAY && this.playing && frames < n && !this.dry) {
      this.dry = true;
      Atomics.add(h, UNDERRUNS, 1);
    }
    if (frames === n) this.dry = false;
    if (frames > 0) this.playing = true;
    const mask = ring.capacity - 1;
    const channels = ring.channels;
    const bps = ring.format === S16LE ? 2 : 1;
    const one = typeof gain === 'number';
    for (let i = 0; i < n; i++) {
      if (i < frames) {
        const at = (r + i * fb) & mask;
        for (let c = 0; c < channels; c++) last[c] = sampleAt(ring.data, (at + c * bps) & mask, ring.format);
        if (this.level < 1) this.level = Math.min(1, this.level + step);
      } else if (this.level > 0) this.level = Math.max(0, this.level - step);
      const g = this.level * (one ? (gain as number) : (gain as Float32Array)[i]);
      for (let c = 0; c < out.length; c++) out[c][i] = last[c < channels ? c : 0] * g;
    }
    if (frames > 0) ring.advance(r, frames * fb);
    Atomics.add(h, QUANTA, 1);
    // Ended: a stop once faded out, a drain once the ring is empty too.
    if ((state === STOP || (state === DRAIN && frames < n)) && this.level === 0) {
      this.done = true;
      Atomics.store(h, DONE, 1);
      return false;
    }
    return true;
  }
}
