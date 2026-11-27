// LVGL's widgets demo (tools/toolchain/build-lvgl.sh, docs/display.md LVGL) on a page with the default shell: an image
// of its own (mkrootfs names lvgl-demo, which no other image has), written next to the demo's while the step runs. In
// this page and in a frame on another origin, with Playwright's real mouse and keyboard: a click on a tab shows it, a
// drag scrolls the tab's content, a click on a text area and keys type into it, the wheel moves the focus (and scrolls
// to it). Then the numbers: the program's sizes, start to first frame, the frame rate of its slideshow (the demo
// scrolling by itself), key to frame, memory. Playwright's Firefox delivers no input into a cross-origin iframe: there
// the frame is skipped, with the reason.
import fs from 'node:fs';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() with LVGL's image, a fixed container, programs whose output is kept. */
async function setup(image) {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  const dec = new TextDecoder();
  window.g = {
    boot: (options = {}) => boot({ rootfs: `/${image}`, ...options }),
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

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = ['lvgl-demo.wasm', 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('LVGL on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/build-lvgl.sh; the program package apps-g6)`);
    return;
  }
  // The cached uncompressed image linked under a name of this run (demo/e2e-* is .gitignored).
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'lvgl', { appsDir: apps, programs: ['busybox', 'lvgl-demo'] });
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  const open = async (options) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const windowWhen = async (p, title, test, what) => {
    let w;
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
      if (w && test(w)) return w;
    }
    throw new Error(`${what}: the window ${title} is ${JSON.stringify(w)}`);
  };
  /** The window's picture (box.display.screenshot), as base64; once two in a row, 200 ms apart, are alike. */
  const picture = (p, id) => p.evaluate(async (id) => btoa(String.fromCharCode(...(await window.box.display.screenshot({ window: id })))), id);
  const settled = async (p, id) => {
    let last = await picture(p, id);
    for (let i = 0; i < 100; i++) {
      await p.waitForTimeout(200);
      const now = await picture(p, id);
      if (now === last) return now;
      last = now;
    }
    return last;
  };
  /** boot() with the display enabled and attached (the default shell): in this page, or in a frame on another origin. */
  const start = async (p, frame, w = 1000, h = 700) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, image, movable, w, h]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(w, h));
      },
      [frame ? frameUrl : null, IMAGE, movable, w, h],
    );
  };
  // LVGL reads the pointer's state every 16 ms: a press and a release closer than that are no click to it, and of moves
  // closer than that it sees the last.
  const click = (p, x, y) => clickIn(p, x, y, { delay: 60 });

  try {
    for (const where of ['page', 'frame']) {
      if (where === 'frame' && browserName === 'firefox') {
        skip(`LVGL (${where}): clicks, a drag, keys and the wheel`, "Playwright's Firefox delivers no input into a cross-origin iframe");
        continue;
      }
      await step(`LVGL (${where}): a click shows a tab, a drag scrolls it, keys type into a text area, the wheel moves the focus`, async () => {
        const p = await open({ viewport: { width: 1100, height: 800 } });
        await start(p, where === 'frame');
        await p.evaluate(() => window.g.run('lvgl', '/usr/bin/lvgl-demo', []));
        const w = await windowWhen(p, 'lvgl-demo', (x) => x.width === 800, 'lvgl-demo started');
        const first = await settled(p, w.id);
        // The third tab, "Shop" (its content stays still; that of "Analytics", scrolled, has meters that never do).
        await click(p, w.x + 735, w.y + 37);
        const tab = await settled(p, w.id);
        assert.notEqual(tab, first, 'the tab shown');
        // A drag up its content: scrolled. Its moves paced to LVGL's reads (Playwright's WebKit sends a move's steps at once).
        await p.mouse.move(w.x + 400, w.y + 400);
        await p.mouse.down();
        for (let i = 1; i <= 10; i++) {
          await p.mouse.move(w.x + 400, w.y + 400 - 20 * i);
          await p.waitForTimeout(20);
        }
        await p.mouse.up();
        assert.notEqual(await settled(p, w.id), tab, 'the drag scrolled it');
        // The first tab, its user name's text area, keys.
        await click(p, w.x + 466, w.y + 37);
        await settled(p, w.id);
        await click(p, w.x + 120, w.y + 415);
        const focused = await settled(p, w.id);
        await p.keyboard.press('KeyH');
        await p.keyboard.press('KeyI');
        assert.notEqual(await settled(p, w.id), focused, 'typed into the text area');
        // The wheel: the focus moves on (and the tab scrolls to it).
        const typed = await settled(p, w.id);
        await p.mouse.move(w.x + 400, w.y + 300);
        await p.mouse.wheel(0, 100);
        assert.notEqual(await settled(p, w.id), typed, 'the wheel moved the focus');
        assert.equal(await p.evaluate(() => window.g.outs.lvgl.code), null, 'still running');
        await p.evaluate(() => window.box.shutdown());
      });
    }
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
    cleanupImage();
  }
}
