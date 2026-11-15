// epoll(7): an interest list of (file, fd) pairs and their readiness.
//
// Every entry stays registered on its file's poll queues, so a wake-up of
// the file marks the entry and wakes whoever waits on the epoll instance
// (epoll_wait, poll() on the epoll fd, an enclosing epoll). Readiness itself
// is always re-read from File.poll() when events are collected:
//
// - level-triggered entries are reported while the condition holds;
// - edge-triggered entries are reported once per wake-up of the file in
//   which the condition holds (and once when added or modified while ready);
// - EPOLLONESHOT entries are disabled after one report until EPOLL_CTL_MOD.
//
// Wake-ups carry no event mask here (Linux passes one), so an edge-triggered
// entry may also be reported after a wake-up that did not concern it, such
// as a partial read leaving data behind. Event loops tolerate such extra
// reports; a missed edge would hang them.
//
// An entry does not keep its file open: it disappears once the open file
// description is released (noticed when the file wakes its queues on
// release, or else at the next scan of the set).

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
    if (!this.disabled) this.ep.wait.wake();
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
  /** All entries, in the order they are scanned; reported entries move to the end. */
  private readonly order = new Set<EpollItem>();
  /** Epoll instances that contain this one, with the number of entries each. */
  private readonly parents = new Map<EpollFile, number>();
  /** Woken when an entry may have become ready. */
  readonly wait = new WaitQueue();

  constructor() {
    super(O_RDWR);
  }

  private find(file: File, fd: number): EpollItem | undefined {
    const item = this.byFile.get(file)?.get(fd);
    if (item && item.dead) {
      this.drop(item);
      return undefined;
    }
    return item;
  }

  /** @internal Removes an entry (EPOLL_CTL_DEL, or its file was released). */
  drop(item: EpollItem): void {
    item.unsubscribe();
    if (!this.order.delete(item)) return;
    const byFd = this.byFile.get(item.file);
    if (byFd) {
      byFd.delete(item.fd);
      if (byFd.size === 0) this.byFile.delete(item.file);
    }
    if (item.file instanceof EpollFile) item.file.unlinkParent(this);
  }

  private unlinkParent(parent: EpollFile): void {
    const n = (this.parents.get(parent) ?? 0) - 1;
    if (n > 0) this.parents.set(parent, n);
    else this.parents.delete(parent);
  }

  /** Nesting depth above this instance: how many epoll levels contain it. */
  private depthAbove(): number {
    let depth = 0;
    for (const p of this.parents.keys()) if (p.refs > 0) depth = Math.max(depth, 1 + p.depthAbove());
    return depth;
  }

  /** Nesting depth below this instance, or -1 if `target` is reachable from it. */
  private depthBelow(target: EpollFile): number {
    if (this === target) return -1;
    let depth = 0;
    for (const item of this.order) {
      if (!(item.file instanceof EpollFile) || item.dead) continue;
      const d = item.file.depthBelow(target);
      if (d < 0) return -1;
      depth = Math.max(depth, 1 + d);
    }
    return depth;
  }

  /**
   * EPOLL_CTL_ADD / MOD / DEL. The caller has checked the descriptors, that
   * `file` can be polled and is not this instance, and the EPOLLEXCLUSIVE
   * rules.
   */
  ctl(op: number, fd: number, file: File, events: number, data: bigint): void {
    if (op === EPOLL_CTL_ADD && file instanceof EpollFile) {
      const below = file.depthBelow(this);
      if (below < 0 || below + 1 + this.depthAbove() > MAX_NESTS) throw new KError(E.LOOP);
    }
    const item = this.find(file, fd);
    switch (op) {
      case EPOLL_CTL_ADD: {
        if (item) throw new KError(E.EXIST);
        const added = new EpollItem(this, file, fd, events, data);
        let byFd = this.byFile.get(file);
        if (!byFd) this.byFile.set(file, (byFd = new Map()));
        byFd.set(fd, added);
        this.order.add(added);
        added.subscribe();
        if (file instanceof EpollFile) file.parents.set(this, (file.parents.get(this) ?? 0) + 1);
        break;
      }
      case EPOLL_CTL_MOD:
        if (!item) throw new KError(E.NOENT);
        if (item.events & EPOLLEXCLUSIVE) throw new KError(E.INVAL);
        item.events = events;
        item.data = data;
        item.edge = true;
        item.disabled = false;
        break;
      case EPOLL_CTL_DEL:
        if (!item) throw new KError(E.NOENT);
        this.drop(item);
        return;
      default:
        throw new KError(E.INVAL);
    }
    // The entry is re-checked by anyone waiting on this instance.
    this.wait.wake();
  }

  /** Takes up to `max` events, consuming edges and one-shot entries. */
  collect(max: number): EpollEvent[] {
    const out: EpollEvent[] = [];
    const reported: EpollItem[] = [];
    for (const item of this.order) {
      if (out.length >= max) break;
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
      reported.push(item);
    }
    // Round-robin: entries just reported go to the back of the line, so a
    // small maxevents cannot starve the others.
    for (const item of reported) {
      this.order.delete(item);
      this.order.add(item);
    }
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
    for (const item of this.order) {
      if (item.dead) {
        this.drop(item);
        continue;
      }
      if (item.ready()) return POLLIN;
    }
    return 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.wait];
  }

  protected release(): void {
    for (const item of [...this.order]) this.drop(item);
    this.parents.clear();
    this.wait.wake();
  }

  protected anonMode(): number {
    return 0o600;
  }

  protected anonName(): string {
    return 'eventpoll';
  }
}
