// boot({ frame }) in a page that is not cross-origin isolated (src/api/frame.ts,
// src/frame, src/api/isolation.ts). The embedding page here is served without
// COOP and COEP; the frame page with "Document-Isolation-Policy:
// isolate-and-require-corp" (scripts/serve.mjs), which makes it cross-origin
// isolated by itself in Chromium 137 and later: the box boots in it and runs
// programs, threads included, and its portals work. Without that header the
// frame has no shared memory and boot() rejects as soon as the frame has
// loaded, with code EOPNOTSUPP and a fixed start, nothing downloaded; so does
// boot() without a frame in that page. A frame page that never starts is told
// apart: ETIMEDOUT, after the 5 s the embedder gives it.
//
// Three servers of their own: the repository without COOP and COEP at
// 127.0.0.1 (the embedding page, h5box at /dist/h5box.js), the demo's files
// at localhost with and without Document-Isolation-Policy on frame.html.
// Firefox and WebKit have no Document-Isolation-Policy (yet): there the first
// boot is expected to be refused like the second (not measured here).

import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 8087;
const NO_SHARED_MEMORY = 'EOPNOTSUPP: no shared memory for h5box';

export default async function ({ page, step, assert, root, browserName }) {
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);
  /** Starts `server` on 127.0.0.1; returns its port and the paths it was asked for. */
  const listen = async (server) => {
    const asked = [];
    server.on('request', (req) => asked.push(new URL(req.url, 'http://x').pathname));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: server.address().port, asked };
  };
  const servers = [createServer(root, { isolated: false }), createServer(path.join(root, 'demo')), createServer(path.join(root, 'demo'), { documentIsolation: false })];
  const [embedding, isolating, plain] = await Promise.all(servers.map(listen));
  const embedder = `http://127.0.0.1:${embedding.port}`;
  const frameOrigin = `http://localhost:${isolating.port}`;
  const frameUrl = `${frameOrigin}/dist/frame.html`;
  const plainUrl = `http://localhost:${plain.port}/dist/frame.html`;
  // What frame.html went out with, from the server that isolates it.
  const frameHeaders = [];
  servers[1].on('request', (req, res) => {
    if (req.url.endsWith('/frame.html')) res.on('finish', () => frameHeaders.push(res.getHeader('document-isolation-policy')));
  });

  const context = await page.context().browser().newContext();
  const errors = [];
  const p = await context.newPage();
  p.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
  p.on('pageerror', (err) => errors.push(String(err)));
  /** Boots with `options` in the page; how it went, and how long it took to go wrong. */
  const tryBoot = (options) =>
    p.evaluate(async (options) => {
      const { boot } = await import('/dist/h5box.js');
      const frames = document.querySelectorAll('iframe[title="h5box"]').length;
      const t0 = performance.now();
      try {
        window.box = await boot(options);
        return { booted: true };
      } catch (err) {
        return {
          ms: performance.now() - t0,
          name: err?.name,
          code: err?.code,
          message: String(err?.message ?? err),
          frames,
        };
      }
    }, options);
  /** The frame of a box that did not boot goes away (once the kernel had its moment to stop). */
  const frameGone = (r) =>
    p.waitForFunction((n) => document.querySelectorAll('iframe[title="h5box"]').length <= n, r.frames, { timeout: 5000 });
  const capture = (cmd, args) =>
    p.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.box.run(cmd, args, { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
        return { code, out };
      },
      [cmd, args],
    );

  try {
    // A document of the embedding origin, without COOP and COEP.
    await p.goto(`${embedder}/demo/frame-isolation-embedder`);

    await step('frame isolation: a page that is not isolated boots its box in a frame with Document-Isolation-Policy', async () => {
      assert.equal(await p.evaluate(() => crossOriginIsolated), false);
      const r = await tryBoot({ frame: frameUrl, rootfs: `${frameOrigin}/rootfs.h5img` });
      assert.deepEqual(frameHeaders, ['isolate-and-require-corp']);
      if (!r.booted) {
        // Firefox and WebKit: no Document-Isolation-Policy, so no shared memory in the frame.
        assert.notEqual(browserName, 'chromium', JSON.stringify(r));
        assert.equal(r.code, 'EOPNOTSUPP', r.message);
        console.log(`  ${browserName}: the frame is not isolated by Document-Isolation-Policy; boot() refused in ${r.ms.toFixed(0)} ms`);
        return;
      }
      // The frame's own document, where Playwright reaches it (Chromium does).
      const frame = p.frames().find((f) => f.url() === frameUrl);
      assert.ok(frame || browserName !== 'chromium', 'Playwright reaches the frame');
      if (frame) assert.deepEqual(await frame.evaluate(() => [crossOriginIsolated, typeof SharedArrayBuffer]), [true, 'function']);
      assert.deepEqual(await capture('/bin/sh', ['-c', 'echo ran in the frame; exit 3']), { code: 3, out: 'ran in the frame\n' });
      // Four threads sharing the process's memory, joined with futexes.
      const threads = await capture('/opt/tests/threads', []);
      assert.equal(threads.code, 0, threads.out);
      assert.match(threads.out, /threads ok counter=80000/);
      // Portals: through the kernel's port, and the frame's service worker serving a page in an iframe of this one.
      const served = await p.evaluate(async (port) => {
        const box = window.box;
        await box.enablePortals();
        const listening = new Promise((resolve) => box.onPortal((portal) => portal.port === port && resolve(portal.url)));
        window.server = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
        const url = await Promise.race([listening, new Promise((resolve) => setTimeout(() => resolve('not listening in 10 s'), 10000))]);
        const res = await box.fetch(port, { path: '/' });
        return { url, status: res.status, body: new TextDecoder().decode(res.body) };
      }, PORT);
      assert.ok(served.url.startsWith(`${frameOrigin}/__portal__/`), served.url);
      assert.equal(served.status, 200);
      assert.match(served.body, /Hello from inside the box/);
      await p.evaluate((src) => {
        const f = document.createElement('iframe');
        f.src = src;
        document.body.append(f);
      }, served.url);
      // The portal's document drops the prefix from its address (src/portal/routing.ts): any of the frame's origin but the frame.
      let shown = null;
      for (let i = 0; i < 200 && shown === null; i++, await p.waitForTimeout(50)) {
        const f = p.frames().find((x) => x.url().startsWith(`${frameOrigin}/`) && x.url() !== frameUrl);
        shown = (await f?.evaluate(() => document.querySelector('h1')?.textContent).catch(() => null)) ?? null;
      }
      assert.equal(shown, 'Hello from inside the box');
    });
    // Whether or not that went well, its box stops here.
    await p.evaluate(async () => {
      await window.server?.kill();
      await window.server?.exited;
      await window.box?.shutdown();
      window.box = null;
    });

    await step('frame isolation: a frame without shared memory makes boot() reject at once, with EOPNOTSUPP', async () => {
      const r = await tryBoot({ frame: plainUrl, rootfs: `http://localhost:${plain.port}/rootfs.h5img` });
      console.log(`  boot({ frame }) rejected ${r.ms?.toFixed(1)} ms after the call`);
      assert.equal(r.name, 'H5BoxError', JSON.stringify(r));
      assert.equal(r.code, 'EOPNOTSUPP', r.message);
      assert.ok(r.message.startsWith(`${NO_SHARED_MEMORY} in the frame ${plainUrl}: it is not cross-origin isolated. `), r.message);
      assert.match(r.message, /"Document-Isolation-Policy: isolate-and-require-corp"/);
      assert.match(r.message, /"Cross-Origin-Opener-Policy: same-origin"/);
      // As soon as the frame has loaded: far from the 5 s a frame that does not start gets.
      assert.ok(r.ms < 2000, `${r.ms} ms`);
      await frameGone(r);
      // The frame checked before anything else: it downloaded neither its workers nor the image.
      assert.deepEqual(plain.asked, ['/dist/frame.html', '/dist/frame.js']);
    });

    await step('frame isolation: without a frame, boot() in a page that is not isolated rejects at once, with EOPNOTSUPP', async () => {
      const r = await tryBoot({ rootfs: '/demo/rootfs.h5img' });
      console.log(`  boot() rejected ${r.ms?.toFixed(1)} ms after the call`);
      assert.equal(r.code, 'EOPNOTSUPP', r.message);
      assert.ok(r.message.startsWith(`${NO_SHARED_MEMORY} in this page: it is not cross-origin isolated. Serve this page with `), r.message);
      assert.ok(r.ms < 2000, `${r.ms} ms`);
      assert.ok(!embedding.asked.some((u) => /worker\.js$|\.h5img$/.test(u)), embedding.asked.join());
    });

    await step('frame isolation: a frame page that does not start is told apart, with ETIMEDOUT', async () => {
      const r = await tryBoot({ frame: `${frameOrigin}/dist/no-such-frame.html` });
      console.log(`  boot({ frame }) rejected ${r.ms?.toFixed(0)} ms after the call`);
      assert.equal(r.code, 'ETIMEDOUT', r.message);
      assert.ok(!r.message.startsWith(NO_SHARED_MEMORY), r.message);
      assert.match(r.message, /did not start/);
      assert.ok(r.ms >= 4500, `${r.ms} ms`);
      await frameGone(r);
    });

    await step('frame isolation: nothing unexpected in the console', async () => {
      // The missing frame page and the missing embedding document are 404s on purpose.
      assert.deepEqual(errors.filter((e) => !/status of 404/.test(e)), []);
    });
  } finally {
    await p.evaluate(() => window.box?.shutdown()).catch(() => {});
    await context.close();
    await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  }
}
