// External storage: files whose contents stay outside the kernel's memory,
// in storage that a driver reaches. The drivers: the browser's origin private
// file system (kernel/opfs.web.ts), Blobs the page hands over (fs/blobs.ts,
// read-only) and a directory of the host under Node (node/hostdir.ts).
//
// The kernel holds the tree (names, sizes, times) in memory, read from the
// driver when mounting, so lookups and listings never wait. Contents are read
// and written in place, through one handle per open file that every
// descriptor and process with the file open shares. Changes to the tree are
// made in memory at once and by the driver in the same order, one at a time
// (ExtFs.run); the syscalls that make them wait for the driver
// (takeStorageWork), so that its errors reach the program.
//
// The storage may refuse to move or remove a file that is open (OPFS: a sync
// access handle locks its file), which POSIX allows. Around such a change the
// file is parked: its handle is closed, the driver makes the change, and the
// handle is opened again where the file now is, while reads and writes wait.
// A file removed while open moves to a hidden directory (TRASH) until it is
// last closed. What else differs from a Linux filesystem is in
// docs/architecture.md (外部存储).

import {
  IN_ACCESS,
  IN_MODIFY,
  O_APPEND,
  RENAME_NOREPLACE,
  SEEK_CUR,
  SEEK_END,
  SEEK_SET,
  S_IFDIR,
  S_IFMT,
  S_IFREG,
} from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { fsnotify, fsnotifyCreate, fsnotifyDelete, fsnotifyMove } from '../inotify.ts';
import type { Task } from '../task.ts';
import { File } from './file.ts';
import { Inode, SuperBlock, type DirEntry, type StatFs } from './inode.ts';

/** An entry of a directory of the storage. */
export interface ExtEntry {
  name: string;
  dir: boolean;
  /** Files: their size, and when they last changed (ms since the epoch). */
  size: number;
  mtime: number;
}

/** A file of the storage, open. */
export interface ExtHandle {
  /** Up to `len` bytes at `pos` (fewer at the end of the file). */
  read(pos: number, len: number): Uint8Array | Promise<Uint8Array>;
  /** Writes all of `data` at `pos` (zeros fill a gap before it), or throws (ENOSPC). */
  write(pos: number, data: Uint8Array): void;
  truncate(size: number): void;
  size(): number;
  /** Makes what was written durable (fsync). */
  flush(): void;
  /** Lets go of the file; what was written stays written. */
  close(): void;
  /** Reads answer later (Blobs): mmap() reads the mapped range before it maps. */
  readonly asyncReads?: boolean;
}

/**
 * What a storage offers the kernel. Paths are names from the storage's root
 * (none of them "", "." or ".."). Errors are KErrors: EBUSY when something
 * outside the box holds a file, ENOSPC when the storage is full.
 */
export interface ExtDriver {
  /** The type /proc/mounts shows. */
  readonly fstype: string;
  readonly readOnly: boolean;
  /** move() takes directories too. */
  readonly movesDirectories: boolean;
  list(path: string[]): Promise<ExtEntry[]>;
  /** Opens a file to read, and to write unless the storage is read-only. */
  open(path: string[]): Promise<ExtHandle>;
  /** Creates an empty file. */
  create(path: string[]): Promise<void>;
  mkdir(path: string[]): Promise<void>;
  /** Removes a file or an empty directory (any directory if `recursive`). */
  remove(path: string[], recursive: boolean): Promise<void>;
  /** Moves a file (or a directory, see movesDirectories) to where nothing is. */
  move(from: string[], to: string[]): Promise<void>;
  /** Bytes the storage holds in all and has free (statfs). */
  usage(): Promise<{ total: number; free: number }>;
  /** A file's contents as a Blob, without reading them. */
  blob(path: string[]): Promise<Blob>;
  /** The storage is unmounted: let go of it. */
  close(): void;
}

/** f_type of statfs(): storage that something outside the kernel serves, as FUSE's. */
const FUSE_SUPER_MAGIC = 0x65735546;
/** At the storage's root, where files removed while open wait for their last close. Hidden from the box. */
export const TRASH = '.h5box-trash';
/** Modes the storage reports for everything: it keeps none (vfat with umask 022 does the same). */
const DIR_MODE = 0o755;
const FILE_MODE = 0o755;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();

/** The storage work the last change of a tree started (ExtFs.change). */
let storageWork: Promise<void> | null = null;

/**
 * Takes the storage work that the changes made since the last call started,
 * if any: a syscall that changed a tree on external storage waits for it and
 * reports its error. Call it once before and once after the change.
 */
export function takeStorageWork(): Promise<void> | null {
  const work = storageWork;
  storageWork = null;
  return work;
}

/** An error of the storage as the kernel reports it. */
export function storageError(err: unknown): KError {
  if (err instanceof KError) return err;
  return new KError(E.IO, String((err as Error)?.message ?? err));
}

function then<T, R>(value: T | Promise<T>, fn: (v: T) => R): R | Promise<R> {
  return value instanceof Promise ? value.then(fn) : fn(value);
}

/** A file whose handle is closed around a move, and where it is before and after. */
interface Move {
  file: ExtFile;
  from: string[];
  to: string[];
}

export class ExtFs extends SuperBlock {
  readonly fstype: string;
  readonly root: ExtDir;
  readonly driver: ExtDriver;
  /** Reports what goes wrong where no syscall waits (closing, parking). */
  log: (message: string) => void = () => {};
  /** Resolves once the storage is let go of, after the last mount went (release). */
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  private tail: Promise<unknown> = Promise.resolve();
  private space = { total: 0, free: 0, at: -Infinity };
  private refreshing = false;
  /** Files that are open, or have a handle still to close. */
  private readonly active = new Set<ExtFile>();
  private released = false;
  private closing = false;
  private trashed = 0;
  private nextTrash = 0;

  private constructor(driver: ExtDriver) {
    super();
    this.driver = driver;
    this.fstype = driver.fstype;
    this.readOnly = driver.readOnly;
    this.fixedAttrs = true;
    this.root = new ExtDir(this, null, '');
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  /** Reads the storage's tree. */
  static async mount(driver: ExtDriver): Promise<ExtFs> {
    const fs = new ExtFs(driver);
    try {
      await fs.load(fs.root, []);
      await fs.refreshSpace();
    } catch (err) {
      driver.close();
      throw storageError(err);
    }
    return fs;
  }

  private async load(dir: ExtDir, path: string[]): Promise<void> {
    const subdirs: Promise<void>[] = [];
    for (const e of await this.driver.list(path)) {
      if (path.length === 0 && e.name === TRASH) {
        // Left behind by a box that went away with files open: nothing holds them any more.
        if (!this.readOnly) await this.driver.remove([TRASH], true).catch(() => {});
        continue;
      }
      if (e.dir) {
        const d = new ExtDir(this, dir, e.name);
        dir.entries.set(e.name, d);
        dir.nlink++;
        subdirs.push(this.load(d, [...path, e.name]));
      } else {
        dir.entries.set(e.name, new ExtFile(this, dir, e.name, e.size, e.mtime));
      }
    }
    await Promise.all(subdirs);
  }

  /** Runs `op` once everything queued before it is done. */
  run<T>(op: () => T | Promise<T>): Promise<T> {
    const p = this.tail.then(op);
    this.tail = p.catch(() => {});
    return p;
  }

  /** Queues the storage's side of a change to the tree; the syscall that made it waits for it (takeStorageWork). */
  change(op: () => Promise<void>): Promise<void> {
    const p = this.run(op).catch((err) => {
      throw storageError(err);
    });
    p.catch(() => {});
    storageWork = p;
    return p;
  }

  /** Resolves once the changes queued so far are made (fsync). */
  drain(): Promise<void> {
    return this.run(() => {});
  }

  statfs(): StatFs {
    if (performance.now() - this.space.at > 2000) void this.refreshSpace();
    const blocks = Math.floor(this.space.total / 4096);
    const free = Math.floor(this.space.free / 4096);
    return { type: FUSE_SUPER_MAGIC, bsize: 4096, blocks, bfree: free, bavail: free, files: 0, ffree: 0, namelen: 255 };
  }

  private async refreshSpace(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const u = await this.driver.usage();
      this.space = { total: u.total, free: Math.max(0, Math.min(u.free, u.total)), at: performance.now() };
    } catch {
      // statfs() keeps what it had.
    } finally {
      this.refreshing = false;
    }
  }

  /** The last mount of this filesystem is gone: let go of the storage once nothing is open. */
  release(): void {
    this.released = true;
    this.finish();
  }

  private finish(): void {
    if (!this.released || this.active.size > 0 || this.closing) return;
    this.closing = true;
    void this.run(() => this.driver.close())
      .catch((err) => this.log(`closing ${this.fstype}: ${storageError(err).message}`))
      .finally(() => this.resolveClosed());
  }

  /** `file` was opened (`opening`) or last closed. */
  track(file: ExtFile, opening: boolean): void {
    if (opening) this.active.add(file);
    else {
      this.active.delete(file);
      this.finish();
    }
  }

  /**
   * Runs `op`, which moves files whose handles the storage may not let it
   * move: those that have one are closed first, and opened again where the
   * files are when it is done (where they were, if it failed).
   */
  async moving(moves: Move[], op: () => Promise<void>): Promise<void> {
    const parked: { m: Move; done: () => void }[] = [];
    for (const m of moves) {
      const h = m.file.handle;
      if (!h) continue;
      let done!: () => void;
      m.file.parking = new Promise<void>((resolve) => (done = resolve));
      m.file.handle = null;
      parked.push({ m, done });
      h.close();
    }
    let ok = false;
    try {
      await op();
      ok = true;
    } finally {
      for (const { m, done } of parked) {
        try {
          m.file.handle = await this.driver.open(ok ? m.to : m.from);
        } catch (err) {
          // The file stays without a handle: its reads and writes fail with EIO.
          this.log(`reopening /${(ok ? m.to : m.from).join('/')}: ${storageError(err).message}`);
        }
        m.file.parking = null;
        done();
      }
    }
  }

  /** The storage's side of removing `file` (at `path`): it waits in TRASH if it is open. */
  disposal(file: ExtFile, path: string[]): () => Promise<void> {
    if (file.opens === 0) return () => this.driver.remove(path, false);
    const trash = [TRASH, `${(++this.nextTrash).toString(36)}-${Math.random().toString(36).slice(2, 8)}`];
    file.trash = trash;
    return async () => {
      if (this.trashed++ === 0) await this.driver.mkdir([TRASH]).catch(() => {});
      await this.moving([{ file, from: path, to: trash }], () => this.driver.move(path, trash));
    };
  }

  /** `file`, removed while open, was last closed: its contents can go now. */
  async emptyTrash(trash: string[]): Promise<void> {
    await this.driver.remove(trash, false);
    if (--this.trashed === 0) await this.driver.remove([TRASH], false).catch(() => {});
  }

  /** The storage's side of moving `node` from `from` to `to`; `inside` is what a directory holds. */
  async move(node: ExtDir | ExtFile, from: string[], to: string[], inside: { rel: string[]; node: ExtDir | ExtFile }[]): Promise<void> {
    const d = this.driver;
    if (node instanceof ExtFile) return this.moving([{ file: node, from, to }], () => d.move(from, to));
    if (d.movesDirectories) {
      const files: Move[] = [];
      for (const e of inside) if (e.node instanceof ExtFile) files.push({ file: e.node, from: [...from, ...e.rel], to: [...to, ...e.rel] });
      return this.moving(files, () => d.move(from, to));
    }
    // One by one: directories first, then their files; the old directories go last, deepest first.
    await d.mkdir(to);
    for (const e of inside) {
      const a = [...from, ...e.rel];
      const b = [...to, ...e.rel];
      if (e.node instanceof ExtDir) await d.mkdir(b);
      else await this.moving([{ file: e.node, from: a, to: b }], () => d.move(a, b));
    }
    for (let i = inside.length - 1; i >= 0; i--) if (inside[i].node instanceof ExtDir) await d.remove([...from, ...inside[i].rel], false);
    await d.remove(from, false);
  }
}

function checkName(dir: ExtDir, name: string): void {
  // vfat refuses it too; OPFS in Chromium does (and it separates paths on Windows).
  if (name.includes('\\')) throw new KError(E.INVAL, 'names on external storage cannot contain "\\"');
  if (encoder.encode(name).byteLength > 255) throw new KError(E.NAMETOOLONG);
  if (!dir.parent && name === TRASH) throw new KError(E.INVAL, `${TRASH} is reserved`);
}

export class ExtDir extends Inode {
  declare readonly sb: ExtFs;
  parent: ExtDir | null;
  name: string;
  readonly entries = new Map<string, ExtDir | ExtFile>();

  constructor(sb: ExtFs, parent: ExtDir | null, name: string) {
    super(sb, S_IFDIR | DIR_MODE);
    this.parent = parent;
    this.name = name;
    this.nlink = 2;
  }

  get size(): number {
    return 4096;
  }

  /** Names from the storage's root. */
  path(): string[] {
    const names: string[] = [];
    for (let d: ExtDir = this; d.parent; d = d.parent) names.push(d.name);
    return names.reverse();
  }

  /** Everything below, directories before what they hold (as moving it must go). */
  inside(): { rel: string[]; node: ExtDir | ExtFile }[] {
    const out: { rel: string[]; node: ExtDir | ExtFile }[] = [];
    const walk = (d: ExtDir, rel: string[]): void => {
      for (const [name, node] of d.entries) {
        out.push({ rel: [...rel, name], node });
        if (node instanceof ExtDir) walk(node, [...rel, name]);
      }
    };
    walk(this, []);
    return out;
  }

  lookup(name: string): Inode | null {
    return this.entries.get(name) ?? null;
  }

  readdir(): DirEntry[] {
    const out: DirEntry[] = [];
    for (const [name, inode] of this.entries) out.push({ name, inode });
    return out;
  }

  private add(name: string, node: ExtDir | ExtFile): string[] {
    checkName(this, name);
    if (this.entries.has(name)) throw new KError(E.EXIST);
    this.entries.set(name, node);
    if (node instanceof ExtDir) this.nlink++;
    this.touchModified();
    fsnotifyCreate(this, name, node);
    return [...this.path(), name];
  }

  /** The storage would not make `node`: it goes from the tree again. */
  private undo(name: string, node: ExtDir | ExtFile): void {
    if (this.entries.get(name) !== node) return;
    this.entries.delete(name);
    if (node instanceof ExtDir) this.nlink--;
    node.nlink = 0;
    fsnotifyDelete(this, name, node);
  }

  create(name: string): Inode {
    const file = new ExtFile(this.sb, this, name, 0, this.sb.clock.now());
    const path = this.add(name, file);
    this.sb.change(async () => {
      try {
        await this.sb.driver.create(path);
      } catch (err) {
        file.failed = storageError(err);
        this.undo(name, file);
        throw err;
      }
    });
    return file;
  }

  mkdir(name: string): Inode {
    const dir = new ExtDir(this.sb, this, name);
    const path = this.add(name, dir);
    this.sb.change(async () => {
      try {
        await this.sb.driver.mkdir(path);
      } catch (err) {
        this.undo(name, dir);
        throw err;
      }
    });
    return dir;
  }

  /** No hard links (EPERM, as vfat), after the check Linux makes first. */
  link(_name: string, inode: Inode): void {
    throw new KError(inode.sb === this.sb ? E.PERM : E.XDEV);
  }

  /** Regular files only: the storage has no devices, FIFOs or sockets (EPERM, as vfat). */
  mknod(name: string, mode: number): Inode {
    const type = mode & S_IFMT;
    if (type !== 0 && type !== S_IFREG) throw new KError(E.PERM);
    return this.create(name);
  }

  unlink(name: string): void {
    const node = this.entries.get(name);
    if (!node) throw new KError(E.NOENT);
    if (node instanceof ExtDir) throw new KError(E.ISDIR);
    const path = [...this.path(), name];
    this.entries.delete(name);
    node.parent = null;
    node.nlink = 0;
    node.ctime = this.sb.clock.now();
    this.touchModified();
    fsnotifyDelete(this, name, node);
    this.sb.change(this.sb.disposal(node, path));
  }

  rmdir(name: string): void {
    const node = this.entries.get(name);
    if (!node) throw new KError(E.NOENT);
    if (!(node instanceof ExtDir)) throw new KError(E.NOTDIR);
    if (node.entries.size > 0) throw new KError(E.NOTEMPTY);
    const path = [...this.path(), name];
    this.entries.delete(name);
    node.parent = null;
    node.nlink = 0;
    this.nlink--;
    this.touchModified();
    fsnotifyDelete(this, name, node);
    this.sb.change(() => this.sb.driver.remove(path, false));
  }

  rename(oldName: string, newDirInode: Inode, newName: string, flags: number): void {
    if (!(newDirInode instanceof ExtDir) || newDirInode.sb !== this.sb) throw new KError(E.XDEV);
    // No RENAME_EXCHANGE or RENAME_WHITEOUT: vfat has neither (EINVAL).
    if (flags & ~RENAME_NOREPLACE) throw new KError(E.INVAL);
    const newDir = newDirInode;
    const node = this.entries.get(oldName);
    if (!node) throw new KError(E.NOENT);
    const existing = newDir.entries.get(newName);
    if (existing === node) return;
    checkName(newDir, newName);
    if (existing) {
      if (flags & RENAME_NOREPLACE) throw new KError(E.EXIST);
      if (existing instanceof ExtDir) {
        if (!(node instanceof ExtDir)) throw new KError(E.ISDIR);
        if (existing.entries.size > 0) throw new KError(E.NOTEMPTY);
      } else if (node instanceof ExtDir) throw new KError(E.NOTDIR);
    }
    if (node instanceof ExtDir) {
      for (let d: ExtDir | null = newDir; d; d = d.parent) if (d === node) throw new KError(E.INVAL);
    }
    const fs = this.sb;
    const from = [...this.path(), oldName];
    const to = [...newDir.path(), newName];
    // What the directory holds now is what the storage will hold when this change's turn comes.
    const inside = node instanceof ExtDir ? node.inside() : [];
    let replace: (() => Promise<void>) | null = null;
    if (existing instanceof ExtFile) {
      existing.parent = null;
      existing.nlink = 0;
      replace = fs.disposal(existing, to);
    } else if (existing) {
      existing.parent = null;
      existing.nlink = 0;
      newDir.nlink--;
      replace = () => fs.driver.remove(to, false);
    }
    this.entries.delete(oldName);
    // Replacing an entry keeps its place in the directory's order.
    newDir.entries.set(newName, node);
    node.parent = newDir;
    node.name = newName;
    if (node instanceof ExtDir) {
      this.nlink--;
      newDir.nlink++;
    }
    node.ctime = fs.clock.now();
    this.touchModified();
    newDir.touchModified();
    fsnotifyMove(this, oldName, newDir, newName, node, existing ?? null);
    fs.change(async () => {
      if (replace) await replace();
      await fs.move(node, from, to, inside);
    });
  }

  open(): File {
    throw new KError(E.ISDIR);
  }
}

export class ExtFile extends Inode {
  declare readonly sb: ExtFs;
  parent: ExtDir | null;
  name: string;
  private len: number;
  /** The open file on the storage, shared by all who have it open. */
  handle: ExtHandle | null = null;
  /** Open descriptions, and opens under way. */
  opens = 0;
  /** While the handle is closed around a move (ExtFs.moving): resolves when it is back. */
  parking: Promise<void> | null = null;
  /** Where the file waits for its last close after it was removed (ExtFs.disposal). */
  trash: string[] | null = null;
  /** Why the storage would not create the file. */
  failed: KError | null = null;

  constructor(sb: ExtFs, parent: ExtDir, name: string, size: number, mtime: number) {
    super(sb, S_IFREG | FILE_MODE);
    this.parent = parent;
    this.name = name;
    this.len = size;
    this.atime = this.mtime = this.ctime = mtime;
  }

  get size(): number {
    return this.len;
  }

  /** Where the file is on the storage once the changes queued so far are made. */
  path(): string[] {
    if (this.trash) return this.trash;
    if (!this.parent) throw new KError(E.NOENT);
    return [...this.parent.path(), this.name];
  }

  async open(flags: number): Promise<File> {
    const fs = this.sb;
    if (this.opens++ === 0) fs.track(this, true);
    if (!this.handle) {
      try {
        const path = this.path();
        await fs.run(async () => {
          if (this.failed) throw this.failed;
          if (this.handle) return;
          this.handle = await fs.driver.open(path);
          this.len = this.handle.size();
        });
      } catch (err) {
        this.closeOne();
        throw storageError(err);
      }
    }
    return new ExtOpenFile(this, flags);
  }

  /** A description of the file was released: the last one closes the handle. */
  closeOne(): void {
    if (--this.opens > 0) return;
    const fs = this.sb;
    void fs
      .run(async () => {
        if (this.opens > 0) return;
        // As close(2), no flush: what was written is the file's, durable after fsync().
        const h = this.handle;
        this.handle = null;
        try {
          h?.close();
          if (this.trash) {
            const trash = this.trash;
            this.trash = null;
            await fs.emptyTrash(trash);
          }
        } finally {
          fs.track(this, false);
        }
      })
      .catch((err) => fs.log(`closing ${this.name}: ${storageError(err).message}`));
  }

  /** Bytes at `pos`, fewer at the end of the file. */
  readAt(pos: number, len: number): Uint8Array | Promise<Uint8Array> {
    if (this.parking) return this.parking.then(() => this.readAt(pos, len));
    const n = Math.min(len, this.len - pos);
    if (n <= 0) return EMPTY;
    const h = this.handle;
    if (!h) throw new KError(E.IO, 'the file is not open on its storage');
    try {
      const data = h.read(pos, n);
      return data instanceof Promise ? data.catch((err) => Promise.reject(storageError(err))) : data;
    } catch (err) {
      throw storageError(err);
    }
  }

  writeAt(pos: number, data: Uint8Array): number | Promise<number> {
    if (this.parking) return this.parking.then(() => this.writeAt(pos, data));
    const h = this.handle;
    if (!h) throw new KError(E.IO, 'the file is not open on its storage');
    if (!Number.isSafeInteger(pos + data.byteLength)) throw new KError(E.FBIG);
    try {
      h.write(pos, data);
    } catch (err) {
      throw storageError(err);
    }
    this.wrote(pos + data.byteLength, data.byteLength > 0);
    return data.byteLength;
  }

  private wrote(end: number, modified: boolean): void {
    if (end > this.len) this.len = end;
    this.touchModified();
    if (modified) fsnotify(this, IN_MODIFY);
  }

  /** writeAt() for callers that cannot wait (mmap's write-back): a write while parked is made when the handle is back. */
  writeNow(pos: number, data: Uint8Array): number {
    const parking = this.parking;
    if (!parking) return this.writeAt(pos, data) as number;
    const copy = data.slice();
    void parking.then(() => this.writeAt(pos, copy)).catch((err) => this.sb.log(`writing ${this.name}: ${storageError(err).message}`));
    this.wrote(pos + data.byteLength, data.byteLength > 0);
    return data.byteLength;
  }

  truncate(size: number): void {
    if (size < 0 || !Number.isSafeInteger(size)) throw new KError(E.INVAL);
    if (this.sb.readOnly) throw new KError(E.ROFS);
    const h = this.handle;
    if (h && !this.parking) {
      try {
        h.truncate(size);
      } catch (err) {
        throw storageError(err);
      }
    } else {
      // Not open (truncate(2), O_TRUNC before the open), or parked: in turn, with a handle of its own if need be.
      const fs = this.sb;
      const path = this.path();
      fs.change(async () => {
        const own = this.handle ?? (await fs.driver.open(path));
        try {
          own.truncate(size);
        } finally {
          if (own !== this.handle) own.close();
        }
      });
    }
    this.len = size;
    this.touchModified();
    fsnotify(this, IN_MODIFY);
  }

  read(pos: number, len: number): Uint8Array {
    const data = this.readAt(pos, len);
    if (!(data instanceof Promise)) return data;
    data.catch(() => {});
    throw new KError(E.IO, 'the storage answers asynchronously');
  }

  /** The contents as a Blob, which the storage reads when it is read (after what is written so far). */
  blob(): Promise<Blob> {
    const path = this.path();
    return this.sb.run(() => {
      if (this.handle && !this.parking) this.handle.flush();
      return this.sb.driver.blob(path);
    });
  }

  /** For the loader: a handle of its own, in turn, unless the file is open. */
  readAsync(pos: number, len: number): Uint8Array | Promise<Uint8Array> {
    if (this.handle || this.parking) return this.readAt(pos, len);
    const fs = this.sb;
    const path = this.path();
    return fs.run(async () => {
      if (this.handle) return this.readAt(pos, len);
      const h = await fs.driver.open(path);
      try {
        return await h.read(pos, Math.max(0, Math.min(len, h.size() - pos)));
      } finally {
        h.close();
      }
    });
  }
}

/** An open description of a file on external storage. */
export class ExtOpenFile extends File {
  declare inode: ExtFile;
  /** The range mmap() maps, read before it does (prepareMap). */
  private mapped: { pos: number; data: Uint8Array } | null = null;

  constructor(inode: ExtFile, flags: number) {
    super(flags);
    this.inode = inode;
  }

  read(_task: Task | null, len: number): Uint8Array | Promise<Uint8Array> {
    if (!this.readable) throw new KError(E.BADF);
    return then(this.inode.readAt(this.pos, len), (data) => {
      this.pos += data.byteLength;
      if (data.byteLength > 0) fsnotify(this.inode, IN_ACCESS);
      return data;
    });
  }

  write(_task: Task | null, data: Uint8Array): number | Promise<number> {
    if (!this.writable) throw new KError(E.BADF);
    const pos = this.flags & O_APPEND ? this.inode.size : this.pos;
    return then(this.inode.writeAt(pos, data), (n) => {
      this.pos = pos + n;
      return n;
    });
  }

  preadAsync(len: number, pos: number): Uint8Array | Promise<Uint8Array> {
    if (!this.readable) throw new KError(E.BADF);
    if (pos < 0) throw new KError(E.INVAL);
    return then(this.inode.readAt(pos, len), (data) => {
      if (data.byteLength > 0) fsnotify(this.inode, IN_ACCESS);
      return data;
    });
  }

  pwriteAsync(data: Uint8Array, pos: number): number | Promise<number> {
    if (!this.writable) throw new KError(E.BADF);
    if (pos < 0) throw new KError(E.INVAL);
    // Linux quirk: with O_APPEND, pwrite() appends regardless of the offset.
    return this.inode.writeAt(this.flags & O_APPEND ? this.inode.size : pos, data);
  }

  /** For mmap(): from the range prepareMap() read, or straight from a storage that answers at once. */
  pread(len: number, pos: number): Uint8Array {
    if (!this.readable) throw new KError(E.BADF);
    const m = this.mapped;
    if (m && pos >= m.pos && pos <= m.pos + m.data.byteLength) {
      return m.data.subarray(pos - m.pos, Math.min(m.data.byteLength, pos - m.pos + len));
    }
    return this.inode.read(pos, len);
  }

  /** For mmap()'s write-back. */
  pwrite(data: Uint8Array, pos: number): number {
    if (!this.writable) throw new KError(E.BADF);
    return this.inode.writeNow(this.flags & O_APPEND ? this.inode.size : pos, data);
  }

  /**
   * Before mmap() copies in [pos, pos + len): reads it now if the storage
   * answers asynchronously, or the file is parked. Null when there is no
   * need. endMap() lets go of it.
   */
  prepareMap(pos: number, len: number): Promise<void> | null {
    const inode = this.inode;
    if (!inode.parking && !inode.handle?.asyncReads) return null;
    return (async () => {
      const end = Math.min(inode.size, pos + len);
      const data = new Uint8Array(Math.max(0, end - pos));
      for (let off = 0; off < data.byteLength; ) {
        const chunk = await inode.readAt(pos + off, Math.min(data.byteLength - off, 1 << 20));
        if (chunk.byteLength === 0) break;
        data.set(chunk, off);
        off += chunk.byteLength;
      }
      this.mapped = { pos, data };
    })();
  }

  endMap(): void {
    this.mapped = null;
  }

  seek(offset: number, whence: number): number {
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

  /** Writes what the handle holds back, and waits for the changes to the tree queued so far. */
  fsync(): Promise<void> {
    const inode = this.inode;
    if (inode.handle && !inode.parking) {
      try {
        inode.handle.flush();
      } catch (err) {
        throw storageError(err);
      }
    }
    return inode.sb.drain();
  }

  protected release(): void {
    this.inode.closeOne();
  }
}
