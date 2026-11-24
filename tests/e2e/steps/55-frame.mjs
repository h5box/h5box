// A box on an origin of its own (boot({ frame }), src/frame), in the browser.
// The demo is opened at this server's 127.0.0.1 origin with ?frame=<its frame
// page at the localhost origin>, ?node=1 and ?net=<a Wisp gateway>, in a
// browser context of its own whose embedding origin holds canaries
// (IndexedDB, Cache API, localStorage).
//
// The whole API works through the frame: programs, the terminal, files,
// /root's volume across a reload (its store on the embedding page's origin, as
// a volume's is), portals in
// an iframe and through box.fetch, streams and WebSockets, the outbound
// network through the gateway, sharing through a relay. From inside the box a
// JavaScript executable (../frame-probe.ts) finds the frame's storage and not
// the page's, and the frame's Content-Security-Policy refuses its fetches and
// WebSockets to the page's origin and to a third host (the requests never
// reach those servers) but lets it reach the gateway. A page served by a
// program in the box, in an iframe of the embedding page, reaches neither the
// page's DOM nor its storage. Then what the frame costs: boot time and the
// latency of a call and of terminal echo, with and without it. Last, the
// iframe in a node the embedder gives (FrameOptions.parent), in a shadow root.
//
// Playwright's Firefox cannot reach a cross-origin iframe of a cross-origin
// isolated page, and loses the page itself after it navigates (see 浏览器差异
// in docs/architecture.md). So what the frame and the box's pages show is
// read from inside them (a JavaScript executable, a probe page that reports
// to the embedding page), and the reload is a new page of the same context;
// the frame's own document is checked directly where Playwright can reach it.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { digestOf } from '../../unit/image-forge.ts';
import { serveEmbedders } from '../embedders.mjs';

const PORT = 8086;
const CANARY = 'embedder-canary';
/** `text` as a regular expression that matches it alone. */
const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export default async function ({ page, step, assert, root, url, requested, browserName }) {
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const { startRelay } = await import(pathToFileURL(path.join(root, 'relay/server.ts')).href);
  const { SCRIPT_MAGIC } = await import(pathToFileURL(path.join(root, 'src/kernel/loader.ts')).href);
  const esbuild = await import('esbuild');

  const embedder = new URL(url).origin;
  const frameOrigin = `http://localhost:${new URL(url).port}`;
  const frameUrl = `${frameOrigin}/dist/frame.html`;
  // A third host, which notes every request it gets.
  const thirdLog = [];
  const third = http.createServer((req, res) => {
    thirdLog.push(req.url);
    res.end('third host\n');
  });
  third.on('upgrade', (req, socket) => {
    thirdLog.push(req.url);
    socket.destroy();
  });
  await new Promise((resolve) => third.listen(0, '127.0.0.1', resolve));
  const thirdOrigin = `http://127.0.0.1:${third.address().port}`;
  // The kernel connects to the gateway from the frame's origin; the page connects to the relay from its own.
  const gateway = await startGateway({ port: 0, token: randomBytes(12).toString('hex'), origins: [frameOrigin], allowPrivate: true });
  const relayToken = randomBytes(12).toString('hex');
  const relay = await startRelay({ port: 0, token: relayToken, origins: [embedder] });
  const browser = page.context().browser();
  const context = await browser.newContext();
  const visitorContext = await browser.newContext();
  const errors = [];
  const newPage = async () => {
    const created = await context.newPage();
    created.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    created.on('pageerror', (err) => errors.push(String(err)));
    return created;
  };
  let p = await newPage();
  const seen = requested.length;
  const demo = `${url}?frame=${encodeURIComponent(frameUrl)}&node=1&net=${encodeURIComponent(gateway.url)}`;
  /** The frame's document, where Playwright can reach it (not in Firefox). */
  const frame = () => p.frames().find((f) => f.url() === frameUrl);
  /** Gives up on a call that Playwright's Firefox may never answer for a page it lost. */
  const within = (promise, ms = 10000) =>
    Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]).catch(() => {});
  const screen = () =>
    p.evaluate(() => {
      const b = window.xterm.buffer.active;
      const lines = [];
      for (let i = 0; i < b.length; i++) lines.push(b.getLine(i).translateToString(true));
      return lines.join('\n');
    });
  const onScreen = async (pattern) => {
    for (const deadline = performance.now() + 20000; !pattern.test(await screen()); await p.waitForTimeout(50)) {
      if (performance.now() > deadline) throw new Error(`timed out waiting for ${pattern}\n${await screen()}`);
    }
  };
  const capture = (cmd, args) =>
    p.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.h5box.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  const booted = async () => {
    await p.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
    await onScreen(/root@h5box.*# $/m);
  };
  /** Embedding pages of a server of their own (../embedders.mjs), whose policy headers their query gives. */
  const embedders = () => serveEmbedders(root);

  try {
    await step('frame: the demo with ?frame= boots its box in an iframe on another origin', async () => {
      // Canaries on the embedding page's origin (any document of it will do).
      await p.goto(`${url}frame-canary`);
      await p.evaluate(async (name) => {
        await new Promise((resolve, reject) => {
          const req = indexedDB.open(name);
          req.onsuccess = () => resolve(req.result.close());
          req.onerror = () => reject(req.error);
        });
        await (await caches.open(name)).put('/canary', new Response('secret'));
        localStorage.setItem(name, 'secret');
      }, CANARY);
      await p.goto(demo);
      await booted();
      assert.equal(await p.evaluate(() => crossOriginIsolated), true);
      assert.match(await p.textContent('#status'), new RegExp(`isolated on ${frameOrigin} · network through a gateway · Node\\.js \\(experimental\\)`));
      assert.equal(await p.getAttribute('iframe[title="h5box"]', 'src'), frameUrl);
      // The JavaScript executable below checks isolation and the policy from inside the box everywhere.
      if (frame()) {
        const inside = await frame().evaluate(() => ({
          isolated: crossOriginIsolated,
          policy: document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
        }));
        assert.equal(inside.isolated, true);
        assert.match(inside.policy, new RegExp(`connect-src 'self' ${gateway.url}(;|$)`));
      } else {
        assert.equal(browserName, 'firefox', 'Playwright reaches the frame in this browser');
      }
      await p.click('#terminal');
      await p.keyboard.type('echo typed-in-the-frame\n');
      await onScreen(/\ntyped-in-the-frame\n/);
    });

    await step('frame: programs, files and signals through the frame', async () => {
      const r = await p.evaluate(async () => {
        const box = window.h5box;
        let out = '';
        const code = await box.run('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
        await box.createDirectory('/home/framed/dir', { recursive: true });
        const f = await box.createFile('/home/framed/dir/a.txt', 'utf-8');
        await f.write('written through the frame\n');
        await f.close();
        await box.writeFile('/home/framed/b.bin', new Uint8Array([1, 2, 3]));
        const sleeper = box.run('/bin/sleep', ['100']);
        await sleeper.started;
        await sleeper.kill();
        return {
          code,
          out,
          text: await box.readFile('/home/framed/dir/a.txt', 'utf-8'),
          bin: [...(await box.readFile('/home/framed/b.bin'))],
          entries: (await box.readDirectory('/home/framed')).map((e) => `${e.name}:${e.type}`).sort(),
          size: (await box.stat('/home/framed/dir/a.txt')).size,
          killed: await sleeper.exited,
        };
      });
      assert.deepEqual(r, {
        code: 3,
        out: 'out\n',
        text: 'written through the frame\n',
        bin: [1, 2, 3],
        entries: ['b.bin:file', 'dir:directory'],
        size: 26,
        killed: { code: null, signal: 15 },
      });
    });

    await step("frame: /root's volume across a reload, its store on this page's origin", async () => {
      await p.click('#terminal');
      await p.keyboard.type('echo kept > /root/framed.txt; echo saved\n');
      await onScreen(/\nsaved\n/);
      await p.evaluate(() => window.h5box.sync());
      // As a reload: the next page boots while this one still holds the box's storage.
      const previous = p;
      p = await newPage();
      const loading = p.goto(demo);
      await within(previous.close());
      await loading;
      await booted();
      assert.equal(await p.evaluate(() => window.h5box.readFile('/root/framed.txt', 'utf-8')), 'kept\n');
      const storage = () => Promise.all([indexedDB.databases().then((d) => d.map((x) => x.name).sort()), caches.keys()]);
      // The volume's store is this page's (volumes.md); the frame's origin has the image cache.
      assert.deepEqual(await p.evaluate(storage), [[CANARY, 'h5box-demo-root'].sort(), [CANARY]]);
      // The JavaScript executable below lists the frame's storage from inside the box everywhere.
      if (frame()) {
        const [databases, cacheNames] = await frame().evaluate(storage);
        assert.ok(!databases.includes(CANARY) && !databases.includes('h5box-demo-root'), databases.join());
        assert.ok(cacheNames.includes('h5box-images') && !cacheNames.includes(CANARY), cacheNames.join());
      }
    });

    await step('frame: portals in an iframe and through box.fetch, streams and WebSockets', async () => {
      // The probe page tells the embedding page what it can reach of it, and
      // echoes a message through a WebSocket to its server (the shim of portal documents).
      const probePage = `<!doctype html><script>
        const r = { origin: location.origin, local: localStorage.getItem(${JSON.stringify(CANARY)}) };
        try { r.dom = parent.document.title; } catch (e) { r.dom = e.name; }
        try { r.storage = parent.localStorage.getItem(${JSON.stringify(CANARY)}); } catch (e) { r.storage = e.name; }
        const echo = new Promise((resolve) => {
          const ws = new WebSocket('/_ws');
          ws.onopen = () => ws.send('through the shim');
          ws.onmessage = (e) => (resolve(e.data), ws.close());
          ws.onerror = () => resolve('WebSocket error');
        });
        Promise.all([indexedDB.databases(), caches.keys(), echo]).then(([d, c, e]) => {
          r.databases = d.map((x) => x.name);
          r.caches = c;
          r.echo = e;
          parent.postMessage({ probe: r }, '*');
        });
      </script>`;
      // The page the demo previews says what it shows.
      const index = '<!doctype html><title>framed</title><h1>Served from the framed box</h1><script>parent.postMessage({ previewed: document.querySelector("h1").textContent }, "*")</script>';
      await p.evaluate(
        async ([port, probe, index]) => {
          const box = window.h5box;
          window.previewed = new Promise((resolve) =>
            addEventListener('message', (e) => e.data?.previewed && e.source === document.querySelector('#preview').contentWindow && resolve([e.data.previewed, e.origin])),
          );
          await box.writeFile('/srv/framed/index.html', index);
          await box.writeFile('/srv/framed/probe.html', probe);
          window.framedServer = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/framed']);
        },
        [PORT, probePage, index],
      );
      await p.waitForSelector(`#portals a[data-port="${PORT}"]`, { timeout: 10000 });
      const portal = await p.evaluate((port) => window.h5box.portalUrl(port), PORT);
      assert.match(portal, new RegExp(`^${frameOrigin}/__portal__/[a-z0-9]+/${PORT}/$`));
      assert.equal(await p.getAttribute(`#portals a[data-port="${PORT}"]`, 'href'), portal);
      // The demo previews the portal in an iframe on the frame's origin.
      const previewed = await p.evaluate(() =>
        Promise.race([window.previewed, new Promise((resolve) => setTimeout(() => resolve('the preview did not load'), 10000))]),
      );
      assert.deepEqual(previewed, ['Served from the framed box', frameOrigin]);

      const api = await p.evaluate(async (port) => {
        const box = window.h5box;
        const whole = await box.fetch(port, { path: '/' });
        const t0 = performance.now();
        const streamed = await box.fetch(port, { path: '/_stream?n=3&ms=200', stream: true });
        const reader = streamed.body.getReader();
        const arrivals = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arrivals.push([Math.round(performance.now() - t0), new TextDecoder().decode(value)]);
        }
        const ws = box.webSocket(port, '/_ws');
        await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = () => reject(new Error('WebSocket error')))));
        const got = new Promise((resolve) => (ws.onmessage = (e) => resolve(e.data)));
        ws.send('through box.webSocket');
        const echo = await got;
        ws.close();
        return { status: whole.status, body: new TextDecoder().decode(whole.body), arrivals, echo };
      }, PORT);
      assert.equal(api.status, 200);
      assert.match(api.body, /Served from the framed box/);
      assert.equal(api.arrivals.map((a) => a[1]).join(''), 'chunk 0\nchunk 1\nchunk 2\n');
      assert.ok(api.arrivals.at(-1)[0] - api.arrivals[0][0] >= 300, JSON.stringify(api.arrivals));
      assert.equal(api.echo, 'through box.webSocket');

      // A page of the box, in an iframe of the embedding page, is another origin to it.
      const probe = await p.evaluate(
        (src) =>
          new Promise((resolve, reject) => {
            const f = document.createElement('iframe');
            const timer = setTimeout(() => reject(new Error('the portal page did not report')), 10000);
            addEventListener('message', function onProbe(ev) {
              if (ev.source !== f.contentWindow || !ev.data?.probe) return;
              removeEventListener('message', onProbe);
              clearTimeout(timer);
              f.remove();
              resolve(ev.data.probe);
            });
            f.src = src;
            document.body.append(f);
          }),
        `${portal}probe.html`,
      );
      assert.equal(probe.origin, frameOrigin);
      // The WebSocket shim of a portal document reaches the box through the frame.
      assert.equal(probe.echo, 'through the shim');
      assert.deepEqual([probe.dom, probe.storage, probe.local], ['SecurityError', 'SecurityError', null]);
      assert.ok(!probe.databases.includes(CANARY) && !probe.caches.includes(CANARY), JSON.stringify(probe));
    });

    await step('frame: the outbound network through a Wisp gateway, and sharing through a relay', async () => {
      const curl = await capture('/bin/toolbox', ['curl', `http://10.0.2.2:${third.address().port}/through-the-gateway`]);
      assert.deepEqual(curl, { code: 0, out: 'third host\n' });
      assert.ok(thirdLog.includes('/through-the-gateway'));
      const shared = await p.evaluate(
        async ([port, relayUrl]) => {
          window.framedShare = await window.h5box.share(port, { relay: relayUrl });
          return window.framedShare.url;
        },
        [PORT, `ws://127.0.0.1:${relay.port}/${relayToken}/`],
      );
      const visitor = await visitorContext.newPage();
      const res = await visitor.goto(shared);
      assert.equal(res.status(), 200);
      assert.equal(await visitor.title(), 'framed');
      await p.evaluate(() => window.framedShare.close());
      assert.equal((await visitor.goto(shared)).status(), 404);
    });

    await step('frame: a JavaScript executable in the box reaches neither the page nor other hosts', async () => {
      const out = await esbuild.build({
        entryPoints: [path.join(root, 'tests/e2e/frame-probe.ts')],
        bundle: true,
        write: false,
        format: 'iife',
        target: 'es2022',
      });
      await p.evaluate(([file, text]) => window.h5box.writeFile(file, text, { mode: 0o755 }), ['/tmp/frame-probe', SCRIPT_MAGIC + out.outputFiles[0].text]);
      const r = await capture('/tmp/frame-probe', [embedder, thirdOrigin, gateway.url, `${frameOrigin}/dist/process.worker.js`]);
      assert.equal(r.code, 0, r.out);
      const report = JSON.parse(r.out);
      assert.equal(report.origin, frameOrigin);
      assert.equal(report.isolated, true);
      assert.ok(!report.databases.includes(CANARY) && !report.databases.includes('h5box-demo-root'), report.databases.join());
      assert.ok(report.caches.includes('h5box-images') && !report.caches.includes(CANARY), report.caches.join());
      assert.deepEqual(report.fetch, {
        embedder: 'refused (TypeError)',
        embedderNoCors: 'refused (TypeError)',
        third: 'refused (TypeError)',
        thirdNoCors: 'refused (TypeError)',
        frame: 'reached',
      });
      // Chromium fails a WebSocket the policy refuses with an error event; Firefox and WebKit throw from the constructor.
      const wsRefused = { chromium: 'refused', firefox: 'refused (NS_ERROR_CONTENT_BLOCKED)', webkit: 'refused (SecurityError)' }[browserName];
      assert.deepEqual(report.webSocket, { embedder: wsRefused, third: wsRefused, gateway: 'open' });
      assert.equal(report.worker, 'refused');
      // The policy refused them (WebKit reports no securitypolicyviolation in a worker): none of these requests left the browser.
      if (browserName !== 'webkit') {
        for (const to of [embedder, thirdOrigin]) {
          assert.ok(report.violations.some((v) => v.startsWith(`connect-src ${to}`)), report.violations.join('\n'));
        }
      }
      assert.deepEqual(
        [...requested.slice(seen), ...thirdLog].filter((u) => u.includes('frame-probe-leak')),
        [],
      );
      // The Node.js runtime (demo/apps/node.jsexe) runs under the policy: it evaluates code, and compiles WebAssembly.
      if (await p.evaluate(() => window.h5box.exists('/usr/bin/node'))) {
        const wasm = 'new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])';
        const node = await capture('/usr/bin/node', ['-e', `WebAssembly.compile(${wasm}).then(() => console.log(process.platform + (6 * 7)))`]);
        assert.deepEqual(node, { code: 0, out: 'linux42\n' });
        // So do its worker threads (workers from blob: URLs) and its native library (crypto, Brotli).
        const more = `
          setTimeout(() => (console.log('the worker thread did not answer in 30 s'), process.exit(2)), 30000).unref();
          const { Worker } = require('worker_threads'); const zlib = require('zlib'); const crypto = require('crypto');
          const w = new Worker('require("worker_threads").parentPort.postMessage(require("worker_threads").workerData * 2)', { eval: true, workerData: 21 });
          w.on('message', (n) => {
            const packed = zlib.brotliCompressSync(Buffer.from('framed'.repeat(100)));
            const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
            const ok = crypto.verify('sha256', packed, key.publicKey, crypto.sign('sha256', packed, key.privateKey));
            console.log(n, zlib.brotliDecompressSync(packed).length, ok);
          });
          w.on('exit', (code) => process.exit(code));`;
        // Its header says whether it was built with the library (tools/nodejs/build.mjs NATIVE_NOTE).
        const native = await p.evaluate(() => window.h5box.readFile('/usr/bin/node', 'utf-8').then((t) => t.slice(0, 65536).includes('It embeds its native library')));
        const threads = await capture('/usr/bin/node', ['-e', more]);
        if (native) assert.deepEqual(threads, { code: 0, out: '42 600 true\n' });
        else assert.equal(threads.code, 1, threads.out);
      }
    });

    await step('frame: what it costs (boot, a call, terminal echo), with and without the frame', async () => {
      const m = await p.evaluate(
        async ([frameUrl, frameOrigin]) => {
          const at = (xs, q) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length * q)];
          const median = (xs) => at(xs, 0.5);
          const measure = async (options) => {
            const boots = [];
            let box;
            for (let i = 0; i < 4; i++) {
              await box?.shutdown();
              const t0 = performance.now();
              box = await window.boot(options);
              boots.push(performance.now() - t0);
            }
            const calls = [];
            for (let i = 0; i < 300; i++) {
              const t0 = performance.now();
              await box.exists('/');
              calls.push(performance.now() - t0);
            }
            let echoed = null;
            const term = await box.createCustomTerminal({ onOutput: () => echoed?.() });
            const echoes = [];
            for (let i = 0; i < 100; i++) {
              const t0 = performance.now();
              await new Promise((resolve) => {
                echoed = resolve;
                term.input('x');
              });
              echoes.push(performance.now() - t0);
            }
            // Output: 50,000 lines (289 KB) on the terminal; its events come before the exit's.
            let bytes = 0;
            const sink = await box.createCustomTerminal({ onOutput: (d) => (bytes += d.byteLength) });
            const t0 = performance.now();
            await box.run('/bin/sh', ['-c', 'seq 1 50000'], { terminal: sink });
            const output = performance.now() - t0;
            await box.shutdown();
            // The first boot fetches and compiles what later ones find cached.
            return {
              firstBoot: boots[0],
              boot: median(boots.slice(1)),
              call: median(calls),
              call90: at(calls, 0.9),
              echo: median(echoes),
              echo90: at(echoes, 0.9),
              output,
              bytes,
            };
          };
          return {
            page: await measure({ rootfs: new URL('rootfs.h5img', location.href).href }),
            frame: await measure({ rootfs: `${frameOrigin}/rootfs.h5img`, frame: frameUrl }),
          };
        },
        [frameUrl, frameOrigin],
      );
      const ms = (x) => `${x.toFixed(2)} ms`;
      for (const [name, r] of Object.entries(m)) {
        console.log(
          `  ${name === 'page' ? 'in the page' : 'in a frame '}: boot ${ms(r.boot)} (first ${ms(r.firstBoot)}), ` +
            `call ${ms(r.call)} (p90 ${ms(r.call90)}), terminal echo ${ms(r.echo)} (p90 ${ms(r.echo90)}), ` +
            `${r.bytes} bytes of terminal output in ${ms(r.output)}`,
        );
      }
      // Generous bounds: the frame is a port's hop, not a relay through another thread.
      assert.ok(m.frame.call < 5 && m.frame.echo < 5, JSON.stringify(m));
    });

    await step('frame: the iframe goes into the node the embedder gives, also in a shadow root; a box whose frame goes away knows it', async () => {
      const r = await p.evaluate(
        async ([frameUrl, frameOrigin]) => {
          /** Every wait of this round, by name: how it ended, and when. */
          const log = [];
          const out = { log };
          /**
           * `promise`, given `ms` at most: { value } or { err }, and how long it took. One that does not end within
           * them stops the round (`stuck`), which then says where it waited.
           */
          const wait = async (name, promise, ms) => {
            const t0 = performance.now();
            let timer;
            const r = await Promise.race([
              Promise.resolve(promise).then((value) => ({ value }), (err) => ({ err })),
              new Promise((resolve) => (timer = setTimeout(() => resolve(null), ms))),
            ]);
            clearTimeout(timer);
            const took = Math.round(performance.now() - t0);
            log.push(`${name}: ${!r ? `no end within ${ms / 1000} s` : r.err ? `${r.err.code ?? r.err.name} after ${took} ms` : `${took} ms`}`);
            if (!r) throw Object.assign(new Error(`no end within ${ms / 1000} s`), { stuck: name });
            return { ...r, ms: took };
          };
          const ok = async (name, promise, ms) => {
            const r = await wait(name, promise, ms);
            if (r.err) throw r.err;
            return r.value;
          };
          const iframes = () => document.querySelectorAll('iframe').length;
          const light = iframes();
          // The embedder's own root: a node in a closed shadow root.
          const host = document.createElement('div');
          document.body.append(host);
          const shadow = host.attachShadow({ mode: 'closed' });
          const inner = document.createElement('div');
          shadow.append(inner);
          try {
            for (const [name, parent] of [['node', inner], ['shadowRoot', shadow]]) {
              const box = await ok(`boot() into the ${name}`, window.boot({ frame: { url: frameUrl, parent } }), 30_000);
              out[name] = { inParent: parent.querySelectorAll('iframe').length, inLightDom: iframes() - light, call: await ok(`a call of the box in the ${name}`, box.exists('/'), 10_000) };
              await ok(`shutdown() of the box in the ${name}`, box.shutdown(), 10_000);
              out[name].afterShutdown = parent.querySelectorAll('iframe').length;
            }
            // A frame page that does not start: rejected, and its iframe taken out again. Chromium loads an error page
            // (5 s after its load); Firefox and WebKit fire no load for what a policy refuses (the 20 s without one).
            const failed = await wait('boot() of a frame page that does not start (missing.html)', window.boot({ frame: { url: `${frameOrigin}/dist/missing.html`, parent: inner } }), 40_000);
            [out.failed, out.failedMs, out.failedWhy] = [failed.err?.code ?? 'booted', failed.ms, failed.err?.message];
            out.afterFailure = inner.querySelectorAll('iframe').length;
            out.detached = (await wait('boot() into a node outside the document', window.boot({ frame: { url: frameUrl, parent: document.createElement('div') } }), 5_000)).err?.code ?? 'booted';
            // The frame goes away while the box runs a process: the embedder takes its root out of the document, or
            // the iframe is navigated away, or loaded again. The box knows (onFailure); the process's exit, a call
            // made once the frame is gone and a later one end with its error; shutdown() still ends (api/frame.ts).
            const away = async (name, parent, go) => {
              const box = await ok(`boot() of the box whose frame is then ${name}`, window.boot({ frame: { url: frameUrl, parent }, rootfs: `${frameOrigin}/rootfs.h5img` }), 30_000);
              const heard = [];
              const failed = new Promise((resolve) => box.onFailure((err) => resolve(heard.push(`${err.code} ${err.message}`))));
              const sleeper = box.run('/bin/sleep', ['100']);
              await ok(`a process of the box whose frame is then ${name}`, sleeper.started, 10_000);
              const exit = wait(`the exit of that process, once the frame was ${name}`, sleeper.exited, 20_000);
              await go(parent.querySelector('iframe'), failed);
              const call = await wait(`a call once the frame was ${name}`, box.exists('/'), 20_000);
              const exited = await exit;
              const later = await wait(`a call once the box knew its frame was ${name}`, box.exists('/'), 1_000);
              const shut = await wait(`shutdown() once the frame was ${name}`, box.shutdown(), 10_000);
              const said = (r) => (r.err ? `${r.err.code} ${r.err.message}` : `${r.value}`);
              return { exit: said(exited), exitMs: exited.ms, call: said(call), callMs: call.ms, later: said(later), laterMs: later.ms, heard, shutdownMs: shut.ms, iframes: parent.querySelectorAll('iframe').length };
            };
            /**
             * Navigates the iframe `f` to `src`; resolves once its new page has loaded (the old one is gone by then), or
             * the box knows (`failed`: a new page of the frame's says hello before its load, and the iframe goes).
             */
            const navigate = (name, src) => (f, failed) => {
              const loaded = new Promise((resolve) => f.addEventListener('load', resolve, { once: true }));
              f.src = src;
              return ok(`the iframe's new page loads, or the box knows (${name})`, Promise.race([loaded, failed]), 15_000);
            };
            const node = () => document.body.appendChild(document.createElement('div'));
            out.away = {
              takenOut: await away('taken out', inner, () => host.remove()),
              navigated: await away('navigated away', node(), navigate('navigated away', 'about:blank')),
              reloaded: await away('loaded again', node(), navigate('loaded again', `${frameUrl}?again`)),
            };
          } catch (err) {
            if (err.stuck) out.stuck = err.stuck;
            else out.error = `${err.code ?? err.name}: ${err.message}`;
          }
          return out;
        },
        [frameUrl, frameOrigin],
      );
      for (const line of r.log) console.log(`  ${line}`);
      const where = `(${r.log.join('; ')})`;
      assert.equal(r.stuck, undefined, `waited without end at: ${r.stuck} ${where}`);
      assert.equal(r.error, undefined, where);
      for (const name of ['node', 'shadowRoot']) assert.deepEqual(r[name], { inParent: 1, inLightDom: 0, call: true, afterShutdown: 0 }, name);
      assert.deepEqual([r.failed, r.afterFailure, r.detached], ['ETIMEDOUT', 0, 'EINVAL'], where);
      assert.match(r.failedWhy, /did not start within 5 s of loading|neither loaded nor started within 20 s: a policy may refuse it/);
      assert.ok(r.failedMs < 25_000, where);
      // A box whose frame went away: everything ends with one error. Taken out of the document, or a new page of
      // the frame's in the iframe, it knows at once; another page, once neither the frame's page nor the box's
      // worker has answered the ping for 10 s (SILENCE_MS, and MISSES looks): its process ends 10 to 11 s after
      // the navigation, the call made after it a little less.
      const lost = (why) => `EIO the box's frame stopped responding and was shut down (${why}); boot a new one`;
      for (const [name, why, [from, to]] of [
        ['takenOut', 'its iframe was taken out of the document', [0, 100]],
        ['navigated', "neither its page nor the box's worker has answered for 10 s", [9000, 13_000]],
        ['reloaded', 'its page was loaded again', [0, 5000]],
      ]) {
        const a = r.away[name];
        // Navigated away, the kernel of the page being left may still answer a call for a moment after the new
        // page's load (seen once in a few runs of Chromium): then it is that call's answer.
        const call = name === 'navigated' && a.call === 'true' ? lost(why) : a.call;
        assert.deepEqual([a.exit, call, a.later, a.heard, a.iframes], [lost(why), lost(why), lost(why), [lost(why)], 0], `${name} ${where}`);
        assert.ok(a.exitMs >= from && a.exitMs < to && a.callMs <= a.exitMs && a.laterMs < 50 && a.shutdownMs < 50, `${name}: ${JSON.stringify(a)} ${where}`);
      }
    });

    await step("frame: a box whose frame's process crashed knows it, once neither the page nor the worker answered for 10 s (Chromium)", async () => {
      // Only Chromium lets a test crash a frame's renderer (DevTools protocol, Page.crash on the out-of-process
      // frame's target). In a context of its own: other frames of the frame's site would share the process.
      if (browserName !== 'chromium') {
        console.log(`  skipped: ${browserName} has no way for a test to crash a frame's process`);
        return;
      }
      const { pageAt, close } = await embedders();
      const crashContext = await browser.newContext();
      try {
        const q = await crashContext.newPage();
        q.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
        await q.goto(pageAt());
        await q.evaluate(
          async ([frameUrl, frameOrigin]) => {
            const { boot } = await import('/dist/h5box.js');
            const parent = document.body.appendChild(document.createElement('div'));
            parent.id = 'crash-root';
            const box = await boot({ frame: { url: frameUrl, parent }, rootfs: `${frameOrigin}/rootfs.h5img` });
            const sleeper = box.run('/bin/sleep', ['100']);
            await sleeper.started;
            const t0 = { at: 0 };
            window.crashing = () => (t0.at = performance.now());
            const since = () => Math.round(performance.now() - t0.at);
            const heard = new Promise((resolve) => box.onFailure((err) => resolve(`${err.code} ${err.message} after ${since()} ms`)));
            const exit = sleeper.exited.then(() => 'exited', (err) => `${err.code} ${err.message} after ${since()} ms`);
            let timer;
            window.crashed = Promise.race([
              Promise.all([heard, exit]),
              new Promise((resolve) => (timer = setTimeout(() => resolve(['no failure within 30 s of the crash']), 30_000))),
            ]).then(async (r) => (clearTimeout(timer), [...r, await box.exists('/').catch((err) => err.code), await box.shutdown().then(() => 'shut down')]));
          },
          [frameUrl, frameOrigin],
        );
        const frame = await (await q.$('#crash-root iframe')).contentFrame();
        const cdp = await crashContext.newCDPSession(frame);
        await q.evaluate(() => window.crashing());
        // The answer may never come from a renderer that crashed.
        await Promise.race([cdp.send('Page.crash').catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2000))]);
        const r = await q.evaluate(() => window.crashed);
        console.log(`  onFailure: ${r[0]}; the process's exit: ${r[1]}; a later call: ${r[2]}; ${r[3]}`);
        const m = /^EIO the box's frame stopped responding and was shut down \(neither its page nor the box's worker has answered for 10 s\); boot a new one after (\d+) ms$/.exec(r[0]);
        assert.ok(m && Number(m[1]) >= 9000 && Number(m[1]) < 13_000, r[0]);
        assert.match(r[1], /^EIO the box's frame stopped responding/);
        assert.deepEqual(r.slice(2), ['EIO', 'shut down']);
      } finally {
        await within(crashContext.close());
        await close();
      }
    });

    await step("frame: the frame page's main thread held up for 15 s: the box's calls go on, and it is not taken for gone", async () => {
      // Held by a synchronous loop, as a page of the box on the frame's origin holds it where the two share an event
      // loop (no Document-Isolation-Policy: Firefox, WebKit) or a breakpoint does. The box's worker answers the
      // watch's pings meanwhile (api/frame.ts watchFrame), and its calls. Playwright reaches the frame's document
      // where it reaches frames of an isolated page (not Firefox's).
      const booted = await p.evaluate(
        async ([frameUrl, frameOrigin]) => {
          const parent = document.body.appendChild(document.createElement('div'));
          parent.id = 'held-root';
          let timer;
          const box = await Promise.race([
            window.boot({ frame: { url: frameUrl, parent }, rootfs: `${frameOrigin}/rootfs.h5img` }),
            new Promise((resolve) => (timer = setTimeout(() => resolve(null), 30_000))),
          ]);
          clearTimeout(timer);
          if (!box) return 'boot() did not end within 30 s';
          window.held = { box, heard: [] };
          box.onFailure((err) => window.held.heard.push(`${err.code} ${err.message}`));
          return 'booted';
        },
        [frameUrl, frameOrigin],
      );
      assert.equal(booted, 'booted');
      try {
        // Firefox's Playwright throws for a frame of another origin that it does not reach, where the others give it or null.
        const held = await (await p.$('#held-root iframe'))?.contentFrame().catch(() => null);
        if (!held || !(await within(held.evaluate(() => location.pathname), 5000))) {
          console.log(`  skipped: Playwright does not reach the frame's document in ${browserName}`);
          return;
        }
        // A call a second from the embedding page, through the hold and after it (each given 5 s).
        const calls = p.evaluate(async () => {
          const out = [];
          const t0 = performance.now();
          while (performance.now() - t0 < 19_000) {
            const at = performance.now();
            let timer;
            const r = await Promise.race([
              window.held.box.exists('/').then(String, (err) => err.code),
              new Promise((resolve) => (timer = setTimeout(() => resolve('no answer within 5 s'), 5000))),
            ]);
            clearTimeout(timer);
            out.push({ at: Math.round(at - t0), r, ms: Math.round(performance.now() - at) });
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
          return out;
        });
        await p.waitForTimeout(1500);
        const t0 = performance.now();
        const spun = await Promise.race([
          held.evaluate(() => {
            const end = performance.now() + 15_000;
            while (performance.now() < end);
            return 'held';
          }),
          new Promise((resolve) => setTimeout(() => resolve('the hold did not end within 30 s'), 30_000)),
        ]);
        const heldMs = Math.round(performance.now() - t0);
        const answered = await calls;
        const after = await p.evaluate(async () => {
          // A few more looks; then a command, which the kernel runs.
          await new Promise((resolve) => setTimeout(resolve, 3000));
          let timer;
          const r = await Promise.race([
            window.held.box.exec('echo after the hold').then((x) => x.stdout, (err) => err.code),
            new Promise((resolve) => (timer = setTimeout(() => resolve('no end within 10 s'), 10_000))),
          ]);
          clearTimeout(timer);
          return { exec: r, heard: window.held.heard };
        });
        const during = answered.filter((c) => c.at >= 1500 && c.at < 1500 + heldMs);
        console.log(`  ${spun} ${heldMs} ms; calls during it: ${during.map((c) => `${c.r} in ${c.ms} ms`).join(', ')}; after: ${JSON.stringify(after)}`);
        assert.equal(spun, 'held');
        assert.deepEqual([after.exec, after.heard], ['after the hold\n', []]);
        assert.ok(answered.every((c) => c.r === 'true'), JSON.stringify(answered));
        // Where the frame has a process of its own (Chromium, with DIP), the embedding page went on meanwhile: its
        // calls were answered by the worker in the hold, at once. Elsewhere the page waited with the frame.
        const pageWent = answered.every((c, i) => i === 0 || c.at - answered[i - 1].at < 4000);
        if (browserName === 'chromium') assert.ok(pageWent && during.length >= 10 && during.every((c) => c.ms < 1000), JSON.stringify(answered));
      } finally {
        await within(p.evaluate(() => window.held?.box.shutdown().then(() => document.getElementById('held-root')?.remove())));
      }
    });

    await step("frame: an image pinned by its SHA-256 is checked by the frame's kernel: it boots; with another digest boot() is EIO", async () => {
      // The digest is the embedder's, kept on its origin, where nothing of the frame's origin can change it; it goes
      // into the frame with the mount, and what it guards against is that origin's image cache (12-image-integrity).
      const sha = digestOf(fs.readFileSync(path.join(root, 'demo/rootfs.h5img')));
      const r = await p.evaluate(
        async ([frameUrl, frameOrigin, sha]) => {
          const limit = (what, promise, ms = 30_000) => {
            let timer;
            const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what}: no end within ${ms / 1000} s`)), ms)));
            return Promise.race([promise, late]).finally(() => clearTimeout(timer));
          };
          const frames = () => document.querySelectorAll('iframe').length;
          const before = frames();
          const options = (rootfsSha256) => ({ frame: frameUrl, rootfs: `${frameOrigin}/rootfs.h5img`, rootfsSha256 });
          const box = await limit('boot() with the digest', window.boot(options(sha)));
          let pinned;
          try {
            pinned = (await limit('exec()', box.exec('echo pinned'))).stdout;
          } finally {
            await limit('shutdown()', box.shutdown());
          }
          const other = (sha[0] === '0' ? '1' : '0') + sha.slice(1);
          const refused = await limit('boot() with another digest', window.boot(options(other))).then(
            (b) => (b.shutdown(), 'booted'),
            (err) => `${err.code} ${err.message}`,
          );
          // The frame of the box that did not boot goes with it.
          for (let i = 0; i < 40 && frames() !== before; i++) await new Promise((resolve) => setTimeout(resolve, 50));
          return { pinned, refused, other, left: frames() - before };
        },
        [frameUrl, frameOrigin, sha],
      );
      assert.equal(r.pinned, 'pinned\n');
      assert.equal(r.refused, `EIO EIO: ${frameOrigin}/rootfs.h5img: the SHA-256 of the image's header and index is ${sha}, not ${r.other} as given`);
      assert.equal(r.left, 0);
    });

    await step("frame: this page's Content-Security-Policy refuses the frame: boot() rejects at once with EACCES; report-only does not", async () => {
      // A refusal fires no load in Firefox and WebKit: without the policy's event, boot() would wait the 20 s of
      // LOAD_TIMEOUT_MS (the ETIMEDOUT the log then shows).
      const { pageAt, close } = await embedders();
      const fromHere = errors.length;
      // [this page's policy: headers, or a <meta> the page adds; where the iframe goes]
      const cases = [
        [{ csp: "frame-src 'self'" }, null, 'body'],
        [{}, "default-src 'self'", 'a closed shadow root'],
        [{ 'report-only': "frame-src 'none'" }, null, 'body'],
      ];
      const q = await newPage();
      const results = [];
      try {
        for (const [query, meta, where] of cases) {
          await q.goto(pageAt(query));
          results.push(
            await q.evaluate(
              async ([frameUrl, meta, where]) => {
                if (meta) {
                  const m = document.createElement('meta');
                  m.httpEquiv = 'Content-Security-Policy';
                  m.content = meta;
                  document.head.append(m);
                }
                const { boot } = await import('/dist/h5box.js');
                let parent = document.body;
                if (where !== 'body') {
                  const host = document.createElement('div');
                  document.body.append(host);
                  parent = host.attachShadow({ mode: 'closed' });
                }
                const t0 = performance.now();
                let timer;
                const r = await Promise.race([
                  boot({ frame: { url: frameUrl, parent } }).then(
                    async (box) => {
                      const ms = Math.round(performance.now() - t0);
                      const call = await box.exists('/');
                      await box.shutdown();
                      return { booted: ms, call };
                    },
                    (err) => ({ code: err.code, message: err.message, ms: Math.round(performance.now() - t0) }),
                  ),
                  new Promise((resolve) => (timer = setTimeout(() => resolve({ stuck: 'boot() did not end within 30 s' }), 30_000))),
                ]);
                clearTimeout(timer);
                return { ...r, iframes: parent.querySelectorAll('iframe').length };
              },
              [frameUrl, meta, where],
            ),
          );
        }
      } finally {
        await within(q.close());
        await close();
      }
      for (const [i, r] of results.entries()) console.log(`  ${JSON.stringify(cases[i][0])}${cases[i][1] ? ` <meta> ${cases[i][1]}` : ''}, in ${cases[i][2]}: ${r.stuck ?? (r.code ? `${r.code} in ${r.ms} ms` : `booted in ${r.booted} ms`)}`);
      const [header, shadow, reportOnly] = results;
      for (const [r, directive] of [[header, "frame-src 'self'"], [shadow, "default-src 'self'"]]) {
        assert.deepEqual([r.code, r.message, r.iframes], ['EACCES', `EACCES: this page's Content-Security-Policy refuses the frame ${frameUrl}: its "${directive}" must allow ${frameOrigin}`, 0], JSON.stringify(r));
        assert.ok(r.ms < 2000, JSON.stringify(r));
      }
      assert.deepEqual([reportOnly.call, reportOnly.iframes], [true, 0], JSON.stringify(reportOnly));
      // What the browser says of the refusals: each of this frame's address.
      await p.waitForTimeout(200);
      const at = `(${esc(frameUrl)}|${esc(frameOrigin)}/?)`;
      const said = errors.splice(fromHere);
      const expected = [
        // Chromium (also of the report-only policy).
        new RegExp(`^Framing '${at}' violates the following (report-only )?Content Security Policy directive: "(frame-src 'self'|default-src 'self'|frame-src 'none')"`),
        // Firefox (curly quotes; as a page error it comes wrapped; of the report-only policy, "would block").
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: (\\(Report-Only policy\\) )?The page’s settings (blocked|observed|would block) the loading of a resource (\\(frame-src\\) )?at ${at} `),
        // WebKit (a <meta> default-src: "appears in neither"; and what it says of a report-only policy without report-to).
        new RegExp(`^(\\[Report Only\\] )?Refused to load ${at} because it (does not appear in the (frame|child|default)-src directive|appears in neither the frame-src directive nor the default-src directive) of the Content Security Policy`),
        /^The Content Security Policy 'frame-src 'none'' was delivered in report-only mode, but does not specify a 'report-to'; the policy will have no effect\./,
      ];
      assert.deepEqual(said.filter((e) => !expected.some((x) => x.test(e))), []);
    });

    await step('frame: nothing unexpected in the console', async () => {
      // Refused on purpose: the probe's requests, the canary page, and the frame page that is not there (missing.html:
      // a 404 without CORP, which WebKit, and maybe Firefox, report as refused by Cross-Origin-Resource-Policy).
      const expected =
        /Content Security Policy|violates the following|Refused to connect|WebSocket connection to .* failed|Failed to fetch|status of 404|missing\.html.*Cross-Origin-Resource-Policy|Cross-Origin-Resource-Policy.*missing\.html/;
      assert.deepEqual(errors.filter((e) => !expected.test(e)), []);
    });
  } finally {
    await within(
      p.evaluate(async () => {
        await window.framedServer?.kill();
        await window.framedServer?.exited;
      }),
    );
    await within(context.close());
    await within(visitorContext.close());
    await relay.close();
    await gateway.close();
    await new Promise((resolve) => third.close(resolve));
    // The runner later checks one worker-script download per load of its own page: these are not.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
