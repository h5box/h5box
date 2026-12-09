// The virtual filesystem switch: mount table, path resolution and the
// path-based operations that syscalls and the host API are built from.

import {
  AT_SYMLINK_NOFOLLOW,
  IN_ACCESS,
  IN_ATTRIB,
  IN_MODIFY,
  IN_OPEN,
  MS_RDONLY,
  O_ACCMODE,
  O_CREAT,
  O_DIRECTORY,
  O_EXCL,
  O_NOFOLLOW,
  O_PATH,
  O_RDONLY,
  O_TRUNC,
  O_WRONLY,
  RENAME_EXCHANGE,
  RENAME_NOREPLACE,
  R_OK,
  S_IFMT,
  S_IFREG,
  UTIME_NOW,
  UTIME_OMIT,
  W_OK,
  X_OK,
} from '../../shared/abi.ts';
import { osBytesLength } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import type { Audit } from '../audit.ts';
import { fsnotify } from '../inotify.ts';
import type { Cred, FsContext, Task } from '../task.ts';
import { DirFile, File, pathToString, type Path } from './file.ts';
import type { Inode, StatFs, SuperBlock } from './inode.ts';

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
    inode.holdOpen();
  }

  protected release(): void {
    this.inode!.releaseOpen();
  }
}

/** What a new mount is made of (see Vfs.addMount). */
export interface MountSpec {
  sb: SuperBlock;
  /** Top of the mounted tree: `sb.root`, or a node inside `sb` for a bind mount. */
  root?: Inode;
  /** Path of `root` inside its filesystem (mountinfo's fourth field). */
  rootPath?: string;
  /** The device and type that /proc/mounts shows. */
  source?: string;
  fstype?: string;
  /** MS_* flags of the mount (MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC, MS_NOATIME, ...). */
  flags?: number;
  /** Filesystem options shown after the flags, e.g. "size=1024k,mode=755". */
  options?: string;
  /** statfs() for paths on this mount; defaults to the superblock's. */
  statfs?: () => StatFs;
}

/** One entry of the mount table. */
export interface Mount {
  readonly id: number;
  readonly parentId: number;
  /** Mount point as an absolute path ('/' for the root). */
  path: string;
  readonly sb: SuperBlock;
  readonly root: Inode;
  readonly rootPath: string;
  /** The node this mount covers (null for the root mount). */
  over: Inode | null;
  readonly source: string;
  readonly fstype: string;
  flags: number;
  options: string;
  statfs: () => StatFs;
}

/** Most mounts stacked on one another that path resolution follows. */
const MAX_MOUNT_STACK = 64;

export class Vfs {
  readonly rootSb: SuperBlock;
  readonly root: Path;
  /** Mounts by the node they cover. */
  private readonly mounts = new Map<Inode, Mount>();
  /** Mounts by their root node (several bind mounts can share one). */
  private readonly byRoot = new Map<Inode, Mount[]>();
  /** The mount table in mount order, as /proc/mounts lists it. */
  private readonly table: Mount[] = [];
  private nextMountId = 1;
  /** The audit record, when it is on (audit.ts): told of every change made here. */
  audit: Audit | null = null;
  /** Told when the mount table changes, once the display watches it (kernel/display.ts onMounts(): its applications, its places). */
  mountsChanged: (() => void) | null = null;

  constructor(rootSb: SuperBlock, source = '/dev/root') {
    this.rootSb = rootSb;
    this.root = [{ name: '', inode: rootSb.root }];
    this.register({ sb: rootSb, source }, null, '/', 0);
  }

  rootContext(): FsContext {
    return { root: this.root, cwd: this.root, umask: 0o022 };
  }

  listMounts(): readonly Mount[] {
    return this.table;
  }

  /** Mounts `sb` on the existing directory `path` (mounts the kernel makes itself). */
  mount(path: string, sb: SuperBlock, spec: Omit<MountSpec, 'sb'> = {}): Mount {
    const ctx = this.rootContext();
    const at = this.walk(ctx, this.root, path, true, null).path;
    const inode = at[at.length - 1].inode;
    if (!inode.isDir) throw new KError(E.NOTDIR);
    return this.addMount(at, { ...spec, sb });
  }

  /** Mounts on top of the node a resolved path ends at. */
  addMount(at: Path, spec: MountSpec): Mount {
    return this.register(spec, at[at.length - 1].inode, pathToString(at), this.mountOf(at).id);
  }

  private register(spec: MountSpec, over: Inode | null, path: string, parentId: number): Mount {
    const sb = spec.sb;
    // Timestamps follow the box's wall clock.
    sb.clock = this.rootSb.clock;
    const m: Mount = {
      id: this.nextMountId++,
      parentId,
      path,
      sb,
      root: spec.root ?? sb.root,
      rootPath: spec.rootPath ?? '/',
      over,
      source: spec.source ?? sb.fstype,
      fstype: spec.fstype ?? sb.fstype,
      flags: spec.flags ?? 0,
      options: spec.options ?? '',
      statfs: spec.statfs ?? (() => sb.statfs()),
    };
    if (over) this.mounts.set(over, m);
    const same = this.byRoot.get(m.root);
    if (same) same.push(m);
    else this.byRoot.set(m.root, [m]);
    this.table.push(m);
    this.mountsChanged?.();
    return m;
  }

  /** Takes a mount out of the table (umount). */
  removeMount(m: Mount): void {
    if (m.over && this.mounts.get(m.over) === m) this.mounts.delete(m.over);
    const same = this.byRoot.get(m.root);
    if (same) {
      same.splice(same.indexOf(m), 1);
      if (same.length === 0) this.byRoot.delete(m.root);
    }
    const i = this.table.indexOf(m);
    if (i >= 0) this.table.splice(i, 1);
    if (!this.table.some((o) => o.sb === m.sb)) m.sb.release();
    this.mountsChanged?.();
  }

  /** Moves a mount so that it covers the node `at` ends at (MS_MOVE). */
  moveMount(m: Mount, at: Path): void {
    if (m.over && this.mounts.get(m.over) === m) this.mounts.delete(m.over);
    m.over = at[at.length - 1].inode;
    m.path = pathToString(at);
    this.mounts.set(m.over, m);
    this.mountsChanged?.();
  }

  isMountPoint(inode: Inode): boolean {
    return this.mounts.has(inode);
  }

  /** The topmost mount whose root a resolved path ends at, or null if it is no mount's root. */
  mountRootedAt(at: Path): Mount | null {
    const same = this.byRoot.get(at[at.length - 1].inode);
    if (!same) return null;
    const path = pathToString(at);
    for (let i = same.length - 1; i >= 0; i--) if (same[i].path === path) return same[i];
    return null;
  }

  /** The mount a resolved path lies on. */
  mountOf(at: Path): Mount {
    for (let i = at.length - 1; i >= 0; i--) {
      const same = this.byRoot.get(at[i].inode);
      if (!same) continue;
      const path = pathToString(at.slice(0, i + 1));
      for (let j = same.length - 1; j >= 0; j--) if (same[j].path === path) return same[j];
      // Under a chroot paths do not match the table: a filesystem's own root
      // can only be reached through a mount of it.
      for (let j = same.length - 1; j >= 0; j--) if (same[j].root === same[j].sb.root) return same[j];
    }
    const sb = at[at.length - 1].inode.sb;
    for (let i = this.table.length - 1; i >= 0; i--) if (this.table[i].sb === sb) return this.table[i];
    return this.table[0];
  }

  /** Whether changes under a resolved path are refused to `task` acting with `cred`: a read-only filesystem or mount, or a grant it has not got. */
  readOnlyAt(at: Path, cred: Cred, task: Task | null): boolean {
    const sb = at[at.length - 1].inode.sb;
    return sb.readOnly || sb.ungranted(task && task.proc, cred) || (this.mountOf(at).flags & MS_RDONLY) !== 0;
  }

  /** Follows mounts stacked on `inode` to the node that is visible there. */
  private cross(inode: Inode): Inode {
    for (let i = 0; i < MAX_MOUNT_STACK; i++) {
      const m = this.mounts.get(inode);
      if (!m || m.root === inode) break;
      inode = m.root;
    }
    return inode;
  }

  // --- permissions ------------------------------------------------------

  mayAccess(inode: Inode, cred: Cred, mask: number): void {
    // Modes that are made up do not decide whether a file can be executed (SuperBlock.execAll).
    if (inode.sb.execAll && inode.isRegular) mask &= ~X_OK;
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
  walk(ctx: FsContext, base: Path, path: string, followLast: boolean, task: Task | null, depth = { n: 0 }): Lookup {
    if (path.length === 0) throw new KError(E.NOENT);
    if (path.length >= PATH_MAX) throw new KError(E.NAMETOOLONG);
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
      child = this.cross(child);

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
  walkParent(ctx: FsContext, base: Path, path: string, task: Task | null, depth?: { n: number }): ParentLookup {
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
    const dir = this.walk(ctx, base, dirPart, true, task, depth).path;
    if (!dir[dir.length - 1].inode.isDir) throw new KError(E.NOTDIR);
    return { dir, name, mustBeDir };
  }

  /** Looks up `name` in a directory path, crossing mount points. */
  private child(dir: Path, name: string, task: Task | null): Inode | null {
    const d = dir[dir.length - 1].inode;
    const child = d.lookup(name, task);
    if (!child) return null;
    return this.cross(child);
  }

  private checkWritableDir(dir: Path, cred: Cred, task: Task | null): Inode {
    const d = dir[dir.length - 1].inode;
    if (this.readOnlyAt(dir, cred, task)) throw new KError(E.ROFS);
    this.mayAccess(d, cred, W_OK | X_OK);
    return d;
  }

  private static specialName(name: string): boolean {
    return name === '' || name === '.' || name === '..';
  }

  // --- operations -----------------------------------------------------------

  async open(ctx: FsContext, cred: Cred, base: Path, path: string, flags: number, mode: number, task: Task | null): Promise<File> {
    return this.openSoon(ctx, cred, base, path, flags, mode, task);
  }

  /**
   * open(), at once where nothing has to be waited for: the file, or a promise of it where its contents are
   * loaded first or the open itself waits (a FIFO for its other end). For a caller that can use the difference
   * (the openat call: most opens then cost no turn of the kernel's loop); its errors are thrown, or the promise's.
   */
  openSoon(
    ctx: FsContext,
    cred: Cred,
    base: Path,
    path: string,
    flags: number,
    mode: number,
    task: Task | null,
  ): File | Promise<File> {
    let lookup: Lookup;
    let created = false;
    if (flags & O_CREAT) {
      // The links on the way and those to the file to create: 40 in all, as Linux (K11).
      const depth = { n: 0 };
      const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task, depth);
      if (Vfs.specialName(name)) {
        lookup = this.walk(ctx, base, path, true, task);
      } else {
        let child = this.child(dir, name, task);
        if (child && child.isSymlink && !(flags & O_NOFOLLOW)) {
          if (flags & O_EXCL) throw new KError(E.EXIST);
          // open(O_CREAT) through a symlink creates the link's target.
          return this.openThroughSymlink(ctx, cred, dir, child, flags, mode, task, depth);
        }
        if (child) {
          if (flags & O_EXCL) throw new KError(E.EXIST);
        } else {
          if (mustBeDir) throw new KError(E.ISDIR);
          const d = this.checkWritableDir(dir, cred, task);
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

  private openThroughSymlink(
    ctx: FsContext,
    cred: Cred,
    dir: Path,
    link: Inode,
    flags: number,
    mode: number,
    task: Task | null,
    depth: { n: number },
  ): File | Promise<File> {
    if (++depth.n > MAX_SYMLINK_DEPTH) throw new KError(E.LOOP);
    // A magic link (/proc/<pid>/fd/<n>) is opened as walk() takes it, checked as any open is (openResolved()).
    const magic = link.followToFile(task);
    if (magic) return this.openResolved(magic.path ? { path: magic.path.slice(), file: null } : { path: [...dir, { name: '', inode: link }], file: magic }, cred, flags, task, false);
    const target = link.readlink(task);
    const { dir: tdir, name, mustBeDir } = this.walkParent(ctx, dir, target, task, depth);
    if (Vfs.specialName(name)) {
      return this.openResolved(this.walk(ctx, dir, target, true, task, depth), cred, flags, task, false);
    }
    let child = this.child(tdir, name, task);
    let created = false;
    if (child && child.isSymlink) {
      return this.openThroughSymlink(ctx, cred, tdir, child, flags, mode, task, depth);
    }
    if (!child) {
      if (mustBeDir) throw new KError(E.ISDIR);
      const d = this.checkWritableDir(tdir, cred, task);
      child = d.create(name, mode & ~ctx.umask & 0o7777, cred);
      created = true;
    }
    return this.openResolved({ path: [...tdir, { name, inode: child }], file: null }, cred, flags, task, created);
  }

  private openResolved(lookup: Lookup, cred: Cred, flags: number, task: Task | null, created: boolean): File | Promise<File> {
    if (lookup.file) return this.reopen(lookup.file, lookup.path, cred, flags, task);
    const acc = flags & O_ACCMODE;
    const path = lookup.path;
    const inode = path[path.length - 1].inode;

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
    // O_TRUNC asks to write even with O_RDONLY (Linux: MAY_WRITE).
    if ((acc !== O_RDONLY || flags & O_TRUNC) && inode.isRegular && this.readOnlyAt(path, cred, task)) throw new KError(E.ROFS);

    let truncated = false;
    if (inode.isRegular) {
      if (flags & O_TRUNC && acc !== O_RDONLY && !created) {
        truncated = inode.size > 0;
        inode.truncate(0);
      }
      const pending = inode.load();
      if (pending) return this.openLoaded(pending, inode, path, flags, task, created, truncated);
    }
    return this.openInode(inode, path, flags, task, created, truncated);
  }

  /**
   * An open through a magic link (/proc/<pid>/fd/<n>, whose directory decided whose files can be reached at all)
   * of a file with no path: never more than this open asks for. One with an inode is opened anew on it, checked as
   * any open is (O_PATH: the path alone); a pipe gets a new end. Anything else is given back as it is, only for what
   * it was opened for: Linux refuses a socket (ENXIO), which may be what a program's standard streams are here.
   */
  private reopen(file: File, link: Path, cred: Cred, flags: number, task: Task | null): File | Promise<File> {
    const inode = file.inode;
    if (flags & O_PATH) return new PathFile(inode ?? link[link.length - 1].inode, flags);
    const acc = flags & O_ACCMODE;
    const want = (acc !== O_WRONLY ? R_OK : 0) | (acc !== O_RDONLY ? W_OK : 0);
    if (inode) this.mayAccess(inode, cred, want);
    const fresh = file.reopen(flags);
    if (fresh) return fresh;
    if (inode) return inode.open(flags, task);
    if ((want & R_OK && !file.readable) || (want & W_OK && !file.writable)) throw new KError(E.ACCES);
    return file;
  }

  /** openInode() once the contents are in memory. */
  private async openLoaded(loading: Promise<void>, inode: Inode, path: Path, flags: number, task: Task | null, created: boolean, truncated: boolean): Promise<File> {
    // Loaded, then opened at once: contents that went again meanwhile (MemFile.drop) are loaded again.
    for (let pending: void | Promise<void> = loading; pending; pending = inode.load()) await pending;
    return this.openInode(inode, path, flags, task, created, truncated);
  }

  private openInode(inode: Inode, path: Path, flags: number, task: Task | null, created: boolean, truncated: boolean): File | Promise<File> {
    const opened = (file: File): File => {
      this.attach(file, path);
      fsnotify(inode, IN_OPEN);
      if (this.audit && inode.isRegular && (created || (flags & O_ACCMODE) !== O_RDONLY)) this.audit.opened(file, path, task, created, truncated);
      return file;
    };
    const file = inode.open(flags, task);
    return file instanceof Promise ? file.then(opened) : opened(file);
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
    return Vfs.inodeOf(this.walk(ctx, base, path, follow, task));
  }

  private static inodeOf(r: Lookup): Inode {
    return r.file && r.file.inode ? r.file.inode : r.path[r.path.length - 1].inode;
  }

  mkdir(ctx: FsContext, cred: Cred, base: Path, path: string, mode: number, task: Task | null): Inode {
    const { dir, name } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name)) throw new KError(E.EXIST);
    if (this.child(dir, name, task)) throw new KError(E.EXIST);
    const d = this.checkWritableDir(dir, cred, task);
    const inode = d.mkdir(name, mode & ~ctx.umask & 0o7777, cred);
    this.audit?.changed(task, 'mkdir', dir, name);
    return inode;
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
    const d = this.checkWritableDir(dir, cred, task);
    const type = mode & S_IFMT || S_IFREG;
    const inode = d.mknod(name, type | (mode & ~ctx.umask & 0o7777), rdev, cred);
    this.audit?.changed(task, type === S_IFREG ? 'create' : 'mknod', dir, name);
    return inode;
  }

  symlink(ctx: FsContext, cred: Cred, target: string, base: Path, path: string, task: Task | null): Inode {
    if (target.length === 0) throw new KError(E.NOENT);
    // Linux: a target of PATH_MAX bytes or more (getname()); an image cannot hold one either (K11, K15).
    if (osBytesLength(target) >= PATH_MAX) throw new KError(E.NAMETOOLONG);
    const { dir, name, mustBeDir } = this.walkParent(ctx, base, path, task);
    if (Vfs.specialName(name) || this.child(dir, name, task)) throw new KError(E.EXIST);
    if (mustBeDir) throw new KError(E.NOENT);
    const d = this.checkWritableDir(dir, cred, task);
    const inode = d.symlink(name, target, cred);
    this.audit?.changed(task, 'symlink', dir, name, { target });
    return inode;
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
    const from = this.walk(ctx, oldBase, oldPath, follow, task);
    const src = Vfs.inodeOf(from);
    if (src.isDir) throw new KError(E.PERM);
    const { dir, name, mustBeDir } = this.walkParent(ctx, newBase, newPath, task);
    if (Vfs.specialName(name) || this.child(dir, name, task)) throw new KError(E.EXIST);
    if (mustBeDir) throw new KError(E.NOENT);
    const d = this.checkWritableDir(dir, cred, task);
    d.link(name, src);
    this.audit?.changed(task, 'link', dir, name, { target: pathToString(from.path) });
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
    this.checkWritableDir(dir, cred, task);
    d.unlink(name);
    this.audit?.changed(task, 'unlink', dir, name);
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
    this.checkWritableDir(dir, cred, task);
    d.rmdir(name);
    this.audit?.changed(task, 'rmdir', dir, name);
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
    if (fromDir.sb !== toDir.sb) {
      // Mounts of one directory (fs/extfs.ts): the file itself at the other one is left as it is, as rename(2)
      // leaves the same file, once both may be changed. Anything else crosses filesystems.
      if (!dst || fromDir.sb.dev !== toDir.sb.dev || dst.ino !== src.ino) throw new KError(E.XDEV);
      this.checkWritableDir(from.dir, cred, task);
      this.checkWritableDir(to.dir, cred, task);
      if (flags & RENAME_NOREPLACE) throw new KError(E.EXIST);
      if (flags) throw new KError(E.INVAL);
      return;
    }
    this.checkWritableDir(from.dir, cred, task);
    this.checkWritableDir(to.dir, cred, task);
    // Moving a directory into one of its own descendants is not allowed.
    if (src.isDir && to.dir.some((n) => n.inode === src)) throw new KError(E.INVAL);
    // Nor, in an exchange, the other way round (Linux: EINVAL; K28).
    if (flags & RENAME_EXCHANGE && dst?.isDir && from.dir.some((n) => n.inode === dst)) throw new KError(E.INVAL);
    fromDir.rename(from.name, toDir, to.name, flags);
    this.audit?.changed(task, 'rename', from.dir, from.name, { to: to.dir, toName: to.name });
  }

  readlink(ctx: FsContext, base: Path, path: string, task: Task | null): string {
    const r = this.walk(ctx, base, path, false, task);
    const inode = r.path[r.path.length - 1].inode;
    if (!inode.isSymlink) throw new KError(E.INVAL);
    return inode.readlink(task);
  }

  chmod(inode: Inode, cred: Cred, mode: number, task: Task | null): void {
    if (cred.euid !== 0 && cred.euid !== inode.uid) throw new KError(E.PERM);
    if (inode.sb.readOnly || inode.sb.ungranted(task && task.proc, cred)) throw new KError(E.ROFS);
    if (inode.sb.fixedAttrs) return inode.sb.fixedChmod?.(inode, mode);
    inode.mode = (inode.mode & S_IFMT) | (mode & 0o7777);
    inode.ctime = inode.sb.clock.now();
    inode.sb.changed(inode);
    fsnotify(inode, IN_ATTRIB);
  }

  chown(inode: Inode, cred: Cred, uid: number, gid: number, task: Task | null): void {
    if (cred.euid !== 0) {
      const changingUid = uid !== -1 && uid !== inode.uid;
      const allowedGid = gid === -1 || gid === cred.egid || cred.groups.includes(gid);
      if (changingUid || cred.euid !== inode.uid || !allowedGid) throw new KError(E.PERM);
    }
    if (inode.sb.readOnly || inode.sb.ungranted(task && task.proc, cred)) throw new KError(E.ROFS);
    if (inode.sb.fixedAttrs) return;
    if (uid !== -1) inode.uid = uid >>> 0;
    if (gid !== -1) inode.gid = gid >>> 0;
    inode.ctime = inode.sb.clock.now();
    inode.sb.changed(inode);
    fsnotify(inode, IN_ATTRIB);
  }

  /** `atime`/`mtime` are ms since the epoch, or UTIME_NOW / UTIME_OMIT markers. */
  utimes(inode: Inode, cred: Cred, atime: number | null, mtime: number | null, atimeFlag: number, mtimeFlag: number, task: Task | null): void {
    if (inode.sb.readOnly || inode.sb.ungranted(task && task.proc, cred)) throw new KError(E.ROFS);
    if (inode.sb.fixedAttrs) return;
    const now = inode.sb.clock.now();
    if (atimeFlag === UTIME_NOW || atime === null) inode.atime = now;
    else if (atimeFlag !== UTIME_OMIT) inode.atime = atime;
    if (mtimeFlag === UTIME_NOW || mtime === null) inode.mtime = now;
    else if (mtimeFlag !== UTIME_OMIT) inode.mtime = mtime;
    inode.ctime = now;
    inode.sb.changed(inode);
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
    if (size !== 0) for (let pending = inode.load(); pending; pending = inode.load()) await pending;
    inode.truncate(size);
  }

  access(inode: Inode, cred: Cred, mode: number, useEffective: boolean, task: Task | null): void {
    if (mode === 0) return;
    const c: Cred = useEffective ? cred : { ...cred, euid: cred.uid, egid: cred.gid };
    const refused = inode.sb.readOnly || inode.sb.ungranted(task && task.proc, cred);
    if (mode & W_OK && refused && (inode.isRegular || inode.isDir)) throw new KError(E.ROFS);
    this.mayAccess(inode, c, mode & 7);
  }
}
