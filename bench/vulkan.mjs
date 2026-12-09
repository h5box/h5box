#!/usr/bin/env node
// Windows Chrome / 桌面浏览器复测 ARM64 + Vulkan 传输与计算基准的入口：
// 1. 默认：校验 demo/ 与 arm64-vulkan sysroot 就绪并打印构建摘要，以 COOP/COEP 静态服务提供 demo/vulkan-bench.html。
// 2. --check：仅校验产物并打印大小与 SHA-256，不启服务。
// 3. --compare <new.json> [--base bench/results/20261209-1356-vulkan.json]：
//    将 demo/vulkan-bench.html 导出的 JSON 与基线对照，输出 Markdown 对比表。
//
// Usage:
//   node bench/vulkan.mjs [--port 8080] [--host 127.0.0.1]
//   node bench/vulkan.mjs --check
//   node bench/vulkan.mjs --compare bench/results/<new>.json [--base bench/results/20261209-1356-vulkan.json]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../scripts/serve.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultBase = path.join(repo, 'bench/results/20261209-1356-vulkan.json');

const REQUIRED = [
  { rel: 'demo/vulkan-bench.html', hint: '确认仓库完整' },
  { rel: 'demo/dist/vulkan-bench.js', hint: '先运行 npm run build' },
  { rel: 'demo/dist/gpu.vulkan.js', hint: '先运行 npm run build' },
  { rel: 'demo/dist/gpu.naga.wasm', hint: '先运行 npm run build' },
  { rel: 'demo/rootfs.h5img', hint: '先运行 npm run build' },
  { rel: 'demo/apps/arm64-vulkan/manifest.json', hint: '解压 arm64-vulkan-sysroot.tar.gz 到 demo/apps/' },
  {
    rel: 'demo/apps/arm64-vulkan/sysroot/usr/lib/aarch64-linux-gnu/libvulkan_h5box.so',
    hint: '解压含新 ICD 的 arm64-vulkan-sysroot.tar.gz 到 demo/apps/',
  },
];

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function checkAssets() {
  const missing = [];
  for (const item of REQUIRED) {
    const abs = path.join(repo, item.rel);
    if (!fs.existsSync(abs)) missing.push(item);
  }
  if (missing.length > 0) {
    console.error('缺少运行 demo/vulkan-bench.html 所需的产物：');
    for (const m of missing) console.error(`  - ${m.rel}  (${m.hint})`);
    process.exit(1);
  }
  const keyFiles = [
    'demo/dist/gpu.vulkan.js',
    'demo/dist/gpu.naga.wasm',
    'demo/apps/arm64-vulkan/sysroot/usr/lib/aarch64-linux-gnu/libvulkan_h5box.so',
  ];
  console.log('Vulkan 基准产物核对：');
  for (const rel of keyFiles) {
    const abs = path.join(repo, rel);
    const sz = fs.statSync(abs).size;
    console.log(`  ${rel}: ${sz} B, sha256 ${sha256File(abs).slice(0, 16)}...`);
  }
}

function fmt(v, digits = 3) {
  return typeof v === 'number' && Number.isFinite(v) ? v.toFixed(digits) : '—';
}

function fmtDelta(after, before) {
  if (typeof after !== 'number' || typeof before !== 'number') return '—';
  const d = after - before;
  return `${d >= 0 ? '+' : ''}${d.toFixed(3)}`;
}

function compareResults(newPath, basePath) {
  const cur = JSON.parse(fs.readFileSync(path.resolve(newPath), 'utf8'));
  const base = JSON.parse(fs.readFileSync(path.resolve(basePath), 'utf8'));
  const byKey = (doc, pathId) => {
    const m = new Map();
    for (const r of doc.results ?? []) {
      if (r.path === pathId) m.set(`${r.op}:${r.n}`, r);
    }
    return m;
  };
  const curA = byKey(cur, 'arm64-vk');
  const curC = byKey(cur, 'webgpu');
  const baseA = byKey(base, 'arm64-vk');
  const baseC = byKey(base, 'webgpu');

  const keys = [...new Set([...curA.keys(), ...curC.keys()])];
  const labelN = (op, n) => (op === 'vecadd' && n >= 1_000_000 ? `${n / 1_000_000}M` : String(n));
  console.log(`# Vulkan 传输优化对照（新: ${path.basename(newPath)} vs 基线: ${path.basename(basePath)}）\n`);
  console.log(
    '| 用例 | upload a (旧→新, Δ ms) | upload a/c (新) | dispatch a (旧→新) | readback a (旧→新, Δ ms) | readback a/c (新) | total a (旧→新, Δ ms) | total a/c (旧→新) | ok |',
  );
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
  for (const key of keys) {
    const [op, nStr] = key.split(':');
    const n = Number(nStr);
    const a = curA.get(key);
    const c = curC.get(key);
    const ba = baseA.get(key);
    const bc = baseC.get(key);
    const ratio = (x, y) => (x && y && y > 0 ? `${(x / y).toFixed(3)}×` : '—');
    console.log(
      `| \`${op} ${labelN(op, n)}\` | ${fmt(ba?.upload_ms)} → ${fmt(a?.upload_ms)} (${fmtDelta(a?.upload_ms, ba?.upload_ms)}) | ${fmt(a?.upload_ms)} / ${fmt(c?.upload_ms)} | ${fmt(ba?.dispatch_ms)} → ${fmt(a?.dispatch_ms)} | ${fmt(ba?.readback_ms)} → ${fmt(a?.readback_ms)} (${fmtDelta(a?.readback_ms, ba?.readback_ms)}) | ${fmt(a?.readback_ms)} / ${fmt(c?.readback_ms)} | ${fmt(ba?.total_ms)} → ${fmt(a?.total_ms)} (${fmtDelta(a?.total_ms, ba?.total_ms)}) | ${ratio(ba?.total_ms, bc?.total_ms)} → ${ratio(a?.total_ms, c?.total_ms)} | ${a?.ok ? '✓' : '✗'} |`,
    );
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : fallback;
  };
  if (flag('--help') || flag('-h')) {
    console.log('Usage:');
    console.log('  node bench/vulkan.mjs [--port 8080] [--host 127.0.0.1]');
    console.log('  node bench/vulkan.mjs --check');
    console.log('  node bench/vulkan.mjs --compare <new.json> [--base bench/results/20261209-1356-vulkan.json]');
    process.exit(0);
  }
  const cmp = opt('--compare', null);
  if (cmp) {
    compareResults(cmp, opt('--base', defaultBase));
    process.exit(0);
  }
  checkAssets();
  if (flag('--check')) process.exit(0);

  const port = Number(opt('--port', process.env.PORT ?? 8080));
  const host = opt('--host', '127.0.0.1');
  const rootDir = path.join(repo, 'demo');
  createServer(rootDir).listen(port, host, () => {
    console.log(`\nVulkan 基准页（COOP/COEP 已启用）：`);
    console.log(`  http://localhost:${port}/vulkan-bench.html`);
    console.log(`\n复测步骤：`);
    console.log(`  1. 在 Windows Chrome（含独显 WebGPU）打开上述地址，确认顶部适配器非 fallback 且 crossOriginIsolated = true`);
    console.log(`  2. 依次运行 matmul 128/256/512/1024 与 vecadd 1M/4M（每格 5 轮），点击"复制 JSON"存为 bench/results/<时间>-vulkan.json`);
    console.log(`  3. 运行对照：node bench/vulkan.mjs --compare bench/results/<时间>-vulkan.json`);
  });
}
