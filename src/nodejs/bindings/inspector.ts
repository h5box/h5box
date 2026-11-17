// internalBinding('inspector'): Node's inspector, which a box does not have.
// Its programs run on the browser's own JavaScript engine, whose debugger a
// page cannot reach; the browser's developer tools can (a program's files are
// listed there by their paths, from //# sourceURL, and breakpoints work as in
// any script). So node:inspector loads, as programs that only look whether
// they are being debugged need (url(): Next.js); opening an inspector throws
// ERR_INSPECTOR_NOT_AVAILABLE saying where to debug instead, and a session
// connects but answers every command with that as its error, at once (the
// REPL's previews and completion ask through one and get on without).
//
// --inspect-brk stops on the first line of the main module, where the
// developer tools pause when they are open: lib calls callAndPauseOnStart
// with the main module's function (CommonJS) or its ModuleWrap's
// instantiate (ES modules), and the compilers (modules.ts, esm.ts) register
// in `pausable`, under --inspect-brk only, how to get that function or module
// again with a debugger statement in front of its code.

import type { Binding } from '../runtime.ts';

const MESSAGE =
  "Node.js's inspector is not available in a box: programs run on the browser's JavaScript engine, whose debugger " +
  "only the browser's developer tools reach. Open them on the page (or attach with the Chrome DevTools Protocol): " +
  "the program's files are listed by their paths, breakpoints work, and node --inspect-brk stops on the first line.";

/** Under --inspect-brk: a compiled main module function, or a ModuleWrap -> the function to call instead, which pauses. */
export const pausable = new WeakMap<object, () => (...args: unknown[]) => unknown>();

export function createInspectorBinding(): Binding {
  const unavailable = (): never => {
    throw Object.assign(new Error(MESSAGE), { code: 'ERR_INSPECTOR_NOT_AVAILABLE' });
  };
  class Connection {
    readonly #reply: (message: string) => void;
    constructor(reply: (message: string) => void) {
      this.#reply = reply;
    }
    dispatch(message: string): void {
      this.#reply(JSON.stringify({ id: JSON.parse(message).id, error: { code: -32000, message: MESSAGE } }));
    }
    disconnect(): void {}
  }
  return {
    isEnabled: () => false,
    url: () => undefined,
    open: unavailable,
    // lib throws ERR_INSPECTOR_NOT_ACTIVE: no debugger can be waited for.
    waitForDebugger: () => false,
    Connection,
    MainThreadConnection: Connection,
    callAndPauseOnStart(fn: (...args: unknown[]) => unknown, thisArg: object, ...args: unknown[]) {
      const pause = pausable.get(fn) ?? pausable.get(thisArg);
      return Reflect.apply(pause ? pause() : fn, thisArg, args);
    },
    // No console of the engine's to forward to (wrapConsole wraps none), no protocol to report to.
    console: {},
    consoleCall() {},
    setConsoleExtensionInstaller() {},
    registerAsyncHook() {},
    emitProtocolEvent() {},
    setupNetworkTracking() {},
    putNetworkResource() {},
  };
}
