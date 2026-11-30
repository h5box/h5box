// pidfd_open(2): a descriptor that refers to a process. It becomes readable
// when the process has terminated (poll, select, epoll); waitid(P_PIDFD) waits
// for it, pidfd_send_signal() signals it, and neither can hit a process that
// took the number after it: the descriptor holds the process, not its number.

import { O_NONBLOCK, O_RDWR, POLLHUP, POLLIN, POLLRDNORM } from '../shared/abi.ts';
import { File } from './fs/file.ts';
import { procDirProcess } from './fs/procfs.ts';
import type { Process } from './task.ts';
import type { WaitQueue } from './wait.ts';

export class PidFile extends File {
  readonly proc: Process;

  constructor(proc: Process, flags: number) {
    super(O_RDWR | (flags & O_NONBLOCK));
    this.proc = proc;
  }

  /** Readable once the process has exited, and also hung up once its parent has waited for it. */
  poll(): number {
    switch (this.proc.state) {
      case 'running': return 0;
      case 'zombie': return POLLIN | POLLRDNORM;
      default: return POLLIN | POLLRDNORM | POLLHUP;
    }
  }

  pollQueues(): WaitQueue[] {
    return [this.proc.exitWait];
  }

  protected anonMode(): number {
    return 0o700;
  }

  protected anonName(): string {
    return 'pidfd';
  }
}

/** The process a descriptor stands for in the calls that take a pidfd: a pidfd, or (as on Linux) a /proc/<pid> directory; null for any other. */
export function pidfdProcess(file: File): Process | null {
  if (file instanceof PidFile) return file.proc;
  return file.inode ? procDirProcess(file.inode) : null;
}
