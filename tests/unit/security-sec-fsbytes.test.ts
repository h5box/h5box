// Regression tests for kernel security review K9 (fsBytes/fsFiles on unlinked-open files,
// MNT_DETACH lazy unmount, and rollback link counts across /tmp and /run) and K16 (hard
// limits on image, layer, and volume metadata, chunkSize, entry count, and streaming inflate).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { BytesSource, HEADER_SIZE, decodeHeader, encodeHeader, encodeImage, openImage } from '../../src/kernel/fs/image.ts';
import { createMemfd } from '../../src/kernel/fs/memfd.ts';
import { MemFs, type FsHost, type FsQuota, type MemFile } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { openVolume } from '../../src/kernel/fs/volume.ts';
import { Snapshots } from '../../src/kernel/snapshot.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { createKernel, mountImage, type Kernel } from '../../src/node/index.ts';
import type { VolumeStore } from '../../src/shared/volume-store.ts';
import { buildImage } from '../../tools/mkimage.mjs';

const quiet = { log: () => {}, workerPool: 0 };
const kernels: Kernel[] = [];
const makeKernel = (opts: Parameters<typeof createKernel>[0] = {}): Kernel => {
  const k = createKernel({ ...quiet, ...opts });
  kernels.push(k);
  return k;
};

afterEach(() => {
  for (const k of kernels.splice(0)) k.stop();
});

function memSetup(fsLimit: number, filesLimit = Infinity) {
  const quota: FsQuota & { full: number; filesFullCount: number } = {
    fsLimit,
    fsUsed: 0,
    full: 0,
    fsFull() {
      this.full++;
    },
    filesLimit,
    filesUsed: 0,
    filesFullCount: 0,
    filesFull() {
      this.filesFullCount++;
    },
  };
  const host: FsHost = {
    openDevice: () => {
      throw new Error('no devices');
    },
    openFifo: () => {
      throw new Error('no fifos');
    },
    quota,
  };
  const fs = new MemFs(host);
  const vfs = new Vfs(fs);
  const ctx = vfs.rootContext();
  const cred = rootCred();
  const open = async (path: string, flags = A.O_RDWR | A.O_CREAT) => {
    const f = await vfs.open(ctx, cred, vfs.root, path, flags, 0o644, null);
    f.ref();
    return f;
  };
  return { quota, host, fs, vfs, ctx, cred, open };
}

describe('K9: unlinked-while-open files and lazy unmount stay charged until last close', () => {
  it('enforces fsBytes and fsFiles on unlinked-while-open files across write, truncate, and close', async () => {
    const { quota, vfs, ctx, cred, open } = memSetup(8192, 10);
    assert.equal(quota.filesUsed, 1);

    const f1 = await open('/u');
    const f2 = await open('/u', A.O_RDWR);
    assert.equal(quota.filesUsed, 2);
    vfs.unlink(ctx, cred, vfs.root, '/u', null);

    // Unlinked while open: node and writes still count against limits.
    assert.equal(quota.filesUsed, 2);
    assert.equal(await f1.write(null, new Uint8Array(6000)), 6000);
    assert.equal(quota.fsUsed, 6000);
    assert.equal(await f1.write(null, new Uint8Array(4000)), 2192, 'short write at fsLimit');
    assert.throws(() => f1.write(null, new Uint8Array(1)), { errno: E.NOSPC } as never);
    assert.equal(quota.full, 1);
    assert.equal(quota.fsUsed, 8192);

    // ftruncate on an unlinked-open file enforces the limit on grow and refunds on shrink.
    assert.throws(() => f1.truncate(9000), { errno: E.NOSPC } as never);
    f1.truncate(3000);
    assert.equal(quota.fsUsed, 3000);

    // Closing one open file description keeps it charged while another stays open.
    f1.unref();
    assert.equal(quota.fsUsed, 3000);
    assert.equal(quota.filesUsed, 2);

    // Closing the last reference refunds both bytes and node.
    f2.unref();
    assert.equal(quota.fsUsed, 0);
    assert.equal(quota.filesUsed, 1);
  });

  it('keeps unlinked files and memfds charged while held open via O_PATH', async () => {
    const { quota, host, vfs, ctx, cred, open } = memSetup(16384, 10);
    const w = await open('/p');
    await w.write(null, new Uint8Array(5000));
    w.unref();

    const pfd = await open('/p', A.O_PATH);
    vfs.unlink(ctx, cred, vfs.root, '/p', null);
    assert.equal(quota.fsUsed, 5000, 'O_PATH pins the unlinked file');
    assert.equal(quota.filesUsed, 2);
    pfd.unref();
    assert.equal(quota.fsUsed, 0);
    assert.equal(quota.filesUsed, 1);

    // memfd held open by an O_PATH clone stays charged until both close.
    const m = createMemfd(host, 'm', 0, cred);
    m.ref();
    await m.write(null, new Uint8Array(2048));
    assert.equal(quota.fsUsed, 2048);
    assert.equal(quota.filesUsed, 2);
    m.inode!.holdOpen();
    m.unref();
    assert.equal(quota.fsUsed, 2048, 'extra O_PATH reference keeps memfd alive');
    assert.equal(quota.filesUsed, 2);
    m.inode!.releaseOpen();
    assert.equal(quota.fsUsed, 0);
    assert.equal(quota.filesUsed, 1);
  });

  it('charges copy-up on writing to an unlinked-while-open image file', async () => {
    const { quota, fs, vfs, ctx, cred, open } = memSetup(4096, 10);
    const inode = fs.root.create('img', 0o644, cred) as MemFile;
    inode.setLazy(5000, () => new Uint8Array(5000).fill(3));
    const f = await open('/img', A.O_RDWR);
    vfs.unlink(ctx, cred, vfs.root, '/img', null);
    assert.equal(quota.fsUsed, 0);
    // Writing even 1 byte requires copying up the full 5000-byte file, which exceeds 4096.
    assert.throws(() => f.pwrite(new Uint8Array([1]), 0), { errno: E.NOSPC } as never);
    f.unref();
    assert.equal(quota.fsUsed, 0);
  });

  it('keeps open files on a lazy-unmounted (MNT_DETACH) tmpfs charged until closed, without going negative', async () => {
    const { quota, host, vfs, ctx, cred, open } = memSetup(10000, 20);
    vfs.mkdir(ctx, cred, vfs.root, '/mnt', 0o755, null);
    const tmp = new MemFs(host, 'tmpfs');
    const mount = vfs.mount('/mnt', tmp);
    const baseFiles = quota.filesUsed;

    const openFile = await open('/mnt/open');
    await openFile.write(null, new Uint8Array(4000));
    const closedFile = await open('/mnt/closed');
    await closedFile.write(null, new Uint8Array(3000));
    closedFile.unref();
    const alreadyUnlinked = await open('/mnt/gone');
    await alreadyUnlinked.write(null, new Uint8Array(1000));
    vfs.unlink(ctx, cred, vfs.root, '/mnt/gone', null);
    assert.equal(quota.fsUsed, 8000);

    // Lazy unmount (removeMount without checking busy): closed files drop, open ones stay charged.
    vfs.removeMount(mount);
    assert.equal(quota.fsUsed, 5000, '4000 (open) + 1000 (already unlinked open) stay charged');
    // Writing more to the open file on the detached mount still enforces the box quota.
    assert.equal(await openFile.write(null, new Uint8Array(6000)), 5000);
    assert.throws(() => openFile.write(null, new Uint8Array(1)), { errno: E.NOSPC } as never);
    assert.equal(quota.fsUsed, 10000);

    // Closing both files refunds everything cleanly (never negative).
    openFile.unref();
    alreadyUnlinked.unref();
    assert.equal(quota.fsUsed, 0);
    assert.equal(quota.filesUsed, baseFiles - 1, 'tmpfs root node also released');
  });
});

describe('K9: snapshot rollback link counts and orphan accounting across /tmp and /run', () => {
  const base = buildImage({
    mtime: 1_700_000_000_000,
    entries: [{ path: '/etc/base', data: 'base\n' }],
  }).image;

  it('keeps nlink accurate and fsBytes enforced across rollback for links in /tmp and /run (variants A, B, C)', async () => {
    const k = makeKernel({ limits: { fsBytes: 1 << 20 } });
    await mountImage(k, base);
    const snaps = new Snapshots(k);
    const ctx = k.hostCtx;
    const cred = k.hostCred;
    const root = k.vfs.root;
    const ino = (p: string) => k.vfs.resolveInode(ctx, root, p, false, null) as MemFile;
    const startBytes = k.limits.fsUsed;
    const startFiles = k.limits.filesUsed;

    // Variant A: created after checkpoint, linked into /tmp, rolled back -> nlink 1 (not 0), still charged.
    const s1 = snaps.take();
    k.writeFile('/root/c', new Uint8Array(4000));
    k.vfs.link(ctx, cred, root, '/root/c', root, '/tmp/d', false, null);
    assert.equal(ino('/tmp/d').nlink, 2);
    snaps.restore(s1.id, { processes: 'keep' });
    assert.throws(() => ino('/root/c'), /ENOENT/);
    assert.equal(ino('/tmp/d').nlink, 1);
    assert.equal(k.limits.fsUsed - startBytes, 4000);
    const shortA = ino('/tmp/d').write(4000, new Uint8Array(2 << 20));
    assert.ok(shortA < (1 << 20), `short write to limit: ${shortA}`);
    assert.equal(k.limits.fsUsed, 1 << 20);
    assert.throws(() => ino('/tmp/d').write(4000 + shortA, new Uint8Array(1)), { errno: E.NOSPC } as never);
    k.vfs.unlink(ctx, cred, root, '/tmp/d', null);
    assert.equal(k.limits.fsUsed, startBytes);
    assert.equal(k.limits.filesUsed, startFiles);

    // Variant B: in checkpoint, linked into /tmp and /run after checkpoint, rolled back -> nlink 3, unlinking /tmp & /run leaves nlink 1.
    k.writeFile('/root/a', new Uint8Array(3000));
    const s2 = snaps.take();
    k.vfs.link(ctx, cred, root, '/root/a', root, '/tmp/b', false, null);
    k.vfs.link(ctx, cred, root, '/root/a', root, '/run/r', false, null);
    assert.equal(ino('/root/a').nlink, 3);
    snaps.restore(s2.id, { processes: 'keep' });
    assert.equal(ino('/root/a').nlink, 3);
    k.vfs.unlink(ctx, cred, root, '/tmp/b', null);
    k.vfs.unlink(ctx, cred, root, '/run/r', null);
    assert.equal(ino('/root/a').nlink, 1);
    assert.equal(k.limits.fsUsed - startBytes, 3000);
    const shortB = ino('/root/a').write(3000, new Uint8Array(2 << 20));
    assert.ok(shortB < (1 << 20), `short write to limit: ${shortB}`);
    assert.equal(k.limits.fsUsed, 1 << 20);
    assert.throws(() => ino('/root/a').write(3000 + shortB, new Uint8Array(1)), { errno: E.NOSPC } as never);
    ino('/root/a').truncate(3000);

    // Variant C: already had a link in /tmp BEFORE checkpoint, /tmp link removed, rolled back -> nlink 1 (not 2), unlink frees cleanly.
    k.vfs.link(ctx, cred, root, '/root/a', root, '/tmp/pre', false, null);
    assert.equal(ino('/root/a').nlink, 2);
    const s3 = snaps.take();
    k.vfs.unlink(ctx, cred, root, '/tmp/pre', null);
    assert.equal(ino('/root/a').nlink, 1);
    snaps.restore(s3.id, { processes: 'keep' });
    assert.equal(ino('/root/a').nlink, 1);
    snaps.drop(s1.id);
    snaps.drop(s2.id);
    snaps.drop(s3.id);
    k.vfs.unlink(ctx, cred, root, '/root/a', null);
    assert.equal(k.limits.fsUsed, startBytes);
    assert.equal(k.limits.filesUsed, startFiles);
  });

  it('tracks unlinked-open files accurately across snapshot drop and restore (no double count or retained leak)', async () => {
    const k = makeKernel({ limits: { fsBytes: 1 << 20 } });
    await mountImage(k, base);
    const snaps = new Snapshots(k);
    const ctx = k.hostCtx;
    const cred = k.hostCred;
    const root = k.vfs.root;
    const startBytes = k.limits.fsUsed;
    const startFiles = k.limits.filesUsed;

    // File in snapshot, opened, unlinked while open, then snapshot dropped: unshare() must run so close doesn't leak retained.
    k.writeFile('/root/f', new Uint8Array(50_000));
    const s1 = snaps.take();
    const f = await k.vfs.open(ctx, cred, root, '/root/f', A.O_RDWR, 0, null);
    f.ref();
    k.vfs.unlink(ctx, cred, root, '/root/f', null);
    assert.equal(k.limits.fsUsed - startBytes, 50_000);
    assert.equal(snaps.retainedBytes(), 0, 'still live as an open unlinked file, not retained-only');
    // Dropping another snapshot (triggering settle) while s1 still exists must NOT double-count f's buffer.
    const s2 = snaps.take();
    snaps.drop(s2.id);
    assert.equal(k.limits.fsUsed - startBytes, 50_000);
    assert.equal(snaps.retainedBytes(), 0);

    // Restoring s1 while f is open-unlinked puts f back into /root/f and out of orphans.
    snaps.restore(s1.id, { processes: 'keep' });
    assert.equal(k.rootfs.orphans.size, 0);
    assert.equal(k.limits.fsUsed - startBytes, 50_000);
    assert.equal(snaps.retainedBytes(), 0);

    // Unlink again while open, drop s1, write to f, then close -> everything returns to exact baseline.
    k.vfs.unlink(ctx, cred, root, '/root/f', null);
    snaps.drop(s1.id);
    assert.equal(snaps.retainedBytes(), 0);
    await f.write(null, new Uint8Array(100));
    assert.equal(snaps.retainedBytes(), 0, 'unshared when s1 was dropped');
    f.unref();
    assert.equal(k.limits.fsUsed, startBytes);
    assert.equal(k.limits.filesUsed, startFiles);
    assert.equal(snaps.retainedBytes(), 0);
  });

  it('keeps files created after checkpoint charged if still open across restore(processes: keep)', async () => {
    const k = makeKernel({ limits: { fsBytes: 1 << 20 } });
    await mountImage(k, base);
    const snaps = new Snapshots(k);
    const ctx = k.hostCtx;
    const cred = k.hostCred;
    const root = k.vfs.root;
    const startBytes = k.limits.fsUsed;
    const startFiles = k.limits.filesUsed;

    const s1 = snaps.take();
    const f = await k.vfs.open(ctx, cred, root, '/root/ephemeral', A.O_RDWR | A.O_CREAT, 0o644, null);
    f.ref();
    await f.write(null, new Uint8Array(20_000));
    snaps.restore(s1.id, { processes: 'keep' });
    assert.equal(k.limits.fsUsed - startBytes, 20_000, 'still open after restore unlinked it');
    assert.equal(k.limits.filesUsed - startFiles, 1);
    f.unref();
    assert.equal(k.limits.fsUsed, startBytes);
    assert.equal(k.limits.filesUsed, startFiles);
    snaps.drop(s1.id);
  });
});

const MAX_CHUNK_SIZE = 4 << 20;
const MAX_INDEX_BYTES = 64 << 20;
const MAX_INDEX_ENTRIES = 500_000;

function shaHex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

function craftImage(indexText: string, data: Uint8Array, padSpaces = 0, version = 3): { bytes: Uint8Array; sha256: string } {
  let raw = Buffer.from(indexText, 'utf8');
  if (padSpaces > 0) raw = Buffer.concat([raw, Buffer.alloc(padSpaces, 0x20)]);
  const stored = deflateRawSync(raw, { level: 9 });
  const indexCheck = version === 3 ? createHash('sha256').update(stored).digest().readUInt32LE(0) : 0;
  const header = encodeHeader(
    {
      indexCheck,
      indexOffset: HEADER_SIZE,
      indexLength: stored.length,
      dataOffset: HEADER_SIZE + stored.length,
      dataLength: data.length,
    },
    version,
  );
  const head = new Uint8Array(HEADER_SIZE + stored.length);
  head.set(header, 0);
  head.set(stored, HEADER_SIZE);
  const bytes = new Uint8Array(head.length + data.length);
  bytes.set(head, 0);
  bytes.set(data, head.length);
  return { bytes, sha256: shaHex(head) };
}

class MemoryVolumeStore implements VolumeStore {
  readonly blobs = new Map<string, Blob>();
  async list(): Promise<string[]> {
    return [...this.blobs.keys()];
  }
  async get(name: string): Promise<Blob | null> {
    return this.blobs.get(name) ?? null;
  }
  async put(name: string, data: Blob): Promise<void> {
    this.blobs.set(name, data);
  }
  async delete(names: string[]): Promise<void> {
    for (const n of names) this.blobs.delete(n);
  }
}

describe('K16: hard limits on image, layer, and volume sizes and streaming decompression', () => {
  it('rejects oversized index headers before reading the index', () => {
    const tooLong = encodeHeader({
      indexCheck: 0,
      indexOffset: HEADER_SIZE,
      indexLength: MAX_INDEX_BYTES + 1,
      dataOffset: HEADER_SIZE + MAX_INDEX_BYTES + 1,
      dataLength: 0,
    });
    assert.throws(() => decodeHeader(tooLong), (err: { errno?: number; message?: string }) => {
      assert.equal(err.errno, E.INVAL);
      assert.match(err.message ?? '', /index too large/);
      return true;
    });

    const shifted = encodeHeader({
      indexCheck: 0,
      indexOffset: HEADER_SIZE + MAX_INDEX_BYTES,
      indexLength: 16,
      dataOffset: HEADER_SIZE + MAX_INDEX_BYTES + 16,
      dataLength: 0,
    });
    assert.throws(() => decodeHeader(shifted), (err: { errno?: number; message?: string }) => {
      assert.equal(err.errno, E.INVAL);
      assert.match(err.message ?? '', /index too large/);
      return true;
    });
  });

  it('rejects an index whose decompressed JSON exceeds MAX_INDEX_BYTES (64 MiB)', async () => {
    const index = {
      id: '0123456789abcdef0123456789abcdef',
      chunkSize: 262144,
      size: 0,
      chunks: [],
      root: { n: '', m: A.S_IFDIR | 0o755, t: 0 },
    };
    const json = JSON.stringify(index);
    const pad = MAX_INDEX_BYTES - Buffer.byteLength(json) + 1;
    const { bytes, sha256 } = craftImage(json, new Uint8Array(0), pad);
    assert.ok(bytes.length < 256 * 1024, `crafted bomb stays small: ${bytes.length} B`);
    await assert.rejects(
      () => openImage(new BytesSource(bytes), { sha256 }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.INVAL);
        assert.match(err.message ?? '', /index too large/);
        return true;
      },
    );
  });

  it('enforces MAX_CHUNK_SIZE (4 MiB) in openImage, encodeImage, and buildImage', async () => {
    const root = { n: '', m: A.S_IFDIR | 0o755, t: 0 };

    // Boundary: chunkSize === MAX_CHUNK_SIZE is accepted (even via SharedArrayBuffer-backed bytes).
    const okData = new Uint8Array(16).fill(0x41);
    const okStored = new Uint8Array(deflateRawSync(okData));
    const okChunk = okStored.length < okData.length ? okStored : okData;
    const okIndex = {
      id: '11111111111111111111111111111111',
      chunkSize: MAX_CHUNK_SIZE,
      size: okData.length,
      chunks: [[okChunk.length, shaHex(okChunk)]],
      root: { ...root, c: [{ n: 'f', m: A.S_IFREG | 0o644, t: 0, s: okData.length, o: 0 }] },
    };
    const okCraft = craftImage(JSON.stringify(okIndex), okChunk);
    const sab = new Uint8Array(new SharedArrayBuffer(okCraft.bytes.length));
    sab.set(okCraft.bytes);
    const opened = await openImage(new BytesSource(sab), { sha256: okCraft.sha256 });
    assert.deepEqual(await opened.reader.read(0, okData.length), okData);

    // Over limit: MAX_CHUNK_SIZE + 1 is rejected at openImage even when pinned by SHA-256.
    const badIndex = {
      id: '22222222222222222222222222222222',
      chunkSize: MAX_CHUNK_SIZE + 1,
      size: 0,
      chunks: [],
      root,
    };
    const badCraft = craftImage(JSON.stringify(badIndex), new Uint8Array(0));
    await assert.rejects(
      () => openImage(new BytesSource(badCraft.bytes), { sha256: badCraft.sha256 }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.INVAL);
        assert.match(err.message ?? '', /bad chunk table/);
        return true;
      },
    );

    // Writers reject chunkSize > MAX_CHUNK_SIZE too.
    await assert.rejects(() => encodeImage(root, [], { chunkSize: MAX_CHUNK_SIZE + 1 }), { errno: E.INVAL } as never);
    assert.throws(() => buildImage({ entries: [], chunkSize: MAX_CHUNK_SIZE + 1 }), /bad chunk size/);
  });

  it('aborts chunk decompression at raw + 1 bytes and defeats multi-chunk deflate bombs', async () => {
    const raw = 65536;
    // Exact raw size succeeds; raw + 1 bytes fails with EIO (wrong size).
    const exactPayload = new Uint8Array(raw).fill(0x5a);
    const exactStored = new Uint8Array(deflateRawSync(exactPayload, { level: 9 }));
    const exactIndex = {
      id: '33333333333333333333333333333333',
      chunkSize: raw,
      size: raw,
      chunks: [[exactStored.length, shaHex(exactStored)]],
      root: { n: '', m: A.S_IFDIR | 0o755, t: 0, c: [{ n: 'ok', m: A.S_IFREG | 0o644, t: 0, s: raw, o: 0 }] },
    };
    const exactImg = craftImage(JSON.stringify(exactIndex), exactStored);
    const exactOpened = await openImage(new BytesSource(exactImg.bytes), { sha256: exactImg.sha256 });
    assert.deepEqual(await exactOpened.reader.read(0, raw), exactPayload);

    const plusOneStored = new Uint8Array(deflateRawSync(new Uint8Array(raw + 1).fill(0x5a), { level: 9 }));
    assert.ok(plusOneStored.length < raw);
    const plusOneIndex = {
      id: '44444444444444444444444444444444',
      chunkSize: raw,
      size: raw,
      chunks: [[plusOneStored.length, shaHex(plusOneStored)]],
      root: { n: '', m: A.S_IFDIR | 0o755, t: 0, c: [{ n: 'bad', m: A.S_IFREG | 0o644, t: 0, s: raw, o: 0 }] },
    };
    const plusOneImg = craftImage(JSON.stringify(plusOneIndex), plusOneStored);
    const plusOneOpened = await openImage(new BytesSource(plusOneImg.bytes), { sha256: plusOneImg.sha256 });
    await assert.rejects(
      () => plusOneOpened.reader.read(0, raw),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.IO);
        assert.match(err.message ?? '', /wrong size/);
        return true;
      },
    );

    // 3 chunks each inflating to 64 MiB of zeros while claiming raw=256 KiB fail fast without huge memory.
    const K256 = 262144;
    const bombChunk = new Uint8Array(deflateRawSync(new Uint8Array(64 << 20), { level: 9 }));
    const bombSum = shaHex(bombChunk);
    const data = new Uint8Array(bombChunk.length * 3);
    data.set(bombChunk, 0);
    data.set(bombChunk, bombChunk.length);
    data.set(bombChunk, bombChunk.length * 2);
    const bombIndex = {
      id: '55555555555555555555555555555555',
      chunkSize: K256,
      size: 3 * K256,
      chunks: [
        [bombChunk.length, bombSum],
        [bombChunk.length, bombSum],
        [bombChunk.length, bombSum],
      ],
      root: { n: '', m: A.S_IFDIR | 0o755, t: 0, c: [{ n: 'f', m: A.S_IFREG | 0o644, t: 0, s: 3 * K256, o: 0 }] },
    };
    const bombImg = craftImage(JSON.stringify(bombIndex), data);
    const bombOpened = await openImage(new BytesSource(bombImg.bytes), { sha256: bombImg.sha256 });
    const abBefore = process.memoryUsage().arrayBuffers;
    let abPeak = abBefore;
    const iv = setInterval(() => (abPeak = Math.max(abPeak, process.memoryUsage().arrayBuffers)), 1);
    try {
      await assert.rejects(() => bombOpened.reader.read(0, 3 * K256), { errno: E.IO } as never);
    } finally {
      clearInterval(iv);
    }
    const abDeltaMiB = (abPeak - abBefore) / (1 << 20);
    assert.ok(abDeltaMiB < 64, `streaming inflate kept memory bounded (arrayBuffers +${abDeltaMiB.toFixed(1)} MiB)`);
  });

  it('rejects indexes exceeding MAX_INDEX_ENTRIES in tree nodes, extents, or chunk tables', async () => {
    // 1. Too many tree entries (whiteouts in a layer).
    const whiteouts = Array.from({ length: MAX_INDEX_ENTRIES }, (_, i) => `{"n":"${i}","w":1}`).join(',');
    const treeJson =
      `{"id":"66666666666666666666666666666666","chunkSize":262144,"size":0,"chunks":[],` +
      `"lower":[],"lowerSha256":[],"root":{"n":"","m":${A.S_IFDIR | 0o755},"t":0,"c":[${whiteouts}]}}`;
    const treeCraft = craftImage(treeJson, new Uint8Array(0));
    await assert.rejects(
      () => openImage(new BytesSource(treeCraft.bytes), { sha256: treeCraft.sha256 }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.INVAL);
        assert.match(err.message ?? '', /too many entries/);
        return true;
      },
    );

    // 2. Too many file extents in `x`.
    const extents = Array(MAX_INDEX_ENTRIES).fill('[1,0]').join(',');
    const extData = new Uint8Array([1]);
    const extJson =
      `{"id":"77777777777777777777777777777777","chunkSize":262144,"size":1,"chunks":[[1,"${shaHex(extData)}"]],` +
      `"lower":[],"lowerSha256":[],"root":{"n":"","m":${A.S_IFDIR | 0o755},"t":0,"c":[{"n":"f","m":${A.S_IFREG | 0o644},"t":0,"s":${MAX_INDEX_ENTRIES},"x":[${extents}]}]}}`;
    const extCraft = craftImage(extJson, extData);
    await assert.rejects(
      () => openImage(new BytesSource(extCraft.bytes), { sha256: extCraft.sha256 }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.INVAL);
        assert.match(err.message ?? '', /too many entries/);
        return true;
      },
    );

    // 3. Too many chunks in a v1 chunk table.
    const nChunks = MAX_INDEX_ENTRIES + 1;
    const chunkList = Array(nChunks).fill('[1,0]').join(',');
    const chunkJson =
      `{"id":"88888888888888888888888888888888","chunkSize":1,"size":${nChunks},"chunks":[${chunkList}],` +
      `"root":{"n":"","m":${A.S_IFDIR | 0o755},"t":0}}`;
    const chunkCraft = craftImage(chunkJson, new Uint8Array(nChunks), 0, 1);
    await assert.rejects(
      () => openImage(new BytesSource(chunkCraft.bytes)),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.INVAL);
        assert.match(err.message ?? '', /chunk count/);
        return true;
      },
    );
  });

  it('rejects oversized volume manifests, excessive layer counts, and index-bomb volume layers', async () => {
    const k = makeKernel();

    // 1. Oversized manifest (> 1 MiB).
    const bigManifestStore = new MemoryVolumeStore();
    bigManifestStore.blobs.set('manifest', new Blob([new Uint8Array((1 << 20) + 1).fill(0x20)]));
    await assert.rejects(
      () => openVolume(k, bigManifestStore, { key: 'k16-big-manifest' }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.IO);
        assert.match(err.message ?? '', /manifest is too large/);
        return true;
      },
    );

    // 2. Excessive layer count (> 256).
    const manyLayersStore = new MemoryVolumeStore();
    const layers = Array.from({ length: 257 }, (_, i) => {
      const id = i.toString(16).padStart(32, '0');
      return { name: `layer-${id}`, id, sha256: 'a'.repeat(64), stored: 0, size: 0 };
    });
    manyLayersStore.blobs.set('manifest', new Blob([JSON.stringify({ version: 2, gen: 1, writer: 'w', layers })]));
    await assert.rejects(
      () => openVolume(k, manyLayersStore, { key: 'k16-many-layers' }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.IO);
        assert.match(err.message ?? '', /layers/);
        return true;
      },
    );

    // 3. Volume layer with an index bomb (> 64 MiB decompressed JSON).
    const bombLayerStore = new MemoryVolumeStore();
    const id = '99999999999999999999999999999999';
    const layerIndex = {
      id,
      chunkSize: 262144,
      size: 0,
      chunks: [],
      root: { n: '', m: A.S_IFDIR | 0o755, t: 0 },
      lower: [],
      lowerSha256: [],
    };
    const layerJson = JSON.stringify(layerIndex);
    const { bytes, sha256 } = craftImage(layerJson, new Uint8Array(0), MAX_INDEX_BYTES - Buffer.byteLength(layerJson) + 1);
    bombLayerStore.blobs.set(`layer-${id}`, new Blob([bytes as Uint8Array<ArrayBuffer>]));
    bombLayerStore.blobs.set(
      'manifest',
      new Blob([JSON.stringify({ version: 2, gen: 1, writer: 'w', layers: [{ name: `layer-${id}`, id, sha256, stored: bytes.length, size: 0 }] })]),
    );
    await assert.rejects(
      () => openVolume(k, bombLayerStore, { key: 'k16-bomb-layer' }),
      (err: { errno?: number; message?: string }) => {
        assert.equal(err.errno, E.IO);
        assert.match(err.message ?? '', /index too large/);
        return true;
      },
    );
  });
});
