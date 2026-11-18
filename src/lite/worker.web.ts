// The worker of a lite box in a browser (dist/lite.worker.js): started by
// boot() in the page, or by the frame page in a frame without shared memory
// (src/frame/frame.ts), from a blob: URL and under the frame's policy.
//
// Before anything runs, the worker gives up what the shell never needs: the
// network, storage, more workers. just-bash interprets the commands of
// whoever drives the box (a model, say) in this worker, on the origin that
// started it; should a command find a way out of the interpreter, it finds
// nothing to reach from here.

import { serveLite } from './service.ts';

declare const self: DedicatedWorkerGlobalScope;

/** What a shell has no use for: ways out to the network and to the origin's storage, and more workers. */
const UNNEEDED = [
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'WebSocketStream',
  'WebTransport',
  'EventSource',
  'importScripts',
  'indexedDB',
  'caches',
  'cookieStore',
  'navigator',
  'Worker',
  'SharedWorker',
  'BroadcastChannel',
];

/** Takes `names` off the global and the prototypes it inherits them from. */
function strip(g: object, names: string[]): void {
  for (let o: object | null = g; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const name of names) {
      if (!Object.prototype.hasOwnProperty.call(o, name)) continue;
      try {
        delete (o as Record<string, unknown>)[name];
      } catch {
        // Not configurable: nothing to do.
      }
    }
  }
}

serveLite(self, { defenseInDepth: true }, () => strip(self, UNNEEDED));
