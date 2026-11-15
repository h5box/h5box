// Process worker entry point for Node.js (a worker_threads Worker).

import { availableParallelism } from 'node:os';
import { parentPort } from 'node:worker_threads';
import type { KernelToWorker } from '../kernel/platform.ts';
import { startProcessWorker } from './worker-main.ts';

if (!parentPort) throw new Error('worker.node.ts must run inside a worker thread');
const port = parentPort;

startProcessWorker(
  {
    post: (message) => port.postMessage(message),
    onMessage: (callback) => {
      port.on('message', (data) => callback(data as KernelToWorker));
    },
  },
  availableParallelism(),
);
