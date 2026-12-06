// Web windows (docs/desktop.md 网页窗口) in an empty embedding page (../embedders.mjs), in the page and in a frame on
// another origin, with an image of busybox, bash and foot. What a web window shows is a page of the box's own server (a
// Link entry to http://localhost:<port>/…), through the Portal. Without a web window no new script loads; who lets the
// box's pages open (in a frame they do, in the page only what attach()'s web.links lets), other addresses not, and what
// the page reaches; a web window and foot's raised in turn (the display's stack and the element at the point agree; the
// page is not loaded again, minimized and restored neither); the keyboard handed over between foot and a web window's
// input both ways; its frame by a real mouse; drags across iframes; pages that focus themselves while the user types in
// the embedder's own input; the desktop's taskbar and icon, the frame's buttons, "starting"; then the numbers.
// Playwright's Firefox can neither evaluate in nor send input into a cross-origin frame: there the page's messages to
// the top page, the page's pixels and box.display's calls stand in, and the rest is skipped with the reason.
// Clicks before keys: clickIn(). Time limits by performance.now().
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn, pointerReaches, pressesReach } from '../frame-focus.mjs';
import { installFakeSerial } from '../serial-fake.mjs';

const PROGRAMS = ['busybox', 'bash', 'foot'];
const NEEDS = ['foot.wasm', 'foot-data.tar.gz', 'foot.desktop', 'busybox.wasm', 'bash.wasm'];
/** The page web windows show (tests/e2e/webwin-content.html), served by the box's own web server (toolbox httpd) on PORT. */
const CONTENT = 'tests/e2e/webwin-content.html';
const PORT = 8123;
const GREEN = [0, 0xaa, 0];

/** In the page: boot() with the step's image, a fixed container, and what the pages in web windows say (window.said). */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.said = [];
  addEventListener('message', (e) => e.data?.webwin && window.said.push({ ...e.data, at: performance.now() }));
  window.g = {
    boot: (options = {}) => boot({ rootfs: `/${image}`, ...options }),
    container(w, h) {
      let d = document.getElementById('screen');
      if (!d) {
        d = document.createElement('div');
        d.id = 'screen';
        document.body.append(d);
      }
      d.style.cssText = `position: fixed; left: 0; top: 0; width: ${w}px; height: ${h}px`;
      return d;
    },
  };
}

/** In the document the screen is in: its web windows' elements, the element at points, the scripts it loaded. */
function look(points = []) {
  const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
  const root = host?.shadowRoot;
  if (!root) return null;
  const at = (x, y) => {
    const e = root.elementFromPoint(x, y);
    return e ? `${e.tagName.toLowerCase()}${e.className ? `.${e.className}` : ''}` : null;
  };
  const rect = (e) => {
    const r = e.getBoundingClientRect();
    return [r.left, r.top, r.width, r.height];
  };
  return {
    frames: [...root.querySelectorAll('.web iframe')].map((f) => ({ sandbox: f.getAttribute('sandbox'), credentialless: f.hasAttribute('credentialless'), allow: f.getAttribute('allow'), referrer: f.referrerPolicy, tab: f.tabIndex, src: f.src, rect: rect(f) })),
    frameRects: [...root.querySelectorAll('.frame')].map((f) => ({ window: f.dataset.window, rect: rect(f) })),
    off: root.querySelectorAll('.web.off').length,
    at: points.map(([x, y]) => at(x, y)),
    active: root.activeElement ? `${root.activeElement.tagName.toLowerCase()}.${root.activeElement.className}` : null,
    tasks: [...root.querySelectorAll('.panel .tasks button')].map((b) => ({ text: b.textContent, src: b.querySelector('img')?.src.slice(0, 22) ?? null, pressed: b.getAttribute('aria-pressed'), busy: b.getAttribute('aria-busy'), starting: b.classList.contains('starting') })),
    icons: [...root.querySelectorAll('.desk .icon')].map((b) => { const r = b.getBoundingClientRect(); return { name: b.textContent, starting: b.classList.contains('starting'), x: r.left + r.width / 2, y: r.top + r.height / 2 }; }),
    frameButtons: [...root.querySelectorAll('.frame')].map((f) => ({ window: f.dataset.window, ...Object.fromEntries([...f.querySelectorAll('button')].map((b) => { const r = b.getBoundingClientRect(); return [b.className, [r.left + r.width / 2, r.top + r.height / 2]]; })) })),
    times: host.h5boxWebWindows ?? null,
    scripts: performance.getEntriesByType('resource').map((e) => e.name.split('/').pop()).filter((n) => /^(webwin|screen|shell|desktop)\.js$/.test(n)),
  };
}

export default async function ({ page, step: run, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = NEEDS.filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('web windows', `demo/apps has no ${missing.join(', ')}`);
    return;
  }
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'foot', { appsDir: apps, programs: PROGRAMS });
  const html = fs.readFileSync(path.join(root, CONTENT), 'utf8');
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const pageOrigin = `http://127.0.0.1:${pages.port}`;
  const frameOrigin = `http://localhost:${pages.port}`;
  const opened = [];
  const numbers = [];
  // Each step's browser contexts closed once it ends: a page left open with its boxes and web windows' pages holds the
  // browser's resources, and later steps' pages then fail to load (net::ERR_INSUFFICIENT_RESOURCES, Chromium).
  const step = async (name, fn) => {
    try {
      await run(name, fn);
    } finally {
      for (const c of opened.splice(0)) await c.close().catch(() => {});
    }
  };
  /** A page of its own context; `serial`: with the tests' Web Serial (../serial-fake.mjs). */
  const open = async (options = { viewport: { width: 1000, height: 700 } }, serial = false) => {
    const context = await browser.newContext(options);
    opened.push(context);
    if (serial) await installFakeSerial(context);
    const p = await context.newPage();
    // Errors of the step's own pages (run.mjs hears only its page's).
    p.on('pageerror', (e) => console.log(`    page error: ${e}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  /** The document the screen is in: the page, or its frame on another origin (none where Playwright cannot reach it). */
  const screenOf = (p, frame) => (frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p);
  const state = (p, frame, points) => screenOf(p, frame).evaluate(look, points);
  const said = (p) => p.evaluate(() => window.said);
  /** `test`'s first truthy answer, within `ms`. */
  const until = async (p, what, test, ms = 15000) => {
    let s;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(30)) {
      s = await test();
      if (s) return s;
    }
    throw new Error(`${what}: ${JSON.stringify(await said(p))}`);
  };
  const ran = (p, id, ms) => until(p, `the page ${id} ran`, async () => (await said(p)).find((m) => m.webwin === id && m.ran), ms).catch(() => null);
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const call = (p, fn, ...args) => p.evaluate(([fn, args]) => window.box.display[fn](...args), [fn, args]);
  /** What launch(id) answers: 'opened', or the error's code and message. */
  const code = (p, id) => p.evaluate((id) => window.box.display.launch(id).then(() => 'opened', (e) => `${e.code} ${e.message}`), id);
  /** attach() with `options`, and web.links: `links` 'all' (each opens), 'none' (none does), or none given. */
  const attach = (p, options, links) =>
    p.evaluate(
      ([options, links]) => window.box.display.attach(window.g.container(1000, 700), links ? { ...options, web: { links: () => links === 'all' } } : options),
      [options, links],
    );
  /** boot(), enable(), attach(): in this page, or in a frame on another origin (that may use `allow`). */
  const start = async (p, frame, options, links, allow) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, movable, image, allow]) => {
        const container = window.g.container(1000, 700);
        const frame = url && (allow ? { url, allow, ...(movable ? {} : { parent: container }) } : movable ? url : { url, parent: container });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable();
      },
      [frame ? frameUrl : null, movable, IMAGE, allow],
    );
    // Every press of the mouse into the frame waits for the frame to have the pointer there (pointerReaches()).
    if (frame && browserName !== 'firefox') pressesReach(p, () => screenOf(p, frame));
    await attach(p, options, links);
  };
  /** The box's web server on PORT with the page, through the Portal (box.enablePortals()). */
  const serve = (p, frame) =>
    p.evaluate(
      async ([frame, port, html]) => {
        const box = window.box;
        await box.enablePortals(frame ? {} : { serviceWorkerUrl: '/dist/portal.sw.js' });
        await box.writeFile('/srv/www/index.html', html);
        window.server = box.run('/bin/toolbox', ['httpd', '-p', String(port), '/srv/www']);
        for (let i = 0; i < 200 && !(await box.fetch(port, { path: '/index.html' }).then((r) => r.status === 200, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
      },
      [frame, PORT, html],
    );
  /** A Link entry `id`.desktop (in `dir`) to the box's page that says it is `id` (or to `url`), named `name`. */
  const link = (p, id, { name = id, url = `http://localhost:${PORT}/index.html?id=${id}`, dir = '/usr/share/applications', keys = '' } = {}) =>
    p.evaluate(([file, text]) => window.box.writeFile(file, text), [`${dir}/${id}.desktop`, `[Desktop Entry]\nType=Link\nName=${name}\nURL=${url}\n${keys}`]);
  /** The page's pixel at (x, y) (CSS pixels), R G B. */
  const pixel = async (p, x, y) =>
    p.evaluate(
      async ([png, x, y]) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
        g.drawImage(bitmap, 0, 0);
        return Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3));
      },
      [(await p.screenshot()).toString('base64'), x, y],
    );
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 24);
  /** The launch of Link `id` as a web window: its window, and when its page said it ran (ms after the call, both in the top page). */
  const launchWeb = async (p, id, says, ms) => {
    const t0 = await p.evaluate(() => performance.now());
    const wid = await call(p, 'launch', `${id}.desktop`);
    const w = (await windows(p)).find((x) => x.id === wid);
    const r = says ? await ran(p, says, ms) : null;
    return { w, ms: r ? Math.round(r.at - t0) : null };
  };

  /** foot running `cat > /tmp/typed`, its window placed at (20, 60). */
  const foot = async (p) => {
    await p.evaluate(() => {
      window.footed = window.box.run('/usr/bin/foot', ['--', '/bin/sh', '-c', 'cat > /tmp/typed']);
    });
    const w = await until(p, "foot's window", async () => (await windows(p)).find((x) => x.appId === 'foot'), 30000);
    await call(p, 'update', w.id, { x: 20, y: 60 });
    return w.id;
  };

  /** A web window and foot's raised in turn, the page loaded once; the keyboard handed over between them. */
  const stack = async (p, frame, label) => {
    const reach = !(frame && browserName === 'firefox');
    const footId = await foot(p);
    await link(p, `${label}-w`, { name: 'Web' });
    const { w } = await launchWeb(p, `${label}-w`, `${label}-w`);
    await call(p, 'update', w.id, { x: 500, y: 300, width: 400, height: 300 });
    const overlap = [600, 400];
    const webOnly = [850, 550];
    const footOnly = [100, 120];
    // The web window is on top, with the keyboard; foot under it.
    let ws = await windows(p);
    assert.deepEqual(ws.map((x) => [x.kind ?? 'wayland', x.focused]), [['wayland', false], ['web', true]]);
    if (reach) {
      const s = await until(p, 'the web window over foot', async () => {
        const x = await state(p, frame, [overlap]);
        return ['iframe', 'div.web'].includes(x?.at[0]) && x;
      });
      assert.equal(s.off, 0, 'the iframe of the web window with the keyboard takes pointer events');
    } else assert.ok(near(await pixel(p, ...overlap), GREEN), 'the web window over foot (pixels)');
    // foot raised (by the embedder): its canvas at the point; the web window's iframe takes no pointer events (its element is at the point).
    await call(p, 'update', footId, { focused: true });
    ws = await windows(p);
    assert.deepEqual(ws.map((x) => [x.id, x.focused]), [[w.id, false], [footId, true]]);
    if (reach) {
      const s = await until(p, 'foot over the web window', async () => {
        const x = await state(p, frame, [overlap, webOnly]);
        return x?.at[0] === 'canvas' && x;
      });
      assert.deepEqual([s.at[1], s.off], ['div.web off', 1]);
    } else {
      await until(p, 'foot over the web window (pixels)', async () => !near(await pixel(p, ...overlap), GREEN));
    }
    // Minimized and restored: the same document (it said it ran once).
    await call(p, 'update', w.id, { state: 'minimized' });
    await call(p, 'update', w.id, { focused: true });
    await call(p, 'update', footId, { focused: true });
    assert.equal((await said(p)).filter((m) => m.webwin === `${label}-w` && m.ran).length, 1, 'loaded once');
    if (!reach) {
      skip(`web windows (${label}): the keyboard between foot and a web window`, "Playwright's Firefox delivers no input into a cross-origin iframe");
      await call(p, 'close', w.id);
      await call(p, 'close', footId);
      return;
    }
    // Keys: foot, then the web window's input (a click on it raises it and gives the iframe the keyboard), then foot again;
    // each once the page shows what the display says (its layouts come after the calls).
    // (In a frame on another origin Chromium routes a click and keys by what its browser process holds, which follows the
    // frame's document a frame later than its DOM. The step waits for that: a new frame drawn after the iframe stopped
    // taking pointer events, the page's blur once the screen took the keyboard back. A person is slower.)
    const settled = () => screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const screenHas = () => until(p, 'the screen has the keyboard', async () => /^(div\.screen|textarea\.ime)$/.test((await state(p, frame)).active ?? ''));
    const keys = async () => (await said(p)).filter((m) => m.webwin === `${label}-w` && m.key).map((m) => m.key);
    await until(p, 'the page has foot over the web window', async () => (await state(p, frame)).off === 1);
    await settled();
    await clickIn(p, ...footOnly);
    await screenHas();
    await p.keyboard.type('one');
    await p.keyboard.press('Enter');
    const n = (await said(p)).length;
    // foot has the keyboard: the web window's iframe takes no pointer events (the page's layout comes after the click).
    await until(p, 'the iframe takes no pointer events', async () => (await state(p, frame)).off === 1);
    await settled();
    // The press on the web window is the user's input, which the screen's own handler does not get (an agent's waits after it):
    // the display hears of it once the user has been quiet.
    const operator = async () => (await p.evaluate(() => window.box.display.operator())).who;
    await until(p, 'the user has been quiet', async () => (await operator()) !== 'user');
    await clickIn(p, ...webOnly);
    await until(p, "the press on the web window is the user's", async () => (await operator()) === 'user');
    await until(p, 'the page in it has the keyboard', async () => (await said(p)).slice(n).some((m) => m.webwin === `${label}-w` && m.focus));
    ws = await windows(p);
    assert.deepEqual(ws.map((x) => [x.id, x.focused]), [[footId, false], [w.id, true]], 'the click on the web window raised it');
    await p.keyboard.type('two');
    await until(p, 'the keys in the page', async () => (await keys()).length >= 3);
    const m0 = (await said(p)).length;
    await clickIn(p, ...footOnly);
    await screenHas();
    await until(p, 'the page lost the keyboard', async () => (await said(p)).slice(m0).some((m) => m.webwin === `${label}-w` && m.blur));
    await p.keyboard.type('three');
    await p.keyboard.press('Enter');
    const typed = await until(p, 'what foot got', async () => {
      const t = await p.evaluate(() => window.box.readFile('/tmp/typed', 'utf-8').catch(() => ''));
      return t.includes('three') && t;
    });
    assert.equal(typed, 'one\nthree\n', `foot got its keys only (the page got ${JSON.stringify(await keys())})`);
    assert.deepEqual(await keys(), ['t', 'w', 'o'], 'the web window got its keys only');
    ws = await windows(p);
    assert.deepEqual(ws.map((x) => [x.id, x.focused]), [[w.id, false], [footId, true]]);
    // The panel's button gives the web window the keyboard again: the screen takes it at the click, the iframe once the
    // display's layout says the web window has it (outside the click).
    const button = await screenOf(p, frame).evaluate(() => {
      const b = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelectorAll('.panel .tasks button')[1];
      const r = b.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    });
    const m = (await said(p)).length;
    await clickIn(p, ...button);
    await until(p, 'the page in it has the keyboard again', async () => (await said(p)).slice(m).some((x) => x.webwin === `${label}-w` && x.focus));
    // A key after it: in the page. (In a frame Chromium routes keys by the frame its browser process holds focused, which
    // follows an iframe focused outside a click later than the iframe says it has the focus: a person's key comes later.)
    if (!frame) {
      await p.keyboard.type('z');
      await until(p, 'the key in the page', async () => (await said(p)).slice(m).some((x) => x.webwin === `${label}-w` && x.key === 'z'));
    }
    assert.equal((await said(p)).filter((x) => x.webwin === `${label}-w` && x.ran).length, 1, 'loaded once, raised five times');
    await frames(p, frame, w.id, footId);
    await call(p, 'close', w.id);
    await call(p, 'close', footId);
  };

  /**
   * The web window's frame by a real mouse: its title bar dragged over foot, its right border, a double click on it, its
   * maximize button twice; then a click on foot raises foot (nothing of those presses is left behind).
   */
  const frames = async (p, frame, webId, footId) => {
    const geo = async (id) => (await windows(p)).find((x) => x.id === id);
    const pageHas = (test, what) => until(p, what, async () => test(await state(p, frame)));
    // A press lands on what the page has at that point once it is drawn: in a frame, Chromium hit-tests the frame's
    // iframes as of a frame before. Here: no iframe at the point, then two frames drawn.
    const settled = () => screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const on = async (point, what) => {
      await until(p, `${what}: no iframe at ${point}`, async () => !/^(iframe|div\.web)/.test((await state(p, frame, [point])).at[0] ?? 'iframe'));
      await settled();
    };
    const drag = async (from, to, what, steps = 5) => {
      await on(from, what);
      await p.mouse.move(...from);
      await p.mouse.down();
      await p.mouse.move(...to, { steps });
      await p.mouse.up();
    };
    await call(p, 'update', webId, { focused: true });
    let g = await geo(webId);
    // The title bar is the 30 pixels above the geometry: dragged by (-140, -35), over foot.
    await drag([g.x + 200, g.y - 15], [g.x + 60, g.y - 50], 'its title bar');
    const h = await until(p, 'the web window dragged', async () => {
      const x = await geo(webId);
      return x.x === g.x - 140 && x;
    });
    assert.deepEqual([h.y, h.focused, (await windows(p)).at(-1).id], [g.y - 35, true, webId]);
    // Its right border (5 pixels right of the geometry): 60 wider.
    await drag([h.x + h.width + 2, h.y + 100], [h.x + h.width + 62, h.y + 100], 'its right border');
    g = await until(p, 'the web window resized', async () => {
      const x = await geo(webId);
      return x.width === h.width + 60 && x;
    });
    // A double click on the title bar: maximized; again (its title bar now at the top): back.
    await on([g.x + 200, g.y - 15], 'its title bar');
    await p.mouse.dblclick(g.x + 200, g.y - 15);
    await until(p, 'maximized by a double click', async () => (await geo(webId)).state === 'maximized');
    await on([400, 15], 'its title bar at the top');
    await p.mouse.dblclick(400, 15);
    await until(p, 'back by a double click', async () => (await geo(webId)).state === 'normal');
    // The maximize button, then the same button (restore): where the page has it, drawn.
    const button = async (where) => {
      const b = (await pageHas((s) => s.frameButtons.find((f) => f.window === String(webId) && f.maximize[0] > 0 && where(f.maximize[1])), 'its frame')).maximize;
      await settled();
      return b;
    };
    await p.mouse.click(...(await button((y) => y > 30)));
    await until(p, 'maximized by its button', async () => (await geo(webId)).state === 'maximized');
    await p.mouse.click(...(await button((y) => y < 30)));
    await until(p, 'restored by its button', async () => (await geo(webId)).state === 'normal');
    // Nothing left behind: a click on foot raises it, and foot stays where it is.
    const f0 = await geo(footId);
    await button((y) => y > 30);
    await on([f0.x + 60, f0.y + 60], 'foot');
    await p.mouse.click(f0.x + 60, f0.y + 60);
    await until(p, 'foot raised by a click', async () => (await windows(p)).at(-1).id === footId);
    assert.deepEqual([(await geo(footId)).x, (await geo(footId)).y], [f0.x, f0.y], 'foot not moved by the click');
  };

  /**
   * Drags by a real mouse across web windows' iframes, each in 20 moves 16 ms apart (a person's pace): foot's title bar
   * across a web window; a web window's right border, then its bottom-left corner, into its own iframe; a web window's
   * title bar across another web window. Each window ends where the pointer took it; nothing is held after the release
   * (operator().holding); a move after it moves nothing. The moves the screen's element got go in the numbers.
   */
  const drags = async (p, frame, label) => {
    const footId = await foot(p);
    await link(p, `${label}-d1`, { name: 'D1' });
    await link(p, `${label}-d2`, { name: 'D2' });
    const w1 = (await launchWeb(p, `${label}-d1`, `${label}-d1`)).w.id;
    const w2 = (await launchWeb(p, `${label}-d2`, `${label}-d2`)).w.id;
    const place = async () => {
      await call(p, 'update', footId, { x: 20, y: 60, width: 400, height: 250 });
      await call(p, 'update', w2, { x: 520, y: 60, width: 300, height: 150 });
      await call(p, 'update', w1, { x: 500, y: 300, width: 400, height: 300, focused: true });
    };
    const geo = async (id) => {
      const w = (await windows(p)).find((x) => x.id === id);
      return [w.x, w.y, w.width, w.height];
    };
    const settled = () => screenOf(p, frame).evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    // The moves with a button down that the screen's element gets.
    const count = () =>
      screenOf(p, frame).evaluate(() => {
        const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.screen');
        const c = { moves: 0 };
        const on = (e) => e.buttons && c.moves++;
        root.addEventListener('pointermove', on, true);
        window.counted = () => (root.removeEventListener('pointermove', on, true), c.moves);
      });
    const results = [];
    const drag = async (what, id, from, by, change) => {
      await place();
      await until(p, `${what}: no iframe at ${from}`, async () => !/^(iframe|div\.web)/.test((await state(p, frame, [from])).at[0] ?? 'iframe'));
      await settled();
      const before = await geo(id);
      const want = change(before);
      await count();
      await p.mouse.move(...from);
      await p.mouse.down();
      for (let i = 1; i <= 20; i++) {
        await p.mouse.move(from[0] + (by[0] * i) / 20, from[1] + (by[1] * i) / 20);
        await p.waitForTimeout(16);
      }
      await p.mouse.up();
      const after = await until(p, `${what}: where the pointer took it`, async () => {
        const g = await geo(id);
        return g.join() === want.join() && g;
      }, 2000).catch(() => geo(id));
      const moves = await screenOf(p, frame).evaluate(() => window.counted());
      const { holding } = await p.evaluate(() => window.box.display.operator());
      // With no button down, over no window.
      await p.mouse.move(960, 40, { steps: 4 });
      await p.waitForTimeout(150);
      const later = await geo(id);
      results.push({ what, moves, after, want, holding, moved: later.join() !== after.join() });
      // Whatever was left held, let go (a click where there is no window) before the next.
      await p.mouse.click(960, 40);
    };
    const f = [20, 60];
    await drag("foot's title bar across a web window", footId, [f[0] + 100, f[1] - 15], [500, 350], (b) => [b[0] + 500, b[1] + 350, b[2], b[3]]);
    await drag("a web window's right border into its iframe", w1, [902, 450], [-200, 0], (b) => [b[0], b[1], b[2] - 200, b[3]]);
    await drag("a web window's bottom-left corner into its iframe", w1, [498, 602], [150, -100], (b) => [b[0] + 150, b[1], b[2] - 150, b[3] - 100]);
    await drag("a web window's title bar across another", w2, [620, 45], [50, 350], (b) => [b[0] + 50, b[1] + 350, b[2], b[3]]);
    const line = `${label} (${browserName}): drags across iframes, moves the screen got of 20: ${results.map((r) => `${r.moves}${r.after.join() === r.want.join() && !r.holding && !r.moved ? '' : ` (ended at ${r.after.join(', ')} for ${r.want.join(', ')}${r.holding ? ', held after' : ''}${r.moved ? ', moved after' : ''})`}`).join(', ')}`;
    console.log(`    ${line}`);
    numbers.push(line);
    for (const r of results) assert.deepEqual([r.after, r.holding, r.moved], [r.want, false, false], `${r.what}: where it ended, held after the release, moved after it`);
    for (const id of [w1, w2, footId]) await call(p, 'close', id);
  };

  /**
   * The keyboard in the embedder's own input (not on the screen), focused before the display is attached, while web
   * windows open whose pages take the keyboard themselves: focus() as they load and 500 ms after (one the agent's tool
   * launches, one the embedder's launch() without a source), and an input with autofocus (the agent's). The user types
   * into the input meanwhile, a key every 40 ms: the focus stays there, and each key goes there (in a frame, Chromium:
   * at most one a page, the key at the instant it took the keyboard, docs/desktop.md). Then with the user idle, a page
   * that focuses itself: the next keys go to the input. Then the keyboard into the screen (the panel's button) and back
   * to the input, and the same with typing. Then the user clicks the topmost web window: one click gives its page the
   * keyboard, and a key goes there. Where the keys went goes in the numbers. `late` (ms, a frame): the timers of no delay
   * that the screen's document sets as the panel's button is pressed run that late (as on a busy machine: the screen's
   * re-take after its press, the web windows' checks), after the user went back to the input.
   */
  const embedderTyping = async (p, frame, label, late = 0) => {
    await p.evaluate(() => {
      const input = Object.assign(document.createElement('input'), { id: 'mine' });
      input.style.cssText = 'position: fixed; left: 10px; top: 715px; width: 300px';
      document.body.append(input);
    });
    await p.mouse.click(100, 725);
    await until(p, 'the input has the keyboard', () => p.evaluate(() => document.activeElement?.id === 'mine'));
    await start(p, frame, {}, frame ? undefined : 'all');
    await serve(p, frame);
    await p.evaluate(async () => {
      window.agent = await import('/dist/agent.js');
      window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
    });
    await p.evaluate((html) => window.box.writeFile('/srv/www/auto.html', html.replace('<input id="i">', '<input id="i" autofocus>')), html);
    const ids = { agent: `${label}-ka`, embedder: `${label}-ke`, autofocus: `${label}-kf`, idle: `${label}-ki`, panel: `${label}-kp` };
    const page = (id, query = '&refocus=500') => link(p, id, { url: `http://localhost:${PORT}/index.html?id=${id}${query}` });
    await page(ids.agent);
    await page(ids.embedder);
    await link(p, ids.autofocus, { url: `http://localhost:${PORT}/auto.html?id=${ids.autofocus}&focus=none` });
    await page(ids.idle, '&focus=none&refocus=300');
    await page(ids.panel, '&focus=none&refocus=300');
    const reach = !(frame && browserName === 'firefox');
    // The keys the screen's element gets (where Playwright reaches its document).
    if (reach)
      await screenOf(p, frame).evaluate(() => {
        const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.screen');
        window.screenKeys = 0;
        root.addEventListener('keydown', () => window.screenKeys++, true);
      });
    const tool = (name, args) => p.evaluate(([n, a]) => window.agent.runTool(window.kit, n, a), [name, args]);
    const told = (id, what) => until(p, `${id}: ${what}`, async () => (await said(p)).some((m) => m.webwin === id && m[what]));
    const keysOf = async (id) => (await said(p)).filter((m) => m.webwin === id && m.key).map((m) => m.key);
    const input = () => p.evaluate(() => document.getElementById('mine').value);
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'mine', 'the input has the keyboard after attach()');
    /** Types a key every 40 ms while `during` runs; what was typed. */
    const typing = async (during) => {
      let stop = false;
      let typed = '';
      const keys = (async () => {
        for (let i = 0; !stop; i++) {
          const ch = 'abcdefghijklmnopqrstuvwxyz'[i % 26];
          await p.keyboard.type(ch);
          typed += ch;
          await p.waitForTimeout(40);
        }
      })();
      try {
        await during();
      } finally {
        stop = true;
        await keys;
      }
      return typed;
    };
    const typed = await typing(async () => {
      await tool('desktop_manage', { action: 'launch', app: `${ids.agent}.desktop`, timeout_ms: 30000 });
      await told(ids.agent, 'refocused');
      await call(p, 'launch', `${ids.embedder}.desktop`);
      await told(ids.embedder, 'refocused');
      await tool('desktop_manage', { action: 'launch', app: `${ids.autofocus}.desktop`, timeout_ms: 30000 });
      await told(ids.autofocus, 'ran');
      await p.waitForTimeout(600);
    });
    await p.waitForTimeout(200);
    const value = await input();
    const active = await p.evaluate(() => document.activeElement?.id || document.activeElement?.localName);
    const pages = {};
    for (const k of ['agent', 'embedder', 'autofocus']) pages[k] = (await keysOf(ids[k])).join('');
    const screen = reach ? await screenOf(p, frame).evaluate(() => window.screenKeys) : null;
    const line = `${label} (${browserName}): ${typed.length} keys typed into the embedder's input while three pages that focus themselves opened: ${value.length} in the input, ${screen ?? 'unreachable'} on the screen, in the pages ${JSON.stringify(pages)}; the focus then on ${active}`;
    console.log(`    ${line}`);
    numbers.push(line);
    assert.equal(active, 'mine', `the focus left in the embedder's input (${line})`);
    // In Chromium (frame, or page where DIP isolates the portal's document) a key at the instant a page takes the keyboard
    // reaches it: the page gives it back a task later.
    const leaked = browserName === 'chromium' ? Object.values(pages).reduce((n, k) => n + k.length, 0) : 0;
    assert.ok(Object.values(pages).every((k) => k.length <= (browserName === 'chromium' ? 1 : 0)), `no key in the pages (${line})`);
    assert.equal(value.length + leaked, typed.length, `every other key in the input (${line})`);
    // Idle: a page focuses itself, then the user types.
    await call(p, 'launch', `${ids.idle}.desktop`);
    await told(ids.idle, 'refocused');
    await p.waitForTimeout(100);
    await p.keyboard.type('xyz');
    await until(p, 'the keys after the idle page in the input', async () => (await input()).endsWith('xyz'), 5000).catch(() => {});
    assert.deepEqual([(await input()).endsWith('xyz'), await keysOf(ids.idle)], [true, []], `idle: the keys went to the input (it has ${JSON.stringify(await input())})`);
    if (!reach) {
      skip(`web windows (${label}): the panel's button and a click into a web window after typing in the embedder's input`, "Playwright's Firefox delivers no input into a cross-origin iframe");
      for (const w of await windows(p)) await call(p, 'close', w.id);
      return;
    }
    // The keyboard into the screen and back: a press on the panel's first button (the screen takes the keyboard), then on
    // the input again; the user types while the agent's page focuses itself: each key goes to the input.
    const button = await screenOf(p, frame).evaluate(() => {
      const r = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.panel .tasks button').getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    });
    if (late)
      await screenOf(p, frame).evaluate((ms) => {
        const set = window.setTimeout;
        let until = 0;
        window.setTimeout = (f, d, ...a) => set(f, !d && performance.now() < until ? ms : d, ...a);
        addEventListener('pointerdown', () => (until = performance.now() + 50), { capture: true, once: true });
      }, late);
    await clickIn(p, ...button);
    await until(p, 'the screen has the keyboard', async () => (await p.evaluate(() => document.activeElement?.id)) !== 'mine');
    await p.mouse.click(100, 725);
    await until(p, 'the input has the keyboard again', () => p.evaluate(() => document.activeElement?.id === 'mine'));
    const start2 = await input();
    const screen2 = await screenOf(p, frame).evaluate(() => window.screenKeys);
    const typed2 = await typing(async () => {
      await tool('desktop_manage', { action: 'launch', app: `${ids.panel}.desktop`, timeout_ms: 30000 });
      await told(ids.panel, 'refocused');
      await p.waitForTimeout(300);
    });
    const panel = (await keysOf(ids.panel)).join('');
    // In Chromium (frame, or page where DIP isolates the portal's document) the key at the instant of a handoff: into the
    // page as above, or onto the screen where its re-take after the press ran after the user went back to the input.
    const onScreen = (await screenOf(p, frame).evaluate(() => window.screenKeys)) - screen2;
    const got = `the page got ${JSON.stringify(panel)}, the screen ${onScreen}`;
    assert.ok(panel.length + onScreen <= (browserName === 'chromium' ? 1 : 0), `after the screen had the keyboard: no key in the page (${got})`);
    assert.equal((await input()).length - start2.length + panel.length + onScreen, typed2.length, `after the screen had the keyboard: every other key in the input (${got})`);
    // The user clicks the topmost web window: its page has the keyboard after one click, and the next key goes there.
    const w = (await windows(p)).at(-1);
    const id = Object.values(ids).find((x) => w.url.includes(`id=${x}`));
    const m = (await said(p)).length;
    const before = await input();
    await clickIn(p, w.x + w.width / 2, w.y + w.height / 2);
    await until(p, 'its page has the keyboard after one click', async () => (await said(p)).slice(m).some((x) => x.webwin === id && (x.press || x.focus)), 5000);
    await p.keyboard.type('q');
    await until(p, 'the key in its page', async () => (await said(p)).slice(m).some((x) => x.webwin === id && x.key === 'q'));
    assert.equal(await input(), before, 'not in the input');
    for (const w of await windows(p)) await call(p, 'close', w.id);
  };

  /**
   * The keyboard is in the screen (a frame), the user presses it again and goes to the embedder's input before the screen's
   * document gets to the press: its main thread is busy for `busy` ms from the moment before the press, so that the press,
   * the blur of the window and the embedder's word of the click all wait there and are handled together, the press first
   * (docs/desktop.md 键盘交接). The keys typed meanwhile go to the input (the browser's), and once the screen's document is
   * free, the keyboard is where the user last acted: the input's. A press that the screen's document does handle at once,
   * after the click into the input (the click first, its word late), is the last: the keyboard stays on the screen.
   * Where the browser sends the second press while the first waits (Chromium's compositor does: its page is another process)
   * the order is the test's; elsewhere the clicks come one after the other and the first half is as trivial as it looks.
   */
  const busyScreen = async (p, frame, label, busy = 400) => {
    await p.evaluate(() => {
      const input = Object.assign(document.createElement('input'), { id: 'mine' });
      input.style.cssText = 'position: fixed; left: 10px; top: 715px; width: 300px';
      document.body.append(input);
    });
    await start(p, frame, {});
    const screen = screenOf(p, frame);
    await screen.evaluate(() => {
      const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.screen');
      window.screenKeys = 0;
      root.addEventListener('keydown', () => window.screenKeys++, true);
    });
    const active = () => p.evaluate(() => document.activeElement?.id || document.activeElement?.localName);
    const input = () => p.evaluate(() => document.getElementById('mine').value);
    const typing = async (text) => {
      for (const ch of text) {
        await p.keyboard.type(ch);
        await p.waitForTimeout(30);
      }
    };
    // The keyboard in the screen: one click, the iframe has it.
    await clickIn(p, 500, 300);
    await until(p, 'the screen has the keyboard', async () => (await active()) === 'iframe');
    await p.waitForTimeout(300);
    await p.keyboard.type('s');
    await until(p, 'the key on the screen', async () => (await screen.evaluate(() => window.screenKeys)) === 1);
    // Busy from now, the press made while it lasts, the click into the input 40 ms after it.
    await pointerReaches(p, screen, 500, 300);
    await screen.evaluate((ms) => void setTimeout(() => { for (const end = performance.now() + ms; performance.now() < end; ); }, 0), busy);
    await p.waitForTimeout(30);
    p.mouse.blind = true;
    const t0 = performance.now();
    const press = p.mouse.click(500, 300);
    await p.waitForTimeout(40);
    await p.mouse.click(100, 725);
    const clicked = Math.round(performance.now() - t0);
    p.mouse.blind = false;
    await typing('abc');
    await press;
    const held = Math.round(performance.now() - t0);
    await p.waitForTimeout(500);
    const got = { input: await input(), screen: await screen.evaluate(() => window.screenKeys), active: await active() };
    const line = `${label} (${browserName}): the screen's document busy ${busy} ms from before a press on it, the click into the embedder's input done at ${clicked} ms and the press at ${held}: after 'abc', ${JSON.stringify(got)}`;
    console.log(`    ${line}`);
    numbers.push(line);
    assert.deepEqual([got.input, got.screen, got.active], ['abc', 1, 'mine'], `the keys went to the input, the focus stayed there (${line})`);
    // And the next key too (the keyboard was not taken after the fact).
    await p.keyboard.type('d');
    await p.waitForTimeout(100);
    assert.deepEqual([await input(), await screen.evaluate(() => window.screenKeys)], ['abcd', 1], 'the next key goes to the input too');
    // The user then presses the screen once more, as soon as it is free: it has the keyboard, and the key goes there.
    await clickIn(p, 500, 300);
    await until(p, 'the screen has the keyboard again', async () => (await active()) === 'iframe');
    await p.keyboard.type('t');
    await until(p, 'the key on the screen again', async () => (await screen.evaluate(() => window.screenKeys)) === 2);
    assert.equal(await input(), 'abcd', 'not in the input');
    // The other way: the click into the input first, the press on the screen right after it, handled at once: the screen's.
    await p.mouse.click(100, 725);
    await until(p, 'the input has the keyboard', async () => (await active()) === 'mine');
    await clickIn(p, 500, 300);
    await until(p, 'the screen has the keyboard once more', async () => (await active()) === 'iframe');
    await p.waitForTimeout(100);
    await p.keyboard.type('u');
    await until(p, 'the key on the screen once more', async () => (await screen.evaluate(() => window.screenKeys)) === 3);
    assert.equal(await input(), 'abcd', 'not in the input either');
    // The same busy document, the other order: the click into the input first (while it is busy), the press on the screen 40 ms
    // after it: the press is the user's last, the screen has the keyboard once its document is free.
    await p.mouse.click(100, 725);
    await until(p, 'the input has the keyboard once more', async () => (await active()) === 'mine');
    await pointerReaches(p, screen, 500, 300);
    await screen.evaluate((ms) => void setTimeout(() => { for (const end = performance.now() + ms; performance.now() < end; ); }, 0), busy);
    await p.waitForTimeout(30);
    p.mouse.blind = true;
    await p.mouse.click(100, 725);
    await p.waitForTimeout(40);
    await p.mouse.click(500, 300);
    p.mouse.blind = false;
    await p.waitForTimeout(200);
    await typing('vwx');
    await p.waitForTimeout(200);
    const last = { input: await input(), screen: await screen.evaluate(() => window.screenKeys), active: await active() };
    const lastLine = `${label} (${browserName}): the same, the click into the input first and the press on the screen 40 ms after it: ${JSON.stringify(last)}`;
    console.log(`    ${lastLine}`);
    numbers.push(lastLine);
    assert.deepEqual([last.input, last.screen, last.active], ['abcd', 6, 'iframe'], `the keys went to the screen, the press being the last (${lastLine})`);
  };

  /**
   * The keyboard is in the screen, with no web window; a page of the box takes it (the screen gives it back to itself), and
   * the user goes to the embedder's other input before the screen's document makes its checks of that (the timers of no delay
   * it sets in the 2 seconds after are `late` ms late, as on a busy machine). The late check finds the keyboard on the
   * embedder's page and tells it a page took it there, which it did not: the embedder then takes the focus into the frame for a
   * theft for 500 ms and gives it back. The user presses the screen after that check: the keyboard is the screen's.
   */
  const lateCheck = async (p, frame, label, late = 700) => {
    await p.evaluate(() => {
      for (const [id, top] of [['mine', 715], ['more', 740]]) {
        const input = Object.assign(document.createElement('input'), { id });
        input.style.cssText = `position: fixed; left: 10px; top: ${top}px; width: 300px`;
        document.body.append(input);
      }
    });
    await start(p, frame, {}, frame ? undefined : 'all');
    await serve(p, frame);
    const screen = screenOf(p, frame);
    const id = `${label}-lc`;
    await link(p, id, { url: `http://localhost:${PORT}/index.html?id=${id}&focus=none&refocus=300` });
    const active = () => p.evaluate(() => document.activeElement?.id || document.activeElement?.localName);
    await clickIn(p, 950, 100);
    await until(p, 'the screen has the keyboard', async () => (await active()) === 'iframe');
    await p.waitForTimeout(300);
    await screen.evaluate((ms) => {
      const set = window.setTimeout;
      const until = performance.now() + 3000;
      window.setTimeout = (f, d, ...a) => set(f, !d && performance.now() < until ? ms : d, ...a);
    }, late);
    await call(p, 'launch', `${id}.desktop`);
    await until(p, 'the page took the keyboard', async () => (await said(p)).some((m) => m.webwin === id && m.refocused), 20000);
    const t0 = performance.now();
    await p.mouse.click(100, 750);
    await until(p, 'the other input has the keyboard', async () => (await active()) === 'more');
    await p.waitForTimeout(Math.max(0, late + 100 - (performance.now() - t0)));
    // A place on the screen that no window is on.
    const ws = await windows(p);
    const [x, y] = [[950, 100], [50, 100], [500, 500], [950, 500]].find(([x, y]) => !ws.some((w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height));
    await p.mouse.click(x, y);
    await until(p, 'the screen has the keyboard again', async () => (await active()) === 'iframe');
    await p.waitForTimeout(300);
    const got = { active: await active(), more: await p.evaluate(() => document.getElementById('more').value) };
    await p.keyboard.type('k');
    await p.waitForTimeout(100);
    got.after = { active: await active(), more: await p.evaluate(() => document.getElementById('more').value) };
    const line = `${label} (${browserName}): the screen had the keyboard, a page took it, the user went to another input, the screen's checks ${late} ms late, then pressed the screen: ${JSON.stringify(got)}`;
    console.log(`    ${line}`);
    numbers.push(line);
    assert.deepEqual([got.active, got.more, got.after.active, got.after.more], ['iframe', '', 'iframe', ''], `the press on the screen kept the keyboard (${line})`);
    for (const w of await windows(p)) await call(p, 'close', w.id);
  };

  /**
   * The serial bar over a frame's screen (box.serial.request(), docs/serial.md) while a web window's page has the
   * keyboard: the bar takes it; the page focusing itself then gets it not (no key), the bar keeps it; answered, the bar
   * gives it back to the web window's page (a key goes there). Then the bar again, the user goes to the embedder's input,
   * and the page focuses itself: the keyboard stays in the input (the frame tells the embedder that a page took it).
   */
  const serialBar = async (p, label) => {
    await p.evaluate(() => {
      const input = Object.assign(document.createElement('input'), { id: 'mine' });
      input.style.cssText = 'position: fixed; left: 10px; top: 715px; width: 300px';
      document.body.append(input);
    });
    await start(p, true, {}, undefined, ['serial']);
    await serve(p, true);
    const id = `${label}-sb`;
    await link(p, id, { url: `http://localhost:${PORT}/index.html?id=${id}&focus=none` });
    await call(p, 'launch', `${id}.desktop`);
    const ran = await until(p, 'the page ran', async () => (await said(p)).find((m) => m.webwin === id && m.ran), 20000);
    const w = await until(p, 'its window', async () => (await windows(p)).find((x) => x.appId !== 'foot' && x.width > 0));
    const web = () => p.frames().find((f) => f.url().includes(`id=${id}`));
    const has = async () => (await said(p)).filter((m) => m.webwin === id && (m.focus || m.blur)).pop()?.focus === true;
    const keysIn = async () => (await said(p)).filter((m) => m.webwin === id && m.key).map((m) => m.key).join('');
    /** Where the keyboard is: the embedder's element (id, or tag), and in the frame: a bar's button (its text), the screen, a web window's iframe. */
    const where = async () => ({
      page: await p.evaluate(() => document.activeElement?.id || document.activeElement?.localName),
      frame: await screenOf(p, true).evaluate(() => {
        if (!document.hasFocus()) return null;
        const at = document.activeElement;
        if (at?.closest('[role="alertdialog"]')) return at.textContent;
        return at?.shadowRoot?.activeElement?.localName ?? at?.localName;
      }),
    });
    const stays = async (what, want) => {
      let last;
      await until(p, what, async () => ((last = await where()), last.page === want.page && last.frame === want.frame)).catch((err) => {
        throw new Error(`${err.message}: the keyboard is at ${JSON.stringify(last)}`);
      });
      await p.waitForTimeout(300);
      assert.deepEqual(await where(), want, `${what}, and it stays there`);
    };
    const BAR = { page: 'iframe', frame: 'Choose a device…' };
    const ask = () =>
      p.evaluate(() => {
        window.asked = window.box.serial.request().then(() => 'port', (e) => String(e));
      });
    // The keyboard in the web window's page (a click on it).
    await clickIn(p, w.x + w.width / 2, w.y + w.height / 2);
    await until(p, 'the page has the keyboard', has);
    await stays('the keyboard in the web window', { page: 'iframe', frame: 'iframe' });
    // The bar takes it; the page focuses itself: no key there, the bar keeps it.
    await ask();
    await stays('the keyboard on the bar', BAR);
    await web().evaluate(() => document.getElementById('i').focus());
    await stays('the keyboard on the bar after the page focused itself', BAR);
    await p.keyboard.press('x');
    await p.waitForTimeout(200);
    const stolen = await keysIn();
    // Answered (Cancel): back in the web window's page.
    await p.keyboard.press('Tab');
    await p.keyboard.press('Enter');
    assert.match(await until(p, 'answered', () => p.evaluate(() => window.asked)), /NotFoundError/);
    await until(p, 'the page has the keyboard again', has);
    await stays('the keyboard back in the web window', { page: 'iframe', frame: 'iframe' });
    await p.keyboard.press('k');
    await until(p, 'the key in the page', async () => (await keysIn()).endsWith('k'), 3000).catch(() => {});
    const back = await keysIn();
    // The bar again; the user goes to the embedder's input; the page focuses itself: the input keeps the keyboard.
    await ask();
    await stays('the keyboard on the bar again', BAR);
    await p.mouse.click(100, 725);
    await stays("the keyboard in the embedder's input", { page: 'mine', frame: null });
    await web().evaluate(() => document.getElementById('i').focus());
    await stays("the keyboard in the embedder's input after the page focused itself", { page: 'mine', frame: null });
    await p.keyboard.type('yz');
    await p.waitForTimeout(200);
    const got = { stolen, back, after: await keysIn(), input: await p.evaluate(() => document.getElementById('mine').value) };
    const line = `${label} (${browserName}): the serial bar over a web window (its page ${ran.parentAccess}): ${JSON.stringify(got)}`;
    console.log(`    ${line}`);
    numbers.push(line);
    assert.deepEqual(got, { stolen: '', back: 'k', after: 'k', input: 'yz' }, `the bar kept the keyboard, gave it back to the page, the input kept it (${line})`);
  };

  /**
   * The user types into foot without a pause long enough to end their quiet time (a key every 40 ms) while the agent's
   * tools start three programs: one launched (an entry's foot, which writes what it gets as it gets it), one run (a job's
   * foot, the same), a web window. Each opens under foot, without the keyboard, and the tools say so; foot gets every
   * key, they none. Once the user is quiet, the agent raises its foot and types into it.
   */
  const agentWhileTyping = async (p, frame, label) => {
    const raw = (file) => `stty -icanon -echo; exec cat > ${file}`;
    await p.evaluate(async (exec) => {
      window.agent = await import('/dist/agent.js');
      window.kit = new window.agent.AgentToolkit(window.box, { desktop: true });
      await window.box.writeFile('/usr/share/applications/agent-foot.desktop', `[Desktop Entry]\nType=Application\nName=Agent foot\nExec=foot -- /bin/sh -c "${exec}"\n`);
    }, raw('/tmp/agent-typed'));
    assert.equal((await p.evaluate(() => window.box.exec('command -v stty'))).exitCode, 0, 'stty in the image');
    await link(p, `${label}-ag`, { name: 'Agent web' });
    const tool = (name, args) => p.evaluate(([n, a]) => window.agent.runTool(window.kit, n, a), [name, args]);
    const footId = await foot(p);
    const read = (file) => p.evaluate((f) => window.box.readFile(f, 'utf-8').catch(() => null), file);
    const keysOf = async (id) => (await said(p)).filter((m) => m.webwin === id && m.key).map((m) => m.key);
    await until(p, "foot's window on the page", async () => (await state(p, frame, [[100, 120]]))?.at[0] === 'canvas');
    await clickIn(p, 100, 120);
    await until(p, 'the screen has the keyboard', async () => /^(div\.screen|textarea\.ime)$/.test((await state(p, frame)).active ?? ''));
    let stop = false;
    let typed = '';
    let replies = [];
    const typing = (async () => {
      for (let i = 0; !stop; i++) {
        const ch = 'abcdefghijklmnopqrstuvwxyz'[i % 26];
        await p.keyboard.type(ch);
        typed += ch;
        await p.waitForTimeout(40);
      }
    })();
    try {
      await until(p, 'the display heard the user', async () => (await p.evaluate(() => window.box.display.operator())).who === 'user');
      const launched = await tool('desktop_manage', { action: 'launch', app: 'agent-foot.desktop', timeout_ms: 30000 });
      const job = await tool('desktop_manage', { action: 'run', command: `foot -- /bin/sh -c '${raw('/tmp/run-typed')}'`, timeout_ms: 30000 });
      const web = await tool('desktop_manage', { action: 'launch', app: `${label}-ag.desktop`, timeout_ms: 30000 });
      replies = [launched, job, web];
      await ran(p, `${label}-ag`);
      // A while more: what the agent started is all there, and the user goes on typing.
      await p.waitForTimeout(600);
    } finally {
      stop = true;
      await typing;
    }
    await p.keyboard.press('Enter');
    const ws = await windows(p);
    const got = await until(p, 'what foot got', async () => {
      const t = await read('/tmp/typed');
      return t?.endsWith('\n') && t;
    }).catch(() => read('/tmp/typed'));
    assert.deepEqual([await read('/tmp/agent-typed'), await read('/tmp/run-typed'), await keysOf(`${label}-ag`)], ['', '', []], `the new windows got none (foot got ${JSON.stringify(got)})`);
    assert.equal(got, `${typed}\n`, `foot got every key, ${typed.length} of them`);
    assert.deepEqual([ws.at(-1).id, ws.at(-1).focused, ws.length, ws.filter((w) => w.focused).length], [footId, true, 4, 1], `foot on top with the keyboard: ${JSON.stringify(ws.map((w) => [w.id, w.title, w.focused]))}`);
    numbers.push(`${label} (${browserName}): ${typed.length} keys typed while the agent started three programs: all in foot`);
    for (const r of replies) {
      assert.equal(r.isError, false, r.content);
      assert.match(r.content, /\nIt does not have the keyboard: the user is using the desktop, so it opened under the window they are in/, r.content);
    }
    // The user stops: the agent raises its foot (activate) and types into it.
    await until(p, 'the user is quiet', async () => (await p.evaluate(() => window.box.display.operator())).who !== 'user', 10000);
    const mine = ws.find((w) => w.app === 'agent-foot.desktop');
    assert.ok(mine, 'the launched foot is the entry\'s');
    const activated = await tool('desktop_manage', { action: 'activate', window: mine.id });
    assert.equal(activated.isError, false, activated.content);
    const keys = await tool('desktop_input', { actions: [{ type: 'type', text: 'ok' }] });
    assert.equal(keys.isError, false, keys.content);
    await until(p, 'the agent typed into its foot', async () => (await read('/tmp/agent-typed')) === 'ok');
    for (const w of await windows(p)) await call(p, 'close', w.id);
  };

  /**
   * A web window without the default shell (shell: false: placed by update(), no frame) and with it at a fractional scale
   * (1.5: the page puts windows' elements at the output's corner and webwin.ts the iframe at its place): the iframe covers
   * the window's geometry (windows(): output pixels, over the scale), its frame around it; its page shows there and takes
   * a click and a key.
   */
  const placed = async (p, frame, label) => {
    const reach = !(frame && browserName === 'firefox');
    for (const [options, k] of [[{ shell: false }, 1], [{ scale: 1.5 }, 1.5]]) {
      await p.evaluate(() => window.box.display.detach());
      await attach(p, options, frame ? undefined : 'all');
      const id = `${label}-g${options.shell === false ? 'bare' : 'scaled'}`;
      await link(p, id, { name: 'G' });
      const { w } = await launchWeb(p, id, id);
      await call(p, 'update', w.id, { x: 150, y: 120, width: 450, height: 300 });
      const g = (await windows(p)).find((x) => x.id === w.id);
      const want = [g.x / k, g.y / k, g.width / k, g.height / k];
      assert.deepEqual(want, [100 * (1.5 / k), 80 * (1.5 / k), 300 * (1.5 / k), 200 * (1.5 / k)], `${JSON.stringify(options)}: the window's geometry`);
      const close = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 1);
      if (reach) {
        const s = await until(p, `${JSON.stringify(options)}: the iframe at the window's place`, async () => {
          const x = await state(p, frame);
          return close(x.frames[0]?.rect ?? [], want) && x;
        }).catch(async (err) => assert.fail(`${err.message}; the iframe: ${JSON.stringify((await state(p, frame)).frames.map((f) => f.rect))}, the window ${JSON.stringify(want)}`));
        const frameRect = s.frameRects.find((f) => f.window === String(w.id))?.rect ?? null;
        if (options.shell === false) assert.equal(frameRect, null, 'no frame without the shell');
        else assert.ok(frameRect && close(frameRect, [want[0] - 5, want[1] - 35, want[2] + 10, want[3] + 40]), `its frame (title 30, border 5) around it: ${JSON.stringify(frameRect)}`);
        numbers.push(`${label} (${browserName}) ${JSON.stringify(options)}: the iframe at ${s.frames[0].rect.map((v) => Math.round(v * 100) / 100).join(', ')} for ${want.join(', ')}`);
        // A click in it, then a key: its page's.
        const m = (await said(p)).length;
        await clickIn(p, want[0] + 40, want[1] + 100);
        // One click, right after the iframe moved to its place, gives its page the keyboard: the page gets the press, or
        // (in a frame Chromium routes it by what its browser process holds, a frame behind the frame's document) the
        // iframe's element in the screen's document does, which gives the iframe the keyboard; or the page had it already
        // (it focused itself as it loaded, WebKit) and keeps it. The next key goes to the page.
        await until(p, 'its page told of the click', async () => (await said(p)).slice(m).some((x) => x.webwin === id && (x.press || x.focus)), 2000).catch(() => {});
        await screenOf(p, frame)?.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))).catch(() => {});
        await p.keyboard.type('q');
        await until(p, 'the key in its page after one click', async () => (await said(p)).slice(m).some((x) => x.webwin === id && x.key === 'q')).catch(async (err) =>
          assert.fail(`${err.message}; at the click ${JSON.stringify(await screenOf(p, frame).evaluate(([x, y]) => {
            const r = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot;
            const e = r.elementFromPoint(x, y);
            return { at: e && `${e.localName}.${e.className}`, active: r.activeElement?.localName, top: document.activeElement?.localName, root: r.querySelector('.screen').className };
          }, [want[0] + 40, want[1] + 100]).catch(() => null))}`),
        );
      }
      // What shows (wherever the screen is): its page's green inside its corners (below the page's input box), not just
      // outside its left and right edges.
      const bottom = want[1] + want[3] - 3;
      await until(p, `${JSON.stringify(options)}: its page where the window is`, async () => near(await pixel(p, want[0] + 3, bottom), GREEN) && near(await pixel(p, want[0] + want[2] - 3, bottom), GREEN));
      assert.ok(!near(await pixel(p, want[0] - 3, bottom), GREEN) && !near(await pixel(p, want[0] + want[2] + 3, bottom), GREEN), 'not green outside it');
      await call(p, 'close', w.id);
    }
  };

  try {
    await step('web windows: none, no new script (webwin.js); launch() of a Link to a page of the box\'s without a page: EOPNOTSUPP', async () => {
      const p = await open();
      await p.evaluate(async () => {
        window.box = await window.g.boot();
        await window.box.display.enable();
      });
      await link(p, 'n');
      assert.match(await code(p, 'n.desktop'), /^EOPNOTSUPP .*needs the display on a page/);
      await attach(p, {});
      await foot(p);
      const s = await state(p, false);
      assert.deepEqual(s.scripts.sort(), ['screen.js', 'shell.js']);
      await p.evaluate(() => window.box.shutdown());
    });

    for (const frame of [false, true]) {
      const label = frame ? 'frame' : 'page';
      const reach = !(frame && browserName === 'firefox');
      const screenOrigin = frame ? frameOrigin : pageOrigin;
      await step(`web windows (${label}): the box's pages open ${frame ? 'by default' : "where attach()'s web.links lets them"}, through the Portal; no other address; what the page reaches`, async () => {
        const p = await open();
        await start(p, frame, {});
        await link(p, `${label}-a`, { name: 'A' });
        await link(p, 'outside', { url: 'http://192.0.2.1:8123/' });
        await link(p, 'tls', { url: `https://localhost:${PORT}/` });
        // Not a page of the box's own server: EOPNOTSUPP, whoever asks.
        assert.match(await code(p, 'outside.desktop'), /^EOPNOTSUPP .*pages of the box's own servers only/);
        assert.match(await code(p, 'tls.desktop'), /^EOPNOTSUPP .*pages of the box's own servers only/);
        if (frame) {
          // In a frame the box's pages open (a page of the box's is on the frame's origin, which is the box's): the Portal first.
          assert.match(await code(p, `${label}-a.desktop`), /^EOPNOTSUPP .*enablePortals/);
        } else {
          // In the page none opens unless attach()'s web.links lets it: its page would be on the embedder's origin.
          assert.match(await code(p, `${label}-a.desktop`), /^EACCES .*web: \{ links \}/);
          await serve(p, frame);
          assert.match(await code(p, `${label}-a.desktop`), /^EACCES .*web: \{ links \}/, 'with the Portal too');
          await p.evaluate(() => window.box.display.detach());
          await attach(p, {}, 'all');
        }
        if (frame) await serve(p, frame);
        const { w, ms } = await launchWeb(p, `${label}-a`, `${label}-a`);
        const r = await ran(p, `${label}-a`);
        assert.ok(r, "the box's page ran");
        assert.deepEqual([w.kind, w.app, w.url, w.title, w.pid, w.appId], ['web', `${label}-a.desktop`, `http://localhost:${PORT}/index.html?id=${label}-a`, 'A', 0, '']);
        numbers.push(`${label} (${browserName}): launch() to the box's page's first script ${ms} ms`);
        assert.equal(r.origin, screenOrigin, "the Portal's page is on the origin of the screen's document");
        // What the box's page reaches: the screen's document, but where one of them isolates itself (Chromium: the frame,
        // and on the page the Portal's page, both with DIP).
        const reaches = browserName === 'chromium' ? 'err:SecurityError' : 'ok:string';
        assert.equal(r.parentAccess, reaches, `the box's page and the screen's document (${label}, ${browserName})`);
        numbers.push(`${label} (${browserName}): the box's page reaches the screen's document: ${r.parentAccess}`);
        if (reach) {
          const s = await state(p, frame);
          assert.deepEqual(s.frames.map((f) => [f.sandbox, f.credentialless, f.allow, f.referrer, f.tab, f.src.startsWith(`${screenOrigin}/__portal__/`)]), [[null, false, null, 'no-referrer', -1, true]], "the Portal's own policy, no other");
          assert.deepEqual(s.scripts.filter((n) => n === 'webwin.js'), ['webwin.js'], 'webwin.js with the first web window');
        }
        // What web.links says goes, in a frame too.
        await p.evaluate(() => window.box.display.detach());
        await attach(p, {}, 'none');
        assert.match(await code(p, `${label}-a.desktop`), /^EACCES .*web\.links does not let it open/);
        await p.evaluate(async (port) => {
          const closed = new Promise((resolve) => window.box.onPortalClosed((x) => x === port && resolve(x)));
          await window.box.stopPortal(port);
          await closed;
        }, PORT);
        await p.evaluate(() => window.box.shutdown());
      });

      if (frame) {
        await step('web windows (frame): external form actions in a plain web window send zero requests; in-box forms submit normally', async () => {
          const extHits = [];
          const extSrv = http.createServer((req, res) => {
            extHits.push({ method: req.method, url: req.url });
            res.writeHead(200, { 'Content-Type': 'text/plain', 'Cross-Origin-Resource-Policy': 'cross-origin' });
            res.end('leaked');
          });
          await new Promise((resolve) => extSrv.listen(0, '127.0.0.1', resolve));
          const extOrigin = `http://127.0.0.1:${extSrv.address().port}`;
          try {
            const p = await open();
            await start(p, true, {});
            await serve(p, true);
            const formHtml = `<!doctype html><html><body>
              <form id="ext-post" action="${extOrigin}/ext-post" method="POST"><input name="k" value="v"><button id="b-ext-post">go</button></form>
              <form id="ext-get" action="${extOrigin}/ext-get" method="GET"><input name="k" value="v"><button id="b-ext-get">go</button></form>
              <form id="ext-blank" action="${extOrigin}/ext-blank" target="_blank" method="POST"><input name="k" value="v"><button id="b-ext-blank">go</button></form>
              <form id="ext-top" action="${extOrigin}/ext-top" target="_top" method="POST"><input name="k" value="v"><button id="b-ext-top">go</button></form>
              <form id="ext-parent" action="${extOrigin}/ext-parent" target="_parent" method="POST"><input name="k" value="v"><button id="b-ext-parent">go</button></form>
              <form id="react-like" action="/never" method="POST"><input name="v" value="ok"><button id="b-react-like">go</button></form>
              <form id="inbox-get" action="/index.html" method="GET"><input name="id" value="frame-form-inbox-ok"><button id="b-inbox-get">go</button></form>
              <script>
                const q = new URLSearchParams(location.search);
                const which = q.get('which');
                const hasAgent = !!document.querySelector('script[data-h5box-agent]');
                const f = document.getElementById(which);
                f.addEventListener('submit', (ev) => {
                  if (which === 'react-like') ev.preventDefault();
                  top.postMessage({ webwin: 'form-' + which, submitted: true, hasAgent }, '*');
                });
                top.postMessage({ webwin: 'form-' + which, ran: true, hasAgent }, '*');
                setTimeout(() => document.getElementById('b-' + which).click(), 50);
              </script>
            </body></html>`;
            await p.evaluate((doc) => window.box.writeFile('/srv/www/extform.html', doc), formHtml);

            for (const which of ['ext-post', 'ext-get', 'ext-blank', 'ext-top', 'ext-parent']) {
              const id = `wf-${which}`;
              await link(p, id, { url: `http://localhost:${PORT}/extform.html?which=${which}` });
              await until(p, `${id} listed`, async () => (await p.evaluate(() => window.box.display.apps())).some((a) => a.id === `${id}.desktop`));
              const { w } = await launchWeb(p, id, `form-${which}`);
              const sub = await until(p, `${id} submit fired`, async () => (await said(p)).find((m) => m.webwin === `form-${which}` && m.submitted));
              assert.equal(sub.hasAgent, false, `${id}: plain web window must not carry portal.agent.js`);
              await p.waitForTimeout(350);
              assert.deepEqual(extHits, [], `${id} (${browserName}): external form action must send zero requests`);
              await call(p, 'close', w.id);
            }

            for (const which of ['react-like', 'inbox-get']) {
              const id = `wf-${which}`;
              await link(p, id, { url: `http://localhost:${PORT}/extform.html?which=${which}` });
              await until(p, `${id} listed`, async () => (await p.evaluate(() => window.box.display.apps())).some((a) => a.id === `${id}.desktop`));
              const { w } = await launchWeb(p, id, `form-${which}`);
              const sub = await until(p, `${id} submit fired`, async () => (await said(p)).find((m) => m.webwin === `form-${which}` && m.submitted));
              assert.equal(sub.hasAgent, false, `${id}: plain web window must not carry portal.agent.js`);
              if (which === 'inbox-get') {
                const landed = await ran(p, 'frame-form-inbox-ok');
                assert.ok(landed, `in-box form submission landed on /index.html?id=frame-form-inbox-ok (${browserName})`);
              }
              await call(p, 'close', w.id);
            }
            assert.deepEqual(extHits, [], `${browserName}: external collector received zero requests across all form tests`);
            await p.evaluate(() => window.box.shutdown());
          } finally {
            await new Promise((resolve) => extSrv.close(resolve));
          }
        });
      }

      await step(`web windows (${label}): raised in turn with foot by z-index, the page not loaded again; the keyboard handed over both ways; its frame by the mouse`, async () => {
        const p = await open();
        await start(p, frame, {}, frame ? undefined : 'all');
        await serve(p, frame);
        await stack(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });

      await step(`web windows (${label}): drags across iframes by a real mouse end where the pointer took them, nothing held after`, async () => {
        if (!reach) {
          skip(`web windows (${label}): drags across iframes`, "Playwright's Firefox delivers no input into a cross-origin iframe");
          return;
        }
        const p = await open();
        await start(p, frame, {}, frame ? undefined : 'all');
        await serve(p, frame);
        await drags(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });

      await step(`web windows (${label}): pages that focus themselves while the user types in the embedder's own input get no key, the focus stays there`, async () => {
        const p = await open({ viewport: { width: 1000, height: 760 } });
        await embedderTyping(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });

      // The screen's 0 ms re-take after a press (Chromium: a blur already queued) once ran after the user went to the
      // embedder's input and kept the keyboard; the embedder then gave it back in the blur event itself (no effect there).
      if (frame && reach)
        await step(`web windows (${label}): with the screen's document late after the panel's press, a page that focuses itself still gets no key once the user is back in the embedder's input`, async () => {
          const p = await open({ viewport: { width: 1000, height: 760 } });
          await embedderTyping(p, frame, label, 300);
          await p.evaluate(() => window.box.shutdown());
        });

      // The press the screen's document handles after the user went to the embedder's input: the keyboard stays where the user last acted.
      if (frame && reach)
        await step(`web windows (${label}): the screen's document busy from before a press until the user went to the embedder's input: the keyboard stays there`, async () => {
          const p = await open({ viewport: { width: 1000, height: 760 } });
          await busyScreen(p, frame, label);
          await p.evaluate(() => window.box.shutdown());
        });

      if (frame && reach)
        await step(`web windows (${label}): the serial bar over a web window has the keyboard, its page focusing itself gets it not; answered, back in the page; with the user in the embedder's input, there`, async () => {
          const p = await open({ viewport: { width: 1000, height: 760 } }, true);
          await serialBar(p, label);
          await p.evaluate(() => window.box.shutdown());
        });

      // The checks of a page that took the keyboard from the screen, late after the user went to the embedder's other input.
      if (frame && reach)
        await step(`web windows (${label}): a page took the keyboard from the screen and the checks of it came after the user went to the embedder's other input: a press on the screen keeps the keyboard`, async () => {
          const p = await open({ viewport: { width: 1000, height: 760 } });
          await lateCheck(p, frame, label);
          await p.evaluate(() => window.box.shutdown());
        });

      await step(`web windows (${label}): what an agent starts while the user types in foot opens under it and gets no key; the agent's once they stop`, async () => {
        if (!reach) {
          skip(`web windows (${label}): an agent's programs while the user types`, "Playwright's Firefox delivers no input into a cross-origin iframe");
          return;
        }
        const p = await open();
        await start(p, frame, {}, frame ? undefined : 'all');
        await serve(p, frame);
        await agentWhileTyping(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });

      await step(`web windows (${label}): without the shell (shell: false) and at a fractional scale (1.5), the iframe where the window is`, async () => {
        const p = await open();
        await start(p, frame, {}, frame ? undefined : 'all');
        await serve(p, frame);
        await placed(p, frame, label);
        await p.evaluate(() => window.box.shutdown());
      });

      await step(`web windows (${label}): the desktop's taskbar and icon, "starting" while the page loads, the frame's buttons`, async () => {
        const p = await open();
        await start(p, frame, { desktop: { lang: 'zh-CN' } }, frame ? undefined : 'all');
        await serve(p, frame);
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#c0f"/></svg>';
        await p.evaluate(async (svg) => {
          await window.box.exec('mkdir -p /root/Desktop');
          await window.box.writeFile('/root/slow.svg', svg);
        }, svg);
        // A launcher on the desktop: its page's load waits 1.5 s more (slow=1); one window (SingleMainWindow).
        const id = '/root/Desktop/slow.desktop';
        await link(p, 'slow', { name: '慢', dir: '/root/Desktop', url: `http://localhost:${PORT}/index.html?id=${label}-slow&slow=1`, keys: 'Icon=/root/slow.svg\nSingleMainWindow=true\n' });
        await until(p, 'the launcher listed', async () => (await p.evaluate(() => window.box.display.apps())).some((a) => a.id === id && a.desktop && a.singleMainWindow));
        if (reach) await until(p, 'its icon on the desktop', async () => (await state(p, frame)).icons.some((i) => i.name === '慢'));
        const wid = await call(p, 'launch', id);
        // Placed right of the desktop's column of icons (10 + 90 + 10), and its border.
        assert.deepEqual([(await windows(p)).find((w) => w.id === wid).x, (await windows(p)).find((w) => w.id === wid).app], [115, id]);
        if (reach) {
          // Starting until its page loaded (1.5 s): the button busy; then its icon and name.
          const busy = await until(p, 'the button starting', async () => {
            const s = await state(p, frame);
            return s.tasks.find((t) => t.starting && t.busy === 'true') && s;
          });
          assert.ok(busy.icons.some((i) => i.name === '慢' && i.starting), 'on the desktop, starting');
          const s = await until(p, 'loaded', async () => {
            const x = await state(p, frame);
            return x.tasks.length === 1 && !x.tasks[0].starting && x.tasks[0].src?.startsWith('data:image/svg+xml') && x;
          });
          assert.deepEqual([s.tasks[0].text, s.tasks[0].pressed, s.tasks[0].busy], ['慢', 'true', null]);
          assert.deepEqual(s.icons.filter((i) => i.starting), [], 'the icon on the desktop no longer starting');
          // The frame's minimize button, then the taskbar's button: back, not loaded again; the close button. (Plain clicks:
          // no key follows, and a press on the shell's buttons leaves the keyboard where it is: in WebKit the top page's
          // focus stays off the frame then.)
          const fb = s.frameButtons.find((f) => f.window === String(wid));
          await p.mouse.click(...fb.minimize);
          await until(p, 'minimized', async () => (await windows(p)).find((w) => w.id === wid)?.state === 'minimized');
          const t = await state(p, frame);
          const button = await screenOf(p, frame).evaluate(() => {
            const b = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.panel .tasks button');
            const r = b.getBoundingClientRect();
            return [r.left + r.width / 2, r.top + r.height / 2];
          });
          await p.mouse.click(...button);
          await until(p, 'restored', async () => (await windows(p)).find((w) => w.id === wid)?.state === 'normal');
          assert.equal(t.tasks.length, 1);
          // Its page has the keyboard again: the last it said of it.
          await until(p, 'the iframe has the keyboard', async () => (await said(p)).filter((m) => m.webwin === `${label}-slow` && (m.focus || m.blur)).at(-1)?.focus);
          assert.equal((await said(p)).filter((m) => m.webwin === `${label}-slow` && m.ran).length, 1, 'loaded once');
          // The page shows its frame again (the display's layout comes after its windows() says so).
          const shown = await until(p, 'its frame shown', async () => (await state(p, frame)).frameButtons.find((f) => f.window === String(wid) && f.close[0] > 0));
          // (No key follows, and the iframe that had the keyboard goes: a plain click.)
          await p.mouse.click(...shown.close);
          await until(p, 'closed', async () => !(await windows(p)).some((w) => w.id === wid));
          // Its icon on the desktop, twice: one window (SingleMainWindow: the second raises it); each once the page shows
          // what the display says (the desktop goes by the page's windows).
          const icon = (await until(p, 'gone from the page', async () => {
            const x = await state(p, frame);
            return x.frameButtons.length === 0 && x.tasks.length === 0 && x;
          })).icons.find((i) => i.name === '慢');
          await p.mouse.dblclick(icon.x, icon.y);
          const one = await until(p, 'a window from the desktop', async () => (await windows(p)).find((w) => w.app === id));
          await until(p, 'on the page', async () => (await state(p, frame)).tasks.length === 1);
          await call(p, 'update', one.id, { state: 'minimized' });
          await p.mouse.dblclick(icon.x, icon.y);
          await until(p, 'raised again', async () => (await windows(p)).find((w) => w.id === one.id)?.state === 'normal');
          assert.deepEqual((await windows(p)).map((w) => w.id), [one.id], 'not another');
        } else {
          await ran(p, `${label}-slow`);
          skip(`web windows (${label}): the taskbar's DOM and clicks`, "Playwright's Firefox cannot reach into a cross-origin iframe");
          await call(p, 'update', wid, { state: 'minimized' });
          await call(p, 'update', wid, { focused: true });
          assert.equal((await said(p)).filter((m) => m.webwin === `${label}-slow` && m.ran).length, 1, 'loaded once');
          await call(p, 'close', wid);
        }
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('web windows: injected input on a web window', async () => {
      skip('web windows: injected input on a web window', '注入的输入进网页窗口要靠页面里的脚本（应用包那一步）：现在注入的指针落到它下面的窗口，它有键盘时注入的键没人收（docs/desktop.md）');
    });
  } finally {
    for (const c of opened) await c.close().catch(() => {});
    await pages.close();
    cleanupImage();
  }
}
