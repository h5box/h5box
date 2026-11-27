// Stack traces of the Node.js runtime (src/nodejs/stack.ts). The Node.js
// host is V8, which has V8's stack trace API itself: the runtime must leave
// it alone, and the cases that the browser step runs in Firefox and WebKit
// (stack-cases.ts) pass. The layer's parsing and formatting are checked on
// stacks recorded in Playwright 1.63's Firefox 155 (SpiderMonkey) and WebKit
// 26.6 (JavaScriptCore), and the build's list of tail calls on Node's lib/.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { libSources, libTailCalls, loadLib } from '../../src/nodejs/lib.ts';
import { CallSite, defaultStack, errorHeader, isFrameOf, parseFrames, withoutTailCalls, type Frame } from '../../src/nodejs/stack.ts';
import { NODE_VERSION, tailCallEdits } from '../../tools/nodejs/build.mjs';
import { NODE_RUNTIME, bootRootfs, hasNode, type TestKernel } from './helpers.ts';
import { FILES_CASE, STACK_CASES, STACK_FILES } from './stack-cases.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js stack traces in V8 (the Node.js host)', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    for (const [path, text] of Object.entries(STACK_FILES)) {
      t.kernel.mkdirp(path.slice(0, path.lastIndexOf('/')));
      t.kernel.writeFile(path, text, 0o644);
    }
  });
  after(() => t.stop());

  it('leaves the engine alone: no layer, V8 formats and captures', async () => {
    const script = [
      "const own = (f) => /\\[native code\\]/.test(Function.prototype.toString.call(f));",
      'Error.prepareStackTrace = (e, sites) => sites;',
      'const sites = new Error().stack;',
      'delete Error.prepareStackTrace;',
      "console.log(JSON.stringify([typeof globalThis.__h5box_compiled, Object.getOwnPropertyDescriptor(Error.prototype, 'stack') === undefined, own(Error), own(Error.captureStackTrace), Error.stackTraceLimit, sites[0].constructor.name, sites[0].getScriptHash() !== '']));",
    ].join('\n');
    const r = await t.exec(['/usr/bin/node', '-e', script], { cwd: '/root' });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ['undefined', true, true, true, 10, 'CallSite', true]);
  });

  it('names the files of programs in stack frames', async () => {
    assert.equal((await t.exec(['/usr/bin/node', ...FILES_CASE], { cwd: '/root' })).stdout, 'true\n');
  });

  for (const c of STACK_CASES) {
    it(c.name, async () => {
      const r = await t.exec(['/usr/bin/node', ...c.args], { cwd: '/root' });
      const out = r.stdout + r.stderr;
      const expected = c.out(true);
      assert.equal(r.code, c.code, out);
      // stdout and stderr are separate here: each case writes to one of them, or prints its warning last.
      if (typeof expected === 'string') assert.equal(out, expected);
      else for (const pattern of expected) assert.match(out, pattern);
    });
  }

  it('runs Node prepareStackTraceCallback (overrideStackTrace) and maps compiled CallSite.getFileName', async () => {
    t.kernel.writeFile(
      '/root/mock-mod.cjs',
      `const assert = require('node:assert');
const { mock } = require('node:test');
const m = mock.module('node:os', { namedExports: { tmpdir: () => '/mocked-tmp' } });
assert.strictEqual(require('node:os').tmpdir(), '/mocked-tmp');
m.restore();
console.log('ok');
`,
      0o644,
    );
    const r = await t.exec(['/usr/bin/node', '--experimental-test-module-mocks', '/root/mock-mod.cjs'], { cwd: '/root' });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    assert.equal(r.stdout, 'ok\n');
  });
});

// --- the layer's pure functions, on recorded stacks -----------------------------------------

/** SpiderMonkey: names, sourceURLs, eval code without one, getters, inferred names, async frames. */
const SPIDERMONKEY = [
  'get getter@node:shapes:5:82',
  'arrowCaller/<@/app/fn.js:7:54',
  'evaled@blob:http://127.0.0.1:35111/c8061eb1-be0e-47c8-a66b-5cfa5112c569 line 1 > eval line 36 > Function line 10 > eval:1:29',
  'async*a1@/root/node_modules/@scope/pkg/index.js:4:46',
  '@blob:http://127.0.0.1:35111/c8061eb1-be0e-47c8-a66b-5cfa5112c569:1:34',
  '',
].join('\n');

/** JavaScriptCore: code compiled from strings has no location; code loaded from a URL has. Reflect.construct has a frame. */
const JAVASCRIPTCORE = [
  'mapper@blob:http://127.0.0.1:35239/f3fd9b0e-beb0-4e52-8595-a01eccf1eacc:6:76',
  'construct@[native code]',
  'map@[native code]',
  'viaMap@',
  '@',
  'eval code@',
  'eval@[native code]',
  'global code@blob:http://127.0.0.1:35239/3f49b0ee-4d94-44e7-a603-87691ed1f3dd:1:34',
].join('\n');

const frame = (f: Partial<Frame>): Frame => ({ name: '', file: null, line: null, column: null, native: false, eval: false, async: false, ...f });

describe('stack.ts: other engines\' stacks as V8 has them', () => {
  it('parses SpiderMonkey\'s stack text', () => {
    assert.deepEqual(parseFrames(SPIDERMONKEY), [
      frame({ name: 'get getter', file: 'node:shapes', line: 5, column: 82 }),
      frame({ file: '/app/fn.js', line: 7, column: 54 }),
      frame({ name: 'evaled', eval: true, line: 1, column: 29 }),
      frame({ name: 'a1', file: '/root/node_modules/@scope/pkg/index.js', line: 4, column: 46, async: true }),
      frame({ file: 'blob:http://127.0.0.1:35111/c8061eb1-be0e-47c8-a66b-5cfa5112c569', line: 1, column: 34 }),
    ]);
  });

  it("parses JavaScriptCore's stack text", () => {
    assert.deepEqual(parseFrames(JAVASCRIPTCORE), [
      frame({ name: 'mapper', file: 'blob:http://127.0.0.1:35239/f3fd9b0e-beb0-4e52-8595-a01eccf1eacc', line: 6, column: 76 }),
      frame({ name: 'map', native: true }),
      frame({ name: 'viaMap' }),
      frame({}),
      frame({}),
      frame({ name: 'eval', native: true }),
      frame({ file: 'blob:http://127.0.0.1:35239/3f49b0ee-4d94-44e7-a603-87691ed1f3dd', line: 1, column: 34 }),
    ]);
  });

  it('formats frames and headers as V8 does', () => {
    const sites = parseFrames(`${SPIDERMONKEY}${JAVASCRIPTCORE}`).map((f) => new CallSite(f));
    assert.deepEqual(sites.map(String), [
      'get getter (node:shapes:5:82)',
      '/app/fn.js:7:54',
      'evaled (<anonymous>)',
      'async a1 (/root/node_modules/@scope/pkg/index.js:4:46)',
      'blob:http://127.0.0.1:35111/c8061eb1-be0e-47c8-a66b-5cfa5112c569:1:34',
      'mapper (blob:http://127.0.0.1:35239/f3fd9b0e-beb0-4e52-8595-a01eccf1eacc:6:76)',
      'map (<anonymous>)',
      'viaMap (<anonymous>)',
      '<anonymous>',
      '<anonymous>',
      'eval (<anonymous>)',
      'blob:http://127.0.0.1:35239/3f49b0ee-4d94-44e7-a603-87691ed1f3dd:1:34',
    ]);
    assert.equal(CallSite.name, 'CallSite');
    const [getter, , evaled, a1, , , map] = sites;
    assert.deepEqual(
      [getter.getFunctionName(), getter.getFileName(), getter.getScriptNameOrSourceURL(), getter.getLineNumber(), getter.getColumnNumber()],
      ['get getter', 'node:shapes', 'node:shapes', 5, 82],
    );
    assert.deepEqual([evaled.isEval(), evaled.getFileName(), a1.isAsync(), map.getFileName(), map.getLineNumber(), sites[3].getFunctionName()], [true, undefined, true, null, null, 'a1']);
    assert.equal(new CallSite(frame({})).getFunctionName(), null);

    assert.equal(errorHeader(new RangeError('boom')), 'RangeError: boom');
    assert.equal(errorHeader({ name: 'Custom', message: '' }), 'Custom');
    assert.equal(errorHeader({ name: '', message: 'only' }), 'only');
    assert.equal(errorHeader({}), 'Error');
    assert.equal(defaultStack(new TypeError('t'), sites.slice(0, 2)), 'TypeError: t\n    at get getter (node:shapes:5:82)\n    at /app/fn.js:7:54');
    assert.equal(defaultStack(new Error('no frames'), []), 'Error: no frames');
  });

  it('finds the frame of a function by its name', () => {
    function wrappedFn(): void {}
    const getter = Object.getOwnPropertyDescriptor({ get value() { return 1; } }, 'value')!.get!;
    assert.equal(isFrameOf(frame({ name: 'wrappedFn' }), wrappedFn), true);
    assert.equal(isFrameOf(frame({ name: 'other' }), wrappedFn), false);
    // SpiderMonkey keeps "get value", JavaScriptCore "value"; a bound function's frame is the target's.
    assert.equal(isFrameOf(frame({ name: 'get value' }), getter), true);
    assert.equal(isFrameOf(frame({ name: 'value' }), getter), true);
    assert.equal(isFrameOf(frame({ name: 'wrappedFn' }), wrappedFn.bind(null)), true);
    assert.equal(isFrameOf(frame({ name: '' }), () => {}), false);
  });

  const acornDir = join(root, 'node_modules/.cache/h5box-nodejs', `node-v${NODE_VERSION}`, 'deps/acorn');
  it('lists tail calls and takes them out of tail position', { skip: existsSync(acornDir) ? false : 'needs the Node.js source tarball (node tools/nodejs/build.mjs)' }, async () => {
    const acorn = await import(pathToFileURL(join(acornDir, 'acorn/dist/acorn.mjs')).href);
    const walk = await import(pathToFileURL(join(acornDir, 'acorn-walk/dist/walk.mjs')).href);
    const source =
      "module.exports=(function(){'use strict';function a(){return b()}const c=x=>(1,b());function d(x){if(x)return x?b():c;return}" +
      'async function e(){return b()}function*f(){return b()}const g=()=>({a:b()}),h=y=>z=>y(z);function b(){return new Error().stack}return{a,c,d,e,f,g,h}});';
    const edits = tailCallEdits(source, acorn, walk);
    const out = withoutTailCalls(source, edits);
    assert.equal(
      out,
      "module.exports=(function(){'use strict';function a(){try{return b()}finally{}}const c=x=>{try{return (1,b())}finally{}};function d(x){if(x)try{return x?b():c;}finally{}return}" +
        'async function e(){return b()}function*f(){return b()}const g=()=>({a:b()}),h=y=>z=>{try{return y(z)}finally{}};function b(){return new Error().stack}return{a,c,d,e,f,g,h}});',
    );
    // The same functions, frames and all.
    const m: { exports?: () => Record<string, () => string> } = {};
    new Function('module', out)(m);
    assert.match(m.exports!().a(), /\n\s+at b .*\n\s+at (?:Object\.)?a /);
  });

  it("compiles every public builtin of the runtime without its tail calls", { skip }, () => {
    const file = readFileSync(NODE_RUNTIME, 'utf8');
    loadLib(file.slice(file.indexOf('\n//h5box:data\n') + 14));
    const ids = Object.keys(libTailCalls);
    assert.ok(ids.includes('https') && ids.every((id) => !id.startsWith('internal/')), ids.join());
    for (const id of ids) new Function('module', withoutTailCalls(libSources[id], libTailCalls[id]));
    // https.request ends in `return ReflectConstruct(ClientRequest, args)`: agent-base needs its frame.
    assert.match(withoutTailCalls(libSources.https, libTailCalls.https), /try\{return [^}]*ReflectConstruct\(ClientRequest,args\)\}finally\{\}/);
  });
});
