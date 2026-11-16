// Starts Node.js as its C++ half would (node.cc, node_realm.cc): the
// per-context scripts, the process object, the builtin loaders, the bootstrap
// scripts, the main script for the command line, then the event loop.

import type { ScriptContext } from '../runtime/script.ts';
import { AT_FDCWD, TCGETS } from '../shared/abi.ts';
import { K } from '../shared/kcalls.ts';
import { utf8Decode, utf8Encode } from './bindings/buffer.ts';
import { createVersions, sourceLineAt } from './bindings/core.ts';
import { createBindings } from './bindings/index.ts';
import { markLoopStart, recordExit, type ThreadStart } from './bindings/worker.ts';
import { parseCommandLine, type CommandLine } from './cli.ts';
import type { Host } from './host.ts';
import { libSources, loadLib } from './lib.ts';
import { Loop } from './loop.ts';
import { EXIT, NODE_VERSION_STRING, type AnyObject, type Runtime } from './runtime.ts';
import { Sys } from './sys.ts';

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
function compileBuiltin(id: string): Compiled {
  const source = libSources[id];
  if (source === undefined) throw new Error(`No such built-in module: ${id}`);
  const module: { exports?: Compiled } = {};
  new Function('module', source)(module);
  return module.exports!;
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
  for (const name of ['--eval', '--print', '[has_eval_string]']) delete cli.options[name];
  return { ...cli, argv: [thread.argv0], execArgv: thread.execArgv, main: 'internal/main/worker_thread' };
}

export function start(ctx: ScriptContext, host: Host): void {
  loadLib(ctx.data);
  if (ctx.tid === ctx.pid) return boot(ctx, host, null);
  // A worker thread (bindings/worker.ts): it starts with what the thread that made it sends.
  ctx.onmessage = (_from, data) => {
    ctx.onmessage = null;
    boot(ctx, host, data as ThreadStart);
  };
}

function boot(ctx: ScriptContext, host: Host, thread: ThreadStart | null): void {
  const sys = new Sys(ctx.channel, ctx.doorbell);
  const loop = new Loop(sys, host);
  sys.onInterrupt = () => loop.takeSignals();
  const cli = thread ? workerCommandLine(thread) : parseCommandLine(ctx.argv, ctx.env);
  const exe = execPath(sys);

  // The process object before the bootstrap (node_process_object.cc).
  function process(): void {}
  const processObject: AnyObject = Object.create(process.prototype);
  let requireBuiltin: ((id: string) => any) | null = null;
  let internalBinding: ((name: string) => AnyObject) | null = null;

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
    privateSymbols: symbolTable(PRIVATE_SYMBOLS),
    options: cli.options,
    execPath: exe,
    thread,
    exit(code) {
      if (!thread) {
        sys.call(K.exit_group, code | 0);
        return;
      }
      recordExit(rt, code | 0);
      loop.messages?.shutdown();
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

  const bindings = createBindings(rt, {
    builtinIds: Object.keys(libSources),
    compileFunction: compileBuiltin,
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
    ticks: () => bindings.tickCallback?.(),
    ticksPending: () => bindings.ticksPending(),
    beforeExit: () => {
      const p = processObject;
      if (!p._exiting) p.emit('beforeExit', p.exitCode || 0);
    },
  };
  loop.hooks = hooks;

  Object.assign(processObject, {
    version: `v${NODE_VERSION_STRING}`,
    versions: createVersions(),
    arch: 'wasm32',
    platform: 'linux',
    release: { name: 'node', lts: 'Lithium' },
    env: createEnv(thread ? thread.env : ctx.env),
  });
  processObject[rt.privateSymbols.exit_info_private_symbol] = new Int32Array(3);

  // Engines older than lib/ expects (Node 22's V8, which runs the tests) lack
  // Float16Array, which primordials copy: a stand-in, never used for real.
  if (typeof (globalThis as AnyObject).Float16Array !== 'function') {
    Object.defineProperty(globalThis, 'Float16Array', {
      value: class Float16Array extends Uint16Array {},
      writable: true,
      configurable: true,
    });
  }

  // Node waits for WebAssembly compiled off the main thread (the platform's
  // tasks): so does the loop, while the host compiles.
  const wasm = WebAssembly as unknown as AnyObject;
  for (const name of ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming']) {
    const original = wasm[name];
    if (typeof original !== 'function') continue;
    const held = { [name]: (...args: unknown[]) => loop.hold(original.apply(wasm, args)) }[name];
    Object.defineProperty(held, 'length', { value: original.length });
    wasm[name] = held;
  }

  // Per-context scripts, then the realm and the bootstrap (node_realm.cc, node.cc).
  const primordials: AnyObject = Object.create(null);
  const exportsObject: AnyObject = { primordials };
  for (const id of ['internal/per_context/primordials', 'internal/per_context/domexception', 'internal/per_context/messageport']) {
    compileBuiltin(id)(exportsObject, primordials, rt.privateSymbols, rt.symbols);
  }
  bindings.setPerContextExports(exportsObject);
  compileBuiltin('internal/bootstrap/realm')(processObject, getInternalBinding, getInternalBinding, primordials);
  for (const id of [
    'internal/bootstrap/node',
    'internal/bootstrap/web/exposed-wildcard',
    'internal/bootstrap/web/exposed-window-or-worker',
    ...(thread
      ? ['internal/bootstrap/switches/is_not_main_thread', 'internal/bootstrap/switches/does_not_own_process_state']
      : ['internal/bootstrap/switches/is_main_thread', 'internal/bootstrap/switches/does_own_process_state']),
  ]) {
    compileBuiltin(id)(processObject, requireBuiltin, internalBinding, primordials);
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
  rt.call(() => compileBuiltin(main)(processObject, requireBuiltin, internalBinding, primordials));
  markLoopStart(rt);
  void loop.run().then(
    () => exit(rt, EXIT.kNoFailure),
    (err) => {
      rt.fatal(err);
      exit(rt, EXIT.kGenericUserError);
    },
  );
}

/** process.env: a string-valued view of the environment that children inherit (node_env_var.cc). */
function createEnv(env: string[]): AnyObject {
  const store: Record<string, string> = Object.create(null);
  for (const e of env) {
    const i = e.indexOf('=');
    if (i > 0) store[e.slice(0, i)] = e.slice(i + 1);
  }
  return new Proxy(store, {
    set(target, key, value) {
      if (typeof key === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      target[key] = String(value);
      return true;
    },
    defineProperty(target, key, desc) {
      if (typeof key === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      const invalid = (message: string): Error =>
        Object.assign(new TypeError(message), { code: 'ERR_INVALID_OBJECT_DEFINE_PROPERTY' });
      if (desc.get || desc.set) throw invalid("'process.env' does not accept an accessor(getter/setter) descriptor");
      if (!desc.configurable || !desc.writable || !desc.enumerable) {
        throw invalid("'process.env' only accepts a configurable, writable, and enumerable data descriptor");
      }
      target[key] = String(desc.value);
      return true;
    },
  });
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

/** node::errors::TriggerUncaughtException. */
function fatalException(rt: Runtime, error: unknown, fromPromise: boolean): void {
  const p = rt.process;
  let handled = false;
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
    rt.exit(EXIT.kExceptionInFatalExceptionHandler);
  }
  if (handled) return;
  report(rt, error);
  const code = p.exitCode && p.exitCode !== EXIT.kNoFailure ? p.exitCode : EXIT.kGenericUserError;
  rt.exit(code);
}

/** Prints an uncaught error to stderr the way Node does (node_errors.cc's ReportFatalException). */
function report(rt: Runtime, error: unknown): void {
  let text: string;
  try {
    const { fatalExceptionStackEnhancers } = rt.require('internal/errors');
    if (error !== null && typeof error === 'object') {
      fatalExceptionStackEnhancers.beforeInspector(error);
      const arrow = (error as AnyObject)[rt.privateSymbols.arrow_message_private_symbol];
      text = `${arrow ? `${arrow}\n` : sourceArrow(rt, error)}${fatalExceptionStackEnhancers.afterInspector(error)}`;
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
