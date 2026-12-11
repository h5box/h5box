// Whose input the one seat takes (docs/display.md, 输入的来源与仲裁): the user's, from the page (pointer, wheel, keys,
// drags, pastes), or an agent's (box.display.input(), update() and close() with { source: 'agent' }). Without a page
// there is no user: nothing to decide. With one:
//
//   1. While the user holds a key or button, an agent's call is refused whole (EBUSY).
//   2. For quietMs after the user's last input, an agent's call is refused whole (EBUSY).
//   3. When the user's input comes while an agent holds keys or buttons, they are released first (the programs see
//      them come up), then the user's input goes on; the agent's next call is refused (ECANCELED), once.
//   4. The user's first press or wheel after an agent moved the pointer goes where the user's pointer is.
//
// Input of the embedder's own (no source) is neither refused nor counted. Times are of a monotonic clock (ms), given,
// so that tests can step it.

import type { InputEvent } from './display.ts';
import { BUTTON_CODES, KEY_CODES } from './keys.ts';

/** After the user's input, an agent's input waits this long (attach()'s agent.quietMs). */
export const QUIET_MS = 2000;
/** An agent counts as operating this long after its last input (attach()'s agent.idleMs): the page's notice, operator(). */
export const IDLE_MS = 5000;

const EBUSY = 16;
const ECANCELED = 125;

/** High-level activity an agent or embedder reports while operating the desktop (auto-expires after idleMs). */
export interface AgentActivity {
  label?: string;
  window?: number;
  badge?: string;
  keys?: string;
}

/** Who is using the seat (box.display.operator()). */
export interface Operator {
  /**
   * 'user': the user holds a key or button, or used the screen within the quiet time; 'agent': an agent's input came
   * within the idle time, after the user's; null: neither (no page: never 'user').
   */
  who: 'user' | 'agent' | null;
  /** Where the agent put the pointer last (output pixels), while `who` is 'agent'; else null. */
  pointer: { x: number; y: number } | null;
  /** The user holds a key or button down on the screen. */
  holding: boolean;
  /** Milliseconds before an agent's input is taken again if the user does nothing more (0: now; while holding: quietMs after they let go). */
  wait: number;
  /** True while agent control is sticky-paused (handoff: 'pause' takeover or pauseAgent()). */
  paused?: boolean;
  /** Who paused agent control ('user' or 'embedder') while `paused` is true. */
  pausedBy?: 'user' | 'embedder' | null;
  /** High-level activity reported by setAgentActivity(), auto-cleared after idleMs when no ctl write is in flight. */
  activity?: AgentActivity | null;
}

/** An agent's input the seat does not take now: its errno and why. */
export interface Refusal {
  errno: number;
  message: string;
}

/** A pressed key or button, by code, and the event that releases it. */
function heldBy(e: InputEvent): { id: string; down: boolean; release: InputEvent } | null {
  if (e?.type === 'button') {
    const b = e.button ?? 'left';
    const code = typeof b === 'number' ? b : BUTTON_CODES[b];
    return { id: `b${code}`, down: e.pressed, release: { type: 'button', button: code, pressed: false } };
  }
  if (e?.type === 'key') {
    const code = typeof e.key === 'number' ? e.key : KEY_CODES[e.key];
    return { id: `k${code}`, down: e.pressed, release: { type: 'key', key: code, pressed: false } };
  }
  return null;
}

export class Arbiter {
  quietMs = QUIET_MS;
  idleMs = IDLE_MS;
  private page = false;
  private readonly now: () => number;
  /** Keys and buttons the user holds, and those an agent holds (with what releases them), in the order pressed. */
  private readonly userHeld = new Set<string>();
  private readonly agentHeld = new Map<string, InputEvent>();
  private lastUser = -Infinity;
  private lastAgent = -Infinity;
  /** The user's input released the agent's keys or buttons: its next call is told so. */
  private preempted = false;
  private agentPointer: { x: number; y: number } | null = null;
  /** Where the page's pointer was last, and whether an agent moved the pointer since. */
  private userPointer: { x: number; y: number } | null = null;
  private moved = false;
  handoff: 'quiet' | 'pause' = 'quiet';
  private paused = false;
  private pausedBy: 'user' | 'embedder' | null = null;
  private activity: AgentActivity | null = null;
  private moveStart: { x: number; y: number } | null = null;
  private moveRel: { dx: number; dy: number } | null = null;
  private userOnScreen = false;
  private ctlActive = 0;

  constructor(now: () => number) {
    this.now = now;
  }

  /** A page shows the display from now on: a user may be there. */
  attach(options: { quietMs?: number; idleMs?: number; handoff?: 'quiet' | 'pause' } = {}): void {
    this.page = true;
    this.quietMs = options.quietMs ?? QUIET_MS;
    this.idleMs = options.idleMs ?? IDLE_MS;
    this.handoff = options.handoff ?? 'quiet';
    this.moveStart = null;
    this.moveRel = null;
    this.userOnScreen = false;
  }

  /** No page any more: no user (what the page held it released when it lost focus, or it is gone). */
  detach(): void {
    this.page = false;
    this.userHeld.clear();
    this.lastUser = -Infinity;
    this.userPointer = null;
    this.quietMs = QUIET_MS;
    this.idleMs = IDLE_MS;
    this.handoff = 'quiet';
    this.paused = false;
    this.pausedBy = null;
    this.activity = null;
    this.moveStart = null;
    this.moveRel = null;
    this.userOnScreen = false;
    this.ctlActive = 0;
  }

  private expire(now: number): void {
    if (this.activity !== null && this.ctlActive === 0 && now - this.lastAgent >= this.idleMs) {
      this.activity = null;
    }
  }

  /** Sticky-pauses agent control and returns events that release any keys or buttons the agent held. */
  pause(by: 'user' | 'embedder' = 'embedder'): InputEvent[] {
    this.paused = true;
    this.pausedBy = by;
    this.activity = null;
    this.moveStart = null;
    this.moveRel = null;
    this.preempted = false;
    const before = [...this.agentHeld.values()].reverse();
    this.agentHeld.clear();
    return before;
  }

  /** Resumes paused agent control immediately with no quietMs residue or stale lastAgent; not paused: nothing changes. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.pausedBy = null;
    this.preempted = false;
    this.lastUser = -Infinity;
    this.lastAgent = -Infinity;
    this.moveStart = null;
    this.moveRel = null;
  }

  /** Pointer left the screen: reset jitter threshold origin. */
  leave(): void {
    this.moveStart = null;
    this.moveRel = null;
    this.userOnScreen = false;
  }

  /** Sets or clears high-level agent activity; ignored when non-null while paused; non-null refreshes lastAgent for idleMs expiry. */
  setActivity(activity: AgentActivity | null): void {
    if (this.paused && activity !== null) return;
    this.activity = activity;
    if (activity !== null) this.lastAgent = this.now();
  }

  /** Marks an in-flight ctl write so activity does not expire mid-call. */
  ctlStart(): void {
    this.ctlActive++;
  }

  /** Finishes an in-flight ctl write; returns whether agent control is paused. */
  ctlEnd(): boolean {
    if (this.ctlActive > 0) this.ctlActive--;
    if (this.ctlActive === 0 && !this.paused) this.lastAgent = this.now();
    return this.paused;
  }

  /** Why an agent's call is not taken now, or null: it is. A preemption is told once. */
  refusal(): Refusal | null {
    if (this.paused) return { errno: ECANCELED, message: 'agent control is paused by the user: wait until resumed' };
    if (this.preempted) {
      this.preempted = false;
      return { errno: ECANCELED, message: "the user used the screen while the agent held keys or buttons: they were released, and the rest of the agent's action is not done" };
    }
    if (!this.page) return null;
    if (this.userHeld.size) return { errno: EBUSY, message: "the user holds a key or button on the screen: an agent's input waits until they let go" };
    const left = Math.ceil(this.lastUser + this.quietMs - this.now());
    if (left > 0) return { errno: EBUSY, message: `the user is using the screen: an agent's input waits until ${this.quietMs} ms after their last (${left} ms more)` };
    return null;
  }

  /** An agent's input was taken: what it holds, where its pointer is. */
  agent(events: readonly InputEvent[] = []): void {
    this.lastAgent = this.now();
    for (const e of events) {
      if (e.type === 'pointer' || e.type === 'drop') {
        this.agentPointer = { x: e.x, y: e.y };
        this.moved = true;
      } else if (e.type === 'relative' && this.agentPointer) {
        this.agentPointer = { x: this.agentPointer.x + (e.dx ?? 0), y: this.agentPointer.y + (e.dy ?? 0) };
        this.moved = true;
      } else {
        const h = heldBy(e);
        if (h?.down) this.agentHeld.set(h.id, h.release);
        else if (h) this.agentHeld.delete(h.id);
      }
    }
  }

  /**
   * The user's input (the page's `events`; none for a drag, drop or paste): what goes before it, the agent's keys and
   * buttons released (last pressed first) and the pointer back where the user has it. Returns null when pure pointer
   * movement under the 8 px jitter threshold is ignored in handoff: 'pause' mode.
   */
  user(events: readonly InputEvent[] = []): InputEvent[] | null {
    if (!this.page) return [];
    const now = this.now();
    this.expire(now);
    const active = this.ctlActive > 0 || (this.lastAgent > this.lastUser && now - this.lastAgent < this.idleMs);
    const pureMove = events.length > 0 && events.every((e) => e.type === 'pointer' || e.type === 'relative');
    if (this.handoff === 'pause' && !this.paused && this.userHeld.size === 0 && (active || this.activity !== null) && pureMove) {
      let moved = 0;
      let ptr = false;
      for (const e of events) {
        if (e.type === 'pointer') {
          if (!this.moveStart) {
            this.moveStart = this.userOnScreen && this.userPointer ? { ...this.userPointer } : { x: e.x, y: e.y };
          }
          this.userOnScreen = true;
          this.userPointer = { x: e.x, y: e.y };
          ptr = true;
          moved = Math.max(moved, Math.hypot(e.x - this.moveStart.x, e.y - this.moveStart.y));
        } else if (e.type === 'relative') {
          this.moveRel ??= { dx: 0, dy: 0 };
          this.moveRel.dx += e.dx ?? 0;
          this.moveRel.dy += e.dy ?? 0;
          moved = Math.max(moved, Math.hypot(this.moveRel.dx, this.moveRel.dy));
        }
      }
      if (moved < 8) {
        if (ptr) this.moved = true;
        return null;
      }
    }
    this.moveStart = null;
    this.moveRel = null;
    if (this.handoff === 'pause' && !this.paused && (active || this.activity !== null)) {
      this.paused = true;
      this.pausedBy = 'user';
      this.activity = null;
    }
    const before: InputEvent[] = [...this.agentHeld.values()].reverse();
    if (before.length) {
      this.agentHeld.clear();
      this.preempted = true;
    }
    const first = events.findIndex((e) => e.type === 'pointer' || e.type === 'button' || e.type === 'scroll' || e.type === 'relative');
    if (this.moved && this.userPointer && first >= 0 && events[first].type !== 'pointer') before.push({ type: 'pointer', ...this.userPointer });
    if (first >= 0) this.moved = false;
    for (const e of events) {
      if (e.type === 'pointer') {
        this.userPointer = { x: e.x, y: e.y };
        this.userOnScreen = true;
      }
      const h = heldBy(e);
      if (h?.down) this.userHeld.add(h.id);
      else if (h) this.userHeld.delete(h.id);
    }
    this.lastUser = now;
    return before;
  }

  state(): Operator {
    const now = this.now();
    this.expire(now);
    const holding = this.page && this.userHeld.size > 0;
    const quiet = this.page ? Math.max(0, Math.ceil(this.lastUser + this.quietMs - now)) : 0;
    const user = holding || quiet > 0;
    const agent = !this.paused && !user && (this.ctlActive > 0 || (this.lastAgent > this.lastUser && now - this.lastAgent < this.idleMs));
    return {
      who: user ? 'user' : agent ? 'agent' : null,
      pointer: agent ? this.agentPointer : null,
      holding,
      wait: holding ? this.quietMs : quiet,
      ...(this.paused ? { paused: true, pausedBy: this.pausedBy } : {}),
      ...(this.activity !== null ? { activity: this.activity } : {}),
    };
  }

  /** Milliseconds until state() may change of itself (the quiet or idle time running out), or null: not until more input. */
  next(): number | null {
    const now = this.now();
    const times = [
      this.page ? this.lastUser + this.quietMs : -Infinity,
      this.ctlActive === 0 && (!this.paused || this.activity !== null) ? this.lastAgent + this.idleMs : -Infinity,
    ].map((t) => t - now).filter((t) => t > 0);
    return times.length ? Math.ceil(Math.min(...times)) : null;
  }
}
