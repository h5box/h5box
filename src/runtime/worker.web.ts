// Process worker entry point for browsers (a dedicated Web Worker).

import { startProcessWorker } from './worker-main.ts';

declare const self: DedicatedWorkerGlobalScope;

// Taken now: a JavaScript executable removes the worker's globals (src/nodejs/host.ts).
const postMessage = self.postMessage.bind(self);

startProcessWorker(
  {
    post: (message, transfer = []) => postMessage(message, transfer),
    onMessage: (callback) => {
      self.onmessage = (event: MessageEvent) => callback(event.data);
    },
  },
  self.navigator?.hardwareConcurrency || 1,
);
