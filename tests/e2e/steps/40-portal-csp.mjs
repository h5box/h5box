// The embedder's Content-Security-Policy on portal responses
// (PortalOptions.csp, src/portal/client.ts): a page of the box, previewed in
// an iframe of the embedding page, may reach the hosts the policy allows and
// no others, by fetch, image and WebSocket; a WebSocket to the box's own
// server goes through the shim all the same (it never leaves the browser, so
// connect-src has no say; the shim is a script of the same origin, which
// script-src lets in with 'self'), and fails once script-src leaves 'self'
// out; the policy of the box's server holds besides; a box without one is
// served as before; a bad value fails
// with EINVAL; and (Chromium, which lets a test stop service workers) the
// policy is still there once the portal's service worker has been stopped
// and started again.
//
// Three boxes: two on the embedding page's origin (portals of its own service
// worker), one with the policy and one without, and one in a frame with it.
// Each runs ../portal-csp-server.ts (a JavaScript executable): /plain is a
// page without a policy of its own, /strict one with "img-src 'self'". Two
// hosts outside the box: `allowed`, which the policy lets in, and `other`.
// Pages, frame and boxes of their own (../embedders.mjs), in a browser
// context of its own, whose console this step checks.

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { serveEmbedders } from '../embedders.mjs';

const PORT = 8097;
/** The box's server's own policy, on /strict. */
const OWN = "img-src 'self'";

/**
 * A host outside the box: answers fetches and images (with CORS and CORP: portal pages are under COEP) and
 * opens WebSockets; notes the URL of every request.
 */
async function host() {
  const log = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    log.push(req.url);
    const img = req.url.startsWith('/img');
    res.writeHead(200, { 'Content-Type': img ? 'image/svg+xml' : 'text/plain', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.end(img ? '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>' : 'reached');
  });
  server.on('upgrade', (req, socket) => {
    log.push(req.url);
    sockets.add(socket);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    // The client closes it: answer with a close frame.
    socket.on('data', () => socket.end(Buffer.from([0x88, 0])));
    socket.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    log,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** The pages' script: what the page reaches, the policy of its own response, the windows it can script; to the embedder. */
const PROBE = `(async () => {
  const q = new URLSearchParams(location.search);
  const tag = q.get('tag');
  const violations = [];
  addEventListener('securitypolicyviolation', (e) => violations.push(e.effectiveDirective + ' ' + e.blockedURI));
  const fetched = (url) => fetch(url).then((r) => r.text()).then(() => 'reached', (e) => 'refused (' + e.name + ')');
  const image = (url) => new Promise((resolve) => {
    const i = new Image();
    i.onload = () => resolve('loaded');
    i.onerror = () => resolve('refused');
    i.src = url;
  });
  const socket = (url) => new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      return resolve('refused (' + e.name + ')');
    }
    ws.onopen = () => (ws.close(), resolve('open'));
    ws.onerror = () => resolve('refused');
  });
  // A WebSocket to the box's own server (its /echo), on this page's own host: the shim's, unless the policy kept it out.
  const echo = () => new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket('ws://' + location.host + '/echo?' + tag);
    } catch (e) {
      return resolve('refused (' + e.name + ')');
    }
    const timer = setTimeout(() => (ws.close(), resolve('no echo within 5 s')), 5000);
    ws.onopen = () => ws.send('ping ' + tag);
    ws.onmessage = (e) => (clearTimeout(timer), ws.close(), resolve(String(e.data)));
    ws.onerror = () => (clearTimeout(timer), resolve('refused'));
  });
  const r = { tag, shimmed: !/\\[native code\\]/.test(String(WebSocket)) };
  if (q.has('escape')) {
    // A document of the same origin that is no portal response (the frame origin's own server: a 404, without a
    // policy): this page can script it, and what it fetches there its own policy does not bind.
    r.child = await new Promise((resolve) => {
      const f = document.createElement('iframe');
      const timer = setTimeout(() => resolve('no load within 5 s'), 5000);
      f.onload = () => {
        clearTimeout(timer);
        let fetched;
        try {
          fetched = f.contentWindow.fetch(q.get('other') + '/fetch?' + tag);
        } catch (e) {
          return resolve('refused (' + e.name + ')');
        }
        fetched.then(() => resolve('reached'), (e) => resolve('refused (' + e.name + ')'));
      };
      f.src = '/h5box-not-a-portal';
      document.documentElement.append(f); // the script runs before the body is there
    });
    parent.postMessage({ portalCsp: r }, '*');
    return;
  }
  // (?boxonly: only the box's own server, not the hosts outside.)
  for (const name of q.has('boxonly') ? [] : ['allowed', 'other']) {
    const origin = q.get(name);
    r[name] = {
      fetch: await fetched(origin + '/fetch?' + tag),
      image: await image(origin + '/img?' + tag),
      webSocket: await socket(origin.replace(/^http/, 'ws') + '/ws?' + tag),
    };
  }
  r.box = await echo();
  r.policy = (await fetch(location.pathname)).headers.get('content-security-policy');
  // Same-origin windows it could script, which its policy would not bind: the embedder's, the box's frame, other previews.
  r.windows = [];
  for (let i = 0; i < parent.frames.length; i++) {
    if (parent.frames[i] === window) continue;
    try {
      r.windows.push(new URL(parent.frames[i].location.href).pathname);
    } catch (e) {
      r.windows.push(e.name);
    }
  }
  try {
    r.windows.push('parent ' + parent.location.pathname);
  } catch (e) {
    r.windows.push('parent ' + e.name);
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
  r.violations = violations;
  parent.postMessage({ portalCsp: r }, '*');
})();`;

export default async function ({ page, step, assert, root, browserName }) {
  const esbuild = await import('esbuild');
  const { SCRIPT_MAGIC } = await import(pathToFileURL(path.join(root, 'src/kernel/loader.ts')).href);
  const built = await esbuild.build({ entryPoints: [path.join(root, 'tests/e2e/portal-csp-server.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' });
  const program = SCRIPT_MAGIC + built.outputFiles[0].text;
  const [allowed, other, pages] = [await host(), await host(), await serveEmbedders(root)];
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const ws = (origin) => origin.replace(/^http/, 'ws');
  const CSP = `default-src 'self'; script-src 'self'; connect-src 'self' ${allowed.origin} ${ws(allowed.origin)}; img-src 'self' ${allowed.origin}; worker-src 'none'`;
  const context = await page.context().browser().newContext();
  const errors = [];
  const q = await context.newPage();
  // A resource that failed to load: the message has no address, its location does (as in run.mjs).
  q.on('console', (msg) => msg.type() === 'error' && errors.push(/^Failed to load resource/.test(msg.text()) ? `${msg.text()} [${msg.location().url}]` : msg.text()));
  q.on('pageerror', (err) => errors.push(String(err)));

  /** Previews `paths` of each box in iframes; resolves with what their probes reported, by tag (`<box>-<path><again>`). */
  const preview = (boxes, paths, again = '', more = {}) =>
    q.evaluate(
      async ([boxes, paths, again, allowed, other, more]) => {
        const wanted = boxes.flatMap((b) => paths.map((p) => [b, p]));
        const reports = {};
        const all = new Promise((resolve) => {
          addEventListener('message', function onReport(ev) {
            const r = ev.data?.portalCsp;
            if (!r) return;
            reports[r.tag] = r;
            if (Object.keys(reports).length < wanted.length) return;
            removeEventListener('message', onReport);
            resolve();
          });
        });
        for (const [b, p] of wanted) {
          const f = document.createElement('iframe');
          f.className = 'portal-csp';
          f.src = `${window.portalCsp[b].url}${p}?${new URLSearchParams({ tag: `${b}-${p}${again}`, allowed, other, ...more })}`;
          document.body.append(f);
        }
        let timer;
        const reported = await Promise.race([all.then(() => true), new Promise((resolve) => (timer = setTimeout(() => resolve(false), 20_000)))]);
        clearTimeout(timer);
        document.querySelectorAll('iframe.portal-csp').forEach((f) => f.remove());
        return reported ? reports : { missing: wanted.map(([b, p]) => `${b}-${p}${again}`).filter((t) => !reports[t]), reports };
      },
      [boxes, paths, again, allowed.origin, other.origin, more],
    );

  // Chromium fails a WebSocket the policy refuses with an error event; Firefox and WebKit throw from the constructor.
  const wsRefused = { chromium: 'refused', firefox: 'refused (NS_ERROR_CONTENT_BLOCKED)', webkit: 'refused (SecurityError)' }[browserName];
  const refused = { fetch: 'refused (TypeError)', image: 'refused', webSocket: wsRefused };
  /** What a probe of a box with the policy reports, of /plain or /strict. */
  /** The shim's WebSocket to the box's own server: it never leaves the browser, so connect-src has no say (script-src lets the shim in). */
  const echoed = (r, what) => assert.deepEqual([r.shimmed, r.box], [true, `echo: ping ${r.tag}`], `${what}: ${JSON.stringify(r)}`);
  const withPolicy = (r, strict, what) => {
    assert.deepEqual(r.allowed, { fetch: 'reached', image: strict ? 'refused' : 'loaded', webSocket: 'open' }, `${what}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.other, refused, `${what}: ${JSON.stringify(r)}`);
    echoed(r, what);
    // The headers: the embedder's first, the server's after it as it sent it.
    assert.equal(r.policy, strict ? `${CSP}, ${OWN}` : CSP, what);
    if (browserName !== 'webkit') {
      for (const v of [`connect-src ${other.origin}/fetch?${r.tag}`, `img-src ${other.origin}/img?${r.tag}`]) assert.ok(r.violations.includes(v), `${what}: ${v} in ${r.violations.join(', ')}`);
    }
  };

  try {
    await q.goto(pages.pageAt());

    await step('portal csp: boxes with and without the policy, on the page and in a frame, serve their servers', async () => {
      const started = await q.evaluate(
        async ([frameUrl, csp, program, port, own, probe]) => {
          const { boot } = await import('/dist/h5box.js');
          window.portalCsp = {};
          const start = async (name, options, portals) => {
            const t0 = performance.now();
            const box = await boot({ jsExecutables: true, ...options });
            const url = new Promise((resolve) => box.onPortal((p) => p.port === port && resolve(p.url)));
            await box.enablePortals(portals);
            await box.writeFile('/srv', program, { mode: 0o755 });
            const server = box.run('/srv', [String(port), own, probe]);
            let timer;
            const listening = await Promise.race([url, server.exited.then((s) => `the server ended: ${JSON.stringify(s)}`), new Promise((resolve) => (timer = setTimeout(() => resolve('not listening within 20 s'), 20_000)))]);
            clearTimeout(timer);
            window.portalCsp[name] = { box, server, url: listening };
            return `${name}: ${listening} in ${Math.round(performance.now() - t0)} ms`;
          };
          const sw = { serviceWorkerUrl: '/dist/portal.sw.js' };
          return [await start('page', {}, { ...sw, csp }), await start('bare', {}, sw), await start('framed', { frame: frameUrl }, { csp })];
        },
        [frameUrl, CSP, program, PORT, OWN, PROBE],
      );
      for (const line of started) console.log(`  ${line}`);
      assert.ok(started.every((line) => /: http:\/\/[^ ]+\/__portal__\/[a-z0-9]+\/8097\/ in \d+ ms$/.test(line)), started.join('\n'));
    });

    await step('portal csp: a page of a box with the policy reaches what it allows and nothing else; the server\'s own holds too; without, as before', async () => {
      const r = await preview(['page', 'bare', 'framed'], ['plain', 'strict']);
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'framed']) {
        withPolicy(r[`${box}-plain`], false, `${box}-plain`);
        withPolicy(r[`${box}-strict`], true, `${box}-strict`);
      }
      // Without the policy: what the server says, and nothing more.
      assert.deepEqual([r['bare-plain'].allowed, r['bare-plain'].other, r['bare-plain'].policy], [{ fetch: 'reached', image: 'loaded', webSocket: 'open' }, { fetch: 'reached', image: 'loaded', webSocket: 'open' }, null]);
      const reached = { fetch: 'reached', image: 'refused', webSocket: 'open' };
      assert.deepEqual([r['bare-strict'].allowed, r['bare-strict'].other, r['bare-strict'].policy], [reached, reached, OWN]);
      for (const tag of ['bare-plain', 'bare-strict']) echoed(r[tag], tag);
      for (const [tag, probe] of Object.entries(r)) console.log(`  ${tag}: a WebSocket to the box's own server, through the shim: ${probe.box}`);
      // None of what the policy refused left the browser; what it allows reached its host.
      const tags = (log) => [...new Set(log.map((u) => u.split('?')[1]))].sort();
      assert.deepEqual(tags(other.log), ['bare-plain', 'bare-strict']);
      assert.deepEqual(tags(allowed.log), ['bare-plain', 'bare-strict', 'framed-plain', 'framed-strict', 'page-plain', 'page-strict']);
      for (const [tag, probe] of Object.entries(r)) console.log(`  ${tag}: same-origin windows it can script: ${probe.windows.join(', ')}`);
    });

    await step('portal csp: a bad policy fails enablePortals() with EINVAL, on the page and in a frame', async () => {
      const r = await q.evaluate(async () => {
        const said = (p) => p.then(() => 'served', (err) => `${err.code} ${err.message}`);
        const { page, framed } = window.portalCsp;
        return [
          await said(page.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js', csp: "img-src 'none'\r\nX-Injected: 1" })),
          await said(framed.box.enablePortals({ csp: 'x'.repeat(4097) })),
          await said(framed.box.enablePortals({ csp: "img-src 'none', script-src *" })),
        ];
      });
      assert.deepEqual(r, [
        'EINVAL EINVAL: enablePortals: csp has "\\r" at 14: one policy, of printable ASCII without commas or double quotes',
        'EINVAL EINVAL: enablePortals: csp is longer than 4096 characters',
        'EINVAL EINVAL: enablePortals: csp has "," at 14: one policy, of printable ASCII without commas or double quotes',
      ]);
    });

    await step('portal csp: the policy is still there once the service workers were stopped and started again (Chromium)', async () => {
      if (browserName !== 'chromium') {
        console.log(`  skipped: ${browserName} has no way for a test to stop a service worker`);
        return;
      }
      const cdp = await context.newCDPSession(q);
      const versions = new Map();
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updated }) => {
        for (const v of updated) versions.set(v.versionId, v);
      });
      await cdp.send('ServiceWorker.enable');
      const portals = () => [...versions.values()].filter((v) => v.scriptURL.endsWith('/dist/portal.sw.js'));
      const until = async (what, test) => {
        for (const deadline = performance.now() + 5000; !test(); await q.waitForTimeout(50)) {
          if (performance.now() > deadline) throw new Error(`${what} within 5 s: ${JSON.stringify(portals().map((v) => [v.scriptURL, v.runningStatus]))}`);
        }
      };
      await until('both portal service workers known (the page\'s and the frame\'s)', () => new Set(portals().map((v) => v.scriptURL)).size === 2);
      await cdp.send('ServiceWorker.stopAllWorkers');
      await until('every portal service worker stopped', () => portals().every((v) => v.runningStatus === 'stopped'));
      console.log(`  stopped: ${portals().map((v) => `${new URL(v.scriptURL).origin} ${v.runningStatus}`).join(', ')}`);
      const r = await preview(['page', 'framed'], ['plain', 'strict'], '-again');
      console.log(`  started again: ${portals().map((v) => `${new URL(v.scriptURL).origin} ${v.runningStatus}`).join(', ')}`);
      await cdp.detach();
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'framed']) {
        withPolicy(r[`${box}-plain-again`], false, `${box}-plain, again`);
        withPolicy(r[`${box}-strict-again`], true, `${box}-strict, again`);
      }
      assert.ok(!other.log.some((u) => u.endsWith('-again')), other.log.join());
    });

    await step("portal csp: a script-src that leaves out 'self' keeps the WebSocket shim out: a WebSocket to the box's own server fails", async () => {
      // The page's own script inline ('unsafe-inline'), the shim (portal.sw.js, a script of the same origin) not allowed.
      const set = (csp) =>
        q.evaluate(async (csp) => {
          const { page, framed } = window.portalCsp;
          await page.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js', csp });
          await framed.box.enablePortals({ csp });
        }, csp);
      await set(CSP.replace("script-src 'self'", "script-src 'unsafe-inline'"));
      let r;
      try {
        r = await preview(['page', 'framed'], ['inline'], '-noself', { boxonly: 1 });
      } finally {
        await set(CSP);
      }
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'framed']) {
        const p = r[`${box}-inline-noself`];
        // How it fails, as the browser has it: the browser's own WebSocket tries the portal's origin, whose server is no box's.
        console.log(`  ${box}: the shim ${p.shimmed ? 'is there' : 'is not there'}; a WebSocket to the box's own server: ${p.box}; violations: ${p.violations.join(', ') || 'none'}`);
        // (The shim's refusal comes before the page's script listens for violations: the console has it, checked below.)
        assert.equal(p.shimmed, false, JSON.stringify(p));
        assert.match(p.box, /^refused/, JSON.stringify(p));
      }
      for (const e of errors.filter((e) => /portal\.sw\.js|\/echo\?/.test(e))) console.log(`  console: ${e}`);
      // Back to the policy that lets it in: through the shim again.
      const again = await preview(['page'], ['plain'], '-restored', { boxonly: 1 });
      echoed(again['page-plain-restored'], 'page-plain-restored');
    });

    await step("portal csp: what it does not hold back: a document of the same origin outside the portal; frame-src 'none' closes that way", async () => {
      // Recorded and asserted as it is now (docs/architecture.md, Portal: 嵌入方追加的 CSP): the page loads a
      // same-origin document that no portal response is, which has no policy, and fetches from it.
      const open = await preview(['framed'], ['plain'], '-escape', { escape: 1 });
      await q.evaluate((csp) => window.portalCsp.framed.box.enablePortals({ csp: `${csp}; frame-src 'none'` }), CSP);
      const closed = await preview(['framed'], ['plain'], '-escape-closed', { escape: 1 });
      console.log(`  a same-origin document outside the portal: ${open['framed-plain-escape']?.child}; with frame-src 'none': ${closed['framed-plain-escape-closed']?.child}`);
      assert.equal(open['framed-plain-escape']?.child, 'reached', JSON.stringify(open));
      assert.ok(other.log.includes('/fetch?framed-plain-escape'), other.log.join());
      // Chromium: the refused frame is an error page of another origin (SecurityError). Firefox: it never loads. WebKit: it
      // loads empty, under this page's policy, whose connect-src then refuses the fetch (TypeError). No request either way.
      assert.match(closed['framed-plain-escape-closed']?.child ?? '', /^refused \((SecurityError|TypeError)\)$|^no load/, JSON.stringify(closed));
      assert.ok(!other.log.includes('/fetch?framed-plain-escape-closed'), other.log.join());
    });

    await step('portal csp: nothing unexpected in the console', async () => {
      // What the policies refused on purpose: requests to the two hosts, of the probes' tags.
      const target = `(${ws(other.origin)}|${other.origin}|${allowed.origin})/(fetch|img|ws)\\?(page|framed|bare)-(plain|strict)(-again|-escape-closed)?`;
      const frameOrigin = `http://localhost:${pages.port}`;
      // The shim refused by a script-src without 'self', and the browser's own WebSocket then trying the portal's origin.
      const shim = `[^'" ]*/portal\\.sw\\.js[^'" ]*`;
      const echo = `ws://[^'" ]*/echo\\?(page|framed)-inline-noself`;
      const expected = [
        new RegExp(`^(Loading the script|Refused to load the script) '${shim}' (because it )?violates the following Content Security Policy directive: "script-src 'unsafe-inline'"`),
        // Firefox: "blocked a script (script-src-elem) at ... from being executed".
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked (the loading of a resource|a script) \\(script-src(-elem)?\\) at ${shim} `),
        new RegExp(`^Refused to load ${shim} because it does not appear in the script-src directive of the Content Security Policy\\.`),
        new RegExp(`^WebSocket connection to '${echo}' failed`),
        // Firefox reports it as a page error: wrapped, with the file and line after it.
        new RegExp(`^(\\[JavaScript Error: ")?Firefox can’t establish a connection to the server at ${echo}\\.("|$)`),
        // The document outside the portal: a 404 on purpose, refused once frame-src is 'none'.
        new RegExp(`^Failed to load resource: the server responded with a status of 404 \\(Not Found\\) \\[${frameOrigin}/h5box-not-a-portal\\]$`),
        new RegExp(`^Framing '${frameOrigin}/h5box-not-a-portal' violates the following Content Security Policy directive: "frame-src 'none'"\\. The request has been blocked\\.\\n?$`),
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked the loading of a resource \\(frame-src\\) at ${frameOrigin}/h5box-not-a-portal `),
        new RegExp(`^Refused to load ${frameOrigin}/h5box-not-a-portal because it does not appear in the frame-src directive of the Content Security Policy\\.`),
        // Chromium (153; before, "Refused to connect to" and "Refused to load the image").
        new RegExp(`^(Connecting to|Loading the image) '${target}' violates the following Content Security Policy directive: "(connect-src|img-src) [^"]*"\\. The action has been blocked\\.$`),
        new RegExp(`^Refused to (connect to|load the image) '${target}' because it violates the following Content Security Policy directive: "(connect-src|img-src) [^"]*"`),
        new RegExp(`^Fetch API cannot load ${target}\\. Refused to connect because it violates the document's Content Security Policy\\.$`),
        // Firefox (curly quotes; an image's comes as a page error, wrapped).
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked the loading of a resource \\((connect-src|img-src)\\) at ${target} `),
        new RegExp(`^(\\[JavaScript Error: ")?(Firefox can’t establish a connection to the server at ${target}|The connection to ${target} was interrupted while the page was loading)\\.("|$)`),
        // WebKit (the fetch of the document that frame-src 'none' left empty is refused by connect-src).
        new RegExp(`^Refused to (connect to|load) ${target} because it does not appear in the (connect-src|img-src) directive of the Content Security Policy\\.`),
        new RegExp(`^(Fetch API cannot load|WebSocket connection to '?)${target}'? `),
      ];
      assert.deepEqual(errors.filter((e) => !expected.some((x) => x.test(e))), []);
    });
  } finally {
    await q
      .evaluate(async () => {
        for (const { box } of Object.values(window.portalCsp ?? {})) await box.shutdown();
      })
      .catch(() => {});
    await context.close();
    await Promise.all([allowed.close(), other.close(), pages.close()]);
  }
}
