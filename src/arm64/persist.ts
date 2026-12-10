// Persistence orchestration for AArch64 translation caches: key derivation, restore + bounded startup-prefix
// parallel WebAssembly.compile(), background tail precompile, debounced save and shutdown/stop flushing.
// Loaded on demand only when `arm64.cache` is enabled, keeping kernel.worker.js free of persistence code on the
// default path. No Node or browser APIs here: storage is injected via Arm64CacheStore.

import type {
  Arm64CacheManager,
  Arm64CacheManagerOptions,
  Arm64CacheMeta,
  Arm64CacheOption,
  Arm64CacheStore,
  Platform,
} from '../kernel/platform.ts';
import { sha256Hex } from '../shared/sha256.ts';
import { arm64FeatureFlags } from './features.ts';
import {
  CACHE_HEADER_BYTES,
  PRECOMPILE_MAX_BYTES,
  PRECOMPILE_MAX_RECORDS,
  arm64CacheKey,
  clampMaxImageBytes,
  decodeHeader,
  packCache,
  restoreCache,
  restoreCacheInPlace,
  scanOwner0Stats,
  shouldPersist,
  type Owner0Stats,
  type RestoredCache,
  type RestoredRecord,
} from './persist-format.ts';

/** Debounce window before writing a dirty translation cache after an AArch64 process exits. */
const DEBOUNCE_MS = 1000;
/** Records compiled per background batch past the startup prefix budget. */
const TAIL_BATCH_SIZE = 16;
/** Caps on synchronous exit flushing (Node CLI kernel.stop()) so exit latency stays ~1–3 ms. */
const SYNC_FLUSH_MAX_IMAGES = 2;
const SYNC_FLUSH_MAX_BYTES = 8 << 20;

/** SHA-256 of each immutable ELF SharedArrayBuffer, computed at most once even across shared ld.so / memory reloads. */
const elfDigests = new WeakMap<SharedArrayBuffer, Promise<string>>();

function digestSab(sab: SharedArrayBuffer): Promise<string> {
  let p = elfDigests.get(sab);
  if (!p) {
    p = sha256Hex(new Uint8Array(sab));
    elfDigests.set(sab, p);
  }
  return p;
}

interface TrackedEntry {
  key: string;
  coreSha256: string;
  featureFlags: number;
  lastSaved: Owner0Stats | null;
  dirty: boolean;
  skippedOversized: boolean;
  chain: Promise<void>;
}

function compileRecord(
  cache: SharedArrayBuffer,
  modules: Map<number, WebAssembly.Module>,
  rec: RestoredRecord,
): Promise<void> {
  if (modules.has(rec.wordOffset)) return Promise.resolve();
  // Copy out of SharedArrayBuffer: Firefox 138+ and Safari reject SAB views in WebAssembly.compile().
  const slice = new Uint8Array(cache, rec.wasmByteOffset, rec.wasmBytes).slice();
  return WebAssembly.compile(slice).then(
    (mod) => {
      if (!modules.has(rec.wordOffset)) modules.set(rec.wordOffset, mod);
    },
    () => {
      // Ignore individual compile errors; the worker falls back safely on adopt.
    },
  );
}

/** Creates a persistence manager backed by `store`. */
export function createArm64CacheManager(store: Arm64CacheStore, opts: Arm64CacheManagerOptions): Arm64CacheManager {
  const hasMaxBytes = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0;
  const capByTotal = hasMaxBytes ? Math.floor(opts.maxBytes!) - CACHE_HEADER_BYTES : Infinity;
  const disabledByCap = capByTotal <= 0;
  const maxImageBytes = disabledByCap ? 0 : Math.min(clampMaxImageBytes(opts.maxImageBytes), capByTotal);
  const doPrecompile = opts.precompile !== false;
  const tracked = new Map<SharedArrayBuffer, TrackedEntry>();
  const inFlight = new Set<Promise<void>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const trackWork = (p: Promise<void>): void => {
    inFlight.add(p);
    void p.finally(() => inFlight.delete(p));
  };

  const saveEntry = (cache: SharedArrayBuffer, entry: TrackedEntry): void => {
    entry.dirty = false;
    if (entry.skippedOversized) return;
    const work = entry.chain.then(async () => {
      if (entry.skippedOversized) return;
      const stats = scanOwner0Stats(cache, maxImageBytes);
      if (!shouldPersist(stats, entry.lastSaved)) return;
      const packed = packCache(cache, { featureFlags: entry.featureFlags, maxImageBytes });
      if (!packed) return;
      const meta: Arm64CacheMeta = {
        coreSha256: entry.coreSha256,
        featureFlags: entry.featureFlags,
        bytes: packed.bytes.byteLength,
        recordCount: packed.recordCount,
      };
      try {
        const wrote = await store.put(entry.key, packed.bytes, meta);
        if (wrote === false) {
          entry.skippedOversized = true;
        } else if (!entry.lastSaved || packed.recordCount >= entry.lastSaved.records) {
          entry.lastSaved = { records: packed.recordCount, payloadBytes: packed.payloadBytes };
        }
      } catch (err) {
        opts.log('debug', `arm64 cache write skipped (${entry.key.slice(0, 12)}): ${(err as Error)?.message ?? err}`);
      }
    });
    entry.chain = work;
    trackWork(work);
  };

  const flushTracked = (all: boolean): void => {
    clearTimer();
    for (const [cache, entry] of tracked) {
      if (!entry.skippedOversized && (all || entry.dirty)) saveEntry(cache, entry);
    }
  };

  const scheduleSave = (): void => {
    if (stopped || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) flushTracked(false);
    }, DEBOUNCE_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  const precompileTail = async (
    cache: SharedArrayBuffer,
    modules: Map<number, WebAssembly.Module>,
    tail: RestoredRecord[],
  ): Promise<void> => {
    for (let i = 0; i < tail.length; i += TAIL_BATCH_SIZE) {
      await opts.yieldMacrotask();
      if (stopped || !tracked.has(cache)) return;
      const batch = tail.slice(i, i + TAIL_BATCH_SIZE);
      await Promise.all(batch.map((rec) => compileRecord(cache, modules, rec)));
    }
  };

  return {
    async restore(coreSha256, elf, interp, text, cache, modules): Promise<void> {
      if (stopped || disabledByCap) return;
      const featureFlags = arm64FeatureFlags();
      const [elfSha256, interpSha256] = await Promise.all([
        digestSab(elf),
        interp ? digestSab(interp) : Promise.resolve(''),
      ]);
      const key = await arm64CacheKey(coreSha256, featureFlags, elfSha256, interpSha256);
      if (stopped) return;
      const entry: TrackedEntry = {
        key,
        coreSha256,
        featureFlags,
        lastSaved: null,
        dirty: false,
        skippedOversized: false,
        chain: Promise.resolve(),
      };
      tracked.set(cache, entry);
      store.onCoreSeen?.(coreSha256);

      const expect = { featureFlags, textLo: text[0], textHi: text[1], maxImageBytes };
      let raw: Awaited<ReturnType<Arm64CacheStore['get']>>;
      try {
        raw = await store.get(key, cache, expect);
      } catch (err) {
        opts.log('warn', `arm64 cache read failed (${key.slice(0, 12)}): ${(err as Error)?.message ?? err}`);
        return;
      }
      if (!raw || stopped) return;

      let restored: RestoredCache | null = null;
      if (raw instanceof Uint8Array) {
        restored = restoreCache(cache, raw, expect);
      } else if (raw.inPlace) {
        const header = decodeHeader(raw.headerBytes);
        if (header && raw.totalBytes === CACHE_HEADER_BYTES + header.payloadBytes) {
          restored = restoreCacheInPlace(cache, header, expect);
        }
      }

      if (!restored) {
        opts.log('warn', `arm64 cache entry ${key.slice(0, 12)} is corrupt or mismatched; discarding`);
        trackWork(store.delete(key).catch(() => {}));
        return;
      }

      entry.lastSaved = { records: restored.recordCount, payloadBytes: restored.payloadBytes };

      if (!doPrecompile || restored.records.length === 0) return;
      const prefix: RestoredRecord[] = [];
      const tail: RestoredRecord[] = [];
      let prefixBytes = 0;
      for (const rec of restored.records) {
        if (prefix.length < PRECOMPILE_MAX_RECORDS && prefixBytes + rec.wasmBytes <= PRECOMPILE_MAX_BYTES) {
          prefix.push(rec);
          prefixBytes += rec.wasmBytes;
        } else {
          tail.push(rec);
        }
      }
      await Promise.all(prefix.map((rec) => compileRecord(cache, modules, rec)));
      if (tail.length > 0 && !stopped) void precompileTail(cache, modules, tail);
    },

    noteExit(cache): void {
      if (stopped) return;
      const entry = tracked.get(cache);
      if (!entry || entry.skippedOversized) return;
      if (shouldPersist(scanOwner0Stats(cache, maxImageBytes), entry.lastSaved)) {
        entry.dirty = true;
        scheduleSave();
      }
    },

    evict(cache): void {
      const entry = tracked.get(cache);
      if (!entry) return;
      tracked.delete(cache);
      if (!stopped && !entry.skippedOversized && (entry.dirty || shouldPersist(scanOwner0Stats(cache, maxImageBytes), entry.lastSaved))) {
        saveEntry(cache, entry);
      }
    },

    forget(cache): void {
      tracked.delete(cache);
    },

    async flush(): Promise<void> {
      stopped = true;
      flushTracked(true);
      while (inFlight.size > 0) await Promise.all([...inFlight]);
      tracked.clear();
      try {
        await store.close?.();
      } catch {
        // Ignore close errors on shutdown.
      }
    },

    flushSync(): void {
      stopped = true;
      clearTimer();
      if (store.putSync) {
        let images = 0;
        let bytes = 0;
        for (const [cache, entry] of tracked) {
          if (images >= SYNC_FLUSH_MAX_IMAGES || bytes >= SYNC_FLUSH_MAX_BYTES) break;
          entry.dirty = false;
          if (entry.skippedOversized) continue;
          const stats = scanOwner0Stats(cache, maxImageBytes);
          if (!shouldPersist(stats, entry.lastSaved)) continue;
          const packed = packCache(cache, { featureFlags: entry.featureFlags, maxImageBytes });
          if (!packed) continue;
          if (bytes > 0 && bytes + packed.bytes.byteLength > SYNC_FLUSH_MAX_BYTES) continue;
          try {
            const wrote = store.putSync(entry.key, packed.bytes, {
              coreSha256: entry.coreSha256,
              featureFlags: entry.featureFlags,
              bytes: packed.bytes.byteLength,
              recordCount: packed.recordCount,
            });
            if (wrote === false) {
              entry.skippedOversized = true;
            } else {
              entry.lastSaved = { records: packed.recordCount, payloadBytes: packed.payloadBytes };
              images++;
              bytes += packed.bytes.byteLength;
            }
          } catch (err) {
            opts.log('debug', `arm64 cache sync flush skipped (${entry.key.slice(0, 12)}): ${(err as Error)?.message ?? err}`);
          }
        }
      }
      tracked.clear();
      try {
        store.flushSync?.();
      } catch {
        // Ignore flush errors on stop.
      }
    },
  };
}

/** Fallback module shape when no platform storage backend is attached (custom stores still work via createManager). */
export function openStore(_opts: Arm64CacheOption, _log: Platform['log']): Arm64CacheStore | null {
  return null;
}

export const createManager = createArm64CacheManager;
