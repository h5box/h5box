// Files a thread reads without the kernel.
//
// A thread that opens a regular file of a memory filesystem to read may be
// given a lease on it (K.openat): the answer carries the file's
// attributes and the first of its bytes, and from then on read, pread, lseek,
// fstat and close of that descriptor are answered in the thread's own worker
// (runtime/wali/lease.ts), which asks the kernel only for bytes it has not
// got (K.lease_pread). For as long, the file's offset lives in a word of the
// thread's channel (shared/channel.ts, the lease words).
//
// The kernel takes the file back (Lease.take) before anything the thread
// could not know of:
//   * the descriptor is used through the kernel, by anyone: another thread of
//     the process, the thread itself in a call its worker does not answer, a
//     fork, an open of /proc/<pid>/fd/<n> (FdTable takes the file back before
//     it hands the entry out; its held() and entries() are for those who only
//     look, and leave it);
//   * the inode's contents or what stat() tells of it change, by whatever
//     path: the setters of fs/inode.ts and the two entries to a MemFile's
//     bytes (fs/memfs.ts: `len`, reserve()) end the leases first
//     (Inode.leasesEnd);
//   * someone starts to watch the inode or its directory (inotify: reads and
//     closes are events there), or takes a record lock on it (a close of any
//     descriptor of the inode gives up the process's);
//   * the thread ends, or its image is replaced (execve).
// Taking it back is one swap of the lease word: what was there is the offset,
// the open file description's again from then on, or says that the thread has
// closed the file. A thread that closes a leased file only marks the word:
// the kernel closes the description before it serves the next call of the
// process (reapClosed, in Kernel.dispatch), a call the thread makes for the
// purpose before it waits without the kernel (K.lease_sync). Whoever looks
// the descriptor up meanwhile finds it closed (FdTable.at, entries()).
//
// Only the thread that opened the file reads it this way, and only while the
// descriptor is the one reference to the open file description. What its
// worker knows of the file is in the worker's own heap, where the program
// cannot reach: no memory is shared between processes for this.

import { O_ACCMODE, O_PATH, O_RDONLY } from '../shared/abi.ts';
import { LEASE_CLOSED, LEASE_MAX_POS, LEASE_NONE, LEASE_SLOTS } from '../shared/channel.ts';
import type { File } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import type { Process, Task } from './task.ts';

/** The leases on the files a directory names (Inode.dentry), for a watch on the directory to end (leasesWatched). */
const namedBy = new WeakMap<Inode, Lease[]>();

export class Lease {
  /** The thread that holds it: the lease word is in its channel. */
  readonly task: Task;
  /** The descriptor it was given for, the one reference to `file`. */
  readonly fd: number;
  readonly file: File;
  readonly slot: number;
  private readonly words: Int32Array;
  /** The directory that named the file when the lease was given, if the kernel knows one (any change of that ends the lease). */
  private readonly dir: Inode | null;

  constructor(task: Task, fd: number, file: File, slot: number, words: Int32Array) {
    this.task = task;
    this.fd = fd;
    this.file = file;
    this.slot = slot;
    this.words = words;
    this.dir = file.inode!.dentry?.dir ?? null;
    if (this.dir) {
      const named = namedBy.get(this.dir);
      if (named) named.push(this);
      else namedBy.set(this.dir, [this]);
    }
  }

  /** Whether its thread has closed the file, which the kernel has yet to do. */
  get closed(): boolean {
    return Atomics.load(this.words, this.slot) === LEASE_CLOSED;
  }

  /**
   * The file is the kernel's again: the lease ends, and the open file description has the offset the thread
   * left. True if the thread had closed the file instead: whoever asked closes the descriptor (FdTable).
   */
  take(): boolean {
    const was = Atomics.exchange(this.words, this.slot, LEASE_NONE);
    const { file, task } = this;
    file.lease = null;
    task.leases[this.slot] = undefined;
    remove(task.proc.leases, this);
    const inode = file.inode!;
    if (inode.leases!.length === 1) inode.leases = null;
    else remove(inode.leases!, this);
    if (this.dir) {
      const named = namedBy.get(this.dir)!;
      if (named.length === 1) namedBy.delete(this.dir);
      else remove(named, this);
    }
    if (was === LEASE_CLOSED) return true;
    if (was > 0) file.pos = was - 1;
    return false;
  }

  /** take(), and the descriptor closed if the thread had closed it. */
  revoke(): void {
    if (this.take()) this.task.proc.fds.closed(this.fd, this.file);
  }
}

function remove(list: Lease[], lease: Lease): void {
  const i = list.indexOf(lease);
  if (i >= 0) list.splice(i, 1);
}

/**
 * A lease for `task` on the file it just opened at `fd`, if it may have one: a regular file of a memory
 * filesystem (File.leasable) opened to read by this descriptor alone, which nobody watches (record locks on
 * it are the caller's to check) and whose close the audit record does not wait for, while the thread's
 * channel has a word left.
 */
export function grantLease(task: Task, fd: number, file: File): Lease | null {
  const inode = file.inode;
  if (!file.leasable || inode === null || file.refs !== 1 || file.lease !== null || file.audit !== null) return null;
  if ((file.flags & (O_ACCMODE | O_PATH)) !== O_RDONLY) return null;
  if (inode.size > LEASE_MAX_POS) return null;
  if (inode.watches || (inode.dentry && inode.dentry.dir.watches)) return null;
  if (!task.server || task.exited) return null;
  const held = task.leases;
  let slot = 0;
  while (slot < LEASE_SLOTS && held[slot] !== undefined) slot++;
  if (slot === LEASE_SLOTS) return null;
  const words = task.server.channel.leases;
  const lease = new Lease(task, fd, file, slot, words);
  held[slot] = lease;
  task.proc.leases.push(lease);
  (inode.leases ??= []).push(lease);
  file.lease = lease;
  // The offset is where the open left it: 0.
  Atomics.store(words, slot, file.pos + 1);
  return lease;
}

/** `inode` changes (contents, attributes, names), or gets a record lock: nobody reads it without the kernel any more. */
export function breakLeases(inode: Inode): void {
  const leases = inode.leases;
  if (leases !== null) for (const lease of leases.slice()) lease.revoke();
}

/** `inode` is about to be watched (inotify): reads and closes of it, and of the files a directory names, are events. */
export function leasesWatched(inode: Inode): void {
  breakLeases(inode);
  const named = namedBy.get(inode);
  if (named) for (const lease of named.slice()) lease.revoke();
}

/** Closes the files of `proc` that their threads have closed since the kernel last looked. */
export function reapClosed(proc: Process): void {
  const leases = proc.leases;
  for (let i = leases.length - 1; i >= 0; i--) if (leases[i].closed) leases[i].revoke();
}

/** `task` ends, or its image is replaced: its worker forgets what it read; the files are the kernel's again. */
export function revokeLeases(task: Task): void {
  for (const lease of task.leases) if (lease !== undefined) lease.revoke();
}
