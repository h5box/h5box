// Process workers: started ahead of need, and reused.
//
// A new worker has to load the process runtime before it can start a program
// (Node: 30–40 ms, Chromium: 10–15 ms), and the runtime's code runs slowly
// until the engine has optimised it in that worker (a grep -r that makes many
// calls: 4 times as long). So the kernel keeps some workers started, and takes
// back the worker of a thread that ended cleanly instead of ending it
// (Kernel.removeTask, SyscallServer.release). Such a worker has unwound to its
// event loop and let go of the process; it says so with a 'ready' message,
// which also lists the memories of earlier images that its heap has not
// collected yet (each StartMessage carries the memory's id) and their sizes.
//
// Those wrappers keep their memories alive. Most are memories the kernel uses
// or keeps for reuse anyway (MemoryPool), but one the kernel has let go of is
// then kept by nothing but worker heaps, and a worker that does not allocate
// is never collected (Node and Chromium: not in hundreds of reuses). So the
// pool counts the memories no running process uses that some worker still
// holds; past WorkerReuse.pinned of them or .pinnedBytes, or when the host refuses a
// new memory, the idle workers holding them are ended, and the busy ones when
// they come back. Once the pool has been quiet IDLE_MS, the workers that have
// served a process are ended and fresh ones take their place: as many as the
// last burst of starts had out at once, within [floor, CAP].
//
// Growing a shared memory makes WebKit walk every instance on it, those in
// other workers' heaps included, and one being collected or torn down at that
// moment crashes the page (docs/architecture.md, 缺口 2). An old instance in a
// reused worker's heap stays on its memory until that heap is collected, so a
// memory handed to a new process may be grown while it goes. WorkerReuse
// `shareHeld: false` keeps such memories out of the kernel's memory pool.
//
// What is handed out: a ready used worker, the one that came back last first
// (the others age out); else one being released (used, ready within
// microseconds, at most 10 ms); else a ready fresh worker; else the oldest
// that is still loading; else a new one.

import { CHANNEL_PROTOCOL, protocolMismatch } from '../shared/channel.ts';
import type { WorkerLike } from './platform.ts';

/** Workers kept idle at most. */
const CAP = 8;
/** After this long without a start or an end, used workers are ended and fresh ones made instead. */
const IDLE_MS = 30_000;
/** KernelOptions.workerReuse, when not just on or off. */
export interface WorkerReuse {
  /** Memories no process uses that worker heaps may keep alive between them (default 16; the memory pool keeps 8)... */
  pinned?: number;
  /** ...and their bytes (default 256 MiB; the memory pool keeps 128 MiB). */
  pinnedBytes?: number;
  /**
   * Whether a memory may go back to the memory pool, for another process,
   * while a worker heap may still hold an old instance on it (default true).
   */
  shareHeld?: boolean;
}

interface Slot {
  worker: WorkerLike;
  /** loading: a new worker; releasing: back from a process, unwinding; ready: either, idle now. */
  state: 'loading' | 'releasing' | 'ready';
  /** Has served a process. */
  used: boolean;
}

interface Known {
  /** Has run a JavaScript executable, which changes the worker's global state: never reused. */
  tainted: boolean;
  /** The memories its heap still held when it last said it was ready: [id, bytes]. */
  held: [number, number][];
  /** StartMessages with a memory sent to it, and the ids of those it may not have received at its last report: [id, n]. */
  sends: number;
  sent: [number, number][];
  /** Holds memories nobody else uses: ended when it comes back. */
  retire: boolean;
}

export interface WorkerPoolStats {
  idle: number;
  ready: number;
  /** Workers handed out and not back yet. */
  busy: number;
  /** Fresh workers kept ready when the pool is quiet. */
  target: number;
  made: number;
  reused: number;
  ended: number;
  /**
   * Memories no process uses, kept alive by workers' heaps (as of their last
   * report), and their MiB; not counting busy workers already marked to be
   * ended when they come back (`retiring`).
   */
  pinned: number;
  pinnedMiB: number;
  retiring: number;
}

export class WorkerPool {
  private readonly create: () => WorkerLike;
  private readonly floor: number;
  private readonly reuse: Required<WorkerReuse> | null;
  /** The memories processes are using now. */
  private readonly inUse: () => Iterable<WebAssembly.Memory | null>;
  private readonly log: (level: 'info' | 'warn', message: string) => void;
  private readonly late: ((msg: unknown) => void) | undefined;
  private readonly onSettle: (() => void) | undefined;
  /** Idle workers, oldest first. */
  private readonly idle: Slot[] = [];
  /** Every worker that is not ended. */
  private readonly known = new Map<WorkerLike, Known>();
  private readonly ids = new WeakMap<WebAssembly.Memory, number>();
  private nextId = 1;
  /** Handed out since the pool was last quiet, and how many of them were out at once at most. */
  private burst = new Set<WorkerLike>();
  private peak = 0;
  private target: number;
  private running = false;
  private quiet: ReturnType<typeof setTimeout> | undefined;
  private refilling = false;
  /** A worker of another build said it was ready (ready()). */
  private foreign = false;
  private readonly counts = { made: 0, reused: 0, ended: 0 };

  /**
   * `floor`: fresh workers kept at least (KernelOptions.workerPool). `late`: what an idle worker says besides that it
   * is ready, which its thread posted before it ended and the kernel had stopped listening for it.
   */
  constructor(opts: {
    create: () => WorkerLike;
    floor: number;
    reuse: boolean | WorkerReuse;
    inUse: () => Iterable<WebAssembly.Memory | null>;
    log: (level: 'info' | 'warn', message: string) => void;
    late?: (msg: unknown) => void;
    onSettle?: () => void;
  }) {
    this.create = opts.create;
    this.floor = Math.max(0, opts.floor);
    const reuse = opts.reuse === true ? {} : opts.reuse;
    this.reuse = reuse ? { pinned: 16, pinnedBytes: 256 << 20, shareHeld: true, ...reuse } : null;
    this.target = this.floor;
    this.inUse = opts.inUse;
    this.log = opts.log;
    this.late = opts.late;
    this.onSettle = opts.onSettle;
  }

  start(): void {
    this.running = true;
    this.refill();
  }

  /**
   * Pre-starts fresh idle workers up to `count` (clamped to CAP) without raising `floor`,
   * so an upcoming thread burst finds workers already loaded. Idle workers sleep on `onmessage`
   * and burn no CPU; after IDLE_MS of quiet, `settle()` returns to `floor`.
   */
  warm(count: number): void {
    if (!this.running || this.floor === 0) return;
    const want = Math.min(Math.max(CAP, this.floor), Math.max(this.target, Math.floor(count)));
    if (!(want > this.target)) return;
    this.target = want;
    this.activity();
    this.refill();
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.quiet);
    for (const slot of this.idle.splice(0)) this.end(slot.worker);
  }

  /** A worker for a new thread. */
  take(): WorkerLike {
    const i = this.pick();
    const slot = i >= 0 ? this.idle.splice(i, 1)[0] : null;
    if (slot?.used) this.counts.reused++;
    const worker = slot ? slot.worker : this.make();
    this.burst.add(worker);
    this.peak = Math.max(this.peak, this.burst.size);
    this.activity();
    this.refill();
    return worker;
  }

  private pick(): number {
    for (let i = this.idle.length - 1; i >= 0; i--) if (this.idle[i].state === 'ready' && this.idle[i].used) return i;
    for (let i = this.idle.length - 1; i >= 0; i--) if (this.idle[i].state === 'releasing') return i;
    for (let i = this.idle.length - 1; i >= 0; i--) if (this.idle[i].state === 'ready') return i;
    return this.idle.findIndex((s) => s.state === 'loading');
  }

  private memoryId(memory: WebAssembly.Memory): number {
    let id = this.ids.get(memory);
    if (id === undefined) this.ids.set(memory, (id = this.nextId++));
    return id;
  }

  /** `memory` goes to `worker` in a StartMessage: the id by which the worker reports holding it. */
  send(worker: WorkerLike, memory: WebAssembly.Memory): number {
    const id = this.memoryId(memory);
    const k = this.known.get(worker);
    if (k) k.sent.push([id, ++k.sends]);
    return id;
  }

  /** Whether `memory` may serve another process (WorkerReuse.shareHeld): no worker heap may hold an instance on it. */
  mayShare(memory: WebAssembly.Memory): boolean {
    if (!this.reuse || this.reuse.shareHeld) return true;
    const id = this.memoryId(memory);
    for (const k of this.known.values()) if (k.sent.some(([sent]) => sent === id) || k.held.some(([held]) => held === id)) return false;
    return true;
  }

  /** The worker is never reused: it is to run a JavaScript executable, or its thread trapped or failed. */
  taint(worker: WorkerLike): void {
    const k = this.known.get(worker);
    if (k) k.tainted = true;
  }

  /**
   * A worker whose thread has ended. `release`, if the thread can unwind to
   * the worker's event loop: called if the pool keeps the worker
   * (SyscallServer.release). Otherwise the worker is ended.
   */
  giveBack(worker: WorkerLike, release: (() => void) | null, deferUnpin = false): void {
    this.burst.delete(worker);
    this.activity();
    const k = this.known.get(worker);
    const limit = Math.max(CAP, this.floor);
    let evict = -1;
    if (this.reuse && release && k && !k.tainted && !k.retire && this.running && this.idle.length >= limit) {
      evict = this.idle.findIndex((s) => !s.used && s.state === 'loading');
      if (evict < 0) evict = this.idle.findIndex((s) => !s.used);
    }
    if (!this.reuse || !release || !k || k.tainted || k.retire || !this.running || (this.idle.length >= limit && evict < 0)) {
      this.end(worker);
    } else {
      if (evict >= 0) this.end(this.idle.splice(evict, 1)[0].worker);
      release();
      this.idle.push({ worker, state: 'releasing', used: true });
      this.listen(worker);
    }
    // A process may have ended: memories it used are now kept by nobody but heaps.
    if (!deferUnpin) this.unpin();
  }

  /**
   * A worker said it is ready (loaded, or done with a process), its heap
   * holding the memories `held` of the first `received` sent to it. False
   * if it is of another build (`protocol`): it is ended, or never reused.
   */
  ready(worker: WorkerLike, held: [number, number][], received: number, protocol: unknown): boolean {
    const k = this.known.get(worker);
    if (!k) return true;
    // Its process worker script from a cache, this kernel's not (or the other way round): the worker serves no thread.
    // Said once; and none is started ahead of need any more, each would only be ended in turn.
    if (protocol !== CHANNEL_PROTOCOL) {
      if (!this.foreign) this.log('warn', protocolMismatch(protocol));
      this.foreign = true;
      k.tainted = true;
      const i = this.idle.findIndex((s) => s.worker === worker);
      if (i >= 0) this.end(this.idle.splice(i, 1)[0].worker);
      return false;
    }
    k.held = held;
    k.sent = k.sent.filter(([, n]) => n > received);
    const i = this.idle.findIndex((s) => s.worker === worker);
    if (i >= 0) {
      // Ready ones go after those that were ready before (pick() takes the last within used / fresh).
      const [slot] = this.idle.splice(i, 1);
      slot.state = 'ready';
      this.idle.push(slot);
    }
    this.unpin();
    return true;
  }

  stats(): WorkerPoolStats {
    const pinned = this.pinned(false);
    return {
      idle: this.idle.length,
      ready: this.idle.filter((s) => s.state === 'ready').length,
      busy: this.known.size - this.idle.length,
      target: this.target,
      ...this.counts,
      pinned: pinned.size,
      pinnedMiB: Math.round(sum(pinned) / 2 ** 20),
      retiring: [...this.known.values()].filter((k) => k.retire).length,
    };
  }

  /**
   * The memories no process uses that some worker's heap holds, with their
   * sizes: those of all workers, or of those not to be ended anyway.
   */
  private pinned(all: boolean): Map<number, number> {
    const live = new Set<number>();
    for (const m of this.inUse()) if (m) live.add(this.memoryId(m));
    const pinned = new Map<number, number>();
    for (const k of this.known.values()) {
      if (!all && k.retire) continue;
      for (const [id, bytes] of k.held) if (!live.has(id)) pinned.set(id, Math.max(bytes, pinned.get(id) ?? 0));
    }
    return pinned;
  }

  /**
   * Too many memories kept alive by heaps only, or (`now`) the host refused a
   * new memory: the workers holding them go, the idle ones at once.
   */
  unpin(now = false): void {
    // Busy workers already marked keep theirs until they come back; they do not count again.
    const pinned = this.pinned(now);
    const r = this.reuse;
    if (pinned.size === 0 || (!now && (!r || (pinned.size <= r.pinned && sum(pinned) <= r.pinnedBytes)))) return;
    if (now) this.log('info', `ending the process workers that keep ${pinned.size} memories alive: a new one was refused`);
    const holds = (k: Known): boolean => k.held.some(([id]) => pinned.has(id));
    for (let i = this.idle.length - 1; i >= 0; i--) {
      if (holds(this.known.get(this.idle[i].worker)!)) this.end(this.idle.splice(i, 1)[0].worker);
    }
    for (const k of this.known.values()) if (holds(k)) k.retire = true;
    this.refill();
  }

  /**
   * Quiet (IDLE_MS without a start or an end, or now): the workers that have
   * served a process are ended (their heaps may keep memories alive), and
   * fresh ones are kept for as many starts at once as the last burst had.
   */
  settle(): void {
    clearTimeout(this.quiet);
    this.onSettle?.();
    this.target = Math.min(Math.max(CAP, this.floor), Math.max(this.floor, this.peak));
    this.burst = new Set();
    this.peak = 0;
    for (let i = this.idle.length - 1; i >= 0; i--) {
      if (this.idle[i].used) this.end(this.idle.splice(i, 1)[0].worker);
    }
    for (let i = this.idle.length - 1; i >= 0 && this.idle.length > this.target; i--) {
      if (this.idle[i].state === 'loading') this.end(this.idle.splice(i, 1)[0].worker);
    }
    while (this.idle.length > this.target) {
      this.end(this.idle.pop()!.worker);
    }
    this.refill();
  }

  private make(): WorkerLike {
    const worker = this.create();
    this.counts.made++;
    this.known.set(worker, { tainted: false, held: [], sends: 0, sent: [], retire: false });
    return worker;
  }

  private end(worker: WorkerLike): void {
    worker.onmessage = null;
    worker.onerror = null;
    if (this.known.delete(worker)) this.counts.ended++;
    worker.terminate();
  }

  /** While idle, a worker reports to the pool; if it fails, it is gone. */
  private listen(worker: WorkerLike): void {
    worker.onmessage = (data) => {
      const msg = data as { type?: string; held?: [number, number][]; received?: number; protocol?: number };
      if (msg?.type === 'ready') this.ready(worker, msg.held ?? [], msg.received ?? 0, msg.protocol);
      else this.late?.(msg);
    };
    worker.onerror = (err) => {
      const i = this.idle.findIndex((s) => s.worker === worker);
      if (i >= 0) this.idle.splice(i, 1);
      this.log('warn', `process worker failed while idle: ${(err as Error)?.message ?? err}`);
      this.end(worker);
    };
  }

  /** Tops the idle workers up to the target with fresh ones, on a later task (not while a burst is being served). */
  private refill(): void {
    if (this.foreign || this.refilling || !this.running || this.idle.length >= this.target) return;
    this.refilling = true;
    setTimeout(() => {
      this.refilling = false;
      while (this.running && !this.foreign && this.idle.length < this.target) {
        let worker: WorkerLike;
        try {
          worker = this.make();
        } catch (err) {
          this.log('warn', `could not pre-start a process worker: ${(err as Error).message}`);
          break;
        }
        this.idle.push({ worker, state: 'loading', used: false });
        this.listen(worker);
      }
    }, 0);
  }

  /** A start or an end: the pool is quiet IDLE_MS after the last one. */
  private activity(): void {
    clearTimeout(this.quiet);
    if (this.running) this.quiet = setTimeout(() => this.settle(), IDLE_MS);
  }
}

const sum = (sizes: Map<number, number>): number => {
  let n = 0;
  for (const bytes of sizes.values()) n += bytes;
  return n;
};
