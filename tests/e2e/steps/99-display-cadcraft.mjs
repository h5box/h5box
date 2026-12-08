// CADCraft ("CAD") in the browser: WebGPU first (Chromium with WebGPU switches) with WebGL 2 fallback (Chromium forced GLES & Firefox),
// Depth24PlusStencil8 GPU polygonal viewport clipping on Layout1 (with stencil-on vs CADCRAFT_STENCIL=0 visual diff),
// Simplified Chinese UI & locale fallbacks, box frame, portal file chooser (open, save as, cancel, response 2 & no-bus),
// GUI DWG/DWT open & 12+2 save readback, Unix ctl, zero TCP/TCP6 LISTEN, zero console/page errors, and 10 s idle 0 swaps.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { writeImage } from '../../../tools/mkimage.mjs';
import { rootfsEntries } from '../../../tools/mkrootfs.mjs';
import {
  CADCRAFT,
  CADCRAFT_CLI,
  CADCRAFT_ENV,
  CADCRAFT_FELL_BACK_GL,
  NO_CADCRAFT_CRASH,
  NO_CADCRAFT_GPU,
  SAMPLE_DXF_PATH,
  SECOND_DXF_PATH,
  STENCIL_PROOF_DXF_PATH,
  makeSampleDxf,
  makeSecondSampleDxf,
  makeStencilProofDxf,
} from '../../integration/cadcraft-cases.ts';
import { serveEmbedders } from '../embedders.mjs';
import { firefoxWithGl, hasWorkerGl, waitFor } from './99-display-egui.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const WEBGPU_SWITCHES = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-vulkan=swiftshader', '--use-webgpu-adapter=swiftshader', '--use-angle=swiftshader'];
const DOC_NAME = path.posix.basename(SAMPLE_DXF_PATH);
const CAD_LOG_PATH = '/root/.config/cadcraft/logs/cadcraft.log';
const LINE_WEBGPU_STENCIL = /cadcraft: wgpu backend=BrowserWebGpu stencil=Some\(Depth24PlusStencil8\)/;
const LINE_GL_STENCIL = /cadcraft: wgpu backend=Gl stencil=Some\(Depth24PlusStencil8\)/;
const LINE_GL_FORCED = /h5box-wgpu: backend gl \(H5BOX_FORCE_GL\)/;
const LINE_ANY_GL = /\bbackend gl\b|backend=Gl\b/;
const LINE_DBUS_CONNECT_FAIL = /Failed to connect to session bus:/g;

async function startCadBox({ image, frameUrl, audit = false }) {
  const { boot } = await import('/dist/h5box.js');
  const container = document.createElement('div');
  container.style.cssText = 'position:fixed; inset:0';
  document.body.append(container);
  window.box = await boot({
    rootfs: new URL('/' + image, frameUrl ?? location.href).href,
    ...(audit && { audit: true }),
    ...(frameUrl && { frame: { url: frameUrl, parent: container } }),
  });
  await window.box.display.enable({ width: innerWidth, height: innerHeight });
  await window.box.display.attach(container, { shell: false, clipboard: false });
}

async function threadIdsOf(p, pid) {
  return p.evaluate(async (targetPid) => {
    const proc = (await window.box.processes()).find((pr) => pr.pid === targetPid);
    return proc ? proc.threads.map((t) => t.tid) : [];
  }, pid);
}

async function stableBaseTids(p, pid) {
  // Wait for any transient control-unix-conn thread from the previous ctl call to exit (at most 2 long-lived threads: main + control-unix).
  return waitFor(async () => {
    const tids = await threadIdsOf(p, pid);
    return tids.length > 0 && tids.length <= 2 ? tids : null;
  }, Boolean, 'CADCraft idle baseline threads', 15000, 50);
}

async function waitDialogThreadExit(p, pid, baseTids, label) {
  await waitFor(async () => {
    const tids = await threadIdsOf(p, pid);
    return tids.length > 0 && tids.every((tid) => baseTids.includes(tid));
  }, Boolean, `${label}: dialog thread exits`, 15000, 50);
}

function writeBytes(p, file, bytes) {
  return p.evaluate(([f, b]) => window.box.writeFile(f, new Uint8Array(b)), [file, Array.from(bytes)]);
}

function runCli(p, args, extraEnv = {}) {
  return p.evaluate(([a, env]) => window.box.exec(['/usr/bin/cadcraft-cli', ...a], { env, timeoutMs: 60000 }), [args, { ...CADCRAFT_ENV, ...extraEnv }]);
}

function runCtl(p, args, extraEnv = {}) {
  return p.evaluate(([a, env]) => window.box.exec(['/usr/bin/cadcraft', 'ctl', ...a], { env, timeoutMs: 30000 }), [args, { ...CADCRAFT_ENV, ...extraEnv }]);
}

async function readCadLog(p) {
  return p.evaluate(async (logPath) => {
    let fileLog = '';
    try {
      if (await window.box.exists(logPath)) fileLog = await window.box.readFile(logPath, 'utf-8');
    } catch {}
    const stderr = window.cadCraftRun?.stderr ?? '';
    return `${stderr}\n${fileLog}`;
  }, CAD_LOG_PATH);
}

async function startCadCraft(p, file, launch = false, extraEnv = {}) {
  const env = { ...CADCRAFT_ENV, ...extraEnv };
  await p.evaluate(async ([file, env, launch]) => {
    const dec = new TextDecoder();
    const run = (window.cadCraftRun = { stderr: '' });
    if (launch) {
      const apps = await window.box.display.apps({ lang: 'zh_CN' });
      if (!apps.some((a) => a.id === 'cadcraft.desktop')) throw new Error('cadcraft.desktop is not registered');
      run.pid = await window.box.display.launch('cadcraft.desktop', { files: file ? [file] : [], env });
      return;
    }
    window.box.exec(['/usr/bin/cadcraft', ...(file ? [file] : [])], {
      env,
      timeoutMs: 180000,
      onStderr: (b) => { run.stderr += dec.decode(b, { stream: true }); },
    }).then(
      (result) => { run.result = result; },
      (error) => { run.error = String(error); },
    );
  }, [file, env, launch]);
}

function cadCraftResult(p) {
  return waitFor(() => p.evaluate(() => {
    const { result, error } = window.cadCraftRun;
    if (error) throw new Error(error);
    return result;
  }), Boolean, 'CADCraft exits', 30000);
}

function launchedCadCraftGone(p) {
  return waitFor(() => p.evaluate(async () => {
    const { pid } = window.cadCraftRun;
    const running = (await window.box.processes()).some((proc) => proc.pid === pid);
    const windows = (await window.box.display.windows()).filter((w) => w.pid === pid);
    return { running, windows: windows.map((w) => w.title) };
  }), ({ running, windows }) => !running && !windows.length, 'launched CADCraft closes', 30000);
}

async function paintedWindow(p, expectedTitle) {
  const info = await waitFor(() => p.evaluate(async (expectedTitle) => {
    const { result, error, pid, stderr } = window.cadCraftRun;
    if (result || error) throw new Error('CADCraft stopped before painting: ' + JSON.stringify({ result, error, stderr: stderr.slice(-800) }));
    const windows = await window.box.display.windows();
    const w = windows.find((win) => (expectedTitle ? win.title === expectedTitle : Boolean(win.title)));
    if (!w && pid && !(await window.box.processes()).some((proc) => proc.pid === pid)) throw new Error('cadcraft.desktop quit before painting');
    if (!w) return { titles: windows.map((win) => win.title), colors: 0 };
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
  }, expectedTitle), (pic) => pic.colors > 10, `CADCraft paints ${expectedTitle ?? 'window'}`, 90000, 150);
  if (!info.window.decorated) throw new Error(`CADCraft drew its own title bar: ${JSON.stringify(info.window)}`);
  return info.window;
}

async function waitDisplayReady(p, pid) {
  return waitFor(async () => {
    const r = await runCtl(p, ['--pid', String(pid), 'ui.inspect']);
    if (r.exitCode !== 0) return null;
    const j = JSON.parse(r.stdout);
    return j?.ok && j.result?.perf?.prims > 0 && !j.result?.perf?.building ? j.result : null;
  }, Boolean, 'CADCraft display list ready', 30000, 150);
}

/**
 * Measure red grid ink pixels inside vs outside the Layout1 pentagon viewport using the exact
 * paper-space `paperView` (`{ center, height }`) and `canvasRect` (`[x, y, w, h]`) from `ui.inspect`.
 * Pentagon (paper mm): [[35,30],[195,25],[245,110],[135,180],[30,130]].
 */
async function measureLayout1PentagonPixels(p, winId, canvasRect, paperView) {
  return p.evaluate(async ([id, rect, view]) => {
    const png = await window.box.display.screenshot({ window: id });
    if (!png?.length) return null;
    const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }));
    const w = bitmap.width;
    const h = bitmap.height;
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, w, h);
    const [rx, ry, rw, rh] = rect;
    const scale = rh / view.height;
    const ccx = rx + rw / 2;
    const ccy = ry + rh / 2;
    const [vcx, vcy] = view.center;
    const toScreenX = (mx) => ccx + (mx - vcx) * scale;
    const toScreenY = (my) => ccy - (my - vcy) * scale;
    const toPaperX = (x) => vcx + (x - ccx) / scale;
    const toPaperY = (y) => vcy - (y - ccy) / scale;

    const isPaper = (x, y) => {
      const i = (y * w + x) * 4;
      return data[i] > 235 && data[i + 1] > 235 && data[i + 2] > 235;
    };
    const isRedInk = (x, y) => {
      const i = (y * w + x) * 4;
      return data[i] > 150 && data[i] - data[i + 1] > 60 && data[i] - data[i + 2] > 60;
    };

    const poly = [[35, 30], [195, 25], [245, 110], [135, 180], [30, 130]];
    const pointInPoly = (mx, my) => {
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if (((yi > my) !== (yj > my)) && mx < ((xj - xi) * (my - yi)) / (yj - yi) + xi) inside = !inside;
      }
      return inside;
    };
    const distToSeg = (px, py, ax, ay, bx, by) => {
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
      return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    };
    const minEdgeDist = (mx, my) => {
      let best = Infinity;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const d = distToSeg(mx, my, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
        if (d < best) best = d;
      }
      return best;
    };

    // Sample pixels inside the pentagon's bounding box [30..245, 25..180] mm, avoiding the top HUD
    // (+36 px), bottom MSPACE/command bar (-80 px), and an 8 mm margin around the black pentagon border.
    const bx0 = Math.max(Math.ceil(rx + 6), Math.round(toScreenX(30)));
    const bx1 = Math.min(Math.floor(rx + rw - 6), Math.round(toScreenX(245)));
    const by0 = Math.max(Math.ceil(ry + 36), Math.round(toScreenY(180)));
    const by1 = Math.min(Math.floor(ry + rh - 80), Math.round(toScreenY(25)));
    let insideRed = 0, insideTotal = 0;
    let outsideRed = 0, outsidePaper = 0, outsideTotal = 0;
    const sample = [];
    for (let y = by0; y <= by1; y++) {
      const my = toPaperY(y);
      for (let x = bx0; x <= bx1; x++) {
        const mx = toPaperX(x);
        if (minEdgeDist(mx, my) < 8) continue;
        const i = (y * w + x) * 4;
        const red = isRedInk(x, y);
        const paper = isPaper(x, y);
        if ((x & 1) === 0 && (y & 1) === 0) sample.push(data[i], data[i + 1], data[i + 2]);
        if (pointInPoly(mx, my)) {
          insideTotal++;
          if (red) insideRed++;
        } else {
          outsideTotal++;
          if (red) outsideRed++;
          if (paper) outsidePaper++;
        }
      }
    }
    return { ok: outsideTotal > 2000 && insideTotal > 5000, box: [bx0, by0, bx1, by1], insideRed, insideTotal, outsideRed, outsidePaper, outsideTotal, sample };
  }, [winId, canvasRect, paperView]);
}

export default async function ({ page, step, skip, assert, root, browserName }) {
  const appsDir = path.join(root, 'demo/apps');
  const have = (file) => fs.existsSync(path.join(appsDir, file));
  if (!have('cadcraft.wasm')) return skip('CADCraft', 'demo/apps needs cadcraft.wasm');
  assert.ok(have('cadcraft.desktop'), 'the CADCraft program package includes cadcraft.desktop');
  const image = `demo/e2e-cadcraft-${randomBytes(4).toString('hex')}.h5img`;
  const entries = await rootfsEntries({ appsDir, programs: [CADCRAFT, CADCRAFT_CLI] });
  writeImage(path.join(root, image), { entries, level: 0 });
  const pages = await serveEmbedders(root);
  const frameUrl = `http://localhost:${pages.port}/dist/frame.html`;
  let extraFirefox;
  let webgpuChromium;
  let browser = page.context().browser();

  const withPage = async (targetBrowser, frame, run, { audit = false } = {}) => {
    const context = await targetBrowser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' });
    const pageErrors = [];
    const consoleErrors = [];
    try {
      const p = await context.newPage();
      p.on('pageerror', (err) => pageErrors.push(String(err)));
      p.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      await p.goto(pages.pageAt());
      await p.evaluate(startCadBox, { image, frameUrl: frame ? frameUrl : null, audit });
      let out;
      try {
        out = await run(p);
      } finally {
        await p.evaluate(() => window.box.shutdown());
      }
      assert.deepEqual(pageErrors, [], `unexpected pageerror(s): ${pageErrors.join('\n')}`);
      assert.deepEqual(consoleErrors, [], `unexpected console error(s): ${consoleErrors.join('\n')}`);
      return out;
    } finally {
      await context.close();
    }
  };

  try {
    const gl = await hasWorkerGl(page);
    if (!gl && browserName === 'firefox') {
      extraFirefox = await firefoxWithGl();
      browser = extraFirefox.browser;
    } else if (!gl) {
      assert.equal(browserName, 'webkit', 'Chromium and Firefox must paint CADCraft');
      await step('CADCraft without worker GPU exits with code 1 and a concrete GPU error', () => withPage(browser, false, async (p) => {
        await startCadCraft(p, null, false);
        const result = await cadCraftResult(p);
        const out = result.stdout + result.stderr;
        assert.equal(result.timedOut, false, out);
        assert.equal(result.signal, null, out);
        assert.equal(result.exitCode, 1, out);
        assert.match(out, NO_CADCRAFT_GPU);
        assert.match(out, /FailedToCreateSurfaceForAnyBackend/);
        assert.doesNotMatch(out, NO_CADCRAFT_CRASH);
      }));
      return;
    }

    const assertBackend = async (p, expectedBackend) => {
      const log = await readCadLog(p);
      if (expectedBackend === 'webgpu') {
        assert.match(log, LINE_WEBGPU_STENCIL, `expected BrowserWebGpu + Depth24PlusStencil8 in log:\n${log}`);
        assert.doesNotMatch(log, LINE_ANY_GL, `WebGPU step unexpectedly fell back to GL:\n${log}`);
      } else if (expectedBackend === 'forced-gl') {
        assert.match(log, LINE_GL_FORCED, `expected H5BOX_FORCE_GL in log:\n${log}`);
        assert.match(log, LINE_GL_STENCIL, `expected Gl + Depth24PlusStencil8 in log:\n${log}`);
      } else if (expectedBackend === 'fallback-gl') {
        assert.match(log, CADCRAFT_FELL_BACK_GL, `expected WebGPU no-adapter fallback reason in log:\n${log}`);
        assert.match(log, LINE_GL_STENCIL, `expected Gl + Depth24PlusStencil8 in log:\n${log}`);
      }
    };

    const verifyRun = async (targetBrowser, { frame, launch, expectedBackend, extraEnv = {}, checkPortal = false, checkIdle = false, checkGuiDwg = false }) =>
      withPage(targetBrowser, frame, async (p) => {
        await writeBytes(p, SAMPLE_DXF_PATH, makeSampleDxf());
        await startCadCraft(p, SAMPLE_DXF_PATH, launch, extraEnv);
        const w = await paintedWindow(p, `${DOC_NAME} — CAD`);

        const sock = `/run/user/0/cadcraft/control-${w.pid}.sock`;
        await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'CADCraft control socket', 20000);

        const inspect = await waitDisplayReady(p, w.pid);
        assert.equal(inspect.perf.renderer, 'gpu', JSON.stringify(inspect.perf));

        // Prove exact backend & stencil format on BOTH display.launch and box.exec runs.
        await assertBackend(p, expectedBackend);

        // Verify Simplified Chinese rendered widgets via ui.elements.
        const elems = await runCtl(p, ['--pid', String(w.pid), 'ui.elements']);
        assert.equal(elems.exitCode, 0, JSON.stringify(elems));
        assert.ok(elems.stdout.includes('新图形') && elems.stdout.includes('打开') && elems.stdout.includes('保存') && elems.stdout.includes('另存为'), elems.stdout.slice(0, 500));

        // Verify ctl --list, direct CAD command & alias dispatch (12 + 2 = 14 entities), and --out render.
        const list = await runCtl(p, ['--list']);
        assert.equal(list.exitCode, 0, JSON.stringify(list));
        assert.ok(list.stdout.includes(String(w.pid)), list.stdout);
        for (const [method, params] of [['circle', '{"center":[1500,1500],"radius":400}'], ['l', '{"points":[[0,0],[1000,1000]]}']]) {
          const r = await runCtl(p, ['--pid', String(w.pid), method, params]);
          assert.equal(r.exitCode, 0, `${method}: ${JSON.stringify(r)}`);
          assert.equal(JSON.parse(r.stdout).ok, true, r.stdout);
        }
        const render = await runCtl(p, ['--pid', String(w.pid), '--out', '/tmp/cad-ctl-render.png', 'ui.render', '{"width":320,"height":240}']);
        assert.equal(render.exitCode, 0, JSON.stringify(render));
        const renderLen = await p.evaluate(async () => (await window.box.readFile('/tmp/cad-ctl-render.png')).byteLength);
        assert.ok(renderLen > 1000, `ctl ui.render PNG too small: ${renderLen}`);

        // Save DWG from GUI and verify 12 + 2 = 14 entities via cadcraft-cli info.
        const savedDwg = await runCtl(p, ['--pid', String(w.pid), 'app.save', '{"path":"/tmp/cad-gui-out.dwg"}']);
        assert.equal(savedDwg.exitCode, 0, JSON.stringify(savedDwg));
        const dwgMagic = await p.evaluate(async () => new TextDecoder().decode((await window.box.readFile('/tmp/cad-gui-out.dwg')).slice(0, 6)));
        assert.match(dwgMagic, /^AC10\d\d$/, `unexpected DWG magic: ${dwgMagic}`);
        const savedInfo = await runCli(p, ['info', '/tmp/cad-gui-out.dwg']);
        assert.equal(savedInfo.exitCode, 0, JSON.stringify(savedInfo));
        const savedParsed = JSON.parse(savedInfo.stdout);
        assert.equal(savedParsed.entityCount, 14, savedInfo.stdout);
        assert.equal(savedParsed.counts?.Line, 8, savedInfo.stdout);
        assert.equal(savedParsed.counts?.Circle, 3, savedInfo.stdout);

        // Verify zero TCP & TCP6 LISTEN sockets (direct /proc/net reads, no || true).
        const { tcpText, tcp6Text } = await p.evaluate(async () => ({
          tcpText: await window.box.readFile('/proc/net/tcp', 'utf-8'),
          tcp6Text: await window.box.readFile('/proc/net/tcp6', 'utf-8'),
        }));
        for (const [name, text] of [['/proc/net/tcp', tcpText], ['/proc/net/tcp6', tcp6Text]]) {
          const listening = text.split('\n').slice(1).filter((l) => l.trim() && l.trim().split(/\s+/)[3] === '0A');
          assert.equal(listening.length, 0, `unexpected TCP LISTEN sockets in ${name}:\n${text}`);
        }

        // Open binary DWG and binary DWT directly inside the running GUI (--dwg-worker via posix_spawn),
        // verifying both entity count against `cadcraft-cli info` and the audited `--dwg-worker` child exec.
        if (checkGuiDwg) {
          const toDwt = await runCli(p, ['convert', '/tmp/cad-gui-out.dwg', '/tmp/cad-gui-open.dwt']);
          assert.equal(toDwt.exitCode, 0, JSON.stringify(toDwt));
          const dwtInfo = await runCli(p, ['info', '/tmp/cad-gui-open.dwt']);
          assert.equal(dwtInfo.exitCode, 0, JSON.stringify(dwtInfo));
          const expectedCounts = {
            '/tmp/cad-gui-out.dwg': savedParsed.entityCount,
            '/tmp/cad-gui-open.dwt': JSON.parse(dwtInfo.stdout).entityCount,
          };
          for (const [filePath, expectedCount] of Object.entries(expectedCounts)) {
            const auditSince = await p.evaluate(async () => (await window.box.audit.read({ since: 0, limit: 5000 })).last);
            const openR = await runCtl(p, ['--pid', String(w.pid), 'app.open', JSON.stringify({ path: filePath })]);
            assert.equal(openR.exitCode, 0, `${filePath}: ${JSON.stringify(openR)}`);
            assert.equal(JSON.parse(openR.stdout).ok, true, openR.stdout);
            await paintedWindow(p, `${path.posix.basename(filePath)} — CAD`);
            const ins = await waitDisplayReady(p, w.pid);
            assert.equal(ins.perf.renderer, 'gpu', JSON.stringify(ins.perf));
            const drawIns = await runCtl(p, ['--pid', String(w.pid), 'drawing.inspect', '{"entities":false}']);
            assert.equal(drawIns.exitCode, 0, `${filePath}: ${JSON.stringify(drawIns)}`);
            const drawParsed = JSON.parse(drawIns.stdout);
            assert.equal(drawParsed.ok, true, drawIns.stdout);
            assert.equal(drawParsed.result?.entityCount, expectedCount, `${filePath} GUI entityCount mismatch: ${drawIns.stdout}`);
            const dwgWorkerExecs = await p.evaluate(async ([since, parentPid]) => {
              const batch = await window.box.audit.read({ since, limit: 5000 });
              return batch.events.filter((ev) => ev.type === 'exec' && ev.ppid === parentPid && Array.isArray(ev.argv) && ev.argv.includes('--dwg-worker'));
            }, [auditSince, w.pid]);
            assert.ok(dwgWorkerExecs.length >= 1, `${filePath}: expected GUI to spawn --dwg-worker child process (ppid=${w.pid})`);
          }
        }

        // Verify portal file chooser: back-to-back cancel -> single Save As invoke (no retry loop; exercises finish_pick-before-drain_control) -> real Open switch.
        if (checkPortal) {
          await writeBytes(p, SECOND_DXF_PATH, makeSecondSampleDxf());
          await p.evaluate(() => {
            window.cadAsks = [];
            window.cadNextAnswers = [
              { cancel: true },
              { paths: ['/tmp/cad-portal-saved.dwg'] },
              { paths: ['/tmp/cadcraft-second.dxf'] },
            ];
            window.stopCadAsks = window.box.display.onFileAsk(async (ask) => {
              window.cadAsks.push({ kind: ask.kind, filters: ask.filters, title: ask.title });
              return window.cadNextAnswers.shift() ?? { cancel: true };
            });
          });
          const baseTids = await stableBaseTids(p, w.pid);

          // 1. Open -> user cancels.
          const openCancel = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.open"}']);
          assert.equal(openCancel.exitCode, 0, JSON.stringify(openCancel));
          assert.equal(JSON.parse(openCancel.stdout).ok, true, openCancel.stdout);
          await waitFor(() => p.evaluate(() => window.cadAsks.length), (n) => n >= 1, 'portal open cancel ask', 15000, 50);
          const ask1 = await p.evaluate(() => window.cadAsks[0]);
          assert.equal(ask1.kind, 'open', JSON.stringify(ask1));
          const openPats = JSON.stringify(ask1.filters ?? []);
          assert.ok(openPats.includes('dxf') && openPats.includes('dwg') && openPats.includes('dwt'), `portal open missing DXF/DWG/DWT filter: ${openPats}`);
          // Wait deterministically for the background dialog thread to receive Response(1), send None, and exit.
          await waitDialogThreadExit(p, w.pid, baseTids, 'portal open cancel');

          // 2. Send a single Save As invoke immediately (no retry loop; relies on finish_pick running before drain_control).
          const saveInv = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.saveas"}']);
          assert.equal(saveInv.exitCode, 0, JSON.stringify(saveInv));
          assert.equal(JSON.parse(saveInv.stdout).ok, true, saveInv.stdout);
          await waitFor(() => p.evaluate(() => window.cadAsks.length), (n) => n >= 2, 'portal saveas ask', 15000, 50);
          const ask2 = await p.evaluate(() => window.cadAsks[1]);
          assert.equal(ask2.kind, 'save', JSON.stringify(ask2));
          const savePats = JSON.stringify(ask2.filters ?? []);
          assert.ok(savePats.includes('dxf') && savePats.includes('dwg'), `portal save missing DXF/DWG filter: ${savePats}`);
          await waitFor(() => p.evaluate(async () => (await window.box.exists('/tmp/cad-portal-saved.dwg')) && (await window.box.stat('/tmp/cad-portal-saved.dwg')).size > 0), Boolean, 'portal Save As writes DWG', 20000, 100);
          const portalSavedInfo = await runCli(p, ['info', '/tmp/cad-portal-saved.dwg']);
          assert.equal(portalSavedInfo.exitCode, 0, JSON.stringify(portalSavedInfo));
          assert.equal(JSON.parse(portalSavedInfo.stdout).entityCount, 14, portalSavedInfo.stdout);
          await waitDialogThreadExit(p, w.pid, baseTids, 'portal saveas');

          // 3. Single Open invoke -> returns SECOND_DXF_PATH (4 entities) and verifies CADCraft switches document.
          const open2Inv = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.open"}']);
          assert.equal(open2Inv.exitCode, 0, JSON.stringify(open2Inv));
          assert.equal(JSON.parse(open2Inv.stdout).ok, true, open2Inv.stdout);
          await waitFor(() => p.evaluate(() => window.cadAsks.length), (n) => n >= 3, 'portal open select ask', 15000, 50);
          await paintedWindow(p, `${path.posix.basename(SECOND_DXF_PATH)} — CAD`);
          const saveSecond = await runCtl(p, ['--pid', String(w.pid), 'app.save', '{"path":"/tmp/cad-portal-second-check.dxf"}']);
          assert.equal(saveSecond.exitCode, 0, JSON.stringify(saveSecond));
          const secondInfo = await runCli(p, ['info', '/tmp/cad-portal-second-check.dxf']);
          assert.equal(secondInfo.exitCode, 0, JSON.stringify(secondInfo));
          assert.equal(JSON.parse(secondInfo.stdout).entityCount, 4, secondInfo.stdout);

          await p.evaluate(() => window.stopCadAsks());
        }

        // Wait until GPU swaps stay unchanged for 1 s, then verify 0 swaps over 10 s while idle.
        if (checkIdle && !frame) {
          const gpu = await waitFor(() => p.workers().find((wk) => wk.url().includes('gpu.worker.js')), Boolean, 'the GPU worker', 15000);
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
          }, Boolean, 'CADCraft startup swaps settle for 1 s', 15000, 200);
          const before = await swaps();
          await p.waitForTimeout(10000);
          assert.equal((await swaps()) - before, 0, 'CADCraft must not swap frames over 10 s while idle');
        }

        const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit']);
        assert.equal(quit.exitCode, 0, JSON.stringify(quit));
        if (launch) await launchedCadCraftGone(p);
        else {
          const r = await cadCraftResult(p);
          assert.equal(r.exitCode, 0, JSON.stringify(r));
        }
        await waitFor(() => p.evaluate(async (s) => !(await window.box.exists(s)), sock), Boolean, 'CADCraft removes control socket on exit', 15000, 100);
      }, { audit: checkGuiDwg });

    /**
     * Verify Layout1 MSPACE GPU polygonal stencil clipping:
     * - Default (Depth24PlusStencil8) splits the active MSPACE viewport out of the CPU display list
     *   (`skip_viewport`, so `perf.prims` drops by >= 30 compared to CPU PolyClip) and masks it via
     *   the GPU stencil pipeline (`Stencil::Mask` + `Stencil::Inside`), yet keeps exterior paper clean
     *   and interior grid ink present.
     * - CADCRAFT_STENCIL=0 falls back to CPU PolyClip (`perf.prims` stays high), and pixel-diffing
     *   the two screenshots over the pentagon bounding box confirms GPU stencil matches CPU PolyClip.
     */
    const verifyStencilDiff = (targetBrowser, expectedBackend, baseExtraEnv = {}) => async () => {
      const runOne = (extraEnv, expectedStencilRe) => withPage(targetBrowser, false, async (p) => {
        await writeBytes(p, STENCIL_PROOF_DXF_PATH, makeStencilProofDxf());
        await startCadCraft(p, STENCIL_PROOF_DXF_PATH, false, { ...baseExtraEnv, ...extraEnv });
        const w = await paintedWindow(p, `${path.posix.basename(STENCIL_PROOF_DXF_PATH)} — CAD`);
        const sock = `/run/user/0/cadcraft/control-${w.pid}.sock`;
        await waitFor(() => p.evaluate((s) => window.box.exists(s), sock), Boolean, 'CADCraft control socket', 20000);
        await waitDisplayReady(p, w.pid);

        const log = await readCadLog(p);
        assert.match(log, expectedStencilRe, `unexpected stencil log:\n${log}`);
        if (expectedBackend === 'webgpu') assert.doesNotMatch(log, LINE_ANY_GL, log);
        if (expectedBackend === 'forced-gl') assert.match(log, LINE_GL_FORCED, log);
        if (expectedBackend === 'fallback-gl') assert.match(log, CADCRAFT_FELL_BACK_GL, log);

        for (const [cmd, params] of [
          ['layout.set', '{"name":"Layout1"}'],
          ['mview.polygonal', '{"layout":"Layout1","points":[[35,30],[195,25],[245,110],[135,180],[30,130]]}'],
          ['zoom', '{"mode":"extents"}'],
        ]) {
          const r = await runCtl(p, ['--pid', String(w.pid), cmd, params]);
          assert.equal(r.exitCode, 0, `${cmd}: ${JSON.stringify(r)}`);
          assert.equal(JSON.parse(r.stdout).ok, true, `${cmd}: ${r.stdout}`);
        }
        // Record exact paper-space view projection right after zoom extents (before entering MSPACE).
        const pspaceIns = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const j = JSON.parse(r.stdout);
          return j?.ok && !j.result?.perf?.building && j.result?.view && j.result?.canvasRect ? j.result : null;
        }, Boolean, 'Layout1 PSPACE view ready', 30000, 100);
        const msR = await runCtl(p, ['--pid', String(w.pid), 'mspace', '{}']);
        assert.equal(msR.exitCode, 0, `mspace: ${JSON.stringify(msR)}`);
        assert.equal(JSON.parse(msR.stdout).ok, true, `mspace: ${msR.stdout}`);
        // Sample uiFrames AFTER mspace returns, then wait for 3 post-MSPACE UI frames so sync_display
        // has finished rebuilding the layout list before sampling `perf.prims`.
        const postMsR = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
        assert.equal(postMsR.exitCode, 0, JSON.stringify(postMsR));
        const minMspaceFrames = (JSON.parse(postMsR.stdout).result?.perf?.uiFrames ?? 0) + 3;
        const ins = await waitFor(async () => {
          const r = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
          if (r.exitCode !== 0) return null;
          const j = JSON.parse(r.stdout);
          return j?.ok && !j.result?.perf?.building && (j.result?.perf?.uiFrames ?? 0) >= minMspaceFrames && j.result?.perf?.prims != null
            ? j.result
            : null;
        }, Boolean, 'Layout1 MSPACE display list ready', 30000, 150);
        assert.equal(ins.perf.renderer, 'gpu', JSON.stringify(ins.perf));
        const metrics = await waitFor(
          () => measureLayout1PentagonPixels(p, w.id, pspaceIns.canvasRect, pspaceIns.view),
          (m) => m?.ok && m.insideRed >= 30,
          'Layout1 pentagon MSPACE viewport renders red grid ink',
          20000,
          150,
        );
        const postInsR = await runCtl(p, ['--pid', String(w.pid), 'ui.inspect']);
        assert.equal(postInsR.exitCode, 0, JSON.stringify(postInsR));
        const postIns = JSON.parse(postInsR.stdout).result;
        assert.equal(postIns?.perf?.building, false, JSON.stringify(postIns?.perf));
        assert.equal(postIns?.perf?.prims, ins.perf.prims, `Layout1 MSPACE prim count drifted: ${JSON.stringify({ before: ins.perf, after: postIns?.perf })}`);
        const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit']);
        assert.equal(quit.exitCode, 0, JSON.stringify(quit));
        const r = await cadCraftResult(p);
        assert.equal(r.exitCode, 0, JSON.stringify(r));
        return { ...metrics, prims: postIns.perf.prims };
      });

      const expectedOn = expectedBackend === 'webgpu' ? LINE_WEBGPU_STENCIL : LINE_GL_STENCIL;
      const expectedOff = expectedBackend === 'webgpu'
        ? /cadcraft: wgpu backend=BrowserWebGpu stencil=None/
        : /cadcraft: wgpu backend=Gl stencil=None/;
      const gpuRun = await runOne({}, expectedOn);
      const cpuRun = await runOne({ CADCRAFT_STENCIL: '0' }, expectedOff);

      // 1. Prove GPU stencil split_viewport bypassed CPU PolyClip (`perf.prims` drops by >= 30 model lines).
      assert.ok(
        cpuRun.prims >= gpuRun.prims + 30,
        `expected GPU stencil MSPACE skip_viewport to drop CPU list prims (gpu=${gpuRun.prims}, cpu=${cpuRun.prims})`,
      );
      // 2. Prove exterior of pentagon is clean paper white and interior has red grid ink on GPU stencil.
      assert.ok(gpuRun.insideRed >= 30, `GPU stencil pentagon interior missing ink: ${JSON.stringify({ ...gpuRun, sample: undefined })}`);
      assert.ok(
        gpuRun.outsideRed <= 5 && gpuRun.outsidePaper / gpuRun.outsideTotal > 0.95,
        `GPU stencil pentagon exterior not clean paper: ${JSON.stringify({ ...gpuRun, sample: undefined })}`,
      );
      assert.ok(cpuRun.insideRed >= 30 && cpuRun.outsideRed <= 5, `CPU PolyClip reference failed: ${JSON.stringify({ ...cpuRun, sample: undefined })}`);
      // 3. Diff GPU stencil screenshot vs CPU PolyClip reference across the pentagon bounding box.
      const n = Math.min(gpuRun.sample.length, cpuRun.sample.length);
      assert.ok(n >= 3000, `too few sampled pixels for diff: ${n}`);
      let diffPx = 0;
      const totalPx = Math.floor(n / 3);
      for (let i = 0; i + 2 < n; i += 3) {
        if (
          Math.abs(gpuRun.sample[i] - cpuRun.sample[i]) > 24 ||
          Math.abs(gpuRun.sample[i + 1] - cpuRun.sample[i + 1]) > 24 ||
          Math.abs(gpuRun.sample[i + 2] - cpuRun.sample[i + 2]) > 24
        ) {
          diffPx++;
        }
      }
      const diffRatio = diffPx / totalPx;
      assert.ok(diffRatio < 0.03, `GPU stencil vs CPU PolyClip pixel diff too large: ${(diffRatio * 100).toFixed(2)}% (${diffPx}/${totalPx})`);
    };

    if (browserName === 'chromium') {
      webgpuChromium = await chromium.launch({ args: WEBGPU_SWITCHES });
      await step('CADCraft launches in Chinese via display.launch on Chromium WebGPU, opens DWG/DWT, saves 12+2, selects portal open/save, and stays idle 10 s', () =>
        verifyRun(webgpuChromium, { frame: false, launch: true, expectedBackend: 'webgpu', checkPortal: true, checkIdle: true, checkGuiDwg: true }));
      await step('CADCraft renders on Chromium WebGPU in an isolated frame with Depth24PlusStencil8', () =>
        verifyRun(webgpuChromium, { frame: true, launch: false, expectedBackend: 'webgpu' }));
      await step('CADCraft clips Layout1 polygonal viewport on GPU (Depth24PlusStencil8 vs CADCRAFT_STENCIL=0 pixel diff on Chromium WebGPU)',
        verifyStencilDiff(webgpuChromium, 'webgpu'));
      await step('CADCraft uses Chromium GLES (WebGL 2) when forced via H5BOX_FORCE_GL and clips Layout1 polygonal viewport on GPU',
        verifyStencilDiff(webgpuChromium, 'forced-gl', { H5BOX_FORCE_GL: '1' }));
      await step('CADCraft handles portal Response(2) and missing session bus without hanging and can reopen dialogs', async () => {
        // Case 1: handler receives open request on the page, then unregisters without answering -> portal replies Response(2);
        // verify pending_pick clears deterministically and a follow-up ui.saveas reopens through the portal.
        await withPage(webgpuChromium, false, async (p) => {
          await writeBytes(p, SAMPLE_DXF_PATH, makeSampleDxf());
          await startCadCraft(p, SAMPLE_DXF_PATH, false);
          const w = await paintedWindow(p, `${DOC_NAME} — CAD`);
          await waitDisplayReady(p, w.pid);
          const baseTids = await stableBaseTids(p, w.pid);

          await p.evaluate(() => {
            window.cadResp2Asks = [];
            window.stopCadResp2Ask = window.box.display.onFileAsk((ask, signal) => {
              const entry = { kind: ask.kind, aborted: false };
              signal.addEventListener('abort', () => { entry.aborted = true; });
              window.cadResp2Asks.push(entry);
              return new Promise(() => {}); // held until stopCadResp2Ask() unregisters -> Response(2)
            });
          });
          const inv1 = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.open"}']);
          assert.equal(inv1.exitCode, 0, JSON.stringify(inv1));
          assert.equal(JSON.parse(inv1.stdout).ok, true, inv1.stdout);
          await waitFor(() => p.evaluate(() => window.cadResp2Asks.length), (n) => n === 1, 'portal receives open request before Response(2)', 15000, 50);
          assert.equal(await p.evaluate(() => window.cadResp2Asks[0].kind), 'open');

          // Unregistering the active handler makes FilePortal emit Response(2) and abort the pending signal.
          await p.evaluate(() => window.stopCadResp2Ask());
          await waitFor(() => p.evaluate(() => window.cadResp2Asks[0].aborted === true), Boolean, 'Response(2) aborts held portal ask', 15000, 50);
          await waitDialogThreadExit(p, w.pid, baseTids, 'Response(2) open');

          // Register a fresh handler and invoke ui.saveas ONCE: proves pending_pick cleared and CADCraft can reopen a dialog.
          await p.evaluate(() => {
            window.cadReopenAsks = [];
            window.stopCadReopenAsk = window.box.display.onFileAsk((ask) => {
              window.cadReopenAsks.push({ kind: ask.kind });
              return { cancel: true };
            });
          });
          const inv2 = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.saveas"}']);
          assert.equal(inv2.exitCode, 0, JSON.stringify(inv2));
          assert.equal(JSON.parse(inv2.stdout).ok, true, inv2.stdout);
          await waitFor(() => p.evaluate(() => window.cadReopenAsks.length), (n) => n === 1, 'portal receives follow-up ui.saveas after Response(2)', 15000, 50);
          assert.equal(await p.evaluate(() => window.cadReopenAsks[0].kind), 'save');
          await waitDialogThreadExit(p, w.pid, baseTids, 'reopened saveas after Response(2)');
          await p.evaluate(() => window.stopCadReopenAsk());

          const pong = await runCtl(p, ['--pid', String(w.pid), 'ping']);
          assert.equal(pong.exitCode, 0, `hung after portal Response(2): ${JSON.stringify(pong)}`);
          const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit']);
          assert.equal(quit.exitCode, 0, JSON.stringify(quit));
          assert.equal((await cadCraftResult(p)).exitCode, 0);
        });
        // Case 2: nonexistent session bus socket -> cadcraft.log records concrete D-Bus connection failure,
        // pending_pick clears, and a follow-up ui.saveas attempts D-Bus again instead of refusing or hanging.
        await withPage(webgpuChromium, false, async (p) => {
          await writeBytes(p, SAMPLE_DXF_PATH, makeSampleDxf());
          await startCadCraft(p, SAMPLE_DXF_PATH, false, { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/no-such-bus' });
          const w = await paintedWindow(p, `${DOC_NAME} — CAD`);
          await waitDisplayReady(p, w.pid);
          const baseTids = await stableBaseTids(p, w.pid);
          const countBusErrors = async () => ((await readCadLog(p)).match(LINE_DBUS_CONNECT_FAIL) ?? []).length;

          const inv1 = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.open"}']);
          assert.equal(inv1.exitCode, 0, JSON.stringify(inv1));
          assert.equal(JSON.parse(inv1.stdout).ok, true, inv1.stdout);
          const count1 = await waitFor(countBusErrors, (n) => n >= 1, 'cadcraft.log records D-Bus connection failure on ui.open', 15000, 50);
          await waitDialogThreadExit(p, w.pid, baseTids, 'no-bus ui.open');

          const inv2 = await runCtl(p, ['--pid', String(w.pid), 'ui.menu.invoke', '{"command":"ui.saveas"}']);
          assert.equal(inv2.exitCode, 0, JSON.stringify(inv2));
          assert.equal(JSON.parse(inv2.stdout).ok, true, inv2.stdout);
          await waitFor(countBusErrors, (n) => n >= count1 + 1, 'cadcraft.log records second D-Bus failure on follow-up ui.saveas', 15000, 50);
          await waitDialogThreadExit(p, w.pid, baseTids, 'no-bus ui.saveas');

          const pong = await runCtl(p, ['--pid', String(w.pid), 'ping']);
          assert.equal(pong.exitCode, 0, `hung without session bus: ${JSON.stringify(pong)}`);
          const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit']);
          assert.equal(quit.exitCode, 0, JSON.stringify(quit));
          assert.equal((await cadCraftResult(p)).exitCode, 0);
        });
      });
      await step('CADCraft falls back to English for de_DE/ko_KR and maps zh_TW to Simplified Chinese', async () => {
        for (const [lang, expectZh] of [['de_DE.UTF-8', false], ['ko_KR.UTF-8', false], ['zh_TW.UTF-8', true]]) {
          await withPage(webgpuChromium, false, async (p) => {
            await writeBytes(p, SAMPLE_DXF_PATH, makeSampleDxf());
            await startCadCraft(p, SAMPLE_DXF_PATH, false, { LANG: lang });
            const w = await paintedWindow(p, `${DOC_NAME} — CAD`);
            await waitDisplayReady(p, w.pid);
            const elems = await runCtl(p, ['--pid', String(w.pid), 'ui.elements'], { LANG: lang });
            assert.equal(elems.exitCode, 0, JSON.stringify(elems));
            if (expectZh) {
              assert.ok(elems.stdout.includes('新图形') && elems.stdout.includes('另存为'), `${lang}: ${elems.stdout.slice(0, 400)}`);
            } else {
              assert.ok(elems.stdout.includes('New Drawing') && elems.stdout.includes('Save As'), `${lang}: ${elems.stdout.slice(0, 400)}`);
              assert.ok(!elems.stdout.includes('新图形') && !elems.stdout.includes('Neue Zeichnung'), `${lang}: ${elems.stdout.slice(0, 400)}`);
            }
            const quit = await runCtl(p, ['--pid', String(w.pid), 'app.quit'], { LANG: lang });
            assert.equal(quit.exitCode, 0, JSON.stringify(quit));
            assert.equal((await cadCraftResult(p)).exitCode, 0);
          });
        }
      });
    } else {
      await step('CADCraft falls back to Firefox WebGL 2 via display.launch, opens DWG/DWT, saves 12+2, selects portal open/save, and stays idle 10 s', () =>
        verifyRun(browser, { frame: false, launch: true, expectedBackend: 'fallback-gl', checkPortal: true, checkIdle: true, checkGuiDwg: true }));
      await step('CADCraft falls back to Firefox WebGL 2 in an isolated frame with Depth24PlusStencil8', () =>
        verifyRun(browser, { frame: true, launch: false, expectedBackend: 'fallback-gl' }));
      await step('CADCraft clips Layout1 polygonal viewport on GPU (Depth24PlusStencil8 vs CADCRAFT_STENCIL=0 pixel diff on Firefox WebGL 2)',
        verifyStencilDiff(browser, 'fallback-gl'));
    }
  } finally {
    await webgpuChromium?.close();
    await extraFirefox?.close();
    await pages.close();
    fs.rmSync(path.join(root, image), { force: true });
  }
}
