// Packages with native addons in a box (docs/node-addons.md). Tailwind CSS 4
// with its Vite plugin, installed into a new project (npm picks oxide's and
// rolldown's wasm32-wasi builds; lightningcss's stand-in), builds what native
// Node builds; sharp (npm picks its WebAssembly build); the stand-ins that
// install a package's WebAssembly build: oxc-parser's wasm32-wasi build
// (published, not listed for npm), @parcel/watcher's on @parcel/watcher-wasm,
// @swc/core's binding on @swc/wasm, sass-embedded's exports from sass;
// better-sqlite3's binding and node-gyp's stand-in, which say why they cannot
// work in a box; and process.dlopen: a Node-API addon built for WebAssembly
// (tests/programs/addons) loads, machine code is refused with the reason.
// Fixtures vite-tailwind, addons, addons-standins and standins
// (tools/nodejs/fetch-fixtures.mjs), served by a registry in the box: no
// internet. Skips itself without the Node.js runtime, npm, BusyBox or the
// fixtures.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { H5Box, Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, hasApp, hasNode } from './helpers.ts';
import { APP, appTools, bootApp, hostTree, nativeCopy } from './node-apps.ts';

const missing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
    ? 'needs demo/apps/npm.tar.gz (node tools/nodejs/build.mjs)'
    : !hasApp('busybox') && 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)';
const ADDON = join(import.meta.dirname, '../programs/addons/bin/napi-basic.node');

/** The first 64 bytes of an x86-64 ELF shared object: what a native addon built on a Linux PC starts with. */
function elfHeader(): Uint8Array {
  const b = new Uint8Array(64);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  b[16] = 3; // ET_DYN
  b[18] = 0x3e; // EM_X86_64
  return b;
}

describe('process.dlopen and node-gyp in a box', { skip: missing }, () => {
  let box: H5Box;
  let kernel: Kernel;
  let dir: string;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'h5box-addons-'));
    writeFileSync(join(dir, 'package.json'), '{ "name": "app", "version": "1.0.0" }\n');
    ({ box, kernel } = await bootApp(dir));
  });
  after(async () => {
    await box?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const { sh } = appTools(() => ({ box, kernel }));

  it('loads a Node-API addon built for WebAssembly: functions, strings, calls back into JavaScript, errors', async () => {
    kernel.writeFile(`${APP}/napi-basic.node`, new Uint8Array(readFileSync(ADDON)), 0o644);
    const r = await sh(`node -e "
      const a = require('./napi-basic.node');
      console.log(Object.keys(a).join(), a.arch, a.add(1, 2), a.greet('box'), a.call((x) => x * 2, 21));
      try { a.add('x'); } catch (e) { console.log(e.code, e.message); }
      const m = { exports: {} };
      process.dlopen(m, process.cwd() + '/napi-basic.node');
      console.log(typeof m.exports.greet, m.exports !== a);
    "`);
    assert.equal(r.code, 0, r.out);
    // No warning that WASI is experimental: the addon does not use it, nor does loading it.
    assert.equal(r.out, 'add,greet,call,arch wasm32 3 hello, box 42\nEINVAL add() takes two numbers\nfunction true\n');
  });

  it('refuses machine code with what it is and what to use instead, as ERR_DLOPEN_FAILED', async () => {
    kernel.mkdirp(`${APP}/node_modules/better-sqlite3/build/Release`);
    kernel.writeFile(`${APP}/node_modules/better-sqlite3/build/Release/better_sqlite3.node`, elfHeader(), 0o644);
    kernel.writeFile(`${APP}/macho.node`, new Uint8Array([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1]), 0o644);
    const r = await sh(`node -e "
      for (const f of ['./node_modules/better-sqlite3/build/Release/better_sqlite3.node', './macho.node', './missing.node']) {
        try { process.dlopen({ exports: {} }, require('path').resolve(f)); } catch (e) { console.log(e.code + ': ' + e.message); }
      }
    "`);
    const lines = r.out.split('\n');
    assert.match(lines[0], /^ERR_DLOPEN_FAILED: \/root\/app\/node_modules\/better-sqlite3\/build\/Release\/better_sqlite3\.node is a native addon, an ELF shared object for x86-64 \(Linux, FreeBSD\): machine code for a real CPU, which a box cannot run/);
    assert.match(lines[0], /Instead of better-sqlite3, use node-sqlite3-wasm/);
    assert.match(lines[1], /^ERR_DLOPEN_FAILED: \/root\/app\/macho\.node is a native addon, a Mach-O library \(macOS\)/);
    assert.equal(lines[2], 'ERR_DLOPEN_FAILED: /root/app/missing.node: cannot open shared object file: No such file or directory');
  });

  it('says why node-gyp cannot compile an addon in a box when npm runs it, whichever way the package asks', async () => {
    // One package runs node-gyp from its install script; the other has only a binding.gyp, for which npm runs it.
    for (const [name, scripts] of [['native-thing', { install: 'node-gyp rebuild' }], ['gyp-only', undefined]] as const) {
      kernel.mkdirp(`/tmp/${name}`);
      kernel.writeFile(`/tmp/${name}/package.json`, JSON.stringify({ name, version: '1.0.0', scripts }), 0o644);
      kernel.writeFile(`/tmp/${name}/binding.gyp`, "{ 'targets': [{ 'target_name': 'x', 'sources': ['x.c'] }] }\n", 0o644);
    }
    const pack = await sh('npm pack /tmp/native-thing /tmp/gyp-only --silent');
    assert.equal(pack.code, 0, pack.out);
    for (const name of ['native-thing', 'gyp-only']) {
      const r = await sh(`npm install ./${name}-1.0.0.tgz --no-audit --no-fund --offline`);
      assert.notEqual(r.code, 0, r.out);
      assert.match(r.out, new RegExp(`h5box: ${name}@1\\.0\\.0 compiles a native addon with node-gyp, which cannot work in a box: a box has no C/C\\+\\+ compiler`), r.out);
      assert.doesNotMatch(r.out, /gyp ERR!/);
    }
  });
});

const TAILWIND: Record<string, string> = {
  'vite.config.js': "import { defineConfig } from 'vite';\nimport tailwindcss from '@tailwindcss/vite';\nexport default defineConfig({ plugins: [tailwindcss()] });\n",
  'style.css': '@import "tailwindcss";\n',
  'index.html': '<!doctype html>\n<html><head><link rel="stylesheet" href="/style.css"></head>\n<body><div class="flex p-4 text-red-500 md:grid">box</div></body></html>\n',
};

describe('Tailwind CSS 4 with Vite in a box', {
  skip: missing || ((!fixtureDir('vite-tailwind') || !fixtureDir('standins')) && 'needs the vite-tailwind and standins fixtures (node tools/nodejs/fetch-fixtures.mjs vite-tailwind standins)'),
}, () => {
  let box: H5Box;
  let kernel: Kernel;
  let dir: string;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'h5box-tw-'));
    writeFileSync(join(dir, 'package.json'), '{ "name": "app", "version": "1.0.0", "type": "module" }\n');
    for (const [name, text] of Object.entries(TAILWIND)) writeFileSync(join(dir, name), text);
    ({ box, kernel } = await bootApp(dir, 'vite-tailwind', 'standins'));
  });
  after(async () => {
    await box?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const { sh, boxTree } = appTools(() => ({ box, kernel }));

  it('installs it as its docs say (npm picks oxide\'s and rolldown\'s wasm32-wasi builds) and builds what native Node builds', async () => {
    const install = await sh('npm install tailwindcss@4.3.5 @tailwindcss/vite@4.3.5 vite@8.3.8 --no-audit --no-fund && ls node_modules/@tailwindcss node_modules/@rolldown');
    assert.equal(install.code, 0, install.out);
    assert.match(install.out, /^oxide-wasm32-wasi$/m);
    assert.match(install.out, /^binding-wasm32-wasi$/m);
    const r = await sh('npx vite build');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /installing lightningcss-wasm@1\.33\.0 in its place/);
    const built = await boxTree(`${APP}/dist`);
    const css = [...built].find(([name]) => name.endsWith('.css'));
    assert.ok(css, [...built.keys()].join());
    const text = Buffer.from(css[1], 'base64').toString();
    for (const rule of ['.flex{display:flex}', '.p-4{padding:calc(var(--spacing) * 4)}', '.text-red-500{color:var(--color-red-500)}']) assert.ok(text.includes(rule), rule);
    // Native Node, with the same WebAssembly builds (it has no native ones for them in this fixture either).
    const copy = nativeCopy(fixtureDir('vite-tailwind')!, { lightningcss: join(fixtureDir('standins')!, 'node_modules/lightningcss-wasm') });
    try {
      for (const [name, text] of Object.entries(TAILWIND)) writeFileSync(join(copy, name), text);
      const native = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { cwd: copy, encoding: 'utf8' });
      assert.equal(native.status, 0, native.stderr);
      assert.deepEqual(built, hostTree(join(copy, 'dist')));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

const fixture = fixtureDir('addons');
const skipFixtures = missing ||
  ((!fixture || !fixtureDir('addons-standins')) && 'needs the addons and addons-standins fixtures (node tools/nodejs/fetch-fixtures.mjs addons addons-standins)');

describe('packages with native addons in a box', { skip: skipFixtures }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => ({ box, kernel } = await bootApp(fixture!, 'addons-standins')));
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  /** A script for node in the app, written as a file (a shell quotes nothing in it). */
  const node = async (name: string, code: string) => {
    kernel.writeFile(`${APP}/${name}`, code, 0o644);
    return sh(`node ${name}`);
  };

  it('runs sharp: npm installs its WebAssembly build', async () => {
    const r = await node('sharp.cjs', "const sharp = require('sharp');\n" +
      "sharp({ create: { width: 40, height: 30, channels: 3, background: '#ff0000' } }).png().toBuffer()\n" +
      '  .then((png) => sharp(png).resize(20).jpeg().toBuffer({ resolveWithObject: true }))\n' +
      '  .then(({ info }) => console.log(info.format, info.width, info.height, Object.keys(sharp.versions).includes(\'vips\')));\n');
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, 'jpeg 20 15 true\n');
  });

  it('runs oxc-parser on its wasm32-wasi build, which it publishes but npm does not install: the stand-in installs it', async () => {
    const r = await node('oxc.cjs', "const { parseSync } = require('oxc-parser');\n" +
      "const { program } = parseSync('a.ts', 'const a: number = 1;\\nexport default a;');\n" +
      "console.log(program.body.map((s) => s.type).join());\n");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^h5box: oxc-parser publishes its WebAssembly build as @oxc-parser\/binding-wasm32-wasi but leaves it out of the packages npm installs; installing @oxc-parser\/binding-wasm32-wasi@0\.159\.0 for it into/);
    assert.match(r.out, /\nVariableDeclaration,ExportDefaultDeclaration\n$/);
  });

  it('watches with @parcel/watcher on @parcel/watcher-wasm: events, ignore patterns, snapshots', async () => {
    const r = await node('watch.cjs', "const fs = require('fs');\nconst watcher = require('@parcel/watcher');\n" +
      "const seen = new Set();\nconst tick = () => new Promise((r) => setTimeout(r, 300));\nfs.mkdirSync('w/sub', { recursive: true });\n" +
      "(async () => {\n" +
      "  const sub = await watcher.subscribe('w', (err, events) => { for (const e of events) seen.add(`${e.type} ${e.path.slice(process.cwd().length + 3)}`); }, { ignore: ['**/*.log'] });\n" +
      "  await tick();\n  fs.writeFileSync('w/a.txt', '1'); fs.writeFileSync('w/sub/b.txt', '1'); fs.writeFileSync('w/skip.log', '1');\n" +
      "  await tick();\n  fs.unlinkSync('w/sub/b.txt');\n  await tick();\n  await sub.unsubscribe();\n" +
      "  console.log(['create a.txt', 'create sub/b.txt', 'delete sub/b.txt'].every((e) => seen.has(e)), [...seen].some((e) => e.endsWith('.log')));\n" +
      "  await watcher.writeSnapshot('w', 'snap');\n  fs.writeFileSync('w/c.txt', '1');\n" +
      "  console.log((await watcher.getEventsSince('w', 'snap')).map((e) => `${e.type} ${e.path.slice(process.cwd().length + 3)}`).join());\n" +
      "})();\n");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^h5box: @parcel\/watcher publishes no build for linux-wasm32 \(this box\); installing @parcel\/watcher-wasm@2\.5\.1 in its place/);
    assert.match(r.out, /\ntrue false\ncreate c\.txt\n$/);
  });

  it('says why better-sqlite3 cannot open a database in a box, and what works instead', async () => {
    // It installs (prebuilds for six platforms, no install script) and loads; its binding is wanted at new Database().
    const r = await node('bsq.cjs', "const Database = require('better-sqlite3');\n" +
      "try { new Database(':memory:'); } catch (e) { console.log(e.code, e.message, '|', e.cause && e.cause.code); }\n" +
      "try { new Database(':memory:', { nativeBinding: '/nowhere/x.node' }); } catch (e) { console.log(e.code); }\n");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^H5BOX_NO_WASM_BUILD h5box: better-sqlite3 has no build for a box \(linux-wasm32\): its addon is machine code for a real CPU\. Instead of better-sqlite3, use node-sqlite3-wasm [^\n]* \| MODULE_NOT_FOUND\n/);
    // A binding the program names itself is its own business.
    assert.match(r.out, /\nMODULE_NOT_FOUND\n$/);
  });

  it('compiles Sass with sass-embedded: its exports are those of sass, the same Dart Sass in JavaScript', async () => {
    const script = "const sass = require(process.argv[2]);\n" +
      "console.log(JSON.stringify([sass.compileString('$c: red;\\n.a { .b { color: $c; } }', { style: 'compressed' }).css, typeof sass.initAsyncCompiler, sass.info.split('\\t')[0]]));\n";
    const r = await node('sass.cjs', script.replace('process.argv[2]', "'sass-embedded'"));
    assert.equal(r.code, 0, r.out);
    const native = spawnSync(process.execPath, ['-e', script.replace('process.argv[2]', JSON.stringify(join(fixture!, 'node_modules/sass')))], { encoding: 'utf8' });
    assert.equal(native.status, 0, native.stderr);
    assert.equal(r.out, native.stdout);
    assert.match(r.out, /^\[".a .b\{color:red\}","function","dart-sass"\]\n$/);
  });

  it('compiles with @swc/core on @swc/wasm as @swc/wasm does: transform, parse, print, minify', async () => {
    const script = "const swc = require(process.argv[2]);\nconst out = [];\n" +
      "const ts = 'const a: number = 1;\\nexport default <b>{a}</b>;\\n';\n" +
      "const opts = { jsc: { parser: { syntax: 'typescript', tsx: true }, target: 'es2020' }, module: { type: 'commonjs' } };\n" +
      "out.push(swc.transformSync(ts, opts).code);\n" +
      "out.push(swc.printSync(swc.parseSync('let x = 1 + 2', { syntax: 'ecmascript' })).code);\n" +
      "out.push(swc.minifySync('function add(a, b) { return a + b }\\nconsole.log(add(1, 2))', { compress: true, mangle: true }).code);\n" +
      "swc.transform(ts, opts).then((r) => { out.push(r.code); console.log(JSON.stringify(out)); });\n";
    const r = await node('swc.cjs', script.replace('process.argv[2]', "'@swc/core'"));
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^h5box: @swc\/core publishes no build for linux-wasm32 \(this box\); installing @swc\/wasm@1\.16\.22 in its place/);
    // @swc/wasm itself, on this machine, gives the same.
    const dir = mkdtempSync(join(tmpdir(), 'h5box-swc-'));
    try {
      writeFileSync(join(dir, 'swc.cjs'), script);
      const wasm = join(fixtureDir('addons-standins')!, 'node_modules/@swc/wasm');
      const native = spawnSync(process.execPath, [join(dir, 'swc.cjs'), wasm], { encoding: 'utf8' });
      assert.equal(native.status, 0, native.stderr);
      assert.equal(r.out.slice(r.out.indexOf('\n') + 1), native.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
