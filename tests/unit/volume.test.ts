// Volumes (src/kernel/fs/volume.ts, docs/volumes.md) against a model: random
// changes to a volume, committed again and again; after each commit, the store
// mounted in a fresh kernel must give exactly the tree the volume has. Then
// commits cut short at each step, references instead of copies, the merge,
// one writer, damaged stores, the first mount's copy and what is charged, and
// when commits happen.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { BlobSource, decodeHeader, openImage } from '../../src/kernel/fs/image.ts';
import { takeStorageWork } from '../../src/kernel/fs/extfs.ts';
import type { Inode } from '../../src/kernel/fs/inode.ts';
import { MemDir, MemFile, MemSymlink } from '../../src/kernel/fs/memfs.ts';
import { mountVolume, type Volume, type VolumeOptions, type VolumeTimers } from '../../src/kernel/fs/volume.ts';
import { KernelService } from '../../src/kernel/service.ts';
import { hostDirVolumeStore } from '../../src/node/volume-store.ts';
import { createKernel, mountImage, type Kernel } from '../../src/node/index.ts';
import { portStore, serveStore, type LocalVolume, type VolumeStore } from '../../src/shared/volume-store.ts';
import { H5Box } from '../../src/api/h5box.ts';
import { serializeError, WorkerLink } from '../../src/api/link.ts';
import { E, restarting, type KError } from '../../src/shared/errno.ts';
import { buildImage } from '../../tools/mkimage.mjs';
import { fakeDirHandle } from '../integration/dir-handle.ts';

let seed = 1;
const random = (): number => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)];
const bytes = (n: number, tag: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 31 + tag) & 0xff);
const noise = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (random() * 256) | 0;
  return out;
};
const text = (data: Uint8Array): string => new TextDecoder().decode(data);

/** A store in memory (tests only): the Blobs as put. */
class MemoryStore implements VolumeStore {
  readonly blobs: Map<string, Blob>;
  constructor(blobs = new Map<string, Blob>()) {
    this.blobs = blobs;
  }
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
  clone(): MemoryStore {
    return new MemoryStore(new Map(this.blobs));
  }
  async manifest(): Promise<{ version: number; gen: number; writer: string; layers: { name: string; sha256: string; size: number; stored: number }[] }> {
    return JSON.parse(await this.blobs.get('manifest')!.text());
  }
}

/** Records the calls once armed: call `at` fails, and with `cut` every call after it too (the power went). */
class FaultyStore implements VolumeStore {
  calls: string[] = [];
  armed = false;
  readonly inner: VolumeStore;
  readonly at: number;
  readonly cut: boolean;
  constructor(inner: VolumeStore, at = 0, cut = false) {
    this.inner = inner;
    this.at = at;
    this.cut = cut;
  }
  private step(what: string): void {
    if (!this.armed) return;
    this.calls.push(what);
    const n = this.calls.length;
    if (n === this.at || (this.cut && n > this.at)) throw new Error(`store call ${n} (${what}) failed`);
  }
  async list() {
    this.step('list');
    return this.inner.list();
  }
  async get(name: string) {
    this.step(`get ${name.replace(/-.*/, '')}`);
    return this.inner.get(name);
  }
  async put(name: string, data: Blob) {
    this.step(`put ${name.replace(/-.*/, '')}`);
    return this.inner.put(name, data);
  }
  async putIf(name: string, data: Blob, expected: Blob | null) {
    this.step(`putIf ${name.replace(/-.*/, '')}`);
    return this.inner.putIf!(name, data, expected);
  }
  async delete(names: string[]) {
    this.step('delete');
    return this.inner.delete(names);
  }
}

/** Time that moves only when told to. */
class FakeTimers implements VolumeTimers {
  t = 0;
  private queue: { at: number; fn: () => void; id: number }[] = [];
  private ids = 0;
  now(): number {
    return this.t;
  }
  set(fn: () => void, ms: number): unknown {
    const id = ++this.ids;
    this.queue.push({ at: this.t + ms, fn, id });
    return id;
  }
  clear(handle: unknown): void {
    this.queue = this.queue.filter((q) => q.id !== handle);
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.queue.filter((q) => q.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.queue.splice(this.queue.indexOf(next), 1);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}

/** No process runs in these kernels: no workers are started for them. */
const quiet = { log: () => {}, workerPool: 0 };
const kernels: Kernel[] = [];
const volumes: Volume[] = [];
const kernel = (opts: Parameters<typeof createKernel>[0] = {}): Kernel => {
  const k = createKernel({ ...quiet, ...opts });
  kernels.push(k);
  return k;
};
let keys = 0;
const key = (): string => `test-${++keys}`;
async function mount(k: Kernel, store: VolumeStore, options: Partial<VolumeOptions> = {}, timers: VolumeTimers = new FakeTimers(), at = '/vol'): Promise<Volume> {
  k.mkdirp(at);
  const v = await mountVolume(k, at, store, { key: key(), compress: false, ...options }, timers);
  volumes.push(v);
  return v;
}

afterEach(async () => {
  for (const v of volumes.splice(0)) await v.close();
  for (const k of kernels.splice(0)) k.stop();
});

/** Everything a volume keeps, by path: hard-linked files share a group number. */
async function listing(root: MemDir): Promise<string[]> {
  const out: string[] = [`/ ${root.mode.toString(8)} ${root.uid}:${root.gid} m${root.mtime} n${root.nlink}`];
  const groups = new Map<Inode, number>();
  const walk = async (dir: MemDir, at: string): Promise<void> => {
    for (const [name, inode] of [...dir.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const p = `${at}/${name}`;
      let line = `${p} ${inode.mode.toString(8)} ${inode.uid}:${inode.gid} m${inode.mtime} n${inode.nlink}`;
      if (inode instanceof MemFile) {
        let h = 0;
        for (const b of await inode.readAsync(0, inode.size)) h = (h * 33 + b) >>> 0;
        if (inode.nlink > 1) {
          if (!groups.has(inode)) groups.set(inode, groups.size);
          line += ` g${groups.get(inode)}`;
        }
        line += ` ${inode.size}:${h}`;
      } else if (inode instanceof MemSymlink) line += ` -> ${inode.target}`;
      out.push(line);
      if (inode instanceof MemDir) await walk(inode, p);
    }
  };
  await walk(root, '');
  return out;
}

/**
 * The store, mounted in a fresh kernel, has `expected` (which that mount does not change: it commits
 * nothing); `also` looks further. Returns the layers it found.
 */
async function check(store: VolumeStore, expected: string[], label: string, also?: (v: Volume) => Promise<void>): Promise<string[]> {
  const k = createKernel(quiet);
  try {
    k.mkdirp('/vol');
    const v = await mountVolume(k, '/vol', store, { key: key() }, new FakeTimers());
    try {
      assert.deepEqual(await listing(v.fs.root), expected, label);
      assert.equal(v.status().pending, false, label);
      await also?.(v);
      return v.layerNames();
    } finally {
      await v.close();
    }
  } finally {
    k.stop();
  }
}

/** Only the manifest and the layers it names are stored. */
async function tidy(store: MemoryStore, label: string): Promise<void> {
  assert.deepEqual((await store.list()).sort(), ['manifest', ...(await store.manifest()).layers.map((l) => l.name)].sort(), label);
}

/** Random changes under /vol through the VFS, as programs make them. */
async function change(k: Kernel, steps: number): Promise<void> {
  const vfs = k.vfs;
  const ctx = k.hostCtx;
  const cred = k.hostCred;
  const root = vfs.root;
  const all = (): { files: string[]; dirs: string[]; links: string[] } => {
    const files: string[] = [];
    const dirs: string[] = ['/vol'];
    const links: string[] = [];
    const walk = (dir: MemDir, at: string): void => {
      for (const [name, inode] of dir.entries) {
        const p = `${at}/${name}`;
        if (inode instanceof MemDir) {
          dirs.push(p);
          walk(inode, p);
        } else if (inode instanceof MemFile) files.push(p);
        else links.push(p);
      }
    };
    walk(vfs.resolveInode(ctx, root, '/vol', true, null) as MemDir, '/vol');
    return { files, dirs, links };
  };
  let n = 0;
  const fresh = (): string => `n${seed % 1000}_${n++}`;
  const isEmpty = (d: string): boolean => (vfs.resolveInode(ctx, root, d, true, null) as MemDir).entries.size === 0;
  for (let i = 0; i < steps; i++) {
    const { files, dirs, links } = all();
    const inner = dirs.slice(1);
    const dir = pick(dirs);
    const into = (name: string): string => `${dir}/${name}`;
    const op = Math.floor(random() * 21);
    try {
      if (op === 0) k.writeFile(into(fresh()), random() < 0.1 ? noise(300_000) : bytes(Math.floor(random() * 3000), i));
      else if (op === 1 && files.length) {
        const f = await vfs.open(ctx, cred, root, pick(files), A.O_WRONLY | A.O_APPEND, 0, null);
        f.ref();
        await f.write(null, bytes(1 + Math.floor(random() * 500), i));
        f.unref();
      } else if (op === 2 && files.length) {
        const f = await vfs.open(ctx, cred, root, pick(files), A.O_RDWR, 0, null);
        f.ref();
        await f.pwriteAsync(bytes(10, i), Math.floor(random() * 100));
        f.unref();
      } else if (op === 3 && files.length) await vfs.truncate(vfs.resolveInode(ctx, root, pick(files), true, null), cred, Math.floor(random() * 200));
      else if (op === 4 && files.length) vfs.unlink(ctx, cred, root, pick(files), null);
      else if (op === 5) vfs.mkdir(ctx, cred, root, into(fresh()), 0o755, null);
      else if (op === 6 && inner.length) {
        const d = pick(inner);
        if (isEmpty(d)) vfs.rmdir(ctx, cred, root, d, null);
      } else if (op === 7 && files.length + links.length) {
        // Into another directory at times, over an existing file at times.
        const to = random() < 0.3 && files.length ? into(pick(files).split('/').pop()!) : into(fresh());
        vfs.rename(ctx, cred, root, pick([...files, ...links]), root, to, 0, null);
      } else if (op === 8) vfs.chmod(vfs.resolveInode(ctx, root, pick([...files, ...dirs]), true, null), cred, 0o600 + Math.floor(random() * 0o177), null);
      else if (op === 9 && files.length) vfs.chown(vfs.resolveInode(ctx, root, pick(files), true, null), cred, 1000, 1000 + (i % 3), null);
      else if (op === 10) vfs.utimes(vfs.resolveInode(ctx, root, pick([...files, ...dirs]), true, null), cred, 1e12, 1.2e12 + i, 0, 0, null);
      else if (op === 11 && files.length) vfs.link(ctx, cred, root, pick(files), root, into(fresh()), true, null);
      else if (op === 12) k.symlink(pick(['a', '../x', '/usr/lib']), into(fresh()));
      else if (op === 13 && inner.length) {
        // A whole directory, elsewhere.
        const d = pick(inner);
        if (!dir.startsWith(`${d}/`) && dir !== d) vfs.rename(ctx, cred, root, d, root, into(fresh()), 0, null);
      } else if (op === 14 && inner.length > 1) {
        // A directory over an empty one.
        const [d, over] = [pick(inner), pick(inner)];
        if (d !== over && !over.startsWith(`${d}/`)) vfs.rename(ctx, cred, root, d, root, over, 0, null);
      } else if (op === 15 && files.length) {
        // A file becomes a directory.
        const f = pick(files);
        vfs.unlink(ctx, cred, root, f, null);
        vfs.mkdir(ctx, cred, root, f, 0o750, null);
        k.writeFile(`${f}/inside`, bytes(100, i));
      } else if (op === 16 && inner.length) {
        // A directory becomes a file.
        const d = pick(inner);
        if (isEmpty(d)) {
          vfs.rmdir(ctx, cred, root, d, null);
          k.writeFile(d, bytes(50, i));
        }
      } else if (op === 17 && files.length > 1) vfs.rename(ctx, cred, root, pick(files), root, pick(files), A.RENAME_EXCHANGE, null);
      else if (op === 18 && files.length) {
        // Anywhere in it, past its end at times (a hole before what is written).
        const f = await vfs.open(ctx, cred, root, pick(files), A.O_RDWR, 0, null);
        f.ref();
        await f.pwriteAsync(noise(1 + Math.floor(random() * 5000)), Math.floor(random() * (f.inode!.size + 100_000)));
        f.unref();
      } else if (op === 19 && files.length) {
        const f = vfs.resolveInode(ctx, root, pick(files), true, null);
        await vfs.truncate(f, cred, Math.floor(random() * (f.size * 1.5 + 70_000)));
      } else if (op === 20 && files.length) await k.readFile(pick(files));
    } catch (err) {
      // EEXIST, ENOTEMPTY and the like: the model only cares about what happened.
      if (!(err as { errno?: number }).errno) throw err;
    }
  }
}

/** An image with a few files under /vol (one large, two names of one), for the first mount's copy. */
const base = buildImage({
  mtime: 1_700_000_000_000,
  entries: [
    { path: '/vol/big.bin', data: bytes(300_000, 7) },
    { path: '/vol/a.txt', data: 'alpha\n' },
    { path: '/vol/sub/b.txt', data: 'beta\n', mode: 0o600 },
    { path: '/vol/sub/b2.txt', type: 'link', target: '/vol/sub/b.txt' },
    { path: '/vol/sub/sh', type: 'symlink', target: '../a.txt' },
    { path: '/vol/empty', type: 'dir' },
  ],
}).image;

async function imaged(opts: Parameters<typeof createKernel>[0] = {}): Promise<Kernel> {
  const k = kernel(opts);
  await mountImage(k, base);
  return k;
}

const file = (v: Volume, p: string): MemFile => v.kernel.vfs.resolveInode(v.kernel.hostCtx, v.kernel.vfs.root, p, false, null) as MemFile;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 500 && !what(); i++) await wait(10);
  assert.ok(what(), label);
}

describe('volumes', () => {
  it('give back exactly the tree after every commit, over many random changes, merges among them', async () => {
    for (const s of [11, 12, 13]) {
      seed = s;
      const store = new MemoryStore();
      // With little room in memory (fsBytes) for one: what is stored goes and comes back as the files are used.
      const k = await imaged(s === 12 ? { limits: { fsBytes: 384 << 10 } } : {});
      const v = await mount(k, store, { compress: s === 13 });
      const merges = { newest: 0, whole: 0 };
      let away = 0;
      for (let round = 0; round < (s === 11 ? 30 : 12); round++) {
        await change(k, 25);
        if (round % 3 === 2) {
          // Changes while a commit is under way go in the next one.
          const committing = v.flush();
          await change(k, 15);
          await committing;
        }
        const before = store.blobs.has('manifest') ? await store.manifest() : { layers: [] };
        if (round === 20) {
          // Mostly garbage: the commit after the next one writes the whole tree.
          k.writeFile('/vol/garbage', new Uint8Array(40 << 20));
          await v.flush();
          k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/vol/garbage', null);
          await v.flush();
        }
        await v.flush();
        const after = await store.manifest();
        if (after.layers.length === 1 && before.layers.length > 1) merges.whole++;
        else if (after.layers.length <= before.layers.length) merges.newest++;
        await check(store, await listing(v.fs.root), `seed ${s}, round ${round}`);
        await tidy(store, `seed ${s}, round ${round}`);
        if (v.fs.heldBytes < v.fs.usedBytes) away++;
      }
      if (s === 11) assert.ok(merges.newest >= 5 && merges.whole >= 1, JSON.stringify(merges));
      if (s === 12) assert.ok(away > 0 && k.limits.fsUsed <= 384 << 10, `${away} rounds with contents away, ${k.limits.fsUsed} bytes held`);
    }
  });

  it('cut short at any step of a commit or a merge: the store has the last commit made, and what it left goes at the next commit', async () => {
    for (const kind of ['commit', 'merge', 'whole'] as const) {
      // A volume with something in it: for the merge, a small layer on top, which the next commit merges into its
      // own; for the whole tree, most of what is stored garbage.
      seed = 77;
      const ready = new MemoryStore();
      let readyTree: string[];
      let layers: string[];
      {
        const k = await imaged();
        const v = await mount(k, ready);
        await change(k, 30);
        k.writeFile('/vol/large', noise(4 << 20));
        await v.flush();
        if (kind === 'merge') {
          k.writeFile('/vol/small', 'small\n');
          await v.flush();
        } else if (kind === 'whole') {
          k.writeFile('/vol/garbage', noise(20 << 20));
          await v.flush();
          k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/vol/garbage', null);
          await v.flush();
        }
        layers = v.layerNames();
        assert.equal(layers.length, kind === 'commit' ? 1 : 2);
        readyTree = await listing(v.fs.root);
      }
      const merged: string[] = { commit: [], merge: layers.slice(1), whole: layers }[kind];
      const steps = ['put layer', 'get layer', 'get manifest', 'list', 'putIf manifest', ...(merged.length ? ['delete'] : [])];
      for (const cut of [false, true]) {
        for (let at = 1; at <= steps.length; at++) {
          seed = 78;
          const label = `${kind}, ${cut ? 'power gone' : 'failure'} at ${steps[at - 1]}`;
          const inner = ready.clone();
          const faulty = new FaultyStore(inner, at, cut);
          const k = kernel();
          const v = await mount(k, faulty);
          assert.deepEqual(await listing(v.fs.root), readyTree, label);
          await change(k, 20);
          k.writeFile('/vol/last', 'last\n');
          const changed = await listing(v.fs.root);
          faulty.armed = true;
          const committed = await v.flush().then(
            () => true,
            () => false,
          );
          // Step 4 (`list`) is best-effort orphan discovery: a single failure there still commits via putIf; a power cut
          // (`cut`) fails putIf at step 5 too. Step 6 (`delete`) comes after the commit: its failure is only logged.
          const shouldCommit = at === 6 || (!cut && at === 4);
          assert.equal(committed, shouldCommit, label);
          const expectedCalls = committed
            ? steps
            : [
                ...steps.slice(0, cut && at === 4 ? 5 : at),
                ...(at >= 4 ? ['get manifest'] : []),
                ...(at > 1 && !(cut && at >= 4) ? ['delete'] : []),
              ];
          assert.deepEqual(faulty.calls, expectedCalls, label);
          if (!committed) {
            assert.equal(v.status().pending, true, label);
            assert.match(v.status().error ?? '', /commit failed: store call/, label);
          } else {
            // The layers below those merged are as they were.
            assert.deepEqual((await inner.manifest()).layers.slice(0, -1).map((l) => l.name), layers.filter((n) => !merged.includes(n)), label);
          }
          // What a cut-short commit left: on power cut (`cut`), the new layer once put; on a single failure, commit cleaned it up (K15); after a failed delete, the layers merged.
          const left = committed ? (at === 6 ? merged.length : 0) : cut && at > 1 ? 1 : 0;
          const extras = async () => (await inner.list()).filter((n) => n !== 'manifest').length - (await inner.manifest()).layers.length;
          assert.equal(await extras(), left, label);
          await check(inner, committed ? changed : readyTree, label);
          // Mount does not sweep unlisted layers (K17); what was left stays until the next commit.
          assert.equal(await extras(), left, `${label}: mount leaves unlisted layers alone`);
          if (left > 0) {
            const k2 = kernel();
            const v2 = await mount(k2, inner);
            k2.writeFile('/vol/after-crash', 'tidy\n');
            await v2.flush();
            await tidy(inner, `${label}: the next commit removed what was left`);
            await v2.close();
          } else {
            await tidy(inner, `${label}: store is tidy`);
          }
          if (!cut && !committed) {
            // Tried again, it commits it all.
            faulty.armed = false;
            await v.flush();
            assert.equal(v.status().error, null, label);
            await check(inner, changed, `${label}, then again`);
          }
        }
      }
    }
  });

  it('writes references for contents already stored: a large file or directory renamed, or a mode changed, costs a small layer', async () => {
    seed = 5;
    const store = new MemoryStore();
    const k = kernel();
    const v = await mount(k, store);
    const big = noise(2_000_000);
    k.writeFile('/vol/big.bin', big);
    for (let i = 0; i < 200; i++) k.writeFile(`/vol/tree/d${i % 10}/f${i}.js`, bytes(5000, i));
    await v.flush();
    assert.ok((await store.manifest()).layers[0].size === 2_000_000 + 200 * 5000);
    const vfs = k.vfs;
    vfs.rename(k.hostCtx, k.hostCred, vfs.root, '/vol/big.bin', vfs.root, '/vol/renamed.bin', 0, null);
    vfs.rename(k.hostCtx, k.hostCred, vfs.root, '/vol/tree', vfs.root, '/vol/moved', 0, null);
    k.chmodPath('/vol/moved/d3/f3.js', 0o600);
    await v.flush();
    const [first, second] = (await store.manifest()).layers;
    assert.equal(second.size, 0, 'no contents written again');
    assert.ok(second.stored < 8000, `the layer is ${second.stored} bytes`);
    // A mode alone: a few entries more, in the small layer on top (merged into the one written), the large one as it was.
    k.chmodPath('/vol/renamed.bin', 0o640);
    await v.flush();
    const layers = (await store.manifest()).layers;
    assert.deepEqual([layers.length, layers[0].name, layers[1].size], [2, first.name, 0]);
    assert.ok(layers[1].stored < second.stored + 400, `the layer is ${layers[1].stored} bytes`);
    await check(store, await listing(v.fs.root), 'remounted', async (again) => {
      assert.deepEqual(await again.kernel.readFile('/vol/renamed.bin'), big);
      assert.equal(file(again, '/vol/renamed.bin').mode & 0o777, 0o640);
    });
  });

  it('hears of every change: what only chmod, utimensat or chown changed is committed', async () => {
    const store = new MemoryStore();
    const k = kernel();
    const v = await mount(k, store);
    k.writeFile('/vol/x', 'x\n');
    await v.flush();
    const inode = () => k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/vol/x', false, null);
    const changes: [string, () => void][] = [
      ['chmod', () => k.chmodPath('/vol/x', 0o600)],
      ['utimensat', () => k.vfs.utimes(inode(), k.hostCred, 1e12, 1e12 + 5000, 0, 0, null)],
      ['chown', () => k.vfs.chown(inode(), k.hostCred, 1000, 1000, null)],
    ];
    for (const [what, change] of changes) {
      const gen = v.status().gen;
      change();
      assert.equal(v.status().pending, true, what);
      await v.flush();
      assert.equal(v.status().gen, gen + 1, what);
    }
    await check(store, await listing(v.fs.root), 'remounted', async (again) => {
      const f = file(again, '/vol/x');
      assert.deepEqual([f.mode & 0o777, f.uid, f.gid, f.mtime], [0o600, 1000, 1000, 1e12 + 5000]);
    });
  });

  it('writes the blocks of a stored file that changed and refers to the rest: a block, two, an append, a truncation, a hole', async () => {
    seed = 31;
    const store = new MemoryStore();
    const k = kernel();
    const v = await mount(k, store);
    const MiB = 1 << 20;
    const block = 64 << 10;
    k.writeFile('/vol/big.bin', noise(4 * MiB));
    k.writeFile('/vol/small', 'small\n');
    await v.flush();
    const stored = async () => (await store.manifest()).layers.reduce((sum, l) => sum + l.size, 0);
    const vfs = k.vfs;
    for (const [label, edit, most] of [
      ['10 bytes in one block', (f: File) => f.pwriteAsync(bytes(10, 1), MiB + 5), block],
      ['10 bytes across two', (f: File) => f.pwriteAsync(bytes(10, 2), 2 * MiB - 3), 2 * block],
      ['100 bytes appended', (f: File) => f.pwriteAsync(bytes(100, 3), 4 * MiB), 100],
      ['truncated within a block', (f: File) => f.truncate(3 * MiB + 1000), 1000],
      ['written past the end', (f: File) => f.pwriteAsync(bytes(10, 4), 5 * MiB), 2 * MiB + 10],
    ] as const) {
      const before = await stored();
      const f = await vfs.open(k.hostCtx, k.hostCred, vfs.root, '/vol/big.bin', A.O_RDWR, 0, null);
      f.ref();
      await edit(f);
      f.unref();
      await v.flush();
      const grew = (await stored()) - before;
      assert.ok(grew > 0 && grew <= most, `${label}: the layers grew by ${grew} bytes`);
      await check(store, await listing(v.fs.root), label);
    }
    // Written whole again: no reference to what it was.
    k.writeFile('/vol/big.bin', bytes(3 * block + 1, 5));
    await v.flush();
    await check(store, await listing(v.fs.root), 'written whole');
    await tidy(store, 'written whole');
  });

  it('mounts a volume of manifest version 1, written before files were in parts, and goes on in version 2', async () => {
    const fixture = JSON.parse(fs.readFileSync(new URL('./volume-v1.json', import.meta.url), 'utf8')) as Record<string, string>;
    const store = new MemoryStore(new Map(Object.entries(fixture).map(([n, data]) => [n, new Blob([Buffer.from(data, 'base64')])])));
    assert.equal((await store.manifest()).version, 1);
    const k = kernel();
    const v = await mount(k, store);
    const read = async (p: string) => text(await k.readFile(`/vol/${p}`));
    assert.deepEqual(await k.readFile('/vol/sub/moved.bin'), bytes(300_000, 7));
    assert.deepEqual([await read('a.txt'), file(v, '/vol/a.txt').mode & 0o777], ['alpha\n', 0o640]);
    assert.deepEqual([await read('sub/b2.txt'), file(v, '/vol/sub/b.txt'), file(v, '/vol/sub/b.txt').nlink], ['beta\n', file(v, '/vol/sub/b2.txt'), 2]);
    assert.deepEqual([k.vfs.resolveInode(k.hostCtx, k.vfs.root, '/vol/sub/sh', false, null).readlink(null), await read('c.txt')], ['../a.txt', 'gamma\n']);
    assert.deepEqual([...v.fs.root.entries.keys()].sort(), ['a.txt', 'c.txt', 'sub']);
    const f = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/vol/sub/moved.bin', A.O_RDWR, 0, null);
    f.ref();
    await f.pwriteAsync(bytes(10, 9), 100_000);
    f.unref();
    await v.flush();
    assert.equal((await store.manifest()).version, 2);
    await check(store, await listing(v.fs.root), 'committed over the layers of version 1');
    await tidy(store, 'committed over the layers of version 1');
  });

  it('merges the newest layers into the one a commit writes, the older ones as they are: few layers; the whole tree once most of it is garbage', async () => {
    seed = 9;
    const store = new MemoryStore();
    const k = kernel();
    const v = await mount(k, store);
    k.writeFile('/vol/base', noise(1 << 20));
    await v.flush();
    const base = (await store.manifest()).layers[0].name;
    let most = 0;
    let merges = 0;
    for (let i = 0; i < 64; i++) {
      k.writeFile(`/vol/d${i % 5}/f${i}`, noise(100 + i * 200));
      if (i % 4 === 3) k.chmodPath(`/vol/d${i % 5}`, 0o700 + (i % 8));
      const before = (await store.manifest()).layers.map((l) => l.name);
      await v.flush();
      const after = (await store.manifest()).layers;
      // The layer written goes over some of those before, as they were.
      assert.deepEqual(after.slice(0, -1).map((l) => l.name), before.slice(0, after.length - 1), `commit ${i}`);
      if (after.length <= before.length) merges++;
      most = Math.max(most, after.length);
      await tidy(store, `commit ${i}`);
    }
    const layers = (await store.manifest()).layers;
    assert.equal(layers[0].name, base, 'the large layer below is never written again');
    assert.ok(most <= 6 && merges >= 32, `at most ${most} layers, ${merges} merges`);
    for (let i = 1; i < layers.length - 1; i++) assert.ok(layers[i].stored > layers[i + 1].stored, 'each layer holds more than the one above');
    await check(store, await listing(v.fs.root), 'after 64 commits');
    // Garbage: 20 MiB written, then removed; the commit after that writes what lives, as one layer.
    k.writeFile('/vol/huge', noise(20 << 20));
    await v.flush();
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/vol/huge', null);
    await v.flush();
    const gen = (await store.manifest()).gen;
    k.writeFile('/vol/after', 'after\n');
    await v.flush();
    const last = await store.manifest();
    assert.deepEqual([last.layers.length, last.gen], [1, gen + 1]);
    assert.ok(last.layers[0].size < (1 << 20) + 450_000, 'only what lives');
    await tidy(store, 'after the garbage went');
    await check(store, await listing(v.fs.root), 'after the garbage went');
  });

  it('has one writer: a second mount of the key is EBUSY; a second writer around the lock finds out at its commit and stops writing', async () => {
    const store = new MemoryStore();
    const k1 = kernel();
    k1.mkdirp('/vol');
    const v1 = await mountVolume(k1, '/vol', store, { key: 'shared', compress: false }, new FakeTimers());
    volumes.push(v1);
    const k2 = kernel();
    k2.mkdirp('/vol');
    await assert.rejects(mountVolume(k2, '/vol', store, { key: 'shared' }, new FakeTimers()), { message: 'EBUSY: volume "shared" is in use by another box' });
    // Around the lock (another key, the same store): both mounted on the empty store.
    const v2 = await mount(k2, store);
    k1.writeFile('/vol/one', '1');
    await v1.flush();
    k2.writeFile('/vol/two', '2');
    await assert.rejects(v2.flush(), /: EBUSY: .*another box writes the store \(its manifest is generation 1, this box last saw none\): this one no longer writes it$/);
    assert.deepEqual([v2.status().pending, v2.status().gen], [true, 0]);
    assert.match(v2.status().error ?? '', /another box writes the store/);
    await assert.rejects(v2.flush(), /another box writes the store/);
    // Still usable in memory; nothing of it is in the store.
    assert.equal(text(await k2.readFile('/vol/two')), '2');
    await tidy(store, 'the second writer took its layer back');
    // One mounted after a commit, the first writer committing again before it.
    const v3 = await mount(kernel(), store);
    k1.writeFile('/vol/three', '3');
    await v1.flush();
    v3.kernel.writeFile('/vol/four', '4');
    await assert.rejects(v3.flush(), /its manifest is generation 2, this box last saw generation 1/);
    await check(store, await listing(v1.fs.root), 'the first writer goes on');
  });

  it('takes a manifest of its own that the store kept while reporting a failure for its own: the next commit goes on from it', async () => {
    const inner = new MemoryStore();
    let fail = false;
    const store: VolumeStore = {
      list: () => inner.list(),
      get: (name) => inner.get(name),
      delete: (names) => inner.delete(names),
      put: async (name, data) => {
        await inner.put(name, data);
        if (fail && name === 'manifest') throw new Error('the answer was lost');
      },
    };
    const k = kernel();
    const v = await mount(k, store);
    k.writeFile('/vol/a', 'a');
    await v.flush();
    k.writeFile('/vol/b', 'b');
    fail = true;
    await assert.rejects(v.flush(), /the answer was lost/);
    assert.deepEqual([v.status().pending, v.status().gen, (await inner.manifest()).gen], [true, 1, 2]);
    fail = false;
    // What the commit that "failed" wrote is not there any longer: it must not come back.
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/vol/b', null);
    k.writeFile('/vol/c', 'c');
    await v.flush();
    assert.deepEqual([v.status().pending, v.status().gen, v.status().error], [false, 3, null]);
    const names = (await listing(v.fs.root)).map((l) => l.split(' ')[0]);
    assert.ok(names.includes('/c') && !names.includes('/b'), names.join(' '));
    await check(inner, await listing(v.fs.root), 'the tree as it is, without what was removed since');
    await tidy(inner, 'the layer of the commit reported as failed went at the next mount');
  });

  it('refuses a damaged store with EIO naming what, and changes nothing in it', async () => {
    seed = 21;
    const good = new MemoryStore();
    {
      const k = kernel();
      const v = await mount(k, good);
      k.writeFile('/vol/data.bin', noise(600_000));
      await v.flush();
      k.writeFile('/vol/x', 'x');
      await v.flush();
    }
    const [l1, l2] = (await good.manifest()).layers;
    const damaged = async (edit: (s: MemoryStore) => Promise<void>, error: RegExp): Promise<void> => {
      const store = good.clone();
      await edit(store);
      const kept = new Map(store.blobs);
      const k = kernel();
      k.mkdirp('/vol');
      await assert.rejects(mountVolume(k, '/vol', store, { key: 'damaged' }, new FakeTimers()), error);
      assert.equal(store.blobs.size, kept.size);
      for (const [n, b] of kept) assert.equal(store.blobs.get(n), b, `${n} is as it was`);
      assert.equal(k.vfs.listMounts().some((m) => m.path === '/vol'), false);
    };
    const flip = async (s: MemoryStore, name: string, at: (data: Uint8Array) => number) => {
      const data = new Uint8Array(await s.blobs.get(name)!.arrayBuffer());
      data[at(data)] ^= 1;
      s.blobs.set(name, new Blob([data]));
    };
    const rewrite = (change: (m: Awaited<ReturnType<MemoryStore['manifest']>>) => unknown) => async (s: MemoryStore) => {
      s.blobs.set('manifest', new Blob([JSON.stringify(change(await s.manifest()))]));
    };
    await damaged(async (s) => void s.blobs.delete(l1.name), new RegExp(`: EIO: volume "damaged": ${l1.name} is missing$`));
    await damaged(
      (s) => flip(s, l2.name, (d) => decodeHeader(d).indexOffset + 3),
      new RegExp(`: EIO: volume "damaged": ${l2.name} is damaged: the SHA-256 of the image's header and index is [0-9a-f]{64}, not ${l2.sha256} as given$`),
    );
    await damaged(async (s) => void s.blobs.set(l2.name, new Blob([await s.blobs.get(l2.name)!.slice(0, 100).arrayBuffer()])), new RegExp(`: EIO: volume "damaged": ${l2.name} has 100 bytes, the manifest says ${l2.stored}$`));
    await damaged(async (s) => void s.blobs.set('manifest', new Blob(['{ not json'])), /: EIO: volume "damaged": the manifest is not JSON$/);
    await damaged(rewrite((m) => ({ ...m, gen: -1 })), /: EIO: volume "damaged": the manifest is not valid: gen$/);
    await damaged(rewrite((m) => ({ ...m, version: 3 })), /the manifest is not valid: version 3$/);
    await damaged(rewrite((m) => ({ ...m, layers: [m.layers[0], { ...m.layers[1], name: 'layer-x' }] })), /the manifest is not valid: layer 1$/);
    await damaged(rewrite((m) => ({ ...m, layers: [m.layers[1]] })), new RegExp(`${l2.name} goes over ${l1.name.slice(6)}, which is not a layer before it$`));
    // A byte of a layer's contents: found when it is read (a mount reads the indexes only).
    const store = good.clone();
    await flip(store, l1.name, (d) => decodeHeader(d).dataOffset + 300_000);
    const v = await mount(kernel(), store);
    await assert.rejects(v.kernel.readFile('/vol/data.bin'), /EIO: image chunk 1 is corrupt/);
    assert.equal(text(await v.kernel.readFile('/vol/x')), 'x');
  });

  it('copies what is at the mount point into an empty store (image files read only to be written); a mount reads nothing; charges every file', async () => {
    const store = new MemoryStore();
    const k = await imaged();
    const v = await mount(k, store);
    assert.equal(file(v, '/vol/big.bin').isLoaded, false, 'the image file keeps its loader');
    assert.equal(file(v, '/vol/sub/b.txt'), file(v, '/vol/sub/b2.txt'));
    const tree = await listing(v.fs.root);
    assert.equal(file(v, '/vol/big.bin').isLoaded, true);
    const own = 300_000 + 6 + 5;
    const charged = [v.fs.usedBytes, k.limits.fsUsed];
    assert.equal(v.fs.usedBytes, own);
    await v.flush();
    assert.deepEqual([v.fs.usedBytes, k.limits.fsUsed], charged, 'a commit changes nothing charged');

    await check(store, tree, 'copied', async (v2) => {
      for (const p of ['/vol/big.bin', '/vol/a.txt', '/vol/sub/b.txt']) assert.equal(file(v2, p).isLoaded, true, `${p}, read by the listing`);
    });
    const v2 = await mount(kernel(), store);
    for (const p of ['/vol/big.bin', '/vol/a.txt', '/vol/sub/b.txt']) assert.equal(file(v2, p).isLoaded, false, p);
    assert.equal(v2.fs.usedBytes, own, 'charged before they are read');
    assert.deepEqual(await v2.kernel.readFile('/vol/big.bin'), bytes(300_000, 7));
    assert.deepEqual([file(v2, '/vol/big.bin').isLoaded, file(v2, '/vol/a.txt').isLoaded], [true, false]);
    assert.equal(v2.fs.usedBytes, own);

    // Full: ENOSPC, before and after a commit, and after a mount.
    const small = new MemoryStore();
    const v3 = await mount(kernel(), small, { size: 64 * 1024 });
    const k3 = v3.kernel;
    k3.writeFile('/vol/a', bytes(40_000, 1));
    assert.throws(() => k3.writeFile('/vol/b', bytes(40_000, 2)), /ENOSPC/);
    await v3.flush();
    assert.throws(() => k3.writeFile('/vol/b', bytes(40_000, 2)), /ENOSPC/);
    const v4 = await mount(kernel(), small, { size: 64 * 1024 });
    const k4 = v4.kernel;
    assert.equal(v4.fs.usedBytes, 40_000);
    assert.throws(() => k4.writeFile('/vol/b', bytes(40_000, 2)), /ENOSPC/);
    k4.vfs.unlink(k4.hostCtx, k4.hostCred, k4.vfs.root, '/vol/a', null);
    assert.equal(v4.fs.usedBytes, 0);
    k4.writeFile('/vol/b', bytes(40_000, 2));
    // df: the volume's size and all it holds.
    assert.deepEqual([v4.fs.statfs().blocks, v4.fs.statfs().bfree], [16, 16 - Math.ceil(40_000 / 4096)]);
  });

  it('counts in fsBytes what is in memory: what is stored and unchanged goes when it is short, used longest ago first, and comes back when read', async () => {
    const KiB = 1024;
    const others = kernel().limits.fsUsed;
    const k = kernel({ limits: { fsBytes: others + 1024 * KiB } });
    const held = () => k.limits.fsUsed - others;
    const store = new MemoryStore();
    const v = await mount(k, store);
    const loaded = () => ['a', 'b', 'c', 'd', 'e', 'f'].filter((n) => v.fs.root.entries.has(n) && file(v, `/vol/${n}`).isLoaded).join('');
    for (const n of 'abcd') k.writeFile(`/vol/${n}`, bytes(200 * KiB, n.charCodeAt(0)));
    assert.equal(held(), 800 * KiB);
    // Not stored yet, nothing can go.
    assert.throws(() => k.writeFile('/vol/e', bytes(400 * KiB, 5)), /ENOSPC/);
    await v.flush();
    // Stored: what is needed goes, used longest ago first.
    k.writeFile('/vol/e', bytes(400 * KiB, 5));
    assert.deepEqual([loaded(), held(), v.fs.usedBytes], ['bcde', 1000 * KiB, 1200 * KiB]);
    // Read again: loaded, whatever the limit, and something else goes.
    assert.deepEqual(await k.readFile('/vol/a'), bytes(200 * KiB, 97));
    assert.deepEqual([loaded(), held()], ['acde', 1000 * KiB]);
    // An open file stays.
    const c = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/vol/c', A.O_RDONLY, 0, null);
    c.ref();
    k.writeFile('/vol/f', bytes(300 * KiB, 6));
    assert.deepEqual([loaded(), held()], ['cef', 900 * KiB]);
    assert.deepEqual(c.read(null, 10), bytes(10, 99));
    c.unref();
    // What is not stored yet stays: ENOSPC when that is not enough.
    assert.throws(() => k.writeFile('/vol/g', bytes(500 * KiB, 7)), /ENOSPC/);
    await v.flush();
    k.writeFile('/vol/g', bytes(500 * KiB, 7));
    assert.ok(held() <= 1024 * KiB, `${held()}`);
    await v.flush();
    // A file that changes does not let go of its own contents, open or not (a truncation by path).
    const f = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/vol/f', A.O_RDONLY, 0, null);
    f.ref();
    await assert.rejects(k.vfs.truncate(file(v, '/vol/g'), k.hostCred, 900 * KiB), /ENOSPC/);
    f.unref();
    assert.deepEqual(await k.readFile('/vol/g'), bytes(500 * KiB, 7));
    // A file larger than the limit is read all the same.
    const big = new MemoryStore();
    {
      const v2 = await mount(kernel(), big);
      v2.kernel.writeFile('/vol/big', noise(1536 * KiB));
      await v2.flush();
    }
    const v3 = await mount(k, big, {}, new FakeTimers(), '/big');
    assert.equal((await k.readFile('/big/big')).length, 1536 * KiB);
    assert.ok(held() > 1024 * KiB);
    k.writeFile('/vol/h', bytes(100 * KiB, 8));
    assert.ok(held() <= 1024 * KiB, `${held()}`);
    await v3.close();
    await v.flush();
    await check(store, await listing(v.fs.root), 'after it all');
    await v.close();
    assert.equal(held(), 0, 'unmounted, nothing of it counts');
  });

  it('commits after a quiet second, or five seconds after the first change at the latest; sync(), an unmount and a shutdown commit', async () => {
    const counting = new FaultyStore(new MemoryStore());
    const timers = new FakeTimers();
    const k = kernel();
    const v = await mount(k, counting, {}, timers);
    counting.armed = true;
    const puts = () => counting.calls.filter((c) => c === 'put manifest' || c === 'putIf manifest').length;
    // The first mount of an empty store commits what it copied once things are quiet.
    timers.advance(999);
    await wait(30);
    assert.equal(puts(), 0);
    timers.advance(1);
    await until(() => puts() === 1, 'a quiet second after the mount');
    k.writeFile('/vol/a', 'a');
    timers.advance(999);
    await wait(30);
    k.writeFile('/vol/a', 'aa');
    timers.advance(999);
    await wait(30);
    assert.equal(puts(), 1, 'a change puts it off');
    timers.advance(1);
    await until(() => puts() === 2, 'a quiet second after the last change');
    // A change every 900 ms: quiet never comes, the fifth second does.
    for (let i = 0; i < 5; i++) {
      k.writeFile('/vol/b', `b${i}`);
      timers.advance(900);
      await wait(30);
      assert.equal(puts(), 2, `${900 * (i + 1)} ms after the first change`);
    }
    k.writeFile('/vol/b', 'b5');
    timers.advance(499);
    await wait(30);
    assert.equal(puts(), 2);
    timers.advance(1);
    await until(() => puts() === 3, 'five seconds after the first change');
    assert.equal(v.status().pending, false);

    // A commit that failed is tried again five seconds later.
    const failing = new FaultyStore(new MemoryStore(), 1);
    const timers2 = new FakeTimers();
    const v2 = await mount(kernel(), failing, {}, timers2);
    failing.armed = true;
    timers2.advance(1000);
    await until(() => v2.status().error !== null, 'failed');
    assert.match(v2.status().error!, /^commit failed: store call 1 \(put layer\) failed$/);
    timers2.advance(4999);
    await wait(30);
    assert.equal(failing.calls.length, 1);
    timers2.advance(1);
    await until(() => v2.status().gen === 1, 'tried again');
    assert.equal(v2.status().error, null);

    // Through the kernel's service: sync() commits, so do an unmount and a shutdown.
    const k3 = createKernel(quiet);
    const service = new KernelService(k3, () => {});
    const store = new MemoryStore();
    const info = await service.mountVolume('/home/user', store, { key: key(), compress: false });
    assert.deepEqual(info, { path: '/home/user', fstype: 'volume', writable: 'always', files: 0, directories: 0, bytes: 0 });
    assert.deepEqual([service.volumeStatus('/home/user').gen, service.volumeStatus('/home/user').layers], [0, 0]);
    k3.writeFile('/home/user/f', 'synced');
    await service.sync();
    assert.equal(service.volumeStatus('/home/user').gen, 1);
    k3.writeFile('/home/user/g', 'unmounted');
    await service.unmountVolume('/home/user');
    assert.equal((await store.manifest()).gen, 2);
    assert.equal(k3.vfs.listMounts().some((m) => m.path === '/home/user'), false);
    await service.mountVolume('/home/user', store, { key: key(), compress: false });
    k3.writeFile('/home/user/h', 'shut down');
    await service.shutdown();
    assert.equal((await store.manifest()).gen, 3);
    const k4 = kernel();
    k4.mkdirp('/home/user');
    volumes.push(await mountVolume(k4, '/home/user', store, { key: key() }, new FakeTimers()));
    for (const [p, data] of [['f', 'synced'], ['g', 'unmounted'], ['h', 'shut down']]) assert.equal(text(await k4.readFile(`/home/user/${p}`)), data);
  });

  it('reads contents that moved while they were being read from where they are now; a file removed meanwhile is none of those in memory', async () => {
    const k = kernel();
    const v = await mount(k, new MemoryStore());
    let fail: ((err: Error) => void) | undefined;
    k.writeLazyFile('/vol/moved', 3, () => new Promise<Uint8Array>((_, reject) => (fail = reject)));
    const read = k.readFile('/vol/moved');
    await until(() => fail !== undefined, 'the read asks for the contents');
    // As a commit does that merged the layer they were in, which then goes (Volume.adopt).
    file(v, '/vol/moved').markSource(() => bytes(3, 1));
    fail!(new Error('gone'));
    assert.deepEqual(await read, bytes(3, 1));
    let give: ((data: Uint8Array) => void) | undefined;
    k.writeLazyFile('/vol/removed', 3, () => new Promise<Uint8Array>((resolve) => (give = resolve)));
    const removed = file(v, '/vol/removed');
    const loading = removed.load();
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/vol/removed', null);
    give!(bytes(3, 2));
    await loading;
    assert.ok(!(v.fs as unknown as { loaded: Set<MemFile> }).loaded.has(removed), 'kept among the files in memory');
  });

  it('keeps the store in a directory of the host: a put replaces a name whole, a get reads the file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-volume-'));
    try {
      const store = hostDirVolumeStore(path.join(dir, 'store'));
      assert.deepEqual(await store.list(), []);
      assert.equal(await store.get('manifest'), null);
      await store.put('manifest', new Blob(['one']));
      await store.put('manifest', new Blob(['two']));
      assert.equal(await (await store.get('manifest'))!.text(), 'two');
      assert.deepEqual(fs.readdirSync(path.join(dir, 'store')), ['manifest'], 'nothing else left behind');
      await store.delete(['manifest', 'layer-gone']);
      assert.deepEqual(await store.list(), []);
      await assert.rejects(store.put('../x', new Blob(['x'])), /EINVAL/);
      seed = 3;
      const k = await imaged();
      const v = await mount(k, store, { compress: true });
      await change(k, 60);
      await v.flush();
      await change(k, 30);
      await v.flush();
      await check(store, await listing(v.fs.root), 'on the host');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a directory mount's local subdirectories kept in a volume (localVolume)", () => {
  const temps: string[] = [];
  const services: KernelService[] = [];
  afterEach(async () => {
    await Promise.all(services.splice(0).map((s) => s.shutdown()));
    for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
  });
  /** A directory of the host with `files` ("a/b": its contents; "a/": a directory). */
  const disk = (files: Record<string, string> = {}): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-localvol-'));
    temps.push(dir);
    for (const [name, data] of Object.entries(files)) {
      const at = path.join(dir, name);
      fs.mkdirSync(name.endsWith('/') ? at : path.dirname(at), { recursive: true });
      if (!name.endsWith('/')) fs.writeFileSync(at, data);
    }
    return dir;
  };
  /** A box's kernel and service, and what the tests do through them: each call again whenever it has to ask the disk first. */
  const box = () => {
    const logs: string[] = [];
    const k = createKernel({ ...quiet, log: (level, message) => logs.push(`${level} ${message}`) });
    const service = new KernelService(k, () => {});
    services.push(service);
    const { vfs, hostCtx: ctx, hostCred: cred } = k;
    const call = async <T>(fn: () => T | Promise<T>): Promise<T> =>
      restarting(async () => {
        takeStorageWork();
        const r = await fn();
        await takeStorageWork();
        return r;
      });
    return {
      k,
      service,
      logs,
      mount: (dir: string, local: string[], localVolume: LocalVolume, at = '/mnt/p') => service.mount(at, { type: 'directory', handle: fakeDirHandle(dir), local, localVolume }),
      ls: (p: string) => call(() => vfs.resolveInode(ctx, vfs.root, p, true, null).readdir(null).map((e) => e.name).sort()),
      read: (p: string) => call(() => k.readFile(p)).then(text),
      /** Writes a file of a directory kept in memory. */
      write: (p: string, data: string) => call(() => k.writeFile(p, data)),
      mkdir: (p: string) => call(() => vfs.mkdir(ctx, cred, vfs.root, p, 0o755, null)),
      rmdir: (p: string) => call(() => vfs.rmdir(ctx, cred, vfs.root, p, null)),
      unlink: (p: string) => call(() => vfs.unlink(ctx, cred, vfs.root, p, null)),
      rename: (a: string, b: string) => call(() => vfs.rename(ctx, cred, vfs.root, a, vfs.root, b, 0, null)),
    };
  };
  /** The paths of everything the volume in `store` holds. */
  const held = async (store: VolumeStore): Promise<string[]> => {
    const k = kernel();
    k.mkdirp('/vol');
    const v = await mountVolume(k, '/vol', store, { key: key() }, new FakeTimers());
    volumes.push(v);
    const out: string[] = [];
    const walk = (dir: MemDir, at: string): void => {
      for (const [name, node] of [...dir.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
        out.push(`${at}${name}`);
        if (node instanceof MemDir) walk(node, `${at}${name}/`);
      }
    };
    walk(v.fs.root, '');
    return out;
  };
  const errno = (code: number) => (err: KError) => err.errno === code || assert.fail(`expected errno ${code}, got ${err}`);

  it('keeps what the box keeps in memory there: mounted again (by another box too), it is all there, read as it is used; the disk never has it', async () => {
    const dir = disk({ 'package.json': '{}', 'node_modules/old/x.js': 'host', 'pkg/a/': '' });
    const store = new MemoryStore();
    const lv = { store, key: key(), compress: false };
    const b = box();
    assert.equal((await b.mount(dir, ['**/node_modules'], lv)).fstype, 'localdir');
    assert.deepEqual(await b.ls('/mnt/p/node_modules'), []);
    await b.mkdir('/mnt/p/node_modules/dep');
    await b.write('/mnt/p/node_modules/dep/index.js', 'box');
    b.k.symlink('../dep/index.js', '/mnt/p/node_modules/.bin/dep');
    await b.mkdir('/mnt/p/pkg/a/node_modules');
    await b.write('/mnt/p/pkg/a/node_modules/x', 'deeper');
    assert.equal(b.service.volumeStatus('/mnt/p').pending, true);
    await b.service.sync();
    assert.deepEqual([b.service.volumeStatus('/mnt/p').pending, b.service.volumeStatus('/mnt/p').error], [false, null]);
    await b.service.unmount('/mnt/p');
    assert.deepEqual(await held(store), ['node_modules', 'node_modules/.bin', 'node_modules/.bin/dep', 'node_modules/dep', 'node_modules/dep/index.js', 'pkg', 'pkg/a', 'pkg/a/node_modules', 'pkg/a/node_modules/x']);
    assert.deepEqual([fs.readdirSync(path.join(dir, 'node_modules')), fs.readdirSync(path.join(dir, 'pkg/a'))], [['old'], []]);
    // Mounted again: there, the disk's still hidden; what the box's limits count is what it reads.
    const q = b.k.quota.fsUsed;
    await b.mount(dir, ['**/node_modules'], lv);
    assert.deepEqual(await b.ls('/mnt/p/node_modules'), ['.bin', 'dep']);
    assert.equal(b.k.quota.fsUsed, q);
    assert.equal(await b.read('/mnt/p/node_modules/.bin/dep'), 'box');
    assert.equal(b.k.quota.fsUsed, q + 3);
    assert.equal(await b.read('/mnt/p/pkg/a/node_modules/x'), 'deeper');
    // Another box, once this one let go of it.
    await assert.rejects(box().mount(dir, ['**/node_modules'], lv, '/mnt/q'), errno(E.BUSY));
    await b.service.unmount('/mnt/p');
    const c = box();
    await c.mount(dir, ['**/node_modules'], lv, '/mnt/q');
    assert.equal(await c.read('/mnt/q/node_modules/dep/index.js'), 'box');
  });

  it('is one box\'s at a time: a key in use, by a volume too, refuses the mount with EBUSY and leaves the directory unmounted', async () => {
    const lv = { store: new MemoryStore(), key: key() };
    const a = box();
    const b = box();
    await a.service.mountVolume('/vol', lv.store, { key: lv.key });
    await assert.rejects(b.mount(disk(), ['node_modules'], lv), errno(E.BUSY));
    assert.equal(b.k.vfs.listMounts().some((m) => m.path === '/mnt/p'), false);
    await a.service.unmount('/vol');
    await b.mount(disk(), ['node_modules'], lv);
    await assert.rejects(a.service.mountVolume('/vol', lv.store, { key: lv.key }), errno(E.BUSY));
    await assert.rejects(a.mount(disk(), ['node_modules'], lv), errno(E.BUSY));
    assert.deepEqual(a.k.vfs.listMounts().filter((m) => m.path.startsWith('/mnt') || m.path === '/vol'), []);
  });

  it('mounted with other rules: what they no longer keep goes, saying so; what they keep stays while its directory is gone from the disk', async () => {
    const dir = disk({ 'a/': '', 'b/': '', 'c/node_modules/z': 'host' });
    const lv = { store: new MemoryStore(), key: key(), compress: false };
    const b = box();
    await b.mount(dir, ['**/node_modules'], lv);
    for (const at of ['a', 'b']) {
      await b.mkdir(`/mnt/p/${at}/node_modules`);
      await b.write(`/mnt/p/${at}/node_modules/f`, at);
    }
    await b.service.unmount('/mnt/p');
    // Outside the box meanwhile: b goes.
    fs.rmSync(path.join(dir, 'b'), { recursive: true });
    await b.mount(dir, ['**/node_modules', '!a/node_modules'], lv);
    assert.ok(b.logs.some((l) => /^warn volume "[^"]+" on \/mnt\/p: removed what local no longer keeps: a\/node_modules$/.test(l)), b.logs.join('\n'));
    assert.deepEqual([await b.ls('/mnt/p'), await b.ls('/mnt/p/a'), await b.ls('/mnt/p/c/node_modules')], [['a', 'c'], [], []]);
    await b.service.unmount('/mnt/p');
    assert.deepEqual(await held(lv.store), ['b', 'b/node_modules', 'b/node_modules/f', 'c', 'c/node_modules']);
    // b back: what the volume kept for it is there again.
    fs.mkdirSync(path.join(dir, 'b'));
    await b.mount(dir, ['**/node_modules'], lv);
    assert.equal(await b.read('/mnt/p/b/node_modules/f'), 'b');
    assert.deepEqual(await b.ls('/mnt/p/a'), []);
  });

  it('removes and moves what it keeps as the box removes and moves the directories they are in, leaving nothing behind', async () => {
    const dir = disk({ 'pkg/': '', 'other/': '', 'gone/x/': '', 'gone/y/': '' });
    const lv = { store: new MemoryStore(), key: key(), compress: false };
    const b = box();
    await b.mount(dir, ['**/node_modules'], lv);
    await b.mkdir('/mnt/p/pkg/sub');
    await b.mkdir('/mnt/p/pkg/sub/node_modules');
    await b.write('/mnt/p/pkg/sub/node_modules/x', 'moved');
    await b.mkdir('/mnt/p/other/node_modules');
    await b.write('/mnt/p/other/node_modules/y', 'removed');
    for (const at of ['x', 'y']) {
      await b.mkdir(`/mnt/p/gone/${at}/node_modules`);
      await b.write(`/mnt/p/gone/${at}/node_modules/f`, `kept for gone/${at}`);
    }
    await b.rename('/mnt/p/pkg', '/mnt/p/moved');
    // rm -rf, as rm goes about it.
    await b.unlink('/mnt/p/other/node_modules/y');
    await b.rmdir('/mnt/p/other/node_modules');
    await b.rmdir('/mnt/p/other');
    // Over a directory whose own goes with it.
    await b.mkdir('/mnt/p/later');
    await b.mkdir('/mnt/p/later/node_modules');
    await b.mkdir('/mnt/p/again');
    await b.mkdir('/mnt/p/again/node_modules');
    await b.write('/mnt/p/again/node_modules/a', 'again');
    await b.rmdir('/mnt/p/later/node_modules');
    await b.rename('/mnt/p/again', '/mnt/p/later');
    await b.service.unmount('/mnt/p');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['gone', 'later', 'moved']);
    assert.deepEqual(await held(lv.store), [
      ...['gone', 'gone/x', 'gone/x/node_modules', 'gone/x/node_modules/f', 'gone/y', 'gone/y/node_modules', 'gone/y/node_modules/f'],
      ...['later', 'later/node_modules', 'later/node_modules/a', 'moved', 'moved/sub', 'moved/sub/node_modules', 'moved/sub/node_modules/x'],
    ]);
    // gone/x and gone/y go outside the box: the box shows nothing of them, until it makes gone/x again.
    fs.rmSync(path.join(dir, 'gone/x'), { recursive: true });
    fs.rmSync(path.join(dir, 'gone/y'), { recursive: true });
    await b.mount(dir, ['**/node_modules'], lv);
    assert.equal(await b.read('/mnt/p/moved/sub/node_modules/x'), 'moved');
    assert.deepEqual(await b.ls('/mnt/p/gone'), []);
    await b.mkdir('/mnt/p/gone/x');
    assert.equal(await b.read('/mnt/p/gone/x/node_modules/f'), 'kept for gone/x');
    // rm -rf gone: what the volume kept for gone/y goes with it, saying so.
    await b.unlink('/mnt/p/gone/x/node_modules/f');
    await b.rmdir('/mnt/p/gone/x/node_modules');
    await b.rmdir('/mnt/p/gone/x');
    await b.rmdir('/mnt/p/gone');
    assert.ok(b.logs.some((l) => l.endsWith('removed with /gone: what its volume kept for gone/y/node_modules')), b.logs.join('\n'));
    await b.service.unmount('/mnt/p');
    assert.deepEqual(await held(lv.store), ['later', 'later/node_modules', 'later/node_modules/a', 'moved', 'moved/sub', 'moved/sub/node_modules', 'moved/sub/node_modules/x']);
  });

  it('cut short in a commit: mounted again, it is the last commit made; a commit that fails fails the unmount, and the mount stays', async () => {
    const inner = new MemoryStore();
    const faulty = new FaultyStore(inner, 1, true);
    const dir = disk();
    const b = box();
    await b.mount(dir, ['node_modules'], { store: faulty, key: key() });
    await b.mkdir('/mnt/p/node_modules');
    await b.write('/mnt/p/node_modules/a', 'committed');
    await b.service.sync();
    faulty.armed = true;
    await b.write('/mnt/p/node_modules/b', 'not');
    await assert.rejects(b.service.sync(), /store call 1 \(put layer\) failed/);
    assert.match(b.service.volumeStatus('/mnt/p').error!, /^commit failed: store call 1 \(put layer\) failed$/);
    await assert.rejects(b.service.unmount('/mnt/p'), /failed/);
    assert.deepEqual(await b.ls('/mnt/p/node_modules'), ['a', 'b']);
    // The power goes now: what the store has is the last commit.
    const c = box();
    await c.mount(dir, ['node_modules'], { store: inner, key: key() });
    assert.deepEqual(await c.ls('/mnt/p/node_modules'), ['a']);
    assert.equal(await c.read('/mnt/p/node_modules/a'), 'committed');
  });

  it('mounted read-only, leaves the disk alone and keeps in the volume what the box writes where the disk has such a directory, as local does', async () => {
    const dir = disk({ 'node_modules/old/x.js': 'host', 'a.txt': 'a' });
    const lv = { store: new MemoryStore(), key: key() };
    const b = box();
    const spec = { type: 'directory' as const, handle: fakeDirHandle(dir), local: ['node_modules', 'other/node_modules'], localVolume: lv };
    assert.equal((await b.service.mount('/mnt/p', spec, true)).writable, 'never');
    await b.write('/mnt/p/node_modules/new.js', 'box');
    await assert.rejects(b.mkdir('/mnt/p/other'), errno(E.ROFS));
    await b.service.unmount('/mnt/p');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'node_modules')), ['old']);
    await b.service.mount('/mnt/p', { ...spec, handle: fakeDirHandle(dir) }, true);
    assert.equal(await b.read('/mnt/p/node_modules/new.js'), 'box');
  });

  it('is not in a snapshot: an export holds none of what it keeps, and the volume none of the box\'s root', async () => {
    const b = box();
    await b.mount(disk(), ['node_modules'], { store: new MemoryStore(), key: key() });
    await b.mkdir('/mnt/p/node_modules');
    await b.write('/mnt/p/node_modules/a', 'in the volume');
    const { blob } = await b.service.exportSnapshot(null, { compress: false });
    assert.equal((await openImage(new BlobSource(blob))).local, null);
  });

  it('refuses localVolume without local, or not { store, key, compress? }, with EINVAL, before the directory or the volume is opened', async () => {
    const calls = new Map<string, number>();
    const store = new FaultyStore(new MemoryStore());
    store.armed = true;
    const b = box();
    const dir = disk();
    for (const [local, localVolume, why] of [
      [undefined, { store, key: 'k' }, /names none/],
      [[], { store, key: 'k' }, /names none/],
      [['node_modules'], null, /is \{ store, key, compress\? \}/],
      [['node_modules'], { store, key: 'k', size: 1 }, /has no size/],
      [['node_modules'], { store: { list: () => [] }, key: 'k' }, /store: not a VolumeStore/],
      [['node_modules'], { store, key: '' }, /needs a key/],
      [['node_modules'], { store, key: 'k', compress: 'yes' }, /compress: true or false/],
    ] as const) {
      await assert.rejects(
        b.service.mount('/mnt/p', { type: 'directory', handle: fakeDirHandle(dir, { calls }), local: local as never, localVolume: localVolume as never }),
        (err: KError) => (err.errno === E.INVAL && why.test(err.message)) || assert.fail(String(err)),
      );
    }
    assert.deepEqual([calls.size, store.calls], [0, []]);
  });
});

describe("volumes of the page's store (box.mount, the kernel behind a port)", () => {
  const ports: MessagePort[] = [];
  const boxes: H5Box[] = [];
  afterEach(async () => {
    await Promise.all(boxes.splice(0).map((b) => b.shutdown().catch(() => {})));
    for (const p of ports.splice(0)) p.close();
  });
  const channel = (): [MessagePort, MessagePort] => {
    const { port1, port2 } = new MessageChannel();
    ports.push(port1, port2);
    return [port1, port2];
  };
  /**
   * A box whose kernel is behind a port, as in a browser: its calls are structured clones, this page serves the volumes' stores.
   * `older`: a kernel older than h5box.js (a frame's), which knows no localVolume and keeps a directory's local subdirectories in memory.
   * `watches` false: one that knows no watchVolumes.
   */
  const workerBox = (older = false, framed = false, watches = true): { box: H5Box; k: Kernel; served: Set<unknown>; volumes: Set<unknown> } => {
    const k = kernel();
    const [port1, port2] = channel();
    const service = new KernelService(k, (event) => port2.postMessage({ type: 'event', event }));
    port2.onmessage = (ev: MessageEvent) => {
      const { id, method, args } = ev.data as { id: number; method: string; args: unknown[] };
      if (!watches && method === 'watchVolumes') return port2.postMessage({ type: 'result', id, error: serializeError(new TypeError('service.watchVolumes is not a function')) });
      const spec = args[1] as { localVolume?: { store: MessagePort } } | undefined;
      if (older && method === 'mount' && spec?.localVolume) {
        spec.localVolume.store.close();
        delete spec.localVolume;
      }
      Promise.resolve()
        .then(() => restarting(() => (service as unknown as Record<string, (...a: unknown[]) => unknown>)[method](...args)))
        .then(
          (result) => port2.postMessage({ type: 'result', id, result }),
          (err) => port2.postMessage({ type: 'result', id, error: serializeError(err) }),
        );
    };
    // In a frame (its portals served by the frame's page), the kernel is on another origin and shares no memory with this page.
    const box = new H5Box(new WorkerLink(port1 as never, null, () => port1.close()), framed ? ({} as never) : undefined);
    boxes.push(box);
    const inner = box as unknown as { served: Set<unknown>; volumes: Set<unknown> };
    return { box, k, served: inner.served, volumes: inner.volumes };
  };
  /** What a fresh kernel finds at `name` in `store`'s volume. */
  const read = async (store: VolumeStore, name: string): Promise<string> => {
    const k = kernel();
    k.mkdirp('/vol');
    const v = await mountVolume(k, '/vol', store, { key: key() }, new FakeTimers());
    volumes.push(v);
    return text(await k.readFile(`/vol/${name}`));
  };

  it("carries a store's calls over a port: Blobs as they are, the store's errors by name and message; what is not a call is refused", async () => {
    const inner = new MemoryStore();
    let full = false;
    const page: VolumeStore = {
      list: () => inner.list(),
      get: (n) => inner.get(n),
      put: async (n, data) => {
        if (full) throw new DOMException('the disk is full', 'QuotaExceededError');
        return inner.put(n, data);
      },
      delete: (names) => inner.delete(names),
    };
    const [port1, port2] = channel();
    let ended = 0;
    serveStore(page, port1, () => ended++);
    const s = portStore(port2);
    await s.put('a', new Blob(['hello']));
    const got = await s.get('a');
    assert.ok(got instanceof Blob);
    assert.equal(await got.text(), 'hello');
    assert.deepEqual(await s.list(), ['a']);
    assert.equal(await s.get('none'), null);
    full = true;
    await assert.rejects(s.put('b', new Blob(['b'])), (err: Error) => err.name === 'QuotaExceededError' && err.message === 'the disk is full');
    await s.delete(['a', 'none']);
    assert.deepEqual(await s.list(), []);
    // Not trusted: a name that is no string, data that is no Blob, a call that is none.
    const [raw1, raw2] = channel();
    serveStore(page, raw1, () => ended++);
    const replies = new Map<number, { error?: { name: string; message: string } }>();
    raw2.onmessage = (ev: MessageEvent) => replies.set(ev.data.id, ev.data);
    raw2.postMessage({ id: 1, op: 'put', args: ['x', 'not a Blob'] });
    raw2.postMessage({ id: 2, op: 'get', args: [{ toString: null }] });
    raw2.postMessage({ id: 3, op: 'delete', args: ['x'] });
    raw2.postMessage({ id: 4, op: 'constructor', args: [] });
    raw2.postMessage({ id: 5, op: 'list' });
    await until(() => replies.size === 5, 'the replies');
    assert.deepEqual([...replies.values()].map((r) => r.error?.name), ['TypeError', 'TypeError', 'TypeError', 'TypeError', 'TypeError']);
    assert.equal(await inner.list().then((l) => l.length), 0);
    // A get() that gives what does not clone: an error, not a call that never ends.
    const [odd1, odd2] = channel();
    serveStore({ ...page, get: async () => (() => 1) as never }, odd1, () => ended++);
    await assert.rejects(portStore(odd2).get('a'), (err: Error) => err.name === 'DataCloneError');
    // Done with it: the page hears so.
    s.close();
    await until(() => ended === 1, 'the end');
  });

  it("serves the page's store while the volume is mounted: unmounted (by the box too), refused, or shut down, the page lets go", async () => {
    const store = new MemoryStore();
    const { box, k, served, volumes: vols } = workerBox();
    const info = await box.mount('/vol', { type: 'volume', store, key: key(), compress: false });
    assert.deepEqual(info, { path: '/vol', fstype: 'volume', writable: 'always', files: 0, directories: 0, bytes: 0 });
    assert.deepEqual([served.size, vols.size], [1, 1]);
    await box.writeFile('/vol/a', 'one');
    await box.sync();
    assert.deepEqual(await box.volumeStatus('/vol'), { ...(await box.volumeStatus('/vol')), pending: false, gen: 1, layers: 1, error: null });
    // Unmounted: the last change is in the store, and the page's end goes with the volume.
    await box.writeFile('/vol/a', 'two');
    await box.unmount('/vol');
    assert.equal(await read(store, 'a'), 'two');
    await until(() => served.size === 0 && vols.size === 0, 'the page to let go of the store');
    // Mounted again, with what it holds counted; then unmounted by the box itself (umount).
    const again = await box.mount('/vol', { type: 'volume', store, key: key(), compress: false });
    assert.deepEqual([again.files, again.directories, again.bytes], [1, 0, 3]);
    await box.writeFile('/vol/b', 'by the box');
    k.vfs.removeMount(k.vfs.listMounts().find((m) => m.path === '/vol')!);
    await until(() => served.size === 0, 'the page to let go of the store');
    assert.equal(await read(store, 'b'), 'by the box');
    // Refused by the kernel: on "/", and a key mounted already: let go of at once.
    await assert.rejects(box.mount('/', { type: 'volume', store, key: key() }), { code: 'EINVAL' });
    const k1 = key();
    await box.mount('/vol', { type: 'volume', store, key: k1 });
    await assert.rejects(box.mount('/other', { type: 'volume', store, key: k1 }), { code: 'EBUSY' });
    assert.equal(served.size, 1);
    // Shut down: committed first, then let go.
    await box.writeFile('/vol/c', 'shut down');
    await box.shutdown();
    assert.equal(served.size, 0);
    assert.equal(await read(store, 'c'), 'shut down');
  });

  it('says at once, with no call to the kernel, whether a volume has changes not committed (volumesPending); in a frame, as the kernel tells', async () => {
    for (const framed of [false, true]) {
      const { box } = workerBox(false, framed);
      const told = framed ? (want: boolean) => until(() => box.volumesPending === want, `told ${want}`) : async () => {};
      assert.equal(box.volumesPending, false, 'no volume');
      const store = new MemoryStore();
      let full = false;
      const put = store.put.bind(store);
      store.put = (name, data) => (full ? Promise.reject(new DOMException('full', 'QuotaExceededError')) : put(name, data));
      await box.mount('/vol', { type: 'volume', store, key: key(), compress: false });
      await told(true);
      assert.equal(box.volumesPending, true, 'a new volume: what it copied is not committed');
      await box.sync();
      await told(false);
      assert.equal(box.volumesPending, false);
      await box.writeFile('/vol/a', 'a');
      await told(true);
      assert.equal(box.volumesPending, true, 'written, not committed');
      // A second volume: pending while either is.
      const dir = await box.mount('/dir', { type: 'volume', store: new MemoryStore(), key: key(), compress: false });
      assert.equal(dir.path, '/dir');
      await box.sync();
      await told(false);
      assert.equal(box.volumesPending, false, 'both committed');
      await box.writeFile('/dir/b', 'b');
      await told(true);
      // The commit on its own, a quiet second later.
      await until(() => !box.volumesPending, 'the commit of the quiet second');
      // A commit that fails leaves it pending.
      full = true;
      await box.writeFile('/vol/c', 'c');
      await assert.rejects(box.sync());
      assert.equal(box.volumesPending, true, 'the commit failed');
      full = false;
      await box.unmount('/vol');
      await told(false);
      assert.equal(box.volumesPending, false, 'unmounted, all of it committed');
      await box.shutdown();
    }
  });

  it('a kernel that knows no watchVolumes (an older frame): volumesPending is true while a volume is mounted, not a false "all committed"', async () => {
    for (const framed of [false, true]) {
      const { box, volumes: vols } = workerBox(false, framed, false);
      assert.equal(box.volumesPending, false, 'no volume');
      await box.mount('/vol', { type: 'volume', store: new MemoryStore(), key: key(), compress: false });
      assert.equal(box.volumesPending, true, `mounted (framed: ${framed})`);
      await box.sync();
      assert.equal(box.volumesPending, true, 'committed, but nothing says so');
      await box.unmount('/vol');
      await until(() => vols.size === 0, 'the page to let go of the store');
      assert.equal(box.volumesPending, false, 'unmounted');
      await box.shutdown();
    }
  });

  it("serves the store of a directory's local subdirectories as a volume's; refuses a localVolume of another shape, and a kernel that would keep them in memory", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-localvol-'));
    try {
      const store = new MemoryStore();
      const handle = fakeDirHandle(dir) as unknown as FileSystemDirectoryHandle;
      const lv = { store, key: key(), compress: false };
      const { box, served, volumes: vols } = workerBox();
      const info = await box.mount('/mnt/p', { type: 'directory', handle, local: ['node_modules'], localVolume: lv }, { git: false });
      assert.equal(info.fstype, 'localdir');
      // The directory and the volume's store.
      assert.deepEqual([served.size, vols.size], [2, 1]);
      await box.createDirectory('/mnt/p/node_modules');
      await box.writeFile('/mnt/p/node_modules/a', 'one');
      await box.sync();
      assert.deepEqual(await box.volumeStatus('/mnt/p'), { ...(await box.volumeStatus('/mnt/p')), pending: false, error: null });
      await box.unmount('/mnt/p');
      await until(() => served.size === 0 && vols.size === 0, 'the page to let go of the directory and the store');
      assert.equal(await read(store, 'node_modules/a'), 'one');
      assert.deepEqual(fs.readdirSync(dir), []);
      // Refused in the page: nothing served.
      for (const [source, why] of [
        [{ type: 'directory', handle, localVolume: lv }, /names none/],
        [{ type: 'directory', handle, local: ['node_modules'], localVolume: { ...lv, size: 1 } }, /has no size/],
        [{ type: 'directory', handle, local: ['node_modules'], localVolume: { ...lv, store: { list: () => {} } } }, /store: not a VolumeStore/],
      ] as const) {
        await assert.rejects(box.mount('/mnt/p', source as never, { git: false }), (err: Error & { code?: string }) => err.code === 'EINVAL' && why.test(err.message));
      }
      assert.equal(served.size, 0);
      // A kernel older than h5box.js: unmounted again and refused, never left keeping them in memory.
      const old = workerBox(true);
      await assert.rejects(
        old.box.mount('/mnt/p', { type: 'directory', handle, local: ['node_modules'], localVolume: lv }, { git: false }),
        (err: Error & { code?: string }) => err.code === 'EOPNOTSUPP' && /older than h5box\.js and keeps no local directories in a volume/.test(err.message),
      );
      assert.equal(old.k.vfs.listMounts().some((m) => m.path === '/mnt/p'), false);
      await until(() => old.served.size === 0 && old.volumes.size === 0, 'the page to let go of what it served');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits at shutdown for the last commit, past the grace a box without volumes gets', async () => {
    const inner = new MemoryStore();
    // Slower than the 300 ms that a box is given to stop in.
    const slow: VolumeStore = { ...inner, list: () => inner.list(), get: (n) => inner.get(n), delete: (n) => inner.delete(n), put: async (n, d) => (await wait(400), inner.put(n, d)) };
    const { box } = workerBox();
    await box.mount('/vol', { type: 'volume', store: slow, key: key(), compress: false });
    await box.writeFile('/vol/late', 'written just before');
    const t = performance.now();
    await box.shutdown();
    assert.ok(performance.now() - t >= 800, 'two puts, then the grace');
    assert.equal(await read(inner, 'late'), 'written just before');
  });

  it("refuses what does not apply to a volume, and a store that is none, with EINVAL", async () => {
    const { box, served } = workerBox();
    const store = new MemoryStore();
    for (const [options, why] of [
      [{ readOnly: true }, /^EINVAL: readOnly: a volume is always writable/],
      [{ writable: 'granted' }, /^EINVAL: writable: 'granted': a volume/],
      [{ git: true }, /^EINVAL: git: a volume keeps its files' modes and links/],
    ] as const) {
      await assert.rejects(box.mount('/vol', { type: 'volume', store, key: key() }, options), (err: Error & { code?: string }) => err.code === 'EINVAL' && why.test(err.message));
    }
    await assert.rejects(box.mount('/vol', { type: 'volume', store: { list: () => {} } as never, key: key() }), { code: 'EINVAL', message: /store: not a VolumeStore/ });
    assert.equal(served.size, 0);
    // What they are by default is no change.
    await box.mount('/vol', { type: 'volume', store, key: key() }, { readOnly: false, writable: 'always', git: false });
    await box.unmount('/vol');
  });

  it('commits when the page goes to the background or away, while volumes are mounted, and only then', async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    const page = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    g.document = doc;
    g.addEventListener = page.addEventListener.bind(page);
    g.removeEventListener = page.removeEventListener.bind(page);
    try {
      const { box } = workerBox();
      let syncs = 0;
      const sync = box.sync.bind(box);
      box.sync = () => (syncs++, sync());
      const store = new MemoryStore();
      doc.dispatchEvent(new Event('visibilitychange'));
      await box.mount('/vol', { type: 'volume', store, key: key(), compress: false });
      await box.writeFile('/vol/a', 'a');
      // Visible again: nothing to do.
      doc.dispatchEvent(new Event('visibilitychange'));
      assert.equal(syncs, 0);
      doc.visibilityState = 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
      assert.equal(syncs, 1);
      await until(() => store.blobs.has('manifest'), 'the commit');
      page.dispatchEvent(new Event('pagehide'));
      assert.equal(syncs, 2);
      await box.unmount('/vol');
      await until(() => (box as unknown as { volumes: Set<unknown> }).volumes.size === 0, 'the page to let go of the store');
      doc.dispatchEvent(new Event('visibilitychange'));
      page.dispatchEvent(new Event('pagehide'));
      assert.equal(syncs, 2, 'no volume, no listener');
    } finally {
      delete g.document;
      delete g.addEventListener;
      delete g.removeEventListener;
    }
  });

  it('ends a kernel that does not answer its shutdown after 10 s, and says so', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const [port1] = channel();
    let ended = false;
    const link = new WorkerLink(port1 as never, null, () => (ended = true));
    const logs: string[] = [];
    link.onEvent((e) => e.type === 'log' && logs.push(`${e.level} ${e.message}`));
    const warn = console.warn;
    console.warn = () => {};
    const turn = () => new Promise((r) => setImmediate(r));
    try {
      const closed = link.close(true);
      t.mock.timers.tick(9999);
      await turn();
      assert.deepEqual([ended, logs.length], [false, 0]);
      t.mock.timers.tick(1);
      await turn();
      t.mock.timers.tick(300);
      await closed;
      assert.equal(ended, true);
      assert.match(logs.join('\n'), /^warn the box's kernel did not finish shutting down within 10 s/);
    } finally {
      console.warn = warn;
    }
  });
});
