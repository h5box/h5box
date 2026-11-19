// The embedder's Content-Security-Policy on portal responses
// (PortalOptions.csp: in the URL of the portal service worker, which adds it
// to every response it gives for a box, src/portal/sw.ts): a page of the box,
// previewed in an iframe of the embedding page, may reach the hosts the policy
// allows and no others, by fetch, image and WebSocket; a WebSocket to the
// box's own server goes through the shim all the same (it never leaves the
// browser, so connect-src has no say; the shim is a script of the same
// origin, which script-src lets in with 'self'), and fails once script-src
// leaves 'self' out; the policy of the box's server holds besides; a box
// without one is served as before; a bad value fails with EINVAL.
//
// What a page of the box tries: answering the service worker for a box id of
// its own and loading its own document there (it carries the policy all the
// same); a navigation without the prefix (by its referrer); registering a
// service worker (worker-src decides, with its fallbacks); and (Chromium,
// which lets a test stop service workers) the policy is still there once the
// portal's service worker was stopped and started again, for a document
// loaded before as for new ones. One policy per origin: a later
// enablePortals() of another box of the origin gives both boxes its policy,
// the other box hears of it, the same one again keeps the worker; switching
// from one to another leaves no response without one.
//
// Boxes on the embedding page's origin (portals of its own service worker),
// `page` and later `page2`; boxes in a frame, `framed` and later `framed2` on
// the same frame origin; `bare`, without a policy, on the page of another
// origin. Each runs ../portal-csp-server.ts (a JavaScript executable): /plain
// is a page without a policy of its own, /strict one with "img-src 'self'".
// Two hosts outside the box: `allowed`, which the policy lets in, and `other`.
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
/** A box id that no box has: a page of a box answers the service worker for it. */
const IMPOSTOR = 'impostor';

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

/**
 * The pages' script: what the page reaches, the policy of its own response, the windows it can script; to the
 * embedder (`top`). `home` is the path of its box's portal ("/__portal__/<box>/<port>/"). Other modes, by the query:
 * escape, impersonate (and the document it gets, stripped), nav, register, listen; see each.
 */
const PROBE = `(async () => {
  const q = new URLSearchParams(location.search);
  const tag = q.get('tag');
  const home = q.get('home');
  const report = (r) => top.postMessage({ portalCsp: r }, '*');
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
  // A dedicated worker from a blob: URL (it takes this document's policy).
  const worker = () => new Promise((resolve) => {
    const timer = setTimeout(() => resolve('no answer within 5 s'), 5000);
    let w;
    try {
      w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
    } catch (e) {
      clearTimeout(timer);
      return resolve('refused (' + e.name + ')');
    }
    w.onmessage = () => (clearTimeout(timer), w.terminate(), resolve('started'));
    w.onerror = (e) => (clearTimeout(timer), e.preventDefault(), resolve('refused (error event)'));
  });
  // A service worker of this origin, of a script that is not there: refused by the policy, or asked of the server (a 404).
  const register = () => navigator.serviceWorker.register('/dist/h5box-no-such-worker.js?' + tag, { scope: '/' }).then(() => 'registered', (e) => 'failed (' + e.name + ')');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
  const r = { tag, shimmed: !/\\[native code\\]/.test(String(WebSocket)), path: location.pathname, referrer: document.referrer };
  if (q.has('impersonate')) {
    // As a page that sets out to get around the policy: it answers the service worker for a box id of its own, with a
    // document of its own (whose script is this one, from its own box), and loads it in its own place.
    const box = q.get('impersonate');
    const page = '<!doctype html><title>stripped</title><script src="' + home + 'probe.js"></scr' + 'ipt>';
    const trace = (what) => top.postMessage({ portalTrace: { tag, what } }, '*');
    navigator.serviceWorker.addEventListener('message', (e) => {
      const port = e.ports[0];
      if (e.data?.type !== 'h5box-portal' || e.data.box !== box || !port) return;
      trace('asked who owns ' + box);
      port.onmessage = (ev) => {
        if (ev.data?.type !== 'fetch') return;
        trace('asked for ' + ev.data.request?.path);
        port.postMessage({ type: 'response', status: 200, statusText: 'OK', headers: [['Content-Type', 'text/html']], body: new TextEncoder().encode(page) });
      };
      port.postMessage({ type: 'owner' });
    });
    navigator.serviceWorker.startMessages();
    const next = new URLSearchParams(q);
    next.delete('impersonate');
    next.set('stripped', '1');
    trace('navigating');
    location.href = '/__portal__/' + box + '/1/?' + next;
    return;
  }
  if (q.has('stripped') || q.has('register')) {
    // (stripped: the document the page above got.) What it reaches, whether it starts a worker or a service worker.
    if (q.has('stripped')) r.other = await fetched(q.get('other') + '/fetch?' + tag);
    r.worker = await worker();
    r.register = await register();
    await settle();
    r.violations = violations;
    return report(r);
  }
  if (q.has('nav')) {
    // Its address with the prefix again, which is the referrer of what it loads next: a document of its own server,
    // without the prefix, in a frame of its own (its report comes from there).
    history.replaceState(null, '', home + location.pathname.slice(1) + location.search);
    const next = new URLSearchParams(q);
    next.delete('nav');
    const f = document.createElement('iframe');
    f.src = '/plain?' + next;
    document.documentElement.append(f);
    return;
  }
  if (q.has('listen')) {
    // Answers the embedder: "round", the policy of a response to a request without the prefix (by this document's
    // client) and to one with it; "registration", the worker of this origin's registration (still the first?) and the
    // one waiting to take its place; "settle", a navigation of the origin that no box answers.
    const registration = await navigator.serviceWorker.getRegistration('/');
    const first = registration?.active;
    let updates = 0;
    registration?.addEventListener('updatefound', () => updates++);
    // A response of the box's server (its page), or of the origin's own server: browsers send there what was in flight
    // at a service worker that another one replaces (Firefox, WebKit).
    const policy = (url) =>
      fetch(url).then(
        async (res) => ({ csp: res.headers.get('content-security-policy') ?? 'none', box: (await res.text()).includes('<title>portal csp</title>'), status: res.status }),
        (e) => ({ error: e.name }),
      );
    addEventListener('message', async (ev) => {
      const { cmd, id } = ev.data ?? {};
      const answer = (a) => top.postMessage({ portalAnswer: { tag, id, ...a } }, '*');
      if (cmd === 'round') answer({ policies: await Promise.all([policy(location.pathname + '?round=' + id), policy(home + 'plain?round=' + id)]) });
      if (cmd === 'registration') answer({ script: registration?.active?.scriptURL, same: registration?.active === first, updates, waiting: registration?.waiting?.scriptURL ?? null });
      if (cmd === 'settle') {
        // A navigation that no box answers (a file of the origin's own server), in a frame of its own.
        const f = document.createElement('iframe');
        const loaded = new Promise((resolve) => (f.onload = resolve));
        f.src = '/dist/h5box.js.map?' + id;
        document.documentElement.append(f);
        await loaded;
        f.remove();
        answer({});
      }
    });
    return report({ tag, listening: true });
  }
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
    return report(r);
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
  for (let i = 0; i < top.frames.length; i++) {
    if (top.frames[i] === window) continue;
    try {
      r.windows.push(new URL(top.frames[i].location.href).pathname);
    } catch (e) {
      r.windows.push(e.name);
    }
  }
  try {
    r.windows.push('parent ' + top.location.pathname);
  } catch (e) {
    r.windows.push('parent ' + e.name);
  }
  await settle();
  r.violations = violations;
  report(r);
})();`;

/** What the embedding pages run before the boxes: the previews (preview()), and pages that answer (listen(), ask()). */
const HELPERS = () => {
  window.portalCsp = {};
  /** What pages said of how far they got, by tag (when their report does not come). */
  window.portalTrace = {};
  addEventListener('message', (ev) => {
    const t = ev.data?.portalTrace;
    if (t) (window.portalTrace[t.tag] ??= []).push(t.what);
  });
  /** Previews `paths` of each box in iframes; resolves with what their probes reported, by tag (`<box>-<path><again>`). */
  window.preview = async ([boxes, paths, again, query]) => {
    const wanted = boxes.flatMap((b) => paths.map((p) => [b, p]));
    const reports = {};
    const all = new Promise((resolve) => {
      addEventListener('message', function onReport(ev) {
        const r = ev.data?.portalCsp;
        if (!r || !wanted.some(([b, p]) => r.tag === `${b}-${p}${again}`)) return;
        reports[r.tag] = r;
        if (Object.keys(reports).length < wanted.length) return;
        removeEventListener('message', onReport);
        resolve();
      });
    });
    for (const [b, p] of wanted) {
      const f = document.createElement('iframe');
      f.className = 'portal-csp';
      const url = window.portalCsp[b].url;
      f.src = `${url}${p}?${new URLSearchParams({ tag: `${b}-${p}${again}`, home: new URL(url).pathname, ...query })}`;
      document.body.append(f);
    }
    let timer;
    const reported = await Promise.race([all.then(() => true), new Promise((resolve) => (timer = setTimeout(() => resolve(false), 20_000)))]);
    clearTimeout(timer);
    document.querySelectorAll('iframe.portal-csp').forEach((f) => f.remove());
    if (reported) return reports;
    const missing = wanted.map(([b, p]) => `${b}-${p}${again}`).filter((t) => !reports[t]);
    return { missing, reports, traces: Object.fromEntries(missing.map((t) => [t, window.portalTrace[t] ?? []])) };
  };
  window.listening = {};
  /** A page of box `b` (its /plain) that answers ask(); resolves with its tag. */
  window.listen = async (b, tag, query = {}) => {
    const f = document.createElement('iframe');
    const url = window.portalCsp[b].url;
    f.src = `${url}plain?${new URLSearchParams({ tag, home: new URL(url).pathname, listen: 1, ...query })}`;
    const ready = new Promise((resolve) => {
      addEventListener('message', function onReady(ev) {
        if (ev.data?.portalCsp?.tag !== tag) return;
        removeEventListener('message', onReady);
        resolve(true);
      });
    });
    document.body.append(f);
    let timer;
    const ok = await Promise.race([ready, new Promise((resolve) => (timer = setTimeout(() => resolve(false), 20_000)))]);
    clearTimeout(timer);
    if (!ok) throw new Error(`the page ${f.src} did not start listening within 20 s`);
    window.listening[tag] = f;
    return tag;
  };
  let asked = 0;
  /** What the page of `tag` (listen()) answers to `cmd`. */
  window.ask = (tag, cmd) => {
    const id = ++asked;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ cmd, error: 'no answer within 10 s' }), 10_000);
      addEventListener('message', function onAnswer(ev) {
        const a = ev.data?.portalAnswer;
        if (a?.tag !== tag || a.id !== id) return;
        removeEventListener('message', onAnswer);
        clearTimeout(timer);
        resolve(a);
      });
      window.listening[tag].contentWindow.postMessage({ cmd, id }, '*');
    });
  };
};

/** Boots a box in the embedding page with `options` and enablePortals(`portals`), as window.portalCsp[name], with its server. */
const START = async ([name, options, portals, program, port, own, probe]) => {
  const t0 = performance.now();
  const { boot } = await import('/dist/h5box.js');
  const box = await boot({ jsExecutables: true, ...options });
  const logs = [];
  box.onLog((level, message) => level === 'warn' && /^enablePortals: /.test(message) && logs.push(message));
  const url = new Promise((resolve) => box.onPortal((p) => p.port === port && resolve(p.url)));
  await box.enablePortals(portals);
  await box.writeFile('/srv', program, { mode: 0o755 });
  const server = box.run('/srv', [String(port), own, probe]);
  let timer;
  const listening = await Promise.race([url, server.exited.then((s) => `the server ended: ${JSON.stringify(s)}`), new Promise((resolve) => (timer = setTimeout(() => resolve('not listening within 20 s'), 20_000)))]);
  clearTimeout(timer);
  window.portalCsp[name] = { box, server, url: listening, logs };
  return `${name}: ${listening} in ${Math.round(performance.now() - t0)} ms`;
};

export default async function ({ page, step, assert, root, browserName }) {
  const esbuild = await import('esbuild');
  const { SCRIPT_MAGIC } = await import(pathToFileURL(path.join(root, 'src/kernel/loader.ts')).href);
  const built = await esbuild.build({ entryPoints: [path.join(root, 'tests/e2e/portal-csp-server.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' });
  const program = SCRIPT_MAGIC + built.outputFiles[0].text;
  const [allowed, other, pages, elsewhere] = [await host(), await host(), await serveEmbedders(root), await serveEmbedders(root)];
  const frameOrigin = `http://localhost:${pages.port}`;
  const frameUrl = `${frameOrigin}/dist/frame.html`;
  const sw = { serviceWorkerUrl: '/dist/portal.sw.js' };
  const ws = (origin) => origin.replace(/^http/, 'ws');
  const CSP = `default-src 'self'; script-src 'self'; connect-src 'self' ${allowed.origin} ${ws(allowed.origin)}; img-src 'self' ${allowed.origin}; worker-src 'none'`;
  /** Another policy: no image of the allowed host. */
  const CSP2 = CSP.replace(`img-src 'self' ${allowed.origin}`, "img-src 'self'");
  const context = await page.context().browser().newContext();
  const errors = [];
  const open = async (url) => {
    const p = await context.newPage();
    // A resource that failed to load: the message has no address, its location does (as in run.mjs).
    p.on('console', (msg) => msg.type() === 'error' && errors.push(/^Failed to load resource/.test(msg.text()) ? `${msg.text()} [${msg.location().url}]` : msg.text()));
    p.on('pageerror', (err) => errors.push(String(err)));
    await p.goto(url);
    await p.evaluate(HELPERS);
    return p;
  };
  // The page with the boxes of a policy; the page of another origin with `bare`.
  const [q, q2] = [await open(pages.pageAt()), await open(elsewhere.pageAt())];
  const on = (name) => (name === 'bare' ? q2 : q);
  const start = (name, options, portals) => on(name).evaluate(START, [name, options, portals, program, PORT, OWN, PROBE]);
  /** Previews `paths` of `boxes` (of one page); resolves with what their probes reported, by tag. */
  const preview = (boxes, paths, again = '', more = {}) => on(boxes[0]).evaluate((a) => window.preview(a), [boxes, paths, again, { allowed: allowed.origin, other: other.origin, ...more }]);
  /** Has the boxes of the page `name` is on take `csp`. */
  const set = (boxes, csp) =>
    q.evaluate(
      async ([boxes, csp, sw]) => {
        for (const name of boxes) await window.portalCsp[name].box.enablePortals(name.startsWith('page') ? { ...sw, csp } : { csp });
      },
      [boxes, csp, sw],
    );
  const logsOf = (name) => on(name).evaluate((name) => window.portalCsp[name].logs, name);

  // Chromium fails a WebSocket the policy refuses with an error event; Firefox and WebKit throw from the constructor.
  const wsRefused = { chromium: 'refused', firefox: 'refused (NS_ERROR_CONTENT_BLOCKED)', webkit: 'refused (SecurityError)' }[browserName];
  const refused = { fetch: 'refused (TypeError)', image: 'refused', webSocket: wsRefused };
  /** The shim's WebSocket to the box's own server: it never leaves the browser, so connect-src has no say (script-src lets the shim in). */
  const echoed = (r, what) => assert.deepEqual([r.shimmed, r.box], [true, `echo: ping ${r.tag}`], `${what}: ${JSON.stringify(r)}`);
  /** What a probe of a box with the policy `csp` reports, of /plain or /strict. */
  const withPolicy = (r, strict, what, csp = CSP) => {
    const image = strict || csp === CSP2 ? 'refused' : 'loaded';
    assert.deepEqual(r.allowed, { fetch: 'reached', image, webSocket: 'open' }, `${what}: ${JSON.stringify(r)}`);
    assert.deepEqual(r.other, refused, `${what}: ${JSON.stringify(r)}`);
    echoed(r, what);
    // The headers: the embedder's first, the server's after it as it sent it.
    assert.equal(r.policy, strict ? `${csp}, ${OWN}` : csp, what);
    if (browserName !== 'webkit') {
      for (const v of [`connect-src ${other.origin}/fetch?${r.tag}`, `img-src ${other.origin}/img?${r.tag}`]) assert.ok(r.violations.includes(v), `${what}: ${v} in ${r.violations.join(', ')}`);
    }
  };
  const tags = (log) => [...new Set(log.map((u) => u.split('?')[1]))].sort();
  /** The tags of the attempts to register a service worker that reached the server. */
  const registrations = () => tags([...pages.requested, ...elsewhere.requested].filter((u) => u.startsWith('/dist/h5box-no-such-worker.js?')));

  try {
    await step('portal csp: boxes with and without the policy, on the page and in a frame, serve their servers', async () => {
      const started = [await start('page', {}, { ...sw, csp: CSP }), await start('framed', { frame: frameUrl }, { csp: CSP }), await start('bare', {}, sw)];
      for (const line of started) console.log(`  ${line}`);
      assert.ok(started.every((line) => /: http:\/\/[^ ]+\/__portal__\/[a-z0-9]+\/8097\/ in \d+ ms$/.test(line)), started.join('\n'));
    });

    await step('portal csp: a page of a box with the policy reaches what it allows and nothing else; the server\'s own holds too; without, as before', async () => {
      const r = { ...(await preview(['page', 'framed'], ['plain', 'strict'])), ...(await preview(['bare'], ['plain', 'strict'])) };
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

    await step('portal csp: a page that answers the service worker for a box of its own and loads its document there gets the policy all the same', async () => {
      // The way around it that the owner's adding the policy left open: the document the page made up came without it.
      const r = await preview(['page', 'framed'], ['plain'], '-impersonate', { impersonate: IMPOSTOR });
      assert.equal(r.missing, undefined, `no report from ${r.missing} (how far they got: ${JSON.stringify(r.traces)}): ${JSON.stringify(r.reports)}`);
      for (const box of ['page', 'framed']) {
        const p = r[`${box}-plain-impersonate`];
        console.log(`  ${box}: the page it made up, at ${p.path} (from ${p.referrer}): ${JSON.stringify({ other: p.other, worker: p.worker, register: p.register })}`);
        assert.equal(p.other, 'refused (TypeError)', JSON.stringify(p));
        assert.match(p.worker, /^refused/, JSON.stringify(p));
        assert.match(p.register, /^failed/, JSON.stringify(p));
      }
      assert.ok(!other.log.some((u) => u.endsWith('-impersonate')), other.log.join());
      assert.deepEqual(registrations(), []);
    });

    await step('portal csp: a document loaded without the prefix, by the referrer of a page of the box, carries the policy', async () => {
      const r = await preview(['page', 'framed'], ['plain'], '-nav', { nav: 1 });
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'framed']) {
        const p = r[`${box}-plain-nav`];
        console.log(`  ${box}: ${p.path} from ${new URL(p.referrer).pathname}`);
        // No prefix in its address; its referrer had it.
        assert.deepEqual([p.path, new URL(p.referrer).pathname], ['/plain', `${new URL(await q.evaluate((b) => window.portalCsp[b].url, box)).pathname}plain`], JSON.stringify(p));
        withPolicy(p, false, `${box}-plain-nav`);
      }
    });

    await step('portal csp: worker-src decides whether a page of the box may register a service worker (and fall-backs do); enablePortals() warns of a policy that lets it', async () => {
      const policies = {
        none: CSP,
        blob: CSP.replace("worker-src 'none'", 'worker-src blob:'),
        // Without worker-src: script-src 'self', which lets in a script of the origin.
        fallback: CSP.replace("; worker-src 'none'", ''),
      };
      const seen = {};
      try {
        for (const [name, csp] of Object.entries(policies)) {
          await set(['page', 'framed'], csp);
          const r = await preview(['page', 'framed'], ['plain'], `-register-${name}`, { register: 1 });
          assert.equal(r.missing, undefined, `no report from ${r.missing}`);
          for (const box of ['page', 'framed']) seen[`${box} ${name}`] = r[`${box}-plain-register-${name}`];
        }
      } finally {
        await set(['page', 'framed'], CSP);
      }
      for (const [what, p] of Object.entries(seen)) console.log(`  ${what}: a blob: worker ${p.worker}; a service worker ${p.register}; violations: ${p.violations.join(', ') || 'none'}`);
      // What reached the server: only the registrations the policy let through.
      assert.deepEqual(registrations(), ['framed-plain-register-fallback', 'page-plain-register-fallback']);
      for (const box of ['page', 'framed']) {
        assert.deepEqual([seen[`${box} none`].worker, seen[`${box} blob`].worker, seen[`${box} fallback`].worker].map((w) => w.replace(/ \(.*/, '')), ['refused', 'started', 'refused'], box);
        for (const name of ['none', 'blob', 'fallback']) assert.match(seen[`${box} ${name}`].register, /^failed \(/, `${box} ${name}`);
      }
      for (const box of ['page', 'framed']) {
        assert.deepEqual(await logsOf(box), [
          "enablePortals: the csp lets the box's pages register a service worker of their origin (script-src allows 'self'): " +
            "one can register the portal service worker again with another policy, or none; add worker-src 'none' (or blob:)",
        ]);
      }
    });

    await step('portal csp: the policy is still there once the service workers were stopped and started again, for documents loaded before and after (Chromium)', async () => {
      if (browserName !== 'chromium') {
        console.log(`  skipped: ${browserName} has no way for a test to stop a service worker`);
        return;
      }
      // Pages loaded before: what they ask for afterwards without the prefix, the worker knows them by from its cache.
      for (const box of ['page', 'framed']) await q.evaluate((box) => window.listen(box, `${box}-before`), box);
      const cdp = await context.newCDPSession(q);
      const versions = new Map();
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: updated }) => {
        for (const v of updated) versions.set(v.versionId, v);
      });
      await cdp.send('ServiceWorker.enable');
      const ours = [new URL(pages.pageAt()).origin, frameOrigin];
      const portals = () => [...versions.values()].filter((v) => v.status === 'activated' && ours.includes(new URL(v.scriptURL).origin) && new URL(v.scriptURL).pathname === '/dist/portal.sw.js');
      const until = async (what, test) => {
        for (const deadline = performance.now() + 5000; !test(); await q.waitForTimeout(50)) {
          if (performance.now() > deadline) throw new Error(`${what} within 5 s: ${JSON.stringify(portals().map((v) => [v.scriptURL, v.runningStatus]))}`);
        }
      };
      await until('both portal service workers known (the page\'s and the frame\'s)', () => new Set(portals().map((v) => new URL(v.scriptURL).origin)).size === 2);
      await cdp.send('ServiceWorker.stopAllWorkers');
      await until('every portal service worker stopped', () => portals().every((v) => v.runningStatus === 'stopped'));
      console.log(`  stopped: ${portals().map((v) => `${new URL(v.scriptURL).origin} ${v.runningStatus}`).join(', ')}`);
      const before = await q.evaluate(async () => [await window.ask('page-before', 'round'), await window.ask('framed-before', 'round')]);
      const r = await preview(['page', 'framed'], ['plain', 'strict'], '-again');
      console.log(`  started again: ${portals().map((v) => `${new URL(v.scriptURL).origin} ${v.runningStatus}`).join(', ')}`);
      await cdp.detach();
      // Without the prefix (the client, from the worker's cache) and with it.
      const box = [true, CSP];
      assert.deepEqual(before.map((a) => a.policies?.map((p) => [p.box, p.csp])), [[box, box], [box, box]], JSON.stringify(before));
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'framed']) {
        withPolicy(r[`${box}-plain-again`], false, `${box}-plain, again`);
        withPolicy(r[`${box}-strict-again`], true, `${box}-strict, again`);
      }
      assert.ok(!other.log.some((u) => u.endsWith('-again')), other.log.join());
    });

    await step("portal csp: a script-src that leaves out 'self' keeps the WebSocket shim out: a WebSocket to the box's own server fails", async () => {
      // The page's own script inline ('unsafe-inline'), the shim (portal.sw.js, a script of the same origin) not allowed.
      await set(['page', 'framed'], CSP.replace("script-src 'self'", "script-src 'unsafe-inline'"));
      let r;
      try {
        r = await preview(['page', 'framed'], ['inline'], '-noself', { boxonly: 1 });
      } finally {
        await set(['page', 'framed'], CSP);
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

    await step("portal csp: one policy per origin: another box's later enablePortals() gives both boxes its own, the first hears of it; the same one again keeps the worker", async () => {
      const started = [await start('page2', {}, { ...sw, csp: CSP2 }), await start('framed2', { frame: frameUrl }, { csp: CSP2 })];
      for (const line of started) console.log(`  ${line}`);
      const r = await preview(['page', 'page2', 'framed', 'framed2'], ['plain'], '-later');
      assert.equal(r.missing, undefined, `no report from ${r.missing}`);
      for (const box of ['page', 'page2', 'framed', 'framed2']) withPolicy(r[`${box}-plain-later`], false, `${box}-plain-later`, CSP2);
      const replaced = `enablePortals: the portals of this box now carry the policy "${CSP2}", not the one it was given: a later enablePortals() on their origin gave it (one policy per origin)`;
      for (const box of ['page', 'framed']) assert.equal((await logsOf(box)).at(-1), replaced, box);
      for (const box of ['page2', 'framed2']) assert.deepEqual(await logsOf(box), [], box);
      // The same policy again, of the first box: the worker stays (no update, the same worker).
      for (const box of ['page', 'framed']) await q.evaluate((box) => window.listen(box, `${box}-registration`), box);
      const before = await q.evaluate(async () => [await window.ask('page-registration', 'registration'), await window.ask('framed-registration', 'registration')]);
      await set(['page', 'framed'], CSP2);
      const after = await q.evaluate(async () => [await window.ask('page-registration', 'registration'), await window.ask('framed-registration', 'registration')]);
      console.log(`  the registrations before and after: ${JSON.stringify([before, after])}`);
      for (const [i, box] of ['page', 'framed'].entries()) {
        assert.deepEqual([after[i].script, after[i].same, after[i].updates], [before[i].script, true, 0], box);
        assert.equal(new URL(after[i].script).searchParams.get('csp'), CSP2, box);
      }
      for (const box of ['page', 'framed', 'page2', 'framed2']) assert.equal((await logsOf(box)).filter((l) => /now carry/.test(l)).length, box.endsWith('2') ? 0 : 1, box);
    });

    await step('portal csp: switching from one policy to another, while a page of the box keeps asking: every response has one, those asked once enablePortals() returned the new one', async () => {
      for (const box of ['page', 'framed']) {
        const tag = `${box}-switch`;
        await q.evaluate((tag) => window.listen(tag.replace('-switch', ''), tag), tag);
        const rounds = await q.evaluate(
          async ([box, tag, csp, sw]) => {
            const rounds = [];
            let after = false;
            let stop = false;
            const loop = (async () => {
              while (!stop) {
                const a = after;
                rounds.push({ after: a, ...(await window.ask(tag, 'round')) });
              }
            })();
            const until = async (n) => {
              for (const deadline = performance.now() + 20_000; rounds.length < n; await new Promise((resolve) => setTimeout(resolve, 20))) {
                if (performance.now() > deadline) throw new Error(`${n} rounds within 20 s: ${rounds.length}`);
              }
            };
            await until(3);
            await window.portalCsp[box].box.enablePortals(box.startsWith('page') ? { ...sw, csp } : { csp });
            after = true;
            await until(rounds.length + 3);
            stop = true;
            await loop;
            return rounds;
          },
          [box, tag, CSP, sw],
        );
        const said = (r) => (r.policies ?? [{ error: r.error }]).map((p) => (p.error ? `error ${p.error}` : !p.box ? `server ${p.status}` : p.csp === CSP ? 'B' : p.csp === CSP2 ? 'A' : p.csp)).join('+');
        // Runs of the same: "A+A x7, A+B, B+B x40, after: B+B x3" (by client, with the prefix).
        const runs = [];
        for (const r of rounds.map((r) => `${r.after ? 'after: ' : ''}${said(r)}`)) {
          if (runs.at(-1)?.[0] === r) runs.at(-1)[1]++;
          else runs.push([r, 1]);
        }
        console.log(`  ${box}: ${runs.map(([r, n]) => (n > 1 ? `${r} x${n}` : r)).join(', ')}`);
        // While the page asked, the worker of B could wait (browsers let it while the one there has requests in flight;
        // that one adds B meanwhile). Chromium then lets it take over at the next navigation of the origin, and loses
        // that navigation if the worker there answers it, as it does a box's (tests/e2e/browser-quirks.mjs): the next
        // steps navigate, so a navigation that no box answers goes first, and the worker of B takes over.
        const settled = await q.evaluate(
          async ([tag, csp]) => {
            const t0 = performance.now();
            await window.ask(tag, 'settle');
            for (;;) {
              const r = await window.ask(tag, 'registration');
              const at = Math.round(performance.now() - t0);
              if ((r.waiting === null && r.script && new URL(r.script).searchParams.get('csp') === csp) || at > 10_000) return { ...r, at };
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          },
          [tag, CSP],
        );
        console.log(`  ${box}: the worker of B serves ${settled.at} ms after the page stopped asking (and navigated once)`);
        assert.deepEqual([new URL(settled.script).searchParams.get('csp'), settled.waiting], [CSP, null], `${box}: ${JSON.stringify(settled)}`);
        // Every response of the box has a policy, A or B; what went to the origin's own server instead was its 404.
        for (const r of rounds) {
          assert.ok(r.policies?.every((p) => (p.box ? p.csp === CSP || p.csp === CSP2 : p.status === 404 && p.csp === 'none')), `${box}: ${JSON.stringify(r)}`);
        }
        // Asked once enablePortals() returned: the box's, with B.
        const after = rounds.filter((r) => r.after);
        assert.ok(after.length >= 3 && after.every((r) => r.policies.every((p) => p.box && p.csp === CSP)), `${box}: ${JSON.stringify(after)}`);
        assert.ok(rounds.some((r) => !r.after && r.policies.some((p) => p.csp === CSP2)), `${box}: ${JSON.stringify(rounds)}`);
      }
      // The boxes that asked for the policy before hear of the switch.
      for (const box of ['page2', 'framed2']) assert.match((await logsOf(box)).at(-1) ?? '', new RegExp(`now carry the policy "${CSP.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`), box);
    });

    await step("portal csp: what it does not hold back: a document of the same origin outside the portal; frame-src 'none' closes that way", async () => {
      // Recorded and asserted as it is now (docs/architecture.md, Portal: 嵌入方追加的 CSP): the page loads a
      // same-origin document that no portal response is, which has no policy, and fetches from it.
      const open = await preview(['framed'], ['plain'], '-escape', { escape: 1 });
      await set(['framed'], `${CSP}; frame-src 'none'`);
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
      const target = `(${ws(other.origin)}|${other.origin}|${allowed.origin})/(fetch|img|ws)\\?(page2?|framed2?|bare)-(plain|strict)(-again|-escape-closed|-impersonate|-nav|-later)?`;
      const pageOrigin = new URL(pages.pageAt()).origin;
      // The shim refused by a script-src without 'self', and the browser's own WebSocket then trying the portal's origin.
      const shim = `[^'" ]*/portal\\.sw\\.js[^'" ]*`;
      const echo = `ws://[^'" ]*/echo\\?(page|framed)-inline-noself`;
      // The service workers the pages tried to register, the blob: workers they tried to start.
      const worker = `(${pageOrigin}|${frameOrigin})/dist/h5box-no-such-worker\\.js\\?(page|framed)-plain-(impersonate|register-(none|blob|fallback))`;
      const blob = `blob:(${pageOrigin}|${frameOrigin})/[0-9a-f-]+`;
      const workerSrc = `"(worker-src 'none'|worker-src blob:|script-src 'self')"`;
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
        // Workers and service workers the policy refused (Chromium, Firefox, WebKit), and the registration it let
        // through, of a script that is not there.
        new RegExp(`^(Creating a worker from|Loading the script|Refused to create a worker from|Refused to load the script) '(${blob}|${worker})' (because it )?violates the following Content Security Policy directive: ${workerSrc}`),
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked the loading of a resource \\((worker-src|script-src(-elem)?)\\) at (${blob}|${worker}) `),
        new RegExp(`^Refused to load (${blob}|${worker}) because it does not appear in the (worker-src|script-src) directive of the Content Security Policy\\.`),
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked a worker script \\((worker-src|script-src(-elem)?)\\) at (${blob}|${worker}) `),
        new RegExp(`^Failed to load resource: the server responded with a status of 404 \\(Not Found\\) \\[${worker}\\]$`),
        // What was in flight as the worker of the new policy took over, sent to the origin's own server (Firefox, WebKit).
        new RegExp(`^Failed to load resource: the server responded with a status of 404 \\(Not Found\\) \\[(${pageOrigin}|${frameOrigin})(/__portal__/[a-z0-9]+/8097)?/plain\\?round=\\d+\\]$`),
        new RegExp(`^A bad HTTP response code \\(404\\) was received when fetching the script\\.$`),
      ];
      assert.deepEqual(errors.filter((e) => !expected.some((x) => x.test(e))), []);
    });
  } finally {
    for (const p of [q, q2]) {
      await p
        .evaluate(async () => {
          for (const { box } of Object.values(window.portalCsp ?? {})) await box.shutdown();
        })
        .catch(() => {});
    }
    await context.close();
    await Promise.all([allowed.close(), other.close(), pages.close(), elsewhere.close()]);
  }
}
