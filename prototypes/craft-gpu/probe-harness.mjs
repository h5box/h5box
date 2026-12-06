// Shared Playwright browser & measurement harness for the 3-app Craft GPU probe.
// Follows docs/webgpu.md ("怎样量的") and tests/e2e/display-bench.mjs.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

export const WEBGPU_SWITCHES = [
  '--enable-unsafe-webgpu',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--use-webgpu-adapter=swiftshader',
  '--use-angle=swiftshader',
];

export async function waitFor(read, predicate, description, timeout = 60000, interval = 25) {
  let value;
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    value = await read();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, interval));
  }
  throw new Error(`timeout waiting for ${description}: ${JSON.stringify(value)}`);
}

export async function serveProbe(repoRoot, imagePath) {
  const { createServer } = await import(path.join(repoRoot, 'scripts/serve.mjs'));
  const files = createServer(repoRoot);
  const imgStat = fs.statSync(imagePath);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/embedder') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><title>probe</title>');
      return;
    }
    if (u.pathname === '/probe-rootfs.h5img') {
      const baseHeaders = {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...baseHeaders, 'Content-Length': String(imgStat.size) }).end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), imgStat.size - 1) : imgStat.size - 1;
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${imgStat.size}`,
            'Content-Length': String(end - start + 1),
          });
          fs.createReadStream(imagePath, { start, end }).pipe(res);
          return;
        }
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(imgStat.size) });
      fs.createReadStream(imagePath).pipe(res);
      return;
    }
    files.emit('request', req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    pageUrl: `http://127.0.0.1:${port}/embedder`,
    close: () => new Promise((r) => server.close(r)),
  };
}

export async function launchTarget(repoRoot, kind) {
  let pw;
  try {
    pw = createRequire(import.meta.url)('playwright');
  } catch {
    pw = createRequire('/opt/pw/package.json')('playwright');
  }
  if (kind === 'chromium-webgpu') {
    const browser = await pw.chromium.launch({ args: WEBGPU_SWITCHES });
    return { browser, close: () => browser.close() };
  }
  if (kind === 'chromium-gles') {
    const browser = await pw.chromium.launch();
    return { browser, close: () => browser.close() };
  }
  if (kind === 'firefox-gles') {
    const xvfb = ['/usr/bin/Xvfb', '/usr/local/bin/Xvfb'].find((f) => fs.existsSync(f));
    if (!xvfb) throw new Error('Xvfb not found for firefox-gles');
    const display = ':' + (90 + Math.floor(Math.random() * 400));
    const server = spawn(xvfb, [display, '-screen', '0', '1280x1024x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const browser = await pw.firefox.launch({ env: { ...process.env, DISPLAY: display } });
      return {
        browser,
        close: async () => {
          await browser.close();
          server.kill();
        },
      };
    } catch (e) {
      server.kill();
      throw e;
    }
  }
  if (kind === 'webkit') {
    const browser = await pw.webkit.launch();
    return { browser, close: () => browser.close() };
  }
  throw new Error(`unknown browser kind: ${kind}`);
}

export async function bootBoxInPage(page, { width = 1280, height = 800, memoryLimitMB = 2048 } = {}) {
  await page.evaluate(
    async ({ width, height, memoryLimitMB }) => {
      const { boot } = await import('/dist/h5box.js');
      document.body.style.margin = '0';
      const container = document.createElement('div');
      container.id = 'screen';
      container.style.cssText = `position:fixed; left:0; top:0; width:${width}px; height:${height}px`;
      document.body.append(container);
      window.box = await boot({
        rootfs: '/probe-rootfs.h5img',
      });
      await window.box.display.enable({ width, height });
      await window.box.display.attach(container, { shell: false, clipboard: false });
      const dec = new TextDecoder();
      window.probeRun = { stdout: '', stderr: '', result: null, started: 0 };
      window.startApp = (argv, env = {}) => {
        window.probeRun = { stdout: '', stderr: '', result: null, started: performance.timeOrigin + performance.now() };
        window.box
          .exec(argv, {
            env,
            onStdout: (b) => (window.probeRun.stdout += dec.decode(b, { stream: true })),
            onStderr: (b) => (window.probeRun.stderr += dec.decode(b, { stream: true })),
          })
          .then(
            (r) => (window.probeRun.result = r),
            (e) => (window.probeRun.result = { error: String(e) }),
          );
        return window.probeRun.started;
      };
    },
    { width, height, memoryLimitMB },
  );
}

export async function sampleProcessAndGpu(page, gpuWorker, pid) {
  const counts = await gpuWorker.evaluate(() => ({
    ...self.h5boxGpu,
    now: performance.timeOrigin + performance.now(),
  }));
  const info = await page.evaluate(async (pid) => {
    let cpu = null;
    try {
      const stat = await window.box.readFile(`/proc/${pid}/stat`, 'utf-8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      cpu = (Number(fields[11]) + Number(fields[12])) * 10;
    } catch {}
    const usage = await window.box.usage();
    const proc = usage.processes.find((p) => p.pid === pid) ?? null;
    return {
      cpu,
      memoryBytes: proc?.memoryBytes ?? 0,
      threads: proc?.threads ?? 0,
      boxMemoryBytes: usage.box.memoryBytes,
      boxTasks: usage.box.tasks,
    };
  }, pid);
  return { ...counts, ...info };
}

export function startUsageTracker(page, pidGetter, intervalMs = 300) {
  let peakMem = 0;
  let peakThreads = 0;
  let peakBoxMem = 0;
  let stopped = false;
  let timer = null;
  const poll = async () => {
    if (stopped) return;
    try {
      const pid = pidGetter();
      const usage = await page.evaluate(async () => window.box.usage());
      peakBoxMem = Math.max(peakBoxMem, usage.box.memoryBytes);
      if (pid) {
        const proc = usage.processes.find((p) => p.pid === pid);
        if (proc) {
          peakMem = Math.max(peakMem, proc.memoryBytes);
          peakThreads = Math.max(peakThreads, proc.threads);
        }
      }
    } catch {}
    if (!stopped) timer = setTimeout(poll, intervalMs);
  };
  timer = setTimeout(poll, intervalMs);
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      return { peakMem, peakThreads, peakBoxMem };
    },
  };
}
