#!/usr/bin/env node
// Display, shell, terminal, LVGL, OpenGL ES, WebGPU, wgpu-rs and egui benchmarks
// moved out of the browser regression gate (docs/testing.md).
//
// Usage: npm run build && [BROWSER=chromium|firefox|webkit] node tests/e2e/display-bench.mjs [--only <regex>]
//
// Benchmarks:
//   page        1280x800 redraw (120 frames) & first frame after attach()
//   shell       1280x800 drag (60 moves) & interactive resize (30 moves)
//   foot        foot start to first frame, 1 MB cat, key-to-frame, memory & gzip -9 sizes (dpr 1 & 1.5)
//   popup       right-click to sdl3-demo menu latency (10 menus)
//   lvgl        lvgl-demo first frame, slideshow fps, key-to-frame, memory & gzip -9 size
//   gl          gles2-demo command cost / round trip / 120f / key-to-frame & sdl3-gl-demo GL vs software
//   gl-apps     raylib-demo & imgui-demo frame times, key-to-frame & gzip -9 sizes
//   webgpu      wgpu-triangle requestAdapter/requestDevice, command cost, Fifo/Immediate & sizes
//   webgpu-apps imgui-demo (GL) vs imgui-wgpu-demo (WebGPU) frame CPU/GPU/commands & sizes
//   wgpu-rs     wgpu-rs-triangle (gles/webgpu/both) vs wgpu-triangle frame CPU/GPU & sizes
//   egui        egui glow / wgpu / webgpu idle & continuous rendering measurements

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { keysFor, WAYLAND_CLIENT_PY } from '../integration/display-cases.ts';
import { linkCachedImage } from '../integration/image-cache.ts';
import { serveEmbedders } from './embedders.mjs';
import { clickIn } from './frame-focus.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './steps/99-display-egui.mjs';

const playwright = createRequire(import.meta.url)('playwright');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const apps = path.join(root, 'demo/apps');
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const near = (got, want, d = 6) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
const have = (f) => fs.existsSync(path.join(apps, f));
const sizeOf = (rel) => fs.statSync(path.join(root, rel)).size;
const gzOf = (rel) => gzipSync(fs.readFileSync(path.join(root, rel)), { level: 9 }).length;

const onlyIdx = process.argv.indexOf('--only');
const only = onlyIdx >= 0 ? new RegExp(process.argv[onlyIdx + 1], 'i') : null;
const browserName = process.env.BROWSER ?? 'chromium';

async function setupPage(image) {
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
    run(name, prog, args, env) {
      const o = (this.outs[name] = { text: '', code: null });
      window.box.run(prog, args, { env, onStdout: (d) => (o.text += dec.decode(d)), onStderr: (d) => (o.text += dec.decode(d)) }).then(
        (c) => (o.code = c),
        (e) => (o.code = String(e)),
      );
    },
    async pixels(png, points) {
      const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      g.drawImage(bitmap, 0, 0);
      return points.map(([x, y]) => [...g.getImageData(x, y, 1, 1).data]);
    },
    async cpu(comm) {
      const p = (await window.box.processes()).find((x) => x.comm === comm);
      if (!p) return null;
      const fields = (await window.box.readFile(`/proc/${p.pid}/stat`, 'utf-8')).replace(/^.*\) /, '').split(' ');
      return (Number(fields[11]) + Number(fields[12])) * 10;
    },
    now: () => performance.timeOrigin + performance.now(),
  };
}

const untilOut = (p, name, pattern, ms = 120000) =>
  p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.g.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms });
const outOf = (p, name) => p.evaluate((n) => window.g.outs[n].text, name);
const exitedOf = (p, name, ms = 120000) => p.waitForFunction((n) => window.g.outs[n].code !== null, name, { timeout: ms }).then(() => p.evaluate((n) => window.g.outs[n].code, name));
const windowWhen = async (p, title, test = () => true) => {
  for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
    const w = (await p.evaluate(() => window.box.display.windows())).find((x) => x.title === title);
    if (w && test(w)) return w;
  }
  throw new Error(`window ${title} not found`);
};
const shownAt = async (p, points) => p.evaluate(async ([b64, pts]) => window.g.pixels(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), pts), [(await p.screenshot()).toString('base64'), points]);

async function runAll() {
  const pages = await serveEmbedders(root);
  const browser = await playwright[browserName].launch();
  let extraGl = null;
  let webgpuBrowser = null;
  const getGlBrowser = async () => {
    if (browserName !== 'firefox') return browser;
    if (!extraGl) extraGl = await firefoxWithGl();
    return extraGl?.browser ?? browser;
  };
  const getWebGpuBrowser = async () => {
    if (browserName !== 'chromium') return null;
    if (!webgpuBrowser) webgpuBrowser = await playwright.chromium.launch({ args: WEBGPU_SWITCHES });
    return webgpuBrowser;
  };
  const withPage = async (b, image, options, fn) => {
    const context = await b.newContext(options);
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(setupPage, image);
      try {
        return await fn(p);
      } finally {
        await p.evaluate(() => window.box?.shutdown()).catch(() => {});
      }
    } finally {
      await context.close();
    }
  };
  const runBench = async (name, fn) => {
    if (only && !only.test(name)) return;
    console.log(`\n=== ${name} (${browserName}) ===`);
    await fn();
  };

  try {
    await runBench('page', async () => {
      if (!have('python3.wasm')) return console.log('  skipped: needs python3');
      await withPage(browser, 'demo/rootfs.h5img', { viewport: { width: 1280, height: 800 } }, async (p) => {
        const painter = p.waitForEvent('worker', { predicate: (w) => w.url().includes('display.worker.js'), timeout: 30000 });
        await p.evaluate(async (client) => {
          window.box = await window.g.boot();
          await window.box.writeFile('/tmp/wl.py', client);
          await window.box.display.enable();
          await window.box.display.attach(window.g.container(1280, 800), { shell: false });
        }, WAYLAND_CLIENT_PY);
        const w = await painter;
        await p.evaluate(() => window.g.run('fast', '/usr/bin/python3', ['/tmp/wl.py', 'fast', 'org.example.fast', '1280', '800', '808080', '--frames', '120', '--redraw']));
        await untilOut(p, 'fast', /^frames 120 \d+$/);
        const ms = Number((await outOf(p, 'fast')).match(/^frames 120 (\d+)$/m)[1]);
        const f = (await w.evaluate(() => self.h5boxFrames.slice())).filter((x) => x.width === 1280).slice(-60);
        const part = (k) => {
          const xs = f.map((x) => x[k]).filter((x) => x !== undefined);
          return `${round(median(xs))} ms (max ${round(Math.max(...xs))})`;
        };
        console.log(`  120 frames of 1280x800 in ${ms} ms (${Math.round(120000 / ms)} fps); wait ${part('wait')}, convert ${part('convert')}, put ${part('put')}, shown ${part('shown')}`);
        await p.evaluate(() => window.box.display.detach());
        const painter2 = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
        const t0 = performance.now();
        await p.evaluate(() => window.box.display.attach(window.g.container(1280, 800), { shell: false }));
        const attached = Math.round(performance.now() - t0);
        const w2 = await painter2;
        for (const end = performance.now() + 30000; !(await w2.evaluate(() => self.h5boxFrames.length)) && performance.now() < end; ) await p.waitForTimeout(10);
        const [first] = await w2.evaluate(() => self.h5boxFrames.slice());
        console.log(`  attach() ${attached} ms, first frame ${Math.round(performance.now() - t0)} ms (convert ${round(first.convert)} ms, put ${round(first.put)} ms)`);
      });
    });

    await runBench('shell', async () => {
      if (!have('python3.wasm')) return console.log('  skipped: needs python3');
      await withPage(browser, 'demo/rootfs.h5img', { viewport: { width: 1400, height: 900 } }, async (p) => {
        const painter = p.waitForEvent('worker', { predicate: (w) => w.url().includes('display.worker.js'), timeout: 30000 });
        await p.evaluate(async (client) => {
          window.box = await window.g.boot();
          await window.box.writeFile('/tmp/wl.py', client);
          await window.box.display.enable();
          await window.box.display.attach(window.g.container(1400, 900));
        }, WAYLAND_CLIENT_PY);
        const worker = await painter;
        const c = await p.evaluate(async () => new TextDecoder('latin1').decode(await window.box.readFile('/usr/bin/wl-client').catch(() => new Uint8Array(0))).includes('--maximize'));
        const args = ['big', 'org.example.big', '1280', '800', '808080', '--resize'];
        if (c) await p.evaluate((a) => window.g.run('big', '/usr/bin/wl-client', a), args);
        else await p.evaluate((a) => window.g.run('big', '/usr/bin/python3', ['/tmp/wl.py', ...a]), args);
        await untilOut(p, 'big', /^mapped$/);
        const w = await windowWhen(p, 'big');
        const t0 = await p.evaluate(() => performance.now());
        await p.mouse.move(w.x + 300, w.y - 15);
        await p.mouse.down();
        for (let i = 1; i <= 60; i++) await p.mouse.move(w.x + 300 + i * 2, w.y - 15 + i);
        await p.mouse.up();
        const moved = await windowWhen(p, 'big', (x) => x.x === w.x + 120);
        const t1 = await p.evaluate(() => performance.now());
        const during = (await p.evaluate(() => document.querySelector('#screen > div').h5boxLayouts.slice())).filter((l) => l.at >= t0 && l.at <= t1);
        console.log(`  drag 1280x800: 60 moves, ${during.length} layouts in ${Math.round(t1 - t0)} ms (${round(median(during.map((l) => l.ms)))} ms each)`);
        const before = (await outOf(p, 'big')).split('\n').length;
        const t2 = performance.now();
        await p.mouse.move(moved.x - 3, moved.y - 33);
        await p.mouse.down();
        for (let i = 1; i <= 30; i++) await p.mouse.move(moved.x - 3 + i * 4, moved.y - 33 + i * 3);
        await p.mouse.up();
        await untilOut(p, 'big', /^configure 1160 710 activated$/);
        const ms = Math.round(performance.now() - t2);
        const drawnSizes = (await outOf(p, 'big')).split('\n').slice(before).filter((l) => l.startsWith('drawn')).length;
        const f = (await worker.evaluate(() => self.h5boxFrames)).slice(-drawnSizes);
        console.log(`  resize: ${drawnSizes} sizes in ${ms} ms (convert ${round(median(f.map((x) => x.convert)))} ms, put ${round(median(f.map((x) => x.put)))} ms)`);
      });
    });

    await runBench('foot', async () => {
      const req = ['foot.wasm', 'foot-data.tar.gz', 'busybox.wasm', 'bash.wasm', 'sdl3-demo.wasm'];
      if (!req.every(have)) return console.log(`  skipped: needs ${req.join(', ')}`);
      const img = await linkCachedImage(root, 'foot-e2e', { appsDir: apps, programs: ['busybox', 'bash', 'coreutils', 'vim', 'foot', 'python3', 'sdl3-demo'].filter((p) => have(`${p}.wasm`)) });
      try {
        for (const dpr of [1, 1.5]) {
          await withPage(browser, img.image, { viewport: { width: 1100, height: 800 }, deviceScaleFactor: dpr }, async (p) => {
            if ((await p.evaluate(() => devicePixelRatio)) !== dpr) return console.log(`  dpr ${dpr}: unsupported`);
            const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
            await p.evaluate(async () => {
              window.box = await window.g.boot();
              await window.box.display.enable();
              await window.box.display.attach(window.g.container(1000, 700));
            });
            const worker = await painter;
            const frames = () => worker.evaluate(() => self.h5boxFrames.slice());
            const t0 = await p.evaluate(() => window.g.now());
            await p.evaluate(() => window.g.run('foot', '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: '$ ' }));
            const w = await windowWhen(p, 'foot');
            let f = [];
            for (const end = performance.now() + 30000; !(f = await frames()).some((x) => x.at > t0) && performance.now() < end; ) await p.waitForTimeout(10);
            const first = Math.round(f.find((x) => x.at > t0).at - t0);
            await p.evaluate(() => window.box.writeFile('/tmp/big.txt', Array.from({ length: 16384 }, (_, i) => `line ${String(i).padStart(6, '0')} ${'x'.repeat(49)}`).join('\n') + '\n'));
            await clickIn(p, w.x / dpr + 50, w.y / dpr + 50);
            const type = async (text) => {
              for (const k of keysFor(text)) {
                if (k.pressed) await p.keyboard.down(k.key);
                else await p.keyboard.up(k.key);
              }
            };
            await type('clear\n');
            await p.waitForTimeout(300);
            const drawsBefore = await worker.evaluate(() => self.h5boxPainter.draws);
            const c0 = await p.evaluate(() => window.g.now());
            await type('cat /tmp/big.txt; echo done > /tmp/cat-done\n');
            for (const end = performance.now() + 120000; !(await p.evaluate(() => window.box.exists('/tmp/cat-done'))) && performance.now() < end; ) await p.waitForTimeout(50);
            const catMs = Math.round((await p.evaluate(() => window.g.now())) - c0);
            const draws = (await worker.evaluate(() => self.h5boxPainter.draws)) - drawsBefore;
            const parts = (await frames()).filter((x) => x.at > c0 && x.width > 300);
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
            await windowWhen(p, 'sdl3-demo');
            await p.waitForTimeout(500);
            const sdlMem = await usage('sdl3-demo');
            console.log(`  foot (dpr ${dpr}): ${w.width}x${w.height}; first ${first} ms; cat 1 MB ${catMs} ms (${draws} draws, convert ${round(median(parts.map((x) => x.convert)))} ms, put ${round(median(parts.map((x) => x.put)))} ms); key ${round(median(lat))} ms; mem foot ${Math.round(footMem / 1048576)} MiB, sdl3 ${Math.round(sdlMem / 1048576)} MiB`);
          });
        }
        console.log(`  foot.wasm ${sizeOf('demo/apps/foot.wasm')} bytes (gzip -9 ${gzOf('demo/apps/foot.wasm')}), foot-data.tar.gz ${sizeOf('demo/apps/foot-data.tar.gz')} bytes`);
      } finally {
        img.cleanup();
      }
    });

    await runBench('popup', async () => {
      if (!have('sdl3-demo.wasm')) return console.log('  skipped: needs sdl3-demo');
      await withPage(browser, 'demo/rootfs.h5img', { viewport: { width: 1000, height: 700 } }, async (p) => {
        const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
        await p.evaluate(async () => {
          window.box = await window.g.boot();
          await window.box.display.enable();
          await window.box.display.attach(window.g.container(900, 600));
          window.g.presses = [];
          addEventListener('pointerdown', (ev) => window.g.presses.push(performance.timeOrigin + ev.timeStamp), true);
        });
        const worker = await painter;
        await p.evaluate(() => window.g.run('sdl', '/usr/bin/sdl3-demo', ['320', '240', '00ffff']));
        await untilOut(p, 'sdl', /^presented 320 240$/);
        const w = await windowWhen(p, 'sdl3-demo');
        const lat = [];
        for (let i = 0; i < 10; i++) {
          await clickIn(p, w.x + 150, w.y + 100);
          await p.waitForTimeout(150);
          const n = (await p.evaluate(() => window.g.outs.sdl.text.match(/^menu \d+ \d+$/gm)?.length ?? 0)) + 1;
          await clickIn(p, w.x + 20 + i, w.y + 20, { button: 'right' });
          await p.waitForFunction((n) => (window.g.outs.sdl.text.match(/^menu \d+ \d+$/gm)?.length ?? 0) >= n, n, { timeout: 10000 });
          const pressed = (await p.evaluate(() => window.g.presses)).at(-1);
          let got;
          for (const end = performance.now() + 5000; !(got = (await worker.evaluate(() => self.h5boxFrames.slice())).find((x) => x.width === 120 && x.height === 72 && x.at > pressed && x.shown !== undefined)) && performance.now() < end; ) await p.waitForTimeout(5);
          if (got) lat.push(got.at + got.shown - pressed);
        }
        console.log(`  popup menu latency: median ${round(median(lat))} ms (${lat.length} menus, ${round(Math.min(...lat))}-${round(Math.max(...lat))})`);
      });
    });

    await runBench('lvgl', async () => {
      if (!have('lvgl-demo.wasm') || !have('busybox.wasm')) return console.log('  skipped: needs lvgl-demo');
      const img = await linkCachedImage(root, 'lvgl', { appsDir: apps, programs: ['busybox', 'lvgl-demo'] });
      try {
        await withPage(browser, img.image, { viewport: { width: 1100, height: 800 } }, async (p) => {
          const painter = p.waitForEvent('worker', { predicate: (x) => x.url().includes('display.worker.js'), timeout: 30000 });
          await p.evaluate(async () => {
            window.box = await window.g.boot();
            await window.box.display.enable();
            await window.box.display.attach(window.g.container(1000, 700));
          });
          const worker = await painter;
          const frames = () => worker.evaluate(() => self.h5boxFrames.slice());
          const t0 = await p.evaluate(() => window.g.now());
          await p.evaluate(() => window.g.run('lvgl', '/usr/bin/lvgl-demo', []));
          const w = await windowWhen(p, 'lvgl-demo', (x) => x.width === 800);
          let f = [];
          for (const end = performance.now() + 30000; !(f = await frames()).some((x) => x.at > t0 && x.shown !== undefined) && performance.now() < end; ) await p.waitForTimeout(10);
          const first = Math.round(f.find((x) => x.at > t0 && x.shown !== undefined).at + f.find((x) => x.at > t0 && x.shown !== undefined).shown - t0);
          await p.waitForTimeout(500);
          await clickIn(p, w.x + 120, w.y + 415, { delay: 60 });
          await p.waitForTimeout(300);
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
          await exitedOf(p, 'lvgl', 20000);
          await p.evaluate(() => window.g.run('show', '/usr/bin/lvgl-demo', ['--slideshow']));
          await windowWhen(p, 'lvgl-demo', (x) => x.width === 800);
          await p.waitForTimeout(1500);
          const s0 = await p.evaluate(() => window.g.now());
          const draws0 = await worker.evaluate(() => self.h5boxPainter.draws);
          await p.waitForTimeout(3000);
          const draws = (await worker.evaluate(() => self.h5boxPainter.draws)) - draws0;
          const fps = (draws * 1000) / ((await p.evaluate(() => window.g.now())) - s0);
          const parts = (await frames()).filter((x) => x.at > s0);
          console.log(`  lvgl-demo.wasm ${sizeOf('demo/apps/lvgl-demo.wasm')} bytes (gzip -9 ${gzOf('demo/apps/lvgl-demo.wasm')})`);
          console.log(`  LVGL: first ${first} ms; slideshow ${round(fps)} fps (convert ${round(median(parts.map((x) => x.convert)))} ms, put ${round(median(parts.map((x) => x.put)))} ms); key ${round(median(lat))} ms; mem ${Math.round(mem / 1048576)} MiB`);
        });
      } finally {
        img.cleanup();
      }
    });

    await runBench('gl', async () => {
      if (!have('gles2-demo.wasm') || !have('sdl3-gl-demo.wasm')) return console.log('  skipped: needs gles2-demo & sdl3-gl-demo');
      const glBrowser = await getGlBrowser();
      const programs = ['busybox', 'gles2-demo', 'sdl3-gl-demo', ...(have('es2gears.wasm') ? ['es2gears'] : []), ...(have('gles3-check.wasm') ? ['gles3-check'] : [])];
      const img = await linkCachedImage(root, 'gl', { appsDir: apps, programs });
      const bgs = [[0, 64, 128], [128, 0, 64], [0, 128, 0]];
      try {
        await withPage(glBrowser, img.image, { viewport: { width: 1000, height: 700 } }, async (p) => {
          if (!(await hasWorkerGl(p))) return console.log('  skipped: no worker WebGL 2');
          await p.evaluate(async () => {
            window.box = await window.g.boot();
            await window.box.display.enable();
            await window.box.display.attach(window.g.container(900, 600));
          });
          await p.evaluate(() => window.g.run('fits', '/usr/bin/gles2-demo', ['--bench', '20000', '--frames', '1', '--interval', '0']));
          await untilOut(p, 'fits', /^frames 1 /);
          const fits = (await outOf(p, 'fits')).match(/^bench .*$/m)[0];
          await p.evaluate(() => window.g.run('bench', '/usr/bin/gles2-demo', ['--bench', '200000', '--frames', '120', '--interval', '0']));
          await untilOut(p, 'bench', /^frames 120 /);
          const benchText = await outOf(p, 'bench');
          await p.evaluate(() => window.g.run('paced', '/usr/bin/gles2-demo', ['--frames', '120']));
          await untilOut(p, 'paced', /^frames 120 /);
          const paced = (await outOf(p, 'paced')).match(/^frames .*$/m)[0];
          await p.evaluate(() => window.g.run('keys', '/usr/bin/gles2-demo', []));
          const w = await windowWhen(p, 'gles2-demo');
          await clickIn(p, w.x + 10, w.y + 10);
          const lat = [];
          for (let i = 0; i < 10; i++) {
            const want = bgs[(i + 1) % 3];
            const t0 = performance.now();
            await p.keyboard.press('KeyA');
            for (const end = performance.now() + 5000; !near((await shownAt(p, [[w.x + 4, w.y + 4]]))[0], want, 3) && performance.now() < end; );
            lat.push(Math.round(performance.now() - t0));
            await p.waitForTimeout(100);
          }
          const inBox = [...(await outOf(p, 'keys')).matchAll(/^key-to-frame ([\d.]+)$/gm)].map((m) => Number(m[1]));
          console.log(`  gpu.worker.js ${sizeOf('dist/gpu.worker.js')} (gzip -9 ${gzOf('dist/gpu.worker.js')}); gles2-demo.wasm ${sizeOf('demo/apps/gles2-demo.wasm')} (${gzOf('demo/apps/gles2-demo.wasm')})`);
          console.log(`  gles2-demo: ${fits}; ${benchText.match(/^bench .*$/m)[0]}; ${benchText.match(/^first-frame .*$/m)[0]} ms; ${benchText.match(/^frames .*$/m)[0]} (interval 0); ${paced} (interval 1)`);
          console.log(`  key-to-frame: page ${median(lat)} ms, program ${round(median(inBox), 2)} ms`);
        });
        for (const renderer of ['opengles2', 'software']) {
          await withPage(glBrowser, img.image, { viewport: { width: 1000, height: 700 } }, async (p) => {
            await p.evaluate(async () => {
              window.box = await window.g.boot();
              await window.box.display.enable();
              await window.box.display.attach(window.g.container(900, 600));
            });
            await p.evaluate((r) => window.g.run(r, '/usr/bin/sdl3-gl-demo', ['--renderer', r, '--frames', '180']), renderer);
            await untilOut(p, renderer, /^frames 180 /);
            console.log(`  sdl3-gl-demo (${renderer}): ${(await outOf(p, renderer)).match(/^frames .*$/m)[0]}`);
          });
        }
      } finally {
        img.cleanup();
      }
    });

    await runBench('gl-apps', async () => {
      const raylib = have('raylib-demo.wasm');
      const imgui = have('imgui-demo.wasm');
      if (!raylib && !imgui) return console.log('  skipped: needs raylib-demo or imgui-demo');
      const glBrowser = await getGlBrowser();
      const programs = ['busybox', ...(raylib ? ['raylib-demo'] : []), ...(imgui ? ['imgui-demo'] : [])];
      const img = await linkCachedImage(root, 'gl-apps', { appsDir: apps, programs });
      try {
        if (raylib) {
          await withPage(glBrowser, img.image, { viewport: { width: 1300, height: 820 } }, async (p) => {
            if (!(await hasWorkerGl(p))) return console.log('  skipped: no worker WebGL 2');
            await p.evaluate(async () => {
              window.box = await window.g.boot();
              await window.box.display.enable();
              await window.box.display.attach(window.g.container(1200, 760));
            });
            await p.evaluate(() => window.g.run('rl', '/usr/bin/raylib-demo', ['--frames', '180']));
            await untilOut(p, 'rl', /^frames 180 /);
            const text = await outOf(p, 'rl');
            console.log(`  raylib-demo: ${text.match(/^first-frame .*$/m)[0]} ms; ${text.match(/^frames .*$/m)[0]}; ${sizeOf('demo/apps/raylib-demo.wasm')} bytes (gzip -9 ${gzOf('demo/apps/raylib-demo.wasm')})`);
          });
        }
        if (imgui) {
          await withPage(glBrowser, img.image, { viewport: { width: 1300, height: 820 } }, async (p) => {
            if (!(await hasWorkerGl(p))) return console.log('  skipped: no worker WebGL 2');
            const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
            await p.evaluate(async () => {
              window.box = await window.g.boot();
              await window.box.display.enable();
              await window.box.display.attach(window.g.container(1200, 760));
            });
            const t0 = await p.evaluate(() => (window.g.run('ig', '/usr/bin/imgui-demo', []), performance.now() + performance.timeOrigin));
            const gw = await worker;
            const swaps = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
            let s = await swaps();
            while (s.swaps < 1) s = await swaps();
            const first = s.now - t0;
            await p.waitForTimeout(1000);
            const a = await swaps();
            await p.waitForTimeout(3000);
            const b = await swaps();
            console.log(`  imgui-demo: first ${Math.round(first)} ms; ${b.swaps - a.swaps} frames (${round((b.now - a.now) / (b.swaps - a.swaps), 2)} ms/frame), snapshots ${round((b.snapshots - a.snapshots) / (b.swaps - a.swaps), 2)}/frame; ${sizeOf('demo/apps/imgui-demo.wasm')} bytes (gzip -9 ${gzOf('demo/apps/imgui-demo.wasm')})`);
          });
        }
      } finally {
        img.cleanup();
      }
    });

    await runBench('webgpu', async () => {
      if (!have('wgpu-triangle.wasm')) return console.log('  skipped: needs wgpu-triangle');
      const wb = await getWebGpuBrowser();
      if (!wb) return console.log('  skipped: needs Chromium with WebGPU switches');
      const img = await linkCachedImage(root, 'wgpu-triangle', { appsDir: apps, programs: ['busybox', 'wgpu-triangle'] });
      try {
        await withPage(wb, img.image, { viewport: { width: 1000, height: 700 } }, async (p) => {
          await p.evaluate(async () => {
            window.box = await window.g.boot();
            await window.box.display.enable();
            await window.box.display.attach(window.g.container(900, 600));
          });
          await p.evaluate(() => window.g.run('bench', '/usr/bin/wgpu-triangle', ['--bench', '10000', '--frames', '120']));
          await exitedOf(p, 'bench');
          const text = await outOf(p, 'bench');
          const line = (k) => text.match(new RegExp(`^${k} .*$`, 'm'))[0];
          await p.evaluate(() => window.g.run('long', '/usr/bin/wgpu-triangle', ['--bench', '100000', '--frames', '1']));
          await exitedOf(p, 'long');
          const long = (await outOf(p, 'long')).match(/^bench .*$/m)[0];
          await p.evaluate(() => window.g.run('free', '/usr/bin/wgpu-triangle', ['--frames', '120', '--immediate']));
          await exitedOf(p, 'free');
          const free = (await outOf(p, 'free')).match(/^frames .*$/m)[0];
          console.log(`  gpu.webgpu.js ${sizeOf('dist/gpu.webgpu.js')} (gzip -9 ${gzOf('dist/gpu.webgpu.js')}); wgpu-triangle.wasm ${sizeOf('demo/apps/wgpu-triangle.wasm')} (${gzOf('demo/apps/wgpu-triangle.wasm')})`);
          console.log(`  wgpu-triangle: ${line('request-ms')}; ${line('wait-timeout')}; ${line('bench')}; ${long}; ${line('first-frame')} ms; ${line('frames')} (Fifo); ${free} (Immediate); ${line('submit-to-shown')}`);
        });
      } finally {
        img.cleanup();
      }
    });

    await runBench('webgpu-apps', async () => {
      if (!have('imgui-wgpu-demo.wasm') || !have('imgui-demo.wasm')) return console.log('  skipped: needs imgui-wgpu-demo & imgui-demo');
      const wb = await getWebGpuBrowser();
      if (!wb) return console.log('  skipped: needs Chromium with WebGPU switches');
      const programs = ['busybox', ...(have('wgpu-compute.wasm') ? ['wgpu-compute'] : []), ...(have('wgpu-windows.wasm') ? ['wgpu-windows'] : []), 'imgui-wgpu-demo', 'imgui-demo'];
      const img = await linkCachedImage(root, 'webgpu-apps', { appsDir: apps, programs });
      try {
        const got = { 'imgui-demo': [], 'imgui-wgpu-demo': [] };
        for (const roundIdx of [0, 1]) {
          for (const prog of roundIdx ? ['imgui-wgpu-demo', 'imgui-demo'] : ['imgui-demo', 'imgui-wgpu-demo']) {
            await withPage(wb, img.image, { viewport: { width: 1300, height: 820 } }, async (p) => {
              const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
              await p.evaluate(async () => {
                window.box = await window.g.boot();
                await window.box.display.enable();
                await window.box.display.attach(window.g.container(1200, 760));
              });
              const t0 = await p.evaluate((n) => (window.g.run('ig', `/usr/bin/${n}`, []), performance.now() + performance.timeOrigin), prog);
              const gw = await worker;
              const counts = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
              let c = await counts();
              for (const end = performance.now() + 30000; c.swaps < 1 && performance.now() < end; c = await counts());
              const first = c.now - t0;
              await p.waitForTimeout(1000);
              const sample = async () => ({ ...(await counts()), cpu: await p.evaluate((n) => window.g.cpu(n), prog) });
              const a = await sample();
              await p.waitForTimeout(4000);
              const b = await sample();
              const frames = b.swaps - a.swaps;
              got[prog].push({ first, frame: (b.now - a.now) / frames, process: (b.cpu - a.cpu) / frames, busy: (b.busy - a.busy) / frames, spin: (b.spin - a.spin) / frames, commands: (b.commands - a.commands) / frames, bytes: (b.bytes - a.bytes) / frames });
            });
          }
        }
        for (const [prog, rs] of Object.entries(got)) {
          const span = (k, d = 2) => `${Math.min(...rs.map((r) => r[k])).toFixed(d)}-${Math.max(...rs.map((r) => r[k])).toFixed(d)}`;
          console.log(`  ${prog}: frame ${span('frame')} ms; cpu ${span('process')} ms; gpu busy ${span('busy', 3)} ms, spin ${span('spin', 3)} ms; ${span('commands', 0)} cmds, ${span('bytes', 0)} B; first ${span('first', 0)} ms; ${sizeOf(`demo/apps/${prog}.wasm`)} B (gzip -9 ${gzOf(`demo/apps/${prog}.wasm`)})`);
        }
      } finally {
        img.cleanup();
      }
    });

    await runBench('wgpu-rs', async () => {
      if (!have('wgpu-rs-triangle.wasm')) return console.log('  skipped: needs wgpu-rs-triangle');
      const custom = ['wgpu-rs-triangle-webgpu', 'wgpu-rs-triangle-both', 'wgpu-rs-compute'].filter((n) => have(`${n}.wasm`));
      const reference = have('wgpu-triangle.wasm');
      const wb = await getWebGpuBrowser();
      const glBrowser = await getGlBrowser();
      const img = await linkCachedImage(root, 'wgpu-rs', { appsDir: apps, programs: ['busybox', 'wgpu-rs-triangle', ...custom, ...(reference ? ['wgpu-triangle'] : [])] });
      try {
        const progs = ['wgpu-rs-triangle', ...(wb && custom.length === 3 ? ['wgpu-rs-triangle-webgpu', 'wgpu-rs-triangle-both'] : []), ...(wb && reference ? ['wgpu-triangle'] : [])];
        const got = Object.fromEntries(progs.map((n) => [n, []]));
        for (const roundIdx of [0, 1]) {
          for (const prog of roundIdx ? [...progs].reverse() : progs) {
            await withPage(wb ?? glBrowser, img.image, { viewport: { width: 1000, height: 700 } }, async (p) => {
              const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
              await p.evaluate(async () => {
                window.box = await window.g.boot();
                await window.box.display.enable();
                await window.box.display.attach(window.g.container(900, 600));
              });
              await p.evaluate((n) => window.g.run('tri', `/usr/bin/${n}`, ['--size', '640x480']), prog);
              await untilOut(p, 'tri', /^first-frame /);
              const gw = await worker;
              const counts = () => gw.evaluate(() => ({ ...self.h5boxGpu, now: performance.now() + performance.timeOrigin }));
              await p.waitForTimeout(1000);
              const sample = async () => ({ ...(await counts()), cpu: await p.evaluate((n) => window.g.cpu(n), prog) });
              const a = await sample();
              await p.waitForTimeout(4000);
              const b = await sample();
              const frames = b.swaps - a.swaps;
              const first = Number((await outOf(p, 'tri')).match(/^first-frame ([\d.]+)$/m)[1]);
              got[prog].push({ first, frame: (b.now - a.now) / frames, process: (b.cpu - a.cpu) / frames, busy: (b.busy - a.busy) / frames, spin: (b.spin - a.spin) / frames, commands: (b.commands - a.commands) / frames, bytes: (b.bytes - a.bytes) / frames });
            });
          }
        }
        for (const [prog, rs] of Object.entries(got)) {
          const span = (k, d = 2) => `${Math.min(...rs.map((r) => r[k])).toFixed(d)}-${Math.max(...rs.map((r) => r[k])).toFixed(d)}`;
          console.log(`  ${prog}: frame ${span('frame')} ms; cpu ${span('process')} ms; gpu busy ${span('busy', 3)} ms, spin ${span('spin', 3)} ms; ${span('commands', 0)} cmds, ${span('bytes', 0)} B; first ${span('first', 0)} ms; ${sizeOf(`demo/apps/${prog}.wasm`)} B (gzip -9 ${gzOf(`demo/apps/${prog}.wasm`)})`);
        }
      } finally {
        img.cleanup();
      }
    });

    await runBench('egui', async () => {
      const progs = ['egui-glow-demo', 'egui-wgpu-demo'].filter((n) => have(`${n}.wasm`));
      if (progs.length < 2) return console.log('  skipped: needs egui-glow-demo & egui-wgpu-demo');
      const webgpuBuilds = ['egui-webgpu-demo', 'egui-webgpu-gl-demo'].filter((n) => have(`${n}.wasm`));
      const tri = have('wgpu-rs-triangle.wasm') ? ['wgpu-rs-triangle'] : [];
      const programs = ['busybox', ...progs, ...webgpuBuilds, 'fonts-noto-sans-sc', ...tri];
      const img = await linkCachedImage(root, 'egui', { appsDir: apps, programs });
      const wb = await getWebGpuBrowser();
      const target = wb ?? (await getGlBrowser());
      try {
        const names = [...progs, ...(webgpuBuilds.length === 2 ? (wb ? webgpuBuilds : ['egui-webgpu-gl-demo']) : []), ...tri];
        for (const order of [names, [...names].reverse()]) {
          for (const program of order) {
            for (const continuous of program === 'wgpu-rs-triangle' ? [true] : [false, true]) {
              const context = await target.newContext({ viewport: { width: 960, height: 700 }, deviceScaleFactor: 1 });
              try {
                const p = await context.newPage();
                await p.goto(pages.pageAt());
                await p.evaluate(startEgui, { image: img.image, frameUrl: null });
                const worker = p.waitForEvent('worker', { predicate: (w) => w.url().includes('gpu.worker.js'), timeout: 30000 });
                const started = await p.evaluate(([n, args]) => (window.runProgram(n, args), performance.timeOrigin + performance.now()), [program, ['--size', '640x480', ...(continuous && program !== 'wgpu-rs-triangle' ? ['--continuous'] : [])]]);
                const gpu = await worker;
                const counts = () => gpu.evaluate(() => ({ ...self.h5boxGpu, now: performance.timeOrigin + performance.now() }));
                const first = await waitFor(counts, (v) => v.swaps > 0, 'first GPU swap', 30000, 5);
                const w = await waitFor(() => p.evaluate(async (t) => (await window.box.display.windows()).find((x) => x.title === t), program === 'wgpu-rs-triangle' ? 'wgpu-rs-triangle' : program), Boolean, 'window');
                const sample = async () => {
                  const stat = await p.evaluate((pid) => window.box.readFile(`/proc/${pid}/stat`, 'utf-8'), w.pid);
                  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
                  return { ...(await counts()), cpu: (Number(fields[11]) + Number(fields[12])) * 10 };
                };
                await p.waitForTimeout(1000);
                const a = await sample();
                await p.waitForTimeout(4000);
                const b = await sample();
                console.log(`  egui-numbers ${JSON.stringify({ program, browser: browserName, continuous, frames: b.swaps - a.swaps, elapsed: b.now - a.now, first: first.now - started, cpu: b.cpu - a.cpu, gpu: b.busy - a.busy, spin: b.spin - a.spin, commands: b.commands - a.commands, bytes: b.bytes - a.bytes, wasm: sizeOf(`demo/apps/${program}.wasm`), gzip: gzOf(`demo/apps/${program}.wasm`) })}`);
                await p.evaluate(() => window.box.shutdown());
              } finally {
                await context.close();
              }
            }
          }
        }
      } finally {
        img.cleanup();
      }
    });
  } finally {
    await webgpuBrowser?.close();
    await extraGl?.close();
    await browser.close();
    await pages.close();
  }
}

if (import.meta.main) await runAll();
