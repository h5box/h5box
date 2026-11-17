// Root filesystem images (*.h5img): a whole directory tree in one file, read
// in pieces so that a box downloads only the parts it actually uses.
// tools/mkimage.mjs writes them; fs/imagefs.ts mounts them.
//
// Layout (integers little-endian):
//
//   header  48 bytes: magic "\x89h5img\r\n", u32 version (1 or 2), u32 index CRC
//           (version 2: CRC-32 of the stored index; version 1: 0, not checked),
//           u64 index offset, u64 index length, u64 data offset, u64 data length
//   index   raw deflate of the JSON ImageIndex below
//   data    the chunks, one after the other
//
// The contents of all regular files, concatenated with the files of one
// directory next to each other, form one content stream; a file entry's `o`
// is its offset in that stream. The stream is cut into `chunkSize` pieces,
// each stored raw-deflated, or as is when deflating does not make it smaller:
// a chunk is deflated exactly when its stored length is below its raw length.
//
// Version 2 is a layer (a snapshot, snapshot.ts): what changed on top of the
// images its index lists in `lower`, which must be mounted first. Its entries
// replace those below at their paths and directories merge, as with any
// image; besides, an entry may be a whiteout (`w`: what is below at this
// path goes), a directory may be opaque (`q`: it replaces the one below
// instead of merging with it) or be there only for what it holds (`k`: the
// one below keeps its attributes), and a file's contents may be in an image
// below (`b`: its index in `lower`; `o` is then the offset in that image).
// A layer may also carry, in `local`, directories that were kept in the
// box's memory under a mounted storage (LocalDirs, extfs.ts), by the path
// they had in the box: plain trees, their contents in the same stream, put
// back when a storage is mounted there again (imagefs.ts).
//
// What is checked: the file's length against the header, the index (its CRC
// in version 2, then every field) before anything is mounted, and each chunk
// against its CRC when it is read. CRC-32 finds damage (a truncated or
// mangled download, a stale cache), not tampering: whoever can change the
// file can change the CRCs (docs/snapshots.md, "完整性").

import { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG } from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';

export const IMAGE_MAGIC = Uint8Array.of(0x89, 0x68, 0x35, 0x69, 0x6d, 0x67, 0x0d, 0x0a);
export const IMAGE_VERSION = 1;
/** The version of layers (snapshots): images over the images their index names. */
export const LAYER_VERSION = 2;
export const HEADER_SIZE = 48;
export const DEFAULT_CHUNK_SIZE = 256 * 1024;
/**
 * What the first request of an image asks for: the header and the whole index, unless the index is
 * longer (then one more request brings the rest). One chunk: the demo's index is over 60 KiB, and what
 * follows it is the start of the first files (/bin: the shell), which a boot reads next anyway.
 */
export const HEAD_PROBE = DEFAULT_CHUNK_SIZE;
/** Decompressed chunks kept in memory, by default. */
const DEFAULT_MEMORY_BUDGET = 16 * 1024 * 1024;
/** Where cache keys live, under the image's origin; nothing is ever fetched from there. */
const CACHE_PATH = '/.h5box-image/';

export interface ImageHeader {
  /** CRC-32 of the stored index; version 2 only (0 in version 1). */
  indexCrc?: number;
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
  // Layers only (version 2):
  /** A whiteout: the entry below at this path is removed. Nothing else is set but `n`. */
  w?: 1;
  /** An opaque directory: replaces the directory below instead of merging with it. */
  q?: 1;
  /** A directory there for what is in it: the one below keeps its attributes. */
  k?: 1;
  /** Regular files: the contents are in `lower[b]`, at offset `o` of its content stream. */
  b?: number;
}

export interface ImageIndex {
  /** Content hash of the image (hex), used as its cache key. */
  id: string;
  chunkSize: number;
  /** Length of the content stream. */
  size: number;
  /** Per chunk: stored length and CRC-32 of the stored bytes. */
  chunks: [number, number][];
  root: ImageEntry;
  /** Layers: the ids of the images it goes over, the first one lowest. */
  lower?: string[];
  /**
   * Layers: directories kept in the box's memory under a mounted storage, by
   * their absolute path in the box. Each is a directory entry named "" with
   * plain entries in it (no whiteouts, no contents below).
   */
  local?: Record<string, ImageEntry>;
}

/** Persistent storage for parts of images: a Cache API cache. */
export type ImageCache = Pick<Cache, 'match' | 'put' | 'delete' | 'keys'>;

const corrupt = (detail: string): KError => new KError(E.INVAL, `not a valid h5img image: ${detail}`);

// --- header ----------------------------------------------------------------------

export function encodeHeader(h: ImageHeader, version = IMAGE_VERSION): Uint8Array {
  const bytes = new Uint8Array(HEADER_SIZE);
  const view = new DataView(bytes.buffer);
  bytes.set(IMAGE_MAGIC);
  view.setUint32(8, version, true);
  view.setUint32(12, h.indexCrc ?? 0, true);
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
  if (version !== IMAGE_VERSION && version !== LAYER_VERSION) throw corrupt(`unsupported version ${version}`);
  const u64 = (at: number): number => {
    const v = view.getBigUint64(at, true);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw corrupt('offset out of range');
    return Number(v);
  };
  const h = { version, indexCrc: view.getUint32(12, true), indexOffset: u64(16), indexLength: u64(24), dataOffset: u64(32), dataLength: u64(40) };
  if (h.indexOffset < HEADER_SIZE || h.indexLength === 0 || h.indexOffset + h.indexLength > h.dataOffset) {
    throw corrupt('bad index position');
  }
  return h;
}

// --- checksums and decompression ---------------------------------------------------

/** CRC-32 tables for slicing by 8: table k gives the CRC of a byte followed by k zero bytes. */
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

async function inflate(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// --- index -------------------------------------------------------------------------

const isUint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Checks everything mounting and reading rely on, so that a bad index fails before anything is touched. */
function checkIndex(raw: unknown, dataLength: number, version: number): ImageIndex {
  const index = raw as ImageIndex;
  if (!index || typeof index !== 'object') throw corrupt('index is not an object');
  const layer = version === LAYER_VERSION;
  if (layer !== (index.lower !== undefined)) throw corrupt(layer ? 'a layer without lower images' : 'lower images in a plain image');
  const lower = index.lower ?? [];
  if (!Array.isArray(lower) || lower.some((id) => typeof id !== 'string' || !/^[0-9a-f]{16,64}$/.test(id))) {
    throw corrupt('bad lower images');
  }
  if (typeof index.id !== 'string' || !/^[0-9a-f]{16,64}$/.test(index.id)) throw corrupt('bad id');
  const { chunkSize, size, chunks } = index;
  if (!isUint(chunkSize) || chunkSize === 0 || !isUint(size) || !Array.isArray(chunks)) throw corrupt('bad chunk table');
  if (chunks.length !== Math.ceil(size / chunkSize)) throw corrupt('chunk count does not match the content size');
  let stored = 0;
  chunks.forEach((c, i) => {
    const raw = Math.min(chunkSize, size - i * chunkSize);
    if (!Array.isArray(c) || !isUint(c[0]) || c[0] === 0 || c[0] > raw || !isUint(c[1])) throw corrupt(`bad chunk ${i}`);
    stored += c[0];
  });
  if (stored !== dataLength) throw corrupt('chunks do not fill the data region');

  const links = new Set<number>();
  /** `plain`: the layer-only kinds of entry are not allowed (`local` trees). */
  const check = (e: ImageEntry, depth: number, plain = !layer): void => {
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
      if (links.has(e.i)) return; // a further name for an inode seen before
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
          check(child, depth + 1, plain);
          if (names.has(child.n)) throw corrupt(`duplicate name ${child.n}`);
          names.add(child.n);
        }
        break;
      }
      case S_IFREG:
        if (e.b !== undefined) {
          // The extent is checked against the lower image when the layer is mounted.
          if (plain || !isUint(e.b) || e.b >= lower.length || !isUint(e.s) || !isUint(e.o)) throw corrupt(`bad extent of ${e.n}`);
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
  check(index.root, 0);
  if (index.local !== undefined) {
    const local = index.local;
    if (!layer || !local || typeof local !== 'object' || Array.isArray(local)) throw corrupt('bad local directories');
    for (const [path, e] of Object.entries(local)) {
      if (!/^(\/[^/\0]+)+$/.test(path) || path.split('/').some((n) => n === '.' || n === '..')) {
        throw corrupt(`bad local directory ${JSON.stringify(path)}`);
      }
      // Each tree has its own hard-link keys.
      links.clear();
      check(e, 0, true);
    }
  }
  return index;
}

// --- sources ------------------------------------------------------------------------

/** Where image bytes come from. */
export interface ImageSource {
  /** Bytes [offset, offset + length): fewer only at the end of the image. */
  read(offset: number, length: number): Promise<Uint8Array>;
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
 * An image on a web server, read with Range requests. A server that ignores
 * Range answers the first request with the whole image, which is then read
 * from memory. Every response must come from the same version of the file.
 */
export class HttpSource implements ImageSource {
  readonly url: string;
  size: number | null = null;
  /** Validator of the file, if the server sends one. */
  etag: string | null = null;
  requests = 0;
  bytes = 0;
  private whole: Uint8Array | null = null;

  constructor(url: string) {
    this.url = url;
  }

  read(offset: number, length: number): Promise<Uint8Array> {
    return this.fetchRange(offset, length, null) as Promise<Uint8Array>;
  }

  /** Like read(), but resolves null if the file still has the entity tag `etag` (HTTP 304). */
  readIfChanged(offset: number, length: number, etag: string): Promise<Uint8Array | null> {
    return this.fetchRange(offset, length, etag);
  }

  private async fetchRange(offset: number, length: number, ifNoneMatch: string | null): Promise<Uint8Array | null> {
    if (this.whole) return this.whole.subarray(offset, offset + length);
    const headers: Record<string, string> = { Range: `bytes=${offset}-${offset + length - 1}` };
    if (ifNoneMatch) headers['If-None-Match'] = ifNoneMatch;
    let res: Response;
    this.requests++;
    try {
      // The chunks have their own cache (the Cache API); the HTTP cache would only hold second copies.
      res = await fetch(this.url, { headers, cache: 'no-store' });
    } catch (err) {
      throw new KError(E.IO, `cannot fetch ${this.url}: ${(err as Error).message}`);
    }
    if (res.status === 304 && ifNoneMatch) {
      this.etag = ifNoneMatch;
      return null;
    }
    const etag = res.headers.get('ETag');
    if (this.etag && etag && etag !== this.etag) throw new KError(E.IO, `${this.url} changed on the server; reload`);
    this.etag ??= etag;
    if (res.status === 200) {
      const all = new Uint8Array(await res.arrayBuffer());
      this.bytes += all.length;
      if (this.size !== null && all.length !== this.size) throw new KError(E.IO, `${this.url} changed on the server; reload`);
      this.size = all.length;
      this.whole = all;
      return all.subarray(offset, offset + length);
    }
    if (res.status !== 206) throw new KError(E.IO, `cannot fetch ${this.url}: HTTP ${res.status}`);
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('Content-Range') ?? '');
    if (!range || Number(range[1]) !== offset) throw new KError(E.IO, `${this.url}: unexpected Content-Range`);
    const total = Number(range[3]);
    if (this.size !== null && total !== this.size) throw new KError(E.IO, `${this.url} changed on the server; reload`);
    this.size = total;
    const body = new Uint8Array(await res.arrayBuffer());
    this.bytes += body.length;
    if (body.length !== Number(range[2]) - offset + 1) throw new KError(E.IO, `${this.url}: short response`);
    return body;
  }
}

// --- reading ------------------------------------------------------------------------

/** Compressed chunks kept across page loads, under the image id. */
class ChunkCache {
  private readonly cache: ImageCache;
  private readonly prefix: string;

  constructor(cache: ImageCache, prefix: string) {
    this.cache = cache;
    this.prefix = prefix;
  }

  async get(chunk: number): Promise<Uint8Array | null> {
    try {
      const res = await this.cache.match(this.prefix + chunk);
      return res ? new Uint8Array(await res.arrayBuffer()) : null;
    } catch {
      return null;
    }
  }

  put(chunk: number, stored: Uint8Array): void {
    this.cache.put(this.prefix + chunk, new Response(stored.slice())).catch(() => {});
  }
}

export interface ReaderOptions {
  /** Keeps compressed chunks across page loads. */
  cache?: ImageCache | null;
  /** URL whose origin the cache keys are made under (the image's URL). */
  cacheBase?: string;
  /** Bytes of decompressed chunks kept in memory (LRU). Default 16 MiB. */
  memoryBudget?: number;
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
  /** Chunks fetched from the source, and found in the persistent cache. */
  readonly stats = { fetched: 0, cached: 0 };
  private readonly chunkSize: number;
  private readonly dataOffset: number;
  /** Chunk i is stored at data[starts[i], starts[i + 1]). */
  private readonly starts: number[];
  private readonly crcs: number[];
  private readonly persistent: ChunkCache | null;
  private readonly budget: number;
  /** Decompressed chunks, least recently used first. */
  private readonly memory = new Map<number, Uint8Array>();
  private memoryBytes = 0;
  private readonly pending = new Map<number, Promise<Uint8Array>>();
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
    this.crcs = [];
    for (const [len, crc] of index.chunks) {
      this.starts.push(this.starts[this.starts.length - 1] + len);
      this.crcs.push(crc);
    }
    this.budget = options.memoryBudget ?? DEFAULT_MEMORY_BUDGET;
    this.persistent =
      options.cache && options.cacheBase
        ? new ChunkCache(options.cache, new URL(`${CACHE_PATH}${this.id}/`, options.cacheBase).href)
        : null;
  }

  /** Bytes [offset, offset + length) of the content stream. */
  async read(offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    if (length === 0) return out;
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
    if (missing.size > 0) void this.load([...missing.keys()], missing);
    const chunks = await Promise.all(parts);
    chunks.forEach((chunk, k) => {
      const start = (first + k) * this.chunkSize;
      const from = Math.max(offset, start);
      const to = Math.min(offset + length, start + chunk.length);
      out.set(chunk.subarray(from - start, to - start), from - offset);
    });
    return out;
  }

  /** Loads chunks from the persistent cache or the source, settling one waiter per chunk. */
  private async load(chunks: number[], waiters: Map<number, PromiseWithResolvers<Uint8Array>>): Promise<void> {
    const settle = (i: number, data: Uint8Array): void => {
      this.remember(i, data);
      this.pending.delete(i);
      waiters.get(i)!.resolve(data);
      waiters.delete(i);
    };
    try {
      let remote = chunks;
      if (this.persistent) {
        const cache = this.persistent;
        const found = await Promise.all(chunks.map((i) => cache.get(i)));
        remote = [];
        await Promise.all(
          chunks.map(async (i, k) => {
            const stored = found[k];
            if (stored && crc32(stored) === this.crcs[i]) {
              settle(i, await this.decode(i, stored));
              this.stats.cached++;
            } else remote.push(i);
          }),
        );
        remote.sort((a, b) => a - b);
      }
      // Runs of adjacent chunks, one request each.
      const runs: number[][] = [];
      for (const i of remote) {
        const run = runs[runs.length - 1];
        if (run && run[run.length - 1] === i - 1) run.push(i);
        else runs.push([i]);
      }
      await Promise.all(runs.map((run) => this.fetchRun(run, settle)));
    } catch (err) {
      const error = err instanceof KError ? err : new KError(E.IO, String((err as Error)?.message ?? err));
      for (const [i, waiter] of waiters) {
        this.pending.delete(i);
        waiter.reject(error);
      }
    }
  }

  private async fetchRun(run: number[], settle: (i: number, data: Uint8Array) => void): Promise<void> {
    const start = this.starts[run[0]];
    const end = this.starts[run[run.length - 1] + 1];
    // What the first read of the image brought beyond the index is not asked for again.
    const have = Math.min(Math.max(this.prefix.length - start, 0), end - start);
    let bytes = this.prefix.subarray(start, start + have);
    if (have < end - start) {
      const rest = await this.source.read(this.dataOffset + start + have, end - start - have);
      if (rest.length !== end - start - have) throw new KError(E.IO, 'image is truncated');
      if (have === 0) bytes = rest;
      else {
        const joined = new Uint8Array(end - start);
        joined.set(bytes);
        joined.set(rest, have);
        bytes = joined;
      }
    }
    const decoded = await Promise.all(
      run.map((i) => {
        const stored = bytes.subarray(this.starts[i] - start, this.starts[i + 1] - start);
        if (crc32(stored) !== this.crcs[i]) throw new KError(E.IO, `image chunk ${i} is corrupt`);
        this.persistent?.put(i, stored);
        return this.decode(i, stored);
      }),
    );
    this.stats.fetched += run.length;
    run.forEach((i, k) => settle(i, decoded[k]));
  }

  private async decode(i: number, stored: Uint8Array): Promise<Uint8Array> {
    const raw = Math.min(this.chunkSize, this.size - i * this.chunkSize);
    // Stored as is; copied so that a chunk never pins the response it came in.
    if (stored.length === raw) return stored.slice();
    let data: Uint8Array;
    try {
      data = await inflate(stored);
    } catch {
      throw new KError(E.IO, `image chunk ${i} does not decompress`);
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
  /** A layer: the directories kept in memory under storages it saved (ImageIndex.local). */
  local: Record<string, ImageEntry> | null;
  reader: ImageReader;
}

/**
 * Header and index of an image (one read, two when the index is large), and
 * whatever the first read brought of the data region.
 */
async function readHead(source: ImageSource, probe?: Uint8Array): Promise<{ head: Uint8Array; prefix: Uint8Array }> {
  const first = probe ?? (await source.read(0, HEAD_PROBE));
  const header = decodeHeader(first);
  const end = header.indexOffset + header.indexLength;
  if (first.length >= end) return { head: first.subarray(0, end), prefix: first.subarray(header.dataOffset) };
  const rest = await source.read(first.length, end - first.length);
  if (rest.length !== end - first.length) throw corrupt('truncated index');
  const head = new Uint8Array(end);
  head.set(first);
  head.set(rest, first.length);
  return { head, prefix: new Uint8Array(0) };
}

async function decodeHead(
  source: ImageSource,
  head: Uint8Array,
  options: ReaderOptions,
  prefix?: Uint8Array,
): Promise<OpenedImage> {
  const header = decodeHeader(head);
  const end = header.dataOffset + header.dataLength;
  if (source.size !== null && source.size !== end) throw corrupt(`the file has ${source.size} bytes, its header says ${end}`);
  const indexEnd = header.indexOffset + header.indexLength;
  if (head.length < indexEnd) throw corrupt('truncated index');
  const stored = head.subarray(header.indexOffset, indexEnd);
  if (header.version === LAYER_VERSION && crc32(stored) !== header.indexCrc) throw corrupt('the index does not match its CRC');
  let json: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await inflate(stored));
    json = JSON.parse(text);
  } catch {
    throw corrupt('unreadable index');
  }
  const index = checkIndex(json, header.dataLength, header.version);
  const reader = new ImageReader(source, header, index, options, prefix);
  return { root: index.root, lower: index.lower ?? null, local: index.local ?? null, reader };
}

/** Opens an image: reads its header and index, and nothing else. */
export async function openImage(source: ImageSource, options: ReaderOptions = {}): Promise<OpenedImage> {
  const { head, prefix } = await readHead(source);
  return decodeHead(source, head, options, prefix);
}

/**
 * Opens an image on a web server. With a cache, its header and index are kept
 * there and revalidated with If-None-Match, so that opening the same image
 * again costs one empty response; the chunks read are kept there as well.
 */
export async function openImageUrl(url: string, cache: ImageCache | null, memoryBudget?: number): Promise<OpenedImage> {
  const source = new HttpSource(url);
  const options: ReaderOptions = { cache, cacheBase: url, memoryBudget };
  const headKey = new URL(`${CACHE_PATH}head?${encodeURIComponent(url)}`, url).href;
  const saved = cache ? await cache.match(headKey).catch(() => undefined) : undefined;
  const savedTag = saved?.headers.get('ETag');
  let probe: Uint8Array | null = null;
  if (saved && savedTag) {
    probe = await source.readIfChanged(0, HEAD_PROBE, savedTag);
    if (probe === null) {
      try {
        return await decodeHead(source, new Uint8Array(await saved.arrayBuffer()), options);
      } catch {
        // A damaged copy: read the image afresh.
      }
    }
  }
  const { head, prefix } = await readHead(source, probe ?? undefined);
  const image = await decodeHead(source, head, options, prefix);
  if (cache && source.etag) {
    const id = image.reader.id;
    const headers = { ETag: source.etag, 'X-Image-Id': id };
    cache.put(headKey, new Response(head.slice(), { headers })).catch(() => {});
    // The chunks of the version this one replaces are of no further use.
    const old = saved?.headers.get('X-Image-Id');
    if (old && old !== id) void dropChunks(cache, url, old);
  }
  return image;
}

async function dropChunks(cache: ImageCache, base: string, id: string): Promise<void> {
  const prefix = new URL(`${CACHE_PATH}${id}/`, base).href;
  try {
    for (const req of await cache.keys()) if (req.url.startsWith(prefix)) await cache.delete(req);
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
  /** Makes a layer over these images (LAYER_VERSION). */
  lower?: string[];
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
  const compress = options.compress ?? true;
  const pack = options.pack ?? packChunk;
  const table: [number, number][] = [];
  const parts: BlobPart[] = [];
  let folded: Uint8Array[] = [];
  let foldedBytes = 0;
  let inflight: Promise<void>[] = [];
  let size = 0;

  const store = (index: number, raw: Uint8Array): Promise<void> => {
    const done = (stored: Uint8Array): void => {
      table[index] = [stored.length, crc32(stored)];
      folded[index] = stored;
    };
    if (!compress) {
      done(raw);
      return Promise.resolve();
    }
    return pack(raw).then(done);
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
  if (options.lower) index.lower = options.lower;
  if (options.lower && options.local && Object.keys(options.local).length > 0) index.local = options.local;
  const packedIndex = await deflate(new TextEncoder().encode(JSON.stringify(index)));
  const data = new Blob(parts);
  const header = encodeHeader(
    {
      indexCrc: options.lower ? crc32(packedIndex) : 0,
      indexOffset: HEADER_SIZE,
      indexLength: packedIndex.length,
      dataOffset: HEADER_SIZE + packedIndex.length,
      dataLength: data.size,
    },
    options.lower ? LAYER_VERSION : IMAGE_VERSION,
  );
  const blob = new Blob([header as Uint8Array<ArrayBuffer>, packedIndex as Uint8Array<ArrayBuffer>, data]);
  return { blob, id, chunks: table.length, size };
}
