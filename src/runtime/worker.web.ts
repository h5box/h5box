// Process worker entry point for browsers (a dedicated Web Worker).

import type { KernelToWorker } from '../kernel/platform.ts';
import { startProcessWorker } from './worker-main.ts';

declare const self: DedicatedWorkerGlobalScope;

startProcessWorker(
  {
    post: (message) => self.postMessage(message),
    onMessage: (callback) => {
      self.onmessage = (event: MessageEvent) => callback(event.data as KernelToWorker);
    },
  },
  self.navigator?.hardwareConcurrency || 1,
);
