// vm, module and VFS bindings of the Node.js runtime (src/nodejs/bindings/esm.ts,
// src/nodejs/bindings/modules.ts): SourceTextModule / SyntheticModule lifecycle,
// import.meta initialization, vm context hoisting and function redefinition,
// syntax error arrow messages, package.json parsing, and CommonJS named exports.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js vm, module and VFS bindings', { skip }, () => {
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

  it('links and evaluates vm.SourceTextModule and SyntheticModule with import.meta and context', async () => {
    const code = `
      const assert = require('node:assert');
      const vm = require('node:vm');
      (async () => {
        const ctx = vm.createContext({ base: 10 });
        const syn = new vm.SyntheticModule(['x'], function () { this.setExport('x', 3); }, { context: ctx });
        assert.throws(() => syn.setExport('missing', 1), ReferenceError);
        const mod = new vm.SourceTextModule(
          'import { x } from "syn"; export const out = base + x + import.meta.tag;',
          {
            context: ctx,
            initializeImportMeta(meta, m) {
              assert.strictEqual(m, mod);
              meta.tag = 5;
            },
          },
        );
        await mod.link((spec) => { assert.strictEqual(spec, 'syn'); return syn; });
        assert.strictEqual(mod.hasAsyncGraph(), false);
        assert.strictEqual(mod.hasTopLevelAwait(), false);
        await mod.evaluate();
        assert.strictEqual(mod.namespace.out, 18);
        // Re-evaluating does not re-run.
        await mod.evaluate();
        // Context has no enumerable internal host_defined_option_symbol.
        assert.deepStrictEqual(Object.getOwnPropertySymbols(ctx).filter((s) => Object.prototype.propertyIsEnumerable.call(ctx, s)), []);
        console.log('ok');
      })();
    `;
    assert.equal(await run(['--experimental-vm-modules', '-e', code]), 'ok\n');
  });

  it('hoists and redefines functions in vm.runInContext and chains compileFunction scopes', async () => {
    const code = `
      const assert = require('node:assert');
      const vm = require('node:vm');
      const ctx = vm.createContext({});
      vm.runInContext('function f() { return 1; }', ctx);
      vm.runInContext('function f() { return 2; }', ctx);
      assert.strictEqual(vm.runInContext('f()', ctx), 2);
      const fn = vm.compileFunction('return a + b + c;', ['c'], {
        parsingContext: vm.createContext({ a: 10 }),
        contextExtensions: [{ b: 20 }],
      });
      assert.strictEqual(fn(3), 33);
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('decorates CJS and vm.Script syntax errors with source arrow messages', async () => {
    t.kernel.writeFile('/work/bad.cjs', 'var foo bar;\n', 0o644);
    const code = `
      const assert = require('node:assert');
      const vm = require('node:vm');
      try { require('/work/bad.cjs'); assert.fail(); } catch (e) {
        assert.match(e.stack, /bad\\.cjs:1/);
        assert.match(e.stack, /var foo bar;/);
      }
      assert.throws(() => new vm.Script('var a b;', { filename: 'inline.js' }), SyntaxError);
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('resists Object.prototype mutation during package.json and dynamic import loading', async () => {
    t.kernel.mkdirp('/work/pkg');
    t.kernel.writeFile('/work/pkg/package.json', '{}', 0o644);
    t.kernel.writeFile('/work/pkg/index.js', 'module.exports = "clean";\n', 0o644);
    t.kernel.writeFile('/work/entry.mjs', 'export const v = 42;\n', 0o644);
    const code = `
      const assert = require('node:assert');
      const { Channel } = require('node:diagnostics_channel');
      for (const k of ['name', 'main', 'type', 'exports', 'imports']) {
        Object.defineProperty(Object.prototype, k, {
          __proto__: null,
          get() { throw new Error('get ' + k); },
          set() { if (k === 'name' && this instanceof Channel) return; throw new Error('set ' + k); },
        });
      }
      assert.strictEqual(require('/work/pkg'), 'clean');
      import('/work/entry.mjs').then((m) => {
        assert.strictEqual(m.v, 42);
        process.stdout.write('ok\\n');
      });
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('parses package.json inside node:vfs and exposes CJS object-literal getter exports to ESM', async () => {
    t.kernel.writeFile(
      '/work/cjs-getters.cjs',
      'const a = 1; module.exports = { a, get b() { return 2; }, /* c */ c() { return 3; } };\n',
      0o644,
    );
    t.kernel.writeFile('/work/use-cjs.mjs', 'import { a, b, c } from "./cjs-getters.cjs"; console.log(a + b + c());\n', 0o644);
    assert.equal(await run(['/work/use-cjs.mjs']), '6\n');

    const vfsCode = `
      const assert = require('node:assert');
      const vfs = require('node:vfs');
      const v = vfs.create();
      v.mkdirSync('/app', { recursive: true });
      v.writeFileSync('/app/package.json', JSON.stringify({ main: 'entry.js' }));
      v.writeFileSync('/app/entry.js', 'module.exports = 77;');
      v.mkdirSync('/bad', { recursive: true });
      v.writeFileSync('/bad/package.json', 'null');
      v.writeFileSync('/bad/index.js', 'module.exports = 1;');
      const mp = v.mount();
      assert.strictEqual(require(mp + '/app'), 77);
      assert.throws(() => require(mp + '/bad'), { code: 'ERR_INVALID_PACKAGE_CONFIG' });
      v.unmount();
      console.log('ok');
    `;
    assert.equal(await run(['--experimental-vfs', '-e', vfsCode]), 'ok\n');
  });
  it('compiles a script without running any of it, even text that would close a wrapper early', async () => {
    const code = `
      const assert = require('node:assert');
      const vm = require('node:vm');
      globalThis.ran = 0;
      assert.throws(() => new vm.Script('}); globalThis.ran++; (function(){'), SyntaxError);
      assert.throws(() => new vm.Script('return 1'), SyntaxError);
      assert.strictEqual(globalThis.ran, 0);
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });
});
