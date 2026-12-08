// Process worker entry point for Node.js (a worker_threads Worker).

import { availableParallelism } from 'node:os';
import { parentPort } from 'node:worker_threads';
import { nodeCompiler } from './codecache.node.ts';
import { startProcessWorker } from './worker-main.ts';

if (!parentPort) throw new Error('worker.node.ts must run inside a worker thread');
const port = parentPort;
const code = nodeCompiler((offer) => port.postMessage(offer));

startProcessWorker(
  {
    post: (message, transfer = []) => port.postMessage(message, transfer as never),
    onMessage: (callback) => {
      port.on('message', (message) => code.take(message) || callback(message));
    },
    compiler: code.compiler,
    arm64: () => import('../arm64/runtime.ts'),
  },
  availableParallelism(),
);
