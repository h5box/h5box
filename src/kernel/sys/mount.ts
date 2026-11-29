// mount(2), umount2(2), statfs(2) and the mount table as /proc shows it.
//
// What can be mounted is what the VFS already has: fresh tmpfs/ramfs and proc
// instances, the kernel's one devtmpfs (and its pts directory as devpts), and
// bind mounts of anything. MS_RDONLY is enforced (per superblock for remounts
// and new filesystems, per mount for bind mounts); the other flags are
// recorded and reported but not enforced.

import * as A from '../../shared/abi.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { pathToString, type File, type Path } from '../fs/file.ts';
import type { StatFs } from '../fs/inode.ts';
import { MemFs } from '../fs/memfs.ts';
import { ProcFs } from '../fs/procfs.ts';
import type { Mount, MountSpec, Vfs } from '../fs/vfs.ts';
import type { Kernel } from '../kernel.ts';
import type { Process, Task } from '../task.ts';

/** Flags that belong to a mount rather than to the filesystem. */
const PER_MOUNT =
  A.MS_RDONLY | A.MS_NOSUID | A.MS_NODEV | A.MS_NOEXEC | A.MS_NOATIME | A.MS_NODIRATIME | A.MS_RELATIME |
  A.MS_STRICTATIME | A.MS_SYNCHRONOUS | A.MS_DIRSYNC | A.MS_MANDLOCK | A.MS_NOSYMFOLLOW | A.MS_LAZYTIME;
const PROPAGATION = A.MS_SHARED | A.MS_PRIVATE | A.MS_SLAVE | A.MS_UNBINDABLE;

// statfs f_flags
const ST_VALID = 0x20;
const ST_RELATIME = 0x1000;
/** Flags whose MS_* and ST_* values are the same. */
const ST_SAME = A.MS_RDONLY | A.MS_NOSUID | A.MS_NODEV | A.MS_NOEXEC | A.MS_SYNCHRONOUS | A.MS_MANDLOCK |
  A.MS_NOATIME | A.MS_NODIRATIME;

const DEVPTS_GID = 5;

interface FsType {
  /** Creates what a new mount of this type shows. `options` are the mount's -o values. */
  make(k: Kernel, options: Map<string, string>): MountSpec;
  /** Applies options on remount (tmpfs size=, mode=). */
  reconfigure?(spec: MountSpec, options: Map<string, string>): void;
}

function tmpfsOptions(sb: MemFs, options: Map<string, string>): string {
  const size = options.get('size');
  if (size !== undefined) {
    const m = /^(\d+)([kmgKMG%]?)$/.exec(size);
    if (!m) throw new KError(E.INVAL);
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    sb.capacityBytes =
      unit === '%' ? Math.floor((4 * 1024 * 1024 * 1024 * n) / 100) :
      unit === 'k' ? n * 1024 : unit === 'm' ? n * 1024 * 1024 : unit === 'g' ? n * 1024 * 1024 * 1024 : n;
    sb.capacityBytes = Math.max(4096, Math.ceil(sb.capacityBytes / 4096) * 4096);
  }
  const mode = options.get('mode');
  if (mode !== undefined) {
    if (!/^[0-7]{1,4}$/.test(mode)) throw new KError(E.INVAL);
    sb.root.mode = (sb.root.mode & A.S_IFMT) | parseInt(mode, 8);
  }
  for (const key of ['uid', 'gid'] as const) {
    const v = options.get(key);
    if (v === undefined) continue;
    if (!/^\d+$/.test(v)) throw new KError(E.INVAL);
    sb.root[key] = Number(v);
  }
  const shown = [`size=${sb.capacityBytes / 1024}k`];
  if ((sb.root.mode & 0o7777) !== 0o1777) shown.push(`mode=${(sb.root.mode & 0o7777).toString(8)}`);
  if (sb.root.uid) shown.push(`uid=${sb.root.uid}`);
  if (sb.root.gid) shown.push(`gid=${sb.root.gid}`);
  return shown.join(',');
}

function memfsType(name: string): FsType {
  return {
    make(k, options) {
      const sb = new MemFs(k, name);
      sb.root.mode = A.S_IFDIR | 0o1777;
      return { sb, options: tmpfsOptions(sb, options) };
    },
    reconfigure(spec, options) {
      spec.options = tmpfsOptions(spec.sb as MemFs, options);
    },
  };
}

function devptsStatfs(): StatFs {
  return { type: A.DEVPTS_SUPER_MAGIC, bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0, namelen: 255 };
}

/** The filesystem types mount(2) knows, in /proc/filesystems order. */
export const FILESYSTEMS: Record<string, FsType> = {
  tmpfs: memfsType('tmpfs'),
  ramfs: memfsType('ramfs'),
  proc: { make: (k) => ({ sb: new ProcFs(k) }) },
  // devtmpfs and devpts are single instances, as on Linux without newinstance.
  devtmpfs: { make: (k) => ({ sb: k.devfs, options: 'mode=755' }) },
  devpts: {
    make: (k) => ({
      sb: k.devfs,
      root: k.devfs.root.lookup('pts') ?? undefined,
      rootPath: '/pts',
      options: `gid=${DEVPTS_GID},mode=620,ptmxmode=000`,
      statfs: devptsStatfs,
    }),
  },
};

function parseOptions(data: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!data) return out;
  for (const part of data.split(',')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    if (eq < 0) out.set(part, '');
    else out.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return out;
}

/** The MS_* flags a new mount gets: relatime unless told otherwise. */
function mountFlags(flags: number): number {
  let f = flags & PER_MOUNT;
  if (!(f & (A.MS_NOATIME | A.MS_STRICTATIME))) f |= A.MS_RELATIME;
  return f & ~A.MS_STRICTATIME;
}

// --- the mount table as text -------------------------------------------------------

/** Escapes a path the way /proc/mounts does (space, tab, newline, backslash). */
function escape(s: string): string {
  return s.replace(/[ \t\n\\]/g, (c) => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0'));
}

/** "rw,nosuid,nodev,relatime": the per-mount part of the options. */
function flagsText(m: Mount): string {
  const f = m.flags;
  const out = [f & A.MS_RDONLY || m.sb.readOnly ? 'ro' : 'rw'];
  if (f & A.MS_NOSUID) out.push('nosuid');
  if (f & A.MS_NODEV) out.push('nodev');
  if (f & A.MS_NOEXEC) out.push('noexec');
  if (f & A.MS_SYNCHRONOUS) out.push('sync');
  if (f & A.MS_DIRSYNC) out.push('dirsync');
  if (f & A.MS_NOATIME) out.push('noatime');
  if (f & A.MS_NODIRATIME) out.push('nodiratime');
  if (f & A.MS_RELATIME) out.push('relatime');
  if (f & A.MS_NOSYMFOLLOW) out.push('nosymfollow');
  return out.join(',');
}

/** The mounts a process sees, with mount points relative to its root directory. */
function visibleMounts(vfs: Vfs, proc: Process | null): { m: Mount; at: string }[] {
  const root = proc ? pathToString(proc.fs.root) : '/';
  const out: { m: Mount; at: string }[] = [];
  for (const m of vfs.listMounts()) {
    if (root === '/') out.push({ m, at: m.path });
    else if (m.path === root) out.push({ m, at: '/' });
    else if (m.path.startsWith(root + '/')) out.push({ m, at: m.path.slice(root.length) });
  }
  return out;
}

/** /proc/<pid>/mounts (and /etc/mtab). */
export function formatMounts(vfs: Vfs, proc: Process | null): string {
  return visibleMounts(vfs, proc)
    .map(({ m, at }) => `${escape(m.source)} ${escape(at)} ${m.fstype} ${flagsText(m)}${m.options ? ',' + m.options : ''} 0 0\n`)
    .join('');
}

/** /proc/<pid>/mountinfo. */
export function formatMountinfo(vfs: Vfs, proc: Process | null): string {
  return visibleMounts(vfs, proc)
    .map(({ m, at }) => {
      const sbOpts = (m.sb.readOnly ? 'ro' : 'rw') + (m.options ? ',' + m.options : '');
      return `${m.id} ${m.parentId || m.id} 0:${m.sb.dev} ${escape(m.rootPath)} ${escape(at)} ${flagsText(m)} - ${m.fstype} ${escape(m.source)} ${sbOpts}\n`;
    })
    .join('');
}

/** /proc/filesystems. */
export function formatFilesystems(): string {
  return Object.keys(FILESYSTEMS).map((name) => `nodev\t${name}\n`).join('');
}

// --- statfs --------------------------------------------------------------------------

function withMountFlags(st: StatFs, m: Mount): KValue {
  let flags = ST_VALID | (m.flags & ST_SAME);
  if (m.sb.readOnly) flags |= A.MS_RDONLY;
  if (m.flags & A.MS_RELATIME) flags |= ST_RELATIME;
  return { ...st, flags, fsid: m.sb.dev } as unknown as KValue;
}

/** statfs() of the filesystem a resolved path lies on. */
export function statfsPath(vfs: Vfs, at: Path): KValue {
  const m = vfs.mountOf(at);
  return withMountFlags(m.statfs(), m);
}

/** fstatfs(): files without a path live on the kernel's internal pipefs, sockfs or anon_inodefs. */
export function statfsFile(vfs: Vfs, file: File): KValue {
  if (file.path) return statfsPath(vfs, file.path);
  const fmt = file.stat().mode & A.S_IFMT;
  const type = fmt === A.S_IFIFO ? A.PIPEFS_MAGIC : fmt === A.S_IFSOCK ? A.SOCKFS_MAGIC : A.ANON_INODE_FS_MAGIC;
  return { type, bsize: 4096, blocks: 0, bfree: 0, bavail: 0, files: 0, ffree: 0, namelen: 255, flags: ST_VALID, fsid: 0 };
}

// --- mount and umount -------------------------------------------------------------------

/** Path of the node `at` ends at, inside the filesystem it belongs to. */
function pathInFs(at: Path): string {
  const sbRoot = at[at.length - 1].inode.sb.root;
  let i = at.length - 1;
  while (i > 0 && at[i].inode !== sbRoot) i--;
  const names = at.slice(i + 1).map((n) => n.name);
  return '/' + names.join('/');
}

/** What keeps a mount in use, or null: a mount below it, a process working in it or with a file open in it. */
export function mountBusy(k: Kernel, m: Mount): string | null {
  const vfs = k.vfs;
  const prefix = m.path === '/' ? '/' : m.path + '/';
  for (const other of vfs.listMounts()) if (other !== m && other.path.startsWith(prefix)) return `${other.path} is mounted inside it`;
  for (const proc of k.procs.values()) {
    if (proc.state !== 'running') continue;
    const who = `process ${proc.pid} (${proc.comm})`;
    if (vfs.mountOf(proc.fs.cwd) === m || vfs.mountOf(proc.fs.root) === m) return `${who} works in it`;
    for (const [, entry] of proc.fds.entries()) {
      const path = entry.file.path;
      if (path && vfs.mountOf(path) === m) return `${who} has ${pathToString(path)} open`;
    }
  }
  return null;
}

export function installMountSyscalls(k: Kernel): void {
  const h = k.handlers;
  const vfs = k.vfs;

  // The kernel's own mounts: flags as a Linux system has them, devpts on
  // /dev/pts, and /etc/mtab for programs that still read it.
  for (const m of vfs.listMounts()) {
    if (m.path === '/proc') m.flags = A.MS_NOSUID | A.MS_NODEV | A.MS_NOEXEC | A.MS_RELATIME;
    else if (m.path === '/dev') {
      m.flags = A.MS_NOSUID | A.MS_RELATIME;
      m.options = 'mode=755';
    } else m.flags = A.MS_RELATIME;
  }
  const pts = FILESYSTEMS.devpts.make(k, new Map());
  vfs.mount('/dev/pts', pts.sb, { ...pts, source: 'devpts', fstype: 'devpts', flags: A.MS_NOSUID | A.MS_NOEXEC | A.MS_RELATIME });
  k.symlink('/proc/self/mounts', '/etc/mtab');

  const requireRoot = (task: Task): void => {
    if (task.proc.cred.euid !== 0) throw new KError(E.PERM);
  };

  h[K.mount] = (task, source: string | null, target: string, fstype: string | null, flags: number, data: string | null) => {
    requireRoot(task);
    flags >>>= 0;
    if (((flags & A.MS_MGC_MSK) >>> 0) === A.MS_MGC_VAL) flags = (flags & ~A.MS_MGC_MSK) >>> 0;
    const fs = task.proc.fs;
    const at = vfs.walk(fs, fs.cwd, target, true, task).path;
    const options = parseOptions(data);

    if (flags & A.MS_REMOUNT) {
      const m = vfs.mountRootedAt(at);
      if (!m) throw new KError(E.INVAL);
      // Linux: EACCES for a read-write remount of a filesystem on a write-protected device (reconfigure_super).
      if (!(flags & (A.MS_BIND | A.MS_RDONLY)) && m.sb.writeProtected) throw new KError(E.ACCES);
      const keep = m.flags & ~PER_MOUNT;
      m.flags = keep | mountFlags(flags);
      if (!(flags & A.MS_BIND)) {
        // A plain remount reconfigures the filesystem itself.
        m.sb.readOnly = (flags & A.MS_RDONLY) !== 0;
        m.flags &= ~A.MS_RDONLY;
        if (Object.hasOwn(FILESYSTEMS, m.fstype)) FILESYSTEMS[m.fstype].reconfigure?.(m, options);
      }
      return 0;
    }
    if (flags & PROPAGATION) {
      // There are no peer mounts to propagate to: changing the type is all there is.
      if (!vfs.mountRootedAt(at)) throw new KError(E.INVAL);
      return 0;
    }
    if (flags & A.MS_MOVE) {
      if (source === null) throw new KError(E.INVAL);
      const from = vfs.walk(fs, fs.cwd, source, true, task).path;
      const m = vfs.mountRootedAt(from);
      if (!m || m.over === null) throw new KError(E.INVAL);
      if (at.some((n) => n.inode === m.root)) throw new KError(E.LOOP);
      vfs.moveMount(m, at);
      return 0;
    }
    const target_ = at[at.length - 1].inode;
    if (flags & A.MS_BIND) {
      if (source === null) throw new KError(E.INVAL);
      const from = vfs.walk(fs, fs.cwd, source, true, task).path;
      const src = from[from.length - 1].inode;
      if (src.isDir !== target_.isDir) throw new KError(src.isDir ? E.NOTDIR : E.ISDIR);
      const of = vfs.mountOf(from);
      vfs.addMount(at, {
        sb: src.sb,
        root: src,
        rootPath: pathInFs(from),
        source: of.source,
        fstype: of.fstype,
        flags: mountFlags(flags),
        options: of.options,
        statfs: of.statfs,
      });
      return 0;
    }
    if (fstype === null || fstype === '') throw new KError(E.INVAL);
    // The box names it: none of Object.prototype's members is a filesystem.
    const type = Object.hasOwn(FILESYSTEMS, fstype) ? FILESYSTEMS[fstype] : undefined;
    if (!type) throw new KError(E.NODEV);
    if (!target_.isDir) throw new KError(E.NOTDIR);
    const spec = type.make(k, options);
    const fresh = spec.sb !== k.devfs;
    if (fresh && flags & A.MS_RDONLY) spec.sb.readOnly = true;
    vfs.addMount(at, {
      ...spec,
      source: source || 'none',
      fstype,
      flags: fresh ? mountFlags(flags) & ~A.MS_RDONLY : mountFlags(flags),
    });
    return 0;
  };

  h[K.umount] = (task, target: string, flags: number) => {
    requireRoot(task);
    const known = A.MNT_FORCE | A.MNT_DETACH | A.MNT_EXPIRE | A.UMOUNT_NOFOLLOW;
    if (flags & ~known) throw new KError(E.INVAL);
    if (flags & A.MNT_EXPIRE && flags & (A.MNT_FORCE | A.MNT_DETACH)) throw new KError(E.INVAL);
    const fs = task.proc.fs;
    const at = vfs.walk(fs, fs.cwd, target, !(flags & A.UMOUNT_NOFOLLOW), task).path;
    const m = vfs.mountRootedAt(at);
    if (!m) throw new KError(E.INVAL);
    if (m.over === null) throw new KError(E.BUSY);
    // MNT_EXPIRE: the first call only marks the mount.
    if (flags & A.MNT_EXPIRE) throw new KError(E.AGAIN);
    if (flags & A.MNT_DETACH) {
      // Lazy unmount: everything mounted below goes too.
      const prefix = m.path + '/';
      for (const other of [...vfs.listMounts()]) if (other.path.startsWith(prefix)) vfs.removeMount(other);
    } else if (mountBusy(k, m)) {
      throw new KError(E.BUSY);
    }
    vfs.removeMount(m);
    return 0;
  };
}
