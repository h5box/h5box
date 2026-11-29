// Where a new window goes on the desktop (docs/display.md 窗口管理, docs/desktop.md 新窗口的摆放), with a real program
// that asks for a window as large as the output (WordCraft, its desktop entry from the program package): it starts
// maximized, its frame within the screen less the taskbar and its close button where a click finds it; a terminal (foot)
// opened after it cascades within the work area; restored, WordCraft is smaller than the work area and wholly in it, and
// drawn at that size (each window canvas's pixels its box's: EGL's resize, docs/toolchain.md); its close button, measured,
// closes it. On the page and in a frame on another origin. With H5BOX_FIT_SHOTS=<dir>, the
// page's screenshots go there at 1280 × 800, 1440 × 900 and 1920 × 1080 (first open, the terminal after it, restored).
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl } from './99-display-egui.mjs';

const PROGRAMS = ['wordcraft', 'busybox', 'bash', 'foot'];
const NEEDS = ['wordcraft.wasm', 'wordcraft.desktop', 'foot.wasm', 'foot-data.tar.gz', 'foot.desktop', 'busybox.wasm', 'bash.wasm'];

/** In the page: boot() with the step's image, a fixed container. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  window.g = { boot: (options = {}) => boot({ rootfs: `/${image}`, ...options }) };
}

/** In the screen's document: window `id`'s frame and its buttons (CSS pixels of that document), and the taskbar's top. */
function frameOf(id) {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild)?.shadowRoot;
  const f = root?.querySelector(`.frame[data-window="${id}"]`);
  if (!f) return null;
  const rect = (e) => ((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }))(e.getBoundingClientRect());
  const buttons = Object.fromEntries([...f.querySelectorAll('.bar button')].map((b) => {
    const r = rect(b);
    const at = root.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    // What a click at its middle finds: the button itself (or what is in it).
    return [b.className, { ...r, hit: !!at && b.contains(at), label: b.getAttribute('aria-label') }];
  }));
  return { frame: rect(f), buttons, taskbar: root.querySelector('.panel').getBoundingClientRect().top, screen: [innerWidth, innerHeight] };
}

/** In the screen's document: the windows' canvases whose pixels are not their box's (drawn at another size, then scaled). */
function scaled() {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild)?.shadowRoot;
  return [...root.querySelectorAll('.window canvas')].flatMap((c) => {
    const r = c.getBoundingClientRect();
    const box = [Math.round(r.width * devicePixelRatio), Math.round(r.height * devicePixelRatio)];
    return c.width === box[0] && c.height === box[1] ? [] : [{ box, pixels: [c.width, c.height] }];
  });
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = NEEDS.filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) return skip('new windows within the screen', `demo/apps has no ${missing.join(', ')} (WordCraft's program package)`);
  const { image, cleanup } = await linkCachedImage(root, 'window-fit', { appsDir: apps, programs: PROGRAMS });
  const shots = process.env.H5BOX_FIT_SHOTS;
  let browser = page.context().browser();
  let extraFirefox;
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;

  /** The desktop at `width` × `height`, on the page or in a frame: WordCraft, then foot, WordCraft restored and closed. */
  const run = async (frame, width, height) => {
    const label = `${frame ? 'frame' : 'page'} ${width}x${height}`;
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(setup, image);
      await p.evaluate(async ([url, image]) => {
        const container = Object.assign(document.createElement('div'), { id: 'screen' });
        container.style.cssText = 'position: fixed; inset: 0';
        document.body.append(container);
        window.box = await window.g.boot(url ? { frame: { url, parent: container }, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable();
        await window.box.display.attach(container, { desktop: { lang: 'zh-CN' } });
      }, [frame ? frameUrl : null, image]);
      const screen = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
      if (!screen) return skip(`new windows within the screen (${label})`, "Playwright's Firefox cannot reach into a cross-origin iframe");
      // Where the screen's document is on the page (a frame's own offset).
      const offset = frame ? await (await screen.frameElement()).boundingBox() : { x: 0, y: 0 };
      const windowOf = async (app, test, what) => {
        let last;
        for (const end = performance.now() + 60000; performance.now() < end; await p.waitForTimeout(50)) {
          last = (await p.evaluate(() => window.box.display.windows())).find(typeof app === 'function' ? app : (w) => w.app === app);
          const f = last && (await screen.evaluate(frameOf, last.id));
          if (last && f && test(last, f)) return { w: last, f };
        }
        throw new Error(`${label}: ${what}: ${JSON.stringify(last)}`);
      };
      /** The frame wholly within the screen less the taskbar, its buttons each where a click finds it. */
      const within = ({ frame: r, buttons, taskbar, screen: [sw] }, what) => {
        assert.ok(r.x >= 0 && r.y >= 0 && r.x + r.width <= sw && r.y + r.height <= taskbar, `${label}: ${what}: the frame ${JSON.stringify(r)} past the work area (${sw} x ${taskbar})`);
        for (const [name, b] of Object.entries(buttons)) assert.ok(b.hit && b.x + b.width <= sw && b.y >= 0, `${label}: ${what}: the ${name} button ${JSON.stringify(b)}`);
      };
      const shot = async (name) => {
        if (shots && !frame) await p.screenshot({ path: path.join(shots, `${browserName}-${width}x${height}-${name}.png`) });
      };
      /** Before a picture: the frame `r` as the page shows it the same twice in a row (its canvas drawn at its size). */
      const settled = async (r, what) => {
        let last;
        for (const end = performance.now() + 30000; performance.now() < end; ) {
          const png = await p.screenshot({ clip: { x: offset.x + r.x, y: offset.y + r.y, width: r.width, height: r.height } });
          if (last?.equals(png)) return;
          last = png;
        }
        throw new Error(`${label}: ${what}: still changing`);
      };
      // In a frame, Chromium sends the mouse into the iframe by the compositor's hit-test data, which a page screenshot
      // (settled) leaves stale for a moment: a press then goes to the embedder's page, the iframe hears nothing. Pressed
      // once the screen's document has had the pointer at the point (moved there, by a pixel each time, until it has).
      if (frame) await screen.evaluate(() => addEventListener('pointermove', (ev) => (window.pointerAt = [ev.clientX, ev.clientY]), true));
      const click = async (b) => {
        const [x, y] = [Math.round(offset.x + b.x + b.width / 2), Math.round(offset.y + b.y + b.height / 2)];
        if (frame) await screen.evaluate(() => (window.pointerAt = null));
        for (let n = 0, end = performance.now() + 10000; frame; n++, await p.waitForTimeout(20)) {
          const at = [x - (n % 2), y];
          await p.mouse.move(...at);
          const got = await screen.evaluate(() => window.pointerAt);
          if (got && Math.abs(got[0] + offset.x - at[0]) < 0.5 && Math.abs(got[1] + offset.y - at[1]) < 0.5) break;
          assert.ok(performance.now() < end, `${label}: the pointer never reached the screen's document at ${at}`);
        }
        await p.mouse.click(x, y);
      };
      /** Window `id` has a picture of more than `least` bytes (waitForFunction does not wait on an async predicate). */
      const drawn = async (id, least, what) => {
        for (const end = performance.now() + 60000; performance.now() < end; await p.waitForTimeout(100)) {
          const bytes = await p.evaluate(async (id) => (await window.box.display.screenshot({ window: id }).catch(() => null))?.length ?? 0, id);
          if (bytes > least) return;
        }
        throw new Error(`${label}: ${what}: not drawn`);
      };

      await p.evaluate(() => window.box.display.launch('wordcraft.desktop'));
      // It asks for the whole output (up to 1440 × 920): maximized, drawn at the work area's size; where that is under 80%
      // of the work area (1920 × 1080), cascaded as it is.
      const big = width * height <= 1440 * 900;
      let word = await windowOf('wordcraft.desktop', (w, f) => (big ? w.state === 'maximized' && f.frame.height === w.height + 30 : w.state === 'normal' && f.frame.width > 100), 'WordCraft at first');
      within(word.f, 'WordCraft at first');
      assert.equal(word.f.buttons.maximize.label, big ? '还原' : '最大化', `${label}: the maximize button`);
      // Painted (more than the background) before the picture is taken.
      await drawn(word.w.id, 20000, 'WordCraft at first');
      await shot('1-wordcraft');

      await p.evaluate(() => window.box.display.launch('foot.desktop'));
      const foot = await windowOf('foot.desktop', (w, f) => w.state === 'normal' && f.frame.width > 100, 'foot');
      within(foot.f, 'foot after WordCraft');
      await drawn(foot.w.id, 0, 'foot');
      await settled(foot.f.frame, 'foot');
      await shot('2-terminal');

      // Restored by its frame's button, measured: smaller than the work area, wholly in it.
      word = await windowOf('wordcraft.desktop', () => true, 'WordCraft');
      if (big) await click(word.f.buttons.maximize);
      word = await windowOf('wordcraft.desktop', (w, f) => w.state === 'normal' && f.frame.height === w.height + 40, 'WordCraft restored');
      within(word.f, 'WordCraft restored');
      assert.ok(word.f.frame.width < width && word.f.frame.height < word.f.taskbar, `${label}: restored smaller than the work area: ${JSON.stringify(word.f.frame)}`);
      // Drawn at its new size, not its maximized frame scaled into the smaller box (the frame it draws right after the resize).
      let off = await screen.evaluate(scaled);
      for (const end = performance.now() + 10000; off.length && performance.now() < end; await p.waitForTimeout(100)) off = await screen.evaluate(scaled);
      assert.deepEqual(off, [], `${label}: WordCraft restored: drawn at the size of its window`);
      await settled(word.f.frame, 'WordCraft restored');
      await shot('3-restored');

      // The close button, where it is measured: WordCraft goes.
      await click(word.f.buttons.close);
      for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(50)) {
        if (!(await p.evaluate(() => window.box.display.windows())).some((w) => w.app === 'wordcraft.desktop')) break;
      }
      assert.ok(!(await p.evaluate(() => window.box.display.windows())).some((w) => w.app === 'wordcraft.desktop'), `${label}: WordCraft closed by its close button`);

      // A client fullscreen before its first frame (foot --fullscreen): fullscreen, not made maximized; out of it, within.
      await p.evaluate(() => void window.box.run('/usr/bin/foot', ['--fullscreen', '--', '/bin/sh', '-c', 'sleep 600']));
      const own = (w) => w.appId === 'foot' && w.id > foot.w.id;
      // (No frame while fullscreen.)
      let first;
      for (const end = performance.now() + 60000; !first && performance.now() < end; await p.waitForTimeout(50)) {
        first = (await p.evaluate(() => window.box.display.windows())).find((w) => own(w) && w.state !== 'normal');
      }
      assert.equal(first?.state, 'fullscreen', `${label}: foot --fullscreen`);
      if (shots && !frame) await settled({ x: 0, y: 0, width, height }, 'foot fullscreen');
      await shot('4-fullscreen');
      await p.evaluate((id) => window.box.display.update(id, { state: 'normal' }), first.id);
      let full = await windowOf(own, (w, f) => w.state === 'normal' && f.frame.height === w.height + 40, 'foot out of fullscreen');
      within(full.f, 'foot out of fullscreen');
      // Maximized, the browser's window smaller (the size it goes back to is past the work area now), restored by its button.
      await click(full.f.buttons.maximize);
      await windowOf(own, (w) => w.state === 'maximized', 'foot maximized');
      await p.setViewportSize({ width: Math.round(width * 0.7), height: Math.round(height * 0.7) });
      full = await windowOf(own, (w, f) => w.state === 'maximized' && f.frame.width <= Math.round(width * 0.7), 'foot maximized in the smaller window');
      await click(full.f.buttons.maximize);
      full = await windowOf(own, (w, f) => w.state === 'normal' && f.frame.height === w.height + 40, 'foot restored in the smaller window');
      within(full.f, 'foot restored in the smaller window');
      await settled(full.f.frame, 'foot restored in the smaller window');
      await shot('5-smaller-restored');
      await p.evaluate(() => window.box.shutdown());
    } finally {
      await context.close();
    }
  };

  try {
    // WordCraft draws with WebGL 2 in a worker; Playwright's Firefox has none without a display (as 99-display-wordcraft).
    if (!(await hasWorkerGl(page))) {
      if (browserName !== 'firefox') return skip('new windows within the screen', 'no WebGL 2 in a worker here: WordCraft cannot draw');
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
    }
    await step('new windows within the screen: WordCraft maximized, the terminal cascaded, restored within, closed by its button (page)', () => run(false, 1280, 800));
    await step('new windows within the screen: the same in a frame on another origin', () => run(true, 1280, 800));
    if (shots) {
      for (const [w, h] of [[1440, 900], [1920, 1080]]) await step(`new windows within the screen at ${w} x ${h} (pictures)`, () => run(false, w, h));
    }
  } finally {
    await extraFirefox?.close();
    await pages.close();
    cleanup();
  }
}
