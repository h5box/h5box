// Kernel worker entry point for browsers.
//
// The kernel runs in its own dedicated worker so that it never competes with
// the page's main thread, and so that it can service syscalls while the page
// is busy rendering.

import { serializeError, type FromKernelWorker, type ToKernelWorker } from '../api/link.ts';
import { Kernel } from './kernel.ts';
import type { Platform, WorkerLike } from './platform.ts';
import { KernelService } from './service.ts';

declare const self: DedicatedWorkerGlobalScope;

class WebProcessWorker implements WorkerLike {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;

  constructor(url: string) {
    this.worker = new Worker(url, { name: 'linuxkit-process' });
    this.worker.onmessage = (ev: MessageEvent) => this.onmessage?.(ev.data);
    this.worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault?.();
      this.onerror?.(new Error(ev.message || 'process worker failed to start'));
    };
  }

  postMessage(message: unknown): void {
    this.worker.postMessage(message);
  }

  terminate(): void {
    this.worker.terminate();
  }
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
  };
}

let service: KernelService | null = null;

const post = (msg: FromKernelWorker): void => self.postMessage(msg);

self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as ToKernelWorker;
  if (msg.type === 'boot') {
    try {
      if (typeof SharedArrayBuffer === 'undefined') {
        throw new Error('SharedArrayBuffer is unavailable: the page must be cross-origin isolated (COOP/COEP headers)');
      }
      const log: Platform['log'] = (level, message) => {
        if (level === 'error' || level === 'warn') console[level](`[linuxkit] ${message}`);
        post({ type: 'event', event: { type: 'log', level, message } });
      };
      const kernel = new Kernel({
        platform: createWebPlatform(msg.processWorkerUrl, log),
        hostname: msg.hostname,
        trace: msg.trace,
      });
      service = new KernelService(kernel, (event) => post({ type: 'event', event }));
      kernel.start();
      post({ type: 'ready' });
    } catch (err) {
      post({ type: 'boot-error', error: serializeError(err) });
    }
    return;
  }
  if (msg.type === 'call') {
    const { id, method, args } = msg;
    const target = service as unknown as Record<string, (...a: unknown[]) => unknown> | null;
    Promise.resolve()
      .then(() => {
        if (!target || typeof target[method] !== 'function') throw new Error(`unknown kernel method ${method}`);
        return target[method](...args);
      })
      .then(
        (result) => post({ type: 'result', id, result }),
        (err) => post({ type: 'result', id, error: serializeError(err) }),
      );
  }
};
