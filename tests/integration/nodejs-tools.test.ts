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

  it('evaluates indirect eval inside the vm context global scope while keeping direct eval local', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const origMath = globalThis.Math;
      const ctx = vm.createContext({ base: 10 });
      const res = vm.runInContext(\`
        (0, eval)('Math = 2');
        const indirectThis = (0, eval)('this') === this;
        const strictIndirectThis = (0, eval)('"use strict"; this') === this;
        (0, eval)('"use strict"; var strictOnly = 99;');
        const strictLeaked = 'strictOnly' in this;
        const propThis = globalThis.eval('this') === globalThis;
        const alias = eval;
        const aliasThis = alias('this') === this;
        const callThis = eval.call(null, 'this') === this;
        const optThis = eval?.('this') === this;
        const nonStr = (0, eval)(123);
        const sameRef = eval === this.eval && eval === globalThis.eval;
        const evalStr = Function.prototype.toString.call(eval);
        let newEvalThrew = false;
        try { new eval(); } catch (e) { newEvalThrew = e instanceof TypeError; }

        // Indirect eval sees context globals, not enclosing function locals; sloppy var is configurable on context.
        const indirectScope = (function () {
          const secret = 77;
          (0, eval)('var fromIndirect = 88');
          return [(0, eval)('typeof secret'), (0, eval)('base')];
        })();
        const fromIndirectVal = this.fromIndirect;
        const delIndirectVar = delete this.fromIndirect;

        // Direct eval still accesses local variables, creates function-local var, and handles nesting/parens/0-arg.
        // Spread eval(...['...']) is indirect in V8 and must still evaluate inside the context without touching outer realm.
        const directScope = (function () {
          const local = 41;
          eval('var localVar = 1');
          const nested = eval('eval("local + localVar")');
          const directNested = eval(eval('"local + 2"'));
          const directParen = (eval)('local + 3');
          const spreadCtx = eval(...['base + 5']);
          eval(...['Map = 6']);
          const directZero = eval();
          eval('(0, eval)("Set = 3")');
          return [eval('local + localVar'), nested, directNested, directParen, spreadCtx, directZero];
        })();

        // Locally shadowed eval whose argument throws must not leave direct-eval tracking stuck on.
        const localZeroLen = (function () {
          const eval = (...a) => a.length;
          try { eval((() => { throw new Error('arg'); })()); } catch {}
          return eval();
        })();
        (0, eval)('JSON = 4');

        // Direct eval inside new Function in context.
        const fnDirect = new Function('a', 'return eval("a + base")')(5);

        // Direct eval combined with await in both orders (await eval(...) and eval(await ...)).
        const asyncEval = (async () => {
          const a = await eval('Promise.resolve(11)');
          const b = eval(await Promise.resolve('22'));
          const arrow = async () => eval(await Promise.resolve('33'));
          return [a, b, await arrow()];
        })();

        ({
          ctxMath: Math,
          ctxSet: Set,
          ctxMap: Map,
          ctxJSON: JSON,
          fromIndirectVal,
          delIndirectVar,
          indirectThis,
          strictIndirectThis,
          strictLeaked,
          propThis,
          aliasThis,
          callThis,
          optThis,
          nonStr,
          sameRef,
          evalStr,
          newEvalThrew,
          indirectScope,
          directScope,
          localZeroLen,
          fnDirect,
          asyncEval,
        });
      \`, ctx);

      (async () => {
        assert.equal(globalThis.Math, origMath, 'outer Math must not be corrupted');
        assert.equal(Math.min(4, 2), 2);
        assert.equal(typeof globalThis.Set, 'function', 'outer Set must not be corrupted');
        assert.equal(typeof globalThis.Map, 'function', 'outer Map must not be corrupted');
        assert.equal(typeof globalThis.JSON, 'object', 'outer JSON must not be corrupted');
        assert.equal(globalThis.fromIndirect, undefined, 'indirect eval var must not leak to outer realm');
        assert.equal(res.ctxMath, 2);
        assert.equal(res.ctxSet, 3);
        assert.equal(res.ctxMap, 6);
        assert.equal(res.ctxJSON, 4);
        assert.equal(res.fromIndirectVal, 88);
        assert.equal(res.delIndirectVar, true);
        assert.equal(res.indirectThis, true);
        assert.equal(res.strictIndirectThis, true);
        assert.equal(res.strictLeaked, false);
        assert.equal(res.propThis, true);
        assert.equal(res.aliasThis, true);
        assert.equal(res.callThis, true);
        assert.equal(res.optThis, true);
        assert.equal(res.nonStr, 123);
        assert.equal(res.sameRef, true);
        assert.equal(res.evalStr, 'function eval() { [native code] }');
        assert.equal(res.newEvalThrew, true);
        assert.deepEqual(res.indirectScope, ['undefined', 10]);
        assert.deepEqual(res.directScope, [42, 42, 43, 44, 15, undefined]);
        assert.equal(res.localZeroLen, 0);
        assert.equal(res.fnDirect, 15);
        assert.deepEqual(await res.asyncEval, [11, 22, 33]);

        // Self-assigned context eval keeps direct-eval semantics.
        const selfAssigned = vm.runInContext(
          'this.eval = this.eval; (function () { const k = 9; return eval("k"); })()',
          vm.createContext({}),
        );
        assert.equal(selfAssigned, 9);

        // Deleted eval in context rejects direct eval instead of running outer eval.
        const delEvalThrew = vm.runInContext(
          'delete this.eval; let ok = false; try { eval("Math = 99"); } catch (e) { ok = e instanceof TypeError || e instanceof ReferenceError; } ok;',
          vm.createContext({}),
        );
        assert.equal(delEvalThrew, true);
        assert.equal(globalThis.Math, origMath);

        console.log('indirect-eval-ok');
      })().catch((e) => { console.error(e); process.exit(1); });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /indirect-eval-ok/);
  });

  it('preserves ASI before direct eval in CommonJS, function bodies, vm scripts, and ESM', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const vm = require('node:vm');

      const dir = fs.mkdtempSync('/tmp/eval-asi-');
      const bt = String.fromCharCode(96);

      // 1. CommonJS module without semicolons + previous lines ending with number, ), ], identifier, template literal.
      const cjsFile = path.join(dir, 'mod.cjs');
      fs.writeFileSync(cjsFile, [
        'var b = 1',
        'eval("b += 1")',
        'const f = () => 10',
        'f()',
        'eval("b += 2")',
        'const arr = [10]',
        'arr[0]',
        'eval("b += 4")',
        'b',
        'eval("b += 8")',
        'const s = ' + bt + 'hi' + bt,
        'eval("b += 16")',
        'function inFn() {',
        '  var x = 2',
        '  eval("x += 3")',
        '  return x',
        '}',
        'module.exports = { b, fnVal: inFn() }',
      ].join('\\n'));

      const cjsOut = require(cjsFile);
      assert.deepEqual(cjsOut, { b: 32, fnVal: 5 });

      // 2. vm script without semicolons (both direct eval and indirect eval?.() / eval.call()).
      const vmSrc = [
        'var b = 1',
        'eval("b += 1")',
        'const f = () => 1',
        'f()',
        'eval("b += 2")',
        'const arr = [1]',
        'arr[0]',
        'eval("b += 4")',
        'b',
        'eval("b += 8")',
        'const s = ' + bt + 'hi' + bt,
        'eval("b += 16")',
        'function inVmFn() {',
        '  var x = 2',
        '  eval("x += 5")',
        '  return x',
        '}',
        'const vOpt = eval?.("b")',
        'b',
        'eval.call(null, "b += 32")',
        'const res = { b, fnVal: inVmFn(), vOpt }',
        'res',
      ].join('\\n');
      const vmOut = vm.runInContext(vmSrc, vm.createContext({}));
      assert.deepEqual(vmOut, { b: 64, fnVal: 7, vOpt: 32 });

      // 3. ESM module without semicolons (let m = 1 followed by eval('m')).
      const mjsFile = path.join(dir, 'mod.mjs');
      fs.writeFileSync(mjsFile, [
        'let m = 1',
        'eval("m += 10")',
        'const g = () => 1',
        'g()',
        'eval("m += 20")',
        'const a = [1]',
        'a[0]',
        'eval("m += 30")',
        'm',
        'eval("m += 40")',
        'const t = ' + bt + 'esm' + bt,
        'eval("m += 50")',
        'export const out = m',
      ].join('\\n'));

      import(mjsFile).then((mod) => {
        assert.equal(mod.out, 151);
        fs.rmSync(dir, { recursive: true, force: true });
        console.log('eval-asi-ok');
      }).catch((e) => {
        console.error(e);
        process.exit(1);
      });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /eval-asi-ok/);
  });

  it('keeps indirect eval isolated after throwing eval lookups, reentrant getters, and hook probes', async () => {
    const r = await sh(`node --experimental-vm-modules - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const origMath = globalThis.Math;
      const origSet = globalThis.Set;
      const origMap = globalThis.Map;

      // 1. TDZ on let eval outside vm must not leak into subsequent vm indirect eval or eval === this.eval.
      try { { eval('1'); let eval = 0; } } catch {}
      const ctx1 = vm.createContext({});
      const r1 = vm.runInContext("const eq = eval === this.eval; (0, eval)('Math = 2'); [eq, Math];", ctx1);
      assert.deepEqual(Array.from(r1), [true, 2]);
      assert.equal(globalThis.Math, origMath, 'outer Math corrupted after host TDZ eval');

      // 2. TDZ on let eval caught inside the SAME vm script before indirect eval.
      const ctx2 = vm.createContext({});
      const r2 = vm.runInContext(
        "try { { eval('1'); let eval = 0; } } catch {} const eq = eval === this.eval; (0, eval)('Math = 3'); [eq, Math];",
        ctx2,
      );
      assert.deepEqual(Array.from(r2), [true, 3]);
      assert.equal(globalThis.Math, origMath, 'outer Math corrupted after same-script TDZ eval');

      // 3. Throwing getter for eval inside with(...) caught before indirect eval.
      const ctx3 = vm.createContext({});
      const r3 = vm.runInContext(
        "try { with ({ get eval() { throw 1; } }) eval('1'); } catch {} const eq = eval === this.eval; (0, eval)('Math = 4'); [eq, Math];",
        ctx3,
      );
      assert.deepEqual(Array.from(r3), [true, 4]);
      assert.equal(globalThis.Math, origMath, 'outer Math corrupted after throwing with-getter');

      // 4. Reentrant getter on eval that runs another vm context while outer eval lookup is in progress.
      const innerCtx = vm.createContext({});
      const ctx4 = vm.createContext({
        runInner() {
          const eq = vm.runInContext("const ok = eval === this.eval; (0, eval)('Set = 7'); ok;", innerCtx);
          assert.equal(eq, true);
        },
      });
      const r4 = vm.runInContext(
        "with ({ get eval() { runInner(); return (s) => 'custom:' + s; } }) { var g = eval('ok'); } const eq = eval === this.eval; (0, eval)('Math = 5'); [g, eq, Math];",
        ctx4,
      );
      assert.deepEqual(Array.from(r4), ['custom:ok', true, 5]);
      assert.equal(innerCtx.Set, 7);
      assert.equal(globalThis.Set, origSet, 'outer Set corrupted after reentrant getter');
      assert.equal(globalThis.Math, origMath, 'outer Math corrupted after reentrant getter');

      // 5. Box code probing or calling internal hooks directly must not allow escaping to outer eval.
      const ctx5 = vm.createContext({});
      const r5 = vm.runInContext(
        "globalThis.__h5box_deval?.(1); globalThis.__h5box_ie?.(eval, 1); const eq = eval === this.eval; (0, eval)('Math = 6'); [eq, Math];",
        ctx5,
      );
      assert.deepEqual(Array.from(r5), [true, 6]);
      assert.equal(globalThis.Math, origMath, 'outer Math corrupted after direct hook call');

      // 6. Indirect eval across new Function (body and default param), compileFunction, shorthand { eval }, eval.bind, and SourceTextModule.
      const ctx6 = vm.createContext({ base: 10 });
      const r6 = vm.runInContext(\`
        const f1 = new Function("return [(0, eval)('this') === this, (0, eval)('Math = 11'), Math]");
        const f2 = new Function("a = (0, eval)('Set = 12')", "return [a, Set]");
        const o = { eval };
        const bound = eval.bind(null)('base + 1');
        const eqObj = o.eval === this.eval;
        const fromF1 = f1();
        const fromF2 = f2();
        ({ eqObj, bound, fromF1, fromF2, ctxMath: Math, ctxSet: Set });
      \`, ctx6);
      assert.equal(globalThis.Math, origMath);
      assert.equal(globalThis.Set, origSet);
      assert.equal(r6.eqObj, true);
      assert.equal(r6.bound, 11);
      assert.deepEqual(Array.from(r6.fromF1), [true, 11, 11]);
      assert.deepEqual(Array.from(r6.fromF2), [12, 12]);
      assert.equal(r6.ctxMath, 11);
      assert.equal(r6.ctxSet, 12);

      // compileFunction indirect eval + direct eval with contextExtensions.
      const ctx7 = vm.createContext({ base: 20 });
      const cf = vm.compileFunction(
        "const eq = eval === globalThis.eval; (0, eval)('Map = 13'); return [eq, eval('extVal'), Map];",
        [],
        { parsingContext: ctx7, contextExtensions: [{ extVal: 33 }] },
      );
      assert.deepEqual(Array.from(cf()), [true, 33, 13]);
      assert.equal(globalThis.Map, origMap);

      // eval(eval) returns the context's eval, matching this.eval.
      assert.equal(vm.runInContext('eval(eval) === this.eval', vm.createContext({})), true);

      // Reusing one vm.Script across two contexts binds indirect eval to each context independently.
      const sharedScript = new vm.Script("[(0, eval)('this') === this, (0, eval)('tag')]");
      assert.deepEqual(Array.from(sharedScript.runInContext(vm.createContext({ tag: 'A' }))), [true, 'A']);
      assert.deepEqual(Array.from(sharedScript.runInContext(vm.createContext({ tag: 'B' }))), [true, 'B']);

      // Deleted eval with optional chaining eval?.('1') returns undefined without throwing.
      const optDeleted = vm.runInContext("delete this.eval; eval?.('Math = 99');", vm.createContext({}));
      assert.equal(optDeleted, undefined);
      assert.equal(globalThis.Math, origMath);

      // Direct eval inside a function keeps clean toString without __h5box_deval.
      const fnSrc = vm.runInContext("function f(x) { return eval(x); } f.toString();", vm.createContext({}));
      assert.ok(!fnSrc.includes('__h5box_deval') && !fnSrc.includes('__h5box_dv'), 'unexpected deval marker in toString: ' + fnSrc);

      // SourceTextModule with vm context keeps indirect eval inside the context.
      (async () => {
        const ctx8 = vm.createContext({ base: 50 });
        const mod = new vm.SourceTextModule(
          "export const eq = eval === globalThis.eval; (0, eval)('Math = 14'); export const m = Math; export const b = (0, eval)('base');",
          { context: ctx8 },
        );
        await mod.link(() => { throw new Error('unexpected'); });
        await mod.evaluate();
        assert.equal(mod.namespace.eq, true);
        assert.equal(mod.namespace.m, 14);
        assert.equal(mod.namespace.b, 50);
        assert.equal(globalThis.Math, origMath);
        console.log('eval-isolated-ok');
      })().catch((e) => { console.error(e); process.exit(1); });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /eval-isolated-ok/);
  });

  it('does not retain vm contexts in a synchronous loop when scripts mention eval', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      // Synchronous loop: 3000 contexts x 1 MiB on the V8 heap (an array, not an ArrayBuffer's off-heap store),
      // eval in a comment and in an indirect eval. Retaining the contexts until the end of the turn OOMs the worker.
      for (let i = 0; i < 3000; i++) {
        const ctx = vm.createContext({ big: new Array(131072).fill(i) });
        assert.equal(vm.runInContext('// eval\\n1', ctx), 1);
      }
      for (let i = 0; i < 500; i++) {
        const ctx = vm.createContext({ big: new Array(131072).fill(i), v: i });
        assert.equal(vm.runInContext('(0, eval)("v")', ctx), i);
      }

      // Rewritten indirect eval must be context-independent (no numeric ctxId) and must not leak __h5box_ie on this.
      const ctx = vm.createContext({});
      const info = vm.runInContext(\`
        function f() { return (0, eval)('1'); }
        ({
          src: f.toString(),
          hasOnThis: '__h5box_ie' in this,
          onThis: this.__h5box_ie,
          inOwnNames: Object.getOwnPropertyNames(this).includes('__h5box_ie'),
        });
      \`, ctx);
      assert.ok(!/__h5box_ie\\(eval\\s*,/.test(info.src), 'indirect eval rewrite must not embed ctxId: ' + info.src);
      assert.equal(info.hasOnThis, false);
      assert.equal(info.onThis, undefined);
      assert.equal(info.inOwnNames, false);

      console.log('vm-eval-no-retain-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /vm-eval-no-retain-ok/);
  });

  it('rewrites indirect eval behind a keyword-named property, yield, or a \\u escape before a slash', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');
      const origMath = globalThis.Math;
      const sources = [
        'var o = { in: 2 }; o.in / (0, eval)("Math = 1; 2")',
        'var a = { new: 4 }; a.new / (0, eval)("Math = 1; 2")',
        'var yield = 4; yield / (0, eval)("Math = 1; 2")',
        'var a = { in: 3 }; var s = \\\`\\\${a.in / 1}\\\`; (0, eval)("Math = 1; 2")',
        '(0, \\\\u0065val)("Math = 1; 2")',
        // Only property reads of eval (the pre-filter skips them): the global object's eval is the context's own.
        'globalThis.eval("Math = 1; 2")',
        'this.eval("Math = 1; 2")',
        'Reflect.get(globalThis, "eval")("Math = 1; 2")',
        'globalThis["ev" + "al"]("Math = 1; 2")',
        'const { eval: e } = globalThis; e("Math = 1; 2")',
      ];
      for (const src of sources) {
        const ctx = vm.createContext({});
        vm.runInContext(src, ctx);
        assert.equal(globalThis.Math, origMath, src);
        assert.equal(vm.runInContext('Math', ctx), 1, src);
      }
      console.log('vm-eval-prefilter-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /vm-eval-prefilter-ok/);
  });

  it('keeps logical assignment on eval (||=, ??=, &&=) sandboxed inside the vm context', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const origMath = globalThis.Math;
      const origSet = globalThis.Set;
      const origMap = globalThis.Map;
      const origJSON = globalThis.JSON;

      const ctx = vm.createContext({ base: 10 });
      const res = vm.runInContext(\`
        var e1 = (eval ||= 0);
        e1('Math = 1');
        var e2 = (eval ??= 0);
        e2('Set = 2');
        var e3 = eval ||= 0;
        e3('Map = 3');
        var e4 = (eval &&= eval);
        e4('JSON = 4');
        var eq = e1 === this.eval && e2 === this.eval && e3 === this.eval && e4 === this.eval;
        var e5 = eval ||= eval ??= 0;
        var eqNested = e5 === this.eval;
        // ASI without semicolons before logical assignment on eval.
        var a = 1
        eval ||= 0
        var f = eval ||= 0
        f('a = 7');
        ({ eq, eqNested, a, m: Math, s: Set, mp: Map, j: JSON });
      \`, ctx);

      assert.equal(globalThis.Math, origMath, 'outer Math must not be corrupted by eval ||=');
      assert.equal(globalThis.Set, origSet, 'outer Set must not be corrupted by eval ??=');
      assert.equal(globalThis.Map, origMap, 'outer Map must not be corrupted');
      assert.equal(globalThis.JSON, origJSON, 'outer JSON must not be corrupted');
      assert.equal(res.eq, true);
      assert.equal(res.eqNested, true);
      assert.equal(res.a, 7);
      assert.equal(res.m, 1);
      assert.equal(res.s, 2);
      assert.equal(res.mp, 3);
      assert.equal(res.j, 4);

      // After delete this.eval, eval ||= and eval ??= assign and return the RHS.
      const ctxDel1 = vm.createContext({});
      assert.equal(vm.runInContext('delete this.eval; var d = (eval ||= 42); [d, this.eval].join(",");', ctxDel1), '42,42');
      const ctxDel2 = vm.createContext({});
      assert.equal(vm.runInContext('delete this.eval; var d = (eval ??= 99); [d, this.eval].join(",");', ctxDel2), '99,99');

      console.log('eval-logical-assign-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /eval-logical-assign-ok/);
  });

  it('preserves new eval error, shadowed local eval identity, and dynamic import() inside vm contexts', async () => {
    const r = await sh(`node --experimental-vm-modules - <<'EOF'
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const vm = require('node:vm');

      // 1. new eval("1") throws TypeError mentioning "eval is not a constructor" (not "__h5box_ie(...)").
      const ctx = vm.createContext({ o: globalThis.eval });
      let errMsg = '';
      try {
        vm.runInContext('new eval("1")', ctx);
      } catch (e) {
        assert.ok(e instanceof TypeError);
        errMsg = e.message;
      }
      assert.match(errMsg, /\\beval is not a constructor\\b/);
      assert.ok(!errMsg.includes('__h5box_ie'), 'unexpected hook in error message: ' + errMsg);

      // 2. Local parameter / let / var / catch / named fn binding named eval keeps its exact value (even outer eval).
      const shadowed = vm.runInContext(\`
        const p = (function (eval) { return eval === o; })(o);
        const l = (() => { let eval = o; return eval === o; })();
        const v = (function () { var eval = o; return eval === o; })();
        let c = false;
        try { throw o; } catch (eval) { c = eval === o; }
        const f = function eval() { return eval; };
        const fnSelf = f() === f;
        const nf = new Function('eval', 'return eval === o')(o);
        // Outside those local bindings, bare indirect eval still resolves to the context eval.
        const stillCtx = (0, eval)('this') === this;
        [p, l, v, c, fnSelf, nf, stillCtx];
      \`, ctx);
      assert.deepEqual(Array.from(shadowed), [true, true, true, true, true, true, true]);
      const cfShadow = vm.compileFunction('return eval === o;', ['eval'], { parsingContext: ctx });
      assert.equal(cfShadow(globalThis.eval), true);

      // 3. Dynamic import() inside vm contexts: Script, direct eval, indirect eval, new Function, compileFunction, and default loader.
      (async () => {
        const dir = fs.mkdtempSync('/tmp/vm-import-');
        const mjsFile = path.join(dir, 'mod.mjs');
        fs.writeFileSync(mjsFile, 'export const answer = 42;\\n');

        const makeLoader = (targetCtx) => async (spec) => {
          const m = new vm.SyntheticModule(['val'], function () { this.setExport('val', 'loaded:' + spec); }, { context: targetCtx });
          await m.link(() => {});
          await m.evaluate();
          return m;
        };

        const ctxImp = vm.createContext({});
        const loader = makeLoader(ctxImp);
        const ctxWithLoader = vm.createContext({}, { importModuleDynamically: loader });
        const fromCtx = await vm.runInContext(
          'Promise.all([import("a"), eval(' + JSON.stringify('import("b")') + '), (0, eval)(' + JSON.stringify('import("c")') + '), new Function("p", "return import(p)")("d")])',
          ctxWithLoader,
          { importModuleDynamically: loader },
        );
        assert.deepEqual(fromCtx.map((m) => m.val), ['loaded:a', 'loaded:b', 'loaded:c', 'loaded:d']);

        const cf = vm.compileFunction('return import(p);', ['p'], {
          parsingContext: ctxWithLoader,
          importModuleDynamically: loader,
        });
        assert.equal((await cf('e')).val, 'loaded:e');

        const loadedDisk = await vm.runInContext(
          'import(' + JSON.stringify(mjsFile) + ')',
          vm.createContext({}),
          { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
        );
        assert.equal(loadedDisk.answer, 42);

        fs.rmSync(dir, { recursive: true, force: true });
        console.log('vm-eval-polish-and-import-ok');
      })().catch((e) => { console.error(e); process.exit(1); });
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /vm-eval-polish-and-import-ok/);
  });

  it('resets vm function-hoisting guard in finally when a context setter throws', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const origMath = globalThis.Math;
      const origSet = globalThis.Set;
      const writes = [];
      let shouldThrow = true;
      const ctx = vm.createContext({});
      Object.defineProperty(ctx, 'Math', {
        get() { return 'ctx-math'; },
        set(v) {
          if (shouldThrow) throw new Error('setter-boom');
          writes.push(v);
        },
        configurable: true,
        enumerable: true,
      });

      assert.throws(() => vm.runInContext('function Math() {}', ctx), /setter-boom/);
      shouldThrow = false;
      vm.runInContext('Math = 5', ctx);

      assert.equal(globalThis.Math, origMath, 'outer Math must not be corrupted after aborted hoist');
      assert.equal(Math.min(4, 2), 2);
      assert.deepEqual(writes, [5]);

      // Multi-function hoist where the second setter throws also resets the guard cleanly.
      const ctx2 = vm.createContext({});
      Object.defineProperty(ctx2, 'Set', {
        get() { return 'ctx-set'; },
        set() { throw new Error('set-boom'); },
        configurable: true,
      });
      assert.throws(() => vm.runInContext('function a() {} function Set() {}', ctx2), /set-boom/);
      assert.throws(() => vm.runInContext('Set = 9', ctx2), /set-boom/);
      assert.equal(globalThis.Set, origSet, 'outer Set must not be corrupted');

      // Hoisting wrapper preserves undefined completion value of standalone function declarations.
      const ctx3 = vm.createContext({});
      assert.equal(vm.runInContext('function f() { return 1; }', ctx3), undefined);
      assert.equal(vm.runInContext('function g() { return 2; } 42', ctx3), 42);
      assert.equal(ctx3.f(), 1);
      assert.equal(ctx3.g(), 2);

      console.log('hoist-finally-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /hoist-finally-ok/);
  });

  it('shields vm.compileFunction from eval, arguments, and internal wrapper names in context and extensions', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      // parsingContext with custom eval, arguments, __c, __s.
      const ctx = vm.createContext({
        eval: () => 99,
        arguments: ['bad'],
        __c: '99',
        __s: 'bad',
        x: 5,
      });
      const fn1 = vm.compileFunction('return x;', [], { parsingContext: ctx });
      assert.equal(fn1(), 5);
      const fn2 = vm.compileFunction('return [typeof __s, __c, eval()];', [], { parsingContext: ctx });
      assert.deepEqual(Array.from(fn2()), ['string', '99', 99]);

      // Context with only __c (exact review repro): must return function result (5), not eval(ctx.__c) (99).
      const ctxC = vm.createContext({ __c: '99' });
      assert.equal(vm.compileFunction('return 5;', [], { parsingContext: ctxC })(), 5);

      // Context with non-function eval (exact review repro): must not throw Object.defineProperty called on non-object.
      const ctxE = vm.createContext({ eval: () => 123 });
      assert.equal(vm.compileFunction('return 5;', [], { parsingContext: ctxE })(), 5);

      // parsingContext + contextExtensions both defining eval/arguments/__c/__s (plus non-configurable unscopables on ext).
      const ext = { b: 20, eval: () => 22, __c: 'ext-c', arguments: ['bad2'] };
      Object.defineProperty(ext, Symbol.unscopables, { value: {}, writable: false, configurable: false });
      const fn3 = vm.compileFunction('return [a, b, __c, eval()];', ['a'], {
        parsingContext: vm.createContext({ eval: () => 11, __c: 'ctx-c', arguments: ['bad'] }),
        contextExtensions: [ext],
      });
      assert.deepEqual(Array.from(fn3(3)), [3, 20, 'ext-c', 22]);

      // contextExtensions without parsingContext.
      const fn4 = vm.compileFunction('return [b, __c, eval()];', [], {
        contextExtensions: [{ b: 7, eval: () => 88, __c: '99', arguments: ['bad'] }],
      });
      assert.deepEqual(Array.from(fn4()), [7, '99', 88]);

      // Empty context/extension must not leak __s or __c wrapper variables.
      const fn5 = vm.compileFunction('return [typeof __s, typeof __c];', [], {
        parsingContext: vm.createContext({}),
        contextExtensions: [{ a: 1 }],
      });
      assert.deepEqual(Array.from(fn5()), ['undefined', 'undefined']);

      console.log('compile-function-shield-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /compile-function-shield-ok/);
  });

  it('hoists function declarations over existing non-configurable var bindings across scripts', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const origMath = globalThis.Math;
      const ctx = vm.createContext({});
      vm.runInContext('var f1 = 1;', ctx);
      assert.equal(ctx.f1, 1);
      assert.equal(Object.getOwnPropertyDescriptor(ctx, 'f1').configurable, false);
      vm.runInContext('function f1() { return 2; }', ctx);
      assert.equal(typeof ctx.f1, 'function');
      assert.equal(ctx.f1(), 2);
      assert.equal(vm.runInContext('f1()', ctx), 2);

      // Same for a language global declared with var first and then redefined as a function.
      vm.runInContext('var Math = 1;', ctx);
      vm.runInContext('function Math() { return 3; }', ctx);
      assert.equal(ctx.Math(), 3);
      assert.equal(globalThis.Math, origMath, 'outer Math must not be corrupted');

      // Manual non-configurable writable property overridden by a function declaration.
      const ctx2 = vm.createContext({});
      Object.defineProperty(ctx2, 'f2', { value: 10, writable: true, enumerable: true, configurable: false });
      vm.runInContext('function f2() { return 20; }', ctx2);
      assert.equal(ctx2.f2(), 20);

      console.log('hoist-over-var-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /hoist-over-var-ok/);
  });

  it('handles non-configurable non-writable Symbol.unscopables on a vm context without Proxy invariant errors', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const vm = require('node:vm');

      const unscopables = { hiddenProp: true };
      const ctx = vm.createContext({ base: 10, hiddenProp: 99 });
      Object.defineProperty(ctx, Symbol.unscopables, {
        value: unscopables,
        writable: false,
        configurable: false,
      });

      assert.equal(vm.runInContext('base + 1', ctx), 11);
      assert.equal(vm.runInContext('new Function("return base + 2")()', ctx), 12);
      assert.equal(vm.runInContext('function f() { return base + 3; } f()', ctx), 13);
      assert.equal(vm.runInContext('(0, eval)("base + 4")', ctx), 14);
      assert.equal(vm.compileFunction('return base + 5;', [], { parsingContext: ctx })(), 15);
      // Reading Symbol.unscopables through this still returns the context's own object and honors it in user code.
      assert.equal(vm.runInContext('this[Symbol.unscopables]', ctx), unscopables);
      assert.equal(vm.runInContext('typeof hiddenProp', ctx), 'undefined');

      // Also when defined before createContext.
      const pre = { x: 7 };
      Object.defineProperty(pre, Symbol.unscopables, { value: {}, writable: false, configurable: false });
      vm.createContext(pre);
      assert.equal(vm.runInContext('x + 1', pre), 8);
      assert.equal(vm.runInContext('new Function("return x + 2")()', pre), 9);

      console.log('unscopables-invariant-ok');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /unscopables-invariant-ok/);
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
    // Unlike tsc --watch, tsc -b --watch prints "Found 0 errors." before startWatching() and logs each
    // "FileWatcher:: Added::" line before calling fs.watch() (inotify_add_watch); wait for the
    // extendedDiagnostics summary ("Watcher creation time:" / "Build time:") printed after startWatching()
    // returns so every watcher is actually registered before editing pkg-a.
    const refWatch = await serve(
      './node_modules/.bin/tsc -b /tmp/tsref --watch --preserveWatchOutput --extendedDiagnostics',
      /Found 0 errors\. Watching for file changes\./,
    );
    try {
      await waitUntil(
        () => /Watcher creation time:[\s\S]*Build time:[^\n]*\n/.test(refWatch.output()),
        15000,
        () => `tsc -b --watch never finished initial watcher setup:\n${refWatch.output()}`,
      );
      assert.match(refWatch.output(), /FileWatcher:: Added::.*pkg-a\/src\/index\.ts/, refWatch.output());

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
