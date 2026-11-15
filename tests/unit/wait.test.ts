import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WaitQueue, sleepOn } from '../../src/kernel/wait.ts';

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
});
