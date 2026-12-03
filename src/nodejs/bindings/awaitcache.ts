// Persistent cache of script rewrite edits (awaits.ts + esm.ts import()/eval),
// kept in the box's temporary directory by the script's text and rewrite mode:
// worker threads and subsequent processes (e.g. playwright-cli subcommands) skip
// loading acorn and re-parsing multi-megabyte bundles. The directory is scoped to
// the runtime build (its file's size and mtime), so a new runtime never reads an
// older one's edits. Files go through the kernel directly, not through lib/'s fs,
// which a program may have patched; writes use temp + rename for atomic visibility.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import type { KStat } from '../../shared/kcalls.ts';
import type { Edit } from '../edits.ts';
import type { Sys } from '../sys.ts';
import { utf8Decode, utf8Encode } from './buffer.ts';
import { readBytes } from './modules.ts';

/** Placeholder edit whose text is materialized as `${IMPORT_HOOK}(${where}, ` on load. */
export const DYNAMIC_IMPORT_HEAD = 1;
/** Placeholder edit whose text is materialized as `, ${where})` (or `, ${where}, 1)` in vm) on load. */
export const DYNAMIC_EVAL_TAIL = 2;

export interface CachedEdit extends Edit {
  /** When set, `text` depends on the caller's `(referrer, optionIndex)` and is filled on cache hit. */
  dynamic?: typeof DYNAMIC_IMPORT_HEAD | typeof DYNAMIC_EVAL_TAIL;
}

const MAGIC = 0x32453548; // 'H5E2'
const WRITE_CHUNK = 512 * 1024;
const mapGet = Function.prototype.call.bind(Map.prototype.get) as <K, V>(m: Map<K, V>, k: K) => V | undefined;
const mapSet = Function.prototype.call.bind(Map.prototype.set) as <K, V>(m: Map<K, V>, k: K, v: V) => Map<K, V>;

/** Single-pass packed 106-bit content hash of `s`, its length, and rewrite mode flags. */
export function hashSource(s: string, mode = 1): string {
  let h1 = 0xdeadbeef ^ 1;
  let h2 = 0x41c6ce57 ^ 1;
  let h3 = 0xdeadbeef ^ 2;
  let h4 = 0x41c6ce57 ^ 2;
  const n = s.length;
  let i = 0;
  for (; i + 1 < n; i += 2) {
    const w = s.charCodeAt(i) | (s.charCodeAt(i + 1) << 16);
    h1 = Math.imul(h1 ^ w, 2654435761);
    h2 = Math.imul(h2 ^ w, 1597334677);
    h3 = Math.imul(h3 ^ w, 2246822507);
    h4 = Math.imul(h4 ^ w, 3266489909);
  }
  if (i < n) {
    const w = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ w, 2654435761);
    h2 = Math.imul(h2 ^ w, 1597334677);
    h3 = Math.imul(h3 ^ w, 2246822507);
    h4 = Math.imul(h4 ^ w, 3266489909);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  h3 = Math.imul(h3 ^ (h3 >>> 16), 2246822507) ^ Math.imul(h4 ^ (h4 >>> 13), 3266489909);
  h4 = Math.imul(h4 ^ (h4 >>> 16), 2246822507) ^ Math.imul(h3 ^ (h3 >>> 13), 3266489909);
  const lo = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  const hi = 4294967296 * (2097151 & h4) + (h3 >>> 0);
  return `${lo.toString(36)}-${hi.toString(36)}-${n.toString(36)}-${mode}`;
}

/**
 * Encodes pre-sorted `edits` into compact binary form:
 *   header (12 B): [magic, numStrings, numEdits] (u32 LE)
 *   string table : numStrings × [byteLen: u32 LE, utf8 bytes], 4-byte padded
 *   records      : numEdits × [start: i32 LE, end: i32 LE, code: i32 LE]
 *                  code >= 0 indexes string table; -1 = DYNAMIC_IMPORT_HEAD; -2 = DYNAMIC_EVAL_TAIL.
 */
export function encodeCachedEdits(edits: CachedEdit[]): Uint8Array {
  const index = new Map<string, number>();
  const encodedStrings: Uint8Array[] = [];
  const codes = new Int32Array(edits.length);
  let strTableBytes = 0;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (e.dynamic) {
      codes[i] = -e.dynamic;
      continue;
    }
    let idx = mapGet(index, e.text);
    if (idx === undefined) {
      idx = encodedStrings.length;
      mapSet(index, e.text, idx);
      const b = utf8Encode(e.text);
      encodedStrings.push(b);
      strTableBytes += 4 + b.length;
    }
    codes[i] = idx;
  }
  const recordsOffset = (12 + strTableBytes + 3) & ~3;
  const out = new Uint8Array(recordsOffset + edits.length * 12);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, encodedStrings.length, true);
  view.setUint32(8, edits.length, true);
  let pos = 12;
  for (let i = 0; i < encodedStrings.length; i++) {
    const b = encodedStrings[i];
    view.setUint32(pos, b.length, true);
    pos += 4;
    out.set(b, pos);
    pos += b.length;
  }
  let rec = recordsOffset;
  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    view.setInt32(rec, e.start, true);
    view.setInt32(rec + 4, e.end, true);
    view.setInt32(rec + 8, codes[i], true);
    rec += 12;
  }
  return out;
}

/** Decodes binary cached edits, validating bounds against `srcLength`; returns null on any mismatch/corruption. */
export function decodeCachedEdits(bytes: Uint8Array, srcLength: number): CachedEdit[] | null {
  if (bytes.byteLength < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) return null;
  const numStrings = view.getUint32(4, true);
  const numEdits = view.getUint32(8, true);
  const payload = bytes.byteLength - 12;
  if (numStrings > (payload >>> 2) || numEdits > Math.floor(payload / 12)) return null;
  const strings = new Array<string>(numStrings);
  let pos = 12;
  for (let i = 0; i < numStrings; i++) {
    if (pos + 4 > bytes.byteLength) return null;
    const len = view.getUint32(pos, true);
    pos += 4;
    if (pos + len > bytes.byteLength) return null;
    strings[i] = utf8Decode(bytes.subarray(pos, pos + len));
    pos += len;
  }
  const recordsOffset = (pos + 3) & ~3;
  if (recordsOffset > bytes.byteLength || bytes.byteLength - recordsOffset !== numEdits * 12) return null;
  const edits = new Array<CachedEdit>(numEdits);
  let rec = recordsOffset;
  for (let i = 0; i < numEdits; i++) {
    const start = view.getInt32(rec, true);
    const end = view.getInt32(rec + 4, true);
    const code = view.getInt32(rec + 8, true);
    rec += 12;
    if (start < 0 || end < start || end > srcLength) return null;
    if (code >= 0) {
      if (code >= numStrings) return null;
      edits[i] = { start, end, text: strings[code] };
    } else if (code === -DYNAMIC_IMPORT_HEAD) {
      edits[i] = { start, end, text: '', dynamic: DYNAMIC_IMPORT_HEAD };
    } else if (code === -DYNAMIC_EVAL_TAIL) {
      edits[i] = { start, end, text: '', dynamic: DYNAMIC_EVAL_TAIL };
    } else {
      return null;
    }
  }
  return edits;
}

export interface AwaitCache {
  get(src: string, mode?: number): CachedEdit[] | null;
  set(src: string, edits: CachedEdit[], mode?: number): void;
}

export function createAwaitCache(sys: Sys, execPath: string, tmpdir: () => string): AwaitCache {
  let dir: string | null | undefined;
  let lastSrc = '';
  let lastMode = -1;
  let lastKey = '';
  const keyOf = (src: string, mode: number): string => {
    if (src === lastSrc && mode === lastMode) return lastKey;
    lastSrc = src;
    lastMode = mode;
    return (lastKey = hashSource(src, mode));
  };
  /** The build's directory, made on first use; null when there is none to be had. */
  const where = (): string | null => {
    if (dir !== undefined) return dir;
    try {
      const st = sys.call(K.fstatat, A.AT_FDCWD, execPath, 0) as KStat | number;
      if (typeof st === 'number') return (dir = null);
      const d = `${tmpdir()}/h5box-awaits-${st.size.toString(36)}-${Math.trunc(st.mtime).toString(36)}`;
      const r = sys.n(K.mkdirat, A.AT_FDCWD, d, 0o700);
      return (dir = r >= 0 || r === -17 /* EEXIST */ ? d : null);
    } catch {
      return (dir = null);
    }
  };
  return {
    get(src, mode = 1) {
      const d = where();
      const bytes = d ? readBytes(sys, `${d}/${keyOf(src, mode)}`) : -1;
      if (typeof bytes === 'number') return null;
      return decodeCachedEdits(bytes, src.length);
    },
    set(src, edits, mode = 1) {
      const d = where();
      if (!d) return;
      const name = `${d}/${keyOf(src, mode)}`;
      const tmp = `${name}.${Math.random().toString(36).slice(2)}`;
      const fd = sys.n(K.openat, A.AT_FDCWD, tmp, A.O_WRONLY | A.O_CREAT | A.O_EXCL | A.O_CLOEXEC, 0o600);
      if (fd < 0) return;
      const data = encodeCachedEdits(edits);
      let written = 0;
      while (written < data.length) {
        const chunk = data.subarray(written, written + WRITE_CHUNK);
        const r = sys.n(K.write, fd, chunk);
        if (r <= 0) break;
        written += r;
      }
      sys.call(K.close, fd);
      if (written !== data.length || sys.n(K.renameat, A.AT_FDCWD, tmp, A.AT_FDCWD, name, 0) < 0) sys.n(K.unlinkat, A.AT_FDCWD, tmp, 0);
    },
  };
}
