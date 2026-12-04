// In-box browser acceptance (docs/browser.md, Stage 1):
// - Zero bytes loaded until the browser is opened (lazy browser.host.js, desktop.browser.js, portal.agent.js).
// - Desktop Browser App (page mode with web.links, cross-site frame mode): open via desktop icon / launcher,
//   navigate logical box URLs, link click, Back/Forward/Reload, tabs (+/-), external URL blocked with zero
//   outbound requests, page mode without web.links refused (EACCES), without enablePortals refused (EOPNOTSUPP).
// - Its tabs in its frame's title bar (Chromium and Firefox): within the title band with room to drag left before the
//   window buttons, the title bar's drag and double press, presses on tabs, "+" and "x" keep the keyboard in the
//   window (and bring it there), the keyboard through the tabs, unfocused colours, many tabs, under a modal chooser,
//   fullscreen, minimize, close; the full screen capture shows them where they are, the single-window one has none
//   (as no frame is in it).
// - Screen capture compositing (box.display.screenshot() / capture() / single-window capture) for both
//   Desktop Browser App and Web Windows (page mode and frame mode).
// - Unmodified @playwright/cli full acceptance sequence (open, snapshot, click, fill, press Enter, snapshot,
//   screenshot, console, requests, request 2, tab-new, tab-list, tab-close, goto, go-back, eval, close).
// - Unmodified @playwright/test 5-case suite running inside the box.
// - Headed (--headed) shows the tab in the Desktop Browser App where the user can click/type; headless does not.
// - Strict CSP relaxed ONLY for automation tabs ('unsafe-eval' + agent hash on script-src; other directives like
//   worker-src 'none' intact); user browser tabs and web windows keep the original CSP untouched.
// - Dead loop (while (true) {}) leaves the embedder responsive, surfaces a crash error to Playwright instead of
//   hanging forever, kills the wedged DIP renderer, and allows a fresh session to succeed cleanly.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fixtureDir } from '../../../tools/nodejs/fetch-fixtures.mjs';
import { serveEmbedders } from '../embedders.mjs';
import { pressesReach } from '../frame-focus.mjs';
import { fillBox, serveHostFiles, urlPath } from '../host-files.mjs';

const SITE_PORT = 5173;

/** Fails early with a clear message before the runner's outer STEP_TIMEOUT. */
const within = (ms, what, promise) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: timed out after ${ms} ms`)), ms))]);

/** Minimal Node HTTP server inside the box serving the Stage 0 test site + CSP/loop/color/form pages. */
const BOX_SERVER_JS = `
const http = require('node:http');
const PORT = ${SITE_PORT};
const INDEX = \`<!doctype html>
<html><head><meta charset="utf-8"><title>Test Home</title>
<style>body{font-family:sans-serif;background:#f8fafc;color:#111827;margin:20px} button{background:#2563eb;color:#fff;padding:6px 12px;border:0;border-radius:4px}</style></head>
<body>
<h1>Hello box</h1>
<p id="count">Count: 0</p>
<button id="inc" onclick="inc()">Increment</button>
<form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Hi ' + document.getElementById('name').value; console.log('submitted', document.getElementById('name').value);">
<label for="name">Name</label> <input id="name" name="name" placeholder="Your name">
<button type="submit">Submit</button>
</form>
<p id="out"></p>
<a href="/page2.html">Page two</a>
<script>
let n = 0;
function inc(){ n++; document.getElementById('count').textContent = 'Count: ' + n; console.log('count', n); }
console.log('loaded');
console.warn('a warning');
fetch('/api.json').then(r => r.json()).then(j => console.log('api', j.ok));
</script>
</body></html>\`;

const PAGE2 = \`<!doctype html><html><head><meta charset="utf-8"><title>Page two</title></head><body><h1>Second page</h1><a href="/">Home</a></body></html>\`;
const GREEN = \`<!doctype html><html><head><meta charset="utf-8"><title>Green Page</title><style>html,body{margin:0;width:100%;height:100%;background:#22cc44}</style></head><body></body></html>\`;
const RED = \`<!doctype html><html><head><meta charset="utf-8"><title>Red Page</title><style>html,body{margin:0;width:100%;height:100%;background:#dd3322}</style></head><body></body></html>\`;
const STRICT_JS = \`
window.__cspProbe = { evalBlocked: false, workerBlocked: false };
try { (0, eval)('1 + 1'); } catch (e) { window.__cspProbe.evalBlocked = true; }
window.__cspProbePromise = new Promise((resolve) => {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    document.getElementById('status').textContent = JSON.stringify(window.__cspProbe);
    top.postMessage({ cspProbe: window.__cspProbe, mode: new URLSearchParams(location.search).get('m') || '' }, '*');
    resolve(window.__cspProbe);
  };
  document.addEventListener('securitypolicyviolation', (ev) => {
    if (ev.effectiveDirective === 'worker-src') { window.__cspProbe.workerBlocked = true; finish(); }
  });
  try {
    const w = new Worker(URL.createObjectURL(new Blob(['self.postMessage(1)'])));
    w.onerror = () => { window.__cspProbe.workerBlocked = true; finish(); };
    w.onmessage = () => { w.terminate(); finish(); };
    setTimeout(finish, 1500);
  } catch (e) {
    window.__cspProbe.workerBlocked = true;
    finish();
  }
});
\`;
const STRICT_HTML = \`<!doctype html><html><head><meta charset="utf-8"><title>Strict CSP</title></head><body><h1>Strict</h1><p id="status">pending</p><script src="/strict-probe.js"></script></body></html>\`;
const LOOP_HTML = \`<!doctype html><html><head><meta charset="utf-8"><title>Loop Page</title></head><body><h1>Looping</h1><script>window.startLoop = () => setTimeout(() => { while (true) {} }, 150);</script></body></html>\`;
const formPage = (ext) => \`<!doctype html><html><head><meta charset="utf-8"><title>Form Test</title></head><body>
<form id="js-form">
  <input id="js-who" name="who" value="react">
  <button id="js-submit" type="submit">JS Submit</button>
</form>
<p id="js-out"></p>
<form id="post-form" method="POST" action="/form-echo">
  <input id="post-who" name="who" value="box">
  <button id="post-submit" type="submit">POST Submit</button>
</form>
<form id="ext-form" method="POST" action="\${ext}">
  <input name="secret" value="nope">
  <button id="ext-submit" type="submit">External Submit</button>
</form>
<script>
document.getElementById('js-form').addEventListener('submit', (e) => {
  e.preventDefault();
  document.getElementById('js-out').textContent = 'onSubmit:' + document.getElementById('js-who').value;
});
</script>
</body></html>\`;

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(INDEX);
  } else if (u.pathname === '/page2.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE2);
  } else if (u.pathname === '/api.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}\\n');
  } else if (u.pathname === '/green.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(GREEN);
  } else if (u.pathname === '/red.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(RED);
  } else if (u.pathname === '/strict.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; worker-src 'none'",
    }).end(STRICT_HTML);
  } else if (u.pathname === '/strict-probe.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }).end(STRICT_JS);
  } else if (u.pathname === '/loop.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(LOOP_HTML);
  } else if (u.pathname === '/form.html') {
    const ext = u.searchParams.get('ext') || 'https://example.invalid/leak';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(formPage(ext));
  } else if (u.pathname === '/form-echo' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(\`<!doctype html><html><head><meta charset="utf-8"><title>Form Echo</title></head><body><p id="echo">POST:\${body}</p></body></html>\`);
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
  }
}).listen(PORT, '127.0.0.1', () => console.log('SITE_READY'));
`;

const PWTEST_CONFIG = `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  reporter: 'list',
  workers: 1,
  timeout: 30000,
  use: { baseURL: 'http://localhost:${SITE_PORT}' },
});
`;

const PWTEST_SPEC = `import { test, expect } from '@playwright/test';

test('navigates', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle('Test Home');
  await page.getByRole('link', { name: 'Page two' }).click();
  await expect(page.getByRole('heading')).toHaveText('Second page');
});

test('clicks', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Increment' }).click();
  await page.getByRole('button', { name: 'Increment' }).click();
  await expect(page.locator('#count')).toHaveText('Count: 2');
});

test('fills a form', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Name').fill('Ada');
  await page.getByLabel('Name').press('Enter');
  await expect(page.locator('#out')).toHaveText('Hi Ada');
});

test('takes a screenshot', async ({ page }) => {
  await page.goto('/');
  const png = await page.screenshot();
  expect(png.length).toBeGreaterThan(1000);
  expect(png[0]).toBe(0x89);
  expect(png[1]).toBe(0x50);
});

test('reads console and evaluates', async ({ page }) => {
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  await page.goto('/');
  await expect.poll(() => logs).toContain('api true');
  expect(await page.evaluate(() => 6 * 7)).toBe(42);
});
`;

/** Collects fixture files and symlinks for fillBox(). */
function collectFixture(fixtureRoot, destPrefix) {
  const files = [];
  const links = [];
  for (const e of fs.readdirSync(fixtureRoot, { recursive: true, withFileTypes: true })) {
    const rel = path.relative(fixtureRoot, path.join(e.parentPath, e.name));
    if (e.isSymbolicLink()) links.push({ path: `${destPrefix}/${rel}`, target: fs.readlinkSync(path.join(fixtureRoot, rel)) });
    else if (e.isFile() && !e.name.startsWith('.complete-')) {
      files.push({ path: `${destPrefix}/${rel}`, url: urlPath(`/${rel}`), mode: fs.statSync(path.join(fixtureRoot, rel)).mode & 0o777 });
    }
  }
  return { files, links };
}

/**
 * In page/frame document: inspects the desktop shadow root's browser UI state. The tabs and their "+" are in the
 * browser window's frame's title bar (`frame`, `bar`; `buttons`, its first window button); rects have their edges too.
 */
function inspectBrowser() {
  const host = document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot);
  const root = host?.shadowRoot;
  if (!root) return null;
  const br = root.querySelector('.br');
  const strip = br ? root.querySelector('.br-tabs') : null;
  const frame = strip?.closest('.frame');
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, x0: r.left, y0: r.top, x1: r.right, y1: r.bottom };
  };
  const a = root.activeElement;
  return {
    icons: [...root.querySelectorAll('.desk .icon')].map((el) => ({ name: el.textContent, ...rect(el) })),
    launcher: rect(root.querySelector('.panel .start')),
    browserPresent: !!br,
    tabs: strip
      ? [...strip.querySelectorAll('.br-tab')].map((el) => ({
          id: el.dataset.tab,
          title: el.querySelector('.br-tab-t')?.textContent ?? '',
          selected: el.getAttribute('aria-selected') === 'true',
          auto: !!el.querySelector('.br-tab-dot:not([hidden])'),
          color: getComputedStyle(el).color,
          background: getComputedStyle(el).backgroundColor,
          ...rect(el),
          close: rect(el.querySelector('.br-x')),
        }))
      : [],
    addTab: rect(strip?.querySelector('.br-add')),
    strip: !!strip?.isConnected,
    frame: rect(frame),
    bar: rect(frame?.querySelector('.bar')),
    barColor: frame ? getComputedStyle(frame.querySelector('.bar')).color : null,
    barBackground: frame ? getComputedStyle(frame.querySelector('.bar')).backgroundColor : null,
    buttons: rect(frame?.querySelector('.bar > button:not([hidden])')),
    titleShown: frame ? !frame.querySelector('.bar > .title').hidden : null,
    frameLabel: frame?.getAttribute('aria-label') ?? null,
    content: rect(br),
    toolbar: rect(br?.querySelector('.br-bar')),
    toolbarBackground: br ? getComputedStyle(br.querySelector('.br-bar')).backgroundColor : null,
    active: a ? a.className || a.localName : null,
    back: br ? { disabled: br.querySelector('.br-back')?.disabled, ...rect(br.querySelector('.br-back')) } : null,
    fwd: br ? { disabled: br.querySelector('.br-fwd')?.disabled, ...rect(br.querySelector('.br-fwd')) } : null,
    reload: br ? { disabled: br.querySelector('.br-reload')?.disabled, ...rect(br.querySelector('.br-reload')) } : null,
    url: br ? br.querySelector('.br-url')?.value ?? '' : null,
    urlBox: br ? rect(br.querySelector('.br-url')) : null,
    notice: br && !br.querySelector('.br-notice')?.hidden ? br.querySelector('.br-notice p')?.textContent ?? '' : null,
    iframes: br ? [...br.querySelectorAll('.br-stage > iframe')].map((f) => ({ src: f.src, vis: f.style.visibility })) : [],
    scripts: performance
      .getEntriesByType('resource')
      .map((e) => e.name.split('/').pop().split('?')[0])
      .filter((n) => /^(browser\.host|desktop\.browser|portal\.agent)\.js$/.test(n)),
  };
}

/** Decodes a PNG Uint8Array in page context and samples color counts inside `rect` (or full image). */
async function samplePngColors(p, pngBytes, rect = null) {
  return p.evaluate(
    async ([arr, r]) => {
      const bmp = await createImageBitmap(new Blob([new Uint8Array(arr)], { type: 'image/png' }));
      const c = document.createElement('canvas');
      c.width = bmp.width;
      c.height = bmp.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const x0 = r ? Math.max(0, Math.floor(r.x)) : 0;
      const y0 = r ? Math.max(0, Math.floor(r.y)) : 0;
      const x1 = r ? Math.min(c.width, Math.floor(r.x + r.width)) : c.width;
      const y1 = r ? Math.min(c.height, Math.floor(r.y + r.height)) : c.height;
      const data = ctx.getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data;
      let green = 0;
      let red = 0;
      let placeholder = 0;
      const colors = new Set();
      for (let i = 0; i < data.length; i += 16) {
        const R = data[i], G = data[i + 1], B = data[i + 2];
        if (colors.size < 32) colors.add(`${R >> 3},${G >> 3},${B >> 3}`);
        if (G > 160 && R < 80 && B < 110) green++;
        if (R > 160 && G < 90 && B < 90) red++;
        if (Math.abs(R - 0x3c) <= 2 && Math.abs(G - 0x44) <= 2 && Math.abs(B - 0x52) <= 2) placeholder++;
      }
      return { width: c.width, height: c.height, green, red, placeholder, distinct: colors.size };
    },
    [[...pngBytes], rect],
  );
}

/** Parses the ref (e.g. `e4`) for a matching snapshot line like `button "Increment" [ref=e4]`. */
function findSnapshotRef(text, pattern) {
  for (const line of text.split('\n')) {
    if (pattern.test(line)) {
      const m = /\[ref=(e\d+)\]/.exec(line);
      if (m) return m[1];
    }
  }
  return null;
}

/** Decodes a PNG in page context: the share of the pixels in `rect` within 6 of colour `rgb` ([r, g, b]). */
async function sampleShare(p, pngBytes, rect, rgb) {
  return p.evaluate(
    async ([arr, r, [R, G, B]]) => {
      const bmp = await createImageBitmap(new Blob([new Uint8Array(arr)], { type: 'image/png' }));
      const c = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const data = ctx.getImageData(Math.floor(r.x0), Math.floor(r.y0), Math.max(1, Math.floor(r.x1 - r.x0)), Math.max(1, Math.floor(r.y1 - r.y0))).data;
      let n = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.abs(data[i] - R) <= 6 && Math.abs(data[i + 1] - G) <= 6 && Math.abs(data[i + 2] - B) <= 6) n++;
      return n / (data.length / 4);
    },
    [[...pngBytes], rect, rgb],
  );
}

/** [r, g, b] of a computed colour (rgb() or rgba()). */
const rgbOf = (css) => css.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number);

const UNREACHABLE = "Playwright's Firefox cannot reach into a cross-origin iframe (no evaluation, no input)";

export default async function ({ page, step, skip, assert, root, browserName, has }) {
  const chromium = browserName === 'chromium';
  const hasNode = await has('/usr/bin/node');
  const pwFixture = chromium ? fixtureDir('playwright') : null;
  const srv = await serveEmbedders(root);
  const frameUrl = `http://localhost:${srv.port}/dist/frame.html`;
  const browser = page.context().browser();
  const servedPw = pwFixture ? await serveHostFiles((p) => path.join(pwFixture, p)) : null;
  const pwFiles = pwFixture ? collectFixture(pwFixture, '/root/pw') : null;

  /** Opens a fresh isolated embedder page and boots a box (page mode or cross-site frame mode). */
  const bootEnv = async ({ useFrame = false, allowLinks = true, enablePortals = true, attachDesktop = true, jsExecutables = true } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 } });
    const p = await ctx.newPage();
    const externalReqs = [];
    const errors = [];
    p.on('pageerror', (e) => errors.push(String(e)));
    p.on('request', (req) => {
      const u = req.url();
      if (/^https?:\/\//.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(u)) externalReqs.push(u);
    });
    await p.goto(srv.pageAt());
    await p.evaluate(
      async ([fUrl, allow, portals, desktop, jsExec, serverJs, port]) => {
        const { boot } = await import('/dist/h5box.js');
        document.body.style.margin = '0';
        window.ticks = 0;
        setInterval(() => window.ticks++, 50);
        window.cspProbes = [];
        addEventListener('message', (ev) => {
          if (ev.data?.cspProbe) window.cspProbes.push(ev.data);
        });
        const div = document.createElement('div');
        div.id = 'screen';
        div.style.cssText = 'position:fixed;left:0;top:0;width:1100px;height:720px';
        document.body.append(div);
        window.box = await boot({
          ...(fUrl ? { frame: fUrl, rootfs: new URL('/demo/rootfs.h5img', fUrl).href } : { rootfs: '/demo/rootfs.h5img' }),
          jsExecutables: jsExec,
        });
        if (desktop) {
          await window.box.display.enable();
          await window.box.display.attach(div, {
            desktop: { lang: 'en' },
            ...(!fUrl && allow ? { web: { links: () => true } } : {}),
          });
        }
        if (portals) {
          await window.box.enablePortals(fUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
        }
        // Start in-box HTTP test server (use Node when available, else toolbox httpd for static pages).
        await window.box.writeFile('/tmp/site-server.cjs', serverJs);
        if (jsExec) {
          window.siteOut = '';
          window.siteProc = window.box.run('/usr/bin/node', ['/tmp/site-server.cjs'], {
            onStdout: (d) => (window.siteOut += new TextDecoder().decode(d)),
            onStderr: (d) => (window.siteOut += new TextDecoder().decode(d)),
          });
          for (let i = 0; i < 400; i++) {
            const ok = await window.box.fetch(port, { path: '/api.json' }).then((r) => r.status === 200, () => false);
            if (ok) break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
      },
      [useFrame ? frameUrl : null, allowLinks, enablePortals, attachDesktop, jsExecutables && hasNode, BOX_SERVER_JS, SITE_PORT],
    );
    const screenFrame = () => (useFrame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
    const state = () => screenFrame().evaluate(inspectBrowser);
    const waitState = async (what, pred, ms = 20000) => {
      const end = performance.now() + ms;
      let last = null;
      while (performance.now() < end) {
        last = await state().catch(() => null);
        if (last && pred(last)) return last;
        await p.waitForTimeout(40);
      }
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
    };
    const cleanup = async () => {
      await p.evaluate(() => window.box?.shutdown()).catch(() => {});
      await ctx.close().catch(() => {});
    };
    return { ctx, p, screenFrame, state, waitState, externalReqs, errors, cleanup };
  };

  /** Runs a shell command inside window.box with a hard timeout and returns { code, stdout, stderr }. */
  const boxExec = (p, cmd, { cwd = '/root/work', timeout = 90000 } = {}) =>
    within(
      timeout + 10000,
      cmd,
      p.evaluate(
        ([c, dir, ms]) => window.box.exec(c, { cwd: dir, timeout: ms, env: { PATH: '/root/pw/node_modules/.bin:/usr/local/bin:/usr/bin:/bin', NO_UPDATE_NOTIFIER: '1', HOME: '/root' } }),
        [cmd, cwd, timeout],
      ),
    );

  /**
   * The tabs in the browser window's frame's title bar (docs/browser.md 标签页在标题栏里), on about:blank tabs (no
   * server in the box: Firefox too).
   */
  const titleBarTabs = async (useFrame) => {
    const env = await bootEnv({ useFrame, jsExecutables: false });
    const { p } = env;
    // Every press waits for the screen's document to have the pointer there (pointerReaches()): not a tab's iframe.
    if (chromium) pressesReach(p, env.screenFrame);
    const wins = () => p.evaluate(() => window.box.display.windows());
    const update = (id, change) => p.evaluate(([i, c]) => window.box.display.update(i, c), [id, change]);
    const waitWins = async (what, pred) => {
      const end = performance.now() + 10000;
      let last = null;
      while (performance.now() < end) {
        last = await wins();
        if (pred(last)) return last;
        await p.waitForTimeout(40);
      }
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
    };
    const click = (r) => p.mouse.click(r.x, r.y);
    /** The classes of what is at each point of the screen. */
    const hits = (...points) =>
      env.screenFrame().evaluate((pts) => {
        const sr = (document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot)).shadowRoot;
        return pts.map(([x, y]) => sr.elementFromPoint(x, y)?.className ?? null);
      }, points);
    /** The tabs and "+" in the title bar: below its top, right of its left end, 40 pixels or more left of the window buttons. */
    const inBand = (x) => !!x.bar && [...x.tabs, x.addTab].every((r) => r.x0 >= x.bar.x0 && r.y0 >= x.bar.y0 && r.y1 <= x.bar.y1 && r.x1 <= x.buttons.x0 - 40);
    /** A point of the title bar with nothing on it: in the 40 pixels before the window buttons. */
    const grip = (x) => ({ x: x.buttons.x0 - 20, y: x.bar.y });
    try {
      const s0 = await env.waitState('desktop drawn', (x) => x.icons.some((i) => i.name === 'Browser'));
      const icon = s0.icons.find((i) => i.name === 'Browser');
      await p.mouse.dblclick(icon.x, icon.y);
      await env.waitState('the browser window, its tab in its title bar', (x) => x.tabs.length === 1 && x.bar && x.active === 'br-url');
      const id = (await wins()).find((w) => w.kind === 'browser').id;
      await update(id, { x: 400, y: 40, width: 640, height: 420 });
      let s = await env.waitState('the browser window placed', (x) => x.content?.x0 === 400 && x.content.w === 640 && x.tabs.length === 1);
      assert.ok(inBand(s), `the tab and "+" in the title bar: ${JSON.stringify(s)}`);
      assert.equal(s.bar.y1, s.content.y0, 'the title bar right over the window');
      assert.equal(s.toolbar.y0, s.content.y0, 'no row of tabs in the window: the toolbar is its first row');
      assert.equal(s.titleShown, false, 'no title in the title bar');
      assert.equal(s.frameLabel, 'Browser', 'the frame still named by the title');
      assert.deepEqual(await hits([grip(s).x, grip(s).y], [s.buttons.x, s.buttons.y]), ['bar', 'minimize'], 'the title bar before the window buttons, and the buttons');

      // "+": a new tab, the keyboard in its address bar.
      await click(s.addTab);
      s = await env.waitState('a second tab, the keyboard in its address bar', (x) => x.tabs.length === 2 && x.tabs[1].selected && x.active === 'br-url' && x.url === '');
      await p.keyboard.type('two');
      await env.waitState('"two" in the address bar', (x) => x.url === 'two');

      // Another window over it with the keyboard: the browser's title bar in its colours unfocused, the active tab in the toolbar's.
      const focusedBar = s.barBackground;
      const pc = s.icons.find((i) => i.name === 'This PC');
      await p.mouse.dblclick(pc.x, pc.y);
      const files = (await waitWins('a file window on top, with the keyboard', (w) => w.at(-1).kind === 'files' && w.at(-1).focused)).at(-1).id;
      await update(files, { x: 140, y: 480, width: 400, height: 200 });
      s = await env.waitState('the browser unfocused', (x) => x.barBackground !== focusedBar && x.tabs.length === 2);
      assert.equal(s.tabs[0].color, s.barColor, `an inactive tab in the title bar's colour: ${JSON.stringify(s.tabs)}`);
      assert.equal(s.tabs[1].background, s.toolbarBackground, `the active tab in the toolbar's: ${JSON.stringify(s.tabs)}`);
      assert.notEqual(s.tabs[1].color, s.tabs[1].background);

      // A press on the other tab: shown, the browser raised with the keyboard, in its address bar.
      await click(s.tabs[0]);
      await env.waitState('the first tab, the keyboard in the address bar', (x) => x.tabs[0].selected && x.active === 'br-url' && x.url === '');
      await waitWins('the browser on top, with the keyboard', (w) => w.at(-1).id === id && w.at(-1).focused);
      await p.keyboard.type('one');
      await env.waitState('"one" in the address bar', (x) => x.url === 'one');

      // The keyboard away on the embedder's page: a press on the tab shown brings it back into the window.
      await p.evaluate(() => {
        const input = Object.assign(document.createElement('input'), { id: 'outside' });
        input.style.cssText = 'position: fixed; right: 0; bottom: 0';
        document.body.append(input);
        input.focus();
      });
      s = await env.state();
      await click(s.tabs[0]);
      await env.waitState('the keyboard back in the address bar', (x) => x.active === 'br-url');
      await p.keyboard.type('back');
      await env.waitState('"back" in the address bar', (x) => x.url === 'back');
      assert.equal(await p.evaluate(() => document.getElementById('outside').value), '', 'nothing typed on the embedder\'s page');

      // "x" on the other tab: closed, the keyboard in the address bar.
      await click(s.tabs[1].close);
      s = await env.waitState('one tab, the keyboard in the address bar', (x) => x.tabs.length === 1 && x.active === 'br-url');
      await p.keyboard.type('x');
      await env.waitState('"x" in the address bar', (x) => x.url === 'x');

      // The keyboard through the tabs (after the window's content): Enter on a tab shows it and leaves the keyboard on
      // it; on its "x", closes it.
      await click(s.addTab);
      s = await env.waitState('two tabs again', (x) => x.tabs.length === 2 && x.tabs[1].selected && x.active === 'br-url');
      const second = s.tabs[1].id;
      for (let i = 0; i < 12 && s.active !== 'br-tab'; i++) {
        await p.keyboard.press('Tab');
        s = await env.state();
      }
      assert.equal(s.active, 'br-tab', 'Tab reaches the tabs');
      await p.keyboard.press('Enter');
      await env.waitState('the first tab shown, the keyboard on it', (x) => x.tabs[0].selected && x.active === 'br-tab');
      await p.keyboard.press('Tab');
      await env.waitState('the keyboard on its "x"', (x) => x.active === 'br-x');
      await p.keyboard.press('Enter');
      s = await env.waitState('the first tab closed, the keyboard in the address bar', (x) => x.tabs.length === 1 && x.tabs[0].id === second && x.active === 'br-url');

      // The title bar right of "+": a drag moves the window, one from a tab does not; a double press maximizes it (the
      // tabs in its title bar), another restores it.
      const was = (await wins()).find((w) => w.id === id);
      for (const [from, dx, dy] of [[s.tabs[0], 40, 40], [grip(s), -60, 50]]) {
        await p.mouse.move(from.x, from.y);
        await p.mouse.down();
        await p.mouse.move(from.x + dx, from.y + dy, { steps: 6 });
        await p.mouse.up();
      }
      await waitWins('the browser moved by the drag on the title bar alone', (w) => {
        const b = w.find((x) => x.id === id);
        return Math.abs(b.x - (was.x - 60)) <= 1 && Math.abs(b.y - (was.y + 50)) <= 1 && b.width === was.width;
      });
      s = await env.waitState('its tabs with it', (x) => Math.abs(x.content.x0 - (s.content.x0 - 60)) <= 1 && inBand(x));
      await p.mouse.dblclick(grip(s).x, grip(s).y);
      await waitWins('maximized by a double press', (w) => w.find((x) => x.id === id).state === 'maximized');
      s = await env.waitState('the tabs in the maximized title bar', (x) => x.bar?.x0 === 0 && x.bar.y0 === 0 && inBand(x));
      await p.mouse.dblclick(grip(s).x, grip(s).y);
      await waitWins('restored by another', (w) => w.find((x) => x.id === id).state === 'normal');
      s = await env.waitState('the tabs in the title bar again', (x) => x.bar?.x0 > 0 && inBand(x));

      // Many tabs: smaller, more than there is room for; "+" and 40 pixels of title bar before the window buttons all the same.
      while (s.tabs.length < 14) {
        const n = s.tabs.length;
        await click(s.addTab);
        s = await env.waitState(`tab ${n + 1}`, (x) => x.tabs.length === n + 1);
      }
      assert.ok(s.tabs[0].w < 180, `the tabs shrank: ${s.tabs[0].w}`);
      assert.ok(s.addTab.x1 <= s.buttons.x0 - 40 && s.addTab.y0 >= s.bar.y0, `"+" in the title bar: ${JSON.stringify(s.addTab)} ${JSON.stringify(s.buttons)}`);
      assert.deepEqual(await hits([grip(s).x, grip(s).y], [s.buttons.x, s.buttons.y]), ['bar', 'minimize'], 'with many tabs');

      // Under a modal window (a file chooser over it, moved off the title bar; the file window over both): a press on a
      // tab is the title bar's, which brings the chooser forward with the keyboard; no tab switched.
      p.evaluate((i) => window.box.display.pick({ kind: 'open', window: i }), id).catch(() => {});
      const chooser = (await waitWins('a chooser over the browser', (w) => w.at(-1).id !== id && w.at(-1).focused)).at(-1).id;
      await update(chooser, { x: 420, y: 300 });
      await update(files, { focused: true });
      await waitWins('the chooser moved, the file window on top', (w) => w.find((x) => x.id === chooser).x === 420 && w.at(-1).id === files);
      s = await env.state();
      await click(s.tabs[0]);
      await waitWins('the chooser brought forward', (w) => w.at(-1).id === chooser && w.at(-1).focused);
      s = await env.state();
      assert.ok(!s.tabs[0].selected && s.tabs[13].selected, 'no tab switched under the chooser');
      await p.evaluate((i) => window.box.display.close(i), chooser);
      await waitWins('the chooser closed', (w) => !w.some((x) => x.id === chooser));

      // Minimized and shown again: the tabs with it. Fullscreen: no frame, no tabs; back in the title bar after it.
      await update(id, { state: 'minimized' });
      await env.waitState('minimized', (x) => x.bar?.w === 0 && x.strip);
      await update(id, { state: 'normal' });
      await env.waitState('shown again', (x) => x.bar?.w > 0 && inBand({ ...x, tabs: [] }));
      await update(id, { state: 'fullscreen' });
      await env.waitState('no frame, no tabs while fullscreen', (x) => x.browserPresent && !x.strip && !x.frame);
      await update(id, { state: 'normal' });
      await env.waitState('the tabs back in the title bar', (x) => x.strip && inBand({ ...x, tabs: [] }) && x.tabs.length === 14);

      // Closed: nothing of it left in the title bars.
      await p.evaluate((i) => window.box.display.close(i), id);
      await env.waitState('the browser closed', (x) => !x.browserPresent);
      assert.equal(await env.screenFrame().evaluate(() => (document.querySelector('#screen > div') ?? [...document.body.children].find((el) => el.shadowRoot)).shadowRoot.querySelectorAll('.br-tabs, .slot > *').length), 0);
      assert.deepEqual(env.errors, [], `no page errors: ${JSON.stringify(env.errors)}`);
    } finally {
      await env.cleanup();
    }
  };

  try {
    // 0. The tabs in the title bar (docs/browser.md 标签页在标题栏里): Chromium and Firefox.
    for (const mode of ['page', 'frame']) {
      const name = `browser tabs in the title bar (${mode}): in the title band, its drag and double press, presses on tabs keep the keyboard in the window, fullscreen, close`;
      if (mode === 'frame' && !chromium) {
        skip(name, UNREACHABLE);
        continue;
      }
      await step(name, () => titleBarTabs(mode === 'frame'));
    }
    if (!chromium) {
      skip('in-box browser', `Stage 1 acceptance targets Chromium (running on ${browserName})`);
      return;
    }

    // 1. Lazy loading + Desktop Browser App UI + URL gate + security checks (page mode & cross-site frame mode).
    for (const mode of ['page', 'frame']) {
      const useFrame = mode === 'frame';
      await step(`browser app (${mode}): lazy load, UI navigation, tabs, URL gate, and screen capture compositing`, async () => {
        const env = await bootEnv({ useFrame, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: hasNode });
        try {
          // Zero bytes loaded before opening the browser.
          const before = await env.waitState('desktop drawn', (s) => s.icons.some((i) => i.name === 'Browser'));
          assert.deepEqual(before.scripts, [], 'no browser scripts loaded before opening Browser');

          // Double-click the Browser desktop icon.
          const brIcon = before.icons.find((i) => i.name === 'Browser');
          await env.p.mouse.dblclick(brIcon.x, brIcon.y);
          const opened = await env.waitState('browser window with initial tab', (s) => s.browserPresent && s.tabs.length === 1 && s.urlBox);
          assert.ok(opened.scripts.includes('desktop.browser.js'), `loaded desktop.browser.js: ${JSON.stringify(opened.scripts)}`);
          assert.ok(opened.scripts.includes('browser.host.js'), `loaded browser.host.js: ${JSON.stringify(opened.scripts)}`);

          const wins = await env.p.evaluate(() => window.box.display.windows());
          const brWin = wins.find((w) => w.kind === 'browser');
          assert.ok(brWin, `window with kind === 'browser': ${JSON.stringify(wins)}`);

          if (hasNode) {
            // Navigate via address bar to logical box URL.
            await env.p.mouse.click(opened.urlBox.x, opened.urlBox.y);
            await env.p.keyboard.type(`http://localhost:${SITE_PORT}/`);
            await env.p.keyboard.press('Enter');
            let s = await env.waitState('Test Home loaded', (x) => x.tabs[0]?.title === 'Test Home' && x.url === `http://localhost:${SITE_PORT}/`);
            const wAfter = (await env.p.evaluate(() => window.box.display.windows())).find((w) => w.kind === 'browser');
            assert.match(wAfter.title, /Test Home/);

            // Click link to Page two inside the browser iframe (portal routing strips /__portal__/ prefix from frame URL).
            const tabFrame = env.screenFrame().frameLocator('.br-stage > iframe').first();
            await tabFrame.getByRole('link', { name: 'Page two' }).click();
            s = await env.waitState('Page two loaded', (x) => x.tabs[0]?.title === 'Page two' && x.url === `http://localhost:${SITE_PORT}/page2.html` && !x.back.disabled);

            // Back, Forward, Reload buttons.
            await env.p.mouse.click(s.back.x, s.back.y);
            s = await env.waitState('Back to Test Home', (x) => x.tabs[0]?.title === 'Test Home' && !x.fwd.disabled);
            await env.p.mouse.click(s.fwd.x, s.fwd.y);
            s = await env.waitState('Forward to Page two', (x) => x.tabs[0]?.title === 'Page two');
            await env.p.mouse.click(s.reload.x, s.reload.y);
            await env.waitState('Reloaded Page two', (x) => x.tabs[0]?.title === 'Page two');

            // New tab (+), external URL blocked with ZERO outbound requests, switch & close tab (x).
            await env.p.mouse.click(s.addTab.x, s.addTab.y);
            s = await env.waitState('2nd tab opened', (x) => x.tabs.length === 2 && x.tabs[1].selected);
            await env.p.mouse.click(s.urlBox.x, s.urlBox.y);
            await env.p.keyboard.type('https://example.com/secret');
            await env.p.keyboard.press('Enter');
            s = await env.waitState('blocked page shown', (x) => x.tabs[1]?.title === 'Address blocked');
            assert.deepEqual(env.externalReqs, [], `ZERO outbound requests: ${JSON.stringify(env.externalReqs)}`);
            // Close the blocked tab.
            await env.p.mouse.click(s.tabs[1].close.x, s.tabs[1].close.y);
            s = await env.waitState('back to 1 tab', (x) => x.tabs.length === 1);

            // Screen capture compositing: navigate browser to solid green (#22cc44), open red (#dd3322) web window side by side.
            await env.p.mouse.click(s.urlBox.x, s.urlBox.y);
            await env.p.keyboard.press('Control+A');
            await env.p.keyboard.type(`http://localhost:${SITE_PORT}/green.html`);
            await env.p.keyboard.press('Enter');
            await env.waitState('Green Page loaded', (x) => x.tabs[0]?.title === 'Green Page');

            await env.p.evaluate(async ([brId, port]) => {
              await window.box.display.update(brId, { x: 20, y: 40, width: 460, height: 420 });
              await window.box.writeFile('/usr/share/applications/red.desktop', `[Desktop Entry]\nType=Link\nName=Red\nURL=http://localhost:${port}/red.html\n`);
              let webId;
              for (let i = 0; ; i++) {
                try {
                  webId = await window.box.display.launch('red.desktop');
                  break;
                } catch (e) {
                  if (e?.code !== 'ENOENT' || i > 50) throw e;
                  await new Promise((r) => setTimeout(r, 50));
                }
              }
              await window.box.display.update(webId, { x: 520, y: 40, width: 460, height: 420 });
              window.__capIds = { brId, webId };
            }, [brWin.id, SITE_PORT]);
            // Wait until red web window iframe finishes loading.
            await within(
              15000,
              'red web window loaded',
              (async () => {
                while (!env.p.frames().some((f) => f.url().endsWith('/red.html'))) await env.p.waitForTimeout(50);
                await env.p.waitForTimeout(300);
              })(),
            );

            // Full-screen box.display.capture() composites BOTH green browser window and red web window!
            const cap = await env.p.evaluate(async () => {
              const c = await window.box.display.capture();
              const singleBr = await window.box.display.capture({ window: window.__capIds.brId });
              const singleWeb = await window.box.display.capture({ window: window.__capIds.webId });
              return {
                full: [...c.png],
                windows: c.windows,
                brPng: [...singleBr.png],
                webPng: [...singleWeb.png],
              };
            });
            const brRect = cap.windows.find((w) => w.kind === 'browser');
            const webRect = cap.windows.find((w) => w.kind === 'web');
            const fullBr = await samplePngColors(env.p, cap.full, brRect);
            const fullWeb = await samplePngColors(env.p, cap.full, webRect);
            const soloBr = await samplePngColors(env.p, cap.brPng);
            const soloWeb = await samplePngColors(env.p, cap.webPng);
            assert.ok(fullBr.green > 100, `full screenshot shows green browser content (not placeholder): ${JSON.stringify(fullBr)}`);
            assert.ok(fullWeb.red > 100, `full screenshot shows red web window content (not placeholder): ${JSON.stringify(fullWeb)}`);
            assert.ok(soloBr.green > 100, `single-window browser capture shows green content: ${JSON.stringify(soloBr)}`);
            assert.ok(soloWeb.red > 100, `single-window web capture shows red content: ${JSON.stringify(soloWeb)}`);
            // Over the browser window its title bar, as on the screen (docs/browser.md 屏幕截图合成): its tab in the
            // toolbar's colour, the rest right of "+" in the title bar's; none in its single-window picture (no frame is).
            const shown = await env.state();
            const k = brRect.width / shown.content.w;
            const inCap = (r) => ({
              x0: brRect.x + (r.x0 - shown.content.x0) * k + 3,
              y0: brRect.y + (r.y0 - shown.content.y0) * k + 3,
              x1: brRect.x + (r.x1 - shown.content.x0) * k - 3,
              y1: brRect.y + (r.y1 - shown.content.y0) * k - 3,
            });
            const tabShare = await sampleShare(env.p, cap.full, inCap(shown.tabs[0]), rgbOf(shown.toolbarBackground));
            const barShare = await sampleShare(env.p, cap.full, inCap({ ...shown.bar, x0: shown.addTab.x1 }), rgbOf(shown.barBackground));
            assert.ok(tabShare > 0.6, `the tab in the full picture where it is on the screen: ${tabShare} ${JSON.stringify(shown.tabs)}`);
            assert.ok(barShare > 0.95, `the title bar right of "+" in its colour: ${barShare} ${shown.barBackground}`);
            assert.deepEqual([soloBr.width, soloBr.height], [brRect.width, brRect.height], 'the single-window picture: the window alone');
          }
          assert.deepEqual(env.errors, [], `no page errors: ${JSON.stringify(env.errors)}`);
        } finally {
          await env.cleanup();
        }
      });
    }

    // 2. Security gates: page mode without web.links (EACCES) and without enablePortals (EOPNOTSUPP).
    await step('browser security gates: page mode without web.links (EACCES) and without enablePortals (EOPNOTSUPP)', async () => {
      {
        const env = await bootEnv({ useFrame: false, allowLinks: false, enablePortals: true, attachDesktop: true, jsExecutables: false });
        try {
          const r = await env.p.evaluate(() => window.box.exec('/opt/google/chrome/chrome --remote-debugging-pipe --headless', { timeout: 10000 }));
          assert.notEqual(r.exitCode, 0, 'chrome refused without web.links');
          assert.match(r.stderr, /EACCES/i, r.stderr);
        } finally {
          await env.cleanup();
        }
      }
      {
        const env = await bootEnv({ useFrame: false, allowLinks: true, enablePortals: false, attachDesktop: true, jsExecutables: false });
        try {
          const r = await env.p.evaluate(() => window.box.exec('/opt/google/chrome/chrome --remote-debugging-pipe --headless', { timeout: 10000 }));
          assert.notEqual(r.exitCode, 0, 'chrome refused without enablePortals');
          assert.match(r.stderr, /EOPNOTSUPP/i, r.stderr);
        } finally {
          await env.cleanup();
        }
      }
    });

    // 2b. Frame-mode forms: allow-forms + form-action 'self' lets in-box form submit and onSubmit work in Browser tabs and Web Windows while blocking external form actions.
    if (hasNode) {
      await step('frame mode forms: in-box submit and onSubmit work; external form action is blocked', async () => {
        const extHits = [];
        const extServer = http.createServer((req, res) => {
          extHits.push(`${req.method} ${req.url}`);
          res.writeHead(200).end('leaked');
        });
        await new Promise((resolve) => extServer.listen(0, '127.0.0.2', resolve));
        const extOrigin = `http://127.0.0.2:${extServer.address().port}`;
        const env = await bootEnv({ useFrame: true, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: true });
        try {
          // Open Desktop Browser App in cross-site frame mode.
          const s0 = await env.waitState('Browser icon', (s) => s.icons.some((i) => i.name === 'Browser'));
          const brIcon = s0.icons.find((i) => i.name === 'Browser');
          await env.p.mouse.dblclick(brIcon.x, brIcon.y);
          const s1 = await env.waitState('browser ready', (s) => s.browserPresent && s.tabs.length === 1 && s.urlBox);

          // Navigate to /form.html?ext=<extOrigin>/tab-form-leak
          const formUrl = `http://localhost:${SITE_PORT}/form.html?ext=${encodeURIComponent(`${extOrigin}/tab-form-leak`)}`;
          await env.p.mouse.click(s1.urlBox.x, s1.urlBox.y);
          await env.p.keyboard.type(formUrl);
          await env.p.keyboard.press('Enter');
          const sForm = await env.waitState('Form Test loaded', (x) => x.tabs[0]?.title === 'Form Test');
          await env.p.mouse.click(sForm.tabs[0].x, sForm.tabs[0].y);
          const tabFrame = env.screenFrame().frameLocator('.br-stage > iframe').first();

          // 1) JS onSubmit (event.preventDefault(), React pattern) fires normally in Browser tab.
          await tabFrame.locator('#js-submit').click();
          await within(10000, 'browser tab onSubmit', tabFrame.locator('#js-out').waitFor({ state: 'visible' }));
          assert.equal(await tabFrame.locator('#js-out').textContent(), 'onSubmit:react');

          // 2) Native HTML POST form submission to in-box service works normally in Browser tab.
          await tabFrame.locator('#post-submit').click();
          await env.waitState('Form Echo loaded after POST', (x) => x.tabs[0]?.title === 'Form Echo');
          assert.equal(await tabFrame.locator('#echo').textContent(), 'POST:who=box');

          // 3) External form action in Browser tab is blocked with zero outbound requests.
          await env.p.mouse.click(s1.urlBox.x, s1.urlBox.y);
          await env.p.keyboard.press('Control+A');
          await env.p.keyboard.type(formUrl);
          await env.p.keyboard.press('Enter');
          const sForm2 = await env.waitState('Form Test reloaded', (x) => x.tabs[0]?.title === 'Form Test');
          await env.p.mouse.click(sForm2.tabs[0].x, sForm2.tabs[0].y);
          await tabFrame.locator('#ext-submit').click();
          await env.waitState('external form action blocked', (x) => x.tabs[0]?.title === 'Address blocked');
          assert.deepEqual(extHits, [], `browser tab external form leaked: ${JSON.stringify(extHits)}`);
          assert.deepEqual(env.externalReqs, [], `browser tab external request: ${JSON.stringify(env.externalReqs)}`);

          // 4) Existing Web Window (Type=Link) in frame mode: onSubmit and POST form to in-box service both work.
          await env.p.evaluate(async (port) => {
            await window.box.writeFile('/usr/share/applications/formwin.desktop', `[Desktop Entry]\nType=Link\nName=FormWin\nURL=http://localhost:${port}/form.html\n`);
            for (let i = 0; ; i++) {
              try {
                await window.box.display.launch('formwin.desktop');
                break;
              } catch (e) {
                if (e?.code !== 'ENOENT' || i > 50) throw e;
                await new Promise((r) => setTimeout(r, 50));
              }
            }
          }, SITE_PORT);
          const webFrame = env.screenFrame().frameLocator('.web > iframe').first();
          await within(15000, 'web window form ready', webFrame.locator('#js-submit').waitFor({ state: 'visible' }));
          await webFrame.locator('#js-submit').click();
          assert.equal(await webFrame.locator('#js-out').textContent(), 'onSubmit:react');
          await webFrame.locator('#post-submit').click();
          await within(15000, 'web window POST echo', webFrame.locator('#echo').waitFor({ state: 'visible' }));
          assert.equal(await webFrame.locator('#echo').textContent(), 'POST:who=box');

          // 5) frame.html itself enforces form-action 'self': external form action inside frame.html is blocked by CSP with zero requests.
          const frameBlocked = await env.screenFrame().evaluate(
            (action) =>
              new Promise((resolve) => {
                const f = document.createElement('form');
                f.method = 'POST';
                f.action = action;
                const inp = document.createElement('input');
                inp.name = 'secret';
                inp.value = '1';
                f.append(inp);
                const onV = (ev) => {
                  if (ev.effectiveDirective === 'form-action') {
                    document.removeEventListener('securitypolicyviolation', onV);
                    f.remove();
                    resolve({ directive: ev.effectiveDirective, blockedURI: ev.blockedURI });
                  }
                };
                document.addEventListener('securitypolicyviolation', onV);
                document.body.append(f);
                f.submit();
                setTimeout(() => {
                  document.removeEventListener('securitypolicyviolation', onV);
                  f.remove();
                  resolve(null);
                }, 3000);
              }),
            `${extOrigin}/frame-form-leak`,
          );
          assert.equal(frameBlocked?.directive, 'form-action', JSON.stringify(frameBlocked));
          assert.deepEqual(extHits, [], `frame.html external form leaked: ${JSON.stringify(extHits)}`);
          assert.deepEqual(env.errors, [], `no page errors: ${JSON.stringify(env.errors)}`);
        } finally {
          await env.cleanup();
          await new Promise((resolve) => extServer.close(resolve));
        }
      });
    }

    if (!hasNode || !pwFixture) {
      skip('playwright-cli and @playwright/test in box', !hasNode ? 'demo/rootfs.h5img has no /usr/bin/node' : 'playwright fixture missing (run node tools/nodejs/fetch-fixtures.mjs playwright)');
      return;
    }

    // 3. Unmodified playwright-cli + @playwright/test + headed/headless + strict CSP + dead-loop recovery.
    await step('unmodified playwright-cli: full Stage 1 acceptance sequence (headless) + headed user interaction', async () => {
      const env = await bootEnv({ useFrame: false, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: true });
      try {
        await within(120000, 'fill playwright fixture', env.p.evaluate(fillBox, { box: 'box', origin: servedPw.origin, files: pwFiles.files, links: pwFiles.links }));
        await env.p.evaluate(() => window.box.exec('mkdir -p /root/work'));

        const cli = async (args) => {
          const r = await boxExec(env.p, `playwright-cli ${args}`, { cwd: '/root/work', timeout: 60000 });
          assert.equal(r.exitCode, 0, `playwright-cli ${args} exited ${r.exitCode}:\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
          return r.stdout;
        };

        // Headless open: NO Desktop Browser window opens.
        await cli(`open http://localhost:${SITE_PORT}/`);
        const winsHeadless = await env.p.evaluate(() => window.box.display.windows());
        assert.equal(winsHeadless.some((w) => w.kind === 'browser'), false, 'headless session opens no Desktop Browser window');

        // snapshot -> parse refs -> click Increment -> fill Name -> press Enter -> snapshot.
        const snap1Out = await cli('snapshot');
        const snap1Path = /\.playwright-cli\/[^\s)]+\.yml/.exec(snap1Out)?.[0];
        const snap1 = snap1Path ? await env.p.evaluate((f) => window.box.readFile(`/root/work/${f}`, 'utf-8'), snap1Path) : snap1Out;
        assert.match(snap1, /heading "Hello box"/, snap1);
        assert.match(snap1, /Count: 0/, snap1);
        const incRef = findSnapshotRef(snap1, /button "Increment"/);
        const nameRef = findSnapshotRef(snap1, /textbox "Name"/);
        assert.ok(incRef && nameRef, `expected refs in snapshot:\n${snap1}`);

        await cli(`click ${incRef}`);
        await cli(`fill ${nameRef} "Ada"`);
        await cli('press Enter');

        const snap2Out = await cli('snapshot');
        const snap2Path = /\.playwright-cli\/[^\s)]+\.yml/.exec(snap2Out)?.[0];
        const snap2 = snap2Path ? await env.p.evaluate((f) => window.box.readFile(`/root/work/${f}`, 'utf-8'), snap2Path) : snap2Out;
        assert.match(snap2, /Count: 1/, snap2);
        assert.match(snap2, /Hi Ada/, snap2);

        // screenshot -> valid non-blank PNG.
        await cli('screenshot --filename=/tmp/cli-shot.png');
        const shotBytes = await env.p.evaluate(async () => [...(await window.box.readFile('/tmp/cli-shot.png'))]);
        assert.ok(shotBytes.length > 1000, `screenshot too small: ${shotBytes.length}`);
        assert.deepEqual(shotBytes.slice(0, 4), [0x89, 0x50, 0x4e, 0x47], 'PNG magic');
        const shotStats = await samplePngColors(env.p, shotBytes);
        assert.ok(shotStats.distinct >= 3, `non-blank screenshot: ${JSON.stringify(shotStats)}`);

        // console, requests, request.
        const conOut = await cli('console');
        const conFile = /\.playwright-cli\/[^\s)]+\.log/.exec(conOut)?.[0];
        const conText = conFile ? await env.p.evaluate((f) => window.box.readFile(`/root/work/${f}`, 'utf-8'), conFile) : conOut;
        assert.match(conText, /loaded/, conText);
        assert.match(conText, /a warning/, conText);
        assert.match(conText, /api true/, conText);
        assert.match(conText, /count 1/, conText);
        assert.match(conText, /submitted Ada/, conText);

        const reqsOut = await cli('requests');
        const reqsFile = /\.playwright-cli\/[^\s)]+\.log/.exec(reqsOut)?.[0];
        const reqsText = reqsFile ? await env.p.evaluate((f) => window.box.readFile(`/root/work/${f}`, 'utf-8'), reqsFile) : reqsOut;
        assert.match(reqsText, /api\.json/, reqsText);
        const req2Out = await cli('request 2');
        assert.match(req2Out, /200|api\.json|http:\/\/localhost:/, req2Out);

        // tab-new, tab-list, tab-close, goto, go-back, eval, close.
        await cli(`tab-new http://localhost:${SITE_PORT}/page2.html`);
        const tabs2 = await cli('tab-list');
        assert.match(tabs2, /page2\.html/, tabs2);
        await cli('tab-close 1');
        const tabs1 = await cli('tab-list');
        assert.doesNotMatch(tabs1, /page2\.html/, tabs1);
        await cli(`goto http://localhost:${SITE_PORT}/page2.html`);
        const title2 = await cli('eval "document.title"');
        assert.match(title2, /Page two/, title2);
        await cli('go-back');
        const title1 = await cli('eval "document.title"');
        assert.match(title1, /Test Home/, title1);
        await cli('close');

        // Headed mode: opens Desktop Browser App, user clicks Increment inside it, Playwright observes Count: 1!
        await cli(`open --headed http://localhost:${SITE_PORT}/`);
        const headed = await env.waitState('headed tab shown in Desktop Browser App', (s) => s.browserPresent && s.tabs.some((t) => t.auto && t.title === 'Test Home'));
        assert.ok(headed.tabs.some((t) => t.auto), `automation dot shown: ${JSON.stringify(headed.tabs)}`);
        // Click the Browser tab first to bring keyboard/pointer focus onto the screen (leaving .away mode).
        await env.p.mouse.click(headed.tabs[0].x, headed.tabs[0].y);
        const autoFrame = env.screenFrame().frameLocator('.br-stage > iframe').first();
        await autoFrame.getByRole('button', { name: 'Increment' }).click();
        const afterUserClick = await cli('eval "document.getElementById(\'count\').textContent"');
        assert.match(afterUserClick, /Count: 1/, afterUserClick);
        await cli('close');
        assert.deepEqual(env.errors, [], `no page errors: ${JSON.stringify(env.errors)}`);
      } finally {
        await env.cleanup();
      }
    });

    await step('unmodified @playwright/test (cross-site frame): 5-case suite passes inside the box', async () => {
      const env = await bootEnv({ useFrame: true, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: true });
      try {
        await within(120000, 'fill playwright fixture', env.p.evaluate(fillBox, { box: 'box', origin: servedPw.origin, files: pwFiles.files, links: pwFiles.links }));
        await env.p.evaluate(
          async ([cfg, spec]) => {
            await window.box.writeFile('/root/pw/playwright.config.mjs', cfg);
            await window.box.writeFile('/root/pw/site.spec.mjs', spec);
          },
          [PWTEST_CONFIG, PWTEST_SPEC],
        );
        const res = await boxExec(env.p, 'node /root/pw/node_modules/@playwright/test/cli.js test', { cwd: '/root/pw', timeout: 120000 });
        assert.equal(res.exitCode, 0, `@playwright/test failed (exit ${res.exitCode}):\n${res.stdout}\n${res.stderr}`);
        assert.match(res.stdout, /5 passed/, res.stdout);
        assert.deepEqual(env.errors, [], `no page errors: ${JSON.stringify(env.errors)}`);
      } finally {
        await env.cleanup();
      }
    });

    await step('strict CSP (frame): relaxed only for automation tabs (other directives intact); user tabs and web windows untouched', async () => {
      const env = await bootEnv({ useFrame: true, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: true });
      try {
        await within(120000, 'fill playwright fixture', env.p.evaluate(fillBox, { box: 'box', origin: servedPw.origin, files: pwFiles.files, links: pwFiles.links }));
        await env.p.evaluate(() => window.box.exec('mkdir -p /root/work'));

        // 1. Automation tab: eval works ('unsafe-eval' added to script-src), worker-src 'none' STILL blocks Worker!
        const rOpen = await boxExec(env.p, `playwright-cli open "http://localhost:${SITE_PORT}/strict.html?m=auto"`, { cwd: '/root/work', timeout: 60000 });
        assert.equal(rOpen.exitCode, 0, rOpen.stdout + rOpen.stderr);
        const rEval = await boxExec(env.p, 'playwright-cli eval "window.__cspProbePromise.then((probe) => JSON.stringify({ calc: 6 * 7, probe }))"', { cwd: '/root/work', timeout: 30000 });
        assert.equal(rEval.exitCode, 0, rEval.stdout + rEval.stderr);
        assert.match(rEval.stdout, /\\"calc\\":42|"calc":42/, rEval.stdout);
        assert.match(rEval.stdout, /\\"evalBlocked\\":false|"evalBlocked":false/, rEval.stdout);
        assert.match(rEval.stdout, /\\"workerBlocked\\":true|"workerBlocked":true/, rEval.stdout);
        await boxExec(env.p, 'playwright-cli close', { cwd: '/root/work', timeout: 30000 });

        // 2. User browser tab: original CSP untouched (evalBlocked === true).
        const s0 = await env.waitState('Browser icon', (s) => s.icons.some((i) => i.name === 'Browser'));
        const brIcon = s0.icons.find((i) => i.name === 'Browser');
        await env.p.mouse.dblclick(brIcon.x, brIcon.y);
        const s1 = await env.waitState('browser ready', (s) => s.browserPresent && s.tabs.length === 1 && s.urlBox);
        await env.p.mouse.click(s1.urlBox.x, s1.urlBox.y);
        await env.p.keyboard.type(`http://localhost:${SITE_PORT}/strict.html?m=user`);
        await env.p.keyboard.press('Enter');
        await env.p.waitForFunction(() => window.cspProbes.some((p) => p.mode === 'user'), null, { timeout: 15000 });
        const userProbe = await env.p.evaluate(() => window.cspProbes.find((p) => p.mode === 'user').cspProbe);
        assert.equal(userProbe.evalBlocked, true, `user browser tab keeps strict CSP: ${JSON.stringify(userProbe)}`);
        assert.equal(userProbe.workerBlocked, true);

        // 3. Regular web window: original CSP untouched (evalBlocked === true).
        await env.p.evaluate(async (port) => {
          await window.box.writeFile('/usr/share/applications/strict.desktop', `[Desktop Entry]\nType=Link\nName=Strict\nURL=http://localhost:${port}/strict.html?m=webwin\n`);
          for (let i = 0; ; i++) {
            try {
              await window.box.display.launch('strict.desktop');
              break;
            } catch (e) {
              if (e?.code !== 'ENOENT' || i > 50) throw e;
              await new Promise((r) => setTimeout(r, 50));
            }
          }
        }, SITE_PORT);
        await env.p.waitForFunction(() => window.cspProbes.some((p) => p.mode === 'webwin'), null, { timeout: 15000 });
        const webProbe = await env.p.evaluate(() => window.cspProbes.find((p) => p.mode === 'webwin').cspProbe);
        assert.equal(webProbe.evalBlocked, true, `web window keeps strict CSP: ${JSON.stringify(webProbe)}`);
        assert.equal(webProbe.workerBlocked, true);
      } finally {
        await env.cleanup();
      }
    });

    await step('dead loop recovery: embedder stays responsive, same-origin web windows close with wedged renderer, fresh session recovers', async () => {
      const env = await bootEnv({ useFrame: false, allowLinks: true, enablePortals: true, attachDesktop: true, jsExecutables: true });
      try {
        await within(120000, 'fill playwright fixture', env.p.evaluate(fillBox, { box: 'box', origin: servedPw.origin, files: pwFiles.files, links: pwFiles.links }));
        await env.p.evaluate(() => window.box.exec('mkdir -p /root/work'));

        // Also open a same-origin Web Window: in Chromium DIP it shares the Portal renderer with browser tabs.
        await env.p.evaluate(async (port) => {
          await window.box.writeFile('/usr/share/applications/wwloop.desktop', `[Desktop Entry]\nType=Link\nName=WWLoop\nURL=http://localhost:${port}/red.html\n`);
          for (let i = 0; ; i++) {
            try {
              await window.box.display.launch('wwloop.desktop');
              break;
            } catch (e) {
              if (e?.code !== 'ENOENT' || i > 50) throw e;
              await new Promise((r) => setTimeout(r, 50));
            }
          }
        }, SITE_PORT);
        await within(15000, 'web window opened before loop', (async () => {
          while (!env.p.frames().some((f) => f.url().endsWith('/red.html'))) await env.p.waitForTimeout(50);
        })());
        assert.equal((await env.p.evaluate(() => window.box.display.windows())).some((w) => w.kind === 'web'), true, 'web window open before loop');

        // Open page cleanly, then run a dead loop inside an in-flight eval so there is zero timing race
        // between CLI cold-start (~2.7 s) and the 4.5 s heartbeat timeout.
        const rLoopOpen = await boxExec(env.p, `playwright-cli -s=loop open http://localhost:${SITE_PORT}/loop.html`, { cwd: '/root/work', timeout: 60000 });
        assert.equal(rLoopOpen.exitCode, 0, rLoopOpen.stdout + rLoopOpen.stderr);

        const tCrashStart = performance.now();
        const crashPromise = boxExec(env.p, 'playwright-cli -s=loop eval "(() => { while (true) {} })()"', { cwd: '/root/work', timeout: 25000 });

        // Once the eval reaches the page (~3 s), verify the embedder stays responsive while the DIP renderer is wedged.
        await env.p.waitForTimeout(3500);
        const t1 = await env.p.evaluate(() => window.ticks);
        await env.p.waitForTimeout(500);
        const t2 = await env.p.evaluate(() => window.ticks);
        assert.ok(t2 - t1 >= 4, `embedder stayed responsive during dead loop: ${t2 - t1} ticks / 500 ms`);

        // Heartbeat detects the hang (~4.5-6 s after looping begins), emits Inspector.targetCrashed, tears down
        // browser iframes AND same-origin web windows so Chromium kills the wedged DIP renderer immediately.
        const crashRes = await crashPromise;
        const crashMs = Math.round(performance.now() - tCrashStart);
        assert.ok(crashMs < 20000, `Playwright did not hang (${crashMs} ms)`);
        assert.ok(
          crashRes.exitCode !== 0 || /crash|closed|error|unresponsive/i.test(crashRes.stdout + crashRes.stderr),
          `expected crash/error from looping session (exit=${crashRes.exitCode}): ${crashRes.stdout}\n${crashRes.stderr}`,
        );
        await boxExec(env.p, 'playwright-cli -s=loop close', { cwd: '/root/work', timeout: 15000 }).catch(() => {});

        // Same-origin Web Window was closed by crashOrigin() so it cannot keep the wedged renderer alive.
        await within(5000, 'web window closed on origin crash', (async () => {
          while ((await env.p.evaluate(() => window.box.display.windows())).some((w) => w.kind === 'web')) await env.p.waitForTimeout(50);
        })());

        // Fresh session opens cleanly and evaluates on the recovered origin!
        const rFresh = await boxExec(env.p, `playwright-cli -s=fresh open http://localhost:${SITE_PORT}/`, { cwd: '/root/work', timeout: 60000 });
        assert.equal(rFresh.exitCode, 0, rFresh.stdout + rFresh.stderr);
        const rTitle = await boxExec(env.p, 'playwright-cli -s=fresh eval "document.title"', { cwd: '/root/work', timeout: 30000 });
        assert.equal(rTitle.exitCode, 0, rTitle.stdout + rTitle.stderr);
        assert.match(rTitle.stdout, /Test Home/, rTitle.stdout);
        await boxExec(env.p, 'playwright-cli -s=fresh close', { cwd: '/root/work', timeout: 30000 });

        // Relaunched Web Window loads cleanly in the new renderer process.
        await env.p.evaluate(() => window.box.display.launch('wwloop.desktop'));
        await within(10000, 'relaunched web window loaded', (async () => {
          while (!env.p.frames().some((f) => f.url().endsWith('/red.html'))) await env.p.waitForTimeout(50);
        })());
      } finally {
        await env.cleanup();
      }
    });
  } finally {
    await servedPw?.close();
    await srv.close();
  }
}
