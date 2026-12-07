// Browser & box benchmark + correctness + fallback + storage harness for llama.cpp in h5box.
// Runs inside h5box-playwright:1.63-all (or any Node with Playwright).
// Serves models from --models-dir over local HTTP and mounts them read-only into the box as Blobs
// (so multi-GB GGUF files need not be packed into .h5img).
//
// Modes (--mode):
//   correctness  - greedy 128-token generation + llama-perplexity on Qwen3-0.6B in Chromium (WebGPU switches + fallback)
//   bench        - llama-bench pp512/tg128 in Chromium & Firefox (1/4/8 threads, 2 passes swapped order) + 1B/1.7B
//   limits       - model size & memory ceiling probe up to Qwen3-4B (load-mode mmap vs none) + storage quota/speed
//   fallback     - Chromium (SwiftShader without shader-f16), Chromium (no switches), Firefox (no navigator.gpu)
//   all          - runs fallback, correctness, bench, limits in sequence
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { launchTarget, serveProbe, WEBGPU_SWITCHES } from '../craft-gpu/probe-harness.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};

const repoRoot = arg('--repo', '/repo');
const imagePath = arg('--image', '/work/out/llama-bench.h5img');
const modelsDir = arg('--models-dir', '/work/models');
const kldDir = arg('--kld-dir', '/work/out/native-results');
const outJson = arg('--out', '/work/out/browser-results.json');
const mode = arg('--mode', 'all');

/** HTTP server serving h5box dist, rootfs.h5img, and models/*.gguf with COOP/COEP/CORP + Range support. */
async function serveAll() {
  const { createServer } = await import(path.join(repoRoot, 'scripts/serve.mjs'));
  const files = createServer(repoRoot);
  const imgStat = fs.statSync(imagePath);

  const sendFile = (req, res, filePath, stat) => {
    const base = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...base, 'Content-Length': String(stat.size) }).end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
        res.writeHead(206, {
          ...base,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(end - start + 1),
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, { ...base, 'Content-Length': String(stat.size) });
    fs.createReadStream(filePath).pipe(res);
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/embedder') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      }).end('<!doctype html><title>llama-probe</title>');
      return;
    }
    if (u.pathname === '/probe-rootfs.h5img') {
      sendFile(req, res, imagePath, imgStat);
      return;
    }
    if (u.pathname.startsWith('/models/')) {
      const name = path.basename(u.pathname.slice('/models/'.length));
      const p = path.join(modelsDir, name);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        sendFile(req, res, p, fs.statSync(p));
        return;
      }
      res.writeHead(404).end('not found');
      return;
    }
    if (u.pathname.startsWith('/kld/')) {
      const name = path.basename(u.pathname.slice('/kld/'.length));
      const p = path.join(kldDir, name);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        sendFile(req, res, p, fs.statSync(p));
        return;
      }
      res.writeHead(404).end('not found');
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

/** Boots a box in `page` and installs helper functions on window.llamaProbe. */
async function bootLlamaPage(page, { enableDisplay = false } = {}) {
  await page.evaluate(async ({ enableDisplay }) => {
    const { boot } = await import('/dist/h5box.js');
    window.box = await boot({ rootfs: '/probe-rootfs.h5img' });
    if (enableDisplay) {
      await window.box.display.enable({ width: 640, height: 480 });
    }
    // Create symlinks for one-binary tools
    await window.box.exec(['/bin/sh', '-c',
      'for n in llama-cli llama-server llama-bench llama-perplexity; do ln -sf /usr/bin/llama /usr/bin/$n; done'
    ]);
    window.mountedModels = {};
    window.mountModel = async (name) => {
      if (window.mountedModels[name]) return window.mountedModels[name];
      const t0 = performance.now();
      const resp = await fetch(`/models/${name}`);
      if (!resp.ok) throw new Error(`fetch /models/${name} failed: ${resp.status}`);
      const blob = await resp.blob();
      const fetchMs = performance.now() - t0;
      const mountPoint = `/models/${name.replace(/\.gguf$/, '')}`;
      await window.box.mount(mountPoint, { type: 'files', files: [{ path: name, blob }] }, { readOnly: true });
      const info = { guestPath: `${mountPoint}/${name}`, mountPoint, size: blob.size, fetchMs, via: 'blobfs' };
      window.mountedModels[name] = info;
      return info;
    };
    window.unmountModel = async (name) => {
      const info = window.mountedModels[name];
      if (!info) return;
      try { await window.box.unmount(info.mountPoint); } catch {}
      delete window.mountedModels[name];
    };
    window.opfsModelsMounted = false;
    window.mountUrlOpfs = async (urlPath, fileName) => {
      const key = `opfs:${fileName}`;
      if (window.mountedModels[key]) return window.mountedModels[key];
      const t0 = performance.now();
      if (window.opfsModelsMounted) {
        try { await window.box.unmount('/models-opfs'); } catch {}
        window.opfsModelsMounted = false;
      }
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('llama-models', { create: true });
      const fh = await dir.getFileHandle(fileName, { create: true });
      let totalSize = 0;
      if (typeof fh.createWritable === 'function') {
        const resp = await fetch(urlPath);
        if (!resp.ok) throw new Error(`fetch ${urlPath} failed: ${resp.status}`);
        totalSize = Number(resp.headers.get('content-length') || 0);
        const writable = await fh.createWritable();
        await resp.body.pipeTo(writable);
      } else {
        const wCode = `self.onmessage = async ({ data: { url, dirName, name } }) => {
          try {
            const root = await navigator.storage.getDirectory();
            const dir = await root.getDirectoryHandle(dirName, { create: true });
            const fh = await dir.getFileHandle(name, { create: true });
            const sh = await fh.createSyncAccessHandle();
            sh.truncate(0);
            const r = await fetch(url);
            if (!r.ok) throw new Error('fetch failed: ' + r.status);
            const reader = r.body.getReader();
            let off = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              sh.write(value, { at: off });
              off += value.byteLength;
            }
            sh.flush();
            sh.close();
            self.postMessage({ ok: true, size: off });
          } catch (e) { self.postMessage({ ok: false, error: String(e) }); }
        };`;
        const wUrl = URL.createObjectURL(new Blob([wCode], { type: 'text/javascript' }));
        try {
          const w = new Worker(wUrl);
          const wr = await new Promise((resolve, reject) => {
            w.onmessage = ({ data }) => (data.ok ? resolve(data) : reject(new Error(data.error)));
            w.onerror = (e) => reject(new Error(e.message || 'worker error'));
            w.postMessage({ url: new URL(urlPath, location.href).href, dirName: 'llama-models', name: fileName });
          });
          totalSize = wr.size;
          w.terminate();
        } finally {
          URL.revokeObjectURL(wUrl);
        }
      }
      const fetchMs = performance.now() - t0;
      await window.box.mount('/models-opfs', { type: 'opfs', directory: 'llama-models' }, { readOnly: true });
      window.opfsModelsMounted = true;
      const info = { guestPath: `/models-opfs/${fileName}`, size: totalSize, fetchMs, via: 'opfs' };
      window.mountedModels[key] = info;
      return info;
    };
    window.mountModelOpfs = (name) => window.mountUrlOpfs(`/models/${name}`, name);
    window.runTracked = async (argv, { timeoutMs = 600000 } = {}) => {
      const dec = new TextDecoder();
      let stdout = '';
      let stderr = '';
      let peakMemBytes = 0;
      let peakBoxMemBytes = 0;
      let peakThreads = 0;
      let stopped = false;
      const poll = async () => {
        if (stopped) return;
        try {
          const u = await window.box.usage();
          peakBoxMemBytes = Math.max(peakBoxMemBytes, u.box.memoryBytes);
          for (const p of u.processes) {
            if (p.memoryBytes > peakMemBytes) peakMemBytes = p.memoryBytes;
            if (p.threads > peakThreads) peakThreads = p.threads;
          }
        } catch {}
        if (!stopped) setTimeout(poll, 150);
      };
      setTimeout(poll, 100);
      const t0 = performance.now();
      let res;
      try {
        res = await window.box.exec(argv, {
          timeoutMs,
          onStdout: (b) => (stdout += dec.decode(b, { stream: true })),
          onStderr: (b) => (stderr += dec.decode(b, { stream: true })),
        });
      } catch (e) {
        stopped = true;
        return {
          code: -1,
          error: String(e),
          elapsedMs: performance.now() - t0,
          peakMemBytes,
          peakBoxMemBytes,
          peakThreads,
          stdout,
          stderr,
        };
      }
      stopped = true;
      return {
        code: res.exitCode ?? res.code ?? 0,
        signal: res.signal ?? null,
        elapsedMs: performance.now() - t0,
        peakMemBytes,
        peakBoxMemBytes,
        peakThreads,
        stdout,
        stderr,
      };
    };
  }, { enableDisplay });
}

async function withBrowser(kind, fn) {
  const { browser, close } = await launchTarget(repoRoot, kind);
  try {
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const page = await context.newPage();
    const consoleLogs = [];
    page.on('console', (m) => consoleLogs.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLogs.push(`[pageerror] ${e}`));
    await page.goto(srv.pageUrl);
    return await fn(page, consoleLogs);
  } finally {
    await close();
  }
}

async function withPersistentBrowser(kind, fn) {
  let pw;
  try {
    pw = createRequire(import.meta.url)('playwright');
  } catch {
    pw = createRequire('/opt/pw/package.json')('playwright');
  }
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `llama-pw-${kind}-`));
  let context;
  try {
    if (kind === 'chromium-webgpu') {
      context = await pw.chromium.launchPersistentContext(profileDir, {
        headless: true,
        viewport: { width: 1024, height: 768 },
        args: WEBGPU_SWITCHES,
      });
    } else if (kind === 'firefox-gles') {
      context = await pw.firefox.launchPersistentContext(profileDir, {
        headless: true,
        viewport: { width: 1024, height: 768 },
      });
    } else {
      context = await pw.chromium.launchPersistentContext(profileDir, {
        headless: true,
        viewport: { width: 1024, height: 768 },
      });
    }
    const page = context.pages()[0] ?? (await context.newPage());
    const consoleLogs = [];
    page.on('console', (m) => consoleLogs.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLogs.push(`[pageerror] ${e}`));
    await page.goto(srv.pageUrl);
    return await fn(page, consoleLogs);
  } finally {
    try { await context?.close(); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}

const srv = await serveAll();
const results = {
  timestamp: new Date().toISOString(),
  mode,
  fallback: {},
  correctness: {},
  bench: [],
  limits: {},
  storage: {},
};

const save = () => fs.writeFileSync(outJson, JSON.stringify(results, null, 2));

try {
  // 1. Fallback tests: Chromium SwiftShader (no shader-f16), Chromium no switches (no adapter), Firefox (no navigator.gpu)
  if (mode === 'all' || mode === 'fallback') {
    console.log('=== FALLBACK TESTS ===');
    for (const kind of ['chromium-webgpu', 'chromium-gles', 'firefox-gles']) {
      console.log(`  testing fallback on ${kind}...`);
      results.fallback[kind] = await withBrowser(kind, async (page, consoleLogs) => {
        await bootLlamaPage(page, { enableDisplay: false });
        const m = await page.evaluate(() => window.mountModel('Qwen3-0.6B-Q4_K_M.gguf'));
        const devList = await page.evaluate(() => window.runTracked(['/usr/bin/llama-bench', '--list-devices']));
        const gen = await page.evaluate((p) => window.runTracked([
          '/usr/bin/llama-cli', '-m', p, '-c', '2048', '-p', 'The capital of France is',
          '-n', '16', '--temp', '0', '--top-k', '1', '--seed', '42', '-t', '4',
          '--single-turn', '--reasoning', 'off', '--no-display-prompt', '--simple-io'
        ]), m.guestPath);
        await page.evaluate(() => window.box.shutdown());
        return {
          listDevices: { code: devList.code, stdout: devList.stdout, stderr: devList.stderr },
          gen: { code: gen.code, elapsedMs: gen.elapsedMs, peakMemBytes: gen.peakMemBytes, peakThreads: gen.peakThreads, stdout: gen.stdout.slice(-600), stderr: gen.stderr.slice(-600) },
          consoleLogs: consoleLogs.slice(-20),
        };
      });
      console.log(`    ${kind}: listDevices.code=${results.fallback[kind].listDevices.code}, gen.code=${results.fallback[kind].gen.code}, elapsed=${results.fallback[kind].gen.elapsedMs.toFixed(0)}ms`);
      save();
    }
  }

  // 2. Correctness (exact 128 greedy token IDs via /completion + WikiText-2 perplexity & KLD on Chromium)
  if (mode === 'all' || mode === 'correctness') {
    console.log('=== CORRECTNESS TESTS (exact token IDs + WikiText-2 KLD) ===');
    const wikiPath = path.join(modelsDir, 'wikitext-2-test.raw');
    if (!fs.existsSync(wikiPath)) {
      throw new Error(`Missing ${wikiPath}: download wikitext-2-raw-v1.zip and extract wiki.test.raw there`);
    }
    const prompt = 'Write a detailed technical explanation of how WebAssembly linear memory, SIMD vector instructions, and WebGPU compute shaders work together inside modern web browsers.';
    const hasDefaultKld = fs.existsSync(path.join(kldDir, 'wikitext2-default.kld'));
    const hasMatchedKld = fs.existsSync(path.join(kldDir, 'wikitext2-norepack-nofa.kld'));

    results.correctness = await withPersistentBrowser('chromium-webgpu', async (page) => {
      await bootLlamaPage(page);
      const m = await page.evaluate(() => window.mountModelOpfs('Qwen3-0.6B-Q4_K_M.gguf'));
      const wt = await page.evaluate(() => window.mountUrlOpfs('/models/wikitext-2-test.raw', 'wikitext-2-test.raw'));
      const kldDef = hasDefaultKld
        ? await page.evaluate(() => window.mountUrlOpfs('/kld/wikitext2-default.kld', 'wikitext2-default.kld'))
        : null;
      const kldMat = hasMatchedKld
        ? await page.evaluate(() => window.mountUrlOpfs('/kld/wikitext2-norepack-nofa.kld', 'wikitext2-norepack-nofa.kld'))
        : null;

      const runTokens = async (port, extraArgs) =>
        page.evaluate(
          async ({ modelPath, prompt, port, extraArgs }) => {
            const payload = JSON.stringify({
              prompt,
              n_predict: 128,
              temperature: 0.0,
              top_k: 1,
              seed: 42,
              return_tokens: true,
            });
            const ac = new AbortController();
            const dec = new TextDecoder();
            let srvErr = '';
            const srvPromise = window.box.exec([
              '/usr/bin/llama-server', '-m', modelPath, '--host', '127.0.0.1', '--port', String(port),
              '-c', '2048', '-ngl', '0', ...extraArgs,
            ], {
              signal: ac.signal,
              onStderr: (b) => (srvErr += dec.decode(b, { stream: true })),
            }).catch(() => null);
            let ready = false;
            const deadline = performance.now() + 120000;
            while (performance.now() < deadline) {
              try {
                const h = await window.box.fetch(port, { path: '/health' });
                if (h.status === 200) { ready = true; break; }
              } catch {}
              await new Promise((r) => setTimeout(r, 250));
            }
            if (!ready) {
              ac.abort();
              await srvPromise;
              return { error: 'llama-server failed to start', srvErr: srvErr.slice(-800) };
            }
            const t0 = performance.now();
            const resp = await window.box.fetch(port, {
              method: 'POST',
              path: '/completion',
              headers: { 'Content-Type': 'application/json' },
              body: new TextEncoder().encode(payload),
            });
            const elapsedMs = performance.now() - t0;
            const text = dec.decode(resp.body);
            ac.abort();
            await srvPromise;
            let parsed = null;
            try { parsed = JSON.parse(text); } catch {}
            return {
              status: resp.status,
              elapsedMs,
              content: parsed?.content ?? null,
              tokens: parsed?.tokens ?? null,
              tokens_predicted: parsed?.tokens_predicted ?? null,
              rawLen: text.length,
            };
          },
          { modelPath: m.guestPath, prompt, port, extraArgs },
        );

      const tokDefaultT1 = await runTokens(18201, ['-t', '1']);
      console.log(`  tokens default -t 1: count=${tokDefaultT1.tokens?.length} first5=${JSON.stringify(tokDefaultT1.tokens?.slice(0, 5))}`);
      const tokDefaultT4 = await runTokens(18202, ['-t', '4']);
      console.log(`  tokens default -t 4: count=${tokDefaultT4.tokens?.length} first5=${JSON.stringify(tokDefaultT4.tokens?.slice(0, 5))}`);
      const tokMatchedT4 = await runTokens(18203, ['--no-repack', '-fa', 'off', '-t', '4']);
      console.log(`  tokens norepack/nofa -t 4: count=${tokMatchedT4.tokens?.length} first5=${JSON.stringify(tokMatchedT4.tokens?.slice(0, 5))}`);

      const pplDefaultArgs = [
        '/usr/bin/llama-perplexity', '-m', m.guestPath, '-f', wt.guestPath,
        '-c', '512', '--chunks', '4', '-ngl', '0', '-t', '4',
        ...(kldDef ? ['--kl-divergence', '--kl-divergence-base', kldDef.guestPath] : []),
      ];
      const pplDefault = await page.evaluate((a) => window.runTracked(a, { timeoutMs: 600000 }), pplDefaultArgs);
      console.log(`  ppl/kld default: code=${pplDefault.code} elapsed=${(pplDefault.elapsedMs / 1000).toFixed(1)}s`);

      const pplMatchedArgs = [
        '/usr/bin/llama-perplexity', '-m', m.guestPath, '-f', wt.guestPath,
        '-c', '512', '--chunks', '4', '-ngl', '0', '--no-repack', '-fa', 'off', '-t', '4',
        ...(kldMat ? ['--kl-divergence', '--kl-divergence-base', kldMat.guestPath] : []),
      ];
      const pplMatched = await page.evaluate((a) => window.runTracked(a, { timeoutMs: 600000 }), pplMatchedArgs);
      console.log(`  ppl/kld norepack/nofa: code=${pplMatched.code} elapsed=${(pplMatched.elapsedMs / 1000).toFixed(1)}s`);

      await page.evaluate(() => window.box.shutdown());
      return {
        model: 'Qwen3-0.6B-Q4_K_M.gguf',
        prompt,
        tokens_default_t1: tokDefaultT1,
        tokens_default_t4: tokDefaultT4,
        tokens_norepack_nofa_t4: tokMatchedT4,
        ppl_kld_default: { code: pplDefault.code, elapsedMs: pplDefault.elapsedMs, stdout: pplDefault.stdout, stderr: pplDefault.stderr },
        ppl_kld_norepack_nofa: { code: pplMatched.code, elapsedMs: pplMatched.elapsedMs, stdout: pplMatched.stdout, stderr: pplMatched.stderr },
      };
    });
    save();
  }

  // 3. Benchmarks: uniform -r 5 across all models, 2 passes swapped order (Chromium <-> Firefox)
  if (mode === 'all' || mode === 'bench') {
    console.log('=== BENCHMARK TESTS (uniform -r 5, 2 passes, swapped order) ===');
    const passes = [
      { pass: 1, browsers: ['chromium-webgpu', 'firefox-gles'], threads06: [1, 4, 8] },
      { pass: 2, browsers: ['firefox-gles', 'chromium-webgpu'], threads06: [8, 4, 1] },
    ];
    for (const pCfg of passes) {
      for (const kind of pCfg.browsers) {
        console.log(`  Pass ${pCfg.pass} on ${kind}...`);
        const passRes = await withPersistentBrowser(kind, async (page) => {
          await bootLlamaPage(page);
          const entries = [];
          // 0.6B: 1/4/8 threads, pp512 & tg128, -r 5 per pass (10 total across 2 passes)
          const m06 = await page.evaluate(() => window.mountModelOpfs('Qwen3-0.6B-Q4_K_M.gguf'));
          for (const th of pCfg.threads06) {
            const r = await page.evaluate(([p, t]) => window.runTracked([
              '/usr/bin/llama-bench', '-m', p, '-ngl', '0', '-p', '512', '-n', '128', '-r', '5', '-t', String(t), '-o', 'json'
            ], { timeoutMs: 900000 }), [m06.guestPath, th]);
            entries.push({ model: 'Qwen3-0.6B-Q4_K_M.gguf', threads: th, ...r });
            console.log(`    0.6B t=${th}: code=${r.code} elapsed=${(r.elapsedMs/1000).toFixed(1)}s peakMem=${(r.peakMemBytes/1048576).toFixed(1)}MiB peakThr=${r.peakThreads}`);
          }
          // 1B: 4 and 8 threads, -r 5 per pass
          const m1b = await page.evaluate(() => window.mountModelOpfs('Llama-3.2-1B-Instruct-Q4_K_M.gguf'));
          const th1b = pCfg.pass === 1 ? [4, 8] : [8, 4];
          for (const th of th1b) {
            const r = await page.evaluate(([p, t]) => window.runTracked([
              '/usr/bin/llama-bench', '-m', p, '-ngl', '0', '-p', '512', '-n', '128', '-r', '5', '-t', String(t), '-o', 'json'
            ], { timeoutMs: 900000 }), [m1b.guestPath, th]);
            entries.push({ model: 'Llama-3.2-1B-Instruct-Q4_K_M.gguf', threads: th, ...r });
            console.log(`    1B   t=${th}: code=${r.code} elapsed=${(r.elapsedMs/1000).toFixed(1)}s peakMem=${(r.peakMemBytes/1048576).toFixed(1)}MiB peakThr=${r.peakThreads}`);
          }
          // 1.7B: 4 and 8 threads, -r 5 per pass
          {
            const m17 = await page.evaluate(() => window.mountModelOpfs('Qwen3-1.7B-Q4_K_M.gguf'));
            const th17 = pCfg.pass === 1 ? [4, 8] : [8, 4];
            for (const th of th17) {
              const r = await page.evaluate(([p, t]) => window.runTracked([
                '/usr/bin/llama-bench', '-m', p, '-ngl', '0', '-p', '512', '-n', '128', '-r', '5', '-t', String(t), '-o', 'json'
              ], { timeoutMs: 900000 }), [m17.guestPath, th]);
              entries.push({ model: 'Qwen3-1.7B-Q4_K_M.gguf', threads: th, ...r });
              console.log(`    1.7B t=${th}: code=${r.code} elapsed=${(r.elapsedMs/1000).toFixed(1)}s peakMem=${(r.peakMemBytes/1048576).toFixed(1)}MiB peakThr=${r.peakThreads}`);
            }
          }
          await page.evaluate(() => window.box.shutdown());
          return entries;
        });
        results.bench.push({ pass: pCfg.pass, browser: kind, entries: passRes });
        save();
      }
    }
  }

  // 4. Memory ceiling (Qwen3-4B: mmap vs none) + Storage quota/speed inside box (memfs vs OPFS)
  if (mode === 'all' || mode === 'limits') {
    console.log('=== MEMORY CEILING & STORAGE TESTS ===');
    for (const kind of ['chromium-webgpu', 'firefox-gles']) {
      console.log(`  limits & storage on ${kind}...`);
      // First record incognito context storage quota (for comparison with normal persistent profile)
      let incognitoEstimate = null;
      try {
        incognitoEstimate = await withBrowser(kind, async (page) =>
          page.evaluate(async () => {
            try { return await navigator.storage.estimate(); } catch (e) { return { error: String(e) }; }
          }),
        );
      } catch (e) {
        incognitoEstimate = { error: String(e) };
      }
      console.log(`    ${kind} incognito estimate:`, JSON.stringify(incognitoEstimate));

      results.limits[kind] = await withPersistentBrowser(kind, async (page, consoleLogs) => {
        await bootLlamaPage(page);
        const out = { models: {}, storage: { incognitoEstimate }, wasmMemory: null };
        // Probe raw browser shared WebAssembly.Memory ceiling (max=65536 = 4 GiB, growing in 512 MiB steps)
        out.wasmMemory = await page.evaluate(() => {
          const res = { max4GiBCreated: false, maxGrowMiB: 0, error: null };
          try {
            const mem = new WebAssembly.Memory({ initial: 16, maximum: 65536, shared: true });
            res.max4GiBCreated = true;
            for (const targetMiB of [1024, 1536, 2048, 2560, 3072, 3584, 3968]) {
              const wantPages = targetMiB * 16;
              const curPages = mem.buffer.byteLength / 65536;
              if (wantPages > curPages) mem.grow(wantPages - curPages);
              res.maxGrowMiB = mem.buffer.byteLength / 1048576;
            }
          } catch (e) {
            res.error = String(e);
          }
          return res;
        });
        console.log(`    ${kind} raw shared WebAssembly.Memory probe:`, JSON.stringify(out.wasmMemory));
        // Measure persistent profile storage estimate + memfs & OPFS write/read speed
        out.storage.estimate = await page.evaluate(async () => {
          try { return await navigator.storage.estimate(); } catch (e) { return { error: String(e) }; }
        });
        console.log(`    ${kind} persistent estimate:`, JSON.stringify(out.storage.estimate));
        // Test writing 256 MiB and 512 MiB to memfs (/tmp)
        out.storage.memfs = await page.evaluate(async () => {
          const res = [];
          for (const mb of [256, 512]) {
            const t0 = performance.now();
            const r = await window.runTracked(['/bin/sh', '-c',
              `dd if=/dev/zero of=/tmp/test_${mb}m bs=1048576 count=${mb} 2>&1 && ls -lh /tmp/test_${mb}m && rm -f /tmp/test_${mb}m`
            ]);
            res.push({ mb, code: r.code, elapsedMs: performance.now() - t0, stdout: r.stdout, stderr: r.stderr });
          }
          return res;
        });
        console.log(`    ${kind} memfs:`, out.storage.memfs.map((x) => `${x.mb}M:code=${x.code}(${(x.elapsedMs / 1000).toFixed(1)}s)`).join(' '));
        out.storage.opfs = await page.evaluate(async () => {
          try {
            await window.box.mount('/opfs', { type: 'opfs', directory: 'llama-test' });
          } catch (e) {
            return { mountError: String(e) };
          }
          const res = [];
          for (const mb of [256, 512, 1024]) {
            const t0 = performance.now();
            const r = await window.runTracked(['/bin/sh', '-c',
              `dd if=/dev/zero of=/opfs/test_${mb}m bs=1048576 count=${mb} 2>&1 && ls -lh /opfs/test_${mb}m && rm -f /opfs/test_${mb}m`
            ]);
            res.push({ mb, code: r.code, elapsedMs: performance.now() - t0, stdout: r.stdout, stderr: r.stderr });
          }
          return res;
        });
        console.log(`    ${kind} opfs:`, Array.isArray(out.storage.opfs) ? out.storage.opfs.map((x) => `${x.mb}M:code=${x.code}(${(x.elapsedMs / 1000).toFixed(1)}s)`).join(' ') : JSON.stringify(out.storage.opfs));

        // Probe Qwen3-4B (2.33 GiB) streamed to OPFS with -lm mmap and -lm none, measuring load time + peak memory
        try {
          console.log(`    ${kind} streaming Qwen3-4B (2.33 GiB) to OPFS...`);
          const m4b = await page.evaluate(() => window.mountModelOpfs('Qwen3-4B-Q4_K_M.gguf'));
          out.models.fetch4B = m4b;
          console.log(`    ${kind} Qwen3-4B OPFS ready in ${(m4b.fetchMs / 1000).toFixed(1)}s (${(m4b.size / 1048576).toFixed(1)} MiB)`);
          for (const lm of ['mmap', 'none']) {
            console.log(`    ${kind} Qwen3-4B (opfs) -lm ${lm}...`);
            const r = await page.evaluate(([p, mode]) => window.runTracked([
              '/usr/bin/llama-bench', '-m', p, '-ngl', '0', '-lm', mode, '-p', '64', '-n', '16', '-r', '1', '-t', '4', '-o', 'json'
            ]), [m4b.guestPath, lm]);
            out.models[`qwen3_4b_${lm}`] = {
              code: r.code, signal: r.signal, error: r.error,
              elapsedMs: r.elapsedMs, peakMemBytes: r.peakMemBytes, peakBoxMemBytes: r.peakBoxMemBytes, peakThreads: r.peakThreads,
              stdout: r.stdout, stderr: r.stderr.slice(-1000),
            };
            console.log(`      code=${r.code} sig=${r.signal} peakMem=${(r.peakMemBytes/1048576).toFixed(1)}MiB elapsed=${(r.elapsedMs/1000).toFixed(1)}s`);
          }
          // Clean up 4B from OPFS to free disk space
          await page.evaluate(async () => {
            try { await window.box.unmount('/models-opfs'); } catch {}
            window.opfsModelsMounted = false;
            try {
              const root = await navigator.storage.getDirectory();
              await root.removeEntry('llama-models', { recursive: true });
            } catch {}
          });
        } catch (e) {
          out.models.qwen3_4b_error = String(e);
          console.log(`    ${kind} Qwen3-4B error:`, String(e));
        }

        // Measure model load time and peak linear memory for 0.6B, 1B, 1.7B across load-mode mmap vs none (via OPFS to avoid blobfs double copy)
        for (const name of ['Qwen3-0.6B-Q4_K_M.gguf', 'Llama-3.2-1B-Instruct-Q4_K_M.gguf', 'Qwen3-1.7B-Q4_K_M.gguf']) {
          try {
            const m = await page.evaluate((n) => window.mountModelOpfs(n), name);
            for (const lm of ['mmap', 'none']) {
              const rb = await page.evaluate(([p, mode]) => window.runTracked([
                '/usr/bin/llama-bench', '-m', p, '-ngl', '0', '-lm', mode, '-p', '1', '-n', '1', '-r', '1', '--no-warmup', '-t', '4', '-v'
              ]), [m.guestPath, lm]);
              out.models[`${name}_load_${lm}`] = {
                code: rb.code, elapsedMs: rb.elapsedMs, peakMemBytes: rb.peakMemBytes, peakThreads: rb.peakThreads,
                stderr: rb.stderr.slice(-1200),
              };
              console.log(`    ${kind} ${name} -lm ${lm}: code=${rb.code} elapsed=${(rb.elapsedMs/1000).toFixed(2)}s peakMem=${(rb.peakMemBytes/1048576).toFixed(1)}MiB`);
            }
          } catch (e) {
            out.models[`${name}_error`] = String(e);
            console.log(`    ${kind} ${name} error:`, String(e));
          }
        }

        out.consoleLogs = consoleLogs.slice(-30);
        await page.evaluate(() => window.box.shutdown());
        return out;
      });
      save();
    }
  }
} finally {
  save();
  await srv.close();
}
console.log(`Saved results to ${outJson}`);
