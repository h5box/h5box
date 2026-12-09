// /proc: a synthetic filesystem describing the kernel and its processes.
// Nodes are created on demand and their contents generated when opened.

import {
  PROC_SUPER_MAGIC,
  SEEK_CUR,
  SEEK_END,
  SEEK_SET,
  S_IFDIR,
  S_IFLNK,
  S_IFREG,
} from '../../shared/abi.ts';
import * as A from '../../shared/abi.ts';
import { hostNow } from '../../shared/channel.ts';
import { encodeOsBytes } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { KERNEL_CMDLINE, VERSION_BANNER } from '../init.ts';
import type { Kernel } from '../kernel.ts';
import type { KernelStats } from '../kstats.ts';
import { memInfo } from '../meminfo.ts';
import { procNetFiles } from '../net/procnet.ts';
import { formatFilesystems, formatMountinfo, formatMounts } from '../sys/mount.ts';
import type { Process, Task } from '../task.ts';
import { File, pathToString } from './file.ts';
import { Inode, SuperBlock, type DirEntry, type StatFs } from './inode.ts';

const encoder = new TextEncoder();
const EMPTY = new Uint8Array(0);

type Content = string | Uint8Array;

/** A read-only file over content captured at open() time. */
class SnapshotFile extends File {
  private readonly data: Uint8Array;

  constructor(inode: Inode, flags: number, data: Uint8Array) {
    super(flags);
    this.inode = inode;
    this.data = data;
  }

  read(_task: Task | null, len: number): Uint8Array {
    const out = this.pread(len, this.pos);
    this.pos += out.byteLength;
    return out;
  }

  pread(len: number, pos: number): Uint8Array {
    if (pos >= this.data.byteLength) return EMPTY;
    return this.data.subarray(pos, Math.min(this.data.byteLength, pos + len));
  }

  write(_task: Task | null, _data: Uint8Array): number {
    throw new KError(E.ACCES);
  }

  seek(offset: number, whence: number): number {
    let pos: number;
    if (whence === SEEK_SET) pos = offset;
    else if (whence === SEEK_CUR) pos = this.pos + offset;
    else if (whence === SEEK_END) pos = this.data.byteLength + offset;
    else throw new KError(E.INVAL);
    if (pos < 0) throw new KError(E.INVAL);
    this.pos = pos;
    return pos;
  }

  stat(): KStat {
    const st = this.inode!.stat();
    st.size = this.data.byteLength;
    return st;
  }
}

/** /proc/kstats: the kernel-call statistics as JSON (KernelOptions.stats); writing "reset" zeroes them. */
class StatsFile extends SnapshotFile {
  private readonly onReset: () => void;

  constructor(inode: Inode, flags: number, data: Uint8Array, onReset: () => void) {
    super(inode, flags, data);
    this.onReset = onReset;
  }

  write(_task: Task | null, data: Uint8Array): number {
    if (new TextDecoder().decode(data).trim() !== 'reset') throw new KError(E.INVAL);
    this.onReset();
    return data.byteLength;
  }
}

/** The inode of /proc/kstats: `echo reset > /proc/kstats` truncates it first, which changes nothing. */
class StatsNode extends Inode {
  private readonly stats: KernelStats;

  constructor(sb: ProcFs, stats: KernelStats) {
    super(sb, S_IFREG | 0o644);
    this.stats = stats;
  }

  open(flags: number): File {
    return new StatsFile(this, flags, encoder.encode(JSON.stringify(this.stats.snapshot())), () => this.stats.reset());
  }

  truncate(): void {}
}

/**
 * Whether the caller may look at what `proc` holds (its environment, files, directories): root, or the same
 * user as all of the process's user and group ids (Linux's ptrace_may_access, PTRACE_MODE_READ). The kernel
 * (no task) may.
 */
function mayInspect(task: Task | null, proc: Process): boolean {
  if (!task) return true;
  const c = task.proc.cred;
  const t = proc.cred;
  if (c.euid === 0) return true;
  return [t.uid, t.euid, t.suid].every((id) => id === c.euid) && [t.gid, t.egid, t.sgid].every((id) => id === c.egid);
}

class ProcFile extends Inode {
  private readonly gen: (task: Task | null) => Content;
  private readonly sized: boolean;

  constructor(sb: ProcFs, gen: (task: Task | null) => Content, sized = false) {
    super(sb, S_IFREG | 0o444);
    this.gen = gen;
    this.sized = sized;
  }

  private bytes(task: Task | null): Uint8Array {
    const c = this.gen(task);
    return typeof c === 'string' ? encodeOsBytes(c) : c;
  }

  get size(): number {
    return this.sized ? this.bytes(null).byteLength : 0;
  }

  open(flags: number, task: Task | null): File {
    return new SnapshotFile(this, flags, this.bytes(task));
  }
}

class ProcLink extends Inode {
  private readonly target: (task: Task | null) => string;
  private readonly fileTarget: ((task: Task | null) => File | null) | null;
  /** Of a process: read and followed only by whom may look into it (EACCES), as Linux's ptrace check. */
  private readonly of: Process | null;

  constructor(
    sb: ProcFs,
    target: (task: Task | null) => string,
    fileTarget: ((task: Task | null) => File | null) | null = null,
    of: Process | null = null,
  ) {
    super(sb, S_IFLNK | 0o777);
    this.target = target;
    this.fileTarget = fileTarget;
    this.of = of;
  }

  private check(task: Task | null): void {
    if (this.of && !mayInspect(task, this.of)) throw new KError(E.ACCES);
  }

  readlink(task: Task | null): string {
    this.check(task);
    return this.target(task);
  }

  followToFile(task: Task | null): File | null {
    if (!this.fileTarget) return null;
    this.check(task);
    return this.fileTarget(task);
  }

  open(): File {
    throw new KError(E.LOOP);
  }
}

/** A node whose open() is a callback: /proc/kmsg. */
class ProcSpecial extends Inode {
  private readonly opener: (flags: number, task: Task | null) => File;

  constructor(sb: ProcFs, mode: number, opener: (flags: number, task: Task | null) => File) {
    super(sb, S_IFREG | mode);
    this.opener = opener;
  }

  open(flags: number, task: Task | null): File {
    return this.opener(flags, task);
  }
}

class ProcDir extends Inode {
  private readonly list: (task: Task | null) => Map<string, () => Inode>;
  /** The process whose /proc/<pid> this is (not its task/<tid> directories): such a descriptor is a pidfd for the calls that take one. */
  readonly process: Process | null;

  constructor(sb: ProcFs, list: (task: Task | null) => Map<string, () => Inode>, process: Process | null = null) {
    super(sb, S_IFDIR | 0o555);
    this.nlink = 2;
    this.list = list;
    this.process = process;
  }

  get size(): number {
    return 0;
  }

  lookup(name: string, task: Task | null): Inode | null {
    const make = this.list(task).get(name);
    return make ? make() : null;
  }

  readdir(task: Task | null): DirEntry[] {
    const out: DirEntry[] = [];
    for (const [name, make] of this.list(task)) out.push({ name, inode: make() });
    return out;
  }

  open(): File {
    throw new KError(E.ISDIR);
  }

  // Linux's procfs lookup refuses creating entries inside /proc with ENOENT rather than EPERM.
  create(): Inode {
    throw new KError(E.NOENT);
  }
  mkdir(): Inode {
    throw new KError(E.NOENT);
  }
  mknod(): Inode {
    throw new KError(E.NOENT);
  }
  symlink(): Inode {
    throw new KError(E.NOENT);
  }
  link(): void {
    throw new KError(E.NOENT);
  }
}

/** The process a /proc/<pid> directory is of, or null for any other inode. */
export function procDirProcess(inode: Inode): Process | null {
  return inode instanceof ProcDir ? inode.process : null;
}

const STATE_NAMES: Record<string, string> = { R: 'R (running)', S: 'S (sleeping)', T: 'T (stopped)', Z: 'Z (zombie)' };

/** The state letter of /proc/<pid>/stat: blocked in the kernel counts as sleeping. */
function procState(proc: Process): string {
  if (proc.state === 'zombie') return 'Z';
  if (proc.stopped) return 'T';
  for (const t of proc.threads.values()) if (!t.waiter) return 'R';
  return 'S';
}

/** /proc/<pid>/limits, as Linux lays it out. */
const LIMIT_ROWS: [string, number, string][] = [
  ['Max cpu time', A.RLIMIT_CPU, 'seconds'],
  ['Max file size', A.RLIMIT_FSIZE, 'bytes'],
  ['Max data size', A.RLIMIT_DATA, 'bytes'],
  ['Max stack size', A.RLIMIT_STACK, 'bytes'],
  ['Max core file size', A.RLIMIT_CORE, 'bytes'],
  ['Max resident set', 5, 'bytes'],
  ['Max processes', A.RLIMIT_NPROC, 'processes'],
  ['Max open files', A.RLIMIT_NOFILE, 'files'],
  ['Max locked memory', A.RLIMIT_MEMLOCK, 'bytes'],
  ['Max address space', A.RLIMIT_AS, 'bytes'],
  ['Max file locks', 10, 'locks'],
  ['Max pending signals', A.RLIMIT_SIGPENDING, 'signals'],
  ['Max msgqueue size', A.RLIMIT_MSGQUEUE, 'bytes'],
  ['Max nice priority', A.RLIMIT_NICE, ''],
  ['Max realtime priority', A.RLIMIT_RTPRIO, ''],
  ['Max realtime timeout', 15, 'us'],
];

function formatLimits(k: Kernel, proc: Process): string {
  const show = (v: bigint): string => (v === A.RLIM_INFINITY ? 'unlimited' : String(v));
  let s = `${'Limit'.padEnd(26)}${'Soft Limit'.padEnd(21)}${'Hard Limit'.padEnd(21)}Units     \n`;
  for (const [name, resource, unit] of LIMIT_ROWS) {
    const r = k.limits.rlimit(proc, resource);
    s += `${name.padEnd(26)}${show(r.cur).padEnd(21)}${show(r.max).padEnd(21)}${unit.padEnd(10)}\n`;
  }
  return s;
}

export class ProcFs extends SuperBlock {
  readonly fstype = 'proc';
  readonly root: Inode;
  private readonly k: Kernel;

  constructor(kernel: Kernel) {
    super();
    this.k = kernel;
    this.root = new ProcDir(this, (task) => this.rootEntries(task));
  }

  statfs(): StatFs {
    return { type: PROC_SUPER_MAGIC, bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0, namelen: 255 };
  }

  private file(gen: (task: Task | null) => Content, sized = false): () => Inode {
    return () => new ProcFile(this, gen, sized);
  }

  private rootEntries(task: Task | null): Map<string, () => Inode> {
    const k = this.k;
    const m = new Map<string, () => Inode>();
    m.set('self', () => new ProcLink(this, (t) => String((t ?? task)?.proc.pid ?? 1)));
    m.set('thread-self', () => new ProcLink(this, (t) => {
      const who = t ?? task;
      return who ? `${who.proc.pid}/task/${who.tid}` : '1';
    }));
    m.set('version', this.file(() => VERSION_BANNER + '\n'));
    m.set('uptime', this.file(() => {
      const up = (hostNow() - k.bootTime) / 1000;
      return `${up.toFixed(2)} ${up.toFixed(2)}\n`;
    }));
    m.set('loadavg', this.file(() => {
      let running = 0;
      let last = 1;
      for (const p of k.procs.values()) {
        if (procState(p) === 'R') running++;
        last = Math.max(last, p.pid);
      }
      return `0.00 0.00 0.00 ${running}/${k.procs.size} ${last}\n`;
    }));
    m.set('cpuinfo', this.file(() => {
      let s = '';
      for (let i = 0; i < k.platform.cpuCount; i++) {
        s += `processor\t: ${i}\nmodel name\t: WebAssembly virtual CPU\ncpu MHz\t\t: 1000.000\n\n`;
      }
      return s;
    }));
    m.set('meminfo', this.file(() => {
      const mem = memInfo(k);
      const line = (name: string, bytes: number): string =>
        `${(name + ':').padEnd(16)}${String(Math.floor(bytes / 1024)).padStart(8)} kB\n`;
      const zero = ['SwapCached', 'Active', 'Inactive', 'SwapTotal', 'SwapFree', 'Dirty',
        'Writeback', 'AnonPages', 'Mapped', 'Shmem', 'Slab', 'SReclaimable', 'SUnreclaim'];
      return (
        line('MemTotal', mem.total) +
        line('MemFree', mem.free) +
        line('MemAvailable', mem.available) +
        line('Buffers', 0) +
        line('Cached', mem.cached) +
        zero.map((n) => line(n, 0)).join('')
      );
    }));
    m.set('stat', this.file(() => {
      // CPU time of the processes there are (acct.ts), as if on the first CPU; the rest is idle.
      const ticks = Math.floor((hostNow() - k.bootTime) / 10);
      const cpus = k.platform.cpuCount;
      let user = 0;
      let system = 0;
      for (const p of k.procs.values()) {
        const t = k.acct.times(p);
        user += Math.floor(t.user / 10);
        system += Math.floor(t.system / 10);
      }
      const idle = Math.max(0, ticks * cpus - user - system);
      let s = `cpu  ${user} 0 ${system} ${idle} 0 0 0 0 0 0\n`;
      for (let i = 0; i < cpus; i++) {
        s += i === 0 ? `cpu0 ${user} 0 ${system} ${Math.max(0, ticks - user - system)} 0 0 0 0 0 0\n` : `cpu${i} 0 0 0 ${ticks} 0 0 0 0 0 0\n`;
      }
      let running = 0;
      for (const p of k.procs.values()) if (procState(p) === 'R') running++;
      const btime = Math.floor((k.clock.now() - (hostNow() - k.bootTime)) / 1000);
      return (
        s +
        `intr 0\nctxt 0\nbtime ${btime}\nprocesses ${k.procs.size}\n` +
        `procs_running ${running}\nprocs_blocked 0\nsoftirq 0 0 0 0 0 0 0 0 0 0 0\n`
      );
    }));
    const stats = k.stats;
    if (stats) {
      m.set('kstats', () => new StatsNode(this, stats));
    }
    m.set('filesystems', this.file(() => formatFilesystems()));
    m.set('cmdline', this.file(() => KERNEL_CMDLINE + '\n'));
    m.set('devices', this.file(() =>
      'Character devices:\n  1 mem\n  4 tty\n  5 /dev/tty\n  5 /dev/console\n  5 /dev/ptmx\n136 pts\n\nBlock devices:\n'));
    m.set('swaps', this.file(() => 'Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n'));
    m.set('partitions', this.file(() => 'major minor  #blocks  name\n\n'));
    m.set('diskstats', this.file(() => ''));
    m.set('modules', this.file(() => ''));
    m.set('net', () => new ProcDir(this, () => {
      const net = new Map<string, () => Inode>();
      for (const [name, gen] of Object.entries(procNetFiles(k.net))) net.set(name, this.file(gen));
      return net;
    }));
    m.set('kmsg', () => new ProcSpecial(this, 0o400, (flags) => k.klog.openProcKmsg(flags)));
    m.set('sysvipc', () => new ProcDir(this, () => {
      const ipc = new Map<string, () => Inode>();
      for (const kind of ['msg', 'sem', 'shm'] as const) ipc.set(kind, this.file(() => k.ipc.procText(kind)));
      return ipc;
    }));
    m.set('mounts', () => new ProcLink(this, () => 'self/mounts'));
    m.set('sys', () => new ProcDir(this, () => {
      const sys = new Map<string, () => Inode>();
      sys.set('kernel', () => new ProcDir(this, () => {
        const kn = new Map<string, () => Inode>();
        kn.set('hostname', this.file(() => k.hostname + '\n'));
        kn.set('domainname', this.file(() => k.domainname + '\n'));
        kn.set('ostype', this.file(() => 'Linux\n'));
        kn.set('osrelease', this.file(() => '6.6.0-h5box\n'));
        kn.set('pid_max', this.file(() => '4194304\n'));
        return kn;
      }));
      return sys;
    }));
    for (const proc of k.procs.values()) {
      if (proc.state === 'dead') continue;
      m.set(String(proc.pid), () => new ProcDir(this, () => this.pidEntries(proc), proc));
    }
    return m;
  }

  /** /proc/<pid>, or with `task` its task/<tid> directory for `task.thread` (none for init's), which has no task/ of its own, as Linux's. */
  private pidEntries(proc: Process, task?: { thread: Task | undefined }): Map<string, () => Inode> {
    const k = this.k;
    const m = new Map<string, () => Inode>();
    const zero = (strs: string[]): Uint8Array => encodeOsBytes(strs.map((s) => s + '\0').join(''));
    m.set('cmdline', this.file(() => zero(proc.argv)));
    // Its owner's only (0400), as Linux's.
    const own = (make: () => Inode, mode: number): (() => Inode) => () => {
      const inode = make();
      inode.mode = (inode.mode & ~0o7777) | mode;
      return inode;
    };
    m.set('environ', own(this.file(() => zero(proc.env)), 0o400));
    // Newline-separated environment, read by WALI's libc at startup.
    m.set('environ.wali', own(this.file(() => proc.env.map((e) => e + '\n').join(''), true), 0o400));
    m.set('comm', this.file(() => proc.comm + '\n'));
    m.set('exe', () => new ProcLink(this, () => proc.exe, null, proc));
    m.set('cwd', () => new ProcLink(this, () => pathToString(proc.fs.cwd), null, proc));
    m.set('root', () => new ProcLink(this, () => pathToString(proc.fs.root), null, proc));
    m.set('mounts', this.file(() => formatMounts(k.vfs, proc)));
    m.set('mountinfo', this.file(() => formatMountinfo(k.vfs, proc)));
    m.set('maps', this.file(() => ''));
    m.set('stat', this.file(() => {
      const state = procState(proc);
      const ppid = proc.parent ? proc.parent.pid : 0;
      const tty = proc.ctty ? (136 << 8) | proc.ctty.index : 0;
      const tpgid = proc.ctty ? proc.ctty.fgPgid : -1;
      const start = Math.floor((proc.startTime - k.bootTime) / 10);
      // What the limits count (limits.ts), and CPU time in clock ticks (acct.ts).
      const bytes = k.limits.memoryOf(proc);
      const cpu = k.acct.times(proc);
      const tick = (ms: number): number => Math.floor(ms / 10);
      const fields = [
        proc.pid, `(${proc.comm})`, state, ppid, proc.pgid, proc.sid, tty, tpgid,
        0, 0, 0, 0, 0, tick(cpu.user), tick(cpu.system), tick(proc.cutime), tick(proc.cstime),
        20 + proc.nice, proc.nice, Math.max(1, proc.threads.size), 0, start, bytes, Math.floor(bytes / 4096),
      ];
      while (fields.length < 52) fields.push(0);
      return fields.join(' ') + '\n';
    }));
    m.set('statm', this.file(() => {
      const pages = Math.floor(k.limits.memoryOf(proc) / 4096);
      return `${pages} ${pages} 0 0 0 ${pages} 0\n`;
    }));
    m.set('status', this.file(() => {
      const c = proc.cred;
      const kb = Math.floor(k.limits.memoryOf(proc) / 1024);
      const peak = Math.max(kb, Math.floor(proc.peakBytes / 1024));
      const hex = (v: bigint): string => BigInt.asUintN(64, v).toString(16).padStart(16, '0');
      let ign = 0n;
      let cgt = 0n;
      for (let sig = 1; sig < A.NSIG; sig++) {
        const h = proc.sigactions[sig].handler;
        if (h === A.SIG_IGN) ign |= 1n << BigInt(sig - 1);
        else if (h !== A.SIG_DFL) cgt |= 1n << BigInt(sig - 1);
      }
      const who = task?.thread ?? proc.mainTask;
      // SigQ: the signals pending for the process's real user (all its processes and threads), as Linux counts them,
      // out of RLIMIT_SIGPENDING; queued real-time entries are counted individually, falling back to 1 per pending bit.
      const pendingCount = (h: { sigpending: bigint; sigqueue: Map<number, unknown[]> | null }): number => {
        let n = 0;
        for (let sig = 1, m = h.sigpending; m !== 0n; sig++, m >>= 1n) {
          if (!(m & 1n)) continue;
          const q = h.sigqueue?.get(sig);
          n += q && q.length > 0 ? q.length : 1;
        }
        return n;
      };
      let queued = 0;
      for (const p of k.procs.values()) {
        if (p.state !== 'running' || p.cred.uid !== c.uid) continue;
        queued += pendingCount(p);
        for (const t of p.threads.values()) queued += pendingCount(t);
      }
      return (
        `Name:\t${proc.comm}\n` +
        `State:\t${STATE_NAMES[procState(proc)]}\n` +
        `Tgid:\t${proc.pid}\nPid:\t${proc.pid}\nPPid:\t${proc.parent ? proc.parent.pid : 0}\n` +
        `Uid:\t${c.uid}\t${c.euid}\t${c.suid}\t${c.euid}\n` +
        `Gid:\t${c.gid}\t${c.egid}\t${c.sgid}\t${c.egid}\n` +
        `VmPeak:\t${peak} kB\nVmSize:\t${kb} kB\nVmHWM:\t${peak} kB\nVmRSS:\t${kb} kB\n` +
        `Threads:\t${Math.max(1, proc.threads.size)}\n` +
        `SigQ:\t${queued}/${k.limits.rlimit(proc, A.RLIMIT_SIGPENDING).cur}\n` +
        `SigPnd:\t${hex(who?.sigpending ?? 0n)}\n` +
        `ShdPnd:\t${hex(proc.sigpending)}\n` +
        `SigBlk:\t${hex(who?.sigmask ?? 0n)}\n` +
        `SigIgn:\t${hex(ign)}\n` +
        `SigCgt:\t${hex(cgt)}\n`
      );
    }));
    m.set('limits', this.file(() => formatLimits(k, proc)));
    // dr-x------: only its owner (and root) lists it or goes through it; each link checks again (another user's
    // process the same user may not look into), and the open through it checks the file (Vfs.openResolved).
    m.set('fd', own(() => new ProcDir(this, () => {
      const fds = new Map<string, () => Inode>();
      for (const [fd, entry] of proc.fds.entries()) {
        const file = entry.file;
        // Whoever follows the link is given the open file (which the VFS opens again by its path, or hands out
        // itself if it has none): the descriptor's, as the kernel's own from then on (FdTable.get); none if its
        // thread has closed it since it was listed.
        fds.set(String(fd), () => new ProcLink(this, () => file.describe(), () => (proc.fds.has(fd) ? proc.fds.get(fd) : null), proc));
      }
      return fds;
    }), 0o500));
    if (!task) {
      m.set('task', () => new ProcDir(this, () => {
        const tasks = new Map<string, () => Inode>();
        // init (pid 1) runs no thread but still shows itself, as its main thread.
        const tids = proc.threads.size > 0 ? [...proc.threads.keys()] : [proc.pid];
        for (const tid of tids) {
          tasks.set(String(tid), () => new ProcDir(this, () => this.pidEntries(proc, { thread: proc.threads.get(tid) })));
        }
        return tasks;
      }));
    }
    // Everything of it is its (effective) user's and group's, as Linux shows it.
    for (const [name, make] of m) {
      m.set(name, () => {
        const inode = make();
        inode.uid = proc.cred.euid;
        inode.gid = proc.cred.egid;
        return inode;
      });
    }
    return m;
  }
}
