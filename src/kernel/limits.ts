// Resource limits: the rlimits of each process (getrlimit, setrlimit,
// prlimit), the limits of the box (KernelOptions.limits), and those of a group
// of processes the host starts: a command with everything it starts, which
// stays in the group even when its parent is gone (as in a cgroup). The checks
// sit where processes, threads and memory grow; files are charged in
// fs/memfs.ts and CPU time is sampled in acct.ts. docs/limits.md says what
// each limit means, how it is measured and how it differs from Linux. A group
// may also hold grants to change mounts whose changes need one (revoke();
// docs/local-dir.md).

import * as A from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import type { ExtFs } from './fs/extfs.ts';
import type { File } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import type { FsQuota } from './fs/memfs.ts';
import type { Kernel } from './kernel.ts';
import type { Cred, Process, Rlimit, Task } from './task.ts';

const INF = A.RLIM_INFINITY;
/** Resources 0 to 15 (RLIMIT_CPU ... RLIMIT_RTTIME); others are EINVAL. */
export const RLIM_NLIMITS = 16;
/** fs.nr_open: RLIMIT_NOFILE goes no higher, not even for root. */
const NR_OPEN = 1048576n;

/**
 * Processes and threads a box holds at most unless booted with other limits
 * (docs/limits.md). Each task is a worker with a JavaScript heap of its own;
 * each process also holds a linear memory, of which a Chromium page holds about
 * 120: past this many processes fork fails at once with EAGAIN, before it has
 * to wait for a memory the page cannot give. Threads get more room (two
 * ffmpegs use 45 on 4 cores, more on more).
 */
export const DEFAULT_PROCESSES = 96;
export const DEFAULT_TASKS = 256;

/** Limits of a box (boot option `limits`). Without one, a resource is not limited. */
export interface BoxLimits {
  /** Bytes of memory its processes hold together. */
  memoryBytes?: number;
  /** Processes (not counting threads). Default DEFAULT_PROCESSES; Infinity for none. */
  processes?: number;
  /** Processes and threads together. Default DEFAULT_TASKS; Infinity for none. */
  tasks?: number;
  /** Bytes of file data the box keeps in memory filesystems: what it wrote, not what its images hold unchanged. */
  fsBytes?: number;
  /** Nodes (files, directories, links, device nodes) the box keeps in memory filesystems: what it made, not its images'. */
  fsFiles?: number;
}

/** Limits of a group of processes: a command and everything it starts. */
export interface GroupLimits {
  memoryBytes?: number;
  tasks?: number;
  /** CPU time of the whole group, ms; past it every process in it is killed. */
  cpuMs?: number;
}

export type LimitKind = 'memory' | 'processes' | 'tasks' | 'cpu' | 'fs' | 'files';

/** A limit that took effect: how often it refused something (a group's CPU limit ends it once). */
export interface LimitHit {
  kind: LimitKind;
  /** The box's limit, or the command's own. */
  scope: 'box' | 'command';
  limit: number;
  count: number;
}

/** Reported to the host when a limit takes effect: at once, then at most once a second for the same limit. */
export interface LimitEvent extends LimitHit {
  /** The group (its first process's pid) the process that met the limit belongs to, if any. */
  group: number | null;
  pid: number | null;
}

const KINDS: LimitKind[] = ['memory', 'processes', 'tasks', 'cpu', 'fs', 'files'];
const EVENT_INTERVAL_MS = 1000;

/** The rlimits a process has unless it set others (inherited on fork, kept across execve). */
function defaultRlimit(resource: number, tasks: bigint): [bigint, bigint] {
  switch (resource) {
    case A.RLIMIT_STACK:
      return [8n << 20n, INF];
    case A.RLIMIT_CORE:
      return [0n, INF];
    case A.RLIMIT_NPROC:
    case A.RLIMIT_SIGPENDING:
      return [tasks, tasks];
    case A.RLIMIT_NOFILE:
      return [1024n, 4096n];
    case A.RLIMIT_MEMLOCK:
      return [8n << 20n, 8n << 20n];
    case A.RLIMIT_MSGQUEUE:
      return [819200n, 819200n];
    case A.RLIMIT_NICE:
    case A.RLIMIT_RTPRIO:
      return [0n, 0n];
    default:
      return [INF, INF];
  }
}

/** A mount whose changes need a grant (SuperBlock.grants), granted to a command: its storage and its mount point. */
export interface Grant {
  fs: ExtFs;
  path: string;
}

/** A command and what it starts: the processes the host starts (SpawnOptions.limits) and their descendants. */
export class ResourceGroup {
  /** The pid of the process the host started it with. */
  readonly id: number;
  readonly limits: GroupLimits;
  readonly procs = new Set<Process>();
  /** Tasks being started, not yet counted (fork, spawn in progress), and the memory they will hold. */
  starting = 0;
  startingBytes = 0;
  /** Unreaped zombies that belonged to this group (counted toward its task limit, as cgroup pids does). */
  zombies = 0;
  /** Kernel memory held on behalf of this group (pipe/pty buffers, inotify queues, SysV semaphores). */
  kernelBytes = 0;
  /** CPU time of members that have exited, ms. */
  exitedCpuMs = 0;
  /** Set once the CPU limit has ended the group. */
  killed = false;
  /** While a shell's commands go into it (Process.childGroup): it stays even when empty. */
  open = false;
  /** A helper the kernel started (SpawnOptions.helper): left out of the audit record. */
  helper = false;
  /** Mounts its processes may change until revoke() (box.exec's and a shell command's `writable`). */
  grants: Grant[] = [];
  /** The process the host started it with (SpawnOptions): its exit revokes the grants. */
  leader: Process | null = null;
  /** Once its grants are revoked: resolves with what was written under them and could not be written back. */
  revoked: Promise<string[]> | null = null;
  readonly hits: Partial<Record<LimitKind, number>> = {};
  /** The box's hits when the group started: its report counts those since. */
  readonly boxHitsAtStart: Partial<Record<LimitKind, number>>;

  constructor(id: number, limits: GroupLimits, boxHits: Partial<Record<LimitKind, number>>) {
    this.id = id;
    this.limits = limits;
    this.boxHitsAtStart = { ...boxHits };
  }
}

/** Usage of one process (KernelService.usage). */
export interface ProcessUsage {
  pid: number;
  comm: string;
  /** Bytes of linear memory it holds (Mm.usedBytes; all of it for a WASI program, Limits.memoryOf); 0 for a JavaScript program. */
  memoryBytes: number;
  /** CPU time, ms (acct.ts). */
  userMs: number;
  systemMs: number;
  threads: number;
  /** Its group, if the host started it (or its ancestor) as one. */
  group: number | null;
}

export interface GroupUsage {
  id: number;
  pids: number[];
  memoryBytes: number;
  tasks: number;
  /** CPU time of the group, members gone included, ms. */
  cpuMs: number;
  limits: GroupLimits;
  hits: LimitHit[];
}

export interface BoxUsage {
  processes: ProcessUsage[];
  groups: GroupUsage[];
  box: {
    memoryBytes: number;
    tasks: number;
    processes: number;
    /** Bytes charged to the memory filesystems (fs/memfs.ts). */
    fsBytes: number;
    /** Of fsBytes: what only snapshots hold, the old contents of files changed or removed since (snapshot.ts). */
    snapshotBytes: number;
    /** Nodes charged to the memory filesystems (fs/memfs.ts). */
    fsFiles: number;
    /** Of fsFiles: nodes only snapshots hold, removed since. */
    snapshotFiles: number;
    limits: { memoryBytes: number | null; processes: number | null; tasks: number | null; fsBytes: number | null; fsFiles: number | null };
    hits: LimitHit[];
  };
}

const finite = (n: number | undefined): n is number => n !== undefined && n !== Infinity;

export class Limits implements FsQuota {
  readonly memoryBytes: number;
  readonly processes: number;
  readonly tasks: number;
  readonly fsLimit: number;
  fsUsed = 0;
  readonly filesLimit: number;
  filesUsed = 0;
  /** Kernel memory held on behalf of programs (pipe/pty buffers, fetch bodies, inotify queues, SysV semaphores). */
  kernelBytes = 0;
  /** Groups by id, while they have members. */
  readonly groups = new Map<number, ResourceGroup>();
  /** How often each of the box's limits refused something. */
  readonly hits: Partial<Record<LimitKind, number>> = {};
  /** Receives LimitEvents (KernelService). */
  onEvent: ((event: LimitEvent) => void) | null = null;
  private readonly k: Kernel;
  private starting = 0;
  private startingProcs = 0;
  private startingBytes = 0;
  private readonly startingByUid = new Map<number, number>();
  private readonly lastEvent = new Map<string, number>();
  private readonly taskDefault: bigint;

  constructor(k: Kernel, opts: BoxLimits = {}) {
    this.k = k;
    const positive = (n: number | undefined, name: string): number => {
      if (n === undefined || n === Infinity) return Infinity;
      if (!(n > 0)) throw new RangeError(`limits.${name} must be a positive number`);
      return Math.floor(n);
    };
    this.memoryBytes = positive(opts.memoryBytes, 'memoryBytes');
    this.processes = opts.processes === undefined ? DEFAULT_PROCESSES : positive(opts.processes, 'processes');
    this.tasks = opts.tasks === undefined ? DEFAULT_TASKS : positive(opts.tasks, 'tasks');
    this.fsLimit = positive(opts.fsBytes, 'fsBytes');
    this.filesLimit = positive(opts.fsFiles, 'fsFiles');
    this.taskDefault = this.tasks === Infinity ? INF : BigInt(this.tasks);
  }

  // --- rlimits ----------------------------------------------------------------------

  rlimit(proc: Process, resource: number): Rlimit {
    const set = proc.rlimits.get(resource);
    if (set) return set;
    const [cur, max] = defaultRlimit(resource, this.taskDefault);
    return { cur, max };
  }

  /** prlimit(2): returns the old limit of `resource`, and sets `next` if given. */
  prlimit(task: Task, pid: number, resource: number, next: Rlimit | null): Rlimit {
    if (resource < 0 || resource >= RLIM_NLIMITS) throw new KError(E.INVAL);
    const self = task.proc;
    const target = pid === 0 ? self : this.k.findProcess(pid);
    const c = self.cred;
    const privileged = c.euid === 0;
    if (target !== self && !privileged) {
      // Another process's limits, only with all of its ids the caller's real ones (or CAP_SYS_RESOURCE).
      const t = target.cred;
      const same = c.uid === t.uid && c.uid === t.euid && c.uid === t.suid && c.gid === t.gid && c.gid === t.egid && c.gid === t.sgid;
      if (!same) throw new KError(E.PERM);
    }
    const old = this.rlimit(target, resource);
    if (next) {
      const cur = BigInt.asUintN(64, next.cur);
      const max = BigInt.asUintN(64, next.max);
      if (cur > max) throw new KError(E.INVAL);
      if (max > old.max && !privileged) throw new KError(E.PERM);
      if (resource === A.RLIMIT_NOFILE && max > NR_OPEN) throw new KError(E.PERM);
      this.set(target, resource, { cur, max });
    }
    return { cur: old.cur, max: old.max };
  }

  /** Sets a limit as it is (prlimit, after its checks; SpawnOptions.rlimits for what the kernel starts). */
  set(proc: Process, resource: number, limit: Rlimit): void {
    proc.rlimits.set(resource, { cur: limit.cur, max: limit.max });
    if (resource === A.RLIMIT_NOFILE) proc.fds.limit = Number(limit.cur < NR_OPEN ? limit.cur : NR_OPEN);
  }

  // --- groups -----------------------------------------------------------------------

  /** Ids of the groups commands of a shell go in (childGroup): below those of the host's processes (their pids). */
  private nextCommand = -1;

  /**
   * A group for a process the host starts with `limits` (its pid is the group's id), or with none, for a
   * command; its processes may change the mounts of `grants` until revoke().
   */
  newGroup(id: number | null, limits: GroupLimits = {}, helper = false, grants: Grant[] = []): ResourceGroup {
    const g = new ResourceGroup(id !== null && !this.groups.has(id) ? id : this.nextCommand--, limits, this.hits);
    g.helper = helper;
    g.grants = grants;
    for (const { fs } of grants) fs.grants?.add(g);
    this.groups.set(g.id, g);
    if (id !== null) this.k.audit?.commandStart(g, id, 'process');
    return g;
  }

  /**
   * What `proc` starts from now on goes into a new group with `limits` and
   * `grants` (a command a shell runs, which the shell's own changes count as
   * part of: SuperBlock.ungranted), until endCommand(); returns the group's id.
   */
  startCommand(proc: Process, limits: GroupLimits, grants: Grant[] = []): number {
    this.endCommand(proc);
    const g = (proc.childGroup = this.newGroup(null, limits, false, grants));
    g.open = true;
    this.k.audit?.commandStart(g, proc.pid, 'shell');
    return g.id;
  }

  /**
   * What `proc` starts goes into its own group again, and the command's grants
   * are revoked (its `revoked`); returns the limits the command's group met.
   */
  endCommand(proc: Process): LimitHit[] {
    const g = proc.childGroup;
    if (!g) return [];
    proc.childGroup = null;
    g.open = false;
    g.revoked = this.revoke(g);
    this.dropIfEmpty(g);
    return this.groupHits(g);
  }

  join(proc: Process, group: ResourceGroup | null): void {
    proc.group = group;
    group?.procs.add(proc);
  }

  /** A member has exited: its CPU time stays the group's; an empty group goes. The leader takes the grants with it. */
  leave(proc: Process): void {
    this.endCommand(proc);
    proc.peakBytes = Math.max(proc.peakBytes, this.memoryOf(proc));
    proc.extraBytes = 0;
    const g = proc.group;
    if (!g) return;
    if (g.leader === proc) g.revoked = this.revoke(g);
    g.exitedCpuMs += this.k.acct.cpuMs(proc);
    g.procs.delete(proc);
    g.zombies++;
    this.dropIfEmpty(g);
  }

  /** Zombies reaped, their slot already given back (reap runs once; the guard keeps a second call harmless). */
  private readonly reapedProcs = new WeakSet<Process>();

  /**
   * A zombie was reaped: its slot in its group's task count is free. proc.group
   * stays: what runs after the exit (the command's write-back, the exit's audit
   * event) still finds the command through it.
   */
  reaped(proc: Process): void {
    const g = proc.group;
    if (!g || this.reapedProcs.has(proc)) return;
    this.reapedProcs.add(proc);
    g.zombies = Math.max(0, g.zombies - 1);
  }

  /**
   * Takes `group`'s grants back (its command ended): what its processes have
   * in their shared mappings of those mounts is written back while they may
   * still, and from then on what they change there fails with EROFS, as on a
   * read-only mount. Resolves once what was written under the grants is with
   * the storage (ExtFs.writeBack), with what could not be ("path: error").
   */
  revoke(group: ResourceGroup): Promise<string[]> {
    const grants = group.grants;
    if (grants.length === 0) return Promise.resolve([]);
    group.grants = [];
    for (const { fs } of grants) {
      for (const p of group.procs) p.mm?.writeBackTo(fs);
      fs.grants?.delete(group);
    }
    // Once the exit under way, if it is the leader's that ends the grants, has closed its files (their write-back is then queued first).
    return Promise.resolve()
      .then(() => Promise.all(grants.map(({ fs, path }) => fs.writeBack().then((failed) => failed.map((f) => `${path === '/' ? '' : path}/${f}`)))))
      .then((failed) => failed.flat());
  }

  private dropIfEmpty(g: ResourceGroup): void {
    if (g.procs.size === 0 && g.starting === 0 && !g.open && this.groups.delete(g.id)) this.k.audit?.commandEnd(g);
  }

  // --- what may start -----------------------------------------------------------------

  /** Processes that have not been reaped (zombies included, as cgroup pids does; init is none). */
  private liveProcesses(): number {
    let n = 0;
    for (const p of this.k.procs.values()) if (p.state !== 'dead' && p !== this.k.init) n++;
    return n;
  }

  /** Unreaped zombies in the process table. */
  private zombies(): number {
    let n = 0;
    for (const p of this.k.procs.values()) if (p.state === 'zombie') n++;
    return n;
  }

  private groupTasks(g: ResourceGroup): number {
    let n = g.zombies;
    for (const p of g.procs) n += p.threads.size;
    return n;
  }

  /** Tasks of user `uid` (RLIMIT_NPROC counts their zombies too, as Linux does until they are reaped). */
  private userTasks(uid: number): number {
    let n = 0;
    for (const p of this.k.procs.values()) {
      if (p.cred.uid !== uid) continue;
      n += p.state === 'zombie' ? 1 : p.threads.size;
    }
    return n + (this.startingByUid.get(uid) ?? 0);
  }

  /**
   * Room for a new task (fork, clone, spawn) of `cred` in `group`: a process
   * whose new memory will be `bytes`, or a thread (null). EAGAIN past the box's
   * process or task limit or the group's task limit, or the parent's
   * RLIMIT_NPROC (not for root); ENOMEM past a memory limit. The room is held
   * until the returned function is called, which the caller does once the task
   * is counted or has failed.
   */
  startTask(parent: Process | null, cred: Cred, group: ResourceGroup | null, bytes: number | null): () => void {
    const proc = bytes !== null ? 1 : 0;
    if (this.tasks !== Infinity && this.k.tasks.size + this.zombies() + this.starting >= this.tasks) {
      throw this.refuse('tasks', null, parent, E.AGAIN);
    }
    if (proc && this.processes !== Infinity && this.liveProcesses() + this.startingProcs >= this.processes) {
      throw this.refuse('processes', null, parent, E.AGAIN);
    }
    const gl = group?.limits.tasks;
    if (group && finite(gl) && this.groupTasks(group) + group.starting >= gl) throw this.refuse('tasks', group, parent, E.AGAIN);
    if (parent && cred.uid !== 0 && cred.euid !== 0) {
      const nproc = this.rlimit(parent, A.RLIMIT_NPROC).cur;
      if (nproc !== INF && BigInt(this.userTasks(cred.uid)) >= nproc) throw new KError(E.AGAIN);
    }
    const mem = bytes ?? 0;
    this.checkMemory(parent, group, mem);
    this.starting++;
    this.startingProcs += proc;
    this.startingBytes += mem;
    this.startingByUid.set(cred.uid, (this.startingByUid.get(cred.uid) ?? 0) + 1);
    if (group) {
      group.starting++;
      group.startingBytes += mem;
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.starting--;
      this.startingProcs -= proc;
      this.startingBytes -= mem;
      const n = (this.startingByUid.get(cred.uid) ?? 1) - 1;
      if (n > 0) this.startingByUid.set(cred.uid, n);
      else this.startingByUid.delete(cred.uid);
      if (group) {
        group.starting--;
        group.startingBytes -= mem;
        this.dropIfEmpty(group);
      }
    };
  }

  // --- memory -------------------------------------------------------------------------

  memoryOf(proc: Process): number {
    // A WASI program grows its memory itself (memory.grow), unseen: all of it is the process's.
    const mm = proc.mm ? (proc.image?.descriptor.abi === 'wasi' ? proc.mm.memory.buffer.byteLength : proc.mm.usedBytes) : 0;
    return mm + proc.extraBytes + proc.libraryBytes;
  }

  /** K.memory_held: `proc` is about to hold `bytes` besides its linear memory (ENOMEM past a limit). */
  holdExtra(proc: Process, bytes: number): void {
    if (!(bytes >= 0)) throw new KError(E.INVAL);
    if (bytes > proc.extraBytes) this.room(proc, (proc.mm ? proc.mm.usedBytes : 0) + bytes, bytes - proc.extraBytes);
    proc.extraBytes = bytes;
  }

  /**
   * The content of libraries the kernel holds for `proc` (kernel/dl.ts)
   * changes by `bytes`. It counts as the process's memory, against the box's
   * and the group's limits, but is not in its address space: RLIMIT_AS and
   * RLIMIT_DATA do not see it. With `check`, more fails with ENOMEM past a
   * limit (a forked child's is not checked: fork() reserved it with the rest
   * of the parent's memory).
   */
  holdLibraries(proc: Process, bytes: number, check: boolean): void {
    if (bytes > 0 && check) this.checkMemory(proc, proc.group, bytes);
    if (bytes < 0) proc.peakBytes = Math.max(proc.peakBytes, this.memoryOf(proc));
    proc.libraryBytes += bytes;
  }

  /**
   * Kernel memory held on behalf of programs changes by `bytes`. Counted in
   * boxMemory() and, when attributed to `group`, in that group's memory. With
   * `check`, growth past the box's or group's limit fails with ENOMEM (and
   * records a limit hit).
   */
  charge(bytes: number, proc: Process | null = null, group: ResourceGroup | null = proc?.group ?? null, check = true): void {
    if (bytes === 0) return;
    if (bytes > 0 && check) this.checkMemory(proc, group, bytes);
    this.kernelBytes = Math.max(0, this.kernelBytes + bytes);
    if (group) group.kernelBytes = Math.max(0, group.kernelBytes + bytes);
  }

  /** Like charge(), returning false instead of throwing ENOMEM past a limit. */
  tryCharge(bytes: number, proc: Process | null = null, group: ResourceGroup | null = proc?.group ?? null): boolean {
    if (bytes <= 0) {
      this.charge(bytes, proc, group, false);
      return true;
    }
    try {
      this.charge(bytes, proc, group, true);
      return true;
    } catch (err) {
      if (err instanceof KError && err.errno === E.NOMEM) return false;
      throw err;
    }
  }

  private sum(procs: Iterable<Process>): number {
    let n = 0;
    for (const p of procs) n += this.memoryOf(p);
    return n;
  }

  private groupMemory(g: ResourceGroup): number {
    return this.sum(g.procs) + g.kernelBytes;
  }

  boxMemory(): number {
    return this.sum(this.k.procs.values()) + this.kernelBytes;
  }

  /**
   * The most memory a process of `group` may come to hold, all told, when what the box and the group count of it
   * now is `held` (an exec's old image, or what startTask() reserved for a new one): that, and what their limits
   * leave besides (Infinity without limits).
   */
  memoryLeft(group: ResourceGroup | null, held: number): number {
    const gl = group?.limits.memoryBytes;
    const groupLeft = group && finite(gl) ? gl - this.groupMemory(group) - group.startingBytes : Infinity;
    return held + Math.min(this.memoryBytes - this.boxMemory() - this.startingBytes, groupLeft);
  }

  /** `more` bytes of memory for a process of `group` (or a new one): ENOMEM past the box's or the group's limit. */
  checkMemory(proc: Process | null, group: ResourceGroup | null, more: number): void {
    if (more <= 0) return;
    if (this.memoryBytes !== Infinity && this.boxMemory() + this.startingBytes + more > this.memoryBytes) {
      throw this.refuse('memory', null, proc, E.NOMEM);
    }
    const gl = group?.limits.memoryBytes;
    if (group && finite(gl) && this.groupMemory(group) + group.startingBytes + more > gl) {
      throw this.refuse('memory', group, proc, E.NOMEM);
    }
  }

  /** The linear memory of `proc` is about to reach `top` bytes (Mm.limit). */
  grow(proc: Process, top: number): void {
    const used = proc.mm ? proc.mm.usedBytes : 0;
    if (top > used) this.room(proc, top + proc.extraBytes, top - used);
  }

  /**
   * `more` bytes for `proc`, after which its memory in its address space (the
   * linear memory and K.memory_held) is `addressed`: ENOMEM past RLIMIT_AS or
   * RLIMIT_DATA (every mapping is a private copy in the process's own memory,
   * so both count all of it), or the box's or the group's limit.
   */
  private room(proc: Process, addressed: number, more: number): void {
    const as = this.rlimit(proc, A.RLIMIT_AS).cur;
    const data = this.rlimit(proc, A.RLIMIT_DATA).cur;
    const cap = as < data ? as : data;
    if (cap !== INF && BigInt(addressed) > cap) throw new KError(E.NOMEM);
    this.checkMemory(proc, proc.group, more);
  }

  // --- files (FsQuota) ------------------------------------------------------------------

  fsFull(): void {
    this.refuse('fs', null, null, E.NOSPC);
  }

  filesFull(): void {
    this.refuse('files', null, null, E.NOSPC);
  }

  /**
   * RLIMIT_FSIZE for writing `len` bytes at `pos` of a regular file: how many
   * may be written. Writing at or past the limit raises SIGXFSZ and fails with
   * EFBIG; a write that crosses it is cut short (Linux).
   */
  fileSize(task: Task, pos: number, len: number): number {
    const limit = this.rlimit(task.proc, A.RLIMIT_FSIZE).cur;
    if (limit === INF || len === 0 || BigInt(pos) + BigInt(len) <= limit) return len;
    if (BigInt(pos) >= limit) throw this.fileTooLarge(task);
    return Number(limit) - pos;
  }

  /** `data` to write at `pos` of `file` (-1: at its offset), cut short by RLIMIT_FSIZE if it is a regular file. */
  fitWrite(task: Task, file: File, pos: number, data: Uint8Array): Uint8Array {
    const inode = file.inode;
    if (!inode || !inode.isRegular || data.byteLength === 0) return data;
    // Open for writing under a grant that is gone, or by another command: as on a read-only mount.
    if (inode.sb.ungranted(task.proc, task.proc.cred)) throw new KError(E.ROFS);
    const at = file.flags & A.O_APPEND ? inode.size : pos < 0 ? file.pos : pos;
    const n = this.fileSize(task, at, data.byteLength);
    if (file.audit) file.audit.bytes += n;
    return n === data.byteLength ? data : data.subarray(0, n);
  }

  /** truncate(), ftruncate(), fallocate() of `inode` to `size`: EROFS without a grant it needs (fitWrite), SIGXFSZ and EFBIG past RLIMIT_FSIZE. */
  fileSizeTo(task: Task, inode: Inode, size: number): void {
    if (inode.sb.ungranted(task.proc, task.proc.cred)) throw new KError(E.ROFS);
    const limit = this.rlimit(task.proc, A.RLIMIT_FSIZE).cur;
    if (limit !== INF && BigInt(size) > limit) throw this.fileTooLarge(task);
  }

  private fileTooLarge(task: Task): KError {
    this.k.sendSignal(task.proc, A.SIG.XFSZ);
    return new KError(E.FBIG);
  }

  // --- what took effect -------------------------------------------------------------------

  /** Counts a refusal by the box's limit (no group) or `group`'s, reports it, and returns the error to throw. */
  refuse(kind: LimitKind, group: ResourceGroup | null, proc: Process | null, errno: number): KError {
    const hits = group ? group.hits : this.hits;
    const count = (hits[kind] = (hits[kind] ?? 0) + 1);
    const limit = this.limitOf(kind, group);
    const key = `${group?.id ?? 'box'}:${kind}`;
    const now = performance.now();
    if ((this.onEvent || this.k.audit) && now - (this.lastEvent.get(key) ?? -Infinity) >= EVENT_INTERVAL_MS) {
      this.lastEvent.set(key, now);
      const owner = group ?? proc?.group ?? null;
      const event: LimitEvent = { kind, scope: group ? 'command' : 'box', limit, count, group: owner?.id ?? null, pid: proc?.pid ?? null };
      this.onEvent?.(event);
      this.k.audit?.limit(event);
    }
    if (this.lastEvent.size > 64) this.trimEvents();
    return new KError(errno, `${kind} limit`);
  }

  private trimEvents(): void {
    for (const key of this.lastEvent.keys()) if (!key.startsWith('box:') && !this.groups.has(Number(key.split(':')[0]))) this.lastEvent.delete(key);
  }

  private limitOf(kind: LimitKind, group: ResourceGroup | null): number {
    if (group) return (kind === 'cpu' ? group.limits.cpuMs : kind === 'memory' ? group.limits.memoryBytes : group.limits.tasks) ?? Infinity;
    return kind === 'memory' ? this.memoryBytes : kind === 'processes' ? this.processes : kind === 'tasks' ? this.tasks : kind === 'fs' ? this.fsLimit : kind === 'files' ? this.filesLimit : Infinity;
  }

  /** The limits that took effect for `group` so far: its own, and the box's since it started. */
  groupHits(group: ResourceGroup): LimitHit[] {
    const out: LimitHit[] = [];
    for (const kind of KINDS) {
      const own = group.hits[kind] ?? 0;
      if (own > 0) out.push({ kind, scope: 'command', limit: this.limitOf(kind, group), count: own });
      const box = (this.hits[kind] ?? 0) - (group.boxHitsAtStart[kind] ?? 0);
      if (box > 0) out.push({ kind, scope: 'box', limit: this.limitOf(kind, null), count: box });
    }
    return out;
  }

  // --- usage --------------------------------------------------------------------------------

  usage(): BoxUsage {
    const acct = this.k.acct;
    const processes: ProcessUsage[] = [];
    let tasks = 0;
    let zombies = 0;
    for (const p of this.k.procs.values()) {
      if (p.state === 'zombie') {
        zombies++;
        continue;
      }
      if (p.state !== 'running') continue;
      const { user, system } = acct.times(p);
      tasks += p.threads.size;
      processes.push({
        pid: p.pid,
        comm: p.comm,
        memoryBytes: this.memoryOf(p),
        userMs: user,
        systemMs: system,
        threads: p.threads.size,
        group: p.group?.id ?? null,
      });
    }
    const groups: GroupUsage[] = [...this.groups.values()].map((g) => this.groupUsage(g));
    const hits: LimitHit[] = [];
    for (const kind of KINDS) {
      const count = this.hits[kind] ?? 0;
      if (count > 0) hits.push({ kind, scope: 'box', limit: this.limitOf(kind, null), count });
    }
    const orNull = (n: number): number | null => (n === Infinity ? null : n);
    return {
      processes,
      groups,
      box: {
        memoryBytes: this.boxMemory(),
        tasks: tasks + zombies,
        processes: processes.length + zombies,
        fsBytes: this.fsUsed,
        snapshotBytes: this.k.rootfs.retained,
        fsFiles: this.filesUsed,
        snapshotFiles: this.k.rootfs.retainedFiles,
        limits: {
          memoryBytes: orNull(this.memoryBytes),
          processes: orNull(this.processes),
          tasks: orNull(this.tasks),
          fsBytes: orNull(this.fsLimit),
          fsFiles: orNull(this.filesLimit),
        },
        hits,
      },
    };
  }

  groupUsage(g: ResourceGroup): GroupUsage {
    let cpu = g.exitedCpuMs;
    for (const p of g.procs) cpu += this.k.acct.cpuMs(p);
    return {
      id: g.id,
      pids: [...g.procs].map((p) => p.pid),
      memoryBytes: this.groupMemory(g),
      tasks: this.groupTasks(g),
      cpuMs: cpu,
      limits: g.limits,
      hits: this.groupHits(g),
    };
  }
}
