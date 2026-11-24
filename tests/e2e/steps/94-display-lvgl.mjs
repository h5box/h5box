// LVGL's widgets demo (tools/toolchain/build-lvgl.sh, docs/display.md LVGL) on a page with the default shell: an image
// of its own (mkrootfs names lvgl-demo, which no other image has), written next to the demo's while the step runs. In
// this page and in a frame on another origin, with Playwright's real mouse and keyboard: a click on a tab shows it, a
// drag scrolls the tab's content, a click on a text area and keys type into it, the wheel moves the focus (and scrolls
// to it). Then the numbers: the program's sizes, start to first frame, the frame rate of its slideshow (the demo
// scrolling by itself), key to frame, memory. Playwright's Firefox delivers no input into a cross-origin iframe: there
// the frame is skipped, with the reason.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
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
  // The image next to the demo's (demo/e2e-* is the steps' own), under a name of this run.
  const IMAGE = `demo/e2e-lvgl-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: ['busybox', 'lvgl-demo'] }) });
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

    await step('LVGL, numbers: the program\'s sizes, start to first frame, its slideshow\'s frame rate, key to frame, memory', async () => {
      const p = await open({ viewport: { width: 1100, height: 800 } });
      const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
      await start(p, false);
      const worker = await painter;
      const frames = () => worker.evaluate(() => self.h5boxFrames.slice());
      const t0 = await p.evaluate(() => window.g.now());
      await p.evaluate(() => window.g.run('lvgl', '/usr/bin/lvgl-demo', []));
      const w = await windowWhen(p, 'lvgl-demo', (x) => x.width === 800, 'lvgl-demo started');
      let f = [];
      for (const end = performance.now() + 30000; !(f = await frames()).some((x) => x.at > t0 && x.shown !== undefined) && performance.now() < end; ) await p.waitForTimeout(10);
      const firstFrame = f.find((x) => x.at > t0 && x.shown !== undefined);
      const first = Math.round(firstFrame.at + firstFrame.shown - t0);
      await settled(p, w.id);
      // Key to frame: in the text area, a key, then the first frame put into the canvas after it, shown at the page's next frame.
      await click(p, w.x + 120, w.y + 415);
      await settled(p, w.id);
      const lat = [];
      for (let i = 0; i < 15; i++) {
        await p.waitForTimeout(150);
        const k = await p.evaluate(() => window.g.now());
        await p.keyboard.press('KeyX');
        let got;
        for (const end = performance.now() + 5000; !(got = (await frames()).find((x) => x.at > k && x.shown !== undefined)) && performance.now() < end; ) await p.waitForTimeout(5);
        if (got) lat.push(got.at + got.shown - k);
      }
      const mem = (await p.evaluate(() => window.box.usage())).processes.filter((x) => x.comm === 'lvgl-demo').reduce((n, x) => n + x.memoryBytes, 0);
      await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
      await p.waitForFunction(() => window.g.outs.lvgl.code !== null, null, { timeout: 20000 });
      // The slideshow: the demo scrolls by itself; frames drawn a second over 3 s, and each frame's parts.
      await p.evaluate(() => window.g.run('show', '/usr/bin/lvgl-demo', ['--slideshow']));
      await windowWhen(p, 'lvgl-demo', (x) => x.width === 800, 'the slideshow started');
      await p.waitForTimeout(1500);
      const s0 = await p.evaluate(() => window.g.now());
      const draws0 = await worker.evaluate(() => self.h5boxPainter.draws);
      await p.waitForTimeout(3000);
      const draws = (await worker.evaluate(() => self.h5boxPainter.draws)) - draws0;
      const fps = (draws * 1000) / ((await p.evaluate(() => window.g.now())) - s0);
      const parts = (await frames()).filter((x) => x.at > s0);
      assert.ok(lat.length >= 10 && fps > 0, `${lat.length} keys timed, ${fps} frames a second`);
      const size = (file) => fs.statSync(path.join(apps, file)).size;
      console.log(`  lvgl-demo.wasm ${size('lvgl-demo.wasm')} bytes (gzip -9 ${gzipSync(fs.readFileSync(path.join(apps, 'lvgl-demo.wasm')), { level: 9 }).length})`);
      console.log(`  LVGL: first frame shown ${first} ms after the call; slideshow ${round(fps)} frames a second (converting ${round(median(parts.map((x) => x.convert)))} ms, into the canvas ${round(median(parts.map((x) => x.put)))} ms a frame); key to frame shown ${round(median(lat))} ms (${lat.length} keys, ${round(Math.min(...lat))}-${round(Math.max(...lat))}); memory ${Math.round(mem / 1048576)} MiB`);
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
