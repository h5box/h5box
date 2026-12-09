#!/usr/bin/env node
// Windows Chrome / 桌面浏览器复测 ARM64 + Vulkan 传输与计算基准的入口：
// 1. 默认：校验 demo/ 与 arm64-vulkan sysroot 就绪并打印构建摘要，以 COOP/COEP 静态服务提供 demo/vulkan-bench.html。
// 2. --check：仅校验产物并打印大小与 SHA-256，不启服务。
// 3. --compare <new.json> [--base bench/results/20261209-1356-vulkan.json]：
//    将 demo/vulkan-bench.html 导出的 JSON 与基线对照，输出 Markdown 对比表。
//
// Usage:
//   node bench/vulkan.mjs [--port 8280] [--host <bind-addr>]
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

function adapterInfo(doc) {
  const a = doc?.gpu?.defaultAdapter;
  if (a && a.available) {
    const vendor = String(a.vendor ?? '').trim().toLowerCase();
    const arch = String(a.architecture ?? '').trim().toLowerCase();
    const fb = Boolean(a.isFallbackAdapter);
    const label = `${vendor || 'unknown'} / ${arch || 'unknown'}${fb ? ' (fallback)' : ' (hardware)'}`;
    return { key: `${vendor}|${arch}|${fb ? 'fb' : 'hw'}`, label };
  }
  const devRow = (doc?.results ?? []).find((r) => r.path === 'webgpu' && r.device);
  const dev = String(devRow?.device ?? 'unknown').trim();
  return { key: dev.toLowerCase(), label: dev };
}

function compareResults(newPath, basePath) {
  const cur = JSON.parse(fs.readFileSync(path.resolve(newPath), 'utf8'));
  const base = JSON.parse(fs.readFileSync(path.resolve(basePath), 'utf8'));
  const curAdp = adapterInfo(cur);
  const baseAdp = adapterInfo(base);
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
  console.log(`- 新结果适配器：\`${curAdp.label}\``);
  console.log(`- 基线适配器：\`${baseAdp.label}\`\n`);
  if (curAdp.key !== baseAdp.key) {
    const msg = `新旧结果的 WebGPU 适配器不一致（新: ${curAdp.label} vs 基线: ${baseAdp.label}），跨硬件/软件后端的绝对耗时不可直接比较！`;
    console.error(`警告：${msg}`);
    console.log(`> **警告**：${msg}\n`);
  }
  console.log(
    '| 用例 | setup a (旧→新, Δ ms) | upload a (旧→新, Δ ms) | upload a/c (新) | dispatch a (旧→新) | readback a (旧→新, Δ ms) | readback a/c (新) | total a (旧→新, Δ ms) | total a/c (旧→新) | ok |',
  );
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: |');
  for (const key of keys) {
    const [op, nStr] = key.split(':');
    const n = Number(nStr);
    const a = curA.get(key);
    const c = curC.get(key);
    const ba = baseA.get(key);
    const bc = baseC.get(key);
    const okRow = (r) => Boolean(r && r.ok === true);
    const okRatio = (x, y) =>
      okRow(x) && okRow(y) && typeof x.total_ms === 'number' && typeof y.total_ms === 'number' && y.total_ms > 0
        ? `${(x.total_ms / y.total_ms).toFixed(3)}×`
        : '—';
    const okDelta = (afterRow, beforeRow, field) =>
      okRow(afterRow) && okRow(beforeRow) ? fmtDelta(afterRow[field], beforeRow[field]) : '—';
    const okCell = okRow(a) ? '✓' : a?.error ? `✗ (${a.error})` : '✗';
    const ratioCol = okRow(a) && okRow(c)
      ? `${okRatio(ba, bc)} → ${okRatio(a, c)}`
      : `${okRatio(ba, bc)} → —`;
    console.log(
      `| \`${op} ${labelN(op, n)}\` | ${fmt(ba?.setup_ms)} → ${fmt(a?.setup_ms)} (${okDelta(a, ba, 'setup_ms')}) | ${fmt(ba?.upload_ms)} → ${fmt(a?.upload_ms)} (${okDelta(a, ba, 'upload_ms')}) | ${okRow(a) && okRow(c) ? `${fmt(a.upload_ms)} / ${fmt(c.upload_ms)}` : '—'} | ${fmt(ba?.dispatch_ms)} → ${fmt(a?.dispatch_ms)} | ${fmt(ba?.readback_ms)} → ${fmt(a?.readback_ms)} (${okDelta(a, ba, 'readback_ms')}) | ${okRow(a) && okRow(c) ? `${fmt(a.readback_ms)} / ${fmt(c.readback_ms)}` : '—'} | ${fmt(ba?.total_ms)} → ${fmt(a?.total_ms)} (${okDelta(a, ba, 'total_ms')}) | ${ratioCol} | ${okCell} |`,
    );
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    if (i < 0) return fallback;
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('-')) {
      console.error(`参数 ${name} 缺少取值`);
      process.exit(1);
    }
    return val;
  };
  if (flag('--help') || flag('-h')) {
    console.log('Usage:');
    console.log('  node bench/vulkan.mjs [--port 8280] [--host <bind-addr>]');
    console.log('  node bench/vulkan.mjs --check');
    console.log('  node bench/vulkan.mjs --compare <new.json> [--base bench/results/20261209-1356-vulkan.json]');
    process.exit(0);
  }
  const cmp = opt('--compare', null);
  if (cmp !== null) {
    compareResults(cmp, opt('--base', defaultBase));
    process.exit(0);
  }
  if (flag('--check')) {
    checkAssets();
    process.exit(0);
  }

  const portRaw = opt('--port', process.env.PORT ?? '8280');
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`无效端口：${portRaw}（须为 1..65535 整数）`);
    process.exit(1);
  }
  const host = opt('--host', null);
  checkAssets();
  const rootDir = path.join(repo, 'demo');
  const server = createServer(rootDir);
  const onListening = () => {
    console.log(`\nVulkan 基准页（COOP/COEP 已启用）：`);
    console.log(`  http://localhost:${port}/vulkan-bench.html${host ? `  (bound to ${host})` : '  (dual-stack IPv4/IPv6)'}`);
    console.log(`\n复测步骤：`);
    console.log(`  1. 在 Windows Chrome（含独显 WebGPU）打开上述地址，确认顶部适配器非 fallback 且 crossOriginIsolated = true`);
    console.log(`  2. 依次选择 matmul 128/256/512/1024 与 vecadd 1M/4M（每格 5 轮），点击"全部跑"（或分别运行 a/c），完成后点击"复制结果 (JSON)"存为 bench/results/<时间>-vulkan.json`);
    console.log(`  3. 运行对照：node bench/vulkan.mjs --compare bench/results/<时间>-vulkan.json`);
  };
  if (host) server.listen(port, host, onListening);
  else server.listen(port, onListening);
}
