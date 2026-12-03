#!/usr/bin/env node
// Stage 0 probe: a page of the box in a web window runs `while (true) {}`. Does the embedding page still run, does the
// box's desktop (screen, shell) in it or in its frame, does the kernel? Page mode, frame on another site (embedder
// 127.0.0.1, frame localhost), frame on the same site (localhost, two ports); "-dip": the Portal gives the web
// window's page Document-Isolation-Policy (DIPV= its value, default isolate-and-require-corp); "-noiso": the embedder
// is not cross-origin isolated itself (frame mode only). Needs `npm run build` and demo/rootfs.h5img.
// Usage: CHANNEL=chromium node prototypes/browser/probe-loop.mjs [scenario...]
//   scenarios: page, page-dip, cross, cross-dip, cross-noiso, cross-noiso-dip, same, same-dip, same-noiso, same-noiso-dip
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, launchOptions } from './pw.mjs';
import { createServer } from '../../scripts/serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 8123;
let dip = false;
let noiso = false;
// The busiest renderer processes (pid, %CPU): the looping page's is near 100 %.
const hot = () => execSync("ps -eo pid,pcpu,args --sort=-pcpu | grep -- '--type=renderer' | grep -v grep | head -4 | awk '{print $1, $2}'").toString().trim().split('\n').join('; ');

const PROBE = `<!doctype html><meta charset="utf-8"><title>embedder</title><body style="margin:0">
<div id="screen" style="position:fixed;left:0;top:0;width:1000px;height:700px"></div>
<script>window.ticks = 0; setInterval(() => window.ticks++, 50);</script>`;

function serve() {
  const files = createServer(ROOT);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/probe.html') {
      res.writeHead(200, noiso ? { 'Content-Type': 'text/html' } : { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
      return res.end(PROBE);
    }
    if (u.pathname === '/dist/portal.sw.js' && dip) {
      let js = fs.readFileSync(path.join(ROOT, 'dist/portal.sw.js'), 'utf8');
      const re = /(\w)\.set\("Cross-Origin-Resource-Policy","cross-origin"\),(\w)\.mode!=="navigate"/;
      if (!re.test(js)) throw new Error('cannot patch the service worker');
      js = js.replace(re, '$1.set("Cross-Origin-Resource-Policy","cross-origin"),$2.mode==="navigate"&&$1.set("Document-Isolation-Policy","' + (process.env.DIPV || "isolate-and-require-corp") + '"),$2.mode!=="navigate"');
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
      return res.end(js);
    }
    files.emit('request', req, res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const LOOP = `<!doctype html><meta charset="utf-8"><title>loop</title><body style="background:#cfc"><h1>loop page</h1>
<input id="i" autofocus><script>
parent.postMessage({ webwin: 'ran', iso: self.crossOriginIsolated }, '*'); top.postMessage({ webwin: 'ran', iso: self.crossOriginIsolated }, '*');
setTimeout(() => { top.postMessage({ webwin: 'looping' }, '*'); while (true) {} }, 1500);
</script>`;
const PLAIN = `<!doctype html><meta charset="utf-8"><title>plain</title><body style="background:#ccf"><h1>plain page</h1><script>top.postMessage({ webwin: 'plain' }, '*');</script>`;

/** `p` evaluated with a deadline: its value, or 'TIMEOUT'. */
async function within(ms, p) {
  let timer;
  const t = new Promise((r) => (timer = setTimeout(() => r('TIMEOUT'), ms)));
  try {
    return await Promise.race([p.catch((e) => `ERROR ${String(e.message).split('\n')[0]}`), t]);
  } finally {
    clearTimeout(timer);
  }
}

async function scenario(browser, name) {
  noiso = name.includes('-noiso');
  dip = name.includes('-dip');
  const kind = name.replace(/-(dip|noiso)/g, '');
  const a = await serve();
  const b = kind === 'same' ? await serve() : a;
  const pageUrl = kind === 'same' ? `http://localhost:${a.address().port}/probe.html` : `http://127.0.0.1:${a.address().port}/probe.html`;
  const frameUrl = kind === 'page' ? null : `http://localhost:${b.address().port}/dist/frame.html`;
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(pageUrl);
  const out = { name, pageUrl, frameUrl };
  await page.evaluate(async ([frameUrl, port, loop, plain]) => {
    const { boot } = await import('/dist/h5box.js');
    window.said = [];
    addEventListener('message', (e) => e.data?.webwin && window.said.push({ ...e.data, at: performance.now() }));
    const container = document.getElementById('screen');
    window.box = await boot(frameUrl ? { frame: frameUrl, rootfs: new URL('/demo/rootfs.h5img', frameUrl).href } : { rootfs: '/demo/rootfs.h5img' });
    await window.box.display.enable();
    await window.box.display.attach(container, { desktop: true, web: { links: () => true } });
    await window.box.enablePortals(frameUrl ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
    await window.box.writeFile('/srv/www/loop.html', loop);
    await window.box.writeFile('/srv/www/plain.html', plain);
    window.box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
    for (let i = 0; i < 200 && !(await window.box.fetch(port, { path: '/plain.html' }).then((r) => r.status === 200, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
    await window.box.writeFile('/usr/share/applications/loop.desktop', `[Desktop Entry]\nType=Link\nName=Loop\nURL=http://localhost:${port}/loop.html\n`);
    await window.box.writeFile('/usr/share/applications/plain.desktop', `[Desktop Entry]\nType=Link\nName=Plain\nURL=http://localhost:${port}/plain.html\n`);
  }, [frameUrl, PORT, LOOP, PLAIN]);
  const screen = () => (frameUrl ? page.frames().find((f) => f.url().startsWith(frameUrl)) : page.mainFrame());
  // A tick counter in the screen's document (the frame's, or the page's own).
  if (frameUrl) await screen().evaluate(() => addEventListener('message', (e) => e.data?.webwin && (window.said2 = (window.said2 || []).concat(e.data.webwin))));
  if (frameUrl) await screen().evaluate(() => { window.ticks = 0; setInterval(() => window.ticks++, 50); });
  const cdp = await browser.newBrowserCDPSession();
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type !== 'browser').map((t) => `${t.type}:${t.url.replace(/^https?:\/\//, '').replace(/\/__portal__\/[^/]+\/\d+/, '/P')}`);
  const raw = await context.newCDPSession(page);
  const rawTicks = () => within(2500, raw.send('Runtime.evaluate', { expression: 'window.ticks', returnByValue: true }).then((r) => r.result.value));

  const t0 = Date.now();
  out.launch = await within(15000, page.evaluate(async () => {
    for (let i = 0; ; i++) {
      try {
        return await window.box.display.launch('loop.desktop');
      } catch (e) {
        if (e.code !== 'ENOENT' || i > 100) throw e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }));
  // The page posts "looping" just before it loops: in no scenario does that message arrive (it would have to leave
  // a task that never ends), so this waits out its 15 s and reports TIMEOUT; "said" below has what did arrive.
  const ran = await within(15000, (async () => { for (;;) { const s = await page.evaluate(() => window.said); const r = s.find((m) => m.webwin === 'looping'); if (r) return s; await page.waitForTimeout(50); } })());
  out.loopingMessage = Array.isArray(ran) ? ran.map((m) => m.webwin + (m.iso !== undefined ? `(iso=${m.iso})` : '')).join(',') : ran;
  out.loadMs = Date.now() - t0;
  out.targets = await within(3000, targets());
  await new Promise((r) => setTimeout(r, 1500));
  // While the page loops: each document's ticks over 1 s, and a command in the box.
  const sample = async (frame) => {
    const a1 = await within(2500, frame.evaluate(() => window.ticks));
    await new Promise((r) => setTimeout(r, 1000));
    const a2 = await within(2500, frame.evaluate(() => window.ticks));
    return typeof a1 === 'number' && typeof a2 === 'number' ? `${a2 - a1} ticks/s` : `${a1} / ${a2}`;
  };
  out.hot = hot();
  out.rawEmbedder = [await rawTicks(), await new Promise((r) => setTimeout(r, 1000)).then(rawTicks)];
  out.embedder = await sample(page.mainFrame());
  out.said = await within(2500, page.evaluate(() => window.said.map((m) => m.webwin)));
  out.screen = frameUrl ? await sample(screen()) : '(same document as the embedder)';
  out.saidInFrame = frameUrl ? await within(2500, screen().evaluate(() => window.said2)) : '-';
  const tExec = Date.now();
  out.exec = await within(5000, page.evaluate(() => window.box.exec('echo hi').then((r) => r.stdout.trim())));
  out.execMs = Date.now() - tExec;
  // The shell's clock/panel draws by rAF in the screen's document: a frame there?
  out.screenRaf = await within(2500, screen().evaluate(() => new Promise((r) => requestAnimationFrame(() => r('raf ok')))));
  // Close the looping window from the embedder; then open a plain page of the same server.
  const ws = await within(3000, page.evaluate(() => window.box.display.windows()));
  const loopWin = Array.isArray(ws) ? ws.find((w) => w.kind === 'web') : null;
  out.close = loopWin ? await within(5000, page.evaluate((id) => window.box.display.close(id).then(() => 'closed'), loopWin.id)) : 'no window';
  await new Promise((r) => setTimeout(r, 1000));
  out.hotAfter = hot();
  out.afterClose = { embedder: await sample(page.mainFrame()), screen: frameUrl ? await sample(screen()) : '-' };
  out.plain = await within(8000, page.evaluate(() => window.box.display.launch('plain.desktop')));
  const plainSaid = await within(8000, (async () => { for (;;) { const s = await page.evaluate(() => window.said); if (s.some((m) => m.webwin === 'plain')) return 'plain page ran'; await page.waitForTimeout(50); } })());
  out.plainRan = plainSaid;
  out.targetsAfter = await within(3000, targets());
  out.errors = errors.slice(0, 3);
  await within(5000, context.close());
  a.close();
  if (b !== a) b.close();
  return out;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : ['page', 'page-dip', 'cross', 'cross-dip', 'same', 'same-dip'];
const browser = await chromium.launch(launchOptions());
console.log(`browser ${browser.version()}`);
for (const name of names) {
  try {
    console.log(JSON.stringify(await within(120000, scenario(browser, name)), null, 1));
  } catch (e) {
    console.log(name, 'FAILED', e);
  }
}
await within(5000, browser.close());
process.exit(0);
