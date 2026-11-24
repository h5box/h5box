// wgpu, the Rust library, on a page (docs/webgpu.md "Rust"): wgpu-rs-triangle, a program on wgpu's public API and
// winit's Wayland backend, draws an orange triangle over a blue background in a window, on an image of the step's own
// (mkrootfs names it; no other image has it). Its gles backend goes through h5box's EGL and OpenGL ES to WebGL 2 in the
// GPU worker, which Chromium's and Firefox's workers have (headless Firefox on an X display of the step's own, as
// 95-display-gl.mjs): the triangle on the page and in box.display.screenshot(), the
// last frame read back, the GPU worker gone when it exits; then the numbers (start to the first frame, each frame's CPU
// in the process and in the GPU worker, the program's size; in Chromium, in a Chromium of the step's own with the WebGPU
// switches, in turn with wgpu-triangle, the same triangle in C on libwebgpu). WebKit's workers have no WebGL: there the
// program gets EGL's failure and exits 3 (checked), the rest is skipped saying so.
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
const PROGRAM = 'wgpu-rs-triangle';

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const missing = [`${PROGRAM}.wasm`, 'busybox.wasm'].filter((f) => !fs.existsSync(path.join(apps, f)));
  if (missing.length) {
    skip('wgpu (Rust) on a page', `demo/apps has no ${missing.join(', ')} (tools/toolchain/rust/build-wgpu-rs.sh; the program package apps-g14)`);
    return;
  }
  const IMAGE = `demo/e2e-wgpu-rs-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  const reference = fs.existsSync(path.join(apps, 'wgpu-triangle.wasm'));
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs: ['busybox', PROGRAM, ...(reference ? ['wgpu-triangle'] : [])] }) });
  const pages = await serveEmbedders(root);
  const opened = [];
  /** A page of its own, the earlier ones closed. */
  const open = async (browser = page.context().browser()) => {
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
      const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === PROGRAM);
      if (w) return w;
    }
    throw new Error(`no window ${PROGRAM}; it printed:\n${await out(p, name)}`);
  };
  const shown = async (p, points) => p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points]);
  const seen = async (p, points, wants, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 10000; !got.every((g, i) => near(g, wants[i])) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, wants[i]), `${what}: ${points[i]}: ${g} is not ${wants[i]}`));
  };
  const start = async (p, w = 900, h = 600) =>
    p.evaluate(
      async ([w, h]) => {
        window.box = await window.g.boot();
        await window.box.display.enable({ width: w, height: h });
        await window.box.display.attach(window.g.container(w, h), { shell: false });
      },
      [w, h],
    );
  /** Whether workers on `browser`'s pages have WebGL 2 (WebKit's have none). */
  const webgl = async (browser) =>
    (await open(browser)).evaluate(
      () =>
        new Promise((resolve) => {
          const src = "postMessage(!!new OffscreenCanvas(1, 1).getContext('webgl2'))";
          const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
          w.onmessage = (e) => resolve(e.data);
          w.onerror = () => resolve(false);
        }),
    );

  let own = null;
  let display = null;
  try {
    // Playwright's headless Firefox has WebGL only with an X display (as 95-display-gl.mjs).
    let gl = page.context().browser();
    if (!(await webgl(gl)) && browserName === 'firefox' && (display = await firefoxWithDisplay())) gl = display.browser;
    if (!(await webgl(gl))) {
      await step(`wgpu's gles backend where workers have no WebGL 2 (${browserName}): EGL fails, the program says there is no adapter and exits 3`, async () => {
        const p = await open();
        await start(p);
        await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--frames', '3']), PROGRAM);
        assert.equal(await exited(p, 'tri'), 3, await out(p, 'tri'));
        assert.match(await out(p, 'tri'), /^no-adapter /m);
        await p.evaluate(() => window.box.shutdown());
      });
      skip('wgpu (Rust) drawing on a page, its numbers', `${browserName}'s workers have no WebGL 2 (docs/gui.md 2.3)`);
      return;
    }

    await step('wgpu, gles backend: the triangle on the page and in screenshot(), the last frame read back, the GPU worker gone at exit', async () => {
      const p = await open(gl);
      await start(p);
      const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
      worker.catch(() => {});
      await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--size', '320x240']), PROGRAM);
      await until(p, 'tri', /^first-frame /);
      const text = await out(p, 'tri');
      assert.match(text, /^adapter .* \| Gl \| /m);
      const w = await windowOf(p, 'tri');
      assert.deepEqual([w.width, w.height], [320, 240]);
      const corner = [w.x + 6, w.y + 6];
      const middle = [w.x + 160, w.y + 125];
      await seen(p, [corner, middle], [BACKGROUND, TRIANGLE], 'the window on the page');
      const pic = await p.evaluate(async ([pts]) => window.g.pixels(await window.box.display.screenshot(), pts), [[corner, middle]]);
      assert.ok(near(pic[0], BACKGROUND) && near(pic[1], TRIANGLE), `screenshot(): ${JSON.stringify(pic)}`);
      const gw = await worker;
      const gone = new Promise((resolve) => gw.once('close', resolve));
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'tri', /^close$/);
      assert.equal(await exited(p, 'tri'), 0, await out(p, 'tri'));
      await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('the GPU worker is still there 10 s after the exit'))]);
      // N frames, the last one read back.
      await p.evaluate((n) => window.g.run('n', `/usr/bin/${n}`, ['--frames', '30', '--size', '320x240']), PROGRAM);
      assert.equal(await exited(p, 'n'), 0, await out(p, 'n'));
      const n = await out(p, 'n');
      const px = (what) => n.match(new RegExp(`^pixel ${what} (\\d+) (\\d+) (\\d+) (\\d+)$`, 'm')).slice(1).map(Number);
      assert.ok(near(px('center'), TRIANGLE) && near(px('corner'), BACKGROUND), n);
      assert.match(n, /^frames 30 /m);
      await p.evaluate(() => window.box.shutdown());
    });

    // Chromium: in a Chromium of the step's own with the WebGPU switches (99-display-webgpu.mjs), the same triangle drawn by
    // wgpu-triangle (C, webgpu.h through libwebgpu: the path a custom wgpu backend would take) in turn with this one.
    if (browserName === 'chromium' && reference) own = await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES });
    await step(`wgpu, gles backend, numbers${own ? ' (and wgpu-triangle on WebGPU, in turn)' : ''}: start to the first frame, each frame's CPU in the process and in the GPU worker, the size`, async () => {
      const progs = [PROGRAM, ...(own ? ['wgpu-triangle'] : [])];
      const got = Object.fromEntries(progs.map((n) => [n, []]));
      for (const round of [0, 1]) {
        for (const prog of round ? [...progs].reverse() : progs) {
          const p = await open(own ?? gl);
          const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
          worker.catch(() => {});
          await start(p);
          await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--size', '640x480']), prog);
          const gw = await worker;
          const counts = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
          await until(p, 'tri', /^first-frame /);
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
      for (const [prog, rs] of Object.entries(got)) {
        const span = (k, d = 2) => `${Math.min(...rs.map((r) => r[k])).toFixed(d)}-${Math.max(...rs.map((r) => r[k])).toFixed(d)}`;
        const file = path.join(apps, `${prog}.wasm`);
        console.log(
          `  ${prog} (${prog === PROGRAM ? 'wgpu, gles' : 'C, webgpu.h'}; ${browserName}${own ? ' with the WebGPU switches' : ''}): a frame ${span('frame')} ms; process CPU ${span('process')} ms; ` +
            `GPU worker busy ${span('busy', 3)} ms, spin ${span('spin', 3)} ms; ${span('commands', 0)} commands, ${span('bytes', 0)} bytes; first frame ${span('first', 0)} ms; ` +
            `${fs.statSync(file).size} bytes (gzip -9 ${gzipSync(fs.readFileSync(file), { level: 9 }).length})`,
        );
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
