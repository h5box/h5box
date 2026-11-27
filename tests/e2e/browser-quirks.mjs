#!/usr/bin/env node
// Minimal reproductions of the browser and Playwright behaviours that h5box
// works around or documents (docs/architecture.md, 浏览器差异), without h5box:
// each check serves a page of its own and prints whether the behaviour shows
// in each browser. Run it after a Playwright or browser update to see which
// still apply.
//
// Usage: node tests/e2e/browser-quirks.mjs                (chromium, firefox, webkit)
//        BROWSERS=webkit node tests/e2e/browser-quirks.mjs
//        ONLY=OPFS node tests/e2e/browser-quirks.mjs      (the checks whose name matches the regular expression)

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
/** The requests for what an SVG image's <foreignObject> names (/fo/…): does the image load any? */
const foreignRequests = [];
/** When the server sent /with-iframe: does the browser load it again where Playwright sees no reload? */
const withIframeLoads = [];
// A document that counts its animation frames for a second and tells its parent (/raf#<name>).
const RAF = `<!doctype html><title>raf</title><script>
let n = 0;
const t0 = performance.now();
const frame = () => (n++, performance.now() - t0 < 1000 && requestAnimationFrame(frame));
requestAnimationFrame(frame);
setTimeout(() => parent.postMessage({ raf: location.hash.slice(1), frames: n }, '*'), 1500);
</script>`;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/oopif-inner') {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Document-Isolation-Policy', 'isolate-and-require-corp');
    res.setHeader('Content-Type', 'text/html');
    return res.end('<!doctype html><title>inner</title>');
  }
  if (u.pathname === '/oopif-outer') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<!doctype html><title>outer</title><iframe src="http://localhost:${server.address().port}/oopif-inner"></iframe>`);
  }
  for (const [k, v] of Object.entries(isolated)) res.setHeader(k, v);
  if (u.pathname.startsWith('/fo/')) {
    foreignRequests.push(u.pathname);
    if (u.pathname.endsWith('.css')) return res.setHeader('Content-Type', 'text/css'), res.end('.sheet { width: 20px; height: 20px; background: #f00; }');
    return res.setHeader('Content-Type', 'image/svg+xml'), res.end('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#f0f"/></svg>');
  }
  if (u.pathname === '/raf') return res.setHeader('Content-Type', 'text/html'), res.end(RAF);
  if (u.pathname === '/sw.js') return res.setHeader('Content-Type', 'text/javascript'), res.end(SW);
  if (u.pathname === '/nav-sw.js') return res.setHeader('Content-Type', 'text/javascript'), res.end(NAV_SW);
  if (u.pathname === '/swap-sw.js') return res.setHeader('Content-Type', 'text/javascript'), res.end(SWAP_SW);
  res.setHeader('Content-Type', 'text/html');
  if (u.pathname === '/with-iframe') {
    withIframeLoads.push(performance.now());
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

// A service worker that serves pages as the portal's does: documents under /nav/, noting for each navigation which
// of them FetchEvent.clientId names; /w/doc starts a worker (/w/worker.js, cacheable as a static server sends it)
// that asks /w/who whether the service worker knows it (from the resultingClientId of its script's request).
const NAV_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
const docs = new Map(), navs = [], workers = new Set();
const headers = (type) => ({ 'Content-Type': type, ${Object.entries(isolated).map(([k, v]) => `'${k}': '${v}'`).join(', ')} });
self.addEventListener('fetch', (e) => {
  const path = new URL(e.request.url).pathname;
  if (path === '/navs') return e.respondWith(Response.json(navs));
  if (path === '/clients') return e.respondWith(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => Response.json(all.map((c) => new URL(c.url).pathname))));
  if (path === '/w/doc') return e.respondWith(new Response("<script>window.result = new Promise((r) => ((window.worker = new Worker('/w/worker.js')).onmessage = (e) => r(e.data)))</script>", { headers: headers('text/html') }));
  if (path === '/w/worker.js') {
    workers.add(e.resultingClientId);
    return e.respondWith(new Response("fetch('/w/who').then((r) => r.text()).then((t) => postMessage(t))", { headers: { ...headers('text/javascript'), 'Last-Modified': 'Mon, 16 Nov 2026 10:00:00 GMT' } }));
  }
  if (path === '/w/who') return e.respondWith(new Response(workers.has(e.clientId) ? 'known' : 'unknown', { headers: headers('text/plain') }));
  if (e.request.mode !== 'navigate' || !path.startsWith('/nav/')) return;
  navs.push({ path, client: e.clientId ? docs.get(e.clientId) ?? 'another client' : '' });
  docs.set(e.resultingClientId, path);
  e.respondWith(new Response('<!doctype html><title>' + path + '</title>', { headers: headers('text/html') }));
});`;
// A service worker that answers /swap/ as the portal's does: it asks the page (the window at /) on a MessageChannel
// first. Registered again with another ?v=, it takes the place of the one there (skipWaiting).
const SWAP_SW = `const v = new URL(location).searchParams.get('v');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (!new URL(e.request.url).pathname.startsWith('/swap/')) return;
  e.respondWith(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => (channel.port1.close(), resolve(new Response('<title>' + v + '</title>', { headers: { 'Content-Type': 'text/html', ${Object.entries(isolated).map(([k, v]) => `'${k}': '${v}'`).join(', ')} } })));
    all.find((c) => new URL(c.url).pathname === '/').postMessage('ask', [channel.port2]);
  })));
});`;
const navWorker = (page) =>
  page.evaluate(async () => {
    await navigator.serviceWorker.register('/nav-sw.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  });
/** In a page that NAV_SW controls: an iframe at /nav/<first>, and `go` to run a script in it and wait for its next document. */
const navFrame = (page, first) =>
  navWorker(page).then(() => page.evaluate(async (first) => {
    const f = document.createElement('iframe');
    window.go = (script) => new Promise((resolve) => ((f.onload = resolve), f.contentWindow.eval(script)));
    window.goFromHere = (href) => new Promise((resolve) => ((f.onload = resolve), (f.contentWindow.location.href = href)));
    await new Promise((resolve) => ((f.onload = resolve), (f.src = first), document.body.append(f)));
    window.navFrame = f;
  }, first));
/** What the workers of documents at /w/doc report, loaded in `rounds` of `frames` new iframes at once. */
const workerReports = (page, frames, rounds) =>
  navWorker(page).then(() => page.evaluate(async ([frames, rounds]) => {
    const reports = [];
    for (let i = 0; i < rounds; i++) {
      document.querySelectorAll('iframe').forEach((f) => f.remove());
      const loaded = Array.from({ length: frames }, () => {
        const f = document.createElement('iframe');
        const done = new Promise((resolve) => (f.onload = resolve)).then(() => f.contentWindow.result);
        f.src = '/w/doc';
        document.body.append(f);
        return done;
      });
      for (const r of await Promise.all(loaded)) reports.push(r === 'known' || r === 'unknown' ? r : 'not controlled');
    }
    return reports;
  }, [frames, rounds]));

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
  // WebKit: a worker that waits for a doorbell with waitAsync, as the kernel does, misses a ring sooner or later
  // and waits on until something else turns its event loop (3 of 3 runs within 400 rings; Chromium and Firefox
  // answer 1000 in about 35 ms). A kernel that trusted it stalled about a second at a time in the demo, whose
  // process list calls the kernel every second.
  async 'Atomics.waitAsync as a doorbell that another worker rings misses a ring'(page) {
    const r = await page.evaluate(() => {
      const blob = (c) => URL.createObjectURL(new Blob([c], { type: 'text/javascript' }));
      const sab = new SharedArrayBuffer(8);
      const waiter = new Worker(blob(`onmessage = async (e) => {
        const w = new Int32Array(e.data);
        for (let seen = 0; seen < 1000; ) {
          const r = Atomics.waitAsync(w, 0, seen);
          if (r.async) await r.value;
          seen = Atomics.load(w, 0);
          Atomics.store(w, 1, seen);
          Atomics.notify(w, 1);
        }
      };`));
      // Rings 1000 times, each time once the last ring was answered.
      const ringer = new Worker(blob(`onmessage = (e) => {
        const w = new Int32Array(e.data);
        const t0 = performance.now();
        let i = 1;
        for (; i <= 1000; i++) {
          Atomics.store(w, 0, i);
          Atomics.notify(w, 0);
          if (Atomics.wait(w, 1, i - 1, 3000) === 'timed-out' && Atomics.load(w, 1) !== i) break;
        }
        postMessage(i > 1000 ? 'answered 1000 rings in ' + (performance.now() - t0).toFixed(0) + ' ms' : 'no answer to ring ' + i + ' in 3 s');
      };`));
      waiter.postMessage(sab);
      ringer.postMessage(sab);
      return new Promise((resolve) => (ringer.onmessage = (e) => resolve(e.data)));
    });
    return [r.startsWith('no answer'), r];
  },
  // WebKit: the page crashes (a worker thread, segfault) when a shared WebAssembly memory grows within a few
  // milliseconds of the termination of a worker that had an instance on it (with a pause of 1 ms between the two,
  // 1 run of 5 crashed; with 3 ms or more, none). It crashes at the same place as the boxes that crash now and then
  // in WebKit while git's threads come and go (docs/architecture.md, 浏览器差异); waiting after terminations did not
  // stop those, so this is a part of it at most.
  async 'growing a shared memory right after terminating a worker that used it crashes the page'(page) {
    let crashed = false;
    page.on('crash', () => (crashed = true));
    const r = await page
      .evaluate(async () => {
        const blob = (c) => URL.createObjectURL(new Blob([c], { type: 'text/javascript' }));
        // (module (import "e" "m" (memory 1 65536 shared)))
        const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 2, 0x0b, 1, 1, 0x65, 1, 0x6d, 2, 3, 1, 0x80, 0x80, 4]));
        const grower = new Worker(blob(`const m = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
          postMessage(m);
          onmessage = () => { const t0 = performance.now(); while (performance.now() - t0 < 2000 && m.buffer.byteLength < (4096 << 16)) {
            m.grow(1); const t = performance.now(); while (performance.now() - t < 0.5); } postMessage(0); };`));
        const memory = await new Promise((resolve) => (grower.onmessage = (e) => resolve(e.data)));
        const done = new Promise((resolve) => (grower.onmessage = resolve));
        grower.postMessage(0);
        const url = blob(`onmessage = (e) => { new WebAssembly.Instance(e.data[0], { e: { m: e.data[1] } }); postMessage(0); };`);
        let n = 0;
        for (const t0 = performance.now(); performance.now() - t0 < 2000; n++) {
          const w = new Worker(url);
          await new Promise((resolve) => ((w.onmessage = resolve), w.postMessage([module, memory])));
          w.terminate();
        }
        await done;
        return `${n} workers terminated while it grew, no crash`;
      })
      .catch((e) => (crashed ? 'the page crashed' : String(e).split('\n')[0]));
    return [crashed, r];
  },
  // V8: once one thread has grown a shared WebAssembly memory, another thread that stays in WebAssembly and does an
  // atomic read-modify-write in the new part traps (out of bounds) until it gets to a stack check or calls out of
  // WebAssembly; plain loads and stores do not. Here a worker spins in WebAssembly until another grows the memory
  // by a page and hands it an address in that page, then does a compare-and-swap there. In a box the kernel grows
  // a process's memory (mmap) and the thread that asked hands the address on (docs/architecture.md, 浏览器差异).
  async 'an atomic compare-and-swap in memory another thread has just grown traps'(page) {
    const r = await page.evaluate(async () => {
      // (module (import "e" "m" (memory 1 16384 shared)) (func (export "spin") (param $slot i32) (local $p i32)
      //   (loop $l (local.set $p (i32.atomic.load (local.get $slot))) (br_if $l (i32.eqz (local.get $p))))
      //   (i32.atomic.store (local.get $slot) (i32.const 0))
      //   (drop (i32.atomic.rmw.cmpxchg (local.get $p) (i32.const 0) (i32.const 7)))))
      const module = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 127, 0, 2, 11, 1, 1, 101, 1, 109, 2, 3, 1, 128, 128, 1, 3, 2, 1, 0, 7, 8, 1, 4, 115, 112, 105, 110, 0, 0, 10, 41, 1, 39, 1, 1, 127, 3, 64, 32, 0, 254, 16, 2, 0, 33, 1, 32, 1, 69, 13, 0, 11, 32, 0, 65, 0, 254, 23, 2, 0, 32, 1, 65, 0, 65, 7, 254, 72, 2, 0, 26, 11]));
      const memory = new WebAssembly.Memory({ initial: 1, maximum: 16384, shared: true });
      const blob = (c) => URL.createObjectURL(new Blob([c], { type: 'text/javascript' }));
      const traps = new Int32Array(new SharedArrayBuffer(4));
      const spinner = new Worker(blob(`onmessage = (e) => {
        const [module, memory, traps] = e.data;
        const { spin } = new WebAssembly.Instance(module, { e: { m: memory } }).exports;
        postMessage(0);
        for (;;) try { spin(0); } catch { Atomics.store(new Int32Array(memory.buffer), 0, 0); Atomics.add(traps, 0, 1); }
      };`));
      await new Promise((resolve) => ((spinner.onmessage = resolve), spinner.postMessage([module, memory, traps])));
      const grower = new Worker(blob(`onmessage = (e) => {
        const [memory, rounds] = e.data;
        for (let i = 0; i < rounds; i++) {
          memory.grow(1);
          const at = new Int32Array(memory.buffer);
          Atomics.store(at, 0, memory.buffer.byteLength - 8);
          while (Atomics.load(at, 0) !== 0);
          for (const t = performance.now(); performance.now() - t < 0.05; );
        }
        postMessage(0);
      };`));
      const rounds = 4000;
      await new Promise((resolve) => ((grower.onmessage = resolve), grower.postMessage([memory, rounds])));
      spinner.terminate();
      grower.terminate();
      return `${Atomics.load(traps, 0)} of ${rounds} compare-and-swaps right after a grow trapped`;
    });
    return [!r.startsWith('0 '), r];
  },
  // performance.timeOrigin + performance.now() can run behind Date.now() by up to about a millisecond:
  // in Firefox always, in Chromium under load (shared/channel.ts hostNow).
  async 'performance.timeOrigin + performance.now() reads earlier than Date.now()'(page) { // wall clock: what the quirk is about
    const min = await page.evaluate(() => {
      let m = Infinity;
      for (let i = 0; i < 20000; i++) m = Math.min(m, performance.timeOrigin + performance.now() - Date.now()); // wall clock: what the quirk is about
      return m;
    });
    return [min < -0.05, `by up to ${(-min).toFixed(2)} ms`];
  },
  // ... and a worker's reading disagrees with that of the worker that started it (as the kernel starts every
  // process), by microseconds: each clamps its clock with a jitter of its own. One publishes its reading, the other
  // reads its own as soon as it sees it: a reading earlier than the published one is a clock behind. A process could
  // read the box's clock right after the kernel set it and get an earlier time (shared/channel.ts BoxRealtime).
  async "a nested worker's performance.timeOrigin + performance.now() disagrees with its parent's"(page) {
    const r = await inWorker(page, `
      const code = \`onmessage = (e) => {
        const [sab, role] = e.data, flag = new Int32Array(sab, 0, 1), at = new Float64Array(sab, 8, 1);
        const publish = () => { at[0] = performance.timeOrigin + performance.now(); Atomics.store(flag, 0, 1); postMessage(null); };
        if (role === 'publish') return setTimeout(publish, 5);
        while (Atomics.load(flag, 0) === 0);
        postMessage(performance.timeOrigin + performance.now() - at[0]);
      };\`;
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const behind = { child: 0, parent: 0 };
      for (let n = 0; n < 10; n++) {
        const child = new Worker(url);
        const answer = () => new Promise((resolve) => (child.onmessage = (e) => resolve(e.data)));
        for (let i = 0; i < 10; i++) {
          // The child reads what this worker publishes.
          let sab = new SharedArrayBuffer(16);
          let read = answer();
          child.postMessage([sab, 'read']);
          await new Promise((resolve) => setTimeout(resolve, 5));
          new Float64Array(sab, 8, 1)[0] = performance.timeOrigin + performance.now();
          Atomics.store(new Int32Array(sab, 0, 1), 0, 1);
          behind.child = Math.max(behind.child, -(await read));
          // This worker reads what the child publishes.
          sab = new SharedArrayBuffer(16);
          read = answer();
          child.postMessage([sab, 'publish']);
          while (Atomics.load(new Int32Array(sab, 0, 1), 0) === 0);
          behind.parent = Math.max(behind.parent, new Float64Array(sab, 8, 1)[0] - (performance.timeOrigin + performance.now()));
          await read;
        }
        child.terminate();
      }
      return behind;`);
    if (typeof r !== 'object') return [null, r];
    const us = (ms) => `${Math.round(ms * 1000)} µs`;
    return [Math.max(r.child, r.parent) > 0, `in 10 nested workers: the nested one behind by up to ${us(r.child)}, the parent by up to ${us(r.parent)}`];
  },
  // WebKit works performance.timeOrigin out at each reading, from the monotonic clock and then the wall clock: a
  // thread taken off the processor between the two gets an origin too late by as long as it waited, and the sum
  // with performance.now() read next is that much earlier. With busy threads beside the reader it shows within
  // seconds (shared/channel.ts hostClock reads the origin twice and takes the smaller).
  async 'performance.timeOrigin + performance.now() steps back by a millisecond or more in a busy worker'(page) {
    const r = await inWorker(page, `
      const spin = URL.createObjectURL(new Blob(['const t = performance.now(); while (performance.now() - t < 7000);'], { type: 'text/javascript' }));
      const busy = Array.from({ length: 3 * navigator.hardwareConcurrency }, () => new Worker(spin));
      await new Promise((resolve) => setTimeout(resolve, 500));
      const origins = new Set();
      let last = 0, steps = 0, worst = 0;
      for (const t0 = performance.now(); performance.now() - t0 < 5000; ) {
        const origin = performance.timeOrigin;
        origins.add(origin);
        const now = origin + performance.now();
        if (last - now >= 1) steps++, (worst = Math.max(worst, last - now));
        last = now;
      }
      for (const w of busy) w.terminate();
      return { origins: origins.size, steps, worst };`);
    if (typeof r !== 'object') return [null, r];
    return [r.steps > 0, `in 5 s: ${r.origins} value(s) of the origin, ${r.steps} step(s) back${r.steps ? `, up to ${r.worst.toFixed(1)} ms` : ''}`];
  },
  // Firefox: a worker that nothing references but its own message handler can end while it is blocked in
  // Atomics.wait, its answer never sent. The pattern is the kernel's (shared/wait-async.ts, before the waiters at
  // work were kept in a set): a worker waits for a doorbell that another worker rings every 2 ms, through a worker
  // that it hands each wait and gets back with the answer (referenced between waits, not during one). Firefox
  // stops answering at about the 1200th wait, every time; with the waiter referenced during waits too, never. Not
  // enough to show it: one wait in a worker making garbage for 10 s, or 5000 waits that end on a timeout rather
  // than another worker's notify (docs/architecture.md, 浏览器差异).
  async 'a worker waiting in Atomics.wait that only its own handler references ends without answering'(page) {
    const r = await inWorker(page, `
      const blob = (c) => URL.createObjectURL(new Blob([c], { type: 'text/javascript' }));
      const bell = new Int32Array(new SharedArrayBuffer(4));
      new Worker(blob('onmessage = (e) => { const b = new Int32Array(e.data); setInterval(() => { Atomics.add(b, 0, 1); Atomics.notify(b, 0); }, 2); };')).postMessage(bell.buffer);
      const url = blob('onmessage = (e) => { Atomics.wait(new Int32Array(e.data[0]), 0, e.data[1]); postMessage(0); };');
      const idle = [];
      const wait = (seen) => new Promise((resolve) => {
        const w = idle.pop() ?? new Worker(url);
        w.onmessage = () => (idle.push(w), resolve(true));
        w.postMessage([bell.buffer, seen]);
      });
      let rings = 0;
      for (const t0 = performance.now(); performance.now() - t0 < 10000; rings++) {
        const answered = await Promise.race([wait(Atomics.load(bell, 0)), new Promise((r) => setTimeout(() => r(false), 3000))]);
        if (!answered) return 'no answer to wait ' + (rings + 1) + ' in 3 s';
      }
      return 'answered all ' + rings + ' waits in 10 s';`);
    return [r.startsWith('no answer'), r];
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
  // Firefox, WebKit: a service worker learns nothing of the document that starts a navigation (FetchEvent.clientId
  // is empty). Chromium gives the document that the navigation replaces, also when another one (the parent page,
  // the address bar) starts it. Portal documents whose address lost its prefix put it back themselves
  // (portal/routing.ts), and the portal worker routes no navigation by its client.
  async 'FetchEvent.clientId is empty for a navigation'(page) {
    await navFrame(page, '/nav/a');
    await page.evaluate(() => go("location.href = '/nav/b'"));
    await page.evaluate(() => goFromHere('/nav/c'));
    const navs = await page.evaluate(async () => (await fetch('/navs')).json());
    const named = navs.filter((n) => n.path !== '/nav/a').map((n) => `${n.path}: ${n.client || "''"}`);
    return [navs.every((n) => n.client === ''), `${named.join(', ')} (/nav/c started by the parent page)`];
  },
  // What a service worker's clients.matchAll() gives as the Client.url of a document whose address it changed with
  // history.replaceState(): its address then (it shows), or the one it was loaded at. The portal worker does not
  // go by it (portal/routing.ts drops the prefix that way; the worker keeps the clients it knows in a cache).
  async 'Client.url keeps the address a document was loaded at after history.replaceState()'(page) {
    await navFrame(page, '/nav/loaded');
    await page.evaluate(() => navFrame.contentWindow.history.replaceState(null, '', '/nav/replaced'));
    const urls = await page.evaluate(async () => (await fetch('/clients')).json());
    const frame = urls.find((u) => u.startsWith('/nav/')) ?? 'none';
    return [frame === '/nav/loaded', `the frame's Client.url: ${frame} (all: ${urls.join(', ')})`];
  },
  // Chromium: a worker registered (skipWaiting) while the one there has requests in flight waits, also once they are
  // done, until a navigation of the origin; that navigation goes to the worker there, which is stopped as the new one
  // takes over, and never ends if it was answered asynchronously, as the portal worker answers. The portal worker
  // adds the policy of the one waiting (PortalOptions.csp), and enablePortals() first waits quietly for it to take
  // over (portal/client.ts), which leaves less of a chance to it. Timing decides it: run it a few times.
  async 'a navigation that lets a waiting service worker take over is lost'(page) {
    const r = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      navigator.serviceWorker.addEventListener('message', (e) => e.ports[0]?.postMessage('!'));
      navigator.serviceWorker.startMessages();
      await navigator.serviceWorker.register('/swap-sw.js?v=1', { scope: '/' });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
      let stop = false;
      const loop = (async () => {
        while (!stop) await (await fetch('/swap/q')).text();
      })();
      await sleep(300);
      const registration = await navigator.serviceWorker.register('/swap-sw.js?v=2', { scope: '/' });
      const worker = registration.installing ?? registration.waiting;
      await sleep(1500);
      stop = true;
      await loop;
      await sleep(2000);
      const waited = worker.state;
      const f = document.createElement('iframe');
      const loaded = new Promise((resolve) => (f.onload = () => resolve(`answered by ${f.contentDocument.title}`)));
      f.src = '/swap/doc';
      document.body.append(f);
      const nav = await Promise.race([loaded, sleep(10000).then(() => 'no load in 10 s')]);
      return { waited, nav, now: worker.state };
    });
    return [r.waited === 'activated' ? null : r.nav === 'no load in 10 s', `the new worker ${r.waited} 2 s after the requests ended; a navigation then: ${r.nav}; the new worker then ${r.now}`];
  },
  // WebKit: history.replaceState() in pagehide does not change the session history entry being left when the
  // document goes away by going back (it does when the document navigates): going forward again loads the address
  // the document had before. portal/routing.ts does it in beforeunload, which all three honour.
  async 'history.replaceState() in pagehide misses the entry left by going back'(page) {
    await navFrame(page, '/nav/p1');
    await page.evaluate(() => go("location.href = '/nav/p2'"));
    await page.evaluate(() => go("addEventListener('pagehide', () => history.replaceState(null, '', '/nav/p2-left')); history.back()"));
    await page.evaluate(() => go('history.forward()'));
    const forward = await page.evaluate(() => navFrame.contentWindow.location.pathname);
    return [forward === '/nav/p2', `going forward loads ${forward}`];
  },
  // WebKit: a document's worker whose script another document loaded before gets it from the memory cache: the
  // service worker sees no request for it, so no resultingClientId names the worker (it is controlled all the
  // same). The portal worker adds Cache-Control: no-store to what it serves, and portal documents start workers
  // at their portal's URL, so that the workers' requests name their portal by their referrer (portal/routing.ts).
  async 'a worker script loaded again does not reach the service worker'(page) {
    const reports = await workerReports(page, 1, 3);
    return [reports.slice(1).includes('unknown'), reports.join(', ')];
  },
  // WebKit: of two workers that load the same script at the same time, the second is not controlled by the
  // service worker: its requests go to the server (a portal document's worker would leave the box).
  async 'a worker started while another loads the same script is not controlled'(page) {
    const reports = await workerReports(page, 2, 1);
    return [reports.includes('not controlled'), reports.join(', ')];
  },
  // Playwright's Firefox: a cross-origin isolated page with a cross-origin iframe; the iframe has no
  // URL for Playwright, and after a navigation Playwright never sees the page load again, though the browser
  // loads it (the server gets it again). A page without isolation, or with a same-origin iframe, it follows.
  async 'Playwright loses a cross-origin isolated page with a cross-origin iframe on reload'(page) {
    await page.goto(`${origin}/with-iframe`);
    await page.waitForTimeout(500);
    const frameUrl = page.frames()[1]?.url();
    const loads = withIframeLoads.length;
    const reloaded = await page.reload({ timeout: 8000 }).then(() => 'reloaded', () => 'reload timed out');
    const again = withIframeLoads.length > loads ? 'the browser loaded it again' : 'the browser did not load it again';
    return [reloaded !== 'reloaded', `iframe URL ${JSON.stringify(frameUrl)}, ${reloaded}; ${again}`];
  },
  // Playwright's Chromium: FrameSession._onTargetCrashed() calls page._didCrash() for child out-of-process
  // iframe targets too, without checking _isMainFrame(). The parent page's renderer stays alive (its own CDP
  // session still evaluates 1 + 1 and never sees Inspector.targetCrashed), yet Playwright emits page 'crash'
  // (1.63+) and since 1.65.0 FrameManager.dispose() detaches every frame's execution context so page.evaluate()
  // throws "Page crashed". Reproduces with an empty cross-origin OOPIF (no COOP/COEP, sandbox, SAB, SW or GPU);
  // 55-frame.mjs reads window.crashed through the parent page's own CDP session (docs/architecture.md, 浏览器差异).
  async 'Playwright marks the page crashed when an out-of-process iframe crashes'(page) {
    if (page.context().browser().browserType().name() !== 'chromium') return [null, 'Chromium CDP only'];
    let pageCrashEvent = false;
    page.on('crash', () => (pageCrashEvent = true));
    await page.goto(`${origin}/oopif-outer`);
    const frame = await (await page.$('iframe')).contentFrame();
    const pageCdp = await page.context().newCDPSession(page);
    let pageTargetCrashed = false;
    pageCdp.on('Inspector.targetCrashed', () => (pageTargetCrashed = true));
    const frameCdp = await page.context().newCDPSession(frame);
    let frameTargetCrashed = false;
    frameCdp.on('Inspector.targetCrashed', () => (frameTargetCrashed = true));
    await Promise.race([frameCdp.send('Page.crash').catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1000))]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const cdpEval = await pageCdp.send('Runtime.evaluate', { expression: '1 + 1', returnByValue: true }).then((r) => r.result.value, (e) => String(e).split('\n')[0]);
    const pwEval = await page.evaluate(() => 1 + 1).catch((e) => String(e).split('\n')[0]);
    const shows = !pageTargetCrashed && cdpEval === 2 && (pageCrashEvent || pwEval !== 2);
    return [shows, `targetCrashed(page=${pageTargetCrashed}, frame=${frameTargetCrashed}), page 'crash'=${pageCrashEvent}, cdpEval=${cdpEval}, page.evaluate=${pwEval}`];
  },
  // --- external storage (begin) ---
  // The origin private file system (src/kernel/opfs.web.ts, docs/architecture.md 外部存储). Checks that
  // are not about temporary contexts run in a persistent one where a temporary one has no OPFS.
  // Playwright's WebKit: none in a temporary context (the e2e step uses a persistent one).
  async 'OPFS: getDirectory() fails in a temporary context'(page) {
    const r = await opfs(page, `return 'ok';`).catch((e) => e.message);
    return [r !== 'ok', r];
  },
  // All three: a sync access handle locks its file, so the kernel parks an open file it moves or removes.
  async 'OPFS: a file with a sync access handle open cannot be removed or moved'(page) {
    const r = await anyOpfs(page, `const f = await dir.getFileHandle('a', { create: true }); const h = await f.createSyncAccessHandle();
      const out = [];
      for (const op of [() => dir.removeEntry('a'), () => f.move(dir, 'b')]) out.push(await op().then(() => 'done', (e) => e.name));
      h.close(); return out.join(', ');`);
    return [!r.includes('done'), r];
  },
  // Chromium: no move() on directories (renaming one moves its files one by one); WebKit: move() wants both arguments.
  async 'OPFS: a directory has no move()'(page) {
    const r = await anyOpfs(page, `const d = await dir.getDirectoryHandle('d', { create: true }); return typeof d.move;`);
    return [r !== 'function', r];
  },
  async 'OPFS: move(name) without the directory is refused'(page) {
    const r = await anyOpfs(page, `const f = await dir.getFileHandle('m', { create: true }); return f.move('n').then(() => 'moved', (e) => e.name);`);
    return [r !== 'moved', r];
  },
  // Chromium's temporary contexts keep OPFS in memory, with a limit that depends on the machine's (about 800
  // MiB in a container of 15 GB; 1 GiB fits on one of 62 GB): beyond it a truncate() does nothing, and a
  // write() that does not fit answers 2^32 - 8 (the driver checks sizes and counts: ENOSPC).
  async 'OPFS: a truncate() to 1 GiB does nothing in a temporary context'(page) {
    const r = await opfs(page, `const f = await dir.getFileHandle('big', { create: true }); const h = await f.createSyncAccessHandle();
      try { h.truncate(2 ** 30); const size = h.getSize(); const n = h.write(new Uint8Array(1), { at: 2 ** 30 + 7 }); return size + ' ' + n; } finally { h.truncate(0); h.close(); }`);
    return [r !== `${2 ** 30} 1`, `size and write count: ${r}`];
  },
  // A truncate() beyond the quota: Chromium lets it be (sparse), Firefox throws NS_ERROR_FILE_NO_DEVICE_SPACE
  // (not QuotaExceededError; the driver takes both for ENOSPC), WebKit QuotaExceededError, after which its
  // quota (1000 MB, which removed files keep counting against) drops to 5 MiB for good.
  async 'OPFS: after the quota is exceeded it shrinks (persistent context)'(page) {
    const r = await inPersistent(page, (p) =>
      opfs(p, `const est = async () => (await navigator.storage.estimate()).quota;
        const before = await est();
        const f = await dir.getFileHandle('q', { create: true }); const h = await f.createSyncAccessHandle();
        const exceeded = await (async () => { try { h.truncate(before + 2 ** 20); return h.getSize() === before + 2 ** 20 ? 'fits' : 'silently not'; } catch (e) { return e.name; } })();
        h.close(); await dir.removeEntry('q');
        return before + ' -> ' + exceeded + ' -> ' + await est();`),
    );
    const [before, , after] = r.split(' -> ');
    return [Number(after) < Number(before), r];
  },
  // What files cost of the quota. WebKit seems to charge a file the capacity of its access handle: 100 MiB for
  // 100 files of 100 bytes, 64 MiB for one of 37 MiB, and nothing back when they are removed. The steps of
  // 75-bigfile.mjs write some 450 MB and use up 965 MB of its 1000 MB.
  async 'OPFS: files cost more quota than their size, and still do once removed (persistent context)'(page) {
    const r = await inPersistent(page, (p) =>
      opfs(p, `const used = async () => Math.round((await navigator.storage.estimate()).usage / 2 ** 20);
        const write = async (name, blocks, block) => {
          const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
          for (let i = 0; i < blocks; i++) h.write(block, { at: i * block.length });
          h.flush(); h.close();
        };
        const base = await used();
        for (let i = 0; i < 100; i++) await write('s' + i, 1, new Uint8Array(100));
        const small = await used();
        await write('big', 37 * 16, new Uint8Array(65536).fill(7));
        const big = await used();
        for (let i = 0; i < 100; i++) await dir.removeEntry('s' + i);
        await dir.removeEntry('big');
        return [small - base, big - small, await used() - base].join(' ');`),
    );
    const [small, big, left] = r.split(' ').map(Number);
    return [small >= 4 || big >= 45 || left >= 16, `MiB used by 100 files of 100 bytes: ${small}; by a file of 37 MiB: ${big}; left after removing them: ${left}`];
  },
  // --- external storage (end) ---
};

// --- portal capture (begin) ---
// box.capturePortal() redraws a portal document: its DOM in an SVG <foreignObject>, as an image drawn on a canvas,
// then encoded (src/portal/capture.ts, docs/architecture.md: 截图). What the browsers do with such an image, without
// a library: what the library has to make up for, and what it cannot.
/** In the page: draws the SVG `svg` (its markup) on a canvas of its size by a data: or blob: URL; the canvas, or why not. */
const DRAW_SVG = `async (svg, how) => {
  const url = how === 'blob' ? URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' })) : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  const img = new Image();
  await new Promise((resolve, reject) => ((img.onload = resolve), (img.onerror = () => reject(new Error('the image does not load'))), (img.src = url)));
  const c = document.createElement('canvas');
  c.width = img.width;
  c.height = img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  return c;
}`;
/** In the page: the colour at (x, y) of canvas `c`, "#rrggbb" ("none" where nothing is drawn), or why it cannot be read. */
const PIXEL = `(c, x, y) => {
  try {
    const d = c.getContext('2d').getImageData(x, y, 1, 1).data;
    return d[3] === 0 ? 'none' : '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return e.name;
  }
}`;
Object.assign(checks, {
  // WebKit used to taint a canvas once an SVG image with a <foreignObject> was drawn on it (no getImageData, no
  // toBlob): the capture could then hand back nothing.
  async 'a canvas that an SVG image with a <foreignObject> was drawn on is tainted (data: and blob: URLs)'(page) {
    const r = await page.evaluate(
      async ([draw, pixel]) => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><foreignObject width="20" height="20"><div xmlns="http://www.w3.org/1999/xhtml" style="width:20px;height:20px;background:#f00"></div></foreignObject></svg>';
        const said = [];
        for (const how of ['data', 'blob']) {
          const c = await eval(draw)(svg, how).catch((e) => e.message);
          if (typeof c === 'string') said.push(`${how}: ${c}`);
          else said.push(`${how}: ${eval(pixel)(c, 10, 10)}, toBlob ${await new Promise((resolve) => c.toBlob((b) => resolve(b ? `${b.size} bytes` : 'null'))).catch((e) => e.name)}`);
        }
        return said;
      },
      [DRAW_SVG, PIXEL],
    );
    return [r.some((s) => /SecurityError/.test(s)), r.join('; ')];
  },
  // An SVG image loads nothing: a stylesheet, an image, a background image or a font that its <foreignObject> names
  // is not there (asked of the server: none of them is), so a capture inlines them (data: URLs, <style> text).
  async 'an SVG image loads none of the stylesheets, images and fonts its <foreignObject> names'(page) {
    foreignRequests.length = 0;
    const r = await page.evaluate(
      async ([draw, pixel]) => {
        const xhtml =
          `<div xmlns="http://www.w3.org/1999/xhtml"><link rel="stylesheet" href="${location.origin}/fo/sheet.css"/>` +
          `<style>@font-face { font-family: q; src: url(${location.origin}/fo/font.woff2); } div { width: 20px; height: 20px; } .bg { background: url(${location.origin}/fo/bg.svg); } .t { font-family: q; }</style>` +
          `<img src="${location.origin}/fo/img.svg" width="20" height="20" style="display:block"/><div class="bg"></div><div class="sheet"></div><span class="t">x</span></div>`;
        const c = await eval(draw)(`<svg xmlns="http://www.w3.org/2000/svg" width="20" height="80"><foreignObject width="20" height="80">${xhtml}</foreignObject></svg>`, 'data');
        await new Promise((resolve) => setTimeout(resolve, 500));
        return ['image', 'background', 'stylesheet'].map((what, i) => `${what} ${eval(pixel)(c, 10, 10 + 20 * i)}`).join(', ');
      },
      [DRAW_SVG, PIXEL],
    );
    return [foreignRequests.length === 0, `requests: ${foreignRequests.join(', ') || 'none'}; drawn: ${r}`];
  },
  // The DOM serialized as it is (XMLSerializer) loses what is not markup: a canvas's drawing, the value typed into an
  // input (a property, not the attribute), an element's scroll position; ::before is drawn where the rule is in a
  // <style> inside; a video shows its poster or nothing. Live, each shows its colour (or the typed text).
  async 'serialized into a <foreignObject>: a canvas, a typed input value and a scroll position are lost'(page) {
    const r = await page.evaluate(
      async ([draw, pixel]) => {
        const poster = Object.assign(document.createElement('canvas'), { width: 4, height: 4 });
        const pc = poster.getContext('2d');
        pc.fillStyle = '#00f';
        pc.fillRect(0, 0, 4, 4);
        const q = document.createElement('div');
        q.id = 'q';
        q.innerHTML =
          '<style>#q { position: relative; width: 300px; height: 40px; } #q > * { position: absolute; top: 0; width: 40px; height: 40px; margin: 0; padding: 0; border: 0; } ' +
          "#q .p::before { content: ''; display: block; width: 40px; height: 40px; background: #0f0; } #q input { width: 80px; font: 30px monospace; background: #fff; color: #000; }</style>" +
          '<canvas width="40" height="40" style="left:0"></canvas><input style="left:50px"><div style="left:140px;overflow:hidden"><div style="height:40px;background:#f80"></div><div style="height:40px;background:#08f"></div></div>' +
          `<div class="p" style="left:190px"></div><video style="left:240px;object-fit:fill" poster="${poster.toDataURL()}"></video>`;
        document.body.append(q);
        const live = q.querySelector('canvas').getContext('2d');
        live.fillStyle = '#f00';
        live.fillRect(0, 0, 40, 40);
        q.querySelector('input').value = 'MM';
        q.children[3].scrollTop = 40;
        const c = await eval(draw)(`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="40"><foreignObject width="300" height="40">${new XMLSerializer().serializeToString(q)}</foreignObject></svg>`, 'data');
        const px = eval(pixel);
        let ink = 0;
        const d = c.getContext('2d').getImageData(50, 0, 80, 40).data;
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] && d[i] + d[i + 1] + d[i + 2] < 200) ink++;
        return { canvas: px(c, 20, 20), input: ink ? `${ink} dark pixels` : 'no text', scrolled: px(c, 160, 20), before: px(c, 210, 20), video: px(c, 260, 20) };
      },
      [DRAW_SVG, PIXEL],
    );
    // Live: canvas #ff0000, input text, the scrolled box #0088ff, ::before #00ff00, the video's poster #0000ff.
    return [r.canvas !== '#ff0000' && r.input === 'no text' && r.scrolled !== '#0088ff', `canvas ${r.canvas}, input ${r.input}, scrolled box ${r.scrolled}, ::before ${r.before}, video ${r.video}`];
  },
  // WebKit encodes no WebP: canvas.toBlob() falls back to PNG for it (as the specification says for a type it does
  // not support), and a capture asked for image/webp would hand back another type.
  async 'canvas.toBlob("image/webp") gives a PNG'(page) {
    const r = await page.evaluate(async () => {
      const c = Object.assign(document.createElement('canvas'), { width: 4, height: 4 });
      c.getContext('2d').fillRect(0, 0, 4, 4);
      const types = [];
      for (const type of ['image/webp', 'image/jpeg', 'image/png']) types.push(`${type}: ${(await new Promise((resolve) => c.toBlob(resolve, type)))?.type}`);
      return types.join(', ');
    });
    return [/image\/webp: image\/png/.test(r), r];
  },
  // Where a capture puts the invisible iframe of a port (box.capturePortal(port)): browsers may stop painting an
  // iframe that is not on the screen (no animation frames), cross-origin ones (a box in a frame) in particular.
  async 'requestAnimationFrame does not run in an iframe out of the viewport'(page) {
    return [...(await rafIn(page, 'position:fixed;left:-10000px;top:0'))];
  },
  async 'requestAnimationFrame does not run in an iframe with opacity 0 in the viewport'(page) {
    return [...(await rafIn(page, 'position:fixed;left:0;top:0;opacity:0;pointer-events:none'))];
  },
});

/** The animation frames, in a second, of a same-origin and a cross-origin iframe (300 x 200) with the style `css`. */
async function rafIn(page, css) {
  const counts = await page.evaluate(
    ([css, other]) =>
      new Promise((resolve) => {
        const seen = {};
        addEventListener('message', (e) => {
          if (e.data?.raf === undefined) return;
          seen[e.data.raf] = e.data.frames;
          if (Object.keys(seen).length === 2) resolve(seen);
        });
        for (const [name, base] of [['same-origin', ''], ['cross-origin', other]]) {
          const f = document.createElement('iframe');
          f.style.cssText = `${css};width:300px;height:200px;border:0`;
          f.src = `${base}/raf#${name}`;
          document.body.append(f);
        }
      }),
    [css, `http://localhost:${server.address().port}`],
  );
  // A frame or two: the first paint, then nothing.
  return [counts['same-origin'] < 10 || counts['cross-origin'] < 10, `frames in a second: same-origin ${counts['same-origin']}, cross-origin ${counts['cross-origin']}`];
}
// --- portal capture (end) ---

// --- webcodecs (begin) ---
// WebCodecs behind /dev/webcodecs (src/kernel/webcodecs.web.ts): each check builds or decodes in the page itself.
const webcodecsChecks = {
  // Firefox, WebKit: a VideoFrame built with plane offsets (`layout`) holds other bytes than those planes; packed
  // planes without a layout are read right. The device builds such frames from a packed copy (frameSource()).
  async 'VideoFrame(buffer, { layout }) reads the planes from elsewhere'(page) {
    const r = await page.evaluate(async () => {
      const w = 16, h = 8, base = 100;
      const buf = new Uint8Array(base + w * h * 2);
      for (let i = 0; i < (w * h * 3) / 2; i++) buf[base + i] = 1 + (i % 251);
      const layout = [{ offset: base, stride: w }, { offset: base + w * h, stride: w / 2 }, { offset: base + w * h + (w * h) / 4, stride: w / 2 }];
      const frame = new VideoFrame(buf, { format: 'I420', codedWidth: w, codedHeight: h, timestamp: 0, layout });
      const got = new Uint8Array(frame.allocationSize());
      await frame.copyTo(got);
      frame.close();
      return got.findIndex((v, i) => v !== buf[base + i]);
    });
    return [r >= 0, r >= 0 ? `first wrong byte at ${r}` : 'planes read right'];
  },
  // WebKit: AudioData refuses shared memory, which the specification allows (AllowSharedBufferSource).
  async 'AudioData refuses a SharedArrayBuffer'(page) {
    const r = await page.evaluate(() => {
      try {
        const data = new Uint8Array(new SharedArrayBuffer(3840));
        new AudioData({ format: 'f32-planar', sampleRate: 48000, numberOfFrames: 480, numberOfChannels: 2, timestamp: 0, data }).close();
        return 'accepted';
      } catch (e) {
        return `${e.name}: ${e.message}`;
      }
    });
    return [r !== 'accepted', r];
  },
  // WebKit: AudioData.copyTo() without a conversion (no format, or its own) takes the web process down, planar or
  // interleaved; into another format it copies (the device takes the other layout and lays the samples out again).
  async 'AudioData.copyTo() without a conversion crashes the page'(page) {
    const r = await race(
      page.evaluate(() => {
        const a = new AudioData({ format: 'f32', sampleRate: 48000, numberOfFrames: 960, numberOfChannels: 2, timestamp: 0, data: new Float32Array(1920) });
        try {
          a.copyTo(new Uint8Array(7680), { planeIndex: 0 });
          return 'copied';
        } catch (e) {
          return `${e.name}: ${e.message}`;
        } finally {
          a.close();
        }
      }).catch((e) => `page gone: ${String(e).split('\n')[0]}`),
      20000,
      'no answer in 20 s',
    );
    return [/page gone/.test(r), r];
  },
  // Firefox (Linux): decoded pictures are BGRX, whatever the stream; copyTo() converts only to RGB formats, so
  // programs get them as BGRX (the device passes the format on).
  async 'VideoDecoder hands out RGB pictures (BGRX)'(page) {
    const r = await page.evaluate(() => decodeRamp('vp09.00.10.08', VP9_RAMP));
    return [/^BGR|^RGB/.test(r.format ?? ''), JSON.stringify(r)];
  },
  // WebKit (Linux): VP9 pictures come out wrong (luma off by tens on average; a uniform grey frame decodes
  // fine, so it is where the samples land). Encoding there is wrong as well (tests/e2e/steps/72-webcodecs.mjs).
  async 'VP9 decodes a 320x240 ramp to something else'(page) {
    const r = await page.evaluate(() => decodeRamp('vp09.00.10.08', VP9_RAMP));
    return [!!r.error || r.meanError > 3, JSON.stringify(r)];
  },
  async 'H.264 decodes a 320x240 ramp to something else'(page) {
    const r = await page.evaluate(() => decodeRamp('avc1.42c00d', H264_RAMP));
    return [!!r.error || r.meanError > 3, JSON.stringify(r)];
  },
  // WebKit (Linux): the AV1 encoder takes down the web process after about ten frames (10 encode, 12 do not).
  async 'AV1 VideoEncoder crashes the page after ten-odd frames'(page) {
    const r = await race(
      page.evaluate(async () => {
        const chunks = [];
        const enc = new VideoEncoder({ output: (c) => chunks.push(c), error: () => {} });
        enc.configure({ codec: 'av01.0.04M.08', width: 320, height: 240, bitrate: 1_000_000 });
        for (let i = 0; i < 16; i++) {
          const f = new VideoFrame(new Uint8Array(320 * 240 * 1.5).fill(i * 8), { format: 'I420', codedWidth: 320, codedHeight: 240, timestamp: i });
          enc.encode(f);
          f.close();
        }
        await enc.flush();
        return `${chunks.length} chunks`;
      }).catch((e) => `page gone: ${String(e).split('\n')[0]}`),
      20000,
      'no answer in 20 s',
    );
    return [!/chunks/.test(r), r];
  },
};
// A 320x240 luma ramp, 16 + (x + y) / 3, as VP9 and H.264 key frames (FFmpeg's libvpx-vp9 and libx264, SEI
// removed), and how far a decoder's picture is from it on average (luma back from RGB where it is RGB).
const webcodecsSetup = `
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  window.VP9_RAMP = b64('gkmDQgAT8A72CDgkHBhCAAHAYfY/Ve7t4GdX07Wviuyumvit+/9X+u7Uu/AAABMnN1aMn2tsBDa/enE9+1gBWv+6cT37WAFa/7n6MgSVuxr/sGLhQbORDK/7KfmXbAtzWAhtfvPcmmK2lfYCG1+87Jd7cHG9f9wfz0ogGZ+v+6h7yP5XG9f9kNGQJK3Y1/2QcmmK2lfYCG1+8INkTnrSBWAhtfvTie/awArX/c7Jd7cHG9f9z9GQJK3Y1/2DFwoNnIhlf9lPzLtgW5rAQ2v3nuTTFbSvsBDa/edku9uDjev+4PgUFlkXzX/ZByaYraV9gIbX70/zLtgW5rAQ2v3nZLvbg43r/uClBvCslkV/3P0ZAkrdjX/ZDRkCSt2Nf9kHJpitpX2AhtfvBYn+KEbvLAQ2v3nZLvbg43r/udku9uDjev+5+jIElbsa/7BOCoWWRfNf9kHJpitpX2AhtfvPcmmK2lfYCG1+87Jd7cHG9f9wUoN4Vksiv+5+jIElbsa/7IaMgSVuxr/sg5NMVtK+wENr94P56UQDM/X/c/RkCSt2Nf9lDEQJK3Y1/2QcmmK2lfYCG1+8Fif4oRu8sBDa/edku9uDjev+52S724ON6/7n6MgSVuxr/sE4KhZZF81/2QcmmK2lfYCG1+89yaYraV9gIbX7zsl3twcb1/3BSg3hWSyK/7n6MgSVuxr/shoyBJW7Gv+yDk0xW0r7AQ2v3gsT/FCN3lgIbX7zsl3twcb1/3OyXe3BxvX/c/RkCSt2Nf9gw2ROetIFYCG1+87Jd7cHG9f90ctpZ539w74iVTWCZuMlXBcFQssi+a/7IOTTFbSvsBDa/eZzzLajLE347zRNz4d8RKoKUG8KyWRX/c/RkCSt2Nf9jmCZuMlXM55ltRliCxP8UI3eWAhtfvOyXe3BxvX/c347zRNz4d8RKprBM3GSrguCoWWRfNf9kHJpitpX2AhtfvM55ltRlib8d5om58O+IlT8AA==');
  window.H264_RAMP = b64('AAAAAWdCwA3ZAUH7ARAAAAMAEAAAAwPA8UKkgAAAAAFoy4PLIAAAAWWIhCcmBdYAAiM1jwaiQPBqEgeDUSB4NRIHg1CQPBqJA8GokDwahIHg1EgeDUSB4NQkDwaiQPBqJA8GoSB4NRIHg1EgeDUJA8GokDwaiQLBqJkXUvLy6l5eXUvLy8vLy8vLy8vLy9YNQmReXcvLuXl3Ly7l3Ly8u5eXl3Ly8u5esGomReXl3Ly7l5eXl5dS7l5dS7l5dS7l5dVg1EyLqXcvLy8upeXcvLy7l1LuXl5eXl5esGoTIvLy7l5dS7l5eXl5eXcvLy8vLy8vWDUTIvLuXl1LuXl1LuXl5dy8vLuXl5dy8vWDUTIupeXl5eXUvLy8u5eXl5eXl5eXl6wahMi8u5eXcvLuXl5dy8u5eXl5eXl5eXrBqJkXl3Ly8vLy8u5eXl3LqXl5eXl5eXrBqJkXl5dS8vLy7l5eXcvLy8vLy7l5eXdYNQmReXl3LuXl3Ly7l3Ly8upeXcu5eXl3L1g1EyLy7l5dS7l5eXl1Ly6l5eXl1LqXl1LqsGomReXl1LuXl5eXl5eXl5eXl5eXl5esGoTIvLy7l5eXcvLy8vLuXl5eXcvLy7l8');
  window.decodeRamp = (codec, data) => new Promise((resolve) => {
    const d = new VideoDecoder({
      output: async (f) => {
        const { format, codedWidth: w } = f;
        const buf = new Uint8Array(f.allocationSize());
        const lay = await f.copyTo(buf);
        f.close();
        const rgb = !/^(I4|NV12)/.test(format), bgr = /^BGR/.test(format);
        let sum = 0;
        for (let y = 0; y < 240; y++)
          for (let x = 0; x < 320; x++) {
            const o = lay[0].offset + y * lay[0].stride;
            const p = o + 4 * x;
            const v = rgb ? 16 + (219 / 255) * (0.299 * buf[p + (bgr ? 2 : 0)] + 0.587 * buf[p + 1] + 0.114 * buf[p + (bgr ? 0 : 2)]) : buf[o + x];
            sum += Math.abs(v - (16 + Math.floor((x + y) / 3)));
          }
        resolve({ format, width: w, meanError: +(sum / (320 * 240)).toFixed(1) });
      },
      error: (e) => resolve({ error: e.message }),
    });
    d.configure({ codec });
    d.decode(new EncodedVideoChunk({ type: 'key', timestamp: 0, data }));
    d.flush().catch(() => {});
  });`;
for (const [label, check] of Object.entries(webcodecsChecks)) {
  checks[label] = async (page) => {
    if (!(await page.evaluate(() => typeof VideoDecoder === 'function'))) return [null, 'no WebCodecs'];
    await page.evaluate(webcodecsSetup);
    return check(page);
  };
}
// --- webcodecs (end) ---

/** Runs `body`, the text of an async function, in a dedicated worker of the page; resolves with what it returns. */
const inWorker = (page, body) =>
  page.evaluate((body) => {
    const code = `(async () => { ${body} })().then((r) => postMessage(r), (e) => postMessage('error: ' + e));`;
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    return new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data)));
  }, body);

/**
 * Runs `body` (the text of an async function of `dir`, a fresh OPFS directory) in a worker; resolves with
 * its result or error, and fails where the context has no OPFS.
 */
async function opfs(page, body) {
  const r = await page.evaluate((body) => {
    const code = `navigator.storage.getDirectory().then(async (root) => {
      const dir = await root.getDirectoryHandle('q' + Math.random(), { create: true });
      try { return String(await (async () => { ${body} })()); } catch (e) { return e.name + ': ' + e.message; } finally { await root.removeEntry(dir.name, { recursive: true }).catch(() => {}); }
    }, (e) => ({ none: e.name + ': ' + e.message })).then((r) => postMessage(r));`;
    const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    return new Promise((resolve) => (worker.onmessage = (e) => resolve(e.data)));
  }, body);
  if (typeof r !== 'string') throw new Error(`no OPFS here (${r.none})`);
  return r;
}

/** Runs `fn` on a page like `page` in a persistent context of the same browser. */
async function inPersistent(page, fn) {
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/quirks-`);
  const context = await page.context().browser().browserType().launchPersistentContext(dir);
  try {
    const p = await context.newPage();
    await p.goto(page.url());
    return await fn(p);
  } finally {
    await context.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** opfs(), in a persistent context where the page's has no OPFS. */
const anyOpfs = (page, body) => opfs(page, body).catch(() => inPersistent(page, (p) => opfs(p, body)));

const only = new RegExp(process.env.ONLY || '.');
for (const name of (process.env.BROWSERS || 'chromium,firefox,webkit').split(',')) {
  const browser = await playwright[name].launch();
  console.log(`${name} ${browser.version()}`);
  for (const [label, check] of Object.entries(checks)) {
    if (!only.test(label)) continue;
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
