'use strict';
// Stand-ins for native npm packages that publish no build for the box's
// platform. A box is linux-wasm32 (process.arch is wasm32), so npm installs
// the WebAssembly builds napi-rs packages publish (rolldown's), but some
// packages need a native build that does not exist for wasm32 and fail,
// although a WebAssembly build of the same code is published under another
// name (lightningcss-wasm, esbuild-wasm, @rollup/wasm-node), or their command
// has a JavaScript equivalent (TypeScript 7's compiler is a Go port of
// TypeScript 6). They fail in one of three ways, one table each:
//
//   PACKAGES     the package loads a platform package that does not exist:
//                a package of that name in /usr/lib/node, Node's global
//                folder, stands in. require() looks there last, and in a box
//                import and import.meta.resolve do too (bindings/esm.ts).
//   FILES        a file of the package throws on a platform it does not know
//                as it loads: the runtime's CommonJS loader runs the file as
//                usual and, if it throws, gives it the stand-in's exports
//                instead (bindings/modules.ts).
//   EXECUTABLES  the package runs a native executable for the platform, or
//                the one an environment variable names: every Node process in
//                the box that does not set the variable itself gets it, naming
//                a script in /usr/lib/h5box/bin that runs the stand-in.
//
// This file is not part of the runtime bundle: tools/mkrootfs.mjs installs it
// as /usr/lib/h5box/standins.cjs, with the packages, the scripts, and
// standins.json next to it, which lists the variables and the files for the
// runtime. No node_modules directory outside the project: npm takes the
// nearest one for the project's root. The project's own files stay as they
// are. When a stand-in is first used it installs what it needs, of the version
// that goes with the package's, with the box's npm into the user's cache
// directory ($XDG_CACHE_HOME or ~/.cache, then h5box/standins/<spec>), once.
//
// Adding one: an entry below. `for` is the package that needs the native
// build, `install(version)` the npm spec to install (version is `for`'s
// installed version), `override(version)` what to put in package.json to do
// without the stand-in, and how the installed package is used: `exports` with
// `binding(dir)` (the native module's functions, taken from what binding()
// returns for the installed package's directory), `commands` (name -> script
// in that directory, run in place of the missing executable; an executable's
// entry also has `env`, the variable, and may have `versionFrom(args)`) or
// `file` (the module in that directory whose exports the failed file gets).
// An entry with only `missing` explains why there is nothing to stand in; a
// file's with `explain()` does not run at all: it prints why and exits with 1,
// and one with `instead(dir)` does not run either: its module gets what that
// returns (the runtime calls enter() before the file's code); one with
// `wrap(exports)` runs, and its module gets what that returns. A binding without
// `exports` is the installed package itself (a napi-rs WebAssembly build, see
// napiWasi). `file` may also be a function of the directory that returns the
// exports. An entry may say `why` the package needs a stand-in and the `role`
// of what is installed, for the messages. When the package cannot be installed,
// a binding with `exports` still loads (loaders tend to swallow errors and
// report a missing file instead) and each function throws the reason; one
// without throws it; a command prints it and exits with 1; a file throws it.
//
// ALTERNATIVES says what to use instead of native packages that have no
// WebAssembly build at all: node-gyp's stand-in (an install that compiles an
// addon) and the runtime's process.dlopen (a .node file of machine code) say so.

const fs = require('node:fs');
const path = require('node:path');

const lightningcss = {
  for: 'lightningcss',
  // The same Rust code built for WebAssembly, versioned with lightningcss; its Node entry loads synchronously.
  install: (version) => `lightningcss-wasm@${version}`,
  exports: ['transform', 'transformStyleAttribute', 'bundle', 'bundleAsync'],
  binding: (dir) => require(path.join(dir, 'wasm-node.cjs')),
  override: (version) => `"overrides": { "lightningcss": "npm:lightningcss-wasm@${version}" }`,
};

/**
 * A napi-rs package's WebAssembly build. napi-rs builds a package for wasm32-wasi (WASI, with Node-API through
 * emnapi) as `<binding>-wasm32-wasi`, versioned with the package, and the package's loader requires it by that name
 * when there is no native build for the platform. npm installs it when the package lists it in optionalDependencies
 * (rolldown, Tailwind CSS's oxide, Rspack do); these publish it but leave it out, so npm never installs it.
 */
const napiWasi = (pkg, name) => ({
  for: pkg,
  why: `publishes its WebAssembly build as ${name} but leaves it out of the packages npm installs`,
  role: 'for it',
  install: (version) => `${name}@${version}`,
  override: (version) => `"dependencies": { "${name}": "${version}" }`,
});

// @parcel/watcher/index.js requires @parcel/watcher-<platform>-<arch>-<libc>. @parcel/watcher-wasm is the same C++
// code for WebAssembly (it watches with fs.watch, inotify in a box); its exports wrap the native functions the same
// way @parcel/watcher's do, and wrapping them again changes nothing. It is versioned with @parcel/watcher, but its
// builds from 2.5.4 on (2.6.0 is the newest) do not export the function table that napi-wasm calls back through,
// and fail on the first event anywhere: 2.5.1, the newest that works, stands in for every version (same API).
const WATCHER_WASM = '@parcel/watcher-wasm@2.5.1';
const parcelWatcher = {
  for: '@parcel/watcher',
  install: () => WATCHER_WASM,
  exports: ['subscribe', 'unsubscribe', 'writeSnapshot', 'getEventsSince'],
  binding: (dir) => require(path.join(dir, 'index.cjs')),
  override: () => `"overrides": { "@parcel/watcher": "npm:${WATCHER_WASM}" }`,
};

/** A napi-rs package without a WebAssembly build: its loader requires this name last, and gets the reason. */
const noWasm = (pkg, instead) => ({ for: pkg, missing: `${pkg} publishes no WebAssembly build, so it cannot run in a box (linux-wasm32); ${instead}` });

const PACKAGES = {
  // lightningcss/node/index.js requires lightningcss-<platform>-<arch>-<libc>; detect-libc finds no libc in a box (gnu).
  'lightningcss-linux-wasm32-gnu': lightningcss,
  'lightningcss-linux-wasm32-musl': lightningcss,
  '@parcel/watcher-linux-wasm32-glibc': parcelWatcher,
  '@parcel/watcher-linux-wasm32-musl': parcelWatcher,
  '@oxc-parser/binding-wasm32-wasi': napiWasi('oxc-parser', '@oxc-parser/binding-wasm32-wasi'),
  '@oxc-transform/binding-wasm32-wasi': napiWasi('oxc-transform', '@oxc-transform/binding-wasm32-wasi'),
  '@oxc-minify/binding-wasm32-wasi': napiWasi('oxc-minify', '@oxc-minify/binding-wasm32-wasi'),
  // unrs-resolver (jest, eslint-plugin-import-x) installs its own with napi-postinstall; not when scripts are off.
  '@unrs/resolver-binding-wasm32-wasi': napiWasi('unrs-resolver', '@unrs/resolver-binding-wasm32-wasi'),
  '@node-rs/argon2-wasm32-wasi': napiWasi('@node-rs/argon2', '@node-rs/argon2-wasm32-wasi'),
  '@node-rs/bcrypt-wasm32-wasi': napiWasi('@node-rs/bcrypt', '@node-rs/bcrypt-wasm32-wasi'),
  '@node-rs/xxhash-wasm32-wasi': napiWasi('@node-rs/xxhash', '@node-rs/xxhash-wasm32-wasi'),
  '@node-rs/crc32-wasm32-wasi': napiWasi('@node-rs/crc32', '@node-rs/crc32-wasm32-wasi'),
  '@napi-rs/image-wasm32-wasi': napiWasi('@napi-rs/image', '@napi-rs/image-wasm32-wasi'),
  '@napi-rs/canvas-wasm32-wasi': noWasm('@napi-rs/canvas', 'a canvas in WebAssembly is canvaskit-wasm (Skia, another API)'),
  '@ast-grep/napi-wasm32-wasi': noWasm('@ast-grep/napi', 'web-tree-sitter parses the same languages (another API)'),
  // TypeScript 7's tsc (Go) execs <this package>/lib/tsc. TypeScript 6.0 is the JavaScript release it was ported
  // from, with the same checks and options.
  '@typescript/typescript-linux-wasm32': {
    for: 'typescript',
    install: () => 'typescript@~6.0.3',
    commands: { tsc: 'bin/tsc' },
    override: () => '"devDependencies": { "typescript": "~6.0.3" }',
  },
  // oxlint (Rust, napi-rs) publishes native builds only.
  '@oxlint/binding-wasm32-wasi': {
    for: 'oxlint',
    missing: 'oxlint publishes no WebAssembly build, so it cannot run in a box (linux-wasm32); ESLint can lint the project instead (npm create vite@latest -- --template react-ts --eslint, or choose ESLint when asked)',
  },
};

/**
 * @swc/core's native binding (binding.js, which @swc/core's index.js requires without a fallback) on @swc/wasm: the
 * same compiler for WebAssembly, released with every version of @swc/core, with the JavaScript API instead of the
 * binding's (which takes options as JSON in a Buffer, and gives and takes syntax trees as JSON). What @swc/wasm
 * lacks (bundle, analyze, the mangle name cache) throws when called.
 */
function swcBinding(dir) {
  const swc = require(dir);
  const opts = (buf) => (buf ? JSON.parse(buf.toString()) : {});
  const read = (file) => fs.readFileSync(file, 'utf8');
  const sync = {
    transformSync: (src, isModule, o) => swc.transformSync(isModule ? JSON.parse(src) : src, opts(o)),
    transformFileSync: (file, _isModule, o) => swc.transformSync(read(file), { filename: file, ...opts(o) }),
    parseSync: (src, o) => JSON.stringify(swc.parseSync(src, opts(o))),
    parseFileSync: (file, o) => JSON.stringify(swc.parseSync(read(file), opts(o))),
    printSync: (program, o) => swc.printSync(JSON.parse(program), opts(o)),
    minifySync: (src, o, isJson) => swc.minifySync(isJson ? JSON.parse(src.toString()) : src.toString(), opts(o)),
  };
  const binding = { getTargetTriple: () => 'wasm32-wasip1', initCustomTraceSubscriber() {}, ...sync };
  for (const [name, fn] of Object.entries(sync)) binding[name.slice(0, -'Sync'.length)] = async (...args) => fn(...args);
  for (const name of ['bundle', 'analyze', 'newMangleNameCache']) {
    binding[name] = () => {
      throw new Error(`h5box: @swc/core runs on @swc/wasm in a box (linux-wasm32), which has no ${name}()`);
    };
  }
  return binding;
}

const FILES = {
  '@swc/core/binding.js': {
    for: '@swc/core',
    install: (version) => `@swc/wasm@${version}`,
    file: swcBinding,
    // @swc/core's own install script puts @swc/wasm next to it when it can.
    local: true,
    override: (version) => `"dependencies": { "@swc/wasm": "${version}" }`,
  },
  // npm runs node-gyp to compile a package's addon when the package has no prebuilt one for the platform (an install
  // script that runs it, node-gyp-build or prebuild-install falling back to it, a binding.gyp and no script). In a box
  // it would run Python's gyp and then fail for want of a compiler, in ways that say nothing useful. Whichever copy
  // runs (npm's, the project's), its bin/node-gyp.js does not run: this says why and exits with 1.
  'node-gyp/bin/node-gyp.js': {
    for: 'node-gyp',
    explain() {
      const pkg = process.env.npm_package_name;
      const who = pkg ? `${pkg}${process.env.npm_package_version ? `@${process.env.npm_package_version}` : ''} compiles a native addon with node-gyp, which` : 'node-gyp';
      return `h5box: ${who} cannot work in a box: a box has no C/C++ compiler, and a native addon is machine code ` +
        `for a real CPU, while a box runs WebAssembly only (process.arch is wasm32).\n${advice(pkg)}\n`;
    },
  },
  // sass-embedded runs Dart Sass's native compiler and talks to it (the embedded protocol). For a platform without
  // one, npm installs sass-embedded-all-unknown, Dart Sass compiled to JavaScript, which cannot speak that protocol:
  // every compile fails. sass is that same JavaScript build with the same API, versioned with sass-embedded (that
  // package depends on it): its exports are sass-embedded's in a box, whose own code does not run.
  'sass-embedded/dist/lib/index.js': {
    for: 'sass-embedded',
    install: (version) => `sass@${version}`,
    local: true,
    instead: (dir) => require(dir),
    override: (version) => `"devDependencies": { "sass": "${version}" }`,
  },
  // better-sqlite3 13 ships prebuilt addons for six platforms and no install script: when a Database is opened, its
  // getBinding finds none for a box and requires a .node file that is not there. The stand-in for it is to be a
  // binding with better-sqlite3's addon interface over node:sqlite, once the runtime has node:sqlite (betterSqlite3);
  // until then the error says why and what works now. A nativeBinding the program passes is used as it is.
  'better-sqlite3/lib/binding.js': {
    for: 'better-sqlite3',
    wrap: (exports) => ({
      ...exports,
      getBinding(nativeBinding) {
        try {
          return exports.getBinding(nativeBinding);
        } catch (error) {
          if (nativeBinding != null) throw error;
          return betterSqlite3(error);
        }
      },
    }),
  },
  // Rollup 4 (Vite 7 and older, tsup) loads its parser and hashes from a native binding, and dist/native.js throws
  // on a platform there is none for, wasm32 included. @rollup/wasm-node is rollup built with the same Rust code
  // for WebAssembly, released with every version of rollup; its dist/native.js exports the same functions.
  'rollup/dist/native.js': {
    for: 'rollup',
    install: (version) => `@rollup/wasm-node@${version}`,
    file: 'dist/native.js',
    override: (version) => `"overrides": { "rollup": "npm:@rollup/wasm-node@${version}" }`,
  },
};

/**
 * better-sqlite3's addon (its Database, Statement and Backup classes, initialize()) in a box, which failed to load
 * with `error`. Where the box's Node.js has node:sqlite, a binding over its DatabaseSync goes here (see
 * docs/node-addons.md, SQLite); without, this throws why, with what to use now.
 */
function betterSqlite3(error) {
  const err = new Error(`h5box: better-sqlite3 has no build for a box (linux-wasm32): its addon is machine code for a real CPU. ${advice('better-sqlite3')}`);
  throw Object.assign(err, { code: 'H5BOX_NO_WASM_BUILD', cause: error });
}

// What to use instead of native packages that publish no WebAssembly build, by package (see the header).
const ALTERNATIVES = {
  'better-sqlite3': 'node-sqlite3-wasm (SQLite in WebAssembly, the database in a file) or sql.js (in memory)',
  sqlite3: 'node-sqlite3-wasm (SQLite in WebAssembly, the database in a file) or sql.js (in memory)',
  bcrypt: 'bcryptjs (the same hashes in JavaScript) or @node-rs/bcrypt (a WebAssembly build in a box)',
  argon2: '@node-rs/argon2 (a WebAssembly build in a box) or hash-wasm',
  canvas: 'no WebAssembly build of node-canvas exists; canvaskit-wasm is Skia in WebAssembly (another API)',
  'node-sass': 'sass (Dart Sass in JavaScript, which node-sass itself recommends; Vite and webpack take it as is)',
  'sodium-native': 'libsodium-wrappers (libsodium in WebAssembly)',
  'tree-sitter': 'web-tree-sitter (tree-sitter in WebAssembly)',
  'onnxruntime-node': 'onnxruntime-web (ONNX Runtime in WebAssembly)',
  '@resvg/resvg-js': '@resvg/resvg-wasm (the same renderer in WebAssembly)',
  bufferutil: 'nothing: ws works without it (it is an optional speed-up)',
  'utf-8-validate': 'nothing: ws works without it (it is an optional speed-up)',
  'msgpackr-extract': 'nothing: msgpackr works without it (it is an optional speed-up)',
  'cpu-features': 'nothing: ssh2 works without it (it is optional)',
  re2: 'RegExp (or re2-wasm, RE2 in WebAssembly)',
};

/** What to use instead of native package `name`, as a sentence. */
function advice(name) {
  const instead = name && ALTERNATIVES[name];
  return `${instead ? `Instead of ${name}, use ${instead}. ` : ''}A package may publish a WebAssembly build under another name ` +
    '(napi-rs packages: <name>-wasm32-wasi), or have a JavaScript alternative; see "Native addons" in h5box\'s docs (docs/node-addons.md).';
}

const EXECUTABLES = {
  // esbuild's install script and JavaScript API run the native executable for the platform, and throw on one they do
  // not know (linux wasm32 included) unless ESBUILD_BINARY_PATH names the executable. esbuild-wasm is the same Go
  // code for WebAssembly, released with every version of esbuild; its bin/esbuild takes the same arguments.
  esbuild: {
    for: 'esbuild',
    env: 'ESBUILD_BINARY_PATH',
    install: (version) => `esbuild-wasm@${version}`,
    // The JavaScript API runs the executable as `esbuild --service=<its version>` and wants that version; else
    // (the command line) the esbuild installed where it runs.
    versionFrom: (args) => args.find((a) => a.startsWith('--service='))?.slice('--service='.length),
    commands: { esbuild: 'bin/esbuild' },
    override: (version) => `"overrides": { "esbuild": "npm:esbuild-wasm@${version}" }`,
  },
};

/** The version of package `name` that `from` (a file) belongs to or sits under, or null. */
function versionOf(name, from) {
  return packageAt(name, from)?.version ?? null;
}

/** Package `name` that `from` (a file) belongs to or sits under: { dir, version }, or null. */
function packageAt(name, from) {
  for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
    for (const pkgDir of [dir, path.join(dir, 'node_modules', name)]) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
        if (pkg.name === name && typeof pkg.version === 'string') return { dir: pkgDir, version: pkg.version };
      } catch {}
    }
    if (dir === path.dirname(dir)) return null;
  }
}

function cacheRoot() {
  const base = process.env.XDG_CACHE_HOME || path.join(process.env.HOME || require('node:os').homedir(), '.cache');
  return path.join(base, 'h5box', 'standins');
}

const WHY = 'publishes no build for linux-wasm32 (this box)';

/**
 * The directory of the installed package `spec` (name@range), installing it
 * with the box's npm first if it is not in the cache yet. An entry with `local`
 * first takes the package of exactly that version in a node_modules above
 * `from` (a file).
 */
function ensure(spec, entry, version, from) {
  const pkgName = spec.slice(0, spec.lastIndexOf('@'));
  const local = entry.local && from ? packageAt(pkgName, from) : null;
  if (local && local.version === version) return local.dir;
  const root = path.join(cacheRoot(), spec);
  const dir = path.join(root, 'node_modules', pkgName);
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;

  const cli = path.resolve(process.execPath, '../../lib/node_modules/npm/bin/npm-cli.js');
  const home = root.replace(process.env.HOME || '\0', '~');
  const role = entry.role ?? 'in its place';
  process.stderr.write(`h5box: ${entry.for} ${entry.why ?? WHY}; installing ${spec} ${role} into ${home} (once)\n`);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(root), '.install-'));
  // --global=false: an npm install -g that runs a stand-in (esbuild's install script) passes its settings on.
  const args = [cli, 'install', spec, '--prefix', tmp, '--global=false', '--no-save', '--no-package-lock', '--no-audit',
    '--no-fund', '--ignore-scripts', '--prefer-offline', '--loglevel=error'];
  const r = require('node:child_process').spawnSync(process.execPath, args, { cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'node_modules', pkgName, 'package.json'))) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const why = r.error ? `npm did not run: ${r.error.message}${fs.existsSync(cli) ? '' : ` (${cli})`}` : npmFailure(spec, r);
    const err = new Error(
      `${entry.for}${version ? ` ${version}` : ''} ${entry.why ?? WHY}, so h5box installs ${spec} ${role} ` +
        `when it is first needed, and that failed: ${why}.\n` +
        `To install it ahead of time, run this while the registry can be reached:\n  npm install ${spec} --prefix ${home}\n` +
        `or do without the stand-in: add\n  ${entry.override(version)}\nto package.json, remove node_modules and ` +
        'package-lock.json, and run npm install.',
    );
    err.code = 'H5BOX_STANDIN_UNAVAILABLE';
    throw err;
  }
  try {
    fs.renameSync(tmp, root);
  } catch (e) {
    // Another process installed it first.
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!fs.existsSync(path.join(dir, 'package.json'))) throw e;
  }
  return dir;
}

/** Why an npm install of `spec` failed, in a sentence: the kind of failure, then npm's own first line and its log. */
function npmFailure(spec, r) {
  const lines = String(r.stderr ?? '').split('\n').map((l) => l.replace(/^npm (?:error|ERR!) ?/, '').trim());
  const code = lines.find((l) => l.startsWith('code '))?.slice(5);
  const detail = lines.find((l) => l && !/^(code|syscall|errno) /.test(l) && !/^(?:404|A complete log)\s*$/.test(l) && !l.startsWith('A complete log'));
  const log = lines.find((l) => l.startsWith('A complete log'))?.replace(/^.*: /, '');
  const registry = process.env.npm_config_registry || 'https://registry.npmjs.org/';
  const kind = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTCACHED)$/.test(code ?? '')
    ? `the npm registry (${registry}) could not be reached`
    : code === 'E404' ? `the npm registry (${registry}) has no ${spec}` : `npm exited with status ${r.status}`;
  return `${kind}${code || detail ? ` (npm: ${[code, detail].filter(Boolean).join(': ')})` : ''}${log ? `; npm's log: ${log}` : ''}`;
}

function entryFor(name) {
  const entry = PACKAGES[name] ?? FILES[name] ?? EXECUTABLES[name];
  if (!entry) throw new Error(`h5box: no stand-in named ${name}`);
  return entry;
}

/** What require(name) returns: called by the stand-in package's index.js with its module. */
function binding(name, module) {
  const entry = entryFor(name);
  if (entry.missing) {
    const err = new Error(`h5box: ${entry.missing}.`);
    err.code = 'H5BOX_NO_WASM_BUILD';
    throw err;
  }
  const from = module.parent?.filename ?? path.join(process.cwd(), 'package.json');
  const version = versionOf(entry.for, from);
  if (!version) throw new Error(`h5box: ${name} stands in for ${entry.for}, which is not installed where ${from} is`);
  let dir;
  try {
    dir = ensure(entry.install(version), entry, version, from);
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE' || !entry.exports) throw err;
    return Object.fromEntries(entry.exports.map((fn) => [fn, () => { throw err; }]));
  }
  if (!entry.exports) return require(dir);
  const mod = entry.binding(dir);
  return Object.fromEntries(entry.exports.map((fn) => [fn, mod[fn]]));
}

/**
 * Called by the runtime before file `name` (see FILES) runs, with its module: one that only explains stops the
 * process here; one that stands in `instead` of the file gives the module its exports and returns true (the file
 * does not run).
 */
function enter(name, module) {
  const entry = entryFor(name);
  if (entry.explain) {
    process.stderr.write(entry.explain());
    process.exit(1);
  }
  if (!entry.instead) return false;
  const version = versionOf(entry.for, module.filename);
  module.exports = entry.instead(ensure(entry.install(version), entry, version, module.filename));
  return true;
}

/** The exports of file `name` (see FILES), which loaded: its own, or what the entry's wrap() makes of them. */
function wrap(name, module) {
  const entry = entryFor(name);
  return entry.wrap ? entry.wrap(module.exports, module) : module.exports;
}

/** The exports of file `name` (see FILES), whose module threw `error` as it loaded: called by the runtime. */
function file(name, module, error) {
  const entry = entryFor(name);
  const version = versionOf(entry.for, module.filename);
  if (!version) throw error;
  try {
    const dir = ensure(entry.install(version), entry, version, module.filename);
    return typeof entry.file === 'function' ? entry.file(dir) : require(path.join(dir, entry.file));
  } catch (err) {
    if (err.code === 'H5BOX_STANDIN_UNAVAILABLE') err.cause = error;
    throw err;
  }
}

/**
 * The version of package `name` that the script our parent runs belongs to (esbuild's bin/esbuild execs the
 * stand-in, wherever that esbuild is installed: globally, in npx's cache), or null.
 */
function parentsVersion(name) {
  let args = [];
  try {
    args = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0').slice(1);
  } catch {}
  for (const arg of args) {
    let dir;
    try {
      // Through links (/usr/bin/esbuild, node_modules/.bin/esbuild); a relative path is the parent's, whose
      // working directory we have.
      dir = path.dirname(fs.realpathSync(arg));
    } catch {
      continue;
    }
    for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const json = path.join(dir, 'package.json');
      if (!fs.existsSync(json)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(json, 'utf8'));
        if (pkg.name === name && typeof pkg.version === 'string') return pkg.version;
      } catch {}
      break;
    }
  }
  return null;
}

/** Runs command `command` in place of the missing executable (the stand-in package's lib/<command>, or bin/<name>). */
function run(name, command) {
  const entry = entryFor(name);
  const version = entry.versionFrom?.(process.argv.slice(2)) ?? parentsVersion(entry.for) ?? versionOf(entry.for, path.join(process.cwd(), 'package.json'));
  let dir;
  try {
    // An entry that says where its version comes from installs that version (tsc's does not need one).
    if (!version && entry.versionFrom) {
      const err = new Error(`h5box cannot tell which version of ${entry.for} to stand in for: no ${entry.for} package runs this, and none is installed in ${process.cwd()} or above`);
      throw Object.assign(err, { code: 'H5BOX_STANDIN_UNAVAILABLE' });
    }
    dir = ensure(entry.install(version), entry, version);
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE') throw err;
    process.stderr.write(`${command}: ${err.message}\n`);
    process.exit(1);
  }
  const script = path.join(dir, entry.commands[command]);
  process.argv = [process.argv[0], script, ...process.argv.slice(2)];
  // The stdio streams first: esbuild-wasm's bin/esbuild sends fs.writeSync to fd 1 and 2 through them, and a stream
  // made after that for a file (output redirected, or a box's stdio) writes with that fs.writeSync, endlessly, as in Node.
  void process.stdout, process.stderr;
  require(script);
}

module.exports = { PACKAGES, FILES, EXECUTABLES, ALTERNATIVES, advice, binding, enter, file, run, wrap };
