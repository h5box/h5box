// AArch64 Linux programs drawing with OpenGL ES 2.0/3.0 and EGL 1.5 (tools/toolchain/build-gles-arm64.sh):
// dynamically linked AArch64 libEGL.so.1 and libGLESv2.so.2 talking to the process's GPU worker (WebGL 2) over
// /dev/gpu and presenting via h5box_gpu_v1. Runs gles2-demo, gles2-demo --resize, gles3-check, dlopen("libEGL.so.1"),
// unmodified Alpine musl binaries (eglinfo, weston-simple-egl), unmodified Debian 12 glibc binaries (eglinfo,
// es2gears_wayland) when staged under demo/apps/arm64-gles/, and 5 consecutive SIGKILL cycles verifying GPU worker
// teardown and clean subsequent rendering.
import fs from 'node:fs';
import path from 'node:path';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';

/** Lists every regular file under `dir` as posix paths relative to `dir`. */
function walkFiles(dir, prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** In the page: boot() with arm64, install a staged AArch64 tree into box, run programs, inspect PNG pixels. */
async function setup() {
  const { boot } = await import('/dist/h5box.js');
  document.body.style.margin = '0';
  const dec = new TextDecoder();
  window.ag = {
    boot: (options = {}) => boot({ arm64: true, ...options }),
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
    async installTree(baseUrl, files) {
      const dirs = new Set();
      for (const rel of files) {
        const parts = rel.split('/');
        parts.pop();
        if (parts.length) dirs.add('/' + parts.join('/'));
      }
      for (const dir of [...dirs].sort()) await window.box.createDirectory(dir, { recursive: true });
      await Promise.all(
        files.map(async (rel) => {
          const res = await fetch(`${baseUrl}/${rel}`);
          if (!res.ok) throw new Error(`fetch ${baseUrl}/${rel}: ${res.status}`);
          const bytes = new Uint8Array(await res.arrayBuffer());
          const exec = rel.startsWith('usr/bin/') || rel.endsWith('.so.1') || rel.includes('.so.');
          await window.box.writeFile(`/${rel}`, bytes, { mode: exec ? 0o755 : 0o644 });
        }),
      );
    },
    run(name, prog, args = [], env) {
      const o = (this.outs[name] = { text: '', stdout: '', stderr: '', code: null });
      window.box
        .run(prog, args, {
          ...(env ? { env } : {}),
          onStdout: (d) => {
            const s = dec.decode(d);
            o.stdout += s;
            o.text += s;
          },
          onStderr: (d) => {
            const s = dec.decode(d);
            o.stderr += s;
            o.text += s;
          },
        })
        .then(
          (c) => (o.code = c),
          (e) => (o.code = String(e)),
        );
    },
    async pixels(png, points) {
      const bytes = typeof png === 'string' ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : png;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      g.drawImage(bitmap, 0, 0);
      return { size: [bitmap.width, bitmap.height], at: points.map(([x, y]) => Array.from(g.getImageData(x, y, 1, 1).data)) };
    },
    async regionStats(png, rect) {
      const bytes = typeof png === 'string' ? Uint8Array.from(atob(png), (c) => c.charCodeAt(0)) : png;
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const g = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      g.drawImage(bitmap, 0, 0);
      const { x, y, width, height } = rect;
      const data = g.getImageData(x, y, width, height).data;
      let nonBlack = 0;
      const distinct = new Set();
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const gr = data[i + 1];
        const b = data[i + 2];
        if (r > 12 || gr > 12 || b > 12) nonBlack++;
        sum += r + gr + b;
        distinct.add(((r >> 4) << 8) | ((gr >> 4) << 4) | (b >> 4));
      }
      return { size: [bitmap.width, bitmap.height], total: width * height, nonBlack, distinctBuckets: distinct.size, mean: sum / (width * height * 3) };
    },
  };
}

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

const near = (got, want, d = 4) => got.slice(0, 3).every((v, i) => Math.abs(v - want[i]) <= d);
const BACKGROUNDS = [
  [0, 64, 128],
  [128, 0, 64],
  [0, 128, 0],
];

export default async function ({ page, step, skip, assert, root, browserName }) {
  const baseDir = path.join(root, 'demo/apps/arm64-gles');
  const muslDir = path.join(baseDir, 'runtime-musl');
  const glibcDir = path.join(baseDir, 'runtime-glibc');
  if (!fs.existsSync(path.join(muslDir, 'usr/lib/libEGL.so.1')) || !fs.existsSync(path.join(muslDir, 'usr/lib/libGLESv2.so.2'))) {
    skip('AArch64 OpenGL ES / EGL on /dev/gpu', 'demo/apps/arm64-gles/runtime-musl is not staged (tools/toolchain/build-gles-arm64.sh)');
    return;
  }

  const muslFiles = walkFiles(muslDir);
  const hasGlibc = fs.existsSync(path.join(glibcDir, 'usr/lib/aarch64-linux-gnu/libEGL.so.1'));
  const glibcFiles = hasGlibc ? walkFiles(glibcDir) : [];

  const pages = await serveEmbedders(root);
  const browser = page.context().browser();
  const opened = [];

  const open = async (options = { viewport: { width: 1000, height: 700 } }) => {
    const context = await browser.newContext(options);
    opened.push(context);
    const p = await context.newPage();
    await p.goto(pages.pageAt());
    await p.evaluate(setup);
    return p;
  };

  const bootWith = async (p, treeName, files, { display = true, w = 900, h = 600 } = {}) => {
    await p.evaluate(
      async ([treeName, files, display, w, h]) => {
        window.box = await window.ag.boot();
        await window.ag.installTree(`/demo/apps/arm64-gles/${treeName}`, files);
        if (display) {
          await window.box.display.enable();
          await window.box.display.attach(window.ag.container(w, h), { shell: false });
        }
      },
      [treeName, files, display, w, h],
    );
  };

  const until = (p, name, pattern, ms = 60000) =>
    p.waitForFunction(([n, s]) => new RegExp(s, 'm').test(window.ag.outs[n]?.text ?? ''), [name, pattern.source], { timeout: ms }).catch(async (err) => {
      throw new Error(`${err.message}\n${name} printed:\n${await p.evaluate((n) => window.ag.outs[n]?.text, name)}`);
    });
  const out = (p, name) => p.evaluate((n) => window.ag.outs[n].text, name);
  const exited = (p, name, ms = 60000) => p.waitForFunction((n) => window.ag.outs[n]?.code !== null, name, { timeout: ms }).then(() => p.evaluate((n) => window.ag.outs[n].code, name));
  const windowOf = async (p, match, test = () => true) => {
    let list = [];
    for (const end = performance.now() + 45000; performance.now() < end; await p.waitForTimeout(40)) {
      list = await p.evaluate(() => window.box.display.windows());
      const w = list.find((x) => (typeof match === 'string' ? x.title === match : match.test(x.title)) && test(x));
      if (w) return w;
    }
    throw new Error(`window ${match} not found; windows=${JSON.stringify(list)}`);
  };
  const picture = (p, points) => p.evaluate(async (pts) => (await window.ag.pixels(await window.box.display.screenshot(), pts)).at, points);
  const pictureStats = (p, rect) => p.evaluate(async (r) => window.ag.regionStats(await window.box.display.screenshot(), r), rect);
  const shown = async (p, points) => (await p.evaluate(([png, pts]) => window.ag.pixels(png, pts), [(await p.screenshot()).toString('base64'), points])).at;
  const seen = async (p, points, want, what) => {
    let got = await shown(p, points);
    for (const end = performance.now() + 15000; !got.every((g) => near(g, want)) && performance.now() < end; got = await shown(p, points)) await p.waitForTimeout(50);
    got.forEach((g, i) => assert.ok(near(g, want), `${what}: ${points[i]}: ${g} is not ${want}`));
  };
  const gpuWorker = (p) => p.waitForEvent('worker', { predicate: (x) => x.url().includes('gpu.worker.js'), timeout: 30000 });
  const waitGpuWorkersGone = async (p, ms = 10000) => {
    const live = () => p.workers().filter((x) => x.url().includes('gpu.worker.js'));
    for (const end = performance.now() + ms; live().length && performance.now() < end; ) await p.waitForTimeout(50);
    const left = await Promise.all(
      live().map((x) => Promise.race([x.evaluate(() => JSON.stringify(self.h5boxGpu)), p.waitForTimeout(1500).then(() => null)]).catch(() => null)),
    );
    assert.deepEqual(left.filter((x) => x !== null), [], 'GPU worker still alive');
  };

  try {
    const probe = await open();
    const gl = await workerWebGl(probe);
    if (!gl) {
      await step('arm64 GL without worker WebGL 2: eglInitialize returns EGL_NOT_INITIALIZED cleanly', async () => {
        const p = await open();
        await bootWith(p, 'runtime-musl', muslFiles, { display: false });
        await p.evaluate(() => window.ag.run('demo', '/usr/bin/gles2-demo', ['--pbuffer']));
        await until(p, 'demo', /^no-gpu 0x3001$/);
        assert.equal(await exited(p, 'demo'), 3);
        await p.evaluate(() => window.box.shutdown());
      });
      skip('AArch64 OpenGL ES rendering on WebGL 2', `${browserName} workers have no WebGL 2 here`);
      return;
    }

    await step('arm64 musl gles2-demo: multi-frame rendering, glReadPixels, screenshot() pixel match, key, resize, GPU worker exit', async () => {
      const p = await open();
      await bootWith(p, 'runtime-musl', muslFiles, { display: true });
      const workerP = gpuWorker(p);
      await p.evaluate(() => window.ag.run('demo', '/usr/bin/gles2-demo', ['--size', '320x240']));
      await until(p, 'demo', /^first-frame /);
      const text = await out(p, 'demo');
      assert.match(text, /^gl OpenGL ES 3\.0 \(WebGL 2\.0/m, text);
      const px = text.match(/^pixel (\d+) (\d+) (\d+) (\d+)$/m).slice(1).map(Number);
      assert.ok(!near(px, BACKGROUNDS[0]) && px[3] === 255, `glReadPixels middle: ${px}`);
      assert.doesNotMatch(text, /^error /m, text);

      const w = await windowOf(p, 'gles2-demo');
      assert.deepEqual([w.width, w.height], [320, 240]);
      await seen(p, [[w.x + 4, w.y + 4], [w.x + 316, w.y + 236]], BACKGROUNDS[0], 'page background');
      const pic = await picture(p, [[w.x + 4, w.y + 4], [w.x + 160, w.y + 120]]);
      assert.ok(near(pic[0], BACKGROUNDS[0]), `screenshot corner: ${pic[0]}`);
      assert.ok(!near(pic[1], BACKGROUNDS[0]) && pic[1][3] === 255, `screenshot center triangle: ${pic[1]}`);
      // Checkerboard texels are [255,255,255] and [255,200,0] with GL_LINEAR: any blend has R=255, G≈200+55*(B/255).
      assert.ok(pic[1][0] >= 250 && Math.abs(pic[1][1] - (200 + (55 * pic[1][2]) / 255)) <= 4, `triangle pixel matches WALI checkerboard blend: ${pic[1]}`);
      console.log(`  arm64 gles2-demo: glReadPixels=${px.join(',')} screenshot corner=${pic[0].join(',')} center=${pic[1].join(',')}`);

      // Key press changes background color (confirms live multi-frame loop + input).
      await clickIn(p, w.x + 10, w.y + 10);
      await p.keyboard.press('KeyA');
      await until(p, 'demo', /^key-to-frame /);
      await seen(p, [[w.x + 4, w.y + 4]], BACKGROUNDS[1], 'background after key');

      // Resize window.
      await p.evaluate((id) => window.box.display.update(id, { width: 400, height: 300 }), w.id);
      await until(p, 'demo', /^configure 400 300$/);
      const big = await windowOf(p, 'gles2-demo', (x) => x.width === 400 && x.height === 300);
      await seen(p, [[big.x + 396, big.y + 296]], BACKGROUNDS[1], 'resized background');

      const gw = await workerP;
      const gone = new Promise((resolve) => gw.once('close', resolve));
      await p.evaluate((id) => window.box.display.close(id), w.id);
      await until(p, 'demo', /^close$/);
      assert.equal(await exited(p, 'demo'), 0);
      await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('GPU worker did not exit after gles2-demo closed'))]);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('arm64 musl gles2-demo --resize: wl_egl_window resize_callback without eglMakeCurrent', async () => {
      const p = await open();
      await bootWith(p, 'runtime-musl', muslFiles, { display: true });
      await p.evaluate(() => window.ag.run('rs', '/usr/bin/gles2-demo', ['--size', '320x240', '--resize', '400x300', '--frames', '5']));
      assert.equal(await exited(p, 'rs', 60000), 0, await out(p, 'rs'));
      const text = await out(p, 'rs');
      const sizes = [...text.matchAll(/^resize (\S+) (\d+) (\d+) attached (\d+) (\d+)$/gm)].map((m) => `${m[1]} ${m[2]}x${m[3]} drawn ${m[4]}x${m[5]}`);
      assert.deepEqual(sizes, ['before-drawing 400x300 drawn 400x300', 'while-drawing 320x240 drawn 400x300', 'next 320x240 drawn 320x240'], text);
      assert.doesNotMatch(text, /^error /m, text);
      await waitGpuWorkersGone(p);
      await p.evaluate(() => window.box.shutdown());
    });

    await step('arm64 musl gles3-check: all 12 OpenGL ES 3.0 checks pass on WebGL 2', async () => {
      const p = await open();
      await bootWith(p, 'runtime-musl', muslFiles, { display: false });
      await p.evaluate(() => window.ag.run('es3', '/usr/bin/gles3-check', []));
      const code = await exited(p, 'es3', 90000);
      const text = await out(p, 'es3');
      assert.equal(code, 0, text);
      assert.match(text, /^checks 12 failed 0$/m, text);
      console.log(`  arm64 musl gles3-check:\n    ${text.trim().split('\n').join('\n    ')}`);
      await waitGpuWorkersGone(p);
      await p.evaluate(() => window.box.shutdown());
    });

    if (fs.existsSync(path.join(muslDir, 'usr/bin/dlopen-egl-check'))) {
      await step('arm64 musl dlopen("libEGL.so.1") + eglGetProcAddress: single connection and per-thread ring across DSOs', async () => {
        const p = await open();
        await bootWith(p, 'runtime-musl', muslFiles, { display: false });
        await p.evaluate(() => window.ag.run('dl', '/usr/bin/dlopen-egl-check', []));
        const code = await exited(p, 'dl', 60000);
        const text = await out(p, 'dl');
        assert.equal(code, 0, text);
        assert.match(text, /^dlopen-ok egl=1\.5 pixel=64,128,191,255 err=0x0 version=OpenGL ES 3\.0/m, text);
        console.log(`  arm64 musl dlopen-egl-check: ${text.trim()}`);
        await waitGpuWorkersGone(p);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    if (fs.existsSync(path.join(muslDir, 'usr/bin/eglinfo'))) {
      await step('arm64 unmodified Alpine eglinfo: reports h5box EGL 1.5 and OpenGL ES 3.0 via eglGetProcAddress', async () => {
        const p = await open();
        await bootWith(p, 'runtime-musl', muslFiles, { display: true });
        await p.evaluate(() => window.ag.run('info', '/usr/bin/eglinfo', []));
        const code = await exited(p, 'info', 60000);
        const text = await out(p, 'info');
        assert.equal(code, 0, text);
        assert.match(text, /EGL vendor string: h5box/, text);
        assert.match(text, /EGL version string: 1\.5 h5box/, text);
        assert.match(text, /OpenGL ES profile version: OpenGL ES 3\.0 \(WebGL 2\.0/, text);
        console.log(`  arm64 Alpine eglinfo: vendor=h5box, ${text.match(/OpenGL ES profile version:.*/)?.[0]}`);
        await waitGpuWorkersGone(p);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    if (fs.existsSync(path.join(muslDir, 'usr/bin/weston-simple-egl'))) {
      await step('arm64 unmodified Alpine weston-simple-egl: maps 250x250 Wayland+GLES window, renders, resizes, exits cleanly', async () => {
        const p = await open();
        await bootWith(p, 'runtime-musl', muslFiles, { display: true });
        const workerP = gpuWorker(p);
        await p.evaluate(() => window.ag.run('weston', '/usr/bin/weston-simple-egl', []));
        const w = await windowOf(p, /simple-egl/i);
        assert.deepEqual([w.width, w.height], [250, 250]);

        // Wait until rendered frame is non-black and contains multi-colored RGB triangle.
        let stats = null;
        for (const end = performance.now() + 15000; performance.now() < end; await p.waitForTimeout(100)) {
          stats = await pictureStats(p, { x: w.x, y: w.y, width: w.width, height: w.height });
          if (stats.nonBlack > 1000 && stats.distinctBuckets >= 8) break;
        }
        assert.ok(stats && stats.nonBlack > 1000 && stats.distinctBuckets >= 8, `weston-simple-egl screenshot not rendered: ${JSON.stringify(stats)}`);
        console.log(`  arm64 Alpine weston-simple-egl (${w.width}x${w.height}): nonBlack=${stats.nonBlack}/${stats.total} buckets=${stats.distinctBuckets}`);

        // Verify animation (frames change).
        const clip = { x: w.x, y: w.y, width: w.width, height: w.height };
        let prev = await p.screenshot({ clip });
        let changed = 0;
        for (const end = performance.now() + 15000; changed < 2 && performance.now() < end; ) {
          await p.waitForTimeout(200);
          const next = await p.screenshot({ clip });
          if (!next.equals(prev)) changed++;
          prev = next;
        }
        assert.ok(changed >= 2, `weston-simple-egl frames changed=${changed}`);

        // Resize to 400x300 and check screenshot.
        await p.evaluate((id) => window.box.display.update(id, { width: 400, height: 300 }), w.id);
        const big = await windowOf(p, /simple-egl/i, (x) => x.width === 400 && x.height === 300);
        let bigStats = null;
        for (const end = performance.now() + 10000; performance.now() < end; await p.waitForTimeout(100)) {
          bigStats = await pictureStats(p, { x: big.x, y: big.y, width: big.width, height: big.height });
          if (bigStats.nonBlack > 2000 && bigStats.distinctBuckets >= 8) break;
        }
        assert.ok(bigStats && bigStats.nonBlack > 2000, `weston-simple-egl resized screenshot: ${JSON.stringify(bigStats)}`);
        console.log(`  arm64 Alpine weston-simple-egl resized (${big.width}x${big.height}): nonBlack=${bigStats.nonBlack}/${bigStats.total} buckets=${bigStats.distinctBuckets}`);

        const gw = await workerP;
        const gone = new Promise((resolve) => gw.once('close', resolve));
        await p.evaluate((id) => window.box.display.close(id), big.id);
        assert.equal(await exited(p, 'weston', 20000), 0, await out(p, 'weston'));
        await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('GPU worker did not exit after weston-simple-egl closed'))]);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    if (hasGlibc) {
      await step('arm64 Debian 12 glibc: gles3-check, dlopen, unmodified eglinfo and es2gears_wayland render, resize and exit cleanly', async () => {
        const p = await open();
        await bootWith(p, 'runtime-glibc', glibcFiles, { display: true });

        // gles3-check (glibc)
        await p.evaluate(() => window.ag.run('es3g', '/usr/bin/gles3-check', []));
        const es3Code = await exited(p, 'es3g', 90000);
        const es3Text = await out(p, 'es3g');
        assert.equal(es3Code, 0, es3Text);
        assert.match(es3Text, /^checks 12 failed 0$/m, es3Text);

        // dlopen-egl-check (glibc)
        if (fs.existsSync(path.join(glibcDir, 'usr/bin/dlopen-egl-check'))) {
          await p.evaluate(() => window.ag.run('dlg', '/usr/bin/dlopen-egl-check', []));
          const dlCode = await exited(p, 'dlg', 60000);
          const dlText = await out(p, 'dlg');
          assert.equal(dlCode, 0, dlText);
          assert.match(dlText, /^dlopen-ok egl=1\.5 pixel=64,128,191,255 err=0x0 version=OpenGL ES 3\.0/m, dlText);
        }

        // unmodified Debian eglinfo
        if (fs.existsSync(path.join(glibcDir, 'usr/bin/eglinfo'))) {
          await p.evaluate(() => window.ag.run('infog', '/usr/bin/eglinfo', []));
          const infoCode = await exited(p, 'infog', 60000);
          const infoText = await out(p, 'infog');
          assert.equal(infoCode, 0, infoText);
          assert.match(infoText, /EGL vendor string: h5box/, infoText);
        }

        // unmodified Debian es2gears_wayland
        if (fs.existsSync(path.join(glibcDir, 'usr/bin/es2gears_wayland'))) {
          const workerP = gpuWorker(p);
          await p.evaluate(() => window.ag.run('gears', '/usr/bin/es2gears_wayland', []));
          const w = await windowOf(p, /es2gears/i);
          let stats = null;
          for (const end = performance.now() + 15000; performance.now() < end; await p.waitForTimeout(100)) {
            stats = await pictureStats(p, { x: w.x, y: w.y, width: w.width, height: w.height });
            if (stats.nonBlack > 1000 && stats.distinctBuckets >= 6) break;
          }
          assert.ok(stats && stats.nonBlack > 1000 && stats.distinctBuckets >= 6, `es2gears_wayland screenshot: ${JSON.stringify(stats)}`);
          console.log(`  arm64 Debian es2gears_wayland (${w.width}x${w.height}): nonBlack=${stats.nonBlack}/${stats.total} buckets=${stats.distinctBuckets}`);

          const clip = { x: w.x, y: w.y, width: w.width, height: w.height };
          let prev = await p.screenshot({ clip });
          let changed = 0;
          for (const end = performance.now() + 15000; changed < 2 && performance.now() < end; ) {
            await p.waitForTimeout(250);
            const next = await p.screenshot({ clip });
            if (!next.equals(prev)) changed++;
            prev = next;
          }
          assert.ok(changed >= 2, `es2gears_wayland frames changed=${changed}`);

          const gw = await workerP;
          const gone = new Promise((resolve) => gw.once('close', resolve));
          await p.evaluate((id) => window.box.display.close(id), w.id);
          assert.equal(await exited(p, 'gears', 20000), 0, await out(p, 'gears'));
          await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('GPU worker did not exit after es2gears_wayland closed'))]);
        }

        await waitGpuWorkersGone(p);
        await p.evaluate(() => window.box.shutdown());
      });
    }

    await step('arm64 musl 5x consecutive SIGKILL: GPU worker exits each time, zero leak, 6th process renders normally', async () => {
      const p = await open();
      await bootWith(p, 'runtime-musl', muslFiles, { display: true });

      for (let i = 1; i <= 5; i++) {
        const name = `kill${i}`;
        const workerP = gpuWorker(p);
        await p.evaluate((n) => window.ag.run(n, '/usr/bin/gles2-demo', ['--size', '240x180']), name);
        await until(p, name, /^first-frame /);
        const w = await windowOf(p, 'gles2-demo');
        const gw = await workerP;
        const gone = new Promise((resolve) => gw.once('close', resolve));
        await p.evaluate((pid) => window.box.kill(pid, 9), w.pid);
        const code = await exited(p, name, 15000);
        assert.equal(code, 137, `SIGKILL #${i} expected 137, got ${code}`);
        await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail(`SIGKILL #${i}: GPU worker did not close`))]);
      }

      await waitGpuWorkersGone(p);

      // 6th run after 5 SIGKILLs: renders normally and exits cleanly.
      const workerP = gpuWorker(p);
      await p.evaluate(() => window.ag.run('after', '/usr/bin/gles2-demo', ['--size', '320x240']));
      await until(p, 'after', /^first-frame /);
      const w = await windowOf(p, 'gles2-demo');
      await seen(p, [[w.x + 4, w.y + 4]], BACKGROUNDS[0], 'background after 5 SIGKILLs');
      const pic = await picture(p, [[w.x + 4, w.y + 4], [w.x + 160, w.y + 120]]);
      assert.ok(near(pic[0], BACKGROUNDS[0]), `screenshot corner after 5 SIGKILLs: ${pic[0]}`);
      assert.ok(!near(pic[1], BACKGROUNDS[0]) && pic[1][3] === 255, `screenshot center after 5 SIGKILLs: ${pic[1]}`);
      const gw = await workerP;
      const gone = new Promise((resolve) => gw.once('close', resolve));
      await p.evaluate((id) => window.box.display.close(id), w.id);
      assert.equal(await exited(p, 'after', 20000), 0);
      await Promise.race([gone, p.waitForTimeout(10000).then(() => assert.fail('GPU worker did not exit after 6th gles2-demo closed'))]);
      console.log(`  5x SIGKILL passed; 6th gles2-demo rendered cleanly (corner=${pic[0].join(',')}, center=${pic[1].join(',')})`);
      await p.evaluate(() => window.box.shutdown());
    });
  } finally {
    for (const c of opened) await c.close();
    await pages.close();
  }
}
