// box.capturePortal() in the browser (src/api/capture.ts, src/portal/capture*.ts; docs/architecture.md, Portal: 截图):
// four boxes, on the embedding page and in a frame, with the embedder's policy that downstream uses and without one,
// each on an origin of its own (a policy is one per origin), serve a known page with toolbox's httpd: blocks of
// colour (an inline style, a <style>, a style sheet), a same-origin image, a 2D canvas, text, an input, a long page,
// an image of another origin that may not be read, and a connection (server-sent events) to its server.
//
// A port, not previewed: its picture (size, colours at known points, text), the one image not drawn counted, and
// afterwards the invisible iframe gone and its connection in the box closed; fullPage, scale 2, JPEG. An iframe of
// the embedding page: the text typed into it and its scroll position are in the picture, its address without the
// prefix; one that shows nothing is refused with the reason, a narrow one drawn as narrow as it is; the embedding
// page's styles for its iframes do not resize the invisible one; a page in quirks mode is drawn as its viewport, one
// that scrolled itself where it is;
// (Chromium) the same once the service workers were stopped. Policies that keep the drawing out: EACCES,
// naming the directive (the embedder's; the box server's own). Another window: what it posts a document directly
// gets no picture (the embedding page's own messages, and a page of another site that opened the document). At the
// end the servers stop by their ports (box.stopPortal) and their portals go; the console has only what is expected.
// Pages, frames and boxes of their own (../embedders.mjs), in a browser context of its own.

import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import { serveEmbedders } from '../embedders.mjs';

const PORT = 8093;
/** A server of the box that sends a policy of its own (../portal-csp-server.ts): its /strict has "img-src 'self'". */
const STRICT_PORT = 8094;
const STRICT = "img-src 'self'";
/** The policy downstream gives enablePortals(). */
const DOWNSTREAM = "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; img-src 'self' data: blob:; worker-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'self'";

/** A PNG of one colour (RGB). */
function png(w, h, [r, g, b]) {
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + 3 * w);
  for (let x = 0; x < w; x++) row.set([r, g, b], 1 + 3 * x);
  const idat = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/** The known page, its image of another origin at `xorigin`. Points and boxes the checks look at are in CHECKS. */
const PAGE = (xorigin) => `<!doctype html><html><head><meta charset="utf-8"><title>capture</title>
<link rel="stylesheet" href="/style.css">
<style>
html, body { margin: 0; background: #fff; font: 16px sans-serif; }
.b { position: absolute; top: 10px; width: 40px; height: 40px; }
.blue { left: 60px; background: #00f; }
#tall { position: absolute; top: 0; left: 0; width: 1px; height: 3000px; }
#far { position: absolute; top: 1500px; left: 10px; width: 40px; height: 40px; background: #808; }
#inp { position: absolute; top: 160px; left: 10px; width: 300px; height: 40px; font: 30px monospace; border: 0; padding: 0; outline: none; background: #fff; color: #000; }
#txt { position: absolute; top: 220px; left: 10px; font: bold 40px sans-serif; color: #000; }
</style></head><body>
<div class="b" style="left:10px;background:#f00"></div>
<div class="b blue"></div>
<div class="b green"></div>
<img class="b" style="left:160px" src="/img.png" alt="">
<canvas class="b" style="left:210px" id="cv" width="40" height="40"></canvas>
<img class="b" style="left:260px" src="${xorigin}/x.png" alt="">
<input id="inp" autocomplete="off"><div id="txt">WWW</div><div id="tall"></div><div id="far"></div>
<script src="/page.js"></script>
</body></html>`;
// The page's script: paints its canvas, keeps a connection to its server; asked by its parent, types into its input
// as the browser's editing does (capType: execCommand insertText) or scrolls (to capScroll), and says where it is,
// what its input holds, what has the focus, and whether its fetch() is the one it started with.
/**
 * A page without a doctype (quirks mode: its <html> is as tall as its content, not as the viewport), 3000 pixels
 * tall: a bar down its left side, green only in quirks mode.
 */
const QUIRKS =
  '<html><head><meta charset="utf-8"><title>quirks</title><style>html, body { margin: 0; background: #fff; }</style></head>' +
  '<body><div id="bar" style="width:40px;height:3000px;background:#f00"></div>' +
  "<script>if (document.compatMode === 'BackCompat') document.getElementById('bar').style.background = '#080';</script></body></html>";
/** A page with a normal body top margin: its first block starts at y=24, not shifted to y=0. */
const MARGIN =
  '<!doctype html><html><head><meta charset="utf-8"><title>margin</title>' +
  '<style>html { background: #fff; } body { margin: 24px 0 0 0; background: #fff; } #bar { height: 40px; background: #f00; }</style>' +
  '</head><body><div id="bar"></div></body></html>';
const PAGE_JS = `const fetch0 = fetch;
const c = document.getElementById('cv').getContext('2d');
c.fillStyle = '#ff0';
c.fillRect(0, 0, 40, 40);
new EventSource('/_events?n=100000&ms=200');
addEventListener('message', (e) => {
  if (!e.data?.capAsk) return;
  if (e.data.capType) {
    document.getElementById('inp').focus();
    document.execCommand('insertText', false, e.data.capType);
  }
  if (e.data.capScroll !== undefined) scrollTo(0, e.data.capScroll);
  const state = { y: scrollY, path: location.pathname, value: document.getElementById('inp').value, focused: document.hasFocus(), active: document.activeElement?.id ?? null, fetch: fetch === fetch0 };
  parent.postMessage({ capState: state }, '*');
});`;

/** Where the checks look, in CSS pixels of the viewport (times `scale`), and what they find there on the known page. */
const COLOURS = { red: [30, 30, '#ff0000'], blue: [80, 30, '#0000ff'], green: [130, 30, '#00aa00'], image: [180, 30, '#ff00ff'], canvas: [230, 30, '#ffff00'], page: [700, 500, '#ffffff'] };
const TEXT = [10, 220, 120, 50];
const INPUT = [10, 160, 300, 40];

/** In the embedding page: helpers for the boxes and their pictures. */
const HELPERS = () => {
  window.cap = {};
  /** Captures with box `name`'s capturePortal(): the picture's facts, colours at `points`, dark pixels in `boxes`. */
  window.shot = async ([name, target, options, points, boxes]) => {
    const t0 = performance.now();
    let r;
    try {
      r = await window.cap[name].box.capturePortal(typeof target === 'number' ? target : document.getElementById(target), options);
    } catch (err) {
      return { error: `${err.code} ${err.message}` };
    }
    const ms = Math.round(performance.now() - t0);
    const bmp = await createImageBitmap(r.blob);
    const c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bmp, 0, 0);
    const colour = ([x, y]) => '#' + [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)].map((v) => v.toString(16).padStart(2, '0')).join('');
    const dark = ([x, y, w, h]) => {
      const d = ctx.getImageData(x, y, w, h).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 200) n++;
      return n;
    };
    const left = document.querySelectorAll('iframe[title="h5box capture"]').length;
    return {
      ms,
      type: r.blob.type,
      bytes: r.blob.size,
      size: [r.width, r.height],
      decoded: [bmp.width, bmp.height],
      missing: r.missing,
      left,
      colours: Object.fromEntries(Object.entries(points ?? {}).map(([k, p]) => [k, colour(p)])),
      dark: Object.fromEntries(Object.entries(boxes ?? {}).map(([k, b]) => [k, dark(b)])),
    };
  };
  /** An iframe of this page (`id`, w x h at `top`, on the screen) previewing box `name`'s page; resolves once it has loaded. */
  window.preview = ([name, id, w, h, top]) =>
    new Promise((resolve) => {
      const f = document.createElement('iframe');
      f.id = id;
      f.style.cssText = `position:absolute;left:0;top:${top}px;width:${w}px;height:${h}px;border:0`;
      f.onload = () => resolve(window.cap[name].url);
      f.src = window.cap[name].url;
      document.body.append(f);
    });
  /** What the page in iframe `id` says of itself (PAGE_JS), once it has scrolled to `y` if given (or typed `text`). */
  window.askPreview = ([id, y, text]) =>
    new Promise((resolve) => {
      const win = document.getElementById(id).contentWindow;
      addEventListener('message', function on(e) {
        if (e.source !== win || !e.data?.capState) return;
        removeEventListener('message', on);
        resolve(e.data.capState);
      });
      win.postMessage({ capAsk: true, capScroll: y ?? undefined, capType: text ?? undefined }, '*');
    });
};

/** In the embedding page: boots box `name`, writes the known page and runs httpd on PORT (and the strict server). */
const START = async ([name, options, portals, port, files, strict]) => {
  const t0 = performance.now();
  const { boot } = await import('/dist/h5box.js');
  const box = await boot({ jsExecutables: true, ...options });
  const logs = [];
  const closed = [];
  box.onPortalClosed((p) => closed.push(p));
  const url = new Promise((resolve) => box.onPortal((p) => p.port === port && resolve(p.url)));
  await box.enablePortals(portals);
  await box.createDirectory('/srv/cap', { recursive: true });
  for (const [file, data] of Object.entries(files)) await box.writeFile(`/srv/cap/${file}`, typeof data === 'string' ? data : new Uint8Array(data));
  const decoder = new TextDecoder();
  const log = (d) => logs.push(...decoder.decode(d).split('\n').filter(Boolean));
  const server = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/cap'], { onStdout: log, onStderr: log });
  if (strict) {
    await box.writeFile('/srv/strict', strict.program, { mode: 0o755 });
    box.run('/srv/strict', [String(strict.port), strict.own, '']);
  }
  let timer;
  const listening = await Promise.race([
    url,
    server.exited.then((s) => `httpd ended: ${JSON.stringify(s)} ${logs.join(' | ')}`),
    new Promise((resolve) => (timer = setTimeout(() => resolve(`not listening within 20 s: ${logs.join(' | ')}`), 20_000))),
  ]);
  clearTimeout(timer);
  window.cap[name] = { box, url: listening, logs, closed };
  return `${name}: ${listening} in ${Math.round(performance.now() - t0)} ms`;
};

export default async function ({ page, step, assert, root, browserName }) {
  const esbuild = await import('esbuild');
  const { SCRIPT_MAGIC } = await import(pathToFileURL(path.join(root, 'src/kernel/loader.ts')).href);
  const built = await esbuild.build({ entryPoints: [path.join(root, 'tests/e2e/portal-csp-server.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' });
  const strictServer = SCRIPT_MAGIC + built.outputFiles[0].text;
  // An image of another origin: shown (CORP), never readable (no CORS); and a page of another site, with no
  // isolation (so that what it opens stays its), that opens a document of a box.
  const xorigin = http.createServer((req, res) => {
    if (req.url.startsWith('/x.png')) return res.writeHead(200, { 'Content-Type': 'image/png', 'Cross-Origin-Resource-Policy': 'cross-origin' }).end(png(40, 40, [255, 128, 0]));
    res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>elsewhere</title>');
  });
  await new Promise((resolve) => xorigin.listen(0, '127.0.0.1', resolve));
  const xoriginUrl = `http://127.0.0.1:${xorigin.address().port}`;
  const [pages, elsewhere] = [await serveEmbedders(root), await serveEmbedders(root)];
  // The demo's image (toolbox's httpd), from the page's origin or the frame's.
  const inFrame = (s) => ({ frame: `http://localhost:${s.port}/dist/frame.html`, rootfs: `http://localhost:${s.port}/demo/rootfs.h5img` });
  const onPage = { rootfs: '/demo/rootfs.h5img' };
  const files = { 'index.html': PAGE(xoriginUrl), 'quirks.html': QUIRKS, 'margin.html': MARGIN, 'style.css': '.green { left: 110px; background: #0a0; }', 'page.js': PAGE_JS, 'img.png': [...png(40, 40, [255, 0, 255])] };
  const context = await page.context().browser().newContext({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  const watch = (p) => {
    p.on('console', (msg) => msg.type() === 'error' && errors.push(/^Failed to load resource/.test(msg.text()) ? `${msg.text()} [${msg.location().url}]` : msg.text()));
    p.on('pageerror', (err) => errors.push(String(err)));
  };
  const open = async (url) => {
    const p = await context.newPage();
    watch(p);
    await p.goto(url);
    await p.evaluate(HELPERS);
    return p;
  };
  // With the downstream policy: `page` (this page's origin) and `framed` (a frame of localhost); without: `bare` and
  // `bare-framed`, the same on the other server's origins.
  const [q, q2] = [await open(pages.pageAt()), await open(elsewhere.pageAt())];
  const BOXES = {
    page: [q, onPage, { serviceWorkerUrl: '/dist/portal.sw.js', csp: DOWNSTREAM }],
    framed: [q, inFrame(pages), { csp: DOWNSTREAM }],
    bare: [q2, onPage, { serviceWorkerUrl: '/dist/portal.sw.js' }],
    'bare-framed': [q2, inFrame(elsewhere), {}],
  };
  const names = Object.keys(BOXES);
  const on = (name) => BOXES[name][0];
  const shot = (name, target, options = {}, points = COLOURS, boxes = { text: TEXT, input: INPUT }) =>
    on(name).evaluate((a) => window.shot(a), [name, target, options, Object.fromEntries(Object.entries(points).map(([k, [x, y]]) => [k, [x, y]])), boxes]);
  /** The colours a picture of the known page at the top has, at `scale`. */
  const colours = (r, scale = 1, what = '') => {
    for (const [k, [x, y, want]] of Object.entries(COLOURS)) assert.equal(r.colours[k], want, `${what} ${k} at ${x * scale},${y * scale}: ${JSON.stringify(r)}`);
  };
  const scaled = (s) => Object.fromEntries(Object.entries(COLOURS).map(([k, [x, y, c]]) => [k, [x * s, y * s, c]]));
  const logsOf = (name) => on(name).evaluate((name) => window.cap[name].logs, name);

  try {
    await step('portal capture: boxes with the downstream policy and without, on the page and in a frame, serve the known page', async () => {
      const started = [];
      for (const name of names) {
        const [p, options, portals] = BOXES[name];
        started.push(await p.evaluate(START, [name, options, portals, PORT, files, name === 'bare' ? { program: strictServer, port: STRICT_PORT, own: STRICT } : null]));
      }
      for (const line of started) console.log(`  ${line}`);
      assert.ok(started.every((line) => /: http:\/\/[^ ]+\/__portal__\/[a-z0-9]+\/8093\/ in \d+ ms$/.test(line)), started.join('\n'));
    });

    await step('portal capture: a port that no one previews: the known page at 1280 x 800, the image of another origin counted missing; the invisible iframe and its connection in the box gone afterwards', async () => {
      for (const name of names) {
        const before = (await logsOf(name)).filter((l) => /^\/_events: client went away/.test(l)).length;
        const r = await shot(name, PORT);
        console.log(`  ${name}: ${JSON.stringify({ ms: r.ms, bytes: r.bytes, size: r.size, missing: r.missing, dark: r.dark, error: r.error })}`);
        assert.equal(r.error, undefined, `${name}: ${r.error}`);
        assert.deepEqual([r.type, r.size, r.decoded, r.missing, r.left], ['image/png', [1280, 800], [1280, 800], 1, 0], `${name}: ${JSON.stringify(r)}`);
        colours(r, 1, name);
        assert.ok(r.dark.text > 100, `${name}: the text: ${JSON.stringify(r.dark)}`);
        // The connection the page kept to its server (its events) ends with the page.
        const t0 = performance.now();
        for (;;) {
          const gone = (await logsOf(name)).filter((l) => /^\/_events: client went away/.test(l)).length;
          if (gone > before) break;
          assert.ok(performance.now() - t0 < 10_000, `${name}: the page's connection still open 10 s after: ${(await logsOf(name)).slice(-5).join(' | ')}`);
          await q.waitForTimeout(100);
        }
      }
    });

    await step('portal capture: a whole page (fullPage), at scale 2, and as JPEG', async () => {
      for (const name of names) {
        const full = await shot(name, PORT, { fullPage: true }, { ...COLOURS, far: [30, 1520] }, {});
        assert.deepEqual([full.error, full.size, full.decoded, full.colours.far, full.colours.red], [undefined, [1280, 3000], [1280, 3000], '#880088', '#ff0000'], `${name}: ${JSON.stringify(full)}`);
        const two = await shot(name, PORT, { scale: 2 }, scaled(2), { text: TEXT.map((v) => v * 2) });
        assert.deepEqual([two.error, two.size, two.decoded], [undefined, [2560, 1600], [2560, 1600]], `${name}: ${JSON.stringify(two)}`);
        colours(two, 2, `${name} at scale 2`);
        const jpeg = await shot(name, PORT, { type: 'image/jpeg', quality: 0.8 }, {}, {});
        assert.deepEqual([jpeg.error, jpeg.type, jpeg.size, jpeg.decoded], [undefined, 'image/jpeg', [1280, 800], [1280, 800]], `${name}: ${JSON.stringify(jpeg)}`);
        console.log(`  ${name}: full page ${full.bytes} bytes in ${full.ms} ms, scale 2 ${two.bytes} bytes in ${two.ms} ms, JPEG ${jpeg.bytes} bytes`);
      }
    });

    await step('portal capture: an iframe of the page, as it is: what was typed into it and where it was scrolled to; its address without the prefix', async () => {
      // Two previews on each page, one above the other.
      const previewed = { ...COLOURS, page: [500, 300, '#ffffff'] };
      for (const [i, name] of names.entries()) {
        const id = `preview-${name}`;
        const top = (i % 2) * 400;
        await on(name).evaluate((a) => window.preview(a), [name, id, 600, 380, top]);
        const empty = await shot(name, id, {}, previewed);
        assert.deepEqual([empty.error, empty.size, empty.dark.input], [undefined, [600, 380], 0], `${name}: ${JSON.stringify(empty)}`);
        for (const [k, [, , want]] of Object.entries(previewed)) assert.equal(empty.colours[k], want, `${name} ${k}: ${JSON.stringify(empty)}`);
        // Typed as a user types, on the keyboard, into the input on the screen. Playwright's keyboard does not reach a
        // frame of another origin in Firefox (measured: a click focuses the frame, not the input; with the input
        // focused by the page, the keys still go nowhere; frameLocator() does not get into the frame either): there
        // the page types itself, through the browser's editing (execCommand insertText).
        if (browserName === 'firefox' && name.endsWith('framed')) await on(name).evaluate((a) => window.askPreview(a), [id, null, 'MMMMM']);
        else {
          await on(name).mouse.click(INPUT[0] + 20, top + INPUT[1] + 20);
          await on(name).keyboard.type('MMMMM');
        }
        const after = await on(name).evaluate((a) => window.askPreview(a), [id, null]);
        assert.deepEqual([after.value, after.active], ['MMMMM', 'inp'], `${name}: the typing did not reach the input: ${JSON.stringify(after)}`);
        const typed = await shot(name, id, {}, {});
        assert.ok(typed.dark.input > 50, `${name}: the typed text: ${JSON.stringify(typed)}`);
        const at = await on(name).evaluate((a) => window.askPreview(a), [id, 1400]);
        assert.deepEqual([at.y, at.path], [1400, '/'], name);
        const scrolled = await shot(name, id, {}, { far: [30, 120], top: [30, 30] }, {});
        assert.deepEqual([scrolled.error, scrolled.colours.far, scrolled.colours.top], [undefined, '#880088', '#ffffff'], `${name}: ${JSON.stringify(scrolled)}`);
        // Two captures of the one document at once, the second the longer one (the whole page at twice the size):
        // each its picture, and the document's fetch() its own again after.
        const [one, two] = await Promise.all([shot(name, id, {}, {}, {}), shot(name, id, { fullPage: true, scale: 2 }, {}, {})]);
        // The image of another origin is on the whole page, not in the viewport where it is scrolled to.
        assert.deepEqual([one.error, two.error, one.size, two.size[0], one.missing, two.missing], [undefined, undefined, [600, 380], 1200, scrolled.missing, 1], `${name}: ${JSON.stringify([one, two])}`);
        assert.equal((await on(name).evaluate((a) => window.askPreview(a), [id, null])).fetch, true, `${name}: the document's fetch() after two captures at once`);
        console.log(`  ${name} (${i}): typed ${typed.dark.input} dark pixels in the input; scrolled to ${at.y} at ${at.path}; two at once in ${one.ms} and ${two.ms} ms`);
      }
    });

    await step("portal capture: a preview that shows nothing is refused with the reason, a narrow one is drawn as narrow as it is; this page's styles do not resize the invisible iframe; a page in quirks mode is drawn as its viewport, one that scrolled itself where it is", async () => {
      // Previews as an embedder's layout may leave them: not displayed; no content box (all padding); one pixel wide.
      const states = { gone: 'display:none;width:600px;height:380px', boxless: 'position:absolute;left:0;top:0;width:0;height:0;padding:10px;border:0', narrow: 'position:absolute;left:0;top:0;width:1px;height:380px;border:0' };
      for (const name of names) {
        const p = on(name);
        const id = (state) => `odd-${state}-${name}`;
        await p.evaluate(
          ([name, frames]) =>
            Promise.all(
              frames.map(
                ([id, css]) =>
                  new Promise((resolve) => {
                    const f = document.createElement('iframe');
                    f.id = id;
                    f.style.cssText = css;
                    f.onload = () => resolve();
                    f.src = window.cap[name].url;
                    document.body.append(f);
                  }),
              ),
            ),
          [name, Object.entries(states).map(([state, css]) => [id(state), css])],
        );
        const gone = await shot(name, id('gone'), {}, {}, {});
        assert.match(gone.error ?? '', /^EINVAL EINVAL: capturePortal\(\): the iframe shows nothing to capture: it is 0 x 0 CSS pixels \(not displayed, or collapsed\)/, `${name}: ${JSON.stringify(gone)}`);
        // The embedder sees a box of 20 x 20 (the padding); the document in it has no viewport, and says so.
        for (const options of [{}, { fullPage: true }]) {
          const boxless = await shot(name, id('boxless'), options, {}, {});
          assert.match(boxless.error ?? '', /^EINVAL EINVAL: capturePortal\(\): the document has no viewport to draw \(0 x 0 CSS pixels\)/, `${name} ${JSON.stringify(options)}: ${JSON.stringify(boxless)}`);
        }
        // As it shows its page: one pixel of it. The whole page is as wide as its content makes it.
        const narrow = await shot(name, id('narrow'), {}, {}, {});
        assert.deepEqual([narrow.error, narrow.size, narrow.decoded], [undefined, [1, 380], [1, 380]], `${name}: ${JSON.stringify(narrow)}`);
        const whole = await shot(name, id('narrow'), { fullPage: true }, {}, {});
        assert.ok(whole.error === undefined && whole.size[0] > 300 && whole.size[1] >= 3000, `${name}: ${JSON.stringify(whole)}`);
        await p.evaluate((ids) => ids.forEach((i) => document.getElementById(i).remove()), Object.keys(states).map(id));

        // A style sheet of the embedding page for its iframes (as resets and themes have): the invisible iframe keeps
        // the size asked for, also one larger than this page's viewport (1280 x 800). (Not for the previews of the
        // other steps, which have an id: they stay as they are.)
        await p.evaluate(() => {
          const style = document.createElement('style');
          style.id = 'odd-styles';
          style.textContent = 'iframe { max-width: 100%; } iframe:not([id]) { min-height: 900px; width: 300px !important; display: none; }';
          document.head.append(style);
        });
        try {
          const wide = await shot(name, PORT, { width: 1600, height: 700 }, {}, {});
          assert.deepEqual([wide.error, wide.size, wide.decoded, wide.left], [undefined, [1600, 700], [1600, 700], 0], `${name}: ${JSON.stringify(wide)}`);
        } finally {
          await p.evaluate(() => document.getElementById('odd-styles').remove());
        }

        // Quirks mode: the viewport, not the document's height; the whole page when asked.
        const quirks = await shot(name, PORT, { path: '/quirks.html' }, { bar: [20, 700], page: [700, 500] }, {});
        assert.deepEqual([quirks.error, quirks.size, quirks.decoded, quirks.colours], [undefined, [1280, 800], [1280, 800], { bar: '#008800', page: '#ffffff' }], `${name}: ${JSON.stringify(quirks)}`);
        const quirksWhole = await shot(name, PORT, { path: '/quirks.html', fullPage: true }, { bar: [20, 2900] }, {});
        assert.deepEqual([quirksWhole.error, quirksWhole.size, quirksWhole.colours.bar], [undefined, [1280, 3000], '#008800'], `${name}: ${JSON.stringify(quirksWhole)}`);
        // A page that scrolled itself while loading (to the element its address names): the viewport there.
        const anchored = await shot(name, PORT, { path: '/#far' }, { far: [30, 20], top: [30, 300] }, {});
        assert.deepEqual([anchored.error, anchored.size, anchored.colours], [undefined, [1280, 800], { far: '#880088', top: '#ffffff' }], `${name}: ${JSON.stringify(anchored)}`);
        // Body top margin: kept inside <html>'s BFC, not shifted up to y=0.
        const margined = await shot(name, PORT, { path: '/margin.html', width: 200, height: 120 }, { margin: [50, 12], bar: [50, 44], below: [50, 80] }, {});
        assert.deepEqual([margined.error, margined.size, margined.colours], [undefined, [200, 120], { margin: '#ffffff', bar: '#ff0000', below: '#ffffff' }], `${name}: ${JSON.stringify(margined)}`);
        console.log(`  ${name}: not displayed and without a viewport refused; 1 px wide drawn as ${narrow.size.join(' x ')}, its whole page ${whole.size.join(' x ')}; 1600 x 700 under the page's iframe styles; quirks mode ${quirks.size.join(' x ')}`);
      }
    });

    await step('portal capture: the same once the service workers were stopped and started again (Chromium)', async () => {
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
      const portals = () => [...versions.values()].filter((v) => v.status === 'activated' && new URL(v.scriptURL).pathname === '/dist/portal.sw.js');
      const until = async (what, test) => {
        for (const deadline = performance.now() + 5000; !test(); await q.waitForTimeout(50)) {
          if (performance.now() > deadline) throw new Error(`${what} within 5 s: ${JSON.stringify(portals().map((v) => [v.scriptURL, v.runningStatus]))}`);
        }
      };
      await until('the four portal service workers known', () => new Set(portals().map((v) => new URL(v.scriptURL).origin)).size === 4);
      await cdp.send('ServiceWorker.stopAllWorkers');
      await until('every portal service worker stopped', () => portals().every((v) => v.runningStatus === 'stopped'));
      for (const name of names) {
        const r = await shot(name, `preview-${name}`, {}, { far: [30, 120] }, {});
        assert.deepEqual([r.error, r.size, r.colours.far], [undefined, [600, 380], '#880088'], `${name}: ${JSON.stringify(r)}`);
      }
      console.log(`  started again: ${portals().map((v) => `${new URL(v.scriptURL).origin} ${v.runningStatus}`).join(', ')}`);
      await cdp.detach();
    });

    await step('portal capture: a policy that keeps the drawing out is refused with EACCES, naming what it misses (the embedder\'s, the box server\'s own)', async () => {
      const refused = await q.evaluate(
        async ([port, csp]) => {
          const { page } = window.cap;
          const said = (p) => p.then(() => 'captured', (err) => `${err.code} ${err.message}`);
          const out = [];
          for (const policy of [csp.replace("img-src 'self' data: blob:", "img-src 'self'"), `${csp}; script-src 'none'`]) {
            await page.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js', csp: policy });
            out.push(await said(page.box.capturePortal(port)));
          }
          await page.box.enablePortals({ serviceWorkerUrl: '/dist/portal.sw.js', csp });
          out.push(await said(page.box.capturePortal(port)));
          return out;
        },
        [PORT, DOWNSTREAM],
      );
      assert.deepEqual(refused, [
        "EACCES EACCES: capturePortal(): the portals' Content-Security-Policy (enablePortals({ csp })) keeps the capture out: its img-src must allow data:",
        "EACCES EACCES: capturePortal(): the portals' Content-Security-Policy (enablePortals({ csp })) keeps the capture out: its script-src must allow 'self'",
        'captured',
      ]);
      // The box's server says "img-src 'self'" itself: the document finds it out.
      const own = await shot('bare', STRICT_PORT, { path: '/strict' }, {}, {});
      console.log(`  the box server's own policy: ${own.error}`);
      assert.match(own.error ?? '', /^EACCES EACCES: capturePortal\(\): the document's Content-Security-Policy refuses data: images, through which the capture is drawn: its "img-src" must allow data:$/);
    });

    await step('portal capture: a window that posts a document directly gets no picture (the embedding page itself; a page of another site that opened it)', async () => {
      // The embedding page posts its preview what the worker would, with ports of its own, then captures it the
      // proper way: a document that took them would have answered by the time it answers that one.
      const direct = await q.evaluate(async () => {
        const win = document.getElementById('preview-page').contentWindow;
        const heard = [];
        const mark = 'f'.repeat(32);
        const settings = { fullPage: false, scale: 1, type: 'image/png', delayMs: 0 };
        win.postMessage({ type: 'h5box-portal-capture-mark', mark }, location.origin);
        for (const message of [{ type: 'h5box-portal-capture-query', mark }, { type: 'capture', settings }, { type: 'h5box-portal-capture', box: window.cap.page.box.id, port: 0, mark, settings }]) {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = (e) => heard.push(e.data?.type ?? String(e.data));
          win.postMessage(message, location.origin, [port2]);
        }
        const proper = await window.cap.page.box.capturePortal(document.getElementById('preview-page')).then((r) => r.blob.type, (err) => err.code);
        return { heard, proper };
      });
      assert.deepEqual(direct, { heard: [], proper: 'image/png' });
      // A page of another site opens a document of a box (no isolation, so it keeps the window), and posts it the same.
      const other = await context.newPage();
      watch(other);
      await other.goto(`${xoriginUrl}/`);
      const url = await q2.evaluate(() => window.cap.bare.url);
      const opened = await other.evaluate(async (url) => {
        const win = window.open(url);
        const mark = 'e'.repeat(32);
        const heard = [];
        const confirmed = new Promise((resolve) => addEventListener('message', (e) => e.data?.type === 'h5box-portal-capture-marked' && e.data.mark === mark && resolve(true)));
        // Until its document is there: it confirms the mark (only a mark), and nothing else.
        for (let i = 0; i < 100 && heard.length === 0; i++) {
          const settings = { fullPage: false, scale: 1, type: 'image/png', delayMs: 0 };
          for (const message of [{ type: 'h5box-portal-capture-query', mark }, { type: 'capture', settings }]) {
            const { port1, port2 } = new MessageChannel();
            port1.onmessage = (e) => heard.push(e.data?.type ?? String(e.data));
            win.postMessage(message, '*', [port2]);
          }
          win.postMessage({ type: 'h5box-portal-capture-mark', mark }, '*');
          if (await Promise.race([confirmed, new Promise((resolve) => setTimeout(() => resolve(false), 200))])) break;
        }
        // As long again as a capture of the page takes: nothing comes.
        await new Promise((resolve) => setTimeout(resolve, 2000));
        const path = (() => {
          try {
            return win.location.pathname;
          } catch (e) {
            return e.name;
          }
        })();
        win.close();
        return { heard, confirmed: await Promise.race([confirmed, false]), path };
      }, url);
      console.log(`  a page of another site that opened ${url}: ${JSON.stringify(opened)}`);
      assert.deepEqual([opened.heard, opened.confirmed], [[], true]);
      await other.close();
    });

    await step('portal capture: the servers stop by their ports and their portals go; nothing unexpected in the console', async () => {
      for (const name of names) {
        const ports = name === 'bare' ? [PORT, STRICT_PORT] : [PORT];
        const r = await on(name).evaluate(
          async ([name, ports]) => {
            const { box, closed } = window.cap[name];
            const ended = [];
            for (const port of ports) ended.push((await box.stopPortal(port)).length);
            return { ended, closed };
          },
          [name, ports],
        );
        assert.ok(r.ended.every((n) => n >= 1) && ports.every((p) => r.closed.includes(p)), `${name}: ${JSON.stringify(r)}`);
      }
      const x = xoriginUrl.replace(/[.]/g, '\\.');
      // WebKit writes the address of a fetch it refused as "http: /<host>/…".
      const xw = x.replace('http://', 'http:(//| /)');
      const expected = [
        // The image of another origin: refused by the downstream policy (img-src, and connect-src for the capture's
        // fetch), and not readable without it (CORS).
        new RegExp(`^(Loading the image|Connecting to) '${x}/x\\.png' violates the following Content Security Policy directive: "(img-src|connect-src) [^"]*"\\. The action has been blocked\\.$`),
        new RegExp(`^Fetch API cannot load ${x}/x\\.png\\. Refused to connect because it violates the document's Content Security Policy\\.$`),
        new RegExp(`^(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked the loading of a resource \\((img-src|connect-src)\\) at ${x}/x\\.png `),
        new RegExp(`^Refused to (load|connect to) ${x}/x\\.png because it does not appear in the (img-src|connect-src) directive of the Content Security Policy\\.`),
        new RegExp(`^Access to fetch at '${x}/x\\.png' from origin '[^']+' has been blocked by CORS policy: `),
        new RegExp(`^Failed to load resource: net::ERR_FAILED \\[${x}/x\\.png\\]$`),
        new RegExp(`^(\\[JavaScript Error: ")?Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ${x}/x\\.png\\. `),
        new RegExp(`^(Origin http://[^ ]+ is not allowed by Access-Control-Allow-Origin\\. Status code: 200|Fetch API cannot load ${xw}/x\\.png due to access control checks\\.)$`),
        new RegExp(`^Failed to load resource: Origin http://[^ ]+ is not allowed by Access-Control-Allow-Origin\\. Status code: 200 \\[${x}/x\\.png\\]$`),
        // The box server's "img-src 'self'": the data: image the document tries before it draws.
        new RegExp(`^(Loading the image 'data:image/svg\\+xml,[^']*' violates the following Content Security Policy directive: "img-src 'self'"|(\\[JavaScript Error: ")?Content-Security-Policy: The page’s settings blocked the loading of a resource \\(img-src\\) at data:image/svg\\+xml|Refused to load data:image/svg\\+xml,\\S* because it does not appear in the img-src directive)`),
      ];
      assert.deepEqual(errors.filter((e) => !expected.some((x) => x.test(e))), []);
    });
  } finally {
    for (const p of [q, q2]) {
      await p
        .evaluate(async () => {
          for (const { box } of Object.values(window.cap ?? {})) await box.shutdown();
        })
        .catch(() => {});
    }
    await context.close();
    await Promise.all([pages.close(), elsewhere.close(), new Promise((resolve) => xorigin.close(resolve))]);
  }
}
