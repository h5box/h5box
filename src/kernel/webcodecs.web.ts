// The browser's WebCodecs as the kernel's codec host (webcodecs.ts), in the
// kernel worker. Frames are built from, and copied into, the process's
// memory itself: a SharedArrayBuffer view with each plane's address as its
// offset, which VideoFrame, AudioData and the encoded chunks all accept.

import { framePlanes, type CodecConfig, type CodecHost, type CodecSink, type HostCodec, type HostInput, type HostOutput, type Plane } from './webcodecs.ts';
import type { CodecKind } from '../shared/webcodecs.ts';

type AnyCodec = VideoEncoder | VideoDecoder | AudioEncoder | AudioDecoder;
type CodecClass = {
  new (init: { output: (...args: never[]) => void; error: (e: DOMException) => void }): AnyCodec;
  isConfigSupported(config: unknown): Promise<{ supported?: boolean }>;
};

const CLASS_NAMES: Record<CodecKind, string> = {
  'video-encoder': 'VideoEncoder',
  'video-decoder': 'VideoDecoder',
  'audio-encoder': 'AudioEncoder',
  'audio-decoder': 'AudioDecoder',
};

const classOf = (kind: CodecKind): CodecClass | undefined => {
  const c = (globalThis as Record<string, unknown>)[CLASS_NAMES[kind]];
  return typeof c === 'function' ? (c as CodecClass) : undefined;
};

/** Per-frame encode options for a quantizer (bitrateMode "quantizer"), by codec family. */
function quantizerOptions(codec: string, q: number): Record<string, unknown> {
  const family = codec.startsWith('vp09') ? 'vp9' : codec.startsWith('av01') ? 'av1' : /^(avc|hvc|hev)/.test(codec) ? (codec.startsWith('avc') ? 'avc' : 'hevc') : null;
  return family ? { [family]: { quantizer: q } } : {};
}

const layoutOf = (planes: Plane[]): PlaneLayout[] => planes.map((p) => ({ offset: p.addr, stride: p.stride }));

function packetOutput(chunk: EncodedVideoChunk | EncodedAudioChunk, meta?: EncodedVideoChunkMetadata | EncodedAudioChunkMetadata): HostOutput {
  const dc = meta?.decoderConfig;
  const description = dc?.description;
  return {
    info: { type: 'packet', timestamp: chunk.timestamp, duration: chunk.duration ?? 0, key: chunk.type === 'key', size: chunk.byteLength },
    decoderConfig: dc
      ? {
          codec: dc.codec,
          description: description ? new Uint8Array(ArrayBuffer.isView(description) ? description.buffer.slice(description.byteOffset, description.byteOffset + description.byteLength) : description.slice(0)) : undefined,
        }
      : undefined,
    copyTo(mem, planes) {
      chunk.copyTo(mem.subarray(planes[0].addr, planes[0].addr + chunk.byteLength));
    },
    close() {},
  };
}

function frameOutput(frame: VideoFrame): HostOutput {
  const r = frame.visibleRect;
  return {
    info: {
      type: 'video',
      format: frame.format,
      codedWidth: frame.codedWidth,
      codedHeight: frame.codedHeight,
      x: r?.x ?? 0,
      y: r?.y ?? 0,
      width: r?.width ?? frame.codedWidth,
      height: r?.height ?? frame.codedHeight,
      displayWidth: frame.displayWidth,
      displayHeight: frame.displayHeight,
      timestamp: frame.timestamp,
      duration: frame.duration ?? 0,
      colorSpace: (frame.colorSpace?.toJSON?.() as CodecConfig | undefined) ?? null,
    },
    async copyTo(mem, planes, format) {
      const options: VideoFrameCopyToOptions = { layout: layoutOf(planes) };
      if (format) options.format = format as VideoPixelFormat;
      await frame.copyTo(mem, options);
    },
    close() {
      frame.close();
    },
  };
}

function audioOutput(data: AudioData): HostOutput {
  return {
    info: {
      type: 'audio',
      format: data.format,
      sampleRate: data.sampleRate,
      channels: data.numberOfChannels,
      frames: data.numberOfFrames,
      timestamp: data.timestamp,
      duration: data.duration,
    },
    copyTo(mem, planes, format) {
      const target = format ?? data.format;
      if (target && target === data.format && !audioShared()) return copyRelaid(data, mem, planes, target);
      planes.forEach((p, planeIndex) => {
        const options: AudioDataCopyToOptions = { planeIndex };
        if (format) options.format = format as AudioSampleFormat;
        const dest = mem.subarray(p.addr, p.addr + p.size);
        if (audioShared()) return data.copyTo(dest, options);
        const bytes = new Uint8Array(data.allocationSize(options));
        data.copyTo(bytes, options);
        dest.set(bytes);
      });
    },
    close() {
      data.close();
    },
  };
}

/**
 * Audio copied out in its own format where copyTo() cannot do that: WebKit's
 * takes the page down unless it converts (browser-quirks.mjs). So the samples
 * come out in the other layout of the same sample type (interleaved for
 * planar, planar for interleaved), a conversion it does, and are laid out
 * again here (a few kilobytes at a time).
 */
function copyRelaid(data: AudioData, mem: Uint8Array, planes: Plane[], format: string): void {
  const planar = format.endsWith('-planar');
  const base = format.replace('-planar', '');
  const size = SAMPLE_BYTES[base];
  const channels = data.numberOfChannels;
  const frames = data.numberOfFrames;
  const all = new Uint8Array(frames * channels * size);
  const one = new Uint8Array(frames * size);
  if (planar) data.copyTo(all, { planeIndex: 0, format: base as AudioSampleFormat });
  for (let c = 0; c < channels; c++) {
    if (!planar) data.copyTo(one, { planeIndex: c, format: `${base}-planar` as AudioSampleFormat });
    for (let f = 0, o = c * size; f < frames; f++, o += channels * size)
      for (let b = 0; b < size; b++) {
        if (planar) one[f * size + b] = all[o + b];
        else all[o + b] = one[f * size + b];
      }
    if (planar) mem.set(one, planes[c].addr);
  }
  if (!planar) mem.set(all, planes[0].addr);
}

/**
 * Whether VideoFrame's constructor reads the planes where `layout` says:
 * Firefox 155 and WebKit 26.6 take them from the wrong places
 * (browser-quirks.mjs), so there frames whose planes are not packed one
 * after another go through a packed copy. Checked when a program first asks
 * for a codec and known before any opens (CodecHost.supported waits for it):
 * a box whose programs never open the device makes no VideoFrame.
 */
let layoutWorks = false;
let layoutChecked: Promise<void> | undefined;
const checkLayout = (): Promise<void> => (layoutChecked ??= (async (): Promise<void> => {
  if (typeof VideoFrame !== 'function') return;
  // A 16x8 picture, rows padded, at an offset: the shape of a frame of FFmpeg's.
  const w = 16, h = 8, stride = 24, cs = 16, base = 100;
  const buf = new Uint8Array(base + stride * h + 2 * cs * (h / 2));
  const want = new Uint8Array(w * h + 2 * (w / 2) * (h / 2));
  let k = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) buf[base + y * stride + x] = want[k++] = 1 + ((x * 7 + y * 13) & 127);
  for (let p = 0; p < 2; p++)
    for (let y = 0; y < h / 2; y++)
      for (let x = 0; x < w / 2; x++) buf[base + stride * h + p * cs * (h / 2) + y * cs + x] = want[k++] = 128 + p * 50 + x + y * 8;
  const layout = [
    { offset: base, stride },
    { offset: base + stride * h, stride: cs },
    { offset: base + stride * h + cs * (h / 2), stride: cs },
  ];
  try {
    const frame = new VideoFrame(buf, { format: 'I420', codedWidth: w, codedHeight: h, timestamp: 0, layout });
    const got = new Uint8Array(frame.allocationSize());
    await frame.copyTo(got);
    frame.close();
    layoutWorks = got.every((v, i) => v === want[i]);
  } catch {
    layoutWorks = false;
  }
})());

/** Where a frame to encode is built from: its planes in the process's memory if the browser can, else a packed copy. */
function frameSource(mem: Uint8Array, input: Extract<HostInput, { type: 'video' }>): [Uint8Array, PlaneLayout[] | undefined] {
  const shapes = framePlanes(input.format, input.codedWidth, input.codedHeight)!;
  const sizes = shapes.map((s) => s.bytes * s.rows);
  const total = sizes.reduce((n, size) => n + size, 0);
  const start = input.planes[0].addr;
  let at = start;
  // Packed one after another (as a program's own buffer usually is): that range, no layout needed.
  const packed = shapes.every((s, i) => {
    const ok = input.planes[i].addr === at && (s.rows === 1 || input.planes[i].stride === s.bytes);
    at += sizes[i];
    return ok;
  });
  if (packed) return [mem.subarray(start, start + total), undefined];
  if (layoutWorks) return [mem, layoutOf(input.planes)];
  // The size of all planes: `at` stopped at the first plane that was not in place.
  const out = new Uint8Array(total);
  let o = 0;
  shapes.forEach((s, i) => {
    const p = input.planes[i];
    for (let r = 0; r < s.rows; r++, o += s.bytes) out.set(mem.subarray(p.addr + r * p.stride, p.addr + r * p.stride + s.bytes), o);
  });
  return [out, undefined];
}

const SAMPLE_BYTES: Record<string, number> = { u8: 1, s16: 2, s32: 4, f32: 4 };

/**
 * Whether AudioData takes shared memory, as the specification allows. WebKit
 * refuses it in the constructor ("SharedArrayBuffer is not allowed",
 * browser-quirks.mjs), and then audio (a few kilobytes at a time) goes through
 * a private copy both ways. Asked once, of the constructor, which throws
 * cleanly: WebKit's copyTo() without a conversion fails by taking the page
 * down, and this answer stands for that too (copyRelaid()).
 */
let audioSharedWorks: boolean | undefined;
function audioShared(): boolean {
  if (audioSharedWorks === undefined) {
    try {
      const data: Uint8Array = new Uint8Array(new SharedArrayBuffer(4));
      new AudioData({ format: 'f32', sampleRate: 8000, numberOfFrames: 1, numberOfChannels: 1, timestamp: 0, data: data as BufferSource }).close();
      audioSharedWorks = true;
    } catch {
      audioSharedWorks = false;
    }
  }
  return audioSharedWorks;
}

function sharedOrCopy<T>(make: (bytes: Uint8Array) => T, bytes: Uint8Array): T {
  return make(bytes.buffer instanceof SharedArrayBuffer && !audioShared() ? bytes.slice() : bytes);
}

/** Audio for AudioData, whose planes follow one another: the program's own bytes when they already do. */
function audioBytes(mem: Uint8Array, input: Extract<HostInput, { type: 'audio' }>): Uint8Array {
  const planar = input.format.endsWith('-planar');
  const bytes = input.frames * SAMPLE_BYTES[input.format.replace('-planar', '')] * (planar ? 1 : input.channels);
  const planes = input.planes.slice(0, planar ? input.channels : 1);
  if (planes.every((p, i) => p.addr === planes[0].addr + i * bytes)) return mem.subarray(planes[0].addr, planes[0].addr + bytes * planes.length);
  const out = new Uint8Array(bytes * planes.length);
  planes.forEach((p, i) => out.set(mem.subarray(p.addr, p.addr + bytes), i * bytes));
  return out;
}

class WebCodec implements HostCodec {
  private readonly kind: CodecKind;
  private readonly codec: AnyCodec;
  private readonly sink: CodecSink;
  private config: CodecConfig;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(kind: CodecKind, config: CodecConfig, sink: CodecSink) {
    const Class = classOf(kind)!;
    this.kind = kind;
    this.sink = sink;
    this.config = config;
    const output =
      kind === 'video-decoder'
        ? (frame: VideoFrame) => sink.output(frameOutput(frame))
        : kind === 'audio-decoder'
          ? (data: AudioData) => sink.output(audioOutput(data))
          : (chunk: EncodedVideoChunk, meta?: EncodedVideoChunkMetadata) => sink.output(packetOutput(chunk, meta));
    this.codec = new Class({
      output: output as (...args: never[]) => void,
      error: (e) => {
        this.stopTimer();
        sink.error(`${e.name}: ${e.message}`);
      },
    });
    if ('ondequeue' in this.codec) this.codec.addEventListener('dequeue', () => sink.dequeue());
    this.configure(config);
  }

  get queueSize(): number {
    const c = this.codec as { encodeQueueSize?: number; decodeQueueSize?: number };
    return c.encodeQueueSize ?? c.decodeQueueSize ?? 0;
  }

  configure(config: CodecConfig): void {
    this.config = config;
    (this.codec as { configure(config: unknown): void }).configure(config);
  }

  send(input: HostInput, mem: Uint8Array): void {
    switch (input.type) {
      case 'video': {
        const [data, layout] = frameSource(mem, input);
        const frame = new VideoFrame(data, {
          format: input.format as VideoPixelFormat,
          codedWidth: input.codedWidth,
          codedHeight: input.codedHeight,
          visibleRect: input.codedWidth !== input.width || input.codedHeight !== input.height ? { x: 0, y: 0, width: input.width, height: input.height } : undefined,
          timestamp: input.timestamp,
          duration: input.duration || undefined,
          displayWidth: input.displayWidth,
          displayHeight: input.displayHeight,
          colorSpace: input.colorSpace as VideoColorSpaceInit | undefined,
          layout,
        });
        try {
          const options = { keyFrame: input.key, ...(input.quantizer !== undefined ? quantizerOptions(String(this.config.codec), input.quantizer) : {}) };
          (this.codec as VideoEncoder).encode(frame, options);
        } finally {
          frame.close();
        }
        break;
      }
      case 'audio': {
        const data = sharedOrCopy((bytes) =>
          new AudioData({
            format: input.format as AudioSampleFormat,
            sampleRate: input.sampleRate,
            numberOfFrames: input.frames,
            numberOfChannels: input.channels,
            timestamp: input.timestamp,
            // Shared memory is allowed here (AllowSharedBufferSource), whatever the DOM typings say.
            data: bytes as BufferSource,
          }),
          audioBytes(mem, input),
        );
        try {
          (this.codec as AudioEncoder).encode(data);
        } finally {
          data.close();
        }
        break;
      }
      case 'packet': {
        const init = {
          type: (input.key ? 'key' : 'delta') as EncodedVideoChunkType,
          timestamp: input.timestamp,
          duration: input.duration || undefined,
          data: mem.subarray(input.data.addr, input.data.addr + input.data.size),
        };
        if (this.kind === 'video-decoder') (this.codec as VideoDecoder).decode(new EncodedVideoChunk(init));
        else (this.codec as AudioDecoder).decode(new EncodedAudioChunk(init));
        break;
      }
    }
    this.watchQueue();
  }

  /** Without "dequeue" events the queue is watched while it holds anything. */
  private watchQueue(): void {
    if ('ondequeue' in this.codec || this.timer !== null) return;
    let last = this.queueSize;
    this.timer = setInterval(() => {
      const now = this.queueSize;
      if (now < last) this.sink.dequeue();
      last = now;
      if (now === 0) this.stopTimer();
    }, 2);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  flush(): Promise<void> {
    return this.codec.flush();
  }

  close(): void {
    this.stopTimer();
    if (this.codec.state !== 'closed') this.codec.close();
  }
}

/** The host's WebCodecs, or undefined where it has none. */
export function createWebCodecsHost(): CodecHost | undefined {
  if (!(Object.keys(CLASS_NAMES) as CodecKind[]).some((kind) => classOf(kind))) return undefined;
  return {
    async supported(kind, config) {
      const Class = classOf(kind);
      if (!Class) return false;
      await checkLayout();
      return !!(await Class.isConfigSupported(config)).supported;
    },
    open: (kind, config, sink) => new WebCodec(kind, config, sink),
  };
}
