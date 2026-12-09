// System V IPC: message queues, semaphore sets and shared memory segments,
// with Linux's identifiers, permission checks, limits and /proc/sysvipc files.
//
// Shared memory is bookkeeping only. Every process has its own WebAssembly
// memory, so one segment cannot appear in two processes: shmget() and
// shmctl() work, shmat() fails with EOPNOTSUPP after its usual checks.

import * as A from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import type { WallClock } from './clock.ts';
import type { Limits, ResourceGroup } from './limits.ts';
import type { Cred, Process, Task } from './task.ts';
import { WaitQueue, sleepOn } from './wait.ts';

// Linux defaults (include/uapi/linux/msg.h, sem.h, shm.h).
const IPCMNI = 32768;
const SEQ_SHIFT = 15;
const MSGMNI = 32000;
const MSGMAX = 8192;
const MSGMNB = 16384;
const SEMMSL = 32000;
/** System-wide maximum number of SysV semaphores across all sets (classic Linux SEMMNS). */
const SEMMNS = 32000;
const SEMOPM = 500;
const SEMMNI = 1024;
/** Bytes charged per semaphore (four Int32Arrays: val, pid, ncnt, zcnt). */
const SEM_BYTES = 16;
export const SEMVMX = 32767;
const SHMMNI = 4096;
const SHMMIN = 1;
/** SHMMAX and SHMALL: ULONG_MAX - 2^24. */
const SHM_HUGE = 0xfffffffffeffffffn;
const PAGE = 4096;

export interface IpcPermValue {
  key: number;
  uid: number;
  gid: number;
  cuid: number;
  cgid: number;
  mode: number;
  seq: number;
}

abstract class IpcObject {
  readonly id: number;
  readonly index: number;
  readonly perm: IpcPermValue;
  /** Last change, in seconds since the epoch. */
  ctime: number;
  removed = false;
  /** Woken on every change that a blocked operation may be waiting for. */
  readonly wait = new WaitQueue();

  constructor(index: number, seq: number, key: number, mode: number, cred: Cred, now: number) {
    this.index = index;
    this.id = (seq << SEQ_SHIFT) + index;
    this.perm = { key, uid: cred.euid, gid: cred.egid, cuid: cred.euid, cgid: cred.egid, mode: mode & 0o777, seq };
    this.ctime = now;
  }
}

interface Message {
  type: number;
  data: Uint8Array;
}

class MsgQueue extends IpcObject {
  messages: Message[] = [];
  cbytes = 0;
  qbytes = MSGMNB;
  stime = 0;
  rtime = 0;
  lspid = 0;
  lrpid = 0;
}

class SemSet extends IpcObject {
  readonly nsems: number;
  readonly val: Int32Array;
  readonly pid: Int32Array;
  /** Tasks waiting for the value to grow / to reach zero. */
  readonly ncnt: Int32Array;
  readonly zcnt: Int32Array;
  readonly group: ResourceGroup | null;
  readonly bytes: number;
  otime = 0;

  constructor(
    index: number,
    seq: number,
    key: number,
    mode: number,
    cred: Cred,
    now: number,
    nsems: number,
    group: ResourceGroup | null,
    bytes: number,
  ) {
    super(index, seq, key, mode, cred, now);
    this.nsems = nsems;
    this.val = new Int32Array(nsems);
    this.pid = new Int32Array(nsems);
    this.ncnt = new Int32Array(nsems);
    this.zcnt = new Int32Array(nsems);
    this.group = group;
    this.bytes = bytes;
  }
}

class ShmSegment extends IpcObject {
  size: number;
  atime = 0;
  dtime = 0;
  cpid: number;
  lpid = 0;
  readonly nattch = 0;

  constructor(index: number, seq: number, key: number, mode: number, cred: Cred, now: number, size: number, cpid: number) {
    super(index, seq, key, mode, cred, now);
    this.size = size;
    this.cpid = cpid;
  }
}

/** One kind of IPC object: identifiers, keys and the index table. */
class IpcIds<T extends IpcObject> {
  private readonly slots: (T | undefined)[] = [];
  private readonly keys = new Map<number, T>();
  private seq = 0;
  readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get inUse(): number {
    let n = 0;
    for (const o of this.slots) if (o) n++;
    return n;
  }

  *all(): IterableIterator<T> {
    for (const o of this.slots) if (o) yield o;
  }

  /** Highest index in use, or -1. */
  maxIndex(): number {
    for (let i = this.slots.length - 1; i >= 0; i--) if (this.slots[i]) return i;
    return -1;
  }

  byKey(key: number): T | undefined {
    return key === A.IPC_PRIVATE ? undefined : this.keys.get(key);
  }

  byIndex(index: number): T {
    const o = index >= 0 ? this.slots[index] : undefined;
    if (!o) throw new KError(E.INVAL);
    return o;
  }

  /** The object an identifier names (EINVAL if it is gone or never existed). */
  get(id: number): T {
    if (id < 0) throw new KError(E.INVAL);
    const o = this.slots[id % IPCMNI];
    if (!o || o.id !== id) throw new KError(E.INVAL);
    return o;
  }

  add(make: (index: number, seq: number) => T): T {
    let index = 0;
    while (this.slots[index]) index++;
    if (index >= this.limit) throw new KError(E.NOSPC);
    const o = make(index, this.seq);
    this.seq = (this.seq + 1) % (1 << 16);
    this.slots[index] = o;
    if (o.perm.key !== A.IPC_PRIVATE) this.keys.set(o.perm.key, o);
    return o;
  }

  remove(o: T): void {
    this.slots[o.index] = undefined;
    if (this.keys.get(o.perm.key) === o) this.keys.delete(o.perm.key);
    while (this.slots.length > 0 && !this.slots[this.slots.length - 1]) this.slots.pop();
    o.removed = true;
    o.wait.wake();
  }
}

/** ipcperms(): whether `cred` may access with the rwx bits in `flag` (in 0777 form). */
function mayUse(cred: Cred, perm: IpcPermValue, flag: number): boolean {
  if (cred.euid === 0) return true;
  const requested = ((flag >> 6) | (flag >> 3) | flag) & 7;
  let granted = perm.mode;
  if (cred.euid === perm.cuid || cred.euid === perm.uid) granted >>= 6;
  else if (cred.groups.includes(perm.cgid) || cred.groups.includes(perm.gid) || cred.egid === perm.gid || cred.egid === perm.cgid) granted >>= 3;
  return (requested & ~granted & 7) === 0;
}

function checkAccess(cred: Cred, o: IpcObject, flag: number): void {
  if (!mayUse(cred, o.perm, flag)) throw new KError(E.ACCES);
}

/** IPC_SET and IPC_RMID: the owner, the creator or root. */
function checkOwner(cred: Cred, o: IpcObject): void {
  if (cred.euid !== 0 && cred.euid !== o.perm.uid && cred.euid !== o.perm.cuid) throw new KError(E.PERM);
}

const READ = 0o444;
const WRITE = 0o222;

/** What IPC_SET may change: owner and the permission bits. */
export interface IpcSetValue {
  uid: number;
  gid: number;
  mode: number;
  /** msgctl only. */
  qbytes?: number;
}

/** A semop operation: semaphore number, value and flags (IPC_NOWAIT, SEM_UNDO). */
export interface SemOp {
  num: number;
  op: number;
  flg: number;
}

export class IpcNamespace {
  private readonly msg = new IpcIds<MsgQueue>(MSGMNI);
  private readonly sem = new IpcIds<SemSet>(SEMMNI);
  private readonly shm = new IpcIds<ShmSegment>(SHMMNI);
  /** SEM_UNDO adjustments per process: "semid:semnum" -> value added back at exit. */
  private readonly undo = new Map<Process, Map<string, number>>();
  private readonly clock: WallClock;
  private readonly limits: Limits | null;
  private semTotal = 0;

  constructor(clock: WallClock, limits: Limits | null = null) {
    this.clock = clock;
    this.limits = limits;
  }

  private now(): number {
    return Math.floor(this.clock.now() / 1000);
  }

  /** The lookup-or-create logic shared by msgget, semget and shmget. */
  private get<T extends IpcObject>(
    ids: IpcIds<T>,
    cred: Cred,
    key: number,
    flags: number,
    check: (o: T) => void,
    make: (index: number, seq: number) => T,
  ): number {
    const existing = ids.byKey(key);
    if (existing) {
      if (flags & A.IPC_CREAT && flags & A.IPC_EXCL) throw new KError(E.EXIST);
      checkAccess(cred, existing, flags & 0o777);
      check(existing);
      return existing.id;
    }
    if (key !== A.IPC_PRIVATE && !(flags & A.IPC_CREAT)) throw new KError(E.NOENT);
    return ids.add(make).id;
  }

  private permValue(o: IpcObject): KValue {
    return { ...o.perm } as unknown as KValue;
  }

  private setPerm(cred: Cred, o: IpcObject, v: IpcSetValue): void {
    checkOwner(cred, o);
    o.perm.uid = v.uid >>> 0;
    o.perm.gid = v.gid >>> 0;
    o.perm.mode = (o.perm.mode & ~0o777) | (v.mode & 0o777);
    o.ctime = this.now();
  }

  // --- message queues ---------------------------------------------------------------

  msgget(task: Task, key: number, flags: number): number {
    const cred = task.proc.cred;
    return this.get(this.msg, cred, key, flags, () => {}, (index, seq) => new MsgQueue(index, seq, key, flags, cred, this.now()));
  }

  async msgsnd(task: Task, id: number, type: number, data: Uint8Array, flags: number): Promise<number> {
    if (type < 1 || data.byteLength > MSGMAX) throw new KError(E.INVAL);
    const q = this.msg.get(id);
    checkAccess(task.proc.cred, q, WRITE);
    if (data.byteLength > q.qbytes) throw new KError(E.INVAL);
    let copy: Uint8Array | null = null;
    while (q.cbytes + data.byteLength > q.qbytes || q.messages.length + 1 > q.qbytes) {
      if (flags & A.IPC_NOWAIT) throw new KError(E.AGAIN);
      // The caller's buffer is only valid until we sleep: keep a copy.
      if (!copy) copy = data.slice();
      await sleepOn(task, q.wait);
      if (q.removed) throw new KError(E.IDRM);
    }
    q.messages.push({ type, data: copy ?? data.slice() });
    q.cbytes += data.byteLength;
    q.lspid = task.proc.pid;
    q.stime = this.now();
    q.wait.wake();
    return 0;
  }

  /** Returns { type, data }. */
  async msgrcv(task: Task, id: number, max: number, type: number, flags: number): Promise<KValue> {
    if (max < 0) throw new KError(E.INVAL);
    const q = this.msg.get(id);
    checkAccess(task.proc.cred, q, READ);
    if (flags & A.MSG_COPY) {
      // A copy of the message at position `type`, without removing it.
      if (!(flags & A.IPC_NOWAIT) || flags & A.MSG_EXCEPT) throw new KError(E.INVAL);
      const m = q.messages[type];
      if (!m) throw new KError(E.NOMSG);
      if (m.data.byteLength > max && !(flags & A.MSG_NOERROR)) throw new KError(E.TOOBIG);
      return { type: m.type, data: m.data.subarray(0, max) };
    }
    for (;;) {
      const i = this.findMessage(q.messages, type, flags);
      if (i >= 0) {
        const m = q.messages[i];
        if (m.data.byteLength > max && !(flags & A.MSG_NOERROR)) throw new KError(E.TOOBIG);
        q.messages.splice(i, 1);
        q.cbytes -= m.data.byteLength;
        q.lrpid = task.proc.pid;
        q.rtime = this.now();
        q.wait.wake();
        return { type: m.type, data: m.data.subarray(0, max) };
      }
      if (flags & A.IPC_NOWAIT) throw new KError(E.NOMSG);
      await sleepOn(task, q.wait);
      if (q.removed) throw new KError(E.IDRM);
    }
  }

  private findMessage(messages: Message[], type: number, flags: number): number {
    if (type === 0) return messages.length > 0 ? 0 : -1;
    if (type > 0) {
      const except = (flags & A.MSG_EXCEPT) !== 0;
      return messages.findIndex((m) => (m.type === type) !== except);
    }
    // The first message with the lowest type <= |type|.
    let best = -1;
    for (let i = 0; i < messages.length; i++) {
      const t = messages[i].type;
      if (t <= -type && (best < 0 || t < messages[best].type)) best = i;
    }
    return best;
  }

  /** IPC_STAT, MSG_STAT(_ANY): { ret, ds }; IPC_INFO, MSG_INFO: { ret, info }; IPC_SET, IPC_RMID: 0. */
  msgctl(task: Task, id: number, cmd: number, set: IpcSetValue | null): KValue {
    const cred = task.proc.cred;
    switch (cmd) {
      case A.IPC_INFO:
      case A.MSG_INFO: {
        const info =
          cmd === A.MSG_INFO
            ? [this.msg.inUse, this.countMessages(), MSGMAX, MSGMNB, MSGMNI, 16, this.countMessageBytes(), 0xffff]
            : [(MSGMNI * MSGMNB) / 1024, MSGMNB, MSGMAX, MSGMNB, MSGMNI, 16, MSGMNB, 0xffff];
        return { ret: Math.max(0, this.msg.maxIndex()), info };
      }
      case A.IPC_STAT:
      case A.MSG_STAT:
      case A.MSG_STAT_ANY: {
        const q = cmd === A.IPC_STAT ? this.msg.get(id) : this.msg.byIndex(id);
        if (cmd !== A.MSG_STAT_ANY) checkAccess(cred, q, READ);
        const ds = {
          perm: this.permValue(q), stime: q.stime, rtime: q.rtime, ctime: q.ctime, cbytes: q.cbytes,
          qnum: q.messages.length, qbytes: q.qbytes, lspid: q.lspid, lrpid: q.lrpid,
        };
        return { ret: cmd === A.IPC_STAT ? 0 : q.id, ds } as unknown as KValue;
      }
      case A.IPC_SET: {
        const q = this.msg.get(id);
        if (!set) throw new KError(E.FAULT);
        checkOwner(cred, q);
        const qbytes = set.qbytes ?? q.qbytes;
        if (qbytes > MSGMNB && cred.euid !== 0) throw new KError(E.PERM);
        this.setPerm(cred, q, set);
        q.qbytes = qbytes;
        q.wait.wake();
        return 0;
      }
      case A.IPC_RMID: {
        const q = this.msg.get(id);
        checkOwner(cred, q);
        this.msg.remove(q);
        return 0;
      }
      default:
        throw new KError(E.INVAL);
    }
  }

  private countMessages(): number {
    let n = 0;
    for (const q of this.msg.all()) n += q.messages.length;
    return n;
  }

  private countMessageBytes(): number {
    let n = 0;
    for (const q of this.msg.all()) n += q.cbytes;
    return n;
  }

  // --- semaphores ------------------------------------------------------------------

  semget(task: Task, key: number, nsems: number, flags: number): number {
    if (nsems < 0 || nsems > SEMMSL) throw new KError(E.INVAL);
    const cred = task.proc.cred;
    return this.get(
      this.sem,
      cred,
      key,
      flags,
      (s) => {
        if (nsems > s.nsems) throw new KError(E.INVAL);
      },
      (index, seq) => {
        if (nsems === 0) throw new KError(E.INVAL);
        if (this.semTotal + nsems > SEMMNS) throw new KError(E.NOSPC);
        const bytes = nsems * SEM_BYTES;
        const group = task.proc.group;
        this.limits?.charge(bytes, task.proc, group, true);
        const set = new SemSet(index, seq, key, flags, cred, this.now(), nsems, group, bytes);
        this.semTotal += nsems;
        return set;
      },
    );
  }

  /** semop / semtimedop. A negative timeout waits forever; EAGAIN when it expires. */
  async semop(task: Task, id: number, ops: SemOp[], timeoutMs: number): Promise<number> {
    if (ops.length === 0 || ops.length > SEMOPM) throw new KError(ops.length === 0 ? E.INVAL : E.TOOBIG);
    const set = this.sem.get(id);
    let alter = false;
    for (const op of ops) {
      if (op.num < 0 || op.num >= set.nsems) throw new KError(E.FBIG);
      if (op.op !== 0) alter = true;
    }
    checkAccess(task.proc.cred, set, alter ? WRITE : READ);
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const blocked = this.trySemop(task.proc, set, ops);
      if (blocked === null) return 0;
      if (blocked.flg & A.IPC_NOWAIT) throw new KError(E.AGAIN);
      const left = deadline - performance.now();
      if (left <= 0) throw new KError(E.AGAIN);
      const num = blocked.num;
      const zero = blocked.op === 0;
      if (zero) set.zcnt[num]++;
      else set.ncnt[num]++;
      let timedOut: boolean;
      try {
        timedOut = await sleepOn(task, set.wait, Number.isFinite(left) ? left : undefined);
      } finally {
        if (zero) set.zcnt[num]--;
        else set.ncnt[num]--;
      }
      if (set.removed) throw new KError(E.IDRM);
      if (timedOut && this.wouldBlock(set, ops)) throw new KError(E.AGAIN);
    }
  }

  private wouldBlock(set: SemSet, ops: SemOp[]): boolean {
    const vals = new Map<number, number>();
    for (const op of ops) {
      const v = vals.get(op.num) ?? set.val[op.num];
      if (op.op === 0 ? v !== 0 : v + op.op < 0) return true;
      vals.set(op.num, v + op.op);
    }
    return false;
  }

  /** Applies all operations or none. Returns null when done, else the operation that must wait. */
  private trySemop(proc: Process, set: SemSet, ops: SemOp[]): SemOp | null {
    const vals = new Map<number, number>();
    for (const op of ops) {
      const v = vals.get(op.num) ?? set.val[op.num];
      if (op.op === 0) {
        if (v !== 0) return op;
        continue;
      }
      const next = v + op.op;
      if (next < 0) return op;
      if (next > SEMVMX) throw new KError(E.RANGE);
      vals.set(op.num, next);
    }
    const pid = proc.pid;
    for (const op of ops) {
      if (op.op !== 0) set.val[op.num] = vals.get(op.num)!;
      set.pid[op.num] = pid;
      if (op.flg & A.SEM_UNDO && op.op !== 0) {
        let adj = this.undo.get(proc);
        if (!adj) this.undo.set(proc, (adj = new Map()));
        const k = `${set.id}:${op.num}`;
        adj.set(k, (adj.get(k) ?? 0) - op.op);
      }
    }
    set.otime = this.now();
    set.wait.wake();
    return null;
  }

  /** semctl. `arg` is the value for SETVAL, the values for SETALL, the new owner for IPC_SET. */
  semctl(task: Task, id: number, num: number, cmd: number, arg: KValue): KValue {
    const cred = task.proc.cred;
    switch (cmd) {
      case A.IPC_INFO:
      case A.SEM_INFO: {
        const info =
          cmd === A.SEM_INFO
            ? [SEMMNS, SEMMNI, SEMMNS, SEMMNS, SEMMSL, SEMOPM, SEMOPM, this.sem.inUse, SEMVMX, this.semTotal]
            : [SEMMNS, SEMMNI, SEMMNS, SEMMNS, SEMMSL, SEMOPM, SEMOPM, 20, SEMVMX, SEMVMX];
        return { ret: Math.max(0, this.sem.maxIndex()), info };
      }
      case A.IPC_STAT:
      case A.SEM_STAT:
      case A.SEM_STAT_ANY: {
        const s = cmd === A.IPC_STAT ? this.sem.get(id) : this.sem.byIndex(id);
        if (cmd !== A.SEM_STAT_ANY) checkAccess(cred, s, READ);
        const ds = { perm: this.permValue(s), otime: s.otime, ctime: s.ctime, nsems: s.nsems };
        return { ret: cmd === A.IPC_STAT ? 0 : s.id, ds } as unknown as KValue;
      }
      case A.IPC_SET: {
        const s = this.sem.get(id);
        if (!arg) throw new KError(E.FAULT);
        this.setPerm(cred, s, arg as unknown as IpcSetValue);
        return 0;
      }
      case A.IPC_RMID: {
        const s = this.sem.get(id);
        checkOwner(cred, s);
        this.sem.remove(s);
        this.semTotal -= s.nsems;
        this.limits?.charge(-s.bytes, null, s.group, false);
        this.dropUndo(s.id, null);
        return 0;
      }
      default:
        break;
    }
    const s = this.sem.get(id);
    const idx = (): number => {
      if (num < 0 || num >= s.nsems) throw new KError(E.INVAL);
      return num;
    };
    switch (cmd) {
      case A.GETVAL:
        checkAccess(cred, s, READ);
        return s.val[idx()];
      case A.GETPID:
        checkAccess(cred, s, READ);
        return s.pid[idx()];
      case A.GETNCNT:
        checkAccess(cred, s, READ);
        return s.ncnt[idx()];
      case A.GETZCNT:
        checkAccess(cred, s, READ);
        return s.zcnt[idx()];
      case A.GETALL:
        checkAccess(cred, s, READ);
        return Array.from(s.val);
      case A.SETVAL: {
        const i = idx();
        checkAccess(cred, s, WRITE);
        const v = Number(arg);
        if (v < 0 || v > SEMVMX) throw new KError(E.RANGE);
        s.val[i] = v;
        s.pid[i] = task.proc.pid;
        this.dropUndo(s.id, num);
        s.ctime = this.now();
        s.wait.wake();
        return 0;
      }
      case A.SETALL: {
        checkAccess(cred, s, WRITE);
        const vals = arg as number[];
        if (vals.some((v) => v < 0 || v > SEMVMX)) throw new KError(E.RANGE);
        for (let i = 0; i < s.nsems; i++) {
          s.val[i] = vals[i] ?? 0;
          s.pid[i] = task.proc.pid;
        }
        this.dropUndo(s.id, null);
        s.ctime = this.now();
        s.wait.wake();
        return 0;
      }
      default:
        throw new KError(E.INVAL);
    }
  }

  /** Forgets SEM_UNDO adjustments for one semaphore (or a whole set) in every process. */
  private dropUndo(semid: number, num: number | null): void {
    const prefix = `${semid}:`;
    for (const adj of this.undo.values()) {
      for (const k of [...adj.keys()]) if (num === null ? k.startsWith(prefix) : k === prefix + num) adj.delete(k);
    }
  }

  /** Process exit: applies its SEM_UNDO adjustments. */
  exit(proc: Process): void {
    const adj = this.undo.get(proc);
    if (!adj) return;
    this.undo.delete(proc);
    for (const [k, v] of adj) {
      const [id, num] = k.split(':').map(Number);
      let set: SemSet;
      try {
        set = this.sem.get(id);
      } catch {
        continue;
      }
      set.val[num] = Math.max(0, Math.min(SEMVMX, set.val[num] + v));
      set.pid[num] = proc.pid;
      set.wait.wake();
    }
  }

  // --- shared memory ------------------------------------------------------------------

  shmget(task: Task, key: number, size: number, flags: number): number {
    const cred = task.proc.cred;
    return this.get(
      this.shm,
      cred,
      key,
      flags,
      (s) => {
        if (size > s.size) throw new KError(E.INVAL);
      },
      (index, seq) => {
        if (size < SHMMIN) throw new KError(E.INVAL);
        return new ShmSegment(index, seq, key, flags, cred, this.now(), size, task.proc.pid);
      },
    );
  }

  /** Every process has its own linear memory: a segment cannot be shared, so attaching fails. */
  shmat(task: Task, id: number, flags: number): never {
    const s = this.shm.get(id);
    checkAccess(task.proc.cred, s, flags & 0o10000 /* SHM_RDONLY */ ? READ : READ | WRITE);
    throw new KError(E.OPNOTSUPP);
  }

  shmctl(task: Task, id: number, cmd: number, set: IpcSetValue | null): KValue {
    const cred = task.proc.cred;
    switch (cmd) {
      case A.IPC_INFO:
        return { ret: Math.max(0, this.shm.maxIndex()), info: [SHM_HUGE, 1n, BigInt(SHMMNI), BigInt(SHMMNI), SHM_HUGE] };
      case A.SHM_INFO: {
        let pages = 0;
        for (const s of this.shm.all()) pages += Math.ceil(s.size / PAGE);
        return { ret: Math.max(0, this.shm.maxIndex()), info: [this.shm.inUse, pages, 0, 0, 0, 0] };
      }
      case A.IPC_STAT:
      case A.SHM_STAT:
      case A.SHM_STAT_ANY: {
        const s = cmd === A.IPC_STAT ? this.shm.get(id) : this.shm.byIndex(id);
        if (cmd !== A.SHM_STAT_ANY) checkAccess(cred, s, READ);
        const ds = {
          perm: this.permValue(s), segsz: s.size, atime: s.atime, dtime: s.dtime, ctime: s.ctime,
          cpid: s.cpid, lpid: s.lpid, nattch: s.nattch,
        };
        return { ret: cmd === A.IPC_STAT ? 0 : s.id, ds } as unknown as KValue;
      }
      case A.IPC_SET: {
        const s = this.shm.get(id);
        if (!set) throw new KError(E.FAULT);
        this.setPerm(cred, s, set);
        return 0;
      }
      case A.IPC_RMID: {
        // Nothing is ever attached, so the segment goes at once.
        const s = this.shm.get(id);
        checkOwner(cred, s);
        this.shm.remove(s);
        return 0;
      }
      case A.SHM_LOCK:
      case A.SHM_UNLOCK: {
        const s = this.shm.get(id);
        checkOwner(cred, s);
        return 0;
      }
      default:
        throw new KError(E.INVAL);
    }
  }

  // --- /proc/sysvipc --------------------------------------------------------------------

  procText(kind: 'msg' | 'sem' | 'shm'): string {
    const pad = (v: number | string, w: number): string => String(v).padStart(w);
    const perm = (o: IpcObject): string =>
      `${pad(o.perm.key | 0, 10)} ${pad(o.id, 10)}  ${pad((o.perm.mode & 0o777).toString(8), 4)}`;
    const owners = (o: IpcObject): string =>
      `${pad(o.perm.uid, 5)} ${pad(o.perm.gid, 5)} ${pad(o.perm.cuid, 5)} ${pad(o.perm.cgid, 5)}`;
    let out: string;
    if (kind === 'msg') {
      out = '       key      msqid perms      cbytes       qnum lspid lrpid   uid   gid  cuid  cgid      stime      rtime      ctime\n';
      for (const q of this.msg.all()) {
        out += `${perm(q)}  ${pad(q.cbytes, 10)} ${pad(q.messages.length, 10)} ${pad(q.lspid, 5)} ${pad(q.lrpid, 5)} ${owners(q)} ${pad(q.stime, 10)} ${pad(q.rtime, 10)} ${pad(q.ctime, 10)}\n`;
      }
    } else if (kind === 'sem') {
      out = '       key      semid perms      nsems   uid   gid  cuid  cgid      otime      ctime\n';
      for (const s of this.sem.all()) {
        out += `${perm(s)} ${pad(s.nsems, 10)} ${owners(s)} ${pad(s.otime, 10)} ${pad(s.ctime, 10)}\n`;
      }
    } else {
      out = '       key      shmid perms                  size  cpid  lpid nattch   uid   gid  cuid  cgid      atime      dtime      ctime                   rss                  swap\n';
      for (const s of this.shm.all()) {
        out += `${perm(s)} ${pad(s.size, 21)} ${pad(s.cpid, 5)} ${pad(s.lpid, 5)}  ${pad(s.nattch, 5)} ${owners(s)} ${pad(s.atime, 10)} ${pad(s.dtime, 10)} ${pad(s.ctime, 10)} ${pad(0, 21)} ${pad(0, 21)}\n`;
      }
    }
    return out;
  }
}
