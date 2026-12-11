// The rules between the user's input and an agent's on the one seat (src/display/arbiter.ts, docs/display.md
// 输入的来源与仲裁), on a clock the test steps: each rule refuses the agent, then lets it in.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Arbiter, IDLE_MS, QUIET_MS } from '../../src/display/arbiter.ts';

function clocked(): { a: Arbiter; at: (ms: number) => void } {
  let now = 1000;
  const a = new Arbiter(() => now);
  return { a, at: (ms) => (now = ms) };
}

describe('display: who operates the seat (arbiter)', () => {
  it('decides nothing without a page: there is no user', () => {
    const { a } = clocked();
    assert.equal(a.refusal(), null);
    // What a page would send, but none is attached: still nothing to wait for.
    a.user([{ type: 'button', pressed: true }]);
    assert.equal(a.refusal(), null);
    a.agent([{ type: 'pointer', x: 5, y: 6 }]);
    assert.deepEqual(a.state(), { who: 'agent', pointer: { x: 5, y: 6 }, holding: false, wait: 0 });
  });

  it('rule 1: refuses the agent while the user holds a key or button, takes it once they let go and the quiet time passed', () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 100 });
    a.user([{ type: 'pointer', x: 1, y: 1 }, { type: 'button', pressed: true }]);
    at(5000);
    assert.equal(a.refusal()?.errno, 16);
    assert.match(a.refusal()!.message, /holds a key or button/);
    assert.deepEqual(a.state(), { who: 'user', pointer: null, holding: true, wait: 100 });
    a.user([{ type: 'button', pressed: false }]);
    assert.match(a.refusal()!.message, /100 ms more/);
    at(5100);
    assert.equal(a.refusal(), null);
    // A key the same.
    a.user([{ type: 'key', key: 'KeyA', pressed: true }]);
    at(9000);
    assert.equal(a.refusal()?.errno, 16);
    a.user([{ type: 'key', key: 30, pressed: false }]);
    at(9100);
    assert.equal(a.refusal(), null);
  });

  it('rule 2: refuses the agent for the quiet time after any input of the user\'s (default 2 s), then takes it', () => {
    const { a, at } = clocked();
    a.attach();
    assert.equal(a.quietMs, QUIET_MS);
    a.user([{ type: 'pointer', x: 3, y: 4 }]);
    at(1000 + QUIET_MS - 1);
    assert.equal(a.refusal()?.errno, 16);
    assert.equal(a.next(), 1);
    at(1000 + QUIET_MS);
    assert.equal(a.refusal(), null);
    // A drag, a drop or a paste counts (user() with no events).
    a.user();
    assert.equal(a.refusal()?.errno, 16);
  });

  it('rule 3: the user\'s input releases what the agent holds first, last pressed first, and refuses its next call once', () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 50 });
    a.agent([{ type: 'pointer', x: 10, y: 10 }, { type: 'button', pressed: true }, { type: 'key', key: 'ShiftLeft', pressed: true }, { type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }]);
    const before = a.user([{ type: 'pointer', x: 40, y: 40 }]);
    assert.deepEqual(before, [{ type: 'key', key: 42, pressed: false }, { type: 'button', button: 272, pressed: false }]);
    at(2000);
    const r = a.refusal();
    assert.equal(r?.errno, 125);
    assert.match(r!.message, /released/);
    // Told once: then the usual rules.
    assert.equal(a.refusal(), null);
    // Nothing held: the user's input releases nothing, and the agent is not told of a preemption.
    a.agent([{ type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    assert.deepEqual(a.user([{ type: 'pointer', x: 1, y: 1 }]), []);
    at(3000);
    assert.equal(a.refusal(), null);
  });

  it('rule 4: the user\'s press after the agent moved the pointer goes where the user\'s pointer is', () => {
    const { a } = clocked();
    a.attach();
    a.user([{ type: 'pointer', x: 7, y: 8 }]);
    a.agent([{ type: 'pointer', x: 100, y: 100 }]);
    // Keys need no pointer; the press does.
    assert.deepEqual(a.user([{ type: 'key', key: 'KeyB', pressed: true }]), []);
    assert.deepEqual(a.user([{ type: 'button', pressed: true }]), [{ type: 'pointer', x: 7, y: 8 }]);
    // Once is enough; a batch that starts with the pointer needs none.
    assert.deepEqual(a.user([{ type: 'button', pressed: false }]), []);
    a.agent([{ type: 'pointer', x: 100, y: 100 }]);
    assert.deepEqual(a.user([{ type: 'pointer', x: 9, y: 9 }, { type: 'scroll', dy: 1 }]), []);
  });

  it('says who operates: the agent within its idle time after its last input, unless the user came after; then neither', () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 10, idleMs: 300 });
    a.agent([{ type: 'pointer', x: 20, y: 30 }]);
    assert.deepEqual(a.state(), { who: 'agent', pointer: { x: 20, y: 30 }, holding: false, wait: 0 });
    assert.equal(a.next(), 300);
    at(1299);
    assert.equal(a.state().who, 'agent');
    at(1300);
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0 });
    a.agent([]);
    a.user([{ type: 'pointer', x: 0, y: 0 }]);
    assert.equal(a.state().who, 'user');
    at(1311);
    // The user came after the agent: not the agent's any more.
    assert.equal(a.state().who, null);
    assert.equal(a.next(), 289);
  });

  it('forgets the user when the page goes, and the times go back to the defaults', () => {
    const { a } = clocked();
    a.attach({ quietMs: 9000, idleMs: 1 });
    a.user([{ type: 'button', pressed: true }]);
    assert.equal(a.refusal()?.errno, 16);
    a.detach();
    assert.equal(a.refusal(), null);
    assert.deepEqual([a.quietMs, a.idleMs], [QUIET_MS, IDLE_MS]);
  });

  it("handoff 'pause': sticky-pauses on user input past quietMs, and resume() clears quietMs residue immediately", () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 2000, idleMs: 5000, handoff: 'pause' });
    // Active agent, then user key -> sticky pause.
    a.agent([{ type: 'pointer', x: 50, y: 50 }, { type: 'button', pressed: true }]);
    const before = a.user([{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }]);
    assert.deepEqual(before, [{ type: 'button', button: 272, pressed: false }]);
    assert.deepEqual(a.state(), { who: 'user', pointer: null, holding: false, wait: 2000, paused: true, pausedBy: 'user' });
    // Even well past quietMs (5000 ms later), refusal stays ECANCELED.
    at(6000);
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0, paused: true, pausedBy: 'user' });
    const r = a.refusal();
    assert.equal(r?.errno, 125);
    assert.match(r!.message, /paused by the user/);
    // Repeated refusal stays ECANCELED until resumed.
    assert.equal(a.refusal()?.errno, 125);

    // Trigger another user input right before resume() to verify 0 ms quietMs residue.
    a.user([]);
    assert.equal(a.state().who, 'user');
    a.resume();
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0 });
    assert.equal(a.refusal(), null, '0 ms delay and 0 EBUSY immediately after resume()');

    // Also verify click, scroll, and empty shell event each trigger sticky pause when agent is active.
    for (const evs of [[{ type: 'button', pressed: true }, { type: 'button', pressed: false }], [{ type: 'scroll', dy: 1 }], []] as const) {
      at(7000);
      a.agent([{ type: 'pointer', x: 10, y: 10 }]);
      a.user(evs);
      assert.equal(a.state().paused, true);
      assert.equal(a.state().pausedBy, 'user');
      a.resume();
      assert.equal(a.refusal(), null);
    }
  });

  it("handoff 'pause': resume() clears stale lastAgent so who stays null and moving away does not ghost re-pause", () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 2000, idleMs: 5000, handoff: 'pause' });

    // Agent acts at t=1000, user clicks to pause at t=1500, resumed at t=2000 (well within idleMs).
    at(1000);
    a.agent([{ type: 'pointer', x: 50, y: 50 }]);
    at(1500);
    a.user([{ type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    assert.equal(a.state().paused, true);
    at(2000);
    a.resume();
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0 });
    assert.equal(a.refusal(), null);

    // Moving mouse >= 10 px away from the resume button or receiving a trailing keyup must not ghost re-pause.
    at(2100);
    assert.deepEqual(a.user([{ type: 'pointer', x: 10, y: 10 }, { type: 'pointer', x: 25, y: 10 }]), []);
    assert.equal(a.state().paused, undefined);
    at(2150);
    assert.deepEqual(a.user([{ type: 'key', key: 'KeyR', pressed: false }]), []);
    assert.equal(a.state().paused, undefined);

    // An in-flight ctl write still keeps who === 'agent' after resume().
    at(5000);
    a.ctlStart();
    a.pause('user');
    a.resume();
    assert.equal(a.state().who, 'agent');
    assert.equal(a.ctlEnd(), false);
  });

  it('resume() while not paused (a late or repeated one) changes nothing: the active agent stays, the user still pauses it, quietMs stands', () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 2000, idleMs: 5000, handoff: 'pause' });
    a.pause('user');
    at(1000);
    a.resume();
    // The agent goes on at once; the page's own resume, sent before, comes after.
    at(1010);
    a.agent([{ type: 'pointer', x: 50, y: 50 }, { type: 'key', key: 'ShiftLeft', pressed: true }]);
    a.setActivity({ label: 'Editing document' });
    at(1020);
    a.resume();
    assert.deepEqual(a.state(), { who: 'agent', pointer: { x: 50, y: 50 }, holding: false, wait: 0, activity: { label: 'Editing document' } });
    // The user takes over: sticky pause, the agent's key released.
    at(1030);
    assert.deepEqual(a.user([{ type: 'pointer', x: 200, y: 200 }, { type: 'pointer', x: 220, y: 200 }]), [{ type: 'key', key: 42, pressed: false }]);
    assert.equal(a.state().paused, true);

    // handoff 'quiet': a resume() while the user operates keeps the quiet time.
    const q = clocked();
    q.a.attach({ quietMs: 2000 });
    q.a.user([{ type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    q.at(1500);
    q.a.resume();
    assert.equal(q.a.refusal()?.errno, 16);
  });

  it("handoff 'pause': < 8 px pure pointer/relative jitter does not pause, release agentHeld, or trigger EBUSY; >= 8 px pauses and leave() resets origin", () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 2000, idleMs: 5000, handoff: 'pause' });

    // 100 trials of 7 px movement: 0/100 paused, 0/100 EBUSY, agentHeld untouched.
    let pausedCount = 0;
    let busyCount = 0;
    for (let i = 0; i < 100; i++) {
      at(1000 + i * 10);
      a.leave();
      a.agent([{ type: 'pointer', x: 20, y: 20 }, { type: 'button', pressed: true }]);
      const b0 = a.user([{ type: 'pointer', x: 100, y: 100 }]);
      const b1 = a.user([{ type: 'pointer', x: 107, y: 100 }]);
      assert.equal(b0, null);
      assert.equal(b1, null);
      if (a.state().paused) pausedCount++;
      if (a.refusal()?.errno === 16) busyCount++;
      assert.equal(a.refusal(), null);
      // Cleanly release agent's button before next iteration.
      a.agent([{ type: 'button', pressed: false }]);
    }
    assert.deepEqual([pausedCount, busyCount], [0, 0]);

    // 8 px movement triggers sticky pause 100% and releases agentHeld.
    at(5000);
    a.leave();
    a.agent([{ type: 'pointer', x: 20, y: 20 }, { type: 'key', key: 'ShiftLeft', pressed: true }]);
    assert.equal(a.user([{ type: 'pointer', x: 200, y: 200 }]), null);
    assert.equal(a.user([{ type: 'pointer', x: 207, y: 200 }]), null);
    assert.equal(a.state().paused, undefined);
    assert.equal(a.refusal(), null);
    const released = a.user([{ type: 'pointer', x: 208, y: 200 }]);
    assert.deepEqual(released, [{ type: 'key', key: 42, pressed: false }]);
    assert.equal(a.state().paused, true);
    assert.equal(a.state().pausedBy, 'user');
    a.resume();

    // leave() resets pointer movement origin.
    at(6000);
    a.leave();
    a.agent([{ type: 'pointer', x: 10, y: 10 }]);
    assert.equal(a.user([{ type: 'pointer', x: 100, y: 100 }]), null);
    assert.equal(a.user([{ type: 'pointer', x: 105, y: 100 }]), null);
    a.leave();
    assert.equal(a.user([{ type: 'pointer', x: 109, y: 100 }]), null);
    assert.equal(a.user([{ type: 'pointer', x: 114, y: 100 }]), null);
    assert.equal(a.state().paused, undefined);
    assert.equal(a.refusal(), null);
    a.user([{ type: 'pointer', x: 117, y: 100 }]);
    assert.equal(a.state().paused, true);
    a.resume();

    // Cumulative relative pointer movement: < 8 px ignored, >= 8 px pauses; leave() resets.
    at(7000);
    a.leave();
    a.agent([{ type: 'pointer', x: 10, y: 10 }, { type: 'button', pressed: true }]);
    assert.equal(a.user([{ type: 'relative', dx: 4, dy: 0 }]), null);
    assert.equal(a.user([{ type: 'relative', dx: 3, dy: 0 }]), null);
    assert.equal(a.state().paused, undefined);
    assert.equal(a.refusal(), null);
    a.leave();
    assert.equal(a.user([{ type: 'relative', dx: 5, dy: 0 }]), null);
    assert.equal(a.state().paused, undefined);
    const relOut = a.user([{ type: 'relative', dx: 3, dy: 0 }]);
    assert.deepEqual(relOut, [{ type: 'button', button: 272, pressed: false }, { type: 'pointer', x: 117, y: 100 }]);
    assert.equal(a.state().paused, true);
    a.resume();

    // While the user holds a mouse button (dragging), < 8 px motion is NOT ignored even if activity/ctlActive is set.
    at(8000);
    a.leave();
    assert.deepEqual(a.user([{ type: 'pointer', x: 50, y: 50 }, { type: 'button', pressed: true }]), []);
    a.setActivity({ label: 'Background status' });
    a.ctlStart();
    const dragStep = a.user([{ type: 'pointer', x: 52, y: 50 }]);
    assert.deepEqual(dragStep, [], '< 8 px user drag while userHeld > 0 must not be ignored');
    assert.equal(a.state().paused, true);
    a.ctlEnd();
    a.user([{ type: 'button', pressed: false }]);
    a.resume();

    // Ignored pointer jitter without prior agent pointer still marks moved so a later bare button restores userPointer.
    at(15000);
    a.leave();
    assert.deepEqual(a.user([{ type: 'pointer', x: 30, y: 40 }]), []);
    at(18000);
    a.setActivity({ label: 'Thinking' });
    assert.equal(a.user([{ type: 'pointer', x: 33, y: 40 }]), null);
    assert.deepEqual(a.user([{ type: 'button', pressed: true }]), [{ type: 'pointer', x: 33, y: 40 }]);
    a.user([{ type: 'button', pressed: false }]);
    a.resume();
  });

  it('setActivity() auto-expires after idleMs with 0 ghost pause, stays alive during ctlStart(), and clears on pause()/detach()', () => {
    const { a, at } = clocked();
    a.attach({ quietMs: 200, idleMs: 500, handoff: 'pause' });

    // setActivity refreshes lastAgent and next() reports countdown.
    at(1000);
    a.setActivity({ label: 'Editing document', window: 3 });
    assert.deepEqual(a.state().activity, { label: 'Editing document', window: 3 });
    assert.equal(a.next(), 500);

    // Still alive just before idleMs.
    at(1499);
    assert.deepEqual(a.state().activity, { label: 'Editing document', window: 3 });

    // Expired at idleMs: state().activity === undefined.
    at(1500);
    assert.equal(a.state().activity, undefined);

    // Ghost pause regression: activity expires before state() is called, then user clicks -> 0 ghost pause!
    at(2000);
    a.setActivity({ label: 'Formatting table' });
    at(2500);
    a.user([{ type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    assert.equal(a.state().paused, undefined, 'expired activity must not trigger ghost pause');
    assert.equal(a.state().activity, undefined);

    // ctlStart() prevents expiry past idleMs; ctlEnd() restarts idleMs expiry.
    at(3000);
    a.setActivity({ label: 'Long save' });
    a.ctlStart();
    assert.equal(a.next(), null, 'no idle timeout scheduled while ctlActive > 0');
    at(9000);
    assert.deepEqual(a.state().activity, { label: 'Long save' });
    assert.equal(a.state().who, 'agent');
    assert.equal(a.ctlEnd(), false);
    assert.equal(a.next(), 500);
    at(9499);
    assert.deepEqual(a.state().activity, { label: 'Long save' });
    at(9500);
    assert.equal(a.state().activity, undefined);

    // pause() clears activity immediately; ctlEnd() reports paused === true if paused mid-ctl.
    at(10000);
    a.setActivity({ label: 'Writing' });
    a.ctlStart();
    a.pause('embedder');
    assert.equal(a.state().paused, true);
    assert.equal(a.state().pausedBy, 'embedder');
    assert.equal(a.state().activity, undefined);
    assert.equal(a.ctlEnd(), true);

    // setActivity(nonNull) while paused is ignored: does not resurrect activity or pollute lastAgent.
    at(10100);
    a.setActivity({ label: 'Stuck HUD' });
    assert.equal(a.state().activity, undefined);
    assert.equal(a.next(), null);
    a.setActivity(null);
    assert.equal(a.state().activity, undefined);
    a.resume();
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0 });

    // detach() clears paused, activity, handoff, ctlActive.
    a.resume();
    a.setActivity({ label: 'Working' });
    a.ctlStart();
    a.pause('user');
    a.detach();
    assert.equal(a.state().paused, undefined);
    assert.equal(a.state().pausedBy, undefined);
    assert.equal(a.state().activity, undefined);
    assert.equal(a.handoff, 'quiet');
    assert.equal(a.refusal(), null);
    at(10100 + IDLE_MS);
    assert.deepEqual(a.state(), { who: null, pointer: null, holding: false, wait: 0 });
  });
});
