// memfd_create(2): a regular file in memory without a name, and its seals (fcntl F_ADD_SEALS, F_GET_SEALS).
//
// Its contents count against the box's file data as a tmpfs file's do (limits.ts): it lives in a memory
// filesystem of its own, mounted nowhere, until its last reference goes (descriptors, shared mappings,
// messages in flight). Having no path, dup, fork and a descriptor passed over a socket reach the one open file
// description; an open of /proc/<pid>/fd/N makes another, as Linux does (Vfs.reopen).
//
// Seals, as Linux's (mm/memfd.c): F_SEAL_SHRINK and F_SEAL_GROW refuse size changes, F_SEAL_WRITE and
// F_SEAL_FUTURE_WRITE writes and new writable shared mappings (EPERM). F_SEAL_WRITE is refused (EBUSY) while a
// process maps the file writable and shared; F_SEAL_FUTURE_WRITE leaves such mappings be, and what they change
// is written back as before (mm.ts). F_SEAL_EXEC is kept and does nothing more: no file here is run from a
// descriptor. A file made without MFD_ALLOW_SEALING starts sealed with F_SEAL_SEAL.

import * as A from '../../shared/abi.ts';
import { osBytesLength } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { Mm } from '../mm.ts';
import type { Cred, Task } from '../task.ts';
import { RegularFile, type File } from './file.ts';
import { MemFile, MemFs, type FsHost } from './memfs.ts';

const ALL_SEALS = A.F_SEAL_SEAL | A.F_SEAL_SHRINK | A.F_SEAL_GROW | A.F_SEAL_WRITE | A.F_SEAL_FUTURE_WRITE | A.F_SEAL_EXEC;
const WRITE_SEALS = A.F_SEAL_WRITE | A.F_SEAL_FUTURE_WRITE;
/** NAME_MAX less the "memfd:" Linux puts before the name. */
const NAME_MAX = 249;
const FLAGS = A.MFD_CLOEXEC | A.MFD_ALLOW_SEALING | A.MFD_HUGETLB | A.MFD_NOEXEC_SEAL | A.MFD_EXEC;

class MemfdNode extends MemFile {
  seals = 0;

  /** It has no name (nlink 0, as Linux reports), though it counts as a file the box holds until it goes. */
  stat(): KStat {
    return { ...super.stat(), nlink: 0 };
  }

  truncate(size: number): void {
    if ((size < this.size && this.seals & A.F_SEAL_SHRINK) || (size > this.size && this.seals & A.F_SEAL_GROW)) throw new KError(E.PERM);
    super.truncate(size);
  }
}

class MemfdFile extends RegularFile {
  declare inode: MemfdNode;
  private readonly name: string;

  constructor(inode: MemfdNode, name: string, flags = A.O_RDWR | A.O_LARGEFILE) {
    super(inode, flags);
    this.name = name;
    inode.opens++;
  }

  reopen(flags: number): MemfdFile {
    const file = new MemfdFile(this.inode, this.name, flags);
    if (flags & A.O_TRUNC && file.writable) this.inode.truncate(0);
    return file;
  }

  /**
   * What of `data` a write at `pos` through a descriptor may write (not the write-back of a mapping: mm.ts uses
   * pwrite()): under F_SEAL_GROW, up to the end of the file (a short write), none from there on (EPERM).
   */
  private mayWrite(pos: number, data: Uint8Array): Uint8Array {
    const { seals, size } = this.inode;
    if (seals & WRITE_SEALS || (seals & A.F_SEAL_GROW && pos >= size && data.byteLength > 0)) throw new KError(E.PERM);
    return seals & A.F_SEAL_GROW ? data.subarray(0, size - pos) : data;
  }

  write(task: Task | null, data: Uint8Array): number {
    return super.write(task, this.mayWrite(this.flags & A.O_APPEND ? this.inode.size : this.pos, data));
  }

  pwriteAsync(data: Uint8Array, pos: number): number {
    return this.pwrite(this.mayWrite(this.flags & A.O_APPEND ? this.inode.size : pos, data), pos);
  }

  describe(): string {
    return `/memfd:${this.name} (deleted)`;
  }

  protected release(): void {
    const node = this.inode;
    if (--node.opens > 0) return;
    node.nlink = 0;
    node.evict();
    node.sb.releaseNode(node);
  }
}

/** Each kernel's filesystem of memfd files (they share the box's limits through `host`). */
const filesystems = new WeakMap<FsHost, MemFs>();

/** A new memfd file (memfd_create(2) without the descriptor): EINVAL for flags or a name Linux refuses. */
export function createMemfd(host: FsHost, name: string, flags: number, cred: Cred): File {
  // MFD_HUGETLB: there is no hugetlbfs here.
  if (flags & ~FLAGS || flags & A.MFD_HUGETLB || (flags & A.MFD_EXEC && flags & A.MFD_NOEXEC_SEAL)) throw new KError(E.INVAL);
  if (osBytesLength(name) > NAME_MAX) throw new KError(E.INVAL);
  let fs = filesystems.get(host);
  if (!fs) {
    filesystems.set(host, (fs = new MemFs(host, 'tmpfs')));
    // Its root holds no name: no node of the box's.
    fs.releaseNode(fs.root);
  }
  const node = new MemfdNode(fs, flags & A.MFD_NOEXEC_SEAL ? 0o666 : 0o777, cred);
  fs.chargeNode(node);
  // MFD_NOEXEC_SEAL allows sealing too, and starts with F_SEAL_EXEC.
  node.seals = (flags & (A.MFD_ALLOW_SEALING | A.MFD_NOEXEC_SEAL) ? 0 : A.F_SEAL_SEAL) | (flags & A.MFD_NOEXEC_SEAL ? A.F_SEAL_EXEC : 0);
  return new MemfdFile(node, name);
}

/** fcntl(F_GET_SEALS): EINVAL for a file that is not a memfd. */
export function getSeals(file: File): number {
  if (!(file instanceof MemfdFile)) throw new KError(E.INVAL);
  return file.inode.seals;
}

/** fcntl(F_ADD_SEALS). */
export function addSeals(file: File, seals: number): void {
  if (!(file instanceof MemfdFile)) throw new KError(E.INVAL);
  if (seals & ~ALL_SEALS) throw new KError(E.INVAL);
  const node = file.inode;
  if (!file.writable || node.seals & A.F_SEAL_SEAL) throw new KError(E.PERM);
  if (seals & A.F_SEAL_WRITE && !(node.seals & A.F_SEAL_WRITE)) {
    for (const m of Mm.sharedOf(node)) if (m.writable) throw new KError(E.BUSY);
  }
  node.seals |= seals;
}

/** Whether a writable shared mapping of `file` is refused: a memfd sealed against writes (EPERM). */
export function writeSealed(file: File): boolean {
  return file instanceof MemfdFile && (file.inode.seals & WRITE_SEALS) !== 0;
}
