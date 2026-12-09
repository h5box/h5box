// System administration syscalls: host and domain name, setting the clock,
// the kernel log (syslog), scheduling policy, affinity and nice values, and the calls a
// box cannot honour (reboot, swap, process accounting, pivot_root,
// namespaces), which fail the way a Linux kernel without the feature does.

import * as A from '../../shared/abi.ts';
import { MAX_IO_BYTES } from '../../shared/channel.ts';
import { utf8Encode, type KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { makedev } from '../devices.ts';
import type { Kernel } from '../kernel.ts';
import { KERN_ERR, LOG_BUF_LEN } from '../klog.ts';
import type { Process, Task } from '../task.ts';

/** /dev/kmsg's device number (char 1:11). */
const DEV_KMSG = makedev(1, 11);
/** __NEW_UTS_LEN: longest host or domain name. */
const UTS_LEN = 64;

/** Scheduling state of a thread. There is one class of policies: SCHED_OTHER and its relatives. */
interface SchedState {
  policy: number;
  resetOnFork: boolean;
  /** Allowed CPUs, one bit each. */
  affinity: bigint;
}

/** Policies a thread may switch to: the normal ones, which all share one class here. */
const NORMAL_POLICIES = [A.SCHED_OTHER, A.SCHED_BATCH, A.SCHED_IDLE];
const PRIO_PROCESS = 0;
const PRIO_PGRP = 1;
const PRIO_USER = 2;
/** What sched_rr_get_interval() reports: the slice of the one class (ms). */
const TIME_SLICE_MS = 4;

const LINUX_REBOOT_MAGIC1 = 0xfee1dead;
const LINUX_REBOOT_MAGIC2 = [672274793, 85072278, 369367448, 537993216];
const REBOOT_CAD_ON = 0x89abcdef;
const REBOOT_CAD_OFF = 0;
const REBOOT_CMDS = [0x01234567, 0xcdef0123, 0x4321fedc, 0xa1b2c3d4, 0xd000fce2, 0x45584543];

// unshare(2)
const CLONE_VM = 0x100;
const CLONE_FS = 0x200;
const CLONE_FILES = 0x400;
const CLONE_SIGHAND = 0x800;
const CLONE_THREAD = 0x10000;
const CLONE_SYSVSEM = 0x40000;
const CLONE_NEWUSER = 0x10000000;
const CLONE_NEWNS_ALL = 0x80 | 0x20000 | 0x02000000 | 0x04000000 | 0x08000000 | CLONE_NEWUSER | 0x20000000 | 0x40000000;
const CLONE_SHARING = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM;

function utf8Length(s: string): number {
  return utf8Encode(s).byteLength;
}

export function installAdminSyscalls(k: Kernel): void {
  const h = k.handlers;
  const vfs = k.vfs;

  const requireRoot = (task: Task): void => {
    if (task.proc.cred.euid !== 0) throw new KError(E.PERM);
  };

  // --- names and the clock ------------------------------------------------------------

  h[K.sethostname] = (task, name: string, len: number) => {
    requireRoot(task);
    if (len < 0 || len > UTS_LEN || utf8Length(name) > UTS_LEN) throw new KError(E.INVAL);
    k.hostname = name;
    return 0;
  };

  h[K.setdomainname] = (task, name: string, len: number) => {
    requireRoot(task);
    if (len < 0 || len > UTS_LEN || utf8Length(name) > UTS_LEN) throw new KError(E.INVAL);
    k.domainname = name;
    return 0;
  };

  // `ms` is the new time in ms since the epoch; only CLOCK_REALTIME can be set.
  h[K.clock_settime] = (task, clockid: number, ms: number) => {
    if (clockid !== A.CLOCK_REALTIME) throw new KError(E.INVAL);
    requireRoot(task);
    k.clock.set(ms);
    return 0;
  };

  // --- the kernel log -------------------------------------------------------------------

  k.devfs.root.mknod('kmsg', A.S_IFCHR | 0o644, DEV_KMSG, k.hostCred);
  k.devices.set(DEV_KMSG, (_inode, flags) => k.klog.openKmsg(flags));

  let savedConsoleLevel = 0;
  h[K.syslog] = async (task, type: number, len: number) => {
    const klog = k.klog;
    // dmesg_restrict = 0: anyone may read the whole log and ask for its size.
    if (type !== A.SYSLOG_ACTION_READ_ALL && type !== A.SYSLOG_ACTION_SIZE_BUFFER) requireRoot(task);
    switch (type) {
      case A.SYSLOG_ACTION_CLOSE:
      case A.SYSLOG_ACTION_OPEN:
        return 0;
      case A.SYSLOG_ACTION_READ:
        if (len < 0) throw new KError(E.INVAL);
        if (len === 0) return 0;
        return await klog.read(task, Math.min(len, MAX_IO_BYTES), false);
      case A.SYSLOG_ACTION_READ_ALL:
      case A.SYSLOG_ACTION_READ_CLEAR:
        if (len < 0) throw new KError(E.INVAL);
        return klog.readAll(Math.min(len, MAX_IO_BYTES), type === A.SYSLOG_ACTION_READ_CLEAR);
      case A.SYSLOG_ACTION_CLEAR:
        klog.clear();
        return 0;
      case A.SYSLOG_ACTION_CONSOLE_OFF:
        if (!savedConsoleLevel) savedConsoleLevel = klog.consoleLevel;
        klog.consoleLevel = 1;
        return 0;
      case A.SYSLOG_ACTION_CONSOLE_ON:
        if (savedConsoleLevel) klog.consoleLevel = savedConsoleLevel;
        savedConsoleLevel = 0;
        return 0;
      case A.SYSLOG_ACTION_CONSOLE_LEVEL:
        if (len < 1 || len > 8) throw new KError(E.INVAL);
        klog.consoleLevel = Math.max(len, 1);
        savedConsoleLevel = 0;
        return 0;
      case A.SYSLOG_ACTION_SIZE_UNREAD:
        return klog.unreadBytes();
      case A.SYSLOG_ACTION_SIZE_BUFFER:
        return LOG_BUF_LEN;
      default:
        throw new KError(E.INVAL);
    }
  };

  // --- scheduling -------------------------------------------------------------------------

  const sched = new WeakMap<Task | Process, SchedState>();
  const online = (): bigint => (1n << BigInt(Math.max(1, Math.min(64, k.platform.cpuCount)))) - 1n;
  const stateOf = (t: Task | Process): SchedState => {
    let s = sched.get(t);
    if (!s) sched.set(t, (s = { policy: A.SCHED_OTHER, resetOnFork: false, affinity: online() }));
    return s;
  };
  // A child keeps its parent's nice value, policy and CPUs (unless SCHED_RESET_ON_FORK says otherwise).
  k.forkHooks.push((parent, child) => {
    child.proc.nice = parent.proc.nice;
    const s = sched.get(parent);
    if (!s) return;
    sched.set(child, { policy: s.resetOnFork ? A.SCHED_OTHER : s.policy, resetOnFork: false, affinity: s.affinity });
  });

  const targetTask = (task: Task, pid: number, modify: boolean, negEsrch = false): Task | Process => {
    if (pid < 0) throw new KError(negEsrch ? E.SRCH : E.INVAL);
    // Process 1 (init) is synthetic and has no Task; its scheduling state is kept on the Process itself.
    const t: Task | Process | undefined = pid === 0 ? task : (k.tasks.get(pid) ?? (pid === k.init.pid ? k.init : undefined));
    if (!t) throw new KError(E.SRCH);
    if (modify) {
      const c = task.proc.cred;
      const o = ('proc' in t ? t.proc : t).cred;
      if (c.euid !== 0 && c.euid !== o.uid && c.euid !== o.euid) throw new KError(E.PERM);
    }
    return t;
  };

  /** Checks a policy and priority pair; a real-time policy would need a class this kernel does not have. */
  const checkPolicy = (policy: number, priority: number): void => {
    if (NORMAL_POLICIES.includes(policy)) {
      if (priority !== 0) throw new KError(E.INVAL);
      return;
    }
    if (policy === A.SCHED_FIFO || policy === A.SCHED_RR) {
      if (priority < 1 || priority > 99) throw new KError(E.INVAL);
      throw new KError(E.PERM);
    }
    throw new KError(E.INVAL);
  };

  // op: getscheduler | setscheduler | getparam | setparam | getaffinity | setaffinity | rr_interval
  h[K.sched] = (task, op: string, pid: number, a: KValue, b: KValue) => {
    switch (op) {
      case 'getscheduler': {
        const s = stateOf(targetTask(task, pid, false));
        return s.policy | (s.resetOnFork ? A.SCHED_RESET_ON_FORK : 0);
      }
      case 'getparam':
        targetTask(task, pid, false);
        return 0;
      case 'setscheduler': {
        const raw = Number(a);
        const policy = raw & ~A.SCHED_RESET_ON_FORK;
        checkPolicy(policy, Number(b));
        const s = stateOf(targetTask(task, pid, true));
        s.policy = policy;
        s.resetOnFork = (raw & A.SCHED_RESET_ON_FORK) !== 0;
        return 0;
      }
      case 'setparam': {
        const s = stateOf(targetTask(task, pid, true));
        checkPolicy(s.policy, Number(a));
        return 0;
      }
      case 'getaffinity':
        return stateOf(targetTask(task, pid, false, true)).affinity & online();
      case 'setaffinity': {
        const mask = BigInt.asUintN(64, a as bigint) & online();
        if (mask === 0n) throw new KError(E.INVAL);
        stateOf(targetTask(task, pid, true, true)).affinity = mask;
        return 0;
      }
      case 'rr_interval':
        targetTask(task, pid, false);
        return TIME_SLICE_MS;
      default:
        throw new KError(E.INVAL);
    }
  };

  // --- nice values (getpriority, setpriority) -------------------------------------------------

  const priorityTargets = (task: Task, which: number, who: number): Process[] => {
    const self = task.proc;
    const running = (p: Process | undefined): p is Process => !!p && p.state === 'running';
    let list: Process[];
    if (which === PRIO_PROCESS) {
      const p = who === 0 ? self : (k.procs.get(who) ?? k.tasks.get(who)?.proc);
      list = running(p) ? [p] : [];
    } else if (which === PRIO_PGRP) {
      const pgid = who === 0 ? self.pgid : who;
      list = [...k.procs.values()].filter((p) => running(p) && p.pgid === pgid);
    } else if (which === PRIO_USER) {
      const uid = who === 0 ? self.cred.uid : who;
      list = [...k.procs.values()].filter((p) => running(p) && p.cred.uid === uid);
    } else {
      throw new KError(E.INVAL);
    }
    if (list.length === 0) throw new KError(E.SRCH);
    return list;
  };

  // 'get' returns 20 - nice of the most favoured target, as the raw syscall does.
  h[K.priority] = (task, op: string, which: number, who: number, value: number) => {
    const targets = priorityTargets(task, which, who);
    if (op === 'get') return 20 - Math.min(...targets.map((p) => p.nice));
    const nice = Math.max(-20, Math.min(19, value | 0));
    const c = task.proc.cred;
    for (const p of targets) {
      if (c.euid !== 0 && c.euid !== p.cred.uid && c.euid !== p.cred.euid) throw new KError(E.PERM);
      if (nice < p.nice && c.euid !== 0) throw new KError(E.ACCES);
    }
    for (const p of targets) p.nice = nice;
    return 0;
  };

  // --- what a box cannot do ------------------------------------------------------------------

  h[K.reboot] = (task, magic1: number, magic2: number, cmd: number) => {
    requireRoot(task);
    if (magic1 >>> 0 !== LINUX_REBOOT_MAGIC1 || !LINUX_REBOOT_MAGIC2.includes(magic2)) throw new KError(E.INVAL);
    cmd >>>= 0;
    if (cmd === REBOOT_CAD_ON || cmd === REBOOT_CAD_OFF) return 0;
    // The box cannot restart or power itself off from the inside.
    if (REBOOT_CMDS.includes(cmd)) throw new KError(E.PERM);
    throw new KError(E.INVAL);
  };

  /** Resolves the file a swap call names; only regular files and block devices could hold swap. */
  const swapFile = (task: Task, path: string): void => {
    const inode = vfs.resolveInode(task.proc.fs, task.proc.fs.cwd, path, true, task);
    const fmt = inode.mode & A.S_IFMT;
    if (fmt !== A.S_IFREG && fmt !== A.S_IFBLK) throw new KError(E.INVAL);
  };

  h[K.swapon] = (task, path: string) => {
    requireRoot(task);
    swapFile(task, path);
    // Every filesystem is in memory, and swap cannot live on one (as on tmpfs).
    k.klog.log(KERN_ERR, 'swapon: swapfile has holes');
    throw new KError(E.INVAL);
  };

  h[K.swapoff] = (task, path: string) => {
    requireRoot(task);
    vfs.resolveInode(task.proc.fs, task.proc.fs.cwd, path, true, task);
    // Nothing is ever swapped on.
    throw new KError(E.INVAL);
  };

  h[K.acct] = (task, path: string | null) => {
    requireRoot(task);
    if (path === null) return 0;
    const inode = vfs.resolveInode(task.proc.fs, task.proc.fs.cwd, path, true, task);
    if (!inode.isRegular) throw new KError(E.ACCES);
    // Process accounting is not available in a box.
    throw new KError(E.PERM);
  };

  h[K.pivot_root] = (task, newRoot: string, putOld: string) => {
    requireRoot(task);
    const fs = task.proc.fs;
    const at = vfs.walk(fs, fs.cwd, newRoot, true, task).path;
    const old = vfs.walk(fs, fs.cwd, putOld, true, task).path;
    if (!at[at.length - 1].inode.isDir || !old[old.length - 1].inode.isDir) throw new KError(E.NOTDIR);
    // The root is the initial rootfs, which cannot be pivoted away (as with an initramfs).
    throw new KError(E.INVAL);
  };

  h[K.unshare] = (task, flags: number) => {
    flags >>>= 0;
    if (flags & ~(CLONE_SHARING | CLONE_NEWNS_ALL)) throw new KError(E.INVAL);
    if (flags & CLONE_NEWNS_ALL) {
      if (flags & CLONE_NEWNS_ALL & ~CLONE_NEWUSER) requireRoot(task);
      // A kernel built without namespaces.
      throw new KError(E.INVAL);
    }
    // Unsharing what nothing else shares is a no-op; threads share everything here.
    if (flags && task.proc.threads.size > 1) throw new KError(E.INVAL);
    return 0;
  };

  h[K.setns] = (task, fd: number) => {
    task.proc.fds.get(fd);
    // No file refers to a namespace.
    throw new KError(E.INVAL);
  };
}
