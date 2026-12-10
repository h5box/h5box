// Integration tests for rootfs image cache limits, /proc/meminfo Cached,
// executable memfs drop after compilation, and dlopen library buffer deduplication.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { RegularFile } from '../../src/kernel/fs/file.ts';
import { DEFAULT_IMAGE_CACHE_BYTES, MemFile } from '../../src/kernel/fs/memfs.ts';
import { SCRIPT_MAGIC } from '../../src/kernel/loader.ts';
import { Mm } from '../../src/kernel/mm.ts';
import { Pipe, PipeEnd } from '../../src/kernel/pipe.ts';
import { Task } from '../../src/kernel/task.ts';
import { bootH5Box, createKernel, mountImage, run, type Kernel } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { buildImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';

const ENV = ['PATH=/bin:/usr/bin', 'HOME=/root'];
const KB = 1024;
const DL_DIR = join(import.meta.dirname, '../programs/bin/dl');

function noise(seed: number, len: number): Uint8Array {
  const out = new Uint8Array(len);
  let x = seed | 1;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

const f1 = noise(101, 32 * KB);
const f2 = noise(102, 32 * KB);
const f3 = noise(103, 32 * KB);
const f4 = noise(104, 32 * KB);
const dltestBytes = new Uint8Array(readFileSync(join(DL_DIR, 'dltest.wasm')));
const libbasicBytes = new Uint8Array(readFileSync(join(DL_DIR, 'libbasic.so')));
const libver1Bytes = new Uint8Array(readFileSync(join(DL_DIR, 'libver1.so')));
const libver2Bytes = new Uint8Array(readFileSync(join(DL_DIR, 'libver2.so')));

const { image } = buildImage({
  entries: [
    ...(await rootfsEntries()),
    { path: '/data/f1.bin', data: f1, mode: 0o644 },
    { path: '/data/f2.bin', data: f2, mode: 0o644 },
    { path: '/data/f3.bin', data: f3, mode: 0o644 },
    { path: '/data/f4.bin', data: f4, mode: 0o644 },
    { path: '/opt/dl/dltest', data: dltestBytes, mode: 0o755 },
    { path: '/opt/dl/libbasic.so', data: libbasicBytes, mode: 0o644 },
    { path: '/opt/dl/libver.so', data: libver1Bytes, mode: 0o644 },
  ],
  mtime: 1_700_000_000_000,
});

const fileOf = (k: Kernel, p: string): MemFile =>
  k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, false, null) as MemFile;

async function readMeminfo(k: Kernel): Promise<Record<string, number>> {
  const text = new TextDecoder().decode(await k.readFile('/proc/meminfo'));
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
    if (m) out[m[1]] = Number(m[2]) * 1024;
  }
  return out;
}

describe('rootfs image cache integration', () => {
  it('validates imageCacheBytes and defaults rootfs.cacheLimit to 64 MiB', () => {
    const k = createKernel();
    try {
      assert.equal(k.rootfs.cacheLimit, DEFAULT_IMAGE_CACHE_BYTES);
    } finally {
      k.stop();
    }
    assert.throws(() => createKernel({ imageCacheBytes: -1 }), RangeError);
    assert.throws(() => createKernel({ imageCacheBytes: Number.NaN }), RangeError);
  });

  it('evicts least recently used image files past imageCacheBytes, updates /proc/meminfo Cached, and reloads byte-identical data', async () => {
    const { box, kernel } = bootH5Box({ imageCacheBytes: 72 * KB });
    try {
      await mountImage(kernel, image);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // Load f1 and f2 (64 KiB total <= 72 KiB).
      assert.deepEqual(await box.readFile('/data/f1.bin'), f1);
      assert.deepEqual(await box.readFile('/data/f2.bin'), f2);
      assert.deepEqual([fileOf(kernel, '/data/f1.bin').isLoaded, fileOf(kernel, '/data/f2.bin').isLoaded], [true, true]);
      const m1 = await readMeminfo(kernel);
      assert.equal(m1.Cached, 64 * KB);
      assert.equal(m1.MemFree, m1.MemAvailable - m1.Cached);

      // Touch f1 again so f2 becomes least recently used.
      assert.deepEqual(await box.readFile('/data/f1.bin'), f1);

      // Reading f3 pushes total to 96 KiB > 72 KiB -> f2 drops, f1 and f3 stay.
      assert.deepEqual(await box.readFile('/data/f3.bin'), f3);
      assert.deepEqual(
        [fileOf(kernel, '/data/f1.bin').isLoaded, fileOf(kernel, '/data/f2.bin').isLoaded, fileOf(kernel, '/data/f3.bin').isLoaded],
        [true, false, true],
      );
      assert.equal((await readMeminfo(kernel)).Cached, 64 * KB);

      // Reading f4 evicts f1; re-reading dropped f2 and f1 yields byte-identical contents.
      assert.deepEqual(await box.readFile('/data/f4.bin'), f4);
      assert.equal(fileOf(kernel, '/data/f1.bin').isLoaded, false);
      assert.deepEqual(await box.readFile('/data/f2.bin'), f2);
      assert.deepEqual(await box.readFile('/data/f1.bin'), f1);
      assert.ok((await readMeminfo(kernel)).Cached <= 72 * KB);
    } finally {
      await box.shutdown();
    }
  });

  it('protects modified, open, MAP_SHARED mmap-ed, and leased files from eviction', async () => {
    const { box, kernel } = bootH5Box({ imageCacheBytes: 40 * KB });
    try {
      await mountImage(kernel, image);

      // 1. Modified file (copy-up): leaves Cached immediately and is never dropped.
      await box.readFile('/data/f1.bin');
      assert.equal((await readMeminfo(kernel)).Cached, 32 * KB);
      const rMod = await run(kernel, { path: '/bin/sh', argv: ['sh', '-c', 'echo mod >> /data/f1.bin'], env: ENV });
      assert.equal(rMod.code, 0, rMod.stderr);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 2. Open file via box.openFile(): protected until closed, then trimmed.
      const handle = await box.openFile('/data/f2.bin', 'binary');
      assert.equal(fileOf(kernel, '/data/f2.bin').isLoaded, true);
      await box.readFile('/data/f3.bin');
      assert.equal(fileOf(kernel, '/data/f2.bin').isLoaded, true, 'open file not evicted');
      await handle.close();
      assert.ok((await readMeminfo(kernel)).Cached <= 40 * KB);

      // 3. MAP_SHARED mmap'd file stays protected even after the fd is closed, until munmap().
      const mapFile = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/data/f2.bin', A.O_RDONLY, 0, null);
      mapFile.ref();
      const mem = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
      const mm = new Mm(mem, 16 * A.PAGE_SIZE, 64 * A.WASM_PAGE_SIZE);
      const addr = mm.mmap(0, 32 * KB, A.PROT_READ, A.MAP_SHARED, mapFile, 0);
      mapFile.unref(); // fd closed, but shared mapping keeps a reference (opens === 1)
      await box.readFile('/data/f3.bin');
      await box.readFile('/data/f4.bin');
      assert.equal(fileOf(kernel, '/data/f2.bin').isLoaded, true, 'MAP_SHARED file stays loaded after close(fd)');
      assert.equal(fileOf(kernel, '/data/f2.bin').drop(), false);
      mm.munmap(addr, 32 * KB);
      assert.ok((await readMeminfo(kernel)).Cached <= 40 * KB);

      // 4. Real file lease held by a running process (/opt/tests/lease hold): protected until closed/exited.
      let leaseOut = '';
      const dec = new TextDecoder();
      const leaseProc = box.run('/opt/tests/lease', ['hold', '/data/f2.bin'], {
        openStdin: true,
        onStdout: (d) => (leaseOut += dec.decode(d, { stream: true })),
      });
      for (let i = 0; i < 200 && !/held \d+/.test(leaseOut); i++) await new Promise((r) => setTimeout(r, 10));
      assert.match(leaseOut, /held \d+/, 'lease holder opened /data/f2.bin');
      assert.ok(fileOf(kernel, '/data/f2.bin').leases !== null, 'active lease recorded on inode');
      await box.readFile('/data/f3.bin');
      await box.readFile('/data/f4.bin');
      assert.equal(fileOf(kernel, '/data/f2.bin').isLoaded, true, 'leased file not evicted');
      assert.equal(fileOf(kernel, '/data/f2.bin').drop(), false);
      await leaseProc.writeStdin('q\n');
      await leaseProc.closeStdin();
      assert.equal(await leaseProc, 0);
      assert.equal(fileOf(kernel, '/data/f2.bin').leases, null);
      assert.ok((await readMeminfo(kernel)).Cached <= 40 * KB);

      // 5. Modified f1 was never dropped and still holds its modification.
      assert.equal(fileOf(kernel, '/data/f1.bin').isLoaded, true);
      const f1Now = await box.readFile('/data/f1.bin');
      assert.equal(f1Now.byteLength, f1.byteLength + 4);
      assert.equal(new TextDecoder().decode(f1Now.subarray(f1.byteLength)), 'mod\n');
    } finally {
      await box.shutdown();
    }
  });

  it('supports imageCacheBytes = 0 (drops on close and getFile) and Infinity (keeps all including executables)', async () => {
    // 0: drops immediately once closed/read.
    const zero = bootH5Box({ imageCacheBytes: 0 });
    try {
      await mountImage(zero.kernel, image);
      assert.deepEqual(await zero.box.readFile('/data/f1.bin'), f1);
      assert.equal(fileOf(zero.kernel, '/data/f1.bin').isLoaded, false);
      assert.equal((await readMeminfo(zero.kernel)).Cached, 0);

      const gf = await zero.box.getFile('/data/f2.bin');
      assert.deepEqual(new Uint8Array(await gf.arrayBuffer()), f2);
      assert.equal(fileOf(zero.kernel, '/data/f2.bin').isLoaded, false);
      assert.equal((await readMeminfo(zero.kernel)).Cached, 0);

      // Shell cat with leases enabled still drops once the process closes the files.
      const r = await run(zero.kernel, { path: '/bin/sh', argv: ['sh', '-c', 'cat /data/f1.bin /data/f2.bin > /dev/null'], env: ENV });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(fileOf(zero.kernel, '/data/f1.bin').isLoaded, false);
      assert.equal(fileOf(zero.kernel, '/data/f2.bin').isLoaded, false);
      assert.equal((await readMeminfo(zero.kernel)).Cached, 0);

      // Equal-length Vfs.truncate(path, sameSize) on an unloaded image file trims back to 0.
      const f3Node = fileOf(zero.kernel, '/data/f3.bin');
      assert.equal(f3Node.isLoaded, false);
      await zero.kernel.vfs.truncate(f3Node, zero.kernel.hostCred, f3Node.size);
      assert.equal(f3Node.isLoaded, false);
      assert.equal((await readMeminfo(zero.kernel)).Cached, 0);

      // Clone inherits imageCacheBytes: 0.
      const cloned = await zero.box.clone();
      try {
        assert.deepEqual(await cloned.readFile('/data/f3.bin'), f3);
        const cm = await cloned.readFile('/proc/meminfo', 'utf-8');
        assert.match(cm, /^Cached:\s+0 kB$/m);
      } finally {
        await cloned.shutdown();
      }
    } finally {
      await zero.box.shutdown();
    }

    // Infinity: keeps every loaded file and executable in memfs.
    const inf = bootH5Box({ imageCacheBytes: Infinity });
    try {
      await mountImage(inf.kernel, image);
      const r = await run(inf.kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
      assert.equal(r.code, 0);
      assert.equal(fileOf(inf.kernel, '/opt/tests/hello').isLoaded, true, 'Infinity keeps compiled executable in memfs');
      await inf.box.readFile('/data/f1.bin');
      await inf.box.readFile('/data/f2.bin');
      await inf.box.readFile('/data/f3.bin');
      await inf.box.readFile('/data/f4.bin');
      const expectCached = Math.floor((128 * KB + fileOf(inf.kernel, '/opt/tests/hello').size) / 1024) * 1024;
      assert.ok((await readMeminfo(inf.kernel)).Cached >= expectCached);
    } finally {
      await inf.box.shutdown();
    }
  });

  it('drops compiled executable from memfs, re-executes without reloading from image, and reloads if read as data', async () => {
    let rangeReqs = 0;
    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        rangeReqs++;
        const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        const start = Number(m[1]);
        const end = Math.min(Number(m[2]), image.length - 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${image.length}`,
          'Content-Length': String(end - start + 1),
          ETag: '"v1"',
        });
        res.end(image.subarray(start, end + 1));
      } else {
        res.writeHead(200, { 'Content-Length': String(image.length), ETag: '"v1"' });
        res.end(image);
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/rootfs.h5img`;

    const { box, kernel } = bootH5Box();
    try {
      await box.mountImage(url);
      const hello = fileOf(kernel, '/opt/tests/hello');
      assert.equal(hello.isLoaded, false);

      // 1st run compiles and immediately drops memfs copy.
      const r1 = await run(kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
      assert.equal(r1.code, 0, r1.stderr);
      assert.match(r1.stdout, /hello from h5box/);
      assert.equal(hello.isLoaded, false, 'executable dropped from memfs after compilation');
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 2nd run hits compiled module cache without reloading memfs or issuing any Range request.
      const reqsBefore = rangeReqs;
      const r2 = await run(kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
      assert.equal(r2.code, 0, r2.stderr);
      assert.match(r2.stdout, /hello from h5box/);
      assert.equal(hello.isLoaded, false, 're-exec did not reload memfs copy');
      assert.equal(rangeReqs, reqsBefore, 're-exec issued no image requests');

      // Reading the binary as a regular file reloads its bytes cleanly.
      const raw = await box.readFile('/opt/tests/hello');
      assert.equal(raw[0], 0x00);
      assert.equal(raw[1], 0x61);
      assert.equal(raw[2], 0x73);
      assert.equal(raw[3], 0x6d);
      assert.equal(hello.isLoaded, true);
      assert.equal((await readMeminfo(kernel)).Cached, Math.floor(hello.size / 1024) * 1024);
      assert.equal(kernel.rootfs.cachedBytes, hello.size);

      // Overwriting an executable in-place with same-length different bytes invalidates the
      // compiled module cache via modCount even when mtime and size match.
      const prevMtime = hello.mtime;
      const patched = raw.slice();
      const needle = new TextEncoder().encode('hello from h5box');
      const repl = new TextEncoder().encode('HELLO FROM H5BOX');
      const idx = Buffer.from(patched).indexOf(needle);
      assert.ok(idx >= 0, 'greeting string located in hello.wasm');
      patched.set(repl, idx);
      hello.setContents(patched);
      hello.mtime = prevMtime;
      const r3 = await run(kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
      assert.equal(r3.code, 0, r3.stderr);
      assert.match(r3.stdout, /HELLO FROM H5BOX/, 'recompiled modified executable ran');
      assert.equal(hello.isLoaded, true, 'modified executable stays in memfs');

      // Overwriting an existing executable via writeLazyFile (installFiles) with same length also bumps modCount.
      const patched2 = raw.slice();
      patched2.set(new TextEncoder().encode('Hello From H5Box'), idx);
      const prevMtime2 = hello.mtime;
      kernel.writeLazyFile('/opt/tests/hello', patched2.byteLength, () => patched2.slice(), 0o755);
      hello.mtime = prevMtime2;
      const r4 = await run(kernel, { path: '/opt/tests/hello', argv: ['hello'], env: ENV });
      assert.equal(r4.code, 0, r4.stderr);
      assert.match(r4.stdout, /Hello From H5Box/, 'writeLazyFile replacement invalidated compiled cache');
    } finally {
      await box.shutdown();
      server.close();
    }
  });

  it('deduplicates dlopen side module bytes with MemFile via COW and re-deduplicates after drop/reload', async () => {
    const { box, kernel } = bootH5Box();
    try {
      await mountImage(kernel, image);
      const lib = fileOf(kernel, '/opt/dl/libbasic.so');
      assert.equal(lib.isLoaded, false);

      // Run dltest loading /opt/dl/libbasic.so from the mounted image.
      const r = await run(kernel, { path: '/opt/dl/dltest', argv: ['dltest', 'basic', '/opt/dl'], env: ENV, timeoutMs: 30_000 });
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(fileOf(kernel, '/opt/dl/dltest').isLoaded, false, 'dltest executable dropped after compile');
      assert.equal(lib.isLoaded, true, 'side module cached in memfs');

      // Kernel Libraries entry must share the exact same ArrayBuffer as MemFile (zero duplicate copy).
      const byInode = (kernel.libraries as unknown as { byInode: WeakMap<object, { bytes: Uint8Array }> }).byInode;
      const entry = byInode.get(lib);
      assert.ok(entry, 'Libraries keeps libbasic.so in spare cache');
      assert.equal(entry.bytes.buffer, lib.contents().buffer, 'Libraries and MemFile share one ArrayBuffer');

      // Dropping MemFile leaves Libraries intact; reloading & re-running re-deduplicates to the reloaded buffer.
      assert.equal(lib.drop(), true);
      assert.equal(lib.isLoaded, false);
      assert.deepEqual(entry.bytes, libbasicBytes);
      const r2 = await run(kernel, { path: '/opt/dl/dltest', argv: ['dltest', 'basic', '/opt/dl'], env: ENV, timeoutMs: 30_000 });
      assert.equal(r2.code, 0, r2.stdout + r2.stderr);
      assert.equal(lib.isLoaded, true);
      assert.equal(entry.bytes.buffer, lib.contents().buffer, 're-deduplicated after reload');

      // Modifying libbasic.so triggers COW on MemFile without corrupting Libraries' held copy.
      lib.write(0, new Uint8Array([0x55, 0xaa]));
      assert.notEqual(entry.bytes.buffer, lib.contents().buffer);
      assert.deepEqual(entry.bytes, libbasicBytes, 'Libraries copy untouched by later file write');

      // While a live process holds v1 of a shared library, overwriting the file in-place with
      // same-length v2 (even with matching mtime) leaves the live holder on v1 while a new process loads v2.
      const libver = fileOf(kernel, '/opt/dl/libver.so');
      const v1Run = await run(kernel, { path: '/opt/dl/dltest', argv: ['dltest', 'version', '/opt/dl/libver.so'], env: ENV, timeoutMs: 30_000 });
      assert.equal(v1Run.code, 1, v1Run.stdout + v1Run.stderr);
      assert.match(v1Run.stdout, /version 1/);
      const liveProc = { pid: 9999, state: 'running', image: { path: '/opt/dl/dltest' } } as unknown as typeof kernel.init;
      const [v1Id] = await kernel.libraries.open(liveProc, libver);
      const prevMtime = libver.mtime;
      assert.equal(libver1Bytes.byteLength, libver2Bytes.byteLength);
      libver.write(0, libver2Bytes);
      libver.mtime = prevMtime;
      assert.equal(Buffer.compare(kernel.libraries.read(liveProc, v1Id, 0, libver1Bytes.byteLength), libver1Bytes), 0);
      const v2Run = await run(kernel, { path: '/opt/dl/dltest', argv: ['dltest', 'version', '/opt/dl/libver.so'], env: ENV, timeoutMs: 30_000 });
      assert.equal(v2Run.code, 2, v2Run.stdout + v2Run.stderr);
      assert.match(v2Run.stdout, /version 2/);
      const v2Entry = byInode.get(libver);
      assert.ok(v2Entry && v2Entry.bytes.buffer === libver.contents().buffer, 'v2 shares rewritten MemFile buffer');
      kernel.libraries.release(liveProc);
    } finally {
      await box.shutdown();
    }
  });

  it('keeps Cached within imageCacheBytes after snapshot restore', async () => {
    const { box, kernel } = bootH5Box({ imageCacheBytes: 40 * KB });
    try {
      await mountImage(kernel, image);
      await box.readFile('/data/f1.bin');
      const snap = await box.snapshot();
      await box.remove('/data/f1.bin');
      assert.equal((await readMeminfo(kernel)).Cached, 0);
      await box.readFile('/data/f2.bin');
      assert.equal((await readMeminfo(kernel)).Cached, 32 * KB);
      await box.restoreSnapshot(snap.id);
      assert.ok((await readMeminfo(kernel)).Cached <= 40 * KB);
      assert.deepEqual(await box.readFile('/data/f1.bin'), f1);
    } finally {
      await box.shutdown();
    }
  });

  it('keeps sendfile, copy_file_range, and splice files referenced across concurrent close(fd) with imageCacheBytes = 0', async () => {
    const bigData = noise(201, 300 * KB);
    const dstData = noise(202, 8 * KB);
    const { image: xferImg } = buildImage({
      entries: [
        { path: '/big.bin', data: bigData, mode: 0o644 },
        { path: '/dst.bin', data: dstData, mode: 0o644 },
      ],
      mtime: 1_700_000_000_000,
    });
    const k = createKernel({ imageCacheBytes: 0 });
    try {
      await mountImage(k, xferImg);
      const big = fileOf(k, '/big.bin');
      const dst = fileOf(k, '/dst.bin');
      const task = new Task(1, k.init);

      // 1. splice(MemFile -> full pipe) with concurrent close(inFd).
      {
        const inFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/big.bin', A.O_RDONLY, 0, null);
        const inFd = k.init.fds.alloc(inFile, false);
        const pipe = new Pipe(64 * KB);
        const rFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_RDONLY, () => {}), false);
        const wFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_WRONLY, () => {}), false);
        pipe.put(new Uint8Array(64 * KB));

        const done = k.handlers[K.splice](task, inFd, null, wFd, null, 4096, 0) as Promise<{ n: number; offIn: number; offOut: number }>;
        await new Promise((r) => setTimeout(r, 5));
        k.init.fds.close(inFd);
        assert.equal(big.isLoaded, true, 'splice holds input reference while blocked');
        pipe.take(64 * KB);
        pipe.writeWait.wake();
        const res = await done;
        assert.deepEqual(res, { n: 4096, offIn: 4096, offOut: 0 });
        assert.equal(Buffer.compare(pipe.take(4096), bigData.subarray(0, 4096)), 0);
        assert.equal(big.opens, 0);
        assert.equal(big.isLoaded, false, 'dropped once splice releases its reference');
        k.init.fds.close(rFd);
        k.init.fds.close(wFd);
      }

      // 2. splice(empty pipe -> MemFile) with concurrent close(outFd).
      {
        const outFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/dst.bin', A.O_RDWR, 0, null);
        const outFd = k.init.fds.alloc(outFile, false);
        const pipe = new Pipe(64 * KB);
        const rFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_RDONLY, () => {}), false);
        const wFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_WRONLY, () => {}), false);

        const done = k.handlers[K.splice](task, rFd, null, outFd, null, 16, 0) as Promise<{ n: number; offIn: number; offOut: number }>;
        await new Promise((r) => setTimeout(r, 5));
        k.init.fds.close(outFd);
        assert.equal(dst.isLoaded, true, 'splice holds output reference while blocked');
        pipe.put(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
        pipe.readWait.wake();
        const res = await done;
        assert.deepEqual(res, { n: 4, offIn: 0, offOut: 4 });
        assert.equal(dst.opens, 0);
        assert.equal(Buffer.compare(dst.read(0, 4), new Uint8Array([0xde, 0xad, 0xbe, 0xef])), 0);
        k.init.fds.close(rFd);
        k.init.fds.close(wFd);
      }

      // 3. sendfile(pipe, inFd, null, 300 KiB) with concurrent close(inFd) across chunks.
      {
        const inFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/big.bin', A.O_RDONLY, 0, null);
        const inFd = k.init.fds.alloc(inFile, false);
        const pipe = new Pipe(64 * KB);
        const rFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_RDONLY, () => {}), false);
        const wFd = k.init.fds.alloc(new PipeEnd(pipe, A.O_WRONLY, () => {}), false);

        const done = k.handlers[K.sendfile](task, wFd, inFd, null, 300 * KB) as Promise<{ n: number; offset: number }>;
        await new Promise((r) => setTimeout(r, 5));
        k.init.fds.close(inFd);
        assert.equal(big.isLoaded, true, 'sendfile holds input reference while blocked');
        const received = new Uint8Array(300 * KB);
        let got = 0;
        while (got < 300 * KB) {
          const chunk = pipe.take(64 * KB);
          if (chunk.byteLength > 0) {
            received.set(chunk, got);
            got += chunk.byteLength;
            pipe.writeWait.wake();
          }
          await new Promise((r) => setTimeout(r, 2));
        }
        const res = await done;
        assert.deepEqual(res, { n: 300 * KB, offset: 300 * KB });
        assert.equal(Buffer.compare(received, bigData), 0);
        assert.equal(big.opens, 0);
        assert.equal(big.isLoaded, false);
        k.init.fds.close(rFd);
        k.init.fds.close(wFd);
      }

      // 4. copy_file_range(inFd, outFd) with async output write and concurrent close(inFd).
      {
        const inFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/big.bin', A.O_RDONLY, 0, null);
        const inFd = k.init.fds.alloc(inFile, false);
        k.writeFile('/cfr-out.bin', new Uint8Array(0));
        const outFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/cfr-out.bin', A.O_RDWR, 0, null);
        const gate = Promise.withResolvers<void>();
        const origPwrite = outFile.pwriteAsync.bind(outFile);
        let writes = 0;
        (outFile as RegularFile).pwriteAsync = async (buf, pos) => {
          if (++writes === 1) await gate.promise;
          return origPwrite(buf, pos);
        };
        const outFd = k.init.fds.alloc(outFile, false);

        const done = k.handlers[K.copy_file_range](task, inFd, null, outFd, null, 300 * KB, 0) as Promise<{
          n: number;
          offIn: number;
          offOut: number;
        }>;
        await new Promise((r) => setTimeout(r, 5));
        k.init.fds.close(inFd);
        assert.equal(big.isLoaded, true, 'copy_file_range holds input reference while blocked');
        gate.resolve();
        const res = await done;
        assert.deepEqual(res, { n: 300 * KB, offIn: 300 * KB, offOut: 300 * KB });
        assert.equal(Buffer.compare(await k.readFile('/cfr-out.bin'), bigData), 0);
        assert.equal(big.opens, 0);
        assert.equal(big.isLoaded, false);
        k.init.fds.close(outFd);
      }
    } finally {
      k.stop();
    }
  });

  it('protects dup/dup3 and fork-inherited fds until all close, and allows MAP_PRIVATE drop after close(fd)', async () => {
    const { box, kernel } = bootH5Box({ imageCacheBytes: 0 });
    try {
      await mountImage(kernel, image);
      const f2Node = fileOf(kernel, '/data/f2.bin');
      const task = new Task(1, kernel.init);

      // 1. dup / dup3 keep opens > 0 until every duplicate closes.
      const openFile = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/data/f2.bin', A.O_RDONLY, 0, null);
      const fd1 = kernel.init.fds.alloc(openFile, false);
      const fd2 = kernel.handlers[K.dup](task, fd1) as number;
      const fd3 = kernel.handlers[K.dup3](task, fd1, 20, 0) as number;
      assert.equal(fd3, 20);
      kernel.init.fds.close(fd1);
      assert.equal(f2Node.isLoaded, true, 'dup/dup3 still hold file');
      assert.equal(f2Node.drop(), false);
      kernel.init.fds.close(fd2);
      assert.equal(f2Node.isLoaded, true, 'dup3 still holds file');
      assert.equal(f2Node.drop(), false);
      kernel.init.fds.close(fd3);
      assert.equal(f2Node.opens, 0);
      assert.equal(f2Node.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 2. fork-inherited fd (FdTable.clone) and MAP_SHARED (Mm.clone) stay loaded after parent
      // closes/unmaps its own references, and drop once the child releases them.
      const forkFile = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/data/f2.bin', A.O_RDONLY, 0, null);
      const parentFd = kernel.init.fds.alloc(forkFile, false);
      const childFds = kernel.init.fds.clone();
      kernel.init.fds.close(parentFd);
      assert.equal(f2Node.opens, 1, 'forked child fd table keeps /data/f2.bin open');
      assert.equal(f2Node.isLoaded, true);
      assert.equal(f2Node.drop(), false);
      childFds.closeAll();
      assert.equal(f2Node.opens, 0);
      assert.equal(f2Node.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      const sharedFile = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/data/f2.bin', A.O_RDONLY, 0, null);
      sharedFile.ref();
      const parentMem = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
      const parentMm = new Mm(parentMem, 16 * A.PAGE_SIZE, 64 * A.WASM_PAGE_SIZE);
      const sharedAddr = parentMm.mmap(0, 32 * KB, A.PROT_READ, A.MAP_SHARED, sharedFile, 0);
      sharedFile.unref();
      const childMem = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
      const childMm = parentMm.clone(childMem, 64 * A.WASM_PAGE_SIZE);
      parentMm.munmap(sharedAddr, 32 * KB);
      assert.equal(f2Node.opens, 1, 'forked child MAP_SHARED keeps /data/f2.bin pinned');
      assert.equal(f2Node.isLoaded, true);
      assert.equal(f2Node.drop(), false);
      childMm.release();
      assert.equal(f2Node.opens, 0);
      assert.equal(f2Node.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 3. MAP_PRIVATE copies bytes into process memory: closing fd drops MemFile while mapping remains readable
      // and reopening reloads byte-identical contents from the image.
      const mapFile = await kernel.vfs.open(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/data/f2.bin', A.O_RDONLY, 0, null);
      mapFile.ref();
      const mem = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
      const mm = new Mm(mem, 16 * A.PAGE_SIZE, 64 * A.WASM_PAGE_SIZE);
      const addr = mm.mmap(0, 32 * KB, A.PROT_READ, A.MAP_PRIVATE, mapFile, 0);
      mapFile.unref();
      assert.equal(f2Node.opens, 0);
      assert.equal(f2Node.isLoaded, false, 'MAP_PRIVATE does not pin MemFile after close(fd)');
      assert.equal((await readMeminfo(kernel)).Cached, 0);
      assert.equal(Buffer.compare(new Uint8Array(mem.buffer, addr, 32 * KB), f2), 0, 'private mapping bytes remain intact');
      assert.equal(Buffer.compare(await box.readFile('/data/f2.bin'), f2), 0, 'reopen reloads from image');
      assert.equal(f2Node.isLoaded, false);
    } finally {
      await box.shutdown();
    }
  });

  it('handles corrupt wasm, shebang scripts, non-wasm files, and disabled jsexe cleanly without leaking cache or unhandled rejections', async () => {
    // Structurally valid wasm with memory and _start export whose body leaves an unexpected i32 on the stack,
    // so prepareModule() succeeds and WebAssembly.compile() rejects asynchronously.
    const badCompileWasm = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
      0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // type 0: () -> ()
      0x03, 0x02, 0x01, 0x00, // func 0: type 0
      0x05, 0x04, 0x01, 0x01, 0x01, 0x02, // memory: min 1, max 2
      0x07, 0x0a, 0x01, 0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, // export "_start" func 0
      0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x00, 0x0b, // code: 0 locals, i32.const 0, end (type error)
    ]);
    const badPrepareWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x80, 0x80]);
    const { image: loaderImg } = buildImage({
      entries: [
        ...(await rootfsEntries()),
        { path: '/opt/bad-prep', data: badPrepareWasm, mode: 0o755 },
        { path: '/opt/bad-comp', data: badCompileWasm, mode: 0o755 },
        { path: '/opt/hello.sh', data: new TextEncoder().encode('#!/bin/sh\necho shebang-ok\n'), mode: 0o755 },
        { path: '/opt/plain', data: new TextEncoder().encode('not-a-wasm-executable\n'), mode: 0o755 },
        { path: '/opt/script.js', data: new TextEncoder().encode(`${SCRIPT_MAGIC}return 0;\n`), mode: 0o755 },
      ],
      mtime: 1_700_000_000_000,
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    const { box, kernel } = bootH5Box({ imageCacheBytes: 0 });
    try {
      await mountImage(kernel, loaderImg);
      const loaderCache = (kernel.loader as unknown as { cache: WeakMap<object, unknown> }).cache;

      // 1. Corrupt wasm failing in prepareModule(): ENOEXEC, cache cleared, MemFile dropped.
      const badPrep = fileOf(kernel, '/opt/bad-prep');
      await assert.rejects(
        kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/opt/bad-prep', ['bad-prep'], null),
        (err: unknown) => err instanceof KError && err.errno === E.NOEXEC,
      );
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(loaderCache.has(badPrep), false);
      assert.equal(badPrep.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 2. Corrupt wasm failing asynchronously in WebAssembly.compile(): ENOEXEC, cache cleared, MemFile dropped.
      const badComp = fileOf(kernel, '/opt/bad-comp');
      await assert.rejects(
        kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/opt/bad-comp', ['bad-comp'], null),
        (err: unknown) => err instanceof KError && err.errno === E.NOEXEC,
      );
      await new Promise((r) => setTimeout(r, 0));
      assert.equal(loaderCache.has(badComp), false);
      assert.equal(badComp.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 3. Shebang script executes via interpreter and is trimmed out of memfs.
      const shFile = fileOf(kernel, '/opt/hello.sh');
      const rSh = await run(kernel, { path: '/opt/hello.sh', argv: ['hello.sh'], env: ENV });
      assert.equal(rSh.code, 0, rSh.stderr);
      assert.equal(rSh.stdout, 'shebang-ok\n');
      assert.equal(shFile.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 4. Plain non-wasm file fails with ENOEXEC and is trimmed out of memfs.
      const plain = fileOf(kernel, '/opt/plain');
      await assert.rejects(
        kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/opt/plain', ['plain'], null),
        (err: unknown) => err instanceof KError && err.errno === E.NOEXEC,
      );
      assert.equal(plain.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      // 5. JS executable with jsExecutables disabled fails with EACCES and is trimmed out of memfs.
      const jsexe = fileOf(kernel, '/opt/script.js');
      await assert.rejects(
        kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/opt/script.js', ['script.js'], null),
        (err: unknown) => err instanceof KError && err.errno === E.ACCES,
      );
      assert.equal(jsexe.isLoaded, false);
      assert.equal((await readMeminfo(kernel)).Cached, 0);

      assert.equal(unhandled.length, 0, 'no unhandled promise rejections from failed compiles');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await box.shutdown();
    }
  });
});
