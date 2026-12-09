// Process management syscalls.

import * as A from '../../shared/abi.ts';
import { hostNow } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { NO_REPLY, type Kernel } from '../kernel.ts';
import { memInfo } from '../meminfo.ts';
import type { Cred, Process, Task } from '../task.ts';
import { SI_TKILL, SI_USER, type SigInfo } from '../siginfo.ts';
import { sleepOn } from '../wait.ts';

const NO_RUSAGE: KValue = { utime: 0, stime: 0, maxrss: 0 };

/** Whether `task` may signal `target` (kill(2) and pidfd_send_signal(2)). */
export function mayKill(task: Task, target: Process): boolean {
  const c = task.proc.cred;
  const t = target.cred;
  return c.euid === 0 || c.uid === t.uid || c.euid === t.uid || c.uid === t.suid || c.euid === t.suid;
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
          const rusage = k.acct.ofChild(c);
          if (!(options & A.WNOWAIT)) k.reap(c);
          return { pid: c.pid, status, rusage };
        }
        if (options & A.WUNTRACED && c.stopReport !== null) {
          const status = A.wstatusStopped(c.stopReport);
          if (!(options & A.WNOWAIT)) c.stopReport = null;
          return { pid: c.pid, status, rusage: NO_RUSAGE };
        }
        if (options & A.WCONTINUED && c.continuedReport) {
          if (!(options & A.WNOWAIT)) c.continuedReport = false;
          return { pid: c.pid, status: A.WSTATUS_CONTINUED, rusage: NO_RUSAGE };
        }
      }
      if (candidates === 0) throw new KError(E.CHILD);
      if (options & A.WNOHANG) return { pid: 0, status: 0, rusage: NO_RUSAGE };
      await sleepOn(task, proc.childWait);
    }
  };

  h[K.kill] = (
    task,
    pid: number,
    sig: number,
    queue?: { code: number; errno?: number; pid?: number; uid?: number; value?: bigint },
  ) => {
    const self = task.proc;
    if (queue) {
      const code = queue.code | 0;
      // Linux do_rt_sigqueueinfo: reject spoofed si_code (kernel/user/tkill) to another task before valid_signal/find.
      if (pid !== task.tid && (code >= 0 || code === SI_TKILL)) throw new KError(E.PERM);
      if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
      if (pid <= 0) throw new KError(E.SRCH);
      const target = k.findProcess(pid);
      if (!mayKill(task, target)) throw new KError(E.PERM);
      if (sig !== 0) {
        const info: SigInfo = {
          signo: sig,
          errno: queue.errno ? queue.errno | 0 : 0,
          code,
          pid: queue.pid !== undefined ? queue.pid | 0 : 0,
          uid: queue.uid !== undefined ? queue.uid >>> 0 : 0,
          value: queue.value !== undefined ? BigInt.asUintN(64, queue.value) : 0n,
        };
        if (!k.sendSignal(target, sig, undefined, info, false)) throw new KError(E.AGAIN);
      }
      if (self.state !== 'running') return NO_REPLY;
      return 0;
    }
    if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    let targets: Process[];
    if (pid > 0) targets = [k.findProcess(pid)];
    else if (pid === -1) targets = [...k.procs.values()].filter((p) => p !== self && p !== k.init && p.state === 'running');
    else {
      const pgid = pid === 0 ? self.pgid : -pid;
      targets = [...k.procs.values()].filter((p) => p.pgid === pgid && p.state !== 'dead');
    }
    if (targets.length === 0) throw new KError(E.SRCH);
    let delivered = 0;
    const info: SigInfo = { signo: sig, code: SI_USER, pid: self.pid, uid: self.cred.uid };
    for (const t of targets) {
      if (!mayKill(task, t)) continue;
      delivered++;
      if (sig !== 0) k.sendSignal(t, sig, undefined, info);
    }
    if (delivered === 0) throw new KError(E.PERM);
    // Killing ourselves with a fatal signal means there is nobody to answer.
    if (self.state !== 'running') return NO_REPLY;
    return 0;
  };

  h[K.tkill] = (
    task,
    tid: number,
    sig: number,
    tgid?: number,
    extra?: { code: number; errno?: number; pid?: number; uid?: number; value?: bigint; addr?: bigint; fault?: boolean },
  ) => {
    if (tid <= 0 || (tgid !== undefined && tgid <= 0)) throw new KError(E.INVAL);
    // Linux do_rt_tgsigqueueinfo: reject spoofed si_code to any other thread (even within the same process) before lookup.
    if (extra && !extra.fault && tid !== task.tid && ((extra.code | 0) >= 0 || (extra.code | 0) === SI_TKILL)) {
      throw new KError(E.PERM);
    }
    if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    const target = k.tasks.get(tid);
    if (!target || (tgid !== undefined && target.proc.pid !== tgid)) throw new KError(E.SRCH);
    if (extra?.fault && target !== task) throw new KError(E.PERM);
    if (!extra?.fault && !mayKill(task, target.proc)) throw new KError(E.PERM);
    if (sig !== 0) {
      const info: SigInfo = extra?.fault
        ? { signo: sig, code: extra.code | 0, addr: extra.addr }
        : extra
          ? {
              signo: sig,
              errno: extra.errno ? extra.errno | 0 : 0,
              code: extra.code | 0,
              pid: extra.pid !== undefined ? extra.pid | 0 : 0,
              uid: extra.uid !== undefined ? extra.uid >>> 0 : 0,
              value: extra.value !== undefined ? BigInt.asUintN(64, extra.value) : 0n,
            }
          : { signo: sig, code: SI_TKILL, pid: task.proc.pid, uid: task.proc.cred.uid };
      const queued = Boolean(extra && !extra.fault);
      if (!k.sendSignalToTask(target, sig, info, !queued) && queued) throw new KError(E.AGAIN);
    }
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

  h[K.execve] = (task, path: string, argv: string[], env: string[], dirfd?: number, flags?: number) => {
    return k.exec(task, path, argv, env, dirfd, flags);
  };

  h[K.fork] = (task, state: KValue) => {
    return k.fork(task, state);
  };

  h[K.thread_spawn] = (task, fn: number, arg: number, state?: KValue, parentTid?: number) => {
    // A WASI program's thread is a new instance of its module, which writes the module's active data segments
    // over what the program has made of them since (a toolchain for wasi-threads makes them passive).
    const image = task.proc.image;
    if (image?.descriptor.abi === 'wasi' && image.info.hasActiveData) {
      k.platform.log('warn', `${task.proc.comm}[${task.proc.pid}]: no threads for a WASI module with active data segments`);
      return -E.OPNOTSUPP;
    }
    return k.spawnThread(task, fn, arg, null, state, parentTid);
  };

  h[K.set_tid_address] = (task, addr: number) => {
    task.clearChildTid = addr >>> 0;
    return task.tid;
  };

  h[K.prlimit] = (task, pid: number, resource: number, newCur: bigint | null, newMax: bigint | null) => {
    const next = newCur !== null && newMax !== null ? { cur: newCur, max: newMax } : null;
    return k.limits.prlimit(task, pid, resource, next) as unknown as KValue;
  };

  h[K.memory_held] = (task, bytes: number) => {
    k.limits.holdExtra(task.proc, bytes);
    return 0;
  };

  /** RUSAGE_SELF, RUSAGE_THREAD, RUSAGE_CHILDREN: { utime, stime } in ms, maxrss in bytes (acct.ts). */
  h[K.getrusage] = (task, who: number, cpuClock?: number) => {
    if (cpuClock !== undefined) {
      const ms = k.acct.cpuClock(task, cpuClock);
      if (ms === null) throw new KError(E.INVAL);
      return { utime: ms, stime: 0, maxrss: 0 };
    }
    if (who !== A.RUSAGE_SELF && who !== A.RUSAGE_THREAD && who !== A.RUSAGE_CHILDREN) throw new KError(E.INVAL);
    return k.acct.rusage(task, who);
  };

  h[K.uname] = () => ({
    sysname: 'Linux',
    nodename: k.hostname,
    release: '6.6.0-h5box',
    version: '#1 SMP h5box (WebAssembly)',
    machine: 'wasm32',
    domainname: k.domainname,
  });

  h[K.sysinfo] = () => {
    const mem = memInfo(k);
    return {
      uptime: Math.floor((hostNow() - k.bootTime) / 1000),
      totalram: mem.total,
      freeram: mem.free,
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

  h[K.setids] = (task, kind: string, r: number, e: number, s: number) => {
    setIds(task.proc.cred, kind, r, e, s);
    return 0;
  };

  h[K.getgroups] = (task) => task.proc.cred.groups;

  h[K.setgroups] = (task, groups: number[]) => {
    if (task.proc.cred.euid !== 0) throw new KError(E.PERM);
    task.proc.cred.groups = groups.map((g) => g >>> 0);
    return 0;
  };
}

/**
 * Sets the ids `kind` sets (setuid, setreuid, setresuid, setgid, setregid, setresgid; -1 leaves an id as it is), by
 * the rules of that call, or fails with EPERM where they do not allow it.
 */
export function setIds(c: Cred, kind: string, r: number, e: number, s: number): void {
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
}
