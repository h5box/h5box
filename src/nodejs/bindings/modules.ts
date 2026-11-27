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
import { createModuleWrapBinding } from './esm.ts';
import { pausable } from './inspector.ts';

const indirectEval = eval;
/** Runs `code` with `scope`'s properties as the innermost variables (the emulated vm context). */
const evalInScope = new Function('scope', 'code', 'with (scope) { return eval(code); }') as (scope: object, code: string) => unknown;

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

/**
 * The image's stand-ins for native npm packages without a wasm32 build
 * (src/nodejs/standins.cjs), as tools/mkrootfs.mjs lists them for the runtime
 * in $PREFIX/lib/h5box/standins.json: none without that file.
 */
export function imageStandins(sys: Sys, execPath: string): ImageStandins {
  if (standins) return standins;
  const dir = `${execPath.replace(/\/[^/]*\/[^/]*$/, '')}/lib/h5box`;
  let index: AnyObject = {};
  try {
    index = JSON.parse(readText(sys, `${dir}/standins.json`) ?? '{}');
  } catch {}
  standins = { env: index.env ?? [], files: new Set(index.files), shared: `${dir}/standins.cjs` };
  return standins;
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
  const compile = (code: string, filename: string): unknown => indirectEval(`${code}\n//# sourceURL=${filename}`);
  /**
   * Source with its dynamic import() calls going to the box's loader and its awaits carrying the async context
   * frame (esm.ts, awaits.ts); `file` gets its moved columns noted (edits.ts).
   */
  const imports = (code: string, referrer: string, symbol?: unknown, file?: string): string =>
    rt.binding('module_wrap').rewriteDynamicImport(code, referrer, symbol, file);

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

  const contextify = (): Binding => {
    const contextSymbol = rt.privateSymbols.contextify_context_private_symbol;
    const hostDefinedOption = rt.privateSymbols.host_defined_option_symbol;
    /**
     * The global of a context, `this` and `globalThis` in its scripts: as V8's global proxy, the context's
     * properties, and the language's globals where it has none (this realm's: Node's internal/util takes RegExp
     * from a new context's `this`). Writes go to the context object (jsdom defines its window's properties
     * through it). Other names a context does not have still resolve to this realm's globals.
     */
    const globalProxies = new WeakMap<AnyObject, AnyObject>();
    const globalProxy = (context: AnyObject): AnyObject => {
      let proxy = globalProxies.get(context);
      if (!proxy) {
        const fallback = (k: string | symbol) => typeof k === 'string' && !(k in context) && LANGUAGE_GLOBALS.has(k);
        proxy = new Proxy(context, {
          get: (t, k) => (fallback(k) ? (k === 'globalThis' ? proxy : (globalThis as AnyObject)[k as string]) : Reflect.get(t, k)),
          has: (t, k) => fallback(k) || Reflect.has(t, k),
        });
        globalProxies.set(context, proxy);
      }
      return proxy;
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
        this[hostDefinedOption] = rest[5];
      }
      runInContext(sandbox: AnyObject | null): unknown {
        const named = this.filename !== 'evalmachine.<anonymous>' ? this.filename : undefined;
        const code = imports(this.code, this.filename, this[hostDefinedOption], named);
        if (sandbox === null || sandbox === undefined) return compile(code, this.filename);
        // Names resolve through the global proxy too: `globalThis.x = …` lands on the context (Next.js's manifests).
        const global = globalProxy(sandbox);
        return evalInScope.call(global, global, `${code}\n//# sourceURL=${this.filename}`);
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
          throw err;
        }
        // The main module may pause on its first line (bindings/inspector.ts): a debugger statement in front of it.
        if (rt.options['--inspect-brk']) pausable.set(fn as object, () => compile(source('debugger;'), filename) as (...args: unknown[]) => unknown);
        return { cachedDataRejected: false, sourceMapURL: sourceMapURL(content), sourceURL: undefined, function: fn, canParseAsESM: false };
      },
      compileFunction(code: string, filename: string, _line: number, _col: number, _cached: unknown, _produce: boolean, parsingContext: unknown, extensions: AnyObject[] | undefined, params: string[] | undefined, hostDefinedOptionId?: symbol) {
        const names = params ?? [];
        code = imports(code, filename, hostDefinedOptionId);
        let fn: unknown;
        if (extensions && extensions.length) {
          const scope = extensions[extensions.length - 1];
          fn = evalInScope(scope, `(function (${names.join(', ')}) {\n${code}\n})\n//# sourceURL=${filename}`);
        } else {
          fn = compile(`(function (${names.join(', ')}) {\n${code}\n})`, filename);
        }
        void parsingContext;
        (fn as AnyObject)[hostDefinedOption] = hostDefinedOptionId;
        return { function: fn, sourceMapURL: sourceMapURL(code), cachedDataRejected: false };
      },
      containsModuleSyntax: (code: string) => isModuleSyntax(code),
      // A "context" is the sandbox object itself, marked; code runs in a `with` scope over it. Without a sandbox
      // (vm.constants.DONT_CONTEXTIFY) the context is its own global proxy, as in Node.
      makeContext(sandbox: AnyObject | symbol, ...rest: unknown[]) {
        let context = sandbox as AnyObject;
        if (typeof sandbox === 'symbol') {
          context = globalProxy(Object.create(null));
          globalProxies.set(context, context);
        }
        Object.defineProperty(context, contextSymbol, { value: context, configurable: true });
        context[hostDefinedOption] = rest[5];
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

  /** package.json as node_modules.cc serializes it: [name, main, type, imports, exports, path]. */
  const packageCache = new Map<string, unknown[] | undefined>();
  const readPackage = (path: string, base?: string, specifier?: string): unknown[] | undefined => {
    if (packageCache.has(path)) return packageCache.get(path);
    const text = readText(rt.sys, path);
    let out: unknown[] | undefined;
    if (text !== null) {
      let json: AnyObject;
      try {
        json = JSON.parse(text);
      } catch (err) {
        const { ERR_INVALID_PACKAGE_CONFIG } = rt.require('internal/errors').codes;
        throw new ERR_INVALID_PACKAGE_CONFIG(path, base && specifier ? `"${specifier}" from ${base}` : undefined, (err as Error).message);
      }
      const field = (v: unknown): string | null => (v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));
      out = [
        typeof json.name === 'string' ? json.name : undefined,
        typeof json.main === 'string' ? json.main : undefined,
        json.type === 'module' || json.type === 'commonjs' ? json.type : 'none',
        field(json.imports),
        field(json.exports),
        path,
      ];
    }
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

  return { contextify, modules, module_wrap: () => createModuleWrapBinding(rt), cjs_lexer: () => ({ parse: cjsExports }) };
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
  const literal = /module\.exports\s*=\s*\{([^{}]*)\}/.exec(source);
  if (literal) {
    for (const part of literal[1].split(',')) {
      const key = /^\s*(?:\.\.\.\s*require\(\s*(?:'([^']+)'|"([^"]+)")\s*\)|([A-Za-z_$][\w$]*)|'([^']+)'|"([^"]+)")/.exec(part);
      if (!key) continue;
      if (key[1] || key[2]) reexports.push(key[1] ?? key[2]);
      else names.add(key[3] ?? key[4] ?? key[5]);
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
