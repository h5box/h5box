// Stack traces as V8 has them, in engines that are not V8.
//
// Node's lib/ and much of npm take V8's stack trace API for granted: an
// error's `stack` is "Name: message" and then one "    at fn (file:line:col)"
// line a frame, formatted when it is first read through
// Error.prepareStackTrace(error, callSites) (Node installs its own, which
// adds the [ERR_*] code); Error.captureStackTrace(object, fn) gives any
// object such a stack, without the frames above fn's call; and
// Error.stackTraceLimit (10) bounds the frames. Code also finds its caller
// by the files in the stack (agent-base looks for "node:https:" to tell an
// HTTPS request, depd, callsites and test runners look for files).
//
// SpiderMonkey's `stack` is "fn@file:line:col" lines, read through a getter
// on Error.prototype; JavaScriptCore's is the same text in an own property
// that each error gets when it is made. Neither calls prepareStackTrace.
// Where the engine is not V8 (told by behaviour, once), the runtime parses
// the engine's text into CallSites and formats them as V8 would, at first
// read: SpiderMonkey through its prototype getter, JavaScriptCore through
// the error constructors, which become functions that make the engine's
// error and give it an accessor for `stack` (errors the engine itself
// throws get one where the runtime sees them first: the uncaught-exception
// path and util.inspect). Error.captureStackTrace and stackTraceLimit
// follow V8's semantics; fn is found by name, the only thing these engines
// keep of a frame besides its location.
//
// JavaScriptCore has two more differences. Code compiled from a string
// (eval, Function) has no script name in its frames, whatever its
// `//# sourceURL` says; only code loaded from a URL does. And it drops the
// frame of a strict-mode function that ends in a call (a proper tail call),
// as V8 never does: https.request ends so, and agent-base finds no
// "node:https:". So the public builtins that a program loads (https, http,
// net, ...: those loaded after Node's bootstrap) are loaded with
// importScripts() from a blob: URL that the runtime maps back to
// "node:<id>", after their tail calls are put in try/finally blocks
// (tools/nodejs/build.mjs lists them). Everything else is compiled from
// strings as before, its frames without a file: a load from a URL costs a
// round trip through the page's main thread (about 0.6-1.5 ms, and as long
// as the page is busy), which every startup and every require of a
// program's module would pay. Code in programs keeps its tail calls.
//
// V8 (Chromium, a Node.js host) needs none of this: nothing is installed.

import { anyMoved, originalColumn } from './edits.ts';
import type { ScriptContext } from '../runtime/script.ts';
import type { Host } from './host.ts';

/** One frame of an engine's stack text. */
export interface Frame {
  /** The function's name, '' when it has none. */
  name: string;
  file: string | null;
  line: number | null;
  column: number | null;
  /** A function of the engine itself (Array.prototype.map, ...). */
  native: boolean;
  /** Code from eval or Function without a sourceURL (SpiderMonkey tells). */
  eval: boolean;
  /** Resumed by an await (SpiderMonkey marks the frames it keeps across one). */
  async: boolean;
}

const LOCATION = /^(.*):(\d+):(\d+)$/;
/** Names JavaScriptCore gives code outside any function. */
const NOT_FUNCTIONS = new Set(['global code', 'eval code', 'module code']);
/** The engine's functions that only call another (Function.prototype.call, Reflect.construct, ...): V8 shows no frame for them. */
const PASS_THROUGH = new Set(['call', 'apply', 'construct']);

/**
 * Parses SpiderMonkey's or JavaScriptCore's `stack` text: "name@location"
 * lines, the location being "file:line:col", "[native code]" or nothing.
 */
export function parseFrames(text: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of text.split('\n')) {
    // A file may have "@" in it (node_modules/@scope/...), a name hardly ever.
    const at = line.indexOf('@');
    if (at < 0) continue;
    let name = line.slice(0, at);
    const location = line.slice(at + 1);
    const async = name.startsWith('async*');
    if (async) name = name.slice(6);
    // SpiderMonkey ends a name it made up for an anonymous function with "<" ("outer/<").
    if (NOT_FUNCTIONS.has(name) || name.endsWith('<')) name = '';
    const frame: Frame = { name, file: null, line: null, column: null, native: false, eval: false, async };
    if (location === '[native code]') {
      if (PASS_THROUGH.has(name)) continue;
      frame.native = true;
    } else if (location) {
      const m = LOCATION.exec(location);
      const file = m ? m[1] : location;
      // SpiderMonkey's "<script> line 3 > eval": code from eval or Function, without a sourceURL.
      if (/ line \d+ > (?:eval|Function)/.test(file)) frame.eval = true;
      else frame.file = file;
      if (m) {
        frame.line = Number(m[2]);
        // The program's own column where the runtime rewrote the line (edits.ts).
        frame.column = originalColumn(frame.file, frame.line, Number(m[3]));
      }
    }
    frames.push(frame);
  }
  return frames;
}

/** A frame as V8's stack trace API has it (the methods code calls on CallSites). */
export class CallSite {
  readonly #frame: Frame;
  constructor(frame: Frame) {
    this.#frame = frame;
  }
  getThis(): undefined {
    return undefined;
  }
  getTypeName(): null {
    return null;
  }
  getFunction(): undefined {
    return undefined;
  }
  getFunctionName(): string | null {
    return this.#frame.name || null;
  }
  getMethodName(): null {
    return null;
  }
  getFileName(): string | null | undefined {
    return this.#frame.file ?? (this.#frame.eval ? undefined : null);
  }
  getLineNumber(): number | null {
    return this.#frame.line;
  }
  getColumnNumber(): number | null {
    return this.#frame.column;
  }
  getEnclosingLineNumber(): null {
    return null;
  }
  getEnclosingColumnNumber(): null {
    return null;
  }
  getPosition(): number {
    return 0;
  }
  getEvalOrigin(): undefined {
    return undefined;
  }
  getScriptNameOrSourceURL(): string | null | undefined {
    return this.getFileName();
  }
  getScriptHash(): string {
    return '';
  }
  getPromiseIndex(): null {
    return null;
  }
  isToplevel(): boolean {
    return true;
  }
  isEval(): boolean {
    return this.#frame.eval;
  }
  isNative(): boolean {
    return false;
  }
  isConstructor(): boolean {
    return false;
  }
  isAsync(): boolean {
    return this.#frame.async;
  }
  isPromiseAll(): boolean {
    return false;
  }
  /** As V8 prints a frame after "    at ". */
  toString(): string {
    const f = this.#frame;
    let location = '<anonymous>';
    if (f.file) location = f.line === null ? f.file : `${f.file}:${f.line}:${f.column}`;
    return `${f.async ? 'async ' : ''}${f.name ? `${f.name} (${location})` : location}`;
  }
}
// Named for programs that look (the build renames classes).
Object.defineProperty(CallSite, 'name', { value: 'CallSite' });

/** The first line of a stack: Error.prototype.toString's result, as V8 makes it. */
export function errorHeader(error: unknown): string {
  try {
    const e = error as { name?: unknown; message?: unknown };
    const name = e.name === undefined ? 'Error' : String(e.name);
    const message = e.message === undefined ? '' : String(e.message);
    return !name ? message : !message ? name : `${name}: ${message}`;
  } catch {
    return '<error>';
  }
}

/** V8's own format, when Error.prepareStackTrace is not a function. */
export function defaultStack(error: unknown, sites: CallSite[]): string {
  return `${errorHeader(error)}${sites.map((s) => `\n    at ${s}`).join('')}`;
}

/** Whether a stack frame is that of `fn`: by its name, all the engines keep. */
export function isFrameOf(frame: Frame, fn: Function): boolean {
  for (const name of [(fn as { displayName?: unknown }).displayName, fn.name]) {
    if (typeof name !== 'string' || !name) continue;
    // V8 names getters "get x", bound functions "bound f"; the frames have "x" (JavaScriptCore) and "f".
    if (frame.name === name || frame.name === name.replace(/^(?:get|set|bound) /, '')) return true;
  }
  return false;
}

/** Tail calls the build lists for a builtin: an insertion (T, F, A or Z) at each base-36 offset, in order. */
const TAIL_EDIT = /([TFAZ])([0-9a-z]+)/g;
const TAIL_TEXT: Record<string, string> = { T: 'try{', F: '}finally{}', A: '{try{return ', Z: '}finally{}}' };

/**
 * `source` with its tail calls in try/finally blocks (tools/nodejs/build.mjs
 * finds them): `return f()` becomes `try{return f()}finally{}` and an arrow
 * function's `=> f()` becomes `=>{try{return f()}finally{}}`.
 */
export function withoutTailCalls(source: string, edits: string): string {
  let out = '';
  let at = 0;
  for (const [, kind, offset] of edits.matchAll(TAIL_EDIT)) {
    const to = parseInt(offset, 36);
    out += source.slice(at, to) + TAIL_TEXT[kind];
    at = to;
  }
  return out + source.slice(at);
}

// --- the layer itself ---------------------------------------------------------------------

type PrepareCallback = (global: typeof globalThis, error: object, sites: CallSite[]) => unknown;

const ERROR_TYPES = ['Error', 'EvalError', 'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError', 'SuppressedError'];
/** Where a builtin that a blob: URL loads starts (the line before it hands the compiled wrapper over). */
const LOADED_LINE = 1;
const COMPILED_HOOK = '__h5box_compiled';

interface Layer {
  /** Code compiled from strings has its sourceURL in its frames (SpiderMonkey; not JavaScriptCore). */
  readonly named: boolean;
  /** The builtins loaded from blob: URLs (JavaScriptCore): their ids, by URL. */
  readonly scripts: Map<string, string> | null;
  readonly importScript: ((source: string) => string) | null;
  /** Strict-mode tail calls drop the caller's frame. */
  readonly tailCalls: boolean;
  /** The program runs: Node's bootstrap is over. */
  program: boolean;
  /** Node's prepareStackTraceCallback (lib/internal/errors.js), once the realm has set it. */
  callback: PrepareCallback | null;
  /** Gives an error the engine made (JavaScriptCore) a V8 stack; null where the engine's getter does. */
  adopt: ((error: unknown) => void) | null;
}

let layer: Layer | null = null;
let compiled: unknown;

/** Whether the engine has V8's stack trace API (Error.prepareStackTrace is called with CallSites). */
function isV8(): boolean {
  const E = Error as unknown as { prepareStackTrace?: unknown };
  const saved = Object.getOwnPropertyDescriptor(E, 'prepareStackTrace');
  try {
    E.prepareStackTrace = (_e: unknown, sites: unknown) => sites;
    return Array.isArray(new Error().stack);
  } finally {
    if (saved) Object.defineProperty(E, 'prepareStackTrace', saved);
    else delete E.prepareStackTrace;
  }
}

/**
 * Makes stack traces work as in V8 where they do not (see the top of this
 * file); in V8, does nothing. Called once in each worker of the runtime,
 * before Node's primordials take their copies of Error and its methods.
 */
export function installStackTraces(host: Host): void {
  if (layer || isV8()) return;
  const named = String(new Function('return new Error().stack\n//# sourceURL=h5box:probe')()).includes('h5box:probe');
  const tailCalls = !String(
    new Function("'use strict'; function inner() { return new Error().stack; } function outer() { return inner(); } return outer();")(),
  ).includes('outer');
  const byUrl = !named && host.importScript !== null;
  layer = { named, scripts: byUrl ? new Map() : null, importScript: host.importScript, tailCalls, program: false, callback: null, adopt: null };
  if (byUrl) {
    Object.defineProperty(globalThis, COMPILED_HOOK, {
      value: (value: unknown) => {
        compiled = value;
      },
    });
  }
  install(layer);
}

/** Whether stack frames of code compiled from a string name its file (its sourceURL): all but JavaScriptCore's. */
export function framesHaveFiles(): boolean {
  return layer?.named ?? true;
}

/** Node's bootstrap is over: builtins loaded from now on are the program's (see builtinWrapper). */
export function startProgram(): void {
  if (layer) layer.program = true;
}

/**
 * A builtin's wrapper (`source` sets module.exports). Where the engine drops
 * the frames of tail calls, a public builtin's are taken out of tail
 * position (`tailEdits`, from the build); where frames of code compiled from
 * a string have no file (JavaScriptCore), one the program loads comes from a
 * blob: URL, or by `compile` if that fails (a policy against blob:
 * scripts). Otherwise `compile` (the host's: ScriptContext.compile).
 */
export function builtinWrapper(id: string, source: string, tailEdits: string | undefined, compile: ScriptContext['compile']): (module: object) => void {
  const l = layer;
  if (l?.tailCalls && tailEdits) source = withoutTailCalls(source, tailEdits);
  if (l?.scripts && l.importScript && l.program && !id.startsWith('internal/')) {
    try {
      // As Function would wrap it: the same line numbers.
      l.scripts.set(l.importScript(`${COMPILED_HOOK}(\n(function anonymous(module\n) {\n${source}\n})\n)`), `node:${id}`);
      if (typeof compiled === 'function') return compiled as (module: object) => void;
    } catch {
      // Compiled from the string below.
    } finally {
      compiled = undefined;
    }
  }
  return compile('module', source) as (module: object) => void;
}

/** What programColumnsInV8 asks of V8's call sites. */
interface V8CallSite {
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  getFileName(): string | null | undefined;
  getScriptNameOrSourceURL?(): string | null | undefined;
}

const NativeProxy = Proxy;
let v8Callback: PrepareCallback | null = null;

/**
 * In V8, which formats a stack through Error.prepareStackTrace (lib/'s, which Node's bootstrap sets; elsewhere the
 * layer parses frames itself): the call sites in files the runtime rewrote give the program's own columns
 * (edits.ts) before lib/'s function sees them. Node's prepareStackTraceCallback (overrideStackTrace) runs here too;
 * a program's own Error.prepareStackTrace replaces it and gets the engine's.
 */
export function programColumnsInV8(): void {
  const lib = Error.prepareStackTrace;
  if (layer || typeof lib !== 'function') return;
  const site = (s: V8CallSite): V8CallSite => {
    const line = s.getLineNumber();
    const column = s.getColumnNumber();
    const rawFile = s.getFileName();
    const sourceUrl = s.getScriptNameOrSourceURL?.();
    const file = rawFile || sourceUrl || null;
    const needFile = !rawFile && !!sourceUrl;
    const original = anyMoved() ? originalColumn(file, line, column) : column;
    const needCol = original !== column;
    if (!needFile && !needCol) return s;
    const text = needCol ? String(s).replace(new RegExp(`:${line}:${column}(\\)?)$`), `:${line}:${original}$1`) : null;
    return new NativeProxy(s, {
      get(target, key) {
        if (key === 'getFileName' && needFile) return () => sourceUrl;
        if (key === 'getColumnNumber' && needCol) return () => original;
        if (key === 'toString' && text !== null) return () => text;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  let activeError: unknown = null;
  const prepare = {
    [lib.name](this: unknown, error: unknown, sites: V8CallSite[]) {
      if (error === activeError) return Reflect.apply(lib, this, [error, sites]);
      const mapped = Array.isArray(sites) ? sites.map(site) : sites;
      if (v8Callback) {
        const prev = activeError;
        activeError = error;
        try {
          return v8Callback(globalThis, error as object, mapped as unknown as CallSite[]);
        } finally {
          activeError = prev;
        }
      }
      return Reflect.apply(lib, this, [error, mapped]);
    },
  }[lib.name];
  Object.defineProperty(Error, 'prepareStackTrace', { value: prepare, writable: true, enumerable: false, configurable: true });
}

/** The errors binding's setPrepareStackTraceCallback: V8 runs it through programColumnsInV8; elsewhere this layer does. */
export function setPrepareStackTraceCallback(callback: PrepareCallback): void {
  if (layer) layer.callback = callback;
  else v8Callback = callback;
}

/** Gives an error the engine threw a V8 stack (JavaScriptCore), where the runtime meets it first. */
export function adoptError(error: unknown): void {
  layer?.adopt?.(error);
}

/** The adopter for the types binding's isNativeError (util.inspect asks it first), where one is needed. */
export function errorAdopter(): ((error: unknown) => void) | null {
  return layer?.adopt ?? null;
}

function install(l: Layer): void {
  const NativeError = Error;
  const protoStack = Object.getOwnPropertyDescriptor(NativeError.prototype, 'stack');
  const nativeGet = protoStack?.get;
  /** The Error programs see: the engine's, or (JavaScriptCore) its replacement. */
  let ErrorCtor: AnyObject = NativeError as unknown as AnyObject;
  const formatting = new WeakSet<object>();

  const limit = (): number => {
    const v = ErrorCtor.stackTraceLimit;
    return typeof v === 'number' && v > 0 ? Math.floor(v) : 0;
  };
  const resolve = (frame: Frame): Frame => {
    const file = frame.file === null ? undefined : l.scripts?.get(frame.file);
    return file === undefined ? frame : { ...frame, file, line: frame.line === null ? null : frame.line - LOADED_LINE };
  };
  /** The engine's text as error.stack would be in V8: Error.prepareStackTrace's result, through Node's callback. */
  const format = (error: object, frames: Frame[]): unknown => {
    const sites = frames.map((f) => new CallSite(resolve(f)));
    if (formatting.has(error)) return defaultStack(error, sites);
    formatting.add(error);
    try {
      if (l.callback) return l.callback(globalThis, error, sites);
      const prepare = ErrorCtor.prepareStackTrace;
      return typeof prepare === 'function' ? prepare.call(ErrorCtor, error, sites) : defaultStack(error, sites);
    } finally {
      formatting.delete(error);
    }
  };
  /** A `stack` accessor that formats `frames` when first read, as V8's does. */
  const defineStack = (target: object, frames: () => Frame[]): void => {
    let value: unknown;
    let done = false;
    Object.defineProperty(target, 'stack', {
      configurable: true,
      enumerable: false,
      get() {
        if (!done) {
          value = format(target, frames());
          done = true;
        }
        return value;
      },
      set(v: unknown) {
        value = v;
        done = true;
      },
    });
  };
  /** The engine's own text for an error it made: its getter's (SpiderMonkey) or own property's. */
  const rawStack = (error: object): string => {
    const text = nativeGet ? nativeGet.call(error) : (error as { stack?: unknown }).stack;
    return typeof text === 'string' ? text : '';
  };

  if (nativeGet) {
    // SpiderMonkey: every error reads `stack` through Error.prototype.
    const cache = new WeakMap<object, unknown>();
    Object.defineProperty(NativeError.prototype, 'stack', {
      ...protoStack,
      get(this: object) {
        if (cache.has(this)) return cache.get(this);
        const text = nativeGet.call(this);
        // Objects that only inherit from Error.prototype keep the engine's answer.
        if (typeof text !== 'string' || !isError(this)) return text;
        const value = format(this, parseFrames(text));
        cache.set(this, value);
        return value;
      },
    });
  } else {
    // JavaScriptCore: each error gets its own `stack` when it is made.
    const constructors = new Map<string, AnyObject>();
    let probed: string | null = null;
    for (const name of ERROR_TYPES) {
      const Native = (globalThis as AnyObject)[name];
      if (typeof Native !== 'function') continue;
      /** How many frames on top are this function's own (the engine leaves them out for some types, not others). */
      let own = 0;
      const Wrapped = {
        [name]: function (this: unknown, ...args: unknown[]) {
          // The engine captures as many frames as its own limit says.
          const want = limit() + own;
          if (NativeError.stackTraceLimit !== want) NativeError.stackTraceLimit = want;
          const error = Reflect.construct(Native, args, new.target ?? Wrapped) as object;
          const text = rawStack(error);
          if (probed === null) defineStack(error, () => parseFrames(text).slice(own));
          else probed = text;
          return error;
        },
      }[name] as AnyObject;
      for (const key of Reflect.ownKeys(Native)) {
        if (key !== 'prototype' && key !== 'captureStackTrace') Object.defineProperty(Wrapped, key, Object.getOwnPropertyDescriptor(Native, key)!);
      }
      Object.defineProperty(Wrapped, 'prototype', { value: Native.prototype, writable: false, enumerable: false, configurable: false });
      Object.defineProperty(Native.prototype, 'constructor', { value: Wrapped, writable: true, enumerable: false, configurable: true });
      Object.defineProperty(Wrapped, 'toString', { value: () => `function ${name}() { [native code] }`, writable: true, configurable: true });
      if (name !== 'Error') Object.setPrototypeOf(Wrapped, constructors.get('Error')!);
      Object.defineProperty(globalThis, name, { value: Wrapped, writable: true, enumerable: false, configurable: true });
      constructors.set(name, Wrapped);
      // Measured once: frames above a caller's, made from a string so that its name is known.
      probed = '';
      NativeError.stackTraceLimit = 10;
      new Function('E', 'return function h5boxCaller() { return new E([]); }')(Wrapped)();
      own = Math.max(0, parseFrames(probed).findIndex((f) => f.name === 'h5boxCaller'));
      probed = null;
    }
    ErrorCtor = constructors.get('Error')!;
    const adopted = new WeakSet<object>();
    l.adopt = (error) => {
      if (error === null || typeof error !== 'object' || adopted.has(error) || !isError(error)) return;
      adopted.add(error);
      const text = Object.getOwnPropertyDescriptor(error, 'stack')?.value;
      // Only the engine's own text ("fn@..." lines): not a stack a program set, nor one already formatted.
      if (typeof text !== 'string' || !text || text.split('\n').some((line) => !line.includes('@') || line.startsWith(' '))) return;
      defineStack(error, () => parseFrames(text));
    };
  }

  // V8's default. Assigned, not defined: SpiderMonkey ignored a stackTraceLimit defined as an accessor.
  ErrorCtor.stackTraceLimit = 10;
  NativeError.stackTraceLimit = 10;
  Object.defineProperty(ErrorCtor, 'captureStackTrace', {
    writable: true,
    enumerable: false,
    configurable: true,
    value: {
      captureStackTrace(target: object, fn?: unknown) {
        if (target === null || (typeof target !== 'object' && typeof target !== 'function')) throw new TypeError('Invalid argument');
        const n = limit();
        // Enough frames for those above fn, and this function's own.
        const saved = NativeError.stackTraceLimit;
        NativeError.stackTraceLimit = n + (typeof fn === 'function' ? 64 : 1);
        let frames: Frame[];
        try {
          frames = parseFrames(rawStack(new NativeError()));
        } finally {
          NativeError.stackTraceLimit = saved;
        }
        frames = frames.slice(frames.findIndex((f) => f.name === 'captureStackTrace') + 1);
        if (typeof fn === 'function') {
          const i = frames.findIndex((f) => isFrameOf(f, fn));
          frames = i < 0 ? [] : frames.slice(i + 1);
        }
        frames = frames.slice(0, n);
        defineStack(target, () => frames);
      },
    }.captureStackTrace,
  });
}

type AnyObject = Record<string | symbol, any>;

const errorIsError = (Error as unknown as { isError?: (v: unknown) => boolean }).isError;
function isError(v: unknown): boolean {
  return errorIsError ? errorIsError(v) : Object.prototype.toString.call(v) === '[object Error]';
}
