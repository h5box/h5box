// Integration tests for AArch64 translation cache persistence (Steps 2 & 3):
//   - library API default-off semantics (never reads/writes unless arm64.cache is enabled)
//   - short-command threshold skip (< 32 records and < 256 KiB)
//   - cross-session restore + startup-prefix parallel WebAssembly.compile() (0 worker re-compiles / re-translations)
//   - automatic invalidation on core.wasm digest change and ELF content change
//   - silent recovery and deletion on corrupted persisted entries
//   - memory LRU eviction (memoryMaxBytes) and skipping unused ld.so SAB in withInterpreter()

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cacheRecords } from '../../src/arm64/cache.ts';
import { MIN_PERSIST_RECORDS } from '../../src/arm64/persist-format.ts';
import { encodeImage } from '../../src/kernel/fs/image.ts';
import { Kernel } from '../../src/kernel/kernel.ts';
import type { Arm64CacheGetResult, Arm64CacheMeta, Arm64CacheStore, Platform } from '../../src/kernel/platform.ts';
import { KernelService } from '../../src/kernel/service.ts';
import { createNodePlatform, installFile, installTree, mountImage, run } from '../../src/node/index.ts';
import { tinyElf } from '../unit/arm64-machine.ts';
import { APPS_DIR } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const CORE_PATH = join(here, '..', '..', 'src', 'arm64', 'core.wasm');
const ALPINE = join(APPS_DIR, 'arm64', 'alpine');

/**
 * Generates a small static AArch64 ELF that executes `loopCount` independent hot leaf functions via `blr`,
 * guaranteeing >= `loopCount` separate translation cache records without needing external binaries.
 */
function multiRecordElf(loopCount: number, exitCode: number): Uint8Array {
  const code: number[] = [];
  // Main sequence: loopCount * (adr x1, func_k; blr x1) + mov x0, #exitCode; mov x8, #93; svc #0
  const funcsStart = loopCount * 2 + 3;
  for (let k = 0; k < loopCount; k++) {
    const funcWord = funcsStart + k * 4;
    const adrWord = k * 2;
    const byteOff = (funcWord - adrWord) * 4;
    const immlo = byteOff & 3;
    const immhi = (byteOff >>> 2) & 0x7ffff;
    code.push(0x10000001 | (immlo << 29) | (immhi << 5)); // adr x1, func_k
    code.push(0xd63f0020); // blr x1
  }
  code.push(0xd2800000 | ((exitCode & 0xffff) << 5)); // mov x0, #exitCode
  code.push(0xd2800ba8); // mov x8, #93 (SYS_exit)
  code.push(0xd4000001); // svc #0
  for (let k = 0; k < loopCount; k++) {
    code.push(0xd2809602); // mov x2, #1200 (> HOT = 1000)
    code.push(0xf1000442); // subs x2, x2, #1
    code.push(0x54ffffe1); // b.ne -4
    code.push(0xd65f03c0); // ret
  }
  return tinyElf({ vaddr: 0x400000, code });
}

/** Appends a valid WebAssembly custom section ("tag") to `wasm`, changing its SHA-256 without changing behavior. */
function withCustomWasmSection(wasm: Uint8Array, tag: string): Uint8Array<ArrayBuffer> {
  const name = new TextEncoder().encode(tag);
  const payloadLen = 1 + name.length;
  const out = new Uint8Array(wasm.byteLength + 2 + payloadLen);
  out.set(wasm, 0);
  out[wasm.byteLength] = 0x00; // custom section id
  out[wasm.byteLength + 1] = payloadLen;
  out[wasm.byteLength + 2] = name.length;
  out.set(name, wasm.byteLength + 3);
  return out;
}

class MemoryArm64Store implements Arm64CacheStore {
  readonly data = new Map<string, Uint8Array>();
  readonly metas = new Map<string, Arm64CacheMeta>();
  readonly gets: string[] = [];
  readonly puts: { key: string; meta: Arm64CacheMeta; sync: boolean }[] = [];
  readonly deletes: string[] = [];
  readonly coresSeen: string[] = [];

  async get(key: string): Promise<Arm64CacheGetResult | null> {
    this.gets.push(key);
    const v = this.data.get(key);
    return v ? v.slice() : null;
  }

  async put(key: string, bytes: Uint8Array, meta: Arm64CacheMeta): Promise<void> {
    this.data.set(key, bytes.slice());
    this.metas.set(key, meta);
    this.puts.push({ key, meta, sync: false });
  }

  putSync(key: string, bytes: Uint8Array, meta: Arm64CacheMeta): void {
    this.data.set(key, bytes.slice());
    this.metas.set(key, meta);
    this.puts.push({ key, meta, sync: true });
  }

  async delete(key: string): Promise<void> {
    this.deletes.push(key);
    this.data.delete(key);
    this.metas.delete(key);
  }

  onCoreSeen(coreSha256: string): void {
    this.coresSeen.push(coreSha256);
  }
}

/** Captures worker `arm64-module` compile notifications sent to `kernel`. */
function watchCompiled(kernel: Kernel): number[] {
  const records: number[] = [];
  const k = kernel as unknown as { onWorkerMessage(task: unknown, msg: { type: string; record?: number }): void };
  const orig = k.onWorkerMessage.bind(k);
  k.onWorkerMessage = (task, msg) => {
    if (msg.type === 'arm64-module') records.push(msg.record!);
    orig(task, msg);
  };
  return records;
}

function makeKernel(opts: {
  arm64: ConstructorParameters<typeof Kernel>[0]['arm64'];
  loadArm64Core?: () => Promise<BufferSource>;
  onLoadCache?: () => void;
}): { kernel: Kernel; service: KernelService; logs: string[] } {
  const logs: string[] = [];
  const base = createNodePlatform({ log: (level, m) => logs.push(`[${level}] ${m}`) });
  const platform: Platform = {
    ...base,
    ...(opts.loadArm64Core ? { loadArm64Core: opts.loadArm64Core } : {}),
    loadArm64Cache: async () => {
      opts.onLoadCache?.();
      return base.loadArm64Cache!();
    },
  };
  const kernel = new Kernel({ platform, arm64: opts.arm64 });
  kernel.start();
  const service = new KernelService(kernel, () => {});
  return { kernel, service, logs };
}

describe('AArch64 translation cache persistence (kernel + in-memory store)', () => {
  const bigElf = multiRecordElf(40, 7);
  const shortElf = multiRecordElf(5, 3);

  it('defaults to off in library API (including with pinned rootfsSha256) and never loads cache module', async () => {
    let cacheLoads = 0;
    const { kernel, service } = makeKernel({ arm64: true, onLoadCache: () => cacheLoads++ });
    try {
      const img = await encodeImage({ n: '', m: 0o40755, t: 0, c: [{ n: 'prog', m: 0o100755, t: 0, s: bigElf.byteLength, o: 0 }] }, [bigElf]);
      await mountImage(kernel, img.blob, { sha256: img.sha256 });
      const r = await run(kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 });
      assert.equal(r.code, 7, r.stderr);
      assert.equal(cacheLoads, 0, 'arm64: true must not load or touch persistent cache');
    } finally {
      await service.shutdown();
    }

    const { kernel: k2, service: s2 } = makeKernel({ arm64: { cache: false }, onLoadCache: () => cacheLoads++ });
    try {
      k2.writeFile('/prog', bigElf, 0o755);
      const r = await run(k2, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 });
      assert.equal(r.code, 7, r.stderr);
      assert.equal(cacheLoads, 0, 'arm64: { cache: false } must not load persistent cache');
    } finally {
      await s2.shutdown();
    }
  });

  it('skips persisting short commands below the record/byte threshold', async () => {
    const store = new MemoryArm64Store();
    const { kernel, service } = makeKernel({ arm64: { cache: store } });
    try {
      kernel.writeFile('/short', shortElf, 0o755);
      const r = await run(kernel, { path: '/short', argv: ['/short'], timeoutMs: 20000 });
      assert.equal(r.code, 3, r.stderr);
      const loaded = await kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/short', ['/short'], null);
      const recs = cacheRecords(loaded.image.descriptor.arm64!.cache!);
      assert.ok(recs.length > 0 && recs.length < MIN_PERSIST_RECORDS, `expected short count, got ${recs.length}`);
    } finally {
      await service.shutdown();
    }
    assert.equal(store.gets.length, 1);
    assert.equal(store.puts.length, 0, 'short command below threshold must not write to store');
  });

  it('restores cache across sessions with startup-prefix parallel precompile (zero worker re-compiles or re-translations)', async () => {
    const store = new MemoryArm64Store();
    let savedRecords = 0;

    // Session 1: cold run populates cache and flushes on shutdown().
    const s1 = makeKernel({ arm64: { cache: store } });
    try {
      s1.kernel.writeFile('/prog', bigElf, 0o755);
      const r1 = await run(s1.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 });
      assert.equal(r1.code, 7, r1.stderr);
      const loaded = await s1.kernel.loader.load(s1.kernel.hostCtx, s1.kernel.hostCred, s1.kernel.vfs.root, '/prog', ['/prog'], null);
      savedRecords = cacheRecords(loaded.image.descriptor.arm64!.cache!).length;
      assert.ok(savedRecords >= MIN_PERSIST_RECORDS, `expected >= ${MIN_PERSIST_RECORDS}, got ${savedRecords}`);
    } finally {
      await s1.service.shutdown();
    }
    assert.equal(store.puts.length, 1);
    assert.equal(store.puts[0].meta.recordCount, savedRecords);

    // Session 2: brand-new Kernel restores SAB and parallel-precompiles prefix inside load().
    const s2 = makeKernel({ arm64: { cache: store } });
    try {
      const compiledInWorker = watchCompiled(s2.kernel);
      s2.kernel.writeFile('/prog', bigElf, 0o755);
      const loaded = await s2.kernel.loader.load(s2.kernel.hostCtx, s2.kernel.hostCred, s2.kernel.vfs.root, '/prog', ['/prog'], null);
      const a64 = loaded.image.descriptor.arm64!;
      assert.equal(cacheRecords(a64.cache!).length, savedRecords, 'restored all records into SAB');
      assert.equal(a64.modules!.size, savedRecords, 'parallel-precompiled all prefix records into modules map');

      const r2 = await run(s2.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 });
      assert.equal(r2.code, 7, r2.stderr);
      assert.equal(cacheRecords(a64.cache!).length, savedRecords, 'no new translations published');
      assert.equal(compiledInWorker.length, 0, 'worker did not need to compile any record');
    } finally {
      await s2.service.shutdown();
    }
    // No new records added => no redundant write on session 2 shutdown.
    assert.equal(store.puts.length, 1);
  });

  it('auto-invalidates when core.wasm digest changes or ELF bytes change, and recovers from corrupted entries', async () => {
    const store = new MemoryArm64Store();
    const origCore = new Uint8Array(readFileSync(CORE_PATH));
    const altCore = withCustomWasmSection(origCore, 'crypto-v2');

    // Populate with original core.wasm.
    const s1 = makeKernel({ arm64: { cache: store } });
    try {
      s1.kernel.writeFile('/prog', bigElf, 0o755);
      assert.equal((await run(s1.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 })).code, 7);
    } finally {
      await s1.service.shutdown();
    }
    const key1 = store.puts[0].key;
    assert.equal(store.data.size, 1);

    // Session with modified core.wasm (simulating w248-arm64-crypto): must miss old key and write a new key.
    const s2 = makeKernel({ arm64: { cache: store }, loadArm64Core: async () => altCore });
    try {
      s2.kernel.writeFile('/prog', bigElf, 0o755);
      assert.equal((await run(s2.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 })).code, 7);
    } finally {
      await s2.service.shutdown();
    }
    assert.equal(store.data.size, 2, 'different core.wasm produced a distinct key');
    const key2 = store.puts[1].key;
    assert.notEqual(key2, key1);

    // Session with modified ELF bytes (exit code 7 -> 9): must miss old key and exit 9.
    const modElf = multiRecordElf(40, 9);
    const s3 = makeKernel({ arm64: { cache: store } });
    try {
      s3.kernel.writeFile('/prog', modElf, 0o755);
      assert.equal((await run(s3.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 })).code, 9);
    } finally {
      await s3.service.shutdown();
    }
    assert.equal(store.data.size, 3, 'modified ELF produced a distinct key');

    // Corrupt entry for key1 in store: next session must reject, delete key1, run cleanly and re-save valid bytes.
    const corrupted = store.data.get(key1)!.slice();
    corrupted[corrupted.byteLength - 8] ^= 0xff;
    store.data.set(key1, corrupted);
    const s4 = makeKernel({ arm64: { cache: store } });
    try {
      s4.kernel.writeFile('/prog', bigElf, 0o755);
      assert.equal((await run(s4.kernel, { path: '/prog', argv: ['/prog'], timeoutMs: 20000 })).code, 7);
    } finally {
      await s4.service.shutdown();
    }
    assert.ok(store.deletes.includes(key1), 'corrupted entry was deleted');
    assert.ok(s4.logs.some((l) => l.includes('corrupt or mismatched')), `expected warn log, got ${s4.logs.join('\n')}`);
    assert.ok(store.data.has(key1), 'valid entry re-persisted after recovery');
  });

  it('evicts idle AArch64 image SABs when exceeding memoryMaxBytes', async () => {
    const cap = 512 << 10; // fits 2 initial 256 KiB SABs
    const { kernel, service } = makeKernel({ arm64: { memoryMaxBytes: cap } });
    try {
      const caches: SharedArrayBuffer[] = [];
      for (let i = 0; i < 4; i++) {
        const elf = multiRecordElf(4, i);
        const p = `/p${i}`;
        kernel.writeFile(p, elf, 0o755);
        assert.equal((await run(kernel, { path: p, argv: [p], timeoutMs: 20000 })).code, i);
        const loaded = await kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, p, [p], null);
        caches.push(loaded.image.descriptor.arm64!.cache!);
        assert.ok(kernel.loader.arm64MemoryBytes() <= cap, `step ${i}: ${kernel.loader.arm64MemoryBytes()} > ${cap}`);
      }
      // p0 was evicted as LRU, so reloading p0 creates a fresh SAB while p3 stayed cached.
      const p3Again = await kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/p3', ['/p3'], null);
      assert.equal(p3Again.image.descriptor.arm64!.cache, caches[3], 'most-recently-used image stayed in cache');
      const p0Again = await kernel.loader.load(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/p0', ['/p0'], null);
      assert.notEqual(p0Again.image.descriptor.arm64!.cache, caches[0], 'oldest idle image was evicted');
    } finally {
      await service.shutdown();
    }
  });

  it('dynamically linked Alpine bash skips unused ld.so SAB and hits persisted cache across sessions', {
    skip: existsSync(join(ALPINE, 'bin', 'bash')) ? false : 'demo/apps/arm64/alpine is not fetched',
  }, async () => {
    const store = new MemoryArm64Store();
    const loopCmd = ['/a64/bin/bash', '-c', 's=0; for ((i=0;i<1000;i++)); do s=$((s+i)); done; echo $s'];
    const echoCmd = ['/a64/bin/bash', '-c', 'echo ok'];

    // First verify short dynamic command (`bash -c 'echo ok'`) skips persistence and ld.so creates no extra SAB.
    const sShort = makeKernel({ arm64: { cache: store } });
    try {
      installTree(sShort.kernel, join(ALPINE, 'lib'), '/lib');
      installTree(sShort.kernel, join(ALPINE, 'usr', 'lib'), '/usr/lib');
      sShort.kernel.mkdirp('/a64/bin');
      installFile(sShort.kernel, join(ALPINE, 'bin', 'bash'), '/a64/bin/bash');
      const r = await run(sShort.kernel, { path: echoCmd[0], argv: echoCmd, timeoutMs: 30000 });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, 'ok\n');
      // Only 1 SAB tracked (for the bash+ld.so pair), NOT a second unused 256 KiB SAB for ld.so.
      const loaded = await sShort.kernel.loader.load(sShort.kernel.hostCtx, sShort.kernel.hostCred, sShort.kernel.vfs.root, echoCmd[0], echoCmd, null);
      assert.equal(sShort.kernel.loader.arm64MemoryBytes(), loaded.image.descriptor.arm64!.cache!.byteLength);
    } finally {
      await sShort.service.shutdown();
    }
    assert.equal(store.gets.length, 1, 'ld.so alone must not query persistent cache');
    assert.equal(store.puts.length, 0, 'short bash echo must not persist');

    // Session 1: bash 1000-iter loop persists ~197 records.
    const s1 = makeKernel({ arm64: { cache: store } });
    let savedCount = 0;
    try {
      installTree(s1.kernel, join(ALPINE, 'lib'), '/lib');
      installTree(s1.kernel, join(ALPINE, 'usr', 'lib'), '/usr/lib');
      s1.kernel.mkdirp('/a64/bin');
      installFile(s1.kernel, join(ALPINE, 'bin', 'bash'), '/a64/bin/bash');
      const r1 = await run(s1.kernel, { path: loopCmd[0], argv: loopCmd, timeoutMs: 60000 });
      assert.equal(r1.code, 0, r1.stderr);
      assert.equal(r1.stdout, '499500\n');
      const loaded = await s1.kernel.loader.load(s1.kernel.hostCtx, s1.kernel.hostCred, s1.kernel.vfs.root, loopCmd[0], loopCmd, null);
      savedCount = cacheRecords(loaded.image.descriptor.arm64!.cache!).length;
      assert.ok(savedCount >= 100, `expected >= 100 bash records, got ${savedCount}`);
    } finally {
      await s1.service.shutdown();
    }
    assert.equal(store.puts.length, 1);

    // Session 2: fresh Kernel restores bash+ld.so cache and precompiles all records before worker runs.
    const s2 = makeKernel({ arm64: { cache: store } });
    try {
      installTree(s2.kernel, join(ALPINE, 'lib'), '/lib');
      installTree(s2.kernel, join(ALPINE, 'usr', 'lib'), '/usr/lib');
      s2.kernel.mkdirp('/a64/bin');
      installFile(s2.kernel, join(ALPINE, 'bin', 'bash'), '/a64/bin/bash');
      const compiledInWorker = watchCompiled(s2.kernel);
      const before = await s2.kernel.loader.load(s2.kernel.hostCtx, s2.kernel.hostCred, s2.kernel.vfs.root, loopCmd[0], loopCmd, null);
      assert.equal(cacheRecords(before.image.descriptor.arm64!.cache!).length, savedCount, 'all records restored into SAB');
      assert.equal(before.image.descriptor.arm64!.modules!.size, savedCount, 'all prefix records precompiled before first exec');
      const r2 = await run(s2.kernel, { path: loopCmd[0], argv: loopCmd, timeoutMs: 60000 });
      assert.equal(r2.code, 0, r2.stderr);
      assert.equal(r2.stdout, '499500\n');
      // bash hashes with AT_RANDOM so 0–few extra cold buckets may compile; >95% of records must hit precompiled modules.
      assert.ok(compiledInWorker.length <= Math.ceil(savedCount * 0.05), `too many worker compiles: ${compiledInWorker.length} of ${savedCount}`);
    } finally {
      await s2.service.shutdown();
    }
  });
});
