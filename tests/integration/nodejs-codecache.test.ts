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

  it('reuses persistent script rewrite cache across processes with dynamic import(), direct eval(), vm isolation, and corrupt-file fallback', async () => {
    const t = boot({ kernel: { jsExecutables: true } });
    try {
      t.kernel.mkdirp('/tmp/rw/dir1');
      t.kernel.mkdirp('/tmp/rw/dir2');
      t.kernel.writeFile('/tmp/rw/dir1/dep.mjs', "export const tag = 'from-dir1';\n", 0o644);
      t.kernel.writeFile('/tmp/rw/dir2/dep.mjs', "export const tag = 'from-dir2';\n", 0o644);

      // Identical source bytes in two directories: tests await + AsyncLocalStorage, dynamic import(),
      // direct eval(), nested eval(await ...), and direct eval() invoking import() against the caller's referrer.
      const sharedMod = `const { AsyncLocalStorage } = require('node:async_hooks');
const als = new AsyncLocalStorage();
async function run() {
  const localVar = 41;
  return als.run('ctx-ok', async () => {
    const dep = await import('./dep.mjs');
    const direct = eval('localVar + 1');
    const nested = eval(await Promise.resolve('localVar + 2'));
    const viaEval = await eval('import("./dep.mjs")');
    const err = new Error('boom');
    const line = (err.stack || '').split('\\n').find((l) => l.includes('mod.cjs')) || '';
    return {
      als: als.getStore(),
      tag: dep.tag,
      direct,
      nested,
      viaEval: viaEval.tag,
      hasLine10: /:10:17\\b/.test(line),
    };
  });
}
run().then((r) => console.log(JSON.stringify(r)));
`;
      t.kernel.writeFile('/tmp/rw/dir1/mod.cjs', sharedMod, 0o644);
      t.kernel.writeFile('/tmp/rw/dir2/mod.cjs', sharedMod, 0o644);

      const execNode = async (args: string[]) => {
        const r = await t.exec(['/usr/bin/node', ...args], { cwd: '/tmp/rw' });
        assert.equal(r.code, 0, r.stderr || r.stdout);
        return r.stdout.trim();
      };
      const listCacheFiles = async (): Promise<{ dir: string; files: string[] }> => {
        const out = await execNode([
          '-e',
          "const fs = require('node:fs'); const ds = fs.readdirSync('/tmp').filter((n) => n.startsWith('h5box-awaits-')); console.log(JSON.stringify(ds.map((d) => ({ dir: '/tmp/' + d, files: fs.readdirSync('/tmp/' + d).sort() }))));",
        ]);
        const dirs = JSON.parse(out) as { dir: string; files: string[] }[];
        assert.equal(dirs.length, 1, `expected 1 cache dir, got ${JSON.stringify(dirs)}`);
        return dirs[0];
      };

      // 1. Cold run in dir1 populates persistent mode-3 (awaits + imports) binary cache file.
      const out1 = JSON.parse(await execNode(['/tmp/rw/dir1/mod.cjs']));
      assert.deepEqual(out1, { als: 'ctx-ok', tag: 'from-dir1', direct: 42, nested: 43, viaEval: 'from-dir1', hasLine10: true });
      const after1 = await listCacheFiles();
      const mode3Files = after1.files.filter((f) => f.endsWith('-3'));
      assert.equal(mode3Files.length, 1, `expected 1 mode-3 cache entry, got ${after1.files.join(',')}`);
      const cachePath = `${after1.dir}/${mode3Files[0]}`;
      const raw = await t.kernel.readFile(cachePath);
      assert.equal(new TextDecoder().decode(raw.subarray(0, 4)), 'H5E2');

      // 2. Warm run of the same file in a fresh process hits the binary cache cleanly.
      const out2 = JSON.parse(await execNode(['/tmp/rw/dir1/mod.cjs']));
      assert.deepEqual(out2, out1);

      // 3. Identical bytes at a different path (dir2) reuse the SAME cache file (no new entry)
      //    while materializing dir2's referrer for both direct import() and eval('import(...)').
      const out3 = JSON.parse(await execNode(['/tmp/rw/dir2/mod.cjs']));
      assert.deepEqual(out3, { als: 'ctx-ok', tag: 'from-dir2', direct: 42, nested: 43, viaEval: 'from-dir2', hasLine10: true });
      assert.deepEqual((await listCacheFiles()).files, after1.files, 'same source at another path should hit existing cache entry');

      // 4. vm.Script (inVm = true) uses distinct mode bits so indirect eval stays in the vm context.
      const vmSnippet = `const v = (0, eval)("typeof boxSecret"); v;`;
      t.kernel.writeFile('/tmp/rw/vm-check.cjs', `const vm = require('node:vm');
const code = ${JSON.stringify(vmSnippet)};
const ctx = vm.createContext({ boxSecret: 123 });
const a = new vm.Script(code, { filename: 'vm-a.js' }).runInContext(ctx);
const b = new vm.Script(code, { filename: 'vm-b.js' }).runInContext(ctx);
console.log(JSON.stringify({ a, b, host: (0, eval)("typeof boxSecret") }));
`, 0o644);
      const vm1 = JSON.parse(await execNode(['/tmp/rw/vm-check.cjs']));
      const vm2 = JSON.parse(await execNode(['/tmp/rw/vm-check.cjs']));
      assert.deepEqual(vm1, { a: 'number', b: 'number', host: 'undefined' });
      assert.deepEqual(vm2, vm1);
      assert.ok((await listCacheFiles()).files.some((f) => f.endsWith('-6')), 'expected vm mode-6 cache entry');

      // 5. Corrupt cache files (garbage bytes and oversized header counts) fall back to acorn cleanly.
      t.kernel.writeFile(cachePath, 'not-a-valid-cache', 0o600);
      assert.deepEqual(JSON.parse(await execNode(['/tmp/rw/dir1/mod.cjs'])), out1);
      const hugeHdr = new Uint8Array(12);
      const dv = new DataView(hugeHdr.buffer);
      dv.setUint32(0, 0x32453548, true);
      dv.setUint32(4, 0xffffffff, true);
      t.kernel.writeFile(cachePath, hugeHdr, 0o600);
      assert.deepEqual(JSON.parse(await execNode(['/tmp/rw/dir2/mod.cjs'])), out3);
    } finally {
      t.stop();
    }
  });
});
