#!/usr/bin/env node
// Builds the experimental Node.js runtime for h5box: a JavaScript executable
// (src/kernel/loader.ts) that runs Node's own JavaScript library (lib/ of a
// pinned Node.js release, MIT) on top of the bindings in src/nodejs, which
// implement Node's internalBinding() modules over h5box kernel calls.
//
// The release's source tarball is downloaded once (checked against its
// sha256) into node_modules/.cache/h5box-nodejs. The output is a third-party
// artifact, like the WebAssembly programs in demo/apps: it is never committed.
// tools/mkrootfs.mjs installs it as /usr/bin/node when it is there, and npm
// (packed from the same release, npm.tar.gz) with it.
//
// Usage: node tools/nodejs/build.mjs [--tarball <node-vX.tar.gz>] [--out <file>] [--no-minify]

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { MAY_AWAIT, awaitEdits } from '../../src/nodejs/bindings/awaits.ts';
import { applyEdits } from '../../src/nodejs/edits.ts';
import { LAZY_MODULES, MAIN_MODULE, START_MODULES } from '../../src/nodejs/lazy.ts';
import { LIB_FILES, MODULE_ENTRY, NATIVE_ENTRY } from '../../src/nodejs/lib.ts';

/** The pinned release: the active LTS line when this was written. */
export const NODE_VERSION = '26.13.1';
const TARBALL_SHA256 = '60c6cdf11c3e9d5932fccd0eafae77f1152661584e129047684cb8646f228d3e';
const TARBALL_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}.tar.gz`;

/** First line of a JavaScript executable (SCRIPT_MAGIC in src/kernel/loader.ts). */
const SCRIPT_MAGIC = '//h5box:jsexe 1\n';
/** Where its program ends and its data starts (DATA_MARKER in src/runtime/script.ts). */
const DATA_MARKER = '\n//h5box:data\n';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cacheDir = path.join(root, 'node_modules/.cache/h5box-nodejs');
export const DEFAULT_OUT = path.join(root, 'demo/apps/node.jsexe');
/** The runtime's native library (tools/toolchain/build-node-native.sh), embedded when it is there. */
export const NATIVE_LIB = path.join(root, 'demo/apps/node-native.wasmlib');
/** The runtime's header says so when it embeds the native library. */
export const NATIVE_NOTE =
  "// It embeds its native library (tools/toolchain/build-node-native.sh): Mbed TLS (Apache-2.0), Brotli (MIT),\n// Zstandard (BSD), nghttp2 (MIT) and SQLite (public domain); the notices of zstd and nghttp2, from Node.js's\n// LICENSE, follow.";

/** The data's entry of the native library (src/nodejs/lib.ts): its bytes, base64. */
export function nativeEntry(bytes) {
  const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  return `${NATIVE_ENTRY} ${base64.length}\n${base64}`;
}

/** The section of Node.js's LICENSE for `dep` (Node bundles zstd, nghttp2, amaro and swc too), as lines. */
function depNotice(license, dep, loc = `deps/${dep}`) {
  const escaped = loc.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`\\n- ${dep}, located at ${escaped}, is licensed as follows:\\n\\s*"""\\n([\\s\\S]*?)\\n\\s*"""`).exec(license);
  return m ? m[1].split('\n').map((l) => l.replace(/^ {4}/, '')) : [];
}

/** Parts of the source tree: what the runtime is built from, and Node's tests (tools/nodejs/run-node-tests.mjs). */
const SOURCE_PARTS = {
  lib: ['lib', 'LICENSE', 'deps/acorn', 'deps/minimatch/index.js', 'deps/undici/undici.js', 'deps/amaro/dist/index.js', 'src/amaro_version.h'],
  tests: ['test/common', 'test/fixtures', 'test/parallel', 'test/wasi', 'test/sqlite'],
  // --- node tls (begin) ---
  // npm, for tests/integration/nodejs-tls.test.ts (npm install over HTTPS).
  npm: ['deps/npm'],
  // --- node tls (end) ---
  // The WebAssembly programs of Node's WASI tests, for tests/integration/nodejs-wasi.test.ts.
  wasi: ['test/wasi', 'test/fixtures/wasi'],
};
/** Builtins under deps/ (Node lists them in node.gyp), by builtin id. */
const DEPS = {
  'internal/deps/acorn/acorn/dist/acorn': 'deps/acorn/acorn/dist/acorn.js',
  'internal/deps/acorn/acorn-walk/dist/walk': 'deps/acorn/acorn-walk/dist/walk.js',
  'internal/deps/amaro/dist/index': 'deps/amaro/dist/index.js',
  'internal/deps/minimatch/index': 'deps/minimatch/index.js',
  'internal/deps/undici/undici': 'deps/undici/undici.js',
};

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** The release's source tree with `part` unpacked (SOURCE_PARTS), downloading the tarball if needed. */
export async function sourceTree(tarball, part = 'lib') {
  const dir = path.join(cacheDir, `node-v${NODE_VERSION}`);
  // The stamp names the members, so that a part that gains one is unpacked again.
  const listed = createHash('sha256').update(SOURCE_PARTS[part].join('\n')).digest('hex').slice(0, 8);
  const stamp = path.join(dir, `.complete-${part}-${listed}`);
  if (fs.existsSync(stamp)) return dir;
  fs.mkdirSync(cacheDir, { recursive: true });
  if (!tarball) {
    tarball = path.join(cacheDir, path.basename(TARBALL_URL));
    if (!fs.existsSync(tarball) || sha256(tarball) !== TARBALL_SHA256) {
      console.log(`downloading ${TARBALL_URL}`);
      const res = await fetch(TARBALL_URL);
      if (!res.ok) throw new Error(`${TARBALL_URL}: HTTP ${res.status}`);
      fs.writeFileSync(tarball, new Uint8Array(await res.arrayBuffer()));
    }
  }
  const sum = sha256(tarball);
  if (sum !== TARBALL_SHA256) throw new Error(`${tarball}: sha256 ${sum}, expected ${TARBALL_SHA256}`);
  const members = SOURCE_PARTS[part].map((p) => `node-v${NODE_VERSION}/${p}`);
  for (const m of members) fs.rmSync(path.join(cacheDir, m), { recursive: true, force: true });
  execFileSync('tar', ['-xzf', tarball, '-C', cacheDir, ...members], { stdio: 'inherit' });
  fs.writeFileSync(stamp, '');
  return dir;
}

/** Every builtin module: id -> source file. */
function builtinFiles(dir) {
  const files = new Map();
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(dir, 'lib', rel), { withFileTypes: true })) {
      const sub = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(sub);
      else if (entry.name.endsWith('.js')) files.set(sub.slice(0, -3), path.join(dir, 'lib', sub));
    }
  };
  walk('');
  for (const [id, file] of Object.entries(DEPS)) files.set(id, path.join(dir, file));
  return new Map([...files].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Bump when compileBuiltins transforms change so stale per-source-tree caches are not reused. */
const BUILTINS_CACHE_VERSION = 2;

/** The parameters Node's builtin loader passes to a builtin (BuiltinLoader::LookupAndCompile). */
function parameters(id) {
  if (id === 'internal/per_context/domexception') {
    return 'exports, primordials, privateSymbols, perIsolateSymbols, __h5RegisterDomException';
  }
  if (id.startsWith('internal/per_context/')) return 'exports, primordials, privateSymbols, perIsolateSymbols';
  if (id === 'internal/bootstrap/realm') return 'process, getLinkedBinding, getInternalBinding, primordials';
  if (id.startsWith('internal/main/') || id.startsWith('internal/bootstrap/')) {
    return 'process, require, internalBinding, primordials';
  }
  return 'exports, require, module, process, internalBinding, primordials';
}

/**
 * Each builtin becomes the source of a function body that sets
 * `module.exports` to the builtin's wrapper function. esbuild lowers syntax
 * the engines of both hosts may lack (`using` declarations).
 */
async function compileBuiltins(files, minify) {
  // In the order of `files`, not in the order the transforms finish: the output is the same on every build.
  const sources = await Promise.all(
    [...files].map(async ([id, file]) => {
      let body = fs.readFileSync(file, 'utf8');
      if (id === 'internal/per_context/domexception') {
        // Avoid setting an own transfer_mode_private_symbol on every DOMException/QuotaExceededError:
        // register domexception's own internalsMap once so rt.getTransferMode treats its entries as kCloneable.
        let count = 0;
        body = body.replace(/\b(?:self|this)\[transfer_mode_private_symbol\]\s*=\s*kCloneable;/g, () => {
          count++;
          return '';
        });
        if (count !== 2) {
          throw new Error(`expected 2 transfer_mode_private_symbol assignments in ${id}, found ${count}`);
        }
        if (!body.includes('const internalsMap = new SafeWeakMap();')) {
          throw new Error(`expected internalsMap WeakMap in ${id}`);
        }
        body += '\n__h5RegisterDomException(internalsMap);\n';
      }
      const code = `module.exports=(function(${parameters(id)}){${body}\n});`;
      const out = await esbuild.transform(code, {
        loader: 'js',
        target: 'es2022',
        format: 'cjs',
        minifyWhitespace: minify,
        minifySyntax: minify,
        legalComments: 'none',
        logLevel: 'error',
      });
      return [id, `${out.code}//# sourceURL=node:${id}\n`];
    }),
  );
  return Object.fromEntries(sources);
}

/**
 * emnapi (MIT): Node-API in JavaScript, for addons built for WebAssembly, which process.dlopen loads in a box
 * (src/nodejs/bindings/addons.ts). @emnapi/core (with its @emnapi/wasi-threads) and @emnapi/runtime, devDependencies
 * pinned by the lockfile, bundled into one builtin like Node's own deps: data that is compiled on first use only.
 */
export const EMNAPI_ID = 'internal/deps/emnapi';
async function emnapiBuiltin(minify) {
  const contents = "module.exports = { ...require('@emnapi/core'), getDefaultContext: require('@emnapi/runtime').getDefaultContext };";
  const out = await esbuild.build({
    absWorkingDir: root,
    stdin: { contents, resolveDir: root, loader: 'js' },
    bundle: true,
    write: false,
    format: 'cjs',
    // Its Node.js paths require worker_threads: Node's builtin, which the builtin's require gives.
    platform: 'node',
    // Each package's index.js picks its minified build by NODE_ENV: that one only.
    define: { 'process.env.NODE_ENV': '"production"' },
    target: 'es2022',
    minify,
    legalComments: 'none',
    logLevel: 'error',
  });
  return `module.exports=(function(${parameters(EMNAPI_ID)}){${out.outputFiles[0].text}\n});//# sourceURL=node:${EMNAPI_ID}\n`;
}

/** The module that gives the program's modules to the lazy ones (src/nodejs/lazy.ts): H5BOX_MAIN_MODULES. */
const MAIN_MODULES = 'h5box:main-modules';

/**
 * The runtime's program, and its modules that Node's start-up does not use (src/nodejs/lazy.ts): those, with
 * what only they import, are bundled apart, as CommonJS modules (one per lazy module and one per part two or
 * more of them share), which the program requires by name; what they import of the program's own modules,
 * they get from H5BOX_MAIN_MODULES. Three passes: the program alone, to see what it holds; the lazy modules
 * with those modules left to the program; the program again, giving them.
 */
async function bundleRuntime(options) {
  const program = (given) =>
    esbuild.build({
      ...options,
      entryPoints: ['src/nodejs/main.ts'],
      format: 'iife',
      metafile: true,
      inject: [MAIN_MODULES],
      plugins: [
        {
          name: 'main-modules',
          setup(b) {
            b.onResolve({ filter: new RegExp(`^${MAIN_MODULES}$`) }, () => ({ path: MAIN_MODULES, namespace: MAIN_MODULES }));
            b.onLoad({ filter: /.*/, namespace: MAIN_MODULES }, () => ({
              resolveDir: root,
              loader: 'js',
              contents: [
                ...START_MODULES.map((specifier, i) => `import * as s${i} from ${JSON.stringify(specifier)};`),
                `export const H5BOX_START_MODULES = [${START_MODULES.map((_, i) => `s${i}`).join(', ')}];`,
                ...given.map((file, i) => `import * as m${i} from ${JSON.stringify(`./${file}`)};`),
                `export const H5BOX_MAIN_MODULES = { ${given.map((file, i) => `${JSON.stringify(file)}: m${i}`).join(', ')} };`,
              ].join('\n'),
            }));
          },
        },
      ],
    });
  const inputs = (result) => Object.keys(result.metafile.inputs).filter((file) => !file.startsWith(`${MAIN_MODULES}:`)).sort();
  const alone = inputs(await program([]));
  const held = new Set(alone);
  for (const file of Object.values(LAZY_MODULES)) {
    if (held.has(`src/nodejs/${file}`)) throw new Error(`the program imports src/nodejs/${file}, which LAZY_MODULES lists (src/nodejs/lazy.ts)`);
  }
  const given = new Set();
  const lazy = await esbuild.build({
    ...options,
    entryPoints: Object.fromEntries(Object.entries(LAZY_MODULES).map(([name, file]) => [name, `src/nodejs/${file}`])),
    format: 'esm',
    splitting: true,
    outdir: 'lazy',
    chunkNames: '[hash]',
    plugins: [
      {
        name: 'program-modules',
        setup(b) {
          b.onResolve({ filter: /.*/ }, async (args) => {
            if (args.kind === 'entry-point' || args.pluginData === MAIN_MODULES) return undefined;
            const found = await b.resolve(args.path, { kind: args.kind, importer: args.importer, resolveDir: args.resolveDir, pluginData: MAIN_MODULES });
            const file = path.relative(root, found.path);
            if (found.errors.length || !held.has(file)) return found;
            given.add(file);
            return { path: `${MAIN_MODULE}${file}`, external: true };
          });
        },
      },
    ],
  });
  const result = await program([...given].sort());
  if (inputs(result).join('\n') !== alone.join('\n')) throw new Error('giving the lazy modules their imports changed what the program holds');
  // Each as a CommonJS module: its imports are require() calls, which the program's requireModule answers.
  const modules = await Promise.all(
    lazy.outputFiles.map(async (file) => {
      const out = await esbuild.transform(file.text, { format: 'cjs', target: options.target, minify: options.minify, legalComments: 'none', logLevel: 'error' });
      return [path.basename(file.path, '.js'), out.code];
    }),
  );
  return { program: result.outputFiles[0].text, modules: modules.sort(([a], [b]) => (a < b ? -1 : 1)) };
}

/** Whether an expression's value is a call's result, so that a `return` of it is a tail call. */
function isTailCall(node) {
  switch (node?.type) {
    case 'CallExpression':
    case 'TaggedTemplateExpression':
      return true;
    case 'ChainExpression':
    case 'ParenthesizedExpression':
      return isTailCall(node.expression);
    case 'ConditionalExpression':
      return isTailCall(node.consequent) || isTailCall(node.alternate);
    case 'LogicalExpression':
      return isTailCall(node.right);
    case 'SequenceExpression':
      return isTailCall(node.expressions.at(-1));
    default:
      return false;
  }
}

/**
 * Where a builtin's tail calls are, for engines that drop the caller's frame
 * on one (src/nodejs/stack.ts puts each in a try/finally before compiling
 * it): an insertion a position, in order, as a letter and a base-36 offset.
 * T and F go around a `return` statement, A and Z around an arrow
 * function's expression body. Async functions and generators make no tail
 * calls.
 */
export function tailCallEdits(source, { parse }, { ancestor }) {
  const inserts = [];
  ancestor(parse(source, { ecmaVersion: 'latest', sourceType: 'script' }), {
    ReturnStatement(node, _state, ancestors) {
      const fn = ancestors.findLast((n) => n.type.endsWith('FunctionExpression') || n.type === 'FunctionDeclaration');
      if (fn && !fn.async && !fn.generator && isTailCall(node.argument)) {
        inserts.push({ at: node.start, kind: 'T', node }, { at: node.end, kind: 'F', node });
      }
    },
    ArrowFunctionExpression(node) {
      if (node.expression && !node.async && isTailCall(node.body)) {
        inserts.push({ at: source.lastIndexOf('=>', node.body.start) + 2, kind: 'A', node }, { at: node.end, kind: 'Z', node });
      }
    },
  });
  // At one position, a block closes before another opens, and an inner one closes first.
  const closing = (i) => i.kind === 'F' || i.kind === 'Z';
  inserts.sort((a, b) => a.at - b.at || closing(b) - closing(a) || b.node.start - a.node.start);
  return inserts.map((i) => `${i.kind}${i.at.toString(36)}`).join('');
}

export async function buildNode({ out = DEFAULT_OUT, tarball, minify = true } = {}) {
  if (process.platform !== 'linux') throw new Error('build on Linux: the runtime takes its system constants from the build host');
  const dir = await sourceTree(tarball);
  // Compiling the builtins takes most of the time: keep them per source tree, transform version, and mode.
  const compiled = path.join(dir, `.builtins.v${BUILTINS_CACHE_VERSION}${minify ? '.min' : ''}.json`);
  const files = builtinFiles(dir);
  const cached = fs.existsSync(compiled) ? JSON.parse(fs.readFileSync(compiled, 'utf8')) : {};
  const ids = [...files.keys()];
  // Whatever order the cache is in (earlier builds wrote it as the transforms finished), the output follows `files`.
  const sources = ids.every((id) => typeof cached[id] === 'string')
    ? Object.fromEntries(ids.map((id) => [id, cached[id]]))
    : await compileBuiltins(files, minify);
  fs.writeFileSync(compiled, JSON.stringify(sources));
  sources[EMNAPI_ID] = await emnapiBuiltin(minify);
  const license = fs.readFileSync(path.join(dir, 'LICENSE'), 'utf8');
  const amaroHeader = fs.readFileSync(path.join(dir, 'src/amaro_version.h'), 'utf8');
  const amaroVersion = /#define\s+AMARO_VERSION\s+"([^"]+)"/.exec(amaroHeader)?.[1] ?? '1.1.11';
  // The first part of the file is Node's own licence, between the first two """ lines.
  const nodeLicense = license.split('"""')[1].trim();
  const nativeLib = fs.existsSync(NATIVE_LIB) ? fs.readFileSync(NATIVE_LIB) : null;
  const { program, modules } = await bundleRuntime({
    absWorkingDir: root,
    bundle: true,
    write: false,
    target: 'es2022',
    minify,
    legalComments: 'none',
    logLevel: 'error',
    define: {
      NODE_VERSION: JSON.stringify(NODE_VERSION),
      AMARO_VERSION: JSON.stringify(amaroVersion),
      // Linux's values, like the box's: errno, signals, open flags (and zlib's, crypto's).
      NODE_CONSTANTS: JSON.stringify(process.binding('constants')),
      NODE_HTTP2_CONSTANTS: JSON.stringify((await import('node:http2')).constants),
    },
  });
  const header = [
    SCRIPT_MAGIC.trimEnd(),
    `// h5box Node.js runtime (experimental), built from Node.js v${NODE_VERSION}.`,
    "// It contains emnapi (MIT licence, Copyright (c) 2021-present Toyobayashi), Node-API for addons built for WebAssembly,",
    "// and Node.js's lib/ and some of its deps/ (acorn, minimatch, undici), under these terms:",
    ...nodeLicense.split('\n').map((l) => `// ${l}`.trimEnd()),
    // src/nodejs/bindings/wasi.ts follows uvwasi, which Node.js bundles for node:wasi.
    '// Its WASI binding follows uvwasi (MIT licence, Copyright (c) 2019 Colin Ihrig and Contributors).',
    ...(nativeLib ? [NATIVE_NOTE, ...['zstd', 'nghttp2'].flatMap((dep) => depNotice(license, dep)).map((l) => `// ${l}`.trimEnd())] : []),
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // Node's lib/ follows the program as data, which the engine never parses (src/nodejs/lib.ts). Its awaits
  // resume in the async context frame of the code that awaited, as the program's do (src/nodejs/bindings/awaits.ts:
  // rewritten here once, not each time a builtin loads). The public builtins list their tail calls. By Node's
  // own acorn.
  const acorn = await import(pathToFileURL(path.join(dir, 'deps/acorn/acorn/dist/acorn.mjs')).href);
  const walk = await import(pathToFileURL(path.join(dir, 'deps/acorn/acorn-walk/dist/walk.mjs')).href);
  const withAwaitsRewritten = (source) =>
    MAY_AWAIT.test(source) ? applyEdits(source, awaitEdits(source, acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script' }), walk)) : source;
  const entry = ([id, original]) => {
    const source = withAwaitsRewritten(original);
    const tailCalls = id.startsWith('internal/') ? '' : tailCallEdits(source, acorn, walk);
    return `${id} ${source.length}${tailCalls ? ` ${tailCalls}` : ''}\n${source}`;
  };
  const lib = [
    ...modules.map(([name, source]) => `${MODULE_ENTRY}${name} ${source.length}\n${source}`),
    ...Object.entries(sources).filter(([id]) => !(id in LIB_FILES)).map(entry),
  ].join('');
  // --- node tls (begin) ---
  // The native library (Mbed TLS, Brotli, Zstandard, nghttp2, SQLite: tools/toolchain/build-node-native.sh), base64,
  // when it was built: the data's last entry, which no thread parses (src/nodejs/lib.ts); without it, crypto has
  // hashes, HMAC, KDFs and random numbers, and there is no TLS, Brotli, Zstandard, HTTP/2 or node:sqlite.
  const data = nativeLib ? `${lib}${nativeEntry(nativeLib)}` : lib;
  // --- node tls (end) ---
  fs.writeFileSync(out, `${header}${program}//# sourceURL=h5box:node${DATA_MARKER}${data}`, { mode: 0o755 });
  // Builtins few processes use, each in a file of its own next to the runtime (src/nodejs/lib.ts LIB_FILES), as is
  // (amaro: one generated bundle without awaits of the program's), with its terms: TypeScript's type stripping.
  const notices = {
    'internal/deps/amaro/dist/index': [
      `amaro ${amaroVersion} (TypeScript's type stripping), with swc's @swc/wasm-typescript in it. amaro:`,
      ...depNotice(license, 'amaro'),
      'swc:',
      ...depNotice(license, 'swc', 'deps/amaro/dist'),
    ],
  };
  for (const [id, file] of Object.entries(LIB_FILES)) {
    const head = [`h5box Node.js runtime: its builtin ${id}, from Node.js v${NODE_VERSION}; read when wanted.`, ...notices[id]];
    fs.writeFileSync(path.join(path.dirname(out), file), `${head.map((l) => `// ${l}`.trimEnd()).join('\n')}\n${sources[id]}`);
  }
  return { out, bytes: fs.statSync(out).size, builtins: Object.keys(sources).length };
}

// --- npm (begin) ---
/**
 * npm as the release ships it (deps/npm, Artistic-2.0), packed next to the
 * runtime as npm.tar.gz: tools/mkrootfs.mjs installs it in
 * /usr/lib/node_modules, with /usr/bin/npm and /usr/bin/npx.
 */
export async function packNpm({ out = path.join(path.dirname(DEFAULT_OUT), 'npm.tar.gz'), tarball } = {}) {
  const dir = await sourceTree(tarball, 'npm');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // The same bytes on every machine: entries in name order (not the directory's), no owner of the build's.
  execFileSync('tar', ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', '-czf', out, '-C', path.join(dir, 'deps'), 'npm']);
  return { out, bytes: fs.statSync(out).size };
}
// --- npm (end) ---

if (import.meta.main) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const info = await buildNode({
    out: opt('--out') ? path.resolve(opt('--out')) : undefined,
    tarball: opt('--tarball') ? path.resolve(opt('--tarball')) : undefined,
    minify: !args.includes('--no-minify'),
  });
  console.log(`node runtime: ${info.builtins} builtins, ${(info.bytes / 1024).toFixed(0)} KiB -> ${path.relative(root, info.out)}`);
  // --- npm (begin) ---
  // With the default output, npm goes next to it (an image built from demo/apps then has npm).
  if (!opt('--out')) {
    const npm = await packNpm({ tarball: opt('--tarball') ? path.resolve(opt('--tarball')) : undefined });
    console.log(`npm: ${(npm.bytes / 1024).toFixed(0)} KiB -> ${path.relative(root, npm.out)}`);
  }
  // --- npm (end) ---
}
