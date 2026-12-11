// A directory of the host as external storage (src/node/hostdir.ts) does not lead out of itself: the driver follows
// no link of the host at any level of any path (open, list, create, mkdir, remove, replace, move, blob), a FIFO or a
// device is not opened, the box sees the host's links as links (followed by the kernel in its own tree), and a rename
// the host refuses leaves the box's tree as the host has it (docs/security/kernel-review.md K1). A file replaced where
// the host's file system keeps no owner (or not this one) is written all the same.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { after, before, describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { ExtFs, takeStorageWork, type ExtDriver } from '../../src/kernel/fs/extfs.ts';
import { MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { hostDirDriver } from '../../src/node/hostdir.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices here');
  },
  openFifo: () => {
    throw new Error('no fifos here');
  },
};

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);
const code = (name: string) => (err: unknown): boolean => (err as { message?: string })?.message?.split(':')[0] === name;

/** The host's tree under `dir`: names, with a link's target and a file's contents. */
function tree(dir: string, rel = '', out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const p = join(dir, r);
    const s = lstatSync(p);
    out[r] = s.isSymbolicLink() ? `-> ${readlinkSync(p)}` : s.isDirectory() ? '/' : s.isFile() ? readFileSync(p, 'utf8') : '?';
    if (s.isDirectory()) tree(dir, r, out);
  }
  return out;
}

async function setup(root: string, readOnly = false) {
  const vfs = new Vfs(new MemFs(host));
  const ctx = vfs.rootContext();
  const cred = rootCred();
  vfs.mkdir(ctx, cred, vfs.root, '/mnt', 0o755, null);
  const fs = await ExtFs.mount(hostDirDriver(root, readOnly));
  fs.log = () => {};
  vfs.mount('/mnt', fs, { source: 'test', fstype: fs.fstype });
  const settle = async (change: () => unknown): Promise<void> => {
    takeStorageWork();
    change();
    await takeStorageWork();
  };
  const read = async (path: string): Promise<string> => {
    const f = (await vfs.open(ctx, cred, vfs.root, path, A.O_RDONLY, 0, null)).ref();
    try {
      return str(await f.read(null, 1 << 20));
    } finally {
      f.unref();
    }
  };
  const write = async (path: string, data: string): Promise<void> => {
    const f = (await vfs.open(ctx, cred, vfs.root, path, A.O_WRONLY | A.O_CREAT | A.O_TRUNC, 0o644, null)).ref();
    try {
      await f.write(null, text(data));
    } finally {
      f.unref();
    }
    await fs.drain();
  };
  return {
    vfs,
    fs,
    read,
    write,
    rename: (a: string, b: string) => settle(() => vfs.rename(ctx, cred, vfs.root, a, vfs.root, b, 0, null)),
    mkdir: (p: string) => settle(() => vfs.mkdir(ctx, cred, vfs.root, p, 0o755, null)),
    unlink: (p: string) => settle(() => vfs.unlink(ctx, cred, vfs.root, p, null)),
    readlink: (p: string) => vfs.readlink(ctx, vfs.root, p, null),
    ls: (p: string) => vfs.resolveInode(ctx, vfs.root, p, true, null).readdir(null).map((e) => e.name).filter((n) => n !== '.' && n !== '..').sort(),
  };
}

describe('a directory of the host does not lead out of itself (node/hostdir.ts)', () => {
  let base: string;
  let root: string;
  let outside: string;
  let n = 0;
  before(() => {
    base = mkdtempSync(join(tmpdir(), 'h5box-hostdir-'));
  });
  after(() => rmSync(base, { recursive: true, force: true }));
  /** A fresh mount directory with `evil -> ../outside-N`, beside a directory outside it with a secret. */
  const fresh = (): void => {
    n++;
    root = join(base, `mnt-${n}`);
    outside = join(base, `outside-${n}`);
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET OUTSIDE THE MOUNT\n');
    symlinkSync(`../outside-${n}`, join(root, 'evil'));
  };

  it('a rename onto a link the box did not know of fails, the tree is the host\'s again, and nothing outside is read or written', async () => {
    fresh();
    const t = await setup(root);
    await t.mkdir('/mnt/real');
    await t.write('/mnt/real/secret.txt', 'placeholder');
    await assert.rejects(t.rename('/mnt/real', '/mnt/evil'));
    assert.deepEqual(t.ls('/mnt'), ['evil', 'real']);
    await assert.rejects(t.read('/mnt/evil/secret.txt'));
    await assert.rejects(t.write('/mnt/evil/secret.txt', 'OVERWRITTEN-BY-BOX'));
    await assert.rejects(t.write('/mnt/evil/planted.txt', 'planted-by-box'));
    assert.equal(await t.read('/mnt/real/secret.txt'), 'placeholder');
    // Made on the host after the box read the tree: the host refuses the move (EEXIST), the box's tree follows the host.
    mkdirSync(join(root, 'late'));
    symlinkSync(`../outside-${n}`, join(root, 'late-link'));
    await assert.rejects(t.rename('/mnt/real', '/mnt/late'), code('EEXIST'));
    // The link is the box's to see since (a directory onto it: ENOTDIR).
    await assert.rejects(t.rename('/mnt/real', '/mnt/late-link'), code('ENOTDIR'));
    assert.deepEqual(t.ls('/mnt'), ['evil', 'late', 'late-link', 'real']);
    assert.equal(t.readlink('/mnt/late-link'), `../outside-${n}`);
    assert.deepEqual(t.ls('/mnt/late'), []);
    assert.equal(await t.read('/mnt/real/secret.txt'), 'placeholder');
    await assert.rejects(t.read('/mnt/late-link/secret.txt'));
    assert.deepEqual(tree(outside), { 'secret.txt': 'TOP SECRET OUTSIDE THE MOUNT\n' });
    assert.deepEqual(tree(root), { evil: `-> ../outside-${n}`, late: '/', 'late-link': `-> ../outside-${n}`, real: '/', 'real/secret.txt': 'placeholder' });
  });

  it("the host's links are links in the box: readlink gives the target, the kernel follows those inside, unlink and rename take the link itself", async () => {
    fresh();
    mkdirSync(join(root, 'data'));
    writeFileSync(join(root, 'data/a.txt'), 'inside\n');
    symlinkSync('data/a.txt', join(root, 'rel'));
    symlinkSync('data', join(root, 'reldir'));
    // A venv's interpreter: an absolute link out of the directory.
    mkdirSync(join(root, '.venv/bin'), { recursive: true });
    symlinkSync(join(outside, 'secret.txt'), join(root, '.venv/bin/python3'));
    const t = await setup(root);
    assert.deepEqual(t.ls('/mnt'), ['.venv', 'data', 'evil', 'rel', 'reldir']);
    assert.equal(t.readlink('/mnt/rel'), 'data/a.txt');
    assert.equal(t.readlink('/mnt/evil'), `../outside-${n}`);
    assert.equal(await t.read('/mnt/rel'), 'inside\n');
    assert.equal(await t.read('/mnt/reldir/a.txt'), 'inside\n');
    // The kernel follows the others in the box's tree, where there is nothing of the host's outside.
    await assert.rejects(t.read('/mnt/.venv/bin/python3'), code('ENOENT'));
    await assert.rejects(t.read('/mnt/evil/secret.txt'), code('ENOENT'));
    // Replacing the venv's link puts a file of the mount in its place; the host's file outside stays.
    await t.write('/mnt/.venv/bin/tmp', '#!/bin/sh\necho owned by the box\n');
    await t.rename('/mnt/.venv/bin/tmp', '/mnt/.venv/bin/python3');
    assert.equal(readFileSync(join(root, '.venv/bin/python3'), 'utf8'), '#!/bin/sh\necho owned by the box\n');
    await t.rename('/mnt/rel', '/mnt/moved');
    await t.unlink('/mnt/evil');
    assert.equal(await t.read('/mnt/moved'), 'inside\n');
    assert.deepEqual(tree(outside), { 'secret.txt': 'TOP SECRET OUTSIDE THE MOUNT\n' });
    assert.deepEqual(tree(root), {
      '.venv': '/',
      '.venv/bin': '/',
      '.venv/bin/python3': '#!/bin/sh\necho owned by the box\n',
      data: '/',
      'data/a.txt': 'inside\n',
      moved: '-> data/a.txt',
      reldir: '-> data',
    });
  });

  it("a file's Blob is what was checked: a rename onto the host's link afterwards does not make it read outside", async () => {
    fresh();
    mkdirSync(join(root, 'd'));
    // The same size and time as the secret, which Node would compare had it read the Blob by its path later.
    writeFileSync(join(root, 'd', 'secret.txt'), 'innocent file inside mount!!\n');
    const when = new Date(1_700_000_000_000);
    for (const f of [join(root, 'd', 'secret.txt'), join(outside, 'secret.txt')]) utimesSync(f, when, when);
    const d = hostDirDriver(root);
    const blob = await d.blob(['d', 'secret.txt']);
    await d.move(['d'], ['d2']);
    await d.move(['evil'], ['d']);
    assert.equal(await blob.text(), 'innocent file inside mount!!\n');
  });

  it("a large file's Blob is read when it is read, and then only if it is still the file that was checked", async () => {
    fresh();
    mkdirSync(join(root, 'd'));
    // Sparse, 65 MiB, over what is read at once: the same size outside, with a time of its own (the box sets none).
    const size = 65 << 20;
    for (const [f, head] of [[join(root, 'd', 'big.bin'), 'INSIDE'], [join(outside, 'big.bin'), 'OUTSIDE']]) {
      writeFileSync(f, head);
      truncateSync(f, size);
    }
    const past = new Date(1_600_000_000_000);
    utimesSync(join(outside, 'big.bin'), past, past);
    const d = hostDirDriver(root);
    const blob = await d.blob(['d', 'big.bin']);
    assert.equal(blob.size, size);
    assert.equal(await blob.slice(0, 6).text(), 'INSIDE');
    const again = await d.blob(['d', 'big.bin']);
    await d.move(['d'], ['d2']);
    await d.move(['evil'], ['d']);
    const read = await again.slice(0, 7).text().catch((err: Error) => err.name);
    assert.notEqual(read, 'OUTSIDE');
  });

  it('the driver follows no link, at any level, in any call; a FIFO is not opened', async () => {
    fresh();
    writeFileSync(join(root, 'file.txt'), 'mine');
    symlinkSync(join(outside, 'secret.txt'), join(root, 'flink'));
    execFileSync('mkfifo', [join(root, 'fifo')]);
    const d: ExtDriver = hostDirDriver(root);
    const through = ['evil', 'secret.txt'];
    const refused: [string, () => Promise<unknown>][] = [
      ['open through', () => d.open(through)],
      ['open the link', () => d.open(['flink'])],
      ['open a FIFO', () => d.open(['fifo'])],
      ['list through', () => d.list(['evil'])],
      ['create through', () => d.create(['evil', 'planted.txt'])],
      ['create on the link', () => d.create(['flink'])],
      ['mkdir through', () => d.mkdir(['evil', 'dir'])],
      ['remove through', () => d.remove(through, false)],
      ['remove recursive through', () => d.remove(through, true)],
      ['replace through', () => d.replace!(through, text('x'))],
      ['replace the link', () => d.replace!(['flink'], text('x'))],
      ['move out through', () => d.move(through, ['got.txt'])],
      ['move in through', () => d.move(['file.txt'], ['evil', 'file.txt'])],
      ['blob through', () => d.blob(through)],
      ['blob the link', () => d.blob(['flink'])],
    ];
    for (const [what, call] of refused) await assert.rejects(call(), (err: unknown) => typeof (err as { errno?: unknown }).errno === 'number', what);
    assert.deepEqual(
      (await d.list([])).map((e) => [e.name, e.dir, e.link ?? null]).sort(),
      [['evil', false, `../outside-${n}`], ['file.txt', false, null], ['flink', false, join(outside, 'secret.txt')]],
    );
    // The links themselves go (no follow): what they point at stays.
    await d.remove(['flink'], false);
    await d.remove(['evil'], true);
    assert.deepEqual(tree(outside), { 'secret.txt': 'TOP SECRET OUTSIDE THE MOUNT\n' });
    assert.deepEqual(readdirSync(root).sort(), ['fifo', 'file.txt']);
    assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'mine');
  });

  it('a read-only one refuses every change itself, whatever the kernel thinks of the mount (K4)', async () => {
    fresh();
    writeFileSync(join(root, 'a.txt'), 'A\n');
    mkdirSync(join(root, 'd'));
    const before = tree(root);
    const t = await setup(root, true);
    // What a remount in the box used to do: the kernel's flag says writable.
    t.fs.readOnly = false;
    // Through the kernel (unlink, rename, mkdir, rmdir, create, write), then the driver's own calls.
    for (const attempt of [
      () => t.unlink('/mnt/a.txt'),
      () => t.rename('/mnt/a.txt', '/mnt/b.txt'),
      () => t.mkdir('/mnt/new'),
      () => t.unlink('/mnt/d'),
      () => t.write('/mnt/new.txt', 'x'),
      () => t.write('/mnt/a.txt', 'changed'),
    ]) {
      await attempt().catch(() => {});
    }
    for (const [what, call] of [
      ['create', (d: ExtDriver) => d.create(['x'])],
      ['mkdir', (d: ExtDriver) => d.mkdir(['x'])],
      ['remove', (d: ExtDriver) => d.remove(['a.txt'], false)],
      ['move', (d: ExtDriver) => d.move(['a.txt'], ['b.txt'])],
      ['replace', (d: ExtDriver) => d.replace!(['a.txt'], text('B'))],
      ['write', async (d: ExtDriver) => (await d.open(['a.txt'])).write(0, text('B'))],
      ['truncate', async (d: ExtDriver) => (await d.open(['a.txt'])).truncate(0)],
    ] as const) {
      await assert.rejects(async () => call(t.fs.driver), code('EROFS'), what);
    }
    assert.deepEqual(tree(root), before);
  });
});

describe("replace() and the file's owner (node/hostdir.ts)", () => {
  it('writes the file where the host may not set its owner (fchown: EPERM, EINVAL, ENOSYS, ENOTSUP, EOPNOTSUPP), not on another error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-hostdir-owner-'));
    const fchownSync = fs.fchownSync;
    // hostdir.ts's import of fchownSync is node:fs's, which syncBuiltinESMExports() points at what fs has now.
    const failing = (code: string) => {
      fs.fchownSync = () => {
        throw Object.assign(new Error(`${code}: fchown`), { code });
      };
      syncBuiltinESMExports();
    };
    try {
      writeFileSync(join(dir, 'f'), 'old');
      const d = hostDirDriver(dir);
      for (const code of ['EPERM', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']) {
        failing(code);
        await d.replace!(['f'], text(code));
        assert.equal(readFileSync(join(dir, 'f'), 'utf8'), code);
      }
      failing('EIO');
      await assert.rejects(async () => d.replace!(['f'], text('x')), code('EIO'));
      assert.deepEqual(readdirSync(dir), ['f'], 'the new file taken away');
      assert.equal(readFileSync(join(dir, 'f'), 'utf8'), 'EOPNOTSUPP');
    } finally {
      fs.fchownSync = fchownSync;
      syncBuiltinESMExports();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
