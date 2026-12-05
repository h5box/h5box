// The blob binding (node_blob.cc): a Blob's bytes held in memory or backed by
// a file (fs.openAsBlob / fs.openAsBlobSync). Memory parts are never written
// and slices share them; file parts record the path, range, size and mtime,
// and a read fails when either changed (as node's FdEntry: a chmod does not count).
// Object URLs (URL.createObjectURL) map an id to a blob. A memory blob is
// cloned (structuredClone, postMessage) with its parts.

import * as A from '../../shared/abi.ts';
import type { KStat } from '../../shared/kcalls.ts';
import { K } from '../../shared/kcalls.ts';
import type { Binding, Runtime } from '../runtime.ts';
import { utf8Decode } from './buffer.ts';
import { NATIVE_CLONE, type NativeTransfer } from './messaging.ts';

/** bob's statuses (node_bob.h): the end, more to come. */
const STATUS_EOS = 0;
const STATUS_CONTINUE = 1;
const FILE_CHUNK = 64 * 1024;

interface FilePart {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  readonly size: number;
  readonly mtime: number;
}

type BlobPart = Uint8Array | FilePart;

const partLength = (p: BlobPart): number => (p instanceof Uint8Array ? p.byteLength : p.end - p.start);

const HostURL = URL;

export function createBlobBinding(rt: Runtime): Binding {
  const { sys } = rt;

  class BlobHandle {
    readonly parts: BlobPart[];
    constructor(parts: BlobPart[]) {
      this.parts = parts;
    }

    slice(start: number, end: number): BlobHandle {
      const parts: BlobPart[] = [];
      let at = 0;
      for (const p of this.parts) {
        const len = partLength(p);
        const from = Math.max(start - at, 0);
        const to = Math.min(end - at, len);
        if (from < to) {
          parts.push(p instanceof Uint8Array ? p.subarray(from, to) : { ...p, start: p.start + from, end: p.start + to });
        }
        at += len;
      }
      return new BlobHandle(parts);
    }

    [NATIVE_CLONE](): NativeTransfer {
      return { binding: 'blob', ctor: 'BlobHandle', args: [this.parts] };
    }

    getReader(): { pull(cb: (status: number, buffer?: ArrayBuffer) => void): void; setWakeup(): void } {
      let next = 0;
      let fileOffset = 0;
      let checked = false;
      const parts = this.parts;
      return {
        pull(cb) {
          for (;;) {
            if (next >= parts.length) {
              cb(STATUS_EOS);
              return;
            }
            const p = parts[next];
            if (p instanceof Uint8Array) {
              next++;
              cb(STATUS_CONTINUE, p.slice().buffer);
              return;
            }
            // File-backed part: its size and mtime as when it was made, then read up to FILE_CHUNK bytes.
            const st = sys.call(K.fstatat, A.AT_FDCWD, p.path, 0);
            if (typeof st === 'number') {
              next = parts.length;
              cb(-1);
              return;
            }
            const ks = st as unknown as KStat;
            if (ks.size !== p.size || ks.mtime !== p.mtime) {
              next = parts.length;
              cb(-1);
              return;
            }
            const pos = p.start + fileOffset;
            const remaining = p.end - pos;
            if (remaining <= 0) {
              if (!checked) {
                // Verify the path can still be opened for reading (e.g. rejects directories).
                const fd = sys.n(K.openat, A.AT_FDCWD, p.path, A.O_RDONLY | A.O_CLOEXEC, 0);
                if (fd < 0) {
                  next = parts.length;
                  cb(-1);
                  return;
                }
                const probe = sys.call(K.pread, fd, 1, 0);
                sys.call(K.close, fd);
                if (typeof probe === 'number') {
                  next = parts.length;
                  cb(-1);
                  return;
                }
              }
              next++;
              fileOffset = 0;
              checked = false;
              continue;
            }
            checked = true;
            const fd = sys.n(K.openat, A.AT_FDCWD, p.path, A.O_RDONLY | A.O_CLOEXEC, 0);
            if (fd < 0) {
              next = parts.length;
              cb(-1);
              return;
            }
            const want = Math.min(FILE_CHUNK, remaining);
            const data = sys.call(K.pread, fd, want, pos);
            sys.call(K.close, fd);
            if (!(data instanceof Uint8Array) || data.length === 0) {
              next = parts.length;
              cb(-1);
              return;
            }
            fileOffset += data.length;
            if (p.start + fileOffset >= p.end) {
              next++;
              fileOffset = 0;
              checked = false;
            }
            cb(STATUS_CONTINUE, data.slice().buffer);
            return;
          }
        },
        setWakeup() {},
      };
    }
  }

  const urls = new Map<string, [BlobHandle, number, string]>();
  return {
    BlobHandle,
    createBlob: (sources: (Uint8Array | BlobHandle)[]) =>
      new BlobHandle(sources.flatMap((s) => (s instanceof BlobHandle ? s.parts : s.byteLength ? [s] : []))),
    storeDataObject(id: string, handle: BlobHandle, length: number, type: string) {
      urls.set(id, [handle, length, type]);
    },
    getDataObject: (id: string) => urls.get(id),
    revokeObjectURL(url: string) {
      try {
        const u = new HostURL(url);
        if (u.protocol === 'blob:' && u.pathname.startsWith('nodedata:')) urls.delete(u.pathname.slice(9));
      } catch {}
    },
    concat(buffers: (ArrayBuffer | ArrayBufferView)[]): ArrayBuffer {
      const views = buffers.map((b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b)));
      const out = new Uint8Array(views.reduce((n, v) => n + v.byteLength, 0));
      let at = 0;
      for (const v of views) out.set(v, (at += v.byteLength) - v.byteLength);
      return out.buffer;
    },
    createBlobFromFilePath(path: unknown): [BlobHandle, number] {
      const raw = typeof path === 'string' ? path : path instanceof Uint8Array ? utf8Decode(path) : String(path);
      const r = sys.call(K.fstatat, A.AT_FDCWD, raw, 0);
      if (typeof r === 'number' && r < 0) throw rt.uvException(r, 'stat', raw);
      const st = r as unknown as KStat;
      let abs = raw;
      if (!abs.startsWith('/')) {
        const cwd = sys.call(K.getcwd);
        if (typeof cwd === 'string') abs = cwd.endsWith('/') ? `${cwd}${abs}` : `${cwd}/${abs}`;
      }
      const part: FilePart = { path: abs, start: 0, end: st.size, size: st.size, mtime: st.mtime };
      return [new BlobHandle([part]), st.size];
    },
  };
}
