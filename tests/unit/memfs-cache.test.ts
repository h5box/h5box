// Unit tests for MemFs image content caching (LRU eviction, guards, 0/Infinity, COW buffer sharing).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Libraries } from '../../src/kernel/dl.ts';
import { DEFAULT_IMAGE_CACHE_BYTES, MemFile, MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import type { Lease } from '../../src/kernel/lease.ts';
import { rootCred, type Process } from '../../src/kernel/task.ts';
import { O_RDONLY } from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';

const host: FsHost = {
  openDevice: () => { throw new KError(E.NXIO); },
  openFifo: () => { throw new KError(E.NXIO); },
};

const cred = rootCred();

function pattern(seed: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = seed | 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

function addLazy(fs: MemFs, name: string, bytes: Uint8Array, onLoad?: () => void): MemFile {
  const f = fs.root.create(name, 0o644, cred) as MemFile;
  f.setLazy(bytes.byteLength, () => {
    onLoad?.();
    return bytes.slice();
  });
  return f;
}

describe('MemFs image cache', () => {
  it('defaults DEFAULT_IMAGE_CACHE_BYTES to 64 MiB', () => {
    assert.equal(DEFAULT_IMAGE_CACHE_BYTES, 64 * 1024 * 1024);
  });

  it('evicts least recently used idle image files past cacheLimit and reloads byte-identical data', async () => {
    const fs = new MemFs(host, 'rootfs');
    fs.cacheLimit = 25_000;
    const loads = { a: 0, b: 0, c: 0, d: 0 };
    const data = {
      a: pattern(1, 10_000),
      b: pattern(2, 10_000),
      c: pattern(3, 10_000),
      d: pattern(4, 10_000),
    };
    const a = addLazy(fs, 'a', data.a, () => loads.a++);
    const b = addLazy(fs, 'b', data.b, () => loads.b++);
    const c = addLazy(fs, 'c', data.c, () => loads.c++);
    const d = addLazy(fs, 'd', data.d, () => loads.d++);

    await a.load();
    await b.load();
    assert.equal(fs.cachedBytes, 20_000);
    assert.deepEqual([a.isLoaded, b.isLoaded], [true, true]);

    // Opening `a` refreshes its recency, so `b` is now the oldest.
    const fa = a.open(O_RDONLY);
    fa.ref();
    fa.unref();

    // Loading `c` pushes cachedBytes to 30_000 > 25_000 -> `b` is evicted, `a` and `c` stay.
    await c.load();
    assert.equal(fs.cachedBytes, 20_000);
    assert.deepEqual([a.isLoaded, b.isLoaded, c.isLoaded], [true, false, true]);

    // Loading `d` evicts `a`, leaving `c` and `d`.
    await d.load();
    assert.equal(fs.cachedBytes, 20_000);
    assert.deepEqual([a.isLoaded, b.isLoaded, c.isLoaded, d.isLoaded], [false, false, true, true]);

    // Re-reading dropped files reloads them with byte-identical contents.
    const aAgain = await a.readAsync(0, a.size);
    assert.deepEqual(aAgain, data.a);
    assert.equal(loads.a, 2);
    const bAgain = await b.readAsync(0, b.size);
    assert.deepEqual(bAgain, data.b);
    assert.equal(loads.b, 2);
    assert.ok(fs.cachedBytes <= fs.cacheLimit);
  });

  it('never drops modified, open, leased, loading, or unlinked files', async () => {
    const fs = new MemFs(host, 'rootfs');
    fs.cacheLimit = 15_000;
    const mod = addLazy(fs, 'mod', pattern(10, 10_000));
    const opened = addLazy(fs, 'opened', pattern(11, 10_000));
    const leased = addLazy(fs, 'leased', pattern(12, 10_000));
    const extra = addLazy(fs, 'extra', pattern(13, 10_000));
    const gone = addLazy(fs, 'gone', pattern(14, 10_000));

    // Modified file: copy-up clears cachedBytes immediately and prevents drop.
    await mod.load();
    assert.equal(fs.cachedBytes, 10_000);
    mod.write(0, new Uint8Array([0xde, 0xad]));
    assert.equal(fs.cachedBytes, 0);
    assert.equal(mod.drop(), false);

    // Open file: protected while opens > 0; evicted once released when over limit.
    await opened.load();
    const h = opened.open(O_RDONLY);
    h.ref();
    assert.equal(opened.drop(), false);

    // Leased file: protected by leases !== null even independently of opens.
    await leased.load();
    leased.leases = [{} as Lease];
    assert.equal(leased.drop(), false);

    // Unlinked file: drops out of cachedBytes and cannot be dropped.
    await gone.load();
    const beforeUnlink = fs.cachedBytes;
    fs.root.unlink('gone');
    assert.equal(fs.cachedBytes, beforeUnlink - 10_000);
    assert.equal(gone.drop(), false);

    // Loading `extra` exceeds cacheLimit, yet neither `mod`, `opened`, nor `leased` is dropped.
    await extra.load();
    assert.deepEqual([mod.isLoaded, opened.isLoaded, leased.isLoaded, extra.isLoaded], [true, true, true, true]);
    assert.equal(mod.read(0, 2)[0], 0xde);
    assert.equal(mod.read(0, 2)[1], 0xad);

    // Closing `opened` triggers trimCache(): `extra` or `opened` is dropped (bringing cachedBytes down), `leased` stays.
    h.unref();
    assert.equal(leased.isLoaded, true);
    assert.ok(!opened.isLoaded || !extra.isLoaded);

    // Clearing the lease lets `leased` drop.
    leased.leases = null;
    assert.equal(leased.drop(), true);
    assert.equal(leased.isLoaded, false);

    // In-flight async load cannot be dropped while loading.
    const gate = Promise.withResolvers<Uint8Array>();
    const slow = fs.root.create('slow', 0o644, cred) as MemFile;
    slow.setLazy(10_000, () => gate.promise);
    const p = slow.load();
    assert.equal(slow.drop(), false);
    gate.resolve(pattern(15, 10_000));
    await p;
    assert.equal(slow.isLoaded, true);
  });

  it('honours cacheLimit = 0 (drops on close) and cacheLimit = Infinity (keeps all)', async () => {
    const zero = new MemFs(host, 'rootfs');
    zero.cacheLimit = 0;
    let loads = 0;
    const raw = pattern(20, 8192);
    const f = addLazy(zero, 'z', raw, () => loads++);

    await f.load();
    const handle = f.open(O_RDONLY);
    handle.ref();
    assert.equal(f.isLoaded, true);
    assert.equal(zero.cachedBytes, 8192);
    assert.deepEqual(f.read(0, f.size), raw);
    handle.unref();
    assert.equal(f.isLoaded, false);
    assert.equal(zero.cachedBytes, 0);

    // Second open reloads identical bytes and drops again on close.
    await f.load();
    const h2 = f.open(O_RDONLY);
    h2.ref();
    assert.deepEqual(f.read(0, f.size), raw);
    assert.equal(loads, 2);
    h2.unref();
    assert.equal(f.isLoaded, false);
    assert.equal(zero.cachedBytes, 0);

    // Infinity keeps every loaded file.
    const inf = new MemFs(host, 'rootfs');
    inf.cacheLimit = Infinity;
    const files = Array.from({ length: 6 }, (_, i) => addLazy(inf, `f${i}`, pattern(30 + i, 16_384)));
    for (const x of files) await x.load();
    assert.equal(inf.cachedBytes, 6 * 16_384);
    assert.ok(files.every((x) => x.isLoaded));
  });

  it('shares a single buffer via shareContents() with copy-on-write across writes, truncates, and snapshot unshare/thaw', async () => {
    const fs = new MemFs(host, 'rootfs');
    const orig = pattern(42, 4096);
    const f = addLazy(fs, 'lib.so', orig);
    await f.load();

    const shared = f.shareContents();
    assert.equal(shared.buffer, f.contents().buffer, 'no copy when sharing');

    // Snapshot freeze + unshare must NOT unfreeze a buffer shared with long-lived holders.
    const snap = f.freeze();
    f.unshare();
    f.write(0, new Uint8Array([0xff, 0xee, 0xdd, 0xcc]));
    assert.deepEqual(shared, orig, 'write copied before mutating');
    assert.notEqual(shared.buffer, f.contents().buffer);

    // Restoring a snapshot buffer that was also shared, then unsharing it, still copies before write.
    const f2 = fs.root.create('lib2.so', 0o644, cred) as MemFile;
    f2.setContents(orig.slice());
    const shared2 = f2.shareContents();
    const snap2 = f2.freeze();
    f2.write(0, new Uint8Array([1, 2, 3, 4]));
    f2.thaw(snap2);
    f2.unshare();
    f2.write(0, new Uint8Array([9, 8, 7, 6]));
    assert.deepEqual(shared2, orig, 'thaw + unshare still preserves shared COW buffer');

    // Truncating to 0 or smaller must not zero bytes in the shared view.
    const f3 = fs.root.create('lib3.so', 0o644, cred) as MemFile;
    f3.setContents(orig.slice());
    const shared3 = f3.shareContents();
    f3.truncate(16);
    assert.deepEqual(shared3, orig);
    const f4 = fs.root.create('lib4.so', 0o644, cred) as MemFile;
    f4.setContents(orig.slice());
    const shared4 = f4.shareContents();
    f4.truncate(0);
    assert.deepEqual(shared4, orig);
    assert.equal(snap.size, 4096);
  });

  it('coalesces concurrent cold dlopen on MemFile and keeps metadata and accounting consistent', async () => {
    const makeProc = (pid: number): Process => ({ pid, state: 'running', image: { path: '/bin/test' } }) as unknown as Process;
    const makeLibs = (limit = 1024 * 1024) => {
      const heldBytes = new Map<Process, number>();
      const libs = new Libraries({
        log: () => {},
        settle: () => {},
        yieldMacrotask: () => new Promise((r) => setTimeout(r, 0)),
        account: (proc, bytes, check) => {
          const next = (heldBytes.get(proc) ?? 0) + bytes;
          if (check && next > limit) throw new KError(E.NOMEM);
          heldBytes.set(proc, next);
        },
      });
      const byId = (libs as unknown as { byId: Map<number, { modCount: number; bytes: Uint8Array }> }).byId;
      return { libs, heldBytes, byId };
    };

    // 1. Two processes concurrently dlopen an unloaded MemFile (even with cacheLimit = 0):
    // loader runs once, one Content id is shared, and both processes are billed once.
    {
      const fs = new MemFs(host, 'rootfs');
      fs.cacheLimit = 0;
      let loads = 0;
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('cold.so', 0o644, cred) as MemFile;
      f.setLazy(8, () => {
        loads++;
        return gate.promise;
      });
      const { libs, heldBytes, byId } = makeLibs();
      const p1 = makeProc(1);
      const p2 = makeProc(2);
      const o1 = libs.open(p1, f);
      const o2 = libs.open(p2, f);
      gate.resolve(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
      const [r1, r2] = await Promise.all([o1, o2]);
      assert.deepEqual(r1, [1, 8]);
      assert.deepEqual(r2, [1, 8]);
      assert.equal(byId.size, 1);
      assert.equal(loads, 1);
      assert.equal(heldBytes.get(p1), 8);
      assert.equal(heldBytes.get(p2), 8);
      assert.equal(f.isLoaded, false);
    }

    // 2. Two concurrent dlopen calls from the same process bill that process only once.
    {
      const fs = new MemFs(host, 'rootfs');
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('sameproc.so', 0o644, cred) as MemFile;
      f.setLazy(8, () => gate.promise);
      const { libs, heldBytes, byId } = makeLibs();
      const p = makeProc(3);
      const o1 = libs.open(p, f);
      const o2 = libs.open(p, f);
      gate.resolve(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
      const [r1, r2] = await Promise.all([o1, o2]);
      assert.deepEqual(r1, [1, 8]);
      assert.deepEqual(r2, [1, 8]);
      assert.equal(byId.size, 1);
      assert.equal(heldBytes.get(p), 8);
    }

    // 3. Same-length setContents() during pending load() snapshots post-await modCount so next open hits cache.
    {
      const fs = new MemFs(host, 'rootfs');
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('replaced.so', 0o644, cred) as MemFile;
      f.setLazy(8, () => gate.promise);
      const { libs, byId } = makeLibs();
      const p1 = makeProc(4);
      const p2 = makeProc(5);
      const o1 = libs.open(p1, f);
      f.setContents(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 9]));
      gate.resolve(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
      const r1 = await o1;
      const r2 = await libs.open(p2, f);
      assert.deepEqual(r1, [1, 8]);
      assert.deepEqual(r2, [1, 8]);
      assert.equal(byId.size, 1);
      const c1 = byId.get(1)!;
      assert.equal(c1.modCount, f.modCount);
      assert.equal(c1.bytes[7], 9);
    }

    // 4. Size-growing setContents() during pending load() re-accounts or fails cleanly with ENOMEM,
    // and process exit during load() fails with EINTR without leaking accounting.
    {
      const fs = new MemFs(host, 'rootfs');
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('grow.so', 0o644, cred) as MemFile;
      f.setLazy(8, () => gate.promise);
      const { libs, heldBytes, byId } = makeLibs(12);
      const p1 = makeProc(6);
      const o1 = libs.open(p1, f);
      f.setContents(new Uint8Array(16));
      gate.resolve(new Uint8Array(8));
      await assert.rejects(o1, (err: unknown) => err instanceof KError && err.errno === E.NOMEM);
      assert.equal(heldBytes.get(p1), 0);
      assert.equal(byId.size, 0);

      // Process exits during load(): EINTR and full refund.
      const gate2 = Promise.withResolvers<Uint8Array>();
      const f2 = fs.root.create('exit.so', 0o644, cred) as MemFile;
      f2.setLazy(8, () => gate2.promise);
      const p2 = makeProc(7);
      const o2 = libs.open(p2, f2);
      (p2 as { state: string }).state = 'exited';
      gate2.resolve(new Uint8Array(8));
      await assert.rejects(o2, (err: unknown) => err instanceof KError && err.errno === E.INTR);
      assert.equal(heldBytes.get(p2), 0);
      assert.equal(byId.size, 0);
    }
  });

  it('handles concurrent truncate(0), setContents, unlink, and rename during pending load() without stale data or cachedBytes drift', async () => {
    const fs = new MemFs(host, 'rootfs');
    fs.cacheLimit = 20_000;

    // 1. Concurrent truncate(0) during pending load(): stale image bytes are discarded and cachedBytes stays 0.
    {
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('trunc', 0o644, cred) as MemFile;
      f.setLazy(4096, () => gate.promise);
      const p = f.load();
      f.truncate(0);
      gate.resolve(pattern(50, 4096));
      await p;
      assert.equal(f.isLoaded, true);
      assert.equal(f.size, 0);
      assert.equal(f.read(0, 16).byteLength, 0);
      assert.equal(fs.cachedBytes, 0);
      assert.equal(f.drop(), false);
    }

    // 2. Concurrent setContents() during pending load(): new contents survive and cachedBytes stays 0.
    {
      const gate = Promise.withResolvers<Uint8Array>();
      const f = fs.root.create('setc', 0o644, cred) as MemFile;
      f.setLazy(4096, () => gate.promise);
      const p = f.load();
      const fresh = pattern(51, 1024);
      f.setContents(fresh.slice());
      gate.resolve(pattern(52, 4096));
      await p;
      assert.equal(f.isLoaded, true);
      assert.equal(f.size, 1024);
      assert.equal(Buffer.compare(f.read(0, 1024), fresh), 0);
      assert.equal(fs.cachedBytes, 0);
      assert.equal(f.drop(), false);
    }

    // 3. Concurrent unlink() during pending load(): loaded bytes stay readable for open callers,
    // but unlinked inode is not added to cachedBytes or LRU and cannot be dropped.
    {
      const gate = Promise.withResolvers<Uint8Array>();
      const raw = pattern(53, 8192);
      const f = fs.root.create('unlinked', 0o644, cred) as MemFile;
      f.setLazy(raw.byteLength, () => gate.promise);
      const p = f.load();
      fs.root.unlink('unlinked');
      gate.resolve(raw.slice());
      await p;
      assert.equal(f.nlink, 0);
      assert.equal(f.isLoaded, true);
      assert.equal(Buffer.compare(f.read(0, f.size), raw), 0);
      assert.equal(fs.cachedBytes, 0);
      assert.equal(f.drop(), false);
    }

    // 4. Concurrent rename() overwriting a loading victim vs moving a loading file.
    {
      const victimGate = Promise.withResolvers<Uint8Array>();
      const victimRaw = pattern(54, 8192);
      const victim = fs.root.create('victim', 0o644, cred) as MemFile;
      victim.setLazy(victimRaw.byteLength, () => victimGate.promise);

      const movedGate = Promise.withResolvers<Uint8Array>();
      const movedRaw = pattern(55, 8192);
      let movedLoads = 0;
      const moved = fs.root.create('moved-src', 0o644, cred) as MemFile;
      moved.setLazy(movedRaw.byteLength, () => {
        movedLoads++;
        return movedLoads === 1 ? movedGate.promise : movedRaw.slice();
      });

      const pVictim = victim.load();
      const pMoved = moved.load();
      fs.root.rename('moved-src', fs.root, 'victim', 0);

      victimGate.resolve(victimRaw.slice());
      movedGate.resolve(movedRaw.slice());
      await Promise.all([pVictim, pMoved]);

      assert.equal(victim.nlink, 0);
      assert.equal(victim.isLoaded, true);
      assert.equal(Buffer.compare(victim.read(0, victim.size), victimRaw), 0);
      assert.equal(victim.drop(), false);

      assert.equal(moved.nlink, 1);
      assert.equal(moved.isLoaded, true);
      assert.equal(Buffer.compare(moved.read(0, moved.size), movedRaw), 0);
      assert.equal(fs.cachedBytes, movedRaw.byteLength);

      // Moved file remains evictable by LRU and reloads byte-identically.
      const filler1 = addLazy(fs, 'fill1', pattern(56, 10_000));
      const filler2 = addLazy(fs, 'fill2', pattern(57, 10_000));
      await filler1.load();
      await filler2.load();
      assert.equal(moved.isLoaded, false);
      assert.ok(fs.cachedBytes <= fs.cacheLimit);
      assert.equal(Buffer.compare(await moved.readAsync(0, moved.size), movedRaw), 0);
      assert.equal(movedLoads, 2);
    }

    // 5. markSource() turning an already-loaded file reclaimable adds it to LRU and allows eviction.
    {
      const fs2 = new MemFs(host, 'rootfs');
      fs2.cacheLimit = 0;
      const raw = pattern(58, 4096);
      const f = fs2.root.create('promoted', 0o644, cred) as MemFile;
      f.setContents(raw.slice());
      assert.equal(fs2.cachedBytes, 0);
      f.markSource(() => raw.slice());
      assert.equal(fs2.cachedBytes, 4096);
      fs2.trimCache();
      assert.equal(f.isLoaded, false);
      assert.equal(fs2.cachedBytes, 0);
    }
  });
});
