// Persistence: keeps chosen directory trees (by default the home directories,
// ['/'] for the whole filesystem) across page reloads.
//
// The filesystem itself lives in memory. What it holds when persistence
// starts (the kernel's base system and the images mounted so far) is the
// lower layer: every boot recreates it before restoring. Persistence
// periodically compares the persisted trees with that layer and with what was
// last saved, and writes the differences to a store (IndexedDB in a browser):
// entries that are new or changed, and whiteouts for entries of the lower
// layer that are gone. On boot, the saved records are applied on top of the
// fresh system, so removals, renames and type changes last as well. Only
// records in the persisted trees are: the store is writable by any JavaScript
// of the origin, and a record of /bin/sh would otherwise replace the shell.

import { E, KError } from '../shared/errno.ts';
import { isImageFile, isImageOriginal, isImagePlaced } from './fs/imagefs.ts';
import type { Inode } from './fs/inode.ts';
import { MemDir, MemFile, MemSymlink } from './fs/memfs.ts';
import type { Kernel } from './kernel.ts';

export interface PersistRecord {
  path: string;
  /** A whiteout: the entry the lower layer has at this path was removed. */
  kind: 'dir' | 'file' | 'symlink' | 'whiteout';
  mode: number;
  mtime: number;
  data?: Uint8Array;
  target?: string;
}

export interface PersistStore {
  load(): Promise<PersistRecord[]>;
  write(put: PersistRecord[], remove: string[]): Promise<void>;
}

/** A store that keeps records in memory (tests, Node). */
export class MemoryPersistStore implements PersistStore {
  readonly records = new Map<string, PersistRecord>();

  async load(): Promise<PersistRecord[]> {
    return [...this.records.values()].map((r) => ({ ...r, data: r.data?.slice() }));
  }

  async write(put: PersistRecord[], remove: string[]): Promise<void> {
    for (const path of remove) this.records.delete(path);
    for (const r of put) this.records.set(r.path, { ...r, data: r.data?.slice() });
  }
}

/** A store backed by IndexedDB: one database per storage key. */
export class IndexedDbPersistStore implements PersistStore {
  private readonly name: string;
  private db: Promise<IDBDatabase> | null = null;

  constructor(storageKey: string) {
    this.name = `h5box:${storageKey}`;
  }

  private open(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = new Promise((resolve, reject) => {
        const req = indexedDB.open(this.name, 1);
        req.onupgradeneeded = () => req.result.createObjectStore('files', { keyPath: 'path' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.db;
  }

  async load(): Promise<PersistRecord[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const req = db.transaction('files', 'readonly').objectStore('files').getAll();
      req.onsuccess = () => resolve(req.result as PersistRecord[]);
      req.onerror = () => reject(req.error);
    });
  }

  async write(put: PersistRecord[], remove: string[]): Promise<void> {
    if (put.length === 0 && remove.length === 0) return;
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      for (const path of remove) store.delete(path);
      for (const r of put) store.put(r);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
}

/**
 * Places left out when a persisted tree contains them: their contents do not
 * outlive a boot on Linux either. Other mounts (/dev, /proc, tmpfs) are left
 * out wherever they are.
 */
export const VOLATILE_PATHS = ['/tmp', '/run'];

/**
 * Whether what is at `path` (null: not known) is this boot's only, so never
 * kept: not persisted, not in a snapshot, not put back by a rollback
 * (snapshot.ts). The places above, and files the kernel marks volatile.
 */
export function isVolatile(path: string | null, inode: Inode): boolean {
  return (inode instanceof MemFile && inode.volatile) || (path !== null && VOLATILE_PATHS.includes(path));
}

interface Saved {
  kind: PersistRecord['kind'];
  mode: number;
  mtime: number;
  size: number;
}

const WHITEOUT: Saved = { kind: 'whiteout', mode: 0, mtime: 0, size: 0 };

/** An entry of the lower layer, with its attributes when persistence started. */
interface Lower {
  inode: Inode;
  mode: number;
  mtime: number;
  size: number;
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';

export class Persistence {
  private readonly kernel: Kernel;
  private readonly store: PersistStore;
  private readonly roots: string[];
  private readonly lower = new Map<string, Lower>();
  private saved = new Map<string, Saved>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private dirty = true;
  private syncing: Promise<{ written: number; removed: number }> | null = null;

  constructor(kernel: Kernel, store: PersistStore, roots: string[]) {
    this.kernel = kernel;
    this.store = store;
    // A tree inside another persisted tree is already part of it.
    const unique = [...new Set(roots.map((r) => (r.length > 1 && r.endsWith('/') ? r.slice(0, -1) : r)))];
    this.roots = unique.filter((r) => !unique.some((o) => o !== r && (o === '/' || r.startsWith(`${o}/`))));
    this.scan((path, inode) => this.lower.set(path, { inode, mode: inode.mode, mtime: inode.mtime, size: inode.size }));
    kernel.rootfs.onChange = () => {
      this.dirty = true;
    };
  }

  /**
   * Applies the saved records of the persisted trees on top of the current filesystem. Returns their
   * number. The others (saved under a wider `persist`, or written by other JavaScript of the origin) are
   * not applied but dropped from the store, as the next sync would: one warning names them.
   */
  async restore(): Promise<number> {
    const records: PersistRecord[] = [];
    const outside: string[] = [];
    for (const r of await this.store.load()) {
      if (this.treeOf(r.path) !== null) records.push(r);
      else outside.push(r.path);
    }
    if (outside.length) {
      const log = (message: string) => this.kernel.platform.log('warn', `persistence: ${message}`);
      outside.sort();
      const some = outside.length > 5 ? `${outside.slice(0, 5).join(', ')} and ${outside.length - 5} more` : outside.join(', ');
      log(`skipped ${outside.length} saved entries outside the persisted trees (${this.roots.join(', ')}), dropping them from the store: ${some}`);
      await this.store.write([], outside).catch((err: Error) => log(`could not drop them: ${err.message}`));
    }
    // Parents before children; directory times last, once their entries are in place.
    records.sort((a, b) => a.path.length - b.path.length);
    const times: [Inode, number][] = [];
    for (const r of records) {
      try {
        const inode = this.apply(r);
        if (inode instanceof MemDir) times.push([inode, r.mtime]);
      } catch (err) {
        // Not in place: the next sync rewrites the record, or drops it.
        this.saved.set(r.path, { kind: r.kind, mode: -1, mtime: 0, size: 0 });
        this.kernel.platform.log('warn', `persistence: could not restore ${r.path}: ${(err as Error).message}`);
      }
    }
    for (const [inode, mtime] of times) inode.mtime = mtime;
    this.dirty = true;
    return records.length;
  }

  /**
   * The persisted tree `path` is in, or null: outside them all, in a volatile place the scan leaves out
   * (one inside a tree, not a tree itself), or not a path as the scan writes them (absolute, without "."
   * and "..", which could lead out of the tree).
   */
  private treeOf(path: string): string | null {
    if (typeof path !== 'string' || !path.startsWith('/')) return null;
    if (path !== '/' && path.slice(1).split('/').some((s) => s === '' || s === '.' || s === '..')) return null;
    const under = (dir: string): boolean => dir === '/' || path === dir || path.startsWith(`${dir}/`);
    const root = this.roots.find(under);
    return root === undefined || VOLATILE_PATHS.some((v) => v.length > root.length && under(v)) ? null : root;
  }

  /** Puts one record in place of what the fresh system has at its path. */
  private apply(r: PersistRecord): Inode | null {
    const k = this.kernel;
    // Not through a symlink in the tree (one restored just before, say), the tree's own top included: it
    // would lead out of it. Where the whole root is persisted, it leads nowhere else.
    const root = this.treeOf(r.path) as string;
    for (let at = parentOf(r.path); root !== '/' && at.length >= root.length; at = parentOf(at)) {
      if (this.lookup(at) instanceof MemSymlink) throw new KError(E.LOOP, `${at} is a symlink`);
    }
    const existing = this.lookup(r.path);
    // What the fresh system has there makes way, except a directory that stays one (the records
    // below it say what changed in it) and a file that stays one: it is rewritten in place, which
    // leaves the time of its directory alone.
    const keep =
      (r.kind === 'dir' && existing instanceof MemDir) || (r.kind === 'file' && existing instanceof MemFile && existing.nlink === 1);
    if (existing && !keep) this.removeTree(r.path, existing);
    if (r.kind === 'whiteout') {
      this.saved.set(r.path, WHITEOUT);
      return null;
    }
    const mode = r.mode & 0o7777;
    if (r.kind === 'dir') {
      k.mkdirp(r.path, mode);
      k.chmodPath(r.path, mode);
    } else if (r.kind === 'file') {
      k.writeFile(r.path, r.data ?? new Uint8Array(0), mode);
    } else {
      k.symlink(r.target ?? '', r.path);
    }
    const inode = this.lookup(r.path);
    if (!inode) throw new KError(E.NOENT);
    inode.mtime = r.mtime;
    this.saved.set(r.path, { kind: r.kind, mode: inode.mode & 0o7777, mtime: r.mtime, size: inode.size });
    return inode;
  }

  /** The entry at `path` (a mount point itself, not what is mounted on it), or null. */
  private lookup(path: string): Inode | null {
    const k = this.kernel;
    if (path === '/') return k.rootfs.root;
    try {
      const { dir, name } = k.vfs.walkParent(k.hostCtx, k.vfs.root, path, null);
      return dir[dir.length - 1].inode.lookup(name, null);
    } catch {
      return null;
    }
  }

  /** Removes `inode`, found at `path`: a directory with everything in it, but nothing mounted. */
  private removeTree(path: string, inode: Inode): void {
    const k = this.kernel;
    if (k.vfs.isMountPoint(inode)) throw new KError(E.BUSY, `${path} is a mount point`);
    if (inode instanceof MemDir) {
      for (const [name, child] of [...inode.entries]) this.removeTree(`${path}/${name}`, child);
      k.vfs.rmdir(k.hostCtx, k.hostCred, k.vfs.root, path, null);
    } else {
      k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, path, null);
    }
  }

  /**
   * Visits every entry of the persisted trees, parents first, leaving out
   * other mounts and volatile places. `placed`: the entry's directory is where
   * the lower layer or an image put it (a moved directory keeps its entries,
   * which are then elsewhere too). `covered`: entries another mount covers
   * (they are not gone).
   */
  private scan(visit: (path: string, inode: Inode, dir: Inode | null, name: string, placed: boolean) => void, covered?: Set<string>): void {
    const k = this.kernel;
    const walk = (path: string, inode: Inode, dir: Inode | null, name: string, placed: boolean): void => {
      visit(path, inode, dir, name, placed);
      if (!(inode instanceof MemDir)) return;
      const here = this.lower.get(path)?.inode === inode || (placed && dir !== null && isImagePlaced(inode, dir, name));
      for (const [child, entry] of inode.entries) {
        const at = path === '/' ? `/${child}` : `${path}/${child}`;
        if (k.vfs.isMountPoint(entry)) covered?.add(at);
        if (k.vfs.isMountPoint(entry) || VOLATILE_PATHS.includes(at)) continue;
        walk(at, entry, inode, child, here);
      }
    };
    for (const root of this.roots) {
      let inode: Inode;
      try {
        inode = k.vfs.resolveInode(k.hostCtx, k.vfs.root, root, false, null);
      } catch {
        continue;
      }
      walk(root, inode, null, '', true);
    }
  }

  /** Whether `inode` is the lower layer's entry at `path`, unchanged: the next boot recreates it. */
  private isLower(path: string, inode: Inode): boolean {
    const l = this.lower.get(path);
    return l !== undefined && l.inode === inode && l.mode === inode.mode && l.mtime === inode.mtime && l.size === inode.size;
  }

  /**
   * Writes everything that changed since the last sync. An explicit call
   * always re-examines the persisted trees; the background timer only does
   * so after the filesystem reported a change.
   */
  sync(force = true): Promise<{ written: number; removed: number }> {
    if (this.syncing) return this.syncing;
    if (force) this.dirty = true;
    this.syncing = this.doSync().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async doSync(): Promise<{ written: number; removed: number }> {
    if (!this.dirty) return { written: 0, removed: 0 };
    this.dirty = false;
    const present = new Map<string, Inode>();
    const covered = new Set<string>();
    const changed: [string, Inode][] = [];
    this.scan((path, inode, dir, name, placed) => {
      present.set(path, inode);
      // Images mounted after persistence started come back with them, if unchanged and in place.
      const image = placed && dir !== null && isImageOriginal(inode, dir, name);
      if (!image && !this.isLower(path, inode)) changed.push([path, inode]);
    }, covered);
    const put: PersistRecord[] = [];
    const next = new Map<string, Saved>();
    for (const [path, inode] of changed) {
      let kind: PersistRecord['kind'];
      if (inode instanceof MemDir) kind = 'dir';
      else if (inode instanceof MemFile) kind = 'file';
      else if (inode instanceof MemSymlink) kind = 'symlink';
      else continue; // devices, sockets and FIFOs are not persisted
      // Lazily installed files (installFiles) that were never loaded have not changed;
      // image files found here have (they moved, or their mode or time changed).
      if (inode instanceof MemFile && !inode.isLoaded && !isImageFile(inode)) continue;
      // What the kernel made for this boot only stays out, as does what it replaced.
      if (inode instanceof MemFile && inode.volatile) continue;
      const entry: Saved = { kind, mode: inode.mode & 0o7777, mtime: inode.mtime, size: inode.size };
      next.set(path, entry);
      const old = this.saved.get(path);
      if (old && old.kind === kind && old.mode === entry.mode && old.mtime === entry.mtime && old.size === entry.size) {
        continue;
      }
      const record: PersistRecord = { path, kind, mode: entry.mode, mtime: entry.mtime };
      if (inode instanceof MemFile) {
        await inode.load();
        record.data = inode.contents().slice();
      }
      if (inode instanceof MemSymlink) record.target = inode.target;
      put.push(record);
    }
    // Entries of the lower layer that are gone, unless their directory is gone or no longer one too.
    // One that a mount covers (a file bind-mounted over, as the fetch network's CA bundle) is still there.
    for (const path of this.lower.keys()) {
      if (present.has(path) || covered.has(path)) continue;
      if (!this.roots.includes(path) && !(present.get(parentOf(path)) instanceof MemDir)) continue;
      next.set(path, WHITEOUT);
      if (this.saved.get(path)?.kind !== 'whiteout') put.push({ path, kind: 'whiteout', mode: 0, mtime: 0 });
    }
    const remove: string[] = [];
    for (const path of this.saved.keys()) if (!next.has(path)) remove.push(path);
    try {
      await this.store.write(put, remove);
      this.saved = next;
    } catch (err) {
      this.dirty = true;
      this.kernel.platform.log('warn', `persistence: sync failed: ${(err as Error).message}`);
      throw err;
    }
    return { written: put.length, removed: remove.length };
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.dirty) void this.sync(false).catch(() => {});
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const DEFAULT_PERSIST_ROOTS = ['/root', '/home'];
