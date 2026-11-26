// Native eframe through Wayland, on a page and in a frame: glow and wgpu's GL backend on the GL bridge (WebGL 2 in the
// GPU worker), and wgpu through h5box-wgpu on the worker's WebGPU (docs/webgpu.md "eframe 0.37"). egui-webgpu-demo
// has WebGPU alone; egui-webgpu-gl-demo takes WebGPU first and eframe's GL when WebGPU gives no adapter. Headless
// Chromium gives workers an adapter only with switches (99-display-webgpu.mjs): the WebGPU builds draw in a Chromium of
// the step's own that has them. Where workers have no adapter (the run's browsers), egui-webgpu-demo says why and exits
// 3, and egui-webgpu-gl-demo draws on GL.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

const { chromium, firefox } = createRequire(import.meta.url)('playwright');
const PROGRAMS = ['egui-glow-demo', 'egui-wgpu-demo'];
const WEBGPU = 'egui-webgpu-demo';
const WEBGPU_GL = 'egui-webgpu-gl-demo';
/** What the WebGPU builds say on stderr (h5box_wgpu::pick's words); libwebgpu's reason where there is no adapter. */
const ON_WEBGPU = /^h5box-wgpu: backend webgpu$/m;
const FELL_BACK = /^h5box-wgpu: backend gl \(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m;
const NO_WEBGPU = new RegExp(`^${WEBGPU}: display or renderer unavailable \\(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)`, 'm');
const TRIANGLE = 'wgpu-rs-triangle';
const MARKS = [[24, 24], [64, 24]];
const COLORS = [[32, 128, 224, 255], [224, 80, 32, 255]];
const near = (pixel, color) => pixel?.length === 4 && pixel.every((v, i) => Math.abs(v - color[i]) <= 3);
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];

async function start({ image, frameUrl }) {
  const { boot } = await import('/dist/h5box.js');
  const container = document.createElement('div');
  container.style.cssText = 'position:fixed; inset:0';
  document.body.append(container);
  window.box = await boot({
    rootfs: new URL('/' + image, frameUrl ?? location.href).href,
    ...(frameUrl && { frame: { url: frameUrl, parent: container } }),
  });
  await window.box.display.enable({ width: innerWidth, height: innerHeight });
  await window.box.display.attach(container, { shell: false, clipboard: false });
  window.runProgram = (program, args) => {
    const decoder = new TextDecoder();
    const run = (window.eguiRun = { text: '', result: null });
    const started = performance.timeOrigin + performance.now();
    window.box.exec(['/usr/bin/' + program, ...args], {
      onStdout: (bytes) => (run.text += decoder.decode(bytes, { stream: true })),
    }).then(
      (result) => (run.result = result),
      (error) => (run.result = { error: String(error) }),
    );
    return started;
  };
  window.pngPixels = async (png, points, region) => {
    const bytes = typeof png === 'string' ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : png;
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const pixels = points.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data));
    if (!region) return { pixels };
    const [x, y, width, height] = region;
    const { data } = ctx.getImageData(x, y, width, height);
    // A run of ink columns is a glyph. Different Han characters must have different
    // column profiles. Repeated .notdef boxes or question marks would all be alike.
    const luminance = (i) => data[i] + data[i + 1] + data[i + 2];
    const background = luminance(0);
    const glyphs = [];
    let glyph = [];
    for (let col = 0; col < width; col++) {
      let ink = 0;
      for (let row = 0; row < height; row++) if (Math.abs(luminance(4 * (row * width + col)) - background) > 120) ink++;
      if (ink) glyph.push(ink);
      else {
        if (glyph.length >= 3) glyphs.push(glyph.join(','));
        glyph = [];
      }
    }
    if (glyph.length >= 3) glyphs.push(glyph.join(','));
    return { pixels, glyphs: new Set(glyphs).size };
  };
}

function compose(text) {
  const textarea = [...document.querySelectorAll('div')].map((el) => el.shadowRoot?.querySelector('textarea.ime')).find(Boolean);
  if (!textarea) throw new Error('egui has no Wayland text input');
  textarea.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  textarea.value = 'ni';
  textarea.setSelectionRange(2, 2);
  textarea.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'ni', bubbles: true }));
  textarea.dispatchEvent(new InputEvent('input', { data: 'ni', inputType: 'insertCompositionText', isComposing: true, bubbles: true }));
  textarea.dispatchEvent(new CompositionEvent('compositionend', { data: text, bubbles: true }));
}

async function waitFor(read, predicate, description, timeout = 30000, interval = 30) {
  let value;
  for (const end = performance.now() + timeout; performance.now() < end; ) {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error(description + ': ' + JSON.stringify(value));
}

async function inWorker(page, script) {
  return page.evaluate((script) => new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
    const worker = new Worker(url);
    const done = (supported) => {
      worker.terminate();
      URL.revokeObjectURL(url);
      resolve(supported);
    };
    worker.onmessage = ({ data }) => done(data);
    worker.onerror = () => done(false);
  }), script);
}
const hasWorkerGl = (page) => inWorker(page, "postMessage(!!new OffscreenCanvas(1, 1).getContext('webgl2'))");
const hasWorkerAdapter = (page) => inWorker(page, 'navigator.gpu ? navigator.gpu.requestAdapter().then((a) => postMessage(!!a), () => postMessage(false)) : postMessage(false)');

async function firefoxWithGl() {
  const xvfb = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((file) => fs.existsSync(file));
  if (!xvfb) throw new Error('Firefox needs Xvfb for worker WebGL 2');
  const display = ':' + (90 + Math.floor(Math.random() * 400));
  const server = spawn(xvfb, [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const browser = await firefox.launch({ env: { ...process.env, DISPLAY: display } });
    return { browser, close: async () => { await browser.close(); server.kill(); } };
  } catch (error) {
    server.kill();
    throw error;
  }
}

export { firefoxWithGl, hasWorkerGl, start as startEgui, waitFor };

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const withApp = (name) => fs.existsSync(path.join(appsDir, name + '.wasm'));
  if (!PROGRAMS.some(withApp)) return skip('egui', 'demo/apps has neither eframe renderer');
  const image = 'demo/e2e-egui-' + randomBytes(4).toString('hex') + '.h5img';
  const webgpuBuilds = [WEBGPU, WEBGPU_GL].filter(withApp);
  if (webgpuBuilds.length < 2) skip('egui on h5box\'s WebGPU', `demo/apps has no ${[WEBGPU, WEBGPU_GL].filter((n) => !withApp(n)).join(', ')} (build-egui.sh, the program package that brings them)`);
  const programs = ['busybox', ...PROGRAMS, ...webgpuBuilds, 'fonts-noto-sans-sc', ...(withApp(TRIANGLE) ? [TRIANGLE] : [])];
  assert.ok(PROGRAMS.every(withApp) && fs.existsSync(path.join(appsDir, 'fonts-noto-sans-sc.tar.gz')), 'the egui package has both renderers and the CJK font');
  const entries = await rootfsEntries({ appsDir, programs });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = 'http://localhost:' + pages.port + '/dist/frame.html';
  let extraFirefox;
  let measurementBrowser;
  let webgpuChromium;
  const withPage = async (browser, frame, test) => {
    const context = await browser.newContext({ viewport: { width: 960, height: 700 }, deviceScaleFactor: 1 });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(start, { image, frameUrl: frame ? frameUrl : null });
      try {
        await test(p);
      } finally {
        await p.evaluate(() => window.box.shutdown());
      }
    } finally {
      await context.close();
    }
  };
  const run = (p, program, args = []) => p.evaluate(([name, argv]) => window.runProgram(name, argv), [program, args]);
  const out = (p) => p.evaluate(() => window.eguiRun.text);
  const until = (p, regex) => waitFor(async () => {
    const run = await p.evaluate(() => window.eguiRun);
    if (run.result && !regex.test(run.text)) throw new Error('egui ended before ' + regex + ': ' + JSON.stringify(run.result));
    return run.text;
  }, (text) => regex.test(text), 'egui output should match ' + regex);
  const result = async (p) => {
    try {
      return await waitFor(() => p.evaluate(() => window.eguiRun.result), Boolean, 'egui exit');
    } catch (error) {
      throw new Error(error.message + '; stdout: ' + await out(p), { cause: error });
    }
  };
  const findWindow = (p, title, predicate = () => true) => waitFor(
    () => p.evaluate(async (name) => (await window.box.display.windows()).find((w) => w.title === name), title),
    (w) => w && predicate(w), 'egui window ' + title,
  );
  const imagePixels = (p, w, region) => p.evaluate(
    async ([id, points, area]) => window.pngPixels(await window.box.display.screenshot({ window: id }), points, area),
    [w.id, MARKS, region],
  );
  const pagePixels = async (p, w, region) => {
    const png = (await p.screenshot()).toString('base64');
    const points = MARKS.map(([x, y]) => [w.x + x, w.y + y]);
    const area = region && [w.x + region[0], w.y + region[1], ...region.slice(2)];
    return p.evaluate(([bytes, pts, r]) => window.pngPixels(bytes, pts, r), [png, points, area]);
  };
  const carriesMarks = ({ pixels }) => pixels.every((pixel, i) => near(pixel, COLORS[i]));
  const close = async (p, w) => {
    await p.evaluate((id) => window.box.display.close(id), w.id);
    const r = await result(p);
    assert.equal(r.exitCode, 0, JSON.stringify(r));
    return r;
  };
  /** The page's GPU worker (the program's: it goes with it). */
  const gpuWorker = (p) => waitFor(() => p.workers().find((w) => w.url().includes('gpu.worker.js')), Boolean, 'the GPU worker');
  const input = (p, events) => p.evaluate((events) => window.box.display.input(events), events);
  const press = (key) => [{ type: 'key', key, pressed: true }, { type: 'key', key, pressed: false }];
  const ctrl = (p, key) => input(p, [{ type: 'key', key: 'ControlLeft', pressed: true }, ...press(key), { type: 'key', key: 'ControlLeft', pressed: false }]);

  try {
    let browser = page.context().browser();
    let gl = await hasWorkerGl(page);
    if (!gl && browserName === 'firefox') {
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
      gl = true;
    }
    // Where workers have no WebGPU adapter (the run's browsers).
    const runAdapter = await hasWorkerAdapter(page);
    if (webgpuBuilds.length === 2 && !runAdapter) {
      await step(WEBGPU + ' where workers have no WebGPU adapter (' + browserName + '): it says why and exits 3', async () => withPage(page.context().browser(), false, async (p) => {
        await run(p, WEBGPU, ['--frames', '3']);
        const r = await result(p);
        assert.equal(r.exitCode, 3, JSON.stringify(r));
        assert.match(r.stderr, NO_WEBGPU);
        console.log('  ' + r.stderr.match(new RegExp(`^${WEBGPU}: .*$`, 'm'))[0]);
      }));
    }
    if (!gl) {
      await step('egui on GL without worker WebGL 2 exits with a GPU error', async () => withPage(browser, false, async (p) => {
        for (const program of [...PROGRAMS, ...(webgpuBuilds.length === 2 ? [WEBGPU_GL] : [])]) {
          await run(p, program, ['--frames', '3']);
          const r = await result(p);
          assert.ok(r.exitCode > 0, JSON.stringify(r));
          assert.match(r.stdout + r.stderr, /EGL|OpenGL|adapter|GPU/i);
          if (program === WEBGPU_GL) assert.match(r.stderr, FELL_BACK);
        }
      }));
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint egui');
      return;
    }

    // `program` in `on` (a browser): `backend`, what it says on stderr (none for glow and wgpu).
    const interacts = (on, frame, program, backend) =>
      step(program + ' on ' + (frame ? 'a frame' : 'the page') + ' paints, edits, copies and pastes, resizes, and closes', async () =>
        withPage(on, frame, async (p) => {
          // Establish the embedder's selection before the application gets the seat.
          await p.evaluate(() => window.box.display.writeClipboard('pasted 中文'));
          // The compositor captures a GPU window at its next present.
          await run(p, program, ['--continuous']);
          const layout = /^layout button (\d+) (\d+) text (\d+) (\d+) cjk (\d+) (\d+) (\d+) (\d+)$/m;
          const [bx, by, tx, ty, ...cjk] = (await until(p, layout)).match(layout).slice(1).map(Number);
          await until(p, /^cjk-font true$/m);
          const w = await findWindow(p, program);
          for (const capture of [imagePixels, pagePixels]) {
            const shot = await waitFor(() => capture(p, w, cjk), carriesMarks, program + ' pixels');
            assert.ok(shot.glyphs >= 3, program + ' should draw distinct Han glyphs, saw ' + shot.glyphs);
          }
          // Playwright Firefox cannot drive this cross-origin frame. Use the embedder's
          // input API, including its preedit/commit events, to exercise the same Wayland client.
          const direct = frame && browserName === 'firefox';
          const click = (x, y) => direct
            ? input(p, [{ type: 'pointer', x: w.x + x, y: w.y + y }, { type: 'button', pressed: true }, { type: 'button', pressed: false }])
            : clickIn(p, w.x + x, w.y + y);
          await click(bx, by);
          await until(p, /^clicks 1$/m);
          await click(tx, ty);
          const screen = direct ? null : frame ? p.frames().find((f) => f.url().startsWith(frameUrl)) : p;
          if (!direct) {
            assert.ok(screen, 'the screen document exists');
            await screen.waitForFunction(() => [...document.querySelectorAll('div')].some((el) => {
              const shadow = el.shadowRoot;
              const ime = shadow?.querySelector('textarea.ime');
              return ime && shadow.activeElement === ime;
            }));
          } else {
            // preedit rejects with EINVAL while the clicked text box has not enabled the input method.
            await waitFor(() => p.evaluate(async () => {
              try {
                await window.box.display.input([{ type: 'preedit', text: '' }]);
                return true;
              } catch (error) {
                if (error.code !== 'EINVAL') throw error;
                return false;
              }
            }), Boolean, 'eframe activates Wayland text input');
          }
          for (const [key, text] of [['H', /^text h$/m], ['I', /^text hi$/m]]) {
            if (direct) await input(p, press('Key' + key));
            else await p.keyboard.press(key.toLowerCase());
            await until(p, text);
          }
          if (direct) await input(p, [{ type: 'preedit', text: 'ni' }, { type: 'text', text: '你好' }]);
          else await screen.evaluate(compose, '你好');
          await until(p, /^text hi你好$/m);
          await ctrl(p, 'KeyA');
          await ctrl(p, 'KeyV');
          await until(p, /^text pasted 中文$/m);
          await input(p, [...press('End'), ...press('KeyA')]);
          await until(p, /^text pasted 中文a$/m);
          await ctrl(p, 'KeyA');
          await ctrl(p, 'KeyC');
          await waitFor(() => p.evaluate(() => window.box.display.readClipboard()), (text) => text === 'pasted 中文a', 'copied to the embedder');
          await p.evaluate((id) => window.box.display.update(id, { width: 720, height: 500 }), w.id);
          const resized = await findWindow(p, program, (w) => w.width === 720 && w.height === 500);
          await until(p, /^size 720 500$/m);
          await waitFor(() => pagePixels(p, resized), carriesMarks, 'redrawn after resizing');
          const r = await close(p, resized);
          if (backend) assert.match(r.stderr, backend);
        }),
      );
    // On the page, before: nothing presented while nothing changes (as the GL renderers, docs/webgpu.md).
    const readsBack = (on, frame, program, backend) =>
      step(program + ' on ' + (frame ? 'a frame' : 'the page') + (frame ? '' : ' stays idle,') + ' presents and reads back eight frames', async () =>
        withPage(on, frame, async (p) => {
          if (!frame) {
            await run(p, program, []);
            const w = await findWindow(p, program);
            await waitFor(() => pagePixels(p, w), carriesMarks, program + ' pixels');
            const gpu = await gpuWorker(p);
            await p.waitForTimeout(1000);
            const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);
            const before = await swaps();
            await p.waitForTimeout(2000);
            assert.equal(await swaps() - before, 0, program + ' presents while idle');
            await close(p, w);
          }
          await run(p, program, ['--frames', '8']);
          const r = await result(p);
          assert.equal(r.exitCode, 0, JSON.stringify(r));
          assert.match(r.stdout, /^frames 8$/m);
          const lines = ['blue', 'orange'].map((name) => r.stdout.match(new RegExp('^pixel ' + name + ' ([0-9 ]+)$', 'm'))?.[1].split(' ').map(Number));
          assert.ok(carriesMarks({ pixels: lines }), r.stdout);
          if (backend) assert.match(r.stderr, backend);
        }),
      );

    // The browser with GL (Firefox's on an X display) may have one.
    const glAdapter = browser === page.context().browser() ? runAdapter : await (async () => {
      const context = await browser.newContext();
      try {
        const p = await context.newPage();
        await p.goto(pages.pageAt());
        return await hasWorkerAdapter(p);
      } finally {
        await context.close();
      }
    })();
    const measuring = process.env.H5BOX_EGUI_BENCH === '1';
    if (!measuring) {
      const onGl = [...PROGRAMS.map((program) => [program, null]), ...(webgpuBuilds.length === 2 && !glAdapter ? [[WEBGPU_GL, FELL_BACK]] : [])];
      for (const frame of [false, true]) for (const [program, backend] of onGl) {
        await interacts(browser, frame, program, backend);
        await readsBack(browser, frame, program, backend);
      }
      // Chromium: one of the step's own with the WebGPU switches; elsewhere the browser with GL, if its workers have an adapter.
      if (browserName === 'chromium') webgpuChromium = await chromium.launch({ args: WEBGPU_SWITCHES });
      const onWebgpu = webgpuChromium ?? (glAdapter ? browser : null);
      if (webgpuBuilds.length === 2 && onWebgpu) for (const frame of [false, true]) for (const program of webgpuBuilds) {
        await interacts(onWebgpu, frame, program, ON_WEBGPU);
        await readsBack(onWebgpu, frame, program, ON_WEBGPU);
      }
    }

    // Time the renderers separately from the regression lanes so they do not compete for CPU.
    if (measuring) await step('egui idle and continuous rendering measurements', async () => {
      if (browserName === 'chromium') measurementBrowser = await chromium.launch({ args: WEBGPU_SWITCHES });
      const measure = (program, continuous) => withPage(measurementBrowser ?? browser, false, async (p) => {
        const worker = p.waitForEvent('worker', { predicate: (w) => w.url().includes('gpu.worker.js'), timeout: 30000 });
        worker.catch(() => {});
        const started = await run(p, program, ['--size', '640x480', ...(continuous && program !== TRIANGLE ? ['--continuous'] : [])]);
        const gpu = await worker;
        const counts = () => gpu.evaluate(() => ({ ...self.h5boxGpu, now: performance.timeOrigin + performance.now() }));
        const first = await waitFor(counts, (value) => value.swaps > 0, 'first GPU swap', 30000, 5);
        const w = await findWindow(p, program === TRIANGLE ? 'wgpu-rs-triangle' : program);
        const sample = async () => {
          const stat = await p.evaluate((pid) => window.box.readFile('/proc/' + pid + '/stat', 'utf-8'), w.pid);
          const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          return { ...(await counts()), cpu: (Number(fields[11]) + Number(fields[12])) * 10 };
        };
        await p.waitForTimeout(1000);
        const a = await sample();
        await p.waitForTimeout(4000);
        const b = await sample();
        const elapsed = b.now - a.now;
        const frames = b.swaps - a.swaps;
        if (continuous) assert.ok(frames > 3, program + ' should keep drawing');
        const file = fs.readFileSync(path.join(appsDir, program + '.wasm'));
        console.log('  egui-numbers ' + JSON.stringify({
          program, browser: browserName, continuous, frames, elapsed, first: first.now - started,
          cpu: b.cpu - a.cpu, gpu: b.busy - a.busy, spin: b.spin - a.spin,
          commands: b.commands - a.commands, bytes: b.bytes - a.bytes,
          wasm: file.length, gzip: gzipSync(file, { level: 9 }).length,
        }));
        await close(p, w);
      });
      // The WebGPU builds take WebGPU in the Chromium with the switches; egui-webgpu-gl-demo falls back to GL in Firefox.
      const webgpuNames = webgpuBuilds.length < 2 ? [] : measurementBrowser ? webgpuBuilds : glAdapter ? webgpuBuilds : [WEBGPU_GL];
      const names = [...PROGRAMS, ...webgpuNames, ...(withApp(TRIANGLE) ? [TRIANGLE] : [])];
      for (const order of [names, [...names].reverse()]) {
        for (const program of order) {
          if (program !== TRIANGLE) await measure(program, false);
          await measure(program, true);
        }
      }
    });
  } finally {
    await measurementBrowser?.close();
    await webgpuChromium?.close();
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
