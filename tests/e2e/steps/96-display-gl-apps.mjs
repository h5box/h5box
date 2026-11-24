// Real programs on OpenGL ES (docs/gui.md 二期第 2 步): raylib-demo (raylib 6.2 on GLFW's Wayland backend) and imgui-demo
// (Dear ImGui's own SDL3 + OpenGL 3 example, on OpenGL ES 3.0), on an image of the step's own (mkrootfs names them; no
// other image has them), written next to the demo's while the step runs. On a page and in a frame on another origin:
// their windows' frames on the page and in box.display.screenshot() with the colours they draw, a click and a key take
// effect (raylib: the ball where it was clicked, Space changes the background; ImGui: a click on "Demo Window" closes
// the demo's window, the arrow keys back to that checkbox and Space open it again), and the program exits when its window is closed. Then the
// numbers: frame times and CPU, start to the first frame, key to frame, the snapshots of state ImGui's frames need.
// Where workers have no WebGL (Playwright's WebKit) the step says so and stops: GL there is 95-display-gl's business.
// Playwright's Firefox delivers no input into a cross-origin iframe: those checks are skipped there, saying so.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** In the page: boot() with the step's image, a fixed container, programs whose output is kept. */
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
      const o = (this.outs[name] = { text: '', code: null, started: performance.now() });
      window.box.run(path, args, { onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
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

/** Whether a dedicated worker of `page` gets a WebGL 2 context. */
const workerWebGl = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve) => {
        const src = "postMessage(typeof OffscreenCanvas === 'function' && !!new OffscreenCanvas(1, 1).getContext('webgl2'))";
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
        w.onmessage = (e) => {
          resolve(e.data);
          w.terminate();
        };
        w.onerror = () => resolve(false);
      }),
  );

/** A Firefox that has WebGL: on an X server of the step's own (Xvfb), as 95-display-gl does; null if there is none. */
async function firefoxWithDisplay() {
  const xvfb = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((f) => fs.existsSync(f));
  if (!xvfb) return null;
  const display = `:${90 + Math.floor(Math.random() * 400)}`;
  const server = spawn(xvfb, [display, '-screen', '0', '1600x1200x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1000));
  const playwright = createRequire(import.meta.url)('playwright');
  const browser = await playwright.firefox.launch({ env: { ...process.env, DISPLAY: display } });
  return { browser, close: async () => (await browser.close(), server.kill()) };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const near = (got, want, d = 6) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
/** raylib-demo's colours: its backgrounds, the ball's (a click steps to the next), the orange rectangle at (12, 300). */
const RL = { backgrounds: [[245, 245, 245], [80, 80, 80]], balls: [[190, 33, 55], [0, 82, 172], [0, 158, 47]], orange: [255, 161, 0] };
/** imgui-demo: its window's title, the clear colour (0.45, 0.55, 0.60), and where the "Demo Window" checkbox is (its own window at 60, 60). */
const IG = { title: 'Dear ImGui SDL3+OpenGL3 example', clear: [115, 140, 153], checkbox: [77, 113], demo: [900, 400] };
/**
 * How long, in ms, a click or a key is held: raylib reads the state of the buttons and keys once a frame, and a press
 * and release in the same frame (Playwright's, by default) is never "pressed" for it.
 */
const HOLD = 60;

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const have = (f) => fs.existsSync(path.join(apps, f));
  const raylib = have('raylib-demo.wasm');
  const imgui = have('imgui-demo.wasm');
  if (!have('busybox.wasm') || (!raylib && !imgui)) {
    skip('raylib and Dear ImGui on OpenGL ES', 'demo/apps has neither raylib-demo.wasm nor imgui-demo.wasm (tools/toolchain/build-raylib.sh, build-imgui.sh; the program package apps-g8)');
    return;
  }
  const IMAGE = `demo/e2e-gl-apps-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  const programs = ['busybox', ...(raylib ? ['raylib-demo'] : []), ...(imgui ? ['imgui-demo'] : [])];
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs }) });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let browser = page.context().browser();
  let own = null;
  const opened = [];
  /** A page of its own, the earlier ones closed (a step that failed leaves no program drawing while the next measures). */
  const open = async (options = { viewport: { width: 1300, height: 820 } }) => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  const exited = (p, name, ms = 20000) => p.waitForFunction((n) => window.g.outs[n].code !== null, name, { timeout: ms }).then(() => p.evaluate((n) => window.g.outs[n].code, name));
  const windowOf = async (p, title, name) => {
    let all = [];
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      all = await p.evaluate(() => window.box.display.windows());
      const w = all.find((x) => x.title === title);
      if (w) return w;
    }
    throw new Error(`no window ${title} in ${JSON.stringify(all)}; ${name} printed:\n${await out(p, name)}`);
  };
  const shown = async (p, points) => (await p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points])).at;
  const seen = async (p, points, want, what, ms = 15000) => {
    let got = await shown(p, points);
    for (const end = performance.now() + ms; !got.every((g) => near(g, want)) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want), `${what}: ${points[i]}: ${g} is not ${want}`));
  };
  const picture = (p, points) => p.evaluate(async (pts) => (await window.g.pixels(await window.box.display.screenshot(), pts)).at, points);
  const start = async (p, frame, w = 1290, h = 810) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, image, movable, w, h]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable({ width: w, height: h });
        await window.box.display.attach(window.g.container(w, h), { shell: false });
      },
      [frame ? frameUrl : null, IMAGE, movable, w, h],
    );
  };
  const gpuWorker = (p) => p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
  /** Input reaches a frame on another origin, except in Playwright's Firefox. */
  const input = (frame) => !(frame && browserName === 'firefox');
  /**
   * ImGui's keyboard navigation back to the item last clicked: a click hides its navigation cursor, and Space does
   * nothing until an arrow key shows it again (down to the next item, up to the clicked one).
   */
  const keyboardBack = async (p) => {
    await p.keyboard.press('ArrowDown', { delay: HOLD });
    await p.keyboard.press('ArrowUp', { delay: HOLD });
  };

  try {
    if (!(await workerWebGl(page)) && browserName === 'firefox') {
      own = await firefoxWithDisplay();
      if (own) browser = own.browser;
    }
    const probe = await open();
    if (!(await workerWebGl(probe))) {
      skip('raylib and Dear ImGui on OpenGL ES', `${browserName}'s workers have no WebGL 2 here (95-display-gl checks that EGL says so)`);
      return;
    }

    for (const where of ['page', 'frame']) {
      const frame = where === 'frame';
      if (raylib)
        await step(`raylib (${where}): its frames on the page and in screenshot(), a click puts the ball there, Space changes the background, closed it exits`, async () => {
          const p = await open();
          await start(p, frame);
          await p.evaluate(() => window.g.run('rl', '/usr/bin/raylib-demo', []));
          await until(p, 'rl', /^first-frame /);
          const w = await windowOf(p, 'raylib-demo', 'rl');
          assert.deepEqual([w.width, w.height], [640, 360]);
          await seen(p, [[w.x + 600, w.y + 60]], RL.backgrounds[0], 'the background');
          await seen(p, [[w.x + 40, w.y + 320]], RL.orange, 'the orange rectangle');
          const pic = await picture(p, [[w.x + 600, w.y + 60], [w.x + 320, w.y + 200]]);
          assert.ok(near(pic[0], RL.backgrounds[0]), `screenshot(): the background: ${pic[0]}`);
          assert.ok(near(pic[1], RL.balls[0]), `screenshot(): the ball: ${pic[1]}`);
          if (input(frame)) {
            await clickIn(p, w.x + 100, w.y + 150, { delay: HOLD });
            await until(p, 'rl', /^click 100 150$/);
            await seen(p, [[w.x + 100, w.y + 150]], RL.balls[1], 'the ball where it was clicked');
            await p.keyboard.press('Space', { delay: HOLD });
            await until(p, 'rl', /^key-to-frame /);
            await seen(p, [[w.x + 600, w.y + 60]], RL.backgrounds[1], 'the background after Space');
          }
          await p.evaluate((id) => window.box.display.close(id), w.id);
          await until(p, 'rl', /^close$/);
          assert.equal(await exited(p, 'rl'), 0);
          await p.evaluate(() => window.box.shutdown());
        });
      if (imgui)
        await step(`Dear ImGui (${where}): its frames on the page and in screenshot(), a click on "Demo Window" closes the demo, the keyboard opens it again, closed it exits`, async () => {
          const p = await open();
          await start(p, frame);
          await p.evaluate(() => window.g.run('ig', '/usr/bin/imgui-demo', []));
          const w = await windowOf(p, IG.title, 'ig');
          const corner = [w.x + w.width - 20, w.y + w.height - 20];
          const demo = [w.x + IG.demo[0], w.y + IG.demo[1]];
          const box = [w.x + IG.checkbox[0], w.y + IG.checkbox[1]];
          await seen(p, [corner], IG.clear, 'the clear colour');
          const before = (await shown(p, [demo]))[0];
          assert.ok(!near(before, IG.clear, 20), `the demo's window at ${demo}: ${before}`);
          const pic = await picture(p, [[corner[0], corner[1]]]);
          assert.ok(near(pic[0], IG.clear), `screenshot(): the clear colour: ${pic[0]}`);
          if (input(frame)) {
            await clickIn(p, ...box, { delay: HOLD });
            await seen(p, [demo], IG.clear, 'the demo closed by its checkbox');
            await keyboardBack(p);
            await p.keyboard.press('Space', { delay: HOLD });
            const end = performance.now() + 15000;
            let again = (await shown(p, [demo]))[0];
            for (; near(again, IG.clear, 20) && performance.now() < end; again = (await shown(p, [demo]))[0]) await p.waitForTimeout(50);
            assert.ok(!near(again, IG.clear, 20), `the demo opened again by Space: ${again}`);
          }
          await p.evaluate((id) => window.box.display.close(id), w.id);
          assert.equal(await exited(p, 'ig'), 0, await out(p, 'ig'));
          await p.evaluate(() => window.box.shutdown());
        });
    }

    await step('raylib and Dear ImGui, numbers: frame times and CPU, start to the first frame, key to frame, the snapshots ImGui needs, sizes', async () => {
      const lines = [];
      if (raylib) {
        const p = await open();
        await start(p, false);
        await p.evaluate(() => window.g.run('rl', '/usr/bin/raylib-demo', ['--frames', '180']));
        await until(p, 'rl', /^frames 180 /, 120000);
        const text = await out(p, 'rl');
        lines.push(`raylib-demo: ${text.match(/^first-frame .*$/m)[0]} ms; ${text.match(/^frames .*$/m)[0]}`);
        await p.evaluate(() => window.g.run('rl2', '/usr/bin/raylib-demo', []));
        const w = await windowOf(p, 'raylib-demo', 'rl2');
        await clickIn(p, w.x + 300, w.y + 100, { delay: HOLD });
        const lat = [];
        for (let i = 0; i < 6; i++) {
          const want = RL.backgrounds[(i + 1) % 2];
          const t0 = performance.now();
          await p.keyboard.down('Space');
          for (const end = performance.now() + 5000; !near((await shown(p, [[w.x + 600, w.y + 60]]))[0], want) && performance.now() < end; );
          lat.push(Math.round(performance.now() - t0));
          await p.keyboard.up('Space');
          // raylib sees the key up before the next press (an up and a down in one of its frames is no press).
          await p.waitForTimeout(HOLD);
        }
        const inBox = [...(await out(p, 'rl2')).matchAll(/^key-to-frame ([\d.]+)$/gm)].map((m) => Number(m[1]));
        lines.push(`raylib-demo key to frame: keydown to the page's picture ${median(lat)} ms (${Math.min(...lat)}-${Math.max(...lat)}, Playwright's screenshots in it); the program's part ${median(inBox)} ms`);
        await p.evaluate(() => window.box.shutdown());
      }
      if (imgui) {
        const p = await open();
        const worker = gpuWorker(p);
        await start(p, false);
        const t0 = await p.evaluate(() => (window.g.run('ig', '/usr/bin/imgui-demo', []), performance.now()));
        const gw = await worker;
        const swaps = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
        let s = await swaps();
        while (s.swaps < 1) s = await swaps();
        const first = s.now - (await p.evaluate((t) => t + performance.timeOrigin, t0));
        await p.waitForTimeout(1000);
        const a = await swaps();
        await p.waitForTimeout(3000);
        const b = await swaps();
        const frameMs = (b.now - a.now) / (b.swaps - a.swaps);
        const perFrame = (b.snapshots - a.snapshots) / (b.swaps - a.swaps);
        lines.push(`imgui-demo: start to the first frame ${Math.round(first)} ms; ${(b.swaps - a.swaps)} frames in ${Math.round(b.now - a.now)} ms (${frameMs.toFixed(2)} ms each), snapshots of state ${perFrame.toFixed(2)} a frame`);
        const w = await windowOf(p, IG.title, 'ig');
        const demoShown = async () => !near((await shown(p, [[w.x + IG.demo[0], w.y + IG.demo[1]]]))[0], IG.clear, 20);
        const lat = [];
        for (let i = 0; i < 3; i++) {
          // Closed by a click; opened again by Space, timed (the demo's window takes the keyboard: the next round clicks again).
          await clickIn(p, w.x + IG.checkbox[0], w.y + IG.checkbox[1], { delay: HOLD });
          for (const end = performance.now() + 5000; (await demoShown()) && performance.now() < end; );
          await keyboardBack(p);
          const t1 = performance.now();
          await p.keyboard.down('Space');
          for (const end = performance.now() + 5000; !(await demoShown()) && performance.now() < end; );
          lat.push(Math.round(performance.now() - t1));
          await p.keyboard.up('Space');
        }
        lines.push(`imgui-demo key to frame: keydown to the page's picture ${median(lat)} ms (${Math.min(...lat)}-${Math.max(...lat)}, Playwright's screenshots in it)`);
        await p.evaluate(() => window.box.shutdown());
      }
      const size = (f) => fs.statSync(path.join(apps, f)).size;
      const gz = (f) => gzipSync(fs.readFileSync(path.join(apps, f)), { level: 9 }).length;
      lines.push(['raylib-demo.wasm', 'imgui-demo.wasm'].filter(have).map((f) => `${f} ${size(f)} bytes (gzip -9 ${gz(f)})`).join(', '));
      for (const l of lines) console.log(`  ${l}`);
    });
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
