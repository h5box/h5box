// Signal syscalls.

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';
import { SignalFile, sigtimedwait } from '../signalfd.ts';
import { clearSigMask } from '../siginfo.ts';
// --- signal poll (begin) ---
import { inheritPollPages } from '../sigpoll.ts';
// --- signal poll (end) ---
import type { Process } from '../task.ts';
import { MAX_TIMER_MS, sleepOn } from '../wait.ts';

const bit = (sig: number): bigint => 1n << BigInt(sig - 1);

export function installSignalSyscalls(k: Kernel): void {
  const h = k.handlers;

  // act: { handler, flags, mask, restorer } or null to only query.
  h[K.sigaction] = (task, sig: number, act: { handler: number; flags: number; mask: bigint; restorer: number } | null) => {
    if (sig <= 0 || sig >= A.NSIG) throw new KError(E.INVAL);
    const proc = task.proc;
    const old = proc.sigactions[sig];
    if (act) {
      if (sig === A.SIG.KILL || sig === A.SIG.STOP) throw new KError(E.INVAL);
      proc.sigactions[sig] = {
        handler: act.handler >>> 0,
        flags: act.flags >>> 0,
        mask: BigInt.asUintN(64, act.mask),
        restorer: act.restorer >>> 0,
      };
      // Setting a signal to "ignore" discards anything already pending.
      if (act.handler === A.SIG_IGN) {
        const b = bit(sig);
        clearSigMask(proc, b);
        for (const t of proc.threads.values()) {
          clearSigMask(t, b);
          k.recalcSignals(t);
        }
      }
    }
    return { handler: old.handler, flags: old.flags, mask: old.mask, restorer: old.restorer };
  };

  h[K.sigprocmask] = (task, how: number, set: bigint | null) => {
    const old = task.sigmask;
    if (set !== null) {
      const s = BigInt.asUintN(64, set);
      let next: bigint;
      if (how === A.SIG_BLOCK) next = old | s;
      else if (how === A.SIG_UNBLOCK) next = old & ~s;
      else if (how === A.SIG_SETMASK) next = s;
      else throw new KError(E.INVAL);
      k.setSigmask(task, next);
    }
    return old;
  };

  h[K.sigpending] = (task) => (task.sigpending | task.proc.sigpending) & task.sigmask;

  h[K.sigsuspend] = async (task, mask: bigint) => {
    const old = task.sigmask;
    k.setSigmask(task, BigInt.asUintN(64, mask));
    task.savedSigmask = old;
    try {
      for (;;) await sleepOn(task, []);
    } catch (err) {
      if (!(err instanceof KError) || err.errno !== E.INTR) {
        task.savedSigmask = null;
        k.setSigmask(task, old);
      }
      throw err;
    }
  };

  h[K.pause] = async (task) => {
    for (;;) await sleepOn(task, []);
  };

  h[K.sigaltstack] = (task, ss: { sp: number; flags: number; size: number } | null) => {
    const old = { ...task.altstack };
    if (ss) task.altstack = { sp: ss.sp >>> 0, flags: ss.flags | 0, size: ss.size >>> 0 };
    return old;
  };

  h[K.sig_take] = (task) => k.takeSignal(task);

  h[K.sig_done] = (task, mask: bigint) => {
    k.setSigmask(task, BigInt.asUintN(64, mask));
    return 0;
  };

  const timerState = (proc: Process): KValue => {
    const t = proc.itimerReal;
    const remaining = t.deadline > 0 ? Math.max(0, t.deadline - performance.now()) : 0;
    return { interval: t.intervalMs, value: remaining };
  };

  const armTimer = (proc: Process, valueMs: number, intervalMs: number): void => {
    const t = proc.itimerReal;
    if (t.timer) clearTimeout(t.timer);
    t.timer = null;
    t.intervalMs = intervalMs;
    if (valueMs <= 0) {
      t.deadline = 0;
      return;
    }
    t.deadline = performance.now() + valueMs;
    const fire = (): void => {
      t.timer = null;
      t.deadline = 0;
      if (proc.state !== 'running') return;
      if (t.intervalMs > 0) armTimer(proc, t.intervalMs, t.intervalMs);
      k.sendSignal(proc, A.SIG.ALRM);
    };
    // In stages: one host timer cannot cover more than MAX_TIMER_MS, and fires at once above it (K31).
    let rest = valueMs;
    const stage = (): void => {
      const step = Math.min(rest, MAX_TIMER_MS);
      rest -= step;
      t.timer = setTimeout(rest > 0 ? stage : fire, step);
    };
    stage();
  };

  // Counted as used: the time since the last tick, which the next one charges to the caller (a deadline from before
  // it would come up to a tick early; Linux adds a tick for the same reason, set_cpu_itimer()).
  const cpuUsed = (proc: Process, which: number): number => {
    const t = k.acct.times(proc);
    return (which === A.ITIMER_VIRTUAL ? t.user : t.user + t.system) + k.acct.uncharged();
  };

  const cpuTimerState = (proc: Process, which: number): KValue => {
    const t = which === A.ITIMER_VIRTUAL ? proc.itimerVirtual : proc.itimerProf;
    const remaining = t.deadline > 0 ? Math.max(0.001, t.deadline - cpuUsed(proc, which)) : 0;
    return { interval: t.intervalMs, value: remaining };
  };

  // Times are in milliseconds. ITIMER_REAL uses a host timer; VIRTUAL and PROF use CPU accounting ticks (acct.ts).
  h[K.setitimer] = (task, which: number, valueMs: number, intervalMs: number) => {
    if (valueMs < 0 || intervalMs < 0) throw new KError(E.INVAL);
    if (which === A.ITIMER_REAL) {
      const old = timerState(task.proc);
      armTimer(task.proc, valueMs, intervalMs);
      return old;
    }
    if (which !== A.ITIMER_VIRTUAL && which !== A.ITIMER_PROF) throw new KError(E.INVAL);
    const old = cpuTimerState(task.proc, which);
    const t = which === A.ITIMER_VIRTUAL ? task.proc.itimerVirtual : task.proc.itimerProf;
    t.intervalMs = intervalMs;
    t.deadline = valueMs > 0 ? cpuUsed(task.proc, which) + valueMs : 0;
    return old;
  };

  h[K.getitimer] = (task, which: number) => {
    if (which === A.ITIMER_REAL) return timerState(task.proc);
    if (which === A.ITIMER_VIRTUAL || which === A.ITIMER_PROF) return cpuTimerState(task.proc, which);
    throw new KError(E.INVAL);
  };

  // --- signalfd, sigtimedwait (begin) ---
  const recalc = (t: Parameters<typeof k.recalcSignals>[0]): void => k.recalcSignals(t);
  const unblockable = bit(A.SIG.KILL) | bit(A.SIG.STOP);

  // fd -1 creates a signalfd; an existing one gets the new mask.
  h[K.signalfd] = (task, fd: number, mask: bigint, flags: number) => {
    if (flags & ~(A.SFD_NONBLOCK | A.SFD_CLOEXEC)) throw new KError(E.INVAL);
    const m = BigInt.asUintN(64, mask) & ~unblockable;
    if (fd !== -1) {
      const file = task.proc.fds.get(fd);
      if (!(file instanceof SignalFile)) throw new KError(E.INVAL);
      file.mask = m;
      file.pollQueues()[0].wake();
      return fd;
    }
    const file = new SignalFile(task.proc, m, A.O_RDONLY | (flags & A.SFD_NONBLOCK), recalc);
    return task.proc.fds.alloc(file, (flags & A.SFD_CLOEXEC) !== 0);
  };

  // A negative timeout waits forever. Returns the signal number.
  h[K.sigtimedwait] = (task, mask: bigint, timeoutMs: number) =>
    sigtimedwait(task, BigInt.asUintN(64, mask) & ~unblockable, timeoutMs, recalc);
  // --- signalfd, sigtimedwait (end) ---

  // --- signal poll (begin) ---
  k.forkHooks.push((parent, child) => {
    if (parent.proc.mm && child.proc.mm) inheritPollPages(parent.proc.mm, child.proc.mm);
  });
  // --- signal poll (end) ---
}
