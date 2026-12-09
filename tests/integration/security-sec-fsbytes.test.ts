// Integration regression tests for kernel security review K9 (fsBytes/fsFiles on
// unlinked-while-open files, MNT_DETACH lazy unmount, and rollback link counts) and
// K16 (hard limits on image, layer, and volume sizes and chunk decompression).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { HEADER_SIZE, encodeHeader } from '../../src/kernel/fs/image.ts';
import { bootH5Box, hostDirVolumeStore, mountImage, type BoxLimits, type H5Box, type Kernel } from '../../src/node/index.ts';
import { hasApp, rootfsImage } from './helpers.ts';

const MiB = 1 << 20;
const BUSYBOX = hasApp('busybox');
const PYTHON = BUSYBOX && hasApp('python3');

async function bootBox(limits: BoxLimits): Promise<{ box: H5Box; kernel: Kernel }> {
  const { box, kernel } = bootH5Box({ limits });
  await mountImage(kernel, await rootfsImage(BUSYBOX));
  return { box, kernel };
}

describe('K9 integration: fsBytes enforcement on unlinked-open, lazy unmount, and rollback', () => {
  it('enforces fsBytes on an unlinked-while-open file and refunds on close', { skip: !PYTHON && 'needs BusyBox and Python' }, async () => {
    const { box } = await bootBox({ fsBytes: 4 * MiB });
    try {
      const before = (await box.usage()).box.fsBytes;
      const r = await box.exec([
        'python3',
        '-c',
        [
          'import os, errno',
          'fd = os.open("/tmp/u", os.O_CREAT | os.O_RDWR | os.O_TRUNC, 0o644)',
          'os.unlink("/tmp/u")',
          'buf = b"x" * (256 * 1024)',
          'total = 0',
          'err = 0',
          'for _ in range(64):',
          '    try:',
          '        n = os.write(fd, buf)',
          '        total += n',
          '    except OSError as e:',
          '        err = e.errno',
          '        break',
          'st = os.fstat(fd)',
          'print(f"wrote={total} err={err} nlink={st.st_nlink} size={st.st_size}")',
          'os.close(fd)',
        ].join('\n'),
      ]);
      assert.equal(r.exitCode, 0, r.stderr + r.stdout);
      const m = /^wrote=(\d+) err=(\d+) nlink=0 size=(\d+)$/.exec(r.stdout.trim());
      assert.ok(m, r.stdout);
      const [, wrote, err, size] = m.map(Number);
      assert.equal(err, 28, 'ENOSPC');
      assert.equal(wrote, size);
      assert.ok(wrote > 3 * MiB && wrote <= 4 * MiB, `wrote=${wrote}`);
      assert.ok(r.limitsHit.some((h) => h.kind === 'fs' && h.scope === 'box'));
      const after = (await box.usage()).box.fsBytes;
      assert.equal(after, before, 'bytes refunded once process closed the unlinked fd');
    } finally {
      await box.shutdown();
    }
  });

  it('keeps open files on a lazy-unmounted tmpfs (umount -l) charged against fsBytes until closed', { skip: !PYTHON && 'needs BusyBox and Python' }, async () => {
    const { box } = await bootBox({ fsBytes: 4 * MiB });
    try {
      const before = (await box.usage()).box.fsBytes;
      const r = await box.exec([
        'sh',
        '-c',
        'mkdir -p /mnt/t && mount -t tmpfs none /mnt/t && python3 -c "' +
          'import os, subprocess; ' +
          'fd = os.open(\\"/mnt/t/f\\", os.O_CREAT | os.O_RDWR, 0o644); ' +
          'os.write(fd, b\\"a\\" * (2 * 1024 * 1024)); ' +
          'subprocess.check_call([\\"umount\\", \\"-l\\", \\"/mnt/t\\"]); ' +
          'total = 2 * 1024 * 1024; err = 0; buf = b\\"b\\" * (256 * 1024)\n' +
          'for _ in range(32):\n' +
          '    try: total += os.write(fd, buf)\n' +
          '    except OSError as e: err = e.errno; break\n' +
          'print(total, err); os.close(fd)"',
      ]);
      assert.equal(r.exitCode, 0, r.stderr + r.stdout);
      const [total, err] = r.stdout.trim().split(/\s+/).map(Number);
      assert.equal(err, 28, 'ENOSPC on detached tmpfs');
      assert.ok(total > 3 * MiB && total <= 4 * MiB, `total=${total}`);
      assert.equal((await box.usage()).box.fsBytes, before, 'refunded after close');
    } finally {
      await box.shutdown();
    }
  });

  it('preserves link counts and fsBytes limits after snapshot rollback with /tmp hard links', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const { box } = await bootBox({ fsBytes: 4 * MiB });
    try {
      // Variant A: created after checkpoint, linked to /tmp, rolled back.
      const cp = await box.snapshot();
      assert.equal((await box.exec('echo hi > /root/c && ln /root/c /tmp/d')).exitCode, 0);
      await box.restoreSnapshot(cp.id);
      const stA = await box.exec('stat -c %h /tmp/d');
      assert.equal(stA.stdout.trim(), '1');
      const ddA = await box.exec('dd if=/dev/zero of=/tmp/d bs=1M count=8');
      assert.notEqual(ddA.exitCode, 0);
      assert.match(ddA.stderr, /No space left on device/);
      assert.equal((await box.exec('rm /tmp/d')).exitCode, 0);

      // Variant B: in checkpoint, linked to /tmp after checkpoint, rolled back, /tmp name removed.
      assert.equal((await box.exec('echo hi > /root/a')).exitCode, 0);
      const cp2 = await box.snapshot();
      assert.equal((await box.exec('ln /root/a /tmp/b')).exitCode, 0);
      await box.restoreSnapshot(cp2.id);
      assert.equal((await box.exec('stat -c %h /root/a')).stdout.trim(), '2');
      assert.equal((await box.exec('rm /tmp/b && stat -c %h /root/a')).stdout.trim(), '1');
      const ddB = await box.exec('dd if=/dev/zero of=/root/a bs=1M count=8');
      assert.notEqual(ddB.exitCode, 0);
      assert.match(ddB.stderr, /No space left on device/);
    } finally {
      await box.shutdown();
    }
  });
});

const MAX_CHUNK_SIZE = 4 << 20;
const MAX_INDEX_BYTES = 64 << 20;

function shaHex(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

function craftImage(indexText: string, data: Uint8Array, padSpaces = 0): { bytes: Uint8Array; sha256: string } {
  let raw = Buffer.from(indexText, 'utf8');
  if (padSpaces > 0) raw = Buffer.concat([raw, Buffer.alloc(padSpaces, 0x20)]);
  const stored = deflateRawSync(raw, { level: 9 });
  const indexCheck = createHash('sha256').update(stored).digest().readUInt32LE(0);
  const header = encodeHeader({
    indexCheck,
    indexOffset: HEADER_SIZE,
    indexLength: stored.length,
    dataOffset: HEADER_SIZE + stored.length,
    dataLength: data.length,
  });
  const head = new Uint8Array(HEADER_SIZE + stored.length);
  head.set(header, 0);
  head.set(stored, HEADER_SIZE);
  const bytes = new Uint8Array(head.length + data.length);
  bytes.set(head, 0);
  bytes.set(data, head.length);
  return { bytes, sha256: shaHex(head) };
}

describe('K16 integration: crafted images and volume layers fail cleanly under hard limits', () => {
  it('refuses oversized chunkSize images at mount and stops multi-chunk deflate bombs with EIO on read', async () => {
    const { box, kernel } = await bootBox({ fsBytes: 8 * MiB });
    try {
      // 1. Image declaring chunkSize > MAX_CHUNK_SIZE (4 MiB) is rejected at mountImage even when pinned.
      const bigChunkIndex = {
        id: 'fedcba9876543210fedcba9876543210',
        chunkSize: MAX_CHUNK_SIZE + 1,
        size: 0,
        chunks: [],
        root: { n: '', m: A.S_IFDIR | 0o755, t: 0 },
      };
      const bigChunkImg = craftImage(JSON.stringify(bigChunkIndex), new Uint8Array(0));
      await assert.rejects(
        () => mountImage(kernel, bigChunkImg.bytes, { sha256: bigChunkImg.sha256 }),
        (err: { errno?: number; message?: string }) => {
          assert.equal(err.errno, E.INVAL);
          assert.match(err.message ?? '', /bad chunk table/);
          return true;
        },
      );

      // 2. Three 256 KiB chunks that each inflate to 64 MiB zeros fail with EIO on cat without huge memory.
      const K256 = 262144;
      const bombStored = new Uint8Array(deflateRawSync(new Uint8Array(64 * MiB), { level: 9 }));
      const sum = shaHex(bombStored);
      const data = new Uint8Array(bombStored.length * 3);
      data.set(bombStored, 0);
      data.set(bombStored, bombStored.length);
      data.set(bombStored, bombStored.length * 2);
      const bombIndex = {
        id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        chunkSize: K256,
        size: 3 * K256,
        chunks: [
          [bombStored.length, sum],
          [bombStored.length, sum],
          [bombStored.length, sum],
        ],
        root: { n: '', m: A.S_IFDIR | 0o755, t: 0, c: [{ n: 'bomb.bin', m: A.S_IFREG | 0o644, t: 0, s: 3 * K256, o: 0 }] },
      };
      const bombImg = craftImage(JSON.stringify(bombIndex), data);
      await mountImage(kernel, bombImg.bytes, { sha256: bombImg.sha256 });
      const r = await box.exec('cat /bomb.bin', { timeoutMs: 30000 });
      assert.notEqual(r.exitCode, 0);
      assert.equal(r.stdout.length, 0);
      assert.match(r.stderr, /Input\/output error|I\/O error/i);
    } finally {
      await box.shutdown();
    }
  });

  it('refuses a volume mount whose layer index inflates past MAX_INDEX_BYTES (64 MiB)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-k16-vol-'));
    const { box } = await bootBox({ fsBytes: 8 * MiB });
    try {
      const id = '0123456789abcdef0123456789abcdef';
      const index = {
        id,
        chunkSize: 262144,
        size: 0,
        chunks: [],
        root: { n: '', m: A.S_IFDIR | 0o755, t: 0, c: [{ n: 'f', m: A.S_IFREG | 0o644, t: 0, s: 0, o: 0 }] },
        lower: [],
        lowerSha256: [],
      };
      const json = JSON.stringify(index);
      const { bytes, sha256 } = craftImage(json, new Uint8Array(0), MAX_INDEX_BYTES - Buffer.byteLength(json) + 1);
      writeFileSync(join(dir, `layer-${id}`), bytes);
      writeFileSync(
        join(dir, 'manifest'),
        JSON.stringify({ version: 2, gen: 1, writer: 'w', layers: [{ name: `layer-${id}`, id, sha256, stored: bytes.length, size: 0 }] }),
      );
      await assert.rejects(
        () => box.mount('/vol', { type: 'volume', store: hostDirVolumeStore(dir), key: 'k16-int-bomb' }),
        /index too large/,
      );
    } finally {
      await box.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
