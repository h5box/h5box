// The kernel calls of dynamic loading (kernel/dl.ts; the runtime's side in runtime/dl.ts).

import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import type { Kernel } from '../kernel.ts';

export function installDlSyscalls(k: Kernel): void {
  const h = k.handlers;
  const libs = k.libraries;

  // dl_open(fd): holds the content of the open file for the process: [id, size].
  h[K.dl_open] = (task, fd: number) => {
    const inode = task.proc.fds.get(fd).inode;
    if (!inode) throw new KError(E.ACCES);
    return libs.open(task.proc, inode);
  };

  // dl_read(id, offset, len): part of content the process holds.
  h[K.dl_read] = (task, id: number, offset: number, len: number) => libs.read(task.proc, id, offset, len);

  // dl_sync(ids): after new libraries were committed (the modules of `ids` were posted before the call).
  h[K.dl_sync] = (task, ids: number[]) => libs.sync(task, Array.isArray(ids) ? ids : []);

  // dl_drop(id): the content a failed dlopen() held.
  h[K.dl_drop] = (task, id: number) => {
    libs.drop(task.proc, id);
    return 0;
  };
}
