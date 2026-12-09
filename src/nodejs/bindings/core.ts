// Bindings for the runtime itself: types, util, errors, async_wrap,
// task_queue, timers, process_methods, credentials, os, and those that only
// report what this runtime is (config, trace_events, ...).

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import { NET_INTERFACES, formatMac } from '../../shared/netif.ts';
import { setPrimordialThen } from '../asynccontext.ts';
import { originalColumn } from '../edits.ts';
import { CJS_WRAPPER, EXIT, NODE_VERSION_STRING, type AnyObject, type Binding, type Runtime } from '../runtime.ts';
import { errorAdopter, setPrepareStackTraceCallback } from '../stack.ts';
import { dlopen } from './addons.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { SQLITE_VERSION, haveNative } from '../lib.ts';
import { errmessage, errname } from '../uv.ts';

// --- Proxy and Promise introspection (getProxyDetails, isProxy, getPromiseDetails) -----------

const NativeProxy = Proxy;
const NativePromise = Promise;
const nativeThen = Promise.prototype.then;
const nativeResolve = Promise.resolve;
const isProtoOf = Function.prototype.call.bind(Object.prototype.isPrototypeOf) as (proto: object, v: unknown) => boolean;
const sabGrowable = Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'growable')?.get;

type PromiseRecord = [0] | [1, unknown] | [2, unknown];
interface PromiseTracker {
  record: PromiseRecord;
  waiters: ((state: 1 | 2, val: unknown) => void)[] | null;
}

const proxyDetails = new WeakMap<object, [object | null, object | null]>();
let resolveDescriptor: PropertyDescriptor | null = null;
const promiseTrackers = new WeakMap<object, PromiseTracker>();
let introspectionInstalled = false;

const isTrackedProxy = (v: unknown): boolean =>
  v !== null && (typeof v === 'object' || typeof v === 'function') && proxyDetails.has(v);

const isNativePromise = (v: unknown): boolean =>
  v !== null && typeof v === 'object' && !proxyDetails.has(v) && (promiseTrackers.has(v) || isProtoOf(NativePromise.prototype, v));

function settleTracker(tracker: PromiseTracker, state: 1 | 2, val: unknown): void {
  if (tracker.record[0] !== 0) return;
  tracker.record = [state, val];
  const ws = tracker.waiters;
  if (ws) {
    tracker.waiters = null;
    for (let i = 0; i < ws.length; i++) ws[i](state, val);
  }
}

function settleFromValue(
  tracker: PromiseTracker,
  v: unknown,
  self: Promise<unknown> | undefined,
  enqueueMicrotask: (cb: () => void) => void,
): void {
  if (self !== undefined && v === self) {
    // Self-resolution rejects in the engine; onRejection records it if unhandled.
    return;
  }
  if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
    settleTracker(tracker, 1, v);
    return;
  }
  const vt = promiseTrackers.get(v);
  if (vt !== undefined) {
    if (vt.record[0] !== 0) {
      const st = vt.record[0];
      const val = vt.record[1];
      enqueueMicrotask(() => settleTracker(tracker, st, val));
    } else {
      (vt.waiters ??= []).push((st, val) => enqueueMicrotask(() => settleTracker(tracker, st, val)));
    }
  } else if (isNativePromise(v)) {
    // Untracked native promise (e.g. from an async function): resolve(v) already handles v,
    // so attaching nativeThen on v does not suppress unhandledRejection on p. A promise-like that only has
    // Promise.prototype on its chain (p-cancelable) is no promise: the engine calls its own then, the state stays unknown.
    try {
      nativeThen.call(
        v,
        (val: unknown) => settleTracker(tracker, 1, val),
        (err: unknown) => settleTracker(tracker, 2, err),
      );
    } catch {}
  } else if (!proxyDetails.has(v) && !('then' in v)) {
    settleTracker(tracker, 1, v);
  }
}

function recordPromiseRejection(promise: Promise<unknown>, reason: unknown): void {
  if (promise === null || typeof promise !== 'object') return;
  const tracker = promiseTrackers.get(promise);
  if (tracker) settleTracker(tracker, 2, reason);
  else promiseTrackers.set(promise, { record: [2, reason], waiters: null });
}

/**
 * Wraps globalThis.Proxy so util.types.isProxy() and getProxyDetails() work without V8's C++ hooks, and gives Node's
 * primordials a Promise and a `then` that track states for getPromiseDetails() (lib/'s webstreams ask whether their
 * promises are pending, util.inspect shows them). Called after the internal proxies (env, cli), before primordials;
 * untrackUserPromises() once they have their copies: the program keeps the engine's Promise, then and resolve
 * (`p.constructor === Promise`, and its promise reactions cost nothing more). Its promises read as pending, but for
 * rejections the host reports unhandled. NativePromise.prototype.constructor stays NativePromise: V8's
 * PromiseSpeciesProtector, and its async stack traces across `await`, stay intact.
 */
export function installIntrospection(enqueueMicrotask: (cb: () => void) => void): void {
  if (introspectionInstalled) return;
  introspectionInstalled = true;

  const nativeRevocable = NativeProxy.revocable;
  const revocable = function revocable<T extends object>(target: T, handler: ProxyHandler<T>) {
    const r = nativeRevocable.call(NativeProxy, target, handler);
    const entry: [object | null, object | null] = [target, handler];
    proxyDetails.set(r.proxy, entry);
    const revoke = () => {
      entry[0] = null;
      entry[1] = null;
      r.revoke();
    };
    Object.defineProperty(revoke, 'name', { value: '', configurable: true });
    return { proxy: r.proxy, revoke };
  };
  Object.defineProperty(revocable, 'name', { value: 'revocable', configurable: true });
  // Install directly on NativeProxy before --frozen-intrinsics freezes it (avoids Proxy invariant errors).
  Object.defineProperty(NativeProxy, 'revocable', {
    value: revocable,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  const TrackedProxy = new NativeProxy(NativeProxy, {
    construct(target, args) {
      const p = Reflect.construct(target, args) as object;
      proxyDetails.set(p, [args[0] as object, args[1] as object]);
      return p;
    },
  });
  Object.defineProperty(globalThis, 'Proxy', { value: TrackedProxy, writable: true, enumerable: false, configurable: true });

  const TrackedPromise: PromiseConstructor = new NativeProxy(NativePromise, {
    // Primordials copy the statics by descriptor (copyPropsRenamedBound): theirs is resolve below.
    // Once frozen (--frozen-intrinsics), the target's own: a proxy may not report another for a fixed property.
    getOwnPropertyDescriptor: (target, key) => {
      const own = Reflect.getOwnPropertyDescriptor(target, key);
      return key === 'resolve' && resolveDescriptor && own?.configurable ? resolveDescriptor : own;
    },
    get: (target, key, receiver) => (key === 'resolve' && resolveDescriptor ? resolveDescriptor.value : Reflect.get(target, key, receiver)),
    construct(target, args, newTarget): object {
      const executor = args[0];
      const ctor = (newTarget === TrackedPromise ? target : newTarget) as new (...a: unknown[]) => object;
      if (typeof executor !== 'function') return Reflect.construct(target, args, ctor) as object;
      const tracker: PromiseTracker = { record: [0], waiters: null };
      let settled = false;
      let self: Promise<unknown> | undefined;
      const p = Reflect.construct(
        target,
        [
          (resolve: (v: unknown) => void, reject: (r: unknown) => void) => {
            const wrapResolve = (v: unknown) => {
              if (!settled) {
                settled = true;
                settleFromValue(tracker, v, self, enqueueMicrotask);
              }
              return resolve(v);
            };
            const wrapReject = (r: unknown) => {
              if (!settled) {
                settled = true;
                settleTracker(tracker, 2, r);
              }
              return reject(r);
            };
            try {
              (executor as (res: (v: unknown) => void, rej: (r: unknown) => void) => void)(wrapResolve, wrapReject);
            } catch (err) {
              if (!settled) {
                settled = true;
                settleTracker(tracker, 2, err);
              }
              throw err;
            }
          },
        ],
        ctor,
      ) as Promise<unknown>;
      self = p;
      promiseTrackers.set(p, tracker);
      return p;
    },
  });

  // Preserve Promise.resolve(p) === p while NativePromise.prototype.constructor remains NativePromise.
  const trackedResolve = function resolve(this: unknown, value: unknown) {
    if (
      (this === TrackedPromise || this === NativePromise) &&
      isNativePromise(value) &&
      (value as { constructor?: unknown }).constructor === NativePromise
    ) {
      return value;
    }
    return nativeResolve.call(this === NativePromise ? TrackedPromise : this, value);
  };
  Object.defineProperty(trackedResolve, 'name', { value: 'resolve', configurable: true });
  resolveDescriptor = { value: trackedResolve, writable: true, enumerable: false, configurable: true };

  // Track chained promises created via .then()/.catch()/.finally() underneath asynccontext.ts.
  const callNativeThen = Function.prototype.call.bind(nativeThen) as (p: unknown, a?: unknown, b?: unknown) => Promise<unknown>;
  const trackedThen = {
    then(this: Promise<unknown>, onFulfilled?: unknown, onRejected?: unknown) {
      if (!isNativePromise(this)) return callNativeThen(this, onFulfilled, onRejected);
      const tracker: PromiseTracker = { record: [0], waiters: null };
      let out: Promise<unknown> | undefined;
      const ful =
        typeof onFulfilled === 'function'
          ? (v: unknown) => {
              try {
                const r = (onFulfilled as (x: unknown) => unknown)(v);
                settleFromValue(tracker, r, out, enqueueMicrotask);
                return r;
              } catch (err) {
                settleTracker(tracker, 2, err);
                throw err;
              }
            }
          : onFulfilled;
      const rej =
        typeof onRejected === 'function'
          ? (e: unknown) => {
              try {
                const r = (onRejected as (x: unknown) => unknown)(e);
                settleFromValue(tracker, r, out, enqueueMicrotask);
                return r;
              } catch (err) {
                settleTracker(tracker, 2, err);
                throw err;
              }
            }
          : onRejected;
      out = callNativeThen(this, ful, rej);
      if (out !== null && typeof out === 'object') promiseTrackers.set(out, tracker);
      if (typeof onFulfilled !== 'function' || typeof onRejected !== 'function') {
        const src = promiseTrackers.get(this);
        if (src !== undefined) {
          const pass = (st: 1 | 2, val: unknown) => {
            if ((st === 1 && typeof onFulfilled !== 'function') || (st === 2 && typeof onRejected !== 'function')) {
              enqueueMicrotask(() => settleTracker(tracker, st, val));
            }
          };
          if (src.record[0] !== 0) pass(src.record[0], src.record[1]);
          else (src.waiters ??= []).push(pass);
        }
      }
      return out;
    },
  }.then as typeof nativeThen;
  Object.defineProperty(trackedThen, 'toString', { value: () => 'function then() { [native code] }' });
  setPrimordialThen(trackedThen);

  Object.defineProperty(globalThis, 'Promise', { value: TrackedPromise, writable: true, enumerable: false, configurable: true });
}

/** After primordials took their copies (installIntrospection): the program's Promise is the engine's again. */
export function untrackUserPromises(): void {
  Object.defineProperty(globalThis, 'Promise', { value: NativePromise, writable: true, enumerable: false, configurable: true });
}

// --- types: brand checks without V8's internals ----------------------------------------

const toTag = (v: unknown): string => {
  try {
    return Object.prototype.toString.call(v);
  } catch {
    return '';
  }
};
const brand = (method: (this: unknown) => unknown) => (v: unknown): boolean => {
  if (v === null || (typeof v !== 'object' && typeof v !== 'function') || isTrackedProxy(v)) return false;
  try {
    method.call(v);
    return true;
  } catch {
    return false;
  }
};
const getter = (proto: object, name: string): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(proto, name)!.get as (this: unknown) => unknown;
const fnToString = Function.prototype.toString;
function isAsyncFn(v: unknown): boolean {
  if (typeof v !== 'function' || isTrackedProxy(v)) return false;
  const s = fnToString.call(v);
  if (!s.startsWith('async')) return false;
  const ch = s[5];
  if (ch === '*') return true;
  const paren = ch === '(' ? s.slice(5) : ch && /\s/.test(ch) ? s.slice(6).trimStart() : '';
  if (!paren) return false;
  if (paren[0] === '(') {
    let depth = 1;
    let i = 1;
    for (; i < paren.length && depth > 0; i++) {
      const c = paren[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      else if (c === "'" || c === '"' || c === '`') {
        for (i++; i < paren.length && paren[i] !== c; i++) if (paren[i] === '\\') i++;
      }
    }
    return paren.slice(i).trimStart().startsWith('=>');
  }
  return true;
}
function isGenFn(v: unknown): boolean {
  if (typeof v !== 'function' || isTrackedProxy(v)) return false;
  return /^(?:async\s*)?(?:function\s*)?\*/.test(fnToString.call(v));
}

export function createTypesBinding(): Binding {
  const isArrayBuffer = brand(getter(ArrayBuffer.prototype, 'byteLength'));
  const isSharedArrayBuffer = brand(getter(SharedArrayBuffer.prototype, 'byteLength'));
  const isNumberObject = brand(Number.prototype.valueOf);
  const isStringObject = brand(String.prototype.valueOf);
  const isBooleanObject = brand(Boolean.prototype.valueOf);
  const isBigIntObject = brand(BigInt.prototype.valueOf);
  const isSymbolObject = brand(Symbol.prototype.valueOf);
  const errorIsError = (Error as unknown as { isError?: (v: unknown) => boolean }).isError;
  const isNativeError = (v: unknown): boolean => {
    if (isTrackedProxy(v)) return false;
    return errorIsError ? errorIsError(v) : toTag(v) === '[object Error]';
  };
  // util.inspect asks this before it reads an error's stack: where errors the engine throws need their
  // stack made V8's (stack.ts), that happens here.
  const adopt = errorAdopter();
  return {
    isExternal: () => false,
    isProxy: isTrackedProxy,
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
    isPromise: isNativePromise,
    isArgumentsObject: (v: unknown) => !isTrackedProxy(v) && toTag(v) === '[object Arguments]',
    isMapIterator: (v: unknown) => !isTrackedProxy(v) && toTag(v) === '[object Map Iterator]',
    isSetIterator: (v: unknown) => !isTrackedProxy(v) && toTag(v) === '[object Set Iterator]',
    isGeneratorObject: (v: unknown) => !isTrackedProxy(v) && (toTag(v) === '[object Generator]' || toTag(v) === '[object AsyncGenerator]'),
    isAsyncFunction: isAsyncFn,
    isGeneratorFunction: isGenFn,
    isModuleNamespaceObject: (v: unknown) => !isTrackedProxy(v) && toTag(v) === '[object Module]' && Object.getPrototypeOf(v) === null,
  };
}

// --- util ------------------------------------------------------------------------------------

/** handleTypes in internal/util.js. */
const HANDLE_TCP = 0;
const HANDLE_TTY = 1;
const HANDLE_UDP = 2;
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
    if (typeof domain === 'object' && domain.family === A.AF_UNIX) return HANDLE_PIPE;
    if (rt.sys.n(K.getsockopt, fd, A.SOL_SOCKET, A.SO_TYPE) === A.SOCK_DGRAM) return HANDLE_UDP;
    return HANDLE_TCP;
  }
  return HANDLE_UNKNOWN;
}

/** Parses a dotenv file (node_dotenv.cc: multiline quotes, \n expansion in double quotes, comments, export). */
export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  let i = 0;
  const n = content.length;
  while (i < n) {
    while (i < n && (content[i] === ' ' || content[i] === '\t' || content[i] === '\r' || content[i] === '\n')) i++;
    if (i >= n) break;
    let nl = content.indexOf('\n', i);
    if (nl < 0) nl = n;
    if (content[i] === '#') {
      i = nl + 1;
      continue;
    }
    const eq = content.indexOf('=', i);
    if (eq < 0 || eq >= nl) {
      i = nl + 1;
      continue;
    }
    let key = content.slice(i, eq).trim();
    if (/^export\s+/.test(key)) key = key.replace(/^export\s+/, '').trim();
    if (!key) {
      i = nl + 1;
      continue;
    }
    let pos = eq + 1;
    while (pos < nl && (content[pos] === ' ' || content[pos] === '\t')) pos++;
    const lineEnd = nl > pos && content[nl - 1] === '\r' ? nl - 1 : nl;
    if (pos >= lineEnd) {
      out[key] = '';
      i = nl + 1;
      continue;
    }
    const q = content[pos];
    if (q === '"' || q === "'" || q === '`') {
      const end = content.indexOf(q, pos + 1);
      if (end >= 0) {
        let v = content.slice(pos + 1, end).replace(/\r\n/g, '\n');
        if (q === '"') v = v.replace(/\\n/g, '\n');
        out[key] = v;
        const after = content.indexOf('\n', end + 1);
        i = after < 0 ? n : after + 1;
        continue;
      }
    }
    let raw = content.slice(pos, lineEnd);
    const hash = raw.indexOf('#');
    if (hash >= 0) raw = raw.slice(0, hash);
    out[key] = raw.trim();
    i = nl + 1;
  }
  return out;
}

/** util.getCallSites(): the frames above its caller (lib/util.js), from V8's structured stack trace (or stack.ts's). */
const callSiteScriptIds = new Map<string, string>();
function scriptIdFor(scriptName: string): string {
  let id = callSiteScriptIds.get(scriptName);
  if (id === undefined) {
    id = String(callSiteScriptIds.size + 1);
    callSiteScriptIds.set(scriptName, id);
  }
  return id;
}

function getCallSites(frames: number): object[] {
  const { prepareStackTrace, stackTraceLimit } = Error;
  const holder: { stack?: NodeJS.CallSite[] } = {};
  try {
    Error.prepareStackTrace = (_err, sites) => sites;
    Error.stackTraceLimit = frames + 1;
    Error.captureStackTrace(holder, getCallSites);
    return holder.stack!.slice(1).map((site) => {
      const scriptName = site.getScriptNameOrSourceURL() ?? '';
      const lineNumber = site.getLineNumber() ?? 0;
      const rawCol = site.getColumnNumber() ?? 0;
      const columnNumber = lineNumber > 0 && rawCol > 0 && scriptName ? originalColumn(scriptName, lineNumber, rawCol) : rawCol;
      return {
        functionName: site.getFunctionName() ?? '',
        // Compiled code is named by its `//# sourceURL=`.
        scriptName,
        scriptId: scriptIdFor(scriptName),
        lineNumber,
        columnNumber,
        column: columnNumber,
      };
    });
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

/** First caller frame outside Node/h5box internals: [line, column, file] for test_runner / bench_runner. */
function getCallerLocation(): [number, number, string] | undefined {
  const { prepareStackTrace, stackTraceLimit } = Error;
  const holder: { stack?: NodeJS.CallSite[] } = {};
  try {
    Error.prepareStackTrace = (_err, sites) => sites;
    Error.stackTraceLimit = 20;
    Error.captureStackTrace(holder, getCallerLocation);
    const sites = holder.stack;
    if (!Array.isArray(sites)) return undefined;
    for (const site of sites) {
      const file = site.getScriptNameOrSourceURL() || site.getFileName() || '';
      if (!file || file.startsWith('node:') || file.startsWith('h5box:')) continue;
      const line = site.getLineNumber() ?? 0;
      const rawCol = site.getColumnNumber() ?? 0;
      const col = (line > 0 && rawCol > 0 ? originalColumn(file, line, rawCol) : rawCol) ?? rawCol;
      return [line, col, file];
    }
    return undefined;
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

export function createUtilBinding(rt: Runtime): Binding {
  const privateSymbolSet = new Set<symbol>(Object.values(rt.privateSymbols));
  const shouldAbortOnUncaughtToggle = new Uint32Array([1]);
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
    getPromiseDetails(v: unknown) {
      if (!isNativePromise(v)) return undefined;
      const t = promiseTrackers.get(v as object);
      if (!t) return [0];
      return t.record[0] === 0 ? [0] : [t.record[0], t.record[1]];
    },
    getProxyDetails(v: unknown, fullProxy = true) {
      if (!isTrackedProxy(v)) return undefined;
      const entry = proxyDetails.get(v as object)!;
      return fullProxy ? [entry[0], entry[1]] : entry[0];
    },
    previewEntries: (_v: unknown, isIterator?: boolean) => (isIterator ? [[], false] : []),
    getExternalValue: () => 0n,
    getCallerLocation,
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
      const out: (string | symbol)[] = [];
      const attrMask = filter & 7;
      if (!(filter & 8)) {
        const onlyEnum = attrMask === 2;
        const names = onlyEnum ? Object.keys(obj) : Object.getOwnPropertyNames(obj);
        let nonIndex: string[];
        if (ArrayBuffer.isView(obj) && !(obj instanceof DataView)) {
          const len = (obj as Uint8Array).length;
          nonIndex = names.length <= len ? [] : names.slice(len);
        } else {
          nonIndex = [];
          for (let i = 0; i < names.length; i++) {
            const k = names[i];
            if (k.length === 0) {
              nonIndex.push(k);
              continue;
            }
            const c0 = k.charCodeAt(0);
            if (c0 < 48 || c0 > 57 || (c0 === 48 && k.length > 1)) {
              nonIndex.push(k);
              continue;
            }
            const n = Number(k);
            if (!Number.isInteger(n) || n >= 0xffffffff || String(n) !== k) nonIndex.push(k);
          }
        }
        if (attrMask === 0 || onlyEnum) {
          for (let i = 0; i < nonIndex.length; i++) out.push(nonIndex[i]);
        } else {
          for (let i = 0; i < nonIndex.length; i++) {
            const k = nonIndex[i];
            const d = Object.getOwnPropertyDescriptor(obj, k);
            if (!d) continue;
            if (attrMask & 1 && !d.writable) continue;
            if (attrMask & 2 && !d.enumerable) continue;
            if (attrMask & 4 && !d.configurable) continue;
            out.push(k);
          }
        }
      }
      if (!(filter & 16)) {
        const syms = Object.getOwnPropertySymbols(obj);
        for (let i = 0; i < syms.length; i++) {
          const s = syms[i];
          if (privateSymbolSet.has(s)) continue;
          if (attrMask) {
            const d = Object.getOwnPropertyDescriptor(obj, s);
            if (!d) continue;
            if (attrMask & 1 && !d.writable) continue;
            if (attrMask & 2 && !d.enumerable) continue;
            if (attrMask & 4 && !d.configurable) continue;
          }
          out.push(s);
        }
      }
      return out;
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
    getSharedArrayBufferGrowable:
      sabGrowable ??
      function (this: unknown, sab?: SharedArrayBuffer) {
        const b = sab ?? (this as SharedArrayBuffer | null | undefined);
        return (b as unknown as { growable?: boolean } | null | undefined)?.growable ?? false;
      },
    constructSharedArrayBuffer: (length: number, maxByteLength?: number) =>
      maxByteLength === undefined ? new SharedArrayBuffer(length) : new SharedArrayBuffer(length, { maxByteLength }),
    arrayBufferViewHasBuffer: () => true,
    WeakReference: class WeakReference {
      private readonly ref: WeakRef<object>;
      private strong: object | null = null;
      constructor(target: object) {
        this.ref = new WeakRef(target);
      }
      get(): object | undefined {
        return this.strong ?? this.ref.deref();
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
  [PROVIDER.TCPWRAP]: 'TCPSocketWrap',
  [PROVIDER.TCPSERVERWRAP]: 'TCPServerWrap',
  [PROVIDER.TTYWRAP]: 'TTYWrap',
  [PROVIDER.UDPWRAP]: 'UDPWrap',
  [PROVIDER.MESSAGEPORT]: 'MessagePort',
};

/** Indexes into async_hook_fields and async_id_fields (async_wrap.h). */
const ASYNC_WRAP_CONSTANTS = {
  kInit: 0, kBefore: 1, kAfter: 2, kDestroy: 3, kPromiseResolve: 4, kTotals: 5, kCheck: 6, kStackLength: 7,
  kUsesExecutionAsyncResource: 8,
  kExecutionAsyncId: 0, kTriggerAsyncId: 1, kAsyncIdCounter: 2, kDefaultTriggerAsyncId: 3,
};

export function createAsyncWrapBinding(rt: Runtime): Binding {
  const constants = ASYNC_WRAP_CONSTANTS;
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
  let stackCap = 32;
  const binding: Binding = {
    constants,
    Providers: PROVIDER,
    async_hook_fields: asyncHookFields,
    async_id_fields: asyncIdFields,
    async_ids_stack: new Float64Array(stackCap),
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
      if (offset * 2 >= stackCap) {
        stackCap *= 2;
        const grown = new Float64Array(stackCap);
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
    emitInit(type: string, resource: object): number {
      const asyncId = ++asyncIdFields[constants.kAsyncIdCounter];
      const def = asyncIdFields[constants.kDefaultTriggerAsyncId];
      const triggerAsyncId = def > 0 ? def : asyncIdFields[constants.kExecutionAsyncId];
      if (asyncHookFields[constants.kInit] > 0 && hooks) {
        hooks.init(asyncId, type, triggerAsyncId, resource, false);
      }
      return asyncId;
    },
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
  let hookFields: Uint32Array | null = null;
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
      // Promise jobs cannot be run synchronously from JavaScript: yield in runTimers() so the loop drains them. Only
      // processTimers() between two due timers calls this with no async id on the stack; inside a callback (a binding's
      // MakeCallback, process._tickCallback()) the yield would unwind that callback's caller.
      runMicrotasks() {
        hookFields ??= rt.binding('async_wrap').async_hook_fields as Uint32Array;
        if (hookFields[ASYNC_WRAP_CONSTANTS.kStackLength] === 0) rt.loop.onRunMicrotasks();
      },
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
          if (type === 'unhandled') recordPromiseRejection(promise, reason);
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
    timeoutInfo: loop.timeoutInfo,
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
  const cliTitle = rt.options['--title'];
  let title = typeof cliTitle === 'string' && cliTitle.length > 0 ? cliTitle : (argv[0] ?? 'node');
  if (typeof cliTitle === 'string' && cliTitle.length > 0) sys.call(K.prctl, 15 /* PR_SET_NAME */, title);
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
    rss: () => host.heap()?.total ?? 0,
    constrainedMemory: () => 0,
    availableMemory: () => {
      const info = sys.call(K.sysinfo) as { freeram?: number } | number;
      return typeof info === 'object' ? (info.freeram ?? 0) : 0;
    },
    _rawDebug(message: string) {
      sys.call(K.write, 2, utf8Encode(`${message}\n`));
    },
    reallyExit(code: number) {
      const exitCode = code | 0;
      if (rt.options['--trace-exit']) {
        const err = new Error(`Exited the environment with code ${exitCode}`);
        const stack = String(err.stack ?? '').replace(/^Error:/, `(node:${rt.ctx.pid}) WARNING:`);
        sys.call(K.write, 2, utf8Encode(`${stack}\n`));
      }
      rt.exit(exitCode);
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
      const cwd = sys.call(K.getcwd);
      const r = sys.n(K.chdir, dir);
      if (r < 0) throw rt.uvException(r, 'chdir', typeof cwd === 'string' ? cwd : undefined, dir);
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
    _getActiveHandles: () => rt.loop.handles(rt.symbols.owner_symbol),
    _getActiveRequests: () => rt.loop.requests(),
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

function readSystemTable(rt: Runtime, path: string): string[][] {
  const fd = rt.sys.n(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return [];
  const data = rt.sys.call(K.pread, fd, 1 << 20, 0);
  rt.sys.call(K.close, fd);
  if (!(data instanceof Uint8Array)) return [];
  const rows: string[][] = [];
  for (const line of utf8Decode(data).split('\n')) {
    if (!line || line.startsWith('#')) continue;
    rows.push(line.split(':'));
  }
  return rows;
}

function parseUintId(v: string): number {
  if (!/^(0|[1-9]\d*)$/.test(v)) return -1;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 && n < 0xffffffff ? n : -1;
}

function resolveCredentialId(rt: Runtime, file: string, id: number | string): number {
  if (typeof id === 'number') {
    const u = id >>> 0;
    return u === 0xffffffff ? -1 : u;
  }
  const numeric = parseUintId(id);
  if (numeric >= 0) return numeric;
  for (const f of readSystemTable(rt, file)) {
    if (f.length >= 3 && f[0] === id) {
      const n = Number(f[2]);
      if (Number.isInteger(n) && n >= 0 && n < 0xffffffff) return n;
    }
  }
  return -1;
}

export function createCredentialsBinding(rt: Runtime): Binding {
  const { sys } = rt;
  const ids = (): Ids => sys.call(K.getids) as unknown as Ids;
  const env = (name: string): string | undefined => {
    const live = rt.process.env as AnyObject | undefined;
    if (live) {
      const v = live[name];
      return v === undefined ? undefined : String(v);
    }
    for (const e of rt.ctx.env) if (e.startsWith(`${name}=`)) return e.slice(name.length + 1);
    return undefined;
  };
  const uidByName = (id: number | string): number => resolveCredentialId(rt, '/etc/passwd', id);
  const gidByName = (id: number | string): number => resolveCredentialId(rt, '/etc/group', id);
  const nameByUid = (uid: number): string | null => {
    const entry = passwdEntry(rt, uid);
    return entry ? entry[0] : null;
  };
  const posixErrno = (r: number, syscall: string): Error => {
    const uv = rt.uvException(r, syscall) as AnyObject;
    const code = String(uv.code ?? 'UNKNOWN');
    const raw = String(uv.message ?? '').replace(/^[^:]+:\s*/, '').replace(/,\s*[^,]+$/, '');
    const desc = raw ? raw[0].toUpperCase() + raw.slice(1) : 'Unknown error';
    const err = Object.assign(new Error(`${code}, ${desc}`), { errno: -r, code, syscall });
    Error.captureStackTrace?.(err, posixErrno);
    return err;
  };
  return {
    implementsPosixCredentials: true,
    safeGetenv: env,
    getTempDir: () => {
      let d = env('TMPDIR') || env('TMP') || env('TEMP') || '/tmp';
      while (d.length > 1 && d.endsWith('/')) d = d.slice(0, -1);
      return d;
    },
    getuid: () => ids().uid,
    geteuid: () => ids().euid,
    getgid: () => ids().gid,
    getegid: () => ids().egid,
    getgroups: () => {
      const list = [...(sys.call(K.getgroups) as number[])];
      const egid = ids().egid;
      if (!list.includes(egid)) list.push(egid);
      return list;
    },
    setuid: (id: number | string): number => {
      const uid = uidByName(id);
      if (uid < 0) return 1;
      const r = sys.n(K.setids, 'setuid', uid, -1, -1);
      if (r < 0) throw posixErrno(r, 'setuid');
      return 0;
    },
    setgid: (id: number | string): number => {
      const gid = gidByName(id);
      if (gid < 0) return 1;
      const r = sys.n(K.setids, 'setgid', gid, -1, -1);
      if (r < 0) throw posixErrno(r, 'setgid');
      return 0;
    },
    seteuid: (id: number | string): number => {
      const uid = uidByName(id);
      if (uid < 0) return 1;
      const r = sys.n(K.setids, 'setresuid', -1, uid, -1);
      if (r < 0) throw posixErrno(r, 'seteuid');
      return 0;
    },
    setegid: (id: number | string): number => {
      const gid = gidByName(id);
      if (gid < 0) return 1;
      const r = sys.n(K.setids, 'setresgid', -1, gid, -1);
      if (r < 0) throw posixErrno(r, 'setegid');
      return 0;
    },
    setgroups: (groups: (number | string)[]): number => {
      const resolved: number[] = [];
      for (let i = 0; i < groups.length; i++) {
        const gid = gidByName(groups[i]);
        if (gid < 0) return i + 1;
        resolved.push(gid);
      }
      const r = sys.n(K.setgroups, resolved);
      if (r < 0) throw posixErrno(r, 'setgroups');
      return 0;
    },
    initgroups: (user: number | string, extraGroup: number | string): number => {
      const userName = typeof user === 'number' ? nameByUid(user >>> 0) : user;
      if (userName === null) return 1;
      const extraGid = gidByName(extraGroup);
      if (extraGid < 0) return 2;
      const gids = new Set<number>([extraGid]);
      for (const f of readSystemTable(rt, '/etc/group')) {
        if (f.length >= 4 && f[3].split(',').includes(userName)) {
          const n = Number(f[2]);
          if (Number.isInteger(n) && n >= 0 && n < 0xffffffff) gids.add(n);
        }
      }
      const r = sys.n(K.setgroups, [...gids]);
      if (r < 0) throw posixErrno(r, 'initgroups');
      return 0;
    },
  };
}

// --- os ------------------------------------------------------------------------------------------

/** A line of /etc/passwd for `uid`: [name, passwd, uid, gid, gecos, home, shell]. */
export function passwdEntry(rt: Runtime, uid: number): string[] | null {
  for (const f of readSystemTable(rt, '/etc/passwd')) {
    if (f.length >= 7 && Number(f[2]) === uid) return f;
  }
  return null;
}

export function createOsBinding(rt: Runtime): Binding {
  const { sys } = rt;
  const uname = (): AnyObject => sys.call(K.uname) as AnyObject;
  const sysinfo = (): AnyObject => sys.call(K.sysinfo) as AnyObject;
  const env = (name: string): string | undefined => (rt.process.env as AnyObject | undefined)?.[name];
  const fillCtxError = (ctx: AnyObject | undefined, errno: number, syscall: string): void => {
    if (!ctx) return;
    ctx.errno = errno;
    ctx.code = errname(errno);
    ctx.message = errmessage(errno);
    ctx.syscall = syscall;
  };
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
    getInterfaceAddresses: () => {
      const out: (string | number | boolean)[] = [];
      for (const iface of NET_INTERFACES) {
        const mac = formatMac(iface.mac);
        for (const a of iface.addrs) {
          const v6 = a.family === A.AF_INET6;
          out.push(iface.name, a.address, a.netmask, v6 ? 'IPv6' : 'IPv4', mac, iface.internal, v6 ? 0 : -1);
        }
      }
      return out;
    },
    getLoadAvg: (out: Float64Array) => out.fill(0),
    getAvailableParallelism: () => rt.ctx.cpuCount,
    getUserInfo(options: unknown, ctx: AnyObject) {
      const encoding = options !== null && typeof options === 'object' ? (options as AnyObject).encoding : undefined;
      const ids = sys.call(K.getids) as unknown as Ids;
      const pw = passwdEntry(rt, ids.uid);
      if (!pw) {
        fillCtxError(ctx, -2, 'uv_os_get_passwd');
        return undefined;
      }
      if (encoding === 'buffer') {
        const { Buffer } = rt.require('buffer');
        return {
          uid: ids.uid,
          gid: ids.gid,
          username: Buffer.from(pw[0]),
          homedir: Buffer.from(pw[5]),
          shell: pw[6] ? Buffer.from(pw[6]) : null,
        };
      }
      return { uid: ids.uid, gid: ids.gid, username: pw[0], homedir: pw[5], shell: pw[6] || null };
    },
    getPriority: (pid: number, ctx?: AnyObject) => {
      const r = sys.n(K.priority, 'get', 0, pid, 0);
      if (r < 0) {
        fillCtxError(ctx, r, 'uv_os_getpriority');
        return undefined;
      }
      return 20 - r;
    },
    setPriority: (pid: number, prio: number, ctx?: AnyObject) => {
      const r = sys.n(K.priority, 'set', 0, pid, prio);
      if (r < 0) {
        fillCtxError(ctx, r, 'uv_os_setpriority');
        return r;
      }
      return 0;
    },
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
    node_use_amaro: true,
    node_use_openssl: false,
    node_use_quic: false,
    node_use_dtls: false,
    node_use_node_code_cache: false,
    node_use_node_snapshot: false,
    v8_enable_i18n_support: 0,
    v8_enable_inspector: 0,
  },
});

declare const AMARO_VERSION: string;
const AMARO_VERSION_STRING = typeof AMARO_VERSION === 'string' ? AMARO_VERSION : '1.1.11';

export function createVersions(): Record<string, string> {
  return {
    node: NODE_VERSION_STRING,
    h5box: '0.1.0',
    acorn: '8.15.0',
    amaro: AMARO_VERSION_STRING,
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
  // Align milestone nanoseconds with process.hrtime() epoch (rt.ctx.bootTime) so eventLoopUtilization() matches.
  const perfNowNs = (): number => (host.timeOrigin + host.now() - rt.ctx.bootTime) * 1e6;
  const milestones = new Float64Array(8).fill(-1);
  const originNs = perfNowNs();
  milestones[0] = (host.timeOrigin + host.now()) * 1e3;
  milestones[1] = originNs;
  milestones[3] = originNs;
  milestones[4] = originNs + 1000;
  milestones[2] = originNs + 2000;
  const uvMetricsBuffer = new Float64Array(3);
  const uvMetricsBigIntBuffer = new BigUint64Array(3);
  rt.loop.onLoopStart = () => {
    const floor = milestones[7] >= 0 ? milestones[7] : milestones[2];
    milestones[5] = Math.max(perfNowNs(), floor);
  };
  rt.loop.onLoopExit = () => {
    const floor = milestones[5] >= 0 ? milestones[5] : originNs;
    milestones[6] = Math.max(perfNowNs(), floor + 1000);
  };
  const binding: Binding = {
    constants,
    milestones,
    observerCounts: new Uint32Array(6),
    uvMetricsBuffer,
    uvMetricsBigIntBuffer,
    now: () => (perfNowNs() - originNs) / 1e6,
    markBootstrapComplete() {
      milestones[7] = Math.max(perfNowNs(), milestones[2] + 1000);
    },
    loopIdleTime: () => rt.loop.idleTimeMs,
    /** lib/'s callback for performance entries the bindings make (http2's): bindings call `entryCallback`. */
    setupObservers(callback: unknown) {
      binding.entryCallback = callback;
    },
    installGarbageCollectionTracking() {},
    removeGarbageCollectionTracking() {},
    updateGarbageCollectionTracking() {},
    notify() {},
    uvMetricsInfo() {
      uvMetricsBuffer[0] = rt.loop.loopCount;
      uvMetricsBuffer[1] = rt.loop.events;
      uvMetricsBuffer[2] = rt.loop.eventsWaiting;
      uvMetricsBigIntBuffer[0] = BigInt(rt.loop.loopCount);
      uvMetricsBigIntBuffer[1] = BigInt(rt.loop.events);
      uvMetricsBigIntBuffer[2] = BigInt(rt.loop.eventsWaiting);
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
  let versionTag = 1;
  return {
    cachedDataVersionTag: () => versionTag,
    setFlagsFromString(flags: string) {
      if (!flags) return;
      for (let i = 0; i < flags.length; i++) versionTag = ((versionTag * 31) ^ flags.charCodeAt(i)) >>> 0;
      if (versionTag === 0) versionTag = 1;
    },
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

