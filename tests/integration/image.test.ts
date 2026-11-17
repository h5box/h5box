// Root filesystem images under Node: mounted from bytes and over HTTP, used
// by real programs, changed like any other files, and kept out of
// persistence while unchanged.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  bootH5Box,
  createKernel,
  MemoryPersistStore,
  mountImage,
  run,
  type Kernel,
} from '../../src/node/index.ts';
import { HEAD_PROBE } from '../../src/kernel/fs/image.ts';
import { MemFile } from '../../src/kernel/fs/memfs.ts';
import { buildImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';
import { manyFiles } from './image-cases.ts';

// scripts/serve.mjs has no type declarations.
const { createServer } = (await import(new URL('../../scripts/serve.mjs', import.meta.url).href)) as {
  createServer(root: string): http.Server;
};

// The demo's root filesystem, plus a large file nobody reads (incompressible).
let seed = 1;
const unread = new Uint8Array(1 << 20).map(() => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed;
});
const { image, id } = buildImage({
  entries: [...(await rootfsEntries()), { path: '/usr/share/unread.bin', data: unread }],
  mtime: 1_700_000_000_000,
});
const ENV = ['PATH=/bin:/usr/bin', 'HOME=/root'];
const README = /^This filesystem lives in memory/;

const sh = (kernel: Kernel, script: string) => run(kernel, { path: '/bin/sh', argv: ['sh', '-c', script], env: ENV, timeoutMs: 20000 });
/** Text without the colours of the welcome text (/etc/motd). */
const uncoloured = (text: string) => text.replace(/\x1b\[[\d;]*m/g, '');

const inode = (kernel: Kernel, path: string) => kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, path, false, null);
const loaded = (kernel: Kernel, path: string): boolean => (inode(kernel, path) as MemFile).isLoaded;

describe('root filesystem images', () => {
  it('boots from an image in memory: programs run, files can be changed, deleted and created', async () => {
    const kernel = createKernel();
    try {
      const info = await mountImage(kernel, image);
      assert.equal(info.id, id);
      assert.ok(info.entries > 60, `${info.entries} entries`);
      assert.equal(loaded(kernel, '/bin/toolbox'), false, 'mounting reads no file contents');

      const r = await sh(
        kernel,
        [
          'ls /bin | wc -l',
          'head -n 2 /etc/motd',
          '/opt/tests/hello | head -n 1',
          'ls -l /root/demo.sh',
          'echo replaced > /etc/motd; cat /etc/motd',
          'rm /root/demo.sh; ls /root',
          'mkdir -p /srv/www/new && echo fresh > /srv/www/new/page.html && ls /srv/www',
          'mv /srv/www/style.css /tmp/moved.css && cat /tmp/moved.css | wc -l',
        ].join('; '),
      );
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^\s*38\n/);
      assert.match(uncoloured(r.stdout), /\n  Welcome to h5box\n/);
      assert.match(r.stdout, /\nhello from h5box\n/);
      assert.match(r.stdout, /\n-rwxr-xr-x\s+1\s+307 \/root\/demo\.sh\n/);
      assert.match(r.stdout, /\nreplaced\nREADME\.txt\napp\.js\nindex\.html\nnew\nstyle\.css\n\s*2\n$/);
      assert.equal(new TextDecoder().decode(await kernel.readFile('/srv/www/new/page.html')), 'fresh\n');
      // Only what was used was read.
      assert.equal(loaded(kernel, '/bin/toolbox'), true);
      assert.equal(loaded(kernel, '/opt/tests/fs'), false);
      assert.equal(loaded(kernel, '/srv/www/app.js'), false);
      assert.equal(inode(kernel, '/root').mode & 0o7777, 0o700);
      assert.equal(inode(kernel, '/tmp').mode & 0o7777, 0o1777);
      assert.equal(inode(kernel, '/etc/hosts').isRegular, true, 'the base system stays where the image has nothing');
    } finally {
      kernel.stop();
    }
  });

  it('persistence keeps changed image files, and neither copies nor loads the others', async () => {
    const store = new MemoryPersistStore();
    const first = bootH5Box({ persistStore: store });
    try {
      await first.box.mountImage(image);
      await first.box.enablePersistence('image-test');
      assert.match(await first.box.readFile('/root/README.txt', 'utf-8'), README);
      await first.box.sync();
      assert.deepEqual([...store.records.keys()].sort(), [], 'nothing differs from the system that was booted');
      assert.equal(loaded(first.kernel, '/root/demo.sh'), false, 'a sync loads nothing');

      await first.box.writeFile('/root/demo.sh', 'echo changed\n', { mode: 0o755 });
      await first.box.rename('/root/README.txt', '/root/README.moved');
      await first.box.writeFile('/home/user/notes.txt', 'mine\n');
      await first.box.sync();
      assert.deepEqual(
        [...store.records.keys()].sort(),
        ['/home/user', '/home/user/notes.txt', '/root', '/root/README.moved', '/root/README.txt', '/root/demo.sh'],
      );
      assert.equal(store.records.get('/root/README.txt')?.kind, 'whiteout');
    } finally {
      first.box.shutdown();
    }

    const second = bootH5Box({ persistStore: store });
    try {
      await second.box.mountImage(image);
      await second.box.enablePersistence('image-test');
      assert.equal(await second.box.readFile('/root/demo.sh', 'utf-8'), 'echo changed\n');
      assert.match(await second.box.readFile('/root/README.moved', 'utf-8'), README);
      assert.equal(await second.box.exists('/root/README.txt'), false, 'the image file that was moved away stays away');
      assert.equal(await second.box.readFile('/home/user/notes.txt', 'utf-8'), 'mine\n');
    } finally {
      second.box.shutdown();
    }
  });

  describe('over HTTP', () => {
    let dir: string;
    let ranged: http.Server;
    let plain: http.Server;
    const log: { server: string; range: string | null; status: number; bytes: number }[] = [];
    const urlOf = (server: http.Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}/rootfs.h5img`;

    const listen = async (server: http.Server, name: string): Promise<void> => {
      server.on('request', (req, res) => {
        res.on('finish', () =>
          log.push({
            server: name,
            range: req.headers.range ?? null,
            status: res.statusCode,
            bytes: Number(res.getHeader('content-length') ?? 0),
          }),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    };

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), 'h5img-'));
      writeFileSync(join(dir, 'rootfs.h5img'), image);
      ranged = createServer(dir);
      await listen(ranged, 'ranged');
      // A server that ignores Range.
      plain = http.createServer((_req, res) => {
        res.setHeader('Content-Length', image.length);
        res.end(image);
      });
      await listen(plain, 'plain');
    });

    after(() => {
      ranged.close();
      plain.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('reads the index with one Range request, then each file in one more', async () => {
      log.length = 0;
      const { box, kernel } = bootH5Box();
      try {
        await box.mountImage(urlOf(ranged));
        assert.deepEqual(log, [{ server: 'ranged', range: `bytes=0-${HEAD_PROBE - 1}`, status: 206, bytes: Math.min(HEAD_PROBE, image.length) }]);
        const r = await run(kernel, { path: '/bin/cat', argv: ['cat', '/etc/motd'], env: ENV });
        assert.match(uncoloured(r.stdout), /^\n  Welcome to h5box\n/);
        // toolbox and motd: neighbours in the image, but toolbox was needed first.
        assert.ok(log.length <= 3 && log.slice(1).every((e) => e.status === 206), JSON.stringify(log));
        const before = log.length;
        assert.match(await box.readFile('/srv/www/index.html', 'utf-8'), /Hello from inside the box/);
        assert.match(await box.readFile('/srv/www/style.css', 'utf-8'), /font/);
        assert.ok(log.length <= before + 1, 'files of one directory come in one chunk');
        const total = log.reduce((n, e) => n + e.bytes, 0);
        assert.ok(total < image.length / 2, `${total} of ${image.length} bytes`);
      } finally {
        box.shutdown();
      }
    });

    it('reads an index of any size: one request while it fits the first read, one more for the rest', async () => {
      for (const [count, requests] of [
        [12000, 1],
        [24000, 2],
      ] as const) {
        const big = manyFiles(count);
        // Both are well over the 64 KiB that the first read used to be; the second is longer than it is now.
        assert.ok(big.indexLength > 2 * 65536 && (requests === 1) === big.indexLength + 48 < HEAD_PROBE, `${count}: ${big.indexLength}`);
        writeFileSync(join(dir, 'many.h5img'), big.image);
        log.length = 0;
        const { box } = bootH5Box();
        try {
          const info = await box.mountImage(urlOf(ranged).replace('rootfs.h5img', 'many.h5img'));
          assert.equal(info.entries, count + 101); // the files, /many and its 100 directories
          assert.deepEqual(log.map((e) => e.range), [`bytes=0-${HEAD_PROBE - 1}`, `bytes=${HEAD_PROBE}-${big.indexLength + 47}`].slice(0, requests));
          assert.equal(await box.readFile(`/many/d99/${(await box.readDirectory('/many/d99'))[0].name}`, 'utf-8').then((t) => /^file \d+\n$/.test(t)), true);
        } finally {
          box.shutdown();
        }
      }
    });

    it('falls back to one full download when the server ignores Range', async () => {
      log.length = 0;
      const { box, kernel } = bootH5Box();
      try {
        await box.mountImage(urlOf(plain));
        const r = await run(kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
        assert.match(r.stdout, /hello from h5box/);
        assert.equal(uncoloured(await box.readFile('/etc/motd', 'utf-8')).split('\n')[1], '  Welcome to h5box');
        assert.deepEqual(log, [{ server: 'plain', range: `bytes=0-${HEAD_PROBE - 1}`, status: 200, bytes: image.length }]);
      } finally {
        box.shutdown();
      }
    });

    it('serves ranges, revalidation and the whole file', async () => {
      const url = urlOf(ranged);
      const suffix = await fetch(url, { headers: { Range: 'bytes=-10' } });
      assert.equal(suffix.status, 206);
      assert.equal(suffix.headers.get('Content-Range'), `bytes ${image.length - 10}-${image.length - 1}/${image.length}`);
      assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), image.subarray(image.length - 10));
      const whole = await fetch(url);
      assert.equal(whole.status, 200);
      assert.equal((await whole.arrayBuffer()).byteLength, image.length);
      const again = await fetch(url, { headers: { 'If-None-Match': whole.headers.get('ETag')! } });
      assert.equal(again.status, 304);
      assert.equal((await fetch(url, { headers: { Range: `bytes=${image.length}-` } })).status, 416);
    });
  });
});
