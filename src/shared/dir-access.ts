// A directory that the page picked (showDirectoryPicker(), a dropped
// folder's getAsFileSystemHandle()) as the kernel's driver for it uses it
// (kernel/fs/localdir.ts): by paths of names below it, through the
// asynchronous interface of the File System API only. getFile() gives a
// snapshot of a file, createWritable() replaces one whole when it closes;
// the sync access handles of the origin private file system are not there
// for other directories. Any FileSystemDirectoryHandle will do (one of OPFS
// takes the same path, which is how the tests drive it).
//
// The same interface reaches across a MessagePort (serveAccess, portAccess)
// for a box in a frame on another origin: the page's handle cannot go there
// (it does not deserialize in another origin), so the page keeps it and
// does the box's file operations, and the frame never sees more than the
// directory it was given. A lite box's worker always takes a directory so
// (lite/dirfs.ts), which is how a handle of the embedder's own (an object
// with the interface, not one to clone) reaches it.

import { E, KError } from './errno.ts';
import { handedIfBlob } from './handoff.ts';

/** What the File System API's errors (DOMException names) mean as errnos; any other name is EIO. */
const ERRNO: Record<string, number> = {
  NotFoundError: E.NOENT,
  // The browser's handles: something else holds the file, a lock (fsError()). WebKit says InvalidStateError.
  NoModificationAllowedError: E.BUSY,
  InvalidStateError: E.BUSY,
  QuotaExceededError: E.NOSPC,
  // Firefox's name for it when a truncate() goes beyond the quota.
  NS_ERROR_FILE_NO_DEVICE_SPACE: E.NOSPC,
  TypeMismatchError: E.NOTDIR,
  InvalidModificationError: E.NOTEMPTY,
  // A name the engine does not take.
  TypeError: E.INVAL,
  // The user took the permission back, or never gave it.
  NotAllowedError: E.ACCES,
  SecurityError: E.ACCES,
  // The file changed or went since it was read (a stale snapshot).
  NotReadableError: E.IO,
  // A handle of the embedder's own, over storage elsewhere (docs/local-dir.md, 自己写的目录句柄).
  TimeoutError: E.TIMEDOUT,
  NotSupportedError: E.OPNOTSUPP,
};

/**
 * An error of the File System API as the kernel reports it. `busy` says why for EBUSY. `own`: an error of a
 * handle of the embedder's own (not the browser's: browserHandle()), whose NoModificationAllowedError is the
 * DOM's word for what may not be changed (a subtree it keeps read-only): EROFS. The browser's handles throw
 * it only where something else holds the file, a lock: createWritable() and createSyncAccessHandle() (the File
 * System spec's shared and exclusive locks), and move(), removeEntry(), remove() of a file a sync access
 * handle or a writer is open on, or of a directory with one inside (Chromium 153): EBUSY. Which it is is
 * told by the root handle, once, as handleAccess() takes it.
 */
export function fsError(err: unknown, how: { busy?: string; own?: boolean } = {}): KError {
  if (err instanceof KError) return err;
  const e = err as { name?: string; message?: string };
  const errno = how.own && e?.name === 'NoModificationAllowedError' ? E.ROFS : (ERRNO[e?.name ?? ''] ?? E.IO);
  return new KError(errno, errno === E.BUSY && how.busy ? how.busy : `${e?.name}: ${e?.message}`);
}

/**
 * Whether `err` is what the read of a file's snapshot (getFile()) fails with while the file is there: the file
 * changed outside since the snapshot was taken (NotReadableError), or another writer's createWritable() is replacing
 * it right then (NotFoundError: Chromium, 9 in 100 reads of a file the page writes over and over). Both boxes take
 * the snapshot again then, at most SNAPSHOT_RETAKES times a read; a file that is gone fails at its new snapshot.
 */
export function snapshotUnreadable(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'NotReadableError' || name === 'NotFoundError';
}
export const SNAPSHOT_RETAKES = 3;

/**
 * Whether `handle` is the browser's own FileSystemHandle, of a directory or a file (of this realm: the
 * page's, or that of the kernel's worker it was cloned into), not an object of the embedder's with its
 * interface (DirHandleLike, FileHandleLike). Only the browser's can be cloned into a worker, its errors mean
 * what fsError() says of them, and it is not asked for getMetadata().
 */
export function browserHandle(handle: unknown): boolean {
  const Native = (globalThis as { FileSystemHandle?: abstract new () => unknown }).FileSystemHandle;
  return typeof Native === 'function' && handle instanceof Native;
}

// --- the parts of the File System API used here (a test can make its own) ------------------

export interface WritableLike {
  write(op: { type: 'write'; position: number; data: Uint8Array | Blob }): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

export interface FileHandleLike {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<WritableLike>;
  move?(dir: DirHandleLike, name: string): Promise<void>;
  /**
   * Not the File System API's: the file's size (a safe integer, not
   * negative) and when it last changed (ms, a finite number), without its
   * contents. A handle of the embedder's own whose getFile() costs a download
   * (remote storage) has it, so that listing a directory and stat() read no
   * file. getFile() stands in where it is not there, where it gives anything
   * else, and for the browser's own handles (never asked); what it throws is
   * the file's error, as getFile()'s would be.
   */
  getMetadata?(): Promise<{ size: number; lastModified: number }>;
}

export interface DirHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DirHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileHandleLike>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, DirHandleLike | FileHandleLike]>;
  queryPermission?(descriptor: { mode: 'read' | 'readwrite' }): Promise<string>;
  /**
   * Optional, as FileSystemHandle's: whether `other` is the same directory. With resolve(), how a box tells that
   * two mounts reach the same directory, or one a directory inside the other, so that a file is one file
   * whichever reaches it (docs/local-dir.md, 同一个目录挂在两处). Without them only the same object mounted twice
   * is told: two of the embedder's own handles of one directory are two directories to the box, and cp or mv of a
   * file onto itself from one to the other empties or removes it. What they throw counts as no.
   */
  isSameEntry?(other: DirHandleLike): Promise<boolean>;
  /** Optional, as FileSystemDirectoryHandle's: the names from this directory down to `possibleDescendant` ([] for itself), null if it is not in it. */
  resolve?(possibleDescendant: DirHandleLike): Promise<string[] | null>;
}

// --- the interface --------------------------------------------------------------------------

/** An entry of a directory: files with their size and the time they last changed (ms). */
export interface DirListing {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
}

/** Writes to a file, which takes them when the writer closes (createWritable()). */
export interface DirWriter {
  write(pos: number, data: Uint8Array): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** What changed outside: an entry from the directory, whose contents changed, or that appeared or went. */
export interface DirChange {
  path: string[];
  type: 'modified' | 'appeared' | 'disappeared';
}

/** Paths are names below the directory (never "", "." or ".."); errors are KErrors. */
export interface DirAccess {
  /** The directory's own name. */
  readonly name: string;
  list(path: string[]): Promise<DirListing[]>;
  /** What is at `path`, null if nothing is. */
  stat(path: string[]): Promise<DirListing | null>;
  /** A file as it is now: a File that cannot be read any more (NotReadableError) once the file changes. */
  file(path: string[]): Promise<File>;
  /** Makes an empty file or directory where nothing is (EEXIST otherwise). */
  create(path: string[], dir: boolean): Promise<void>;
  remove(path: string[], recursive: boolean): Promise<void>;
  /** Moves a file to where nothing is. */
  move(from: string[], to: string[]): Promise<void>;
  /** Writes a file, from empty unless `keep` (which copies what it holds first). */
  writer(path: string[], keep: boolean): Promise<DirWriter>;
  /**
   * Whether names that differ in case only name the same entry (the disk of
   * a Windows or macOS host), found out from a name the directory has (the
   * one at `path` if given): null if there is none with letters yet. Makes
   * nothing to find out.
   */
  foldsCase(path?: string[]): Promise<boolean | null>;
  /**
   * Tells `changed` what changes outside as it hears of it ("unknown":
   * anything may have; "stopped": it can tell no more). Resolves with whether
   * it can tell at all (FileSystemObserver).
   */
  watch(changed: (changes: DirChange[] | 'unknown' | 'stopped') => void): Promise<boolean>;
  close(): void;
}

/**
 * How long what a box knows of a directory (its entries, their sizes and times) stands before it is checked
 * again, where the directory cannot say what changes: a full box's (kernel/fs/extfs.ts) and a lite box's
 * (lite/dirfs.ts).
 */
export const RECHECK_MS = 1000;
/** Swap files Chromium writes beside a file while a writer is open on it. */
const SWAP_SUFFIX = '.crswap';
/** getFile() calls at once when listing a directory. */
const LIST_PARALLEL = 256;
/** Entries foldsCase() looks through for a name with letters. */
const CASE_LOOK = 200;

const NON_ASCII = /[^\x00-\x7f]/;
/** Looked up (never made) to find out whether names beyond ASCII work: nothing should be there by this name. */
const NAME_PROBE = 'é.h5box-name-probe';

/**
 * Where the directory `root` cannot take names beyond ASCII, a check that rejects paths with one with EILSEQ.
 * Chromium on Linux, where its process has no UTF-8 locale, makes each such name the directory it is in:
 * getFileHandle() throws TypeMismatchError, getDirectoryHandle() gives that directory and removeEntry() removes
 * it, so an error after the call would come too late. The answer is found out once, the first time a path has
 * such a name (a healthy browser answers NotFoundError); paths of ASCII names alone never wait for it.
 */
export function nameCheck(root: DirHandleLike): (paths: unknown[]) => Promise<void> | null {
  let known: Promise<void> | null = null;
  return (paths) => {
    if (!paths.some((p) => Array.isArray(p) && p.some((n) => typeof n === 'string' && NON_ASCII.test(n)))) return null;
    known ??= root.getFileHandle(NAME_PROBE).then(
      () => {},
      (err: { name?: string }) => {
        // Anything else is for the calls themselves to report.
        if (err?.name !== 'TypeMismatchError') return;
        const why = 'this browser takes no file names beyond ASCII here: its process has no UTF-8 locale (start it with LANG=C.UTF-8)';
        console.warn(`h5box: ${root.name}: ${why}`);
        throw new KError(E.ILSEQ, why);
      },
    );
    return known;
  };
}

/** Whether `name` is one name of a path (the port carries paths from the frame, which is not trusted). */
function validName(name: unknown): name is string {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name);
}

function checkPath(path: unknown): string[] {
  if (!Array.isArray(path) || !path.every(validName)) throw new KError(E.INVAL, 'not a path below the directory');
  return path;
}

/**
 * `data` as a view of all of its buffer. WebKit's FileSystemWritableFileStream.write() writes a view's
 * whole ArrayBuffer, its byteOffset and byteLength ignored (a subarray(0, 21) of 28 bytes writes 28);
 * the box's writes are such views (localdir.ts, Extents.list()).
 */
function wholeView(data: Uint8Array): Uint8Array {
  return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
}

/** FileSystemObserver (Chromium), where there is one. */
interface ObserverRecord {
  type: string;
  relativePathComponents: string[];
  relativePathMovedFrom?: string[] | null;
}
type ObserverCtor = new (cb: (records: ObserverRecord[]) => void) => {
  observe(handle: DirHandleLike, options: { recursive: boolean }): Promise<void>;
  disconnect(): void;
};

/**
 * The directory `root` as a DirAccess. Fails with EACCES unless the page has
 * the permission the mount needs (requestPermission() wants a user gesture,
 * which the box does not have).
 */
export async function handleAccess(root: DirHandleLike, readOnly: boolean): Promise<DirAccess> {
  if (root?.kind !== 'directory' || typeof root.getFileHandle !== 'function') {
    throw new KError(E.NOTDIR, 'not a FileSystemDirectoryHandle');
  }
  const mode = readOnly ? 'read' : 'readwrite';
  // Where it cannot say (no queryPermission), the calls themselves will.
  const state = await root.queryPermission?.({ mode }).catch(() => 'granted');
  if (state !== undefined && state !== 'granted') {
    throw new KError(E.ACCES, `no ${mode} permission for ${root.name}: call requestPermission({ mode: '${mode}' }) in a user gesture first`);
  }
  // The embedder's own: its NoModificationAllowedError, anywhere below, is EROFS (fsError()).
  const own = !browserHandle(root);
  const names = nameCheck(root);
  const guard = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => (names(args)?.then(() => fn(...args)) ?? fn(...args)).catch((err) => Promise.reject(fsError(err, { own })));
  const writing = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    readOnly ? (): Promise<R> => Promise.reject(new KError(E.ROFS)) : guard(fn);

  // Handles by path ("a/b"), so that a path is not walked again for each operation (handles go by
  // path: one still names what is there after it was made again outside).
  const dirs = new Map<string, Promise<DirHandleLike>>();
  const files = new Map<string, Promise<FileHandleLike>>();
  const dir = (path: string[]): Promise<DirHandleLike> => {
    if (path.length === 0) return Promise.resolve(root);
    const key = path.join('/');
    let d = dirs.get(key);
    if (!d) {
      d = dir(path.slice(0, -1)).then((parent) => parent.getDirectoryHandle(path[path.length - 1]));
      d.catch(() => dirs.delete(key));
      dirs.set(key, d);
    }
    return d;
  };
  /** What moved or went: forget it and what is below it. */
  const forget = (path: string[]): void => {
    const key = path.join('/');
    for (const map of [dirs, files]) for (const k of [...map.keys()]) if (k === key || k.startsWith(`${key}/`)) map.delete(k);
  };
  const parent = (path: string[]): Promise<DirHandleLike> => dir(path.slice(0, -1));
  const last = (path: string[]): string => path[path.length - 1];
  const fileHandle = (path: string[]): Promise<FileHandleLike> => {
    const key = path.join('/');
    let h = files.get(key);
    if (!h) {
      h = parent(path).then((d) => d.getFileHandle(last(path)));
      h.catch(() => files.delete(key));
      files.set(key, h);
    }
    return h;
  };
  /** Uses the handle of the file at `path`; forgets it if that fails (the file went, or is a directory now). */
  const withFile = async <R>(path: string[], fn: (h: FileHandleLike) => Promise<R>): Promise<R> => {
    try {
      return await fn(await fileHandle(path));
    } catch (err) {
      files.delete(path.join('/'));
      throw err;
    }
  };
  /** Whether `name` names something in `d`. */
  const exists = (d: DirHandleLike, name: string): Promise<boolean> =>
    d.getFileHandle(name).then(
      () => true,
      (err: { name?: string }) => {
        if (err?.name === 'TypeMismatchError') return true;
        if (err?.name === 'NotFoundError') return false;
        throw err;
      },
    );
  /**
   * A file's size and time: without reading it where a handle of the embedder's says them (getMetadata()),
   * from a snapshot otherwise (which reads nothing of the browser's). Not asked of the browser's handles (a
   * method of that name they may have one day need not mean this), and what does not look like a size and a
   * time is not taken: getFile() then, without an error. What getMetadata() throws is the file's error.
   */
  const metadata = async (h: FileHandleLike): Promise<{ size: number; lastModified: number }> => {
    if (typeof h.getMetadata === 'function' && !browserHandle(h)) {
      const m = (await h.getMetadata()) as { size?: unknown; lastModified?: unknown } | null | undefined;
      const { size, lastModified } = m ?? {};
      if (typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 && typeof lastModified === 'number' && Number.isFinite(lastModified)) {
        return { size, lastModified };
      }
    }
    return h.getFile();
  };
  let stop: (() => void) | null = null;

  return {
    name: root.name,
    list: guard(async (path) => {
      const out: DirListing[] = [];
      let files: FileHandleLike[] = [];
      const stat = async (batch: FileHandleLike[]): Promise<void> => {
        await Promise.all(
          batch.map((h) =>
            metadata(h).then(
              (f) => void out.push({ name: h.name, dir: false, size: f.size, mtime: f.lastModified }),
              (err: { name?: string }) => {
                // Gone meanwhile.
                if (err?.name !== 'NotFoundError') throw err;
              },
            ),
          ),
        );
      };
      for await (const [name, h] of (await dir(path)).entries()) {
        if (name.endsWith(SWAP_SUFFIX)) continue;
        if (h.kind === 'directory') out.push({ name, dir: true, size: 0, mtime: 0 });
        else {
          files.push(h as FileHandleLike);
          if (files.length >= LIST_PARALLEL) {
            await stat(files);
            files = [];
          }
        }
      }
      await stat(files);
      return out;
    }),
    stat: guard(async (path) => {
      const name = last(path);
      try {
        const f = await withFile(path, metadata);
        return { name, dir: false, size: f.size, mtime: f.lastModified };
      } catch (err) {
        const why = (err as { name?: string })?.name;
        if (why === 'NotFoundError') return null;
        if (why !== 'TypeMismatchError') throw err;
        return { name, dir: true, size: 0, mtime: 0 };
      }
    }),
    file: guard((path) => withFile(path, (h) => h.getFile())),
    create: writing(async (path, isDir: boolean) => {
      const d = await parent(path);
      const name = last(path);
      // getFileHandle({ create }) would open what is there: someone else may have made it since the box looked.
      if (await exists(d, name)) throw new KError(E.EXIST);
      if (isDir) return void (await d.getDirectoryHandle(name, { create: true }));
      const key = path.join('/');
      const h = d.getFileHandle(name, { create: true });
      files.set(key, h);
      h.catch(() => files.delete(key));
      await h;
    }),
    remove: writing(async (path, recursive: boolean) => {
      forget(path);
      await (await parent(path)).removeEntry(last(path), { recursive });
    }),
    move: writing(async (from, to) => {
      const h = await fileHandle(from);
      forget(from);
      const target = await parent(to);
      if (typeof h.move === 'function') {
        try {
          return await h.move(target, last(to));
        } catch (err) {
          // Engines that cannot move this file (another directory, the user's disk): copied below.
          if (!['NotSupportedError', 'TypeError', 'InvalidModificationError'].includes((err as Error)?.name)) throw err;
        }
      }
      const data = await h.getFile();
      const w = await (await target.getFileHandle(last(to), { create: true })).createWritable();
      try {
        await w.write({ type: 'write', position: 0, data });
        await w.close();
      } catch (err) {
        await w.abort().catch(() => {});
        throw err;
      }
      await (await parent(from)).removeEntry(last(from));
    }),
    writer: writing(async (path, keep: boolean) => {
      const w = await withFile(path, (h) => {
        // Engines without it cannot write files of a directory handle at all.
        if (typeof h.createWritable !== 'function') throw new KError(E.ROFS, 'this browser cannot write through a directory handle (no createWritable())');
        return h.createWritable({ keepExistingData: keep });
      });
      return {
        write: guard((pos: number, data: Uint8Array) => w.write({ type: 'write', position: pos, data: wholeView(data) })),
        truncate: guard((size: number) => w.truncate(size)),
        close: guard(() => w.close()),
        abort: guard(() => w.abort()),
      };
    }),
    foldsCase: guard(async (path?: string[]) => {
      /** Whether the entry `name` of `d` is there under the other case of its name too; null: the name has no letters. */
      const finds = (d: DirHandleLike, name: string, isDir: boolean): Promise<boolean> | null => {
        const other = name.toUpperCase() !== name ? name.toUpperCase() : name.toLowerCase();
        // A name whose other case is another length (ß, SS) tells nothing for sure.
        if (other === name || other.length !== name.length || name.endsWith(SWAP_SUFFIX)) return null;
        return (isDir ? d.getDirectoryHandle(other) : d.getFileHandle(other)).then(
          () => true,
          () => false,
        );
      };
      if (path) {
        const e = await (await parent(path)).getFileHandle(last(path)).then(
          () => false,
          (err: { name?: string }) => (err?.name === 'TypeMismatchError' ? true : null),
        );
        if (e === null) return null;
        return (await finds(await parent(path), last(path), e)) ?? null;
      }
      // A name the directory has, with letters in it: the top first, then a little way down. Nothing is
      // made to find out: where there is no such name, the box asks again once one appears.
      const queue = [root];
      for (let seen = 0; queue.length > 0 && seen < CASE_LOOK; ) {
        const d = queue.shift()!;
        for await (const [name, h] of d.entries()) {
          const found = finds(d, name, h.kind === 'directory');
          if (found) return found;
          if (h.kind === 'directory') queue.push(h as DirHandleLike);
          if (++seen >= CASE_LOOK) break;
        }
      }
      return null;
    }),
    async watch(changed) {
      const Observer = (globalThis as { FileSystemObserver?: ObserverCtor }).FileSystemObserver;
      if (typeof Observer !== 'function') return false;
      const observer = new Observer((records) => {
        const out: DirChange[] = [];
        for (const r of records) {
          const path = r.relativePathComponents;
          if (r.type === 'modified' || r.type === 'appeared' || r.type === 'disappeared') out.push({ path, type: r.type });
          else if (r.type === 'moved') {
            if (r.relativePathMovedFrom) out.push({ path: r.relativePathMovedFrom, type: 'disappeared' });
            out.push({ path, type: 'appeared' });
          } else return changed(r.type === 'errored' ? 'stopped' : 'unknown');
        }
        // Swap files come and go with every write.
        const real = out.filter((c) => !c.path[c.path.length - 1]?.endsWith(SWAP_SUFFIX));
        if (real.length > 0) changed(real);
      });
      try {
        await observer.observe(root, { recursive: true });
      } catch {
        return false;
      }
      stop = () => observer.disconnect();
      return true;
    },
    close() {
      stop?.();
      stop = null;
      dirs.clear();
      files.clear();
    },
  };
}

// --- across a MessagePort (a box in a frame) -----------------------------------------------

interface Request {
  id: number;
  op: string;
  args: unknown[];
}

interface Reply {
  id: number;
  result?: unknown;
  error?: { name?: string; message: string; errno?: number };
  /** id 0: what changed outside (watch). */
  changes?: DirChange[] | 'unknown' | 'stopped';
}

/**
 * Does the file operations that come in on `port` (from portAccess() in the
 * box's kernel) on `access`, until the box closes it. What comes in is not
 * trusted: paths are checked to be names below the directory.
 */
export function serveAccess(access: DirAccess, port: MessagePort): void {
  const writers = new Map<number, DirWriter>();
  let nextWriter = 1;
  const writer = (id: unknown): DirWriter => {
    const w = writers.get(id as number);
    if (!w) throw new KError(E.BADF);
    return w;
  };
  const bytes = (data: unknown): Uint8Array => {
    if (!(data instanceof Uint8Array)) throw new KError(E.INVAL);
    return data;
  };
  const num = (n: unknown): number => {
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new KError(E.INVAL);
    return n;
  };
  const ops: Record<string, (args: unknown[]) => Promise<unknown>> = {
    list: ([p]) => access.list(checkPath(p)),
    stat: ([p]) => access.stat(checkPath(p)),
    // A handle of the embedder's own may give any Blob (shared/handoff.ts).
    file: ([p]) => access.file(checkPath(p)).then(handedIfBlob),
    create: ([p, dir]) => access.create(checkPath(p), dir === true),
    remove: ([p, recursive]) => access.remove(checkPath(p), recursive === true),
    move: ([from, to]) => access.move(checkPath(from), checkPath(to)),
    foldsCase: ([p]) => access.foldsCase(p === undefined ? undefined : checkPath(p)),
    watch: () => access.watch((changes) => port.postMessage({ id: 0, changes } satisfies Reply)),
    writer: async ([p, keep]) => {
      writers.set(nextWriter, await access.writer(checkPath(p), keep === true));
      return nextWriter++;
    },
    write: ([w, pos, data]) => writer(w).write(num(pos), bytes(data)),
    truncate: ([w, size]) => writer(w).truncate(num(size)),
    close: async ([w]) => {
      const it = writer(w);
      writers.delete(w as number);
      await it.close();
    },
    abort: async ([w]) => {
      const it = writer(w);
      writers.delete(w as number);
      await it.abort();
    },
  };
  port.onmessage = (ev: MessageEvent) => {
    const { id, op, args } = (ev.data ?? {}) as Request;
    if (op === 'end') {
      for (const w of writers.values()) void w.abort().catch(() => {});
      access.close();
      port.close();
      return;
    }
    Promise.resolve()
      .then(() => {
        const fn = Object.hasOwn(ops, op) ? ops[op] : null;
        if (!fn || !Array.isArray(args)) throw new KError(E.INVAL, `no operation ${op}`);
        return fn(args);
      })
      .then(
        (result) => {
          try {
            port.postMessage({ id, result } satisfies Reply);
          } catch (err) {
            // What a handle of the embedder's gave does not clone (a getFile() that is no File or Blob): an error, not a call that never ends.
            fail(new KError(E.IO, `what the directory handle gave cannot go to the box (${(err as Error)?.name}: ${(err as Error)?.message})`));
          }
        },
        (err) => fail(err),
      );
    function fail(err: unknown): void {
      const e = err as { name?: string; message?: string; errno?: number };
      port.postMessage({ id, error: { name: e?.name, message: String(e?.message ?? err), errno: err instanceof KError ? err.errno : undefined } } satisfies Reply);
    }
  };
}

/** The other end of serveAccess(): a DirAccess whose operations the page does. */
export function portAccess(port: MessagePort, name: string): DirAccess {
  let nextId = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: unknown) => void }>();
  let changed: ((changes: DirChange[] | 'unknown' | 'stopped') => void) | null = null;
  port.onmessage = (ev: MessageEvent) => {
    const reply = ev.data as Reply;
    if (reply.id === 0) {
      if (reply.changes) changed?.(reply.changes);
      return;
    }
    const p = pending.get(reply.id);
    if (!p) return;
    pending.delete(reply.id);
    if (!reply.error) p.resolve(reply.result);
    else if (reply.error.errno) p.reject(new KError(reply.error.errno, reply.error.message));
    else p.reject(fsError(reply.error));
  };
  const call = <T>(op: string, ...args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      port.postMessage({ id, op, args } satisfies Request);
    });
  return {
    name,
    list: (path) => call('list', path),
    stat: (path) => call('stat', path),
    file: (path) => call('file', path),
    create: (path, dir) => call('create', path, dir),
    remove: (path, recursive) => call('remove', path, recursive),
    move: (from, to) => call('move', from, to),
    foldsCase: (path) => call('foldsCase', path),
    async writer(path, keep) {
      const w = await call<number>('writer', path, keep);
      return {
        write: (pos, data) => call('write', w, pos, data),
        truncate: (size) => call('truncate', w, size),
        close: () => call('close', w),
        abort: () => call('abort', w),
      };
    },
    watch(cb) {
      changed = cb;
      return call('watch');
    },
    close() {
      port.postMessage({ id: 0, op: 'end', args: [] } satisfies Request);
      port.close();
      for (const p of pending.values()) p.reject(new KError(E.IO, 'the directory was unmounted'));
      pending.clear();
    },
  };
}
