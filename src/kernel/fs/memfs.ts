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
import { osBytesLength } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { fsnotify, fsnotifyCreate, fsnotifyDelete, fsnotifyLinkCount, fsnotifyMove } from '../inotify.ts';
import type { Cred, Task } from '../task.ts';
import { RegularFile, type File } from './file.ts';
import { Inode, SuperBlock, type DirEntry, type StatFs } from './inode.ts';

const EMPTY = new Uint8Array(0);
/** Default cap on unchanged image file contents kept in memory on the root filesystem (64 MiB). */
export const DEFAULT_IMAGE_CACHE_BYTES = 64 << 20;
/** Backing buffers shared read-only with long-lived kernel holders (dl.ts): copied before any write (MemFile.reserve). */
const frozenBuffers = new WeakSet<ArrayBufferLike>();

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
  /** Nodes (MemFs.usedFiles) the memory filesystems may hold together; a node more is reported with filesFull() before ENOSPC. */
  readonly filesLimit: number;
  filesUsed: number;
  filesFull(): void;
}

export type LazyContent = () => Uint8Array | Promise<Uint8Array>;

/** The memory filesystems that let go of contents they can load again when the box's quota is short (MemFs.reclaim), by quota. */
const reclaimers = new WeakMap<FsQuota, Set<MemFs>>();

/**
 * A file's contents as a snapshot keeps them (snapshot.ts): its bytes, or
 * (`data` null) the loader that still provides them; `source`: what they
 * have been unchanged since (MemFile.markSource), if anything.
 */
export interface FileContent {
  data: Uint8Array | null;
  size: number;
  source: unknown;
}

/** A memory filesystem's size when none is set (tmpfs without size=): no limit of the box's, only what statfs() names. */
export const MEMFS_CAPACITY = 4 * 1024 * 1024 * 1024;

export class MemFs extends SuperBlock {
  readonly fstype: string;
  readonly root: MemDir;
  readonly host: FsHost;
  /**
   * Bytes of file data charged to the filesystem: the contents of its files,
   * except those of an image's files it still holds unchanged (the lower layer;
   * a file is charged in full when first changed). Unlinked files give theirs back
   * once their last open reference goes too.
   */
  usedBytes = 0;
  /**
   * Of usedBytes: what the box's quota counts (FsQuota.fsUsed), the file data
   * in memory. All of it, but for a volume's contents not loaded (chargeImages).
   */
  heldBytes = 0;
  /**
   * Of usedBytes: file data that only snapshots hold (snapshot.ts), the
   * contents files had before they were changed or removed.
   */
  retained = 0;
  /** Unchanged image file contents currently loaded in memory (not a volume's: !chargeImages); reported as /proc/meminfo Cached. */
  cachedBytes = 0;
  /** Cap on cachedBytes: least recently used idle image files drop past this (Infinity: no cap; 0: drop as soon as unused). */
  cacheLimit = Infinity;
  /** The filesystem's size (tmpfs size=): writing past it fails with ENOSPC. */
  capacityBytes = MEMFS_CAPACITY;
  /**
   * Contents an image holds are charged too (MemFile.settle): a volume's
   * files are its own wherever their contents are kept (volume.ts); the
   * box's quota counts them while they are in memory.
   */
  chargeImages = false;
  /**
   * Files note which blocks of this many bytes changed since their contents
   * were those of a loader (MemFile.changes): a volume writes only those
   * (volume.ts). 0: not noted.
   */
  changeBlock = 0;
  /**
   * Nodes charged to the filesystem (files, directories, symbolic links,
   * device nodes, FIFOs, sockets; a node with several names once): its root
   * and those made in it (MemDir.create, mkdir, mknod, symlink), not an
   * image's (the lower layer, as for usedBytes). A node gives its back when
   * its last name goes, unless a snapshot holds it.
   */
  usedFiles = 0;
  /** Of usedFiles: nodes only snapshots hold (snapshot.ts), removed from the tree since. */
  retainedFiles = 0;
  /** Invoked after any change: a volume notes what to commit (volume.ts). */
  onChange: ((inode: Inode) => void) | null = null;
  /** The nodes charged (usedFiles counts those of them in the tree and those kept). */
  private madeNodes = new WeakSet<Inode>();
  /** Nodes a snapshot holds: removed, they stay charged as retainedFiles. */
  private keptNodes = new WeakSet<Inode>();
  /** Files whose contents are in memory and can be reloaded from their source (an image or volume layer), least recently used first. */
  private readonly loaded = new Set<MemFile>();
  /** Unlinked files that still have an open reference (nlink === 0 && opens > 0): stay charged until last close. */
  readonly orphans = new Set<MemFile>();

  constructor(host: FsHost, fstype = 'tmpfs') {
    super();
    this.host = host;
    this.fstype = fstype;
    this.root = new MemDir(this, 0o755);
    this.chargeNode(this.root, true);
  }

  /** Charges a node made in the filesystem: ENOSPC past the box's limit of nodes, unless `force`. */
  chargeNode(node: Inode, force = false): void {
    const q = this.host.quota;
    if (!force && q && q.filesUsed >= q.filesLimit) {
      q.filesFull();
      throw new KError(E.NOSPC);
    }
    this.madeNodes.add(node);
    this.usedFiles++;
    if (q) q.filesUsed++;
  }

  /** `node` has lost its last name (and last open file): what it was charged is given back, or stays the snapshots'. */
  releaseNode(node: Inode): void {
    if (node.nlink === 0) this.loaded.delete(node as MemFile);
    if (node instanceof MemFile && node.opens > 0) return;
    if (!this.madeNodes.has(node)) return;
    if (this.keptNodes.has(node)) {
      this.retainedFiles++;
      return;
    }
    this.usedFiles--;
    const q = this.host.quota;
    if (q) q.filesUsed--;
  }

  /** An unlinked file is opened again (e.g. an open whose load() finished after unlink): put its node back in accounting. */
  adoptOrphan(file: MemFile): void {
    this.orphans.add(file);
    if (!this.madeNodes.has(file)) return;
    if (this.keptNodes.has(file)) {
      this.retainedFiles--;
      return;
    }
    this.usedFiles++;
    const q = this.host.quota;
    if (q) q.filesUsed++;
  }

  /** A snapshot holds `node` (snapshot.ts, when it takes one). */
  keepNode(node: Inode): void {
    if (this.madeNodes.has(node)) this.keptNodes.add(node);
  }

  /**
   * Counts the nodes exactly, whatever the limit (snapshot.ts, after a
   * restore or a drop): those in the tree (`live`) and those only
   * snapshots hold (`held`, the nodes of all their records).
   */
  settleNodes(live: ReadonlySet<Inode>, held: ReadonlySet<Inode>): void {
    this.keptNodes = new WeakSet();
    let used = 0;
    let retained = 0;
    for (const node of live) if (this.madeNodes.has(node)) used++;
    for (const node of held) {
      if (!this.madeNodes.has(node)) continue;
      this.keptNodes.add(node);
      if (!live.has(node)) retained++;
    }
    const q = this.host.quota;
    if (q) q.filesUsed += used + retained - this.usedFiles;
    this.usedFiles = used + retained;
    this.retainedFiles = retained;
  }

  /** Bytes that may still be written: the filesystem's own room, or the box's (FsQuota) if that is less. */
  room(): number {
    const q = this.host.quota;
    const own = this.capacityBytes - this.usedBytes;
    return q ? Math.min(own, q.fsLimit - q.fsUsed) : own;
  }

  /**
   * Makes room in the box's quota for `bytes` more (none: for what is over it), as far as the memory
   * filesystems can let go of contents they can load again (reclaim; `keep` stays). Returns room().
   */
  makeRoom(bytes: number, keep?: MemFile): number {
    const q = this.host.quota;
    for (const fs of (q && reclaimers.get(q)) || []) {
      const short = bytes - (q!.fsLimit - q!.fsUsed);
      if (short <= 0) break;
      fs.reclaim(short, keep);
    }
    return this.room();
  }

  /**
   * Charges `bytes` of file data (gives them back if negative), and `held` more of them in memory, which the
   * box's quota counts (all of them but for a volume's contents not loaded): ENOSPC if there is no room,
   * unless `force`. `keep`: the file that changes, whose contents stay (makeRoom).
   */
  charge(bytes: number, force = false, held = bytes, keep?: MemFile): void {
    const q = this.host.quota;
    if (!force) {
      if (held > 0) this.makeRoom(held, keep);
      const short = held > 0 && q !== undefined && held > q.fsLimit - q.fsUsed;
      if (short || (bytes > 0 && bytes > this.capacityBytes - this.usedBytes)) {
        if (short) q!.fsFull();
        throw new KError(E.NOSPC);
      }
    }
    this.usedBytes += bytes;
    this.hold(held);
  }

  /** Counts `bytes` more of file data in memory against the box's quota (fewer if negative), whatever the limit. */
  hold(bytes: number): void {
    this.heldBytes += bytes;
    const q = this.host.quota;
    if (q) q.fsUsed += bytes;
  }

  /** Lets go of contents in memory it can load again, `bytes` of them if it can (`keep` stays), least recently used first. */
  reclaim(bytes: number, keep?: MemFile): void {
    // Those that cannot let go now (open, leased, loading) go to the end.
    const later: MemFile[] = [];
    for (const file of this.loaded) {
      if (bytes <= 0) break;
      if (file === keep) continue;
      const size = file.size;
      if (file.drop()) bytes -= size;
      else {
        this.loaded.delete(file);
        if (file.nlink > 0 && file.reclaimable) later.push(file);
      }
    }
    for (const file of later) this.loaded.add(file);
  }

  /** Drops least recently used cached image contents past `cacheLimit` (`keep` stays). */
  trimCache(keep?: MemFile): void {
    if (this.cachedBytes > this.cacheLimit) this.reclaim(this.cachedBytes - this.cacheLimit, keep);
  }

  /** reclaim() is asked of it when the box's quota is short, while `on`. */
  protected reclaiming(on: boolean): void {
    const q = this.host.quota;
    if (!q) return;
    let all = reclaimers.get(q);
    if (!all) reclaimers.set(q, (all = new Set()));
    if (on) all.add(this);
    else all.delete(this);
  }

  /** `file`'s contents were loaded, or it was opened: keeps those used last longest. */
  used(file: MemFile): void {
    this.loaded.delete(file);
    // One removed while its contents were on their way is none of the tree's: nothing would take it off again.
    if (file.nlink > 0 && file.reclaimable) this.loaded.add(file);
  }

  /** Removes `file` from the reclaimable LRU (dropped, changed, or unlinked). */
  forget(file: MemFile): void {
    this.loaded.delete(file);
  }

  /** Whether statfs()'s total is a limit set on it (tmpfs size=, the box's limits.fsBytes), not MEMFS_CAPACITY alone. */
  sized(): boolean {
    return this.capacityBytes !== MEMFS_CAPACITY || (this.host.quota?.fsLimit ?? Infinity) !== Infinity;
  }

  statfs(): StatFs {
    const q = this.host.quota;
    const total = Math.ceil(Math.min(this.capacityBytes, q ? q.fsLimit : Infinity) / 4096);
    const free = Math.max(0, Math.floor(this.room() / 4096));
    // Nodes: the box's limit and what is left of it (df -i), as all memory filesystems share it.
    const files = q && q.filesLimit !== Infinity ? q.filesLimit : null;
    return {
      type: TMPFS_MAGIC,
      bsize: 4096,
      blocks: total,
      bfree: free,
      bavail: free,
      files: files ?? 1 << 20,
      ffree: files === null ? 1 << 19 : Math.max(0, files - q!.filesUsed),
      namelen: 255,
    };
  }

  changed(inode: Inode): void {
    if (this.onChange) this.onChange(inode);
  }

  /** Unmounted for good: closed files no longer count against the box's limit; open ones stay charged until closed. */
  release(extraRoots?: Iterable<MemDir>): void {
    const seen = new Set<Inode>();
    const drop = (inode: Inode): void => {
      if (seen.has(inode)) return;
      seen.add(inode);
      if (inode instanceof MemDir) {
        for (const child of inode.entries.values()) if (child.sb === this) drop(child);
        inode.entries.clear();
        inode.nlink = 0;
      } else {
        inode.nlink = 0;
        inode.evict();
      }
    };
    drop(this.root);
    if (extraRoots) for (const dir of extraRoots) drop(dir);
    let keepBytes = this.retained;
    let keepHeld = this.retained;
    let keepFiles = 0;
    for (const f of this.orphans) {
      keepBytes += f.chargedBytes;
      keepHeld += f.heldBytes;
      if (this.madeNodes.has(f)) keepFiles++;
    }
    this.hold(keepHeld - this.heldBytes);
    this.usedBytes = keepBytes;
    this.cachedBytes = 0;
    this.loaded.clear();
    const q = this.host.quota;
    if (q) q.filesUsed += keepFiles - this.usedFiles;
    this.usedFiles = keepFiles;
    this.retainedFiles = 0;
    if (this.orphans.size === 0) this.madeNodes = new WeakSet();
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
    if (this.nlink === 0) throw new KError(E.NOENT);
    if (this.entries.has(name)) throw new KError(E.EXIST);
    this.entries.set(name, inode);
    this.touchModified();
    this.sb.changed(this);
    fsnotifyCreate(this, name, inode);
  }

  lookup(name: string): Inode | null {
    return this.entries.get(name) ?? null;
  }

  /** A node made here as `name` (where nodes grow): ENOENT if unlinked, EEXIST, then ENOSPC past the box's limit of nodes. */
  private made<T extends Inode>(name: string, node: T): T {
    if (this.nlink === 0) throw new KError(E.NOENT);
    if (this.entries.has(name)) throw new KError(E.EXIST);
    this.sb.chargeNode(node);
    this.add(name, node);
    return node;
  }

  create(name: string, mode: number, cred: Cred): Inode {
    return this.made(name, new MemFile(this.sb, mode, cred));
  }

  mkdir(name: string, mode: number, cred: Cred): Inode {
    const d = this.made(name, new MemDir(this.sb, mode, cred));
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
    return this.made(name, node);
  }

  symlink(name: string, target: string, cred: Cred): Inode {
    return this.made(name, new MemSymlink(this.sb, target, cred));
  }

  link(name: string, inode: Inode): void {
    if (inode.sb !== this.sb) throw new KError(E.XDEV);
    if (inode.isDir) throw new KError(E.PERM);
    this.add(name, inode);
    inode.nlink++;
    if (inode instanceof MemFile && inode.nlink === 1) inode.linked();
    inode.ctime = inode.sb.clock.now();
    this.sb.changed(inode);
    fsnotifyLinkCount(inode);
  }

  unlink(name: string): void {
    const inode = this.entries.get(name);
    if (!inode) throw new KError(E.NOENT);
    if (inode.isDir) throw new KError(E.ISDIR);
    this.entries.delete(name);
    inode.nlink--;
    inode.ctime = inode.sb.clock.now();
    if (inode.nlink === 0) {
      inode.evict();
      this.sb.releaseNode(inode);
    }
    this.touchModified();
    this.sb.changed(this);
    this.sb.changed(inode);
    fsnotifyDelete(this, name, inode);
  }

  rmdir(name: string): void {
    const inode = this.entries.get(name);
    if (!inode) throw new KError(E.NOENT);
    if (!(inode instanceof MemDir)) throw new KError(E.NOTDIR);
    if (inode.entries.size > 0) throw new KError(E.NOTEMPTY);
    this.entries.delete(name);
    inode.nlink = 0;
    this.sb.releaseNode(inode);
    this.nlink--;
    this.touchModified();
    this.sb.changed(this);
    fsnotifyDelete(this, name, inode);
  }

  rename(oldName: string, newDirInode: Inode, newName: string, flags: number): void {
    if (!(newDirInode instanceof MemDir) || newDirInode.sb !== this.sb) throw new KError(E.XDEV);
    const newDir = newDirInode;
    if (this.nlink === 0 || newDir.nlink === 0) throw new KError(E.NOENT);
    const inode = this.entries.get(oldName);
    if (!inode) throw new KError(E.NOENT);
    const existing = newDir.entries.get(newName);
    // The same file: nothing to do, unless nothing may be there (renameat2 checks that first).
    if (existing === inode && !(flags & RENAME_NOREPLACE)) return;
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
          this.sb.releaseNode(existing);
        } else {
          if (inode.isDir) throw new KError(E.NOTDIR);
          existing.nlink--;
          if (existing.nlink === 0) {
            existing.evict();
            this.sb.releaseNode(existing);
          }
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
  /** Never kept (snapshot.ts, isVolatile): made by the kernel for this boot only, as the fetch network's CA bundle. */
  volatile = false;
  /**
   * Volatile only until its contents first change (a host command's stub, hostcmd.ts): what a program writes
   * into it (cp over it, O_TRUNC) is an ordinary file, in snapshots. See touchModified().
   */
  volatileUntilChanged = false;
  /**
   * The contents: the first `len` bytes of `data`. A thread may be reading them without the kernel (lease.ts),
   * which ends before they change: the length is set through `len` alone, and bytes are changed in place only in
   * the buffer reserve() returns, both of which see to it (Inode.leasesEnd).
   */
  private data: Uint8Array = EMPTY;
  #len = 0;
  private lazy: LazyContent | null = null;
  private loading: Promise<void> | null = null;
  /** What the contents are, unchanged (a loader, or a mark the kernel set): forgotten at the first change. */
  private source: unknown = null;
  /** Where blocks are noted (MemFs.changeBlock): what the contents were (a loader, a mark), and the blocks changed since. */
  private since: unknown = null;
  private blocks: Set<number> | null = null;
  /**
   * A snapshot holds `data` too (snapshot.ts): it is copied before it is
   * changed, and what the file lets go of stays charged, as the snapshots'.
   */
  private shared = false;
  /** Bytes charged to the filesystem (MemFs.usedBytes): none for contents an image holds, until they change. */
  private charged = 0;
  /** Of `charged`: what the box's quota counts (MemFs.heldBytes): all of it, but for a volume's contents not in memory. */
  private held = 0;
  /** Bytes currently counted in MemFs.cachedBytes (unchanged loaded image contents, not a volume's). */
  private cached = 0;
  /** Open files of it (MemFileOpen): while there are any, its contents stay in memory (drop()). */
  opens = 0;

  constructor(sb: MemFs, mode: number, cred?: Cred) {
    super(sb, S_IFREG | (mode & 0o7777), cred);
  }

  get size(): number {
    return this.#len;
  }

  private get len(): number {
    return this.#len;
  }
  private set len(bytes: number) {
    this.leasesEnd();
    this.#len = bytes;
  }

  /** Attaches contents that are fetched on first use. */
  setLazy(size: number, loader: LazyContent): void {
    this.chargeTo(0);
    this.data = EMPTY;
    this.len = size;
    this.lazy = loader;
    this.source = loader;
    this.since = this.blocks = null;
    this.shared = false;
    this.settleCached();
  }

  /**
   * Records that the contents are, as they are now, those of `source` (until
   * they change). A loader (an image's, a volume's layer) loads them from
   * then on, if they are not loaded nor being loaded.
   */
  markSource(source: unknown): void {
    const wasReclaimable = this.reclaimable;
    this.source = source;
    this.since = this.blocks = null;
    if (this.lazy && !this.loading && typeof source === 'function') this.lazy = source as LazyContent;
    this.settleCached();
    if (!wasReclaimable && this.reclaimable) this.sb.used(this);
  }

  /** The blocks (MemFs.changeBlock) changed since the contents were `since`, if they are noted. */
  changes(): { since: unknown; blocks: ReadonlySet<number> } | null {
    return this.blocks && { since: this.since, blocks: this.blocks };
  }

  /**
   * Notes changes from now on against `mark`, which stands for the contents as they are (what a volume's
   * commit writes, until moveSource() says where they are). Returns what was noted before, for untrack().
   */
  track(mark: object): { since: unknown; blocks: Set<number> | null } {
    const was = { since: this.since, blocks: this.blocks };
    this.since = mark;
    this.blocks = new Set();
    return was;
  }

  /** What `mark` stood for was not written after all: the changes are noted as they were before track(), and since. */
  untrack(mark: object, was: { since: unknown; blocks: Set<number> | null }): void {
    if (this.since !== mark) return;
    this.since = was.blocks && was.since;
    this.blocks = was.blocks && new Set([...was.blocks, ...this.blocks!]);
  }

  /**
   * The contents `from` stood for (a mark of track(), a loader of contents that moved) are `to`'s: they are
   * `to` from now on if they are unchanged since, else they changed since `to`.
   */
  moveSource(from: unknown, to: unknown): void {
    if (this.since === from && this.blocks!.size === 0) this.markSource(to);
    else if (this.since === from) this.since = to;
    else if (this.source === from) this.markSource(to);
  }

  /** Whether the contents are in memory and can be loaded from their source again (an image or a volume layer). */
  get reclaimable(): boolean {
    return this.lazy === null && typeof this.source === 'function';
  }

  /** Keeps MemFs.cachedBytes and the reclaimable LRU in step with this file's state. */
  private settleCached(): void {
    const want = this.nlink > 0 && !this.sb.chargeImages && this.reclaimable ? this.len : 0;
    if (want !== this.cached) {
      this.sb.cachedBytes += want - this.cached;
      this.cached = want;
    }
    if (!this.reclaimable || this.nlink === 0) this.sb.forget(this);
  }

  /** Whether the contents are still an image's, loaded or not: not charged, and to be had from the image again. */
  private get fromImage(): boolean {
    return this.lazy !== null || typeof this.source === 'function';
  }

  /** The contents as they are (to compare with what a snapshot has); an image's are their loader. */
  peek(): FileContent {
    if (this.fromImage) return { data: null, size: this.len, source: this.lazy ?? this.source };
    return { data: this.data, size: this.len, source: this.source };
  }

  /** The contents for a snapshot: the file shares its buffer until its next change, which copies it first. */
  freeze(): FileContent {
    const c = this.peek();
    if (c.data && c.size > 0) this.shared = true;
    return c;
  }

  /**
   * Puts back what freeze() gave; contents the file holds unchanged since
   * stay as they are. Charges nothing: the caller settles (settle(), MemFs.retained).
   */
  thaw(c: FileContent): void {
    if (c.data === null) {
      if (this.lazy === c.source || (this.lazy === null && this.source === c.source && this.len === c.size)) return;
      this.lazy = c.source as LazyContent;
      this.data = EMPTY;
      this.shared = false;
    } else {
      if (this.data === c.data && this.len === c.size && this.lazy === null) {
        this.source = c.source;
        this.settleCached();
        return;
      }
      this.lazy = null;
      this.data = c.data;
      this.shared = c.size > 0;
    }
    this.len = c.size;
    this.source = c.source;
    this.since = this.blocks = null;
    this.settleCached();
  }

  /** No snapshot holds the buffer any longer: changes need not copy it. */
  unshare(): void {
    this.shared = false;
  }

  /** Whether anything still holds this file (a name in the tree, or an open file description). */
  private get alive(): boolean {
    return this.nlink > 0 || this.opens > 0;
  }

  get chargedBytes(): number {
    return this.charged;
  }

  get heldBytes(): number {
    return this.held;
  }

  /** Given a name again after having none (MemDir.link). */
  linked(): void {
    this.sb.orphans.delete(this);
    this.settleCached();
    if (this.reclaimable) this.sb.used(this);
  }

  /**
   * Charges the file as it is now, whatever the limit: after a restore, which never needs more than there
   * was; a volume's file as it is laid (MemFs.chargeImages).
   */
  settle(): void {
    const want = this.alive && (this.sb.chargeImages || !this.fromImage) ? this.len : 0;
    const held = this.lazy === null || !this.sb.chargeImages ? want : 0;
    this.sb.charge(want - this.charged, true, held - this.held);
    this.charged = want;
    this.held = held;
    this.settleCached();
    if (this.nlink > 0 && this.reclaimable) this.sb.used(this);
  }

  get isLoaded(): boolean {
    return this.lazy === null;
  }

  /** Every change of the contents comes here (setContents, write, truncate): it ends volatileUntilChanged. */
  touchModified(): void {
    super.touchModified();
    if (this.volatileUntilChanged) this.volatile = this.volatileUntilChanged = false;
  }

  /** Replaces the contents, taking ownership of `bytes`. */
  setContents(bytes: Uint8Array): void {
    this.chargeTo(bytes.byteLength);
    this.lazy = null;
    this.source = this.since = this.blocks = null;
    this.shared = false;
    this.data = bytes;
    this.len = bytes.byteLength;
    this.settleCached();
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
          this.loading = null;
          if (this.lazy === loader) {
            // The image's contents: not charged until they change. A volume's are, and in memory now, the box's
            // quota counts them: what goes over it, other files let go of, if they can load theirs again.
            this.lazy = null;
            this.data = bytes;
            this.len = bytes.byteLength;
            this.sb.hold(this.charged - this.held);
            this.held = this.charged;
            this.settleCached();
            this.sb.used(this);
            this.sb.makeRoom(0, this);
            this.sb.trimCache(this);
          }
        },
        (err) => {
          this.loading = null;
          // The contents moved meanwhile (markSource): they are read from where they are now.
          if (this.lazy === loader && typeof this.source === 'function' && this.source !== loader) {
            this.lazy = this.source as LazyContent;
            return this.load();
          }
          // Bytes that could not be fetched (image.ts HttpSource): marked as such (KError.unfetched), the rest a plain EIO.
          throw err instanceof KError && err.unfetched ? err : new KError(E.IO, String(err));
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

  /** read(), loading the contents first if they are not in memory (they may have gone again meanwhile: drop()). */
  readAsync(pos: number, len: number): Uint8Array | Promise<Uint8Array> {
    const loading = this.load();
    return loading ? loading.then(() => this.readAsync(pos, len)) : this.read(pos, len);
  }

  /**
   * Lets go of the contents, which it loads again when they are used, if it can: they are in memory, unchanged
   * since their loader (markSource), linked in the tree, and no file of it is open (opens, including shared
   * mappings), leased (leases) or being loaded. Whether it did.
   */
  drop(): boolean {
    if (this.lazy || this.loading || this.opens > 0 || this.leases !== null || this.nlink === 0 || typeof this.source !== 'function') return false;
    this.sb.hold(-this.held);
    this.held = 0;
    this.lazy = this.source as LazyContent;
    this.data = EMPTY;
    this.shared = false;
    this.settleCached();
    return true;
  }

  /**
   * Bytes [from, to) are about to change: the contents are no longer those of their source. Where blocks are
   * noted (MemFs.changeBlock), those of the range are, against the source if nothing was noted yet.
   */
  private changing(from: number, to: number): void {
    const block = this.sb.changeBlock;
    if (block > 0) {
      if (!this.blocks && typeof this.source === 'function') {
        this.since = this.source;
        this.blocks = new Set();
      }
      for (let b = Math.floor(from / block); this.blocks && b * block < to; b++) this.blocks.add(b);
    }
    this.source = null;
    this.settleCached();
  }

  /**
   * The buffer to change the contents in, with room for `capacity` bytes: the file's own (a snapshot's or
   * kernel-held shared copy is copied first). The caller is about to change bytes in place, so nobody reads
   * the file without the kernel from here on.
   */
  private reserve(capacity: number): Uint8Array {
    this.leasesEnd();
    const cow = this.shared || (this.len > 0 && frozenBuffers.has(this.data.buffer));
    if (capacity <= this.data.byteLength && !cow) return this.data;
    let cap = Math.max(256, cow ? this.len : this.data.byteLength);
    while (cap < capacity) cap = cap < 1 << 20 ? cap * 2 : Math.ceil(cap * 1.5);
    const next = new Uint8Array(cap);
    next.set(this.data.subarray(0, this.len));
    this.data = next;
    this.shared = false;
    return next;
  }

  /** Bytes a change keeps charged although the file lets go of them: its buffer, if a snapshot holds it. */
  private kept(): number {
    return this.shared && this.charged > 0 ? this.len : 0;
  }

  /**
   * Charges the file as `size` bytes long, before it changes (ENOSPC). An
   * unlinked file stays charged while open, and gives its bytes back once its
   * last reference goes. A buffer a snapshot holds, which the change lets go
   * of, stays charged as the snapshots' (MemFs.retained). Contents changed are
   * in memory: the box's quota counts them, whether or not it did before (a
   * volume's not loaded: MemFs.heldBytes).
   */
  private chargeTo(size: number): void {
    const want = this.alive ? size : 0;
    const kept = this.kept();
    this.sb.charge(want - this.charged + kept, false, want - this.held + kept, this);
    this.sb.retained += kept;
    this.charged = this.held = want;
  }

  write(pos: number, bytes: Uint8Array): number {
    this.requireLoaded();
    let end = pos + bytes.byteLength;
    if (end > 0x7fffffff) throw new KError(E.FBIG);
    if (this.alive) {
      // As much as there is room for (a short write), then ENOSPC; a snapshot's copy needs room too.
      const most = this.charged - this.kept() + this.sb.makeRoom(Math.max(end, this.len) - this.charged + this.kept(), this);
      if (Math.max(end, this.len) > most) {
        if (this.len > most || pos >= most) this.sb.charge(Math.max(end, this.len) - this.charged + this.kept());
        bytes = bytes.subarray(0, most - pos);
        end = most;
      }
      this.chargeTo(Math.max(end, this.len));
    }
    // Past the end, what comes between is zeros, as new as what is written.
    this.changing(Math.min(pos, this.len), end);
    this.reserve(end).set(bytes, pos);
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
      this.chargeTo(0);
      this.lazy = null;
      this.source = this.since = this.blocks = null;
      this.len = 0;
      this.data = EMPTY;
    } else if (size < this.len) {
      this.chargeTo(size);
      this.changing(size, this.len);
      if (size === 0) {
        this.data = EMPTY;
        this.shared = false;
      } else {
        // Zero the tail so that growing the file again exposes zeros.
        this.reserve(size).fill(0, size, this.len);
      }
      this.len = size;
    } else if (size > this.len) {
      this.chargeTo(size);
      this.changing(this.len, size);
      this.reserve(size);
      this.len = size;
    }
    this.touchModified();
    this.sb.changed(this);
    fsnotify(this, IN_MODIFY);
    if (this.opens === 0 && this.reclaimable) this.sb.trimCache();
  }

  /** Direct access for kernel-internal consumers (exec, the fetch network's bundle). */
  contents(): Uint8Array {
    this.requireLoaded();
    return this.data.subarray(0, this.len);
  }

  /**
   * Read-only view for long-lived kernel holders (dl.ts): shares the backing
   * buffer until the file's next write or truncation, which copies it first.
   */
  shareContents(): Uint8Array {
    this.requireLoaded();
    if (this.len > 0) frozenBuffers.add(this.data.buffer);
    return this.data.subarray(0, this.len);
  }

  holdOpen(): void {
    const revived = !this.alive;
    this.opens++;
    if (revived) {
      this.sb.adoptOrphan(this);
      this.settle();
    }
  }

  releaseOpen(): void {
    if (--this.opens > 0) return;
    if (this.nlink === 0) {
      this.evict();
      this.sb.releaseNode(this);
    } else {
      this.sb.trimCache();
    }
  }

  open(flags: number): File {
    this.holdOpen();
    this.sb.used(this);
    return new MemFileOpen(this, flags);
  }

  evict(): void {
    if (this.alive) {
      // Unlinked while still open: bytes and node stay charged until the last reference goes (releaseOpen).
      this.sb.orphans.add(this);
      this.settleCached();
      return;
    }
    this.sb.orphans.delete(this);
    this.chargeTo(0);
    this.settleCached();
  }
}

/** An open file of a MemFile: counted in its `opens` until its last reference goes. */
class MemFileOpen extends RegularFile {
  declare inode: MemFile;

  /** What stat() tells of a MemFile, and its bytes, change only where its leases end first (Inode's setters, MemFile.len and reserve()). */
  get leasable(): boolean {
    return true;
  }

  protected release(): void {
    this.inode.releaseOpen();
  }
}

export class MemSymlink extends Inode {
  readonly target: string;

  constructor(sb: MemFs, target: string, cred?: Cred) {
    super(sb, S_IFLNK | 0o777, cred);
    this.target = target;
  }

  get size(): number {
    return osBytesLength(this.target);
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
