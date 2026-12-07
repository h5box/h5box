#!/usr/bin/env node
// CADCraft 0.21.0 GPU probe benchmark in h5box (Chromium WebGPU, Chromium GLES, Firefox GLES, WebKit).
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
const imagePath = flag('--image', '/work/out/cadcraft.h5img');
const shotsDir = flag('--shots', '/shots');
const outPath = flag('--out', '/work/out/cc-bench.json');
const mode = flag('--mode', 'all'); // all | diag | bench | webkit
const dxfPath = flag('--dxf', '/tmp/apartment.dxf');

fs.mkdirSync(shotsDir, { recursive: true });

async function readControlToken(page, port) {
  const res = await page.evaluate(async (p) => {
    const r = await window.box.exec([
      '/bin/sh',
      '-c',
      `for d in "$XDG_RUNTIME_DIR" /run/user/0 /tmp /tmp/.cache; do f="$d/cadcraft-control-${p}.token"; [ -f "$f" ] && cat "$f" && exit 0; done; exit 1`,
    ]);
    return r;
  }, port);
  if (res.exitCode !== 0) return null;
  const tok = res.stdout.trim();
  return tok.length >= 32 ? tok : null;
}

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

async function runSingle(server, kind, { round, saveShots, extraEnv = {}, shotTag = '' }) {
  const launched = await launchTarget(repoRoot, kind);
  const record = {
    kind,
    round,
    ok: false,
    error: null,
    firstFrameMs: null,
    readyMs: null,
    inspectOpen: null,
    zoomPan: null,
    layoutStencil: null,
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
    const env = {
      HOME: '/tmp',
      XDG_CONFIG_HOME: '/tmp/cfg',
      XDG_DATA_HOME: '/tmp/data',
      XDG_CACHE_HOME: '/tmp/cache',
      ...extraEnv,
    };
    const argv = [
      '/usr/bin/cadcraft',
      '--new-window',
      '--control',
      String(port),
      dxfPath,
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
            await page.screenshot({ path: path.join(shotsDir, `cadcraft-webkit.png`) });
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
          throw new Error(`cadcraft exited before gpu worker: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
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
          throw new Error(`cadcraft exited before first swap: ${JSON.stringify(exited)} stderr=${se.slice(-1500)}`);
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
      'CADCraft window',
      45000,
      50,
    );
    pid = win.pid;
    tracker = startUsageTracker(page, () => pid, 250);

    const token = await waitFor(
      () => readControlToken(page, port),
      Boolean,
      'control token file',
      30000,
      200,
    );

    let inspectOpen = null;
    let lastCtlErr = null;
    await waitFor(
      async () => {
        try {
          const [r] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);
          if (!r?.ok) {
            lastCtlErr = `reply not ok: ${JSON.stringify(r)}`;
            return null;
          }
          inspectOpen = r.result;
          const prims = inspectOpen?.perf?.prims ?? 0;
          const building = Boolean(inspectOpen?.perf?.building);
          const renderer = inspectOpen?.perf?.renderer ?? null;
          lastCtlErr = `prims=${prims} building=${building} renderer=${renderer}`;
          if (prims > 0 && !building) return inspectOpen;
          return null;
        } catch (e) {
          lastCtlErr = String(e);
          return null;
        }
      },
      Boolean,
      'drawing display list ready',
      45000,
      300,
    ).catch(async (e) => {
      if (saveShots) {
        try {
          await page.screenshot({ path: path.join(shotsDir, `cadcraft-${kind}-diag.png`) });
        } catch {}
      }
      throw new Error(`${e.message} | lastCtl=${lastCtlErr}`);
    });

    record.readyMs = Math.round((performance.timeOrigin + performance.now() - started) * 10) / 10;
    record.inspectOpen = {
      perf: inspectOpen.perf,
      view: inspectOpen.view,
      canvasRect: inspectOpen.canvasRect,
      session: inspectOpen.session,
    };

    await page.waitForTimeout(600);
    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `cadcraft-${kind}${shotTag}-open.png`) });
    }

    // Determine canvas center from ui.inspect
    const cr = inspectOpen.canvasRect ?? [100, 120, 900, 560];
    const cx = Math.round(cr[0] + cr[2] / 2);
    const cy = Math.round(cr[1] + cr[3] / 2);

    // Phase 1: Interactive Zoom (plain wheel) & Pan (middle-button drag) in Model space
    await page.mouse.move(cx, cy);
    await page.waitForTimeout(200);

    const a = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    // Zoom in and out with plain wheel
    for (let i = 0; i < 16; i++) {
      await page.mouse.wheel(0, i < 8 ? -120 : 120);
      await page.waitForTimeout(45);
    }
    // Zoom in moderately
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, -120);
      await page.waitForTimeout(40);
    }
    // Middle-button pan in an ellipse
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 48; i++) {
      const ang = (i / 48) * Math.PI * 2;
      const x = Math.round(cx + Math.cos(ang) * 160);
      const y = Math.round(cy + Math.sin(ang) * 100);
      await page.mouse.move(x, y);
      await page.waitForTimeout(40);
    }
    await page.mouse.up({ button: 'middle' });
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

    // Phase 2: Paper Space Layout + Polygonal Clipped Viewport (exercises Stencil8 ClipPipelines!)
    const layoutStart = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    const layReplies = await ctlCall(page, port, token, [
      {
        method: 'engine.execute',
        params: {
          command: 'layout.set',
          params: { name: 'Layout1' },
        },
      },
      {
        method: 'engine.execute',
        params: {
          command: 'mview.polygonal',
          params: {
            layout: 'Layout1',
            points: [
              [35, 30],
              [195, 25],
              [245, 110],
              [135, 180],
              [30, 130],
            ],
          },
        },
      },
      {
        method: 'engine.execute',
        params: {
          command: 'zoom',
          params: { mode: 'extents' },
        },
      },
    ]);
    await page.waitForTimeout(800);
    // Pan gently in Paper Space to exercise Stencil8 ClipPipelines over multiple frames
    await page.mouse.move(cx, cy);
    await page.mouse.down({ button: 'middle' });
    for (let i = 0; i < 20; i++) {
      const ang = (i / 20) * Math.PI * 2;
      await page.mouse.move(Math.round(cx + Math.cos(ang) * 80), Math.round(cy + Math.sin(ang) * 50));
      await page.waitForTimeout(45);
    }
    await page.mouse.up({ button: 'middle' });
    await page.waitForTimeout(500);
    const layoutEnd = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    const [inspLay] = await ctlCall(page, port, token, [{ method: 'ui.inspect', params: {} }]);

    const layFrames = layoutEnd.swaps - layoutStart.swaps;
    const layElapsed = layoutEnd.now - layoutStart.now;
    record.layoutStencil = {
      replies: layReplies.map((r) => ({ ok: Boolean(r?.ok), error: r?.error ?? null, result: r?.result ?? null })),
      perf: inspLay?.result?.perf ?? null,
      frames: layFrames,
      elapsedMs: Math.round(layElapsed * 10) / 10,
      frameIntervalMs: layFrames > 0 ? Math.round((layElapsed / layFrames) * 100) / 100 : null,
      cpuMsPerFrame: layFrames > 0 && layoutStart.cpu != null && layoutEnd.cpu != null ? Math.round(((layoutEnd.cpu - layoutStart.cpu) / layFrames) * 100) / 100 : null,
      gpuBusyMsPerFrame: layFrames > 0 ? Math.round(((layoutEnd.busy - layoutStart.busy) / layFrames) * 1000) / 1000 : null,
      commandsPerFrame: layFrames > 0 ? Math.round((layoutEnd.commands - layoutStart.commands) / layFrames) : null,
    };

    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `cadcraft-${kind}${shotTag}-layout.png`) });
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
  if (mode === 'stencil0') {
    for (const kind of ['chromium-gles', 'firefox-gles']) {
      console.log(`=== stencil0 ${kind} ===`);
      const r = await runSingle(server, kind, { round: 0, saveShots: true, extraEnv: { CADCRAFT_STENCIL: '0' }, shotTag: '-stencil0' });
      console.log(JSON.stringify({ kind, ok: r.ok, firstFrameMs: r.firstFrameMs, perf: r.inspectOpen?.perf, zoomPan: r.zoomPan, layoutStencil: r.layoutStencil, error: r.error }));
      results.push(r);
    }
  }
  if (mode === 'diag') {
    for (const kind of ['chromium-webgpu', 'chromium-gles', 'firefox-gles']) {
      console.log(`=== diag ${kind} ===`);
      const r = await runSingle(server, kind, { round: 0, saveShots: true });
      console.log(JSON.stringify({ kind, ok: r.ok, firstFrameMs: r.firstFrameMs, perf: r.inspectOpen?.perf, layoutReplies: r.layoutStencil?.replies, error: r.error, stderr: r.stderr }));
      results.push(r);
    }
  }
  if (mode === 'all' || mode === 'bench') {
    const order1 = ['chromium-webgpu', 'chromium-gles', 'firefox-gles'];
    const order2 = [...order1].reverse();
    for (const [roundIdx, order] of [order1, order2].entries()) {
      for (const kind of order) {
        const extraEnv = kind === 'chromium-webgpu' ? {} : { CADCRAFT_STENCIL: '0' };
        console.log(`=== bench round ${roundIdx + 1}: ${kind} (stencil=${kind === 'chromium-webgpu' ? 'on' : 'off'}) ===`);
        const r = await runSingle(server, kind, { round: roundIdx + 1, saveShots: roundIdx === 0, extraEnv });
        r.stencilEnv = kind === 'chromium-webgpu' ? 'default(8)' : 'CADCRAFT_STENCIL=0';
        console.log(
          JSON.stringify({
            kind,
            round: roundIdx + 1,
            stencilEnv: r.stencilEnv,
            ok: r.ok,
            firstFrameMs: r.firstFrameMs,
            readyMs: r.readyMs,
            renderer: r.inspectOpen?.perf?.renderer,
            prims: r.inspectOpen?.perf?.prims,
            zoomPan: r.zoomPan,
            layoutStencil: r.layoutStencil
              ? {
                  repliesOk: r.layoutStencil.replies.map((x) => x.ok),
                  frameIntervalMs: r.layoutStencil.frameIntervalMs,
                  gpuBusyMsPerFrame: r.layoutStencil.gpuBusyMsPerFrame,
                  commandsPerFrame: r.layoutStencil.commandsPerFrame,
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
    console.log(JSON.stringify({ kind: 'webkit', ok: r.ok, exitCode: r.exitCode, stderrTail: r.stderr.slice(-400), error: r.error }));
    results.push(r);
  }
} finally {
  await server.close();
}

fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
console.log(`WROTE ${outPath}`);
