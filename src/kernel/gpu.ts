// /dev/gpu: a process's way to its GPU worker (docs/gui.md OpenGL ES → WebGL 2 桥与命令环, src/gpu). The worker is the page's (or the frame
// document's): the kernel asks for one through the platform (Platform.requestGpu), with a port it keeps, and
// hands it the process's memory and, as its threads give them, their rings. Which process a worker serves is
// fixed when it starts: a child that inherits the descriptor (fork) gets one of its own when it asks; exec and
// exit end it. Until the worker says it no longer touches the memory, the memory is held (Mm.hold): no other
// process gets it from the pool.

import { O_RDWR, S_IFCHR } from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { GPU_API_GLES, GPU_API_WEBGPU, GPU_IOC_CONNECT, GPU_IOC_RING, type FromGpu, type ToGpu } from '../gpu/protocol.ts';
import { HEADER_BYTES, loseRing, MAGIC, RING_MAGIC, RING_VERSION, SIZE, validSize, VERSION } from '../gpu/ring.ts';
import { makedev } from './devices.ts';
import { File } from './fs/file.ts';
import type { Kernel } from './kernel.ts';
import type { Process, Task } from './task.ts';

export const DEV_GPU = makedev(10, 242);
/** How long a worker may take to start (it is loaded, and makes a WebGL context to see it can). */
const START_MS = 10_000;
/** How long a capture's GPU readback (mapAsync / readPixels) may take once the surface's frame has arrived. */
export const CAPTURE_READBACK_MS = 10_000;
/** Rings a process may have at once (one a live thread). */
const MAX_RINGS = 256;
/**
 * GPU workers a box may have at once. Each holds WebGL contexts, of which a page keeps few (Chromium 16 at once,
 * losing the oldest: the embedder's own among them when the box is on its page, not in a frame).
 */
const MAX_SESSIONS = 8;

/** How long connect() waits for a closing worker to report 'closed' before returning EBUSY (K18). */
const CLOSE_WAIT_MS = 100;

/** A process's GPU worker, as the kernel talks to it. */
export class GpuSession {
  readonly id: number;
  readonly proc: Process;
  private readonly memory: WebAssembly.Memory;
  private readonly port: MessagePort;
  /** A base for each ring given and not yet closed or given up (the worker says which): one place may be twice. */
  private readonly rings: number[] = [];
  /** Lets the memory go back to the pool (Mm.hold), once the worker is done with it. */
  private unhold: (() => void) | null;
  /** Called once the worker itself has finished ('closed' or 'unsupported'). */
  private onDone: (() => void) | null;
  readonly started: Promise<void>;
  /** It started (the worker has WebGL); or it said there is none here (`unsupported`). */
  ready = false;
  unsupported = false;
  private closed = false;
  private captures = new Map<number, { done: (r: { width: number; height: number; rgba: Uint8Array } | null) => void; extend: () => void }>();
  private nextCapture = 1;
  private readonly log: (message: string) => void;
  /**
   * The canvases handed on to the worker, by surface key, while the session lasts: Firefox 155 stops showing what
   * a worker draws on a canvas some seconds after the worker it came through lets go of it (a minimal prototype:
   * blank after 4 s, at once with garbage collected there; kept, it goes on).
   */
  readonly canvases = new Map<number, OffscreenCanvas>();

  constructor(
    id: number,
    proc: Process,
    port: MessagePort,
    native: boolean,
    api: number,
    log: (message: string) => void,
    onDone: (() => void) | null = null,
  ) {
    this.id = id;
    this.proc = proc;
    this.memory = proc.memory!;
    this.port = port;
    this.log = log;
    this.onDone = onDone;
    this.unhold = proc.mm!.hold();
    this.started = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new KError(E.NODEV, `gpu: the GPU worker did not start within ${START_MS / 1000} s`)), START_MS);
      port.onmessage = (ev: MessageEvent<FromGpu>) => {
        const m = ev.data;
        if (m.type === 'ready') {
          clearTimeout(timer);
          this.ready = true;
          resolve();
        } else if (m.type === 'unsupported') {
          clearTimeout(timer);
          // It kept nothing of the process's and closes itself right after posting this.
          this.unsupported = true;
          this.closed = true;
          this.unhold?.();
          this.unhold = null;
          this.port.close();
          this.finish();
          // Once a box and API: later processes are told at once (Gpu.unsupported).
          log(`gpu: ${m.reason}`);
          reject(new KError(E.NODEV, `gpu: ${m.reason}`));
        } else {
          if (m.type === 'closed') {
            clearTimeout(timer);
            reject(new KError(E.NODEV, 'gpu: the GPU worker closed before starting'));
          }
          this.heard(m);
        }
      };
    });
    // Not started: closed (a worker that never answered may still have the memory: it stays held).
    this.started.catch(() => this.close());
    this.post({ type: 'start', memory: this.memory, native, api });
  }

  private finish(): void {
    const done = this.onDone;
    this.onDone = null;
    done?.();
  }

  private post(m: ToGpu, transfer: Transferable[] = []): void {
    if (!this.closed || m.type === 'close') this.port.postMessage(m, transfer);
  }

  private heard(m: FromGpu): void {
    if (m.type === 'ring-error' || m.type === 'ring-closed') {
      const i = this.rings.indexOf(m.base);
      if (i >= 0) this.rings.splice(i, 1);
      if (m.type === 'ring-error') this.log(`gpu: process ${this.proc.pid}'s ring at ${m.base} was given up: ${m.message}`);
    } else if (m.type === 'capturing') this.captures.get(m.id)?.extend();
    else if (m.type === 'captured') {
      const entry = this.captures.get(m.id);
      this.captures.delete(m.id);
      entry?.done(m.rgba ? { width: m.width, height: m.height, rgba: m.rgba } : null);
    } else if (m.type === 'closed') {
      this.unhold?.();
      this.unhold = null;
      this.port.close();
      this.finish();
    }
  }

  /** The ring at `base` of the process's memory is a thread's: checked, then the worker's to read. */
  ring(base: number): void {
    const buffer = this.memory.buffer;
    const i32 = new Int32Array(buffer);
    const min = this.proc.image?.descriptor.abi === 'arm64' ? 0x10000 : 0;
    if (!Number.isInteger(base) || base < min || base % HEADER_BYTES || base + HEADER_BYTES > buffer.byteLength) throw new KError(E.FAULT, `gpu: no ring at ${base}`);
    const h = base >>> 2;
    const size = i32[h + SIZE] >>> 0;
    if (i32[h + MAGIC] !== RING_MAGIC || i32[h + VERSION] !== RING_VERSION) throw new KError(E.INVAL, `gpu: the ring at ${base} is not one of version ${RING_VERSION}`);
    if (!validSize(size) || base + HEADER_BYTES + size > buffer.byteLength) throw new KError(E.FAULT, `gpu: the ring at ${base} of ${size} bytes is not in the memory`);
    if (this.rings.length >= MAX_RINGS) throw new KError(E.NOSPC, `gpu: more than ${MAX_RINGS} rings`);
    // Again where one was: a later thread's ring where an ended thread's was, before the worker said that one closed.
    this.rings.push(base);
    this.post({ type: 'ring', base });
  }

  /** For the display: window surface `key`'s canvas on the page (null: none). */
  canvas(key: number, canvas: OffscreenCanvas | null): void {
    if (canvas) this.canvases.set(key, canvas);
    else this.canvases.delete(key);
    this.post({ type: 'canvas', key, canvas }, canvas ? [canvas] : []);
  }

  /**
   * For the display: window surface `key`'s last presented frame (matching `size`, if given), or its next frame if none
   * was presented yet, RGBA; null if it is gone, no frame arrives within `ms`, or readback (mapAsync / readPixels) does
   * not finish within `readbackMs` once the frame is ready.
   */
  capture(key: number, ms: number, size?: { width: number; height: number }, readbackMs = CAPTURE_READBACK_MS): Promise<{ width: number; height: number; rgba: Uint8Array } | null> {
    if (this.closed) return Promise.resolve(null);
    const id = this.nextCapture++;
    return new Promise((resolve) => {
      const expire = (): void => {
        this.captures.delete(id);
        resolve(null);
      };
      let timer = setTimeout(expire, ms);
      let extended = false;
      this.captures.set(id, {
        done: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        extend: () => {
          if (extended) return;
          extended = true;
          clearTimeout(timer);
          timer = setTimeout(() => {
            this.log(`gpu: process ${this.proc.pid}'s frame was not read back within ${readbackMs} ms: the capture gives none`);
            expire();
          }, readbackMs);
        },
      });
      this.post({ type: 'capture', id, key, ...(size && { width: size.width, height: size.height }) });
    });
  }

  /** The process exec'd or exited: its waits on the rings end, the worker lets go (and then the memory goes back). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const base of new Set(this.rings)) loseRing(this.memory.buffer, base);
    for (const entry of this.captures.values()) entry.done(null);
    this.captures.clear();
    this.canvases.clear();
    this.post({ type: 'close' });
  }
}

/** The kernel's GPU sessions: one a process, while its image lasts. */
export class Gpu {
  private readonly k: Kernel;
  private readonly request: (port: MessagePort) => void;
  private readonly sessions = new Map<Process, GpuSession>();
  /** Every GPU worker still alive (active or closing until it reports 'closed'; K18). */
  private readonly live = new Set<GpuSession>();
  private readonly slotWaiters: (() => void)[] = [];
  private next = 1;
  /** By API (GPU_API_*), once a worker said there is none of it here: later processes are told at once. */
  private readonly unsupported = new Map<number, KError>();

  constructor(k: Kernel, request: (port: MessagePort) => void) {
    this.k = k;
    this.request = request;
  }

  private done(s: GpuSession): void {
    if (!this.live.delete(s)) return;
    if (this.slotWaiters.length === 0) return;
    for (const wake of this.slotWaiters.splice(0)) wake();
  }

  private waitSlot(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        const i = this.slotWaiters.indexOf(wake);
        if (i >= 0) this.slotWaiters.splice(i, 1);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.slotWaiters.push(wake);
    });
  }

  /** `proc`'s session for `api`, started if it has none (the worker then checks it has `api`). */
  async connect(proc: Process, api = GPU_API_GLES): Promise<GpuSession> {
    const no = this.unsupported.get(api);
    if (no) throw no;
    const startMem = proc.memory;
    if (!startMem || !(startMem.buffer instanceof SharedArrayBuffer) || !proc.mm) throw new KError(E.NODEV, 'gpu: the process has no shared memory');
    let s = this.sessions.get(proc);
    if (!s) {
      // Wait briefly if all MAX_SESSIONS slots are full only because released workers are still closing.
      const deadline = performance.now() + CLOSE_WAIT_MS;
      while (this.live.size >= MAX_SESSIONS) {
        const left = deadline - performance.now();
        if (this.sessions.size >= MAX_SESSIONS || left <= 0) {
          throw new KError(E.BUSY, `gpu: the box has ${MAX_SESSIONS} GPU workers already`);
        }
        await this.waitSlot(left);
        const again = this.unsupported.get(api);
        if (again) throw again;
        if (proc.memory !== startMem || !proc.mm || (proc.state !== undefined && proc.state !== 'running')) {
          throw new KError(E.NODEV, 'gpu: the process ended while waiting for a GPU worker');
        }
        s = this.sessions.get(proc);
        if (s) break;
      }
      if (!s) {
        const ch = new MessageChannel();
        const created = new GpuSession(
          this.next++,
          proc,
          ch.port1,
          this.k.platform.nativeWaitAsync?.() ?? true,
          api,
          (m) => this.k.platform.log('warn', m),
          () => this.done(created),
        );
        s = created;
        this.sessions.set(proc, s);
        this.live.add(s);
        this.request(ch.port2);
        const started = s;
        s.started.catch((err: KError) => {
          if (this.sessions.get(proc) === started) this.sessions.delete(proc);
          if (started.unsupported) this.unsupported.set(api, err);
        });
      }
    }
    await s.started;
    return s;
  }

  /** `proc`'s session, whichever API it connected for (a thread's ring goes to it); one for OpenGL ES if it has none. */
  async session(proc: Process): Promise<GpuSession> {
    const s = this.sessions.get(proc);
    if (!s) return this.connect(proc);
    await s.started;
    return s;
  }

  /** The session of process `pid`, if it has one that started. */
  of(pid: number): GpuSession | null {
    for (const [p, s] of this.sessions) if (p.pid === pid && s.ready) return s;
    return null;
  }

  /** `proc`'s image ends (exec, exit): so does its session. */
  release(proc: Process): void {
    const s = this.sessions.get(proc);
    if (!s) return;
    this.sessions.delete(proc);
    s.close();
  }
}

/** An open /dev/gpu: ioctls for the process that makes them. */
class GpuFile extends File {
  private readonly gpu: Gpu;
  constructor(gpu: Gpu) {
    super(O_RDWR);
    this.gpu = gpu;
  }

  async ioctl(task: Task | null, request: number, arg: KValue): Promise<KValue> {
    if (!task) throw new KError(E.NOTTY);
    switch (request) {
      case GPU_IOC_CONNECT: {
        const api = Number(arg);
        if (api !== GPU_API_GLES && api !== GPU_API_WEBGPU) throw new KError(E.INVAL);
        await this.gpu.connect(task.proc, api);
        return 0;
      }
      case GPU_IOC_RING: {
        const base = Number(arg);
        const min = task.proc.image?.descriptor.abi === 'arm64' ? 0x10000 : 0;
        if (!Number.isInteger(base) || base < min || base >= 2 ** 32) throw new KError(E.FAULT, `gpu: no ring at ${base}`);
        const s = await this.gpu.session(task.proc);
        s.ring(base);
        return 0;
      }
      default:
        throw new KError(E.NOTTY);
    }
  }

  protected anonName(): string {
    return 'gpu';
  }
}

/** Makes /dev/gpu where the host can start GPU workers (a browser page); returns the sessions. */
export function installGpu(k: Kernel): Gpu | null {
  const request = k.platform.requestGpu;
  if (!request) return null;
  const gpu = new Gpu(k, request);
  k.devfs.root.mknod('gpu', S_IFCHR | 0o666, DEV_GPU, k.hostCred);
  k.devices.set(DEV_GPU, () => new GpuFile(gpu));
  k.exitHooks.push((proc) => gpu.release(proc));
  return gpu;
}
