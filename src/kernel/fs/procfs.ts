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
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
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

  write(): number {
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
    return typeof c === 'string' ? encoder.encode(c) : c;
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

  constructor(
    sb: ProcFs,
    target: (task: Task | null) => string,
    fileTarget: ((task: Task | null) => File | null) | null = null,
  ) {
    super(sb, S_IFLNK | 0o777);
    this.target = target;
    this.fileTarget = fileTarget;
  }

  readlink(task: Task | null): string {
    return this.target(task);
  }

  followToFile(task: Task | null): File | null {
    return this.fileTarget ? this.fileTarget(task) : null;
  }

  open(): File {
    throw new KError(E.LOOP);
  }
}

class ProcDir extends Inode {
  private readonly list: (task: Task | null) => Map<string, () => Inode>;

  constructor(sb: ProcFs, list: (task: Task | null) => Map<string, () => Inode>) {
    super(sb, S_IFDIR | 0o555);
    this.nlink = 2;
    this.list = list;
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
    m.set('version', this.file(() => 'Linux version 6.6.0-linuxkit (linuxkit) #1 SMP WebAssembly\n'));
    m.set('uptime', this.file(() => {
      const up = (Date.now() - k.bootTime) / 1000;
      return `${up.toFixed(2)} ${up.toFixed(2)}\n`;
    }));
    m.set('loadavg', this.file(() => `0.00 0.00 0.00 1/${k.procs.size} ${k.procs.size}\n`));
    m.set('cpuinfo', this.file(() => {
      let s = '';
      for (let i = 0; i < k.platform.cpuCount; i++) {
        s += `processor\t: ${i}\nmodel name\t: WebAssembly virtual CPU\ncpu MHz\t\t: 1000.000\n\n`;
      }
      return s;
    }));
    m.set('meminfo', this.file(() => {
      let used = 0;
      for (const p of k.procs.values()) if (p.memory) used += p.memory.buffer.byteLength;
      const total = 4 * 1024 * 1024;
      const free = Math.max(0, total - Math.floor(used / 1024));
      return (
        `MemTotal:       ${String(total).padStart(8)} kB\n` +
        `MemFree:        ${String(free).padStart(8)} kB\n` +
        `MemAvailable:   ${String(free).padStart(8)} kB\n` +
        'Buffers:               0 kB\nCached:                0 kB\nSwapTotal:             0 kB\nSwapFree:              0 kB\n'
      );
    }));
    m.set('stat', this.file(() => {
      const ticks = Math.floor((Date.now() - k.bootTime) / 10);
      return `cpu  ${ticks} 0 0 0 0 0 0 0 0 0\ncpu0 ${ticks} 0 0 0 0 0 0 0 0 0\nbtime ${Math.floor(k.bootTime / 1000)}\nprocesses ${k.procs.size}\n`;
    }));
    m.set('filesystems', this.file(() => 'nodev\ttmpfs\nnodev\tproc\nnodev\tdevtmpfs\n'));
    m.set('mounts', () => new ProcLink(this, () => 'self/mounts'));
    m.set('sys', () => new ProcDir(this, () => {
      const sys = new Map<string, () => Inode>();
      sys.set('kernel', () => new ProcDir(this, () => {
        const kn = new Map<string, () => Inode>();
        kn.set('hostname', this.file(() => k.hostname + '\n'));
        kn.set('ostype', this.file(() => 'Linux\n'));
        kn.set('osrelease', this.file(() => '6.6.0-linuxkit\n'));
        kn.set('pid_max', this.file(() => '4194304\n'));
        return kn;
      }));
      return sys;
    }));
    for (const proc of k.procs.values()) {
      if (proc.state === 'dead') continue;
      m.set(String(proc.pid), () => new ProcDir(this, () => this.pidEntries(proc)));
    }
    return m;
  }

  private mountsText(): string {
    return this.k.vfs
      .listMounts()
      .map((mnt) => `${mnt.sb.fstype} ${mnt.path} ${mnt.sb.fstype} rw,relatime 0 0\n`)
      .join('');
  }

  private pidEntries(proc: Process): Map<string, () => Inode> {
    const k = this.k;
    const m = new Map<string, () => Inode>();
    const zero = (strs: string[]): Uint8Array => encoder.encode(strs.map((s) => s + '\0').join(''));
    m.set('cmdline', this.file(() => zero(proc.argv)));
    m.set('environ', this.file(() => zero(proc.env)));
    // Newline-separated environment, read by WALI's libc at startup.
    m.set('environ.wali', this.file(() => proc.env.map((e) => e + '\n').join(''), true));
    m.set('comm', this.file(() => proc.comm + '\n'));
    m.set('exe', () => new ProcLink(this, () => proc.exe));
    m.set('cwd', () => new ProcLink(this, () => pathToString(proc.fs.cwd)));
    m.set('root', () => new ProcLink(this, () => pathToString(proc.fs.root)));
    m.set('mounts', this.file(() => this.mountsText()));
    m.set('maps', this.file(() => ''));
    m.set('stat', this.file(() => {
      const state = proc.state === 'zombie' ? 'Z' : proc.stopped ? 'T' : 'R';
      const ppid = proc.parent ? proc.parent.pid : 1;
      const tty = proc.ctty ? (136 << 8) | proc.ctty.index : 0;
      const tpgid = proc.ctty ? proc.ctty.fgPgid : -1;
      const start = Math.floor((proc.startTime - k.bootTime) / 10);
      const vsize = proc.memory ? proc.memory.buffer.byteLength : 0;
      const rss = proc.mm ? Math.floor((proc.mm.base + proc.mm.mappedBytes) / 4096) : 0;
      const fields = [
        proc.pid, `(${proc.comm})`, state, ppid, proc.pgid, proc.sid, tty, tpgid,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 20, 0, proc.threads.size, 0, start, vsize, rss,
      ];
      while (fields.length < 52) fields.push(0);
      return fields.join(' ') + '\n';
    }));
    m.set('statm', this.file(() => {
      const pages = proc.memory ? Math.floor(proc.memory.buffer.byteLength / 4096) : 0;
      return `${pages} ${pages} 0 0 0 ${pages} 0\n`;
    }));
    m.set('status', this.file(() => {
      const c = proc.cred;
      const kb = proc.memory ? Math.floor(proc.memory.buffer.byteLength / 1024) : 0;
      return (
        `Name:\t${proc.comm}\n` +
        `State:\t${proc.state === 'zombie' ? 'Z (zombie)' : proc.stopped ? 'T (stopped)' : 'R (running)'}\n` +
        `Tgid:\t${proc.pid}\nPid:\t${proc.pid}\nPPid:\t${proc.parent ? proc.parent.pid : 1}\n` +
        `Uid:\t${c.uid}\t${c.euid}\t${c.suid}\t${c.euid}\n` +
        `Gid:\t${c.gid}\t${c.egid}\t${c.sgid}\t${c.egid}\n` +
        `VmSize:\t${kb} kB\nVmRSS:\t${kb} kB\nThreads:\t${proc.threads.size}\n`
      );
    }));
    m.set('fd', () => new ProcDir(this, () => {
      const fds = new Map<string, () => Inode>();
      for (const [fd, entry] of proc.fds.entries()) {
        const file = entry.file;
        fds.set(String(fd), () => new ProcLink(this, () => file.describe(), () => file));
      }
      return fds;
    }));
    m.set('task', () => new ProcDir(this, () => {
      const tasks = new Map<string, () => Inode>();
      for (const tid of proc.threads.keys()) {
        tasks.set(String(tid), () => new ProcDir(this, () => this.pidEntries(proc)));
      }
      return tasks;
    }));
    return m;
  }
}
