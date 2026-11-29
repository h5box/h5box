// Files a thread reads without the kernel (src/kernel/lease.ts, docs/compat.md): programs see what they would
// see with every call served by the kernel (tests/programs/lease.c, whose expectations are Linux's), fewer
// calls reach the kernel, and what the host does to a file reaches the program that is reading it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { E } from '../../src/shared/errno.ts';
import { K } from '../../src/shared/kcalls.ts';
import { MemFs } from '../../src/kernel/fs/memfs.ts';
import { KernelService } from '../../src/kernel/service.ts';
import { Snapshots } from '../../src/kernel/snapshot.ts';
import { mountBusy } from '../../src/kernel/sys/mount.ts';
import type { Process, Task } from '../../src/kernel/task.ts';
import { boot, type Session, type TestKernel } from './helpers.ts';

/** `lease hold PATH` on a terminal: the session, its process and the descriptor it holds. */
async function hold(t: TestKernel, path: string): Promise<{ s: Session; proc: Process; fd: number; ask(letter: string, answer: RegExp): Promise<void> }> {
  const s = await t.session(['/bin/lease', 'hold', path]);
  await s.waitFor(/held \d+/);
  const fd = Number(/held (\d+)/.exec(s.output)![1]);
  const proc = [...t.kernel.procs.values()].find((p) => p.argv[1] === 'hold' && p.argv[2] === path);
  assert.ok(proc, 'the process that holds the file');
  let from = s.output.length;
  const ask = async (letter: string, answer: RegExp): Promise<void> => {
    s.send(`${letter}\n`);
    await s.waitFor(answer);
    const said = s.output.slice(from);
    assert.match(said, answer);
    from = s.output.length;
  };
  return { s, proc, fd, ask };
}

describe('file leases', () => {
  for (const fileLeases of [true, false]) {
    it(`a program reads files as Linux has it, ${fileLeases ? 'answering what it can itself' : 'with every call the kernel\'s'} (tests/programs/lease.c)`, async () => {
      const t = boot({ kernel: { fileLeases } });
      try {
        const r = await t.exec(['/bin/lease'], { timeoutMs: 120_000 });
        assert.equal(r.code, 0, r.stderr + r.stdout);
        assert.equal(r.stdout, 'lease: ok\n');
        // Nothing stays open, and no lease outlives its process.
        for (const p of t.kernel.procs.values()) assert.deepEqual(p.leases, []);
      } finally {
        t.stop();
      }
    });
  }

  it('leaves open, fstat, read and close of a small file at one call to the kernel', async () => {
    const calls = async (fileLeases: boolean): Promise<Record<string, number>> => {
      const t = boot({ kernel: { stats: true, fileLeases } });
      try {
        assert.equal((await t.exec(['filescan', 'setup', '60'])).code, 0);
        t.kernel.stats!.reset();
        const r = await t.exec(['filescan', 'threads', '1', '60']);
        assert.equal(r.code, 0, r.stderr + r.stdout);
        const out: Record<string, number> = {};
        for (const [name, c] of Object.entries(t.kernel.stats!.snapshot().calls)) out[name] = c.n;
        return out;
      } finally {
        t.stop();
      }
    };
    const on = await calls(true);
    const off = await calls(false);
    const n = (c: Record<string, number>, name: string): number => c[name] ?? 0;
    // (One descriptor of the program's own start-up is read and closed through the kernel either way.)
    assert.ok(n(off, 'read') >= 120 && n(off, 'fstat_fixed') >= 60 && n(off, 'close') >= 60, JSON.stringify(off));
    assert.equal(n(on, 'openat'), n(off, 'openat'), 'as many opens');
    assert.ok(n(on, 'read') <= 2 && n(on, 'fstat_fixed') <= 2 && n(on, 'close') <= 2 && n(on, 'lease_pread') === 0, JSON.stringify(on));
  });

  it('is off while every call is traced', async () => {
    const t = boot({ trace: true });
    try {
      assert.equal(t.kernel.fileLeases, false);
      const r = await t.exec(['cat', '/etc/hostname']);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(t.logs.some((l) => / read\(/.test(l)), 'the read is a call, and shown');
    } finally {
      t.stop();
    }
  });

  it('hands the file back when the host writes it, restores a snapshot over it, or another process opens the descriptor', async () => {
    const t = boot();
    try {
      // The host replaces the contents under a reader at offset 2.
      t.kernel.writeFile('/root/h', '0123456789');
      let h = await hold(t, '/root/h');
      assert.equal(h.proc.leases.length, 1, 'the program reads the file itself');
      await h.ask('r', /r:4:2345/);
      await h.ask('s', /s:10\r?\n/);
      assert.equal(h.proc.leases.length, 1);
      t.kernel.writeFile('/root/h', 'abcdefghijklmnop');
      assert.equal(h.proc.leases.length, 0);
      await h.ask('s', /s:16\r?\n/);
      await h.ask('r', /r:4:ghij/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);

      // A snapshot restored while the process is kept.
      const snaps = new Snapshots(t.kernel);
      t.kernel.writeFile('/root/snap', 'SNAPSHOT-CONTENT');
      const { id } = snaps.take();
      t.kernel.writeFile('/root/snap', 'later');
      h = await hold(t, '/root/snap');
      assert.equal(h.proc.leases.length, 1);
      await h.ask('s', /s:5\r?\n/);
      snaps.restore(id, { processes: 'keep' });
      assert.equal(h.proc.leases.length, 0);
      await h.ask('s', /s:16\r?\n/);
      await h.ask('r', /r:4:APSH/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);

      // Another process opens the file by the descriptor's link in /proc: the kernel looks the descriptor up for
      // it, and from then on has the offset the reader left.
      h = await hold(t, '/root/h');
      await h.ask('r', /r:4:cdef/);
      assert.equal(h.proc.leases.length, 1);
      const cat = await t.exec(['cat', `/proc/${h.proc.pid}/fd/${h.fd}`]);
      assert.equal(cat.code, 0, cat.stderr);
      assert.equal(cat.stdout, 'abcdefghijklmnop');
      assert.equal(h.proc.leases.length, 0);
      assert.equal(h.proc.fds.held(h.fd).file.pos, 6);
      await h.ask('r', /r:4:ghij/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);
    } finally {
      t.stop();
    }
  });

  it('keeps the file with its reader while the kernel only looks at who has what open', async () => {
    const t = boot();
    try {
      const k = t.kernel;
      k.mkdirp('/mnt/held', 0o755);
      const mount = k.vfs.mount('/mnt/held', new MemFs(k, 'tmpfs'), { source: 'test', fstype: 'tmpfs' });
      k.writeFile('/mnt/held/f', '0123456789abcdef');
      const h = await hold(t, '/mnt/held/f');
      assert.equal(h.proc.leases.length, 1, 'the program reads the file itself');

      // The descriptors of the process, listed by another (ls reads the directory and looks at each name).
      const ls = await t.exec(['ls', `/proc/${h.proc.pid}/fd`]);
      assert.equal(ls.code, 0, ls.stderr);
      assert.match(ls.stdout, new RegExp(`(^|\\s)${h.fd}(\\s|$)`));
      assert.equal(h.proc.leases.length, 1, 'after /proc/<pid>/fd was listed');
      // What keeps a mount busy (umount, a volume detached), and what serves a port (box.stopPortal()).
      assert.match(mountBusy(k, mount) ?? '', /has \/mnt\/held\/f open/);
      assert.equal(h.proc.leases.length, 1, 'after the mount was checked for use');
      assert.deepEqual(new KernelService(k, () => {}).portService(8080).holders, []);
      assert.equal(h.proc.leases.length, 1, 'after the holders of a port were looked up');
      // The reader went on by itself all the while: its offset is in its lease word, not in the kernel.
      await h.ask('r', /r:4:2345/);
      assert.equal(h.proc.leases.length, 1);
      assert.equal(h.proc.fds.held(h.fd).file.pos, 0, 'the offset the kernel has is the one of the open');

      // Closed by the program, which the kernel learns at its next call: before the program has said so here.
      // From then on nothing is open on the mount, without anyone having looked the descriptor up.
      await h.ask('c', /c:0\r?\n/);
      assert.equal(h.proc.leases.length, 0, 'closed in the kernel as the process next called');
      assert.throws(() => h.proc.fds.held(h.fd), /EBADF/);
      assert.equal(mountBusy(k, mount), null);
      await h.ask('r', /r:-9:/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);
    } finally {
      t.stop();
    }
  });

  it('takes back at once what a thread held when it ends, and what an image held when another replaces it', async () => {
    const t = boot();
    try {
      t.kernel.writeFile('/root/h', '0123456789abcdef');
      const h = await hold(t, '/root/h');
      const leases = (): number => h.proc.leases.length;
      await h.ask('r', /r:4:2345/);
      assert.equal(leases(), 1);

      // Another thread opens the file, reads 2 bytes and ends: the descriptor stays, with the offset in the kernel.
      await h.ask('t', /t:\d+\r?\n/);
      const theirs = Number(/t:(\d+)/.exec(h.s.output)![1]);
      const deadline = performance.now() + 5000;
      while (h.proc.threads.size !== 1 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(h.proc.threads.size, 1, 'the thread is gone');
      assert.equal(leases(), 1, 'what the thread held went with it');
      assert.ok(h.proc.fds.held(theirs).file.lease === null && h.proc.fds.held(h.fd).file.lease !== null);
      assert.equal(h.proc.fds.held(theirs).file.pos, 2);
      await h.ask('u', /u:4:2345/);

      // The program starts anew in the same process: the descriptors stay open, the new image knows of no lease.
      h.s.send('x\n');
      await h.s.waitFor(/held \d+/);
      const again = Number(/held (\d+)\s*$/.exec(h.s.output)![1]);
      assert.notEqual(again, h.fd);
      assert.equal(leases(), 1, 'only what the new image opened');
      assert.ok(h.proc.fds.held(again).file.lease !== null && h.proc.fds.held(h.fd).file.lease === null);
      assert.equal(h.proc.fds.held(h.fd).file.pos, 6, 'the offset the old image left');
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);
    } finally {
      t.stop();
    }
  });

  it('gives a thread bytes without moving anything only of a file that thread has a lease on', async () => {
    const t = boot();
    try {
      const k = t.kernel;
      k.writeFile('/root/h', '0123456789abcdef');
      const h = await hold(t, '/root/h');
      const task: Task = h.proc.threads.values().next().value!;
      const fetch = (by: Task, fd: number): unknown => k.handlers[K.lease_pread]!(by, fd, 4, 6);
      assert.equal(Buffer.from(fetch(task, h.fd) as Uint8Array).toString(), '6789');
      assert.equal(h.proc.leases.length, 1, 'which ends no lease');
      // Not of a file another thread has the lease on, nor of one that is no file with bytes at all (the terminal).
      assert.equal(fetch(Object.create(task) as Task, h.fd), -E.STALE);
      assert.equal(fetch(task, 0), -E.STALE);
      // Nor once the lease is over: what the file holds now is for a read to tell, with the checks of a read.
      k.writeFile('/root/h', 'abcdefghijklmnop');
      assert.equal(h.proc.leases.length, 0);
      assert.equal(fetch(task, h.fd), -E.STALE);
      await h.ask('r', /r:4:cdef/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);
    } finally {
      t.stop();
    }
  });

  for (const [letter, how] of [['z', 'sleeps'], ['f', 'waits on a futex']] as const) {
    it(`tells the kernel of a file it closed before it ${how}, with no call to make for as long`, async () => {
      const t = boot();
      try {
        const k = t.kernel;
        k.mkdirp('/mnt/held', 0o755);
        const mount = k.vfs.mount('/mnt/held', new MemFs(k, 'tmpfs'), { source: 'test', fstype: 'tmpfs' });
        k.writeFile('/mnt/held/f', '0123456789abcdef');
        const h = await hold(t, '/mnt/held/f');
        assert.equal(h.proc.leases.length, 1, 'the program reads the file itself');
        // It says what it is about to do, closes the file and waits a minute. The file is closed in the kernel
        // while it waits: the test looks without looking the descriptor up, which would close it too.
        await h.ask(letter, new RegExp(`${letter}:closing\\r?\\n`));
        const leases = (): number => h.proc.leases.length;
        const deadline = performance.now() + 5000;
        while (leases() !== 0 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
        assert.equal(leases(), 0, 'closed in the kernel while the program waits');
        assert.throws(() => h.proc.fds.held(h.fd), /EBADF/);
        assert.equal(mountBusy(k, mount), null);
        assert.doesNotMatch(h.s.output, /woke/, 'the program is still waiting');
        k.sendSignal(h.proc, 9);
        assert.equal(await h.s.exit, 9, 'killed, as the wait status has it');
      } finally {
        t.stop();
      }
    });
  }
});
