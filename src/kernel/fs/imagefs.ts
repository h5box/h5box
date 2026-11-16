// Mounting a root filesystem image (see image.ts): the in-memory root
// filesystem is populated from the image's index. Directories, symlinks and
// device nodes are created at once; regular files become lazy files whose
// contents are read from the image, whole, the first time they are used. The
// in-memory filesystem stays the writable layer: entries from the image can be
// changed, replaced and deleted like any other.

import { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG } from '../../shared/abi.ts';
import type { Kernel } from '../kernel.ts';
import { BytesSource, openImage, openImageUrl, type ImageCache, type ImageEntry, type ImageReader } from './image.ts';
import type { Inode } from './inode.ts';
import { MemDir, MemFile, MemNode, MemSymlink } from './memfs.ts';

export interface ImageInfo {
  /** Content hash of the image. */
  id: string;
  /** Entries added to the filesystem. */
  entries: number;
  /** Total size of the file contents. */
  size: number;
  /** Time taken to read the header and index and populate the filesystem, in ms. */
  mountMs: number;
}

/** Where an entry of an image was put, and its attributes back then. */
interface Origin {
  dir: Inode;
  name: string;
  /** Further names of a hard-linked inode. */
  links?: { dir: Inode; name: string }[];
  mode: number;
  mtime: number;
  size: number;
}

const origins = new WeakMap<Inode, Origin>();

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

/**
 * Mounts an image on the root filesystem: from a URL, read in ranges (and kept
 * in `cache`, if given), or from its bytes. Only the header and the index are
 * read now. Entries of the image replace those already at their paths;
 * directories are merged.
 */
export async function mountImage(
  kernel: Kernel,
  image: string | Uint8Array,
  cache: ImageCache | null = null,
): Promise<ImageInfo> {
  const started = performance.now();
  const { root, reader } =
    typeof image === 'string' ? await openImageUrl(image, cache) : await openImage(new BytesSource(image));
  const entries = populate(kernel, root, reader);
  return { id: reader.id, entries, size: reader.size, mountMs: performance.now() - started };
}

function populate(kernel: Kernel, root: ImageEntry, reader: ImageReader): number {
  const fs = kernel.rootfs;
  const inodes = new Map<number, Inode>();
  let count = 0;

  const setAttributes = (inode: Inode, e: ImageEntry, dir: Inode, name: string): void => {
    inode.mode = e.m;
    inode.uid = e.u ?? 0;
    inode.gid = e.g ?? 0;
    inode.atime = inode.mtime = inode.ctime = e.t;
    origins.set(inode, { dir, name, mode: inode.mode, mtime: e.t, size: inode.size });
  };

  /** Puts `inode` in `dir` as `name`, in place of what was there. */
  const place = (dir: MemDir, name: string, inode: Inode): void => {
    const old = dir.entries.get(name);
    if (old) {
      old.nlink = old.isDir ? 0 : old.nlink - 1;
      if (old.isDir) dir.nlink--;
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
      const linked = e.i !== undefined ? inodes.get(e.i) : undefined;
      if (linked) {
        place(dir, e.n, linked);
        linked.nlink++;
        const o = origins.get(linked)!;
        (o.links ??= []).push({ dir, name: e.n });
        continue;
      }
      let inode: Inode;
      switch (e.m & S_IFMT) {
        case S_IFDIR:
          if (existing instanceof MemDir) inode = existing;
          else place(dir, e.n, (inode = new MemDir(fs, e.m)));
          setAttributes(inode, e, dir, e.n);
          fill(inode as MemDir, e);
          continue;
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
          continue; // checked when the index was read
      }
      place(dir, e.n, inode);
      setAttributes(inode, e, dir, e.n);
      if (e.i !== undefined) inodes.set(e.i, inode);
    }
  };

  const top = fs.root;
  setAttributes(top, root, top, '');
  fill(top, root);
  return count;
}
