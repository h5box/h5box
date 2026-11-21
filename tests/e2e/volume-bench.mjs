#!/usr/bin/env node
// Measures volumes in Chromium (docs/volumes.md), as the Node bench does
// (tests/integration/volume-bench.ts): the project of the snapshot
// measurements (300 sources and a 20,000-file, 200 MiB node_modules) extracted
// into a volume at /root kept in IndexedDB (indexedDbVolumeStore); the first
// commit, deflated and stored; one after 12 files changed; the page reloaded
// and the volume mounted again until it is usable; reading all of it. The
// browser's data directory is a temporary directory of this machine (on its
// disk unless that is a memory filesystem).
//
// Usage: npm run build && node tests/e2e/volume-bench.mjs [files] [MiB]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveEmbedders } from './embedders.mjs';
import { serveHostFiles } from './host-files.mjs';
import { projectTar } from './snapshot-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
if (!fs.existsSync(path.join(root, 'demo/apps/busybox.wasm'))) {
  console.log('needs demo/apps (busybox)');
  process.exit(0);
}
const files = Number(process.argv[2] ?? 20000);
const mib = Number(process.argv[3] ?? 200);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-volbench-'));
const fixture = projectTar({ files, bytes: mib * 1048576 });
const tarFile = path.join(work, 'fixture.tar');
fs.writeFileSync(tarFile, fixture.tar);
const host = await serveHostFiles((p) => (p === '/fixture.tar' ? tarFile : null));
const pages = await serveEmbedders(root);
const profile = path.join(work, 'profile');
const context = await chromium.launchPersistentContext(profile, { headless: true });
const page = context.pages()[0] ?? (await context.newPage());

const MB = (n) => `${(n / 1048576).toFixed(1)} MiB`;
const ms = (n) => `${n.toFixed(n < 10 ? 1 : 0)} ms`;
const rows = [];
const report = (what, value) => {
  rows.push([what, value]);
  console.log(`${what}: ${value}`);
};

/** In the page: boot() with the demo's image, the store, a shell that must succeed, a timer. */
async function setup() {
  const { boot, indexedDbVolumeStore } = await import('/dist/h5box.js');
  window.boot = () => boot({ rootfs: '/demo/rootfs.h5img' });
  window.store = indexedDbVolumeStore;
  window.sh = async (box, cmd) => {
    const r = await box.exec(cmd, { timeoutMs: 1_200_000 });
    if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.exitCode} ${r.stderr}`);
    return r.stdout;
  };
  window.time = async (fn) => {
    const t0 = performance.now();
    const out = await fn();
    return [out, performance.now() - t0];
  };
  window.stored = async (name) => {
    let n = 0;
    const s = indexedDbVolumeStore(name);
    for (const key of await s.list()) n += (await s.get(key)).size;
    return n;
  };
}
const LISTING = 'cd /root/project && find . | sort | md5sum && cat src/m3/f7.js node_modules/pkg-17/lib/file3.js | md5sum';

try {
  await page.goto(pages.pageAt());
  await page.evaluate(setup);
  report('state', `${fixture.sources} sources, ${fixture.modules} files / ${MB(fixture.moduleBytes)} in node_modules`);
  for (const compress of [true, false]) {
    const name = `bench-${compress ? 'deflated' : 'stored'}`;
    const r = await page.evaluate(
      async ([origin, name, compress, LISTING]) => {
        const box = await window.boot();
        await box.mount('/root', { type: 'volume', store: window.store(name), key: name, compress });
        await box.writeFile('/tmp/fixture.tar', new Uint8Array(await (await fetch(`${origin}/fixture.tar`)).arrayBuffer()));
        const [, extract] = await window.time(() => window.sh(box, 'cd /root && tar -xf /tmp/fixture.tar && rm /tmp/fixture.tar'));
        const [, first] = await window.time(() => box.sync());
        const firstBytes = await window.stored(name);
        await window.sh(box, 'cd /root/project && for i in 0 1 2 3 4 5 6 7 8 9; do echo change >> src/m1/f$i.js; done && rm src/m2/f1.js && echo new > src/new.js');
        const [, next] = await window.time(() => box.sync());
        const nextBytes = (await window.stored(name)) - firstBytes;
        const listing = await window.sh(box, LISTING);
        await box.shutdown();
        return { extract, first, firstBytes, next, nextBytes, listing };
      },
      [host.origin, name, compress, LISTING],
    );
    const how = compress ? 'deflated' : 'stored';
    report(`extract into the volume (${how})`, ms(r.extract));
    report(`first commit, ${how}`, `${ms(r.first)}; ${MB(r.firstBytes)} in IndexedDB`);
    report(`commit after 12 files changed (${how})`, `${ms(r.next)}; layer ${(r.nextBytes / 1024).toFixed(1)} KiB`);
    await page.reload();
    await page.evaluate(setup);
    const m = await page.evaluate(
      async ([name, LISTING]) => {
        const box = await window.boot();
        const t0 = performance.now();
        const info = await box.mount('/root', { type: 'volume', store: window.store(name), key: name });
        const mount = performance.now() - t0;
        await window.sh(box, 'ls /root/project/node_modules | wc -l');
        const usable = performance.now() - t0;
        const [listing, list] = await window.time(() => window.sh(box, LISTING));
        const [, read] = await window.time(() => window.sh(box, 'cat /root/project/node_modules/*/lib/*.js | wc -c'));
        const status = await box.volumeStatus('/root');
        await box.shutdown();
        return { mount, usable, list, read, listing, files: info.files, layers: status.layers };
      },
      [name, LISTING],
    );
    if (m.listing !== r.listing) throw new Error(`not the same tree after the reload (${how})`);
    report(`after a reload: mounted (${how}, ${m.layers} layers, ${m.files} files) / usable (ls)`, `${ms(m.mount)} / ${ms(m.usable)}`);
    report(`  then list and hash two files / read all of node_modules (${how})`, `${ms(m.list)} / ${ms(m.read)}`);
  }
} finally {
  await context.close();
  await Promise.all([host.close(), pages.close()]);
  fs.rmSync(work, { recursive: true, force: true });
}
console.log('\n| | Chromium |\n| --- | --- |');
for (const [k, v] of rows) console.log(`| ${k} | ${v} |`);
