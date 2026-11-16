// Runs a JavaScript executable (kernel/loader.ts) in a process worker.
//
// The executable's program is the body of a function that takes a
// ScriptContext. It owns the worker from then on: it talks to the kernel
// through the syscall channel only, and has no linear memory. The worker
// evaluates it only when such a process starts, so a large program (the
// Node.js runtime) costs nothing to the workers that run WebAssembly.

export interface ScriptContext {
  /** Syscall channel of the process's main thread, and the kernel's doorbell (shared/channel.ts). */
  channel: SharedArrayBuffer;
  doorbell: SharedArrayBuffer;
  pid: number;
  tid: number;
  argv: string[];
  env: string[];
  /** Wall-clock time (ms) the kernel booted: the origin of CLOCK_MONOTONIC. */
  bootTime: number;
  cpuCount: number;
  /** Writes a line to the kernel log. */
  log(message: string): void;
}

/** Evaluates the program and calls it with `ctx`. */
export function runScript(source: string, ctx: ScriptContext): void {
  const main = new Function('$h5box', source) as (ctx: ScriptContext) => void;
  main(ctx);
}
