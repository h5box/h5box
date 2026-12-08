// Process worker entry point for browsers (a dedicated Web Worker).

import { reliableWaitAsync } from '../shared/wait-async.ts';
import { startProcessWorker, type Arm64Module } from './worker-main.ts';

declare const self: DedicatedWorkerGlobalScope;

// Taken now: a JavaScript executable removes the worker's globals (src/nodejs/host.ts), and the Node.js runtime
// replaces Function (src/nodejs/bindings/esm.ts).
const postMessage = self.postMessage.bind(self);
const EngineFunction = Function;
const loadScript = self.importScripts.bind(self);
const EngineURL = URL;
const baseHref = self.location.href;

startProcessWorker(
  {
    post: (message, transfer = []) => postMessage(message, transfer),
    onMessage: (callback) => {
      self.onmessage = (event: MessageEvent) => callback(event.data);
    },
    waitAsync: reliableWaitAsync,
    // arm64.js sets a global, like the kernel's modules that come when first asked for (scripts/build.mjs).
    arm64: (url) => {
      const g = self as unknown as { h5boxArm64?: Arm64Module };
      if (!g.h5boxArm64) loadScript(url ?? new EngineURL('arm64.js', baseHref).href);
      return g.h5boxArm64!;
    },
    compiler: { compile: (params, body) => new EngineFunction(params, body) as (...args: never[]) => unknown, started: () => {} },
  },
  self.navigator?.hardwareConcurrency || 1,
);
