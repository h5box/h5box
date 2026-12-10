#!/usr/bin/env node
// Public CI benchmark driver for h5box.
// Runs same-host paired AB/BA benchmarks (Native Linux on /dev/shm tmpfs vs h5box in Chromium,
// Firefox [Phase 4 interface], or Node host [local verification]), plus browser-only startup
// and desktop first-paint benchmarks.
//
// Usage:
//   node bench/ci/run-ci.mjs [--browser chromium|firefox|node] [--parts startup,desktop,...]
//     [--reps 5] [--warmup 1] [--startup-reps 7] [--startup-warmup 1] [--scale full|small]
//     [--out out/run-chromium.json] [--summary-out out/summary.md] [--apps-meta <path>]
//     [--python-native <path>] [--allow-system-python] [--trigger weekly|release|manual|local]

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer as createDemoServer } from '../../scripts/serve.mjs';
import { serveHostFiles } from '../../tests/e2e/host-files.mjs';
import {
  NOISE_IQR_PCT,
  SCHEMA_VERSION,
  STEAL_NOISY_PCT,
  buildBenchmarkEntry,
  buildSummary,
  renderMarkdownSummary,
  round,
  validateRunData,
} from './stats.mjs';
import { KERNEL_SUMS, WORKLOADS } from './workloads.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, '..');
const ROOT = path.resolve(BENCH, '..');

const ALL_BROWSER_PARTS = ['startup', 'desktop', 'kernels', 'tools', 'kernel', 'python', 'nodejs'];
const ALL_NODE_PARTS = ['kernels', 'tools', 'kernel', 'python', 'nodejs'];

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const h = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function cmdFirstLine(file, args, env = process.env) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n')[0] || null;
  } catch {
    return null;
  }
}

function readCpuModel() {
  try {
    const m = /^model name\s*:\s*(.+)$/m.exec(fs.readFileSync('/proc/cpuinfo', 'utf8'));
    if (m) return m[1].trim();
  } catch {}
  return os.cpus()[0]?.model?.trim() || 'unknown';
}

function readOsPrettyName() {
  try {
    const raw = fs.readFileSync('/etc/os-release', 'utf8');
    const m = /^PRETTY_NAME=(.*)$/m.exec(raw);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  } catch {}
  return `${os.type()} ${os.release()}`;
}

function readProcStatCpu() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0] || '';
    const fields = line.trim().split(/\s+/).slice(1).map(Number);
    if (fields.length >= 8 && fields.every(Number.isFinite)) {
      const total = fields.reduce((a, b) => a + b, 0);
      const steal = fields[7] ?? 0;
      return { total, steal };
    }
  } catch {}
  return null;
}

function computeStealPct(before, after) {
  if (!before || !after) return null;
  const dTotal = after.total - before.total;
  const dSteal = after.steal - before.steal;
  if (dTotal <= 0) return 0;
  return round((dSteal / dTotal) * 100, 2);
}

function detectNativeTmpBase() {
  try {
    if (fs.existsSync('/dev/shm') && fs.statSync('/dev/shm').isDirectory()) {
      fs.accessSync('/dev/shm', fs.constants.W_OK | fs.constants.R_OK);
      return '/dev/shm';
    }
  } catch {}
  return os.tmpdir();
}

function readGitHeadFallback(repoRoot) {
  try {
    const head = fs.readFileSync(path.join(repoRoot, '.git/HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/i.test(head)) return { commit: head, ref: 'HEAD' };
    const m = /^ref:\s*(.+)$/.exec(head);
    if (m) {
      const ref = m[1].trim();
      const refPath = path.join(repoRoot, '.git', ref);
      if (fs.existsSync(refPath)) return { commit: fs.readFileSync(refPath, 'utf8').trim(), ref };
      const packed = path.join(repoRoot, '.git/packed-refs');
      if (fs.existsSync(packed)) {
        for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
          const pm = /^([0-9a-f]{40})\s+(.+)$/.exec(line.trim());
          if (pm && pm[2] === ref) return { commit: pm[1], ref };
        }
      }
      return { commit: null, ref };
    }
  } catch {}
  return { commit: null, ref: null };
}

function resolveTrigger(explicit) {
  if (explicit) return explicit;
  const ev = process.env.GITHUB_EVENT_NAME;
  if (ev === 'release') return 'release';
  if (ev === 'schedule') return 'weekly';
  if (ev === 'workflow_dispatch') return 'manual';
  return 'local';
}

function parseMeasurementLines(part, text) {
  const rows = [];
  const info = {};
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const f = raw.trim().split(/\s+/);
    if (!f[0]) continue;
    if (f[0].startsWith('info-')) {
      info[f[0].slice(5)] = f.slice(1).join(' ');
    } else if (part === 'kernels' && f.length === 3 && KERNEL_SUMS[f[0]] && /^[\d.]+$/.test(f[2])) {
      rows.push({ name: f[0], ms: Number(f[2]), check: f[1] });
    } else if (part !== 'kernels' && f.length >= 2 && /^[\d.]+$/.test(f[1])) {
      rows.push({ name: f[0], ms: Number(f[1]), check: f[2] ?? '' });
    }
  }
  return { rows, info };
}

/**
 * Starts a local loopback server wrapping scripts/serve.mjs for demo/ plus virtual
 * /__bench__/ endpoints for minimal boot() harness and browser benchmark runner.
 */
async function startBenchServer(demoDir, distDir) {
  const demoServer = createDemoServer(demoDir);
  const demoHandler = demoServer.listeners('request')[0];

  const BOOT_HTML = `<!doctype html>
<meta charset="utf-8" />
<title>h5box boot bench</title>
<script type="module">
  import { boot } from '/__bench__/dist/h5box.js';
  const params = new URLSearchParams(location.search);
  const rootfs = params.get('rootfs') || '/rootfs.h5img';
  try {
    const box = await boot({ rootfs });
    const readyMs = performance.now();
    const res = await box.exec('echo hi', { timeoutMs: 60000 });
    const firstExecMs = performance.now();
    if (res.exitCode !== 0 || res.stdout.trim() !== 'hi') {
      throw new Error('first exec failed: ' + JSON.stringify(res));
    }
    await box.shutdown();
    window.__benchResult = { ok: true, readyMs, firstExecMs };
  } catch (err) {
    window.__benchResult = { ok: false, error: String(err?.stack || err) };
  }
</script>`;

  const RUNNER_HTML = `<!doctype html>
<meta charset="utf-8" />
<title>h5box ci bench runner</title>
<script type="module">
  import { boot } from '/__bench__/dist/h5box.js';
  window.__benchBoot = boot;
  window.__benchRunnerReady = true;
</script>`;

  const DIST_TYPES = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
    '.html': 'text/html; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
  };

  let traffic = { totalBytes: 0, requests: 0, h5imgBytes: 0, h5imgRequests: 0, notModified: 0 };
  const resetTraffic = () => {
    traffic = { totalBytes: 0, requests: 0, h5imgBytes: 0, h5imgRequests: 0, notModified: 0 };
  };
  const getTraffic = () => ({ ...traffic });

  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const isH5img = pathname.endsWith('.h5img');
    let sent = 0;
    for (const m of ['write', 'end']) {
      const orig = res[m].bind(res);
      res[m] = (chunk, ...rest) => {
        if (chunk && typeof chunk !== 'function') sent += Buffer.byteLength(chunk);
        return orig(chunk, ...rest);
      };
    }
    res.on('finish', () => {
      traffic.requests++;
      traffic.totalBytes += sent;
      if (res.statusCode === 304) traffic.notModified++;
      if (isH5img) {
        traffic.h5imgRequests++;
        traffic.h5imgBytes += sent;
      }
    });

    if (pathname === '/__bench__/boot.html' || pathname === '/__bench__/runner.html') {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(pathname.endsWith('boot.html') ? BOOT_HTML : RUNNER_HTML);
      return;
    }

    if (pathname.startsWith('/__bench__/dist/')) {
      const rel = pathname.slice('/__bench__/dist/'.length);
      const file = path.normalize(path.join(distDir, rel));
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'no-cache');
      if (!file.startsWith(distDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const st = fs.statSync(file);
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      res.setHeader('ETag', etag);
      res.setHeader('Content-Type', DIST_TYPES[path.extname(file)] || 'application/octet-stream');
      const inm = (req.headers['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (inm.includes(etag) || inm.includes('*')) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.setHeader('Content-Length', st.size);
      fs.createReadStream(file).pipe(res);
      return;
    }

    demoHandler(req, res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    resetTraffic,
    getTraffic,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Measures startup (category 1) in isolated browser contexts (1 warmup + N formal rounds). */
async function measureStartup(browser, server, { reps, warmup }) {
  const coldReady = [], warmReady = [], coldExec = [], warmExec = [], coldPrompt = [], warmPrompt = [];
  const coldBootTraffic = [], warmBootTraffic = [], coldPromptTraffic = [], warmPromptTraffic = [];

  for (let r = -warmup + 1; r <= reps; r++) {
    const keep = r > 0;
    // A: minimal boot() + first exec
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        const page = await ctx.newPage();
        server.resetTraffic();
        await page.goto(`${server.origin}/__bench__/boot.html?rootfs=/rootfs.h5img`);
        await page.waitForFunction(() => Boolean(window.__benchResult), null, { timeout: 120_000, polling: 16 });
        const c = await page.evaluate(() => window.__benchResult);
        const cTr = server.getTraffic();
        if (!c.ok) throw new Error(`boot cold failed: ${c.error}`);

        server.resetTraffic();
        await page.reload();
        await page.waitForFunction(() => Boolean(window.__benchResult), null, { timeout: 120_000, polling: 16 });
        const w = await page.evaluate(() => window.__benchResult);
        const wTr = server.getTraffic();
        if (!w.ok) throw new Error(`boot warm failed: ${w.error}`);

        if (keep) {
          coldReady.push(c.readyMs);
          coldExec.push(c.firstExecMs);
          warmReady.push(w.readyMs);
          warmExec.push(w.firstExecMs);
          coldBootTraffic.push(cTr);
          warmBootTraffic.push(wTr);
        }
        process.stderr.write(`startup[boot] ${keep ? `rep ${r}/${reps}` : 'warmup'}: cold ${c.readyMs.toFixed(0)}/${c.firstExecMs.toFixed(0)} ms, warm ${w.readyMs.toFixed(0)}/${w.firstExecMs.toFixed(0)} ms\n`);
      } finally {
        await ctx.close();
      }
    }

    // B: dev.html to shell prompt
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      try {
        const page = await ctx.newPage();
        const waitPrompt = async () =>
          await page.waitForFunction(
            () => {
              const b = window.xterm?.buffer?.active;
              if (!b) return false;
              for (let i = 0; i < b.length; i++) {
                if (/root@h5box.*# /.test(b.getLine(i).translateToString(true))) return performance.now();
              }
              return false;
            },
            null,
            { timeout: 120_000, polling: 16 },
          ).then((h) => h.jsonValue());

        server.resetTraffic();
        await page.goto(`${server.origin}/dev.html`);
        const cMs = await waitPrompt();
        const cTr = server.getTraffic();
        await page.evaluate(() => window.h5box?.sync?.()).catch(() => {});

        server.resetTraffic();
        await page.reload();
        const wMs = await waitPrompt();
        const wTr = server.getTraffic();

        if (keep) {
          coldPrompt.push(cMs);
          warmPrompt.push(wMs);
          coldPromptTraffic.push(cTr);
          warmPromptTraffic.push(wTr);
        }
        process.stderr.write(`startup[shell] ${keep ? `rep ${r}/${reps}` : 'warmup'}: cold ${cMs.toFixed(0)} ms (${(cTr.totalBytes / 1024).toFixed(0)} KiB), warm ${wMs.toFixed(0)} ms (${(wTr.totalBytes / 1024).toFixed(0)} KiB)\n`);
      } finally {
        await ctx.close();
      }
    }
  }

  return [
    { id: 'startup/boot-ready-cold', h5boxSamples: coldReady, transferSamples: coldBootTraffic },
    { id: 'startup/boot-ready-warm', h5boxSamples: warmReady, transferSamples: warmBootTraffic },
    { id: 'startup/boot-first-exec-cold', h5boxSamples: coldExec, transferSamples: coldBootTraffic },
    { id: 'startup/boot-first-exec-warm', h5boxSamples: warmExec, transferSamples: warmBootTraffic },
    { id: 'startup/boot-shell-prompt-cold', h5boxSamples: coldPrompt, transferSamples: coldPromptTraffic },
    { id: 'startup/boot-shell-prompt-warm', h5boxSamples: warmPrompt, transferSamples: warmPromptTraffic },
  ];
}

/** Measures desktop first paint (category 2) with MutationObserver sub-ms timing. */
async function measureDesktop(browser, server, { reps, warmup }) {
  const coldReady = [], warmReady = [], coldGone = [], warmGone = [];
  const coldTraffic = [], warmTraffic = [];

  const installObserver = () => {
    window.__deskTimes = { readyMs: null, goneMs: null };
    const check = () => {
      const root = document.documentElement;
      if (!root) return;
      const st = root.dataset.state;
      if (st === 'ready' && window.__deskTimes.readyMs === null) {
        window.__deskTimes.readyMs = performance.now();
      }
      if (st === 'ready' && !document.getElementById('splash') && window.__deskTimes.goneMs === null) {
        window.__deskTimes.goneMs = performance.now();
      }
    };
    const mo = new MutationObserver(check);
    mo.observe(document, { attributes: true, attributeFilter: ['data-state'], childList: true, subtree: true });
    document.addEventListener('DOMContentLoaded', check, { once: true });
    check();
  };

  for (let r = -warmup + 1; r <= reps; r++) {
    const keep = r > 0;
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    try {
      await ctx.addInitScript(installObserver);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(String(e)));

      const waitDone = async (label) => {
        await page.waitForFunction(
          () => {
            const st = document.documentElement?.dataset?.state;
            if (st === 'failed') return true;
            if (st === 'ready' && !document.getElementById('splash')) {
              if (window.__deskTimes) {
                if (window.__deskTimes.readyMs === null) window.__deskTimes.readyMs = performance.now();
                if (window.__deskTimes.goneMs === null) window.__deskTimes.goneMs = performance.now();
              }
              return true;
            }
            return false;
          },
          null,
          { timeout: 120_000, polling: 16 },
        );
        const res = await page.evaluate(() => ({
          state: document.documentElement.dataset.state,
          step: document.getElementById('step')?.textContent ?? null,
          detail: document.getElementById('detail')?.textContent ?? null,
          ...window.__deskTimes,
        }));
        if (res.state !== 'ready') throw new Error(`desktop ${label} failed: ${JSON.stringify(res)}`);
        if (errors.length) throw new Error(`desktop ${label} pageerror: ${errors.join('; ')}`);
        return res;
      };

      server.resetTraffic();
      await page.goto(`${server.origin}/?lang=en`);
      const c = await waitDone('cold');
      const cTr = server.getTraffic();
      await page.evaluate(() => window.h5box?.sync?.()).catch(() => {});

      server.resetTraffic();
      await page.reload();
      const w = await waitDone('warm');
      const wTr = server.getTraffic();

      if (keep) {
        coldReady.push(c.readyMs);
        coldGone.push(c.goneMs);
        warmReady.push(w.readyMs);
        warmGone.push(w.goneMs);
        coldTraffic.push(cTr);
        warmTraffic.push(wTr);
      }
      process.stderr.write(`desktop ${keep ? `rep ${r}/${reps}` : 'warmup'}: cold ${c.readyMs.toFixed(0)}/${c.goneMs.toFixed(0)} ms (${cTr.h5imgRequests} .h5img), warm ${w.readyMs.toFixed(0)}/${w.goneMs.toFixed(0)} ms (${wTr.h5imgRequests} .h5img)\n`);
    } finally {
      await ctx.close();
    }
  }

  return [
    { id: 'desktop/desktop-ready-cold', h5boxSamples: coldReady, transferSamples: coldTraffic },
    { id: 'desktop/desktop-ready-warm', h5boxSamples: warmReady, transferSamples: warmTraffic },
    { id: 'desktop/desktop-splash-gone-cold', h5boxSamples: coldGone, transferSamples: coldTraffic },
    { id: 'desktop/desktop-splash-gone-warm', h5boxSamples: warmGone, transferSamples: warmTraffic },
  ];
}

/** Creates tar bundles for staging into browser boxes (core for cats 3-6, node for cat 7). */
function prepareStageTars({ needCore, needNode, kernelsWasm, viteDir, standinsDir }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-bench-stage-'));
  const tars = {};

  if (needCore) {
    const coreDir = path.join(tmpDir, 'core');
    fs.mkdirSync(path.join(coreDir, 'py'), { recursive: true });
    fs.copyFileSync(path.join(BENCH, 'suite.sh'), path.join(coreDir, 'suite.sh'));
    fs.copyFileSync(path.join(BENCH, 'py/bench.py'), path.join(coreDir, 'py/bench.py'));
    if (kernelsWasm && fs.existsSync(kernelsWasm)) {
      fs.copyFileSync(kernelsWasm, path.join(coreDir, 'kernels.wasm'));
    }
    const coreTar = path.join(tmpDir, 'core.tar');
    execFileSync('tar', ['-cf', coreTar, '-C', coreDir, '.']);
    tars['/core.tar'] = coreTar;
  }

  if (needNode) {
    const nodeDir = path.join(tmpDir, 'node');
    fs.mkdirSync(nodeDir, { recursive: true });
    fs.copyFileSync(path.join(HERE, 'node-bench.mjs'), path.join(nodeDir, 'node-bench.mjs'));
    if (viteDir && fs.existsSync(viteDir)) {
      const viteDist = path.join(viteDir, 'dist');
      const vitePacked = path.join(viteDir, '.packed');
      fs.cpSync(viteDir, path.join(nodeDir, 'vite'), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => src !== viteDist && src !== vitePacked,
      });
    }
    const tsSrc = standinsDir ? path.join(standinsDir, 'node_modules/typescript') : '';
    if (tsSrc && fs.existsSync(path.join(tsSrc, 'lib/tsc.js'))) {
      fs.mkdirSync(path.join(nodeDir, 'typescript/lib'), { recursive: true });
      fs.copyFileSync(path.join(tsSrc, 'package.json'), path.join(nodeDir, 'typescript/package.json'));
      for (const f of fs.readdirSync(path.join(tsSrc, 'lib'))) {
        if (f === 'tsc.js' || f === '_tsc.js' || (f.startsWith('lib.') && f.endsWith('.d.ts'))) {
          fs.copyFileSync(path.join(tsSrc, 'lib', f), path.join(nodeDir, 'typescript/lib', f));
        }
      }
    }
    const nodeTar = path.join(tmpDir, 'node.tar');
    execFileSync('tar', ['-cf', nodeTar, '-C', nodeDir, '.']);
    tars['/node.tar'] = nodeTar;
  }

  return {
    tars,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

/** Browser-hosted h5box executor for categories 3-7. */
async function createBrowserBoxRunner(browser, server, hostFiles, { needCore, needNode }) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${server.origin}/__bench__/runner.html`);
  await page.waitForFunction(() => window.__benchRunnerReady === true, null, { timeout: 60_000 });
  const userAgent = await page.evaluate(() => navigator.userAgent);

  const bootAndStage = async (key, tarPath, jsExecutables) => {
    await page.evaluate(
      async ({ key, origin, tarPath, jsExecutables }) => {
        const box = await window.__benchBoot({ rootfs: '/rootfs.h5img', jsExecutables });
        window[key] = box;
        const res = await fetch(origin + tarPath);
        if (!res.ok) throw new Error(`fetch ${tarPath}: HTTP ${res.status}`);
        await box.writeFile('/tmp/stage.tar', new Uint8Array(await res.arrayBuffer()));
        const u = await box.exec(['/bin/sh', '-c', 'mkdir -p /opt/bench && busybox tar -xf /tmp/stage.tar -C /opt/bench && rm -f /tmp/stage.tar && chmod +x /opt/bench/suite.sh 2>/dev/null || true; chmod +x /opt/bench/kernels.wasm 2>/dev/null || true'], { timeoutMs: 300_000 });
        if (u.exitCode !== 0) throw new Error(`unpack ${tarPath}: ${u.stderr}`);
      },
      { key, origin: hostFiles.origin, tarPath, jsExecutables },
    );
  };

  if (needCore) await bootAndStage('__coreBox', '/core.tar', false);
  if (needNode) await bootAndStage('__nodeBox', '/node.tar', true);

  const execIn = async (key, argv, env = {}) => {
    const r = await page.evaluate(
      async ({ key, argv, env }) => {
        const t0 = performance.now();
        const res = await window[key].exec(argv, { env, timeoutMs: 600_000 });
        return { wall: performance.now() - t0, status: res.exitCode, out: res.stdout, err: res.stderr };
      },
      { key, argv, env },
    );
    return r;
  };

  const probeVersion = async (key, argv) => {
    const r = await execIn(key, argv);
    if (r.status !== 0) return null;
    return (r.out || r.err || '').trim().split('\n')[0] || null;
  };

  return {
    userAgent,
    runPart: async (part, { scale, hasVite, hasTsc }) => {
      if (part === 'kernels') return await execIn('__coreBox', ['/opt/bench/kernels.wasm', 'all']);
      if (part === 'tools') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '-', 'ci-tools'], { BENCH_SCALE: scale });
      if (part === 'kernel') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '-', 'ci-kernel'], { BENCH_SCALE: scale });
      if (part === 'python') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '/usr/bin/python3', 'ci-python'], { BENCH_SCALE: scale });
      if (part === 'nodejs') {
        const args = ['/opt/bench/node-bench.mjs', '--scale', scale, '--tmpdir', '/tmp'];
        if (hasVite) args.push('--vite-dir', '/opt/bench/vite');
        if (hasTsc) args.push('--tsc-js', '/opt/bench/typescript/lib/tsc.js');
        return await execIn('__nodeBox', ['/usr/bin/node', ...args]);
      }
      throw new Error(`unsupported part: ${part}`);
    },
    versions: async () => ({
      pythonBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/python3', '--version']) : null,
      nodeBox: needNode ? await probeVersion('__nodeBox', ['/usr/bin/node', '--version']) : null,
      bashBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/bash', '-c', 'echo "${BASH_VERSION%%(*}"']) : null,
      gawkBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/gawk', '--version']) : null,
      gitBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/git', '--version']) : null,
    }),
    close: async () => {
      await page.evaluate(async () => {
        if (window.__coreBox) await window.__coreBox.shutdown().catch(() => {});
        if (window.__nodeBox) await window.__nodeBox.shutdown().catch(() => {});
      }).catch(() => {});
      await ctx.close();
      if (pageErrors.length) throw new Error(`runner page errors: ${pageErrors.join('; ')}`);
    },
  };
}

/** Node-host h5box executor (for local verification without Playwright). */
function createNodeBoxRunner({ rootfsPath, kernelsWasm, viteDir, standinsDir }) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS;

  const invokeBox = (extraArgs, progArgs, envExtra = {}) => {
    const args = [path.join(ROOT, 'bin/h5box.mjs'), '--rootfs', rootfsPath, ...extraArgs, ...progArgs];
    const t0 = performance.now();
    const r = spawnSync(process.execPath, args, {
      cwd: ROOT,
      env: { ...cleanEnv, ...envExtra },
      encoding: 'utf8',
      maxBuffer: 1 << 27,
      timeout: 600_000,
    });
    return { wall: performance.now() - t0, status: r.status, out: (r.stdout || '').replace(/\r/g, ''), err: r.stderr || '' };
  };

  const probe = (extra, prog) => {
    const r = invokeBox(extra, prog);
    return r.status === 0 ? r.out.trim().split('\n')[0] || null : null;
  };

  const nodeWork = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-node-mount-'));
  const viteMount = viteDir && fs.existsSync(viteDir) ? path.join(nodeWork, 'vite') : null;
  if (viteMount) {
    const viteDist = path.join(viteDir, 'dist');
    const vitePacked = path.join(viteDir, '.packed');
    fs.cpSync(viteDir, viteMount, { recursive: true, verbatimSymlinks: true, filter: (s) => s !== viteDist && s !== vitePacked });
  }
  const tsSrc = standinsDir ? path.join(standinsDir, 'node_modules/typescript') : '';
  const tsMount = tsSrc && fs.existsSync(path.join(tsSrc, 'lib/tsc.js')) ? tsSrc : null;

  return {
    userAgent: `Node.js ${process.version} (host CLI)`,
    runPart: async (part, { scale, hasVite, hasTsc }) => {
      if (part === 'kernels') {
        const dir = path.dirname(kernelsWasm);
        const base = path.basename(kernelsWasm);
        return invokeBox(['--mount', `${dir}:/benchbin`], [`/benchbin/${base}`, 'all']);
      }
      if (part === 'tools') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box - ci-tools`]);
      if (part === 'kernel') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box - ci-kernel`]);
      if (part === 'python') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box /usr/bin/python3 ci-python`]);
      if (part === 'nodejs') {
        const mounts = ['--js-executables', '--mount', `${BENCH}:/bench`];
        const args = ['/usr/bin/node', '/bench/ci/node-bench.mjs', '--scale', scale, '--tmpdir', '/tmp'];
        if (hasVite && viteMount) {
          mounts.push('--copy', `${viteMount}:/bench-vite`);
          args.push('--vite-dir', '/bench-vite');
        }
        if (hasTsc && tsMount) {
          mounts.push('--copy', `${tsMount}:/bench-ts`);
          args.push('--tsc-js', '/bench-ts/lib/tsc.js');
        }
        return invokeBox(mounts, args);
      }
      throw new Error(`unsupported part: ${part}`);
    },
    versions: async () => ({
      pythonBox: probe([], ['/usr/bin/python3', '--version']),
      nodeBox: probe(['--js-executables'], ['/usr/bin/node', '--version']),
      bashBox: probe([], ['/usr/bin/bash', '-c', 'echo "${BASH_VERSION%%(*}"']),
      gawkBox: probe([], ['/usr/bin/gawk', '--version']),
      gitBox: probe([], ['/usr/bin/git', '--version']),
    }),
    close: async () => {
      fs.rmSync(nodeWork, { recursive: true, force: true });
    },
  };
}

/** Native Linux executor (tmpfs under /dev/shm). */
function createNativeRunner({ nativeTmpBase, kernelsNative, pythonNative, viteDir, standinsDir }) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS;

  const nativeWork = fs.mkdtempSync(path.join(nativeTmpBase, 'h5bench-ci-nat-'));
  const viteCopy = viteDir && fs.existsSync(viteDir) ? path.join(nativeWork, 'vite') : null;
  if (viteCopy) {
    const viteDist = path.join(viteDir, 'dist');
    const vitePacked = path.join(viteDir, '.packed');
    fs.cpSync(viteDir, viteCopy, { recursive: true, verbatimSymlinks: true, filter: (s) => s !== viteDist && s !== vitePacked });
  }
  const tscJs = standinsDir && fs.existsSync(path.join(standinsDir, 'node_modules/typescript/lib/tsc.js'))
    ? path.join(standinsDir, 'node_modules/typescript/lib/tsc.js')
    : null;

  const execNative = (file, args, envExtra = {}) => {
    const t0 = performance.now();
    const r = spawnSync(file, args, {
      env: { ...cleanEnv, TMPDIR: nativeWork, ...envExtra },
      encoding: 'utf8',
      maxBuffer: 1 << 27,
      timeout: 600_000,
    });
    return { wall: performance.now() - t0, status: r.status, out: (r.stdout || '').replace(/\r/g, ''), err: r.stderr || '' };
  };

  return {
    runPart: (part, { scale, hasVite, hasTsc }) => {
      if (part === 'kernels') return execNative(kernelsNative, ['all']);
      if (part === 'tools') return execNative('bash', [path.join(BENCH, 'suite.sh'), 'native', '-', 'ci-tools'], { BENCH_SCALE: scale });
      if (part === 'kernel') return execNative('bash', [path.join(BENCH, 'suite.sh'), 'native', '-', 'ci-kernel'], { BENCH_SCALE: scale });
      if (part === 'python') return execNative('bash', [path.join(BENCH, 'suite.sh'), 'native', pythonNative, 'ci-python'], { BENCH_SCALE: scale });
      if (part === 'nodejs') {
        const args = [path.join(HERE, 'node-bench.mjs'), '--scale', scale, '--tmpdir', nativeWork];
        if (hasVite && viteCopy) args.push('--vite-dir', viteCopy);
        if (hasTsc && tscJs) args.push('--tsc-js', tscJs);
        return execNative(process.execPath, args);
      }
      throw new Error(`unsupported part: ${part}`);
    },
    cleanup: () => fs.rmSync(nativeWork, { recursive: true, force: true }),
  };
}

async function main() {
  const { values: opts } = parseArgs({
    options: {
      browser: { type: 'string', default: '' },
      host: { type: 'string', default: '' },
      parts: { type: 'string', default: '' },
      reps: { type: 'string', default: '5' },
      warmup: { type: 'string', default: '1' },
      'startup-reps': { type: 'string', default: '7' },
      'startup-warmup': { type: 'string', default: '1' },
      scale: { type: 'string', default: 'full' },
      out: { type: 'string', default: '' },
      'summary-out': { type: 'string', default: '' },
      'apps-meta': { type: 'string', default: '' },
      'apps-lock': { type: 'string', default: 'bench/apps.lock.json' },
      'python-native': { type: 'string', default: path.join(BENCH, '.cache/pys/cpython-3.14.10-linux-x86_64-gnu/bin/python3') },
      'allow-system-python': { type: 'boolean', default: false },
      'kernels-native': { type: 'string', default: path.join(BENCH, 'out/kernels.x86_64-linux-musl') },
      'kernels-wasm': { type: 'string', default: path.join(BENCH, 'out/kernels.wasm') },
      'vite-dir': { type: 'string', default: path.join(ROOT, 'node_modules/.cache/h5box-fixtures/vite') },
      'standins-dir': { type: 'string', default: path.join(ROOT, 'node_modules/.cache/h5box-fixtures/standins') },
      trigger: { type: 'string', default: '' },
      tag: { type: 'string', default: '' },
      'run-id': { type: 'string', default: '' },
      'run-url': { type: 'string', default: '' },
      repo: { type: 'string', default: '' },
    },
  });

  const browserChoice = opts.browser || opts.host || 'chromium';
  if (!['chromium', 'firefox', 'node'].includes(browserChoice)) {
    throw new Error(`--browser must be chromium, firefox or node (got ${browserChoice})`);
  }
  const isBrowser = browserChoice !== 'node';
  const scale = opts.scale === 'small' ? 'small' : 'full';
  const reps = Number(opts.reps);
  const warmup = Number(opts.warmup);
  const startupReps = Number(opts['startup-reps']);
  const startupWarmup = Number(opts['startup-warmup']);
  const defaultParts = isBrowser ? ALL_BROWSER_PARTS : ALL_NODE_PARTS;
  const parts = (opts.parts ? opts.parts.split(',') : defaultParts).filter(Boolean);
  for (const p of parts) {
    if (!ALL_BROWSER_PARTS.includes(p)) throw new Error(`unknown part: ${p}`);
    if (!isBrowser && (p === 'startup' || p === 'desktop')) {
      throw new Error(`part "${p}" requires a browser host (--browser chromium|firefox)`);
    }
  }

  const demoDir = path.join(ROOT, 'demo');
  const distDir = path.join(ROOT, 'dist');
  const rootfsPath = path.join(demoDir, 'rootfs.h5img');
  const desktopPath = path.join(demoDir, 'desktop.h5img');
  if (!fs.existsSync(rootfsPath)) throw new Error(`missing ${rootfsPath}: run \`npm run build\` first`);

  let pythonNative = opts['python-native'];
  if (parts.includes('python') && !fs.existsSync(pythonNative)) {
    if (opts['allow-system-python']) {
      pythonNative = cmdFirstLine('which', ['python3']) || 'python3';
      process.stderr.write(`warn: cached CPython 3.14.10 not found; using system python3 (${pythonNative})\n`);
    } else {
      throw new Error(`missing native CPython at ${pythonNative} (run uv python install or pass --allow-system-python)`);
    }
  }

  const kernelsNative = path.resolve(opts['kernels-native']);
  const kernelsWasm = path.resolve(opts['kernels-wasm']);
  if (parts.includes('kernels')) {
    if (!fs.existsSync(kernelsNative) || !fs.existsSync(kernelsWasm)) {
      throw new Error(`missing kernels binaries (${kernelsNative}, ${kernelsWasm}): run bench/build.sh first`);
    }
  }

  const viteDir = path.resolve(opts['vite-dir']);
  const standinsDir = path.resolve(opts['standins-dir']);
  const hasVite = fs.existsSync(path.join(viteDir, 'node_modules/vite/bin/vite.js'));
  const hasTsc = fs.existsSync(path.join(standinsDir, 'node_modules/typescript/lib/tsc.js'));
  if (parts.includes('nodejs') && scale === 'full' && (!hasVite || !hasTsc)) {
    throw new Error(`nodejs full run requires vite & standins fixtures (run \`node tools/nodejs/fetch-fixtures.mjs vite standins\`)`);
  }

  const startedAt = performance.now();
  const timestampUtc = new Date().toISOString();
  const nativeTmpBase = detectNativeTmpBase();
  const problems = [];

  // Load apps metadata if available (from fetch-apps.mjs or apps.lock.json).
  let appsMeta = {};
  if (opts['apps-meta'] && fs.existsSync(opts['apps-meta'])) {
    appsMeta = JSON.parse(fs.readFileSync(opts['apps-meta'], 'utf8'));
  } else if (fs.existsSync(path.resolve(ROOT, opts['apps-lock']))) {
    appsMeta = JSON.parse(fs.readFileSync(path.resolve(ROOT, opts['apps-lock']), 'utf8'));
  }

  let browser = null;
  let playwrightVersion = null;
  let browserVersion = null;
  let benchServer = null;
  let hostFiles = null;
  let stageCleanup = null;
  let boxRunner = null;
  let firefoxTmpDir = null;

  const nativeRunner = createNativeRunner({ nativeTmpBase, kernelsNative, pythonNative, viteDir: hasVite ? viteDir : '', standinsDir: hasTsc ? standinsDir : '' });

  const rawBrowserEntries = [];
  const pairedParts = parts.filter((p) => !['startup', 'desktop'].includes(p));
  const pairedStore = new Map(); // id -> { h5: [], nat: [], order: [], check: '', checkOk: true }
  const ensureStore = (id) => {
    if (!pairedStore.has(id)) pairedStore.set(id, { h5: [], nat: [], order: [], check: '', checkOk: true });
    return pairedStore.get(id);
  };

  let cpuBefore = null;
  let cpuAfter = null;

  try {
    if (isBrowser) {
      process.env.LANG = 'C.UTF-8';
      const req = createRequire(import.meta.url);
      const pw = req('playwright');
      try {
        playwrightVersion = req('playwright/package.json').version;
      } catch {
        playwrightVersion = null;
      }
      const launchOpts = {};
      if (browserChoice === 'firefox') {
        // Phase 4 hook: put Firefox profile/temp storage on /dev/shm tmpfs to avoid fsync stalls.
        firefoxTmpDir = fs.mkdtempSync(path.join(nativeTmpBase, 'h5bench-ff-'));
        launchOpts.env = { ...process.env, TMPDIR: firefoxTmpDir };
      }
      browser = await pw[browserChoice].launch(launchOpts);
      browserVersion = browser.version();
      process.stderr.write(`launched ${browserChoice} ${browserVersion}\n`);
      benchServer = await startBenchServer(demoDir, distDir);
    }

    cpuBefore = readProcStatCpu();

    if (isBrowser && parts.includes('startup')) {
      rawBrowserEntries.push(...(await measureStartup(browser, benchServer, { reps: startupReps, warmup: startupWarmup })));
    }
    if (isBrowser && parts.includes('desktop')) {
      if (!fs.existsSync(desktopPath)) {
        problems.push(`missing ${desktopPath} for desktop benchmarks`);
      } else {
        rawBrowserEntries.push(...(await measureDesktop(browser, benchServer, { reps: startupReps, warmup: startupWarmup })));
      }
    }

    if (pairedParts.length > 0) {
      const needCore = pairedParts.some((p) => ['kernels', 'tools', 'kernel', 'python'].includes(p));
      const needNode = pairedParts.includes('nodejs');
      if (isBrowser) {
        const staged = prepareStageTars({ needCore, needNode, kernelsWasm, viteDir: hasVite ? viteDir : '', standinsDir: hasTsc ? standinsDir : '' });
        stageCleanup = staged.cleanup;
        hostFiles = await serveHostFiles((p) => staged.tars[p] ?? null);
        boxRunner = await createBrowserBoxRunner(browser, benchServer, hostFiles, { needCore, needNode });
      } else {
        boxRunner = createNodeBoxRunner({ rootfsPath, kernelsWasm, viteDir: hasVite ? viteDir : '', standinsDir: hasTsc ? standinsDir : '' });
      }

      for (const part of pairedParts) {
        // 1 warmup round (discarded) + reps formal rounds with AB/BA alternation.
        for (let rep = -warmup + 1; rep <= reps; rep++) {
          const isFormal = rep > 0;
          const order = rep % 2 !== 0 ? 'NH' : 'HN';
          const seq = order === 'NH' ? ['native', 'h5box'] : ['h5box', 'native'];
          const results = {};

          for (const side of seq) {
            const r = side === 'native'
              ? nativeRunner.runPart(part, { scale, hasVite, hasTsc })
              : await boxRunner.runPart(part, { scale, hasVite, hasTsc });
            const { rows } = parseMeasurementLines(part, r.out);
            process.stderr.write(`${part} ${isFormal ? `rep ${rep}/${reps} (${order})` : 'warmup'} ${side}: ${rows.length} rows, ${(r.wall / 1000).toFixed(1)}s\n`);
            if (r.status !== 0 || rows.length === 0) {
              problems.push(`${part} ${side} rep ${rep}: exit ${r.status}, err=${r.err.slice(-300)} out=${r.out.slice(-200)}`);
            }
            results[side] = new Map(rows.map((x) => [x.name, x]));
          }

          if (!isFormal) continue;
          const natMap = results.native;
          const h5Map = results.h5box;
          const names = [...new Set([...natMap.keys(), ...h5Map.keys()])];
          for (const name of names) {
            const id = `${part}/${name}`;
            const nRow = natMap.get(name);
            const hRow = h5Map.get(name);
            if (!nRow || !hRow) {
              problems.push(`${id} rep ${rep}: missing ${!nRow ? 'native' : 'h5box'} measurement`);
              continue;
            }
            const slot = ensureStore(id);
            slot.nat.push(nRow.ms);
            slot.h5.push(hRow.ms);
            slot.order.push(order);

            // Checksum verification.
            if (part === 'kernels') {
              const want = KERNEL_SUMS[name];
              if (nRow.check !== want) {
                slot.checkOk = false;
                problems.push(`${id} rep ${rep}: native checksum ${nRow.check} !== expected ${want}`);
              }
              if (hRow.check !== want) {
                slot.checkOk = false;
                problems.push(`${id} rep ${rep}: h5box checksum ${hRow.check} !== expected ${want}`);
              }
            }
            if (nRow.check && hRow.check && nRow.check !== hRow.check) {
              slot.checkOk = false;
              problems.push(`${id} rep ${rep}: h5box check "${hRow.check}" !== native "${nRow.check}"`);
            }
            if (!slot.check) slot.check = nRow.check || hRow.check || '';
            else if (nRow.check && slot.check !== nRow.check) {
              slot.checkOk = false;
              problems.push(`${id} rep ${rep}: non-deterministic native check "${nRow.check}" !== "${slot.check}"`);
            }
          }
        }
      }
    }

    cpuAfter = readProcStatCpu();
    const boxVersions = boxRunner ? await boxRunner.versions() : {};
    const userAgent = boxRunner?.userAgent ?? null;

    const cpuStealPct = computeStealPct(cpuBefore, cpuAfter);
    const cpuStealNoisy = cpuStealPct !== null && cpuStealPct > STEAL_NOISY_PCT;

    const benchmarks = [];
    for (const item of rawBrowserEntries) {
      const entry = buildBenchmarkEntry({
        id: item.id,
        h5boxSamples: item.h5boxSamples,
        transferSamples: item.transferSamples,
        cpuStealNoisy,
        noiseThresholdPct: NOISE_IQR_PCT,
      });
      if (entry) benchmarks.push(entry);
    }

    // Emit paired workloads in canonical catalog order.
    const catalogIds = WORKLOADS.map((w) => w.id);
    const orderedIds = [
      ...catalogIds.filter((id) => pairedStore.has(id)),
      ...[...pairedStore.keys()].filter((id) => !catalogIds.includes(id)),
    ];
    for (const id of orderedIds) {
      const s = pairedStore.get(id);
      const is256m = id === 'kernel/pipe-256m' || id === 'kernel/write-256m' || id === 'kernel/read-256m';
      const entry = buildBenchmarkEntry({
        id,
        h5boxSamples: s.h5,
        nativeSamples: s.nat,
        pairOrder: s.order,
        check: s.check,
        checkOk: s.checkOk,
        throughputMiB: is256m ? (scale === 'small' ? 16 : 256) : null,
        cpuStealNoisy,
        noiseThresholdPct: NOISE_IQR_PCT,
      });
      if (entry) benchmarks.push(entry);
    }

    const gitFallback = readGitHeadFallback(ROOT);
    const commit = process.env.GITHUB_SHA || cmdFirstLine('git', ['-C', ROOT, 'rev-parse', 'HEAD']) || gitFallback.commit || '0000000000000000000000000000000000000000';
    const commitDate = cmdFirstLine('git', ['-C', ROOT, 'show', '-s', '--format=%cI', 'HEAD']);
    const ref = process.env.GITHUB_REF || cmdFirstLine('git', ['-C', ROOT, 'symbolic-ref', '-q', 'HEAD']) || gitFallback.ref || 'HEAD';
    const trigger = resolveTrigger(opts.trigger);
    const tag = opts.tag || (ref.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : null);
    const repo = opts.repo || process.env.GITHUB_REPOSITORY || 'h5box/h5box';
    const stamp = timestampUtc.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const runId = opts['run-id'] || process.env.GITHUB_RUN_ID || `local-${stamp}`;
    const runUrl = opts['run-url'] || (process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL || 'https://github.com'}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : null);
    const durationSec = round((performance.now() - startedAt) / 1000, 1);

    const data = {
      schemaVersion: SCHEMA_VERSION,
      run: {
        id: String(runId),
        browser: browserChoice,
        hostMode: isBrowser ? 'browser' : 'node',
        scale,
        trigger,
        tag,
        ref,
        commit,
        commitShort: commit.slice(0, 8),
        commitDate,
        repository: repo,
        workflowRef: `${repo}/.github/workflows/bench.yml`,
        runUrl,
        attempt: Number(process.env.GITHUB_RUN_ATTEMPT || 1),
        timestampUtc,
        durationSec,
      },
      config: {
        reps,
        warmup,
        startupReps,
        startupWarmup,
        pairing: 'AB/BA',
        nativeTmpfs: nativeTmpBase,
        noiseThresholdPct: NOISE_IQR_PCT,
        stealThresholdPct: STEAL_NOISY_PCT,
        parts,
      },
      env: {
        cpuModel: readCpuModel(),
        cpuCores: os.cpus().length,
        memGB: round(os.totalmem() / 2 ** 30, 1),
        kernel: `${os.type()} ${os.release()} ${os.arch()}`,
        os: readOsPrettyName(),
        runnerImage: process.env.ImageOS ? `${process.env.ImageOS} ${process.env.ImageVersion || ''}`.trim() : null,
        cpuStealPct,
        cpuStealNoisy,
        nodeHost: process.version,
        v8Version: process.versions.v8,
        playwrightVersion,
        browserName: browserChoice,
        browserVersion: browserVersion || (isBrowser ? null : process.version),
        userAgent,
        pythonNative: parts.includes('python') ? cmdFirstLine(pythonNative, ['--version']) : null,
        pythonBox: boxVersions.pythonBox ?? null,
        nodeBox: boxVersions.nodeBox ?? null,
        bashNative: cmdFirstLine('bash', ['-c', 'echo "${BASH_VERSION%%(*}"']),
        bashBox: boxVersions.bashBox ?? null,
        gawkNative: cmdFirstLine('gawk', ['--version']) || cmdFirstLine('awk', ['--version']),
        gawkBox: boxVersions.gawkBox ?? null,
        gitNative: cmdFirstLine('git', ['--version']),
        gitBox: boxVersions.gitBox ?? null,
        zigVersion: cmdFirstLine(process.env.ZIG || 'zig', ['version']),
        appsTag: appsMeta.tag ?? null,
        appsAsset: appsMeta.asset ?? null,
        appsSha256: appsMeta.sha256 ?? null,
        nodeRebuilt: Boolean(appsMeta.nodeRebuilt),
        rootfsSha256: sha256File(rootfsPath),
        rootfsBytes: fs.existsSync(rootfsPath) ? fs.statSync(rootfsPath).size : null,
        desktopSha256: sha256File(desktopPath),
        desktopBytes: fs.existsSync(desktopPath) ? fs.statSync(desktopPath).size : null,
      },
      summary: buildSummary(benchmarks),
      benchmarks,
      problems,
    };

    const validationErrors = validateRunData(data);
    const jsonText = JSON.stringify(data, null, 2) + '\n';
    const jsonSha256 = createHash('sha256').update(jsonText).digest('hex');
    const summaryMd = renderMarkdownSummary(data, { jsonSha256, jsonFile: opts.out ? path.basename(opts.out) : null });

    if (opts['summary-out']) {
      fs.mkdirSync(path.dirname(path.resolve(opts['summary-out'])), { recursive: true });
      fs.writeFileSync(path.resolve(opts['summary-out']), summaryMd);
    }

    if (validationErrors.length > 0) {
      // Never write an invalid result JSON (negative-test & publish-gate contract).
      if (opts.out) fs.rmSync(path.resolve(opts.out), { force: true });
      console.error('run-ci FAILED validation:');
      for (const e of validationErrors) console.error(`  - ${e}`);
      process.exitCode = 1;
      return;
    }

    if (opts.out) {
      const outPath = path.resolve(opts.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, jsonText);
      console.log(`wrote ${outPath}`);
      console.log(`sha256: ${jsonSha256}  ${path.basename(outPath)}`);
    } else {
      process.stdout.write(jsonText);
    }
  } finally {
    if (boxRunner) await boxRunner.close().catch(() => {});
    if (hostFiles) await hostFiles.close().catch(() => {});
    if (stageCleanup) stageCleanup();
    if (browser) await browser.close().catch(() => {});
    if (benchServer) await benchServer.close().catch(() => {});
    if (firefoxTmpDir) fs.rmSync(firefoxTmpDir, { recursive: true, force: true });
    nativeRunner.cleanup();
  }
}

await main();
