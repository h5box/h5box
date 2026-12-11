// Node.js host: process workers are worker_threads. Used by the test suite
// and the command-line runner, from the sources (a checkout: Node strips their
// types) or as built into node/ (scripts/build-npm.mjs, the npm package).

import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { deflateRaw } from 'node:zlib';
import type { LimitingPlatform, StartMessage, TransferringWorker, WorkerLimits } from '../kernel/platform.ts';
import { codeCacheHost, isCodeCacheOffer } from '../runtime/codecache.node.ts';
import { hostDirDriver } from './hostdir.ts';
import type { SerialHost } from '../serial/port.ts';

export interface NodePlatformOptions {
  /** Receives kernel diagnostics. Defaults to stderr for warnings and errors. */
  log?: (level: string, message: string) => void;
  /**
   * Heap limit of each process worker in MiB (V8's old generation; buffers
   * are not counted). A program that reaches it is killed with SIGKILL
   * instead of taking this process's memory. 0: V8's default. Default 2048.
   */
  memoryLimitMb?: number;
  /**
   * Plays /dev/dsp's streams (docs/audio.md): called with a port for each, which speaks audio/protocol.ts; the
   * samples are in the ring it is sent. Node has no sound of its own: without this, /dev/dsp fails with ENODEV.
   */
  audio?: (port: MessagePort) => void;
  /**
   * The serial ports the box may have (docs/serial.md): what a browser's navigator.serial is (serial/port.ts), as a
   * test's loopback plug or an adapter of the embedder's gives it. Node has none of its own: without this, no /dev/ttyUSB*.
   */
  serialPorts?: SerialHost;
}

export const DEFAULT_MEMORY_LIMIT_MB = 2048;

/**
 * The least a worker gets: below it V8 cannot even start the isolate, and
 * fails with a fatal error that ends this whole process instead of the worker.
 */
const FLOOR: WorkerLimits = { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 1, codeRangeSizeMb: 16 };

function withFloor(limits: WorkerLimits): WorkerLimits {
  const out: WorkerLimits = { ...limits };
  for (const key of Object.keys(FLOOR) as (keyof WorkerLimits)[]) {
    if (out[key] !== undefined) out[key] = Math.max(out[key]!, FLOOR[key]!);
  }
  return out;
}

declare const H5BOX_BUNDLED_NODE: boolean;
// Built into node/ (scripts/build-npm.mjs defines H5BOX_BUNDLED_NODE true): the process worker is node/worker.js,
// JavaScript already, and the AArch64 translator's core is dist/arm64.core.wasm. Each place tests it as it is (the
// bundle's minifier then drops the other way), not through a variable: nothing of the sources' way is left there.

/** The relative .ts imports of a module, static and dynamic, once its types are gone. */
const IMPORT = /\b(?:from|import)\s*\(?\s*(['"])(\.\.?\/[^'"\n]+\.ts)\1/g;

/**
 * The process worker's modules as JavaScript, by URL: the worker's entry and what it imports, their types
 * stripped by Node's own stripper here, once per host process. A worker given these does not start that
 * stripper in its own isolate, which is most of what a new worker costs (docs/process-start.md).
 */
let workerModules: { entry: string; modules: [string, string][] } | undefined;
function processWorkerModules(): { entry: string; modules: [string, string][] } {
  if (workerModules) return workerModules;
  const entry = new URL('../runtime/worker.node.ts', import.meta.url);
  const modules = new Map<string, string>();
  const visit = (url: URL): void => {
    if (modules.has(url.href)) return;
    const js = stripTypeScriptTypes(readFileSync(url, 'utf8'));
    modules.set(url.href, js);
    for (const m of js.matchAll(IMPORT)) visit(new URL(m[2], url));
  };
  // stripTypeScriptTypes says, once per process, that it is experimental: nothing the embedder can act on.
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (type !== 'ExperimentalWarning') emitWarning.call(process, warning, ...(rest as []));
  }) as typeof process.emitWarning;
  try {
    visit(entry);
  } finally {
    process.emitWarning = emitWarning;
  }
  return (workerModules = { entry: entry.href, modules: [...modules] });
}

/**
 * A process worker's own first code, plain JavaScript: hands its module loader the modules above, then
 * imports the entry. A .ts module not among them is an error rather than one Node strips here.
 */
const WORKER_BOOT = `
const { registerHooks } = require('node:module');
const { workerData } = require('node:worker_threads');
const modules = new Map(workerData.modules);
registerHooks({
  load(url, context, next) {
    const source = modules.get(url);
    if (source !== undefined) return { format: 'module', source, shortCircuit: true };
    if (url.endsWith('.ts')) throw new Error(url + ' is not among the process worker modules the host prepared');
    return next(url, context);
  },
});
import(workerData.entry);
`;

/**
 * The host's V8 flag that sizes the old generation of every isolate, worker or not, over the worker's
 * `resourceLimits` (V8 takes the flag first): the last one in NODE_OPTIONS then the command line, as given.
 */
export function hostHeapFlag(execArgv: readonly string[], nodeOptions = ''): string | undefined {
  return [...nodeOptions.split(/\s+/), ...execArgv].findLast((arg) =>
    /^--max[-_](?:old[-_]space|heap)[-_]size=/.test(arg),
  );
}

/**
 * V8's code of the Node.js runtime's scripts, for all the process workers of this host process: what workers that
 * ran a JavaScript executable offer (src/runtime/codecache.node.ts). Such executables run only where the kernel
 * allows them (KernelOptions.jsExecutables), with this process's rights: the code is no more trusted than they are.
 */
const codeCache = codeCacheHost();

/** The bytes of V8 code this host process keeps for the Node.js runtime (at most CODE_CACHE_MAX_BYTES). */
export function codeCacheBytes(): number {
  return codeCache.bytes();
}

class NodeWorker implements TransferringWorker {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;
  /** Whether the kernel has started a JavaScript executable here: only then does it take the runtime's code. */
  private script = false;

  /** `running`: the workers not yet exited, each until it has. */
  constructor(limits: WorkerLimits, running: Set<Promise<unknown>>) {
    const options = {
      stdout: false,
      stderr: false,
      // Workers inherit the parent's flags; one that only applies to code given
      // on the command line (node --input-type=module -e ...) would stop them.
      execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
      resourceLimits: limits,
    };
    this.worker =
      typeof H5BOX_BUNDLED_NODE === 'boolean' && H5BOX_BUNDLED_NODE
        ? new Worker(new URL('./worker.js', import.meta.url), options)
        : new Worker(WORKER_BOOT, { ...options, eval: true, workerData: processWorkerModules() });
    const exited = new Promise((resolve) => this.worker.once('exit', resolve));
    running.add(exited);
    void exited.then(() => running.delete(exited));
    this.worker.on('message', (data) => {
      if (!isCodeCacheOffer(data)) this.onmessage?.(data);
      else if (this.script) codeCache.offer(data.entries);
    });
    // A worker over its heap limit reports ERR_WORKER_OUT_OF_MEMORY (WORKER_OUT_OF_MEMORY) here.
    this.worker.on('error', (err) => this.onerror?.(err));
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    if (!this.script && (message as Partial<StartMessage>).script !== undefined) {
      this.script = true;
      this.worker.postMessage(codeCache.store());
    }
    this.worker.postMessage(message, transfer as never);
  }

  /** Resolves with the worker's exit code once its thread has stopped. */
  terminate(): Promise<number> {
    return this.worker.terminate();
  }
}

export interface NodePlatform extends LimitingPlatform {
  /** Resolves once every process worker started so far has exited: after Kernel.stop(), once their threads are gone. */
  workersExited(): Promise<void>;
}

export function createNodePlatform(opts: NodePlatformOptions = {}): NodePlatform {
  const log =
    opts.log ??
    ((level: string, message: string): void => {
      if (level === 'warn' || level === 'error') process.stderr.write(`[h5box ${level}] ${message}\n`);
    });
  const limitMb = opts.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const defaults: WorkerLimits = limitMb > 0 ? { maxOldGenerationSizeMb: limitMb } : {};
  const heapFlag = hostHeapFlag(process.execArgv, process.env.NODE_OPTIONS);
  if (heapFlag && limitMb > 0) {
    log(
      'warn',
      `the host's ${heapFlag} (NODE_OPTIONS or the command line) sets the heap of every process worker: ` +
        `JavaScript programs in the box get that, not memoryLimitMb (${limitMb} MiB) nor the box's memory limit`,
    );
  }
  const running = new Set<Promise<unknown>>();
  return {
    createProcessWorker: (limits?: WorkerLimits) => new NodeWorker(withFloor({ ...defaults, ...limits }), running),
    workersExited: async () => {
      while (running.size) await Promise.all(running);
    },
    yieldMacrotask: () => new Promise<void>((resolve) => setImmediate(resolve)),
    log,
    cpuCount: availableParallelism(),
    openStorage: async (kind, location, readOnly) => {
      if (kind !== 'host') throw new Error(`no ${kind} storage under Node`);
      return hostDirDriver(location, readOnly);
    },
    loadDisplay: () => import('../display/index.ts'),
    loadBus: () => import('../display/portal.ts'),
    loadPng: () => import('../display/png.ts'),
    loadApps: () => import('../display/apps.ts'),
    requestAudio: opts.audio,
    serial: () => opts.serialPorts,
    loadSerial: () => import('../serial/driver.ts'),
    loadArm64Core: async () =>
      readFileSync(typeof H5BOX_BUNDLED_NODE === 'boolean' && H5BOX_BUNDLED_NODE ? new URL('../dist/arm64.core.wasm', import.meta.url) : new URL('../arm64/core.wasm', import.meta.url)),
    loadArm64Cache: () => import('./arm64-cache.ts'),
    // zlib's own threads (libuv's pool), not this one.
    packChunk: (raw) =>
      new Promise((resolve, reject) =>
        deflateRaw(raw, (err, packed) => (err ? reject(err) : resolve(packed.length < raw.length ? new Uint8Array(packed) : raw))),
      ),
  };
}
