// h5box: a Linux-compatible kernel in a browser tab.
//
//   import { boot } from 'h5box';
//   const box = await boot({ rootfs: '/rootfs.h5img' });
//   const term = await box.createTerminal(xterm);
//   await box.run('/bin/sh', [], { terminal: term });

import { openFrame, type FrameOptions } from './api/frame.ts';
import { H5Box, isPortalsEnabled, mountImageOver, type PortalHost } from './api/h5box.ts';
import { browserLinkPolicy, pageScreens, type ScreenHost } from './api/display.ts';
import { playAudio } from './api/audio.ts'; // sound
import { serveBrowser } from './api/browser.ts';
import { servePageFetch, type FetchHandlers } from './api/fetchnet.ts';
import { noSharedMemory, sharedMemoryMissing } from './api/isolation.ts';
import { liteWorker } from './api/lite-worker.ts';
import { E } from './shared/errno.ts';
import { H5BoxError, WorkerLink, type BootMessage, type NetworkBoot } from './api/link.ts';
import type { WorkerReuse } from './kernel/workerpool.ts';
import { checkEmbedderHosts, type InjectRules } from './kernel/net/fetch-rules.ts';
import type { NetRecord } from './kernel/net/backend.ts';
import { wispUrl } from './shared/wisp.ts';
import type { BoxLimits } from './kernel/limits.ts';
import type { AuditOptions } from './kernel/audit.ts';
import type { Arm64CacheOption } from './kernel/platform.ts';
import type { HostCommands } from './api/hostcmd.ts';
import type { LiteBox } from './lite/box.ts';
import type { LiteBootMessage } from './lite/protocol.ts';
import type { MountedImage } from './kernel/fs/imagefs.ts';
import { prefetchImageHead, type ImageFirst } from './shared/image-head.ts';
import { sha256Option } from './shared/sha256.ts';

export { H5Box, Terminal, Process, BinaryFile, TextFile } from './api/h5box.ts';
export type {
  ExitStatus,
  FileEntry,
  FileStat,
  PortalInfo,
  PortalOptions,
  PortalRequest,
  PortalResponse,
  RunOptions,
  CommandEnd,
  CommandLimits,
  TerminalOptions,
  XtermLike,
  MountInfo,
  StorageSource,
  VolumeStatus,
} from './api/h5box.ts';
export { indexedDbVolumeStore } from './api/volume-store.ts';
export type { VolumeStore } from './shared/volume-store.ts';
export type { ExecOptions, ExecResult } from './api/exec.ts';
export type { BoxLimits, BoxUsage, GroupUsage, LimitEvent, LimitHit, LimitKind, ProcessUsage } from './kernel/limits.ts';
export type { AuditBatch, AuditEvent, AuditOptions, FileOp, NoteEvent } from './kernel/audit.ts';
export type { Arm64CacheOption } from './kernel/platform.ts';
export type { BoxAudit } from './api/audit.ts';
export type { AgentActivity, AttachOptions, BoxDisplay, DisplayCapture, DisplayInfo, DisplayInput, DisplayInputOptions, DisplayOperator, DisplayOptions, WindowChange, WindowInfo, WindowState } from './api/display.ts';
export type { AppIcon, AppInfo, AppsOptions, DesktopOptions, DesktopStrings, IconOptions, LaunchOptions, PickAnswer, PickFilter, PickKind, PickOptions, WebLink, WebWindowOptions } from './api/display.ts';
export type { FileAnswer, FileAsk, FileAskHandler, FileFilter } from './api/display.ts';
export type { AudioInfo, AudioState, AudioStreamInfo, BoxAudio } from './api/audio.ts'; // sound
export type { BoxSerial, SerialPortInfo, SerialRequestOptions } from './api/serial.ts';
// --- host commands (begin) ---
export type {
  HostCommand,
  HostCommandContext,
  HostCommandHandler,
  HostCommandInfo,
  HostCommandInput,
  HostCommandOutput,
  HostCommandResult,
  HostCommands,
} from './api/hostcmd.ts';
// --- host commands (end) ---
export { H5BoxError } from './api/link.ts';
// --- portals: streams and WebSockets (begin) ---
export { BoxWebSocket } from './api/h5box.ts';
export type { BoxConnection, PortalStreamResponse, WebSocketOptions } from './api/h5box.ts';
// --- portals: streams and WebSockets (end) ---
// --- relay (begin) ---
export type { PortalShare, ShareOptions, ShareState } from './api/h5box.ts';
// --- relay (end) ---
export type { CaptureOptions, PortalCapture } from './api/h5box.ts';
export type { LazyFileSpec, ProcessInfo } from './kernel/service.ts';
export type { ImageInfo } from './kernel/fs/imagefs.ts';
export type { ExportInfo, ExportOptions, RestoreInfo, RestoreOptions, SnapshotInfo } from './kernel/snapshot.ts';
export type { FrameCapability, FrameOptions } from './api/frame.ts';
export type { LiteBox, LiteMountSource, LiteShell, LiteShellOptions, LiteShellResult, LiteShellRunOptions } from './lite/box.ts';
export type { DirHandleLike, FileHandleLike, WritableLike } from './shared/dir-access.ts';
export type { FetchHandler, FetchHandlers } from './api/fetchnet.ts';
export type { InjectRules } from './kernel/net/fetch-rules.ts';
export type { NetRecord } from './kernel/net/backend.ts';

/** The fetch network (BootOptions.network.fetch; docs/fetch-network.md). */
export interface FetchOptions {
  /**
   * With a gateway (`wisp`): the hosts whose HTTP(S) goes through fetch()
   * instead (names, "*.example.com"); every other connection goes through
   * the gateway. Without one, fetch() takes all and this is not needed.
   */
  hosts?: string[];
  /**
   * A CORS proxy for servers that do not allow cross-origin requests: "{url}"
   * in it is replaced by the encoded URL, else the URL is appended
   * ("https://proxy.example/?url={url}", "https://proxy.example/"). Requests
   * go direct first and through the proxy when the browser refuses them.
   */
  proxy?: string | URL;
  /**
   * Makes requests instead of fetch(), on this page (a Request in, a
   * Response out): one function for every request, or one per host
   * ({ 'api.example.com': fn, '*.corp.example': fn2 }; the name itself before
   * a pattern) while the other hosts' go to fetch() from the kernel as usual.
   * The Response is the answer: redirects and credentials are the handler's
   * to decide. It gets the requests of untrusted programs: never let it add
   * credentials for hosts other than its own. A host may not also be in
   * `inject`, and must be in `network.allow` if that is given.
   */
  handler?: FetchHandlers;
  /**
   * Request headers this page adds, by host ("api.example.com",
   * "*.example.com"): API keys for programs in the box that never reach the
   * box, the kernel's worker or a frame. Added over HTTPS only; such requests
   * do not follow redirects.
   */
  inject?: InjectRules;
}

/** What the kernel is told of BootOptions.network (handlers and header values stay on this page; their hosts do not). */
function networkBoot(n: BootOptions['network']): NetworkBoot | undefined {
  if (!n || (!n.wisp && !n.fetch)) return undefined;
  const injected = typeof n.fetch === 'object' && n.fetch.inject ? Object.keys(n.fetch.inject) : [];
  const f = n.fetch === true ? {} : n.fetch || null;
  const handled = f && typeof f.handler === 'object' ? Object.keys(f.handler) : [];
  // A host given headers or a handler but not allowed, or given both: boot() fails here with a TypeError, as under Node.
  checkEmbedderHosts({ allow: n.allow, injected, handled });
  return {
    wisp: n.wisp ? wispUrl(n.wisp, location.href) : undefined,
    dns: n.dns,
    allow: n.allow,
    audit: n.onRequest ? true : undefined,
    fetch: f
      ? {
          hosts: f.hosts,
          proxy: f.proxy ? new URL(String(f.proxy), location.href).href.replace(/%7Burl%7D/g, '{url}') : undefined,
          injected: injected.length ? injected : undefined,
          handled: handled.length ? handled : undefined,
          page: typeof f.handler === 'function',
        }
      : undefined,
  };
}

export interface BootOptions {
  /**
   * Where h5box's worker scripts (kernel.worker.js, process.worker.js) are
   * served from. Defaults to the directory this module was loaded from.
   * A box in a frame uses the frame's.
   */
  baseUrl?: string | URL;
  /**
   * Download process.worker.js once and start every process from that copy
   * (a blob: URL), so that starting a process never waits on the network.
   * Default: true. Turn it off if the Content-Security-Policy served with
   * kernel.worker.js does not allow blob: workers; the script is then
   * requested for every new process and should be served cacheable.
   * A box in a frame always starts its workers from blob: URLs.
   */
  cacheWorkerScript?: boolean;
  /**
   * Runs the box in a frame on another origin: frame.html from h5box's
   * dist/, served from an origin (a domain) that holds nothing else. Its
   * kernel and process workers, the image cache and the portal service
   * worker then all belong to that origin, and
   * a Content-Security-Policy confines the network that programs in the box
   * reach to that origin, the Wisp gateway (`network`, which then sees the
   * frame's origin) and `connect`. The API is the same; portal URLs are on
   * the frame's origin. Images
   * (`rootfs`, mountImage()) are read by the kernel, from within the frame:
   * serve them from its origin, or list them in `connect`. Serve the frame
   * page with "Cross-Origin-Embedder-Policy: require-corp",
   * "Cross-Origin-Resource-Policy: cross-origin" and
   * "Document-Isolation-Policy: isolate-and-require-corp": the last makes the
   * frame cross-origin isolated by itself (Chromium 137 and later), so that
   * this page need not be; in other browsers this page must be cross-origin
   * isolated (docs/architecture.md, 隔离的源). A frame without shared memory
   * makes boot() reject as soon as it has loaded, with an H5BoxError whose
   * code is "EOPNOTSUPP" (as boot() without `frame` in a page without it);
   * a frame page that does not start, with "ETIMEDOUT".
   */
  frame?: string | URL | FrameOptions;
  /**
   * URL of a root filesystem image (*.h5img, built with tools/mkimage.mjs).
   * Booting reads its header and index only, from the server every time (the
   * browser's HTTP cache answers when they have not changed); files are
   * downloaded in ranges when first opened and kept in the Cache API.
   */
  rootfs?: string | URL;
  /**
   * The SHA-256 of `rootfs`'s header and index (64 hex digits, as
   * tools/mkimage.mjs prints it; docs/images.md), which pins every byte of
   * it: what the box reads from the image cache, which anything running on
   * the box's origin can write, or from the server must trace back to it
   * (H5Box.mountImage()'s `sha256`). Keep it where nothing on that origin
   * can change it: in this page's code, or with `frame`, anywhere on this
   * page's origin. An image of version 1 or 2 cannot be pinned (EINVAL).
   */
  rootfsSha256?: string;
  /**
   * A snapshot to start from (H5Box.exportSnapshot()): a Blob, its bytes or
   * its URL, mounted over `rootfs`, read as it is used.
   */
  snapshot?: string | URL | Blob | Uint8Array;
  /**
   * The snapshot's SHA-256 (ExportInfo.sha256), as `rootfsSha256`: it pins
   * the layer and, through the digests its index lists, the images below.
   */
  snapshotSha256?: string;
  hostname?: string;
  /** Log every syscall to the kernel log (slow; for debugging). */
  trace?: boolean;
  /** Count and time every kernel call and program start; read the counts from /proc/kstats (docs/compat.md). Default: off. */
  stats?: boolean;
  /**
   * Network outside the box. `wisp`: through a Wisp server (such as gateway/
   * in the h5box repository), its ws: or wss: URL, ending in "/", with any
   * token in the path; relative URLs are resolved against the page. Programs
   * in the box then open TCP connections to other hosts and resolve names (DNS
   * server 10.0.2.3). `dns` ("host[:port]") is a resolver the DNS server asks,
   * over TCP through the gateway, for the record types it does not answer
   * itself (MX, TXT, SRV, ...). `fetch`: HTTP, HTTPS and WebSocket through the
   * browser's own fetch() and WebSocket, with no gateway, as far as CORS
   * allows (FetchOptions; docs/fetch-network.md). `allow`: the only hosts
   * programs may reach, either way (names, "*.example.com"; the gateway's own
   * --allow-host checks again); headers may only be added for hosts in it.
   * `onRequest`: hears, on this page, what became of every request through
   * fetch() and every connection through the gateway (NetRecord; the format
   * is provisional). Default: no network beyond the box itself.
   */
  network?: { wisp?: string | URL; dns?: string; fetch?: boolean | FetchOptions; allow?: string[]; onRequest?: (record: NetRecord) => void };
  /**
   * Lets JavaScript executables run, such as the experimental Node.js
   * runtime. They are not sandboxed like the WebAssembly programs of a box:
   * their code runs in a worker of this page, with its origin's privileges,
   * and any program in the box can write one and run it. Enable it only for
   * content you trust, or with `frame`, where that origin holds nothing
   * else and the network is confined. Default: false.
   */
  jsExecutables?: boolean;
  /**
   * Lets AArch64 Linux programs (ELF executables, statically or dynamically
   * linked) run, on the box's own system calls and confined like its
   * WebAssembly programs (docs/arm64-jit.md). What runs them comes when the
   * first such program starts: arm64.js and arm64.core.wasm, which
   * interprets them and translates the code they run often to WebAssembly.
   * Default: false, and then such a file is not executable (ENOEXEC).
   * `{ jit: false }` interprets every instruction. `{ cache: true | {...} }`
   * persists translated code in IndexedDB across sessions (off by default).
   */
  arm64?: boolean | { jit?: boolean; cache?: boolean | Arm64CacheOption; memoryMaxBytes?: number };
  /**
   * Whether the worker of a process that ended cleanly runs the next one
   * (default true), and how far: `{ pinned, pinnedBytes, shareHeld }` bound
   * the memories old instances in idle workers may keep alive
   * (docs/process-start.md). False: every worker ends with its process.
   */
  workerReuse?: boolean | WorkerReuse;
  /**
   * Whether a program reads the regular files it opens read-only in its own worker, without a call to the kernel
   * for each read, seek, fstat and close (default true; docs/compat.md). False: every call is the kernel's, as
   * it is under `trace`. Programs see the same either way.
   */
  fileLeases?: boolean;
  // --- kernel gaps (begin) ---
  /**
   * Bytes of memory the box reports to programs (sysinfo, /proc/meminfo,
   * free, os.totalmem()), which many size their work by. It limits nothing:
   * each process's memory grows as it needs, up to its own limit. Default:
   * 2 GiB.
   */
  memory?: number;
  // --- kernel gaps (end) ---
  /**
   * Bytes of unchanged rootfs image file contents kept in memory before least
   * recently used idle files are dropped and reloaded on next use. Default:
   * 64 MiB; 0 drops immediately when unused; Infinity keeps all loaded image
   * files in memory.
   */
  imageCacheBytes?: number;
  /**
   * What the box may use: memory of all its processes together, processes
   * (96 unless given) and processes with their threads (256 unless given;
   * Infinity for no limit), bytes of files it writes into memory. Past one,
   * allocations fail with ENOMEM, fork with EAGAIN, writes with ENOSPC
   * (docs/limits.md). Default: only the process and task limits.
   */
  limits?: BoxLimits;
  /**
   * Keep an audit record of what happens in the box: programs started and
   * ended, files changed, connections out, limits met (box.audit,
   * docs/audit.md). Visibility for the embedder, not a security boundary.
   * Default: off.
   */
  audit?: boolean | AuditOptions;
  // --- webcodecs (begin) ---
  /**
   * The browser's media codecs (WebCodecs, often hardware-accelerated) as
   * /dev/webcodecs, one codec session per open() (userland/include/
   * h5box-webcodecs.h). Without WebCodecs in the browser there is no such
   * device, as with false. Default: true.
   */
  webcodecs?: boolean;
  // --- webcodecs (end) ---
  /**
   * true: the serial ports the user granted this origin before (box.serial.request(), or the desktop's "Connect a
   * serial device…") are the box's from boot, /dev/ttyUSB<n> (docs/serial.md): the kernel asks the browser for
   * them as it starts, and loads its serial driver only if there is one. Default: false; nothing looks at
   * navigator.serial until box.serial is used.
   */
  serial?: boolean;
  // --- host commands (begin) ---
  /**
   * Commands of the box that functions of this page carry out
   * (docs/host-commands.md): each is on PATH as /usr/local/bin/<name>
   * before the first process starts; the handler gets the call's argv,
   * environment, working directory, stdin (read only when asked), stdout
   * and stderr, and an AbortSignal. A name whose place a file of the box
   * already takes (one a snapshot or a volume holds, say) is skipped, with a warning in the log.
   * Everything in the box can run them: arguments, input and environment
   * are untrusted. A box in a frame runs them on this page too.
   */
  commands?: HostCommands;
  /** Host command calls in progress at once, at most; one more fails (EAGAIN). Default 32. */
  maxCommandCalls?: number;
  // --- host commands (end) ---
  /**
   * A hint that this box's display will be shown on this page (box.display.attach()): the scripts that need and the
   * painter's worker are requested while the box starts, so that the screen is up a few round trips sooner.
   * 'display': display.js (the kernel's side, which the first program that draws needs) and screen.js with the painter;
   * 'desktop': also shell.js and desktop.js, for attach(el, { desktop: true }), and display.apps.js (the kernel's
   * applications registry, which a desktop lists as it starts). It enables and attaches nothing,
   * and a script that cannot be loaded is no error here (attach() is the one that says so). Ignored by a lite box and under Node.
   * display.js (and display.apps.js) is handed to the kernel as a blob: URL, as process.worker.js is (`cacheWorkerScript`; a box in a frame
   * always); a page may also name screen.js, shell.js and desktop.js in its head, each a
   * <script type="module" async src>, which is a round trip sooner still (README.md, "在页面里使用").
   */
  preload?: 'display' | 'desktop';
  /**
   * What to do where the box cannot run for want of shared memory (where
   * boot() would reject with EOPNOTSUPP): 'lite' gives a lite box instead
   * (LiteBox, `mode` 'lite'; docs/lite.md): a bash emulated in JavaScript over
   * files in memory, which runs command lines, keeps files and the host
   * commands, and refuses the rest with EOPNOTSUPP. Its script, lite.worker.js,
   * is served next to h5box.js (with `frame`, next to frame.html, which starts
   * it). On another origin than this page (`baseUrl`), it is downloaded, which
   * needs CORS, and started from a blob: URL, which this page's
   * Content-Security-Policy must allow (docs/lite.md). Default: none, boot() rejects.
   */
  fallback?: 'lite';
}

/**
 * Boots a box in the current page, or in a frame (`frame`). Needs shared
 * memory where the box runs: this page cross-origin isolated, or the frame
 * (BootOptions.frame). Without it, rejects at once with an H5BoxError whose
 * code is "EOPNOTSUPP" and whose message starts with
 * "EOPNOTSUPP: no shared memory for h5box"; or, with `fallback: 'lite'`,
 * resolves with a lite box instead (docs/lite.md).
 */
export function boot(options?: BootOptions & { fallback?: undefined }): Promise<H5Box>;
/** With `fallback: 'lite'`: a lite box (`mode` 'lite') where a full one cannot run (docs/lite.md). */
export function boot(options: BootOptions & { fallback: 'lite' }): Promise<H5Box | LiteBox>;
export function boot(options?: BootOptions): Promise<H5Box | LiteBox>;
export async function boot(options: BootOptions = {}): Promise<H5Box | LiteBox> {
  const images: BootImage[] = [];
  for (const [image, sha] of [
    [options.rootfs, 'rootfsSha256'],
    [options.snapshot, 'snapshotSha256'],
  ] as const) {
    const given = options[sha];
    const sha256 = given === undefined ? null : sha256Option(given);
    if (given !== undefined && (sha256 === null || !image)) {
      const why = sha256 === null ? `is not a SHA-256 (64 hex digits): ${JSON.stringify(given)?.slice(0, 80)}` : `is given without ${sha.slice(0, -6)}`;
      throw new H5BoxError(`EINVAL: ${sha} ${why}`, E.INVAL);
    }
    if (image) images.push({ image, sha256 });
  }
  return start(options, images);
}

/** An image to mount at boot, and the digest that pins it, if any. */
interface BootImage {
  image: string | URL | Blob | Uint8Array;
  sha256: string | null;
}

/**
 * A lite box over `link` (docs/lite.md): its page side is a module of its
 * own, loaded only now; `loading` is it, asked for as soon as the fallback
 * was decided.
 */
async function lite(link: WorkerLink, options: BootOptions, loading: Promise<typeof import('./lite/box.ts')>): Promise<LiteBox> {
  try {
    await link.ready;
    return await (await loading).startLite(link, options);
  } catch (err) {
    link.close();
    throw err;
  }
}

/** The page's side of a lite box (dist/lite.js), from where h5box's scripts are. */
function loadLite(base: URL): Promise<typeof import('./lite/box.ts')> {
  const url = new URL('lite.js', base).href;
  const loading = (import(/* @vite-ignore */ url) as Promise<typeof import('./lite/box.ts')>).catch((err: unknown) => {
    // The browser does not say why: not there, or (from another origin) refused by CORS or this page's script-src.
    throw new H5BoxError(
      `ECONNREFUSED: cannot load ${url} (${(err as Error)?.message ?? err}): it goes next to h5box.js; on another origin than ` +
        "this page, it needs CORS and this page's script-src (docs/lite.md)",
      E.CONNREFUSED,
    );
  });
  loading.catch(() => {}); // whoever awaits it hears of a failure
  return loading;
}

/** Boots a box with `images` mounted in order (the rootfs, a snapshot over it; a clone's). */
async function start(options: BootOptions, images: BootImage[]): Promise<H5Box | LiteBox> {
  if (typeof Worker === 'undefined') {
    throw new H5BoxError('boot() needs Web Workers; use h5box/node under Node.js');
  }
  const base = new URL(String(options.baseUrl ?? new URL('.', import.meta.url)), location.href);
  // A box in a frame shares memory there, not in this page: the frame checks (src/frame/frame.ts).
  const missing = options.frame ? null : sharedMemoryMissing();
  if (missing !== null) {
    if (options.fallback !== 'lite') throw noSharedMemory(missing);
    const loading = loadLite(base);
    const message: LiteBootMessage = { type: 'lite-boot', reason: noSharedMemory(missing).message, hostname: options.hostname, fsBytes: options.limits?.fsBytes };
    // From another origin than this page, its script is downloaded and started from a blob: URL (api/lite-worker.ts).
    return lite(await liteWorker(base, message), options, loading);
  }
  const network = networkBoot(options.network);
  let link: WorkerLink;
  let portals: PortalHost | undefined;
  let screens: ScreenHost;
  /** Per image: what the page read of it already (a box in a frame reads its images there). */
  let firsts: (Promise<ImageFirst | null> | null)[] = [];
  let boxRef: H5Box | null = null;
  if (options.frame) {
    const frame = typeof options.frame === 'object' && 'url' in options.frame ? options.frame : { url: options.frame };
    const connect = (frame.connect ?? []).map((u) => new URL(String(u), location.href).href);
    const { hostname, trace, jsExecutables, arm64, workerReuse, fileLeases, memory, imageCacheBytes, limits, audit, webcodecs, serial, fallback, preload } = options;
    ({ link, portals, screens } = await openFrame(frame, { hostname, trace, network, jsExecutables, arm64, workerReuse, fileLeases, memory, imageCacheBytes, limits, audit, webcodecs, serial, connect, fallback, preload }));
  } else {
    // The images' first requests go out with the kernel's worker, which would make them once it had started (docs/images.md).
    firsts = images.map(({ image, sha256 }) => (typeof image === 'string' || image instanceof URL ? prefetchImageHead(new URL(String(image), location.href).href, sha256) : null));
    const script = new URL('kernel.worker.js', base);
    const worker = new Worker(script, { name: 'h5box-kernel' });
    link = new WorkerLink(worker, bootMessage(new URL('process.worker.js', base), network, options), () => worker.terminate());
    // A script that did not load is a plain Event: the boot then says which script it was. One that ran and threw is an ErrorEvent.
    worker.onerror = (ev: Event) =>
      link.fail(ev instanceof ErrorEvent ? ev.message || 'it threw an error with no message' : `could not load ${script.href}`);
    const browser = serveBrowser(link, base, {
      boxId: () => (boxRef && isPortalsEnabled(boxRef) ? boxRef.id : null),
      inFrame: false,
      canOpenLinks: () => (boxRef ? browserLinkPolicy(boxRef.display).canOpenLinks() : { ok: false, reason: 'box is not ready' }),
      allowLink: (url, port) => (boxRef ? browserLinkPolicy(boxRef.display).allowLink(url, port) : Promise.resolve({ allowed: false, reason: 'box is not ready' })),
      openBrowserWindow: (title) => link.call<number>('display', 'openBrowser', title),
      openAppWindow: (opts) => link.call<number>('display', 'openAppWeb', opts),
      updateWindow: (id, change) => link.call<void>('display', 'update', id, change),
      closeWindow: (id) => link.call<void>('display', 'close', id),
      pickFile: (opts) => link.call('display', 'pick', opts),
      displayInfo: () => link.call('display', 'info'),
      onOriginCrash: () => screens?.crashWebWindows?.(),
    });
    screens = pageScreens(link, base, options.preload, browser.getHost, () => browser.close());
    playAudio(link, base); // sound
  }
  const onRequest = options.network?.onRequest;
  if (onRequest) link.onEvent((event) => event.type === 'net' && onRequest(event.record));
  const fetchOpts = typeof options.network?.fetch === 'object' ? options.network.fetch : null;
  if (fetchOpts?.handler || fetchOpts?.inject) servePageFetch(link, fetchOpts.handler, fetchOpts.inject);
  try {
    await link.ready;
  } catch (err) {
    link.close();
    throw err;
  }
  // A frame without shared memory that was told to fall back started a lite box's worker instead (src/frame/frame.ts).
  if (link.lite) return lite(link, options, loadLite(base));
  // A clone: this box's options, the caller's, and this box's filesystem.
  const cloneOf = (sources: MountedImage[], snapshot: Blob, overrides: BootOptions): Promise<H5Box> => {
    const own: BootOptions = { ...options, ...overrides };
    // Where this box runs, so does its clone: no fallback.
    const layer = { image: snapshot, sha256: null };
    return start({ ...own, rootfs: undefined, snapshot: undefined, fallback: undefined }, [...sources, layer]) as Promise<H5Box>;
  };
  const a = options.arm64;
  const box = (boxRef = new H5Box(link, portals, cloneOf, !!options.audit, screens, typeof a === 'object' && a?.jit !== false && !!a?.cache));
  try {
    for (const [i, { image, sha256 }] of images.entries()) await mountImageOver(link, image, sha256, await firsts[i]);
    // --- host commands (begin) ---
    if (options.maxCommandCalls !== undefined) await link.call('hostCommandMaxCalls', options.maxCommandCalls);
    // Over the images' files: before anything runs in the box.
    await box.hostCommands.boot(options.commands);
    // --- host commands (end) ---
  } catch (err) {
    box.shutdown();
    throw err;
  }
  return box;
}

/** Built while the kernel worker loads, so that fetching the process script costs no extra round trip. */
async function bootMessage(processUrl: URL, network: BootMessage['network'], options: BootOptions): Promise<BootMessage> {
  const copy = options.cacheWorkerScript !== false;
  const [processWorkerSource, displaySource, appsSource] = await Promise.all([
    copy ? fetchScript(processUrl) : undefined,
    // The kernel loads it with the first program that draws; asked for now, that costs no round trip then.
    copy && options.preload ? fetchScript(new URL('display.js', processUrl)) : undefined,
    // A desktop lists the applications as it starts: the registry comes with the boot message too.
    copy && options.preload === 'desktop' ? fetchScript(new URL('display.apps.js', processUrl)) : undefined,
  ]);
  return {
    type: 'boot',
    processWorkerUrl: processUrl.href,
    processWorkerSource,
    displaySource,
    appsSource,
    hostname: options.hostname,
    trace: options.trace,
    stats: options.stats,
    network,
    jsExecutables: options.jsExecutables,
    arm64: options.arm64,
    workerReuse: options.workerReuse,
    fileLeases: options.fileLeases,
    // --- kernel gaps (begin) ---
    memory: options.memory,
    // --- kernel gaps (end) ---
    imageCacheBytes: options.imageCacheBytes,
    limits: options.limits,
    audit: options.audit,
    webcodecs: options.webcodecs,
    serial: options.serial,
  };
}

/** The text of a script, or undefined if it cannot be downloaded (the kernel then uses the URL itself). */
async function fetchScript(url: URL): Promise<string | undefined> {
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : undefined;
  } catch {
    return undefined;
  }
}
