// Persistence: keeps chosen directory trees (by default the home directories)
// across page reloads.
//
// The filesystem itself lives in memory. Persistence periodically compares
// the persisted trees with what was last saved and writes the differences to
// a store (IndexedDB in a browser). On boot, the saved files are restored on
// top of the fresh system image.

import { E, KError } from '../shared/errno.ts';
import { isImageFile, isImageOriginal } from './fs/imagefs.ts';
import type { Inode } from './fs/inode.ts';
import { MemDir, MemFile, MemSymlink } from './fs/memfs.ts';
import type { Kernel } from './kernel.ts';

export interface PersistRecord {
  path: string;
  kind: 'dir' | 'file' | 'symlink';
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

interface Saved {
  kind: PersistRecord['kind'];
  mode: number;
  mtime: number;
  size: number;
}

export class Persistence {
  private readonly kernel: Kernel;
  private readonly store: PersistStore;
  private readonly roots: string[];
  private saved = new Map<string, Saved>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private dirty = true;
  private syncing: Promise<{ written: number; removed: number }> | null = null;

  constructor(kernel: Kernel, store: PersistStore, roots: string[]) {
    this.kernel = kernel;
    this.store = store;
    this.roots = roots.map((r) => (r.length > 1 && r.endsWith('/') ? r.slice(0, -1) : r));
    kernel.rootfs.onChange = () => {
      this.dirty = true;
    };
  }

  /** Recreates saved files on top of the current filesystem. */
  async restore(): Promise<number> {
    const records = await this.store.load();
    // Parents before children.
    records.sort((a, b) => a.path.length - b.path.length);
    const k = this.kernel;
    for (const r of records) {
      try {
        if (r.kind === 'dir') {
          k.mkdirp(r.path, r.mode & 0o7777);
          k.chmodPath(r.path, r.mode & 0o7777);
        } else if (r.kind === 'file') {
          k.writeFile(r.path, r.data ?? new Uint8Array(0), r.mode & 0o7777);
        } else {
          this.removeIfPresent(r.path);
          k.symlink(r.target ?? '', r.path);
        }
        const inode = k.vfs.resolveInode(k.hostCtx, k.vfs.root, r.path, false, null);
        inode.mtime = r.mtime;
        this.saved.set(r.path, { kind: r.kind, mode: inode.mode & 0o7777, mtime: r.mtime, size: inode.size });
      } catch (err) {
        k.platform.log('warn', `persistence: could not restore ${r.path}: ${(err as Error).message}`);
      }
    }
    this.dirty = true;
    return records.length;
  }

  private removeIfPresent(path: string): void {
    const k = this.kernel;
    try {
      k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, path, null);
    } catch (err) {
      if (!(err instanceof KError) || err.errno !== E.NOENT) throw err;
    }
  }

  private walk(path: string, inode: Inode, out: Map<string, Inode>, record = true): void {
    if (record) out.set(path, inode);
    if (!(inode instanceof MemDir)) return;
    for (const [name, child] of inode.entries) {
      // Stay on this filesystem: mounted trees (/proc, /dev) are not persisted.
      if (this.kernel.vfs.isMountPoint(child)) continue;
      // Unchanged entries of the system image come back with it at the next boot.
      this.walk(path === '/' ? `/${name}` : `${path}/${name}`, child, out, !isImageOriginal(child, inode, name));
    }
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
    const k = this.kernel;
    const current = new Map<string, Inode>();
    for (const root of this.roots) {
      let inode: Inode;
      try {
        inode = k.vfs.resolveInode(k.hostCtx, k.vfs.root, root, false, null);
      } catch {
        continue;
      }
      this.walk(root, inode, current);
    }
    const put: PersistRecord[] = [];
    const next = new Map<string, Saved>();
    for (const [path, inode] of current) {
      let kind: PersistRecord['kind'];
      if (inode instanceof MemDir) kind = 'dir';
      else if (inode instanceof MemFile) kind = 'file';
      else if (inode instanceof MemSymlink) kind = 'symlink';
      else continue; // devices, sockets and FIFOs are not persisted
      // Lazily installed files (installFiles) that were never loaded have not changed;
      // image files found here have (they moved, or their mode or time changed).
      if (inode instanceof MemFile && !inode.isLoaded && !isImageFile(inode)) continue;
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
    const remove: string[] = [];
    for (const path of this.saved.keys()) if (!next.has(path)) remove.push(path);
    try {
      await this.store.write(put, remove);
      this.saved = next;
    } catch (err) {
      this.dirty = true;
      k.platform.log('warn', `persistence: sync failed: ${(err as Error).message}`);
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
