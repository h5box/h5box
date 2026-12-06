#!/usr/bin/env node
// PhotoCraft GPU probe benchmark in h5box (Chromium WebGPU, Chromium GLES, Firefox GLES, WebKit).
import fs from 'node:fs';
import path from 'node:path';
import {
  bootBoxInPage,
  launchTarget,
  sampleProcessAndGpu,
  serveProbe,
  startUsageTracker,
  waitFor,
} from '../probe-harness.mjs';

const args = process.argv.slice(2);
const flag = (k, def = null) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : def;
};

const repoRoot = flag('--repo', '/repo');
const imagePath = flag('--image', '/work/out/photocraft.h5img');
const shotsDir = flag('--shots', '/shots');
const outPath = flag('--out', '/work/out/pc-bench.json');
const mode = flag('--mode', 'all'); // all | default-check | bench | webkit
const photoPath = flag('--photo', '/tmp/great-wave.jpg');

fs.mkdirSync(shotsDir, { recursive: true });

async function ctlCall(page, port, token, requests) {
  const lines = [
    JSON.stringify({ id: 0, method: 'auth', params: { token } }),
    ...requests.map((r, idx) => JSON.stringify({ id: idx + 1, ...r })),
  ].join('\n') + '\n';
  const res = await page.evaluate(
    async ([p, stdin]) => {
      const r = await window.box.exec(['/usr/bin/ctl', String(p)], { stdin });
      return r;
    },
    [port, lines],
  );
  if (res.exitCode !== 0) {
    throw new Error(`ctl failed (exit ${res.exitCode}): ${res.stderr}`);
  }
  const replies = res.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return replies.slice(1); // skip auth reply
}

async function runSingle(server, kind, { forceGpu, round, saveShots }) {
  const launched = await launchTarget(repoRoot, kind);
  const record = {
    kind,
    forceGpu,
    round,
    ok: false,
    error: null,
    firstFrameMs: null,
    compositorReadyMs: null,
    zoomPan: null,
    effects: null,
    cameraRaw: null,
    peakMemBytes: 0,
    peakBoxMemBytes: 0,
    peakThreads: 0,
    gpuInfo: null,
    renderPathOpen: null,
    renderPathEffects: null,
    stderr: '',
    exitCode: null,
  };
  let tracker = null;
  let pid = null;
  let context = null;
  let page = null;
  try {
    context = await launched.browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
    });
    page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));

    await page.goto(server.pageUrl);
    await bootBoxInPage(page, { width: 1280, height: 800 });

    const port = 19876;
    const token = '0123456789abcdef'.repeat(4);
    const env = {
      HOME: '/tmp',
      XDG_CONFIG_HOME: '/tmp/cfg',
      XDG_DATA_HOME: '/tmp/data',
      XDG_CACHE_HOME: '/tmp/cache',
      PHOTOCRAFT_SKIP_LIB_CHECK: '1',
      ...(forceGpu ? { PHOTOCRAFT_FORCE_GPU: '1' } : {}),
    };
    const argv = [
      '/usr/bin/photocraft',
      '--new-instance',
      '--control',
      String(port),
      '--control-token',
      token,
      photoPath,
    ];

    const started = await page.evaluate(([a, e]) => window.startApp(a, e), [argv, env]);

    if (kind === 'webkit') {
      // For WebKit: only check if it starts, opens a window, or exits cleanly with error.
      const end = performance.now() + 25000;
      while (performance.now() < end) {
        const st = await page.evaluate(async () => ({
          result: window.probeRun.result,
          stderr: window.probeRun.stderr,
          stdout: window.probeRun.stdout,
          windows: await window.box.display.windows(),
        }));
        record.stderr = st.stderr;
        if (st.result) {
          record.exitCode = st.result.exitCode ?? st.result.error ?? null;
          break;
        }
        if (st.windows.length > 0) {
          record.ok = true;
          await page.waitForTimeout(1500);
          if (saveShots) {
            await page.screenshot({ path: path.join(shotsDir, `photocraft-webkit.png`) });
          }
          break;
        }
        await page.waitForTimeout(300);
      }
      record.consoleErrors = consoleErrors;
      try {
        await page.evaluate(() => window.box.shutdown());
      } catch {}
      await context.close();
      return record;
    }

    const gpuWorker = await waitFor(
      async () => {
        const exited = await page.evaluate(() => window.probeRun.result);
        if (exited) {
          const se = await page.evaluate(() => window.probeRun.stderr);
          throw new Error(`photocraft exited before gpu worker: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
        }
        return page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? null;
      },
      Boolean,
      'gpu.worker.js',
      45000,
      20,
    );
    const firstSwap = await waitFor(
      async () => {
        const exited = await page.evaluate(() => window.probeRun.result);
        if (exited) {
          const se = await page.evaluate(() => window.probeRun.stderr);
          throw new Error(`photocraft exited before first swap: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
        }
        const curWorker = page.workers().find((w) => w.url().includes('gpu.worker.js'));
        if (!curWorker) return { swaps: 0, now: 0 };
        try {
          return await curWorker.evaluate(() => ({ ...self.h5boxGpu, now: performance.timeOrigin + performance.now() }));
        } catch {
          return { swaps: 0, now: 0 };
        }
      },
      (v) => v.swaps > 0,
      'first GPU swap',
      60000,
      20,
    );
    const activeGpuWorker = page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? gpuWorker;
    record.firstFrameMs = Math.round((firstSwap.now - started) * 10) / 10;

    const win = await waitFor(
      () => page.evaluate(async () => (await window.box.display.windows())[0] ?? null),
      Boolean,
      'PhotoCraft window',
      45000,
      50,
    );
    pid = win.pid;
    tracker = startUsageTracker(page, () => pid, 250);

    // Wait for control server + document loaded + compositor ready (or failed/cpu)
    let inspectOpen = null;
    let lastCtlErr = null;
    const ctlTimeout = mode === 'diag' ? 20000 : 90000;
    try {
      await waitFor(
        async () => {
          try {
            const [r] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);
            if (!r?.ok) {
              lastCtlErr = `reply not ok: ${JSON.stringify(r)}`;
              return null;
            }
            inspectOpen = r.result;
            const docLoaded = Boolean(inspectOpen?.document);
            const rpKind = inspectOpen?.perf?.renderPath?.current?.kind ?? null;
            const se = await page.evaluate(() => window.probeRun.stderr);
            const compDone = !forceGpu || se.includes('photocraft-gpu-probe: compositor=');
            lastCtlErr = `docLoaded=${docLoaded} rpKind=${rpKind} compDone=${compDone}`;
            if (docLoaded && compDone && rpKind !== 'compositorBuilding') return inspectOpen;
            return null;
          } catch (e) {
            lastCtlErr = String(e);
            return null;
          }
        },
        Boolean,
        'document loaded and compositor settled',
        ctlTimeout,
        400,
      );
    } catch (e) {
      if (saveShots) {
        try {
          await page.screenshot({ path: path.join(shotsDir, `photocraft-${kind}-diag.png`) });
        } catch {}
      }
      throw new Error(`${e.message} | lastCtl=${lastCtlErr}`);
    }
    record.compositorReadyMs = Math.round((performance.timeOrigin + performance.now() - started) * 10) / 10;
    record.gpuInfo = inspectOpen?.perf?.timings?.gpu_info ?? inspectOpen?.perf?.timings?.gpuInfo ?? inspectOpen?.perf?.timings ?? null;
    record.renderPathOpen = inspectOpen?.perf?.renderPath ?? null;

    // Wait a moment for the rendered image to settle, then take initial open screenshot
    await page.waitForTimeout(800);
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `photocraft-${kind}${forceGpu ? '' : '-default'}-open.png`) });
    }

    if (!forceGpu) {
      // For default-check mode, we just want startup/default GPU fallback state.
      record.ok = true;
      record.stderr = await page.evaluate(() => window.probeRun.stderr);
      const usage = tracker.stop();
      record.peakMemBytes = usage.peakMem;
      record.peakBoxMemBytes = usage.peakBoxMem;
      record.peakThreads = usage.peakThreads;
      try {
        await ctlCall(page, port, token, [{ method: 'app.quit', params: {} }]);
      } catch {}
      await page.evaluate(() => window.box.shutdown());
      await context.close();
      return record;
    }

    // Phase 1: Interactive Zoom & Pan on the 10 MP photo (canvas + GPU compositor redraw)
    const cx = 640;
    const cy = 420;
    await page.mouse.move(cx, cy);
    await page.mouse.click(cx, cy);
    await page.waitForTimeout(300);

    const a = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    // Zoom in & out with Ctrl+wheel and pan with Space+drag over ~4.5 seconds
    await page.keyboard.down('Control');
    for (let i = 0; i < 16; i++) {
      await page.mouse.wheel(0, i < 8 ? -120 : 120);
      await page.waitForTimeout(45);
    }
    await page.keyboard.up('Control');
    // Zoom in slightly so panning shifts pixels across the 10 MP image
    await page.keyboard.down('Control');
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(40);
    }
    await page.keyboard.up('Control');
    // Space+drag pan around
    await page.keyboard.down('Space');
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 0; i < 48; i++) {
      const ang = (i / 48) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(ang) * 180);
      const y = Math.round(cy + Math.sin(ang) * 120);
      await page.mouse.move(x, y);
      await page.waitForTimeout(40);
    }
    await page.mouse.up();
    await page.keyboard.up('Space');
    await page.waitForTimeout(300);
    const b = await sampleProcessAndGpu(page, activeGpuWorker, pid);

    const zpFrames = b.swaps - a.swaps;
    const zpElapsed = b.now - a.now;
    record.zoomPan = {
      frames: zpFrames,
      elapsedMs: Math.round(zpElapsed * 10) / 10,
      frameIntervalMs: zpFrames > 0 ? Math.round((zpElapsed / zpFrames) * 100) / 100 : null,
      cpuMsPerFrame: zpFrames > 0 && a.cpu != null && b.cpu != null ? Math.round(((b.cpu - a.cpu) / zpFrames) * 100) / 100 : null,
      gpuBusyMsPerFrame: zpFrames > 0 ? Math.round(((b.busy - a.busy) / zpFrames) * 1000) / 1000 : null,
      gpuSpinMsPerFrame: zpFrames > 0 ? Math.round(((b.spin - a.spin) / zpFrames) * 1000) / 1000 : null,
      commandsPerFrame: zpFrames > 0 ? Math.round((b.commands - a.commands) / zpFrames) : null,
      bytesPerFrame: zpFrames > 0 ? Math.round((b.bytes - a.bytes) / zpFrames) : null,
    };

    // Phase 2: Apply 3 GPU-computed effects (2 Adjustment layers + 1 Layer Effect on a pixel layer)
    const fxStart = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    const fxReplies = await ctlCall(page, port, token, [
      { method: 'engine.execute', params: { command: 'layer.newAdjustmentLayer.hueSaturation', params: { hue: 28, saturation: 35 } } },
      { method: 'engine.execute', params: { command: 'layer.newAdjustmentLayer.levels', params: { inBlack: 15, inWhite: 235, gamma: 1.2 } } },
      { method: 'engine.execute', params: { command: 'layer.newAdjustmentLayer.colorBalance', params: { midtones: [25, -8, 18] } } },
      // Add a small foreground rectangle layer with Drop Shadow + Outer Glow to exercise effect_maps (R32F/R16F)
      { method: 'engine.execute', params: { command: 'layer.new.layer', params: { name: 'FxBadge' } } },
      { method: 'engine.execute', params: { command: 'select.all', params: {} } },
      { method: 'engine.execute', params: { command: 'select.modify.contract', params: { by: 600 } } },
      { method: 'engine.execute', params: { command: 'edit.fill', params: { color: '#e85d04' } } },
      { method: 'engine.execute', params: { command: 'select.deselect', params: {} } },
      { method: 'engine.execute', params: { command: 'layer.layerStyle.dropShadow', params: { opacity: 80, distance: 32, size: 48 } } },
      { method: 'engine.execute', params: { command: 'layer.layerStyle.outerGlow', params: { opacity: 75, size: 40, color: '#00b4d8' } } },
    ]);
    // Pan with all 3 adjustments + layer effects active so GPU compositor + effect_maps run interactively
    await page.waitForTimeout(800);
    await page.keyboard.down('Space');
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 0; i < 20; i++) {
      const ang = (i / 20) * Math.PI * 2;
      await page.mouse.move(Math.round(cx + Math.cos(ang) * 140), Math.round(cy + Math.sin(ang) * 90));
      await page.waitForTimeout(45);
    }
    await page.mouse.up();
    await page.keyboard.up('Space');
    await page.waitForTimeout(600);
    const fxEnd = await sampleProcessAndGpu(page, activeGpuWorker, pid);

    const [inspFx] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);
    record.renderPathEffects = inspFx?.result?.perf?.renderPath ?? null;
    record.timingsEffects = inspFx?.result?.perf?.timings ?? null;
    const fxFrames = fxEnd.swaps - fxStart.swaps;
    const fxElapsed = fxEnd.now - fxStart.now;
    record.effects = {
      repliesOk: fxReplies.map((r) => Boolean(r?.ok)),
      errors: fxReplies.filter((r) => !r?.ok).map((r) => r?.error),
      frames: fxFrames,
      elapsedMs: Math.round(fxElapsed * 10) / 10,
      frameIntervalMs: fxFrames > 0 ? Math.round((fxElapsed / fxFrames) * 100) / 100 : null,
      cpuMsPerFrame: fxFrames > 0 && fxStart.cpu != null && fxEnd.cpu != null ? Math.round(((fxEnd.cpu - fxStart.cpu) / fxFrames) * 100) / 100 : null,
      gpuBusyMsPerFrame: fxFrames > 0 ? Math.round(((fxEnd.busy - fxStart.busy) / fxFrames) * 1000) / 1000 : null,
      commandsPerFrame: fxFrames > 0 ? Math.round((fxEnd.commands - fxStart.commands) / fxFrames) : null,
    };
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `photocraft-${kind}-effects.png`) });
    }

    // Phase 3: Open Camera Raw Filter on the background layer (exercises 23-pass CameraRawDevelop GPU pipeline + readback)
    const layersRes = await ctlCall(page, port, token, [
      { method: 'engine.execute', params: { command: 'layer.list', params: { flat: true } } },
    ]);
    const bgLayer = layersRes[0]?.result?.layers?.find((l) => l.kind === 'Background' || l.name === 'Background');
    if (bgLayer) {
      await ctlCall(page, port, token, [
        { method: 'engine.execute', params: { command: 'layer.select', params: { layer: bgLayer.id } } },
      ]);
    }
    const crT0 = performance.now();
    const crOpen = await ctlCall(page, port, token, [
      {
        method: 'ui.menu.invoke',
        params: {
          id: 'filter.cameraRaw',
          params: { ui: { set: { exposure: 0.65, contrast: 28, clarity: 35, vibrance: 35, highlights: -25, shadows: 30 } } },
        },
      },
    ]);
    // Wait for Camera Raw pipeline build + preview develop to finish
    await page.waitForTimeout(3000);
    // Trigger one more slider update after pipeline is warm so we definitely hit the GPU develop path
    const crUpdate = await ctlCall(page, port, token, [
      {
        method: 'ui.menu.invoke',
        params: {
          id: 'filter.cameraRaw',
          params: { ui: { set: { exposure: 0.85, clarity: 45 } } },
        },
      },
    ]);
    await page.waitForTimeout(1500);
    const [inspCr] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);
    record.cameraRaw = {
      openOk: Boolean(crOpen[0]?.ok),
      openError: crOpen[0]?.ok ? null : crOpen[0]?.error,
      updateOk: Boolean(crUpdate[0]?.ok),
      elapsedMs: Math.round(performance.now() - crT0),
      state: inspCr?.result?.cameraRaw ?? null,
    };
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `photocraft-${kind}-cameraraw.png`) });
    }

    // Close dialog and quit cleanly
    try {
      await ctlCall(page, port, token, [
        { method: 'ui.menu.invoke', params: { id: 'filter.cameraRaw', params: { ui: { cancel: true } } } },
        { method: 'app.quit', params: {} },
      ]);
    } catch {}
    await page.waitForTimeout(400);

    const usage = tracker.stop();
    record.peakMemBytes = usage.peakMem;
    record.peakBoxMemBytes = usage.peakBoxMem;
    record.peakThreads = usage.peakThreads;
    record.stderr = await page.evaluate(() => window.probeRun.stderr);
    record.consoleErrors = consoleErrors;
    record.ok = true;

    await page.evaluate(() => window.box.shutdown());
    await context.close();
  } catch (e) {
    if (tracker) {
      const usage = tracker.stop();
      record.peakMemBytes = usage.peakMem;
      record.peakBoxMemBytes = usage.peakBoxMem;
      record.peakThreads = usage.peakThreads;
    }
    if (page) {
      try {
        record.stderr = await page.evaluate(() => window.probeRun?.stderr ?? '');
      } catch {}
    }
    record.error = String(e?.stack ?? e);
    if (context) {
      try {
        await page?.evaluate(() => window.box?.shutdown());
      } catch {}
      try {
        await context.close();
      } catch {}
    }
  } finally {
    await launched.close();
  }
  return record;
}

const server = await serveProbe(repoRoot, imagePath);
const results = [];
try {
  if (mode === 'diag') {
    for (const kind of ['chromium-webgpu', 'chromium-gles', 'firefox-gles']) {
      console.log(`=== diag ${kind} ===`);
      const r = await runSingle(server, kind, { forceGpu: true, round: 0, saveShots: true });
      console.log(JSON.stringify({ kind, ok: r.ok, firstFrameMs: r.firstFrameMs, peakMemMB: Math.round(r.peakMemBytes / 1048576), peakThreads: r.peakThreads, error: r.error, stderr: r.stderr }));
      results.push(r);
    }
  }
  if (mode === 'all' || mode === 'default-check') {
    for (const kind of ['chromium-webgpu', 'chromium-gles']) {
      console.log(`=== default-check ${kind} ===`);
      const r = await runSingle(server, kind, { forceGpu: false, round: 0, saveShots: true });
      console.log(JSON.stringify({ kind, forceGpu: false, ok: r.ok, firstFrameMs: r.firstFrameMs, renderPath: r.renderPathOpen?.current, error: r.error }));
      results.push(r);
    }
  }
  if (mode === 'all' || mode === 'bench') {
    const order1 = ['chromium-webgpu', 'chromium-gles', 'firefox-gles'];
    const order2 = [...order1].reverse();
    for (const [roundIdx, order] of [order1, order2].entries()) {
      for (const kind of order) {
        console.log(`=== bench round ${roundIdx + 1}: ${kind} ===`);
        const r = await runSingle(server, kind, { forceGpu: true, round: roundIdx + 1, saveShots: roundIdx === 0 });
        console.log(
          JSON.stringify({
            kind,
            round: roundIdx + 1,
            ok: r.ok,
            firstFrameMs: r.firstFrameMs,
            compositorReadyMs: r.compositorReadyMs,
            zoomPan: r.zoomPan,
            effects: r.effects,
            cameraRaw: r.cameraRaw ? { openOk: r.cameraRaw.openOk, elapsedMs: r.cameraRaw.elapsedMs } : null,
            renderPathOpen: r.renderPathOpen?.current,
            renderPathEffects: r.renderPathEffects?.current,
            peakMemMB: Math.round(r.peakMemBytes / 1048576),
            peakThreads: r.peakThreads,
            error: r.error,
          }),
        );
        results.push(r);
      }
    }
  }
  if (mode === 'all' || mode === 'webkit') {
    console.log('=== webkit ===');
    const r = await runSingle(server, 'webkit', { forceGpu: true, round: 1, saveShots: true });
    console.log(JSON.stringify({ kind: 'webkit', ok: r.ok, exitCode: r.exitCode, stderrTail: r.stderr.slice(-400), error: r.error }));
    results.push(r);
  }
} finally {
  await server.close();
}

fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
console.log(`WROTE ${outPath}`);
