// Node.js host: process workers are worker_threads. Used by the test suite
// and the command-line runner.

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { Platform, WorkerLike } from '../kernel/platform.ts';

export interface NodePlatformOptions {
  /** Receives kernel diagnostics. Defaults to stderr for warnings and errors. */
  log?: (level: string, message: string) => void;
}

const WORKER_URL = new URL('../runtime/worker.node.ts', import.meta.url);

class NodeWorker implements WorkerLike {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  private readonly worker: Worker;

  constructor() {
    this.worker = new Worker(WORKER_URL, {
      stdout: false,
      stderr: false,
      // Workers inherit the parent's flags; one that only applies to code given
      // on the command line (node --input-type=module -e ...) would stop them.
      execArgv: process.execArgv.filter((arg) => !arg.startsWith('--input-type')),
    });
    this.worker.on('message', (data) => this.onmessage?.(data));
    this.worker.on('error', (err) => this.onerror?.(err));
  }

  postMessage(message: unknown): void {
    this.worker.postMessage(message);
  }

  terminate(): void {
    void this.worker.terminate();
  }
}

export function createNodePlatform(opts: NodePlatformOptions = {}): Platform {
  const log =
    opts.log ??
    ((level: string, message: string): void => {
      if (level === 'warn' || level === 'error') process.stderr.write(`[h5box ${level}] ${message}\n`);
    });
  return {
    createProcessWorker: () => new NodeWorker(),
    yieldMacrotask: () => new Promise<void>((resolve) => setImmediate(resolve)),
    log,
    cpuCount: availableParallelism(),
  };
}
