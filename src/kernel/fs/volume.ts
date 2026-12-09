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
// reference to it (`b`), whatever its name or attributes now; one changed
// since in some blocks (MemFile.changes), as those blocks and references to
// the rest (`x`). Then, off the thread's back: encode, put the layer, read it
// back by its digest, check that the manifest is still the one this mount
// wrote last (else another box writes the store: this one stops writing it),
// put the new manifest. Only then is the commit what is committed; files
// written and unchanged since take the layer's loader as their source. A
// commit that fails goes back to dirty.
//
// The newest layers, while they are small next to what a commit writes, are
// merged into its layer (keep(), compose()): each layer holds more than all
// those above it, so they are few, and those below are never written again.
// When the layers are mostly garbage (contents no live file refers to any
// longer), a commit writes the whole tree as one layer instead. Either way the
// layers merged go, and files whose contents were there read them from the new
// one. Files are charged in full wherever their contents are kept
// (MemFs.chargeImages), against the volume's size; the box's fsBytes counts
// what is in memory, and what is stored goes when it is short (VolumeFs).
//
// A volume is mounted on its own (mountVolume), or keeps a directory mount's
// local subdirectories (openVolume(), attached to that mount: extfs.ts,
// LocalDirs.kept), whose unmount commits it first (service.ts).

import { MS_NODEV, MS_NOSUID, MS_RELATIME, S_IFDIR, S_IFMT, S_IFREG, S_IFSOCK } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { VolumeStore } from '../../shared/volume-store.ts';
import type { Kernel } from '../kernel.ts';
import { mountBusy } from '../sys/mount.ts';
import { BlobSource, checkImageTree, encodeImage, openImage, type ContentPiece, type ImageEntry, type ImageReader, type OpenedImage } from './image.ts';
import { byName, checkExtents, contentPiece, entryExtents, imageExtents, imageLoader, layEntries, nodeEntry, plainEntry, type Extent } from './imagefs.ts';
import type { Inode, StatFs } from './inode.ts';
import { MEMFS_CAPACITY, MemDir, MemFile, MemFs, MemNode, MemSymlink, type FileContent, type FsHost } from './memfs.ts';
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

/** A commit comes this long after the last change, or this long after the first one not committed, whichever is sooner. */
const QUIET_MS = 1000;
const MAX_DELAY_MS = 5000;
/** After a commit failed, the next one waits as long. */
const RETRY_MS = 5000;
/** Layers at most: the commit that would add one more writes the whole tree instead. */
const MAX_LAYERS = 24;
/** Garbage over half of the contents stored makes the next commit write the whole tree, once they are this many bytes. */
const MERGE_FLOOR = 16 << 20;
/**
 * What a commit takes its layer to hold when it weighs it against those stored (Volume.keep): this much for a
 * layer at the least (so that small ones are merged), and for an entry of its index.
 */
const LAYER_BYTES = 4096;
const ENTRY_BYTES = 64;
/** A file changed is written in blocks of this many bytes, those changed; the rest refers to where it was (MemFs.changeBlock). */
const BLOCK = 64 << 10;

const MANIFEST = 'manifest';
const LAYER = 'layer-';
/** The manifest's version: 2 since files may be written in parts (ImageEntry.x); 1 is read. */
const VERSION = 2;
/** Upper bounds on a volume manifest accepted from a store (K16). */
const MAX_MANIFEST_BYTES = 1 << 20;
const MAX_MANIFEST_LAYERS = 256;

interface LayerRecord {
  name: string;
  id: string;
  sha256: string;
  /** Bytes stored, and the length of its content stream. */
  stored: number;
  size: number;
}

interface Manifest {
  version: 1 | 2;
  gen: number;
  writer: string;
  layers: LayerRecord[];
}

/** Contents as a commit has them: bytes in a layer, or bytes it writes. */
type Part = Extent | { bytes: ContentPiece; size: number };

/** An entry as a commit makes it: a file's contents are parts, wherever they are (place() puts them in the layer). */
type Draft = Omit<ImageEntry, 'c' | 'o' | 'b' | 'x'> & { c?: Draft[]; p?: Part[] };

/** Where a part went: into the layer written (`b` undefined), or nowhere, being in lower[b]. */
interface Placed {
  b?: number;
  offset: number;
  size: number;
}

/** A file whose contents a commit writes (some of them): its entry, and what it noted of its changes before (MemFile.track). */
interface Written {
  file: MemFile;
  entry: Draft;
  was: ReturnType<MemFile['track']>;
}

/** A commit in the store: its layer, what it went over, where the parts went, and files whose contents moved into it. */
interface Landed {
  reader: ImageReader;
  lower: ImageReader[];
  mark: object;
  written: Written[];
  at: Map<Draft, Placed[]>;
  copied: Map<string, number>;
  merged: Set<ImageReader>;
  moving: Map<unknown, MemFile[]>;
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
/** Remote serveStore() (older page, or embedder store without putIf) rejects putIf with this TypeError. */
const isNoPutIf = (err: unknown): boolean => (err as { name?: unknown; message?: unknown } | null)?.name === 'TypeError' && (err as { message?: unknown })?.message === 'no store call putIf';
/** An error's message without its errno's name; with the error's own name where it has one (a store's QuotaExceededError). */
const detail = (err: unknown): string => {
  const named = err instanceof Error && !(err instanceof KError) && err.name !== 'Error' ? `${err.name}: ` : '';
  return named + String((err as Error)?.message ?? err).replace(/^E[A-Z0-9]+: /, '');
};

/** The volumes mounted, by kernel. */
const mounted = new WeakMap<Kernel, Set<Volume>>();
/** Keys of the volumes mounted in this JavaScript realm: a second mount of one is refused at once. */
const keysInUse = new Set<string>();

export function volumesOf(k: Kernel): Volume[] {
  return [...(mounted.get(k) ?? [])];
}

/** Who hears, by kernel, whether a volume has changes not committed (KernelService.watchVolumes), and what it heard last. */
const pendingWatch = new WeakMap<Kernel, { tell: (pending: boolean) => void; told: boolean }>();

/** Tells `tell` whether any volume of `k` has changes not committed (status().pending): now, and each time that changes. */
export function watchPending(k: Kernel, tell: (pending: boolean) => void): void {
  const w = { tell, told: false };
  pendingWatch.set(k, w);
  tell(false);
  notePending(k);
}

function notePending(k: Kernel): void {
  const w = pendingWatch.get(k);
  if (!w) return;
  const pending = volumesOf(k).some((v) => v.status().pending);
  if (pending !== w.told) w.tell((w.told = pending));
}

/**
 * Holds the Web Lock `name` until the release this resolves with is called,
 * waiting up to `waitMs` for it (after a reload, the previous page may not be
 * gone yet); null if another holds it. Without Web Locks (Node), there is none to hold.
 */
async function webLock(name: string, waitMs: number): Promise<(() => void) | null> {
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
  if (m.version !== 1 && m.version !== VERSION) throw bad(`version ${JSON.stringify(m.version)}`);
  if (!isUint(m.gen)) throw bad('gen');
  if (typeof m.writer !== 'string' || m.writer === '') throw bad('writer');
  if (!Array.isArray(m.layers) || m.layers.length > MAX_MANIFEST_LAYERS) throw bad('layers');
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

/** The manifest in raw UTF-8 bytes: EIO if it is not one. */
function parseManifestBytes(bytes: Uint8Array, key: string): Manifest {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw new KError(E.IO, `volume "${key}": the manifest is too large`);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new KError(E.IO, `volume "${key}": the manifest is not JSON`);
  }
  return checkManifest(raw, key);
}

/** The manifest in a Blob: EIO if it is not one. */
async function parseManifest(blob: Blob, key: string): Promise<Manifest> {
  if (blob.size > MAX_MANIFEST_BYTES) throw new KError(E.IO, `volume "${key}": the manifest is too large`);
  return parseManifestBytes(new Uint8Array(await blob.arrayBuffer()), key);
}

/**
 * A volume's memory filesystem: its last mount gone, the volume writes what is left and lets go (Volume.close).
 * The box's quota counts what of it is in memory; when the quota is short, files stored and unchanged since
 * let go of their contents (MemFile.drop), those used longest ago first, and load them again when used.
 */
class VolumeFs extends MemFs {
  onRelease: () => void = () => {};

  constructor(host: FsHost) {
    super(host, 'volume');
    this.chargeImages = true;
    this.changeBlock = BLOCK;
    this.reclaiming(true);
  }

  /** Its size is its own (the box's quota counts only what is in memory): set when it was mounted with one. */
  sized(): boolean {
    return this.capacityBytes !== MEMFS_CAPACITY;
  }

  /** Its own size and what its files hold, wherever they are: the box's quota counts only what is in memory. */
  statfs(): StatFs {
    const free = Math.max(0, Math.floor((this.capacityBytes - this.usedBytes) / 4096));
    return { ...super.statfs(), blocks: Math.ceil(this.capacityBytes / 4096), bfree: free, bavail: free };
  }

  release(): void {
    this.onRelease();
  }

  /** What a memory filesystem gives back for good. */
  releaseCharges(): void {
    super.release();
    this.reclaiming(false);
  }
}

/**
 * Mounts the volume `store` holds on the directory `path` (EINVAL for /): EBUSY while `options.key` is
 * mounted; EIO, naming what, if the store is damaged (nothing is changed then). An empty store takes a copy
 * of what is at `path` now (an image's files keep their loaders).
 */
export async function mountVolume(k: Kernel, path: string, store: VolumeStore, options: VolumeOptions, timers: VolumeTimers = HOST_TIMERS): Promise<Volume> {
  const vfs = k.vfs;
  const at = vfs.walk(k.hostCtx, vfs.root, path, true, null).path;
  const point = at[at.length - 1].inode;
  if (at.length === 1) throw new KError(E.INVAL, 'a volume cannot be mounted on /');
  if (!point.isDir) throw new KError(E.NOTDIR, path);
  if (vfs.mountRootedAt(at)) throw new KError(E.BUSY, `something is mounted on ${path} already`);
  const vol = await openVolume(k, store, options, timers, point);
  try {
    if (vfs.mountRootedAt(at)) throw new KError(E.BUSY, `something is mounted on ${path} already`);
    vol.attach(vfs.addMount(at, { sb: vol.fs, source: `volume:${vol.key}`, fstype: 'volume', flags: MS_NOSUID | MS_NODEV | MS_RELATIME }));
    return vol;
  } catch (err) {
    vol.discard();
    throw err;
  }
}

/**
 * Opens the volume `store` holds, laid in a memory filesystem of its own (Volume.fs), which it writes to the
 * store once it is attach()ed to a mount (its own, or that of the storage whose `local` directories it keeps:
 * extfs.ts): EBUSY while `options.key` is open; EIO, naming what, if the store is damaged (nothing is changed
 * then). An empty store takes a copy of what `point` holds, if given (an image's files keep their loaders).
 */
export async function openVolume(k: Kernel, store: VolumeStore, options: VolumeOptions, timers: VolumeTimers = HOST_TIMERS, point: Inode | null = null): Promise<Volume> {
  const { key, compress = true, size } = options;
  if (typeof key !== 'string' || key === '') throw new KError(E.INVAL, 'a volume needs a key');
  if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) throw new KError(E.INVAL, `not a size of a volume: ${size}`);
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
    // Do not sweep unlisted layers at mount (K17): another writer may have a commit in flight whose layer is
    // not in the manifest yet. Orphans are collected on commit after a conditional manifest swap succeeds.
    return vol;
  } catch (err) {
    if (vol) vol.discard();
    else {
      unlock?.();
      keysInUse.delete(key);
    }
    // What the store threw (it could not be read) as the kernel reports it.
    throw err instanceof KError ? err : new KError(E.IO, `volume "${key}": ${detail(err)}`);
  }
}

export class Volume {
  readonly kernel: Kernel;
  readonly key: string;
  readonly fs: VolumeFs;
  private readonly ended = Promise.withResolvers<void>();
  /** Resolves once the volume has let go of its store (close()). */
  readonly closed = this.ended.promise;
  private readonly store: VolumeStore;
  private readonly compress: boolean;
  private readonly timers: VolumeTimers;
  private readonly unlock: () => void;
  /** This mount's mark in the manifests it writes. */
  private readonly writer = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
  private mount: Mount | null = null;
  /** The manifest as this mount read or last wrote it; null while the store has none. */
  private manifest: Manifest | null = null;
  /** What reads each layer of the manifest, by id. */
  private readonly readers = new Map<string, ImageReader>();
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
  /** Set once a remote portStore reports its underlying store does not implement putIf. */
  private noPutIf = false;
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
    // Changes count from the start; commits come once it is mounted (attach()).
    this.fs.onChange = (inode) => this.changed(inode);
  }

  /** Where it is mounted. */
  get path(): string {
    return this.mount?.path ?? '';
  }

  /** The mount it is attached to: of its own filesystem, or of the storage whose `local` directories it keeps (extfs.ts). */
  get mounted(): Mount | null {
    return this.mount;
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

  /** Reads the manifest and lays the layers, all checked first; with none, copies what `point` holds, if any. */
  async load(point: Inode | null): Promise<void> {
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
    for (const [i, o] of opened.entries()) {
      layEntries(this.fs, this.fs.root, o.root, { reader: o.reader, below: belows[i], own: true });
      this.readers.set(o.reader.id, o.reader);
    }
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
    notePending(this.kernel);
    this.arm();
  }

  /** Lets go of the volume, opened and never mounted (or its mount failed), and of its key: nothing is committed. */
  discard(): void {
    this.closing = Promise.resolve();
    this.fs.onChange = null;
    this.fs.onRelease = () => {};
    this.fs.releaseCharges();
    this.unlock();
    keysInUse.delete(this.key);
    this.ended.resolve();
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
    const was = this.dirty.size > 0 || this.committing;
    if (this.dirty.size === 0) this.firstDirty = now;
    this.dirty.add(inode);
    this.lastChange = now;
    if (!was && this.mount) notePending(this.kernel);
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

  /** Commits what is left before it is unmounted, unless another box writes the store (then nothing more is). */
  settle(): Promise<void> {
    return this.stopped ? Promise.resolve() : this.flush();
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
    const mark = {};
    const written: Written[] = [];
    const frozen: MemFile[] = [];
    let storedLayer: string | null = null;
    let manifestTried = false;
    try {
      const keep = this.keep(layers, batch);
      const change = keep === 0 ? this.planAll() : this.planChanges(batch);
      if (change.plan.how === 'keep' && change.plan.c!.size === 0) {
        this.adopt(change, null);
        return;
      }
      let draft = this.serialize(change, mark, written, frozen);
      const kept = layers.slice(0, keep);
      const lower = kept.map((l) => this.readers.get(l.id)!);
      const merged = new Set(layers.slice(keep).map((l) => this.readers.get(l.id)!));
      // Taken now, as the tree is: files changed while the layer is written keep what they changed from in `moving`.
      const moving = this.moving(merged);
      // The newest layers and this change, as one layer over those kept.
      if (keep > 0) for (const l of layers.slice(keep).reverse()) draft = compose(await this.draftOf(l), draft);
      const { root, pieces, at, copied, size } = place(draft, lower, [...moving.keys()].flatMap((from) => imageExtents(from)!));
      // Check the index and lower extents before encoding or storing the layer (K15).
      checkImageTree(root, size, lower.length);
      checkExtents(root, lower);
      const out = await encodeImage(root, pieces, {
        lower: kept.map((l) => ({ id: l.id, sha256: l.sha256 })),
        compress: this.compress,
        pack: this.kernel.platform.packChunk,
      });
      if (out.size !== size) checkImageTree(root, out.size, lower.length);
      const name = LAYER + out.id;
      await this.store.put(name, out.blob);
      storedLayer = name;
      // Read back by its digest: what is stored is this layer, and the loaders of the files written read it there.
      const blob = await this.store.get(name);
      let opened: OpenedImage;
      try {
        if (!(blob instanceof Blob)) throw new KError(E.IO, `${name} is not in the store after it was put`);
        opened = await openImage(new BlobSource(blob), { sha256: out.sha256 });
      } catch (err) {
        // Another writer may have won CAS and swept this uncommitted layer between put() and read-back.
        await this.checkWriter(name).catch((e) => {
          if (this.stopped) throw e;
        });
        throw err;
      }
      const { found, expectedBlob } = await this.checkWriter(name);
      const gen = found?.gen ?? 0;
      const record: LayerRecord = { name, id: out.id, sha256: out.sha256, stored: blob.size, size: out.size };
      const next: Manifest = { version: VERSION, gen: gen + 1, writer: this.writer, layers: [...kept, record] };
      const nextBlob = new Blob([JSON.stringify(next)], { type: 'application/json' });
      // List layers BEFORE the conditional manifest swap (K17): any layer listed here that is not in `next` can
      // only belong to a prior crash or a competing commit over the old manifest (whose CAS fails once ours wins).
      const canCas = typeof this.store.putIf === 'function' && !this.noPutIf;
      const before = canCas ? await this.store.list().catch(() => null) : null;
      manifestTried = true;
      let casUsed = false;
      if (canCas) {
        let swapped: boolean | undefined;
        try {
          swapped = await this.store.putIf!(MANIFEST, nextBlob, expectedBlob);
          casUsed = true;
        } catch (err) {
          if (isNoPutIf(err)) this.noPutIf = true;
          else throw err;
        }
        if (casUsed) {
          if (typeof swapped !== 'boolean') throw new KError(E.IO, `volume "${this.key}": store.putIf did not return a boolean`);
          if (!swapped) await this.stopOnConflict(name);
        }
      }
      if (!casUsed) await this.store.put(MANIFEST, nextBlob);
      storedLayer = null;
      this.manifest = next;
      this.adopt(change, { reader: opened.reader, lower, mark, written, at, copied, merged, moving });
      const keepNames = new Set(next.layers.map((l) => l.name));
      const old = new Set<string>();
      for (const l of [...layers, ...(found?.layers ?? [])]) if (!keepNames.has(l.name)) old.add(l.name);
      if (casUsed && before) {
        for (const n of before) if (n.startsWith(LAYER) && !keepNames.has(n)) old.add(n);
      }
      if (old.size > 0) {
        const remove = [...old];
        await this.store.delete(remove).catch((err) => this.warn(`could not remove the ${remove.length} layers no longer named: ${detail(err)}`));
      }
    } catch (err) {
      // Remove a layer already stored if this commit failed before the manifest took it (K15).
      if (storedLayer !== null && !this.stopped) await this.cleanupLayer(storedLayer, manifestTried);
      // Not committed: it all goes in the next one, the changes of files as noted before.
      for (const w of written) w.file.untrack(mark, w.was);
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
      notePending(this.kernel);
      // What only this commit held of the files written is given back (as a snapshot's export does).
      for (const f of frozen) f.unshare();
      this.fs.charge(-this.fs.retained, true);
      this.fs.retained = 0;
    }
  }

  /**
   * The store's manifest must still be the one this mount read or wrote last, or one this mount put that the
   * store reported as failed and kept all the same (its layer goes at the next commit; this commit holds all
   * it held): otherwise another box writes the store, and this one stops. Resolves with the manifest found and
   * an immutable in-memory Blob of its exact bytes for putIf().
   */
  private async checkWriter(layer: string): Promise<{ found: Manifest | null; expectedBlob: Blob | null }> {
    const blob = await this.store.get(MANIFEST);
    const expected = this.manifest;
    let raw: ArrayBuffer | null = null;
    let found: Manifest | null | 'not valid' = null;
    if (blob !== null) {
      if (!(blob instanceof Blob)) found = 'not valid';
      else {
        raw = await blob.arrayBuffer();
        try {
          found = parseManifestBytes(new Uint8Array(raw), this.key);
        } catch {
          found = 'not valid';
        }
      }
    }
    if (found === null) {
      if (expected === null) return { found: null, expectedBlob: null };
    } else if (found !== 'not valid' && (found.writer === this.writer || (found.gen === expected?.gen && found.writer === expected.writer))) {
      return { found, expectedBlob: new Blob([raw!], { type: 'application/json' }) };
    }
    return this.stopOnConflict(layer, found);
  }

  /** Another writer owns the store now: stop writing, delete this commit's layer, and throw EBUSY. */
  private async stopOnConflict(layer: string, found?: Manifest | null | 'not valid' | 'unknown'): Promise<never> {
    if (found === undefined) {
      const blob = await this.store.get(MANIFEST).catch(() => undefined);
      if (blob === undefined) found = 'unknown';
      else if (blob === null) found = null;
      else if (!(blob instanceof Blob)) found = 'not valid';
      else {
        const raw = await blob.arrayBuffer().catch(() => null);
        if (raw === null) found = 'unknown';
        else {
          try {
            found = parseManifestBytes(new Uint8Array(raw), this.key);
          } catch {
            found = 'not valid';
          }
        }
      }
    }
    const expected = this.manifest;
    const what = (m: Manifest | null | 'not valid' | 'unknown') => (m === null ? 'none' : typeof m === 'string' ? m : `generation ${m.gen}`);
    this.stopped = true;
    this.error = `another box writes the store (its manifest is ${what(found)}, this box last saw ${what(expected)}): this one no longer writes it`;
    this.warn(this.error);
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    await this.store.delete([layer]).catch(() => {});
    throw new KError(E.BUSY, this.error);
  }

  /**
   * Deletes `layer` left behind by a failed commit. If the manifest write itself was attempted (`checkManifest`),
   * reads back the manifest first and keeps `layer` when the store may have saved a manifest naming it (lost reply).
   */
  private async cleanupLayer(layer: string, checkManifest: boolean): Promise<void> {
    if (checkManifest) {
      const blob = await this.store.get(MANIFEST).catch(() => undefined);
      if (blob === undefined) return;
      if (blob !== null) {
        const found = await parseManifest(blob, this.key).catch(() => 'not valid' as const);
        if (found === 'not valid' || found.layers.some((l) => l.name === layer)) return;
      }
    }
    await this.store.delete([layer]).catch(() => {});
  }

  /**
   * The commit is in the store (`landed`; null: there was nothing to write): it is what is committed now. Files
   * written read their contents from the layer, unless they changed since (then they changed since it); so do
   * those whose contents moved into it from the layers merged.
   */
  private adopt(change: Change, landed: Landed | null): void {
    if (change.merge) {
      this.seen = new WeakMap();
      this.places = new WeakMap();
      this.units = new WeakMap();
      this.live = 0;
    }
    for (const [dir, entries] of change.seen) this.commitDir(dir, entries);
    for (const f of change.gone) this.unit(f, 0);
    if (landed) {
      const { reader, lower, mark, at, copied, merged } = landed;
      for (const { file, entry } of landed.written) {
        this.unit(file, entry.s!);
        file.moveSource(mark, imageLoader(at.get(entry)!.map(({ b, offset, size }) => ({ reader: b === undefined ? reader : lower[b], offset, size }))));
        // Stored now: it may let go of its contents when memory is short.
        if (file.nlink > 0 && file.isLoaded) this.fs.used(file);
      }
      for (const [from, files] of landed.moving) {
        const parts = imageExtents(from)!;
        const to = imageLoader(parts.map((e) => (merged.has(e.reader) ? { reader, offset: copied.get(extentKey(e))!, size: e.size } : e)));
        for (const f of files) {
          f.moveSource(from, to);
          // Written whole, the layer holds what every file refers to.
          if (change.merge) this.unit(f, parts.reduce((sum, e) => sum + e.size, 0));
        }
      }
      for (const r of merged) this.readers.delete(r.id);
      this.readers.set(reader.id, reader);
      this.committedAt = this.kernel.clock.now();
    }
    this.error = null;
    this.notBefore = 0;
  }

  /**
   * How many of `layers` the commit of `batch` goes over; the newer ones are merged into its layer. The newest
   * is merged while it holds no more than twice what the new layer holds, those merged into it counted: each
   * layer then holds more than twice what all above it do, so they are few and a byte is written again a few
   * times at most. None (the whole tree is written) when that would merge them all, once they are MAX_LAYERS,
   * or when they are mostly garbage.
   */
  private keep(layers: LayerRecord[], batch: Set<Inode>): number {
    let contents = 0;
    for (const l of layers) contents += l.size;
    if (layers.length >= MAX_LAYERS || (contents > MERGE_FLOOR && contents - this.live > contents / 2)) return 0;
    // What the new layer holds, about: an entry for each node changed, and the contents written.
    let holds = LAYER_BYTES;
    for (const inode of batch) {
      holds += ENTRY_BYTES;
      if (!(inode instanceof MemFile) || this.stored(inode.peek().source)) continue;
      const changed = inode.changes();
      holds += changed && this.stored(changed.since) ? changed.blocks.size * this.fs.changeBlock : inode.size;
    }
    let keep = layers.length;
    while (keep > 0 && layers[keep - 1].stored <= 2 * holds) holds += layers[--keep].stored;
    return keep;
  }

  /** A layer of the manifest as a draft: its files' contents as extents of it and of the layers below it. */
  private async draftOf(l: LayerRecord): Promise<Draft> {
    const reader = this.readers.get(l.id)!;
    const { root, lower } = await openImage(reader.source, { sha256: l.sha256 });
    const below = (lower ?? []).map((id) => this.readers.get(id)!);
    const draft = (e: ImageEntry): Draft => {
      const { c, o: _o, b: _b, x: _x, ...rest } = e;
      const d = rest as Draft;
      if (c) d.c = c.map(draft);
      if ((e.m & S_IFMT) === S_IFREG && e.s !== undefined) d.p = entryExtents(e, reader, below);
      return d;
    };
    return draft(root);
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

  /**
   * The layer's tree, files' contents as parts: those stored and unchanged refer to where they are; of the
   * others, what changed is written (`written`), and changes from now on are noted against `mark`.
   */
  private serialize(change: Change, mark: object, written: Written[], frozen: MemFile[]): Draft {
    const keys = new Map<Inode, number>();
    const each = (inode: Inode, e: ImageEntry): void => {
      if (!(inode instanceof MemFile)) return;
      const entry = e as Draft;
      const now = inode.peek();
      entry.s = now.size;
      const stored = this.stored(now.source);
      if (stored) {
        entry.p = [...stored];
        return;
      }
      entry.p = this.parts(inode, now, frozen);
      written.push({ file: inode, entry, was: inode.track(mark) });
    };
    const emit = (name: string, p: Plan | null): Draft | null => {
      if (p === null) return { n: name, w: 1 } as Draft;
      if (p.how === 'whole') {
        const e = plainEntry(name, p.inode, keys, each) as Draft | null;
        if (e && p.q) e.q = 1;
        return e;
      }
      const e = nodeEntry(name, p.inode)! as Draft;
      if (p.how === 'keep') e.k = 1;
      e.c = [...p.c!].sort(byName).flatMap(([n, child]) => emit(n, child) ?? []);
      return e;
    };
    return emit('', change.plan)!;
  }

  /** Where contents are in this volume's layers, if a loader of them is what they are (else null). */
  private stored(source: unknown): readonly Extent[] | null {
    const parts = imageExtents(source);
    return parts?.every((e) => this.readers.get(e.reader.id) === e.reader) ? parts : null;
  }

  /**
   * What a commit writes of `file`'s contents (`now`): the blocks changed since they were stored, the rest
   * referring to where it is; else all of it, the file frozen into `frozen` until the commit is done (a change
   * meanwhile copies it first: MemFile.freeze).
   */
  private parts(file: MemFile, now: FileContent, frozen: MemFile[]): Part[] {
    const changed = file.changes();
    const base = changed && this.stored(changed.since);
    const block = this.fs.changeBlock;
    const count = Math.ceil(now.size / block);
    let some = false;
    for (let b = 0; base && !some && b < count; b++) some = !changed!.blocks.has(b);
    if (some && now.data) {
      const out: Part[] = [];
      for (let b = 0; b < count; ) {
        const fresh = changed!.blocks.has(b);
        let end = b + 1;
        while (end < count && changed!.blocks.has(end) === fresh) end++;
        const from = b * block;
        const to = Math.min(now.size, end * block);
        if (fresh) out.push({ bytes: now.data.slice(from, to), size: to - from });
        else out.push(...within(base!, from, to));
        b = end;
      }
      return out;
    }
    const c = file.freeze();
    frozen.push(file);
    return c.size > 0 ? [{ bytes: contentPiece(c), size: c.size }] : [];
  }

  /** Files whose contents, or what they changed from, are in the layers `merged`, by that loader: they move into the layer written. */
  private moving(merged: Set<ImageReader>): Map<unknown, MemFile[]> {
    const out = new Map<unknown, MemFile[]>();
    const add = (from: unknown, file: MemFile): void => {
      if (!imageExtents(from)?.some((e) => merged.has(e.reader))) return;
      const files = out.get(from);
      if (files) files.push(file);
      else out.set(from, [file]);
    };
    const walk = (dir: MemDir): void => {
      for (const child of dir.entries.values()) {
        if (child instanceof MemDir) walk(child);
        else if (child instanceof MemFile) {
          add(child.peek().source, child);
          add(child.changes()?.since, child);
        }
      }
    };
    if (merged.size > 0) walk(this.fs.root);
    return out;
  }

  // --- unmounting ----------------------------------------------------------------------------

  /**
   * Commits what is left, then unmounts: EBUSY, saying why, while something in the box uses it (or `inUse` says
   * what does); a commit that fails fails it, and the volume stays (one that another box writes goes all the same).
   * Resolves once the store has the last commit and the key is free.
   */
  async unmount(inUse: (m: Mount) => string | null = () => null): Promise<void> {
    const m = this.mount;
    if (!m || this.closing) throw new KError(E.INVAL, `volume "${this.key}" is not mounted`);
    const free = (): void => {
      const why = inUse(m) ?? mountBusy(this.kernel, m);
      if (why) throw new KError(E.BUSY, `${m.path} is in use: ${why}`);
    };
    free();
    await this.settle();
    free();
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
      notePending(this.kernel);
      this.unlock();
      keysInUse.delete(this.key);
      this.fs.releaseCharges();
      this.ended.resolve();
    })());
  }
}

/** The extents of bytes [from, to) of what `parts` hold, one after the other. */
function within(parts: readonly Extent[], from: number, to: number): Extent[] {
  const out: Extent[] = [];
  let at = 0;
  for (const p of parts) {
    const lo = Math.max(from, at);
    const hi = Math.min(to, at + p.size);
    if (lo < hi) out.push({ reader: p.reader, offset: p.offset + lo - at, size: hi - lo });
    at += p.size;
  }
  return out;
}

const extentKey = (e: Extent): string => `${e.reader.id}:${e.offset}:${e.size}`;

const isDir = (d: Draft): boolean => d.m !== undefined && (d.m & S_IFMT) === S_IFDIR;

/**
 * `upper` laid over `lower` (two layers, the second over the first), as one layer over what the first goes
 * over: laying it makes what laying both does, over anything. Hard-link keys are told apart, and each node's
 * first name in tree order is the one that carries it, as in any layer.
 */
function compose(lower: Draft, upper: Draft): Draft {
  const full = new Map<number, Draft>();
  let shift = 0;
  const collect = (d: Draft): void => {
    if (d.i !== undefined) {
      shift = Math.max(shift, d.i + 1);
      if (d.m !== undefined) full.set(d.i, d);
    }
    d.c?.forEach(collect);
  };
  collect(upper);
  const rekey = (d: Draft): Draft => {
    const e = d.i === undefined ? d : { ...d, i: d.i + shift };
    if (e.i !== undefined && e.m !== undefined) full.set(e.i, e);
    return d.c ? { ...e, c: d.c.map(rekey) } : e;
  };
  return links(over(rekey(lower), upper), full);
}

/** What `upper` makes of `lower`, at one name. */
function over(lower: Draft | undefined, upper: Draft): Draft {
  if (!lower || !isDir(upper) || upper.q) return upper;
  if (!isDir(lower)) {
    // A directory where there was none: nothing below shows through it.
    const { k: _k, ...dir } = upper;
    return { ...dir, q: 1 };
  }
  // Merging: the attributes are the upper one's, or, kept (`k`), the lower one's.
  const { k: _k, q: _q, ...head } = upper.k ? lower : upper;
  const out: Draft = { ...head, c: children(lower.c, upper.c) };
  if (lower.q) out.q = 1;
  else if (upper.k && lower.k) out.k = 1;
  return out;
}

function children(lower: Draft[] = [], upper: Draft[] = []): Draft[] {
  const out = new Map(lower.map((d) => [d.n, d]));
  for (const d of upper) out.set(d.n, over(out.get(d.n), d));
  return [...out.values()].sort(byName);
}

/** The tree with each node of several names carried by its first name in tree order (`full`: the nodes, by key), the others only keyed. */
function links(root: Draft, full: Map<number, Draft>): Draft {
  const seen = new Set<number>();
  const walk = (d: Draft): Draft => {
    if (d.i !== undefined) {
      if (seen.has(d.i)) return d.m === undefined ? d : ({ n: d.n, i: d.i } as Draft);
      seen.add(d.i);
      return d.m !== undefined ? d : { ...full.get(d.i)!, n: d.n };
    }
    if (!d.c) return d;
    const c = d.c.map(walk);
    return c.every((e, j) => e === d.c![j]) ? d : { ...d, c };
  };
  return walk(root);
}

/**
 * The layer of `root` over the layers `lower`: its index tree and content stream, which holds the parts
 * written and copies (one each) of those in no layer of `lower` (merged), `keep` among them. `at`: where each
 * file's parts went, adjacent ones joined; `copied`: where those copied went, by extentKey().
 */
function place(root: Draft, lower: ImageReader[], keep: readonly Extent[]): { root: ImageEntry; pieces: ContentPiece[]; at: Map<Draft, Placed[]>; copied: Map<string, number>; size: number } {
  const index = new Map(lower.map((r, i) => [r, i]));
  const pieces: ContentPiece[] = [];
  const at = new Map<Draft, Placed[]>();
  const copied = new Map<string, number>();
  let size = 0;
  const append = (piece: ContentPiece, n: number): number => {
    pieces.push(piece);
    size += n;
    return size - n;
  };
  const put = (part: Part): Placed => {
    if ('bytes' in part) return { offset: append(part.bytes, part.size), size: part.size };
    const b = index.get(part.reader);
    if (b !== undefined) return { b, offset: part.offset, size: part.size };
    const key = extentKey(part);
    let offset = copied.get(key);
    if (offset === undefined) copied.set(key, (offset = append(() => part.reader.read(part.offset, part.size), part.size)));
    return { offset, size: part.size };
  };
  const convert = (d: Draft): ImageEntry => {
    const { c, p, ...e } = d;
    const out = e as ImageEntry;
    if (c) out.c = c.map(convert);
    if (p) {
      const parts: Placed[] = [];
      for (const part of p) {
        const next = put(part);
        const last = parts.at(-1);
        if (last && last.b === next.b && last.offset + last.size === next.offset) last.size += next.size;
        else parts.push(next);
      }
      at.set(d, parts);
      if (parts.length > 1) out.x = parts.map(({ b, offset, size }) => (b === undefined ? [size, offset] : [size, offset, b]));
      else {
        out.o = parts[0]?.offset ?? 0;
        if (parts[0]?.b !== undefined) out.b = parts[0].b;
      }
    }
    return out;
  };
  const tree = convert(root);
  for (const part of keep) put(part);
  return { root: tree, pieces, at, copied, size };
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
