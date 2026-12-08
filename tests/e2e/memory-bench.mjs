#!/usr/bin/env node
// Memory benchmark for running Python (stdlib, numpy, pandas) on the desktop page (?lang=zh).
//
// Measures per scenario (default 3 runs, median reported):
//   * page renderer process RSS & PSS (from Linux /proc; Chromium locates processes via CDP SystemInfo.getProcessInfo)
//   * total RSS & PSS across all browser processes
//   * performance.measureUserAgentSpecificMemory() broken down by worker (Chromium; null on Firefox)
//   * in-box box.usage() (per-process and box memory) and /proc/meminfo
//   * HTTP Range requests/bytes fetched from desktop.h5img and wall time per command
//   * (optional / --import-files) exact uncompressed file bytes loaded into memfs per Python import (in Node)
//
// Usage:
//   node tests/e2e/memory-bench.mjs [--reps 3] [--only <regex>] [--mode desktop|read-first]
//                                   [--idle-sec 40] [--out results.json] [--no-ua-mem] [--import-files]
//   BROWSER=firefox node tests/e2e/memory-bench.mjs --reps 3

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createServer } from '../../scripts/serve.mjs';

const { values: opts } = parseArgs({
  options: {
    reps: { type: 'string', default: '3' },
    only: { type: 'string' },
    mode: { type: 'string', default: 'desktop' },
    'idle-sec': { type: 'string', default: '40' },
    out: { type: 'string' },
    'no-ua-mem': { type: 'boolean', default: false },
    'import-files': { type: 'boolean', default: false },
    'no-browser': { type: 'boolean', default: false },
  },
});

const browserName = process.env.BROWSER ?? 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(browserName)) {
  throw new Error(`BROWSER=${browserName}: expected chromium, firefox, or webkit`);
}
if (!['desktop', 'read-first'].includes(opts.mode)) {
  throw new Error(`--mode ${opts.mode}: expected desktop or read-first`);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const reps = Math.max(1, Number(opts.reps));
const idleSec = Math.max(0, Number(opts['idle-sec']));
const onlyRe = opts.only ? new RegExp(opts.only) : null;
const mib = (bytes) => (bytes == null ? null : +(bytes / (1024 * 1024)).toFixed(2));
const median = (arr) => {
  const nums = arr.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
};

// --- Linux /proc memory inspection ------------------------------------------------

function readProcMem(pid) {
  let statusText;
  try {
    statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  } catch {
    return null;
  }
  const getKb = (text, key) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm').exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const name = /^Name:\s+(.+)$/m.exec(statusText)?.[1]?.trim() ?? '';
  const ppid = Number(/^PPid:\s+(\d+)/m.exec(statusText)?.[1] ?? 0);
  const threads = Number(/^Threads:\s+(\d+)/m.exec(statusText)?.[1] ?? 0);
  let rssBytes = getKb(statusText, 'VmRSS');
  let pssBytes = null;
  let pssAnonBytes = null;
  let privateDirtyBytes = null;
  try {
    const rollup = fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const r = getKb(rollup, 'Rss');
    if (r !== null) rssBytes = r;
    pssBytes = getKb(rollup, 'Pss');
    pssAnonBytes = getKb(rollup, 'Pss_Anon');
    privateDirtyBytes = getKb(rollup, 'Private_Dirty');
  } catch {
    // smaps_rollup may be unavailable or unreadable on some systems/processes.
  }
  let cmdline = '';
  try {
    cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
  } catch {}
  return { pid, ppid, name, threads, rssBytes, pssBytes, pssAnonBytes, privateDirtyBytes, cmdline };
}

function allDescendantPids(rootPid) {
  const children = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return new Set(rootPid ? [rootPid] : []);
  }
  for (const e of entries) {
    if (!/^\d+$/.test(e)) continue;
    const pid = Number(e);
    try {
      const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(st)?.[1] ?? 0);
      let list = children.get(ppid);
      if (!list) children.set(ppid, (list = []));
      list.push(pid);
    } catch {}
  }
  const seen = new Set();
  if (!rootPid) return seen;
  const q = [rootPid];
  seen.add(rootPid);
  while (q.length) {
    const cur = q.shift();
    for (const c of children.get(cur) ?? []) {
      if (!seen.has(c)) {
        seen.add(c);
        q.push(c);
      }
    }
  }
  return seen;
}

function classifyProc(info, cdpType, bName) {
  if (cdpType) return cdpType;
  const cmd = info.cmdline;
  if (bName === 'chromium') {
    const m = /--type=([^\s]+)/.exec(cmd);
    return m ? m[1] : 'browser';
  }
  if (bName === 'firefox') {
    if (!cmd.includes('-contentproc')) return 'browser';
    if (/\btab$/.test(cmd) || info.name.includes('Web Content') || info.name.includes('Isolated Web')) return 'renderer';
    const last = cmd.trim().split(/\s+/).pop() || 'child';
    return `child:${last}`;
  }
  return info.name || 'other';
}

function findBrowserPids(bName) {
  const desc = allDescendantPids(process.pid);
  const pids = new Set();
  const pat = bName === 'firefox' ? /firefox/i : bName === 'webkit' ? /webkit|minibrowser/i : /chrom|headless_shell/i;
  for (const pid of desc) {
    if (pid === process.pid) continue;
    const m = readProcMem(pid);
    if (!m) continue;
    if (pat.test(m.name) || pat.test(m.cmdline)) {
      pids.add(pid);
      for (const c of allDescendantPids(pid)) pids.add(c);
    }
  }
  return pids;
}

async function sampleBrowserMemory(browser, browserCdp, bName) {
  const pids = findBrowserPids(bName);
  const cdpTypes = new Map();
  let cdpUsed = false;
  if (browserCdp) {
    try {
      const { processInfo } = await browserCdp.send('SystemInfo.getProcessInfo');
      cdpUsed = true;
      for (const p of processInfo ?? []) {
        if (typeof p.id === 'number' && p.id > 0) {
          pids.add(p.id);
          cdpTypes.set(p.id, p.type);
          if (p.type === 'browser') for (const c of allDescendantPids(p.id)) pids.add(c);
        }
      }
    } catch {}
  }
  const procs = [];
  for (const pid of pids) {
    const m = readProcMem(pid);
    if (!m) continue;
    const type = classifyProc(m, cdpTypes.get(pid), bName);
    procs.push({ ...m, type });
  }
  const renderers = procs
    .filter((p) => p.type === 'renderer' && !p.cmdline.includes('--extension-process'))
    .sort((a, b) => (b.rssBytes ?? 0) - (a.rssBytes ?? 0));
  const renderer = renderers[0] ?? null;

  let totalRss = 0;
  let totalPss = 0;
  let pssComplete = procs.length > 0;
  const byType = {};
  for (const p of procs) {
    if (p.rssBytes != null) totalRss += p.rssBytes;
    if (p.pssBytes != null) totalPss += p.pssBytes;
    else pssComplete = false;
    const b = (byType[p.type] ??= { count: 0, rssBytes: 0, pssBytes: 0 });
    b.count++;
    b.rssBytes += p.rssBytes ?? 0;
    b.pssBytes += p.pssBytes ?? 0;
  }
  return {
    cdpUsed,
    renderer: renderer
      ? {
          pid: renderer.pid,
          rssBytes: renderer.rssBytes,
          pssBytes: renderer.pssBytes,
          pssAnonBytes: renderer.pssAnonBytes,
          privateDirtyBytes: renderer.privateDirtyBytes,
          threads: renderer.threads,
          rendererCount: renderers.length,
        }
      : null,
    renderers: renderers.map((r) => ({
      pid: r.pid,
      name: r.name,
      rssBytes: r.rssBytes,
      pssBytes: r.pssBytes,
      threads: r.threads,
    })),
    total: {
      rssBytes: totalRss,
      pssBytes: pssComplete ? totalPss : null,
      processCount: procs.length,
    },
    byType,
  };
}

// --- performance.measureUserAgentSpecificMemory() ---------------------------------

function summarizeUaMemory(raw) {
  if (!raw || !raw.supported) return raw;
  const buckets = {
    window: 0,
    kernelWorker: 0,
    displayWorker: 0,
    gpuWorker: 0,
    serviceWorker: 0,
    processWorkers: 0,
    processWorkerCount: 0,
    processWorkerSizes: [],
    shared: 0,
    other: 0,
  };
  const otherEntries = [];
  for (const entry of raw.breakdown) {
    const bytes = entry.bytes ?? 0;
    const types = entry.types ?? [];
    const attr = entry.attribution ?? [];
    if (types.includes('Shared') || attr.length === 0 || attr.length > 1) {
      buckets.shared += bytes;
      continue;
    }
    const a = attr[0];
    const url = a.url || '';
    const scope = a.scope || '';
    if (scope === 'Window') {
      buckets.window += bytes;
    } else if (url.includes('kernel.worker')) {
      buckets.kernelWorker += bytes;
    } else if (url.includes('display.worker')) {
      buckets.displayWorker += bytes;
    } else if (url.includes('gpu.worker')) {
      buckets.gpuWorker += bytes;
    } else if (scope === 'ServiceWorkerGlobalScope' || url.includes('portal.sw')) {
      buckets.serviceWorker += bytes;
    } else if (scope === 'DedicatedWorkerGlobalScope' && (url.startsWith('blob:') || url.includes('process.worker'))) {
      buckets.processWorkers += bytes;
      if (bytes > 0) {
        buckets.processWorkerCount++;
        buckets.processWorkerSizes.push(bytes);
      }
    } else {
      buckets.other += bytes;
      if (bytes > 0) otherEntries.push(entry);
    }
  }
  buckets.processWorkerSizes.sort((a, b) => b - a);
  return {
    supported: true,
    ms: raw.ms,
    bytes: raw.bytes,
    buckets,
    otherEntries,
    breakdown: raw.breakdown,
  };
}

async function measureUaMemory(page) {
  const raw = await page.evaluate(async () => {
    if (typeof performance.measureUserAgentSpecificMemory !== 'function') {
      return { supported: false, reason: 'unavailable' };
    }
    const t0 = performance.now();
    try {
      const m = await performance.measureUserAgentSpecificMemory();
      return {
        supported: true,
        ms: Math.round(performance.now() - t0),
        bytes: m.bytes,
        breakdown: m.breakdown.map((b) => ({
          bytes: b.bytes,
          types: [...b.types],
          attribution: b.attribution.map((a) => ({ url: a.url, scope: a.scope })),
        })),
      };
    } catch (err) {
      return { supported: false, reason: String(err) };
    }
  });
  return summarizeUaMemory(raw);
}

// --- In-box metrics ---------------------------------------------------------------

async function readBoxMetrics(page) {
  return page.evaluate(async () => {
    const box = window.h5box;
    const usage = await box.usage();
    const meminfoText = await box.readFile('/proc/meminfo', 'utf-8');
    const meminfo = {};
    for (const line of meminfoText.split('\n')) {
      const m = /^(\w+):\s+(\d+)\s+kB/.exec(line);
      if (m) meminfo[m[1]] = Number(m[2]) * 1024;
    }
    const procs = [];
    for (const p of usage.processes) {
      if (p.pid === 1) continue;
      let vmRssBytes = null;
      let vmHwmBytes = null;
      try {
        const st = await box.readFile(`/proc/${p.pid}/status`, 'utf-8');
        const r = /VmRSS:\s+(\d+)\s+kB/.exec(st);
        const h = /VmHWM:\s+(\d+)\s+kB/.exec(st);
        if (r) vmRssBytes = Number(r[1]) * 1024;
        if (h) vmHwmBytes = Number(h[1]) * 1024;
      } catch {}
      procs.push({
        pid: p.pid,
        comm: p.comm,
        memoryBytes: p.memoryBytes,
        threads: p.threads,
        vmRssBytes,
        vmHwmBytes,
      });
    }
    return {
      box: usage.box,
      processes: procs,
      meminfo,
    };
  });
}

// --- Exact memfs loaded bytes per import (in Node against desktop.h5img) ----------

async function measureImportFileTotals() {
  const imagePath = path.join(root, 'demo/desktop.h5img');
  if (!fs.existsSync(imagePath)) {
    return { error: `missing ${imagePath}` };
  }
  const { createKernel, mountImage, run } = await import(new URL('../../src/node/index.ts', import.meta.url).href);
  const { MemDir, MemFile } = await import(new URL('../../src/kernel/fs/memfs.ts', import.meta.url).href);
  const imageBytes = new Uint8Array(fs.readFileSync(imagePath));

  const walkLoaded = (rootDir) => {
    const files = new Map();
    const walk = (dir, prefix) => {
      for (const [name, node] of dir.entries) {
        const p = prefix ? `${prefix}/${name}` : `/${name}`;
        if (node instanceof MemDir) walk(node, p);
        else if (node instanceof MemFile && node.isLoaded) files.set(p, node.size);
      }
    };
    walk(rootDir, '');
    return files;
  };

  const classifyExt = (p) => {
    if (p.endsWith('.wasm') || p === '/usr/bin/python3' || p === '/usr/bin/python3.14') return 'executable';
    if (p.endsWith('.so')) return 'so';
    if (p.endsWith('.pyc')) return 'pyc';
    if (p.endsWith('.py')) return 'py';
    return 'other';
  };

  const summarizeDiff = (before, after) => {
    let totalBytes = 0;
    let totalCount = 0;
    const byKind = {};
    const top = [];
    for (const [p, size] of after) {
      if (before.has(p)) continue;
      totalBytes += size;
      totalCount++;
      const k = classifyExt(p);
      const b = (byKind[k] ??= { count: 0, bytes: 0 });
      b.count++;
      b.bytes += size;
      top.push({ path: p, bytes: size });
    }
    top.sort((a, b) => b.bytes - a.bytes);
    return { count: totalCount, bytes: totalBytes, mib: mib(totalBytes), byKind, largest: top.slice(0, 8) };
  };

  const kernel = createKernel();
  try {
    await mountImage(kernel, imageBytes);
    const base = walkLoaded(kernel.rootfs.root);
    const steps = [
      { name: 'py-pass', args: ['-c', 'pass'] },
      { name: 'numpy-import', args: ['-c', 'import numpy'] },
      { name: 'pandas-import', args: ['-c', 'import pandas'] },
    ];
    const results = {};
    let prev = base;
    for (const s of steps) {
      const t0 = performance.now();
      const r = await run(kernel, { path: '/usr/bin/python3', argv: ['python3', ...s.args], timeoutMs: 120_000 });
      const ms = Math.round(performance.now() - t0);
      if (r.code !== 0) throw new Error(`import-files ${s.name} failed (${r.code}): ${r.stderr}`);
      const cur = walkLoaded(kernel.rootfs.root);
      results[s.name] = {
        nodeMs: ms,
        delta: summarizeDiff(prev, cur),
        cumulative: summarizeDiff(base, cur),
      };
      prev = cur;
    }
    // Also check total size of /usr/lib/python3.14 (stdlib vs site-packages) and /usr/bin/python3
    const treeStats = (startPath) => {
      const parts = startPath.split('/').filter(Boolean);
      let node = kernel.rootfs.root;
      for (const p of parts) node = node?.lookup?.(p, null);
      if (!node) return null;
      let count = 0;
      let bytes = 0;
      let siteCount = 0;
      let siteBytes = 0;
      const walk = (d, inSite) => {
        for (const [name, child] of d.entries) {
          const s = inSite || name === 'site-packages';
          if (child instanceof MemDir) walk(child, s);
          else if (child instanceof MemFile) {
            count++;
            bytes += child.size;
            if (s) {
              siteCount++;
              siteBytes += child.size;
            }
          }
        }
      };
      if (node instanceof MemDir) walk(node, false);
      else if (node instanceof MemFile) {
        count = 1;
        bytes = node.size;
      }
      return {
        totalCount: count,
        totalBytes: bytes,
        stdlibCount: count - siteCount,
        stdlibBytes: bytes - siteBytes,
        sitePackagesCount: siteCount,
        sitePackagesBytes: siteBytes,
      };
    };
    return {
      python3Bytes: treeStats('/usr/bin/python3')?.totalBytes ?? null,
      pythonLib: treeStats('/usr/lib/python3.14'),
      steps: results,
    };
  } finally {
    kernel.stop();
  }
}

// --- Browser scenario runners -----------------------------------------------------

async function execInBox(page, cmd, timeoutMs = 300_000) {
  return page.evaluate(
    async ({ cmd, timeoutMs }) => {
      const t0 = performance.now();
      const res = await window.h5box.exec(cmd, { timeoutMs });
      const ms = +(performance.now() - t0).toFixed(1);
      if (res.exitCode !== 0) {
        throw new Error(`exec failed (${res.exitCode}): ${JSON.stringify(cmd)}\nstdout: ${res.stdout.slice(0, 400)}\nstderr: ${res.stderr.slice(0, 400)}`);
      }
      return { ms, stdout: res.stdout.trim() };
    },
    { cmd, timeoutMs },
  );
}

/** Spawns `count` long-lived processes, waits for each to emit `marker` on stdout/stderr, runs `onAlive`, then stops them. */
async function withLiveProcesses(page, spec, onAlive) {
  const { startMs } = await page.evaluate(
    async ({ path: bin, args, count, openStdin, marker, stream }) => {
      const t0 = performance.now();
      const dec = new TextDecoder();
      const procs = [];
      const ready = [];
      for (let i = 0; i < count; i++) {
        let buf = '';
        let resolveReady;
        const pReady = new Promise((r) => (resolveReady = r));
        const onData = (d) => {
          buf += dec.decode(d, { stream: true });
          if (buf.includes(marker)) resolveReady();
        };
        const proc = window.h5box.run(bin, args, {
          openStdin: !!openStdin,
          onStdout: stream === 'stdout' ? onData : undefined,
          onStderr: stream === 'stderr' ? onData : undefined,
        });
        procs.push(proc);
        ready.push(
          Promise.race([
            pReady,
            proc.exited.then((s) => {
              throw new Error(`process exited early before marker ${JSON.stringify(marker)}: ${JSON.stringify(s)} output=${JSON.stringify(buf)}`);
            }),
          ]),
        );
      }
      await Promise.all(ready);
      // Small settle for final syscalls / prompt flush.
      await new Promise((r) => setTimeout(r, 100));
      window.__memBenchProcs = procs;
      return { startMs: +(performance.now() - t0).toFixed(1) };
    },
    spec,
  );
  try {
    const sample = await onAlive(startMs);
    return sample;
  } finally {
    await page.evaluate(
      async ({ closeStdin }) => {
        const procs = window.__memBenchProcs ?? [];
        window.__memBenchProcs = [];
        await Promise.all(
          procs.map(async (p) => {
            try {
              if (closeStdin) await p.closeStdin();
              else await p.kill(15);
            } catch {}
            await Promise.race([p.exited, new Promise((r) => setTimeout(r, 10_000))]);
          }),
        );
      },
      { closeStdin: !!spec.openStdin },
    );
  }
}

async function runSingleRep(playwright, server, port, repIndex) {
  const url = `http://127.0.0.1:${port}/?lang=zh`;
  let netReqs = 0;
  let netBytes = 0;
  const onReq = (req, res) => {
    if (!req.url.split('?')[0].endsWith('/desktop.h5img')) return;
    netReqs++;
    for (const m of ['write', 'end']) {
      const orig = res[m].bind(res);
      res[m] = (chunk, ...rest) => {
        if (chunk && typeof chunk !== 'function') netBytes += Buffer.byteLength(chunk);
        return orig(chunk, ...rest);
      };
    }
  };
  server.on('request', onReq);

  const takeNet = () => {
    const r = { requests: netReqs, bytes: netBytes };
    netReqs = 0;
    netBytes = 0;
    return r;
  };

  // Full Chromium (--headless=new via channel:'chromium') supports performance.measureUserAgentSpecificMemory(),
  // whereas Playwright's default chromium_headless_shell does not.
  const launchOpts = browserName === 'chromium' ? { channel: 'chromium' } : {};
  const browser = await playwright[browserName].launch(launchOpts).catch(() => playwright[browserName].launch());
  const browserVersion = browser.version();
  let browserCdp = null;
  if (browserName === 'chromium') {
    try {
      browserCdp = await browser.newBrowserCDPSession();
    } catch {}
  }

  const results = [];
  const shouldRun = (name) => !onlyRe || onlyRe.test(name);

  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(m.text());
    });

    const tBoot = performance.now();
    await page.goto(url);
    await page.waitForFunction(
      () => document.documentElement.dataset.state === 'ready' && !document.getElementById('splash') && !!window.h5box,
      null,
      { timeout: 180_000, polling: 100 },
    );
    // Let the initial /root volume commit settle so idle is truly idle.
    await page.evaluate(async () => {
      const deadline = performance.now() + 8000;
      while (window.h5box.volumesPending && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 500));
    });
    const bootMs = +(performance.now() - tBoot).toFixed(1);

    const record = async (name, cmdMs) => {
      const net = takeNet();
      const box = await readBoxMetrics(page);
      const procBefore = await sampleBrowserMemory(browser, browserCdp, browserName);
      let ua = null;
      let procAfter = null;
      if (!opts['no-ua-mem']) {
        ua = await measureUaMemory(page);
        procAfter = await sampleBrowserMemory(browser, browserCdp, browserName);
      }
      const entry = {
        name,
        cmdMs,
        net,
        proc: procBefore,
        procAfterUa: procAfter,
        ua,
        box,
      };
      results.push(entry);
      const rRss = mib(procBefore.renderer?.rssBytes);
      const rPss = mib(procBefore.renderer?.pssBytes);
      const tRss = mib(procBefore.total.rssBytes);
      const uaTotal = ua?.supported ? mib(ua.bytes) : 'n/a';
      const afterRss = procAfter ? mib(procAfter.renderer?.rssBytes) : null;
      const cachedMib = mib(box.meminfo.Cached ?? 0);
      const boxMem = mib(box.box.memoryBytes);
      console.log(
        `  [rep ${repIndex + 1}] ${name.padEnd(16)} time=${String(cmdMs ?? '-').padStart(7)}ms  ` +
          `rendRSS=${String(rRss).padStart(6)}MiB (PSS=${String(rPss).padStart(6)})  ` +
          `allRSS=${String(tRss).padStart(6)}MiB  ` +
          `UA=${String(uaTotal).padStart(6)}MiB` +
          (afterRss != null ? ` (postUA=${afterRss}MiB)` : '') +
          `  boxMem=${boxMem}MiB Cached=${cachedMib}MiB  net=${net.requests}req/${mib(net.bytes)}MiB`,
      );
      return entry;
    };

    if (opts.mode === 'desktop') {
      if (shouldRun('idle')) await record('idle', bootMs);
      else takeNet();

      if (shouldRun('py-pass-1')) {
        const r = await execInBox(page, ['python3', '-c', 'pass']);
        await record('py-pass-1', r.ms);
      }
      if (shouldRun('py-pass-2')) {
        const r = await execInBox(page, ['python3', '-c', 'pass']);
        await record('py-pass-2', r.ms);
      }
      if (shouldRun('two-py-sleep')) {
        await withLiveProcesses(
          page,
          {
            path: '/usr/bin/python3',
            args: ['-c', 'import time; print("READY", flush=True); time.sleep(600)'],
            count: 2,
            openStdin: false,
            marker: 'READY',
            stream: 'stdout',
          },
          (startMs) => record('two-py-sleep', startMs),
        );
      }
      if (shouldRun('two-py-repl')) {
        await withLiveProcesses(
          page,
          {
            path: '/usr/bin/python3',
            args: ['-i'],
            count: 2,
            openStdin: true,
            marker: '>>> ',
            stream: 'stderr',
          },
          (startMs) => record('two-py-repl', startMs),
        );
      }
      if (shouldRun('numpy-import')) {
        const r = await execInBox(page, ['python3', '-c', 'import numpy']);
        await record('numpy-import', r.ms);
      }
      if (shouldRun('numpy-rand')) {
        const r = await execInBox(page, ['python3', '-c', 'import numpy; print(numpy.random.rand(1000, 1000).sum())']);
        await record('numpy-rand', r.ms);
      }
      if (shouldRun('numpy-two-sleep')) {
        await withLiveProcesses(
          page,
          {
            path: '/usr/bin/python3',
            args: ['-c', 'import numpy, time; print("READY", flush=True); time.sleep(600)'],
            count: 2,
            openStdin: false,
            marker: 'READY',
            stream: 'stdout',
          },
          (startMs) => record('numpy-two-sleep', startMs),
        );
      }
      if (shouldRun('pandas-import')) {
        const r = await execInBox(page, ['python3', '-c', 'import pandas']);
        await record('pandas-import', r.ms);
      }
      if (shouldRun('pandas-groupby')) {
        const r = await execInBox(page, [
          'python3',
          '-c',
          'import pandas as pd, numpy as np; rng = np.random.default_rng(0); df = pd.DataFrame({"k": rng.integers(0, 100, 100_000), "v": rng.random(100_000)}); r = df.groupby("k")["v"].mean(); print(len(r), round(float(r.mean()), 4))',
        ]);
        await record('pandas-groupby', r.ms);
      }
      if (shouldRun('read-stdlib')) {
        const r = await execInBox(page, 'find /usr/lib/python3.14 -type f -exec cat {} + > /dev/null');
        await record('read-stdlib', r.ms);
      }
      if (shouldRun('idle-40s')) {
        await new Promise((r) => setTimeout(r, idleSec * 1000));
        await record('idle-40s', idleSec * 1000);
      }
    } else if (opts.mode === 'read-first') {
      if (shouldRun('idle')) await record('idle', bootMs);
      else takeNet();

      if (shouldRun('read-stdlib-py')) {
        const r = await execInBox(
          page,
          'find /usr/lib/python3.14 -path /usr/lib/python3.14/site-packages -prune -o -type f -exec cat {} + > /dev/null && cat /usr/bin/python3 > /dev/null',
        );
        await record('read-stdlib-py', r.ms);
      }
      if (shouldRun('py-pass-1')) {
        const r = await execInBox(page, ['python3', '-c', 'pass']);
        await record('py-pass-1', r.ms);
      }
      if (shouldRun('idle-40s')) {
        await new Promise((r) => setTimeout(r, idleSec * 1000));
        await record('idle-40s', idleSec * 1000);
      }
    }

    await page.evaluate(() => window.h5box?.shutdown?.()).catch(() => {});
    return { browserVersion, errors, scenarios: results };
  } finally {
    server.off('request', onReq);
    await browser.close();
  }
}

function aggregateRuns(runs) {
  if (runs.length === 0) return [];
  const names = runs[0].scenarios.map((s) => s.name);
  return names.map((name) => {
    const items = runs.map((r) => r.scenarios.find((s) => s.name === name)).filter(Boolean);
    const uaSupported = items.some((x) => x.ua?.supported);
    const uaMed = uaSupported
      ? {
          bytes: median(items.map((x) => x.ua?.bytes)),
          window: median(items.map((x) => x.ua?.buckets?.window)),
          kernelWorker: median(items.map((x) => x.ua?.buckets?.kernelWorker)),
          displayWorker: median(items.map((x) => x.ua?.buckets?.displayWorker)),
          gpuWorker: median(items.map((x) => x.ua?.buckets?.gpuWorker)),
          serviceWorker: median(items.map((x) => x.ua?.buckets?.serviceWorker)),
          processWorkers: median(items.map((x) => x.ua?.buckets?.processWorkers)),
          processWorkerCount: median(items.map((x) => x.ua?.buckets?.processWorkerCount)),
          shared: median(items.map((x) => x.ua?.buckets?.shared)),
          other: median(items.map((x) => x.ua?.buckets?.other)),
        }
      : null;
    return {
      name,
      cmdMs: median(items.map((x) => x.cmdMs)),
      cmdMsAll: items.map((x) => x.cmdMs),
      rendererRssBytes: median(items.map((x) => x.proc.renderer?.rssBytes)),
      rendererPssBytes: median(items.map((x) => x.proc.renderer?.pssBytes)),
      rendererPssAnonBytes: median(items.map((x) => x.proc.renderer?.pssAnonBytes)),
      rendererPostUaRssBytes: median(items.map((x) => x.procAfterUa?.renderer?.rssBytes)),
      rendererPostUaPssBytes: median(items.map((x) => x.procAfterUa?.renderer?.pssBytes)),
      totalRssBytes: median(items.map((x) => x.proc.total.rssBytes)),
      totalPssBytes: median(items.map((x) => x.proc.total.pssBytes)),
      ua: uaMed,
      boxMemoryBytes: median(items.map((x) => x.box.box.memoryBytes)),
      boxFsBytes: median(items.map((x) => x.box.box.fsBytes)),
      meminfoCachedBytes: median(items.map((x) => x.box.meminfo.Cached)),
      meminfoFreeBytes: median(items.map((x) => x.box.meminfo.MemFree)),
      meminfoTotalBytes: median(items.map((x) => x.box.meminfo.MemTotal)),
      netRequests: median(items.map((x) => x.net.requests)),
      netBytes: median(items.map((x) => x.net.bytes)),
      sampleProcesses: items[Math.floor(items.length / 2)]?.box.processes ?? [],
    };
  });
}

// --- main -------------------------------------------------------------------------

const output = {
  browser: browserName,
  browserVersion: null,
  mode: opts.mode,
  reps,
  idleSec,
  uaMemEnabled: !opts['no-ua-mem'],
  importFiles: null,
  summary: [],
  runs: [],
};

if (opts['import-files']) {
  console.log('measuring exact memfs file totals per import (Node)...');
  output.importFiles = await measureImportFileTotals();
  console.log(JSON.stringify(output.importFiles, null, 2));
}

if (!opts['no-browser']) {
  const playwright = createRequire(import.meta.url)('playwright');
  const server = createServer(path.join(root, 'demo'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  console.log(`memory-bench: browser=${browserName} mode=${opts.mode} reps=${reps} port=${port}`);
  try {
    for (let i = 0; i < reps; i++) {
      console.log(`--- rep ${i + 1}/${reps} ---`);
      const r = await runSingleRep(playwright, server, port, i);
      output.browserVersion = r.browserVersion;
      if (r.errors.length) console.warn(`  [rep ${i + 1} page errors]: ${r.errors.join(' | ')}`);
      output.runs.push(r);
    }
  } finally {
    server.close();
  }
  output.summary = aggregateRuns(output.runs);

  console.log('\n=== MEDIAN SUMMARY (MiB / ms) ===');
  console.log(
    `${'scenario'.padEnd(16)} ${'ms'.padStart(7)} ${'rendRSS'.padStart(8)} ${'rendPSS'.padStart(8)} ` +
      `${'postUA'.padStart(8)} ${'allRSS'.padStart(8)} ${'UA_tot'.padStart(8)} ${'UA_kern'.padStart(8)} ` +
      `${'UA_proc'.padStart(8)} ${'UA_shr'.padStart(8)} ${'boxMem'.padStart(7)} ${'Cached'.padStart(7)}`,
  );
  for (const s of output.summary) {
    const f = (b, w = 8) => (b == null ? '-'.padStart(w) : mib(b).toFixed(1).padStart(w));
    console.log(
      `${s.name.padEnd(16)} ${String(s.cmdMs == null ? '-' : Math.round(s.cmdMs)).padStart(7)} ` +
        `${f(s.rendererRssBytes)} ${f(s.rendererPssBytes)} ${f(s.rendererPostUaRssBytes)} ${f(s.totalRssBytes)} ` +
        `${f(s.ua?.bytes)} ${f(s.ua?.kernelWorker)} ${f(s.ua?.processWorkers)} ${f(s.ua?.shared)} ` +
        `${f(s.boxMemoryBytes, 7)} ${f(s.meminfoCachedBytes, 7)}`,
    );
  }
}

if (opts.out) {
  fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
  fs.writeFileSync(opts.out, JSON.stringify(output, null, 2) + '\n');
  console.log(`wrote ${opts.out}`);
}
