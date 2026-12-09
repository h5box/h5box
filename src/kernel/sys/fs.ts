// File and filesystem syscalls.

import * as A from '../../shared/abi.ts';
import { LEASE_INLINE_BYTES, MAX_IO_BYTES } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K, packStat, type KFlock, type KStat } from '../../shared/kcalls.ts';
import { takeStorageWork } from '../fs/extfs.ts';
import { flock, recordLocks } from '../fs/locks.ts';
import { addSeals, createMemfd, getSeals } from '../fs/memfd.ts';
import type { File, Path } from '../fs/file.ts';
import type { Inode } from '../fs/inode.ts';
import type { Vfs } from '../fs/vfs.ts';
import type { Kernel } from '../kernel.ts';
import { breakLeases, grantLease } from '../lease.ts';
import { Socket } from '../net/socket.ts';
import { PIPE_BUF, PIPE_MAX_SIZE, PIPE_USER_SOFT, PipeEnd } from '../pipe.ts';
import { userSigInfo } from '../siginfo.ts';
import type { Task } from '../task.ts';
import { sleepOn, type WaitQueue } from '../wait.ts';
import { statfsFile, statfsPath } from './mount.ts';
import { withSigmask } from './sigmask.ts';

/** Flags that only matter at open() time and are not reported by F_GETFL. */
const CREATION_FLAGS = A.O_CREAT | A.O_EXCL | A.O_NOCTTY | A.O_TRUNC | A.O_CLOEXEC | A.O_DIRECTORY | A.O_NOFOLLOW;
/** Flags F_SETFL may change. */
const SETTABLE_FLAGS = A.O_APPEND | A.O_NONBLOCK | A.O_ASYNC | A.O_DIRECT | A.O_NOATIME;
const NO_BYTES = new Uint8Array(0);
const CLOSE_RANGE_UNSHARE = 2;
const CLOSE_RANGE_CLOEXEC = 4;

/** chdir(2) of `task`'s process (also posix_spawn's file action: sys/spawn.ts). */
export function chdir(vfs: Vfs, task: Task, path: string): number {
  const proc = task.proc;
  const r = vfs.walk(proc.fs, proc.fs.cwd, path, true, task);
  const inode = r.path[r.path.length - 1].inode;
  if (!inode.isDir) throw new KError(E.NOTDIR);
  vfs.mayAccess(inode, proc.cred, A.X_OK);
  proc.fs = { ...proc.fs, cwd: r.path };
  return 0;
}

/** fchdir(2) of `task`'s process (also posix_spawn's file action). */
export function fchdir(task: Task, fd: number): number {
  const proc = task.proc;
  const file = proc.fds.get(fd);
  if (!file.path || !file.inode || !file.inode.isDir) throw new KError(E.NOTDIR);
  proc.fs = { ...proc.fs, cwd: file.path };
  return 0;
}

export function installFsSyscalls(k: Kernel): void {
  const h = k.handlers;
  const vfs = k.vfs;

  /**
   * Makes a change to a tree; on external storage, the result waits until the
   * storage has made it too, and carries its error (fs/extfs.ts).
   */
  const settle = (change: () => unknown): KValue | Promise<KValue> => {
    takeStorageWork();
    const done = change();
    const work = takeStorageWork();
    // (A change that waits first is not one on external storage: those never do.)
    if (done instanceof Promise) return done.then(() => work).then(() => 0);
    return work ? work.then(() => 0) : 0;
  };

  /** Resolves the inode an *at()-style call refers to. */
  const inodeAt = (task: Task, dirfd: number, path: string, flags: number): Inode => {
    if (path === '' && flags & A.AT_EMPTY_PATH) {
      if (dirfd === A.AT_FDCWD) return task.proc.fs.cwd[task.proc.fs.cwd.length - 1].inode;
      const f = task.proc.fds.get(dirfd);
      if (!f.inode) throw new KError(E.BADF);
      return f.inode;
    }
    return vfs.resolveInode(
      task.proc.fs,
      k.baseFor(task, dirfd, path),
      path,
      !(flags & A.AT_SYMLINK_NOFOLLOW),
      task,
    );
  };

  /** The path an *at()-style call refers to, for the audit record (null: none known). */
  const pathAt = (task: Task, dirfd: number, path: string, flags: number): Path | null => {
    if (path === '' && flags & A.AT_EMPTY_PATH) return dirfd === A.AT_FDCWD ? task.proc.fs.cwd : task.proc.fds.get(dirfd).path;
    return vfs.walk(task.proc.fs, k.baseFor(task, dirfd, path), path, !(flags & A.AT_SYMLINK_NOFOLLOW), task).path;
  };

  /** openat(), once the file is open: its descriptor, with a lease on the file where the caller can have one (`leases`). */
  const opened = (task: Task, file: File, flags: number, leases: boolean | undefined): KValue => {
    let fd: number;
    try {
      fd = task.proc.fds.alloc(file, (flags & A.O_CLOEXEC) !== 0);
    } catch (err) {
      // Balance the reference so a failed open releases the file.
      file.ref();
      file.unref();
      throw err;
    }
    const inode = file.inode;
    // (A close gives up the process's record locks on the inode: every close of a locked file is the kernel's.)
    if (leases !== true || !k.fileLeases || !inode || recordLocks.any(inode)) return fd;
    const lease = grantLease(task, fd, file);
    if (!lease) return fd;
    return [fd, lease.slot, packStat(file.stat()), inode.size <= LEASE_INLINE_BYTES ? inode.read(0, LEASE_INLINE_BYTES) : NO_BYTES];
  };

  // The descriptor; or, for a caller that can read files without the kernel (`leases`: the WALI runtime's threads,
  // lease.ts) and a file it may read so, [descriptor, lease word, the file's attributes (packStat), its bytes if it is small].
  // Answered at once unless the open has something to wait for (Vfs.openSoon).
  h[K.openat] = (task, dirfd: number, path: string, flags: number, mode: number, leases?: boolean) => {
    const proc = task.proc;
    const file = vfs.openSoon(proc.fs, proc.cred, k.baseFor(task, dirfd, path), path, flags, mode, task);
    return file instanceof Promise ? file.then((f) => opened(task, f, flags, leases)) : opened(task, file, flags, leases);
  };

  // The bytes of a file for the thread that reads it without the kernel: nothing of the open file description
  // moves. ESTALE once the file is the kernel's again (the thread then reads as any other does).
  h[K.lease_pread] = (task, fd: number, len: number, pos: number) => {
    const file = task.proc.fds.held(fd).file;
    if (file.lease === null || file.lease.task !== task) return -E.STALE;
    return file.inode!.read(pos, Math.min(len >>> 0, MAX_IO_BYTES));
  };

  // What the thread closed without the kernel is closed by now (Kernel.dispatch): nothing left to do.
  h[K.lease_sync] = () => 0;

  h[K.memfd_create] = (task, name: string, flags: number) => {
    const file = createMemfd(k, name, flags, task.proc.cred);
    try {
      return task.proc.fds.alloc(file, (flags & A.MFD_CLOEXEC) !== 0);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
  };

  // A file of a directory on the user's disk is written back when it is last closed (fs/localdir.ts): close waits, and gets the error.
  // Optional `last` and `flags` serve close_range(2).
  h[K.close] = (task, fd: number, last?: number, flags?: number) => {
    if (last === undefined) return settle(() => task.proc.fds.close(fd));
    const first = fd >>> 0;
    const end = last >>> 0;
    const fl = (flags ?? 0) >>> 0;
    // CLOSE_RANGE_UNSHARE is accepted for compatibility; h5box shares FdTable per process,
    // so unsharing across threads in a multithreaded process is a no-op.
    if (first > end || (fl & ~(CLOSE_RANGE_UNSHARE | CLOSE_RANGE_CLOEXEC)) !== 0) throw new KError(E.INVAL);
    // Linux close_range(2) ignores individual fd close errors and only reports EINVAL for bad arguments.
    takeStorageWork();
    task.proc.fds.closeRange(first, end, (fl & CLOSE_RANGE_CLOEXEC) !== 0);
    const work = takeStorageWork();
    return work ? work.then(() => 0, () => 0) : 0;
  };

  h[K.read] = (task, fd: number, len: number) => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH) throw new KError(E.BADF);
    const want = Math.min(len >>> 0, MAX_IO_BYTES);
    if (file instanceof PipeEnd && task.server !== null) return file.readInto(task, want, task.server);
    return file.read(task, want);
  };

  h[K.write] = (task, fd: number, data: Uint8Array) => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH) throw new KError(E.BADF);
    const fit = k.limits.fitWrite(task, file, -1, data);
    return file instanceof PipeEnd ? file.write(task, fit, task.server !== null) : file.write(task, fit);
  };

  h[K.pread] = (task, fd: number, len: number, pos: number) => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH) throw new KError(E.BADF);
    return file.preadAsync(Math.min(len >>> 0, MAX_IO_BYTES), pos);
  };

  h[K.pwrite] = (task, fd: number, data: Uint8Array, pos: number) => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH) throw new KError(E.BADF);
    return file.pwriteAsync(k.limits.fitWrite(task, file, pos, data), pos);
  };

  // --- preadv2, pwritev2 (begin) ---
  // What preadv2/pwritev2 add to a read or write: the flags are checked here (in Linux's order), and a write that
  // appends (RWF_APPEND) or does not append although the file is O_APPEND (RWF_NOAPPEND) goes through the file's own
  // write, with O_APPEND of its description set or cleared for the length of the call: its seals, quota, lease and
  // storage (a memfd's, an external file's) are the file's.
  const RWF_KNOWN = A.RWF_HIPRI | A.RWF_DSYNC | A.RWF_SYNC | A.RWF_NOWAIT | A.RWF_APPEND | A.RWF_NOAPPEND;

  const rwfFile = (task: Task, fd: number, flags: number, write: boolean): File => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH || !(write ? file.writable : file.readable)) throw new KError(E.BADF);
    // Linux's order (kiocb_set_rw_flags): an unknown flag is not supported, both of append and no-append are invalid, and
    // RWF_NOWAIT needs a file that can refuse to wait, which a file in a tree (memory, an image, external storage: tmpfs
    // has none either) cannot.
    if (flags & ~RWF_KNOWN) throw new KError(E.OPNOTSUPP);
    if ((flags & (A.RWF_APPEND | A.RWF_NOAPPEND)) === (A.RWF_APPEND | A.RWF_NOAPPEND)) throw new KError(E.INVAL);
    if (flags & A.RWF_NOWAIT && !(file instanceof PipeEnd || file instanceof Socket)) throw new KError(E.OPNOTSUPP);
    return file;
  };

  h[K.rwf_check] = (task, fd: number, flags: number, write: number) => {
    rwfFile(task, fd, flags, write !== 0);
    return 0;
  };

  // `pos` -1: at the file's offset, which moves.
  h[K.rwf_write] = (task, fd: number, data: Uint8Array, pos: number, flags: number) => {
    const file = rwfFile(task, fd, flags, true);
    const append = flags & A.RWF_APPEND ? A.O_APPEND : 0;
    const saved = file.flags;
    if (flags & (A.RWF_APPEND | A.RWF_NOAPPEND)) file.flags = (saved & ~A.O_APPEND) | append;
    const restore = (): void => {
      file.flags = (file.flags & ~A.O_APPEND) | (saved & A.O_APPEND);
    };
    let r: number | Promise<number>;
    try {
      const fit = k.limits.fitWrite(task, file, pos < 0 ? -1 : pos, data);
      r = pos < 0 ? (file instanceof PipeEnd ? file.write(task, fit, task.server !== null) : file.write(task, fit)) : file.pwriteAsync(fit, pos);
    } catch (err) {
      restore();
      throw err;
    }
    if (!(r instanceof Promise)) {
      restore();
      return r;
    }
    return r.finally(restore);
  };
  // --- preadv2, pwritev2 (end) ---

  /** A file that has an offset: no O_PATH one, which Linux's fdget_pos() does not take (lseek, getdents64). */
  const positioned = (task: Task, fd: number): File => {
    const file = task.proc.fds.get(fd);
    if (file.flags & A.O_PATH) throw new KError(E.BADF);
    return file;
  };

  h[K.lseek] = (task, fd: number, offset: number, whence: number) => positioned(task, fd).seek(offset, whence);

  const statAt = (task: Task, dirfd: number, path: string, flags: number): KStat => {
    if (path === '' && flags & A.AT_EMPTY_PATH) {
      if (dirfd === A.AT_FDCWD) return inodeAt(task, dirfd, path, flags).stat();
      return task.proc.fds.get(dirfd).stat();
    }
    return vfs.stat(task.proc.fs, k.baseFor(task, dirfd, path), path, flags, task);
  };

  // (fstat reads no offset: a thread that reads the file without the kernel goes on, FdTable.held.)
  h[K.fstat] = (task, fd: number) => task.proc.fds.held(fd).file.stat() as unknown as KValue;
  h[K.fstatat] = (task, dirfd: number, path: string, flags: number) => statAt(task, dirfd, path, flags) as unknown as KValue;
  h[K.fstat_fixed] = (task, fd: number) => packStat(task.proc.fds.held(fd).file.stat());
  h[K.fstatat_fixed] = (task, dirfd: number, path: string, flags: number) => packStat(statAt(task, dirfd, path, flags));

  // At most what the reply holds: an entry encodes in under 3 times its record (59 bytes and its name against at
  // least 24, or 20 and its name). Linux fills less than the buffer too; a larger one moved past what could not be sent (K29).
  h[K.getdents] = (task, fd: number, maxBytes: number) => {
    return positioned(task, fd).readdir(Math.min(maxBytes >>> 0, MAX_IO_BYTES >>> 2)) as unknown as KValue;
  };

  h[K.readlinkat] = (task, dirfd: number, path: string) => {
    return vfs.readlink(task.proc.fs, k.baseFor(task, dirfd, path), path, task);
  };

  h[K.mkdirat] = (task, dirfd: number, path: string, mode: number) =>
    settle(() => vfs.mkdir(task.proc.fs, task.proc.cred, k.baseFor(task, dirfd, path), path, mode, task));

  // Linux takes the device number as an unsigned int (musl masks it so too): the rest is dropped, and an image holds it (K15).
  h[K.mknodat] = (task, dirfd: number, path: string, mode: number, dev: number) =>
    settle(() => vfs.mknod(task.proc.fs, task.proc.cred, k.baseFor(task, dirfd, path), path, mode, Number(dev) >>> 0, task));

  h[K.unlinkat] = (task, dirfd: number, path: string, flags: number) => {
    const base = k.baseFor(task, dirfd, path);
    return settle(() => {
      if (flags & A.AT_REMOVEDIR) vfs.rmdir(task.proc.fs, task.proc.cred, base, path, task);
      else vfs.unlink(task.proc.fs, task.proc.cred, base, path, task);
    });
  };

  h[K.renameat] = (task, oldDirfd: number, oldPath: string, newDirfd: number, newPath: string, flags: number) =>
    settle(() =>
      vfs.rename(
        task.proc.fs,
        task.proc.cred,
        k.baseFor(task, oldDirfd, oldPath),
        oldPath,
        k.baseFor(task, newDirfd, newPath),
        newPath,
        flags,
        task,
      ),
    );

  h[K.symlinkat] = (task, target: string, dirfd: number, path: string) => {
    vfs.symlink(task.proc.fs, task.proc.cred, target, k.baseFor(task, dirfd, path), path, task);
    return 0;
  };

  h[K.linkat] = (task, oldDirfd: number, oldPath: string, newDirfd: number, newPath: string, flags: number) => {
    vfs.link(
      task.proc.fs,
      task.proc.cred,
      k.baseFor(task, oldDirfd, oldPath),
      oldPath,
      k.baseFor(task, newDirfd, newPath),
      newPath,
      (flags & A.AT_SYMLINK_FOLLOW) !== 0,
      task,
    );
    return 0;
  };

  h[K.fchmod] = (task, fd: number, mode: number) => {
    const file = task.proc.fds.get(fd);
    if (!file.inode) throw new KError(E.INVAL);
    vfs.chmod(file.inode, task.proc.cred, mode, task);
    k.audit?.changedAt(task, 'chmod', file.path, { mode });
    return 0;
  };

  h[K.fchmodat] = (task, dirfd: number, path: string, mode: number, flags: number) => {
    flags &= ~A.AT_SYMLINK_NOFOLLOW;
    vfs.chmod(inodeAt(task, dirfd, path, flags), task.proc.cred, mode, task);
    if (k.audit) k.audit.changedAt(task, 'chmod', pathAt(task, dirfd, path, flags), { mode });
    return 0;
  };

  h[K.fchown] = (task, fd: number, uid: number, gid: number) => {
    const file = task.proc.fds.get(fd);
    if (!file.inode) return 0;
    vfs.chown(file.inode, task.proc.cred, uid, gid, task);
    k.audit?.changedAt(task, 'chown', file.path);
    return 0;
  };

  h[K.fchownat] = (task, dirfd: number, path: string, uid: number, gid: number, flags: number) => {
    vfs.chown(inodeAt(task, dirfd, path, flags), task.proc.cred, uid, gid, task);
    if (k.audit) k.audit.changedAt(task, 'chown', pathAt(task, dirfd, path, flags));
    return 0;
  };

  // times: [atimeMs, atimeFlag, mtimeMs, mtimeFlag] or null for "now".
  h[K.utimensat] = (task, dirfd: number, path: string | null, times: number[] | null, flags: number) => {
    // Linux: both UTIME_OMIT is 0 before anything is looked up.
    if (times && times[1] === A.UTIME_OMIT && times[3] === A.UTIME_OMIT) return 0;
    let inode: Inode;
    if (path === null) {
      const f = task.proc.fds.get(dirfd);
      if (!f.inode) throw new KError(E.BADF);
      inode = f.inode;
    } else inode = inodeAt(task, dirfd, path, flags);
    const cred = task.proc.cred;
    if (cred.euid !== 0 && cred.euid !== inode.uid) vfs.mayAccess(inode, cred, A.W_OK);
    if (!times) vfs.utimes(inode, cred, null, null, 0, 0, task);
    else vfs.utimes(inode, cred, times[0], times[2], times[1], times[3], task);
    return 0;
  };

  h[K.ftruncate] = (task, fd: number, size: number) => {
    const file = task.proc.fds.get(fd);
    if (!file.writable) throw new KError(E.INVAL);
    if (size < 0) throw new KError(E.INVAL);
    if (file.inode?.isRegular) k.limits.fileSizeTo(task, file.inode, size);
    return settle(() => file.truncate(size));
  };

  h[K.truncate] = (task, path: string, size: number) => {
    const inode = vfs.resolveInode(task.proc.fs, task.proc.fs.cwd, path, true, task);
    if (inode.isRegular) k.limits.fileSizeTo(task, inode, size);
    return settle(() => vfs.truncate(inode, task.proc.cred, size));
  };

  h[K.fallocate] = (task, fd: number, mode: number, offset: number, len: number) => {
    const file = task.proc.fds.get(fd);
    if (!file.writable || !file.inode || !file.inode.isRegular) throw new KError(E.BADF);
    if (mode & ~1) throw new KError(E.OPNOTSUPP);
    if (offset < 0 || len <= 0) throw new KError(E.INVAL);
    k.limits.fileSizeTo(task, file.inode, offset + len);
    // FALLOC_FL_KEEP_SIZE (1) preallocates without growing the file: nothing to do.
    if (!(mode & 1) && offset + len > file.inode.size) file.inode.truncate(offset + len);
    return 0;
  };

  h[K.faccessat] = (task, dirfd: number, path: string, mode: number, flags: number) => {
    const inode = inodeAt(task, dirfd, path, flags & (A.AT_SYMLINK_NOFOLLOW | A.AT_EMPTY_PATH));
    vfs.access(inode, task.proc.cred, mode, (flags & A.AT_EACCESS) !== 0, task);
    return 0;
  };

  h[K.chdir] = (task, path: string) => chdir(vfs, task, path);

  h[K.fchdir] = (task, fd: number) => fchdir(task, fd);

  h[K.chroot] = (task, path: string) => {
    const proc = task.proc;
    if (proc.cred.euid !== 0) throw new KError(E.PERM);
    const r = vfs.walk(proc.fs, proc.fs.cwd, path, true, task);
    if (!r.path[r.path.length - 1].inode.isDir) throw new KError(E.NOTDIR);
    proc.fs = { ...proc.fs, root: r.path };
    return 0;
  };

  h[K.getcwd] = (task) => {
    const { cwd, root } = task.proc.fs;
    // Report the cwd relative to the process root.
    if (cwd.length <= root.length) return '/';
    let s = '';
    for (let i = root.length; i < cwd.length; i++) s += '/' + cwd[i].name;
    return s;
  };

  h[K.umask] = (task, mask: number) => {
    const old = task.proc.fs.umask;
    task.proc.fs = { ...task.proc.fs, umask: mask & 0o777 };
    return old;
  };

  h[K.dup] = (task, fd: number) => {
    const fds = task.proc.fds;
    return fds.alloc(fds.get(fd), false);
  };

  h[K.dup3] = (task, oldfd: number, newfd: number, flags: number) => {
    const fds = task.proc.fds;
    const file = fds.get(oldfd);
    if (oldfd === newfd) throw new KError(E.INVAL);
    fds.install(newfd, file, (flags & A.O_CLOEXEC) !== 0);
    return newfd;
  };

  /** fcntl's record locks (fs/locks.ts), with Linux's checks and errors (fs/locks.c). */
  const recordLock = (task: Task, file: File, cmd: number, lk: KFlock): KValue | Promise<KValue> => {
    const ofd = cmd === A.F_OFD_GETLK || cmd === A.F_OFD_SETLK || cmd === A.F_OFD_SETLKW;
    const get = cmd === A.F_GETLK || cmd === A.F_OFD_GETLK;
    const inode = file.inode;
    if (typeof lk !== 'object' || lk === null) throw new KError(E.FAULT);
    const type = lk.type;
    if (type !== A.F_RDLCK && type !== A.F_WRLCK && (type !== A.F_UNLCK || get)) throw new KError(E.INVAL);
    if (ofd && lk.pid) throw new KError(E.INVAL);
    if (!inode) return get ? { type: A.F_UNLCK } : 0;
    const whence = lk.whence ?? A.SEEK_SET;
    const base = whence === A.SEEK_SET ? 0 : whence === A.SEEK_CUR ? file.pos : whence === A.SEEK_END ? inode.size : NaN;
    if (Number.isNaN(base)) throw new KError(E.INVAL);
    const len = lk.len ?? 0;
    let start = base + (lk.start ?? 0);
    let end = len > 0 ? start + len - 1 : Infinity;
    if (len < 0) {
      end = start - 1;
      start += len;
    }
    if (start < 0) throw new KError(E.INVAL);
    const owner = ofd ? file : lk.thread ? task : task.proc.fds;
    // A close of any descriptor of the inode gives up the process's locks on it: every close of it is the kernel's
    // from here on (lease.ts). (A lock of the open file itself, F_OFD_* and flock, came through its descriptor.)
    if (!get && !ofd) breakLeases(inode);
    if (get) {
      const c = recordLocks.conflicting(inode, owner, type, start, end);
      return c ? { type: c.type, start: c.start, len: c.end === Infinity ? 0 : c.end - c.start + 1, pid: c.pid } : { type: A.F_UNLCK };
    }
    if ((type === A.F_RDLCK && !file.readable) || (type === A.F_WRLCK && !file.writable)) throw new KError(E.BADF);
    const pid = ofd ? -1 : task.proc.pid;
    if (cmd === A.F_SETLKW || cmd === A.F_OFD_SETLKW) return recordLocks.wait(task, inode, owner, type, start, end, pid, !ofd).then(() => 0);
    if (!recordLocks.set(inode, owner, type, start, end, pid)) throw new KError(E.AGAIN);
    return 0;
  };

  h[K.fcntl] = (task, fd: number, cmd: number, arg: number | KFlock) => {
    const fds = task.proc.fds;
    // The descriptor's own flag and the file's flags are neither its offset nor a second reference to it.
    const entry = cmd === A.F_GETFD || cmd === A.F_SETFD || cmd === A.F_GETFL ? fds.held(fd) : fds.entry(fd);
    const file = entry.file;
    switch (cmd) {
      case A.F_GETLK:
      case A.F_SETLK:
      case A.F_SETLKW:
      case A.F_OFD_GETLK:
      case A.F_OFD_SETLK:
      case A.F_OFD_SETLKW:
        return recordLock(task, file, cmd, arg as KFlock);
    }
    arg = arg as number;
    switch (cmd) {
      case A.F_DUPFD:
        if (arg < 0 || arg >= fds.limit) throw new KError(E.INVAL);
        return fds.alloc(file, false, arg);
      case A.F_DUPFD_CLOEXEC:
        if (arg < 0 || arg >= fds.limit) throw new KError(E.INVAL);
        return fds.alloc(file, true, arg);
      case A.F_GETFD:
        return entry.cloexec ? A.FD_CLOEXEC : 0;
      case A.F_SETFD:
        entry.cloexec = (arg & A.FD_CLOEXEC) !== 0;
        return 0;
      case A.F_GETFL:
        return (file.flags & ~CREATION_FLAGS) | A.O_LARGEFILE;
      case A.F_SETFL:
        file.flags = (file.flags & ~SETTABLE_FLAGS) | (arg & SETTABLE_FLAGS);
        return 0;
      case A.F_GETOWN:
      case A.F_SETOWN:
        return 0;
      case A.F_GETPIPE_SZ:
        if (file instanceof PipeEnd) return file.pipe.capacity;
        throw new KError(E.BADF);
      case A.F_SETPIPE_SZ:
        if (file instanceof PipeEnd) {
          if (arg < 0) throw new KError(E.INVAL);
          if (arg > PIPE_MAX_SIZE && task.proc.cred.euid !== 0) throw new KError(E.PERM);
          let size = PIPE_BUF;
          const want = Math.min(arg, task.proc.cred.euid === 0 ? PIPE_USER_SOFT : PIPE_MAX_SIZE);
          while (size < want) size <<= 1;
          file.pipe.setCapacity(size);
          return size;
        }
        throw new KError(E.BADF);
      case A.F_ADD_SEALS:
        addSeals(file, arg);
        return 0;
      case A.F_GET_SEALS:
        return getSeals(file);
      default:
        throw new KError(E.INVAL);
    }
  };

  h[K.ioctl] = (task, fd: number, request: number, arg: KValue) => {
    // FIONREAD alone reads the file's offset (isatty() of a regular file is ENOTTY either way).
    const entry = request >>> 0 === A.FIONREAD ? task.proc.fds.entry(fd) : task.proc.fds.held(fd);
    const file = entry.file;
    switch (request >>> 0) {
      case A.FIONBIO:
        if (Number(arg)) file.flags |= A.O_NONBLOCK;
        else file.flags &= ~A.O_NONBLOCK;
        return 0;
      case A.FIOCLEX:
        entry.cloexec = true;
        return 0;
      case A.FIONCLEX:
        entry.cloexec = false;
        return 0;
      case A.FIONREAD:
        if (file.inode && file.inode.isRegular) return Math.max(0, file.inode.size - file.pos);
        break;
      case A.FICLONE: {
        const src = task.proc.fds.get(Number(arg));
        if (file.inode?.isDir || src.inode?.isDir) throw new KError(E.ISDIR);
        if (!src.readable || !file.writable || file.flags & A.O_APPEND) throw new KError(E.BADF);
        if (!src.inode || !file.inode || src.inode.sb !== file.inode.sb) throw new KError(E.XDEV);
        if (!src.inode.isRegular || !file.inode.isRegular) throw new KError(E.INVAL);
        throw new KError(E.OPNOTSUPP);
      }
      case A.FICLONERANGE:
      case A.FIDEDUPERANGE:
        if (file.inode?.isDir) throw new KError(E.ISDIR);
        if ((request >>> 0) === A.FICLONERANGE && (!file.writable || file.flags & A.O_APPEND)) throw new KError(E.BADF);
        throw new KError(E.OPNOTSUPP);
      default:
        break;
    }
    return file.ioctl(task, request, arg);
  };

  h[K.pipe2] = (task, flags: number) => {
    if (flags & ~(A.O_CLOEXEC | A.O_NONBLOCK | A.O_DIRECT)) throw new KError(E.INVAL);
    const fds = task.proc.fds;
    const pipe = k.newPipe(task);
    const kill = (t: Task, sig: number): void => {
      k.sendSignalToTask(t, sig, userSigInfo(t, sig));
    };
    const status = flags & A.O_NONBLOCK;
    const r = new PipeEnd(pipe, A.O_RDONLY | status, kill);
    const w = new PipeEnd(pipe, A.O_WRONLY | status, kill);
    const cloexec = (flags & A.O_CLOEXEC) !== 0;
    let rfd = -1;
    try {
      rfd = fds.alloc(r, cloexec);
      return [rfd, fds.alloc(w, cloexec)];
    } catch (err) {
      if (rfd >= 0) fds.close(rfd);
      else {
        r.ref();
        r.unref();
      }
      w.ref();
      w.unref();
      throw err;
    }
  };

  /**
   * poll(): `fds` and `events` are parallel arrays. A temporary signal mask
   * may be installed for the duration of the wait (ppoll / pselect).
   */
  h[K.poll] = async (task, fdList: number[], events: number[], timeoutMs: number, mask: bigint | null) => {
    const fds = task.proc.fds;
    const n = fdList.length;
    const revents: number[] = new Array(n).fill(0);
    const files: (File | null | undefined)[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const fd = fdList[i];
      files[i] = fd < 0 ? null : fds.has(fd) ? fds.get(fd) : undefined;
    }
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    await withSigmask(k, task, mask, async () => {
      for (;;) {
        let ready = 0;
        for (let i = 0; i < n; i++) {
          const f = files[i];
          let r = 0;
          if (f === undefined) r = A.POLLNVAL;
          else if (f !== null) r = f.poll() & (events[i] | A.POLLERR | A.POLLHUP | A.POLLNVAL);
          revents[i] = r;
          if (r) ready++;
        }
        if (ready > 0) break;
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const queues: WaitQueue[] = [];
        for (const f of files) if (f) for (const q of f.pollQueues()) if (!queues.includes(q)) queues.push(q);
        await sleepOn(task, queues, remaining === Infinity ? undefined : remaining);
      }
    });
    return revents;
  };

  h[K.fsync] = (task, fd: number) => {
    const done = task.proc.fds.get(fd).fsync();
    return done ? done.then(() => 0) : 0;
  };

  h[K.statfs] = (task, path: string) => {
    const r = vfs.walk(task.proc.fs, task.proc.fs.cwd, path, true, task);
    return r.file ? statfsFile(vfs, r.file) : statfsPath(vfs, r.path);
  };

  h[K.fstatfs] = (task, fd: number) => statfsFile(vfs, task.proc.fds.get(fd));

  h[K.flock] = (task, fd: number, op: number) => {
    const file = task.proc.fds.get(fd);
    return file.inode ? flock(task, file.inode, file, op) : 0;
  };
}
