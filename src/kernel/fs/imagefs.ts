// Mounting a root filesystem image (see image.ts): the in-memory root
// filesystem is populated from the image's index. Directories, symlinks and
// device nodes are created at once; regular files become lazy files whose
// contents are read from the image, whole, the first time they are used. The
// in-memory filesystem stays the writable layer: entries from the image can be
// changed, replaced and deleted like any other.
//
// A layer (a snapshot, snapshot.ts) mounts the same way over the images it
// names, which must be mounted already; its whiteouts remove entries and its
// opaque directories replace those below. What a fresh boot recreates the
// same (the kernel's base system and plain images, not layers) is the base:
// snapshots are written as their difference from it.
//
// A layer may also have saved directories that were kept in the box's memory
// under a mounted storage (ImageIndex.local): they wait here until a storage
// with such a directory is mounted at the same path, which takes them
// (savedLocalDirs; extfs.ts) as lazy files, like the root's.

import { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG, S_IFSOCK } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { ImageFirst } from '../../shared/image-head.ts';
import type { Kernel } from '../kernel.ts';
import {
  BlobSource,
  BytesSource,
  HttpSource,
  IMAGE_VERSION,
  openImage,
  openImageUrl,
  type ContentPiece,
  type ImageCache,
  type ImageEntry,
  type ImageReader,
  type OpenOptions,
  type OpenedImage,
} from './image.ts';
import type { LocalDirs } from './extfs.ts';
import type { Inode } from './inode.ts';
import { MemDir, MemFile, MemNode, MemSymlink, type FileContent, type LazyContent, type MemFs } from './memfs.ts';

export interface ImageInfo {
  /** Content hash of the image (a random id for a snapshot). */
  id: string;
  /** Format version: 3, or 1 and 2 of images written before (their chunks have CRC-32s; image.ts). */
  version: number;
  /**
   * The image's digest: the SHA-256 of its header and index as read (hex), what
   * `sha256` pins it by. Of version 3 only it pins the chunks as well.
   */
  sha256: string;
  /** Entries added to the filesystem. */
  entries: number;
  /** Total size of the file contents. */
  size: number;
  /** Time taken to read the header and index and populate the filesystem, in ms. */
  mountMs: number;
  /** A layer (a snapshot): the ids of the images it goes over. */
  lower?: string[];
}

/** The most of an image's start that mounting asks for ahead (ImageIndex.warm). */
const MAX_WARM = 4 << 20;
/** Directory prefix where same-directory sibling files coalesce into one prefetch on first read. */
const PREFETCH_DIR_PREFIX = '/usr/share/fonts';
/** Maximum raw bytes of a single same-directory coalesced prefetch group (never pulls huge singletons). */
const MAX_DIR_PREFETCH_BYTES = 4 << 20;

export interface MountImageOptions {
  /** Keeps the chunks of an image read from a URL across page loads (its header and index are read from the server each time). */
  cache?: ImageCache | null;
  /**
   * The image's digest (hex): every byte read must trace back to it (image.ts).
   * A chunk in the cache that does not match goes and is read again; read
   * from the source, a header and index that do not fail with EIO, a chunk
   * that does not fails its read with EIO. A layer's lower images must be of
   * version 3 and those its index names by digest. EINVAL for an image of
   * version 1 or 2, or a value that is not a SHA-256.
   */
  sha256?: string | null;
  /** An image from a URL: the page's answer to its first request (prefetchImageHead), which openImageUrl judges. */
  first?: ImageFirst;
}

/** An image mounted, as a clone mounts it again: from where, pinned by what digest if any. */
export interface MountedImage {
  image: ImageSource;
  sha256: string | null;
}

/** Where an entry of an image (or of the kernel's base system) was put, and its attributes back then. */
interface Origin {
  dir: Inode;
  name: string;
  /** Further names of a hard-linked inode. */
  links?: { dir: Inode; name: string }[];
  mode: number;
  mtime: number;
  size: number;
  uid: number;
  gid: number;
  /** Files: what their contents are while unchanged (MemFile.markSource). */
  source: unknown;
  /** Every boot recreates it the same: the kernel's base system or a plain image, not a layer. */
  base: boolean;
  /** Directories of the base: the names the base put in them. */
  names?: Set<string>;
}

const origins = new WeakMap<Inode, Origin>();

/** Directories kept in memory under storages, saved by mounted layers, by absolute path: until a storage takes them. */
const savedLocal = new WeakMap<Kernel, Map<string, { entry: ImageEntry; reader: ImageReader }>>();

/** Bytes of an image's content stream: `size` of them at `offset`. */
export interface Extent {
  reader: ImageReader;
  offset: number;
  size: number;
}

/** Where the contents a loader of an image reads are: in order, in one image or several. */
const contentOf = new WeakMap<object, readonly Extent[]>();

/** What an image is mounted from: a URL, a Blob, or its bytes. */
export type ImageSource = string | Uint8Array | Blob;

/**
 * The images mounted in a kernel, by id; `layer`: a snapshot rather than a
 * plain image; `sha256`: its digest as read; `pinned`: the digest it was
 * mounted with, if any.
 */
const mounted = new WeakMap<
  Kernel,
  Map<string, { reader: ImageReader; layer: boolean; source: ImageSource; version: number; sha256: string; pinned: string | null }>
>();

/**
 * Whether `inode`, found as `name` in `dir`, is where a mounted image put it.
 * (Whether `dir` itself still is, the caller knows.)
 */
function isImagePlaced(inode: Inode, dir: Inode, name: string): boolean {
  const o = origins.get(inode);
  if (!o) return false;
  return (o.dir === dir && o.name === name) || (o.links?.some((l) => l.dir === dir && l.name === name) ?? false);
}

/** What the base has for `inode` if the base put it as `name` in `dir` (snapshot.ts compares it); null otherwise. */
export function baseOrigin(inode: Inode, dir: Inode, name: string): Readonly<Origin> | null {
  const o = origins.get(inode);
  return o?.base && isImagePlaced(inode, dir, name) ? o : null;
}

/** Where the contents a loader reads are in a mounted image, if it is an image's loader that reads one extent. */
export function imageContent(source: unknown): { id: string; offset: number } | null {
  const parts = imageExtents(source);
  return parts?.length === 1 ? { id: parts[0].reader.id, offset: parts[0].offset } : null;
}

/** Where the contents a loader reads are, in order, if it is an image's loader (imageLoader()). */
export function imageExtents(source: unknown): readonly Extent[] | null {
  return (typeof source === 'function' && contentOf.get(source)) || null;
}

/** The plain images mounted in `kernel`, in the order they were, with their digests: what a snapshot goes over. */
export function baseImages(kernel: Kernel): { id: string; sha256: string }[] {
  return [...(mounted.get(kernel) ?? [])].filter(([, m]) => !m.layer).map(([id, m]) => ({ id, sha256: m.sha256 }));
}

/** What the plain images were mounted from, in the same order: for another kernel to mount them too (a clone), as pinned. */
export function baseImageSources(kernel: Kernel): MountedImage[] {
  return [...(mounted.get(kernel)?.values() ?? [])].filter((m) => !m.layer).map((m) => ({ image: m.source, sha256: m.pinned }));
}

/**
 * Marks what the root filesystem holds now as the kernel's base system, which
 * every boot recreates (Kernel calls it once it has made it).
 */
export function markBaseSystem(kernel: Kernel): void {
  const vfs = kernel.vfs;
  const visit = (inode: Inode, dir: Inode, name: string): void => {
    if (origins.has(inode)) return;
    let source: unknown = null;
    if (inode instanceof MemFile) {
      source = {};
      inode.markSource(source);
    }
    origins.set(inode, { ...attributesOf(inode), dir, name, source, base: true });
    if (dir !== inode) origins.get(dir)?.names?.add(name);
    if (!(inode instanceof MemDir)) return;
    origins.get(inode)!.names = new Set();
    for (const [child, entry] of inode.entries) if (!vfs.isMountPoint(entry)) visit(entry, inode, child);
  };
  const root = kernel.rootfs.root;
  visit(root, root, '');
}

function attributesOf(inode: Inode): { mode: number; mtime: number; size: number; uid: number; gid: number } {
  return { mode: inode.mode, mtime: inode.mtime, size: inode.size, uid: inode.uid, gid: inode.gid };
}

/**
 * Mounts an image on the root filesystem: from a URL, read in ranges (and kept
 * in `cache`, if given), from a Blob, read in slices, or from its bytes. Only
 * the header and the index are read now. Entries of the image replace those
 * already at their paths; directories are merged. A layer needs the images
 * it goes over mounted first, and those its index names by digest (version 3).
 */
export async function mountImage(kernel: Kernel, image: ImageSource, options: MountImageOptions = {}): Promise<ImageInfo> {
  const started = performance.now();
  const open: OpenOptions = {
    sha256: options.sha256,
    warn: (message) => kernel.platform.log('warn', message),
    yieldTurn: () => kernel.platform.yieldMacrotask(),
    unpack: kernel.platform.unpackChunk,
  };
  let opened: OpenedImage;
  if (typeof image === 'string') opened = await openImageUrl(image, { ...open, cache: options.cache, signal: kernel.stopped, first: options.first });
  else if (image instanceof Uint8Array) opened = await openImage(new BytesSource(image), open);
  else opened = await openImage(new BlobSource(image), open);
  const { root, reader, lower, lowerSha256, local, version, sha256, warm } = opened;
  // Checked against it: the image is the one given.
  const pinned = options.sha256 ? sha256 : null;
  let images = mounted.get(kernel);
  if (!images) mounted.set(kernel, (images = new Map()));
  const below = (lower ?? []).map((id, i) => {
    const m = images.get(id);
    if (!m) throw new KError(E.INVAL, `the snapshot goes over image ${id}, which is not mounted`);
    const want = lowerSha256?.[i];
    if (want !== undefined && m.sha256 !== want) {
      throw new KError(E.INVAL, `the snapshot goes over image ${id} of SHA-256 ${want}; the one mounted has ${m.sha256}`);
    }
    if (pinned && m.version !== IMAGE_VERSION) {
      throw new KError(E.INVAL, `the snapshot is pinned by its SHA-256, but image ${id} below it is of version ${m.version}, whose chunks have none`);
    }
    return m.reader;
  });
  if (lower) checkExtents(root, below);
  const entries = populate(kernel, root, reader, lower ? below : null);
  images.set(reader.id, { reader, layer: lower !== null, source: image, version, sha256, pinned });
  if (local) {
    let saved = savedLocal.get(kernel);
    if (!saved) savedLocal.set(kernel, (saved = new Map()));
    for (const [path, entry] of Object.entries(local)) saved.set(path, { entry, reader });
  }
  // What a boot reads of it lies at its start (mkimage `first`): asked for now, not when a file in it is opened. Nothing waits for it.
  if (warm > 0) reader.read(0, Math.min(warm, MAX_WARM)).catch(() => {});
  const info: ImageInfo = { id: reader.id, version, sha256, entries, size: reader.size, mountMs: performance.now() - started };
  if (lower) info.lower = lower;
  return info;
}

/** A layer's files whose contents are in an image below must lie within it: checked before anything changes. */
export function checkExtents(root: ImageEntry, below: ImageReader[]): void {
  const walk = (e: ImageEntry): void => {
    const outside = e.b !== undefined ? e.o! + e.s! > below[e.b].size : e.x?.some((p) => p.length === 3 && p[1] + p[0] > below[p[2]].size);
    if (outside) throw new KError(E.INVAL, `not a valid h5img image: bad extent of ${e.n}`);
    for (const c of e.c ?? []) walk(c);
  };
  walk(root);
}

/**
 * Finds the executable regular file at `path` inside a plain image's index tree (following in-image
 * symlinks and hard links) and returns a lazy loader for its bytes, or null if absent.
 */
function imageHelperLoader(root: ImageEntry, path: string, reader: ImageReader): LazyContent | null {
  let links: Map<number, ImageEntry> | null = null;
  const resolveHardlink = (e: ImageEntry): ImageEntry => {
    if (e.i === undefined || e.m !== undefined) return e;
    if (!links) {
      links = new Map();
      const scan = (n: ImageEntry): void => {
        if (n.i !== undefined && n.m !== undefined) links!.set(n.i, n);
        for (const c of n.c ?? []) scan(c);
      };
      scan(root);
    }
    return links.get(e.i) ?? e;
  };
  let cur = path;
  for (let depth = 0; depth < 8; depth++) {
    const parts = cur.split('/').filter((p) => p !== '' && p !== '.');
    let node: ImageEntry | undefined = root;
    let redirect: string | null = null;
    for (let i = 0; i < parts.length; i++) {
      const child = node.c?.find((c) => c.n === parts[i]);
      if (!child || child.w) return null;
      const entry = resolveHardlink(child);
      if ((entry.m & S_IFMT) === S_IFLNK && entry.l) {
        const rest = parts.slice(i + 1).join('/');
        const base = entry.l.startsWith('/') ? entry.l : `/${parts.slice(0, i).join('/')}/${entry.l}`;
        redirect = rest ? `${base}/${rest}` : base;
        break;
      }
      if (i < parts.length - 1 && (entry.m & S_IFMT) !== S_IFDIR) return null;
      node = entry;
    }
    if (redirect !== null) {
      const out: string[] = [];
      for (const p of redirect.split('/')) {
        if (p === '..') out.pop();
        else if (p !== '' && p !== '.') out.push(p);
      }
      cur = `/${out.join('/')}`;
      continue;
    }
    if ((node.m & S_IFMT) !== S_IFREG || (node.m & 0o111) === 0 || !(node.s! > 0)) return null;
    return imageLoader(entryExtents(node, reader, null));
  }
  return null;
}

/** Populates the root filesystem; `below`: a layer's lower images (null for a plain image). */
function populate(kernel: Kernel, root: ImageEntry, reader: ImageReader, below: ImageReader[] | null): number {
  const fs = kernel.rootfs;
  const layer = below !== null;
  const count = layEntries(fs, fs.root, root, {
    reader,
    below,
    // On HTTP images, reading one font in a font family directory coalesces contiguous siblings of that same directory.
    prefetchDir: !layer && reader.source instanceof HttpSource
      ? (dirPath) => dirPath === PREFETCH_DIR_PREFIX || dirPath.startsWith(`${PREFETCH_DIR_PREFIX}/`)
      : undefined,
    // The mount points of /dev and /proc stay.
    keep: (existing) => kernel.vfs.isMountPoint(existing),
    placed: (inode, dir, name, source) => {
      const old = origins.get(inode);
      // A layer merging with a directory of the base keeps it the base's (its entries are compared with the base's).
      if (layer && old?.base && inode instanceof MemDir) return;
      const o: Origin = { ...attributesOf(inode), dir, name, source, base: !layer };
      if (!layer && inode instanceof MemDir) o.names = old?.base ? old.names : new Set();
      origins.set(inode, o);
      if (!layer && dir !== inode) origins.get(dir)?.names?.add(name);
    },
    linked: (inode, dir, name) => {
      (origins.get(inode)!.links ??= []).push({ dir, name });
      if (!layer) origins.get(dir)?.names?.add(name);
    },
  });
  if (!layer) {
    for (const path of kernel.watchedHelpers()) {
      const load = imageHelperLoader(root, path, reader);
      if (load) kernel.setHelperSource(path, load);
    }
  }
  return count;
}

/** How layEntries() lays a tree: where the contents are, and what the caller keeps of it. */
export interface Laying {
  /** The image of the tree; `below`: a layer's lower images, for contents there (`b`). */
  reader: ImageReader;
  below: ImageReader[] | null;
  /** Nodes and contents laid are the filesystem's own and charged to it (a volume's: volume.ts); else, as an image's, not. */
  own?: boolean;
  /** Directories whose contiguous same-directory sibling files coalesce into one prefetch when first read. */
  prefetchDir?(path: string): boolean;
  /** An entry already there that stays as it is, whatever the tree has at its name. */
  keep?(existing: Inode): boolean;
  /** `inode` is `name` in `dir` (the top: itself and ''), its attributes set from the tree; `source`: a file's loader. */
  placed?(inode: Inode, dir: MemDir, name: string, source: unknown): void;
  /** `inode`, laid before, has a further name. */
  linked?(inode: Inode, dir: MemDir, name: string): void;
}

/** A loader of contents in `parts` of images' content streams, one after the other, which imageExtents() knows. */
export function imageLoader(parts: readonly Extent[], onLoad?: () => void): LazyContent {
  const loader: LazyContent =
    parts.length === 1
      ? () => {
          onLoad?.();
          return parts[0].reader.read(parts[0].offset, parts[0].size);
        }
      : async () => {
          onLoad?.();
          const out = new Uint8Array(parts.reduce((sum, p) => sum + p.size, 0));
          let at = 0;
          for (const p of parts) {
            out.set(await p.reader.read(p.offset, p.size), at);
            at += p.size;
          }
          return out;
        };
  contentOf.set(loader, parts);
  return loader;
}

/**
 * Groups direct regular-file children of one directory whose single-extent chunk ranges in `reader` are contiguous
 * and bounded by MAX_DIR_PREFETCH_BYTES, returning a one-shot coalesced prefetch trigger for each grouped entry.
 */
function dirPrefetchTriggers(entry: ImageEntry, reader: ImageReader): Map<ImageEntry, () => void> | null {
  const candidates: ImageEntry[] = [];
  for (const e of entry.c ?? []) {
    if (e.w || e.m === undefined || (e.m & S_IFMT) !== S_IFREG) continue;
    if (e.b !== undefined || e.x !== undefined || !(e.s! > 0) || e.s! > MAX_DIR_PREFETCH_BYTES) continue;
    candidates.push(e);
  }
  if (candidates.length < 2) return null;
  candidates.sort((a, b) => a.o! - b.o!);
  const chunkSize = reader.chunkSize;
  const triggers = new Map<ImageEntry, () => void>();
  const flush = (members: ImageEntry[], start: number, end: number): void => {
    if (members.length < 2) return;
    if (Math.floor((end - 1) / chunkSize) <= Math.floor(start / chunkSize)) return;
    let fired = false;
    const trigger = (): void => {
      if (fired) return;
      fired = true;
      reader.prefetch(start, end - start);
    };
    for (const m of members) triggers.set(m, trigger);
  };
  let members: ImageEntry[] = [candidates[0]];
  let start = candidates[0].o!;
  let end = start + candidates[0].s!;
  let lastChunk = Math.floor((end - 1) / chunkSize);
  for (let k = 1; k < candidates.length; k++) {
    const e = candidates[k];
    const eStart = e.o!;
    const eEnd = eStart + e.s!;
    const firstChunk = Math.floor(eStart / chunkSize);
    const nextEnd = Math.max(end, eEnd);
    if (firstChunk <= lastChunk + 1 && nextEnd - start <= MAX_DIR_PREFETCH_BYTES) {
      members.push(e);
      end = nextEnd;
      lastChunk = Math.floor((end - 1) / chunkSize);
    } else {
      flush(members, start, end);
      members = [e];
      start = eStart;
      end = eEnd;
      lastChunk = Math.floor((end - 1) / chunkSize);
    }
  }
  flush(members, start, end);
  return triggers.size > 0 ? triggers : null;
}

/** A file entry's contents (`s` and `o`, `b` or `x`) as extents of `reader`, the image of the entry, and `below`, those it goes over. */
export function entryExtents(e: ImageEntry, reader: ImageReader, below: ImageReader[] | null): Extent[] {
  const at = (b: number | undefined): ImageReader => (b === undefined ? reader : below![b]);
  if (e.x) return e.x.map(([size, offset, b]) => ({ reader: at(b), offset, size }));
  return e.s! > 0 ? [{ reader: at(e.b), offset: e.o!, size: e.s! }] : [];
}

/**
 * Lays an image's tree (`root`) onto `top`, a directory of `fs`: its entries
 * replace what is at their names and directories merge, as a layer has it
 * (whiteouts, opaque and kept directories, contents in an image below);
 * files are lazy, read from the image when used. Returns the entries visited.
 */
export function layEntries(fs: MemFs, top: MemDir, root: ImageEntry, laying: Laying): number {
  const { reader, below, own = false, prefetchDir, keep, placed, linked: named } = laying;
  const inodes = new Map<number, Inode>();
  let count = 0;

  const attributes = (inode: Inode, e: ImageEntry, dir: MemDir, name: string, source: unknown): void => {
    inode.mode = e.m;
    inode.uid = e.u ?? 0;
    inode.gid = e.g ?? 0;
    inode.atime = inode.mtime = inode.ctime = e.t;
    placed?.(inode, dir, name, source);
  };

  /** `old` lost its name in `dir`: a directory with everything in it, a node once it has no name left. */
  const drop = (dir: MemDir, old: Inode): void => {
    if (old instanceof MemDir) {
      for (const child of old.entries.values()) drop(old, child);
      old.nlink = 0;
      dir.nlink--;
      fs.releaseNode(old);
    } else if (--old.nlink === 0) {
      old.evict();
      fs.releaseNode(old);
    }
  };

  /** Puts `inode` in `dir` as `name`, in place of what was there; `made`: a node new to the filesystem. */
  const place = (dir: MemDir, name: string, inode: Inode, made: boolean): void => {
    const old = dir.entries.get(name);
    if (old) drop(dir, old);
    dir.entries.set(name, inode);
    if (inode.isDir) dir.nlink++;
    inode.dentry ??= { dir, name };
    if (own && made) {
      fs.chargeNode(inode, true);
      if (inode instanceof MemFile) inode.settle();
    }
  };

  const fill = (dir: MemDir, entry: ImageEntry, dirPath: string): void => {
    const triggers = prefetchDir && prefetchDir(dirPath) ? dirPrefetchTriggers(entry, reader) : null;
    for (const e of entry.c ?? []) {
      count++;
      const existing = dir.entries.get(e.n);
      if (existing && keep?.(existing)) continue;
      if (e.w) {
        if (existing) {
          dir.entries.delete(e.n);
          drop(dir, existing);
        }
        continue;
      }
      const linked = e.i !== undefined ? inodes.get(e.i) : undefined;
      if (linked) {
        place(dir, e.n, linked, false);
        linked.nlink++;
        named?.(linked, dir, e.n);
        continue;
      }
      let inode: Inode;
      let source: unknown = null;
      switch (e.m & S_IFMT) {
        case S_IFDIR:
          if (existing instanceof MemDir && !e.q) {
            inode = existing;
            if (!e.k) attributes(inode, e, dir, e.n, null);
          } else {
            place(dir, e.n, (inode = new MemDir(fs, e.m)), true);
            attributes(inode, e, dir, e.n, null);
          }
          fill(inode as MemDir, e, dirPath === '/' ? `/${e.n}` : `${dirPath}/${e.n}`);
          continue;
        case S_IFREG: {
          const file = new MemFile(fs, e.m);
          const size = e.s!;
          if (size > 0) file.setLazy(size, (source = imageLoader(entryExtents(e, reader, below), triggers?.get(e))));
          inode = file;
          break;
        }
        case S_IFLNK:
          inode = new MemSymlink(fs, e.l!);
          break;
        case S_IFCHR:
        case S_IFBLK:
        case S_IFIFO:
          inode = new MemNode(fs, e.m, e.r ?? 0);
          break;
        default:
          continue; // checked when the index was read
      }
      place(dir, e.n, inode, true);
      attributes(inode, e, dir, e.n, source);
      if (e.i !== undefined) inodes.set(e.i, inode);
    }
  };

  if (!root.k) attributes(top, root, top, '', null);
  fill(top, root, '/');
  return count;
}

/**
 * What mounted layers saved of directories kept in memory under a storage
 * mounted at `at` (an absolute path): their paths from the storage's root,
 * and, taking one, the directory built in `fs` (its files lazy, read from
 * the layer). A directory is taken once; until then a snapshot of the box
 * carries it on (pendingLocalDirs).
 */
export function savedLocalDirs(kernel: Kernel, at: string, fs: MemFs): NonNullable<LocalDirs['saved']> {
  const prefix = at.replace(/\/+$/, '') + '/';
  return {
    paths: () => [...(savedLocal.get(kernel)?.keys() ?? [])].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)),
    take: (path) => {
      const saved = savedLocal.get(kernel);
      const found = saved?.get(prefix + path);
      if (!found) return null;
      saved!.delete(prefix + path);
      return buildLocal(fs, found.entry, found.reader);
    },
  };
}

/** The saved directories no storage has taken yet, by absolute path. */
export function pendingLocalDirs(kernel: Kernel): ReadonlyMap<string, { entry: ImageEntry; reader: ImageReader }> {
  return savedLocal.get(kernel) ?? new Map();
}

/** A saved directory (a plain tree: checkIndex allows nothing else in `local`), built in `fs`. */
function buildLocal(fs: MemFs, entry: ImageEntry, reader: ImageReader): MemDir {
  const top = new MemDir(fs, entry.m);
  layEntries(fs, top, entry, { reader, below: null });
  return top;
}

// --- trees of images from trees in memory (snapshot.ts, volume.ts) ---------------------------

/** What an entry has of a node's attributes: those of a record of it, or the node's own. */
export interface EntryAttributes {
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  rdev: number;
}

/**
 * The entry for `inode` as `name` (`a`: its attributes, by default its own), but a directory's children,
 * a file's contents and a hard link's key; null for a socket, which no image holds.
 */
export function nodeEntry(name: string, inode: Inode, a: EntryAttributes = inode): ImageEntry | null {
  if ((a.mode & S_IFMT) === S_IFSOCK) return null;
  const e: ImageEntry = { n: name, m: a.mode, t: a.mtime };
  if (a.uid) e.u = a.uid;
  if (a.gid) e.g = a.gid;
  if (inode instanceof MemSymlink) e.l = inode.target;
  else if (inode instanceof MemNode) e.r = a.rdev;
  return e;
}

/**
 * A plain tree for `inode` as `name`, as it is now: a directory with all it
 * holds, by name. A node with several names gets a key in `keys`, which its
 * further names have alone; `each` is told of every entry with attributes, in
 * tree order, and puts a file's contents in (`s` and `o`, or `b`).
 */
export function plainEntry(name: string, inode: Inode, keys: Map<Inode, number>, each: (inode: Inode, e: ImageEntry) => void): ImageEntry | null {
  const key = keys.get(inode);
  if (key !== undefined) return { n: name, i: key } as ImageEntry;
  const e = nodeEntry(name, inode);
  if (!e) return null;
  if (!(inode instanceof MemDir) && inode.nlink > 1) keys.set(inode, (e.i = keys.size));
  each(inode, e);
  if (inode instanceof MemDir) e.c = [...inode.entries].sort(byName).flatMap(([n, child]) => plainEntry(n, child, keys, each) ?? []);
  return e;
}

/** A file's contents in a content stream (MemFile.freeze): its bytes, or what loads them. */
export function contentPiece(c: FileContent): ContentPiece {
  return c.data ? c.data.subarray(0, c.size) : () => Promise.resolve((c.source as LazyContent)());
}

/** Entries of a directory, or [name, …] pairs, in the order of an image's index. */
export const byName = (a: [string, unknown] | ImageEntry, b: [string, unknown] | ImageEntry): number => {
  const x = Array.isArray(a) ? a[0] : a.n;
  const y = Array.isArray(b) ? b[0] : b.n;
  return x < y ? -1 : x > y ? 1 : 0;
};
