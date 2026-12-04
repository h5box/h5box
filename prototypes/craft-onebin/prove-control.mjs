#!/usr/bin/env node
// Stage 2 step 1 & step 4 probe:
//   1. Start WordCraft GUI inside Chromium with WORDCRAFT_CONTROL_PORT=7981 opening sample.docx
//   2. From box shell via BusyBox `nc`, send auth, engine.execute (text.insert), document.inspect
//   3. Verify document text changed and window redrew (before/after PNG screenshots + pixel diff)
//   4. Observe side effects: onPortal / listeningPorts() / portal HTTP probe, and starting a second
//      WordCraft process with the same WORDCRAFT_CONTROL_PORT (port conflict behavior).
//
// Usage (inside h5box-playwright:1.63-all):
//   node prototypes/craft-onebin/prove-control.mjs \
//     --apps-dir /work/baseline --onebin /work/out/wordcraft-onebin/prepared/wordcraft.wasm \
//     --out-dir /work/out/stage2-nc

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
const outDir = path.resolve(arg('--out-dir') ?? path.join(os.tmpdir(), 'h5box-prove-control'));
fs.mkdirSync(outDir, { recursive: true });

const ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
  WORDCRAFT_REGION: 'en-US',
  WORDCRAFT_FILE_DIALOG: 'builtin',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-prove-ctl-'));
try {
  const stageApps = path.join(tmpDir, 'apps');
  fs.mkdirSync(stageApps, { recursive: true });
  for (const f of ['busybox.wasm', 'foot-data.tar.gz', 'fonts-noto-sans-sc.tar.gz', 'fonts-office.tar.gz']) {
    fs.symlinkSync(path.join(appsDir, f), path.join(stageApps, f));
  }
  fs.symlinkSync(onebinPath, path.join(stageApps, 'wordcraft.wasm'));

  const imgPath = path.join(tmpDir, 'rootfs.h5img');
  await buildRootfs(imgPath, { appsDir: stageApps, programs: ['busybox', 'wordcraft'], level: 0 });

  // Generate sample.docx once in Node
  const imageBytes = new Uint8Array(fs.readFileSync(imgPath));
  let sampleDocx;
  {
    const { box, kernel } = bootH5Box();
    try {
      await mountImage(kernel, imageBytes);
      const r = await box.exec(['/usr/bin/wordcraft', 'run', '--template', 'sample', '--save', '/tmp/sample.docx'], { env: ENV, timeoutMs: 60000 });
      assert.equal(r.exitCode, 0, JSON.stringify(r));
      sampleDocx = new Uint8Array(await box.readFile('/tmp/sample.docx'));
    } finally {
      await box.shutdown();
    }
  }

  const files = createServer(ROOT);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/portal.sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', 'Service-Worker-Allowed': '/' }).end(fs.readFileSync(path.join(ROOT, 'dist/portal.sw.js')));
      return;
    }
    if (u.pathname === '/prove-embedder') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><div id="screen" style="width:1200px;height:900px"></div>');
      return;
    }
    if (u.pathname === '/prove-rootfs.h5img') {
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
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 1 });
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/prove-embedder`);

    const res = await page.evaluate(async ({ rootfsUrl, sampleArr, env }) => {
      const { boot } = await import('/dist/h5box.js');
      const box = await boot({ rootfs: rootfsUrl });
      const portalEvents = [];
      try {
        await box.enablePortals({ serviceWorkerUrl: '/portal.sw.js' });
        box.onPortal((ev) => portalEvents.push({ ...ev }));

        await box.writeFile('/tmp/sample.docx', new Uint8Array(sampleArr));
        await box.display.enable();
        await box.display.attach(document.querySelector('#screen'));

        const guiEnv = { ...env, WORDCRAFT_CONTROL_PORT: '7981' };
        let gui1Done = null;
        const gui1 = box.exec(['/usr/bin/wordcraft', '/tmp/sample.docx'], { env: guiEnv, timeoutMs: 180000 }).then(
          (r) => { gui1Done = r; },
          (e) => { gui1Done = { error: String(e) }; },
        );

        async function waitWindow(pred, label) {
          const deadline = performance.now() + 60000;
          while (performance.now() < deadline) {
            if (gui1Done) throw new Error(`${label}: gui1 exited: ${JSON.stringify(gui1Done)}`);
            const wins = await box.display.windows();
            const w = wins.find(pred);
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
                for (let i = 0; i < data.length; i += 4) if (data[i + 3] === 255) colors.add((data[i] << 16) | (data[i + 1] << 8) | data[i + 2]);
                if (colors.size > 8) return { w, png: Array.from(png) };
              }
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error(`timeout waiting for ${label}`);
        }

        const { w: w1, png: beforePng } = await waitWindow((x) => x.title.includes('sample'), 'window 1');
        // Wait for token file
        const tokenPath = '/root/.config/wordcraft/control-key.local-7981';
        let token = null;
        for (let i = 0; i < 50; i++) {
          if (await box.exists(tokenPath)) {
            token = new TextDecoder().decode(await box.readFile(tokenPath)).trim();
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!token) throw new Error('control token file not created at ' + tokenPath);

        const portal7981 = portalEvents.find((e) => e.port === 7981);
        let portalFetchStatus = null;
        let portalFetchBody = null;
        if (portal7981?.url) {
          try {
            const resp = await fetch(portal7981.url);
            portalFetchStatus = resp.status;
            portalFetchBody = (await resp.text()).slice(0, 200);
          } catch (e) {
            portalFetchBody = String(e);
          }
        }

        // Send auth + engine.execute (insert text) + document.inspect via BusyBox nc
        const marker = 'INSERTED_BY_NC_CONTROL_TEST';
        const ncScript = [
          `TOK=$(cat ${tokenPath})`,
          `printf '{"id":1,"method":"auth","params":{"token":"%s"}}\\n{"id":2,"method":"engine.execute","params":{"command":"caret.docStart","params":{}}}\\n{"id":3,"method":"engine.execute","params":{"command":"text.insert","params":{"text":"${marker} "}}}\\n{"id":4,"method":"document.inspect","params":{"text":true}}\\n' "$TOK" | nc 127.0.0.1 7981`,
        ].join('\n');
        const ncRes = await box.exec(['/bin/sh', '-c', ncScript], { env, timeoutMs: 30000 });

        // Give egui a moment to render the updated text, then capture AFTER screenshot
        await new Promise((r) => setTimeout(r, 500));
        const afterPng = Array.from(await box.display.screenshot({ window: w1.id }));

        // Compute pixel difference between beforePng and afterPng
        async function decodeRgba(arr) {
          const bmp = await createImageBitmap(new Blob([new Uint8Array(arr)], { type: 'image/png' }));
          const canvas = new OffscreenCanvas(bmp.width, bmp.height);
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bmp, 0, 0);
          bmp.close();
          return ctx.getImageData(0, 0, canvas.width, canvas.height);
        }
        const imgA = await decodeRgba(beforePng);
        const imgB = await decodeRgba(afterPng);
        let diffPixels = 0;
        const n = Math.min(imgA.data.length, imgB.data.length);
        for (let i = 0; i < n; i += 4) {
          if (imgA.data[i] !== imgB.data[i] || imgA.data[i + 1] !== imgB.data[i + 1] || imgA.data[i + 2] !== imgB.data[i + 2]) diffPixels++;
        }

        // Test port conflict: launch a second WordCraft instance with the SAME WORDCRAFT_CONTROL_PORT=7981
        let gui2Done = null;
        const gui2 = box.exec(['/usr/bin/wordcraft', '--sample'], { env: guiEnv, timeoutMs: 60000 }).then(
          (r) => { gui2Done = r; },
          (e) => { gui2Done = { error: String(e) }; },
        );
        // Wait for second window to appear (or fail)
        let w2 = null;
        const d2 = performance.now() + 30000;
        while (performance.now() < d2) {
          if (gui2Done) break;
          const wins = await box.display.windows();
          const second = wins.find((x) => x.id !== w1.id);
          if (second) { w2 = second; break; }
          await new Promise((r) => setTimeout(r, 150));
        }
        // Check token file still intact & first control channel still works
        const tokenAfterConflict = new TextDecoder().decode(await box.readFile(tokenPath)).trim();
        const pingScript = `TOK=$(cat ${tokenPath}); printf '{"id":1,"method":"auth","params":{"token":"%s"}}\\n{"id":2,"method":"ui.inspect","params":{}}\\n' "$TOK" | nc 127.0.0.1 7981`;
        const pingAfterConflict = await box.exec(['/bin/sh', '-c', pingScript], { env, timeoutMs: 15000 });
        const logsDir = '/root/.config/wordcraft/logs';
        let logTail = '';
        if (await box.exists(logsDir)) {
          const ls = await box.exec(['/bin/sh', '-c', `grep -h -i control ${logsDir}/* 2>/dev/null | tail -20`], { env });
          logTail = ls.stdout;
        }

        // Close windows cleanly
        if (w2) await box.display.close(w2.id);
        await box.display.close(w1.id);
        await Promise.race([Promise.all([gui1, gui2]), new Promise((r) => setTimeout(r, 5000))]);

        return {
          tokenLen: token.length,
          portalEvents,
          portalFetchStatus,
          portalFetchBody,
          ncExit: ncRes.exitCode,
          ncStderr: ncRes.stderr,
          ncLines: ncRes.stdout.trim().split('\n'),
          markerFound: ncRes.stdout.includes(marker),
          diffPixels,
          beforePng,
          afterPng,
          secondWindowOpened: Boolean(w2),
          secondWindowTitle: w2?.title ?? null,
          secondExitedEarly: gui2Done,
          tokenUnchangedAfterConflict: tokenAfterConflict === token,
          firstControlStillWorks: pingAfterConflict.exitCode === 0 && pingAfterConflict.stdout.includes('"ok":true'),
          controlLogLines: logTail,
        };
      } finally {
        await box.shutdown();
      }
    }, { rootfsUrl: `http://127.0.0.1:${port}/prove-rootfs.h5img`, sampleArr: Array.from(sampleDocx), env: ENV });

    fs.writeFileSync(path.join(outDir, 'nc-before.png'), Buffer.from(res.beforePng));
    fs.writeFileSync(path.join(outDir, 'nc-after.png'), Buffer.from(res.afterPng));
    delete res.beforePng;
    delete res.afterPng;
    console.log(JSON.stringify(res, null, 2));
    assert.equal(res.ncExit, 0);
    assert.ok(res.markerFound, 'marker not found in document.inspect');
    assert.ok(res.diffPixels > 0, 'window did not visually change after text.insert');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
