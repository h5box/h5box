// Starts Node.js as its C++ half would (node.cc, node_realm.cc): the
// per-context scripts, the process object, the builtin loaders, the bootstrap
// scripts, the main script for the command line, then the event loop.

import type { ScriptContext } from '../runtime/script.ts';
import { installAsyncContext, nativeThenUntilCarrying } from './asynccontext.ts';
import { AT_FDCWD, O_CLOEXEC, O_RDONLY, SIG, TCGETS } from '../shared/abi.ts';
import { hostSkew } from '../shared/channel.ts';
import { K } from '../shared/kcalls.ts';
import { utf8Decode, utf8Encode } from './bindings/buffer.ts';
import { createVersions, installIntrospection, sourceLineAt, untrackUserPromises } from './bindings/core.ts';
import { createBindings } from './bindings/index.ts';
import { loadingWasmAddon } from './bindings/addons.ts';
import { imageStandins, runtimeDataDir } from './bindings/modules.ts';
import { WakeTable } from './bindings/messaging.ts';
import { markLoopStart, recordExit, type ThreadStart } from './bindings/worker.ts';
import { parseCommandLine, UsageError, type CommandLine, type EnvLoader } from './cli.ts';
import type { Host } from './host.ts';
import { libIds, libSource, libTailCalls, loadLib, setLibFiles } from './lib.ts';
import { compileModulesWith } from './lazy.ts';
import { Loop } from './loop.ts';
import { EXIT, NODE_VERSION_STRING, type AnyObject, type Runtime } from './runtime.ts';
import { SharedEnv } from './shared-env.ts';
import { adoptError, builtinWrapper, framesHaveFiles, installStackTraces, programColumnsInV8, startProgram } from './stack.ts';
import { Sys } from './sys.ts';

const NativeProxy = Proxy;

const PER_ISOLATE_SYMBOLS = [
  'fs_use_promises_symbol', 'async_id_symbol', 'handle_onclose', 'no_message_symbol',
  'messaging_deserialize_symbol', 'messaging_transfer_symbol', 'messaging_clone_symbol',
  'messaging_transfer_list_symbol', 'oninit', 'owner_symbol', 'onpskexchange', 'resource_symbol',
  'trigger_async_id_symbol', 'source_text_module_default_hdo', 'vm_context_no_contextify',
  'vm_dynamic_import_default_internal', 'vm_dynamic_import_main_context_default',
  'vm_dynamic_import_missing_flag', 'vm_dynamic_import_no_callback', 'entry_point_module_private_symbol',
  'imported_cjs_symbol', 'embedder_module_hdo',
];

const PRIVATE_SYMBOLS = [
  'arrow_message_private_symbol', 'contextify_context_private_symbol', 'decorated_private_symbol',
  'transfer_mode_private_symbol', 'host_defined_option_symbol', 'js_transferable_wrapper_private_symbol',
  'entry_point_module_private_symbol', 'entry_point_promise_private_symbol',
  'module_source_private_symbol', 'module_export_names_private_symbol', 'module_circular_visited_private_symbol',
  'module_export_private_symbol', 'module_parent_private_symbol', 'module_first_parent_private_symbol',
  'module_last_parent_private_symbol', 'napi_type_tag', 'napi_wrapper', 'untransferable_object_private_symbol',
  'exit_info_private_symbol', 'promise_trace_id', 'source_map_data_private_symbol',
];

type Compiled = (...args: unknown[]) => unknown;

/** Compiles a builtin (its source sets module.exports to the wrapper; see tools/nodejs/build.mjs). */
function compileBuiltin(compile: ScriptContext['compile'], id: string): Compiled {
  const source = libSource(id);
  if (source === undefined) throw new Error(`No such built-in module: ${id}`);
  const module: { exports?: Compiled } = Object.create(null);
  builtinWrapper(id, source, libTailCalls[id], compile)(module);
  return module.exports!;
}

/** A package napi-rs publishes for WebAssembly (`<name>-wasm32-wasi`), which npm installs in a box. */
const WASM_BINDING = /\/node_modules\/(?:@[^/]+\/)?[^/]+-wasm32-wasi[^/]*\//;

/**
 * Whether code of such a package asks for node:wasi: one of the calling frames is (V8's stack trace API, or
 * stack.ts's), or, where frames of programs have no files, the CommonJS module whose top level is running.
 */
function calledFromWasmBinding(require: (id: string) => AnyObject): boolean {
  if (!framesHaveFiles()) {
    // That module is the innermost of those still loading: the last one in the cache, which is in the order
    // they started. (napi-rs's loaders require node:wasi at their top level.)
    let file = '';
    const cache = require('internal/modules/cjs/loader').Module._cache as Record<string, AnyObject | undefined>;
    for (const key in cache) if (cache[key] && !cache[key].loaded) file = String(cache[key].filename);
    return WASM_BINDING.test(file);
  }
  const { prepareStackTrace, stackTraceLimit } = Error as unknown as AnyObject;
  try {
    Object.assign(Error, { stackTraceLimit: 40, prepareStackTrace: (_: unknown, sites: AnyObject[]) => sites.map((s) => String(s.getScriptNameOrSourceURL?.() || s.getFileName?.() || '')) });
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace?.(holder);
    return Array.isArray(holder.stack) && holder.stack.some((file) => WASM_BINDING.test(file));
  } finally {
    Object.assign(Error, { prepareStackTrace, stackTraceLimit });
  }
}

/**
 * lib/wasi.js, which warns that WASI is experimental unless it is loaded for a
 * napi-rs WebAssembly binding (from its code, or in one of its threads) or an
 * addon process.dlopen loads (bindings/addons.ts): in a box those are what
 * native addons are elsewhere, and each would warn once per thread. Loaded by
 * anything else, it warns as Node does.
 */
function quietForWasmBindings(wasi: Compiled, thread: boolean, argv: () => string[]): Compiled {
  return function (this: unknown, exports: unknown, ...rest: unknown[]) {
    const require = rest.shift() as (id: string) => AnyObject;
    const quiet = (thread && WASM_BINDING.test(argv()[1] ?? '')) || loadingWasmAddon() || calledFromWasmBinding(require);
    if (!quiet) return wasi.call(this, exports, require, ...rest);
    const quietRequire = (id: string): AnyObject => {
      const util = require(id);
      if (id !== 'internal/util') return util;
      const emit = (feature: string, ...args: unknown[]) => (feature === 'WASI' ? undefined : util.emitExperimentalWarning(feature, ...args));
      return Object.create(util, { emitExperimentalWarning: { value: emit } });
    };
    return wasi.call(this, exports, quietRequire, ...rest);
  };
}

function symbolTable(names: string[]): Record<string, symbol> {
  const out: Record<string, symbol> = {};
  for (const name of names) out[name] = Symbol(name);
  return out;
}

/** The process's own executable, as /proc/self/exe names it. */
function execPath(sys: Sys): string {
  const r = sys.call(K.readlinkat, AT_FDCWD, '/proc/self/exe');
  return typeof r === 'string' ? r : r instanceof Uint8Array ? utf8Decode(r) : '/usr/bin/node';
}

/** A worker thread's command line: its execArgv, without the code its parent may have been given. */
function workerCommandLine(thread: ThreadStart): CommandLine {
  const cli = parseCommandLine([thread.argv0, ...thread.execArgv], thread.env);
  cli.options['--eval'] = '';
  cli.options['--print'] = false;
  cli.options['[has_eval_string]'] = false;
  return { ...cli, argv: [thread.argv0], execArgv: cli.execArgv, main: 'internal/main/worker_thread' };
}

/** Reads a text file synchronously through the kernel (--env-file, LIB_FILES); returns null when it cannot. */
function readTextFile(sys: Sys, path: string): string | null {
  const fd = sys.n(K.openat, AT_FDCWD, path, O_RDONLY | O_CLOEXEC, 0);
  if (fd < 0) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const d = sys.call(K.read, fd, 65536);
      if (!(d instanceof Uint8Array) || d.length === 0) break;
      chunks.push(d);
      total += d.length;
    }
  } finally {
    sys.call(K.close, fd);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  return utf8Decode(buf);
}

export function start(ctx: ScriptContext, host: Host): void {
  loadLib(ctx.data);
  compileModulesWith(ctx.compile);
  installStackTraces(host);
  // Before Node's primordials copy Promise.prototype.then: lib/'s reactions carry the frame too.
  installAsyncContext();
  if (ctx.tid === ctx.pid) return boot(ctx, host, null);
  // A worker thread (bindings/worker.ts): it starts with what the thread that made it sends. Another thread of the
  // program can reach it first, with a BroadcastChannel message (bindings/messaging.ts): it is in the program's table
  // from thread_create on. That is for no channel of it (it has none yet, and a channel gets what is posted once it is).
  ctx.onmessage = (_from, data) => {
    if ((data as { type?: unknown })?.type === 'broadcast') return;
    ctx.onmessage = null;
    boot(ctx, host, data as ThreadStart);
  };
}

function boot(ctx: ScriptContext, host: Host, thread: ThreadStart | null): void {
  const sys = new Sys(ctx.channel, ctx.doorbell, ctx.waitAsync, () => host.timeOrigin + host.now());
  // This worker's host clock against the kernel's: every clock of the runtime counts from host.timeOrigin.
  host.timeOrigin += hostSkew(() => host.timeOrigin + host.now(), () => sys.call(K.host_time) as number).by;
  const loop = new Loop(sys, host);
  sys.onInterrupt = () => loop.takeSignals();
  const exe = execPath(sys);
  setLibFiles(runtimeDataDir(exe), (path) => readTextFile(sys, path));
  const envLoader: EnvLoader = {
    readFile: (path) => readTextFile(sys, path),
    warn: (message) => {
      sys.call(K.write, 2, utf8Encode(message));
    },
  };
  let cli: CommandLine;
  try {
    cli = thread ? workerCommandLine(thread) : parseCommandLine(ctx.argv, ctx.env, envLoader);
  } catch (err) {
    if (err instanceof UsageError) {
      sys.call(K.write, 2, utf8Encode(`${exe}: ${err.message}\n`));
      sys.call(K.exit_group, err.exitCode);
      return;
    }
    throw err;
  }

  // The process object before the bootstrap (node_process_object.cc).
  // Kept on a property literal so esbuild does not minify the inferred constructor name (#<process>).
  const processHolder = { process: function () {} };
  const processObject: AnyObject = Object.create(processHolder.process.prototype);
  let requireBuiltin: ((id: string) => any) | null = null;
  let internalBinding: ((name: string) => AnyObject) | null = null;

  const unmanagedFds = thread?.trackUnmanagedFds ? new Set<number>() : null;
  const transferModes = new WeakMap<object, number>();
  const untransferables = new WeakSet<object>();
  const privateSymbols = symbolTable(PRIVATE_SYMBOLS);
  const transferModeSym = privateSymbols.transfer_mode_private_symbol;
  const entryPointSym = privateSymbols.entry_point_promise_private_symbol;
  const entryModuleSym = privateSymbols.entry_point_module_private_symbol;
  const hasOwn = (o: object, k: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(o, k);
  let entryPointPromise: Promise<unknown> | undefined;
  let entryPointSettled = false;
  const trackEntryPointPromise = (p: unknown): void => {
    entryPointPromise = p as Promise<unknown> | undefined;
    entryPointSettled = false;
    if (p && typeof (p as Promise<unknown>).then === 'function') {
      (p as Promise<unknown>).then(
        () => {
          if (entryPointPromise === p) entryPointSettled = true;
        },
        () => {
          if (entryPointPromise === p) entryPointSettled = true;
        },
      );
    }
  };
  const takeGlobalEntryPromise = (): void => {
    if (hasOwn(globalThis, entryPointSym)) {
      const p = (globalThis as AnyObject)[entryPointSym];
      delete (globalThis as AnyObject)[entryPointSym];
      trackEntryPointPromise(p);
    }
    if (hasOwn(globalThis, entryModuleSym)) {
      delete (globalThis as AnyObject)[entryModuleSym];
    }
  };

  let promoteEnv: ((wakeSab: SharedArrayBuffer) => SharedArrayBuffer) | null = null;
  const rt: Runtime = {
    ctx,
    host,
    sys,
    loop,
    process: processObject,
    require: (id) => {
      if (!requireBuiltin) throw new Error(`builtin require('${id}') before the loaders are set up`);
      return requireBuiltin(id);
    },
    binding: (name) => getInternalBinding(name),
    symbols: symbolTable(PER_ISOLATE_SYMBOLS),
    privateSymbols,
    options: cli.options,
    execPath: exe,
    thread,
    unmanagedFds,
    shareEnv: (wakeSab) => {
      if (!promoteEnv) throw new Error('process.env is not initialized');
      return promoteEnv(wakeSab);
    },
    getTransferMode(obj) {
      const m = transferModes.get(obj);
      if (m !== undefined) return m;
      const v = (obj as AnyObject)[transferModeSym];
      return v !== undefined && hasOwn(obj, transferModeSym) ? (v as number) : undefined;
    },
    setTransferMode(obj, mode) {
      transferModes.set(obj, mode);
    },
    isUntransferable(obj) {
      return untransferables.has(obj);
    },
    markUntransferable(obj) {
      untransferables.add(obj);
    },
    exit(code) {
      if (!thread) {
        sys.call(K.exit_group, code | 0);
        return;
      }
      recordExit(rt, code | 0);
      loop.messages?.shutdown();
      if (unmanagedFds) {
        unmanagedFds.forEach((fd) => sys.call(K.close, fd));
        unmanagedFds.clear();
      }
      loop.close();
      sys.call(K.exit, code | 0);
    },
    call(fn) {
      try {
        fn();
        if (hooks.ticksPending()) hooks.ticks();
      } catch (err) {
        // As a failed InternalCallbackScope: no ticks now. A handled exception
        // queues an immediate (process._fatalException), after which they run.
        rt.fatal(err);
      }
    },
    fatal(error, fromPromise = false) {
      fatalException(rt, error, fromPromise);
    },
    uvException(errno, syscall, path, dest) {
      const { UVException } = rt.require('internal/errors');
      const err = new UVException({ errno, syscall, path, dest });
      Error.captureStackTrace?.(err, rt.uvException);
      return err;
    },
  };

  const wrapBuiltin = (id: string, fn: Compiled): Compiled => {
    if (id === 'wasi') return quietForWasmBindings(fn, !!thread, () => processObject.argv);
    if (id === 'internal/buffer') {
      return function (this: unknown, ...args: unknown[]) {
        const res = fn.apply(this, args);
        const exp = (args[2] as AnyObject).exports as AnyObject;
        const markAsUntransferable = (obj: unknown): void => {
          if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return;
          rt.markUntransferable(obj);
        };
        const isMarkedAsUntransferable = (obj: unknown): boolean =>
          ((typeof obj === 'object' && obj !== null) || typeof obj === 'function') && rt.isUntransferable(obj);
        Object.defineProperty(markAsUntransferable, 'name', { value: 'markAsUntransferable', configurable: true });
        Object.defineProperty(isMarkedAsUntransferable, 'name', { value: 'isMarkedAsUntransferable', configurable: true });
        exp.markAsUntransferable = markAsUntransferable;
        exp.isMarkedAsUntransferable = isMarkedAsUntransferable;
        return res;
      };
    }
    if (id === 'internal/worker/js_transferable') {
      return function (this: unknown, ...args: unknown[]) {
        const res = fn.apply(this, args);
        const exp = (args[2] as AnyObject).exports as AnyObject;
        const markTransferMode = (obj: unknown, cloneable = false, transferable = false): void => {
          if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return;
          let mode = 0;
          if (cloneable) mode |= 2;
          if (transferable) mode |= 1;
          rt.setTransferMode(obj, mode);
        };
        Object.defineProperty(markTransferMode, 'name', { value: 'markTransferMode', configurable: true });
        exp.markTransferMode = markTransferMode;
        return res;
      };
    }
    if (id === 'internal/worker/io') {
      return function (this: unknown, ...args: unknown[]) {
        const res = fn.apply(this, args);
        const exp = (args[2] as AnyObject).exports as AnyObject;
        const markAsUncloneable = (obj: unknown): void => {
          if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return;
          rt.setTransferMode(obj, (rt.getTransferMode(obj) ?? 0) & ~2);
        };
        Object.defineProperty(markAsUncloneable, 'name', { value: 'markAsUncloneable', configurable: true });
        exp.markAsUncloneable = markAsUncloneable;
        return res;
      };
    }
    if (id === 'internal/modules/run_main') {
      return function (this: unknown, ...args: unknown[]) {
        const res = fn.apply(this, args);
        const exp = (args[2] as AnyObject).exports as AnyObject;
        const origRun = exp.runEntryPointWithESMLoader as (...a: unknown[]) => unknown;
        const origExec = exp.executeUserEntryPoint as (...a: unknown[]) => unknown;
        exp.runEntryPointWithESMLoader = function runEntryPointWithESMLoader(this: unknown, ...a: unknown[]) {
          const p = origRun.apply(this, a);
          takeGlobalEntryPromise();
          return p;
        };
        exp.executeUserEntryPoint = function executeUserEntryPoint(this: unknown, ...a: unknown[]) {
          const r = origExec.apply(this, a);
          takeGlobalEntryPromise();
          return r;
        };
        return res;
      };
    }
    return fn;
  };

  const bindings = createBindings(rt, {
    builtinIds: libIds(),
    compileFunction: (id: string) => wrapBuiltin(id, compileBuiltin(ctx.compile, id)),
    setInternalLoaders: (ib: (name: string) => AnyObject, require: (id: string) => any) => {
      internalBinding = ib;
      requireBuiltin = require;
    },
    cli,
  });
  const getInternalBinding = (name: string): AnyObject => {
    const b = bindings(name);
    if (!b) throw new Error(`No such binding: ${name}`);
    return b;
  };

  const hooks = {
    call: rt.call,
    ticks: () => bindings.tickCallback?.call(processObject),
    ticksPending: () => bindings.ticksPending(),
    beforeExit: () => {
      const p = processObject;
      if (!p._exiting) p.emit('beforeExit', p.exitCode || 0);
    },
  };
  loop.hooks = hooks;

  const extraEnv = Object.entries(cli.extraEnv).map(([k, v]) => `${k}=${v}`);
  const envState = createEnv(
    thread ? thread.env : [...imageStandins(sys, exe).env, ...extraEnv, ...ctx.env],
    rt,
    thread?.sharedEnv,
    thread?.wake,
  );
  promoteEnv = envState.share;
  Object.assign(processObject, {
    version: `v${NODE_VERSION_STRING}`,
    versions: createVersions(),
    arch: 'wasm32',
    platform: 'linux',
    release: { name: 'node', lts: 'Lithium' },
    // Image defaults first, then --env-file, then the process's own env (which always wins).
    env: envState.proxy,
  });
  processObject[rt.privateSymbols.exit_info_private_symbol] = new Int32Array(3);

  // Engines older than lib/ expects (Node 22's V8, which runs the tests) lack
  // Float16Array, which primordials copy: a stand-in, never used for real.
  if (typeof (globalThis as AnyObject).Float16Array !== 'function') {
    class Float16Array extends Uint16Array {}
    Object.defineProperty(Float16Array, 'name', { value: 'Float16Array', configurable: true });
    Object.defineProperty(globalThis, 'Float16Array', {
      value: Float16Array,
      writable: true,
      configurable: true,
    });
  }
  Object.defineProperty(globalThis, Symbol.toStringTag, {
    value: 'global',
    writable: true,
    enumerable: false,
    configurable: true,
  });

  // Node waits for WebAssembly compiled off the main thread (the platform's
  // tasks): so does the loop, while the host compiles. compileStreaming and
  // instantiateStreaming are wired through internalBinding('wasm_web_api') onto
  // these wrapped compile and instantiate, because the host's own streaming
  // methods reject the box's undici Response.
  const wasm = WebAssembly as unknown as AnyObject;
  for (const name of ['compile', 'instantiate']) {
    const original = wasm[name];
    if (typeof original !== 'function') continue;
    const held = { [name]: (...args: unknown[]) => loop.hold(original.apply(wasm, args)) }[name];
    Object.defineProperty(held, 'length', { value: original.length });
    wasm[name] = held;
  }

  // Track user Proxies, and lib/'s promises: before primordials copy Proxy, Promise and its then.
  installIntrospection(host.queueMicrotask);

  // Per-context scripts, then the realm and the bootstrap (node_realm.cc, node.cc).
  const primordials: AnyObject = Object.create(null);
  const exportsObject: AnyObject = { primordials };
  for (const id of ['internal/per_context/primordials', 'internal/per_context/domexception', 'internal/per_context/messageport']) {
    compileBuiltin(ctx.compile, id)(exportsObject, primordials, rt.privateSymbols, rt.symbols);
  }
  // internal/per_context/domexception sets self[transfer_mode_private_symbol] = kCloneable directly;
  // move that flag into our runtime WeakMap so DOMException / QuotaExceededError instances carry no own symbols.
  const hideTransferMode = <T extends new (...args: any[]) => any>(Ctor: T): T => {
    const wrapped: T = new NativeProxy(Ctor, {
      construct(target, args, newTarget): object {
        const inst = Reflect.construct(target, args, newTarget === wrapped ? target : newTarget) as object;
        if (hasOwn(inst, transferModeSym)) {
          const mode = (inst as AnyObject)[transferModeSym];
          delete (inst as AnyObject)[transferModeSym];
          if (typeof mode === 'number') rt.setTransferMode(inst, mode);
        }
        return inst;
      },
    });
    Object.defineProperty(Ctor.prototype, 'constructor', {
      value: wrapped,
      writable: true,
      enumerable: false,
      configurable: true,
    });
    return wrapped;
  };
  const origDomEx = exportsObject.DOMException as new (...args: any[]) => any;
  const origQuotaErr = exportsObject.QuotaExceededError as new (...args: any[]) => any;
  const wrappedDomEx = hideTransferMode(origDomEx);
  Object.setPrototypeOf(origQuotaErr, wrappedDomEx);
  exportsObject.DOMException = wrappedDomEx;
  exportsObject.QuotaExceededError = hideTransferMode(origQuotaErr);
  nativeThenUntilCarrying();
  untrackUserPromises();
  bindings.setPerContextExports(exportsObject);
  compileBuiltin(ctx.compile, 'internal/bootstrap/realm')(processObject, getInternalBinding, getInternalBinding, primordials);
  for (const id of [
    'internal/bootstrap/node',
    'internal/bootstrap/web/exposed-wildcard',
    'internal/bootstrap/web/exposed-window-or-worker',
    ...(thread
      ? ['internal/bootstrap/switches/is_not_main_thread', 'internal/bootstrap/switches/does_not_own_process_state']
      : ['internal/bootstrap/switches/is_main_thread', 'internal/bootstrap/switches/does_own_process_state']),
  ]) {
    compileBuiltin(ctx.compile, id)(processObject, requireBuiltin, internalBinding, primordials);
  }
  // A JavaScript program cannot replace itself in its worker: without process.execve, callers that look for it
  // (TypeScript 7's tsc) spawn instead, and its experimental-feature warning is not printed for nothing.
  delete processObject.execve;
  // lib/ set Error.prepareStackTrace in the realm's bootstrap: in V8, rewritten files' columns are mapped before it.
  programColumnsInV8();

  const stackLimit = cli.options['--stack-trace-limit'];
  if (typeof stackLimit === 'number' && !Number.isNaN(stackLimit) && stackLimit !== 10) {
    Error.stackTraceLimit = stackLimit;
  }
  const protoMode = cli.options['--disable-proto'];
  if (protoMode === 'delete') {
    delete (Object.prototype as AnyObject).__proto__;
  } else if (protoMode === 'throw') {
    const deny = () => {
      throw Object.assign(
        new Error('Accessing Object.prototype.__proto__ has been disallowed with --disable-proto=throw'),
        { code: 'ERR_PROTO_ACCESS' },
      );
    };
    Object.defineProperty(Object.prototype, '__proto__', {
      get: deny,
      set: deny,
      configurable: true,
      enumerable: false,
    });
  }
  if (cli.options['--disallow-code-generation-from-strings']) {
    const blockedEval = () => {
      throw new EvalError('Code generation from strings disallowed for this context');
    };
    Object.defineProperty(blockedEval, 'name', { value: 'eval', configurable: true });
    Object.defineProperty(globalThis, 'eval', {
      value: blockedEval,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }

  // The main script, as node.cc's StartExecution picks it. The loop's time
  // starts now: the bootstrap is slower here than from Node's snapshot.
  loop.updateTime();
  let main = cli.main;
  if (main === 'version') {
    sys.call(K.write, 1, utf8Encode(`v${NODE_VERSION_STRING}\n`));
    sys.call(K.exit_group, 0);
  } else if (main === 'help') {
    sys.call(K.write, 1, utf8Encode('Usage: node [options] [ script.js | -e "script" | - ] [arguments]\n'));
    sys.call(K.exit_group, 0);
  } else if (main === 'stdin-or-repl') {
    main = typeof sys.call(K.ioctl, 0, TCGETS, null) === 'object' ? 'internal/main/repl' : 'internal/main/eval_stdin';
  }
  // Where Node says that its inspector listens: where to debug instead (bindings/inspector.ts).
  if (!thread && ['--inspect', '--inspect-brk', '--inspect-wait'].some((o) => cli.options[o])) {
    const brk = cli.options['--inspect-brk'] ? '; --inspect-brk stops on the first line of the main module there' : '';
    sys.call(K.write, 2, utf8Encode(`Debugger: a box has no inspector to listen on; debug with the browser's developer tools, where the program's files are listed by their paths${brk}.\n`));
  }
  // Clear RegExp legacy static properties polluted during bootstrap.
  /(?:)/.exec('');
  startProgram();
  rt.call(() => compileBuiltin(ctx.compile, main)(processObject, requireBuiltin, internalBinding, primordials));
  ctx.started();
  markLoopStart(rt);
  void loop.run().then(
    () => {
      if (entryPointPromise && !entryPointSettled) {
        rt.reportUnsettledTopLevelAwait?.();
        exit(rt, EXIT.kUnsettledTopLevelAwait);
      } else {
        exit(rt, EXIT.kNoFailure);
      }
    },
    (err) => {
      rt.fatal(err);
      exit(rt, EXIT.kGenericUserError);
    },
  );
}

/** process.env: a string-valued view of the environment that children inherit (node_env_var.cc). */
function createEnv(
  env: string[],
  rt: Runtime,
  sharedSab?: SharedArrayBuffer,
  wakeSab?: SharedArrayBuffer,
): { proxy: AnyObject; share: (wakeSab: SharedArrayBuffer) => SharedArrayBuffer } {
  const store: Record<string, string> = {};
  const setOwn = (target: Record<string, string>, key: string, value: string): void => {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  };
  const makeAlive = (sab: SharedArrayBuffer): ((tid: number) => boolean) => {
    const words = new Int32Array(sab);
    return (tid: number) => WakeTable.hasTidIn(words, tid) && rt.sys.n(K.tkill, tid, 0) === 0;
  };
  let shared: SharedEnv | null = sharedSab && wakeSab ? new SharedEnv(sharedSab, makeAlive(wakeSab), rt.ctx.tid) : null;
  if (shared) {
    shared.sync(store);
  } else {
    for (let j = 0; j < env.length; j++) {
      const e = env[j];
      const i = e.indexOf('=');
      if (i > 0) setOwn(store, e.slice(0, i), e.slice(i + 1));
    }
  }
  let warnedNonPrimitive = false;
  const assign = (target: Record<string, string>, key: string | symbol, value: unknown): boolean => {
    if (
      rt.options['--pending-deprecation'] &&
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean' &&
      !warnedNonPrimitive &&
      typeof rt.process.emitWarning === 'function'
    ) {
      warnedNonPrimitive = true;
      rt.process.emitWarning(
        'Assigning any value other than a string, number, or boolean to a process.env property is deprecated. ' +
          'Please make sure to convert the value to a string before setting process.env with it.',
        'DeprecationWarning',
        'DEP0104',
      );
    }
    if (typeof key === 'symbol' || typeof value === 'symbol') {
      throw new TypeError('Cannot convert a Symbol value to a string');
    }
    const str = `${value}`;
    if (key.length > 0) {
      if (shared) shared.mutate(target, (s) => setOwn(s, key, str));
      else setOwn(target, key, str);
    }
    return true;
  };
  const setTrap = (target: Record<string, string>, key: string | symbol, value: unknown): boolean => assign(target, key, value);
  const definePropertyTrap = (target: Record<string, string>, key: string | symbol, desc: PropertyDescriptor): boolean => {
    const invalid = (message: string): Error =>
      Object.assign(new TypeError(message), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
    if ('value' in desc) {
      if (!desc.configurable || !desc.writable || !desc.enumerable) {
        throw invalid("'process.env' only accepts a configurable, writable, and enumerable data descriptor");
      }
      return assign(target, key, desc.value);
    }
    if (desc.get || desc.set) throw invalid("'process.env' does not accept an accessor(getter/setter) descriptor");
    throw invalid("'process.env' only accepts a configurable, writable, and enumerable data descriptor");
  };
  const handler: ProxyHandler<Record<string, string>> = {
    set: setTrap,
    defineProperty: definePropertyTrap,
  };
  const attachSharedTraps = (s: SharedEnv): void => {
    handler.get = (target, key, receiver) => {
      s.sync(target);
      return Reflect.get(target, key, receiver);
    };
    handler.has = (target, key) => {
      s.sync(target);
      return Reflect.has(target, key);
    };
    handler.ownKeys = (target) => {
      s.sync(target);
      return Reflect.ownKeys(target);
    };
    handler.getOwnPropertyDescriptor = (target, key) => {
      s.sync(target);
      return Reflect.getOwnPropertyDescriptor(target, key);
    };
    handler.deleteProperty = (target, key) => {
      if (typeof key === 'string') s.mutate(target, (st) => { delete st[key]; });
      return true;
    };
  };
  if (shared) attachSharedTraps(shared);
  // Unshared process.env omits read traps so hot reads (process.env.NODE_ENV) stay fast;
  // once SHARE_ENV is used, the same Proxy's handler gains syncing traps in place so
  // previously captured references (const { env } = process) keep identity and stay in sync.
  const proxy = new NativeProxy(store, handler);
  return {
    proxy,
    share: (wsab: SharedArrayBuffer) => {
      if (!shared) {
        shared = SharedEnv.create(store, makeAlive(wsab), rt.ctx.tid);
        attachSharedTraps(shared);
      }
      return shared.sab;
    },
  };
}

/** The loop has nothing left to do: emit 'exit' and leave (node.cc's EmitProcessExitInternal). */
function exit(rt: Runtime, fallback: number): void {
  const p = rt.process;
  let code = p.exitCode ?? fallback;
  try {
    if (!p._exiting) {
      p._exiting = true;
      p.emit('exit', code);
    }
    code = p.exitCode ?? code;
  } catch (err) {
    rt.fatal(err);
  }
  rt.exit(code);
}

function abortProcess(rt: Runtime): void {
  rt.sys.call(K.kill, rt.ctx.pid, SIG.ABRT);
  rt.sys.call(K.exit_group, EXIT.kAbort);
}

/** node::errors::TriggerUncaughtException. */
function fatalException(rt: Runtime, error: unknown, fromPromise: boolean): void {
  const p = rt.process;
  let handled = false;
  // Its handlers ('uncaughtException' listeners) read the stack as V8 would format it.
  adoptError(error);
  const shouldAbort = (): boolean =>
    !rt.thread &&
    Boolean(rt.options['--abort-on-uncaught-exception']) &&
    (rt.binding('util').shouldAbortOnUncaughtToggle as Uint32Array)[0] === 1;
  if (shouldAbort()) {
    report(rt, error);
    abortProcess(rt);
    return;
  }
  if (typeof p._fatalException !== 'function') {
    // Someone replaced it (node_errors.cc: kInvalidFatalExceptionMonkeyPatching).
    report(rt, error);
    rt.exit(EXIT.kInvalidFatalExceptionMonkeyPatching);
    return;
  }
  try {
    handled = p._fatalException(error, fromPromise);
  } catch (err) {
    report(rt, err);
    if (shouldAbort()) {
      abortProcess(rt);
      return;
    }
    rt.exit(EXIT.kExceptionInFatalExceptionHandler);
    return;
  }
  if (handled) return;
  report(rt, error);
  if (shouldAbort()) {
    abortProcess(rt);
    return;
  }
  const code = p.exitCode !== undefined ? p.exitCode : EXIT.kGenericUserError;
  rt.exit(code);
}

/** Prints an uncaught error to stderr the way Node does (node_errors.cc's ReportFatalException). */
function report(rt: Runtime, error: unknown): void {
  let text: string;
  adoptError(error);
  try {
    const { fatalExceptionStackEnhancers } = rt.require('internal/errors');
    if (error !== null && typeof error === 'object') {
      fatalExceptionStackEnhancers.beforeInspector(error);
      const decorated = Boolean((error as AnyObject)[rt.privateSymbols.decorated_private_symbol]);
      const arrow = decorated ? '' : (error as AnyObject)[rt.privateSymbols.arrow_message_private_symbol];
      text = `${arrow ? `${arrow}\n` : decorated ? '' : sourceArrow(rt, error)}${fatalExceptionStackEnhancers.afterInspector(error)}`;
    } else {
      text = `Uncaught ${rt.require('internal/util/inspect').inspect(error)}`;
    }
  } catch {
    text = String((error as Error)?.stack ?? error);
  }
  const out = utf8Encode(`${text}\n\nNode.js v${NODE_VERSION_STRING}\n`);
  rt.sys.call(K.write, 2, out);
}

/** The source line an error was thrown at, with a caret under the column (V8's message, approximated). */
function sourceArrow(rt: Runtime, error: object): string {
  const stack = String((error as Error).stack ?? '');
  const m = /\n\s+at (?:.*?\()?(\/[^:()]+):(\d+):(\d+)\)?/.exec(stack);
  const source = m && sourceLineAt(rt, m[1], Number(m[2]), Number(m[3]));
  return source ? `${m[1]}:${m[2]}\n${source.line}\n${' '.repeat(source.column)}^\n\n` : '';
}
