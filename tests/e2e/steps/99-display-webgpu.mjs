// webgpu.h on a page (docs/webgpu.md, src/gpu/webgpu.ts): wgpu-triangle, a C program on h5box's libwebgpu, draws an
// orange triangle over a blue background in a window, through its GPU worker's WebGPU, on an image of the step's own
// (mkrootfs names wgpu-triangle, which no other image has). On the page and in a frame on another origin: the window's
// pixels on the page and in box.display.screenshot(), the last frame read back (mapAsync), an error scope's validation
// error, a timed wait that times out, the device lost when destroyed, the GPU worker gone when the program exits (and
// when it is killed while drawing, and at shutdown), a wait that fails when the worker gives the ring up. Then the
// numbers: requestAdapter and requestDevice, a command's cost and round trips, frame times, submit to shown, the sizes.
//
// Headless Chromium gives WebGPU an adapter only with switches (SwiftShader through Vulkan, docs/webgpu.md): the step
// starts a Chromium of its own with them; the run's browser, and every other step, keeps none. In the run's browser
// (Chromium's too: the product needs no switch) workers have no WebGPU adapter on a Linux without a GPU: the program
// must get requestAdapter's failure and exit (checked); in Firefox and WebKit the rest is skipped, saying so.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { serveEmbedders } from '../embedders.mjs';

/** Chromium's switches for a WebGPU adapter without a GPU: the test's own browser only, never the product's. */
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];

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
    /** The RGBA of a PNG (bytes, or base64) at `points`. */
    async pixels(png, points) {
      const bytes = typeof png === 'string' ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : png;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      g.drawImage(bitmap, 0, 0);
      return points.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data));
    },
  };
}

const near = (got, want, d = 3) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
/** wgpu-triangle's colours: the background it clears to, the triangle's. */
const BACKGROUND = [0, 64, 128];
const TRIANGLE = [255, 128, 0];

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = ['wgpu-triangle.wasm', 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('WebGPU on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/build-webgpu.sh; the program package apps-g12e)`);
    return;
  }
  const IMAGE = `demo/e2e-webgpu-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: ['busybox', 'wgpu-triangle'] }) });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const run = page.context().browser();
  // Chromium: a browser of the step's own too, with the switches. Firefox, WebKit: the run's alone.
  const own = browserName === 'chromium' ? await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES }) : null;
  const opened = [];
  const open = async (browser) => {
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    opened.push(context);
    const p = await context.newPage();
    // The run's console log does not reach the step's own browser.
    if (process.env.VERBOSE) p.on('console', (m) => console.log(`[webgpu ${m.type()}] ${m.text()}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.g.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  const exited = (p, name, ms = 30000) =>
    p.waitForFunction((n) => window.g.outs[n].code !== null, name, { timeout: ms }).then(
      () => p.evaluate((n) => window.g.outs[n].code, name),
      async (err) => {
        throw new Error(`${err.message}\n${name} printed:\n${await out(p, name)}`);
      },
    );
  const windowOf = async (p, title) => {
    let w;
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
      if (w) return w;
    }
    throw new Error(`no window ${title}`);
  };
  const shown = async (p, points) => p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points]);
  /** Waits until the page shows `want` (RGB) at each of `points`, at most 10 s. */
  const seen = async (p, points, wants, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, wants[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, wants[i]), `${what}: ${points[i]}: ${g} is not ${wants[i]}`));
  };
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
  /**
   * The GPU worker (the one there is: one process draws at a time here): by its script's name, or in a frame (every
   * worker from a blob: URL) by self.h5boxGpu. A process worker blocked in a system call does not answer: given up on.
   */
  const isGpu = (x) => x.url().includes('gpu.worker.js') || Promise.race([x.evaluate(() => typeof self.h5boxGpu === 'object').catch(() => false), new Promise((r) => setTimeout(r, 500, false))]);
  const gpuWorker = async (p) => {
    for (const end = performance.now() + 10000; performance.now() < end; await p.waitForTimeout(50))
      for (const x of p.workers()) if (await isGpu(x)) return x;
    throw new Error('no GPU worker among the page\'s workers');
  };
  const goes = (p, gw, what) => Promise.race([new Promise((resolve) => gw.once('close', resolve)), p.waitForTimeout(10000).then(() => assert.fail(`${what}: the GPU worker is still there 10 s after`))]);

  /** Whether workers on `browser`'s pages get a WebGPU adapter. */
  const adapterIn = async (browser) =>
    (await open(browser)).evaluate(
      () =>
        new Promise((resolve) => {
          const src = 'navigator.gpu ? navigator.gpu.requestAdapter().then((a) => postMessage(!!a), () => postMessage(false)) : postMessage(false)';
          const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
          w.onmessage = (e) => resolve(e.data);
          w.onerror = () => resolve(false);
        }),
    );

  try {
    const runHas = await adapterIn(run);
    if (!runHas) {
      await step(`WebGPU where workers have no adapter (${browserName}${own ? ' without the switches' : ''}): requestAdapter's callback says so, the program exits 3`, async () => {
        const p = await open(run);
        await start(p, false);
        await p.evaluate(() => window.g.run('tri', '/usr/bin/wgpu-triangle', ['--frames', '3']));
        assert.equal(await exited(p, 'tri'), 3);
        const text = await out(p, 'tri');
        // Unavailable (3): the browser has no WebGPU in a worker, or gives no adapter.
        assert.match(text, /^no-adapter 3 /m);
        assert.match(text, /no WebGPU|no GPU here|gave no WebGPU adapter/);
        console.log(`  ${text.match(/^no-adapter .*$/m)[0]}`);
        await p.evaluate(() => window.box.shutdown());
      });
    }
    const browser = own ?? run;
    if (!(own ? await adapterIn(own) : runHas)) {
      skip('WebGPU on a page and in a frame, WebGPU numbers', `${browserName}'s workers have no WebGPU adapter here (no GPU; docs/webgpu.md)`);
      return;
    }

    for (const where of ['page', 'frame']) {
      await step(`WebGPU (${where}): the triangle on the page and in screenshot(), read back, an error scope, the device lost, the GPU worker gone at exit`, async () => {
        const p = await open(browser);
        await start(p, where === 'frame');
        await p.evaluate(() => window.g.run('tri', '/usr/bin/wgpu-triangle', ['--size', '320x240']));
        await until(p, 'tri', /^first-frame /);
        const text = await out(p, 'tri');
        assert.match(text, /^adapter .*swiftshader/im);
        assert.match(text, /^error-scope validation \S/m);
        assert.doesNotMatch(text, /^uncaptured-error /m);
        // wgpuInstanceWaitAny on what does not happen: TimedOut (2) at once with no time, and after 50 ms.
        const [w0, w50, ms] = text.match(/^wait-timeout (\d+) (\d+) ([\d.]+)$/m).slice(1).map(Number);
        assert.ok(w0 === 2 && w50 === 2 && ms >= 49 && ms < 1000, `wait-timeout ${w0} ${w50} ${ms}`);
        const w = await windowOf(p, 'wgpu-triangle');
        assert.deepEqual([w.width, w.height], [320, 240]);
        // A corner: the background; the middle: the triangle.
        const corner = [w.x + 6, w.y + 6];
        const middle = [w.x + 160, w.y + 125];
        await seen(p, [corner, middle], [BACKGROUND, TRIANGLE], 'the window on the page');
        const pic = await p.evaluate(async ([pts]) => window.g.pixels(await window.box.display.screenshot(), pts), [[corner, middle]]);
        assert.ok(near(pic[0], BACKGROUND) && near(pic[1], TRIANGLE), `screenshot(): ${JSON.stringify(pic)}`);
        const gone = goes(p, await gpuWorker(p), 'exit');
        await p.evaluate((id) => window.box.display.close(id), w.id);
        await until(p, 'tri', /^close$/);
        assert.equal(await exited(p, 'tri'), 0);
        await gone;
        // N frames: the last one read back, the device destroyed (its lost callback says so).
        await p.evaluate(() => window.g.run('n', '/usr/bin/wgpu-triangle', ['--frames', '30']));
        assert.equal(await exited(p, 'n'), 0, await out(p, 'n'));
        const n = await out(p, 'n');
        const px = (what) => n.match(new RegExp(`^pixel ${what} (\\d+) (\\d+) (\\d+) (\\d+)$`, 'm')).slice(1).map(Number);
        assert.ok(near(px('center'), TRIANGLE) && near(px('corner'), BACKGROUND), n);
        assert.match(n, /^device-lost destroyed$/m);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    for (const where of ['page', 'frame']) {
      await step(`WebGPU (${where}): a wait ends with an error when the GPU worker gives the ring up; the worker goes when its program is killed while drawing, and at shutdown`, async () => {
        const p = await open(browser);
        await start(p, where === 'frame');
        // A command the worker does not know: it gives the ring up, and the program's wait for work done fails (WGPUWaitStatus_Error).
        await p.evaluate(() => window.g.run('lose', '/usr/bin/wgpu-triangle', ['--lose-ring']));
        assert.equal(await exited(p, 'lose'), 5, await out(p, 'lose'));
        assert.match(await out(p, 'lose'), /^wait-error 3$/m);
        for (const how of ['kill', 'shutdown']) {
          await p.evaluate(() => window.g.run('tri', '/usr/bin/wgpu-triangle', []));
          await until(p, 'tri', /^first-frame /);
          const gone = goes(p, await gpuWorker(p), how);
          if (how === 'kill') {
            await p.evaluate(() => window.g.run('kill', '/bin/busybox', ['killall', '-9', 'wgpu-triangle']));
            assert.equal(await exited(p, 'kill'), 0, await out(p, 'kill'));
            assert.equal(await exited(p, 'tri'), 128 + 9);
          } else await p.evaluate(() => window.box.shutdown());
          await gone;
        }
      });
    }

    await step('WebGPU, numbers: requestAdapter and requestDevice, a command\'s cost and round trips, frame times, submit to shown, sizes', async () => {
      const p = await open(browser);
      await start(p, false);
      // 10000 setBindGroup + draw pairs fit in the ring (512 KiB): "put" is the program's side alone; 100000 do not: the worker's pace.
      await p.evaluate(() => window.g.run('bench', '/usr/bin/wgpu-triangle', ['--bench', '10000', '--frames', '120']));
      assert.equal(await exited(p, 'bench', 120000), 0, await out(p, 'bench'));
      const text = await out(p, 'bench');
      assert.doesNotMatch(text, /^uncaptured-error /m, text);
      const line = (k) => text.match(new RegExp(`^${k} .*$`, 'm'))[0];
      await p.evaluate(() => window.g.run('long', '/usr/bin/wgpu-triangle', ['--bench', '100000', '--frames', '1']));
      assert.equal(await exited(p, 'long', 120000), 0, await out(p, 'long'));
      const longText = await out(p, 'long');
      assert.doesNotMatch(longText, /^uncaptured-error /m, longText);
      const long = longText.match(/^bench .*$/m)[0];
      await p.evaluate(() => window.g.run('free', '/usr/bin/wgpu-triangle', ['--frames', '120', '--immediate']));
      assert.equal(await exited(p, 'free', 120000), 0);
      const free = (await out(p, 'free')).match(/^frames .*$/m)[0];
      await p.evaluate(() => window.box.shutdown());
      const size = (file) => fs.statSync(path.join(root, file)).size;
      const gz = (file) => gzipSync(fs.readFileSync(path.join(root, file)), { level: 9 }).length;
      console.log(`  gpu.webgpu.js ${size('dist/gpu.webgpu.js')} bytes (gzip -9 ${gz('dist/gpu.webgpu.js')}), gpu.worker.js ${size('dist/gpu.worker.js')} (${gz('dist/gpu.worker.js')}); wgpu-triangle.wasm ${size('demo/apps/wgpu-triangle.wasm')} (${gz('demo/apps/wgpu-triangle.wasm')})`);
      console.log(`  wgpu-triangle: ${line('request-ms')}; ${line('wait-timeout')}; ${line('bench')}; ${long}; ${line('first-frame')} ms; ${line('frames')} (Fifo); ${free} (Immediate); ${line('submit-to-shown')}`);
    });
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
