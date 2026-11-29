// The experimental Node.js runtime (src/nodejs, tools/nodejs/build.mjs):
// JavaScript programs as box processes, Node's lib/ over kernel calls. Skips
// itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, installFile, type H5Box } from '../../src/node/index.ts';
import { APPS_DIR, NODE_RUNTIME, boot, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  /** Writes `files` into the box, then runs node with `args`. */
  const node = async (args: string[], files: Record<string, string> = {}, opts: { stdin?: string; env?: Record<string, string>; cwd?: string } = {}) => {
    for (const [path, text] of Object.entries(files)) {
      t.kernel.mkdirp(path.slice(0, path.lastIndexOf('/')) || '/');
      t.kernel.writeFile(path, text, 0o755);
    }
    return t.exec(['/usr/bin/node', ...args], { cwd: '/tmp', ...opts });
  };

  it('runs a script with its arguments, environment and working directory', async () => {
    const r = await node(['/tmp/args.js', 'a', 'b c'], {
      '/tmp/args.js': 'console.log(JSON.stringify([process.argv.slice(1), process.env.GREETING, process.cwd(), process.execPath]));',
    }, { env: { GREETING: 'hi' }, cwd: '/root' });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [['/tmp/args.js', 'a', 'b c'], 'hi', '/root', '/usr/bin/node']);
  });

  it('evaluates and prints code, reads stdin, writes stderr', async () => {
    assert.equal((await node(['-p', '6 * 7'])).stdout, '42\n');
    const r = await node(['-e', 'process.stdin.on("data", (d) => console.error("got " + d))'], {}, { stdin: 'input' });
    assert.equal(r.stderr, 'got input\n');
    assert.match((await node(['--version'])).stdout, /^v\d+\.\d+\.\d+\n$/);
  });

  it('opens its standard streams again by /dev/stdin and /dev/stdout, its own and its children\'s (socket pairs here)', async () => {
    const script = `
      const fs = require('fs');
      const cp = require('child_process');
      const input = fs.readFileSync('/dev/stdin', 'utf8');
      if (process.argv[2] === 'child') fs.writeFileSync('/dev/stdout', 'child got ' + input + '\\n');
      else {
        fs.writeFileSync('/dev/stdout', 'got ' + input + '\\n');
        const r = cp.spawnSync(process.execPath, [__filename, 'child'], { input: 'sync', encoding: 'utf8' });
        fs.writeFileSync('/dev/stdout', r.stdout);
        const c = cp.spawn(process.execPath, [__filename, 'child']);
        c.stdout.pipe(process.stdout);
        c.stdin.end('async');
      }
    `;
    const r = await node(['/tmp/stdio.js'], { '/tmp/stdio.js': script }, { stdin: 'input' });
    assert.equal(r.stderr, '');
    assert.equal(r.stdout, 'got input\nchild got sync\nchild got async\n');
  });

  it('exits with process.exit(), process.exitCode and uncaught exceptions', async () => {
    assert.equal((await node(['-e', 'process.exit(4); console.log("no")'])).code, 4);
    const code = await node(['-e', 'process.exitCode = 3; process.on("exit", (c) => console.log("exit", c))']);
    assert.deepEqual([code.code, code.stdout], [3, 'exit 3\n']);
    const thrown = await node(['/tmp/throw.js'], { '/tmp/throw.js': 'setTimeout(() => { throw new TypeError("boom"); }, 1);\n' });
    assert.equal(thrown.code, 1);
    assert.match(thrown.stderr, /^\/tmp\/throw\.js:1\n.*\n\s*\^\n\nTypeError: boom\n\s+at /);
    const rejected = await node(['-e', 'Promise.reject(new Error("nope"))']);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /Error: nope/);
    const failed = await node(['/tmp/assert.js'], { '/tmp/assert.js': "const assert = require('assert');\nassert([1].length === 2);\n" });
    assert.match(failed.stderr, /AssertionError \[ERR_ASSERTION\]: The expression evaluated to a falsy value:\n\n {2}assert\(\[1\]\.length === 2\)\n/);
  });

  it('loads CommonJS modules, node_modules packages and JSON', async () => {
    const r = await node(['/app/main.js'], {
      '/app/main.js': "const lib = require('./lib'); const dep = require('dep'); const data = require('./data.json');\n" +
        "console.log(lib(), dep.name, data.x, require('node:path') === require('path'), module.paths[0]);",
      '/app/lib.js': "module.exports = () => 'lib';",
      '/app/data.json': '{"x": 42}',
      '/app/node_modules/dep/package.json': '{"name": "dep", "main": "src/index.js"}',
      '/app/node_modules/dep/src/index.js': "exports.name = 'dep';",
    });
    assert.equal(r.stdout, 'lib dep 42 true /app/node_modules\n', r.stderr);
  });

  it('orders ticks, promise jobs, timers and immediates as Node does', async () => {
    const r = await node(['/tmp/order.js'], {
      '/tmp/order.js': "const out = [];\nsetTimeout(() => out.push('timeout'), 200);\nsetImmediate(() => out.push('immediate'));\n" +
        "process.nextTick(() => out.push('tick'));\nPromise.resolve().then(() => out.push('promise'));\nout.push('sync');\n" +
        "let n = 0; const iv = setInterval(() => { out.push('interval'); if (++n === 2) clearInterval(iv); }, 1);\n" +
        "setTimeout(() => {}, 100000).unref();\nprocess.on('exit', () => console.log(out.filter((x) => x !== 'interval').join(' '), out.filter((x) => x === 'interval').length));",
    });
    assert.equal(r.stdout, 'sync tick promise immediate timeout 2\n', r.stderr);
  });

  it('goes on after handled exceptions, and does not wait for unreferenced timers', async () => {
    const t0 = performance.now();
    const r = await node(['/tmp/handled.js'], {
      '/tmp/handled.js': "process.on('uncaughtException', (e) => console.log('caught', e.message));\n" +
        "setTimeout(() => { throw new Error('a'); }, 1);\nsetTimeout(() => console.log('next timer'), 1);\n" +
        "setImmediate(() => { throw new Error('b'); });\nsetImmediate(() => console.log('next immediate'));\n" +
        "setTimeout(() => console.log('unreferenced'), 20000).unref();",
    });
    assert.deepEqual(r.stdout.split('\n').sort(), ['', 'caught a', 'caught b', 'next immediate', 'next timer'], r.stderr);
    assert.ok(performance.now() - t0 < 10000);
  });

  it('works with files synchronously, with callbacks and with promises', async () => {
    const r = await node(['/tmp/fs.js'], {
      '/tmp/fs.js': "const fs = require('fs'); const assert = require('assert');\n" +
        "fs.mkdirSync('/tmp/d/e', { recursive: true }); fs.writeFileSync('/tmp/d/a.txt', 'hello'); fs.appendFileSync('/tmp/d/a.txt', '!');\n" +
        "assert.equal(fs.readFileSync('/tmp/d/a.txt', 'utf8'), 'hello!'); assert.deepEqual(fs.readdirSync('/tmp/d').sort(), ['a.txt', 'e']);\n" +
        "assert.throws(() => fs.readFileSync('/nope'), { code: 'ENOENT', syscall: 'open', path: '/nope' });\n" +
        "fs.symlinkSync('a.txt', '/tmp/d/l'); assert.equal(fs.realpathSync('/tmp/d/l'), '/tmp/d/a.txt'); assert.ok(fs.lstatSync('/tmp/d/l').isSymbolicLink());\n" +
        "fs.readFile('/tmp/d/a.txt', 'utf8', (err, s) => {\n  assert.equal(s, 'hello!');\n  (async () => {\n" +
        "    const h = await fs.promises.open('/tmp/d/b.txt', 'w'); await h.write('abc'); await h.close();\n" +
        "    assert.equal(await fs.promises.readFile('/tmp/d/b.txt', 'utf8'), 'abc');\n" +
        "    await fs.promises.writeFile('/tmp/d/c', new Uint16Array([0x6261, 0x6463])); assert.equal(fs.readFileSync('/tmp/d/c', 'latin1'), 'abcd');\n" +
        "    await fs.promises.rm('/tmp/d', { recursive: true }); console.log('ok', fs.existsSync('/tmp/d'));\n  })();\n});",
    });
    assert.equal(r.stdout, 'ok false\n', r.stderr);
  });

  it('watches a directory with fs.watch (inotify)', async () => {
    const r = await node(['/tmp/watch.js'], {
      '/tmp/watch.js': "const fs = require('fs'); fs.mkdirSync('/tmp/watched');\n" +
        "const w = fs.watch('/tmp/watched', (type, name) => { console.log(type, name); w.close(); });\nfs.writeFileSync('/tmp/watched/f', 'x');",
    });
    assert.equal(r.stdout, 'rename f\n', r.stderr);
  });

  it('loads ES modules: static and dynamic imports, packages, CommonJS interop, top-level await', async () => {
    const r = await node(['/esm/main.mjs'], {
      '/esm/main.mjs': "import fs, { readFileSync } from 'node:fs';\nimport def, { a, b as bee } from './lib.mjs';\nimport * as ns from './lib.mjs';\n" +
        "import cjs, { named } from './c.cjs';\nimport { stuff } from 'pkg';\nconst dyn = await import('./lib.mjs');\n" +
        "console.log(def(), a, bee, ns.a, typeof readFileSync === typeof fs.statSync, cjs.named, named, stuff, dyn.b, import.meta.filename);",
      '/esm/lib.mjs': 'export const a = 1;\nconst b = 2;\nexport { b };\nexport default function () { return "fn"; }\n',
      '/esm/c.cjs': "exports.named = 'cjs';\n",
      '/esm/node_modules/pkg/package.json': '{"name":"pkg","type":"module","exports":{".":{"import":"./index.js"}}}',
      '/esm/node_modules/pkg/index.js': "await null;\nexport * from './more.js';\n",
      '/esm/node_modules/pkg/more.js': "export const stuff = 'pkg';\n",
    });
    assert.equal(r.stdout, 'fn 1 2 1 true cjs cjs pkg 2 /esm/main.mjs\n', r.stderr);
    // import() from CommonJS goes to the box's loader too.
    const fromCjs = await node(['-e', "import('/esm/lib.mjs').then((m) => console.log(m.a, typeof require))"]);
    assert.equal(fromCjs.stdout, '1 function\n', fromCjs.stderr);
  });

  it('requires ES modules as native Node does: a module with a default export gets __esModule (bundled configs)', async () => {
    // Vite bundles a vite.config.js of a project without "type": "module" to CommonJS, which requires the plugins'
    // .mjs files and reads .default only when __esModule says the default is one (Tailwind CSS's plugin).
    const files: Record<string, string> = {
      'def.mjs': 'export default function plugin() { return "plugin"; }\nexport const a = 1;\n',
      'own.mjs': 'export const __esModule = "own";\nexport default 2;\n',
      'none.mjs': 'export const b = 3;\n',
      'main.cjs': "const interop = (m) => (m && m.__esModule ? m : { default: m });\nconst d = require('./def.mjs');\n" +
        "console.log(interop(d).default(), d.a, d.__esModule, Object.keys(d).join(), Object.prototype.toString.call(d), Object.isExtensible(d));\n" +
        "console.log(require('./own.mjs').__esModule, require('./none.mjs').__esModule, Object.keys(require('./none.mjs')).join());\n",
    };
    const dir = mkdtempSync(join(tmpdir(), 'h5box-reqesm-'));
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      const native = spawnSync(process.execPath, [join(dir, 'main.cjs')], { encoding: 'utf8' });
      assert.equal(native.stdout, 'plugin 1 true __esModule,a,default [object Module] false\nown undefined b\n', native.stderr);
      const r = await node(['/req/main.cjs'], Object.fromEntries(Object.entries(files).map(([name, text]) => [`/req/${name}`, text])));
      assert.equal(r.stdout, native.stdout, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves packages without "exports" from ES modules as native Node does (main, its extensions, index)', async () => {
    const files: Record<string, string> = {
      'main.mjs': "import a from 'with-main';\nimport b from 'main-without-extension';\nimport c from 'main-is-a-directory';\n" +
        "import d from 'no-main';\nimport e from 'main-is-missing';\n" +
        "const f = await import('nothing-there').catch((err) => err.code);\nconsole.log([a, b, c, d, e, f].join());\n",
      'node_modules/with-main/package.json': '{"main":"./lib/entry.js"}',
      'node_modules/with-main/lib/entry.js': "module.exports = 'main';\n",
      'node_modules/with-main/index.js': "module.exports = 'not the index';\n",
      'node_modules/main-without-extension/package.json': '{"main":"entry"}',
      'node_modules/main-without-extension/entry.js': "module.exports = 'main.js';\n",
      'node_modules/main-is-a-directory/package.json': '{"main":"lib/"}',
      'node_modules/main-is-a-directory/lib/index.js': "module.exports = 'main/index.js';\n",
      'node_modules/no-main/package.json': '{}',
      'node_modules/no-main/index.js': "module.exports = 'index.js';\n",
      'node_modules/main-is-missing/package.json': '{"main":"gone.js"}',
      'node_modules/main-is-missing/index.js': "module.exports = 'index.js after all';\n",
      'node_modules/nothing-there/package.json': '{"main":"gone.js"}',
    };
    // The same tree under the Node.js that runs this test says what is right.
    const dir = mkdtempSync(join(tmpdir(), 'h5box-esm-'));
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      const native = spawnSync(process.execPath, [join(dir, 'main.mjs')], { encoding: 'utf8' });
      assert.equal(native.stdout, 'main,main.js,main/index.js,index.js,index.js after all,ERR_MODULE_NOT_FOUND\n', native.stderr);
      const r = await node(['/legacy/main.mjs'], Object.fromEntries(Object.entries(files).map(([name, text]) => [`/legacy/${name}`, text])));
      assert.equal(r.stdout, native.stdout, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('imports from code made by new Function as native Node does (config loaders), from the box', async () => {
    const files: Record<string, string> = {
      'main.cjs': "const dynamicImport = new Function('specifier', 'return import(specifier)');\n(async () => {\n" +
        "  const a = await dynamicImport(require('url').pathToFileURL(__dirname + '/lib.mjs').href);\n" +
        "  const b = await dynamicImport('./lib.mjs');\n  const fs = await dynamicImport('node:fs');\n" +
        "  console.log(a.value, b.value, fs.existsSync(__dirname + '/marker'), Function === (() => {}).constructor,\n" +
        "    (function () {}) instanceof Function, new Function('a', 'b', 'return a * b')(6, 7), Function('return this')() === globalThis);\n})();\n",
      'lib.mjs': 'export const value = "lib";\n',
      marker: '',
    };
    const dir = mkdtempSync(join(tmpdir(), 'h5box-fn-'));
    try {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      const native = spawnSync(process.execPath, [join(dir, 'main.cjs')], { encoding: 'utf8' });
      assert.equal(native.stdout, 'lib lib true true true 42 true\n', native.stderr);
      // The marker is only in the box's /fn: node:fs is the box's, not the host's.
      const r = await node(['/fn/main.cjs'], Object.fromEntries(Object.entries(files).map(([name, text]) => [`/fn/${name}`, text])));
      assert.equal(r.stdout, native.stdout, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gives a vm context\'s scripts its global proxy as `this`: the context\'s properties, then the language\'s globals', async () => {
    // jsdom takes its window's global proxy so; Node's internal/util takes RegExp from a new context's, and Next.js
    // reads what its manifests' scripts put on globalThis from the context.
    const script = "const vm = require('vm');\nconst a = vm.createContext({ x: 1 });\nconst b = vm.createContext(vm.constants.DONT_CONTEXTIFY);\n" +
      "console.log(vm.runInContext('this', b) === b, vm.runInContext('this.x', a), vm.runInContext('typeof this', b), vm.runInContext('this', b) === globalThis);\n" +
      "vm.runInContext('this.y = 2; globalThis.w = 3', a);\n" +
      "console.log(vm.runInContext('this', a) === a, a.y, a.w, typeof vm.runInNewContext('this').RegExp, typeof b.Array, vm.runInContext('this.globalThis === this && globalThis === this', a));\n" +
      "console.log(require('util').stripVTControlCharacters('\\u001b[31mred\\u001b[0m'), 'a-b'.split(/-/).length);\n";
    const native = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(native.stdout, 'true 1 object false\nfalse 2 3 function function true\nred 2\n', native.stderr);
    const r = await node(['-e', script]);
    assert.equal(r.stdout, native.stdout, r.stderr);
  });

  it('decodes and transcodes as Node with ICU does (TextDecoder for every encoding, fatal utf-16: jsdom)', async () => {
    const script = "const { transcode } = require('buffer');\n" +
      "const dec = (enc, bytes, opts, stream) => { try { const d = new TextDecoder(enc, opts); return stream ? bytes.map((b) => d.decode(new Uint8Array(b), { stream: true })).join('') + d.decode() : d.decode(new Uint8Array(bytes)); } catch (e) { return `${e.name} ${e.code} ${e.message}`; } };\n" +
      "console.log(JSON.stringify([\n" +
      "  dec('utf-16le', [0x61, 0, 0x62, 0]), dec('utf-16le', [0x00, 0xd8], { fatal: true }), dec('utf-16le', [0x00, 0xd8]),\n" +
      "  dec('utf-16be', [0, 0x61, 0xd8, 0x3d, 0xde, 0x00]), dec('utf-16le', [0xff, 0xfe, 0x61, 0]), dec('utf-16le', [0xff, 0xfe, 0x61, 0], { ignoreBOM: true }),\n" +
      "  dec('shift_jis', [0x82, 0xa0, 0x41]), dec('gbk', [0xc4, 0xe3, 0xba, 0xc3]), dec('euc-kr', [0xb0, 0xa1]), dec('big5', [0xa4, 0x40]),\n" +
      "  dec('utf-16le', [[0x61], [0, 0x3d], [0xd8, 0], [0xde]], undefined, true), dec('x-nope', []), new TextDecoder('utf-16be', { fatal: true }).fatal,\n" +
      "  transcode(Buffer.from('€a'), 'utf8', 'ascii').toString(), transcode(Buffer.from('hé'), 'utf8', 'ucs2').toString('hex'),\n" +
      "  transcode(Buffer.from('hé', 'latin1'), 'latin1', 'utf8').toString(), transcode(Buffer.from('€', 'utf8'), 'utf8', 'latin1').toString('hex'),\n" +
      "]));\n";
    const native = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(native.status, 0, native.stderr);
    const r = await node(['-e', script]);
    assert.equal(r.stdout, native.stdout, r.stderr);
  });

  it('finds packages of the global folder ($PREFIX/lib/node) with import as require does, as a last resort', async () => {
    const r = await node(['/gf/main.mjs'], {
      '/usr/lib/node/standin-like/package.json': '{"name":"standin-like","main":"index.js"}',
      '/usr/lib/node/standin-like/index.js': "module.exports = 'from the global folder';\n",
      '/gf/node_modules/shadowed/package.json': '{"name":"shadowed","main":"index.js"}',
      '/gf/node_modules/shadowed/index.js': "module.exports = 'project';\n",
      '/usr/lib/node/shadowed/package.json': '{"name":"shadowed","main":"index.js"}',
      '/usr/lib/node/shadowed/index.js': "module.exports = 'global';\n",
      '/gf/main.mjs': "import { createRequire } from 'node:module';\nimport a from 'standin-like';\nimport b from 'shadowed';\n" +
        "const c = await import('nothing-there').catch((e) => e.code);\n" +
        "console.log([a, b, c, import.meta.resolve('standin-like/package.json'), createRequire(import.meta.url)('standin-like')].join());\n",
    });
    assert.equal(r.stdout, 'from the global folder,project,ERR_MODULE_NOT_FOUND,file:///usr/lib/node/standin-like/package.json,from the global folder\n', r.stderr);
  });

  it('resolves with import.meta.resolve as native Node does (TypeScript 7 finds its compiler so)', async () => {
    const files: Record<string, string> = {
      'package.json': '{"type":"module","imports":{"#own":"./own.js"}}',
      'main.js': "const base = new URL('.', import.meta.url).href;\n" +
        "const r = (s) => { try { return import.meta.resolve(s).replace(base, './'); } catch (e) { return e.code; } };\n" +
        "console.log(['pkg', 'pkg/package.json', 'pkg/missing.js', './missing.js', '#own', '#none', 'nothing-there', 'node:fs', 'fs'].map(r).join());\n",
      'own.js': '',
      'node_modules/pkg/package.json': '{"name":"pkg","exports":{".":"./main.js","./package.json":"./package.json"}}',
      'node_modules/pkg/main.js': '',
    };
    const dir = mkdtempSync(join(tmpdir(), 'h5box-meta-'));
    try {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), text);
      }
      const native = spawnSync(process.execPath, [join(dir, 'main.js')], { encoding: 'utf8' });
      assert.match(native.stdout, /^\.\/node_modules\/pkg\/main\.js,.*,ERR_MODULE_NOT_FOUND,node:fs,node:fs\n$/, native.stderr);
      const r = await node(['/meta/main.js'], Object.fromEntries(Object.entries(files).map(([name, text]) => [`/meta/${name}`, text])));
      assert.equal(r.stdout, native.stdout, r.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('binds imports live, through cycles, as V8 links modules', async () => {
    const r = await node(['/live/a.mjs'], {
      // b runs first: it sees a's function declarations, and a's let in its dead zone.
      '/live/a.mjs': "import { b, setB, early, seen } from './b.mjs';\nexport let a = 'a0';\nexport function getA() { return a; }\n" +
        "setB('b1');\na = 'a1';\n{ const b = 'shadowed'; console.log(b); }\nconsole.log(early.join(), seen().join(), b, { b }.b, typeof setB);",
      '/live/b.mjs': "import { a, getA } from './a.mjs';\nexport let b = 'b0';\nexport function setB(v) { b = v; }\n" +
        "export const seen = () => [typeof getA, (() => { try { return a; } catch (e) { return e.name; } })()];\nexport const early = seen();\n",
    });
    assert.equal(r.stdout, 'shadowed\nfunction,ReferenceError function,a1 b1 b1 function\n', r.stderr);
  });

  it('runs box programs with child_process', async () => {
    const r = await node(['/tmp/cp.js'], {
      '/tmp/cp.js': "const cp = require('child_process');\n" +
        "const s = cp.spawnSync('/bin/echo', ['one', 'two']); console.log(s.status, s.stdout.toString().trim());\n" +
        "console.log(cp.execSync('echo three | cat', { encoding: 'utf8' }).trim());\n" +
        "console.log(cp.spawnSync('/bin/cat', [], { input: 'four' }).stdout.toString());\n" +
        "try { cp.execSync('exit 3', { stdio: 'ignore' }); } catch (e) { console.log('status', e.status); }\n" +
        "const c = cp.spawn('/bin/cat'); let got = ''; c.stdout.on('data', (d) => (got += d));\n" +
        "c.on('close', (code) => console.log('cat', code, got.trim())); c.stdin.end('five');",
    });
    assert.equal(r.stdout, '0 one two\nthree\nfour\nstatus 3\ncat 0 five\n', r.stderr);
    const forked = await node(['/tmp/parent.js'], {
      '/tmp/parent.js': "const c = require('child_process').fork('/tmp/child.js');\n" +
        "c.on('message', (m) => (m < 3 ? c.send(m + 1) : c.disconnect()));\nc.on('exit', (code) => console.log('child exit', code));\nc.send(0);",
      '/tmp/child.js': "process.on('message', (m) => process.send(m + 1));\nprocess.on('disconnect', () => console.log('child disconnected'));",
    });
    assert.equal(forked.stdout, 'child disconnected\nchild exit 0\n', forked.stderr);
  });

  it('serves and fetches HTTP over the kernel\'s sockets', async () => {
    const r = await node(['/tmp/http.js'], {
      '/tmp/http.js': "const http = require('http');\n" +
        "const server = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => res.end(req.method + ' ' + req.url + ' ' + b.length)); });\n" +
        "server.listen(8080, () => {\n  const req = http.request({ port: 8080, method: 'POST', path: '/x' }, (res) => {\n" +
        "    let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => { console.log(res.statusCode, body); server.close(); });\n" +
        "  });\n  req.end('y'.repeat(300000));\n});",
    });
    assert.equal(r.stdout, '200 POST /x 300000\n', r.stderr);
  });

  it('names both ends of a loopback connection and resets it (resetAndDestroy) as native Node does', async () => {
    // A listener on any address: both ends name the address the client connected to; the reset is read as ECONNRESET.
    const r = await node(['/tmp/reset.js'], {
      '/tmp/reset.js': "const net = require('net');\nconst seen = {};\nlet client;\n" +
        "const server = net.createServer((s) => {\n  seen.server = [s.localAddress, s.remoteAddress, s.remotePort === client.localPort];\n" +
        "  s.on('error', (e) => { seen.error = e.message; });\n  s.on('close', () => { console.log(JSON.stringify(seen)); server.close(); });\n  s.write('x');\n});\n" +
        "server.listen(8081, '0.0.0.0', () => {\n  client = net.connect(8081, '127.0.0.1');\n" +
        "  client.on('data', () => {\n    seen.client = [client.localAddress, client.remoteAddress, client.remotePort];\n    client.resetAndDestroy();\n  });\n});",
    });
    assert.equal(r.stdout, '{"server":["127.0.0.1","127.0.0.1",true],"client":["127.0.0.1","127.0.0.1",8081],"error":"read ECONNRESET"}\n', r.stderr);
  });

  it('delivers signals: default actions, and handlers while idle', async () => {
    t.kernel.writeFile('/tmp/sig.js', "process.on('SIGINT', () => { console.log('caught'); process.exit(5); }); console.log('ready'); setInterval(() => {}, 1000);");
    const s = await t.session(['/usr/bin/node', '/tmp/sig.js']);
    await s.waitFor(/ready/);
    s.send('\x03');
    assert.equal(await s.exit, 5 << 8);
    assert.match(s.output, /caught/);
    const busy = await t.session(['/usr/bin/node', '-e', "console.log('spin'); for (;;) {}"]);
    await busy.waitFor(/spin/);
    busy.send('\x03');
    assert.equal(await busy.exit, 2); // killed by SIGINT
  });

  it('runs a REPL on a terminal', async () => {
    const s = await t.session(['/usr/bin/node'], { env: { NODE_DISABLE_COLORS: '1' } });
    await s.waitFor(/> /);
    s.send('[1, 2, 3].map((x) => x * 2)\r');
    await s.waitFor(/\[ 2, 4, 6 \]/);
    s.send('process.stdout.isTTY\r');
    await s.waitFor(/true/);
    s.send('.exit\r');
    assert.equal(await s.exit, 0);
  });

  it('loads node:inspector, which says it is not available; --inspect-brk says where to debug and runs', async () => {
    // Programs that only look whether they are being debugged load it (Next.js); opening an inspector throws, and a
    // session answers each command with that error (the REPL's previews ask through one).
    const r = await node(['-e', "const i = require('node:inspector');\n" +
      "console.log(i.url(), typeof i.Session, process.features.inspector);\n" +
      "for (const f of [() => i.open(), () => i.waitForDebugger()]) try { f(); } catch (e) { console.log(e.code); }\n" +
      "const s = new i.Session(); s.connect(); let sync = true;\n" +
      "s.post('Runtime.evaluate', { expression: '1' }, (err, res) => console.log(sync, err.code, /not available in a box/.test(err.message), res));\n" +
      "sync = false; s.disconnect();\n"]);
    assert.equal(r.stdout, 'undefined function true\nERR_INSPECTOR_NOT_AVAILABLE\nERR_INSPECTOR_NOT_ACTIVE\ntrue ERR_INSPECTOR_COMMAND true undefined\n', r.stderr);
    const message = await node(['-e', "try { require('inspector').open(); } catch (e) { console.log(e.message); }"]);
    assert.match(message.stdout, /^Node\.js's inspector is not available in a box: [^]*developer tools/);
    // Without the browser's developer tools open, the debugger statement in front of the main module does nothing.
    const brk = await node(['--inspect-brk', '/brk/main.js'], { '/brk/main.js': "console.log('ran', require('inspector').url());\n" });
    assert.equal(brk.stdout, 'ran undefined\n');
    assert.match(brk.stderr, /^Debugger: a box has no inspector to listen on; debug with the browser's developer tools[^]*--inspect-brk stops on the first line/);
  });

  it('sees only the box, not the Node.js host it runs on', async () => {
    const hostFile = fileURLToPath(import.meta.url);
    const r = await node(['/tmp/isolated.js', hostFile], {
      '/tmp/isolated.js': "const fs = require('fs');\nconsole.log(JSON.stringify({\n" +
        "  hostFile: fs.existsSync(process.argv[2]), root: fs.readdirSync('/').includes('proc'), hostname: require('os').hostname(),\n" +
        "  globals: [typeof globalThis.require, typeof globalThis.module], box: process.versions.h5box !== undefined,\n" +
        "  buffer: globalThis.Buffer === require('buffer').Buffer, pid: process.pid === Number(fs.readlinkSync('/proc/self')),\n}));",
    });
    assert.deepEqual(JSON.parse(r.stdout), {
      hostFile: false,
      root: true,
      hostname: 'h5box',
      globals: ['undefined', 'undefined'],
      box: true,
      buffer: true,
      pid: true,
    });
  });

  it('streams WebAssembly.compileStreaming and instantiateStreaming from box Response objects', async () => {
    const r = await node(['/tmp/wasm-streaming.mjs'], {
      '/tmp/wasm-streaming.mjs': `
        // Minimal module: (import "e" "x" (func $x (result i32))) (func (export "f") (result i32) call $x i32.const 1 i32.add)
        const wasm = new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
          0x02, 0x07, 0x01, 0x01, 0x65, 0x01, 0x78, 0x00, 0x00,
          0x03, 0x02, 0x01, 0x00,
          0x07, 0x05, 0x01, 0x01, 0x66, 0x00, 0x01,
          0x0a, 0x09, 0x01, 0x07, 0x00, 0x10, 0x00, 0x41, 0x01, 0x6a, 0x0b,
        ]);
        const headers = { 'Content-Type': 'application/wasm' };
        const mod = await WebAssembly.compileStreaming(new Response(wasm, { headers }));
        const multi = new ReadableStream({
          start(c) {
            c.enqueue(wasm.subarray(0, 12));
            c.enqueue(wasm.subarray(12, 27));
            c.enqueue(wasm.subarray(27));
            c.close();
          },
        });
        const inst = await WebAssembly.instantiateStreaming(Promise.resolve(new Response(multi, { headers })), { e: { x: () => 41 } });
        const catchCode = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.name; } };
        const unread = new Response(wasm, { headers });
        const used = new Response(wasm, { headers });
        await used.arrayBuffer();
        // Unresolved source must not keep the event loop alive.
        WebAssembly.compileStreaming(new Promise(() => {}));
        console.log(JSON.stringify({
          names: [WebAssembly.compileStreaming.name, WebAssembly.compileStreaming.length, WebAssembly.instantiateStreaming.name, WebAssembly.instantiateStreaming.length],
          mod: mod instanceof WebAssembly.Module,
          instMod: inst.module instanceof WebAssembly.Module,
          val: inst.instance.exports.f(),
          notResp: await catchCode(WebAssembly.compileStreaming(123)),
          badMime: await catchCode(WebAssembly.compileStreaming(new Response(wasm, { headers: { 'Content-Type': 'text/plain' } }))),
          notOk: await catchCode(WebAssembly.compileStreaming(new Response(wasm, { status: 404, headers }))),
          used: await catchCode(WebAssembly.compileStreaming(used)),
          empty: await catchCode(WebAssembly.compileStreaming(new Response(null, { headers }))),
          badChunk: await WebAssembly.compileStreaming(new Response(new ReadableStream({ start(c) { c.enqueue('x'); c.close(); } }), { headers }))
            .catch((e) => [e.code, e.message]),
          badImports: await WebAssembly.instantiateStreaming(unread, 5).catch((e) => [e.name, e.message, unread.bodyUsed]),
        }));
      `,
    });
    assert.deepEqual(JSON.parse(r.stdout), {
      names: ['compileStreaming', 1, 'instantiateStreaming', 1],
      mod: true,
      instMod: true,
      val: 42,
      notResp: 'ERR_INVALID_ARG_TYPE',
      badMime: 'ERR_WEBASSEMBLY_RESPONSE',
      notOk: 'ERR_WEBASSEMBLY_RESPONSE',
      used: 'ERR_WEBASSEMBLY_RESPONSE',
      empty: 'CompileError',
      badChunk: ['ERR_INVALID_ARG_TYPE', 'chunk must be an ArrayBufferView or an ArrayBuffer'],
      badImports: ['TypeError', 'WebAssembly.instantiateStreaming(): Argument 1 must be an object', false],
    });
  });
});

describe('Node.js runtime in the default system', { skip: skip || (!hasApp('busybox') && 'needs BusyBox') }, () => {
  it('starts from the shell and through #!/usr/bin/env node', async () => {
    const t = await bootRootfs({ kernel: { jsExecutables: true } });
    try {
      t.kernel.writeFile('/root/hello', "#!/usr/bin/env node\nconsole.log('hello from', process.argv[1], process.argv[2]);\n", 0o755);
      const r = await t.exec(['/bin/sh', '-c', 'cd /root && ./hello x && node -e "process.exit(2)"; echo status=$?'], { cwd: '/root' });
      assert.equal(r.stdout, 'hello from /root/hello x\nstatus=2\n', r.stderr);
    } finally {
      t.stop();
    }
  });

  it('has npm and npx when the image was built with npm.tar.gz', { skip: !existsSync(join(APPS_DIR, 'npm.tar.gz')) && 'needs demo/apps/npm.tar.gz (npm run build:node)' }, async () => {
    const t = await bootRootfs({ kernel: { jsExecutables: true } });
    try {
      const r = await t.exec(['/bin/sh', '-lc', 'npm --version && npx --version && npm config get update-notifier && npm root -g'], { cwd: '/root' });
      assert.match(r.stdout, /^\d+\.\d+\.\d+\n\d+\.\d+\.\d+\nfalse\n\/usr\/lib\/node_modules\n$/, r.stderr);
    } finally {
      t.stop();
    }
  });
});

describe('Node.js runtime and the outside world', { skip }, () => {
  let box: H5Box;
  let stopBox: () => void;
  let outside: Server;
  before(async () => {
    const booted = bootH5Box({ network: { direct: true, allowPrivate: true }, jsExecutables: true });
    box = booted.box;
    stopBox = () => booted.kernel.stop();
    installFile(booted.kernel, NODE_RUNTIME, '/usr/bin/node');
    outside = createServer((req, res) => res.end(`outside saw ${req.url}`));
    await new Promise<void>((resolve) => outside.listen(0, '127.0.0.1', resolve));
  });
  after(() => {
    stopBox();
    outside.close();
  });

  it('serves HTTP that the host reaches through a portal (box.run, box.fetch)', async () => {
    await box.writeFile('/srv/app.js', "require('http').createServer((req, res) => res.end('portal ' + req.url)).listen(3000, () => console.log('up'));");
    let out = '';
    const proc = box.run('/usr/bin/node', ['/srv/app.js'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
    for (let i = 0; i < 200 && !out.includes('up'); i++) await new Promise((r) => setTimeout(r, 25));
    const res = await box.fetch(3000, { path: '/hello' });
    assert.equal(res.status, 200);
    assert.equal(new TextDecoder().decode(res.body), 'portal /hello');
    proc.kill();
  });

  it('reaches a server outside the box through the outbound network', async () => {
    const port = (outside.address() as AddressInfo).port;
    await box.writeFile('/tmp/get.js', `require('http').get('http://10.0.2.2:${port}/x', (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => console.log(res.statusCode, b)); });\nrequire('dns').lookup('example.test', (err, address) => console.log('lookup', err?.code, /^198\\.1[89]\\./.test(address)));`);
    let out = '';
    const code = await box.run('/usr/bin/node', ['/tmp/get.js'], { onStdout: (d) => (out += new TextDecoder().decode(d)) }).exited;
    assert.equal(code.code, 0);
    assert.equal(out.split('\n').sort().join('\n'), '\n200 outside saw /x\nlookup undefined true');
  });
});
