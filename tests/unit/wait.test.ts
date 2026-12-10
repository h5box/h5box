import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WaitQueue, sleepOn, type Sleeper, type Waiter } from '../../src/kernel/wait.ts';

describe('wait queues', () => {
  it('wakes a sleeper and reports a timeout', async () => {
    const q = new WaitQueue();
    const woken = sleepOn(null, q, 10_000);
    q.wake();
    assert.equal(await woken, false);
    assert.equal(q.size, 0);
    assert.equal(await sleepOn(null, q, 5), true);
  });

  it('arms a timeout longer than a host timer can take in stages', async () => {
    const real = globalThis.setTimeout;
    const armed: { fn: () => void; ms: number }[] = [];
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      armed.push({ fn, ms });
      return 0;
    }) as unknown as typeof setTimeout;
    try {
      let done: boolean | null = null;
      const p = sleepOn(null, new WaitQueue(), 0x7fffffff + 1000).then((timedOut) => (done = timedOut));
      assert.deepEqual(armed.map((a) => a.ms), [0x7fffffff]);
      armed[0].fn();
      assert.equal(done, null, 'the first stage must not end the sleep');
      assert.deepEqual(armed.map((a) => a.ms), [0x7fffffff, 1000]);
      armed[1].fn();
      assert.equal(await p, true);
    } finally {
      globalThis.setTimeout = real;
    }
  });

  it('clears Waiter.owner after wake and interrupt so finished waiters do not retain sleepers', async () => {
    const q = new WaitQueue();
    const sleeper: Sleeper = { waiter: null, hasInterruptingSignal: () => false };
    const current = (s: Sleeper): Waiter | null => s.waiter;

    const p1 = sleepOn(sleeper, q);
    const w1 = current(sleeper);
    assert.ok(w1 !== null);
    q.wake();
    assert.equal(await p1, false);
    assert.equal(current(sleeper), null);
    assert.equal((w1 as unknown as { owner: Sleeper | null }).owner, null);

    const p2 = sleepOn(sleeper, q);
    const w2 = current(sleeper);
    assert.ok(w2 !== null);
    w2.interrupt();
    await assert.rejects(p2);
    assert.equal(current(sleeper), null);
    assert.equal((w2 as unknown as { owner: Sleeper | null }).owner, null);
  });
});
