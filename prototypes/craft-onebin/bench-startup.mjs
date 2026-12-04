#!/usr/bin/env node
// Benchmark startup latency (cold, warm 5x, and in Chromium with GUI already open)
// and per-process linear memory for `info <small.docx>`:
//   - baseline wordcraft-cli.wasm
//   - combined wordcraft.wasm (onebin)
//
// Usage:
//   node prototypes/craft-onebin/bench-startup.mjs --mode node \
//     --apps-dir <dir> --ctrl-cli <wordcraft-cli.wasm> --onebin <wordcraft.wasm> [--runs 5] [--json]
//   node prototypes/craft-onebin/bench-startup.mjs --mode chromium \
//     --apps-dir <dir> --ctrl-cli <wordcraft-cli.wasm> --onebin <wordcraft.wasm> [--runs 5] [--json]
//   (chromium mode requires `dist/` built and Playwright available on NODE_PATH, e.g. in h5box-playwright:1.63-all)

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));
const { buildRootfs } = await import(path.join(ROOT, 'tools/mkrootfs.mjs'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const mode = arg('--mode') ?? 'node';
assert.ok(mode === 'node' || mode === 'chromium', `expected --mode node|chromium, got ${mode}`);
const appsDir = path.resolve(arg('--apps-dir') ?? path.join(ROOT, 'demo/apps'));
const ctrlCliPath = path.resolve(arg('--ctrl-cli') ?? path.join(appsDir, 'wordcraft-cli.wasm'));
const onebinPath = path.resolve(arg('--onebin') ?? path.join(appsDir, 'wordcraft.wasm'));
const runs = Number(arg('--runs') ?? 5);
const jsonOut = process.argv.includes('--json');

assert.ok(fs.existsSync(ctrlCliPath), `missing --ctrl-cli: ${ctrlCliPath}`);
assert.ok(fs.existsSync(onebinPath), `missing --onebin: ${onebinPath}`);

const ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  WORDCRAFT_REGION: 'en-US',
  WORDCRAFT_FILE_DIALOG: 'builtin',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};

function stats(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  return {
    n: s.length,
    min: +s[0].toFixed(2),
    median: +median.toFixed(2),
    max: +s[s.length - 1].toFixed(2),
    samples: values.map((v) => +v.toFixed(2)),
  };
}

/** Parse declared initial linear memory pages from a Wasm binary's memory import or memory section. */
function wasmInitialMemoryBytes(file) {
  const bytes = fs.readFileSync(file);
  let pos = 8;
  const uint = () => {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = bytes[pos++];
      v += (b & 127) * 2 ** (i * 7);
      if (!(b & 128)) return v;
    }
    throw new Error('bad leb');
  };
  const skip = (n) => { pos += n; };
  while (pos < bytes.length) {
    const id = bytes[pos++];
    const len = uint();
    const end = pos + len;
    if (id === 2) {
      for (let n = uint(); n > 0; n--) {
        skip(uint());
        skip(uint());
        const kind = bytes[pos++];
        if (kind === 0) uint();
        else if (kind === 1) {
          const t = bytes[pos++];
          if (t === 0x63 || t === 0x64) uint();
          const flags = uint();
          uint();
          if (flags & 1) uint();
        } else if (kind === 2) {
          const flags = uint();
          const initialPages = uint();
          return initialPages * 65536;
        } else if (kind === 3) {
          const t = bytes[pos++];
          if (t === 0x63 || t === 0x64) uint();
          pos++;
        } else if (kind === 4) {
          pos++;
          uint();
        }
      }
    } else if (id === 5) {
      if (uint() > 0) {
        const flags = uint();
        const initialPages = uint();
        return initialPages * 65536;
      }
    }
    pos = end;
  }
  return null;
}

/** Build an uncompressed rootfs image + generate a small DOCX fixture (bytes). */
async function prepareImageAndFixture(tmpDir) {
  const stageApps = path.join(tmpDir, 'apps');
  fs.mkdirSync(stageApps, { recursive: true });
  for (const f of ['busybox.wasm', 'foot-data.tar.gz', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz']) {
    const src = path.join(appsDir, f);
    assert.ok(fs.existsSync(src), `missing ${src} in --apps-dir`);
    fs.symlinkSync(src, path.join(stageApps, f));
  }
  fs.symlinkSync(ctrlCliPath, path.join(stageApps, 'wordcraft-cli.wasm'));
  fs.symlinkSync(onebinPath, path.join(stageApps, 'wordcraft.wasm'));

  const imgPath = path.join(tmpDir, 'rootfs.h5img');
  await buildRootfs(imgPath, {
    appsDir: stageApps,
    programs: ['busybox', 'wordcraft', 'wordcraft-cli'],
    level: 0,
  });

  // Generate small.docx once via ctrl CLI in Node
  const imageBytes = new Uint8Array(fs.readFileSync(imgPath));
  const { box, kernel } = bootH5Box();
  let smallDocx;
  try {
    await mountImage(kernel, imageBytes);
    const made = await box.exec(
      ['/usr/bin/wordcraft-cli', 'run', '--cmd', 'format.font={"name":"DejaVu Sans Mono"}', '--cmd', 'text.insert={"text":"Small benchmark document for onebin."}', '--save', '/tmp/small.docx'],
      { env: ENV, timeoutMs: 60000 },
    );
    assert.equal(made.exitCode, 0, JSON.stringify(made));
    smallDocx = new Uint8Array(await box.readFile('/tmp/small.docx'));
  } finally {
    await box.shutdown();
  }
  return { imgPath, imageBytes, smallDocx };
}

async function measureNodeBinary(imageBytes, smallDocx, bin, initialMemBytes) {
  const { box, kernel } = bootH5Box();
  try {
    await mountImage(kernel, imageBytes);
    await box.writeFile('/tmp/small.docx', smallDocx);

    // Cold run (first Wasm compile + instantiate + run)
    const tCold0 = performance.now();
    const coldRes = await box.exec([bin, 'info', '/tmp/small.docx'], { env: ENV, timeoutMs: 60000 });
    const coldMs = +(performance.now() - tCold0).toFixed(2);
    assert.equal(coldRes.exitCode, 0, JSON.stringify(coldRes));
    JSON.parse(coldRes.stdout);

    // Warm runs (same box, compiled module cached)
    const warmSamples = [];
    for (let i = 0; i < runs; i++) {
      const t0 = performance.now();
      const r = await box.exec([bin, 'info', '/tmp/small.docx'], { env: ENV, timeoutMs: 60000 });
      warmSamples.push(performance.now() - t0);
      assert.equal(r.exitCode, 0, JSON.stringify(r));
    }

    // Dedicated memory sampling run for `info` (poll box.usage() every 1 ms while running)
    let peakMemBytes = 0;
    let peakThreads = 0;
    let samplesTaken = 0;
    const execPromise = box.exec([bin, 'info', '/tmp/small.docx'], { env: ENV, timeoutMs: 60000 });
    let done = false;
    execPromise.finally(() => { done = true; });
    while (!done) {
      const u = await box.usage();
      for (const p of u.processes) {
        if (p.memoryBytes > peakMemBytes) peakMemBytes = p.memoryBytes;
        if (p.threads > peakThreads) peakThreads = p.threads;
        samplesTaken++;
      }
      await new Promise((r) => setTimeout(r, 1));
    }
    const memRun = await execPromise;
    assert.equal(memRun.exitCode, 0, JSON.stringify(memRun));

    // Exact steady-state memory via `mcp` initialize
    await box.createDirectory('/tmp/mcp-mem', { recursive: true });
    let mcpOut = '';
    let resolveInit;
    const gotInit = new Promise((resolve) => { resolveInit = resolve; });
    const proc = box.run(bin, ['mcp', '--automation-read-root', '/tmp/mcp-mem', '--automation-write-root', '/tmp/mcp-mem'], {
      env: ENV,
      openStdin: true,
      onStdout: (chunk) => {
        mcpOut += new TextDecoder().decode(chunk);
        if (mcpOut.includes('\n')) resolveInit();
      },
    });
    const initLine = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mem', version: '1' } } }) + '\n';
    const mcpPid = await proc.started;
    await proc.writeStdin(initLine);
    await gotInit;
    const mcpUsage = await box.usage();
    const mcpProc = mcpUsage.processes.find((p) => p.pid === mcpPid) ?? mcpUsage.processes[0] ?? null;
    await proc.closeStdin();
    await proc.exited;

    return {
      bin,
      coldMs,
      warmMs: stats(warmSamples),
      memory: {
        wasmInitialBytes: initialMemBytes,
        wasmInitialMiB: initialMemBytes != null ? +(initialMemBytes / 1048576).toFixed(2) : null,
        infoPeakBytes: peakMemBytes || null,
        infoPeakMiB: peakMemBytes ? +(peakMemBytes / 1048576).toFixed(2) : null,
        infoPeakThreads: peakThreads || null,
        infoPollSamples: samplesTaken,
        mcpInitBytes: mcpProc?.memoryBytes ?? null,
        mcpInitMiB: mcpProc ? +(mcpProc.memoryBytes / 1048576).toFixed(2) : null,
        mcpInitThreads: mcpProc?.threads ?? null,
      },
    };
  } finally {
    await box.shutdown();
  }
}

async function runChromium(imgPath, smallDocx, initMemCtrl, initMemOnebin) {
  const { createServer } = await import(path.join(ROOT, 'scripts/serve.mjs'));
  const playwright = createRequire(import.meta.url)('playwright');
  const files = createServer(ROOT);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/bench-embedder') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><div id="screen" style="width:1200px;height:900px"></div>');
      return;
    }
    if (u.pathname === '/bench-rootfs.h5img') {
      const st = fs.statSync(imgPath);
      const range = req.headers.range;
      const baseHeaders = {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cross-Origin-Resource-Policy': 'same-origin',
      };
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          res.writeHead(206, {
            ...baseHeaders,
            'Content-Range': `bytes ${start}-${end}/${st.size}`,
            'Content-Length': String(end - start + 1),
          });
          fs.createReadStream(imgPath, { start, end }).pipe(res);
          return;
        }
      }
      res.writeHead(200, { ...baseHeaders, 'Content-Length': String(st.size) });
      fs.createReadStream(imgPath).pipe(res);
      return;
    }
    files.emit('request', req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const pageUrl = `http://127.0.0.1:${port}/bench-embedder`;
  const rootfsUrl = `http://127.0.0.1:${port}/bench-rootfs.h5img`;

  const browser = await playwright.chromium.launch();
  const browserVersion = browser.version();
  const smallArr = Array.from(smallDocx);

  try {
    async function measureInPage(bin, initMemBytes) {
      const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
      try {
        const page = await context.newPage();
        await page.goto(pageUrl);
        return await page.evaluate(async ({ rootfsUrl, smallArr, bin, runs, env }) => {
          const { boot } = await import('/dist/h5box.js');
          const box = await boot({ rootfs: rootfsUrl });
          try {
            await box.writeFile('/tmp/small.docx', new Uint8Array(smallArr));
            const tCold0 = performance.now();
            const cold = await box.exec([bin, 'info', '/tmp/small.docx'], { env, timeoutMs: 60000 });
            const coldMs = +(performance.now() - tCold0).toFixed(2);
            if (cold.exitCode !== 0) throw new Error('cold failed: ' + JSON.stringify(cold));
            JSON.parse(cold.stdout);

            const warmSamples = [];
            for (let i = 0; i < runs; i++) {
              const t0 = performance.now();
              const r = await box.exec([bin, 'info', '/tmp/small.docx'], { env, timeoutMs: 60000 });
              warmSamples.push(performance.now() - t0);
              if (r.exitCode !== 0) throw new Error('warm failed: ' + JSON.stringify(r));
            }

            // Dedicated memory poll run
            let peakMemBytes = 0;
            let peakThreads = 0;
            let pollSamples = 0;
            let done = false;
            const p = box.exec([bin, 'info', '/tmp/small.docx'], { env, timeoutMs: 60000 });
            p.finally(() => { done = true; });
            while (!done) {
              const u = await box.usage();
              for (const proc of u.processes) {
                if (proc.memoryBytes > peakMemBytes) peakMemBytes = proc.memoryBytes;
                if (proc.threads > peakThreads) peakThreads = proc.threads;
                pollSamples++;
              }
              await new Promise((r) => setTimeout(r, 2));
            }
            const mr = await p;
            if (mr.exitCode !== 0) throw new Error('mem run failed: ' + JSON.stringify(mr));

            return { coldMs, warmSamples, peakMemBytes, peakThreads, pollSamples };
          } finally {
            await box.shutdown();
          }
        }, { rootfsUrl, smallArr, bin, runs, env: ENV });
      } finally {
        await context.close();
      }
    }

    const ctrlRaw = await measureInPage('/usr/bin/wordcraft-cli', initMemCtrl);
    const onebinRaw = await measureInPage('/usr/bin/wordcraft', initMemOnebin);

    // GUI already open scenario: boot -> display.enable + attach -> launch /usr/bin/wordcraft /tmp/small.docx -> wait painted -> run `wordcraft info /tmp/small.docx`
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    let guiOpen;
    try {
      const page = await context.newPage();
      await page.goto(pageUrl);
      guiOpen = await page.evaluate(async ({ rootfsUrl, smallArr, runs, env }) => {
        const { boot } = await import('/dist/h5box.js');
        const box = await boot({ rootfs: rootfsUrl });
        try {
          await box.writeFile('/tmp/small.docx', new Uint8Array(smallArr));
          await box.display.enable();
          await box.display.attach(document.querySelector('#screen'));

          const tGui0 = performance.now();
          let guiDone = null;
          const guiPromise = box.exec(['/usr/bin/wordcraft', '/tmp/small.docx'], { env, timeoutMs: 180000 }).then(
            (r) => { guiDone = r; },
            (e) => { guiDone = { error: String(e) }; },
          );

          // Wait until window appears and paints > 8 colors
          let win = null;
          const deadline = performance.now() + 60000;
          while (performance.now() < deadline) {
            if (guiDone) throw new Error('wordcraft GUI exited early: ' + JSON.stringify(guiDone));
            const wins = await box.display.windows();
            const w = wins.find((x) => x.title.includes('small'));
            if (w) {
              const png = await box.display.screenshot({ window: w.id });
              if (png?.length) {
                const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
                const canvas = new OffscreenCanvas(100, 100);
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                ctx.drawImage(bmp, 0, 0, 100, 100);
                bmp.close();
                const { data } = ctx.getImageData(0, 0, 100, 100);
                const colors = new Set();
                for (let i = 0; i < data.length; i += 4) {
                  if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
                }
                if (colors.size > 8) { win = w; break; }
              }
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!win) throw new Error('wordcraft GUI did not paint within 60s');
          const guiPaintMs = +(performance.now() - tGui0).toFixed(2);
          const guiUsage = await box.usage();
          const guiProc = guiUsage.processes.find((p) => p.pid === win.pid) ?? guiUsage.processes[0];

          // First CLI call while GUI is already open (tests Wasm module cache reuse!)
          const tFirst0 = performance.now();
          const first = await box.exec(['/usr/bin/wordcraft', 'info', '/tmp/small.docx'], { env, timeoutMs: 60000 });
          const firstMs = +(performance.now() - tFirst0).toFixed(2);
          if (first.exitCode !== 0) throw new Error('guiOpen first failed: ' + JSON.stringify(first));
          JSON.parse(first.stdout);

          // 5 more warm calls while GUI is open
          const warmSamples = [];
          for (let i = 0; i < runs; i++) {
            const t0 = performance.now();
            const r = await box.exec(['/usr/bin/wordcraft', 'info', '/tmp/small.docx'], { env, timeoutMs: 60000 });
            warmSamples.push(performance.now() - t0);
            if (r.exitCode !== 0) throw new Error('guiOpen warm failed: ' + JSON.stringify(r));
          }

          // Close GUI cleanly
          await box.display.close(win.id);
          await guiPromise;

          return {
            guiPaintMs,
            guiMemoryMiB: guiProc ? +(guiProc.memoryBytes / 1048576).toFixed(2) : null,
            guiThreads: guiProc?.threads ?? null,
            firstMs,
            warmSamples,
          };
        } finally {
          await box.shutdown();
        }
      }, { rootfsUrl, smallArr, runs, env: ENV });
    } finally {
      await context.close();
    }

    return {
      browser: `chromium ${browserVersion}`,
      ctrl: {
        bin: '/usr/bin/wordcraft-cli',
        coldMs: ctrlRaw.coldMs,
        warmMs: stats(ctrlRaw.warmSamples),
        memory: {
          wasmInitialMiB: +(initMemCtrl / 1048576).toFixed(2),
          infoPeakMiB: ctrlRaw.peakMemBytes ? +(ctrlRaw.peakMemBytes / 1048576).toFixed(2) : null,
          infoPeakThreads: ctrlRaw.peakThreads || null,
        },
      },
      onebin: {
        bin: '/usr/bin/wordcraft',
        coldMs: onebinRaw.coldMs,
        warmMs: stats(onebinRaw.warmSamples),
        memory: {
          wasmInitialMiB: +(initMemOnebin / 1048576).toFixed(2),
          infoPeakMiB: onebinRaw.peakMemBytes ? +(onebinRaw.peakMemBytes / 1048576).toFixed(2) : null,
          infoPeakThreads: onebinRaw.peakThreads || null,
        },
      },
      onebinWithGuiOpen: {
        guiPaintMs: guiOpen.guiPaintMs,
        guiMemoryMiB: guiOpen.guiMemoryMiB,
        guiThreads: guiOpen.guiThreads,
        firstCliMs: guiOpen.firstMs,
        warmCliMs: stats(guiOpen.warmSamples),
      },
    };
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

// --- main ---
const initMemCtrl = wasmInitialMemoryBytes(ctrlCliPath);
const initMemOnebin = wasmInitialMemoryBytes(onebinPath);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-onebin-bench-'));
try {
  const { imgPath, imageBytes, smallDocx } = await prepareImageAndFixture(tmpDir);
  let result;
  if (mode === 'node') {
    const ctrl = await measureNodeBinary(imageBytes, smallDocx, '/usr/bin/wordcraft-cli', initMemCtrl);
    const onebin = await measureNodeBinary(imageBytes, smallDocx, '/usr/bin/wordcraft', initMemOnebin);
    result = {
      mode: 'node',
      environment: { node: process.version, cpus: os.cpus().length, runs, smallDocxBytes: smallDocx.byteLength },
      ctrl,
      onebin,
    };
  } else {
    result = {
      mode: 'chromium',
      environment: { node: process.version, cpus: os.cpus().length, runs, smallDocxBytes: smallDocx.byteLength },
      ...(await runChromium(imgPath, smallDocx, initMemCtrl, initMemOnebin)),
    };
  }
  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
