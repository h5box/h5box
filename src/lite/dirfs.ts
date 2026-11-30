// A directory the page mounts into a lite box (LiteBox.mount(); docs/lite.md), as just-bash's file system
// under the box's MountableFs. The page keeps the handle, the browser's or the embedder's own object with
// its interface, and does the file operations over a port (shared/dir-access.ts: serveAccess, portAccess),
// whether the worker runs in the page or on a frame's origin. As a full box's directory mounts
// (kernel/fs/extfs.ts, docs/local-dir.md):
// - what the box knows of a directory (its entries, their sizes and times) stands for RECHECK_MS; the next
//   look after that lists it again. So a walk of the tree (ls -R, find, globs) lists each directory once,
//   stat() asks nothing, and no file is read but to be read; while the box changes the storage, its own
//   idea of it stands;
// - files are read whole when they are read (at most READ_MAX bytes) and written back whole, as
//   just-bash's interface has them; appending writes the end only;
// - no links (EPERM); chmod and utimes change nothing; a read-only mount refuses every change (EROFS);
//   what the storage refuses keeps its errno ("EACCES: …"), which service.ts reads back;
// - a mount whose changes need a grant (writable: 'granted') is read-only to a command line without one:
//   it sees the mount through DirFs.ungranted(), the same checks on the same state (DirMounts.withoutGrants).
// - mounts that reach the same directory (one mounted twice, or one and a directory in it; the page tells which:
//   shared/dir-overlap.ts) are a group, in which a file has one identity whichever of them reaches it.
// Unlike there: every file shows 0755 (just-bash runs a file only if its mode says it may; a full box
// runs any and shows 0644), names do not fold case, and no observer tells of changes made outside.

import type { CpOptions, CreateExclusiveOptions, FileContent, FsStat, IFileSystem, MkdirOptions, RmOptions } from 'just-bash/browser';
import type { MountInfo } from '../api/h5box.ts';
import { portAccess, RECHECK_MS, SNAPSHOT_RETAKES, snapshotUnreadable, type DirAccess } from '../shared/dir-access.ts';
import { DirGroup, joinGroups, keyedOverlap, type DirOverlap, type KeyedOverlap } from '../shared/dir-overlap.ts';
import { E, errnoName, KError } from '../shared/errno.ts';
import type { LinkFs } from './linkfs.ts';

/** The largest file a mount gives the shell: read whole into the worker (just-bash's strings go no longer). */
export const READ_MAX = 64 << 20;
/** Files may be run (just-bash goes by the mode), as directories are entered. */
const MODE = 0o755;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Where the time for the checks comes from (ms): a test keeps a clock of its own. */
export const dirClock = { now: (): number => performance.now() };

/** What the box knows of an entry. Directories: when the box first saw them (the storage keeps no time). */
interface Entry {
  dir: boolean;
  size: number;
  mtime: number;
}

/** A directory as last listed. */
interface Listing {
  entries: Map<string, Entry>;
  checked: number;
}

// --- just-bash's bytes and errors -------------------------------------------------------------

/** A byte string (one char a byte, just-bash's "binary") as bytes. */
export function latin1Bytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Bytes as a byte string. */
export function latin1String(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.byteLength; i += 0x2000) s += String.fromCharCode(...b.subarray(i, i + 0x2000));
  return s;
}

type Encoding = string | { encoding?: string | null } | null | undefined;

/** `content` as bytes, in the encoding just-bash says (its InMemoryFs's rules). */
function bytesOf(content: FileContent, how: Encoding): Uint8Array {
  if (content instanceof Uint8Array) return content;
  const encoding = typeof how === 'string' ? how : how?.encoding;
  if (encoding === 'binary' || encoding === 'latin1') return latin1Bytes(content);
  if (encoding === 'base64') return latin1Bytes(atob(content));
  if (encoding === 'hex') return Uint8Array.from(content.match(/../g) ?? [], (h) => parseInt(h, 16));
  return encoder.encode(content);
}

function textOf(bytes: Uint8Array, how: Encoding): string {
  const encoding = typeof how === 'string' ? how : how?.encoding;
  if (encoding === 'binary' || encoding === 'latin1') return latin1String(bytes);
  if (encoding === 'base64') return btoa(latin1String(bytes));
  if (encoding === 'hex') return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return decoder.decode(bytes);
}

/** What the errors this file system makes itself say, as just-bash's own do. */
const WHY: Record<number, string> = {
  [E.NOENT]: 'no such file or directory',
  [E.EXIST]: 'file already exists',
  [E.NOTDIR]: 'not a directory',
  [E.ISDIR]: 'illegal operation on a directory',
  [E.ROFS]: 'read-only file system',
  [E.PERM]: 'operation not permitted',
  [E.INVAL]: 'invalid argument',
  [E.FBIG]: 'file too large',
  [E.NOTEMPTY]: 'directory not empty',
  [E.NAMETOOLONG]: 'file name too long',
};

/** An error as just-bash's file systems throw them: "ENOENT: no such file or directory, open '/x'". */
function bashError(errno: number, op: string, path: string, why = WHY[errno] ?? errnoName(errno)): Error {
  return Object.assign(new Error(`${errnoName(errno)}: ${why}, ${op} '${path}'`), { code: errnoName(errno) });
}

/** What the storage threw (KErrors from shared/dir-access.ts), as one of those: its errno stays. */
function storageError(err: unknown, op: string, path: string): Error {
  if (typeof (err as { code?: unknown })?.code === 'string' && err instanceof Error) return err;
  const errno = typeof (err as KError)?.errno === 'number' ? (err as KError).errno : E.IO;
  // "EBUSY: NoModificationAllowedError: …": the errno once.
  const why = String((err as Error)?.message ?? err).replace(/^(?:E[A-Z]+: )+/, '');
  return bashError(errno, op, path, why);
}

/** `path` from the root, as MountableFs spells it ("." and ".." taken out). */
function absolute(path: string): string {
  const names: string[] = [];
  for (const n of path.split('/')) {
    if (n === '..') names.pop();
    else if (n !== '' && n !== '.') names.push(n);
  }
  return `/${names.join('/')}`;
}

// --- the file system -----------------------------------------------------------------------

export class DirFs implements IFileSystem {
  readonly readOnly: boolean;
  /** Changes need a grant (box.mount's writable: 'granted'): command lines without one see ungranted(). */
  needsGrant = false;
  /** File operations under way (unmounting waits for none: EBUSY). */
  busy = 0;
  /** The key the page serves the directory under (ServedDirs); the mounts of the same directory, by their keys (DirMounts.join()). */
  key: number | null = null;
  group: DirGroup<number> | null = null;
  /** Hears of each change the box makes here, once it is made (its names from the root): DirMounts tells the group. */
  onChange: ((names: string[]) => void) | null = null;
  /** How long a listing stands (ms). */
  recheckMs = RECHECK_MS;
  private readonly access: DirAccess;
  /** Where the box has it, for the words of errors. */
  private readonly at: string;
  /** Directories as last listed, by their names from the root ("a/b"; "" the root). */
  private readonly listings = new Map<string, Listing>();
  private readonly loading = new Map<string, Promise<Listing>>();
  /** Counts the box's changes: a listing that started before one is not taken over what the box knows. */
  private epoch = 0;
  /** Counts invalidate(): a listing that started before one may be from before what the page changed. */
  private invalidated = 0;
  /** Changes under way: until they are made, what the box knows of the storage stands. */
  private changing = 0;
  private readonly mounted = Date.now(); // wall clock: a file's time
  private closed = false;

  private constructor(access: DirAccess, readOnly: boolean, at: string) {
    this.access = access;
    this.readOnly = readOnly;
    this.at = at === '/' ? '' : at;
  }

  /** The directory `access` reaches, mounted at `at`: its top is listed now, the rest when it is used. */
  static async open(access: DirAccess, readOnly: boolean, at: string): Promise<DirFs> {
    const fs = new DirFs(access, readOnly, at);
    await fs.listing([], 'scandir', []);
    return fs;
  }

  /**
   * This mount as a command line without a grant sees it: read-only (every change refused with EROFS by the
   * checks a read-only mount makes), over the same listings, access and changes under way.
   */
  ungranted(): DirFs {
    return new Proxy(this, { get: (dir, key, view) => (key === 'readOnly' ? true : Reflect.get(dir, key, view)) });
  }

  /** What the top holds, as the box knows it now. */
  top(): Entry[] {
    return [...(this.listings.get('')?.entries.values() ?? [])];
  }

  /**
   * Forgets what the box knows of `names` (and, `below`, of everything under it): the next look at it asks
   * the storage. Its entry is in its directory's listing, which is forgotten too.
   */
  forget(names: string[], below = true): void {
    if (names.length > 0) this.listings.delete(names.slice(0, -1).join('/'));
    this.drop(names, below);
  }

  /**
   * The page says the storage may have changed at `names` (LiteBox.invalidate): what the box knows of it is
   * forgotten (forget()), and where the box does not know it (made outside meanwhile), the nearest listing
   * that lacks it too. Every look that starts from now on asks the storage: listings under way are not kept.
   * Asks the storage nothing itself.
   */
  invalidate(names: string[], below: boolean): void {
    this.invalidated++;
    this.loading.clear();
    this.forget(names, below);
    for (let i = names.length - 1; i > 0; i--) {
      const up = names.slice(0, i - 1).join('/');
      if (this.listings.get(up)?.entries.get(names[i - 1])?.dir) break;
      this.listings.delete(up);
    }
  }

  /** Drops the listing of `names`, and (`below`) those under it. */
  private drop(names: string[], below = true): void {
    const key = names.join('/');
    for (const k of [...this.listings.keys()]) if (k === key || (below && (key === '' || k.startsWith(`${key}/`)))) this.listings.delete(k);
  }

  /** Unmounted: the port to the page closes (nothing is under way: DirMounts.unmount). */
  close(): void {
    this.closed = true;
    this.listings.clear();
    this.access.close();
  }

  // --- what the box knows -------------------------------------------------------------------

  private shown(names: string[]): string {
    return names.length > 0 ? `${this.at}/${names.join('/')}` : this.at || '/';
  }

  /** Runs a file operation, counted while it is under way. */
  private async use<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) throw bashError(E.IO, 'access', this.shown([]), 'the directory was unmounted');
    this.busy++;
    try {
      return await fn();
    } finally {
      this.busy--;
    }
  }

  /** A directory's entries as the box knows them: listed again once that is RECHECK_MS old. */
  private listing(names: string[], op: string, full: string[]): Promise<Listing> {
    const key = names.join('/');
    const known = this.listings.get(key);
    if (known && (this.changing > 0 || dirClock.now() - known.checked < this.recheckMs)) return Promise.resolve(known);
    let p = this.loading.get(key);
    if (!p) {
      const epoch = this.epoch;
      const invalidated = this.invalidated;
      p = this.access.list(names).then(
        (items) => {
          const cur = this.listings.get(key);
          // The box changed the storage meanwhile: the list may be from before, the box's idea stands.
          if (cur && this.epoch !== epoch) return cur;
          const entries = new Map<string, Entry>();
          for (const i of items) {
            const was = cur?.entries.get(i.name);
            entries.set(i.name, i.dir ? { dir: true, size: 0, mtime: was?.dir ? was.mtime : Date.now() } : { dir: false, size: i.size, mtime: i.mtime }); // wall clock: a file's time
          }
          const listing = { entries, checked: dirClock.now() };
          // The box changed the storage (with nothing known to stand), or the page said it changed: what asked
          // gets it, but the box does not keep a list that may be from before.
          if (this.epoch !== epoch || this.invalidated !== invalidated) return listing;
          // Directories that went (or are files now): what the box knows below them goes too.
          for (const [name, e] of cur?.entries ?? []) if (e.dir && !entries.get(name)?.dir) this.forget([...names, name]);
          this.listings.set(key, listing);
          return listing;
        },
        (err) => {
          // Gone, most likely: the directory above is asked again too.
          if (names.length > 0) this.forget(names);
          throw storageError(err, op, this.shown(full));
        },
      );
      const listed = p;
      const done = (): void => void (this.loading.get(key) === listed && this.loading.delete(key));
      p.then(done, done);
      this.loading.set(key, p);
    }
    return p;
  }

  /** What is at `names` (null: nothing), through the directories as the box knows them. */
  private async entry(names: string[], op: string, full = names): Promise<Entry | null> {
    if (names.length === 0) return { dir: true, size: 0, mtime: this.mounted };
    return (await this.dir(names.slice(0, -1), op, full)).get(names[names.length - 1]) ?? null;
  }

  /** The entries of the directory at `names` (ENOENT, ENOTDIR if there is none). */
  private async dir(names: string[], op: string, full = names): Promise<Map<string, Entry>> {
    if (names.length > 0) {
      const e = await this.entry(names, op, full);
      if (!e) throw bashError(E.NOENT, op, this.shown(full));
      if (!e.dir) throw bashError(E.NOTDIR, op, this.shown(full));
    }
    return (await this.listing(names, op, full)).entries;
  }

  private async existing(names: string[], op: string): Promise<Entry> {
    const e = await this.entry(names, op);
    if (!e) throw bashError(E.NOENT, op, this.shown(names));
    return e;
  }

  /** The box knows that `e` is at `names` now (its directory's listing, if the box has it). */
  private put(names: string[], e: Entry): void {
    this.listings.get(names.slice(0, -1).join('/'))?.entries.set(names[names.length - 1], e);
  }

  /** Nothing is at `names` now. */
  private take(names: string[]): void {
    this.listings.get(names.slice(0, -1).join('/'))?.entries.delete(names[names.length - 1]);
    this.drop(names);
  }

  /** Takes in what the storage has at `names` now (after writing it); asks again later if it cannot say. */
  private async learn(names: string[]): Promise<void> {
    const st = await this.access.stat(names).catch(() => null);
    if (st && !st.dir) this.put(names, { dir: false, size: st.size, mtime: st.mtime });
    else this.forget(names);
  }

  /**
   * Makes a change: refused on a read-only mount; while it is made, what the box knows stands. If it
   * fails, what the box knows of `paths` is asked again (the storage may have made part of it).
   */
  private async change(op: string, paths: string[][], fn: () => Promise<void>): Promise<void> {
    if (this.readOnly) throw bashError(E.ROFS, op, this.shown(paths[0]));
    this.changing++;
    this.epoch++;
    try {
      await fn();
    } catch (err) {
      for (const p of paths) this.forget(p);
      throw storageError(err, op, this.shown(paths[0]));
    } finally {
      this.changing--;
      this.epoch++;
      for (const p of paths) this.onChange?.(p);
    }
  }

  private names(path: string): string[] {
    return absolute(path).split('/').filter((n) => n !== '');
  }

  /** A new entry's name, as a full box takes them (vfat and Chromium refuse "\"). */
  private checkName(names: string[], op: string): void {
    const name = names[names.length - 1];
    if (name.includes('\\')) throw bashError(E.INVAL, op, this.shown(names), 'names in a mounted directory cannot contain "\\"');
    if (encoder.encode(name).byteLength > 255) throw bashError(E.NAMETOOLONG, op, this.shown(names));
  }

  // --- reading ------------------------------------------------------------------------------

  async readFile(path: string, options?: Encoding): Promise<string> {
    return textOf(await this.readFileBuffer(path), options);
  }

  readFileBuffer(path: string): Promise<Uint8Array> {
    const names = this.names(path);
    return this.use(async () => {
      const e = await this.existing(names, 'open');
      if (e.dir) throw bashError(E.ISDIR, 'read', this.shown(names));
      const tooLarge = (size: number): Error =>
        bashError(E.FBIG, 'read', this.shown(names), `a lite box reads a file of a mounted directory whole, up to ${READ_MAX >> 20} MiB; this one has ${size} bytes`);
      if (e.size > READ_MAX) throw tooLarge(e.size);
      // Changed since the snapshot was taken, or being replaced right now (snapshotUnreadable()): again, as it is now.
      for (let tries = 0; ; tries++) {
        let file: File;
        try {
          file = await this.access.file(names);
        } catch (err) {
          if ((err as KError)?.errno === E.NOENT) this.forget(names);
          throw storageError(err, 'open', this.shown(names));
        }
        if (file.size > READ_MAX) throw tooLarge(file.size);
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          // As the storage has it now (Node's ports bring a File over as a Blob, without its time).
          this.put(names, { dir: false, size: file.size, mtime: file.lastModified ?? e.mtime });
          return bytes;
        } catch (err) {
          if (tries === SNAPSHOT_RETAKES || !snapshotUnreadable(err)) throw storageError(err, 'read', this.shown(names));
        }
      }
    });
  }

  exists(path: string): Promise<boolean> {
    return this.use(() =>
      this.entry(this.names(path), 'access').then(
        (e) => e !== null,
        (err) => (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? false : Promise.reject(err)),
      ),
    );
  }

  stat(path: string): Promise<FsStat> {
    const names = this.names(path);
    return this.use(async () => {
      const e = await this.existing(names, 'stat');
      // Which file it is, for just-bash's cp and mv: they refuse to write over a file they cannot tell from the one
      // they read. A mount has no links: a file is the one its path names, from the top of its group where other
      // mounts reach the same directory.
      const at = this.key !== null ? this.group?.path(this.key, names) : null;
      const identity = at ? `mounts:${this.group!.id}:/${at.join('/')}` : `mount:${this.shown(names)}`;
      return { isFile: !e.dir, isDirectory: e.dir, isSymbolicLink: false, mode: MODE, size: e.size, mtime: new Date(e.mtime), identity };
    });
  }

  /** There are no links. */
  lstat(path: string): Promise<FsStat> {
    return this.stat(path);
  }

  readdir(path: string): Promise<string[]> {
    return this.use(async () => [...(await this.dir(this.names(path), 'scandir')).keys()].sort());
  }

  readlink(path: string): Promise<string> {
    const names = this.names(path);
    return this.use(async () => {
      await this.existing(names, 'readlink');
      throw bashError(E.INVAL, 'readlink', this.shown(names));
    });
  }

  realpath(path: string): Promise<string> {
    const names = this.names(path);
    return this.use(async () => {
      await this.existing(names, 'realpath');
      return `/${names.join('/')}`;
    });
  }

  resolvePath(base: string, path: string): string {
    return absolute(path.startsWith('/') ? path : `${base}/${path}`);
  }

  /** Nothing in just-bash 3.6.0 asks (globs list directories), and the tree is read as it is used. */
  getAllPaths(): string[] {
    return [];
  }

  // --- writing ------------------------------------------------------------------------------

  /** Writes `data` at `pos`, keeping what the file holds (`keep`) or not, and takes in what the file is then. */
  private async write(names: string[], keep: boolean, pos: number, data: Uint8Array): Promise<void> {
    const w = await this.access.writer(names, keep);
    try {
      if (data.byteLength > 0) await w.write(pos, data);
      await w.close();
    } catch (err) {
      await w.abort().catch(() => {});
      throw err;
    }
    await this.learn(names);
  }

  /** Makes the file at `names` (in an existing directory, unlike just-bash's InMemoryFs, as a disk would). */
  private async create(names: string[], op: string): Promise<Entry | null> {
    if (names.length === 0) throw bashError(E.ISDIR, op, this.shown(names));
    const e = (await this.dir(names.slice(0, -1), op, names)).get(names[names.length - 1]) ?? null;
    if (e?.dir) throw bashError(E.ISDIR, op, this.shown(names));
    if (!e) this.checkName(names, op);
    return e;
  }

  writeFile(path: string, content: FileContent, options?: Encoding): Promise<void> {
    const names = this.names(path);
    const data = bytesOf(content, options);
    return this.use(async () => {
      const e = await this.create(names, 'open');
      await this.change('open', [names], async () => {
        if (!e) {
          // Made outside since the box looked: written all the same.
          await this.access.create(names, false).catch((err) => ((err as KError)?.errno === E.EXIST ? undefined : Promise.reject(err)));
          // Empty, as just made (a redirection empties the file before it writes it).
          if (data.byteLength === 0) return this.learn(names);
        }
        await this.write(names, false, 0, data);
      });
    });
  }

  /** Writes the end only: the storage keeps what the file holds (createWritable's keepExistingData). */
  appendFile(path: string, content: FileContent, options?: Encoding): Promise<void> {
    const names = this.names(path);
    const data = bytesOf(content, options);
    return this.use(async () => {
      const e = await this.create(names, 'append');
      if (!e) return this.writeFile(path, data);
      if (data.byteLength === 0) return;
      await this.change('append', [names], async () => {
        const st = await this.access.stat(names);
        if (!st || st.dir) throw new KError(st ? E.ISDIR : E.NOENT);
        await this.write(names, true, st.size, data);
      });
    });
  }

  mkdir(path: string, options?: MkdirOptions): Promise<void> {
    const names = this.names(path);
    return this.use(async () => {
      for (let i = options?.recursive ? 1 : names.length; i <= names.length; i++) {
        const at = names.slice(0, i);
        const e = await this.entry(at, 'mkdir', names);
        if (e && !e.dir) throw bashError(i === names.length ? E.EXIST : E.NOTDIR, 'mkdir', this.shown(names));
        if (e) {
          if (i === names.length && !options?.recursive) throw bashError(E.EXIST, 'mkdir', this.shown(names));
          continue;
        }
        this.checkName(at, 'mkdir');
        await this.change('mkdir', [at], async () => {
          // Made outside since the box looked: there all the same (mkdir -p), and listed when it is used.
          const made = await this.access.create(at, true).then(
            () => true,
            async (err) => {
              if (!options?.recursive || (err as KError)?.errno !== E.EXIST || !(await this.access.stat(at))?.dir) throw err;
              return false;
            },
          );
          this.put(at, { dir: true, size: 0, mtime: Date.now() }); // wall clock: a file's time
          if (made) this.listings.set(at.join('/'), { entries: new Map(), checked: dirClock.now() });
        });
      }
    });
  }

  createExclusive(path: string, options: CreateExclusiveOptions): Promise<void> {
    const names = this.names(path);
    const op = options.directory ? 'mkdir' : 'open';
    return this.use(async () => {
      if (await this.create(names, op)) throw bashError(E.EXIST, op, this.shown(names));
      await this.change(op, [names], async () => {
        await this.access.create(names, !!options.directory);
        if (!options.directory) return this.learn(names);
        this.put(names, { dir: true, size: 0, mtime: Date.now() }); // wall clock: a file's time
        this.listings.set(names.join('/'), { entries: new Map(), checked: dirClock.now() });
      });
    });
  }

  rm(path: string, options?: RmOptions): Promise<void> {
    const names = this.names(path);
    return this.use(async () => {
      const e = await this.entry(names, 'rm').catch((err) => (options?.force && /^ENOT(?:ENT|DIR)$/.test(err?.code) ? null : Promise.reject(err)));
      if (!e) {
        if (options?.force) return;
        throw bashError(E.NOENT, 'rm', this.shown(names));
      }
      await this.change('rm', [names], async () => {
        await this.access.remove(names, !!options?.recursive);
        this.take(names);
      });
    });
  }

  cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    const from = this.names(src);
    const to = this.names(dest);
    return this.use(async () => {
      const e = await this.existing(from, 'cp');
      if (!e.dir) return this.writeFile(dest, await this.readFileBuffer(src));
      if (!options?.recursive) throw bashError(E.ISDIR, 'cp', this.shown(from));
      await this.mkdir(dest, { recursive: true });
      for (const name of await this.readdir(src)) await this.cp(`${src}/${name}`, `${dest}/${name}`, options);
    });
  }

  /**
   * Renames as rename(2) does: over a file, or an empty directory. The storage moves files only: a
   * directory moves one entry at a time (as a full box's does), so it is not atomic; if a step fails, what
   * moved is at the new place and the rest at the old one, never both.
   */
  mv(src: string, dest: string): Promise<void> {
    const from = this.names(src);
    const to = this.names(dest);
    return this.use(async () => {
      const e = await this.existing(from, 'rename');
      if (from.join('/') === to.join('/')) return;
      if (to.length === 0) throw bashError(E.BUSY, 'rename', this.shown(to), 'the root of a mount');
      const over = await this.entry(to, 'rename');
      if (over && over.dir !== e.dir) throw bashError(over.dir ? E.ISDIR : E.NOTDIR, 'rename', this.shown(to));
      if (!over) this.checkName(to, 'rename');
      await this.change('rename', [from, to], async () => {
        if (over) await this.access.remove(to, false);
        if (e.dir) await this.moveDir(from, to);
        else await this.access.move(from, to);
        this.take(from);
        this.take(to);
        if (e.dir) this.put(to, { dir: true, size: 0, mtime: Date.now() }); // wall clock: a file's time
        else await this.learn(to);
      });
    });
  }

  /** Moves a directory: a new one, what it holds (as the storage has it now), the old one gone. */
  private async moveDir(from: string[], to: string[]): Promise<void> {
    await this.access.create(to, true);
    for (const item of await this.access.list(from)) {
      if (item.dir) await this.moveDir([...from, item.name], [...to, item.name]);
      else await this.access.move([...from, item.name], [...to, item.name]);
    }
    await this.access.remove(from, false);
  }

  /** Modes are fixed (MODE): nothing changes, as on a full box's directory mount. */
  chmod(path: string): Promise<void> {
    return this.unchanged(path, 'chmod');
  }

  /** The storage keeps the time it writes a file at: nothing changes, as on a full box's directory mount. */
  utimes(path: string): Promise<void> {
    return this.unchanged(path, 'utime');
  }

  private unchanged(path: string, op: string): Promise<void> {
    const names = this.names(path);
    return this.use(async () => {
      await this.existing(names, op);
      if (this.readOnly) throw bashError(E.ROFS, op, this.shown(names));
    });
  }

  symlink(_target: string, path: string): Promise<void> {
    return this.noLink(path, 'symlink');
  }

  link(_existing: string, path: string): Promise<void> {
    return this.noLink(path, 'link');
  }

  /** The storage holds no links: EPERM, as vfat and a full box's mounts without an overlay. */
  private async noLink(path: string, op: string): Promise<void> {
    const names = this.names(path);
    throw bashError(this.readOnly ? E.ROFS : E.PERM, op, this.shown(names), this.readOnly ? undefined : 'a mounted directory holds no links');
  }
}

// --- the mount table ---------------------------------------------------------------------------

/**
 * How the page hands a directory over (LiteBox.mount): a port on which it serves the handle, under `key`; and
 * how it lies to other directories the page serves (`overlaps`: by their keys, shared/dir-overlap.ts).
 */
export interface DirSpec {
  type: 'directory';
  port: MessagePort;
  name: string;
  key?: number;
  overlaps?: KeyedOverlap[];
}

/** The groups' ids (DirGroup.id). */
let groups = 0;

/** The directories mounted into a lite box's file system, by where: the path of each with no link on it. */
export class DirMounts {
  private readonly fs: LinkFs;
  private readonly mounted = new Map<string, DirFs>();

  constructor(fs: LinkFs) {
    this.fs = fs;
  }

  /**
   * Mounts what the page serves on `spec.port` at `path`: a directory, made if missing, whose memory it
   * hides until it is unmounted; not `/`, nor inside another mount or over one. Errors say their errno
   * first (KErrors, and DirFs's as just-bash's): service.ts reads it back.
   */
  async mount(path: string, spec: DirSpec, readOnly: boolean, writable: 'always' | 'granted' = 'always'): Promise<MountInfo> {
    if (spec?.type !== 'directory' || typeof spec.port?.postMessage !== 'function') {
      throw new KError(E.OPNOTSUPP, 'a lite box mounts only directories its page serves (docs/lite.md)');
    }
    if (writable !== 'always' && writable !== 'granted') {
      spec.port.close?.();
      throw new KError(E.INVAL, `writable: ${String(writable)} is not 'always' or 'granted'`);
    }
    if (writable === 'granted' && readOnly) {
      spec.port.close?.();
      throw new KError(E.INVAL, "a read-only mount cannot be writable: 'granted'");
    }
    let at: string;
    try {
      at = await this.fs.where(absolute(path));
      this.free(at);
      const st = await this.fs.stat(at).catch(() => null);
      if (st && !st.isDirectory) throw new KError(E.NOTDIR, `${at} is not a directory`);
      if (!st) await this.fs.mkdir(at, { recursive: true });
    } catch (err) {
      spec.port?.close?.();
      throw err;
    }
    const access = portAccess(spec.port, spec.name);
    const dir = await DirFs.open(access, readOnly, at).catch((err) => {
      access.close();
      throw err;
    });
    try {
      // Another mount may have come meanwhile.
      this.free(at);
    } catch (err) {
      dir.close();
      throw err;
    }
    dir.needsGrant = writable === 'granted';
    this.fs.mount(at, dir);
    this.mounted.set(at, dir);
    if (typeof spec.key === 'number') this.join(dir, spec.key, spec.overlaps);
    const info: MountInfo = { path, fstype: 'localdir', writable: readOnly ? 'never' : writable, files: 0, directories: 0, bytes: 0 };
    for (const e of dir.top()) {
      if (e.dir) info.directories++;
      else {
        info.files++;
        info.bytes += e.size;
      }
    }
    return info;
  }

  /**
   * What a command line with grants for the mounts at `writable` (mount points; EINVAL for any other path) sees
   * in front of the box's file system: each mount whose changes need a grant it has not got, read-only.
   */
  async withoutGrants(writable: unknown): Promise<{ mountPoint: string; filesystem: IFileSystem }[]> {
    if (writable !== undefined && writable !== null && !Array.isArray(writable)) throw new KError(E.INVAL, 'writable must be a list of mount points');
    const granted = new Set<string>();
    for (const p of (writable as unknown[] | null | undefined) ?? []) {
      const at = typeof p === 'string' && p !== '' ? await this.fs.where(absolute(p)) : '';
      if (!this.mounted.has(at)) throw new KError(E.INVAL, `writable: ${String(p)} is not where a directory is mounted`);
      granted.add(at);
    }
    const front: { mountPoint: string; filesystem: IFileSystem }[] = [];
    for (const [at, dir] of this.mounted) if (dir.needsGrant && !granted.has(at)) front.push({ mountPoint: at, filesystem: dir.ungranted() });
    return front;
  }

  /** `dir`, just mounted under the page's `key`, reaches the same directory as those `told` names: one group with them. */
  private join(dir: DirFs, key: number, told: unknown): void {
    dir.key = key;
    const byKey = new Map<number, DirFs>();
    for (const d of this.mounted.values()) if (d.key !== null) byKey.set(d.key, d);
    const found: { other: number; overlap: DirOverlap }[] = [];
    for (const o of Array.isArray(told) ? told.map(keyedOverlap) : []) if (o && o.key !== key && byKey.has(o.key)) found.push({ other: o.key, overlap: o });
    const joined = joinGroups<number>(key, found, (k) => {
      const d = byKey.get(k)!;
      return (d.group ??= new DirGroup<number>(++groups, k));
    });
    if (joined) for (const k of [key, ...joined.moved]) byKey.get(k)!.group = joined.group;
    // What the box changes through one of a group, the others ask the storage of again: a listing of theirs from
    // before would hide a file just made here, and mv of it onto itself there would copy it and remove it.
    dir.onChange = (names) => {
      for (const o of dir.group?.others(key, names) ?? []) for (const d of this.mounted.values()) if (d.key === o.member) d.invalidate(o.names, true);
    };
  }

  /** Whether a directory can be mounted at `at` (EBUSY, EOPNOTSUPP otherwise). */
  private free(at: string): void {
    if (at === '/') throw new KError(E.BUSY, 'something is mounted on / already');
    if (this.mounted.has(at)) throw new KError(E.BUSY, `something is mounted on ${at} already`);
    for (const m of this.mounted.keys()) {
      if (at.startsWith(`${m}/`) || m.startsWith(`${at}/`)) {
        throw new KError(E.OPNOTSUPP, `a lite box mounts nothing inside another mount or over one (${m}; docs/lite.md)`);
      }
    }
  }

  /** Unmounts what mount() mounted at `path`: EBUSY while a file operation on it is under way or `inUse` says so. */
  async unmount(path: string, inUse: (at: string) => boolean): Promise<void> {
    const at = await this.fs.where(absolute(path));
    const dir = this.mounted.get(at);
    if (!dir) throw new KError(E.INVAL, `no external storage is mounted on ${path}`);
    if (dir.busy > 0 || inUse(at)) throw new KError(E.BUSY, `${path} is in use`);
    this.fs.unmount(at);
    this.mounted.delete(at);
    if (dir.key !== null) dir.group?.leave(dir.key);
    dir.group = null;
    dir.close();
  }

  /**
   * What the box knows of `path` on a mount is asked again at the next look (DirFs.invalidate); `recursive`,
   * all below it too, mounts there included. Off the mounts there is nothing to forget.
   */
  invalidate(path: string, recursive: boolean): void {
    const at = absolute(path);
    for (const [m, dir] of this.mounted) {
      if (within(at, m)) dir.invalidate(at.slice(m.length).split('/').filter((n) => n !== ''), recursive);
      else if (recursive && (at === '/' || within(m, at))) dir.invalidate([], true);
    }
  }

  /** The box is shut down: every port to the page closes. */
  close(): void {
    for (const [at, dir] of this.mounted) {
      this.fs.unmount(at);
      dir.close();
    }
    this.mounted.clear();
  }
}

/** Whether `path` is `at` or below it. */
export function within(path: string, at: string): boolean {
  const p = absolute(path);
  return p === at || p.startsWith(`${at}/`);
}
