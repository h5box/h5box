// epoll(7): an interest list of (file, fd) pairs and their readiness.
//
// Every entry stays registered on its file's poll queues, so a wake-up of
// the file puts the entry on the ready list and wakes whoever waits on the
// epoll instance (epoll_wait, poll() on the epoll fd, an enclosing epoll).
// Readiness is re-read from File.poll() only for entries on the ready list:
//
// - level-triggered entries are put back at the tail of the ready list after
//   being reported (round-robin fairness, and re-checked next time);
// - edge-triggered entries leave the ready list once reported and return on
//   the next wake-up of the file (or on EPOLL_CTL_MOD while ready);
// - EPOLLONESHOT entries are disabled after one report until EPOLL_CTL_MOD.
//
// Wake-ups carry no event mask here (Linux passes one), so an edge-triggered
// entry may also be reported after a wake-up that did not concern it, such
// as a partial read leaving data behind. Event loops tolerate such extra
// reports; a missed edge would hang them.
//
// An entry does not keep its file open: it disappears once the open file
// description is released (noticed when the file wakes its queues on
// release, or else when next inspected).
//
// Nesting depth is bounded by MAX_NESTS (4) with O(1) cycle/depth checks from
// maintained height and ancestor depth. Non-epoll leaf files enforce Linux's
// reverse-path limits [500, 100, 50, 10] for 1..4 epoll-in-epoll hops (EINVAL)
// so a nested epoll DAG cannot amplify wake-ups or readiness checks.

import {
  EPOLLET,
  EPOLLEXCLUSIVE,
  EPOLLONESHOT,
  EPOLL_CTL_ADD,
  EPOLL_CTL_DEL,
  EPOLL_CTL_MOD,
  O_RDWR,
  POLLERR,
  POLLHUP,
  POLLIN,
} from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Task } from './task.ts';
import { WaitQueue, sleepOn, type Wakeable } from './wait.ts';

/** Deepest allowed chain of epoll instances nested in one another (EP_MAX_NESTS). */
const MAX_NESTS = 4;

/**
 * Maximum reverse paths from a non-epoll leaf file at 1..MAX_NESTS epoll-in-epoll
 * hops (Linux fs/eventpoll.c `path_limits`: depth 0 flat epolls are not limited).
 */
const PATH_LIMITS = [Infinity, 500, 100, 50, 10];

/** Non-epoll files -> epoll instances directly watching them (and item count per epoll). */
const leafWatchers = new WeakMap<File, Map<EpollFile, number>>();

function linkLeafWatcher(file: File, ep: EpollFile): void {
  let map = leafWatchers.get(file);
  if (!map) leafWatchers.set(file, (map = new Map()));
  map.set(ep, (map.get(ep) ?? 0) + 1);
}

function unlinkLeafWatcher(file: File, ep: EpollFile): void {
  const map = leafWatchers.get(file);
  if (!map) return;
  const n = (map.get(ep) ?? 0) - 1;
  if (n > 0) map.set(ep, n);
  else {
    map.delete(ep);
    if (map.size === 0) leafWatchers.delete(file);
  }
}

/**
 * True if `file` supports polling. Files that keep File's default poll()
 * (regular files, directories, snapshot files) cannot be watched: EPERM.
 */
export function canPoll(file: File): boolean {
  return file.poll !== File.prototype.poll;
}

export interface EpollEvent {
  events: number;
  data: bigint;
}

class EpollItem implements Wakeable {
  readonly ep: EpollFile;
  readonly file: File;
  readonly fd: number;
  events: number;
  data: bigint;
  /** Set by wake-ups of the file; an edge-triggered entry needs it to be reported. */
  edge = true;
  /** A one-shot entry that has fired and waits for EPOLL_CTL_MOD. */
  disabled = false;
  private queues: WaitQueue[] = [];

  constructor(ep: EpollFile, file: File, fd: number, events: number, data: bigint) {
    this.ep = ep;
    this.file = file;
    this.fd = fd;
    this.events = events;
    this.data = data;
  }

  get dead(): boolean {
    return this.file.refs <= 0;
  }

  wake(): void {
    // Releasing a file usually wakes its queues: forget the entry right away.
    if (this.dead) {
      this.ep.drop(this);
      return;
    }
    this.edge = true;
    if (!this.disabled) this.ep.markReady(this);
  }

  /** Registers on the file's poll queues; the set can grow (a socket that connects). */
  subscribe(): void {
    for (const q of this.file.pollQueues()) {
      if (this.queues.includes(q)) continue;
      q.add(this);
      this.queues.push(q);
    }
  }

  unsubscribe(): void {
    for (const q of this.queues) q.remove(this);
    this.queues = [];
  }

  /** Events that would be reported now, without consuming an edge. */
  ready(): number {
    this.subscribe();
    if (this.disabled) return 0;
    if (this.events & EPOLLET && !this.edge) return 0;
    return this.file.poll() & (this.events | POLLERR | POLLHUP);
  }
}

export class EpollFile extends File {
  private readonly byFile = new Map<File, Map<number, EpollItem>>();
  /** All entries registered on this instance. */
  private readonly order = new Set<EpollItem>();
  /** Entries that may be ready; collect() and poll() inspect only this set. */
  private readonly ready = new Set<EpollItem>();
  /** Epoll instances that contain this one, with the number of entries each. */
  private readonly parents = new Map<EpollFile, number>();
  /** Epoll instances directly watched by this one, with the number of entries each. */
  private readonly children = new Map<EpollFile, number>();
  /** Longest epoll-to-epoll chain below / above this instance (0..MAX_NESTS). */
  private height = 0;
  private above = 0;
  private readonly childHeights = new Int32Array(MAX_NESTS + 1);
  private readonly parentAboves = new Int32Array(MAX_NESTS + 1);
  /** Non-epoll items directly in this instance, and distinct child epolls whose subtree has any. */
  private directLeaves = 0;
  private leafChildren = 0;
  /** Woken when an entry may have become ready. */
  readonly wait = new WaitQueue();

  constructor() {
    super(O_RDWR);
  }

  private get hasAnyLeaf(): boolean {
    return this.directLeaves > 0 || this.leafChildren > 0;
  }

  private find(file: File, fd: number): EpollItem | undefined {
    const item = this.byFile.get(file)?.get(fd);
    if (item && item.dead) {
      this.drop(item);
      return undefined;
    }
    return item;
  }

  /** @internal Puts an entry on the ready list and wakes waiters and enclosing epolls. */
  markReady(item: EpollItem): void {
    this.ready.add(item);
    this.wait.wake();
  }

  /** @internal Removes an entry (EPOLL_CTL_DEL, or its file was released). */
  drop(item: EpollItem): void {
    item.unsubscribe();
    this.ready.delete(item);
    if (!this.order.delete(item)) return;
    const byFd = this.byFile.get(item.file);
    if (byFd) {
      byFd.delete(item.fd);
      if (byFd.size === 0) this.byFile.delete(item.file);
    }
    if (item.file instanceof EpollFile) {
      this.unlinkChild(item.file);
    } else {
      unlinkLeafWatcher(item.file, this);
      const had = this.hasAnyLeaf;
      this.directLeaves--;
      if (had && !this.hasAnyLeaf) this.propagateLeaves(-1);
    }
  }

  private linkChild(child: EpollFile): void {
    const prev = this.children.get(child) ?? 0;
    this.children.set(child, prev + 1);
    child.parents.set(this, (child.parents.get(this) ?? 0) + 1);
    if (prev === 0) {
      this.childHeights[child.height]++;
      this.refreshHeight();
      child.parentAboves[this.above]++;
      child.refreshAbove();
      if (child.hasAnyLeaf) {
        const had = this.hasAnyLeaf;
        this.leafChildren++;
        if (!had) this.propagateLeaves(1);
      }
    }
  }

  private unlinkChild(child: EpollFile): void {
    const next = (this.children.get(child) ?? 0) - 1;
    if (next > 0) this.children.set(child, next);
    else this.children.delete(child);
    const pnext = (child.parents.get(this) ?? 0) - 1;
    if (pnext > 0) child.parents.set(this, pnext);
    else child.parents.delete(this);
    if (next === 0) {
      this.childHeights[child.height]--;
      this.refreshHeight();
      child.parentAboves[this.above]--;
      child.refreshAbove();
      if (child.hasAnyLeaf) {
        const had = this.hasAnyLeaf;
        this.leafChildren--;
        if (had && !this.hasAnyLeaf) this.propagateLeaves(-1);
      }
    }
  }

  private refreshHeight(): void {
    let next = 0;
    for (let h = MAX_NESTS - 1; h >= 0; h--) {
      if (this.childHeights[h] > 0) {
        next = h + 1;
        break;
      }
    }
    if (next === this.height) return;
    const old = this.height;
    this.height = next;
    for (const p of this.parents.keys()) {
      p.childHeights[old]--;
      p.childHeights[next]++;
      p.refreshHeight();
    }
  }

  private refreshAbove(): void {
    let next = 0;
    for (let a = MAX_NESTS - 1; a >= 0; a--) {
      if (this.parentAboves[a] > 0) {
        next = a + 1;
        break;
      }
    }
    if (next === this.above) return;
    const old = this.above;
    this.above = next;
    for (const c of this.children.keys()) {
      c.parentAboves[old]--;
      c.parentAboves[next]++;
      c.refreshAbove();
    }
  }

  private propagateLeaves(delta: 1 | -1): void {
    for (const p of this.parents.keys()) {
      const had = p.hasAnyLeaf;
      p.leafChildren += delta;
      const has = p.hasAnyLeaf;
      if (had !== has) p.propagateLeaves(delta);
    }
  }

  /**
   * Checks Linux's reverse-path limits for every leaf file affected by adding
   * the edge `this -> child` (without mutating the graph).
   */
  private checkEdgePaths(child: EpollFile): void {
    const visited = new Set<EpollFile>();
    const leaves = new Set<File>();
    const collect = (ep: EpollFile): void => {
      if (visited.has(ep) || !ep.hasAnyLeaf) return;
      visited.add(ep);
      if (ep.directLeaves > 0) {
        // Leaves watched solely once in `ep` share identical reverse paths: check one representative.
        let singleChecked = false;
        for (const [f, byFd] of ep.byFile) {
          if (f instanceof EpollFile) continue;
          const w = leafWatchers.get(f);
          if (w && w.size === 1 && byFd.size === 1) {
            if (singleChecked) continue;
            singleChecked = true;
          }
          leaves.add(f);
        }
      }
      for (const c of ep.children.keys()) {
        if (c.refs > 0 && c.hasAnyLeaf) collect(c);
      }
    };
    collect(child);
    for (const leaf of leaves) EpollFile.verifyLeafPaths(leaf, this, child, null);
  }

  /**
   * Counts terminal reverse paths from `file` across depths 1..MAX_NESTS with
   * one hypothetical added edge (`extraParent -> extraChild` or `extraLeafEp -> file`).
   * Throws EINVAL as soon as any depth exceeds PATH_LIMITS.
   */
  private static verifyLeafPaths(
    file: File,
    extraParent: EpollFile | null,
    extraChild: EpollFile | null,
    extraLeafEp: EpollFile | null,
  ): void {
    const counts = [0, 0, 0, 0, 0];
    const walk = (ep: EpollFile, depth: number, mult: number): void => {
      if (depth > MAX_NESTS) throw new KError(E.LOOP);
      let hasParent = false;
      for (const [p, n] of ep.parents) {
        if (p.refs <= 0) continue;
        hasParent = true;
        const add = ep === extraChild && p === extraParent ? n + 1 : n;
        walk(p, depth + 1, mult * add);
      }
      if (ep === extraChild && extraParent && !ep.parents.has(extraParent)) {
        hasParent = true;
        walk(extraParent, depth + 1, mult);
      }
      if (!hasParent && depth > 0) {
        counts[depth] += mult;
        if (counts[depth] > PATH_LIMITS[depth]) throw new KError(E.INVAL);
      }
    };
    const w = leafWatchers.get(file);
    if (w) {
      for (const [ep, n] of w) {
        if (ep.refs <= 0) continue;
        const add = ep === extraLeafEp ? n + 1 : n;
        walk(ep, 0, add);
      }
    }
    if (extraLeafEp && !w?.has(extraLeafEp)) {
      walk(extraLeafEp, 0, 1);
    }
  }

  /**
   * EPOLL_CTL_ADD / MOD / DEL. The caller has checked the descriptors, that
   * `file` can be polled and is not this instance, and the EPOLLEXCLUSIVE
   * rules.
   */
  ctl(op: number, fd: number, file: File, events: number, data: bigint): void {
    const item = this.find(file, fd);
    switch (op) {
      case EPOLL_CTL_ADD: {
        if (item) throw new KError(E.EXIST);
        if (file instanceof EpollFile) {
          // Since MAX_NESTS = 4, any path `file -> ... -> this` of length >= 2 implies
          // this.above >= 2 and file.height >= 2, so `above + 1 + height >= 5 > MAX_NESTS`.
          // Thus checking `parents.has(file)` plus `above + 1 + height > MAX_NESTS` is exact in O(1).
          if (file === this || this.parents.has(file) || this.above + 1 + file.height > MAX_NESTS) {
            throw new KError(E.LOOP);
          }
          if (file.hasAnyLeaf) this.checkEdgePaths(file);
        } else if (this.parents.size > 0) {
          EpollFile.verifyLeafPaths(file, null, null, this);
        }
        const added = new EpollItem(this, file, fd, events, data);
        let byFd = this.byFile.get(file);
        if (!byFd) this.byFile.set(file, (byFd = new Map()));
        byFd.set(fd, added);
        this.order.add(added);
        added.subscribe();
        if (file instanceof EpollFile) {
          this.linkChild(file);
        } else {
          linkLeafWatcher(file, this);
          const had = this.hasAnyLeaf;
          this.directLeaves++;
          if (!had) this.propagateLeaves(1);
        }
        if (added.ready()) this.markReady(added);
        return;
      }
      case EPOLL_CTL_MOD:
        if (!item) throw new KError(E.NOENT);
        if (item.events & EPOLLEXCLUSIVE) throw new KError(E.INVAL);
        item.events = events;
        item.data = data;
        item.edge = true;
        item.disabled = false;
        if (item.ready()) this.markReady(item);
        else this.ready.delete(item);
        return;
      case EPOLL_CTL_DEL:
        if (!item) throw new KError(E.NOENT);
        this.drop(item);
        return;
      default:
        throw new KError(E.INVAL);
    }
  }

  /** Takes up to `max` events, consuming edges and one-shot entries. */
  collect(max: number): EpollEvent[] {
    if (this.ready.size === 0) return [];
    const out: EpollEvent[] = [];
    const requeue: EpollItem[] = [];
    for (const item of this.ready) {
      if (out.length >= max) break;
      this.ready.delete(item);
      if (item.dead) {
        this.drop(item);
        continue;
      }
      const events = item.ready();
      // Like Linux taking an entry off the ready list: an edge is spent
      // once it has been looked at, whether or not the file was ready.
      item.edge = false;
      if (!events) continue;
      out.push({ events, data: item.data });
      if (item.events & EPOLLONESHOT) item.disabled = true;
      else if (!(item.events & EPOLLET)) requeue.push(item);
    }
    // Round-robin: level-triggered entries just reported go to the back of
    // the ready list, after any remaining unvisited ready entries, so a small
    // maxevents cannot starve the others.
    for (const item of requeue) this.ready.add(item);
    return out;
  }

  /**
   * The blocking part of epoll_wait(): sleeps until events are ready or
   * `deadline` (performance clock; Infinity for no timeout) passes.
   */
  async waitEvents(task: Task, max: number, deadline: number): Promise<EpollEvent[]> {
    for (;;) {
      const events = this.collect(max);
      if (events.length > 0) return events;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return events;
      // Host timers take at most 2^31-1 ms; a longer wait just goes round again.
      await sleepOn(task, this.wait, remaining === Infinity ? undefined : Math.min(remaining, 0x7fffffff));
    }
  }

  poll(): number {
    for (const item of this.ready) {
      if (item.dead) {
        this.drop(item);
        continue;
      }
      if (item.ready()) return POLLIN;
      this.ready.delete(item);
    }
    return 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.wait];
  }

  protected release(): void {
    for (const item of [...this.order]) this.drop(item);
    this.ready.clear();
    // Wake enclosing epolls before clearing parents so their dead-item drops unlink cleanly.
    this.wait.wake();
    this.parents.clear();
  }

  protected anonMode(): number {
    return 0o600;
  }

  protected anonName(): string {
    return 'eventpoll';
  }
}
