// Transport between the public API and a kernel service.

import { KError, errnoName } from '../shared/errno.ts';
import type { KernelService, ServiceEvent } from '../kernel/service.ts';

export class H5BoxError extends Error {
  /** Symbolic errno, e.g. "ENOENT" (or "EIO" for non-kernel failures). */
  readonly code: string;
  readonly errno: number;

  constructor(message: string, errno = 5) {
    super(message);
    this.name = 'H5BoxError';
    this.errno = errno;
    this.code = errnoName(errno);
  }
}

export interface KernelLink {
  call<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  onEvent(listener: (event: ServiceEvent) => void): void;
  close(): void;
}

export interface SerializedError {
  message: string;
  errno?: number;
}

export function serializeError(err: unknown): SerializedError {
  if (err instanceof KError) return { message: err.message, errno: err.errno };
  return { message: String((err as Error)?.message ?? err) };
}

export function deserializeError(e: SerializedError): H5BoxError {
  return new H5BoxError(e.message, e.errno);
}

/** Calls a kernel service living in the same thread. */
export class LocalLink implements KernelLink {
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
      return (await service[method](...args)) as T;
    } catch (err) {
      throw deserializeError(serializeError(err));
    }
  }

  onEvent(listener: (event: ServiceEvent) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.service?.shutdown();
    this.service = null;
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
  hostname?: string;
  trace?: boolean;
  // --- outbound networking (begin) ---
  /** The Wisp server the kernel reaches other hosts through (absolute ws: or wss: URL). */
  network?: { wisp: string };
  // --- outbound networking (end) ---
  /** Whether JavaScript executables may run in the box (BootOptions.jsExecutables). */
  jsExecutables?: boolean;
}

export interface CallMessage {
  type: 'call';
  id: number;
  method: string;
  args: unknown[];
}

export type ToKernelWorker = BootMessage | CallMessage;

export type FromKernelWorker =
  | { type: 'ready' }
  | { type: 'boot-error'; error: SerializedError }
  | { type: 'result'; id: number; result?: unknown; error?: SerializedError }
  | { type: 'event'; event: ServiceEvent };

/** Calls a kernel service running in a dedicated worker (browser). */
export class WorkerLink implements KernelLink {
  private readonly worker: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners: ((event: ServiceEvent) => void)[] = [];
  readonly ready: Promise<void>;

  /** `boot` may still be on its way (see boot()); the worker's handlers are attached right away. */
  constructor(worker: Worker, boot: BootMessage | Promise<BootMessage>) {
    this.worker = worker;
    let failed!: (err: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      failed = reject;
      worker.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as FromKernelWorker;
        switch (msg.type) {
          case 'ready':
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
        }
      };
      worker.onerror = (ev: ErrorEvent) => {
        const err = new H5BoxError(`kernel worker failed: ${ev.message || 'could not load'}`);
        reject(err);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      };
    });
    Promise.resolve(boot).then((message) => worker.postMessage(message), failed);
  }

  call<T>(method: string, ...args: unknown[]): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg: CallMessage = { type: 'call', id, method, args };
      this.worker.postMessage(msg);
    });
  }

  onEvent(listener: (event: ServiceEvent) => void): void {
    this.listeners.push(listener);
  }

  close(): void {
    this.worker.terminate();
    const err = new H5BoxError('the box was shut down');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}
