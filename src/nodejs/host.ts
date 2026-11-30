// What the runtime takes from the worker's host (a browser or Node.js) before
// the program starts: a few web-standard primitives, captured first, after
// which every global the host defines beyond ECMAScript is removed. Node's
// bootstrap then defines its own globals (process, Buffer, timers, console,
// URL, ...), so a program sees the box's Node.js and nothing of the host's.

/** Globals that are part of the language (ECMAScript, Intl, WebAssembly): they stay. */
export const LANGUAGE_GLOBALS: ReadonlySet<string> = new Set([
  'globalThis', 'Infinity', 'NaN', 'undefined', 'eval', 'isFinite', 'isNaN', 'parseFloat', 'parseInt',
  'decodeURI', 'decodeURIComponent', 'encodeURI', 'encodeURIComponent', 'escape', 'unescape',
  'Object', 'Function', 'Array', 'Number', 'Boolean', 'String', 'Symbol', 'BigInt', 'Date', 'RegExp',
  'Promise', 'Proxy', 'Reflect', 'JSON', 'Math', 'Atomics', 'Intl', 'WebAssembly', 'Iterator',
  'Error', 'AggregateError', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError',
  'URIError', 'SuppressedError', 'DisposableStack', 'AsyncDisposableStack',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
  'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array',
  'Float64Array', 'BigInt64Array', 'BigUint64Array',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'WeakRef', 'FinalizationRegistry',
]);

export interface Host {
  /** Milliseconds since `timeOrigin` (performance.now()). */
  now(): number;
  /** performance.timeOrigin, moved to the kernel's clock when the runtime starts (bootstrap.ts). */
  timeOrigin: number;
  /** The JavaScript heap of this worker isolate (Chromium's performance.memory or Node worker's own heap); null elsewhere. */
  heap(): { used: number; total: number; limit: number } | null;
  getRandomValues<T extends ArrayBufferView>(array: T): T;
  /** The host's WebCrypto (native: RSA key generation takes tens of milliseconds there); null where the host has none (a page that is not a secure context). */
  readonly subtle: SubtleCrypto | null;
  queueMicrotask(cb: () => void): void;
  /** Resolves in a new host task: by then every microtask queued before has run. */
  macrotask(): Promise<void>;
  /** Calls `handler` for promises rejected without a handler, and when one gets a handler late. */
  onRejection(handler: (type: 'unhandled' | 'handled', promise: Promise<unknown>, reason: unknown) => void): void;
  structuredClone<T>(value: T, options?: { transfer?: Transferable[] }): T;
  readonly TextDecoder: typeof TextDecoder;
  readonly TextEncoder: typeof TextEncoder;
  readonly URL: typeof URL;
  /** Carries what shared memory cannot between threads (bindings/messaging.ts). */
  readonly MessageChannel: typeof MessageChannel;
  /**
   * Runs `source` as a classic script loaded from a new blob: URL, which it
   * returns (stack frames of its code name it; stack.ts); null where the
   * host has no importScripts (Node.js).
   */
  readonly importScript: ((source: string) => string) | null;
}

interface NodeHostProcess {
  on(event: string, listener: (...args: unknown[]) => void): void;
  memoryUsage?(): { heapTotal: number; heapUsed: number };
}

/** One channel, one queue of callbacks: a hop costs one message. */
function channelHop(MessageChannelCtor: typeof MessageChannel): (cb: () => void) => void {
  const channel = new MessageChannelCtor();
  const hops: (() => void)[] = [];
  channel.port1.onmessage = () => hops.shift()?.();
  return (cb) => {
    hops.push(cb);
    channel.port2.postMessage(null);
  };
}

/** Captures what the runtime needs from the host, then removes the host's globals. */
export function takeHost(): Host {
  const g = globalThis as Record<string, any>;
  const perf = g.performance as Performance;
  const crypto = g.crypto as Crypto;
  const hostQueueMicrotask = g.queueMicrotask as (cb: () => void) => void;
  // A new host task. Under Node.js (the tests) its setImmediate: a MessagePort
  // there would load the host's own undici for its first message event.
  const hop = typeof g.setImmediate === 'function' ? (g.setImmediate as (cb: () => void) => void) : channelHop(g.MessageChannel);
  const hostProcess = (typeof g.process === 'object' ? g.process : null) as NodeHostProcess | null;
  const addEventListener = typeof g.addEventListener === 'function' ? (g.addEventListener as typeof globalThis.addEventListener).bind(g) : null;
  const importScripts = typeof g.importScripts === 'function' ? (g.importScripts as (url: string) => void).bind(g) : null;
  const HostBlob = g.Blob as typeof Blob | undefined;
  const HostURL = g.URL as typeof URL;

  const host: Host = {
    now: () => perf.now(),
    timeOrigin: perf.timeOrigin,
    heap() {
      const m = (perf as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
      if (m) return { used: m.usedJSHeapSize, total: m.totalJSHeapSize, limit: m.jsHeapSizeLimit };
      const nm = hostProcess?.memoryUsage?.();
      return nm ? { used: nm.heapUsed, total: nm.heapTotal, limit: 4 * 2 ** 30 } : null;
    },
    getRandomValues: (array) => crypto.getRandomValues(array as unknown as Uint8Array<ArrayBuffer>) as unknown as typeof array,
    subtle: crypto.subtle ?? null,
    queueMicrotask: (cb) => hostQueueMicrotask(cb),
    macrotask: () => new Promise<void>((resolve) => hop(resolve)),
    onRejection(handler) {
      if (hostProcess) {
        hostProcess.on('unhandledRejection', (reason, promise) => handler('unhandled', promise as Promise<unknown>, reason));
        hostProcess.on('rejectionHandled', (promise) => handler('handled', promise as Promise<unknown>, undefined));
      } else if (addEventListener) {
        addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
          e.preventDefault();
          handler('unhandled', e.promise, e.reason);
        });
        addEventListener('rejectionhandled', (e: PromiseRejectionEvent) => handler('handled', e.promise, e.reason));
      }
    },
    // Bound: Web IDL methods reject any receiver but the global (Chromium: Illegal invocation).
    structuredClone: g.structuredClone.bind(g),
    TextDecoder: g.TextDecoder,
    TextEncoder: g.TextEncoder,
    URL: HostURL,
    MessageChannel: g.MessageChannel,
    importScript:
      importScripts && HostBlob
        ? (source) => {
            const url = HostURL.createObjectURL(new HostBlob([source], { type: 'text/javascript' }));
            try {
              importScripts(url);
            } finally {
              HostURL.revokeObjectURL(url);
            }
            return url;
          }
        : null,
  };

  const eventTargetPrototype = (g.EventTarget as typeof EventTarget | undefined)?.prototype;
  for (const name of Object.getOwnPropertyNames(g)) {
    if (LANGUAGE_GLOBALS.has(name)) continue;
    try {
      delete g[name];
    } catch {
      // Non-configurable: nothing to do.
    }
  }
  // A browser worker's global inherits most of its API (self, location,
  // importScripts, ...) from WorkerGlobalScope.prototype: those go too, so that
  // a program finds them missing as in Node and may define them itself
  // (napi-rs's workers assign globalThis.self). EventTarget.prototype stays:
  // the host's MessagePorts inherit from it.
  for (let p = Object.getPrototypeOf(g); p && p !== Object.prototype && p !== eventTargetPrototype; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) {
      if (name === 'constructor') continue;
      try {
        delete p[name];
      } catch {
        // Non-configurable: nothing to do.
      }
    }
  }
  return host;
}
