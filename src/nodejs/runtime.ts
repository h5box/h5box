// State shared by the bootstrap and the bindings of one Node.js process.

import type { ScriptContext } from '../runtime/script.ts';
import type { ThreadStart } from './bindings/worker.ts';
import type { Host } from './host.ts';
import type { Loop } from './loop.ts';
import type { Sys } from './sys.ts';

export const NODE_VERSION_STRING: string = typeof NODE_VERSION === 'string' ? NODE_VERSION : '0.0.0';
declare const NODE_VERSION: string;

/** Exit codes (src/node_exit_code.h). */
export const EXIT = {
  kNoFailure: 0,
  kGenericUserError: 1,
  kInternalJSParseError: 3,
  kInternalJSEvaluationFailure: 4,
  kV8FatalError: 5,
  kInvalidFatalExceptionMonkeyPatching: 6,
  kExceptionInFatalExceptionHandler: 7,
  kInvalidCommandLineArgument: 9,
  kBootstrapFailure: 10,
  kInvalidCommandLineArgument2: 12,
  kUnsettledTopLevelAwait: 13,
  kStartupSnapshotFailure: 14,
  kAbort: 134,
};
/** What a CommonJS module's source is wrapped in (bindings/modules.ts): columns on its first line count it too. */
export const CJS_WRAPPER = '(function (exports, require, module, __filename, __dirname) { ';

export type AnyObject = Record<string | symbol, any>;
export type Binding = AnyObject;

export interface Runtime {
  readonly ctx: ScriptContext;
  readonly host: Host;
  readonly sys: Sys;
  readonly loop: Loop;
  /** The process object, as Node's C++ creates it before the bootstrap. */
  readonly process: AnyObject;
  /** Node's builtin require (internal modules included), once the loaders are set up. */
  require(id: string): any;
  /** internalBinding(). */
  binding(name: string): Binding;
  /** Per-isolate symbols (the symbols binding) and private symbols (util.privateSymbols). */
  readonly symbols: Record<string, symbol>;
  readonly privateSymbols: Record<string, symbol>;
  /** Parsed command-line options (the options binding). */
  readonly options: Record<string, unknown>;
  readonly execPath: string;
  /** In a worker thread, what it started with (bindings/worker.ts); null in the main thread. */
  readonly thread: ThreadStart | null;
  /** Promotes this thread's process.env to a SharedArrayBuffer-backed table for worker_threads.SHARE_ENV. */
  shareEnv(wakeSab: SharedArrayBuffer): SharedArrayBuffer;
  /** Unmanaged fds opened by fs.open() in a worker thread when trackUnmanagedFds is enabled; null otherwise. */
  readonly unmanagedFds: Set<number> | null;
  /** WeakMap-backed private transfer flags (replaces Object.prototype symbol accessors). */
  getTransferMode(obj: object): number | undefined;
  setTransferMode(obj: object, mode: number): void;
  isUntransferable(obj: object): boolean;
  markUntransferable(obj: object): void;
  /** Prints Node's unsettled top-level await warning (registered by bindings/esm.ts). */
  reportUnsettledTopLevelAwait?: () => void;
  /** Ends with `code`: the whole program from the main thread, only the thread from a worker thread. */
  exit(code: number): void;
  /** Calls into JavaScript from the loop and reports what is thrown (Node's MakeCallback). */
  call(fn: () => void): void;
  /** The uncaught-exception path: process._fatalException, or print the error and exit. */
  fatal(error: unknown, fromPromise?: boolean): void;
  /** A libuv-style error (Node's UVException) for a failed system call. */
  uvException(errno: number, syscall: string, path?: string, dest?: string): Error;
}
