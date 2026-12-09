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
  DELTA_PERSIST_BYTES,
  DELTA_PERSIST_RECORDS,
  MIN_PERSIST_BYTES,
  MIN_PERSIST_RECORDS,
  arm64CacheKey,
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

    // Prefix cap keeps only records that fit within maxImageBytes.
    if (onlyPublic.recordCount >= 2) {
      const firstRecEnd = restored.records[1].byteOffset - CACHE_BASE_BYTES;
      const capped = packCache(mixed, { featureFlags: flags, maxImageBytes: firstRecEnd })!;
      assert.ok(capped !== null);
      assert.equal(capped.recordCount, 1);
      assert.equal(capped.payloadBytes, firstRecEnd);
    }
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
});
