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
import { workerScriptUrl } from '../shared/worker-script.ts';
import { Kernel } from './kernel.ts';
import { WispBackend } from './net/wisp.ts';
import type { Platform, WaitAsyncResult, WorkerLike } from './platform.ts';
import { KernelService } from './service.ts';

declare const self: DedicatedWorkerGlobalScope;

/** Where calls come from and results go: the page or frame that started this worker, or the embedder's port. */
interface Peer {
  postMessage(message: FromKernelWorker): void;
}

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
    this.worker.terminate();
  }
}

/**
 * Atomics.waitAsync made of workers that wait with Atomics.wait and post when
 * woken, one per wait in progress (kept for the next). WebKit's own can stay
 * pending for good: a wait with a timeout never ends, and wakeups get lost
 * under load (docs/architecture.md, 浏览器差异). The native one is used once
 * it has shown that it ends a wait (a 1 ms timeout times out); until then,
 * and where it does not, these workers wait.
 */
function reliableWaitAsync(): NonNullable<Platform['waitAsync']> {
  const native = typeof Atomics.waitAsync === 'function' ? Atomics.waitAsync : null;
  let trusted = false;
  if (native) {
    const probe = native(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    if (!probe.async) trusted = true;
    else void probe.value.then(() => (trusted = true));
  }
  // Workers from blob: URLs: a frame's policy allows no other (src/frame).
  let source: string | null = null;
  const idle: Worker[] = [];
  return (view, index, value): WaitAsyncResult => {
    if (trusted) {
      // The workers that waited before the native one was trusted are of no more use.
      for (const waiter of idle.splice(0)) waiter.terminate();
      return native!(view, index, value);
    }
    if (Atomics.load(view, index) !== value) return { async: false, value: 'not-equal' };
    source ??= URL.createObjectURL(
      new Blob(['onmessage = (e) => { const [b, o, n, i, v] = e.data; Atomics.wait(new Int32Array(b, o, n), i, v); postMessage(0); };'], {
        type: 'text/javascript',
      }),
    );
    const waiter = idle.pop() ?? new Worker(source, { name: 'h5box-waiter' });
    return {
      async: true,
      value: new Promise<unknown>((resolve) => {
        waiter.onmessage = () => {
          idle.push(waiter);
          resolve('ok');
        };
        waiter.postMessage([view.buffer, view.byteOffset, view.length, index, value]);
      }),
    };
  };
}

function createWebPlatform(processWorkerUrl: string, log: Platform['log']): Platform {
  // A MessageChannel round trip is the fastest way to reach a new macrotask.
  const channel = new MessageChannel();
  const waiting: (() => void)[] = [];
  channel.port1.onmessage = () => waiting.shift()?.();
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
    waitAsync: reliableWaitAsync(),
  };
}

let service: KernelService | null = null;

function serve(peer: Peer, { id, method, args }: CallMessage): void {
  const target = service as unknown as Record<string, (...a: unknown[]) => unknown> | null;
  Promise.resolve()
    .then(() => {
      if (!target || typeof target[method] !== 'function') throw new Error(`unknown kernel method ${method}`);
      return target[method](...args);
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
    const kernel = new Kernel({
      platform: createWebPlatform(workerScriptUrl(msg.processWorkerUrl, msg.processWorkerSource), log),
      hostname: msg.hostname,
      trace: msg.trace,
      network: msg.network ? new WispBackend({ url: msg.network.wisp }) : undefined,
      dns: msg.network?.dns,
      jsExecutables: msg.jsExecutables,
      // --- kernel gaps (begin) ---
      memory: msg.memory,
      // --- kernel gaps (end) ---
    });
    service = new KernelService(kernel, (event) => post({ type: 'event', event }));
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
