// pidfd_open(2) and pidfd_send_signal(2); waitid(P_PIDFD) is in waitid.ts.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { NO_REPLY, type Kernel } from '../kernel.ts';
import { PidFile, pidfdProcess } from '../pidfd.ts';
import { SI_TKILL, SI_USER, type SigInfo } from '../siginfo.ts';
import { mayKill } from './process.ts';

export function installPidfdSyscalls(k: Kernel): void {
  const h = k.handlers;

  // The process must be a thread group leader (a number in the process table): PIDFD_THREAD, which names a thread, is not
  // supported. The descriptor is close-on-exec.
  h[K.pidfd_open] = (task, pid: number, flags: number) => {
    if (flags & ~A.O_NONBLOCK) throw new KError(E.INVAL);
    if (pid <= 0) throw new KError(E.INVAL);
    const file = new PidFile(k.findProcess(pid), flags);
    try {
      return task.proc.fds.alloc(file, true);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
  };

  // `queue` holds the siginfo_t fields the caller passed, or null for none (then the signal comes from kill()).
  // A signal that is not from the caller's own process may not claim to come from user space with a queued value.
  h[K.pidfd_send_signal] = (
    task,
    fd: number,
    sig: number,
    flags: number,
    queue: { code: number; errno?: number; pid?: number; uid?: number; value?: bigint } | number | null,
    value?: bigint,
  ) => {
    const target = pidfdProcess(task.proc.fds.get(fd));
    if (!target) throw new KError(E.BADF);
    if (flags & ~(A.PIDFD_SIGNAL_THREAD | A.PIDFD_SIGNAL_THREAD_GROUP | A.PIDFD_SIGNAL_PROCESS_GROUP)) throw new KError(E.INVAL);
    if (flags & (flags - 1)) throw new KError(E.INVAL);
    if (sig < 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    if (target.state === 'dead') throw new KError(E.SRCH);
    const q = typeof queue === 'number' ? { code: queue, value } : queue;
    const code = q === null ? null : q.code | 0;
    // Linux: (the target is not the caller's own process, or it is the whole group) and (si_code >= 0 or SI_TKILL).
    const wholeGroup = (flags & A.PIDFD_SIGNAL_PROCESS_GROUP) !== 0;
    if (code !== null && (target !== task.proc || wholeGroup) && (code >= 0 || code === SI_TKILL)) throw new KError(E.PERM);
    const fallback = q === null;
    const info: SigInfo =
      q === null
        ? { signo: sig, code: SI_USER, pid: task.proc.pid, uid: task.proc.cred.uid }
        : {
            signo: sig,
            errno: q.errno ? q.errno | 0 : 0,
            code: code!,
            pid: q.pid !== undefined ? q.pid | 0 : 0,
            uid: q.uid !== undefined ? q.uid >>> 0 : 0,
            value: q.value !== undefined ? BigInt.asUintN(64, q.value) : 0n,
          };
    if (wholeGroup) {
      // The descriptor's pid is the id of the group: it works for a process that leads one.
      if (![...k.procs.values()].some((p) => p.pgid === target.pid && p.state !== 'dead')) throw new KError(E.SRCH);
      const group = [...k.procs.values()].filter((p) => p.pgid === target.pid && p.state === 'running');
      let allowed = 0;
      for (const p of group) {
        if (!mayKill(task, p)) continue;
        allowed++;
        if (sig !== 0 && !k.sendSignal(p, sig, undefined, info, fallback) && !fallback) throw new KError(E.AGAIN);
      }
      if (group.length > 0 && allowed === 0) throw new KError(E.PERM);
    } else {
      if (!mayKill(task, target)) throw new KError(E.PERM);
      if (flags & A.PIDFD_SIGNAL_THREAD) {
        const leader = target.threads.get(target.pid);
        if (!leader) throw new KError(E.SRCH);
        if (sig !== 0 && !k.sendSignalToTask(leader, sig, info, fallback) && !fallback) throw new KError(E.AGAIN);
      } else if (sig !== 0) {
        if (!k.sendSignal(target, sig, undefined, info, fallback) && !fallback) throw new KError(E.AGAIN);
      }
    }
    // Signalling ourselves with a fatal signal means there is nobody to answer.
    return task.proc.state === 'running' ? 0 : NO_REPLY;
  };
}
