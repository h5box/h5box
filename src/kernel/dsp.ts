// /dev/dsp: the Open Sound System's playback device as Linux has it (docs/audio.md), for programs that play sound
// without being changed (SDL3, FFmpeg's oss output). Each open file plays its own stream: at the first write the
// kernel lays out a ring (audio/ring.ts) for the format, channels and rate the program set, and asks the host for
// something to play it (Platform.requestAudio: the page's or the frame document's audio.js, an AudioWorklet in an
// AudioContext at the stream's rate). Writes copy the samples into the ring once and block while it is full; the
// worklet takes them off each render quantum. While it does not run (the browser waits for a user's gesture, or
// the page has not answered yet), the kernel takes them off at the stream's rate itself, so programs keep time.
// Several streams at once are several contexts, which the browser mixes. Playback only: opening it to read fails.

import { O_ACCMODE, O_NONBLOCK, O_RDONLY, POLLOUT, POLLWRNORM, S_IFCHR } from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { CH_DSP } from '../shared/channel.ts';
import { E, KError } from '../shared/errno.ts';
import {
  AFMT_QUERY,
  AFMT_S16_LE,
  AFMT_U8,
  DSP_CAPS,
  OSS_WRITE,
  PCM_ENABLE_OUTPUT,
  SNDCTL,
  type BufInfo,
  type CountInfo,
} from '../shared/oss.ts';
import { createRing, DRAIN, KERNEL, OWNER, PAUSE, PLAY, QUANTA, READ, STATE, STOP, UNDERRUNS, WRITE, type Ring } from '../audio/ring.ts';
import type { FromSink, ToSink } from '../audio/protocol.ts';
import { makedev } from './devices.ts';
import { File } from './fs/file.ts';
import type { Kernel } from './kernel.ts';
import type { Process, Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

export const DEV_DSP = makedev(14, 3);

/** The rates an AudioContext takes in every browser (the Web Audio API requires 8000 to 96000 Hz). */
export const MIN_RATE = 8000;
export const MAX_RATE = 96000;
/** Fragment sizes (SNDCTL_DSP_SETFRAGMENT), bytes. */
const MIN_FRAGMENT = 256;
const MAX_FRAGMENT = 32768;
/** Without SNDCTL_DSP_SETFRAGMENT: fragments of about this long, and a buffer of about this long. */
const DEFAULT_FRAGMENT_MS = 20;
const DEFAULT_BUFFER_MS = 200;
/** The least a stream buffers, whatever it asks: less runs dry under load (docs/audio.md, "缓冲"). */
export const MIN_BUFFER_MS = 80;
/** The most. */
const MAX_BUFFER_BYTES = 1 << 20;
/** Files open for writing at once: a stream and an AudioContext each. */
export const MAX_STREAMS = 8;
/** How long the host may take to let go of a stream that ended before the kernel forgets it. */
const END_MS = 5000;
/** How long the host may take to say whether a new stream plays: until then the samples wait in the ring. */
const START_MS = 3000;

/** The box's sound, as the embedder sees it (box.audio). */
export type AudioState = 'unavailable' | 'idle' | 'waiting' | 'playing';

export interface AudioStreamInfo {
  /** The process that last wrote to it or set it. */
  pid: number;
  rate: number;
  channels: number;
  format: 'u8' | 's16le';
  /** Bytes it buffers, and holds now. */
  bufferBytes: number;
  queuedBytes: number;
  /** Times the ring ran dry while it played. */
  underruns: number;
  /** Render quanta (128 frames) the worklet has played of it. */
  quanta: number;
  /**
   * The browser lets it play (false: held for a gesture; null: the host has not said yet). Said as its context runs,
   * which can be a moment before the worklet is in place: the samples wait in the ring meanwhile.
   */
  running: boolean | null;
  /** From the ring to the output, ms, as the host reports it. */
  latencyMs: number;
}

export interface AudioInfo {
  state: AudioState;
  volume: number;
  muted: boolean;
  streams: AudioStreamInfo[];
}

/** How a stream lays out its buffer. */
interface Layout {
  rate: number;
  channels: number;
  format: number;
  fragment: number;
  fragments: number;
  /** Bytes a second. */
  byteRate: number;
}

/** A frame's bytes. */
const frameBytes = (l: Pick<Layout, 'format' | 'channels'>): number => (l.format === AFMT_S16_LE ? 2 : 1) * l.channels;

/** The buffer `format`, `channels`, `rate` and SNDCTL_DSP_SETFRAGMENT's `request` (0: none) give. */
export function layout(format: number, channels: number, rate: number, request: number): Layout {
  const byteRate = rate * frameBytes({ format, channels });
  const pow2 = (n: number): number => 2 ** Math.round(Math.log2(Math.max(n, 1)));
  const clampFragment = (n: number): number => Math.min(MAX_FRAGMENT, Math.max(MIN_FRAGMENT, n));
  let fragment: number;
  let fragments: number;
  if (request) {
    fragment = clampFragment(2 ** Math.min(request & 0xffff, 16));
    const max = request >>> 16;
    fragments = max && max < 0x7fff ? max : Math.round((DEFAULT_BUFFER_MS * byteRate) / 1000 / fragment);
  } else {
    fragment = clampFragment(pow2((DEFAULT_FRAGMENT_MS * byteRate) / 1000));
    fragments = Math.round((DEFAULT_BUFFER_MS * byteRate) / 1000 / fragment);
  }
  fragments = Math.max(fragments, 2, Math.ceil((MIN_BUFFER_MS * byteRate) / 1000 / fragment));
  fragments = Math.min(fragments, Math.max(2, Math.floor(MAX_BUFFER_BYTES / fragment)));
  return { rate, channels, format, fragment, fragments, byteRate };
}

/** A stream: a ring, and the host's side of it. */
class Stream {
  readonly ring: Ring;
  readonly l: Layout;
  readonly bufferBytes: number;
  readonly frame: number;
  private readonly port: MessagePort | null;
  private readonly audio: Audio;
  pid: number;
  running: boolean | null = null;
  error: string | null = null;
  /** Seconds from the ring to the output. */
  latency = 0;
  ended = false;
  /** Writers and pollers wait here: woken as room comes (wakeFor()) and when the stream ends. */
  readonly waiters: WaitQueue;
  /** When the kernel last took samples off (performance.now()): it takes off what has played since. */
  private clock = performance.now();
  private readonly born = performance.now();
  private endTimer: ReturnType<typeof setTimeout> | null = null;
  private roomTimer: ReturnType<typeof setTimeout> | null = null;
  /** GETOPTR's last `bytes`, for its `blocks`. */
  lastPtr = 0;

  constructor(audio: Audio, l: Layout, pid: number, waiters: WaitQueue, request: ((port: MessagePort) => void) | null) {
    this.audio = audio;
    this.l = l;
    this.pid = pid;
    this.waiters = waiters;
    this.frame = frameBytes(l);
    this.bufferBytes = l.fragment * l.fragments;
    this.ring = createRing(this.bufferBytes, l.format, l.channels);
    if (!request) {
      this.port = null;
      return;
    }
    const ch = new MessageChannel();
    this.port = ch.port1;
    this.port.onmessage = (ev: MessageEvent<FromSink>) => this.heard(ev.data);
    this.post({ type: 'start', ring: this.ring.sab, rate: l.rate, gain: audio.gain() });
    request(ch.port2);
  }

  post(m: ToSink): void {
    this.port?.postMessage(m);
  }

  private heard(m: FromSink): void {
    if (m.type === 'state') {
      this.running = m.running;
      this.latency = Number.isFinite(m.latency) ? Math.max(0, m.latency) : 0;
      this.error = typeof m.error === 'string' ? m.error : null;
      this.audio.changed();
    } else if (m.type === 'ended') this.forget();
  }

  /**
   * Bytes queued, after the kernel took off what would have played while the host does not play (it said so, or has
   * said nothing for START_MS): the samples are lost, as on a muted device, and the program keeps time.
   */
  queued(): number {
    const h = this.ring.h;
    const now = performance.now();
    const state = Atomics.load(h, STATE);
    const held = this.running === false || (this.running === null && now - this.born > START_MS);
    if (held && Atomics.load(h, OWNER) === KERNEL && (state === PLAY || state === DRAIN)) {
      const r = this.ring.taken();
      const queued = this.ring.queued();
      const due = Math.floor(((now - this.clock) * this.l.byteRate) / 1000 / this.frame) * this.frame;
      const take = Math.min(due, queued - (queued % this.frame));
      if (take > 0 && this.ring.advance(r, take)) this.clock += (take * 1000) / this.l.byteRate;
      // Nothing left to play: the device idles, time does not pile up.
      if (take === queued - (queued % this.frame)) this.clock = now;
    } else this.clock = now;
    return this.ring.queued();
  }

  /** Bytes that can be written now. */
  free(): number {
    return this.bufferBytes - this.queued();
  }

  /** Milliseconds until `bytes` more are free at the stream's rate (at least 1). */
  msFor(bytes: number): number {
    const missing = bytes - this.free();
    return Math.max(1, Math.ceil((missing * 1000) / this.l.byteRate));
  }

  /** Wakes the room's waiters (pollers) once `bytes` should be free. */
  wakeFor(bytes: number): void {
    if (this.roomTimer !== null || this.ended) return;
    this.roomTimer = setTimeout(() => {
      this.roomTimer = null;
      this.waiters.wake();
    }, this.msFor(bytes));
  }

  /** Underruns the worklet counted. */
  underruns(): number {
    return Atomics.load(this.ring.h, UNDERRUNS);
  }

  /** Ends the stream: what is queued plays out (`drain`), or stops at once. The host lets go when done. */
  end(drain: boolean): void {
    if (this.ended) return;
    this.ended = true;
    if (this.roomTimer !== null) clearTimeout(this.roomTimer);
    this.roomTimer = null;
    Atomics.store(this.ring.h, STATE, drain ? DRAIN : STOP);
    this.waiters.wake();
    if (!this.port) return this.forget();
    this.post({ type: 'end' });
    this.endTimer = setTimeout(() => this.forget(), END_MS + (drain ? (this.ring.queued() * 1000) / this.l.byteRate : 0));
    this.audio.changed();
  }

  /** The host let go (or took too long): the stream is gone. */
  forget(): void {
    if (this.endTimer !== null) clearTimeout(this.endTimer);
    this.endTimer = null;
    if (this.port) {
      this.port.onmessage = null;
      this.port.close();
    }
    this.audio.streams.delete(this);
    this.audio.changed();
  }

  info(): AudioStreamInfo {
    return {
      pid: this.pid,
      rate: this.l.rate,
      channels: this.l.channels,
      format: this.l.format === AFMT_S16_LE ? 's16le' : 'u8',
      bufferBytes: this.bufferBytes,
      queuedBytes: this.ring.queued(),
      underruns: this.underruns(),
      quanta: Atomics.load(this.ring.h, QUANTA),
      running: this.running,
      latencyMs: Math.round(this.latency * 10000) / 10,
    };
  }
}

/** The kernel's sound: its streams, the box's volume, and what the embedder hears of them. */
export class Audio {
  readonly streams = new Set<Stream>();
  /** The host's way to play a stream (Platform.requestAudio): none, no sound (open() fails with ENODEV). */
  readonly request: ((port: MessagePort) => void) | null;
  volume = 1;
  muted = false;
  /** Files open for writing. */
  open = 0;
  /** Hears each new state (KernelService: ServiceEvent 'audio'). */
  onChange: ((state: AudioState) => void) | null = null;
  private last: AudioState;

  constructor(request: ((port: MessagePort) => void) | null) {
    this.request = request;
    this.last = this.state();
  }

  gain(): number {
    return this.muted ? 0 : this.volume;
  }

  state(): AudioState {
    if (!this.request) return 'unavailable';
    // A stream counts once its host has said whether it plays (until then, no flash of 'playing' before 'waiting'),
    // and until the host has let go of it: one that was closed plays out what it had.
    const live = [...this.streams].filter((s) => s.error === null && s.running !== null);
    if (live.some((s) => !s.running)) return 'waiting';
    return live.length ? 'playing' : 'idle';
  }

  changed(): void {
    const s = this.state();
    if (s === this.last) return;
    this.last = s;
    this.onChange?.(s);
  }

  info(): AudioInfo {
    return { state: this.state(), volume: this.volume, muted: this.muted, streams: [...this.streams].map((s) => s.info()) };
  }

  /** The embedder asks for the sound (box.audio.resume()): what holds it for a gesture is asked to resume. */
  resume(): void {
    for (const s of this.streams) s.post({ type: 'resume' });
  }

  setGain(volume: number, muted: boolean): void {
    if (!(volume >= 0 && volume <= 1)) throw new KError(E.INVAL, `audio: the volume is from 0 to 1, not ${volume}`);
    this.volume = volume;
    this.muted = muted;
    for (const s of this.streams) s.post({ type: 'gain', gain: this.gain() });
  }

  start(l: Layout, pid: number, waiters: WaitQueue): Stream {
    const s = new Stream(this, l, pid, waiters, this.request);
    this.streams.add(s);
    this.changed();
    return s;
  }

  /** The kernel stops: every stream stops, and the ports go. */
  stop(): void {
    for (const s of [...this.streams]) {
      s.end(false);
      s.forget();
    }
  }
}

/** WIFSIGNALED. */
const signaled = (status: number): boolean => (status & 0x7f) !== 0 && (status & 0x7f) !== 0x7f;

/** An open /dev/dsp. */
class DspFile extends File {
  private readonly audio: Audio;
  /** As OSS starts: 8-bit unsigned, mono, 8 kHz. */
  private format = AFMT_U8;
  private channels = 1;
  private rate = MIN_RATE;
  private fragmentRequest = 0;
  private trigger = true;
  private stream: Stream | null = null;
  /** The process that last used it: if it was killed, its stream stops at close instead of playing out. */
  private owner: Process | null;
  private readonly waiters = new WaitQueue();

  constructor(audio: Audio, flags: number, task: Task | null) {
    super(flags);
    this.audio = audio;
    this.owner = task?.proc ?? null;
    audio.open++;
  }

  private layout(): Layout {
    return this.stream?.l ?? layout(this.format, this.channels, this.rate, this.fragmentRequest);
  }

  /** The stream, started at the first write. */
  private playing(task: Task | null): Stream {
    if (this.stream && !this.stream.ended) return this.stream;
    this.stream = this.audio.start(this.layout(), task?.proc.pid ?? 0, this.waiters);
    if (!this.trigger) Atomics.store(this.stream.ring.h, STATE, PAUSE);
    return this.stream;
  }

  /** A setting changed: a stream started with the old one stops (as Linux drops what it had), the next write starts anew. */
  private reset(): void {
    this.stream?.end(false);
    this.stream = null;
  }

  write(task: Task | null, data: Uint8Array): number | Promise<number> {
    // Through the channel: the process side writes here with OSS_WRITE from now on (runtime/wali/oss.ts).
    if (task?.server) task.server.channel.hdr[CH_DSP] = 1;
    return this.play(task, data.byteLength, (from, to) => data.subarray(from, to));
  }

  /**
   * Writes `total` bytes that `bytes(from, to)` gives: at once if they fit (no promise: the call answers without
   * waiting for a later turn of the kernel), else as room comes (bytes() again after each wait: they may have moved).
   */
  private play(task: Task | null, total: number, bytes: (from: number, to: number) => Uint8Array): number | Promise<number> {
    if (!this.writable) throw new KError(E.BADF);
    if (task) this.owner = task.proc;
    const done = this.put(task, total, 0, bytes);
    if (done === total) return done;
    if (this.nonblock) {
      if (done > 0) return done;
      throw new KError(E.AGAIN);
    }
    return this.playLater(task, total, done, bytes);
  }

  /** Puts in what fits of bytes [done, total): how far that got. */
  private put(task: Task | null, total: number, done: number, bytes: (from: number, to: number) => Uint8Array): number {
    if (total === done) return done;
    const s = this.playing(task);
    const n = Math.min(s.free(), total - done);
    if (n > 0) s.ring.put(bytes(done, done + n));
    return done + n;
  }

  private async playLater(task: Task | null, total: number, done: number, bytes: (from: number, to: number) => Uint8Array): Promise<number> {
    while (done < total) {
      try {
        await sleepOn(task, this.waiters, this.playing(task).msFor(Math.min(this.playing(task).l.fragment, total - done)));
      } catch (err) {
        if (done > 0) return done;
        throw err;
      }
      done = this.put(task, total, done, bytes);
    }
    return done;
  }

  /** SNDCTL_DSP_SYNC: until what is queued has played. */
  private async sync(task: Task | null): Promise<number> {
    for (;;) {
      const s = this.stream;
      if (!s || s.ended || s.queued() < s.frame) return 0;
      await sleepOn(task, this.waiters, s.msFor(s.bufferBytes));
    }
  }

  read(): Uint8Array {
    // Playback only: a file open for reading and writing reads nothing.
    throw new KError(this.readable ? E.INVAL : E.BADF);
  }

  ioctl(task: Task | null, request: number, arg: KValue): KValue | Promise<KValue> {
    if (task) this.owner = task.proc;
    const n = Number(arg ?? 0) | 0;
    const l = this.layout();
    const s = this.stream && !this.stream.ended ? this.stream : null;
    switch (request >>> 0) {
      case OSS_WRITE:
        return this.writeMemory(task, arg);
      case SNDCTL.DSP_RESET:
        if (s) Atomics.store(s.ring.h, READ, Atomics.load(s.ring.h, WRITE));
        this.waiters.wake();
        return 0;
      case SNDCTL.DSP_SYNC:
        return this.sync(task);
      case SNDCTL.DSP_POST:
        return 0;
      case SNDCTL.DSP_NONBLOCK:
        this.flags |= O_NONBLOCK;
        return 0;
      case SNDCTL.DSP_SETFMT:
        if (n !== AFMT_QUERY && (n === AFMT_U8 || n === AFMT_S16_LE) && n !== this.format) {
          this.format = n;
          this.reset();
        }
        return this.format;
      case SNDCTL.DSP_CHANNELS:
        if (n > 0) this.setChannels(Math.min(n, 2));
        return this.channels;
      case SNDCTL.DSP_STEREO:
        this.setChannels(n ? 2 : 1);
        return this.channels - 1;
      case SNDCTL.DSP_SPEED:
        if (n > 0) {
          const rate = Math.min(MAX_RATE, Math.max(MIN_RATE, n));
          if (rate !== this.rate) {
            this.rate = rate;
            this.reset();
          }
        }
        return this.rate;
      case SNDCTL.DSP_SETFRAGMENT:
        if (n !== this.fragmentRequest) {
          this.fragmentRequest = n;
          if (s) this.reset();
        }
        return n;
      case SNDCTL.DSP_GETBLKSIZE:
        return l.fragment;
      case SNDCTL.DSP_GETFMTS:
        return AFMT_U8 | AFMT_S16_LE;
      case SNDCTL.DSP_GETCAPS:
        return DSP_CAPS;
      case SNDCTL.DSP_GETTRIGGER:
        return this.trigger ? PCM_ENABLE_OUTPUT : 0;
      case SNDCTL.DSP_SETTRIGGER:
        // The input bit has no stream to start, as on Linux for a file without one.
        this.trigger = (n & PCM_ENABLE_OUTPUT) !== 0;
        if (s) Atomics.store(s.ring.h, STATE, this.trigger ? PLAY : PAUSE);
        return 0;
      case SNDCTL.PCM_READ_RATE:
        return this.rate;
      case SNDCTL.PCM_READ_BITS:
        return this.format === AFMT_S16_LE ? 16 : 8;
      case SNDCTL.PCM_READ_CHANNELS:
        return this.channels;
      case SNDCTL.DSP_GETOSPACE: {
        const bytes = s ? s.free() : l.fragment * l.fragments;
        if (s && bytes < l.fragment) s.wakeFor(l.fragment);
        return { fragments: Math.floor(bytes / l.fragment), fragstotal: l.fragments, fragsize: l.fragment, bytes } satisfies BufInfo as unknown as KValue;
      }
      case SNDCTL.DSP_GETODELAY: {
        if (!s) return 0;
        // What is queued, and what has left the ring but not the speakers.
        const delay = s.queued() + (s.running ? Math.round(s.latency * l.byteRate) : 0);
        return delay - (delay % s.frame);
      }
      case SNDCTL.DSP_GETOPTR: {
        if (!s) return { bytes: 0, blocks: 0, ptr: 0 } satisfies CountInfo as unknown as KValue;
        s.queued();
        const bytes = s.ring.taken();
        const blocks = Math.floor(((bytes - s.lastPtr) >>> 0) / l.fragment);
        s.lastPtr = bytes;
        return { bytes: bytes & 0x7fffffff, blocks, ptr: bytes % s.bufferBytes } satisfies CountInfo as unknown as KValue;
      }
      case SNDCTL.DSP_GETISPACE:
      case SNDCTL.DSP_GETIPTR:
      case SNDCTL.DSP_SETDUPLEX:
        // No recording (docs/audio.md).
        throw new KError(E.INVAL, 'dsp: playback only');
      default:
        throw new KError(E.NOTTY);
    }
  }

  private setChannels(channels: number): void {
    if (channels === this.channels) return;
    this.channels = channels;
    this.reset();
  }

  /** OSS_WRITE: `size` bytes at `addr` of the caller's memory, read where they are (shared/oss.ts). */
  private writeMemory(task: Task | null, arg: KValue): number | Promise<number> {
    const [addr, size] = Array.isArray(arg) ? (arg as number[]) : [];
    const memory = task?.proc.memory;
    if (!memory || !Number.isInteger(addr) || !Number.isInteger(size) || addr! < 0 || size! < 0) throw new KError(E.FAULT);
    if (addr! + size! > memory.buffer.byteLength) throw new KError(E.FAULT);
    // A fresh view each time: the memory may have grown during a wait.
    return this.play(task, size!, (from, to) => new Uint8Array(memory.buffer, addr! + from, to - from));
  }

  poll(): number {
    const s = this.stream && !this.stream.ended ? this.stream : null;
    if (!s) return POLLOUT | POLLWRNORM;
    if (s.free() >= s.l.fragment) return POLLOUT | POLLWRNORM;
    s.wakeFor(s.l.fragment);
    return 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.waiters];
  }

  protected release(): void {
    this.audio.open--;
    // A killed process's sound stops at once; otherwise what it wrote plays out (as close() drains on Linux, but
    // without making the closer wait). When the kernel stops, its processes are killed: their streams stop.
    const owner = this.owner;
    this.stream?.end(!(owner !== null && owner.state !== 'running' && signaled(owner.exitStatus)));
    this.stream = null;
  }

  protected anonName(): string {
    return 'dsp';
  }
}

/** Makes /dev/dsp; with no way to play on this host (Platform.requestAudio), opening it fails with ENODEV. */
export function installDsp(k: Kernel): Audio {
  const audio = new Audio(k.platform.requestAudio ?? null);
  k.devfs.root.mknod('dsp', S_IFCHR | 0o666, DEV_DSP, k.hostCred);
  k.devices.set(DEV_DSP, (_inode, flags, task) => {
    if (!audio.request) throw new KError(E.NODEV, 'dsp: no sound here (the host plays none)');
    // No recording: docs/audio.md.
    if ((flags & O_ACCMODE) === O_RDONLY) throw new KError(E.NODEV, 'dsp: playback only');
    if (audio.open >= MAX_STREAMS) throw new KError(E.BUSY, `dsp: ${MAX_STREAMS} open already`);
    return new DspFile(audio, flags, task);
  });
  return audio;
}
