// The Node host keeps V8's code of the Node.js runtime for the next node processes and threads
// (src/runtime/codecache.node.ts): only once a JavaScript executable has run, and only the runtime's own
// scripts, not the code of a box program.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codeCacheBytes } from '../../src/node/platform.ts';
import { CODE_CACHE_MAX_BYTES } from '../../src/runtime/codecache.node.ts';
import { boot, hasNode } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: the code the Node host keeps', { skip }, () => {
  it('holds the runtime\'s scripts once node has run, and no box program\'s code', async () => {
    const t = boot({ kernel: { jsExecutables: true } });
    try {
      assert.equal((await t.exec(['/bin/true'])).code, 0);
      assert.equal(codeCacheBytes(), 0, 'nothing before a JavaScript executable runs');

      const user = (n: number) => `${Array.from({ length: 200 }, (_, i) => `function f${n}_${i}(x) { return x * ${i} + ${n}; }`).join('\n')}\nconsole.log(f${n}_7(6));`;
      t.kernel.writeFile('/tmp/a.js', user(1), 0o644);
      t.kernel.writeFile('/tmp/b.js', user(2), 0o644);
      const run = async (...argv: string[]) => {
        const r = await t.exec(['/usr/bin/node', ...argv], { cwd: '/tmp' });
        assert.equal(r.code, 0, r.stderr);
        // The worker offered its code on its own port before it exited; the exit comes on another. Both waiting at
        // once, this thread may hear of the exit first (libuv takes them in the order the ports were made): the
        // rest of what waits is delivered before setImmediate's turn.
        await new Promise((resolve) => setImmediate(resolve));
        return r.stdout.trim();
      };
      await run('-e', '0');
      const runtime = codeCacheBytes();
      assert.ok(runtime > 100_000, `${runtime} bytes`);
      await run('-e', '0');
      assert.equal(codeCacheBytes(), runtime, 'a node process that found all it compiled adds nothing');

      assert.equal(await run('/tmp/a.js'), '43');
      const withMainModule = codeCacheBytes();
      assert.equal(await run('/tmp/b.js'), '44');
      assert.equal(codeCacheBytes(), withMainModule, 'a box program\'s own code is not kept');
      // The builtins vm and eval need are kept once; the code a program compiles with them is not.
      await run('-e', "require('vm'); eval('1')");
      const withVm = codeCacheBytes();
      assert.equal(await run('-e', "require('vm').runInThisContext('function g() { return 1 }'); new Function('return 2')(); eval('3')"), '');
      assert.equal(codeCacheBytes(), withVm, 'nor the code it compiles');

      // Every builtin: what one build of the runtime can leave, well under the host's limit.
      await run('-e', "for (const m of require('module').builtinModules) { try { require(m) } catch {} }");
      const all = codeCacheBytes();
      assert.ok(all < 4 << 20 && all < CODE_CACHE_MAX_BYTES, `${all} bytes`);
    } finally {
      t.stop();
    }
  });
});
