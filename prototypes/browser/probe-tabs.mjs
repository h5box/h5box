#!/usr/bin/env node
// Stage 1 probe: two pages of the box (same origin: every portal is on the embedder's origin, page mode; DIP from the
// portal worker) in two iframes, as two tabs of the browser app. One loops. Does the other one still run? Does closing
// only the looping one (removing its iframe) stop the loop, or must every page of the origin go? Needs `npm run build`
// and demo/rootfs.h5img. Usage: CHANNEL=chromium node prototypes/browser/probe-tabs.mjs
import http from 'node:http';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium, launchOptions } from './pw.mjs';
import { createServer } from '../../scripts/serve.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PORT = 8125;
// The renderer processes and their CPU (the looping page's is near 100 %).
const renderers = () =>
  execSync("ps -eo pid,pcpu,args --sort=-pcpu | grep -- '--type=renderer' | grep -v grep | awk '{print $1\":\"$2}'").toString().trim().split('\n').filter(Boolean);

const EMBEDDER = `<!doctype html><meta charset="utf-8"><title>embedder</title><body style="margin:0">
<script>window.ticks = 0; setInterval(() => window.ticks++, 50);</script>`;
const TAB = `<!doctype html><meta charset="utf-8"><title>tab</title><body><h1>tab</h1><script>
window.ticks = 0; setInterval(() => window.ticks++, 50);
const name = new URLSearchParams(location.search).get('n');
if (new URLSearchParams(location.search).has('loop')) setTimeout(() => { while (true) {} }, 1500);
top.postMessage({ tab: name }, '*');
</script>`;

async function within(ms, p) {
  let timer;
  const t = new Promise((r) => (timer = setTimeout(() => r('TIMEOUT'), ms)));
  try {
    return await Promise.race([p.catch((e) => `ERROR ${String(e.message).split('\n')[0]}`), t]);
  } finally {
    clearTimeout(timer);
  }
}

const files = createServer(ROOT);
const server = http.createServer((req, res) => {
  if (new URL(req.url, 'http://x').pathname === '/probe.html') {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' });
    return res.end(EMBEDDER);
  }
  files.emit('request', req, res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const browser = await chromium.launch(launchOptions());
console.log(`browser ${browser.version()}`);
const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
await page.goto(`http://127.0.0.1:${server.address().port}/probe.html`);
await page.evaluate(async ([port, tab]) => {
  const { boot } = await import('/dist/h5box.js');
  window.said = [];
  addEventListener('message', (e) => e.data?.tab && window.said.push(e.data.tab));
  window.box = await boot({ rootfs: '/demo/rootfs.h5img' });
  await window.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js' });
  await window.box.writeFile('/srv/www/tab.html', tab);
  window.box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
  for (let i = 0; i < 200 && !(await window.box.fetch(port, { path: '/tab.html' }).then((r) => r.status === 200, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
  window.addTab = (id, query) => {
    const f = document.createElement('iframe');
    f.id = id;
    f.style.cssText = 'width:400px;height:300px';
    f.src = `${window.box.portalUrl(port)}tab.html?${query}`;
    document.body.append(f);
  };
}, [PORT, TAB]);
const out = {};
const frameOf = (n) => page.frames().find((f) => f.url().includes(`n=${n}`));
const ticks = async (frame) => {
  if (!frame) return 'no frame';
  const a = await within(2500, frame.evaluate(() => window.ticks));
  await new Promise((r) => setTimeout(r, 1000));
  const b = await within(2500, frame.evaluate(() => window.ticks));
  return typeof a === 'number' && typeof b === 'number' ? `${b - a} ticks/s` : `${a} / ${b}`;
};
out.before = renderers();
await page.evaluate(() => (window.addTab('b', 'n=b'), window.addTab('a', 'n=a&loop')));
await page.waitForFunction(() => window.said.includes('a') && window.said.includes('b'), null, { timeout: 20000 });
out.twoTabs = renderers();
await new Promise((r) => setTimeout(r, 2500));
out.looping = { embedder: await ticks(page.mainFrame()), tabB: await ticks(frameOf('b')), renderers: renderers() };
// Close only the looping tab.
await page.evaluate(() => document.getElementById('a').remove());
await new Promise((r) => setTimeout(r, 2000));
out.afterClosingA = { embedder: await ticks(page.mainFrame()), tabB: await ticks(frameOf('b')), renderers: renderers() };
// A new tab of the same origin now.
await page.evaluate(() => window.addTab('c', 'n=c'));
out.newTabC = await within(8000, page.waitForFunction(() => window.said.includes('c'), null, { timeout: 8000 }).then(() => 'ran'));
// Close every tab of the origin, then open one again.
await page.evaluate(() => document.querySelectorAll('iframe').forEach((f) => f.remove()));
await new Promise((r) => setTimeout(r, 2000));
out.afterClosingAll = { embedder: await ticks(page.mainFrame()), renderers: renderers() };
const t0 = Date.now();
await page.evaluate(() => window.addTab('d', 'n=d'));
out.newTabD = await within(15000, page.waitForFunction(() => window.said.includes('d'), null, { timeout: 15000 }).then(() => `ran after ${Date.now() - t0} ms`));
out.tabD = await ticks(frameOf('d'));
out.end = renderers();
console.log(JSON.stringify(out, null, 1));
await within(5000, browser.close());
server.close();
process.exit(0);
