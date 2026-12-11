// Transport between the public API and a kernel service.

import type { BoxLimits } from '../kernel/limits.ts';
import type { WorkerReuse } from '../kernel/workerpool.ts';
import type { AuditOptions } from '../kernel/audit.ts';
import type { Arm64CacheOption } from '../kernel/platform.ts';
import { E, KError, errnoName, restarting } from '../shared/errno.ts';
import type { KernelService, ServiceEvent } from '../kernel/service.ts';
import type { LiteBootMessage, LiteInfo } from '../lite/protocol.ts';

export class H5BoxError extends Error {
  /** Symbolic errno, e.g. "ENOENT" (or "EIO" for non-kernel failures). */
  readonly code: string;
  readonly errno: number;
  /** EIO for want of bytes of the box's image that could not be fetched (the network, or its server, failing): a program not downloaded yet. */
  declare readonly unfetched?: true;

  constructor(message: string, errno = 5) {
    super(message);
    this.name = 'H5BoxError';
    this.errno = errno;
    this.code = errnoName(errno);
  }
}

/**
 * Whether `err` is an H5BoxError, also one made by another copy of this code
 * (a module bundled on its own, such as h5box's agent module).
 */
export function isH5BoxError(err: unknown, code?: string): err is H5BoxError {
  const ok = err instanceof H5BoxError || (err instanceof Error && err.name === 'H5BoxError' && typeof (err as H5BoxError).code === 'string');
  return ok && (code === undefined || (err as H5BoxError).code === code);
}

export interface KernelLink {
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  onEvent(listener: (event: ServiceEvent) => void): void;
  /**
   * Stops the kernel; resolves once it is gone. `answer`: the kernel's shutdown is waited for (volumes commit
   * first) before its worker is ended, up to SHUTDOWN_ANSWER_MS.
   */
  close(answer?: boolean): Promise<void>;
  /** Where the box can stop on its own (WorkerLink.stop): `listener` hears of it, once. Returns what unsubscribes. */
  onFailure?(listener: (err: H5BoxError) => void): () => void;
  /** The kernel is in this thread: arguments reach it as they are, not as structured clones (LocalLink). */
  readonly local?: boolean;
  /**
   * box.persistStorage() where the box's storage is not this page's: the frame's document asks (api/frame.ts);
   * under Node, true (LocalLink). Without it, this page asks (persistHere()).
   */
  persist?(): Promise<boolean>;
  /**
   * box.serial.request() for a box in a frame: the frame's document asks the user, in a gesture of its own
   * (api/frame.ts); what the port chosen says of itself. Without it, this page asks.
   */
  pickSerial?(options: unknown): Promise<unknown>;
}

/**
 * navigator.storage.persist() in this document: the browser's answer (Firefox asks the user first, the others decide
 * by themselves). EOPNOTSUPP where there is no StorageManager (not a secure context).
 */
export async function persistHere(): Promise<boolean> {
  const storage = globalThis.navigator?.storage;
  if (typeof storage?.persist !== 'function') throw new H5BoxError('EOPNOTSUPP: box.persistStorage(): this document has no navigator.storage (not a secure context)', E.OPNOTSUPP);
  return storage.persist();
}

export interface SerializedError {
  message: string;
  errno?: number;
  unfetched?: true;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof KError || isH5BoxError(err)) return { message: err.message, errno: err.errno, ...(err.unfetched && { unfetched: true }) };
  return { message: String((err as Error)?.message ?? err) };
}

export function deserializeError(e: SerializedError): H5BoxError {
  return Object.assign(new H5BoxError(e.message, e.errno), e.unfetched && { unfetched: true });
}

/** Calls a kernel service living in the same thread. */
export class LocalLink implements KernelLink {
  readonly local = true;
  private service: KernelService | null = null;
  private listeners: ((event: ServiceEvent) => void)[] = [];

  /** The emitter to hand to the KernelService constructor. */
  readonly emit = (event: ServiceEvent): void => {
    for (const l of this.listeners) l(event);
  };

  attach(service: KernelService): void {
    this.service = service;
  }

  async call<T>(method: string, ...args: unknown[]): Promise<T> {
    const service = this.service as unknown as Record<string, (...a: unknown[]) => unknown>;
    if (!service || typeof service[method] !== 'function') throw new H5BoxError(`unknown kernel method ${method}`);
    try {
      return (await restarting(() => service[method](...args))) as T;
    } catch (err) {
      throw deserializeError(serializeError(err));
    }
  }

  onEvent(listener: (event: ServiceEvent) => void): void {
    this.listeners.push(listener);
  }

  close(): Promise<void> {
    const service = this.service;
    this.service = null;
    return service ? service.shutdown() : Promise.resolve();
  }

  /** Nothing evicts a Node process's storage: the host's files, the box's memory until it ends. */
  async persist(): Promise<boolean> {
    return true;
  }
}

// --- messages for the worker transport ---------------------------------------------

export interface BootMessage {
  type: 'boot';
  processWorkerUrl: string;
  /**
   * The text of that script, if the page has already downloaded it. The kernel
   * then starts every process worker from this copy instead of requesting the
   * URL again for each one.
   */
  processWorkerSource?: string;
  /**
   * The text of display.js (next to the process worker's script), if the page has downloaded it ahead of the
   * display's first use (BootOptions.preload): the kernel then loads it from a blob: URL, without a request.
   */
  displaySource?: string;
  /** The text of display.apps.js, downloaded the same way for a desktop (BootOptions.preload 'desktop'), which lists the applications as it starts. */
  appsSource?: string;
  hostname?: string;
  trace?: boolean;
  /** Kernel-call statistics (BootOptions.stats). */
  stats?: boolean;
  // --- outbound networking (begin) ---
  /**
   * How the kernel reaches other hosts: a Wisp server (absolute ws: or wss:
   * URL), the fetch network (kernel/net/fetch.ts), or both (kernel/net/route.ts).
   */
  network?: NetworkBoot;
  // --- outbound networking (end) ---
  /** Whether JavaScript executables may run in the box (BootOptions.jsExecutables). */
  jsExecutables?: boolean;
  /** Whether AArch64 Linux programs may run in the box (BootOptions.arm64). */
  arm64?: boolean | { jit?: boolean; cache?: boolean | Arm64CacheOption; memoryMaxBytes?: number };
  /** Reuse of process workers (BootOptions.workerReuse). */
  workerReuse?: boolean | WorkerReuse;
  /** Files read without the kernel (BootOptions.fileLeases). */
  fileLeases?: boolean;
  /**
   * In a frame (src/frame): the embedding page's end of a channel. The kernel
   * takes calls on it too, sends its events there, and tells it how booting went.
   */
  port?: MessagePort;
  // --- kernel gaps (begin) ---
  /** The memory the box reports, in bytes (BootOptions.memory). */
  memory?: number;
  // --- kernel gaps (end) ---
  /** Cap on cached unchanged rootfs image contents, in bytes (BootOptions.imageCacheBytes). */
  imageCacheBytes?: number;
  /** What the box may use (BootOptions.limits). */
  limits?: BoxLimits;
  /** Keep an audit record (BootOptions.audit). */
  audit?: boolean | AuditOptions;
  // --- webcodecs (begin) ---
  /** false: no /dev/webcodecs (BootOptions.webcodecs). */
  webcodecs?: boolean;
  // --- webcodecs (end) ---
  /** The serial ports the user granted before become the box's as it boots (BootOptions.serial). */
  serial?: boolean;
}

export interface NetworkBoot {
  wisp?: string;
  dns?: string;
  /**
   * The fetch network: with a gateway it takes `hosts`, `injected` and
   * `handled`; the requests of `injected` and `handled` hosts and, with
   * `page`, all of them are made by the embedding page (api/fetchnet.ts),
   * which alone knows the headers it adds and has the handlers.
   */
  fetch?: { hosts?: string[]; proxy?: string; injected?: string[]; handled?: string[]; page?: boolean };
  /** The only hosts programs may reach, either way (kernel/net/route.ts). */
  allow?: string[];
  /** The embedder hears what became of each request and connection ('net' events). */
  audit?: boolean;
}

export interface CallMessage {
  type: 'call';
  id: number;
  method: string;
  args: unknown[];
}

/**
 * The kernel's calls the frame's own document makes (src/frame): the Portal it serves (portal/client.ts) and the screen
 * it shows (display/page.ts). The others are the embedder's. The box's pages share the frame's origin and, where the
 * browser lets them (Firefox, WebKit), its document: with an embedder's port the kernel worker serves the page that
 * started it these and no other (kernel/frame-gate.ts), and the frame's side calls through FrameKernel, which has none.
 */
export const FRAME_CALLS = ['httpOpen', 'httpHead', 'streamRead', 'streamWrite', 'streamShutdown', 'streamClose', 'connectPort', 'display'] as const satisfies readonly (keyof KernelService)[];
export type FrameCall = (typeof FRAME_CALLS)[number];
/**
 * Of display(): the screen's operations (display/page.ts), with the desktop's own for its file windows and its icons:
 * `files`, `openFiles`, `places`, `watchFiles` (kernel/page-files.ts); for its task manager: `openTasks`, `tasks`, `kill`; for its notepad: `openNotepad`;
 * for its file chooser (the notepad's open and save as): `pick`; for the session bus's file chooser,
 * the answer to a program's request: `fileAnswer` (display/portal.ts); for its "connect a serial device": `serial`.
 */
export const FRAME_DISPLAY_OPS = ['attach', 'detach', 'update', 'close', 'apps', 'icon', 'launch', 'files', 'openFiles', 'places', 'watchFiles', 'openTasks', 'openBrowser', 'openAppWeb', 'tasks', 'kill', 'openNotepad', 'pick', 'fileAnswer', 'keyboard', 'serial'] as const;
export type FrameDisplayOp = (typeof FRAME_DISPLAY_OPS)[number];
type FrameSignature<M extends FrameCall> = M extends 'display' ? (op: FrameDisplayOp, ...args: unknown[]) => Promise<unknown> : KernelService[M];
/** The kernel as the frame's side calls it: FRAME_CALLS, each with its own arguments and result. */
export interface FrameKernel {
  call<M extends FrameCall>(method: M, ...args: Parameters<FrameSignature<M>>): Promise<Awaited<ReturnType<FrameSignature<M>>>>;
}

/**
 * Are you there? The worker (a kernel's or a lite box's) answers `pong` at once on the port it came on, from
 * its message handler and not through its calls: a sign of life of its own (api/frame.ts watchFrame).
 */
export interface PingMessage {
  type: 'ping';
}

export type ToKernelWorker = BootMessage | CallMessage | PingMessage;

export type FromKernelWorker =
  /** `lite`: the worker is a lite box's (src/lite), not a kernel's: a frame without shared memory started one. */
  | { type: 'ready'; lite?: LiteInfo }
  | { type: 'boot-error'; error: SerializedError }
  | { type: 'result'; id: number; result?: unknown; error?: SerializedError }
  | { type: 'event'; event: ServiceEvent }
  | { type: 'pong' }
  /**
   * To the document that started the kernel's worker (the page, or a frame's document): start a GPU worker for a
   * process (gpu.worker.js, src/gpu) and give it `port`, the kernel's way to it (kernel/gpu.ts).
   */
  | { type: 'gpu'; port: MessagePort }
  // --- sound (begin) ---
  /** To the same document: play a stream of /dev/dsp, the kernel's end of which is `port` (kernel/dsp.ts, audio/page.ts). */
  | { type: 'audio'; port: MessagePort }
  // --- sound (end) ---
  /** To the same document: attach the in-box browser Page Host (kernel/browser.ts, browser/host.ts). */
  | { type: 'browser'; port: MessagePort };

/** What a WorkerLink talks over: the kernel's worker, or a port to it (a box in a frame). */
export interface KernelPort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => void) | null;
}

/**
 * How long the kernel's worker lives on after a box is shut down: the kernel ends its processes and their
 * workers first (kernel/worker.web.ts, TERMINATE_DELAY_MS). Ending it while they lived was the other way a
 * box crashed Firefox's content process (docs/architecture.md, 浏览器差异).
 */
const SHUTDOWN_GRACE_MS = 300;
/** How long close(true) waits for the kernel to answer its shutdown (the volumes' last commits) before ending it anyway. */
const SHUTDOWN_ANSWER_MS = 10_000;

/** What arguments hand over by transfer, besides MessagePorts: the sender's side is detached (handing()). */
const handed = new WeakMap<object, ArrayBuffer[]>();

/** `arg` (an object passed to call()) with `buffers` that go to the kernel by transfer rather than being copied. */
export function handing<T extends object>(arg: T, buffers: ArrayBuffer[]): T {
  handed.set(arg, buffers);
  return arg;
}

/** MessagePorts among `args`, their properties and those of plain objects among these, which go to the kernel rather than being copied. */
function ports(args: unknown[], deeper = true): Transferable[] {
  const out: Transferable[] = [];
  for (const a of args) {
    // Not the bytes of a file (a large one has more elements than an array can).
    if (!a || typeof a !== 'object' || ArrayBuffer.isView(a) || a instanceof ArrayBuffer) continue;
    const buffers = handed.get(a);
    if (buffers) out.push(...buffers);
    if (a instanceof MessagePort) out.push(a);
    else {
      for (const v of Object.values(a)) {
        if (v instanceof MessagePort) out.push(v);
        // A directory's localVolume.store.
        else if (deeper && v && Object.getPrototypeOf(v) === Object.prototype) out.push(...ports([v], false));
      }
    }
  }
  return out;
}

/** Calls a kernel service running in a dedicated worker (browser). */
export class WorkerLink implements KernelLink {
  private readonly port: KernelPort;
  private readonly terminate: () => void;
  private closed: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners: ((event: ServiceEvent) => void)[] = [];
  private failBoot!: (err: Error) => void;
  /** Set once the box stopped on its own (stop()): every call fails with it. */
  failure: H5BoxError | null = null;
  private failureListeners = new Set<(err: H5BoxError) => void>();
  readonly ready: Promise<void>;
  /** Once ready: what a lite box's worker said of itself (src/lite), or null for a kernel. */
  lite: LiteInfo | null = null;
  /** Called when the worker answers a ping (PingMessage): a box in a frame watches it (api/frame.ts watchFrame). */
  onPong: (() => void) | null = null;
  /** Starts a GPU worker for the kernel, with its port (FromKernelWorker 'gpu'); without one, the kernel waits in vain and its process gets ENODEV. */
  onGpu: ((port: MessagePort) => void) | null = null;
  /** KernelLink.persist: set for a box in a frame (api/frame.ts). */
  persist?: () => Promise<boolean>;
  /** KernelLink.pickSerial: set for a box in a frame (api/frame.ts). */
  pickSerial?: (options: unknown) => Promise<unknown>;
  // --- sound (begin) ---
  /** Plays a stream of /dev/dsp (FromKernelWorker 'audio'; api/audio.ts); without one, the kernel takes its samples off unheard. */
  onAudio: ((port: MessagePort) => void) | null = null;
  // --- sound (end) ---
  /** Attaches the in-box browser Page Host (FromKernelWorker 'browser'; kernel/browser.ts). */
  onBrowser: ((port: MessagePort) => void) | null = null;

  /**
   * `boot` may still be on its way (see boot()); the port's handler is
   * attached right away. Without one, whoever handed over the port boots the
   * kernel (a frame). `terminate` stops the kernel.
   */
  constructor(port: KernelPort, boot: BootMessage | LiteBootMessage | Promise<BootMessage> | null, terminate: () => void) {
    this.port = port;
    this.terminate = terminate;
    this.ready = new Promise<void>((resolve, reject) => {
      this.failBoot = reject;
      port.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as FromKernelWorker;
        switch (msg.type) {
          case 'ready':
            this.lite = msg.lite ?? null;
            resolve();
            break;
          case 'boot-error':
            reject(deserializeError(msg.error));
            break;
          case 'result': {
            const p = this.pending.get(msg.id);
            if (!p) break;
            this.pending.delete(msg.id);
            if (msg.error) p.reject(deserializeError(msg.error));
            else p.resolve(msg.result);
            break;
          }
          case 'event':
            for (const l of this.listeners) l(msg.event);
            break;
          case 'pong':
            this.onPong?.();
            break;
          case 'gpu':
            this.onGpu?.(msg.port);
            break;
          // --- sound (begin) ---
          case 'audio':
            this.onAudio?.(msg.port);
            break;
          // --- sound (end) ---
          case 'browser':
            this.onBrowser?.(msg.port);
            break;
        }
      };
    });
    if (boot) Promise.resolve(boot).then((message) => port.postMessage(message), this.failBoot);
  }

  /** The kernel's worker reported an error (it could not load, or threw): booting and pending calls fail (with `reason`, if an error). */
  fail(reason: string | H5BoxError): void {
    const err = typeof reason === 'string' ? new H5BoxError(`kernel worker failed: ${reason || 'could not load'}`) : reason;
    this.failBoot(err);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  /**
   * The box stopped on its own (its frame went away, a lite box's worker hung): booting and every call, pending
   * or later, fail with `err`; the kernel's worker (or frame) is ended at once, and onFailure's listeners hear of
   * it. Once only, and not after close(): a box shut down has not failed.
   */
  stop(err: H5BoxError): void {
    if (this.failure || this.closed) return;
    this.failure = err;
    this.fail(err);
    this.terminate();
    for (const l of this.failureListeners) l(err);
    this.failureListeners.clear();
  }

  /** `listener` hears of stop(), once (at once if it has happened). Returns what unsubscribes. */
  onFailure(listener: (err: H5BoxError) => void): () => void {
    const failure = this.failure;
    if (failure) queueMicrotask(() => listener(failure));
    else this.failureListeners.add(listener);
    return () => void this.failureListeners.delete(listener);
  }

  call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed) return Promise.reject(new H5BoxError('the box was shut down'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg: CallMessage = { type: 'call', id, method, args };
      try {
        this.port.postMessage(msg, ports(args));
      } catch (err) {
        // An argument that does not clone (DataCloneError): no call was made.
        this.pending.delete(id);
        reject(new H5BoxError(`EINVAL: ${method}: ${(err as Error)?.name}: ${(err as Error)?.message}`, E.INVAL));
      }
    });
  }

  onEvent(listener: (event: ServiceEvent) => void): void {
    this.listeners.push(listener);
  }

  close(answer = false): Promise<void> {
    if (this.closed) return this.closed;
    // Stopped on its own: already ended.
    if (this.failure) return (this.closed = Promise.resolve());
    const err = new H5BoxError('the box was shut down');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    const stop: CallMessage = { type: 'call', id: this.nextId++, method: 'shutdown', args: [] };
    const grace = (): Promise<void> =>
      new Promise((resolve) =>
        setTimeout(() => {
          this.terminate();
          resolve();
        }, SHUTDOWN_GRACE_MS),
      );
    // The kernel answers once it has stopped (its processes are ending then): the grace comes after that.
    this.closed = answer ? this.answered(stop.id).then(grace) : grace();
    this.port.postMessage(stop);
    return this.closed;
  }

  /** Resolves once the kernel has answered call `id`, or SHUTDOWN_ANSWER_MS later all the same, which the box's log hears of. */
  private answered(id: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const message = `the box's kernel did not finish shutting down within ${SHUTDOWN_ANSWER_MS / 1000} s: ended, what its volumes had not committed is lost`;
        console.warn(`[h5box] ${message}`);
        for (const l of this.listeners) l({ type: 'log', level: 'warn', message });
        resolve();
      }, SHUTDOWN_ANSWER_MS);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      this.pending.set(id, { resolve: done, reject: done });
    });
  }
}
