#!/usr/bin/env node
// Stage 2 demo & latency benchmark:
//   Opens h5box Desktop in Chromium, launches "文档" (wordcraft.desktop) with WORDCRAFT_CONTROL_PORT,
//   runs `wordcraft ctl` via box.exec (auto-discovering port & token file) to insert text and read
//   back via `document.inspect`, captures before/after screenshots, verifies error handling (no
//   running instance, unknown command), and measures 5 consecutive ctl calls (min / median / max).
//
// Usage (inside h5box-playwright:1.63-all):
//   node prototypes/craft-onebin/demo-ctl.mjs \
//     --apps-dir /work/baseline --onebin /work/out/wordcraft-onebin/prepared/wordcraft.wasm \
//     --out-dir /work/out/stage2-ctl [--runs 5]

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { bootH5Box, mountImage } = await import(path.join(ROOT, 'src/node/index.ts'));
const { buildRootfs } = await import(path.join(ROOT, 'tools/mkrootfs.mjs'));
const { createServer } = await import(path.join(ROOT, 'scripts/serve.mjs'));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const appsDir = path.resolve(arg('--apps-dir') ?? path.join(ROOT, 'demo/apps'));
const onebinPath = path.resolve(arg('--onebin') ?? path.join(appsDir, 'wordcraft.wasm'));
const outDir = path.resolve(arg('--out-dir') ?? path.join(os.tmpdir(), 'h5box-demo-ctl'));
const runs = Number(arg('--runs') ?? 5);
fs.mkdirSync(outDir, { recursive: true });

const ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  WORDCRAFT_REGION: 'en-US',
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-demo-ctl-'));
try {
  const stageApps = path.join(tmpDir, 'apps');
  fs.mkdirSync(stageApps, { recursive: true });
  for (const f of ['busybox.wasm', 'foot-data.tar.gz', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz', 'wordcraft.desktop', 'wordcraft.svg']) {
    const src = path.join(appsDir, f);
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(stageApps, f));
    else if (!f.endsWith('.svg')) throw new Error(`missing ${src} in --apps-dir`);
  }
  fs.symlinkSync(onebinPath, path.join(stageApps, 'wordcraft.wasm'));

  const imgPath = path.join(tmpDir, 'rootfs.h5img');
  await buildRootfs(imgPath, { appsDir: stageApps, programs: ['busybox', 'wordcraft'], level: 0 });

  // Create a clean starting DOCX using Carlito / DejaVu Sans Mono (installed in fonts-office / foot-data, so no missing-font dialog).
  const imageBytes = new Uint8Array(fs.readFileSync(imgPath));
  let startDocx;
  {
    const { box, kernel } = bootH5Box();
    try {
      await mountImage(kernel, imageBytes);
      const r = await box.exec(
        [
          '/usr/bin/wordcraft', 'run',
          '--cmd', 'format.font={"name":"DejaVu Sans Mono"}',
          '--cmd', 'text.insert={"text":"Documents onebin control demo\\nInitial paragraph before ctl edit."}',
          '--save', '/tmp/ctl-demo.docx',
        ],
        { env: ENV, timeoutMs: 60000 },
      );
      assert.equal(r.exitCode, 0, JSON.stringify(r));
      startDocx = new Uint8Array(await box.readFile('/tmp/ctl-demo.docx'));
    } finally {
      await box.shutdown();
    }
  }

  const files = createServer(ROOT);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/demo-embedder') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><style>html,body{margin:0;padding:0;overflow:hidden}</style><div id="screen" style="width:1200px;height:800px"></div>');
      return;
    }
    if (u.pathname === '/demo-rootfs.h5img') {
      const st = fs.statSync(imgPath);
      const range = req.headers.range;
      const baseHeaders = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Cross-Origin-Resource-Policy': 'same-origin' };
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          res.writeHead(206, { ...baseHeaders, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': String(end - start + 1) });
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

  const playwright = createRequire(import.meta.url)('playwright');
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1, locale: 'zh-CN' });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/demo-embedder`);

    const result = await page.evaluate(async ({ rootfsUrl, docArr, runs, env }) => {
      const { boot } = await import('/dist/h5box.js');
      const box = await boot({ rootfs: rootfsUrl });
      try {
        await box.createDirectory('/root/Documents', { recursive: true });
        await box.writeFile('/root/Documents/ctl-demo.docx', new Uint8Array(docArr));

        // 1. Verify `wordcraft ctl` fails cleanly with clear message when no GUI is running
        const noInstance = await box.exec(['/usr/bin/wordcraft', 'ctl', 'document.inspect'], { env, timeoutMs: 30000 });

        // 2. Open Desktop and launch "文档" (wordcraft.desktop) with WORDCRAFT_CONTROL_PORT
        await box.display.enable();
        await box.display.attach(document.querySelector('#screen'), { desktop: { lang: 'zh-CN' } });

        const pid = await box.display.launch('wordcraft.desktop', {
          files: ['/root/Documents/ctl-demo.docx'],
          env: { LANG: 'zh_CN.UTF-8', WORDCRAFT_CONTROL_PORT: '7981' },
        });

        // Wait for window painted + control token file created
        let win = null;
        const deadline = performance.now() + 60000;
        while (performance.now() < deadline) {
          const wins = await box.display.windows();
          const w = wins.find((x) => x.pid === pid && x.title.includes('ctl-demo'));
          if (w && await box.exists('/root/.config/wordcraft/control-key.local-7981')) {
            const png = await box.display.screenshot({ window: w.id });
            if (png?.length) {
              const bmp = await createImageBitmap(new Blob([png], { type: 'image/png' }));
              const canvas = new OffscreenCanvas(100, 100);
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              ctx.drawImage(bmp, 0, 0, 100, 100);
              bmp.close();
              const { data } = ctx.getImageData(0, 0, 100, 100);
              const colors = new Set();
              for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
              if (colors.size > 8) { win = w; break; }
            }
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        if (!win) throw new Error('wordcraft window did not paint / create token within 60s');
        await new Promise((r) => setTimeout(r, 400));

        // Capture BEFORE screenshot (window)
        const beforeWinPng = Array.from(await box.display.screenshot({ window: win.id }));

        // 3. Run `wordcraft ctl` WITHOUT WORDCRAFT_CONTROL_PORT in env (auto-discovery!)
        const marker = 'Hello from wordcraft ctl! 中文实时插入成功。';
        const rEnd = await box.exec(['/usr/bin/wordcraft', 'ctl', 'engine.execute', JSON.stringify({ command: 'caret.docEnd', params: {} })], { env, timeoutMs: 30000 });
        const rIns = await box.exec(['/usr/bin/wordcraft', 'ctl', 'engine.execute', JSON.stringify({ command: 'text.insert', params: { text: `\n${marker}`, paragraphs: true } })], { env, timeoutMs: 30000 });
        const rInspect = await box.exec(['/usr/bin/wordcraft', 'ctl', 'document.inspect', '{"text":true}'], { env, timeoutMs: 30000 });

        await new Promise((r) => setTimeout(r, 500));
        const afterWinPng = Array.from(await box.display.screenshot({ window: win.id }));

        // Verify error reply handling
        const badCmd = await box.exec(['/usr/bin/wordcraft', 'ctl', 'engine.execute', '{"command":"no.such.command"}'], { env, timeoutMs: 30000 });

        // 4. Measure 5 consecutive `wordcraft ctl` calls: both `document.inspect` and `engine.execute` (`text.insert`)
        const inspectTimes = [];
        for (let i = 0; i < runs; i++) {
          const t0 = performance.now();
          const r = await box.exec(['/usr/bin/wordcraft', 'ctl', 'document.inspect'], { env, timeoutMs: 30000 });
          inspectTimes.push(performance.now() - t0);
          if (r.exitCode !== 0) throw new Error('bench inspect failed: ' + JSON.stringify(r));
        }
        const insertTimes = [];
        for (let i = 0; i < runs; i++) {
          const t0 = performance.now();
          const r = await box.exec(
            ['/usr/bin/wordcraft', 'ctl', 'engine.execute', JSON.stringify({ command: 'text.insert', params: { text: ` [${i + 1}]` } })],
            { env, timeoutMs: 30000 },
          );
          insertTimes.push(performance.now() - t0);
          if (r.exitCode !== 0) throw new Error('bench insert failed: ' + JSON.stringify(r));
        }

        // Pixel diff between beforeWinPng and afterWinPng
        async function decodeRgba(arr) {
          const bmp = await createImageBitmap(new Blob([new Uint8Array(arr)], { type: 'image/png' }));
          const canvas = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          return ctx.getImageData(0, 0, canvas.width, canvas.height);
        }
        const imgA = await decodeRgba(beforeWinPng);
        const imgB = await decodeRgba(afterWinPng);
        let diffPixels = 0;
        const n = Math.min(imgA.data.length, imgB.data.length);
        for (let i = 0; i < n; i += 4) {
          if (imgA.data[i] !== imgB.data[i] || imgA.data[i + 1] !== imgB.data[i + 1] || imgA.data[i + 2] !== imgB.data[i + 2]) diffPixels++;
        }

        // Force-quit cleanly via ctl!
        const rQuit = await box.exec(['/usr/bin/wordcraft', 'ctl', 'app.quit', '{"force":true}'], { env, timeoutMs: 30000 });

        return {
          noInstance: { exitCode: noInstance.exitCode, stdout: noInstance.stdout, stderr: noInstance.stderr.trim() },
          caretEnd: { exitCode: rEnd.exitCode, stdout: rEnd.stdout.trim() },
          insert: { exitCode: rIns.exitCode, stdout: rIns.stdout.trim() },
          inspect: { exitCode: rInspect.exitCode, stdout: rInspect.stdout.trim() },
          badCmd: { exitCode: badCmd.exitCode, stdout: badCmd.stdout, stderr: badCmd.stderr.trim() },
          quit: { exitCode: rQuit.exitCode, stdout: rQuit.stdout.trim() },
          marker,
          diffPixels,
          inspectTimes,
          insertTimes,
          beforeWinPng,
          afterWinPng,
        };
      } finally {
        await box.shutdown();
      }
    }, { rootfsUrl: `http://127.0.0.1:${port}/demo-rootfs.h5img`, docArr: Array.from(startDocx), runs, env: ENV });

    // Also capture a desktop-wide screenshot via Playwright page if needed — here window screenshots clearly show the text!
    fs.writeFileSync(path.join(outDir, 'ctl-before.png'), Buffer.from(result.beforeWinPng));
    fs.writeFileSync(path.join(outDir, 'ctl-after.png'), Buffer.from(result.afterWinPng));

    const summary = {
      browser: `chromium ${browser.version()}`,
      noInstance: result.noInstance,
      caretEnd: result.caretEnd,
      insert: result.insert,
      inspectOk: result.inspect.exitCode === 0 && JSON.parse(result.inspect.stdout).ok === true,
      inspectContainsMarker: result.inspect.stdout.includes(result.marker),
      inspectBlocks: JSON.parse(result.inspect.stdout).result.blocks.map((b) => b.text),
      badCmd: result.badCmd,
      quit: result.quit,
      diffPixels: result.diffPixels,
      latencyMs: {
        documentInspect: stats(result.inspectTimes),
        engineExecuteInsert: stats(result.insertTimes),
      },
      screenshots: {
        before: path.join(outDir, 'ctl-before.png'),
        after: path.join(outDir, 'ctl-after.png'),
      },
    };
    console.log(JSON.stringify(summary, null, 2));

    assert.equal(summary.noInstance.exitCode, 1);
    assert.match(summary.noInstance.stderr, /no running WordCraft instance/i);
    assert.equal(summary.insert.exitCode, 0);
    assert.equal(summary.inspectOk, true);
    assert.equal(summary.inspectContainsMarker, true);
    assert.equal(summary.badCmd.exitCode, 1);
    assert.equal(summary.badCmd.stdout, '');
    assert.ok(summary.diffPixels > 0, 'window did not visibly redraw');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
