// The kernel's worker pool (kernel/workerpool.ts) with stand-in workers: what
// it hands out first, how many it keeps, and when the memories that idle
// heaps keep alive make it end workers.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { WorkerLike } from '../../src/kernel/platform.ts';
import { WorkerPool, type WorkerReuse } from '../../src/kernel/workerpool.ts';
import { CHANNEL_PROTOCOL } from '../../src/shared/channel.ts';

class FakeWorker implements WorkerLike {
  static made = 0;
  readonly n = ++FakeWorker.made;
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  ended = false;
  postMessage(): void {}
  terminate(): void {
    this.ended = true;
  }
  /** What a process worker says when it has loaded or let go of a process (one of another build: its `protocol`). */
  ready(held: [number, number][] = [], received = Infinity, protocol = CHANNEL_PROTOCOL): void {
    this.onmessage?.({ type: 'ready', held, received, protocol });
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

function pool(opts: { floor?: number; inUse?: WebAssembly.Memory[]; reuse?: boolean | WorkerReuse } = {}) {
  const made: FakeWorker[] = [];
  const logs: string[] = [];
  const late: unknown[] = [];
  const p = new WorkerPool({
    create: () => {
      const w = new FakeWorker();
      made.push(w);
      return w;
    },
    floor: opts.floor ?? 2,
    reuse: opts.reuse ?? true,
    inUse: () => opts.inUse ?? [],
    log: (_level, m) => logs.push(m),
    late: (msg) => late.push(msg),
  });
  return { p, made, logs, late };
}

/** A worker given back: its thread is released, it unwinds and says it is ready, holding `held`. */
function back(p: WorkerPool, w: WorkerLike, held: [number, number][] = []): boolean {
  let released = false;
  p.giveBack(w, () => (released = true));
  if (released) (w as FakeWorker).ready(held);
  return released;
}

describe('worker pool', () => {
  it('keeps the floor started, hands out the ready ones first and the oldest of those still loading', async () => {
    const { p, made } = pool({ floor: 3 });
    p.start();
    await tick();
    assert.equal(made.length, 3);
    // None ready yet: the oldest first.
    assert.equal(p.take(), made[0]);
    made[2].ready();
    assert.equal(p.take(), made[2], 'a ready one before one still loading');
    p.stop();
  });

  it('takes back a worker whose thread is released, and hands it out before fresh ones', async () => {
    const { p, made } = pool();
    p.start();
    await tick();
    for (const w of made) w.ready();
    const w = p.take();
    assert.equal(back(p, w), true);
    assert.equal(p.take(), w);
    assert.equal(p.stats().reused, 1);
    // A thread that cannot unwind (killed in user code): the worker is ended.
    p.giveBack(w, null);
    assert.equal((w as FakeWorker).ended, true);
    p.stop();
  });

  it('hands out a used worker (ready or releasing) before a fresh one that became ready later', async () => {
    const { p, made } = pool({ floor: 2 });
    p.start();
    await tick();
    assert.equal(made.length, 2);
    made[0].ready();
    const hot = p.take();
    assert.equal(hot, made[0]);
    // Refill adds a third fresh worker while `hot` is busy.
    await tick();
    assert.equal(made.length, 3);
    // `hot` returns and is ready, then both fresh workers finish loading after it.
    assert.equal(back(p, hot), true);
    made[1].ready();
    made[2].ready();
    assert.equal(p.take(), hot, 'ready used worker beats fresh workers that became ready later');
    assert.equal(p.stats().reused, 1);
    // `hot` is releasing (unwinding) while fresh workers are already ready: still preferred over cold ones.
    let released = false;
    p.giveBack(hot, () => (released = true));
    assert.equal(released, true);
    assert.equal(p.take(), hot, 'releasing used worker beats ready fresh workers');
    assert.equal(p.stats().reused, 2);
    // Once no used worker is idle, a ready fresh worker is handed out next.
    const cold = p.take();
    assert.ok(cold === made[1] || cold === made[2]);
    assert.equal(p.stats().reused, 2);
    p.stop();
  });

  it('passes on what a worker given back says besides that it is ready: its thread posted it before it ended', async () => {
    const { p, late } = pool();
    p.start();
    await tick();
    const w = p.take() as FakeWorker;
    let released = false;
    p.giveBack(w, () => (released = true));
    assert.ok(released);
    // The kernel stopped listening when the thread ended; this was on its way then.
    const module = { type: 'arm64-module', cache: 1, record: 2048, module: null };
    w.onmessage!(module);
    w.ready();
    assert.deepEqual(late, [module]);
    assert.equal(p.take(), w, 'and it is ready');
  });

  it('never reuses a worker that ran a JavaScript executable', async () => {
    const { p } = pool({ floor: 0 });
    p.start();
    const w = p.take();
    p.taint(w);
    assert.equal(back(p, w), false, 'its thread is not released');
    assert.equal((w as FakeWorker).ended, true);
  });

  it('ends a worker of another build when it says it is ready, says so once, and starts no more ahead of need', async () => {
    const { p, made, logs } = pool({ floor: 3 });
    p.start();
    await tick();
    assert.equal(made.length, 3);
    // An idle one: ended at once. One handed out still loading: the kernel fails its thread (false), it is never reused.
    made[0].onmessage?.({ type: 'ready', held: [], received: 0 });
    const out = p.take();
    assert.equal(p.ready(out, [], 0, CHANNEL_PROTOCOL - 1), false);
    assert.equal(back(p, out), false);
    for (const w of made.slice(1)) if (w !== out) w.ready([], 0, CHANNEL_PROTOCOL + 1);
    await tick();
    assert.ok(made.every((w) => w.ended), 'all of them are ended');
    assert.equal(made.length, 3, 'and none started in their place');
    assert.equal(logs.filter((l) => l.includes('different builds')).length, 1, logs.join('\n'));
    assert.equal(p.stats().idle, 0);
    p.stop();
  });

  it('keeps at most 8 idle', async () => {
    const { p } = pool({ floor: 0 });
    p.start();
    const out = Array.from({ length: 12 }, () => p.take());
    const kept = out.filter((w) => back(p, w)).length;
    assert.equal(kept, 8);
    assert.equal(p.stats().idle, 8);
    p.stop();
  });

  it('ends the idle workers whose heaps keep more than 16 memories alive that no process uses', async () => {
    const live = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const { p } = pool({ floor: 0, inUse: [live] });
    p.start();
    const [a, b, c] = [p.take(), p.take(), p.take()];
    const liveId = p.send(a, live);
    // Eight memories each, the one in use besides: 16 pinned, within the bound.
    back(p, a, [[liveId, 65536], ...Array.from({ length: 8 }, (_, i): [number, number] => [100 + i, 65536])]);
    back(p, b, Array.from({ length: 8 }, (_, i): [number, number] => [200 + i, 65536]));
    assert.deepEqual([p.stats().idle, p.stats().pinned], [2, 16]);
    // One more: both holders go, and this one too.
    back(p, c, [[300, 65536]]);
    assert.deepEqual([p.stats().idle, p.stats().pinned], [0, 0]);
    assert.ok([a, b, c].every((w) => (w as FakeWorker).ended));
    p.stop();
  });

  it('ends them past 256 MiB too, and a busy holder when it comes back', async () => {
    const { p } = pool({ floor: 0 });
    p.start();
    const [a, b] = [p.take(), p.take()];
    back(p, a, [[1, 200 << 20]]);
    const busy = p.take();
    assert.equal(busy, a);
    back(p, b, [[2, 100 << 20]]);
    // Over 256 MiB: the idle one (b) goes now; a, out again, is ended when it is given back.
    assert.equal((b as FakeWorker).ended, true);
    assert.equal(back(p, a), false);
    assert.equal((a as FakeWorker).ended, true);
    assert.equal(p.stats().pinned, 0);
    p.stop();
  });

  it('when the host refuses a memory, ends every idle worker that keeps one alive', async () => {
    const { p, logs } = pool({ floor: 0 });
    p.start();
    const [a, b] = [p.take(), p.take()];
    back(p, a, [[1, 65536]]);
    back(p, b);
    p.unpin(true);
    assert.equal((a as FakeWorker).ended, true);
    assert.equal((b as FakeWorker).ended, false, 'b holds nothing');
    assert.match(logs.join('\n'), /keep 1 memories alive: a new one was refused/);
    p.stop();
  });

  it('with reuse off, ends every worker that comes back', async () => {
    const { p } = pool({ floor: 0, reuse: false });
    p.start();
    const w = p.take();
    assert.equal(back(p, w), false);
    assert.equal((w as FakeWorker).ended, true);
    p.stop();
  });

  it('with shareHeld off, a memory a worker may still hold an instance on does not serve another process', async () => {
    const m = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    const { p } = pool({ floor: 0, reuse: { shareHeld: false } });
    p.start();
    const w = p.take();
    p.send(w, m);
    assert.equal(p.mayShare(m), false, 'sent, not reported since');
    back(p, w, [[p.send(w, m), 65536]]);
    assert.equal(p.mayShare(m), false, 'reported still held');
    const later = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
    p.send(w, later);
    p.ready(w, [], 2, CHANNEL_PROTOCOL);
    assert.equal(p.mayShare(m), true, 'reported collected');
    assert.equal(p.mayShare(later), false, 'sent after what the report covers');
    const { p: lax } = pool({ floor: 0 });
    lax.send(lax.take(), m);
    assert.equal(lax.mayShare(m), true, 'shareHeld defaults to true');
    p.stop();
  });

  it('once quiet, ends the used workers and keeps as many fresh ones as the last burst had out at once', async () => {
    const { p } = pool({ floor: 2 });
    p.start();
    await tick();
    const out = Array.from({ length: 5 }, () => p.take());
    for (const w of out) back(p, w);
    p.settle();
    await tick();
    const s = p.stats();
    assert.deepEqual([s.target, s.idle, s.busy], [5, 5, 0]);
    assert.ok(out.every((w) => (w as FakeWorker).ended), 'the used ones are gone');
    // A quiet stretch with one start at a time: back to the floor.
    back(p, p.take());
    p.settle();
    await tick();
    assert.deepEqual([p.stats().target, p.stats().idle], [2, 2]);
    p.stop();
  });

  it('warm() pre-starts idle workers up to CAP, settles back to floor automatically after IDLE_MS, and ignores floor=0', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const { p, made } = pool({ floor: 2 });
      p.start();
      t.mock.timers.tick(0);
      assert.equal(p.stats().idle, 2);
      p.warm(4);
      t.mock.timers.tick(0);
      assert.deepEqual([p.stats().target, p.stats().idle], [4, 4]);
      // Quiet timer (IDLE_MS = 30s) must be armed by warm() and reclaim excess workers automatically.
      t.mock.timers.tick(29_999);
      assert.deepEqual([p.stats().target, p.stats().idle], [4, 4]);
      t.mock.timers.tick(1);
      assert.deepEqual([p.stats().target, p.stats().idle], [2, 2], 'automatically settled back to floor after IDLE_MS');
      assert.equal(made.filter((w) => w.ended).length, 2);

      p.warm(99);
      t.mock.timers.tick(0);
      assert.deepEqual([p.stats().target, p.stats().idle], [8, 8], 'clamped to CAP');
      t.mock.timers.tick(30_000);
      assert.deepEqual([p.stats().target, p.stats().idle], [2, 2]);
      p.stop();
      assert.ok(made.every((w) => w.ended));

      // When floor === 0 (workerPool: 0), warm() must not spin up idle workers.
      const disabled = pool({ floor: 0 });
      disabled.p.start();
      disabled.p.warm(4);
      t.mock.timers.tick(0);
      assert.deepEqual([disabled.p.stats().target, disabled.p.stats().idle, disabled.made.length], [0, 0, 0]);
      disabled.p.stop();
    } finally {
      t.mock.timers.reset();
    }
  });

  it('giveBack() evicts cold workers before killing returning hot workers when idle is full (6-way burst after warm(4) and warm(8) reuse)', async () => {
    const { p, made } = pool({ floor: 2 });
    p.start();
    await tick();
    p.warm(4);
    await tick();
    for (const w of made) w.ready();
    assert.equal(made.length, 4);

    // 6-way burst while warm(4) refills 4 cold workers into idle (leaving only 4 of 8 slots empty).
    const burst = Array.from({ length: 6 }, () => p.take()) as FakeWorker[];
    await tick();
    const refilled = made.slice(6);
    assert.equal(refilled.length, 4);
    for (const w of refilled) w.ready();
    assert.equal(p.stats().idle, 4);

    // All 6 hot workers must be kept by evicting 2 cold workers rather than killing hot workers.
    for (const w of burst) assert.equal(back(p, w), true, 'returning hot worker must not be killed while cold slots exist');
    assert.ok(burst.every((w) => !w.ended), 'all 6 hot workers survive');
    assert.equal(refilled.filter((w) => w.ended).length, 2, '2 cold workers evicted to stay at CAP');
    assert.equal(p.stats().idle, 8);

    // The next 6 takes reuse all 6 hot workers.
    const next = Array.from({ length: 6 }, () => p.take()) as FakeWorker[];
    assert.equal(new Set(next).size, 6);
    assert.ok(next.every((w) => burst.includes(w)));
    assert.equal(p.stats().reused, 6);
    p.stop();

    // At warm(8), refill keeps 8 cold slots full while a task runs; giveBack() evicts a loading cold worker first and preserves reuse.
    const w8 = pool({ floor: 2 });
    w8.p.start();
    w8.p.warm(8);
    await tick();
    for (const w of w8.made) w.ready();
    const readyCold = [...w8.made];
    let hot: FakeWorker | null = null;
    for (let i = 0; i < 5; i++) {
      const w = w8.p.take() as FakeWorker;
      if (hot === null) hot = w;
      else assert.equal(w, hot, `iteration ${i} reuses the hot worker`);
      await tick(); // refill() adds a loading cold worker back to CAP
      assert.equal(back(w8.p, w), true);
      assert.equal(w.ended, false);
    }
    assert.equal(w8.p.stats().reused, 4);
    assert.equal(readyCold.filter((w) => w !== hot && !w.ended).length, 7, 'loading cold worker evicted before ready cold workers');
    w8.p.stop();
  });

  it('settle() ends used workers before trimming excess fresh workers so ready fresh workers are not churned', async () => {
    const { p, made } = pool({ floor: 2 });
    p.start();
    await tick();
    made[0].ready();
    made[1].ready();
    const h1 = p.take() as FakeWorker;
    const h2 = p.take() as FakeWorker;
    await tick();
    assert.equal(made.length, 4);
    // Hot workers return first, then the two refilled fresh workers become ready after them:
    // idle is now [h1(used), h2(used), made[2](fresh), made[3](fresh)].
    assert.equal(back(p, h1), true);
    assert.equal(back(p, h2), true);
    made[2].ready();
    made[3].ready();
    p.warm(Number.NaN);
    assert.equal(p.stats().target, 2);

    p.settle();
    await tick();
    assert.equal(h1.ended, true);
    assert.equal(h2.ended, true);
    assert.equal(made[2].ended, false, 'ready fresh worker preserved across settle');
    assert.equal(made[3].ended, false, 'ready fresh worker preserved across settle');
    assert.equal(made.length, 4, 'no replacement workers created after settle');
    assert.deepEqual([p.stats().target, p.stats().idle, p.stats().ready], [2, 2, 2]);
    p.stop();
  });
});
