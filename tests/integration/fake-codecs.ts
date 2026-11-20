// A codec host for the kernel's /dev/webcodecs under Node.js, where there
// is no WebCodecs: lossless "codecs" that behave like WebCodecs where the
// device cares (asynchronous outputs, a queue that drains, decoder
// configurations in the first packet, key frames required by decoders,
// flush, errors), and count what they open so that tests see it closed.
//
// The codec string picks the behaviour: "fake" plus "+"-separated options:
//   delayN    each input takes N ms
//   stall     inputs are never taken in, flush never ends
//   reorder   the encoder emits pairs swapped (B-frame order); the decoder
//             puts pictures back in timestamp order
//   slowcopy  copying a decoded picture out takes 300 ms
//   failN     the codec fails after N inputs
//   holdflush a flush ends no sooner than an output is copied out after it
//             began: until the program receives again, the device is still
//             draining, however long the program took to get there
//   silence   the audio decoder takes a real stream's packets: each gives as
//             much silence (s16) as it lasts
//   late      each decoder output has the timestamp of the input before it,
//             as Chromium's Vorbis decoder's: the last one is earlier than
//             the last packet

import { audioPlanes, type CodecConfig, type CodecHost, type CodecSink, type HostCodec, type HostInput, type HostOutput, type Plane } from '../../src/kernel/webcodecs.ts';
import type { CodecKind } from '../../src/shared/webcodecs.ts';

const MAGIC = 0xfa;
/** Audio packets name their sample format by its place here; the decoder gives the audio back in it. */
const AUDIO_FORMATS = ['u8', 's16', 's32', 'f32', 'u8-planar', 's16-planar', 's32-planar', 'f32-planar'];

interface Options {
  delay: number;
  stall: boolean;
  reorder: boolean;
  slowcopy: boolean;
  holdflush: boolean;
  silence: boolean;
  late: boolean;
  fail: number;
}

const FLAGS = ['stall', 'reorder', 'slowcopy', 'holdflush', 'silence', 'late'] as const;

function options(codec: string): Options {
  const o: Options = { delay: 0, stall: false, reorder: false, slowcopy: false, holdflush: false, silence: false, late: false, fail: Infinity };
  for (const part of codec.split('+').slice(1)) {
    if (part.startsWith('delay')) o.delay = Number(part.slice(5));
    else if (part.startsWith('fail')) o.fail = Number(part.slice(4));
    else if ((FLAGS as readonly string[]).includes(part)) o[part as (typeof FLAGS)[number]] = true;
  }
  return o;
}

/** Bytes of one plane, rows packed tightly. */
function gather(mem: Uint8Array, plane: Plane, bytes: number, rows: number): Uint8Array {
  const out = new Uint8Array(bytes * rows);
  for (let r = 0; r < rows; r++) out.set(mem.subarray(plane.addr + r * plane.stride, plane.addr + r * plane.stride + bytes), r * bytes);
  return out;
}

export interface FakeCodecs {
  host: CodecHost;
  /** Codecs opened and closed, outputs not yet closed, copies under way. */
  readonly counts: { opened: number; closed: number; outputs: number; copying: number };
}

export function createFakeCodecs(): FakeCodecs {
  const counts = { opened: 0, closed: 0, outputs: 0, copying: 0 };

  const output = (info: HostOutput['info'], copy: (mem: Uint8Array, planes: Plane[]) => void, slow: boolean, extra: Partial<HostOutput> = {}): HostOutput => {
    counts.outputs++;
    let closed = false;
    return {
      info,
      ...extra,
      copyTo(mem, planes) {
        if (closed) throw new TypeError('closed');
        if (!slow) return copy(mem, planes);
        counts.copying++;
        // Writes into the memory late, as an asynchronous copy may.
        return new Promise<void>((resolve) =>
          setTimeout(() => {
            copy(mem, planes);
            counts.copying--;
            resolve();
          }, 300),
        );
      },
      close() {
        if (!closed) counts.outputs--;
        closed = true;
      },
    };
  };

  class FakeCodec implements HostCodec {
    private readonly kind: CodecKind;
    private config: CodecConfig;
    private readonly sink: CodecSink;
    private readonly opts: Options;
    private readonly pending: (() => void)[] = [];
    private busy = false;
    private closed = false;
    private taken = 0;
    private configSent = false;
    private keyNeeded = true;
    /** Decoder with reorder: pictures waiting for a later timestamp. */
    private held: HostOutput[] = [];
    /** Encoder with reorder: a packet waiting for the next one. */
    private swap: HostOutput | null = null;
    /** Outputs copied out so far (holdflush). */
    private copied = 0;
    /** The timestamp of the last input decoded (late). */
    private lastTimestamp: number | null = null;

    constructor(kind: CodecKind, config: CodecConfig, sink: CodecSink) {
      this.kind = kind;
      this.config = config;
      this.sink = sink;
      this.opts = options(String(config.codec));
      counts.opened++;
    }

    get queueSize(): number {
      return this.pending.length;
    }

    configure(config: CodecConfig): void {
      this.config = config;
      this.keyNeeded = true;
    }

    send(input: HostInput, mem: Uint8Array): void {
      if (this.closed) throw Object.assign(new Error('closed'), { name: 'InvalidStateError' });
      // Like the WebCodecs constructors: the bytes are read now.
      if (input.type === 'packet') {
        if (this.keyNeeded && !input.key) throw Object.assign(new Error('A key frame is required after configure() or flush().'), { name: 'DataError' });
        this.keyNeeded = false;
        const data = mem.slice(input.data.addr, input.data.addr + input.data.size);
        if (data[0] !== MAGIC && !this.opts.silence) throw Object.assign(new Error('not a fake packet'), { name: 'DataError' });
        this.queue(() => this.decoded(input.timestamp, input.duration, data));
      } else {
        const shapes = input.type === 'video' ? framePlanesI420(input.width, input.height) : audioPlanes(input.format, input.channels, input.frames)!;
        const parts = shapes.map((s, i) => gather(mem, input.planes[i], s.bytes, s.rows));
        const head = input.type === 'video' ? [MAGIC, input.width >> 8, input.width & 255, input.height >> 8, input.height & 255] : [MAGIC, input.channels, AUDIO_FORMATS.indexOf(input.format), input.frames >> 8, input.frames & 255];
        const data = new Uint8Array(head.length + parts.reduce((n, p) => n + p.byteLength, 0));
        data.set(head);
        let at = head.length;
        for (const p of parts) {
          data.set(p, at);
          at += p.byteLength;
        }
        const key = input.type === 'video' ? input.key || this.taken + this.pending.length === 0 : true;
        const duration = input.type === 'video' ? input.duration : Math.round((input.frames / input.sampleRate) * 1e6);
        this.queue(() => this.encoded(input.timestamp, duration, key, data));
      }
    }

    private queue(work: () => void): void {
      this.pending.push(work);
      this.pump();
    }

    private pump(): void {
      if (this.busy || this.closed || this.opts.stall || this.pending.length === 0) return;
      this.busy = true;
      setTimeout(() => {
        this.busy = false;
        if (this.closed) return;
        const work = this.pending.shift()!;
        this.sink.dequeue();
        if (++this.taken > this.opts.fail) {
          this.sink.error('EncodingError: fake failure');
          this.close();
          return;
        }
        work();
        this.pump();
      }, this.opts.delay);
    }

    private emit(out: HostOutput): void {
      if (this.closed) return out.close();
      const copyTo = out.copyTo.bind(out);
      out.copyTo = (...args) => {
        this.copied++;
        return copyTo(...args);
      };
      this.sink.output(out);
    }

    private encoded(timestamp: number, duration: number, key: boolean, data: Uint8Array): void {
      const decoderConfig = this.configSent ? undefined : { codec: String(this.config.codec), description: this.description() };
      this.configSent = true;
      const out = output({ type: 'packet', timestamp, duration, key, size: data.byteLength }, (mem, planes) => mem.set(data, planes[0].addr), false, decoderConfig ? { decoderConfig } : {});
      if (!this.opts.reorder || key) {
        this.flushSwap();
        this.emit(out);
      } else if (this.swap) {
        this.emit(out);
        this.flushSwap();
      } else this.swap = out;
    }

    /** What a decoder is set up with: some bytes for video, an OpusHead (pre-skip 0) for audio, as FFmpeg checks one. */
    private description(): Uint8Array {
      if (this.kind !== 'audio-encoder') return new Uint8Array([MAGIC, 1, 2, 3]);
      const head = new Uint8Array(19);
      const dv = new DataView(head.buffer);
      head.set(new TextEncoder().encode('OpusHead'));
      head[8] = 1;
      head[9] = Number(this.config.numberOfChannels);
      dv.setUint32(12, Number(this.config.sampleRate), true);
      return head;
    }

    private flushSwap(): void {
      if (this.swap) this.emit(this.swap);
      this.swap = null;
    }

    private decoded(timestamp: number, duration: number, data: Uint8Array): void {
      let out: HostOutput;
      if (this.opts.late) [timestamp, this.lastTimestamp] = [this.lastTimestamp ?? timestamp, timestamp];
      if (this.kind === 'audio-decoder' && this.opts.silence) {
        const channels = Number(this.config.numberOfChannels);
        const sampleRate = Number(this.config.sampleRate);
        const frames = Math.round((duration * sampleRate) / 1e6);
        if (frames === 0) return;
        out = output({ type: 'audio', format: 's16', sampleRate, channels, frames, timestamp, duration }, (mem, planes) => mem.fill(0, planes[0].addr, planes[0].addr + frames * channels * 2), false);
      } else if (this.kind === 'video-decoder') {
        const width = (data[1] << 8) | data[2];
        const height = (data[3] << 8) | data[4];
        const pixels = data.subarray(5);
        const shapes = framePlanesI420(width, height);
        out = output(
          { type: 'video', format: 'I420', codedWidth: width, codedHeight: height, x: 0, y: 0, width, height, displayWidth: width, displayHeight: height, timestamp, duration, colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } },
          (mem, planes) => {
            let at = 0;
            shapes.forEach((s, i) => {
              for (let r = 0; r < s.rows; r++) mem.set(pixels.subarray(at + r * s.bytes, at + (r + 1) * s.bytes), planes[i].addr + r * planes[i].stride);
              at += s.bytes * s.rows;
            });
          },
          this.opts.slowcopy,
        );
      } else {
        const channels = data[1];
        const format = AUDIO_FORMATS[data[2]];
        const frames = (data[3] << 8) | data[4];
        const samples = data.subarray(5);
        out = output({ type: 'audio', format, sampleRate: Number(this.config.sampleRate), channels, frames, timestamp, duration }, (mem, planes) => {
          let at = 0;
          audioPlanes(format, channels, frames)!.forEach((shape, i) => {
            mem.set(samples.subarray(at, at + shape.bytes), planes[i].addr);
            at += shape.bytes;
          });
        }, false);
      }
      if (!this.opts.reorder) return this.emit(out);
      // Hold one picture back and let the earlier timestamp out first, as a decoder of B-frames does.
      this.held.push(out);
      this.held.sort((a, b) => a.info.timestamp - b.info.timestamp);
      if (this.held.length > 2) this.emit(this.held.shift()!);
    }

    flush(): Promise<void> {
      const copied = this.copied;
      return new Promise((resolve, reject) => {
        const check = (): void => {
          if (this.closed) return reject(Object.assign(new Error('closed'), { name: 'AbortError' }));
          const held = this.opts.holdflush && this.copied === copied;
          if (this.pending.length || this.busy || this.opts.stall || held) return void setTimeout(check, Math.max(1, this.opts.delay));
          this.flushSwap();
          for (const out of this.held.splice(0)) this.emit(out);
          this.keyNeeded = true;
          this.lastTimestamp = null;
          resolve();
        };
        // Never at once: a flush is asynchronous.
        setTimeout(check, Math.max(1, this.opts.delay));
      });
    }

    close(): void {
      if (this.closed) return;
      this.closed = true;
      counts.closed++;
      this.pending.length = 0;
      this.swap?.close();
      for (const out of this.held.splice(0)) out.close();
    }
  }

  const host: CodecHost = {
    async supported(kind, config) {
      if (kind === 'video-encoder' && (typeof config.width !== 'number' || typeof config.height !== 'number')) throw new TypeError('width and height are required');
      return String(config.codec).split('+')[0] === 'fake';
    },
    open: (kind, config, sink) => new FakeCodec(kind, config, sink),
  };
  return { host, counts };
}

function framePlanesI420(width: number, height: number): { bytes: number; rows: number }[] {
  const cw = Math.ceil(width / 2);
  const ch = Math.ceil(height / 2);
  return [
    { bytes: width, rows: height },
    { bytes: cw, rows: ch },
    { bytes: cw, rows: ch },
  ];
}
