// wgpu, the Rust library, on a page (docs/webgpu.md "Rust：wgpu"): wgpu-rs-triangle, a program on wgpu's public API
// and winit's Wayland backend, draws an orange triangle over a blue background in a window, on an image of the step's
// own (mkrootfs names it; no other image has it). Three builds of it: wgpu's gles backend (h5box's EGL and OpenGL ES to
// WebGL 2 in the GPU worker), -webgpu (h5box-wgpu, wgpu's custom backend through libwebgpu to the worker's WebGPU: no
// wgpu-core, naga or wgpu-hal) and -both (WebGPU first, GL when WebGPU gives no adapter); wgpu-rs-compute computes on
// h5box-wgpu. Each, where it can draw: the triangle on the page and in box.display.screenshot(), the last frame read
// back, the GPU worker gone when it exits. Where it cannot: "no-adapter ..." and exit 3, nothing hangs.
//
// gles needs WebGL 2 in workers, which Chromium's and Firefox's have (headless Firefox on an X display of the step's
// own, as 95-display-gl.mjs); WebKit's have none. WebGPU needs an adapter in workers, which headless Chromium gives
// only with switches (99-display-webgpu.mjs): a Chromium of the step's own has them, the run's browser none (the
// product needs no switch). So: in the run's browser (no adapter) -webgpu and wgpu-rs-compute exit 3 and -both falls
// back to GL (or exits 3 where there is no WebGL); in the step's own Chromium -webgpu draws on the page and in a frame
// on another origin, -both takes WebGPU, wgpu-rs-compute computes (and an error scope, compilation info, what WebGPU
// does not have, threads, the device destroyed). Then the numbers: start to the first frame, each frame's CPU in the
// process and in the GPU worker, the commands and bytes, the size; in Chromium, in the step's own Chromium, in turn
// with wgpu-triangle (the same triangle in C on libwebgpu).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { serveEmbedders } from '../embedders.mjs';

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
    /** A process's CPU time so far, ms (/proc/<pid>/stat: user and system, in ticks of 10 ms), by its name. */
    async cpu(comm) {
      // The kernel keeps 15 characters of the name, as Linux.
      const p = (await window.box.processes()).find((x) => x.comm === comm.slice(0, 15));
      if (!p) return null;
      const stat = await window.box.readFile(`/proc/${p.pid}/stat`, 'utf-8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return (Number(f[11]) + Number(f[12])) * 10;
    },
  };
}

/** A Firefox on an X server of the step's own (Xvfb), if the machine has one: headless, it has WebGL only so (95-display-gl.mjs). */
async function firefoxWithDisplay() {
  const xvfb = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((f) => fs.existsSync(f));
  if (!xvfb) return null;
  const display = `:${90 + Math.floor(Math.random() * 400)}`;
  const server = spawn(xvfb, [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1000));
  const browser = await createRequire(import.meta.url)('playwright').firefox.launch({ env: { ...process.env, DISPLAY: display } });
  return { browser, close: async () => (await browser.close(), server.kill()) };
}

/** Chromium's switches for a WebGPU adapter without a GPU (99-display-webgpu.mjs): the step's own browser only. */
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];
const near = (got, want, d = 3) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
/** wgpu-rs-triangle's colours (wgpu-triangle's): the background it clears to, the triangle's. */
const BACKGROUND = [0, 64, 128];
const TRIANGLE = [255, 128, 0];
/** The builds of wgpu-rs-triangle (one window title), wgpu-rs-compute. */
const GLES = 'wgpu-rs-triangle';
const WEBGPU = 'wgpu-rs-triangle-webgpu';
const BOTH = 'wgpu-rs-triangle-both';
const COMPUTE = 'wgpu-rs-compute';
/** What a program prints on each backend: wgpu's adapter line, h5box-wgpu's choice (none in the gles build). */
const ON_GL = { adapter: /^adapter .* \| Gl \| /m };
const ON_WEBGPU = { adapter: /^adapter .* \| BrowserWebGpu \| h5box libwebgpu$/m, backend: /^h5box-wgpu: backend webgpu$/m };
const FELL_BACK = { ...ON_GL, backend: /^h5box-wgpu: backend gl \(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m };
/** The run's browser has no WebGPU adapter in workers: libwebgpu says why (Firefox: no WebGPU in workers, /dev/gpu says ENODEV). */
const NO_WEBGPU = /^no-adapter webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m;

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = [`${GLES}.wasm`, 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('wgpu (Rust) on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/rust/build-wgpu-rs.sh; docs/third-party-programs.md)`);
    return;
  }
  const has = (name) => fs.existsSync(path.join(apps, `${name}.wasm`));
  const custom = [WEBGPU, BOTH, COMPUTE].filter(has);
  if (custom.length < 3) skip('wgpu (Rust) on h5box\'s WebGPU', `demo/apps has no ${[WEBGPU, BOTH, COMPUTE].filter((n) => !has(n)).join(', ')} (build-wgpu-rs.sh, the program package that brings them)`);
  const IMAGE = `demo/e2e-wgpu-rs-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  const reference = has('wgpu-triangle');
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: ['busybox', GLES, ...custom, ...(reference ? ['wgpu-triangle'] : [])] }) });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const run = page.context().browser();
  const opened = [];
  /** A page of its own, the earlier ones closed. */
  const open = async (browser = run) => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
    opened.push(context);
    const p = await context.newPage();
    if (process.env.VERBOSE) p.on('console', (m) => console.log(`[wgpu-rs ${m.type()}] ${m.text()}`));
    await p.goto(pages.pageAt());
    await p.evaluate(setup, IMAGE);
    return p;
  };
  const out = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await out(p, name)}`);
    });
  const exited = (p, name, ms = 60000) =>
    p.waitForFunction((n) => window.g.outs[n].code !== null, name, { timeout: ms }).then(
      () => p.evaluate((n) => window.g.outs[n].code, name),
      async (err) => {
        throw new Error(`${err.message}\n${name} printed:\n${await out(p, name)}`);
      },
    );
  const windowOf = async (p, name) => {
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === GLES);
      if (w) return w;
    }
    throw new Error(`no window ${GLES}; it printed:\n${await out(p, name)}`);
  };
  const shown = async (p, points) => p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points]);
  const seen = async (p, points, wants, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, wants[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, wants[i]), `${what}: ${points[i]}: ${g} is not ${wants[i]}`));
  };
  /** The box, its display shown on the page; in a frame on another origin with `frame` (99-display-webgpu.mjs). */
  const start = async (p, frame = false, w = 900, h = 600) => {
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
  /** The GPU worker: by its script's name, or in a frame (every worker from a blob: URL) by self.h5boxGpu. */
  const isGpu = (x) => x.url().includes('gpu.worker.js') || Promise.race([x.evaluate(() => typeof self.h5boxGpu === 'object').catch(() => false), new Promise((r) => setTimeout(r, 500, false))]);
  const gpuWorker = async (p) => {
    for (const end = performance.now() + 10000; performance.now() < end; await p.waitForTimeout(50))
      for (const x of p.workers()) if (await isGpu(x)) return x;
    throw new Error('no GPU worker among the page\'s workers');
  };
  const goes = (p, gw, what) => Promise.race([new Promise((resolve) => gw.once('close', resolve)), p.waitForTimeout(10000).then(() => assert.fail(`${what}: the GPU worker is still there 10 s after`))]);
  /** Whether workers on `browser`'s pages have WebGL 2 (WebKit's have none); a WebGPU adapter. */
  const inWorker = async (browser, src) =>
    (await open(browser)).evaluate(
      (src) =>
        new Promise((resolve) => {
          const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
          w.onmessage = (e) => resolve(e.data);
          w.onerror = () => resolve(false);
        }),
      src,
    );
  const webgl = (browser) => inWorker(browser, "postMessage(!!new OffscreenCanvas(1, 1).getContext('webgl2'))");
  const adapterIn = (browser) => inWorker(browser, 'navigator.gpu ? navigator.gpu.requestAdapter().then((a) => postMessage(!!a), () => postMessage(false)) : postMessage(false)');

  /**
   * `prog` (a build of wgpu-rs-triangle) on `p`, expecting `on` (ON_GL, ON_WEBGPU, FELL_BACK): the triangle on the page
   * and in screenshot(), the GPU worker gone when it exits; then 30 frames, the last one read back.
   */
  const draws = async (p, prog, on) => {
    await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--size', '320x240']), prog);
    await until(p, 'tri', /^first-frame /);
    const text = await out(p, 'tri');
    assert.match(text, on.adapter);
    if (on.backend) assert.match(text, on.backend);
    const w = await windowOf(p, 'tri');
    assert.deepEqual([w.width, w.height], [320, 240]);
    const corner = [w.x + 6, w.y + 6];
    const middle = [w.x + 160, w.y + 125];
    await seen(p, [corner, middle], [BACKGROUND, TRIANGLE], `${prog}: the window on the page`);
    const pic = await p.evaluate(async ([pts]) => window.g.pixels(await window.box.display.screenshot(), pts), [[corner, middle]]);
    assert.ok(near(pic[0], BACKGROUND) && near(pic[1], TRIANGLE), `${prog}: screenshot(): ${JSON.stringify(pic)}`);
    const gone = goes(p, await gpuWorker(p), `${prog}'s exit`);
    await p.evaluate((id) => window.box.display.close(id), w.id);
    await until(p, 'tri', /^close$/);
    assert.equal(await exited(p, 'tri'), 0, await out(p, 'tri'));
    await gone;
    await readsBack(p, prog, on);
  };
  /** 30 frames of `prog`, the last one read back. */
  const readsBack = async (p, prog, on) => {
    await p.evaluate((n) => window.g.run('n', `/usr/bin/${n}`, ['--frames', '30', '--size', '320x240']), prog);
    assert.equal(await exited(p, 'n'), 0, await out(p, 'n'));
    const n = await out(p, 'n');
    const px = (what) => n.match(new RegExp(`^pixel ${what} (\\d+) (\\d+) (\\d+) (\\d+)$`, 'm')).slice(1).map(Number);
    assert.ok(near(px('center'), TRIANGLE) && near(px('corner'), BACKGROUND), n);
    assert.match(n, /^frames 30 /m);
    assert.match(n, on.adapter);
    if (on.backend) assert.match(n, on.backend);
    assert.doesNotMatch(n, /panicked|uncaptured/);
  };
  /** `prog` exits 3 at once, saying there is no adapter (`why`). */
  const noAdapter = async (p, prog, args, why) => {
    await p.evaluate(([n, a]) => window.g.run('none', `/usr/bin/${n}`, a), [prog, args]);
    assert.equal(await exited(p, 'none', 30000), 3, await out(p, 'none'));
    assert.match(await out(p, 'none'), why);
    return (await out(p, 'none')).match(/^no-adapter .*$/m)[0];
  };

  let own = null;
  let display = null;
  try {
    // The run's browser: no WebGPU adapter in workers here (Chromium without the switches, Firefox, WebKit).
    const runHas = await adapterIn(run);
    // Playwright's headless Firefox has WebGL only with an X display (as 95-display-gl.mjs).
    let gl = run;
    if (!(await webgl(gl)) && browserName === 'firefox' && (display = await firefoxWithDisplay())) gl = display.browser;
    const glHas = await webgl(gl);

    if (custom.length === 3 && !runHas) {
      await step(`wgpu on h5box's WebGPU where workers have no adapter (${browserName}): ${WEBGPU} and ${COMPUTE} say so and exit 3`, async () => {
        const p = await open(run);
        await start(p);
        console.log(`  ${await noAdapter(p, WEBGPU, ['--frames', '3'], NO_WEBGPU)}`);
        await noAdapter(p, COMPUTE, [], NO_WEBGPU);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    if (!glHas) {
      await step(`wgpu's gles backend where workers have no WebGL 2 (${browserName}): EGL fails, the program says there is no adapter and exits 3${custom.length === 3 ? `; so does ${BOTH}, after WebGPU` : ''}`, async () => {
        const p = await open();
        await start(p);
        await noAdapter(p, GLES, ['--frames', '3'], /^no-adapter /m);
        if (custom.length === 3) await noAdapter(p, BOTH, ['--frames', '3'], runHas ? /^no-adapter / : /^no-adapter webgpu: .*; gl: /m);
        await p.evaluate(() => window.box.shutdown());
      });
      skip('wgpu (Rust) drawing on a page, its numbers', `${browserName}'s workers have no WebGL 2 (docs/gui.md 2.3)`);
      return;
    } else {
      await step('wgpu, gles backend: the triangle on the page and in screenshot(), the last frame read back, the GPU worker gone at exit', async () => {
        const p = await open(gl);
        await start(p);
        await draws(p, GLES, ON_GL);
        await p.evaluate(() => window.box.shutdown());
      });
      if (custom.length === 3 && !(await adapterIn(gl))) {
        await step(`${BOTH} where workers have no WebGPU adapter (${browserName}): it falls back to GL, says so, and draws`, async () => {
          const p = await open(gl);
          await start(p);
          await draws(p, BOTH, FELL_BACK);
          console.log(`  ${(await out(p, 'n')).match(FELL_BACK.backend)[0]}`);
          await p.evaluate(() => window.box.shutdown());
        });
      }
    }

    // Chromium: a Chromium of the step's own with the WebGPU switches.
    if (browserName === 'chromium' && (custom.length === 3 || reference)) own = await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES });
    const webgpu = own ?? (runHas ? run : null);
    if (custom.length === 3 && webgpu) {
      for (const where of ['page', 'frame']) {
        await step(`${WEBGPU} (${where}): wgpu on h5box's WebGPU, the triangle on the page and in screenshot(), read back, the GPU worker gone at exit; ${BOTH} takes WebGPU`, async () => {
          const p = await open(webgpu);
          await start(p, where === 'frame');
          await draws(p, WEBGPU, ON_WEBGPU);
          await readsBack(p, BOTH, ON_WEBGPU);
          await p.evaluate(() => window.box.shutdown());
        });
      }
      await step(`${COMPUTE}: compute on h5box's WebGPU (direct, indirect), an error scope, compilation info, what WebGPU does not have, threads, the device destroyed`, async () => {
        const p = await open(webgpu);
        await start(p);
        await p.evaluate((n) => window.g.run('c', `/usr/bin/${n}`, ['--n', '65536', '--threads', '8']), COMPUTE);
        assert.equal(await exited(p, 'c', 120000), 0, await out(p, 'c'));
        const text = await out(p, 'c');
        assert.match(text, ON_WEBGPU.adapter);
        assert.match(text, /^compute 65536 direct ok$/m);
        assert.match(text, /^compute 65536 indirect ok$/m);
        // The browser's validation error, in the scope; where it is in the shader (line 1).
        assert.match(text, /^bad-shader Validation \S/m);
        assert.match(text, /^compilation-info [1-9]\d* 1:\d+$/m);
        // clear_texture: not in WebGPU; the browser's validation error names it, in the scope.
        assert.match(text, /^unsupported Validation .*h5box_not_supported_clear_texture/m);
        assert.match(text, /^threads 8 ok /m);
        assert.match(text, /^lost Destroyed /m);
        assert.doesNotMatch(text, /uncaptured-error|panicked|failed/);
        console.log(`  ${COMPUTE}: ${['times', 'threads', 'lost'].map((k) => text.match(new RegExp(`^${k} .*$`, 'm'))[0]).join('; ')}`);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step(`wgpu, numbers${own ? ` (${[...(custom.length === 3 ? [WEBGPU, BOTH] : []), ...(reference ? ['wgpu-triangle'] : [])].join(', ')} too, in turn, with the WebGPU switches)` : ''}: start to the first frame, each frame's CPU in the process and in the GPU worker, the size`, async () => {
      const progs = [GLES, ...(own && custom.length === 3 ? [WEBGPU, BOTH] : []), ...(own && reference ? ['wgpu-triangle'] : [])];
      const got = Object.fromEntries(progs.map((n) => [n, []]));
      for (const round of [0, 1]) {
        for (const prog of round ? [...progs].reverse() : progs) {
          const p = await open(own ?? gl);
          await start(p);
          await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--size', '640x480']), prog);
          await until(p, 'tri', /^first-frame /);
          const gw = await gpuWorker(p);
          const counts = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
          await p.waitForTimeout(1000);
          const sample = async () => ({ ...(await counts()), cpu: await p.evaluate((n) => window.g.cpu(n), prog) });
          const a = await sample();
          await p.waitForTimeout(4000);
          const b = await sample();
          const frames = b.swaps - a.swaps;
          assert.ok(frames > 3 && a.cpu !== null, `${prog}, round ${round}: ${frames} frames in ${Math.round(b.now - a.now)} ms, CPU ${a.cpu}`);
          const first = Number((await out(p, 'tri')).match(/^first-frame ([\d.]+)$/m)[1]);
          got[prog].push({ first, frame: (b.now - a.now) / frames, process: (b.cpu - a.cpu) / frames, busy: (b.busy - a.busy) / frames, spin: (b.spin - a.spin) / frames, commands: (b.commands - a.commands) / frames, bytes: (b.bytes - a.bytes) / frames });
          await p.evaluate(() => window.box.shutdown());
        }
      }
      const kind = { [GLES]: 'wgpu, gles', [WEBGPU]: 'wgpu, h5box-wgpu', [BOTH]: 'wgpu, both: WebGPU', 'wgpu-triangle': 'C, webgpu.h' };
      for (const [prog, rs] of Object.entries(got)) {
        const span = (k, d = 2) => `${Math.min(...rs.map((r) => r[k])).toFixed(d)}-${Math.max(...rs.map((r) => r[k])).toFixed(d)}`;
        const file = path.join(apps, `${prog}.wasm`);
        console.log(
          `  ${prog} (${kind[prog]}; ${browserName}${own ? ' with the WebGPU switches' : ''}): a frame ${span('frame')} ms; process CPU ${span('process')} ms; ` +
            `GPU worker busy ${span('busy', 3)} ms, spin ${span('spin', 3)} ms; ${span('commands', 0)} commands, ${span('bytes', 0)} bytes; first frame ${span('first', 0)} ms; ` +
            `${fs.statSync(file).size} bytes (gzip -9 ${gzipSync(fs.readFileSync(file), { level: 9 }).length})`,
        );
      }
      if (own && custom.length === 3) {
        const file = path.join(apps, `${COMPUTE}.wasm`);
        console.log(`  ${COMPUTE}: ${fs.statSync(file).size} bytes (gzip -9 ${gzipSync(fs.readFileSync(file), { level: 9 }).length})`);
      }
    });
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await display?.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
