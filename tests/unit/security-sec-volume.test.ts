// Regression tests for kernel security review K15 (volume half) and K17 (src/kernel/fs/volume.ts).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { indexedDbVolumeStore } from '../../src/api/volume-store.ts';
import { S_IFCHR } from '../../src/shared/abi.ts';
import { isVolumeStore, portStore, serveStore, type VolumeStore } from '../../src/shared/volume-store.ts';
import { MemNode, MemSymlink } from '../../src/kernel/fs/memfs.ts';
import { mountVolume, type Volume, type VolumeTimers } from '../../src/kernel/fs/volume.ts';
import { createKernel, hostDirVolumeStore, type Kernel } from '../../src/node/index.ts';

class MemoryStore implements VolumeStore {
  readonly blobs = new Map<string, Blob>();
  async list(): Promise<string[]> {
    return [...this.blobs.keys()];
  }
  async get(name: string): Promise<Blob | null> {
    return this.blobs.get(name) ?? null;
  }
  async put(name: string, data: Blob): Promise<void> {
    this.blobs.set(name, new Blob([await data.arrayBuffer()]));
  }
  async putIf(name: string, data: Blob, expected: Blob | null): Promise<boolean> {
    const next = new Blob([await data.arrayBuffer()]);
    const want = expected === null ? null : new Uint8Array(await expected.arrayBuffer());
    for (;;) {
      const cur = this.blobs.get(name);
      if (want === null) {
        if (cur !== undefined) return false;
        this.blobs.set(name, next);
        return true;
      }
      if (cur === undefined || cur.size !== want.byteLength) return false;
      const curBytes = new Uint8Array(await cur.arrayBuffer());
      if (this.blobs.get(name) !== cur) continue;
      if (!curBytes.every((b, i) => b === want[i])) return false;
      this.blobs.set(name, next);
      return true;
    }
  }
  async delete(names: string[]): Promise<void> {
    for (const n of names) this.blobs.delete(n);
  }
  layers(): string[] {
    return [...this.blobs.keys()].filter((n) => n.startsWith('layer-')).sort();
  }
  async manifest(): Promise<{ gen: number; writer: string; layers: { name: string }[] }> {
    return JSON.parse(await this.blobs.get('manifest')!.text());
  }
}

class FakeTimers implements VolumeTimers {
  t = 0;
  now(): number {
    return this.t;
  }
  set(): unknown {
    return 1;
  }
  clear(): void {}
}

const kernels: Kernel[] = [];
const volumes: Volume[] = [];
const temps: string[] = [];
const ports: MessagePort[] = [];
let keySeq = 0;
const nextKey = (): string => `sec-vol-${++keySeq}`;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-sec-vol-'));
  temps.push(dir);
  return dir;
}

function makeChannel(): [MessagePort, MessagePort] {
  const ch = new MessageChannel();
  ports.push(ch.port1, ch.port2);
  return [ch.port1, ch.port2];
}

function makeKernel(): Kernel {
  const k = createKernel({ log: () => {}, workerPool: 0 });
  kernels.push(k);
  return k;
}

async function mountVol(k: Kernel, store: VolumeStore, key = nextKey()): Promise<Volume> {
  k.mkdirp('/vol');
  const v = await mountVolume(k, '/vol', store, { key, compress: false }, new FakeTimers());
  volumes.push(v);
  return v;
}

afterEach(async () => {
  for (const v of volumes.splice(0)) await v.close();
  for (const k of kernels.splice(0)) k.stop();
  for (const p of ports.splice(0)) p.close();
  for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('K15: volume commit index check and failure cleanup', () => {
  it('checks the layer index before calling store.put(): a bad entry stores no layer on retries', async () => {
    for (const kind of ['bad-rdev', 'long-symlink'] as const) {
      const inner = new MemoryStore();
      let layerPuts = 0;
      const store: VolumeStore = {
        list: () => inner.list(),
        get: (n) => inner.get(n),
        delete: (ns) => inner.delete(ns),
        put: (n, d) => {
          if (n.startsWith('layer-')) layerPuts++;
          return inner.put(n, d);
        },
      };
      const k = makeKernel();
      const v = await mountVol(k, store);
      k.writeFile('/vol/ok.txt', 'ok\n');
      await v.flush();
      assert.equal(inner.layers().length, 1);
      layerPuts = 0;

      k.writeFile('/vol/payload.bin', new Uint8Array(64 << 10));
      const bad = kind === 'bad-rdev' ? new MemNode(v.fs, S_IFCHR | 0o644, -1) : new MemSymlink(v.fs, 'a'.repeat(5000));
      v.fs.root.entries.set('bad', bad);
      v.fs.onChange?.(v.fs.root);

      const expected = kind === 'bad-rdev' ? /bad device number of bad/ : /bad target of bad/;
      await assert.rejects(v.flush(), expected);
      await assert.rejects(v.flush(), expected);
      assert.equal(layerPuts, 0, `${kind}: no layer must be put into the store`);
      assert.equal(inner.layers().length, 1, `${kind}: store keeps only the committed layer`);

      // Remove the bad node and verify the volume recovers cleanly.
      v.fs.root.entries.delete('bad');
      v.fs.onChange?.(v.fs.root);
      await v.flush();
      assert.equal(v.status().error, null);
    }
  });

  it('deletes the stored layer when commit fails after put(layer), across retries', async () => {
    for (const mode of ['get-throws', 'corrupt-readback', 'manifest-quota'] as const) {
      const inner = new MemoryStore();
      let armed = false;
      const store: VolumeStore = {
        list: () => inner.list(),
        delete: (ns) => inner.delete(ns),
        get: async (n) => {
          if (armed && n.startsWith('layer-')) {
            if (mode === 'get-throws') throw new Error('readback failed');
            if (mode === 'corrupt-readback') return new Blob(['corrupt bytes']);
          }
          return inner.get(n);
        },
        put: async (n, d) => {
          if (armed && mode === 'manifest-quota' && n === 'manifest') {
            throw new DOMException('quota exceeded', 'QuotaExceededError');
          }
          return inner.put(n, d);
        },
      };
      const k = makeKernel();
      const v = await mountVol(k, store);
      k.writeFile('/vol/base.txt', 'base\n');
      await v.flush();
      const baseLayers = inner.layers();
      assert.equal(baseLayers.length, 1);

      k.writeFile('/vol/new.bin', new Uint8Array(64 << 10));
      armed = true;
      for (let i = 0; i < 3; i++) {
        await assert.rejects(v.flush());
        assert.deepEqual(inner.layers(), baseLayers, `${mode} retry ${i + 1}: failed commit must not leak its layer`);
      }
      armed = false;
      await v.flush();
      assert.equal(v.status().error, null);
      assert.deepEqual(inner.layers(), (await inner.manifest()).layers.map((l) => l.name).sort());
    }
  });

  it('keeps the stored layer if put(manifest) failed after the store already saved the manifest (lost reply)', async () => {
    const inner = new MemoryStore();
    let loseReply = false;
    const store: VolumeStore = {
      list: () => inner.list(),
      get: (n) => inner.get(n),
      delete: (ns) => inner.delete(ns),
      put: async (n, d) => {
        await inner.put(n, d);
        if (loseReply && n === 'manifest') throw new Error('reply lost');
      },
    };
    const k = makeKernel();
    const v = await mountVol(k, store);
    k.writeFile('/vol/a.txt', 'a\n');
    await v.flush();
    k.writeFile('/vol/b.txt', 'b\n');
    loseReply = true;
    await assert.rejects(v.flush(), /reply lost/);
    loseReply = false;

    // The manifest in the store already moved to gen 2; its layer must NOT have been deleted.
    const m = await inner.manifest();
    assert.equal(m.gen, 2);
    for (const l of m.layers) assert.ok(inner.blobs.has(l.name), `${l.name} must remain in the store`);
    // A fresh kernel must mount the store cleanly right now (simulating a crash right after the lost reply).
    const k2 = makeKernel();
    const v2 = await mountVol(k2, inner);
    assert.equal(new TextDecoder().decode(await k2.readFile('/vol/b.txt')), 'b\n');
    await v2.close();
  });
});

/** Minimal strict IndexedDB mock: serializes readwrite transactions and throws TransactionInactiveError after microtask yield. */
function makeFakeIndexedDB() {
  const dbs = new Map<string, Map<string, Map<string, unknown>>>();
  const queues = new Map<string, Promise<void>>();
  const enqueue = (dbName: string, fn: () => void): void => {
    const prev = queues.get(dbName) ?? Promise.resolve();
    const next = prev.then(() => new Promise<void>((resolve) => queueMicrotask(() => { fn(); resolve(); })));
    queues.set(dbName, next);
  };
  const indexedDB = {
    open(name: string) {
      const req: Record<string, unknown> = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        let stores = dbs.get(name);
        const created = !stores;
        if (!stores) dbs.set(name, (stores = new Map()));
        const db = {
          createObjectStore(table: string) {
            if (!stores!.has(table)) stores!.set(table, new Map());
          },
          transaction(table: string, mode: string) {
            const map = stores!.get(table)!;
            let active = false;
            const tx: Record<string, unknown> = { oncomplete: null, onabort: null, error: null };
            const ops: (() => void)[] = [];
            const store = {
              get(key: string) {
                const r: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                ops.push(() => {
                  r.result = map.get(key);
                  (r.onsuccess as (() => void) | null)?.();
                });
                return r;
              },
              getAllKeys() {
                const r: Record<string, unknown> = { result: undefined, onsuccess: null, onerror: null };
                ops.push(() => {
                  r.result = [...map.keys()];
                  (r.onsuccess as (() => void) | null)?.();
                });
                return r;
              },
              put(val: unknown, key: string) {
                if (mode !== 'readwrite') throw new DOMException('readonly', 'ReadOnlyError');
                const runPut = () => {
                  if (!active) throw new DOMException('transaction inactive', 'TransactionInactiveError');
                  map.set(key, val);
                };
                if (active) runPut();
                else ops.push(runPut);
                return {};
              },
              delete(key: string) {
                if (mode !== 'readwrite') throw new DOMException('readonly', 'ReadOnlyError');
                ops.push(() => map.delete(key));
                return {};
              },
            };
            tx.objectStore = () => store;
            enqueue(name, () => {
              active = true;
              try {
                for (let i = 0; i < ops.length; i++) ops[i]();
              } catch (err) {
                active = false;
                tx.error = err;
                (tx.onabort as (() => void) | null)?.();
                return;
              }
              active = false;
              (tx.oncomplete as (() => void) | null)?.();
            });
            return tx;
          },
          close() {},
        };
        req.result = db;
        if (created) (req.onupgradeneeded as (() => void) | null)?.();
        (req.onsuccess as (() => void) | null)?.();
      });
      return req;
    },
  };
  return { indexedDB, dbs };
}

describe('K17: concurrent volume store writers (no mount-time sweep, conditional putIf)', () => {
  it('mount does not delete an unlisted layer belonging to another writer\'s in-flight commit', async () => {
    for (const kind of ['memory', 'hostdir'] as const) {
      const dir = kind === 'hostdir' ? makeTempDir() : null;
      const base: VolumeStore = kind === 'memory' ? new MemoryStore() : hostDirVolumeStore(dir!);
      let gate: Promise<void> | null = null;
      const reached = Promise.withResolvers<void>();
      const storeA: VolumeStore = {
        list: () => base.list(),
        put: (n, d) => base.put(n, d),
        putIf: (n, d, exp) => base.putIf!(n, d, exp),
        delete: (ns) => base.delete(ns),
        get: async (n) => {
          if (n === 'manifest' && gate) {
            reached.resolve();
            await gate;
          }
          return base.get(n);
        },
      };
      const kA = makeKernel();
      const kB = makeKernel();
      const kC = makeKernel();
      const vA = await mountVol(kA, storeA);
      kA.writeFile('/vol/one.txt', 'first\n');
      await vA.flush();

      // A begins gen 2 (which merges gen 1): pauses in checkWriter() after its new layer is in the store.
      kA.writeFile('/vol/two.txt', 'second\n');
      const release = Promise.withResolvers<void>();
      gate = release.promise;
      const committing = vA.flush();
      try {
        await reached.promise;
        const layersInFlight = (await base.list()).filter((n) => n.startsWith('layer-'));
        assert.equal(layersInFlight.length, 2, `${kind}: both old and in-flight layers exist`);

        // B mounts the same store while A's commit is in flight: must NOT delete A's new layer.
        const vB = await mountVol(kB, kind === 'memory' ? base : hostDirVolumeStore(dir!));
        assert.deepEqual((await base.list()).filter((n) => n.startsWith('layer-')).sort(), layersInFlight.sort(), `${kind}: mount kept A's in-flight layer`);

        gate = null;
        release.resolve();
        await committing;
        await vA.close();
        await vB.close();
      } finally {
        gate = null;
        release.resolve();
        await committing.catch(() => {});
      }

      // A later mount sees the store intact with both files.
      const vC = await mountVol(kC, kind === 'memory' ? base : hostDirVolumeStore(dir!));
      assert.equal(new TextDecoder().decode(await kC.readFile('/vol/one.txt')), 'first\n');
      assert.equal(new TextDecoder().decode(await kC.readFile('/vol/two.txt')), 'second\n');
      await vC.close();
    }
  });

  it('atomic putIf rejects a racing writer between checkWriter() and manifest write: no silent data loss', async () => {
    for (const mode of ['memory', 'hostdir', 'port', 'empty-store'] as const) {
      const dir = mode === 'hostdir' ? makeTempDir() : null;
      const base: VolumeStore = mode === 'hostdir' ? hostDirVolumeStore(dir!) : new MemoryStore();
      let gate: Promise<void> | null = null;
      const reached = Promise.withResolvers<void>();
      const wrapGate = (s: VolumeStore): VolumeStore => ({
        list: () => s.list(),
        get: (n) => s.get(n),
        put: (n, d) => s.put(n, d),
        delete: (ns) => s.delete(ns),
        putIf: async (n, d, exp) => {
          if (n === 'manifest' && gate) {
            reached.resolve();
            await gate;
          }
          return s.putIf!(n, d, exp);
        },
      });
      const makeStore = (gated: boolean): VolumeStore => {
        const s = mode === 'hostdir' ? hostDirVolumeStore(dir!) : base;
        const w = gated ? wrapGate(s) : s;
        if (mode !== 'port') return w;
        const [p1, p2] = makeChannel();
        serveStore(w, p1, () => p1.close());
        return portStore(p2);
      };

      const kA = makeKernel();
      const kB = makeKernel();
      const kC = makeKernel();
      const storeA = makeStore(true);
      const vA = await mountVol(kA, storeA);
      if (mode !== 'empty-store') {
        kA.writeFile('/vol/base.txt', 'base\n');
        await vA.flush();
      }
      const vB = await mountVol(kB, makeStore(false));

      kA.writeFile('/vol/a.txt', 'from-a\n');
      kB.writeFile('/vol/b.txt', 'from-b\n');
      const release = Promise.withResolvers<void>();
      gate = release.promise;
      const aCommit = vA.flush();
      try {
        await reached.promise; // A passed checkWriter() and is paused right before putIf('manifest').

        // B commits cleanly while A is paused.
        await vB.flush();
        const wantGen = mode === 'empty-store' ? 1 : 2;
        const mAfterB = JSON.parse(await (await base.get('manifest'))!.text());
        assert.equal(mAfterB.gen, wantGen, `${mode}: B advanced manifest`);

        // A resumes: its putIf must see the mismatch, reject with EBUSY, stop writing, and remove its own layer.
        gate = null;
        release.resolve();
        await assert.rejects(aCommit, /EBUSY:.*another box writes the store/);
        assert.match(vA.status().error ?? '', /another box writes the store/);
        assert.equal(vA.status().pending, true);
        await assert.rejects(vA.flush(), /EBUSY:.*another box writes the store/);

        await vB.close();
        await vA.close();

        // Store must still hold B's manifest and B's data, with no stray layers left behind.
        const mFinal = JSON.parse(await (await base.get('manifest'))!.text());
        assert.deepEqual(mFinal, mAfterB, `${mode}: A did not overwrite B's manifest`);
        const listed = (await base.list()).sort();
        assert.deepEqual(listed, ['manifest', ...mFinal.layers.map((l: { name: string }) => l.name)].sort(), `${mode}: store is tidy`);
      } finally {
        gate = null;
        release.resolve();
        await aCommit.catch(() => {});
      }

      const vC = await mountVol(kC, mode === 'hostdir' ? hostDirVolumeStore(dir!) : base);
      assert.equal(new TextDecoder().decode(await kC.readFile('/vol/b.txt')), 'from-b\n');
      await assert.rejects(kC.readFile('/vol/a.txt'));
      await vC.close();
    }
  });

  it('hostDirVolumeStore.putIf serializes concurrent callers cleanly and leaves no dotfiles behind', async () => {
    const dir = makeTempDir();
    const store = hostDirVolumeStore(dir);

    // 10 concurrent create attempts (expected = null): exactly one succeeds.
    const creates = await Promise.all(
      Array.from({ length: 10 }, (_, i) => hostDirVolumeStore(dir).putIf!('manifest', new Blob([`v-${i}`]), null)),
    );
    assert.equal(creates.filter(Boolean).length, 1, 'exactly one create wins');
    const won = await (await store.get('manifest'))!.text();
    assert.match(won, /^v-\d$/);
    assert.deepEqual(fs.readdirSync(dir), ['manifest'], 'no .put-* or .lock-* dotfiles left behind');

    // 10 concurrent CAS updates from `won`: exactly one succeeds.
    const expected = new Blob([won]);
    const updates = await Promise.all(
      Array.from({ length: 10 }, (_, i) => hostDirVolumeStore(dir).putIf!('manifest', new Blob([`next-${i}`]), expected)),
    );
    assert.equal(updates.filter(Boolean).length, 1, 'exactly one update wins');
    assert.match(await (await store.get('manifest'))!.text(), /^next-\d$/);
    assert.deepEqual(fs.readdirSync(dir), ['manifest'], 'no dotfiles left behind after updates');

    // Mismatched expected on nonexistent dir does not even create the directory.
    const empty = path.join(makeTempDir(), 'absent');
    assert.equal(await hostDirVolumeStore(empty).putIf!('manifest', new Blob(['x']), new Blob(['y'])), false);
    assert.equal(fs.existsSync(empty), false);

    // Invalid names rejected with EINVAL.
    await assert.rejects(store.putIf!('../escape', new Blob(['x']), null), /EINVAL/);

    // Un-gated concurrent volume commits on the same hostDirVolumeStore: exactly one wins, store stays mountable and tidy.
    const volDir = makeTempDir();
    const k1 = makeKernel();
    const k2 = makeKernel();
    const k3 = makeKernel();
    const v1 = await mountVol(k1, hostDirVolumeStore(volDir));
    k1.writeFile('/vol/base.txt', 'base\n');
    await v1.flush();
    const v2 = await mountVol(k2, hostDirVolumeStore(volDir));
    k1.writeFile('/vol/from1.txt', '1\n');
    k2.writeFile('/vol/from2.txt', '2\n');
    const [r1, r2] = await Promise.all([
      v1.flush().then(() => 'ok', (e: Error) => e.message),
      v2.flush().then(() => 'ok', (e: Error) => e.message),
    ]);
    assert.equal([r1, r2].filter((r) => r === 'ok').length, 1, `expected 1 winner, got [${r1}, ${r2}]`);
    assert.match([r1, r2].find((r) => r !== 'ok')!, /EBUSY:.*another box writes the store/);
    await v1.close();
    await v2.close();
    const v3 = await mountVol(k3, hostDirVolumeStore(volDir));
    const winnerFile = r1 === 'ok' ? '/vol/from1.txt' : '/vol/from2.txt';
    assert.equal(new TextDecoder().decode(await k3.readFile(winnerFile)), r1 === 'ok' ? '1\n' : '2\n');
    await v3.close();
  });

  it('reclaims crash orphans on the next CAS commit without touching them on read-only mount', async () => {
    const store = new MemoryStore();
    const k1 = makeKernel();
    const v1 = await mountVol(k1, store);
    k1.writeFile('/vol/a.txt', 'a\n');
    await v1.flush();
    await v1.close();

    // Plant a crash orphan layer.
    const orphan = 'layer-deadbeefdeadbeefdeadbeefdeadbeef';
    await store.put(orphan, new Blob(['orphan']));

    // Read-only mount must NOT delete the orphan.
    const k2 = makeKernel();
    const v2 = await mountVol(k2, store);
    assert.ok(store.blobs.has(orphan), 'mount leaves orphan untouched');
    await v2.close();

    // Next CAS commit reclaims the orphan.
    const k3 = makeKernel();
    const v3 = await mountVol(k3, store);
    k3.writeFile('/vol/b.txt', 'b\n');
    await v3.flush();
    assert.equal(store.blobs.has(orphan), false, 'CAS commit reclaimed the pre-CAS orphan');
    assert.deepEqual((await store.list()).sort(), ['manifest', ...(await store.manifest()).layers.map((l) => l.name)].sort());
    await v3.close();
  });

  it('indexedDbVolumeStore.putIf runs atomically in one readwrite transaction and upgrades legacy Blobs', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const prev = g.indexedDB;
    const { indexedDB, dbs } = makeFakeIndexedDB();
    g.indexedDB = indexedDB;
    try {
      const store = indexedDbVolumeStore('k17-idb');
      // Create: null -> v1 succeeds, second null -> v2 fails.
      assert.equal(await store.putIf!('manifest', new Blob(['{"gen":1}']), null), true);
      assert.equal(await store.putIf!('manifest', new Blob(['{"gen":9}']), null), false);
      assert.equal(await (await store.get('manifest'))!.text(), '{"gen":1}');
      // Stored as ArrayBuffer so future putIf compares synchronously inside one transaction.
      assert.ok(dbs.get('k17-idb')!.get('blobs')!.get('manifest') instanceof ArrayBuffer);

      // Concurrent CAS from gen 1: exactly one wins.
      const exp1 = new Blob(['{"gen":1}']);
      const res = await Promise.all([
        store.putIf!('manifest', new Blob(['{"gen":2,"w":"a"}']), exp1),
        store.putIf!('manifest', new Blob(['{"gen":2,"w":"b"}']), exp1),
      ]);
      assert.equal(res.filter(Boolean).length, 1);

      // Legacy Blob entry (written before putIf): mismatch returns false; concurrent match upgrades to ArrayBuffer with one winner.
      await store.put('manifest', new Blob(['{"gen":5}']));
      assert.ok(dbs.get('k17-idb')!.get('blobs')!.get('manifest') instanceof Blob);
      assert.equal(await store.putIf!('manifest', new Blob(['{"gen":6}']), new Blob(['{"gen":4}'])), false);
      assert.equal(await store.putIf!('manifest', new Blob(['{"gen":6}']), null), false);
      const legacyRace = await Promise.all([
        store.putIf!('manifest', new Blob(['{"gen":6,"w":"a"}']), new Blob(['{"gen":5}'])),
        store.putIf!('manifest', new Blob(['{"gen":6,"w":"b"}']), new Blob(['{"gen":5}'])),
      ]);
      assert.equal(legacyRace.filter(Boolean).length, 1, 'exactly one winner upgrading legacy Blob');
      assert.ok(dbs.get('k17-idb')!.get('blobs')!.get('manifest') instanceof ArrayBuffer);
    } finally {
      if (prev === undefined) delete g.indexedDB;
      else g.indexedDB = prev;
    }
  });

  it('serveStore/portStore carries putIf, rejects untrusted bad args, and falls back for 4-method stores without putIf', async () => {
    // isVolumeStore accepts 4-method stores, stores with putIf, and rejects non-function putIf.
    const inner = new MemoryStore();
    assert.equal(isVolumeStore(inner), true);
    assert.equal(isVolumeStore({ list: () => [], get: () => null, put: () => {}, delete: () => {} }), true);
    assert.equal(isVolumeStore({ list: () => [], get: () => null, put: () => {}, delete: () => {}, putIf: 123 }), false);

    // Valid putIf over MessagePort.
    const [p1, p2] = makeChannel();
    serveStore(inner, p1, () => p1.close());
    const remote = portStore(p2);
    assert.equal(await remote.putIf!('manifest', new Blob(['one']), null), true);
    assert.equal(await remote.putIf!('manifest', new Blob(['two']), null), false);
    assert.equal(await remote.putIf!('manifest', new Blob(['two']), new Blob(['one'])), true);
    assert.equal(await (await remote.get('manifest'))!.text(), 'two');
    remote.close();

    // Untrusted bad args for putIf over raw MessagePort are rejected with TypeError.
    const [r1, r2] = makeChannel();
    serveStore(inner, r1, () => r1.close());
    const replies = new Map<number, { error?: { name: string } }>();
    r2.onmessage = (ev: MessageEvent) => replies.set(ev.data.id, ev.data);
    r2.postMessage({ id: 1, op: 'putIf', args: ['manifest', 'not-a-blob', null] });
    r2.postMessage({ id: 2, op: 'putIf', args: ['manifest', new Blob(['x']), 'not-a-blob'] });
    r2.postMessage({ id: 3, op: 'putIf', args: ['manifest', new Blob(['x'])] }); // missing expected (undefined)
    for (let i = 0; i < 200 && replies.size < 3; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual([replies.get(1)?.error?.name, replies.get(2)?.error?.name, replies.get(3)?.error?.name], ['TypeError', 'TypeError', 'TypeError']);

    // Custom 4-method store (no putIf) served over MessagePort: Volume falls back cleanly to put().
    const backing = new MemoryStore();
    const fourMethod: VolumeStore = {
      list: () => backing.list(),
      get: (n) => backing.get(n),
      put: (n, d) => backing.put(n, d),
      delete: (ns) => backing.delete(ns),
    };
    const [f1, f2] = makeChannel();
    serveStore(fourMethod, f1, () => f1.close());
    const remoteFour = portStore(f2);
    const k = makeKernel();
    const v = await mountVol(k, remoteFour);
    k.writeFile('/vol/x.txt', 'ok\n');
    await v.flush();
    k.writeFile('/vol/y.txt', 'ok2\n');
    await v.flush();
    assert.equal(v.status().gen, 2);
    assert.equal(v.status().error, null);
    await v.close();
    remoteFour.close();
  });

  it('lost reply on putIf keeps the committed layer and recovers cleanly on the next commit', async () => {
    const inner = new MemoryStore();
    let loseReply = false;
    const store: VolumeStore = {
      list: () => inner.list(),
      get: (n) => inner.get(n),
      put: (n, d) => inner.put(n, d),
      delete: (ns) => inner.delete(ns),
      putIf: async (n, d, exp) => {
        const ok = await inner.putIf(n, d, exp);
        if (loseReply && n === 'manifest') throw new Error('cas reply lost');
        return ok;
      },
    };
    const k = makeKernel();
    const v = await mountVol(k, store);
    k.writeFile('/vol/a.txt', 'a\n');
    await v.flush();
    k.writeFile('/vol/b.txt', 'b\n');
    loseReply = true;
    await assert.rejects(v.flush(), /cas reply lost/);
    loseReply = false;

    const m2 = await inner.manifest();
    assert.equal(m2.gen, 2);
    for (const l of m2.layers) assert.ok(inner.blobs.has(l.name), 'gen 2 layer preserved after lost reply');

    // Next commit detects its own gen 2 manifest, CASes gen 2 -> gen 3, and cleans up the old gen 2 layer.
    k.writeFile('/vol/c.txt', 'c\n');
    await v.flush();
    assert.equal(v.status().gen, 3);
    assert.equal(v.status().error, null);
    assert.deepEqual((await inner.list()).sort(), ['manifest', ...(await inner.manifest()).layers.map((l) => l.name)].sort());
    await v.close();
  });

  it('stops with EBUSY if another writer wins CAS and sweeps our layer before read-back', async () => {
    const inner = new MemoryStore();
    let gate: Promise<void> | null = null;
    const reached = Promise.withResolvers<void>();
    const storeA: VolumeStore = {
      list: () => inner.list(),
      put: (n, d) => inner.put(n, d),
      putIf: (n, d, exp) => inner.putIf(n, d, exp),
      delete: (ns) => inner.delete(ns),
      get: async (n) => {
        if (n.startsWith('layer-') && gate) {
          reached.resolve();
          await gate;
        }
        return inner.get(n);
      },
    };
    const kA = makeKernel();
    const kB = makeKernel();
    const vA = await mountVol(kA, storeA);
    kA.writeFile('/vol/base.txt', 'base\n');
    await vA.flush();
    const vB = await mountVol(kB, inner);

    kA.writeFile('/vol/a.txt', 'a\n');
    kB.writeFile('/vol/b.txt', 'b\n');
    const release = Promise.withResolvers<void>();
    gate = release.promise;
    const aCommit = vA.flush();
    try {
      await reached.promise; // A put its layer and is paused right before reading it back.

      // B commits: its pre-CAS list() includes A's layer, so B's post-CAS sweep deletes it.
      await vB.flush();
      assert.equal(inner.layers().length, 1);

      gate = null;
      release.resolve();
      await assert.rejects(aCommit, /EBUSY:.*another box writes the store/);
      assert.match(vA.status().error ?? '', /another box writes the store/);
      await vB.close();
      await vA.close();
    } finally {
      gate = null;
      release.resolve();
      await aCommit.catch(() => {});
    }
  });
});
