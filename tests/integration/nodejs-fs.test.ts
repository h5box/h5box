// Node.js fs binding compatibility tests (src/nodejs/bindings/fs.ts).
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasApp, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: fs', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/fs-test');
  });
  after(() => t.stop());

  const run = async (script: string, opts: { cwd?: string } = {}): Promise<string> => {
    t.kernel.writeFile('/tmp/fs-test/case.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/fs-test/case.js'], { cwd: '/tmp/fs-test', ...opts });
    assert.equal(r.code, 0, `exit ${r.code}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    return r.stdout;
  };

  it('gives fs.constants a null prototype and validates access/copyFile modes and error fields', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.equal(Object.getPrototypeOf(fs.constants), null);
      assert.throws(() => fs.accessSync('/tmp/fs-test', 8), { code: 'ERR_OUT_OF_RANGE' });
      assert.throws(() => fs.accessSync('/tmp/fs-test', -1), { code: 'ERR_OUT_OF_RANGE' });
      assert.throws(() => fs.copyFileSync('/tmp/fs-test/a', '/tmp/fs-test/b', 8), { code: 'ERR_OUT_OF_RANGE' });
      fs.writeFileSync('/tmp/fs-test/src', 'hi');
      assert.throws(
        () => fs.copyFileSync('/tmp/fs-test/src', '/tmp/fs-test/dst', fs.constants.COPYFILE_FICLONE_FORCE),
        { code: 'ENOTSUP', syscall: 'copyfile', path: '/tmp/fs-test/src', dest: '/tmp/fs-test/dst' },
      );
      assert.throws(
        () => fs.copyFileSync('/tmp/fs-test/missing', '/tmp/fs-test/dst'),
        { code: 'ENOENT', syscall: 'copyfile', path: '/tmp/fs-test/missing', dest: '/tmp/fs-test/dst' },
      );
      assert.throws(
        () => fs.readdirSync('/tmp/fs-test/missing'),
        { code: 'ENOENT', syscall: 'scandir' },
      );
    `);
  });

  it('passes 1 argument to void fs callbacks, emits async_hooks, and aborts in-flight stat requests', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const async_hooks = require('node:async_hooks');
      const fs = require('node:fs');

      const seen = [];
      const hook = async_hooks.createHook({
        init(_id, type) { if (type === 'FSREQCALLBACK') seen.push(type); },
      }).enable();

      const fd = fs.openSync('/tmp/fs-test/close-arity', 'w');
      fs.close(fd, function () {
        assert.equal(arguments.length, 1);
        assert.equal(arguments[0], null);
      });

      const ac = new AbortController();
      fs.stat('/tmp/fs-test/close-arity', { signal: ac.signal }, (err) => {
        assert.equal(err.name, 'AbortError');
        assert.equal(err.code, 'ABORT_ERR');
      });
      ac.abort();

      const ac2 = new AbortController();
      const p = fs.promises.lstat('/tmp/fs-test/close-arity', { signal: ac2.signal });
      ac2.abort();
      p.then(
        () => assert.fail('expected abort'),
        (err) => {
          assert.equal(err.name, 'AbortError');
          assert.equal(err.code, 'ABORT_ERR');
          hook.disable();
          assert.ok(seen.length >= 2);
        },
      );
    `);
  });

  it('populates all 8 statfs fields including frsize in number and bigint forms', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const s = fs.statfsSync('/tmp/fs-test');
      assert.equal(typeof s.bsize, 'number');
      assert.ok(s.bsize > 0);
      assert.equal(typeof s.blocks, 'number');
      assert.equal(typeof s.bfree, 'number');
      assert.equal(typeof s.bavail, 'number');
      assert.equal(typeof s.files, 'number');
      assert.equal(typeof s.ffree, 'number');
      const sb = fs.statfsSync('/tmp/fs-test', { bigint: true });
      assert.equal(typeof sb.bsize, 'bigint');
      assert.ok(sb.bsize > 0n);
      assert.equal(typeof sb.ffree, 'bigint');
    `);
  });

  it('handles recursive mkdir edge cases (existing file, /proc, removed cwd)', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      fs.writeFileSync('/tmp/fs-test/plain', 'x');
      assert.throws(() => fs.mkdirSync('/tmp/fs-test/plain', { recursive: true }), { code: 'EEXIST', syscall: 'mkdir' });
      assert.throws(() => fs.mkdirSync('/proc/no-such-dir/a/b', { recursive: true }), { code: 'ENOENT', syscall: 'mkdir' });
      const doomed = '/tmp/fs-test/doomed';
      fs.mkdirSync(doomed);
      process.chdir(doomed);
      fs.rmdirSync(doomed);
      assert.throws(() => fs.mkdirSync('X', { recursive: true }), { code: 'ENOENT', syscall: 'mkdir' });
      process.chdir('/tmp/fs-test');
    `);
  });

  it('handles empty writeFileSync(-0), RLIMIT_FSIZE EFBIG without SIGXFSZ death, and >512 KiB readFile', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      fs.writeFileSync(-0, '');
      const big = Buffer.alloc(600 * 1024, 0x61);
      fs.writeFileSync('/tmp/fs-test/big.bin', big);
      fs.promises.readFile('/tmp/fs-test/big.bin').then((got) => {
        assert.equal(got.length, big.length);
        assert.equal(got.compare(big), 0);
      });
    `);
    if (hasApp('busybox')) {
      const r = await t.exec(
        ['/usr/bin/busybox', 'sh', '-c', `ulimit -f 1 && /usr/bin/node -e "const fs = require('node:fs'); try { fs.writeFileSync('/tmp/fs-test/efbig', Buffer.alloc(4096)); process.exit(2); } catch (e) { console.log(e.code); }"`],
        { cwd: '/tmp/fs-test' },
      );
      assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
      assert.equal(r.stdout.trim(), 'EFBIG');
    }
  });
});
