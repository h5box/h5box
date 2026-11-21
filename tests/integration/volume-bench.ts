// Measures volumes under Node (docs/volumes.md): the project of the snapshot
// measurements (300 sources and a 20,000-file, 200 MiB node_modules) put in a
// volume on a directory of the host; the first commit (deflated, stored), one
// after 12 files changed, a mount in a fresh kernel until it is usable and what
// it costs, reading all of it, and a merge. No programs are needed: the files
// are written through the kernel, as the tar would have them.
//
// Usage: node tests/integration/volume-bench.ts [files] [MiB]   (stores go under $TMPDIR)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { mountVolume, type Volume } from '../../src/kernel/fs/volume.ts';
import { MemDir, MemFile } from '../../src/kernel/fs/memfs.ts';
import { hostDirVolumeStore } from '../../src/node/volume-store.ts';
import { createKernel, type Kernel } from '../../src/node/index.ts';
import { projectTar } from '../e2e/snapshot-fixture.mjs';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const files = Number(process.argv[2] ?? 20000);
const mib = Number(process.argv[3] ?? 200);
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

try {
  report('state', `${fixture.sources} sources, ${fixture.modules} files / ${MB(fixture.moduleBytes)} in node_modules`);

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

  // --- a merge: the commit after the 24th layer, in a fresh mount (files not read yet) -------------
  {
    const k = createKernel(quiet);
    const v = await mounted(k, 'deflated');
    while (v.status().layers < 24) {
      k.writeFile(`/root/layer${v.status().layers}`, 'x');
      await v.flush();
    }
    k.writeFile('/root/one-more', 'x');
    const [, tg] = await time(() => v.flush());
    report('merge (deflated, files read from the layers)', `${ms(tg)}; ${v.status().layers} layer, ${newest('deflated', v)}`);
    await v.close();
    k.stop();
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('\n| | Node |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
process.exit(0);
