// A directory of the host as external storage (kernel/fs/extfs.ts), under
// Node: what OPFS is in a browser, with the same semantics in the box, so the
// same tests run on both. The box sees regular files, directories and symbolic
// links; devices, FIFOs and sockets of the host are left out. A link is shown
// as itself (its target's text), which the kernel follows in the box's own
// tree: the driver follows none, at any level of any path it is given, so
// nothing it does reaches outside the directory (each path is checked and used
// in one synchronous step, which nothing of the box can come between; a small
// file's Blob is read then too, from the descriptor so opened: see blob()).

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openAsBlob,
  openSync,
  readSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { decodeOsBytes, encodeOsBytes } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { keepReadOnly, type ExtDriver, type ExtEntry, type ExtHandle } from '../kernel/fs/extfs.ts';

/** A Node.js error as the kernel reports it: its code is an errno's name. */
function hostError(err: unknown): KError {
  if (err instanceof KError) return err;
  const code = (err as { code?: unknown })?.code;
  const errno = typeof code === 'string' && code.startsWith('E') ? (E as Record<string, number>)[code.slice(1)] : undefined;
  return new KError(errno ?? E.IO, String((err as Error)?.message ?? err));
}

/** Runs a sync call of node:fs as the driver's asynchronous one. */
function call<R>(fn: () => R): Promise<R> {
  try {
    return Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(hostError(err));
  }
}

/** The largest file blob() reads into memory at once; a larger one is read by its path when the Blob is read. */
export const BLOB_INLINE = 64 << 20;

/**
 * fchown(2)'s errors where a file's owner may not be set, which replace() leaves as it is: not root, or a group not
 * its own (EPERM); an id the file system cannot keep (EINVAL); no owners there (FAT, some network and FUSE file
 * systems: ENOSYS, ENOTSUP, EOPNOTSUPP). On Windows Node's fchown does nothing.
 */
const OWNER_NOT_SET = new Set(['EPERM', 'EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

/** For tests: the next replace() fails as its new file is written (ENOSPC), or as it is renamed over the old (EIO). */
export const injectReplaceFailure: { at: 'write' | 'rename' | null } = { at: null };

function fail(at: 'write' | 'rename'): void {
  if (injectReplaceFailure.at !== at) return;
  injectReplaceFailure.at = null;
  throw new KError(at === 'write' ? E.NOSPC : E.IO, `${at} failed (test)`);
}

function handle(fd: number): ExtHandle {
  const sync = <R>(fn: () => R): R => {
    try {
      return fn();
    } catch (err) {
      throw hostError(err);
    }
  };
  return {
    read: (pos, len) =>
      sync(() => {
        const buf = new Uint8Array(len);
        const n = readSync(fd, buf, 0, len, pos);
        return n === len ? buf : buf.subarray(0, n);
      }),
    write: (pos, data) =>
      sync(() => {
        for (let done = 0; done < data.byteLength; ) done += writeSync(fd, data, done, data.byteLength - done, pos + done);
      }),
    truncate: (size) => sync(() => ftruncateSync(fd, size)),
    size: () => sync(() => fstatSync(fd).size),
    flush: () => sync(() => fsyncSync(fd)),
    close: () => sync(() => closeSync(fd)),
  };
}

export function hostDirDriver(root: string, readOnly = false): ExtDriver {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st?.isDirectory()) throw new KError(E.NOTDIR, `not a directory: ${root}`);
  // Paths go as bytes: a name that is not UTF-8 stays itself (rawNames: Linux keeps names as bytes).
  const bytesOf = (path: string[]): Buffer => {
    const bytes = encodeOsBytes(join(root, ...path));
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  /**
   * `path` on the host, where each directory on the way is one, not a link (ELOOP) nor anything else (ENOTDIR):
   * the last name is the caller's to use without following it (lstat, O_NOFOLLOW, O_EXCL, rename, unlink, mkdir).
   */
  const at = (path: string[]): Buffer => {
    for (let i = 1; i < path.length; i++) {
      const s = lstatSync(bytesOf(path.slice(0, i)));
      if (!s.isDirectory()) throw new KError(s.isSymbolicLink() ? E.LOOP : E.NOTDIR, `${path.slice(0, i).join('/')} is not a directory of the host`);
    }
    return bytesOf(path);
  };
  /** at(), with what is at `path` a `kind` itself (no link to one), or KError (ELOOP for a link). */
  const own = (path: string[], kind: 'dir' | 'file'): Buffer => {
    const p = at(path);
    const s = lstatSync(p);
    if (kind === 'dir' ? !s.isDirectory() : !s.isFile()) {
      throw new KError(s.isSymbolicLink() ? E.LOOP : kind === 'dir' ? E.NOTDIR : E.INVAL, `${path.join('/')} is not a ${kind === 'dir' ? 'directory' : 'regular file'} of the host`);
    }
    return p;
  };
  return keepReadOnly({
    fstype: 'hostfs',
    readOnly,
    movesDirectories: true,
    rawNames: process.platform === 'linux',
    // Another mount of it (or of a directory in it, or around it) is told by the real path (shared/dir-overlap.ts).
    place: { path: realpathSync(root) },
    list: (path) =>
      call(() => {
        const out: ExtEntry[] = [];
        const dir = path.length === 0 ? bytesOf(path) : own(path, 'dir');
        for (const d of readdirSync(dir, { withFileTypes: true, encoding: 'buffer' })) {
          const name = decodeOsBytes(d.name);
          if (d.isDirectory()) out.push({ name, dir: true, size: 0, mtime: 0 });
          else if (d.isFile() || d.isSymbolicLink()) {
            const p = bytesOf([...path, name]);
            const s = lstatSync(p);
            const link = d.isSymbolicLink() ? decodeOsBytes(readlinkSync(p, { encoding: 'buffer' })) : undefined;
            out.push({ name, dir: false, size: s.size, mtime: s.mtimeMs, ...(link === undefined ? {} : { link }) });
          }
        }
        return out;
      }),
    // Not a link (ELOOP), and a regular file: a FIFO or a device of the host is not opened for the box (O_NONBLOCK).
    open: (path) =>
      call(() => {
        const fd = openSync(at(path), (readOnly ? constants.O_RDONLY : constants.O_RDWR) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        if (fstatSync(fd).isFile()) return handle(fd);
        closeSync(fd);
        throw new KError(E.INVAL, `${path.join('/')} is not a regular file of the host`);
      }),
    // O_EXCL: a link already there is not followed (EEXIST).
    create: (path) => call(() => closeSync(openSync(at(path), 'wx'))),
    mkdir: (path) => call(() => mkdirSync(at(path))),
    remove: (path, recursive) =>
      call(() => {
        const p = at(path);
        if (recursive) rmSync(p, { recursive: true, force: true });
        else if (lstatSync(p).isDirectory()) rmdirSync(p);
        else unlinkSync(p);
      }),
    // A file made beside it (a name of its own: a dot, the name, a random tail), with its permission bits and owner,
    // written, made durable and renamed over it (rename(2) replaces it in one step); what fails takes the new file away.
    replace: (path, data) =>
      call(() => {
        const target = own(path, 'file');
        const was = lstatSync(target);
        const temp = at([...path.slice(0, -1), `.${path[path.length - 1]}.h5box-${randomBytes(6).toString('hex')}`]);
        const fd = openSync(temp, 'wx', was.mode & 0o7777);
        try {
          try {
            fchmodSync(fd, was.mode & 0o7777);
            try {
              fchownSync(fd, was.uid, was.gid);
            } catch (err) {
              // The owner is whoever writes (the same one, unless the file was another's) where it may not be set.
              if (!OWNER_NOT_SET.has((err as { code?: string }).code ?? '')) throw err;
            }
            for (let done = 0; done < data.byteLength; fail('write')) done += writeSync(fd, data, done, data.byteLength - done, done);
            fsyncSync(fd);
          } finally {
            closeSync(fd);
          }
          fail('rename');
          renameSync(temp, target);
        } catch (err) {
          rmSync(temp, { force: true });
          throw err;
        }
      }),
    move: (from, to) =>
      call(() => {
        // rename(2) would replace what is there: the kernel only moves to where nothing is.
        if (lstatSync(at(to), { throwIfNoEntry: false })) throw new KError(E.EXIST);
        renameSync(at(from), at(to));
      }),
    usage: () =>
      call(() => {
        const s = statfsSync(root);
        return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
      }),
    // Up to BLOB_INLINE: read whole, at once, from the descriptor the checks opened. Larger: checked as well, then
    // fs.openAsBlob(), which reads by the path when the Blob is read (no copy, no wait). The box could by then have
    // put a host's link to outside on that path (a rename), but Node reads only a file of the size and modification
    // time it saw: the box sets neither time of a host's file (ExtDriver has no way to), so it cannot make another
    // file pass for this one.
    blob: (path) =>
      call((): Blob | Promise<Blob> => {
        const fd = openSync(at(path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const s = fstatSync(fd);
          if (!s.isFile()) throw new KError(E.INVAL, `${path.join('/')} is not a regular file of the host`);
          if (s.size <= BLOB_INLINE) return new Blob([readFileSync(fd)]);
        } finally {
          closeSync(fd);
        }
        return openAsBlob(own(path, 'file'));
      }).then((b) => b, (err) => Promise.reject(hostError(err))),
    close() {},
  });
}
