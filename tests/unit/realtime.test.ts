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

describe("the box wall clock follows the host's (BoxRealtime.follow)", () => {
  it('moves with a host wall clock that time synchronisation or a sleep has moved, for every reader', () => {
    const doorbell = createDoorbell();
    const kernelHost = hostClock(T);
    const procHost = hostClock(T - 0.02);
    const kernel = new BoxRealtime(doorbell, kernelHost.now);
    const proc = new BoxRealtime(doorbell, procHost.now);
    let wall = T; // Date.now()
    assert.equal(kernel.follow(wall), false);
    assert.equal(kernel.now(), T);
    // 40 s on, the host's wall clock is 1.5 s ahead of the clock that only counts (a busy virtual machine).
    for (const host of [kernelHost, procHost]) host.advance(40 * SECOND);
    wall += 40 * SECOND + 1500;
    assert.equal(kernel.follow(wall), true);
    assert.equal(kernel.now(), wall);
    assert.equal(proc.now(), wall, 'a worker whose host clock is behind reads the time followed to, not an earlier one');
    // A night's sleep: the wall clock went on, the other did not.
    wall += 8 * 3600 * SECOND;
    assert.equal(kernel.follow(wall), true);
    assert.equal(kernel.now(), wall);
    for (const host of [kernelHost, procHost]) host.advance(SECOND);
    wall += SECOND;
    assert.equal(kernel.follow(wall), false);
    assert.equal(kernel.now(), wall);
    assert.ok(Math.abs(proc.now() - wall) < 0.05, `${proc.now() - wall} ms`);
  });

  it('leaves the clock alone while the two are within a tenth of a second of each other', () => {
    const doorbell = createDoorbell();
    const host = hostClock(T);
    const kernel = new BoxRealtime(doorbell, host.now);
    for (const ahead of [0.9, -1.2, 60, -99, 99]) {
      host.advance(SECOND);
      assert.equal(kernel.follow(host.now() + ahead), false, `${ahead} ms`);
      assert.equal(kernel.now(), host.now());
    }
    host.advance(SECOND);
    assert.equal(kernel.follow(host.now() + 100), true);
    assert.equal(kernel.now(), host.now() + 100);
    // From there on it is the distance to the time followed to that counts.
    assert.equal(kernel.follow(host.now() + 199), false);
    assert.equal(kernel.follow(host.now() + 1), false);
    assert.equal(kernel.follow(host.now()), true);
    assert.equal(kernel.now(), host.now());
  });

  it("follows the host's clock back, and keeps a clock that was set as far from it as it was set", () => {
    const doorbell = createDoorbell();
    const host = hostClock(T);
    const proc = new BoxRealtime(doorbell, hostClock(T - 0.02).now);
    const kernel = new BoxRealtime(doorbell, host.now);
    let wall = T;
    kernel.follow(wall);
    kernel.set(T + 365 * DAY); // date -s, a year ahead
    host.advance(10 * SECOND);
    wall += 10 * SECOND;
    assert.equal(kernel.follow(wall), false);
    assert.equal(kernel.now(), T + 365 * DAY + 10 * SECOND);
    wall -= 3600 * SECOND; // the host's clock is set back an hour
    assert.equal(kernel.follow(wall), true);
    assert.equal(kernel.now(), T + 365 * DAY + 10 * SECOND - 3600 * SECOND);
    assert.equal(proc.now(), kernel.now(), 'not held at the time set before');
  });

  it('compares the two when the kernel reads its clock, at most once a second; a process leaves it to the kernel', () => {
    const doorbell = createDoorbell();
    const host = hostClock(T);
    let wall = T;
    const kernel = new BoxRealtime(doorbell, host.now, () => wall);
    const proc = new BoxRealtime(doorbell, host.now);
    assert.equal(kernel.now(), T);
    wall += 3600 * SECOND; // the host's clock is set an hour ahead
    for (const _ of [1, 2]) {
      host.advance(499);
      wall += 499;
      assert.equal(kernel.now(), host.now(), 'less than a second after the last comparison: not yet');
    }
    host.advance(2);
    wall += 2;
    assert.equal(proc.now(), host.now(), 'a process reads the clock as it is');
    kernel.sync(); // the accounting tick, while threads run
    assert.equal(proc.now(), wall);
    assert.equal(kernel.now(), wall);
  });

  it('asks the host clock for a fresh reading: one that follows the wall clock itself, a little late, is not followed twice', () => {
    // WebKit: the host clock is the wall clock, read anew every 100 ms (hostClock).
    const doorbell = createDoorbell();
    let wall = T;
    let seen = T; // what the host clock last read
    const kernel = new BoxRealtime(doorbell, (fresh) => (fresh ? (seen = wall) : seen));
    wall += 750; // stepped; the host clock has not read it yet
    assert.equal(kernel.follow(wall), false);
    assert.equal(kernel.now(), wall);
  });
});
