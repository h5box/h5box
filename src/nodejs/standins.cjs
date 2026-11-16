'use strict';
// Stand-ins for native npm packages that publish no build for the box's
// platform. A box is linux-wasm32 (process.arch is wasm32), so npm installs
// the WebAssembly builds napi-rs packages publish (rolldown's), but some
// packages load a platform package that does not exist for wasm32 and fail
// although a WebAssembly build of the same code is published under another
// name (lightningcss-wasm), or their command has a JavaScript equivalent
// (TypeScript 7's compiler is a Go port of TypeScript 6).
//
// This file is not part of the runtime bundle: tools/mkrootfs.mjs installs it
// as /usr/lib/h5box/standins.cjs, and for each name in STANDINS a package of
// that name in /usr/lib/node, Node's global folder: require() looks there
// last, and in a box import and import.meta.resolve do too (bindings/esm.ts).
// No node_modules directory outside the project: npm takes the nearest one
// for the project's root. The project's own files stay as they are. When a stand-in is first loaded it
// installs what it needs with the box's npm into the user's cache directory
// ($XDG_CACHE_HOME or ~/.cache, then h5box/standins/<spec>), once.
//
// Adding a package: one entry below. `for` is the package that loads the
// missing one, `install(version)` the npm spec to install (version is `for`'s
// installed version), `override(version)` what to put in package.json to do
// without the stand-in, and either `exports` with `binding(dir)` (the native
// module's functions, taken from what binding() returns for the installed
// package's directory) or `commands` (name -> script in that directory, run in
// place of the missing executable). An entry with only `missing` explains why
// there is nothing to stand in. When the package cannot be installed, the
// binding still loads (loaders tend to swallow errors and report a missing
// file instead) and each function throws the reason.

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

const STANDINS = {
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
function ensure(spec, entry, name, version) {
  const pkgName = spec.slice(0, spec.lastIndexOf('@'));
  const root = path.join(cacheRoot(), spec);
  const dir = path.join(root, 'node_modules', pkgName);
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;

  const cli = path.resolve(process.execPath, '../../lib/node_modules/npm/bin/npm-cli.js');
  const home = root.replace(process.env.HOME || '\0', '~');
  process.stderr.write(`h5box: ${entry.for} publishes no build for linux-wasm32 (this box); installing ${spec} in its place into ${home} (once)\n`);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(root), '.install-'));
  const args = [cli, 'install', spec, '--prefix', tmp, '--no-save', '--no-package-lock', '--no-audit', '--no-fund',
    '--ignore-scripts', '--prefer-offline', '--loglevel=error'];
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
  const entry = STANDINS[name];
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
    mod = entry.binding(ensure(entry.install(version), entry, name, version));
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE') throw err;
    mod = Object.fromEntries(entry.exports.map((fn) => [fn, () => { throw err; }]));
  }
  return Object.fromEntries(entry.exports.map((fn) => [fn, mod[fn]]));
}

/** Runs command `command` in place of the missing executable (the stand-in package's lib/<command>). */
function run(name, command) {
  const entry = entryFor(name);
  const version = versionOf(entry.for, path.join(process.cwd(), 'package.json'));
  let dir;
  try {
    dir = ensure(entry.install(version), entry, name, version);
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE') throw err;
    process.stderr.write(`${command}: ${err.message}\n`);
    process.exit(1);
  }
  const script = path.join(dir, entry.commands[command]);
  process.argv = [process.argv[0], script, ...process.argv.slice(2)];
  require(script);
}

module.exports = { STANDINS, binding, run };
