#!/usr/bin/env node
// Static server for the demo: / is the desktop (demo/index.html), /dev.html the developer view.
//
// h5box needs SharedArrayBuffer, which browsers only expose to
// cross-origin isolated pages. That means two response headers on the page
// (and its workers):
//
//   Cross-Origin-Opener-Policy: same-origin
//   Cross-Origin-Embedder-Policy: require-corp
//
// It also answers Range and If-None-Match requests, as production servers do:
// root filesystem images (*.h5img) are read in ranges and revalidated.
//
// A box in a frame on another origin (boot({ frame })) needs three more: its
// frame page (frame.html) is embedded by a page of another origin, so it says
// "Cross-Origin-Resource-Policy: cross-origin"; it also says
// "Document-Isolation-Policy: isolate-and-require-corp" (the value that goes
// with COEP's require-corp), which makes it cross-origin isolated by itself in
// Chromium 137 and later, so that the embedding page need not be; and the
// portal service worker next to it is allowed to control the whole origin
// ("Service-Worker-Allowed: /").
// http://127.0.0.1:<port> and http://localhost:<port> are two origins, so one
// server serves both the embedding page and the frame: the developer view with
// ?frame=http://localhost:<port>/dist/frame.html, opened at http://127.0.0.1:<port>/dev.html.
//
// Usage: node scripts/serve.mjs [--port 8080] [--root demo] [--cache]

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * The byte range a Range header asks for: [first, last], null to send the
 * whole file (no header, several ranges, or one that is not valid), or
 * 'unsatisfiable'.
 */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    return suffix === 0 || size === 0 ? 'unsatisfiable' : [Math.max(0, size - suffix), size - 1];
  }
  const first = Number(m[1]);
  const last = m[2] === '' ? Infinity : Number(m[2]);
  if (last < first) return null;
  return first >= size ? 'unsatisfiable' : [first, Math.min(last, size - 1)];
}

const CACHEABLE_EXT = new Set(['.js', '.mjs', '.css', '.wasm', '.svg', '.png', '.ico', '.map']);

/**
 * Cache-Control header for a static file: entry HTML, service workers (*.sw.js) and images
 * (*.h5img) always revalidate (`no-cache`); other static assets get long immutable caching when
 * requested with a version/fingerprint query (`?v=...`) or when `cache === 'immutable'`, and a
 * 1-hour cache when `cache === true`. Default `cache: false` keeps `no-cache` for tests and dev.
 *
 * Note: do NOT pair `--cache` / `--cache-immutable` with unversioned entry scripts that embed a
 * build-time `rootfsSha256` (such as demo's computer.js referenced without `?v=<hash>`):
 * replacing the `no-cache` `.h5img` while browsers still serve a cached script causes a SHA-256
 * mismatch (`EIO`). Version the script URL (`?v=<hash>` or versioned directory) when enabling
 * long-lived caching, and re-run the build whenever `desktop.h5img` is rebuilt.
 */
function cacheHeader(file, url, cache) {
  const ext = path.extname(file);
  if (!CACHEABLE_EXT.has(ext) || file.endsWith('.sw.js')) return 'no-cache';
  if (url.searchParams.has('v') || cache === 'immutable') return 'public, max-age=31536000, immutable';
  if (cache === true) return 'public, max-age=3600';
  return 'no-cache';
}

/**
 * A static server for `rootDir`. For tests: `isolated: false` leaves out COOP
 * and COEP (pages that are not cross-origin isolated), `documentIsolation:
 * false` the Document-Isolation-Policy of frame.html; `cors: true` lets pages
 * of any origin load what it serves, as h5box's files on an embedder's own
 * origin are served to a site's page (docs/lite.md, 跨源部署):
 * "Access-Control-Allow-Origin: *" and "Cross-Origin-Resource-Policy:
 * cross-origin" (WebKit applies CORP to CORS requests too), plus what images on
 * another origin need (docs/architecture.md: Range and If-None-Match preflighted,
 * Content-Range and ETag exposed); `cache`: `true` or `'immutable'` caches
 * static JS/CSS/Wasm/icon assets (keeping HTML, *.sw.js and *.h5img `no-cache`).
 */
export function createServer(rootDir, { isolated = true, documentIsolation = true, cors = false, cache = false } = {}) {
  return http.createServer((req, res) => {
    // Set one by one rather than passed to writeHead(), so that listeners can read them back.
    if (isolated) {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    }
    res.setHeader('Cross-Origin-Resource-Policy', cors ? 'cross-origin' : 'same-origin');
    if (cors) {
      // Images are read in ranges and revalidated: the preflight must allow those headers, and the page must see Content-Range and ETag.
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, ETag');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD');
        res.setHeader('Access-Control-Allow-Headers', 'Range, If-None-Match');
        res.statusCode = 204;
        res.end();
        return;
      }
    }
    const fail = (status, text) => {
      res.statusCode = status;
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Type', 'text/plain');
      res.end(text);
    };
    let parsed;
    let pathname;
    try {
      parsed = new URL(req.url, 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      fail(400, 'bad request');
      return;
    }
    let file = path.normalize(path.join(rootDir, pathname));
    if (!file.startsWith(rootDir)) {
      fail(403, 'forbidden');
      return;
    }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    res.setHeader('Cache-Control', cacheHeader(file, parsed, cache));
    if (path.basename(file) === 'frame.html') {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (documentIsolation) res.setHeader('Document-Isolation-Policy', 'isolate-and-require-corp');
    }
    if (file.endsWith('.sw.js')) res.setHeader('Service-Worker-Allowed', '/');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) {
        fail(404, 'not found');
        return;
      }
      // Revalidation and Range requests, as a production server would answer them:
      // filesystem images (*.h5img) are read in ranges.
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
      res.setHeader('ETag', etag);
      res.setHeader('Accept-Ranges', 'bytes');
      const tags = (req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (tags.includes(etag) || tags.includes('*')) {
        res.statusCode = 304;
        res.end();
        return;
      }
      const range = parseRange(req.headers.range, st.size);
      if (range === 'unsatisfiable') {
        res.statusCode = 416;
        res.setHeader('Content-Range', `bytes */${st.size}`);
        res.end();
        return;
      }
      const [first, last] = range ?? [0, st.size - 1];
      res.statusCode = range ? 206 : 200;
      if (range) res.setHeader('Content-Range', `bytes ${first}-${last}/${st.size}`);
      res.setHeader('Content-Length', last - first + 1);
      if (req.method === 'HEAD' || st.size === 0) {
        res.end();
        return;
      }
      // The file can go, or fail, after the stat: that request fails, not the server.
      const body = fs.createReadStream(file, { start: first, end: last });
      body.on('error', (err) => {
        if (res.headersSent) {
          res.destroy(err);
          return;
        }
        for (const name of ['ETag', 'Accept-Ranges', 'Content-Range', 'Content-Length']) res.removeHeader(name);
        if (err.code === 'ENOENT') fail(404, 'not found');
        else fail(500, 'cannot read');
      });
      res.on('close', () => body.destroy());
      body.pipe(res);
    });
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  const port = Number(opt('--port', process.env.PORT ?? 8080));
  const rootDir = path.resolve(repo, opt('--root', 'demo'));
  const cache = argv.includes('--cache-immutable') ? 'immutable' : argv.includes('--cache');
  createServer(rootDir, { cache }).listen(port, () => {
    console.log(`h5box demo: http://localhost:${port}/  (serving ${path.relative(repo, rootDir) || '.'})`);
    console.log(`  its box on another origin: http://127.0.0.1:${port}/?frame=http://localhost:${port}/dist/frame.html`);
  });
}
