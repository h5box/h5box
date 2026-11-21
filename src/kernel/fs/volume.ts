// Volumes (docs/volumes.md): a memory filesystem of the box's own, kept in a
// store the embedder gives (shared/volume-store.ts) as layers (image.ts) and
// a manifest that names them, lowest first. Programs read and write memory;
// the volume writes what changed in the background, as one layer each time,
// and a mount lays the layers again with their files lazy, read when used.
//
// What is in memory is compared with what the last commit wrote ("committed"):
// the entries each directory had then (`seen`), and where each node was
// (`places`). The filesystem tells of every change (MemFs.onChange): the
// nodes changed since are "dirty". A commit takes them all at once, on the
// kernel's thread, and works out the layer: in each dirty directory, the names
// that went (whiteouts) and those that came (written whole: a directory with
// all it holds, opaque if something was at its name), its attributes; every
// name of a dirty node; every name of a node with several of them, if one is
// written; the directories on the way, kept (`k`). A file whose contents are
// still those of a layer (its source is that layer's loader) is written as a
// reference to it (`b`), whatever its name or attributes now. Then, off the
// thread's back: encode, put the layer, read it back by its digest, check that
// the manifest is still the one this mount wrote last (else another box writes
// the store: this one stops writing it), put the new manifest. Only then is
// the commit what is committed; files written and unchanged since take the
// layer's loader as their source. A commit that fails goes back to dirty.
//
// When the layers are many or mostly garbage (contents no live file refers to
// any longer), a commit writes the whole tree as one layer instead and the old
// layers go. Files are charged in full wherever their contents are kept
// (MemFs.chargeImages), against the volume's size and the box's fsBytes.

import { MS_NODEV, MS_NOSUID, MS_RELATIME, S_IFMT, S_IFSOCK } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { VolumeStore } from '../../shared/volume-store.ts';
import type { Kernel } from '../kernel.ts';
import { mountBusy } from '../sys/mount.ts';
import { BlobSource, encodeImage, openImage, type ContentPiece, type ImageEntry, type ImageReader, type OpenedImage } from './image.ts';
import { byName, checkExtents, contentPiece, imageContent, imageLoader, layEntries, nodeEntry, plainEntry } from './imagefs.ts';
import type { Inode } from './inode.ts';
import { MemDir, MemFile, MemFs, MemNode, MemSymlink, type FileContent, type FsHost } from './memfs.ts';
import type { Mount } from './vfs.ts';

export interface VolumeOptions {
  /** Names the volume: one box at a time may mount it (EBUSY). */
  key: string;
  /** Deflates the layers (default true), as a snapshot's export. */
  compress?: boolean;
  /** Bytes the volume holds at most (default a memory filesystem's); ENOSPC past it. */
  size?: number;
}

/** The clock and timer commits are scheduled by (tests give their own). */
export interface VolumeTimers {
  /** Monotonic, in ms. */
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const HOST_TIMERS: VolumeTimers = {
  now: () => performance.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface VolumeStatus {
  /** Changes not committed yet. */
  pending: boolean;
  /** The store's generation, as this mount last read or wrote it (0: nothing committed yet). */
  gen: number;
  /** When this mount last committed (ms since the epoch, the box's clock), or null. */
  committedAt: number | null;
  /** Layers in the store. */
  layers: number;
  /** The last error, until a commit succeeds; for good once another box writes the store. */
  error: string | null;
}

export interface VolumeInfo {
  path: string;
  key: string;
  gen: number;
  layers: number;
  /** Bytes of file contents in the volume (charged, read or not). */
  bytes: number;
  /** Time taken to mount, ms. */
  ms: number;
}

/** A commit comes this long after the last change, or this long after the first one not committed, whichever is sooner. */
const QUIET_MS = 1000;
const MAX_DELAY_MS = 5000;
/** After a commit failed, the next one waits as long. */
const RETRY_MS = 5000;
/** Layers at most: the commit that would add one more writes the whole tree instead. */
const MAX_LAYERS = 24;
/** Garbage over half of the contents stored makes the next commit write the whole tree, once they are this many bytes. */
const MERGE_FLOOR = 16 << 20;

const MANIFEST = 'manifest';
const LAYER = 'layer-';

interface LayerRecord {
  name: string;
  id: string;
  sha256: string;
  /** Bytes stored, and the length of its content stream. */
  stored: number;
  size: number;
}

interface Manifest {
  version: 1;
  gen: number;
  writer: string;
  layers: LayerRecord[];
}

interface Place {
  dir: MemDir;
  name: string;
}

/** What a commit writes at a name: a directory there for what is below it (`k`), one with its attributes and the changes in it, or a node with all it holds. */
interface Plan {
  inode: Inode;
  how: 'keep' | 'merge' | 'whole';
  /** Whole, a directory where something else was: opaque. */
  q?: boolean;
  /** Keep and merge: what is written below, by name; null is a whiteout. */
  c?: Map<string, Plan | null>;
}

interface Change {
  plan: Plan;
  /** The entries of the directories looked at, as the commit has them. */
  seen: Map<MemDir, Map<string, Inode>>;
  /** Files that leave the volume with it. */
  gone: Set<Inode>;
  /** The whole tree, as the only layer. */
  merge: boolean;
}

const isUint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isSocket = (inode: Inode): boolean => (inode.mode & S_IFMT) === S_IFSOCK;
/** An error's message without its errno's name. */
const detail = (err: unknown): string => String((err as Error)?.message ?? err).replace(/^E[A-Z0-9]+: /, '');

/** The volumes mounted, by kernel. */
const mounted = new WeakMap<Kernel, Set<Volume>>();
/** Keys of the volumes mounted in this JavaScript realm: a second mount of one is refused at once. */
const keysInUse = new Set<string>();

export function volumesOf(k: Kernel): Volume[] {
  return [...(mounted.get(k) ?? [])];
}

/**
 * Holds the Web Lock `name` until the release this resolves with is called,
 * waiting up to `waitMs` for it (after a reload, the previous page may not be
 * gone yet); null if another holds it. Without Web Locks (Node), there is none to hold.
 */
export async function webLock(name: string, waitMs: number): Promise<(() => void) | null> {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return () => {};
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), waitMs);
  const held = Promise.withResolvers<void>();
  const acquired = await new Promise<boolean>((resolve) => {
    locks
      .request(name, { signal: abort.signal }, () => {
        resolve(true);
        return held.promise;
      })
      .catch(() => resolve(false));
  });
  clearTimeout(timer);
  return acquired ? () => held.resolve() : null;
}

/** The manifest, checked: EIO naming what is wrong. */
function checkManifest(raw: unknown, key: string): Manifest {
  const bad = (what: string) => new KError(E.IO, `volume "${key}": the manifest is not valid: ${what}`);
  const m = raw as Manifest;
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw bad('not an object');
  if (m.version !== 1) throw bad(`version ${JSON.stringify(m.version)}`);
  if (!isUint(m.gen)) throw bad('gen');
  if (typeof m.writer !== 'string' || m.writer === '') throw bad('writer');
  if (!Array.isArray(m.layers)) throw bad('layers');
  const ids = new Set<string>();
  m.layers.forEach((l, i) => {
    const ok =
      l &&
      typeof l === 'object' &&
      typeof l.id === 'string' &&
      /^[0-9a-f]{16,64}$/.test(l.id) &&
      l.name === LAYER + l.id &&
      typeof l.sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(l.sha256) &&
      isUint(l.stored) &&
      isUint(l.size) &&
      !ids.has(l.id);
    if (!ok) throw bad(`layer ${i}`);
    ids.add(l.id);
  });
  return m;
}

/** The manifest in a Blob: EIO if it is not one. */
async function parseManifest(blob: Blob, key: string): Promise<Manifest> {
  let raw: unknown;
  try {
    raw = JSON.parse(await blob.text());
  } catch {
    throw new KError(E.IO, `volume "${key}": the manifest is not JSON`);
  }
  return checkManifest(raw, key);
}

/** A volume's memory filesystem: its last mount gone, the volume writes what is left and lets go (Volume.close). */
class VolumeFs extends MemFs {
  onRelease: () => void = () => {};

  constructor(host: FsHost) {
    super(host, 'volume');
    this.chargeImages = true;
  }

  release(): void {
    this.onRelease();
  }

  /** What a memory filesystem gives back for good. */
  releaseCharges(): void {
    super.release();
  }
}

/**
 * Mounts the volume `store` holds on the directory `path` (EINVAL for /): EBUSY while `options.key` is
 * mounted; EIO, naming what, if the store is damaged (nothing is changed then). An empty store takes a copy
 * of what is at `path` now (an image's files keep their loaders).
 */
export async function mountVolume(k: Kernel, path: string, store: VolumeStore, options: VolumeOptions, timers: VolumeTimers = HOST_TIMERS): Promise<Volume> {
  const started = performance.now();
  const { key, compress = true, size } = options;
  if (typeof key !== 'string' || key === '') throw new KError(E.INVAL, 'a volume needs a key');
  if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) throw new KError(E.INVAL, `not a size of a volume: ${size}`);
  const vfs = k.vfs;
  const at = vfs.walk(k.hostCtx, vfs.root, path, true, null).path;
  const point = at[at.length - 1].inode;
  if (at.length === 1) throw new KError(E.INVAL, 'a volume cannot be mounted on /');
  if (!point.isDir) throw new KError(E.NOTDIR, path);
  if (vfs.mountRootedAt(at)) throw new KError(E.BUSY, `something is mounted on ${path} already`);

  const busy = () => new KError(E.BUSY, `volume "${key}" is in use by another box`);
  if (keysInUse.has(key)) throw busy();
  keysInUse.add(key);
  let unlock: (() => void) | null = null;
  let vol: Volume | null = null;
  try {
    unlock = await webLock(`h5box-volume:${key}`, 3000);
    if (!unlock) throw busy();
    vol = new Volume(k, store, key, compress, timers, unlock);
    if (size !== undefined) vol.fs.capacityBytes = size;
    await vol.load(point);
    // In the store, not in the manifest: what a commit cut short left.
    const listed = new Set(vol.layerNames());
    const orphans = (await store.list().catch(() => [])).filter((n) => n.startsWith(LAYER) && !listed.has(n));
    if (orphans.length) await store.delete(orphans).catch((err) => vol!.warn(`could not remove ${orphans.length} layers no manifest names: ${detail(err)}`));
    if (vfs.mountRootedAt(at)) throw new KError(E.BUSY, `something is mounted on ${path} already`);
    vol.attach(vfs.addMount(at, { sb: vol.fs, source: `volume:${key}`, fstype: 'volume', flags: MS_NOSUID | MS_NODEV | MS_RELATIME }));
    vol.ms = performance.now() - started;
    return vol;
  } catch (err) {
    vol?.fs.releaseCharges();
    unlock?.();
    keysInUse.delete(key);
    // What the store threw (it could not be read) as the kernel reports it.
    throw err instanceof KError ? err : new KError(E.IO, `volume "${key}": ${detail(err)}`);
  }
}

export class Volume {
  readonly kernel: Kernel;
  readonly key: string;
  readonly fs: VolumeFs;
  /** Time the mount took, ms. */
  ms = 0;
  private readonly store: VolumeStore;
  private readonly compress: boolean;
  private readonly timers: VolumeTimers;
  private readonly unlock: () => void;
  /** This mount's mark in the manifests it writes. */
  private readonly writer = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  private mount: Mount | null = null;
  /** The manifest as this mount read or last wrote it; null while the store has none. */
  private manifest: Manifest | null = null;
  /** Committed: the entries of each directory, the places of each node. */
  private seen = new WeakMap<MemDir, Map<string, Inode>>();
  private places = new WeakMap<Inode, Place[]>();
  /** Committed: the bytes of a layer's content stream each file refers to, and their sum (the rest of the layers' is garbage). */
  private units = new WeakMap<Inode, number>();
  private live = 0;
  private dirty = new Set<Inode>();
  private firstDirty = 0;
  private lastChange = 0;
  private notBefore = 0;
  private timer: unknown = null;
  private committing = false;
  private queue: Promise<unknown> = Promise.resolve();
  private error: string | null = null;
  private stopped = false;
  private committedAt: number | null = null;
  private closing: Promise<void> | null = null;

  constructor(k: Kernel, store: VolumeStore, key: string, compress: boolean, timers: VolumeTimers, unlock: () => void) {
    this.kernel = k;
    this.store = store;
    this.key = key;
    this.compress = compress;
    this.timers = timers;
    this.unlock = unlock;
    this.fs = new VolumeFs(k);
    this.fs.clock = k.clock;
    this.fs.onRelease = () => void this.close();
  }

  /** Where it is mounted. */
  get path(): string {
    return this.mount?.path ?? '';
  }

  get info(): VolumeInfo {
    const s = this.status();
    return { path: this.path, key: this.key, gen: s.gen, layers: s.layers, bytes: this.fs.usedBytes, ms: this.ms };
  }

  status(): VolumeStatus {
    return {
      pending: this.dirty.size > 0 || this.committing,
      gen: this.manifest?.gen ?? 0,
      committedAt: this.committedAt,
      layers: this.manifest?.layers.length ?? 0,
      error: this.error,
    };
  }

  layerNames(): string[] {
    return this.manifest?.layers.map((l) => l.name) ?? [];
  }

  warn(message: string): void {
    this.kernel.platform.log('warn', `volume "${this.key}"${this.path ? ` on ${this.path}` : ''}: ${message}`);
  }

  // --- mounting ---------------------------------------------------------------------------

  /** Reads the manifest and lays the layers, all checked first; with none, copies what `point` holds. */
  async load(point: Inode): Promise<void> {
    const key = this.key;
    const blob = await this.store.get(MANIFEST);
    if (blob === null) {
      if (point instanceof MemDir) copyInto(this.fs, point, this.fs.root);
      // Committed: nothing. The first commit writes all of it.
      this.seen.set(this.fs.root, new Map());
      this.dirty.add(this.fs.root);
      this.firstDirty = this.lastChange = this.timers.now();
      return;
    }
    if (!(blob instanceof Blob)) throw new KError(E.IO, `volume "${key}": the store gave no Blob for the manifest`);
    const manifest = await parseManifest(blob, key);
    const opened: OpenedImage[] = [];
    const belows: ImageReader[][] = [];
    for (const [i, l] of manifest.layers.entries()) {
      const broken = (what: string) => new KError(E.IO, `volume "${key}": ${l.name} ${what}`);
      const stored = await this.store.get(l.name);
      if (!(stored instanceof Blob)) throw broken('is missing');
      if (stored.size !== l.stored) throw broken(`has ${stored.size} bytes, the manifest says ${l.stored}`);
      let o: OpenedImage;
      try {
        o = await openImage(new BlobSource(stored), { sha256: l.sha256 });
      } catch (err) {
        throw broken(`is damaged: ${detail(err)}`);
      }
      if (o.reader.id !== l.id || o.reader.size !== l.size || o.lower === null) throw broken('is not the layer the manifest names');
      const below = o.lower.map((id, j) => {
        const n = manifest.layers.findIndex((m) => m.id === id);
        if (n < 0 || n >= i || manifest.layers[n].sha256 !== o.lowerSha256![j]) throw broken(`goes over ${id}, which is not a layer before it`);
        return opened[n].reader;
      });
      try {
        checkExtents(o.root, below);
      } catch (err) {
        throw broken(`is damaged: ${detail(err)}`);
      }
      opened.push(o);
      belows.push(below);
    }
    for (const [i, o] of opened.entries()) layEntries(this.fs, this.fs.root, o.root, { reader: o.reader, below: belows[i], own: true });
    this.manifest = manifest;
    // Committed: the tree as laid; every file refers to a layer.
    const files = new Set<Inode>();
    const walk = (dir: MemDir): void => {
      const entries = new Map(dir.entries);
      this.commitDir(dir, entries);
      for (const child of entries.values()) {
        if (child instanceof MemDir) walk(child);
        else if (child instanceof MemFile && !files.has(child)) {
          files.add(child);
          this.unit(child, child.size);
        }
      }
    };
    walk(this.fs.root);
  }

  attach(mount: Mount): void {
    this.mount = mount;
    let set = mounted.get(this.kernel);
    if (!set) mounted.set(this.kernel, (set = new Set()));
    set.add(this);
    this.fs.onChange = (inode) => this.changed(inode);
    this.arm();
  }

  // --- what is committed -----------------------------------------------------------------

  /** `dir` has `entries` as committed now: the places of what came and went follow. */
  private commitDir(dir: MemDir, entries: Map<string, Inode>): void {
    const old = this.seen.get(dir);
    if (old) {
      for (const [name, inode] of old) {
        if (entries.get(name) === inode) continue;
        const left = (this.places.get(inode) ?? []).filter((p) => p.dir !== dir || p.name !== name);
        if (left.length) this.places.set(inode, left);
        else this.places.delete(inode);
      }
    }
    for (const [name, inode] of entries) {
      if (old?.get(name) === inode) continue;
      const places = this.places.get(inode);
      if (places) places.push({ dir, name });
      else this.places.set(inode, [{ dir, name }]);
    }
    this.seen.set(dir, entries);
  }

  /** `file` refers to `bytes` of a layer from now on (0: none). */
  private unit(file: Inode, bytes: number): void {
    this.live += bytes - (this.units.get(file) ?? 0);
    if (bytes > 0) this.units.set(file, bytes);
    else this.units.delete(file);
  }

  // --- changes ---------------------------------------------------------------------------

  private changed(inode: Inode): void {
    const now = this.timers.now();
    if (this.dirty.size === 0) this.firstDirty = now;
    this.dirty.add(inode);
    this.lastChange = now;
    this.arm();
  }

  /** When the next commit is due. */
  private due(): number {
    return Math.max(Math.min(this.lastChange + QUIET_MS, this.firstDirty + MAX_DELAY_MS), this.notBefore);
  }

  private arm(): void {
    if (this.timer !== null || this.stopped || this.closing || this.dirty.size === 0 || !this.mount) return;
    this.timer = this.timers.set(() => this.tick(), Math.max(0, this.due() - this.timers.now()));
  }

  private tick(): void {
    this.timer = null;
    if (this.dirty.size === 0 || this.stopped || this.closing) return;
    if (this.timers.now() < this.due()) return this.arm();
    void this.turn(() => this.commit())
      .catch(() => {})
      .finally(() => this.arm());
  }

  /** Runs `fn` after whatever runs before it: one commit at a time. */
  private turn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Commits what changed now, and resolves once it is in the store (rejects as the commit does). */
  flush(): Promise<void> {
    return this.turn(() => this.commit());
  }

  // --- a commit ----------------------------------------------------------------------------

  private async commit(): Promise<void> {
    if (this.stopped) throw new KError(E.BUSY, this.error!);
    if (this.dirty.size === 0) return;
    const batch = this.dirty;
    const first = this.firstDirty;
    this.dirty = new Set();
    this.committing = true;
    const layers = this.manifest?.layers ?? [];
    let contents = 0;
    for (const l of layers) contents += l.size;
    const merge = layers.length >= MAX_LAYERS || (contents > MERGE_FLOOR && contents - this.live > contents / 2);
    const frozen: MemFile[] = [];
    try {
      const change = merge ? this.planAll() : this.planChanges(batch);
      if (change.plan.how === 'keep' && change.plan.c!.size === 0) {
        this.adopt(change, null, []);
        return;
      }
      const { root, pieces, written } = this.serialize(change, frozen);
      const out = await encodeImage(root, pieces, {
        lower: merge ? [] : layers.map((l) => ({ id: l.id, sha256: l.sha256 })),
        compress: this.compress,
        pack: this.kernel.platform.packChunk,
      });
      const name = LAYER + out.id;
      await this.store.put(name, out.blob);
      // Read back by its digest: what is stored is this layer, and the loaders of the files written read it there.
      const blob = await this.store.get(name);
      if (!(blob instanceof Blob)) throw new KError(E.IO, `${name} is not in the store after it was put`);
      const opened = await openImage(new BlobSource(blob), { sha256: out.sha256 });
      const gen = await this.checkWriter(name);
      const record: LayerRecord = { name, id: out.id, sha256: out.sha256, stored: blob.size, size: out.size };
      const next: Manifest = { version: 1, gen: gen + 1, writer: this.writer, layers: merge ? [record] : [...layers, record] };
      await this.store.put(MANIFEST, new Blob([JSON.stringify(next)], { type: 'application/json' }));
      this.manifest = next;
      this.adopt(change, opened.reader, written);
      if (merge) {
        const old = layers.map((l) => l.name);
        await this.store.delete(old).catch((err) => this.warn(`could not remove the ${old.length} layers merged: ${detail(err)}`));
      }
    } catch (err) {
      // Not committed: it all goes in the next one.
      this.firstDirty = this.dirty.size > 0 ? Math.min(first, this.firstDirty) : first;
      for (const inode of batch) this.dirty.add(inode);
      if (!this.stopped) {
        this.notBefore = this.timers.now() + RETRY_MS;
        this.error = `commit failed: ${detail(err)}`;
        this.warn(this.error);
      }
      throw err instanceof KError ? err : new KError(E.IO, `volume "${this.key}": ${this.error}`);
    } finally {
      this.committing = false;
      // What only this commit held of the files written is given back (as a snapshot's export does).
      for (const f of frozen) f.unshare();
      this.fs.charge(-this.fs.retained, true);
      this.fs.retained = 0;
    }
  }

  /**
   * The store's manifest must still be the one this mount read or wrote last, or one this mount put that the
   * store reported as failed and kept all the same (its layer goes at the next mount; this commit holds all
   * it held): otherwise another box writes the store, and this one stops. Resolves with its generation.
   */
  private async checkWriter(layer: string): Promise<number> {
    const blob = await this.store.get(MANIFEST);
    const expected = this.manifest;
    const found = blob === null ? null : await parseManifest(blob, this.key).catch(() => 'not valid' as const);
    if (found === null) {
      if (expected === null) return 0;
    } else if (found !== 'not valid' && (found.writer === this.writer || (found.gen === expected?.gen && found.writer === expected.writer))) {
      return found.gen;
    }
    const what = (m: Manifest | null | 'not valid') => (m === null ? 'none' : m === 'not valid' ? 'not valid' : `generation ${m.gen}`);
    this.stopped = true;
    this.error = `another box writes the store (its manifest is ${what(found)}, this box last saw ${what(expected)}): this one no longer writes it`;
    this.warn(this.error);
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    await this.store.delete([layer]).catch(() => {});
    throw new KError(E.BUSY, this.error);
  }

  /** The commit is in the store: it is what is committed now; files written and unchanged since read their contents from `reader`. */
  private adopt(change: Change, reader: ImageReader | null, written: [MemFile, FileContent, number][]): void {
    if (change.merge) {
      this.seen = new WeakMap();
      this.places = new WeakMap();
      this.units = new WeakMap();
      this.live = 0;
    }
    for (const [dir, entries] of change.seen) this.commitDir(dir, entries);
    for (const f of change.gone) this.unit(f, 0);
    for (const [f, c, offset] of written) {
      this.unit(f, c.size);
      const now = f.peek();
      if (c.size > 0 && now.data === c.data && now.size === c.size && now.source === c.source) f.markSource(imageLoader(reader!, offset, c.size));
    }
    this.error = null;
    this.notBefore = 0;
    if (reader) this.committedAt = this.kernel.clock.now();
  }

  /** The whole tree, written as the only layer. */
  private planAll(): Change {
    const seen = new Map<MemDir, Map<string, Inode>>();
    const walk = (dir: MemDir): void => {
      seen.set(dir, new Map(dir.entries));
      for (const child of dir.entries.values()) if (child instanceof MemDir) walk(child);
    };
    walk(this.fs.root);
    return { plan: { inode: this.fs.root, how: 'whole' }, seen, gone: new Set(), merge: true };
  }

  /** What changed since the last commit (`batch`: the nodes changed), as a layer over those stored. */
  private planChanges(batch: Set<Inode>): Change {
    const root = this.fs.root;
    const seen = new Map<MemDir, Map<string, Inode>>();
    /** Places nodes came to, in the directories looked at. */
    const came = new Map<Inode, Place[]>();
    const diffs: { dir: MemDir; old: Map<string, Inode>; now: Map<string, Inode> }[] = [];
    for (const dir of batch) {
      // A directory made since is written whole where it is.
      const old = dir instanceof MemDir ? this.seen.get(dir) : undefined;
      if (!(dir instanceof MemDir) || !old) continue;
      const now = new Map(dir.entries);
      seen.set(dir, now);
      diffs.push({ dir, old, now });
      for (const [name, inode] of now) {
        if (old.get(name) === inode) continue;
        const places = came.get(inode);
        if (places) places.push({ dir, name });
        else came.set(inode, [{ dir, name }]);
      }
    }
    /** Where `inode` is now: its committed places that still hold it, and those it came to. */
    const placesNow = (inode: Inode): Place[] => [
      ...(this.places.get(inode) ?? []).filter((p) => p.dir.entries.get(p.name) === inode),
      ...(came.get(inode) ?? []),
    ];
    /** The way from the root down to `dir`, all of it as committed; null if `dir` is gone or under something written whole. */
    const route = (dir: MemDir): Place[] | null => {
      const steps: Place[] = [];
      for (let d = dir; d !== root; ) {
        const p = (this.places.get(d) ?? []).find((p) => p.dir.entries.get(p.name) === d);
        if (!p || steps.length > 4096) return null;
        steps.push(p);
        d = p.dir;
      }
      return steps.reverse();
    };
    const top: Plan = { inode: root, how: 'keep', c: new Map() };
    const planAt = (steps: Place[]): Plan => {
      let p = top;
      for (const { dir, name } of steps) {
        let next = p.c!.get(name);
        if (!next) p.c!.set(name, (next = { inode: dir.entries.get(name)!, how: 'keep', c: new Map() }));
        p = next;
      }
      return p;
    };
    /** Nodes written whole, and those of them with several names (all their names go in). */
    const inWhole = new Set<Inode>();
    const linked = new Set<Inode>();
    const whole = (inode: Inode): void => {
      inWhole.add(inode);
      if (inode instanceof MemDir) {
        seen.set(inode, new Map(inode.entries));
        for (const child of inode.entries.values()) whole(child);
      } else if (inode.nlink > 1) linked.add(inode);
    };

    for (const { dir, old, now } of diffs) {
      const steps = route(dir);
      if (!steps) continue;
      const p = planAt(steps);
      p.how = 'merge';
      for (const name of old.keys()) if (!now.has(name)) p.c!.set(name, null);
      for (const [name, inode] of now) {
        if (old.get(name) === inode) continue;
        if (isSocket(inode)) {
          if (old.has(name)) p.c!.set(name, null);
          continue;
        }
        p.c!.set(name, { inode, how: 'whole', q: inode instanceof MemDir && old.has(name) });
        whole(inode);
      }
    }
    /** Every name of `inode` (not a directory) that is not written yet. */
    const everywhere = (inode: Inode): void => {
      for (const { dir, name } of placesNow(inode)) {
        const steps = route(dir);
        if (!steps) continue;
        const p = planAt(steps);
        if (p.c!.has(name)) continue;
        p.c!.set(name, { inode, how: 'whole' });
        whole(inode);
      }
    };
    for (const inode of batch) if (!(inode instanceof MemDir) && !isSocket(inode)) everywhere(inode);
    for (const inode of linked) everywhere(inode);

    const gone = new Set<Inode>();
    for (const { old, now } of diffs) {
      for (const [name, inode] of old) {
        if (now.get(name) !== inode && this.units.has(inode) && !inWhole.has(inode) && placesNow(inode).length === 0) gone.add(inode);
      }
    }
    return { plan: top, seen, gone, merge: false };
  }

  /** The layer's tree and content stream; files whose contents are written are frozen into `frozen`. */
  private serialize(change: Change, frozen: MemFile[]): { root: ImageEntry; pieces: ContentPiece[]; written: [MemFile, FileContent, number][] } {
    const lower = new Map(change.merge ? [] : (this.manifest?.layers ?? []).map((l, i) => [l.id, i]));
    const keys = new Map<Inode, number>();
    const pieces: ContentPiece[] = [];
    const written: [MemFile, FileContent, number][] = [];
    let size = 0;
    const each = (inode: Inode, e: ImageEntry): void => {
      if (!(inode instanceof MemFile)) return;
      const now = inode.peek();
      e.s = now.size;
      const at = imageContent(now.source);
      const b = at ? lower.get(at.id) : undefined;
      if (b !== undefined) {
        e.b = b;
        e.o = at!.offset;
        return;
      }
      // Shared until the commit is done: a change meanwhile copies the file first (MemFile.freeze).
      const c = inode.freeze();
      frozen.push(inode);
      e.o = size;
      size += c.size;
      pieces.push(contentPiece(c));
      written.push([inode, c, e.o]);
    };
    const emit = (name: string, p: Plan | null): ImageEntry | null => {
      if (p === null) return { n: name, w: 1 } as ImageEntry;
      if (p.how === 'whole') {
        const e = plainEntry(name, p.inode, keys, each);
        if (e && p.q) e.q = 1;
        return e;
      }
      const e = nodeEntry(name, p.inode)!;
      if (p.how === 'keep') e.k = 1;
      e.c = [...p.c!].sort(byName).flatMap(([n, child]) => emit(n, child) ?? []);
      return e;
    };
    return { root: emit('', change.plan)!, pieces, written };
  }

  // --- unmounting ----------------------------------------------------------------------------

  /**
   * Commits what is left, then unmounts: EBUSY while something in the box uses it (or `inUse` says so); a
   * commit that fails fails it, and the volume stays (one that another box writes goes all the same).
   */
  async unmount(inUse: (m: Mount) => boolean = () => false): Promise<void> {
    const m = this.mount;
    if (!m || this.closing) throw new KError(E.INVAL, `volume "${this.key}" is not mounted`);
    if (inUse(m) || mountBusy(this.kernel, m)) throw new KError(E.BUSY, `${m.path} is in use`);
    if (!this.stopped) await this.flush();
    if (inUse(m) || mountBusy(this.kernel, m)) throw new KError(E.BUSY, `${m.path} is in use`);
    this.kernel.vfs.removeMount(m);
    await this.close();
  }

  /** Commits what is left (a failure is logged), stops, and lets go of the key and of what the volume was charged. */
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      if (this.timer !== null) this.timers.clear(this.timer);
      this.timer = null;
      if (!this.stopped) await this.turn(() => this.commit()).catch((err) => this.warn(`not written: ${detail(err)}`));
      this.fs.onChange = null;
      mounted.get(this.kernel)?.delete(this);
      this.unlock();
      keysInUse.delete(this.key);
      this.fs.releaseCharges();
    })());
  }
}

/** Copies what `from` holds into `to` (a volume's root), its attributes too: an image's files keep their loaders. */
function copyInto(fs: MemFs, from: MemDir, to: MemDir): void {
  const copies = new Map<Inode, Inode>();
  const attributes = (copy: Inode, inode: Inode): void => {
    copy.mode = inode.mode;
    copy.uid = inode.uid;
    copy.gid = inode.gid;
    copy.atime = inode.atime;
    copy.mtime = inode.mtime;
    copy.ctime = inode.ctime;
  };
  const fill = (src: MemDir, dst: MemDir): void => {
    for (const [name, inode] of src.entries) {
      let copy = copies.get(inode);
      if (copy) {
        dst.entries.set(name, copy);
        copy.nlink++;
        continue;
      }
      if (inode instanceof MemDir) copy = new MemDir(fs, inode.mode);
      else if (inode instanceof MemFile) {
        const file = new MemFile(fs, inode.mode);
        const c = inode.peek();
        const bytes = c.data?.slice(0, c.size);
        if (c.size > 0) file.setLazy(c.size, bytes ? () => bytes : (c.source as () => Uint8Array | Promise<Uint8Array>));
        copy = file;
      } else if (inode instanceof MemSymlink) copy = new MemSymlink(fs, inode.target);
      else if (inode instanceof MemNode && !isSocket(inode)) copy = new MemNode(fs, inode.mode, inode.rdev);
      else continue;
      copies.set(inode, copy);
      attributes(copy, inode);
      dst.entries.set(name, copy);
      copy.dentry = { dir: dst, name };
      fs.chargeNode(copy, true);
      if (copy instanceof MemFile) copy.settle();
      if (copy instanceof MemDir) {
        dst.nlink++;
        fill(inode as MemDir, copy);
      }
    }
  };
  attributes(to, from);
  fill(from, to);
}
