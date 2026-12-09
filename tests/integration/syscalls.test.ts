import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { StartMessage } from '../../src/kernel/platform.ts';
import { K } from '../../src/shared/kcalls.ts';
import { boot, type TestKernel } from './helpers.ts';
import * as A from '../../src/shared/abi.ts';
import { Pipe, PipeEnd } from '../../src/kernel/pipe.ts';
import { rootCred, type Process } from '../../src/kernel/task.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { createMemfd } from '../../src/kernel/fs/memfd.ts';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mount, unmount } from '../../src/node/index.ts';
import { MAX_IO_BYTES } from '../../src/shared/channel.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { Encoder, type KValue } from '../../src/shared/codec.ts';
import { wat } from './wasi-wat.ts';

const root = rootCred();

describe('syscall behaviour', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it("the wall clock follows the host's, the monotonic clock does not (the host's clock set ahead and back)", async () => {
    const uptime = async () => Number((await t.exec(['cat', '/proc/uptime'])).stdout.split(' ')[0]);
    const realNow = Date.now; // wall clock: the test moves it
    // The kernel compares the clocks when it reads its own, at most once a second: a step of the host's clock just
    // before (WSL sets it ahead by seconds at a time, docs/testing.md) is followed at the next comparison. Asked
    // until it is, on the monotonic clock.
    const away = async () => {
      let d = t.kernel.clock.now() - Date.now(); // wall clock: the box's clock against the host's
      for (const end = performance.now() + 3000; Math.abs(d) >= 50 && performance.now() < end; d = t.kernel.clock.now() - Date.now()) await new Promise((resolve) => setTimeout(resolve, 100)); // wall clock: the box's clock against the host's
      return d;
    };
    const up0 = await uptime();
    const d0 = await away();
    assert.ok(Math.abs(d0) < 50, `${d0} ms from the host's clock`);
    try {
      // The machine slept for an hour, or its clock was set: Date.now() went on, performance.now() did not.
      Date.now = () => realNow() + 3_600_000;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      // With no thread running: the kernel compares when it reads the clock (a file the page writes is stamped).
      t.kernel.writeFile('/tmp/stamped', '');
      const mtime = t.kernel.vfs.resolveInode(t.kernel.hostCtx, t.kernel.vfs.root, '/tmp/stamped', true, null).mtime;
      assert.ok(Math.abs(mtime - Date.now()) < 50, `a file written an hour ahead: ${mtime - Date.now()} ms from the host's clock`); // wall clock: the box's clock against the host's
      const up1 = await uptime();
      const d1 = await away();
      assert.ok(Math.abs(d1) < 50, `an hour ahead: ${d1} ms from the host's clock`);
      assert.ok(up1 - up0 > 1 && up1 - up0 < 30, `uptime went from ${up0} to ${up1}`);
    } finally {
      Date.now = realNow;
    }
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await uptime();
    const d2 = await away();
    assert.ok(Math.abs(d2) < 50, `back: ${d2} ms from the host's clock`);
  });

  it('filesystem: files, directories, links, cwd, devices, /proc', async () => {
    const r = await t.exec(['fs']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /fs ok\n$/);
    // Directory listing: ".", "..", then entries in creation order.
    const entries = [...r.stdout.matchAll(/^entry (\S+) type=(\d+)$/gm)].map((m) => `${m[1]}:${m[2]}`);
    assert.deepEqual(entries, ['.:4', '..:4', 'b.txt:8', 'c.txt:8', 'link:10', 'sub:4']);
    assert.match(r.stdout, /^exe=\/bin\/fs$/m);
    assert.match(r.stdout, /^via \/dev\/stdout$/m);
    // Creating inside /proc fails with ENOENT on Linux, not EPERM.
    const ctx = t.kernel.vfs.rootContext();
    const cred = { uid: 0, euid: 0, suid: 0, gid: 0, egid: 0, sgid: 0, groups: [] };
    assert.throws(() => t.kernel.vfs.mkdir(ctx, cred, t.kernel.vfs.root, '/proc/cannot-create', 0o755, null), /ENOENT/);
    await assert.rejects(
      () => t.kernel.vfs.open(ctx, cred, t.kernel.vfs.root, '/proc/cannot-create', 0o100 | 0o1 /* O_CREAT | O_WRONLY */, 0o644, null),
      /ENOENT/,
    );
  });

  it("/proc ends: a thread's task/<tid> directory has no task/ of its own, as Linux's (find /proc used to go on for ever)", () => {
    const { vfs, hostCtx } = t.kernel;
    const entries = (path: string) => vfs.resolveInode(hostCtx, vfs.root, path, false, null).readdir(null).filter((e) => e.name !== '.' && e.name !== '..');
    // init (pid 1) runs no thread and lists itself as its main thread; processes with threads list each.
    const pids = entries('/proc').map((e) => e.name).filter((n) => /^\d+$/.test(n));
    assert.ok(pids.includes('1'), pids.join(' '));
    for (const pid of pids) {
      const tids = entries(`/proc/${pid}/task`).map((e) => e.name);
      assert.ok(tids.length > 0, `/proc/${pid}/task`);
      for (const tid of tids) assert.ok(!entries(`/proc/${pid}/task/${tid}`).some((e) => e.name === 'task'), `/proc/${pid}/task/${tid}/task`);
    }
    // Everything under it, as find walks it (directories only, links not followed): no deeper than /proc/<pid>/task/<tid>/fd.
    let deepest = 0;
    const walk = (path: string, depth: number): void => {
      deepest = Math.max(deepest, depth);
      assert.ok(depth <= 6, path);
      for (const e of entries(path)) if (e.inode.isDir) walk(`${path}/${e.name}`, depth + 1);
    };
    walk('/proc', 1);
    assert.ok(deepest >= 4, `deepest ${deepest}`);
  });

  it("/proc/<pid>: another user's environment, directories and open files are its own and root's to see; an open through an fd link is checked as any open (K19)", async () => {
    const k = t.kernel;
    const { vfs } = k;
    // Processes waiting in the kernel: root's with a secret in its environment, a 0600 file and a pipe open; two of uid 1000.
    const proc = (uid: number, env: string[]): Promise<Process> => k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env, uid, gid: uid });
    const root = await proc(0, ['SECRET_TOKEN=sk-root-only']);
    const [mine, other] = [await proc(1000, ['MINE=1']), await proc(1000, [])];
    const task = (p: Process) => k.tasks.get(p.pid)!;
    k.writeFile('/tmp/k19-root', 'ROOT ONLY', 0o600);
    k.writeFile('/tmp/k19-mine', 'MINE', 0o400);
    const mineInode = vfs.resolveInode(vfs.rootContext(), vfs.root, '/tmp/k19-mine', true, null);
    mineInode.uid = mineInode.gid = 1000;
    const open = async (by: Process, path: string, flags = A.O_RDONLY) => {
      try {
        const f = await vfs.open(by.fs, by.cred, vfs.root, path, flags, 0o644, task(by));
        const data = f.readable ? new TextDecoder().decode(await f.read(task(by), 4096)) : '';
        return `ok ${data}`;
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    const readlink = (by: Process, path: string) => {
      try {
        return vfs.readlink(by.fs, vfs.root, path, task(by));
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    const rootFile = await vfs.open(root.fs, root.cred, vfs.root, '/tmp/k19-root', A.O_RDONLY, 0, task(root));
    const rootFd = root.fds.alloc(rootFile);
    const pipe = new Pipe();
    const [r, w] = [new PipeEnd(pipe, A.O_RDONLY, () => {}), new PipeEnd(pipe, A.O_WRONLY, () => {})];
    const pipeFd = root.fds.alloc(r);
    root.fds.alloc(w);
    const mineFile = await vfs.open(mine.fs, mine.cred, vfs.root, '/tmp/k19-mine', A.O_RDONLY, 0, task(mine));
    const mineFd = mine.fds.alloc(mineFile);
    try {
      // Another user: nothing of root's process.
      for (const name of ['environ', 'environ.wali', `fd/${rootFd}`, `fd/${pipeFd}`]) assert.equal(await open(other, `/proc/${root.pid}/${name}`), 'EACCES', name);
      assert.equal(await open(other, `/proc/${root.pid}/fd/${rootFd}`, A.O_RDWR | A.O_CREAT), 'EACCES');
      for (const name of ['cwd', 'root', 'exe', `fd/${rootFd}`]) assert.equal(readlink(other, `/proc/${root.pid}/${name}`), 'EACCES', name);
      // The same user: its environment and files; an open through the link asks what any open asks of the file.
      assert.equal(await open(other, `/proc/${mine.pid}/environ`), 'ok MINE=1\0');
      assert.equal(await open(other, `/proc/${mine.pid}/fd/${mineFd}`), 'ok MINE');
      assert.equal(await open(other, `/proc/${mine.pid}/fd/${mineFd}`, A.O_RDWR), 'EACCES');
      assert.equal(await open(other, `/proc/${mine.pid}/fd/${mineFd}`, A.O_RDWR | A.O_CREAT), 'EACCES');
      assert.equal(readlink(other, `/proc/${mine.pid}/cwd`), '/');
      // Root sees all; a process sees its own.
      assert.equal(await open(root, `/proc/${mine.pid}/environ`), 'ok MINE=1\0');
      assert.equal(await open(root, `/proc/${root.pid}/fd/${rootFd}`), 'ok ROOT ONLY');
      assert.equal(await open(mine, '/proc/self/environ.wali'), 'ok MINE=1\n');
      const st = (path: string) => ((x) => [x.mode & 0o7777, x.uid, x.gid])(vfs.stat(vfs.rootContext(), vfs.root, path, 0, null));
      assert.deepEqual([st(`/proc/${root.pid}/environ`), st(`/proc/${mine.pid}/environ`), st(`/proc/${mine.pid}/fd`), st(`/proc/${mine.pid}/status`)], [
        [0o400, 0, 0],
        [0o400, 1000, 1000],
        [0o500, 1000, 1000],
        [0o444, 1000, 1000],
      ]);
    } finally {
      for (const p of [root, mine, other]) k.sendSignal(p, A.SIG.KILL);
    }
  });

  it("a mount the embedder made read-only stays so: the box's root cannot remount it writable (K4)", async () => {
    const k = t.kernel;
    const dir = mkdtempSync(join(tmpdir(), 'h5box-k4-'));
    writeFileSync(join(dir, 'a.txt'), 'A');
    await mount(k, '/mnt/k4', { type: 'host', directory: dir }, { readOnly: true });
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const call = (flags: number) => {
      try {
        return k.handlers[K.mount](task, null, '/mnt/k4', null, flags, null);
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    try {
      // Linux: a read-write remount of a filesystem on a write-protected device is EACCES (reconfigure_super);
      // a read-only remount, and a bind remount (the mount's own flags), succeed and leave it read-only.
      assert.equal(call(A.MS_REMOUNT), 'EACCES');
      assert.equal(call(A.MS_REMOUNT | A.MS_RDONLY), 0);
      assert.equal(call(A.MS_REMOUNT | A.MS_BIND), 0);
      assert.equal(call(A.MS_REMOUNT), 'EACCES');
      assert.throws(() => k.vfs.unlink(p.fs, p.cred, k.vfs.root, '/mnt/k4/a.txt', task), /EROFS/);
      assert.throws(() => k.vfs.mkdir(p.fs, p.cred, k.vfs.root, '/mnt/k4/new', 0o755, task), /EROFS/);
      assert.deepEqual(readdirSync(dir), ['a.txt']);
    } finally {
      k.sendSignal(p, A.SIG.KILL);
      await unmount(k, '/mnt/k4');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('on a read-only mount, open with O_TRUNC, chown and utimensat are EROFS, as on Linux', async () => {
    const k = t.kernel;
    const dir = mkdtempSync(join(tmpdir(), 'h5box-ro-'));
    writeFileSync(join(dir, 'a.txt'), 'A');
    await mount(k, '/mnt/ro', { type: 'host', directory: dir }, { readOnly: true });
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const code = async (f: () => unknown) => {
      try {
        const r = await f();
        if (typeof r === 'number') return r;
        (r as File).ref().unref();
        return 'ok';
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    const omit = [0, A.UTIME_OMIT, 0, A.UTIME_OMIT];
    try {
      // Linux, as root on a read-only tmpfs: each is EROFS; utimensat with both times UTIME_OMIT is 0 (before
      // the path is even looked up), and opening only to read is fine.
      assert.equal(await code(() => k.vfs.open(p.fs, p.cred, k.vfs.root, '/mnt/ro/a.txt', A.O_RDONLY | A.O_TRUNC, 0, task)), 'EROFS');
      assert.equal(await code(() => k.handlers[K.fchownat](task, A.AT_FDCWD, '/mnt/ro/a.txt', 0, 0, 0)), 'EROFS');
      assert.equal(await code(() => k.handlers[K.fchownat](task, A.AT_FDCWD, '/mnt/ro/a.txt', -1, -1, 0)), 'EROFS');
      assert.equal(await code(() => k.handlers[K.utimensat](task, A.AT_FDCWD, '/mnt/ro/a.txt', null, 0)), 'EROFS');
      assert.equal(await code(() => k.handlers[K.utimensat](task, A.AT_FDCWD, '/mnt/ro/a.txt', [0, A.UTIME_NOW, 0, A.UTIME_OMIT], 0)), 'EROFS');
      assert.equal(await code(() => k.handlers[K.utimensat](task, A.AT_FDCWD, '/mnt/ro/a.txt', omit, 0)), 0);
      assert.equal(await code(() => k.handlers[K.utimensat](task, A.AT_FDCWD, '/mnt/ro/missing', omit, 0)), 0);
      assert.equal(await code(() => k.vfs.open(p.fs, p.cred, k.vfs.root, '/mnt/ro/a.txt', A.O_RDONLY, 0, task)), 'ok');
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'A');
    } finally {
      k.sendSignal(p, A.SIG.KILL);
      await unmount(k, '/mnt/ro');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a real-time timer past 2^31 ms waits as long as it says, in stages (K31)', async () => {
    const k = t.kernel;
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const warnings: string[] = [];
    const warned = (w: Error) => warnings.push(w.name);
    process.on('warning', warned);
    try {
      // Linux: alarm(3000000) rings after 3000000 s; here it rang at once (Node caps a timer at 2^31 - 1 ms).
      const days35 = 3_000_000_000;
      k.handlers[K.setitimer](task, A.ITIMER_REAL, days35, 0);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(p.state, 'running');
      const left = (k.handlers[K.getitimer](task, A.ITIMER_REAL) as { value: number }).value;
      assert.ok(left > days35 - 10_000 && left <= days35, `${left} ms left`);
      assert.deepEqual(warnings, []);
    } finally {
      process.off('warning', warned);
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('getdents64 with a buffer larger than a reply holds gives what fits, and the rest at the next call (K29)', async () => {
    const k = t.kernel;
    const { vfs } = k;
    // Linux fills as much of the buffer as it can; a program reads until it gets 0.
    vfs.mkdir(vfs.rootContext(), root, vfs.root, '/tmp/k29', 0o755, null);
    for (let i = 0; i < 20000; i++) k.writeFile(`/tmp/k29/f${i}`, '');
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    try {
      const fd = p.fds.alloc(await vfs.open(p.fs, p.cred, vfs.root, '/tmp/k29', A.O_RDONLY | A.O_DIRECTORY, 0, task));
      const reply = new Uint8Array(new SharedArrayBuffer(MAX_IO_BYTES));
      let seen = 0;
      for (;;) {
        const got = k.handlers[K.getdents](task, fd, 900 << 10) as unknown as unknown[];
        new Encoder(reply).value(got as KValue);
        if (got.length === 0) break;
        seen += got.length;
      }
      assert.equal(seen, 20002);
    } finally {
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('renameat2(RENAME_EXCHANGE) of a directory with one of its ancestors is EINVAL, either way round (K28)', () => {
    const { vfs } = t.kernel;
    const ctx = vfs.rootContext();
    for (const p of ['/tmp/k28', '/tmp/k28/a', '/tmp/k28/a/b', '/tmp/k28/a/b/c']) vfs.mkdir(ctx, root, vfs.root, p, 0o755, null);
    const exchange = (a: string, b: string) => () => vfs.rename(ctx, root, vfs.root, a, vfs.root, b, A.RENAME_EXCHANGE, null);
    // Linux: EINVAL whichever of the two is the ancestor (lock_rename's trap).
    assert.throws(exchange('/tmp/k28/a/b/c', '/tmp/k28/a'), /EINVAL/);
    assert.throws(exchange('/tmp/k28/a', '/tmp/k28/a/b/c'), /EINVAL/);
    assert.ok(vfs.resolveInode(ctx, vfs.root, '/tmp/k28/a/b/c', false, null).isDir);
    // Two directories side by side still trade places.
    vfs.mkdir(ctx, root, vfs.root, '/tmp/k28/d', 0o755, null);
    const [a, d] = ['/tmp/k28/a', '/tmp/k28/d'].map((p) => vfs.resolveInode(ctx, vfs.root, p, false, null));
    exchange('/tmp/k28/a', '/tmp/k28/d')();
    assert.equal(vfs.resolveInode(ctx, vfs.root, '/tmp/k28/d', false, null), a);
    assert.equal(vfs.resolveInode(ctx, vfs.root, '/tmp/k28/a', false, null), d);
  });

  it('takes what Linux takes of links and device numbers: a target under PATH_MAX bytes, 40 links in an open(O_CREAT), a 32-bit device number (K11, K15)', async () => {
    const k = t.kernel;
    const { vfs } = k;
    const ctx = vfs.rootContext();
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const fails = (f: () => unknown) => {
      try {
        f();
        return 'ok';
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    try {
      vfs.mkdir(ctx, root, vfs.root, '/tmp/k11', 0o755, null);
      const symlink = (target: string, path: string) => fails(() => vfs.symlink(ctx, root, target, vfs.root, path, null));
      // Linux: ENAMETOOLONG from 4096 bytes (PATH_MAX, with its NUL), counted in bytes.
      assert.equal(symlink('a'.repeat(4095), '/tmp/k11/l4095'), 'ok');
      assert.equal(symlink('a'.repeat(4096), '/tmp/k11/l4096'), 'ENAMETOOLONG');
      assert.equal(symlink('\u20ac'.repeat(1366), '/tmp/k11/euro'), 'ENAMETOOLONG');
      // open(O_CREAT): 20 links to the directory and 20 to the file to create are 40, as Linux allows; 41 are ELOOP.
      vfs.mkdir(ctx, root, vfs.root, '/tmp/k11/real', 0o755, null);
      for (let i = 0; i < 21; i++) symlink(i === 20 ? 'real' : `d${i + 1}`, `/tmp/k11/d${i}`);
      for (let i = 0; i < 21; i++) symlink(i === 20 ? 'made' : `f${i + 1}`, `/tmp/k11/real/f${i}`);
      const create = async (path: string) => {
        try {
          (await vfs.open(p.fs, p.cred, vfs.root, path, A.O_CREAT | A.O_WRONLY, 0o644, task)).ref().unref();
          return 'ok';
        } catch (err) {
          return String((err as Error).message).split(':')[0];
        }
      };
      assert.equal(await create('/tmp/k11/d1/f1'), 'ok');
      assert.equal(await create('/tmp/k11/d0/f1'), 'ELOOP');
      assert.equal(await create('/tmp/k11/d1/f0'), 'ELOOP');
      // mknod(2) takes the device number as an unsigned int: 2^64 - 1 is 2^32 - 1, which an image holds.
      assert.equal(k.handlers[K.mknodat](task, A.AT_FDCWD, '/tmp/k11/dev', 0o20644, -1), 0);
      assert.equal(vfs.resolveInode(ctx, vfs.root, '/tmp/k11/dev', false, null).rdev, 0xffffffff);
    } finally {
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('a spawn that would put a descriptor past RLIMIT_NOFILE is EBADF and holds nothing back (K32)', async () => {
    const k = t.kernel;
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const limits = k.limits as unknown as { starting: number; startingBytes: number };
    try {
      p.fds.limit = 8;
      const fds = [0, 1, 2, ...new Array(7).fill(-1), 1];
      const before = [k.tasks.size, k.procs.size, limits.starting, limits.startingBytes];
      for (let i = 0; i < 3; i++) {
        // Linux: posix_spawn's dup2 to a descriptor at or past RLIMIT_NOFILE fails with EBADF.
        await assert.rejects(k.spawnChild(task, { path: '/bin/true', argv: ['true'], env: [], cwd: null, fds, pgid: -1, setsid: false, uid: -1, gid: -1 }), /EBADF/);
      }
      assert.deepEqual([k.tasks.size, k.procs.size, limits.starting, limits.startingBytes], before);
    } finally {
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('a spawn whose RLIMIT_NOFILE is lowered while it loads is EBADF and holds nothing back (K32)', async () => {
    const k = t.kernel;
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const limits = k.limits as unknown as { starting: number; startingBytes: number };
    const req = (fds: number[]) => ({ path: '/bin/true', argv: ['true'], env: [], cwd: null, fds, pgid: -1, setsid: false, uid: -1, gid: -1 });
    try {
      const before = [k.tasks.size, k.procs.size, limits.starting, limits.startingBytes];
      for (let i = 0; i < 200; i++) {
        p.fds.limit = 16;
        const spawned = k.spawnChild(task, req([0, 1, 2, ...new Array(7).fill(-1), 1]));
        // Another process's prlimit(pid), or another thread's setrlimit, while the program loads. Linux: posix_spawn's
        // dup2 runs in the child against the limit it has then, so a descriptor at or past it fails with EBADF.
        p.fds.limit = 8;
        await assert.rejects(spawned, /EBADF/);
      }
      assert.deepEqual([k.tasks.size, k.procs.size, limits.starting, limits.startingBytes], before);
      const child = (await k.spawnChild(task, req([0, 1, 2]))) as number;
      assert.ok(child > 0);
    } finally {
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('an open through /proc/<pid>/fd/<n> of a file with no path gets no more than it asks for (K19)', async () => {
    const k = t.kernel;
    const { vfs } = k;
    const holder = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 1000, gid: 1000 });
    const peer = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 1000, gid: 1000 });
    const task = (p: Process) => k.tasks.get(p.pid)!;
    const open = (by: Process, path: string, flags: number) => vfs.open(by.fs, by.cred, vfs.root, path, flags, 0, task(by));
    const fails = async (by: Process, path: string, flags: number) => {
      try {
        (await open(by, path, flags)).ref().unref();
        return 'ok';
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    const access = (f: File) => [f.readable, f.writable];
    // Root's memfd, 0644, its read-write description held by uid 1000; a deleted file; a pipe's read end.
    const memfd = createMemfd(k, 'k19', 0, root);
    await memfd.write(null, new TextEncoder().encode('MEMFD'));
    memfd.inode!.mode = (memfd.inode!.mode & ~0o7777) | 0o644;
    const memfdFd = holder.fds.alloc(memfd);
    k.writeFile('/tmp/k19-gone', 'GONE', 0o600);
    vfs.resolveInode(vfs.rootContext(), vfs.root, '/tmp/k19-gone', true, null).uid = 1000;
    const goneFd = holder.fds.alloc(await open(holder, '/tmp/k19-gone', A.O_RDWR));
    vfs.unlink(vfs.rootContext(), root, vfs.root, '/tmp/k19-gone', null);
    const pipe = new Pipe();
    const reader = new PipeEnd(pipe, A.O_RDONLY, () => {});
    const pipeFd = holder.fds.alloc(reader);
    const at = (fd: number) => `/proc/${holder.pid}/fd/${fd}`;
    try {
      // memfd: a new description on its inode, for what is asked and the mode allows.
      const ro = await open(peer, at(memfdFd), A.O_RDONLY);
      assert.notEqual(ro, memfd);
      assert.deepEqual(access(ro), [true, false]);
      assert.equal(new TextDecoder().decode(await ro.read(task(peer), 16)), 'MEMFD');
      ro.ref().unref();
      assert.equal(await fails(peer, at(memfdFd), A.O_RDWR), 'EACCES');
      const path = await open(peer, at(memfdFd), A.O_PATH);
      assert.deepEqual(access(path), [false, false]);
      path.ref().unref();
      memfd.inode!.mode = (memfd.inode!.mode & ~0o7777) | 0o600;
      assert.equal(await fails(peer, at(memfdFd), A.O_RDONLY), 'EACCES');
      assert.deepEqual(access(await open(peer, at(memfdFd), A.O_PATH)), [false, false]);
      // Root's own description goes on working, and the file goes on after the reopened ones are closed.
      assert.equal(memfd.pwrite(new TextEncoder().encode('m'), 0), 1);
      // O_TRUNC truncates, as an open of it by path would (its owner, who may write).
      const trunc = await open(holder, at(memfdFd), A.O_WRONLY | A.O_TRUNC).catch(() => null);
      assert.equal(trunc, null, 'uid 1000 may not write root\'s 0600 memfd');
      (await vfs.open(vfs.rootContext(), root, vfs.root, at(memfdFd), A.O_WRONLY | A.O_TRUNC, 0, null)).ref().unref();
      assert.equal(memfd.inode!.size, 0);
      // A deleted file is opened on its inode, as Linux does.
      const gone = await open(peer, at(goneFd), A.O_RDONLY);
      assert.deepEqual(access(gone), [true, false]);
      assert.equal(new TextDecoder().decode(await gone.read(task(peer), 16)), 'GONE');
      gone.ref().unref();
      // A pipe: a new end, the way it is asked for.
      const w = await open(peer, at(pipeFd), A.O_WRONLY);
      assert.notEqual(w, reader);
      assert.deepEqual(access(w), [false, true]);
      await w.write(task(peer), new TextEncoder().encode('PIPE'));
      assert.equal(new TextDecoder().decode(await reader.read(task(holder), 16)), 'PIPE');
      w.ref().unref();
      // Anything else with no inode (the standard output the host reads): given back only for what it was opened for.
      assert.equal(await fails(peer, `/proc/${holder.pid}/fd/1`, A.O_RDONLY), 'EACCES');
      assert.equal(await fails(peer, `/proc/${holder.pid}/fd/1`, A.O_RDWR), 'EACCES');
      assert.equal(await fails(peer, `/proc/${holder.pid}/fd/1`, A.O_WRONLY), 'ok');
    } finally {
      for (const p of [holder, peer]) k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('directories: reading while entries are removed and added (as on Linux)', async () => {
    const r = await t.exec(['dirscan']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'remove as returned ok\nchanges while reading ok\nseek to d_off ok\nrewind ok\ndirscan ok\n');
  });

  it('processes: fork, wait, pipes, exec', async () => {
    const r = await t.exec(['procs']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^fork\+wait ok$/m);
    assert.match(r.stdout, /^child sees shared=99 local=6 newpid=1 ppid_ok=1$/m);
    assert.match(r.stdout, /^exec: child argv2=arg two FOO=bar HOME=\(null\)$/m);
    assert.match(r.stdout, /procs ok\n$/);
  });

  it('signals: handlers, masks, default actions, EINTR, SA_RESTART', async () => {
    const r = await t.exec(['signals']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['handler ran', 'mask ok', 'default action ok', 'sigkill ok', 'eintr ok', 'restart ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /signals ok\n$/);
  });

  it("signals: Linux's SIG_IGN (1) ignores when no function is at table index 1", async () => {
    const r = await t.exec(['sigign']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'sigign ok\n');
  });

  it('signals: siginfo_t for SI_TKILL cancel/setuid handshakes, kill, tgkill, sigqueue, SIGCHLD, signalfd, sigtimedwait', async () => {
    const cancel = await t.exec(['siginfo', 'cancel'], { timeoutMs: 10000 });
    assert.equal(cancel.code, 0, cancel.stderr + cancel.stdout);
    assert.equal(cancel.stdout, 'cancel ok\n');
    const setuid = await t.exec(['siginfo', 'setuid'], { timeoutMs: 10000 });
    assert.equal(setuid.code, 0, setuid.stderr + setuid.stdout);
    assert.equal(setuid.stdout, 'setuid ok\n');
    const info = await t.exec(['siginfo', 'siginfo'], { timeoutMs: 10000 });
    assert.equal(info.code, 0, info.stderr + info.stdout);
    assert.equal(info.stdout, 'siginfo ok\n');
  });

  it('setitimer refuses a timeval Linux refuses (tv_sec < 0, tv_usec outside [0, 999999]) and arms nothing', async () => {
    const r = await t.exec(['itimer', 'einval']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^einval: setitimer refuses /m);
  });

  it('setjmp/longjmp', async () => {
    const r = await t.exec(['jmp']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^longjmp returned 7$/m);
    assert.match(r.stdout, /jmp ok\n$/);
  });

  it('memory: mmap, munmap, mremap, file mappings', async () => {
    const r = await t.exec(['mem']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /mem ok\n$/);
  });

  it('threads: several workers on one memory, joined with futexes', async () => {
    const r = await t.exec(['threads']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'threads ok counter=80000\n');
  });

  it('threads: a thread that stays in WebAssembly sees memory just grown for another (atomics there, growrace.c)', async () => {
    // V8 trapped in each run without the kernel's wait (sigpoll.ts growthSeen); each run uses a new box so its
    // memory pool is empty (the first mapping grows while the thread is still starting, ~22 grows per run).
    for (let i = 0; i < 3; i++) {
      const box = boot();
      try {
        const r = await box.exec(['growrace']);
        assert.equal(r.code, 0, r.stderr + r.stdout);
        const m = /^growrace ok: grew (\d+) times, first in round (\d+)\n$/.exec(r.stdout);
        assert.ok(m, r.stdout);
        assert.ok(Number(m[1]) >= 10, r.stdout);
        assert.ok(Number(m[2]) < 4, r.stdout);
      } finally {
        box.stop();
      }
    }
  });

  it("threads: with a reserve (Kernel.threadReserveBytes, WebKit's), the first mappings after the first thread do not grow the memory", async () => {
    // The first round of growrace's 4 MiB mappings that grew the WebAssembly memory, in a new box.
    const firstGrow = async (threadReserveBytes: number): Promise<number> => {
      const box = boot({ kernel: { threadReserveBytes } });
      try {
        const r = await box.exec(['growrace']);
        assert.equal(r.code, 0, r.stderr + r.stdout);
        return Number(/first in round (\d+)/.exec(r.stdout)?.[1]);
      } finally {
        box.stop();
      }
    };
    // 64 MiB reserved: about the first 15 mappings fit; without, the first already grows.
    assert.ok((await firstGrow(64 << 20)) >= 12);
    assert.ok((await firstGrow(0)) < 4);
  });

  // --- event syscalls (begin) ---
  it('events: eventfd, timerfd, epoll (level, edge, one-shot, fork, close, nesting)', async () => {
    const r = await t.exec(['event']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['eventfd ok', 'timerfd ok', 'epoll errors ok', 'epoll pipes ok', 'epoll sources ok', 'epoll lifetime ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /event ok\n$/);
  });

  it("timerfd: an absolute time on the realtime clock is a time on the box's clock (set an hour back)", async () => {
    t.kernel.clock.set(Date.now() - 3_600_000); // wall clock: the box's clock against the host's
    try {
      const r = await t.exec(['event']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.ok(r.stdout.includes('timerfd ok\n'), r.stdout);
    } finally {
      t.kernel.clock.set(Date.now()); // wall clock: the box's clock against the host's
    }
  });
  // --- event syscalls (end) ---

  // --- pty and inotify ---
  it('pseudo-terminals: ptmx, /dev/pts, a shell on the slave, SIGWINCH, hangup', async () => {
    const r = await t.exec(['pty']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of [
      'master and slave ok', 'data flow ok', 'termios and window size ok', 'slave close ok', 'command output ok',
      'canonical editing ok', '^C ok', 'SIGWINCH ok', 'hangup ok', 'hung-up slave ok',
    ]) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /pty ok\n$/);
  });

  it('inotify: directory and file watches, rm_watch, oneshot, blocking reads, overflow', async () => {
    const r = await t.exec(['inotify']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['directory events ok', 'rm_watch ok', 'file watch ok', 'oneshot ok', 'mask flags ok', 'blocking read ok', 'overflow ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /inotify ok\n$/);
  });
  // --- end pty and inotify ---

  it("a process worker whose host clock may not be the kernel's asks the kernel for it, in each kind of start", async () => {
    // As if the host's wall clock was set a second ahead right after the kernel read it for each image it sent
    // (shared/channel.ts alignHostClock): every worker asks. Node.js's worker threads' clocks are the kernel's, so
    // nothing is moved, and the processes' clocks still read the kernel's (sysmisc kernel-clocks).
    const k = t.kernel as unknown as { startMessage(...a: unknown[]): StartMessage };
    const sent = k.startMessage;
    const answer = t.kernel.handlers[K.host_time];
    let asked = 0;
    t.kernel.handlers[K.host_time] = (...a) => (asked++, answer(...a));
    /** Runs a program, its threads, a shell's fork and exec: how many asked, and whether the host's clock was set meanwhile. */
    const run = async () => {
      const n = asked;
      const ahead = () => Date.now() - performance.now(); // wall clock: whether the host's was set meanwhile
      const before = ahead();
      for (const argv of [['sysmisc', 'kernel-clocks'], ['threads'], ['sh', '-c', 'sysmisc kernel-clocks; exit $?']]) {
        const r = await t.exec(argv);
        assert.equal(r.code, 0, `${argv.join(' ')}: ${r.stderr}${r.stdout}`);
      }
      return { asks: asked - n, set: Math.abs(ahead() - before) >= 50 };
    };
    try {
      // Where the host's clock was set right between the kernel's reading and a worker's (a workstation's every half
      // minute, H5BOX_CLOCK_STEP's), that worker asks, rightly: run again.
      let quiet = await run();
      for (let i = 0; quiet.set && i < 10; i++) quiet = await run();
      assert.equal(quiet.asks, 0, 'nobody asks where the host clocks agree');
      k.startMessage = function (...a) {
        const m = sent.apply(this, a);
        m.wallAhead -= 1000;
        return m;
      };
      const { asks } = await run();
      assert.ok(asks >= 6, `asked ${asks} times`);
    } finally {
      k.startMessage = sent;
      t.kernel.handlers[K.host_time] = answer;
    }
  });

  // --- administration, kernel log, SysV IPC, signalfd (begin) ---
  it("the kernel's clocks, sendfile, UNIX datagrams, kernel log, init, mounts, names, clock, sched, signalfd", async () => {
    const r = await t.exec(['sysmisc']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of [
      'kernel clocks ok', 'sendfile ok', 'unix datagram ok', 'kernel log ok', 'init ok', 'mounts ok', 'names and clock ok',
      'sched ok', 'refused ok', 'signalfd ok',
    ]) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /sysmisc ok\n$/);
  });

  it('System V IPC: message queues, semaphores, shared memory bookkeeping', async () => {
    const r = await t.exec(['ipc']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['msg ok', 'sem ok', 'shm ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /ipc ok\n$/);
  });
  // --- administration, kernel log, SysV IPC, signalfd (end) ---

  // --- file locks (begin) ---
  it('file locks: fcntl record locks (classic and OFD) and flock, as on Linux', async () => {
    const r = await t.exec(['locks']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'conflicts ok\nranges ok\nownership ok\nwaiting ok\nofd ok\nflock ok\nlocks ok\n');
  });
  // --- file locks (end) ---

  it('a descriptor opened with O_PATH is no file to seek or list: lseek and getdents64 are EBADF, as on Linux', async () => {
    const k = t.kernel;
    const p = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '100'], env: [], uid: 0, gid: 0 });
    const task = k.tasks.get(p.pid)!;
    const code = (f: () => unknown): unknown => {
      try {
        const r = f();
        return Array.isArray(r) ? 'entries' : r;
      } catch (err) {
        return String((err as Error).message).split(':')[0];
      }
    };
    try {
      const path = (await k.handlers[K.openat](task, A.AT_FDCWD, '/tmp', A.O_PATH | A.O_DIRECTORY, 0)) as number;
      const dir = (await k.handlers[K.openat](task, A.AT_FDCWD, '/tmp', A.O_RDONLY | A.O_DIRECTORY, 0)) as number;
      // Linux: fdget_pos() takes no O_PATH file, for either.
      assert.equal(code(() => k.handlers[K.lseek](task, path, 0, A.SEEK_SET)), 'EBADF');
      assert.equal(code(() => k.handlers[K.getdents](task, path, 4096)), 'EBADF');
      assert.equal(code(() => k.handlers[K.lseek](task, dir, 0, A.SEEK_SET)), 0);
      assert.equal(code(() => k.handlers[K.getdents](task, dir, 4096)), 'entries');
    } finally {
      k.sendSignal(p, A.SIG.KILL);
    }
  });

  it('read gives what a pipe has, a whole chunk of it, without waiting for more; a file has the rest at once', async () => {
    // A pipe of 1 MiB with MAX_IO_BYTES in it, whose writer (the program itself) stays: read(2 MiB) is 1 when it gives
    // just those. Then stdin, a file of 2 MiB: 2 when it gives it all.
    t.kernel.writeFile(
      '/bin/readbig',
      wat(`(module
        (import "wali" "SYS_pipe2" (func $pipe2 (param i32 i32) (result i64)))
        (import "wali" "SYS_fcntl" (func $fcntl (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_read" (func $read (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 34)
        (func (export "_start") (local $status i32)
          (drop (call $pipe2 (i32.const 256) (i32.const 0)))
          (drop (call $fcntl (i32.load (i32.const 260)) (i32.const ${A.F_SETPIPE_SZ}) (i32.const ${1 << 20})))
          (drop (call $write (i32.load (i32.const 260)) (i32.const 4096) (i32.const ${MAX_IO_BYTES})))
          (if (i64.eq (call $read (i32.load (i32.const 256)) (i32.const 4096) (i32.const ${2 << 20})) (i64.const ${MAX_IO_BYTES}))
            (then (local.set $status (i32.const 1))))
          (if (i64.eq (call $read (i32.const 0) (i32.const 4096) (i32.const ${2 << 20})) (i64.const ${2 << 20}))
            (then (local.set $status (i32.add (local.get $status) (i32.const 2)))))
          (drop (call $exit (local.get $status)))))`),
      0o755,
    );
    t.kernel.writeFile('/tmp/big2', new Uint8Array(2 << 20));
    const r = await t.exec(['/bin/sh', '-c', 'readbig < /tmp/big2'], { timeoutMs: 10000 });
    assert.equal(r.code, 3, r.stderr);
  });

  it('read gives all 4 MiB it asks of /dev/zero and of /dev/urandom at once, past a chunk', async () => {
    // Into memory whose last byte is 0xff: 1 when /dev/zero gives all of it and that byte is 0, 2 when /dev/urandom gives
    // all of it.
    const SIZE = 4 << 20;
    t.kernel.writeFile(
      '/bin/readdev',
      wat(`(module
        (import "wali" "SYS_open" (func $open (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_read" (func $read (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 66)
        (data (i32.const 16) "/dev/zero\\00/dev/urandom\\00")
        (func (export "_start") (local $status i32)
          (i32.store8 (i32.const ${4096 + SIZE - 1}) (i32.const 0xff))
          (if (i64.eq (call $read (i32.wrap_i64 (call $open (i32.const 16) (i32.const 0) (i32.const 0))) (i32.const 4096) (i32.const ${SIZE})) (i64.const ${SIZE}))
            (then (if (i32.eqz (i32.load8_u (i32.const ${4096 + SIZE - 1}))) (then (local.set $status (i32.const 1))))))
          (if (i64.eq (call $read (i32.wrap_i64 (call $open (i32.const 26) (i32.const 0) (i32.const 0))) (i32.const 4096) (i32.const ${SIZE})) (i64.const ${SIZE}))
            (then (local.set $status (i32.add (local.get $status) (i32.const 2)))))
          (drop (call $exit (local.get $status)))))`),
      0o755,
    );
    const r = await t.exec(['/bin/readdev'], { timeoutMs: 10000 });
    assert.equal(r.code, 3, r.stderr);
  });

  it('readv and preadv give all 4 MiB they ask of a regular file at once, past a chunk, into the buffers in turn', async () => {
    // A file of 5 MiB whose every 4-byte word holds its own offset, read into two buffers apart, the first a little more
    // than a chunk: 1 when readv of stdin (the file, through the kernel) gives 4 MiB, each word in its place; 2 when preadv
    // from 4096 does; 4 when readv of the file the program opens itself (read-only: its lease) does. 8 when readv of a
    // pipe that holds just a chunk, its writer open, gives that chunk without waiting for more.
    const SIZE = 4 << 20;
    const L0 = MAX_IO_BYTES + 12288;
    const B1 = 4096 + L0 + 4096;
    t.kernel.writeFile(
      '/bin/readvbig',
      wat(`(module
        (import "wali" "SYS_open" (func $open (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_pipe2" (func $pipe2 (param i32 i32) (result i64)))
        (import "wali" "SYS_fcntl" (func $fcntl (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_readv" (func $readv (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_preadv" (func $preadv (param i32 i32 i32 i64) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") 66)
        (data (i32.const 16) "/tmp/words\\00")
        (func $words (param $base i32) (param $len i32) (param $from i32) (result i32) (local $i i32)
          (loop $next
            (if (i32.lt_u (local.get $i) (local.get $len))
              (then
                (if (i32.ne (i32.load (i32.add (local.get $base) (local.get $i))) (i32.add (local.get $from) (local.get $i)))
                  (then (return (i32.const 0))))
                (local.set $i (i32.add (local.get $i) (i32.const 4)))
                (br $next))))
          (i32.const 1))
        (func $holds (param $from i32) (result i32)
          (i32.and
            (call $words (i32.const 4096) (i32.const ${L0}) (local.get $from))
            (call $words (i32.const ${B1}) (i32.const ${SIZE - L0}) (i32.add (local.get $from) (i32.const ${L0})))))
        (func (export "_start") (local $status i32)
          (i32.store (i32.const 256) (i32.const 4096))
          (i32.store (i32.const 260) (i32.const ${L0}))
          (i32.store (i32.const 264) (i32.const ${B1}))
          (i32.store (i32.const 268) (i32.const ${SIZE - L0}))
          (if (i64.eq (call $readv (i32.const 0) (i32.const 256) (i32.const 2)) (i64.const ${SIZE}))
            (then (if (call $holds (i32.const 0)) (then (local.set $status (i32.const 1))))))
          (if (i64.eq (call $preadv (i32.const 0) (i32.const 256) (i32.const 2) (i64.const 4096)) (i64.const ${SIZE}))
            (then (if (call $holds (i32.const 4096)) (then (local.set $status (i32.or (local.get $status) (i32.const 2)))))))
          (if (i64.eq (call $readv (i32.wrap_i64 (call $open (i32.const 16) (i32.const 0) (i32.const 0))) (i32.const 256) (i32.const 2)) (i64.const ${SIZE}))
            (then (if (call $holds (i32.const 0)) (then (local.set $status (i32.or (local.get $status) (i32.const 4)))))))
          (drop (call $pipe2 (i32.const 512) (i32.const 0)))
          (drop (call $fcntl (i32.load (i32.const 516)) (i32.const ${A.F_SETPIPE_SZ}) (i32.const ${1 << 20})))
          (drop (call $write (i32.load (i32.const 516)) (i32.const 4096) (i32.const ${MAX_IO_BYTES})))
          (if (i64.eq (call $readv (i32.load (i32.const 512)) (i32.const 256) (i32.const 2)) (i64.const ${MAX_IO_BYTES}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 8)))))
          (drop (call $exit (local.get $status)))))`),
      0o755,
    );
    const words = new Uint32Array((5 << 20) / 4);
    for (let i = 0; i < words.length; i++) words[i] = i * 4;
    t.kernel.writeFile('/tmp/words', new Uint8Array(words.buffer));
    const r = await t.exec(['/bin/sh', '-c', 'readvbig < /tmp/words'], { timeoutMs: 10000 });
    assert.equal(r.code, 15, r.stderr);
  });

  it('readv puts each byte in its place across five buffers, chunk boundaries inside them, and stops where read would', async () => {
    // Buffers of 1, MAX - 2, 3, 7 bytes and the rest, a byte apart that must stay 0: the first chunk ends in the third
    // buffer, the other two in the fifth. Byte i of the file is the top byte of i * 0x9E3779B1. 1 when readv of stdin (the
    // file, through the kernel) gives all of it in place; 2 when preadv2 at -1 does after an lseek back; 4 when readv of
    // the file the program opens itself (its lease) does; 8 when readv of an empty O_NONBLOCK pipe is EAGAIN; 16 when a
    // pipe that holds just a chunk, its writer open, gives that chunk; 32 when one that holds 100 bytes more gives all.
    const MAX = MAX_IO_BYTES;
    const TOTAL = 3 * MAX + 12345;
    const lens = [1, MAX - 2, 3, 7, TOTAL - MAX - 9];
    const bases = lens.map((_, i) => 4096 + lens.slice(0, i).reduce((a, b) => a + b + 1, 0));
    const END = bases[4] + lens[4] + 1;
    const program = (start: string): Uint8Array =>
      wat(`(module
        (import "wali" "SYS_open" (func $open (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_pipe2" (func $pipe2 (param i32 i32) (result i64)))
        (import "wali" "SYS_fcntl" (func $fcntl (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_write" (func $write (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_lseek" (func $lseek (param i32 i64 i32) (result i64)))
        (import "wali" "SYS_readv" (func $readv (param i32 i32 i32) (result i64)))
        (import "wali" "SYS_preadv2" (func $preadv2 (param i32 i32 i32 i64 i32 i32) (result i64)))
        (import "wali" "SYS_exit_group" (func $exit (param i32) (result i64)))
        (memory (export "memory") ${Math.ceil(END / 65536)})
        (data (i32.const 16) "/tmp/bytes\\00")
        ;; Each buffer holds the file's bytes from where the last one ended, those before \`upto\` (0 past it), and a 0 after.
        (func $holds (param $upto i32) (result i32) (local $j i32) (local $k i32) (local $at i32) (local $base i32) (local $len i32)
          (loop $buffer
            (local.set $base (i32.load (i32.add (i32.const 256) (i32.shl (local.get $j) (i32.const 3)))))
            (local.set $len (i32.load (i32.add (i32.const 260) (i32.shl (local.get $j) (i32.const 3)))))
            (local.set $k (i32.const 0))
            (loop $byte
              (if (i32.lt_u (local.get $k) (local.get $len))
                (then
                  (if (i32.ne
                        (i32.load8_u (i32.add (local.get $base) (local.get $k)))
                        (select
                          (i32.shr_u (i32.mul (i32.add (local.get $at) (local.get $k)) (i32.const ${0x9e3779b1 | 0})) (i32.const 24))
                          (i32.const 0)
                          (i32.lt_u (i32.add (local.get $at) (local.get $k)) (local.get $upto))))
                    (then (return (i32.const 0))))
                  (local.set $k (i32.add (local.get $k) (i32.const 1)))
                  (br $byte))))
            (if (i32.load8_u (i32.add (local.get $base) (local.get $len))) (then (return (i32.const 0))))
            (local.set $at (i32.add (local.get $at) (local.get $len)))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br_if $buffer (i32.lt_u (local.get $j) (i32.const 5))))
          (i32.const 1))
        (func $got (param $n i64) (param $want i32) (result i32)
          (i32.and (i64.eq (local.get $n) (i64.extend_i32_u (local.get $want))) (call $holds (local.get $want))))
        (func $clear (local $p i32)
          (local.set $p (i32.const 4096))
          (loop $next
            (i32.store8 (local.get $p) (i32.const 0))
            (local.set $p (i32.add (local.get $p) (i32.const 1)))
            (br_if $next (i32.lt_u (local.get $p) (i32.const ${END})))))
        (func (export "_start") (local $status i32)
          ${bases.map((b, i) => `(i32.store (i32.const ${256 + 8 * i}) (i32.const ${b})) (i32.store (i32.const ${260 + 8 * i}) (i32.const ${lens[i]}))`).join('\n          ')}
          ${start}
          (drop (call $exit (local.get $status)))))`);
    t.kernel.writeFile(
      '/bin/readvhard',
      program(`
          (if (call $got (call $readv (i32.const 0) (i32.const 256) (i32.const 5)) (i32.const ${TOTAL}))
            (then (local.set $status (i32.const 1))))
          (call $clear)
          (drop (call $lseek (i32.const 0) (i64.const 0) (i32.const ${A.SEEK_SET})))
          (if (call $got (call $preadv2 (i32.const 0) (i32.const 256) (i32.const 5) (i64.const -1) (i32.const 0) (i32.const 0)) (i32.const ${TOTAL}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 2)))))
          (call $clear)
          (if (call $got (call $readv (i32.wrap_i64 (call $open (i32.const 16) (i32.const 0) (i32.const 0))) (i32.const 256) (i32.const 5)) (i32.const ${TOTAL}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 4)))))
          (drop (call $pipe2 (i32.const 512) (i32.const ${A.O_NONBLOCK})))
          (if (i64.eq (call $readv (i32.load (i32.const 512)) (i32.const 256) (i32.const 5)) (i64.const ${-E.AGAIN}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 8)))))
          (drop (call $pipe2 (i32.const 520) (i32.const 0)))
          (drop (call $fcntl (i32.load (i32.const 524)) (i32.const ${A.F_SETPIPE_SZ}) (i32.const ${1 << 20})))
          (drop (call $write (i32.load (i32.const 524)) (i32.const 4096) (i32.const ${MAX})))
          (if (i64.eq (call $readv (i32.load (i32.const 520)) (i32.const 256) (i32.const 5)) (i64.const ${MAX}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 16)))))
          (drop (call $write (i32.load (i32.const 524)) (i32.const 4096) (i32.const ${MAX + 100})))
          (if (i64.eq (call $readv (i32.load (i32.const 520)) (i32.const 256) (i32.const 5)) (i64.const ${MAX + 100}))
            (then (local.set $status (i32.or (local.get $status) (i32.const 32)))))`),
      0o755,
    );
    // The same readv of stdin, the kernel's second read of it interrupted: it gives the first chunk, in place, the rest 0.
    t.kernel.writeFile(
      '/bin/readvintr',
      program(`
          (if (call $got (call $readv (i32.const 0) (i32.const 256) (i32.const 5)) (i32.const ${MAX}))
            (then (local.set $status (i32.const 1))))`),
      0o755,
    );
    const bytes = new Uint8Array(TOTAL + 4096);
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.imul(i, 0x9e3779b1) >>> 24;
    t.kernel.writeFile('/tmp/bytes', bytes);
    const r = await t.exec(['/bin/sh', '-c', 'readvhard < /tmp/bytes'], { timeoutMs: 10000 });
    assert.equal(r.code, 63, r.stderr);
    const read = t.kernel.handlers[K.read];
    let reads = 0;
    t.kernel.handlers[K.read] = (task, ...args) => {
      if (task.proc.comm === 'readvintr' && ++reads === 2) throw new KError(E.INTR);
      return read(task, ...args);
    };
    try {
      const i = await t.exec(['/bin/sh', '-c', 'readvintr < /tmp/bytes'], { timeoutMs: 10000 });
      assert.deepEqual([i.code, reads], [1, 2], i.stderr);
    } finally {
      t.kernel.handlers[K.read] = read;
    }
  });

  it('a crashing program is reported as killed by a signal', async () => {
    const trap = await t.exec(['hello', 'trap']);
    assert.equal(trap.code, null);
    assert.equal(trap.signal, 4, 'unreachable -> SIGILL');
    const segv = await t.exec(['hello', 'segv']);
    assert.equal(segv.code, null);
    assert.equal(segv.signal, 11, 'out-of-bounds access -> SIGSEGV');
  });
});
