// Module loading bindings: contextify (compiling CommonJS wrappers and vm
// scripts), modules (package.json lookups, node_modules.cc) and module_wrap.
//
// Code is compiled with the engine's own eval. A module wrapper keeps the
// file's line numbers, and `//# sourceURL` names the file in stack traces.
// vm contexts other than the main one are emulated with a `with` scope over
// the sandbox object. ES modules: esm.ts.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import { CJS_WRAPPER, type AnyObject, type Binding, type Runtime } from '../runtime.ts';
import type { Sys } from '../sys.ts';
import { LANGUAGE_GLOBALS } from '../host.ts';
import { utf8Decode } from './buffer.ts';
import { concat } from './core.ts';
import { shiftFirstLine } from '../edits.ts';
import { callerFile, createModuleWrapBinding, INDIRECT_EVAL_HOOK } from './esm.ts';
import { pausable } from './inspector.ts';

const indirectEval = eval;
/** The engine's Function constructor: parses a body on its own, without running it (checkScriptSyntax). */
const NativeFunction = Function;
const NativeProxy = Proxy;
/** Runs code with a context proxy's properties as the innermost variables (the emulated vm context). */
const evalInScope = new Function('__h5box_s', '__h5box_c', 'with (__h5box_s) { return eval(__h5box_c); }') as (
  scope: object,
  code: string,
) => unknown;
/** Compiles a function expression inside `this` (the context proxy) with zero named parameters so no wrapper names leak. */
const compileInScope = new Function('with (this) { return eval(arguments[0]); }') as (this: object, code: string) => unknown;
/** Language globals present in this realm, precomputed once so globalProxy traps never probe globalThis. */
const REALM_LANGUAGE_GLOBALS = new Set<string>([...LANGUAGE_GLOBALS].filter((k) => k === 'globalThis' || k in globalThis));
const REALM_LANGUAGE_GLOBAL_LIST = [...REALM_LANGUAGE_GLOBALS];
const READONLY_GLOBALS = new Set<string>(['Infinity', 'NaN', 'undefined']);
const globalProtoCandidate = Object.getPrototypeOf(globalThis);
const CLEAN_GLOBAL_PROTO =
  globalProtoCandidate &&
  globalProtoCandidate !== Object.prototype &&
  REALM_LANGUAGE_GLOBAL_LIST.every((k) => !(k in globalProtoCandidate))
    ? globalProtoCandidate
    : null;
const SIMPLE_PARAM_LIST = /^\s*[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*\s*$/;
const NEEDS_VM_REWRITE = /\b(?:import\s*\(|eval\b|await\b)/;
const HAS_EVAL = /\beval\b/;
const MAY_DECLARE = /\b(?:var|function)\b/;
const NEEDS_THIS_BIND = /\b(?:this|eval)\b/;
const COMPILE_UNSCOPABLES = Object.freeze(Object.assign(Object.create(null), { eval: true, arguments: true }));
const EVAL_UNSCOPABLES = Object.freeze(Object.assign(Object.create(null), { eval: true }));
/** Maps proxied context Functions (and ContextFunction itself) to their underlying function for Function.prototype.toString. */
const proxiedFunctionTargets = new WeakMap<Function, Function>();
const nativeFunctionToString = Function.prototype.toString;
let functionToStringInstalled = false;

/** Unwraps proxied vm context functions in Function.prototype.toString (installed once before --frozen-intrinsics). */
function installFunctionToStringUnwrap(): void {
  if (functionToStringInstalled) return;
  functionToStringInstalled = true;
  const desc = Reflect.getOwnPropertyDescriptor(Function.prototype, 'toString');
  if (!desc?.configurable && !desc?.writable) return;
  const toString = {
    toString(this: Function): string {
      const target = typeof this === 'function' ? proxiedFunctionTargets.get(this) : undefined;
      return nativeFunctionToString.call(target ?? this);
    },
  }.toString;
  proxiedFunctionTargets.set(toString, nativeFunctionToString);
  Object.defineProperty(Function.prototype, 'toString', {
    value: toString,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

function sourceMapURL(code: string): string | undefined {
  return /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(code)?.[1];
}

/** A first line `#!...` is not JavaScript inside a wrapper: keep the line, drop the text. */
function stripHashbang(code: string): string {
  return code.startsWith('#!') ? `//${code.slice(2)}` : code;
}

/** File `path`'s bytes, or the error (a negative errno) when it cannot be opened. */
export function readBytes(sys: Sys, path: string): Uint8Array | number {
  const fd = sys.n(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return fd;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const d = sys.call(K.read, fd, 1 << 20);
    if (typeof d === 'number' && d < 0) {
      sys.call(K.close, fd);
      return d;
    }
    if (!(d instanceof Uint8Array) || d.length === 0) break;
    chunks.push(d);
  }
  sys.call(K.close, fd);
  return concat(chunks);
}

/** File `path` as text, or null when it cannot be opened. */
function readText(sys: Sys, path: string): string | null {
  const bytes = readBytes(sys, path);
  return typeof bytes === 'number' ? null : utf8Decode(bytes);
}

/** What the image's stand-ins for native npm packages need from the runtime (see imageStandins). */
export interface ImageStandins {
  /** NAME=value: the variables every process gets unless its environment has them. */
  env: string[];
  /** Files in packages, by path below the package's parent ("rollup/dist/native.js"), that have stand-ins. */
  files: Set<string>;
  /** The stand-ins' code, whose file() / esm() gives those exports or replacement source. */
  shared: string;
}

let standins: ImageStandins | undefined;

/** The runtime's data directory, $PREFIX/lib/h5box (/usr/bin/node: /usr/lib/h5box): not on require()'s paths. */
export function runtimeDataDir(execPath: string): string {
  return `${execPath.replace(/\/[^/]*\/[^/]*$/, '')}/lib/h5box`;
}

/**
 * The image's stand-ins for native npm packages without a wasm32 build
 * (src/nodejs/standins.cjs), as tools/mkrootfs.mjs lists them for the runtime
 * in $PREFIX/lib/h5box/standins.json: none without that file.
 */
export function imageStandins(sys: Sys, execPath: string): ImageStandins {
  if (standins) return standins;
  const dir = runtimeDataDir(execPath);
  let index: AnyObject = {};
  try {
    index = JSON.parse(readText(sys, `${dir}/standins.json`) ?? '{}');
  } catch {}
  standins = { env: index.env ?? [], files: new Set(index.files), shared: `${dir}/standins.cjs` };
  return standins;
}

/** Collects binding identifier names from an acorn destructuring pattern. */
function collectBindingNames(p: AnyObject, out: Set<string>): void {
  if (!p) return;
  switch (p.type) {
    case 'Identifier':
      out.add(p.name);
      break;
    case 'ObjectPattern':
      for (let i = 0; i < p.properties.length; i++) {
        const prop = p.properties[i];
        collectBindingNames(prop.type === 'RestElement' ? prop.argument : prop.value, out);
      }
      break;
    case 'ArrayPattern':
      for (let i = 0; i < p.elements.length; i++) {
        const e = p.elements[i];
        if (e) collectBindingNames(e, out);
      }
      break;
    case 'RestElement':
      collectBindingNames(p.argument, out);
      break;
    case 'AssignmentPattern':
      collectBindingNames(p.left, out);
      break;
  }
}

/** Walks top-level statements (entering blocks/loops/try, not functions) to collect `var` names. */
function collectVarNames(node: AnyObject | null | undefined, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'VariableDeclaration':
      if (node.kind === 'var') {
        for (let i = 0; i < node.declarations.length; i++) collectBindingNames(node.declarations[i].id, out);
      }
      break;
    case 'Program':
    case 'BlockStatement':
      for (let i = 0; i < node.body.length; i++) collectVarNames(node.body[i], out);
      break;
    case 'IfStatement':
      collectVarNames(node.consequent, out);
      collectVarNames(node.alternate, out);
      break;
    case 'ForStatement':
      collectVarNames(node.init, out);
      collectVarNames(node.body, out);
      break;
    case 'ForInStatement':
    case 'ForOfStatement':
      collectVarNames(node.left, out);
      collectVarNames(node.body, out);
      break;
    case 'WhileStatement':
    case 'DoWhileStatement':
    case 'WithStatement':
    case 'LabeledStatement':
      collectVarNames(node.body, out);
      break;
    case 'SwitchStatement':
      for (let i = 0; i < node.cases.length; i++) {
        const cons = node.cases[i].consequent;
        for (let j = 0; j < cons.length; j++) collectVarNames(cons[j], out);
      }
      break;
    case 'TryStatement':
      collectVarNames(node.block, out);
      collectVarNames(node.handler?.body, out);
      collectVarNames(node.finalizer, out);
      break;
  }
}

/**
 * The FILES stand-in key (e.g. "rollup/dist/native.js") for `filename`, or null.
 * Checks below the last `/node_modules/` first (npm, pnpm, Yarn PnP zip paths); otherwise matches a package
 * unpacked outside node_modules (such as Corepack's cache `<dir>/<pkg>/<version>/<subpath>`) when the file's
 * package root has a package.json with the matching name.
 */
export function standinFileKey(sys: Sys, filename: string, files: Set<string>): string | null {
  if (files.size === 0) return null;
  const at = filename.lastIndexOf('/node_modules/');
  if (at >= 0) {
    const key = filename.slice(at + '/node_modules/'.length);
    return files.has(key) ? key : null;
  }
  for (const key of files) {
    const slash = key.startsWith('@') ? key.indexOf('/', key.indexOf('/') + 1) : key.indexOf('/');
    if (slash < 0) continue;
    const sub = key.slice(slash);
    if (!filename.endsWith(sub)) continue;
    const root = filename.slice(0, -sub.length);
    const text = readText(sys, `${root}/package.json`);
    if (text === null) continue;
    try {
      if (JSON.parse(text).name === key.slice(0, slash)) return key;
    } catch {}
  }
  return null;
}

export function createModuleBindings(rt: Runtime): Record<string, () => Binding> {
  installFunctionToStringUnwrap();
  const compile = (code: string, filename: string): unknown => indirectEval(`${code}\n//# sourceURL=${filename}`);
  /**
   * Source with its dynamic import() calls going to the box's loader and its awaits carrying the async context
   * frame (esm.ts, awaits.ts); `file` gets its moved columns noted (edits.ts).
   */
  const imports = (code: string, referrer: string, symbol?: unknown, file?: string, ctxId = 0): string =>
    rt.binding('module_wrap').rewriteDynamicImport(code, referrer, symbol, file, ctxId);

  /** Attaches Node's arrow_message_private_symbol (file:line + source line + caret) to a SyntaxError. */
  const attachArrowMessage = (err: unknown, raw: string, filename: string, allowReturn: boolean): void => {
    if (!err || typeof err !== 'object' || !(err instanceof SyntaxError)) return;
    const sym = rt.privateSymbols.arrow_message_private_symbol;
    if ((err as AnyObject)[sym]) return;
    let line = 1;
    let column = 0;
    try {
      const acorn = rt.require('internal/deps/acorn/acorn/dist/acorn');
      acorn.parse(raw, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: allowReturn, locations: true });
    } catch (ae: any) {
      if (ae?.loc) {
        line = ae.loc.line;
        column = ae.loc.column;
      }
    }
    const srcLine = raw.split(/\r?\n/)[line - 1] ?? '';
    (err as AnyObject)[sym] = `${filename}:${line}\n${srcLine}\n${' '.repeat(Math.max(0, column))}^\n`;
  };

  /**
   * Function constructor for an emulated vm context: compiles functions inside the context's global proxy and,
   * when a sloppy-mode function mentions `this` or `eval`, binds an omitted receiver (undefined/null) to that
   * proxy so idioms like `new Function('return this')()` (Istanbul/Jest coverage, lodash, core-js) see the
   * sandbox global rather than the outer realm's globalThis.
   */
  const contextFunction = (context: AnyObject, env: ContextEnv): AnyObject => {
    const { global: proxy, scope } = env;
    const ContextFunction = function Function(this: unknown, ...args: unknown[]) {
      const n = args.length;
      let params = '';
      let simpleParams = true;
      let p0 = '';
      let p1 = '';
      let parts: string[] | null = null;
      if (n === 2) {
        p0 = String(args[0]);
        params = p0;
        simpleParams = SIMPLE_PARAM_LIST.test(p0);
      } else if (n === 3) {
        p0 = String(args[0]);
        p1 = String(args[1]);
        simpleParams = SIMPLE_PARAM_LIST.test(p0) && SIMPLE_PARAM_LIST.test(p1);
        params = `${p0},${p1}`;
      } else if (n > 3) {
        parts = new Array(n - 1);
        for (let i = 0; i < n - 1; i++) {
          const p = String(args[i]);
          parts[i] = p;
          if (simpleParams && !SIMPLE_PARAM_LIST.test(p)) simpleParams = false;
        }
        params = parts.join(',');
      }
      const raw = n ? String(args[n - 1]) : '';
      const needsRewrite = raw.length > 0 && NEEDS_VM_REWRITE.test(raw);
      const paramsNeedRewrite = params.length > 0 && NEEDS_VM_REWRITE.test(params);
      // Simple ASCII parameter lists + a body with no `}` cannot break out of the function wrapper;
      // anything else is syntax-checked by the engine's Function parser first without executing, reusing
      // the already-coerced strings so hostile toString() methods cannot cause TOCTOU mismatches.
      if (!simpleParams || needsRewrite || paramsNeedRewrite || raw.includes('}')) {
        if (n === 1) NativeFunction(raw);
        else if (n === 2) NativeFunction(p0, raw);
        else if (n === 3) NativeFunction(p0, p1, raw);
        else if (parts) NativeFunction(...parts, raw);
      }
      let expr: string;
      if (paramsNeedRewrite) {
        const ctxId = HAS_EVAL.test(params) || HAS_EVAL.test(raw) ? env.getId() : 0;
        expr = imports(
          `(function anonymous(${params}\n) {\n${raw}\n})`,
          callerFile(ContextFunction) ?? 'anonymous',
          context[rt.privateSymbols.host_defined_option_symbol],
          undefined,
          ctxId,
        );
      } else {
        const body = needsRewrite
          ? imports(
              raw,
              callerFile(ContextFunction) ?? 'anonymous',
              context[rt.privateSymbols.host_defined_option_symbol],
              undefined,
              HAS_EVAL.test(raw) ? env.getId() : 0,
            )
          : raw;
        expr = `(function anonymous(${params}\n) {\n${body}\n})`;
      }
      const inner = env.compile(() => compileInScope.call(scope, expr) as Function);
      let fn: Function = inner;
      if ((raw.length > 0 && NEEDS_THIS_BIND.test(raw)) || (params.length > 0 && NEEDS_THIS_BIND.test(params))) {
        let strict = false;
        try {
          void inner.caller;
        } catch {
          strict = true;
        }
        if (!strict) {
          fn = new NativeProxy(inner, {
            apply: (target, thisArg, argArray) =>
              Reflect.apply(target, thisArg === undefined || thisArg === null ? proxy : thisArg, argArray),
          });
          proxiedFunctionTargets.set(fn, inner);
        }
      }
      if (new.target && new.target !== ContextFunction) Object.setPrototypeOf(fn, new.target.prototype);
      return fn;
    };
    Object.defineProperty(ContextFunction, 'name', { value: 'Function', configurable: true });
    Object.defineProperty(ContextFunction, 'length', { value: 1, configurable: true });
    Object.defineProperty(ContextFunction, 'prototype', { value: NativeFunction.prototype, writable: false });
    proxiedFunctionTargets.set(ContextFunction, NativeFunction);
    return ContextFunction;
  };

  /** Indirect eval for an emulated vm context: evaluates in the context's global scope (`this === globalProxy`). */
  const contextEval = (context: AnyObject, env: ContextEnv): ((code: unknown) => unknown) => {
    const ctxEval = {
      eval(code: unknown): unknown {
        if (typeof code !== 'string') return code;
        const clean = stripHashbang(code);
        const rewritten = NEEDS_VM_REWRITE.test(clean)
          ? imports(
              clean,
              callerFile(ctxEval) ?? 'evalmachine.<anonymous>',
              context[rt.privateSymbols.host_defined_option_symbol],
              /.*\/\/[#@] sourceURL=(\S+)/s.exec(clean)?.[1],
              HAS_EVAL.test(clean) ? env.getId() : 0,
            )
          : clean;
        const prepared = prepareContextScript(rewritten, context, true);
        return evalInContext(context, prepared);
      },
    }.eval;
    proxiedFunctionTargets.set(ctxEval, indirectEval);
    return ctxEval;
  };

  /**
   * The global of a context, `this` and `globalThis` in its scripts: as V8's global proxy, the context's
   * properties, and the language's globals where it has none (this realm's: Node's internal/util takes RegExp
   * from a new context's `this`). Writes go to the context object (jsdom defines its window's properties
   * through it). A separate `scope` proxy backs `with (...)` so deleted language globals still bind inside
   * the context (preventing `delete this.Math; Math = 5` from mutating the outer realm's globals) while
   * `'Math' in this` remains false.
   */
  interface ContextEnv {
    context: AnyObject;
    global: AnyObject;
    scope: AnyObject;
    getId(): number;
    getEval(): (code: unknown) => unknown;
    setHoist(names: string[], on: boolean): void;
    evalWith<T>(fn: () => T): T;
    compile<T>(fn: () => T): T;
  }
  let nextContextId = 0;
  const contextsById = new Map<number, WeakRef<ContextEnv>>();
  const contextCleanup = new FinalizationRegistry<number>((id) => contextsById.delete(id));
  const contextEnvs = new WeakMap<AnyObject, ContextEnv>();
  const contextEnv = (context: AnyObject): ContextEnv => {
    let env = contextEnvs.get(context);
    if (!env) {
      const deleted = new Set<string>();
      let hoistUnscopables: AnyObject | null = null;
      let hoistStack: AnyObject[] | null = null;
      // Bit 1: hoist unscopables active; bit 2: one-shot hide `eval` for evalInScope; bit 4: hide `eval`/`arguments` in compileInScope.
      let scopeGuard = 0;
      let id = 0;
      let contextFn: AnyObject | null = null;
      let contextEvalFn: ((code: unknown) => unknown) | null = null;
      let global!: AnyObject;
      let scope!: AnyObject;
      const getTrap = (t: AnyObject, k: string | symbol): unknown => {
        if (REALM_LANGUAGE_GLOBALS.has(k as string) && (deleted.size === 0 || !deleted.has(k as string)) && !(k in t)) {
          return k === 'globalThis'
            ? global
            : k === 'Function'
              ? (contextFn ??= contextFunction(context, env!))
              : k === 'eval'
                ? (contextEvalFn ??= contextEval(context, env!))
                : (globalThis as AnyObject)[k as string];
        }
        return t[k as string];
      };
      const setTrap = (t: AnyObject, k: string | symbol, v: unknown, receiver: unknown): boolean => {
        if ((k === 'Infinity' || k === 'NaN' || k === 'undefined') && (deleted.size === 0 || !deleted.has(k)) && !(k in t)) {
          return false;
        }
        return Reflect.set(t, k, v, receiver === global || receiver === scope ? t : receiver);
      };
      const deleteTrap = (t: AnyObject, k: string | symbol): boolean => {
        if (REALM_LANGUAGE_GLOBALS.has(k as string)) {
          if ((deleted.size === 0 || !deleted.has(k as string)) && !(k in t)) {
            if (READONLY_GLOBALS.has(k as string)) return false;
            deleted.add(k as string);
            return true;
          }
          const ok = Reflect.deleteProperty(t, k);
          if (ok) deleted.add(k as string);
          return ok;
        }
        return Reflect.deleteProperty(t, k);
      };
      global = new NativeProxy(context, {
        get: getTrap,
        set: setTrap,
        deleteProperty: deleteTrap,
        has: (t, k) => {
          if (REALM_LANGUAGE_GLOBALS.has(k as string) && (deleted.size === 0 || !deleted.has(k as string))) return true;
          return k in t;
        },
        ownKeys: (t) => {
          const keys = Reflect.ownKeys(t);
          if (!Object.isExtensible(t)) return keys;
          const proto = Object.getPrototypeOf(t);
          const cleanProto = proto === null || proto === Object.prototype || (CLEAN_GLOBAL_PROTO !== null && proto === CLEAN_GLOBAL_PROTO);
          if (keys.length === 0 && deleted.size === 0 && cleanProto) return REALM_LANGUAGE_GLOBAL_LIST.slice();
          const own = keys.length > 0 ? new Set(keys) : null;
          for (let i = 0; i < REALM_LANGUAGE_GLOBAL_LIST.length; i++) {
            const k = REALM_LANGUAGE_GLOBAL_LIST[i];
            if ((deleted.size === 0 || !deleted.has(k)) && (!own || !own.has(k)) && (cleanProto || !(k in t))) keys.push(k);
          }
          return keys;
        },
        getOwnPropertyDescriptor: (t, k) => {
          const d = Reflect.getOwnPropertyDescriptor(t, k);
          if (d) return d;
          if (!REALM_LANGUAGE_GLOBALS.has(k as string) || (deleted.size > 0 && deleted.has(k as string)) || !Object.isExtensible(t) || k in t) {
            return undefined;
          }
          return {
            value:
              k === 'globalThis'
                ? global
                : k === 'Function'
                  ? (contextFn ??= contextFunction(context, env!))
                  : k === 'eval'
                    ? (contextEvalFn ??= contextEval(context, env!))
                    : (globalThis as AnyObject)[k as string],
            writable: !READONLY_GLOBALS.has(k as string),
            enumerable: false,
            configurable: true,
          };
        },
      });
      scope = new NativeProxy(
        {},
        {
          get: (_t, k) => {
            if (scopeGuard !== 0 && k === Symbol.unscopables) {
              if ((scopeGuard & 4) !== 0) return COMPILE_UNSCOPABLES;
              if ((scopeGuard & 2) !== 0) {
                scopeGuard &= ~2;
                return EVAL_UNSCOPABLES;
              }
              return hoistUnscopables;
            }
            if (k === 'eval') {
              if (k in context) {
                const v = context.eval;
                return contextEvalFn !== null && v === contextEvalFn ? indirectEval : v;
              }
              return deleted.size > 0 && deleted.has('eval') ? undefined : indirectEval;
            }
            return getTrap(context, k);
          },
          set: (_t, k, v, receiver) => setTrap(context, k, v, receiver),
          deleteProperty: (_t, k) => deleteTrap(context, k),
          has: (_t, k) => {
            if (REALM_LANGUAGE_GLOBALS.has(k as string)) return true;
            return k in context;
          },
        },
      );
      env = {
        context,
        global,
        scope,
        getId() {
          if (id === 0) {
            id = ++nextContextId;
            contextsById.set(id, new WeakRef(env!));
            contextCleanup.register(env!, id);
          }
          return id;
        },
        getEval() {
          return (contextEvalFn ??= contextEval(context, env!));
        },
        setHoist(names: string[], on: boolean) {
          if (on) {
            if (hoistUnscopables !== null) (hoistStack ??= []).push(hoistUnscopables);
            const u: AnyObject = Object.create(null);
            for (let i = 0; i < names.length; i++) u[names[i]] = true;
            hoistUnscopables = u;
            scopeGuard |= 1;
          } else if (hoistStack && hoistStack.length > 0) {
            hoistUnscopables = hoistStack.pop()!;
          } else {
            hoistUnscopables = null;
            scopeGuard &= ~1;
          }
        },
        evalWith<T>(fn: () => T): T {
          scopeGuard |= 2;
          try {
            return fn();
          } finally {
            scopeGuard &= ~2;
          }
        },
        compile<T>(fn: () => T): T {
          const prev = scopeGuard & 4;
          scopeGuard |= 4;
          try {
            return fn();
          } finally {
            if (!prev) scopeGuard &= ~4;
          }
        },
      };
      contextEnvs.set(context, env);
      contextEnvs.set(global, env);
    }
    return env;
  };
  const evalInContext = (context: AnyObject, code: string): unknown => {
    const env = contextEnv(context);
    return env.evalWith(() => evalInScope.call(env.global, env.scope, code));
  };
  // Stateless indirect-eval substitution for vm-context code: calling it directly from user code is harmless
  // (only swaps intrinsic %eval% for the context's sandboxed eval, returning every other value unchanged).
  Object.defineProperty(globalThis, INDIRECT_EVAL_HOOK, {
    value: (v: unknown, ctxId: number) => {
      if (v !== indirectEval) return v;
      const e = contextsById.get(ctxId)?.deref();
      if (!e) return v;
      const d = Reflect.getOwnPropertyDescriptor(e.context, 'eval');
      if (d && 'value' in d && d.value === indirectEval) return v;
      return e.getEval();
    },
  });
  Object.defineProperty(globalThis, '__h5box_vm_hoist', {
    value: (context: AnyObject, names: string[], on: boolean) => {
      contextEnvs.get(context)?.setHoist(names, on);
    },
    configurable: true,
  });

  /**
   * A file the image has a stand-in for (a native binding's loader that throws on a platform it does not know)
   * runs as it is, in a function of its own; if it throws, its module gets the stand-in's exports instead. The
   * stand-in's enter() comes first: one that only explains why the file cannot work (node-gyp) ends the process,
   * and one that stands in for the whole file (sass-embedded's) gives the module its exports, and the file does not run.
   * A file that loads gets the stand-in's wrap() of its exports (better-sqlite3's binding.js), mostly its own.
   */
  const standinParts = (filename: string): [string, string] => {
    const { files, shared } = imageStandins(rt.sys, rt.execPath);
    const key = standinFileKey(rt.sys, filename, files);
    if (!key) return ['', ''];
    const name = JSON.stringify(key);
    const standin = `require(${JSON.stringify(shared)})`;
    return [
      `if (!${standin}.enter(${name}, module)) { try { (function () {`,
      `\n}).call(this); } catch (error) { module.exports = ${standin}.file(${name}, module, error); return; } module.exports = ${standin}.wrap(${name}, module); }`,
    ];
  };

  /** Whether `code` is an ES module, by acorn (Node's own copy). */
  const isModuleSyntax = (code: string): boolean => {
    const acorn = rt.require('internal/deps/acorn/acorn/dist/acorn');
    const opts = { ecmaVersion: 'latest', allowHashBang: true, allowAwaitOutsideFunction: false };
    try {
      acorn.parse(code, { ...opts, sourceType: 'script', allowReturnOutsideFunction: true });
      return false;
    } catch {
      try {
        acorn.parse(code, { ...opts, sourceType: 'module' });
        return true;
      } catch {
        return false;
      }
    }
  };

  /** Validates script syntax without executing or hoisting sloppy-mode bindings onto globalThis. */
  const checkScriptSyntax = (code: string, filename: string): void => {
    const clean = stripHashbang(code);
    try {
      // A body on its own: text that closes the function early is a SyntaxError here, not code run at compile time.
      NativeFunction(`${clean}\n//# sourceURL=${filename}`);
      const acorn = rt.require('internal/deps/acorn/acorn/dist/acorn');
      acorn.parse(clean, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    } catch (err) {
      attachArrowMessage(err, code, filename, false);
      throw err;
    }
  };

  /** Prepares script source for running in a `with`-emulated vm context: hoists top-level `var` and `function`. */
  const prepareContextScript = (code: string, sandbox: AnyObject, evalMode = false): string => {
    if (!MAY_DECLARE.test(code)) return code;
    let ast: AnyObject;
    try {
      const acorn = rt.require('internal/deps/acorn/acorn/dist/acorn');
      ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
    } catch {
      return code;
    }
    const vars = new Set<string>();
    const fns: string[] = [];
    let afterDirectives = 0;
    let inDirectives = true;
    const body = ast.body as AnyObject[];
    for (let i = 0; i < body.length; i++) {
      const stmt = body[i];
      if (inDirectives && stmt.type === 'ExpressionStatement' && typeof stmt.directive === 'string') {
        if (evalMode && stmt.directive === 'use strict') return code;
        afterDirectives = stmt.end;
      } else {
        inDirectives = false;
      }
      if (stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
        fns.push(stmt.id.name);
      } else {
        collectVarNames(stmt, vars);
      }
    }
    vars.forEach((name) => {
      if (!Object.prototype.hasOwnProperty.call(sandbox, name)) {
        try {
          Object.defineProperty(sandbox, name, { value: undefined, writable: true, enumerable: true, configurable: evalMode });
        } catch {}
      }
    });
    if (fns.length === 0) return code;
    const list = JSON.stringify(fns);
    const assigns = fns.map((n) => `this[${JSON.stringify(n)}]=${n}`).join(',');
    const insert = `try{void(__h5box_vm_hoist(this,${list},true),${assigns});}finally{__h5box_vm_hoist(this,${list},false);}`;
    return `${code.slice(0, afterDirectives)}${insert}${code.slice(afterDirectives)}`;
  };

  const contextify = (): Binding => {
    const contextSymbol = rt.privateSymbols.contextify_context_private_symbol;
    const hostDefinedOption = rt.privateSymbols.host_defined_option_symbol;
    const setHdo = (target: AnyObject, value: unknown): void => {
      Object.defineProperty(target, hostDefinedOption, { value, configurable: true, writable: true, enumerable: false });
    };
    class ContextifyScript {
      [key: string | symbol]: any;
      readonly code: string;
      readonly filename: string;
      readonly sourceMapURL: string | undefined;
      readonly cachedDataRejected = false;
      constructor(code: string, filename = 'evalmachine.<anonymous>', ...rest: unknown[]) {
        this.code = code;
        this.filename = filename;
        this.sourceMapURL = sourceMapURL(code);
        // What dynamic import() in the script is resolved against (hostDefinedOptionId).
        setHdo(this, rest[5]);
        checkScriptSyntax(code, filename);
      }
      runInContext(sandbox: AnyObject | null): unknown {
        const named = this.filename !== 'evalmachine.<anonymous>' ? this.filename : undefined;
        const raw = stripHashbang(this.code);
        if (sandbox === null || sandbox === undefined) return compile(imports(raw, this.filename, this[hostDefinedOption], named), this.filename);
        const ctxId = HAS_EVAL.test(raw) ? contextEnv(sandbox).getId() : 0;
        const code = imports(raw, this.filename, this[hostDefinedOption], named, ctxId);
        const prepared = prepareContextScript(code, sandbox);
        // Names resolve through the global proxy too: `globalThis.x = …` lands on the context (Next.js's manifests).
        return evalInContext(sandbox, `${prepared}\n//# sourceURL=${this.filename}`);
      }
      createCachedData(): Uint8Array {
        return new Uint8Array(0);
      }
    }
    return {
      ContextifyScript,
      compileFunctionForCJSLoader(content: string, filename: string, _isSeaMain: boolean, shouldDetectModule: boolean) {
        let fn: unknown;
        const source = (head: string): string => {
          const [before, after] = standinParts(filename);
          const prefix = `${CJS_WRAPPER}${head}${before}`;
          const code = imports(stripHashbang(content), filename, undefined, filename);
          // The wrapper is in front of the module's first line: its columns there are the module's own.
          shiftFirstLine(filename, prefix.length);
          return `${prefix}${code}${after}\n})`;
        };
        try {
          fn = compile(source(''), filename);
        } catch (err) {
          if (shouldDetectModule && err instanceof SyntaxError && isModuleSyntax(content)) {
            return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: undefined, canParseAsESM: true };
          }
          attachArrowMessage(err, content, filename, true);
          try {
            rt.require('internal/util').decorateErrorStack(err);
          } catch {}
          throw err;
        }
        // The main module may pause on its first line (bindings/inspector.ts): a debugger statement in front of it.
        if (rt.options['--inspect-brk']) pausable.set(fn as object, () => compile(source('debugger;'), filename) as (...args: unknown[]) => unknown);
        return { cachedDataRejected: false, sourceMapURL: sourceMapURL(content), sourceURL: undefined, function: fn, canParseAsESM: false };
      },
      compileFunction(code: string, filename: string, _line: number, _col: number, _cached: unknown, _produce: boolean, parsingContext: unknown, extensions: AnyObject[] | undefined, params: string[] | undefined, hostDefinedOptionId?: symbol) {
        const names = params ?? [];
        const env = parsingContext && typeof parsingContext === 'object' ? contextEnv(parsingContext as AnyObject) : null;
        const ctxId = env && HAS_EVAL.test(code) ? env.getId() : 0;
        const rewritten = imports(code, filename, hostDefinedOptionId, undefined, ctxId);
        const expr = `(function (${names.join(', ')}) {\n${rewritten}\n})\n//# sourceURL=${filename}`;
        let fn: unknown;
        try {
          if (extensions && extensions.length) {
            let compiling = true;
            const wrapExt = (ext: AnyObject): AnyObject => {
              if (!('eval' in ext) && !('arguments' in ext)) return ext;
              let proxy!: AnyObject;
              proxy = new NativeProxy(
                {},
                {
                  get: (_t, k, receiver) => {
                    if (compiling && k === Symbol.unscopables) return COMPILE_UNSCOPABLES;
                    return Reflect.get(ext, k, receiver === proxy ? ext : receiver);
                  },
                  set: (_t, k, v, receiver) => Reflect.set(ext, k, v, receiver === proxy ? ext : receiver),
                  has: (_t, k) => k in ext,
                  deleteProperty: (_t, k) => Reflect.deleteProperty(ext, k),
                },
              );
              return proxy;
            };
            const scopes: AnyObject[] = env ? [env.scope] : [];
            for (let i = 0; i < extensions.length; i++) scopes.push(wrapExt(extensions[i]));
            const chain = scopes.map((_, idx) => `with(arguments[0][${idx}])`).join(' ');
            const runner = new NativeFunction(`${chain} { return eval(arguments[1]); }`) as (s: AnyObject[], c: string) => unknown;
            const run = () => {
              try {
                return runner(scopes, expr);
              } finally {
                compiling = false;
              }
            };
            fn = env ? env.compile(run) : run();
          } else if (env) {
            fn = env.compile(() => compileInScope.call(env.scope, expr));
          } else {
            fn = compile(`(function (${names.join(', ')}) {\n${rewritten}\n})`, filename);
          }
        } catch (err) {
          attachArrowMessage(err, code, filename, true);
          throw err;
        }
        setHdo(fn as AnyObject, hostDefinedOptionId);
        return { function: fn, sourceMapURL: sourceMapURL(code), cachedDataRejected: false };
      },
      containsModuleSyntax: (code: string) => isModuleSyntax(code),
      // A "context" is the sandbox object itself, marked; code runs in a `with` scope over it. Without a sandbox
      // (vm.constants.DONT_CONTEXTIFY) the context is its own global proxy, as in Node.
      makeContext(sandbox: AnyObject | symbol, ...rest: unknown[]) {
        let context = sandbox as AnyObject;
        if (typeof sandbox === 'symbol') {
          context = contextEnv(Object.create(null)).global;
        }
        Object.defineProperty(context, contextSymbol, { value: context, configurable: true });
        setHdo(context, rest[5]);
        return context;
      },
      isContext: (o: AnyObject) => Object.prototype.hasOwnProperty.call(o, contextSymbol),
      constants: { measureMemory: { mode: { SUMMARY: 0, DETAILED: 1 }, execution: { DEFAULT: 0, EAGER: 1 } } },
      startSigintWatchdog: () => true,
      stopSigintWatchdog: () => false,
      watchdogHasPendingSigint: () => false,
      measureMemory: () => Promise.resolve({}),
    };
  };

  /** Parses package.json text into node_modules.cc's 6-tuple: [name, main, type, imports, exports, path]. */
  const parsePackage = (text: string, path: string, base?: string, specifier?: string): unknown[] => {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (err) {
      const { ERR_INVALID_PACKAGE_CONFIG } = rt.require('internal/errors').codes;
      throw new ERR_INVALID_PACKAGE_CONFIG(path, base && specifier ? `"${specifier}" from ${base}` : undefined, (err as Error).message);
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      const { ERR_INVALID_PACKAGE_CONFIG } = rt.require('internal/errors').codes;
      throw new ERR_INVALID_PACKAGE_CONFIG(path, base && specifier ? `"${specifier}" from ${base}` : undefined, 'Invalid package config.');
    }
    const obj = json as AnyObject;
    const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);
    const field = (v: unknown): string | null => (v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));
    const name = own('name');
    const main = own('main');
    const type = own('type');
    return [
      typeof name === 'string' ? name : undefined,
      typeof main === 'string' ? main : undefined,
      type === 'module' || type === 'commonjs' ? type : 'none',
      field(own('imports')),
      field(own('exports')),
      path,
    ];
  };

  /** package.json as node_modules.cc serializes it: [name, main, type, imports, exports, path]. */
  const packageCache = new Map<string, unknown[] | undefined>();
  const readPackage = (path: string, base?: string, specifier?: string): unknown[] | undefined => {
    if (packageCache.has(path)) return packageCache.get(path);
    const text = readText(rt.sys, path);
    const out = text !== null ? parsePackage(text, path, base, specifier) : undefined;
    packageCache.set(path, out);
    return out;
  };
  const nearestPackage = (checkPath: string): unknown[] | undefined => {
    let dir = checkPath.replace(/\/[^/]*$/, '');
    for (;;) {
      // Package scope traversal stops at a node_modules boundary (Node's node_modules.cc TraverseParent):
      // a package inside node_modules (including inside a Yarn PnP zip) must not inherit the app's package.json.
      if (dir === 'node_modules' || dir.endsWith('/node_modules')) return undefined;
      const found = readPackage(`${dir}/package.json`);
      if (found) return found;
      if (dir === '' || dir === '/') return undefined;
      dir = dir.replace(/\/[^/]*$/, '');
    }
  };
  const filePath = (urlOrPath: string): string => (urlOrPath.startsWith('file:') ? decodeURIComponent(new rt.host.URL(urlOrPath).pathname) : urlOrPath);

  const modules = (): Binding => ({
    readPackageJSON: (path: string, _isESM: boolean, base?: string, specifier?: string) => readPackage(path, base, specifier),
    parsePackageJSON: (content: string | Uint8Array, path: string, _isESM?: boolean, base?: string, specifier?: string) =>
      parsePackage(typeof content === 'string' ? content : utf8Decode(content), path, base, specifier),
    getNearestParentPackageJSON: (checkPath: string) => nearestPackage(checkPath),
    getNearestParentPackageJSONType: (checkPath: string) => (nearestPackage(checkPath)?.[2] as string) ?? 'none',
    getPackageScopeConfig(resolved: string) {
      const found = nearestPackage(filePath(resolved));
      return found ?? `${filePath(resolved).replace(/\/[^/]*$/, '')}/package.json`;
    },
    getPackageType: (url: string) => (nearestPackage(filePath(url))?.[2] as string) ?? 'none',
    enableCompileCache: () => [0],
    getCompileCacheDir: () => '',
    flushCompileCache() {},
    getCompileCacheEntry() {},
    saveCompileCacheEntry() {},
    compileCacheStatus: ['FAILED', 'ENABLED', 'ALREADY_ENABLED', 'DISABLED'],
    cachedCodeTypes: { kStrippedTypeScript: 0, kTransformedTypeScript: 1, kTransformedTypeScriptWithSourceMaps: 2 },
    moduleFormats: ['commonjs', 'module', 'commonjs-typescript', 'module-typescript', 'json', 'wasm', 'builtin', 'addon'],
  });

  return {
    contextify,
    modules,
    module_wrap: () => createModuleWrapBinding(rt, evalInContext, (ctx) => contextEnv(ctx).getId()),
    cjs_lexer: () => ({ parse: cjsExports }),
  };
}

/** Splits the top-level comma-separated entries of an object literal starting at `openBrace`, skipping nested blocks, strings, and comments. */
function objectLiteralEntries(source: string, openBrace: number): string[] {
  const entries: string[] = [];
  let depth = 1;
  let start = openBrace + 1;
  let i = openBrace + 1;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl < 0 ? source.length : nl + 1;
    } else if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      i++;
      while (i < source.length && source[i] !== ch) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
    } else if (ch === '{' || ch === '(' || ch === '[') {
      depth++;
      i++;
    } else if (ch === '}' || ch === ')' || ch === ']') {
      depth--;
      if (depth === 0) entries.push(source.slice(start, i));
      i++;
    } else if (ch === ',' && depth === 1) {
      entries.push(source.slice(start, i));
      start = ++i;
    } else {
      i++;
    }
  }
  return entries;
}

/**
 * The names a CommonJS module exports, for its ES module facade, and the
 * modules it re-exports (cjs-module-lexer's job, by its common patterns).
 */
export function cjsExports(source: string): [Set<string>, string[]] {
  const names = new Set<string>();
  const reexports: string[] = [];
  const id = '([A-Za-z_$][\\w$]*)';
  const str = `(?:'([^']+)'|"([^"]+)")`;
  for (const m of source.matchAll(new RegExp(`(?:module\\.)?exports\\.${id}\\s*=[^=]`, 'g'))) names.add(m[1]);
  for (const m of source.matchAll(new RegExp(`(?:module\\.)?exports\\[${str}\\]\\s*=[^=]`, 'g'))) names.add(m[1] ?? m[2]);
  for (const m of source.matchAll(new RegExp(`Object\\.defineProperty\\(\\s*(?:module\\.)?exports\\s*,\\s*${str}`, 'g'))) names.add(m[1] ?? m[2]);
  for (const m of source.matchAll(/module\.exports\s*=\s*\{/g)) {
    const brace = m.index! + m[0].length - 1;
    for (const raw of objectLiteralEntries(source, brace)) {
      // Strip leading comments and whitespace from the property entry.
      const part = raw.replace(/^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)+/, '');
      if (!part) continue;
      const spread = /^\.\.\.\s*require\(\s*(?:'([^']+)'|"([^"]+)")\s*\)/.exec(part);
      if (spread) {
        reexports.push(spread[1] ?? spread[2]);
        continue;
      }
      const key = /^(?:(?:get|set|async)\s+)?(?:([A-Za-z_$][\w$]*)|'([^']+)'|"([^"]+)")(?=\s*(?:[:,(]|$|\/\/|\/\*))/.exec(part);
      if (key) names.add(key[1] ?? key[2] ?? key[3]);
    }
  }
  for (const m of source.matchAll(new RegExp(`(?:module\\.exports\\s*=|__exportStar\\(|__export\\()\\s*require\\(\\s*${str}\\s*\\)`, 'g'))) reexports.push(m[1] ?? m[2]);
  // Babel's and Rollup's `export * from`: Object.keys(x).forEach(function (k) { … exports[k] = x[k] … }), where
  // x = require('…'), possibly through a helper (_interopRequireWildcard(require('…'))). Vue is built so.
  const forEach = new RegExp(`Object\\.keys\\(\\s*${id}\\s*\\)\\.forEach\\(\\s*(?:function\\s*)?\\(?\\s*${id}\\s*\\)?\\s*(?:=>\\s*)?\\{[^}]*exports`, 'g');
  for (const m of source.matchAll(forEach)) {
    const binding = m[1].replace(/\$/g, '\\$');
    const req = new RegExp(`(?:var|let|const)\\s+${binding}\\s*=\\s*(?:[\\w$]+\\()?require\\(\\s*${str}\\s*\\)`).exec(source);
    if (req) reexports.push(req[1] ?? req[2]);
  }
  return [names, reexports];
}
