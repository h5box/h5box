// The box's files as the desktop's own views ask for them (docs/desktop.md 文件窗口): the display's call `files`
// (kernel/page-files.ts: what a program of the box's root may read, changes made with the page's cred, which holds no
// grant), through the screen's calls. A large file goes in pieces of CHUNK bytes, so that neither side holds a whole
// one: read as Blobs, which the browser keeps, written a piece at a time (the first makes the file, the rest append).

import type { PageFileEntry } from '../../kernel/page-files.ts';
import type { DisplayCall } from '../page.ts';

export type FileEntry = PageFileEntry;

/** The most bytes one read or write call moves (kernel/page-files.ts CHUNK). */
export const CHUNK = 1 << 20;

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
  list(path: string): Promise<FileEntry[]>;
  /** What `path` is, a symbolic link followed. */
  stat(path: string): Promise<FileEntry>;
  /** At most `length` bytes (CHUNK at most) from `offset`. */
  read(path: string, offset: number, length: number): Promise<Uint8Array>;
  /** The whole file, read in pieces; `progress` hears the bytes read so far, and stops it by answering false. */
  blob(path: string, type?: string, progress?: (bytes: number) => boolean): Promise<Blob | null>;
  /** One piece (CHUNK at most): `how` 'new' makes the file (EEXIST where anything is there), 'append' adds to it. */
  write(path: string, data: Uint8Array, how: 'new' | 'append'): Promise<void>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** A directory with all it holds. */
  remove(path: string): Promise<void>;
  /** A file or a symbolic link; `to` must not be there (EEXIST). */
  copy(from: string, to: string): Promise<void>;
}

/** The files through `call` (the display's `files`). */
export function boxFiles(call: DisplayCall): Files {
  const files = <T>(op: string, ...args: unknown[]): Promise<T> => call('files', op, ...args) as Promise<T>;
  return {
    list: (path) => files('list', path),
    stat: (path) => files('stat', path),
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
    write: (path, data, how) => files('write', path, data, how === 'new' ? { exclusive: true } : { append: true }),
    mkdir: (path) => files('mkdir', path),
    rename: (from, to) => files('rename', from, to),
    remove: (path) => files('remove', path, { recursive: true }),
    copy: (from, to) => files('copy', from, to),
  };
}
