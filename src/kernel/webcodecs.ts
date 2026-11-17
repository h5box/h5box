// /dev/webcodecs: the host's media codecs (WebCodecs in browsers) for
// programs in the box. Each open() is one codec session: configure it,
// send raw frames, audio or packets, receive packets or decoded frames,
// drain it to an end-of-stream marker, reset it.
//
// Programs run synchronous WebAssembly in their own workers, where the
// callback-driven WebCodecs objects cannot be used; the kernel's event loop
// always turns, so the codecs live here and the device gives programs the
// blocking and poll()-able interface they are written for.
//
// The bulk data never travels through the syscall channel: inputs and
// outputs are byte ranges (address, size) in the calling process's linear
// memory, which the kernel holds. The host builds a frame straight from that
// memory and copies decoded frames straight into it, one copy each way.
// Only the ABI adapter (runtime/wali/webcodecs.ts) knows the C structures;
// what arrives here is plain values and ranges.
//
// The host is the Platform's `webcodecs` (kernel/webcodecs.web.ts in
// browsers; none under Node.js, where the device does not exist).

import { O_RDWR, POLLERR, POLLIN, POLLOUT, S_IFCHR } from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { WC, WC_KINDS, type CodecKind } from '../shared/webcodecs.ts';
import { makedev } from './devices.ts';
import { File } from './fs/file.ts';
import type { Kernel } from './kernel.ts';
import type { Mm } from './mm.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

// --- what the host provides --------------------------------------------------------

/** A WebCodecs configuration dictionary (VideoEncoderConfig, AudioDecoderConfig, ...). */
export type CodecConfig = { [key: string]: KValue };

/** A byte range in the process's memory: `size` bytes at `addr`, rows `stride` apart. */
export interface Plane {
  addr: number;
  stride: number;
  size: number;
}

export type HostInput =
  | {
      type: 'video';
      format: string;
      /** The picture, and the planes' size when larger (a coded size padded to even, say). */
      width: number;
      height: number;
      codedWidth: number;
      codedHeight: number;
      displayWidth?: number;
      displayHeight?: number;
      timestamp: number;
      duration: number;
      key: boolean;
      quantizer?: number;
      colorSpace?: CodecConfig;
      planes: Plane[];
    }
  | { type: 'audio'; format: string; sampleRate: number; channels: number; frames: number; timestamp: number; planes: Plane[] }
  | { type: 'packet'; key: boolean; timestamp: number; duration: number; data: Plane };

/** What an output is: plain values, handed to the program as they are. */
export interface OutputInfo {
  type: 'packet' | 'video' | 'audio';
  timestamp: number;
  duration: number;
  /** Packets. */
  key?: boolean;
  size?: number;
  /** Frames and audio: the host's format (null: a frame the host can only convert, to RGB). */
  format?: string | null;
  codedWidth?: number;
  codedHeight?: number;
  /** Frames: the visible rectangle, which is what gets copied. */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  displayWidth?: number;
  displayHeight?: number;
  colorSpace?: CodecConfig | null;
  sampleRate?: number;
  channels?: number;
  frames?: number;
}

export interface HostOutput {
  readonly info: OutputInfo;
  /** Encoders: the decoder configuration that comes with this packet (WebCodecs metadata), if any. */
  readonly decoderConfig?: { codec: string; description?: Uint8Array };
  /** Copies the output into `memory` at `planes` (shaped as outputPlanes() says), as `format` or its own. */
  copyTo(memory: Uint8Array, planes: Plane[], format: string | null): void | Promise<void>;
  close(): void;
}

export interface CodecSink {
  output(out: HostOutput): void;
  /** The codec failed and is closed. */
  error(message: string): void;
  /** The codec took in queued inputs (queueSize went down). */
  dequeue(): void;
}

export interface HostCodec {
  /** Inputs sent that the codec has not taken in yet. */
  readonly queueSize: number;
  /** Reconfigures, after the inputs already sent (WebCodecs configure()). */
  configure(config: CodecConfig): void;
  /** Queues an input whose bytes are in `memory`; they are copied before this returns. */
  send(input: HostInput, memory: Uint8Array): void;
  /** Resolves once every output of the inputs sent so far has been delivered. */
  flush(): Promise<void>;
  close(): void;
}

export interface CodecHost {
  /** Whether the host can run this configuration (isConfigSupported); throws EINVAL for an invalid one. */
  supported(kind: CodecKind, config: CodecConfig): Promise<boolean>;
  /** Starts a codec; may throw for a configuration it rejects outright. */
  open(kind: CodecKind, config: CodecConfig, sink: CodecSink): HostCodec;
}

// --- formats -------------------------------------------------------------------

/** One plane of a picture or of audio: `bytes` per row, `rows` rows. */
export interface PlaneShape {
  bytes: number;
  rows: number;
}

/** The planes of a picture in a WebCodecs VideoPixelFormat; null for a format it does not have. */
export function framePlanes(format: string, width: number, height: number): PlaneShape[] | null {
  if (format === 'NV12') {
    return [
      { bytes: width, rows: height },
      { bytes: 2 * Math.ceil(width / 2), rows: Math.ceil(height / 2) },
    ];
  }
  if (/^(RGBA|RGBX|BGRA|BGRX)$/.test(format)) return [{ bytes: 4 * width, rows: height }];
  const m = /^I(420|422|444)(A?)(P1[02])?$/.exec(format);
  if (!m) return null;
  const bps = m[3] ? 2 : 1;
  const cw = m[1] === '444' ? width : Math.ceil(width / 2);
  const ch = m[1] === '420' ? Math.ceil(height / 2) : height;
  const planes = [
    { bytes: width * bps, rows: height },
    { bytes: cw * bps, rows: ch },
    { bytes: cw * bps, rows: ch },
  ];
  if (m[2]) planes.push({ bytes: width * bps, rows: height });
  return planes;
}

const SAMPLE_BYTES: Record<string, number> = { u8: 1, s16: 2, s32: 4, f32: 4 };

/** The planes of audio in a WebCodecs AudioSampleFormat; null for a format it does not have. */
export function audioPlanes(format: string, channels: number, frames: number): PlaneShape[] | null {
  const planar = format.endsWith('-planar');
  const bps = SAMPLE_BYTES[planar ? format.slice(0, -7) : format];
  if (!bps) return null;
  if (!planar) return [{ bytes: frames * channels * bps, rows: 1 }];
  return Array.from({ length: channels }, () => ({ bytes: frames * bps, rows: 1 }));
}

/** The planes an output takes in `format` (its own when null). */
export function outputPlanes(info: OutputInfo, format: string | null): PlaneShape[] {
  let shapes: PlaneShape[] | null = null;
  if (info.type === 'packet') shapes = [{ bytes: info.size ?? 0, rows: 1 }];
  else if (info.type === 'video') shapes = framePlanes(format ?? info.format ?? '', info.width ?? 0, info.height ?? 0);
  else shapes = audioPlanes(format ?? info.format ?? '', info.channels ?? 0, info.frames ?? 0);
  if (!shapes) throw new KError(format ? E.INVAL : E.OPNOTSUPP);
  return shapes;
}

// --- configuration ---------------------------------------------------------------

type ValueType = 'n' | 's' | 'b';

/** The WebCodecs configuration members a session takes, by kind. Dotted names are nested dictionaries. */
const CONFIG_KEYS: Record<CodecKind, Record<string, ValueType>> = {
  'video-encoder': {
    codec: 's', width: 'n', height: 'n', displayWidth: 'n', displayHeight: 'n', bitrate: 'n', framerate: 'n',
    hardwareAcceleration: 's', alpha: 's', scalabilityMode: 's', bitrateMode: 's', latencyMode: 's',
    contentHint: 's', 'avc.format': 's', 'hevc.format': 's',
  },
  'video-decoder': {
    codec: 's', codedWidth: 'n', codedHeight: 'n', displayAspectWidth: 'n', displayAspectHeight: 'n',
    hardwareAcceleration: 's', optimizeForLatency: 'b',
  },
  'audio-encoder': {
    codec: 's', sampleRate: 'n', numberOfChannels: 'n', bitrate: 'n', bitrateMode: 's', 'opus.format': 's',
    'opus.signal': 's', 'opus.application': 's', 'opus.frameDuration': 'n', 'opus.complexity': 'n',
    'opus.packetlossperc': 'n', 'opus.useinbandfec': 'b', 'opus.usedtx': 'b', 'aac.format': 's',
    'flac.blockSize': 'n', 'flac.compressLevel': 'n',
  },
  'audio-decoder': { codec: 's', sampleRate: 'n', numberOfChannels: 'n' },
};

/** "codec=vp8 width=640 height=480 avc.format=annexb" (spaces, newlines or ';' between) as a configuration. */
export function parseConfig(kind: CodecKind, text: string): CodecConfig {
  const keys = CONFIG_KEYS[kind];
  const config: CodecConfig = {};
  for (const item of text.split(/[\s;]+/)) {
    if (!item) continue;
    const eq = item.indexOf('=');
    const key = eq > 0 ? item.slice(0, eq) : '';
    const raw = item.slice(eq + 1);
    const type = keys[key];
    if (!type || !raw) throw new KError(E.INVAL, `webcodecs: ${item}`);
    let value: KValue = raw;
    if (type === 'n') {
      value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new KError(E.INVAL, `webcodecs: ${item}`);
    } else if (type === 'b') {
      if (raw !== 'true' && raw !== 'false') throw new KError(E.INVAL, `webcodecs: ${item}`);
      value = raw === 'true';
    }
    const path = key.split('.');
    let at = config;
    for (const p of path.slice(0, -1)) at = (at[p] ??= {}) as CodecConfig;
    at[path[path.length - 1]] = value;
  }
  if (typeof config.codec !== 'string') throw new KError(E.INVAL, 'webcodecs: no codec');
  return config;
}

// --- the device -------------------------------------------------------------------

/** Misc character device, minor from the range Linux leaves for local use. */
export const DEV_WEBCODECS = makedev(10, 240);

/** Inputs the codec may hold before senders wait... */
const IN_LIMIT = 8;
/** ...and outputs that may wait to be received. Decoders stall when too many frames are held. */
const OUT_LIMIT = 8;
/** Open sessions per box: each one may hold a codec, perhaps a hardware one, of the page. */
const MAX_SESSIONS = 32;

type State = 'new' | 'configuring' | 'configured' | 'draining' | 'error' | 'closed';

/** The end-of-stream marker in the output queue. */
const EOS = null;

/**
 * Memories with a copy into them in flight: none may be reused for another
 * process before it lands (MemoryPool, Mm.reusable), even if the process
 * dies meanwhile. The count is per memory; `was` is what the flag said.
 */
const copying = new WeakMap<Mm, { n: number; was: boolean }>();

async function copyingInto(task: Task, copy: Promise<void>): Promise<void> {
  const proc = task.proc;
  const mm = proc.mm;
  if (!mm) return copy;
  let entry = copying.get(mm);
  if (!entry) {
    entry = { n: 0, was: mm.reusable };
    copying.set(mm, entry);
    mm.reusable = false;
  }
  entry.n++;
  try {
    await copy;
  } finally {
    if (--entry.n === 0) {
      copying.delete(mm);
      // Still this process's memory: reusable as before. Retired meanwhile: it stays unreusable.
      if (proc.mm === mm) mm.reusable = entry.was;
    }
  }
}

/** The calling process's memory, and the ranges it names checked against it. */
function memoryOf(task: Task): Uint8Array {
  const memory = task.proc.memory;
  if (!memory) throw new KError(E.FAULT);
  return new Uint8Array(memory.buffer);
}

const int = (v: KValue, min = 0): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) throw new KError(E.INVAL);
  return v;
};

function planesFrom(v: KValue, mem: Uint8Array): Plane[] {
  if (!Array.isArray(v)) return [];
  return v.map((p) => {
    const o = p as Record<string, KValue>;
    const plane = { addr: int(o.addr), stride: int(o.stride ?? 0), size: int(o.size) };
    if (plane.addr + plane.size > mem.byteLength) throw new KError(E.FAULT);
    return plane;
  });
}

/** Whether `planes` hold `shapes`: rows of `bytes` each, `stride` apart. */
function fits(planes: Plane[], shapes: PlaneShape[]): boolean {
  if (planes.length < shapes.length) return false;
  return shapes.every((s, i) => {
    const p = planes[i];
    const stride = s.rows > 1 ? p.stride : s.bytes;
    return stride >= s.bytes && p.size >= stride * (s.rows - 1) + s.bytes;
  });
}

/** What a host's exception means to the program. */
function hostError(err: unknown): KError {
  if (err instanceof KError) return err;
  const name = (err as { name?: string })?.name;
  const message = String((err as Error)?.message ?? err);
  if (name === 'DataError') return new KError(E.BADMSG, message);
  if (name === 'TypeError' || name === 'RangeError') return new KError(E.INVAL, message);
  if (name === 'NotSupportedError') return new KError(E.OPNOTSUPP, message);
  return new KError(E.IO, message);
}

export class CodecSession extends File {
  private readonly host: CodecHost;
  private readonly onRelease: () => void;
  private kind: CodecKind | null = null;
  private config: CodecConfig | null = null;
  private codec: HostCodec | null = null;
  private state: State = 'new';
  private error = '';
  private readonly outputs: (HostOutput | typeof EOS)[] = [];
  /** The latest decoder configuration from the encoder; `fresh` until a packet has carried it out. */
  private decoderConfig: { codec: string; description?: Uint8Array } | null = null;
  private fresh = false;
  /** Woken whenever the queues or the state change: senders, receivers and poll() wait here. */
  readonly wait = new WaitQueue();

  constructor(host: CodecHost, onRelease: () => void) {
    super(O_RDWR);
    this.host = host;
    this.onRelease = onRelease;
  }

  ioctl(task: Task | null, request: number, arg: KValue): KValue | Promise<KValue> {
    if (!task) throw new KError(E.NOTTY);
    const a = (arg ?? {}) as Record<string, KValue>;
    switch (request) {
      case WC.CONFIGURE:
        return this.configure(a);
      case WC.SEND:
        return this.send(task, a);
      case WC.RECV:
        return this.recv(task, a);
      case WC.FLUSH:
        return this.flush();
      case WC.RESET:
        return this.reset();
      case WC.STATUS:
        return this.status();
      default:
        throw new KError(E.NOTTY);
    }
  }

  // --- configuration ---------------------------------------------------------------

  private async configure(a: Record<string, KValue>): Promise<KValue> {
    const kind = WC_KINDS.find((k) => k === a.kind);
    if (!kind || typeof a.config !== 'string') throw new KError(E.INVAL);
    const config = parseConfig(kind, a.config);
    if (a.description instanceof Uint8Array && a.description.byteLength > 0) config.description = a.description.slice();
    const unsupported = (): KError => new KError(E.OPNOTSUPP, `webcodecs: ${config.codec} is not supported here`);
    if (a.query) {
      if (!(await this.supported(kind, config))) throw unsupported();
      return 0;
    }
    if (this.kind && this.kind !== kind) throw new KError(E.INVAL, 'webcodecs: a session keeps its kind');
    if (this.state === 'configuring' || this.state === 'draining') throw new KError(E.BUSY);
    if (this.state === 'closed') throw new KError(E.BADF);
    const before = this.state;
    this.state = 'configuring';
    let ok = false;
    try {
      ok = await this.supported(kind, config);
    } finally {
      if (this.state === 'configuring') this.state = before;
    }
    if (this.closed()) throw new KError(E.BADF);
    if (!ok) throw unsupported();
    try {
      // Reconfiguring a working codec keeps its queue (new extradata, bitrate); otherwise a new one.
      if (this.codec && this.state === 'configured') this.codec.configure(config);
      else this.start(kind, config);
    } catch (err) {
      throw hostError(err);
    }
    this.kind = kind;
    this.config = config;
    return 0;
  }

  private async supported(kind: CodecKind, config: CodecConfig): Promise<boolean> {
    try {
      return await this.host.supported(kind, config);
    } catch (err) {
      throw hostError(err);
    }
  }

  /** A codec for `config`, whose outputs and errors count only while it is the session's. */
  private start(kind: CodecKind, config: CodecConfig): void {
    this.codec?.close();
    this.codec = null;
    let codec: HostCodec | null = null;
    const live = (): boolean => codec !== null && this.codec === codec;
    codec = this.host.open(kind, config, {
      output: (out) => {
        // Audio with no frames carries nothing (Firefox's Vorbis decoder starts with one): not an output.
        if (!live() || (out.info.type === 'audio' && out.info.frames === 0)) return out.close();
        if (out.decoderConfig) {
          this.decoderConfig = out.decoderConfig;
          this.fresh = true;
        }
        this.outputs.push(out);
        this.wait.wake();
      },
      error: (message) => {
        if (live()) this.fail(message);
      },
      dequeue: () => {
        if (live()) this.wait.wake();
      },
    });
    this.codec = codec;
    this.state = 'configured';
    this.error = '';
  }

  /** Whether the session was released (states change while a call waits). */
  private closed(): boolean {
    return this.state === 'closed';
  }

  private fail(message: string): void {
    this.state = 'error';
    this.error = message;
    this.codec?.close();
    this.codec = null;
    this.wait.wake();
  }

  /** The codec of a session that can take inputs now, or why it cannot. */
  private ready(): HostCodec {
    switch (this.state) {
      case 'new':
        throw new KError(E.INVAL, 'webcodecs: not configured');
      case 'configuring':
      case 'draining':
        throw new KError(E.BUSY);
      case 'error':
        throw new KError(E.IO, this.error);
      case 'closed':
        throw new KError(E.BADF);
    }
    return this.codec!;
  }

  private hasRoom(): boolean {
    return this.state === 'configured' && this.codec!.queueSize < IN_LIMIT && this.outputs.length < OUT_LIMIT;
  }

  /** Sleeps until `ready()` holds or the timeout (ms, -1 for ever) runs out: EAGAIN then. */
  private async waitFor(task: Task, ready: () => boolean, timeout: number): Promise<void> {
    const deadline = timeout < 0 ? Infinity : performance.now() + timeout;
    while (!ready()) {
      const left = deadline - performance.now();
      if (left <= 0) throw new KError(E.AGAIN);
      await sleepOn(task, this.wait, Number.isFinite(left) ? left : undefined);
    }
  }

  private timeout(a: Record<string, KValue>): number {
    if (this.nonblock) return 0;
    return typeof a.timeout === 'number' && a.timeout >= 0 ? a.timeout : -1;
  }

  // --- inputs -----------------------------------------------------------------------

  private async send(task: Task, a: Record<string, KValue>): Promise<KValue> {
    this.ready();
    // A new input ends the drained state: the end-of-stream marker has served its purpose.
    for (let i = this.outputs.indexOf(EOS); i >= 0; i = this.outputs.indexOf(EOS)) this.outputs.splice(i, 1);
    await this.waitFor(task, () => this.state !== 'configured' || this.hasRoom(), this.timeout(a));
    const codec = this.ready();
    const mem = memoryOf(task);
    const input = this.input(a, mem);
    try {
      codec.send(input, mem);
    } catch (err) {
      throw hostError(err);
    }
    return 0;
  }

  /** The input `a` describes, for this session's kind, its ranges checked. */
  private input(a: Record<string, KValue>, mem: Uint8Array): HostInput {
    const planes = planesFrom(a.planes, mem);
    const timestamp = typeof a.timestamp === 'number' ? a.timestamp : 0;
    const duration = typeof a.duration === 'number' ? a.duration : 0;
    const key = !!a.key;
    switch (this.kind) {
      case 'video-encoder': {
        const format = String(a.format ?? '');
        const width = int(a.width, 1);
        const height = int(a.height, 1);
        const codedWidth = Math.max(width, int(a.codedWidth ?? 0));
        const codedHeight = Math.max(height, int(a.codedHeight ?? 0));
        const shapes = framePlanes(format, codedWidth, codedHeight);
        if (!shapes || !fits(planes, shapes)) throw new KError(E.INVAL, 'webcodecs: planes do not hold the picture');
        return {
          type: 'video', format, width, height, codedWidth, codedHeight, timestamp, duration, key, planes,
          displayWidth: typeof a.displayWidth === 'number' && a.displayWidth > 0 ? a.displayWidth : undefined,
          displayHeight: typeof a.displayHeight === 'number' && a.displayHeight > 0 ? a.displayHeight : undefined,
          quantizer: typeof a.quantizer === 'number' && a.quantizer >= 0 ? a.quantizer : undefined,
          colorSpace: a.colorSpace && typeof a.colorSpace === 'object' ? (a.colorSpace as CodecConfig) : undefined,
        };
      }
      case 'audio-encoder': {
        const format = String(a.format ?? '');
        const channels = int(a.channels, 1);
        const frames = int(a.frames, 1);
        const shapes = audioPlanes(format, channels, frames);
        if (!shapes || !fits(planes, shapes)) throw new KError(E.INVAL, 'webcodecs: planes do not hold the audio');
        return { type: 'audio', format, sampleRate: int(a.sampleRate, 1), channels, frames, timestamp, planes };
      }
      default: {
        if (planes.length < 1) throw new KError(E.INVAL, 'webcodecs: no packet');
        return { type: 'packet', key, timestamp, duration, data: planes[0] };
      }
    }
  }

  // --- outputs ----------------------------------------------------------------------

  private async recv(task: Task, a: Record<string, KValue>): Promise<KValue> {
    if (this.state === 'new' || this.state === 'configuring') throw new KError(E.INVAL, 'webcodecs: not configured');
    await this.waitFor(task, () => this.outputs.length > 0 || this.state === 'error' || this.state === 'closed', this.timeout(a));
    if (this.state === 'closed') throw new KError(E.BADF);
    if (this.outputs.length === 0) throw new KError(E.IO, this.error);
    const head = this.outputs[0];
    // The marker stays until the next input or reset: draining ends there however often it is asked.
    if (head === EOS) return { type: 'eos', timestamp: 0, duration: 0, copied: false };
    // Asking for the output's own format is not a conversion (and the host may refuse that one).
    const format = typeof a.format === 'string' && a.format && a.format !== head.info.format ? a.format : null;
    const shapes = outputPlanes(head.info, format);
    const size = shapes.reduce((n, s) => n + s.bytes * s.rows, 0);
    const config = head.decoderConfig !== undefined && this.fresh;
    const info = { ...head.info, size, config } as Record<string, KValue>;
    const mem = memoryOf(task);
    const planes = planesFrom(a.planes, mem);
    if (!fits(planes, shapes)) return { ...info, copied: false };
    this.outputs.shift();
    if (config) this.fresh = false;
    this.wait.wake();
    try {
      const copy = head.copyTo(mem, planes, format);
      if (copy) await copyingInto(task, copy);
    } catch (err) {
      if (this.closed()) head.close();
      else this.outputs.unshift(head);
      throw hostError(err);
    }
    head.close();
    return { ...info, copied: true };
  }

  // --- control ----------------------------------------------------------------------

  private flush(): KValue {
    const codec = this.ready();
    this.state = 'draining';
    codec.flush().then(
      () => {
        if (this.codec !== codec || this.state !== 'draining') return;
        this.outputs.push(EOS);
        this.state = 'configured';
        this.wait.wake();
      },
      (err) => {
        if (this.codec === codec && this.state === 'draining') this.fail(String((err as Error)?.message ?? err));
      },
    );
    return 0;
  }

  private reset(): KValue {
    if (this.state === 'closed') throw new KError(E.BADF);
    if (this.state === 'configuring') throw new KError(E.BUSY);
    this.dropOutputs();
    if (!this.kind || !this.config) return 0;
    try {
      this.start(this.kind, this.config);
    } catch (err) {
      this.fail(String((err as Error)?.message ?? err));
      throw hostError(err);
    }
    this.wait.wake();
    return 0;
  }

  private status(): KValue {
    return {
      kind: this.kind,
      state: this.state,
      inQueue: this.codec?.queueSize ?? 0,
      outQueue: this.outputs.filter((o) => o !== EOS).length,
      codec: this.decoderConfig?.codec ?? '',
      description: this.decoderConfig?.description ?? null,
      error: this.error,
    };
  }

  private dropOutputs(): void {
    for (const out of this.outputs.splice(0)) out?.close();
  }

  poll(): number {
    let mask = 0;
    if (this.outputs.length > 0) mask |= POLLIN;
    if (this.state === 'error') mask |= POLLIN | POLLERR;
    if (this.state === 'configured' && this.hasRoom()) mask |= POLLOUT;
    return mask;
  }

  pollQueues(): WaitQueue[] {
    return [this.wait];
  }

  protected release(): void {
    this.state = 'closed';
    this.codec?.close();
    this.codec = null;
    this.dropOutputs();
    this.wait.wake();
    this.onRelease();
  }

  protected anonName(): string {
    return 'webcodecs';
  }
}

/** Creates /dev/webcodecs when the host has codecs. */
export function installWebCodecs(k: Kernel): void {
  const host = k.platform.webcodecs;
  if (!host) return;
  let open = 0;
  k.devfs.root.mknod('webcodecs', S_IFCHR | 0o666, DEV_WEBCODECS, k.hostCred);
  k.devices.set(DEV_WEBCODECS, () => {
    if (open >= MAX_SESSIONS) throw new KError(E.BUSY, 'webcodecs: too many sessions');
    open++;
    return new CodecSession(host, () => open--);
  });
}
