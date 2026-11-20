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

import { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { Kernel } from '../kernel.ts';
import {
  BlobSource,
  BytesSource,
  IMAGE_VERSION,
  openImage,
  openImageUrl,
  type ImageCache,
  type ImageEntry,
  type ImageReader,
  type OpenOptions,
  type OpenedImage,
} from './image.ts';
import type { LocalDirs } from './extfs.ts';
import type { Inode } from './inode.ts';
import { MemDir, MemFile, MemNode, MemSymlink, type LazyContent, type MemFs } from './memfs.ts';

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

export interface MountImageOptions {
  /** Keeps the header, index and chunks of an image read from a URL across page loads. */
  cache?: ImageCache | null;
  /**
   * The image's digest (hex): every byte read must trace back to it (image.ts).
   * A copy in the cache that does not match goes and is read again; read
   * from the source, a header and index that do not fail with EIO, a chunk
   * that does not fails its read with EIO. A layer's lower images must be of
   * version 3 and those its index names by digest. EINVAL for an image of
   * version 1 or 2, or a value that is not a SHA-256.
   */
  sha256?: string | null;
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

/** Where the contents a loader of an image reads are: the image and the offset in its content stream. */
const contentOf = new WeakMap<object, { id: string; offset: number }>();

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

/** Whether `inode` came from a mounted image. */
export function isImageFile(inode: Inode): boolean {
  return origins.has(inode);
}

/**
 * Whether `inode`, found as `name` in `dir`, is where a mounted image put it.
 * (Whether `dir` itself still is, the caller knows.)
 */
export function isImagePlaced(inode: Inode, dir: Inode, name: string): boolean {
  const o = origins.get(inode);
  if (!o) return false;
  return (o.dir === dir && o.name === name) || (o.links?.some((l) => l.dir === dir && l.name === name) ?? false);
}

/**
 * Whether `inode`, found as `name` in `dir`, is an entry of a mounted image
 * that has not changed since: it comes back with the image at the next boot,
 * so persistence need not keep it.
 */
export function isImageOriginal(inode: Inode, dir: Inode, name: string): boolean {
  const o = origins.get(inode);
  if (!o || inode.mode !== o.mode || inode.mtime !== o.mtime || inode.size !== o.size) return false;
  return isImagePlaced(inode, dir, name);
}

/** What the base has for `inode` if the base put it as `name` in `dir` (snapshot.ts compares it); null otherwise. */
export function baseOrigin(inode: Inode, dir: Inode, name: string): Readonly<Origin> | null {
  const o = origins.get(inode);
  return o?.base && isImagePlaced(inode, dir, name) ? o : null;
}

/** Where the contents a loader reads are in a mounted image, if it is an image's loader. */
export function imageContent(source: unknown): { id: string; offset: number } | null {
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
  const open: OpenOptions = { sha256: options.sha256, warn: (message) => kernel.platform.log('warn', message) };
  let opened: OpenedImage;
  if (typeof image === 'string') opened = await openImageUrl(image, { ...open, cache: options.cache });
  else if (image instanceof Uint8Array) opened = await openImage(new BytesSource(image), open);
  else opened = await openImage(new BlobSource(image), open);
  const { root, reader, lower, lowerSha256, local, version, sha256 } = opened;
  // Checked against it: the image is the one given.
  const pinned = options.sha256 ? sha256 : null;
  let images = mounted.get(kernel);
  if (!images) mounted.set(kernel, (images = new Map()));
  const below = (lower ?? []).map((id, i) => {
    const m = images.get(id);
    if (!m) throw new KError(E.INVAL, `the snapshot goes over image ${id}, which is not mounted`);
    const want = lowerSha256?.[i];
    if (want !== undefined && m.sha256 !== want) {
      throw new KError(
        E.INVAL,
        `the snapshot goes over image ${id} of SHA-256 ${want}; the one mounted has ${m.sha256}` +
          (m.pinned ? '' : ' (mount it with its SHA-256, so that a copy in the cache that is not it is read again)'),
      );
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
  const info: ImageInfo = { id: reader.id, version, sha256, entries, size: reader.size, mountMs: performance.now() - started };
  if (lower) info.lower = lower;
  return info;
}

/** A layer's files whose contents are in an image below must lie within it: checked before anything changes. */
function checkExtents(root: ImageEntry, below: ImageReader[]): void {
  const walk = (e: ImageEntry): void => {
    if (e.b !== undefined && e.o! + e.s! > below[e.b].size) throw new KError(E.INVAL, `not a valid h5img image: bad extent of ${e.n}`);
    for (const c of e.c ?? []) walk(c);
  };
  walk(root);
}

/** Populates the root filesystem; `below`: a layer's lower images (null for a plain image). */
function populate(kernel: Kernel, root: ImageEntry, reader: ImageReader, below: ImageReader[] | null): number {
  const fs = kernel.rootfs;
  const layer = below !== null;
  const inodes = new Map<number, Inode>();
  let count = 0;

  const setAttributes = (inode: Inode, e: ImageEntry, dir: Inode, name: string, source: unknown): void => {
    inode.mode = e.m;
    inode.uid = e.u ?? 0;
    inode.gid = e.g ?? 0;
    inode.atime = inode.mtime = inode.ctime = e.t;
    const old = origins.get(inode);
    // A layer merging with a directory of the base keeps it the base's (its entries are compared with the base's).
    if (layer && old?.base && inode instanceof MemDir) return;
    const o: Origin = { ...attributesOf(inode), dir, name, source, base: !layer };
    if (!layer && inode instanceof MemDir) o.names = old?.base ? old.names : new Set();
    origins.set(inode, o);
    if (!layer && dir !== inode) origins.get(dir)?.names?.add(name);
  };

  /** Puts `inode` in `dir` as `name`, in place of what was there. */
  const place = (dir: MemDir, name: string, inode: Inode): void => {
    const old = dir.entries.get(name);
    if (old) {
      old.nlink = old.isDir ? 0 : old.nlink - 1;
      if (old.isDir) dir.nlink--;
      if (old.nlink === 0) fs.releaseNode(old);
    }
    dir.entries.set(name, inode);
    if (inode.isDir) dir.nlink++;
    inode.dentry ??= { dir, name };
  };

  const fill = (dir: MemDir, entry: ImageEntry): void => {
    for (const e of entry.c ?? []) {
      count++;
      const existing = dir.entries.get(e.n);
      // The mount points of /dev and /proc stay.
      if (existing && kernel.vfs.isMountPoint(existing)) continue;
      if (e.w) {
        if (existing) {
          dir.entries.delete(e.n);
          if (existing.isDir) {
            existing.nlink = 0;
            dir.nlink--;
          } else existing.nlink--;
          if (existing.nlink === 0) fs.releaseNode(existing);
        }
        continue;
      }
      const linked = e.i !== undefined ? inodes.get(e.i) : undefined;
      if (linked) {
        place(dir, e.n, linked);
        linked.nlink++;
        const o = origins.get(linked)!;
        (o.links ??= []).push({ dir, name: e.n });
        if (!layer) origins.get(dir)?.names?.add(e.n);
        continue;
      }
      let inode: Inode;
      let source: unknown = null;
      switch (e.m & S_IFMT) {
        case S_IFDIR:
          if (existing instanceof MemDir && !e.q) {
            inode = existing;
            if (!e.k) setAttributes(inode, e, dir, e.n, null);
          } else {
            place(dir, e.n, (inode = new MemDir(fs, e.m)));
            setAttributes(inode, e, dir, e.n, null);
          }
          fill(inode as MemDir, e);
          continue;
        case S_IFREG: {
          const file = new MemFile(fs, e.m);
          const from = e.b !== undefined ? below![e.b] : reader;
          const offset = e.o!;
          const size = e.s!;
          if (size > 0) {
            const loader: LazyContent = () => from.read(offset, size);
            contentOf.set(loader, { id: from.id, offset });
            file.setLazy(size, loader);
            source = loader;
          }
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
      place(dir, e.n, inode);
      setAttributes(inode, e, dir, e.n, source);
      if (e.i !== undefined) inodes.set(e.i, inode);
    }
  };

  const top = fs.root;
  if (!root.k) setAttributes(top, root, top, '', null);
  fill(top, root);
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
  const inodes = new Map<number, Inode>();
  const attributes = (inode: Inode, e: ImageEntry): void => {
    inode.mode = e.m;
    inode.uid = e.u ?? 0;
    inode.gid = e.g ?? 0;
    inode.atime = inode.mtime = inode.ctime = e.t;
  };
  const fill = (dir: MemDir, d: ImageEntry): void => {
    for (const e of d.c ?? []) {
      const linked = e.i !== undefined ? inodes.get(e.i) : undefined;
      if (linked) {
        dir.entries.set(e.n, linked);
        linked.nlink++;
        continue;
      }
      let inode: Inode;
      switch (e.m & S_IFMT) {
        case S_IFDIR:
          inode = new MemDir(fs, e.m);
          dir.nlink++;
          fill(inode as MemDir, e);
          break;
        case S_IFREG: {
          const file = new MemFile(fs, e.m);
          const offset = e.o!;
          const size = e.s!;
          if (size > 0) file.setLazy(size, () => reader.read(offset, size));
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
          continue;
      }
      attributes(inode, e);
      dir.entries.set(e.n, inode);
      inode.dentry ??= { dir, name: e.n };
      if (e.i !== undefined) inodes.set(e.i, inode);
    }
  };
  const top = new MemDir(fs, entry.m);
  fill(top, entry);
  attributes(top, entry);
  return top;
}
