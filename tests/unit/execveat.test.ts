// Kernel-level unit tests for execveat(2) empty-path & O_CLOEXEC #! semantics and close_range(2) external storage settling.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ExtFs, type ExtDriver, type ExtEntry, type ExtHandle } from '../../src/kernel/fs/extfs.ts';
import { Process, Task, rootCred } from '../../src/kernel/task.ts';
import { createKernel } from '../../src/node/index.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';

function makeTask(k: ReturnType<typeof createKernel>, pid: number) {
  const proc = new Process(pid, k.vfs.rootContext(), rootCred());
  proc.parent = k.init;
  k.init.children.add(proc);
  k.procs.set(pid, proc);
  const task = new Task(pid, proc);
  proc.threads.set(pid, task);
  k.tasks.set(pid, task);
  return { proc, task };
}

function fakeExtDriver(onClose: () => Promise<void>): ExtDriver {
  const files = new Map<string, Uint8Array>([['f', new Uint8Array([1, 2, 3])]]);
  return {
    fstype: 'fake',
    readOnly: false,
    movesDirectories: false,
    async list(path: string[]): Promise<ExtEntry[]> {
      if (path.length !== 0) return [];
      return [...files.entries()].map(([name, data]) => ({ name, dir: false, size: data.byteLength, mtime: 1000 }));
    },
    async open(path: string[]): Promise<ExtHandle> {
      const name = path[0];
      let data = files.get(name) ?? new Uint8Array(0);
      let dirty = false;
      return {
        read(pos, len) {
          return data.subarray(pos, pos + len);
        },
        write(pos, chunk) {
          const end = Math.max(data.byteLength, pos + chunk.byteLength);
          const next = new Uint8Array(end);
          next.set(data);
          next.set(chunk, pos);
          data = next;
          dirty = true;
          files.set(name, data);
        },
        truncate(size) {
          data = data.slice(0, size);
          dirty = true;
          files.set(name, data);
        },
        size() {
          return data.byteLength;
        },
        busy() {
          return dirty;
        },
        flush() {
          dirty = false;
        },
        close: onClose,
      };
    },
    async create() {},
    async mkdir() {},
    async remove() {},
    async move() {},
    async usage() {
      return { total: 1024 * 1024, free: 1024 * 1024 };
    },
    async blob(path: string[]) {
      return new Blob([(files.get(path[0]) ?? new Uint8Array(0)).slice()]);
    },
    close() {},
  };
}

describe('execveat(2) empty path and O_CLOEXEC script checks', () => {
  it('returns ENOENT for empty pathname without AT_EMPTY_PATH regardless of dirfd or invalid flags', async () => {
    const k = createKernel();
    try {
      const { proc, task } = makeTask(k, 10);
      k.writeFile('/regular', 'hello', 0o755);
      const f = await k.vfs.open(proc.fs, proc.cred, k.vfs.root, '/regular', A.O_RDONLY, 0, task);
      const regFd = proc.fds.alloc(f, false);

      await assert.rejects(
        () => k.exec(task, '', ['x'], [], 999, 0),
        (err: unknown) => err instanceof KError && err.errno === E.NOENT,
      );
      await assert.rejects(
        () => k.exec(task, '', ['x'], [], regFd, 0),
        (err: unknown) => err instanceof KError && err.errno === E.NOENT,
      );
      await assert.rejects(
        () => k.exec(task, '', ['x'], [], 999, 0x10000),
        (err: unknown) => err instanceof KError && err.errno === E.NOENT,
      );
      await assert.rejects(
        () => k.exec(task, '/regular', ['x'], [], A.AT_FDCWD, 0x10000),
        (err: unknown) => err instanceof KError && err.errno === E.INVAL,
      );
    } finally {
      k.stop();
    }
  });

  it('rejects execveat(AT_EMPTY_PATH) on a #! script opened with O_CLOEXEC with ENOENT', async () => {
    const k = createKernel();
    try {
      const { proc, task } = makeTask(k, 11);
      // Put a non-executable-format interpreter at /bin/sh so following #! yields ENOEXEC (distinct from ENOENT).
      k.mkdirp('/bin');
      k.writeFile('/bin/sh', 'not-a-wasm-binary', 0o755);
      k.writeFile('/script.sh', '#!/bin/sh\necho hi\n', 0o755);
      const f = await k.vfs.open(proc.fs, proc.cred, k.vfs.root, '/script.sh', A.O_RDONLY, 0, task);
      const cloFd = proc.fds.alloc(f, true);
      const openFd = proc.fds.alloc(f, false);

      await assert.rejects(
        () => k.exec(task, '', ['script.sh'], [], cloFd, A.AT_EMPTY_PATH),
        (err: unknown) => err instanceof KError && err.errno === E.NOENT,
      );
      await assert.rejects(
        () => k.exec(task, '', ['script.sh'], [], openFd, A.AT_EMPTY_PATH),
        (err: unknown) => err instanceof KError && err.errno === E.NOEXEC,
      );
    } finally {
      k.stop();
    }
  });
});

describe('close_range(2) across multiple external mounts', () => {
  it('waits for all external storage write-backs and ignores per-fd close errors', async () => {
    const k = createKernel();
    try {
      const { proc, task } = makeTask(k, 12);
      let closedA = false;
      let closedB = false;
      const extA = await ExtFs.mount(
        fakeExtDriver(async () => {
          await new Promise((r) => setTimeout(r, 40));
          closedA = true;
          throw new KError(E.IO);
        }),
      );
      const extB = await ExtFs.mount(
        fakeExtDriver(async () => {
          await new Promise((r) => setTimeout(r, 10));
          closedB = true;
        }),
      );
      k.mkdirp('/mnt/a');
      k.mkdirp('/mnt/b');
      k.vfs.mount('/mnt/a', extA, { source: 'a', fstype: extA.fstype });
      k.vfs.mount('/mnt/b', extB, { source: 'b', fstype: extB.fstype });

      const fa = await k.vfs.open(proc.fs, proc.cred, k.vfs.root, '/mnt/a/f', A.O_RDWR, 0, task);
      const fb = await k.vfs.open(proc.fs, proc.cred, k.vfs.root, '/mnt/b/f', A.O_RDWR, 0, task);
      await fa.write(task, new Uint8Array([9]));
      await fb.write(task, new Uint8Array([8]));
      const fdA = proc.fds.alloc(fa, false);
      const fdB = proc.fds.alloc(fb, false);

      const res = await k.handlers[K.close](task, fdA, fdB, 0);
      assert.equal(res, 0);
      assert.equal(closedA, true, 'first mount close must be awaited even when second mount finishes sooner');
      assert.equal(closedB, true, 'second mount close must be awaited');
    } finally {
      k.stop();
    }
  });
});
