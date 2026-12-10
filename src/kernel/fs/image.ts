// Root filesystem images (*.h5img): a whole directory tree in one file, read
// in pieces so that a box downloads only the parts it actually uses.
// tools/mkimage.mjs writes them; fs/imagefs.ts mounts them.
//
// Layout (integers little-endian):
//
//   header  48 bytes: magic "\x89h5img\r\n", u32 version (3; 1 and 2 are read),
//           4 bytes that check the stored index (version 3: the first 4 bytes
//           of its SHA-256; version 2: its CRC-32, a u32; version 1: 0, not
//           checked), u64 index offset, u64 index length, u64 data offset,
//           u64 data length
//   index   raw deflate of the JSON ImageIndex below
//   data    the chunks, one after the other
//
// The contents of all regular files, concatenated with the files of one
// directory next to each other, form one content stream; a file entry's `o`
// is its offset in that stream. The stream is cut into `chunkSize` pieces,
// each stored raw-deflated, or as is when deflating does not make it smaller:
// a chunk is deflated exactly when its stored length is below its raw length.
// The chunk table gives each chunk's stored length and, in version 3, the
// SHA-256 of its stored bytes (hex); versions 1 and 2, written before, give a
// CRC-32 and are still read (caches, snapshots of older boxes).
//
// The image's digest is the SHA-256 of its bytes from the start to the end of
// the index: header and stored index. It covers the header too, because the
// header says where the index and the data are. An embedder that pins an
// image by its digest (BootOptions.rootfsSha256) gets every byte read checked
// against it: the header and index before anything is mounted, each chunk
// against its SHA-256 in the index when it is read, and a layer's lower
// images against the digests the layer lists. A digest pins nothing of
// versions 1 and 2, which are refused with one.
//
// A layer (a snapshot, snapshot.ts) is what changed on top of the images its
// index lists in `lower` (version 3: with their digests in `lowerSha256`;
// version 2 is always a layer, version 1 never), which must be mounted first. Its entries
// replace those below at their paths and directories merge, as with any
// image; besides, an entry may be a whiteout (`w`: what is below at this
// path goes), a directory may be opaque (`q`: it replaces the one below
// instead of merging with it) or be there only for what it holds (`k`: the
// one below keeps its attributes), and a file's contents may be in an image
// below (`b`: its index in `lower`; `o` is then the offset in that image), or
// in parts, one after the other (`x`), each in this layer or in one below.
// A layer may also carry, in `local`, directories that were kept in the
// box's memory under a mounted storage (LocalDirs, extfs.ts), by the path
// they had in the box: plain trees, their contents in the same stream, put
// back when a storage is mounted there again (imagefs.ts).
//
// What is checked, with or without a digest: the file's length against the
// header, the index (its check in the header, then every field) before
// anything is mounted, and each chunk against its checksum when it is read.
// Without a digest that finds damage (a truncated or mangled download, a
// stale cache), not tampering: whoever can change the cached copy can change
// the index's checksums with it (docs/snapshots.md, "格式与完整性").

import { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import { HEAD_PROBE, IMAGE_CACHE_PATH, pinnedHeadKey, type ImageFirst } from '../../shared/image-head.ts';
import { sha256, sha256Hex, sha256Option } from '../../shared/sha256.ts';

export { HEAD_PROBE };

export const IMAGE_MAGIC = Uint8Array.of(0x89, 0x68, 0x35, 0x69, 0x6d, 0x67, 0x0d, 0x0a);
/** The version written, plain images and layers alike: chunks pinned by SHA-256. */
export const IMAGE_VERSION = 3;
/** Read only: a plain image, and a layer, with CRC-32s. */
const OLD_IMAGE_VERSION = 1;
const OLD_LAYER_VERSION = 2;
export const HEADER_SIZE = 48;
export const DEFAULT_CHUNK_SIZE = 256 * 1024;
/** Hard limits on image, layer and volume metadata and chunk size (K16). */
export const MAX_CHUNK_SIZE = 4 << 20;
const MAX_INDEX_BYTES = 64 << 20;
const MAX_INDEX_ENTRIES = 500_000;
/** Decompressed chunks kept in memory, by default. */
const DEFAULT_MEMORY_BUDGET = 16 * 1024 * 1024;
/** Where cache keys live, under the image's origin; nothing is ever fetched from there. */
const CACHE_PATH = IMAGE_CACHE_PATH;

export interface ImageHeader {
  /** Checks the stored index: the first 4 bytes of its SHA-256 (version 3), its CRC-32 (version 2), 0 (version 1). */
  indexCheck?: number;
  indexOffset: number;
  indexLength: number;
  dataOffset: number;
  dataLength: number;
}

/** One directory entry. Keys are short because an index can hold many thousands of them. */
export interface ImageEntry {
  /** Name ("" for the root). */
  n: string;
  /** st_mode, file type included. */
  m: number;
  /** Owner (default 0). */
  u?: number;
  g?: number;
  /** Modification time, ms since the epoch. */
  t: number;
  /** Regular files: size, and offset in the content stream. */
  s?: number;
  o?: number;
  /** Symlinks: target. */
  l?: string;
  /** Device nodes: device number. */
  r?: number;
  /**
   * Hard links: entries with the same `i` are one inode. Only the first one
   * in tree order carries the attributes; the others hold just `n` and `i`.
   */
  i?: number;
  /** Directories: children, sorted by name. */
  c?: ImageEntry[];
  // Layers only:
  /** A whiteout: the entry below at this path is removed. Nothing else is set but `n`. */
  w?: 1;
  /** An opaque directory: replaces the directory below instead of merging with it. */
  q?: 1;
  /** A directory there for what is in it: the one below keeps its attributes. */
  k?: 1;
  /** Regular files: the contents are in `lower[b]`, at offset `o` of its content stream. */
  b?: number;
  /**
   * Regular files, instead of `o` and `b`: the contents in parts, in order, each `[length, offset]` in this
   * layer's content stream or `[length, offset, b]` in `lower[b]`'s; their lengths add up to `s`.
   */
  x?: ([number, number] | [number, number, number])[];
}

export interface ImageIndex {
  /** Content hash of the image (hex), used as its cache key. */
  id: string;
  chunkSize: number;
  /** Length of the content stream. */
  size: number;
  /** Per chunk: stored length, and the SHA-256 of the stored bytes in hex (versions 1 and 2: their CRC-32). */
  chunks: [number, string | number][];
  root: ImageEntry;
  /** Layers: the ids of the images it goes over, the first one lowest. */
  lower?: string[];
  /** Layers of version 3: the digests of those images (see the top of this file), in the same order. */
  lowerSha256?: string[];
  /**
   * Layers: directories kept in the box's memory under a mounted storage, by
   * their absolute path in the box. Each is a directory entry named "" with
   * plain entries in it (no whiteouts, no contents below).
   */
  local?: Record<string, ImageEntry>;
  /**
   * The first `warm` bytes of the content stream are what a boot reads (tools/mkimage.mjs `first`): once the image is
   * open, the kernel asks for the chunks the first read did not bring, without waiting for a file in them to be opened.
   */
  warm?: number;
}

/** Persistent storage for parts of images: a Cache API cache. */
export type ImageCache = Pick<Cache, 'match' | 'put' | 'delete' | 'keys'>;

const corrupt = (detail: string): KError => new KError(E.INVAL, `not a valid h5img image: ${detail}`);
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** What the header holds of version 3 to check the stored index: the first 4 bytes of its SHA-256. */
export async function indexCheck(storedIndex: Uint8Array): Promise<number> {
  return new DataView((await sha256(storedIndex)).buffer).getUint32(0, true);
}

// --- header ----------------------------------------------------------------------

export function encodeHeader(h: ImageHeader, version = IMAGE_VERSION): Uint8Array {
  const bytes = new Uint8Array(HEADER_SIZE);
  const view = new DataView(bytes.buffer);
  bytes.set(IMAGE_MAGIC);
  view.setUint32(8, version, true);
  view.setUint32(12, h.indexCheck ?? 0, true);
  view.setBigUint64(16, BigInt(h.indexOffset), true);
  view.setBigUint64(24, BigInt(h.indexLength), true);
  view.setBigUint64(32, BigInt(h.dataOffset), true);
  view.setBigUint64(40, BigInt(h.dataLength), true);
  return bytes;
}

export function decodeHeader(bytes: Uint8Array): ImageHeader & { version: number } {
  if (bytes.length < HEADER_SIZE) throw corrupt('too short');
  if (IMAGE_MAGIC.some((b, i) => bytes[i] !== b)) throw corrupt('bad magic');
  const view = new DataView(bytes.buffer, bytes.byteOffset, HEADER_SIZE);
  const version = view.getUint32(8, true);
  if (version !== IMAGE_VERSION && version !== OLD_IMAGE_VERSION && version !== OLD_LAYER_VERSION) throw corrupt(`unsupported version ${version}`);
  const u64 = (at: number): number => {
    const v = view.getBigUint64(at, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw corrupt('offset out of range');
    return Number(v);
  };
  const h = { version, indexCheck: view.getUint32(12, true), indexOffset: u64(16), indexLength: u64(24), dataOffset: u64(32), dataLength: u64(40) };
  if (h.indexOffset < HEADER_SIZE || h.indexLength === 0 || h.indexOffset + h.indexLength > h.dataOffset) {
    throw corrupt('bad index position');
  }
  if (h.indexLength > MAX_INDEX_BYTES || h.indexOffset + h.indexLength > HEADER_SIZE + MAX_INDEX_BYTES) {
    throw corrupt('index too large');
  }
  return h;
}

// --- checksums and decompression ---------------------------------------------------

/** CRC-32 (versions 1 and 2 only), sliced by 8: table k gives the CRC of a byte followed by k zero bytes. */
const CRC_TABLES = (() => {
  const t = new Int32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let n = 0; n < 256; n++) {
    for (let k = 1; k < 8; k++) t[k * 256 + n] = t[(t[(k - 1) * 256 + n] & 0xff)] ^ (t[(k - 1) * 256 + n] >>> 8);
  }
  return t;
})();

/** CRC-32 (as in zlib), unsigned. */
export function crc32(bytes: Uint8Array): number {
  const t = CRC_TABLES;
  let c = -1;
  let i = 0;
  const end8 = bytes.length & ~7;
  for (; i < end8; i += 8) {
    const a = c ^ (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24));
    c =
      t[1792 + (a & 0xff)] ^
      t[1536 + ((a >>> 8) & 0xff)] ^
      t[1280 + ((a >>> 16) & 0xff)] ^
      t[1024 + (a >>> 24)] ^
      t[768 + bytes[i + 4]] ^
      t[512 + bytes[i + 5]] ^
      t[256 + bytes[i + 6]] ^
      t[bytes[i + 7]];
  }
  for (; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/**
 * Raw-inflates `bytes`, failing once output exceeds `maxBytes` (at `maxBytes + 1` bytes).
 * Feeds input in bounded slices via a pull-driven stream so high-ratio deflate bombs stop early
 * before DecompressionStream buffers hundreds of MiB.
 */
async function inflate(bytes: Uint8Array, maxBytes: number, tooLarge: () => Error): Promise<Uint8Array> {
  let offset = 0;
  let total = 0;
  const input = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        // Keep slices small on the first pull and whenever expansion looks bomb-like (>32x),
        // so synchronous browser DecompressionStreams cannot buffer hundreds of MiB per pull.
        const step = offset === 0 || total > offset * 32 ? 1024 : 16384;
        const end = Math.min(offset + step, bytes.length);
        const part =
          bytes.buffer instanceof ArrayBuffer ? (bytes.subarray(offset, end) as Uint8Array<ArrayBuffer>) : bytes.slice(offset, end);
        offset = end;
        controller.enqueue(part);
      },
    },
    { highWaterMark: 0 },
  );
  const reader = input.pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const pieces: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw tooLarge();
      pieces.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }
  if (pieces.length === 0) return new Uint8Array(0);
  if (pieces.length === 1) return pieces[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// --- index -------------------------------------------------------------------------

const isUint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/**
 * Checks an image's entry tree against the same rules `checkIndex` enforces on decode (`lowerCount`: null for
 * a plain image or `local` tree where layer-only fields are disallowed; else the count of `lower` images).
 */
export function checkImageTree(root: ImageEntry, size: number, lowerCount: number | null, count = { entries: 0 }): void {
  const plain = lowerCount === null;
  const lowerLen = lowerCount ?? 0;
  const links = new Set<number>();
  const check = (e: ImageEntry, depth: number): void => {
    if (++count.entries > MAX_INDEX_ENTRIES) throw corrupt('too many entries');
    const isRoot = depth === 0;
    if (!e || typeof e !== 'object' || typeof e.n !== 'string') throw corrupt('bad entry');
    if (isRoot ? e.n !== '' : e.n === '' || e.n === '.' || e.n === '..' || /[/\0]/.test(e.n)) {
      throw corrupt(`bad name ${JSON.stringify(e.n)}`);
    }
    // Deeper than any path Linux can name (PATH_MAX is 4096).
    if (depth > 2048) throw corrupt('tree too deep');
    if (e.w !== undefined) {
      if (plain || isRoot || e.w !== 1 || Object.keys(e).length !== 2) throw corrupt(`bad whiteout ${e.n}`);
      return;
    }
    if (e.q !== undefined && (plain || e.q !== 1 || (e.m & S_IFMT) !== S_IFDIR || isRoot)) throw corrupt(`bad opaque directory ${e.n}`);
    if (e.k !== undefined && (plain || e.k !== 1 || (e.m & S_IFMT) !== S_IFDIR || e.q !== undefined)) throw corrupt(`bad kept directory ${e.n}`);
    if (e.i !== undefined) {
      if (!isUint(e.i) || isRoot) throw corrupt(`bad link key in ${e.n}`);
      // A further name for an inode seen before: its name and key, nothing else (K25).
      if (links.has(e.i)) {
        if (Object.keys(e).length !== 2) throw corrupt(`bad further name ${e.n}`);
        return;
      }
      links.add(e.i);
    }
    if (!isUint(e.m) || e.m > 0o177777 || typeof e.t !== 'number' || !Number.isFinite(e.t)) {
      throw corrupt(`bad attributes of ${e.n}`);
    }
    if ((e.u !== undefined && !isUint(e.u)) || (e.g !== undefined && !isUint(e.g))) throw corrupt(`bad owner of ${e.n}`);
    if (isRoot && (e.m & S_IFMT) !== S_IFDIR) throw corrupt('the root is not a directory');
    switch (e.m & S_IFMT) {
      case S_IFDIR: {
        if (e.i !== undefined) throw corrupt(`hard-linked directory ${e.n}`);
        if (e.c === undefined) break;
        if (!Array.isArray(e.c)) throw corrupt(`bad children of ${e.n}`);
        const names = new Set<string>();
        for (const child of e.c) {
          check(child, depth + 1);
          if (names.has(child.n)) throw corrupt(`duplicate name ${child.n}`);
          names.add(child.n);
        }
        break;
      }
      case S_IFREG:
        if (e.x !== undefined) {
          if (Array.isArray(e.x) && (count.entries += e.x.length) > MAX_INDEX_ENTRIES) throw corrupt('too many entries');
          // Parts below are checked against those images when the layer is mounted, as `b` is.
          const ok =
            !plain &&
            e.o === undefined &&
            e.b === undefined &&
            isUint(e.s) &&
            Array.isArray(e.x) &&
            e.x.length > 0 &&
            e.x.every(
              (p) =>
                Array.isArray(p) &&
                isUint(p[0]) &&
                p[0] > 0 &&
                isUint(p[1]) &&
                (p.length === 2 ? p[1] + p[0] <= size : p.length === 3 && isUint(p[2]) && p[2] < lowerLen),
            ) &&
            e.x.reduce((sum, p) => sum + p[0], 0) === e.s;
          if (!ok) throw corrupt(`bad extent of ${e.n}`);
        } else if (e.b !== undefined) {
          // The extent is checked against the lower image when the layer is mounted.
          if (plain || !isUint(e.b) || e.b >= lowerLen || !isUint(e.s) || !isUint(e.o)) throw corrupt(`bad extent of ${e.n}`);
        } else if (!isUint(e.s) || !isUint(e.o) || e.o + e.s > size) throw corrupt(`bad extent of ${e.n}`);
        break;
      case S_IFLNK:
        if (typeof e.l !== 'string' || e.l.length === 0 || e.l.length > 4095) throw corrupt(`bad target of ${e.n}`);
        break;
      case S_IFCHR:
      case S_IFBLK:
        if (!isUint(e.r)) throw corrupt(`bad device number of ${e.n}`);
        break;
      case S_IFIFO:
        break;
      default:
        throw corrupt(`unsupported file type of ${e.n}`);
    }
  };
  check(root, 0);
}

/** Checks everything mounting and reading rely on, so that a bad index fails before anything is touched. */
function checkIndex(raw: unknown, dataLength: number, version: number): ImageIndex {
  const index = raw as ImageIndex;
  if (!index || typeof index !== 'object') throw corrupt('index is not an object');
  const pinned = version === IMAGE_VERSION;
  const layer = pinned ? index.lower !== undefined : version === OLD_LAYER_VERSION;
  if (layer !== (index.lower !== undefined)) throw corrupt(layer ? 'a layer without lower images' : 'lower images in a plain image');
  const lower = index.lower ?? [];
  if (!Array.isArray(lower) || lower.some((id) => typeof id !== 'string' || !/^[0-9a-f]{16,64}$/.test(id))) {
    throw corrupt('bad lower images');
  }
  const digests = index.lowerSha256;
  if (
    pinned && layer
      ? !Array.isArray(digests) || digests.length !== lower.length || digests.some((d) => typeof d !== 'string' || !SHA256_HEX.test(d))
      : digests !== undefined
  ) {
    throw corrupt('bad digests of the lower images');
  }
  if (typeof index.id !== 'string' || !/^[0-9a-f]{16,64}$/.test(index.id)) throw corrupt('bad id');
  const { chunkSize, size, chunks } = index;
  if (!isUint(chunkSize) || chunkSize === 0 || chunkSize > MAX_CHUNK_SIZE || !isUint(size) || !Array.isArray(chunks)) throw corrupt('bad chunk table');
  if (chunks.length !== Math.ceil(size / chunkSize) || chunks.length > MAX_INDEX_ENTRIES) throw corrupt('chunk count does not match the content size');
  let stored = 0;
  chunks.forEach((c, i) => {
    const raw = Math.min(chunkSize, size - i * chunkSize);
    const sum = Array.isArray(c) && (pinned ? typeof c[1] === 'string' && SHA256_HEX.test(c[1]) : isUint(c[1]));
    if (!sum || !isUint(c[0]) || c[0] === 0 || c[0] > raw) throw corrupt(`bad chunk ${i}`);
    stored += c[0];
  });
  if (stored !== dataLength) throw corrupt('chunks do not fill the data region');
  if (index.warm !== undefined && (!isUint(index.warm) || index.warm > size)) throw corrupt('bad warm length');

  const count = { entries: 0 };
  checkImageTree(index.root, size, layer ? lower.length : null, count);
  if (index.local !== undefined) {
    const local = index.local;
    if (!layer || !local || typeof local !== 'object' || Array.isArray(local)) throw corrupt('bad local directories');
    for (const [path, e] of Object.entries(local)) {
      if (!/^(\/[^/\0]+)+$/.test(path) || path.split('/').some((n) => n === '.' || n === '..')) {
        throw corrupt(`bad local directory ${JSON.stringify(path)}`);
      }
      // Each tree has its own hard-link keys.
      checkImageTree(e, size, null, count);
    }
  }
  return index;
}

// --- sources ------------------------------------------------------------------------

/** Where image bytes come from. */
export interface ImageSource {
  /** Bytes [offset, offset + length): fewer only at the end of the image. */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Optional streaming read: invokes `onPiece` with contiguous pieces in order as bytes arrive. */
  readStream?(offset: number, length: number, onPiece: (piece: Uint8Array) => void): Promise<void>;
  /** Size of the whole image, once known. */
  readonly size: number | null;
  /** Requests made and bytes received so far. */
  readonly requests: number;
  readonly bytes: number;
}

/** An image held in memory (Node, tests). */
export class BytesSource implements ImageSource {
  readonly size: number;
  requests = 0;
  bytes = 0;
  private readonly data: Uint8Array;

  constructor(data: Uint8Array) {
    this.data = data;
    this.size = data.length;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const out = this.data.subarray(offset, offset + length);
    this.requests++;
    this.bytes += out.length;
    return out;
  }
}

/** An image in a Blob (a File the page picked, one in OPFS or IndexedDB, a snapshot): read in slices, never whole. */
export class BlobSource implements ImageSource {
  readonly size: number;
  requests = 0;
  bytes = 0;
  private readonly blob: Blob;

  constructor(blob: Blob) {
    this.blob = blob;
    this.size = blob.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    this.requests++;
    let out: Uint8Array;
    try {
      out = new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer());
    } catch (err) {
      // A File whose file changed or went away on disk (NotReadableError).
      throw new KError(E.IO, `cannot read the image: ${(err as Error)?.message ?? err}`);
    }
    this.bytes += out.length;
    return out;
  }
}

/**
 * Waits before each new try of a request that failed in a way that may pass (the network, HTTP 5xx, 429, 408):
 * three more tries, about 1.4 s in all; then the read fails (EIO).
 */
const RETRY_MS = [100, 300, 1000];

/** Waits `ms`, less once `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * An image on a web server, read with Range requests. A server that ignores
 * Range answers the first request with the whole image, which is then read
 * from memory. Every response must come from the same version of the file.
 * A request that fails in a way that may pass is made again (RETRY_MS), each
 * read on its own: the others go on meanwhile. `signal`: the box stopped,
 * no more tries.
 */
export class HttpSource implements ImageSource {
  readonly url: string;
  size: number | null = null;
  /** Validator of the file, if the server sends one. */
  etag: string | null = null;
  requests = 0;
  bytes = 0;
  private whole: Uint8Array | null = null;
  private readonly signal: AbortSignal | undefined;

  constructor(url: string, signal?: AbortSignal) {
    this.url = url;
    this.signal = signal;
  }

  read(offset: number, length: number): Promise<Uint8Array> {
    // The chunks have their own cache (the Cache API); the HTTP cache would only hold second copies.
    return this.fetchRange(offset, length, 'no-store');
  }

  /**
   * Streams bytes [offset, offset + length) in order via `res.body.getReader()`, overlapping network I/O with
   * chunk verification and decompression. Retries transient failures from the undelivered tail.
   */
  async readStream(offset: number, length: number, onPiece: (piece: Uint8Array) => void): Promise<void> {
    if (length <= 0) return;
    if (this.whole) {
      onPiece(this.whole.subarray(offset, offset + length));
      return;
    }
    let delivered = 0;
    let callbackFailed = false;
    const deliver = (piece: Uint8Array): void => {
      try {
        onPiece(piece);
      } catch (err) {
        callbackFailed = true;
        throw err;
      }
    };
    for (let tried = 0; ; tried++) {
      if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: aborted; the box stopped`);
      this.requests++;
      const reqOffset = offset + delivered;
      let failure: string;
      try {
        const res = await fetch(this.url, {
          headers: { Range: `bytes=${reqOffset}-${offset + length - 1}` },
          cache: 'no-store',
          signal: this.signal,
        });
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          failure = `HTTP ${res.status}`;
          await res.body?.cancel().catch(() => {});
        } else {
          const etag = res.headers.get('ETag');
          if (this.etag && etag && etag !== this.etag) {
            await res.body?.cancel().catch(() => {});
            throw new KError(E.IO, `${this.url} changed on the server; reload`);
          }
          if (res.status === 200) {
            const body = new Uint8Array(await res.arrayBuffer());
            if (this.size !== null && body.length !== this.size) throw new KError(E.IO, `${this.url} changed on the server; reload`);
            this.etag ??= etag;
            this.bytes += body.length;
            this.size = body.length;
            this.whole = body;
            deliver(body.subarray(reqOffset, offset + length));
            return;
          }
          if (res.status !== 206) {
            await res.body?.cancel().catch(() => {});
            throw new KError(E.IO, `cannot fetch ${this.url}: HTTP ${res.status}`);
          }
          const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('Content-Range') ?? '');
          if (!range || Number(range[1]) !== reqOffset) {
            await res.body?.cancel().catch(() => {});
            throw new KError(E.IO, `${this.url}: unexpected Content-Range`);
          }
          const total = Number(range[3]);
          if (this.size !== null && total !== this.size) {
            await res.body?.cancel().catch(() => {});
            throw new KError(E.IO, `${this.url} changed on the server; reload`);
          }
          const expected = Number(range[2]) - reqOffset + 1;
          if (!res.body) {
            const body = new Uint8Array(await res.arrayBuffer());
            if (body.length !== expected) throw new KError(E.IO, `${this.url}: short response`);
            this.etag ??= etag;
            this.size = total;
            this.bytes += body.length;
            deliver(body);
            return;
          }
          const reader = res.body.getReader();
          let got = 0;
          this.etag ??= etag;
          this.size = total;
          try {
            for (;;) {
              if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: aborted; the box stopped`);
              const { value, done } = await reader.read();
              if (done) break;
              if (value.byteLength === 0) continue;
              got += value.byteLength;
              if (got > expected) throw new KError(E.IO, `${this.url}: short response`);
              this.bytes += value.byteLength;
              delivered += value.byteLength;
              deliver(value);
            }
          } catch (err) {
            await reader.cancel().catch(() => {});
            throw err;
          }
          if (got !== expected) throw new KError(E.IO, `${this.url}: short response`);
          return;
        }
      } catch (err) {
        if (callbackFailed || err instanceof KError) throw err;
        failure = String((err as Error)?.message ?? err);
      }
      if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: ${failure}; the box stopped`);
      if (tried === RETRY_MS.length) throw Object.assign(new KError(E.IO, `cannot fetch ${this.url}: ${failure}`), { unfetched: true as const });
      await pause(RETRY_MS[tried], this.signal);
      if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: ${failure}; the box stopped`);
    }
  }

  /**
   * Like read(), but the browser's HTTP cache may answer, once the server says the file has not changed
   * (it is asked every time). What it gives is what the server sent: no script of the origin can write it.
   */
  revalidate(offset: number, length: number): Promise<Uint8Array> {
    return this.fetchRange(offset, length, 'no-cache');
  }

  /**
   * A response and its body, tried again when the request failed (the network, the body cut off) or the server
   * answered 5xx, 429 or 408. Any other answer is given as it is, to be judged once. The last try failing too (the
   * network, or the server) is EIO marked unfetched (KError.unfetched: what is not here yet cannot be had; the desktop
   * says so).
   */
  private async request(headers: Record<string, string>, cache: RequestCache): Promise<{ res: Response; body: Uint8Array }> {
    for (let tried = 0; ; tried++) {
      this.requests++;
      let failure: string;
      try {
        const res = await fetch(this.url, { headers, cache });
        if (res.status >= 500 || res.status === 429 || res.status === 408) {
          failure = `HTTP ${res.status}`;
          await res.body?.cancel().catch(() => {});
        } else {
          return { res, body: new Uint8Array(await res.arrayBuffer()) };
        }
      } catch (err) {
        failure = String((err as Error)?.message ?? err);
      }
      if (tried === RETRY_MS.length) throw Object.assign(new KError(E.IO, `cannot fetch ${this.url}: ${failure}`), { unfetched: true as const });
      if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: ${failure}`);
      await pause(RETRY_MS[tried], this.signal);
      if (this.signal?.aborted) throw new KError(E.IO, `cannot fetch ${this.url}: ${failure}; the box stopped`);
    }
  }

  private async fetchRange(offset: number, length: number, cache: RequestCache): Promise<Uint8Array> {
    if (this.whole) return this.whole.subarray(offset, offset + length);
    const { res, body } = await this.request({ Range: `bytes=${offset}-${offset + length - 1}` }, cache);
    return this.accept(offset, length, res.status, res.headers.get('ETag'), res.headers.get('Content-Range'), body);
  }

  /**
   * Takes the page's answer to the first request (prefetchImageHead: a 206 for bytes 0 to HEAD_PROBE - 1) as the
   * answer to revalidate(0, HEAD_PROBE), judged by the same checks; throws, with nothing taken, where those would.
   */
  adopt(first: ImageFirst): Uint8Array {
    return this.accept(0, HEAD_PROBE, 206, first.etag, first.range, first.bytes);
  }

  /** A response to a request for [offset, offset + length), judged: its bytes for the request, or what is wrong with it (then nothing of it is kept). */
  private accept(offset: number, length: number, status: number, etag: string | null, contentRange: string | null, body: Uint8Array): Uint8Array {
    if (this.etag && etag && etag !== this.etag) throw new KError(E.IO, `${this.url} changed on the server; reload`);
    if (status === 200) {
      if (this.size !== null && body.length !== this.size) throw new KError(E.IO, `${this.url} changed on the server; reload`);
      this.etag ??= etag;
      this.bytes += body.length;
      this.size = body.length;
      this.whole = body;
      return body.subarray(offset, offset + length);
    }
    if (status !== 206) throw new KError(E.IO, `cannot fetch ${this.url}: HTTP ${status}`);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange ?? '');
    if (!range || Number(range[1]) !== offset) throw new KError(E.IO, `${this.url}: unexpected Content-Range`);
    const total = Number(range[3]);
    if (this.size !== null && total !== this.size) throw new KError(E.IO, `${this.url} changed on the server; reload`);
    if (body.length !== Number(range[2]) - offset + 1) throw new KError(E.IO, `${this.url}: short response`);
    this.etag ??= etag;
    this.size = total;
    this.bytes += body.length;
    return body;
  }
}

// --- reading ------------------------------------------------------------------------

/** Cache API writes batched in one deferred turn, and total queued bytes cap. */
const CACHE_PUT_BATCH = 8;
const MAX_PENDING_CACHE_BYTES = 48 << 20;

interface PendingPut {
  body: Uint8Array | Uint8Array[];
  bytes: number;
}

/** Compressed chunks kept across page loads, under the image id; writes are deferred off active reads. */
class ChunkCache {
  private readonly cache: ImageCache;
  private readonly prefix: string;
  private readonly isBusy: () => boolean;
  private readonly pending = new Map<string, PendingPut>();
  private pendingBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;

  constructor(cache: ImageCache, prefix: string, isBusy: () => boolean) {
    this.cache = cache;
    this.prefix = prefix;
    this.isBusy = isBusy;
  }

  async get(chunk: number): Promise<Uint8Array | null> {
    return this.getKey(this.prefix + chunk);
  }

  async getKey(key: string): Promise<Uint8Array | null> {
    try {
      const res = await this.cache.match(key);
      return res ? new Uint8Array(await res.arrayBuffer()) : null;
    } catch {
      return null;
    }
  }

  private stripeKey(first: number, last: number): string {
    return `${this.prefix}s/${first}-${last}`;
  }

  /** Reads a cached compressed stripe for [first, last]: null on miss, 'bad' on length mismatch. */
  async getStripe(first: number, last: number, expectedBytes: number): Promise<Uint8Array | 'bad' | null> {
    try {
      const res = await this.cache.match(this.stripeKey(first, last));
      if (!res) return null;
      const len = res.headers.get('Content-Length');
      if (len !== null && Number(len) !== expectedBytes) return 'bad';
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.byteLength === expectedBytes ? bytes : 'bad';
    } catch {
      return null;
    }
  }

  putStripe(first: number, last: number, parts: Uint8Array[], bytes: number): void {
    this.enqueue(this.stripeKey(first, last), parts, bytes);
  }

  dropStripe(first: number, last: number): void {
    this.dropKey(this.stripeKey(first, last));
  }

  put(chunk: number, stored: Uint8Array): void {
    const copy = stored.byteOffset === 0 && stored.byteLength === stored.buffer.byteLength ? stored : stored.slice();
    this.enqueue(this.prefix + chunk, copy, copy.byteLength);
  }

  enqueue(key: string, body: Uint8Array | Uint8Array[], bytes: number): void {
    if (bytes > MAX_PENDING_CACHE_BYTES) return;
    const prev = this.pending.get(key);
    if (prev) {
      this.pendingBytes -= prev.bytes;
      this.pending.delete(key);
    }
    while (this.pendingBytes + bytes > MAX_PENDING_CACHE_BYTES) {
      const oldest = this.pending.keys().next();
      if (oldest.done) break;
      const entry = this.pending.get(oldest.value)!;
      this.pendingBytes -= entry.bytes;
      this.pending.delete(oldest.value);
    }
    this.pending.set(key, { body, bytes });
    this.pendingBytes += bytes;
    this.kick();
  }

  kick(): void {
    if (this.flushing || this.timer !== null || this.pending.size === 0 || this.isBusy()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, 0);
    (this.timer as { unref?(): void }).unref?.();
  }

  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      let sliceStart = performance.now();
      while (this.pending.size > 0 && !this.isBusy()) {
        const batch: [string, PendingPut][] = [];
        for (const entry of this.pending) {
          batch.push(entry);
          if (batch.length >= CACHE_PUT_BATCH) break;
        }
        for (const [key, item] of batch) {
          this.pending.delete(key);
          this.pendingBytes -= item.bytes;
        }
        await Promise.all(
          batch.map(([key, item]) => {
            const own = (b: Uint8Array): Uint8Array<ArrayBuffer> =>
              b.buffer instanceof ArrayBuffer ? (b as Uint8Array<ArrayBuffer>) : b.slice();
            const payload = Array.isArray(item.body) ? new Blob(item.body.map(own)) : own(item.body);
            return this.cache.put(key, new Response(payload)).catch(() => {});
          }),
        );
        if (this.pending.size > 0 && !this.isBusy() && performance.now() - sliceStart >= DECODE_SLICE_MS) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 0);
            (t as { unref?(): void }).unref?.();
          });
          sliceStart = performance.now();
        }
      }
    } finally {
      this.flushing = false;
      if (this.pending.size > 0 && !this.isBusy()) this.kick();
    }
  }

  drop(chunk: number): void {
    this.dropKey(this.prefix + chunk);
  }

  dropKey(key: string): void {
    const prev = this.pending.get(key);
    if (prev) {
      this.pendingBytes -= prev.bytes;
      this.pending.delete(key);
    }
    this.cache.delete(key).catch(() => {});
  }
}

export type UnpackResult = { ok: true; data: Uint8Array } | { ok: false; reason: 'corrupt' | 'size' | 'decompress' };

/** Verifies a v3 chunk's SHA-256 and inflates it to `rawLength` bytes (off the kernel thread when provided). */
export type ChunkUnpacker = (
  stored: Uint8Array,
  rawLength: number,
  expectedSha256: string,
  single?: boolean,
) => Promise<UnpackResult>;

/** Inline ChunkUnpacker on this thread: checks SHA-256 first, then raw-inflates up to `rawLength`. */
export async function unpackChunkInline(stored: Uint8Array, rawLength: number, expectedSha256: string): Promise<UnpackResult> {
  if ((await sha256Hex(stored)) !== expectedSha256) return { ok: false, reason: 'corrupt' };
  if (stored.length === rawLength) return { ok: true, data: stored.slice() };
  let data: Uint8Array;
  try {
    data = await inflate(stored, rawLength, () => new KError(E.IO, 'size'));
  } catch (err) {
    return { ok: false, reason: err instanceof KError ? 'size' : 'decompress' };
  }
  if (data.length !== rawLength) return { ok: false, reason: 'size' };
  return { ok: true, data };
}

export interface ReaderOptions {
  /** Keeps compressed chunks across page loads. */
  cache?: ImageCache | null;
  /** URL whose origin the cache keys are made under (the image's URL). */
  cacheBase?: string;
  /** Bytes of decompressed chunks kept in memory (LRU). Default 16 MiB. */
  memoryBudget?: number;
  /** Hears of chunks in the cache that did not match the image and were read again (a reader's first). */
  warn?: (message: string) => void;
  /** Yields a macrotask between decode/copy slices so large reads do not starve the kernel thread (display, syscalls). */
  yieldTurn?: () => Promise<void>;
  /** Verifies and inflates v3 chunks off the kernel thread (Platform.unpackChunk); default inline. */
  unpack?: ChunkUnpacker;
}

/** Chunks verified and inflated together before checking the slice budget (inline path). */
const DECODE_BATCH = 2;
/** Chunks verified and inflated concurrently when a parallel ChunkUnpacker is provided. */
const UNPACK_INFLIGHT = 16;
/** Chunks asked of the persistent Cache API together before checking and decoding them. */
const CACHE_BATCH = 32;
/** Minimum chunk count and raw byte span for coalesced compressed-stripe caching (keeps small reads per-chunk). */
const STRIPE_MIN_CHUNKS = 6;
const STRIPE_MIN_BYTES = 1 << 20;
/** Maximum chunks and stored bytes packed into a single Cache API stripe entry (strictly under MAX_PENDING_CACHE_BYTES). */
const MAX_STRIPE_CHUNKS = 256;
const MAX_STRIPE_BYTES = 32 << 20;
/** Target work slice on the reader's thread (ms) before yielding a macrotask. */
const DECODE_SLICE_MS = 6;

/** Tight owned copy of `bytes` so cached entries never pin a multi-MiB response buffer. */
function tightCopy(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
    ? bytes
    : bytes.slice();
}

/** Tracks verified stored chunks collected for a compressed stripe pending a single deferred Cache API write. */
interface StripeCollector {
  first: number;
  last: number;
  stored: Map<number, Uint8Array>;
}

/**
 * Reads file contents out of an image. Chunks are fetched only when needed;
 * adjacent missing chunks come in one request, a chunk being fetched is never
 * requested again, and decompressed chunks stay in a small LRU cache.
 */
export class ImageReader {
  readonly id: string;
  /** Total size of the file contents. */
  readonly size: number;
  readonly source: ImageSource;
  /** Chunks fetched from the source, found in the persistent cache, and found there not matching their checksum (then fetched). */
  readonly stats = { fetched: 0, cached: 0, discarded: 0 };
  readonly chunkSize: number;
  private readonly dataOffset: number;
  /** Chunk i is stored at data[starts[i], starts[i + 1]). */
  private readonly starts: number[];
  /** Per chunk: its SHA-256 (hex), or its CRC-32 (versions 1 and 2). */
  private readonly sums: (string | number)[];
  private readonly persistent: ChunkCache | null;
  private readonly warn: ((message: string) => void) | undefined;
  private readonly yieldTurn: (() => Promise<void>) | undefined;
  private readonly unpack: ChunkUnpacker | undefined;
  private readonly budget: number;
  /** Decompressed chunks, least recently used first. */
  private readonly memory = new Map<number, Uint8Array>();
  private memoryBytes = 0;
  private readonly pending = new Map<number, Promise<Uint8Array>>();
  /** Active reads/prefetches: deferred cache puts wait until this drops to 0. */
  private activeReads = 0;
  /** The start of the data region, if the read that brought the index brought it too. */
  private readonly prefix: Uint8Array;

  constructor(
    source: ImageSource,
    header: ImageHeader,
    index: ImageIndex,
    options: ReaderOptions = {},
    prefix: Uint8Array = new Uint8Array(0),
  ) {
    this.source = source;
    this.prefix = prefix;
    this.id = index.id;
    this.size = index.size;
    this.chunkSize = index.chunkSize;
    this.dataOffset = header.dataOffset;
    this.starts = [0];
    this.sums = [];
    for (const [len, sum] of index.chunks) {
      this.starts.push(this.starts[this.starts.length - 1] + len);
      this.sums.push(sum);
    }
    this.budget = options.memoryBudget ?? DEFAULT_MEMORY_BUDGET;
    this.persistent =
      options.cache && options.cacheBase
        ? new ChunkCache(options.cache, new URL(`${CACHE_PATH}${this.id}/`, options.cacheBase).href, () => this.activeReads > 0)
        : null;
    this.warn = options.warn;
    this.yieldTurn = options.yieldTurn;
    this.unpack = options.unpack;
  }

  private rawLength(i: number): number {
    return Math.min(this.chunkSize, this.size - i * this.chunkSize);
  }

  private unpackError(i: number, reason: 'corrupt' | 'size' | 'decompress'): KError {
    if (reason === 'corrupt') return new KError(E.IO, `image chunk ${i} is corrupt`);
    if (reason === 'size') return new KError(E.IO, `image chunk ${i} has the wrong size`);
    return new KError(E.IO, `image chunk ${i} does not decompress`);
  }

  /** Whether `stored` is chunk i as the index has it. */
  private async intact(i: number, stored: Uint8Array): Promise<boolean> {
    const sum = this.sums[i];
    return typeof sum === 'string' ? (await sha256Hex(stored)) === sum : crc32(stored) === sum;
  }

  /** Warms chunks covering [offset, offset + length) in one coalesced read without assembling an output copy. */
  prefetch(offset: number, length: number): void {
    if (length <= 0) return;
    const first = Math.floor(offset / this.chunkSize);
    const last = Math.floor((offset + length - 1) / this.chunkSize);
    const missing = new Map<number, PromiseWithResolvers<Uint8Array>>();
    for (let i = first; i <= last; i++) {
      if (this.memory.has(i) || this.pending.has(i)) continue;
      const waiter = Promise.withResolvers<Uint8Array>();
      waiter.promise.catch(() => {});
      this.pending.set(i, waiter.promise);
      missing.set(i, waiter);
    }
    if (missing.size === 0) return;
    const shareFirst = offset > first * this.chunkSize;
    const shareLast = offset + length < Math.min((last + 1) * this.chunkSize, this.size);
    this.activeReads++;
    void this.load([...missing.keys()], missing, first, last, shareFirst, shareLast).finally(() => {
      if (--this.activeReads === 0) this.persistent?.kick();
    });
  }

  /** Bytes [offset, offset + length) of the content stream. */
  async read(offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    if (length === 0) return out;
    this.activeReads++;
    try {
      const first = Math.floor(offset / this.chunkSize);
      const last = Math.floor((offset + length - 1) / this.chunkSize);
      const parts: (Uint8Array | Promise<Uint8Array>)[] = [];
      const missing = new Map<number, PromiseWithResolvers<Uint8Array>>();
      for (let i = first; i <= last; i++) {
        const hit = this.memory.get(i);
        if (hit) {
          this.memory.delete(i);
          this.memory.set(i, hit);
        }
        const part = hit ?? this.pending.get(i);
        if (part) {
          parts.push(part);
          continue;
        }
        const waiter = Promise.withResolvers<Uint8Array>();
        this.pending.set(i, waiter.promise);
        missing.set(i, waiter);
        parts.push(waiter.promise);
      }
      const shareFirst = offset > first * this.chunkSize;
      const shareLast = offset + length < Math.min((last + 1) * this.chunkSize, this.size);
      if (missing.size > 0) void this.load([...missing.keys()], missing, first, last, shareFirst, shareLast);
      const chunks = await Promise.all(parts);
      let sliceStart = performance.now();
      for (let k = 0; k < chunks.length; k++) {
        if (k > 0 && (k & 7) === 0 && this.yieldTurn && performance.now() - sliceStart >= DECODE_SLICE_MS) {
          await this.yieldTurn();
          sliceStart = performance.now();
        }
        const chunk = chunks[k];
        const start = (first + k) * this.chunkSize;
        const from = Math.max(offset, start);
        const to = Math.min(offset + length, start + chunk.length);
        out.set(chunk.subarray(from - start, to - start), from - offset);
      }
      return out;
    } finally {
      if (--this.activeReads === 0) this.persistent?.kick();
    }
  }

  /** Splits [first, last] into stripe ranges eligible for single-entry compressed-stripe caching. */
  private stripeRanges(first: number, last: number): [number, number][] {
    const count = last - first + 1;
    if (!this.persistent || count < STRIPE_MIN_CHUNKS || typeof this.sums[first] !== 'string') return [];
    const rawSpan = Math.min((last + 1) * this.chunkSize, this.size) - first * this.chunkSize;
    if (rawSpan < STRIPE_MIN_BYTES) return [];
    const ranges: [number, number][] = [];
    for (let a = first; a <= last; ) {
      const maxB = Math.min(a + MAX_STRIPE_CHUNKS - 1, last);
      let b = a;
      while (b < maxB && this.starts[b + 2] - this.starts[a] <= MAX_STRIPE_BYTES) b++;
      if (b - a + 1 >= STRIPE_MIN_CHUNKS && this.starts[b + 1] - this.starts[a] <= MAX_STRIPE_BYTES) ranges.push([a, b]);
      a = b + 1;
    }
    return ranges;
  }

  /** Loads chunks from the persistent cache (compressed stripes, then per-chunk) or the source, settling one waiter per chunk. */
  private async load(
    chunks: number[],
    waiters: Map<number, PromiseWithResolvers<Uint8Array>>,
    spanFirst = chunks[0],
    spanLast = chunks[chunks.length - 1],
    shareFirst = false,
    shareLast = false,
  ): Promise<void> {
    let aborted = false;
    const isAborted = (): boolean => aborted;
    const settle = (i: number, data: Uint8Array): void => {
      if (aborted) return;
      const waiter = waiters.get(i);
      if (!waiter) return;
      this.remember(i, data);
      if (this.pending.get(i) === waiter.promise) this.pending.delete(i);
      waiter.resolve(data);
      waiters.delete(i);
    };
    const discard = (i: number): void => {
      if (this.stats.discarded++ === 0) this.warn?.(`image ${this.id}: chunk ${i} in the cache does not match the image; read again`);
    };
    try {
      let remote = chunks;
      const chunkCollector = new Map<number, StripeCollector>();
      const collectors: StripeCollector[] = [];
      const attachCollector = (a: number, b: number): StripeCollector | null => {
        // Only write a stripe when this load covers every chunk of [a, b].
        for (let i = a; i <= b; i++) if (!waiters.has(i)) return null;
        const c: StripeCollector = { first: a, last: b, stored: new Map() };
        collectors.push(c);
        for (let i = a; i <= b; i++) chunkCollector.set(i, c);
        return c;
      };

      if (this.persistent) {
        const cache = this.persistent;
        remote = [];
        const perChunk: number[] = [];
        const resolved = new Set<number>();
        const ranges = this.stripeRanges(spanFirst, spanLast);
        if (ranges.length > 0) {
          const stripeLookups = await Promise.all(
            ranges.map(async ([a, b]) => {
              const expected = this.starts[b + 1] - this.starts[a];
              const got = await cache.getStripe(a, b, expected);
              return { a, b, got };
            }),
          );
          for (const { a, b, got } of stripeLookups) {
            const needed: number[] = [];
            for (let i = a; i <= b; i++) if (waiters.has(i)) needed.push(i);
            if (needed.length === 0) continue;
            if (got === null) {
              attachCollector(a, b);
              continue;
            }
            if (got === 'bad') {
              cache.dropStripe(a, b);
              discard(needed[0]);
              attachCollector(a, b);
              continue;
            }
            // Stripe hit: still verify every chunk's SHA-256 against index.chunks[i] before decoding.
            const base = this.starts[a];
            const hits = needed.map((i) => ({ i, stored: got.subarray(this.starts[i] - base, this.starts[i + 1] - base) }));
            let damaged = false;
            const validStored: [number, Uint8Array][] = [];
            if (this.unpack) {
              const results = await this.unpackMany(hits, false);
              for (let k = 0; k < hits.length; k++) {
                const { i, stored } = hits[k];
                const res = results[k];
                if (res.ok) {
                  settle(i, res.data);
                  this.stats.cached++;
                  resolved.add(i);
                  validStored.push([i, stored]);
                } else if (res.reason === 'corrupt') {
                  if (!damaged) {
                    damaged = true;
                    cache.dropStripe(a, b);
                  }
                  discard(i);
                  remote.push(i);
                  resolved.add(i);
                } else {
                  throw this.unpackError(i, res.reason);
                }
              }
            } else {
              const decoded = new Array<Uint8Array | null>(hits.length);
              await this.forEachBatch(hits.length, (k) => {
                const { i, stored } = hits[k];
                return (async () => {
                  if (await this.intact(i, stored)) {
                    decoded[k] = await this.decode(i, stored);
                  } else {
                    decoded[k] = null;
                  }
                })();
              });
              for (let k = 0; k < hits.length; k++) {
                const { i, stored } = hits[k];
                const data = decoded[k];
                if (data !== null) {
                  settle(i, data);
                  this.stats.cached++;
                  resolved.add(i);
                  validStored.push([i, stored]);
                } else {
                  if (!damaged) {
                    damaged = true;
                    cache.dropStripe(a, b);
                  }
                  discard(i);
                  remote.push(i);
                  resolved.add(i);
                }
              }
            }
            if (damaged && needed.length === b - a + 1) {
              const c: StripeCollector = { first: a, last: b, stored: new Map() };
              for (const [i, stored] of validStored) c.stored.set(i, tightCopy(stored));
              collectors.push(c);
              for (const i of needed) if (!c.stored.has(i)) chunkCollector.set(i, c);
            }
          }
        }

        for (const i of chunks) if (!resolved.has(i)) perChunk.push(i);

        for (let off = 0; off < perChunk.length; off += CACHE_BATCH) {
          const slice = perChunk.slice(off, off + CACHE_BATCH);
          const found = await Promise.all(slice.map((i) => cache.get(i)));
          if (this.unpack && slice.length > 0 && typeof this.sums[slice[0]] === 'string') {
            const hits: { i: number; stored: Uint8Array }[] = [];
            for (let k = 0; k < slice.length; k++) {
              const stored = found[k];
              if (!stored) remote.push(slice[k]);
              else hits.push({ i: slice[k], stored });
            }
            if (hits.length > 0) {
              const results = await this.unpackMany(hits, hits.length === 1 && chunks.length === 1);
              for (let k = 0; k < hits.length; k++) {
                const { i, stored } = hits[k];
                const res = results[k];
                if (res.ok) {
                  chunkCollector.get(i)?.stored.set(i, tightCopy(stored));
                  settle(i, res.data);
                  this.stats.cached++;
                } else if (res.reason === 'corrupt') {
                  cache.drop(i);
                  discard(i);
                  remote.push(i);
                } else {
                  throw this.unpackError(i, res.reason);
                }
              }
            }
          } else {
            const sliceStart = await this.forEachBatch(slice.length, (k) => {
              const i = slice[k];
              const stored = found[k];
              if (!stored) {
                remote.push(i);
                return null;
              }
              return (async () => {
                if (await this.intact(i, stored)) {
                  chunkCollector.get(i)?.stored.set(i, tightCopy(stored));
                  settle(i, await this.decode(i, stored));
                  this.stats.cached++;
                  return;
                }
                // Damaged, or changed by someone who can write the cache: gone, and read from the source.
                cache.drop(i);
                discard(i);
                remote.push(i);
              })();
            });
            if (off + CACHE_BATCH < perChunk.length && this.yieldTurn && performance.now() - sliceStart >= DECODE_SLICE_MS) {
              await this.yieldTurn();
            }
          }
        }
        remote.sort((a, b) => a - b);
      }
      // Runs of adjacent chunks, one request each.
      const runs: number[][] = [];
      for (const i of remote) {
        const run = runs[runs.length - 1];
        if (run && run[run.length - 1] === i - 1) run.push(i);
        else runs.push([i]);
      }
      const cacheChunk = (i: number, stored: Uint8Array): void => {
        if (aborted) return;
        const c = chunkCollector.get(i);
        if (c) c.stored.set(i, tightCopy(stored));
        else this.persistent?.put(i, stored);
      };
      await Promise.all(
        runs.map((run) =>
          this.fetchRun(run, settle, cacheChunk, isAborted).catch((err) => {
            aborted = true;
            throw err;
          }),
        ),
      );
      if (this.persistent && collectors.length > 0) {
        for (const c of collectors) {
          const need = c.last - c.first + 1;
          if (c.stored.size !== need) continue;
          const parts: Uint8Array[] = [];
          for (let i = c.first; i <= c.last; i++) parts.push(c.stored.get(i)!);
          this.persistent.putStripe(c.first, c.last, parts, this.starts[c.last + 1] - this.starts[c.first]);
          // When a stripe's first or last chunk is shared with an adjacent file outside this span, also keep
          // that boundary chunk under its per-chunk key so another app reading the neighbor first avoids a refetch.
          if (shareFirst && c.first === spanFirst) this.persistent.put(c.first, parts[0]);
          if (shareLast && c.last === spanLast) this.persistent.put(c.last, parts[parts.length - 1]);
        }
      }
    } catch (err) {
      aborted = true;
      const error = err instanceof KError ? err : new KError(E.IO, String((err as Error)?.message ?? err));
      for (const [i, waiter] of waiters) {
        if (this.pending.get(i) === waiter.promise) this.pending.delete(i);
        waiter.reject(error);
      }
      waiters.clear();
    }
  }

  /** Verifies and inflates `items` through `this.unpack` with bounded concurrency, preserving order. */
  private async unpackMany(items: { i: number; stored: Uint8Array }[], single: boolean): Promise<UnpackResult[]> {
    const out = new Array<UnpackResult>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const k = next++;
        if (k >= items.length) return;
        const { i, stored } = items[k];
        out[k] = await this.unpack!(stored, this.rawLength(i), this.sums[i] as string, single);
      }
    };
    const n = Math.min(UNPACK_INFLIGHT, items.length);
    await Promise.all(Array.from({ length: n }, worker));
    return out;
  }

  /** Runs `task(0..count-1)` in bounded concurrent batches, yielding a macrotask between time slices. */
  private async forEachBatch(count: number, task: (k: number) => Promise<void> | null): Promise<number> {
    let sliceStart = performance.now();
    for (let at = 0; at < count; at += DECODE_BATCH) {
      if (at > 0 && this.yieldTurn && performance.now() - sliceStart >= DECODE_SLICE_MS) {
        await this.yieldTurn();
        sliceStart = performance.now();
      }
      const end = Math.min(at + DECODE_BATCH, count);
      const batch: Promise<void>[] = [];
      for (let k = at; k < end; k++) {
        const p = task(k);
        if (p) batch.push(p);
      }
      if (batch.length > 0) await Promise.all(batch);
    }
    return sliceStart;
  }

  private async fetchRun(
    run: number[],
    settle: (i: number, data: Uint8Array) => void,
    cacheChunk: (i: number, stored: Uint8Array) => void,
    isAborted: () => boolean,
  ): Promise<void> {
    if (isAborted()) return;
    const start = this.starts[run[0]];
    const end = this.starts[run[run.length - 1] + 1];
    const totalLen = end - start;
    // What the first read of the image brought beyond the index is not asked for again.
    const have = Math.min(Math.max(this.prefix.length - start, 0), totalLen);
    if (this.unpack && typeof this.sums[run[0]] === 'string') {
      await this.fetchRunParallel(run, start, totalLen, have, settle, cacheChunk, isAborted);
      return;
    }
    let bytes = this.prefix.subarray(start, start + have);
    if (have < totalLen) {
      const rest = await this.source.read(this.dataOffset + start + have, totalLen - have);
      if (isAborted()) return;
      if (rest.length !== totalLen - have) throw new KError(E.IO, 'image is truncated');
      if (have === 0) bytes = rest;
      else {
        const joined = new Uint8Array(totalLen);
        joined.set(bytes);
        joined.set(rest, have);
        bytes = joined;
      }
    }
    const decoded = new Array<Uint8Array>(run.length);
    await this.forEachBatch(run.length, (k) => {
      if (isAborted()) return null;
      return (async () => {
        const i = run[k];
        const stored = bytes.subarray(this.starts[i] - start, this.starts[i + 1] - start);
        if (!(await this.intact(i, stored))) throw new KError(E.IO, `image chunk ${i} is corrupt`);
        if (isAborted()) return;
        cacheChunk(i, stored);
        decoded[k] = await this.decode(i, stored);
      })();
    });
    if (isAborted()) return;
    this.stats.fetched += run.length;
    run.forEach((i, k) => settle(i, decoded[k]));
  }

  /** Streams `run` chunk-by-chunk into parallel `this.unpack` workers and settles in ascending chunk order. */
  private async fetchRunParallel(
    run: number[],
    start: number,
    totalLen: number,
    have: number,
    settle: (i: number, data: Uint8Array) => void,
    cacheChunk: (i: number, stored: Uint8Array) => void,
    isAborted: () => boolean,
  ): Promise<void> {
    let failed: unknown = null;
    let nextSettle = 0;
    let active = 0;
    let doneCount = 0;
    const ready = new Map<number, Uint8Array>();
    const queue: { k: number; i: number; stored: Uint8Array }[] = [];
    const allDone = Promise.withResolvers<void>();
    allDone.promise.catch(() => {});
    const single = run.length === 1;

    const fail = (err: unknown): void => {
      if (failed === null) {
        failed = err instanceof KError ? err : new KError(E.IO, String((err as Error)?.message ?? err));
        allDone.reject(failed);
      }
    };

    const pump = (): void => {
      while (failed === null && !isAborted() && active < UNPACK_INFLIGHT && queue.length > 0) {
        const { k, i, stored } = queue.shift()!;
        active++;
        this.unpack!(stored, this.rawLength(i), this.sums[i] as string, single).then(
          (res) => {
            active--;
            if (failed !== null) return;
            if (isAborted()) {
              queue.length = 0;
              ready.clear();
              if (active === 0) allDone.resolve();
              return;
            }
            if (!res.ok) {
              fail(this.unpackError(i, res.reason));
              return;
            }
            cacheChunk(i, stored);
            ready.set(k, res.data);
            while (ready.has(nextSettle)) {
              const d = ready.get(nextSettle)!;
              ready.delete(nextSettle);
              this.stats.fetched++;
              settle(run[nextSettle], d);
              nextSettle++;
            }
            if (++doneCount === run.length) allDone.resolve();
            else pump();
          },
          fail,
        );
      }
    };

    let cursor = 0;
    let fill = 0;
    let totalFed = 0;
    let buf: Uint8Array | null = null;
    const feed = (piece: Uint8Array): void => {
      if (failed !== null) throw failed;
      if (isAborted()) throw new KError(E.IO, 'image load aborted');
      totalFed += piece.length;
      let at = 0;
      while (at < piece.length && cursor < run.length) {
        const i = run[cursor];
        const need = this.starts[i + 1] - this.starts[i];
        if (fill === 0 && piece.length - at >= need) {
          const stored = piece.subarray(at, at + need);
          at += need;
          queue.push({ k: cursor++, i, stored });
        } else {
          buf ??= new Uint8Array(need);
          const take = Math.min(need - fill, piece.length - at);
          buf.set(piece.subarray(at, at + take), fill);
          fill += take;
          at += take;
          if (fill === need) {
            queue.push({ k: cursor++, i, stored: buf });
            buf = null;
            fill = 0;
          }
        }
      }
      pump();
    };

    try {
      if (have > 0) feed(this.prefix.subarray(start, start + have));
      if (have < totalLen) {
        if (this.source.readStream) await this.source.readStream(this.dataOffset + start + have, totalLen - have, feed);
        else feed(await this.source.read(this.dataOffset + start + have, totalLen - have));
      }
      if (isAborted()) {
        queue.length = 0;
        ready.clear();
        return;
      }
      if (failed !== null) throw failed;
      if (totalFed !== totalLen) throw new KError(E.IO, 'image is truncated');
    } catch (err) {
      fail(err);
      throw err;
    }
    await allDone.promise;
  }

  private async decode(i: number, stored: Uint8Array): Promise<Uint8Array> {
    const raw = this.rawLength(i);
    // Stored as is; copied so that a chunk never pins the response it came in.
    if (stored.length === raw) return stored.slice();
    let data: Uint8Array;
    try {
      data = await inflate(stored, raw, () => new KError(E.IO, `image chunk ${i} has the wrong size`));
    } catch (err) {
      throw err instanceof KError ? err : new KError(E.IO, `image chunk ${i} does not decompress`);
    }
    if (data.length !== raw) throw new KError(E.IO, `image chunk ${i} has the wrong size`);
    return data;
  }

  private remember(i: number, data: Uint8Array): void {
    this.memory.set(i, data);
    this.memoryBytes += data.length;
    for (const [old, chunk] of this.memory) {
      if (this.memoryBytes <= this.budget) break;
      this.memory.delete(old);
      this.memoryBytes -= chunk.length;
    }
  }
}

// --- opening ------------------------------------------------------------------------

export interface OpenedImage {
  /** The directory tree, for mounting; not kept by the reader. */
  root: ImageEntry;
  /** A layer: the ids of the images it goes over (ImageIndex.lower). */
  lower: string[] | null;
  /** A layer of version 3: the digests of those images (ImageIndex.lowerSha256). */
  lowerSha256: string[] | null;
  /** A layer: the directories kept in memory under storages it saved (ImageIndex.local). */
  local: Record<string, ImageEntry> | null;
  reader: ImageReader;
  /** Bytes at the start of the content stream that a boot reads (ImageIndex.warm); 0: none. */
  warm: number;
  version: number;
  /** The image's digest: the SHA-256 of its header and stored index, as read (hex). */
  sha256: string;
}

export interface OpenOptions extends ReaderOptions {
  /**
   * The image's digest (hex; tools/mkimage.mjs prints it): the header and
   * index must have it, which pins every chunk; one of version 1 or 2 is
   * refused (EINVAL), as is a value that is not a SHA-256.
   */
  sha256?: string | null;
  /** Aborts once the box stops: a request of an image on a web server is not tried again then (HttpSource). */
  signal?: AbortSignal;
  /** An image on a web server: the page's answer to the first request, which stands for it when it passes the checks of one (openImageUrl). */
  first?: ImageFirst;
}

/** The digest an image must have, if one is given (lowercase); EINVAL if what is given is not a SHA-256. */
function expectedDigest(options: OpenOptions): string | null {
  if (options.sha256 === undefined || options.sha256 === null) return null;
  const sha = sha256Option(options.sha256);
  if (sha === null) throw new KError(E.INVAL, `an image's SHA-256 is 64 hex digits, not ${JSON.stringify(options.sha256).slice(0, 80)}`);
  return sha;
}

/**
 * Header and index of an image (one read, two when the index is large), and
 * whatever the first read brought of the data region.
 */
async function readHead(read: ImageSource['read'], given?: Uint8Array): Promise<{ head: Uint8Array; prefix: Uint8Array }> {
  const first = given ?? (await read(0, HEAD_PROBE));
  const header = decodeHeader(first);
  const end = header.indexOffset + header.indexLength;
  if (first.length >= end) return { head: first.subarray(0, end), prefix: first.subarray(header.dataOffset) };
  const rest = await read(first.length, end - first.length);
  if (rest.length !== end - first.length) throw corrupt('truncated index');
  const head = new Uint8Array(end);
  head.set(first);
  head.set(rest, first.length);
  return { head, prefix: new Uint8Array(0) };
}

/** Header and index (`head`: the image's bytes up to the end of its index) checked and decoded; `sha`: the digest they must have. */
async function decodeHead(
  source: ImageSource,
  head: Uint8Array,
  options: ReaderOptions,
  sha: string | null,
  url: string | null,
  prefix?: Uint8Array,
): Promise<OpenedImage> {
  const header = decodeHeader(head);
  const indexEnd = header.indexOffset + header.indexLength;
  if (head.length < indexEnd) throw corrupt('truncated index');
  const stored = head.subarray(header.indexOffset, indexEnd);
  // When pinned (sha !== null), digest === sha already cryptographically authenticates every byte of
  // head[0..indexEnd] (header and compressed index alike), so the redundant 32-bit indexCheck hash is skipped.
  // When unpinned (sha === null), start indexCheck concurrently with the full head digest before inflating.
  const checkP = sha === null && header.version === IMAGE_VERSION ? indexCheck(stored) : null;
  checkP?.catch(() => {});
  const digest = await sha256Hex(head.subarray(0, indexEnd));
  const at = url ? `${url}: ` : '';
  if (sha !== null && digest !== sha) throw new KError(E.IO, `${at}the SHA-256 of the image's header and index is ${digest}, not ${sha} as given`);
  const end = header.dataOffset + header.dataLength;
  if (source.size !== null && source.size !== end) throw corrupt(`the file has ${source.size} bytes, its header says ${end}`);
  if (sha !== null && header.version !== IMAGE_VERSION) {
    throw new KError(
      E.INVAL,
      `${at}the image is of version ${header.version}, whose chunks have no SHA-256: a SHA-256 cannot pin it; ` +
        'write it again (tools/mkimage.mjs, or export the snapshot again)',
    );
  }
  if (sha === null) {
    const check =
      checkP !== null ? await checkP : header.version === OLD_LAYER_VERSION ? crc32(stored) : header.indexCheck;
    if (check !== header.indexCheck) throw corrupt(`the index does not match its ${header.version === IMAGE_VERSION ? 'SHA-256' : 'CRC'}`);
  }
  let json: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await inflate(stored, MAX_INDEX_BYTES, () => corrupt('index too large')));
    json = JSON.parse(text);
  } catch (err) {
    throw err instanceof KError ? err : corrupt('unreadable index');
  }
  const index = checkIndex(json, header.dataLength, header.version);
  const reader = new ImageReader(source, header, index, options, prefix);
  return {
    root: index.root,
    lower: index.lower ?? null,
    lowerSha256: index.lowerSha256 ?? null,
    local: index.local ?? null,
    reader,
    warm: index.warm ?? 0,
    version: header.version,
    sha256: digest,
  };
}

/** Opens an image: reads its header and index, and nothing else. */
export async function openImage(source: ImageSource, options: OpenOptions = {}): Promise<OpenedImage> {
  const sha = expectedDigest(options);
  const { head, prefix } = await readHead((offset, length) => source.read(offset, length));
  return decodeHead(source, head, options, sha, null, prefix);
}

/**
 * Opens an image on a web server. Its header and index are asked of the server every time: the browser's
 * HTTP cache answers when the server says they have not changed (Chromium: the server sends nothing else),
 * and no script of the origin can write it. With a cache (the Cache API, which every script of the origin
 * can write), the chunks read are kept there under the image's id, each checked against the index as it is
 * read; when the image at `url` changes, those of the version before go.
 *
 * With a digest (`sha256`) and a cache, the header and index are kept there too, under the digest: the next open
 * takes them from the cache and asks the server for nothing, once their SHA-256 is the digest (what the cache holds
 * is the embedder's to trust no more than any script of the origin: it is not used before that, and nothing is
 * kept with it that is not under the digest). The file's length is its header's, so that a chunk read from a server
 * whose file is another one fails as a file that changed (HttpSource), or, of the same length, by its own SHA-256.
 */
export async function openImageUrl(url: string, options: OpenOptions = {}): Promise<OpenedImage> {
  const { first, ...own } = options;
  const sha = expectedDigest(own);
  if (sha !== null && own.cache) {
    const kept = await openKept(url, sha, own, first?.kept ? first.bytes : undefined);
    if (kept) return kept;
  }
  // The page's answer to the first request (prefetchImageHead), if it made it: judged as the kernel's own would be.
  // One that does not pass, or whose image then does not open, is as good as none: the kernel reads the image itself.
  if (first && !first.kept) {
    try {
      const source = new HttpSource(url, own.signal);
      return await openImageAt(url, source, own, source.adopt(first));
    } catch {
      // Below.
    }
  }
  return openImageAt(url, new HttpSource(url, own.signal), own);
}

/** The image from the header and index the cache keeps under its digest, or null (and they go) when they are not what the digest says. */
async function openKept(url: string, sha: string, options: OpenOptions, prefetched?: Uint8Array): Promise<OpenedImage | null> {
  const cache = options.cache!;
  const key = pinnedHeadKey(url, sha);
  let head = prefetched;
  if (!head) {
    const res = await cache.match(key).catch(() => undefined);
    if (!res) return null;
    try {
      head = new Uint8Array(await res.arrayBuffer());
    } catch {
      cache.delete(key).catch(() => {});
      return null;
    }
  }
  try {
    const header = decodeHeader(head);
    const source = new HttpSource(url, options.signal);
    source.size = header.dataOffset + header.dataLength;
    const image = await decodeHead(source, head, { ...options, cacheBase: url }, sha, url);
    await noteImage(cache, url, image, sha);
    return image;
  } catch {
    cache.delete(key).catch(() => {});
    return null;
  }
}

async function openImageAt(url: string, source: HttpSource, options: OpenOptions, first?: Uint8Array): Promise<OpenedImage> {
  const sha = expectedDigest(options);
  const cache = options.cache ?? null;
  const { head, prefix } = await readHead((offset, length) => source.revalidate(offset, length), first);
  const image = await decodeHead(source, head, { ...options, cache, cacheBase: url }, sha, url, prefix);
  if (cache) {
    await noteImage(cache, url, image, sha);
    if (sha !== null) cache.put(pinnedHeadKey(url, sha), new Response(head.slice())).catch(() => {});
  }
  return image;
}

/**
 * Which image the chunks under `url` are of: what to drop when it changes (anyone on the origin can change the note:
 * then chunks go that are read again), and with them the headers and indexes kept for `url` under other digests than `sha`.
 */
async function noteImage(cache: ImageCache, url: string, image: OpenedImage, sha: string | null): Promise<void> {
  const key = new URL(`${CACHE_PATH}head?${encodeURIComponent(url)}`, url).href;
  const id = image.reader.id;
  const old = (await cache.match(key).catch(() => undefined))?.headers.get('X-Image-Id');
  if (old !== id) {
    cache.put(key, new Response(null, { headers: { 'X-Image-Id': id } })).catch(() => {});
    if (old) void dropOld(cache, url, old, sha);
  }
}

/** Drops what the cache keeps of the image that was at `base` before: the chunks under `id`, and what pinnedHeadKey() names for other digests than `sha`. */
async function dropOld(cache: ImageCache, base: string, id: string, sha: string | null): Promise<void> {
  // The id comes from the cache: a key of anything else would make a prefix of other keys.
  const chunks = /^[0-9a-f]{16,64}$/.test(id) ? new URL(`${CACHE_PATH}${id}/`, base).href : null;
  const heads = new URL(`${CACHE_PATH}pinned/`, base).href;
  const of = `?${encodeURIComponent(base)}`;
  const kept = sha === null ? null : pinnedHeadKey(base, sha);
  const old = (key: string): boolean => (chunks !== null && key.startsWith(chunks)) || (key.startsWith(heads) && key.endsWith(of) && key !== kept);
  try {
    for (const req of await cache.keys()) if (old(req.url)) await cache.delete(req);
  } catch {
    // Best effort.
  }
}

// --- writing (in the kernel: web APIs only; tools/mkimage.mjs writes images on the host) ---

async function deflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** One file's contents in the content stream: its bytes, or what reads them. */
export type ContentPiece = Uint8Array | (() => Promise<Uint8Array>);

/** A chunk as stored: raw-deflated if that is smaller, else `raw` itself. */
export type ChunkPacker = (raw: Uint8Array) => Promise<Uint8Array>;

/** ChunkPacker on this thread. */
export async function packChunk(raw: Uint8Array): Promise<Uint8Array> {
  const packed = await deflate(raw);
  return packed.length < raw.length ? packed : raw;
}

export interface EncodeOptions {
  /** Makes a layer over these images (their ids and digests, the lowest first). */
  lower?: { id: string; sha256: string }[];
  /** A layer's directories kept in memory under storages (ImageIndex.local); their contents follow the root's in `pieces`. */
  local?: Record<string, ImageEntry>;
  /** Deflates the chunks (default true); without, they are stored as they are, which is many times faster. */
  compress?: boolean;
  /** Deflates them elsewhere (Platform.packChunk: on other threads); default packChunk. */
  pack?: ChunkPacker;
  chunkSize?: number;
}

export interface EncodedImage {
  blob: Blob;
  id: string;
  chunks: number;
  /** Length of the content stream. */
  size: number;
  /** The image's digest (its header and index): what boots from it pin it by. */
  sha256: string;
}

/** Chunks being deflated at once. */
const DEFLATE_WINDOW = 8;
/** Stored chunks are gathered into a Blob every so many bytes, so that memory holds no more than that. */
const FOLD_BYTES = 16 << 20;

/**
 * Writes an image from its tree (the files' `o` and `s` set) and the
 * contents of its content stream in order. The id is random: images written
 * here are not reproducible builds, and a Blob is never hashed whole.
 */
export async function encodeImage(root: ImageEntry, pieces: ContentPiece[], options: EncodeOptions = {}): Promise<EncodedImage> {
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  if (!isUint(chunkSize) || chunkSize === 0 || chunkSize > MAX_CHUNK_SIZE) throw new KError(E.INVAL, `bad chunk size ${chunkSize}`);
  const compress = options.compress ?? true;
  const pack = options.pack ?? packChunk;
  const table: [number, string][] = [];
  const parts: BlobPart[] = [];
  let folded: Uint8Array[] = [];
  let foldedBytes = 0;
  let inflight: Promise<void>[] = [];
  let size = 0;

  const store = async (index: number, raw: Uint8Array): Promise<void> => {
    const stored = compress ? await pack(raw) : raw;
    table[index] = [stored.length, await sha256Hex(stored)];
    folded[index] = stored;
  };
  // Chunks are numbered from the start; `folded` holds those since the last fold, at their numbers.
  let firstUnfolded = 0;
  const fold = (upTo: number): void => {
    const run = folded.slice(firstUnfolded, upTo) as Uint8Array<ArrayBuffer>[];
    if (run.length > 0) parts.push(new Blob(run));
    for (let i = firstUnfolded; i < upTo; i++) delete folded[i];
    firstUnfolded = upTo;
    foldedBytes = 0;
  };

  let chunk = new Uint8Array(chunkSize);
  let fill = 0;
  let next = 0;
  const flush = async (): Promise<void> => {
    if (fill === 0) return;
    const raw = fill === chunkSize ? chunk : chunk.subarray(0, fill);
    inflight.push(store(next++, raw));
    foldedBytes += fill;
    chunk = new Uint8Array(chunkSize);
    fill = 0;
    if (inflight.length >= DEFLATE_WINDOW || foldedBytes >= FOLD_BYTES) {
      await Promise.all(inflight);
      inflight = [];
      if (foldedBytes >= FOLD_BYTES) fold(next);
    }
  };
  for (const piece of pieces) {
    const bytes = piece instanceof Uint8Array ? piece : await piece();
    size += bytes.length;
    for (let at = 0; at < bytes.length; ) {
      const n = Math.min(chunkSize - fill, bytes.length - at);
      chunk.set(bytes.subarray(at, at + n), fill);
      fill += n;
      at += n;
      if (fill === chunkSize) await flush();
    }
  }
  await flush();
  await Promise.all(inflight);
  fold(next);
  folded = [];

  const random = crypto.getRandomValues(new Uint8Array(16));
  const id = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
  const index: ImageIndex = { id, chunkSize, size, chunks: table, root };
  if (options.lower) {
    index.lower = options.lower.map((l) => l.id);
    index.lowerSha256 = options.lower.map((l) => l.sha256);
    if (options.local && Object.keys(options.local).length > 0) index.local = options.local;
  }
  const packedIndex = await deflate(new TextEncoder().encode(JSON.stringify(index)));
  const data = new Blob(parts);
  const header = encodeHeader({
    indexCheck: await indexCheck(packedIndex),
    indexOffset: HEADER_SIZE,
    indexLength: packedIndex.length,
    dataOffset: HEADER_SIZE + packedIndex.length,
    dataLength: data.size,
  });
  const head = new Uint8Array(HEADER_SIZE + packedIndex.length);
  head.set(header);
  head.set(packedIndex, HEADER_SIZE);
  const blob = new Blob([head as Uint8Array<ArrayBuffer>, data]);
  return { blob, id, chunks: table.length, size, sha256: await sha256Hex(head) };
}
