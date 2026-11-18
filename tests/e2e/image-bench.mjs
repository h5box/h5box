#!/usr/bin/env node
// Measures root filesystem images in Chromium against scripts/serve.mjs: the
// demo's image and a generated one (the demo's files plus 10,010 more, ~60 MB).
// For each: image size against the size of its files, mount time, and what
// the server sends for a cold boot to the shell prompt, for one small file
// deep in the tree, and for a warm boot (a reload).
//
// Usage: npm run build && node tests/e2e/image-bench.mjs

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { buildImage, writeImage } from '../../tools/mkimage.mjs';
import { rootfsEntries } from '../../tools/mkrootfs.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const demoDir = path.join(root, 'demo');
const appsDir = path.join(demoDir, 'apps');

// --- the generated image -------------------------------------------------------------

let seed = 0x2545f491;
const random = () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) / 4294967296;
};
const WORDS = 'the of and to in is that for it as was with be by on not he this are or his from at which but have an they you were her she there would their we him been has when who will more no if out so said what up its about into than them can only other new some could time these two may then do first any my now such like our over man me even most made after also did many before must through back years where much your way well down should because each just those people'.split(' ');
const text = (n) => {
  let s = '';
  while (s.length < n) s += WORDS[Math.floor(random() * WORDS.length)] + (random() < 0.1 ? '\n' : ' ');
  return s.slice(0, n);
};
const noise = (n) => Uint8Array.from({ length: n }, () => Math.floor(random() * 256));

async function generatedEntries() {
  const entries = await rootfsEntries({ appsDir });
  for (let d = 0; d < 10; d++) {
    for (let s = 0; s < 10; s++) {
      for (let t = 0; t < 5; t++) {
        const dir = `/usr/share/gen/d${d}/s${s}/t${t}`;
        for (let f = 0; f < 20; f++) {
          // Mostly text, some incompressible data, sizes from 200 bytes to 15 KB.
          const size = Math.floor(200 + random() ** 2 * 15000);
          entries.push(f % 4 === 3 ? { path: `${dir}/f${f}.bin`, data: noise(size) } : { path: `${dir}/f${f}.txt`, data: text(size) });
        }
      }
    }
  }
  for (let i = 0; i < 10; i++) entries.push({ path: `/usr/share/gen/large/blob${i}.bin`, data: i % 2 ? noise(1 << 20) : text(1 << 20) });
  return entries;
}

// --- measuring -----------------------------------------------------------------------------

const server = createServer(demoDir);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const log = [];
server.on('request', (req, res) => {
  const name = req.url.split('?')[0].slice(1);
  if (!name.endsWith('.h5img')) return;
  res.on('finish', () => log.push({ name, status: res.statusCode, bytes: Number(res.getHeader('content-length') ?? 0) }));
});
const traffic = (name, from) => {
  const seen = log.slice(from).filter((e) => e.name === name);
  return `${seen.length} req, ${(seen.reduce((n, e) => n + e.bytes, 0) / 1024).toFixed(1)} KiB` +
    (seen.some((e) => e.status === 304) ? ` (${seen.filter((e) => e.status === 304).length}× 304)` : '');
};

const browser = await chromium.launch();
const prompt = (page) =>
  page.waitForFunction(() => {
    const b = window.xterm?.buffer.active;
    if (!b) return false;
    for (let i = 0; i < b.length; i++) if (/root@h5box.*# /.test(b.getLine(i).translateToString(true))) return true;
    return false;
  }, null, { timeout: 60000 });

async function measure(name, other, deepFile) {
  const out = {};
  let ctx = await browser.newContext();
  let page = await ctx.newPage();
  let mark = log.length;
  let t0 = performance.now();
  await page.goto(`${base}?rootfs=${name}`);
  await prompt(page);
  out.cold = `${traffic(name, mark)}, ${Math.round(performance.now() - t0)} ms to the prompt`;
  mark = log.length;
  const size = await page.evaluate((f) => window.h5box.readFile(f).then((d) => d.length), deepFile);
  out.deep = `${traffic(name, mark)} (${deepFile}, ${size} bytes)`;
  mark = log.length;
  t0 = performance.now();
  await page.reload();
  await prompt(page);
  out.warm = `${traffic(name, mark)}, ${Math.round(performance.now() - t0)} ms to the prompt`;
  await ctx.close();

  // Mount time: the page boots the other image; this one is new to the browser.
  ctx = await browser.newContext();
  page = await ctx.newPage();
  await page.goto(`${base}?rootfs=${other}`);
  await prompt(page);
  const mounts = await page.evaluate(async (url) => {
    const times = [];
    for (let i = 0; i < 3; i++) {
      const box = await window.boot({});
      const t = performance.now();
      const info = await box.mountImage(url);
      times.push({ kernel: info.mountMs, page: performance.now() - t, entries: info.entries });
      await box.shutdown();
    }
    return times;
  }, name);
  out.entries = mounts[0].entries;
  out.mount = mounts.map((m) => `${m.kernel.toFixed(0)} ms`).join(' / ') + ' (cold / warm / warm)';
  await ctx.close();
  return out;
}

const results = [];
try {
  const demo = buildImage({ entries: await rootfsEntries({ appsDir }) });
  const demoFile = path.join(demoDir, 'rootfs.h5img');
  if (!fs.existsSync(demoFile)) throw new Error('run `npm run build` first');
  const t = performance.now();
  const gen = writeImage(path.join(demoDir, 'bench.h5img'), { entries: await generatedEntries() });
  console.log(`generated image built in ${Math.round(performance.now() - t)} ms`);
  const mib = (n) => `${(n / 1048576).toFixed(2)} MiB`;
  results.push(['demo', `${demo.files} files, ${mib(demo.size)} -> ${mib(fs.statSync(demoFile).size)}`, await measure('rootfs.h5img', 'bench.h5img', '/srv/www/app.js')]);
  results.push(['generated', `${gen.files} files, ${mib(gen.size)} -> ${mib(gen.bytes)}`, await measure('bench.h5img', 'rootfs.h5img', '/usr/share/gen/d7/s3/t4/f2.txt')]);
} finally {
  await browser.close();
  server.close();
  fs.rmSync(path.join(demoDir, 'bench.h5img'), { force: true });
}
for (const [what, size, r] of results) {
  console.log(`\n${what}: ${size}, ${r.entries} entries`);
  console.log(`  mount         ${r.mount}`);
  console.log(`  cold boot     ${r.cold}`);
  console.log(`  deep file     ${r.deep}`);
  console.log(`  warm boot     ${r.warm}`);
}
