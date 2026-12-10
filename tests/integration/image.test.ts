// Root filesystem images under Node: mounted from bytes and over HTTP, used
// by real programs, changed like any other files.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  bootH5Box,
  createKernel,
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
      // Only what was used was read; compiled executables release their memfs copy once compiled.
      assert.equal(loaded(kernel, '/bin/toolbox'), false);
      assert.equal(loaded(kernel, '/tmp/moved.css'), true);
      assert.equal(loaded(kernel, '/opt/tests/fs'), false);
      assert.equal(loaded(kernel, '/srv/www/app.js'), false);
      assert.equal(inode(kernel, '/root').mode & 0o7777, 0o700);
      assert.equal(inode(kernel, '/tmp').mode & 0o7777, 0o1777);
      assert.equal(inode(kernel, '/etc/hosts').isRegular, true, 'the base system stays where the image has nothing');
    } finally {
      kernel.stop();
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
        [32000, 2],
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

    it('asks at once for the files an image leads with, when the first read cut them off; the other files wait to be opened', async () => {
      // A file of 600 KiB that nobody wrote a reader for, first in the data: the first read holds only the start of it.
      const lead = new Uint8Array(randomBytes(600 * 1024));
      const entries = [
        { path: '/lead/small.txt', data: 'small\n' },
        { path: '/lead/big.bin', data: lead },
        { path: '/later/other.txt', data: 'other\n' },
      ];
      const requests = async (first: string[] | undefined): Promise<string[]> => {
        writeFileSync(join(dir, 'led.h5img'), buildImage({ entries, mtime: 1_700_000_000_000, first }).image);
        log.length = 0;
        const { box } = bootH5Box();
        try {
          await box.mountImage(urlOf(ranged).replace('rootfs.h5img', 'led.h5img'));
          // Nothing is opened: what is asked for beyond the first read, is asked for by the mount.
          await new Promise((resolve) => setTimeout(resolve, 300));
          const asked = log.map((e) => e.range!);
          assert.equal(Buffer.compare(await box.readFile('/lead/big.bin'), lead), 0);
          assert.equal(await box.readFile('/lead/small.txt', 'utf-8'), 'small\n');
          return [...asked, '|', ...log.slice(asked.length).map((e) => e.range!)];
        } finally {
          box.shutdown();
        }
      };
      const head = `bytes=0-${HEAD_PROBE - 1}`;
      const led = await requests(['/lead']);
      assert.equal(led[0], head);
      assert.equal(led.indexOf('|'), 2, `the first read, and one request for the rest of what leads: ${JSON.stringify(led)}`);
      assert.equal(led.length, 3, 'reading the files that lead asks for nothing more');
      // Without `first` nothing is asked for before a file is opened.
      const plain = await requests(undefined);
      assert.deepEqual([plain[0], plain[1]], [head, '|']);
      assert.ok(plain.length > 2);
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

    it('coalesces same-directory font reads into one HTTP Range without pulling sibling or huge font directories', async () => {
      const makeNoise = (s: number, n: number) => {
        const b = new Uint8Array(n);
        let x = s | 1;
        for (let i = 0; i < n; i++) {
          x ^= x << 13;
          x ^= x >>> 17;
          x ^= x << 5;
          b[i] = x & 0xff;
        }
        return b;
      };
      const famA = ['Bold.ttf', 'BoldItalic.ttf', 'Italic.ttf', 'Regular.ttf'].map((name, i) => ({
        path: `/usr/share/fonts/office/fam-a/${name}`,
        data: makeNoise(100 + i * 2, 180 * 1024),
      }));
      const famB = ['Bold.ttf', 'Regular.ttf'].map((name, i) => ({
        path: `/usr/share/fonts/office/fam-b/${name}`,
        data: makeNoise(200 + i * 2, 180 * 1024),
      }));
      const cjkBig = makeNoise(300, 5 * 1024 * 1024);
      const cjkLicense = 'OFL license text\n';
      const built = buildImage({
        entries: [
          { path: '/a/pad.bin', data: makeNoise(1, HEAD_PROBE + 64 * 1024) },
          ...famA,
          ...famB,
          { path: '/usr/share/fonts/zjk/A-LICENSE', data: cjkLicense },
          { path: '/usr/share/fonts/zjk/Big.otf', data: cjkBig },
        ],
        mtime: 1_700_000_000_000,
      });
      writeFileSync(join(dir, 'fonts.h5img'), built.image);
      log.length = 0;
      const { box, kernel } = bootH5Box();
      try {
        await box.mountImage(urlOf(ranged).replace('rootfs.h5img', 'fonts.h5img'));
        assert.equal(log.length, 1, 'mounting reads only header/index, never fonts');

        // Reading one file in fam-a coalesces all 4 files in fam-a into a single Range request.
        for (const f of famA) {
          assert.equal(Buffer.compare(await box.readFile(f.path), f.data), 0, f.path);
        }
        assert.equal(log.length, 2, `all 4 fam-a fonts in 1 Range: ${JSON.stringify(log)}`);
        assert.ok(log[1].bytes < 1.2 * 1024 * 1024, `only fam-a fetched (${log[1].bytes} B), not fam-b or zjk`);
        assert.equal(loaded(kernel, famB[0].path), false, 'fam-b stayed lazy');
        assert.equal(loaded(kernel, '/usr/share/fonts/zjk/Big.otf'), false, 'zjk stayed lazy');

        // Reading 17-byte A-LICENSE in zjk does NOT pull 5 MiB Big.otf (> 4 MiB cap).
        const beforeLic = log.length;
        assert.equal(await box.readFile('/usr/share/fonts/zjk/A-LICENSE', 'utf-8'), cjkLicense);
        assert.equal(log.length, beforeLic + 1);
        assert.ok(log[beforeLic].bytes <= 300 * 1024, `reading LICENSE did not pull 5 MiB font (${log[beforeLic].bytes} B)`);
      } finally {
        box.shutdown();
      }
    });
  });
});
