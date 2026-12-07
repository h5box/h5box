// Runs wgpu-probe.wasm inside h5box on Chromium 153 (SwiftShader WebGPU switches) to verify
// libwebgpu gaps & large buffer transfer throughput (WriteBuffer / MapAsync).
import fs from 'node:fs';
import path from 'node:path';
import { serveProbe, launchTarget, bootBoxInPage } from '../craft-gpu/probe-harness.mjs';

const args = process.argv.slice(2);
const arg = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : d;
};

const repoRoot = arg('--repo', '/repo');
const imagePath = arg('--image', '/work/out/wgpu-probe.h5img');
const maxMb = arg('--max-mb', '64');

const srv = await serveProbe(repoRoot, imagePath);
const { browser, close } = await launchTarget(repoRoot, 'chromium-webgpu');

try {
  const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  await page.goto(srv.pageUrl);
  const rawWgsl = await page.evaluate(() =>
    navigator.gpu?.wgslLanguageFeatures ? Array.from(navigator.gpu.wgslLanguageFeatures) : null
  );
  console.log(`=== 0. Raw navigator.gpu.wgslLanguageFeatures (${rawWgsl?.length ?? 0}) ===`);
  console.log(JSON.stringify(rawWgsl));
  await bootBoxInPage(page, { width: 800, height: 600 });

  async function runCmd(argv) {
    return await page.evaluate(async (argv) => {
      const dec = new TextDecoder();
      let stdout = '', stderr = '';
      const r = await window.box.exec(argv, {
        onStdout: (b) => (stdout += dec.decode(b, { stream: true })),
        onStderr: (b) => (stderr += dec.decode(b, { stream: true })),
      });
      return { code: r.exitCode ?? r.code, stdout, stderr };
    }, argv);
  }

  console.log('=== 1. Aligned transfer & compute ===');
  const r1 = await runCmd(['/usr/bin/wgpu-probe', '--max-mb', String(maxMb)]);
  console.log(`exit=${r1.code}\nSTDOUT:\n${r1.stdout}STDERR:\n${r1.stderr}`);

  console.log('=== 2. Unaligned WriteBuffer (ptr % 4 != 0, >32 KiB) ===');
  const r2 = await runCmd(['/usr/bin/wgpu-probe', '--unaligned', '--max-mb', '16']);
  console.log(`exit=${r2.code}\nSTDOUT:\n${r2.stdout}STDERR:\n${r2.stderr}`);

  console.log('=== Console logs ===');
  for (const l of logs) console.log(l);
  await page.evaluate(() => window.box.shutdown());
} finally {
  await close();
  await srv.close();
}
