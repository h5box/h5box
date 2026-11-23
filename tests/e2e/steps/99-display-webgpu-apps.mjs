// webgpu.h beyond the triangle (docs/webgpu.md, 三期第 2 步), on an image of the step's own (mkrootfs names the
// programs; no other image has them): wgpu-compute, compute on one thread (a scan dispatched directly and indirectly,
// read back; a shader's validation error in its scope, and the asynchronous pipeline made of it failing) and across
// three (one makes the objects, another uses them at once, a third that puts no command waits for the futures; new
// threads every round), and a wait that ends when the GPU worker gives another thread's ring up; on the page and in a
// frame on another origin.
//
// As 99-display-webgpu.mjs: headless Chromium has an adapter only with switches, which only the step's own Chromium
// gets; in the run's browser the programs must get requestAdapter's failure (checked), and the rest is skipped there.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { serveEmbedders } from '../embedders.mjs';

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
  };
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const apps = path.join(root, 'demo/apps');
  const have = (f) => fs.existsSync(path.join(apps, f));
  const compute = have('wgpu-compute.wasm');
  if (!have('busybox.wasm') || !compute) {
    skip('webgpu.h\'s programs', 'demo/apps has no wgpu-compute.wasm (build-webgpu.sh; the program package apps-g13)');
    return;
  }
  const IMAGE = `demo/e2e-webgpu-apps-${randomBytes(4).toString('hex')}.h5img`;
  const { rootfsEntries } = await import('../../../tools/mkrootfs.mjs');
  const { writeImage } = await import('../../../tools/mkimage.mjs');
  const programs = ['busybox', 'wgpu-compute'];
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
    }

  } finally {
    for (const c of opened) await c.close();
    await own?.close();
    await pages.close();
    fs.rmSync(path.join(root, IMAGE), { force: true });
  }
}
