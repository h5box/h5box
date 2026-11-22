// Measures volumes under Node (docs/volumes.md): the project of the snapshot
// measurements (300 sources and a 20,000-file, 200 MiB node_modules) put in a
// volume on a directory of the host; the first commit (deflated, stored), one
// after 12 files changed, a mount in a fresh kernel until it is usable and what
// it costs, reading all of it, and a merge (part "base"); 200 commits of a dozen
// files each, what merges write and a mount after them ("commits"); reading all
// of it with limits.fsBytes set, then writing ("memory"); a 256 MiB file changed
// or appended to by 1 MiB ("big"). No programs are needed: the files are
// written through the kernel, as the tar would have them.
//
// Usage: node tests/integration/volume-bench.ts [files] [MiB] [part]   (stores go under $TMPDIR; all parts by default)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { O_RDWR } from '../../src/shared/abi.ts';
import { mountVolume, type Volume } from '../../src/kernel/fs/volume.ts';
import { MemDir, MemFile } from '../../src/kernel/fs/memfs.ts';
import { hostDirVolumeStore } from '../../src/node/volume-store.ts';
import { createKernel, type Kernel } from '../../src/node/index.ts';
import { projectTar } from '../e2e/snapshot-fixture.mjs';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const files = Number(process.argv[2] ?? 20000);
const mib = Number(process.argv[3] ?? 200);
const part = (name: string): boolean => (process.argv[4] ?? 'all') === 'all' || process.argv[4] === name;
/** JS heap and ArrayBuffers, after collecting garbage. */
const memory = () => {
  gc();
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};
const rss = () => {
  gc();
  return process.memoryUsage().rss;
};
/** Lets what stopped kernels held go before measuring from a clean slate. */
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 200));
    gc();
  }
};
const MB = (n: number) => (Math.abs(n) < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`);
const ms = (n: number) => `${n.toFixed(n < 10 ? 1 : 0)} ms`;
const time = async <T>(fn: () => T | Promise<T>): Promise<[T, number]> => {
  const t = performance.now();
  const r = await fn();
  return [r, performance.now() - t];
};
const rows: [string, string][] = [];
const report = (what: string, value: string) => {
  rows.push([what, value]);
  console.log(`${what}: ${value}`);
};

const quiet = { log: () => {}, workerPool: 0 };
const fixture = projectTar({ files, bytes: mib * 1048576 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-volume-bench-'));
let keys = 0;

async function mounted(k: Kernel, store: string, compress = true): Promise<Volume> {
  k.mkdirp('/root');
  return mountVolume(k, '/root', hostDirVolumeStore(path.join(dir, store)), { key: `bench-${++keys}`, compress });
}

/** What the tar holds, written under /root as tar -x would. */
function extract(k: Kernel): void {
  const tar = fixture.tar;
  const field = (h: Uint8Array, at: number, len: number) => new TextDecoder().decode(h.subarray(at, at + len)).replace(/\0.*$/s, '');
  for (let at = 0; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h[0] === 0) break;
    const name = [field(h, 345, 155), field(h, 0, 100)].filter(Boolean).join('/').replace(/\/$/, '');
    const size = parseInt(field(h, 124, 12), 8);
    const mode = parseInt(field(h, 100, 8), 8);
    const where = `/root/${name}`;
    if (h[156] === 0x35) k.mkdirp(where, mode);
    else k.writeFile(where, tar.slice(at + 512, at + 512 + size), mode);
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

/** Every file under `root`, by path. */
function filesOf(root: MemDir, at = '/root'): string[] {
  const out: string[] = [];
  for (const [name, inode] of root.entries) {
    if (inode instanceof MemDir) out.push(...filesOf(inode, `${at}/${name}`));
    else if (inode instanceof MemFile) out.push(`${at}/${name}`);
  }
  return out;
}

/** The size of the newest layer in `store`. */
const newest = (store: string, v: Volume): string => MB(fs.statSync(path.join(dir, store, v.layerNames().at(-1)!)).size);

/** Bytes of the layers in `store` that `before` (layer names) did not have. */
const added = (store: string, v: Volume, before: string[]): number =>
  v
    .layerNames()
    .filter((n) => !before.includes(n))
    .reduce((sum, n) => sum + fs.statSync(path.join(dir, store, n)).size, 0);

/** A dozen files of the project changed (`i`: which): ten appended to, one removed, one made. */
async function dozen(k: Kernel, i: number): Promise<void> {
  for (let j = 0; j < 10; j++) {
    const p = `/root/project/src/m${(i + j) % 10}/f${(i * 7 + j) % 30}.js`;
    const old = await k.readFile(p);
    const next = new Uint8Array(old.length + 7);
    next.set(old);
    next.set(new TextEncoder().encode('change\n'), old.length);
    k.writeFile(p, next);
  }
  if (i > 0) k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, `/root/project/src/new${i - 1}.js`, null);
  k.writeFile(`/root/project/src/new${i}.js`, `new ${i}\n`);
}

/** A volume of the project, committed once (deflated), in a kernel of its own. */
async function project(store: string, opts: Parameters<typeof createKernel>[0] = {}): Promise<{ k: Kernel; v: Volume }> {
  const k = createKernel({ ...quiet, ...opts });
  const v = await mounted(k, store);
  extract(k);
  await v.flush();
  return { k, v };
}

try {
  report('state', `${fixture.sources} sources, ${fixture.modules} files / ${MB(fixture.moduleBytes)} in node_modules`);
  if (part('base')) await base();
  if (part('commits')) await commits();
  if (part('memory')) await bounded();
  if (part('big')) await big();
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('\n| | Node |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
process.exit(0);

async function base(): Promise<void> {
  // --- the first commit, deflated and stored ----------------------------------------------
  let a: Kernel | null = null;
  let va: Volume | null = null;
  for (const compress of [true, false]) {
    const k = createKernel(quiet);
    const store = compress ? 'deflated' : 'stored';
    const v = await mounted(k, store, compress);
    const [, tx] = await time(() => extract(k));
    const [, tc] = await time(() => v.flush());
    report(`first commit (${store})`, `${ms(tc)}; layer ${newest(store, v)} (writing the files in: ${ms(tx)})`);
    if (compress) {
      a = k;
      va = v;
    } else {
      await v.close();
      k.stop();
    }
  }

  // --- a commit after 12 files changed --------------------------------------------------------
  for (let i = 0; i < 10; i++) {
    const p = `/root/project/src/m1/f${i}.js`;
    const old = await a!.readFile(p);
    const next = new Uint8Array(old.length + 7);
    next.set(old);
    next.set(new TextEncoder().encode('change\n'), old.length);
    a!.writeFile(p, next);
  }
  a!.vfs.unlink(a!.hostCtx, a!.hostCred, a!.vfs.root, '/root/project/src/m2/f1.js', null);
  a!.writeFile('/root/project/src/new.js', 'new\n');
  const [, t12] = await time(() => va!.flush());
  report('commit after 12 files changed', `${ms(t12)}; layer ${newest('deflated', va!)}`);
  await va!.close();
  a!.stop();

  // --- a mount in a fresh kernel, and reading all of it ------------------------------------------
  // In a function of its own: a suspended frame would keep the kernel measured before alive.
  const remount = async (store: string): Promise<void> => {
    const before = memory();
    const rssBefore = rss();
    const k = createKernel(quiet);
    const [v, tm] = await time(() => mounted(k, store));
    const mm = memory();
    report(`mount (${store}) until usable`, `${ms(tm)}; ${v.status().layers} layers; +${MB(mm - before)} (RSS +${MB(rss() - rssBefore)})`);
    const all = filesOf(v.fs.root);
    const [bytes, tr] = await time(async () => {
      let n = 0;
      for (const p of all) n += (await k.readFile(p)).length;
      return n;
    });
    report(`  then read all ${all.length} files (${store})`, `${ms(tr)}; ${MB(bytes)}; +${MB(memory() - before)} (RSS +${MB(rss() - rssBefore)})`);
    await v.close();
    k.stop();
  };
  for (const store of ['deflated', 'stored']) {
    await settle();
    await remount(store);
  }

  // --- a merge of the whole tree, once most of what is stored is garbage, in a fresh mount (files not read yet) ---
  {
    const k = createKernel(quiet);
    const v = await mounted(k, 'deflated');
    k.writeFile('/root/garbage', new Uint8Array(mib * 1.1 * 1048576));
    await v.flush();
    k.vfs.unlink(k.hostCtx, k.hostCred, k.vfs.root, '/root/garbage', null);
    await v.flush();
    k.writeFile('/root/one-more', 'x');
    const [, tg] = await time(() => v.flush());
    report('merge of the whole tree (deflated, files read from the layers)', `${ms(tg)}; ${v.status().layers} layer, ${newest('deflated', v)}`);
    await v.close();
    k.stop();
  }
}

/** 200 commits of a dozen files each: how many layers there are, what the merges write, and a mount after them. */
async function commits(): Promise<void> {
  const { k, v } = await project('commits');
  const trend: number[] = [];
  let all = 0;
  let merged = 0;
  let merges = 0;
  const [, tc] = await time(async () => {
    for (let i = 0; i < 200; i++) {
      await dozen(k, i);
      const before = v.layerNames();
      await v.flush();
      const bytes = added('commits', v, before);
      all += bytes;
      if (v.status().layers <= before.length) {
        merges++;
        merged += bytes;
      }
      trend.push(v.status().layers);
    }
  });
  report('200 commits of a dozen files (deflated)', `${ms(tc)}; layers ${trend.filter((_, i) => i % 20 === 19).join(' ')} (every 20th)`);
  report('  written by them', `${MB(all)}; ${merges} of them merged, writing ${MB(merged)}`);
  await v.close();
  k.stop();
  await settle();
  const k2 = createKernel(quiet);
  const [v2, tm] = await time(() => mounted(k2, 'commits'));
  report('  then a mount until usable', `${ms(tm)}; ${v2.status().layers} layers`);
  await v2.close();
  k2.stop();
}

/** The project read whole with limits.fsBytes of 64 MiB: what is held in memory, then writing 32 MiB, then reading again. */
async function bounded(): Promise<void> {
  {
    const { k, v } = await project('bounded');
    await v.close();
    k.stop();
  }
  await settle();
  const before = memory();
  const k = createKernel({ ...quiet, limits: { fsBytes: 64 << 20 } });
  const held = () => k.limits.fsUsed;
  const v = await mounted(k, 'bounded');
  const all = filesOf(v.fs.root);
  let most = held();
  const [bytes, tr] = await time(async () => {
    let n = 0;
    for (const p of all) {
      n += (await k.readFile(p)).length;
      most = Math.max(most, held());
    }
    return n;
  });
  report('read all with fsBytes 64 MiB (deflated)', `${ms(tr)}; ${MB(bytes)}; fsBytes in use at most ${MB(most)}, ${MB(held())} after; +${MB(memory() - before)}`);
  const write = await time(() => k.writeFile('/root/new.bin', new Uint8Array(32 << 20).fill(1))).then(
    ([, t]) => `${ms(t)}; fsBytes in use ${MB(held())}`,
    (err: Error) => err.message,
  );
  report('  then write 32 MiB', write);
  const [, again] = await time(async () => {
    for (const p of all.slice(0, 1000)) await k.readFile(p);
  });
  report('  then read the first 1000 files again', `${ms(again)}; fsBytes in use ${MB(held())}`);
  await v.close();
  k.stop();
}

/** A file of 256 MiB, then 1 MiB of it changed, or 1 MiB appended to it, and committed (stored): what each commit writes. */
async function big(): Promise<void> {
  const k = createKernel(quiet);
  const v = await mounted(k, 'big', false);
  const MiB = 1048576;
  const fill = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(n, at + 65536)));
    return out;
  };
  k.writeFile('/root/big.bin', fill(256 * MiB));
  let before = v.layerNames();
  const [, t0] = await time(() => v.flush());
  report('a 256 MiB file, committed (stored)', `${ms(t0)}; ${MB(added('big', v, before))}`);
  for (const [what, at] of [
    ['1 MiB of it changed', 100 * MiB],
    ['1 MiB of it changed', 3 * MiB + 12345],
    ['1 MiB appended', -1],
    ['1 MiB appended', -1],
  ] as const) {
    const f = await k.vfs.open(k.hostCtx, k.hostCred, k.vfs.root, '/root/big.bin', O_RDWR, 0, null);
    f.ref();
    await f.pwriteAsync(fill(MiB), at < 0 ? f.inode!.size : at);
    f.unref();
    before = v.layerNames();
    const [, t] = await time(() => v.flush());
    report(`  then ${what}, committed`, `${ms(t)}; ${MB(added('big', v, before))}; ${v.status().layers} layers`);
  }
  await v.close();
  k.stop();
}
