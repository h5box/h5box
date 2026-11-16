// Public portals through a relay (relay/), in the browser. An owner page, in
// a browser context of its own, opens the demo with ?relay=<relay URL>,
// starts a server in its box and shares it with the "share" button next to
// the portal. A visitor, in another context and at another origin (the
// share's own, <id>.localhost), loads the public URL: the page, a streamed
// response and a WebSocket echo, all through the relay and the owner's
// WebSocket. Closing the share makes the URL fail.

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = 8085;

export default async function ({ page, step, assert, root, url, requested }) {
  const { startRelay } = await import(pathToFileURL(path.join(root, 'relay/server.ts')).href);
  const token = randomBytes(12).toString('hex');
  const relay = await startRelay({ port: 0, token, origins: [new URL(url).origin] });
  const browser = page.context().browser();
  const ownerContext = await browser.newContext();
  const visitorContext = await browser.newContext();
  const owner = await ownerContext.newPage();
  const visitor = await visitorContext.newPage();
  const share = `#portals button[data-share="${PORT}"]`;
  const publicLink = `#portals a[data-public="${PORT}"]`;
  const seen = requested.length;
  let publicUrl = '';
  try {
    await step('relay: the demo opened with ?relay= offers to share each portal', async () => {
      // The URL the relay prints for pages: on its public host, the domain of the shares.
      await owner.goto(`${url}?relay=${encodeURIComponent(relay.url)}`);
      await owner.waitForSelector('#status[data-state="ready"]', { timeout: 30000 });
      // Dev servers in the box are told to accept that domain in Host (Vite's server.allowedHosts).
      const env = await owner.evaluate(async () => {
        let out = '';
        await window.h5box.run('/bin/sh', ['-c', 'echo "$__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS"'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
        return out;
      });
      assert.equal(env, `.${new URL(relay.publicUrl).hostname}\n`);
      await owner.evaluate(async (port) => {
        const box = window.h5box;
        await box.writeFile('/srv/shared/index.html', '<!doctype html><title>shared</title><p>from the box');
        window.sharedLog = '';
        window.sharedServer = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/shared'], {
          onStdout: (d) => (window.sharedLog += new TextDecoder().decode(d)),
        });
      }, PORT);
      await owner.waitForSelector(share, { timeout: 10000 });
      assert.equal(await owner.isHidden(publicLink), true);
    });

    await step('relay: another origin loads the page, a stream and a WebSocket echo from the public URL', async () => {
      await owner.click(share);
      await owner.waitForSelector(`${publicLink}:not([hidden])`, { timeout: 10000 });
      publicUrl = await owner.getAttribute(publicLink, 'href');
      assert.match(publicUrl, new RegExp(`^http://[a-z2-7]{32}\\.localhost:${relay.port}/$`));
      assert.equal(relay.shares, 1);

      const res = await visitor.goto(publicUrl);
      assert.equal(res.status(), 200);
      assert.equal(await visitor.title(), 'shared');
      const r = await visitor.evaluate(async () => {
        const t0 = performance.now();
        const stream = await fetch('/_stream?n=4&ms=250');
        const reader = stream.body.getReader();
        const arrivals = [];
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arrivals.push({ at: Math.round(performance.now() - t0), text: new TextDecoder().decode(value) });
        }
        const ws = new WebSocket(`ws://${location.host}/_ws`);
        const got = [];
        ws.onmessage = (e) => got.push(e.data);
        await new Promise((resolve, reject) => {
          ws.onopen = resolve;
          ws.onerror = () => reject(new Error('WebSocket error'));
        });
        ws.send('hello through the relay');
        ws.send('x'.repeat(100000));
        while (got.length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
        const closed = new Promise((resolve) => (ws.onclose = (e) => resolve(e.code)));
        ws.close(1000);
        return { origin: location.origin, arrivals, got: [got[0], got[1].length], closed: await closed };
      });
      console.log(`  through the relay: chunks at ${r.arrivals.map((a) => a.at).join(', ')} ms`);
      assert.equal(r.origin, publicUrl.replace(/\/$/, ''));
      assert.equal(r.arrivals.map((a) => a.text).join(''), 'chunk 0\nchunk 1\nchunk 2\nchunk 3\n');
      // Piece by piece: the first chunk long before the last was written.
      assert.ok(r.arrivals[r.arrivals.length - 1].at - r.arrivals[0].at >= 600, JSON.stringify(r.arrivals));
      assert.deepEqual(r.got, ['hello through the relay', 100000]);
      assert.equal(r.closed, 1000);
      const log = await owner.evaluate(() => window.sharedLog);
      assert.match(log, /GET \/_stream[\s\S]*\/_stream: done[\s\S]*GET \/_ws/);
    });

    await step('relay: closing the share makes its URL fail', async () => {
      await owner.click(share);
      await owner.waitForSelector(publicLink, { state: 'hidden', timeout: 10000 });
      assert.equal(await owner.textContent(share), 'share');
      const res = await visitor.goto(publicUrl);
      assert.equal(res.status(), 404);
      assert.equal(await visitor.textContent('body'), 'no such share\n');
      assert.equal(relay.shares, 0);
    });
  } finally {
    await owner
      .evaluate(async () => {
        await window.sharedServer?.kill();
        await window.sharedServer?.exited;
      })
      .catch(() => {});
    await ownerContext.close();
    await visitorContext.close();
    await relay.close();
    // The runner later checks one worker-script download per load of its own
    // page: the owner page's download is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
