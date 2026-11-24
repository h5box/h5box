// webgpu.h beyond the triangle (docs/webgpu.md, 三期第 2 步), on an image of the step's own (mkrootfs names the
// programs; no other image has them): wgpu-compute, compute on one thread (a scan dispatched directly and indirectly,
// read back; a shader's validation error in its scope, and the asynchronous pipeline made of it failing) and across
// three (one makes the objects, another uses them at once, a third that puts no command waits for the futures; new
// threads every round), and a wait that ends when the GPU worker gives another thread's ring up; Dear ImGui's own
// SDL3 + WebGPU example (imgui-wgpu-demo) on the page and in a frame on another origin: its frames on the page and in
// box.display.screenshot(), a click on "Demo Window" closes the demo's window, closed it exits; wgpu-windows, two windows
// of one process, a surface and a thread each, presented at their own frame callbacks, one closed while the other
// draws on. Then the numbers of the same window on OpenGL ES (imgui-demo) and on WebGPU, in one Chromium: each frame's
// CPU in the process and in the GPU worker, its commands and bytes, start to the first frame, the programs' sizes.
//
// As 99-display-webgpu.mjs: headless Chromium has an adapter only with switches, which only the step's own Chromium
// gets; in the run's browser the programs must get requestAdapter's failure (checked), and the rest is skipped there.
// Playwright's Firefox delivers no input into a cross-origin iframe (none here has an adapter anyway).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** Chromium's switches for a WebGPU adapter without a GPU: the step's own browser only, never the product's. */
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
    /** A process's CPU time so far, ms (/proc/<pid>/stat: user and system, in ticks of 10 ms), by its name. */
    async cpu(comm) {
      const p = (await window.box.processes()).find((x) => x.comm === comm);
      if (!p) return null;
      const stat = await window.box.readFile(`/proc/${p.pid}/stat`, 'utf-8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return (Number(f[11]) + Number(f[12])) * 10;
    },
  };
}

const near = (got, want, d = 6) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
/** imgui-wgpu-demo: its window's title; as imgui-demo's (96-display-gl-apps): the clear colour, the "Demo Window" checkbox, a point of the demo's window. */
const IG = { title: 'Dear ImGui SDL3+WebGPU example', clear: [115, 140, 153], checkbox: [77, 113], demo: [900, 400] };
const HOLD = 60;
/** wgpu-windows' clear colours: (0.8, 0.2, 0.2), (0.2, 0.6, 0.25). */
const WINDOWS = { red: [204, 51, 51], green: [51, 153, 64] };

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const have = (f) => fs.existsSync(path.join(apps, f));
  const compute = have('wgpu-compute.wasm');
  const imgui = have('imgui-wgpu-demo.wasm');
  const windows = have('wgpu-windows.wasm');
  if (!have('busybox.wasm') || (!compute && !imgui && !windows)) {
    skip('webgpu.h\'s programs', 'demo/apps has none of wgpu-compute.wasm, wgpu-windows.wasm, imgui-wgpu-demo.wasm (build-webgpu.sh, build-imgui.sh; the program package apps-g13b)');
    return;
  }
  const gl = have('imgui-demo.wasm');
  const IMAGE = `demo/e2e-webgpu-apps-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  const programs = ['busybox', ...(compute ? ['wgpu-compute'] : []), ...(windows ? ['wgpu-windows'] : []), ...(imgui ? ['imgui-wgpu-demo'] : []), ...(imgui && gl ? ['imgui-demo'] : [])];
  writeImage(path.join(root, IMAGE), { entries: await rootfsEntries({ appsDir: apps, programs }) });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  const run = page.context().browser();
  const own = browserName === 'chromium' ? await createRequire(import.meta.url)('playwright').chromium.launch({ args: WEBGPU_SWITCHES }) : null;
  const opened = [];
  /** A page of its own, the earlier ones closed (a step that failed leaves no program drawing while the next measures). */
  const open = async (browser) => {
    for (const c of opened.splice(0)) await c.close();
    const context = await browser.newContext({ viewport: { width: 1300, height: 820 } });
    opened.push(context);
    const p = await context.newPage();
    if (process.env.VERBOSE) p.on('console', (m) => console.log(`[webgpu ${m.type()}] ${m.text()}`));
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
  const windowOf = async (p, title, name) => {
    let all = [];
    for (const end = performance.now() + 30000; performance.now() < end; await p.waitForTimeout(30)) {
      all = await p.evaluate(() => window.box.display.windows());
      const w = all.find((x) => x.title === title);
      if (w) return w;
    }
    throw new Error(`no window ${title} in ${JSON.stringify(all)}; ${name} printed:\n${await out(p, name)}`);
  };
  const shown = async (p, points) => p.evaluate(([png, pts]) => window.g.pixels(png, pts), [(await p.screenshot()).toString('base64'), points]);
  const seen = async (p, points, want, what, ms = 15000) => {
    let got = await shown(p, points);
    for (const end = performance.now() + ms; !got.every((g) => near(g, want)) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want), `${what}: ${points[i]}: ${g} is not ${want}`));
  };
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
    if (!runHas && compute) {
      await step(`webgpu.h's programs where workers have no adapter (${browserName}${own ? ' without the switches' : ''}): wgpu-compute's requestAdapter says so, it exits 3`, async () => {
        const p = await open(run);
        await start(p, false);
        await p.evaluate(() => window.g.run('c', '/usr/bin/wgpu-compute', []));
        assert.equal(await exited(p, 'c'), 3, await out(p, 'c'));
        assert.match(await out(p, 'c'), /^no-adapter 3 .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m);
        await p.evaluate(() => window.box.shutdown());
      });
    }
    const browser = own ?? run;
    if (!(own ? await adapterIn(own) : runHas)) {
      skip('webgpu.h\'s programs on a page and in a frame, their numbers', `${browserName}'s workers have no WebGPU adapter here (no GPU; docs/webgpu.md)`);
      return;
    }

    for (const where of ['page', 'frame']) {
      const frame = where === 'frame';
      if (compute)
        await step(`compute (${where}): a scan dispatched directly and indirectly, read back; a shader's error in its scope; across three threads; a wait that ends when the worker gives another thread's ring up`, async () => {
          const p = await open(browser);
          await start(p, frame);
          await p.evaluate(() => window.g.run('c', '/usr/bin/wgpu-compute', ['--n', '4096']));
          assert.equal(await exited(p, 'c'), 0, await out(p, 'c'));
          const text = await out(p, 'c');
          assert.match(text, /^compute 4096 direct ok$/m);
          assert.match(text, /^compute 4096 indirect ok$/m);
          assert.match(text, /^bad-shader validation \S/m);
          // WGPUCreatePipelineAsyncStatus_ValidationError
          assert.match(text, /^bad-pipeline 3$/m);
          assert.doesNotMatch(text, /^uncaptured-error /m);
          // One thread makes, the next uses at once (its first command: the worker reads the other's ring first), a third waits.
          await p.evaluate(() => window.g.run('t', '/usr/bin/wgpu-compute', ['--threads', '20']));
          assert.equal(await exited(p, 't'), 0, await out(p, 't'));
          const threads = await out(p, 't');
          assert.match(threads, /^threads 20 ok /m, threads);
          // The second thread's ring given up: the third, which never put a command, sees its wait cannot end.
          await p.evaluate(() => window.g.run('l', '/usr/bin/wgpu-compute', ['--lose-ring']));
          assert.equal(await exited(p, 'l', 30000), 5, await out(p, 'l'));
          assert.match(await out(p, 'l'), /^wait-error 3$/m);
          console.log(`  ${where}: ${text.match(/^times .*$/m)[0]}; ${threads.match(/^threads .*$/m)[0]} (a round's ms)`);
          await p.evaluate(() => window.box.shutdown());
        });
      if (windows)
        await step(`two windows of one process (${where}): each its own surface and thread, presented at its own frames, on the page and in screenshot(); one closed, the other draws on`, async () => {
          const p = await open(browser);
          await start(p, frame);
          await p.evaluate(() => window.g.run('w', '/usr/bin/wgpu-windows', ['--frames', '30']));
          const ws = [await windowOf(p, 'wgpu-window-1', 'w'), await windowOf(p, 'wgpu-window-2', 'w')];
          for (const w of ws) assert.deepEqual([w.width, w.height], [320, 240]);
          // A point of each that the other does not cover.
          const inside = (w, x, y) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height;
          const spot = (a, b) => [[10, 10], [300, 10], [10, 220], [300, 220], [160, 120]].map(([dx, dy]) => [a.x + dx, a.y + dy]).find(([x, y]) => !inside(b, x, y));
          const points = [spot(ws[0], ws[1]), spot(ws[1], ws[0])];
          const colours = [WINDOWS.red, WINDOWS.green];
          await until(p, 'w', /^window 1 frames 30 /);
          await until(p, 'w', /^window 2 frames 30 /);
          for (const i of [0, 1]) await seen(p, [points[i]], colours[i], `window ${i + 1} on the page`);
          const pic = await p.evaluate(async (pts) => window.g.pixels(await window.box.display.screenshot(), pts), points);
          pic.forEach((c, i) => assert.ok(near(c, colours[i]), `screenshot(): window ${i + 1}: ${c}`));
          // Each at the page's pace (Fifo: its own frame callbacks).
          const firsts = [];
          for (const n of [1, 2]) {
            const line = (await out(p, 'w')).match(new RegExp(`^window ${n} frames 30 mean ([\\d.]+) median [\\d.]+$`, 'm'));
            assert.ok(Number(line[1]) > 12 && Number(line[1]) < 60, line[0]);
            firsts.push(line[0]);
          }
          console.log(`  ${where}: ${firsts.join('; ')} (ms between its presents)`);
          // Window 1 closed: its surface goes, window 2 draws on (another 60 frames of it).
          await p.evaluate((id) => window.box.display.close(id), ws[0].id);
          await until(p, 'w', /^window 1 closed$/);
          const before = ((await out(p, 'w')).match(/^window 2 frames \d+/gm) ?? []).length;
          await p.waitForFunction(([n]) => (window.g.outs.w.text.match(/^window 2 frames \d+/gm) ?? []).length >= n + 2, [before], { timeout: 30000 });
          assert.ok(!(await p.evaluate(() => window.box.display.windows())).some((x) => x.title === 'wgpu-window-1'), 'window 1 is gone');
          await seen(p, [points[1]], colours[1], 'window 2 after window 1 closed');
          await p.evaluate((id) => window.box.display.close(id), ws[1].id);
          assert.equal(await exited(p, 'w'), 0, await out(p, 'w'));
          await p.evaluate(() => window.box.shutdown());
        });
      if (imgui)
        await step(`Dear ImGui on WebGPU (${where}): its frames on the page and in screenshot(), a click on "Demo Window" closes the demo, closed it exits`, async () => {
          const p = await open(browser);
          await start(p, frame);
          await p.evaluate(() => window.g.run('ig', '/usr/bin/imgui-wgpu-demo', []));
          const w = await windowOf(p, IG.title, 'ig');
          const corner = [w.x + w.width - 20, w.y + w.height - 20];
          const demo = [w.x + IG.demo[0], w.y + IG.demo[1]];
          await seen(p, [corner], IG.clear, 'the clear colour');
          const [before] = await shown(p, [demo]);
          assert.ok(!near(before, IG.clear, 20), `the demo's window at ${demo}: ${before}`);
          const [pic] = await p.evaluate(async (pts) => window.g.pixels(await window.box.display.screenshot(), pts), [corner]);
          assert.ok(near(pic, IG.clear), `screenshot(): the clear colour: ${pic}`);
          await clickIn(p, w.x + IG.checkbox[0], w.y + IG.checkbox[1], { delay: HOLD });
          await seen(p, [demo], IG.clear, 'the demo closed by its checkbox');
          await p.evaluate((id) => window.box.display.close(id), w.id);
          assert.equal(await exited(p, 'ig'), 0, await out(p, 'ig'));
          // Nothing from libwebgpu, nor the example's own complaint (xkbcommon's about a compose file is a warning: display.md).
          assert.doesNotMatch(await out(p, 'ig'), /libwebgpu:|Unrecoverable|uncaptured/);
          await p.evaluate(() => window.box.shutdown());
        });
    }

    if (imgui && gl)
      await step('Dear ImGui on OpenGL ES and on WebGPU, numbers (one Chromium, in turn, twice): each frame\'s CPU in the process and in the GPU worker, its commands and bytes, start to the first frame, sizes', async () => {
        const got = { 'imgui-demo': [], 'imgui-wgpu-demo': [] };
        for (const round of [0, 1]) {
          for (const prog of round ? ['imgui-wgpu-demo', 'imgui-demo'] : ['imgui-demo', 'imgui-wgpu-demo']) {
            const p = await open(browser);
            const worker = p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
            await start(p, false);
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
            // Numbers, not a gate on speed (SwiftShader's on a busy machine): only that frames came.
            assert.ok(frames > 3, `${prog}: ${frames} frames in ${Math.round(b.now - a.now)} ms`);
            got[prog].push({
              first,
              frame: (b.now - a.now) / frames,
              process: (b.cpu - a.cpu) / frames,
              busy: (b.busy - a.busy) / frames,
              spin: (b.spin - a.spin) / frames,
              commands: (b.commands - a.commands) / frames,
              bytes: (b.bytes - a.bytes) / frames,
            });
            await p.evaluate(() => window.box.shutdown());
          }
        }
        const size = (f) => fs.statSync(path.join(apps, f)).size;
        const gz = (f) => gzipSync(fs.readFileSync(path.join(apps, f)), { level: 9 }).length;
        for (const [prog, rs] of Object.entries(got)) {
          const span = (k, d = 2) => {
            const xs = rs.map((r) => r[k]);
            return `${Math.min(...xs).toFixed(d)}-${Math.max(...xs).toFixed(d)}`;
          };
          console.log(
            `  ${prog}: a frame ${span('frame')} ms; process CPU ${span('process')} ms; GPU worker busy ${span('busy', 3)} ms, spin ${span('spin', 3)} ms; ` +
              `${span('commands', 0)} commands, ${span('bytes', 0)} bytes; first frame ${span('first', 0)} ms; ${size(`${prog}.wasm`)} bytes (gzip -9 ${gz(`${prog}.wasm`)})`,
          );
        }
      });
  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
