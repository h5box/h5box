// 3D Modeling (/usr/bin/modeling): WebGPU on Chromium (page + cross-origin frame) and WebGL 2 (GLES fallback) on Firefox.
// Verifies actual GPU backend selection (BrowserWebGpu + gpu.webgpu.js + stderr on Chromium; Gl + FELL_BACK on Firefox),
// painted Simplified Chinese UI (via ui.inspect query on egui painted text), per-PID Unix control socket (0 TCP ports),
// direct CAD command (1 -> 2 bodies) + file.save_as + modeling eval read-back, portal file chooser opening a STEP file,
// graceful portal-unavailable (no handler & no D-Bus) handling, 3 s zero idle swaps, and clean shutdown with socket removal.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import {
  MODELING,
  MODELING_CLI,
  MODELING_ENV,
  MODELING_FELL_BACK_GL,
  MODELING_ON_WEBGPU,
  NO_MODELING_GPU_EGL,
  NO_MODELING_GPU_EXIT,
  NO_MODELING_GPU_FINAL,
  NO_MODELING_PANIC,
  SAMPLE_PORTAL_STEP_PATH,
  SAMPLE_SAVED_SC_PATH,
  SAMPLE_SC_PATH,
} from '../../integration/modeling-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, startEgui, waitFor } from './99-display-egui.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];

function runModeling(p, args, extraEnv = {}) {
  return p.evaluate(
    ([args, env]) => window.box.exec(['/usr/bin/modeling', ...args], { env, timeoutMs: 60000 }),
    [args, { ...MODELING_ENV, ...extraEnv }],
  );
}

function runCtl(p, args) {
  return p.evaluate(
    ([args, env]) => window.box.exec(['/usr/bin/modeling', 'ctl', ...args], { env, timeoutMs: 60000 }),
    [args, MODELING_ENV],
  );
}

async function inspectPaintedText(p, pid, query, matchFn, label, timeoutMs = 20000) {
  const deadline = performance.now() + timeoutMs;
  let last = null;
  let afterSeq = null;
  let want = 1;
  while (performance.now() < deadline) {
    const req = afterSeq === null ? { query } : { query, after_seq: afterSeq };
    const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect', JSON.stringify(req)]);
    if (r.exitCode === 0) {
      const res = JSON.parse(r.stdout).result;
      last = res;
      if (afterSeq === null) {
        const seq0 = res?.seq ?? 0;
        want = Math.max(res?.pending_seq ?? 1, seq0 + 1);
        afterSeq = seq0;
      } else if (res && typeof res.seq === 'number' && res.seq >= want) {
        if (!matchFn || matchFn(res)) return res;
        // Fresh frame arrived, but predicate is not satisfied yet: ask for another frame strictly after res.seq.
        afterSeq = res.seq;
        const again = await runCtl(p, ['--pid', String(pid), 'ui.inspect', JSON.stringify({ query, after_seq: res.seq })]);
        if (again.exitCode === 0) {
          const next = JSON.parse(again.stdout).result;
          want = Math.max(next?.pending_seq ?? res.seq + 1, res.seq + 1);
        } else {
          want = res.seq + 1;
        }
      }
    }
    await new Promise((res) => setTimeout(res, 150));
  }
  throw new Error(`${label}: timed out (want seq>=${want}, last=${JSON.stringify(last)})`);
}

async function paintedWindow(p, pid, titleSub = '三维建模') {
  const info = await waitFor(() => p.evaluate(async (pid) => {
    const windows = await window.box.display.windows();
    const w = windows.find((win) => win.pid === pid && Boolean(win.title));
    if (!w) {
      const alive = (await window.box.processes()).some((proc) => proc.pid === pid);
      if (!alive) throw new Error(`modeling (pid ${pid}) quit before painting; windows=${JSON.stringify(windows)}`);
      return { titles: windows.map((win) => win.title), colors: 0 };
    }
    const png = await window.box.display.screenshot({ window: w.id });
    if (!png?.length) return { window: w, colors: 0 };
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(120, 120);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 120, 120);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, 120, 120);
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
    return { window: w, colors: colors.size };
  }, pid), (pic) => pic.colors > 8 && pic.window?.title?.includes(titleSub), `3D Modeling paints window matching ${titleSub}`, 120000, 200);
  if (!info.window.decorated) throw new Error(`3D Modeling drew its own title bar: ${JSON.stringify(info.window)}`);
  return info.window;
}

async function assertIdleZeroSwaps(p, gpu, assert) {
  const swaps = () => gpu.evaluate(() => self.h5boxGpu.swaps);
  let last = await swaps();
  let stableSince = performance.now();
  await waitFor(async () => {
    const cur = await swaps();
    if (cur !== last) {
      last = cur;
      stableSince = performance.now();
    }
    return performance.now() - stableSince >= 1000;
  }, Boolean, '3D Modeling GPU swaps settle for 1 s', 25000, 200);
  const beforeIdle = await swaps();
  await p.waitForTimeout(3000);
  assert.equal((await swaps()) - beforeIdle, 0, '3D Modeling must not swap frames for 3 s while idle');
}

async function startWithStderr(p, args, extraEnv = {}) {
  await p.evaluate(([args, env]) => {
    const dec = new TextDecoder();
    const rec = (window.modelingExec = { stderr: '', stdout: '', done: null });
    window.box.exec(['/usr/bin/modeling', ...args], {
      env,
      onStdout: (b) => { rec.stdout += dec.decode(b, { stream: true }); },
      onStderr: (b) => { rec.stderr += dec.decode(b, { stream: true }); },
    }).then(
      (r) => { rec.done = r; },
      (e) => { rec.done = { error: String(e) }; },
    );
  }, [args, { ...MODELING_ENV, ...extraEnv }]);
  const pid = await waitFor(
    () => p.evaluate(async () => {
      const rec = window.modelingExec;
      if (rec?.done) throw new Error(`modeling exited early: ${JSON.stringify(rec)}`);
      const proc = (await window.box.processes()).find((pr) => pr.comm === 'modeling' || pr.argv?.[0]?.endsWith('/modeling'));
      return proc?.pid ?? null;
    }),
    Boolean,
    'modeling process starts',
    30000,
    100,
  );
  return pid;
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('modeling.wasm')) return skip('3D Modeling', 'demo/apps needs modeling.wasm');
  assert.ok(have('modeling.desktop'), 'the 3D Modeling program package includes modeling.desktop');
  assert.ok(have('modeling.svg'), 'the 3D Modeling program package includes modeling.svg');

  const image = `demo/e2e-modeling-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs: ['busybox', MODELING, MODELING_CLI] });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let extraFirefox;
  let webgpuChromium;

  const withPage = async (browser, frame, run) => {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' });
    try {
      const p = await context.newPage();
      await p.goto(pages.pageAt());
      await p.evaluate(startEgui, { image, frameUrl: frame ? frameUrl : null });
      try {
        await run(p);
      } finally {
        await p.evaluate(() => window.box.shutdown());
      }
    } finally {
      await context.close();
    }
  };

  try {
    const gl = await hasWorkerGl(page);
    let browser = page.context().browser();
    if (!gl && browserName === 'firefox') {
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
    } else if (!gl) {
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint 3D Modeling');
      await step('3D Modeling without worker WebGL 2 exits cleanly with a GPU error', () =>
        withPage(browser, false, async (p) => {
          const r = await runModeling(p, []);
          const out = r.stdout + r.stderr;
          assert.equal(r.timedOut, false, out);
          assert.equal(r.signal, null, out);
          assert.equal(r.exitCode, NO_MODELING_GPU_EXIT, out);
          assert.match(out, MODELING_FELL_BACK_GL);
          assert.match(out, NO_MODELING_GPU_EGL);
          assert.match(out, NO_MODELING_GPU_FINAL);
          assert.doesNotMatch(out, NO_MODELING_PANIC);
        }));
      return;
    }

    // Chromium runs on WebGPU (SwiftShader Vulkan switches, as in 99-display-webgpu.mjs / 99-display-egui.mjs);
    // Firefox runs on WebGL 2 (GLES fallback via h5box-wgpu).
    if (browserName === 'chromium') webgpuChromium = await chromium.launch({ args: WEBGPU_SWITCHES });
    const targetBrowser = webgpuChromium ?? browser;
    const isWebGpu = browserName === 'chromium';
    const backendLabel = isWebGpu ? 'WebGPU' : 'WebGL 2';

    await step(`3D Modeling launches via display.launch on ${browserName} (${backendLabel}) in Chinese, proves GPU backend, edits & saves via ctl, opens STEP via portal, handles unavailable portal, and stays idle 3 s`, () =>
      withPage(targetBrowser, false, async (p) => {
        await p.evaluate(() => {
          window.modelingPortals = [];
          window.box.onPortal((info) => window.modelingPortals.push(info));
        });

        // Build a parametric sample part (.sc) and a STEP file inside the box before launching GUI.
        const made = await runModeling(p, ['exec', '--save', SAMPLE_SC_PATH, 'solid.box', '{"length":40,"width":25,"height":15}']);
        assert.equal(made.exitCode, 0, JSON.stringify(made));
        const madeStep = await runModeling(p, ['run', SAMPLE_SC_PATH, '--out', SAMPLE_PORTAL_STEP_PATH, '--quiet']);
        assert.equal(madeStep.exitCode, 0, JSON.stringify(madeStep));

        // Verify desktop entry localization and launch via display.launch('modeling.desktop', ...).
        const launched = await p.evaluate(async ([samplePath, env]) => {
          const apps = await window.box.display.apps({ lang: 'zh-CN' });
          const entry = apps.find((a) => a.id === 'modeling.desktop');
          if (!entry) throw new Error(`modeling.desktop not registered: ${JSON.stringify(apps.map((a) => a.id))}`);
          const pid = await window.box.display.launch('modeling.desktop', { files: [samplePath], env: { LANG: env.LANG } });
          return { name: entry.name, pid };
        }, [SAMPLE_SC_PATH, MODELING_ENV]);
        assert.equal(launched.name, '三维建模');

        const w = await paintedWindow(p, launched.pid, 'modeling-sample — 三维建模');
        assert.equal(w.appId, 'modeling', JSON.stringify(w));
        assert.doesNotMatch(w.title, /SolidCraft/i, JSON.stringify(w));

        // Control socket appears under $XDG_RUNTIME_DIR/modeling/control-<pid>.sock with zero TCP ports.
        const sock = `/run/user/0/modeling/control-${w.pid}.sock`;
        await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, '3D Modeling control socket', 30000);
        const net = await p.evaluate(async () => {
          const read = async (f) => (await window.box.exists(f)) ? new TextDecoder().decode(await window.box.readFile(f)).trim().split('\n').slice(1).filter(Boolean) : [];
          return { portals: window.modelingPortals, tcp: await read('/proc/net/tcp'), tcp6: await read('/proc/net/tcp6') };
        });
        assert.deepEqual(net.portals, [], 'onPortal must not fire for Unix control socket');
        assert.deepEqual(net.tcp, [], '/proc/net/tcp must stay empty');
        assert.deepEqual(net.tcp6, [], '/proc/net/tcp6 must stay empty');

        // Wait until the sample part finishes loading and GPU viewport renders triangles; verify ACTUAL backend (WebGPU vs GL).
        const inspected = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const res = JSON.parse(r.stdout).result;
          return res && res.file_busy === false && res.viewport && res.draw?.triangles > 0 ? res : null;
        }, Boolean, '3D Modeling finishes loading sample part on GPU', 60000, 200);
        assert.equal(inspected.renderer, 'gpu', JSON.stringify(inspected));

        const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'the GPU worker', 15000);
        if (isWebGpu) {
          assert.match(inspected.adapter ?? '', /^BrowserWebGpu\b/, `Chromium must run on WebGPU, got adapter=${inspected.adapter}`);
          assert.equal(await gpu.evaluate(() => Boolean(self.h5boxWebGpu)), true, 'GPU worker must load gpu.webgpu.js on Chromium WebGPU');
        } else {
          assert.match(inspected.adapter ?? '', /^Gl\b/, `Firefox must run on GLES/WebGL 2, got adapter=${inspected.adapter}`);
        }

        // Verify ctl --list, branding in ui.help, painted Chinese widgets via ui.inspect query, and browser tree rows.
        const listed = await runCtl(p, ['--list']);
        assert.equal(listed.exitCode, 0, JSON.stringify(listed));
        assert.ok(listed.stdout.includes(String(w.pid)), listed.stdout);

        const help = await runCtl(p, ['--pid', String(w.pid), 'ui.help']);
        assert.equal(help.exitCode, 0, JSON.stringify(help));
        const diag = JSON.parse(help.stdout).result?.diagnostics ?? '';
        assert.match(diag, /^3D Modeling \d+\.\d+\.\d+/);

        const hasBodies = (r) => Array.isArray(r.matches) && r.matches.length === 2 && r.matches[0] === '实体' && r.matches[1] === '实体1' && r.count === 2;
        const hasOrigin = (r) => Array.isArray(r.matches) && r.matches.length === 1 && r.matches[0] === '原点' && r.count === 1;
        const qBodies = await inspectPaintedText(p, w.pid, '实体', hasBodies, 'ui.inspect collects fresh painted Chinese label 实体');
        assert.ok(qBodies.seq >= 1, JSON.stringify(qBodies));
        assert.deepEqual(qBodies.matches, ['实体', '实体1'], JSON.stringify(qBodies));
        assert.equal(qBodies.count, 2, JSON.stringify(qBodies));
        const qOrigin = await inspectPaintedText(p, w.pid, '原点', (r) => r.seq > qBodies.seq && hasOrigin(r), 'ui.inspect collects fresh painted Chinese label 原点');
        assert.ok(qOrigin.seq > qBodies.seq, JSON.stringify(qOrigin));
        assert.deepEqual(qOrigin.matches, ['原点'], JSON.stringify(qOrigin));
        assert.equal(qOrigin.count, 1, JSON.stringify(qOrigin));

        // Secondary viewport close + reopen with same ViewportId: ui.inspect must keep advancing seq (no stale done_key hang).
        if (isWebGpu) {
          const openedView = await runCtl(p, ['--pid', String(w.pid), 'tab.view.open', '{"kind":"model"}']);
          assert.equal(openedView.exitCode, 0, JSON.stringify(openedView));
          const viewId = JSON.parse(openedView.stdout).result?.id;
          assert.ok(typeof viewId === 'number', openedView.stdout);
          const popped = await runCtl(p, ['--pid', String(w.pid), 'tab.view.move_to_window', JSON.stringify({ view: viewId })]);
          assert.equal(popped.exitCode, 0, JSON.stringify(popped));
          const popWinId = JSON.parse(popped.stdout).result?.window;
          assert.ok(typeof popWinId === 'number' && popWinId > 0, popped.stdout);
          await waitFor(
            async () => (await p.evaluate(() => window.box.display.windows())).filter((win) => win.pid === w.pid).length >= 2,
            Boolean,
            'pop-out view window opens as second Wayland window',
            15000,
            150,
          );
          const qTwo1 = await inspectPaintedText(p, w.pid, '实体', (r) => r.seq > qOrigin.seq && hasBodies(r), 'ui.inspect with 2 live viewports');
          assert.ok(qTwo1.seq > qOrigin.seq, JSON.stringify(qTwo1));
          const closedPop = await runCtl(p, ['--pid', String(w.pid), 'tab.window.close', JSON.stringify({ window: popWinId })]);
          assert.equal(closedPop.exitCode, 0, JSON.stringify(closedPop));
          const rootAfterClose = await waitFor(async () => {
            const mine = (await p.evaluate(() => window.box.display.windows())).filter((win) => win.pid === w.pid);
            return mine.length === 1 ? mine[0] : null;
          }, Boolean, 'pop-out view window closes back to 1 window', 15000, 150);
          await new Promise((r) => setTimeout(r, 200));
          // Click Undo on the bottom-centered toast (offset y = -64, height ~38) to restore the exact same WindowId/ViewportId.
          let restoredPop = false;
          const toastY = rootAfterClose.y + rootAfterClose.height - 84;
          for (const dx of [80, 60, 100, 40, 120]) {
            await p.mouse.click(rootAfterClose.x + Math.round(rootAfterClose.width / 2) + dx, toastY);
            await new Promise((r) => setTimeout(r, 180));
            const listR = await runCtl(p, ['--pid', String(w.pid), 'tab.window.list', '{}']);
            const listWins = listR.exitCode === 0 ? JSON.parse(listR.stdout).result?.windows ?? [] : [];
            if (listWins.some((win) => win.id === popWinId)) {
              restoredPop = true;
              break;
            }
          }
          assert.ok(restoredPop, 'Undo toast restores closed pop-out view window with same WindowId');
          await waitFor(
            async () => (await p.evaluate(() => window.box.display.windows())).filter((win) => win.pid === w.pid).length >= 2,
            Boolean,
            'reopened pop-out view window appears as second Wayland window',
            15000,
            150,
          );
          // Re-query with after_seq: 0 (reproduces the stale done_key hang if close did not clear it) and via inspectPaintedText.
          const qReopenInit = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"实体","after_seq":0}']);
          assert.equal(qReopenInit.exitCode, 0, JSON.stringify(qReopenInit));
          const rReopenInit = JSON.parse(qReopenInit.stdout).result;
          const wantReopen = Math.max(rReopenInit?.pending_seq ?? 1, 1);
          const qReopenAfter0 = await waitFor(async () => {
            const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"实体","after_seq":0}']);
            if (r.exitCode !== 0) return null;
            const res = JSON.parse(r.stdout).result;
            return res && typeof res.seq === 'number' && res.seq >= wantReopen && hasBodies(res) ? res : null;
          }, Boolean, 'ui.inspect with after_seq: 0 advances after reopening same ViewportId', 15000, 150);
          assert.ok(qReopenAfter0.seq >= wantReopen, JSON.stringify(qReopenAfter0));
          const qReopenFresh = await inspectPaintedText(
            p, w.pid, '实体',
            (r) => r.seq > qReopenAfter0.seq && hasBodies(r),
            'ui.inspect collects fresh frame after reopening same ViewportId',
          );
          assert.ok(qReopenFresh.seq > qReopenAfter0.seq, JSON.stringify(qReopenFresh));
          // Clean up pop-out window and extra view before subsequent checks.
          const finalClosePop = await runCtl(p, ['--pid', String(w.pid), 'tab.window.close', JSON.stringify({ window: popWinId })]);
          assert.equal(finalClosePop.exitCode, 0, JSON.stringify(finalClosePop));
          await waitFor(
            async () => (await p.evaluate(() => window.box.display.windows())).filter((win) => win.pid === w.pid).length === 1,
            Boolean,
            'pop-out view window closed after B1 check',
            15000,
            150,
          );
          const closeExtraView = await runCtl(p, ['--pid', String(w.pid), 'tab.view.close', JSON.stringify({ id: viewId })]);
          assert.equal(closeExtraView.exitCode, 0, JSON.stringify(closeExtraView));
        }

        // ui.browser returns untranslated internal keys (e.g. Origin, Bodies); check only that browser rows are drawn.
        const browserTree = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.browser']);
          if (r.exitCode !== 0) return null;
          const rows = JSON.parse(r.stdout).result?.rows ?? [];
          return rows.length > 0 ? rows : null;
        }, Boolean, '3D Modeling browser rows drawn', 20000, 150);
        const labels = browserTree.map((r) => r.label).join(' | ');
        assert.match(labels, /Origin/, `expected Origin row in browser tree, got: ${labels}`);
        assert.match(labels, /Bodies/, `expected Bodies row in browser tree, got: ${labels}`);

        // Exact body count 1 -> 2 after solid.cylinder, then save and verify with modeling-cli eval.
        const docBefore = await runCtl(p, ['--pid', String(w.pid), 'document.inspect']);
        assert.equal(docBefore.exitCode, 0, JSON.stringify(docBefore));
        assert.equal(JSON.parse(docBefore.stdout).result?.bodies?.length, 1, docBefore.stdout);

        const added = await runCtl(p, ['--pid', String(w.pid), 'solid.cylinder', '{"radius":6,"height":20}']);
        assert.equal(added.exitCode, 0, JSON.stringify(added));
        const docAfter = await runCtl(p, ['--pid', String(w.pid), 'document.inspect']);
        assert.equal(docAfter.exitCode, 0, JSON.stringify(docAfter));
        assert.equal(JSON.parse(docAfter.stdout).result?.bodies?.length, 2, docAfter.stdout);

        const saved = await runCtl(p, ['--pid', String(w.pid), 'file.save_as', JSON.stringify({ path: SAMPLE_SAVED_SC_PATH })]);
        assert.equal(saved.exitCode, 0, JSON.stringify(saved));
        const evalSaved = await runModeling(p, ['eval', SAMPLE_SAVED_SC_PATH]);
        assert.equal(evalSaved.exitCode, 0, JSON.stringify(evalSaved));
        assert.equal(JSON.parse(evalSaved.stdout).bodies?.length, 2, evalSaved.stdout);

        // engine.script runs a JSON command batch inside the live window.
        const scripted = await runCtl(p, ['--pid', String(w.pid), 'engine.script', JSON.stringify({
          commands: [{ command: 'parameters.add', params: { name: 'script_w', expression: '12 mm' } }],
        })]);
        assert.equal(scripted.exitCode, 0, JSON.stringify(scripted));
        assert.equal(JSON.parse(scripted.stdout).ok, true, scripted.stdout);

        // CPU raytracing (raytrace-cpu) produces a real PNG on both WebGPU (Chromium) and WebGL 2 (Firefox).
        const rayStarted = await runCtl(p, ['--pid', String(w.pid), 'render.start', JSON.stringify({
          integrator: 'raytrace',
          settings: { width: 64, height: 64 },
          raytrace: { primary_samples: 1, environment: { color: [0.4, 0.5, 0.6], intensity: 1.0 } },
        })]);
        assert.equal(rayStarted.exitCode, 0, JSON.stringify(rayStarted));
        const rayJob = JSON.parse(rayStarted.stdout).result?.job;
        assert.ok(rayJob, rayStarted.stdout);
        const rayDone = await waitFor(async () => {
          const st = await runCtl(p, ['--pid', String(w.pid), 'render.status', JSON.stringify({ job: rayJob })]);
          if (st.exitCode !== 0) return null;
          const res = JSON.parse(st.stdout).result;
          const phase = res?.progress?.phase;
          if (phase === 'failed' || phase === 'cancelled') throw new Error(`CPU raytrace ${phase}: ${st.stdout}`);
          return phase === 'completed' ? res : null;
        }, Boolean, 'CPU raytrace job completes', 45000, 250);
        assert.equal(rayDone.resolved?.executor, 'cpu-raytrace', JSON.stringify(rayDone));
        const rayOut = '/tmp/modeling-raytrace.png';
        const rayExp = await runCtl(p, ['--pid', String(w.pid), 'render.export', JSON.stringify({ job: rayJob, path: rayOut, format: 'png' })]);
        assert.equal(rayExp.exitCode, 0, JSON.stringify(rayExp));
        const rayPng = await p.evaluate(async (f) => Array.from(await window.box.readFile(f)), rayOut);
        assert.deepEqual(rayPng.slice(0, 8), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        assert.equal(rayPng.length, rayDone.frame?.png_bytes, `CPU raytrace PNG length mismatch (${rayPng.length} vs ${rayDone.frame?.png_bytes})`);
        assert.ok(rayPng.length > 200, `CPU raytrace PNG too small (${rayPng.length} B)`);

        // Portal file chooser: Ctrl+O returns SAMPLE_PORTAL_STEP_PATH, app actually opens it, and title shows its filename.
        await p.evaluate((stepPath) => {
          window.modelingFileAsks = [];
          window.stopModelingFileAsk = window.box.display.onFileAsk((ask) => {
            window.modelingFileAsks.push(ask);
            return { paths: [stepPath] };
          });
        }, SAMPLE_PORTAL_STEP_PATH);
        await p.evaluate(async (id) => {
          await window.box.display.update(id, { focused: true });
          await window.box.display.input([
            { type: 'key', key: 'ControlLeft', pressed: true },
            { type: 'key', key: 'KeyO', pressed: true },
            { type: 'key', key: 'KeyO', pressed: false },
            { type: 'key', key: 'ControlLeft', pressed: false },
          ]);
        }, w.id);
        const ask = await waitFor(
          () => p.evaluate(() => window.modelingFileAsks[0] ?? null),
          Boolean,
          'Ctrl+O opens portal file chooser',
          20000,
          100,
        );
        await p.evaluate(() => window.stopModelingFileAsk?.());
        assert.equal(ask.kind, 'open', JSON.stringify(ask));
        const filterText = JSON.stringify(ask.filters ?? []);
        assert.match(filterText, /step/i, filterText);
        assert.match(filterText, /\.sc\b|"\*\.sc"/i, filterText);

        // STEP import shows the Import Options dialog with the portal-chosen filename; confirm it with Enter.
        await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect', '{"query":"modeling-portal-step.step"}']);
          if (r.exitCode !== 0) return false;
          return (JSON.parse(r.stdout).result?.count ?? 0) > 0;
        }, Boolean, 'STEP import options dialog shows modeling-portal-step.step', 20000, 150);
        await p.evaluate(async (id) => {
          await window.box.display.update(id, { focused: true });
          await window.box.display.input([
            { type: 'key', key: 'Enter', pressed: true },
            { type: 'key', key: 'Enter', pressed: false },
          ]);
        }, w.id);

        // Verify the opened STEP file actually loaded with the exact full window title and geometry intact.
        const stepTitle = await waitFor(
          () => p.evaluate(async (pid) => (await window.box.display.windows()).find((win) => win.pid === pid)?.title ?? '', w.pid),
          (t) => t === 'modeling-portal-step * — 三维建模',
          'opened STEP updates exact full window title',
          30000,
          150,
        );
        assert.equal(stepTitle, 'modeling-portal-step * — 三维建模', `unexpected STEP window title: ${JSON.stringify(stepTitle)}`);
        const stepDoc = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const ui = JSON.parse(r.stdout).result;
          if (ui?.file_busy !== false) return null;
          const d = await runCtl(p, ['--pid', String(w.pid), 'document.inspect']);
          return d.exitCode === 0 ? JSON.parse(d.stdout).result : null;
        }, (d) => d && d.bodies?.length === 1, 'opened STEP file finishes loading', 30000, 150);
        assert.equal(stepDoc.bodies.length, 1, JSON.stringify(stepDoc));

        // Portal unavailable (Response 2 when handler unregisters without answering):
        // first prove Ctrl+O actually triggers file_picker_busy === true, then unregister handler (portal replies 2)
        // and confirm file_picker_busy returns to false without hanging.
        await p.evaluate(() => {
          window.modelingPendingAsk = null;
          window.stopPendingAsk = window.box.display.onFileAsk((ask) => {
            window.modelingPendingAsk = ask;
            return new Promise(() => {}); // held until stopPendingAsk() unregisters -> Response 2
          });
        });
        await p.evaluate(async (id) => {
          await window.box.display.update(id, { focused: true });
          await window.box.display.input([
            { type: 'key', key: 'ControlLeft', pressed: true },
            { type: 'key', key: 'KeyO', pressed: true },
            { type: 'key', key: 'KeyO', pressed: false },
            { type: 'key', key: 'ControlLeft', pressed: false },
          ]);
        }, w.id);
        await waitFor(() => p.evaluate(() => Boolean(window.modelingPendingAsk)), Boolean, 'second Ctrl+O reaches portal', 20000, 100);
        const busyDuringAsk = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const res = JSON.parse(r.stdout).result;
          return res?.file_picker_busy === true ? res : null;
        }, Boolean, 'file_picker_busy becomes true while portal request is pending', 15000, 100);
        assert.equal(busyDuringAsk.file_picker_busy, true, JSON.stringify(busyDuringAsk));
        await p.evaluate(() => window.stopPendingAsk?.());
        await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return false;
          const res = JSON.parse(r.stdout).result;
          return res?.file_busy === false && res?.file_picker_busy === false && res?.file_dialog_open === false;
        }, Boolean, 'portal Response 2 settles as cancel without hanging', 15000, 150);
        const aliveAfterNoHandler = await runCtl(p, ['--pid', String(w.pid), 'document.inspect']);
        assert.equal(aliveAfterNoHandler.exitCode, 0, JSON.stringify(aliveAfterNoHandler));

        // Verify zero GPU swaps for 3 s once idle.
        await assertIdleZeroSwaps(p, gpu, assert);

        // Clean quit removes process and control socket.
        const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit', '{"force":true,"ask":false}']);
        assert.equal(quit.exitCode, 0, JSON.stringify(quit));
        await waitFor(() => p.evaluate(async ([pid, sock]) => {
          const alive = (await window.box.processes()).some((proc) => proc.pid === pid);
          const hasSock = await window.box.exists(sock);
          return { alive, hasSock };
        }, [w.pid, sock]), (s) => !s.alive && !s.hasSock, '3D Modeling exits and removes control socket', 30000, 150);

        // Launch directly with stderr capture & broken DBUS_SESSION_BUS_ADDRESS:
        // proves exact stderr backend line (WebGPU vs GL fallback) AND that missing D-Bus never hangs on Ctrl+O.
        const pid2 = await startWithStderr(p, [SAMPLE_SC_PATH], { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/no-such-bus.sock' });
        const w2 = await paintedWindow(p, pid2, '三维建模');
        const sock2 = `/run/user/0/modeling/control-${pid2}.sock`;
        await waitFor(() => p.evaluate((s) => window.box.exists(s), sock2), Boolean, 'second modeling control socket', 30000);
        await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(pid2), 'ui.inspect']);
          if (r.exitCode !== 0) return false;
          const res = JSON.parse(r.stdout).result;
          return res?.file_busy === false && res?.draw?.triangles > 0;
        }, Boolean, 'second modeling finishes opening sample part', 60000, 200);
        const stderr2 = await p.evaluate(() => window.modelingExec.stderr);
        if (isWebGpu) {
          assert.match(stderr2, MODELING_ON_WEBGPU, `expected WebGPU stderr line, got: ${stderr2}`);
        } else {
          assert.match(stderr2, MODELING_FELL_BACK_GL, `expected GL fallback stderr line, got: ${stderr2}`);
        }
        const stderrLenBeforeCtrlO = await p.evaluate(() => window.modelingExec.stderr.length);
        await p.evaluate(async (id) => {
          await window.box.display.update(id, { focused: true });
          await window.box.display.input([
            { type: 'key', key: 'ControlLeft', pressed: true },
            { type: 'key', key: 'KeyO', pressed: true },
            { type: 'key', key: 'KeyO', pressed: false },
            { type: 'key', key: 'ControlLeft', pressed: false },
          ]);
        }, w2.id);
        const noBusStderr = await waitFor(
          () => p.evaluate((off) => window.modelingExec.stderr.slice(off), stderrLenBeforeCtrlO),
          (s) => /portal file chooser unavailable/i.test(s),
          'no-D-Bus Ctrl+O logs portal file chooser unavailable to stderr',
          15000,
          100,
        );
        assert.match(noBusStderr, /portal file chooser unavailable/i, noBusStderr);
        await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(pid2), 'ui.inspect']);
          if (r.exitCode !== 0) return false;
          const res = JSON.parse(r.stdout).result;
          return res?.file_busy === false && res?.file_picker_busy === false && res?.file_dialog_open === false;
        }, Boolean, 'missing D-Bus picker settles as cancel without hanging', 15000, 150);
        const quit2 = await runCtl(p, ['--pid', String(pid2), 'app.quit', '{"force":true,"ask":false}']);
        assert.equal(quit2.exitCode, 0, JSON.stringify(quit2));
        await waitFor(() => p.evaluate((p2) => window.modelingExec.done !== null, pid2), Boolean, 'second modeling exits cleanly', 30000, 150);
      }));

    // Cross-origin frame mode round on BOTH Chromium (WebGPU) and Firefox (GLES/WebGL 2, via direct window.box embedder API as in 99-display-egui.mjs).
    await step(`3D Modeling paints on ${backendLabel} in cross-origin frame mode (${browserName}), verifies backend and Chinese UI`, () =>
      withPage(targetBrowser, true, async (p) => {
        const made = await runModeling(p, ['exec', '--save', SAMPLE_SC_PATH, 'solid.box', '{"length":30,"width":20,"height":12}']);
        assert.equal(made.exitCode, 0, JSON.stringify(made));
        const pid = await startWithStderr(p, [SAMPLE_SC_PATH]);
        const w = await paintedWindow(p, pid, '三维建模');
        assert.equal(w.appId, 'modeling', JSON.stringify(w));
        const sock = `/run/user/0/modeling/control-${pid}.sock`;
        await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'frame modeling control socket', 30000);

        await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const res = JSON.parse(r.stdout).result;
          return res && res.file_busy === false && res.draw?.triangles > 0 ? res : null;
        }, Boolean, `frame modeling finishes loading and drawing on ${backendLabel}`, 60000, 200);
        const frameHasBodies = (r) => Array.isArray(r.matches) && r.matches.length === 2 && r.matches[0] === '实体' && r.matches[1] === '实体1';
        const inspected = await inspectPaintedText(p, pid, '实体', frameHasBodies, `frame modeling collects fresh Chinese UI on ${backendLabel}`);
        assert.ok(inspected.seq >= 1, JSON.stringify(inspected));
        assert.deepEqual(inspected.matches, ['实体', '实体1'], JSON.stringify(inspected));
        const stderr = await p.evaluate(() => window.modelingExec.stderr);
        if (isWebGpu) {
          assert.match(inspected.adapter ?? '', /^BrowserWebGpu\b/, JSON.stringify(inspected));
          assert.match(stderr, MODELING_ON_WEBGPU, stderr);
          const frameDoc = p.frames().find((f) => f.url().startsWith(frameUrl));
          assert.ok(frameDoc, 'cross-origin frame document must exist');
        } else {
          assert.match(inspected.adapter ?? '', /^Gl\b/, JSON.stringify(inspected));
          assert.match(stderr, MODELING_FELL_BACK_GL, stderr);
        }

        const frameBodies = await runCtl(p, ['--pid', String(pid), 'document.inspect']);
        assert.equal(frameBodies.exitCode, 0, JSON.stringify(frameBodies));
        assert.equal(JSON.parse(frameBodies.stdout).result?.bodies?.length, 1, frameBodies.stdout);

        const quit = await runCtl(p, ['--pid', String(pid), 'app.quit', '{"force":true,"ask":false}']);
        assert.equal(quit.exitCode, 0, JSON.stringify(quit));
        await waitFor(() => p.evaluate(() => window.modelingExec.done !== null), Boolean, 'frame modeling exits', 30000, 150);
      }));
  } finally {
    await webgpuChromium?.close();
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
