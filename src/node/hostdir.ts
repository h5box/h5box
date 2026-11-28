// A directory of the host as external storage (kernel/fs/extfs.ts), under
// Node: what OPFS is in a browser, with the same semantics in the box, so the
// same tests run on both. The box sees regular files and directories only:
// symbolic links (which could lead out of the directory), devices, FIFOs and
// sockets of the host are left out.

import { randomBytes } from 'node:crypto';
import {
  closeSync,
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
  readdirSync,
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
import type { ExtDriver, ExtEntry, ExtHandle } from '../kernel/fs/extfs.ts';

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
  const at = (path: string[]): Buffer => {
    const bytes = encodeOsBytes(join(root, ...path));
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  return {
    fstype: 'hostfs',
    readOnly,
    movesDirectories: true,
    rawNames: process.platform === 'linux',
    // Another mount of it (or of a directory in it, or around it) is told by the real path (shared/dir-overlap.ts).
    place: { path: realpathSync(root) },
    list: (path) =>
      call(() => {
        const out: ExtEntry[] = [];
        for (const d of readdirSync(at(path), { withFileTypes: true, encoding: 'buffer' })) {
          const name = decodeOsBytes(d.name);
          if (d.isDirectory()) out.push({ name, dir: true, size: 0, mtime: 0 });
          else if (d.isFile()) {
            const s = lstatSync(at([...path, name]));
            out.push({ name, dir: false, size: s.size, mtime: s.mtimeMs });
          }
        }
        return out;
      }),
    open: (path) => call(() => handle(openSync(at(path), readOnly ? 'r' : 'r+'))),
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
        const target = at(path);
        const was = lstatSync(target);
        if (!was.isFile()) throw new KError(E.INVAL, `${path.join('/')} is not a regular file`);
        const temp = at([...path.slice(0, -1), `.${path[path.length - 1]}.h5box-${randomBytes(6).toString('hex')}`]);
        const fd = openSync(temp, 'wx', was.mode & 0o7777);
        try {
          try {
            fchmodSync(fd, was.mode & 0o7777);
            try {
              fchownSync(fd, was.uid, was.gid);
            } catch (err) {
              // Not allowed (not root): the owner is whoever writes; the same one, unless the file was another's.
              if ((err as { code?: string }).code !== 'EPERM') throw err;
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
    blob: (path) => openAsBlob(at(path)).catch((err) => Promise.reject(hostError(err))),
    close() {},
  };
}
