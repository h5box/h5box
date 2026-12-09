// OpenGL ES on a page (docs/gui.md OpenGL ES → WebGL 2 桥与命令环, src/gpu): programs that draw with h5box's EGL and GLES, each with a GPU worker
// that the page (or the frame's document) starts, on an image of the step's own (mkrootfs names gles2-demo, es2gears
// and sdl3-gl-demo, which no other image has), written next to the demo's while the step runs. gles2-demo's turning
// triangle: its frames on the page (the background's colour in the page's picture and in box.display.screenshot(),
// read back by glReadPixels), a key changes the background, a resize the size of its frames; its GPU worker goes when
// it exits; the same in a frame on another origin; a pbuffer (ES 2.0 and 3.0) where no display is attached; OpenGL ES 3.0
// on the real WebGL (gles3-check: fences and queries that wait for the browser, mapped and pixel buffers, …). SDL3's OpenGL ES renderer (sdl3-gl-demo) draws as its software
// renderer does; es2gears turns. Then the numbers: a command's cost and a round trip from a program, frame times with
// and without waiting for the page's frames, key to frame, SDL3's frame times and CPU with each renderer, the sizes.
// Where workers have no WebGL (Playwright's WebKit), EGL fails as docs/gui.md says
// (eglInitialize: EGL_NOT_INITIALIZED, the GPU worker started and gone) and SDL3 falls back to its software renderer;
// the rest is skipped, with the reason. Playwright's Firefox delivers no keys into a cross-origin iframe, and its
// headless build has no WebGL without an X display: the step gives it one (Xvfb) where it can, else skips, saying so.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { linkCachedImage } from '../../integration/image-cache.ts';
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
      const o = (this.outs[name] = { text: '', code: null });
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
    now: () => performance.timeOrigin + performance.now(),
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

/**
 * A Firefox that has WebGL: Playwright's headless Firefox has none without an X display (docs/gui.md 8), so one on an
 * X server of the step's own (Xvfb), if the machine has one; null if not.
 */
async function firefoxWithDisplay() {
  const xvfb = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((f) => fs.existsSync(f));
  if (!xvfb) return null;
  const display = `:${90 + Math.floor(Math.random() * 400)}`;
  const server = spawn(xvfb, [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1000));
  const playwright = createRequire(import.meta.url)('playwright');
  const browser = await playwright.firefox.launch({ env: { ...process.env, DISPLAY: display } });
  return { browser, close: async () => (await browser.close(), server.kill()) };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x) => Math.round(x * 100) / 100;
const near = (got, want, d = 3) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
/** gles2-demo's backgrounds (its key presses step through them): RGB. */
const BACKGROUNDS = [
  [0, 64, 128],
  [128, 0, 64],
  [0, 128, 0],
];

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = ['gles2-demo.wasm', 'sdl3-gl-demo.wasm', 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('OpenGL ES on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/build-gles.sh; the program package apps-g7)`);
    return;
  }
  const gears = fs.existsSync(path.join(apps, 'es2gears.wasm'));
  const es3 = fs.existsSync(path.join(apps, 'gles3-check.wasm'));
  const programs = ['busybox', 'gles2-demo', 'sdl3-gl-demo', ...(gears ? ['es2gears'] : []), ...(es3 ? ['gles3-check'] : [])];
  const { image: IMAGE, cleanup: cleanupImage } = await linkCachedImage(root, 'gl', { appsDir: apps, programs });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let browser = page.context().browser();
  let own = null;
  const opened = [];
  const open = async (options = { viewport: { width: 1000, height: 700 } }) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  /** Waits for program `name`'s output to match. */
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  const exited = (p, name, ms = 20000) => p.waitForFunction((n) => window.g.outs[n].code !== null, name, { timeout: ms }).then(() => p.evaluate((n) => window.g.outs[n].code, name));
  const windowOf = async (p, title, test = () => true) => {
    let w;
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
      if (w && test(w)) return w;
    }
    throw new Error(`the window ${title}: ${JSON.stringify(w)}`);
  };
  /** What the page shows at `points` (CSS pixels). */
  const shown = async (p, points) => (await p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points])).at;
  /** Waits until the page shows colour `want` (RGB) at each of `points`, at most 10 s. */
  const seen = async (p, points, want, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g) => near(g, want)) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want), `${what}: ${points[i]}: ${g} is not ${want}`));
  };
  /** box.display.screenshot()'s pixels at `points` (output pixels). */
  const picture = (p, points) => p.evaluate(async (pts) => (await window.g.pixels(await window.box.display.screenshot(), pts)).at, points);
  /** boot() with the display enabled and attached (no shell: the windows at known places): in this page or in a frame. */
  const start = async (p, frame, w = 900, h = 600) => {
    const movable = await p.evaluate(() => typeof Element.prototype.moveBefore === 'function');
    await p.evaluate(
      async ([url, image, movable, w, h]) => {
        const frame = url && (movable ? url : { url, parent: window.g.container(w, h) });
        window.box = await window.g.boot(frame ? { frame, rootfs: new URL(`/${image}`, url).href } : {});
        await window.box.display.enable();
        await window.box.display.attach(window.g.container(w, h), { shell: false });
      },
      [frame ? frameUrl : null, IMAGE, movable, w, h],
    );
  };
  const gpuWorker = (p) => p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });

  try {
    if (!(await workerWebGl(page)) && browserName === 'firefox') {
      own = await firefoxWithDisplay();
      if (own) browser = own.browser;
    }
    const probe = await open();
    const gl = await workerWebGl(probe);
    if (!gl) {
      // EGL fails where workers have no WebGL; SDL3 falls back to its software renderer.
      await step('GL where workers have no WebGL: eglInitialize fails (EGL_NOT_INITIALIZED), SDL3 draws with its software renderer', async () => {
        const p = await open();
        await start(p, false);
        await p.evaluate(() => window.g.run('tri', '/usr/bin/gles2-demo', []));
        await until(p, 'tri', /^no-gpu 0x3001$/);
        assert.equal(await exited(p, 'tri'), 3);
        assert.match(await out(p, 'tri'), /libEGL: no GPU here \(\/dev\/gpu: No such device\)/);
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-gl-demo', ['--renderer', 'opengles2']));
        await until(p, 'sdl', /^no-renderer opengles2/);
        await p.evaluate(() => window.g.run('sdl2', '/usr/bin/sdl3-gl-demo', ['--frames', '30']));
        await until(p, 'sdl2', /^renderer software$/);
        await until(p, 'sdl2', /^frames 30 /);
        assert.equal(await exited(p, 'sdl2'), 0);
        await p.evaluate(() => window.box.shutdown());
      });
      skip('GL on a page and in a frame, SDL3\'s GL renderer, es2gears, GL numbers', `${browserName}'s workers have no WebGL 2 here`);
      return;
    }

    await step('GL with 4x multisampling on the real WebGL 2: a swap leaves the frame shown in its colour buffer, the next frame draws in another, read back resolved', async () => {
      // No program of the package asks for samples: GlesContext (the GPU worker's) driven straight on the page.
      const { outputFiles } = await (await import('esbuild')).build({ entryPoints: [path.join(root, 'src/gpu/gles.ts')], bundle: true, write: false, format: 'esm', target: 'es2022' });
      const p = await open();
      const got = await p.evaluate(async (code) => {
        const { GlesContext } = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
        const gl = new OffscreenCanvas(64, 32).getContext('webgl2', { alpha: false, depth: false, stencil: false, antialias: false });
        const logs = [];
        const gles = new GlesContext(gl, (m) => logs.push(m));
        gles.size(64, 32, { alpha: false, depth: false, stencil: false, samples: 4 });
        const errors = [];
        const check = (what) => {
          for (let e = gl.getError(); e; e = gl.getError()) errors.push(`${what}: 0x${e.toString(16)}`);
        };
        // A frame: all `rgb`, its bottom-left quarter (GL's rows go up) `corner`.
        const draw = (rgb, corner) => {
          gl.bindFramebuffer(gl.FRAMEBUFFER, gles.defaultFramebuffer);
          gl.clearColor(...rgb.map((v) => v / 255), 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(0, 0, 32, 16);
          gl.clearColor(...corner.map((v) => v / 255), 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          gl.disable(gl.SCISSOR_TEST);
          check('draw');
        };
        const read = (front) =>
          gles.readFront(front, (fb) => {
            gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
            const px = new Uint8Array(64 * 32 * 4);
            gl.readPixels(0, 0, 64, 32, gl.RGBA, gl.UNSIGNED_BYTE, px);
            const at = (x, y) => Array.from(px.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4));
            return [at(0, 0), at(63, 31)];
          });
        draw([255, 0, 0], [0, 0, 255]);
        const f1 = gles.present(null);
        draw([0, 255, 0], [255, 255, 0]);
        const f2 = gles.present(f1);
        draw([0, 0, 255], [255, 0, 255]);
        const f3 = gles.present(f2);
        check('present');
        // The canvas has the last frame.
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        const canvas = new Uint8Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
        // The next frame is drawn (in f2's buffer, given back by the last swap): the frame shown stays in f3's.
        draw([9, 9, 9], [9, 9, 9]);
        const shown = read(f3);
        check('readFront');
        return { samples: [f1.samples, f2.samples, f3.samples], same: f3.color === f1.color, distinct: f2.color !== f3.color, canvas: Array.from(canvas), shown, errors, logs };
      }, outputFiles[0].text);
      assert.deepEqual(got.errors, [], JSON.stringify(got));
      assert.deepEqual(got.samples, [4, 4, 4]);
      assert.ok(got.same && got.distinct, 'two colour buffers take turns');
      assert.deepEqual(got.canvas, [255, 0, 255, 255]);
      assert.deepEqual(got.shown, [[255, 0, 255, 255], [0, 0, 255, 255]]);
    });

    for (const where of ['page', 'frame']) {
      await step(`GL (${where}): the triangle's frames on the page and in screenshot(), a key, a resize, the GPU worker gone at exit`, async () => {
        const p = await open();
        // In a frame every worker is started from a blob: URL: the page's is told by its script's name.
        const worker = where === 'page' ? gpuWorker(p) : null;
        await start(p, where === 'frame');
        await p.evaluate(() => window.g.run('tri', '/usr/bin/gles2-demo', ['--size', '320x240']));
        await until(p, 'tri', /^first-frame /);
        const text = await out(p, 'tri');
        assert.match(text, /^gl OpenGL ES 3\.0 \(WebGL 2\.0/m);
        // The middle of the first frame, read back (glReadPixels): the triangle's texture, not the background.
        const px = text.match(/^pixel (\d+) (\d+) (\d+) (\d+)$/m).slice(1).map(Number);
        assert.ok(!near(px, BACKGROUNDS[0]) && px[3] === 255, `the middle of the first frame: ${px}`);
        assert.doesNotMatch(text, /^error /m);
        const w = await windowOf(p, 'gles2-demo');
        assert.deepEqual([w.width, w.height], [320, 240]);
        // A corner: the background; the middle: the triangle.
        await seen(p, [[w.x + 4, w.y + 4], [w.x + 316, w.y + 236]], BACKGROUNDS[0], 'the background on the page');
        const pic = await picture(p, [[w.x + 4, w.y + 4], [w.x + 160, w.y + 120]]);
        assert.ok(near(pic[0], BACKGROUNDS[0]), `screenshot(): the background: ${pic[0]}`);
        assert.ok(!near(pic[1], BACKGROUNDS[0]), `screenshot(): the triangle: ${pic[1]}`);
        if (!(where === 'frame' && browserName === 'firefox')) {
          // A key: the next background.
          await clickIn(p, w.x + 10, w.y + 10);
          await p.keyboard.press('KeyA');
          await until(p, 'tri', /^key-to-frame /);
          await seen(p, [[w.x + 4, w.y + 4]], BACKGROUNDS[1], 'the background after a key');
        }
        // A resize: frames of the new size.
        await p.evaluate((id) => window.box.display.update(id, { width: 400, height: 300 }), w.id);
        await until(p, 'tri', /^configure 400 300$/);
        const big = await windowOf(p, 'gles2-demo', (x) => x.width === 400 && x.height === 300);
        await seen(p, [[big.x + 396, big.y + 296]], where === 'frame' && browserName === 'firefox' ? BACKGROUNDS[0] : BACKGROUNDS[1], 'the background at the new size');
        const gw = await worker;
        if (gw) {
          // Stopped (SIGSTOP), it swaps no more: screenshot() has the last frame it showed at once, without waiting for another.
          await p.evaluate((pid) => window.box.kill(pid, 19), big.pid);
          const swaps = () => gw.evaluate(() => self.h5boxGpu.swaps);
          let before = -1;
          for (let n = await swaps(); n !== before; n = await swaps()) {
            before = n;
            await p.waitForTimeout(100);
          }
          const still = await picture(p, [[big.x + 4, big.y + 4], [big.x + 200, big.y + 150]]);
          assert.ok(near(still[0], BACKGROUNDS[1]) && !near(still[1], BACKGROUNDS[1]) && still[1][3] === 255, `screenshot() of the stopped window: ${JSON.stringify(still)}`);
          assert.equal(await swaps(), before, 'no frame swapped for the screenshot');
          await p.evaluate((pid) => window.box.kill(pid, 18), big.pid);
        }
        // Closed: the program exits, and its GPU worker goes.
        const gone = gw && new Promise((resolve) => gw.once('close', resolve));
        await p.evaluate((id) => window.box.display.close(id), w.id);
        await until(p, 'tri', /^close$/);
        assert.equal(await exited(p, 'tri'), 0);
        if (gone) await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('the GPU worker is still there 10 s after its program exited'))]);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('GL on a surface of wl_compositor version 3 (as GLFW binds it: no damage_buffer): its frames on the page', async () => {
      const p = await open();
      await start(p, false);
      await p.evaluate(() => window.g.run('v3', '/usr/bin/gles2-demo', ['--compositor', '3']));
      const w = await windowOf(p, 'gles2-demo');
      await seen(p, [[w.x + 4, w.y + 4]], BACKGROUNDS[0], 'the background on the page');
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'v3', /^close$/);
      assert.equal(await exited(p, 'v3'), 0);
      assert.doesNotMatch(await out(p, 'v3'), /error/);
      await p.evaluate(() => window.box.shutdown());
    });

    // gles2-demo --resize is newer than the gles2-demo of the program packages (apps-sc1j and before): build-gles.sh builds it.
    if (!fs.readFileSync(path.join(apps, 'gles2-demo.wasm')).includes('--resize')) skip('GL resized with no eglMakeCurrent after it', 'this gles2-demo has no --resize (tools/toolchain/build-gles.sh)');
    else
      await step('GL resized with no eglMakeCurrent after it (as eframe does): a frame not drawn into yet is the new size, one drawn into keeps its size until the next', async () => {
        const p = await open();
        await start(p, false);
        await p.evaluate(() => window.g.run('rs', '/usr/bin/gles2-demo', ['--size', '320x240', '--resize', '400x300', '--frames', '5']));
        assert.equal(await exited(p, 'rs', 60000), 0);
        const text = await out(p, 'rs');
        const sizes = [...text.matchAll(/^resize (\S+) (\d+) (\d+) attached (\d+) (\d+)$/gm)].map((m) => `${m[1]} ${m[2]}x${m[3]} drawn ${m[4]}x${m[5]}`);
        assert.deepEqual(sizes, ['before-drawing 400x300 drawn 400x300', 'while-drawing 320x240 drawn 400x300', 'next 320x240 drawn 320x240'], text);
        assert.doesNotMatch(text, /^error /m);
        await p.evaluate(() => window.box.shutdown());
      });

    await step('GL frames keep reaching the page for seconds (Firefox stopped showing them a few seconds in, once the kernel let go of the canvas it passed on)', async () => {
      const p = await open();
      await start(p, false);
      await p.evaluate(() => window.g.run('long', '/usr/bin/gles2-demo', []));
      const w = await windowOf(p, 'gles2-demo');
      await clickIn(p, w.x + 10, w.y + 10);
      // A key every 2 s for 10 s: each background on the page (gles2-demo steps through three).
      for (let i = 1; i <= 5; i++) {
        await p.waitForTimeout(2000);
        await p.keyboard.press('KeyA');
        await seen(p, [[w.x + 4, w.y + 4]], BACKGROUNDS[i % 3], `the background ${2 * i} s in, after a key`);
      }
      await p.evaluate((id) => window.box.display.close(id), w.id);
      assert.equal(await exited(p, 'long'), 0);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('GL without a window, on a page whose display is not attached: a pbuffer, ES 2.0 and 3.0; the GPU workers go at exit', async () => {
      const p = await open();
      await p.evaluate(async () => (window.box = await window.g.boot()));
      for (const es of ['2', '3']) {
        await p.evaluate((v) => window.g.run(`pbuffer${v}`, '/usr/bin/gles2-demo', ['--pbuffer', '--es', v]), es);
        assert.equal(await exited(p, `pbuffer${es}`), 0);
        const text = await out(p, `pbuffer${es}`);
        assert.match(text, /^gl OpenGL ES 3\.0 \(WebGL 2\.0/m);
        assert.doesNotMatch(text, /^error /m);
        const px = text.match(/^pixel (\d+) (\d+) (\d+) (\d+)$/m).slice(1).map(Number);
        assert.ok(!near(px, BACKGROUNDS[0]) && px[3] === 255, `ES ${es}: the middle of the pbuffer: ${px}`);
      }
      const gpus = () => p.workers().filter((x) => x.url().includes('gpu.worker.js'));
      for (const end = performance.now() + 10000; gpus().length && performance.now() < end; ) await p.waitForTimeout(50);
      // Playwright's Firefox does not always report the end of a worker (the first GPU worker of this page: it lost its
      // context, said it was done, and answers nothing more, but stays listed): a worker that answers is one still there.
      const left = await Promise.all(gpus().map((x) => Promise.race([x.evaluate(() => JSON.stringify(self.h5boxGpu)), p.waitForTimeout(2000).then(() => null)]).catch(() => null)));
      assert.deepEqual(left.filter((x) => x !== null), [], 'the GPU workers are gone');
      await p.evaluate(() => window.box.shutdown());
    });

    if (es3) {
      await step('OpenGL ES 3.0 on a real WebGL 2: samplers, 3D textures, pixel buffers, mapped buffers, fences, queries, transform feedback, uniform blocks (gles3-check)', async () => {
        const p = await open();
        await p.evaluate(async () => (window.box = await window.g.boot()));
        await p.evaluate(() => window.g.run('es3', '/usr/bin/gles3-check', []));
        const code = await exited(p, 'es3', 60000);
        const text = await out(p, 'es3');
        assert.equal(code, 0, text);
        assert.match(text, /^checks 12 failed 0$/m);
        console.log(`  ${text.match(/^local .*$/m)[0]}`);
        // Printed by the gles3-check of apps-flk2 on: the library's part of a vertex array object made and deleted.
        const vaos = text.match(/^vertex-arrays .*$/m);
        if (vaos) console.log(`  ${vaos[0]}`);
        await p.evaluate(() => window.box.shutdown());
      });
    } else skip('OpenGL ES 3.0 on a real WebGL 2 (gles3-check)', 'demo/apps has no gles3-check.wasm (tools/toolchain/build-gles.sh)');

    await step("SDL3's OpenGL ES renderer draws as its software renderer does", async () => {
      const p = await open();
      await start(p, false);
      for (const renderer of ['opengles2', 'software']) {
        await p.evaluate((r) => window.g.run(r, '/usr/bin/sdl3-gl-demo', ['--renderer', r, '--sprites', '0']), renderer);
        await until(p, renderer, new RegExp(`^renderer ${renderer}$`));
        await until(p, renderer, /^presented /);
        const w = await windowOf(p, 'sdl3-gl-demo');
        // The background, and the white square at (8, 8).
        await seen(p, [[w.x + 300, w.y + 300]], [0x33, 0x66, 0xcc], `${renderer}: the background`);
        await seen(p, [[w.x + 20, w.y + 20]], [255, 255, 255], `${renderer}: the square`);
        await p.evaluate((id) => window.box.display.close(id), w.id);
        await until(p, renderer, /^quit$/);
        assert.equal(await exited(p, renderer), 0);
      }
      await p.evaluate(() => window.box.shutdown());
    });

    if (gears) {
      await step('es2gears turns', async () => {
        const p = await open();
        await start(p, false);
        await p.evaluate(() => window.g.run('gears', '/usr/bin/es2gears', []));
        const w = await windowOf(p, 'es2gears');
        // Its output is not a terminal: the frame rate it prints every 5 s stays in its buffer. The pictures tell: the
        // window's changes twice in a row (drawn, then turned).
        const clip = { x: w.x, y: w.y, width: w.width, height: w.height };
        let last = await p.screenshot({ clip });
        let changes = 0;
        for (const end = performance.now() + 15000; changes < 2 && performance.now() < end; ) {
          await p.waitForTimeout(300);
          const shot = await p.screenshot({ clip });
          changes = shot.equals(last) ? 0 : changes + 1;
          last = shot;
        }
        assert.equal(changes, 2, 'the gears turned');
        await p.evaluate((id) => window.box.display.close(id), w.id);
        assert.equal(await exited(p, 'gears'), 0);
        await p.evaluate(() => window.box.shutdown());
      });
    }
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
    cleanupImage();
  }
}
