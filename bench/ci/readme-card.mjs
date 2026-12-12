#!/usr/bin/env node
// README performance card: picks the flattering numbers of one public benchmark run (bench.h5box.dev) and draws
// docs/perf/bench-{en,zh}-{light,dark}.svg (960×540, no scripts, no web fonts, no foreignObject), then prints the
// English and Chinese alt text. Every number comes from the run JSON; same input → byte-identical output.
//
//   node bench/ci/readme-card.mjs --run 48805490398               # reads origin/gh-pages:data/runs/<id>-*.json
//   node bench/ci/readme-card.mjs --run 48805490398 --dir <dir>   # reads <dir>/<id>-{chromium,firefox,arm64}.json
//   options: --ref <git ref> (default origin/gh-pages), --out <dir> (default docs/perf), --fields (print the
//            number ↔ JSON field table as Markdown instead of the alt text)

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? def : args[i + 1];
};
const runId = opt('run');
if (!runId || !/^\d+$/.test(runId)) {
  console.error('usage: node bench/ci/readme-card.mjs --run <id> [--dir <dir> | --ref <git ref>] [--out <dir>] [--fields]');
  process.exit(2);
}
const dir = opt('dir');
const ref = opt('ref', 'origin/gh-pages');
const outDir = opt('out', 'docs/perf');

function load(job) {
  const name = `${runId}-${job}.json`;
  const text = dir
    ? fs.readFileSync(path.join(dir, name), 'utf8')
    : execFileSync('git', ['show', `${ref}:data/runs/${name}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  return JSON.parse(text);
}
const chromium = load('chromium');
const firefox = load('firefox');
const arm64 = load('arm64');

// ---- rounding rules ----
const pct = (v) => `${Math.round(v)}%`;
// Milliseconds: ≥ 10 whole numbers, below that one decimal (2.6, 7.5, 1.4; 77, 235).
const ms = (v) => `${v >= 10 ? Math.round(v) : (Math.round(v * 10) / 10).toFixed(1)} ms`;
const kb = (bytes) => `${Math.round(bytes / 1000)} KB`;

// ---- pick the numbers (each with the JSON field it came from) ----
const fields = [];
function take(file, where, raw, shown) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new Error(`missing ${file} ${where}`);
  fields.push({ file, where, raw, shown });
  return shown;
}
const cat = (run) => run.summary.categories;
const item = (list, id, file, where) => {
  const found = list.find((x) => x.id === id);
  if (!found) throw new Error(`missing ${file} ${where}`);
  return found;
};
const prim = (id) => item(chromium.highlights.primitives.items, id, 'chromium', `highlights.primitives ${id}`);
const bench = (id) => item(chromium.benchmarks, id, 'chromium', `benchmarks ${id}`);
const st = cat(chromium).startup;
const dt = cat(chromium).desktop;
const fp = chromium.highlights.footprint;

const v = {
  computePct: take('chromium', 'summary.categories.kernels.geomeanPctOfNative', cat(chromium).kernels.geomeanPctOfNative, pct(cat(chromium).kernels.geomeanPctOfNative)),
  firefoxPct: take('firefox', 'summary.categories.kernels.geomeanPctOfNative', cat(firefox).kernels.geomeanPctOfNative, pct(cat(firefox).kernels.geomeanPctOfNative)),
  armPct: take('arm64', 'wasmKernels.summary.geomeanPctOfNative', arm64.wasmKernels.summary.geomeanPctOfNative, pct(arm64.wasmKernels.summary.geomeanPctOfNative)),
  promptCold: take('chromium', 'summary.categories.startup.bootPromptColdMs', st.bootPromptColdMs, ms(st.bootPromptColdMs)),
  promptWarm: take('chromium', 'summary.categories.startup.bootPromptWarmMs', st.bootPromptWarmMs, ms(st.bootPromptWarmMs)),
  bootCold: take('chromium', 'summary.categories.startup.bootReadyColdMs', st.bootReadyColdMs, ms(st.bootReadyColdMs)),
  desktopCold: take('chromium', 'summary.categories.desktop.desktopReadyColdMs', dt.desktopReadyColdMs, ms(dt.desktopReadyColdMs)),
  desktopWarm: take('chromium', 'summary.categories.desktop.desktopReadyWarmMs', dt.desktopReadyWarmMs, ms(dt.desktopReadyWarmMs)),
  desktopWarmKiB: take('chromium', 'highlights.footprint.desktopWarmKiB', fp.desktopWarmKiB, String(Math.round(fp.desktopWarmKiB * 1024))),
  exec: take('chromium', 'highlights.primitives exec-warm .h5box.median', prim('exec-warm').h5box.median, ms(prim('exec-warm').h5box.median)),
  execP90: take('chromium', 'highlights.primitives exec-warm .p90.median', prim('exec-warm').p90.median, ms(prim('exec-warm').p90.median)),
  snapshot: take('chromium', 'highlights.primitives snapshot-create .h5box.median', prim('snapshot-create').h5box.median, ms(prim('snapshot-create').h5box.median)),
  restore: take('chromium', 'highlights.primitives snapshot-restore .h5box.median', prim('snapshot-restore').h5box.median, ms(prim('snapshot-restore').h5box.median)),
  restoreFiles: take('chromium', 'highlights.primitives snapshot-restore .files', prim('snapshot-restore').files, String(prim('snapshot-restore').files)),
  clone: take('chromium', 'highlights.primitives box-clone .h5box.median', prim('box-clone').h5box.median, ms(prim('box-clone').h5box.median)),
  core: take('chromium', 'highlights.footprint.coreRuntime.brotliBytes', fp.coreRuntime.brotliBytes, kb(fp.coreRuntime.brotliBytes)),
  tsc: take('chromium', 'benchmarks nodejs/tsc-build .paired.pctOfNative.median', bench('nodejs/tsc-build').paired.pctOfNative.median, pct(bench('nodejs/tsc-build').paired.pctOfNative.median)),
};
const kernels = chromium.benchmarks
  .filter((b) => b.category === 'kernels')
  .map((b) => ({ name: b.name, value: b.paired.pctOfNative.median }))
  .sort((a, b) => b.value - a.value || (a.name < b.name ? -1 : 1));
if (kernels.length !== 8) throw new Error(`expected 8 compute kernels, got ${kernels.length}`);
for (const k of kernels) take('chromium', `benchmarks kernels/${k.name} .paired.pctOfNative.median`, k.value, pct(k.value));

const env = chromium.env;
const chromiumMajor = take('chromium', 'env.browserVersion', parseInt(env.browserVersion, 10), String(parseInt(env.browserVersion, 10)));
const os = env.os.match(/^(\S+ \d+\.\d+)/)?.[1] ?? env.os;
const date = chromium.run.timestampUtc.slice(0, 10);

// ---- strings ----
const T = {
  en: {
    font: `-apple-system, "Segoe UI", Helvetica, Arial, sans-serif`,
    title: 'h5box performance',
    tagline: 'Public CI benchmark · bench.h5box.dev',
    cards: [
      { label: 'Compute vs native Linux', value: v.computePct, lines: ['geomean of 8 C kernels', `Firefox ${v.firefoxPct} · ARM runner ${v.armPct}`] },
      { label: 'Cold start to shell prompt', value: v.promptCold, lines: [`warm ${v.promptWarm}`, `minimal boot() ${v.bootCold}`] },
      { label: 'Full desktop ready (cold)', value: v.desktopCold, lines: [`warm ${v.desktopWarm}`, `reopen: ${v.desktopWarmKiB} bytes re-downloaded`] },
      { label: 'Per command (box.exec)', value: v.exec, lines: ['warm, median', `p90 ${v.execP90}`] },
    ],
    chartTitle: 'Compute kernels · % of native speed',
    chartSub: 'Chromium vs native Linux, same machine · higher is better',
    native: 'native 100%',
    side: [
      { title: 'AI sandbox', rows: [
        { label: 'Checkpoint', value: v.snapshot },
        { label: `Rollback (${v.restoreFiles} files changed)`, value: v.restore },
        { label: 'Clone the whole box', value: v.clone },
      ] },
      { title: 'Runtime', rows: [
        { label: 'Core runtime (brotli)', value: v.core },
        { label: 'tsc build vs native', note: 'experimental Node.js', value: v.tsc },
      ] },
    ],
    footer: `Run ${runId} · ${date} · GitHub Actions ${os} · ${env.cpuCores} vCPU · Chromium ${chromiumMajor} · native Linux on the same machine · Sigstore-attested`,
  },
  zh: {
    font: `-apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", Helvetica, Arial, sans-serif`,
    title: 'h5box 性能',
    tagline: '公开基准测评 · bench.h5box.dev',
    cards: [
      { label: '计算速度（相对原生 Linux）', value: v.computePct, lines: ['8 个 C 计算核几何平均', `Firefox ${v.firefoxPct} · ARM 跑机 ${v.armPct}`] },
      { label: '冷启动到命令行提示符', value: v.promptCold, lines: [`热启动 ${v.promptWarm}`, `最小 boot() ${v.bootCold}`] },
      { label: '完整桌面就绪（冷启动）', value: v.desktopCold, lines: [`热启动 ${v.desktopWarm}`, `再次打开 ${v.desktopWarmKiB} 字节重下`] },
      { label: '一条命令（box.exec）', value: v.exec, lines: ['热启动，中位数', `p90 ${v.execP90}`] },
    ],
    chartTitle: '计算核 · 相对原生速度',
    chartSub: 'Chromium 对同机原生 Linux · 越高越好',
    native: '原生 100%',
    side: [
      { title: 'AI 沙箱', rows: [
        { label: '检查点', value: v.snapshot },
        { label: `回滚（改了 ${v.restoreFiles} 个文件）`, value: v.restore },
        { label: '整盒克隆', value: v.clone },
      ] },
      { title: '运行时', rows: [
        { label: '核心运行时（brotli）', value: v.core },
        { label: 'tsc 编译相对原生', note: '实验性 Node.js', value: v.tsc },
      ] },
    ],
    footer: `Run ${runId} · ${date} · GitHub Actions ${os} · ${env.cpuCores} vCPU · Chromium ${chromiumMajor} · 同机原生 Linux 对照 · Sigstore 证明`,
  },
};

const THEMES = {
  light: { bg: '#ffffff', panel: '#f6f8fa', border: '#d0d7de', ink: '#1f2328', muted: '#59636e', bar: '#8c959f', accent: '#ff6a00' },
  dark: { bg: '#0d1117', panel: '#161b22', border: '#30363d', ink: '#e6edf3', muted: '#9198a1', bar: '#6e7681', accent: '#ff6a00' },
};

// ---- drawing ----
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (x) => String(Math.round(x * 10) / 10);
const text = (x, y, s, attrs = '') => `<text x="${n(x)}" y="${n(y)}"${attrs ? ' ' + attrs : ''}>${esc(s)}</text>`;
/** Bar from the baseline: square at x0, 4px rounded data end. */
function bar(x0, y, w, h, r = 4) {
  const x1 = x0 + w;
  return `M${n(x0)} ${n(y)}H${n(x1 - r)}Q${n(x1)} ${n(y)} ${n(x1)} ${n(y + r)}V${n(y + h - r)}Q${n(x1)} ${n(y + h)} ${n(x1 - r)} ${n(y + h)}H${n(x0)}Z`;
}
/** "235 ms" → big number + smaller unit. */
function hero(x, y, value, c) {
  const m = value.match(/^([\d.]+)\s*(.*)$/);
  return `<text x="${x}" y="${y}" class="num" fill="${c.accent}" font-size="46" font-weight="700" letter-spacing="-1">${esc(m[1])}<tspan font-size="24" font-weight="600" letter-spacing="0" dx="${m[2] === '%' ? 1 : 4}">${esc(m[2])}</tspan></text>`;
}

function render(lang, theme) {
  const t = T[lang];
  const c = THEMES[theme];
  const W = 960, H = 540, P = 24, G = 16;
  const o = [];
  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(alt(lang))}">`);
  o.push(`<style>text{font-family:${t.font}}.num{font-variant-numeric:tabular-nums}</style>`);
  o.push(`<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="16" fill="${c.bg}" stroke="${c.border}"/>`);

  // header
  o.push(`<rect x="${P}" y="35" width="12" height="12" rx="2.5" fill="${c.accent}"/>`);
  o.push(text(P + 22, 48, t.title, `fill="${c.ink}" font-size="20" font-weight="700"`));
  o.push(text(W - P, 47, t.tagline, `fill="${c.muted}" font-size="13" text-anchor="end"`));

  // 4 headline cards
  const cardY = 70, cardH = 150, cardW = (W - 2 * P - 3 * G) / 4;
  t.cards.forEach((card, i) => {
    const x = P + i * (cardW + G);
    o.push(`<rect x="${n(x)}" y="${cardY}" width="${n(cardW)}" height="${cardH}" rx="12" fill="${c.panel}" stroke="${c.border}"/>`);
    o.push(text(x + 18, cardY + 30, card.label, `fill="${c.ink}" font-size="13" font-weight="600"`));
    o.push(hero(n(x + 16), cardY + 86, card.value, c));
    card.lines.forEach((line, j) => o.push(text(x + 18, cardY + 114 + j * 18, line, `fill="${c.muted}" font-size="12.5"`)));
  });

  // compute kernel bars
  const panelY = 236, panelH = 256;
  const chartW = 560;
  o.push(`<rect x="${P}" y="${panelY}" width="${chartW}" height="${panelH}" rx="12" fill="${c.panel}" stroke="${c.border}"/>`);
  o.push(text(P + 20, panelY + 30, t.chartTitle, `fill="${c.ink}" font-size="15" font-weight="700"`));
  o.push(text(P + 20, panelY + 50, t.chartSub, `fill="${c.muted}" font-size="12"`));
  const labelX = P + 20, x0 = P + 100, valueX = P + chartW - 20, plotW = valueX - 52 - x0, max = 125;
  const rowTop = panelY + 78, pitch = 21, barH = 13;
  const xAt = (p) => x0 + (p / max) * plotW;
  kernels.forEach((k, i) => {
    const cy = rowTop + i * pitch + pitch / 2;
    const over = Math.round(k.value) > 100;
    o.push(text(labelX, cy + 4.5, k.name, `fill="${c.ink}" font-size="12.5"`));
    o.push(`<path d="${bar(x0, cy - barH / 2, xAt(k.value) - x0, barH)}" fill="${over ? c.accent : c.bar}"/>`);
    o.push(text(valueX, cy + 4.5, pct(k.value), `class="num" fill="${c.ink}" font-size="12.5" font-weight="${over ? 700 : 400}" text-anchor="end"`));
  });
  const refX = n(xAt(100));
  o.push(`<line x1="${refX}" y1="${rowTop - 6}" x2="${refX}" y2="${rowTop + 8 * pitch + 2}" stroke="${c.accent}" stroke-width="1.5" stroke-dasharray="4 3"/>`);
  o.push(text(refX, rowTop - 11, t.native, `fill="${c.muted}" font-size="11.5" text-anchor="middle"`));
  o.push(`<line x1="${x0}" y1="${rowTop - 2}" x2="${x0}" y2="${rowTop + 8 * pitch + 2}" stroke="${c.border}"/>`);

  // side panel
  const sx = P + chartW + G, sw = W - P - sx;
  o.push(`<rect x="${sx}" y="${panelY}" width="${sw}" height="${panelH}" rx="12" fill="${c.panel}" stroke="${c.border}"/>`);
  let y = panelY + 30;
  t.side.forEach((sec, si) => {
    if (si) {
      y += 2;
      o.push(`<line x1="${sx + 20}" y1="${y - 18}" x2="${sx + sw - 20}" y2="${y - 18}" stroke="${c.border}"/>`);
      y += 14;
    }
    o.push(text(sx + 20, y, sec.title, `fill="${c.ink}" font-size="15" font-weight="700"`));
    y += 30;
    for (const row of sec.rows) {
      o.push(text(sx + 20, y, row.label, `fill="${c.ink}" font-size="13"`));
      o.push(text(sx + sw - 20, y, row.value, `class="num" fill="${c.ink}" font-size="15" font-weight="700" text-anchor="end"`));
      if (row.note) o.push(text(sx + 20, y + 16, row.note, `fill="${c.muted}" font-size="11.5"`));
      y += 28;
    }
  });

  // footer
  o.push(text(W / 2, H - 22, t.footer, `fill="${c.muted}" font-size="11.5" text-anchor="middle"`));
  o.push('</svg>');
  return o.join('\n') + '\n';
}

function alt(lang) {
  const list = kernels.map((k) => `${k.name} ${pct(k.value)}`).join(lang === 'zh' ? '、' : ', ');
  if (lang === 'zh') {
    return `h5box 性能（公开基准测评 run ${runId}，${date}，Chromium ${chromiumMajor} 对同机原生 Linux）：` +
      `计算速度为原生的 ${v.computePct}（8 个 C 计算核几何平均；Firefox ${v.firefoxPct}，ARM 跑机 ${v.armPct}）；` +
      `冷启动到命令行提示符 ${v.promptCold}（热 ${v.promptWarm}，最小 boot() ${v.bootCold}）；` +
      `完整桌面就绪 ${v.desktopCold}（热 ${v.desktopWarm}，再次打开 ${v.desktopWarmKiB} 字节重下）；` +
      `一条命令 ${v.exec}（热 box.exec 中位数，p90 ${v.execP90}）。各计算核相对原生：${list}。` +
      `AI 沙箱：检查点 ${v.snapshot}，回滚 ${v.restore}（改了 ${v.restoreFiles} 个文件），整盒克隆 ${v.clone}；` +
      `核心运行时 ${v.core}（brotli）；tsc 编译为原生的 ${v.tsc}（实验性 Node.js）。`;
  }
  return `h5box performance (public CI benchmark run ${runId}, ${date}, Chromium ${chromiumMajor} vs native Linux on the same machine): ` +
    `compute at ${v.computePct} of native speed (geomean of 8 C kernels; Firefox ${v.firefoxPct}, ARM runner ${v.armPct}); ` +
    `${v.promptCold} cold start to a shell prompt (warm ${v.promptWarm}, minimal boot() ${v.bootCold}); ` +
    `${v.desktopCold} to a full desktop (warm ${v.desktopWarm}, ${v.desktopWarmKiB} bytes re-downloaded on reopen); ` +
    `${v.exec} per command (warm box.exec median, p90 ${v.execP90}). Per kernel, % of native: ${list}. ` +
    `AI sandbox: checkpoint ${v.snapshot}, rollback ${v.restore} (${v.restoreFiles} files changed), whole-box clone ${v.clone}; ` +
    `core runtime ${v.core} brotli; tsc build at ${v.tsc} of native (experimental Node.js).`;
}

fs.mkdirSync(outDir, { recursive: true });
for (const lang of ['en', 'zh']) {
  for (const theme of ['light', 'dark']) fs.writeFileSync(path.join(outDir, `bench-${lang}-${theme}.svg`), render(lang, theme));
}
if (args.includes('--fields')) {
  console.log('| Shown | Run JSON | Field | Raw |\n| --- | --- | --- | --- |');
  for (const f of fields) console.log(`| ${f.shown} | ${runId}-${f.file}.json | \`${f.where}\` | ${f.raw} |`);
} else {
  console.log(`EN: ${alt('en')}\n\nZH: ${alt('zh')}`);
}
