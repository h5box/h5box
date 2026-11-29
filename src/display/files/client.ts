// The box's files as the desktop's own views ask for them (docs/desktop.md 文件窗口): the display's call `files`
// (kernel/page-files.ts: what a program of the box's root may read, changes made with the page's cred, which holds no
// grant), through the screen's calls. A large file goes in pieces of CHUNK bytes, so that neither side holds a whole
// one: read as Blobs, which the browser keeps, written a piece at a time (the first makes the file, the rest append).

import type { PageFileEntry, PageId, PageOwner, PageStamp } from '../../kernel/page-files.ts';
import type { DisplayCall } from '../page.ts';

export type FileEntry = PageFileEntry;
/** What a file was when it was copied (kernel/page-files.ts PageStamp): what removes it only if it is still so. */
export type Stamp = PageStamp;
/** Which thing a path names (kernel/page-files.ts PageId): what an undo takes back only if it is still there. */
export type Id = PageId;
/** The thing an entry is. */
export const idOf = (e: FileEntry): Id => ({ type: e.type, dev: e.dev, ino: e.ino });

/** The most bytes one read or write call moves (kernel/page-files.ts CHUNK). */
export const CHUNK = 1 << 20;
/** The most entries one list() gives (kernel/page-files.ts LIST_MAX). */
export const LIST_MAX = 10_000;

/** A failure of a call: its errno's name ('ENOENT'), as the kernel's message starts with it. */
export const codeOf = (err: unknown): string => /^E[A-Z0-9]+/.exec(String((err as Error)?.message ?? err))?.[0] ?? 'EIO';

/** The directory `path` is in, and its last name. */
export const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';
export const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
/** `name` in directory `dir`. */
export const join = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`);
/** Whether `path` is `dir` or inside it. */
export const within = (path: string, dir: string): boolean => path === dir || dir === '/' || path.startsWith(`${dir}/`);
/** Whether an entry is a directory, or a symbolic link to one. */
export const isDir = (e: Pick<FileEntry, 'type' | 'targetType'>): boolean => e.type === 'directory' || (e.type === 'symlink' && e.targetType === 'directory');

/** The box's files: paths are absolute; failures are Errors whose message starts with the errno's name. */
export interface Files {
  /** The most entries one list() gives: a listing of as many may have more. */
  readonly page: number;
  /** A directory's entries by name (as code units order them): the first `page` of them, or of those after the name `after`. */
  list(path: string, after?: string): Promise<FileEntry[]>;
  /** What `path` is, a symbolic link followed (`link`: the link itself). */
  stat(path: string, link?: boolean): Promise<FileEntry>;
  /** How far below directory `dir` the directory `path` is (0: it is `dir`, -1: not below it): by what they are, whatever the paths to them. */
  within(path: string, dir: string): Promise<number>;
  /** EBUSY where something is mounted on `path` or anywhere in what it holds (what remove() refuses, asked first). */
  unmounted(path: string): Promise<void>;
  /** Whether what is in directory `path` can be changed (not on a read-only file system, nor a mount that needs a grant). */
  writable(path: string): Promise<boolean>;
  /** At most `length` bytes (CHUNK at most) from `offset`. */
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  /** The whole file, read in pieces; `progress` hears the bytes read so far, and stops it by answering false. */
  blob(path: string, type?: string, progress?: (bytes: number) => boolean): Promise<Blob | null>;
  /**
   * All of a file (EFBIG past `max` bytes, CHUNK at most), and what it was as it was read: what save() is to find it
   * still; its permission bits and owner, what it is made with again where it is gone; whether its place is read-only
   * (not one that needs a grant first).
   */
  load(path: string, max: number): Promise<{ data: Uint8Array; stamp: Stamp; owner: PageOwner; readOnly: boolean }>;
  /**
   * `data` in place of all a file had, or nothing changed (kernel/page-files.ts save()): only if it is still as `expect`
   * says (ESTALE otherwise); 'new': made where nothing is (EEXIST otherwise), with `owner`'s bits and owner where given;
   * 'any': whatever file is there. What it is then, as the save left it.
   */
  save(path: string, data: Uint8Array, expect: Stamp | 'new' | 'any', owner?: PageOwner): Promise<Stamp>;
  /** One piece (CHUNK at most): `how` 'new' makes the file (EEXIST where anything is there), 'append' adds to it. */
  write(path: string, data: Uint8Array, how: 'new' | 'append'): Promise<void>;
  /** EEXIST where anything is there; `parents`: those not there made on the way (0755), and none where it is a directory. `mode`: its permission bits (0755). */
  mkdir(path: string, how?: { parents?: boolean; mode?: number }): Promise<void>;
  /**
   * Nothing is replaced: EEXIST where `to` is there (`exclusive: false`: replaced, a link itself, as rename(2)). `whole`: EBUSY where something is mounted in what `from` holds (it
   * would go with it); `expect`: ESTALE unless `from` is still that thing. Looked at in the step that renames.
   */
  rename(from: string, to: string, how?: { whole?: boolean; expect?: Id; exclusive?: false }): Promise<void>;
  /**
   * A directory with all it holds (EBUSY where something is mounted on it or in it: nothing removed); with `expect`, only what is still as it says: a directory that is empty (ENOTEMPTY
   * otherwise), anything else as it was when copied (ESTALE otherwise).
   */
  remove(path: string, expect?: Stamp): Promise<void>;
  /** Anything but a directory (EISDIR), a link itself. */
  unlink(path: string): Promise<void>;
  /**
   * A piece of a file: its bytes from `offset`, at most `length`, into `to`, which the piece at 0 makes (EEXIST where
   * anything is there; a symbolic link whole, as one) and the others add to. What `from` is as the piece begins: the copy
   * is whole once offset + length reaches its size.
   */
  copy(from: string, to: string, offset: number, length: number): Promise<Stamp>;
}

/** The files through `call` (the display's `files`), listed `page` entries a call. */
export function boxFiles(call: DisplayCall, page = LIST_MAX): Files {
  const files = <T>(op: string, ...args: unknown[]): Promise<T> => call('files', op, ...args) as Promise<T>;
  return {
    page,
    list: (path, after) => files('list', path, { after, limit: page }),
    stat: (path, link) => files('stat', path, link ? { link } : undefined),
    within: (path, dir) => files('within', path, dir),
    unmounted: (path) => files('unmounted', path),
    writable: (path) => files('writable', path),
    read: (path, offset, length) => files('read', path, { offset, length }),
    async blob(path, type = '', progress) {
      const parts: Blob[] = [];
      for (let at = 0; ; ) {
        const piece = await files<Uint8Array>('read', path, { offset: at, length: CHUNK });
        if (piece.byteLength) parts.push(new Blob([piece as Uint8Array<ArrayBuffer>]));
        at += piece.byteLength;
        if (progress && !progress(at)) return null;
        if (piece.byteLength < CHUNK) return new Blob(parts, { type });
      }
    },
    load: (path, max) => files('load', path, { max }),
    save: (path, data, expect, owner) => files('save', path, data, expect === 'new' ? { create: true, ...owner } : expect === 'any' ? { overwrite: true } : { expect }),
    write: (path, data, how) => files('write', path, data, how === 'new' ? { exclusive: true } : { append: true }),
    mkdir: (path, how) => files('mkdir', path, how && { recursive: how.parents, mode: how.mode }),
    rename: (from, to, how) => files('rename', from, to, { exclusive: true, ...how }),
    remove: (path, expect) => files('remove', path, expect ? { expect } : { recursive: true }),
    unlink: (path) => files('remove', path),
    copy: (from, to, offset, length) => files('copy', from, to, { offset, length }),
  };
}
