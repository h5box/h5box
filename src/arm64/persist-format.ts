// Pure binary format, validation, key derivation and packing for persisted AArch64 translation caches (H5A64TC v1).
// No host I/O here: shared by Node file storage, browser IndexedDB storage and unit tests.
//
// Format (little-endian):
//   Offset  Size   Field
//   0       8 B    magic = "H5A64TC\0"
//   8       4 B    version = 1 (u32)
//   12      4 B    featureFlags (u32)
//   16      4 B    textLo (u32)
//   20      4 B    textHi (u32)
//   24      4 B    recordCount (u32, 1..CACHE_RECORDS)
//   28      4 B    payloadBytes (u32, multiple of 4)
//   32      4 B    payloadCrc32 (u32, IEEE 802.3 CRC-32 over 48..end)
//   36      12 B   reserved (zero)
//   48      N B    payload: contiguous owner === 0 records from cache.ts in CACHE_LOG order

import { sha256Hex } from '../shared/sha256.ts';
import {
  CACHE_BYTES,
  CACHE_GROW_BYTES,
  CACHE_LOG,
  CACHE_RECORDS,
  CACHE_TEXT,
  CACHE_TOP,
  RECORD_HEAD,
  RECORD_OWNER,
  RECORD_REGION,
} from './cache.ts';

export const CACHE_FORMAT_MAGIC = Uint8Array.of(0x48, 0x35, 0x41, 0x36, 0x34, 0x54, 0x43, 0x00); // "H5A64TC\0"
export const CACHE_FORMAT_VERSION = 1;
export const CACHE_HEADER_BYTES = 48;
/** Byte offset in the image cache SharedArrayBuffer where records begin (32 KiB header). */
export const CACHE_BASE_BYTES = 4 * (CACHE_LOG + CACHE_RECORDS);

/** Minimum records or packed bytes before a cache is written for the first time (skips short commands). */
export const MIN_PERSIST_RECORDS = 32;
export const MIN_PERSIST_BYTES = 256 << 10;
/** Minimum newly added records or bytes before rewriting an already persisted cache. */
export const DELTA_PERSIST_RECORDS = 16;
export const DELTA_PERSIST_BYTES = 128 << 10;

/** Persistence and memory caps (bytes). */
export const DEFAULT_MAX_IMAGE_BYTES = 16 << 20;
export const DEFAULT_BROWSER_MAX_BYTES = 64 << 20;
export const DEFAULT_NODE_MAX_BYTES = 128 << 20;
export const DEFAULT_MEMORY_MAX_BYTES = 128 << 20;

/** Startup prefix budget for parallel WebAssembly.compile() inside load(). */
export const PRECOMPILE_MAX_RECORDS = 256;
export const PRECOMPILE_MAX_BYTES = 2 << 20;

const MIN_CODE_ADDR = 0x10000;
const MAX_CODE_ADDR = 0x80000000;
const MAX_REGIONS_PER_RECORD = 16;
const MAX_PAYLOAD_BYTES = CACHE_BYTES - CACHE_BASE_BYTES;

const textEncoder = new TextEncoder();

let crcTables: Int32Array | null = null;
function getCrcTables(): Int32Array {
  if (crcTables) return crcTables;
  const t = new Int32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let n = 0; n < 256; n++) {
    for (let k = 1; k < 8; k++) t[k * 256 + n] = t[t[(k - 1) * 256 + n] & 0xff] ^ (t[(k - 1) * 256 + n] >>> 8);
  }
  return (crcTables = t);
}

/** Unsigned IEEE 802.3 / zlib CRC-32 (sliced by 8); works on both ArrayBuffer and SharedArrayBuffer views. */
export function crc32(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): number {
  const t = getCrcTables();
  let c = -1;
  let i = offset;
  const end = offset + length;
  const end8 = offset + (length & ~7);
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
  for (; i < end; i++) c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** Fixed 64-char lowercase hex cache key binding format version, core.wasm digest, host features and ELF/ld.so digests. */
export function arm64CacheKey(coreSha256: string, featureFlags: number, elfSha256: string, interpSha256 = ''): Promise<string> {
  return sha256Hex(
    textEncoder.encode(`h5box-arm64-tc:v${CACHE_FORMAT_VERSION}:${coreSha256}:${featureFlags >>> 0}:${elfSha256}:${interpSha256}`),
  );
}

/** Whether `key` is a valid 64-character lowercase hex digest (safe as a host filename stem). */
export function isValidCacheKey(key: string): boolean {
  return /^[0-9a-f]{64}$/.test(key);
}

export interface CacheHeader {
  version: number;
  featureFlags: number;
  textLo: number;
  textHi: number;
  recordCount: number;
  payloadBytes: number;
  payloadCrc32: number;
}

export interface Owner0Stats {
  records: number;
  payloadBytes: number;
}

export interface PackedCache {
  bytes: Uint8Array;
  recordCount: number;
  payloadBytes: number;
  textLo: number;
  textHi: number;
}

export interface RestoredRecord {
  /** Word offset of the record in the target SharedArrayBuffer (key of `modules`). */
  wordOffset: number;
  /** Byte offset of the record in the target SharedArrayBuffer (stored in CACHE_LOG). */
  byteOffset: number;
  /** Byte offset of the record's Wasm bytes in the target SharedArrayBuffer. */
  wasmByteOffset: number;
  /** Byte length of the record's Wasm module. */
  wasmBytes: number;
}

export interface RestoredCache {
  recordCount: number;
  payloadBytes: number;
  records: RestoredRecord[];
}

export interface RestoreExpect {
  featureFlags: number;
  textLo: number;
  textHi: number;
  maxImageBytes?: number;
}

/** Counts owner === 0 records and their packed payload bytes in `cache` without copying. */
export function scanOwner0Stats(cache: SharedArrayBuffer): Owner0Stats {
  const w = new Int32Array(cache);
  const limit = cache.byteLength;
  let records = 0;
  let payloadBytes = 0;
  for (let i = 0; i < CACHE_RECORDS; i++) {
    const at = Atomics.load(w, CACHE_LOG + i);
    if (at === 0) break;
    if (at < CACHE_BASE_BYTES || (at & 3) !== 0 || at + 4 * RECORD_HEAD > limit) break;
    const r = at >>> 2;
    if (w[r + RECORD_OWNER] !== 0) continue;
    const count = w[r];
    const srcWords = w[r + 1];
    const wasmBytes = w[r + 2];
    if (count < 1 || count > MAX_REGIONS_PER_RECORD || srcWords < 0 || wasmBytes <= 0) continue;
    const recBytes = 4 * (RECORD_HEAD + RECORD_REGION * count + srcWords + ((wasmBytes + 3) >>> 2));
    if (at + recBytes > limit) continue;
    records++;
    payloadBytes += recBytes;
  }
  return { records, payloadBytes };
}

/** Whether `stats` crosses the initial or incremental threshold relative to `lastSaved` (null if never saved/restored). */
export function shouldPersist(stats: Owner0Stats, lastSaved: Owner0Stats | null): boolean {
  if (stats.records <= 0 || stats.payloadBytes <= 0) return false;
  if (!lastSaved) return stats.records >= MIN_PERSIST_RECORDS || stats.payloadBytes >= MIN_PERSIST_BYTES;
  const dRec = stats.records - lastSaved.records;
  const dBytes = stats.payloadBytes - lastSaved.payloadBytes;
  return (dRec > 0 || dBytes > 0) && (dRec >= DELTA_PERSIST_RECORDS || dBytes >= DELTA_PERSIST_BYTES);
}

/** Packs `owner === 0` records from `cache` into a self-contained H5A64TC v1 buffer (null if none fit). */
export function packCache(
  cache: SharedArrayBuffer,
  opts: { featureFlags: number; maxImageBytes?: number },
): PackedCache | null {
  const w = new Int32Array(cache);
  const limit = cache.byteLength;
  const maxPayload = Math.min(opts.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES, MAX_PAYLOAD_BYTES);
  const chosen: { at: number; bytes: number }[] = [];
  let payloadBytes = 0;
  for (let i = 0; i < CACHE_RECORDS; i++) {
    const at = Atomics.load(w, CACHE_LOG + i);
    if (at === 0) break;
    if (at < CACHE_BASE_BYTES || (at & 3) !== 0 || at + 4 * RECORD_HEAD > limit) break;
    const r = at >>> 2;
    if (w[r + RECORD_OWNER] !== 0) continue;
    const count = w[r];
    const srcWords = w[r + 1];
    const wasmBytes = w[r + 2];
    if (count < 1 || count > MAX_REGIONS_PER_RECORD || srcWords < 0 || wasmBytes <= 0) continue;
    const recBytes = 4 * (RECORD_HEAD + RECORD_REGION * count + srcWords + ((wasmBytes + 3) >>> 2));
    if (at + recBytes > limit) continue;
    if (payloadBytes + recBytes > maxPayload) break;
    chosen.push({ at, bytes: recBytes });
    payloadBytes += recBytes;
  }
  if (chosen.length === 0) return null;

  const textLo = w[CACHE_TEXT] >>> 0;
  const textHi = w[CACHE_TEXT + 1] >>> 0;
  const out = new Uint8Array(CACHE_HEADER_BYTES + payloadBytes);
  const srcBytes = new Uint8Array(cache);
  let dst = CACHE_HEADER_BYTES;
  for (const item of chosen) {
    out.set(srcBytes.subarray(item.at, item.at + item.bytes), dst);
    dst += item.bytes;
  }

  const checksum = crc32(out, CACHE_HEADER_BYTES, payloadBytes);
  out.set(CACHE_FORMAT_MAGIC, 0);
  const dv = new DataView(out.buffer, out.byteOffset, CACHE_HEADER_BYTES);
  dv.setUint32(8, CACHE_FORMAT_VERSION, true);
  dv.setUint32(12, opts.featureFlags >>> 0, true);
  dv.setUint32(16, textLo, true);
  dv.setUint32(20, textHi, true);
  dv.setUint32(24, chosen.length, true);
  dv.setUint32(28, payloadBytes, true);
  dv.setUint32(32, checksum, true);
  // Bytes 36..47 stay zero (reserved).
  return { bytes: out, recordCount: chosen.length, payloadBytes, textLo, textHi };
}

/** Decodes and structurally validates the 48-byte H5A64TC header (null if malformed). */
export function decodeHeader(bytes: Uint8Array): CacheHeader | null {
  if (bytes.byteLength < CACHE_HEADER_BYTES) return null;
  for (let i = 0; i < CACHE_FORMAT_MAGIC.length; i++) {
    if (bytes[i] !== CACHE_FORMAT_MAGIC[i]) return null;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, CACHE_HEADER_BYTES);
  const version = dv.getUint32(8, true);
  if (version !== CACHE_FORMAT_VERSION) return null;
  for (let i = 36; i < CACHE_HEADER_BYTES; i++) {
    if (bytes[i] !== 0) return null;
  }
  const featureFlags = dv.getUint32(12, true);
  const textLo = dv.getUint32(16, true);
  const textHi = dv.getUint32(20, true);
  const recordCount = dv.getUint32(24, true);
  const payloadBytes = dv.getUint32(28, true);
  const payloadCrc32 = dv.getUint32(32, true);
  if (recordCount < 1 || recordCount > CACHE_RECORDS) return null;
  if (payloadBytes === 0 || (payloadBytes & 3) !== 0 || payloadBytes > MAX_PAYLOAD_BYTES) return null;
  return { version, featureFlags, textLo, textHi, recordCount, payloadBytes, payloadCrc32 };
}

/** Checks that a decoded header matches the expected host features, image text bounds and size cap. */
export function validateHeaderMatch(header: CacheHeader, expected: RestoreExpect): boolean {
  const maxPayload = Math.min(expected.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES, MAX_PAYLOAD_BYTES);
  return (
    header.featureFlags === (expected.featureFlags >>> 0) &&
    header.textLo === (expected.textLo >>> 0) &&
    header.textHi === (expected.textHi >>> 0) &&
    header.payloadBytes <= maxPayload
  );
}

/**
 * Strictly walks every record in `words[startWord .. startWord + payloadBytes / 4)` and returns record offsets
 * shifted by `targetBaseWord - startWord` (so callers can validate in an unshared buffer before writing to SAB).
 */
export function validatePayloadWords(
  words: Int32Array,
  startWord: number,
  payloadBytes: number,
  expectedRecordCount: number,
  targetBaseWord = startWord,
): RestoredRecord[] | null {
  if ((payloadBytes & 3) !== 0 || payloadBytes <= 0) return null;
  const payloadWords = payloadBytes >>> 2;
  const endWord = startWord + payloadWords;
  if (startWord < 0 || endWord > words.length) return null;

  const shift = targetBaseWord - startWord;
  const records: RestoredRecord[] = [];
  let pos = startWord;
  while (pos < endWord && records.length < expectedRecordCount) {
    if (pos + RECORD_HEAD > endWord) return null;
    const count = words[pos];
    const srcWords = words[pos + 1];
    const wasmBytes = words[pos + 2];
    const owner = words[pos + 3];
    if (count < 1 || count > MAX_REGIONS_PER_RECORD) return null;
    if (owner !== 0) return null;
    const regionStart = pos + RECORD_HEAD;
    const srcStart = regionStart + RECORD_REGION * count;
    if (srcStart > endWord) return null;
    if (srcWords < 0 || srcWords > endWord - srcStart) return null;
    const wasmStart = srcStart + srcWords;
    const maxWasmWords = endWord - wasmStart;
    if (wasmBytes <= 0 || ((wasmBytes + 3) >>> 2) > maxWasmWords) return null;
    const wasmWords = (wasmBytes + 3) >>> 2;
    const nextPos = wasmStart + wasmWords;

    for (let i = 0, e = regionStart; i < count; i++, e += RECORD_REGION) {
      const entryPc = words[e] >>> 0;
      const lo = words[e + 1] >>> 0;
      const hi = words[e + 2] >>> 0;
      if (lo === 0 && hi === 0) {
        if (entryPc >= MAX_CODE_ADDR) return null;
      } else {
        if (lo < MIN_CODE_ADDR || hi < lo || hi > MAX_CODE_ADDR) return null;
        if (entryPc < MIN_CODE_ADDR || entryPc >= MAX_CODE_ADDR || (entryPc & 3) !== 0) return null;
      }
    }

    for (let s = srcStart; s < wasmStart; ) {
      if (s + 2 > wasmStart) return null;
      const addr = words[s] >>> 0;
      const n = words[s + 1];
      if ((addr & 3) !== 0 || n < 0 || n > wasmStart - (s + 2)) return null;
      s += 2 + n;
    }

    const targetWord = pos + shift;
    records.push({
      wordOffset: targetWord,
      byteOffset: targetWord * 4,
      wasmByteOffset: (wasmStart + shift) * 4,
      wasmBytes,
    });
    pos = nextPos;
  }

  if (pos !== endWord || records.length !== expectedRecordCount) return null;
  return records;
}

/** Ensures `cache` has at least `need` bytes, growing in CACHE_GROW_BYTES steps when growable; false if it cannot fit. */
export function growCacheFor(cache: SharedArrayBuffer, need: number): boolean {
  if (need <= cache.byteLength) return true;
  if (!cache.growable || need > cache.maxByteLength) return false;
  try {
    cache.grow(Math.min(cache.maxByteLength, Math.ceil(need / CACHE_GROW_BYTES) * CACHE_GROW_BYTES));
  } catch {
    return false;
  }
  return need <= cache.byteLength;
}

function publishRestored(cache: SharedArrayBuffer, payloadBytes: number, records: RestoredRecord[]): void {
  const w = new Int32Array(cache);
  for (let i = 0; i < records.length; i++) Atomics.store(w, CACHE_LOG + i, records[i].byteOffset);
  Atomics.store(w, CACHE_TOP, CACHE_BASE_BYTES + payloadBytes);
}

/**
 * Validates `data` end-to-end (header, match, CRC-32, every record) and populates an empty `cache` SAB.
 * On any error `cache` is left completely untouched and null is returned.
 */
export function restoreCache(cache: SharedArrayBuffer, data: Uint8Array, expected: RestoreExpect): RestoredCache | null {
  const header = decodeHeader(data);
  if (!header) return null;
  if (data.byteLength !== CACHE_HEADER_BYTES + header.payloadBytes) return null;
  if (!validateHeaderMatch(header, expected)) return null;
  if (crc32(data, CACHE_HEADER_BYTES, header.payloadBytes) !== header.payloadCrc32) return null;

  const need = CACHE_BASE_BYTES + header.payloadBytes;
  if (need > cache.maxByteLength || (!cache.growable && need > cache.byteLength)) return null;

  const w = new Int32Array(cache);
  if (Atomics.load(w, CACHE_TOP) !== CACHE_BASE_BYTES || Atomics.load(w, CACHE_LOG) !== 0) return null;

  const payload = data.subarray(CACHE_HEADER_BYTES);
  let payloadWords: Int32Array;
  if ((payload.byteOffset & 3) === 0) {
    payloadWords = new Int32Array(payload.buffer, payload.byteOffset, header.payloadBytes >>> 2);
  } else {
    const aligned = new Uint8Array(header.payloadBytes);
    aligned.set(payload);
    payloadWords = new Int32Array(aligned.buffer);
  }

  const records = validatePayloadWords(payloadWords, 0, header.payloadBytes, header.recordCount, CACHE_BASE_BYTES >>> 2);
  if (!records) return null;

  if (!growCacheFor(cache, need)) return null;
  new Uint8Array(cache, CACHE_BASE_BYTES, header.payloadBytes).set(payload);
  publishRestored(cache, header.payloadBytes, records);
  return { recordCount: header.recordCount, payloadBytes: header.payloadBytes, records };
}

/**
 * Validates a payload that a zero-copy reader (Node `fs.readSync`) already placed into `cache` at CACHE_BASE_BYTES
 * while CACHE_TOP is still CACHE_BASE_BYTES and CACHE_LOG is zero. Publishes on success; zeroes the written payload
 * and returns null on any failure.
 */
export function restoreCacheInPlace(
  cache: SharedArrayBuffer,
  header: CacheHeader,
  expected: RestoreExpect,
): RestoredCache | null {
  const need = CACHE_BASE_BYTES + header.payloadBytes;
  const zeroOut = (): null => {
    if (need <= cache.byteLength) new Uint8Array(cache, CACHE_BASE_BYTES, header.payloadBytes).fill(0);
    return null;
  };
  if (!validateHeaderMatch(header, expected) || need > cache.byteLength) return zeroOut();
  const w = new Int32Array(cache);
  if (Atomics.load(w, CACHE_TOP) !== CACHE_BASE_BYTES || Atomics.load(w, CACHE_LOG) !== 0) return null;
  const payloadView = new Uint8Array(cache, CACHE_BASE_BYTES, header.payloadBytes);
  if (crc32(payloadView) !== header.payloadCrc32) return zeroOut();
  const records = validatePayloadWords(w, CACHE_BASE_BYTES >>> 2, header.payloadBytes, header.recordCount);
  if (!records) return zeroOut();
  publishRestored(cache, header.payloadBytes, records);
  return { recordCount: header.recordCount, payloadBytes: header.payloadBytes, records };
}
