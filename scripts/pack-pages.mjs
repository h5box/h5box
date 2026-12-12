#!/usr/bin/env node
// Packs the demo (demo/, after `node scripts/build.mjs`) as a static site for Cloudflare Pages, as h5box.dev serves it.
//
//   site-dist/           demo/index.html (the desktop), dev.html, the portal scripts, demo/dist/, the replays' data (replay-data/);
//                        _headers: what scripts/serve.mjs sends (COOP and COEP everywhere; frame.html embeddable and
//                        isolated by itself; portal.sw.js allowed to control the whole origin);
//                        _redirects: the two images, too big for Pages (25 MiB a file), 302 to where --image-base
//                        keeps them (an R2 bucket on a domain of its own that answers CORS, Range and
//                        Cross-Origin-Resource-Policy: cross-origin, docs/architecture.md).
//
// The images are named by their SHA-256 under --image-base (<base>/<sha256>/desktop.h5img), so a deploy never changes
// an image that a page of the one before still reads: upload them first (--print-uploads lists the keys).
//
// Usage: node scripts/pack-pages.mjs --image-base https://assets.example.com [--out site-dist] [--print-uploads]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demo = path.join(root, 'demo');
const IMAGES = ['desktop.h5img', 'rootfs.h5img'];
const PAGES_FILE_LIMIT = 25 * 1024 * 1024;

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : fallback;
};
const out = path.resolve(root, opt('--out', 'site-dist'));
const base = opt('--image-base', '')?.replace(/\/+$/, '');
if (!/^https:\/\/[^/]+/.test(base ?? '')) throw new Error('--image-base https://<host>[/<prefix>] is required: where the images are kept');

const missing = ['index.html', 'dev.html', 'portal.sw.js', 'dist/computer.js', 'dist/main.js', ...IMAGES].filter((f) => !fs.existsSync(path.join(demo, f)));
if (missing.length) throw new Error(`demo/ lacks ${missing.join(', ')}: run node scripts/build.mjs first`);

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const images = IMAGES.map((name) => {
  const file = path.join(demo, name);
  const hash = sha256(file);
  return { name, file, size: fs.statSync(file).size, key: `${hash}/${name}` };
});

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
// The pages, the Service Worker, and what the pages point at: the icons, the wordmark (icons/), the manifest.
for (const f of ['index.html', 'dev.html', 'vulkan-bench.html', 'portal.sw.js', 'portal.capture.js', 'portal.agent.js', 'favicon.ico', 'favicon.svg', 'apple-touch-icon.png', 'manifest.json']) {
  if (fs.existsSync(path.join(demo, f))) fs.copyFileSync(path.join(demo, f), path.join(out, f));
}
fs.cpSync(path.join(demo, 'dist'), path.join(out, 'dist'), { recursive: true });
fs.cpSync(path.join(demo, 'icons'), path.join(out, 'icons'), { recursive: true });
// The public data the replays analyse (demo/replay-data), fetched by the page when one plays.
fs.cpSync(path.join(demo, 'replay-data'), path.join(out, 'replay-data'), { recursive: true });
// Each file the pages name (src=, href=) is in the package: a missing one would come back as the 404 page, a broken picture.
for (const page of ['index.html', 'dev.html', 'vulkan-bench.html']) {
  const html = fs.readFileSync(path.join(out, page), 'utf8');
  const lost = [...html.matchAll(/(?:src|href)="([^":#?]+)"/g)].map((m) => m[1]).filter((f) => !f.startsWith('/') && !fs.existsSync(path.join(out, f)));
  if (lost.length) throw new Error(`${page} names files the package lacks: ${lost.join(', ')}`);
}

const big = [];
for (const entry of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const file = path.join(entry.parentPath, entry.name);
  if (fs.statSync(file).size > PAGES_FILE_LIMIT) big.push(path.relative(out, file));
}
if (big.length) throw new Error(`over Pages' 25 MiB a file: ${big.join(', ')}`);

const NO_CACHE = '  Cache-Control: no-cache';
fs.writeFileSync(
  path.join(out, '_headers'),
  [
    '/*',
    '  Cross-Origin-Opener-Policy: same-origin',
    '  Cross-Origin-Embedder-Policy: require-corp',
    '  Cross-Origin-Resource-Policy: same-origin',
    '  X-Content-Type-Options: nosniff',
    '',
    // Pages serves /x.html at /x: the frame page is asked for by both.
    ...['/dist/frame.html', '/dist/frame'].flatMap((p) => [
      p,
      '  ! Cross-Origin-Resource-Policy',
      '  Cross-Origin-Resource-Policy: cross-origin',
      '  Document-Isolation-Policy: isolate-and-require-corp',
      '',
    ]),
    ...['/portal.sw.js', '/dist/portal.sw.js'].flatMap((p) => [p, '  Service-Worker-Allowed: /', NO_CACHE, '']),
  ].join('\n'),
);
fs.writeFileSync(path.join(out, '_redirects'), images.map((i) => `/${i.name} ${base}/${i.key} 302`).join('\n') + '\n');

let files = 0;
let bytes = 0;
for (const entry of fs.readdirSync(out, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  files++;
  bytes += fs.statSync(path.join(entry.parentPath, entry.name)).size;
}
console.log(`${path.relative(root, out)}/: ${files} files, ${(bytes / 1048576).toFixed(1)} MiB`);
for (const i of images) console.log(`  /${i.name} -> ${base}/${i.key} (${(i.size / 1048576).toFixed(1)} MiB)`);
if (argv.includes('--print-uploads')) for (const i of images) console.log(`upload\t${path.relative(root, i.file)}\t${i.key}`);
