// Kernel worker entry point for browsers.
//
// The kernel runs in its own dedicated worker so that it never competes with
// the page's main thread, and so that it can service syscalls while the page
// is busy rendering.
//
// The page that starts the worker boots it and calls it. A box in a frame on
// another origin (src/frame) is booted by the frame, which hands over a port
// to the embedding page: the kernel then takes calls on both, and sends its
// events to the embedder.

import { serializeError, type BootMessage, type CallMessage, type FromKernelWorker, type ToKernelWorker } from '../api/link.ts';
import { restarting } from '../shared/errno.ts';
import { nativeWaitAsyncWorks, reliableWaitAsync } from '../shared/wait-async.ts';
import { workerScriptUrl } from '../shared/worker-script.ts';
import { FrameGate } from './frame-gate.ts';
import { Kernel } from './kernel.ts';
import { anyHostMatches } from './net/fetch-rules.ts';
import { PageFetch } from './net/fetch-page.ts';
import { outboundBackend } from './net/route.ts';
import { WispBackend } from './net/wisp.ts';
import { opfsDriver } from './opfs.web.ts';
import { createChunkCodec, MAX_CODEC_WORKERS } from './packer.web.ts';
import type { Platform, WorkerLike } from './platform.ts';
import { KernelService } from './service.ts';
import type { SerialHost } from '../serial/port.ts';
// --- webcodecs (begin) ---
import { createWebCodecsHost } from './webcodecs.web.ts';
// --- webcodecs (end) ---

declare const self: DedicatedWorkerGlobalScope;

/** Where calls come from and results go: the page or frame that started this worker, or the embedder's port. */
interface Peer {
  postMessage(message: FromKernelWorker): void;
}

/**
 * How long a process worker lives on after the kernel is done with it. The thread in it is parked for good by
 * then (shared/channel.ts) and touches nothing. Firefox's content process crashed now and then, the more the
 * busier the machine, when a box ended workers the moment their processes exited; ended this much later they
 * are asleep, and it did not (docs/architecture.md, 浏览器差异).
 */
const TERMINATE_DELAY_MS = 100;

class WebProcessWorker implements WorkerLike {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;

  constructor(url: string) {
    this.worker = new Worker(url, { name: 'h5box-process' });
    this.worker.onmessage = (ev: MessageEvent) => this.onmessage?.(ev.data);
    this.worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault?.();
      this.onerror?.(new Error(ev.message || 'process worker failed to start'));
    };
  }

  // --- node workers (begin) ---
  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer);
  }
  // --- node workers (end) ---

  terminate(): void {
    setTimeout(() => this.worker.terminate(), TERMINATE_DELAY_MS);
  }
}

/**
 * Platform.idleSpinMs. A browser wakes the kernel tens of microseconds after
 * the doorbell rings (a call takes one or two): the host's own waitAsync
 * settles that late in Chromium and Firefox, and in WebKit it takes two
 * messages through a waiting worker (shared/wait-async.ts). Spinning this long
 * made git and terminal output in WebKit and Firefox about as fast as in
 * Chromium (docs/architecture.md, 浏览器差异); longer gained nothing.
 */
const IDLE_SPIN_MS = 0.5;

/**
 * Platform.threadReserveBytes, in WebKit only. There a page now and then hangs or crashes while the kernel grows
 * the memory of a process that has threads (docs/architecture.md, 缺口 2); grown this much when the first thread
 * starts, most programs (ffmpeg among them) need no more while they have threads. Elsewhere a process's memory
 * stays what it maps.
 */
const WEBKIT_THREAD_RESERVE_BYTES = 256 << 20;

/** Whether this is WebKit's engine: its user agent names AppleWebKit, but not Chrome as Blink's does. */
const isWebKit = (userAgent = ''): boolean =>
  /AppleWebKit\//.test(userAgent) && !/Chrome\/|Chromium\//.test(userAgent);

/**
 * `native`: whether the host's own waitAsync works (nativeWaitAsyncWorks):
 * known a few milliseconds from now, or after a few probes (in WebKit, never);
 * until then nobody waits with the host's own.
 */
function createWebPlatform(processWorkerUrl: string, log: Platform['log'], native: Promise<boolean>): Platform {
  // A MessageChannel round trip is the fastest way to reach a new macrotask.
  const channel = new MessageChannel();
  const waiting: (() => void)[] = [];
  channel.port1.onmessage = () => waiting.shift()?.();
  let nativeWorks = false;
  void native.then((works) => (nativeWorks = works));
  // A thread of the machine's is the kernel's own; cap helper count at MAX_CODEC_WORKERS.
  const codec = createChunkCodec(Math.min(MAX_CODEC_WORKERS, Math.max(0, (self.navigator?.hardwareConcurrency || 1) - 1)));
  return {
    createProcessWorker: () => new WebProcessWorker(processWorkerUrl),
    yieldMacrotask: () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
        channel.port2.postMessage(0);
      }),
    log,
    cpuCount: self.navigator?.hardwareConcurrency || 1,
    // Only secure contexts have the Cache API.
    openCache: self.caches ? (name) => self.caches.open(name) : undefined,
    waitAsync: reliableWaitAsync(native),
    nativeWaitAsync: () => nativeWorks,
    idleSpinMs: IDLE_SPIN_MS,
    threadReserveBytes: isWebKit(self.navigator?.userAgent) ? WEBKIT_THREAD_RESERVE_BYTES : undefined,
    // No workerReuse: workers are reused in every engine, WebKit too (docs/process-start.md, 浏览器数字、已知局限与待复验).
    openStorage: (kind, location, readOnly) =>
      kind === 'opfs' ? opfsDriver(location, readOnly) : Promise.reject(new Error(`no ${kind} storage in a browser`)),
    packChunk: codec.packChunk,
    unpackChunk: codec.unpackChunk,
    closeCodec: codec.close,
  };
}

let service: KernelService | null = null;

/** The kernel's way out (BootMessage.network): requests the page must make go to it (`page`, `injected`, `handled`). */
function network(n: BootMessage['network'], page: PageFetch) {
  const fetch = n?.fetch;
  const viaPage = (url: string): boolean => {
    const host = new URL(url).hostname;
    return !!fetch?.page || [fetch?.injected, fetch?.handled].some((hosts) => !!hosts && anyHostMatches(hosts, host));
  };
  return outboundBackend(
    n?.wisp ? new WispBackend({ url: n.wisp }) : null,
    fetch ? { ...fetch, fetch: (url, init) => (viaPage(url) ? page.fetch(url, init) : self.fetch(url, init)) } : null,
    { allow: n?.allow, dns: n?.dns },
  );
}

/** `gate`: what the page that started this worker may call, when it is a frame's (frame-gate.ts). */
function serve(peer: Peer, { id, method, args }: CallMessage, gate: FrameGate | null = null): void {
  const target = service as unknown as Record<string, (...a: unknown[]) => unknown> | null;
  Promise.resolve()
    .then(() => {
      gate?.check(method, args);
      if (!target || typeof target[method] !== 'function') throw new Error(`unknown kernel method ${method}`);
      return restarting(() => target[method](...args));
    })
    .then(
      (result) => {
        gate?.done(method, args, result);
        peer.postMessage({ type: 'result', id, result });
      },
      (err) => peer.postMessage({ type: 'result', id, error: serializeError(err) }),
    );
}

function boot(msg: BootMessage): void {
  const port = msg.port;
  if (port) {
    port.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as ToKernelWorker | null;
      if (msg?.type === 'call') serve(port, msg);
      // A sign of life, not a call: whatever the kernel's calls wait for (api/frame.ts watchFrame).
      else if (msg?.type === 'ping') port.postMessage({ type: 'pong' } satisfies FromKernelWorker);
    };
  }
  const events: Peer = port ?? self;
  const post = (m: FromKernelWorker): void => events.postMessage(m);
  // Both learn how booting went.
  const tell = (m: FromKernelWorker): void => {
    self.postMessage(m);
    port?.postMessage(m);
  };
  try {
    if (typeof SharedArrayBuffer === 'undefined') {
      throw new Error('SharedArrayBuffer is unavailable: the page must be cross-origin isolated (COOP/COEP headers)');
    }
    const log: Platform['log'] = (level, message) => {
      if (level === 'error' || level === 'warn') console[level](`[h5box] ${message}`);
      post({ type: 'event', event: { type: 'log', level, message } });
    };
    // How the probes went goes to the kernel log (dmesg), once there is one.
    const early: string[] = [];
    let report = (message: string): void => void early.push(message);
    const native = nativeWaitAsyncWorks((message) => report(message));
    const platform = createWebPlatform(workerScriptUrl(msg.processWorkerUrl, msg.processWorkerSource), log, native);
    // --- webcodecs (begin) ---
    if (msg.webcodecs !== false) platform.webcodecs = createWebCodecsHost();
    // --- webcodecs (end) ---
    // The display's module, next to the process worker's script (scripts/build.mjs: an IIFE that sets h5boxDisplay).
    // A script the page sent with the boot message (BootOptions.preload) runs from a blob: URL, without a request.
    const importCopy = (url: string, source: string | undefined): void => {
      const copy = workerScriptUrl(url, source);
      try {
        importScripts(copy);
      } catch (err) {
        // A Content-Security-Policy that has no blob: in script-src: from where it is.
        if (copy === url) throw err;
        importScripts(url);
      } finally {
        if (copy !== url) URL.revokeObjectURL(copy);
      }
    };
    const displayUrl = new URL('display.js', msg.processWorkerUrl).href;
    platform.loadDisplay = async () => {
      try {
        importCopy(displayUrl, msg.displaySource);
      } finally {
        msg.displaySource = undefined;
      }
      return (self as unknown as { h5boxDisplay: Awaited<ReturnType<NonNullable<Platform['loadDisplay']>>> }).h5boxDisplay;
    };
    // The kernel's other modules that come when first asked for, next to it too: each an IIFE that sets a global, loaded once.
    const lazy =
      <T>(file: string, global: string) =>
      async (): Promise<T> => {
        const g = self as unknown as Record<string, T | undefined>;
        if (!g[global]) importScripts(new URL(file, msg.processWorkerUrl).href);
        return g[global]!;
      };
    // The display's session bus, when a process first connects to it.
    platform.loadBus = lazy('display.bus.js', 'h5boxBus');
    // PNG encoder for Display.capture() / screenshot(), loaded on first capture.
    platform.loadPng = lazy('display.png.js', 'h5boxPng');
    // Applications registry (apps.ts + desktop-entry.ts), loaded on first apps()/icon()/launch()/desktop attach; a desktop
    // asks for it as it starts, so with preload 'desktop' it comes with the boot message, as display.js does.
    const appsUrl = new URL('display.apps.js', msg.processWorkerUrl).href;
    platform.loadApps = async () => {
      const g = self as unknown as { h5boxApps?: Awaited<ReturnType<NonNullable<Platform['loadApps']>>> };
      if (!g.h5boxApps) {
        try {
          importCopy(appsUrl, msg.appsSource);
        } finally {
          msg.appsSource = undefined;
        }
      }
      return g.h5boxApps!;
    };
    // The AArch64 translator's core (docs/arm64-jit.md), next to the worker scripts, when the first such program is loaded.
    platform.loadArm64Core = async () => {
      const response = await fetch(new URL('arm64.core.wasm', msg.processWorkerUrl).href);
      if (!response.ok) throw new Error(`arm64.core.wasm: HTTP ${response.status}`);
      return response.arrayBuffer();
    };
    // Persistent AArch64 translation cache (IndexedDB), loaded on demand only when arm64.cache is enabled.
    platform.loadArm64Cache = lazy('arm64.cache.js', 'h5boxArm64Cache');
    // The serial ports' driver (docs/serial.md), when the box's are first asked for; navigator.serial is read only then.
    platform.loadSerial = lazy('serial.js', 'h5boxSerial');
    platform.serial = () => (navigator as unknown as { serial?: SerialHost }).serial;
    // GPU workers come from the document that started this worker (a nested worker has no requestAnimationFrame in Chromium).
    platform.requestGpu = (port) => self.postMessage({ type: 'gpu', port } satisfies FromKernelWorker, [port]);
    // --- sound (begin) ---
    // Sound plays in the same document (an AudioContext needs one): audio/page.ts.
    platform.requestAudio = (port) => self.postMessage({ type: 'audio', port } satisfies FromKernelWorker, [port]);
    // --- sound (end) ---
    platform.requestBrowser = (port) => self.postMessage({ type: 'browser', port } satisfies FromKernelWorker, [port]);
    const pageFetch = new PageFetch((event) => post({ type: 'event', event }));
    const kernel = new Kernel({
      platform,
      hostname: msg.hostname,
      trace: msg.trace,
      stats: msg.stats,
      network: network(msg.network, pageFetch),
      dns: msg.network?.dns,
      jsExecutables: msg.jsExecutables,
      // The runtime is a script next to the process worker's, which a worker started from a blob: could not find by itself.
      arm64: msg.arm64 ? { ...(typeof msg.arm64 === 'object' ? msg.arm64 : {}), runtime: new URL('arm64.js', msg.processWorkerUrl).href } : undefined,
      workerReuse: msg.workerReuse,
      fileLeases: msg.fileLeases,
      // --- kernel gaps (begin) ---
      memory: msg.memory,
      // --- kernel gaps (end) ---
      imageCacheBytes: msg.imageCacheBytes,
      limits: msg.limits,
      audit: msg.audit,
      serial: msg.serial,
    });
    // The page's onRequest (BootOptions.network) hears the kernel's network records.
    if (msg.network?.audit) kernel.net.onRecord((record) => post({ type: 'event', event: { type: 'net', record } }));
    report = (message) => kernel.platform.log('info', message);
    for (const message of early) report(message);
    service = new KernelService(kernel, (event) => post({ type: 'event', event }));
    service.pageFetch = pageFetch;
    kernel.start();
    tell({ type: 'ready' });
  } catch (err) {
    tell({ type: 'boot-error', error: serializeError(err) });
  }
}

let booted = false;
/** With an embedder's port, the page that started this worker is a frame's: it calls what the frame's side calls. */
let gate: FrameGate | null = null;
self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as ToKernelWorker;
  if (msg.type === 'boot') {
    // Once: another boot would hand its port a kernel.
    if (booted) return;
    booted = true;
    gate = msg.port ? new FrameGate() : null;
    boot(msg);
  } else if (msg.type === 'call') serve(self, msg, gate);
  else if (msg.type === 'ping') self.postMessage({ type: 'pong' } satisfies FromKernelWorker);
};
