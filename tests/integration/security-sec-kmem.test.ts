// Regression tests for K8 kernel memory accounting and bounds (docs/security/kernel-review.md):
// 1. Zombies counted in process/task limits and argv/env released on exit
// 2. PTY master input queue capped at 4 KiB, echo capped at OUTPUT_LIMIT, buffers charged to Limits
// 3. Pipes allocated on demand, per-user capacity soft/hard caps, backing buffers charged to Limits
// 4. Fetch network aggregate request body cap (128 MiB) and box memoryBytes accounting
// 5. Inotify per-user 128 instance cap and event/watch queue accounting with IN_Q_OVERFLOW
// 6. SysV semaphore aggregate caps (SEMMNS/SEMMNI) and Limits accounting

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { openPtmx, PtyMaster } from '../../src/kernel/pty.ts';
import { TtyFile } from '../../src/kernel/tty.ts';
import { PipeEnd } from '../../src/kernel/pipe.ts';
import { FetchBackend } from '../../src/kernel/net/fetch.ts';
import { backendKernel } from '../../src/kernel/net/backend-kernel.ts';
import type { NetSink } from '../../src/kernel/net/backend.ts';
import type { Process, Task } from '../../src/kernel/task.ts';
import { boot } from './helpers.ts';

function expectErrno(fn: () => unknown, errno: number, label: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof KError && err.errno === errno,
    `${label}: expected errno ${errno}`,
  );
}

async function expectErrnoAsync(fn: () => Promise<unknown>, errno: number, label: string): Promise<void> {
  await assert.rejects(
    fn,
    (err: unknown) => err instanceof KError && err.errno === errno,
    `${label}: expected errno ${errno}`,
  );
}

function mainTask(k: ReturnType<typeof boot>['kernel'], proc: Process): Task {
  const t = k.tasks.get(proc.pid);
  assert.ok(t, `main task for pid ${proc.pid}`);
  return t;
}

describe('K8: kernel memory limits and accounting', () => {
  it('1. zombies count toward process/task limits (box and group) and release argv/env on exit', async () => {
    const t = boot({ kernel: { limits: { processes: 4, tasks: 8 } } });
    const k = t.kernel;
    try {
      const parent = await k.spawn({
        path: '/bin/sleep',
        argv: ['sleep', '60'],
        env: ['PARENT=1'],
        limits: { tasks: 3 },
      });
      const pTask = mainTask(k, parent);
      const spawnChild = async (): Promise<Process> => {
        const pid = (await k.spawnChild(pTask, {
          path: '/bin/true',
          argv: ['true', 'x'.repeat(8192)],
          env: ['BIG=' + 'y'.repeat(65536)],
          cwd: null,
          fds: [],
          pgid: -1,
          setsid: false,
          uid: -1,
          gid: -1,
        })) as number;
        const child = k.procs.get(pid)!;
        await k.waitExit(child);
        return child;
      };

      // Group tasks limit is 3: parent (1) + 2 zombies = 3; 3rd child fails with EAGAIN.
      const z1 = await spawnChild();
      const z2 = await spawnChild();
      assert.equal(z1.state, 'zombie');
      assert.equal(z2.state, 'zombie');
      assert.deepEqual(z1.argv, [], 'zombie argv should be released on exit');
      assert.deepEqual(z1.env, [], 'zombie env should be released on exit');
      assert.equal(z1.image, null, 'zombie image should be released on exit');
      const cmdline = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, `/proc/${z1.pid}/cmdline`, A.O_RDONLY, 0, null);
      assert.equal((await cmdline.read(null, 4096)).byteLength, 0, 'zombie /proc/<pid>/cmdline should be empty');
      const envFile = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, `/proc/${z1.pid}/environ`, A.O_RDONLY, 0, null);
      assert.equal((await envFile.read(null, 4096)).byteLength, 0, 'zombie /proc/<pid>/environ should be empty');

      const u = k.limits.usage();
      assert.ok(u.box.processes >= 4, `box.processes should count init + parent + 2 zombies, got ${u.box.processes}`);
      assert.equal(u.box.tasks, 3, 'box.tasks should count parent + 2 zombies');
      const gUsage = u.groups.find((g) => g.id === parent.group!.id);
      assert.ok(gUsage && gUsage.tasks === 3, `group tasks should include zombies, got ${gUsage?.tasks}`);

      await expectErrnoAsync(spawnChild, E.AGAIN, '3rd child past group tasks limit');

      // Reaping one zombie frees a slot in the group.
      k.reap(z1);
      const z3 = await spawnChild();
      assert.equal(z3.state, 'zombie');
      k.reap(z2);
      k.reap(z3);

      // Box-level processes limit (4 non-init processes): another parent (1) + 2 zombies + first parent (1) = 4.
      const p2 = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'] });
      const p2Task = mainTask(k, p2);
      const spawnFromP2 = async (): Promise<Process> => {
        const pid = (await k.spawnChild(p2Task, {
          path: '/bin/true',
          argv: ['true'],
          env: [],
          cwd: null,
          fds: [],
          pgid: -1,
          setsid: false,
          uid: -1,
          gid: -1,
        })) as number;
        const child = k.procs.get(pid)!;
        await k.waitExit(child);
        return child;
      };
      const zb1 = await spawnFromP2();
      const zb2 = await spawnFromP2();
      await expectErrnoAsync(spawnFromP2, E.AGAIN, '5th non-init process (with zombies) past box processes limit');
      assert.ok(k.limits.usage().box.hits.some((h) => h.kind === 'processes'), 'box processes limit hit recorded');
      k.reap(zb1);
      k.reap(zb2);
      k.sendSignal(parent, A.SIG.KILL);
      k.sendSignal(p2, A.SIG.KILL);
    } finally {
      t.stop();
    }
  });

  it('2. pty caps input queue at 4 KiB with POLLOUT backpressure, caps echo at OUTPUT_LIMIT, and charges Limits', async () => {
    const t = boot({ kernel: { limits: { memoryBytes: 2 << 20 } } });
    const k = t.kernel;
    try {
      const proc = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'] });
      const task = mainTask(k, proc);
      const baseMem = k.limits.usage().box.memoryBytes;

      const master = openPtmx(k, A.O_RDWR | A.O_NONBLOCK, task) as PtyMaster;
      master.ref();
      master.ioctl(task, A.TIOCSPTLCK, 0);
      const slave = new TtyFile(master.tty, A.O_RDWR | A.O_NONBLOCK);
      slave.ref();

      try {
        // Master non-blocking write of 64 KiB stops at 4 KiB input limit and clears POLLOUT.
        const line = new Uint8Array(64);
        line.fill(97); // 'a'
        line[63] = 10; // '\n'
        const chunk = new Uint8Array(65536);
        for (let off = 0; off < chunk.byteLength; off += 64) chunk.set(line, off);

        const n1 = await master.write(task, chunk);
        assert.equal(n1, 4096, 'master write should cap at 4096-byte input queue');
        assert.equal(master.poll() & A.POLLOUT, 0, 'master POLLOUT should clear when input queue is full');
        expectErrno(() => master.write(task, line), E.AGAIN, 'master write while full with O_NONBLOCK');

        // Both input queue (4096) and echo (64 * 65 = 4160) are charged to box memoryBytes.
        const afterFill = k.limits.usage().box.memoryBytes;
        assert.ok(afterFill - baseMem >= 4096 + 4160, `expected >= 8256 bytes charged, got ${afterFill - baseMem}`);

        // Echo flood when slave drains input continuously while master never reads: FIONREAD stays <= 65536.
        for (let round = 0; round < 64; round++) {
          while ((master.tty.ioctl(task, A.FIONREAD, 0) as number) > 0) {
            await slave.read(task, 4096);
          }
          assert.notEqual(master.poll() & A.POLLOUT, 0, 'POLLOUT should return once slave drains input');
          const w = await master.write(task, chunk);
          assert.equal(w, 4096);
        }
        const echoQueued = master.ioctl(task, A.FIONREAD, 0) as number;
        assert.ok(echoQueued <= 65536, `master unread echo should be capped at 65536, got ${echoQueued}`);

        // Erase spam ('a' + DEL repeated 128 KiB) must not bypass OUTPUT_LIMIT either.
        while ((master.tty.ioctl(task, A.FIONREAD, 0) as number) > 0) await slave.read(task, 4096);
        const spam = new Uint8Array(128 * 1024);
        for (let i = 0; i < spam.byteLength; i += 2) {
          spam[i] = 97;
          spam[i + 1] = 127;
        }
        await master.write(task, spam);
        assert.ok((master.ioctl(task, A.FIONREAD, 0) as number) <= 65536, 'erase echo spam must stay <= 65536');
      } finally {
        slave.unref();
        master.unref();
      }
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'closing pty should refund all charged buffer bytes');
      k.sendSignal(proc, A.SIG.KILL);
    } finally {
      t.stop();
    }
  });

  it('3. pipes allocate on demand, enforce per-user soft cap and F_SETPIPE_SZ bounds, and charge Limits', async () => {
    const t = boot({ kernel: { limits: { memoryBytes: 6 << 20 } } });
    const k = t.kernel;
    try {
      const proc = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'] });
      const task = mainTask(k, proc);
      const baseMem = k.limits.usage().box.memoryBytes;

      // Raise RLIMIT_NOFILE so we can open many pipes.
      k.limits.set(proc, A.RLIMIT_NOFILE, { cur: 1024n, max: 1024n });

      const pipes: [number, number][] = [];
      for (let i = 0; i < 16; i++) {
        const [rfd, wfd] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
        pipes.push([rfd, wfd]);
        const sz = k.handlers[K.fcntl](task, wfd, A.F_SETPIPE_SZ, 1 << 20) as number;
        assert.equal(sz, 1 << 20);
      }

      // On-demand allocation: 16 MiB logical capacity reserved, 0 bytes actually allocated yet.
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'empty pipes should allocate 0 backing bytes');

      // Per-user soft cap (16 MiB) reached: 17th pipe starts at PIPE_BUF (4 KiB) and cannot grow via F_SETPIPE_SZ.
      const [r17, w17] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
      pipes.push([r17, w17]);
      assert.equal(k.handlers[K.fcntl](task, w17, A.F_GETPIPE_SZ, 0), 4096, 'past soft cap, new pipe gets 4 KiB');
      expectErrno(() => k.handlers[K.fcntl](task, w17, A.F_SETPIPE_SZ, 65536), E.PERM, 'F_SETPIPE_SZ growth past soft cap');
      expectErrno(() => k.handlers[K.fcntl](task, w17, A.F_SETPIPE_SZ, -1), E.INVAL, 'negative F_SETPIPE_SZ');

      // Writing fills backing buffers and charges Limits until box memoryBytes (6 MiB) refuses with ENOMEM.
      const oneMib = new Uint8Array(1 << 20);
      let hitNomem = false;
      for (const [, wfd] of pipes.slice(0, 10)) {
        const wEnd = proc.fds.get(wfd) as PipeEnd;
        try {
          await wEnd.write(task, oneMib);
        } catch (err) {
          assert.ok(err instanceof KError && err.errno === E.NOMEM, `expected ENOMEM, got ${String(err)}`);
          hitNomem = true;
          break;
        }
      }
      assert.ok(hitNomem, 'writing pipes past box memoryBytes should fail with ENOMEM');
      assert.ok(k.limits.usage().box.memoryBytes > baseMem, 'filled pipes should appear in box.memoryBytes');
      assert.ok(k.limits.usage().box.hits.some((h) => h.kind === 'memory'), 'box memory hit recorded');

      // Fill remaining headroom with 4 KiB pipes until 4 KiB growth hits ENOMEM, then test splice preservation.
      const [sr, sw] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
      pipes.push([sr, sw]);
      await (proc.fds.get(sw) as PipeEnd).write(task, new Uint8Array(4096).fill(42));
      const small = new Uint8Array(4096);
      for (let i = 0; i < 300; i++) {
        const [r, w] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
        pipes.push([r, w]);
        try {
          await (proc.fds.get(w) as PipeEnd).write(task, small);
        } catch (err) {
          if (err instanceof KError && err.errno === E.NOMEM) break;
          throw err;
        }
      }
      const [dr, dw] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
      pipes.push([dr, dw]);
      await expectErrnoAsync(
        () => Promise.resolve(k.handlers[K.splice](task, sr, null, dw, null, 4096, A.SPLICE_F_NONBLOCK)),
        E.NOMEM,
        'splice into pipe past box memoryBytes',
      );
      assert.equal((proc.fds.get(sr) as PipeEnd).pipe.available, 4096, 'input pipe must keep all bytes after ENOMEM splice');

      for (const [rfd, wfd] of pipes) {
        proc.fds.close(rfd);
        proc.fds.close(wfd);
      }
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'closing all pipes should refund all charged bytes');

      // After freeing pipes, new pipe gets default 64 KiB again.
      const [rNew, wNew] = k.handlers[K.pipe2](task, A.O_NONBLOCK) as [number, number];
      assert.equal(k.handlers[K.fcntl](task, wNew, A.F_GETPIPE_SZ, 0), 65536);
      proc.fds.close(rNew);
      proc.fds.close(wNew);

      k.sendSignal(proc, A.SIG.KILL);
    } finally {
      t.stop();
    }
  });

  it('4. fetch network enforces aggregate request-body cap and charges box memoryBytes', async () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();

    // Part A: Box memoryBytes cap via backendKernel(k).
    const t = boot({ kernel: { limits: { memoryBytes: 4 << 20 } } });
    const k = t.kernel;
    try {
      const pending: Array<() => void> = [];
      const fakeFetch = async (_url: string, init?: RequestInit) => {
        const len = init?.body ? (init.body as Uint8Array).byteLength : 0;
        await new Promise<void>((resolve) => pending.push(resolve));
        return new Response(`got ${len}`, { status: 200 });
      };
      const net = new FetchBackend({ fetch: fakeFetch });
      net.attach(backendKernel(k));
      const baseMem = k.limits.usage().box.memoryBytes;

      const makeSink = () => {
        const chunks: Uint8Array[] = [];
        let closed = false;
        const sink: NetSink = {
          onData(d) { chunks.push(d.slice()); },
          onEnd() {},
          onWritable() {},
          onClose() { closed = true; },
        };
        return { sink, text: () => chunks.map((c) => dec.decode(c)).join(''), isClosed: () => closed };
      };

      const upload = async (conn: Awaited<ReturnType<FetchBackend['connect']>>, total: number, isClosed: () => boolean) => {
        conn.write(enc.encode(`POST /up HTTP/1.1\r\nHost: h.test\r\nContent-Length: ${total}\r\n\r\n`));
        const piece = new Uint8Array(256 << 10);
        let sent = 0;
        while (sent < total && !isClosed()) {
          const n = conn.write(piece.subarray(0, Math.min(piece.byteLength, total - sent)));
          if (n === 0) await new Promise((r) => setTimeout(r, 1));
          else sent += n;
        }
      };

      // Connection 1 buffers 2 MiB and waits in fakeFetch -> reflected in box.memoryBytes.
      const s1 = makeSink();
      const c1 = await net.connect('h.test', 80, s1.sink, 256 << 10);
      await upload(c1, 2 << 20, s1.isClosed);
      for (let i = 0; i < 50 && pending.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(pending.length, 1, 'first 2 MiB upload should reach fetch()');
      assert.ok(k.limits.usage().box.memoryBytes - baseMem >= (2 << 20), 'in-flight request body should be charged to box.memoryBytes');

      // Connection 2 tries to upload 3 MiB (2 + 3 = 5 MiB > 4 MiB box limit) -> 413 and memory limit hit.
      const s2 = makeSink();
      const c2 = await net.connect('h.test', 80, s2.sink, 256 << 10);
      await upload(c2, 3 << 20, s2.isClosed);
      for (let i = 0; i < 50 && !s2.isClosed(); i++) await new Promise((r) => setTimeout(r, 5));
      assert.match(s2.text(), /^HTTP\/1\.1 413 /, `expected 413 when exceeding box memoryBytes, got ${s2.text().slice(0, 80)}`);
      assert.ok(k.limits.usage().box.hits.some((h) => h.kind === 'memory'), 'box memory hit recorded');

      // Completing c1 releases the 2 MiB charge.
      pending[0]();
      for (let i = 0; i < 50 && k.limits.usage().box.memoryBytes > baseMem; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'completing fetch should release buffered body charge');
      net.close();
    } finally {
      t.stop();
    }

    // Part B: Standalone aggregate 128 MiB cap across connections (without box memoryBytes).
    {
      const net = new FetchBackend({ fetch: async () => await new Promise<Response>(() => {}) });
      const makeSink = () => {
        const chunks: Uint8Array[] = [];
        let closed = false;
        const sink: NetSink = {
          onData(d) { chunks.push(d.slice()); },
          onEnd() {},
          onWritable() {},
          onClose() { closed = true; },
        };
        return { sink, text: () => chunks.map((c) => dec.decode(c)).join(''), isClosed: () => closed };
      };
      const s1 = makeSink();
      const s2 = makeSink();
      const c1 = await net.connect('h.test', 80, s1.sink, 256 << 10);
      const c2 = await net.connect('h.test', 80, s2.sink, 256 << 10);
      const SIZE = 70 * 1024 * 1024;
      const piece = new Uint8Array(1 << 20);
      const upload = async (conn: typeof c1, isClosed: () => boolean) => {
        conn.write(enc.encode(`POST /x HTTP/1.1\r\nHost: h.test\r\nContent-Length: ${SIZE}\r\n\r\n`));
        let sent = 0;
        while (sent < SIZE && !isClosed()) {
          const n = conn.write(piece.subarray(0, Math.min(piece.byteLength, SIZE - sent)));
          if (n === 0) await new Promise((r) => setTimeout(r, 0));
          else sent += n;
        }
      };
      await Promise.all([upload(c1, s1.isClosed), upload(c2, s2.isClosed)]);
      for (let i = 0; i < 50 && !s1.isClosed() && !s2.isClosed(); i++) await new Promise((r) => setTimeout(r, 5));
      const got413 = /^HTTP\/1\.1 413 /.test(s1.text()) || /^HTTP\/1\.1 413 /.test(s2.text());
      assert.ok(got413, 'at least one of two concurrent 70 MiB uploads must fail with 413 at the 128 MiB aggregate cap');
      net.close();
    }
  });

  it('5. inotify enforces per-user 128 instance cap and charges watches/events to Limits with IN_Q_OVERFLOW', async () => {
    const t = boot({ kernel: { limits: { memoryBytes: 2 << 20 } } });
    const k = t.kernel;
    try {
      const rootProc = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'] });
      const userProc = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'], uid: 1000, gid: 1000 });
      const rootTask = mainTask(k, rootProc);
      const userTask = mainTask(k, userProc);
      k.limits.set(rootProc, A.RLIMIT_NOFILE, { cur: 1024n, max: 1024n });

      // Per-user limit: 128 instances succeed, 129th fails with EMFILE.
      const fds: number[] = [];
      for (let i = 0; i < 128; i++) {
        fds.push(k.handlers[K.inotify_init1](rootTask, A.IN_NONBLOCK) as number);
      }
      expectErrno(() => k.handlers[K.inotify_init1](rootTask, A.IN_NONBLOCK), E.MFILE, '129th inotify instance for uid 0');

      // Another user (uid 1000) has its own quota and still succeeds.
      const ufd = k.handlers[K.inotify_init1](userTask, A.IN_NONBLOCK) as number;
      assert.ok(ufd >= 0);
      userProc.fds.close(ufd);

      // Closing one frees a slot for uid 0.
      rootProc.fds.close(fds.pop()!);
      fds.push(k.handlers[K.inotify_init1](rootTask, A.IN_NONBLOCK) as number);

      // Watch a directory and generate alternating long-name events until memoryBytes (2 MiB) caps the queues.
      k.vfs.mkdir(k.hostCtx, k.hostCred, k.vfs.root, '/tmp/ino', 0o755, null);
      const longA = '/tmp/ino/' + 'a'.repeat(240);
      const longB = '/tmp/ino/' + 'b'.repeat(240);
      k.writeFile(longA, '1', 0o644);
      k.writeFile(longB, '2', 0o644);

      const baseMem = k.limits.usage().box.memoryBytes;
      for (const fd of fds) {
        k.handlers[K.inotify_add_watch](rootTask, fd, '/tmp/ino', A.IN_ALL_EVENTS);
      }
      for (let r = 0; r < 80; r++) {
        const f = await k.vfs.open(rootProc.fs, rootProc.cred, k.vfs.root, r & 1 ? longA : longB, A.O_RDONLY, 0, rootTask);
        f.ref();
        f.unref();
      }
      const peakUsage = k.limits.usage().box;
      assert.ok(peakUsage.memoryBytes > baseMem, 'queued inotify events should be charged to box.memoryBytes');
      assert.ok(peakUsage.memoryBytes <= (2 << 20), `box.memoryBytes must stay <= 2 MiB, got ${peakUsage.memoryBytes}`);
      assert.ok(peakUsage.hits.some((h) => h.kind === 'memory'), 'box memory hit should be recorded on inotify overflow');

      // Verify at least one instance received IN_Q_OVERFLOW.
      let sawOverflow = false;
      for (const fd of fds) {
        const file = rootProc.fds.get(fd);
        for (;;) {
          let buf: Uint8Array;
          try {
            buf = await file.read(rootTask, 65536);
          } catch (err) {
            if (err instanceof KError && err.errno === E.AGAIN) break;
            throw err;
          }
          const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          for (let off = 0; off < buf.byteLength; ) {
            const mask = view.getUint32(off + 4, true);
            const len = view.getUint32(off + 12, true);
            if (mask & A.IN_Q_OVERFLOW) sawOverflow = true;
            off += 16 + len;
          }
        }
      }
      assert.ok(sawOverflow, 'inotify queues refused by memory limit should emit IN_Q_OVERFLOW');

      // Closing all instances refunds everything cleanly.
      for (const fd of fds) rootProc.fds.close(fd);
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'closing all inotify instances should refund all charged bytes');
      k.sendSignal(rootProc, A.SIG.KILL);
      k.sendSignal(userProc, A.SIG.KILL);
    } finally {
      t.stop();
    }
  });

  it('6. SysV semaphores enforce SEMMNS/SEMMNI caps, charge Limits, and refund on IPC_RMID', async () => {
    const t = boot({ kernel: { limits: { memoryBytes: 4 << 20 } } });
    const k = t.kernel;
    try {
      const proc = await k.spawn({ path: '/bin/sleep', argv: ['sleep', '60'] });
      const task = mainTask(k, proc);
      const baseMem = k.limits.usage().box.memoryBytes;

      // SEMMNS (32000): one set of 32000 succeeds and is charged to box.memoryBytes; adding 1 more fails with ENOSPC.
      const big = k.ipc.semget(task, A.IPC_PRIVATE, 32000, A.IPC_CREAT | 0o600);
      assert.ok(big >= 0);
      const afterBig = k.limits.usage().box.memoryBytes;
      assert.equal(afterBig - baseMem, 32000 * 16, '32000 semaphores should charge 512000 bytes');
      expectErrno(() => k.ipc.semget(task, A.IPC_PRIVATE, 1, A.IPC_CREAT | 0o600), E.NOSPC, 'exceeding SEMMNS');

      // IPC_RMID refunds memory and frees SEMMNS slots.
      k.ipc.semctl(task, big, 0, A.IPC_RMID, null);
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'IPC_RMID should refund semaphore memory');

      // SEMMNI (1024): 1024 sets of 1 semaphore succeed; 1025th fails with ENOSPC.
      const ids: number[] = [];
      for (let i = 0; i < 1024; i++) ids.push(k.ipc.semget(task, A.IPC_PRIVATE, 1, A.IPC_CREAT | 0o600));
      expectErrno(() => k.ipc.semget(task, A.IPC_PRIVATE, 1, A.IPC_CREAT | 0o600), E.NOSPC, 'exceeding SEMMNI');
      for (const id of ids) k.ipc.semctl(task, id, 0, A.IPC_RMID, null);
      assert.equal(k.limits.usage().box.memoryBytes, baseMem, 'removing all sets should refund all memory');

      // Group memoryBytes limit refuses oversized semget with ENOMEM.
      const tight = await k.spawn({
        path: '/bin/sleep',
        argv: ['sleep', '60'],
        limits: { memoryBytes: 512 << 10 },
      });
      const tightTask = mainTask(k, tight);
      expectErrno(() => k.ipc.semget(tightTask, A.IPC_PRIVATE, 32000, A.IPC_CREAT | 0o600), E.NOMEM, 'semget past group memoryBytes');
      const gUsage = k.limits.usage().groups.find((g) => g.id === tight.group!.id);
      assert.ok(gUsage?.hits.some((h) => h.kind === 'memory'), 'group memory hit recorded for semget');

      k.sendSignal(tight, A.SIG.KILL);
      k.sendSignal(proc, A.SIG.KILL);
    } finally {
      t.stop();
    }
  });
});
