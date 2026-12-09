// Regression test for large-memory (>64 MiB) process fork/exec pooling:
// a process holding >64 MiB of live memory that forks repeatedly must reuse
// pooled linear memories (bounded created count, high reuse count) rather than
// allocating a fresh WebAssembly.Memory on every fork and leaking to GC.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';

describe('large-memory fork and exec pooling', { skip: !hasApp('python3') && 'needs Python' }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t.stop());

  it('reuses pooled memory across repeated forks of a >64 MiB live process with bounded creations', async () => {
    const forks = 20;
    const script = [
      'import os',
      'buf = bytearray(72 * 1024 * 1024)',
      'buf[0] = 0x5a; buf[-1] = 0xa5',
      `for _ in range(${forks}):`,
      '    pid = os.fork()',
      '    if pid == 0:',
      '        assert buf[0] == 0x5a and buf[-1] == 0xa5',
      '        os._exit(0)',
      '    _, st = os.waitpid(pid, 0)',
      '    assert st == 0',
      'print("ok", len(buf))',
    ].join('\n');

    const before = { ...t.kernel.memoryPool.stats };
    const r = await t.exec(['/usr/bin/python3', '-c', script], { timeoutMs: 60_000 });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout.trim(), `ok ${72 * 1024 * 1024}`);

    const after = t.kernel.memoryPool.stats;
    const created = after.created - before.created;
    const reused = after.reused - before.reused;
    assert.ok(created <= 4, `expected bounded memory creations (<=4), got created=${created} reused=${reused}`);
    assert.ok(reused >= forks - 2, `expected memory reuse close to ${forks} forks, got created=${created} reused=${reused}`);
  });

  it('reuses both large fork memory and small exec memory in fork+exec loops from a >64 MiB parent', { skip: !hasApp('busybox') && 'needs BusyBox' }, async () => {
    const runs = 10;
    const script = [
      'import os',
      'buf = bytearray(72 * 1024 * 1024)',
      'buf[0] = 1; buf[-1] = 2',
      `for _ in range(${runs}):`,
      '    pid = os.fork()',
      '    if pid == 0:',
      '        os.execv("/bin/true", ["/bin/true"])',
      '    _, st = os.waitpid(pid, 0)',
      '    assert st == 0',
      'print("sub_ok", buf[0], buf[-1])',
    ].join('\n');

    const before = { ...t.kernel.memoryPool.stats };
    const r = await t.exec(['/usr/bin/python3', '-c', script], { timeoutMs: 60_000 });
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout.trim(), 'sub_ok 1 2');

    const after = t.kernel.memoryPool.stats;
    const created = after.created - before.created;
    const reused = after.reused - before.reused;
    // Each iteration forks (large) and execs /bin/true (small): 20 acquisitions, bounded creations.
    assert.ok(created <= 5, `expected bounded creations (<=5), got created=${created} reused=${reused}`);
    assert.ok(reused >= runs * 2 - 4, `expected high reuse, got created=${created} reused=${reused}`);
  });

  it('reuses large memory across sequential >64 MiB spawns and drops large slots on settle()', async () => {
    const before = { ...t.kernel.memoryPool.stats };
    for (let i = 0; i < 6; i++) {
      const r = await t.exec(['/usr/bin/python3', '-c', 'b = bytearray(72 << 20); b[0] = 7; b[-1] = 9; print(b[0], b[-1])'], { timeoutMs: 30_000 });
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.equal(r.stdout.trim(), '7 9');
    }
    const after = t.kernel.memoryPool.stats;
    const created = after.created - before.created;
    const reused = after.reused - before.reused;
    assert.ok(created <= 2, `expected bounded creations (<=2), got created=${created} reused=${reused}`);
    assert.ok(reused >= 5, `expected reuse across sequential large spawns, got created=${created} reused=${reused}`);

    // Settling when quiet drops large-memory slots so idle tabs do not hold them indefinitely.
    t.kernel.workers.settle();
    assert.equal([...t.kernel.memoryPool.largeMemories()].length, 0);
  });
});
