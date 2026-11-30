// A FileSystemDirectoryHandle over a directory of the host, for tests under
// Node: what Chromium gives the page for a directory of the user's disk, as
// far as the box uses it (src/shared/dir-access.ts), measured there
// (docs/local-dir.md):
// - getFile() is a snapshot that cannot be read once the file changes
//   (NotReadableError; fs.openAsBlob() behaves so too);
// - createWritable() writes a swap file beside the file ("<name>.crswap")
//   that takes its place when it closes, copying the file first if asked to
//   keep its data;
// - symbolic links are not there (not listed, NotFoundError, nothing made
//   in their place), FIFOs are empty files;
// - errors are DOMExceptions of the same names;
// - isSameEntry() and resolve() go by where the entries are (not by the
//   handle objects): a directory picked twice is the same entry, and one
//   inside it resolves to its names; any other argument is a TypeError.
// `foldCase` makes it behave as the disk of a Windows or macOS host (names
// that differ in case only are one entry); `permission` says what the user
// granted, as queryPermission() would, and can change meanwhile. `metadata`
// and `refuse` make it an embedder's own handle instead: one that tells a
// file's size without reading it (getMetadata()), and refuses writes below
// some directories with an error of its choosing.

import fs from 'node:fs';
import path from 'node:path';
import type { DirHandleLike, FileHandleLike, WritableLike } from '../../src/shared/dir-access.ts';

export interface FakeOptions {
  foldCase?: boolean;
  /** 'granted', 'prompt' or 'denied' for a mode; granted unless it says. */
  permission?: (mode: 'read' | 'readwrite') => string;
  /** Leave out FileSystemFileHandle.move(), as engines that cannot move a file of the user's disk. */
  noMove?: boolean;
  /** Leave out isSameEntry() and resolve(), as a handle of the embedder's own may. */
  noSame?: boolean;
  /** Counts the calls the box makes, by name. */
  calls?: Map<string, number>;
  /** The changes the box makes to the disk, in order: "<call> <path>". */
  log?: string[];
  /** Called once entries() has read the directory at `at`, before it gives what it read: the disk can change meanwhile. */
  listed?: (at: string) => Promise<void> | void;
  /**
   * File handles have getMetadata() (not the File System API's: an embedder's own handle; shared/dir-access.ts);
   * a function gives what it answers instead of the file's size and time (`real`).
   */
  metadata?: boolean | ((real: { size: number; lastModified: number }, at: string) => unknown);
  /**
   * getFile() gives a copy in memory, as a handle over storage elsewhere does (downloaded): it reads as it was
   * however the file changes since, never failing (NotReadableError) as the browser's snapshot does.
   */
  copy?: boolean;
  /**
   * Asked at each read of a snapshot (a File getFile() gave) of the file at `at`: the name of the DOMException the
   * read fails with, none if it says none. Chromium's read of a file that another writer's createWritable() is
   * replacing right then fails so, with NotFoundError (docs/local-dir.md).
   */
  reading?: (at: string) => string | undefined;
  /** Waited for as a writable at `at` closes, before the file takes what was written (a writing back that takes a while). */
  closing?: (at: string) => Promise<void> | void;
  /** The name of the DOMException that a change at `at` (made, written, moved, removed) fails with; none if it says none. */
  refuse?: (at: string) => string | undefined;
  /**
   * Names beyond ASCII are the directory they are in, as Chromium on Linux has them in a locale that is not
   * UTF-8: getFileHandle() throws TypeMismatchError, getDirectoryHandle() gives the directory, removeEntry()
   * removes it, entries() leaves them out.
   */
  asciiOnly?: boolean;
}

const NON_ASCII = /[^\x00-\x7f]/;

const dom = (name: string, message = name): DOMException => new DOMException(message, name);

function count(o: FakeOptions, call: string, at?: string): void {
  o.calls?.set(call, (o.calls.get(call) ?? 0) + 1);
  if (at !== undefined) o.log?.push(`${call} ${at}`);
}

function allowed(o: FakeOptions, mode: 'read' | 'readwrite', at?: string): void {
  if ((o.permission?.(mode) ?? 'granted') !== 'granted') throw dom('NotAllowedError', 'The request is not allowed by the user agent or the platform in the current context.');
  const refused = at === undefined ? undefined : o.refuse?.(at);
  if (refused) throw dom(refused, `${refused} (test): ${at}`);
}

function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || /[/\\]/.test(name)) throw new TypeError(`Name is not allowed: ${name}`);
}

const fold = (n: string): string => n.normalize('NFC').toLowerCase();

/** Where an entry is on the host, its links resolved (as long as it is there). */
function real(at: string): string {
  try {
    return fs.realpathSync(at);
  } catch {
    return path.resolve(at);
  }
}

/** A handle of these, or what Chromium throws for anything else. */
function handleOf(other: unknown, call: string): FakeDir | FakeFile {
  if (other instanceof FakeDir || other instanceof FakeFile) return other;
  throw new TypeError(`Failed to execute '${call}': parameter 1 is not of type 'FileSystemHandle'.`);
}

/** FileSystemHandle.isSameEntry(): the same kind, at the same place. */
async function sameEntry(self: FakeDir | FakeFile, other: unknown): Promise<boolean> {
  const o = handleOf(other, 'isSameEntry');
  return o.kind === self.kind && real(o.at) === real(self.at);
}

/** The name `name` has in directory `dir` (another case of it, if the disk folds case), or null. */
function find(o: FakeOptions, dir: string, name: string): string | null {
  if (!o.foldCase) return fs.existsSync(path.join(dir, name)) || isLink(path.join(dir, name)) ? name : null;
  for (const n of fs.readdirSync(dir)) if (fold(n) === fold(name)) return n;
  return null;
}

function isLink(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

class FakeFile implements FileHandleLike {
  readonly kind = 'file' as const;
  readonly name: string;
  readonly at: string;
  private readonly o: FakeOptions;
  move?: (dir: DirHandleLike, name: string) => Promise<void>;
  getMetadata?: () => Promise<{ size: number; lastModified: number }>;
  isSameEntry?: (other: unknown) => Promise<boolean>;

  constructor(at: string, name: string, o: FakeOptions) {
    this.at = at;
    this.name = name;
    this.o = o;
    if (!o.noSame) this.isSameEntry = (other) => sameEntry(this, other);
    const metadata = o.metadata;
    if (metadata) {
      this.getMetadata = async () => {
        count(o, 'getMetadata');
        allowed(o, 'read');
        const st = fs.statSync(this.at, { throwIfNoEntry: false });
        if (!st?.isFile() && !st?.isFIFO()) throw dom('NotFoundError');
        const real = { size: st.isFIFO() ? 0 : st.size, lastModified: Math.floor(st.mtimeMs) };
        return (metadata === true ? real : metadata(real, this.at)) as typeof real;
      };
    }
    if (!o.noMove) {
      this.move = async (dir, name) => {
        count(o, 'move', `${this.at} -> ${path.join((dir as FakeDir).at, name)}`);
        allowed(o, 'readwrite', this.at);
        allowed(o, 'readwrite', path.join((dir as FakeDir).at, name));
        checkName(name);
        const to = path.join((dir as FakeDir).at, name);
        if (!fs.existsSync(this.at)) throw dom('NotFoundError');
        fs.renameSync(this.at, to);
      };
    }
  }

  async getFile(): Promise<File> {
    count(this.o, 'getFile');
    allowed(this.o, 'read');
    const st = fs.statSync(this.at, { throwIfNoEntry: false });
    if (!st?.isFile() && !st?.isFIFO()) throw dom('NotFoundError');
    const blob = st.isFIFO() ? new Blob([]) : this.o.copy ? new Blob([fs.readFileSync(this.at)]) : await fs.openAsBlob(this.at);
    const file = new File([blob], this.name, { lastModified: Math.floor(st.mtimeMs) });
    const { reading } = this.o;
    if (!reading) return file;
    // The full box reads a part of it at a time (slice().arrayBuffer()), the lite box all of it (arrayBuffer()).
    const failing = <B extends Blob>(blob: B): B => {
      const read = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = () => {
        const why = reading(this.at);
        return why ? Promise.reject(dom(why)) : read();
      };
      return blob;
    };
    const slice = file.slice.bind(file);
    file.slice = (...range) => failing(slice(...range));
    return failing(file);
  }

  async createWritable(options: { keepExistingData?: boolean } = {}): Promise<WritableLike> {
    count(this.o, options.keepExistingData ? 'createWritable(keep)' : 'createWritable', this.at);
    allowed(this.o, 'readwrite', this.at);
    if (!fs.existsSync(this.at)) throw dom('NotFoundError');
    const swap = `${this.at}.crswap`;
    if (options.keepExistingData) fs.copyFileSync(this.at, swap);
    else fs.writeFileSync(swap, '');
    const fd = fs.openSync(swap, 'r+');
    let done = false;
    const end = (): void => {
      if (done) throw dom('TypeError', 'the stream is closed');
      done = true;
      fs.closeSync(fd);
    };
    return {
      write: async ({ position, data }) => {
        allowed(this.o, 'readwrite');
        // A view's whole buffer, its offset and length ignored: what WebKit's stream does, the strictest of the three
        // browsers (shared/dir-access.ts hands over views of all of their buffers).
        const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data.buffer as ArrayBuffer);
        for (let off = 0; off < bytes.byteLength; ) off += fs.writeSync(fd, bytes, off, bytes.byteLength - off, position + off);
      },
      truncate: async (size) => fs.ftruncateSync(fd, size),
      close: async () => {
        end();
        allowed(this.o, 'readwrite');
        await this.o.closing?.(this.at);
        fs.renameSync(swap, this.at);
      },
      abort: async () => {
        end();
        fs.rmSync(swap, { force: true });
      },
    };
  }
}

class FakeDir implements DirHandleLike {
  readonly kind = 'directory' as const;
  readonly name: string;
  readonly at: string;
  private readonly o: FakeOptions;
  isSameEntry?: (other: unknown) => Promise<boolean>;
  /** FileSystemDirectoryHandle.resolve(): the names from here down to `possibleDescendant` ([] for itself), null if it is not below. */
  resolve?: (possibleDescendant: unknown) => Promise<string[] | null>;

  constructor(at: string, name: string, o: FakeOptions) {
    this.at = at;
    this.name = name;
    this.o = o;
    if (o.noSame) return;
    this.isSameEntry = (other) => sameEntry(this, other);
    this.resolve = async (other) => {
      const rel = path.relative(real(this.at), real(handleOf(other, 'resolve').at));
      if (rel === '') return [];
      return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel.split(path.sep);
    };
  }

  private entry(name: string): { at: string; st: fs.Stats } | null {
    checkName(name);
    if (this.o.asciiOnly && NON_ASCII.test(name)) return { at: this.at, st: fs.lstatSync(this.at) };
    const actual = find(this.o, this.at, name);
    if (actual === null) return null;
    const at = path.join(this.at, actual);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    // Symbolic links are not there.
    return st && !st.isSymbolicLink() ? { at, st } : null;
  }

  async getDirectoryHandle(name: string, options: { create?: boolean } = {}): Promise<DirHandleLike> {
    count(this.o, options.create ? 'getDirectoryHandle(create)' : 'getDirectoryHandle', options.create ? path.join(this.at, name) : undefined);
    allowed(this.o, options.create ? 'readwrite' : 'read');
    const e = this.entry(name);
    if (e) {
      if (!e.st.isDirectory()) throw dom('TypeMismatchError');
      return new FakeDir(e.at, name, this.o);
    }
    if (!options.create || isLink(path.join(this.at, name))) throw dom('NotFoundError');
    allowed(this.o, 'readwrite', path.join(this.at, name));
    fs.mkdirSync(path.join(this.at, name));
    return new FakeDir(path.join(this.at, name), name, this.o);
  }

  async getFileHandle(name: string, options: { create?: boolean } = {}): Promise<FileHandleLike> {
    count(this.o, options.create ? 'getFileHandle(create)' : 'getFileHandle', options.create ? path.join(this.at, name) : undefined);
    allowed(this.o, options.create ? 'readwrite' : 'read');
    const e = this.entry(name);
    if (e) {
      if (e.st.isDirectory()) throw dom('TypeMismatchError');
      return new FakeFile(e.at, name, this.o);
    }
    // Nor is anything made where a symbolic link is (Chromium's LocalFileUtil answers NOT_FOUND for links).
    if (!options.create || isLink(path.join(this.at, name))) throw dom('NotFoundError');
    allowed(this.o, 'readwrite', path.join(this.at, name));
    fs.writeFileSync(path.join(this.at, name), '');
    return new FakeFile(path.join(this.at, name), name, this.o);
  }

  async removeEntry(name: string, options: { recursive?: boolean } = {}): Promise<void> {
    count(this.o, 'removeEntry', path.join(this.at, name));
    allowed(this.o, 'readwrite', path.join(this.at, name));
    const e = this.entry(name);
    if (!e) throw dom('NotFoundError');
    if (e.st.isDirectory() && !options.recursive && fs.readdirSync(e.at).length > 0) throw dom('InvalidModificationError');
    fs.rmSync(e.at, { recursive: true, force: true });
  }

  async *entries(): AsyncIterable<[string, DirHandleLike | FileHandleLike]> {
    count(this.o, 'entries');
    allowed(this.o, 'read');
    if (!fs.existsSync(this.at)) throw dom('NotFoundError');
    const read = fs.readdirSync(this.at, { withFileTypes: true });
    await this.o.listed?.(this.at);
    for (const d of read) {
      if (d.isSymbolicLink() || (this.o.asciiOnly && NON_ASCII.test(d.name))) continue;
      const at = path.join(this.at, d.name);
      yield [d.name, d.isDirectory() ? new FakeDir(at, d.name, this.o) : new FakeFile(at, d.name, this.o)];
    }
  }

  async queryPermission(descriptor: { mode: 'read' | 'readwrite' }): Promise<string> {
    return this.o.permission?.(descriptor.mode) ?? 'granted';
  }
}

/** A directory handle over `root`, a directory of the host. */
export function fakeDirHandle(root: string, options: FakeOptions = {}): DirHandleLike {
  return new FakeDir(root, path.basename(root), options);
}

/** A record of FileSystemObserver's, as far as shared/dir-access.ts reads it. */
export interface ObserverRecord {
  type: string;
  relativePathComponents: string[];
  relativePathMovedFrom?: string[] | null;
}

/**
 * FileSystemObserver for these handles: set as globalThis.FileSystemObserver,
 * it tells the box what changes below the directory, as Chromium tells it
 * (shared/dir-access.ts), from a non-recursive fs.watch() on each directory
 * there. (Node's recursive fs.watch() on Linux stops telling of a file once
 * another is moved over it, as git does with its index; Chromium does not.)
 * `tell` hands the observers made meanwhile records of a test's own;
 * `{ watch: false }` has them tell nothing else. `uninstall` takes the global
 * away; the observers made stay until the box disconnects them.
 */
export function installFakeObserver(options: { watch?: boolean } = {}): { tell(records: ObserverRecord[]): void; uninstall(): void } {
  const observers = new Set<FakeObserver>();
  class FakeObserver {
    private readonly cb: (records: ObserverRecord[]) => void;
    private readonly watchers = new Map<string, fs.FSWatcher>();
    private root = '';
    constructor(cb: (records: ObserverRecord[]) => void) {
      this.cb = cb;
    }
    async observe(handle: DirHandleLike, opts: { recursive: boolean }): Promise<void> {
      this.root = (handle as FakeDir).at;
      observers.add(this);
      if (options.watch !== false) this.watch(this.root, opts.recursive);
    }
    tell(records: ObserverRecord[]): void {
      this.cb(records);
    }
    disconnect(): void {
      observers.delete(this);
      this.unwatch(this.root);
    }
    private components(at: string): string[] {
      const rel = path.relative(this.root, at);
      return rel === '' ? [] : rel.split(path.sep);
    }
    /** Watches directory `at` (and those below it, `recursive`), unless it is gone meanwhile. */
    private watch(at: string, recursive: boolean): void {
      if (this.watchers.has(at)) return;
      try {
        const w = fs.watch(at, (event, name) => {
          // The directory itself went (or another is there now): its parent tells.
          if (!fs.statSync(at, { throwIfNoEntry: false })?.isDirectory()) return this.unwatch(at);
          if (!name) return this.cb([{ type: 'unknown', relativePathComponents: this.components(at) }]);
          const p = path.join(at, name);
          if (event === 'change') return this.cb([{ type: 'modified', relativePathComponents: this.components(p) }]);
          const st = fs.lstatSync(p, { throwIfNoEntry: false });
          if (!st?.isDirectory()) this.unwatch(p);
          else if (recursive) this.watch(p, true);
          this.cb([{ type: st ? 'appeared' : 'disappeared', relativePathComponents: this.components(p) }]);
        });
        w.on('error', () => this.unwatch(at));
        this.watchers.set(at, w);
        if (recursive) for (const d of fs.readdirSync(at, { withFileTypes: true })) if (d.isDirectory()) this.watch(path.join(at, d.name), true);
      } catch {
        this.unwatch(at);
      }
    }
    private unwatch(at: string): void {
      for (const [p, w] of this.watchers) {
        if (p !== at && !p.startsWith(at + path.sep)) continue;
        w.close();
        this.watchers.delete(p);
      }
    }
  }
  const g = globalThis as { FileSystemObserver?: unknown };
  const before = g.FileSystemObserver;
  g.FileSystemObserver = FakeObserver;
  return {
    tell: (records) => {
      for (const o of observers) o.tell(records);
    },
    uninstall: () => {
      g.FileSystemObserver = before;
    },
  };
}
