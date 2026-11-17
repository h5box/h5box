// The pieces of resource limits that need no running program
// (docs/limits.md): file data charged to memory filesystems and the box's
// quota, the memory a process holds, and what the agent tools tell a model.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { E } from '../../src/shared/errno.ts';
import { MemFs, type FsHost, type FsQuota, type MemFile } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { Mm } from '../../src/kernel/mm.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { limitNote } from '../../src/agent/toolkit.ts';

function setup(fsLimit: number) {
  const quota: FsQuota & { full: number } = {
    fsLimit,
    fsUsed: 0,
    full: 0,
    fsFull() {
      this.full++;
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
  const open = async (path: string, flags = A.O_WRONLY | A.O_CREAT) => {
    const f = await vfs.open(ctx, rootCred(), vfs.root, path, flags, 0o644, null);
    f.ref();
    return f;
  };
  return { quota, fs, vfs, ctx, open };
}

describe('file data and the quota', () => {
  it('cuts a write short at the limit, then fails with ENOSPC, and says so', async () => {
    const { quota, fs, open } = setup(10000);
    const f = await open('/a');
    assert.equal(await f.write(null, new Uint8Array(6000)), 6000);
    assert.equal(await f.write(null, new Uint8Array(6000)), 4000);
    assert.throws(() => f.write(null, new Uint8Array(1)), { errno: E.NOSPC } as never);
    assert.equal(quota.full, 1);
    assert.equal(quota.fsUsed, 10000);
    // Overwriting what is there needs no room.
    assert.equal(f.pwrite(new Uint8Array(100), 0), 100);
    const st = fs.statfs();
    assert.equal(st.bavail, 0);
    assert.equal(st.blocks, Math.ceil(10000 / 4096));
  });

  it('gives the room back when the last name goes, or the file shrinks', async () => {
    const { quota, vfs, ctx, open } = setup(1 << 20);
    const f = await open('/a');
    await f.write(null, new Uint8Array(5000));
    f.truncate(1000);
    assert.equal(quota.fsUsed, 1000);
    vfs.link(ctx, rootCred(), vfs.root, '/a', vfs.root, '/b', false, null);
    vfs.unlink(ctx, rootCred(), vfs.root, '/a', null);
    assert.equal(quota.fsUsed, 1000, 'one name is left');
    vfs.unlink(ctx, rootCred(), vfs.root, '/b', null);
    assert.equal(quota.fsUsed, 0);
  });

  it("charges an image's file only once it changes, then in full", async () => {
    const { quota, fs, open } = setup(1 << 20);
    const inode = fs.root.create('img', 0o644, rootCred()) as MemFile;
    inode.setLazy(3000, () => new Uint8Array(3000).fill(7));
    await inode.load();
    assert.equal(quota.fsUsed, 0);
    const f = await open('/img', A.O_WRONLY);
    f.pwrite(new Uint8Array([1]), 10);
    assert.equal(quota.fsUsed, 3000);
  });

  it('holds a tmpfs to its own size too', async () => {
    const { fs, open } = setup(Infinity);
    fs.capacityBytes = 8192;
    const f = await open('/a');
    assert.equal(await f.write(null, new Uint8Array(10000)), 8192);
  });
});

describe('memory a process holds', () => {
  it('is its image and the highest page handed out; the limit hook can refuse growth', () => {
    const memory = new WebAssembly.Memory({ initial: 2, maximum: 64, shared: true });
    const mm = new Mm(memory, 2 * 65536, 64 * 65536);
    const asked: number[] = [];
    mm.limit = (bytes) => {
      asked.push(bytes);
      if (bytes > 2 * 65536 + 8 * A.PAGE_SIZE) throw Object.assign(new Error('ENOMEM'), { errno: E.NOMEM });
    };
    assert.equal(mm.usedBytes, 2 * 65536);
    const a = mm.mmap(0, 4 * A.PAGE_SIZE, 0, A.MAP_PRIVATE | A.MAP_ANONYMOUS, null, 0);
    assert.equal(mm.usedBytes, 2 * 65536 + 4 * A.PAGE_SIZE);
    mm.munmap(a, 4 * A.PAGE_SIZE);
    // Unmapped pages stay held (the memory never shrinks), and are handed out again without asking.
    mm.mmap(0, 4 * A.PAGE_SIZE, 0, A.MAP_PRIVATE | A.MAP_ANONYMOUS, null, 0);
    assert.equal(mm.usedBytes, 2 * 65536 + 4 * A.PAGE_SIZE);
    assert.equal(asked.length, 1);
    assert.throws(() => mm.mmap(0, 8 * A.PAGE_SIZE, 0, A.MAP_PRIVATE | A.MAP_ANONYMOUS, null, 0), /ENOMEM/);
    assert.equal(mm.usedBytes, 2 * 65536 + 4 * A.PAGE_SIZE, 'a refused mapping changes nothing');
  });
});

describe('what the agent tools say', () => {
  it('names the limit, its size, and what failed', () => {
    assert.equal(limitNote({ kind: 'cpu', scope: 'command', limit: 2500, count: 1 }), 'The command was killed: it used more CPU time than its limit of 2.5 s.');
    assert.equal(
      limitNote({ kind: 'memory', scope: 'box', limit: 2 * 1024 ** 3, count: 3 }),
      "The command reached the box's memory limit of 2 GiB: memory allocations failed with ENOMEM (3 times).",
    );
    assert.equal(
      limitNote({ kind: 'tasks', scope: 'command', limit: 16, count: 1 }),
      'The command reached its limit of 16 processes and threads: starting more failed with EAGAIN.',
    );
    assert.match(limitNote({ kind: 'fs', scope: 'box', limit: 64 << 20, count: 2 }), /64 MiB was reached: writes failed with ENOSPC/);
  });
});
