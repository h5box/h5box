// window.h5box's calls (dist/portal.app.js, docs/app-packages.md 第 5 步): what a package's page loads the first time it
// uses window.h5box (the shim's app-stub.ts defines it). Each call goes to the screen, the page's parent window, as an
// AppCall with a MessagePort of its own (shared/app-api.ts), and its answer comes on that port. A large file goes in
// pieces of FILE_CHUNK bytes: read() and blob() ask for one piece at a time, write() sends one at a time (the first
// creates or truncates the file, the rest append), so that neither side holds a whole file; blob() keeps the pieces
// as Blobs, which the browser stores, not the page.

import { APP_CALL, APP_GLOBAL, APP_VERSION, FILE_CHUNK, type AppCall, type AppReply, type FileOp } from '../shared/app-api.ts';

/** A file as list() and stat() give it. */
export interface FileEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  /** Permission bits (0o7777). */
  mode: number;
  mtimeMs: number;
  /** A symbolic link's (list() does not follow them): what it points to, and what that is. */
  target?: string;
  targetType?: 'file' | 'directory' | 'other' | 'missing';
}

/** window.h5box.files: the box's files as its root has them. Paths are absolute; failures are H5BoxErrors (code, errno). */
export interface PageFiles {
  /** The file's bytes; with `length`, at most that many from `offset`. */
  read(path: string, options?: { offset?: number; length?: number }): Promise<Uint8Array>;
  /** The file as a Blob (to download it, or show it), read in pieces. */
  blob(path: string, options?: { type?: string }): Promise<Blob>;
  /**
   * Creates or truncates the file with `data` (a string as UTF-8), sent in pieces; `append`: adds to its end;
   * `exclusive`: creates it only, EEXIST where anything is there (not with `append`: EINVAL).
   */
  write(path: string, data: string | Uint8Array | ArrayBuffer | Blob, options?: { append?: boolean; exclusive?: boolean }): Promise<void>;
  /** What directory `path` holds (not . and ..), symbolic links as themselves. */
  list(path: string): Promise<FileEntry[]>;
  /** What `path` is, following a symbolic link. */
  stat(path: string): Promise<FileEntry>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  /** Renames or moves (to another directory); EXDEV between file systems. */
  rename(from: string, to: string): Promise<void>;
  /** A directory only with `recursive` (EISDIR otherwise). */
  remove(path: string, options?: { recursive?: boolean }): Promise<void>;
  /** Copies in the box (a directory only with `recursive`); `to` must not be there (EEXIST). */
  copy(from: string, to: string, options?: { recursive?: boolean }): Promise<void>;
}

/** What portal.app.js leaves at Symbol.for(APP_GLOBAL). */
export interface AppScript {
  version: number;
  files: PageFiles;
}

/** A failure of a call: its errno and name (as the embedder's H5BoxError, api/link.ts). */
export class H5BoxError extends Error {
  readonly code: string;
  readonly errno: number;
  constructor(message: string, code: string, errno: number) {
    super(message);
    this.name = 'H5BoxError';
    this.code = code;
    this.errno = errno;
  }
}

/** Posts `op` to the screen (`parent`: the page's parent window) and waits for its answer. */
export function appCall(parent: Window | null, op: FileOp, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!parent || parent === globalThis.window) {
      reject(new H5BoxError("EOPNOTSUPP: window.h5box works in a package's web window, and this page is not in one", 'EOPNOTSUPP', 95));
      return;
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = (ev: MessageEvent) => {
      channel.port1.close();
      const r = ev.data as AppReply;
      if (r?.ok === true) resolve(r.value);
      else reject(new H5BoxError(String(r?.message ?? 'EIO'), typeof r?.code === 'string' ? r.code : 'EIO', typeof r?.errno === 'number' ? r.errno : 5));
    };
    const message: AppCall = { type: APP_CALL, op, args };
    parent.postMessage(message, location.origin, [channel.port2]);
  });
}

const encoder = new TextEncoder();

/** window.h5box.files, calling through `call`. */
export function pageFiles(call: (op: FileOp, args: unknown[]) => Promise<unknown>): PageFiles {
  /** The pieces of `path` from `offset`, `length` bytes at most (all of it: until a short piece). */
  async function* pieces(path: string, offset: number, length: number): AsyncGenerator<Uint8Array> {
    for (let left = length; left > 0; ) {
      const want = Math.min(FILE_CHUNK, left);
      const piece = (await call('read', [path, { offset, length: want }])) as Uint8Array;
      if (piece.byteLength === 0) return;
      yield piece;
      offset += piece.byteLength;
      left -= piece.byteLength;
      if (piece.byteLength < want) return;
    }
  }
  return {
    async read(path, options = {}) {
      const offset = options.offset ?? 0;
      const parts: Uint8Array[] = [];
      for await (const p of pieces(path, offset, options.length ?? Number.MAX_SAFE_INTEGER)) parts.push(p);
      if (parts.length === 1) return parts[0];
      const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let at = 0;
      for (const p of parts) out.set(p, (at += p.byteLength) - p.byteLength);
      return out;
    },
    async blob(path, options = {}) {
      const parts: Blob[] = [];
      for await (const p of pieces(path, 0, Number.MAX_SAFE_INTEGER)) parts.push(new Blob([p as Uint8Array<ArrayBuffer>]));
      return new Blob(parts, { type: options.type ?? '' });
    },
    async write(path, data, options = {}) {
      // The first piece as asked (exclusive: makes the file), the rest after it.
      let how: { append?: boolean; exclusive?: boolean } = { append: options.append === true, ...(options.exclusive === true && { exclusive: true }) };
      const send = async (piece: Uint8Array): Promise<void> => {
        await call('write', [path, piece, how]);
        how = { append: true };
      };
      if (data instanceof Blob) {
        if (data.size === 0) return send(new Uint8Array(0));
        for (let at = 0; at < data.size; at += FILE_CHUNK) await send(new Uint8Array(await data.slice(at, at + FILE_CHUNK).arrayBuffer()));
        return;
      }
      const bytes = typeof data === 'string' ? encoder.encode(data) : data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      if (!(bytes instanceof Uint8Array)) throw new H5BoxError('EINVAL: data: not a string, Uint8Array, ArrayBuffer or Blob', 'EINVAL', 22);
      if (bytes.byteLength === 0) return send(bytes);
      for (let at = 0; at < bytes.byteLength; at += FILE_CHUNK) await send(bytes.subarray(at, at + FILE_CHUNK));
    },
    list: (path) => call('list', [path]) as Promise<FileEntry[]>,
    stat: (path) => call('stat', [path]) as Promise<FileEntry>,
    mkdir: async (path, options = {}) => void (await call('mkdir', [path, { recursive: options.recursive === true }])),
    rename: async (from, to) => void (await call('rename', [from, to])),
    remove: async (path, options = {}) => void (await call('remove', [path, { recursive: options.recursive === true }])),
    copy: async (from, to, options = {}) => void (await call('copy', [from, to, { recursive: options.recursive === true }])),
  };
}

// As a script of a package's page (portal.app.js): what the shim's window.h5box calls.
if (typeof window === 'object' && typeof document === 'object') {
  const script: AppScript = { version: APP_VERSION, files: pageFiles((op, args) => appCall(window.parent, op, args)) };
  (globalThis as Record<symbol, AppScript>)[Symbol.for(APP_GLOBAL)] ??= script;
}
