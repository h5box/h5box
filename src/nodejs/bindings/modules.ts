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
import { utf8Decode } from './buffer.ts';
import { concat } from './core.ts';
import { createModuleWrapBinding } from './esm.ts';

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

/** File `path` as text, or null when it cannot be opened. */
function readText(sys: Sys, path: string): string | null {
  const fd = sys.n(K.openat, A.AT_FDCWD, path, A.O_RDONLY | A.O_CLOEXEC, 0);
  if (fd < 0) return null;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const d = sys.call(K.read, fd, 1 << 20);
    if (!(d instanceof Uint8Array) || d.length === 0) break;
    chunks.push(d);
  }
  sys.call(K.close, fd);
  return utf8Decode(concat(chunks));
}

/** What the image's stand-ins for native npm packages need from the runtime (see imageStandins). */
export interface ImageStandins {
  /** NAME=value: the variables every process gets unless its environment has them. */
  env: string[];
  /** Files in node_modules, by path below it ("rollup/dist/native.js"), that get the stand-in's exports when they throw. */
  files: Set<string>;
  /** The stand-ins' code, whose file() gives those exports. */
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

export function createModuleBindings(rt: Runtime): Record<string, () => Binding> {
  const compile = (code: string, filename: string): unknown => indirectEval(`${code}\n//# sourceURL=${filename}`);
  /** Source with its dynamic import() calls going to the box's loader (esm.ts). */
  const imports = (code: string, referrer: string, symbol?: unknown): string =>
    rt.binding('module_wrap').rewriteDynamicImport(code, referrer, symbol);

  /**
   * A file the image has a stand-in for (a native binding's loader that throws on a platform it does not know)
   * runs as it is, in a function of its own; if it throws, its module gets the stand-in's exports instead.
   */
  const withStandin = (code: string, filename: string): string => {
    const at = filename.lastIndexOf('/node_modules/');
    if (at < 0) return code;
    const { files, shared } = imageStandins(rt.sys, rt.execPath);
    const name = filename.slice(at + '/node_modules/'.length);
    if (!files.has(name)) return code;
    const standin = `require(${JSON.stringify(shared)}).file(${JSON.stringify(name)}, module, error)`;
    return `try { (function () {${code}\n}).call(this); } catch (error) { module.exports = ${standin}; }`;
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
        const code = imports(this.code, this.filename, this[hostDefinedOption]);
        if (sandbox === null || sandbox === undefined) return compile(code, this.filename);
        // `this` at the top of the script is the context's global object, as in Node (jsdom takes its window so).
        return evalInScope.call(sandbox, sandbox, `${code}\n//# sourceURL=${this.filename}`);
      }
      createCachedData(): Uint8Array {
        return new Uint8Array(0);
      }
    }
    return {
      ContextifyScript,
      compileFunctionForCJSLoader(content: string, filename: string, _isSeaMain: boolean, shouldDetectModule: boolean) {
        let fn: unknown;
        try {
          fn = compile(`${CJS_WRAPPER}${withStandin(imports(stripHashbang(content), filename), filename)}\n})`, filename);
        } catch (err) {
          if (shouldDetectModule && err instanceof SyntaxError && isModuleSyntax(content)) {
            return { cachedDataRejected: false, sourceMapURL: undefined, sourceURL: undefined, function: undefined, canParseAsESM: true };
          }
          throw err;
        }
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
      // A "context" is the sandbox object itself, marked; code runs in a `with` scope over it.
      makeContext(sandbox: AnyObject | symbol, ...rest: unknown[]) {
        const context = typeof sandbox === 'symbol' ? Object.create(null) : sandbox;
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
      if (!dir.endsWith('/node_modules')) {
        const found = readPackage(`${dir}/package.json`);
        if (found) return found;
      }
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
