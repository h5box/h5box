// PhotoCraft (Image Editor / 图像编辑) in h5box:
// - WebKit (no worker WebGPU/WebGL 2): clean exit with EGL error;
// - Chromium (WebGPU) & Firefox (WebGL 2) in both page and cross-origin frame modes:
//   - backend assertion (stderr `h5box-wgpu: backend webgpu` / `backend gl` + `ui.inspect` gpuInfo.backend),
//   - consecutive double launch confirming `gpu_startup` sentinel clears cleanly,
//   - box-drawn window frame, zh-CN UI, opened 320x240 orange PNG verified by pixels,
//   - zero TCP/TCP6 listening sockets and zero `onPortal` events,
//   - Unix control socket + `ctl` (`--list`, `methods`, direct command name, `ui.dialog.cancel`),
//   - bidirectional system image clipboard (writeClipboard -> edit.paste; edit.copy -> readClipboard),
//   - Camera Raw GPU develop (`developBackend === 'gpu'`) with verified pixel change,
//   - 3 s idle with 0 GPU swaps;
// - Default path without PHOTOCRAFT_FORCE_GPU (CPU canvas + fallback notice) and LANG=C.UTF-8 / zh_TW.UTF-8;
// - Desktop double-click on `.psd` opening Image Editor with full filename;
// - Desktop portal file chooser: Open (35+ filters, real selection) -> Edit -> Ctrl+S -> CLI pixel readback
//   -> Save As format switch -> CLI pixel readback -> Response(1) cancel vs detached portal Unavailable status.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import { NO_EGL_GPU, decodePng } from '../../integration/display-cases.ts';
import {
  CHINESE_LAYER_NAME,
  PHOTOCRAFT,
  PHOTOCRAFT_CLI,
  PHOTOCRAFT_ENV,
  makeSolidPng,
  makeTestPng,
  pixelAt,
} from '../../integration/photocraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { clickIn } from '../frame-focus.mjs';
import { chord } from '../office-chooser.mjs';
import { look as lookPicker } from './99-display-shell-picker.mjs';
import { firefoxWithGl, hasWorkerGl, waitFor } from './99-display-egui.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const WEBGPU_SWITCHES = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--use-angle=swiftshader',
];
const ON_WEBGPU = /^h5box-wgpu: backend webgpu$/m;
const FELL_BACK_GL = /^h5box-wgpu: backend gl \(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m;
const E2E_IMG = '/tmp/photocraft-e2e.png';

function runCtl(p, args) {
  return p.evaluate(
    ([args, env]) => window.box.exec(['/usr/bin/photocraft', 'ctl', ...args], { env, timeoutMs: 30000 }),
    [args, PHOTOCRAFT_ENV],
  );
}

function runCli(p, args) {
  return p.evaluate(
    ([args, env]) => window.box.exec(['/usr/bin/photocraft-cli', ...args], { env, timeoutMs: 30000 }),
    [args, PHOTOCRAFT_ENV],
  );
}

async function readBoxBytes(p, file) {
  const arr = await p.evaluate(async (f) => Array.from(await window.box.readFile(f)), file);
  return Uint8Array.from(arr);
}

async function inspectApp(p, pid) {
  const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect']);
  if (r.exitCode !== 0) return null;
  const parsed = JSON.parse(r.stdout);
  return parsed.ok ? parsed.result : null;
}

async function paintedWindow(p, pid, expectedTitle = null) {
  const info = await waitFor(
    () =>
      p.evaluate(async ([pid, expectedTitle]) => {
        const windows = await window.box.display.windows();
        const w = windows.find((win) => win.pid === pid && win.kind !== 'picker' && (!expectedTitle || win.title === expectedTitle));
        if (!w) {
          const alive = (await window.box.processes()).some((proc) => proc.pid === pid);
          if (!alive) throw new Error(`photocraft pid ${pid} exited before painting a window`);
          return { window: null, colors: 0, titles: windows.map((x) => [x.pid, x.title]) };
        }
        const png = await window.box.display.screenshot({ window: w.id });
        if (!png?.length) return { window: w, colors: 0 };
        const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
        const canvas = new OffscreenCanvas(120, 90);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, 120, 90);
        bitmap.close();
        const { data } = ctx.getImageData(0, 0, 120, 90);
        const colors = new Set();
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
        }
        return { window: w, colors: colors.size };
      }, [pid, expectedTitle]),
    (pic) => pic.window && pic.colors > 12,
    `PhotoCraft pid ${pid} paints non-blank first frame${expectedTitle ? ` (${expectedTitle})` : ''}`,
    90000,
    150,
  );
  if (!info.window.decorated) {
    throw new Error(`PhotoCraft drew its own title bar instead of box frame: ${JSON.stringify(info.window)}`);
  }
  return info.window;
}

async function waitSocket(p, pid) {
  const sockPath = `/run/user/0/photocraft/control-${pid}.sock`;
  await waitFor(() => p.evaluate((s) => window.box.exists(s), sockPath), Boolean, `control socket ${sockPath}`, 30000, 100);
  return sockPath;
}

async function quitAndWait(p, pid, assert) {
  const quit = await runCtl(p, ['--pid', String(pid), 'app.quit']);
  assert.equal(quit.exitCode, 0, JSON.stringify(quit));
  await waitFor(
    () =>
      p.evaluate(async (pid) => {
        const alive = (await window.box.processes()).some((x) => x.pid === pid);
        const sock = await window.box.exists(`/run/user/0/photocraft/control-${pid}.sock`);
        return { alive, sock };
      }, pid),
    (s) => !s.alive && !s.sock,
    `PhotoCraft pid ${pid} exits cleanly and removes control socket`,
    30000,
    150,
  );
}

async function bootPage({ image, frameUrl, desktop, desktopEnv }) {
  const { boot } = await import('/dist/h5box.js');
  const container = document.createElement('div');
  container.id = 'screen';
  container.style.cssText = 'position:fixed; inset:0';
  document.body.append(container);
  window.box = await boot({
    rootfs: new URL('/' + image, frameUrl ?? location.href).href,
    ...(frameUrl && { frame: { url: frameUrl, parent: container } }),
  });
  window.photoPortals = [];
  window.box.onPortal((ev) => window.photoPortals.push(ev));
  await window.box.display.enable({ width: innerWidth, height: innerHeight });
  await window.box.createDirectory('/root/Documents', { recursive: true });
  await window.box.display.attach(
    container,
    desktop ? { desktop: { lang: 'zh-CN', env: desktopEnv ?? {} } } : {},
  );
}

async function startExecPhotoCraft(p, args, env) {
  await p.evaluate(
    ([args, env]) => {
      const run = (window.photoExec = { result: null, error: null });
      window.box.exec(['/usr/bin/photocraft', ...args], { env, timeoutMs: 180000 }).then(
        (res) => { run.result = res; },
        (err) => { run.error = String(err); },
      );
    },
    [args, env],
  );
}

async function waitExecWindowPid(p) {
  return waitFor(
    () =>
      p.evaluate(async () => {
        if (window.photoExec.error) throw new Error(window.photoExec.error);
        if (window.photoExec.result) throw new Error(`photocraft exited early: ${JSON.stringify(window.photoExec.result)}`);
        const ws = await window.box.display.windows();
        const w = ws.find((x) => x.kind !== 'picker');
        return w?.pid ?? null;
      }),
    Boolean,
    'PhotoCraft exec window pid',
    60000,
    100,
  );
}

async function waitExecResult(p) {
  return waitFor(
    () =>
      p.evaluate(() => {
        if (window.photoExec.error) throw new Error(window.photoExec.error);
        return window.photoExec.result;
      }),
    Boolean,
    'PhotoCraft exec exit result',
    30000,
    100,
  );
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('photocraft.wasm')) return skip('PhotoCraft', 'demo/apps needs photocraft.wasm');
  assert.ok(have('photocraft.desktop'), 'the PhotoCraft program package includes photocraft.desktop');

  const image = `demo/e2e-photocraft-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs: ['busybox', PHOTOCRAFT, PHOTOCRAFT_CLI] });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let ownBrowser = null;
  let extraFirefox = null;
  let browser = page.context().browser();
  const expectedGpuBackend = browserName === 'chromium' ? 'webgpu' : 'gl';

  async function withBoxPage(frame, fn, opts = {}) {
    const context = await browser.newContext({ viewport: { width: 1200, height: 820 }, deviceScaleFactor: 1, locale: 'zh-CN' });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(bootPage, {
        image,
        frameUrl: frame ? frameUrl : null,
        desktop: Boolean(opts.desktop),
        desktopEnv: opts.desktopEnv ?? {},
      });
      try {
        return await fn(p);
      } finally {
        await p.evaluate(() => window.box?.shutdown()).catch(() => {});
      }
    } finally {
      await context.close();
    }
  }

  try {
    if (browserName === 'webkit') {
      await step('PhotoCraft without worker GPU exits cleanly with an EGL error', () =>
        withBoxPage(false, async (p) => {
          const res = await p.evaluate(
            (env) => window.box.exec(['/usr/bin/photocraft'], { env, timeoutMs: 30000 }),
            PHOTOCRAFT_ENV,
          );
          assert.equal(res.timedOut, false, JSON.stringify(res));
          assert.equal(res.signal, null, JSON.stringify(res));
          assert.ok(res.exitCode > 0, JSON.stringify(res));
          assert.match(res.stdout + res.stderr, NO_EGL_GPU);
        }),
      );
      return;
    }

    if (browserName === 'chromium') {
      ownBrowser = await chromium.launch({ args: WEBGPU_SWITCHES });
      browser = ownBrowser;
    } else if (browserName === 'firefox') {
      const gl = await hasWorkerGl(page);
      if (!gl) {
        extraFirefox = await firefoxWithGl();
        browser = extraFirefox.browser;
      }
    }

    // 1. Core dual-mode suite (page & cross-origin frame) on Chromium (WebGPU) and Firefox (WebGL 2).
    for (const frame of [false, true]) {
      await step(
        `PhotoCraft (${browserName} / ${expectedGpuBackend}, ${frame ? 'frame' : 'page'}): backend, double-launch sentinel, zh-CN UI, clipboard, Camera Raw GPU & idle`,
        () =>
          withBoxPage(frame, async (p) => {
            const sampleBytes = Array.from(makeTestPng(320, 240));
            await p.evaluate(([f, b]) => window.box.writeFile(f, new Uint8Array(b)), [E2E_IMG, sampleBytes]);

            // Launch 1 via box.exec to capture stderr (`h5box-wgpu: backend ...`) and verify sentinel clears cleanly.
            await startExecPhotoCraft(p, [E2E_IMG], { ...PHOTOCRAFT_ENV, PHOTOCRAFT_FORCE_GPU: '1' });
            const pid1 = await waitExecWindowPid(p);
            await paintedWindow(p, pid1, 'photocraft-e2e.png — 图像编辑');
            await waitSocket(p, pid1);
            const st1 = await inspectApp(p, pid1);
            assert.equal(st1.perf?.timings?.gpuInfo?.backend, expectedGpuBackend, JSON.stringify(st1.perf?.timings?.gpuInfo));
            assert.equal(st1.perf?.timings?.gpuInfo?.canvas, 'gpu', JSON.stringify(st1.perf?.timings?.gpuInfo));
            await quitAndWait(p, pid1, assert);
            const exec1 = await waitExecResult(p);
            assert.equal(exec1.exitCode, 0, JSON.stringify(exec1));
            assert.match(exec1.stderr, expectedGpuBackend === 'webgpu' ? ON_WEBGPU : FELL_BACK_GL, `unexpected stderr: ${exec1.stderr}`);

            // Launch 2 consecutively in the same box via desktop entry: verifies gpu_startup sentinel did not mis-trigger CPU fallback.
            const pid = await p.evaluate(
              ([file]) =>
                window.box.display.launch('photocraft.desktop', {
                  files: [file],
                  env: { LANG: 'zh_CN.UTF-8', PHOTOCRAFT_FORCE_GPU: '1' },
                }),
              [E2E_IMG],
            );
            assert.ok(pid > 0, `expected valid pid, got ${pid}`);
            await paintedWindow(p, pid, 'photocraft-e2e.png — 图像编辑');
            await waitSocket(p, pid);

            // Verify zero listening TCP & TCP6 sockets and zero onPortal events.
            const net = await p.evaluate(async () => {
              const listen = async (f) => {
                if (!(await window.box.exists(f))) return [];
                const text = new TextDecoder().decode(await window.box.readFile(f));
                return text.trim().split('\n').slice(1).filter((l) => l.trim().split(/\s+/)[3] === '0A');
              };
              return { portals: window.photoPortals, tcp: await listen('/proc/net/tcp'), tcp6: await listen('/proc/net/tcp6') };
            });
            assert.deepEqual(net.portals, [], 'onPortal must not fire for Unix control sockets');
            assert.deepEqual(net.tcp, [], `/proc/net/tcp must have zero listeners: ${JSON.stringify(net.tcp)}`);
            assert.deepEqual(net.tcp6, [], `/proc/net/tcp6 must have zero listeners: ${JSON.stringify(net.tcp6)}`);

            // Verify GPU backend & canvas on launch 2, document dimensions 320x240, and center orange pixel.
            const st2 = await inspectApp(p, pid);
            assert.equal(st2.perf?.timings?.gpuInfo?.backend, expectedGpuBackend, JSON.stringify(st2.perf?.timings?.gpuInfo));
            assert.equal(st2.perf?.timings?.gpuInfo?.canvas, 'gpu', JSON.stringify(st2.perf?.timings?.gpuInfo));
            assert.deepEqual([st2.document?.width, st2.document?.height], [320, 240], JSON.stringify(st2.document));
            const openCheck = await runCtl(p, ['--pid', String(pid), 'app.save', '{"path":"/tmp/e2e-opened.png"}']);
            assert.equal(openCheck.exitCode, 0, JSON.stringify(openCheck));
            const openedPng = decodePng(await readBoxBytes(p, '/tmp/e2e-opened.png'));
            assert.deepEqual([openedPng.width, openedPng.height], [320, 240]);
            assert.deepEqual(pixelAt(openedPng, 160, 120), [235, 120, 45, 255], 'opened 320x240 PNG center must be orange');

            // Verify `ctl --list` reports pid & open document, `ctl methods`, direct command method, and dialog.cancel reply.
            const listed = await runCtl(p, ['--list']);
            assert.equal(listed.exitCode, 0, JSON.stringify(listed));
            const listEntries = listed.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
            const selfEntry = listEntries.find((e) => e.pid === pid);
            assert.ok(selfEntry, `ctl --list missing pid ${pid}: ${listed.stdout}`);
            assert.ok(
              Array.isArray(selfEntry.documents) && selfEntry.documents.some((d) => String(d.name).includes('photocraft-e2e.png')),
              `ctl --list missing open document: ${listed.stdout}`,
            );

            const methods = await runCtl(p, ['--pid', String(pid), 'methods']);
            assert.equal(methods.exitCode, 0, JSON.stringify(methods));
            const methodsBody = JSON.parse(methods.stdout);
            assert.equal(methodsBody.ok, true, methods.stdout);
            assert.ok(methodsBody.result.methods.includes('ui.inspect'), methods.stdout);

            // Record the opened 320x240 base layer before clipboard/layer edits (RGBA PNG opens as "Layer 0").
            const initDoc = await inspectApp(p, pid);
            const baseLayer = initDoc.document?.layers?.find((l) => l.bounds?.[2] === 320 && l.bounds?.[3] === 240);
            assert.ok(baseLayer, `expected 320x240 base layer in ${JSON.stringify(initDoc.document?.layers)}`);

            const added = await runCtl(p, ['--pid', String(pid), 'layer.new.layer', JSON.stringify({ name: CHINESE_LAYER_NAME })]);
            assert.equal(added.exitCode, 0, JSON.stringify(added));
            assert.equal(JSON.parse(added.stdout).ok, true, added.stdout);

            const about = await runCtl(p, ['--pid', String(pid), 'ui.dialog.open', '{"kind":"about"}']);
            assert.equal(about.exitCode, 0, JSON.stringify(about));
            const aboutRes = JSON.parse(about.stdout);
            assert.equal(aboutRes.ok, true, about.stdout);
            const dlgId = aboutRes.result?.dialog;
            assert.ok(dlgId != null, about.stdout);
            const cancelAbout = await runCtl(p, ['--pid', String(pid), 'ui.dialog.cancel', JSON.stringify({ dialog: dlgId })]);
            assert.equal(cancelAbout.exitCode, 0, JSON.stringify(cancelAbout));
            assert.equal(JSON.parse(cancelAbout.stdout).ok, true, cancelAbout.stdout);

            // Bidirectional system image clipboard (Section 1.1):
            // 1) Out -> In: box.display.writeClipboard PNG -> edit.paste -> verify pasted layer size (48x32) & green pixels.
            const clipInBytes = Array.from(makeSolidPng(48, 32, 20, 180, 90, 255));
            await p.evaluate((b) => window.box.display.writeClipboard({ 'image/png': new Uint8Array(b) }), clipInBytes);
            const layersBeforePaste = (await inspectApp(p, pid)).document.layers.length;
            const pasted = await runCtl(p, ['--pid', String(pid), 'edit.paste']);
            assert.equal(pasted.exitCode, 0, JSON.stringify(pasted));
            assert.equal(JSON.parse(pasted.stdout).ok, true, pasted.stdout);
            const stAfterPaste = await inspectApp(p, pid);
            assert.equal(stAfterPaste.document.layers.length, layersBeforePaste + 1, 'edit.paste must create a new layer');
            const pastedLayer = stAfterPaste.document.layers[0];
            assert.deepEqual([pastedLayer.bounds?.[2], pastedLayer.bounds?.[3]], [48, 32], JSON.stringify(pastedLayer));
            const pasteCheck = await runCtl(p, ['--pid', String(pid), 'app.save', '{"path":"/tmp/e2e-pasted.png"}']);
            assert.equal(pasteCheck.exitCode, 0, JSON.stringify(pasteCheck));
            const pastedPng = decodePng(await readBoxBytes(p, '/tmp/e2e-pasted.png'));
            const [px0, py0] = [pastedLayer.bounds[0] + 24, pastedLayer.bounds[1] + 16];
            assert.deepEqual(pixelAt(pastedPng, px0, py0), [20, 180, 90, 255], 'pasted layer pixel must match clipboard PNG');

            // 2) In -> Out: fill solid purple (140, 40, 210) layer, select.all + edit.copy -> readClipboard('image/png') -> decode pixels.
            const copyLayer = await runCtl(p, ['--pid', String(pid), 'layer.new.layer', '{"name":"ClipboardOut"}']);
            assert.equal(copyLayer.exitCode, 0, JSON.stringify(copyLayer));
            const filledCopy = await runCtl(p, ['--pid', String(pid), 'edit.fill', '{"color":"#8c28d2"}']);
            assert.equal(filledCopy.exitCode, 0, JSON.stringify(filledCopy));
            assert.equal((await runCtl(p, ['--pid', String(pid), 'select.all'])).exitCode, 0);
            const copied = await runCtl(p, ['--pid', String(pid), 'edit.copy']);
            assert.equal(copied.exitCode, 0, JSON.stringify(copied));
            assert.equal(JSON.parse(copied.stdout).ok, true, copied.stdout);
            const clipOutPng = await waitFor(
              async () => {
                const arr = await p.evaluate(async () => {
                  const b = await window.box.display.readClipboard('image/png');
                  return b?.length ? Array.from(b) : null;
                });
                if (!arr) return null;
                const png = decodePng(Uint8Array.from(arr));
                return png.width === 320 && png.height === 240 ? png : null;
              },
              Boolean,
              'edit.copy publishes 320x240 image/png to system clipboard',
              15000,
              250,
            );
            assert.deepEqual([clipOutPng.width, clipOutPng.height], [320, 240]);
            assert.deepEqual(pixelAt(clipOutPng, 160, 120), [140, 40, 210, 255], 'copied clipboard PNG must match filled purple pixels');
            assert.equal((await runCtl(p, ['--pid', String(pid), 'select.deselect'])).exitCode, 0);
            for (const l of (await inspectApp(p, pid)).document.layers) {
              if (l.id !== baseLayer.id) {
                await runCtl(p, ['--pid', String(pid), 'layer.delete', JSON.stringify({ layer: l.id })]);
              }
            }

            // Camera Raw GPU develop: confirm compositor is ready, assert base layer exists, verify developBackend === 'gpu', commit, verify pixels changed.
            const preCr = await waitFor(
              () => inspectApp(p, pid),
              (st) => st != null && st.perf?.renderPath?.current?.kind !== 'compositorBuilding',
              'GPU compositor ready before Camera Raw',
              30000,
              500,
            );
            const bgLayer = preCr.document?.layers?.find((l) => l.id === baseLayer.id);
            assert.ok(bgLayer, `expected base layer #${baseLayer.id} in ${JSON.stringify(preCr.document?.layers)}`);
            assert.equal((await runCtl(p, ['--pid', String(pid), 'layer.select', JSON.stringify({ layer: bgLayer.id })])).exitCode, 0);
            assert.equal((await runCtl(p, ['--pid', String(pid), 'app.save', '{"path":"/tmp/e2e-cr-before.png"}'])).exitCode, 0);
            const beforeCrImg = decodePng(await readBoxBytes(p, '/tmp/e2e-cr-before.png'));
            const beforePx = pixelAt(beforeCrImg, 40, 40);

            const crOpen = await runCtl(p, ['--pid', String(pid), 'ui.menu.invoke', '{"id":"filter.cameraRaw"}']);
            assert.equal(crOpen.exitCode, 0, JSON.stringify(crOpen));
            assert.equal(JSON.parse(crOpen.stdout).ok, true, crOpen.stdout);
            await runCtl(p, [
              '--pid',
              String(pid),
              'ui.menu.invoke',
              JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure: 1.5, contrast: 30, shadows: 40 } } } }),
            ]);
            let nudged = 0;
            let crState;
            try {
              crState = await waitFor(
                async () => {
                  const st = await inspectApp(p, pid);
                  const cr = st?.cameraRaw ?? null;
                  if (cr?.developBackend === 'gpu') return cr;
                  // Upstream builds Camera Raw GPU shaders lazily on a background thread and only re-develops on param change;
                  // toggle exposure every 2 s until the background pipeline finishes compiling.
                  if (cr && !cr.previewPending) {
                    nudged++;
                    const exposure = nudged % 2 === 1 ? 1.55 : 1.5;
                    await runCtl(p, [
                      '--pid',
                      String(pid),
                      'ui.menu.invoke',
                      JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure, contrast: 30, shadows: 40 } } } }),
                    ]);
                  }
                  return cr;
                },
                (st) => st?.developBackend === 'gpu',
                `Camera Raw GPU develop in ${browserName} (${expectedGpuBackend})`,
                60000,
                2000,
              );
            } catch (err) {
              const diag = await p
                .evaluate(async () => {
                  const r = await window.box.exec([
                    '/bin/sh',
                    '-c',
                    'grep -v "slow frame:" /root/.config/photocraft/logs/photocraft.log 2>/dev/null | tail -n 40 || true',
                  ]);
                  return r.stdout;
                })
                .catch(() => '');
              const st = await inspectApp(p, pid).catch(() => null);
              const cr = st?.cameraRaw
                ? {
                    developBackend: st.cameraRaw.developBackend,
                    developMs: st.cameraRaw.developMs,
                    previewPending: st.cameraRaw.previewPending,
                    detailError: st.cameraRaw.detailError,
                    layer: st.cameraRaw.layer,
                    exposure: st.cameraRaw.params?.exposure,
                    gpuInfo: st.perf?.timings?.gpuInfo,
                    renderPath: st.perf?.renderPath,
                  }
                : null;
              throw new Error(`Camera Raw GPU develop in ${browserName} (${expectedGpuBackend}) timed out (nudged=${nudged}): ${JSON.stringify(cr)}\nphotocraft.log (non-slow-frame):\n${diag}`);
            }
            assert.equal(crState.developBackend, 'gpu', JSON.stringify(crState));
            const crCommit = await runCtl(p, ['--pid', String(pid), 'ui.menu.invoke', '{"id":"filter.cameraRaw","params":{"ui":{"commit":true}}}']);
            assert.equal(crCommit.exitCode, 0, JSON.stringify(crCommit));
            await waitFor(
              () => inspectApp(p, pid),
              (st) => st != null && st.cameraRaw === null,
              'Camera Raw commits and closes',
              20000,
              500,
            );
            assert.equal((await runCtl(p, ['--pid', String(pid), 'app.save', '{"path":"/tmp/e2e-cr-after.png"}'])).exitCode, 0);
            const afterCrImg = decodePng(await readBoxBytes(p, '/tmp/e2e-cr-after.png'));
            const afterPx = pixelAt(afterCrImg, 40, 40);
            assert.ok(
              afterPx[0] !== beforePx[0] || afterPx[1] !== beforePx[1] || afterPx[2] !== beforePx[2],
              `Camera Raw commit must change pixels (before=${JSON.stringify(beforePx)}, after=${JSON.stringify(afterPx)})`,
            );

            // Idle 3 s = 0 GPU swaps (page mode where Playwright exposes gpu.worker.js).
            // Wait for any auto-hiding notices (default 6 s in notices.rs) to expire first, then let swaps settle.
            if (!frame) {
              await waitFor(
                () => inspectApp(p, pid),
                (st) => st != null && Array.isArray(st.notices) && st.notices.filter((n) => !n.sticky).length === 0,
                'auto-hiding notices expire before idle check',
                15000,
                500,
              );
              const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'the GPU worker', 15000);
              const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);
              let last = await swaps();
              let stableSince = performance.now();
              await waitFor(
                async () => {
                  const cur = await swaps();
                  if (cur !== last) {
                    last = cur;
                    stableSince = performance.now();
                  }
                  return performance.now() - stableSince >= 1500;
                },
                Boolean,
                'PhotoCraft swaps settle for 1.5 s',
                20000,
                250,
              );
              const beforeSwaps = await swaps();
              await p.waitForTimeout(3000);
              assert.equal((await swaps()) - beforeSwaps, 0, 'PhotoCraft must not swap GPU frames while idle');
            }

            await quitAndWait(p, pid, assert);
          }),
      );
    }

    // 2. Default path without PHOTOCRAFT_FORCE_GPU (CPU canvas + fallback notice) + LANG=C.UTF-8 & zh_TW.UTF-8 (page mode).
    await step(`PhotoCraft (${browserName}): default CPU fallback without PHOTOCRAFT_FORCE_GPU and LANG=C.UTF-8 / zh_TW.UTF-8`, () =>
      withBoxPage(false, async (p) => {
        const cpuPid = await p.evaluate(() =>
          window.box.display.launch('photocraft.desktop', { env: { LANG: 'zh_CN.UTF-8' } }),
        );
        await paintedWindow(p, cpuPid, '图像编辑');
        await waitSocket(p, cpuPid);
        const cpuSt = await inspectApp(p, cpuPid);
        assert.equal(cpuSt.perf?.timings?.gpuInfo?.canvas, 'cpu', JSON.stringify(cpuSt.perf?.timings?.gpuInfo));
        assert.ok(
          Boolean(cpuSt.perf?.timings?.gpuInfo?.fallback) || Boolean(cpuSt.gpuFallbackNotice),
          `expected CPU fallback note/notice: ${JSON.stringify({ gpuInfo: cpuSt.perf?.timings?.gpuInfo, notice: cpuSt.gpuFallbackNotice })}`,
        );
        await quitAndWait(p, cpuPid, assert);

        for (const lang of ['C.UTF-8', 'zh_TW.UTF-8']) {
          const pid = await p.evaluate(
            (lang) => window.box.display.launch('photocraft.desktop', { env: { LANG: lang, PHOTOCRAFT_FORCE_GPU: '1' } }),
            lang,
          );
          const win = await paintedWindow(p, pid, 'Image Editor');
          assert.equal(win.title, 'Image Editor', `expected English title under LANG=${lang}`);
          await waitSocket(p, pid);
          await quitAndWait(p, pid, assert);
        }
      }),
    );

    // 3. Desktop double-click `.psd` + real Portal Open / Edit / Ctrl+S / Save As / Response(1) vs detach Unavailable.
    await step(`PhotoCraft (${browserName}): desktop double-click .psd, portal Open/Save/Save As readback, and portal disconnect`, () =>
      withBoxPage(
        false,
        async (p) => {
          await p.evaluate(
            ([src, alpha]) =>
              Promise.all([
                window.box.writeFile('/tmp/seed-psd.png', new Uint8Array(src)),
                window.box.writeFile('/root/Desktop/alpha.png', new Uint8Array(alpha)),
              ]),
            [Array.from(makeTestPng(120, 90)), Array.from(makeSolidPng(120, 90, 220, 40, 40, 255))],
          );
          const mkPsd = await runCli(p, ['convert', '/tmp/seed-psd.png', '/root/Desktop/sample-edit.psd']);
          assert.equal(mkPsd.exitCode, 0, JSON.stringify(mkPsd));

          // Double-click sample-edit.psd on the desktop and verify Image Editor opens it with its full filename.
          const psdIcon = await waitFor(
            () =>
              p.evaluate(() => {
                const host = document.querySelector('#screen > div') ?? document.body.lastElementChild;
                const icons = [...(host?.shadowRoot?.querySelectorAll('.desk .icon') ?? [])];
                const el = icons.find((b) => b.textContent?.trim() === 'sample-edit.psd');
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
              }),
            Boolean,
            'sample-edit.psd desktop icon appears',
            20000,
            100,
          );
          await p.mouse.dblclick(psdIcon.x, psdIcon.y);
          const win = await waitFor(
            () =>
              p.evaluate(async () => {
                const ws = await window.box.display.windows();
                return ws.find((w) => w.kind !== 'picker' && w.title === 'sample-edit.psd — 图像编辑') ?? null;
              }),
            Boolean,
            'double-clicking sample-edit.psd opens Image Editor with full filename',
            60000,
            150,
          );
          const pid = win.pid;
          await paintedWindow(p, pid, 'sample-edit.psd — 图像编辑');
          await waitSocket(p, pid);

          // Portal Open via Ctrl+O: verify 35+ filter options, select /root/Documents/alpha.png, and confirm it opens.
          await p.evaluate((id) => window.box.display.update(id, { focused: true }), win.id);
          await chord(p, ['ControlLeft'], 'KeyO');
          const openPicker = await waitFor(
            async () => {
              const wins = await p.evaluate(() => window.box.display.windows());
              const w = wins.find((x) => x.kind === 'picker');
              if (!w) return null;
              const st = await p.evaluate(lookPicker);
              const c = st?.pickers?.find((x) => x.window === w.id);
              return c?.accept && c.rows?.length ? { w, c } : null;
            },
            Boolean,
            'desktop portal Open picker shows files',
            20000,
            100,
          );
          assert.equal(
            openPicker.c.types?.options?.length,
            35,
            `expected 35 Open filter options, got ${openPicker.c.types?.options?.length}: ${JSON.stringify(openPicker.c.types)}`,
          );
          for (const fmt of ['All Formats', 'PNG', 'JPEG', 'WebP', 'Image Editor', 'Photoshop', 'RAW images']) {
            assert.ok(openPicker.c.types?.options?.includes(fmt), `missing ${fmt} in Open filters`);
          }
          if (!openPicker.c.rows.some((r) => r.name === 'alpha.png')) {
            const deskRow = openPicker.c.rows.find((r) => r.name === 'Desktop');
            if (deskRow) await p.mouse.dblclick(deskRow.x, deskRow.y);
          }
          const alphaRow = await waitFor(
            async () => {
              const st = await p.evaluate(lookPicker);
              return st?.pickers?.[0]?.rows?.find((r) => r.name === 'alpha.png') ?? null;
            },
            Boolean,
            'alpha.png visible in Open picker',
            15000,
            100,
          );
          await clickIn(p, alphaRow.x, alphaRow.y);
          const openReady = await p.evaluate(lookPicker);
          await clickIn(p, openReady.pickers[0].accept.x, openReady.pickers[0].accept.y);
          await waitFor(
            () => p.evaluate(async () => !(await window.box.display.windows()).some((w) => w.kind === 'picker')),
            Boolean,
            'Open picker closes after accepting alpha.png',
            15000,
            100,
          );
          await waitFor(
            () => p.evaluate(async (id) => (await window.box.display.windows()).find((w) => w.id === id)?.title, win.id),
            (t) => t === 'alpha.png — 图像编辑',
            'Image Editor opens selected alpha.png',
            20000,
            100,
          );

          // Edit alpha.png with cyan (#00c8dc), Ctrl+S in place, and read back pixels via PNG decoder.
          const mtimeBefore = await p.evaluate(async () => (await window.box.stat('/root/Desktop/alpha.png')).mtimeMs);
          const fillCyan = await runCtl(p, ['--pid', String(pid), 'edit.fill', '{"color":"#00c8dc"}']);
          assert.equal(fillCyan.exitCode, 0, JSON.stringify(fillCyan));
          await p.evaluate((id) => window.box.display.update(id, { focused: true }), win.id);
          await chord(p, ['ControlLeft'], 'KeyS');
          await waitFor(
            () => p.evaluate(async () => (await window.box.stat('/root/Desktop/alpha.png')).mtimeMs),
            (m) => m !== mtimeBefore,
            'Ctrl+S writes edited alpha.png',
            20000,
            150,
          );
          const savedAlpha = decodePng(await readBoxBytes(p, '/root/Desktop/alpha.png'));
          assert.deepEqual([savedAlpha.width, savedAlpha.height], [120, 90]);
          assert.deepEqual(pixelAt(savedAlpha, 60, 45), [0, 200, 220, 255], 'Ctrl+S must persist cyan pixels to alpha.png');

          // Portal Save As (Ctrl+Shift+S): switch format to PSD Document (current_filter), save bare "saved-as" -> saved-as.psd, verify pixels via photocraft-cli.
          await p.evaluate((id) => window.box.display.update(id, { focused: true }), win.id);
          await chord(p, ['ControlLeft', 'ShiftLeft'], 'KeyS');
          const savePicker = await waitFor(
            async () => {
              const st = await p.evaluate(lookPicker);
              const c = st?.pickers?.[0];
              return c?.accept && c.nameAt2 && c.types?.options?.length ? c : null;
            },
            Boolean,
            'desktop portal Save As picker opens',
            20000,
            100,
          );
          const psdIdx = savePicker.types.options.findIndex((o) => /^PSD Document\b/i.test(o));
          assert.ok(psdIdx >= 0, `expected PSD Document option in Save As filters: ${JSON.stringify(savePicker.types.options)}`);
          await p.evaluate((index) => {
            const sel = (document.querySelector('#screen > div') ?? document.body.lastElementChild).shadowRoot.querySelector('.fp-foot select');
            sel.value = String(index);
            sel.dispatchEvent(new Event('change'));
          }, psdIdx);
          await clickIn(p, savePicker.nameAt2.x, savePicker.nameAt2.y);
          await p.keyboard.press('Control+KeyA');
          await p.keyboard.type('saved-as');
          const saveReady = await p.evaluate(lookPicker);
          await clickIn(p, saveReady.pickers[0].accept.x, saveReady.pickers[0].accept.y);
          await waitFor(
            () => p.evaluate(async () => !(await window.box.display.windows()).some((w) => w.kind === 'picker')),
            Boolean,
            'Save As picker closes after accepting saved-as.psd',
            15000,
            100,
          );
          await waitFor(
            () => p.evaluate(() => window.box.exists('/root/Desktop/saved-as.psd')),
            Boolean,
            '/root/Desktop/saved-as.psd written',
            20000,
            150,
          );
          const psdInfo = await runCli(p, ['info', '/root/Desktop/saved-as.psd']);
          assert.equal(psdInfo.exitCode, 0, JSON.stringify(psdInfo));
          const psdMeta = JSON.parse(psdInfo.stdout);
          assert.deepEqual([psdMeta.width, psdMeta.height], [120, 90], psdInfo.stdout);
          assert.equal((await runCli(p, ['convert', '/root/Desktop/saved-as.psd', '/tmp/saved-as-check.png'])).exitCode, 0);
          const psdPng = decodePng(await readBoxBytes(p, '/tmp/saved-as-check.png'));
          assert.deepEqual(pixelAt(psdPng, 60, 45), [0, 200, 220, 255], 'Save As PSD must preserve cyan pixels');

          // Cancel button on portal Open picker closes cleanly without error.
          await p.evaluate((id) => window.box.display.update(id, { focused: true }), win.id);
          await chord(p, ['ControlLeft'], 'KeyO');
          const cancelPicker = await waitFor(
            async () => {
              const st = await p.evaluate(lookPicker);
              return st?.pickers?.[0]?.cancel ? st.pickers[0] : null;
            },
            Boolean,
            'Open picker opens before Cancel button click',
            20000,
            100,
          );
          await clickIn(p, cancelPicker.cancel.x, cancelPicker.cancel.y);
          await waitFor(
            () => p.evaluate(async () => !(await window.box.display.windows()).some((w) => w.kind === 'picker')),
            Boolean,
            'desktop portal picker closes on Cancel button',
            15000,
            100,
          );
          // Let PhotoCraft's rfd worker deliver Response(1) and poll_file_dialog clear app.file_dialog.
          await p.waitForTimeout(400);
          await inspectApp(p, pid);

          // Response(1) cancel via onFileAsk: neither Open nor Save As reports an error status.
          await p.evaluate(() => {
            window.askLog = [];
            window.stopAsk = window.box.display.onFileAsk((a) => {
              window.askLog.push(a.kind);
              return { cancel: true };
            });
          });
          for (const [cmd, expectedKind] of [
            ['file.open', 'open'],
            ['file.saveAs', 'save'],
          ]) {
            const before = await p.evaluate(() => window.askLog.length);
            const r = await waitFor(
              async () => {
                const res = await runCtl(p, ['--pid', String(pid), 'ui.menu.invoke', JSON.stringify({ id: cmd })]);
                if (res.exitCode !== 0 && /a file dialog is already open/.test(res.stdout)) return null;
                return res;
              },
              Boolean,
              `${cmd} starts after previous dialog clears`,
              10000,
              500,
            );
            assert.equal(r.exitCode, 0, `${cmd}: ${JSON.stringify(r)}`);
            await waitFor(() => p.evaluate(() => window.askLog.length), (n) => n > before, `${cmd} reaches onFileAsk`, 15000, 100);
            assert.equal(await p.evaluate(() => window.askLog.at(-1)), expectedKind);
            await p.waitForTimeout(400);
            const st = await inspectApp(p, pid);
            assert.equal(st.statusError, false, `Response(1) cancel on ${cmd} must not set statusError: ${JSON.stringify(st.status)}`);
          }
          await p.evaluate(() => window.stopAsk());

          // Portal disconnected (detach display -> ServiceUnknown): Open & Save As do not hang or crash and report Unavailable in status bar.
          await p.evaluate(() => window.box.display.detach());
          await p.waitForTimeout(600);
          for (const cmd of ['file.open', 'file.saveAs']) {
            const r = await waitFor(
              async () => {
                const res = await runCtl(p, ['--pid', String(pid), 'ui.menu.invoke', JSON.stringify({ id: cmd })]);
                if (res.exitCode !== 0 && /a file dialog is already open/.test(res.stdout)) return null;
                return res;
              },
              Boolean,
              `${cmd} after detach starts cleanly`,
              10000,
              500,
            );
            assert.equal(r.exitCode, 0, `${cmd} after detach: ${JSON.stringify(r)}`);
            const errSt = await waitFor(
              () => inspectApp(p, pid),
              (st) => st != null && st.statusError === true && Boolean(st.status),
              `${cmd} reports Unavailable status error when portal is detached`,
              15000,
              500,
            );
            assert.equal(errSt.statusError, true, JSON.stringify(errSt.status));
            assert.equal(errSt.dialogs.length, 0, 'PhotoCraft has no built-in file chooser fallback dialog');
          }

          await quitAndWait(p, pid, assert);
        },
        { desktop: true, desktopEnv: { PHOTOCRAFT_FORCE_GPU: '1' } },
      ),
    );
  } finally {
    await ownBrowser?.close();
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
