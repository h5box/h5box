// The display on a page (docs/display.md, 页面上的屏幕): box.display.attach() in an empty embedding page
// (../embedders.mjs) of a context of its own. The C client on libwayland (wl-client) and the SDL3 example
// (sdl3-demo) are drawn into canvases, checked in pictures of the page; real input from Playwright's mouse and
// keyboard reaches them (a drag out of the container stays with the window it started on, a wheel step, a tap of a
// finger as a click, Shift+A as text); the container is resized; box.display.screenshot() works meanwhile; detach() takes it all off the page and
// the output back to enable()'s. The same in a frame on another origin, whose iframe goes into the container (where
// the browser cannot move it there, EOPNOTSUPP, and the frame booted in the container instead). At
// devicePixelRatio 2, a buffer of scale 2 is drawn pixel for pixel. Then the Python client of display-cases.ts
// redraws a 1280 x 800 window every frame, and the painter's times per frame are printed, with the first frame after
// attach(). Without wl-client and sdl3-demo in demo/apps there is nothing to run. Playwright's Firefox delivers no
// mouse or key events into a cross-origin iframe (a plain page in one gets none either) and has no devicePixelRatio
// but 1: there, input in the frame and the step at devicePixelRatio 2 are skipped, with the reason. Without the
// default shell (attach's shell: false) throughout: the shell is 91-display-shell.mjs's.
import { quadrant, WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() with the demo's image, a fixed container, programs whose output is kept, pixels of a PNG. */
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
    code: (p) => p.then(() => 'ok', (e) => `${e.code}: ${e.message}`),
    /** The RGBA of a PNG (bytes, or base64) at `points`, and its size. */
    async pixels(png, points) {
      const bytes = typeof png === 'string' ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : png;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      g.drawImage(bitmap, 0, 0);
      return { size: [bitmap.width, bitmap.height], at: points.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data)) };
    },
  };
}

const corners = (w, h) => [[w / 4, h / 4], [(3 * w) / 4, h / 4], [w / 4, (3 * h) / 4], [(3 * w) / 4, (3 * h) / 4]];
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x) => Math.round(x * 100) / 100;

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/wl-client')) || !(await has('/usr/bin/sdl3-demo'))) return;
  const browser = page.context().browser();
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const opened = [];
  /** A page of its own, set up, in a context of `options`. */
  const open = async (options) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup);
    return p;
  };
  /** Waits for program `name`'s output to match. */
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  /** What the page shows at `points` (CSS pixels; device pixels with `device`). */
  const shown = async (p, points) => (await p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points])).at;
  const near = (got, want) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= 2);
  /**
   * Waits until the page shows colour `want[i]` (RGB) at each of `points` (the painter draws a frame after the window
   * maps, the browser shows it at its next frame), at most 10 s; then checks them.
   */
  const seen = async (p, points, want, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, want[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want[i]), `${what}: ${points[i]}: ${g} is not ${want[i]}`));
  };
  const showsWindow = (p, x, y, w, h, rgb, what) => {
    const pts = corners(w, h);
    return seen(p, pts.map(([qx, qy]) => [x + qx, y + qy]), pts.map(([qx, qy]) => quadrant(qx, qy, w, h, rgb)), what);
  };
  /** box.display.screenshot()'s size and its pixel at (x, y). */
  const picture = (p, x, y) => p.evaluate(async ([x, y]) => window.g.pixels(await window.box.display.screenshot(), [[x, y]]), [x, y]);
  /** The next painter the page starts, as Playwright reports its worker: ask before the page starts it. */
  const nextPainter = (p) => p.waitForEvent('worker', { predicate: (w) => w.url().includes('display.worker.js'), timeout: 30000 });
  /** The times of the last frames of painter `w` (painter.ts), once there are `n` of them. */
  const frames = async (w, n) => {
    let last = 'nothing';
    for (const end = performance.now() + 30000; performance.now() < end; await new Promise((r) => setTimeout(r, 5))) {
      const f = await w.evaluate(() => self.h5boxFrames).catch((err) => void (last = err.message));
      if (f && f.length >= n) return f;
      if (f) last = `${f.length} frames, ${JSON.stringify(await w.evaluate(() => self.h5boxPainter).catch(() => null))}`;
    }
    throw new Error(`the painter ${w.url()} drew fewer than ${n} frames in 30 s: ${last}`);
  };
  try {
    await step('display on a page: windows in canvases, real input, a drag out, resize, screenshot meanwhile, detach', async () => {
      const p = await open({ viewport: { width: 1400, height: 900 }, hasTouch: true });
      // Before enable(): ENODEV, and nothing left in the container.
      assert.deepEqual(
        await p.evaluate(async () => {
          window.box = await window.g.boot();
          const code = await window.g.code(window.box.display.attach(window.g.container(640, 400), { shell: false }));
          await window.box.display.enable();
          return [code.split(':')[0], document.getElementById('screen').childElementCount];
        }),
        ['ENODEV', 0],
      );
      const info = await p.evaluate(() => window.box.display.attach(window.g.container(640, 400), { shell: false }));
      assert.deepEqual([info.width, info.height, info.scale], [640, 400, 1]);
      assert.match(await p.evaluate(() => window.g.code(window.box.display.attach(window.g.container(640, 400), { shell: false }))), /^EBUSY: /);
      await p.evaluate(() => window.g.run('wl', '/usr/bin/wl-client', ['page', 'org.example.page', '120', '80', 'ffff00']));
      await until(p, 'wl', /^mapped$/);
      await showsWindow(p, 0, 0, 120, 80, 'ffff00', 'wl-client');
      await seen(p, [[300, 300]], [[0x20, 0x20, 0x20]], 'the output outside the window');
      // Real input: Playwright's mouse and keyboard on the container.
      await p.mouse.move(30, 20);
      await p.mouse.down();
      await p.mouse.up();
      await p.keyboard.press('KeyA');
      await until(p, 'wl', /^pointer motion 30\.0 20\.0\nbutton 272 1\nbutton 272 0\nkey 30 1\nkey 30 0$/);
      // A drag out of the container: still the window's, until the button is up.
      await p.mouse.down();
      await p.mouse.move(700, 450);
      await p.mouse.up();
      await until(p, 'wl', /^button 272 1\npointer motion 700\.0 450\.0\nbutton 272 0\npointer leave$/);
      await p.mouse.move(30, 20);
      await p.mouse.wheel(0, 100);
      await until(p, 'wl', /^discrete 0 1\naxis 0 10\.0$/);
      // A finger is a pointer with one button.
      await p.touchscreen.tap(60, 30);
      await until(p, 'wl', /^pointer motion 60\.0 30\.0\nbutton 272 1\nbutton 272 0$/);
      // Meanwhile pictures are as before, at the page's output; then the container is made larger.
      let pic = await picture(p, 30, 20);
      assert.deepEqual(pic.size, [640, 400]);
      assert.deepEqual(pic.at[0], [255, 0, 0, 255]);
      await p.evaluate(() => window.g.container(800, 500));
      for (const end = performance.now() + 10000; (pic = await picture(p, 30, 20)).size[0] !== 800 && performance.now() < end; ) await p.waitForTimeout(50);
      assert.deepEqual(pic.size, [800, 500]);
      // SDL3: its window, a click, Shift+A as text.
      await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['160', '120', '00ffff']));
      await until(p, 'sdl', /^presented 160 120$/);
      // SDL prints "presented" before libwayland sends the commit: the window may come a moment later.
      await p.waitForFunction(async () => (await window.box.display.windows()).some((w) => w.title === 'sdl3-demo'), null, { polling: 20, timeout: 30000 });
      const sdl = (await p.evaluate(() => window.box.display.windows())).find((w) => w.title === 'sdl3-demo');
      assert.deepEqual([sdl.x, sdl.y], [32, 32]);
      await showsWindow(p, 32, 32, 160, 120, '00ffff', 'sdl3-demo');
      await clickIn(p, 32 + 20, 32 + 10);
      await p.keyboard.press('Shift+KeyA');
      await until(p, 'sdl', /^button 1 1 20\.0 10\.0\nbutton 1 0 20\.0 10\.0$/);
      await until(p, 'sdl', /^text A$/);
      await p.evaluate((id) => window.box.display.close(id), sdl.id);
      await until(p, 'sdl', /^quit$/);
      // Off the page: nothing of it left there, the output enable()'s again.
      await p.evaluate(() => window.box.display.detach());
      assert.equal(await p.evaluate(() => document.getElementById('screen').childElementCount), 0);
      pic = await picture(p, 30, 20);
      assert.deepEqual(pic.size, [1280, 800]);
      assert.deepEqual(pic.at[0], [255, 0, 0, 255]);
      const wl = (await p.evaluate(() => window.box.display.windows()))[0];
      await p.evaluate((id) => window.box.display.close(id), wl.id);
      await until(p, 'wl', /^close$/);
      assert.equal(await p.evaluate(() => window.g.code(window.box.display.detach())), 'ok', 'detach() again does nothing');
      await p.evaluate(() => window.box.shutdown());
    });

    await step('display on a page in a frame on another origin: its iframe in the container, drawn there, input there', async () => {
      const p = await open({ viewport: { width: 1280, height: 800 } });
      const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
      const boot = (parent) => p.evaluate(async ([url, parent]) => {
        const frame = parent ? { url, parent: window.g.container(640, 400) } : url;
        window.box = await window.g.boot({ frame, rootfs: new URL('/demo/rootfs.h5img', url).href });
        await window.box.display.enable();
      }, [frameUrl, parent]);
      await boot(false);
      if (!movable) {
        // An iframe moved in the document loads again: without moveBefore(), only one already in the container.
        assert.match(await p.evaluate(() => window.g.code(window.box.display.attach(window.g.container(640, 400), { shell: false }))), /^EOPNOTSUPP: /);
        await p.evaluate(() => window.box.shutdown());
        await boot(true);
      }
      const info = await p.evaluate(() => window.box.display.attach(window.g.container(640, 400), { shell: false }));
      assert.deepEqual([info.width, info.height, info.scale], [640, 400, 1]);
      await p.evaluate(() => window.g.run('wl', '/usr/bin/wl-client', ['frame', 'org.example.frame', '120', '80', 'ff00ff']));
      await until(p, 'wl', /^mapped$/);
      await showsWindow(p, 0, 0, 120, 80, 'ff00ff', 'wl-client in the frame');
      if (browserName === 'firefox') console.log("  input in the frame not tried: Playwright's Firefox sends no mouse or key events into a cross-origin iframe");
      else {
        await clickIn(p, 30, 20);
        await p.keyboard.press('KeyA');
        await until(p, 'wl', /^button 272 1\nbutton 272 0\n(.*\n)*key 30 1\nkey 30 0$/);
      }
      assert.deepEqual((await picture(p, 30, 20)).size, [640, 400]);
      await p.evaluate(() => window.box.display.detach());
      assert.equal(await p.evaluate(() => document.querySelector('iframe').hidden), true);
      assert.deepEqual((await picture(p, 30, 20)).size, [1280, 800]);
      await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
      await until(p, 'wl', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });

    const hiDpi = await open({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
    if ((await hiDpi.evaluate(() => devicePixelRatio)) !== 2) skip('display on a page at devicePixelRatio 2', 'this browser of Playwright has no devicePixelRatio but 1');
    else await step('display on a page at devicePixelRatio 2: scale 2, a buffer of scale 2 drawn pixel for pixel', async () => {
      const p = hiDpi;
      await p.evaluate(async () => {
        window.box = await window.g.boot();
        await window.box.display.enable();
      });
      const info = await p.evaluate(() => window.box.display.attach(window.g.container(400, 300), { shell: false }));
      assert.deepEqual([info.width, info.height, info.scale], [800, 600, 2]);
      await p.evaluate(() => window.g.run('hi', '/usr/bin/wl-client', ['hi', 'org.example.hi', '100', '60', 'ff00ff', '--scale', '2']));
      await until(p, 'hi', /^mapped$/);
      // The screenshot is in device pixels: the quadrants meet at 100, 60 with nothing between.
      await seen(p, [[99, 30], [100, 30], [30, 59], [30, 60]], [[255, 0, 0], [0, 255, 0], [255, 0, 0], [0, 0, 255]], 'either side of the middle');
      await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
      await until(p, 'hi', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('display on a page: a 1280 x 800 window redrawn every frame, the time of each part, the first frame after attach()', async () => {
      const p = await open({ viewport: { width: 1280, height: 800 } });
      const firstPainter = nextPainter(p);
      await p.evaluate(async (client) => {
        window.box = await window.g.boot();
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(1280, 800), { shell: false });
      }, WAYLAND_CLIENT_PY);
      await p.evaluate(() => window.g.run('fast', '/usr/bin/python3', ['/tmp/wl.py', 'fast', 'org.example.fast', '1280', '800', '808080', '--frames', '120', '--redraw']));
      await until(p, 'fast', /^frames 120 \d+$/, 120000);
      const ms = Number((await out(p, 'fast')).match(/^frames 120 (\d+)$/m)[1]);
      const f = (await frames(await firstPainter, 60)).filter((x) => x.width === 1280).slice(-60);
      const part = (k) => {
        const xs = f.map((x) => x[k]).filter((x) => x !== undefined);
        return `${round(median(xs))} ms (max ${round(Math.max(...xs))})`;
      };
      console.log(`  120 frames of 1280x800 in ${ms} ms (${Math.round(120000 / ms)} a second); per frame, commit to the painter ${part('wait')}, converting ${part('convert')}, into the canvas ${part('put')}, to the page's next frame ${part('shown')}`);
      // The first frame after attach(): the window is there already.
      await p.evaluate(() => window.box.display.detach());
      const painter = nextPainter(p);
      const t0 = performance.now();
      await p.evaluate(() => window.box.display.attach(window.g.container(1280, 800), { shell: false }));
      const attached = Math.round(performance.now() - t0);
      const [first] = await frames(await painter, 1);
      console.log(`  attach() ${attached} ms, its first frame drawn ${Math.round(performance.now() - t0)} ms after the call (converting ${round(first.convert)} ms, into the canvas ${round(first.put)} ms)`);
      await showsWindow(p, 0, 0, 1280, 800, '808080', 'the redrawn window');
      await p.evaluate(async () => window.box.display.close((await window.box.display.windows())[0].id));
      await until(p, 'fast', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
  }
}
