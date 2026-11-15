// Memory recycling: processes started one after another run in the memories
// of finished ones, and never see what those left behind.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CH_STATE, ST_IDLE, ST_REQUEST, ST_WAITING } from '../../src/shared/channel.ts';
import type { Process } from '../../src/kernel/task.ts';
import { boot, type TestKernel } from './helpers.ts';

describe('memory reuse', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  const stats = (): { created: number; reused: number; pooled: number; unsafe: number } => ({
    ...t.kernel.memoryPool.stats,
  });
  const pagesOf = (out: string): number => Number(/pages=(\d+)/.exec(out)?.[1]);

  /**
   * Starts `argv` on a terminal, waits for `marker` in its output, then
   * until its thread sits in channel state `state`.
   */
  async function startAndWait(argv: string[], state: number, marker = ''): Promise<Process> {
    const tty = t.kernel.createTty();
    let out = '';
    tty.onOutput = (d) => (out += new TextDecoder().decode(d));
    const proc = await t.kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: [], tty });
    const hdr = t.kernel.tasks.get(proc.pid)!.server!.channel.hdr;
    for (let i = 0; !out.includes(marker) || Atomics.load(hdr, CH_STATE) !== state; i++) {
      assert.ok(i < 2000, `${argv.join(' ')} never got there`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return proc;
  }

  it('a new process never sees what an earlier one left in memory', async () => {
    const dirty = await t.exec(['reuse', 'dirty']);
    assert.equal(dirty.code, 0, dirty.stderr);
    const check = await t.exec(['reuse', 'check']);
    assert.equal(check.code, 0, check.stderr + check.stdout);
    // It ran in the memory the first one grew (a new one would be smaller).
    assert.equal(pagesOf(check.stdout), pagesOf(dirty.stdout));
    assert.ok(stats().reused >= 1);
  });

  it('a forked child gets its parent\'s exact size and contents in a reused memory', async () => {
    // Two memories smaller than the parent will be when it forks.
    await Promise.all([t.exec(['reuse', 'dirty']), t.exec(['reuse', 'dirty'])]);
    const before = stats();
    const r = await t.exec(['reuse', 'fork']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^fork ok pages=\d+\n$/);
    assert.equal(stats().reused - before.reused, 2, 'parent and child both reused a memory');
  });

  it('fork, exec, threads and shell scripts keep working over many reuses', async () => {
    const before = stats();
    const programs: [string[], RegExp][] = [
      [['procs'], /procs ok\n$/],
      [['threads'], /^threads ok counter=80000\n$/],
      [['jmp'], /jmp ok\n$/],
      [['reuse', 'check'], /^check ok/],
    ];
    for (let i = 0; i < 3; i++) {
      for (const [argv, marker] of programs) {
        const r = await t.exec(argv);
        assert.equal(r.code, 0, `${argv.join(' ')} (round ${i}): ${r.stderr}${r.stdout}`);
        assert.match(r.stdout, marker);
      }
    }
    const sh = await t.exec(['sh', '-c', Array.from({ length: 40 }, (_, i) => `echo ${i}`).join('; ')]);
    assert.equal(sh.code, 0, sh.stderr);
    assert.equal(sh.stderr, '');
    assert.equal(sh.stdout.split('\n').filter(Boolean).length, 40);
    const s = stats();
    assert.ok(s.reused - before.reused >= 100, `only ${s.reused - before.reused} reuses`);
    // New memories: as many as were alive at once (procs runs six processes
    // at a time), plus one for each memory dropped because a thread was
    // still in user code when its process exited (threads, now and then).
    const created = s.created - before.created;
    assert.ok(created <= 8 + s.unsafe - before.unsafe, `${created} new memories`);
  });

  it('a process killed in user code leaves its memory to the garbage collector', async () => {
    const before = stats();
    const proc = await startAndWait(['reuse', 'spin'], ST_IDLE, 'spinning');
    t.kernel.sendSignal(proc, 9);
    await t.kernel.waitExit(proc);
    assert.equal(stats().unsafe, before.unsafe + 1);
    assert.equal(stats().pooled, before.pooled);
    const check = await t.exec(['reuse', 'check']);
    assert.equal(check.code, 0, check.stderr);
  });

  it('a process killed while blocked (kernel call, futex, sleep) gives its memory back', async () => {
    for (const [argv, state] of [
      [['reuse', 'futex'], ST_WAITING],
      [['sleep', '60'], ST_WAITING],
      [['cat'], ST_REQUEST],
    ] as [string[], number][]) {
      const before = stats();
      const proc = await startAndWait(argv, state);
      t.kernel.sendSignal(proc, 9);
      await t.kernel.waitExit(proc);
      assert.equal(stats().pooled, before.pooled + 1, argv.join(' '));
      assert.equal(stats().unsafe, before.unsafe, argv.join(' '));
      const check = await t.exec(['reuse', 'check']);
      assert.equal(check.code, 0, check.stderr);
    }
  });
});
