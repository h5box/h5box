// Types of serve.mjs, for TypeScript callers (examples/agent-remote).
import type { Server } from 'node:http';

/**
 * A static server for `rootDir` with the headers h5box needs (COOP, COEP; for frame.html CORP and
 * Document-Isolation-Policy), revalidation and Range requests. For tests: `isolated: false` leaves
 * out COOP and COEP, `documentIsolation: false` the Document-Isolation-Policy of frame.html.
 */
export function createServer(rootDir: string, options?: { isolated?: boolean; documentIsolation?: boolean; cors?: boolean; cache?: boolean | 'immutable' }): Server;
