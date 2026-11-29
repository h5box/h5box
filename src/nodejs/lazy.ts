// The runtime's own modules that Node's start-up does not use (LAZY_MODULES):
// tools/nodejs/build.mjs bundles them apart from the program, with what only
// they import, as CommonJS modules in the data after it (lib.ts), and each is
// compiled when first required, through the same compile as the program and
// Node's builtins (the Node host keeps their code too). What they import of
// the program's own modules they get from H5BOX_MAIN_MODULES, which the build
// fills in: one instance of each module per thread.

import type { ScriptContext } from '../runtime/script.ts';
import { libModules } from './lib.ts';

/**
 * The modules, by name: under src/nodejs. A test checks that neither a process nor a new thread loads one as it
 * starts (tests/integration/nodejs-workers.test.ts); the build fails where the program imports one itself.
 */
export const LAZY_MODULES = {
  blocklist: 'bindings/blocklist.ts',
  cares: 'bindings/cares.ts',
  crypto: 'bindings/crypto.ts',
  http2: 'bindings/http2.ts',
  http_parser: 'bindings/http_parser.ts',
  js_stream: 'bindings/js_stream.ts',
  sqlite: 'bindings/sqlite.ts',
  tls: 'bindings/tls.ts',
  udp: 'bindings/udp.ts',
  wasi: 'bindings/wasi.ts',
  webstorage: 'bindings/webstorage.ts',
  zlib: 'bindings/zlib.ts',
} as const;

/**
 * Modules that lazy ones import and that read the start-up's globals when they are evaluated: the program evaluates
 * them as it starts, as before the split. @noble/hashes keeps the host's Web Crypto (`globalThis.crypto`), which Node's
 * getter replaces once it starts, and whose first read loads the crypto binding itself.
 */
export const START_MODULES = ['@noble/hashes/crypto'] as const;

/** What a lazy module requires of the program's own modules: this prefix and the module's path (build.mjs). */
export const MAIN_MODULE = 'h5box-main:';
/** The program's modules that lazy ones import, by path: given by the build. */
declare const H5BOX_MAIN_MODULES: Readonly<Record<string, object>>;

interface Module {
  exports: object;
}

const loaded: Record<string, Module> = Object.create(null);
let compile: ScriptContext['compile'] | null = null;

/** How the modules are compiled: the executable's own compile (ScriptContext.compile). */
export function compileModulesWith(c: ScriptContext['compile']): void {
  compile = c;
}

/** `specifier` as a bundled lazy module requires it: "./<name>.js" for one in the data, else one of the program's. */
function requireModule(specifier: string): object {
  if (specifier.startsWith(MAIN_MODULE)) return H5BOX_MAIN_MODULES[specifier.slice(MAIN_MODULE.length)];
  const name = specifier.slice(2, -3);
  let module = loaded[name];
  if (!module) {
    const source = libModules[name];
    if (source === undefined || !compile) throw new Error(`the runtime has no module ${name}`);
    module = loaded[name] = { exports: {} };
    // As the program is named h5box:node (tools/nodejs/build.mjs): frames of the runtime's own code.
    const run = compile('module, exports, require', `${source}//# sourceURL=h5box:node/${name}\n`) as (m: Module, e: object, r: typeof requireModule) => void;
    run(module, module.exports, requireModule);
  }
  return module.exports;
}

/** A lazy module's exports, compiled the first time; `T` is its type (`typeof import(...)`). */
export function lazy<T>(name: keyof typeof LAZY_MODULES): T {
  return requireModule(`./${name}.js`) as T;
}
