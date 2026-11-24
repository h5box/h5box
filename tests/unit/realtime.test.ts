import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BoxRealtime, alignHostClock, createDoorbell, hostClock as clockOver, hostSkew, wallAhead, type WorkerClock } from '../../src/shared/channel.ts';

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

/**
 * Workers on one machine: a monotonic clock they all share, and each its own performance (Chromium's):
 * the time origin is the wall clock at the moment the worker started, so the host clock
 * (timeOrigin + now()) of a worker started after the host's wall clock was set differs by the set.
 */
function machine(wall0: number) {
  let mono = 0;
  let set = 0;
  return {
    worker: () => {
      const start = mono;
      const origin = wall0 + set + start;
      return { now: () => mono - start, timeOrigin: origin };
    },
    /** A worker whose origin is worked out at each reading (WebKit's): it follows the wall clock. */
    following: () => {
      const start = mono;
      return { now: () => mono - start, get timeOrigin() { return wall0 + set + start; } };
    },
    /** The host's wall clock in whole ms (Date.now()). */
    wall: () => Math.floor(wall0 + set + mono),
    advance: (ms: number) => void (mono += ms),
    /** The host's wall clock is set `ms` ahead (time synchronisation, a sleep). */
    setAhead: (ms: number) => void (set += ms),
  };
}

type Machine = ReturnType<typeof machine>;

/**
 * What the kernel and a process worker do for an image (kernel.ts startMessage, runtime/process.ts): the kernel
 * sends its wallAhead(), the worker aligns its clock; `ask` is the round trip to the kernel.
 */
function align(m: Machine, kernel: WorkerClock, proc: WorkerClock, ask: () => number = () => kernel(true)): number {
  return alignHostClock(proc, wallAhead(kernel, m.wall), ask, m.wall);
}

describe("a process worker's host clock against the kernel's (alignHostClock, hostSkew)", () => {
  it("moves the clock of a worker started after the host set its wall clock ahead to the kernel's", () => {
    const m = machine(1_763_000_000_000.25);
    const kernel = clockOver(m.worker());
    const bootTime = kernel();
    m.advance(9_700);
    m.setAhead(3_120.4); // measured on a workstation: 2.4 to 3.2 s every half minute
    m.advance(5);
    const proc = clockOver(m.worker());
    assert.ok(Math.abs(proc() - kernel() - 3_120.4) < 1e-3, 'before: a step ahead');
    // The kernel answers in a round trip of 30 µs, reading its clock 20 µs in.
    const ask = () => {
      m.advance(0.02);
      const k = kernel(true);
      m.advance(0.01);
      return k;
    };
    const moved = align(m, kernel, proc, ask);
    assert.ok(Math.abs(moved + 3_120.4) < 0.015, `moved ${moved} ms`);
    const doorbell = createDoorbell();
    const kernelRt = new BoxRealtime(doorbell, kernel);
    const procRt = new BoxRealtime(doorbell, proc);
    kernelRt.set(T);
    for (let i = 0; i < 1000; i++) {
      m.advance(7.3);
      assert.ok(Math.abs(proc() - kernel()) <= 0.015, `CLOCK_MONOTONIC ${proc() - bootTime - (kernel() - bootTime)} ms from the kernel's`);
      assert.ok(Math.abs(procRt.now() - kernelRt.now()) <= 0.015, `CLOCK_REALTIME ${procRt.now() - kernelRt.now()} ms from the kernel's`);
    }
    assert.equal(align(m, kernel, proc, () => assert.fail('asked again')), 0, 'the next image: nothing to ask');
  });

  it('leaves a worker within a tenth of a second of the kernel alone, to the bit: within half of that it never asks, beyond that once', () => {
    for (const apart of [0, 0.005, 0.7, -0.7, 49, -49, 99, -99]) {
      const m = machine(1_763_000_000_000.25);
      const kernel = clockOver(m.worker());
      m.advance(1_000);
      m.setAhead(apart);
      const perf = m.worker();
      const proc = clockOver(perf);
      let asked = 0;
      assert.equal(align(m, kernel, proc, () => (asked++, kernel(true))), 0, `${apart} ms`);
      assert.equal(asked > 0, Math.abs(apart) > 50, `${apart} ms: asked ${asked} times`);
      m.advance(12.5);
      assert.equal(proc(), perf.timeOrigin + perf.now(), `${apart} ms`);
      // Asked once and left as it was: not asked again at the next image, nor moved.
      assert.equal(align(m, kernel, proc, () => assert.fail(`${apart} ms: asked again`)), 0);
      assert.equal(proc(), perf.timeOrigin + perf.now(), `${apart} ms`);
    }
    for (const apart of [101, -101, 8 * 3_600_000]) {
      const m = machine(1_763_000_000_000.25);
      const kernel = clockOver(m.worker());
      m.advance(1_000);
      m.setAhead(apart);
      const proc = clockOver(m.worker());
      assert.ok(Math.abs(align(m, kernel, proc) + apart) < 1e-3, `${apart} ms`);
      assert.ok(Math.abs(proc() - kernel()) < 1e-3, `${apart} ms`);
    }
  });

  it('is told at the next image when the host set its wall clock between the kernel\'s reading and the worker\'s', () => {
    const m = machine(1_763_000_000_000.25);
    const kernel = clockOver(m.worker());
    m.advance(1_000);
    const before = clockOver(m.worker()); // started before the set: the kernel's clock
    m.setAhead(2_500);
    const after = clockOver(m.worker()); // after it: 2.5 s ahead
    // The kernel's reading is from before a set of 2.5 s, the workers' from after it.
    const sent = wallAhead(kernel, m.wall);
    m.setAhead(2_500);
    assert.equal(alignHostClock(before, sent, () => kernel(true), m.wall), 0, 'asked, and nothing to move');
    assert.equal(alignHostClock(after, sent, () => assert.fail('the set hides it'), m.wall), 0);
    assert.equal(align(m, kernel, after), -2_500, 'the next image');
    assert.ok(Math.abs(after() - kernel()) < 1e-3 && Math.abs(before() - kernel()) < 1e-3);
  });

  it('asks again while the answers leave much open, and narrows it down; slower answers move only what they cannot explain', () => {
    const m = machine(1_763_000_000_000.25);
    const kernel = clockOver(m.worker());
    m.advance(60_000);
    m.setAhead(2_915);
    const proc = clockOver(m.worker());
    // The kernel reads its clock at once and the answer comes late; then it reads late and answers at once: each trip
    // leaves 40 ms or 6 ms open, the two together 20 µs.
    const trips: [number, number][] = [[0.01, 40], [6, 0.01], [3, 3]];
    let asked = 0;
    const { by: moved } = hostSkew(() => proc(true), () => {
      const [before, after] = trips[asked++];
      m.advance(before);
      const k = kernel(true);
      m.advance(after);
      return k;
    });
    assert.equal(asked, 2);
    assert.ok(Math.abs(moved + 2_915) <= 0.01, `moved ${moved} ms`);

    // A busy kernel: every answer takes a second. A step can be told from that, to within half of it.
    const busy = clockOver(m.worker());
    m.setAhead(3_000);
    const late = clockOver(m.worker());
    const { by } = hostSkew(() => late(true), () => (m.advance(1_000), busy(true)));
    assert.ok(Math.abs(by + 3_000) <= 500, `moved ${by} ms`);
    // Answers so slow that a step of 150 ms might be the wait: nothing is moved.
    const next = clockOver(m.worker());
    m.setAhead(150);
    const near = clockOver(m.worker());
    assert.equal(hostSkew(() => near(true), () => (m.advance(200), next(true))).by, 0);
  });

  it('reads the origin afresh, so that one that follows the wall clock (WebKit) is not moved after a step', () => {
    const m = machine(1_763_000_000_000.25);
    const kernel = clockOver(m.following());
    m.advance(30_000);
    kernel();
    const proc = clockOver(m.following());
    proc();
    m.advance(10);
    m.setAhead(3_000); // neither has read its origin since
    assert.equal(align(m, kernel, proc, () => assert.fail('asked')), 0);
    assert.equal(hostSkew(() => proc(true), () => kernel(true)).by, 0);
    m.advance(150);
    assert.ok(Math.abs(proc() - kernel()) < 1e-3);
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
