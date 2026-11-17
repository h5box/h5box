// An in-memory filesystem (tmpfs). It backs the root filesystem, /dev, /tmp
// and anything else that does not need its own semantics. File contents can
// be attached lazily so a large system image costs nothing until it is read.

import {
  IN_MODIFY,
  RENAME_EXCHANGE,
  RENAME_NOREPLACE,
  S_IFBLK,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFMT,
  S_IFREG,
  S_IFSOCK,
  TMPFS_MAGIC,
} from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { fsnotify, fsnotifyCreate, fsnotifyDelete, fsnotifyLinkCount, fsnotifyMove } from '../inotify.ts';
import type { Cred, Task } from '../task.ts';
import { RegularFile, type File } from './file.ts';
import { Inode, SuperBlock, type DirEntry, type StatFs } from './inode.ts';

const EMPTY = new Uint8Array(0);

/** Services a filesystem needs from the kernel to open special nodes. */
export interface FsHost {
  openDevice(inode: Inode, flags: number, task: Task | null): File | Promise<File>;
  openFifo(inode: Inode, flags: number, task: Task | null): File | Promise<File>;
  /** The bytes all of the kernel's memory filesystems may hold together (limits.ts). */
  readonly quota?: FsQuota;
}

/** A limit shared by memory filesystems: what fills it up is reported with fsFull() before ENOSPC. */
export interface FsQuota {
  readonly fsLimit: number;
  fsUsed: number;
  fsFull(): void;
}

export type LazyContent = () => Uint8Array | Promise<Uint8Array>;

export class MemFs extends SuperBlock {
  readonly fstype: string;
  readonly root: MemDir;
  readonly host: FsHost;
  /**
   * Bytes of file data charged to the filesystem: the contents of its files,
   * except those of an image's files it still holds unchanged (the lower layer;
   * a file is charged in full when first changed). Unlinked files give theirs back.
   */
  usedBytes = 0;
  /** The filesystem's size (tmpfs size=): writing past it fails with ENOSPC. */
  capacityBytes = 4 * 1024 * 1024 * 1024;
  /** Invoked after any change, for persistence layers. */
  onChange: ((inode: Inode) => void) | null = null;

  constructor(host: FsHost, fstype = 'tmpfs') {
    super();
    this.host = host;
    this.fstype = fstype;
    this.root = new MemDir(this, 0o755);
  }

  /** Bytes that may still be written: the filesystem's own room, or the box's (FsQuota) if that is less. */
  room(): number {
    const q = this.host.quota;
    const own = this.capacityBytes - this.usedBytes;
    return q ? Math.min(own, q.fsLimit - q.fsUsed) : own;
  }

  /** Charges `bytes` of file data (gives them back if negative): ENOSPC if there is no room. */
  charge(bytes: number): void {
    const q = this.host.quota;
    if (bytes > 0 && bytes > this.room()) {
      if (q && bytes > q.fsLimit - q.fsUsed) q.fsFull();
      throw new KError(E.NOSPC);
    }
    this.usedBytes += bytes;
    if (q) q.fsUsed += bytes;
  }

  statfs(): StatFs {
    const q = this.host.quota;
    const total = Math.ceil(Math.min(this.capacityBytes, q ? q.fsLimit : Infinity) / 4096);
    const free = Math.max(0, Math.floor(this.room() / 4096));
    return {
      type: TMPFS_MAGIC,
      bsize: 4096,
      blocks: total,
      bfree: free,
      bavail: free,
      files: 1 << 20,
      ffree: 1 << 19,
      namelen: 255,
    };
  }

  changed(inode: Inode): void {
    if (this.onChange) this.onChange(inode);
  }

  /** Unmounted for good: its files no longer count against the box's limit. */
  release(): void {
    const q = this.host.quota;
    if (q) q.fsUsed -= this.usedBytes;
    this.usedBytes = 0;
  }
}

export class MemDir extends Inode {
  declare readonly sb: MemFs;
  readonly entries = new Map<string, Inode>();

  constructor(sb: MemFs, mode: number, cred?: Cred) {
    super(sb, S_IFDIR | (mode & 0o7777), cred);
    this.nlink = 2;
  }

  get size(): number {
    return 4096;
  }

  private add(name: string, inode: Inode): void {
    if (this.entries.has(name)) throw new KError(E.EXIST);
    this.entries.set(name, inode);
    this.touchModified();
    this.sb.changed(this);
    fsnotifyCreate(this, name, inode);
  }

  lookup(name: string): Inode | null {
    return this.entries.get(name) ?? null;
  }

  create(name: string, mode: number, cred: Cred): Inode {
    const f = new MemFile(this.sb, mode, cred);
    this.add(name, f);
    return f;
  }

  mkdir(name: string, mode: number, cred: Cred): Inode {
    const d = new MemDir(this.sb, mode, cred);
    this.add(name, d);
    this.nlink++;
    return d;
  }

  mknod(name: string, mode: number, rdev: number, cred: Cred): Inode {
    const type = mode & S_IFMT;
    let node: Inode;
    if (type === S_IFREG || type === 0) node = new MemFile(this.sb, mode, cred);
    else if (type === S_IFCHR || type === S_IFBLK || type === S_IFIFO || type === S_IFSOCK) {
      node = new MemNode(this.sb, mode, rdev, cred);
    } else throw new KError(E.INVAL);
    this.add(name, node);
    return node;
  }

  symlink(name: string, target: string, cred: Cred): Inode {
    const l = new MemSymlink(this.sb, target, cred);
    this.add(name, l);
    return l;
  }

  link(name: string, inode: Inode): void {
    if (inode.sb !== this.sb) throw new KError(E.XDEV);
    if (inode.isDir) throw new KError(E.PERM);
    this.add(name, inode);
    inode.nlink++;
    inode.ctime = inode.sb.clock.now();
    fsnotifyLinkCount(inode);
  }

  unlink(name: string): void {
    const inode = this.entries.get(name);
    if (!inode) throw new KError(E.NOENT);
    if (inode.isDir) throw new KError(E.ISDIR);
    this.entries.delete(name);
    inode.nlink--;
    inode.ctime = inode.sb.clock.now();
    if (inode.nlink === 0) inode.evict();
    this.touchModified();
    this.sb.changed(this);
    fsnotifyDelete(this, name, inode);
  }

  rmdir(name: string): void {
    const inode = this.entries.get(name);
    if (!inode) throw new KError(E.NOENT);
    if (!(inode instanceof MemDir)) throw new KError(E.NOTDIR);
    if (inode.entries.size > 0) throw new KError(E.NOTEMPTY);
    this.entries.delete(name);
    inode.nlink = 0;
    this.nlink--;
    this.touchModified();
    this.sb.changed(this);
    fsnotifyDelete(this, name, inode);
  }

  rename(oldName: string, newDirInode: Inode, newName: string, flags: number): void {
    if (!(newDirInode instanceof MemDir) || newDirInode.sb !== this.sb) throw new KError(E.XDEV);
    const newDir = newDirInode;
    const inode = this.entries.get(oldName);
    if (!inode) throw new KError(E.NOENT);
    const existing = newDir.entries.get(newName);
    if (existing === inode) return; // same file: no-op
    if (flags & RENAME_EXCHANGE) {
      if (!existing) throw new KError(E.NOENT);
      this.entries.set(oldName, existing);
      newDir.entries.set(newName, inode);
      if (inode.isDir !== existing.isDir) {
        if (inode.isDir) { this.nlink--; newDir.nlink++; } else { this.nlink++; newDir.nlink--; }
      }
    } else {
      if (existing) {
        if (flags & RENAME_NOREPLACE) throw new KError(E.EXIST);
        if (existing.isDir) {
          if (!inode.isDir) throw new KError(E.ISDIR);
          if ((existing as MemDir).entries.size > 0) throw new KError(E.NOTEMPTY);
          newDir.nlink--;
          existing.nlink = 0;
        } else {
          if (inode.isDir) throw new KError(E.NOTDIR);
          existing.nlink--;
          if (existing.nlink === 0) existing.evict();
        }
      }
      if (inode.isDir) {
        // A directory may not be moved into its own subtree.
        if (newDir !== this && isAncestor(inode as MemDir, newDir)) throw new KError(E.INVAL);
        this.nlink--;
        newDir.nlink++;
      }
      this.entries.delete(oldName);
      // Keep directory order stable: replacing an entry keeps its slot.
      newDir.entries.set(newName, inode);
    }
    inode.ctime = inode.sb.clock.now();
    this.touchModified();
    newDir.touchModified();
    this.sb.changed(this);
    if (newDir !== this) this.sb.changed(newDir);
    if (flags & RENAME_EXCHANGE) {
      fsnotifyMove(this, oldName, newDir, newName, inode, null);
      fsnotifyMove(newDir, newName, this, oldName, existing as Inode, null);
    } else {
      fsnotifyMove(this, oldName, newDir, newName, inode, existing ?? null);
    }
  }

  readdir(): DirEntry[] {
    const out: DirEntry[] = [];
    for (const [name, inode] of this.entries) out.push({ name, inode });
    return out;
  }

  open(): File {
    throw new KError(E.ISDIR);
  }
}

function isAncestor(dir: MemDir, candidate: MemDir): boolean {
  if (dir === candidate) return true;
  for (const child of dir.entries.values()) {
    if (child instanceof MemDir && isAncestor(child, candidate)) return true;
  }
  return false;
}

export class MemFile extends Inode {
  declare readonly sb: MemFs;
  /** Never persisted (persist.ts): made by the kernel for this boot only, as the fetch network's CA bundle. */
  volatile = false;
  private data: Uint8Array = EMPTY;
  private len = 0;
  private lazy: LazyContent | null = null;
  private loading: Promise<void> | null = null;
  /** Bytes charged to the filesystem (MemFs.usedBytes): none for contents an image holds, until they change. */
  private charged = 0;

  constructor(sb: MemFs, mode: number, cred?: Cred) {
    super(sb, S_IFREG | (mode & 0o7777), cred);
  }

  get size(): number {
    return this.len;
  }

  /** Attaches contents that are fetched on first use. */
  setLazy(size: number, loader: LazyContent): void {
    this.chargeTo(0);
    this.data = EMPTY;
    this.len = size;
    this.lazy = loader;
  }

  get isLoaded(): boolean {
    return this.lazy === null;
  }

  /** Replaces the contents, taking ownership of `bytes`. */
  setContents(bytes: Uint8Array): void {
    this.chargeTo(bytes.byteLength);
    this.lazy = null;
    this.data = bytes;
    this.len = bytes.byteLength;
    this.touchModified();
    this.sb.changed(this);
    fsnotify(this, IN_MODIFY);
  }

  load(): void | Promise<void> {
    if (!this.lazy) return;
    if (!this.loading) {
      const loader = this.lazy;
      this.loading = Promise.resolve(loader()).then(
        (bytes) => {
          if (this.lazy === loader) {
            // The image's contents: not charged until they change.
            this.lazy = null;
            this.data = bytes;
            this.len = bytes.byteLength;
          }
          this.loading = null;
        },
        (err) => {
          this.loading = null;
          throw new KError(E.IO, String(err));
        },
      );
    }
    return this.loading;
  }

  private requireLoaded(): void {
    if (this.lazy) throw new KError(E.IO, 'file contents not loaded');
  }

  read(pos: number, len: number): Uint8Array {
    this.requireLoaded();
    if (pos >= this.len || len <= 0) return EMPTY;
    return this.data.subarray(pos, Math.min(this.len, pos + len));
  }

  private reserve(capacity: number): void {
    if (capacity <= this.data.byteLength) return;
    let cap = Math.max(256, this.data.byteLength);
    while (cap < capacity) cap = cap < 1 << 20 ? cap * 2 : Math.ceil(cap * 1.5);
    const next = new Uint8Array(cap);
    next.set(this.data.subarray(0, this.len));
    this.data = next;
  }

  /** Charges the file as `size` bytes long, before it changes (ENOSPC). An unlinked file is not charged. */
  private chargeTo(size: number): void {
    const want = this.nlink > 0 ? size : 0;
    this.sb.charge(want - this.charged);
    this.charged = want;
  }

  write(pos: number, bytes: Uint8Array): number {
    this.requireLoaded();
    let end = pos + bytes.byteLength;
    if (end > 0x7fffffff) throw new KError(E.FBIG);
    if (this.nlink > 0) {
      // As much as there is room for (a short write), then ENOSPC.
      const most = this.charged + this.sb.room();
      if (Math.max(end, this.len) > most) {
        if (this.len > most || pos >= most) this.sb.charge(Math.max(end, this.len) - this.charged);
        bytes = bytes.subarray(0, most - pos);
        end = most;
      }
      this.chargeTo(Math.max(end, this.len));
    }
    this.reserve(end);
    this.data.set(bytes, pos);
    if (end > this.len) this.len = end;
    this.touchModified();
    this.sb.changed(this);
    if (bytes.byteLength > 0) fsnotify(this, IN_MODIFY);
    return bytes.byteLength;
  }

  truncate(size: number): void {
    if (size < 0 || size > 0x7fffffff) throw new KError(E.INVAL);
    if (this.lazy) {
      if (size !== 0) throw new KError(E.IO, 'file contents not loaded');
      this.lazy = null;
      this.len = 0;
      this.data = EMPTY;
    } else if (size < this.len) {
      this.chargeTo(size);
      // Zero the tail so that growing the file again exposes zeros.
      this.data.fill(0, size, this.len);
      this.len = size;
      if (size === 0) this.data = EMPTY;
    } else if (size > this.len) {
      this.chargeTo(size);
      this.reserve(size);
      this.len = size;
    }
    this.touchModified();
    this.sb.changed(this);
    fsnotify(this, IN_MODIFY);
  }

  /** Direct access for kernel-internal consumers (exec, persistence). */
  contents(): Uint8Array {
    this.requireLoaded();
    return this.data.subarray(0, this.len);
  }

  open(flags: number): File {
    return new RegularFile(this, flags);
  }

  evict(): void {
    // The last name is gone: the space is the filesystem's again (an open
    // file keeps the contents, uncharged, until its last reference drops).
    this.chargeTo(0);
  }
}

export class MemSymlink extends Inode {
  readonly target: string;

  constructor(sb: MemFs, target: string, cred?: Cred) {
    super(sb, S_IFLNK | 0o777, cred);
    this.target = target;
  }

  get size(): number {
    return this.target.length;
  }

  readlink(): string {
    return this.target;
  }

  open(): File {
    throw new KError(E.LOOP);
  }
}

/** Character/block devices, FIFOs and socket nodes. */
export class MemNode extends Inode {
  declare readonly sb: MemFs;
  /** Kernel object bound to this node (a pipe for FIFOs, a socket, ...). */
  bound: unknown = null;

  constructor(sb: MemFs, mode: number, rdev: number, cred?: Cred) {
    super(sb, mode, cred);
    this.rdev = rdev;
  }

  open(flags: number, task: Task | null): File | Promise<File> {
    switch (this.mode & S_IFMT) {
      case S_IFCHR:
      case S_IFBLK:
        return this.sb.host.openDevice(this, flags, task);
      case S_IFIFO:
        return this.sb.host.openFifo(this, flags, task);
      default:
        throw new KError(E.NXIO);
    }
  }
}
