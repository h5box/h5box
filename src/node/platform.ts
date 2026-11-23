// Node.js host: process workers are worker_threads. Used by the test suite
// and the command-line runner.

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { deflateRaw } from 'node:zlib';
import type { LimitingPlatform, TransferringWorker, WorkerLimits } from '../kernel/platform.ts';
import { hostDirDriver } from './hostdir.ts';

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

const WORKER_URL = new URL('../runtime/worker.node.ts', import.meta.url);

class NodeWorker implements TransferringWorker {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;

  constructor(limits: WorkerLimits) {
    this.worker = new Worker(WORKER_URL, {
      stdout: false,
      stderr: false,
      // Workers inherit the parent's flags; one that only applies to code given
      // on the command line (node --input-type=module -e ...) would stop them.
      execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
      resourceLimits: limits,
    });
    this.worker.on('message', (data) => this.onmessage?.(data));
    // A worker over its heap limit reports ERR_WORKER_OUT_OF_MEMORY (WORKER_OUT_OF_MEMORY) here.
    this.worker.on('error', (err) => this.onerror?.(err));
  }

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    this.worker.postMessage(message, transfer as never);
  }

  terminate(): void {
    void this.worker.terminate();
  }
}

export function createNodePlatform(opts: NodePlatformOptions = {}): LimitingPlatform {
  const log =
    opts.log ??
    ((level: string, message: string): void => {
      if (level === 'warn' || level === 'error') process.stderr.write(`[h5box ${level}] ${message}\n`);
    });
  const limitMb = opts.memoryLimitMb ?? DEFAULT_MEMORY_LIMIT_MB;
  const defaults: WorkerLimits = limitMb > 0 ? { maxOldGenerationSizeMb: limitMb } : {};
  return {
    createProcessWorker: (limits?: WorkerLimits) => new NodeWorker(withFloor({ ...defaults, ...limits })),
    yieldMacrotask: () => new Promise<void>((resolve) => setImmediate(resolve)),
    log,
    cpuCount: availableParallelism(),
    openStorage: async (kind, location, readOnly) => {
      if (kind !== 'host') throw new Error(`no ${kind} storage under Node`);
      return hostDirDriver(location, readOnly);
    },
    loadDisplay: () => import('../display/index.ts'),
    requestAudio: opts.audio,
    // zlib's own threads (libuv's pool), not this one.
    packChunk: (raw) =>
      new Promise((resolve, reject) =>
        deflateRaw(raw, (err, packed) => (err ? reject(err) : resolve(packed.length < raw.length ? new Uint8Array(packed) : raw))),
      ),
  };
}
