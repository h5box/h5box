// Memory management and miscellaneous syscalls.

import * as A from '../../shared/abi.ts';
import { hostNow } from '../../shared/channel.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { ExtOpenFile } from '../fs/extfs.ts';
import type { File } from '../fs/file.ts';
import { writeSealed } from '../fs/memfd.ts';
import { NO_REPLY, type Kernel } from '../kernel.ts';

export function installMiscSyscalls(k: Kernel): void {
  const h = k.handlers;

  h[K.mmap] = (task, addr: number, len: number, prot: number, flags: number, fd: number, offset: number) => {
    const proc = task.proc;
    const mm = proc.mm;
    if (!mm) throw new KError(E.NOMEM);
    let file: File | null = null;
    if (!(flags & A.MAP_ANONYMOUS)) {
      // (A mapping copies the file's bytes in, wherever its offset is: FdTable.held.)
      file = proc.fds.held(fd).file;
      if (!file.readable) throw new KError(E.ACCES);
      if (flags & A.MAP_SHARED && prot & A.PROT_WRITE && !file.writable) throw new KError(E.ACCES);
      if (flags & A.MAP_SHARED && prot & A.PROT_WRITE && writeSealed(file)) throw new KError(E.PERM);
      if (offset % A.PAGE_SIZE !== 0) throw new KError(E.INVAL);
    }
    if (!(flags & (A.MAP_SHARED | A.MAP_PRIVATE))) throw new KError(E.INVAL);
    // A file whose storage answers later is read first: mm copies a mapping in at once.
    const ext = file instanceof ExtOpenFile ? file : null;
    const ready = ext?.prepareMap(offset, len >>> 0);
    if (!ready) return mm.mmap(addr >>> 0, len >>> 0, prot, flags, file, offset);
    return ready.then(() => {
      try {
        // Meanwhile the thread may have gone, or its process have moved to another image: the memory may serve
        // another process now (kernel.ts retireMemory). Nothing is written, nothing answered.
        if (task.exited || proc.mm !== mm) return NO_REPLY;
        return mm.mmap(addr >>> 0, len >>> 0, prot, flags, file, offset);
      } finally {
        ext!.endMap();
      }
    });
  };

  h[K.munmap] = (task, addr: number, len: number) => {
    const mm = task.proc.mm;
    if (!mm) throw new KError(E.INVAL);
    mm.munmap(addr >>> 0, len >>> 0);
    return 0;
  };

  h[K.mremap] = (task, oldAddr: number, oldLen: number, newLen: number, flags: number) => {
    const mm = task.proc.mm;
    if (!mm) throw new KError(E.INVAL);
    if (flags & A.MREMAP_FIXED) throw new KError(E.INVAL);
    return mm.mremap(oldAddr >>> 0, oldLen >>> 0, newLen >>> 0, flags);
  };

  // Pages have no protection here; what mprotect does is give contents to a mapping that had no access (mm.ts).
  h[K.mprotect] = (task, addr: number, len: number, prot: number) => {
    task.proc.mm?.mprotect(addr >>> 0, len >>> 0, prot);
    return 0;
  };

  h[K.msync] = (task, addr: number, len: number, flags = 0) => {
    if (flags & ~(A.MS_ASYNC | A.MS_INVALIDATE | A.MS_SYNC)) throw new KError(E.INVAL);
    if (flags & A.MS_ASYNC && flags & A.MS_SYNC) throw new KError(E.INVAL);
    const mm = task.proc.mm;
    if (mm) mm.msync(addr >>> 0, len >>> 0);
    return 0;
  };

  h[K.log] = (task, message: string) => {
    k.platform.log('info', `[${task.tid}] ${message}`);
    return 0;
  };

  h[K.host_time] = () => hostNow(true);
}
