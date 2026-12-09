// CPU time, by sampling.
//
// A thread runs in a worker the kernel can neither preempt nor ask how long it
// ran. What the kernel can see at any moment is the state of the thread's
// syscall channel (channel.ts): IDLE while the thread runs its own code,
// REQUEST while a call waits for the kernel or is served, RESPONSE while the
// answer waits to be taken, WAITING while it sleeps on its own (futex,
// nanosleep). So, as Linux does without VIRT_CPU_ACCOUNTING, the kernel takes
// a tick every TICK_MS while some thread may be running, reads each thread's
// state, and charges the time since the last tick to the threads that run:
// as user time in their own code, as system time while a call waits to be
// taken up (the kernel is busy elsewhere) or its answer to be taken. A thread
// asleep in the kernel or on its own is not charged, nor is one whose worker
// is still starting (until its worker begins instantiating the image). The samples are
// of wall time: a running thread is charged whether or not the host gave it a core.
//
// Each tick also enforces RLIMIT_CPU, as Linux does: SIGXCPU at the soft
// limit and every second after it (the soft limit moves up a second each
// time), SIGKILL at the hard limit; the CPU limit of each group (limits.ts),
// whose processes are all killed; and ITIMER_VIRTUAL and ITIMER_PROF
// (sys/signal.ts). docs/limits.md has the details.

import * as A from '../shared/abi.ts';
import { ST_IDLE, ST_REQUEST, ST_RESPONSE, ST_WAITING } from '../shared/channel.ts';
import type { Kernel } from './kernel.ts';
import type { Process, Task } from './task.ts';

/** How often the threads are sampled (USER_HZ, the unit of times() and /proc/<pid>/stat). */
export const TICK_MS = 10;
/**
 * Each tick charges the time since the last one, whatever it was: a busy
 * kernel and a page in the background (browsers stretch a worker's timers to
 * about a second there) make ticks late. Up to this much: a page that was
 * frozen stopped its threads too.
 */
const MAX_CHARGE_MS = 2000;

/**
 * The next deadline of a periodic CPU timer that has expired: a period after the last one, as Linux's
 * check_cpu_itimer() (not after the tick that saw it, which would lose up to a tick each period); after a
 * late tick that passed that one too, a period from now rather than a signal every tick until it catches up
 * (the missed ones could not be told apart: a pending signal does not queue).
 */
const nextDeadline = (deadline: number, interval: number, used: number): number =>
  interval <= 0 ? 0 : deadline + interval > used ? deadline + interval : used + interval;

export interface CpuTimes {
  /** ms */
  user: number;
  system: number;
}

export class CpuAccounting {
  private readonly k: Kernel;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private last = 0;

  constructor(k: Kernel) {
    this.k = k;
  }

  /** Some thread may run from now on (a call answered, a thread started): tick until none does. */
  wake(): void {
    if (this.timer !== null) return;
    this.k.clock.sync();
    this.last = performance.now();
    this.timer = setTimeout(this.tick, TICK_MS);
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Whether ticks come: false once every thread sleeps in the kernel. */
  get ticking(): boolean {
    return this.timer !== null;
  }

  private readonly tick = (): void => {
    const now = performance.now();
    const dt = Math.min(now - this.last, MAX_CHARGE_MS);
    this.last = now;
    let running = false;
    for (const t of this.k.tasks.values()) {
      const server = t.server;
      if (!server || t.exited) continue;
      switch (server.state()) {
        case ST_IDLE:
          if (t.started) t.utime += dt;
          running = true;
          break;
        case ST_REQUEST:
          if (t.inSyscall || t.proc.stopped) break;
          t.stime += dt;
          running = true;
          break;
        case ST_RESPONSE:
          t.stime += dt;
          running = true;
          break;
        case ST_WAITING:
          // It may wake up on its own and run.
          running = true;
          break;
        // Any other state (DEAD, or one this code does not know) is a thread that does not run.
      }
    }
    this.enforce();
    // A process reads the wall clock without the kernel (BoxRealtime).
    this.k.clock.sync();
    this.timer = running ? setTimeout(this.tick, TICK_MS) : null;
  };

  private enforce(): void {
    const k = this.k;
    for (const proc of k.procs.values()) {
      if (proc.state !== 'running') continue;
      const lim = proc.rlimits.get(A.RLIMIT_CPU);
      if (lim && lim.cur !== A.RLIM_INFINITY) {
        const seconds = this.cpuMs(proc) / 1000;
        if (lim.max !== A.RLIM_INFINITY && seconds >= Number(lim.max)) k.sendSignal(proc, A.SIG.KILL);
        else if (seconds >= Number(lim.cur)) {
          if (lim.cur < lim.max) proc.rlimits.set(A.RLIMIT_CPU, { cur: lim.cur + 1n, max: lim.max });
          k.sendSignal(proc, A.SIG.XCPU);
        }
      }
      if (proc.state === 'running' && (proc.itimerVirtual.deadline > 0 || proc.itimerProf.deadline > 0)) {
        const t = this.times(proc);
        const vt = proc.itimerVirtual;
        if (vt.deadline > 0 && t.user >= vt.deadline) {
          vt.deadline = nextDeadline(vt.deadline, vt.intervalMs, t.user);
          k.sendSignal(proc, A.SIG.VTALRM);
        }
        const pt = proc.itimerProf;
        if (proc.state === 'running' && pt.deadline > 0 && t.user + t.system >= pt.deadline) {
          pt.deadline = nextDeadline(pt.deadline, pt.intervalMs, t.user + t.system);
          k.sendSignal(proc, A.SIG.PROF);
        }
      }
    }
    for (const g of k.limits.groups.values()) {
      const limit = g.limits.cpuMs;
      if (limit === undefined || g.killed) continue;
      let used = g.exitedCpuMs;
      for (const p of g.procs) used += this.cpuMs(p);
      if (used < limit) continue;
      g.killed = true;
      k.limits.refuse('cpu', g, null, 0);
      for (const p of [...g.procs]) k.sendSignal(p, A.SIG.KILL);
    }
  }

  /** A thread has gone: its time stays its process's. */
  retire(task: Task): void {
    task.proc.utime += task.utime;
    task.proc.stime += task.stime;
    task.utime = task.stime = 0;
  }

  /** Time since the last tick: the next one charges it to the threads that run now (the caller of a call among them). */
  uncharged(): number {
    return this.timer !== null ? Math.max(0, performance.now() - this.last) : 0;
  }

  times(proc: Process): CpuTimes {
    let user = proc.utime;
    let system = proc.stime;
    for (const t of proc.threads.values()) {
      user += t.utime;
      system += t.stime;
    }
    return { user, system };
  }

  cpuMs(proc: Process): number {
    const t = this.times(proc);
    return t.user + t.system;
  }

  /** A waited-for child's times, and those of its own waited-for children, go to its parent's children times. */
  reaped(parent: Process, child: Process): void {
    const t = this.times(child);
    parent.cutime += t.user + child.cutime;
    parent.cstime += t.system + child.cstime;
    parent.childPeakBytes = Math.max(parent.childPeakBytes, child.peakBytes, child.childPeakBytes);
  }

  /** What wait4() and waitid() report of a child: its times and peak memory, its waited-for children's included. */
  ofChild(child: Process): { utime: number; stime: number; maxrss: number } {
    const t = this.times(child);
    const peak = Math.max(child.peakBytes, this.k.limits.memoryOf(child), child.childPeakBytes);
    return { utime: t.user + child.cutime, stime: t.system + child.cstime, maxrss: peak };
  }

  /**
   * getrusage() for the calling thread: RUSAGE_SELF (the process), RUSAGE_THREAD,
   * RUSAGE_CHILDREN. The caller is running, so the time since the last tick is
   * its own: added to its user time, which no reading of the same clock goes
   * back from.
   */
  rusage(task: Task, who: number): { utime: number; stime: number; maxrss: number } {
    const proc = task.proc;
    const peak = (p: Process): number => Math.max(p.peakBytes, this.k.limits.memoryOf(p));
    if (who === A.RUSAGE_CHILDREN) return { utime: proc.cutime, stime: proc.cstime, maxrss: proc.childPeakBytes };
    const since = this.uncharged();
    if (who === A.RUSAGE_THREAD) {
      const utime = (task.cpuRead = Math.max(task.cpuRead, task.utime + since));
      return { utime, stime: task.stime, maxrss: peak(proc) };
    }
    const t = this.times(proc);
    const utime = (proc.cpuRead = Math.max(proc.cpuRead, t.user + since));
    return { utime, stime: t.system, maxrss: peak(proc) };
  }

  /**
   * Dynamic POSIX CPU clock IDs (Linux posix-timers.h): negative clock IDs
   * encode `(~id << 3) | (perthread ? 4 : 0) | which`, where `which` is
   * 0 (PROF), 1 (VIRT), or 2 (SCHED); 3 is invalid. Returns ms or null.
   */
  cpuClock(task: Task, clk: number): number | null {
    const which = clk & 3;
    if (clk >= 0 || which === 3) return null;
    const id = ~(clk >> 3);
    const since = this.uncharged();
    if (clk & 4) {
      const target = id === 0 ? task : this.k.tasks.get(id);
      if (!target || target.exited || target.proc !== task.proc) return null;
      const utime = target === task ? (target.cpuRead = Math.max(target.cpuRead, target.utime + since)) : target.utime;
      return which === 1 ? utime : utime + target.stime;
    }
    const target = id === 0 ? task.proc : this.k.procs.get(id);
    if (!target) return null;
    const t = this.times(target);
    const utime = target === task.proc ? (target.cpuRead = Math.max(target.cpuRead, t.user + since)) : t.user;
    return which === 1 ? utime : utime + t.system;
  }
}
