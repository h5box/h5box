// Runs a JavaScript executable (kernel/loader.ts) in a process worker.
//
// The executable's program is the body of a function that takes a
// ScriptContext. It owns the worker from then on: it talks to the kernel
// through the syscall channel only, and has no linear memory. The worker
// evaluates it only when such a process starts, so a large program (the
// Node.js runtime) costs nothing to the workers that run WebAssembly.

import type { WaitAsync } from '../shared/wait-async.ts';

export interface ScriptContext {
  /** Syscall channel of the process's main thread, and the kernel's doorbell (shared/channel.ts). */
  channel: SharedArrayBuffer;
  doorbell: SharedArrayBuffer;
  pid: number;
  /** The thread: `pid` for the main thread, another for one made by thread_create (sys/spawn.ts). */
  tid: number;
  argv: string[];
  env: string[];
  /** Wall-clock time (ms) the kernel booted: the origin of CLOCK_MONOTONIC. */
  bootTime: number;
  cpuCount: number;
  /** Writes a line to the kernel log. */
  log(message: string): void;
  /** Hands `data` to thread `tid` of this program through the kernel, transferring `transfer`. */
  post(tid: number, data: unknown, transfer: Transferable[]): void;
  /** Receives what other threads of the program post, with the sender's tid. */
  onmessage: ((tid: number, data: unknown) => void) | null;
  /** Atomics.waitAsync, or what stands in for it where the host's cannot be relied on (shared/wait-async.ts). */
  waitAsync: WaitAsync;
  /** What follows the program in its file after a DATA_MARKER line, never parsed (the Node.js runtime keeps Node's lib/ there). */
  data: string;
  /**
   * Compiles a function of the executable itself as `new Function(params, body)` would: its program (runScript)
   * and the scripts its data holds (the Node.js runtime: Node's builtins), never code it runs for a box program.
   */
  compile: ScriptCompiler['compile'];
  /** The executable has started (the Node.js runtime: its main script has run): the host may keep that code. */
  started: ScriptCompiler['started'];
}

/**
 * How a host compiles the runtime's own code: in the browser the engine's Function, whose code no other worker
 * gets (Chromium caches no worker script's code); in the Node host from V8's code the first processes leave in
 * the host process (codecache.node.ts).
 */
export interface ScriptCompiler {
  compile(params: string, body: string): (...args: never[]) => unknown;
  started(): void;
}

/** Ends a JavaScript executable's program: the rest of the file is data. */
export const DATA_MARKER = '\n//h5box:data\n';

/** Evaluates the program and calls it with `ctx`, whose `data` it sets from `source`. */
export function runScript(source: string, ctx: ScriptContext): void {
  const end = source.indexOf(DATA_MARKER);
  ctx.data = end < 0 ? '' : source.slice(end + DATA_MARKER.length);
  const main = ctx.compile('$h5box', end < 0 ? source : source.slice(0, end)) as (ctx: ScriptContext) => void;
  main(ctx);
}
