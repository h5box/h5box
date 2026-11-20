import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoxRealtime, createDoorbell, hostClock as clockOver } from '../../src/shared/channel.ts';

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

/**
 * A host whose performance.timeOrigin is worked out anew at each reading, as WebKit's is: from the
 * wall clock and the monotonic clock, read one after the other. `late(i)` is how long the thread was
 * off the processor between the two at the i-th reading of the origin: the origin read then is that
 * much too late, and so much time has passed.
 */
function recomputedOrigin(base: number, late: (reading: number) => number, step = 0.0005) {
  let mono = 0;
  let readings = 0;
  let shift = 0;
  return {
    perf: {
      now: () => (mono += step),
      get timeOrigin() {
        const waited = late(readings++);
        mono += waited;
        return base + shift + waited;
      },
    },
    /** The host's wall clock is set `ms` ahead. */
    setAhead: (ms: number) => void (shift += ms),
    wall: () => base + shift + mono,
  };
}

describe('the host clock (hostClock)', () => {
  it('is the time origin plus the time since it', () => {
    let t = 5;
    const now = clockOver({ now: () => (t += 0.25), timeOrigin: 1.7e12 + 0.125 });
    for (let i = 0; i < 1000; i++) assert.equal(now(), 1.7e12 + 0.125 + t);
  });

  it('does not step back when a reading of the origin comes late', () => {
    // One reading of the origin in 997 is 20 ms late (a busy machine: 40 ms was measured).
    const host = recomputedOrigin(1.7e12, (i) => (i % 997 === 996 ? 20 : 0));
    const now = clockOver(host.perf);
    let last = now();
    let worst = 0;
    for (let i = 0; i < 2_000_000; i++) {
      const t = now();
      worst = Math.max(worst, last - t);
      last = t;
    }
    assert.equal(worst, 0, `stepped back by ${worst} ms`);
    assert.ok(Math.abs(last - host.wall()) < 0.01, `${last - host.wall()} ms from the host's wall clock`);
  });

  it('follows the host clock when it is set, within a tenth of a second', () => {
    const host = recomputedOrigin(1.7e12, () => 0);
    const now = clockOver(host.perf);
    now();
    host.setAhead(3_600_000);
    for (let i = 0; i < 400_000; i++) now(); // 200 ms
    assert.ok(Math.abs(now() - host.wall()) < 0.01, `${now() - host.wall()} ms from the host's wall clock`);
  });
});
