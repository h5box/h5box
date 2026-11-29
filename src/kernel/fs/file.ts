// Open file descriptions ("struct file"): what a file descriptor refers to.

import {
  IN_ACCESS,
  IN_CLOSE_NOWRITE,
  IN_CLOSE_WRITE,
  O_ACCMODE,
  O_APPEND,
  O_NONBLOCK,
  O_PATH,
  O_RDONLY,
  O_RDWR,
  O_WRONLY,
  POLLIN,
  POLLOUT,
  SEEK_CUR,
  SEEK_DATA,
  SEEK_END,
  SEEK_HOLE,
  SEEK_SET,
  S_IFCHR,
  modeToDtype,
} from '../../shared/abi.ts';
import { osBytesLength, type KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KDirent, KStat } from '../../shared/kcalls.ts';
import type { OpenWrite } from '../audit.ts';
import { fsnotify } from '../inotify.ts';
import type { Lease } from '../lease.ts';
import type { Task } from '../task.ts';
import type { WaitQueue } from '../wait.ts';
import type { Inode } from './inode.ts';
import { releaseFileLocks } from './locks.ts';

export interface PathNode {
  name: string;
  inode: Inode;
}
/** A resolved location: components from the root (index 0) down to the node. */
export type Path = PathNode[];

export function pathToString(path: Path): string {
  if (path.length <= 1) return '/';
  let s = '';
  for (let i = 1; i < path.length; i++) s += '/' + path[i].name;
  return s;
}

let nextAnonIno = 1;

export abstract class File {
  /** Access mode and status flags (O_APPEND, O_NONBLOCK, ...). */
  flags: number;
  pos = 0;
  /** Number of references held by fd tables and kernel objects. */
  refs = 0;
  path: Path | null = null;
  inode: Inode | null = null;
  /** Opened for writing while the audit record is on: reported at the last close (audit.ts). */
  audit: OpenWrite | null = null;
  /** While a thread reads it without the kernel (lease.ts): `pos` is then in the thread's channel, not here. */
  lease: Lease | null = null;
  private anonIno = 0;

  constructor(flags: number) {
    this.flags = flags;
  }

  get nonblock(): boolean {
    return (this.flags & O_NONBLOCK) !== 0;
  }
  get readable(): boolean {
    if (this.flags & O_PATH) return false;
    const acc = this.flags & O_ACCMODE;
    return acc === O_RDONLY || acc === O_RDWR;
  }
  get writable(): boolean {
    if (this.flags & O_PATH) return false;
    const acc = this.flags & O_ACCMODE;
    return acc === O_WRONLY || acc === O_RDWR;
  }
  /** Whether a thread may read it without the kernel (lease.ts): a regular file whose every change the kernel sees (fs/memfs.ts). */
  get leasable(): boolean {
    return false;
  }
  /** A new open file description of what this one is of, with `flags` (an open of /proc/<pid>/fd/<n>); null: none. */
  reopen(_flags: number): File | null {
    return null;
  }

  ref(): this {
    this.refs++;
    return this;
  }
  unref(): void {
    if (--this.refs === 0) {
      if (this.inode && !(this.flags & O_PATH)) fsnotify(this.inode, this.writable ? IN_CLOSE_WRITE : IN_CLOSE_NOWRITE);
      if (this.audit) this.audit.audit.closed(this, this.audit);
      // Its open file description locks (F_OFD_SETLK, flock) go with it.
      if (this.inode) releaseFileLocks(this, this.inode);
      this.release();
    }
  }

  read(_task: Task | null, _len: number): Uint8Array | Promise<Uint8Array> {
    throw new KError(E.INVAL);
  }
  write(_task: Task | null, _data: Uint8Array): number | Promise<number> {
    throw new KError(E.INVAL);
  }
  pread(_len: number, _pos: number): Uint8Array {
    throw new KError(E.SPIPE);
  }
  pwrite(_data: Uint8Array, _pos: number): number {
    throw new KError(E.SPIPE);
  }
  /**
   * pread() and pwrite() for callers that can wait (the syscalls, sendfile):
   * files on external storage may answer later (fs/extfs.ts). mmap() uses
   * the plain ones.
   */
  preadAsync(len: number, pos: number): Uint8Array | Promise<Uint8Array> {
    return this.pread(len, pos);
  }
  pwriteAsync(data: Uint8Array, pos: number): number | Promise<number> {
    return this.pwrite(data, pos);
  }
  seek(_offset: number, _whence: number): number {
    throw new KError(E.SPIPE);
  }
  truncate(_size: number): void {
    throw new KError(E.INVAL);
  }
  readdir(_maxBytes: number): KDirent[] {
    throw new KError(E.NOTDIR);
  }
  ioctl(_task: Task | null, _request: number, _arg: KValue): KValue | Promise<KValue> {
    throw new KError(E.NOTTY);
  }
  fsync(): void | Promise<void> {}

  stat(): KStat {
    if (this.inode) return this.inode.stat();
    if (!this.anonIno) this.anonIno = nextAnonIno++;
    const now = Date.now(); // wall clock: a file's time
    return {
      dev: 0,
      ino: this.anonIno,
      mode: this.anonMode(),
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      size: 0,
      blksize: 4096,
      blocks: 0,
      atime: now,
      mtime: now,
      ctime: now,
    };
  }
  protected anonMode(): number {
    return S_IFCHR | 0o600;
  }

  /** Current readiness as a POLL* mask. */
  poll(): number {
    return POLLIN | POLLOUT;
  }
  /** Queues that are woken whenever readiness may have changed. */
  pollQueues(): WaitQueue[] {
    return [];
  }

  /** Called when the last reference is dropped. */
  protected release(): void {}

  /** What /proc/<pid>/fd/<n> shows for files without a path. */
  describe(): string {
    return this.path ? pathToString(this.path) : `anon_inode:[${this.anonName()}]`;
  }
  /** Names a file that has no path. Spelled out, because class names do not survive minification. */
  protected anonName(): string {
    return 'file';
  }
}

/** A regular file backed by an inode's read/write/truncate. */
export class RegularFile extends File {
  declare inode: Inode;

  constructor(inode: Inode, flags: number) {
    super(flags);
    this.inode = inode;
  }

  read(_task: Task | null, len: number): Uint8Array {
    if (!this.readable) throw new KError(E.BADF);
    const data = this.inode.read(this.pos, len);
    this.pos += data.byteLength;
    if (data.byteLength > 0) fsnotify(this.inode, IN_ACCESS);
    return data;
  }

  write(_task: Task | null, data: Uint8Array): number {
    if (!this.writable) throw new KError(E.BADF);
    if (this.flags & O_APPEND) this.pos = this.inode.size;
    const n = this.inode.write(this.pos, data);
    this.pos += n;
    return n;
  }

  pread(len: number, pos: number): Uint8Array {
    if (!this.readable) throw new KError(E.BADF);
    if (pos < 0) throw new KError(E.INVAL);
    const data = this.inode.read(pos, len);
    if (data.byteLength > 0) fsnotify(this.inode, IN_ACCESS);
    return data;
  }

  pwrite(data: Uint8Array, pos: number): number {
    if (!this.writable) throw new KError(E.BADF);
    if (pos < 0) throw new KError(E.INVAL);
    // Linux quirk: with O_APPEND, pwrite() appends regardless of the offset.
    if (this.flags & O_APPEND) pos = this.inode.size;
    return this.inode.write(pos, data);
  }

  seek(offset: number, whence: number): number {
    if (whence === SEEK_DATA || whence === SEEK_HOLE) {
      if (offset < 0 || offset >= this.inode.size) throw new KError(E.NXIO);
      this.pos = whence === SEEK_DATA ? offset : this.inode.size;
      return this.pos;
    }
    let base: number;
    switch (whence) {
      case SEEK_SET: base = 0; break;
      case SEEK_CUR: base = this.pos; break;
      case SEEK_END: base = this.inode.size; break;
      default: throw new KError(E.INVAL);
    }
    const pos = base + offset;
    if (pos < 0 || !Number.isSafeInteger(pos)) throw new KError(E.INVAL);
    this.pos = pos;
    return pos;
  }

  truncate(size: number): void {
    if (!this.writable) throw new KError(E.INVAL);
    this.inode.truncate(size);
  }
}

/** Size in bytes of a linux_dirent64 record for `name`. */
export function direntRecordSize(nameBytes: number): number {
  return (19 + nameBytes + 1 + 7) & ~7;
}

/**
 * An open directory. Reading it walks the names the directory had when the
 * stream was at its start (opened, or sought back to 0), so that a position
 * stays on the same entry while the directory changes, as Linux's d_off does:
 * every entry that is still there is returned exactly once, one removed
 * before the stream reaches it is not returned, and one added since is not
 * either (tmpfs behaves the same). A position is 2 + the name's index.
 */
export class DirFile extends File {
  declare inode: Inode;
  declare path: Path;
  private task: Task | null;
  private names: string[] | null = null;

  constructor(inode: Inode, path: Path, flags: number, task: Task | null) {
    super(flags);
    this.inode = inode;
    this.path = path;
    this.task = task;
  }

  read(): Uint8Array {
    throw new KError(E.ISDIR);
  }
  write(): number {
    throw new KError(E.BADF);
  }
  pread(): Uint8Array {
    throw new KError(E.ISDIR);
  }
  pwrite(): number {
    throw new KError(E.BADF);
  }

  seek(offset: number, whence: number): number {
    let pos: number;
    if (whence === SEEK_SET) pos = offset;
    else if (whence === SEEK_CUR) pos = this.pos + offset;
    else throw new KError(E.INVAL);
    if (pos < 0) throw new KError(E.INVAL);
    this.pos = pos;
    // Back at the start (rewinddir): the next read sees the directory as it is then.
    if (pos === 0) this.names = null;
    return pos;
  }

  readdir(maxBytes: number): KDirent[] {
    const current = new Map<string, Inode>();
    for (const e of this.inode.readdir(this.task)) current.set(e.name, e.inode);
    const names = (this.names ??= [...current.keys()]);
    const out: KDirent[] = [];
    let used = 0;
    const parent = this.path.length >= 2 ? this.path[this.path.length - 2].inode : this.inode;
    for (;;) {
      let ent: KDirent;
      const off = this.pos + 1;
      if (this.pos === 0) ent = { ino: this.inode.ino, off, type: modeToDtype(this.inode.mode), name: '.' };
      else if (this.pos === 1) ent = { ino: parent.ino, off, type: modeToDtype(parent.mode), name: '..' };
      else {
        if (this.pos - 2 >= names.length) break;
        const name = names[this.pos - 2];
        const inode = current.get(name);
        // Removed since the stream started: skip it.
        if (!inode) {
          this.pos++;
          continue;
        }
        ent = { ino: inode.ino, off, type: modeToDtype(inode.mode), name };
      }
      const size = direntRecordSize(osBytesLength(ent.name));
      if (used + size > maxBytes) {
        if (out.length === 0) throw new KError(E.INVAL);
        break;
      }
      used += size;
      out.push(ent);
      this.pos++;
    }
    fsnotify(this.inode, IN_ACCESS);
    return out;
  }
}
