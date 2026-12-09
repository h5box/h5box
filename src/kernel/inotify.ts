// inotify(7): watches on inodes and the event queues that inotify files read.
//
// Events are produced at one set of points in the filesystem layer:
//   * memfs.ts: names created, removed and moved (fsnotifyCreate,
//     fsnotifyDelete, fsnotifyMove, fsnotifyLinkCount) and file contents
//     changed (IN_MODIFY);
//   * vfs.ts: opens (IN_OPEN) and attribute changes (IN_ATTRIB);
//   * file.ts: reads (IN_ACCESS) and the last close of an open file
//     (IN_CLOSE_WRITE, IN_CLOSE_NOWRITE).
// An event on an inode goes to the watches on that inode and, for the events
// about a file's contents, attributes, opens and closes, also to the watches
// on the directory that names it (Inode.dentry, kept up to date here).
//
// The inotify file itself and its syscalls are in sys/inotify.ts.

import * as A from '../shared/abi.ts';
import { encodeOsBytes } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import type { Inode } from './fs/inode.ts';
import { leasesWatched } from './lease.ts';
import { WaitQueue } from './wait.ts';

/** Default of /proc/sys/fs/inotify/max_queued_events. */
export const MAX_QUEUED_EVENTS = 16384;
/** Default of /proc/sys/fs/inotify/max_user_instances. */
export const MAX_USER_INSTANCES = 128;
/** Watches one inotify instance may hold. */
const MAX_WATCHES = 8192;
/** sizeof(struct inotify_event) without the name. */
const EVENT_HEADER = 16;
/** Per-event and per-watch overhead charged against Limits (bytes). */
const EVENT_OVERHEAD = 64;
const WATCH_OVERHEAD = 64;
/** Bits of a watch mask that are kept: the events and the flags that affect delivery. */
const STORED_BITS = A.IN_ALL_EVENTS | A.IN_ONESHOT | A.IN_EXCL_UNLINK;
/** Events that are also reported to the watches on the directory holding the inode. */
const CHILD_EVENTS = A.IN_ACCESS | A.IN_MODIFY | A.IN_ATTRIB | A.IN_CLOSE_WRITE | A.IN_CLOSE_NOWRITE | A.IN_OPEN;

export interface Watch {
  readonly group: InotifyGroup;
  readonly inode: Inode;
  readonly wd: number;
  mask: number;
}

interface QueuedEvent {
  wd: number;
  mask: number;
  cookie: number;
  name: string;
  /** The name NUL-padded to a multiple of 16 bytes, as read() returns it (empty: no name). */
  nameBytes: Uint8Array;
  /** Bytes charged to Limits for this event (0 for overflow sentinel or when uncharged). */
  cost: number;
}

const NO_NAME = new Uint8Array(0);

function paddedName(name: string): Uint8Array {
  if (name === '') return NO_NAME;
  const bytes = encodeOsBytes(name);
  const out = new Uint8Array(Math.ceil((bytes.byteLength + 1) / EVENT_HEADER) * EVENT_HEADER);
  out.set(bytes);
  return out;
}

/** The watches and the event queue behind one inotify file. */
export class InotifyGroup {
  readonly readWait = new WaitQueue();
  private readonly watches = new Map<number, Watch>();
  private readonly onCharge: ((delta: number) => boolean) | null;
  private charged = 0;
  private lastWd = 0;
  private queue: QueuedEvent[] = [];
  private head = 0;
  private overflowQueued = false;
  private closed = false;

  constructor(onCharge: ((delta: number) => boolean) | null = null) {
    this.onCharge = onCharge;
  }

  /** Number of events waiting to be read. */
  get pending(): number {
    return this.queue.length - this.head;
  }

  /** Bytes the waiting events take when read (FIONREAD). */
  get pendingBytes(): number {
    let n = 0;
    for (let i = this.head; i < this.queue.length; i++) n += EVENT_HEADER + this.queue[i].nameBytes.byteLength;
    return n;
  }

  /** inotify_add_watch(): returns the watch descriptor. */
  addWatch(inode: Inode, mask: number): number {
    const bits = (mask & STORED_BITS) >>> 0;
    const existing = inode.watches ? inode.watches.find((w) => w.group === this) : undefined;
    if (existing) {
      if (mask & A.IN_MASK_CREATE) throw new KError(E.EXIST);
      existing.mask = mask & A.IN_MASK_ADD ? (existing.mask | bits) >>> 0 : bits;
      return existing.wd;
    }
    if (this.watches.size >= MAX_WATCHES) throw new KError(E.NOSPC);
    if (this.onCharge) {
      if (!this.onCharge(WATCH_OVERHEAD)) throw new KError(E.NOMEM);
      this.charged += WATCH_OVERHEAD;
    }
    do {
      this.lastWd = this.lastWd >= 0x7fffffff ? 1 : this.lastWd + 1;
    } while (this.watches.has(this.lastWd));
    // Reads and closes are events from here on: the threads that read it without the kernel stop (lease.ts),
    // and a file one of them has closed is closed before the watch could hear of it.
    leasesWatched(inode);
    const watch: Watch = { group: this, inode, wd: this.lastWd, mask: bits };
    this.watches.set(watch.wd, watch);
    (inode.watches ??= []).push(watch);
    return watch.wd;
  }

  /** inotify_rm_watch(). */
  removeWatch(wd: number): void {
    const watch = this.watches.get(wd);
    if (!watch) throw new KError(E.INVAL);
    this.drop(watch, true);
  }

  /** Detaches a watch from its inode; `ignored` tells the reader with IN_IGNORED. */
  drop(watch: Watch, ignored: boolean): void {
    if (this.watches.get(watch.wd) !== watch) return;
    this.watches.delete(watch.wd);
    const list = watch.inode.watches;
    if (list) {
      const i = list.indexOf(watch);
      if (i >= 0) list.splice(i, 1);
      if (list.length === 0) watch.inode.watches = null;
    }
    if (this.onCharge) {
      this.charged -= WATCH_OVERHEAD;
      this.onCharge(-WATCH_OVERHEAD);
    }
    if (ignored) this.enqueue(watch.wd, A.IN_IGNORED, 0, '');
  }

  private queueOverflow(): void {
    if (this.overflowQueued) return;
    this.overflowQueued = true;
    this.push({ wd: -1, mask: A.IN_Q_OVERFLOW, cookie: 0, name: '', nameBytes: NO_NAME, cost: 0 });
  }

  /**
   * Queues an event. An event identical to the last unread one is merged
   * into it; once the queue is full (or memory limits refuse it), events are
   * dropped and a single IN_Q_OVERFLOW event is queued in their place.
   */
  enqueue(wd: number, mask: number, cookie: number, name: string, sharedNameBytes?: Uint8Array): void {
    if (this.closed) return;
    if (this.pending >= MAX_QUEUED_EVENTS) {
      this.queueOverflow();
      return;
    }
    if (this.pending > 0) {
      const last = this.queue[this.queue.length - 1];
      if (last.wd === wd && last.mask === mask && last.cookie === cookie && last.name === name) return;
    }
    const nameBytes = sharedNameBytes ?? paddedName(name);
    const cost = this.onCharge ? EVENT_OVERHEAD + nameBytes.byteLength : 0;
    if (this.onCharge) {
      if (!this.onCharge(cost)) {
        this.queueOverflow();
        return;
      }
      this.charged += cost;
    }
    this.push({ wd, mask, cookie, name, nameBytes, cost });
  }

  private push(event: QueuedEvent): void {
    this.queue.push(event);
    this.readWait.wake();
  }

  /**
   * Takes as many whole events as fit in `len` bytes, packed as
   * `struct inotify_event { i32 wd; u32 mask; u32 cookie; u32 len; char name[len]; }`.
   * That record has the same layout on every Linux ABI (fixed-width fields,
   * no pointers), so it is produced here, as the bytes read() returns.
   * EINVAL if not even the first event fits.
   */
  read(len: number): Uint8Array {
    let size = 0;
    let end = this.head;
    while (end < this.queue.length) {
      const bytes = EVENT_HEADER + this.queue[end].nameBytes.byteLength;
      if (size + bytes > len) break;
      size += bytes;
      end++;
    }
    if (end === this.head) throw new KError(E.INVAL);
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    let p = 0;
    let freed = 0;
    for (let i = this.head; i < end; i++) {
      const ev = this.queue[i];
      view.setInt32(p, ev.wd, true);
      view.setUint32(p + 4, ev.mask >>> 0, true);
      view.setUint32(p + 8, ev.cookie >>> 0, true);
      view.setUint32(p + 12, ev.nameBytes.byteLength, true);
      out.set(ev.nameBytes, p + EVENT_HEADER);
      p += EVENT_HEADER + ev.nameBytes.byteLength;
      freed += ev.cost;
      if (ev.mask === A.IN_Q_OVERFLOW) this.overflowQueued = false;
    }
    this.head = end;
    if (freed > 0 && this.onCharge) {
      this.charged -= freed;
      this.onCharge(-freed);
    }
    if (this.head === this.queue.length) {
      this.queue = [];
      this.head = 0;
    } else if (this.head > 1024 && this.head * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    return out;
  }

  /** The inotify file was closed: all watches go away silently. */
  close(): void {
    this.closed = true;
    for (const watch of [...this.watches.values()]) this.drop(watch, false);
    this.queue = [];
    this.head = 0;
    if (this.charged > 0 && this.onCharge) {
      const left = this.charged;
      this.charged = 0;
      this.onCharge(-left);
    }
  }
}

// --- event sources ------------------------------------------------------------

const dirBit = (inode: Inode): number => (inode.isDir ? A.IN_ISDIR : 0);

/**
 * Queues `mask` for the watches on `target` that asked for it. `child` is set
 * when `target` is the directory of the inode the event is about.
 */
function send(target: Inode, mask: number, name: string, cookie: number, child: Inode | null): void {
  const list = target.watches;
  if (!list) return;
  let shared: Uint8Array | undefined;
  for (const watch of list.slice()) {
    if (!(watch.mask & mask & A.IN_ALL_EVENTS)) continue;
    // IN_EXCL_UNLINK: nothing about children that are no longer linked.
    if (child && watch.mask & A.IN_EXCL_UNLINK && child.nlink === 0) continue;
    shared ??= paddedName(name);
    watch.group.enqueue(watch.wd, mask, cookie, name, shared);
    if (watch.mask & A.IN_ONESHOT) watch.group.drop(watch, true);
  }
}

/** The inode has no names left: its watches end with IN_DELETE_SELF and IN_IGNORED. */
function gone(inode: Inode): void {
  const list = inode.watches;
  if (!list) return;
  const mask = A.IN_DELETE_SELF | dirBit(inode);
  for (const watch of list.slice()) {
    if (watch.mask & A.IN_DELETE_SELF) watch.group.enqueue(watch.wd, mask, 0, '');
    watch.group.drop(watch, true);
  }
}

/**
 * Something happened to an inode's contents or attributes, or a file on it
 * was opened, read or closed (IN_ACCESS, IN_MODIFY, IN_ATTRIB, IN_OPEN,
 * IN_CLOSE_*): tells the inode's watches and its directory's.
 */
export function fsnotify(inode: Inode, event: number): void {
  if (event & A.IN_MODIFY) inode.modCount++;
  const dentry = inode.dentry;
  if (!inode.watches && !(dentry && dentry.dir.watches)) return;
  const mask = event | dirBit(inode);
  send(inode, mask, '', 0, null);
  if (dentry && event & CHILD_EVENTS) send(dentry.dir, mask, dentry.name, 0, inode);
}

/** The inode's link count changed: IN_ATTRIB to the inode itself, as link(2) and unlink(2) do. */
export function fsnotifyLinkCount(inode: Inode): void {
  send(inode, A.IN_ATTRIB | dirBit(inode), '', 0, null);
}

/** `name` was added to `dir` (create, mkdir, mknod, symlink, link). */
export function fsnotifyCreate(dir: Inode, name: string, child: Inode): void {
  if (!child.dentry) child.dentry = { dir, name };
  send(dir, A.IN_CREATE | dirBit(child), name, 0, null);
}

/** `name` was removed from `dir` (unlink, rmdir) and `child` has lost that link. */
export function fsnotifyDelete(dir: Inode, name: string, child: Inode): void {
  if (!child.isDir) fsnotifyLinkCount(child);
  send(dir, A.IN_DELETE | dirBit(child), name, 0, null);
  if (child.nlink === 0) {
    // Keep the old name: an unlinked file that is still open reports to its
    // directory under it, unless the watch asked for IN_EXCL_UNLINK.
    gone(child);
  } else if (child.dentry && child.dentry.dir === dir && child.dentry.name === name) {
    child.dentry = null;
  }
}

let lastCookie = 0;

/**
 * `child` moved from `oldDir`/`oldName` to `newDir`/`newName`, replacing
 * `replaced` if there was something under the new name. The IN_MOVED_FROM
 * and IN_MOVED_TO events share a cookie.
 */
export function fsnotifyMove(
  oldDir: Inode,
  oldName: string,
  newDir: Inode,
  newName: string,
  child: Inode,
  replaced: Inode | null,
): void {
  const d = child.dentry;
  if (!d || (d.dir === oldDir && d.name === oldName)) child.dentry = { dir: newDir, name: newName };
  if (oldDir.watches || newDir.watches) {
    lastCookie = (lastCookie + 1) >>> 0 || 1;
    send(oldDir, A.IN_MOVED_FROM | dirBit(child), oldName, lastCookie, null);
    send(newDir, A.IN_MOVED_TO | dirBit(child), newName, lastCookie, null);
  }
  if (replaced) fsnotifyLinkCount(replaced);
  send(child, A.IN_MOVE_SELF | dirBit(child), '', 0, null);
  if (replaced && replaced.nlink === 0) gone(replaced);
}
