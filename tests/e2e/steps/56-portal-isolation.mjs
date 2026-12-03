// Portal Document-Isolation-Policy across deployments (src/portal/sw.ts, src/api/h5box.ts, src/frame/frame.ts,
// src/frame/site.ts; docs/browser.md 第 0 段审过后定的):
//
// - Page mode (no frame): portal responses carry Document-Isolation-Policy: isolate-and-credentialless. In Chromium
//   the box's page runs in its own process, cannot reach the embedder's DOM (and vice versa), and a `while (true) {}`
//   loop in a web window leaves the embedder and box.exec() responsive; closing the window stops the loop.
// - Frame on another site (embedder 127.0.0.1, frame localhost): no DIP on portal responses, no same-site warning.
// - Frame on the same site (embedder localhost:p1, frame localhost:p2): frame logs one console.warn recommending a
//   separate site, portal responses carry DIP: isolate-and-credentialless, and in Chromium a looping page in a web
//   window leaves the embedder responsive (the frame's own screen freezes until closed/reloaded).

import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 8126;

const EMBEDDER = `<!doctype html><meta charset="utf-8"><title>embedder</title><body style="margin:0">
<p id="secret">embedder secret</p>
<div id="screen" style="position:fixed;left:0;top:40px;width:960px;height:620px"></div>
<script>window.ticks = 0; setInterval(() => window.ticks++, 50);</script>`;

const REACH = `<!doctype html><meta charset="utf-8"><title>reach</title><body><h1>reach</h1><script>
const probe = (fn) => { try { return 'ok:' + String(fn()); } catch (e) { return 'err:' + e.name; } };
top.postMessage({
  portalIso: 'reach',
  parentDoc: probe(() => parent.document.title),
  topDoc: probe(() => top.document.getElementById('secret')?.textContent),
  parentHref: probe(() => parent.location.href),
  iso: self.crossOriginIsolated,
}, '*');
</script>`;

const LOOP = `<!doctype html><meta charset="utf-8"><title>loop</title><body><h1>loop</h1><script>
top.postMessage({ portalIso: 'loop-started' }, '*');
setTimeout(() => { while (true) {} }, 300);
</script>`;

const PLAIN = `<!doctype html><meta charset="utf-8"><title>plain</title><body><h1>plain</h1><script>
top.postMessage({ portalIso: 'plain' }, '*');
</script>`;

export default async function ({ page, step, assert, root, browserName }) {
  const { createServer } = await import(pathToFileURL(path.join(root, 'scripts/serve.mjs')).href);

  /** Serves the repository plus /probe.html (cross-origin isolated). */
  const startServer = async () => {
    const files = createServer(root);
    const server = http.createServer((req, res) => {
      if (new URL(req.url, 'http://x').pathname === '/probe.html') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cross-Origin-Opener-Policy': 'same-origin',
          'Cross-Origin-Embedder-Policy': 'require-corp',
        });
        return res.end(EMBEDDER);
      }
      files.emit('request', req, res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, port: server.address().port };
  };

  /** Boots a box in `p` (page mode when `frameUrl` is null), starts httpd with reach/loop/plain pages. */
  const setup = async (p, frameUrl) => {
    await p.evaluate(
      async ([frameUrl, port, reach, loop, plain]) => {
        const { boot } = await import('/dist/h5box.js');
        window.said = [];
        addEventListener('message', (e) => e.data?.portalIso && window.said.push(e.data));
        window.box = await boot(frameUrl ? { frame: frameUrl, rootfs: new URL('/demo/rootfs.h5img', frameUrl).href } : { rootfs: '/demo/rootfs.h5img' });
        await window.box.display.enable();
        await window.box.display.attach(document.getElementById('screen'), { desktop: true, ...(frameUrl ? {} : { web: { links: () => true } }) });
        await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
        await window.box.writeFile('/srv/www/reach.html', reach);
        await window.box.writeFile('/srv/www/loop.html', loop);
        await window.box.writeFile('/srv/www/plain.html', plain);
        window.box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
        for (let i = 0; i < 200; i++) {
          const ok = await window.box.fetch(port, { path: '/plain.html' }).then((r) => r.status === 200, () => false);
          if (ok) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        for (const [id, name, file] of [
          ['reach', 'Reach', 'reach.html'],
          ['loop', 'Loop', 'loop.html'],
          ['plain', 'Plain', 'plain.html'],
        ]) {
          await window.box.writeFile(`/usr/share/applications/${id}.desktop`, `[Desktop Entry]\nType=Link\nName=${name}\nURL=http://localhost:${port}/${file}\n`);
        }
      },
      [frameUrl, PORT, REACH, LOOP, PLAIN],
    );
  };

  const launch = (p, app) =>
    p.evaluate(async (app) => {
      for (let i = 0; ; i++) {
        try {
          return await window.box.display.launch(app);
        } catch (err) {
          if (err?.code !== 'ENOENT' || i > 100) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }, app);

  /** Embedder timer ticks over ~500 ms: healthy is ~10, frozen times out. */
  const embedderTicks = async (p) => {
    const a = await p.evaluate(() => window.ticks);
    await p.waitForTimeout(500);
    const b = await p.evaluate(() => window.ticks);
    return b - a;
  };

  const srvA = await startServer();
  const srvB = await startServer();
  const browser = page.context().browser();
  try {
    await step('portal isolation (page mode): DIP isolates portal documents from the embedder DOM and dead loops', async () => {
      const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } });
      const p = await ctx.newPage();
      const errors = [];
      const dips = [];
      p.on('pageerror', (e) => errors.push(String(e)));
      p.on('response', (res) => {
        if (res.url().includes('/__portal__/') && res.request().resourceType() === 'document') {
          dips.push(res.headers()['document-isolation-policy'] ?? null);
        }
      });
      try {
        await p.goto(`http://127.0.0.1:${srvA.port}/probe.html`);
        await setup(p, null);
        await launch(p, 'reach.desktop');
        await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'reach'), null, { timeout: 20000 });
        const reach = await p.evaluate(() => window.said.find((m) => m.portalIso === 'reach'));
        assert.ok(dips.length >= 1 && dips.every((v) => v === 'isolate-and-credentialless'), `DIP headers: ${JSON.stringify(dips)}`);
        const embedderReach = await p.evaluate(() => {
          const frames = [];
          const walk = (root) => {
            for (const el of root.querySelectorAll('*')) {
              if (el.localName === 'iframe') frames.push(el);
              if (el.shadowRoot) walk(el.shadowRoot);
            }
          };
          walk(document);
          return frames.map((f) => {
            let doc;
            try {
              doc = f.contentDocument ? 'doc' : 'null';
            } catch (e) {
              doc = `err:${e.name}`;
            }
            let winDoc;
            try {
              winDoc = String(f.contentWindow.document.title);
            } catch (e) {
              winDoc = `err:${e.name}`;
            }
            return { doc, winDoc };
          });
        });
        if (browserName === 'chromium') {
          assert.deepEqual([reach.parentDoc, reach.topDoc, reach.parentHref, reach.iso], ['err:SecurityError', 'err:SecurityError', 'err:SecurityError', true]);
          assert.deepEqual(embedderReach, [{ doc: 'null', winDoc: 'err:SecurityError' }]);
          // Close the reach window, then open a looping page: embedder and box.exec() stay responsive.
          await p.evaluate(async () => {
            for (const w of await window.box.display.windows()) await window.box.display.close(w.id);
          });
          await launch(p, 'loop.desktop');
          await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'loop-started'), null, { timeout: 20000 });
          await p.waitForTimeout(800);
          const ticks = await embedderTicks(p);
          assert.ok(ticks >= 4, `embedder kept ticking while page looped: ${ticks} ticks / 500 ms`);
          const execOut = await p.evaluate(() => window.box.exec('echo alive').then((r) => r.stdout.trim()));
          assert.equal(execOut, 'alive');
          // Closing the looping window stops its renderer; a fresh page opens and runs.
          await p.evaluate(async () => {
            for (const w of await window.box.display.windows()) await window.box.display.close(w.id);
          });
          await launch(p, 'plain.desktop');
          await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'plain'), null, { timeout: 15000 });
        }
        assert.deepEqual(errors, []);
        await p.evaluate(() => window.box.shutdown());
      } finally {
        await ctx.close();
      }
    });

    await step('portal isolation (frame): cross-site frame sends no DIP and no warning; same-site frame warns once, sends DIP and keeps the embedder responsive', async () => {
      // Cross-site: embedder on 127.0.0.1, frame on localhost.
      {
        const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } });
        const p = await ctx.newPage();
        const warns = [];
        const dips = [];
        p.on('console', (m) => m.type() === 'warning' && warns.push(m.text()));
        p.on('response', (res) => {
          if (res.url().includes('/__portal__/') && res.request().resourceType() === 'document') {
            dips.push(res.headers()['document-isolation-policy'] ?? null);
          }
        });
        try {
          await p.goto(`http://127.0.0.1:${srvA.port}/probe.html`);
          await setup(p, `http://localhost:${srvB.port}/dist/frame.html`);
          await launch(p, 'plain.desktop');
          await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'plain'), null, { timeout: 20000 });
          assert.deepEqual(warns.filter((w) => /same-site/i.test(w)), [], `unexpected same-site warning: ${JSON.stringify(warns)}`);
          assert.ok(dips.length >= 1 && dips.every((v) => v === null), `cross-site frame should send no DIP: ${JSON.stringify(dips)}`);
          await p.evaluate(() => window.box.shutdown());
        } finally {
          await ctx.close();
        }
      }

      // Same-site: embedder on localhost:srvA, frame on localhost:srvB.
      {
        const ctx = await browser.newContext({ viewport: { width: 1000, height: 700 } });
        const p = await ctx.newPage();
        const warns = [];
        const dips = [];
        p.on('console', (m) => m.type() === 'warning' && warns.push(m.text()));
        p.on('response', (res) => {
          if (res.url().includes('/__portal__/') && res.request().resourceType() === 'document') {
            dips.push(res.headers()['document-isolation-policy'] ?? null);
          }
        });
        try {
          await p.goto(`http://localhost:${srvA.port}/probe.html`);
          await setup(p, `http://localhost:${srvB.port}/dist/frame.html`);
          await launch(p, 'plain.desktop');
          await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'plain'), null, { timeout: 20000 });
          const sameSiteWarns = warns.filter((w) => /same-site/i.test(w));
          assert.equal(sameSiteWarns.length, 1, `expected one same-site warning, got: ${JSON.stringify(warns)}`);
          assert.ok(dips.length >= 1 && dips.every((v) => v === 'isolate-and-credentialless'), `same-site frame DIP headers: ${JSON.stringify(dips)}`);
          if (browserName === 'chromium') {
            // Looping page in a same-site frame: embedder stays responsive (frame's screen freezes until closed).
            await launch(p, 'loop.desktop');
            await p.waitForFunction(() => window.said.some((m) => m.portalIso === 'loop-started'), null, { timeout: 20000 });
            await p.waitForTimeout(800);
            const ticks = await embedderTicks(p);
            assert.ok(ticks >= 4, `embedder kept ticking while same-site frame page looped: ${ticks} ticks / 500 ms`);
          }
        } finally {
          await ctx.close();
        }
      }
    });
  } finally {
    srvA.server.close();
    srvB.server.close();
  }
}
