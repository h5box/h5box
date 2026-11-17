// Types of serve.mjs, for TypeScript callers (examples/agent-remote).
import type { Server } from 'node:http';

/** A static server for `rootDir` with the headers h5box needs (COOP, COEP), revalidation and Range requests. */
export function createServer(rootDir: string): Server;
