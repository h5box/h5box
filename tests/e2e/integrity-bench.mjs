#!/usr/bin/env node
// What checking images costs in Chromium (scripts/serve.mjs): boot to a shell
// from the demo's image, and reading every chunk of an image of 50 MiB
// (200 chunks of 256 KiB, incompressible), each with the image cache empty
// (cold: from the server) and full (warm: from the Cache API), three times,
// median. With images that pin their chunks by SHA-256 (version 3), once
// without and once with the image's SHA-256 given (rootfsSha256,
// mountImage(url, { sha256 })); older images are measured without. Then
// boots to a shell with the cache full on a network of 40 ms and 10 Mbit/s
// (DevTools' throttling, which the kernel worker's requests get too), and what
// the server sent of the image for them: a 304 when the browser's HTTP cache
// has its header and index.
//
// Usage: npm run build && node tests/e2e/integrity-bench.mjs

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../scripts/serve.mjs';
import { buildImage } from '../../tools/mkimage.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const demoDir = path.join(root, 'demo');
const RUNS = 3;

let seed = 0x9e3779b9;
const noise = (n) =>
  Uint8Array.from({ length: n }, () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed & 0xff;
  });
const FILES = 50;
const big = buildImage({ entries: Array.from({ length: FILES }, (_, i) => ({ path: `/bench/f${i}.bin`, data: noise(1 << 20) })) });
const bigName = 'integrity-bench.h5img';
fs.writeFileSync(path.join(demoDir, bigName), big.image);
const demoFile = path.join(demoDir, 'rootfs.h5img');
if (!fs.existsSync(demoFile)) throw new Error('run `npm run build` first');
const demo = fs.readFileSync(demoFile);
// The digest of an image (header and index), where its version pins its chunks (3; a tree of before has 1).
const version = (bytes) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(8, true);
const digestOf = (bytes) => {
  if (version(bytes) < 3) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const end = Number(view.getBigUint64(16, true) + view.getBigUint64(24, true));
  return createHash('sha256').update(bytes.subarray(0, end)).digest('hex');
};

const server = createServer(demoDir);
const sent = [];
server.on('request', (req, res) => {
  if (req.url.split('?')[0].endsWith('/rootfs.h5img')) res.on('finish', () => sent.push(`${res.statusCode} ${res.getHeader('content-length') ?? 0}`));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const browser = await chromium.launch();
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

try {
  const page = await browser.newPage();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await page.goto(base);
  await page.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
  const variants = [null];
  const demoSha = digestOf(demo);
  const bigSha = digestOf(big.image);
  if (demoSha && bigSha) variants.push({ demo: demoSha, big: bigSha });
  console.log(`chromium ${browser.version()}; demo image version ${version(demo)}, ${demo.length} bytes; bench image ${big.image.length} bytes, ${big.chunks} chunks`);
  for (const sha of variants) {
    for (const cold of [true, false]) {
      // The browser's HTTP cache too: a cold boot has nothing of the image anywhere.
      if (cold) await cdp.send('Network.clearBrowserCache');
      const r = await page.evaluate(
        async ({ cold, sha, bigName, files, runs }) => {
          const timed = async (fn) => {
            if (cold) await caches.delete('h5box-images');
            const t = performance.now();
            await fn();
            return performance.now() - t;
          };
          const shell = [];
          const read = [];
          for (let i = 0; i < runs; i++) {
            let box;
            shell.push(
              await timed(async () => {
                box = await window.boot({ rootfs: 'rootfs.h5img', ...(sha ? { rootfsSha256: sha.demo } : {}) });
                const r = await box.exec(['/bin/sh', '-c', 'echo ready']);
                if (r.stdout !== 'ready\n') throw new Error(JSON.stringify(r));
              }),
            );
            await box.shutdown();
            box = await window.boot({});
            read.push(
              await timed(async () => {
                await box.mountImage(bigName, sha ? { sha256: sha.big } : undefined);
                const sizes = await Promise.all(Array.from({ length: files }, (_, f) => box.readFile(`/bench/f${f}.bin`).then((d) => d.length)));
                if (sizes.some((n) => n !== 1 << 20)) throw new Error(`sizes ${sizes}`);
              }),
            );
            await box.shutdown();
          }
          return { shell, read };
        },
        { cold, sha, bigName, files: FILES, runs: RUNS },
      );
      const what = `${sha ? 'with SHA-256 given' : 'without a digest'}, ${cold ? 'cold' : 'warm'}`;
      const ms = (xs) => `${Math.round(median(xs))} ms (${xs.map((x) => Math.round(x)).join(' / ')})`;
      console.log(`${what.padEnd(34)} boot to shell ${ms(r.shell)}; read 50 MiB ${ms(r.read)}`);
    }
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 40, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 });
    const shell = [];
    const mark = sent.length;
    for (let i = 0; i < RUNS; i++) {
      shell.push(
        await page.evaluate(async (sha) => {
          const t = performance.now();
          const box = await window.boot({ rootfs: 'rootfs.h5img', ...(sha ? { rootfsSha256: sha.demo } : {}) });
          const r = await box.exec(['/bin/sh', '-c', 'echo ready']);
          if (r.stdout !== 'ready\n') throw new Error(JSON.stringify(r));
          const ms = performance.now() - t;
          await box.shutdown();
          return ms;
        }, sha),
      );
    }
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    const what = `${sha ? 'with SHA-256 given' : 'without a digest'}, warm, 40 ms 10 Mbit/s`;
    console.log(`${what.padEnd(34)} boot to shell ${Math.round(median(shell))} ms (${shell.map(Math.round).join(' / ')}); the server sent ${[...new Set(sent.slice(mark))].join(', ')}`);
  }
} finally {
  await browser.close();
  server.close();
  fs.rmSync(path.join(demoDir, bigName), { force: true });
}
