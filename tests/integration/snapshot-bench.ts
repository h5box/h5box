// Measures snapshots under Node (docs/snapshots.md): a box booted from the
// demo's image with a project (git, 300 sources) and a 20,000-file, 200 MiB
// node_modules; checkpoint, rollback, export, boot from the export, clone,
// and persistence of the same state for comparison.
//
// Usage: node tests/integration/snapshot-bench.ts [files] [MiB]

import v8 from 'node:v8';
import vm from 'node:vm';
import { createKernel, mountImage, run, MemoryPersistStore, type Kernel } from '../../src/node/index.ts';
import { Persistence } from '../../src/kernel/persist.ts';
import { Snapshots } from '../../src/kernel/snapshot.ts';
import { projectTar } from '../e2e/snapshot-fixture.mjs';
import { hasApp, rootfsImage } from './helpers.ts';

if (!hasApp('busybox') || !hasApp('git')) {
  console.log('needs demo/apps (busybox, git)');
  process.exit(0);
}
// --expose-gc on the command line would reach the process workers, which refuse it.
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const files = Number(process.argv[2] ?? 20000);
const mib = Number(process.argv[3] ?? 200);
const ENV = ['PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'HOME=/root', 'GIT_AUTHOR_NAME=a', 'GIT_AUTHOR_EMAIL=a@b', 'GIT_COMMITTER_NAME=a', 'GIT_COMMITTER_EMAIL=a@b'];
const sh = async (k: Kernel, script: string) => {
  const r = await run(k, { path: '/bin/sh', argv: ['sh', '-c', script], env: ENV, timeoutMs: 600000 });
  if (r.code !== 0) throw new Error(`${script}: ${r.code}\n${r.stderr}`);
  return r.stdout;
};
/** JS heap and ArrayBuffers, after collecting garbage (Blobs live outside: see rss()). */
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
/** Lets workers of stopped kernels go before measuring from a clean slate. */
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 200));
    gc();
  }
};
const MB = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;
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

const image = await rootfsImage(true);
const fixture = projectTar({ files, bytes: mib * 1048576 });
const quiet = { log: () => {} };

async function boot(withPersistence = false): Promise<{ kernel: Kernel; persistence: Persistence | null; store: MemoryPersistStore }> {
  const kernel = createKernel(quiet);
  await mountImage(kernel, image);
  const store = new MemoryPersistStore();
  const persistence = withPersistence ? new Persistence(kernel, store, ['/']) : null;
  return { kernel, persistence, store };
}

async function prepare(k: Kernel): Promise<void> {
  k.writeFile('/tmp/fixture.tar', fixture.tar);
  await sh(k, 'cd /root && tar -xf /tmp/fixture.tar && rm /tmp/fixture.tar');
  await sh(k, 'cd /root/project && git init -q && git add -A && git commit -qm init');
}

const listing = (k: Kernel) => sh(k, "cd /root/project && find . | sort | md5sum && cat src/m3/f7.js node_modules/pkg-17/lib/file3.js | md5sum && git status --short | wc -l");

// --- the state -----------------------------------------------------------------------------
const m0 = memory();
const { kernel: a } = await boot();
const m1 = memory();
const [, tPrep] = await time(() => prepare(a));
const m2 = memory();
const expected = await listing(a);
const [, tReadA] = await time(() => sh(a, 'cat /root/project/node_modules/*/lib/*.js | wc -c'));
report('read all of node_modules in the box that made it (contents in memory)', ms(tReadA));
report('state', `${fixture.sources} sources in git, ${fixture.modules} files / ${MB(fixture.moduleBytes)} in node_modules; tar ${MB(fixture.tar.length)}`);
report('boot (image) + extract + git commit', `${ms(tPrep)}; box memory ${MB(m1 - m0)} -> ${MB(m2 - m0)}`);

// --- checkpoints ---------------------------------------------------------------------------
const snaps = new Snapshots(a);
const [s1, t1] = await time(() => snaps.take());
const m3 = memory();
report('checkpoint 1 (all records)', `${ms(t1)}; ${s1.inodes} inodes, ${s1.recorded} records; +${MB(m3 - m2)}`);
const [s1b, t1b] = await time(() => snaps.take());
report('checkpoint 2 (nothing changed)', `${ms(t1b)}; ${s1b.recorded} records`);
snaps.drop(s1b.id);

await sh(a, 'cd /root/project && for i in 0 1 2 3 4 5 6 7 8 9; do echo change >> src/m1/f$i.js; done && rm src/m2/f1.js && echo new > src/new.js');
const [s2, t2] = await time(() => snaps.take());
const m4 = memory();
report('checkpoint after editing 12 files', `${ms(t2)}; ${s2.recorded} records; +${MB(m4 - m3)}`);
{
  a.writeFile('/root/big.bin', new Uint8Array(64 << 20).fill(7));
  const s = snaps.take();
  const [, tCow] = await time(() => sh(a, 'echo x >> /root/big.bin'));
  const [, tAgain] = await time(() => sh(a, 'echo x >> /root/big.bin'));
  report('first append to a 64 MiB file after a checkpoint (copies it) / the next', `${ms(tCow)} / ${ms(tAgain)}`);
  snaps.drop(s.id);
  await sh(a, 'rm /root/big.bin');
}

// --- rollback ----------------------------------------------------------------------------
const [r1, tr1] = await time(() => snaps.restore(s1.id));
report('rollback of 12 files', `${ms(tr1)}; ${r1.changed} changes`);
const afterSmall = await listing(a);
if (afterSmall !== expected) throw new Error(`rollback differs:\n${afterSmall}\n${expected}`);

const [, tReinstall] = await time(() => sh(a, 'cd /root/project && rm -rf node_modules && git checkout -q -b other && echo x > src/m0/f0.js && git commit -qam x'));
await sh(a, 'cd /root && cat /dev/null > /tmp/x');
a.writeFile('/tmp/fixture.tar', fixture.tar);
const [, tTar] = await time(() => sh(a, 'cd /root && tar -xf /tmp/fixture.tar project/node_modules && rm /tmp/fixture.tar'));
const m5 = memory();
report('reinstall node_modules + git branch (for the next rollback)', `${ms(tReinstall + tTar)}; retained by snapshots ${MB(snaps.retainedBytes())}; memory +${MB(m5 - m4)}`);
const [r2, tr2] = await time(() => snaps.restore(s1.id));
report('rollback of all of node_modules and a branch', `${ms(tr2)}; ${r2.changed} changes`);
const afterLarge = await listing(a);
if (afterLarge !== expected) throw new Error(`rollback differs:\n${afterLarge}\n${expected}`);
const m6 = memory();
report('memory after that rollback', `${MB(m6 - m0)} (box with checkpoints)`);
snaps.drop(s2.id);

// --- export --------------------------------------------------------------------------------
const r0 = rss();
const [e1, te1] = await time(() => snaps.export(s1.id, { compress: true }));
report('export, compressed', `${ms(te1)}; ${MB(e1.blob.size)}, ${e1.entries} entries, contents ${MB(e1.bytes)}`);
const [e2, te2] = await time(() => snaps.export(s1.id, { compress: false }));
report('export, stored', `${ms(te2)}; ${MB(e2.blob.size)}; process RSS +${MB(rss() - r0)} with both Blobs`);

// --- boot from the export ---------------------------------------------------------------------
for (const [label, blob] of [['compressed', e1.blob], ['stored', e2.blob]] as const) {
  await settle();
  const before = memory();
  const rssBefore = rss();
  const [b, tb] = await time(async () => {
    const k = createKernel(quiet);
    await mountImage(k, image);
    const info = await mountImage(k, blob);
    await sh(k, 'true');
    return { k, info };
  });
  const [, tStatus] = await time(() => sh(b.k, 'cd /root/project && git status --short'));
  const mb = memory();
  const got = await listing(b.k);
  if (got !== expected) throw new Error(`booted export differs:\n${got}\n${expected}`);
  report(`boot from export (${label}) to a shell`, `${ms(tb)} (layer mount ${ms(b.info.mountMs)}); then git status ${ms(tStatus)}; +${MB(mb - before)}`);
  const [, tRead] = await time(() => sh(b.k, 'cat /root/project/node_modules/*/lib/*.js | wc -c'));
  report(`  then read all of node_modules (${label})`, `${ms(tRead)}; +${MB(memory() - before)} (RSS +${MB(rss() - rssBefore)})`);
  b.k.stop();
}

// --- clone -------------------------------------------------------------------------------------
{
  await settle();
  const before = memory();
  const rssBefore = rss();
  const [c, tc] = await time(async () => {
    const out = await snaps.export(null, { compress: false });
    const k = createKernel(quiet);
    await mountImage(k, image);
    await mountImage(k, out.blob);
    await sh(k, 'true');
    return { k, out };
  });
  const mc = memory();
  report('clone (export stored + boot) to a shell', `${ms(tc)}; JS +${MB(mc - before)}, RSS +${MB(rss() - rssBefore)} (the Blob is ${MB(c.out.blob.size)})`);
  const [, tStatus] = await time(() => sh(c.k, 'cd /root/project && git status --short'));
  report('  then git status in the clone', `${ms(tStatus)}; JS +${MB(memory() - before)}`);
  c.k.stop();
}

// --- persistence of the same state, for comparison ------------------------------------------
{
  const { kernel: p, persistence, store } = await boot(true);
  await prepare(p);
  const [w, tw] = await time(() => persistence!.sync());
  let bytes = 0;
  for (const r of store.records.values()) bytes += r.data?.length ?? 0;
  report('persistence ["/"]: sync of the state', `${ms(tw)}; ${w.written} records, ${MB(bytes)}`);
  p.stop();
  await settle();
  const before = memory();
  const [, tl] = await time(async () => {
    const k = createKernel(quiet);
    await mountImage(k, image);
    const pr = new Persistence(k, store, ['/']);
    await pr.restore();
    await sh(k, 'true');
    k.stop();
  });
  report('persistence: boot and restore to a shell', `${ms(tl)}; memory while restored +${MB(memory() - before)} (all contents read in)`);
}
a.stop();
console.log('\n| | Node |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
process.exit(0);
