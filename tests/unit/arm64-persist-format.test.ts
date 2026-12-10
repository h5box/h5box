// Unit tests for AArch64 translation cache feature probing, H5A64TC v1 serialization/validation
// (src/arm64/features.ts, persist-format.ts) and SLOT_PENDING > 2048 fallback (src/arm64/engine.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  CACHE_LOG,
  CACHE_TEXT,
  CACHE_TOP,
  RECORD_HEAD,
  RECORD_OWNER,
  RECORD_REGION,
  cacheRecords,
  createCache,
} from '../../src/arm64/cache.ts';
import { SLOT_PENDING, TRANSLATE_FMA, TRANSLATE_TAIL_CALLS, instantiateCore } from '../../src/arm64/core.ts';
import { Cpu, EXIT_BUDGET, EXIT_SVC } from '../../src/arm64/cpu.ts';
import { createEngine, type Engine } from '../../src/arm64/engine.ts';
import { FEATURE_FMA, FEATURE_TAIL_CALLS, arm64FeatureFlags, hasFusedMadd, hasTailCalls } from '../../src/arm64/features.ts';
import {
  CACHE_BASE_BYTES,
  CACHE_FORMAT_VERSION,
  CACHE_HEADER_BYTES,
  DEFAULT_MAX_IMAGE_BYTES,
  DELTA_PERSIST_BYTES,
  DELTA_PERSIST_RECORDS,
  MIN_PERSIST_BYTES,
  MIN_PERSIST_RECORDS,
  arm64CacheKey,
  clampMaxImageBytes,
  crc32,
  decodeHeader,
  growCacheFor,
  isValidCacheKey,
  packCache,
  restoreCache,
  restoreCacheInPlace,
  scanOwner0Stats,
  shouldPersist,
} from '../../src/arm64/persist-format.ts';
import { openStore as openBrowserStore } from '../../src/arm64/cache-store.web.ts';
import { boot, digest, interpreter } from './arm64-machine.ts';

const CORE = new WebAssembly.Module(readFileSync(new URL('../../src/arm64/core.wasm', import.meta.url)));

const toExit = (engine: Engine): number => {
  let why = EXIT_BUDGET;
  while (why === EXIT_BUDGET) why = engine.run(1 << 20);
  return why;
};

/** Recomputes header CRC-32 after mutating payload bytes in a serialized H5A64TC buffer. */
function fixCrc(buf: Uint8Array): Uint8Array {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const payloadBytes = dv.getUint32(28, true);
  dv.setUint32(32, crc32(buf, CACHE_HEADER_BYTES, payloadBytes), true);
  return buf;
}

/** Asserts that an empty cache SAB was not mutated (CACHE_TOP, CACHE_LOG and payload stay zero). */
function assertCacheUntouched(cache: SharedArrayBuffer, textLo: number, textHi: number): void {
  const w = new Int32Array(cache);
  assert.equal(w[CACHE_TEXT] >>> 0, textLo >>> 0);
  assert.equal(w[CACHE_TEXT + 1] >>> 0, textHi >>> 0);
  assert.equal(Atomics.load(w, CACHE_TOP), CACHE_BASE_BYTES);
  assert.equal(Atomics.load(w, CACHE_LOG), 0);
  const tail = new Uint8Array(cache, CACHE_BASE_BYTES, Math.min(4096, cache.byteLength - CACHE_BASE_BYTES));
  assert.ok(tail.every((b) => b === 0), 'payload area stayed zero');
}

describe('arm64 features & cache key', () => {
  it('feature bit positions match core translator flags and probing is stable', () => {
    assert.equal(FEATURE_TAIL_CALLS, TRANSLATE_TAIL_CALLS);
    assert.equal(FEATURE_FMA, TRANSLATE_FMA);
    const flags = arm64FeatureFlags();
    assert.equal(flags, (hasTailCalls() ? FEATURE_TAIL_CALLS : 0) | (hasFusedMadd() ? FEATURE_FMA : 0));
    assert.equal(arm64FeatureFlags(), flags);
  });

  it('crc32 matches standard IEEE 802.3 check value on both ArrayBuffer and SharedArrayBuffer', () => {
    const data = new TextEncoder().encode('123456789');
    assert.equal(crc32(data), 0xcbf43926);
    const sab = new SharedArrayBuffer(32);
    const view = new Uint8Array(sab, 7, data.byteLength);
    view.set(data);
    assert.equal(crc32(view), 0xcbf43926);
    assert.equal(crc32(new Uint8Array(sab), 7, data.byteLength), 0xcbf43926);
  });

  it('arm64CacheKey changes when any of coreSha256, featureFlags, elfSha256 or interpSha256 changes', async () => {
    const coreA = 'a'.repeat(64);
    const coreB = 'b'.repeat(64);
    const elfA = '1'.repeat(64);
    const elfB = '2'.repeat(64);
    const ldA = '3'.repeat(64);
    const ldB = '4'.repeat(64);

    const k0 = await arm64CacheKey(coreA, 17, elfA, '');
    assert.ok(isValidCacheKey(k0), k0);
    assert.equal(await arm64CacheKey(coreA, 17, elfA), k0);
    assert.notEqual(await arm64CacheKey(coreB, 17, elfA, ''), k0, 'core change invalidates');
    assert.notEqual(await arm64CacheKey(coreA, 1, elfA, ''), k0, 'featureFlags change invalidates');
    assert.notEqual(await arm64CacheKey(coreA, 17, elfB, ''), k0, 'elf change invalidates');
    assert.notEqual(await arm64CacheKey(coreA, 17, elfA, ldA), k0, 'interp presence invalidates');
    assert.notEqual(await arm64CacheKey(coreA, 17, elfA, ldB), await arm64CacheKey(coreA, 17, elfA, ldA), 'interp change invalidates');
    assert.equal(isValidCacheKey('../etc/passwd'), false);
    assert.equal(isValidCacheKey('A'.repeat(64)), false);
  });

  it('shouldPersist gates initial short commands and small incremental updates', () => {
    assert.equal(shouldPersist({ records: 0, payloadBytes: 0 }, null), false);
    assert.equal(shouldPersist({ records: MIN_PERSIST_RECORDS - 1, payloadBytes: MIN_PERSIST_BYTES - 1 }, null), false);
    assert.equal(shouldPersist({ records: MIN_PERSIST_RECORDS, payloadBytes: 1024 }, null), true);
    assert.equal(shouldPersist({ records: 1, payloadBytes: MIN_PERSIST_BYTES }, null), true);

    const base = { records: 100, payloadBytes: 512 << 10 };
    assert.equal(shouldPersist(base, base), false);
    assert.equal(shouldPersist({ records: base.records + DELTA_PERSIST_RECORDS - 1, payloadBytes: base.payloadBytes + DELTA_PERSIST_BYTES - 1 }, base), false);
    assert.equal(shouldPersist({ records: base.records + DELTA_PERSIST_RECORDS, payloadBytes: base.payloadBytes + 64 }, base), true);
    assert.equal(shouldPersist({ records: base.records + 1, payloadBytes: base.payloadBytes + DELTA_PERSIST_BYTES }, base), true);
  });
});

describe('arm64 persist-format: pack, restore, filter owner !== 0 and corruption rejection', () => {
  const reference = boot('compute');
  interpreter(instantiateCore(CORE, reference.memory, reference.block), reference.cpu, reference.block)(100_000_000);
  const [textLo, textHi] = reference.image.text;
  const flags = arm64FeatureFlags();

  // Translate `compute` once into `srcCache`.
  const srcCache = createCache(textLo, textHi);
  const first = boot('compute');
  const firstEngine = createEngine(first.cpu, {
    memory: first.memory,
    state: first.block,
    core: instantiateCore(CORE, first.memory, first.block),
    jit: true,
    arena: () => first.arena,
    cache: srcCache,
  });
  assert.equal(toExit(firstEngine), EXIT_SVC);
  assert.equal(digest(first), digest(reference));
  const origOffsets = cacheRecords(srcCache);
  assert.ok(origOffsets.length > 0);

  const packed = packCache(srcCache, { featureFlags: flags })!;
  assert.ok(packed !== null);

  it('packs and restores real translated records byte-for-byte, and a fresh engine adopts them without translating', () => {
    assert.equal(packed.recordCount, origOffsets.length);
    const hdr = decodeHeader(packed.bytes);
    assert.ok(hdr !== null);
    assert.equal(hdr.version, CACHE_FORMAT_VERSION);
    assert.equal(hdr.featureFlags, flags);
    assert.equal(hdr.textLo, textLo >>> 0);
    assert.equal(hdr.textHi, textHi >>> 0);
    assert.equal(hdr.recordCount, origOffsets.length);
    assert.equal(packed.bytes.byteLength, CACHE_HEADER_BYTES + hdr.payloadBytes);

    const stats = scanOwner0Stats(srcCache);
    assert.equal(stats.records, packed.recordCount);
    assert.equal(stats.payloadBytes, packed.payloadBytes);

    // Restore into a brand-new cache SAB (also test unaligned Uint8Array view).
    const unalignedBacking = new Uint8Array(packed.bytes.byteLength + 3);
    unalignedBacking.set(packed.bytes, 1);
    const unaligned = unalignedBacking.subarray(1, 1 + packed.bytes.byteLength);

    const dstCache = createCache(textLo, textHi);
    const restored = restoreCache(dstCache, unaligned, { featureFlags: flags, textLo, textHi });
    assert.ok(restored !== null);
    assert.equal(restored.recordCount, packed.recordCount);
    assert.equal(restored.payloadBytes, packed.payloadBytes);
    assert.equal(restored.records.length, packed.recordCount);

    // Byte-for-byte identical record payload.
    const dstRecords = cacheRecords(dstCache);
    assert.equal(dstRecords.length, origOffsets.length);
    assert.deepEqual(
      new Uint8Array(dstCache, CACHE_BASE_BYTES, restored.payloadBytes),
      packed.bytes.subarray(CACHE_HEADER_BYTES),
    );

    // A brand-new engine adopts everything without requesting an arena (zero translations).
    const second = boot('compute');
    let arenas = 0;
    const secondEngine = createEngine(second.cpu, {
      memory: second.memory,
      state: second.block,
      core: instantiateCore(CORE, second.memory, second.block),
      jit: true,
      arena: () => {
        arenas++;
        return second.arena;
      },
      cache: dstCache,
    });
    assert.equal(toExit(secondEngine), EXIT_SVC);
    assert.equal(digest(second), digest(reference));
    assert.equal(secondEngine.stats.adopted, secondEngine.stats.regions);
    assert.equal(arenas, 0);
  });

  it('filters out owner !== 0 records during packCache and respects maxImageBytes prefix cap', () => {
    const mixed = createCache(textLo, textHi);
    // Run a threaded process first (writes owner === 77) and then a single-threaded process (writes owner === 0).
    const p1 = boot('compute');
    const e1 = createEngine(p1.cpu, {
      memory: p1.memory,
      state: p1.block,
      core: instantiateCore(CORE, p1.memory, p1.block),
      jit: true,
      arena: () => p1.arena,
      cache: mixed,
      tag: 77,
      threaded: () => true,
    });
    assert.equal(toExit(e1), EXIT_SVC);
    const taggedCount = cacheRecords(mixed).length;
    assert.ok(taggedCount > 0);
    assert.equal(packCache(mixed, { featureFlags: flags }), null, 'only tagged records => nothing packed');

    const p2 = boot('compute');
    const e2 = createEngine(p2.cpu, {
      memory: p2.memory,
      state: p2.block,
      core: instantiateCore(CORE, p2.memory, p2.block),
      jit: true,
      arena: () => p2.arena,
      cache: mixed,
    });
    assert.equal(toExit(e2), EXIT_SVC);
    assert.ok(cacheRecords(mixed).length > taggedCount);

    const onlyPublic = packCache(mixed, { featureFlags: flags })!;
    assert.ok(onlyPublic !== null);
    assert.equal(onlyPublic.recordCount, cacheRecords(mixed).length - taggedCount);

    const dst = createCache(textLo, textHi);
    const restored = restoreCache(dst, onlyPublic.bytes, { featureFlags: flags, textLo, textHi });
    assert.ok(restored !== null);
    assert.equal(restored.recordCount, onlyPublic.recordCount);
    const w = new Int32Array(dst);
    for (const at of cacheRecords(dst)) assert.equal(w[(at >>> 2) + RECORD_OWNER], 0);

    // Prefix cap keeps only records that fit within maxImageBytes, and scanOwner0Stats uses the same cap (P1-1).
    if (onlyPublic.recordCount >= 2) {
      const firstRecEnd = restored.records[1].byteOffset - CACHE_BASE_BYTES;
      const capped = packCache(mixed, { featureFlags: flags, maxImageBytes: firstRecEnd })!;
      assert.ok(capped !== null);
      assert.equal(capped.recordCount, 1);
      assert.equal(capped.payloadBytes, firstRecEnd);
      const cappedStats = scanOwner0Stats(mixed, firstRecEnd);
      assert.deepEqual(cappedStats, { records: capped.recordCount, payloadBytes: capped.payloadBytes });
      assert.equal(shouldPersist(cappedStats, { records: capped.recordCount, payloadBytes: capped.payloadBytes }), false);
    }

    // Invalid maxImageBytes (NaN / non-positive / Infinity) falls back to DEFAULT_MAX_IMAGE_BYTES (P1-1).
    for (const bad of [Number.NaN, 0, -100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.equal(clampMaxImageBytes(bad), DEFAULT_MAX_IMAGE_BYTES);
    }
    const packedNan = packCache(srcCache, { featureFlags: flags, maxImageBytes: Number.NaN });
    assert.ok(packedNan !== null && packedNan.recordCount === origOffsets.length);
    const dstNan = createCache(textLo, textHi);
    assert.ok(restoreCache(dstNan, packedNan.bytes, { featureFlags: flags, textLo, textHi, maxImageBytes: Number.NaN }) !== null);
  });

  it('rejects every malformed or corrupted buffer without polluting the target SAB', () => {
    const expect = { featureFlags: flags, textLo, textHi };
    const clone = (): Uint8Array => packed.bytes.slice();
    const cases: [string, () => Uint8Array][] = [
      ['truncated header', () => packed.bytes.slice(0, CACHE_HEADER_BYTES - 1)],
      ['bad magic', () => { const b = clone(); b[0] ^= 0xff; return b; }],
      ['version 0', () => { const b = clone(); new DataView(b.buffer).setUint32(8, 0, true); return b; }],
      ['version 2', () => { const b = clone(); new DataView(b.buffer).setUint32(8, 2, true); return b; }],
      ['non-zero reserved', () => { const b = clone(); b[40] = 1; return b; }],
      ['wrong featureFlags', () => { const b = clone(); new DataView(b.buffer).setUint32(12, flags ^ FEATURE_TAIL_CALLS, true); return b; }],
      ['wrong textLo', () => { const b = clone(); new DataView(b.buffer).setUint32(16, textLo + 4, true); return b; }],
      ['wrong textHi', () => { const b = clone(); new DataView(b.buffer).setUint32(20, textHi + 4, true); return b; }],
      ['truncated payload', () => packed.bytes.slice(0, packed.bytes.byteLength - 4)],
      ['trailing extra bytes', () => { const b = new Uint8Array(packed.bytes.byteLength + 4); b.set(packed.bytes); return b; }],
      ['CRC-32 single-bit flip', () => { const b = clone(); b[CACHE_HEADER_BYTES + 12] ^= 1; return b; }],
      ['recordCount mismatch (too small)', () => { const b = clone(); new DataView(b.buffer).setUint32(24, Math.max(1, packed.recordCount - 1), true); return b; }],
      ['recordCount mismatch (too large)', () => { const b = clone(); new DataView(b.buffer).setUint32(24, packed.recordCount + 1, true); return b; }],
      ['count = 0 with valid CRC', () => { const b = clone(); new DataView(b.buffer).setInt32(CACHE_HEADER_BYTES, 0, true); return fixCrc(b); }],
      ['count = 17 (> 16) with valid CRC', () => { const b = clone(); new DataView(b.buffer).setInt32(CACHE_HEADER_BYTES, 17, true); return fixCrc(b); }],
      ['owner !== 0 with valid CRC', () => { const b = clone(); new DataView(b.buffer).setInt32(CACHE_HEADER_BYTES + 12, 42, true); return fixCrc(b); }],
      ['wasmBytes = 0 with valid CRC', () => { const b = clone(); new DataView(b.buffer).setInt32(CACHE_HEADER_BYTES + 8, 0, true); return fixCrc(b); }],
      ['srcWords huge overflow with valid CRC', () => { const b = clone(); new DataView(b.buffer).setInt32(CACHE_HEADER_BYTES + 4, 1 << 28, true); return fixCrc(b); }],
      ['region lo < 0x10000 with valid CRC', () => { const b = clone(); new DataView(b.buffer).setUint32(CACHE_HEADER_BYTES + 4 * (RECORD_HEAD + 1), 0x100, true); return fixCrc(b); }],
      ['region hi > 0x80000000 with valid CRC', () => { const b = clone(); new DataView(b.buffer).setUint32(CACHE_HEADER_BYTES + 4 * (RECORD_HEAD + 2), 0x90000000, true); return fixCrc(b); }],
      ['invalid source run (negative word count) with valid CRC', () => {
        const b = clone();
        const dv = new DataView(b.buffer);
        const count = dv.getInt32(CACHE_HEADER_BYTES, true);
        const srcOff = CACHE_HEADER_BYTES + 4 * (RECORD_HEAD + RECORD_REGION * count);
        dv.setInt32(srcOff + 4, -2, true);
        return fixCrc(b);
      }],
    ];

    for (const [label, makeBad] of cases) {
      const target = createCache(textLo, textHi);
      assert.equal(restoreCache(target, makeBad(), expect), null, `restoreCache must reject: ${label}`);
      assertCacheUntouched(target, textLo, textHi);
    }

    // maxImageBytes rejection.
    const smallCapTarget = createCache(textLo, textHi);
    assert.equal(restoreCache(smallCapTarget, packed.bytes, { ...expect, maxImageBytes: packed.payloadBytes - 4 }), null);
    assertCacheUntouched(smallCapTarget, textLo, textHi);
  });

  it('restoreCacheInPlace succeeds on valid payload and zeroes SAB on corruption', () => {
    const expect = { featureFlags: flags, textLo, textHi };
    const header = decodeHeader(packed.bytes)!;

    // Valid in-place restore.
    const okSab = createCache(textLo, textHi);
    assert.ok(growCacheFor(okSab, CACHE_BASE_BYTES + header.payloadBytes));
    new Uint8Array(okSab, CACHE_BASE_BYTES, header.payloadBytes).set(packed.bytes.subarray(CACHE_HEADER_BYTES));
    const ok = restoreCacheInPlace(okSab, header, expect);
    assert.ok(ok !== null);
    assert.equal(ok.recordCount, packed.recordCount);

    // Corrupted payload in-place must zero SAB and keep CACHE_TOP / CACHE_LOG untouched.
    const badSab = createCache(textLo, textHi);
    assert.ok(growCacheFor(badSab, CACHE_BASE_BYTES + header.payloadBytes));
    const view = new Uint8Array(badSab, CACHE_BASE_BYTES, header.payloadBytes);
    view.set(packed.bytes.subarray(CACHE_HEADER_BYTES));
    view[0] ^= 0xff;
    assert.equal(restoreCacheInPlace(badSab, header, expect), null);
    assertCacheUntouched(badSab, textLo, textHi);

    // P2-2: non-empty SAB with live records must not be wiped when header mismatches, and undersized SAB returns null.
    const livePayloadBefore = new Uint8Array(okSab, CACHE_BASE_BYTES, header.payloadBytes).slice();
    const mismatchedHeader = { ...header, featureFlags: flags ^ FEATURE_TAIL_CALLS };
    assert.equal(restoreCacheInPlace(okSab, mismatchedHeader, expect), null);
    assert.deepEqual(
      new Uint8Array(okSab, CACHE_BASE_BYTES, header.payloadBytes),
      livePayloadBefore,
      'restoreCacheInPlace must not zero a non-empty SAB on header mismatch',
    );
    assert.equal(restoreCacheInPlace(new SharedArrayBuffer(64), header, expect), null);
  });
});

describe('arm64 engine: > 2048 cached regions (SLOT_PENDING saturation)', () => {
  it('stops SLOT_PENDING registration at REGISTER_FULL without dropping known, and adopts past-2048 records at HOT', () => {
    // Simple loop at PC: subs x2, x2, #1; b.ne loop; svc #0
    const PC = 0x900000;
    const LOOP = [0xf1000442, 0x54ffffe1, 0xd4000001];
    const BLOCK = 0x100000;
    const ARENA = 0x400000;
    const mem = new WebAssembly.Memory({ initial: 0x910000 >> 16, maximum: 0x910000 >> 16, shared: true });
    const dv = new DataView(mem.buffer);
    LOOP.forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));

    // Step 1: translate LOOP into a fresh cache to get a real, valid Wasm record.
    const seedCache = createCache(PC, PC + 0x1000);
    const seedCpu = new Cpu(() => mem.buffer, BLOCK);
    seedCpu.x[2] = 2000n;
    seedCpu.exclAddress = -1;
    seedCpu.pc = PC;
    const seedEngine = createEngine(seedCpu, {
      memory: mem,
      state: BLOCK,
      core: instantiateCore(CORE, mem, BLOCK),
      jit: true,
      arena: () => ARENA,
      cache: seedCache,
    });
    assert.equal(seedEngine.run(1 << 24), EXIT_SVC);
    const seedOffsets = cacheRecords(seedCache);
    assert.equal(seedOffsets.length, 1);

    // Step 2: build a cache with 2,100 dummy regions (210 records x 10 regions) BEFORE the real LOOP record.
    // All 2,048 SLOT_PENDING slots fill up before reaching LOOP at index 2,100.
    const bigCache = createCache(0x20000, PC + 0x1000);
    const dummyWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const dummyRegionsPerRec = 10;
    const dummyRecCount = 210; // 2,100 regions > 2,048 SLOT_PENDING cap
    const dummyRecWords = RECORD_HEAD + RECORD_REGION * dummyRegionsPerRec + (dummyWasm.byteLength >>> 2);
    const seedW = new Int32Array(seedCache);
    const seedR = seedOffsets[0] >>> 2;
    const seedRecWords =
      RECORD_HEAD + RECORD_REGION * seedW[seedR] + seedW[seedR + 1] + ((seedW[seedR + 2] + 3) >>> 2);
    const totalPayloadBytes = 4 * (dummyRecCount * dummyRecWords + seedRecWords);
    assert.ok(growCacheFor(bigCache, CACHE_BASE_BYTES + totalPayloadBytes));

    const bw = new Int32Array(bigCache);
    let pos = CACHE_BASE_BYTES >>> 2;
    let logIdx = 0;
    for (let i = 0; i < dummyRecCount; i++) {
      const recByteOff = pos * 4;
      bw[pos] = dummyRegionsPerRec;
      bw[pos + 1] = 0;
      bw[pos + 2] = dummyWasm.byteLength;
      bw[pos + 3] = 0;
      for (let j = 0; j < dummyRegionsPerRec; j++) {
        const addr = 0x20000 + (i * dummyRegionsPerRec + j) * 16;
        const e = pos + RECORD_HEAD + j * RECORD_REGION;
        bw[e] = addr;
        bw[e + 1] = addr;
        bw[e + 2] = addr + 4;
      }
      new Uint8Array(bigCache, 4 * (pos + RECORD_HEAD + dummyRegionsPerRec * RECORD_REGION), dummyWasm.byteLength).set(dummyWasm);
      Atomics.store(bw, CACHE_LOG + logIdx++, recByteOff);
      pos += dummyRecWords;
    }
    // Append the real LOOP record as the 211th record (region #2,101, past SLOT_PENDING = 2,048).
    const loopByteOff = pos * 4;
    bw.set(seedW.subarray(seedR, seedR + seedRecWords), pos);
    Atomics.store(bw, CACHE_LOG + logIdx++, loopByteOff);
    pos += seedRecWords;
    Atomics.store(bw, CACHE_TOP, pos * 4);

    // Step 3: verify packCache + restoreCache round-trip handles > 2,048 regions cleanly.
    const bigPacked = packCache(bigCache, { featureFlags: arm64FeatureFlags() })!;
    assert.ok(bigPacked !== null);
    assert.equal(bigPacked.recordCount, dummyRecCount + 1);
    const restoredCache = createCache(0x20000, PC + 0x1000);
    assert.ok(restoreCache(restoredCache, bigPacked.bytes, { featureFlags: arm64FeatureFlags(), textLo: 0x20000, textHi: PC + 0x1000 }) !== null);

    // Step 4: run a fresh engine against `restoredCache`, counting SLOT_PENDING registrations and arena calls.
    const cpu2 = new Cpu(() => mem.buffer, BLOCK);
    cpu2.x[2] = 2500n; // exceeds HOT = 1000 so LOOP triggers EXIT_HOT even without SLOT_PENDING
    cpu2.exclAddress = -1;
    cpu2.pc = PC;
    const realCore = instantiateCore(CORE, mem, BLOCK);
    let pendingCalls = 0;
    let pendingFullReturns = 0;
    const wrappedCore = {
      ...realCore,
      core_register: (state: number, pc: number, slot: number): number => {
        const res = realCore.core_register(state, pc, slot);
        if (slot === SLOT_PENDING) {
          pendingCalls++;
          if (res === 0) pendingFullReturns++;
        }
        return res;
      },
    };
    let arenas = 0;
    const eng2 = createEngine(cpu2, {
      memory: mem,
      state: BLOCK,
      core: wrappedCore,
      jit: true,
      arena: () => {
        arenas++;
        return ARENA;
      },
      cache: restoredCache,
    });
    assert.equal(eng2.run(1 << 24), EXIT_SVC);
    assert.equal(cpu2.x[2], 0n);
    // Stopped trying SLOT_PENDING on the very first REGISTER_FULL (2049th call, instead of 2101).
    assert.equal(pendingFullReturns, 1);
    assert.equal(pendingCalls, 2049);
    // Still adopted the 2,101st region from `known` once it reached HOT = 1000, with zero translations.
    assert.ok(eng2.stats.adopted > 0, `expected adoption past SLOT_PENDING cap, got ${eng2.stats.adopted}`);
    assert.equal(arenas, 0, 'must adopt from cache rather than re-translating');
  });

  it('self-heals via matches() when code bytes change after restoring a cached translation', () => {
    const PC = 0x900000;
    const BLOCK = 0x100000;
    const ARENA = 0x400000;
    const makeMem = (retVal: number): WebAssembly.Memory => {
      const mem = new WebAssembly.Memory({ initial: 0x910000 >> 16, maximum: 0x910000 >> 16, shared: true });
      const dv = new DataView(mem.buffer);
      // mov x0, #retVal; subs x2, x2, #1; b.ne -8; svc #0 (retVal is inside the hot loop)
      [0xd2800000 | (retVal << 5), 0xf1000442, 0x54ffffc1, 0xd4000001].forEach((w, i) => dv.setUint32(PC + 4 * i, w, true));
      return mem;
    };
    const cache1 = createCache(PC, PC + 0x1000);
    const m1 = makeMem(11);
    const c1 = new Cpu(() => m1.buffer, BLOCK);
    c1.x[2] = 2000n;
    c1.exclAddress = -1;
    c1.pc = PC;
    assert.equal(
      createEngine(c1, { memory: m1, state: BLOCK, core: instantiateCore(CORE, m1, BLOCK), jit: true, arena: () => ARENA, cache: cache1 }).run(1 << 24),
      EXIT_SVC,
    );
    assert.equal(c1.x[0], 11n);
    const packed = packCache(cache1, { featureFlags: arm64FeatureFlags() })!;
    assert.ok(packed !== null);

    // Restore old cache into a fresh SAB, then run against modified code (simulating upgraded .so bytes at same VA).
    const restored = createCache(PC, PC + 0x1000);
    assert.ok(restoreCache(restored, packed.bytes, { featureFlags: arm64FeatureFlags(), textLo: PC, textHi: PC + 0x1000 }) !== null);
    const m2 = makeMem(29);
    const c2 = new Cpu(() => m2.buffer, BLOCK);
    c2.x[2] = 2000n;
    c2.exclAddress = -1;
    c2.pc = PC;
    const eng2 = createEngine(c2, { memory: m2, state: BLOCK, core: instantiateCore(CORE, m2, BLOCK), jit: true, arena: () => ARENA, cache: restored });
    assert.equal(eng2.run(1 << 24), EXIT_SVC);
    assert.equal(c2.x[0], 29n, 'stale restored record must be rejected by matches() and retranslated');
    assert.equal(eng2.stats.adopted, 0);
  });
});

interface MockIdbControl {
  meta: Map<string, Record<string, unknown>>;
  data: Map<string, unknown>;
  openCalls: number;
  closedDbs: number;
  unhandledTxErrors: string[];
  deferOpen: boolean;
  failOpenErr: Error | null;
  failNextWriteErr: Error | null;
  pendingOpens: { triggerSuccess(): void; triggerBlocked(): void }[];
}

function withMockBrowserEnv<T>(
  opts: { quota?: number; usage?: number; deferOpen?: boolean; failOpenErr?: Error | null },
  fn: (ctrl: MockIdbControl) => Promise<T>,
): Promise<T> {
  const ctrl: MockIdbControl = {
    meta: new Map(),
    data: new Map(),
    openCalls: 0,
    closedDbs: 0,
    unhandledTxErrors: [],
    deferOpen: opts.deferOpen ?? false,
    failOpenErr: opts.failOpenErr ?? null,
    failNextWriteErr: null,
    pendingOpens: [],
  };

  const makeReq = <R>(run: () => R): { result?: R; error?: Error; onsuccess: (() => void) | null; onerror: (() => void) | null } => {
    const req = { result: undefined as R | undefined, error: undefined as Error | undefined, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.();
      } catch (e) {
        req.error = e as Error;
        req.onerror?.();
      }
    });
    return req;
  };

  const makeDb = (): IDBDatabase => {
    const stores = new Set<string>();
    const db = {
      objectStoreNames: { contains: (n: string) => stores.has(n) },
      createObjectStore: (n: string) => {
        stores.add(n);
      },
      close: () => {
        ctrl.closedDbs++;
      },
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      transaction: (_names: string | string[], mode: IDBTransactionMode) => {
        let pending = 0;
        let finished = false;
        const tx = {
          error: null as Error | null,
          oncomplete: null as (() => void) | null,
          onabort: null as (() => void) | null,
          onerror: null as (() => void) | null,
          objectStore: (name: string) => {
            const map = name === 'meta' ? ctrl.meta : ctrl.data;
            const wrap = <R>(fnOp: () => R) => {
              pending++;
              const req = makeReq(fnOp);
              queueMicrotask(() => {
                // Handled after makeReq's microtask.
                queueMicrotask(() => {
                  pending--;
                  if (pending === 0 && !finished) {
                    finished = true;
                    if (mode === 'readwrite' && ctrl.failNextWriteErr) {
                      const err = ctrl.failNextWriteErr;
                      ctrl.failNextWriteErr = null;
                      tx.error = err;
                      if (!tx.onerror && !tx.onabort) ctrl.unhandledTxErrors.push(err.message);
                      tx.onerror?.();
                      tx.onabort?.();
                    } else {
                      tx.oncomplete?.();
                    }
                  }
                });
              });
              return req;
            };
            return {
              get: (k: string) => wrap(() => map.get(k)),
              getAll: () => wrap(() => [...map.values()]),
              count: (k: string) => wrap(() => (map.has(k) ? 1 : 0)),
              put: (v: unknown, k?: string) =>
                wrap(() => {
                  if (mode === 'readwrite' && ctrl.failNextWriteErr) return undefined;
                  const key = name === 'meta' ? String((v as { key: string }).key) : String(k);
                  map.set(key, v as Record<string, unknown>);
                  return key;
                }),
              delete: (k: string) =>
                wrap(() => {
                  if (mode === 'readwrite' && ctrl.failNextWriteErr) return undefined;
                  map.delete(k);
                  return undefined;
                }),
            };
          },
        };
        return tx;
      },
    };
    return db as unknown as IDBDatabase;
  };

  const mockIndexedDB = {
    open: () => {
      ctrl.openCalls++;
      const req = {
        result: null as unknown as IDBDatabase,
        error: null as Error | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      const triggerSuccess = (): void => {
        req.result = makeDb();
        req.onupgradeneeded?.();
        req.onsuccess?.();
      };
      const triggerBlocked = (): void => {
        req.onblocked?.();
      };
      if (ctrl.failOpenErr) {
        queueMicrotask(() => {
          req.error = ctrl.failOpenErr;
          req.onerror?.();
        });
      } else if (ctrl.deferOpen) {
        ctrl.pendingOpens.push({ triggerSuccess, triggerBlocked });
      } else {
        queueMicrotask(triggerSuccess);
      }
      return req;
    },
  };

  const prevIdbDesc = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'indexedDB', { value: mockIndexedDB, configurable: true, writable: true });
  if (opts.quota !== undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      value: { storage: { estimate: async () => ({ quota: opts.quota, usage: opts.usage }) } },
      configurable: true,
      writable: true,
    });
  }
  return fn(ctrl).finally(() => {
    if (prevIdbDesc) Object.defineProperty(globalThis, 'indexedDB', prevIdbDesc);
    else delete (globalThis as { indexedDB?: unknown }).indexedDB;
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc);
    else delete (globalThis as { navigator?: unknown }).navigator;
  });
}

describe('arm64 browser IDB store: error propagation, close races, orphan meta and quota caps', () => {
  const keyA = 'a'.repeat(64);
  const keyB = 'b'.repeat(64);
  const coreSha = 'c'.repeat(64);
  const noopLog = (): void => {};

  it('rejects put() on QuotaExceededError and IDB open failure instead of swallowing errors (P1-2)', async () => {
    await withMockBrowserEnv({}, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      assert.ok(store !== null);
      ctrl.failNextWriteErr = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
      await assert.rejects(
        () => store.put(keyA, new Uint8Array(128), { coreSha256: coreSha, featureFlags: 0, bytes: 128, recordCount: 40 }),
        /QuotaExceededError/,
      );
      await store.close?.();
    });

    await withMockBrowserEnv({ failOpenErr: Object.assign(new Error('SecurityError'), { name: 'SecurityError' }) }, async () => {
      const store = openBrowserStore({}, noopLog)!;
      await assert.rejects(
        () => store.put(keyA, new Uint8Array(128), { coreSha256: coreSha, featureFlags: 0, bytes: 128, recordCount: 40 }),
        /IDB unavailable/,
      );
      await store.close?.();
    });
  });

  it('handles touch() and onCoreSeen() transaction errors, close/onblocked races, and heals orphan meta (P1-5)', async () => {
    // 1. touch() and onCoreSeen() attach tx error handlers so QuotaExceededError never surfaces unhandled.
    await withMockBrowserEnv({}, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      const bytes = new Uint8Array(64);
      await store.put(keyA, bytes, { coreSha256: '1'.repeat(64), featureFlags: 0, bytes: 64, recordCount: 40 });
      // Trigger touch() on a second fresh store (fresh touched throttle map) with write failure.
      await store.close?.();
      const store2 = openBrowserStore({}, noopLog)!;
      ctrl.failNextWriteErr = new Error('Quota exceeded on touch');
      const got = await store2.get(keyA);
      assert.ok(got instanceof Uint8Array);
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(ctrl.unhandledTxErrors, [], 'touch() must attach onerror/onabort');

      // Capture onCoreSeen() scheduled callback and invoke it immediately with a write failure.
      const origSetTimeout = globalThis.setTimeout;
      let captured: (() => void) | null = null;
      (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((cb: () => void) => {
        captured = cb;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout;
      try {
        store2.onCoreSeen?.('2'.repeat(64));
      } finally {
        globalThis.setTimeout = origSetTimeout;
      }
      assert.ok(captured !== null);
      ctrl.failNextWriteErr = new Error('Quota exceeded on onCoreSeen');
      (captured as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(ctrl.unhandledTxErrors, [], 'onCoreSeen() must attach onerror/onabort');
      await store2.close?.();
    });

    // 2. close() before open() resolves closes the late-arriving connection and prevents reopening.
    await withMockBrowserEnv({ deferOpen: true }, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      assert.equal(ctrl.openCalls, 1);
      await store.close?.();
      ctrl.pendingOpens[0].triggerSuccess();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(ctrl.closedDbs, 1, 'late open() after close() must close IDBDatabase immediately');
      assert.equal(await store.get(keyA), null);
      assert.equal(ctrl.openCalls, 1, 'get() after close() must not reopen IDB');
    });

    // 3. onblocked followed by late onsuccess closes the late connection instead of leaking it.
    await withMockBrowserEnv({ deferOpen: true }, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      ctrl.pendingOpens[0].triggerBlocked();
      await new Promise((r) => setTimeout(r, 10));
      ctrl.pendingOpens[0].triggerSuccess();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(ctrl.closedDbs, 1, 'late onsuccess after onblocked must close IDBDatabase immediately');
      await store.close?.();
    });

    // 4. Orphan meta (high recordCount without matching data) heals on the next put() instead of staying permanently empty.
    await withMockBrowserEnv({}, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      ctrl.meta.set(keyA, { key: keyA, coreSha256: coreSha, featureFlags: 0, bytes: 100, recordCount: 50, lastUsed: 1 });
      const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const wrote = await store.put(keyA, payload, { coreSha256: coreSha, featureFlags: 0, bytes: payload.byteLength, recordCount: 40 });
      assert.equal(wrote, true);
      const got = await store.get(keyA);
      assert.ok(got instanceof Uint8Array);
      assert.deepEqual(got, payload, 'orphan meta must heal and store data');
      await store.close?.();
    });

    // 5. Existing entry with higher recordCount but mismatched featureFlags must be overwritten (P2-3 consistency).
    await withMockBrowserEnv({}, async (ctrl) => {
      const store = openBrowserStore({}, noopLog)!;
      const oldPayload = new Uint8Array([9, 9, 9, 9]);
      ctrl.meta.set(keyA, { key: keyA, coreSha256: coreSha, featureFlags: 16, bytes: 4, recordCount: 500, lastUsed: 1 });
      ctrl.data.set(keyA, oldPayload.buffer);
      const nextPayload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      assert.equal(await store.put(keyA, nextPayload, { coreSha256: coreSha, featureFlags: 17, bytes: nextPayload.byteLength, recordCount: 40 }), true);
      assert.deepEqual(await store.get(keyA), nextPayload);
      assert.equal((ctrl.meta.get(keyA) as { featureFlags: number; recordCount: number }).featureFlags, 17);
      assert.equal((ctrl.meta.get(keyA) as { featureFlags: number; recordCount: number }).recordCount, 40);
      await store.close?.();
    });
  });

  it('skips oversized entries without wiping existing items and caps quota to 10% of remaining availability (P1-6)', async () => {
    // 1. Entry larger than maxBytes returns false and preserves existing entries.
    await withMockBrowserEnv({}, async (ctrl) => {
      const store = openBrowserStore({ maxBytes: 50_000 }, noopLog)!;
      assert.equal(await store.put(keyA, new Uint8Array(40_000), { coreSha256: coreSha, featureFlags: 0, bytes: 40_000, recordCount: 40 }), true);
      assert.equal(await store.put(keyB, new Uint8Array(80_000), { coreSha256: coreSha, featureFlags: 0, bytes: 80_000, recordCount: 80 }), false);
      assert.equal(ctrl.data.has(keyA), true, 'existing entry must not be evicted by oversized put');
      assert.equal(ctrl.data.has(keyB), false, 'oversized entry must not be written');
      await store.close?.();
    });

    // 2. Origin quota < 1 MiB must not be floored up to 1 MiB.
    await withMockBrowserEnv({ quota: 500_000, usage: 0 }, async () => {
      const store = openBrowserStore({}, noopLog)!;
      assert.equal(await store.put(keyA, new Uint8Array(60_000), { coreSha256: coreSha, featureFlags: 0, bytes: 60_000, recordCount: 40 }), false);
      assert.equal(await store.put(keyB, new Uint8Array(40_000), { coreSha256: coreSha, featureFlags: 0, bytes: 40_000, recordCount: 40 }), true);
      await store.close?.();
    });

    // 3. Remaining available quota = quota - usage (10% of 500_000 = 50_000).
    await withMockBrowserEnv({ quota: 10_000_000, usage: 9_500_000 }, async () => {
      const store = openBrowserStore({}, noopLog)!;
      assert.equal(await store.put(keyA, new Uint8Array(60_000), { coreSha256: coreSha, featureFlags: 0, bytes: 60_000, recordCount: 40 }), false);
      assert.equal(await store.put(keyB, new Uint8Array(40_000), { coreSha256: coreSha, featureFlags: 0, bytes: 40_000, recordCount: 40 }), true);
      await store.close?.();
    });
  });
});

describe('arm64 persistence trust-boundary documentation contract (P1-7)', () => {
  it('documents h5box-arm64-cache-v1 in architecture.md same-origin table and warns on rootfsSha256 in arm64-jit.md', () => {
    const arch = readFileSync(new URL('../../docs/architecture.md', import.meta.url), 'utf8');
    const jit = readFileSync(new URL('../../docs/arm64-jit.md', import.meta.url), 'utf8');
    assert.match(arch, /h5box-arm64-cache-v1.*rootfsSha256/, 'architecture.md same-origin table must list h5box-arm64-cache-v1');
    assert.match(jit, /h5box-arm64-cache-v1[\s\S]{0,400}Portal[\s\S]{0,400}jsExecutables[\s\S]{0,400}rootfsSha256/);
  });
});
