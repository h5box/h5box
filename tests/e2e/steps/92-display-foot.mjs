// foot, the terminal (tools/toolchain/build-foot.sh, docs/display.md), on a page with the default shell: an image of
// its own (mkrootfs names foot, which no other image has), written next to the demo's while the step runs. In this
// page and in a frame on another origin, with Playwright's real mouse and keyboard: typing runs commands in bash,
// ls --color and vim draw; the frame's corner dragged, the shell has the new rows and columns; the wheel scrolls back;
// copy and paste go through the system's clipboard (Ctrl+Shift+V and Shift+Insert, a selection with the mouse,
// Ctrl+Shift+C and Ctrl+Insert); the cursor over the grid is foot's (cursor-shape), a client's image is a data: URL
// the frame's policy lets through; closed with the frame's button, the shell gets SIGHUP. At devicePixelRatio 2 the
// page shows foot's pixels as box.display.screenshot() has them (nothing scaled). Then the numbers: start to first
// frame, cat of 1 MB, key to frame, memory beside sdl3-demo. Playwright's Firefox delivers no input into a
// cross-origin iframe and has no devicePixelRatio but 1: those parts are skipped there, with the reason.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { keysFor, WAYLAND_CLIENT_PY } from '../../integration/display-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

const PROGRAMS = ['busybox', 'bash', 'coreutils', 'vim', 'foot', 'python3', 'sdl3-demo'];

/** In the page: boot() with foot's image, a fixed container, programs whose output is kept, a textarea. */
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
    run(name, path, args, env) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(path, args, { env, onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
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
  const missing = ['foot.wasm', 'foot-data.tar.gz', ...PROGRAMS.filter((p) => p !== 'foot').map((p) => `${p}.wasm`)].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('foot on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/build-foot.sh, foot-data.mjs)`);
    return;
  }
  // The image next to the demo's (demo/e2e-* is the steps' own, .gitignore), under a name of this run: another
  // browser may share the tree, and remove its own when done.
  const IMAGE = `demo/e2e-foot-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: PROGRAMS }) });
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
  const windows = (p) => p.evaluate(() => window.box.display.windows());
  const windowWhen = async (p, title, test, what) => {
    let w;
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await windows(p)).find((x) => x.title === title);
      if (w && test(w)) return w;
    }
    throw new Error(`${what}: the window ${title} is ${JSON.stringify(w)}`);
  };
  /** Waits for `file` in the box to hold what `test` likes, and gives its text. */
  const fileThat = async (p, file, test, ms = 30000) => {
    let text = null;
    for (const end = performance.now() + ms; performance.now() < end; await p.waitForTimeout(50)) {
      text = await p.evaluate(async (f) => ((await window.box.exists(f)) ? window.box.readFile(f, 'utf-8') : null), file);
      if (text !== null && test(text)) return text;
    }
    throw new Error(`${file}: ${JSON.stringify(text)} after ${ms} ms; foot printed:\n${await p.evaluate(() => window.g.outs.foot?.text)}`);
  };
  /** Types `text` with the real keyboard: a press of each character's key, with Shift where the US keymap has it so. */
  const type = async (p, text) => {
    for (const ch of text) {
      const [first, second] = keysFor(ch);
      await p.keyboard.press(first.key === 'ShiftLeft' ? `Shift+${second.key}` : first.key);
    }
  };
  /** The window's picture (box.display.screenshot), as base64: what changed between two. */
  const picture = (p, id) => p.evaluate(async (id) => btoa(String.fromCharCode(...(await window.box.display.screenshot({ window: id })))), id);
  /** Waits until the window's picture stops changing (two the same, 200 ms apart), and gives it. */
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
  /** The page's pixels at device pixels `x0`..`x0 + w`, `y0`..`y0 + h` (the page's screenshot) and the same of box.display.screenshot(). */
  const both = (p, png, x0, y0, w, h) =>
    p.evaluate(
      async ([png, x0, y0, w, h]) => {
        const read = async (bytes) => {
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
          g.drawImage(bitmap, 0, 0);
          return Array.from(g.getImageData(x0, y0, w, h).data);
        };
        return [await read(Uint8Array.from(atob(png), (c) => c.charCodeAt(0))), await read(await window.box.display.screenshot())];
      },
      [png, x0, y0, w, h],
    );
  /**
   * boot() with the display enabled and attached (the default shell) in a container of `w` × `h`: in this page, or in a
   * frame on another origin (`frame`), which goes into the container at boot where the browser cannot move it there.
   */
  const start = async (p, frame, w = 1000, h = 700) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, image, movable, w, h, client]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.writeFile('/tmp/wl.py', client);
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(w, h));
        window.g.text();
      },
      [frame ? frameUrl : null, IMAGE, movable, w, h, WAYLAND_CLIENT_PY],
    );
  };
  /** foot running bash (no files of its own, a prompt of the test's); its window once it has drawn. */
  const foot = async (p) => {
    const t0 = await p.evaluate(() => window.g.now());
    await p.evaluate(() => window.g.run('foot', '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: '$ ' }));
    const w = await windowWhen(p, 'foot', (x) => x.width > 0, 'foot started');
    return { w, t0 };
  };
  /**
   * A click at `x`, `y`, then until the screen has the focus (its element, or the input method's textarea in it, foot
   * having text input enabled): in a frame on another origin, Chromium moves the keyboard there a little after the
   * click (keys pressed at once went to the page, and a command lost its first letter).
   */
  const clickToScreen = async (p, x, y) => {
    await clickIn(p, x, y);
    const doc = p.frames().find((f) => f.url().startsWith(frameUrl)) ?? p.mainFrame();
    await doc.waitForFunction(() => document.hasFocus() && [...document.querySelectorAll('div')].find((d) => d.shadowRoot)?.shadowRoot.activeElement?.closest('.screen'), null, { timeout: 10000 });
  };
  /** A click in the window's grid, away from text: it has the keyboard. */
  const focus = (p, w) => clickToScreen(p, w.x + w.width - 20, w.y + w.height - 20);
  /** The device pixels of the page's screenshot that look blue (ls's directories). */
  const bluish = async (p, w) =>
    p.evaluate(
      async ([png, w]) => {
        const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: 'image/png' }));
        const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
        g.drawImage(bitmap, 0, 0);
        const d = g.getImageData(w.x, w.y, w.width, w.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) if (d[i + 2] > 120 && d[i + 2] > d[i] + 60) n++;
        return n;
      },
      [(await p.screenshot()).toString('base64'), w],
    );

  try {
    for (const where of ['page', 'frame']) {
      const p = await open({ viewport: { width: 1100, height: 800 } });
      const noInput = where === 'frame' && browserName === 'firefox';
      let w;
      /** A cell of foot's grid in output pixels: its window is 80 x 24 of them at first. */
      let cell;
      await step(`foot (${where}): starts in the shell's frame${noInput ? '' : '; real keys run commands in bash, ls --color and vim draw'}`, async () => {
        await start(p, where === 'frame');
        ({ w } = await foot(p));
        assert.equal(w.decorated, true);
        cell = { width: w.width / 80, height: w.height / 24 };
        if (noInput) return;
        await focus(p, w);
        await type(p, 'echo typed-on-a-page > /tmp/typed\n');
        assert.equal(await fileThat(p, '/tmp/typed', (t) => t.length > 0), 'typed-on-a-page\n');
        const before = await bluish(p, w);
        await type(p, 'ls --color=always /\n');
        await settled(p, w.id);
        assert.ok((await bluish(p, w)) > before + 50, 'ls drew its directories in blue');
        await type(p, 'vim /tmp/v.txt\n');
        await p.waitForTimeout(1500);
        await type(p, 'ihello from vim');
        await p.keyboard.press('Escape');
        await type(p, ':wq\n');
        assert.equal(await fileThat(p, '/tmp/v.txt', (t) => t.length > 0), 'hello from vim\n');
      });
      if (noInput) skip(`foot (${where}): typing, the cursor, resizing, the wheel, the clipboard, closing`, "Playwright's Firefox delivers no input into a cross-origin iframe");
      else {
        await step(`foot (${where}): the cursor over its grid is foot's (wp_cursor_shape_v1 text); a client's image is a data: URL there`, async () => {
          // The screen's element, in the page's document or the frame's (where Playwright reaches into it).
          const doc = where === 'page' ? p : p.frames().find((f) => f.url().startsWith(frameUrl));
          const cursor = () => doc.evaluate(() => getComputedStyle([...document.querySelectorAll('div')].find((d) => d.shadowRoot).shadowRoot.querySelector('.screen')).cursor);
          const cursorWhen = async (test) => {
            let c = await cursor();
            for (let i = 0; i < 100 && !test(c); i++) c = (await p.waitForTimeout(30), await cursor());
            return c;
          };
          await p.mouse.move(w.x + 100, w.y + 100);
          await p.mouse.move(w.x + 110, w.y + 110);
          assert.equal(await cursorWhen((c) => c === 'text'), 'text');
          await p.evaluate(() => window.g.run('cur', '/usr/bin/python3', ['/tmp/wl.py', 'cur', 'org.example.cur', '120', '80', 'ff00ff', '--cursor']));
          const cw = await windowWhen(p, 'cur', () => true, 'the client with a cursor');
          await p.mouse.move(cw.x + 30, cw.y + 30);
          await p.mouse.move(cw.x + 40, cw.y + 40);
          // A 4 x 4 image, its hotspot at (1, 1); in a frame, its policy lets the data: URL through.
          // (Chromium gives the resolution back as 1dppx.)
          assert.match(await cursorWhen((c) => c.startsWith('image-set')), /^image-set\(url\("data:image\/png;base64,[^"]+"\) 1(x|dppx)\) 1 1, default$/);
          await p.evaluate(async () => window.box.display.close((await window.box.display.windows()).find((x) => x.title === 'cur').id));
        });
        await step(`foot (${where}): its frame's corner dragged, the shell has the new rows and columns (SIGWINCH)`, async () => {
          await focus(p, w);
          await type(p, "trap 'echo winch >> /tmp/winch' WINCH; stty size > /tmp/size\n");
          assert.equal(await fileThat(p, '/tmp/size', (t) => t.length > 0), '24 80\n');
          // The bottom right corner of the frame (5 pixels of border around the window).
          await p.mouse.move(w.x + w.width + 2, w.y + w.height + 2);
          await p.mouse.down();
          await p.mouse.move(w.x + w.width - 150, w.y + w.height - 100, { steps: 10 });
          await p.mouse.up();
          let after = await windowWhen(p, 'foot', (x) => x.width < w.width, 'resized');
          // The drag's last size: foot tells the shell once the size has stayed a while (resize-delay-ms, 100 ms).
          for (let i = 0; i < 50; i++) {
            await p.waitForTimeout(200);
            const now = (await windows(p)).find((x) => x.title === 'foot');
            if (now.width === after.width && now.height === after.height) break;
            after = now;
          }
          await p.waitForTimeout(300);
          await fileThat(p, '/tmp/winch', (t) => t.includes('winch'));
          await focus(p, after);
          await type(p, 'stty size > /tmp/size\n');
          assert.equal(await fileThat(p, '/tmp/size', (t) => t.length > 0 && t !== '24 80\n'), `${after.height / cell.height} ${after.width / cell.width}\n`);
          w = after;
        });
        await step(`foot (${where}): the wheel scrolls back through what went past, and down again`, async () => {
          await focus(p, w);
          await type(p, 'seq 1 300\n');
          const bottom = await settled(p, w.id);
          await p.mouse.move(w.x + 100, w.y + 100);
          await p.mouse.wheel(0, -400);
          const up = await settled(p, w.id);
          assert.notEqual(up, bottom, 'scrolled back');
          await p.mouse.wheel(0, 4000);
          assert.equal(await settled(p, w.id), bottom, 'at the bottom again');
        });
        await step(`foot (${where}): copy and paste through the system's clipboard: Ctrl+Shift+V, Shift+Insert, a selection with the mouse, Ctrl+Shift+C, Ctrl+Insert`, async () => {
          const text = p.locator('#text');
          const clip = async (value) => {
            await text.fill(value);
            await text.focus();
            await p.keyboard.press('ControlOrMeta+KeyA');
            await p.keyboard.press('ControlOrMeta+KeyC');
          };
          const pasted = async () => {
            await text.fill('');
            await text.focus();
            await p.keyboard.press('ControlOrMeta+KeyV');
            await p.waitForFunction(() => document.getElementById('text').value !== '', null, { timeout: 10000 }).catch(() => {});
            return text.inputValue();
          };
          await clip('echo pasted-from-the-page > /tmp/pasted');
          await focus(p, w);
          await p.keyboard.press('Control+Shift+KeyV');
          await p.keyboard.press('Enter');
          assert.equal(await fileThat(p, '/tmp/pasted', (t) => t.length > 0), 'pasted-from-the-page\n');
          // Shift+Insert as well (foot.ini binds it to the clipboard, there being no primary selection).
          await clip('echo by-shift-insert > /tmp/si');
          await focus(p, w);
          await p.keyboard.press('Shift+Insert');
          await p.keyboard.press('Enter');
          assert.equal(await fileThat(p, '/tmp/si', (t) => t.length > 0), 'by-shift-insert\n');
          // A word alone on the first row, selected with the mouse: on the clipboard as the button goes up.
          await type(p, 'clear; echo copy-me\n');
          await settled(p, w.id);
          const y = w.y + cell.height / 2;
          await p.mouse.move(w.x + 1, y);
          await p.mouse.down();
          await p.mouse.move(w.x + 4 * cell.width, y, { steps: 3 });
          await p.mouse.move(w.x + 7 * cell.width - 1, y, { steps: 2 });
          await p.mouse.up();
          await p.waitForTimeout(300);
          assert.equal(await pasted(), 'copy-me');
          // The page's text on the clipboard again; foot's Ctrl+Shift+C (its selection is still there) puts it back.
          await clip('other');
          // Back to foot by its title bar (30 pixels above the window): a click in the grid would clear the selection.
          await clickToScreen(p, w.x + 40, w.y - 15);
          await p.keyboard.press('Control+Shift+KeyC');
          await p.waitForTimeout(300);
          assert.equal(await pasted(), 'copy-me');
          // And Ctrl+Insert, which no browser keeps for itself.
          // Not within 400 ms of the last press on the title bar: two would maximize the window.
          await p.waitForTimeout(500);
          await clip('other again');
          await clickToScreen(p, w.x + 40, w.y - 15);
          await p.keyboard.press('Control+Insert');
          await p.waitForTimeout(300);
          assert.equal(await pasted(), 'copy-me');
        });
        await step(`foot (${where}): closed with the frame's button, it ends and the shell gets SIGHUP`, async () => {
          await focus(p, w);
          await type(p, `exec sh -c 'trap "echo hup > /tmp/hup; exit" HUP; echo ready > /tmp/ready; while :; do sleep 1; done'\n`);
          await fileThat(p, '/tmp/ready', (t) => t === 'ready\n');
          // The close button is the title bar's last (shell.ts): 28 pixels wide, 4 from its right end.
          w = await windowWhen(p, 'foot', (x) => x.state === 'normal', 'foot as it is now');
          await clickIn(p, w.x + w.width - 18, w.y - 15);
          await p.waitForFunction(() => window.g.outs.foot.code !== null, null, { timeout: 30000 });
          assert.equal(await fileThat(p, '/tmp/hup', (t) => t.length > 0), 'hup\n');
        });
      }
      await p.evaluate(() => window.box.shutdown());
    }

    // At devicePixelRatio 2, the scale 2; at 1.5, foot draws at 1.5 itself (wp_fractional_scale_v1), which the page
    // shows one for one (page.ts places the canvas in device pixels).
    for (const dpr of [2, 1.5]) {
      const hiDpi = await open({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: dpr });
      if ((await hiDpi.evaluate(() => devicePixelRatio)) !== dpr) skip(`foot at devicePixelRatio ${dpr}`, `this browser of Playwright has no devicePixelRatio ${dpr}`);
      else await step(`foot at devicePixelRatio ${dpr}: its text drawn at device pixels, as box.display.screenshot() has it`, async () => {
        const p = hiDpi;
        await start(p, false);
        const { w } = await foot(p);
        // At the scale: its pixels of the same 80 x 24 cells, more of them than at 1.
        assert.ok(w.width / 80 >= 9 * dpr - 1, `a window of ${w.width} x ${w.height} output pixels`);
        assert.equal((await p.evaluate(() => window.box.display.windows()))[0].width, w.width);
        await settled(p, w.id);
        const png = (await p.screenshot()).toString('base64');
        const [page, own] = await both(p, png, w.x, w.y, 200, 36);
        const differ = page.filter((v, i) => Math.abs(v - own[i]) > 2).length;
        assert.ok(own.some((v, i) => i % 4 === 0 && v > 150), 'the prompt is in the region');
        assert.equal(differ, 0, 'the page shows the buffer pixel for pixel');
        await hiDpi.evaluate(() => window.box.shutdown());
      });
    }

    for (const dpr of [1, 1.5]) {
      const label = dpr === 1 ? '' : ` at devicePixelRatio ${dpr}`;
      const p = await open({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: dpr });
      if ((await p.evaluate(() => devicePixelRatio)) !== dpr) {
        skip(`foot, numbers${label}`, `this browser of Playwright has no devicePixelRatio ${dpr}`);
        continue;
      }
      await step(`foot, numbers${label}: start to first frame, cat of 1 MB (time, frames a second, a frame's parts), key to frame, memory beside sdl3-demo`, async () => {
        const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
        await start(p, false);
        const worker = await painter;
        const frames = () => worker.evaluate(() => self.h5boxFrames.slice());
        const { w, t0 } = await foot(p);
        let f = [];
        for (const end = performance.now() + 30000; !(f = await frames()).some((x) => x.at > t0) && performance.now() < end; ) await p.waitForTimeout(10);
        const first = Math.round(f.find((x) => x.at > t0).at - t0);
        await p.evaluate(() => window.box.writeFile('/tmp/big.txt', Array.from({ length: 16384 }, (_, i) => `line ${String(i).padStart(6, '0')} ${'x'.repeat(49)}`).join('\n') + '\n'));
        // The mouse goes by CSS pixels: the window's place and size in them.
        await focus(p, { ...w, x: w.x / dpr, y: w.y / dpr, width: w.width / dpr, height: w.height / dpr });
        await type(p, 'clear\n');
        await settled(p, w.id);
        const drawsBefore = await worker.evaluate(() => self.h5boxPainter.draws);
        const c0 = await p.evaluate(() => window.g.now());
        await type(p, 'cat /tmp/big.txt; echo done > /tmp/cat-done\n');
        await fileThat(p, '/tmp/cat-done', (t) => t.length > 0, 120000);
        const catMs = Math.round((await p.evaluate(() => window.g.now())) - c0);
        const draws = (await worker.evaluate(() => self.h5boxPainter.draws)) - drawsBefore;
        // The parts of the frames of foot's window meanwhile (the painter keeps the last 64).
        const parts = (await frames()).filter((x) => x.at > c0 && x.width > 300);
        // Key to frame: a key, then the first frame put into the canvas after it, shown at the page's next frame.
        const lat = [];
        for (let i = 0; i < 15; i++) {
          await p.waitForTimeout(150);
          const k = await p.evaluate(() => window.g.now());
          await p.keyboard.press('KeyX');
          let got;
          for (const end = performance.now() + 5000; !(got = (await frames()).find((x) => x.at > k && x.shown !== undefined)) && performance.now() < end; ) await p.waitForTimeout(5);
          if (got) lat.push(got.at + got.shown - k);
        }
        const usage = async (comm) => (await p.evaluate(() => window.box.usage())).processes.filter((x) => x.comm === comm).reduce((n, x) => n + x.memoryBytes, 0);
        const footMem = await usage('foot');
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['640', '400', '00ffff']));
        await windowWhen(p, 'sdl3-demo', () => true, 'sdl3-demo started');
        await p.waitForTimeout(500);
        const sdlMem = await usage('sdl3-demo');
        const size = (f) => fs.statSync(path.join(apps, f)).size;
        const gz = (f) => gzipSync(fs.readFileSync(path.join(apps, f)), { level: 9 }).length;
        console.log(`  foot${label}: window ${w.width} x ${w.height} pixels; first frame ${first} ms after the call; cat of 1 MB ${catMs} ms with ${draws} frames drawn (${Math.round((draws * 1000) / catMs)} a second; converting ${round(median(parts.map((x) => x.convert)))} ms, into the canvas ${round(median(parts.map((x) => x.put)))} ms a frame); key to frame shown ${round(median(lat))} ms (${lat.length} keys, ${round(Math.min(...lat))}-${round(Math.max(...lat))}); memory: foot ${Math.round(footMem / 1048576)} MiB, sdl3-demo (640 x 400) ${Math.round(sdlMem / 1048576)} MiB`);
        console.log(`  foot.wasm ${size('foot.wasm')} bytes (gzip -9 ${gz('foot.wasm')}), foot-data.tar.gz ${size('foot-data.tar.gz')} bytes`);
        await p.evaluate(() => window.box.shutdown());
      });
    }
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
