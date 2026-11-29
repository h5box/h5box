// Developer tools in a box booted from the demo's image, offline against an
// in-box registry serving tests/fixtures/tools-standins and addons-standins
// (docs/compat/npm-tools.md has the whole matrix): only what the box had to
// fix or stand in for. vm context language globals and context-bound Function
// (for Jest 30 Babel/Istanbul coverage and @sinonjs/fake-timers across pools,
// ts-jest and ESM), and a shared inotify descriptor in fs.watch (for Jest
// watch via @parcel/watcher-wasm and tsc --watch on >1024-file projects);
// and the Node.js runtime primitives behind them. Skips when Node.js, npm,
// BusyBox or the fixtures are missing.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, hasApp, hasNode, rootfsImage } from './helpers.ts';
import { APP, appTools, bootApp } from './node-apps.ts';

const baseMissing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
    ? 'needs demo/apps/npm.tar.gz (node tools/nodejs/build.mjs)'
    : !hasApp('busybox') && 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)';

function fixtureMissing(...names: string[]): string | false {
  if (baseMissing) return baseMissing;
  for (const name of names) {
    if (!fixtureDir(name)) return `needs the ${name} fixture (node tools/nodejs/fetch-fixtures.mjs ${name})`;
  }
  return false;
}

/** Polls until `pred()` is true or `timeoutMs` elapses (monotonic clock). */
async function waitUntil(pred: () => boolean, timeoutMs: number, message: () => string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!pred() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.ok(pred(), message());
}

describe('Node.js runtime primitives for dev tools', { skip: baseMissing }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    await mountImage(kernel, await rootfsImage());
    kernel.mkdirp(APP);
  });
  after(() => kernel?.stop());
  const { sh } = appTools(() => ({ box, kernel }));

  it('exposes language globals and context-bound Function in vm contexts while keeping properties mutable', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const util = require('node:util');
      const vm = require('node:vm');

      globalThis.__shadowed = 'outer';
      const ctx = vm.createContext({ x: 41, __shadowed: 'inner', userEnum: 1 });

      const res = vm.runInContext(\`
        const g = this;
        const ownNames = Object.getOwnPropertyNames(g);
        const enumKeys = Object.keys(g);
        const sloppyThis = new Function('return this')();
        const calledThis = Function('return this')();
        const strictThis = new Function('"use strict"; return this')();
        const seesCtx = new Function('a', 'return x + a')(1);
        const shadowed = new Function('return __shadowed')();
        new Function('return this')().__cov = 123;
        const explicitObj = { tag: 7 };
        const explicitThis = new Function('return this').call(explicitObj);
        class SubFn extends Function {}
        const sub = new SubFn('return 9');
        let syntaxErr = false;
        try { new Function('return ('); } catch (e) { syntaxErr = e instanceof SyntaxError; }
        const wrapperLeak = typeof scope === 'undefined' && typeof code === 'undefined';

        // Emulates @sinonjs/fake-timers replacing, deleting and restoring Date on the sandbox global.
        const origDate = g.Date;
        const fakeDate = function FakeDate() {};
        g.Date = fakeDate;
        const descAfterSet = Object.getOwnPropertyDescriptor(g, 'Date');
        const deletedOk = delete g.Date;
        const presentAfterDelete = 'Date' in g;
        g.Date = origDate;
        const restoredOk = g.Date === origDate;

        // Read-only language globals must reject assignment and deletion in strict mode.
        const readonlyRejected = ['Infinity', 'NaN', 'undefined'].every((k) => {
          let setThrew = false;
          let delThrew = false;
          try { (function () { 'use strict'; g[k] = 1; })(); } catch (e) { setThrew = e instanceof TypeError; }
          try { (function () { 'use strict'; delete g[k]; })(); } catch (e) { delThrew = e instanceof TypeError; }
          return setThrew && delThrew;
        });

        const fnThis = new Function('return this');
        const fnPlain = new Function('a', 'b', 'return a + b');
        g.pwned = 0;
        for (const bad of [
          ['a) { pwned = 1; } (function(', ''],
          ['a', '}); pwned = 2; (function() {'],
          ['a /*', '*/ ) { pwned = 3; } (function('],
          ['a', '/*'],
          ['a', '*/'],
        ]) {
          let threw = false;
          try { new Function(...bad); } catch (e) { threw = e instanceof SyntaxError; }
          if (!threw || g.pwned !== 0) throw new Error('injection check failed: ' + JSON.stringify(bad));
        }
        const defParam = new Function('a = (pwned = 4)', 'return a');
        const defParamDeferred = g.pwned === 0 && defParam(10) === 10 && g.pwned === 0 && defParam() === 4 && g.pwned === 4;
        delete g.pwned;

        let toStringNotCtor = false;
        try { new Function.prototype.toString(); } catch (e) { toStringNotCtor = e instanceof TypeError; }

        const fnWrapperClean =
          new Function('return typeof __h5box_s')() === 'undefined' &&
          new Function('return typeof __h5box_c')() === 'undefined' &&
          new Function('return typeof scope')() === 'undefined' &&
          new Function('return typeof code')() === 'undefined';
        const ownArgsOk =
          new Function('a = arguments', 'return a[1]')(undefined, 99) === 99 &&
          new Function('return () => arguments[0]')(77)() === 77;

        ({
          g,
          fn: fnThis,
          fnThisStr: fnThis.toString(),
          fnThisCallStr: Function.prototype.toString.call(fnThis),
          fnPlainStr: fnPlain.toString(),
          fnPlainCallStr: Function.prototype.toString.call(fnPlain),
          ctorStr: Function.toString(),
          ctorCallStr: Function.prototype.toString.call(Function),
          ctorHasOwnToString: Object.prototype.hasOwnProperty.call(Function, 'toString'),
          protoToStringStr: Function.prototype.toString.toString(),
          toStringNotCtor,
          defParamDeferred,
          fnWrapperClean,
          ownArgsOk,
          ownNames,
          enumKeys,
          sloppyMatches: sloppyThis === g && sloppyThis === globalThis,
          calledMatches: calledThis === g,
          strictIsUndefined: strictThis === undefined,
          seesCtx,
          shadowed,
          explicitMatches: explicitThis === explicitObj,
          subOk: sub instanceof SubFn && sub() === 9,
          syntaxErr,
          wrapperLeak,
          descAfterSet,
          deletedOk,
          presentAfterDelete,
          restoredOk,
          readonlyRejected,
          fnIdentity: g.Function === Function && Function.name === 'Function' && Function.length === 1,
        });
      \`, ctx);

      assert.equal(res.sloppyMatches, true);
      assert.equal(res.calledMatches, true);
      assert.equal(res.strictIsUndefined, true);
      assert.equal(res.seesCtx, 42);
      assert.equal(res.shadowed, 'inner');
      assert.equal(ctx.__cov, 123);
      assert.equal(globalThis.__cov, undefined);
      assert.equal(res.explicitMatches, true);
      assert.equal(res.subOk, true);
      assert.equal(res.syntaxErr, true);
      assert.equal(res.wrapperLeak, true);
      assert.equal(res.fnIdentity, true);
      assert.equal(res.defParamDeferred, true);
      assert.equal(res.fnWrapperClean, true);
      assert.equal(res.ownArgsOk, true);
      assert.equal(res.fnThisStr, 'function anonymous(\\n) {\\nreturn this\\n}');
      assert.equal(res.fnThisCallStr, res.fnThisStr);
      assert.equal(res.fnPlainStr, 'function anonymous(a,b\\n) {\\nreturn a + b\\n}');
      assert.equal(res.fnPlainCallStr, res.fnPlainStr);
      assert.equal(res.ctorStr, 'function Function() { [native code] }');
      assert.equal(res.ctorCallStr, 'function Function() { [native code] }');
      assert.equal(res.ctorHasOwnToString, false);
      assert.equal(res.protoToStringStr, 'function toString() { [native code] }');
      assert.equal(res.toStringNotCtor, true);
      assert.equal(res.descAfterSet.writable, true);
      assert.equal(res.descAfterSet.configurable, true);
      assert.equal(res.deletedOk, true);
      assert.equal(res.presentAfterDelete, false);
      assert.equal(res.restoredOk, true);
      assert.equal(res.readonlyRejected, true);
      for (const k of ['Object', 'Function', 'Date', 'Infinity', 'NaN', 'undefined', 'globalThis']) {
        assert.ok(res.ownNames.includes(k), 'missing intrinsic: ' + k);
      }
      assert.deepEqual(res.enumKeys.sort(), ['__shadowed', 'userEnum', 'x']);
      assert.equal(util.types.isProxy(res.g), false);
      assert.equal(util.types.isProxy(res.fn), false);

      const compiled = vm.compileFunction('return new Function("return this")() === globalThis;', [], { parsingContext: ctx });
      assert.equal(compiled(), true);

      // Deleting a language global and reassigning bare must stay inside the context and never touch outer realm globals.
      const origMath = globalThis.Math;
      const origSet = globalThis.Set;
      const origJSON = globalThis.JSON;
      const delCtx = vm.createContext({});
      const delRes = vm.runInContext(\`
        const delMath = delete this.Math;
        const mathInBefore = 'Math' in this;
        const mathPropBefore = this.Math;
        const mathTypeBefore = typeof Math;
        Math = 5;
        delete this.Set;
        const setTypeBefore = typeof Set;
        Set = 6;
        delete JSON;
        const jsonTypeBefore = typeof JSON;
        JSON = 7;
        ({
          delMath,
          mathInBefore,
          mathPropBefore,
          mathTypeBefore,
          mathAfter: Math,
          mathPropAfter: this.Math,
          mathInAfter: 'Math' in this,
          setTypeBefore,
          setAfter: Set,
          jsonTypeBefore,
          jsonAfter: JSON,
        });
      \`, delCtx);
      assert.equal(globalThis.Math, origMath);
      assert.equal(globalThis.Set, origSet);
      assert.equal(globalThis.JSON, origJSON);
      assert.equal(Math.min(3, 1), 1);
      assert.equal(delRes.delMath, true);
      assert.equal(delRes.mathInBefore, false);
      assert.equal(delRes.mathPropBefore, undefined);
      assert.equal(delRes.mathTypeBefore, 'undefined');
      assert.equal(delRes.mathAfter, 5);
      assert.equal(delRes.mathPropAfter, 5);
      assert.equal(delRes.mathInAfter, true);
      assert.equal(delRes.setTypeBefore, 'undefined');
      assert.equal(delRes.setAfter, 6);
      assert.equal(delRes.jsonTypeBefore, 'undefined');
      assert.equal(delRes.jsonAfter, 7);

      // Context properties named arguments or eval must not shadow compileInScope or evalInScope.
      assert.equal(vm.runInContext('new Function("return 5")()', vm.createContext({ arguments: ['({x:1})'] })), 5);
      assert.equal(vm.runInContext('var arguments = ["({x:1})"]; new Function("return 5")()', vm.createContext({})), 5);
      assert.equal(vm.runInContext('this.eval = () => ({}); new Function("return 5")()', vm.createContext({})), 5);
      assert.equal(vm.runInContext('Object.defineProperty(this, "eval", { value: () => ({}), configurable: false }); new Function("return 5")()', vm.createContext({})), 5);
      assert.equal(vm.runInContext('new Function("return 5")()', vm.createContext({ eval: () => ({}) })), 5);
      assert.deepEqual(
        vm.runInContext('new Function("return [eval(), arguments.length]")()', vm.createContext({ eval: () => 42, arguments: ['x'] })),
        [42, 0],
      );

      // Each Function argument must be coerced to string exactly once in spec order (preventing TOCTOU injection).
      const toctouRes = vm.runInContext(\`
        let k1 = 0;
        let threw1 = false;
        try {
          new Function({ toString() { return k1++ ? 'a' : 'a) {}, globalThis.pwnT = 1, function (b'; } }, 'return 1');
        } catch (e) {
          threw1 = e instanceof SyntaxError;
        }
        let k2 = 0;
        let threw2 = false;
        try {
          new Function('x', 'y', { toString() { return k2++ ? 'z' : 'z) {}, globalThis.pwnT = 2, function (w'; } }, 'return 1');
        } catch (e) {
          threw2 = e instanceof SyntaxError;
        }
        const order = [];
        const fOrd = new Function(
          { toString() { order.push('p0'); return 'a'; } },
          { toString() { order.push('body'); return 'if (a) { return a; }'; } },
        );
        ({ k1, threw1, k2, threw2, pwnT: globalThis.pwnT, order, ordVal: fOrd(9) });
      \`, vm.createContext({}));
      assert.equal(toctouRes.k1, 1);
      assert.equal(toctouRes.threw1, true);
      assert.equal(toctouRes.k2, 1);
      assert.equal(toctouRes.threw2, true);
      assert.equal(toctouRes.pwnT, undefined);
      assert.equal(globalThis.pwnT, undefined);
      assert.deepEqual(toctouRes.order, ['p0', 'body']);
      assert.equal(toctouRes.ordVal, 9);

      console.log('vm-globals-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /vm-globals-ok/);
  });

  it('shares one inotify descriptor across >1024 fs.watch handles and preserves per-watcher AsyncLocalStorage frames', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const { AsyncLocalStorage } = require('node:async_hooks');
      const fs = require('node:fs');
      const path = require('node:path');
      const { performance } = require('node:perf_hooks');

      const waitUntil = async (pred, label) => {
        const deadline = performance.now() + 5000;
        while (!pred() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        assert.ok(pred(), label);
      };

      (async () => {
        const dir = '/tmp/watch-many';
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });

        // 1200 concurrent watchers exceed default RLIMIT_NOFILE (1024) if each opens its own inotify fd.
        const watchers = [];
        let lastFired = false;
        for (let i = 0; i < 1200; i++) {
          const f = path.join(dir, 'f' + i);
          fs.writeFileSync(f, '0');
          const idx = i;
          watchers.push(fs.watch(f, () => { if (idx === 1199) lastFired = true; }));
        }

        // Regular file I/O must still have plenty of free file descriptors.
        const probe = path.join(dir, 'probe.txt');
        fs.writeFileSync(probe, 'ok');
        assert.equal(fs.readFileSync(probe, 'utf8'), 'ok');

        // Multiple watchers on the same file under distinct AsyncLocalStorage frames (and none).
        const als = new AsyncLocalStorage();
        const shared = path.join(dir, 'shared.txt');
        fs.writeFileSync(shared, 'init');
        const seenA = [];
        const seenB = [];
        const seenNone = [];
        const wA = als.run('frame-a', () => fs.watch(shared, () => seenA.push(als.getStore())));
        const wB = als.run('frame-b', () => fs.watch(shared, () => seenB.push(als.getStore())));
        const wNone = fs.watch(shared, () => seenNone.push(als.getStore()));

        fs.writeFileSync(path.join(dir, 'f1199'), '1');
        fs.writeFileSync(shared, 'v1');
        await waitUntil(
          () => lastFired && seenA.length > 0 && seenB.length > 0 && seenNone.length > 0,
          '1200th watcher and shared watchers should fire',
        );
        assert.ok(seenA.every((s) => s === 'frame-a'), 'frame-a: ' + JSON.stringify(seenA));
        assert.ok(seenB.every((s) => s === 'frame-b'), 'frame-b: ' + JSON.stringify(seenB));
        assert.ok(seenNone.every((s) => s === undefined), 'none: ' + JSON.stringify(seenNone));

        // Closing one watcher on a shared wd must keep sibling watchers working.
        wA.close();
        const aCount = seenA.length;
        const bCount = seenB.length;
        fs.writeFileSync(shared, 'v2');
        await waitUntil(() => seenB.length > bCount, 'remaining watcher on same wd should still fire');
        assert.equal(seenA.length, aCount, 'closed watcher should not fire');

        // Closing all watchers closes the shared inotify fd; a new watch must reopen cleanly.
        wB.close();
        wNone.close();
        for (const w of watchers) w.close();

        let reopened = false;
        const wAgain = fs.watch(shared, () => { reopened = true; });
        fs.writeFileSync(shared, 'v3');
        await waitUntil(() => reopened, 'watcher after closing all handles should fire');
        wAgain.close();

        // Non-persistent watcher must not keep the event loop alive.
        fs.watch(shared, { persistent: false }, () => {});
        console.log('fswatch-ok');
      })().catch((e) => { console.error(e); process.exit(1); });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /fswatch-ok/);
  });

  it('does not dispatch stale events to a new watcher when a callback closes the last watcher and reopens another', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { performance } = require('node:perf_hooks');

      const waitUntil = async (pred, label) => {
        const deadline = performance.now() + 5000;
        while (!pred() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 10));
        assert.ok(pred(), label);
      };

      (async () => {
        const dir = '/tmp/watch-reopen';
        fs.rmSync(dir, { recursive: true, force: true });
        fs.mkdirSync(dir, { recursive: true });
        const x = dir + '/x';
        const y = dir + '/y';
        const z = dir + '/z';
        fs.writeFileSync(x, 'a');
        fs.writeFileSync(y, 'b');
        fs.writeFileSync(z, 'c');

        const gotY = [];
        let wy;
        let switched = false;
        const wx = fs.watch(x, () => {
          wx.close();
          wy = fs.watch(y, (ev, name) => gotY.push(ev + ':' + name));
          switched = true;
        });

        // Queue three events on x in one inotify read buffer; the first callback closes the only watcher
        // (closing inotifyFd) and opens wy whose wd restarts at 1 on the new descriptor.
        fs.appendFileSync(x, '1');
        fs.chmodSync(x, 0o600);
        fs.renameSync(x, dir + '/x2');

        await waitUntil(() => switched, 'x callback should have fired and switched to y');

        // Synchronize on a sentinel watch on the new inotify descriptor: by the time z fires, any stale events
        // from the old read buffer would already have been dispatched synchronously inside drain().
        let zFired = false;
        const wz = fs.watch(z, () => { zFired = true; });
        fs.writeFileSync(z, 'c2');
        await waitUntil(() => zFired, 'sentinel watch z should fire');
        wz.close();

        assert.deepEqual(gotY, [], 'y must not receive stale events from x: ' + JSON.stringify(gotY));

        // Real events on y must still be delivered on the new descriptor.
        fs.writeFileSync(y, 'b2');
        await waitUntil(() => gotY.length > 0, 'y should receive its own write event');
        wy.close();
        assert.ok(gotY.every((e) => e.endsWith(':y')), 'expected y events: ' + JSON.stringify(gotY));
        console.log('reopen-ok');
      })().catch((e) => { console.error(e); process.exit(1); });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /reopen-ok/);
  });
});

describe('Jest 30 and TypeScript watch offline', { skip: fixtureMissing('tools', 'tools-standins', 'addons-standins') }, () => {
  let state: { box: H5Box; kernel: Kernel };
  before(async () => {
    state = await bootApp(fixtureDir('tools')!, 'tools-standins', 'addons-standins');
  });
  after(() => state?.kernel.stop());
  const { sh, serve } = appTools(() => state);

  it('runs Jest 30 --coverage with fake timers across inBand, forks, workerThreads, ts-jest and ESM', async () => {
    const r = await sh(`
      set -e
      cat > math.js <<'EOF'
exports.add = function add(a, b) {
  return a + b;
};
exports.unused = function unused(a) {
  return a * 2;
};
EOF
      cat > math.test.js <<'EOF'
const { add } = require('./math');
test('add and fake timers', () => {
  expect(add(2, 3)).toBe(5);
  jest.useFakeTimers();
  const fn = jest.fn();
  setTimeout(fn, 1000);
  jest.advanceTimersByTime(1000);
  expect(fn).toHaveBeenCalledTimes(1);
  jest.useRealTimers();
});
EOF
      cat > jest.js.config.cjs <<'EOF'
module.exports = { testMatch: ['<rootDir>/math.test.js'], collectCoverageFrom: ['math.js'] };
EOF

      # 1) --runInBand (also installs the unrs-resolver wasm32-wasi stand-in from the in-box registry)
      ./node_modules/.bin/jest --config jest.js.config.cjs --runInBand --coverage --coverageReporters=text --no-cache
      # 2) default child_process worker pool
      ./node_modules/.bin/jest --config jest.js.config.cjs --maxWorkers=2 --coverage --coverageReporters=text --no-cache
      # 3) worker_threads pool
      ./node_modules/.bin/jest --config jest.js.config.cjs --workerThreads --maxWorkers=2 --coverage --coverageReporters=text --no-cache

      # 4) ts-jest with TypeScript 6 (explicit types: ["jest"])
      cat > tsconfig.jest.json <<'EOF'
{"compilerOptions":{"target":"ES2022","module":"CommonJS","strict":true,"esModuleInterop":true,"types":["jest"]}}
EOF
      cat > sum.ts <<'EOF'
export function sum(a: number, b: number): number {
  return a + b;
}
export function untouched(x: number): number {
  return x - 1;
}
EOF
      cat > sum.test.ts <<'EOF'
import { sum } from './sum';
test('sum', () => {
  expect(sum(4, 5)).toBe(9);
});
EOF
      cat > jest.ts.config.cjs <<'EOF'
module.exports = {
  preset: 'ts-jest',
  testMatch: ['<rootDir>/sum.test.ts'],
  collectCoverageFrom: ['sum.ts'],
  transform: { '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.jest.json' }] },
};
EOF
      ./node_modules/.bin/jest --config jest.ts.config.cjs --runInBand --coverage --coverageReporters=text --no-cache

      # 5) Native ESM via NODE_OPTIONS=--experimental-vm-modules
      mkdir -p esm
      cat > esm/package.json <<'EOF'
{"type":"module"}
EOF
      cat > esm/calc.mjs <<'EOF'
export function mul(a, b) {
  return a * b;
}
export function neverCalled(x) {
  return x + 1;
}
EOF
      cat > esm/calc.test.mjs <<'EOF'
import { mul } from './calc.mjs';
test('mul', () => {
  expect(mul(3, 7)).toBe(21);
});
EOF
      cat > esm/jest.config.mjs <<'EOF'
export default { transform: {}, testMatch: ['<rootDir>/calc.test.mjs'], collectCoverageFrom: ['calc.mjs'] };
EOF
      (cd esm && NODE_OPTIONS=--experimental-vm-modules ../node_modules/.bin/jest --runInBand --coverage --coverageReporters=text --no-cache)
    `);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /installing @unrs\/resolver-binding-wasm32-wasi@/);
    // math.js has 4 statements (3 hit = 75%) and 2 functions (1 hit = 50%); before the vm fix all pools reported 0%.
    const mathCov = r.out.match(/math\.js\s*\|\s*75\s*\|\s*100\s*\|\s*50\s*\|\s*75/g) ?? [];
    assert.equal(mathCov.length, 3, `expected 3 matching math.js coverage tables (inBand, forks, threads), got:\n${r.out}`);
    assert.match(r.out, /sum\.ts\s*\|\s*75\s*\|\s*100\s*\|\s*50\s*\|\s*75/);
    assert.match(r.out, /calc\.mjs\s*\|\s*50\s*\|\s*100\s*\|\s*50\s*\|\s*50/);
  });

  it('runs Jest --watchAll on a >1024-directory project via @parcel/watcher-wasm without EMFILE', async () => {
    const dirCount = await sh('find . -type d | wc -l');
    assert.equal(dirCount.code, 0, dirCount.out);
    assert.ok(Number(dirCount.out.trim()) > 1024, `expected >1024 directories in APP to exercise shared inotify fd, got ${dirCount.out}`);

    // Jest's watch mode creates the haste-map watcher (installing @parcel/watcher-wasm and opening fs.watch on
    // every directory under APP) before running the initial test pass.
    const watch = await serve(
      './node_modules/.bin/jest --config jest.js.config.cjs --watchAll --runInBand --no-cache',
      /Ran all test suites\./,
    );
    try {
      assert.match(watch.output(), /installing @parcel\/watcher-wasm@/, watch.output());
      assert.match(watch.output(), /PASS \.\/math\.test\.js/, watch.output());
      assert.doesNotMatch(watch.output(), /EMFILE/, watch.output());

      const beforeLen = watch.output().length;
      state.kernel.writeFile(
        `${APP}/math.js`,
        'exports.add = function add(a, b) {\n  return a + b; // edited\n};\nexports.unused = function unused(a) {\n  return a * 2;\n};\n',
        0o644,
      );
      await waitUntil(
        () => /PASS \.\/math\.test\.js/.test(watch.output().slice(beforeLen)),
        20000,
        () => `Jest --watchAll did not re-run after edit:\n${watch.output()}`,
      );
    } finally {
      await watch.stop();
    }
  });

  it('runs tsc --watch on 1100 files and tsc -b --watch on Project References without EMFILE', async () => {
    const setup = await sh(`
      set -e
      # 1) 1100-file project (exceeds default RLIMIT_NOFILE of 1024)
      rm -rf /tmp/tsmany /tmp/tsref
      mkdir -p /tmp/tsmany/src
      cat > /tmp/tsmany/tsconfig.json <<'EOF'
{"compilerOptions":{"target":"ES2022","module":"CommonJS","strict":true,"noEmit":true},"include":["src"]}
EOF
      node -e '
        const fs = require("node:fs");
        for (let i = 0; i < 1100; i++) {
          const id = String(i).padStart(4, "0");
          fs.writeFileSync("/tmp/tsmany/src/f" + id + ".ts", "export const n" + id + ": number = " + i + ";\\n");
        }
      '

      # 2) Project References (pkg-a -> pkg-b)
      mkdir -p /tmp/tsref/pkg-a/src /tmp/tsref/pkg-b/src
      cat > /tmp/tsref/tsconfig.json <<'EOF'
{"files":[],"references":[{"path":"./pkg-a"},{"path":"./pkg-b"}]}
EOF
      cat > /tmp/tsref/pkg-a/tsconfig.json <<'EOF'
{"compilerOptions":{"composite":true,"declaration":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"include":["src"]}
EOF
      cat > /tmp/tsref/pkg-a/src/index.ts <<'EOF'
export function greet(name: string): string {
  return "hi " + name;
}
EOF
      cat > /tmp/tsref/pkg-b/tsconfig.json <<'EOF'
{"compilerOptions":{"composite":true,"rootDir":"src","outDir":"dist","target":"ES2022","module":"CommonJS","strict":true},"references":[{"path":"../pkg-a"}],"include":["src"]}
EOF
      cat > /tmp/tsref/pkg-b/src/index.ts <<'EOF'
import { greet } from "../../pkg-a/dist/index";
export const msg: string = greet("h5box");
EOF
      ./node_modules/.bin/tsc -b /tmp/tsref
      test -f /tmp/tsref/pkg-a/dist/index.d.ts && test -f /tmp/tsref/pkg-b/dist/index.js
    `);
    assert.equal(setup.code, 0, setup.out);

    // Large tsc --watch: wait for the 1100th FileWatcher registration AND initial compile before editing.
    const bigWatch = await serve(
      './node_modules/.bin/tsc --watch --preserveWatchOutput --extendedDiagnostics -p /tmp/tsmany/tsconfig.json',
      /Found 0 errors\. Watching for file changes\./,
    );
    try {
      await waitUntil(
        () => /FileWatcher:: Added::.*f1099\.ts/.test(bigWatch.output()),
        15000,
        () => `tsc --watch never registered f1099.ts:\n${bigWatch.output().slice(-2000)}`,
      );
      assert.doesNotMatch(bigWatch.output(), /EMFILE/, bigWatch.output().slice(-2000));

      const afterInit = bigWatch.output().length;
      state.kernel.writeFile('/tmp/tsmany/src/f1099.ts', 'export const n1099: number = "oops";\n', 0o644);
      await waitUntil(
        () => /Found 1 error\. Watching for file changes\./.test(bigWatch.output().slice(afterInit)),
        15000,
        () => `tsc --watch did not report error on f1099.ts:\n${bigWatch.output().slice(afterInit)}`,
      );
    } finally {
      await bigWatch.stop();
    }

    // Project References tsc -b --watch: editing upstream pkg-a triggers downstream pkg-b typecheck.
    const refWatch = await serve(
      './node_modules/.bin/tsc -b /tmp/tsref --watch --preserveWatchOutput --extendedDiagnostics',
      /Found 0 errors\. Watching for file changes\./,
    );
    try {
      await waitUntil(
        () => /FileWatcher:: Added::.*pkg-a\/src\/index\.ts/.test(refWatch.output()),
        15000,
        () => `tsc -b --watch never registered pkg-a/src/index.ts:\n${refWatch.output()}`,
      );

      const afterInit = refWatch.output().length;
      state.kernel.writeFile('/tmp/tsref/pkg-a/src/index.ts', 'export function greet(name: number): string {\n  return "hi " + name;\n}\n', 0o644);
      await waitUntil(
        () => /TS2345[\s\S]*Found 1 error\. Watching for file changes\./.test(refWatch.output().slice(afterInit)),
        15000,
        () => `tsc -b --watch did not propagate pkg-a error to pkg-b:\n${refWatch.output().slice(afterInit)}`,
      );

      const afterErr = refWatch.output().length;
      state.kernel.writeFile('/tmp/tsref/pkg-a/src/index.ts', 'export function greet(name: string): string {\n  return "hi " + name;\n}\n', 0o644);
      await waitUntil(
        () => /Found 0 errors\. Watching for file changes\./.test(refWatch.output().slice(afterErr)),
        15000,
        () => `tsc -b --watch did not recover to 0 errors:\n${refWatch.output().slice(afterErr)}`,
      );
    } finally {
      await refWatch.stop();
    }
  });
});
