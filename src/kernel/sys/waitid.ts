// waitid(2): waits for a child as wait4 does, but the caller chooses which
// changes count (WEXITED, WSTOPPED, WCONTINUED; WNOWAIT leaves the child
// waitable) and gets them as the fields of a siginfo_t.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
import { sleepOn } from '../wait.ts';

/** idtype_t. P_PIDFD (3) is not supported: there are no pidfds. */
const P_ALL = 0;
const P_PID = 1;
const P_PGID = 2;
/** The options of waitid besides WNOHANG, WNOWAIT and WCONTINUED (WSTOPPED is WUNTRACED). */
const WEXITED = 4;
/** si_code of a SIGCHLD siginfo_t. */
const CLD_EXITED = 1;
const CLD_KILLED = 2;
const CLD_DUMPED = 3;
const CLD_STOPPED = 5;
const CLD_CONTINUED = 6;

export function installWaitidSyscall(k: Kernel): void {
  // Returns { pid, uid, code, status } (si_pid, si_uid, si_code, si_status); with
  // WNOHANG and no child to report, pid is 0.
  k.handlers[K.waitid] = async (task, idtype: number, id: number, options: number) => {
    const proc = task.proc;
    if (idtype !== P_ALL && idtype !== P_PID && idtype !== P_PGID) throw new KError(E.INVAL);
    if (!(options & (WEXITED | A.WUNTRACED | A.WCONTINUED))) throw new KError(E.INVAL);
    const keep = (options & A.WNOWAIT) !== 0;
    // P_PGID 0: the caller's process group (Linux 5.4).
    const pgid = idtype === P_PGID && id === 0 ? proc.pgid : id;
    for (;;) {
      let candidates = 0;
      for (const c of proc.children) {
        if (idtype === P_PID && c.pid !== id) continue;
        if (idtype === P_PGID && c.pgid !== pgid) continue;
        candidates++;
        const uid = c.cred.uid;
        if (options & WEXITED && c.state === 'zombie') {
          // The wait status: an exit code in bits 8-15, or a signal in bits 0-6 and core in bit 7.
          const status = c.exitStatus;
          const rusage = k.acct.ofChild(c);
          if (!keep) k.reap(c);
          if ((status & 0x7f) === 0) return { pid: c.pid, uid, code: CLD_EXITED, status: (status >> 8) & 0xff, rusage };
          return { pid: c.pid, uid, code: status & 0x80 ? CLD_DUMPED : CLD_KILLED, status: status & 0x7f, rusage };
        }
        if (options & A.WUNTRACED && c.stopReport !== null) {
          const sig = c.stopReport;
          if (!keep) c.stopReport = null;
          return { pid: c.pid, uid, code: CLD_STOPPED, status: sig };
        }
        if (options & A.WCONTINUED && c.continuedReport) {
          if (!keep) c.continuedReport = false;
          return { pid: c.pid, uid, code: CLD_CONTINUED, status: A.SIG.CONT };
        }
      }
      if (candidates === 0) throw new KError(E.CHILD);
      if (options & A.WNOHANG) return { pid: 0, uid: 0, code: 0, status: 0 };
      await sleepOn(task, proc.childWait);
    }
  };
}
