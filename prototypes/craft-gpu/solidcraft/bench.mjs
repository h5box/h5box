#!/usr/bin/env node
// SolidCraft v0.57.0 GPU probe benchmark in h5box (Chromium WebGPU, Chromium GLES, Firefox GLES, WebKit).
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
const imagePath = flag('--image', '/work/out/solidcraft.h5img');
const shotsDir = flag('--shots', '/shots');
const outPath = flag('--out', '/work/out/sc-bench.json');
const mode = flag('--mode', 'all'); // all | diag | bench | webkit

fs.mkdirSync(shotsDir, { recursive: true });

async function ctlCall(page, port, token, requests) {
  const lines =
    requests
      .map((r, idx) => JSON.stringify({ id: idx + 1, token, ...r }))
      .join('\n') + '\n';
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
  return res.stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

async function runSingle(server, kind, { round, saveShots, extraEnv = {} }) {
  const launched = await launchTarget(repoRoot, kind);
  const record = {
    kind,
    round,
    ok: false,
    error: null,
    firstFrameMs: null,
    pipelinesReadyMs: null,
    gpuProbeLine: null,
    inspectOpen: null,
    orbit: null,
    paramChange: null,
    peakMemBytes: 0,
    peakBoxMemBytes: 0,
    peakThreads: 0,
    stderr: '',
    consoleErrors: [],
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
      SOLIDCRAFT_CONTROL_TOKEN: token,
      ...extraEnv,
    };
    const argv = [
      '/usr/bin/solidcraft',
      '--new-instance',
      '--sample',
      '--control',
      String(port),
    ];

    const started = await page.evaluate(([a, e]) => window.startApp(a, e), [argv, env]);

    if (kind === 'webkit') {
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
            await page.screenshot({ path: path.join(shotsDir, `solidcraft-webkit.png`) });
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
          throw new Error(`solidcraft exited before gpu worker: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
        }
        return page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? null;
      },
      Boolean,
      'gpu.worker.js',
      60000,
      20,
    );
    const firstSwap = await waitFor(
      async () => {
        const exited = await page.evaluate(() => window.probeRun.result);
        if (exited) {
          const se = await page.evaluate(() => window.probeRun.stderr);
          throw new Error(`solidcraft exited before first swap: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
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
      90000,
      20,
    );
    const activeGpuWorker = page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? gpuWorker;
    record.firstFrameMs = Math.round((firstSwap.now - started) * 10) / 10;

    const win = await waitFor(
      () => page.evaluate(async () => (await window.box.display.windows())[0] ?? null),
      Boolean,
      'SolidCraft window',
      60000,
      50,
    );
    pid = win.pid;
    tracker = startUsageTracker(page, () => pid, 250);

    // Wait for viewport pipelines ready (solidcraft-gpu-probe: line) AND control server + sample part ready
    let inspectOpen = null;
    let lastCtlErr = null;
    await waitFor(
      async () => {
        const exited = await page.evaluate(() => window.probeRun.result);
        if (exited) {
          const se = await page.evaluate(() => window.probeRun.stderr);
          throw new Error(`solidcraft exited during startup: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
        }
        const se = await page.evaluate(() => window.probeRun.stderr);
        const probeLine = se
          .split('\n')
          .find((l) => l.includes('solidcraft-gpu-probe:'));
        if (!probeLine) {
          lastCtlErr = `waiting solidcraft-gpu-probe (stderr ${se.length} B)`;
          return null;
        }
        record.gpuProbeLine = probeLine.trim();
        try {
          const [rUi, rDoc] = await ctlCall(page, port, token, [
            { method: 'ui.inspect', params: {} },
            { method: 'document.inspect', params: {} },
          ]);
          if (!rUi?.ok || !rDoc?.ok) {
            lastCtlErr = `ctl not ok: ui=${JSON.stringify(rUi)?.slice(0, 120)} doc=${JSON.stringify(rDoc)?.slice(0, 120)}`;
            return null;
          }
          const bodies = rDoc.result?.bodies?.length ?? 0;
          lastCtlErr = `bodies=${bodies}`;
          if (bodies > 0) {
            inspectOpen = { ui: rUi.result, doc: rDoc.result };
            return inspectOpen;
          }
          return null;
        } catch (e) {
          lastCtlErr = String(e);
          return null;
        }
      },
      Boolean,
      'SolidCraft viewport pipelines & sample part ready',
      120000,
      400,
    ).catch(async (e) => {
      if (saveShots) {
        try {
          await page.screenshot({ path: path.join(shotsDir, `solidcraft-${kind}-diag.png`) });
        } catch {}
      }
      throw new Error(`${e.message} | lastCtl=${lastCtlErr}`);
    });

    record.pipelinesReadyMs = Math.round((performance.timeOrigin + performance.now() - started) * 10) / 10;
    record.inspectOpen = {
      viewport: inspectOpen.ui?.viewport ?? inspectOpen.ui?.viewportRect ?? null,
      camera: inspectOpen.ui?.camera ?? null,
      bodies: inspectOpen.doc?.bodies?.length ?? null,
      parameters: inspectOpen.doc?.parameters ?? null,
    };

    // Wait a moment for the shaded 3D model to paint, then take initial screenshot
    await page.waitForTimeout(1000);
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `solidcraft-${kind}-open.png`) });
    }

    // Determine viewport center
    const vr = inspectOpen.ui?.viewportRect ?? inspectOpen.ui?.viewport ?? [240, 140, 820, 560];
    const cx = Array.isArray(vr) && vr.length === 4 ? Math.round(vr[0] + vr[2] / 2) : 640;
    const cy = Array.isArray(vr) && vr.length === 4 ? Math.round(vr[1] + vr[3] / 2) : 420;

    // Phase 1: Interactive 3D Orbit (Shift+Middle drag + continuous ArrowRight hold)
    // Click near corner of viewport so focus is on the 3D canvas (not browser tree)
    await page.mouse.move(cx + 120, cy - 80);
    await page.mouse.click(cx + 120, cy - 80);
    await page.waitForTimeout(250);

    const a = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    // Orbit with Shift+Middle drag
    await page.keyboard.down('Shift');
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 36; i++) {
      const ang = (i / 36) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(ang) * 150);
      const y = Math.round(cy + Math.sin(ang) * 90);
      await page.mouse.move(x, y);
      await page.waitForTimeout(45);
    }
    await page.mouse.up({ button: 'middle' });
    await page.keyboard.up('Shift');

    // Continuous smooth orbit via ArrowRight hold (guaranteed steady continuous frames)
    await page.keyboard.down('ArrowRight');
    await page.waitForTimeout(2400);
    await page.keyboard.up('ArrowRight');
    await page.waitForTimeout(300);
    const b = await sampleProcessAndGpu(page, activeGpuWorker, pid);

    const [rUiOrb] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);
    const orbFrames = b.swaps - a.swaps;
    const orbElapsed = b.now - a.now;
    record.orbit = {
      frames: orbFrames,
      elapsedMs: Math.round(orbElapsed * 10) / 10,
      frameIntervalMs: orbFrames > 0 ? Math.round((orbElapsed / orbFrames) * 100) / 100 : null,
      cpuMsPerFrame: orbFrames > 0 && a.cpu != null && b.cpu != null ? Math.round(((b.cpu - a.cpu) / orbFrames) * 100) / 100 : null,
      gpuBusyMsPerFrame: orbFrames > 0 ? Math.round(((b.busy - a.busy) / orbFrames) * 1000) / 1000 : null,
      gpuSpinMsPerFrame: orbFrames > 0 ? Math.round(((b.spin - a.spin) / orbFrames) * 1000) / 1000 : null,
      commandsPerFrame: orbFrames > 0 ? Math.round((b.commands - a.commands) / orbFrames) : null,
      bytesPerFrame: orbFrames > 0 ? Math.round((b.bytes - a.bytes) / orbFrames) : null,
      cameraAfter: rUiOrb?.result?.camera ?? null,
    };
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `solidcraft-${kind}-orbit.png`) });
    }

    // Phase 2: Change parameters (thickness 8->22 mm, width 80->115 mm) and wait for solidcore rebuild + redraw
    const beforeParam = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    const paramT0 = performance.now();
    const paramReplies = await ctlCall(page, port, token, [
      { method: 'engine.execute', params: { command: 'parameters.change', params: { name: 'thickness', expression: '22 mm' } } },
      { method: 'engine.execute', params: { command: 'parameters.change', params: { name: 'width', expression: '115 mm' } } },
      { method: 'ui.view', params: { view: 'fit', animate: false } },
      { method: 'document.inspect', params: {} },
    ]);
    const paramCmdMs = Math.round(performance.now() - paramT0);
    // Wait for at least one fresh swap after rebuild so the rebuilt solid is on screen
    await waitFor(
      async () => {
        const s = await sampleProcessAndGpu(page, activeGpuWorker, pid);
        return s.swaps > beforeParam.swaps;
      },
      Boolean,
      'frame after parameter rebuild',
      15000,
      50,
    ).catch(() => {});
    await page.waitForTimeout(800);
    const paramTotalMs = Math.round(performance.now() - paramT0);

    record.paramChange = {
      repliesOk: paramReplies.map((r) => Boolean(r?.ok)),
      errors: paramReplies.filter((r) => !r?.ok).map((r) => r?.error),
      cmdMs: paramCmdMs,
      totalMs: paramTotalMs,
      parametersAfter: paramReplies[3]?.result?.parameters ?? null,
      bodiesAfter: paramReplies[3]?.result?.bodies?.length ?? null,
    };
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `solidcraft-${kind}-param.png`) });
    }

    try {
      await ctlCall(page, port, token, [{ method: 'app.quit', params: {} }]);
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
      const r = await runSingle(server, kind, { round: 0, saveShots: true });
      console.log(JSON.stringify({ kind, ok: r.ok, firstFrameMs: r.firstFrameMs, pipelinesReadyMs: r.pipelinesReadyMs, gpuProbeLine: r.gpuProbeLine, orbit: r.orbit, paramChange: r.paramChange, error: r.error, stderrTail: r.stderr.slice(-1000) }));
      results.push(r);
    }
  }
  if (mode === 'all' || mode === 'bench') {
    const order1 = ['chromium-webgpu', 'chromium-gles', 'firefox-gles'];
    const order2 = [...order1].reverse();
    for (const [roundIdx, order] of [order1, order2].entries()) {
      for (const kind of order) {
        console.log(`=== bench round ${roundIdx + 1}: ${kind} ===`);
        const r = await runSingle(server, kind, { round: roundIdx + 1, saveShots: roundIdx === 0 });
        console.log(
          JSON.stringify({
            kind,
            round: roundIdx + 1,
            ok: r.ok,
            firstFrameMs: r.firstFrameMs,
            pipelinesReadyMs: r.pipelinesReadyMs,
            gpuProbeLine: r.gpuProbeLine,
            orbit: r.orbit,
            paramChange: r.paramChange
              ? {
                  repliesOk: r.paramChange.repliesOk,
                  cmdMs: r.paramChange.cmdMs,
                  totalMs: r.paramChange.totalMs,
                  bodiesAfter: r.paramChange.bodiesAfter,
                }
              : null,
            peakMemMB: Math.round(r.peakMemBytes / 1048576),
            peakThreads: r.peakThreads,
            stderrLen: r.stderr.length,
            error: r.error,
          }),
        );
        results.push(r);
      }
    }
  }
  if (mode === 'all' || mode === 'webkit') {
    console.log('=== webkit ===');
    const r = await runSingle(server, 'webkit', { round: 1, saveShots: true });
    console.log(JSON.stringify({ kind: 'webkit', ok: r.ok, exitCode: r.exitCode, stderrTail: r.stderr.slice(-500), error: r.error }));
    results.push(r);
  }
} finally {
  await server.close();
}

fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
console.log(`WROTE ${outPath}`);
