// Snapshots (src/kernel/snapshot.ts) against a model: random changes to a
// filesystem booted from an image, snapshots taken along the way; each one,
// restored in place or written out and mounted in a fresh kernel over the
// same image, must give back exactly the tree it recorded.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { E, restarting } from '../../src/shared/errno.ts';
import { ExtFs, takeStorageWork } from '../../src/kernel/fs/extfs.ts';
import { mountStorage } from '../../src/kernel/service.ts';
import { fakeDirHandle } from '../integration/dir-handle.ts';
import { bootH5Box, createKernel, mountImage, type Kernel } from '../../src/node/index.ts';
import { isH5BoxError } from '../../src/api/link.ts';
import { openImage, BlobSource, decodeHeader, indexCheck, type ImageEntry } from '../../src/kernel/fs/image.ts';
import { V010_LAYER, V010_PLAIN, asOldVersion, digestOf, indexOf, reindex } from './image-forge.ts';
import type { Inode } from '../../src/kernel/fs/inode.ts';
import { baseOrigin, mountImage as mountSource } from '../../src/kernel/fs/imagefs.ts';
import { MemDir, MemFile, MemSymlink } from '../../src/kernel/fs/memfs.ts';
import { MAX_SNAPSHOTS, Snapshots } from '../../src/kernel/snapshot.ts';
import { buildImage, checkImage } from '../../tools/mkimage.mjs';

let seed = 1;
const random = (): number => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
const bytes = (n: number, tag: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + tag) & 0xff);

/** A base image: directories, files (one large), a symlink and a hard link. */
const base = buildImage({
  mtime: 1_700_000_000_000,
  entries: [
    { path: '/usr/lib/big.bin', data: bytes(300_000, 7) },
    { path: '/usr/lib/a.txt', data: 'alpha\n' },
    { path: '/usr/lib/sub/b.txt', data: 'beta\n', mode: 0o600 },
    { path: '/usr/lib/sub/c.txt', data: 'gamma\n' },
    { path: '/usr/bin/tool', data: bytes(5000, 3), mode: 0o755 },
    { path: '/usr/bin/tool2', type: 'link', target: '/usr/bin/tool' },
    { path: '/usr/bin/sh', type: 'symlink', target: 'tool' },
    { path: '/etc/conf', data: 'x=1\n' },
    { path: '/opt/empty', type: 'dir' },
  ],
}).image;

const quiet = { log: () => {} };
/** Kernels of the running test, stopped after it whatever happened (a running one keeps the test runner waiting). */
const kernels: Kernel[] = [];
const kernel = (): Kernel => {
  const k = createKernel(quiet);
  kernels.push(k);
  return k;
};

async function booted(): Promise<Kernel> {
  const k = kernel();
  await mountImage(k, base);
  return k;
}

/**
 * Everything a snapshot keeps, by path; hard-linked files share a group
 * number. `times`: ctime and atime too. A time still the base's (the kernel
 * makes its base system at boot, at that boot's time) shows as "base".
 */
async function listing(k: Kernel, times: boolean): Promise<string[]> {
  const out: string[] = [];
  const groups = new Map<Inode, number>();
  const walk = async (dir: MemDir, path: string): Promise<void> => {
    for (const [name, inode] of [...dir.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const at = `${path}/${name}`;
      if (k.vfs.isMountPoint(inode) || at === '/tmp' || at === '/run') continue;
      const o = baseOrigin(inode, dir, name);
      // An entry changed in any way is written whole, its time with it.
      const unchanged = o && o.mtime === inode.mtime && o.mode === inode.mode && o.uid === inode.uid && o.gid === inode.gid;
      const mtime = !times && unchanged ? 'base' : inode.mtime;
      let line = `${at} ${inode.mode.toString(8)} ${inode.uid}:${inode.gid} m${mtime}`;
      if (times) line += ` c${inode.ctime} a${inode.atime}`;
      if (!inode.isDir) line += ` n${inode.nlink}`;
      if (inode instanceof MemFile) {
        await inode.load();
        const data = inode.contents();
        let h = 0;
        for (const b of data) h = (h * 33 + b) >>> 0;
        if (inode.nlink > 1) {
          if (!groups.has(inode)) groups.set(inode, groups.size);
          line += ` g${groups.get(inode)}`;
        }
        line += ` ${data.length}:${h}`;
      } else if (inode instanceof MemSymlink) line += ` -> ${inode.target}`;
      out.push(line);
      if (inode instanceof MemDir) await walk(inode, at);
    }
  };
  await walk(k.rootfs.root, '');
  return out;
}

/** Random changes through the VFS, as programs make them. */
async function change(k: Kernel, steps: number): Promise<void> {
  const vfs = k.vfs;
  const ctx = k.hostCtx;
  const cred = k.hostCred;
  const root = vfs.root;
  const all = (): { files: string[]; dirs: string[]; links: string[] } => {
    const files: string[] = [];
    const dirs: string[] = ['/'];
    const links: string[] = [];
    const walk = (dir: MemDir, path: string): void => {
      for (const [name, inode] of dir.entries) {
        const at = `${path}/${name}`;
        if (vfs.isMountPoint(inode) || ['/tmp', '/run', '/dev', '/proc', '/sys'].includes(at)) continue;
        if (inode instanceof MemDir) {
          dirs.push(at);
          walk(inode, at);
        } else if (inode instanceof MemFile) files.push(at);
        else links.push(at);
      }
    };
    walk(k.rootfs.root, '');
    return { files, dirs, links };
  };
  let n = 0;
  const fresh = (): string => `n${seed % 1000}_${n++}`;
  for (let i = 0; i < steps; i++) {
    const { files, dirs, links } = all();
    const dir = pick(dirs);
    const into = (name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`);
    const op = Math.floor(random() * 13);
    try {
      if (op === 0) k.writeFile(into(fresh()), bytes(Math.floor(random() * 3000), i));
      else if (op === 1 && files.length) {
        const f = await vfs.open(ctx, cred, root, pick(files), A.O_WRONLY | A.O_APPEND, 0, null);
        f.ref();
        await f.write(null, bytes(1 + Math.floor(random() * 500), i));
        f.unref();
      } else if (op === 2 && files.length) {
        const f = await vfs.open(ctx, cred, root, pick(files), A.O_RDWR, 0, null);
        f.ref();
        await f.pwriteAsync(bytes(10, i), Math.floor(random() * 100));
        f.unref();
      } else if (op === 3 && files.length) await vfs.truncate(vfs.resolveInode(ctx, root, pick(files), true, null), cred, Math.floor(random() * 200));
      else if (op === 4 && files.length) vfs.unlink(ctx, cred, root, pick(files), null);
      else if (op === 5) vfs.mkdir(ctx, cred, root, into(fresh()), 0o755, null);
      else if (op === 6 && dirs.length > 1) {
        const d = pick(dirs.slice(1));
        if (!['/usr', '/etc', '/bin', '/sbin', '/lib', '/var'].includes(d)) {
          const entries = (vfs.resolveInode(ctx, root, d, true, null) as MemDir).entries;
          if (entries.size === 0) vfs.rmdir(ctx, cred, root, d, null);
        }
      } else if (op === 7 && files.length + links.length) {
        vfs.rename(ctx, cred, root, pick([...files, ...links]), root, into(random() < 0.3 && files.length ? pick(files).split('/').pop()! : fresh()), 0, null);
      } else if (op === 8) {
        const target = pick([...files, ...dirs]);
        vfs.chmod(vfs.resolveInode(ctx, root, target, true, null), cred, 0o600 + Math.floor(random() * 0o177), null);
      } else if (op === 9 && files.length) vfs.chown(vfs.resolveInode(ctx, root, pick(files), true, null), cred, 1000, 1000, null);
      else if (op === 10 && files.length) vfs.utimes(vfs.resolveInode(ctx, root, pick(files), true, null), cred, 1e12, 1.2e12 + i, 0, 0, null);
      else if (op === 11 && files.length) vfs.link(ctx, cred, root, pick(files), root, into(fresh()), true, null);
      else if (op === 12) k.symlink(pick(['a', '../x', '/usr/lib']), into(fresh()));
      else if (dirs.length > 2 && random() < 0.5) {
        // Move a whole directory.
        const d = pick(dirs.slice(1));
        if (!['/usr', '/etc', '/bin', '/sbin', '/lib', '/var', '/home', '/root'].includes(d) && !dir.startsWith(`${d}/`) && dir !== d) {
          vfs.rename(ctx, cred, root, d, root, into(fresh()), 0, null);
        }
      }
    } catch (err) {
      // EEXIST, EISDIR and the like: the model only cares about what happened.
      if (!(err as { errno?: number }).errno) throw err;
    }
  }
}

describe('snapshots', () => {
  afterEach(() => {
    for (const k of kernels.splice(0)) k.stop();
  });

  it('restores each of several snapshots in place, after random changes, exactly', async () => {
    seed = 12345;
    const k = await booted();
    const snaps = new Snapshots(k);
    // What the changes charged as they went (MemFile.chargeTo) is what counting it all again gives.
    const counted = (): void => {
      const charged = [k.limits.fsUsed, snaps.retainedBytes()];
      (snaps as unknown as { settle(): void }).settle();
      assert.deepEqual([k.limits.fsUsed, snaps.retainedBytes()], charged);
      // And the files: the box's own contents of each file in the tree, once (an image's are not charged).
      let own = 0;
      const seen = new Set<Inode>();
      const walk = (inode: Inode): void => {
        if (seen.has(inode)) return;
        seen.add(inode);
        if (inode instanceof MemFile && inode.peek().data) own += inode.size;
        if (inode instanceof MemDir) for (const c of inode.entries.values()) if (c.sb === k.rootfs && !k.vfs.isMountPoint(c)) walk(c);
      };
      walk(k.rootfs.root);
      assert.equal(k.rootfs.usedBytes - k.rootfs.retained, own);
    };
    const taken: { id: number; tree: string[] }[] = [];
    for (let round = 0; round < 6; round++) {
      await change(k, 40);
      counted();
      const info = snaps.take();
      taken.push({ id: info.id, tree: await listing(k, true) });
    }
    await change(k, 40);
    counted();
    assert.ok(snaps.retainedBytes() > 0);
    for (const { id, tree } of [...taken].sort(() => random() - 0.5)) {
      snaps.restore(id);
      assert.deepEqual(await listing(k, true), tree, `snapshot ${id}`);
      await change(k, 15); // changes after a restore do not reach the snapshot
      counted();
    }
    for (const { id } of taken) snaps.drop(id);
    assert.equal(snaps.retainedBytes(), 0);
  });

  it('shares what did not change with the snapshot before, and copies a file only when it is written', async () => {
    seed = 99;
    const k = await booted();
    const snaps = new Snapshots(k);
    k.writeFile('/root/f', bytes(100_000, 1));
    const first = snaps.take();
    assert.equal(first.recorded, first.inodes);
    const again = snaps.take();
    assert.equal(again.recorded, 0);
    const f = k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/root/f', true, null) as MemFile;
    const before = f.peek().data;
    assert.equal(snaps.retainedBytes(), 0, 'nothing held only by snapshots yet');
    const file = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/root/f', A.O_WRONLY | A.O_APPEND, 0, null);
    file.ref();
    await file.write(null, bytes(10, 2));
    file.unref();
    assert.notEqual(f.peek().data, before, 'the write copied the buffer the snapshots share');
    assert.ok(snaps.retainedBytes() >= 100_000);
    const third = snaps.take();
    // The file, /root, and / changed.
    assert.equal(third.recorded, 3);
    snaps.drop(first.id);
    snaps.drop(again.id);
    snaps.drop(third.id);
    assert.equal(snaps.retainedBytes(), 0);
  });

  it('leaves mount points, /tmp and /run alone, and keeps a mount whose directory the snapshot lacks', async () => {
    const k = await booted();
    const snaps = new Snapshots(k);
    k.writeFile('/tmp/keep', 'tmp\n');
    const s = snaps.take();
    k.writeFile('/tmp/new', 'new\n');
    k.writeFile('/run/state', 'run\n');
    k.mkdirp('/mnt/deep/point');
    const { MemFs } = await import('../../src/kernel/fs/memfs.ts');
    const fs = new MemFs(k, 'tmpfs');
    k.vfs.mount('/mnt/deep/point', fs);
    k.writeFile('/mnt/deep/point/inside', 'mounted\n');
    snaps.restore(s.id);
    const read = async (p: string) => new TextDecoder().decode(await k.readFile(p));
    assert.equal(await read('/tmp/new'), 'new\n');
    assert.equal(await read('/run/state'), 'run\n');
    assert.equal(await read('/mnt/deep/point/inside'), 'mounted\n');
    assert.equal(k.vfs.listMounts().some((m) => m.path === '/mnt/deep/point'), true);
  });

  it('leaves volatile files out: a rollback does not touch them, an export neither carries nor removes them', async () => {
    const k = await booted();
    const snaps = new Snapshots(k);
    const file = (p: string) => k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, false, null) as MemFile;
    const read = async (p: string) => new TextDecoder().decode(await k.readFile(p));
    // As the fetch network does with the CA bundle: an image file with this boot's CA added, and one of its own.
    k.writeFile('/etc/conf', 'x=1\nthis boot\n');
    file('/etc/conf').volatile = true;
    k.writeFile('/etc/fresh.crt', 'this boot\n');
    file('/etc/fresh.crt').volatile = true;
    const s = snaps.take();
    k.writeFile('/etc/conf', 'x=1\nchanged in this boot\n');
    k.writeFile('/etc/other', 'other\n');
    snaps.restore(s.id);
    assert.equal(await read('/etc/conf'), 'x=1\nchanged in this boot\n');
    assert.equal(await read('/etc/fresh.crt'), 'this boot\n');
    await assert.rejects(k.readFile('/etc/other'), /ENOENT/);

    const out = await snaps.export(s.id);
    const { root } = await openImage(new BlobSource(out.blob));
    const etc = root.c?.find((e) => e.n === 'etc');
    assert.deepEqual(etc?.c ?? [], [], 'nothing under /etc: no contents and no whiteouts');
    const k2 = await booted();
    await mountImage(k2, out.blob);
    assert.equal(new TextDecoder().decode(await k2.readFile('/etc/conf')), 'x=1\n', "the image's file shows through, for the next boot to extend");
    await assert.rejects(k2.readFile('/etc/fresh.crt'), /ENOENT/);
  });

  it('writes a layer that, over the same image in a fresh kernel, gives the same tree', async () => {
    for (const s of [7, 8, 9]) {
      seed = s;
      const k = await booted();
      const snaps = new Snapshots(k);
      await change(k, 120);
      const info = snaps.take();
      const tree = await listing(k, false);
      await change(k, 30);
      for (const compress of [true, false]) {
        const out = await snaps.export(info.id, { compress });
        const k2 = await booted();
        const mounted = await mountImage(k2, out.blob);
        assert.ok(mounted.lower?.length === 1);
        assert.deepEqual(await listing(k2, false), tree, `seed ${s}, compress ${compress}`);
      }
    }
  });

  it('keeps names that are not UTF-8 (PEP 383 escapes) apart, in place and in an exported layer', async () => {
    const k = await booted();
    const snaps = new Snapshots(k);
    // Bytes 0xff and 0xfe, and a real U+FFFD: three names, as on Linux.
    for (const name of ['raw\udcff', 'raw\udcfe', 'raw\ufffd']) k.writeFile(`/root/${name}`, name);
    k.symlink('to\udc80', '/root/link\udc81');
    const info = snaps.take();
    const tree = await listing(k, false);
    assert.equal(tree.filter((l) => l.startsWith('/root/raw')).length, 3);
    k.writeFile('/root/raw\udcff', 'changed');
    await snaps.restore(info.id);
    assert.deepEqual(await listing(k, false), tree);
    const out = await snaps.export(info.id, { compress: false });
    const k2 = await booted();
    await mountImage(k2, out.blob);
    assert.deepEqual(await listing(k2, false), tree);
  });

  it('writes a box booted from a snapshot as one layer over the image (what came from the first layer included)', async () => {
    seed = 4242;
    const k = await booted();
    await change(k, 80);
    const first = await new Snapshots(k).export(null, { compress: false });
    const k2 = await booted();
    await mountImage(k2, first.blob);
    await change(k2, 80);
    const tree = await listing(k2, false);
    const second = await new Snapshots(k2).export(null);
    const k3 = await booted();
    const info = await mountImage(k3, second.blob);
    assert.equal(info.lower?.length, 1, 'a layer over the image alone');
    assert.deepEqual(await listing(k3, false), tree);
  });

  it('writes only what differs from the base: whiteouts, and references for contents still in the image', async () => {
    const k = await booted();
    const snaps = new Snapshots(k);
    const vfs = k.vfs;
    vfs.rename(k.hostCtx, k.hostCred, vfs.root, '/usr/lib/big.bin', vfs.root, '/root/big.bin', 0, null);
    vfs.unlink(k.hostCtx, k.hostCred, vfs.root, '/usr/lib/sub/c.txt', null);
    k.writeFile('/etc/conf', 'x=2\n');
    const out = await snaps.export(null);
    assert.ok(out.bytes < 100, `${out.bytes} bytes of contents: the big file is referred to, not copied`);
    const { root } = await openImage(new BlobSource(out.blob));
    const paths: string[] = [];
    const walk = (e: ImageEntry, p: string): void => {
      for (const c of e.c ?? []) {
        const at = `${p}/${c.n}`;
        paths.push(`${at}${c.w ? ' whiteout' : c.b !== undefined ? ' below' : ''}`);
        walk(c, at);
      }
    };
    walk(root, '');
    assert.deepEqual(
      paths.sort(),
      ['/etc', '/etc/conf', '/root', '/root/big.bin below', '/usr', '/usr/lib', '/usr/lib/big.bin whiteout', '/usr/lib/sub', '/usr/lib/sub/c.txt whiteout'].sort(),
    );
    // The kernel's own files (/etc/hostname, /etc/resolv.conf, ...) are not in it: every boot writes them.
  });

  it('charges what only snapshots hold against fsBytes: the old contents at a copy on write or a removal; a restore and a drop give back what nothing holds', async () => {
    const k = createKernel({ ...quiet, limits: { fsBytes: 1 << 20 } });
    kernels.push(k);
    await mountImage(k, base);
    const snaps = new Snapshots(k);
    const file = (p: string) => k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, false, null) as MemFile;
    const start = k.limits.fsUsed;
    const charged = (): number => k.limits.fsUsed - start;
    const retained = (): number => {
      const u = k.limits.usage().box;
      assert.equal(u.snapshotBytes, snaps.retainedBytes());
      assert.equal(u.fsBytes, k.limits.fsUsed);
      return u.snapshotBytes;
    };

    k.writeFile('/root/a', bytes(300_000, 1));
    const s1 = snaps.take();
    assert.deepEqual([charged(), retained()], [300_000, 0], 'a snapshot alone costs nothing');
    // Loaded, an image's file is still the image's: a snapshot holds its loader, not its bytes.
    await k.readFile('/usr/lib/big.bin');
    assert.equal(snaps.take().bytes, s1.bytes, "only the box's own bytes are in it");

    file('/root/a').write(300_000, bytes(10, 2));
    assert.deepEqual([charged(), retained()], [600_010, 300_000], 'the copy is charged, the old contents stay so as the snapshots\'');
    snaps.take();
    file('/root/a').write(0, Uint8Array.of(9));
    assert.deepEqual([charged(), retained()], [900_020, 600_010]);
    const s3 = snaps.take();
    // No room for another copy: ENOSPC, and nothing changed.
    assert.throws(() => file('/root/a').write(0, Uint8Array.of(8)), /ENOSPC/);
    assert.equal(file('/root/a').read(0, 1)[0], 9);
    assert.deepEqual([charged(), retained()], [900_020, 600_010]);
    // Removed: the bytes are the snapshots' now, still charged.
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/root/a', null);
    assert.deepEqual([charged(), retained()], [900_020, 900_020]);
    // An image's file changed after a snapshot: charged in full, as ever; the snapshot keeps nothing of it.
    snaps.take();
    k.writeFile('/usr/lib/a.txt', 'alpha!\n');
    assert.deepEqual([charged(), retained()], [900_027, 900_020]);

    // Back to the first: /root/a has its first contents again (live), the two later ones are the snapshots', a.txt the image's.
    snaps.restore(s1.id, { processes: 'keep' });
    assert.deepEqual([charged(), retained()], [900_020, 600_020]);
    assert.deepEqual(await k.readFile('/root/a'), bytes(300_000, 1));
    for (const s of snaps.list()) if (s.id !== s1.id && s.id !== s3.id) snaps.drop(s.id);
    assert.deepEqual([charged(), retained()], [600_010, 300_010], 'what the dropped ones alone held is given back');
    snaps.drop(s3.id);
    assert.deepEqual([charged(), retained()], [300_000, 0]);
    snaps.drop(s1.id);
    // Held by no snapshot any longer: a change neither copies nor keeps anything.
    const before = file('/root/a').peek().data;
    file('/root/a').write(0, Uint8Array.of(7));
    assert.equal(file('/root/a').peek().data, before);
    assert.deepEqual([charged(), retained()], [300_000, 0]);
    // A file of the snapshot moved where snapshots do not look is still the filesystem's, not theirs alone.
    const s4 = snaps.take();
    k.vfs.rename(k.hostCtx, k.hostCred, k.vfs.root, '/root/a', k.vfs.root, '/tmp/a', 0, null);
    snaps.drop(snaps.take().id);
    assert.deepEqual([charged(), retained()], [300_000, 0]);
    snaps.drop(s4.id);
  });

  it(`keeps at most ${MAX_SNAPSHOTS}: one more is refused until one is dropped; an export of the box as it is still works`, async () => {
    const k = await booted();
    const snaps = new Snapshots(k);
    const ids = Array.from({ length: MAX_SNAPSHOTS }, () => snaps.take().id);
    assert.throws(() => snaps.take(), (e: Error & { errno?: number }) => e.errno === E.NOSPC && /at most 64 snapshots: drop one first/.test(e.message));
    assert.equal(snaps.list().length, MAX_SNAPSHOTS);
    assert.ok((await snaps.export(null)).blob.size > 0);
    snaps.drop(ids[0]);
    assert.ok(snaps.take().id > ids[ids.length - 1]);
    assert.throws(() => snaps.take(), /drop one first/);
  });

  it('refuses a layer whose image is not mounted', async () => {
    const k = await booted();
    const out = await new Snapshots(k).export(null);
    const bare = kernel();
    await assert.rejects(mountImage(bare, out.blob), /EINVAL|not mounted/);
  });
});

describe('a snapshot from a URL', () => {
  // Serves one file with Range and an ETag that changes whenever the file does, as scripts/serve.mjs.
  let body: Uint8Array = new Uint8Array(0);
  let version = 0;
  const serve = (bytes: Uint8Array): void => {
    body = bytes;
    version++;
  };
  const server = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    res.setHeader('ETag', `"v${version}"`);
    if (!range) return void res.end(body);
    const from = Number(range[1]);
    const to = Math.min(Number(range[2]), body.length - 1);
    res.writeHead(206, { 'Content-Range': `bytes ${from}-${to}/${body.length}` });
    res.end(body.subarray(from, to + 1));
  });
  const url = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}/snapshot.h5img`;
  before(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)));
  after(() => server.close());
  afterEach(() => {
    for (const k of kernels.splice(0)) k.stop();
  });

  /** Incompressible, so that a chunk is more than the first read brings. */
  const noise = (n: number): Uint8Array => Uint8Array.from({ length: n }, () => Math.floor(random() * 256));
  const exported = async (files: Record<string, Uint8Array>): Promise<Uint8Array> => {
    const k = await booted();
    for (const [path, data] of Object.entries(files)) k.writeFile(path, data);
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/usr/lib/a.txt', null);
    const out = await new Snapshots(k).export(null);
    return new Uint8Array(await out.blob.arrayBuffer());
  };
  const mounted = async (bytes: Uint8Array): Promise<Kernel> => {
    serve(bytes);
    const k = await booted();
    await mountSource(k, url());
    return k;
  };
  const changed = (bytes: Uint8Array, at: number): Uint8Array => {
    const copy = bytes.slice();
    copy[at] ^= 0x20;
    return copy;
  };

  it('is checked: a cut or changed index is refused before anything is mounted, a damaged chunk fails its read, a file replaced on the server is noticed', async () => {
    seed = 31337;
    const data = noise(600_000);
    const good = await exported({ '/root/data.bin': data });
    const header = decodeHeader(good);
    assert.equal(header.version, 3);
    assert.equal(header.indexCheck, await indexCheck(good.subarray(header.indexOffset, header.indexOffset + header.indexLength)));
    assert.equal(decodeHeader(asOldVersion(base)).indexCheck, 0, 'version 1 leaves the field 0, and is read as before');

    const k = await mounted(good);
    assert.deepEqual(await k.readFile('/root/data.bin'), data);
    await assert.rejects(k.readFile('/usr/lib/a.txt'), /ENOENT/);
    const checked = await checkImage(good);
    assert.deepEqual([checked.version, checked.files, checked.whiteouts], [3, 1, 1]);

    // Cut short: in the data, the length no longer matches the header; in the index, the index is cut.
    await assert.rejects(mounted(good.subarray(0, good.length - 1)), /EINVAL: not a valid h5img image: the file has \d+ bytes, its header says \d+/);
    await assert.rejects(mounted(good.subarray(0, header.indexOffset + 10)), /EINVAL: not a valid h5img image: truncated index/);
    // One byte of the index changed: refused by its check in the header, whatever it inflates to.
    for (const at of [header.indexOffset, header.indexOffset + Math.floor(header.indexLength / 2), header.dataOffset - 1]) {
      await assert.rejects(mounted(changed(good, at)), /EINVAL: not a valid h5img image: the index does not match its SHA-256/);
    }
    // One byte of a chunk changed: the box starts, and reading that chunk fails.
    const k2 = await mounted(changed(good, header.dataOffset + 300_000));
    await assert.rejects(k2.readFile('/root/data.bin'), /EIO: image chunk 1 is corrupt/);
    await assert.rejects(checkImage(changed(good, header.dataOffset + 300_000)), /EIO: image chunk 1 is corrupt/);

    // Replaced on the server while a box reads it: the next read says so.
    const k3 = await mounted(good);
    serve(await exported({ '/root/data.bin': noise(600_000) }));
    await assert.rejects(k3.readFile('/root/data.bin'), /EIO: .* changed on the server; reload/);

    // Over another image: refused.
    serve(good);
    const other = kernel();
    await mountImage(other, buildImage({ entries: [{ path: '/etc/conf', data: 'other\n' }] }).image);
    await assert.rejects(mountSource(other, url()), /EINVAL: the snapshot goes over image [0-9a-f]+, which is not mounted/);
  });

  it('takes a further name of a hard-linked node as its name and key only, and lays none whose first name stays unlaid (K25)', async () => {
    const DIR = 0o40755;
    const REG = 0o100644;
    const pinned = async (c: unknown[]): Promise<Kernel> => {
      const image = reindex(base, (index) => ({ ...index, root: { n: '', m: DIR, t: 0, c } as ImageEntry }));
      const k = kernel();
      await mountImage(k, image, { sha256: digestOf(image) });
      return k;
    };
    // The first name of key 1 is under /dev, whose mount point stays: it is not laid.
    const dev = { n: 'dev', m: DIR, t: 0, c: [{ n: 'x', m: REG, t: 0, s: 0, o: 0, i: 1 }] };
    const evil = { n: 'evil', i: 1, m: DIR, t: 0, c: [{ n: '..', m: REG, t: 0, s: 0, o: 0 }, { n: 'w', m: '33261', t: 'yesterday', u: -7 }] };
    await assert.rejects(pinned([dev, evil]), /not a valid h5img image: bad further name evil/);
    await assert.rejects(pinned([{ n: 'a', m: REG, t: 0, s: 0, o: 0, i: 2 }, { n: 'b', i: 2, m: REG, t: 0, s: 0, o: 0 }]), /bad further name b/);
    const k = await pinned([dev, { n: 'evil', i: 1 }, { n: 'a', m: REG, t: 0, s: 0, o: 0, i: 2 }, { n: 'b', i: 2 }]);
    assert.throws(() => k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/evil', false, null), /ENOENT/);
    const ino = (p: string) => k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, false, null);
    assert.equal(ino('/a'), ino('/b'));
    assert.equal(ino('/a').nlink, 2);
  });

  it('is pinned by its SHA-256, and pins the images below by theirs: another image below of the same id, one of version 1, a layer changed on the server are refused', async () => {
    seed = 4242;
    const baseSha = digestOf(base);
    const { id } = indexOf(base);
    const data = noise(400_000);
    const k = kernel();
    await mountImage(k, base, { sha256: baseSha });
    k.writeFile('/root/data.bin', data);
    const out = await new Snapshots(k).export(null);
    const layer = new Uint8Array(await out.blob.arrayBuffer());
    assert.equal(out.sha256, digestOf(layer));
    assert.deepEqual([indexOf(layer).lower, indexOf(layer).lowerSha256], [[id], [baseSha]]);

    // From a URL, pinned, over the image pinned or not: as written.
    serve(layer);
    for (const below of [{ sha256: baseSha }, {}]) {
      const ok = kernel();
      await mountImage(ok, base, below);
      const info = await mountSource(ok, url(), { sha256: out.sha256 });
      assert.deepEqual([info.version, info.sha256, info.lower], [3, out.sha256, [id]]);
      assert.deepEqual(await ok.readFile('/root/data.bin'), data);
    }
    // Changed on the server: the mount fails with both digests.
    const header = decodeHeader(layer);
    serve(changed(layer, header.indexOffset + 7));
    const pinned = kernel();
    await mountImage(pinned, base, { sha256: baseSha });
    await assert.rejects(mountSource(pinned, url(), { sha256: out.sha256 }), new RegExp(`EIO: .*: the SHA-256 of the image's header and index is [0-9a-f]{64}, not ${out.sha256} as given$`));

    // Below, another image that says it is this one (its index rewritten): refused, pinned or not.
    const forged = reindex(base, (index) => ({ ...index, root: { ...index.root, c: index.root.c!.filter((e) => e.n !== 'etc') } }));
    assert.equal(indexOf(forged).id, id);
    serve(layer);
    for (const sha256 of [out.sha256, null]) {
      const k2 = kernel();
      await mountImage(k2, forged);
      await assert.rejects(
        mountSource(k2, url(), { sha256 }),
        new RegExp(`EINVAL: the snapshot goes over image ${id} of SHA-256 ${baseSha}; the one mounted has ${digestOf(forged)}$`),
      );
    }

    // Over an image of version 1: written and mounted, but not pinned through it.
    const old = asOldVersion(base);
    const k3 = kernel();
    await mountImage(k3, old);
    k3.writeFile('/root/x.txt', 'x\n');
    const over = await new Snapshots(k3).export(null);
    assert.deepEqual(indexOf(new Uint8Array(await over.blob.arrayBuffer())).lowerSha256, [digestOf(old)]);
    const k4 = kernel();
    await mountImage(k4, old);
    await assert.rejects(mountImage(k4, over.blob, { sha256: over.sha256 }), /EINVAL: the snapshot is pinned by its SHA-256, but image [0-9a-f]+ below it is of version 1, whose chunks have none$/);
    await mountImage(k4, over.blob);
    assert.equal(new TextDecoder().decode(await k4.readFile('/root/x.txt')), 'x\n');

    // What v0.1.0 wrote, a layer of version 2 over an image of version 1: read as before; it cannot be pinned.
    const k5 = kernel();
    await mountImage(k5, V010_PLAIN);
    assert.equal((await mountImage(k5, V010_LAYER)).version, 2);
    assert.equal(new TextDecoder().decode(await k5.readFile('/root/note.txt')), 'from a box before version 3\n');
    await assert.rejects(k5.readFile('/etc/conf'), /ENOENT/);
    assert.equal((await k5.readFile('/usr/bin/tool')).length, 300_000);
    const k6 = kernel();
    await mountImage(k6, V010_PLAIN);
    await assert.rejects(mountImage(k6, V010_LAYER, { sha256: digestOf(V010_LAYER) }), /EINVAL: the image is of version 2, whose chunks have no SHA-256/);
  });

  it('keeps the pins in a clone; through the API, what is not a SHA-256 is EINVAL', async () => {
    const { box } = bootH5Box(quiet);
    try {
      await assert.rejects(box.mountImage(base, { sha256: 'nope' }), (err) => isH5BoxError(err, 'EINVAL') && /64 hex digits/.test(err.message));
      const info = await box.mountImage(base, { sha256: digestOf(base).toUpperCase() });
      assert.deepEqual([info.version, info.sha256], [3, digestOf(base)]);
      await box.writeFile('/root/c.txt', 'cloned\n');
      const clone = await box.clone();
      try {
        const sources = await clone['link'].call<{ sha256: string | null }[]>('imageSources');
        assert.deepEqual(sources.map((s) => s.sha256), [digestOf(base)]);
        assert.equal(await clone.readFile('/root/c.txt', 'utf-8'), 'cloned\n');
      } finally {
        await clone.shutdown();
      }
    } finally {
      await box.shutdown();
    }
  });
});

describe('directories kept in memory under a storage (local)', () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const k of kernels.splice(0)) k.stop();
  });
  after(() => {
    for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
  });

  function tempDir(files: Record<string, string>): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-snapshot-local-'));
    temps.push(dir);
    for (const [name, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      if (name.endsWith('/')) fs.mkdirSync(path.join(dir, name), { recursive: true });
      else fs.writeFileSync(path.join(dir, name), data);
    }
    return dir;
  }
  /** Runs a call as the kernel does: again whenever it has to ask the storage first, waiting for its changes. */
  const call = async <T>(fn: () => T | Promise<T>): Promise<T> =>
    restarting(async (): Promise<T> => {
      takeStorageWork();
      const r = await fn();
      await takeStorageWork();
      return r;
    });
  const mount = (k: Kernel, dir: string, local?: string[]) =>
    mountStorage(k, '/root/project', { type: 'directory', handle: fakeDirHandle(dir), local });
  const storage = (k: Kernel): ExtFs => k.vfs.listMounts().find((m) => m.path === '/root/project')!.sb as ExtFs;
  const text = async (k: Kernel, p: string): Promise<string> => new TextDecoder().decode(await call(() => k.readFile(p)));
  const names = (k: Kernel, p: string): Promise<string[]> =>
    call(() => (k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, true, null) as MemDir).readdir().map((e) => e.name).sort());
  const exported = async (k: Kernel): Promise<Blob> => (await new Snapshots(k).export(null)).blob;
  const project = { 'package.json': '{}', 'node_modules/old/index.js': 'host', 'pkg/a/': '' };
  const big = bytes(200_000, 9);

  /** A box with the project mounted and things installed in its node_modules (one on the storage, one not). */
  async function installed(dir: string): Promise<Kernel> {
    const k = await booted();
    await mount(k, dir, ['node_modules', '**/node_modules']);
    // One change a call: a call runs again from the start when it had to ask the storage first.
    await call(() => k.writeFile('/root/project/node_modules/dep/index.js', 'box'));
    await call(() => k.writeFile('/root/project/node_modules/dep/big.bin', big));
    await call(() => k.vfs.symlink(k.hostCtx, k.hostCred, 'dep/index.js', k.vfs.root, '/root/project/node_modules/main', null));
    const at = '/root/project/node_modules/';
    await call(() => k.vfs.link(k.hostCtx, k.hostCred, k.vfs.root, at + 'dep/index.js', k.vfs.root, at + 'same.js', false, null));
    await call(() => k.vfs.mkdir(k.hostCtx, k.hostCred, k.vfs.root, '/root/project/pkg/a/node_modules', 0o755, null));
    await call(() => k.writeFile('/root/project/pkg/a/node_modules/x', 'deep', 0o600));
    return k;
  }

  it('goes out with an export and comes back when the storage is mounted at the same path again', async () => {
    const dir = tempDir(project);
    const k = await installed(dir);
    const { root, local } = await openImage(new BlobSource(await exported(k)));
    assert.deepEqual(Object.keys(local ?? {}).sort(), ['/root/project/node_modules', '/root/project/pkg/a/node_modules']);
    assert.equal(JSON.stringify(root).includes('dep'), false, 'not in the root: the mount point hides it');
    const checked = await checkImage(new Uint8Array(await (await exported(k)).arrayBuffer()));
    assert.deepEqual(checked.local.sort(), ['/root/project/node_modules', '/root/project/pkg/a/node_modules']);

    const k2 = await booted();
    await mountImage(k2, await exported(k));
    await mount(k2, dir, ['node_modules', '**/node_modules']);
    assert.deepEqual(await names(k2, '/root/project/node_modules'), ['dep', 'main', 'same.js']);
    assert.equal(await text(k2, '/root/project/node_modules/main'), 'box');
    assert.deepEqual(await call(() => k2.readFile('/root/project/node_modules/dep/big.bin')), big);
    const inode = (p: string) => call(() => k2.vfs.resolveInode(k2.hostCtx, k2.vfs.root, p, false, null));
    const a = await inode('/root/project/node_modules/dep/index.js');
    assert.equal(a, await inode('/root/project/node_modules/same.js'), 'a hard link stays one');
    assert.equal(a.nlink, 2);
    // Not on the storage: put back when its parent is read.
    const x = await inode('/root/project/pkg/a/node_modules/x');
    assert.equal(x.mode & 0o777, 0o600);
    assert.equal(await text(k2, '/root/project/pkg/a/node_modules/x'), 'deep');
    // Nothing of it on the disk.
    assert.deepEqual(fs.readdirSync(path.join(dir, 'node_modules')), ['old']);
    assert.equal(fs.existsSync(path.join(dir, 'pkg/a/node_modules')), false);
    // Taken once: a later mkdir makes an empty one (npm ci removes and makes it again).
    await call(() => k2.vfs.unlink(k2.hostCtx, k2.hostCred, k2.vfs.root, '/root/project/pkg/a/node_modules/x', null));
    await call(() => k2.vfs.rmdir(k2.hostCtx, k2.hostCred, k2.vfs.root, '/root/project/pkg/a/node_modules', null));
    await call(() => k2.vfs.mkdir(k2.hostCtx, k2.hostCred, k2.vfs.root, '/root/project/pkg/a/node_modules', 0o755, null));
    assert.deepEqual(await names(k2, '/root/project/pkg/a/node_modules'), []);
  });

  it('is carried on by a box that has not mounted the storage, and not taken by one that does not keep it in memory', async () => {
    const dir = tempDir(project);
    const k = await installed(dir);
    const k2 = await booted();
    await mountImage(k2, await exported(k));
    // Mounted without `local`: the disk's node_modules shows, and what was saved waits.
    await mount(k2, dir);
    assert.deepEqual(await names(k2, '/root/project/node_modules'), ['old']);
    const k3 = await booted();
    await mountImage(k3, await exported(k2));
    await mount(k3, dir, ['**/node_modules']);
    assert.deepEqual(await names(k3, '/root/project/node_modules'), ['dep', 'main', 'same.js']);
    assert.deepEqual(await call(() => k3.readFile('/root/project/node_modules/dep/big.bin')), big);
    assert.equal(await text(k3, '/root/project/pkg/a/node_modules/x'), 'deep');
  });

  it('writes the contents as they were when the export began; a change meanwhile copies the file, and the copy is given back after', async () => {
    const dir = tempDir(project);
    const k = await installed(dir);
    const mem = storage(k).localFs!;
    const own = mem.usedBytes;
    assert.equal(own, big.length + 3 + 4);
    const writing = new Snapshots(k).export(null);
    // While the export runs: append to the big file through a descriptor.
    const f = await call(() => k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/root/project/node_modules/dep/big.bin', A.O_WRONLY | A.O_APPEND, 0, null));
    f.ref();
    await f.write(null, new Uint8Array(10));
    await f.unref();
    assert.equal(mem.retained, big.length, 'the old contents, held by the export, are charged');
    const { blob } = await writing;
    assert.equal(mem.retained, 0);
    assert.equal(mem.usedBytes, own + 10);
    const k2 = await booted();
    await mountImage(k2, blob);
    await mount(k2, dir, ['node_modules']);
    assert.deepEqual(await call(() => k2.readFile('/root/project/node_modules/dep/big.bin')), big);
    // After the export, writing does not copy.
    const file = (await call(() => k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/root/project/node_modules/dep/index.js', false, null))) as MemFile;
    const before = file.peek().data;
    await call(() => k.writeFile('/root/project/node_modules/dep/index.js', 'box2'));
    assert.equal(mem.retained, 0);
    assert.notEqual(before, null);
  });

  it('is checked like the rest of the index', async () => {
    const dir = tempDir(project);
    const k = await installed(dir);
    const { local } = await openImage(new BlobSource(await exported(k)));
    const tree = local!['/root/project/node_modules'];
    const layer = async (index: Record<string, unknown>): Promise<Blob> => {
      // A layer written by hand: an empty content stream, this index.
      const { encodeImage } = await import('../../src/kernel/fs/image.ts');
      return (await encodeImage({ n: '', m: 0o40755, t: 0, c: [] }, [], { lower: [{ id: '0'.repeat(16), sha256: '0'.repeat(64) }], local: index as never })).blob;
    };
    const bad = [
      { 'root/project/node_modules': { ...tree, c: [] } },
      { '/root/../node_modules': { ...tree, c: [] } },
      { '/root/project/node_modules': { ...tree, c: [{ n: 'gone', w: 1 }] } },
      { '/root/project/node_modules': { ...tree, c: [{ n: 'f', m: 0o100644, t: 0, s: 1, o: 0 }] } },
      { '/root/project/node_modules': { ...tree, c: [{ n: 'f', m: 0o100644, t: 0, s: 1, o: 0, b: 0 }] } },
    ];
    for (const index of bad) await assert.rejects(openImage(new BlobSource(await layer(index))), /not a valid h5img image/);
    await openImage(new BlobSource(await layer({ '/root/project/node_modules': { ...tree, c: [] } })));
  });
});
