// Descriptors and credentials passed over UNIX-domain sockets (SCM_RIGHTS,
// SCM_CREDENTIALS; unix(7)).
//
// A message that carries descriptors holds references to their open files
// until it is received: recvmsg() installs them in the receiver's table, as
// many as its control buffer has room for (the rest are closed and the
// message is flagged MSG_CTRUNC), and closing the socket it waits on drops
// them. Like Linux, a user may have no more descriptors in flight than its
// RLIMIT_NOFILE (ETOOMANYREFS; root is exempt), and one message carries at
// most SCM_MAX_FD.
//
// A socket can itself be in flight, so references can form a cycle that no
// one can receive any more: a socket that is only referred to by messages
// queued on itself, or on other such sockets. collect() finds these, as
// Linux's unix_gc() does, and drops their queues.

import { E, KError } from '../../shared/errno.ts';
import type { File } from '../fs/file.ts';
import type { FdTable, Task } from '../task.ts';

/** The most descriptors one message carries (Linux: SCM_MAX_FD). */
export const SCM_MAX_FD = 253;

export interface UCred {
  pid: number;
  uid: number;
  gid: number;
}

/** Whom the descriptors the host sends are counted for: no user of the box. */
const HOST = -1;

/** What a receiver with SO_PASSCRED gets for data sent without credentials (Linux: no pid, the overflow ids). */
export const NO_CRED: UCred = { pid: 0, uid: 65534, gid: 65534 };

/** What a message carries besides its bytes. */
export interface Ancillary {
  files: File[];
  /** The sender's credentials (SCM_CREDENTIALS, or SO_PASSCRED on either end). */
  cred: UCred | null;
  /** The user charged for `files` while they are in flight. */
  uid: number;
  /** Set once a socket queued the message; until then the sender drops it on failure. */
  queued: boolean;
}

/** A socket as the collector sees it. */
export interface ScmHolder {
  readonly refs: number;
  /** References to it held by messages in flight. */
  inflight: number;
  /** The messages queued on it that carry anything. */
  queuedAncillary(): Ancillary[];
  /** Drops those messages (their bytes stay). */
  dropAncillary(): void;
}

const holder = (f: File): (File & ScmHolder) | null => ('inflight' in f ? (f as File & ScmHolder) : null);

/** The sender's own credentials. */
export function credOf(task: Task): UCred {
  return { pid: task.proc.pid, uid: task.proc.cred.uid, gid: task.proc.cred.gid };
}

/** The descriptors in flight in one box. */
export class Scm {
  private readonly perUser = new Map<number, number>();
  private collecting = false;

  /**
   * A message from `task` carrying the files behind `fds` (SCM_RIGHTS) and
   * `cred` (SCM_CREDENTIALS, which only root may make up).
   */
  attach(task: Task, fds: number[], cred: UCred | null): Ancillary {
    const proc = task.proc;
    const c = proc.cred;
    if (fds.length > SCM_MAX_FD) throw new KError(E.INVAL);
    if (cred && c.euid !== 0) {
      if (cred.pid !== proc.pid || ![c.uid, c.euid, c.suid].includes(cred.uid) || ![c.gid, c.egid, c.sgid].includes(cred.gid)) {
        throw new KError(E.PERM);
      }
    }
    const files = fds.map((fd) => proc.fds.get(fd));
    const uid = c.uid;
    const count = (this.perUser.get(uid) ?? 0) + files.length;
    if (c.euid !== 0 && count > proc.fds.limit) throw new KError(E.TOOMANYREFS);
    if (files.length > 0) this.perUser.set(uid, count);
    for (const f of files) {
      f.ref();
      const h = holder(f);
      if (h) h.inflight++;
    }
    return { files, cred, uid, queued: false };
  }

  /** A message from the host carrying `files`, counted as the host's (no user's limit). */
  attachFiles(files: File[]): Ancillary {
    if (files.length > 0) this.perUser.set(HOST, (this.perUser.get(HOST) ?? 0) + files.length);
    for (const f of files) {
      f.ref();
      const h = holder(f);
      if (h) h.inflight++;
    }
    return { files, cred: null, uid: HOST, queued: false };
  }

  /** The files of a message the host received, with a reference of the host's each; the message lets go of its own. */
  take(anc: Ancillary): File[] {
    const files = anc.files.slice();
    for (const f of files) f.ref();
    this.drop(anc);
    return files;
  }

  /**
   * Installs the files of a received message in `table`: at most `max`, the
   * rest are closed. With `peek` the message stays queued and these are
   * extra references (as Linux does for MSG_PEEK).
   */
  deliver(anc: Ancillary, table: FdTable, max: number, cloexec: boolean, peek: boolean): { fds: number[]; truncated: boolean } {
    const fds: number[] = [];
    let truncated = anc.files.length > max;
    for (const f of anc.files.slice(0, Math.max(0, max))) {
      try {
        fds.push(table.alloc(f, cloexec));
      } catch {
        truncated = true; // EMFILE: Linux, too, installs what fits
        break;
      }
    }
    if (!peek) this.drop(anc);
    return { fds, truncated };
  }

  /** Releases a message's references (received, or dropped with its socket). */
  drop(anc: Ancillary): void {
    const files = anc.files;
    if (files.length === 0) return;
    anc.files = [];
    const left = (this.perUser.get(anc.uid) ?? 0) - files.length;
    if (left > 0) this.perUser.set(anc.uid, left);
    else this.perUser.delete(anc.uid);
    for (const f of files) {
      const h = holder(f);
      if (h) h.inflight--;
      f.unref();
    }
  }

  /** Drops the queues of sockets that only unreachable messages in flight refer to. */
  collect(sockets: Iterable<File>): void {
    if (this.collecting) return;
    this.collecting = true;
    try {
      const candidates = new Set<File & ScmHolder>();
      for (const f of sockets) {
        const h = holder(f);
        if (h && h.inflight > 0 && h.refs === h.inflight) candidates.add(h);
      }
      if (candidates.size === 0) return;
      const each = (s: ScmHolder, fn: (h: File & ScmHolder) => void): void => {
        for (const a of s.queuedAncillary()) {
          for (const f of a.files) {
            const h = holder(f);
            if (h && candidates.has(h)) fn(h);
          }
        }
      };
      // References from the candidates' own queues; a candidate with more is reachable from outside.
      const inner = new Map<ScmHolder, number>();
      for (const c of candidates) each(c, (h) => inner.set(h, (inner.get(h) ?? 0) + 1));
      const live = [...candidates].filter((c) => c.inflight > (inner.get(c) ?? 0));
      for (const c of live) candidates.delete(c);
      for (let c = live.pop(); c; c = live.pop()) {
        each(c, (h) => {
          candidates.delete(h);
          live.push(h);
        });
      }
      for (const garbage of candidates) garbage.dropAncillary();
    } finally {
      this.collecting = false;
    }
  }
}
