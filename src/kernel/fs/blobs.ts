// Blobs as a read-only external storage (fs/extfs.ts): files that the page
// picked or dropped (File objects), or any Blob, appear in the box without
// being read into memory. A read takes the range it needs from the Blob
// (blob.slice().arrayBuffer()), in chunks that a small cache shared by the
// mount keeps, and reads ahead of a file read in order.

import { E, KError } from '../../shared/errno.ts';
import type { ExtDriver, ExtEntry, ExtHandle } from './extfs.ts';

/** A file of a Blob mount: its path below the mount point ("a/b.txt") and contents. */
export interface BlobFile {
  path: string;
  blob: Blob;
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
    for (const name of path.slice(0, -1)) {
      if (dir.files.has(name)) throw new KError(E.NOTDIR, f.path);
      let next = dir.dirs.get(name);
      if (!next) dir.dirs.set(name, (next = { dirs: new Map(), files: new Map() }));
      dir = next;
    }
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

  // The chunk cache: keys are "<file number>:<chunk>", in the order last used.
  const cache = new Map<string, Promise<Uint8Array> | Uint8Array>();
  let nextFile = 0;
  const chunk = (file: number, blob: Blob, index: number): Promise<Uint8Array> | Uint8Array => {
    const key = `${file}:${index}`;
    let c = cache.get(key);
    if (c) {
      cache.delete(key);
    } else {
      const p = blob
        .slice(index * CHUNK, Math.min(blob.size, (index + 1) * CHUNK))
        .arrayBuffer()
        .then(
          (buf) => {
            const bytes = new Uint8Array(buf);
            if (cache.get(key) === p) cache.set(key, bytes);
            return bytes;
          },
          (err) => {
            cache.delete(key);
            // A File whose file changed or went away on disk (NotReadableError).
            throw new KError(E.IO, String((err as Error)?.message ?? err));
          },
        );
      c = p;
    }
    cache.set(key, c);
    for (const k of cache.keys()) {
      if (cache.size <= CACHED_CHUNKS) break;
      cache.delete(k);
    }
    return c;
  };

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
      const file = nextFile++;
      let next = -1;
      return {
        asyncReads: true,
        read(pos, len) {
          const first = Math.floor(pos / CHUNK);
          const last = Math.floor((pos + len - 1) / CHUNK);
          const parts: (Promise<Uint8Array> | Uint8Array)[] = [];
          for (let i = first; i <= last; i++) parts.push(chunk(file, blob, i));
          // A read that goes on where the last one ended: the next chunks will be wanted.
          if (pos === next) {
            for (let i = last + 1; i <= last + AHEAD && i * CHUNK < blob.size; i++) {
              const c = chunk(file, blob, i);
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
        write: () => {
          throw new KError(E.ROFS);
        },
        truncate: () => {
          throw new KError(E.ROFS);
        },
        size: () => blob.size,
        flush() {},
        close() {
          for (const k of [...cache.keys()]) if (k.startsWith(`${file}:`)) cache.delete(k);
        },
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
    close() {
      cache.clear();
    },
  };
}
