// The public API: boot a box, run programs in it, attach terminals, and read
// or write its filesystem.

import * as A from '../shared/abi.ts';
import { E } from '../shared/errno.ts';
import type { KStat } from '../shared/kcalls.ts';
import type { ImageInfo, MountedImage } from '../kernel/fs/imagefs.ts';
import type { ExportInfo, ExportOptions, RestoreInfo, RestoreOptions, SnapshotInfo } from '../kernel/snapshot.ts';
import type { LazyFileSpec, MountInfo, MountSource, PortService, ProcessInfo, ServiceEvent, SpawnRequest } from '../kernel/service.ts';
import type { BoxUsage, GroupLimits, LimitEvent, LimitHit } from '../kernel/limits.ts';
import { H5BoxError, handing, isH5BoxError, persistHere, type KernelLink } from './link.ts';
import type { ImageFirst } from '../shared/image-head.ts';
import { BoxAudit } from './audit.ts';
import { BoxDisplay, type ScreenHost } from './display.ts';
// --- sound (begin) ---
import { boxAudio, type AudioControl, type BoxAudio } from './audio.ts';
// --- sound (end) ---
import { boxSerial, type BoxSerial } from './serial.ts';
// --- host commands (begin) ---
import { HostCommandHost, type HostCommand, type HostCommandHandler, type HostCommandInfo } from './hostcmd.ts';
// --- host commands (end) ---
import { endProcesses, exec, terminateTree, type ExecOptions, type ExecResult } from './exec.ts';
import { browserHandle, handleAccess, serveAccess, type DirHandleLike } from '../shared/dir-access.ts';
import { ServedDirs } from '../shared/dir-overlap.ts';
import { handedIfBlob, handedOver } from '../shared/handoff.ts';
import { isVolumeStore, localVolumeError, serveStore, type LocalVolume, type VolumeStore } from '../shared/volume-store.ts';
import type { VolumeStatus } from '../kernel/fs/volume.ts';
import { gitOverlay } from './git-overlay.ts';
// --- portals: streams and WebSockets (begin) ---
import {
  fetchResponse,
  openConnection,
  openResponse,
  requestCapture,
  servePortals,
  workerCaptures,
  type BoxConnection,
  type StreamedResponse,
} from '../portal/client.ts';
import { PORTAL_PREFIX, portalPolicyError, portalPolicyLeak, type CaptureRequest } from '../portal/protocol.ts';
import { BoxWebSocket } from '../portal/websocket.ts';
// --- portals: streams and WebSockets (end) ---
import { capturePortal, type CaptureOptions, type PortalCapture } from './capture.ts';
// --- relay (begin) ---
import { Shares, type PortalShare, type ShareOptions, type ShareState } from '../portal/share.ts';
// --- relay (end) ---

const encoder = new TextEncoder();
const flushOnClose = new WeakSet<H5Box>();

/**
 * Starts the box clone() makes: the images to mount, in order, the snapshot
 * to mount over them, and the caller's boot options. Given by boot() and
 * bootH5Box().
 */
export type BoxStarter = (images: MountedImage[], snapshot: Blob, overrides: object) => Promise<H5Box>;

export interface ExitStatus {
  /** Exit code, or null if the process was killed by a signal. */
  code: number | null;
  /** Terminating signal number, or null. */
  signal: number | null;
  /**
   * Limits that took effect for the process and what it started, by the time
   * it ended (RunOptions.limits, the box's); only there if one did.
   */
  limitsHit?: LimitHit[];
  /**
   * What it and what it started wrote under its grants (RunOptions.writable)
   * and could not be written back to the storage when it ended ("path: error");
   * only there if something could not.
   */
  writeBackErrors?: string[];
}

/** What endCommand() says of the command a shell ran. */
export interface CommandEnd {
  /** Limits that took effect for it: its own, and the box's. */
  limitsHit: LimitHit[];
  /** What it wrote under its grants and could not be written back ("path: error"); only there if something could not. */
  writeBackErrors?: string[];
}

/**
 * Limits of a command: the process and everything it starts, even what
 * outlives its parent. Past memoryBytes allocations fail (ENOMEM), past
 * tasks (processes and threads) fork and thread creation fail (EAGAIN), past
 * cpuMs every process of it is killed. docs/limits.md.
 */
export type CommandLimits = GroupLimits;

/** Minimal shape of an xterm.js terminal (or anything compatible). */
export interface XtermLike {
  cols: number;
  rows: number;
  write(data: string | Uint8Array): void;
  onData(listener: (data: string) => void): unknown;
  onResize?(listener: (size: { cols: number; rows: number }) => void): unknown;
  onBinary?(listener: (data: string) => void): unknown;
}

export interface TerminalOptions {
  cols?: number;
  rows?: number;
  /** Receives everything the box writes to the terminal. */
  onOutput: (data: Uint8Array) => void;
}

/** A terminal device inside the box; the embedder is its keyboard and screen. */
export class Terminal {
  readonly id: number;
  private readonly link: KernelLink;
  /** @internal */
  output: (data: Uint8Array) => void;

  /** @internal */
  constructor(link: KernelLink, id: number, output: (data: Uint8Array) => void) {
    this.link = link;
    this.id = id;
    this.output = output;
  }

  /** Sends keyboard input to the terminal. */
  input(data: string | Uint8Array): void {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    // Nothing to report: input to a box that has shut down goes nowhere.
    this.link.call('ttyInput', this.id, bytes).catch(() => {});
  }

  resize(cols: number, rows: number): void {
    this.link.call('ttyResize', this.id, cols, rows).catch(() => {});
  }
}

export interface RunOptions {
  /** Terminal to use as the program's controlling terminal and stdio. */
  terminal?: Terminal;
  /** Environment: either NAME=value strings or an object. */
  env?: string[] | Record<string, string>;
  cwd?: string;
  /** Without a terminal: data to provide on stdin. */
  stdin?: string | Uint8Array;
  /**
   * Without a terminal: keep stdin open after `stdin`, for
   * Process.writeStdin() until Process.closeStdin(). Otherwise the program
   * reads end-of-file after `stdin` (at once without it).
   */
  openStdin?: boolean;
  /** Without a terminal: receives stdout / stderr. */
  onStdout?: (data: Uint8Array) => void;
  onStderr?: (data: Uint8Array) => void;
  /** Limits for the program and everything it starts. */
  limits?: CommandLimits;
  /**
   * Mount points of mounts whose changes need a grant (mount()'s writable:
   * 'granted'): the program and everything it starts may change them until
   * it exits (docs/local-dir.md). Others: EINVAL.
   */
  writable?: string[];
}

/**
 * A running program. Awaiting it yields the exit code (128 + signal number
 * if it was killed by a signal).
 */
export class Process implements PromiseLike<number> {
  /** Resolves with the process id once the program has started. */
  readonly started: Promise<number>;
  /** Resolves when the program has finished. */
  readonly exited: Promise<ExitStatus>;
  private readonly link: KernelLink;
  private pidValue: number | undefined;

  /** @internal */
  constructor(link: KernelLink, started: Promise<number>, exited: Promise<ExitStatus>) {
    this.link = link;
    this.started = started;
    this.exited = exited;
    started.then(
      (pid) => (this.pidValue = pid),
      () => {},
    );
    // Avoid unhandled rejections when only one of the promises is observed.
    exited.catch(() => {});
  }

  get pid(): number | undefined {
    return this.pidValue;
  }

  /** Writes to the program's stdin (RunOptions.openStdin); waits while the pipe is full. */
  async writeStdin(data: string | Uint8Array): Promise<void> {
    const pid = await this.started;
    await this.link.call('stdinWrite', pid, typeof data === 'string' ? encoder.encode(data) : data);
  }

  /** Closes the program's stdin (RunOptions.openStdin): it reads end-of-file. */
  async closeStdin(): Promise<void> {
    await this.link.call('stdinClose', await this.started);
  }

  /** Sends a signal (default SIGTERM). */
  async kill(signal: number = A.SIG.TERM): Promise<void> {
    const pid = await this.started;
    try {
      await this.link.call('kill', pid, signal);
    } catch (err) {
      if (!(err instanceof H5BoxError) || err.code !== 'ESRCH') throw err;
    }
  }

  then<R1 = number, R2 = never>(
    onfulfilled?: ((value: number) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: unknown) => R2 | PromiseLike<R2>) | null,
  ): Promise<R1 | R2> {
    return this.exited
      .then((s) => (s.code !== null ? s.code : 128 + (s.signal ?? 0)))
      .then(onfulfilled, onrejected);
  }
}

class FileHandle {
  protected readonly link: KernelLink;
  protected readonly handle: number;
  private closed = false;

  /** @internal */
  constructor(link: KernelLink, handle: number) {
    this.link = link;
    this.handle = handle;
  }

  getSize(): Promise<number> {
    return this.link.call<number>('fileSize', this.handle);
  }

  /** Moves the file position. */
  seek(offset: number, whence: 'set' | 'current' | 'end' = 'set'): Promise<number> {
    const w = whence === 'set' ? A.SEEK_SET : whence === 'current' ? A.SEEK_CUR : A.SEEK_END;
    return this.link.call<number>('seek', this.handle, offset, w);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.link.call('close', this.handle);
  }

  protected async readBytes(length?: number): Promise<Uint8Array> {
    if (length !== undefined) return this.link.call<Uint8Array>('read', this.handle, length);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const chunk = await this.link.call<Uint8Array>('read', this.handle, 1 << 20);
      if (chunk.byteLength === 0) break;
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out;
  }

  protected async writeBytes(data: Uint8Array): Promise<number> {
    let done = 0;
    while (done < data.byteLength) {
      const n = await this.link.call<number>('write', this.handle, data.subarray(done, done + (1 << 20)));
      if (n <= 0) break;
      done += n;
    }
    return done;
  }
}

export class BinaryFile extends FileHandle {
  /** Reads up to `length` bytes (the rest of the file if omitted). */
  read(length?: number): Promise<Uint8Array> {
    return this.readBytes(length);
  }
  write(data: Uint8Array | ArrayBuffer): Promise<number> {
    return this.writeBytes(data instanceof Uint8Array ? data : new Uint8Array(data));
  }
}

export class TextFile extends FileHandle {
  async read(length?: number): Promise<string> {
    return new TextDecoder().decode(await this.readBytes(length));
  }
  write(data: string): Promise<number> {
    return this.writeBytes(encoder.encode(data));
  }
}

export interface FileEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
}

export interface FileStat {
  type: FileEntry['type'];
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface PortalInfo {
  port: number;
  url: string;
  /**
   * The process that started listening on the port (it called listen()): a server, not what started it
   * (stopPortal() ends that too). 0 where no process of the box did, or the box's kernel is older than
   * h5box.js (a frame's dist/ of an earlier version).
   */
  pid: number;
}

// --- external storage (begin) ---
/** What H5Box.mount() puts into the box. */
export type StorageSource =
  /**
   * Files of the page, read-only: File objects (an <input type=file>'s
   * FileList, a drop's files, showOpenFilePicker()'s) under their names, or
   * their webkitRelativePath when a directory was picked; or any Blob under
   * a path of your choosing ("dir/name").
   */
  | { type: 'files'; files: Iterable<File | { path: string; blob: Blob }> | ArrayLike<File | { path: string; blob: Blob }> }
  /**
   * A directory of the origin private file system, read and written, kept
   * across reloads: "a/b" below its root (created if missing; never the root
   * itself). For a box in a frame, the frame's origin's.
   */
  | { type: 'opfs'; directory: string }
  /** Under Node: a directory of the host, read and written in place. */
  | { type: 'host'; directory: string }
  /**
   * A directory of the user's disk, read and written in place: what
   * showDirectoryPicker() gives, or a dropped folder's
   * getAsFileSystemHandle() (Chromium; a directory of the origin private file
   * system works too). The page asks for the permission first, in a user
   * gesture (requestPermission({ mode: 'readwrite' }), or 'read' with
   * readOnly); the box sees what the user changes there meanwhile.
   * `local`: subdirectories that stay in the box's memory instead, hiding
   * what the disk has there (lost on unmount): paths from the directory
   * ("node_modules", "a/b"), or a name after "**" and a slash for a directory
   * of that name at any depth; either after "!" leaves out what it names
   * ("!packages/legacy/node_modules"). `localVolume`: they are kept in this
   * volume instead (as `type: 'volume'`'s store, key and compress), across
   * unmounts and reloads, mounted again with the same options; not in a
   * snapshot (docs/volumes.md). A git repository at its root: see readGitIndex().
   * `handle` may also be an object of the embedder's own with the interface
   * (DirHandleLike: its files in storage of its own), which this page then
   * serves to the box (after a change it makes through it: invalidate()).
   * A directory mounted again, or one inside another mounted, is told by the
   * handles (isSameEntry(), resolve()): a file is then one file whichever
   * mount reaches it. See docs/local-dir.md.
   */
  | { type: 'directory'; handle: FileSystemDirectoryHandle | DirHandleLike; local?: string[]; localVolume?: LocalVolume }
  /**
   * A volume: a filesystem of the box's own, in its memory, which the box
   * writes to `store` in the background as layers and lays again from there
   * when mounted, its files read as they are used (docs/volumes.md). `store`
   * is an object of this page (indexedDbVolumeStore(), or the embedder's own
   * VolumeStore), which this page serves to the box; `key` names the volume:
   * one box at a time mounts it (EBUSY). `compress`: deflate the layers
   * (default true); `size`: bytes it may hold (default 4 GiB).
   */
  | { type: 'volume'; store: VolumeStore; key: string; compress?: boolean; size?: number };

export type { MountInfo, VolumeStatus };
// --- external storage (end) ---

export interface PortalRequest {
  method?: string;
  /** Path and query string, starting with "/". */
  path: string;
  headers?: [string, string][] | Record<string, string>;
  body?: Uint8Array | string | null;
  /** Aborts the request; the connection in the box is closed. */
  signal?: AbortSignal | null;
  /**
   * Resolve as soon as the response head has arrived, with the body as a
   * stream that delivers bytes as the server sends them.
   */
  stream?: boolean;
}

/** A response whose body streams (see PortalRequest.stream). */
export type PortalStreamResponse = StreamedResponse;
export type { BoxConnection };
export { BoxWebSocket };
// --- relay (begin) ---
export type { PortalShare, ShareOptions, ShareState };
// --- relay (end) ---
export type { CaptureOptions, PortalCapture };

export interface WebSocketOptions {
  /** More handshake headers, such as Origin or Cookie. */
  headers?: [string, string][] | Record<string, string>;
}

export interface PortalResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
}

export interface PortalOptions {
  /**
   * URL of h5box's portal service worker script (portal.sw.js). It must be
   * served from a path whose scope covers `prefix` (normally the site root).
   * A box in a frame (BootOptions.frame) uses the frame's own and ignores this.
   */
  serviceWorkerUrl?: string | URL;
  /** URL path prefix that portals live under. Default: "/__portal__/". */
  prefix?: string;
  /**
   * A Content-Security-Policy that every response of the box's portals
   * carries, besides the headers of the box's server, which are left as
   * they are: browsers enforce every policy a response has, so this can only
   * tighten what a page of the box may load and connect to (fetch, images,
   * WebSockets, workers, ...). One policy of printable ASCII, without commas
   * or double quotes, at most 4096 characters; anything else fails with
   * EINVAL. It holds back a page written carelessly, or led to load what it
   * should not; it is no boundary for a page that sets out to get around it:
   * a page of the box shares its origin with the box's frame (or with this
   * page, without a frame), and can reach other documents of that origin,
   * its storage and its service worker (docs/architecture.md, Portal:
   * 嵌入方追加的 CSP).
   *
   * It goes into the URL the portal service worker is registered with, and
   * that worker serves every box of its origin: the policy is one per origin,
   * the latest enablePortals() call's (with a policy, another one or none),
   * and boxes of that origin that asked for another get a "warn" log of it
   * (onLog). Give every box of an origin the same. It holds only while it
   * keeps the box's pages from registering a service worker of their origin:
   * with worker-src 'none' (or blob:), or where worker-src is missing,
   * child-src, script-src or default-src the same; enablePortals() logs a
   * "warn" (onLog) for a policy that does not.
   */
  csp?: string;
}

/**
 * @internal Serves the portals of box `box` where its origin is (this page,
 * or the box's frame); resolves with the URL that "<port>/" is appended to.
 * `replaced` hears that the portals of that origin get another policy than
 * `options.csp` (null: none) from now on: a later call on the origin gave it.
 */
export interface PortalHost {
  (box: string, options: PortalOptions, replaced: (csp: string | null) => void): Promise<string>;
  /**
   * Hands a capture request (capturePortal()) to the portal service worker, with the port its document answers on;
   * set by a call, null (or not there) where that worker, or the frame, takes none: it is older than h5box.js.
   */
  capture?: ((request: CaptureRequest, reply: MessagePort) => void) | null;
}

/** Portals on this page's origin. */
function pagePortals(link: KernelLink): PortalHost {
  const host: PortalHost = async (box, options, replaced) => {
    if (!options.serviceWorkerUrl) throw new H5BoxError('portals need the URL of portal.sw.js (serviceWorkerUrl)', E.INVAL);
    // Isolated: a box's document would share this page's process (Chromium), and a loop in it would hold up this page.
    await servePortals(link, box, options.serviceWorkerUrl, options.csp, replaced, true);
    host.capture = workerCaptures() ? requestCapture : null;
    return new URL(`${options.prefix ?? PORTAL_PREFIX}${box}/`, location.href).href;
  };
  return host;
}

function envList(env: RunOptions['env']): string[] {
  if (!env) return [];
  return Array.isArray(env) ? env : Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

function entryType(dtype: number): FileEntry['type'] {
  if (dtype === A.DT_REG) return 'file';
  if (dtype === A.DT_DIR) return 'directory';
  if (dtype === A.DT_LNK) return 'symlink';
  return 'other';
}

const DEFAULT_ENV: Record<string, string> = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  HOME: '/root',
  USER: 'root',
  TERM: 'xterm-256color',
  LANG: 'C.UTF-8',
  // Playwright refuses linux/wasm32 unless overridden; keeping arch override here lets unmodified Playwright work without altering npm's wasm32 detection.
  PLAYWRIGHT_HOST_PLATFORM_OVERRIDE: 'ubuntu24.04-x64',
};

/**
 * H5Box.mountImage() over `link`. `first` is boot()'s: what the page read of an image from a URL while the kernel
 * started (src/shared/image-head.ts).
 */
export function mountImageOver(link: KernelLink, image: string | URL | Uint8Array | Blob, sha256: string | null, first?: ImageFirst | null): Promise<ImageInfo> {
  const location = (globalThis as { location?: { href: string } }).location;
  const source =
    image instanceof Uint8Array ? image : image instanceof Blob ? handedOver(image) : location ? new URL(String(image), location.href).href : String(image);
  const given = first && typeof source === 'string' ? handing({ ...first }, [first.bytes.buffer as ArrayBuffer]) : undefined;
  return link.call<ImageInfo>('mountImage', source, sha256, given);
}

const portalsEnabledCheck = new WeakMap<H5Box, () => boolean>();

/** @internal Whether box.enablePortals() has succeeded for `box`. */
export function isPortalsEnabled(box: H5Box): boolean {
  return portalsEnabledCheck.get(box)?.() ?? false;
}

/**
 * A box: one kernel with its filesystem, processes and terminals.
 *
 * Create one with the platform-specific `boot()` function; this class only
 * depends on a KernelLink, so it works the same in a browser and in Node.
 */
export class H5Box {
  /** A box with its kernel; boot({ fallback: 'lite' }) may give a lite one instead (LiteBox, docs/lite.md). */
  readonly mode = 'full' as const;
  private readonly link: KernelLink;
  private readonly portalHost: PortalHost;
  private readonly terminals = new Map<number, Terminal>();
  private readonly waiters = new Map<number, { exit: (status: number, limits: LimitHit[], writeBack?: string[]) => void; fail: (err: Error) => void }>();
  private readonly stdio = new Map<number, { out?: (d: Uint8Array) => void; err?: (d: Uint8Array) => void }>();
  /**
   * What came for a pid before the answer to its spawn did (the kernel serves calls between the two): its output
   * in order, its exit. Kept while a spawn is unanswered (`spawning`); what no answer claimed goes once none is.
   */
  private readonly early = new Map<number, { out: [1 | 2, Uint8Array][]; exit?: [number, LimitHit[], string[]?] }>();
  private spawning = 0;
  private limitListeners: ((event: LimitEvent) => void)[] = [];
  private portalListeners: ((portal: PortalInfo) => void)[] = [];
  private portalCloseListeners: ((port: number) => void)[] = [];
  /** The process that made each listening port listen, as the kernel told (PortalInfo.pid). */
  private readonly listenerPids = new Map<number, number>();
  // --- relay (begin) ---
  private shares: Shares | null = null;
  // --- relay (end) ---
  /** Identifies this box to the portal service worker. */
  readonly id: string = Math.random().toString(36).slice(2, 10);
  /** What happened in the box, when it was booted with `audit` (docs/audit.md). */
  readonly audit: BoxAudit;
  /** Windows of graphical programs: headless, or shown on a page (docs/display.md). */
  readonly display: BoxDisplay;
  // --- sound (begin) ---
  /** The sound programs play through /dev/dsp: whether it waits for a gesture, resume(), volume (docs/audio.md). */
  readonly audio: BoxAudio;
  private readonly sound: AudioControl;
  // --- sound (end) ---
  /** Serial ports the user grants in the browser, as /dev/ttyUSB<n>: request(), ports(), onChange() (docs/serial.md). */
  readonly serial: BoxSerial;
  private logListeners: ((level: string, message: string) => void)[] = [];
  /** Maps a listening port to the URL it can be reached at (set by the embedder). */
  portalUrl: ((port: number) => string) | null = null;
  /** What capturePortal() goes by: where the portals are (null: not enabled), and their policy in force. */
  private portals: { base: string | null; policy: string | null } = { base: null, policy: null };
  /** Default environment for run(); merged under the caller's variables. */
  env: Record<string, string> = { ...DEFAULT_ENV };

  /** A box in a frame on another origin (BootOptions.frame). */
  private readonly framed: boolean;
  /** Directory mounts with a git repository whose index the overlay follows (readGitIndex), their pending re-reads, and those under way. */
  private readonly gitMounts = new Set<string>();
  private readonly gitRereads = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly gitReading = new Map<string, Promise<void>>();
  /** What ends each directory this page serves to the kernel (mountDirectory()), until it is unmounted. */
  private readonly served = new Set<() => void>();
  /** Those directories' handles, which tell the kernel which of them reach the same directory (shared/dir-overlap.ts). */
  private readonly servedDirs = new ServedDirs();
  /** Of `served`: the volumes' stores, until the kernel is done with them (the volume went). */
  private readonly volumes = new Set<() => void>();
  /**
   * Where volumesPending is read: memory the kernel shares and writes; else (in a frame) what it last told; once asked for.
   * A kernel that knows no watchVolumes (an older frame's) tells nothing: then, whether a volume is mounted.
   */
  private pendingFlag: Int32Array | null = null;
  private pendingTold = false;
  private pendingUntold = false;
  private pendingWatched: Promise<void> | null = null;

  private readonly starter: BoxStarter | null;

  /**
   * `portals` serves portals where they are not on this page's origin (a box
   * in a frame); `starter` starts the boxes clone() makes; `audit`: the box
   * keeps an audit record (BootOptions.audit); `screens` shows its display on
   * a page (none under Node).
   */
  constructor(link: KernelLink, portals?: PortalHost, starter?: BoxStarter, audit = false, screens?: ScreenHost, flushOnShutdown = false) {
    this.link = link;
    this.starter = starter ?? null;
    this.framed = portals !== undefined;
    if (flushOnShutdown) flushOnClose.add(this);
    this.portalHost = portals ?? pagePortals(link);
    this.audit = new BoxAudit(link, audit);
    this.display = new BoxDisplay(link, () => this.env, screens, () => this.portals.base);
    // --- sound (begin) ---
    this.sound = boxAudio(link);
    this.audio = this.sound.audio;
    // --- sound (end) ---
    this.serial = boxSerial(link);
    // --- host commands (begin) ---
    this.hostCommands = new HostCommandHost(link, this);
    // --- host commands (end) ---
    portalsEnabledCheck.set(this, () => this.portals.base !== null);
    link.onEvent((event) => this.onEvent(event));
    // Stopped on its own (onFailure): the processes it ran end with its error, and what this page serves for it ends too.
    link.onFailure?.((err) => {
      for (const w of this.waiters.values()) w.fail(err);
      this.waiters.clear();
      this.shares?.close(); // relay
      this.hostCommands.close();
      this.display.remove();
      this.sound.remove(); // sound
      for (const end of this.served) end();
    });
  }

  // --- host commands (begin) ---
  // Commands of the box that functions of the embedder carry out (api/hostcmd.ts, docs/host-commands.md).
  /** @internal */
  readonly hostCommands: HostCommandHost;

  /**
   * Makes `name` a command of the box that `command` carries out here, on
   * PATH as /usr/local/bin/<name> (ahead of the image's own commands of that
   * name). Again for a registered name: a new handler and description. Fails
   * (EEXIST) if a file that is not its stub is at that place.
   */
  async registerCommand(name: string, command: HostCommandHandler | HostCommand): Promise<void> {
    await this.hostCommands.register(name, command);
  }

  /** Takes a host command away: calls in progress go on; a later one fails with exit code 127. Returns whether it was registered. */
  unregisterCommand(name: string): Promise<boolean> {
    return this.hostCommands.unregister(name);
  }

  /** The host commands registered. */
  commands(): HostCommandInfo[] {
    return this.hostCommands.list();
  }
  // --- host commands (end) ---

  private onEvent(event: ServiceEvent): void {
    switch (event.type) {
      case 'tty-output':
        this.terminals.get(event.tty)?.output(event.data);
        break;
      case 'stdio': {
        const s = this.stdio.get(event.pid);
        if (s) (event.fd === 1 ? s.out : s.err)?.(event.data);
        else this.earlyOf(event.pid)?.out.push([event.fd, event.data]);
        break;
      }
      case 'exit': {
        const waiter = this.waiters.get(event.pid);
        if (waiter) {
          this.waiters.delete(event.pid);
          waiter.exit(event.status, event.limits, event.writeBack);
        } else {
          const early = this.earlyOf(event.pid);
          if (early) early.exit = [event.status, event.limits, event.writeBack];
        }
        this.stdio.delete(event.pid);
        break;
      }
      case 'listen':
        if (!event.listening) {
          this.listenerPids.delete(event.port);
          for (const l of this.portalCloseListeners) l(event.port);
        } else {
          this.listenerPids.set(event.port, event.pid);
          this.announcePortal(event.port);
        }
        break;
      case 'log':
        for (const l of this.logListeners) l(event.level, event.message);
        break;
      case 'limit':
        for (const l of this.limitListeners) l(event.event);
        break;
      // --- host commands (begin) ---
      case 'hostcmd':
      case 'hostcmd-end':
        this.hostCommands.event(event);
        break;
      // --- host commands (end) ---
      case 'audit':
        this.audit.deliver(event.events);
        break;
      case 'windows':
        this.display.deliver(event.windows);
        break;
      case 'apps':
        this.display.deliverApps();
        break;
      case 'operator':
        this.display.deliverOperator(event.operator);
        break;
      case 'webAsk':
        this.display.answerLink(event);
        break;
      case 'fileAsk':
        this.display.answerFile(event);
        break;
      case 'fileAskGone':
        this.display.fileAskGone(event.ask);
        break;
      // --- sound (begin) ---
      case 'audio':
        this.sound.deliver(event.state);
        break;
      // --- sound (end) ---
      case 'volumes-pending':
        this.pendingTold = event.pending;
        break;
      case 'outside-change': {
        // The index changed outside (a branch switched on the host): read it again, once things settle.
        const mount = event.path.endsWith('/.git/index') ? event.path.slice(0, -'/.git/index'.length) : null;
        if (!mount || !this.gitMounts.has(mount)) break;
        clearTimeout(this.gitRereads.get(mount));
        this.gitRereads.set(
          mount,
          setTimeout(() => {
            this.gitRereads.delete(mount);
            // One at a time; unmount() waits for it (the box's git runs in the mount).
            const reading: Promise<void> = (this.gitReading.get(mount) ?? Promise.resolve())
              .then(async () => {
                if (this.gitMounts.has(mount)) await this.readGitIndex(mount).catch(() => {});
              })
              .finally(() => {
                if (this.gitReading.get(mount) === reading) this.gitReading.delete(mount);
              });
            this.gitReading.set(mount, reading);
          }, 100),
        );
        break;
      }
    }
  }

  /** Where what comes for `pid` before the answer to its spawn is kept; none while no spawn is unanswered. */
  private earlyOf(pid: number) {
    if (this.spawning === 0) return null;
    let early = this.early.get(pid);
    if (!early) this.early.set(pid, (early = { out: [] }));
    return early;
  }

  // --- terminals ---------------------------------------------------------------------

  /** Creates a terminal whose output is delivered to `onOutput`. */
  async createCustomTerminal(options: TerminalOptions): Promise<Terminal> {
    const id = await this.link.call<number>('createTty', options.cols ?? 80, options.rows ?? 24);
    const term = new Terminal(this.link, id, options.onOutput);
    this.terminals.set(id, term);
    return term;
  }

  /** Connects an xterm.js instance (or compatible) as a terminal. */
  async createTerminal(xterm: XtermLike): Promise<Terminal> {
    const term = await this.createCustomTerminal({
      cols: xterm.cols,
      rows: xterm.rows,
      onOutput: (data) => xterm.write(data),
    });
    xterm.onData((data) => term.input(data));
    xterm.onBinary?.((data) => term.input(Uint8Array.from(data, (c) => c.charCodeAt(0))));
    xterm.onResize?.(({ cols, rows }) => term.resize(cols, rows));
    return term;
  }

  // --- processes -----------------------------------------------------------------------

  /** Starts `executable` with `args`. Awaiting the result yields the exit code. */
  run(executable: string, args: string[] = [], options: RunOptions = {}): Process {
    const env = [...envList(this.env), ...envList(options.env)];
    const req: SpawnRequest = {
      path: executable,
      argv: [executable.slice(executable.lastIndexOf('/') + 1), ...args],
      env,
      cwd: options.cwd,
      tty: options.terminal?.id,
      stdin: typeof options.stdin === 'string' ? encoder.encode(options.stdin) : options.stdin,
      openStdin: options.openStdin,
      limits: options.limits,
      writable: options.writable,
    };
    this.spawning++;
    const started = this.link.call<number>('spawn', req);
    const answered = (): void => {
      if (--this.spawning === 0) this.early.clear();
    };
    const exited = started.then(
      (pid) =>
        new Promise<ExitStatus>((resolve, reject) => {
          const finish = (status: number, limitsHit: LimitHit[], writeBackErrors?: string[]): void => {
            const signal = status & 0x7f;
            const code = signal === 0 ? (status >> 8) & 0xff : null;
            const failed = writeBackErrors?.length ? { writeBackErrors } : {};
            resolve({ code, signal: signal === 0 ? null : signal, ...(limitsHit.length > 0 ? { limitsHit } : {}), ...failed });
          };
          const early = this.early.get(pid);
          this.early.delete(pid);
          answered();
          for (const [fd, data] of early?.out ?? []) (fd === 1 ? options.onStdout : options.onStderr)?.(data);
          if (early?.exit) return finish(...early.exit);
          this.stdio.set(pid, { out: options.onStdout, err: options.onStderr });
          this.waiters.set(pid, { exit: finish, fail: reject });
        }),
      (err) => {
        answered();
        throw err;
      },
    );
    return new Process(this.link, started, exited);
  }

  /**
   * Runs a command to completion and collects its output: a string runs with
   * `/bin/sh -c`, an array is a program (looked up on PATH) and its arguments.
   * A timeout or an abort ends the command with everything it started; output
   * beyond the limit keeps its start and its end. A program that reads stdin
   * gets end-of-file unless `stdin` is given.
   */
  exec(command: string | string[], options: ExecOptions & { encoding: 'buffer' }): Promise<ExecResult<Uint8Array>>;
  exec(command: string | string[], options?: ExecOptions): Promise<ExecResult<string>>;
  exec(command: string | string[], options: ExecOptions = {}): Promise<ExecResult<string | Uint8Array>> {
    return exec(this, command, options);
  }

  /** Lists the processes currently in the box. */
  processes(): Promise<ProcessInfo[]> {
    return this.link.call<ProcessInfo[]>('ps');
  }

  /** Sends a signal (default SIGTERM) to a process, or with a negative pid to a process group, as kill(2). */
  kill(pid: number, signal: number = A.SIG.TERM): Promise<void> {
    return this.link.call('kill', pid, signal);
  }

  /**
   * Ends a process and everything it started (its descendants, its process
   * group, and if the host started it, every process started under it even
   * when its parent is gone): SIGTERM, then SIGKILL to what is left after
   * `graceMs` (default 2000), until none is left. Resolves once they are gone.
   */
  terminate(pid: number, options: { graceMs?: number } = {}): Promise<void> {
    return terminateTree(this, pid, options.graceMs);
  }

  /** @internal Sends `signal` (0: none) to the processes terminate() would end; resolves with how many were alive. */
  signalTree(pid: number, signal: number): Promise<number> {
    return this.link.call<number>('signalTree', pid, signal);
  }

  /**
   * Memory, CPU time and threads of each process, of each group the host
   * started (with its limits) and of the whole box, and the limits that took
   * effect so far (docs/limits.md).
   */
  usage(): Promise<BoxUsage> {
    return this.link.call<BoxUsage>('usage');
  }

  /**
   * The processes `pid` (a shell) starts from now on, and what they start, go
   * into a group of their own with `limits`: a command it runs. They, and the
   * shell itself meanwhile, may change the mounts of `writable` (mount
   * points of mounts whose changes need a grant; RunOptions.writable). Until
   * endCommand(pid), which says which limits took effect. Resolves with the
   * group's id (usage().groups).
   */
  startCommand(pid: number, limits: CommandLimits, writable?: string[]): Promise<number> {
    return this.link.call<number>('startCommand', pid, limits, writable);
  }

  /**
   * Ends startCommand(): the command's grants are revoked, and what it wrote
   * under them written back. Resolves then, with the limits that took effect
   * for the command and what could not be written back ("path: error").
   */
  async endCommand(pid: number): Promise<CommandEnd> {
    const r = await this.link.call<LimitHit[] | { limitsHit: LimitHit[]; writeBack?: string[] }>('endCommand', pid, true);
    // (A kernel older than this script, a frame's, gives the limits alone.)
    if (Array.isArray(r)) return { limitsHit: r };
    return { limitsHit: r.limitsHit, ...(r.writeBack?.length ? { writeBackErrors: r.writeBack } : {}) };
  }

  /** Called when one of the box's limits or a command's takes effect: at once, then at most once a second for the same limit. */
  onLimit(listener: (event: LimitEvent) => void): () => void {
    this.limitListeners.push(listener);
    return () => {
      this.limitListeners = this.limitListeners.filter((l) => l !== listener);
    };
  }

  // --- filesystem ------------------------------------------------------------------------

  createDirectory(path: string, options: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    return this.link.call('mkdir', path, options.recursive ?? false, options.mode ?? 0o755);
  }

  /** Creates (or truncates) a file and opens it for reading and writing. */
  async createFile(path: string, mode: 'binary'): Promise<BinaryFile>;
  async createFile(path: string, mode: 'utf-8'): Promise<TextFile>;
  async createFile(path: string, mode: 'binary' | 'utf-8'): Promise<BinaryFile | TextFile> {
    const h = await this.link.call<number>('open', path, A.O_RDWR | A.O_CREAT | A.O_TRUNC, 0o644);
    return mode === 'binary' ? new BinaryFile(this.link, h) : new TextFile(this.link, h);
  }

  /** Opens an existing file for reading and writing. */
  async openFile(path: string, mode: 'binary'): Promise<BinaryFile>;
  async openFile(path: string, mode: 'utf-8'): Promise<TextFile>;
  async openFile(path: string, mode: 'binary' | 'utf-8'): Promise<BinaryFile | TextFile> {
    const h = await this.link.call<number>('open', path, A.O_RDWR, 0);
    return mode === 'binary' ? new BinaryFile(this.link, h) : new TextFile(this.link, h);
  }

  /** Writes a whole file, creating parent directories as needed. */
  writeFile(path: string, data: string | Uint8Array, options: { mode?: number } = {}): Promise<void> {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    return this.link.call('writeFile', path, bytes, options.mode ?? 0o644);
  }

  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf-8'): Promise<string>;
  async readFile(path: string, encoding?: 'utf-8'): Promise<Uint8Array | string> {
    const bytes = await this.link.call<Uint8Array>('readFile', path);
    return encoding ? new TextDecoder().decode(bytes) : bytes;
  }

  async readDirectory(path: string): Promise<FileEntry[]> {
    const entries = await this.link.call<{ name: string; type: number }[]>('readdir', path);
    return entries.map((e) => ({ name: e.name, type: entryType(e.type) }));
  }

  async stat(path: string): Promise<FileStat> {
    const st = await this.link.call<KStat>('stat', path, true);
    return { type: entryType(A.modeToDtype(st.mode)), size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtime };
  }

  exists(path: string): Promise<boolean> {
    return this.link.call<boolean>('exists', path);
  }

  remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    return this.link.call('remove', path, options.recursive ?? false);
  }

  rename(from: string, to: string): Promise<void> {
    return this.link.call('rename', from, to);
  }

  symlink(target: string, path: string): Promise<void> {
    return this.link.call('symlink', target, path);
  }

  chmod(path: string, mode: number): Promise<void> {
    return this.link.call('chmod', path, mode);
  }

  /**
   * Installs files that are downloaded only when first opened. This is how a
   * large system image is made available without paying for it at boot.
   */
  installFiles(files: LazyFileSpec[]): Promise<void> {
    return this.link.call('installLazyFiles', files);
  }

  /**
   * Adds the files of a root filesystem image (*.h5img, see tools/mkimage.mjs)
   * from its URL or its bytes. Only the image's index is read now; a file's
   * contents are read when it is first opened, from a URL in Range requests
   * that are cached across page loads. The image's entries replace those at
   * the same paths; directories are merged.
   *
   * `sha256`: the image's digest (64 hex digits, as tools/mkimage.mjs and
   * exportSnapshot() give it), kept where nothing in the box's origin can
   * write it. Every byte read then traces back to it: a chunk in the cache
   * that does not match is read again, a header and index from the source
   * that do not match fail the mount (EIO, both values in the message), a
   * chunk that does not fails that read (EIO). An image of version 1 or 2
   * cannot be pinned (EINVAL); nor a layer over one. Without it, chunks are
   * checked too, against damage only (docs/snapshots.md, 格式与完整性).
   */
  mountImage(image: string | URL | Uint8Array | Blob, options: { sha256?: string } = {}): Promise<ImageInfo> {
    return mountImageOver(this.link, image, options.sha256 ?? null);
  }

  // --- snapshots (docs/snapshots.md) -------------------------------------------------------

  /** Records the box's filesystem as it is now, in memory; see restoreSnapshot() and exportSnapshot(). */
  snapshot(): Promise<SnapshotInfo> {
    return this.link.call<SnapshotInfo>('snapshot');
  }

  listSnapshots(): Promise<SnapshotInfo[]> {
    return this.link.call<SnapshotInfo[]>('listSnapshots');
  }

  /** Puts the filesystem back as snapshot `id` has it; by default ends every process first. */
  restoreSnapshot(id: number, options: RestoreOptions = {}): Promise<RestoreInfo> {
    return this.link.call<RestoreInfo>('restoreSnapshot', id, options);
  }

  dropSnapshot(id: number): Promise<void> {
    return this.link.call('dropSnapshot', id);
  }

  /**
   * Writes snapshot `id` (or the filesystem as it is now) as a layer over the
   * box's image: a Blob to keep (OPFS, IndexedDB, a server) and to boot
   * other boxes from (BootOptions.snapshot), which read it as they use it.
   */
  exportSnapshot(id: number | null = null, options: ExportOptions = {}): Promise<ExportInfo> {
    return this.link.call<ExportInfo>('exportSnapshot', id, options);
  }

  /**
   * Starts another box with this box's filesystem as it is now; from then on
   * each has its own changes. The images below are mounted again (from the
   * same URLs, cached once), the rest is a layer that both keep in memory
   * (exportSnapshot(null, { compress: false })). `overrides`: the new box's
   * boot options (boot()'s in a page, bootH5Box()'s under Node), by default
   * this box's; rootfs and snapshot are this box's. Processes, mounts
   * (volumes among them) and snapshots are not cloned.
   */
  async clone(overrides: object = {}): Promise<H5Box> {
    if (!this.starter) throw new H5BoxError('this box cannot start others: it was not booted with boot() or bootH5Box()');
    const [{ blob }, images] = await Promise.all([
      this.exportSnapshot(null, { compress: false }),
      this.link.call<MountedImage[]>('imageSources'),
    ]);
    return this.starter(images, blob, overrides);
  }

  // --- external storage (begin) ---

  /**
   * Mounts storage outside the box's memory at `path` (created if missing).
   * Programs read and write its files in place, in pieces, so they can be as
   * large as the storage holds (gigabytes); nothing is copied in. What
   * differs from a Linux filesystem: docs/architecture.md, 外部存储.
   */
  async mount(path: string, source: StorageSource, options: { readOnly?: boolean; git?: boolean; writable?: 'always' | 'granted' } = {}): Promise<MountInfo> {
    if (source.type === 'volume') return this.mountVolume(path, source, options);
    const readOnly = options.readOnly ?? false;
    // writable: 'granted' goes as an object, which a kernel older than this script (a frame's) takes for readOnly.
    const how = options.writable === undefined || options.writable === 'always' ? readOnly : { readOnly, writable: options.writable };
    let info: MountInfo;
    if (source.type === 'directory') info = await this.mountDirectory(path, source, readOnly, how);
    else {
      let spec: MountSource;
      if (source.type === 'files') {
        const files = Array.from(source.files, (f) =>
          f instanceof Blob ? { path: (f as File).webkitRelativePath || (f as File).name, blob: handedOver(f) } : { path: f.path, blob: handedIfBlob(f.blob) },
        );
        spec = { type: 'blobs', files };
      } else spec = source;
      info = await this.link.call<MountInfo>('mount', path, spec, how);
    }
    if (typeof how === 'object' && info.writable === undefined) {
      // Such a kernel mounted it read-only and says nothing of grants: undone and refused, never left looking granted.
      await this.link.call('unmount', path).catch(() => {});
      throw new H5BoxError(`EOPNOTSUPP: the box's kernel is older than h5box.js and has no writable: 'granted' mounts (unmounted ${path})`, E.OPNOTSUPP);
    }
    // A repository at the root of a directory (and git in the box): its index says what the disk cannot hold for the box.
    if (source.type === 'directory' && options.git !== false && (await this.readGitIndex(path).catch(() => null))) this.gitMounts.add(path);
    return info;
  }

  private async mountDirectory(path: string, source: StorageSource & { type: 'directory' }, readOnly: boolean, how: boolean | object): Promise<MountInfo> {
    const handle = source.handle as unknown as DirHandleLike;
    const refused = source.localVolume === undefined ? null : localVolumeError(source.localVolume, source.local, isVolumeStore);
    if (refused) throw new H5BoxError(`EINVAL: ${refused} (docs/volumes.md)`, E.INVAL);
    // The volume its local subdirectories are kept in: its store goes to the kernel as a volume's does.
    if (source.localVolume) await this.watchVolumes();
    const kept = source.localVolume && this.serveVolume(source.localVolume.store);
    const local = { local: source.local, ...(kept && { localVolume: { ...source.localVolume!, store: kept.store } }) };
    let info: MountInfo;
    try {
      // The browser's own handle goes to the kernel's worker (cloned) and is used there, with no hop through this page;
      // under Node any object does, the kernel being in this thread.
      if (!this.framed && (this.link.local || browserHandle(handle))) {
        info = await this.link.call<MountInfo>('mount', path, { type: 'directory', handle, ...local } satisfies MountSource, how);
      } else {
        // Neither a handle to a frame on another origin (it does not deserialize there) nor an object of the embedder's
        // (it does not clone) gets there: this page keeps it and does the box's file operations, over a port, until the
        // box unmounts it (its end of the port ends this one), shuts down or stops. It tells the kernel which of the
        // directories it serves this one reaches too (the kernel cannot ask their handles).
        info = await this.servedDirs.add(handle, async (key, overlaps) => {
          const access = await handleAccess(handle, readOnly).catch((err) => Promise.reject(new H5BoxError(err.message, err.errno)));
          const channel = new MessageChannel();
          const end = (): void => {
            this.served.delete(end);
            this.servedDirs.forget(key);
            access.close();
            channel.port1.close();
          };
          this.served.add(end);
          serveAccess({ ...access, close: end }, channel.port1);
          const spec: MountSource = { type: 'directory', port: channel.port2, name: access.name, ...local, key, overlaps };
          return this.link.call<MountInfo>('mount', path, spec, how).catch((err) => {
            end();
            throw err;
          });
        });
      }
    } catch (err) {
      kept?.end();
      throw err;
    }
    // A kernel older than this script (a frame's) keeps them in memory, saying nothing: undone and refused, never left looking kept.
    if (kept && !(await this.link.call('volumeStatus', path).then(() => true, () => false))) {
      await this.link.call('unmount', path).catch(() => {});
      kept.end();
      throw new H5BoxError(`EOPNOTSUPP: the box's kernel is older than h5box.js and keeps no local directories in a volume (unmounted ${path})`, E.OPNOTSUPP);
    }
    return info;
  }

  private async mountVolume(path: string, source: StorageSource & { type: 'volume' }, options: { readOnly?: boolean; git?: boolean; writable?: string }): Promise<MountInfo> {
    const limited = options.readOnly === true ? 'readOnly' : (options.writable ?? 'always') !== 'always' ? `writable: '${options.writable}'` : null;
    const refused = limited
      ? `${limited}: a volume is always writable (one box at a time mounts it)`
      : options.git === true
        ? "git: a volume keeps its files' modes and links itself, with no index to read"
        : !isVolumeStore(source.store)
          ? 'store: not a VolumeStore (list, get, put and delete)'
          : null;
    if (refused) throw new H5BoxError(`EINVAL: ${refused} (docs/volumes.md)`, E.INVAL);
    const { key, compress, size } = source;
    await this.watchVolumes();
    const { store, end } = this.serveVolume(source.store);
    return this.link.call<MountInfo>('mountVolume', path, store, { key, compress, size }).catch((err) => {
      end();
      throw err;
    });
  }

  /**
   * A volume's store as the kernel takes it: under Node, as it is (the kernel is in this thread); otherwise a port on
   * which this page serves it to the kernel's worker (in a frame too) until the kernel is done with it (the volume
   * went), watching the page go meanwhile (watchLeaving). `end`: lets go of it at once (the mount was refused).
   */
  private serveVolume(store: VolumeStore): { store: VolumeStore | MessagePort; end: () => void } {
    if (this.link.local) return { store, end: () => {} };
    const channel = new MessageChannel();
    const end = (): void => {
      this.served.delete(end);
      if (this.volumes.delete(end) && this.volumes.size === 0) this.watchLeaving(false);
      channel.port1.close();
    };
    serveStore(store, channel.port1, end);
    this.served.add(end);
    this.volumes.add(end);
    this.watchLeaving(true);
    return { store: channel.port2, end };
  }

  /**
   * While volumes are mounted: when this page goes to the background or away (hidden, pagehide), what they
   * have not committed yet is committed at once, not waited for (as sync() does). The best this page can do:
   * a tab closed or a page navigated away may end before it is done.
   */
  private watchLeaving(on: boolean): void {
    if (typeof document === 'undefined' || typeof addEventListener !== 'function') return;
    const how = on ? 'addEventListener' : 'removeEventListener';
    document[how]('visibilitychange', this.leaving);
    globalThis[how]('pagehide', this.leaving);
  }

  private readonly leaving = (ev: Event): void => {
    if (ev.type === 'pagehide' || document.visibilityState === 'hidden') this.sync().catch(() => {});
  };

  /**
   * Whether a volume of this box has changes not committed yet (volumeStatus()'s `pending`, of any of them), read
   * at once with no call to the kernel: a page can ask it in `beforeunload`. False while none is mounted.
   */
  get volumesPending(): boolean {
    if (this.pendingFlag) return Atomics.load(this.pendingFlag, 0) === 1;
    return this.pendingUntold ? this.volumes.size > 0 : this.pendingTold;
  }

  /** Has the kernel keep volumesPending, before the first volume is mounted (a kernel older than this script cannot). */
  private watchVolumes(): Promise<void> {
    if (!this.pendingWatched) {
      // A box in a frame is on another origin: no memory is shared with it, it tells.
      const flag = !this.framed && typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
      this.pendingWatched = this.link.call('watchVolumes', flag).then(
        () => void (this.pendingFlag = flag),
        () => void (this.pendingUntold = true),
      );
    }
    return this.pendingWatched;
  }

  /**
   * How the volume mounted on `path` stands (docs/volumes.md): whether it has changes not committed yet, its
   * last commit (`gen`, `committedAt`), how many layers its store has, and the last error until a commit succeeds.
   */
  volumeStatus(path: string): Promise<VolumeStatus> {
    return this.link.call<VolumeStatus>('volumeStatus', path);
  }

  /**
   * For a directory mounted at `path` with a git repository at its root:
   * reads the index (with the box's git) into the mount's overlay, which the
   * box keeps in memory and never writes to the disk: files the index has as
   * executable show mode 0755, symbolic links it has are there (the disk
   * holds neither for the box). mount() does this, and again when the index
   * changes outside the box where the browser says so (FileSystemObserver);
   * call it after switching branches outside otherwise. Resolves with how
   * many of each, or null when there is no repository (or no git).
   */
  async readGitIndex(path: string): Promise<{ executables: number; links: number } | null> {
    const found = await gitOverlay(this, path);
    if (!found) return null;
    await this.link.call('overlay', path, found.entries, true);
    return { executables: found.executables, links: found.links };
  }

  /**
   * For a directory mounted with mount(): the box forgets what it knows of `path` there (whether it is
   * there, its size, time and contents; a directory's list, and with `recursive` all below it), as when the
   * page has just changed it through the handle, which cannot tell the box (no FileSystemObserver). Every look
   * that starts once this resolves asks the storage again; a program watching (inotify) hears of what changed
   * without waiting for one. Asks the storage nothing itself. `path` need not exist yet; one that is on no
   * directory mount has nothing to forget (resolves all the same). See docs/local-dir.md.
   */
  invalidate(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    return this.link.call('invalidate', path, options.recursive === true);
  }

  /**
   * Unmounts what mount() mounted at `path`; fails with EBUSY, saying why, while a program uses it or something
   * is mounted inside it. A volume commits what it has first (a commit that fails fails this, and it stays):
   * once this resolves its store has all of it, and another box may mount it.
   */
  async unmount(path: string): Promise<void> {
    // The index is followed no more, and a re-read under way ends first: its git would hold the mount.
    const followed = this.gitMounts.delete(path);
    clearTimeout(this.gitRereads.get(path));
    this.gitRereads.delete(path);
    await this.gitReading.get(path);
    try {
      await this.link.call('unmount', path);
    } catch (err) {
      if (followed) this.gitMounts.add(path);
      throw err;
    }
  }

  /**
   * A file of the box as a File, for URL.createObjectURL() (a download, a
   * <video>) or anything else that takes one. A file on mounted storage is
   * not read to make it: the File reads the storage when it is read (it then
   * sees the file as it is; writing the file meanwhile can make reading fail).
   * Other files are copied.
   */
  getFile(path: string): Promise<File> {
    return this.link.call<File>('getFile', path);
  }
  // --- external storage (end) ---

  /**
   * Commits now what the volumes have not yet (they also commit on their own, docs/volumes.md): resolves once
   * all of it is stored, rejects if a volume's commit fails (volumeStatus() says why).
   */
  sync(): Promise<void> {
    return this.link.call('sync');
  }

  /**
   * Asks the browser to keep the storage of the box's origin when space runs short: navigator.storage.persist() in
   * the document whose origin it is (this page, or with BootOptions.frame the frame's), for the image cache and OPFS
   * mounts. Resolves with the browser's answer: Firefox asks the user first, Chromium and Safari decide by themselves.
   * Volumes are where their store is (indexedDbVolumeStore: this page's origin, which this page asks for itself).
   * Under Node, true: nothing evicts the host's files. EOPNOTSUPP where the document has no navigator.storage.
   */
  persistStorage(): Promise<boolean> {
    return this.link.persist ? this.link.persist() : persistHere();
  }

  // --- portals -----------------------------------------------------------------------------

  /**
   * Sends one HTTP request to a server listening on `port` inside the box.
   * The response comes whole, or with `stream: true` as soon as its head has
   * arrived, its body a stream; cancelling the stream or aborting `signal`
   * closes the connection.
   */
  fetch(port: number, request: PortalRequest & { stream: true }): Promise<PortalStreamResponse>;
  fetch(port: number, request: PortalRequest): Promise<PortalResponse>;
  fetch(port: number, request: PortalRequest): Promise<PortalResponse | PortalStreamResponse> {
    const headers = Array.isArray(request.headers) ? request.headers : Object.entries(request.headers ?? {});
    const body = typeof request.body === 'string' ? encoder.encode(request.body) : (request.body ?? null);
    const req = { method: request.method ?? 'GET', path: request.path, headers, body };
    return request.stream ? openResponse(this.link, port, req, request.signal) : fetchResponse(this.link, port, req, request.signal);
  }

  /** Opens a TCP connection to a server listening on `port` inside the box. */
  connect(port: number): Promise<BoxConnection> {
    return openConnection(this.link, port);
  }

  /**
   * Opens a WebSocket to a server listening on `port` inside the box. The
   * result behaves like the browser's WebSocket.
   */
  webSocket(port: number, path = '/', protocols?: string | string[], options: WebSocketOptions = {}): BoxWebSocket {
    const headers = Array.isArray(options.headers) ? options.headers : Object.entries(options.headers ?? {});
    return new BoxWebSocket(() => this.connect(port), {
      url: `ws://localhost:${port}${path}`,
      host: `localhost:${port}`,
      path,
      protocols,
      headers,
    });
  }

  /**
   * Gives every server in the box a URL on this origin, served by a service
   * worker that forwards requests into the box. Once enabled, onPortal()
   * listeners receive a URL that can be opened in an iframe or fetched.
   * For a box in a frame (BootOptions.frame), the URL is on the frame's
   * origin and works in iframes of this page: requests from this page use
   * box.fetch() instead, and browsers that partition storage by site
   * (Chromium among them) do not serve it in a tab of its own.
   */
  async enablePortals(options: PortalOptions = {}): Promise<void> {
    const bad = options.csp === undefined ? null : portalPolicyError(options.csp);
    if (bad) throw new H5BoxError(`EINVAL: enablePortals: csp ${bad}`, E.INVAL);
    const leak = options.csp === undefined ? null : portalPolicyLeak(options.csp);
    if (leak) {
      this.warn(
        `enablePortals: the csp lets the box's pages register a service worker of their origin (${leak}): ` +
          "one can register the portal service worker again with another policy, or none; add worker-src 'none' (or blob:)",
      );
    }
    const policy = options.csp ?? null;
    const base = await this.portalHost(this.id, options, (csp) => {
      this.portals.policy = csp;
      this.warn(
        `enablePortals: the portals of this box now carry ${csp === null ? 'no policy' : `the policy "${csp}"`}, not the one it was ` +
          'given: a later enablePortals() on their origin gave it (one policy per origin)',
      );
    });
    this.portals = { base, policy };
    this.portalUrl = (port) => `${base}${port}/`;
    // Servers that were already listening before portals were enabled.
    for (const port of await this.link.call<number[]>('listeningPorts')) this.announcePortal(port);
  }

  /** Tells onPortal()'s listeners of a listening port, once portals have URLs. */
  private readonly announcePortal = (port: number): void => {
    if (!this.portalUrl) return;
    const portal: PortalInfo = { port, url: this.portalUrl(port), pid: this.listenerPids.get(port) ?? 0 };
    for (const l of this.portalListeners) l(portal);
  };

  /**
   * Stops the server listening on TCP port `port` with what it belongs to: each process holding a socket that
   * listens there (several after a fork, or with SO_REUSEPORT), from it up through its parents in the same
   * command (what one box.exec(), run() or command of a shell session started, as `npm run dev` with the shell
   * and the server under it) short of init and of a terminal's shell, and all that this root started (as
   * terminate() would end it): SIGTERM, and SIGKILL to what is left after `graceMs` (default 2000). Not by
   * process group: a shell session has no job control, its background jobs share the shell's. Resolves once
   * the port no longer listens (onPortalClosed() has been told), with the pids it ended: none when nothing
   * listened. Fails with EBUSY, naming them, if processes it did not end still hold the socket; EPERM for a port
   * of the kernel's own helpers. docs/architecture.md, 按端口停服务.
   */
  async stopPortal(port: number, options: { graceMs?: number } = {}): Promise<number[]> {
    const { pids } = await this.link.call<PortService>('portService', port).catch((err) => {
      if (!isH5BoxError(err) || err.message !== 'unknown kernel method portService') throw err;
      throw new H5BoxError("EOPNOTSUPP: box.stopPortal(): the box's kernel is older than h5box.js (a frame's dist/ of an earlier version)", E.OPNOTSUPP);
    });
    await endProcesses(this, pids, options.graceMs);
    const left = await this.link.call<PortService>('portService', port);
    if (!left.listening) return pids;
    const held = left.holders.length ? `held by ${left.holders.map((h) => `${h.pid} (${h.comm})`).join(', ')}` : 'no process of the box holds it';
    throw new H5BoxError(`EBUSY: stopPortal(${port}): port ${port} still listens after ${pids.length} process${pids.length === 1 ? '' : 'es'} ended: ${held}`, E.BUSY);
  }

  /**
   * A picture of a page of the box, as the page itself draws it (its DOM redrawn; what it cannot draw is counted in
   * `missing`). `target`: an iframe of this page that shows a page of the box (as it is now: its scroll position, what
   * was typed into it; at its size: EINVAL for one that is not displayed, or has no width or height), or a port: its
   * `path` loaded afresh in an iframe that is not seen, `width` x `height` (default 1280 x 800), taken out again
   * afterwards: the way to capture a page whose preview is not shown. Needs enablePortals() first. The picture is the
   * box's page's word: an image of `type` only (no SVG), at most 64 MiB; use it as an image (createImageBitmap(),
   * <img>), never as HTML or SVG. EACCES where a policy keeps the drawing out (the portals' csp must let in scripts
   * and data: images of their origin), ETIMEDOUT after `timeoutMs` (default 15000). docs/architecture.md, Portal:
   * 截图.
   */
  capturePortal(target: HTMLIFrameElement | number, options?: CaptureOptions): Promise<PortalCapture> {
    const { base, policy } = this.portals;
    const send = this.portalHost.capture;
    return capturePortal(
      {
        box: this.id,
        base,
        policy,
        supported: !!send,
        listening: () => this.link.call<number[]>('listeningPorts'),
        send: (request, reply) => send?.(request, reply),
      },
      target,
      options,
    );
  }

  // --- relay (begin) ---
  /**
   * Gives the server listening on `port` a public URL that anyone can open,
   * through a relay (relay/ in the h5box repository; its URL holds its
   * token). Each share has its own origin, https://<id>.<relay domain>/;
   * connections to it reach `port` in the box, and no other port. The page
   * keeps a WebSocket to the relay: if it drops, the share goes offline
   * (onStatus) and comes back with the same URL. Nothing is shared unless
   * this is called; close() ends the share.
   */
  share(port: number, options: ShareOptions): Promise<PortalShare> {
    this.shares ??= new Shares(this.link);
    return this.shares.share(port, options);
  }
  // --- relay (end) ---

  // --- events ----------------------------------------------------------------------------

  /** Called when a program in the box starts listening on a TCP port. */
  onPortal(listener: (portal: PortalInfo) => void): void {
    this.portalListeners.push(listener);
  }

  /** Called when a port stops listening. */
  onPortalClosed(listener: (port: number) => void): void {
    this.portalCloseListeners.push(listener);
  }

  /** Kernel diagnostics (crashes, unimplemented syscalls, ...), and warnings of this page about the box (enablePortals: its csp). */
  onLog(listener: (level: string, message: string) => void): void {
    this.logListeners.push(listener);
  }

  /** A warning of this page about the box, to the log's listeners (onLog). */
  private readonly warn = (message: string): void => {
    for (const l of this.logListeners) l('warn', message);
  };

  /**
   * Called once if the box stops on its own: for a box in a frame (BootOptions.frame), when the frame went
   * away (its iframe was taken out of the document, its process crashed or its page was navigated away). Every call
   * then fails with the same error (code EIO); shutdown() still resolves. Boot a new box. Not called for
   * shutdown(); for a box that has already stopped, called at once. Returns what unsubscribes. A lite box's
   * (LiteBox.onFailure) is the same.
   */
  onFailure(listener: (err: H5BoxError) => void): () => void {
    return this.link.onFailure?.(listener) ?? (() => {});
  }

  /**
   * Stops every process and releases the box; resolves once the box's workers are gone (a moment later in a browser).
   * With volumes mounted, once they have committed what they had (at most 10 s in a browser: KernelLink.close).
   */
  shutdown(): Promise<void> {
    this.shares?.close(); // relay
    this.hostCommands.close();
    this.display.remove();
    this.sound.remove(); // sound
    // The directories this page serves, once the kernel is gone: it writes back what its processes leave open as they end.
    return this.link.close(this.volumes.size > 0 || flushOnClose.has(this)).finally(() => {
      for (const end of this.served) end();
    });
  }
}
