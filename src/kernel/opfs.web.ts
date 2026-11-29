// The browser's origin private file system (OPFS) as external storage
// (fs/extfs.ts), from the kernel worker: a directory of it that the embedder
// names is mounted into the box. Files are read and written in place through
// sync access handles. A handle locks its file: another tab or box cannot
// open the file meanwhile (EBUSY), and the kernel parks a file it moves or
// removes while open (extfs.ts). Web Locks keep two boxes from mounting the
// same directory, or one inside the other, at once.
//
// What the three engines do differently (measured, tests/e2e/browser-quirks.mjs):
// only Firefox and WebKit move directories; WebKit takes move() with both of
// its arguments only, and names "InvalidStateError" what the others call
// "NoModificationAllowedError" (a handle is open elsewhere); Chromium refuses
// "\" in names, and in its temporary profiles (incognito, Playwright's
// browser.newContext()) silently ignores a truncate() beyond what it holds in
// memory (a limit that depends on the machine's) and answers a write() that
// does not fit with a count that is not one (2^32 - 8): sizes and counts are
// checked. Firefox throws NS_ERROR_FILE_NO_DEVICE_SPACE where the others throw
// QuotaExceededError.

import { fsError, nameCheck, type DirHandleLike } from '../shared/dir-access.ts';
import { E, KError } from '../shared/errno.ts';
import { keepReadOnly, type ExtDriver, type ExtEntry, type ExtHandle } from './fs/extfs.ts';

/** An error of the File System API as the kernel reports it. */
function opfsError(err: unknown): KError {
  return fsError(err, { busy: 'the file is open in another tab or box' });
}

/** FileSystemHandle.move(), which the DOM types do not have yet. */
interface Movable {
  move(dir: FileSystemDirectoryHandle, name: string): Promise<void>;
}

const LOCK_PREFIX = 'h5box-opfs:';
/** How long a mount waits for another box to let go: after a reload, the previous page's may not be gone yet. */
const LOCK_WAIT_MS = 3000;

/**
 * Takes the Web Locks of a mount of `names`: shared ones on the directories
 * above, an exclusive one on the directory itself. Resolves with what lets
 * them go; EBUSY if another box holds one.
 */
async function lockDirectory(names: string[]): Promise<() => void> {
  const locks = (navigator as { locks?: LockManager }).locks;
  const held: (() => void)[] = [];
  const release = (): void => {
    for (const done of held.splice(0)) done();
  };
  if (!locks) return release;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), LOCK_WAIT_MS);
  try {
    for (let i = 1; i <= names.length; i++) {
      const mode: LockMode = i < names.length ? 'shared' : 'exclusive';
      const got = await new Promise<boolean>((resolve) => {
        locks
          .request(LOCK_PREFIX + names.slice(0, i).join('/'), { mode, signal: abort.signal }, () => {
            // Held until the mount goes.
            return new Promise<void>((done) => {
              held.push(done);
              resolve(true);
            });
          })
          .catch(() => resolve(false));
      });
      if (!got) {
        release();
        throw new KError(E.BUSY, `${names.join('/')} of the origin private file system is mounted in another box`);
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return release;
}

/** A sync access handle as the kernel's handle. */
function handle(h: FileSystemSyncAccessHandle): ExtHandle {
  return {
    read(pos, len) {
      const buf = new Uint8Array(len);
      const n = h.read(buf, { at: pos });
      if (n > len) throw new KError(E.IO, 'the storage failed to read');
      return n === len ? buf : buf.subarray(0, n);
    },
    write(pos, data) {
      let n: number;
      try {
        n = h.write(data, { at: pos });
      } catch (err) {
        throw opfsError(err);
      }
      // Chromium's temporary profiles answer a write that does not fit with 2^32 - 8.
      if (n !== data.byteLength) throw new KError(E.NOSPC);
    },
    truncate(size) {
      try {
        h.truncate(size);
      } catch (err) {
        throw opfsError(err);
      }
      // ... and ignore a truncate() that does not.
      if (h.getSize() !== size) throw new KError(E.NOSPC);
    },
    size: () => h.getSize(),
    flush: () => h.flush(),
    close: () => h.close(),
  };
}

/**
 * Opens `directory` ("a/b": below the root of the origin's OPFS, never the
 * root itself, which holds the embedding origin's other files) as external
 * storage, creating it unless the mount is read-only.
 */
export async function opfsDriver(directory: string, readOnly: boolean): Promise<ExtDriver> {
  const names = directory.split('/').filter((n) => n !== '' && n !== '.');
  if (names.length === 0 || names.includes('..')) {
    throw new KError(E.INVAL, 'name a directory below the root of the origin private file system');
  }
  const storage = navigator.storage;
  if (!storage?.getDirectory) throw new KError(E.NODEV, 'this browser has no origin private file system');
  let top = await storage.getDirectory().catch((err: unknown) => {
    // WebKit's temporary profiles have none (UnknownError).
    throw new KError(E.NODEV, `the origin private file system is not available: ${(err as Error)?.message ?? err}`);
  });
  const unlock = await lockDirectory(names);
  try {
    // Unchecked, a name the browser cannot take would mount the directory above it.
    await nameCheck(top as unknown as DirHandleLike)([names]);
    for (const name of names) top = await top.getDirectoryHandle(name, { create: !readOnly });
  } catch (err) {
    unlock();
    throw opfsError(err);
  }

  // Directories by path ("a/b"), so that a deep path is not walked again for each file.
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  const dir = (path: string[]): Promise<FileSystemDirectoryHandle> => {
    if (path.length === 0) return Promise.resolve(top);
    const key = path.join('/');
    let d = dirs.get(key);
    if (!d) {
      d = dir(path.slice(0, -1)).then((parent) => parent.getDirectoryHandle(path[path.length - 1]));
      d.catch(() => dirs.delete(key));
      dirs.set(key, d);
    }
    return d;
  };
  /** A directory that moved or went: forget it and what is below it. */
  const forget = (path: string[]): void => {
    const key = path.join('/');
    for (const k of [...dirs.keys()]) if (k === key || k.startsWith(`${key}/`)) dirs.delete(k);
  };
  const file = async (path: string[]): Promise<FileSystemFileHandle> =>
    (await dir(path.slice(0, -1))).getFileHandle(path[path.length - 1]);
  const checked = nameCheck(top as unknown as DirHandleLike);
  const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => (checked(args)?.then(() => fn(...args)) ?? fn(...args)).catch((err) => Promise.reject(opfsError(err)));
  const movesDirectories = typeof (top as unknown as Partial<Movable>).move === 'function';

  return keepReadOnly({
    fstype: 'opfs',
    readOnly,
    movesDirectories,
    // A directory handle mounted too may be this directory, or in it (shared/dir-overlap.ts).
    place: { handle: top as unknown as DirHandleLike },
    list: guard(async (path) => {
      const out: ExtEntry[] = [];
      const files: Promise<void>[] = [];
      for await (const [name, h] of (await dir(path)).entries()) {
        if (h.kind === 'directory') out.push({ name, dir: true, size: 0, mtime: 0 });
        else files.push((h as FileSystemFileHandle).getFile().then((f) => void out.push({ name, dir: false, size: f.size, mtime: f.lastModified })));
      }
      await Promise.all(files);
      return out;
    }),
    open: guard(async (path) => handle(await (await file(path)).createSyncAccessHandle())),
    // A writer's swap file takes the file's place as it closes, or is dropped (the box's own access handle is closed by then).
    replace: guard(async (path, data) => {
      const h = (await file(path)) as FileSystemFileHandle & { createWritable?(o?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileStream> };
      if (typeof h.createWritable !== 'function') throw new KError(E.OPNOTSUPP, 'this browser cannot replace a file of OPFS whole (no createWritable())');
      const w = await h.createWritable({ keepExistingData: false });
      try {
        await w.write(data as Uint8Array<ArrayBuffer>);
        await w.close();
      } catch (err) {
        await w.abort().catch(() => {});
        throw err;
      }
    }),
    create: guard(async (path) => void (await (await dir(path.slice(0, -1))).getFileHandle(path[path.length - 1], { create: true }))),
    mkdir: guard(async (path) => void (await (await dir(path.slice(0, -1))).getDirectoryHandle(path[path.length - 1], { create: true }))),
    remove: guard(async (path, recursive) => {
      forget(path);
      await (await dir(path.slice(0, -1))).removeEntry(path[path.length - 1], { recursive });
    }),
    move: guard(async (from, to) => {
      const parent = await dir(from.slice(0, -1));
      const name = from[from.length - 1];
      const h = await parent.getFileHandle(name).catch(async (err: unknown) => {
        if ((err as Error)?.name !== 'TypeMismatchError') throw err;
        return parent.getDirectoryHandle(name);
      });
      forget(from);
      await (h as unknown as Movable).move(await dir(to.slice(0, -1)), to[to.length - 1]);
    }),
    usage: guard(async () => {
      const { quota = 0, usage = 0 } = await storage.estimate();
      return { total: quota, free: quota - usage };
    }),
    blob: guard(async (path) => (await file(path)).getFile()),
    close: unlock,
  });
}
