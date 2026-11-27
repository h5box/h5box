// TypeScript type-stripping via lazily loaded amaro builtin, in a file of its own
// (tools/nodejs/build.mjs, src/nodejs/lib.ts LIB_FILES, src/nodejs/bindings/core.ts, src/nodejs/cli.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { MemFile } from '../../src/kernel/fs/memfs.ts';
import { AMARO_FILE } from '../../src/nodejs/lib.ts';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const AMARO = `/usr/lib/h5box/${AMARO_FILE}`;

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js TypeScript type-stripping (amaro)', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  it("reads amaro's file from the image only to strip types: not to run JavaScript", async () => {
    const { kernel } = t;
    const loaded = () => (kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, AMARO, false, null) as MemFile).isLoaded;
    assert.equal(loaded(), false, 'nothing has read it yet');
    const js = await t.exec(['/usr/bin/node', '-e', 'require("node:module"); console.log(1)']);
    assert.deepEqual([js.code, js.stdout, loaded()], [0, '1\n', false], js.stderr);
    t.kernel.writeFile('/work/first.ts', 'const n: number = 2;\nconsole.log(n);\n', 0o644);
    const ts = await t.exec(['/usr/bin/node', '/work/first.ts']);
    assert.deepEqual([ts.code, ts.stdout, loaded()], [0, '2\n', true], ts.stderr);
  });

  it('runs .ts, .mts and .cts files directly with default type-stripping', async () => {
    t.kernel.writeFile(
      '/work/math.ts',
      'export interface Pair { a: number; b: number }\nexport function sum(p: Pair): number { return p.a + p.b; }\n',
      0o644,
    );
    t.kernel.writeFile(
      '/work/helper.cts',
      'function double(n: number): number { return n * 2; }\nmodule.exports = { double };\n',
      0o644,
    );
    t.kernel.writeFile(
      '/work/app.ts',
      `import { sum, type Pair } from './math.ts';
       import { createRequire } from 'node:module';
       const req = createRequire(import.meta.url);
       const { double } = req('./helper.cts') as { double(n: number): number };
       const p: Pair = { a: 10, b: 11 };
       console.log(process.features.typescript, Boolean(process.versions.amaro), double(sum(p)));\n`,
      0o644,
    );

    const r = await t.exec(['/usr/bin/node', '/work/app.ts'], { cwd: '/work' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'strip true 42\n');

    t.kernel.writeFile('/work/cjs.ts', 'const x: number = 7; console.log(x * 3);\n', 0o644);
    const rCjs = await t.exec(['/usr/bin/node', '/work/cjs.ts'], { cwd: '/work' });
    assert.equal(rCjs.code, 0, rCjs.stderr);
    assert.equal(rCjs.stdout, '21\n');
  });

  it('supports -e type-stripping, module.stripTypeScriptTypes(), and --no-strip-types', async () => {
    const rEval = await t.exec(
      ['/usr/bin/node', '-e', 'const msg: string = "typed"; console.log(msg);'],
      { cwd: '/work' },
    );
    assert.equal(rEval.code, 0, rEval.stderr);
    assert.equal(rEval.stdout, 'typed\n');

    const rApi = await t.exec(
      [
        '/usr/bin/node',
        '--no-warnings',
        '-e',
        `const assert = require('node:assert');
         const { stripTypeScriptTypes } = require('node:module');
         const out = stripTypeScriptTypes('const x: number = 1;');
         assert.match(out, /const x\\s*=\\s*1;/);
         assert.throws(() => stripTypeScriptTypes('enum E { A = 1 }'), { code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' });
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(rApi.code, 0, rApi.stderr);
    assert.equal(rApi.stdout, 'ok\n');

    const rOff = await t.exec(
      ['/usr/bin/node', '--no-strip-types', '-p', 'process.features.typescript'],
      { cwd: '/work' },
    );
    assert.equal(rOff.code, 0, rOff.stderr);
    assert.equal(rOff.stdout, 'false\n');

    const rOffTs = await t.exec(['/usr/bin/node', '--no-strip-types', '/work/app.ts'], { cwd: '/work' });
    assert.notEqual(rOffTs.code, 0);
  });

  it('loads amaro lazily only when TypeScript is actually stripped', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '--no-warnings',
        '-e',
        `const assert = require('node:assert');
         const entry = 'NativeModule internal/deps/amaro/dist/index';
         assert.strictEqual(process.moduleLoadList.includes(entry), false, 'amaro must not load during plain JS execution');
         require('node:module').stripTypeScriptTypes('const a: number = 1;');
         assert.strictEqual(process.moduleLoadList.includes(entry), true, 'amaro should load on first TypeScript strip');
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it("without amaro's file: .ts fails as on a Node.js built without TypeScript support, JavaScript runs", async () => {
    await t.exec(['/bin/sh', '-c', `mv ${AMARO} ${AMARO}.away`]);
    try {
      t.kernel.writeFile('/work/plain.js', 'console.log(3);\n', 0o644);
      const js = await t.exec(['/usr/bin/node', '/work/plain.js']);
      assert.deepEqual([js.code, js.stdout], [0, '3\n'], js.stderr);
      t.kernel.writeFile('/work/away.ts', 'const n: number = 4;\nconsole.log(n);\n', 0o644);
      const ts = await t.exec(['/usr/bin/node', '/work/away.ts']);
      assert.equal(ts.code, 1);
      assert.match(ts.stderr, /Error \[ERR_NO_TYPESCRIPT\]: Node\.js is not compiled with TypeScript support/);
      assert.ok(ts.stderr.includes(`[cause]: Error: cannot read ${AMARO}`), ts.stderr);
    } finally {
      await t.exec(['/bin/sh', '-c', `mv ${AMARO}.away ${AMARO}`]);
    }
  });
});
