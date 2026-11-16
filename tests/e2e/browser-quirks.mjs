#!/usr/bin/env node
// Minimal reproductions of the browser and Playwright behaviours that h5box
// works around or documents (docs/architecture.md, 浏览器差异), without h5box:
// each check serves a page of its own and prints whether the behaviour shows
// in each browser. Run it after a Playwright or browser update to see which
// still apply.
//
// Usage: node tests/e2e/browser-quirks.mjs                (chromium, firefox, webkit)
//        BROWSERS=webkit node tests/e2e/browser-quirks.mjs

import http from 'node:http';
import { createRequire } from 'node:module';

const playwright = createRequire(import.meta.url)('playwright');

const isolated = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin' };
const SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (!e.request.url.includes('/stream')) return;
  const body = new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 20)); c.enqueue(new Uint8Array(100)); } }, { highWaterMark: 0 });
  e.respondWith(new Response(body));
});`;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  for (const [k, v] of Object.entries(isolated)) res.setHeader(k, v);
  if (u.pathname === '/sw.js') return res.setHeader('Content-Type', 'text/javascript'), res.end(SW);
  res.setHeader('Content-Type', 'text/html');
  if (u.pathname === '/with-iframe') {
    // A cross-origin iframe (localhost vs 127.0.0.1).
    return res.end(`<!doctype html><title>outer</title><iframe src="http://localhost:${server.address().port}/inner"></iframe>`);
  }
  if (u.pathname === '/csp') {
    res.setHeader('Content-Security-Policy', "connect-src 'self'");
  }
  res.end('<!doctype html><title>page</title>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const race = (p, ms, fallback) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(fallback), ms))]);

const checks = {
  // WebKit: an Atomics.waitAsync with a timeout does not settle in a worker that does nothing else; it does once
  // the worker's event loop turns for another reason (the second check: a timer), which is why a wait in a busy
  // thread tells nothing about it. h5box asks a worker of its own (shared/wait-async.ts).
  async 'Atomics.waitAsync(a, 0, 0, 50) never settles in a worker that does nothing else'(page) {
    const r = await page.evaluate(() => {
      const code = `const w = Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); w.async ? w.value.then((v) => postMessage(v)) : postMessage(w.value);`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      return Promise.race([new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data))), new Promise((resolve) => setTimeout(() => resolve('pending after 3 s'), 3000))]);
    });
    return [r !== 'timed-out', r];
  },
  async '... and settles late when a timer of the worker runs meanwhile'(page) {
    const r = await page.evaluate(() => {
      const code = `setInterval(() => {}, 10); const t0 = performance.now(); const w = Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); w.value.then(() => postMessage(performance.now() - t0));`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      return Promise.race([new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data))), new Promise((resolve) => setTimeout(() => resolve(null), 3000))]);
    });
    return [r !== null && r > 55, r === null ? 'pending after 3 s' : `after ${r.toFixed(0)} ms`];
  },
  // performance.timeOrigin + performance.now() can run behind Date.now() by up to about a millisecond:
  // in Firefox always, in Chromium under load (shared/channel.ts hostNow).
  async 'performance.timeOrigin + performance.now() reads earlier than Date.now()'(page) {
    const min = await page.evaluate(() => {
      let m = Infinity;
      for (let i = 0; i < 20000; i++) m = Math.min(m, performance.timeOrigin + performance.now() - Date.now());
      return m;
    });
    return [min < -0.05, `by up to ${(-min).toFixed(2)} ms`];
  },
  // A ReadableStream object that only its reader still uses can be collected while the reader
  // reads (WebKit cut portal bodies short; Chromium too here); its underlying source lives on
  // as long as the stream does (portal/client.ts registers that instead).
  async 'a ReadableStream still being read is finalized (its source is not)'(page) {
    const r = await page.evaluate(async () => {
      const finalized = new Set();
      const registry = new FinalizationRegistry((what) => finalized.add(what));
      let n = 0;
      // As portal bodies do: each chunk comes after a message round trip.
      const hop = new MessageChannel();
      const hops = [];
      hop.port1.onmessage = () => hops.shift()();
      const reader = (() => {
        const source = {
          async pull(c) {
            await new Promise((resolve) => (hops.push(resolve), hop.port2.postMessage(0)));
            if (n++ < 2000) c.enqueue(new Uint8Array(16384));
            else c.close();
          },
        };
        const stream = new ReadableStream(source);
        registry.register(stream, 'stream');
        registry.register(source, 'source');
        return stream.getReader();
      })();
      let early = '';
      // Garbage, so that collections happen while the reader reads.
      for (let junk = null; !(await reader.read()).done; junk = new Array(5000).fill({})) {
        if (finalized.size && !early) early = `${[...finalized].join(' and ')} after ${n} of 2000 chunks`;
      }
      return { stream: finalized.has('stream') && early, source: early.includes('source'), early };
    });
    return [!!r.stream, r.early ? `${r.early}${r.source ? '' : ' (the source lived on)'}` : 'no'];
  },
  // Firefox: cancelling a body that a service worker streams is reported as an error of the service worker.
  async 'cancelling a service worker\'s streamed body logs an error'(page) {
    const errors = [];
    page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      const reader = (await fetch('/stream')).body.getReader();
      await reader.read();
      await reader.cancel();
    });
    await page.waitForTimeout(500);
    return [errors.length > 0, errors[0]?.slice(0, 100) ?? 'no'];
  },
  // Firefox, WebKit: a WebSocket that the page's Content-Security-Policy refuses throws from its constructor.
  async 'a WebSocket refused by CSP throws from the constructor'(page) {
    await page.goto(`${origin}/csp`);
    const r = await page.evaluate(
      (to) =>
        new Promise((resolve) => {
          try {
            const ws = new WebSocket(to);
            ws.onerror = () => resolve('error event');
          } catch (e) {
            resolve(`throws ${e.name}`);
          }
        }),
      `ws://localhost:${server.address().port}/`,
    );
    return [r.startsWith('throws'), r];
  },
  // WebKit: a worker whose request the policy refuses gets no securitypolicyviolation event.
  async 'a worker gets no securitypolicyviolation event'(page) {
    await page.goto(`${origin}/csp`);
    const r = await page.evaluate((to) => {
      const code = `const seen = []; addEventListener('securitypolicyviolation', (e) => seen.push(e.effectiveDirective));
        fetch(${JSON.stringify(to)}).catch(() => {}).finally(() => setTimeout(() => postMessage(seen), 500));`;
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      return new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data)));
    }, `http://localhost:${server.address().port}/`);
    return [r.length === 0, r.length ? `events: ${r.join()}` : 'no event'];
  },
  // Playwright's WebKit: in its (ephemeral) browser contexts the Cache API keeps nothing across a reload.
  async 'the Cache API is empty after a reload (Playwright context)'(page) {
    await page.evaluate(async () => (await caches.open('q')).put('/x', new Response('x')));
    await page.reload();
    const keys = await page.evaluate(async () => (await (await caches.open('q')).keys()).length);
    return [keys === 0, `${keys} entries after the reload`];
  },
  // Playwright's WebKit: page.route() does not see the requests of a page that a service worker controls, whether
  // the worker answers them or not (the e2e steps serve their fixture files from a server of their own:
  // tests/e2e/host-files.mjs).
  async 'page.route() misses the requests of a page that a service worker controls'(page) {
    await page.route('**/routed', (route) => route.fulfill({ status: 200, body: 'routed' }));
    const ask = () => page.evaluate(async () => (await (await fetch('/routed')).text()).slice(0, 24));
    const before = await ask();
    await page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    });
    const after = await ask();
    return [after !== 'routed', `without the worker: ${JSON.stringify(before)}, with it: ${JSON.stringify(after)}`];
  },
  // Playwright's Firefox: a cross-origin isolated page with a cross-origin iframe; the iframe has no
  // URL for Playwright, and after a navigation Playwright never sees the page load again.
  async 'Playwright loses a cross-origin isolated page with a cross-origin iframe on reload'(page) {
    await page.goto(`${origin}/with-iframe`);
    await page.waitForTimeout(500);
    const frameUrl = page.frames()[1]?.url();
    const reloaded = await page.reload({ timeout: 8000 }).then(() => 'reloaded', () => 'reload timed out');
    return [reloaded !== 'reloaded', `iframe URL ${JSON.stringify(frameUrl)}, ${reloaded}`];
  },
};

for (const name of (process.env.BROWSERS || 'chromium,firefox,webkit').split(',')) {
  const browser = await playwright[name].launch();
  console.log(`${name} ${browser.version()}`);
  for (const [label, check] of Object.entries(checks)) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    const [shows, detail] = await race(check(page).catch((e) => [null, String(e).split('\n')[0]]), 30000, [null, 'no answer in 30 s']);
    console.log(`  ${shows === null ? '?  ' : shows ? 'yes' : 'no '} ${label}: ${detail}`);
    await race(context.close(), 5000);
  }
  await race(browser.close(), 10000);
}
server.close();
process.exit(0);
