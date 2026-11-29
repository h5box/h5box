// Files a thread reads without the kernel (src/kernel/lease.ts, docs/compat.md): programs see what they would
// see with every call served by the kernel (tests/programs/lease.c, whose expectations are Linux's), fewer
// calls reach the kernel, and what the host does to a file reaches the program that is reading it.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Snapshots } from '../../src/kernel/snapshot.ts';
import type { Process } from '../../src/kernel/task.ts';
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

  it('hands the file back when the host writes it, restores a snapshot over it, or another process looks at the descriptor', async () => {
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

      // Another process lists the descriptors: the offset it would find is the reader's.
      h = await hold(t, '/root/h');
      await h.ask('r', /r:4:cdef/);
      assert.equal(h.proc.leases.length, 1);
      const ls = await t.exec(['ls', `/proc/${h.proc.pid}/fd`]);
      assert.equal(ls.code, 0, ls.stderr);
      assert.match(ls.stdout, new RegExp(`(^|\\s)${h.fd}(\\s|$)`));
      assert.equal(h.proc.leases.length, 0);
      assert.equal(h.proc.fds.get(h.fd).pos, 6);
      await h.ask('r', /r:4:ghij/);

      // Closed by the program: closed in the kernel by the time it has said so.
      await h.ask('c', /c:0\r?\n/);
      assert.equal(h.proc.fds.has(h.fd), false);
      await h.ask('r', /r:-9:/);
      h.s.send('q\n');
      assert.equal(await h.s.exit, 0);
    } finally {
      t.stop();
    }
  });
});
