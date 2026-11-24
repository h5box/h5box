// The default shell and the clipboard on a page (docs/display.md, 默认外壳, 剪贴板): box.display.attach() in an
// empty embedding page (../embedders.mjs) of a context of its own, with the Python client of display-cases.ts
// (--resize draws at each size asked). With Playwright's real mouse: the title bar drags the window, its corner
// resizes it, a double click maximizes it, the buttons restore, minimize and close it, the panel shows it again; the
// panel is reachable by keyboard; a single fullscreen window has neither frame nor panel. Without the shell
// (shell: false) box.display's window operations and onWindows are all there is, and enough. In a frame on another
// origin, the shell is in the frame's document. The clipboard with real keys: Ctrl+V of text copied in the page
// reaches the program with the keyboard, a copy in the box (at a key) reaches a textarea's Ctrl+V; then the same
// in the frame, and with sdl3-demo's Ctrl+C and Ctrl+V where its program package has them. At devicePixelRatio 2
// the frame's edge meets the window's content without a blended pixel. Then the numbers: a 1280 x 800 window dragged
// (moves draw nothing again) and resized, and attach() until the shell is there. Playwright's Firefox delivers no
// input into a cross-origin iframe and has no devicePixelRatio but 1: those parts are skipped there, with the reason.
import { quadrant, WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() with the demo's image and the Python client, a fixed container, programs whose output is kept, a textarea. */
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
    /** A textarea below the container, for the system's clipboard. */
    text() {
      let t = document.getElementById('text');
      if (!t) {
        t = document.createElement('textarea');
        t.id = 'text';
        t.style.cssText = 'position: fixed; left: 10px; bottom: 10px; width: 300px; height: 40px';
        document.body.append(t);
      }
      return t;
    },
    run(name, path, args) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
    /** The shell in the page's screen (its shadow root). */
    shell: () => document.querySelector('#screen > div')?.shadowRoot,
    /** The middle of the shell's element matching `selector`, in CSS pixels. */
    centre(selector) {
      const r = this.shell().querySelector(selector).getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    },
  };
}

const corners = (w, h) => [[w / 4, h / 4], [(3 * w) / 4, h / 4], [w / 4, (3 * h) / 4], [(3 * w) / 4, (3 * h) / 4]];
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x) => Math.round(x * 100) / 100;
/** The colour of a focused window's title bar (shell.ts). */
const BAR = [0x46, 0x4c, 0x57];

export default async function ({ page, step, skip, assert, has, root, browserName }) {
  if (!(await has('/usr/bin/python3'))) return;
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
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const shown = async (p, points) =>
    (
      await p.evaluate(
        async ([png, pts]) => {
          const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
          g.drawImage(bitmap, 0, 0);
          return pts.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data));
        },
        [(await p.screenshot()).toString('base64'), points],
      )
    );
  const near = (got, want) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= 2);
  const seen = async (p, points, want, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, want[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want[i]), `${what}: ${points[i]}: ${g} is not ${want[i]}`));
  };
  const showsWindow = (p, x, y, w, h, rgb, what) => {
    const pts = corners(w, h);
    return seen(p, pts.map(([qx, qy]) => [x + qx, y + qy]), pts.map(([qx, qy]) => quadrant(qx, qy, w, h, rgb)), what);
  };
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  /** Waits for the window of program `title` to be as `test` says, then gives it. */
  const windowWhen = async (p, title, test, what) => {
    let w;
    for (const end = performance.now() + 20000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await windows(p)).find((x) => x.title === title);
      if (w && test(w)) return w;
    }
    throw new Error(`${what}: the window ${title} is ${JSON.stringify(w)}`);
  };
  /**
   * The middle of the frame's button `name` (maximize, minimize, close) once the shell has the frame on the title bar
   * of window `w` (30 pixels above it): the page gets the layout on a channel of its own, which in Firefox can come
   * after windows() has the change, and a click at where the button was goes to the window.
   */
  const button = async (p, w, name) => {
    for (const end = performance.now() + 20000; ; await p.waitForTimeout(30)) {
      const [x, y] = await p.evaluate((s) => window.g.centre(s), `.frame .${name}`);
      if (x > w.x && x < w.x + w.width && y > w.y - 30 && y < w.y) return [x, y];
      if (performance.now() > end) throw new Error(`the ${name} button is at ${x}, ${y}, not on the title bar of ${JSON.stringify(w)}`);
    }
  };
  const python = (p, name, args) => p.evaluate(([n, a]) => window.g.run(n, '/usr/bin/python3', ['/tmp/wl.py', ...a]), [name, args]);
  /**
   * boot() with the Python client written and the display enabled: in this page, or in a frame on another origin
   * (`frame`), which goes into a container of `w` × `h` at boot where the browser cannot move it there later.
   */
  const start = async (p, frame = false, w = 900, h = 600) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([client, url, movable, w, h]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL('/demo/rootfs.h5img', url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
      },
      [WAYLAND_CLIENT_PY, frame ? frameUrl : null, movable, w, h],
    );
  };
  try {
    await step('default shell: frames and panel; drag, resize, double click, the buttons, the panel by keyboard, kiosk', async () => {
      const p = await open({ viewport: { width: 1100, height: 800 } });
      await start(p);
      const t0 = performance.now();
      await p.evaluate(() => window.box.display.attach(window.g.container(1000, 700)));
      const attached = Math.round(performance.now() - t0);
      assert.equal(await p.evaluate(() => window.g.shell().querySelector('.panel').getAttribute('role')), 'toolbar');
      await python(p, 'a', ['alpha', 'org.example.alpha', '200', '120', 'ff00ff', '--resize']);
      await until(p, 'a', /^mapped$/);
      let w = await windowWhen(p, 'alpha', () => true, 'mapped');
      // Below its frame: the title bar (30) and the border (5) on the output.
      assert.deepEqual([w.x, w.y, w.decorated, w.focused], [5, 35, true, true]);
      await seen(p, [[w.x + 4, w.y - 4]], [BAR], 'the focused title bar');
      await showsWindow(p, w.x, w.y, 200, 120, 'ff00ff', 'the window in its frame');
      assert.equal(await p.evaluate(() => window.g.shell().querySelector('.frame .title').textContent), 'alpha');
      // The title bar drags it.
      await p.mouse.move(w.x + 50, w.y - 15);
      await p.mouse.down();
      await p.mouse.move(w.x + 150, w.y + 35, { steps: 5 });
      await p.mouse.move(w.x + 250, w.y + 85, { steps: 5 });
      await p.mouse.up();
      w = await windowWhen(p, 'alpha', (x) => x.x === 205, 'dragged');
      assert.deepEqual([w.x, w.y], [205, 135]);
      await showsWindow(p, 205, 135, 200, 120, 'ff00ff', 'dragged');
      // Its bottom right corner resizes it; the client draws at the size asked.
      await p.mouse.move(w.x + 200 + 2, w.y + 120 + 2);
      await p.mouse.down();
      await p.mouse.move(w.x + 250 + 2, w.y + 150 + 2, { steps: 4 });
      await p.mouse.move(w.x + 300 + 2, w.y + 180 + 2, { steps: 4 });
      await p.mouse.up();
      // Sizes with resizing as the pointer goes (the next once the client has the last: the final size may come only
      // with the configure after the release), then the final one without.
      await until(p, 'a', /^configure \d+ \d+ resizing,activated\ndrawn \d+ \d+$/);
      await until(p, 'a', /^configure 300 180 activated$/);
      await until(p, 'a', /^drawn 300 180$/);
      w = await windowWhen(p, 'alpha', (x) => x.width === 300, 'resized');
      await showsWindow(p, 205, 135, 300, 180, 'ff00ff', 'resized');
      // A double click on the title bar: maximized in the container less the panel.
      await p.mouse.dblclick(w.x + 50, w.y - 15);
      w = await windowWhen(p, 'alpha', (x) => x.state === 'maximized', 'maximized');
      assert.deepEqual([w.x, w.y, w.width, w.height], [0, 30, 1000, 700 - 36 - 30]);
      // The buttons: restore, minimize; the panel shows it again; close.
      await clickIn(p, ...(await button(p, w, 'maximize')));
      w = await windowWhen(p, 'alpha', (x) => x.state === 'normal' && x.width === 300, 'restored');
      assert.deepEqual([w.x, w.y], [205, 135]);
      await clickIn(p, ...(await button(p, w, 'minimize')));
      w = await windowWhen(p, 'alpha', (x) => x.state === 'minimized', 'minimized');
      await seen(p, [[w.x + 50, w.y + 50]], [[0x20, 0x20, 0x20]], 'nothing where it was');
      assert.equal(await p.evaluate(() => window.g.shell().querySelector('.panel button').className), 'minimized');
      // By keyboard: the panel's button, Enter.
      await p.locator('#screen .panel button').focus();
      await p.keyboard.press('Enter');
      w = await windowWhen(p, 'alpha', (x) => x.state === 'normal' && x.focused, 'shown again from the panel');
      assert.equal(await p.evaluate(() => window.g.shell().querySelector('.panel button').getAttribute('aria-pressed')), 'true');
      await showsWindow(p, 205, 135, 300, 180, 'ff00ff', 'shown again');
      // Kiosk: one window, fullscreen: no frame, no panel.
      await p.evaluate((id) => window.box.display.update(id, { state: 'fullscreen' }), w.id);
      await windowWhen(p, 'alpha', (x) => x.state === 'fullscreen', 'fullscreen');
      await p.waitForFunction(() => window.g.shell().querySelector('.panel').hidden && !window.g.shell().querySelector('.frame'));
      await showsWindow(p, 0, 0, 1000, 700, 'ff00ff', 'fullscreen');
      await p.evaluate((id) => window.box.display.update(id, { state: 'normal' }), w.id);
      w = await windowWhen(p, 'alpha', (x) => x.state === 'normal', 'normal again');
      await p.waitForFunction(() => !window.g.shell().querySelector('.panel').hidden && window.g.shell().querySelector('.frame'));
      await clickIn(p, ...(await button(p, w, 'close')));
      await until(p, 'a', /^close$/);
      await p.waitForFunction(() => !window.g.shell().querySelector('.frame') && !window.g.shell().querySelector('.panel button'));
      console.log(`  attach() with the shell ${attached} ms`);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('no default shell (shell: false): box.display.update() and onWindows are a shell of the page\'s own', async () => {
      const p = await open({ viewport: { width: 900, height: 700 } });
      await start(p);
      await p.evaluate(() => {
        window.g.told = [];
        window.box.display.onWindows((list) => window.g.told.push(list.map((w) => `${w.title} ${w.x},${w.y} ${w.state}`).join('; ')));
        return window.box.display.attach(window.g.container(800, 600), { shell: false });
      });
      assert.equal(await p.evaluate(() => window.g.shell().querySelectorAll('.panel, .frame').length), 0);
      await python(p, 'b', ['bare', 'org.example.bare', '160', '100', '00ffff']);
      await until(p, 'b', /^mapped$/);
      const w = await windowWhen(p, 'bare', () => true, 'mapped');
      assert.deepEqual([w.x, w.y, w.decorated], [0, 0, true]);
      await p.evaluate((id) => window.box.display.update(id, { x: 300, y: 200 }), w.id);
      await showsWindow(p, 300, 200, 160, 100, '00ffff', 'moved by update()');
      await p.waitForFunction(() => window.g.told.includes('bare 300,200 normal'));
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'b', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('default shell in a frame on another origin: drawn in the frame\'s document; its title bar drags there', async () => {
      const p = await open({ viewport: { width: 1000, height: 700 } });
      await start(p, true);
      await p.evaluate(() => window.box.display.attach(window.g.container(900, 600)));
      await python(p, 'f', ['framed', 'org.example.framed', '200', '120', 'ffff00']);
      await until(p, 'f', /^mapped$/);
      let w = await windowWhen(p, 'framed', () => true, 'mapped');
      await seen(p, [[w.x + 4, w.y - 4]], [BAR], 'the title bar in the frame');
      await showsWindow(p, w.x, w.y, 200, 120, 'ffff00', 'the window in the frame');
      if (browserName === 'firefox') console.log("  dragging in the frame not tried: Playwright's Firefox sends no mouse events into a cross-origin iframe");
      else {
        await p.mouse.move(w.x + 50, w.y - 15);
        await p.mouse.down();
        await p.mouse.move(w.x + 150, w.y + 85, { steps: 8 });
        await p.mouse.up();
        w = await windowWhen(p, 'framed', (x) => x.x === 105, 'dragged in the frame');
        await showsWindow(p, w.x, w.y, 200, 120, 'ffff00', 'dragged in the frame');
      }
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'f', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });

    for (const where of ['page', 'frame']) {
      await step(`clipboard with real keys (${where}): Ctrl+V of the page's text into the box, a copy in the box into a textarea`, async () => {
        if (where === 'frame' && browserName === 'firefox') {
          console.log("  not tried: Playwright's Firefox sends no key events into a cross-origin iframe");
          return;
        }
        const p = await open({ viewport: { width: 1000, height: 800 } });
        await start(p, where === 'frame');
        await p.evaluate(async () => {
          await window.box.display.attach(window.g.container(900, 600));
          window.g.text();
        });
        const text = p.locator('#text');
        const clip = async (value) => {
          await text.fill(value);
          await text.focus();
          await p.keyboard.press('ControlOrMeta+KeyA');
          await p.keyboard.press('ControlOrMeta+KeyC');
        };
        // Into the box: the page's text, pasted where a program has the keyboard.
        await python(p, 'paster', ['paster', 'org.example.paster', '200', '100', 'ff00ff', '--paste']);
        await until(p, 'paster', /^mapped$/);
        const pw = await windowWhen(p, 'paster', () => true, 'mapped');
        await clip('from the page');
        await clickIn(p, pw.x + 20, pw.y + 20);
        await p.keyboard.press('ControlOrMeta+KeyV');
        await until(p, 'paster', /^paste from the page$/);
        // Out of the box: a program that copies at a key; the textarea's paste has it.
        await python(p, 'copier', ['copier', 'org.example.copier', '200', '100', '00ffff', '--copy-key', 'from the box']);
        await until(p, 'copier', /^mapped$/);
        const cw = await windowWhen(p, 'copier', () => true, 'mapped');
        await clickIn(p, cw.x + 20, cw.y + 20);
        await p.keyboard.press('KeyC');
        await until(p, 'copier', /^copy$/);
        await p.waitForTimeout(300);
        await text.fill('');
        await text.focus();
        await p.keyboard.press('ControlOrMeta+KeyV');
        await p.waitForFunction(() => document.getElementById('text').value === 'from the box', null, { timeout: 10000 }).catch(async () => {
          throw new Error(`the textarea has ${JSON.stringify(await text.inputValue())}, not the box's copy`);
        });
        // A gesture elsewhere on the page is none for the box: the program copies again (a key the embedder injects)
        // while the textarea has the keyboard and its keys are fresh, and the system's clipboard keeps the page's text.
        if (where === 'page') {
          await clip("the page's own");
          await p.evaluate(() => window.box.display.input([{ type: 'key', key: 'KeyC', pressed: true }, { type: 'key', key: 'KeyC', pressed: false }]));
          await until(p, 'copier', /^copy$[^]*^copy$/);
          await p.waitForTimeout(300);
          await text.fill('');
          await text.focus();
          await p.keyboard.press('ControlOrMeta+KeyV');
          await p.waitForFunction(() => document.getElementById('text').value !== '', null, { timeout: 10000 });
          const kept = await text.inputValue();
          if (kept !== "the page's own") throw new Error(`a program put ${JSON.stringify(kept)} on the system's clipboard while the keyboard was elsewhere on the page`);
        }
        // sdl3-demo, where its program package has its Ctrl+C and Ctrl+V (apps-g4 on).
        if (await has('/usr/bin/sdl3-demo')) {
          await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['160', '120', 'ffff00']));
          await until(p, 'sdl', /^presented 160 120$/);
          const sw = await windowWhen(p, 'sdl3-demo', () => true, 'mapped');
          await clickIn(p, sw.x + 20, sw.y + 20);
          await p.keyboard.press('ControlOrMeta+KeyC');
          const copied = await until(p, 'sdl', /^copy$/, 5000).then(() => true, () => false);
          if (!copied) console.log('  sdl3-demo: its Ctrl+C does nothing (a program package before apps-g4): not tried');
          else {
            await p.waitForTimeout(300);
            await text.fill('');
            await text.focus();
            await p.keyboard.press('ControlOrMeta+KeyV');
            await p.waitForFunction(() => document.getElementById('text').value === 'copied by sdl3-demo', null, { timeout: 10000 });
            await clip('to sdl3-demo');
            await clickIn(p, sw.x + 20, sw.y + 20);
            await p.keyboard.press('ControlOrMeta+KeyV');
            await until(p, 'sdl', /^paste to sdl3-demo$/);
          }
        }
        await p.evaluate(() => window.box.shutdown());
      });
    }

    const hiDpi = await open({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 2 });
    if ((await hiDpi.evaluate(() => devicePixelRatio)) !== 2) skip('default shell at devicePixelRatio 2', 'this browser of Playwright has no devicePixelRatio but 1');
    else await step('default shell at devicePixelRatio 2: the title bar meets the window without a blended device pixel', async () => {
      const p = hiDpi;
      await start(p);
      await p.evaluate(() => window.box.display.attach(window.g.container(600, 400)));
      await python(p, 'hi', ['hi', 'org.example.hi', '100', '60', 'ff0000', '--scale', '2']);
      await until(p, 'hi', /^mapped$/);
      const w = await windowWhen(p, 'hi', () => true, 'mapped');
      // windows() is in output pixels (device pixels here), as the screenshot is.
      await seen(p, [[w.x + 10, w.y - 1], [w.x + 10, w.y]], [BAR, [255, 0, 0]], 'either side of the title bar\'s bottom edge');
      await p.evaluate(() => window.box.shutdown());
    });

    await step('default shell, numbers: a 1280 x 800 window dragged (nothing drawn again) and resized; the times per frame', async () => {
      const p = await open({ viewport: { width: 1400, height: 900 } });
      await start(p);
      const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
      await p.evaluate(() => window.box.display.attach(window.g.container(1400, 900)));
      const worker = await painter;
      // The C client draws each size in a few ms (the Python one takes hundreds): where the program package has its --resize (apps-g4 on).
      const c = await p.evaluate(async () => new TextDecoder('latin1').decode(await window.box.readFile('/usr/bin/wl-client').catch(() => new Uint8Array(0))).includes('--maximize'));
      const args = ['big', 'org.example.big', '1280', '800', '808080', '--resize'];
      if (c) await p.evaluate((a) => window.g.run('big', '/usr/bin/wl-client', a), args);
      else await python(p, 'big', args);
      await until(p, 'big', /^mapped$/);
      const w = await windowWhen(p, 'big', () => true, 'mapped');
      await showsWindow(p, w.x, w.y, 1280, 800, '808080', 'the big window');
      const draws = () => worker.evaluate(() => self.h5boxPainter.draws);
      const layouts = () => p.evaluate(() => document.querySelector('#screen > div').h5boxLayouts.slice());
      const drawn = await draws();
      const steps = 60;
      const t0 = await p.evaluate(() => performance.now());
      await p.mouse.move(w.x + 300, w.y - 15);
      await p.mouse.down();
      for (let i = 1; i <= steps; i++) await p.mouse.move(w.x + 300 + i * 2, w.y - 15 + i);
      await p.mouse.up();
      const moved = await windowWhen(p, 'big', (x) => x.x === w.x + 2 * steps, 'dragged');
      const t1 = await p.evaluate(() => performance.now());
      assert.equal(await draws(), drawn, 'a move draws nothing again');
      const during = (await layouts()).filter((l) => l.at >= t0 && l.at <= t1);
      console.log(`  drag of a 1280x800 window: ${steps} moves, ${during.length} layouts in ${Math.round(t1 - t0)} ms (${Math.round((during.length * 1000) / (t1 - t0))} a second), each on the page ${round(median(during.map((l) => l.ms)))} ms (max ${round(Math.max(...during.map((l) => l.ms)))}), no draws`);
      // Resized by its top left corner (its bottom right one is off the container): configures, and the client
      // draws each size.
      const before = (await p.evaluate(() => window.g.outs.big.text)).split('\n').length;
      const t2 = performance.now();
      await p.mouse.move(moved.x - 3, moved.y - 33);
      await p.mouse.down();
      for (let i = 1; i <= 30; i++) await p.mouse.move(moved.x - 3 + i * 4, moved.y - 33 + i * 3);
      await p.mouse.up();
      await until(p, 'big', /^configure 1160 710 activated$/);
      const ms = Math.round(performance.now() - t2);
      const lines = (await p.evaluate(() => window.g.outs.big.text)).split('\n').slice(before);
      const drawnSizes = lines.filter((l) => l.startsWith('drawn')).length;
      const f = (await worker.evaluate(() => self.h5boxFrames)).slice(-drawnSizes);
      console.log(`  interactive resize (${c ? 'wl-client' : 'the Python client'}): ${drawnSizes} sizes drawn in ${ms} ms (${Math.round((drawnSizes * 1000) / ms)} a second); per draw, converting ${round(median(f.map((x) => x.convert)))} ms, into the canvas ${round(median(f.map((x) => x.put)))} ms`);
      // The right and bottom edges stayed where they were.
      const resized = await windowWhen(p, 'big', (x) => x.width === 1160, 'resized');
      assert.deepEqual([resized.x + resized.width, resized.y + resized.height], [moved.x + 1280, moved.y + 800]);
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'big', /^close$/);
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
  }
}
