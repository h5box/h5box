// External storage: files whose contents stay outside the kernel's memory,
// in storage that a driver reaches. The drivers: the browser's origin private
// file system (kernel/opfs.web.ts), Blobs the page hands over (fs/blobs.ts,
// read-only), a directory of the host under Node (node/hostdir.ts) and a
// directory of the user's disk that the page picked (fs/localdir.ts).
//
// The kernel holds the tree (names, sizes, times) in memory, so lookups and
// listings do not wait. Storage only the box changes is read whole when
// mounting. Storage that others change too (`shared`: the user's directory,
// edited in their editor meanwhile) is read as the box uses it, and what the
// box has of it is checked against the storage again once it may be out of
// date (fresh(): a lookup that must ask the storage throws a Restart, and
// the call runs again once the answer is in). Contents are read and written
// in place, through one handle per open file that every descriptor and
// process with the file open shares. Changes to the tree are made in memory
// at once and by the driver in the same order, one at a time (ExtFs.run);
// the syscalls that make them wait for the driver (takeStorageWork), so that
// its errors reach the program.
//
// The storage may refuse to move or remove a file that is open (OPFS: a sync
// access handle locks its file), which POSIX allows. Around such a change the
// file is parked: its handle is closed, the driver makes the change, and the
// handle is opened again where the file now is, while reads and writes wait.
// A file removed while open moves to a hidden directory (TRASH) until it is
// last closed. What else differs from a Linux filesystem is in
// docs/architecture.md (外部存储) and docs/local-dir.md.
//
// Mounts that reach the same directory (one mounted twice, or one and a directory inside it) are a group
// (shared/dir-overlap.ts, join()): their files take the group's device and inode numbers, which go by where
// the files are from the group's top, so that a file is one file to the box's programs whichever mount reaches
// it (cp and mv onto the file itself at the other mount no longer empty or remove it). Each keeps its own tree
// and caches, so they tell one another what they change (tell()) and do their work with the storage in one
// order (join()): what one made, removed or wrote and closed is so at the others when they next look.
//
// On a mount whose changes need a grant (SuperBlock.grants), only processes
// that hold one get to change it: the checks are the kernel's (Vfs, Limits,
// Mm ask SuperBlock.ungranted), before anything here changes. When a grant
// ends, writeBack() puts what was written under it with the storage; nothing
// of the box's reaches it after that but what the embedder does through the
// API (and TRASH, emptied when the mount goes).

import {
  IN_ACCESS,
  IN_ATTRIB,
  IN_MODIFY,
  O_APPEND,
  RENAME_NOREPLACE,
  SEEK_CUR,
  SEEK_END,
  SEEK_SET,
  S_IFDIR,
  S_IFLNK,
  S_IFMT,
  S_IFREG,
} from '../../shared/abi.ts';
import { osBytesLength } from '../../shared/codec.ts';
import { RECHECK_MS, type DirHandleLike } from '../../shared/dir-access.ts';
import { dirOverlap, DirGroup, joinGroups, pathOverlap, type DirOverlap } from '../../shared/dir-overlap.ts';
import { E, KError, Restart, runningCall } from '../../shared/errno.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { fsnotify, fsnotifyCreate, fsnotifyDelete, fsnotifyMove } from '../inotify.ts';
import { rootCred, type Task } from '../task.ts';
import { File } from './file.ts';
import { Inode, SuperBlock, type DirEntry, type StatFs } from './inode.ts';
import { MemDir, type MemFs } from './memfs.ts';

/** An entry of a directory of the storage. */
export interface ExtEntry {
  name: string;
  dir: boolean;
  /** Files: their size, and when they last changed (ms since the epoch). */
  size: number;
  mtime: number;
  /**
   * A symbolic link the storage has (a directory of the host): its target, which the kernel follows in the box's
   * own tree, never the storage (the driver follows no link of the storage).
   */
  link?: string;
}

/** A file of the storage, open. */
export interface ExtHandle {
  /** Up to `len` bytes at `pos` (fewer at the end of the file). */
  read(pos: number, len: number): Uint8Array | Promise<Uint8Array>;
  /**
   * Writes all of `data` at `pos` (zeros fill a gap before it), or throws
   * (ENOSPC). A handle that holds writes back may make the caller wait.
   */
  write(pos: number, data: Uint8Array): void | Promise<void>;
  truncate(size: number): void;
  size(): number;
  /** Makes what was written durable (fsync); with the storage, for a handle that holds writes back. */
  flush(): void | Promise<void>;
  /** Lets go of the file; what was written stays written. */
  close(): void | Promise<void>;
  /** Reads answer later (Blobs): mmap() reads the mapped range before it maps. */
  readonly asyncReads?: boolean;
  /** When the storage's file last changed, for storage that others change (`shared`). */
  mtime?(): number;
  /** Holds writes the storage does not have yet: until they are written back, the box's idea of the file stands. */
  busy?(): boolean;
  /** The file changed outside the box: what the handle knows of it is out of date. */
  changed?(): void;
  /**
   * The file is removed while open (ExtDriver.keepRemoved): the handle takes
   * what it does not hold yet into memory and lets go of the storage's file.
   */
  detach?(): Promise<void>;
}

/** What changed outside the box (ExtDriver.watch): an entry, from the storage's root. */
export interface ExtChange {
  path: string[];
  /** A file's contents changed, or the entry appeared or went (moving is both). */
  type: 'modified' | 'appeared' | 'disappeared';
}

/** Where a storage is, to tell the mounts that reach the same directory (placeOverlap()): a directory's handle, or a directory of the host by its real path. */
export type ExtPlace = { handle: DirHandleLike } | { path: string };

/** How the storage at `place` lies to that at `other` (shared/dir-overlap.ts); null where neither is in the other, or that cannot be told. */
export function placeOverlap(place: ExtPlace, other: ExtPlace): Promise<DirOverlap | null> | DirOverlap | null {
  if ('handle' in place && 'handle' in other) return dirOverlap(place.handle, other.handle);
  if ('path' in place && 'path' in other) return pathOverlap(place.path, other.path);
  return null;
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
  /** Where the storage is (ExtFs.place). */
  readonly place?: ExtPlace;
  /** move() takes directories too. */
  readonly movesDirectories: boolean;
  /**
   * Others change the storage too (a directory of the user's disk): the tree
   * is read as it is used and checked against the storage again (ExtFs.fresh).
   */
  readonly shared?: boolean;
  /**
   * Names that differ in case only are the same entry (the disk of a Windows
   * or macOS host): lookups fold case, as vfat's. null: not known yet (no
   * name to tell by), asked again with caseOf() once there is one.
   */
  readonly foldsCase?: boolean | null;
  /** Whether the storage folds case, told by the entry at `path` (null if its name cannot tell). */
  caseOf?(path: string[]): Promise<boolean | null>;
  /** Names may be any bytes: names that are not UTF-8 reach it as PEP 383 escapes (shared/codec.ts); else they are EINVAL. */
  readonly rawNames?: boolean;
  /** The mode files show (0755 unless the driver says). */
  readonly fileMode?: number;
  /**
   * A file removed while open is kept in the box's memory, up to this many
   * bytes (its handle's detach()), instead of waiting on the storage (TRASH):
   * for storage that belongs to the user, which the box leaves nothing in.
   */
  readonly keepRemoved?: number;
  list(path: string[]): Promise<ExtEntry[]>;
  /** shared: what is at `path` now, null if nothing is. */
  stat?(path: string[]): Promise<ExtEntry | null>;
  /**
   * shared: tells `changed` what changes outside the box as it hears of it:
   * "unknown" when anything may have, "stopped" when it can no longer tell.
   * Resolves with whether it can tell at all.
   */
  watch?(changed: (changes: ExtChange[] | 'unknown' | 'stopped') => void): Promise<boolean>;
  /** Opens a file to read, and to write unless the storage is read-only. */
  open(path: string[]): Promise<ExtHandle>;
  /** Creates an empty file. */
  create(path: string[]): Promise<void>;
  mkdir(path: string[]): Promise<void>;
  /** Removes a file or an empty directory (any directory if `recursive`). */
  remove(path: string[], recursive: boolean): Promise<void>;
  /**
   * Puts `data` in file `path` in place of all it had, or leaves it as it was (what fails takes nothing of it): a writer
   * whose swap file takes the file's place as it closes (a directory's handle, OPFS), or a file made beside it, written,
   * and renamed over it (a directory of the host). None of the file's handles is open meanwhile (ExtFs.replace()).
   * Left out where the storage can do neither: the box saves nothing there whole (EOPNOTSUPP).
   */
  replace?(path: string[], data: Uint8Array): Promise<void>;
  /** Moves a file (or a directory, see movesDirectories) to where nothing is. */
  move(from: string[], to: string[]): Promise<void>;
  /** Bytes the storage holds in all and has free (statfs). */
  usage(): Promise<{ total: number; free: number }>;
  /**
   * A file's contents as a Blob: without reading them where the storage can (OPFS); a host directory reads a small
   * file now, a large one when the Blob is read, by its path (node/hostdir.ts blob()). That holds only while the box
   * cannot set a host file's times: before an entry that sets them (utimensat) is added here, see blob()'s premise.
   */
  blob(path: string[]): Promise<Blob>;
  /** The storage is unmounted: let go of it. */
  close(): void;
}

const refuse = (): never => {
  throw new KError(E.ROFS);
};
const refused = (): Promise<never> => Promise.reject(new KError(E.ROFS));

/**
 * A driver of storage the embedder made read-only, refusing every change itself: the kernel's flags are the
 * box's to set (a remount), the driver's are not (K4). For drivers whose handles are plain objects.
 */
export function keepReadOnly(d: ExtDriver): ExtDriver {
  if (!d.readOnly) return d;
  const open = async (path: string[]): Promise<ExtHandle> => ({ ...(await d.open(path)), write: refuse, truncate: refuse });
  return { ...d, open, create: refused, mkdir: refused, remove: refused, move: refused, replace: refused };
}

/**
 * Subdirectories of a shared storage that stay in the box's memory instead
 * (node_modules and the like): "a/b" from the storage's root, or a name after
 * "**" and a slash for any directory of that name; either after "!" leaves out
 * what it names, whatever the order. What the storage has there is hidden.
 */
export interface LocalDirs {
  paths: string[];
  /** Where their files are. */
  fs: MemFs;
  /**
   * What a snapshot saved of them (imagefs.ts, savedLocalDirs): their paths
   * from the storage's root ("a/b"), and, taking one, the directory. Each
   * is put back where the box finds it first: listed by the storage, or
   * else in its parent directory when that is read.
   */
  saved?: { paths(): string[]; take(path: string): MemDir | null };
  /**
   * `fs` is a volume's that keeps them (volume.ts; `saved` then goes unused): its tree is the storage's, holding
   * each directory kept in memory at its path from the storage's root and the directories on the way to them,
   * nothing else. The box finds them there again when it next mounts the storage, as a snapshot's are (put back
   * where the box finds their parents). What the box does to a directory of the storage there, its volume does
   * too (removes it, moves it); what the box does not see go (the storage's directories removed or moved
   * outside) stays. What the rules no longer keep goes when it is mounted (prune()).
   */
  kept?: boolean;
}

/** An entry of LocalDirs.paths: names from the storage's root, or one name at any depth (`anywhere`); `not`: after "!". */
interface LocalRule {
  anywhere: boolean;
  path: string[];
  not: boolean;
}

/** LocalDirs.paths, checked: EINVAL for an entry that is none, and for exclusions alone (they keep nothing). */
function localRules(paths: unknown[]): LocalRule[] {
  const rules = paths.map((p) => {
    const not = typeof p === 'string' && p.startsWith('!');
    const names = typeof p === 'string' ? p.slice(not ? 1 : 0).split('/').filter((n) => n !== '' && n !== '.') : [];
    const anywhere = names[0] === '**';
    if (anywhere) names.shift();
    if (names.length === 0 || names.includes('..') || names.includes('**') || (anywhere && names.length !== 1)) {
      throw new KError(E.INVAL, `not a subdirectory to keep local: ${String(p)} ("a/b" or "**/name", after "!" to leave it out)`);
    }
    return { anywhere, path: names, not };
  });
  if (rules.length > 0 && rules.every((r) => r.not)) throw new KError(E.INVAL, `local: ${paths.join(', ')} only leave out, and keep nothing`);
  return rules;
}

/**
 * What the box knows of an entry of a shared storage that the storage cannot
 * hold (the overlay, in the box's memory only, never written): that a file
 * may be executed, that a symbolic link is there (fs/localdir.ts; seeded from
 * a git index by the API, H5Box.readGitIndex).
 */
export interface OverlayEntry {
  /** Names from the storage's root. */
  path: string[];
  exec?: boolean;
  link?: string;
}

/** f_type of statfs(): storage that something outside the kernel serves, as FUSE's. */
const FUSE_SUPER_MAGIC = 0x65735546;
/** At the storage's root, where files removed while open wait for their last close. Hidden from the box. */
export const TRASH = '.h5box-trash';
/** Modes the storage reports for everything: it keeps none (vfat with umask 022 does the same; drivers may say otherwise for files). */
const DIR_MODE = 0o755;
const FILE_MODE = 0o755;
/** Who makes the directories of a volume that keeps directories in memory (LocalDirs.kept): root, as the storage's own are. */
const ROOT = rootCred();
const EMPTY = new Uint8Array(0);
/** How soon after the storage says something changed the box looks (for inotify), and again while it is busy. */
const LOOK_MS = 50;
/** Where the time for those checks comes from (ms): a test keeps a clock of its own, so that how busy the machine is changes nothing. */
export const checkClock = { now: (): number => performance.now() };

/** A name as a storage that folds case compares it. */
function fold(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

/**
 * Tests only: every check fresh() makes in a call throws a Restart first,
 * once per node and call, so that a test can show that no call has changed
 * anything when it restarts (`count`: how many were thrown).
 */
export const injectRestarts = { on: false, count: 0 };
/** What each call was made to restart for (injectRestarts). */
const injected = new WeakMap<object, Set<Inode>>();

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

/** Runs a change to a tree and returns the storage work it started, if any (takeStorageWork). */
export function storageWorkOf(change: () => void): Promise<void> | null {
  takeStorageWork();
  change();
  return takeStorageWork();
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
  /** Others change the storage too: its tree is read as it is used and checked again (fresh()). */
  readonly shared: boolean;
  foldsCase: boolean;
  /** Whether the storage folds case is not known yet (ExtDriver.foldsCase null). */
  private caseUnknown: boolean;
  readonly fileMode: number;
  /** Reports what goes wrong where no syscall waits (closing, parking). */
  log: (message: string) => void = () => {};
  /** Resolves once the storage is let go of, after the last mount went (release). */
  readonly closed: Promise<void>;
  private resolveClosed!: () => void;
  /** What is queued for the storage (run()); the mounts of one directory share it (join()). */
  private queue: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  private space = { total: 0, free: 0, at: -Infinity };
  /** The storage being asked for its room now: what statfs() and room() wait on (one question at a time). */
  private refreshing: Promise<void> | null = null;
  /** Files that are open, or have a handle still to close. */
  private readonly active = new Set<ExtFile>();
  private released = false;
  private closing = false;
  private trashed = 0;
  private nextTrash = 0;
  private readonly local: { rules: LocalRule[]; fs: MemFs; saved?: LocalDirs['saved']; kept: boolean } | null;
  // --- shared storage ---
  /** Changes to the storage queued and not made yet. */
  private changing = 0;
  /** Counts the box's changes to the tree, in memory and queued: a look at the storage that saw some of them only is not taken. */
  epoch = 0;
  /** The storage tells what changes outside (watch): what the box knows stands until it does. */
  watching = false;
  /** How long what the box knows stands otherwise (ms). */
  recheckMs = RECHECK_MS;
  private looking: ReturnType<typeof setTimeout> | null = null;
  /** Overlay entries (seed()) for directories not read yet, by the directory's path ("a/b"). */
  private readonly pending = new Map<string, Map<string, OverlayEntry>>();
  /** A file changed outside the box (its path from the storage's root): the service tells the embedder of some. */
  onOutsideChange: ((path: string[]) => void) | null = null;
  // --- mounts of the same directory ---
  /** Where the storage is: the driver's, or the handle the kernel was given (service.ts). */
  place: ExtPlace | null;
  /** The key the page serves the directory under (ServedDirs), where it serves it. */
  key: number | null = null;
  /** The mounts that reach the same directory, this one among them (join()); null: none. */
  group: DirGroup<ExtFs> | null = null;

  private constructor(driver: ExtDriver, local: LocalDirs | null) {
    super();
    this.driver = driver;
    this.fstype = driver.fstype;
    this.readOnly = this.writeProtected = driver.readOnly;
    this.shared = driver.shared ?? false;
    this.foldsCase = driver.foldsCase ?? false;
    this.caseUnknown = driver.foldsCase === null;
    this.fileMode = driver.fileMode ?? FILE_MODE;
    this.place = driver.place ?? null;
    this.fixedAttrs = true;
    this.execAll = true;
    this.local = local && { fs: local.fs, saved: local.kept ? undefined : local.saved, kept: local.kept ?? false, rules: localRules(local.paths) };
    this.root = new ExtDir(this, null, '');
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  /** Reads the storage's tree: all of it, or the top for a shared storage. */
  static async mount(driver: ExtDriver, local: LocalDirs | null = null): Promise<ExtFs> {
    let fs: ExtFs | null = null;
    try {
      fs = new ExtFs(driver, local);
      if (fs.shared) {
        await fs.load(fs.root);
        const self = fs;
        fs.watching = (await driver.watch?.((changes) => self.heard(changes)).catch(() => false)) ?? false;
      } else await fs.loadTree(fs.root, []);
      await fs.refreshSpace();
    } catch (err) {
      driver.close();
      throw storageError(err);
    }
    return fs;
  }

  private async loadTree(dir: ExtDir, path: string[]): Promise<void> {
    const entries = await this.driver.list(path);
    this.fill(dir, entries);
    const subdirs: Promise<void>[] = [];
    for (const [name, node] of dir.entries) if (node instanceof ExtDir) subdirs.push(this.loadTree(node, [...path, name]));
    await Promise.all(subdirs);
  }

  /** Puts what the storage listed into a directory read for the first time. */
  private fill(dir: ExtDir, entries: ExtEntry[]): void {
    dir.checked = checkClock.now();
    for (const e of entries) {
      if (!dir.parent && e.name === TRASH) {
        // Left behind by a box that went away with files open: nothing holds them any more.
        if (!this.readOnly) void this.run(() => this.driver.remove([TRASH], true)).catch(() => {});
        continue;
      }
      if (dir.entry(e.name)) continue;
      dir.put(e.name, this.node(dir, e), true);
      this.learnCase(dir, e.name);
    }
    this.findLocal(dir);
    const key = dir.path().join('/');
    const pending = this.pending.get(key);
    this.pending.delete(key);
    for (const [name, e] of pending ?? []) this.apply(dir, name, e);
  }

  // --- the overlay: modes and links in the box's memory only -------------------------------

  /**
   * Sets what the overlay says of entries (seeded: from a git index).
   * `replace`: what was seeded before and is not in `entries` goes; what the
   * box itself made (chmod, symlink) stays.
   */
  seed(entries: OverlayEntry[], replace: boolean): void {
    if (!this.shared) throw new KError(E.INVAL, "only a directory of the user's disk has an overlay");
    const wanted = new Map(entries.map((e) => [e.path.join('/'), e]));
    if (replace) {
      this.pending.clear();
      const walk = (d: ExtDir, rel: string[]): void => {
        for (const [name, n] of [...d.entries]) {
          const e = wanted.get([...rel, name].join('/'));
          if (n instanceof ExtLink && n.seeded && e?.link !== n.target) d.drop(name);
          else if (n instanceof ExtFile && n.execSeeded && !e?.exec) n.setExec(false, true);
          else if (n instanceof ExtDir && n.checked !== -Infinity) walk(n, [...rel, name]);
        }
      };
      walk(this.root, []);
    }
    for (const e of entries) {
      if (e.path.length === 0) continue;
      const name = e.path[e.path.length - 1];
      let dir: ExtDir | null = this.root;
      for (const n of e.path.slice(0, -1)) {
        const next: Entry | null = dir.checked === -Infinity ? null : dir.entry(n);
        dir = next instanceof ExtDir ? next : null;
        if (!dir) break;
      }
      if (dir && dir.checked !== -Infinity) this.apply(dir, name, e);
      else {
        // Its directory is read later (or comes later): then.
        const key = e.path.slice(0, -1).join('/');
        let m = this.pending.get(key);
        if (!m) this.pending.set(key, (m = new Map()));
        m.set(name, e);
      }
    }
  }

  /** Puts a seeded overlay entry on what `dir` has (what the storage has wins over a link). */
  private apply(dir: ExtDir, name: string, e: OverlayEntry): void {
    const cur = dir.entry(name);
    if (e.link !== undefined) {
      if (cur instanceof ExtLink) {
        if (cur.target === e.link) return void (cur.seeded = true);
        dir.drop(name);
      } else if (cur) return;
      const link = new ExtLink(this, dir, name, e.link);
      link.seeded = true;
      dir.put(name, link, true);
    } else if (e.exec && cur instanceof ExtFile) cur.setExec(true, true);
  }

  /** chmod on a file: its execute bits are kept in the overlay (the rest of the mode stays). */
  fixedChmod(inode: Inode, mode: number): void {
    if (!this.shared || !(inode instanceof ExtFile)) return;
    inode.setExec((mode & 0o111) !== 0, false);
    inode.ctime = this.clock.now();
    fsnotify(inode, IN_ATTRIB);
  }

  /**
   * `name` is in `dir` on the storage now: if whether the storage folds case
   * is not known yet, it is asked by this name (in turn, after what is queued).
   */
  learnCase(dir: ExtDir, name: string): void {
    if (!this.caseUnknown || name.toUpperCase() === name.toLowerCase()) return;
    this.caseUnknown = false;
    const path = [...dir.path(), name];
    void this.run(() => this.driver.caseOf!(path)).then(
      (folds) => {
        if (folds === null) this.caseUnknown = true;
        else if (folds) this.foldCase();
      },
      () => (this.caseUnknown = true),
    );
  }

  /** The storage turned out to fold case: from now on so do the lookups. */
  private foldCase(): void {
    this.foldsCase = true;
    const walk = (d: ExtDir): void => {
      d.folded = new Map([...d.entries.keys()].map((k) => [fold(k), k]));
      for (const n of d.entries.values()) if (n instanceof ExtDir) walk(n);
    };
    walk(this.root);
  }

  /** The node for what the storage listed in `dir`. */
  private node(dir: ExtDir, e: ExtEntry): Entry {
    if (e.link !== undefined && !e.dir) {
      const link = new ExtLink(this, dir, e.name, e.link, true);
      link.atime = link.mtime = link.ctime = e.mtime;
      return link;
    }
    if (e.dir && this.isLocal(dir, e.name)) {
      (dir.hidden ??= new Set()).add(e.name);
      return this.localDir([...dir.path(), e.name]);
    }
    if (e.dir) return new ExtDir(this, dir, e.name);
    const file = new ExtFile(this, dir, e.name, e.size, e.mtime);
    file.disk = { size: e.size, mtime: e.mtime };
    return file;
  }

  /** Whether `name` in `dir` is a directory that stays in the box's memory (LocalDirs). */
  isLocal(dir: ExtDir, name: string): boolean {
    return this.keeps([...dir.path(), name]);
  }

  /** Whether the directory at `path` (names from the storage's root) stays in the box's memory: an entry names it, none after "!" does. */
  private keeps(path: string[]): boolean {
    if (!this.local || path.length === 0) return false;
    const same = (a: string, b: string): boolean => (this.foldsCase ? fold(a) === fold(b) : a === b);
    let kept = false;
    for (const r of this.local.rules) {
      if (r.anywhere ? !same(r.path[0], path[path.length - 1]) : r.path.length !== path.length || !r.path.every((n, i) => same(n, path[i]))) continue;
      if (r.not) return false;
      kept = true;
    }
    return kept;
  }

  /** Directories kept in memory that the box finds again in `dir` (a snapshot's, a volume's) and the storage does not have: put in. */
  findLocal(dir: ExtDir): void {
    const here = dir.path();
    const names = this.local?.kept
      ? [...(this.keptAt(here)?.entries.keys() ?? [])]
      : (this.local?.saved?.paths() ?? []).flatMap((p) => {
          const names = p.split('/');
          const name = names.pop()!;
          return names.join('/') === here.join('/') ? [name] : [];
        });
    for (const name of names) if (!dir.entry(name) && this.isLocal(dir, name)) dir.put(name, this.localDir([...here, name]), true);
  }

  /** A directory kept in memory at `path`: the volume's (LocalDirs.kept), or what a snapshot saved there; `made`, or with neither, a new one. */
  localDir(path: string[], made = false): MemDir {
    const local = this.local!;
    local.fs.clock = this.clock;
    if (!local.kept) return (!made && local.saved?.take(path.join('/'))) || new MemDir(local.fs, DIR_MODE);
    const name = path[path.length - 1];
    const parent = this.keptAt(path.slice(0, -1), true)!;
    const found = made ? null : this.keptEntry(parent, name)?.[1];
    const dir = found instanceof MemDir ? found : (parent.mkdir(name, DIR_MODE, ROOT) as MemDir);
    // Named, for inotify, by the directory the box shows it in (put()), not by the volume's.
    dir.dentry = null;
    return dir;
  }

  // --- directories kept in a volume (LocalDirs.kept) ---------------------------------------

  /** `name` in `dir` (a directory of the volume), as this storage compares names: its own spelling and the node. */
  private keptEntry(dir: MemDir, name: string): [string, Inode] | null {
    const node = dir.entries.get(name);
    if (node) return [name, node];
    if (this.foldsCase) for (const [n, other] of dir.entries) if (fold(n) === fold(name)) return [n, other];
    return null;
  }

  /** The volume's directory at `path` (names from the storage's root), made with those on the way if `make`; null where it has none. */
  private keptAt(path: string[], make = false): MemDir | null {
    let dir = this.local!.fs.root;
    for (const name of path) {
      const next = this.keptEntry(dir, name)?.[1] ?? (make ? dir.mkdir(name, DIR_MODE, ROOT) : null);
      if (!(next instanceof MemDir)) return null;
      dir = next;
    }
    return dir;
  }

  /** Takes `name` out of `dir` (a directory of the volume) with all it holds. */
  private static unkeep(dir: MemDir, name: string): void {
    const node = dir.entries.get(name);
    if (!(node instanceof MemDir)) return dir.unlink(name);
    for (const child of [...node.entries.keys()]) ExtFs.unkeep(node, child);
    dir.rmdir(name);
  }

  /** The volume's directories on the way to `path` that lead to none kept go, deepest first. */
  private unwind(path: string[]): void {
    for (let n = path.length; n > 0 && !this.keeps(path.slice(0, n)); n--) {
      const parent = this.keptAt(path.slice(0, n - 1));
      const found = parent && this.keptEntry(parent, path[n - 1]);
      if (!found || !(found[1] instanceof MemDir) || found[1].entries.size > 0) return;
      parent!.rmdir(found[0]);
    }
  }

  /** The paths of the directories kept below `dir`, the volume's at `path`, that hold anything (reported as they go). */
  private keptBelow(dir: MemDir, path: string[]): string[] {
    return [...dir.entries].flatMap(([name, node]) => {
      if (!(node instanceof MemDir)) return [];
      const p = [...path, name];
      return this.keeps(p) ? (node.entries.size > 0 ? [p.join('/')] : []) : this.keptBelow(node, p);
    });
  }

  /** The box removed what is at `path` (a directory kept in memory, or one of the storage): its volume's goes too. */
  dropKept(path: string[]): void {
    if (!this.local?.kept) return;
    const parent = this.keptAt(path.slice(0, -1));
    const found = parent && this.keptEntry(parent, path[path.length - 1]);
    if (found) {
      // What it kept for directories below that the storage does not have (nor the box, then) goes with it.
      const lost = found[1] instanceof MemDir && !this.keeps(path) ? this.keptBelow(found[1], path) : [];
      if (lost.length) this.log(`removed with /${path.join('/')}: what its volume kept for ${lost.join(', ')}`);
      ExtFs.unkeep(parent!, found[0]);
    }
    this.unwind(path.slice(0, -1));
  }

  /** The box moved the directory at `from` to `to` (over an empty one, or none): so does its volume what it keeps there. */
  moveKept(from: string[], to: string[]): void {
    if (!this.local?.kept) return;
    const src = this.keptAt(from.slice(0, -1));
    const found = src && this.keptEntry(src, from[from.length - 1]);
    const above = this.keptAt(to.slice(0, -1));
    const there = above && this.keptEntry(above, to[to.length - 1]);
    // What it kept under the directory moved over goes (not the one moved, where only the case of its name changes).
    if (there && there[1] !== found?.[1]) this.dropKept(to);
    if (!found) return;
    src!.rename(found[0], this.keptAt(to.slice(0, -1), true)!, to[to.length - 1], 0);
    this.unwind(from.slice(0, -1));
  }

  /**
   * What the volume keeps that the rules no longer do goes, with files on the way to those kept (none puts them
   * there), and the directories on the way that lead to none kept: left by a mount with other rules. Returns the
   * paths of the outermost directories that held files and went.
   */
  prune(): string[] {
    const gone: string[] = [];
    const walk = (dir: MemDir, path: string[], told: boolean): void => {
      const files = [...dir.entries.values()].some((n) => !(n instanceof MemDir));
      if (files && !told && path.length > 0) gone.push(path.join('/'));
      for (const [name, node] of [...dir.entries]) {
        const p = [...path, name];
        if (node instanceof MemDir && this.keeps(p)) continue;
        if (node instanceof MemDir) walk(node, p, told || files);
        if (!(node instanceof MemDir) || node.entries.size === 0) ExtFs.unkeep(dir, name);
      }
    };
    if (this.local?.kept) walk(this.local.fs.root, [], false);
    return gone;
  }

  /** The directories kept in memory that the box has here now, by their names from the storage's root (snapshot.ts). */
  localDirs(): { path: string[]; dir: MemDir }[] {
    const out: { path: string[]; dir: MemDir }[] = [];
    if (!this.local) return out;
    const walk = (d: ExtDir, path: string[]): void => {
      for (const [name, node] of d.entries) {
        if (node instanceof MemDir) out.push({ path: [...path, name], dir: node });
        else if (node instanceof ExtDir) walk(node, [...path, name]);
      }
    };
    walk(this.root, []);
    return out;
  }

  /** Where the files of the directories kept in memory are (LocalDirs.fs), for a snapshot's export: none where a volume keeps them, which no snapshot has. */
  get localFs(): MemFs | null {
    return this.local?.kept ? null : (this.local?.fs ?? null);
  }

  /** Runs `op` once everything queued before it is done. */
  run<T>(op: () => T | Promise<T>): Promise<T> {
    const queue = this.queue;
    const p = queue.tail.then(op);
    queue.tail = p.catch(() => {});
    return p;
  }

  /**
   * Queues the storage's side of a change; the syscall that made it waits for it (takeStorageWork). Once it is
   * made (or failed, perhaps in part), the other mounts of the directory hear of what it `touched` (tell()).
   */
  change(op: () => Promise<void>, touched: string[][] = []): Promise<void> {
    this.changing++;
    this.epoch++;
    const p = this.run(op)
      .catch((err) => {
        throw storageError(err);
      })
      .finally(() => {
        this.changing--;
        return this.tell(touched);
      });
    p.catch(() => {});
    if (storageWork) {
      const prev = storageWork;
      storageWork = Promise.allSettled([prev, p]).then((res) => {
        for (const r of res) if (r.status === 'rejected') throw r.reason;
      });
      storageWork.catch(() => {});
    } else {
      storageWork = p;
    }
    return p;
  }

  /** Resolves once the changes queued so far are made (fsync). */
  drain(): Promise<void> {
    return this.run(() => {});
  }

  /**
   * Puts `data` in `file` in place of all it had, whole or not at all (ExtDriver.replace; EOPNOTSUPP where the storage
   * cannot). From this call on the file's reads and writes wait (parking), so nothing comes between what the caller
   * looked at as it called and the change; its handle is closed around it (what it holds written back first) and opened
   * again after. The file stays the box's same inode; the other mounts of the directory hear of it. Resolves once the
   * storage has it, with the file's number of changes as this change left it (before the reads and writes that waited).
   */
  replace(file: ExtFile, data: Uint8Array): Promise<number> {
    const replace = this.driver.replace;
    if (!replace || this.readOnly) return Promise.reject(new KError(this.readOnly ? E.ROFS : E.OPNOTSUPP, `${file.name}: this storage (${this.driver.fstype}) cannot replace a file whole`));
    if (file.parking) return Promise.reject(new KError(E.AGAIN, `${file.name} is being moved or replaced`));
    const path = file.path();
    let done!: () => void;
    file.parking = new Promise<void>((resolve) => (done = resolve));
    let changes = 0;
    return this.change(async () => {
      const h = file.handle;
      file.handle = null;
      try {
        if (h) await h.close();
        await replace.call(this.driver, path, data);
        file.resize(data.byteLength);
        file.boxWrote = true;
        file.mtime = file.ctime = this.clock.now();
        fsnotify(file, IN_MODIFY);
        changes = file.modCount;
      } finally {
        if (h) {
          try {
            file.handle = await this.driver.open(path);
          } catch (err) {
            this.log(`reopening /${path.join('/')}: ${storageError(err).message}`);
          }
        }
        file.parking = null;
        done();
      }
    }, [path]).then(() => changes);
  }

  // --- storage that others change (shared) ------------------------------------------------

  /**
   * Before a lookup in `node` (a directory) or a look at its attributes (a
   * file): makes sure what the box has of it is not out of date, asking the
   * storage if it may be (and throwing a Restart meanwhile).
   */
  fresh(node: ExtDir | ExtFile): void {
    if (!this.shared) return;
    if (injectRestarts.on && runningCall) {
      let seen = injected.get(runningCall);
      if (!seen) injected.set(runningCall, (seen = new Set()));
      if (!seen.has(node)) {
        seen.add(node);
        injectRestarts.count++;
        throw new Restart(Promise.resolve());
      }
    }
    const dir = node instanceof ExtDir ? node : node.parent;
    if (!dir) return;
    if (dir.checked === -Infinity) throw new Restart(this.load(dir));
    // What the box is writing is the box's until it is written back.
    const file = node instanceof ExtFile && !node.handle?.busy?.() ? node : null;
    const dirOld = dir.stale || dir.doubted || dir.checking !== null || checkClock.now() - dir.checked >= (this.watching ? Infinity : this.recheckMs);
    if (!dirOld && !file?.stale && !file?.checking) return;
    // While the box changes the storage, its own idea of it stands: it is checked once the changes are made.
    if (this.changing > 0) return;
    throw new Restart(dirOld ? this.recheck(dir) : this.recheckFile(file!));
  }

  /** Reads a directory for the first time. */
  load(dir: ExtDir): Promise<void> {
    if (!dir.loading) {
      // Where it is now is where the storage has it once what is queued before this is done.
      const path = dir.path();
      dir.loading = this.run(() => this.driver.list(path)).then(
        (entries) => {
          this.fill(dir, entries);
          this.heardLater(dir);
        },
        (err) => {
          dir.loading = null;
          dir.later = null;
          throw storageError(err);
        },
      );
    }
    return dir.loading;
  }

  /** Reads all of a directory, for moving it one entry at a time. */
  async loadAll(dir: ExtDir): Promise<void> {
    await this.load(dir);
    await Promise.all([...dir.entries.values()].map((n) => (n instanceof ExtDir ? this.loadAll(n) : null)));
  }

  /** Throws a Restart if some directory below `dir` (and `dir`) is not read yet. */
  needAll(dir: ExtDir): void {
    const unread = (d: ExtDir): boolean =>
      d.checked === -Infinity || [...d.entries.values()].some((n) => n instanceof ExtDir && unread(n));
    if (this.shared && unread(dir)) throw new Restart(this.loadAll(dir));
  }

  /** Lists `dir` again and takes in what changed outside the box. */
  private recheck(dir: ExtDir): Promise<void> {
    if (!dir.checking) {
      const epoch = this.epoch;
      // What the storage (or the embedder) said is taken in by this listing, unless the box changes the storage meanwhile.
      const told = dir.stale;
      const doubted = dir.doubted;
      dir.stale = dir.doubted = false;
      dir.checking = this.driver
        .list(dir.path())
        .then(
          (entries) => {
            if (this.epoch === epoch && this.changing === 0) return this.merge(dir, entries);
            if (told) dir.stale = true;
            if (doubted) dir.doubted = true;
          },
          (err) => {
            // Gone (or a file now): the directory above lists it no more.
            const errno = storageError(err).errno;
            if ((errno === E.NOENT || errno === E.NOTDIR) && dir.parent) dir.parent.stale = true;
            else this.log(`reading /${dir.path().join('/')}: ${storageError(err).message}`);
          },
        )
        .finally(() => {
          dir.checked = checkClock.now();
          dir.checking = null;
          this.heardLater(dir);
          if (dir.stale) this.lookSoon();
        });
    }
    return dir.checking;
  }

  /** Asks the storage about one file again. */
  private recheckFile(file: ExtFile): Promise<void> {
    if (!file.checking) {
      const epoch = this.epoch;
      file.stale = false;
      file.checking = this.driver.stat!(file.path())
        .then(
          (e) => {
            if (!file.parent) return;
            // The box changed the storage meanwhile: asked again once it is done.
            if (this.epoch !== epoch || this.changing > 0) return void (file.stale = true);
            if (!e || e.dir) file.parent.stale = true;
            else this.update(file, e);
          },
          (err) => this.log(`reading ${file.name}: ${storageError(err).message}`),
        )
        .finally(() => {
          file.checking = null;
          if (file.stale) this.lookSoon();
        });
    }
    return file.checking;
  }

  /** Takes in what the storage lists in `dir` now: what came, what went, files that changed. */
  private merge(dir: ExtDir, entries: ExtEntry[]): void {
    const listed = new Set<string>();
    for (const e of entries) {
      if (!dir.parent && e.name === TRASH) continue;
      listed.add(e.name);
      const cur = dir.entries.get(e.name);
      if (cur instanceof ExtFile && !e.dir && e.link === undefined) this.update(cur, e);
      // A directory kept in memory is the box's, whatever the storage has there (a link of the overlay is not).
      else if (cur instanceof MemDir || (cur instanceof ExtDir && e.dir)) continue;
      else {
        if (cur) dir.drop(e.name);
        dir.put(e.name, this.node(dir, e), false);
        this.learnCase(dir, e.name);
      }
    }
    // What the storage no longer has (directories kept in memory stay as long as the box wants them).
    for (const [name, node] of [...dir.entries]) if (!listed.has(name) && !(node instanceof MemDir || (node instanceof ExtLink && !node.stored))) dir.drop(name);
    for (const name of dir.hidden ?? []) if (!entries.some((e) => e.dir && e.name === name)) dir.hidden!.delete(name);
  }

  /** What the storage says of a file now (a listing, a stat): if it changed outside, the box sees it so. */
  private update(file: ExtFile, e: ExtEntry): void {
    if (file.handle?.busy?.()) return;
    this.saw(file, e.size, e.mtime, false);
  }

  /**
   * What the storage has of `file` now, however the box came to see it: a listing, a stat, or its handle as it
   * opens or closes (`byHandle`: the handle read it as it is, nothing to read afresh). A change the box did not
   * make is news whichever of them sees it first: the file shows it, inotify tells the box's programs, and the
   * embedder hears of it (onOutsideChange: the API reads a git index again). Not news: the first sight of a file
   * the box made, and what the box wrote since it last saw the file (ExtFile.boxWrote).
   */
  saw(file: ExtFile, size: number, mtime: number, byHandle: boolean): void {
    const d = file.disk;
    const news = d !== null && !file.boxWrote;
    file.boxWrote = false;
    if (d && d.size === size && d.mtime === mtime) return;
    file.disk = { size, mtime };
    file.atime = file.mtime = file.ctime = mtime;
    if (!news) return;
    file.resize(size);
    if (!byHandle) file.handle?.changed?.();
    fsnotify(file, IN_MODIFY);
    if (file.parent) this.onOutsideChange?.(file.path());
  }

  /** The storage told what changed outside (ExtDriver.watch). */
  private heard(changes: ExtChange[] | 'unknown' | 'stopped'): void {
    if (changes === 'stopped') this.watching = false;
    if (typeof changes === 'string') {
      // News was lost, the box's own with it: a directory it made no longer waits to hear that it appeared.
      const all = (d: ExtDir): void => {
        d.stale = true;
        d.made = false;
        for (const n of d.entries.values()) if (n instanceof ExtDir) all(n);
      };
      all(this.root);
    } else {
      for (const c of changes) {
        // The nearest directory the box has read, and what it has at the path.
        let dir = this.root;
        let i = 0;
        for (; i < c.path.length - 1; i++) {
          const next = dir.entry(c.path[i]);
          if (!(next instanceof ExtDir)) break;
          dir = next;
        }
        if (i < c.path.length - 1) continue;
        // Being read: the list may be from before the change or after it, so the news waits for it (heardLater()).
        if (dir.checking || (dir.loading && dir.checked === -Infinity)) {
          (dir.later ??= []).push(c);
          continue;
        }
        if (dir.checked === -Infinity) continue;
        const node = dir.entry(c.path[c.path.length - 1]);
        if (node instanceof MemDir) continue;
        // Something real where the overlay has a link: the storage wins (merge()).
        if (node instanceof ExtLink && c.type === 'appeared') {
          dir.stale = true;
          continue;
        }
        // The box's own changes come back too: those it knows of already are no news. A file that
        // appears where the box has one may be another moved over it (git's index.lock): asked again.
        // So may a directory (moved over it, made again outside): what the box read of it and below goes,
        // unless it is the box's own mkdir or move coming back.
        if (c.type === 'appeared' && node instanceof ExtDir) {
          if (node.made) node.made = false;
          else this.doubt(node, true);
        } else if (c.type === 'modified' || (c.type === 'appeared' && node instanceof ExtFile)) {
          if (node instanceof ExtFile && !node.handle?.busy?.()) node.stale = true;
        } else if ((c.type === 'appeared') !== !!node) dir.stale = true;
      }
    }
    this.lookSoon();
  }

  /** Takes in the news of `dir` that came while it was read, against what the box has of it now. */
  private heardLater(dir: ExtDir): void {
    const later = dir.later;
    dir.later = null;
    if (later) this.heard(later);
  }

  /** Looks at what the storage said changed, so that inotify tells the box's programs. */
  private lookSoon(): void {
    if (this.looking || this.released) return;
    this.looking = setTimeout(() => {
      this.looking = null;
      if (this.changing > 0) return this.lookSoon();
      const walk = (d: ExtDir): void => {
        if (d.checked === -Infinity) return;
        if (d.stale) void this.recheck(d);
        for (const n of d.entries.values()) {
          if (n instanceof ExtDir) walk(n);
          else if (n instanceof ExtFile && n.stale) void this.recheckFile(n);
        }
      };
      walk(this.root);
    }, LOOK_MS);
  }

  /**
   * The embedder says that what the box knows of `names` (below `top`, a directory of this storage) may be out
   * of date (H5Box.invalidate): the entry, whether its directory has it, its size, time and contents, and a
   * directory's list; with `recursive`, all that is below too. Asks the storage nothing: the directories
   * concerned are checked again at the next look (as when RECHECK_MS is over, fresh()), and those a program
   * watches (inotify, on them or a file of theirs) soon, as news from watch() is, so that it hears of the
   * changes. What the box is writing stays the box's (busy), as with that news; a path the box does not know
   * (made outside meanwhile) has the nearest directory it knows checked.
   */
  invalidate(top: Inode, names: string[], recursive: boolean): void {
    if (!this.shared || !(top instanceof ExtDir)) return;
    let dir = top;
    let node: Entry | null = top;
    let i = 0;
    for (; i < names.length && node instanceof ExtDir; i++) {
      dir = node;
      node = dir.checked === -Infinity ? null : dir.entry(names[i]);
    }
    // Kept in the box's memory (LocalDirs): the box's own, nothing to forget.
    if (node instanceof MemDir) return;
    if (i < names.length) node = null;
    let soon: boolean;
    if (node instanceof ExtDir) {
      const above = node.parent ? this.doubt(node.parent, false) : false;
      soon = this.doubt(node, recursive) || above;
    } else {
      // A file or a link of the overlay, or nothing the box knows (or a path through a file): its directory says.
      if (node instanceof ExtFile && !node.handle?.busy?.()) node.handle?.changed?.();
      soon = this.doubt(dir, false);
    }
    if (soon) this.lookSoon();
  }

  /**
   * What the box read of `d` may be out of date (invalidate(), or a directory moved there outside): its list is
   * asked again at the next look, or soon where a program watches it or a file of it (inotify), so that the
   * program hears of the changes; `below`, so is what the box read below it, and the contents of its files
   * (unless they are the box's: busy). Returns whether some is to be looked at soon (lookSoon()).
   */
  private doubt(d: ExtDir, below: boolean): boolean {
    let soon = false;
    const one = (x: ExtDir): void => {
      // Not read yet: nothing to forget, unless a listing from before is under way.
      if (x.checked === -Infinity && !x.loading) return;
      const watched = !!x.watches?.length || [...x.entries.values()].some((n) => n instanceof ExtFile && !!n.watches?.length);
      if (watched) soon = x.stale = true;
      else x.doubted = true;
      if (!below) return;
      for (const n of x.entries.values()) {
        if (n instanceof ExtDir) one(n);
        else if (n instanceof ExtFile && !n.handle?.busy?.()) n.handle?.changed?.();
      }
    };
    one(d);
    return soon;
  }

  // --- mounts of the same directory (shared/dir-overlap.ts) -------------------------------------

  /** This mount reaches the same directory as each of `found` (and lies so to it): one group with them, one device. */
  join(found: { other: ExtFs; overlap: DirOverlap }[]): void {
    const joined = joinGroups<ExtFs>(this, found, (fs) => fs.group ?? fs.alone());
    if (!joined) return;
    for (const fs of [this, ...joined.moved]) {
      fs.group = joined.group;
      fs.dev = joined.group.id;
    }
    // One order for what they do with the storage, after what each has queued: a file one of them is writing
    // back as it closes is as it was left when another opens it.
    const members = joined.group.members();
    const queue = { tail: Promise.all(members.map((fs) => fs.queue.tail)) as Promise<unknown> };
    for (const fs of members) fs.queue = queue;
  }

  /**
   * The storage has what this mount changed at `paths` (names from its root): the other mounts of the directory
   * that reach them bring what they know up to date. Each keeps its own tree, and would go on by what it read
   * before: not see a file made here, take one removed here for there, or write over what was written here.
   * Storage that others change looks again when it next uses the place, as when the embedder says it changed
   * (invalidate()); storage read whole when mounted reads the directory again now (the promise: when it has).
   */
  tell(paths: string[][]): void | Promise<void> {
    const reading: Promise<void>[] = [];
    for (const names of this.group ? paths : []) {
      for (const { member, names: there } of this.group!.others(this, names)) {
        if (member.shared) member.invalidate(member.root, there, true);
        else reading.push(member.readAgain(there));
      }
    }
    if (reading.length > 0) return Promise.all(reading).then(() => {});
  }

  /**
   * Storage read whole when mounted: lists again the directory that holds `names` (the nearest this tree has)
   * and takes in what another mount of it changed there, with the trees of directories that came. In turn.
   */
  private readAgain(names: string[]): Promise<void> {
    return this.run(async () => {
      if (this.released) return;
      let dir = this.root;
      for (const name of names.slice(0, -1)) {
        const next = dir.entry(name);
        if (!(next instanceof ExtDir)) break;
        dir = next;
      }
      const path = dir.path();
      try {
        const entries = await this.driver.list(path);
        // What this mount is changing meanwhile is its turn after this one, and not in the list: once more, after it.
        if (this.changing > 0) return void this.readAgain(names);
        this.merge(dir, entries);
        for (const [name, node] of dir.entries) if (node instanceof ExtDir && node.checked === -Infinity) await this.loadTree(node, [...path, name]);
      } catch (err) {
        this.log(`reading /${path.join('/')} again: ${storageError(err).message}`);
      }
    });
  }

  /**
   * A change the tree took and the storage then refused (ExtDir.rename): each of `dirs` still in the tree has what
   * the storage has again, read now (storage that others change: when it is next used). Run in the change's turn.
   */
  async readAfterFailure(dirs: ExtDir[]): Promise<void> {
    for (const dir of new Set(dirs)) {
      if (dir !== this.root && !dir.parent) continue;
      if (this.shared) {
        this.doubt(dir, false);
        continue;
      }
      const path = dir.path();
      try {
        this.merge(dir, await this.driver.list(path));
        for (const [name, node] of dir.entries) if (node instanceof ExtDir && node.checked === -Infinity) await this.loadTree(node, [...path, name]);
      } catch (err) {
        this.log(`reading /${path.join('/')} again: ${storageError(err).message}`);
      }
    }
  }

  /** This mount, alone until now, as the first of a group: its device and its files' numbers stay. */
  private alone(): DirGroup<ExtFs> {
    const numbers: [string[], number][] = [];
    const walk = (d: ExtDir, at: string[]): void => {
      numbers.push([at, d.ino]);
      for (const [name, node] of d.entries) {
        if (node instanceof ExtDir) walk(node, [...at, name]);
        else if (!(node instanceof MemDir)) numbers.push([[...at, name], node.ino]);
      }
    };
    walk(this.root, []);
    return (this.group = new DirGroup<ExtFs>(this.dev, this, numbers, this.nextIno));
  }

  /** In a group, a number none of its files has (inoOf() gives a node the one for where it is). */
  allocIno(): number {
    return this.group?.fresh() ?? super.allocIno();
  }

  /** Where `node` is, names from the root; null once it is out of the tree. */
  where(node: ExtDir | ExtFile | ExtLink): string[] | null {
    const names: string[] = [];
    for (let n = node; n !== this.root; n = n.parent!) {
      if (!n.parent) return null;
      names.push(n.name);
    }
    return names.reverse();
  }

  /** st_ino of `node`, whose own number is `own`: in a group, the group's for where it is. */
  inoOf(node: ExtDir | ExtFile | ExtLink, own: number): number {
    const at = this.group && this.where(node);
    return (at && this.group!.ino(this, at)) ?? own;
  }

  // --- the rest ----------------------------------------------------------------------------

  statfs(): StatFs {
    if (checkClock.now() - this.space.at > 2000) void this.refreshSpace();
    const blocks = Math.floor(this.space.total / 4096);
    const free = Math.floor(this.space.free / 4096);
    return { type: FUSE_SUPER_MAGIC, bsize: 4096, blocks, bfree: free, bavail: free, files: 0, ffree: 0, namelen: 255 };
  }

  /** The bytes the storage holds in all and has free, as it says now (0 in all: it does not say). */
  async room(): Promise<{ total: number; free: number }> {
    await this.refreshSpace();
    return { total: this.space.total, free: this.space.free };
  }

  private refreshSpace(): Promise<void> {
    // statfs() keeps what it had where the storage cannot say.
    return (this.refreshing ??= Promise.resolve()
      .then(() => this.driver.usage())
      .then((u) => void (this.space = { total: u.total, free: Math.max(0, Math.min(u.free, u.total)), at: checkClock.now() }))
      .catch(() => {})
      .finally(() => void (this.refreshing = null)));
  }

  /** The last mount of this filesystem is gone: let go of the storage once nothing is open, and of the directories kept in memory. */
  release(): void {
    this.released = true;
    this.local?.fs.release(this.local.kept ? undefined : this.localDirs().map((d) => d.dir));
    this.group?.leave(this);
    this.group = null;
    this.queue = { tail: this.queue.tail };
    if (this.looking) clearTimeout(this.looking);
    this.looking = null;
    this.finish();
  }

  private finish(): void {
    if (!this.released || this.active.size > 0 || this.closing) return;
    this.closing = true;
    void this.run(async () => {
      // What waited in TRASH for the mount to go (emptyTrash): the embedder's unmount takes it.
      if (this.trashed > 0 && this.grants) await this.driver.remove([TRASH], true).catch(() => {});
      return this.driver.close();
    })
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
      try {
        await h.close();
      } catch (err) {
        this.log(`writing ${m.file.name} back: ${storageError(err).message}`);
      }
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

  /** Before removing `file`: whether it can go (EBUSY: open, and more than the box keeps of such a file). */
  mayRemove(file: ExtFile): void {
    const keep = this.driver.keepRemoved;
    if (keep !== undefined && file.opens > 0 && file.size > keep) {
      throw new KError(E.BUSY, `an open file is kept in memory when removed, up to ${keep >> 20} MiB`);
    }
  }

  /** The storage's side of removing `file` (at `path`): if it is open, it waits in memory or in TRASH. */
  disposal(file: ExtFile, path: string[]): () => Promise<void> {
    if (file.opens === 0) return () => this.driver.remove(path, false);
    if (this.driver.keepRemoved !== undefined) {
      return async () => {
        if (file.parking) await file.parking;
        await file.handle?.detach?.();
        await this.driver.remove(path, false);
      };
    }
    const trash = [TRASH, `${(++this.nextTrash).toString(36)}-${Math.random().toString(36).slice(2, 8)}`];
    file.trash = trash;
    return async () => {
      if (this.trashed++ === 0) await this.driver.mkdir([TRASH]).catch(() => {});
      await this.moving([{ file, from: path, to: trash }], () => this.driver.move(path, trash));
    };
  }

  /**
   * `file`, removed while open, was last closed: its contents can go now; where changes need a grant, when the
   * mount goes (finish()): the last close may come after the grant it was removed under.
   */
  async emptyTrash(trash: string[]): Promise<void> {
    if (this.grants) return;
    await this.driver.remove(trash, false);
    if (--this.trashed === 0) await this.driver.remove([TRASH], false).catch(() => {});
  }

  /**
   * What the box wrote is put with the storage: a grant to change it ends (limits.ts revoke). The changes
   * queued so far are made, then what each open file's handle holds back is written (the write-back that
   * would come at its last close). Resolves with what could not be written ("path: error", from the root).
   */
  async writeBack(): Promise<string[]> {
    await this.drain();
    const failed: string[] = [];
    for (const file of [...this.active]) {
      if (file.parking) await file.parking;
      if (!file.handle?.busy?.()) continue;
      try {
        await file.flush();
      } catch (err) {
        failed.push(`${file.parent ? file.path().join('/') : file.name}: ${storageError(err).message}`);
      }
    }
    return failed;
  }

  /** The storage's side of moving `node` from `from` to `to`; `inside` is what a directory holds. */
  async move(node: ExtDir | ExtFile, from: string[], to: string[], inside: { rel: string[]; node: ExtDir | ExtFile }[]): Promise<void> {
    const d = this.driver;
    if (this.foldsCase && from.length === to.length && from.every((n, i) => fold(n) === fold(to[i]))) {
      // Only the case changes, which the storage would take for moving onto itself: by way of another name.
      const by = [...to.slice(0, -1), `.h5box-${Math.random().toString(36).slice(2, 10)}`];
      await this.move(node, from, by, inside);
      return this.move(node, by, to, inside);
    }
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

/** What a directory of external storage holds: its storage's entries, directories kept in memory, links of the overlay. */
type Entry = ExtDir | ExtFile | MemDir | ExtLink;

function checkName(dir: ExtDir, name: string): void {
  // vfat refuses it too; OPFS in Chromium does (and it separates paths on Windows).
  if (name.includes('\\')) throw new KError(E.INVAL, 'names on external storage cannot contain "\\"');
  // Not UTF-8 (shared/codec.ts): storage of text would keep another name. EINVAL, as Linux's strict-encoding filesystems.
  if (!dir.sb.driver.rawNames && !name.isWellFormed()) throw new KError(E.INVAL, 'names on this storage must be UTF-8');
  if (osBytesLength(name) > 255) throw new KError(E.NAMETOOLONG);
  if (!dir.parent && name === TRASH) throw new KError(E.INVAL, `${TRASH} is reserved`);
}

export class ExtDir extends Inode {
  declare readonly sb: ExtFs;
  parent: ExtDir | null;
  name: string;
  /** Directories kept in the box's memory (LocalDirs) are MemDirs. */
  readonly entries = new Map<string, Entry>();
  /** foldsCase: the names of the entries by their folded form. */
  folded: Map<string, string> | null;
  /** When the box last read the directory from the storage; -Infinity: never, its entries are not known yet. */
  checked = -Infinity;
  /** shared: the storage said that the directory changed (looked at soon: ExtFs.lookSoon). */
  stale = false;
  /** shared: the embedder said it may have changed (ExtFs.invalidate): looked at when it is next used. */
  doubted = false;
  loading: Promise<void> | null = null;
  checking: Promise<void> | null = null;
  /** shared: what the storage said of the entries while the directory was read (ExtFs.heardLater). */
  later: ExtChange[] | null = null;
  /** shared: the box made it here (mkdir) or moved it here: the news that it appeared is the box's own, once (ExtFs.heard). */
  made = false;
  /**
   * Directories the storage has here that the box hides (LocalDirs: one kept in memory is there, or was until the
   * box removed it): this one is not empty on the storage, and moving it one entry at a time would leave them.
   */
  hidden: Set<string> | null = null;

  constructor(sb: ExtFs, parent: ExtDir | null, name: string) {
    super(sb, S_IFDIR | DIR_MODE);
    this.parent = parent;
    this.name = name;
    this.nlink = 2;
    this.folded = sb.foldsCase ? new Map() : null;
  }

  get size(): number {
    return 4096;
  }

  override get ino(): number {
    return (this.inum = this.sb.inoOf(this, this.inum));
  }

  /** Names from the storage's root. */
  path(): string[] {
    const names: string[] = [];
    for (let d: ExtDir = this; d.parent; d = d.parent) names.push(d.name);
    return names.reverse();
  }

  /** Everything below on the storage, directories before what they hold (as moving it must go). */
  inside(): { rel: string[]; node: ExtDir | ExtFile }[] {
    const out: { rel: string[]; node: ExtDir | ExtFile }[] = [];
    const walk = (d: ExtDir, rel: string[]): void => {
      for (const [name, node] of d.entries) {
        if (node instanceof MemDir || node instanceof ExtLink) continue;
        out.push({ rel: [...rel, name], node });
        if (node instanceof ExtDir) walk(node, [...rel, name]);
      }
    };
    walk(this, []);
    return out;
  }

  /** The name the directory has the entry `name` under: itself, or as the storage spells it if it folds case. */
  actual(name: string): string | null {
    if (this.entries.has(name)) return name;
    return this.folded?.get(fold(name)) ?? null;
  }

  entry(name: string): Entry | null {
    const key = this.actual(name);
    return key === null ? null : this.entries.get(key)!;
  }

  /** Adds an entry: a change the box made (`box`), one seen on the storage, or one read from it (`quiet`). */
  put(name: string, node: Entry, quiet: boolean, box = false): void {
    if (!this.entries.has(name) && node.isDir) this.nlink++;
    this.entries.set(name, node);
    this.folded?.set(fold(name), name);
    if (box) this.sb.epoch++;
    if (quiet) {
      // Read from the storage, no news: still this directory names it, whose watches hear of its changes (inotify).
      node.dentry ??= { dir: this, name };
      return;
    }
    this.touchModified();
    fsnotifyCreate(this, name, node);
  }

  /** Takes an entry out (the caller does the rest). */
  drop(name: string, box = false, never = false): Entry {
    const node = this.entries.get(name)!;
    this.entries.delete(name);
    // In a group, its number goes with it: what comes there next is another file (`never`: it never was there).
    const at = !never && this.sb.group && this.sb.where(this);
    if (at) this.sb.group!.removed(this.sb, [...at, name]);
    if (this.folded?.get(fold(name)) === name) this.folded.delete(fold(name));
    if (node.isDir) this.nlink--;
    if (box) this.sb.epoch++;
    else {
      // Gone from the storage.
      if (!(node instanceof MemDir)) node.parent = null;
      node.nlink = 0;
      this.touchModified();
      fsnotifyDelete(this, name, node);
    }
    return node;
  }

  lookup(name: string): Inode | null {
    this.sb.fresh(this);
    return this.entry(name);
  }

  readdir(): DirEntry[] {
    this.sb.fresh(this);
    const out: DirEntry[] = [];
    for (const [name, inode] of this.entries) out.push({ name, inode });
    return out;
  }

  /** Whether `name` may be made here: EEXIST, or EINVAL and the like for a name the storage would not take. */
  private vacant(name: string): void {
    checkName(this, name);
    if (this.entry(name)) throw new KError(E.EXIST);
  }

  private add(name: string, node: Entry): string[] {
    this.vacant(name);
    this.put(name, node, false, true);
    return [...this.path(), name];
  }

  /** The storage would not make `node`: it goes from the tree again. */
  private undo(name: string, node: ExtDir | ExtFile): void {
    if (this.entries.get(name) !== node) return;
    // (Its number stays the path's: what is there, if the storage refused because something is, is another mount's file.)
    this.drop(name, true, true);
    node.nlink = 0;
    fsnotifyDelete(this, name, node);
  }

  /** A directory not read yet must be, before the box can tell what it holds. */
  private mustRead(dir: ExtDir): void {
    if (this.sb.shared && dir.checked === -Infinity) throw new Restart(this.sb.load(dir));
  }

  /** Whether it holds anything on the storage: what the box shows, or what it hides there (`hidden`). */
  get holds(): boolean {
    return this.entries.size > 0 || !!this.hidden?.size;
  }

  create(name: string, mode = 0): Inode {
    const file = new ExtFile(this.sb, this, name, 0, this.sb.clock.now());
    // Made executable (git checks out a script so): the overlay remembers.
    if (this.sb.shared && mode & 0o111) file.setExec(true, false);
    const path = this.add(name, file);
    this.sb.change(async () => {
      try {
        await this.sb.driver.create(path);
        this.sb.learnCase(this, name);
      } catch (err) {
        file.failed = storageError(err);
        this.undo(name, file);
        throw err;
      }
    }, [path]);
    return file;
  }

  mkdir(name: string): Inode {
    // A directory that stays in the box's memory: nothing on the storage.
    if (this.sb.isLocal(this, name)) {
      this.vacant(name);
      const local = this.sb.localDir([...this.path(), name], true);
      this.put(name, local, false, true);
      return local;
    }
    const dir = new ExtDir(this.sb, this, name);
    dir.checked = checkClock.now();
    dir.made = true;
    const path = this.add(name, dir);
    // Read as soon as it is made: what is kept in memory below it shows.
    this.sb.findLocal(dir);
    this.sb.change(async () => {
      try {
        await this.sb.driver.mkdir(path);
        this.sb.learnCase(this, name);
      } catch (err) {
        this.undo(name, dir);
        throw err;
      }
    }, [path]);
    return dir;
  }

  /** On a shared storage, a link of the overlay: in the box's memory only. Elsewhere none (EPERM, as vfat). */
  symlink(name: string, target: string): Inode {
    if (!this.sb.shared) throw new KError(E.PERM);
    const link = new ExtLink(this.sb, this, name, target);
    this.add(name, link);
    return link;
  }

  /** No hard links (EPERM, as vfat), after the check Linux makes first. */
  link(_name: string, inode: Inode): void {
    throw new KError(inode.sb === this.sb ? E.PERM : E.XDEV);
  }

  /** Regular files only: the storage has no devices, FIFOs or sockets (EPERM, as vfat). */
  mknod(name: string, mode: number): Inode {
    const type = mode & S_IFMT;
    if (type !== 0 && type !== S_IFREG) throw new KError(E.PERM);
    return this.create(name, mode);
  }

  unlink(name: string): void {
    const key = this.actual(name);
    const node = key === null ? null : this.entries.get(key)!;
    if (!node) throw new KError(E.NOENT);
    if (node instanceof ExtLink) {
      const path = [...this.path(), key!];
      this.drop(key!, true);
      node.parent = null;
      node.nlink = 0;
      this.touchModified();
      fsnotifyDelete(this, key!, node);
      if (node.stored) this.sb.change(() => this.sb.driver.remove(path, false), [path]);
      return;
    }
    if (!(node instanceof ExtFile)) throw new KError(E.ISDIR);
    this.sb.mayRemove(node);
    const path = [...this.path(), key!];
    this.drop(key!, true);
    node.parent = null;
    node.nlink = 0;
    node.ctime = this.sb.clock.now();
    this.touchModified();
    fsnotifyDelete(this, key!, node);
    this.sb.change(this.sb.disposal(node, path), [path]);
  }

  rmdir(name: string): void {
    const key = this.actual(name);
    const node = key === null ? null : this.entries.get(key)!;
    if (!node) throw new KError(E.NOENT);
    if (node instanceof ExtFile || node instanceof ExtLink) throw new KError(E.NOTDIR);
    if (node instanceof ExtDir) this.mustRead(node);
    if (node instanceof MemDir ? node.readdir().length > 0 : node.holds) throw new KError(E.NOTEMPTY);
    this.drop(key!, true);
    node.nlink = 0;
    this.touchModified();
    fsnotifyDelete(this, key!, node);
    const path = [...this.path(), key!];
    this.sb.dropKept(path);
    if (node instanceof MemDir) return;
    node.parent = null;
    this.sb.change(() => this.sb.driver.remove(path, false), [path]);
  }

  rename(oldName: string, newDirInode: Inode, newName: string, flags: number): void {
    if (!(newDirInode instanceof ExtDir) || newDirInode.sb !== this.sb) throw new KError(E.XDEV);
    // No RENAME_EXCHANGE or RENAME_WHITEOUT: vfat has neither (EINVAL).
    if (flags & ~RENAME_NOREPLACE) throw new KError(E.INVAL);
    const newDir = newDirInode;
    const fs = this.sb;
    const oldKey = this.actual(oldName);
    const node = oldKey === null ? null : this.entries.get(oldKey)!;
    if (!node) throw new KError(E.NOENT);
    const newKey = newDir.actual(newName);
    const existing = newKey === null ? null : newDir.entries.get(newKey)!;
    // Directories kept in memory are another filesystem's.
    if (node instanceof MemDir || existing instanceof MemDir) throw new KError(E.XDEV);
    if (node instanceof ExtDir && fs.isLocal(newDir, newName)) throw new KError(E.XDEV);
    // The same entry: nothing to do, unless the storage folds case and the case changes.
    if (existing === node && newKey === newName) return;
    checkName(newDir, newName);
    if (existing && existing !== node) {
      if (flags & RENAME_NOREPLACE) throw new KError(E.EXIST);
      if (existing instanceof ExtDir) {
        if (!(node instanceof ExtDir)) throw new KError(E.ISDIR);
        this.mustRead(existing);
        if (existing.holds) throw new KError(E.NOTEMPTY);
      } else if (node instanceof ExtDir) throw new KError(E.NOTDIR);
      else if (existing instanceof ExtFile) fs.mayRemove(existing);
    }
    if (node instanceof ExtDir) {
      for (let d: ExtDir | null = newDir; d; d = d.parent) if (d === node) throw new KError(E.INVAL);
      // Moving a directory one entry at a time takes all that it holds.
      if (!fs.driver.movesDirectories) fs.needAll(node);
    }
    const from = [...this.path(), oldKey!];
    const to = [...newDir.path(), newName];
    // What the directory holds now is what the storage will hold when this change's turn comes.
    const inside = node instanceof ExtDir ? node.inside() : [];
    // What the box hides would stay behind, and the directory with it: as overlayfs, EXDEV for what it cannot move (mv copies).
    if (node instanceof ExtDir && !fs.driver.movesDirectories && [node, ...inside.map((e) => e.node)].some((d) => d instanceof ExtDir && d.hidden?.size)) {
      throw new KError(E.XDEV);
    }
    if (node instanceof ExtDir) {
      node.made = true;
      // Moved one entry at a time, the directories below are made anew there too.
      if (!fs.driver.movesDirectories) for (const e of inside) if (e.node instanceof ExtDir) e.node.made = true;
    }
    let replace: (() => Promise<void>) | null = null;
    if (existing === node) {
      // Only the case changes.
    } else if (existing instanceof ExtLink) {
      // The overlay's is in memory only: nothing of it on the storage.
      existing.parent = null;
      existing.nlink = 0;
      const gone = [...newDir.path(), newKey!];
      if (existing.stored) replace = () => fs.driver.remove(gone, false);
    } else if (existing instanceof ExtFile) {
      existing.parent = null;
      existing.nlink = 0;
      replace = fs.disposal(existing, [...newDir.path(), newKey!]);
    } else if (existing) {
      existing.parent = null;
      existing.nlink = 0;
      const gone = [...newDir.path(), newKey!];
      replace = () => fs.driver.remove(gone, false);
    }
    // In a group, its number goes with it (rename(2) keeps it), over that of what it replaces.
    const fromAt = fs.group && fs.where(this);
    const toAt = fs.group && fs.where(newDir);
    if (fromAt && toAt) fs.group!.moved(fs, [...fromAt, oldKey!], [...toAt, newName]);
    this.drop(oldKey!, true);
    // Replacing an entry keeps its place in the directory's order.
    if (newKey !== null && newKey !== newName && newDir.entries.has(newKey)) newDir.drop(newKey, true);
    newDir.put(newName, node, true, true);
    node.parent = newDir;
    node.name = newName;
    node.ctime = fs.clock.now();
    this.touchModified();
    newDir.touchModified();
    fsnotifyMove(this, oldKey!, newDir, newName, node, existing && existing !== node ? existing : null);
    // What a volume keeps in memory below it moves with it.
    if (node instanceof ExtDir) fs.moveKept(from, to);
    // A link of the overlay moves in memory only; what it replaces goes from the storage.
    if (node instanceof ExtLink && !node.stored && !replace) return;
    fs.change(async () => {
      try {
        if (replace) await replace();
        if (node instanceof ExtLink) {
          if (node.stored) await fs.driver.move(from, to);
          return;
        }
        await fs.move(node, from, to, inside);
      } catch (err) {
        // The storage did not take it (all of it): the tree goes back to what the storage has in both directories.
        if (newDir.entries.get(newName) === node) {
          newDir.drop(newName, true);
          node.parent = null;
        }
        await fs.readAfterFailure([this, newDir]);
        throw err;
      }
      fs.learnCase(newDir, newName);
    }, [from, to]);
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
  /** Where the file waits for its last close after it was removed, on storage that keeps none in memory (ExtFs.disposal). */
  trash: string[] | null = null;
  /** Why the storage would not create the file. */
  failed: KError | null = null;
  /** shared: the size and time the storage last gave for the file (null: made by the box, not seen there yet). */
  disk: { size: number; mtime: number } | null = null;
  /** shared: the box wrote or truncated the file since it last saw what the storage has (ExtFs.saw). */
  boxWrote = false;
  /** shared: the storage said the file changed. */
  stale = false;
  checking: Promise<void> | null = null;
  /** The overlay's execute bits came from a seed (a git index), not from the box's chmod. */
  execSeeded = false;

  constructor(sb: ExtFs, parent: ExtDir, name: string, size: number, mtime: number) {
    super(sb, S_IFREG | sb.fileMode);
    this.parent = parent;
    this.name = name;
    this.len = size;
    this.atime = this.mtime = this.ctime = mtime;
  }

  get size(): number {
    return this.len;
  }

  override get ino(): number {
    return (this.inum = this.sb.inoOf(this, this.inum));
  }

  /** The storage has the file at a size the box did not make. */
  resize(size: number): void {
    this.len = size;
  }

  /** The overlay says the file may be executed, or not (`seeded`: a seed says so). */
  setExec(on: boolean, seeded: boolean): void {
    this.mode = S_IFREG | (on ? 0o755 : this.sb.fileMode);
    this.execSeeded = on && seeded;
  }

  stat(): KStat {
    this.sb.fresh(this);
    return super.stat();
  }

  /** Where the file is on the storage once the changes queued so far are made. */
  path(): string[] {
    if (this.trash) return this.trash;
    if (!this.parent) throw new KError(E.NOENT);
    return [...this.parent.path(), this.name];
  }

  /** What the storage has of the file now, from its handle (shared): news if it changed outside (ExtFs.saw). */
  private settle(h: ExtHandle): void {
    const mtime = h.mtime?.();
    if (mtime !== undefined) this.sb.saw(this, h.size(), mtime, true);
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
          this.settle(this.handle);
        });
      } catch (err) {
        this.closeOne();
        throw storageError(err);
      }
    }
    return new ExtOpenFile(this, flags);
  }

  /** Where the storage has the file, for the other mounts of the directory to hear that it changed (ExtFs.tell): nowhere once it is removed. */
  private told(): string[][] {
    return this.parent && !this.trash ? [this.path()] : [];
  }

  /** Has the handle write back what it holds (fsync, a Blob of the file, a grant's end); the other mounts of the directory hear of it. */
  async flush(): Promise<void> {
    const h = this.handle;
    if (!h || this.parking) return;
    const held = h.busy?.() ?? false;
    await h.flush();
    // (Not waited for: this may be the storage's turn already, as for a Blob.)
    if (held) void this.sb.tell(this.told());
  }

  /** A description of the file was released: the last one closes the handle. */
  closeOne(): void {
    if (--this.opens > 0) return;
    const fs = this.sb;
    const close = async (): Promise<void> => {
      if (this.opens > 0) return;
      // As close(2), no flush: what was written is the file's, durable after fsync().
      // (A handle that holds writes back writes them back now.)
      const h = this.handle;
      this.handle = null;
      try {
        await h?.close();
        if (h) this.settle(h);
        if (this.trash) {
          const trash = this.trash;
          this.trash = null;
          await fs.emptyTrash(trash);
        }
      } finally {
        fs.track(this, false);
      }
    };
    const log = (err: unknown): void => fs.log(`closing ${this.name}: ${storageError(err).message}`);
    // A handle that holds nothing back wrote in place: other mounts of the directory hear of it as the file closes.
    const wrote = this.handle?.busy?.() ?? (fs.group !== null && this.boxWrote);
    if (!fs.shared) this.boxWrote = false;
    // close(2) waits for what is written back, and gets its error (as on NFS).
    if (wrote) fs.change(close, this.told()).catch(log);
    else void fs.run(close).catch(log);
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
    let wait: void | Promise<void>;
    try {
      wait = h.write(pos, data);
    } catch (err) {
      throw storageError(err);
    }
    this.wrote(pos + data.byteLength, data.byteLength > 0);
    // A handle that holds writes back may have to hand some over first.
    return wait instanceof Promise ? wait.then(() => data.byteLength, (err) => Promise.reject(storageError(err))) : data.byteLength;
  }

  private wrote(end: number, modified: boolean): void {
    this.boxWrote = true;
    if (end > this.len) this.len = end;
    this.touchModified();
    if (modified) fsnotify(this, IN_MODIFY);
  }

  /** writeAt() for callers that cannot wait (mmap's write-back): a write while parked is made when the handle is back. */
  writeNow(pos: number, data: Uint8Array): number {
    const log = (err: unknown): void => this.sb.log(`writing ${this.name}: ${storageError(err).message}`);
    const parking = this.parking;
    if (!parking) {
      const n = this.writeAt(pos, data);
      if (n instanceof Promise) n.catch(log);
      return data.byteLength;
    }
    const copy = data.slice();
    void parking.then(() => this.writeAt(pos, copy)).catch(log);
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
          if (own !== this.handle) await own.close();
        }
      }, [path]);
    }
    this.len = size;
    this.boxWrote = true;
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
    return this.sb.run(async () => {
      await this.flush();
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
        await h.close();
      }
    });
  }
}

/**
 * A symbolic link of the overlay (shared storage): the box made it, or a
 * seed (git's index) says it is there. Nothing of it is on the storage, which
 * has none; what the storage has under its name wins (ExtFs.merge). Or one the
 * storage has (`stored`, a directory of the host): removed and moved there too.
 */
export class ExtLink extends Inode {
  declare readonly sb: ExtFs;
  parent: ExtDir | null;
  name: string;
  readonly target: string;
  /** From a seed (ExtFs.seed), which a later seed may take back. */
  seeded = false;
  /** On the storage (ExtEntry.link), not the overlay's. */
  readonly stored: boolean;

  constructor(sb: ExtFs, parent: ExtDir, name: string, target: string, stored = false) {
    super(sb, S_IFLNK | 0o777);
    this.parent = parent;
    this.name = name;
    this.target = target;
    this.stored = stored;
  }

  get size(): number {
    return osBytesLength(this.target);
  }

  override get ino(): number {
    return (this.inum = this.sb.inoOf(this, this.inum));
  }

  readlink(): string {
    return this.target;
  }

  open(): File {
    throw new KError(E.LOOP);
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
  async fsync(): Promise<void> {
    const inode = this.inode;
    try {
      await inode.flush();
    } catch (err) {
      throw storageError(err);
    }
    return inode.sb.drain();
  }

  protected release(): void {
    this.inode.closeOne();
  }
}
