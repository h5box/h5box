// Kernel-call statistics (KernelOptions.stats, src/kernel/kstats.ts): off by
// default and then absent; when on, both sides of every call are counted and
// timed (queue, kernel, the way back), and so are the phases of starting,
// forking and exec'ing a program.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

describe('kernel statistics', () => {
  let on: TestKernel;
  let off: TestKernel;
  before(() => {
    on = boot({ kernel: { stats: true } });
    off = boot();
  });
  after(() => {
    on.stop();
    off.stop();
  });

  it('are off by default and change nothing a program sees', async () => {
    assert.equal(off.kernel.stats, null);
    const a = await off.exec(['procs']);
    const b = await on.exec(['procs']);
    assert.equal(a.code, 0, a.stderr + a.stdout);
    assert.equal(b.code, 0, b.stderr + b.stdout);
    const pids = (s: string) => s.replace(/\d+/g, 'N');
    assert.equal(pids(b.stdout), pids(a.stdout));
  });

  it('count and time each call on both sides, with its queue time and errors', async () => {
    const stats = on.kernel.stats!;
    stats.reset();
    const r = await on.exec(['sh', '-c', 'cat /nonexistent; echo done']);
    assert.equal(r.stdout, 'done\n');
    const { calls, queueHist, wakeHist } = stats.snapshot();
    const write = calls.write;
    assert.ok(write && write.n >= 1, JSON.stringify(calls));
    assert.equal(write.rtN, write.n);
    assert.ok(write.wall >= 0 && write.sync >= 0 && write.rt! >= write.wall, JSON.stringify(write));
    // The round trip is the queue, the kernel's part and the way back.
    assert.ok(write.wake! > 0 && write.queue + write.wall + write.wake! <= write.rt! * 1.05 + 0.01, JSON.stringify(write));
    assert.ok(wakeHist.reduce((s, [, n]) => s + n, 0) > 0);
    assert.equal(wakeHist.at(-1)![0], Infinity);
    assert.ok(calls.openat.errors.ENOENT >= 1, JSON.stringify(calls.openat));
    // Every call a WALI program sends is stamped, so its queue time is known.
    const queued = Object.values(calls).reduce((s, c) => s + c.queuedN, 0);
    assert.ok(queued > 0);
    assert.equal(queueHist.reduce((s, [, n]) => s + n, 0), queued);
    assert.equal(queueHist.at(-1)![0], Infinity);
  });

  it('are read from /proc/kstats, and reset by writing to it', async () => {
    assert.equal((await off.exec(['sh', '-c', 'cat /proc/kstats'])).code, 1);
    const r = await on.exec(['cat', '/proc/kstats']);
    assert.equal(r.code, 0, r.stderr);
    const snap = JSON.parse(r.stdout);
    assert.ok(snap.calls.openat.n >= 1 && Array.isArray(snap.queueHist) && Array.isArray(snap.wakeHist));
    assert.equal((await on.exec(['sh', '-c', 'echo reset > /proc/kstats'])).code, 0);
    const after = JSON.parse((await on.exec(['cat', '/proc/kstats'])).stdout);
    assert.ok(after.calls.openat.n < snap.calls.openat.n, 'the counts start again after a reset');
  });

  it('time the phases of start, fork and exec', async () => {
    const stats = on.kernel.stats!;
    stats.reset();
    const r = await on.exec(['procs']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    const { calls, phases } = stats.snapshot();
    assert.ok(calls.fork.n >= 1 && calls.execve.n >= 1, JSON.stringify(Object.keys(calls)));
    for (const name of ['start.wait', 'start.instantiate', 'start.first', 'fork.wait', 'fork.instantiate', 'fork.first',
      'fork.unwind', 'fork.rewind', 'fork.copy', 'fork.resume', 'exec.wait', 'exec.instantiate', 'exec.first']) {
      const p = phases[name];
      assert.ok(p && p.n >= 1 && p.ms >= 0, `${name}: ${JSON.stringify(phases)}`);
    }
    // A forked child resumes once per fork its parent made.
    assert.equal(phases['fork.resume'].n, phases['fork.copy'].n);
    stats.reset();
    assert.deepEqual(stats.snapshot().calls, {});
  });
});
