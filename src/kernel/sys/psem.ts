// POSIX named semaphores (sem_overview(7)). musl keeps one in a file under
// /dev/shm that every process using it maps (MAP_SHARED), and works on it
// with atomics and futexes in that memory. Processes here share no memory,
// so the patched wali-musl (tools/toolchain/patches/
// wali-musl-process-shared.patch) asks the kernel instead, naming the
// semaphore by its address in the sem_open() mapping. The kernel keeps a
// counter per mapped file (and offset), starting from the value sem_open()
// wrote into the file, which the WALI adapter passes along as `init`. The
// mapping is the process's reference: fork() inherits it, exec and
// sem_close() (munmap) drop it; sem_unlink() removes the name, and the
// counter lives as long as the file.

import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Inode } from '../fs/inode.ts';
import type { Kernel } from '../kernel.ts';
import type { Task } from '../task.ts';
import { WaitQueue, sleepOn } from '../wait.ts';

const SEM_VALUE_MAX = 0x7fffffff;

interface PosixSem {
  value: number;
  readonly wait: WaitQueue;
}

export function installPsemSyscalls(k: Kernel): void {
  const sems = new WeakMap<Inode, Map<number, PosixSem>>();

  /** The semaphore that sem_open() mapped at `addr` (EINVAL if none). */
  const semAt = (task: Task, addr: number, init: number): PosixSem => {
    const at = task.proc.mm?.sharedFileAt(addr >>> 0);
    const inode = at?.file.inode;
    if (!at || !inode || init < 0) throw new KError(E.INVAL);
    let byOffset = sems.get(inode);
    if (!byOffset) sems.set(inode, (byOffset = new Map()));
    let sem = byOffset.get(at.offset);
    if (!sem) byOffset.set(at.offset, (sem = { value: init, wait: new WaitQueue() }));
    return sem;
  };

  // sem_wait, sem_trywait, sem_timedwait: takes one once the count is
  // positive. timeoutMs < 0 waits for ever; else ETIMEDOUT after that long
  // (0: at once). Signals interrupt the wait (EINTR).
  k.handlers[K.psem_wait] = async (task, addr: number, init: number, timeoutMs: number) => {
    const sem = semAt(task, addr, init);
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    while (sem.value === 0) {
      const left = deadline - performance.now();
      if (left <= 0) throw new KError(E.TIMEDOUT);
      await sleepOn(task, sem.wait, Number.isFinite(left) ? left : undefined);
    }
    sem.value--;
    return 0;
  };

  k.handlers[K.psem_post] = (task, addr: number, init: number) => {
    const sem = semAt(task, addr, init);
    if (sem.value >= SEM_VALUE_MAX) throw new KError(E.OVERFLOW);
    sem.value++;
    sem.wait.wake();
    return 0;
  };

  k.handlers[K.psem_getvalue] = (task, addr: number, init: number) => semAt(task, addr, init).value;
}
