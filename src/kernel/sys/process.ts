// Process management syscalls.

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { NO_REPLY, type Kernel } from '../kernel.ts';
import type { Process, Task } from '../task.ts';
import { sleepOn } from '../wait.ts';

const DEFAULT_LIMITS: Record<number, [bigint, bigint]> = {
  [A.RLIMIT_STACK]: [8n << 20n, A.RLIM_INFINITY],
  [A.RLIMIT_NOFILE]: [1024n, 4096n],
  [A.RLIMIT_NPROC]: [4096n, 4096n],
  [A.RLIMIT_CORE]: [0n, A.RLIM_INFINITY],
};

function zeroRusage(): KValue {
  return { utime: 0, stime: 0, maxrss: 0 };
}

export function installProcessSyscalls(k: Kernel): void {
  const h = k.handlers;

  h[K.getids] = (task) => {
    const p = task.proc;
    const c = p.cred;
    return {
      pid: p.pid,
      tid: task.tid,
      ppid: p.parent ? p.parent.pid : 0,
      pgid: p.pgid,
      sid: p.sid,
      uid: c.uid,
      euid: c.euid,
      suid: c.suid,
      gid: c.gid,
      egid: c.egid,
      sgid: c.sgid,
    };
  };

  h[K.exit] = (task, code: number) => {
    k.exitThread(task, code);
    return NO_REPLY;
  };

  h[K.exit_group] = (task, code: number) => {
    k.exitProcess(task.proc, A.wstatusExited(code));
    return NO_REPLY;
  };

  h[K.wait4] = async (task, pid: number, options: number) => {
    const proc = task.proc;
    for (;;) {
      let candidates = 0;
      for (const c of proc.children) {
        if (pid > 0 && c.pid !== pid) continue;
        if (pid === 0 && c.pgid !== proc.pgid) continue;
        if (pid < -1 && c.pgid !== -pid) continue;
        candidates++;
        if (c.state === 'zombie') {
          const status = c.exitStatus;
          if (!(options & A.WNOWAIT)) k.reap(c);
          return { pid: c.pid, status, rusage: zeroRusage() };
        }
        if (options & A.WUNTRACED && c.stopReport !== null) {
          const status = A.wstatusStopped(c.stopReport);
          if (!(options & A.WNOWAIT)) c.stopReport = null;
          return { pid: c.pid, status, rusage: zeroRusage() };
        }
        if (options & A.WCONTINUED && c.continuedReport) {
          if (!(options & A.WNOWAIT)) c.continuedReport = false;
          return { pid: c.pid, status: A.WSTATUS_CONTINUED, rusage: zeroRusage() };
        }
      }
      if (candidates === 0) throw new KError(E.CHILD);
      if (options & A.WNOHANG) return { pid: 0, status: 0, rusage: zeroRusage() };
      await sleepOn(task, proc.childWait);
    }
  };

  const mayKill = (task: Task, target: Process): boolean => {
    const c = task.proc.cred;
    const t = target.cred;
    return c.euid === 0 || c.uid === t.uid || c.euid === t.uid || c.uid === t.suid || c.euid === t.suid;
  };

  h[K.kill] = (task, pid: number, sig: number) => {
    if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    const self = task.proc;
    let targets: Process[];
    if (pid > 0) targets = [k.findProcess(pid)];
    else if (pid === -1) targets = [...k.procs.values()].filter((p) => p !== self && p !== k.init && p.state === 'running');
    else {
      const pgid = pid === 0 ? self.pgid : -pid;
      targets = [...k.procs.values()].filter((p) => p.pgid === pgid && p.state !== 'dead');
    }
    if (targets.length === 0) throw new KError(E.SRCH);
    let delivered = 0;
    for (const t of targets) {
      if (!mayKill(task, t)) continue;
      delivered++;
      if (sig !== 0) k.sendSignal(t, sig);
    }
    if (delivered === 0) throw new KError(E.PERM);
    // Killing ourselves with a fatal signal means there is nobody to answer.
    if (self.state !== 'running') return NO_REPLY;
    return 0;
  };

  h[K.tkill] = (task, tid: number, sig: number) => {
    if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    const target = k.tasks.get(tid);
    if (!target) throw new KError(E.SRCH);
    if (sig !== 0) k.sendSignalToTask(target, sig);
    if (task.proc.state !== 'running' || task.exited) return NO_REPLY;
    return 0;
  };

  h[K.setpgid] = (task, pid: number, pgid: number) => {
    const self = task.proc;
    const target = pid === 0 ? self : k.findProcess(pid);
    if (target !== self && target.parent !== self) throw new KError(E.SRCH);
    if (target.sid !== self.sid) throw new KError(E.PERM);
    if (target.sid === target.pid) throw new KError(E.PERM); // session leader
    if (pgid < 0) throw new KError(E.INVAL);
    const want = pgid === 0 ? target.pid : pgid;
    if (want !== target.pid) {
      // Joining an existing group: it must be in the same session.
      let found = false;
      for (const p of k.procs.values()) if (p.pgid === want && p.sid === self.sid) found = true;
      if (!found) throw new KError(E.PERM);
    }
    target.pgid = want;
    return 0;
  };

  h[K.getpgid] = (task, pid: number) => {
    return (pid === 0 ? task.proc : k.findProcess(pid)).pgid;
  };

  h[K.getsid] = (task, pid: number) => {
    return (pid === 0 ? task.proc : k.findProcess(pid)).sid;
  };

  h[K.setsid] = (task) => {
    const proc = task.proc;
    for (const p of k.procs.values()) if (p.pgid === proc.pid && p !== proc) throw new KError(E.PERM);
    if (proc.pgid === proc.pid && proc.sid === proc.pid) throw new KError(E.PERM);
    proc.sid = proc.pid;
    proc.pgid = proc.pid;
    proc.ctty = null;
    return proc.sid;
  };

  h[K.execve] = (task, path: string, argv: string[], env: string[]) => {
    return k.exec(task, path, argv, env);
  };

  h[K.fork] = (task, state: KValue) => {
    return k.fork(task, state);
  };

  h[K.thread_spawn] = (task, fn: number, arg: number) => {
    return k.spawnThread(task, fn, arg);
  };

  h[K.set_tid_address] = (task, addr: number) => {
    task.clearChildTid = addr >>> 0;
    return task.tid;
  };

  h[K.prlimit] = (task, pid: number, resource: number, newCur: bigint | null, newMax: bigint | null) => {
    const proc = pid === 0 ? task.proc : k.findProcess(pid);
    const cur = proc.rlimits.get(resource);
    const dflt = DEFAULT_LIMITS[resource] ?? [A.RLIM_INFINITY, A.RLIM_INFINITY];
    const old = { cur: cur ? cur.cur : dflt[0], max: cur ? cur.max : dflt[1] };
    if (newCur !== null && newMax !== null) {
      const c = BigInt.asUintN(64, newCur);
      const m = BigInt.asUintN(64, newMax);
      if (c > m) throw new KError(E.INVAL);
      if (m > old.max && task.proc.cred.euid !== 0) throw new KError(E.PERM);
      proc.rlimits.set(resource, { cur: c, max: m });
      if (resource === A.RLIMIT_NOFILE) proc.fds.limit = Number(c > 1048576n ? 1048576n : c);
    }
    return old;
  };

  h[K.getrusage] = () => zeroRusage();

  h[K.uname] = () => ({
    sysname: 'Linux',
    nodename: k.hostname,
    release: '6.6.0-h5box',
    version: '#1 SMP h5box (WebAssembly)',
    machine: 'wasm32',
    domainname: k.domainname,
  });

  h[K.sysinfo] = () => {
    let used = 0;
    for (const p of k.procs.values()) if (p.memory) used += p.memory.buffer.byteLength;
    const total = 4 * 1024 * 1024 * 1024;
    return {
      uptime: Math.floor((Date.now() - k.bootTime) / 1000),
      totalram: total,
      freeram: Math.max(0, total - used),
      procs: k.procs.size,
    };
  };

  h[K.prctl] = (task, option: number, arg: KValue) => {
    switch (option) {
      case A.PR_SET_NAME:
        task.proc.comm = String(arg).slice(0, 15);
        return 0;
      case A.PR_GET_NAME:
        return task.proc.comm;
      default:
        return 0;
    }
  };

  // setids: -1 leaves a field unchanged. `which` selects the syscall's rules.
  h[K.setids] = (task, kind: string, r: number, e: number, s: number) => {
    const c = task.proc.cred;
    const root = c.euid === 0;
    const isUid = kind.endsWith('uid');
    const cur = isUid ? [c.uid, c.euid, c.suid] : [c.gid, c.egid, c.sgid];
    const allowed = (v: number): boolean => root || v === -1 || cur.includes(v);
    let [nr, ne, ns] = cur;
    if (kind === 'setuid' || kind === 'setgid') {
      if (root) nr = ne = ns = r;
      else if (cur.includes(r)) ne = r;
      else throw new KError(E.PERM);
    } else if (kind === 'setreuid' || kind === 'setregid') {
      if (!allowed(r) || !allowed(e)) throw new KError(E.PERM);
      if (r !== -1) nr = r;
      if (e !== -1) ne = e;
      if (r !== -1 || (e !== -1 && e !== cur[0])) ns = ne;
    } else {
      if (!allowed(r) || !allowed(e) || !allowed(s)) throw new KError(E.PERM);
      if (r !== -1) nr = r;
      if (e !== -1) ne = e;
      if (s !== -1) ns = s;
    }
    if (isUid) {
      c.uid = nr >>> 0;
      c.euid = ne >>> 0;
      c.suid = ns >>> 0;
    } else {
      c.gid = nr >>> 0;
      c.egid = ne >>> 0;
      c.sgid = ns >>> 0;
    }
    return 0;
  };

  h[K.getgroups] = (task) => task.proc.cred.groups;

  h[K.setgroups] = (task, groups: number[]) => {
    if (task.proc.cred.euid !== 0) throw new KError(E.PERM);
    task.proc.cred.groups = groups.map((g) => g >>> 0);
    return 0;
  };
}
