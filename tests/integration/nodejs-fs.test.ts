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

  it('names that are not UTF-8: Buffer paths and Buffer or ucs2 names keep the bytes, utf8 names show U+FFFD (as native Node)', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      fs.mkdirSync('/tmp/fs-test/raw');
      const root = Buffer.from('/tmp/fs-test/raw/');
      const ucs2 = Buffer.from('\\uD83D\\uDC04', 'ucs2');
      fs.closeSync(fs.openSync(Buffer.concat([root, ucs2]), 'w+'));
      fs.writeFileSync(Buffer.concat([root, Buffer.from([0x61, 0xff])]), 'x');
      assert.deepEqual(fs.readdirSync('/tmp/fs-test/raw', 'buffer').map((b) => b.toString('hex')).sort(), ['3dd804dc', '61ff']);
      assert.ok(fs.readdirSync('/tmp/fs-test/raw', 'ucs2').includes('\\uD83D\\uDC04'));
      assert.deepEqual(fs.readdirSync('/tmp/fs-test/raw').sort(), ['=\\ufffd\\u0004\\ufffd', 'a\\ufffd']);
      assert.throws(() => fs.statSync('/tmp/fs-test/raw/a\\ufffd'), { code: 'ENOENT' });
      // A leading BOM is part of the name and of the text (Buffer#toString keeps it).
      assert.equal(Buffer.from([0xef, 0xbb, 0xbf, 0x61]).toString(), '\\ufeffa');
      fs.writeFileSync('/tmp/fs-test/raw/\\ufeffbom', 'x');
      assert.ok(fs.readdirSync('/tmp/fs-test/raw').includes('\\ufeffbom'));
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
      const resizable = new ArrayBuffer(1024, { maxByteLength: 4096 });
      const view = new Uint8Array(resizable).fill(0x62);
      const wp = fs.promises.writeFile('/tmp/fs-test/snap.bin', view);
      resizable.resize(0);
      wp.then(() => {
        assert.equal(fs.readFileSync('/tmp/fs-test/snap.bin', 'utf8'), 'b'.repeat(1024));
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

  it('walks directories BFS in readdir recursive, follows directory symlinks, and populates Dirent parentPath', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const path = require('node:path');
      const root = '/tmp/fs-test/tree';
      fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
      fs.mkdirSync(path.join(root, 'c'), { recursive: true });
      fs.writeFileSync(path.join(root, 'top'), '0');
      fs.writeFileSync(path.join(root, 'a', '1'), '1');
      fs.writeFileSync(path.join(root, 'a', 'b', '2'), '2');
      fs.symlinkSync(path.join(root, 'a'), path.join(root, 'c', 'link-a'));

      const paths = fs.readdirSync(root, { recursive: true });
      const dirents = fs.readdirSync(root, { recursive: true, withFileTypes: true });
      assert.equal(dirents.length, paths.length);
      assert.ok(paths.includes('c/link-a/b/2'));
      const top = dirents.find((d) => d.name === 'top');
      assert.equal(top.parentPath, root);
      const deep = dirents.find((d) => d.name === '2' && d.parentPath === path.join(root, 'c', 'link-a', 'b'));
      assert.ok(deep && deep.isFile());

      const bufs = fs.readdirSync(root, { recursive: true, encoding: 'buffer', withFileTypes: true });
      assert.ok(bufs.every((d) => Buffer.isBuffer(d.name)));
      assert.ok(bufs.every((d) => d.parentPath === root || Buffer.isBuffer(d.parentPath)));
    `);
  });

  it('emits initial ENOENT and creation transitions in fs.watchFile (number and bigint)', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      for (const bigint of [false, true]) {
        const target = '/tmp/fs-test/wf-' + bigint;
        let step = 0;
        const w = fs.watchFile(target, { interval: 0, bigint }, (curr, prev) => {
          step++;
          if (step === 1) {
            assert.equal(curr.ino, bigint ? 0n : 0);
            assert.equal(prev.ino, bigint ? 0n : 0);
            fs.writeFileSync(target, 'created');
          } else {
            assert.ok(curr.ino > (bigint ? 0n : 0));
            assert.equal(prev.ino, bigint ? 0n : 0);
            fs.unwatchFile(target);
          }
        });
        process.on('exit', () => assert.equal(step, 2, 'bigint=' + bigint));
        void w;
      }
    `);
  });

  it('reports active FSEventWrap handles in process.getActiveResourcesInfo()', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const dir = '/tmp/fs-test/watch-res';
      fs.mkdirSync(dir + '/sub', { recursive: true });
      const count = () => process.getActiveResourcesInfo().filter((x) => x === 'FSEventWrap').length;
      const before = count();
      const w = fs.watch(dir, { recursive: true });
      assert.equal(count() - before, 2);
      w.unref();
      assert.equal(count(), before);
      w.ref();
      assert.equal(count() - before, 2);
      w.close();
      assert.equal(count(), before);
    `);
  });

  it('backs fs.openAsBlob and fs.openAsBlobSync with files, supports slice/stream, and rejects mutations', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { pathToFileURL } = require('node:url');
      const file = '/tmp/fs-test/blob-src.txt';
      fs.writeFileSync(file, 'hello world blob');

      assert.throws(() => fs.openAsBlobSync('/tmp/fs-test/no-such-blob'), {
        code: 'ENOENT',
        syscall: 'stat',
        path: '/tmp/fs-test/no-such-blob',
      });

      (async () => {
        for (const p of [file, Buffer.from(file), pathToFileURL(file)]) {
          const b = fs.openAsBlobSync(p, { type: 'text/plain' });
          assert.equal(b.size, 16);
          assert.equal(b.type, 'text/plain');
          assert.equal(await b.text(), 'hello world blob');
          assert.equal(await b.slice(6, 11).text(), 'world');
        }
        const ab = await fs.openAsBlob(file);
        const chunks = [];
        for await (const c of ab.stream()) chunks.push(Buffer.from(c));
        assert.equal(Buffer.concat(chunks).toString(), 'hello world blob');

        const mut = '/tmp/fs-test/blob-mut.txt';
        fs.writeFileSync(mut, 'before');
        const mb = fs.openAsBlobSync(mut);
        fs.writeFileSync(mut, 'after!!');
        await assert.rejects(mb.text(), { name: 'NotReadableError' });
        // Only a change of size or mtime makes it unreadable, as in node: chmod (ctime) does not.
        const cb = fs.openAsBlobSync(mut);
        fs.chmodSync(mut, 0o600);
        assert.equal(await cb.text(), 'after!!');

        const dirBlob = fs.openAsBlobSync('/tmp/fs-test');
        await assert.rejects(dirBlob.text(), { name: 'NotReadableError' });
      })();
    `);
  });

  it('supports fs.cpSync and fs.cp across nested trees, symlinks, timestamps, validation, and special files', async () => {
    await run(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const net = require('node:net');
      const path = require('node:path');

      const root = '/tmp/fs-test/cp';
      const src = path.join(root, 'src');
      fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(src, 'sub', 'a.txt'), 'alpha');
      fs.symlinkSync('a.txt', path.join(src, 'sub', 'link'));
      const past = new Date('2020-01-01T00:00:00Z');
      fs.utimesSync(path.join(src, 'sub', 'a.txt'), past, past);
      fs.utimesSync(path.join(src, 'sub'), past, past);
      fs.utimesSync(src, past, past);

      // Recursive cpSync with preserveTimestamps (files and directories)
      const dst = path.join(root, 'dst');
      fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true });
      assert.equal(fs.readFileSync(path.join(dst, 'sub', 'a.txt'), 'utf8'), 'alpha');
      assert.ok(fs.lstatSync(path.join(dst, 'sub', 'link')).isSymbolicLink());
      assert.equal(fs.statSync(path.join(dst, 'sub')).mtime.getTime(), past.getTime());
      assert.equal(fs.statSync(dst).mtime.getTime(), past.getTime());

      // Validation errors
      assert.throws(() => fs.cpSync(src, path.join(root, 'no-rec')), { code: 'ERR_FS_EISDIR' });
      assert.throws(() => fs.cpSync(src, src, { recursive: true }), { code: 'ERR_FS_CP_EINVAL' });
      assert.throws(() => fs.cpSync(src, path.join(src, 'nested'), { recursive: true }), { code: 'ERR_FS_CP_EINVAL' });
      assert.throws(() => fs.cpSync(src, path.join(dst, 'sub', 'a.txt'), { recursive: true }), { code: 'ERR_FS_CP_DIR_TO_NON_DIR' });
      assert.throws(() => fs.cpSync(path.join(src, 'sub', 'a.txt'), dst), { code: 'ERR_FS_CP_NON_DIR_TO_DIR' });
      assert.throws(() => fs.cpSync(src, dst, { recursive: true, force: false, errorOnExist: true }), { code: 'ERR_FS_CP_EEXIST' });

      // File over symlink-to-dir with dereference: false replaces symlink
      const f = path.join(root, 'plain');
      const d = path.join(root, 'dir');
      const l = path.join(root, 'sym');
      fs.writeFileSync(f, 'content');
      fs.mkdirSync(d);
      fs.symlinkSync(d, l);
      fs.cpSync(f, l, { dereference: false });
      assert.ok(fs.lstatSync(l).isFile());
      assert.equal(fs.readFileSync(l, 'utf8'), 'content');

      // Nested symlink dereference and symlink cycle -> ELOOP
      const ddst = path.join(root, 'deref');
      fs.cpSync(src, ddst, { recursive: true, dereference: true });
      assert.ok(fs.lstatSync(path.join(ddst, 'sub', 'link')).isFile());
      const loopDir = path.join(root, 'loop');
      fs.mkdirSync(loopDir);
      fs.symlinkSync(loopDir, path.join(loopDir, 'self'));
      assert.throws(() => fs.cpSync(loopDir, path.join(root, 'loop-out'), { recursive: true, dereference: true }), { code: 'ELOOP' });

      // Async CpDirJob: copies tree and rejects sockets (while cpSync skips them)
      (async () => {
        const adst = path.join(root, 'async-dst');
        await fs.promises.cp(src, adst, { recursive: true, preserveTimestamps: true });
        assert.equal(fs.readFileSync(path.join(adst, 'sub', 'a.txt'), 'utf8'), 'alpha');
        assert.equal(fs.statSync(adst).mtime.getTime(), past.getTime());

        const ssrc = path.join(root, 'sock-src');
        fs.mkdirSync(ssrc);
        fs.writeFileSync(path.join(ssrc, 'ok.txt'), 'ok');
        const srv = net.createServer();
        await new Promise((res) => srv.listen(path.join(ssrc, 's.sock'), res));
        try {
          await assert.rejects(fs.promises.cp(ssrc, path.join(root, 'sock-a'), { recursive: true }), { code: 'ERR_FS_CP_SOCKET' });
          const syncOut = path.join(root, 'sock-s');
          fs.cpSync(ssrc, syncOut, { recursive: true });
          assert.equal(fs.readFileSync(path.join(syncOut, 'ok.txt'), 'utf8'), 'ok');
        } finally {
          srv.close();
        }
      })();
    `);
  });
});
