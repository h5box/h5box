#!/usr/bin/env node
// Measures snapshots in Chromium (docs/snapshots.md), as the Node bench does
// (tests/integration/snapshot-bench.ts): a box booted from the demo's image
// with a project (git, 300 sources) and a 20,000-file, 200 MiB node_modules;
// checkpoint, rollback, export, boot from the export, clone. Memory: the
// kernel workers' V8 heaps (DevTools protocol, after collecting garbage) and
// the browser's resident memory (all its processes, RssAnon + RssShmem).
//
// Usage: npm run build && node tests/e2e/snapshot-bench.mjs [files] [MiB]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { projectTar } from './snapshot-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const demoDir = path.join(root, 'demo');
if (!fs.existsSync(path.join(demoDir, 'apps', 'git.wasm'))) {
  console.log('needs demo/apps (busybox, git)');
  process.exit(0);
}
const files = Number(process.argv[2] ?? 20000);
const mib = Number(process.argv[3] ?? 200);
const fixture = projectTar({ files, bytes: mib * 1048576 });
const tarFile = path.join(demoDir, 'snapshot-fixture.tar');
fs.writeFileSync(tarFile, fixture.tar);

const server = createServer(demoDir);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-snapbench-'));
const context = await chromium.launchPersistentContext(profile, { headless: true });
const page = context.pages()[0] ?? (await context.newPage());

// --- memory -------------------------------------------------------------------------------------
const read = (file) => {
  try {
    return fs.readFileSync(file, 'latin1');
  } catch {
    return '';
  }
};
/** Resident anonymous and shared memory of the browser's processes. */
function browserRss() {
  const all = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p));
  const parent = new Map(all.map((p) => [p, read(`/proc/${p}/stat`).replace(/^.*\) \S+ /, '').split(' ')[0]]));
  const ours = new Set(all.filter((p) => read(`/proc/${p}/cmdline`).includes(profile)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [p, pp] of parent) {
      if (ours.has(p) || !ours.has(pp)) continue;
      ours.add(p);
      grew = true;
    }
  }
  let sum = 0;
  for (const p of ours) {
    const status = read(`/proc/${p}/status`);
    const kib = (key) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)?.[1] ?? 0);
    sum += (kib('RssAnon') + kib('RssShmem')) * 1024;
  }
  return sum;
}

const cdp = await context.newCDPSession(page);
const workers = new Map(); // sessionId -> url
let nextId = 0;
const answers = new Map();
cdp.on('Target.receivedMessageFromTarget', (e) => {
  const m = JSON.parse(e.message);
  answers.get(m.id)?.(m.result ?? null);
});
cdp.on('Target.attachedToTarget', (e) => {
  if (e.targetInfo.type === 'worker') workers.set(e.sessionId, e.targetInfo.url);
});
cdp.on('Target.detachedFromTarget', (e) => workers.delete(e.sessionId));
await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
const ask = (sessionId, method) =>
  new Promise((resolve) => {
    const id = ++nextId;
    answers.set(id, resolve);
    cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method }) }).catch(() => resolve(null));
    setTimeout(() => resolve(null), 5000);
  });
/** Used V8 heap of each kernel worker, after collecting garbage, by session. */
async function kernelHeaps() {
  const out = new Map();
  for (const [sessionId, url] of workers) {
    if (!url.includes('kernel.worker')) continue;
    await ask(sessionId, 'HeapProfiler.collectGarbage');
    const u = await ask(sessionId, 'Runtime.getHeapUsage');
    // File contents are ArrayBuffers: outside the JS heap proper.
    if (u) out.set(sessionId, u.usedSize + (u.backingStorageSize ?? 0));
  }
  return out;
}
const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
const MB = (n) => `${(n / 1048576).toFixed(1)} MiB`;
const ms = (n) => `${n.toFixed(n < 10 ? 1 : 0)} ms`;
const rows = [];
const report = (what, value) => {
  rows.push([what, value]);
  console.log(`${what}: ${value}`);
};
const settle = async () => {
  await page.evaluate(() => new Promise((r) => setTimeout(r, 500)));
  await kernelHeaps();
};

try {
  await page.goto(`${base}?rootfs=rootfs.h5img`);
  await page.waitForFunction(() => window.h5box && window.boot, null, { timeout: 60000 });
  await page.evaluate(() => window.h5box.shutdown());
  await settle();
  const rss0 = browserRss();

  // --- the state ---------------------------------------------------------------------------------
  const prep = await page.evaluate(async () => {
    const env = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b' };
    const sh = async (box, cmd) => {
      const r = await box.exec(cmd, { env, timeoutMs: 600000 });
      if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.exitCode} ${r.stderr}`);
      return r.stdout;
    };
    window.sh = sh;
    window.listing = (box) =>
      sh(box, 'cd /root/project && find . | sort | md5sum && cat src/m3/f7.js node_modules/pkg-17/lib/file3.js | md5sum && git status --short | wc -l');
    const t0 = performance.now();
    const box = await window.boot({ rootfs: 'rootfs.h5img' });
    window.a = box;
    const tar = new Uint8Array(await (await fetch('snapshot-fixture.tar')).arrayBuffer());
    await box.writeFile('/tmp/fixture.tar', tar);
    await sh(box, 'cd /root && tar -xf /tmp/fixture.tar && rm /tmp/fixture.tar');
    await sh(box, 'cd /root/project && git init -q && git add -A && git commit -qm init');
    const t1 = performance.now();
    window.expected = await window.listing(box);
    const t2 = performance.now();
    await sh(box, 'cat /root/project/node_modules/*/lib/*.js | wc -c');
    return { prep: t1 - t0, read: performance.now() - t2 };
  });
  await settle();
  const heapA = await kernelHeaps();
  const sessionA = [...heapA.keys()][0];
  report('state', `${fixture.sources} sources in git, ${fixture.modules} files / ${MB(fixture.moduleBytes)} in node_modules`);
  report('boot + extract + git commit', `${ms(prep.prep)}; kernel heap ${MB(sum(heapA))}, browser +${MB(browserRss() - rss0)}`);
  report('read all of node_modules in the box that made it', ms(prep.read));

  // --- checkpoints and rollback --------------------------------------------------------------------
  const cps = await page.evaluate(async () => {
    const a = window.a;
    const out = {};
    let t = performance.now();
    window.s1 = await a.snapshot();
    out.s1 = { ms: performance.now() - t, kernel: window.s1.ms, inodes: window.s1.inodes, recorded: window.s1.recorded };
    t = performance.now();
    const again = await a.snapshot();
    out.again = { ms: performance.now() - t, recorded: again.recorded };
    await a.dropSnapshot(again.id);
    await window.sh(a, 'cd /root/project && for i in 0 1 2 3 4 5 6 7 8 9; do echo change >> src/m1/f$i.js; done && rm src/m2/f1.js && echo new > src/new.js');
    t = performance.now();
    window.s2 = await a.snapshot();
    out.s2 = { ms: performance.now() - t, recorded: window.s2.recorded };
    t = performance.now();
    const r = await a.restoreSnapshot(window.s1.id);
    out.r1 = { ms: performance.now() - t, changed: r.changed };
    out.ok1 = (await window.listing(a)) === window.expected;
    return out;
  });
  const heapS1 = await kernelHeaps();
  report('checkpoint 1 (all records)', `${ms(cps.s1.ms)} (kernel ${ms(cps.s1.kernel)}); ${cps.s1.inodes} inodes; kernel heap +${MB(heapS1.get(sessionA) - heapA.get(sessionA))} with two`);
  report('checkpoint 2 (nothing changed)', `${ms(cps.again.ms)}; ${cps.again.recorded} records`);
  report('checkpoint after editing 12 files', `${ms(cps.s2.ms)}; ${cps.s2.recorded} records`);
  report('rollback of 12 files', `${ms(cps.r1.ms)}; ${cps.r1.changed} changes; same tree: ${cps.ok1}`);

  const big = await page.evaluate(async () => {
    const a = window.a;
    await a.writeFile('/root/big.bin', new Uint8Array(64 << 20).fill(7));
    const s = await a.snapshot();
    let t = performance.now();
    await window.sh(a, 'echo x >> /root/big.bin');
    const first = performance.now() - t;
    t = performance.now();
    await window.sh(a, 'echo x >> /root/big.bin');
    const next = performance.now() - t;
    await a.dropSnapshot(s.id);
    await window.sh(a, 'rm /root/big.bin');
    return { first, next };
  });
  report('first append to a 64 MiB file after a checkpoint (copies it) / the next', `${ms(big.first)} / ${ms(big.next)}`);

  const large = await page.evaluate(async () => {
    const a = window.a;
    let t = performance.now();
    await window.sh(a, 'cd /root/project && rm -rf node_modules && git checkout -q -b other && echo x > src/m0/f0.js && git commit -qam x');
    const tar = new Uint8Array(await (await fetch('snapshot-fixture.tar')).arrayBuffer());
    await a.writeFile('/tmp/fixture.tar', tar);
    await window.sh(a, 'cd /root && tar -xf /tmp/fixture.tar project/node_modules && rm /tmp/fixture.tar');
    const reinstall = performance.now() - t;
    t = performance.now();
    const r = await a.restoreSnapshot(window.s1.id);
    const ms = performance.now() - t;
    const ok = (await window.listing(a)) === window.expected;
    await a.dropSnapshot(window.s2.id);
    return { reinstall, ms, changed: r.changed, ok };
  });
  report('rollback of all of node_modules and a branch', `${ms(large.ms)}; ${large.changed} changes; same tree: ${large.ok}`);
  await settle();
  const heapAfter = await kernelHeaps();
  report('kernel heap with checkpoint 1, after the rollback', MB(heapAfter.get(sessionA)));

  // --- export ----------------------------------------------------------------------------------
  const rssE0 = browserRss();
  const ex = await page.evaluate(async () => {
    const a = window.a;
    // How long the box takes to answer a call meanwhile: the slowest of a call every 20 ms.
    const answering = (work) => {
      let done = false;
      const pings = (async () => {
        let worst = 0;
        while (!done) {
          const t0 = performance.now();
          await a.readFile('/etc/hostname');
          worst = Math.max(worst, performance.now() - t0);
          await new Promise((r) => setTimeout(r, 20));
        }
        return worst;
      })();
      return work.finally(() => (done = true)).then(async (out) => ({ out, worst: await pings }));
    };
    let t = performance.now();
    const { out: c, worst } = await answering(a.exportSnapshot(window.s1.id, { compress: true }));
    const compressed = performance.now() - t;
    t = performance.now();
    const s = await a.exportSnapshot(window.s1.id, { compress: false });
    const stored = performance.now() - t;
    window.blobs = { compressed: c.blob, stored: s.blob };
    return { compressed, worst, stored, cSize: c.blob.size, sSize: s.blob.size, entries: c.entries };
  });
  report('export, compressed', `${ms(ex.compressed)}; ${MB(ex.cSize)}, ${ex.entries} entries; a call meanwhile answered in ${ms(ex.worst)} at worst`);
  report('export, stored', `${ms(ex.stored)}; ${MB(ex.sSize)}; browser +${MB(browserRss() - rssE0)} with both Blobs`);

  // --- boot from the export, clone --------------------------------------------------------------------
  for (const kind of ['compressed', 'stored']) {
    await settle();
    const rssB0 = browserRss();
    const before = await kernelHeaps();
    const b = await page.evaluate(async (kind) => {
      let t = performance.now();
      const box = await window.boot({ rootfs: 'rootfs.h5img', snapshot: window.blobs[kind] });
      await window.sh(box, 'true');
      const boot = performance.now() - t;
      t = performance.now();
      await window.sh(box, 'cd /root/project && git status --short');
      const status = performance.now() - t;
      const ok = (await window.listing(box)) === window.expected;
      window.b = box;
      return { boot, status, ok };
    }, kind);
    await settle();
    const after = await kernelHeaps();
    const newHeap = [...after].filter(([s]) => !before.has(s)).reduce((n, [, v]) => n + v, 0);
    report(`boot from export (${kind}) to a shell`, `${ms(b.boot)}; git status ${ms(b.status)}; same tree: ${b.ok}; its kernel heap ${MB(newHeap)}, browser +${MB(browserRss() - rssB0)}`);
    const r = await page.evaluate(async () => {
      const t = performance.now();
      await window.sh(window.b, 'cat /root/project/node_modules/*/lib/*.js | wc -c');
      return performance.now() - t;
    });
    await settle();
    const after2 = await kernelHeaps();
    const heap2 = [...after2].filter(([s]) => !before.has(s)).reduce((n, [, v]) => n + v, 0);
    report(`  then read all of node_modules (${kind})`, `${ms(r)}; its kernel heap ${MB(heap2)}, browser +${MB(browserRss() - rssB0)}`);
    await page.evaluate(() => window.b.shutdown());
  }
  await page.evaluate(() => {
    delete window.blobs;
  });
  await settle();
  {
    const rssC0 = browserRss();
    const before = await kernelHeaps();
    const c = await page.evaluate(async () => {
      let t = performance.now();
      const { blob } = await window.a.exportSnapshot(null, { compress: false });
      const box = await window.boot({ rootfs: 'rootfs.h5img', snapshot: blob });
      await window.sh(box, 'true');
      const clone = performance.now() - t;
      t = performance.now();
      await window.sh(box, 'cd /root/project && git status --short');
      window.c = box;
      return { clone, status: performance.now() - t };
    });
    await settle();
    const after = await kernelHeaps();
    const newHeap = [...after].filter(([s]) => !before.has(s)).reduce((n, [, v]) => n + v, 0);
    report('clone (export stored + boot) to a shell', `${ms(c.clone)}; then git status ${ms(c.status)}; its kernel heap ${MB(newHeap)}, browser +${MB(browserRss() - rssC0)} (Blob included)`);
  }
} finally {
  await context.close();
  server.close();
  fs.rmSync(tarFile, { force: true });
  fs.rmSync(profile, { recursive: true, force: true });
}
console.log('\n| | Chromium |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
