#!/usr/bin/env node
// Stage 0 probe: what a hidden iframe gets (requestAnimationFrame, timers, the load event), for the ways a "headless" tab
// could be hidden: display none, visibility hidden, moved out of the viewport, transparent, 1x1, 0x0, under another
// element. Same-process iframes (same origin, as web windows are now) and out-of-process ones (the same page with
// Document-Isolation-Policy), and cross-site ones for comparison. Chromium's throttling switches that Playwright turns off
// by default are turned back on. Usage: CHANNEL=chromium node prototypes/browser/probe-hidden.mjs
import http from 'node:http';
import { chromium, launchOptions } from './pw.mjs';

const ISO = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin' };
const CHILD = `<!doctype html><title>c</title><body style="background:#fc8">child<script>
const id = new URLSearchParams(location.search).get('id');
let raf = 0, iv = 0, to = 0; const t0 = performance.now();
const r = () => { raf++; requestAnimationFrame(r); }; requestAnimationFrame(r);
setInterval(() => iv++, 16);
const z = () => { to++; setTimeout(z, 0); }; setTimeout(z, 0);
addEventListener('load', () => parent.postMessage({ id, load: Math.round(performance.now()) }, '*'));
setInterval(() => parent.postMessage({ id, raf, iv, to, ms: Math.round(performance.now() - t0), vis: document.visibilityState, hidden: document.hidden }, '*'), 500);
</script>`;
const STYLES = {
  visible: 'width:200px;height:150px',
  displayNone: 'display:none',
  visibilityHidden: 'visibility:hidden;width:200px;height:150px',
  offscreen: 'position:fixed;left:-10000px;top:0;width:800px;height:600px',
  opacity0: 'opacity:0;width:200px;height:150px',
  onePx: 'width:1px;height:1px',
  zeroSize: 'width:0;height:0;border:0',
  clipped: 'position:fixed;left:0;top:0;width:800px;height:600px;clip-path:inset(50%)',
  underneath: 'position:fixed;left:300px;top:300px;width:800px;height:600px;z-index:-1',
};
const PARENT = (dip) => `<!doctype html><title>p</title><body style="margin:0"><div style="position:fixed;left:300px;top:300px;width:900px;height:700px;background:#fff;z-index:1"></div><script>
window.got = {};
addEventListener('message', (e) => { const g = (window.got[e.data.id] ??= {}); Object.assign(g, e.data); });
const styles = ${JSON.stringify(STYLES)};
window.loads = {};
for (const [id, css] of Object.entries(styles)) {
  const f = document.createElement('iframe');
  f.style.cssText = css + ';border:0';
  f.onload = () => (window.loads[id] = Math.round(performance.now()));
  f.src = (${dip} === 2 ? 'http://localhost:' + location.port : '') + '/child?id=' + id + (${dip} === 1 ? '&dip=1' : '');
  document.body.append(f);
}
</script>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const headers = { 'Content-Type': 'text/html', ...ISO };
  if (u.pathname === '/child' && u.searchParams.get('dip')) headers['Document-Isolation-Policy'] = 'isolate-and-require-corp';
  res.writeHead(200, headers).end(u.pathname === '/child' ? CHILD : PARENT(Number(u.searchParams.get('dip') || 0)));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const browser = await chromium.launch(launchOptions({
  ignoreDefaultArgs: ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'],
}));
console.log(`browser ${browser.version()}`);
for (const dip of [0, 1, 2]) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  await page.goto(`http://127.0.0.1:${port}/?dip=${dip}`);
  await page.waitForTimeout(5000);
  const { got, loads } = await page.evaluate(() => ({ got: window.got, loads: window.loads }));
  const cdp = await browser.newBrowserCDPSession();
  const oopif = (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'iframe').length;
  console.log(`\n## ${['same process (same origin)', 'out of process, same origin (DIP on the iframe page)', 'out of process, cross-site (localhost in 127.0.0.1)'][dip]}: iframe targets ${oopif}`);
  console.log('| iframe | load | rAF/s | setInterval(16)/s | setTimeout(0)/s | visibilityState |');
  console.log('| --- | --- | --: | --: | --: | --- |');
  for (const id of Object.keys(STYLES)) {
    const g = got[id];
    if (!g) {
      console.log(`| ${id} | ${loads[id] ?? '-'} | no message | | | |`);
      continue;
    }
    const s = g.ms / 1000;
    console.log(`| ${id} | ${loads[id] !== undefined ? `parent ${loads[id]} ms` : '-'}${g.load !== undefined ? `, child ${g.load} ms` : ''} | ${Math.round(g.raf / s)} | ${Math.round(g.iv / s)} | ${Math.round(g.to / s)} | ${g.vis} |`);
  }
  await page.close();
}
await browser.close();
server.close();
