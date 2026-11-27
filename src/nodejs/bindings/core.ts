// Bindings for the runtime itself: types, util, errors, async_wrap,
// task_queue, timers, process_methods, credentials, os, and those that only
// report what this runtime is (config, trace_events, ...).

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import { CJS_WRAPPER, EXIT, NODE_VERSION_STRING, type AnyObject, type Binding, type Runtime } from '../runtime.ts';
import { errorAdopter, setPrepareStackTraceCallback } from '../stack.ts';
import { dlopen } from './addons.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { SQLITE_VERSION, haveNative } from '../lib.ts';

// --- types: brand checks without V8's internals ----------------------------------------

const toTag = (v: unknown): string => Object.prototype.toString.call(v);
const brand = (method: (this: unknown) => unknown) => (v: unknown): boolean => {
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return false;
  try {
    method.call(v);
    return true;
  } catch {
    return false;
  }
};
const getter = (proto: object, name: string): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(proto, name)!.get as (this: unknown) => unknown;
const GeneratorFunction = Object.getPrototypeOf(function* () {}) as object;
const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}) as object;

export function createTypesBinding(): Binding {
  const isArrayBuffer = brand(getter(ArrayBuffer.prototype, 'byteLength'));
  const isSharedArrayBuffer = brand(getter(SharedArrayBuffer.prototype, 'byteLength'));
  const isNumberObject = brand(Number.prototype.valueOf);
  const isStringObject = brand(String.prototype.valueOf);
  const isBooleanObject = brand(Boolean.prototype.valueOf);
  const isBigIntObject = brand(BigInt.prototype.valueOf);
  const isSymbolObject = brand(Symbol.prototype.valueOf);
  const errorIsError = (Error as unknown as { isError?: (v: unknown) => boolean }).isError;
  const isNativeError = (v: unknown): boolean => (errorIsError ? errorIsError(v) : toTag(v) === '[object Error]');
  // util.inspect asks this before it reads an error's stack: where errors the engine throws need their
  // stack made V8's (stack.ts), that happens here.
  const adopt = errorAdopter();
  return {
    isExternal: () => false,
    isProxy: () => false,
    isDate: brand(Date.prototype.getTime),
    isRegExp: brand(getter(RegExp.prototype, 'source')),
    isMap: brand(Map.prototype.has as () => unknown),
    isSet: brand(Set.prototype.has as () => unknown),
    isWeakMap: brand(WeakMap.prototype.has as () => unknown),
    isWeakSet: brand(WeakSet.prototype.has as () => unknown),
    isArrayBuffer,
    isSharedArrayBuffer,
    isAnyArrayBuffer: (v: unknown) => isArrayBuffer(v) || isSharedArrayBuffer(v),
    isDataView: brand(getter(DataView.prototype, 'byteLength')),
    isNumberObject,
    isStringObject,
    isBooleanObject,
    isBigIntObject,
    isSymbolObject,
    isBoxedPrimitive: (v: unknown) =>
      isNumberObject(v) || isStringObject(v) || isBooleanObject(v) || isBigIntObject(v) || isSymbolObject(v),
    isNativeError: adopt
      ? (v: unknown) => {
          const yes = isNativeError(v);
          if (yes) adopt(v);
          return yes;
        }
      : isNativeError,
    isPromise: (v: unknown) => toTag(v) === '[object Promise]' && typeof (v as AnyObject).then === 'function',
    isArgumentsObject: (v: unknown) => toTag(v) === '[object Arguments]',
    isMapIterator: (v: unknown) => toTag(v) === '[object Map Iterator]',
    isSetIterator: (v: unknown) => toTag(v) === '[object Set Iterator]',
    isGeneratorObject: (v: unknown) => toTag(v) === '[object Generator]' || toTag(v) === '[object AsyncGenerator]',
    isAsyncFunction: (v: unknown) =>
      typeof v === 'function' && (toTag(v) === '[object AsyncFunction]' || toTag(v) === '[object AsyncGeneratorFunction]'),
    isGeneratorFunction: (v: unknown) =>
      typeof v === 'function' &&
      (Object.getPrototypeOf(v) === GeneratorFunction || Object.getPrototypeOf(v) === AsyncGeneratorFunction),
    isModuleNamespaceObject: (v: unknown) => toTag(v) === '[object Module]' && Object.getPrototypeOf(v) === null,
  };
}

// --- util ------------------------------------------------------------------------------------

/** handleTypes in internal/util.js. */
const HANDLE_TCP = 0;
const HANDLE_TTY = 1;
const HANDLE_FILE = 3;
const HANDLE_PIPE = 4;
const HANDLE_UNKNOWN = 5;

/** What kind of handle Node would make for `fd` (uv_guess_handle). */
export function guessHandleType(rt: Runtime, fd: number): number {
  const st = rt.sys.call(K.fstat, fd);
  if (typeof st !== 'object' || st === null) return HANDLE_UNKNOWN;
  const type = (st as { mode: number }).mode & A.S_IFMT;
  if (type === A.S_IFREG || type === A.S_IFDIR) return HANDLE_FILE;
  if (type === A.S_IFCHR) return rt.sys.call(K.ioctl, fd, A.TCGETS, null) instanceof Object ? HANDLE_TTY : HANDLE_FILE;
  if (type === A.S_IFIFO) return HANDLE_PIPE;
  if (type === A.S_IFSOCK) {
    const domain = rt.sys.call(K.getsockname, fd) as { family?: number } | number;
    return typeof domain === 'object' && domain.family === A.AF_UNIX ? HANDLE_PIPE : HANDLE_TCP;
  }
  return HANDLE_UNKNOWN;
}

/** Parses a dotenv file (node_dotenv.cc, simplified: quotes, escapes in double quotes, comments). */
export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|[^#\r\n]*)/gm;
  for (const m of content.matchAll(re)) {
    let v = m[2].trim();
    const q = v[0];
    if ((q === '"' || q === "'" || q === '`') && v.endsWith(q)) {
      v = v.slice(1, -1);
      if (q === '"') v = v.replace(/\\n/g, '\n');
    }
    out[m[1]] = v;
  }
  return out;
}

/** util.getCallSites(): the frames above its caller (lib/util.js), from V8's structured stack trace (or stack.ts's). */
function getCallSites(frames: number): object[] {
  const { prepareStackTrace, stackTraceLimit } = Error;
  const holder: { stack?: NodeJS.CallSite[] } = {};
  try {
    Error.prepareStackTrace = (_err, sites) => sites;
    Error.stackTraceLimit = frames + 1;
    Error.captureStackTrace(holder, getCallSites);
    return holder.stack!.slice(1).map((site) => ({
      functionName: site.getFunctionName() ?? '',
      // Compiled code is named by its `//# sourceURL=`.
      scriptName: site.getScriptNameOrSourceURL() ?? '',
      lineNumber: site.getLineNumber() ?? 0,
      columnNumber: site.getColumnNumber() ?? 0,
      column: site.getColumnNumber() ?? 0,
    }));
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

export function createUtilBinding(rt: Runtime): Binding {
  const shouldAbortOnUncaughtToggle = new Uint32Array(1);
  return {
    constants: {
      kPending: 0,
      kFulfilled: 1,
      kRejected: 2,
      kExiting: 0,
      kExitCode: 1,
      kHasExitCode: 2,
      ALL_PROPERTIES: 0,
      ONLY_WRITABLE: 1,
      ONLY_ENUMERABLE: 2,
      ONLY_CONFIGURABLE: 4,
      SKIP_STRINGS: 8,
      SKIP_SYMBOLS: 16,
      kDisallowCloneAndTransfer: 0,
      kTransferable: 1,
      kCloneable: 2,
    },
    privateSymbols: rt.privateSymbols,
    shouldAbortOnUncaughtToggle,
    guessHandleType: (fd: number) => guessHandleType(rt, fd),
    // V8 internals that JavaScript cannot see: the answers inspect() copes with.
    getPromiseDetails: () => undefined,
    getProxyDetails: () => undefined,
    previewEntries: (v: unknown, isIterator?: boolean) => (isIterator ? [[], false] : []),
    getExternalValue: () => 0n,
    getCallerLocation: () => undefined,
    // Whether the first frame outside Node's own code is in a node_modules directory (deprecations skip those).
    isInsideNodeModules(frameLimit = 10, defaultValue = false) {
      const limit = Error.stackTraceLimit;
      const need = frameLimit + 4;
      let stack: string;
      try {
        if (typeof limit === 'number' && limit < need) Error.stackTraceLimit = need;
        stack = String(new Error().stack);
      } finally {
        Error.stackTraceLimit = limit;
      }
      let seen = 0;
      for (const frame of stack.split('\n').slice(1)) {
        const file = /\(?([^()\s]+):\d+:\d+\)?$/.exec(frame)?.[1];
        if (file?.startsWith('h5box:')) continue;
        if (++seen > frameLimit) break;
        if (!file || file.startsWith('node:')) continue;
        return /[\\/]node_modules[\\/]/.test(file);
      }
      return defaultValue;
    },
    getCallSites,
    markPromiseAsHandled: (p: Promise<unknown>) => {
      p.catch(() => {});
    },
    isConstructor: (fn: unknown) => {
      if (typeof fn !== 'function') return false;
      try {
        Reflect.construct(String, [], fn as new () => unknown);
        return true;
      } catch {
        return false;
      }
    },
    getConstructorName(obj: object): string {
      for (let o: object | null = obj; o !== null; o = Object.getPrototypeOf(o)) {
        const d = Object.getOwnPropertyDescriptor(o, 'constructor');
        if (d && typeof d.value === 'function' && d.value.name) return d.value.name;
      }
      return '';
    },
    getOwnNonIndexProperties(obj: object, filter: number): (string | symbol)[] {
      const keys = Reflect.ownKeys(obj).filter((k) => typeof k !== 'string' || !/^(0|[1-9]\d*)$/.test(k) || Number(k) >= 2 ** 32 - 1);
      return keys.filter((k) => {
        if (filter & 8 && typeof k === 'string') return false;
        if (filter & 16 && typeof k === 'symbol') return false;
        if (filter & 2) return Object.getOwnPropertyDescriptor(obj, k)?.enumerable;
        return true;
      });
    },
    defineLazyProperties(target: AnyObject, id: string, keys: string[], enumerable = true) {
      for (const key of keys) {
        let value: unknown;
        let loaded = false;
        Object.defineProperty(target, key, {
          configurable: true,
          enumerable,
          get() {
            if (!loaded) {
              value = rt.require(id)[key];
              loaded = true;
            }
            return value;
          },
          set(v) {
            value = v;
            loaded = true;
          },
        });
      }
    },
    sleep(ms: number) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    parseEnv,
    getSharedArrayBufferGrowable: (sab: SharedArrayBuffer) => (sab as unknown as { growable?: boolean }).growable ?? false,
    constructSharedArrayBuffer: (length: number) => new SharedArrayBuffer(length),
    arrayBufferViewHasBuffer: () => true,
    WeakReference: class WeakReference {
      private readonly ref: WeakRef<object>;
      private strong: object | null = null;
      constructor(target: object) {
        this.ref = new WeakRef(target);
      }
      get(): object | undefined {
        return this.ref.deref();
      }
      incRef(): void {
        this.strong = this.ref.deref() ?? null;
      }
      decRef(): void {
        this.strong = null;
      }
    },
  };
}

// --- errors ---------------------------------------------------------------------------------

/**
 * Line `lineNumber` of `file` and the 0-based column `columnNumber` (1-based) points
 * at, for messages that quote the source: V8 has it, JavaScript reads the file.
 */
export function sourceLineAt(rt: Runtime, file: string, lineNumber: number, columnNumber: number): { line: string; column: number } | null {
  const fd = rt.sys.call(K.openat, A.AT_FDCWD, file, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (typeof fd !== 'number' || fd < 0) return null;
  const data = rt.sys.call(K.pread, fd, 1 << 20, 0);
  rt.sys.call(K.close, fd);
  if (!(data instanceof Uint8Array)) return null;
  const line = utf8Decode(data).split('\n')[lineNumber - 1];
  if (line === undefined) return null;
  let column = columnNumber - 1;
  if (lineNumber === 1 && column >= line.length) column -= CJS_WRAPPER.length;
  return { line, column: Math.max(0, column) };
}

/** Where `error` was captured (its stack not formatted yet: assert.ok() captures one frame for its message). */
function errorSourcePositions(rt: Runtime, error: object): AnyObject {
  const { prepareStackTrace } = Error;
  let site: NodeJS.CallSite | undefined;
  try {
    Error.prepareStackTrace = (_err, sites) => sites;
    site = (error as { stack?: NodeJS.CallSite[] }).stack?.[0];
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
  }
  const file = site?.getScriptNameOrSourceURL() ?? '';
  const lineNumber = site?.getLineNumber() ?? 0;
  const source = file.startsWith('/') ? sourceLineAt(rt, file, lineNumber, site?.getColumnNumber() ?? 1) : null;
  return { sourceLine: source?.line ?? '', scriptResourceName: file, lineNumber, startColumn: source?.column ?? 0 };
}

export function createErrorsBinding(rt: Runtime): Binding {
  return {
    exitCodes: EXIT,
    // V8 formats stacks through Error.prepareStackTrace, which the realm sets to Node's own; other engines
    // through stack.ts, which calls Node's callback as Node's C++ has V8 do.
    setPrepareStackTraceCallback,
    setGetSourceMapErrorSource() {},
    setSourceMapsEnabled() {},
    setMaybeCacheGeneratedSourceMap() {},
    setEnhanceStackForFatalException() {},
    noSideEffectsToString: (v: unknown) => {
      try {
        return String(v);
      } catch {
        return Object.prototype.toString.call(v);
      }
    },
    triggerUncaughtException: (err: unknown, fromPromise: boolean) => rt.fatal(err, fromPromise),
    getErrorSourcePositions: (error: object) => errorSourcePositions(rt, error),
  };
}

// --- async_wrap ----------------------------------------------------------------------------

/** AsyncWrap provider types (async_wrap.h), in order. */
const PROVIDERS = [
  'NONE', 'DIRHANDLE', 'DNSCHANNEL', 'ELDHISTOGRAM', 'FILEHANDLE', 'FILEHANDLECLOSEREQ', 'BLOBREADER',
  'FSEVENTWRAP', 'FSREQCALLBACK', 'FSREQPROMISE', 'GETADDRINFOREQWRAP', 'GETNAMEINFOREQWRAP', 'HEAPSNAPSHOT',
  'HTTP2SESSION', 'HTTP2STREAM', 'HTTP2PING', 'HTTP2SETTINGS', 'HTTPINCOMINGMESSAGE', 'HTTPCLIENTREQUEST',
  'JSSTREAM', 'JSUDPWRAP', 'MESSAGEPORT', 'PIPECONNECTWRAP', 'PIPESERVERWRAP', 'PIPEWRAP', 'PROCESSWRAP',
  'PROMISE', 'QUERYWRAP', 'SHUTDOWNWRAP', 'SIGNALWRAP', 'STATWATCHER', 'STREAMPIPE', 'TCPCONNECTWRAP',
  'TCPSERVERWRAP', 'TCPWRAP', 'TTYWRAP', 'UDPSENDWRAP', 'UDPWRAP', 'SIGINTWATCHDOG', 'WORKER',
  'WORKERHEAPSNAPSHOT', 'WRITEWRAP', 'ZLIB',
];
export const PROVIDER = Object.fromEntries(PROVIDERS.map((name, i) => [name, i])) as Record<string, number>;
/** Resource names returned by process.getActiveResourcesInfo() for HandleWrap providers (never derived from minified class names). */
export const RESOURCE_NAME: Record<number, string> = {
  [PROVIDER.FSEVENTWRAP]: 'FSEventWrap',
  [PROVIDER.PIPEWRAP]: 'PipeWrap',
  [PROVIDER.PIPESERVERWRAP]: 'PipeServerWrap',
  [PROVIDER.PROCESSWRAP]: 'ProcessWrap',
  [PROVIDER.SIGNALWRAP]: 'SignalWrap',
  [PROVIDER.STATWATCHER]: 'StatWatcher',
  [PROVIDER.TCPWRAP]: 'TCPWrap',
  [PROVIDER.TCPSERVERWRAP]: 'TCPServerWrap',
  [PROVIDER.TTYWRAP]: 'TTYWrap',
  [PROVIDER.UDPWRAP]: 'UDPWrap',
  [PROVIDER.MESSAGEPORT]: 'MessagePort',
};

export function createAsyncWrapBinding(rt: Runtime): Binding {
  const constants = {
    kInit: 0, kBefore: 1, kAfter: 2, kDestroy: 3, kPromiseResolve: 4, kTotals: 5, kCheck: 6, kStackLength: 7,
    kUsesExecutionAsyncResource: 8,
    kExecutionAsyncId: 0, kTriggerAsyncId: 1, kAsyncIdCounter: 2, kDefaultTriggerAsyncId: 3,
  };
  const asyncHookFields = new Uint32Array(9);
  const asyncIdFields = new Float64Array(4);
  asyncIdFields[constants.kAsyncIdCounter] = 1;
  asyncIdFields[constants.kDefaultTriggerAsyncId] = -1;
  asyncIdFields[constants.kExecutionAsyncId] = 1;
  /** lib/'s hooks (setupHooks), and the ids whose destroy hooks are due. */
  let hooks: AnyObject | null = null;
  let destroyIds: number[] = [];
  // An AsyncResource that lib/ destroys on collection (registerDestroyHook) and that was not destroyed by hand.
  const collected = new FinalizationRegistry<{ asyncId: number; destroyed?: { destroyed: boolean } }>(({ asyncId, destroyed }) => {
    if (!destroyed?.destroyed) binding.queueDestroyAsyncId(asyncId);
  });
  const binding: Binding = {
    constants,
    Providers: PROVIDER,
    async_hook_fields: asyncHookFields,
    async_id_fields: asyncIdFields,
    async_ids_stack: new Float64Array(32),
    execution_async_resources: [],
    setupHooks(h: AnyObject) {
      hooks = h;
    },
    setCallbackTrampoline() {},
    setPromiseHooks() {},
    registerDestroyHook(resource: object, asyncId: number, destroyed?: { destroyed: boolean }) {
      collected.register(resource, { asyncId, destroyed });
    },
    // As AsyncWrap::EmitDestroy: the destroy hooks run for the ids queued, in an immediate.
    queueDestroyAsyncId(asyncId: number) {
      if (destroyIds.length === 0) {
        rt.loop.setImmediate(() => {
          const ids = destroyIds;
          destroyIds = [];
          for (const id of ids) hooks?.destroy(id);
        });
      }
      destroyIds.push(asyncId);
    },
    clearAsyncIdStack() {
      asyncIdFields[constants.kExecutionAsyncId] = 0;
      asyncIdFields[constants.kTriggerAsyncId] = 0;
      asyncHookFields[constants.kStackLength] = 0;
      binding.execution_async_resources.length = 0;
    },
    pushAsyncContext(asyncId: number, triggerAsyncId: number, resource: unknown) {
      const offset = asyncHookFields[constants.kStackLength];
      if (offset * 2 >= binding.async_ids_stack.length) {
        const grown = new Float64Array(binding.async_ids_stack.length * 2);
        grown.set(binding.async_ids_stack);
        binding.async_ids_stack = grown;
      }
      binding.async_ids_stack[offset * 2] = asyncIdFields[constants.kExecutionAsyncId];
      binding.async_ids_stack[offset * 2 + 1] = asyncIdFields[constants.kTriggerAsyncId];
      asyncHookFields[constants.kStackLength]++;
      asyncIdFields[constants.kExecutionAsyncId] = asyncId;
      asyncIdFields[constants.kTriggerAsyncId] = triggerAsyncId;
      binding.execution_async_resources[offset] = resource;
    },
    popAsyncContext(asyncId: number) {
      const offset = asyncHookFields[constants.kStackLength] - 1;
      if (offset < 0) return false;
      if (asyncIdFields[constants.kExecutionAsyncId] !== asyncId) return false;
      asyncIdFields[constants.kExecutionAsyncId] = binding.async_ids_stack[offset * 2];
      asyncIdFields[constants.kTriggerAsyncId] = binding.async_ids_stack[offset * 2 + 1];
      asyncHookFields[constants.kStackLength] = offset;
      binding.execution_async_resources.length = offset;
      return offset > 0;
    },
    executionAsyncResource: (index: number) => binding.execution_async_resources[index],
  };
  return binding;
}

// --- task_queue and timers --------------------------------------------------------------------

export interface TickState {
  binding: Binding;
  pending(): boolean;
  callback: (() => void) | null;
}

export function createTaskQueueBinding(rt: Runtime): TickState {
  const fields = new Uint8Array(2);
  // tickInfo[kHasTickScheduled] is written by process.nextTick(): wake a waiting loop.
  const tickInfo = {
    get 0() {
      return fields[0];
    },
    set 0(v: number) {
      fields[0] = v;
      if (v) rt.loop.wake();
    },
    get 1() {
      return fields[1];
    },
    set 1(v: number) {
      fields[1] = v;
      if (v) rt.loop.wake();
    },
  };
  const state: TickState = {
    callback: null,
    pending: () => fields[0] === 1 || fields[1] === 1,
    binding: {
      tickInfo,
      promiseRejectEvents: {
        kPromiseRejectWithNoHandler: 0,
        kPromiseHandlerAddedAfterReject: 1,
        kPromiseResolveAfterResolved: 2,
        kPromiseRejectAfterResolved: 3,
      },
      // Promise jobs cannot be run on demand from JavaScript: they run when the loop yields.
      runMicrotasks() {},
      setTickCallback(fn: () => void) {
        state.callback = fn;
      },
      enqueueMicrotask(fn: () => void) {
        rt.host.queueMicrotask(() => {
          try {
            fn();
          } catch (err) {
            rt.fatal(err);
          }
        });
      },
      setPromiseRejectCallback(fn: (type: number, promise: Promise<unknown>, reason: unknown) => void) {
        rt.host.onRejection((type, promise, reason) => {
          fn(type === 'unhandled' ? 0 : 1, promise, reason);
          rt.loop.wake();
        });
      },
    },
  };
  return state;
}

export function createTimersBinding(rt: Runtime): Binding {
  const loop = rt.loop;
  return {
    immediateInfo: loop.immediateInfo,
    timeoutInfo: new Int32Array(1),
    // As Environment::GetNowUint64(): the loop's time brought up to date first, so a timer set late in a tick is not due early.
    getLibuvNow: () => {
      loop.updateTime();
      return loop.now;
    },
    setupTimers(processImmediate: () => void, processTimers: (now: number) => number) {
      loop.processImmediate = processImmediate;
      loop.processTimers = processTimers;
    },
    scheduleTimer: (ms: number) => loop.scheduleTimer(ms),
    toggleTimerRef: (on: boolean) => loop.toggleTimerRef(on),
    toggleImmediateRef: (on: boolean) => loop.toggleImmediateRef(on),
  };
}

// --- process_methods and credentials ----------------------------------------------------------

interface Ids {
  pid: number;
  ppid: number;
  uid: number;
  euid: number;
  gid: number;
  egid: number;
}

export function createProcessMethodsBinding(rt: Runtime, argv: string[], execArgv: string[]): Binding {
  const { sys, host } = rt;
  const hrtimeBuffer = new Uint32Array(3);
  const hrBig = new BigUint64Array(hrtimeBuffer.buffer, 0, 1);
  const started = host.now();
  const nowNs = (): bigint => BigInt(Math.round((host.timeOrigin + host.now() - rt.ctx.bootTime) * 1e6));
  let title = argv[0] ?? 'node';
  return {
    hrtimeBuffer,
    hrtime() {
      const ns = nowNs();
      const sec = ns / 1_000_000_000n;
      hrtimeBuffer[0] = Number(sec >> 32n);
      hrtimeBuffer[1] = Number(sec & 0xffffffffn);
      hrtimeBuffer[2] = Number(ns % 1_000_000_000n);
    },
    hrtimeBigInt() {
      hrBig[0] = nowNs();
    },
    uptime: () => (host.now() - started) / 1000,
    cpuUsage(out: Float64Array) {
      out[0] = (host.now() - started) * 1000;
      out[1] = 0;
    },
    threadCpuUsage(out: Float64Array) {
      out[0] = (host.now() - started) * 1000;
      out[1] = 0;
    },
    resourceUsage(out: Float64Array) {
      out.fill(0);
      out[0] = (host.now() - started) * 1000;
    },
    memoryUsage(out: Float64Array) {
      const heap = host.heap();
      out[0] = heap?.total ?? 0;
      out[1] = heap?.total ?? 0;
      out[2] = heap?.used ?? 0;
      out[3] = 0;
      out[4] = 0;
    },
    rss: () => 0,
    constrainedMemory: () => 0,
    availableMemory: () => {
      const info = sys.call(K.sysinfo) as { freeram?: number } | number;
      return typeof info === 'object' ? (info.freeram ?? 0) : 0;
    },
    _rawDebug(message: string) {
      sys.call(K.write, 2, utf8Encode(`${message}\n`));
    },
    reallyExit(code: number) {
      rt.exit(code | 0);
    },
    _kill: (pid: number, sig: number) => {
      const r = sys.n(K.kill, pid, sig);
      return r < 0 ? r : 0;
    },
    abort() {
      sys.call(K.kill, rt.ctx.pid, A.SIG.ABRT);
      sys.call(K.exit_group, EXIT.kAbort);
    },
    cwd() {
      const r = sys.call(K.getcwd);
      if (typeof r === 'number') throw rt.uvException(r, 'uv_cwd');
      return r as string;
    },
    chdir(dir: string) {
      const r = sys.n(K.chdir, dir);
      if (r < 0) throw rt.uvException(r, 'chdir', dir);
    },
    umask: (mask?: number) => {
      if (mask === undefined) {
        const old = sys.n(K.umask, 0);
        sys.call(K.umask, old);
        return old;
      }
      return sys.n(K.umask, mask);
    },
    dlopen: (module: AnyObject, filename: string) => dlopen(rt, module, filename),
    execve() {
      throw new Error('process.execve() is not supported by this runtime');
    },
    _debugProcess() {},
    _debugEnd() {},
    _getActiveHandles: () => rt.loop.handles(),
    _getActiveRequests: () => [],
    getActiveResourcesInfo: () => rt.loop.activeResources(),
    setEmitWarningSync() {},
    resetStdioForTesting() {},
    loadEnvFile(path?: string) {
      const file = path ?? '.env';
      const fd = sys.n(K.openat, A.AT_FDCWD, file, A.O_RDONLY | A.O_CLOEXEC, 0);
      if (fd < 0) throw rt.uvException(fd, 'open', file);
      const chunks: Uint8Array[] = [];
      for (;;) {
        const d = sys.call(K.read, fd, 65536);
        if (!(d instanceof Uint8Array) || d.length === 0) break;
        chunks.push(d);
      }
      sys.call(K.close, fd);
      const env = rt.process.env as AnyObject;
      for (const [k, v] of Object.entries(parseEnv(utf8Decode(concat(chunks))))) if (!(k in env)) env[k] = v;
    },
    patchProcessObject(process: AnyObject) {
      const ids = sys.call(K.getids) as unknown as Ids;
      Object.defineProperty(process, 'title', {
        configurable: true,
        enumerable: true,
        get: () => title,
        set: (v) => {
          title = String(v);
          sys.call(K.prctl, 15 /* PR_SET_NAME */, title);
        },
      });
      process.argv = [...argv];
      process.execArgv = [...execArgv];
      process.pid = ids.pid;
      process.ppid = ids.ppid;
      process.execPath = rt.execPath;
      let debugPort = 9229;
      Object.defineProperty(process, 'debugPort', {
        configurable: true,
        enumerable: true,
        get: () => debugPort,
        set: (v) => (debugPort = Number(v)),
      });
    },
  };
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

export function createCredentialsBinding(rt: Runtime): Binding {
  const { sys } = rt;
  const ids = (): Ids => sys.call(K.getids) as unknown as Ids;
  const env = (name: string): string | undefined => {
    for (const e of rt.ctx.env) if (e.startsWith(`${name}=`)) return e.slice(name.length + 1);
    return undefined;
  };
  const setids = (kind: string, syscall: string) => (id: number) => {
    const r = sys.n(K.setids, kind, id, -1, -1);
    if (r < 0) throw rt.uvException(r, syscall);
  };
  return {
    implementsPosixCredentials: true,
    safeGetenv: env,
    getTempDir: () => env('TMPDIR') ?? env('TMP') ?? env('TEMP') ?? '/tmp',
    getuid: () => ids().uid,
    geteuid: () => ids().euid,
    getgid: () => ids().gid,
    getegid: () => ids().egid,
    getgroups: () => sys.call(K.getgroups),
    setuid: setids('setuid', 'setuid'),
    setgid: setids('setgid', 'setgid'),
    seteuid: (id: number) => {
      const r = sys.n(K.setids, 'setresuid', -1, id, -1);
      if (r < 0) throw rt.uvException(r, 'seteuid');
    },
    setegid: (id: number) => {
      const r = sys.n(K.setids, 'setresgid', -1, id, -1);
      if (r < 0) throw rt.uvException(r, 'setegid');
    },
    setgroups: (groups: number[]) => {
      const r = sys.n(K.setgroups, groups);
      if (r < 0) throw rt.uvException(r, 'setgroups');
    },
    initgroups: () => {},
  };
}

// --- os ------------------------------------------------------------------------------------------

/** A line of /etc/passwd for `uid`: [name, passwd, uid, gid, gecos, home, shell]. */
export function passwdEntry(rt: Runtime, uid: number): string[] | null {
  const fd = rt.sys.n(K.openat, A.AT_FDCWD, '/etc/passwd', A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return null;
  const data = rt.sys.call(K.pread, fd, 1 << 20, 0);
  rt.sys.call(K.close, fd);
  if (!(data instanceof Uint8Array)) return null;
  for (const line of utf8Decode(data).split('\n')) {
    const f = line.split(':');
    if (f.length >= 7 && Number(f[2]) === uid) return f;
  }
  return null;
}

export function createOsBinding(rt: Runtime): Binding {
  const { sys } = rt;
  const uname = (): AnyObject => sys.call(K.uname) as AnyObject;
  const sysinfo = (): AnyObject => sys.call(K.sysinfo) as AnyObject;
  const env = (name: string): string | undefined => (rt.process.env as AnyObject | undefined)?.[name];
  return {
    getHostname: () => uname().nodename,
    getOSInformation: () => {
      const u = uname();
      return [u.sysname, u.version, u.release, u.machine];
    },
    getHomeDirectory: () => env('HOME') ?? passwdEntry(rt, (sys.call(K.getids) as unknown as Ids).uid)?.[5] ?? '/',
    getUptime: () => sysinfo().uptime,
    getTotalMem: () => sysinfo().totalram,
    getFreeMem: () => sysinfo().freeram,
    getCPUs: () => {
      const out: unknown[] = [];
      for (let i = 0; i < rt.ctx.cpuCount; i++) out.push('WebAssembly (h5box)', 0, 0, 0, 0, 0, 0);
      return out;
    },
    getInterfaceAddresses: () => [
      'lo', '127.0.0.1', '255.0.0.0', 'IPv4', '00:00:00:00:00:00', true, -1,
      'eth0', '10.0.2.15', '255.255.255.0', 'IPv4', '52:54:00:12:34:56', false, -1,
    ],
    getLoadAvg: (out: Float64Array) => out.fill(0),
    getAvailableParallelism: () => rt.ctx.cpuCount,
    getUserInfo(options: unknown, ctx: AnyObject) {
      const ids = sys.call(K.getids) as unknown as Ids;
      const pw = passwdEntry(rt, ids.uid);
      if (!pw) {
        if (ctx) {
          ctx.errno = -2;
          ctx.code = 'ENOENT';
          ctx.syscall = 'uv_os_get_passwd';
        }
        return undefined;
      }
      void options;
      return { uid: ids.uid, gid: ids.gid, username: pw[0], homedir: pw[5], shell: pw[6] || null };
    },
    getPriority: (pid: number) => {
      const r = sys.n(K.priority, 'get', 0, pid, 0);
      return r < 0 ? r : 20 - r;
    },
    setPriority: (pid: number, prio: number) => sys.n(K.priority, 'set', 0, pid, prio),
    isBigEndian: false,
  };
}

// --- what this runtime is ----------------------------------------------------------------------

export function createConfigBinding(): Binding {
  return {
    // TextDecoder, buffer.transcode and string widths through bindings/icu.ts (the host's decoders).
    hasIntl: true,
    hasSmallICU: false,
    // node:inspector loads; what would start an inspector says it is not available (inspector.ts).
    hasInspector: true,
    hasNodeOptions: true,
    // crypto is there in part (bindings/crypto.ts); TLS is not.
    hasOpenSSL: true,
    openSSLIsBoringSSL: false,
    fipsMode: false,
    hasTracing: false,
    isDebugBuild: false,
    noBrowserGlobals: false,
    bits: 32,
    getDefaultLocale: () => undefined,
  };
}

/** process.config (config.gypi) as JSON: what lib/ looks at. */
export const PROCESS_CONFIG = JSON.stringify({
  target_defaults: { cflags: [], default_configuration: 'Release', defines: [], include_dirs: [], libraries: [] },
  variables: {
    host_arch: 'wasm32',
    target_arch: 'wasm32',
    node_module_version: 147,
    napi_build_version: '10',
    node_shared: false,
    node_use_amaro: false,
    node_use_openssl: false,
    node_use_quic: false,
    node_use_dtls: false,
    node_use_node_code_cache: false,
    node_use_node_snapshot: false,
    v8_enable_i18n_support: 0,
    v8_enable_inspector: 0,
  },
});

export function createVersions(): Record<string, string> {
  return {
    node: NODE_VERSION_STRING,
    h5box: '0.1.0',
    acorn: '8.15.0',
    uv: '1.52.1',
    modules: '147',
    napi: '10',
    // crypto loads only when this is set: bindings/crypto.ts implements a part of it.
    openssl: '0.0.0-h5box',
    ...(haveNative() ? { sqlite: SQLITE_VERSION } : {}),
  };
}

export function createPerformanceBinding(rt: Runtime): Binding {
  const host = rt.host;
  const constants: Record<string, number> = {
    NODE_PERFORMANCE_ENTRY_TYPE_GC: 0,
    NODE_PERFORMANCE_ENTRY_TYPE_HTTP: 1,
    NODE_PERFORMANCE_ENTRY_TYPE_HTTP2: 2,
    NODE_PERFORMANCE_ENTRY_TYPE_NET: 3,
    NODE_PERFORMANCE_ENTRY_TYPE_DNS: 4,
    NODE_PERFORMANCE_ENTRY_TYPE_QUIC: 5,
    NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN_TIMESTAMP: 0,
    NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN: 1,
    NODE_PERFORMANCE_MILESTONE_ENVIRONMENT: 2,
    NODE_PERFORMANCE_MILESTONE_NODE_START: 3,
    NODE_PERFORMANCE_MILESTONE_V8_START: 4,
    NODE_PERFORMANCE_MILESTONE_LOOP_START: 5,
    NODE_PERFORMANCE_MILESTONE_LOOP_EXIT: 6,
    NODE_PERFORMANCE_MILESTONE_BOOTSTRAP_COMPLETE: 7,
  };
  const milestones = new Float64Array(8).fill(-1);
  const originNs = host.now() * 1e6;
  milestones[0] = (host.timeOrigin + host.now()) * 1e3;
  for (let i = 1; i <= 5; i++) milestones[i] = originNs;
  const binding: Binding = {
    constants,
    milestones,
    observerCounts: new Uint32Array(6),
    now: () => host.now() - originNs / 1e6,
    markBootstrapComplete() {
      milestones[7] = host.now() * 1e6;
    },
    loopIdleTime: () => 0,
    /** lib/'s callback for performance entries the bindings make (http2's): bindings call `entryCallback`. */
    setupObservers(callback: unknown) {
      binding.entryCallback = callback;
    },
    installGarbageCollectionTracking() {},
    removeGarbageCollectionTracking() {},
    updateGarbageCollectionTracking() {},
    notify() {},
    uvMetricsInfo: () => [0, 0, 0],
    createELDHistogram() {
      throw new Error('monitorEventLoopDelay() is not supported by this runtime');
    },
  };
  return binding;
}

export function createTraceEventsBinding(): Binding {
  return {
    trace() {},
    isTraceCategoryEnabled: () => false,
    setTraceCategoryStateUpdateHandler() {},
    getCategoryEnabledBuffer: () => new Uint8Array(1),
    getEnabledCategories: () => '',
    hasAgent: () => false,
    usePerfetto: false,
    CategorySet: class CategorySet {
      enable(): void {}
      disable(): void {}
    },
  };
}

export function createMksnapshotBinding(): Binding {
  return {
    isBuildingSnapshotBuffer: new Uint8Array(1),
    setSerializeCallback() {},
    setDeserializeCallback() {},
    setDeserializeMainFunction() {},
    runEmbedderPreload() {},
    anonymousMainPath: '__node_anonymous_main',
  };
}

export function createV8Binding(rt: Runtime): Binding {
  const heap = new Float64Array(14);
  return {
    cachedDataVersionTag: () => 0,
    setFlagsFromString() {},
    setHeapProfile() {},
    isStringOneByteRepresentation: (s: string) => !/[^\u0000-ÿ]/.test(s),
    heapStatisticsBuffer: heap,
    heapCodeStatisticsBuffer: new Float64Array(4),
    heapSpaceStatisticsBuffer: new Float64Array(5),
    // What JavaScript can see of the heap (Chromium's performance.memory), and a nominal limit.
    updateHeapStatisticsBuffer() {
      const m = rt.host.heap();
      heap[0] = heap[2] = m?.total ?? 64 << 20;
      heap[4] = m?.used ?? 32 << 20;
      heap[5] = m?.limit ?? 4 * 2 ** 30;
      heap[3] = heap[5] - heap[4];
    },
    updateHeapCodeStatisticsBuffer() {},
    updateHeapSpaceStatisticsBuffer() {},
    kHeapSpaces: [],
    kTotalHeapSizeIndex: 0, kTotalHeapSizeExecutableIndex: 1, kTotalPhysicalSizeIndex: 2,
    kTotalAvailableSize: 3, kUsedHeapSizeIndex: 4, kHeapSizeLimitIndex: 5, kMallocedMemoryIndex: 6,
    kPeakMallocedMemoryIndex: 7, kDoesZapGarbageIndex: 8, kNumberOfNativeContextsIndex: 9,
    kNumberOfDetachedContextsIndex: 10, kTotalGlobalHandlesSizeIndex: 11, kUsedGlobalHandlesSizeIndex: 12,
    kExternalMemoryIndex: 13,
    kSpaceSizeIndex: 0, kSpaceUsedSizeIndex: 1, kSpaceAvailableSizeIndex: 2, kPhysicalSpaceSizeIndex: 3,
    kCodeAndMetadataSizeIndex: 0, kBytecodeAndMetadataSizeIndex: 1, kExternalScriptSourceSizeIndex: 2,
    kCPUProfilerMetaDataSizeIndex: 3,
    GCProfiler: class GCProfiler {},
    detailLevel: { DETAILED: 0, BRIEF: 1 },
    getCppHeapStatistics: () => ({}),
  };
}

