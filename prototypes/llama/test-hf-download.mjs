// Verifies downloading a GGUF model from Hugging Face directly inside h5box in Chromium
// using the browser's fetch network (no Wisp gateway, no CORS proxy):
//   1. `llama-cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M` (OpenSSL HTTPS + Hugging Face API + 302 CDN)
//   2. `curl -fSL -o /opfs/curl-qwen3.gguf https://huggingface.co/...`
// Measures elapsed time, throughput (MiB/s), and SHA-256 integrity.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { launchTarget } from '../craft-gpu/probe-harness.mjs';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};

const repoRoot = arg('--repo', '/repo');
const imagePath = arg('--image', '/work/out/llama-bench.h5img');
const outJson = arg('--out', '/work/out/hf-download-results.json');
const EXPECTED_SHA256 = 'ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a';
const HF_URL = 'https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf';

async function serveProbeImg() {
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
      }).end('<!doctype html><title>hf-download-probe</title>');
      return;
    }
    if (u.pathname === '/probe-rootfs.h5img') {
      const base = {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...base, 'Content-Length': String(imgStat.size) }).end();
        return;
      }
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), imgStat.size - 1) : imgStat.size - 1;
          res.writeHead(206, {
            ...base,
            'Content-Range': `bytes ${start}-${end}/${imgStat.size}`,
            'Content-Length': String(end - start + 1),
          });
          fs.createReadStream(imagePath, { start, end }).pipe(res);
          return;
        }
      }
      res.writeHead(200, { ...base, 'Content-Length': String(imgStat.size) });
      fs.createReadStream(imagePath).pipe(res);
      return;
    }
    files.emit('request', req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}/embedder`, close: () => new Promise((r) => server.close(r)) };
}

const srv = await serveProbeImg();
const { browser, close } = await launchTarget(repoRoot, 'chromium-webgpu');
const results = {
  timestamp: new Date().toISOString(),
  expectedSha256: EXPECTED_SHA256,
  hfCli: null,
  curlDownload: null,
  consoleLogs: [],
};

try {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on('console', (m) => results.consoleLogs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => results.consoleLogs.push(`[pageerror] ${e}`));
  await page.goto(srv.url);

  await page.evaluate(async () => {
    const { boot } = await import('/dist/h5box.js');
    window.box = await boot({
      rootfs: '/probe-rootfs.h5img',
      network: { fetch: true },
    });
    await window.box.mount('/opfs', { type: 'opfs', directory: 'hf-test' });
    await window.box.exec(['/bin/sh', '-c',
      'mkdir -p /opfs/llama-cache && for n in llama-cli llama-server llama-bench llama-perplexity; do ln -sf /usr/bin/llama /usr/bin/$n; done'
    ]);
  });

  // 1. Test `llama-cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M` directly over browser fetch network
  console.log('=== 1. Testing llama-cli -hf unsloth/Qwen3-0.6B-GGUF:Q4_K_M (browser fetch network) ===');
  results.hfCli = await page.evaluate(async () => {
    const t0 = performance.now();
    const r = await window.box.exec([
      '/usr/bin/llama-cli',
      '-hf', 'unsloth/Qwen3-0.6B-GGUF:Q4_K_M',
      '-c', '2048', '-ngl', '0', '-t', '4',
      '-p', 'Say hello in five words.',
      '-n', '16', '--temp', '0', '--top-k', '1', '--seed', '42',
      '--single-turn', '--reasoning', 'off', '--no-display-prompt', '--simple-io',
    ], {
      env: { LLAMA_CACHE: '/opfs/llama-cache' },
      timeoutMs: 300000,
    });
    const elapsedMs = performance.now() - t0;
    const files = await window.box.exec(['/bin/sh', '-c', 'find /opfs/llama-cache -maxdepth 4 -print && find /opfs/llama-cache -name "*.gguf" -exec sha256sum {} + 2>&1 || true']);
    return {
      exitCode: r.exitCode,
      signal: r.signal,
      elapsedMs,
      stdout: r.stdout.slice(-1000),
      stderr: r.stderr.slice(-1500),
      cacheCheck: files.stdout + files.stderr,
    };
  });
  console.log(`  llama-cli -hf: exit=${results.hfCli.exitCode} elapsed=${(results.hfCli.elapsedMs / 1000).toFixed(1)}s`);
  console.log(`  cacheCheck:\n${results.hfCli.cacheCheck}`);

  // Clean cache to free OPFS space before curl test
  await page.evaluate(() => window.box.exec(['/bin/sh', '-c', 'rm -rf /opfs/llama-cache/*']));

  // 2. Test `curl -fSL -o /opfs/curl-qwen3.gguf <HF_URL>`
  console.log('=== 2. Testing curl -fSL from Hugging Face (browser fetch network) ===');
  results.curlDownload = await page.evaluate(async (url) => {
    const t0 = performance.now();
    const r = await window.box.exec([
      '/usr/bin/curl', '-fSL', '-o', '/opfs/curl-qwen3.gguf',
      '-w', 'size=%{size_download} speed=%{speed_download} time=%{time_total} code=%{http_code}\n',
      url,
    ], { timeoutMs: 300000 });
    const elapsedMs = performance.now() - t0;
    const verify = await window.box.exec(['/bin/sh', '-c', 'ls -la /opfs/curl-qwen3.gguf && sha256sum /opfs/curl-qwen3.gguf && rm -f /opfs/curl-qwen3.gguf']);
    return {
      exitCode: r.exitCode,
      elapsedMs,
      stdout: r.stdout,
      stderr: r.stderr.slice(-1000),
      verify: verify.stdout + verify.stderr,
    };
  }, HF_URL);
  console.log(`  curl -fSL: exit=${results.curlDownload.exitCode} elapsed=${(results.curlDownload.elapsedMs / 1000).toFixed(1)}s ${results.curlDownload.stdout.trim()}`);
  console.log(`  verify: ${results.curlDownload.verify.trim()}`);

  await page.evaluate(() => window.box.shutdown());
} finally {
  fs.writeFileSync(outJson, JSON.stringify(results, null, 2));
  await close();
  await srv.close();
}
console.log(`Saved hf-download results to ${outJson}`);
