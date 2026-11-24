// Popups (xdg_popup, docs/display.md 弹出窗口) on a page with the default shell, with Playwright's real mouse: in an
// empty embedding page (../embedders.mjs) and in a frame on another origin. sdl3-demo (its program package's, with
// SDL_CreatePopupWindow): a right click opens its menu there, over the window and past its edge, a click chooses an
// item; a press beside the menu on the window closes it, as does one on another window (the keyboard leaves); the
// pointer at rest shows a tooltip. The Python client of display-cases.ts (--popup: popups that grab): a press opens
// one, a press on it one on it, a press outside the client dismisses both, topmost first. Popups are drawn in their
// window's element, have no frame of the shell's and are no window of box.display.windows(). Then the number: a
// right click to the menu's frame on the page. Playwright's Firefox delivers no input into a cross-origin iframe:
// there the frame is skipped, with the reason.
import fs from 'node:fs';
import path from 'node:path';
import { WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() with the demo's image, a fixed container, programs whose output is kept. */
async function setup() {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  const dec = new TextDecoder();
  window.g = {
    boot: (options = {}) => boot({ rootfs: '/demo/rootfs.h5img', ...options }),
    outs: {},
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
    run(name, path, args) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
    now: () => performance.timeOrigin + performance.now(),
  };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x) => Math.round(x * 10) / 10;

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/python3'))) return;
  const sdl = path.join(root, 'demo/apps/sdl3-demo.wasm');
  const menus = fs.existsSync(sdl) && fs.readFileSync(sdl).includes('menu item %d');
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const open = async (options) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup);
    return p;
  };
  const until = (p, name, pattern, ms = 30000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  /** The colours of the page's screenshot at `points` (device pixels). */
  const shown = async (p, points) =>
    p.evaluate(
      async ([png, pts]) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
        g.drawImage(bitmap, 0, 0);
        return pts.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data).slice(0, 3));
      },
      [(await p.screenshot()).toString('base64'), points],
    );
  const near = (got, want) => got.every((v, i) => Math.abs(v - want[i]) <= 2);
  /** Waits for the page to show `want` at `points`. */
  const seen = async (p, points, want, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, want[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want[i]), `${what}: ${points[i]}: ${g} is not ${want[i]}`));
  };
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const windowWhen = async (p, title, test, what) => {
    let w;
    for (const end = performance.now() + 20000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await windows(p)).find((x) => x.title === title);
      if (w && test(w)) return w;
    }
    throw new Error(`${what}: the window ${title} is ${JSON.stringify(w)}`);
  };
  /** boot() with the Python client written, the display enabled and attached with the shell: in this page or in a frame on another origin. */
  const start = async (p, frame, w = 900, h = 600) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([client, url, movable, w, h]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL('/demo/rootfs.h5img', url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(w, h));
      },
      [WAYLAND_CLIENT_PY, frame ? frameUrl : null, movable, w, h],
    );
  };
  /** The screen's element's document: this page's, or the frame's. */
  const screenDoc = (p, where) => (where === 'page' ? p : p.frames().find((f) => f.url().startsWith(frameUrl)));
  /** The canvases in each window's element of the screen (bottom to top): how many each has. */
  const canvases = (p, where) => screenDoc(p, where).evaluate(() => [...[...document.querySelectorAll('div')].find((d) => d.shadowRoot).shadowRoot.querySelectorAll('.window')].map((w) => w.querySelectorAll('canvas').length));

  try {
    for (const where of ['page', 'frame']) {
      if (where === 'frame' && browserName === 'firefox') {
        skip(`popups (${where}): sdl3-demo's menu and tooltip, a grabbing popup dismissed by a press outside`, "Playwright's Firefox delivers no input into a cross-origin iframe");
        continue;
      }
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await start(p, where === 'frame');
      if (!menus) skip(`popups (${where}): sdl3-demo's menu and tooltip`, 'demo/apps has an sdl3-demo without menus (that of apps-g6 has them)');
      else
        await step(`popups (${where}): sdl3-demo's menu opens at a right click, chooses with a click, closes at a press beside it or on another window; its tooltip at rest`, async () => {
          await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['160', '120', '00ffff']));
          await until(p, 'sdl', /^presented 160 120$/);
          const w = await windowWhen(p, 'sdl3-demo', () => true, 'sdl3-demo started');
          // A second window, of the Python client's, to press on, away from the first.
          await p.evaluate(() => window.g.run('other', '/usr/bin/python3', ['/tmp/wl.py', 'other', 'org.example.other', '100', '60', 'ff00ff']));
          const { id } = await windowWhen(p, 'other', () => true, 'the other window');
          await p.evaluate((id) => window.box.display.update(id, { x: 500, y: 300 }), id);
          const other = await windowWhen(p, 'other', (x) => x.x === 500, 'the other window moved');
          await clickIn(p, w.x + 5, w.y + 5);
          await clickIn(p, w.x + 40, w.y + 30, { button: 'right' });
          await until(p, 'sdl', /^menu 40 30$/);
          // Its items over the window, and past its right edge (120 wide from x 40 of 160): pale red, green, blue.
          await seen(p, [[w.x + 45, w.y + 35], [w.x + 45, w.y + 60], [w.x + 155, w.y + 85]], [[255, 128, 128], [128, 255, 128], [128, 128, 255]], 'the menu');
          assert.deepEqual((await windows(p)).map((x) => x.title).sort(), ['other', 'sdl3-demo'], 'no window of its own');
          assert.ok((await canvases(p, where)).includes(2), 'drawn in its window\'s element');
          await clickIn(p, w.x + 60, w.y + 30 + 24 + 10);
          await until(p, 'sdl', /^menu item 2\nmenu closed$/);
          await seen(p, [[w.x + 45, w.y + 35]], [[255, 0, 0]], 'the menu gone');
          // A press on the window beside it.
          await clickIn(p, w.x + 20, w.y + 20, { button: 'right' });
          await until(p, 'sdl', /^menu 20 20$/);
          await clickIn(p, w.x + 150, w.y + 110);
          await until(p, 'sdl', /menu 20 20\n(.*\n)*menu closed\n/);
          // A press on another window: the keyboard goes there, and the menu closes.
          await clickIn(p, w.x + 20, w.y + 20, { button: 'right' });
          await until(p, 'sdl', /^menu 20 20\n(.*\n)*menu 20 20\n/);
          await clickIn(p, other.x + 50, other.y + 30);
          await until(p, 'sdl', /menu 20 20\n(.*\n)*menu 20 20\n(.*\n)*menu closed\n/);
          await seen(p, [[w.x + 25, w.y + 25]], [[255, 0, 0]], 'the menu gone');
          // At rest: the tooltip, below the pointer; moved, gone.
          await p.mouse.move(w.x + 30, w.y + 40);
          await until(p, 'sdl', /^tooltip 38 56$/);
          await seen(p, [[w.x + 45, w.y + 60]], [[255, 255, 224]], 'the tooltip');
          await p.mouse.move(w.x + 31, w.y + 41);
          await until(p, 'sdl', /tooltip 38 56\n(.*\n)*tooltip hidden\n/);
          await p.evaluate(async () => {
            for (const x of await window.box.display.windows()) await window.box.display.close(x.id);
          });
          await p.waitForFunction(() => window.g.outs.sdl.code !== null, null, { timeout: 20000 });
        });
      await step(`popups (${where}): a popup that grabs opens at a press, another on it at a press on it; a press outside the client dismisses both, topmost first`, async () => {
        await p.evaluate(() => window.g.run('menus', '/usr/bin/python3', ['/tmp/wl.py', 'menus', 'org.example.menus', '200', '100', 'ff00ff', '--popup']));
        await until(p, 'menus', /^mapped$/);
        const w = await windowWhen(p, 'menus', () => true, 'the client of popups');
        await clickIn(p, w.x + 20, w.y + 10);
        await until(p, 'menus', /^popup 1 20 10 40 30$/);
        await seen(p, [[w.x + 25, w.y + 15]], [[255, 255, 0]], 'the first popup');
        await clickIn(p, w.x + 30, w.y + 20);
        await until(p, 'menus', /^popup 2 10 10 40 30$/);
        await seen(p, [[w.x + 35, w.y + 25]], [[255, 0, 255]], 'the second popup');
        assert.deepEqual((await windows(p)).map((x) => x.title), ['menus']);
        // The release of each click so far reached the client (that of the second may come after popup 2's configure).
        await until(p, 'menus', /^button 272 0\n(.*\n)*button 272 0$/);
        const before = await p.evaluate(() => window.g.outs.menus.text.length);
        // Outside: the screen's empty part (the window is at its top left).
        await clickIn(p, w.x + 600, w.y + 400);
        await until(p, 'menus', /^popup_done 2\npopup_done 1$/);
        await seen(p, [[w.x + 25, w.y + 15]], [[255, 0, 0]], 'both dismissed');
        const after = await p.evaluate((n) => window.g.outs.menus.text.slice(n), before);
        assert.doesNotMatch(after, /^button /m, `the press outside went to no one; the client printed after the second popup:\n${after}`);
      });
      await p.evaluate(() => window.box.shutdown());
    }

    if (!menus) skip('popups, numbers: a right click to sdl3-demo\'s menu on the page', 'demo/apps has an sdl3-demo without menus');
    else
      await step('popups, numbers: a right click to sdl3-demo\'s menu shown on the page', async () => {
        const p = await open({ viewport: { width: 1000, height: 700 } });
        const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
        await start(p, false);
        const worker = await painter;
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['320', '240', '00ffff']));
        await until(p, 'sdl', /^presented 320 240$/);
        const w = await windowWhen(p, 'sdl3-demo', () => true, 'sdl3-demo started');
        // When the screen saw each press (its pointerdown), as performance.timeOrigin + timeStamp.
        await p.evaluate(() => {
          window.g.presses = [];
          addEventListener('pointerdown', (ev) => window.g.presses.push(performance.timeOrigin + ev.timeStamp), true);
        });
        const lat = [];
        for (let i = 0; i < 10; i++) {
          await clickIn(p, w.x + 150, w.y + 100);
          await p.waitForTimeout(150);
          const n = (await p.evaluate(() => window.g.outs.sdl.text.match(/^menu \d+ \d+$/gm)?.length ?? 0)) + 1;
          await clickIn(p, w.x + 20 + i, w.y + 20, { button: 'right' });
          await p.waitForFunction((n) => (window.g.outs.sdl.text.match(/^menu \d+ \d+$/gm)?.length ?? 0) >= n, n, { timeout: 10000 });
          const pressed = (await p.evaluate(() => window.g.presses)).at(-1);
          // The menu's frame (120 x 72), put into its canvas after the press, then shown at the page's next frame.
          let got;
          for (const end = performance.now() + 5000; !(got = (await worker.evaluate(() => self.h5boxFrames.slice())).find((x) => x.width === 120 && x.height === 72 && x.at > pressed && x.shown !== undefined)) && performance.now() < end; ) await p.waitForTimeout(5);
          if (got) lat.push(got.at + got.shown - pressed);
        }
        assert.ok(lat.length >= 8, `${lat.length} menus timed`);
        console.log(`  popups: right click to the menu shown ${round(median(lat))} ms (${lat.length} menus, ${round(Math.min(...lat))}-${round(Math.max(...lat))})`);
        await p.evaluate(() => window.box.shutdown());
      });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
  }
}
