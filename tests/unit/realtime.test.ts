import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoxRealtime, createDoorbell } from '../../src/shared/channel.ts';

/** A host clock, as one worker reads it, that moves only when told. */
function hostClock(ms: number): { now: () => number; advance: (by: number) => void } {
  let t = ms;
  return { now: () => t, advance: (by) => (t += by) };
}

const SECOND = 1000;
const DAY = 86400 * SECOND;
/** A whole second in 2025, as sysmisc.c sets the clock. */
const T = 1_750_000_000 * SECOND;

describe('the box wall clock (BoxRealtime)', () => {
  it('never reads earlier than the time just set, in a worker whose host clock is behind the kernel', () => {
    const doorbell = createDoorbell();
    // Each worker's performance.timeOrigin is its own: here the kernel's clock is 0.7 ms ahead.
    const kernelHost = hostClock(1_763_000_000_123.4567);
    const procHost = hostClock(kernelHost.now() - 0.7);
    const kernel = new BoxRealtime(doorbell, kernelHost.now);
    const proc = new BoxRealtime(doorbell, procHost.now);
    assert.equal(proc.now(), procHost.now(), 'never set, it is the host clock');

    const set = T + 365 * DAY;
    kernel.set(set);
    const offset = set - kernelHost.now();
    assert.equal(Math.floor((procHost.now() + offset) / SECOND), set / SECOND - 1, 'the offset alone: the second before');
    for (const by of [0, 0.002, 0.3, 0.69]) {
      kernelHost.advance(by);
      procHost.advance(by);
      assert.equal(Math.floor(proc.now() / SECOND), set / SECOND, `${by} ms on`);
      assert.ok(proc.now() >= set && kernel.now() >= set);
    }
    // Once its clock has passed the moment of the set, the process reads its clock plus the offset again.
    kernelHost.advance(5);
    procHost.advance(5);
    assert.equal(proc.now(), procHost.now() + offset);
    assert.equal(kernel.now(), kernelHost.now() + offset);
  });

  it('can be set back: the floor is the time set last', () => {
    const doorbell = createDoorbell();
    const kernelHost = hostClock(1_763_000_000_000.25);
    const procHost = hostClock(kernelHost.now() - 0.375);
    const kernel = new BoxRealtime(doorbell, kernelHost.now);
    const proc = new BoxRealtime(doorbell, procHost.now);
    kernel.set(T + DAY);
    kernelHost.advance(10);
    procHost.advance(10);
    kernel.set(T);
    assert.equal(proc.now(), T);
    assert.equal(kernel.now(), T);
    kernelHost.advance(1);
    procHost.advance(1);
    assert.equal(proc.now(), T + 0.625);
    assert.equal(kernel.now(), T + 1);
  });

  it('shows a reader in the middle of a set the time set (forward) or the clock before it (back)', () => {
    const doorbell = createDoorbell();
    const procHost = hostClock(1_763_000_000_000.5);
    const proc = new BoxRealtime(doorbell, procHost.now);
    // set() reads its host clock between its two stores: a reader in another worker runs right there.
    let midway = NaN;
    let readMidway = false;
    const kernelNow = procHost.now() + 0.5;
    const kernel = new BoxRealtime(doorbell, () => {
      if (readMidway) midway = proc.now();
      readMidway = false;
      return kernelNow;
    });
    const later = T + 1000 * DAY;
    assert.ok(proc.now() < later);
    readMidway = true;
    kernel.set(later);
    assert.equal(midway, later);
    assert.equal(proc.now(), later);

    readMidway = true;
    kernel.set(T);
    // The old offset without the old floor: the clock as it was, a little behind in this worker, never the time set.
    assert.equal(midway, procHost.now() + (later - kernelNow));
    assert.equal(proc.now(), T);
  });
});
