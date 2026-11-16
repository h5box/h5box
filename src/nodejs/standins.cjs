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
// An entry with only `missing` explains why there is nothing to stand in. When
// the package cannot be installed, a binding still loads (loaders tend to
// swallow errors and report a missing file instead) and each function throws
// the reason; a command prints it and exits with 1; a file throws it.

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

const PACKAGES = {
  // lightningcss/node/index.js requires lightningcss-<platform>-<arch>-<libc>; detect-libc finds no libc in a box (gnu).
  'lightningcss-linux-wasm32-gnu': lightningcss,
  'lightningcss-linux-wasm32-musl': lightningcss,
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

const FILES = {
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
  for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
    for (const file of [path.join(dir, 'package.json'), path.join(dir, 'node_modules', name, 'package.json')]) {
      try {
        const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (pkg.name === name && typeof pkg.version === 'string') return pkg.version;
      } catch {}
    }
    if (dir === path.dirname(dir)) return null;
  }
}

function cacheRoot() {
  const base = process.env.XDG_CACHE_HOME || path.join(process.env.HOME || require('node:os').homedir(), '.cache');
  return path.join(base, 'h5box', 'standins');
}

/**
 * The directory of the installed package `spec` (name@range), installing it
 * with the box's npm first if it is not in the cache yet.
 */
function ensure(spec, entry, version) {
  const pkgName = spec.slice(0, spec.lastIndexOf('@'));
  const root = path.join(cacheRoot(), spec);
  const dir = path.join(root, 'node_modules', pkgName);
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;

  const cli = path.resolve(process.execPath, '../../lib/node_modules/npm/bin/npm-cli.js');
  const home = root.replace(process.env.HOME || '\0', '~');
  process.stderr.write(`h5box: ${entry.for} publishes no build for linux-wasm32 (this box); installing ${spec} in its place into ${home} (once)\n`);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(root), '.install-'));
  // --global=false: an npm install -g that runs a stand-in (esbuild's install script) passes its settings on.
  const args = [cli, 'install', spec, '--prefix', tmp, '--global=false', '--no-save', '--no-package-lock', '--no-audit',
    '--no-fund', '--ignore-scripts', '--prefer-offline', '--loglevel=error'];
  const r = require('node:child_process').spawnSync(process.execPath, args, { cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'node_modules', pkgName, 'package.json'))) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const why = r.error ? `${r.error.message}${fs.existsSync(cli) ? '' : ` (${cli})`}` : (r.stderr || `npm exited with status ${r.status}`).trim();
    const err = new Error(
      `${entry.for}${version ? ` ${version}` : ''} publishes no build for linux-wasm32 (this box), and ${spec}, which h5box ` +
        `installs in its place, could not be installed:\n  ${why.split('\n').join('\n  ')}\n` +
        `Run the command again when the registry can be reached, or put ${spec} in place of ${entry.for} yourself: add\n` +
        `  ${entry.override(version)}\nto package.json, remove node_modules and package-lock.json, and run npm install.`,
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
  let mod;
  try {
    mod = entry.binding(ensure(entry.install(version), entry, version));
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE') throw err;
    mod = Object.fromEntries(entry.exports.map((fn) => [fn, () => { throw err; }]));
  }
  return Object.fromEntries(entry.exports.map((fn) => [fn, mod[fn]]));
}

/** The exports of file `name` (see FILES), whose module threw `error` as it loaded: called by the runtime. */
function file(name, module, error) {
  const entry = entryFor(name);
  const version = versionOf(entry.for, module.filename);
  if (!version) throw error;
  try {
    return require(path.join(ensure(entry.install(version), entry, version), entry.file));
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

module.exports = { PACKAGES, FILES, EXECUTABLES, binding, file, run };
