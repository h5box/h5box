// util, types, Proxy introspection, native promises and startup invariants of the
// Node.js runtime (src/nodejs/bindings/core.ts, src/nodejs/bootstrap.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js util, types and introspection bindings', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  const run = async (args: string[], cwd = '/work') => {
    const r = await t.exec(['/usr/bin/node', ...args], { cwd });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    return r.stdout;
  };

  it('tracks user Proxies and revocable Proxies without firing traps or exposing internal proxies', async () => {
    const code = `
      const assert = require('node:assert');
      const util = require('node:util');
      const vm = require('node:vm');
      const { types } = util;

      // Internal proxies (process.env, vm global proxy) are not user Proxies.
      assert.strictEqual(types.isProxy(process.env), false);
      assert.strictEqual(types.isProxy(vm.runInNewContext('globalThis')), false);

      const trap = new Proxy({}, {
        get: (_, k) => () => { throw new Error('unexpected trap: ' + String(k)); },
      });
      const p = new Proxy({ a: 1 }, trap);
      assert.strictEqual(types.isProxy(p), true);
      assert.strictEqual(types.isDate(new Proxy(new Date(0), trap)), false);
      assert.strictEqual(types.isPromise(new Proxy(Promise.resolve(1), trap)), false);
      assert.strictEqual(types.isAsyncFunction(new Proxy(async () => {}, trap)), false);
      assert.strictEqual(types.isGeneratorFunction(new Proxy(function* () {}, trap)), false);
      assert.strictEqual(util.inspect(p), 'Proxy({ a: 1 })');

      const r = Proxy.revocable({ x: 2 }, trap);
      r.revoke();
      assert.strictEqual(types.isProxy(r.proxy), true);
      assert.strictEqual(util.inspect(r.proxy), '<Revoked Proxy>');
      assert.strictEqual(util.inspect(r, { showProxy: true }), '{ proxy: <Revoked Proxy>, revoke: [Function (anonymous)] }');
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('gives the wrapped global Proxy the shape of the engine\'s (Function.prototype.toString aside)', async () => {
    // The same probe here (the engine's Proxy) and in the box (core.ts installIntrospection's wrapper).
    const probe = `
      const thrown = (f) => { try { f(); return 'no error'; } catch (e) { return e.constructor.name + ': ' + e.message; } };
      const r = Proxy.revocable({ a: 1 }, {});
      const before = r.proxy.a;
      r.revoke();
      return {
        name: Proxy.name, length: Proxy.length, prototype: 'prototype' in Proxy, own: Object.getOwnPropertyNames(Proxy).sort(),
        call: thrown(() => Proxy({}, {})), target: thrown(() => new Proxy(1, {})),
        revocable: [Proxy.revocable.name, Proxy.revocable.length, Object.keys(r), before, thrown(() => r.proxy.a)],
        extend: thrown(() => class extends Proxy {}),
      };`;
    const engine = JSON.stringify(new Function(probe)());
    assert.equal(await run(['-e', `console.log(JSON.stringify((() => {${probe}})()))`]), engine + '\n');
  });

  it("leaves the program's promises native and tracks lib/'s (webstreams ask theirs whether they are pending)", async () => {
    const code = `
      const assert = require('node:assert');
      const util = require('node:util');

      // Promise is the engine's: async functions' and new Promise()'s have it as their constructor.
      assert.strictEqual(Promise.resolve(1).constructor, Promise);
      assert.strictEqual((async () => {})().constructor, Promise);
      assert.strictEqual(Promise.prototype.constructor, Promise);

      // A promise-like whose prototype chain has Promise.prototype (p-cancelable, which Yarn 4 uses) resolves.
      class Cancelable { constructor() { this.p = Promise.resolve(7); } then(a, b) { return this.p.then(a, b); } }
      Object.setPrototypeOf(Cancelable.prototype, Promise.prototype);

      const pRejected = Promise.reject(new Error('boom'));
      let sawUnhandled = false;
      process.on('unhandledRejection', (err, p) => {
        if (p === pRejected && err.message === 'boom') sawUnhandled = true;
      });
      // Without V8's internals the state of the program's promises is not known: inspect says pending, not throw.
      assert.strictEqual(util.inspect(new Promise(() => {})), 'Promise { <pending> }');
      assert.strictEqual(util.inspect(Promise.resolve(42)), 'Promise { <pending> }');

      const chunks = [];
      const ws = new WritableStream({ write(c) { chunks.push(c); } });
      const writer = ws.getWriter();
      (async () => {
        assert.strictEqual(await new Promise((r) => r(new Cancelable())), 7);
        await writer.write('hello');
        await writer.close();
        assert.deepStrictEqual(chunks, ['hello']);
        // lib/'s promises are tracked: a writer's ready promise, settled, then rejected when the stream errors.
        const aborted = new WritableStream({ write() {} }).getWriter();
        await aborted.write('x');
        assert.strictEqual(util.inspect(aborted.ready), 'Promise { undefined }');
        await aborted.abort(new Error('stop'));
        assert.match(util.inspect(aborted.ready), /<rejected> Error: stop/);
        aborted.ready.catch(() => {});
        setImmediate(() => {
          assert.strictEqual(sawUnhandled, true);
          // The host reported it unhandled: that much is known.
          assert.match(util.inspect(pRejected), /^Promise \\{\\n  <rejected> Error: boom/);
          console.log('ok');
        });
      })();
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('detects async and generator functions despite prototype or toStringTag spoofing', async () => {
    const code = `
      const assert = require('node:assert');
      const util = require('node:util');
      const { types } = util;

      const gen = function* () {};
      Object.setPrototypeOf(gen, Object.getPrototypeOf(async () => {}));
      assert.strictEqual(types.isGeneratorFunction(gen), true);
      assert.strictEqual(types.isAsyncFunction(gen), false);
      assert.strictEqual(util.inspect(gen), '[GeneratorFunction: gen] AsyncFunction');

      const syncNamedAsync = ({ async() {} }).async;
      assert.strictEqual(types.isAsyncFunction(syncNamedAsync), false);
      assert.strictEqual(types.isAsyncFunction(async () => {}), true);
      assert.strictEqual(types.isAsyncFunction(({ async *m() {} }).m), true);
      assert.strictEqual(types.isGeneratorFunction(({ async *m() {} }).m), true);
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('checks growable SharedArrayBuffer without JS property reads, filters own properties, names Float16Array, and starts with clean RegExp statics', async () => {
    const code = `
      const assert = require('node:assert');
      const { converters } = require('internal/webidl');
      const { internalBinding } = require('internal/test/binding');
      const { constants: C, getOwnNonIndexProperties } = internalBinding('util');
      assert.strictEqual(RegExp.$_, '');
      assert.strictEqual(RegExp.lastMatch, '');
      assert.strictEqual(Float16Array.name, 'Float16Array');

      const sab = new SharedArrayBuffer(8, { maxByteLength: 16 });
      Object.defineProperty(sab, 'growable', {
        get() { throw new Error('must not read JS growable property'); },
        configurable: true,
      });
      assert.throws(() => converters.AllowSharedBufferSource(sab), { code: 'ERR_INVALID_ARG_TYPE' });
      assert.strictEqual(converters.AllowSharedBufferSource(sab, { allowResizable: true }), sab);

      const o = {};
      Object.defineProperty(o, 'w', { value: 1, writable: true, enumerable: false, configurable: false });
      Object.defineProperty(o, 'c', { value: 2, writable: false, enumerable: false, configurable: true });
      assert.deepStrictEqual(getOwnNonIndexProperties(o, C.ONLY_WRITABLE), ['w']);
      assert.deepStrictEqual(getOwnNonIndexProperties(o, C.ONLY_CONFIGURABLE), ['c']);

      const sym = Symbol('s');
      const ta = new Uint8Array(4);
      ta.extra = 1;
      ta[sym] = 2;
      Object.defineProperty(ta, 'hidden', { value: 3, enumerable: false });
      assert.deepStrictEqual(getOwnNonIndexProperties(ta, C.ONLY_ENUMERABLE), ['extra', sym]);
      assert.deepStrictEqual(getOwnNonIndexProperties(ta, C.ONLY_ENUMERABLE | C.SKIP_SYMBOLS), ['extra']);
      assert.deepStrictEqual(getOwnNonIndexProperties(ta, C.SKIP_STRINGS), [sym]);
      assert.deepStrictEqual(getOwnNonIndexProperties(ta, C.ALL_PROPERTIES), ['extra', 'hidden', sym]);
      structuredClone(ta, { transfer: [ta.buffer] });
      assert.deepStrictEqual(getOwnNonIndexProperties(ta, C.ONLY_ENUMERABLE), ['extra', sym]);
      console.log('ok');
    `;
    assert.equal(await run(['--expose-internals', '-e', code]), 'ok\n');
  });

  it('reports caller file locations for node:test and binds process in tickCallback', async () => {
    t.kernel.writeFile(
      '/work/loc.test.cjs',
      `const assert = require('node:assert');
const { internalBinding } = require('internal/test/binding');
const { getCallerLocation } = internalBinding('util');
const loc = getCallerLocation();
assert.strictEqual(loc[0], 4);
assert.strictEqual(loc[2], '/work/loc.test.cjs');
console.log('ok');
`,
      0o644,
    );
    assert.equal(await run(['--expose-internals', '/work/loc.test.cjs']), 'ok\n');

    const cbOut = await run([
      '-e',
      `const assert = require('node:assert');
const util = require('node:util');
const sites = util.getCallSites(1);
assert.strictEqual(sites.length, 1);
assert.strictEqual(sites[0].scriptName, '[eval]');
assert.strictEqual(typeof sites[0].scriptId, 'string');
assert.ok(sites[0].scriptId.length > 0);
const fn = util.callbackify(() => Promise.reject(new Error('fail')));
fn((err) => { assert.strictEqual(err.message, 'fail'); assert.match(new Error().stack, /at process\\.processTicksAndRejections/); console.log('ok'); });`,
    ]);
    assert.equal(cbOut, 'ok\n');
  });
});
