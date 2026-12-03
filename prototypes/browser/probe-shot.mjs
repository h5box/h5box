#!/usr/bin/env node
// Stage 0 probe: DOM screenshots. Typical pages drawn by SnapDOM (the library portal.capture.js already uses: SVG
// <foreignObject> on a canvas) compared with Chromium's own screenshot of the same viewport: time, and how many pixels
// differ. Saves both pictures and a diff for each page under $OUT (default out-shot/). Needs demo/apps (the release
// package) for two pictures. Usage: CHANNEL=chromium node prototypes/browser/probe-shot.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { chromium, launchOptions } from './pw.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = process.env.OUT ?? 'out-shot';
// FIX=0: draw as portal.capture.js does now; otherwise the root gets display:flow-root while drawing (the body's top
// margin is otherwise lost: the picture is shifted up by it).
const FIX = process.env.FIX !== '0';
// SnapDOM, the version portal.capture.js bundles, as a global for the page.
const SNAPDOM = (await esbuild.build({ stdin: { contents: "import { snapdom } from '@zumer/snapdom'; globalThis.SD = { snapdom };", resolveDir: ROOT }, bundle: true, minify: true, format: 'iife', write: false })).outputFiles[0].text;
fs.mkdirSync(OUT, { recursive: true });
const FONT = process.env.FONT ?? '/usr/share/fonts/truetype/freefont/FreeSerifBoldItalic.ttf';
const PNG = path.join(ROOT, 'demo/apps/foot.png');
const SVG = path.join(ROOT, 'demo/apps/es2gears.svg');

const VITE_CSS = `:root{font-family:system-ui,Avenir,Helvetica,Arial,sans-serif;line-height:1.5;font-weight:400;color-scheme:light dark;color:rgba(255,255,255,.87);background-color:#242424;font-synthesis:none;text-rendering:optimizeLegibility;-webkit-font-smoothing:antialiased}
a{font-weight:500;color:#646cff;text-decoration:inherit}a:hover{color:#535bf2}
body{margin:0;display:flex;place-items:center;min-width:320px;min-height:100vh}
h1{font-size:3.2em;line-height:1.1}#app{max-width:1280px;margin:0 auto;padding:2rem;text-align:center}
.logo{height:6em;padding:1.5em;will-change:filter;transition:filter .3s}.logo:hover{filter:drop-shadow(0 0 2em #646cffaa)}
.card{padding:2em}.read-the-docs{color:#888}
button{border-radius:8px;border:1px solid transparent;padding:.6em 1.2em;font-size:1em;font-weight:500;font-family:inherit;background-color:#1a1a1a;cursor:pointer;transition:border-color .25s}
button:hover{border-color:#646cff}`;
const PAGES = {
  vite: `<!doctype html><html><head><meta charset="utf-8"><title>Vite</title><style>${VITE_CSS}</style></head><body><div id="app"><div>
<a href="#"><img src="/logo.svg" class="logo" alt="Vite logo"></a><a href="#"><img src="/img.png" class="logo" alt="png"></a>
<h1>Hello Vite!</h1><div class="card"><button id="counter" type="button">count is 0</button></div>
<p class="read-the-docs">Click on the Vite logo to learn more</p></div></div></body></html>`,
  font: `<!doctype html><html><head><meta charset="utf-8"><title>Font</title><style>@font-face{font-family:Probe;src:url(/font.ttf)}
body{margin:24px;font:28px Probe,serif;background:#fffbe6;color:#333} h1{font-size:56px;margin:0 0 12px} .sys{font-family:sans-serif;font-size:18px}</style></head>
<body><h1>Web font: Quick Brown Fox</h1><p>Jumps over the lazy dog — 0123456789 &amp; ?!</p><p class="sys">System sans-serif next to it, 中文也要看看。</p></body></html>`,
  canvas: `<!doctype html><html><head><meta charset="utf-8"><title>Canvas</title><style>body{margin:0;background:#eef}</style></head><body>
<canvas id="c" width="600" height="400" style="margin:20px;border:1px solid #888"></canvas><canvas id="g" width="300" height="200" style="margin:20px"></canvas><script>
const c = document.getElementById('c').getContext('2d');
const gr = c.createLinearGradient(0, 0, 600, 400); gr.addColorStop(0, '#f80'); gr.addColorStop(1, '#08f'); c.fillStyle = gr; c.fillRect(0, 0, 600, 400);
c.fillStyle = '#fff'; c.font = 'bold 40px sans-serif'; c.fillText('canvas 2d', 40, 80);
for (let i = 0; i < 20; i++) { c.beginPath(); c.arc(60 + i * 26, 250 + Math.sin(i) * 60, 12, 0, Math.PI * 2); c.fillStyle = 'hsl(' + i * 18 + ',80%,50%)'; c.fill(); }
const gl = document.getElementById('g').getContext('webgl', { preserveDrawingBuffer: true }); gl.clearColor(0.2, 0.7, 0.3, 1); gl.clear(gl.COLOR_BUFFER_BIT);
</script></body></html>`,
  images: `<!doctype html><html><head><meta charset="utf-8"><title>Images</title><style>body{margin:20px;background:#fff;font:16px sans-serif}
.bg{width:300px;height:120px;background:url(/img.png) repeat, linear-gradient(45deg,#fdd,#ddf);border-radius:16px;box-shadow:0 8px 24px rgba(0,0,0,.35)}
img{margin:8px;vertical-align:middle} .t{transform:rotate(-8deg);display:inline-block;background:#ffd;padding:8px 16px;border:2px dashed #c80}</style></head>
<body><img src="/img.png" width="96"><img src="/logo.svg" width="96"><img src="/img.png" width="48" style="filter:grayscale(1) blur(1px)">
<div class="bg"></div><p><span class="t">rotated, dashed</span> <svg width="120" height="60"><circle cx="30" cy="30" r="25" fill="tomato"/><rect x="60" y="10" width="50" height="40" fill="teal"/></svg></p></body></html>`,
  form: `<!doctype html><html><head><meta charset="utf-8"><title>Form</title><style>body{margin:24px;font:15px system-ui,sans-serif;background:#f6f7f9}
table{border-collapse:collapse;background:#fff}td,th{border:1px solid #ccd;padding:6px 10px}th{background:#e8ecf3}
form{margin-top:16px;display:grid;grid-template-columns:120px 220px;gap:8px;align-items:center}</style></head><body>
<table><tr><th>Name</th><th>Qty</th><th>Price</th></tr><tr><td>Apple</td><td>3</td><td>$1.20</td></tr><tr><td>Pear</td><td>5</td><td>$0.80</td></tr></table>
<form><label>Text</label><input value="typed value"><label>Check</label><input type="checkbox" checked><label>Select</label><select><option>Second</option></select>
<label>Range</label><input type="range" value="70"><label>Area</label><textarea>multi
line</textarea><span></span><button>Submit</button></form></body></html>`,
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (type, body) => res.writeHead(200, { 'Content-Type': type }).end(body);
  if (u.pathname === '/font.ttf') return send('font/ttf', fs.readFileSync(FONT));
  if (u.pathname === '/img.png') return send('image/png', fs.readFileSync(PNG));
  if (u.pathname === '/logo.svg') return send('image/svg+xml', fs.readFileSync(SVG));
  if (u.pathname === '/snapdom.js') return send('text/javascript', SNAPDOM);
  const name = u.pathname.slice(1);
  if (PAGES[name]) return send('text/html', PAGES[name]);
  res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const browser = await chromium.launch(launchOptions());
console.log(`browser ${browser.version()}`);
console.log('| page | SnapDOM first ms | median of 5 ms | real screenshot ms | pixels off (>32 in a channel) | mean abs diff |');
console.log('| --- | --: | --: | --: | --: | --: |');
for (const name of Object.keys(PAGES)) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto(`http://127.0.0.1:${port}/${name}`);
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  let t = performance.now();
  const real = await page.screenshot();
  const realMs = performance.now() - t;
  await page.addScriptTag({ url: '/snapdom.js' });
  const times = [];
  let shot;
  for (let i = 0; i < 6; i++) {
    shot = await page.evaluate(async (FIXV) => {
      const t0 = performance.now();
      if (FIXV) document.documentElement.style.display = 'flow-root';
      const view = { x: scrollX, y: scrollY, width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
      const r = await SD.snapdom(document.documentElement, { clip: view, scale: 1, dpr: 1, cache: 'disabled', invalidate: true, backgroundColor: getComputedStyle(document.body).backgroundColor === 'rgba(0, 0, 0, 0)' ? (getComputedStyle(document.documentElement).backgroundColor === 'rgba(0, 0, 0, 0)' ? '#fff' : getComputedStyle(document.documentElement).backgroundColor) : getComputedStyle(document.body).backgroundColor });
      const canvas = await r.toCanvas();
      const url = canvas.toDataURL('image/png');
      if (FIXV) document.documentElement.style.display = '';
      return { ms: performance.now() - t0, url, w: canvas.width, h: canvas.height, warnings: r.warnings?.map((w) => w.code) ?? [] };
    }, FIX);
    times.push(shot.ms);
  }
  const mine = Buffer.from(shot.url.split(',')[1], 'base64');
  fs.writeFileSync(path.join(OUT, `${name}-real.png`), real);
  fs.writeFileSync(path.join(OUT, `${name}-dom.png`), mine);
  const diff = await page.evaluate(async ([a, b]) => {
    const load = async (s) => createImageBitmap(await (await fetch('data:image/png;base64,' + s)).blob());
    const [ia, ib] = await Promise.all([load(a), load(b)]);
    const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
    const get = (img) => { const c = new OffscreenCanvas(w, h).getContext('2d'); c.drawImage(img, 0, 0); return c.getImageData(0, 0, w, h).data; };
    const da = get(ia), db = get(ib);
    const out = new OffscreenCanvas(w, h); const oc = out.getContext('2d'); const od = oc.createImageData(w, h);
    let off = 0, sum = 0;
    for (let i = 0; i < da.length; i += 4) {
      const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
      sum += (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2])) / 3;
      if (d > 32) off++;
      od.data[i] = d > 32 ? 255 : da[i] * 0.3; od.data[i + 1] = da[i + 1] * 0.3; od.data[i + 2] = da[i + 2] * 0.3; od.data[i + 3] = 255;
    }
    oc.putImageData(od, 0, 0);
    const blob = await out.convertToBlob();
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let s = ''; for (const x of bytes) s += String.fromCharCode(x);
    return { off: off / (w * h), mean: sum / (w * h), png: btoa(s), sizes: [ia.width, ia.height, ib.width, ib.height] };
  }, [real.toString('base64'), mine.toString('base64')]);
  fs.writeFileSync(path.join(OUT, `${name}-diff.png`), Buffer.from(diff.png, 'base64'));
  const sorted = times.slice(1).sort((a, b) => a - b);
  console.log(`| ${name} | ${Math.round(times[0])} | ${Math.round(sorted[2])} | ${Math.round(realMs)} | ${(diff.off * 100).toFixed(2)} % | ${diff.mean.toFixed(2)} |${shot.warnings.length ? ' warnings: ' + shot.warnings.join(',') : ''}`);
  await page.close();
}
await browser.close();
server.close();
