// ES modules without V8's module API: the module_wrap binding over a source
// transform. JavaScript cannot create a module record from source text and
// link it to other records, so each module is rewritten (with acorn, Node's
// own copy) into a function that receives its dependencies' namespace
// objects, defines getters for its exports, and is called in dependency
// order. Node's lib/ ESM loader (resolution, formats, CommonJS interop,
// require(esm), import.meta, the main entry) drives it as it drives V8.
//
// Imported names are live bindings: every reference to one (scope analysis
// leaves alone the names a nested scope declares again) becomes a read of the
// exporting module's namespace, whose getters read the exporter's variables,
// so cycles see values as they change, and a binding read before its module
// ran throws as V8's would. Differences from real modules: strict mode is
// enforced by a directive; the body is a function, so `this` is undefined
// but function-scoped names are not visible to indirect eval.
//
// Dynamic import() is also rewritten, in every compiled source (CommonJS
// and scripts too): otherwise the engine's own loader would resolve it, which
// under a Node.js host is the host's. `import(x)` becomes
// `__h5box_import(referrer, n, x)`, a global function that hands the request
// to Node's loader with the referrer's host-defined option n.

import { K } from '../../shared/kcalls.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { applyEdits, sortEdits, type Edit } from '../edits.ts';
import { createAwaitCache, DYNAMIC_EVAL_TAIL, DYNAMIC_IMPORT_HEAD, type CachedEdit } from './awaitcache.ts';
import { awaitEdits, MAY_AWAIT } from './awaits.ts';
import { utf8Encode } from './buffer.ts';
import { pausable } from './inspector.ts';
import { imageStandins, standinFileKey } from './modules.ts';

const kUninstantiated = 0;
const kInstantiating = 1;
const kInstantiated = 2;
const kEvaluating = 3;
const kEvaluated = 4;
const kErrored = 5;
// Import phases: source < defer < evaluation (module_job.js links from defer on).
const kEvaluationPhase = 3;

/** What the transform found in a module. */
interface ModuleShape {
  body: string;
  requests: { specifier: string; attributes: Record<string, string>; phase: number }[];
  /** Names this module binds from each request: [requestIndex, importedName][] per local name. */
  imports: { request: number; name: string }[];
  /** export name -> local expression (a getter body). */
  locals: Map<string, string>;
  /** export name -> [request, imported name] for `export { x } from`. */
  indirect: Map<string, [number, string]>;
  /** Requests of `export * from`. */
  stars: number[];
  hasTopLevelAwait: boolean;
}

const DYNAMIC_IMPORT = /\bimport\s*\(/;
export const IMPORT_HOOK = '__h5box_import';
/** A direct eval's code: `eval(x)` becomes `eval(__h5box_eval(x, referrer, option))`, still a direct eval. */
const DIRECT_EVAL = /\beval(?:\s|\)|\/\*[\s\S]*?\*\/)*\(/;
/** The word eval, or an escaped e, v, a or l that may spell it (`\\u0065val`, `ev\\u{61}l`). */
const HAS_EVAL = /\beval\b|\\u(?:00|\{0*)(?:6[15cC]|76)/;
const EVAL_HOOK = '__h5box_eval';
export const INDIRECT_EVAL_HOOK = '__h5box_ie';

/** The file of the code that called `fn` (V8's stack trace API, or src/nodejs/stack.ts's; undefined where frames have no file). */
export function callerFile(fn: Function): string | undefined {
  const { prepareStackTrace, stackTraceLimit } = Error as unknown as AnyObject;
  try {
    Object.assign(Error, { stackTraceLimit: 1, prepareStackTrace: (_: unknown, sites: AnyObject[]) => sites[0] });
    const holder: { stack?: AnyObject } = {};
    Error.captureStackTrace?.(holder, fn);
    const site = holder.stack;
    return (typeof site === 'object' && (site.getScriptNameOrSourceURL?.() || site.getFileName?.())) || undefined;
  } finally {
    Object.assign(Error, { prepareStackTrace, stackTraceLimit });
  }
}

export function createModuleWrapBinding(
  rt: Runtime,
  evalInContext?: (context: AnyObject, code: string) => unknown,
): Binding {
  let importDynamically: ((symbol: unknown, specifier: string, phase: number, attributes: AnyObject, referrer: string) => Promise<unknown>) | null = null;
  let initImportMeta: ((symbol: unknown, meta: AnyObject, wrap: ModuleWrap) => void) | null = null;
  /** Makes a module's import.meta.resolve from its URL (lib/ registers it with the cascaded loader). */
  let importMetaResolve: ((url: string) => (specifier: string, parentURL?: string) => string) | null = null;
  let acornMod: AnyObject | null = null;
  const acorn = (): AnyObject => {
    if (!acornMod) {
      acornMod = rt.require('internal/deps/acorn/acorn/dist/acorn');
      for (const C of [acornMod!.Parser, acornMod!.Node, acornMod!.Token, acornMod!.TokenType]) {
        if (C?.prototype) Object.setPrototypeOf(C.prototype, null);
      }
    }
    return acornMod!;
  };
  /**
   * The image's npm, whose awaits are not rewritten: it runs no program code in its process, so no frame
   * (asynccontext.ts) can matter to it, and it starts faster (docs/node-async-context.md).
   */
  const npmDir = `${rt.execPath.replace(/\/[^/]*\/[^/]*$/, '')}/lib/node_modules/npm/`;
  const awaitCache = createAwaitCache(rt.sys, rt.execPath, () => rt.binding('credentials').getTempDir());
  const rewriteCache = createRewriteCache();
  let lastMovedFile: string | undefined;
  let lastMovedHit: RewriteCacheEntry | null = null;
  const walk = (): AnyObject => rt.require('internal/deps/acorn/acorn-walk/dist/walk');
  /** Host-defined options (symbols) by number, for the rewritten import() calls. */
  const options: unknown[] = [];
  const optionIndex = (symbol: unknown): number => {
    let i = options.indexOf(symbol);
    if (i < 0) i = options.push(symbol) - 1;
    return i;
  };
  Object.defineProperty(globalThis, IMPORT_HOOK, {
    value: (referrer: string, option: number, specifier: unknown, opts?: AnyObject) => {
      try {
        return importDynamically!(options[option], String(specifier), kEvaluationPhase, opts?.with ?? Object.create(null), referrer);
      } catch (err) {
        return Promise.reject(err);
      }
    },
  });
  // The code a direct eval runs, rewritten as the calling script is (its import() calls against the same
  // referrer, as V8 gives eval code its caller's host-defined options; its awaits; whether it runs in a vm
  // context), with its own sourceURL.
  Object.defineProperty(globalThis, EVAL_HOOK, {
    value: (code: unknown, referrer: string | undefined, option: number, inVm = 0): unknown =>
      typeof code === 'string' ? rewriteScript(code, referrer, options[option], /.*\/\/[#@] sourceURL=(\S+)/s.exec(code)?.[1], inVm !== 0) : code,
  });

  /**
   * A script's or CommonJS module's source with its import() calls, direct evals (and vm indirect evals) and awaits
   * rewritten; `file` (its sourceURL) gets its moved columns noted (edits.ts).
   */
  function rewriteScript(src: string, referrer: string | undefined, symbol: unknown, file?: string, inVm = false): string {
    const mayImportOrEval = DYNAMIC_IMPORT.test(src) || (inVm ? HAS_EVAL.test(src) : DIRECT_EVAL.test(src));
    const awaits = !file?.startsWith(npmDir) && MAY_AWAIT.test(src);
    if (!mayImportOrEval && !awaits) {
      if (file !== undefined) (lastMovedFile = undefined), (lastMovedHit = null);
      return applyEdits(src, [], '', file);
    }
    const optSym = symbol ?? rt.symbols.vm_dynamic_import_default_internal;
    const opt = mayImportOrEval ? optionIndex(optSym) : -1;
    const hit = rewriteCache.get(src, inVm, awaits, opt, referrer);
    if (hit) {
      if (file === undefined) return hit.out;
      if (hit.edits.length === 0) {
        (lastMovedFile = undefined), (lastMovedHit = null);
        return applyEdits(src, [], '', file);
      }
      if (lastMovedFile === file && lastMovedHit === hit) return hit.out;
      lastMovedFile = file;
      lastMovedHit = hit;
      return applyEdits(src, hit.edits, '', file, true);
    }
    const imports = mayImportOrEval && (!inVm || DYNAMIC_IMPORT.test(src) || mayContainCodeEval(src));
    if (!imports && !awaits) {
      rewriteCache.set(src, { inVm, awaits, opt, referrer, edits: [], out: src });
      if (file !== undefined) (lastMovedFile = undefined), (lastMovedHit = null);
      return applyEdits(src, [], '', file);
    }
    const mode = (awaits ? 1 : 0) | (imports ? 2 : 0) | (inVm ? 4 : 0);
    // Persistent edit cache (awaits + import()/eval templates): skips loading acorn and parsing multi-MB bundles.
    const cached = awaitCache.get(src, mode);
    if (cached) {
      const materialized = materializeEdits(cached, referrer, optSym, inVm);
      const out = applyEdits(src, materialized, '', file, true);
      const entry = rewriteCache.set(src, { inVm, awaits, opt, referrer, edits: materialized, out });
      if (file !== undefined) (lastMovedFile = entry ? file : undefined), (lastMovedHit = entry);
      return out;
    }
    let ast: AnyObject;
    try {
      ast = acorn().parse(src, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
    } catch {
      if (file !== undefined) (lastMovedFile = undefined), (lastMovedHit = null);
      return applyEdits(src, [], '', file); // The engine reports the syntax error.
    }
    const edits: CachedEdit[] = imports ? scriptImportEdits(ast, inVm) : [];
    const templates: CachedEdit[] = awaits ? [...edits, ...awaitEdits(src, ast, walk())] : edits;
    if (templates.length > 1) sortEdits(templates);
    awaitCache.set(src, templates, mode);
    const materialized = materializeEdits(templates, referrer, optSym, inVm);
    const out = applyEdits(src, materialized, '', file, true);
    const entry = rewriteCache.set(src, { inVm, awaits, opt, referrer, edits: materialized, out });
    if (file !== undefined) (lastMovedFile = entry ? file : undefined), (lastMovedHit = entry);
    return out;
  }

  /**
   * Bare specifiers the loader cannot find get a last try in Node's global
   * folder, $PREFIX/lib/node, where require() looks last: an import, or
   * import.meta.resolve, of a package there (the image's stand-ins for native
   * packages, see src/nodejs/standins.cjs; TypeScript 7 finds its compiler
   * with import.meta.resolve) resolves as require() would resolve it.
   */
  function lookInGlobalFolder(loader: AnyObject): void {
    const resolveSync = loader.resolveSync;
    const folder = `${rt.execPath.replace(/\/[^/]*\/[^/]*$/, '')}/lib/node`;
    loader.resolveSync = function (this: unknown, parentURL: unknown, request: AnyObject, ...rest: unknown[]) {
      try {
        return resolveSync.call(this, parentURL, request, ...rest);
      } catch (err) {
        const name = /^(?:@[^/.][^/]*\/)?[^/.@][^/]*/.exec(String(request?.specifier ?? ''))?.[0];
        if ((err as AnyObject)?.code !== 'ERR_MODULE_NOT_FOUND' || !name || !rt.require('fs').existsSync(`${folder}/${name}/package.json`)) throw err;
        const file = rt.require('module').createRequire(`${folder}/`).resolve(request.specifier);
        return { __proto__: null, url: rt.require('url').pathToFileURL(file).href, format: undefined };
      }
    };
  }

  // `new Function('p', 'return import(p)')` (TypeScript's way to keep an import() in CommonJS output, used by
  // config loaders) would reach the engine's loader as well: Function compiles the body, rewritten as scripts
  // are, against the file of its caller (the function's active script, as the specification has it).
  // A direct eval's code goes through EVAL_HOOK instead.
  const NativeFunction = Function;
  const BoxFunction = function Function(this: unknown, ...args: unknown[]) {
    const body = args.length ? String(args[args.length - 1]) : '';
    if (DYNAMIC_IMPORT.test(body) || MAY_AWAIT.test(body)) args[args.length - 1] = rewriteScript(body, callerFile(BoxFunction), undefined);
    return Reflect.construct(NativeFunction, args, new.target ?? NativeFunction);
  };
  Object.defineProperty(BoxFunction, 'prototype', { value: NativeFunction.prototype, writable: false });
  Object.defineProperty(BoxFunction, 'toString', { value: () => 'function Function() { [native code] }' });
  Object.defineProperty(NativeFunction.prototype, 'constructor', { value: BoxFunction });
  Object.defineProperty(globalThis, 'Function', { value: BoxFunction });

  const attributesOf = (node: AnyObject): Record<string, string> => {
    const out: Record<string, string> = Object.create(null);
    for (const a of node.attributes ?? []) out[a.key.name ?? a.key.value] = a.value.value;
    return Object.freeze(out);
  };

  /** Rewrites the dynamic import() calls in `ast` (and import.meta, for a module), direct evals' code, and vm indirect evals. */
  const importEdits = (ast: AnyObject, referrer: string | undefined, symbol: unknown, inVm = false): Edit[] => {
    const edits: Edit[] = [];
    const where = `${JSON.stringify(referrer)}, ${optionIndex(symbol)}`;
    const evalTail = inVm ? `, ${where}, 1)` : `, ${where})`;
    walk().full(ast, (n: AnyObject) => {
      if (n.type === 'ImportExpression') edits.push({ start: n.start, end: n.source.start, text: `${IMPORT_HOOK}(${where}, ` });
      if (n.type === 'MetaProperty' && n.meta.name === 'import') edits.push({ start: n.start, end: n.end, text: '__h5box_meta()' });
      const code =
        n.type === 'CallExpression' && !n.optional && n.callee.type === 'Identifier' && n.callee.name === 'eval' ? n.arguments[0] : null;
      if (code && code.type !== 'SpreadElement') {
        edits.push(
          { start: code.start, end: code.start, text: `${EVAL_HOOK}(`, order: 1 },
          { start: code.end, end: code.end, text: evalTail, order: -(n.start + 1) },
        );
      }
    });
    if (inVm) indirectEvalEdits(ast, edits);
    return edits;
  };

  /** Like importEdits for scripts/CommonJS, emitting referrer/option-independent placeholders suitable for persistent caching. */
  const scriptImportEdits = (ast: AnyObject, inVm: boolean): CachedEdit[] => {
    const edits: CachedEdit[] = [];
    walk().full(ast, (n: AnyObject) => {
      if (n.type === 'ImportExpression') edits.push({ start: n.start, end: n.source.start, text: '', dynamic: DYNAMIC_IMPORT_HEAD });
      const code =
        n.type === 'CallExpression' && !n.optional && n.callee.type === 'Identifier' && n.callee.name === 'eval' ? n.arguments[0] : null;
      if (code && code.type !== 'SpreadElement') {
        edits.push(
          { start: code.start, end: code.start, text: `${EVAL_HOOK}(`, order: 1 },
          { start: code.end, end: code.end, text: '', dynamic: DYNAMIC_EVAL_TAIL, order: -(n.start + 1) },
        );
      }
    });
    if (inVm) indirectEvalEdits(ast, edits);
    return edits;
  };

  /** Materializes cached placeholder edits with the caller's `(referrer, optionIndex)` in the current process. */
  const materializeEdits = (templates: CachedEdit[], referrer: string | undefined, symbol: unknown, inVm: boolean): Edit[] => {
    let importHead: string | undefined;
    let evalTail: string | undefined;
    let out: Edit[] | null = null;
    for (let i = 0; i < templates.length; i++) {
      const e = templates[i];
      if (!e.dynamic) continue;
      if (!out) {
        const where = `${JSON.stringify(referrer)}, ${optionIndex(symbol)}`;
        importHead = `${IMPORT_HOOK}(${where}, `;
        evalTail = inVm ? `, ${where}, 1)` : `, ${where})`;
        out = templates.slice();
      }
      out[i] = { start: e.start, end: e.end, text: e.dynamic === DYNAMIC_IMPORT_HEAD ? importHead! : evalTail!, order: e.order };
    }
    return out ?? templates;
  };

  function transform(src: string, url: string, symbol: unknown, inVm = false): ModuleShape {
    let ast: AnyObject;
    try {
      ast = acorn().parse(src, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true, locations: false });
    } catch (err) {
      if (err instanceof SyntaxError) {
        const ae = err as SyntaxError & { pos?: number; loc?: { line: number; column: number } };
        if (ae.pos === src.length && ae.message.startsWith('Unexpected token')) {
          ae.message = 'Unexpected end of input';
        }
        const line = ae.loc?.line ?? 1;
        const col = ae.loc?.column ?? 0;
        const srcLine = src.split(/\r?\n/)[line - 1] ?? '';
        (ae as unknown as AnyObject)[rt.privateSymbols.arrow_message_private_symbol] = `${url}:${line}\n${srcLine}\n${' '.repeat(Math.max(0, col))}^\n`;
      }
      throw err;
    }
    const requests: ModuleShape['requests'] = [];
    const requestIndex = (specifier: string, attributes: Record<string, string>): number => {
      let i = requests.findIndex((r) => r.specifier === specifier && JSON.stringify(r.attributes) === JSON.stringify(attributes));
      if (i < 0) i = requests.push({ specifier, attributes, phase: kEvaluationPhase }) - 1;
      return i;
    };
    const edits: Edit[] = importEdits(ast, url, symbol, inVm);
    /** Locals that the module's top-level awaits need (bindings/awaits.ts), declared in its prologue. */
    const awaitLocals = new Set<string>();
    edits.push(...awaitEdits(src, ast, walk(), awaitLocals, '__h5box_tla'));
    const head: string[] = [];
    /** Imported local name -> the namespace read that replaces it. */
    const live = new Map<string, string>();
    const imports: ModuleShape['imports'] = [];
    const locals = new Map<string, string>();
    const indirect = new Map<string, [number, string]>();
    const stars: number[] = [];
    const nameOf = (n: AnyObject): string => n.name ?? n.value;
    const declared = (decl: AnyObject): string[] => {
      if (decl.type === 'VariableDeclaration') {
        const names: string[] = [];
        for (const d of decl.declarations) collectPattern(d.id, names);
        return names;
      }
      return [decl.id.name];
    };
    for (const node of ast.body as AnyObject[]) {
      switch (node.type) {
        case 'ImportDeclaration': {
          const r = requestIndex(node.source.value, attributesOf(node));
          for (const s of node.specifiers) {
            if (s.type === 'ImportNamespaceSpecifier') head.push(`const ${s.local.name} = __h5box_deps[${r}];`);
            else {
              const name = s.type === 'ImportDefaultSpecifier' ? 'default' : nameOf(s.imported);
              live.set(s.local.name, `__h5box_deps[${r}][${JSON.stringify(name)}]`);
              imports.push({ request: r, name });
            }
          }
          edits.push({ start: node.start, end: node.end, text: '' });
          break;
        }
        case 'ExportNamedDeclaration': {
          if (node.declaration) {
            for (const name of declared(node.declaration)) locals.set(name, name);
            edits.push({ start: node.start, end: node.declaration.start, text: '' });
          } else if (node.source) {
            const r = requestIndex(node.source.value, attributesOf(node));
            for (const s of node.specifiers) {
              const name = nameOf(s.local);
              indirect.set(nameOf(s.exported), [r, name]);
              if (name !== '*') imports.push({ request: r, name });
            }
            edits.push({ start: node.start, end: node.end, text: '' });
          } else {
            for (const s of node.specifiers) locals.set(nameOf(s.exported), s.local.name);
            edits.push({ start: node.start, end: node.end, text: '' });
          }
          break;
        }
        case 'ExportDefaultDeclaration': {
          const d = node.declaration;
          if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) {
            locals.set('default', d.id.name);
            edits.push({ start: node.start, end: d.start, text: '' });
          } else if (d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') {
            // Anonymous: its name is "default", and a function is hoisted.
            locals.set('default', '__h5box_default');
            const keyword = d.type === 'FunctionDeclaration' ? 'var' : 'const';
            edits.push({ start: node.start, end: d.start, text: `${keyword} __h5box_default = { default: ` });
            edits.push({ start: d.end, end: d.end, text: ' }.default;' });
          } else {
            locals.set('default', '__h5box_default');
            edits.push({ start: node.start, end: d.start, text: 'const __h5box_default = (' });
            edits.push({ start: d.end, end: node.end, text: ');' });
          }
          break;
        }
        case 'ExportAllDeclaration': {
          const r = requestIndex(node.source.value, attributesOf(node));
          if (node.exported) indirect.set(nameOf(node.exported), [r, '*']);
          else stars.push(r);
          edits.push({ start: node.start, end: node.end, text: '' });
          break;
        }
        default:
          break;
      }
    }
    let hasTopLevelAwait = false;
    walk().recursive(ast, null, {
      Function() {},
      AwaitExpression() {
        hasTopLevelAwait = true;
      },
      ForOfStatement(n: AnyObject, _s: unknown, c: (n: AnyObject) => void) {
        if (n.await) hasTopLevelAwait = true;
        c(n.right);
        c(n.body);
      },
    });
    liveImports(ast, live, edits);
    const getters = [...locals].map(([name, local]) => `${JSON.stringify(name)}: () => ${live.get(local) ?? local}`).join(', ');
    // The module stops after its prologue: when its graph is linked, so that its function
    // declarations are there (and its let, const and class in their dead zone) for a cycle.
    const awaitDecl = awaitLocals.size ? `let ${[...awaitLocals].join(', ')};` : '';
    const prologue = `'use strict';${awaitDecl}${head.join('')}__h5box_export({${getters}});yield;`;
    const body = `${applyEdits(src.startsWith('#!') ? `//${src.slice(2)}` : src, edits, prologue, url)}\n//# sourceURL=${url}`;
    if (lastMovedFile === url) (lastMovedFile = undefined), (lastMovedHit = null);
    return { body, requests, imports, locals, indirect, stars, hasTopLevelAwait };
  }

  interface ResolvedExport {
    mod: ModuleWrap;
    name: string;
    get: () => unknown;
  }

  const pendingTlaModules = new Set<ModuleWrap>();
  const formatOffset = (src: string, pos: number): { line: number; col: number; text: string } => {
    let line = 1;
    let lineStart = 0;
    for (let i = 0; i < pos && i < src.length; i++) {
      if (src.charCodeAt(i) === 10) {
        line++;
        lineStart = i + 1;
      }
    }
    let lineEnd = src.indexOf('\n', lineStart);
    if (lineEnd < 0) lineEnd = src.length;
    if (lineEnd > lineStart && src.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    return { line, col: pos - lineStart, text: src.slice(lineStart, lineEnd) };
  };
  rt.reportUnsettledTopLevelAwait = () => {
    pendingTlaModules.forEach((m) => {
      if (m.pendingTla < 0 || m.sourceText === null) return;
      const { line, col, text } = formatOffset(m.sourceText, m.pendingTla);
      const msg = `Warning: Detected unsettled top-level await at ${m.url}:${line}\n${text}\n${' '.repeat(Math.max(0, col))}^\n`;
      rt.sys.call(K.write, 2, utf8Encode(msg));
    });
  };

  class ModuleWrap {
    [key: string | symbol]: any;
    readonly url: string;
    private readonly context: AnyObject | undefined;
    private readonly hdo: unknown;
    private readonly defaultMeta: boolean;
    private meta: AnyObject | null = null;
    private status = kUninstantiated;
    private error: unknown = undefined;
    private readonly shape: ModuleShape | null;
    private run: ((...args: unknown[]) => Generator | AsyncGenerator) | null = null;
    /** The module's body, run up to its prologue at instantiation. */
    private generator: Generator | AsyncGenerator | null = null;
    private readonly syntheticNames: string[] | null = null;
    private readonly steps: (() => void) | null = null;
    private readonly values = new Map<string, () => unknown>();
    private deps: ModuleWrap[] = [];
    private linked = false;
    private namespace: AnyObject | null = null;
    private evaluation: Promise<void> | null = null;
    readonly hasTopLevelAwait: boolean;
    sourceText: string | null = null;
    pendingTla = -1;
    readonly cachedDataRejected = false;
    sourceMapURL: string | undefined;
    sourceURL: string | undefined;

    constructor(url: string, context: unknown, source: string | string[], stepsOrLine?: unknown, _col?: unknown, hostDefinedOption?: unknown) {
      this.url = url;
      this.context = context !== undefined && context !== null ? (context as AnyObject) : undefined;
      const isDefaultHdo =
        hostDefinedOption === rt.symbols.source_text_module_default_hdo ||
        hostDefinedOption === rt.symbols.embedder_module_hdo;
      const hdo = typeof hostDefinedOption === 'symbol' ? hostDefinedOption : Symbol(url);
      this.hdo = hdo;
      this.defaultMeta = isDefaultHdo;
      Object.defineProperty(this, rt.privateSymbols.host_defined_option_symbol, { value: hdo, configurable: true, writable: true, enumerable: false });
      if (Array.isArray(source)) {
        this.shape = null;
        this.syntheticNames = source;
        this.steps = stepsOrLine as () => void;
        this.hasTopLevelAwait = false;
        this.linked = true;
        return;
      }
      if (url.startsWith('file:')) {
        const filename = decodeURIComponent(new rt.host.URL(url).pathname);
        const { files, shared } = imageStandins(rt.sys, rt.execPath);
        const key = standinFileKey(rt.sys, filename, files);
        if (key) {
          const replacement = rt.require('module').createRequire(shared)(shared).esm?.(key, filename);
          if (typeof replacement === 'string') source = replacement;
        }
      }
      this.shape = transform(source, url, hdo, Boolean(this.context && HAS_EVAL.test(source) && mayContainCodeEval(source)));
      this.hasTopLevelAwait = this.shape.hasTopLevelAwait;
      if (this.hasTopLevelAwait) this.sourceText = source;
      this.sourceMapURL = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(source)?.[1];
      const kind = this.hasTopLevelAwait ? 'async function*' : 'function*';
      const compile = (body: string) => {
        const expr = `(${kind} (__h5box_deps, __h5box_export, __h5box_meta, __h5box_tla) {${body}\n})`;
        return (this.context && evalInContext ? evalInContext(this.context, expr) : (0, eval)(expr)) as (...args: unknown[]) => Generator | AsyncGenerator;
      };
      this.run = compile(this.shape.body);
      // The main module may pause on its first line (inspector.ts): a debugger statement after the prologue's yield.
      if (rt.options['--inspect-brk']) {
        const { body } = this.shape;
        pausable.set(this, () => ((this.run = compile(body.replace('yield;', 'yield;debugger;'))), this.instantiate));
      }
    }

    getModuleRequests(): ModuleShape['requests'] {
      return this.shape ? this.shape.requests : [];
    }

    createCachedData(): Uint8Array {
      return new Uint8Array(0);
    }

    link(modules: ArrayLike<ModuleWrap>): void {
      const list = Array.from(modules);
      if (this.shape) {
        const byKey = new Map<string, { index: number; mod: ModuleWrap }>();
        for (let i = 0; i < this.shape.requests.length; i++) {
          const req = this.shape.requests[i];
          const key = `${req.specifier}\0${JSON.stringify(req.attributes)}`;
          const prev = byKey.get(key);
          if (prev && prev.mod !== list[i]) {
            const Ctor = rt.require('internal/errors').codes.ERR_MODULE_LINK_MISMATCH;
            const msg = `Module request 'ModuleCacheKey(${JSON.stringify(req.specifier)})' at index ${i} must be linked to the same module requested at index ${prev.index}`;
            throw Ctor ? new Ctor(msg) : Object.assign(new Error(msg), { code: 'ERR_MODULE_LINK_MISMATCH' });
          }
          byKey.set(key, { index: i, mod: list[i] });
        }
      }
      this.deps = list;
      this.linked = true;
    }

    /** The names a module exports, star exports included. */
    private exportNames(seen = new Set<ModuleWrap>()): Set<string> {
      if (this.syntheticNames) return new Set(this.syntheticNames);
      const names = new Set<string>([...this.shape!.locals.keys(), ...this.shape!.indirect.keys()]);
      if (seen.has(this)) return names;
      seen.add(this);
      for (const r of this.shape!.stars) {
        const dep = this.deps[r];
        if (!dep) continue;
        for (const n of dep.exportNames(seen)) if (n !== 'default') names.add(n);
      }
      return names;
    }

    /** Where export `name` of this module lives: its origin and getter, or 'ambiguous'. */
    resolveExport(name: string, seen = new Set<ModuleWrap>()): ResolvedExport | 'ambiguous' | null {
      if (seen.has(this)) return null;
      seen.add(this);
      if (this.syntheticNames) {
        return this.syntheticNames.includes(name) ? { mod: this, name, get: () => this.values.get(name)?.() } : null;
      }
      if (this.shape!.locals.has(name)) return { mod: this, name, get: () => this.values.get(name)?.() };
      const ind = this.shape!.indirect.get(name);
      if (ind) {
        const dep = this.deps[ind[0]];
        if (!dep) return null;
        if (ind[1] === '*') return { mod: dep, name: '*', get: () => dep.getNamespace() };
        return dep.resolveExport(ind[1], seen);
      }
      if (name === 'default') return null;
      let star: ResolvedExport | null = null;
      for (const r of this.shape!.stars) {
        const dep = this.deps[r];
        if (!dep) continue;
        const found = dep.resolveExport(name, new Set(seen));
        if (found === 'ambiguous') return 'ambiguous';
        if (found) {
          if (star && (star.mod !== found.mod || star.name !== found.name)) return 'ambiguous';
          star = found;
        }
      }
      return star;
    }

    instantiate(): void {
      if (this.status >= kInstantiated) return;
      const visited = new Set<ModuleWrap>();
      const linkGraph = (m: ModuleWrap): void => {
        if (m.status >= kInstantiating) return;
        if (m.shape && (!m.linked || m.deps.length !== m.shape.requests.length)) {
          const Ctor = rt.require('internal/errors').codes.ERR_VM_MODULE_LINK_FAILURE;
          const msg = `module '${m.url}' is not linked`;
          throw Ctor ? new Ctor(msg) : Object.assign(new Error(msg), { code: 'ERR_VM_MODULE_LINK_FAILURE' });
        }
        m.status = kInstantiating;
        visited.add(m);
        for (const dep of m.deps) linkGraph(dep);
        if (m.shape) {
          for (const imp of m.shape.imports) {
            const dep = m.deps[imp.request];
            const res = dep.resolveExport(imp.name);
            if (res === 'ambiguous') {
              throw new SyntaxError(`The requested module '${m.shape.requests[imp.request].specifier}' contains conflicting star exports for name '${imp.name}'`);
            }
            if (!res) {
              throw new SyntaxError(`The requested module '${m.shape.requests[imp.request].specifier}' does not provide an export named '${imp.name}'`);
            }
          }
          for (const [exp, [reqIdx, impName]] of m.shape.indirect) {
            if (impName === '*') continue;
            const dep = m.deps[reqIdx];
            const res = dep.resolveExport(impName);
            if (res === 'ambiguous') {
              throw new SyntaxError(`The requested module '${m.shape.requests[reqIdx].specifier}' contains conflicting star exports for name '${impName}'`);
            }
            if (!res) {
              throw new SyntaxError(`The requested module '${m.shape.requests[reqIdx].specifier}' does not provide an export named '${impName}'`);
            }
            void exp;
          }
        }
        const ns: AnyObject = Object.create(null);
        for (const name of [...m.exportNames()].sort()) {
          const res = m.resolveExport(name);
          if (res && res !== 'ambiguous') Object.defineProperty(ns, name, { enumerable: true, get: res.get });
        }
        Object.defineProperty(ns, Symbol.toStringTag, { value: 'Module' });
        m.namespace = Object.preventExtensions(ns);
      };
      try {
        linkGraph(this);
        for (const m of visited) m.status = kInstantiated;
        this.startGraph();
      } catch (err) {
        for (const m of visited) {
          m.status = kUninstantiated;
          m.namespace = null;
          m.generator = null;
          m.values.clear();
        }
        throw err;
      }
    }

    get hasAsyncGraph(): boolean {
      if (this.status < kInstantiated) {
        const Ctor = rt.require('internal/errors').codes.ERR_MODULE_NOT_INSTANTIATED;
        throw Ctor ? new Ctor() : Object.assign(new Error('Module is not instantiated'), { code: 'ERR_MODULE_NOT_INSTANTIATED' });
      }
      const seen = new Set<ModuleWrap>();
      const visit = (m: ModuleWrap): boolean => {
        if (seen.has(m)) return false;
        seen.add(m);
        return m.hasTopLevelAwait || m.deps.some(visit);
      };
      return visit(this);
    }

    private getMeta(): AnyObject {
      if (this.meta) return this.meta;
      const meta: AnyObject = Object.create(null);
      if (this.defaultMeta) {
        if (this.url.startsWith('file:')) {
          const filename = decodeURIComponent(new rt.host.URL(this.url).pathname);
          Object.assign(meta, { url: this.url, filename, dirname: filename.replace(/\/[^/]*$/, '') || '/' });
        } else {
          meta.url = this.url;
        }
        // As module_wrap.cc does: the loader that loads modules has registered the initializer.
        if (!importMetaResolve) rt.require('internal/modules/esm/loader').getOrInitializeCascadedLoader();
        if (importMetaResolve) meta.resolve = importMetaResolve(this.url);
      } else {
        initImportMeta?.(this.hdo, meta, this);
      }
      this.meta = meta;
      return meta;
    }

    /**
     * Starts the bodies of the modules of the graph not started yet: each
     * defines its exports and stops (see transform()), before any of them runs.
     */
    private startGraph(seen = new Set<ModuleWrap>()): void {
      if (seen.has(this)) return;
      seen.add(this);
      for (const dep of this.deps) dep.startGraph(seen);
      if (!this.run || this.generator) return;
      const run = this.run;
      this.generator = run(
        this.deps.map((d) => d.getNamespace()),
        (getters: Record<string, () => unknown>) => {
          for (const [name, get] of Object.entries(getters)) this.values.set(name, get);
        },
        () => this.getMeta(),
        (at: number) => {
          this.pendingTla = at;
        },
      );
      void this.generator.next();
    }

    private body(): unknown {
      if (this.steps) {
        this.steps.call(this);
        return undefined;
      }
      const r = this.generator!.next();
      return r instanceof Promise ? r : undefined;
    }

    /** Runs the graph: dependencies first, each module once. */
    private evaluateGraph(): Promise<void> | void {
      if (this.status >= kEvaluating) {
        if (this.status === kErrored) throw this.error;
        return this.evaluation ?? undefined;
      }
      this.status = kEvaluating;
      const done = (): void => {
        pendingTlaModules.delete(this);
        this.pendingTla = -1;
      };
      const fail = (err: unknown): never => {
        done();
        this.status = kErrored;
        this.error = err;
        throw err;
      };
      try {
        const pending: Promise<void>[] = [];
        for (const dep of this.deps) {
          const p = dep.evaluateGraph();
          if (p) pending.push(p);
        }
        const finish = (): Promise<void> | void => {
          if (this.hasTopLevelAwait) pendingTlaModules.add(this);
          const r = this.body();
          if (r instanceof Promise) {
            return r.then(
              () => {
                done();
                this.status = kEvaluated;
              },
              fail,
            );
          }
          done();
          this.status = kEvaluated;
          return undefined;
        };
        if (pending.length === 0) {
          const r = finish();
          if (r) this.evaluation = r;
          return r;
        }
        this.evaluation = Promise.all(pending).then(finish, fail);
        return this.evaluation;
      } catch (err) {
        return fail(err);
      }
    }

    private clearEntryModuleSymbol(): void {
      const sym = rt.privateSymbols.entry_point_module_private_symbol;
      if (Object.prototype.hasOwnProperty.call(globalThis, sym)) {
        delete (globalThis as AnyObject)[sym];
      }
    }

    evaluate(): Promise<void> {
      this.clearEntryModuleSymbol();
      if (this.status === kEvaluated) return Promise.resolve(undefined);
      if (this.status === kErrored) return Promise.reject(this.error);
      try {
        this.getNamespace();
        this.startGraph();
        const r = this.evaluateGraph();
        return r ?? Promise.resolve(undefined);
      } catch (err) {
        return Promise.reject(err);
      }
    }

    evaluateSync(): AnyObject {
      this.clearEntryModuleSymbol();
      if (this.hasAsyncGraph) {
        const { ERR_REQUIRE_ASYNC_MODULE } = rt.require('internal/errors').codes;
        throw new ERR_REQUIRE_ASYNC_MODULE(this.url);
      }
      this.getNamespace();
      this.startGraph();
      this.evaluateGraph();
      return this.getNamespace();
    }

    getNamespace(): AnyObject {
      if (!this.namespace) this.instantiate();
      return this.namespace!;
    }

    getStatus(): number {
      return this.status;
    }

    getError(): unknown {
      return this.error;
    }

    setExport(name: string, value: unknown): void {
      if (!this.syntheticNames || !this.syntheticNames.includes(name)) {
        throw new ReferenceError(`The requested module '${this.url}' does not provide an export named '${name}'`);
      }
      this.values.set(name, () => value);
    }

    getModuleSourceObject(): never {
      throw new Error('Source phase imports are not supported by this runtime');
    }
  }

  return {
    ModuleWrap,
    kUninstantiated,
    kInstantiating,
    kInstantiated,
    kEvaluating,
    kEvaluated,
    kErrored,
    kSourcePhase: 1,
    kEvaluationPhase,
    kDeferPhase: 2,
    setImportModuleDynamicallyCallback(fn: typeof importDynamically) {
      importDynamically = fn;
    },
    setInitializeImportMetaObjectCallback(fn: typeof initImportMeta) {
      initImportMeta = fn;
    },
    setImportMetaResolveInitializer(fn: typeof importMetaResolve) {
      importMetaResolve = fn;
      // lib registers this right after it creates the loader: get it to give it the global folder.
      lookInGlobalFolder(rt.require('internal/modules/esm/loader').getOrInitializeCascadedLoader());
    },
    /**
     * What require() of an ES module with a default export gives (lib calls this unless the module exports
     * __esModule itself): as module_wrap.cc's facade, `export * from 'original'; export { default } from
     * 'original'; export const __esModule = true;`, so code that bundlers compiled to CommonJS finds the default.
     */
    createRequiredModuleFacade(wrap: ModuleWrap) {
      const ns = wrap.getNamespace();
      const facade: AnyObject = Object.create(null);
      for (const name of [...Object.keys(ns), '__esModule'].sort()) {
        const get = name === '__esModule' ? () => true : () => ns[name];
        Object.defineProperty(facade, name, { enumerable: true, get });
      }
      Object.defineProperty(facade, Symbol.toStringTag, { value: 'Module' });
      return Object.preventExtensions(facade);
    },
    throwIfPromiseRejected(promise: unknown) {
      const details = rt.binding('util').getPromiseDetails(promise);
      if (details?.[0] === 2) throw details[1];
    },
    /** A script's or CommonJS module's source with its import() calls, direct evals and awaits rewritten (see above). */
    rewriteDynamicImport: rewriteScript,
  };
}

function collectPattern(p: AnyObject, out: string[]): void {
  switch (p.type) {
    case 'Identifier':
      out.push(p.name);
      break;
    case 'ObjectPattern':
      for (const prop of p.properties) collectPattern(prop.type === 'RestElement' ? prop.argument : prop.value, out);
      break;
    case 'ArrayPattern':
      for (const e of p.elements) if (e) collectPattern(e, out);
      break;
    case 'RestElement':
      collectPattern(p.argument, out);
      break;
    case 'AssignmentPattern':
      collectPattern(p.left, out);
      break;
  }
}

/**
 * Rewrites the references to imported names (`imported`: local name -> the
 * expression that reads it) in a module's AST, leaving alone those a nested
 * scope declares again. Declarations and assignment targets are left as they
 * are: assigning an import is an error anyway.
 */
function liveImports(ast: AnyObject, imported: Map<string, string>, edits: Edit[]): void {
  if (imported.size === 0) return;
  const scopes: Set<string>[] = [];
  const ref = (id: AnyObject, shorthand = false): void => {
    const expr = imported.get(id.name);
    if (!expr || scopes.some((s) => s.has(id.name))) return;
    edits.push({ start: id.start, end: id.end, text: shorthand ? `${id.name}: ${expr}` : expr });
  };
  const bind = (pattern: AnyObject | null, out: Set<string>): void => {
    if (!pattern) return;
    const names: string[] = [];
    collectPattern(pattern, names);
    for (const n of names) out.add(n);
  };
  /** The let, const, class and function declarations of a statement list. */
  const lexical = (statements: AnyObject[], out: Set<string>): Set<string> => {
    for (const st of statements) {
      const d = st.type === 'ExportNamedDeclaration' || st.type === 'ExportDefaultDeclaration' ? st.declaration : st;
      if (d?.type === 'VariableDeclaration' && d.kind !== 'var') for (const v of d.declarations) bind(v.id, out);
      else if ((d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration') && d.id) out.add(d.id.name);
    }
    return out;
  };
  /** The var declarations in a function body, which hoist out of blocks but not out of functions. */
  const vars = (node: unknown, out: Set<string>): void => {
    if (Array.isArray(node)) return node.forEach((n) => vars(n, out));
    if (typeof node !== 'object' || node === null) return;
    const n = node as AnyObject;
    if (typeof n.type !== 'string' || /Function/.test(n.type)) return;
    if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const v of n.declarations) bind(v.id, out);
    for (const key of Object.keys(n)) if (key !== 'type') vars(n[key], out);
  };
  const scoped = (names: Set<string>, fn: () => void): void => {
    scopes.push(names);
    try {
      fn();
    } finally {
      scopes.pop();
    }
  };
  /** A binding pattern: its names are declarations, its defaults and computed keys expressions. */
  const pattern = (p: AnyObject | null): void => {
    if (!p) return;
    if (p.type === 'AssignmentPattern') {
      pattern(p.left);
      walk(p.right);
    } else if (p.type === 'ObjectPattern') {
      for (const prop of p.properties) {
        if (prop.type === 'RestElement') pattern(prop.argument);
        else {
          if (prop.computed) walk(prop.key);
          pattern(prop.value);
        }
      }
    } else if (p.type === 'ArrayPattern') p.elements.forEach(pattern);
    else if (p.type === 'RestElement') pattern(p.argument);
    else if (p.type === 'MemberExpression') walk(p);
  };
  const children = (n: AnyObject): void => {
    for (const key of Object.keys(n)) {
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) typeof c === 'object' && c !== null && typeof c.type === 'string' && walk(c);
      else if (typeof v === 'object' && v !== null && typeof v.type === 'string') walk(v);
    }
  };
  const fn = (n: AnyObject): void => {
    const names = new Set<string>();
    for (const p of n.params) bind(p, names);
    if (n.type === 'FunctionExpression' && n.id) names.add(n.id.name);
    if (n.body.type === 'BlockStatement') {
      vars(n.body.body, names);
      lexical(n.body.body, names);
    }
    scoped(names, () => {
      n.params.forEach(pattern);
      if (n.body.type === 'BlockStatement') n.body.body.forEach(walk);
      else walk(n.body);
    });
  };
  const walk = (n: AnyObject | null): void => {
    if (!n) return;
    switch (n.type) {
      case 'Identifier':
        return ref(n);
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'MetaProperty':
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'ExportNamedDeclaration':
        return walk(n.declaration);
      case 'MemberExpression':
        walk(n.object);
        if (n.computed) walk(n.property);
        return;
      case 'Property':
        if (n.computed) walk(n.key);
        if (n.shorthand && n.value.type === 'Identifier') ref(n.value, true);
        else walk(n.value);
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (n.computed) walk(n.key);
        return walk(n.value);
      case 'LabeledStatement':
        return walk(n.body);
      case 'VariableDeclaration':
        for (const d of n.declarations) {
          pattern(d.id);
          walk(d.init);
        }
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        return fn(n);
      case 'ClassDeclaration':
      case 'ClassExpression':
        walk(n.superClass);
        return scoped(new Set(n.type === 'ClassExpression' && n.id ? [n.id.name] : []), () => walk(n.body));
      case 'CatchClause': {
        const names = new Set<string>();
        bind(n.param, names);
        return scoped(names, () => {
          pattern(n.param);
          walk(n.body);
        });
      }
      case 'BlockStatement':
      case 'StaticBlock':
        return scoped(lexical(n.body, new Set()), () => n.body.forEach(walk));
      case 'SwitchStatement':
        walk(n.discriminant);
        return scoped(lexical(n.cases.flatMap((c: AnyObject) => c.consequent), new Set()), () => n.cases.forEach(walk));
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const head = n.type === 'ForStatement' ? n.init : n.left;
        const names = new Set<string>();
        if (head?.type === 'VariableDeclaration' && head.kind !== 'var') for (const d of head.declarations) bind(d.id, names);
        return scoped(names, () => {
          if (head?.type === 'VariableDeclaration') walk(head);
          else if (n.type === 'ForStatement') walk(head);
          else pattern(head);
          children({ ...n, init: null, left: null });
        });
      }
      case 'AssignmentExpression':
        if (n.left.type === 'Identifier') ref(n.left);
        else pattern(n.left);
        return walk(n.right);
      default:
        return children(n);
    }
  };
  ast.body.forEach(walk);
}

/** Rewrites non-direct-call `eval` identifier reads in a vm-context AST to `__h5box_ie(eval)`. */
function indirectEvalEdits(ast: AnyObject, edits: Edit[]): void {
  const wrapped = `${INDIRECT_EVAL_HOOK}(eval)`;
  let shadowed = 0;
  const isDirectEvalCall = (n: AnyObject): boolean =>
    n.type === 'CallExpression' &&
    !n.optional &&
    n.callee.type === 'Identifier' &&
    n.callee.name === 'eval' &&
    (n.arguments.length === 0 || n.arguments[0].type !== 'SpreadElement');
  const patternBindsEval = (p: AnyObject | null | undefined): boolean => {
    if (!p) return false;
    switch (p.type) {
      case 'Identifier':
        return p.name === 'eval';
      case 'AssignmentPattern':
        return patternBindsEval(p.left);
      case 'RestElement':
        return patternBindsEval(p.argument);
      case 'ArrayPattern':
        return p.elements.some((e: AnyObject | null) => patternBindsEval(e));
      case 'ObjectPattern':
        return p.properties.some((prop: AnyObject) => patternBindsEval(prop.type === 'RestElement' ? prop.argument : prop.value));
      default:
        return false;
    }
  };
  const blockHasLexicalEval = (stmts: AnyObject[]): boolean => {
    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i];
      if (s.type === 'VariableDeclaration' && s.kind !== 'var') {
        if (s.declarations.some((d: AnyObject) => patternBindsEval(d.id))) return true;
      } else if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id?.name === 'eval') {
        return true;
      }
    }
    return false;
  };
  const bodyHasVarEval = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(bodyHasVarEval);
    if (typeof node !== 'object' || node === null) return false;
    const n = node as AnyObject;
    if (typeof n.type !== 'string' || n.type.includes('Function') || n.type === 'StaticBlock') return false;
    if (n.type === 'VariableDeclaration' && n.kind === 'var') {
      return n.declarations.some((d: AnyObject) => patternBindsEval(d.id));
    }
    for (const key of Object.keys(n)) if (key !== 'type' && bodyHasVarEval(n[key])) return true;
    return false;
  };
  const pattern = (p: AnyObject | null): void => {
    if (!p) return;
    if (p.type === 'AssignmentPattern') {
      pattern(p.left);
      walk(p.right);
    } else if (p.type === 'ObjectPattern') {
      for (const prop of p.properties) {
        if (prop.type === 'RestElement') pattern(prop.argument);
        else {
          if (prop.computed) walk(prop.key);
          pattern(prop.value);
        }
      }
    } else if (p.type === 'ArrayPattern') p.elements.forEach(pattern);
    else if (p.type === 'RestElement') pattern(p.argument);
    else if (p.type === 'MemberExpression') walk(p);
  };
  const children = (n: AnyObject): void => {
    for (const key of Object.keys(n)) {
      const v = n[key];
      if (Array.isArray(v)) for (const c of v) typeof c === 'object' && c !== null && typeof c.type === 'string' && walk(c);
      else if (typeof v === 'object' && v !== null && typeof v.type === 'string') walk(v);
    }
  };
  const walk = (n: AnyObject | null): void => {
    if (!n) return;
    switch (n.type) {
      case 'Identifier':
        if (shadowed === 0 && n.name === 'eval') edits.push({ start: n.start, end: n.end, text: wrapped });
        return;
      case 'CallExpression':
        if (!isDirectEvalCall(n)) walk(n.callee);
        for (const a of n.arguments) walk(a);
        return;
      case 'NewExpression':
        // Leave `new eval(...)` untouched so the engine preserves the native `eval is not a constructor` message.
        if (n.callee.type !== 'Identifier' || n.callee.name !== 'eval') walk(n.callee);
        for (const a of n.arguments) walk(a);
        return;
      case 'MemberExpression':
        walk(n.object);
        if (n.computed) walk(n.property);
        return;
      case 'Property':
        if (n.computed) walk(n.key);
        if (shadowed === 0 && n.shorthand && n.value.type === 'Identifier' && n.value.name === 'eval') {
          edits.push({ start: n.value.start, end: n.value.end, text: `eval:${wrapped}` });
        } else {
          walk(n.value);
        }
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (n.computed) walk(n.key);
        walk(n.value);
        return;
      case 'LabeledStatement':
        walk(n.body);
        return;
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'MetaProperty':
        return;
      case 'ExportNamedDeclaration':
        walk(n.declaration);
        return;
      case 'VariableDeclaration':
        for (const d of n.declarations) {
          pattern(d.id);
          walk(d.init);
        }
        return;
      case 'Program':
      case 'BlockStatement': {
        const blkShadow = blockHasLexicalEval(n.body);
        if (blkShadow) shadowed++;
        for (const s of n.body) walk(s);
        if (blkShadow) shadowed--;
        return;
      }
      case 'StaticBlock': {
        const blkShadow = blockHasLexicalEval(n.body) || bodyHasVarEval(n.body);
        if (blkShadow) shadowed++;
        for (const s of n.body) walk(s);
        if (blkShadow) shadowed--;
        return;
      }
      case 'SwitchStatement': {
        walk(n.discriminant);
        const swShadow = n.cases.some((c: AnyObject) => blockHasLexicalEval(c.consequent));
        if (swShadow) shadowed++;
        for (const c of n.cases) walk(c);
        if (swShadow) shadowed--;
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const fnShadow = (n.type === 'FunctionExpression' && n.id?.name === 'eval') || n.params.some(patternBindsEval);
        const bodyShadow = n.body.type === 'BlockStatement' && bodyHasVarEval(n.body.body);
        if (fnShadow) shadowed++;
        for (const p of n.params) pattern(p);
        if (bodyShadow) shadowed++;
        walk(n.body);
        if (bodyShadow) shadowed--;
        if (fnShadow) shadowed--;
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        walk(n.superClass);
        const clsShadow = n.type === 'ClassExpression' && n.id?.name === 'eval';
        if (clsShadow) shadowed++;
        walk(n.body);
        if (clsShadow) shadowed--;
        return;
      }
      case 'CatchClause': {
        const cShadow = patternBindsEval(n.param);
        if (cShadow) shadowed++;
        pattern(n.param);
        walk(n.body);
        if (cShadow) shadowed--;
        return;
      }
      case 'ForStatement': {
        const fShadow =
          n.init?.type === 'VariableDeclaration' &&
          n.init.kind !== 'var' &&
          n.init.declarations.some((d: AnyObject) => patternBindsEval(d.id));
        if (fShadow) shadowed++;
        walk(n.init);
        walk(n.test);
        walk(n.update);
        walk(n.body);
        if (fShadow) shadowed--;
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        const fShadow =
          n.left?.type === 'VariableDeclaration' &&
          n.left.kind !== 'var' &&
          n.left.declarations.some((d: AnyObject) => patternBindsEval(d.id));
        if (fShadow) shadowed++;
        if (n.left.type === 'VariableDeclaration') walk(n.left);
        else pattern(n.left);
        walk(n.right);
        walk(n.body);
        if (fShadow) shadowed--;
        return;
      }
      case 'AssignmentExpression':
        if (
          shadowed === 0 &&
          n.left.type === 'Identifier' &&
          n.left.name === 'eval' &&
          (n.operator === '||=' || n.operator === '??=' || n.operator === '&&=')
        ) {
          edits.push(
            { start: n.start, end: n.start, text: `${INDIRECT_EVAL_HOOK}(`, order: 1 },
            { start: n.end, end: n.end, text: ')', order: -(n.start + 1) },
          );
        } else if (n.left.type !== 'Identifier') {
          pattern(n.left);
        }
        walk(n.right);
        return;
      case 'UpdateExpression':
        if (n.argument.type !== 'Identifier') walk(n.argument);
        return;
      case 'UnaryExpression':
        if ((n.operator === 'delete' || n.operator === 'typeof') && n.argument.type === 'Identifier' && n.argument.name === 'eval') return;
        walk(n.argument);
        return;
      default:
        children(n);
    }
  };
  walk(ast);
}

const EVAL_SCAN_TOP = /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|`|\beval\b|\/|\\u/g;
const EVAL_SCAN_TPL = /\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\\r\n])*'|"(?:\\[\s\S]|[^"\\\r\n])*"|`|\beval\b|\/|[{}]|\\u/g;
const TPL_CHUNK = /\\[\s\S]|`|\$\{/g;
const REGEX_PREV = new Set(['(', '[', '{', ',', ';', ':', '=', '!', '&', '|', '?', '*', '%', '^', '~', '<', '>']);
const REGEX_KW = new Set(['return', 'case', 'throw', 'in', 'of', 'instanceof', 'typeof', 'void', 'delete', 'new', 'yield', 'await', 'else', 'do', 'extends']);
const REGEX_OR_NAME = new Set(['of', 'yield', 'await']);
const isIdentCont = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c >= 128;

/**
 * Conservative lexical pre-filter: returns `false` only when every `eval` word in `src` is inside a comment,
 * string literal, non-interpolated template chunk, regex literal, or `.eval` property access, so large scripts
 * that merely mention `eval` in comments skip acorn parsing. Ambiguous `/` tokens conservatively return `true`.
 */
export function mayContainCodeEval(src: string): boolean {
  // `<!--` and a line's leading `-->` start a comment in a script but not in a module: acorn decides.
  if (src.includes('<!--') || src.includes('-->')) return true;
  const n = src.length;
  let pos = 0;
  if (n >= 2 && src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) {
    const nl = src.indexOf('\n', 2);
    pos = nl < 0 ? n : nl + 1;
  }
  const tplBraces: number[] = [];
  let braces = 0;

  const skipTemplate = (from: number): number => {
    TPL_CHUNK.lastIndex = from;
    let m: RegExpExecArray | null;
    while ((m = TPL_CHUNK.exec(src))) {
      const s = m[0];
      if (s === '`') return TPL_CHUNK.lastIndex;
      if (s === '${') {
        tplBraces.push(braces);
        braces = 0;
        return TPL_CHUNK.lastIndex;
      }
    }
    return n;
  };

  while (pos < n) {
    const re = tplBraces.length > 0 ? EVAL_SCAN_TPL : EVAL_SCAN_TOP;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) return false;
    const tok = m[0];
    const at = m.index;
    pos = re.lastIndex;

    if (tok === '\\u') return true; // An escaped identifier may spell eval.
    if (tok === 'eval') {
      let j = at - 1;
      while (j >= 0 && (src.charCodeAt(j) <= 32 || src.charCodeAt(j) === 0x2028 || src.charCodeAt(j) === 0x2029)) j--;
      // `.eval` (not `...eval`) is a property name, not an identifier reference.
      if (j >= 0 && src.charCodeAt(j) === 46 && !(j > 0 && src.charCodeAt(j - 1) === 46)) continue;
      return true;
    }
    if (tok === '`') {
      pos = skipTemplate(pos);
      continue;
    }
    if (tok === '{') {
      braces++;
      continue;
    }
    if (tok === '}') {
      if (braces === 0 && tplBraces.length > 0) {
        braces = tplBraces.pop()!;
        pos = skipTemplate(pos);
      } else if (braces > 0) {
        braces--;
      }
      continue;
    }
    if (tok === '/') {
      let j = at - 1;
      while (j >= 0 && (src.charCodeAt(j) <= 32 || src.charCodeAt(j) === 0x2028 || src.charCodeAt(j) === 0x2029)) j--;
      let kind = 0; // 0 = regex literal, 1 = division, 2 = ambiguous
      if (j >= 0) {
        const ch = src[j];
        if (REGEX_PREV.has(ch)) kind = 0;
        else if (ch === '+' || ch === '-') kind = j > 0 && src[j - 1] === ch ? 2 : 0;
        else if (ch === ')' || ch === '}') kind = 2;
        else if (ch === ']' || ch === "'" || ch === '"' || ch === '`') kind = 1;
        else if (isIdentCont(src.charCodeAt(j))) {
          let k = j;
          while (k > 0 && isIdentCont(src.charCodeAt(k - 1))) k--;
          const len = j - k + 1;
          const word = src.slice(k, j + 1);
          let d = k - 1;
          while (d >= 0 && (src.charCodeAt(d) <= 32 || src.charCodeAt(d) === 0x2028 || src.charCodeAt(d) === 0x2029)) d--;
          // A property name (`o.in /`) divides; after a comment, or for `of`, `yield`, `await`, it may not.
          if (k > 0 && src[k - 1] === '#') kind = 1; // A private name (`this.#in /`) divides.
          else if (!(len <= 10 && REGEX_KW.has(word))) kind = 1;
          else if (d >= 0 && src[d] === '.') kind = d > 0 && src[d - 1] === '.' ? 2 : 1; // `...yield /` may be a regex.
          else kind = (d >= 0 && src[d] === '/') || REGEX_OR_NAME.has(word) ? 2 : 0;
        } else {
          kind = 2;
        }
      }
      if (kind === 0) {
        let inClass = false;
        while (pos < n) {
          const c = src.charCodeAt(pos++);
          if (c === 92) {
            pos++;
            continue;
          }
          if (c === 91) inClass = true;
          else if (c === 93) inClass = false;
          else if (c === 47 && !inClass) break;
          else if (c === 10 || c === 13) break;
        }
      } else if (kind === 2) {
        if (tplBraces.length > 0) return true;
        let nl = src.indexOf('\n', pos);
        if (nl < 0) nl = n;
        const rest = src.slice(pos, nl);
        if (rest.includes('/') && (rest.includes("'") || rest.includes('"') || rest.includes('`') || rest.includes('/*') || rest.includes('eval'))) {
          return true;
        }
      }
    }
  }
  return false;
}

export interface RewriteCacheEntry {
  inVm: boolean;
  awaits: boolean;
  opt: number;
  referrer: string | undefined;
  edits: Edit[];
  out: string;
}

interface StoredRewrite extends RewriteCacheEntry {
  bytes: number;
}

export interface RewriteCache {
  get(src: string, inVm: boolean, awaits: boolean, opt: number, referrer: string | undefined): RewriteCacheEntry | null;
  set(src: string, entry: RewriteCacheEntry): RewriteCacheEntry | null;
}

/** Bounded in-memory LRU cache of rewritten scripts, keyed by source string for O(1) multi-context Script reuse. */
export function createRewriteCache(maxEntries = 128, maxTotalBytes = 4 << 20, maxEntryBytes = 1 << 20): RewriteCache {
  const entries = new Map<string, StoredRewrite>();
  let totalBytes = 0;
  let lastKey: string | undefined;
  return {
    get(src, inVm, awaits, opt, referrer) {
      const hit = entries.get(src);
      if (!hit || hit.inVm !== inVm || hit.awaits !== awaits || hit.opt !== opt || hit.referrer !== referrer) return null;
      if (lastKey !== src) {
        entries.delete(src);
        entries.set(src, hit);
        lastKey = src;
      }
      return hit;
    },
    set(src, entry) {
      const bytes = src.length + (entry.out === src ? 0 : entry.out.length);
      if (bytes > maxEntryBytes) return null;
      const prev = entries.get(src);
      if (prev) {
        totalBytes -= prev.bytes;
        entries.delete(src);
      }
      while (entries.size >= maxEntries || (entries.size > 0 && totalBytes + bytes > maxTotalBytes)) {
        const oldest = entries.keys().next().value as string;
        totalBytes -= entries.get(oldest)!.bytes;
        entries.delete(oldest);
        if (lastKey === oldest) lastKey = undefined;
      }
      const stored: StoredRewrite = { ...entry, bytes };
      entries.set(src, stored);
      totalBytes += bytes;
      lastKey = src;
      return stored;
    },
  };
}
