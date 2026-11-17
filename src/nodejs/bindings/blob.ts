// The blob binding (node_blob.cc): a Blob's bytes held in memory, as the
// parts lib/internal/blob.js gives (it copies each source, so parts are never
// written); slices share them. A reader hands one part per pull, as a copy.
// Object URLs (URL.createObjectURL) map an id to a blob. A blob is cloned
// (structuredClone, postMessage) with its parts. Blobs backed by a file
// (fs.openAsBlob) are not made: lib/ reports them as not readable.

import type { Binding } from '../runtime.ts';
import { NATIVE_CLONE, type NativeTransfer } from './messaging.ts';

/** bob's statuses (node_bob.h): the end, more to come. */
const STATUS_EOS = 0;
const STATUS_CONTINUE = 1;

class BlobHandle {
  readonly parts: Uint8Array[];
  constructor(parts: Uint8Array[]) {
    this.parts = parts;
  }

  slice(start: number, end: number): BlobHandle {
    const parts: Uint8Array[] = [];
    let at = 0;
    for (const p of this.parts) {
      const from = Math.max(start - at, 0);
      const to = Math.min(end - at, p.byteLength);
      if (from < to) parts.push(p.subarray(from, to));
      at += p.byteLength;
    }
    return new BlobHandle(parts);
  }

  [NATIVE_CLONE](): NativeTransfer {
    return { binding: 'blob', ctor: 'BlobHandle', args: [this.parts] };
  }

  getReader(): { pull(cb: (status: number, buffer?: ArrayBuffer) => void): void; setWakeup(): void } {
    let next = 0;
    const parts = this.parts;
    return {
      pull(cb) {
        if (next < parts.length) cb(STATUS_CONTINUE, parts[next++].slice().buffer);
        else cb(STATUS_EOS);
      },
      // Every part is here already: a pull never blocks.
      setWakeup() {},
    };
  }
}

export function createBlobBinding(): Binding {
  const urls = new Map<string, [BlobHandle, number, string]>();
  return {
    BlobHandle,
    createBlob: (sources: (Uint8Array | BlobHandle)[]) =>
      new BlobHandle(sources.flatMap((s) => (s instanceof BlobHandle ? s.parts : s.byteLength ? [s] : []))),
    storeDataObject(id: string, handle: BlobHandle, length: number, type: string) {
      urls.set(id, [handle, length, type]);
    },
    getDataObject: (id: string) => urls.get(id),
    revokeObjectURL(id: string) {
      urls.delete(id);
    },
    concat(buffers: (ArrayBuffer | ArrayBufferView)[]): ArrayBuffer {
      const views = buffers.map((b) => (ArrayBuffer.isView(b) ? new Uint8Array(b.buffer, b.byteOffset, b.byteLength) : new Uint8Array(b)));
      const out = new Uint8Array(views.reduce((n, v) => n + v.byteLength, 0));
      let at = 0;
      for (const v of views) out.set(v, (at += v.byteLength) - v.byteLength);
      return out.buffer;
    },
    createBlobFromFilePath: () => undefined,
  };
}
