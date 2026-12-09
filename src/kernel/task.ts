// Processes (thread groups) and tasks (threads).

import { NSIG, SIG_DFL } from '../shared/abi.ts';
import { hostNow, type SyscallServer } from '../shared/channel.ts';
import { E, KError } from '../shared/errno.ts';
import type { File, Path } from './fs/file.ts';
import type { Mm } from './mm.ts';
import type { WorkerLike } from './platform.ts';
import type { Tty } from './tty.ts';
import { WaitQueue, type Sleeper, type Waiter } from './wait.ts';
import type { ExecImage } from './loader.ts';
import type { ResourceGroup } from './limits.ts';
import { recordLocks } from './fs/locks.ts';
import type { Lease } from './lease.ts';
import type { SigInfo } from './siginfo.ts';

export interface Cred {
  uid: number;
  euid: number;
  suid: number;
  gid: number;
  egid: number;
  sgid: number;
  groups: number[];
  /** Holds no grant, whatever process acts with it: a box page's (pageCred()). SuperBlock.ungranted. */
  readonly grantless?: true;
}

export function rootCred(): Cred {
  return { uid: 0, euid: 0, suid: 0, gid: 0, egid: 0, sgid: 0, groups: [0] };
}

/**
 * Root's, for changes a box page asks the kernel for (the box's own pages may be its programs' doing: kernel/frame-gate.ts):
 * a mount whose changes need a grant refuses them, as it refuses a process without one (EROFS).
 */
export function pageCred(): Cred {
  return { ...rootCred(), grantless: true };
}

/** Per-process filesystem context (root, cwd, umask). */
export interface FsContext {
  root: Path;
  cwd: Path;
  umask: number;
}

export interface FdEntry {
  file: File;
  cloexec: boolean;
}

/**
 * A process's descriptors. It owns the process's record locks (fs/locks.ts),
 * as Linux's files_struct does: closing any descriptor of an inode drops them.
 *
 * A descriptor may be of a file its thread reads without the kernel (lease.ts). Whoever is handed that file here
 * to use gets it as the kernel's own again, its offset with it (at()); held() and entries() are for those who
 * need neither. A descriptor the thread has closed is closed before the process's next call is served
 * (lease.ts reapClosed): what is found here in between is closed there and then (at()), or not shown (entries()).
 */
export class FdTable {
  private slots: (FdEntry | undefined)[] = [];
  /** RLIMIT_NOFILE's soft limit (limits.ts). */
  limit = 1024;

  /** Lets go of a descriptor's reference to its file. */
  private drop(file: File): void {
    if (file.lease !== null) file.lease.take();
    if (file.inode) recordLocks.release(this, file.inode);
    file.unref();
  }

  /** The entry at `fd` for the kernel to use: a leased file is taken back, one its thread closed is closed (and not there). */
  private at(fd: number): FdEntry | undefined {
    const e = this.slots[fd];
    if (e === undefined || e.file.lease === null || !e.file.lease.take()) return e;
    this.slots[fd] = undefined;
    this.drop(e.file);
    return undefined;
  }

  /** `file`, at `fd`, was closed by the thread that read it without the kernel (Lease.revoke): the descriptor goes. */
  closed(fd: number, file: File): void {
    const e = this.slots[fd];
    if (e === undefined || e.file !== file) return;
    this.slots[fd] = undefined;
    this.drop(file);
  }

  get(fd: number): File {
    const e = this.at(fd);
    if (!e) throw new KError(E.BADF);
    return e.file;
  }

  entry(fd: number): FdEntry {
    const e = this.at(fd);
    if (!e) throw new KError(E.BADF);
    return e;
  }

  /**
   * entry() for a call that neither reads nor moves the file's offset, nor gives the descriptor's file to another
   * descriptor: a thread that reads the file without the kernel (lease.ts) goes on doing so. (What such a call
   * keeps of the file past its return, a mapping its reference, reads the file's bytes, not its offset.)
   */
  held(fd: number): FdEntry {
    const e = this.slots[fd];
    if (!e) throw new KError(E.BADF);
    return e;
  }

  has(fd: number): boolean {
    return this.at(fd) !== undefined;
  }

  /** Installs `file` at the lowest free descriptor >= minFd. */
  alloc(file: File, cloexec = false, minFd = 0): number {
    let fd = minFd;
    while (this.slots[fd] !== undefined) fd++;
    if (fd >= this.limit) throw new KError(E.MFILE);
    this.slots[fd] = { file: file.ref(), cloexec };
    return fd;
  }

  /** Installs `file` at exactly `fd`, closing whatever was there. */
  install(fd: number, file: File, cloexec = false): void {
    if (fd < 0 || fd >= this.limit) throw new KError(E.BADF);
    const old = this.slots[fd];
    this.slots[fd] = { file: file.ref(), cloexec };
    if (old) this.drop(old.file);
  }

  close(fd: number): void {
    const e = this.at(fd);
    if (!e) throw new KError(E.BADF);
    this.slots[fd] = undefined;
    this.drop(e.file);
  }

  /** Closes or sets FD_CLOEXEC on every open descriptor in [first, last] (close_range(2)). */
  closeRange(first: number, last: number, cloexec: boolean): void {
    const end = Math.min(last, this.slots.length - 1);
    for (let fd = first; fd <= end; fd++) {
      const e = this.slots[fd];
      if (!e) continue;
      if (cloexec) {
        if (e.file.lease !== null && e.file.lease.closed) {
          this.slots[fd] = undefined;
          this.drop(e.file);
        } else {
          e.cloexec = true;
        }
        continue;
      }
      if (!this.at(fd)) continue;
      this.slots[fd] = undefined;
      this.drop(e.file);
    }
  }

  closeAll(): void {
    const slots = this.slots;
    this.slots = [];
    for (const e of slots) if (e) this.drop(e.file);
  }

  closeOnExec(): void {
    for (let fd = 0; fd < this.slots.length; fd++) {
      const e = this.slots[fd];
      if (e && e.cloexec) {
        this.slots[fd] = undefined;
        this.drop(e.file);
      }
    }
  }

  clone(): FdTable {
    const t = new FdTable();
    t.limit = this.limit;
    for (let fd = 0; fd < this.slots.length; fd++) {
      const e = this.at(fd);
      if (e) t.slots[fd] = { file: e.file.ref(), cloexec: e.cloexec };
    }
    return t;
  }

  /**
   * The descriptors, to look at: a file a thread reads without the kernel stays the thread's (whoever goes on
   * to use one takes it with get()), and a descriptor its thread has closed is not shown.
   */
  *entries(): IterableIterator<[number, FdEntry]> {
    for (let fd = 0; fd < this.slots.length; fd++) {
      const e = this.slots[fd];
      if (e !== undefined && !(e.file.lease !== null && e.file.lease.closed)) yield [fd, e];
    }
  }
}

export interface SigAction {
  /** SIG_DFL, SIG_IGN (see abi.ts) or a function-table index in the process. */
  handler: number;
  flags: number;
  mask: bigint;
  restorer: number;
}

export function defaultSigActions(): SigAction[] {
  const a: SigAction[] = [];
  for (let i = 0; i < NSIG; i++) a.push({ handler: SIG_DFL, flags: 0, mask: 0n, restorer: 0 });
  return a;
}

export interface Rlimit {
  cur: bigint;
  max: bigint;
}

export interface IntervalTimer {
  timer: ReturnType<typeof setTimeout> | null;
  /** Absolute time (ms, performance clock) of the next expiry, or 0. */
  deadline: number;
  intervalMs: number;
}

export interface CpuTimer {
  /** Process CPU time (ms) at next expiry, or 0 when disarmed. */
  deadline: number;
  intervalMs: number;
}

export class Process {
  readonly pid: number;
  parent: Process | null = null;
  readonly children = new Set<Process>();
  readonly threads = new Map<number, Task>();
  pgid: number;
  sid: number;
  ctty: Tty | null = null;

  fds = new FdTable();
  fs: FsContext;
  cred: Cred;
  sigactions: SigAction[] = defaultSigActions();
  /** Signals pending for the process as a whole (bit n-1 = signal n). */
  sigpending = 0n;
  /** Queued siginfo metadata for pending process-directed signals (siginfo.ts). */
  sigqueue: Map<number, SigInfo[]> | null = null;

  mm: Mm | null = null;
  memory: WebAssembly.Memory | null = null;
  image: ExecImage | null = null;
  /** A WASI image's: what its threads share (StartMessage.wasiShared). */
  wasiShared: SharedArrayBuffer | null = null;
  exe = '';
  argv: string[] = [];
  env: string[] = [];
  comm = '';

  state: 'running' | 'zombie' | 'dead' = 'running';
  /** wait(2)-style status, valid once the process is a zombie. */
  exitStatus = 0;
  stopped = false;
  /** Pending "child stopped/continued" report for the parent's wait(). */
  stopReport: number | null = null;
  continuedReport = false;
  stopWait = new WaitQueue();

  /** Woken whenever one of this process's children changes state. */
  readonly childWait = new WaitQueue();
  /** Woken when this process exits (used by the host API). */
  readonly exitWait = new WaitQueue();
  /** Woken when a signal is queued for the process or one of its threads (signalfd, sigtimedwait). */
  readonly sigWait = new WaitQueue();
  /** Nice value, -20 (most favoured) to 19; inherited on fork. */
  nice = 0;

  /** The files its threads read without the kernel (lease.ts). */
  readonly leases: Lease[] = [];

  rlimits = new Map<number, Rlimit>();
  readonly startTime = hostNow();
  itimerReal: IntervalTimer = { timer: null, deadline: 0, intervalMs: 0 };
  itimerVirtual: CpuTimer = { deadline: 0, intervalMs: 0 };
  itimerProf: CpuTimer = { deadline: 0, intervalMs: 0 };
  /** Set while a vfork()ed child borrows the parent (parent is suspended). */
  vforkDone: WaitQueue | null = null;
  // --- limits (begin) ---
  /** The group the host started this process, or an ancestor, in (limits.ts). */
  group: ResourceGroup | null = null;
  /** Where the processes it starts go instead, while the host says so (a command a shell runs; limits.ts). */
  childGroup: ResourceGroup | null = null;
  /** CPU time of its exited threads, and of its waited-for children (with theirs), ms (acct.ts). */
  utime = 0;
  stime = 0;
  cutime = 0;
  cstime = 0;
  /** The last process CPU time read (it never goes back). */
  cpuRead = 0;
  /** Memory it holds besides the linear memory the kernel gave it (K.memory_held), bytes. */
  extraBytes = 0;
  /** The content of the libraries it has loaded, which the kernel holds for it (kernel/dl.ts), bytes. */
  libraryBytes = 0;
  /** Most memory its earlier images held (execve), and the most any waited-for child held, bytes. */
  peakBytes = 0;
  childPeakBytes = 0;
  // --- limits (end) ---

  constructor(pid: number, fs: FsContext, cred: Cred) {
    this.pid = pid;
    this.pgid = pid;
    this.sid = pid;
    this.fs = fs;
    this.cred = cred;
  }

  get mainTask(): Task | undefined {
    return this.threads.get(this.pid) ?? this.threads.values().next().value;
  }
}

export class Task implements Sleeper {
  readonly tid: number;
  readonly proc: Process;
  server: SyscallServer | null = null;
  worker: WorkerLike | null = null;
  /** Blocked signals (bit n-1 = signal n). */
  sigmask = 0n;
  /** Signals pending for this thread specifically. */
  sigpending = 0n;
  /** Queued siginfo metadata for pending thread-directed signals (siginfo.ts). */
  sigqueue: Map<number, SigInfo[]> | null = null;
  /** Mask to restore once the next signal handler finishes (sigsuspend, ppoll). */
  savedSigmask: bigint | null = null;
  waiter: Waiter | null = null;
  inSyscall = false;
  /** The kernel call being served while inSyscall (for diagnostics: service.ts ps). */
  call = -1;
  exited = false;
  /** The files it reads without the kernel, by the lease word of its channel that holds each one's offset (lease.ts). */
  readonly leases: (Lease | undefined)[] = [];
  clearChildTid = 0;
  altstack = { sp: 0, flags: 2 /* SS_DISABLE */, size: 0 };
  /** Installed by the kernel; reports whether a deliverable signal is pending. */
  interruptCheck: (task: Task) => boolean = () => false;
  // --- signal poll (begin) ---
  /** Address of this thread's signal poll word in the process's memory, 0 if none (sigpoll.ts). */
  pollWord = 0;
  /** Kernel calls the thread has made: one more means it has been out of WebAssembly (sigpoll.ts growthSeen). */
  calls = 0;
  // --- signal poll (end) ---
  // --- limits (begin) ---
  /** CPU time sampled while the thread ran its own code, and while its calls waited for the kernel, ms (acct.ts). */
  utime = 0;
  stime = 0;
  /** The last thread CPU time read. */
  cpuRead = 0;
  /** Its worker runs the image (CPU time is charged from then on, not while the worker starts). */
  started = false;
  // --- limits (end) ---

  constructor(tid: number, proc: Process) {
    this.tid = tid;
    this.proc = proc;
  }

  hasInterruptingSignal(): boolean {
    return this.interruptCheck(this);
  }

  get isMain(): boolean {
    return this.tid === this.proc.pid;
  }
}
