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
});
