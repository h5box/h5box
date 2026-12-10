// Browser IndexedDB store for persisted AArch64 translation caches (bundled as arm64.cache.js, loaded on demand).
//
// Database `h5box-arm64-cache-v1` (version 1) in the kernel worker's origin (the page's or the frame's):
//   - `meta` (keyPath: 'key'): { key, coreSha256, featureFlags, bytes, recordCount, lastUsed }
//   - `data` (out-of-line key): ArrayBuffer (never Blob, avoiding WebKit private-mode failures)

import type { Arm64CacheOption, Arm64CacheStore, Platform } from '../kernel/platform.ts';
import { createArm64CacheManager } from './persist.ts';
import { DEFAULT_BROWSER_MAX_BYTES, isValidCacheKey } from './persist-format.ts';

const DB_NAME = 'h5box-arm64-cache-v1';
const META = 'meta';
const DATA = 'data';
const TOUCH_MS = 60_000;
const CLEANUP_MS = 2_000;

interface MetaRecord {
  key: string;
  coreSha256: string;
  featureFlags: number;
  bytes: number;
  recordCount: number;
  lastUsed: number;
}

function openTx(db: IDBDatabase, stores: string | string[], mode: IDBTransactionMode): IDBTransaction {
  if (mode === 'readwrite') {
    try {
      return db.transaction(stores, mode, { durability: 'relaxed' });
    } catch {
      // Fallback for engines without durability options.
    }
  }
  return db.transaction(stores, mode);
}

function txDone<T = void>(tx: IDBTransaction, req?: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    tx.oncomplete = () => resolve((req?.result) as T);
    tx.onabort = tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'));
  });
}

/** Opens the origin's IndexedDB AArch64 translation cache store (null if IndexedDB is absent). */
export function openStore(opts: Arm64CacheOption, log: Platform['log']): Arm64CacheStore | null {
  if (typeof indexedDB === 'undefined') return null;

  const requestedMax =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_BROWSER_MAX_BYTES;
  let maxBytes = requestedMax;
  let disabled = false;
  let closed = false;
  let dbP: Promise<IDBDatabase> | null = null;
  let liveDb: IDBDatabase | null = null;
  let cleanedCore: string | null = null;
  let cleanupTimer: ReturnType<typeof setTimeout> | null = null;
  const touched = new Map<string, number>();

  const estP = navigator?.storage
    ?.estimate?.()
    .then((e) => {
      if (typeof e.quota === 'number' && Number.isFinite(e.quota) && e.quota >= 0) {
        const usage = typeof e.usage === 'number' && Number.isFinite(e.usage) && e.usage > 0 ? e.usage : 0;
        maxBytes = Math.min(requestedMax, Math.floor(Math.max(0, e.quota - usage) * 0.1));
      }
    })
    .catch(() => {});

  const open = (): Promise<IDBDatabase | null> => {
    if (disabled || closed) return Promise.resolve(null);
    if (!dbP) {
      dbP = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: 'key' });
          if (!d.objectStoreNames.contains(DATA)) d.createObjectStore(DATA);
        };
        req.onsuccess = () => {
          const d = req.result;
          if (disabled || closed) {
            d.close();
            reject(new Error('IDB closed'));
            return;
          }
          liveDb = d;
          const reset = (): void => {
            if (liveDb === d) liveDb = null;
            dbP = null;
          };
          d.onversionchange = () => {
            d.close();
            reset();
          };
          d.onclose = reset;
          resolve(d);
        };
        req.onerror = req.onblocked = () => reject(req.error ?? new Error('IDB open failed'));
      }).catch((err) => {
        dbP = liveDb = null;
        if (!closed) {
          disabled = true;
          log('debug', `arm64 IDB unavailable: ${(err as Error)?.message ?? err}`);
        }
        throw err;
      });
    }
    return dbP.catch(() => null);
  };

  // Start opening immediately (overlaps with fetching arm64.core.wasm).
  void open();

  const touch = (key: string): void => {
    if (disabled || closed) return;
    const now = performance.now();
    if (now - (touched.get(key) ?? -TOUCH_MS) < TOUCH_MS) return;
    touched.set(key, now);
    void open().then((d) => {
      if (!d || closed) return;
      try {
        const tx = openTx(d, META, 'readwrite');
        void txDone(tx).catch(() => {});
        const s = tx.objectStore(META);
        const r = s.get(key);
        r.onsuccess = () => {
          const cur = r.result as MetaRecord | undefined;
          if (cur) s.put({ ...cur, lastUsed: Date.now() }); // wall clock: persist LRU timestamp across sessions
        };
      } catch {
        // Ignore touch errors.
      }
    });
  };

  return {
    async get(key): Promise<Uint8Array | null> {
      if (!isValidCacheKey(key)) return null;
      const d = await open();
      if (!d) return null;
      try {
        const tx = openTx(d, DATA, 'readonly');
        const val = await txDone<unknown>(tx, tx.objectStore(DATA).get(key));
        if (val instanceof ArrayBuffer) {
          touch(key);
          return new Uint8Array(val);
        }
        if (ArrayBuffer.isView(val)) {
          touch(key);
          return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
        }
      } catch (err) {
        log('debug', `arm64 IDB get: ${(err as Error)?.message ?? err}`);
      }
      return null;
    },

    async put(key, data, meta): Promise<boolean> {
      if (!isValidCacheKey(key)) return false;
      if (estP) await estP;
      if (data.byteLength > maxBytes) return false;
      const d = await open();
      if (!d) throw new Error('arm64 IDB unavailable');
      const buf: ArrayBuffer =
        data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
          ? data.buffer
          : data.slice().buffer;
      if (buf.byteLength > maxBytes) return false;
      const now = Date.now(); // wall clock: persist LRU timestamp across sessions
      const tx = openTx(d, [META, DATA], 'readwrite');
      const ms = tx.objectStore(META);
      const ds = tx.objectStore(DATA);
      const req = ms.getAll();
      req.onsuccess = () => {
        const all = (req.result as MetaRecord[] | undefined) ?? [];
        const prev = all.find((e) => e.key === key);
        const writeEntry = (): void => {
          const next: MetaRecord = { key, coreSha256: meta.coreSha256, featureFlags: meta.featureFlags >>> 0, bytes: buf.byteLength, recordCount: meta.recordCount, lastUsed: now };
          ds.put(buf, key);
          ms.put(next);
          const others = all.filter((e) => e.key !== key);
          let total = next.bytes + others.reduce((a, e) => a + e.bytes, 0);
          if (total > maxBytes) {
            const target = Math.floor(maxBytes * 0.8);
            others.sort((a, b) => a.lastUsed - b.lastUsed);
            for (const e of others) {
              if (total <= target) break;
              ms.delete(e.key);
              ds.delete(e.key);
              total -= e.bytes;
            }
          }
        };
        if (prev && prev.coreSha256 === meta.coreSha256 && prev.featureFlags === (meta.featureFlags >>> 0) && prev.recordCount >= meta.recordCount) {
          const check = ds.count(key);
          check.onsuccess = () => {
            if (check.result > 0) ms.put({ ...prev, lastUsed: now });
            else writeEntry();
          };
          return;
        }
        writeEntry();
      };
      await txDone(tx);
      touched.set(key, performance.now());
      return true;
    },

    async delete(key): Promise<void> {
      if (!isValidCacheKey(key)) return;
      const d = await open();
      if (!d) return;
      try {
        const tx = openTx(d, [META, DATA], 'readwrite');
        tx.objectStore(META).delete(key);
        tx.objectStore(DATA).delete(key);
        await txDone(tx);
      } catch {
        // Ignore delete errors.
      }
    },

    onCoreSeen(coreSha256): void {
      if (disabled || closed || cleanedCore === coreSha256) return;
      cleanedCore = coreSha256;
      if (cleanupTimer !== null) clearTimeout(cleanupTimer);
      cleanupTimer = setTimeout(() => {
        cleanupTimer = null;
        if (disabled || closed) return;
        void open().then((d) => {
          if (!d || closed) return;
          try {
            const tx = openTx(d, [META, DATA], 'readwrite');
            void txDone(tx).catch(() => {});
            const ms = tx.objectStore(META);
            const ds = tx.objectStore(DATA);
            const r = ms.getAll();
            r.onsuccess = () => {
              for (const rec of (r.result as MetaRecord[] | undefined) ?? []) {
                if (rec.coreSha256 !== coreSha256) {
                  ms.delete(rec.key);
                  ds.delete(rec.key);
                }
              }
            };
          } catch {
            // Ignore cleanup errors.
          }
        });
      }, CLEANUP_MS);
    },

    async close(): Promise<void> {
      closed = true;
      if (cleanupTimer !== null) {
        clearTimeout(cleanupTimer);
        cleanupTimer = null;
      }
      if (liveDb) {
        liveDb.close();
        liveDb = null;
      }
      dbP = null;
    },
  };
}

export const createManager = createArm64CacheManager;
