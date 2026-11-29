// Advisory file locks, kept as Linux keeps them (fs/locks.c): fcntl(2)'s
// record locks and flock(2)'s whole-file locks, two tables that do not see
// each other. SQLite's unix VFS locks its databases with fcntl, so these decide
// whether processes that write one database (Python's sqlite3, the sqlite3
// program, Node's node:sqlite) keep it intact. tests/programs/locks.c holds
// the semantics, checked against Linux.
//
// A lock belongs to an owner; locks of different owners conflict when their
// ranges overlap and one of them is exclusive (a write lock):
//  - F_SETLK/F_SETLKW: the process's descriptor table (Linux's files_struct):
//    threads share them, fork() does not inherit them, exec keeps them,
//    closing any descriptor of the inode drops them all;
//  - F_OFD_* and flock(): the open file description, dropped with its last
//    descriptor;
//  - a thread: the Node.js runtime's native library, of which every thread
//    of a node process has its own copy (each with its own SQLite, which
//    shares its locks among the connections it opens, as SQLite does within
//    a process); dropped when the thread ends.

import { F_RDLCK, F_UNLCK, F_WRLCK } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { WaitQueue, sleepOn, type Sleeper } from '../wait.ts';
import type { Inode } from './inode.ts';

/** Who holds a lock: a descriptor table, an open file description or a thread (see above). */
export type LockOwner = object;

export interface Lock {
  owner: LockOwner;
  /** F_RDLCK (shared) or F_WRLCK (exclusive). */
  type: number;
  start: number;
  /** The last byte, inclusive; Infinity up to the end of any file. */
  end: number;
  /** What F_GETLK reports: the process, or -1 for an open file description's lock. */
  pid: number;
}

interface InodeLocks {
  locks: Lock[];
  /** Woken whenever a lock goes or shrinks (waiters sleep here). */
  readonly wait: WaitQueue;
}

const overlaps = (a: Lock, start: number, end: number): boolean => a.start <= end && start <= a.end;

export class LockTable {
  private readonly byInode = new WeakMap<Inode, InodeLocks>();
  /** The inodes each owner holds locks on, for dropping them all. */
  private readonly held = new Map<LockOwner, Set<Inode>>();
  /** Owners asleep in wait(), and the owner each waits for (deadlock detection). */
  private readonly blockedOn = new Map<LockOwner, LockOwner>();

  /** The first lock of another owner that a lock of `type` on [start, end] would conflict with. */
  conflicting(inode: Inode, owner: LockOwner, type: number, start: number, end: number): Lock | null {
    const il = this.byInode.get(inode);
    if (!il) return null;
    for (const l of il.locks) {
      if (l.owner !== owner && overlaps(l, start, end) && (type === F_WRLCK || l.type === F_WRLCK)) return l;
    }
    return null;
  }

  /** Whether anyone holds a lock on `inode`. */
  any(inode: Inode): boolean {
    const il = this.byInode.get(inode);
    return il !== undefined && il.locks.length > 0;
  }

  /** The lock `owner` has that covers `at`, if any. */
  own(inode: Inode, owner: LockOwner, at: number): Lock | null {
    return this.byInode.get(inode)?.locks.find((l) => l.owner === owner && l.start <= at && at <= l.end) ?? null;
  }

  /**
   * Sets (or with F_UNLCK clears) `owner`'s lock on [start, end]: its own locks
   * there are replaced, split or merged. False on a conflict.
   */
  set(inode: Inode, owner: LockOwner, type: number, start: number, end: number, pid: number): boolean {
    if (type !== F_UNLCK && this.conflicting(inode, owner, type, start, end)) return false;
    let il = this.byInode.get(inode);
    if (!il) {
      if (type === F_UNLCK) return true;
      this.byInode.set(inode, (il = { locks: [], wait: new WaitQueue() }));
    }
    const kept: Lock[] = [];
    let released = false;
    for (const l of il.locks) {
      if (l.owner !== owner || !overlaps(l, start, end)) {
        kept.push(l);
        continue;
      }
      // The parts of the owner's lock outside the new range stay.
      if (l.start < start) kept.push({ ...l, end: start - 1 });
      if (l.end > end) kept.push({ ...l, start: end + 1 });
      if (type === F_UNLCK || (l.type === F_WRLCK && type === F_RDLCK)) released = true;
    }
    if (type !== F_UNLCK) {
      const lock: Lock = { owner, type, start, end, pid };
      // Adjacent or overlapping locks of the owner with the same type merge with it.
      for (let i = kept.length - 1; i >= 0; i--) {
        const l = kept[i];
        if (l.owner === owner && l.type === type && l.start <= end + 1 && start <= l.end + 1) {
          lock.start = Math.min(lock.start, l.start);
          lock.end = Math.max(lock.end, l.end);
          kept.splice(i, 1);
        }
      }
      kept.push(lock);
    }
    kept.sort((a, b) => a.start - b.start);
    il.locks = kept;
    this.track(inode, owner, il);
    if (released) il.wait.wake();
    return true;
  }

  /** Drops `owner`'s locks on `inode` (a descriptor of it closed), or on every inode. */
  release(owner: LockOwner, inode?: Inode): void {
    const inodes = this.held.get(owner);
    if (!inodes) return;
    for (const i of inode ? (inodes.has(inode) ? [inode] : []) : [...inodes]) {
      const il = this.byInode.get(i);
      if (!il) continue;
      il.locks = il.locks.filter((l) => l.owner !== owner);
      this.track(i, owner, il);
      il.wait.wake();
    }
  }

  /**
   * Waits until the lock can be set. With `detectDeadlock` (process-associated
   * fcntl locks), waiting for an owner that through others waits for this one
   * is EDEADLK, as on Linux. Signals interrupt the wait (EINTR).
   */
  async wait(
    sleeper: Sleeper,
    inode: Inode,
    owner: LockOwner,
    type: number,
    start: number,
    end: number,
    pid: number,
    detectDeadlock: boolean,
  ): Promise<void> {
    for (;;) {
      if (this.set(inode, owner, type, start, end, pid)) return;
      const blocker = this.conflicting(inode, owner, type, start, end)!.owner;
      if (detectDeadlock) {
        let o: LockOwner | undefined = blocker;
        for (let i = 0; o && i < 10; i++, o = this.blockedOn.get(o)) if (o === owner) throw new KError(E.DEADLK);
      }
      this.blockedOn.set(owner, blocker);
      try {
        await sleepOn(sleeper, this.byInode.get(inode)!.wait);
      } finally {
        this.blockedOn.delete(owner);
      }
    }
  }

  /** Keeps `held` in step with what `owner` has on `inode`. */
  private track(inode: Inode, owner: LockOwner, il: InodeLocks): void {
    const has = il.locks.some((l) => l.owner === owner);
    let inodes = this.held.get(owner);
    if (has) {
      if (!inodes) this.held.set(owner, (inodes = new Set()));
      inodes.add(inode);
    } else if (inodes) {
      inodes.delete(inode);
      if (inodes.size === 0) this.held.delete(owner);
    }
    if (il.locks.length === 0) this.byInode.delete(inode);
  }
}

/** fcntl(2)'s record locks. */
export const recordLocks = new LockTable();
/** flock(2)'s locks: whole-file, of an open file description. */
export const fileLocks = new LockTable();

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

/**
 * flock(2) on `file`'s inode. Converting a lock is not atomic, as on Linux:
 * the description's lock goes first, and stays gone if the new one fails.
 */
export function flock(sleeper: Sleeper, inode: Inode, file: object, op: number): number | Promise<number> {
  const type = (op & ~LOCK_NB) === LOCK_SH ? F_RDLCK : (op & ~LOCK_NB) === LOCK_EX ? F_WRLCK : (op & ~LOCK_NB) === LOCK_UN ? F_UNLCK : -1;
  if (type < 0) throw new KError(E.INVAL);
  const mine = fileLocks.own(inode, file, 0);
  if (mine && mine.type === type) return 0;
  if (mine) fileLocks.set(inode, file, F_UNLCK, 0, Infinity, -1);
  if (type === F_UNLCK || fileLocks.set(inode, file, type, 0, Infinity, -1)) return 0;
  if (op & LOCK_NB) throw new KError(E.AGAIN);
  return fileLocks.wait(sleeper, inode, file, type, 0, Infinity, -1, false).then(() => 0);
}

/** An open file description's last descriptor closed: its OFD and flock locks go. */
export function releaseFileLocks(file: object, inode: Inode): void {
  recordLocks.release(file, inode);
  fileLocks.release(file, inode);
}
