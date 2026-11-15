// The virtual filesystem switch: mount table, path resolution and the
// path-based operations that syscalls and the host API are built from.

import {
  AT_SYMLINK_NOFOLLOW,
  IN_ACCESS,
  IN_ATTRIB,
  IN_MODIFY,
  IN_OPEN,
  O_ACCMODE,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOFOLLOW,
  O_PATH,
  O_RDONLY,
  O_TRUNC,
  O_WRONLY,
  R_OK,
  S_IFMT,
  S_IFREG,
  UTIME_NOW,
  UTIME_OMIT,
  W_OK,
  X_OK,
} from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { fsnotify } from '../inotify.ts';
import type { Cred, FsContext, Task } from '../task.ts';
import { DirFile, File, type Path } from './file.ts';
import type { Inode, SuperBlock } from './inode.ts';

const MAX_SYMLINK_DEPTH = 40;
const PATH_MAX = 4096;
const NAME_MAX = 255;

export interface Lookup {
  path: Path;
  /** Set when the path ended in a magic link to a path-less open file. */
  file: File | null;
}

export interface ParentLookup {
  dir: Path;
  name: string;
  /** The path had a trailing slash (the target must be a directory). */
  mustBeDir: boolean;
}

/** Path-less placeholder used by O_PATH opens of non-directories. */
class PathFile extends File {
  constructor(inode: Inode, flags: number) {
    super(flags);
    this.inode = inode;
  }
}

export class Vfs {
  readonly rootSb: SuperBlock;
  readonly root: Path;
  private readonly mounts = new Map<Inode, SuperBlock>();
  private readonly mountInfo: { path: string; sb: SuperBlock }[] = [];

  constructor(rootSb: SuperBlock) {
    this.rootSb = rootSb;
    this.root = [{ name: '', inode: rootSb.root }];
    this.mountInfo.push({ path: '/', sb: rootSb });
  }

  rootContext(): FsContext {
    return { root: this.root, cwd: this.root, umask: 0o022 };
  }

  listMounts(): { path: string; sb: SuperBlock }[] {
    return this.mountInfo;
  }

  /** Mounts `sb` on the existing directory `path`. */
  mount(path: string, sb: SuperBlock): void {
    const ctx = this.rootContext();
    const at = this.walk(ctx, this.root, path, true, null).path;
    const inode = at[at.length - 1].inode;
    if (!inode.isDir) throw new KError(E.NOTDIR);
    this.mounts.set(inode, sb);
    this.mountInfo.push({ path, sb });
  }

  isMountPoint(inode: Inode): boolean {
    return this.mounts.has(inode);
  }

  // --- permissions ------------------------------------------------------

  mayAccess(inode: Inode, cred: Cred, mask: number): void {
    if (cred.euid === 0) {
      // root: everything except executing a file with no execute bits at all.
      if (mask & X_OK && !inode.isDir && !(inode.mode & 0o111)) throw new KError(E.ACCES);
      return;
    }
    let perm: number;
    if (cred.euid === inode.uid) perm = (inode.mode >> 6) & 7;
    else if (cred.egid === inode.gid || cred.groups.includes(inode.gid)) perm = (inode.mode >> 3) & 7;
    else perm = inode.mode & 7;
    if ((perm & mask) !== mask) throw new KError(E.ACCES);
  }

  // --- path resolution ----------------------------------------------------

  /**
   * Resolves `path` starting from `base` (ignored for absolute paths).
   * Throws ENOENT etc. when any component, including the last, is missing.
   */
  walk(ctx: FsContext, base: Path, path: string, followLast: boolean, task: Task | null): Lookup {
    if (path.length === 0) throw new KError(E.NOENT);
    if (path.length >= PATH_MAX) throw new KError(E.NAMETOOLONG);
    const depth = { n: 0 };
    return this.doWalk(ctx, base, path, followLast, task, depth);
  }

  private doWalk(
    ctx: FsContext,
    base: Path,
    path: string,
    followLast: boolean,
    task: Task | null,
    depth: { n: number },
  ): Lookup {
    const cur: Path = path.charCodeAt(0) === 47 ? ctx.root.slice() : base.slice();
    const parts = path.split('/');
    const cred = task ? task.proc.cred : null;
    // Index of the last component that names something.
    let last = parts.length - 1;
    while (last >= 0 && parts[last] === '') last--;
    const trailingSlash = last < parts.length - 1 && last >= 0;

    for (let i = 0; i <= last; i++) {
      const name = parts[i];
      if (name === '') continue;
      const top = cur[cur.length - 1].inode;
      if (!top.isDir) throw new KError(E.NOTDIR);
      if (name === '.') continue;
      if (name === '..') {
        if (cur.length > ctx.root.length) cur.pop();
        continue;
      }
      if (name.length > NAME_MAX) throw new KError(E.NAMETOOLONG);
      if (cred && cred.euid !== 0) this.mayAccess(top, cred, X_OK);
      let child = top.lookup(name, task);
      if (!child) throw new KError(E.NOENT);
      const mounted = this.mounts.get(child);
      if (mounted) child = mounted.root;

      const isLast = i === last;
      if (child.isSymlink && (!isLast || followLast || trailingSlash)) {
        if (++depth.n > MAX_SYMLINK_DEPTH) throw new KError(E.LOOP);
        const target = child.followToFile(task);
        if (target) {
          if (target.path) {
            // The magic link points at something that has a path: continue there.
            const rest = parts.slice(i + 1).join('/');
            const next = target.path.slice();
            if (rest === '' || isLast) {
              if (trailingSlash && !next[next.length - 1].inode.isDir) throw new KError(E.NOTDIR);
              return { path: next, file: null };
            }
            return this.doWalk(ctx, next, rest, followLast, task, depth);
          }
          if (!isLast) throw new KError(E.NOTDIR);
          cur.push({ name, inode: child });
          return { path: cur, file: target };
        }
        const link = child.readlink(task);
        if (link.length === 0) throw new KError(E.NOENT);
        const rest = parts.slice(i + 1).join('/');
        // Keep a trailing slash: "link/" must resolve to a directory.
        const next = rest.length > 0 ? link + '/' + rest : trailingSlash ? link + '/' : link;
        return this.doWalk(ctx, cur, next, followLast, task, depth);
      }
      cur.push({ name, inode: child });
    }
    if (trailingSlash && !cur[cur.length - 1].inode.isDir) throw new KError(E.NOTDIR);
    return { path: cur, file: null };
  }

  /**
   * Resolves everything but the final component, for operations that create
   * or remove a name.
   */
  walkParent(ctx: FsContext, base: Path, path: string, task: Task | null): ParentLookup {
    if (path.length === 0) throw new KError(E.NOENT);
    if (path.length >= PATH_MAX) throw new KError(E.NAMETOOLONG);
    let end = path.length;
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--;
    const mustBeDir = end < path.length;
    const trimmed = path.slice(0, end);
    const slash = trimmed.lastIndexOf('/');
    let dirPart: string;
    let name: string;
    if (slash < 0) {
      dirPart = '.';
      name = trimmed;
    } else {
      dirPart = slash === 0 ? '/' : trimmed.slice(0, slash);
      name = trimmed.slice(slash + 1);
    }
    if (name.length > NAME_MAX) throw new KError(E.NAMETOOLONG);
    const dir = this.walk(ctx, base, dirPart, true, task).path;
    if (!dir[dir.length - 1].inode.isDir) throw new KError(E.NOTDIR);
    return { dir, name, mustBeDir };
  }

  /** Looks up `name` in a directory path, crossing mount points. */
  private child(dir: Path, name: string, task: Task | null): Inode | null {
    const d = dir[dir.length - 1].inode;
    let child = d.lookup(name, task);
    if (!child) return null;
    const mounted = this.mounts.get(child);
    if (mounted) child = mounted.root;
    return child;
  }

  private checkWritableDir(dir: Path, cred: Cred): Inode {
    const d = dir[dir.length - 1].inode;
    if (d.sb.readOnly) throw new KError(E.ROFS);
    this.mayAccess(d, cred, W_OK | X_OK);
    return d;
  }

  private static specialName(name: string): boolean {
    return name === '' || name === '.' || name === '..';
  }

  // --- operations -----------------------------------------------------------

  async open(
    ctx: FsContext,
    cred: Cred,
    base: Path,
    path: string,
    flags: number,
    mode: number,
    task: Task | null,
  ): Promise<File> {
    let lookup: Lookup;
    let created = false;
    if (flags & O_CREAT) {
      const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task);
      if (Vfs.specialName(name)) {
        lookup = this.walk(ctx, base, path, true, task);
      } else {
        let child = this.child(dir, name, task);
        if (child && child.isSymlink && !(flags & O_NOFOLLOW)) {
          if (flags & O_EXCL) throw new KError(E.EXIST);
          // open(O_CREAT) through a symlink creates the link's target.
          return this.openThroughSymlink(ctx, cred, dir, child, flags, mode, task, 0);
        }
        if (child) {
          if (flags & O_EXCL) throw new KError(E.EXIST);
        } else {
          if (mustBeDir) throw new KError(E.ISDIR);
          const d = this.checkWritableDir(dir, cred);
          child = d.create(name, mode & ~ctx.umask & 0o7777, cred);
          created = true;
        }
        lookup = { path: [...dir, { name, inode: child }], file: null };
      }
    } else {
      lookup = this.walk(ctx, base, path, !(flags & O_NOFOLLOW), task);
    }
    return this.openResolved(lookup, cred, flags, task, created);
  }

  private async openThroughSymlink(
    ctx: FsContext,
    cred: Cred,
    dir: Path,
    link: Inode,
    flags: number,
    mode: number,
    task: Task | null,
    depth: number,
  ): Promise<File> {
    if (depth > MAX_SYMLINK_DEPTH) throw new KError(E.LOOP);
    const magic = link.followToFile(task);
    if (magic) return magic;
    const target = link.readlink(task);
    const { dir: tdir, name, mustBeDir } = this.walkParent(ctx, dir, target, task);
    if (Vfs.specialName(name)) {
      return this.openResolved(this.walk(ctx, dir, target, true, task), cred, flags, task, false);
    }
    let child = this.child(tdir, name, task);
    let created = false;
    if (child && child.isSymlink) {
      return this.openThroughSymlink(ctx, cred, tdir, child, flags, mode, task, depth + 1);
    }
    if (!child) {
      if (mustBeDir) throw new KError(E.ISDIR);
      const d = this.checkWritableDir(tdir, cred);
      child = d.create(name, mode & ~ctx.umask & 0o7777, cred);
      created = true;
    }
    return this.openResolved({ path: [...tdir, { name, inode: child }], file: null }, cred, flags, task, created);
  }

  private async openResolved(
    lookup: Lookup,
    cred: Cred,
    flags: number,
    task: Task | null,
    created: boolean,
  ): Promise<File> {
    if (lookup.file) return lookup.file;
    const path = lookup.path;
    const inode = path[path.length - 1].inode;
    const acc = flags & O_ACCMODE;

    if (inode.isSymlink) {
      if (flags & O_PATH) return this.attach(new PathFile(inode, flags), path);
      throw new KError(E.LOOP);
    }
    if (inode.isDir) {
      if (!(flags & O_PATH) && (acc !== O_RDONLY || flags & O_CREAT)) throw new KError(E.ISDIR);
      if (!(flags & O_PATH)) this.mayAccess(inode, cred, R_OK);
      const dir = new DirFile(inode, path, flags, task);
      if (!(flags & O_PATH)) fsnotify(inode, IN_OPEN);
      return dir;
    }
    if (flags & O_DIRECTORY) throw new KError(E.NOTDIR);
    if (flags & O_PATH) return this.attach(new PathFile(inode, flags), path);

    if (!created) {
      let mask = 0;
      if (acc !== O_WRONLY) mask |= R_OK;
      if (acc !== O_RDONLY) mask |= W_OK;
      this.mayAccess(inode, cred, mask);
    }
    if (acc !== O_RDONLY && inode.sb.readOnly && inode.isRegular) throw new KError(E.ROFS);

    if (inode.isRegular) {
      if (flags & O_TRUNC && acc !== O_RDONLY && !created) inode.truncate(0);
      const pending = inode.load();
      if (pending) await pending;
    }
    const file = await inode.open(flags, task);
    this.attach(file, path);
    fsnotify(inode, IN_OPEN);
    return file;
  }

  private attach(file: File, path: Path): File {
    if (!file.path) file.path = path;
    // Device and FIFO files report the node they were opened through (fstat, ttyname).
    if (!file.inode) file.inode = path[path.length - 1].inode;
    return file;
  }

  /** stat by path. */
  stat(ctx: FsContext, base: Path, path: string, flags: number, task: Task | null): KStat {
    const r = this.walk(ctx, base, path, !(flags & AT_SYMLINK_NOFOLLOW), task);
    if (r.file) return r.file.stat();
    return r.path[r.path.length - 1].inode.stat();
  }

  resolveInode(ctx: FsContext, base: Path, path: string, follow: boolean, task: Task | null): Inode {
    const r = this.walk(ctx, base, path, follow, task);
    if (r.file && r.file.inode) return r.file.inode;
    return r.path[r.path.length - 1].inode;
  }

  mkdir(ctx: FsContext, cred: Cred, base: Path, path: string, mode: number, task: Task | null): Inode {
    const { dir, name } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name)) throw new KError(E.EXIST);
    if (this.child(dir, name, task)) throw new KError(E.EXIST);
    const d = this.checkWritableDir(dir, cred);
    return d.mkdir(name, mode & ~ctx.umask & 0o7777, cred);
  }

  mknod(
    ctx: FsContext,
    cred: Cred,
    base: Path,
    path: string,
    mode: number,
    rdev: number,
    task: Task | null,
  ): Inode {
    const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name) || this.child(dir, name, task)) throw new KError(E.EXIST);
    if (mustBeDir) throw new KError(E.NOENT);
    const d = this.checkWritableDir(dir, cred);
    const type = mode & S_IFMT || S_IFREG;
    return d.mknod(name, type | (mode & ~ctx.umask & 0o7777), rdev, cred);
  }

  symlink(ctx: FsContext, cred: Cred, target: string, base: Path, path: string, task: Task | null): Inode {
    if (target.length === 0) throw new KError(E.NOENT);
    const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name) || this.child(dir, name, task)) throw new KError(E.EXIST);
    if (mustBeDir) throw new KError(E.NOENT);
    const d = this.checkWritableDir(dir, cred);
    return d.symlink(name, target, cred);
  }

  link(
    ctx: FsContext,
    cred: Cred,
    oldBase: Path,
    oldPath: string,
    newBase: Path,
    newPath: string,
    follow: boolean,
    task: Task | null,
  ): void {
    const src = this.resolveInode(ctx, oldBase, oldPath, follow, task);
    if (src.isDir) throw new KError(E.PERM);
    const { dir, name, mustBeDir } = this.walkParent(ctx, newBase, newPath, task);
    if (Vfs.specialName(name) || this.child(dir, name, task)) throw new KError(E.EXIST);
    if (mustBeDir) throw new KError(E.NOENT);
    const d = this.checkWritableDir(dir, cred);
    d.link(name, src);
  }

  unlink(ctx: FsContext, cred: Cred, base: Path, path: string, task: Task | null): void {
    const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name)) throw new KError(E.ISDIR);
    const d = dir[dir.length - 1].inode;
    const raw = d.lookup(name, task);
    if (!raw) throw new KError(E.NOENT);
    if (this.mounts.has(raw)) throw new KError(E.BUSY);
    if (raw.isDir) throw new KError(E.ISDIR);
    if (mustBeDir) throw new KError(E.NOTDIR);
    this.checkWritableDir(dir, cred);
    d.unlink(name);
  }

  rmdir(ctx: FsContext, cred: Cred, base: Path, path: string, task: Task | null): void {
    const { dir, name } = this.walkParent(ctx, base, path, task);
    if (name === '.') throw new KError(E.INVAL);
    if (name === '..') throw new KError(E.NOTEMPTY);
    if (name === '') throw new KError(E.BUSY);
    const d = dir[dir.length - 1].inode;
    const raw = d.lookup(name, task);
    if (!raw) throw new KError(E.NOENT);
    if (this.mounts.has(raw)) throw new KError(E.BUSY);
    if (!raw.isDir) throw new KError(E.NOTDIR);
    this.checkWritableDir(dir, cred);
    d.rmdir(name);
  }

  rename(
    ctx: FsContext,
    cred: Cred,
    oldBase: Path,
    oldPath: string,
    newBase: Path,
    newPath: string,
    flags: number,
    task: Task | null,
  ): void {
    const from = this.walkParent(ctx, oldBase, oldPath, task);
    const to = this.walkParent(ctx, newBase, newPath, task);
    if (Vfs.specialName(from.name) || Vfs.specialName(to.name)) throw new KError(E.BUSY);
    const fromDir = from.dir[from.dir.length - 1].inode;
    const toDir = to.dir[to.dir.length - 1].inode;
    const src = fromDir.lookup(from.name, task);
    if (!src) throw new KError(E.NOENT);
    if (this.mounts.has(src)) throw new KError(E.BUSY);
    if ((from.mustBeDir || to.mustBeDir) && !src.isDir) throw new KError(E.NOTDIR);
    const dst = toDir.lookup(to.name, task);
    if (dst && this.mounts.has(dst)) throw new KError(E.BUSY);
    if (fromDir.sb !== toDir.sb) throw new KError(E.XDEV);
    this.checkWritableDir(from.dir, cred);
    this.checkWritableDir(to.dir, cred);
    // Moving a directory into one of its own descendants is not allowed.
    if (src.isDir && to.dir.some((n) => n.inode === src)) throw new KError(E.INVAL);
    fromDir.rename(from.name, toDir, to.name, flags);
  }

  readlink(ctx: FsContext, base: Path, path: string, task: Task | null): string {
    const r = this.walk(ctx, base, path, false, task);
    const inode = r.path[r.path.length - 1].inode;
    if (!inode.isSymlink) throw new KError(E.INVAL);
    return inode.readlink(task);
  }

  chmod(inode: Inode, cred: Cred, mode: number): void {
    if (cred.euid !== 0 && cred.euid !== inode.uid) throw new KError(E.PERM);
    if (inode.sb.readOnly) throw new KError(E.ROFS);
    inode.mode = (inode.mode & S_IFMT) | (mode & 0o7777);
    inode.ctime = Date.now();
    fsnotify(inode, IN_ATTRIB);
  }

  chown(inode: Inode, cred: Cred, uid: number, gid: number): void {
    if (cred.euid !== 0) {
      const changingUid = uid !== -1 && uid !== inode.uid;
      const allowedGid = gid === -1 || gid === cred.egid || cred.groups.includes(gid);
      if (changingUid || cred.euid !== inode.uid || !allowedGid) throw new KError(E.PERM);
    }
    if (uid !== -1) inode.uid = uid >>> 0;
    if (gid !== -1) inode.gid = gid >>> 0;
    inode.ctime = Date.now();
    fsnotify(inode, IN_ATTRIB);
  }

  /** `atime`/`mtime` are ms since the epoch, or UTIME_NOW / UTIME_OMIT markers. */
  utimes(inode: Inode, atime: number | null, mtime: number | null, atimeFlag: number, mtimeFlag: number): void {
    const now = Date.now();
    if (atimeFlag === UTIME_NOW || atime === null) inode.atime = now;
    else if (atimeFlag !== UTIME_OMIT) inode.atime = atime;
    if (mtimeFlag === UTIME_NOW || mtime === null) inode.mtime = now;
    else if (mtimeFlag !== UTIME_OMIT) inode.mtime = mtime;
    inode.ctime = now;
    // As notify_change() reports it: both times are an attribute change,
    // one alone reads as an access or a modification.
    const a = atime === null || atimeFlag !== UTIME_OMIT ? IN_ACCESS : 0;
    const m = mtime === null || mtimeFlag !== UTIME_OMIT ? IN_MODIFY : 0;
    if (a | m) fsnotify(inode, a && m ? IN_ATTRIB : a | m);
  }

  async truncate(inode: Inode, cred: Cred, size: number): Promise<void> {
    if (inode.isDir) throw new KError(E.ISDIR);
    if (!inode.isRegular) throw new KError(E.INVAL);
    this.mayAccess(inode, cred, W_OK);
    if (size !== 0) {
      const pending = inode.load();
      if (pending) await pending;
    }
    inode.truncate(size);
  }

  access(inode: Inode, cred: Cred, mode: number, useEffective: boolean): void {
    if (mode === 0) return;
    const c: Cred = useEffective ? cred : { ...cred, euid: cred.uid, egid: cred.gid };
    if (mode & W_OK && inode.sb.readOnly && (inode.isRegular || inode.isDir)) throw new KError(E.ROFS);
    this.mayAccess(inode, c, mode & 7);
  }
}
