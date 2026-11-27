// Process worker entry point for browsers (a dedicated Web Worker).

import { reliableWaitAsync } from '../shared/wait-async.ts';
import { startProcessWorker } from './worker-main.ts';

declare const self: DedicatedWorkerGlobalScope;

// Taken now: a JavaScript executable removes the worker's globals (src/nodejs/host.ts), and the Node.js runtime
// replaces Function (src/nodejs/bindings/esm.ts).
const postMessage = self.postMessage.bind(self);
const EngineFunction = Function;

startProcessWorker(
  {
    post: (message, transfer = []) => postMessage(message, transfer),
    onMessage: (callback) => {
      self.onmessage = (event: MessageEvent) => callback(event.data);
    },
    waitAsync: reliableWaitAsync,
    compiler: { compile: (params, body) => new EngineFunction(params, body) as (...args: never[]) => unknown, started: () => {} },
  },
  self.navigator?.hardwareConcurrency || 1,
);
