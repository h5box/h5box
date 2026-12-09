// Inodes and superblocks: the objects a filesystem is made of.

import { S_IFDIR, S_IFLNK, S_IFMT, S_IFREG } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { HOST_CLOCK, type WallClock } from '../clock.ts';
import type { File } from './file.ts';
import type { Watch } from '../inotify.ts';
import { breakLeases, type Lease } from '../lease.ts';
import type { ResourceGroup } from '../limits.ts';
import type { Cred, Process, Task } from '../task.ts';

let nextDev = 1;

export interface StatFs {
  type: number;
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
  files: number;
  ffree: number;
  namelen: number;
  /** ST_* mount flags (filled in from the mount by statfs()). */
  flags?: number;
  fsid?: number;
}

/** One mounted filesystem instance. */
export abstract class SuperBlock {
  /** st_dev of its files (mounts of one directory share one: fs/extfs.ts). */
  dev: number;
  protected nextIno = 2;
  abstract readonly fstype: string;
  abstract readonly root: Inode;
  readOnly = false;
  /** The embedder made it read-only (box.mount's readOnly): no remount in the box makes it writable. */
  writeProtected = false;
  /**
   * Modes, owners and times are the filesystem's own and cannot be set:
   * chmod, chown and utimensat succeed without changing them (as vfat's
   * "quiet"; fs/extfs.ts).
   */
  fixedAttrs = false;
  /**
   * Every regular file may be executed, whatever its mode says: the
   * filesystem has no execute bits to keep (fs/extfs.ts), and a script on it
   * must still run.
   */
  execAll = false;
  /** With fixedAttrs: what of a chmod the filesystem keeps all the same (the execute bits, in memory: fs/extfs.ts). */
  fixedChmod?(inode: Inode, mode: number): void;
  /** Source of file timestamps: the box's wall clock once mounted (Vfs.mount). */
  clock: WallClock = HOST_CLOCK;
  /**
   * Changes need a grant (box.mount's writable: 'granted', docs/local-dir.md): the commands (limits.ts)
   * whose processes may make them now. null: anyone may, as the filesystem's mode says.
   */
  grants: Set<ResourceGroup> | null = null;

  constructor() {
    this.dev = nextDev++;
  }

  /**
   * Whether a change here by `proc` acting with `cred` needs a grant it has not got: what it does is refused as on
   * a read-only filesystem (EROFS). A process holds the grant of its command's group, a shell also the one of the
   * command it runs (childGroup: its redirections and builtins). null is the kernel, or the embedder through the
   * API, which need none, unless `cred` is grantless (a box page's: pageCred()). The one test of a grant: every
   * check of a change asks it (Vfs.readOnlyAt and the attributes, Limits.fitWrite and fileSizeTo for open files,
   * Mm for shared mappings).
   */
  ungranted(proc: Process | null, cred: Cred): boolean {
    const g = this.grants;
    if (g === null) return false;
    if (cred.grantless) return true;
    if (proc === null) return false;
    return !(proc.group !== null && g.has(proc.group)) && !(proc.childGroup !== null && g.has(proc.childGroup));
  }

  allocIno(): number {
    return this.nextIno++;
  }

  abstract statfs(): StatFs;

  /** `inode` changed: its contents, its attributes, its names or a directory's entries (memfs.ts tells whoever listens). */
  changed(_inode: Inode): void {}

  /** The filesystem's last mount is gone (Vfs.removeMount). */
  release(): void {}
}

export interface DirEntry {
  name: string;
  inode: Inode;
}

/**
 * Base inode. Filesystems override the operations that make sense for the
 * node type; the defaults fail the way Linux would.
 */
export abstract class Inode {
  readonly sb: SuperBlock;
  /** The inode number, as `ino` gives it. */
  protected inum: number;
  rdev = 0;
  // What stat() tells of the inode that can change, but for its size (its contents': a filesystem's own to
  // guard, MemFile.len). Each is set through its setter alone, from wherever: a thread that reads the file
  // without the kernel was told all of them with its lease (lease.ts), and the lease ends before one changes.
  #mode: number;
  #uid = 0;
  #gid = 0;
  #nlink = 1;
  #atime = 0;
  #mtime = 0;
  #ctime = 0;
  /**
   * How many times its content changed (each IN_MODIFY: a write, a truncation, a change from outside the box the box
   * sees). Not its time, which a storage gives anew in place of the box's own once the box's writing is written back.
   */
  modCount = 0;
  /** inotify watches on this inode (see inotify.ts). */
  watches: Watch[] | null = null;
  /** The threads that read its contents without the kernel (lease.ts): they end before it changes (leasesEnd()). */
  leases: Lease[] | null = null;
  /**
   * The directory entry that names this inode, kept by the inotify hooks so
   * that events about a file also reach the watches on its directory.
   */
  dentry: { dir: Inode; name: string } | null = null;

  constructor(sb: SuperBlock, mode: number, cred?: Cred) {
    this.sb = sb;
    this.inum = sb.allocIno();
    this.#mode = mode;
    this.#atime = this.#mtime = this.#ctime = sb.clock.now();
    if (cred) {
      this.#uid = cred.euid;
      this.#gid = cred.egid;
    }
  }

  /**
   * What a thread that reads the inode without the kernel was told of it (what stat() says, its contents) is
   * about to be different: it reads through the kernel from here on. Every setter below comes here, and so does
   * whatever changes the contents (fs/memfs.ts).
   */
  protected leasesEnd(): void {
    if (this.leases !== null) breakLeases(this);
  }

  get mode(): number {
    return this.#mode;
  }
  set mode(v: number) {
    this.leasesEnd();
    this.#mode = v;
  }
  get uid(): number {
    return this.#uid;
  }
  set uid(v: number) {
    this.leasesEnd();
    this.#uid = v;
  }
  get gid(): number {
    return this.#gid;
  }
  set gid(v: number) {
    this.leasesEnd();
    this.#gid = v;
  }
  get nlink(): number {
    return this.#nlink;
  }
  set nlink(v: number) {
    this.leasesEnd();
    this.#nlink = v;
  }
  get atime(): number {
    return this.#atime;
  }
  set atime(v: number) {
    this.leasesEnd();
    this.#atime = v;
  }
  get mtime(): number {
    return this.#mtime;
  }
  set mtime(v: number) {
    this.leasesEnd();
    this.#mtime = v;
  }
  get ctime(): number {
    return this.#ctime;
  }
  set ctime(v: number) {
    this.leasesEnd();
    this.#ctime = v;
  }

  /** st_ino (worked out as it is asked where a filesystem numbers its files by their paths: fs/extfs.ts). */
  get ino(): number {
    return this.inum;
  }

  get size(): number {
    return 0;
  }

  get isDir(): boolean {
    return (this.mode & S_IFMT) === S_IFDIR;
  }
  get isRegular(): boolean {
    return (this.mode & S_IFMT) === S_IFREG;
  }
  get isSymlink(): boolean {
    return (this.mode & S_IFMT) === S_IFLNK;
  }

  stat(): KStat {
    const size = this.size;
    return {
      dev: this.sb.dev,
      ino: this.ino,
      mode: this.mode,
      nlink: this.nlink,
      uid: this.uid,
      gid: this.gid,
      rdev: this.rdev,
      size,
      blksize: 4096,
      // In 512-byte units, of whole 4 KiB pages as tmpfs and ext4 allocate them (du -h, ls -s).
      blocks: Math.ceil(size / 4096) * 8,
      atime: this.atime,
      mtime: this.mtime,
      ctime: this.ctime,
    };
  }

  touchModified(): void {
    this.mtime = this.ctime = this.sb.clock.now();
  }

  // --- directory operations ---------------------------------------------
  lookup(_name: string, _task: Task | null): Inode | null {
    throw new KError(E.NOTDIR);
  }
  create(_name: string, _mode: number, _cred: Cred): Inode {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  mkdir(_name: string, _mode: number, _cred: Cred): Inode {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  mknod(_name: string, _mode: number, _rdev: number, _cred: Cred): Inode {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  symlink(_name: string, _target: string, _cred: Cred): Inode {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  link(_name: string, _inode: Inode): void {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  unlink(_name: string): void {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  rmdir(_name: string): void {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  rename(_oldName: string, _newDir: Inode, _newName: string, _flags: number): void {
    throw new KError(this.isDir ? E.PERM : E.NOTDIR);
  }
  readdir(_task: Task | null): DirEntry[] {
    throw new KError(E.NOTDIR);
  }

  // --- symlinks ------------------------------------------------------------
  readlink(_task: Task | null): string {
    throw new KError(E.INVAL);
  }
  /**
   * "Magic" links (as in /proc/<pid>/fd/N) may refer to an open file that has
   * no path. Returning a File here makes open() reuse that file.
   */
  followToFile(_task: Task | null): File | null {
    return null;
  }

  // --- regular file contents -------------------------------------------------
  /** Makes sure lazily-loaded contents are in memory. */
  load(): void | Promise<void> {}
  read(_pos: number, _len: number): Uint8Array {
    throw new KError(this.isDir ? E.ISDIR : E.INVAL);
  }
  /** read() for callers that can wait: storage outside the kernel may answer later (fs/extfs.ts). */
  readAsync(pos: number, len: number): Uint8Array | Promise<Uint8Array> {
    return this.read(pos, len);
  }
  write(_pos: number, _data: Uint8Array): number {
    throw new KError(this.isDir ? E.ISDIR : E.INVAL);
  }
  truncate(_size: number): void {
    throw new KError(this.isDir ? E.ISDIR : E.INVAL);
  }

  /**
   * Creates the open file description for this inode. Device nodes, FIFOs
   * and synthetic files override this.
   */
  abstract open(flags: number, task: Task | null): File | Promise<File>;

  /** Called when an open file description (including O_PATH) takes or releases a reference to this inode. */
  holdOpen(): void {}
  releaseOpen(): void {}

  /** Called when the last link and the last open file are gone. */
  evict(): void {}
}
