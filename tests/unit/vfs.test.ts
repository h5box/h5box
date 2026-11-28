import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { pathToString } from '../../src/kernel/fs/file.ts';
import { MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { rootCred, type Cred } from '../../src/kernel/task.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices in this test');
  },
  openFifo: () => {
    throw new Error('no fifos in this test');
  },
};

function setup() {
  const vfs = new Vfs(new MemFs(host));
  const ctx = vfs.rootContext();
  const root = rootCred();
  const at = (path: string, follow = true): string => pathToString(vfs.walk(ctx, vfs.root, path, follow, null).path);
  const mkdir = (path: string, cred: Cred = root): void => void vfs.mkdir(ctx, cred, vfs.root, path, 0o755, null);
  const write = async (path: string, text: string, cred: Cred = root): Promise<void> => {
    const f = await vfs.open(ctx, cred, vfs.root, path, A.O_WRONLY | A.O_CREAT | A.O_TRUNC, 0o644, null);
    f.ref();
    await f.write(null, new TextEncoder().encode(text));
    f.unref();
  };
  const read = async (path: string, cred: Cred = root): Promise<string> => {
    const f = await vfs.open(ctx, cred, vfs.root, path, A.O_RDONLY, 0, null);
    f.ref();
    const data = await f.read(null, 1 << 16);
    f.unref();
    return new TextDecoder().decode(data);
  };
  return { vfs, ctx, root, at, mkdir, write, read };
}

describe('virtual filesystem', () => {
  it('normalises paths lexically, including "." and ".." at the root', () => {
    const { at, mkdir } = setup();
    mkdir('/a');
    mkdir('/a/b');
    assert.equal(at('/a/b'), '/a/b');
    assert.equal(at('/a/./b/../b/'), '/a/b');
    assert.equal(at('/../../a'), '/a');
    assert.equal(at('//a///b'), '/a/b');
    assert.throws(() => at('/a/missing/..'), /ENOENT/);
    assert.throws(() => at(''), /ENOENT/);
  });

  it('follows symlinks, relative and absolute, and detects loops', async () => {
    const { vfs, ctx, root, at, mkdir, write, read } = setup();
    mkdir('/data');
    mkdir('/data/real');
    await write('/data/real/file', 'content');
    vfs.symlink(ctx, root, 'real', vfs.root, '/data/rel', null);
    vfs.symlink(ctx, root, '/data/real/file', vfs.root, '/abs', null);
    vfs.symlink(ctx, root, '../data', vfs.root, '/data/up', null);
    assert.equal(at('/data/rel/file'), '/data/real/file');
    assert.equal(at('/abs'), '/data/real/file');
    assert.equal(at('/abs', false), '/abs', 'the final symlink is not followed on request');
    assert.equal(at('/data/up/real'), '/data/real');
    assert.equal(await read('/data/rel/../real/file'), 'content', '".." applies to the link target');
    vfs.symlink(ctx, root, 'loop2', vfs.root, '/loop1', null);
    vfs.symlink(ctx, root, 'loop1', vfs.root, '/loop2', null);
    assert.throws(() => at('/loop1'), /ELOOP/);
    assert.throws(() => at('/abs/'), /ENOTDIR/, 'a trailing slash requires a directory');
  });

  it('creates through a dangling symlink', async () => {
    const { vfs, ctx, root, write, read } = setup();
    vfs.symlink(ctx, root, 'target.txt', vfs.root, '/link', null);
    await write('/link', 'via link');
    assert.equal(await read('/target.txt'), 'via link');
  });

  it('crosses mount points in both directions', async () => {
    const { vfs, at, mkdir, write, read } = setup();
    mkdir('/mnt');
    mkdir('/mnt/hidden');
    vfs.mount('/mnt', new MemFs(host));
    assert.throws(() => at('/mnt/hidden'), /ENOENT/, 'the mounted filesystem covers the directory');
    await write('/mnt/inside', 'on the mount');
    assert.equal(await read('/mnt/inside'), 'on the mount');
    assert.equal(at('/mnt/..'), '/');
    assert.throws(() => vfs.rmdir(vfs.rootContext(), rootCred(), vfs.root, '/mnt', null), /EBUSY/);
    mkdir('/other');
    assert.throws(
      () => vfs.rename(vfs.rootContext(), rootCred(), vfs.root, '/mnt/inside', vfs.root, '/other/x', 0, null),
      /EXDEV/,
    );
  });

  it('renames atomically and refuses impossible moves', async () => {
    const { vfs, ctx, root, mkdir, write, read } = setup();
    mkdir('/d');
    mkdir('/d/sub');
    await write('/d/a', 'A');
    await write('/d/b', 'B');
    vfs.rename(ctx, root, vfs.root, '/d/a', vfs.root, '/d/b', 0, null);
    assert.equal(await read('/d/b'), 'A', 'the destination is replaced');
    assert.throws(() => vfs.rename(ctx, root, vfs.root, '/d', vfs.root, '/d/sub/d', 0, null), /EINVAL/);
    assert.throws(() => vfs.rename(ctx, root, vfs.root, '/d/b', vfs.root, '/d/sub', 0, null), /EISDIR/);
    await write('/d/c', 'C');
    assert.throws(
      () => vfs.rename(ctx, root, vfs.root, '/d/c', vfs.root, '/d/b', A.RENAME_NOREPLACE, null),
      /EEXIST/,
    );
    // Two names of one file, and a name onto itself: replaced with nothing, as Linux has it (renameat2 on ext4, 6.18):
    // EEXIST, where a plain rename leaves both names as they are.
    vfs.link(ctx, root, vfs.root, '/d/c', vfs.root, '/d/c2', false, null);
    for (const to of ['/d/c2', '/d/c']) assert.throws(() => vfs.rename(ctx, root, vfs.root, '/d/c', vfs.root, to, A.RENAME_NOREPLACE, null), /EEXIST/, to);
    vfs.rename(ctx, root, vfs.root, '/d/c', vfs.root, '/d/c2', 0, null);
    assert.deepEqual([await read('/d/c'), await read('/d/c2')], ['C', 'C']);
  });

  it('enforces permissions for unprivileged users', async () => {
    const { vfs, ctx, root, mkdir, write, read } = setup();
    const user: Cred = { uid: 1000, euid: 1000, suid: 1000, gid: 1000, egid: 1000, sgid: 1000, groups: [1000] };
    mkdir('/private');
    await write('/private/secret', 'root only');
    vfs.chmod(vfs.resolveInode(ctx, vfs.root, '/private/secret', true, null), root, 0o600, null);
    await assert.rejects(() => read('/private/secret', user), /EACCES/);
    await assert.rejects(() => write('/private/new', 'x', user), /EACCES/);
    assert.throws(() => vfs.unlink(ctx, user, vfs.root, '/private/secret', null), /EACCES/);
    assert.throws(() => vfs.chmod(vfs.resolveInode(ctx, vfs.root, '/private/secret', true, null), user, 0o644, null), /EPERM/);
    mkdir('/tmp');
    vfs.chmod(vfs.resolveInode(ctx, vfs.root, '/tmp', true, null), root, 0o1777, null);
    await write('/tmp/mine', 'user data', user);
    assert.equal(await read('/tmp/mine', user), 'user data');
    assert.equal(vfs.resolveInode(ctx, vfs.root, '/tmp/mine', true, null).uid, 1000);
  });

  it('keeps hard links and open files alive after unlink', async () => {
    const { vfs, ctx, root, write, read } = setup();
    await write('/orig', 'shared');
    vfs.link(ctx, root, vfs.root, '/orig', vfs.root, '/alias', false, null);
    const open = await vfs.open(ctx, root, vfs.root, '/orig', A.O_RDONLY, 0, null);
    open.ref();
    vfs.unlink(ctx, root, vfs.root, '/orig', null);
    assert.equal(await read('/alias'), 'shared');
    vfs.unlink(ctx, root, vfs.root, '/alias', null);
    assert.equal(new TextDecoder().decode(await open.read(null, 100)), 'shared', 'an open file outlives its name');
    open.unref();
  });

  it('refuses creating or moving entries into an unlinked directory', async () => {
    const { vfs, ctx, root, mkdir, write } = setup();
    mkdir('/gone');
    await write('/src', 'data');
    const gone = vfs.walk(ctx, vfs.root, '/gone', true, null).path;
    vfs.rmdir(ctx, root, vfs.root, '/gone', null);
    assert.throws(() => vfs.mkdir(ctx, root, gone, 'sub', 0o755, null), /ENOENT/);
    await assert.rejects(() => vfs.open(ctx, root, gone, 'f', A.O_WRONLY | A.O_CREAT, 0o644, null), /ENOENT/);
    assert.throws(() => vfs.symlink(ctx, root, 'x', gone, 'l', null), /ENOENT/);
    assert.throws(() => vfs.link(ctx, root, vfs.root, '/src', gone, 'h', false, null), /ENOENT/);
    assert.throws(() => vfs.rename(ctx, root, vfs.root, '/src', gone, 'm', 0, null), /ENOENT/);
  });
});
