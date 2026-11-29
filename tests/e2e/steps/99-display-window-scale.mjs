// A window's size and place at the device pixels given, 1, 1.25, 1.5 and 2 (docs/display.md 分数缩放, 页面上的屏幕): what
// update() is given, what windows() says and what is shown (the window's box in the screen's document, its CSS pixels
// × that document's devicePixelRatio) are one, in output pixels; a size a whole number of units is not (760 at 1.5) is
// the units nearest to it, the same in all three. A file window (the desktop's own) and a program's (wlwin,
// tests/programs/wlwin.c: its own size, placed by update()). In the page and in a frame on another origin.
//
// Playwright's deviceScaleFactor is the top page's alone: a cross-origin frame (a process of its own in Chromium) has
// the browser's own ratio, 1, so a frame at 1.25 measured that way is one at 1 (what made a frame "not a scale's less"
// than the page). Here a scale that is not 1 is a Chromium of its own started with --force-device-scale-factor, its
// page given the same ratio. Firefox: the page only, at the ratio its embedding page has (1, docs/display.md 分数缩放).
import { linkCachedImage } from '../../integration/image-cache.ts';
import { serveEmbedders } from '../embedders.mjs';
import { setup } from './99-display-shell-picker.mjs';

const W = 1100;
const H = 720;
const SCALES = [1, 1.25, 1.5, 2];

/** In the screen's document: the file window's box (its content: there is one) or the program's canvas (one), CSS pixels, and the ratio. */
function shown(program) {
  const root = (document.querySelector('#screen > div') ?? document.body.lastElementChild)?.shadowRoot;
  const box = root?.querySelector(program ? '.window canvas' : '.fwin');
  if (!box) return null;
  const r = box.getBoundingClientRect();
  return { rect: [r.left, r.top, r.width, r.height], dpr: devicePixelRatio };
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const { image, cleanup } = await linkCachedImage(root, 'window-scale', { programs: [], fontCache: false });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const own = new Map();
  const browserAt = async (k) => {
    if (k === 1 || browserName !== 'chromium') return page.context().browser();
    if (!own.has(k)) own.set(k, await page.context().browser().browserType().launch({ args: [`--force-device-scale-factor=${k}`] }));
    return own.get(k);
  };
  const until = async (p, what, test, ms = 20000) => {
    let last;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(10)) if ((last = await test())) return last;
    throw new Error(`timed out: ${what}`);
  };

  const run = async (frame, k) => {
    const context = await (await browserAt(k)).newContext({ viewport: { width: W, height: H }, deviceScaleFactor: k });
    try {
      const p = await context.newPage();
      p.on('pageerror', (e) => console.log(`    page error: ${e}`));
      await p.goto(pages.pageAt());
      await p.evaluate(setup, image);
      const info = await p.evaluate(
        async ([url, w, h]) => {
          const container = window.g.container(w, h);
          const frame = url && (typeof Element.prototype.moveBefore === 'function' ? url : { url, parent: container });
          const box = (window.box = await window.g.boot({ ...(frame && { frame }) }));
          await box.display.enable();
          await box.display.attach(container, { desktop: { lang: 'en' } });
          window.box.run('/opt/tests/wlwin', ['Prog', 'prog', '400', '300', '2060a0']);
          return box.display.info();
        },
        [frame ? frameUrl : null, W, H],
      );
      const doc = frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
      const ratio = await doc.evaluate(() => devicePixelRatio);
      // The screen's document has the ratio asked for (Firefox's embedding page: 1), and the display that scale.
      if (browserName === 'chromium') assert.equal(ratio, k, `the screen's document's devicePixelRatio (${frame ? 'frame' : 'page'})`);
      assert.equal(info.scale, ratio);
      const s = info.scale;
      const files = await p.evaluate(() => window.box.display.openFiles('/root'));
      const prog = await until(p, "the program's window", async () => (await p.evaluate(() => window.box.display.windows())).find((x) => x.appId === 'prog'));
      /**
       * Window `id` once windows() lists `listed` (x, y, width, height) and the screen's document shows `seen` (its
       * device pixels): the page lays out after the display says so, so this waits for both.
       */
      const settled = (id, listed, seen = listed) =>
        until(p, `window ${id}: listed ${listed}, shown ${seen}`, async () => {
          const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === id);
          const v = await doc.evaluate(shown, id !== files);
          return !!w && !!v && [w.x, w.y, w.width, w.height].join() === listed.join() && v.rect.map((n) => +(n * v.dpr).toFixed(2)).join() === seen.join();
        }).catch(async (err) => {
          const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.id === id);
          throw new Error(`${err.message}: windows() ${JSON.stringify(w)}, shown ${JSON.stringify(await doc.evaluate(shown, id !== files))} at ${s}`);
        });
      // A size and place that are whole units at every scale here: given = listed = shown.
      const given = [300, 60, 750, 540];
      await p.evaluate(([id, [x, y, width, height]]) => window.box.display.update(id, { x, y, width, height }), [files, given]);
      await settled(files, given);
      // 760 is no whole number of units at 1.5: the nearest units (507: 760.5 pixels shown), listed rounded (761).
      const units = Math.round(760 / s);
      await p.evaluate((id) => window.box.display.update(id, { width: 760 }), files);
      await settled(files, [300, 60, Math.round(units * s), 540], [300, 60, +(units * s).toFixed(2), 540]);
      // A program's window: its own size (400 × 300 units, its buffer at 1), placed by update().
      await p.evaluate((id) => window.box.display.update(id, { x: 90, y: 120 }), prog.id);
      await settled(prog.id, [90, 120, Math.round(400 * s), Math.round(300 * s)], [90, 120, 400 * s, 300 * s]);
    } finally {
      await context.close();
    }
  };

  try {
    for (const frame of [false, true]) {
      const where = frame ? 'in a frame on another origin' : 'in the page';
      if (frame && browserName === 'firefox') {
        skip(`window sizes at fractional scales ${where}`, "Playwright's Firefox cannot reach into a cross-origin frame");
        continue;
      }
      for (const k of browserName === 'chromium' ? SCALES : [1]) {
        await step(`window sizes ${where} at ${k} device pixels a pixel: update() given = windows() = shown`, () => run(frame, k));
      }
    }
  } finally {
    for (const b of own.values()) await b.close().catch(() => {});
    await pages.close();
    cleanup();
  }
}
