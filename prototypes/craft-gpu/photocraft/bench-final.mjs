#!/usr/bin/env node
// PhotoCraft 0.23.1 in-box dual-backend benchmark, 10 MP & 24 MP memory study,
// scoped-thread-cap CLI benchmark (PNG encode / PSD save / Gaussian blur),
// Camera Raw WebGPU vs WebGL 2 MAD/PSNR check, and in-box Chinese screenshots.
// Follows docs/webgpu.md ("怎样量的").
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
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

const defaultRepo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const repoRoot = flag('--repo', defaultRepo);
const outDir = flag('--out-dir', path.resolve('out'));
const imagePath = flag('--image', path.join(outDir, 'bench-photocraft.h5img'));
const samplesDir = flag('--samples', path.join(outDir, 'samples'));
const shotsDir = flag('--shots', path.join(outDir, 'box-shots'));
const outPath = flag('--out', path.join(outDir, 'bench-results.json'));
const mode = flag('--mode', 'full'); // full | memory-only | firefox-cameraraw

fs.mkdirSync(shotsDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal PNG RGBA decoder for MAD/PSNR comparison between WebGPU & WebGL 2 window captures.
function decodePngRgba(buf) {
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idat = [];
  for (let off = 8; off + 8 <= buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!bpp) throw new Error(`Unsupported PNG colorType=${colorType}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? recon[dst + x - bpp] : 0;
      const b = y > 0 ? recon[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dst - stride + x - bpp] : 0;
      const v = raw[src + x];
      recon[dst + x] =
        (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + b : f === 3 ? v + ((a + b) >> 1) : v + paeth(a, b, c)) & 0xff;
    }
  }
  return { width, height, bpp, data: recon };
}

function comparePngs(fileA, fileB) {
  const a = decodePngRgba(fs.readFileSync(fileA));
  const b = decodePngRgba(fs.readFileSync(fileB));
  if (a.width !== b.width || a.height !== b.height) {
    return { error: `dimension mismatch: ${a.width}x${a.height} vs ${b.width}x${b.height}` };
  }
  const regionStats = (x0, y0, x1, y1) => {
    let sumAbs = 0;
    let sumSq = 0;
    let maxDiff = 0;
    let le1 = 0;
    let le2 = 0;
    let pixels = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const ia = (y * a.width + x) * a.bpp;
        const ib = (y * b.width + x) * b.bpp;
        let pxMax = 0;
        for (let c = 0; c < 3; c++) {
          const d = Math.abs(a.data[ia + c] - b.data[ib + c]);
          sumAbs += d;
          sumSq += d * d;
          if (d > pxMax) pxMax = d;
          if (d > maxDiff) maxDiff = d;
        }
        if (pxMax <= 1) le1++;
        if (pxMax <= 2) le2++;
        pixels++;
      }
    }
    const ch = pixels * 3;
    const mad = sumAbs / ch;
    const mse = sumSq / ch;
    const psnr = mse === 0 ? Infinity : 10 * Math.log10((255 * 255) / mse);
    return {
      width: x1 - x0,
      height: y1 - y0,
      mad: Math.round(mad * 1000) / 1000,
      maxChannelDiff: maxDiff,
      pctLe1: Math.round((le1 / pixels) * 10000) / 100,
      pctLe2: Math.round((le2 / pixels) * 10000) / 100,
      psnrDb: Number.isFinite(psnr) ? Math.round(psnr * 100) / 100 : 'inf',
    };
  };
  return {
    fullWindow: regionStats(0, 0, a.width, a.height),
    canvasCenter: regionStats(
      Math.round(a.width * 0.12),
      Math.round(a.height * 0.16),
      Math.round(a.width * 0.68),
      Math.round(a.height * 0.88),
    ),
  };
}

async function ctl(page, pid, ctlArgs, timeoutMs = 45000) {
  const full = pid ? ['--pid', String(pid), ...ctlArgs] : ctlArgs;
  const r = await page.evaluate(
    ([a, t]) =>
      window.box.exec(['/usr/bin/photocraft', 'ctl', ...a], {
        env: { HOME: '/root', LANG: 'zh_CN.UTF-8' },
        timeoutMs: t,
      }),
    [full, timeoutMs],
  );
  if (r.exitCode !== 0) {
    throw new Error(`photocraft ctl ${full.join(' ')} failed (rc=${r.exitCode}): ${r.stdout} ${r.stderr}`);
  }
  return JSON.parse(r.stdout.trim());
}

async function bootDesktopPage(page, serverUrl, { width = 1280, height = 800 } = {}) {
  await page.goto(serverUrl);
  await page.evaluate(
    async ({ width, height }) => {
      const { boot } = await import('/dist/h5box.js');
      document.body.style.margin = '0';
      const container = document.createElement('div');
      container.id = 'screen';
      container.style.cssText = `position:fixed; left:0; top:0; width:${width}px; height:${height}px`;
      document.body.append(container);
      window.box = await boot({ rootfs: '/probe-rootfs.h5img' });
      await window.box.display.enable({ width, height });
      await window.box.createDirectory('/root/Documents', { recursive: true });
      await window.box.display.attach(container, { desktop: { lang: 'zh-CN' } });
    },
    { width, height },
  );
}

async function writeSample(page, hostFile, boxPath) {
  const b64 = fs.readFileSync(hostFile).toString('base64');
  await page.evaluate(
    async ([p, b64]) => {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      await window.box.writeFile(p, u8);
    },
    [boxPath, b64],
  );
}

async function runOne(server, kind, { forceGpu, round, saveShots, memoryOnly, camerarawOnly = false }) {
  const launched = await launchTarget(repoRoot, kind);
  const rec = {
    kind,
    forceGpu,
    round,
    memoryOnly,
    camerarawOnly,
    ok: false,
    error: null,
    firstFrameMs: null,
    open10MpMs: null,
    open24MpMs: null,
    gpuBackend: null,
    renderPath10Mp: null,
    renderPath24Mp: null,
    gpuInfo: null,
    peakMem10MpBytes: 0,
    peakBoxMem10MpBytes: 0,
    peakThreads10Mp: 0,
    peakMem24MpBytes: 0,
    peakBoxMem24MpBytes: 0,
    peakThreads24Mp: 0,
    zoomPan: null,
    cameraRaw: null,
    idle10sSwaps: null,
    consoleErrors: [],
  };

  let context = null;
  let page = null;
  try {
    context = await launched.browser.newContext({
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
    });
    page = await context.newPage();
    page.on('console', (m) => {
      if (m.type() === 'error') rec.consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => rec.consoleErrors.push(String(e)));

    await bootDesktopPage(page, server.pageUrl);
    await writeSample(page, path.join(samplesDir, 'great-wave.jpg'), '/tmp/great-wave.jpg');
    if (!camerarawOnly && fs.existsSync(path.join(samplesDir, 'photo-24mp.jpg'))) {
      await writeSample(page, path.join(samplesDir, 'photo-24mp.jpg'), '/tmp/photo-24mp.jpg');
    }

    // 1. Launch via desktop entry (icon launch path) and time to first GPU swap.
    const tLaunch = await page.evaluate(
      async ({ forceGpu }) => {
        const t0 = performance.timeOrigin + performance.now();
        const pid = await window.box.display.launch('photocraft.desktop', {
          env: {
            LANG: 'zh_CN.UTF-8',
            ...(forceGpu ? { PHOTOCRAFT_FORCE_GPU: '1' } : {}),
          },
        });
        return { t0, pid };
      },
      { forceGpu },
    );
    const pid = tLaunch.pid;

    const gpuWorker = await waitFor(
      () => page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? null,
      Boolean,
      'gpu.worker.js',
      45000,
      20,
    );
    const firstSwap = await waitFor(
      async () => {
        const w = page.workers().find((x) => x.url().includes('gpu.worker.js'));
        if (!w) return { swaps: 0, now: 0 };
        try {
          return await w.evaluate(() => ({ ...self.h5boxGpu, now: performance.timeOrigin + performance.now() }));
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
    rec.firstFrameMs = Math.round((firstSwap.now - tLaunch.t0) * 10) / 10;

    const win = await waitFor(
      () => page.evaluate(async (p) => (await window.box.display.windows()).find((w) => w.pid === p && w.kind !== 'picker') ?? null, pid),
      Boolean,
      'PhotoCraft window',
      30000,
      50,
    );
    const sockPath = `/run/user/0/photocraft/control-${pid}.sock`;
    await waitFor(() => page.evaluate((s) => window.box.exists(s), sockPath), Boolean, sockPath, 30000, 100);

    const initInsp = await ctl(page, pid, ['ui.inspect']);
    rec.gpuInfo = initInsp.result?.gpuInfo ?? initInsp.result?.perf?.timings?.gpu_info ?? null;
    rec.gpuBackend = kind === 'chromium-webgpu' ? 'webgpu' : 'gles';

    if (!forceGpu) {
      await ctl(page, pid, ['app.open', JSON.stringify({ path: '/tmp/great-wave.jpg' })]);
      await sleep(1000);
      const after = await ctl(page, pid, ['ui.inspect']);
      rec.renderPath10Mp = after.result?.perf?.renderPath ?? null;
      rec.gpuInfo = after.result?.gpuInfo ?? rec.gpuInfo;
      rec.ok = true;
      await ctl(page, pid, ['app.quit']).catch(() => {});
      await page.evaluate(() => window.box.shutdown());
      await context.close();
      return rec;
    }

    // 2. Open 10 MP image (`great-wave.jpg`) and track peak memory + threads
    const tracker10 = startUsageTracker(page, () => pid, 150);
    const tOpen10 = performance.now();
    await ctl(page, pid, ['app.open', JSON.stringify({ path: '/tmp/great-wave.jpg' })]);
    let insp10 = null;
    await waitFor(
      async () => {
        const r = await ctl(page, pid, ['ui.inspect']);
        insp10 = r.result;
        const rp = insp10?.perf?.renderPath?.current?.kind ?? null;
        if (insp10?.document && rp && rp !== 'compositorBuilding') return insp10;
        return null;
      },
      Boolean,
      '10 MP loaded and compositor ready',
      90000,
      400,
    );
    rec.open10MpMs = Math.round((performance.now() - tOpen10) * 10) / 10;
    rec.renderPath10Mp = insp10?.perf?.renderPath ?? null;
    rec.gpuInfo = insp10?.gpuInfo ?? rec.gpuInfo;
    await sleep(800);
    const u10 = tracker10.stop();
    const s10 = await sampleProcessAndGpu(page, activeGpuWorker, pid);
    rec.peakMem10MpBytes = Math.max(u10.peakMem, s10.memoryBytes);
    rec.peakBoxMem10MpBytes = Math.max(u10.peakBoxMem, s10.boxMemoryBytes);
    rec.peakThreads10Mp = Math.max(u10.peakThreads, s10.threads);

    if (saveShots) {
      await page.screenshot({ path: path.join(shotsDir, `box-${kind}-workspace.png`) });
      if (kind === 'chromium-webgpu') {
        const ab = await ctl(page, pid, ['ui.menu.invoke', '{"id":"help.about"}']);
        const did = ab.result?.dialog;
        await sleep(600);
        await page.screenshot({ path: path.join(shotsDir, `box-${kind}-about.png`) });
        if (did != null) await ctl(page, pid, ['ui.dialog.cancel', JSON.stringify({ dialog: did })]);
        await sleep(400);
      }
    }

    if (!memoryOnly && !camerarawOnly) {
      // 3. Zoom & Pan on 10 MP
      await page.evaluate((id) => window.box.display.update(id, { focused: true }), win.id);
      const cx = Math.round(win.x + win.width * 0.40);
      const cy = Math.round(win.y + win.height * 0.55);
      await page.mouse.move(cx, cy);
      await sleep(300);

      const a = await sampleProcessAndGpu(page, activeGpuWorker, pid);
      await page.keyboard.down('Control');
      for (let i = 0; i < 16; i++) {
        await page.mouse.wheel(0, i < 8 ? -120 : 120);
        await sleep(45);
      }
      for (let i = 0; i < 6; i++) {
        await page.mouse.wheel(0, -120);
        await sleep(40);
      }
      await page.keyboard.up('Control');

      await page.keyboard.down('Space');
      await page.mouse.move(cx, cy);
      await page.mouse.down();
      for (let i = 0; i < 40; i++) {
        const ang = (i / 40) * Math.PI * 2;
        await page.mouse.move(Math.round(cx + Math.cos(ang) * 140), Math.round(cy + Math.sin(ang) * 90));
        await sleep(40);
      }
      await page.mouse.up();
      await page.keyboard.up('Space');
      await sleep(300);
      const b = await sampleProcessAndGpu(page, activeGpuWorker, pid);

      const frames = b.swaps - a.swaps;
      const elapsed = b.now - a.now;
      const procCpu = a.cpu != null && b.cpu != null ? b.cpu - a.cpu : null;
      const gpuBusy = b.busy != null && a.busy != null ? b.busy - a.busy : null;
      const cmds = b.commands != null && a.commands != null ? b.commands - a.commands : null;
      const wakes = b.wakes != null && a.wakes != null ? b.wakes - a.wakes : null;
      rec.zoomPan = {
        frames,
        elapsedMs: Math.round(elapsed * 10) / 10,
        meanFrameIntervalMs: frames > 0 ? Math.round((elapsed / frames) * 10) / 10 : null,
        procCpuMs: procCpu,
        procCpuMsPerFrame: frames > 0 && procCpu != null ? Math.round((procCpu / frames) * 10) / 10 : null,
        gpuWorkerBusyMs: gpuBusy != null ? Math.round(gpuBusy * 10) / 10 : null,
        gpuWorkerBusyMsPerFrame: frames > 0 && gpuBusy != null ? Math.round((gpuBusy / frames) * 10) / 10 : null,
        gpuCommandsPerFrame: frames > 0 && cmds != null ? Math.round(cmds / frames) : null,
        gpuWakesPerFrame: frames > 0 && wakes != null ? Math.round((wakes / frames) * 10) / 10 : null,
      };
    }

    if (!memoryOnly) {
      // 4. Camera Raw GPU preview on Background layer
      const layersRes = await ctl(page, pid, ['layer.list', '{"flat":true}']);
      const bgLayer = layersRes.result?.layers?.find((l) => l.kind === 'Background' || l.name === 'Background') ?? layersRes.result?.layers?.[0];
      if (!bgLayer) throw new Error('Background layer missing');
      await ctl(page, pid, ['layer.select', JSON.stringify({ layer: bgLayer.id })]);
      const tCr = performance.now();
      await ctl(page, pid, ['ui.menu.invoke', '{"id":"filter.cameraRaw"}']);
      await ctl(page, pid, [
        'ui.menu.invoke',
        JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure: 0.6, contrast: 25, shadows: 30, vibrance: 20 } } } }),
      ]);
      let crState = null;
      await waitFor(
        async () => {
          const r = await ctl(page, pid, ['ui.inspect']);
          crState = r.result?.cameraRaw ?? null;
          return crState?.developBackend === 'gpu' ? crState : null;
        },
        Boolean,
        `Camera Raw GPU develop in ${kind}`,
        60000,
        800,
      );
      await ctl(page, pid, [
        'ui.menu.invoke',
        JSON.stringify({ id: 'filter.cameraRaw', params: { ui: { set: { exposure: 0.6, contrast: 25, shadows: 30, vibrance: 20 } } } }),
      ]);
      await sleep(900);
      const crFinal = (await ctl(page, pid, ['ui.inspect'])).result?.cameraRaw ?? crState;
      const crMs = Math.round((performance.now() - tCr) * 10) / 10;
      rec.cameraRaw = {
        invokeMs: crMs,
        developBackend: crFinal?.developBackend ?? null,
        developMs: crFinal?.developMs ?? null,
        detailError: crFinal?.detailError ?? null,
      };
      if (saveShots) {
        await page.screenshot({ path: path.join(shotsDir, `box-${kind}-cameraraw.png`) });
        const pngBytes = await page.evaluate(async (id) => {
          const png = await window.box.display.screenshot({ window: id });
          return Array.from(png);
        }, win.id);
        fs.writeFileSync(path.join(shotsDir, `win-${kind}-cameraraw.png`), Buffer.from(pngBytes));
      }
      await ctl(page, pid, ['ui.menu.invoke', '{"id":"filter.cameraRaw","params":{"ui":{"cancel":true}}}']);
      await sleep(1200);

      if (!camerarawOnly) {
        // 5. 10-second idle swap count (must be 0)
        const idleBefore = await activeGpuWorker.evaluate(() => self.h5boxGpu.swaps);
        await sleep(10000);
        const idleAfter = await activeGpuWorker.evaluate(() => self.h5boxGpu.swaps);
        rec.idle10sSwaps = idleAfter - idleBefore;
      }
    }

    if (!camerarawOnly) {
      // 6. Isolated fresh process for 24 MP (`photo-24mp.jpg`, 6000x4000) peak memory & thread measurement
      await ctl(page, pid, ['app.quit']).catch(() => {});
      await waitFor(
        () => page.evaluate(async (p) => !(await window.box.processes()).some((x) => x.pid === p), pid),
        Boolean,
        '10 MP process exit',
        15000,
        100,
      ).catch(() => {});
      await sleep(400);

      const pid24 = await page.evaluate(
        async ({ forceGpu }) =>
          window.box.display.launch('photocraft.desktop', {
            env: {
              LANG: 'zh_CN.UTF-8',
              ...(forceGpu ? { PHOTOCRAFT_FORCE_GPU: '1' } : {}),
            },
          }),
        { forceGpu },
      );
      const sock24 = `/run/user/0/photocraft/control-${pid24}.sock`;
      await waitFor(() => page.evaluate((s) => window.box.exists(s), sock24), Boolean, sock24, 30000, 100);
      const gpuW24 = page.workers().find((w) => w.url().includes('gpu.worker.js')) ?? activeGpuWorker;
      const swapsBefore24 = await gpuW24.evaluate(() => self.h5boxGpu.swaps).catch(() => 0);

      const tracker24 = startUsageTracker(page, () => pid24, 150);
      const tOpen24 = performance.now();
      await ctl(page, pid24, ['app.open', JSON.stringify({ path: '/tmp/photo-24mp.jpg' })], 90000);
      let insp24 = null;
      await waitFor(
        async () => {
          const r = await ctl(page, pid24, ['ui.inspect']);
          insp24 = r.result;
          const rp = insp24?.perf?.renderPath?.current?.kind ?? null;
          const sw = await gpuW24.evaluate(() => self.h5boxGpu.swaps).catch(() => 0);
          if (insp24?.document && insp24?.document?.width === 6000 && rp && rp !== 'compositorBuilding' && sw > swapsBefore24) return insp24;
          return null;
        },
        Boolean,
        '24 MP loaded and compositor ready',
        120000,
        400,
      );
      rec.open24MpMs = Math.round((performance.now() - tOpen24) * 10) / 10;
      rec.renderPath24Mp = insp24?.perf?.renderPath ?? null;
      await sleep(1000);
      const u24 = tracker24.stop();
      const s24 = await sampleProcessAndGpu(page, gpuW24, pid24);
      rec.peakMem24MpBytes = Math.max(u24.peakMem, s24.memoryBytes);
      rec.peakBoxMem24MpBytes = Math.max(u24.peakBoxMem, s24.boxMemoryBytes);
      rec.peakThreads24Mp = Math.max(u24.peakThreads, s24.threads);
      await ctl(page, pid24, ['app.quit']).catch(() => {});
      await sleep(400);
    } else {
      await ctl(page, pid, ['app.quit']).catch(() => {});
      await sleep(400);
    }

    rec.ok = true;
    await page.evaluate(() => window.box.shutdown());
    await context.close();
  } catch (e) {
    rec.error = String(e?.stack || e);
    try { await page?.evaluate(() => window.box.shutdown()); } catch {}
    try { await context?.close(); } catch {}
  } finally {
    await launched.close();
  }
  console.log(
    JSON.stringify({
      kind: rec.kind,
      round: rec.round,
      forceGpu: rec.forceGpu,
      ok: rec.ok,
      firstFrameMs: rec.firstFrameMs,
      open10MpMs: rec.open10MpMs,
      open24MpMs: rec.open24MpMs,
      peak10MiB: Math.round(rec.peakMem10MpBytes / 1048576),
      thr10: rec.peakThreads10Mp,
      peak24MiB: Math.round(rec.peakMem24MpBytes / 1048576),
      thr24: rec.peakThreads24Mp,
      cr: rec.cameraRaw,
      idle10s: rec.idle10sSwaps,
      zoomPan: rec.zoomPan,
      error: rec.error?.slice(0, 200),
    }),
  );
  return rec;
}

const server = await serveProbe(repoRoot, imagePath);
const results = [];
let cameraRawDiff = null;
try {
  if (mode === 'memory-only') {
    for (const kind of ['chromium-webgpu', 'firefox-gles']) {
      results.push(await runOne(server, kind, { forceGpu: true, round: 1, saveShots: false, memoryOnly: true }));
    }
  } else if (mode === 'firefox-cameraraw') {
    for (const round of [1, 2]) {
      results.push(await runOne(server, 'firefox-gles', { forceGpu: true, round, saveShots: false, memoryOnly: false, camerarawOnly: true }));
    }
  } else {
    for (const kind of ['chromium-webgpu', 'firefox-gles']) {
      results.push(await runOne(server, kind, { forceGpu: false, round: 0, saveShots: false, memoryOnly: true }));
    }
    results.push(await runOne(server, 'chromium-webgpu', { forceGpu: true, round: 1, saveShots: true, memoryOnly: false }));
    results.push(await runOne(server, 'firefox-gles', { forceGpu: true, round: 1, saveShots: true, memoryOnly: false }));
    results.push(await runOne(server, 'firefox-gles', { forceGpu: true, round: 2, saveShots: false, memoryOnly: false }));
    results.push(await runOne(server, 'chromium-webgpu', { forceGpu: true, round: 2, saveShots: false, memoryOnly: false }));
    const wgpuPng = path.join(shotsDir, 'win-chromium-webgpu-cameraraw.png');
    const glPng = path.join(shotsDir, 'win-firefox-gles-cameraraw.png');
    if (fs.existsSync(wgpuPng) && fs.existsSync(glPng)) {
      cameraRawDiff = comparePngs(wgpuPng, glPng);
      console.log('Camera Raw WebGPU vs WebGL 2 diff:', JSON.stringify(cameraRawDiff));
    }
  }
} finally {
  await server.close();
}

fs.writeFileSync(outPath, JSON.stringify({ mode, results, cameraRawDiff }, null, 2) + '\n');
console.log('Wrote benchmark JSON to', outPath);
if (results.some((r) => !r.ok)) process.exit(1);
