#!/usr/bin/env node
// Public CI benchmark driver for h5box.
// Runs same-host paired AB/BA benchmarks (Native Linux on /dev/shm tmpfs vs h5box in Chromium,
// Firefox [Phase 4 interface], or Node host [local verification]), plus browser-only startup
// and desktop first-paint benchmarks.
//
// Usage:
//   node bench/ci/run-ci.mjs [--mode wasm|arm64] [--browser chromium|firefox|node] [--parts ...]
//     [--reps 5] [--warmup 1] [--startup-reps 7] [--startup-warmup 1] [--scale full|small]
//     [--out out/run-chromium.json] [--summary-out out/summary.md] [--apps-meta <path>]
//     [--python-native <path>] [--allow-system-python] [--a64-root <dir>] [--kernels-arm64 <path>]
//     [--memory-order] [--order-rounds 20] [--browser-order-rounds 5] [--h5box-only]
//     [--arm64-wasm-kernels [--kernels-wasm <path>]] [--arm64-mips]
//     [--trigger weekly|release|manual|local]
//   --parts also takes primitives (AI sandbox primitives, browser only) and parallel (1 vs 4 processes);
//   both, and the on-demand loading footprint, go to the optional `highlights` field (bench/ci/highlights.mjs).
//   --mode arm64 adds the part showcase (sha256sum with and without the SHA instructions), which goes to the optional
//   `showcase` field and never into `benchmarks` or the summary (stats.mjs takeShowcase).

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
  takeShowcase,
  validateRunData,
} from './stats.mjs';
import { ARM64_SHOWCASE_MAP, ARM64_SKIPPED_WORKLOADS, ARM64_WORKLOAD_NOTES, KERNEL_SUMS, WORKLOADS, WORKLOAD_MAP } from './workloads.mjs';
import { combineMemoryOrderRuns, runBrowserMemoryOrder, runNodeMemoryOrder } from './arm64-order.mjs';
import { buildTranslationMips, runBrowserMips } from './arm64-mips.mjs';
import { buildWasmKernelsSection, renderArm64ExtrasMarkdown, runArm64WasmKernels } from './arm64-wasm.mjs';
import { measureFootprint, measurePrimitives, renderHighlightsMarkdown, takeParallel } from './highlights.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BENCH = path.resolve(HERE, '..');
const ROOT = path.resolve(BENCH, '..');

const ALL_BROWSER_PARTS = ['startup', 'desktop', 'kernels', 'tools', 'kernel', 'python', 'nodejs', 'primitives', 'parallel'];
const ALL_NODE_PARTS = ['kernels', 'tools', 'kernel', 'python', 'nodejs', 'parallel'];
const ALL_ARM64_PARTS = ['kernels', 'tools', 'kernel', 'python', 'showcase'];
// suite.sh moves 1/16 of the bytes at small scale (256 instead of 4096 blocks of 64 KiB).
const SMALL_IO_DIVISOR = 16;

// Shared libraries belonging to glibc itself; excluded from LD_LIBRARY_PATH when running Debian 13
// aarch64 binaries natively on Ubuntu 24.04 (glibc 2.39) so the host ld.so and libc.so.6 stay paired.
const GLIBC_LIB_RE =
  /^(?:ld-linux|libc\.so|libm\.so|libmvec|libdl\.so|libpthread|librt\.so|libresolv|libutil\.so|libanl\.so|libnsl\.so|libBroken|libnss_|libthread_db|libc_malloc|libmemusage|libpcprofile)/;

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

const ARM_CPU_PARTS = {
  '0x41:0xd0c': 'ARM Neoverse-N1',
  '0x41:0xd40': 'ARM Neoverse-V1',
  '0x41:0xd49': 'ARM Neoverse-N2',
  '0x41:0xd4f': 'ARM Neoverse-V2',
  '0x41:0xd08': 'ARM Cortex-A72',
  '0x41:0xd0b': 'ARM Cortex-A76',
  '0xc0:0xac3': 'Ampere-1',
  '0xc0:0xac4': 'Ampere-1a',
};

function readCpuModel() {
  let cpuinfo = '';
  try {
    cpuinfo = fs.readFileSync('/proc/cpuinfo', 'utf8');
    const m = /^model name\s*:\s*(.+)$/m.exec(cpuinfo);
    if (m && m[1].trim()) return m[1].trim();
  } catch {}
  try {
    const lscpu = execFileSync('lscpu', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /^Model name:\s*(.+)$/m.exec(lscpu);
    if (m && m[1].trim() && m[1].trim() !== '-' && m[1].trim().toLowerCase() !== 'unknown') {
      return m[1].trim();
    }
  } catch {}
  if (cpuinfo) {
    const imp = /^CPU implementer\s*:\s*(0x[0-9a-f]+)/im.exec(cpuinfo)?.[1]?.toLowerCase();
    const part = /^CPU part\s*:\s*(0x[0-9a-f]+)/im.exec(cpuinfo)?.[1]?.toLowerCase();
    if (imp && part) {
      return ARM_CPU_PARTS[`${imp}:${part}`] || `ARM64 (${imp}:${part})`;
    }
  }
  return os.cpus()[0]?.model?.trim() || os.arch() || 'unknown';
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
async function startBenchServer(demoDir, distDir, { extraFiles = {} } = {}) {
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

    if (extraFiles[pathname]) {
      const file = extraFiles[pathname];
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Accept-Ranges', 'bytes');
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.statusCode = 404;
        res.end('not found');
        return;
      }
      const st = fs.statSync(file);
      res.setHeader('Content-Type', 'application/octet-stream');
      if (req.method === 'HEAD') {
        res.setHeader('Content-Length', st.size);
        res.end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          if (start <= end && start < st.size) {
            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${st.size}`);
            res.setHeader('Content-Length', end - start + 1);
            fs.createReadStream(file, { start, end }).pipe(res);
            return;
          }
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${st.size}`);
          res.end();
          return;
        }
      }
      res.setHeader('Content-Length', st.size);
      fs.createReadStream(file).pipe(res);
      return;
    }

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

/**
 * Populates `destDir` with symlinks to ONLY the non-glibc shared libraries from `a64Root`.
 * Lets Debian 13 (trixie) aarch64 binaries execute natively on Ubuntu 24.04 (glibc 2.39)
 * using Debian's exact liblzma/libzstd/libcrypto/libmpfr/libpcre2/etc. without mixing
 * glibc 2.41 libc.so.6 with the host's glibc 2.39 ld-linux-aarch64.so.1.
 */
export function prepareNativeA64LibDir(a64Root, destDir) {
  const srcDir = path.join(a64Root, 'usr/lib/aarch64-linux-gnu');
  if (!fs.existsSync(srcDir)) {
    throw new Error(`missing aarch64 library directory: ${srcDir} (run bench/prepare.sh first)`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  let linked = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.name.includes('.so')) continue;
    if (GLIBC_LIB_RE.test(ent.name)) continue;
    if (!ent.isFile() && !ent.isSymbolicLink()) continue;
    fs.symlinkSync(path.join(srcDir, ent.name), path.join(destDir, ent.name));
    linked++;
  }
  return linked;
}

/** Builds a temporary uncompressed rootfs .h5img containing a64root + /opt/bench for ARM64 runs. */
async function prepareArm64RootfsImage({ a64Root, kernelsArm64, needKernels }) {
  const { buildRootfs } = await import('../../tools/mkrootfs.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-arm64-img-'));
  const optBench = path.join(tmpDir, 'opt-bench');
  fs.mkdirSync(path.join(optBench, 'py'), { recursive: true });
  fs.copyFileSync(path.join(BENCH, 'suite.sh'), path.join(optBench, 'suite.sh'));
  fs.chmodSync(path.join(optBench, 'suite.sh'), 0o755);
  fs.copyFileSync(path.join(BENCH, 'py/bench.py'), path.join(optBench, 'py/bench.py'));
  if (needKernels && kernelsArm64 && fs.existsSync(kernelsArm64)) {
    const dst = path.join(optBench, 'kernels.aarch64-linux-musl');
    fs.copyFileSync(kernelsArm64, dst);
    fs.chmodSync(dst, 0o755);
  }
  const imgPath = path.join(tmpDir, 'arm64-bench.h5img');
  const info = await buildRootfs(imgPath, {
    extra: [
      { from: a64Root, to: '/' },
      { from: optBench, to: '/opt/bench' },
    ],
    level: 0,
    onWarning: (w) => process.stderr.write(`arm64 rootfs: ${w}\n`),
  });
  process.stderr.write(`built arm64 rootfs image: ${info.entries} entries, ${(info.bytes / 2 ** 20).toFixed(1)} MiB\n`);
  return {
    imgPath,
    sha256: info.sha256,
    bytes: info.bytes,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

/** Browser-hosted h5box executor for categories 3-7 (wasm mode) or ARM64 translation (arm64 mode). */
async function createBrowserBoxRunner(browser, server, hostFiles, { needCore, needNode, mode = 'wasm' }) {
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

  if (mode === 'arm64') {
    await page.evaluate(async () => {
      window.__coreBox = await window.__benchBoot({ rootfs: '/__bench__/arm64.h5img', arm64: true });
    });
  } else {
    if (needCore) await bootAndStage('__coreBox', '/core.tar', false);
    if (needNode) await bootAndStage('__nodeBox', '/node.tar', true);
  }

  const execIn = async (key, argv, env = {}, timeoutMs = 600_000) => {
    const r = await page.evaluate(
      async ({ key, argv, env, timeoutMs }) => {
        const t0 = performance.now();
        const res = await window[key].exec(argv, { env, timeoutMs });
        return { wall: performance.now() - t0, status: res.exitCode, out: res.stdout, err: res.stderr };
      },
      { key, argv, env, timeoutMs },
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
      if (mode === 'arm64') {
        const armEnv = { BENCH_SCALE: scale, LC_ALL: 'C' };
        if (part === 'kernels') return await execIn('__coreBox', ['/opt/bench/kernels.aarch64-linux-musl', 'all'], { LC_ALL: 'C' }, 900_000);
        if (part === 'tools') return await execIn('__coreBox', ['/a64/gnu/bash', '/opt/bench/suite.sh', 'arm64', '-', 'ci-tools'], { ...armEnv, BENCH_SKIP_GIT: '1' }, 900_000);
        if (part === 'kernel') return await execIn('__coreBox', ['/a64/gnu/bash', '/opt/bench/suite.sh', 'arm64', '-', 'ci-kernel'], armEnv, 900_000);
        if (part === 'python') return await execIn('__coreBox', ['/a64/gnu/bash', '/opt/bench/suite.sh', 'arm64', '/a64/py/bin/python3', 'ci-python'], armEnv, 900_000);
        if (part === 'showcase') return await execIn('__coreBox', ['/a64/gnu/bash', '/opt/bench/suite.sh', 'arm64', '-', 'ci-showcase'], armEnv, 900_000);
        throw new Error(`unsupported arm64 part: ${part}`);
      }
      if (part === 'kernels') return await execIn('__coreBox', ['/opt/bench/kernels.wasm', 'all']);
      if (part === 'tools') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '-', 'ci-tools'], { BENCH_SCALE: scale });
      if (part === 'kernel') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '-', 'ci-kernel'], { BENCH_SCALE: scale });
      if (part === 'python') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '/usr/bin/python3', 'ci-python'], { BENCH_SCALE: scale });
      if (part === 'parallel') return await execIn('__coreBox', ['/usr/bin/bash', '/opt/bench/suite.sh', 'h5box', '-', 'ci-parallel'], { BENCH_SCALE: scale });
      if (part === 'nodejs') {
        const args = ['/opt/bench/node-bench.mjs', '--scale', scale, '--tmpdir', '/tmp'];
        if (hasVite) args.push('--vite-dir', '/opt/bench/vite');
        if (hasTsc) args.push('--tsc-js', '/opt/bench/typescript/lib/tsc.js');
        return await execIn('__nodeBox', ['/usr/bin/node', ...args]);
      }
      throw new Error(`unsupported part: ${part}`);
    },
    versions: async () =>
      mode === 'arm64'
        ? {
            pythonBox: await probeVersion('__coreBox', ['/a64/py/bin/python3', '--version']),
            nodeBox: null,
            bashBox: await probeVersion('__coreBox', ['/a64/gnu/bash', '-c', 'echo "${BASH_VERSION%%(*}"']),
            gawkBox: await probeVersion('__coreBox', ['/a64/gnu/gawk', '--version']),
            gitBox: null,
          }
        : {
            pythonBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/python3', '--version']) : null,
            nodeBox: needNode ? await probeVersion('__nodeBox', ['/usr/bin/node', '--version']) : null,
            bashBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/bash', '-c', 'echo "${BASH_VERSION%%(*}"']) : null,
            gawkBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/gawk', '--version']) : null,
            gitBox: needCore ? await probeVersion('__coreBox', ['/usr/bin/git', '--version']) : null,
          },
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
function createNodeBoxRunner({ rootfsPath, kernelsWasm, viteDir, standinsDir, mode = 'wasm' }) {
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
      timeout: 900_000,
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
      if (mode === 'arm64') {
        if (part === 'kernels') return invokeBox(['--arm64'], ['/opt/bench/kernels.aarch64-linux-musl', 'all']);
        if (part === 'tools') return invokeBox(['--arm64'], ['/a64/gnu/bash', '-c', `LC_ALL=C BENCH_SCALE=${scale} BENCH_SKIP_GIT=1 /a64/gnu/bash /opt/bench/suite.sh arm64 - ci-tools`]);
        if (part === 'kernel') return invokeBox(['--arm64'], ['/a64/gnu/bash', '-c', `LC_ALL=C BENCH_SCALE=${scale} /a64/gnu/bash /opt/bench/suite.sh arm64 - ci-kernel`]);
        if (part === 'python') return invokeBox(['--arm64'], ['/a64/gnu/bash', '-c', `LC_ALL=C BENCH_SCALE=${scale} /a64/gnu/bash /opt/bench/suite.sh arm64 /a64/py/bin/python3 ci-python`]);
        if (part === 'showcase') return invokeBox(['--arm64'], ['/a64/gnu/bash', '-c', `LC_ALL=C BENCH_SCALE=${scale} /a64/gnu/bash /opt/bench/suite.sh arm64 - ci-showcase`]);
        throw new Error(`unsupported arm64 part: ${part}`);
      }
      if (part === 'kernels') {
        const dir = path.dirname(kernelsWasm);
        const base = path.basename(kernelsWasm);
        return invokeBox(['--mount', `${dir}:/benchbin`], [`/benchbin/${base}`, 'all']);
      }
      if (part === 'tools') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box - ci-tools`]);
      if (part === 'kernel') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box - ci-kernel`]);
      if (part === 'python') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box /usr/bin/python3 ci-python`]);
      if (part === 'parallel') return invokeBox(['--mount', `${BENCH}:/bench`], ['/usr/bin/bash', '-c', `BENCH_SCALE=${scale} /usr/bin/bash /bench/suite.sh h5box - ci-parallel`]);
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
    versions: async () =>
      mode === 'arm64'
        ? {
            pythonBox: probe(['--arm64'], ['/a64/py/bin/python3', '--version']),
            nodeBox: null,
            bashBox: probe(['--arm64'], ['/a64/gnu/bash', '-c', 'echo "${BASH_VERSION%%(*}"']),
            gawkBox: probe(['--arm64'], ['/a64/gnu/gawk', '--version']),
            gitBox: null,
          }
        : {
            pythonBox: probe([], ['/usr/bin/python3', '--version']),
            nodeBox: probe(['--js-executables'], ['/usr/bin/node', '--version']),
            bashBox: probe([], ['/usr/bin/bash', '-c', 'echo "${BASH_VERSION%%(*}"']),
            gawkBox: probe([], ['/usr/bin/gawk', '--version']),
            gitBox: probe([], ['/usr/bin/git', '--version']),
          },
    close: async () => {
      fs.rmSync(nodeWork, { recursive: true, force: true });
    },
  };
}

/** Native ARM64 Linux executor running the exact same aarch64 binaries from a64root on /dev/shm tmpfs. */
function createNativeArm64Runner({ nativeTmpBase, a64Root, kernelsNative, pythonNative }) {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS;

  const nativeWork = fs.mkdtempSync(path.join(nativeTmpBase, 'h5bench-ci-nat-arm64-'));
  const libDir = path.join(nativeWork, 'a64-libs');
  const linkedLibs = prepareNativeA64LibDir(a64Root, libDir);
  const a64GnuDir = path.join(a64Root, 'a64/gnu');
  const a64Bash = path.join(a64GnuDir, 'bash');
  const a64Gawk = path.join(a64GnuDir, 'gawk');
  const baseEnv = {
    ...cleanEnv,
    TMPDIR: nativeWork,
    LC_ALL: 'C',
    BENCH_A64_GNU: a64GnuDir,
    LD_LIBRARY_PATH: libDir,
  };

  const execNative = (file, args, envExtra = {}) => {
    const t0 = performance.now();
    const r = spawnSync(file, args, {
      env: { ...baseEnv, ...envExtra },
      encoding: 'utf8',
      maxBuffer: 1 << 27,
      timeout: 600_000,
    });
    return { wall: performance.now() - t0, status: r.status, out: (r.stdout || '').replace(/\r/g, ''), err: r.stderr || '' };
  };

  return {
    libDir,
    linkedLibs,
    versions: () => ({
      pythonNative: cmdFirstLine(pythonNative, ['--version'], baseEnv),
      bashNative: cmdFirstLine(a64Bash, ['-c', 'echo "${BASH_VERSION%%(*}"'], baseEnv),
      gawkNative: cmdFirstLine(a64Gawk, ['--version'], baseEnv),
      gitNative: null,
    }),
    runPart: (part, { scale }) => {
      if (part === 'kernels') return execNative(kernelsNative, ['all'], { LD_LIBRARY_PATH: '' });
      if (part === 'tools') return execNative(a64Bash, [path.join(BENCH, 'suite.sh'), 'native-arm64', '-', 'ci-tools'], { BENCH_SCALE: scale, BENCH_SKIP_GIT: '1' });
      if (part === 'kernel') return execNative(a64Bash, [path.join(BENCH, 'suite.sh'), 'native-arm64', '-', 'ci-kernel'], { BENCH_SCALE: scale });
      if (part === 'python') return execNative(a64Bash, [path.join(BENCH, 'suite.sh'), 'native-arm64', pythonNative, 'ci-python'], { BENCH_SCALE: scale });
      if (part === 'showcase') return execNative(a64Bash, [path.join(BENCH, 'suite.sh'), 'native-arm64', '-', 'ci-showcase'], { BENCH_SCALE: scale });
      throw new Error(`unsupported arm64 native part: ${part}`);
    },
    cleanup: () => fs.rmSync(nativeWork, { recursive: true, force: true }),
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
      if (part === 'parallel') return execNative('bash', [path.join(BENCH, 'suite.sh'), 'native', '-', 'ci-parallel'], { BENCH_SCALE: scale });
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
      mode: { type: 'string', default: 'wasm' },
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
      'a64-root': { type: 'string', default: path.join(BENCH, '.cache/a64root') },
      'python-native': { type: 'string', default: '' },
      'allow-system-python': { type: 'boolean', default: false },
      'kernels-native': { type: 'string', default: '' },
      'kernels-wasm': { type: 'string', default: path.join(BENCH, 'out/kernels.wasm') },
      'kernels-arm64': { type: 'string', default: path.join(BENCH, 'out/kernels.aarch64-linux-musl') },
      'vite-dir': { type: 'string', default: path.join(ROOT, 'node_modules/.cache/h5box-fixtures/vite') },
      'standins-dir': { type: 'string', default: path.join(ROOT, 'node_modules/.cache/h5box-fixtures/standins') },
      'h5box-only': { type: 'boolean', default: false },
      'memory-order': { type: 'boolean', default: false },
      'order-rounds': { type: 'string', default: '20' },
      'browser-order-rounds': { type: 'string', default: '5' },
      'arm64-wasm-kernels': { type: 'boolean', default: false },
      'arm64-mips': { type: 'boolean', default: false },
      trigger: { type: 'string', default: '' },
      tag: { type: 'string', default: '' },
      'run-id': { type: 'string', default: '' },
      'run-url': { type: 'string', default: '' },
      repo: { type: 'string', default: '' },
    },
  });

  const mode = opts.mode || 'wasm';
  if (!['wasm', 'arm64'].includes(mode)) {
    throw new Error(`--mode must be wasm or arm64 (got ${mode})`);
  }
  const isArm64 = mode === 'arm64';
  const h5boxOnly = Boolean(opts['h5box-only']);
  const runMemoryOrder = Boolean(opts['memory-order']);
  const orderRounds = Number(opts['order-rounds']);
  const browserOrderRounds = Number(opts['browser-order-rounds']);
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
  const allowedParts = isArm64 ? ALL_ARM64_PARTS : ALL_BROWSER_PARTS;
  const defaultParts = isArm64 ? ALL_ARM64_PARTS : isBrowser ? ALL_BROWSER_PARTS : ALL_NODE_PARTS;
  const parts = (opts.parts ? opts.parts.split(',') : defaultParts).filter(Boolean);
  for (const p of parts) {
    if (!allowedParts.includes(p)) {
      throw new Error(`part "${p}" is not supported in --mode ${mode} (allowed: ${allowedParts.join(',')})`);
    }
    if (!isBrowser && (p === 'startup' || p === 'desktop')) {
      throw new Error(`part "${p}" requires a browser host (--browser chromium|firefox)`);
    }
    if (!isBrowser && p === 'primitives') throw new Error('part "primitives" requires a browser host (--browser chromium|firefox)');
  }

  const demoDir = path.join(ROOT, 'demo');
  const distDir = path.join(ROOT, 'dist');
  const rootfsPath = path.join(demoDir, 'rootfs.h5img');
  const desktopPath = path.join(demoDir, 'desktop.h5img');
  const a64Root = path.resolve(opts['a64-root']);

  if (isArm64) {
    if (!fs.existsSync(path.join(a64Root, 'a64/gnu/bash'))) {
      throw new Error(`missing aarch64 userland at ${a64Root}: run bench/prepare.sh first`);
    }
    if (isBrowser && !fs.existsSync(path.join(distDir, 'arm64.js'))) {
      throw new Error(`missing ${path.join(distDir, 'arm64.js')}: run \`npm run build\` first`);
    }
    if (!h5boxOnly && os.arch() !== 'arm64') {
      throw new Error(`--mode arm64 paired run requires an arm64 Linux host (got ${os.arch()}); pass --h5box-only to test only the h5box translation side on ${os.arch()}`);
    }
  } else if (!fs.existsSync(rootfsPath)) {
    throw new Error(`missing ${rootfsPath}: run \`npm run build\` first`);
  }

  let pythonNative =
    opts['python-native'] ||
    (isArm64
      ? path.join(a64Root, 'a64/py/bin/python3')
      : path.join(BENCH, '.cache/pys/cpython-3.14.10-linux-x86_64-gnu/bin/python3'));
  if (parts.includes('python') && !h5boxOnly && !fs.existsSync(pythonNative)) {
    if (!isArm64 && opts['allow-system-python']) {
      pythonNative = cmdFirstLine('which', ['python3']) || 'python3';
      process.stderr.write(`warn: cached CPython 3.14.10 not found; using system python3 (${pythonNative})\n`);
    } else {
      throw new Error(`missing native CPython at ${pythonNative} (run bench/prepare.sh or uv python install)`);
    }
  }

  const kernelsArm64 = path.resolve(opts['kernels-arm64']);
  const kernelsNative = path.resolve(
    opts['kernels-native'] || (isArm64 ? kernelsArm64 : path.join(BENCH, 'out/kernels.x86_64-linux-musl')),
  );
  const kernelsWasm = path.resolve(opts['kernels-wasm']);
  if (parts.includes('kernels')) {
    if (isArm64) {
      if (!fs.existsSync(kernelsArm64)) {
        throw new Error(`missing arm64 kernels binary (${kernelsArm64}): run BENCH_TARGETS=aarch64-linux-musl bash bench/build.sh`);
      }
      if (!h5boxOnly && !fs.existsSync(kernelsNative)) {
        throw new Error(`missing native arm64 kernels binary (${kernelsNative})`);
      }
    } else if ((!h5boxOnly && !fs.existsSync(kernelsNative)) || !fs.existsSync(kernelsWasm)) {
      throw new Error(`missing kernels binaries (${kernelsNative}, ${kernelsWasm}): run bench/build.sh first`);
    }
  }

  // ARM64 lane extras: the same-host Wasm column of the compute kernels, and the translator's steady-state MIPS.
  const arm64Wasm = Boolean(opts['arm64-wasm-kernels']);
  const arm64Mips = Boolean(opts['arm64-mips']);
  if ((arm64Wasm || arm64Mips) && (!isArm64 || !isBrowser)) {
    throw new Error('--arm64-wasm-kernels and --arm64-mips need --mode arm64 with a browser');
  }
  if (arm64Wasm && (!fs.existsSync(kernelsWasm) || !fs.existsSync(rootfsPath))) {
    throw new Error(`--arm64-wasm-kernels needs ${kernelsWasm} (BENCH_TARGETS=wasm32-wasi bash bench/build.sh) and ${rootfsPath} (npm run build)`);
  }

  const viteDir = path.resolve(opts['vite-dir']);
  const standinsDir = path.resolve(opts['standins-dir']);
  const hasVite = !isArm64 && fs.existsSync(path.join(viteDir, 'node_modules/vite/bin/vite.js'));
  const hasTsc = !isArm64 && fs.existsSync(path.join(standinsDir, 'node_modules/typescript/lib/tsc.js'));
  if (parts.includes('nodejs') && scale === 'full' && (!hasVite || !hasTsc)) {
    throw new Error(`nodejs full run requires vite & standins fixtures (run \`node tools/nodejs/fetch-fixtures.mjs vite standins\`)`);
  }

  const startedAt = performance.now();
  const timestampUtc = new Date().toISOString();
  const nativeTmpBase = detectNativeTmpBase();
  const problems = [];
  const skipped = isArm64 ? ARM64_SKIPPED_WORKLOADS.filter((s) => parts.includes(s.category)) : [];

  // Load apps metadata if available (from fetch-apps.mjs or apps.lock.json, wasm mode only).
  let appsMeta = {};
  if (!isArm64) {
    if (opts['apps-meta'] && fs.existsSync(opts['apps-meta'])) {
      appsMeta = JSON.parse(fs.readFileSync(opts['apps-meta'], 'utf8'));
    } else if (fs.existsSync(path.resolve(ROOT, opts['apps-lock']))) {
      appsMeta = JSON.parse(fs.readFileSync(path.resolve(ROOT, opts['apps-lock']), 'utf8'));
    }
  }

  let browser = null;
  let playwrightVersion = null;
  let browserVersion = null;
  let benchServer = null;
  let hostFiles = null;
  let stageCleanup = null;
  let arm64Img = null;
  let boxRunner = null;
  let firefoxTmpDir = null;

  const nativeRunner = h5boxOnly
    ? null
    : isArm64
      ? createNativeArm64Runner({ nativeTmpBase, a64Root, kernelsNative, pythonNative })
      : createNativeRunner({ nativeTmpBase, kernelsNative, pythonNative, viteDir: hasVite ? viteDir : '', standinsDir: hasTsc ? standinsDir : '' });

  const rawBrowserEntries = [];
  const pairedParts = parts.filter((p) => !['startup', 'desktop', 'primitives'].includes(p));
  const pairedStore = new Map(); // id -> { h5: [], nat: [], order: [], check: '', checkOk: true }
  const ensureStore = (id) => {
    if (!pairedStore.has(id)) pairedStore.set(id, { h5: [], nat: [], order: [], check: '', checkOk: true });
    return pairedStore.get(id);
  };

  let cpuBefore = null;
  let cpuAfter = null;
  let memoryOrder = null;

  try {
    if (isArm64 && pairedParts.length > 0) {
      arm64Img = await prepareArm64RootfsImage({
        a64Root,
        kernelsArm64,
        needKernels: pairedParts.includes('kernels'),
      });
    }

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
      const extraFiles = arm64Img ? { '/__bench__/arm64.h5img': arm64Img.imgPath } : {};
      benchServer = await startBenchServer(demoDir, distDir, { extraFiles });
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
    let primitives = null;
    if (isBrowser && parts.includes('primitives')) {
      const measured = await measurePrimitives(browser, benchServer, { reps: startupReps, warmup: startupWarmup, scale });
      primitives = measured.section;
      problems.push(...measured.problems);
    }

    if (pairedParts.length > 0) {
      const needCore = pairedParts.some((p) => ['kernels', 'tools', 'kernel', 'python', 'parallel'].includes(p));
      const needNode = !isArm64 && pairedParts.includes('nodejs');
      if (isBrowser) {
        if (!isArm64) {
          const staged = prepareStageTars({ needCore, needNode, kernelsWasm, viteDir: hasVite ? viteDir : '', standinsDir: hasTsc ? standinsDir : '' });
          stageCleanup = staged.cleanup;
          hostFiles = await serveHostFiles((p) => staged.tars[p] ?? null);
        }
        boxRunner = await createBrowserBoxRunner(browser, benchServer, hostFiles, { needCore, needNode, mode });
      } else {
        boxRunner = createNodeBoxRunner({
          rootfsPath: isArm64 ? arm64Img.imgPath : rootfsPath,
          kernelsWasm,
          viteDir: hasVite ? viteDir : '',
          standinsDir: hasTsc ? standinsDir : '',
          mode,
        });
      }

      for (const part of pairedParts) {
        // 1 warmup round (discarded) + reps formal rounds with AB/BA alternation.
        for (let rep = -warmup + 1; rep <= reps; rep++) {
          const isFormal = rep > 0;
          const order = h5boxOnly ? 'H' : rep % 2 !== 0 ? 'NH' : 'HN';
          const seq = h5boxOnly ? ['h5box'] : order === 'NH' ? ['native', 'h5box'] : ['h5box', 'native'];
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
          const natMap = results.native ?? new Map();
          const h5Map = results.h5box;
          const names = h5boxOnly ? [...h5Map.keys()] : [...new Set([...natMap.keys(), ...h5Map.keys()])];
          for (const name of names) {
            const id = `${part}/${name}`;
            const nRow = h5boxOnly ? null : natMap.get(name);
            const hRow = h5Map.get(name);
            if ((!h5boxOnly && !nRow) || !hRow) {
              problems.push(`${id} rep ${rep}: missing ${!nRow && !h5boxOnly ? 'native' : 'h5box'} measurement`);
              continue;
            }
            const slot = ensureStore(id);
            if (nRow) slot.nat.push(nRow.ms);
            slot.h5.push(hRow.ms);
            slot.order.push(order);

            // Checksum verification.
            if (part === 'kernels') {
              const want = KERNEL_SUMS[name];
              if (nRow && nRow.check !== want) {
                slot.checkOk = false;
                problems.push(`${id} rep ${rep}: native checksum ${nRow.check} !== expected ${want}`);
              }
              if (hRow.check !== want) {
                slot.checkOk = false;
                problems.push(`${id} rep ${rep}: h5box checksum ${hRow.check} !== expected ${want}`);
              }
            }
            if (nRow && nRow.check && hRow.check && nRow.check !== hRow.check) {
              slot.checkOk = false;
              problems.push(`${id} rep ${rep}: h5box check "${hRow.check}" !== native "${nRow.check}"`);
            }
            const refCheck = nRow?.check || hRow.check || '';
            if (!slot.check) slot.check = refCheck;
            else if (refCheck && slot.check !== refCheck) {
              slot.checkOk = false;
              problems.push(`${id} rep ${rep}: non-deterministic check "${refCheck}" !== "${slot.check}"`);
            }
          }
        }
      }
    }

    let wasmKernelsRaw = null;
    let mipsRaw = null;
    if (arm64Wasm) {
      wasmKernelsRaw = await runArm64WasmKernels({
        browser,
        server: benchServer,
        kernelsWasm,
        nativeRunner,
        parse: (text) => parseMeasurementLines('kernels', text),
        reps,
        warmup,
        scale,
        log: (line) => process.stderr.write(`${line}\n`),
      });
      problems.push(...wasmKernelsRaw.problems);
    }
    if (arm64Mips) {
      try {
        mipsRaw = await runBrowserMips({ browser, server: benchServer });
        for (const r of mipsRaw.results) process.stderr.write(`mips ${r.name}: ${r.insnsPerRun} insns/run, ${r.runs} runs, ${r.translatedPct.toFixed(3)}% translated\n`);
      } catch (err) {
        problems.push(`arm64 mips: ${err?.message || err}`);
      }
    }

    cpuAfter = readProcStatCpu();
    const boxVersions = boxRunner ? await boxRunner.versions() : {};
    const userAgent = boxRunner?.userAgent ?? null;

    // Close paired box runner before running memory-order checks so workers/memory are freed cleanly.
    if (boxRunner) {
      await boxRunner.close().catch(() => {});
      boxRunner = null;
    }

    if (runMemoryOrder) {
      const orderRuns = [];
      if (orderRounds > 0) {
        orderRuns.push(...(await runNodeMemoryOrder({ rounds: orderRounds, engines: ['interpreted', 'translated'] })));
      }
      if (isBrowser && browserOrderRounds > 0) {
        orderRuns.push(
          ...(await runBrowserMemoryOrder({
            browser,
            browserName: browserChoice,
            server: benchServer,
            rounds: browserOrderRounds,
            engines: ['translated'],
          })),
        );
      }
      memoryOrder = combineMemoryOrderRuns(orderRuns);
    }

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
      const tpMiB = (WORKLOAD_MAP[id] ?? ARM64_SHOWCASE_MAP[id])?.throughputMiB ?? null;
      const entry = buildBenchmarkEntry({
        id,
        h5boxSamples: s.h5,
        nativeSamples: s.nat.length ? s.nat : null,
        pairOrder: s.nat.length ? s.order : null,
        check: s.check,
        checkOk: s.checkOk,
        throughputMiB: tpMiB && scale === 'small' ? tpMiB / SMALL_IO_DIVISOR : tpMiB,
        cpuStealNoisy,
        noiseThresholdPct: NOISE_IQR_PCT,
        noteOverride: isArm64 && Object.hasOwn(ARM64_WORKLOAD_NOTES, id) ? ARM64_WORKLOAD_NOTES[id] : null,
        experimentalOverride: isArm64 ? true : null,
      });
      if (entry) benchmarks.push(entry);
    }

    // Highlight cards (bench/ci/highlights.mjs) and the ARM64 showcase: optional, kept out of the paired categories and their summary.
    const parallel = takeParallel(benchmarks, { cpuCores: os.cpus().length });
    const showcase = takeShowcase(benchmarks);
    const footprint = isBrowser && !isArm64 ? measureFootprint({ distDir, benchmarks, rootfsPath, desktopPath }) : null;
    const highlights = Object.fromEntries(Object.entries({ primitives, parallel, footprint }).filter(([, v]) => v));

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

    const nativeVersions =
      isArm64 && nativeRunner
        ? nativeRunner.versions()
        : isArm64
          ? { pythonNative: null, bashNative: null, gawkNative: null, gitNative: null }
          : {
              pythonNative: parts.includes('python') ? cmdFirstLine(pythonNative, ['--version']) : null,
              bashNative: cmdFirstLine('bash', ['-c', 'echo "${BASH_VERSION%%(*}"']),
              gawkNative: cmdFirstLine('gawk', ['--version']) || cmdFirstLine('awk', ['--version']),
              gitNative: cmdFirstLine('git', ['--version']),
            };

    const summary = buildSummary(benchmarks);
    if (isArm64) summary.skippedCount = skipped.length;

    const data = {
      schemaVersion: SCHEMA_VERSION,
      run: {
        id: String(runId),
        browser: browserChoice,
        mode,
        ...(isArm64 ? { experimental: true, arch: os.arch() } : {}),
        ...(h5boxOnly ? { h5boxOnly: true } : {}),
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
        ...(isArm64 ? { arm64: true, orderRounds: runMemoryOrder ? orderRounds : 0, browserOrderRounds: runMemoryOrder && isBrowser ? browserOrderRounds : 0 } : { startupReps, startupWarmup }),
        pairing: h5boxOnly ? 'h5box-only' : 'AB/BA',
        nativeTmpfs: nativeTmpBase,
        noiseThresholdPct: NOISE_IQR_PCT,
        stealThresholdPct: STEAL_NOISY_PCT,
        parts,
      },
      env: {
        cpuModel: readCpuModel(),
        cpuCores: os.cpus().length,
        memGB: round(os.totalmem() / 2 ** 30, 1),
        arch: os.arch(),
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
        pythonNative: nativeVersions.pythonNative,
        pythonBox: boxVersions.pythonBox ?? null,
        nodeBox: boxVersions.nodeBox ?? null,
        bashNative: nativeVersions.bashNative,
        bashBox: boxVersions.bashBox ?? null,
        gawkNative: nativeVersions.gawkNative,
        gawkBox: boxVersions.gawkBox ?? null,
        gitNative: nativeVersions.gitNative,
        gitBox: boxVersions.gitBox ?? null,
        zigVersion: cmdFirstLine(process.env.ZIG || 'zig', ['version']),
        appsTag: appsMeta.tag ?? null,
        appsAsset: appsMeta.asset ?? null,
        appsSha256: appsMeta.sha256 ?? null,
        nodeRebuilt: Boolean(appsMeta.nodeRebuilt),
        rootfsSha256: isArm64 ? (arm64Img?.sha256 ?? null) : sha256File(rootfsPath),
        rootfsBytes: isArm64 ? (arm64Img?.bytes ?? null) : (fs.existsSync(rootfsPath) ? fs.statSync(rootfsPath).size : null),
        desktopSha256: isArm64 ? null : sha256File(desktopPath),
        desktopBytes: isArm64 ? null : (fs.existsSync(desktopPath) ? fs.statSync(desktopPath).size : null),
        ...(isArm64
          ? {
              a64PrepareSha256: sha256File(path.join(BENCH, 'prepare.sh')),
              arm64CoreSha256: sha256File(path.join(ROOT, 'src/arm64/core.wasm')),
              nativeRuntime: 'same aarch64 binaries (Debian 13 trixie + CPython 3.14 + static musl kernels)',
            }
          : {}),
      },
      summary,
      benchmarks,
      ...(skipped.length ? { skipped } : {}),
      ...(memoryOrder ? { memoryOrder } : {}),
      ...(Object.keys(highlights).length ? { highlights } : {}),
      ...(wasmKernelsRaw
        ? {
            wasmKernels: buildWasmKernelsSection(wasmKernelsRaw, {
              host: browserChoice,
              pairing: h5boxOnly ? 'h5box-only' : 'AB/BA',
              cpuStealNoisy,
              noiseThresholdPct: NOISE_IQR_PCT,
            }),
          }
        : {}),
      ...(mipsRaw ? { translationMips: buildTranslationMips(mipsRaw, { host: browserChoice, hostVersion: browserVersion }) } : {}),
      ...(showcase ? { showcase } : {}),
      problems,
    };

    const validationErrors = validateRunData(data);
    const jsonText = JSON.stringify(data, null, 2) + '\n';
    const jsonSha256 = createHash('sha256').update(jsonText).digest('hex');
    const summaryMd =
      renderMarkdownSummary(data, { jsonSha256, jsonFile: opts.out ? path.basename(opts.out) : null }) +
      renderHighlightsMarkdown(data.highlights ?? {}) +
      renderArm64ExtrasMarkdown(data);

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
    if (arm64Img) arm64Img.cleanup();
    if (browser) await browser.close().catch(() => {});
    if (benchServer) await benchServer.close().catch(() => {});
    if (firefoxTmpDir) fs.rmSync(firefoxTmpDir, { recursive: true, force: true });
    if (nativeRunner) nativeRunner.cleanup();
  }
}

if (import.meta.main) {
  await main();
}
