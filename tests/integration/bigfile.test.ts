// External storage under Node (src/kernel/fs/extfs.ts): a directory of the
// host (node/hostdir.ts, what OPFS is in a browser) and Blobs
// (fs.openAsBlob(), what a page's Files are), mounted into a box booted from
// the demo's image. The cases with real programs are shared with the browser
// step (bigfile-cases.ts). H5BOX_BIGFILE_GIB=<n> adds a file of n GiB written,
// checked and read back through both mounts, with the memory it takes.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, mkdtempSync, openAsBlob, readFileSync, readdirSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, installFile, mount, mountImage, MemoryPersistStore, run, unmount } from '../../src/node/index.ts';
import { BIGFILE_CASES } from './bigfile-cases.ts';
import { bootRootfs, hasApp, PROGRAMS_DIR, rootfsImage, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm-256color' };
const GiB = 1024 ** 3;

const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');
const sha256File = (file: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

/** The cases run BusyBox's programs; without it (no demo/apps) the box has the toolbox only. */
const NO_BUSYBOX = !hasApp('busybox') && 'needs BusyBox (demo/apps)';

describe('external storage: a host directory and Blobs', () => {
  let t: TestKernel;
  let work: string;
  let files: string;
  let randSha: string;

  async function sh(script: string, env: Record<string, string> = {}, timeoutMs = 120000) {
    return run(t.kernel, {
      path: '/bin/sh',
      argv: ['sh', '-c', script],
      env: { ...ENV, W: '/mnt/work', B: '/mnt/files', RAND_SHA: randSha, BIG: String(5 * GiB + 7), ...env },
      cwd: '/root',
      timeoutMs,
    });
  }

  before(async () => {
    t = await bootRootfs();
    work = mkdtempSync(join(tmpdir(), 'h5box-work-'));
    files = mkdtempSync(join(tmpdir(), 'h5box-files-'));
    const rand = new Uint8Array(3 * 1024 * 1024 + 17);
    for (let i = 0; i < rand.length; i += 65536) crypto.getRandomValues(rand.subarray(i, i + 65536));
    randSha = sha256(rand);
    mkdirSync(join(files, 'data'));
    writeFileSync(join(files, 'small.txt'), 'small file\n');
    writeFileSync(join(files, 'data/rand.bin'), rand);
    await mount(t.kernel, '/mnt/work', { type: 'host', directory: work });
    await mount(t.kernel, '/mnt/files', {
      type: 'blobs',
      files: [
        { path: 'small.txt', blob: await openAsBlob(join(files, 'small.txt')) },
        { path: 'data/rand.bin', blob: await openAsBlob(join(files, 'data/rand.bin')) },
      ],
    });
  });
  after(() => {
    t.stop();
    rmSync(work, { recursive: true, force: true });
    rmSync(files, { recursive: true, force: true });
  });

  for (const c of BIGFILE_CASES) {
    it(c.name, { skip: NO_BUSYBOX || (c.needs && !hasApp(c.needs)) }, async () => {
      const r = await sh(c.script);
      assert.equal(r.stdout, c.expected, `exit ${r.code}\n--- stderr\n${r.stderr}`);
      assert.equal(r.code, 0, r.stderr);
      // Whatever the box did, the host directory has nothing of it left but what the cases keep.
      assert.deepEqual(readdirSync(work).filter((n) => !n.startsWith('rand')), []);
    });
  }

  it('the mounts are in /proc/mounts and statfs() sees the host filesystem', { skip: NO_BUSYBOX }, async () => {
    const r = await sh('grep /mnt/ /proc/mounts; stat -f -c "%t %S" /mnt/work; df -P /mnt/work | tail -1 | wc -w');
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^host:${work.replace(/[/.]/g, '\\$&')} /mnt/work hostfs rw,nosuid,nodev,relatime 0 0\nblobs /mnt/files blobfs ro,nosuid,nodev,relatime 0 0\n65735546 4096\n6\n$`));
  });

  it('mmap(): private and shared mappings of a file on the storage', async () => {
    // mem works in /tmp: the storage is mounted there for the run.
    const tmp = mkdtempSync(join(tmpdir(), 'h5box-tmp-'));
    try {
      installFile(t.kernel, join(PROGRAMS_DIR, 'mem.wasm'), '/usr/bin/memtest');
      await mount(t.kernel, '/tmp', { type: 'host', directory: tmp });
      const r = await run(t.kernel, { path: '/usr/bin/memtest', argv: ['memtest'], env: ENV, timeoutMs: 30000 });
      assert.equal(r.stdout + r.stderr, 'mem ok\n');
    } finally {
      await unmount(t.kernel, '/tmp');
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('a program on the storage runs', async () => {
    // Put there by the host: executable, as everything on the storage is.
    const dir = mkdtempSync(join(tmpdir(), 'h5box-exec-'));
    try {
      writeFileSync(join(dir, 'hello.wasm'), readFileSync(join(PROGRAMS_DIR, 'hello.wasm')));
      await mount(t.kernel, '/mnt/exec', { type: 'host', directory: dir });
      const r = await sh('/mnt/exec/hello.wasm');
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /hello/i);
      await unmount(t.kernel, '/mnt/exec');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const gib = Number(process.env.H5BOX_BIGFILE_GIB || 0);
  it(`a file of ${gib || 'n'} GiB: written, checked and read back in bounded memory`, { skip: NO_BUSYBOX || (!gib && 'set H5BOX_BIGFILE_GIB') }, async () => {
    installFile(t.kernel, join(PROGRAMS_DIR, 'bigio.wasm'), '/usr/bin/bigio');
    const peak = { rss: 0, heap: 0, buffers: 0 };
    const base = process.memoryUsage();
    const timer = setInterval(() => {
      const m = process.memoryUsage();
      peak.rss = Math.max(peak.rss, m.rss - base.rss);
      peak.heap = Math.max(peak.heap, m.heapUsed - base.heapUsed);
      peak.buffers = Math.max(peak.buffers, m.arrayBuffers - base.arrayBuffers);
    }, 200);
    const MiB = (n: number): string => `${(n / 2 ** 20).toFixed(0)} MiB`;
    try {
      const w = await sh(`bigio write $W/big.bin ${gib * 1024} && bigio read $W/big.bin && bigio random $W/big.bin 20000`, {}, 1800000);
      assert.equal(w.code, 0, w.stderr);
      const inBox = await sh('sha256sum $W/big.bin | cut -d" " -f1', {}, 1800000);
      const host = await sha256File(join(work, 'big.bin'));
      assert.equal(inBox.stdout.trim(), host);
      assert.equal(statSync(join(work, 'big.bin')).size, gib * GiB);
      // The same file as a Blob (a page's File would be). Node 22's fs.openAsBlob() keeps sizes modulo
      // 2^32 (measured with 22.23: a file of 4 GiB gives a Blob of 0 bytes, 5 GiB one of 1 GiB), so
      // Blobs that big are checked in the browsers only.
      const blob = await openAsBlob(join(work, 'big.bin'));
      let b = { stdout: '(no Blob: openAsBlob() gave one of the wrong size)\n' };
      if (blob.size === gib * GiB) {
        await mount(t.kernel, '/mnt/bigblob', { type: 'blobs', files: [{ path: 'big.bin', blob }] });
        const r = await sh('bigio read /mnt/bigblob/big.bin && sha256sum /mnt/bigblob/big.bin | cut -d" " -f1', {}, 1800000);
        assert.equal(r.code, 0, r.stderr);
        assert.equal(r.stdout.split('\n')[1], host);
        await unmount(t.kernel, '/mnt/bigblob');
        b = r;
      } else assert.ok(gib * GiB >= 2 ** 32, `openAsBlob() gave ${blob.size} bytes`);
      const f = await sh('bigio files $W/many 2000', {}, 600000);
      assert.equal(f.code, 0, f.stderr);
      console.log(`${w.stdout}${b.stdout.split('\n')[0]} (Blob)\n${f.stdout}growth while it ran: rss ${MiB(peak.rss)}, heap ${MiB(peak.heap)}, array buffers ${MiB(peak.buffers)}`);
      // The kernel reads and writes in pieces: memory does not follow the file's size.
      assert.ok(peak.heap + peak.buffers < 256 * 2 ** 20, `memory grew by ${MiB(peak.heap + peak.buffers)}`);
    } finally {
      clearInterval(timer);
      rmSync(join(work, 'big.bin'), { force: true });
    }
  });
});

describe('external storage through the API', () => {
  it('mounts, gives out files as Files, unmounts, and stays out of persistence', async () => {
    const store = new MemoryPersistStore();
    const { box, kernel } = bootH5Box({ persistStore: store });
    const dir = mkdtempSync(join(tmpdir(), 'h5box-api-'));
    try {
      await mountImage(kernel, await rootfsImage());
      await box.enablePersistence('test', ['/']);
      const info = await box.mount('/mnt/work', { type: 'host', directory: dir });
      assert.deepEqual(info, { path: '/mnt/work', fstype: 'hostfs', writable: 'always', files: 0, directories: 0, bytes: 0 });
      await box.writeFile('/mnt/work/sub/a.txt', 'written by the API');
      assert.equal(readFileSync(join(dir, 'sub/a.txt'), 'utf8'), 'written by the API');
      assert.equal(await box.readFile('/mnt/work/sub/a.txt', 'utf-8'), 'written by the API');
      assert.equal(await box.run('/bin/sh', ['-c', 'echo from the box > /mnt/work/b.txt']), 0);
      const file = await box.getFile('/mnt/work/b.txt');
      assert.equal(file.name, 'b.txt');
      assert.equal(await file.text(), 'from the box\n');
      await box.writeFile('/root/mem.txt', 'in memory');
      assert.equal(await (await box.getFile('/root/mem.txt')).text(), 'in memory');
      // Persistence keeps /root/mem.txt and nothing of the mount.
      await box.sync();
      const saved = [...store.records.keys()];
      assert.ok(saved.includes('/root/mem.txt'));
      assert.deepEqual(saved.filter((p) => p.startsWith('/mnt/work/')), []);
      await box.rename('/mnt/work/b.txt', '/mnt/work/sub/c.txt');
      await box.remove('/mnt/work/sub/a.txt');
      assert.deepEqual(readdirSync(join(dir, 'sub')), ['c.txt']);
      // In use: a process works in it.
      const p = box.run('/bin/sleep', ['5'], { cwd: '/mnt/work' });
      await new Promise((r) => setTimeout(r, 500));
      await assert.rejects(box.unmount('/mnt/work'), /EBUSY/);
      await p.kill(9);
      await p.exited;
      await box.unmount('/mnt/work');
      assert.equal(await box.exists('/mnt/work/sub'), false);
      await assert.rejects(box.mount('/mnt/x', { type: 'opfs', directory: 'x' }), /ENODEV|no opfs/);
    } finally {
      box.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
