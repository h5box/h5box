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
import { nativeWaitAsyncWorks, reliableWaitAsync, scriptUrl } from '../shared/wait-async.ts';
import { workerScriptUrl } from '../shared/worker-script.ts';
import { Kernel } from './kernel.ts';
import { newMemoryHere } from './mempool.ts';
import { anyHostMatches } from './net/fetch-rules.ts';
import { PageFetch } from './net/fetch-page.ts';
import { outboundBackend } from './net/route.ts';
import { WispBackend } from './net/wisp.ts';
import { opfsDriver } from './opfs.web.ts';
import type { Platform, WorkerLike } from './platform.ts';
import { KernelService } from './service.ts';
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

const MEMORY_MAKER = `onmessage = (e) => {
  const [id, initial, maximum] = e.data;
  let memory = null;
  try { memory = new WebAssembly.Memory({ initial, maximum, shared: true }); } catch {}
  postMessage([id, memory]);
};`;

/** How long the memory worker waits for the next request before a fresh one takes its place (memoryMaker). */
const MEMORY_MAKER_IDLE_MS = 1000;

/**
 * Platform.newMemory: the memories of program images are made in a worker that does nothing else. Once 8 of
 * WebKit's fast memories are in use (26.6), `new WebAssembly.Memory` first collects garbage, synchronously, on the
 * calling thread. If a collection of that thread's heap was already under way, this waits for the page's marking
 * threads, and a process thread that blocks in the middle of a collection of its own heap holds them all. Made by
 * the kernel, that thread would wait for the kernel and the kernel for it, for good (docs/architecture.md, 缺口 2).
 * This worker's heap is tiny and only a new image waits for it; the kernel goes on answering calls meanwhile.
 *
 * The worker's heap keeps a wrapper of each memory it made, and so the memory itself, until that heap is next
 * collected, which it hardly needs to be (Firefox kept up to 92 memories of ended processes so). So once it has
 * made memories and gone idle, it is ended, letting go of them all, and a fresh one takes its place.
 */
function memoryMaker(): Platform['newMemory'] {
  type Made = WebAssembly.Memory | null;
  const url = scriptUrl(MEMORY_MAKER);
  const pending = new Map<number, { resolve: (memory: Made | Promise<Made>) => void; args: [number, number] }>();
  let next = 0;
  let failed = false;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const start = (): Worker => {
    const worker = new Worker(url, { name: 'h5box-memory' });
    worker.onmessage = (ev: MessageEvent) => {
      const [id, memory] = ev.data as [number, Made];
      const request = pending.get(id);
      pending.delete(id);
      // Refused: the kernel tries itself. Out of room, an engine collects garbage on the thread that asks, and only
      // a collection of the kernel's own heap lets go of the memories of ended processes that the kernel held.
      request?.resolve(memory ?? newMemoryHere(...request.args));
      if (pending.size === 0) idle = setTimeout(replace, MEMORY_MAKER_IDLE_MS);
    };
    // If the worker cannot start, the kernel makes memories itself.
    worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault();
      failed = true;
      for (const { resolve, args } of pending.values()) resolve(newMemoryHere(...args));
      pending.clear();
    };
    return worker;
  };
  let worker: Worker;
  try {
    worker = start();
  } catch {
    return undefined;
  }
  const replace = (): void => {
    worker.terminate();
    try {
      worker = start();
    } catch {
      failed = true;
    }
  };
  return (initial, maximum) => {
    if (failed) return newMemoryHere(initial, maximum);
    clearTimeout(idle);
    return new Promise((resolve) => {
      pending.set(next, { resolve, args: [initial, maximum] });
      worker.postMessage([next++, initial, maximum]);
    });
  };
}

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
    openStorage: (kind, location, readOnly) =>
      kind === 'opfs' ? opfsDriver(location, readOnly) : Promise.reject(new Error(`no ${kind} storage in a browser`)),
    newMemory: memoryMaker(),
  };
}

let service: KernelService | null = null;

/** The kernel's way out (BootMessage.network): requests the page must make go to it (`page`, `injected`). */
function network(n: BootMessage['network'], page: PageFetch) {
  const fetch = n?.fetch;
  const viaPage = (url: string): boolean => !!fetch?.page || (!!fetch?.injected && anyHostMatches(fetch.injected, new URL(url).hostname));
  return outboundBackend(
    n?.wisp ? new WispBackend({ url: n.wisp }) : null,
    fetch ? { ...fetch, fetch: (url, init) => (viaPage(url) ? page.fetch(url, init) : self.fetch(url, init)) } : null,
  );
}

function serve(peer: Peer, { id, method, args }: CallMessage): void {
  const target = service as unknown as Record<string, (...a: unknown[]) => unknown> | null;
  Promise.resolve()
    .then(() => {
      if (!target || typeof target[method] !== 'function') throw new Error(`unknown kernel method ${method}`);
      return restarting(() => target[method](...args));
    })
    .then(
      (result) => peer.postMessage({ type: 'result', id, result }),
      (err) => peer.postMessage({ type: 'result', id, error: serializeError(err) }),
    );
}

function boot(msg: BootMessage): void {
  const port = msg.port;
  if (port) {
    port.onmessage = (ev: MessageEvent) => {
      const call = ev.data as CallMessage | null;
      if (call?.type === 'call') serve(port, call);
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
    const pageFetch = new PageFetch((event) => post({ type: 'event', event }));
    const kernel = new Kernel({
      platform,
      hostname: msg.hostname,
      trace: msg.trace,
      network: network(msg.network, pageFetch),
      dns: msg.network?.dns,
      jsExecutables: msg.jsExecutables,
      // --- kernel gaps (begin) ---
      memory: msg.memory,
      // --- kernel gaps (end) ---
    });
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

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as ToKernelWorker;
  if (msg.type === 'boot') boot(msg);
  else if (msg.type === 'call') serve(self, msg);
};
