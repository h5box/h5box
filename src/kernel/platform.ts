// What the kernel needs from its host environment (browser or Node).

import type { WaitAsync, WaitAsyncResult } from '../shared/wait-async.ts';
import type { ThreadStats } from '../shared/kstats.ts';
import type { ExtDriver } from './fs/extfs.ts';
import type { ChunkPacker, ChunkUnpacker } from './fs/image.ts';
import type { CodecHost } from './webcodecs.ts';
import type { SerialHost } from '../serial/port.ts';
import type { WorkerReuse } from './workerpool.ts';

export interface WorkerLike {
  postMessage(message: unknown): void;
  onmessage: ((data: unknown) => void) | null;
  onerror: ((error: unknown) => void) | null;
  terminate(): void;
}

export interface Platform {
  /** Starts a fresh worker running the process runtime. */
  createProcessWorker(): WorkerLike;
  /** Resolves on a new macrotask as soon as the host allows. */
  yieldMacrotask(): Promise<void>;
  /** Diagnostics from the kernel itself. */
  log(level: 'debug' | 'info' | 'warn' | 'error', message: string): void;
  readonly cpuCount: number;
  /** Opens storage that outlives the page (the Cache API), for parts of filesystem images. */
  openCache?(name: string): Promise<Cache>;
  /** Atomics.waitAsync, for hosts whose own cannot be relied on (shared/wait-async.ts). */
  waitAsync?: WaitAsync;
  /** With waitAsync: whether the host's own is known to work, for the programs that wait with it (StartMessage). */
  nativeWaitAsync?(): boolean;
  /**
   * How long, in ms, the kernel keeps looking for work after the last call
   * before it waits for the doorbell: for hosts where waking it up costs many
   * times what a call does (none by default).
   */
  idleSpinMs?: number;
  /**
   * The default of KernelOptions.workerReuse here, where the host's engine
   * calls for another (docs/process-start.md: a WebKit-like engine walks every
   * instance on a memory when it grows, and pins old memories against a
   * budget of the page). Decided by what the engine does, never by its name.
   */
  workerReuse?: boolean | WorkerReuse;
  /** The host's media codecs (WebCodecs), for /dev/webcodecs; hosts without them leave it out (webcodecs.ts). */
  webcodecs?: CodecHost;
  /**
   * How much a process's memory grows, at once, when it starts its first
   * thread (Mm.reserve), so that it grows less while it has threads: for
   * engines that fail when it does (WebKit, docs/architecture.md, 缺口 2). None by default.
   */
  threadReserveBytes?: number;
  /**
   * Opens storage outside the kernel to mount (fs/extfs.ts): `opfs`, a
   * directory of the origin private file system in a browser; `host`, a
   * directory of the host under Node.
   */
  openStorage?(kind: 'opfs' | 'host', location: string, readOnly: boolean): Promise<ExtDriver>;
  // --- snapshots (begin) ---
  /** Deflates the chunks of images being written (snapshot exports), off the kernel's thread; default on it. */
  packChunk?: ChunkPacker;
  /** Verifies and inflates v3 image chunks off the kernel's thread; default inline on the kernel thread. */
  unpackChunk?: ChunkUnpacker;
  /** Ends any idle chunk codec helper workers when the box stops. */
  closeCodec?(): void;
  // --- snapshots (end) ---
  /** Loads the display's module (src/display) when the embedder first enables it (kernel/display.ts); without it, no display. */
  loadDisplay?(): Promise<typeof import('../display/index.ts')>;
  /** Loads the display's session bus (display.bus.js: src/display/portal.ts) when a process first connects to it; without it, no bus. */
  loadBus?(): Promise<typeof import('../display/portal.ts')>;
  /** Loads the display's PNG encoder (display.png.js: src/display/png.ts) on the first capture()/screenshot(). */
  loadPng?(): Promise<typeof import('../display/png.ts')>;
  /** Loads the display's applications registry (display.apps.js: src/display/apps.ts) when first asked for. */
  loadApps?(): Promise<typeof import('../display/apps.ts')>;
  /**
   * Asks the page (or the frame's document) for a GPU worker for a process that uses OpenGL ES, to be given `port`,
   * the kernel's way to it (kernel/gpu.ts, src/gpu); hosts without WebGL leave it out (no /dev/gpu).
   */
  requestGpu?(port: MessagePort): void;
  /**
   * Plays a stream of /dev/dsp (kernel/dsp.ts): hands `port`, the kernel's way to it, to what plays it (the page's
   * or the frame document's audio.js; a sink the host was given under Node). Without it, /dev/dsp fails with ENODEV.
   */
  requestAudio?(port: MessagePort): void;
  /**
   * Connects the kernel's in-box browser bridge (/run/h5box/browser, kernel/browser.ts) to the page host
   * (browser.host.js) in the browser page or frame. Without it (headless Node), browser connections fail cleanly.
   */
  requestBrowser?(port: MessagePort): void;
  /**
   * The host's serial ports (navigator.serial in a browser), looked at only when the box's are asked for
   * (kernel/serial.ts); a host without them leaves it out, or gives none.
   */
  serial?(): SerialHost | undefined;
  /** Loads the serial ports' driver (serial.js: src/serial/driver.ts) when the box's are first asked for. */
  loadSerial?(): Promise<typeof import('../serial/driver.ts')>;
  // --- arm64 (begin) ---
  /**
   * The bytes of the AArch64 translator's core (src/arm64/core.wasm; arm64.core.wasm in a build), asked for when the
   * first AArch64 program is loaded (kernel/loader.ts). Without it such programs do not run (ENOEXEC).
   */
  loadArm64Core?(): Promise<BufferSource>;
  /**
   * Loads the AArch64 translation cache persistence module (arm64.cache.js in a browser; src/node/arm64-cache.ts under
   * Node) when `arm64.cache` is enabled. Never called when AArch64 or cache persistence is off.
   */
  loadArm64Cache?(): Promise<Arm64CacheModule>;
  // --- arm64 (end) ---
}

// --- arm64 (begin) ---
/** Options configuring persistent AArch64 translation caching (docs/arm64-jit.md). */
export interface Arm64CacheOption {
  /** Max total persisted bytes across all images (default: 64 MiB browser, 128 MiB Node). */
  maxBytes?: number;
  /** Node host cache directory override (ignored in browsers). */
  dir?: string;
  /** Max bytes persisted for a single image (default: 16 MiB). */
  maxImageBytes?: number;
}

export interface Arm64CacheMeta {
  coreSha256: string;
  featureFlags: number;
  bytes: number;
  recordCount: number;
}

export interface Arm64CacheExpect {
  featureFlags: number;
  textLo: number;
  textHi: number;
  maxImageBytes?: number;
}

/** Result of Arm64CacheStore.get(): raw file bytes, or an in-place zero-copy read into `targetSab`. */
export type Arm64CacheGetResult =
  | Uint8Array
  | { inPlace: true; headerBytes: Uint8Array; totalBytes: number };

/** Host storage backend for persisted AArch64 translation caches (IndexedDB in browsers, files under Node). */
export interface Arm64CacheStore {
  get(key: string, targetSab?: SharedArrayBuffer, expect?: Arm64CacheExpect): Promise<Arm64CacheGetResult | null>;
  put(key: string, data: Uint8Array, meta: Arm64CacheMeta): Promise<boolean | void>;
  delete(key: string): Promise<void>;
  /** Optional synchronous write used on CLI stop() (bounded by caller). */
  putSync?(key: string, data: Uint8Array, meta: Arm64CacheMeta): boolean | void;
  /** Optional notification of the active core.wasm SHA-256 so the store may prune stale core entries in background. */
  onCoreSeen?(coreSha256: string): void;
  /** Optional synchronous cleanup on kernel.stop(). */
  flushSync?(): void;
  /** Optional async cleanup on KernelService.shutdown(). */
  close?(): Promise<void>;
}

export interface Arm64CacheManagerOptions {
  maxImageBytes?: number;
  maxBytes?: number;
  log: Platform['log'];
  yieldMacrotask: () => Promise<void>;
  /** Whether to parallel-precompile the startup prefix on restore (default: true). */
  precompile?: boolean;
}

export interface Arm64CacheManager {
  restore(
    coreSha256: string,
    elf: SharedArrayBuffer,
    interp: SharedArrayBuffer | null,
    text: [number, number],
    cache: SharedArrayBuffer,
    modules: Map<number, WebAssembly.Module>,
  ): Promise<void>;
  noteExit(cache: SharedArrayBuffer): void;
  evict(cache: SharedArrayBuffer): void;
  forget(cache: SharedArrayBuffer): void;
  flush(): Promise<void>;
  flushSync(): void;
}

export interface Arm64CacheModule {
  openStore(opts: Arm64CacheOption, log: Platform['log']): Arm64CacheStore | null;
  createManager(store: Arm64CacheStore, opts: Arm64CacheManagerOptions): Arm64CacheManager;
}
// --- arm64 (end) ---

/** Atomics.waitAsync(view, index, value) through the platform's, if it has one. */
export function waitAsync(platform: Platform, view: Int32Array, index: number, value: number): WaitAsyncResult {
  return platform.waitAsync ? platform.waitAsync(view, index, value) : Atomics.waitAsync(view, index, value);
}

// --- messages between the kernel and a process worker -------------------------

export interface ModuleDescriptor {
  module: WebAssembly.Module;
  /** 'arm64': `module` is the AArch64 translator's core, with which the worker's AArch64 runtime runs the ELF image of `arm64` (src/arm64). */
  abi: 'wali' | 'wasi' | 'arm64';
  /** Export names of mutable globals (stack pointer, TLS base, ...). */
  globalExports: { index: number; name: string; valtype: number }[];
  tableExport: string | null;
  asyncify: boolean;
  memoryImport: { module: string; name: string };
  /** Function imports with their wasm signatures (value-type bytes). */
  funcImports: { module: string; name: string; params: number[]; results: number[] }[];
  // --- signal poll (begin) ---
  /** Checks for signals at loop headers (prepared by tools/prepare-wasm.mjs; kernel/sigpoll.ts). */
  signalPoll?: boolean;
  // --- signal poll (end) ---
  // --- dynamic loading (begin) ---
  /** Can load shared libraries: exports the registry of loaded libraries (runtime/dl.ts). */
  dl?: boolean;
  // --- dynamic loading (end) ---
  // --- arm64 (begin) ---
  /**
   * An AArch64 Linux program (abi 'arm64'): the bytes of its ELF file, shared with every worker that runs it.
   * `module` is the translator's core (src/arm64/core.wasm), which the worker instantiates on the process's memory
   * for each thread. `interp`: the program interpreter (ld.so) of a dynamically linked program, and the address it
   * goes at. `cache` (with `jit`): the translations of the file's code, which the workers that run it enter and take
   * from (src/arm64/cache.ts); `modules`: those translations compiled, by where their records start in the cache
   * (words), as the workers that compiled them gave them to the kernel ('arm64-module').
   */
  arm64?: { elf: SharedArrayBuffer; interp?: { elf: SharedArrayBuffer; base: number }; runtime?: string; jit?: boolean; cache?: SharedArrayBuffer; modules?: Map<number, WebAssembly.Module> };
  // --- arm64 (end) ---
}

// --- dynamic loading (begin) ---
/** A shared library compiled by a process worker, which the kernel keeps (kernel/dl.ts) and hands to others. */
export interface DlModule {
  /** The kernel's id of the content it was compiled from. */
  id: number;
  module: WebAssembly.Module;
  /** Result types of its function imports of module wali, by name. */
  results: [string, number[]][];
  /** Export names of its mutable globals. */
  globals: string[];
}
// --- dynamic loading (end) ---

export interface StartMessage {
  type: 'start' | 'exec' | 'fork' | 'thread';
  /** The kernel's CHANNEL_PROTOCOL (shared/channel.ts): a worker of another build runs nothing it is sent. */
  protocol: number;
  pid: number;
  tid: number;
  /** Syscall channel and kernel doorbell (absent for 'exec': reuse the existing ones). */
  channel?: SharedArrayBuffer;
  doorbell?: SharedArrayBuffer;
  image: ModuleDescriptor;
  memory: WebAssembly.Memory;
  /** Names `memory` when the worker reports the memories its heap still holds (WorkerPool). */
  memoryId?: number;
  argv: string[];
  /** Path of the file holding the initial environment (WALI). */
  envFile: string;
  env: string[];
  /** fork: state captured by the parent's runtime. */
  forkState?: unknown;
  /** thread: entry point, argument, and optional host-side state (AArch64 clone flags/ctid). */
  threadFn?: number;
  threadArg?: number;
  threadState?: unknown;
  /** A WASI image's: what its threads share (wasm/module.ts, WASI_SHARED_BYTES). */
  wasiShared?: SharedArrayBuffer;
  /** Wall-clock time (ms) the kernel booted: the origin of CLOCK_MONOTONIC. */
  bootTime: number;
  /** The kernel's wallAhead() as it sent this: a worker whose own differs asks it for its clock (shared/channel.ts). */
  wallAhead: number;
  debug?: boolean;
  // --- signal poll (begin) ---
  /** Address of the thread's signal word in `memory` (images with `signalPoll`). */
  signalWord?: number;
  // --- signal poll (end) ---
  // --- nodejs (begin) ---
  /** A JavaScript executable's program (loader.ts): run it instead of `image`, without `memory`. */
  script?: string;
  /** Whether the program may wait with the host's own Atomics.waitAsync (hosts that have to say: Platform.nativeWaitAsync). */
  nativeWaitAsync?: boolean;
  // --- nodejs (end) ---
  /** Present when kernel-call statistics are on (shared/kstats.ts). */
  stats?: ThreadStats;
  // --- dynamic loading (begin) ---
  /** For images that can load libraries: the compiled libraries the kernel has, which the worker need not compile. */
  dl?: DlModule[];
  // --- dynamic loading (end) ---
}

export interface GoMessage {
  type: 'go';
}

export type KernelToWorker = StartMessage | GoMessage;

export type WorkerToKernel =
  /**
   * Loaded, or done with a process (ThreadReleased); its heap still holds the
   * memories `held` ([memoryId, bytes]), of the first `received`
   * StartMessages with a memory it was sent; `protocol`: its CHANNEL_PROTOCOL (WorkerPool.ready).
   */
  | { type: 'ready'; held: [number, number][]; received: number; protocol: number }
  | { type: 'instantiated' }
  /** A process or thread is about to instantiate and run its image: its CPU time counts from now (acct.ts). */
  | { type: 'started'; tid?: number }
  | { type: 'trap'; message: string; stack?: string }
  | { type: 'log'; message: string }
  // --- dynamic loading (begin) ---
  /** A library this worker compiled, for the kernel to keep (kernel/dl.ts). */
  | { type: 'dl-module'; module: DlModule }
// --- dynamic loading (end) ---
// --- arm64 (begin) ---
  /** A translation this worker compiled: the record at `record` (words) of the cache whose id is `cache` (src/arm64/cache.ts). */
  | { type: 'arm64-module'; cache: number; record: number; module: WebAssembly.Module };
// --- arm64 (end) ---

// --- node workers (begin) ---
// Threads of JavaScript programs (sys/spawn.ts).

/** Heap limits for a worker, in MiB, where the host can set them (Node.js: worker_threads' resourceLimits). */
export interface WorkerLimits {
  maxOldGenerationSizeMb?: number;
  maxYoungGenerationSizeMb?: number;
  codeRangeSizeMb?: number;
  stackSizeMb?: number;
}

/** Hosts that can bound a worker's heap make workers with limits of their own on request. */
export interface LimitingPlatform extends Platform {
  createProcessWorker(limits?: WorkerLimits): WorkerLike;
}

/** Process workers pass transferable objects (MessagePorts) on: relays between the threads of a program. */
export interface TransferringWorker extends WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

/** The code of the error a host reports for a worker that reached its heap limit (Node.js's own). */
export const WORKER_OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

/**
 * A message from one thread of a program to another, through the kernel:
 * `tid` is the receiver as the sender posts it, the sender as the receiver
 * gets it. `transfer` lists the transferable objects in `data`.
 */
export interface RelayMessage {
  type: 'relay';
  tid: number;
  data: unknown;
  transfer: Transferable[];
}
// --- node workers (end) ---
