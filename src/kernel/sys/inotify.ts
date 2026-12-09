// inotify syscalls and the inotify file (the watches and event queue are in
// ../inotify.ts).

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { File } from '../fs/file.ts';
import { InotifyGroup, MAX_USER_INSTANCES } from '../inotify.ts';
import type { Kernel } from '../kernel.ts';
import type { Task } from '../task.ts';
import { sleepOn, type WaitQueue } from '../wait.ts';

class InotifyFile extends File {
  readonly group: InotifyGroup;
  private readonly onRelease: () => void;

  constructor(flags: number, group: InotifyGroup, onRelease: () => void) {
    super(flags);
    this.group = group;
    this.onRelease = onRelease;
  }

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    for (;;) {
      if (this.group.pending > 0) return this.group.read(len);
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, this.group.readWait);
    }
  }

  ioctl(_task: Task | null, request: number): KValue {
    if (request >>> 0 === A.FIONREAD) return this.group.pendingBytes;
    throw new KError(E.NOTTY);
  }

  poll(): number {
    return this.group.pending > 0 ? A.POLLIN : 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.group.readWait];
  }

  protected release(): void {
    this.group.close();
    this.onRelease();
  }

  describe(): string {
    return 'anon_inode:inotify';
  }
}

export function installInotifySyscalls(k: Kernel): void {
  const h = k.handlers;
  const instancesByUid = new Map<number, number>();

  const groupOf = (task: Task, fd: number): InotifyGroup => {
    const file = task.proc.fds.get(fd);
    if (!(file instanceof InotifyFile)) throw new KError(E.INVAL);
    return file.group;
  };

  h[K.inotify_init1] = (task, flags: number) => {
    if (flags & ~(A.IN_NONBLOCK | A.IN_CLOEXEC)) throw new KError(E.INVAL);
    const uid = task.proc.cred.uid;
    const cur = instancesByUid.get(uid) ?? 0;
    if (cur >= MAX_USER_INSTANCES) throw new KError(E.MFILE);
    const group = task.proc.group;
    const ig = new InotifyGroup((delta) => k.limits.tryCharge(delta, null, group));
    instancesByUid.set(uid, cur + 1);
    const file = new InotifyFile(A.O_RDONLY | (flags & A.IN_NONBLOCK), ig, () => {
      const left = (instancesByUid.get(uid) ?? 1) - 1;
      if (left > 0) instancesByUid.set(uid, left);
      else instancesByUid.delete(uid);
    });
    try {
      return task.proc.fds.alloc(file, (flags & A.IN_CLOEXEC) !== 0);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
  };

  h[K.inotify_add_watch] = (task, fd: number, path: string, mask: number) => {
    const group = groupOf(task, fd);
    if (!(mask & A.IN_ALL_EVENTS)) throw new KError(E.INVAL);
    if (mask & A.IN_MASK_ADD && mask & A.IN_MASK_CREATE) throw new KError(E.INVAL);
    const proc = task.proc;
    const inode = k.vfs.resolveInode(proc.fs, proc.fs.cwd, path, !(mask & A.IN_DONT_FOLLOW), task);
    if (mask & A.IN_ONLYDIR && !inode.isDir) throw new KError(E.NOTDIR);
    k.vfs.mayAccess(inode, proc.cred, A.R_OK);
    return group.addWatch(inode, mask);
  };

  h[K.inotify_rm_watch] = (task, fd: number, wd: number) => {
    groupOf(task, fd).removeWatch(wd);
    return 0;
  };
}
