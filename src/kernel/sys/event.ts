// Event notification syscalls: eventfd, timerfd and epoll.

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { EpollFile, canPoll } from '../epoll.ts';
import { EventFile } from '../eventfd.ts';
import type { File } from '../fs/file.ts';
import type { Kernel } from '../kernel.ts';
import type { Task } from '../task.ts';
import { TimerFile } from '../timerfd.ts';
import { withSigmask } from './sigmask.ts';

/** Largest maxevents epoll_wait() accepts (EP_MAX_EVENTS: INT_MAX / sizeof(struct epoll_event)). */
const EP_MAX_EVENTS = Math.floor(0x7fffffff / 12);
/** Most events returned by one call, so the reply always fits the syscall channel. */
const EVENTS_PER_CALL = 4096;
/** Event bits that EPOLLEXCLUSIVE may be combined with. */
const EXCLUSIVE_OK = A.EPOLLIN | A.EPOLLOUT | A.EPOLLERR | A.EPOLLHUP | A.EPOLLWAKEUP | A.EPOLLET | A.EPOLLEXCLUSIVE;

export function installEventSyscalls(k: Kernel): void {
  const h = k.handlers;

  /** Installs a new file at the lowest free descriptor; a failed install releases it. */
  const install = (task: Task, file: File, cloexec: boolean): number => {
    try {
      return task.proc.fds.alloc(file, cloexec);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
  };

  // --- eventfd ---------------------------------------------------------------------

  h[K.eventfd] = (task, initval: number, flags: number) => {
    if (flags & ~(A.EFD_CLOEXEC | A.EFD_NONBLOCK | A.EFD_SEMAPHORE)) throw new KError(E.INVAL);
    return install(task, new EventFile(initval, flags), (flags & A.EFD_CLOEXEC) !== 0);
  };

  // --- timerfd ---------------------------------------------------------------------
  // Times are in milliseconds.

  h[K.timerfd_create] = (task, clockid: number, flags: number) => {
    if (flags & ~(A.TFD_CLOEXEC | A.TFD_NONBLOCK)) throw new KError(E.INVAL);
    if (!TimerFile.validClock(clockid)) throw new KError(E.INVAL);
    return install(task, new TimerFile(clockid, flags, k.bootTime, k.clock), (flags & A.TFD_CLOEXEC) !== 0);
  };

  const timerAt = (task: Task, fd: number): TimerFile => {
    const file = task.proc.fds.get(fd);
    if (!(file instanceof TimerFile)) throw new KError(E.INVAL);
    return file;
  };

  // With TFD_TIMER_ABSTIME, `valueMs` is a time on the timer's clock. Returns the old setting.
  h[K.timerfd_settime] = (task, fd: number, flags: number, valueMs: number, intervalMs: number) => {
    if (flags & ~(A.TFD_TIMER_ABSTIME | A.TFD_TIMER_CANCEL_ON_SET)) throw new KError(E.INVAL);
    return timerAt(task, fd).settime(flags, valueMs, intervalMs) as unknown as KValue;
  };

  h[K.timerfd_gettime] = (task, fd: number) => timerAt(task, fd).gettime() as unknown as KValue;

  // --- epoll -----------------------------------------------------------------------

  h[K.epoll_create] = (task, flags: number) => {
    if (flags & ~A.EPOLL_CLOEXEC) throw new KError(E.INVAL);
    return install(task, new EpollFile(), (flags & A.EPOLL_CLOEXEC) !== 0);
  };

  // `events` and `data` are the fields of struct epoll_event (ignored for DEL).
  h[K.epoll_ctl] = (task, epfd: number, op: number, fd: number, events: number, data: bigint) => {
    const fds = task.proc.fds;
    const ep = fds.get(epfd);
    const file = fds.get(fd);
    if (ep.flags & A.O_PATH || file.flags & A.O_PATH) throw new KError(E.BADF);
    if (!canPoll(file)) throw new KError(E.PERM);
    if (!(ep instanceof EpollFile) || ep === file) throw new KError(E.INVAL);
    // Without suspend-to-RAM, EPOLLWAKEUP means nothing; Linux drops it too.
    events = (events & ~A.EPOLLWAKEUP) | 0;
    if (op !== A.EPOLL_CTL_DEL && events & A.EPOLLEXCLUSIVE) {
      if (op === A.EPOLL_CTL_MOD) throw new KError(E.INVAL);
      if (file instanceof EpollFile || events & ~EXCLUSIVE_OK) throw new KError(E.INVAL);
    }
    ep.ctl(op, fd, file, events, BigInt.asUintN(64, BigInt(data ?? 0)));
    return 0;
  };

  // Serves epoll_wait, epoll_pwait and epoll_pwait2. A negative timeout
  // waits forever; `mask` is the temporary signal mask of the pwait forms.
  h[K.epoll_wait] = (task, epfd: number, max: number, timeoutMs: number, mask: bigint | null) => {
    if (!(max > 0 && max <= EP_MAX_EVENTS)) throw new KError(E.INVAL);
    const ep = task.proc.fds.get(epfd);
    if (!(ep instanceof EpollFile)) throw new KError(E.INVAL);
    const limit = Math.min(max, EVENTS_PER_CALL);
    const ready = ep.collect(limit);
    if (ready.length > 0 || timeoutMs === 0) return ready as unknown as KValue;
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    return withSigmask(k, task, mask, () => ep.waitEvents(task, limit, deadline)) as unknown as Promise<KValue>;
  };
}
