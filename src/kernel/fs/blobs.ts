// Blobs as a read-only external storage (fs/extfs.ts): files that the page
// picked or dropped (File objects), or any Blob, appear in the box without
// being read into memory. A read takes the range it needs from the Blob
// (blob.slice().arrayBuffer()), in chunks that a small cache shared by the
// mount keeps, and reads ahead of a file read in order.

import { E, KError } from '../../shared/errno.ts';
import type { ExtDriver, ExtEntry, ExtHandle } from './extfs.ts';

/** A file of a Blob mount: its path below the mount point ("a/b.txt") and contents; null: a directory (an empty one dropped). */
export interface BlobFile {
  path: string;
  blob: Blob | null;
}

/** Bytes a chunk holds, and chunks the cache keeps for all the mount's files. */
const CHUNK = 1 << 20;
const CACHED_CHUNKS = 16;
/** Chunks read ahead of a read that continues the previous one. */
const AHEAD = 2;

interface Dir {
  dirs: Map<string, Dir>;
  files: Map<string, Blob>;
}

/** The names of a path below the mount point; "." and empty names are skipped. */
function names(path: string): string[] {
  const out = path.split('/').filter((n) => n !== '' && n !== '.');
  if (out.length === 0 || out.includes('..')) throw new KError(E.INVAL, `not a path below the mount point: ${path}`);
  return out;
}

function mtimeOf(blob: Blob): number {
  const t = (blob as { lastModified?: number }).lastModified;
  return typeof t === 'number' ? t : 0;
}

const readOnly = (): Promise<never> => Promise.reject(new KError(E.ROFS));

export function blobDriver(files: BlobFile[]): ExtDriver {
  const root: Dir = { dirs: new Map(), files: new Map() };
  let total = 0;
  for (const f of files) {
    const path = names(f.path);
    let dir = root;
    for (const name of f.blob ? path.slice(0, -1) : path) {
      if (dir.files.has(name)) throw new KError(E.NOTDIR, f.path);
      let next = dir.dirs.get(name);
      if (!next) dir.dirs.set(name, (next = { dirs: new Map(), files: new Map() }));
      dir = next;
    }
    if (!f.blob) continue;
    const name = path[path.length - 1];
    if (dir.dirs.has(name)) throw new KError(E.ISDIR, f.path);
    total += f.blob.size - (dir.files.get(name)?.size ?? 0);
    dir.files.set(name, f.blob);
  }

  const dirAt = (path: string[]): Dir => {
    let dir = root;
    for (const name of path) {
      const next = dir.dirs.get(name);
      if (!next) throw new KError(E.NOENT);
      dir = next;
    }
    return dir;
  };
  const blobAt = (path: string[]): Blob => {
    const blob = dirAt(path.slice(0, -1)).files.get(path[path.length - 1]);
    if (!blob) throw new KError(E.NOENT);
    return blob;
  };

  const cache = new ChunkCache();

  return {
    fstype: 'blobfs',
    readOnly: true,
    movesDirectories: false,
    async list(path) {
      const dir = dirAt(path);
      const out: ExtEntry[] = [];
      for (const name of dir.dirs.keys()) out.push({ name, dir: true, size: 0, mtime: 0 });
      for (const [name, blob] of dir.files) out.push({ name, dir: false, size: blob.size, mtime: mtimeOf(blob) });
      return out;
    },
    async open(path): Promise<ExtHandle> {
      const blob = blobAt(path);
      const reader = cache.reader(blob);
      return {
        asyncReads: true,
        read(pos, len) {
          const data = reader.read(pos, len);
          // A File whose file changed or went away on disk (NotReadableError).
          return data instanceof Promise ? data.catch((err) => Promise.reject(new KError(E.IO, String(err?.message ?? err)))) : data;
        },
        write: () => {
          throw new KError(E.ROFS);
        },
        truncate: () => {
          throw new KError(E.ROFS);
        },
        size: () => blob.size,
        flush() {},
        close: () => reader.drop(),
      };
    },
    create: readOnly,
    mkdir: readOnly,
    remove: readOnly,
    move: readOnly,
    async usage() {
      return { total, free: 0 };
    },
    async blob(path) {
      return blobAt(path);
    },
    close: () => cache.clear(),
  };
}

/** Reads a Blob in pieces, fewer bytes at its end; errors are the Blob's (NotReadableError: its file changed on disk). */
export interface BlobReader {
  read(pos: number, len: number): Uint8Array | Promise<Uint8Array>;
  /** Forgets the Blob's chunks. */
  drop(): void;
}

/**
 * Chunks of Blobs, for the Blobs of a mount to share: a read takes the
 * chunks it needs (blob.slice().arrayBuffer()), those cached answer at once,
 * and a read that goes on where the last one ended reads ahead.
 */
export class ChunkCache {
  /** Keys are "<blob number>:<chunk>", in the order last used. */
  private readonly chunks = new Map<string, Promise<Uint8Array> | Uint8Array>();
  private nextBlob = 0;

  private chunk(id: number, blob: Blob, index: number): Promise<Uint8Array> | Uint8Array {
    const key = `${id}:${index}`;
    let c = this.chunks.get(key);
    if (c) {
      this.chunks.delete(key);
    } else {
      const p = blob
        .slice(index * CHUNK, Math.min(blob.size, (index + 1) * CHUNK))
        .arrayBuffer()
        .then(
          (buf) => {
            const bytes = new Uint8Array(buf);
            if (this.chunks.get(key) === p) this.chunks.set(key, bytes);
            return bytes;
          },
          (err) => {
            this.chunks.delete(key);
            throw err;
          },
        );
      c = p;
    }
    this.chunks.set(key, c);
    for (const k of this.chunks.keys()) {
      if (this.chunks.size <= CACHED_CHUNKS) break;
      this.chunks.delete(k);
    }
    return c;
  }

  reader(blob: Blob): BlobReader {
    const id = this.nextBlob++;
    let next = -1;
    return {
      read: (pos, len) => {
        len = Math.max(0, Math.min(len, blob.size - pos));
        if (len === 0) return new Uint8Array(0);
        const first = Math.floor(pos / CHUNK);
        const last = Math.floor((pos + len - 1) / CHUNK);
        const parts: (Promise<Uint8Array> | Uint8Array)[] = [];
        for (let i = first; i <= last; i++) parts.push(this.chunk(id, blob, i));
        // A read that goes on where the last one ended: the next chunks will be wanted.
        if (pos === next) {
          for (let i = last + 1; i <= last + AHEAD && i * CHUNK < blob.size; i++) {
            const c = this.chunk(id, blob, i);
            if (c instanceof Promise) c.catch(() => {});
          }
        }
        next = pos + len;
        const assemble = (chunks: Uint8Array[]): Uint8Array => {
          const start = pos - first * CHUNK;
          if (chunks.length === 1) return chunks[0].subarray(start, start + len);
          const out = new Uint8Array(len);
          let off = 0;
          for (let i = 0; i < chunks.length && off < len; i++) {
            const c = i === 0 ? chunks[0].subarray(start) : chunks[i];
            const n = Math.min(c.byteLength, len - off);
            out.set(c.subarray(0, n), off);
            off += n;
          }
          return out.subarray(0, off);
        };
        // Cached chunks answer at once.
        if (parts.every((p) => p instanceof Uint8Array)) return assemble(parts as Uint8Array[]);
        return Promise.all(parts).then(assemble);
      },
      drop: () => {
        for (const k of [...this.chunks.keys()]) if (k.startsWith(`${id}:`)) this.chunks.delete(k);
      },
    };
  }

  clear(): void {
    this.chunks.clear();
  }
}
