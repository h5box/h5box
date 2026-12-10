// Node.js host file store for persisted AArch64 translation caches (docs/arm64-jit.md).
//
// Each image cache is stored as `<dir>/<64-hex-key>.tcache` (mode 0o600 in a 0o700 directory):
//   - get() reads the payload directly into the target SharedArrayBuffer via fs.readSync (zero-copy)
//     while CACHE_TOP and CACHE_LOG remain empty until persist-format.ts validates CRC-32 and records;
//   - put() / putSync() write to a sibling `<key>.<pid>.<rand>.tmp` file and atomically rename over `.tcache`;
//   - LRU eviction by file mtime keeps total `.tcache` bytes <= maxBytes (default 128 MiB, trims to 80%)
//     and cleans stale `.tmp` (> 5 min) and aged `.tcache` (> 30 days) files.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CACHE_BYTES, CACHE_LOG, CACHE_TOP } from '../arm64/cache.ts';
import { createArm64CacheManager } from '../arm64/persist.ts';
import {
  CACHE_BASE_BYTES,
  CACHE_HEADER_BYTES,
  DEFAULT_NODE_MAX_BYTES,
  decodeHeader,
  growCacheFor,
  isValidCacheKey,
  validateHeaderMatch,
} from '../arm64/persist-format.ts';
import type { Arm64CacheGetResult, Arm64CacheOption, Arm64CacheStore, Platform } from '../kernel/platform.ts';

const TOUCH_INTERVAL_MS = 60_000;
const STALE_TMP_MS = 5 * 60_000;
const MAX_AGE_MS = 30 * 86_400_000;

/**
 * Resolves the host directory for persisted AArch64 caches, or null when explicitly disabled via H5BOX_CACHE_DIR=0|false|off|none.
 * Explicit `dir` takes precedence over H5BOX_CACHE_DIR, which takes precedence over OS cache conventions.
 */
export function resolveArm64CacheDir(dir?: string): string | null {
  if (dir !== undefined) {
    const trimmed = dir.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : null;
  }
  const env = process.env.H5BOX_CACHE_DIR;
  if (env !== undefined) {
    const trimmed = env.trim();
    if (/^(|0|false|off|none)$/i.test(trimmed)) return null;
    return path.join(path.resolve(trimmed), 'arm64');
  }
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'h5box', 'arm64');
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'h5box', 'arm64');
  }
  const xdg = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(xdg, 'h5box', 'arm64');
}

function ensureDirSync(dir: string): void {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existed && process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems that reject chmod.
    }
  }
}

function readExactSync(fd: number, dst: Uint8Array, fileOffset: number): number {
  let off = 0;
  while (off < dst.byteLength) {
    const n = fs.readSync(fd, dst, off, dst.byteLength - off, fileOffset + off);
    if (n <= 0) break;
    off += n;
  }
  return off;
}

function writeAllSync(fd: number, data: Uint8Array): void {
  let off = 0;
  while (off < data.byteLength) {
    const n = fs.writeSync(fd, data, off, data.byteLength - off);
    if (n <= 0) throw new Error('short write');
    off += n;
  }
}

function pruneDirSync(dir: string, maxBytes: number, keepName: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now(); // wall clock: compare host file mtimes for stale cleanup and LRU eviction
  const entries: { name: string; file: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith('.tcache') && !name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (name.endsWith('.tmp')) {
      if (now - st.mtimeMs > STALE_TMP_MS) {
        try {
          fs.unlinkSync(file);
        } catch {
          // Concurrent process already removed it.
        }
      }
      continue;
    }
    if (name !== keepName && now - st.mtimeMs > MAX_AGE_MS) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore concurrent unlink.
      }
      continue;
    }
    entries.push({ name, file, size: st.size, mtimeMs: st.mtimeMs });
    total += st.size;
  }
  if (total <= maxBytes) return;
  const target = Math.floor(maxBytes * 0.8);
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of entries) {
    if (total <= target) break;
    if (e.name === keepName) continue;
    try {
      fs.unlinkSync(e.file);
      total -= e.size;
    } catch {
      // Ignore concurrent unlink.
    }
  }
}

async function pruneDirAsync(dir: string, maxBytes: number, keepName: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return;
  }
  const now = Date.now(); // wall clock: compare host file mtimes for stale cleanup and LRU eviction
  const entries: { name: string; file: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const name of names) {
    if (!name.endsWith('.tcache') && !name.endsWith('.tmp')) continue;
    const file = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (name.endsWith('.tmp')) {
      if (now - st.mtimeMs > STALE_TMP_MS) await fs.promises.unlink(file).catch(() => {});
      continue;
    }
    if (name !== keepName && now - st.mtimeMs > MAX_AGE_MS) {
      await fs.promises.unlink(file).catch(() => {});
      continue;
    }
    entries.push({ name, file, size: st.size, mtimeMs: st.mtimeMs });
    total += st.size;
  }
  if (total <= maxBytes) return;
  const target = Math.floor(maxBytes * 0.8);
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of entries) {
    if (total <= target) break;
    if (e.name === keepName) continue;
    try {
      await fs.promises.unlink(e.file);
      total -= e.size;
    } catch {
      // Ignore concurrent unlink.
    }
  }
}

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

function hasRicherTarget(
  target: string,
  recordCount: number,
  featureFlags: number,
  incoming?: { textLo: number; textHi: number } | null,
): boolean {
  let fd = -1;
  try {
    fd = fs.openSync(target, OPEN_READ_FLAGS);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < CACHE_HEADER_BYTES) return false;
    const head = new Uint8Array(CACHE_HEADER_BYTES);
    if (readExactSync(fd, head, 0) !== CACHE_HEADER_BYTES) return false;
    const h = decodeHeader(head);
    return (
      h !== null &&
      st.size === CACHE_HEADER_BYTES + h.payloadBytes &&
      h.featureFlags === (featureFlags >>> 0) &&
      (!incoming || (h.textLo === incoming.textLo && h.textHi === incoming.textHi)) &&
      h.recordCount >= recordCount
    );
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

/** Creates a Node host directory Arm64CacheStore, or null if disabled. */
export function openStore(opts: Arm64CacheOption, _log: Platform['log']): Arm64CacheStore | null {
  const dir = resolveArm64CacheDir(opts.dir);
  if (!dir) return null;
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_NODE_MAX_BYTES;
  const fileOf = (key: string): string | null => (isValidCacheKey(key) ? path.join(dir, `${key}.tcache`) : null);
  const tmpOf = (key: string): string => path.join(dir, `${key}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);

  return {
    async get(key, targetSab, expect): Promise<Arm64CacheGetResult | null> {
      const file = fileOf(key);
      if (!file) return null;
      if (targetSab) {
        if (targetSab.byteLength < CACHE_BASE_BYTES) return null;
        const w = new Int32Array(targetSab);
        if (Atomics.load(w, CACHE_TOP) !== CACHE_BASE_BYTES || Atomics.load(w, CACHE_LOG) !== 0) return null;
      }
      let fd: number;
      try {
        fd = fs.openSync(file, OPEN_READ_FLAGS);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return null;
        throw err;
      }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size < CACHE_HEADER_BYTES || st.size > CACHE_BYTES) {
          return new Uint8Array(0);
        }
        if (targetSab) {
          const headerBytes = new Uint8Array(CACHE_HEADER_BYTES);
          if (readExactSync(fd, headerBytes, 0) !== CACHE_HEADER_BYTES) {
            return { inPlace: true, headerBytes: new Uint8Array(0), totalBytes: st.size };
          }
          const header = decodeHeader(headerBytes);
          if (!header || st.size !== CACHE_HEADER_BYTES + header.payloadBytes) {
            return { inPlace: true, headerBytes, totalBytes: st.size };
          }
          if (expect && !validateHeaderMatch(header, expect)) {
            return { inPlace: true, headerBytes, totalBytes: st.size };
          }
          const need = CACHE_BASE_BYTES + header.payloadBytes;
          if (!growCacheFor(targetSab, need)) return null;
          const payloadView = new Uint8Array(targetSab, CACHE_BASE_BYTES, header.payloadBytes);
          if (readExactSync(fd, payloadView, CACHE_HEADER_BYTES) !== header.payloadBytes) {
            payloadView.fill(0);
            return { inPlace: true, headerBytes: new Uint8Array(0), totalBytes: st.size };
          }
          const nowMs = Date.now(); // wall clock: throttle host mtime LRU touch on cache hit
          if (nowMs - st.mtimeMs > TOUCH_INTERVAL_MS) {
            const sec = nowMs / 1000;
            void fs.promises.utimes(file, sec, sec).catch(() => {});
          }
          return { inPlace: true, headerBytes, totalBytes: st.size };
        }
        const buf = new Uint8Array(st.size);
        if (readExactSync(fd, buf, 0) !== st.size) return new Uint8Array(0);
        return buf;
      } finally {
        fs.closeSync(fd);
      }
    },

    async put(key, data, meta): Promise<boolean> {
      const target = fileOf(key);
      if (!target || data.byteLength > maxBytes) return false;
      const inHdr = decodeHeader(data);
      if (hasRicherTarget(target, meta.recordCount, meta.featureFlags, inHdr)) return true;
      ensureDirSync(dir);
      const tmp = tmpOf(key);
      let fh: fs.promises.FileHandle | null = null;
      try {
        fh = await fs.promises.open(tmp, 'wx', 0o600);
        await fh.writeFile(data);
        await fh.close();
        fh = null;
        if (hasRicherTarget(target, meta.recordCount, meta.featureFlags, inHdr)) {
          await fs.promises.unlink(tmp).catch(() => {});
          return true;
        }
        await fs.promises.rename(tmp, target);
      } catch (err) {
        if (fh) await fh.close().catch(() => {});
        await fs.promises.unlink(tmp).catch(() => {});
        throw err;
      }
      await pruneDirAsync(dir, maxBytes, `${key}.tcache`);
      return true;
    },

    putSync(key, data, meta): boolean {
      const target = fileOf(key);
      if (!target || data.byteLength > maxBytes) return false;
      const inHdr = decodeHeader(data);
      if (hasRicherTarget(target, meta.recordCount, meta.featureFlags, inHdr)) return true;
      ensureDirSync(dir);
      const tmp = tmpOf(key);
      let fd = -1;
      try {
        fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        writeAllSync(fd, data);
        fs.closeSync(fd);
        fd = -1;
        if (hasRicherTarget(target, meta.recordCount, meta.featureFlags, inHdr)) {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // Ignore cleanup failure.
          }
          return true;
        }
        fs.renameSync(tmp, target);
      } catch (err) {
        if (fd >= 0) {
          try {
            fs.closeSync(fd);
          } catch {
            // Ignore close failure.
          }
        }
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Ignore cleanup failure.
        }
        throw err;
      }
      pruneDirSync(dir, maxBytes, `${key}.tcache`);
      return true;
    },

    async delete(key): Promise<void> {
      const file = fileOf(key);
      if (!file) return;
      await fs.promises.unlink(file).catch(() => {});
    },
  };
}

export const createManager = createArm64CacheManager;
