// Zero-dependency ESM dashboard for h5box Public Benchmarks (gh-pages).
// Reads data/history.json and on-demand data/runs/<runId>-<browser>.json.

import { t, has, pick, dataText, getLang, setLang, applyStatic } from './i18n.js';

const CATEGORIES = [
  { id: 'startup', title: '1. 启动到 Shell', hasNative: false, desc: '浏览器内最小 boot() 就绪、首次 exec 与 dev.html 出提示符（冷/热）' },
  { id: 'desktop', title: '2. 桌面首屏', hasNative: false, desc: '完整桌面镜像（含全部应用与 23 个 Python 包）冷/热首屏与 Range 请求' },
  { id: 'kernels', title: '3. 纯计算核（Wasm / WASI）', hasNative: true, desc: 'bench/c/kernels.c 同源码同版 zig cc 编译对比' },
  { id: 'tools', title: '4. 常见 CLI 命令与 Git', hasNative: true, desc: '压缩、排序、gawk、sed、grep 与 400 文件 Git 工作流' },
  { id: 'kernel', title: '5. 内核路径：进程、I/O 与管道', hasNative: true, desc: '起进程、fork、256 MiB 管道/读写、小文件与单字节读（原生走 /dev/shm tmpfs）' },
  { id: 'python', title: '6. Python 3.14', hasNative: true, desc: '同版 CPython 3.14.10 启动与纯标准库 7 项基准' },
  { id: 'nodejs', title: '7. Node.js 与前端/TS 编译', hasNative: true, experimental: true, desc: '实验性 jsExecutables: true，运行在浏览器 JS 引擎而非 Wasm 沙箱内' },
];

const ARM64_CATEGORIES = [
  { id: 'kernels', title: '1. 纯计算核（静态 AArch64 ELF）', desc: 'bench/c/kernels.c 同版 zig cc 编为静态 aarch64-linux-musl ELF，双侧运行同一份二进制' },
  { id: 'tools', title: '2. 常见 CLI 命令（AArch64）', desc: 'Debian 13 arm64 钉 SHA 包（gzip/xz/zstd/sort/gawk/sed/grep，git-workflow-5x 跳过）' },
  { id: 'kernel', title: '3. 内核路径：进程、I/O 与管道（AArch64）', desc: 'Debian 13 arm64 bash + coreutils（原生临时目录走 /dev/shm tmpfs）' },
  { id: 'python', title: '4. Python 3.14（AArch64）', desc: '同版 CPython 3.14 aarch64-gnu 启动与纯标准库 7 项基准' },
];

const CPU_SHAPES = ['circle', 'square', 'diamond', 'triangle'];
const CPU_COLORS = ['#58a6ff', '#3fb950', '#c084fc', '#2dd4bf', '#f472b6'];

const state = {
  history: null,
  browser: 'chromium',
  runId: null,
  runDataCache: new Map(),
  chartSeries: 'cat:kernels',
  chartMode: 'pct', // 'pct' | 'ms'
  catFilter: 'all',
  expanded: new Set(),
};

const $ = (id) => document.getElementById(id);

// Workload revisions: a workload whose amount of work changed gets a new id, so its own history line starts fresh;
// history.json carries workloadRevisions (old id -> { to }, to = null when retired) so old runs still explain
// themselves, and a category line breaks wherever the set of items it averages changes.
const REVISION_TEXT = {
  replaced: (to) => ({
    zh: `旧口径：工作量已加大并改为 ${to}，新旧数字不可比，历史曲线不相连`,
    en: `Old definition: the workload was enlarged as ${to}; the numbers are not comparable and their history lines do not join`,
  }),
  retired: { zh: '已下线：不再测量，仅保留历史数据', en: 'Retired: no longer measured, kept for history only' },
  supersedes: (from, v) => ({
    zh: `新口径 v${v}：取代 ${from}（工作量加大），历史曲线从本口径起重新计`,
    en: `Definition v${v}: replaces ${from} with more work; its history line starts here`,
  }),
  oldPill: { zh: '旧口径', en: 'old' },
  retiredPill: { zh: '已下线', en: 'retired' },
  newPill: (v) => ({ zh: `v${v}`, en: `v${v}` }),
  catalogBreak: { zh: '项目集变更', en: 'item set changed' },
};

function workloadRevision(b) {
  if (b.supersedes) return { note: REVISION_TEXT.supersedes(b.supersedes, b.workloadVersion ?? 2), pill: REVISION_TEXT.newPill(b.workloadVersion ?? 2), cls: 'ok' };
  const rev = state.history?.workloadRevisions?.[b.id];
  if (!rev) return null;
  return rev.to
    ? { note: REVISION_TEXT.replaced(rev.to), pill: REVISION_TEXT.oldPill, cls: 'exp' }
    : { note: REVISION_TEXT.retired, pill: REVISION_TEXT.retiredPill, cls: 'exp' };
}

function revisionPill(b) {
  const r = workloadRevision(b);
  return r ? ` <span class="pill ${r.cls}" title="${esc(pick(r.note))}">${esc(pick(r.pill))}</span>` : '';
}

/** Which items a history point averages: a category point is only joined to neighbours over the same item set. */
function seriesSegment(metrics, key, isCat) {
  if (!isCat) return '';
  return Object.keys(metrics || {}).filter((id) => id.startsWith(`${key}/`)).sort().join(',');
}

/** A dashed marker between two history points whose item sets differ (the line is not drawn across it). */
function renderSegmentBreaks(pts, xOf, yTop, yBottom) {
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    if (pts[i].seg === pts[i - 1].seg) continue;
    const x = ((xOf(i - 1) + xOf(i)) / 2).toFixed(1);
    out.push(`<line x1="${x}" y1="${yTop}" x2="${x}" y2="${yBottom}" stroke="var(--muted)" stroke-opacity="0.6" stroke-dasharray="2 4" />`);
    out.push(`<text x="${x}" y="${yTop + 10}" text-anchor="middle" fill="var(--muted)" font-size="10.5">${esc(pick(REVISION_TEXT.catalogBreak))}</text>`);
  }
  return out;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMs(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v >= 100 ? `${Math.round(v)}` : v.toFixed(1);
}

function fmtPct(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(1)}%`;
}

function fmtSlow(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(2)}×`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  return iso.slice(0, 16).replace('T', ' ') + ' UTC';
}

function shortCpu(model) {
  if (!model) return t('cpu.unknown');
  return model.replace(/\(R\)|\(TM\)|Processor|CPU/g, '').replace(/\s+/g, ' ').trim();
}

function initTheme() {
  const saved = localStorage.getItem('h5box-bench-theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
  }
  $('theme-toggle').addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('h5box-bench-theme', next);
  });
}

function showBanner(msg, isError = false) {
  const el = $('status-banner');
  if (!msg) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.className = isError ? 'banner error' : 'banner';
  el.innerHTML = msg;
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return await res.json();
}

async function loadRunData(file) {
  if (!file) return null;
  if (state.runDataCache.has(file)) return state.runDataCache.get(file);
  const data = await fetchJson(file);
  state.runDataCache.set(file, data);
  return data;
}

function getEntriesForBrowser(browser) {
  return (state.history?.entries ?? []).filter((e) => e.browsers?.[browser]?.status === 'ok');
}

function populateSelectors() {
  const h = state.history;
  const browsers = h.availableBrowsers?.length ? h.availableBrowsers : ['chromium'];
  if (!browsers.includes(state.browser)) state.browser = browsers[0];

  const brSel = $('browser-select');
  brSel.innerHTML = browsers
    .map((b) => `<option value="${esc(b)}"${b === state.browser ? ' selected' : ''}>${esc(b === 'chromium' ? 'Chromium' : b === 'firefox' ? 'Firefox' : b)}</option>`)
    .join('');

  const entries = getEntriesForBrowser(state.browser);
  if (!state.runId || !entries.some((e) => e.runId === state.runId)) {
    state.runId = entries.at(-1)?.runId ?? null;
  }

  const runSel = $('run-select');
  runSel.innerHTML = [...entries]
    .reverse()
    .map((e) => {
      const label = `${e.timestampUtc.slice(0, 10)} · ${e.tag || e.commitShort} (${e.trigger})${e.browsers[state.browser]?.noisy ? ' ⚠' : ''}`;
      return `<option value="${esc(e.runId)}"${e.runId === state.runId ? ' selected' : ''}>${esc(label)}</option>`;
    })
    .join('');

  const catSel = $('category-filter');
  catSel.innerHTML =
    `<option value="all">${esc(t('table.allCats'))}</option>` +
    CATEGORIES.map((c) => `<option value="${esc(c.id)}"${c.id === state.catFilter ? ' selected' : ''}>${esc(dataText(c.title))}</option>`).join('');
}

function populateChartSeriesSelector(runData) {
  const sel = $('chart-series');
  const opts = [];
  opts.push(`<optgroup label="${esc(t('series.catGroup'))}">`);
  for (const c of CATEGORIES.filter((x) => x.hasNative)) {
    if (runData?.summary?.categories?.[c.id]) {
      opts.push(`<option value="cat:${c.id}">${esc(t('series.catOpt', { title: dataText(c.title) }))}</option>`);
    }
  }
  opts.push('</optgroup>');
  opts.push(`<optgroup label="${esc(t('series.startGroup'))}">`);
  if (runData?.summary?.categories?.startup) {
    opts.push(`<option value="metric:startup/boot-ready-cold">${esc(t('series.cold', { name: 'boot-ready' }))}</option>`);
    opts.push(`<option value="metric:startup/boot-shell-prompt-cold">${esc(t('series.cold', { name: 'boot-shell-prompt' }))}</option>`);
  }
  if (runData?.summary?.categories?.desktop) {
    opts.push(`<option value="metric:desktop/desktop-ready-cold">${esc(t('series.cold', { name: 'desktop-ready' }))}</option>`);
    opts.push(`<option value="metric:desktop/desktop-splash-gone-cold">${esc(t('series.cold', { name: 'desktop-splash-gone' }))}</option>`);
  }
  opts.push('</optgroup>');

  if (runData?.benchmarks?.length) {
    opts.push(`<optgroup label="${esc(t('series.itemGroup'))}">`);
    for (const b of runData.benchmarks) {
      if (b.category === 'startup' || b.category === 'desktop') continue;
      opts.push(`<option value="metric:${esc(b.id)}">${esc(b.category)} / ${esc(b.name)}</option>`);
    }
    opts.push('</optgroup>');
  }

  sel.innerHTML = opts.join('');
  if ([...sel.options].some((o) => o.value === state.chartSeries)) {
    sel.value = state.chartSeries;
  } else if (sel.options.length) {
    state.chartSeries = sel.options[0].value;
    sel.value = state.chartSeries;
  }
}

function renderKpis(runData, histEntry) {
  const cats = runData.summary.categories || {};
  const cards = [];
  const pushRatio = (id, title, exp = false) => {
    const s = cats[id];
    if (!s) return;
    cards.push(`
      <div class="kpi">
        <div class="kpi-label"><span>${esc(title)}</span>${exp ? `<span class="pill exp">${t('pill.exp')}</span>` : ''}</div>
        <div class="kpi-value">${fmtPct(s.geomeanPctOfNative)}</div>
        <div class="kpi-sub">${t('kpi.ratioSub', { slow: fmtSlow(s.geomeanSlowdown), n: s.itemCount })}</div>
      </div>
    `);
  };

  pushRatio('kernels', t('kpi.kernels'));
  pushRatio('tools', t('kpi.tools'));
  pushRatio('kernel', t('kpi.kernel'));
  pushRatio('python', 'Python 3.14');
  pushRatio('nodejs', 'Node.js / Vite / TS', true);

  if (cats.startup) {
    const st = cats.startup;
    cards.push(`
      <div class="kpi">
        <div class="kpi-label"><span>${t('kpi.startup')}</span></div>
        <div class="kpi-value">${fmtMs(st.bootPromptColdMs ?? st.bootReadyColdMs)} ms</div>
        <div class="kpi-sub">${t('kpi.startupSub', { cold: fmtMs(st.bootReadyColdMs), warm: fmtMs(st.bootReadyWarmMs), kib: st.coldTransferKiB ?? '—' })}</div>
      </div>
    `);
  }
  if (cats.desktop) {
    const dt = cats.desktop;
    cards.push(`
      <div class="kpi">
        <div class="kpi-label"><span>${t('kpi.desktop')}</span></div>
        <div class="kpi-value">${fmtMs(dt.desktopReadyColdMs)} ms</div>
        <div class="kpi-sub">${t('kpi.desktopSub', { cold: fmtMs(dt.splashGoneColdMs), warm: fmtMs(dt.splashGoneWarmMs), c: dt.coldH5imgRequests ?? '—', w: dt.warmH5imgRequests ?? '—' })}</div>
      </div>
    `);
  }

  $('kpi-grid').innerHTML = cards.join('');

  const { run, env, summary } = runData;
  const repo = state.history.repository || run.repository || 'h5box/h5box';
  const commitUrl = `https://github.com/${repo}/commit/${run.commit}`;
  const runLink = run.runUrl ? `<a href="${esc(run.runUrl)}" target="_blank" rel="noopener">#${esc(run.id)}</a>` : esc(run.id);
  const brMeta = histEntry?.browsers?.[state.browser];
  const sha = brMeta?.sha256 || '—';

  $('env-strip').innerHTML = [
    `<div class="env-item"><span class="k">${t('env.commit')}</span><span class="v"><a href="${esc(commitUrl)}" target="_blank" rel="noopener">${esc(run.commitShort)}</a>${run.tag ? ` <span class="pill rel">${esc(run.tag)}</span>` : ''} · ${esc(run.trigger)} · ${fmtDate(run.timestampUtc)}</span></div>`,
    `<div class="env-item"><span class="k">${t('env.ci')}</span><span class="v">${t('env.ciVal', { link: runLink, sec: run.durationSec ?? '—', scale: esc(run.scale) })}</span></div>`,
    `<div class="env-item"><span class="k">${t('env.runner')}</span><span class="v">${esc(shortCpu(env.cpuModel))} (${env.cpuCores} vCPU / ${env.memGB} GiB) · steal ${env.cpuStealPct ?? '—'}%${env.cpuStealNoisy ? ' ⚠' : ''}</span></div>`,
    `<div class="env-item"><span class="k">${t('env.nativeRef')}</span><span class="v">native kernels-wall = ${summary.nativeKernelsWallMs !== null ? `${summary.nativeKernelsWallMs} ms` : '—'} (${esc(env.os)})</span></div>`,
    `<div class="env-item"><span class="k">${t('env.versions')}</span><span class="v">${esc(env.browserName)} ${esc(env.browserVersion || '—')} · Node ${esc(env.nodeHost)} · Py ${esc(env.pythonNative || '—')} / ${esc(env.pythonBox || '—')}</span></div>`,
    `<div class="env-item"><span class="k">${t('env.apps')}</span><span class="v">${esc(env.appsTag || '—')} · JSON SHA-256 <code>${esc(sha.slice(0, 16))}…</code></span></div>`,
  ].join('');

  // Status banner if noisy, non-full scale, or another browser failed (Phase 4).
  const warnings = [];
  if (run.scale !== 'full') warnings.push(t('warn.smallScale', { scale: esc(run.scale) }));
  if (env.cpuStealNoisy) warnings.push(t('warn.steal', { pct: env.cpuStealPct }));
  const failedBrowsers = Object.entries(histEntry?.browsers || {}).filter(([, v]) => v?.status && v.status !== 'ok');
  for (const [br, info] of failedBrowsers) {
    warnings.push(t('warn.browserFailed', { br: esc(br), status: esc(info.status), log: info.runUrl ? ` — <a href="${esc(info.runUrl)}" target="_blank" rel="noopener">${t('link.viewLog')}</a>` : '' }));
  }
  if (histEntry?.arm64?.status && histEntry.arm64.status !== 'ok') {
    const a = histEntry.arm64;
    warnings.push(t('warn.armFailed', { status: esc(a.status), log: a.runUrl ? ` — <a href="${esc(a.runUrl)}" target="_blank" rel="noopener">${t('link.viewLog')}</a>` : '' }));
  }
  showBanner(warnings.join(' '));
}

function extractSeriesPoints(seriesKey, mode) {
  const entries = getEntriesForBrowser(state.browser);
  const isCat = seriesKey.startsWith('cat:');
  const key = seriesKey.slice(seriesKey.indexOf(':') + 1);
  const browserOnly = key.startsWith('startup/') || key.startsWith('desktop/');
  const effectiveMode = browserOnly ? 'ms' : mode;

  const pts = [];
  for (const e of entries) {
    const b = e.browsers[state.browser];
    if (!b) continue;
    let val = null, lo = null, hi = null, extra = '', noisy = Boolean(b.noisy);
    if (isCat) {
      const cs = b.summary?.categories?.[key];
      if (!cs) continue;
      if (effectiveMode === 'pct') {
        val = cs.geomeanPctOfNative;
        extra = cs.geomeanSlowdown ? `${cs.geomeanSlowdown.toFixed(2)}×` : '';
      } else {
        // Absolute ms for a category: sum of h5box medians in that category
        const items = Object.entries(b.metrics || {}).filter(([id]) => id.startsWith(`${key}/`));
        if (!items.length) continue;
        val = items.reduce((s, [, m]) => s + (m.h5boxMs || 0), 0);
        extra = t('chart.nativeSum', { ms: Math.round(items.reduce((s, [, m]) => s + (m.nativeMs || 0), 0)) });
      }
      noisy = Boolean(b.cpuStealNoisy) || (cs.noisyCount ?? 0) > 0;
    } else {
      const m = b.metrics?.[key];
      if (!m) continue;
      if (effectiveMode === 'pct' && m.pct != null) {
        val = m.pct;
        lo = m.p25Pct;
        hi = m.p75Pct;
        extra = `${fmtMs(m.h5boxMs)} ms vs ${fmtMs(m.nativeMs)} ms (${fmtSlow(m.slowdown)})`;
      } else {
        val = m.h5boxMs;
        lo = m.p25Ms;
        hi = m.p75Ms;
        extra = m.nativeMs != null ? t('chart.native', { ms: fmtMs(m.nativeMs), pct: fmtPct(m.pct) }) : m.transferKiB != null ? `${m.transferKiB} KiB` : '';
      }
      noisy = Boolean(m.noisy);
    }
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    pts.push({
      runId: e.runId,
      date: e.timestampUtc,
      tag: e.tag,
      trigger: e.trigger,
      commitShort: e.commitShort,
      runUrl: b.runUrl || e.runUrl,
      cpuModel: b.cpuModel || 'Unknown',
      steal: b.cpuStealPct,
      val,
      lo,
      hi,
      extra,
      noisy,
      seg: seriesSegment(b.metrics, key, isCat),
    });
  }
  return { pts, effectiveMode, browserOnly };
}

function renderPointShape(shape, x, y, r, fill, stroke, strokeW = 1.6) {
  if (shape === 'square') {
    return `<rect x="${(x - r).toFixed(1)}" y="${(y - r).toFixed(1)}" width="${(r * 2).toFixed(1)}" height="${(r * 2).toFixed(1)}" rx="1.5" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" />`;
  }
  if (shape === 'diamond') {
    const d = r * 1.25;
    return `<polygon points="${x},${y - d} ${x + d},${y} ${x},${y + d} ${x - d},${y}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" />`;
  }
  if (shape === 'triangle') {
    const d = r * 1.25;
    return `<polygon points="${x},${y - d} ${x + d},${y + d * 0.85} ${x - d},${y + d * 0.85}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" />`;
  }
  return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}" />`;
}

function renderChart() {
  const svg = $('trend-svg');
  const { pts, effectiveMode, browserOnly } = extractSeriesPoints(state.chartSeries, state.chartMode);
  $('mode-pct').disabled = browserOnly;
  $('mode-pct').classList.toggle('active', effectiveMode === 'pct');
  $('mode-ms').classList.toggle('active', effectiveMode === 'ms');

  const W = 920, H = 310;
  const pad = { top: 24, right: 32, bottom: 48, left: 66 };
  const plotW = W - pad.left - pad.right;
  const plotH = H - pad.top - pad.bottom;

  if (!pts.length) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--muted)" font-size="14">${esc(t('chart.empty'))}</text>`;
    $('chart-legend').innerHTML = '';
    return;
  }

  const cpus = [...new Set(pts.map((p) => p.cpuModel))];
  const cpuStyle = (cpu) => {
    const idx = cpus.indexOf(cpu);
    return {
      shape: CPU_SHAPES[idx % CPU_SHAPES.length],
      color: CPU_COLORS[idx % CPU_COLORS.length],
    };
  };

  const allVals = pts.flatMap((p) => [p.val, p.lo, p.hi].filter((v) => typeof v === 'number' && Number.isFinite(v)));
  const rawMax = Math.max(...allVals, effectiveMode === 'pct' ? 10 : 1);
  const rawMin = Math.min(...allVals);
  const yMin = effectiveMode === 'pct' ? 0 : Math.max(0, rawMin * 0.85);
  const yMax = effectiveMode === 'pct' ? Math.max(100, Math.ceil(rawMax / 10) * 10) : rawMax * 1.15;

  const xOf = (i) => (pts.length === 1 ? pad.left + plotW / 2 : pad.left + (i / (pts.length - 1)) * plotW);
  const yOf = (v) => pad.top + plotH - ((v - yMin) / Math.max(1e-6, yMax - yMin)) * plotH;

  const parts = [];
  // Horizontal grid + Y ticks
  const ticks = 5;
  for (let t = 0; t <= ticks; t++) {
    const v = yMin + ((yMax - yMin) * t) / ticks;
    const y = yOf(v);
    parts.push(`<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="var(--border)" stroke-dasharray="${t === 0 ? '' : '3 4'}" />`);
    const lbl = effectiveMode === 'pct' ? `${Math.round(v)}%` : `${v >= 100 ? Math.round(v) : v.toFixed(1)} ms`;
    parts.push(`<text x="${pad.left - 10}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="11" font-family="var(--mono)">${lbl}</text>`);
  }

  // 100% native reference line in pct mode
  if (effectiveMode === 'pct' && yMax >= 100) {
    const y100 = yOf(100);
    parts.push(`<line x1="${pad.left}" y1="${y100.toFixed(1)}" x2="${W - pad.right}" y2="${y100.toFixed(1)}" stroke="var(--green)" stroke-opacity="0.45" stroke-dasharray="6 4" />`);
    parts.push(`<text x="${W - pad.right}" y="${(y100 - 5).toFixed(1)}" text-anchor="end" fill="var(--green)" font-size="10.5" font-family="var(--mono)">${esc(t('chart.line100'))}</text>`);
  }

  // Polyline connecting runs
  if (pts.length > 1) {
    const d = pts.map((p, i) => `${i === 0 || p.seg !== pts[i - 1].seg ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(p.val).toFixed(1)}`).join(' ');
    parts.push(`<path d="${d}" fill="none" stroke="var(--blue)" stroke-width="2.2" stroke-opacity="0.85" />`);
  }
  parts.push(...renderSegmentBreaks(pts, xOf, pad.top, H - pad.bottom));

  // Points, IQR whiskers, release highlights & X labels
  const xStep = Math.max(1, Math.ceil(pts.length / 8));
  pts.forEach((p, i) => {
    const x = xOf(i);
    const y = yOf(p.val);
    const st = cpuStyle(p.cpuModel);

    if (typeof p.lo === 'number' && typeof p.hi === 'number') {
      const yLo = yOf(p.lo);
      const yHi = yOf(p.hi);
      parts.push(`<line x1="${x.toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="${st.color}" stroke-width="1.6" stroke-opacity="0.7" />`);
      parts.push(`<line x1="${(x - 4).toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${(x + 4).toFixed(1)}" y2="${yHi.toFixed(1)}" stroke="${st.color}" stroke-width="1.4" />`);
      parts.push(`<line x1="${(x - 4).toFixed(1)}" y1="${yLo.toFixed(1)}" x2="${(x + 4).toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="${st.color}" stroke-width="1.4" />`);
    }

    if (p.trigger === 'release') {
      parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10.5" fill="none" stroke="var(--accent)" stroke-width="2" />`);
      if (p.tag) {
        parts.push(`<text x="${x.toFixed(1)}" y="${(y - 14).toFixed(1)}" text-anchor="middle" fill="var(--accent)" font-size="10.5" font-weight="600" font-family="var(--mono)">${esc(p.tag)}</text>`);
      }
    }

    const fill = p.noisy ? 'var(--amber)' : st.color;
    const stroke = p.runId === state.runId ? '#ffffff' : 'var(--bg)';
    parts.push(`<g class="pt" data-idx="${i}" style="cursor:pointer">${renderPointShape(st.shape, x, y, 5.5, fill, stroke, p.runId === state.runId ? 2.4 : 1.5)}<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="14" fill="transparent" /></g>`);

    if (i % xStep === 0 || i === pts.length - 1) {
      const xl = p.tag || p.date.slice(5, 10);
      parts.push(`<text x="${x.toFixed(1)}" y="${H - 18}" text-anchor="middle" fill="var(--muted)" font-size="11" font-family="var(--mono)">${esc(xl)}</text>`);
    }
  });

  svg.innerHTML = parts.join('');

  // Interactive tooltip & click-to-select run
  const tip = $('chart-tooltip');
  const box = svg.parentElement;
  svg.querySelectorAll('.pt').forEach((g) => {
    const p = pts[Number(g.dataset.idx)];
    g.addEventListener('mouseenter', (ev) => {
      const valStr = effectiveMode === 'pct' ? fmtPct(p.val) : `${fmtMs(p.val)} ms`;
      const rangeStr = typeof p.lo === 'number' && typeof p.hi === 'number'
        ? (effectiveMode === 'pct' ? ` (P25–P75: ${fmtPct(p.lo)}–${fmtPct(p.hi)})` : ` (P25–P75: ${fmtMs(p.lo)}–${fmtMs(p.hi)} ms)`)
        : '';
      tip.innerHTML = [
        `<strong>${esc(p.tag || p.commitShort)}</strong> · ${esc(p.trigger)} · ${p.date.slice(0, 10)}`,
        `<div>${valStr}${rangeStr}${p.noisy ? ' <span class="pill noisy">noisy</span>' : ''}</div>`,
        p.extra ? `<div style="color:var(--muted)">${esc(p.extra)}</div>` : '',
        `<div style="color:var(--muted)">CPU: ${esc(shortCpu(p.cpuModel))}${p.steal != null ? ` (steal ${p.steal}%)` : ''}</div>`,
        `<div style="color:var(--blue);margin-top:3px">${t('chart.tipClick')}${p.runUrl ? t('chart.tipShift') : ''}</div>`,
      ].join('');
      tip.hidden = false;
      const rect = box.getBoundingClientRect();
      const left = Math.min(rect.width - 280, Math.max(8, ev.clientX - rect.left + 12));
      const top = Math.max(8, ev.clientY - rect.top - 76);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    });
    g.addEventListener('mouseleave', () => {
      tip.hidden = true;
    });
    g.addEventListener('click', (ev) => {
      if (ev.shiftKey && p.runUrl) {
        window.open(p.runUrl, '_blank', 'noopener');
        return;
      }
      state.runId = p.runId;
      $('run-select').value = p.runId;
      renderSelectedRun();
    });
  });

  // Legend
  const legendItems = cpus.map((cpu) => {
    const st = cpuStyle(cpu);
    return `<span class="legend-item"><svg width="14" height="14" viewBox="-8 -8 16 16">${renderPointShape(st.shape, 0, 0, 5, st.color, 'var(--bg)', 1)}</svg>${esc(shortCpu(cpu))}</span>`;
  });
  legendItems.push(`<span class="legend-item"><svg width="16" height="16" viewBox="-9 -9 18 18"><circle cx="0" cy="0" r="7" fill="none" stroke="var(--accent)" stroke-width="2"/></svg>${t('legend.release')}</span>`);
  legendItems.push(`<span class="legend-item"><svg width="14" height="14" viewBox="-8 -8 16 16"><circle cx="0" cy="0" r="5" fill="var(--amber)"/></svg>${t('legend.noisy')}</span>`);
  $('chart-legend').innerHTML = legendItems.join('');
}

function renderTables(runData) {
  const container = $('tables-container');
  const blocks = [];

  for (const cat of CATEGORIES) {
    if (state.catFilter !== 'all' && state.catFilter !== cat.id) continue;
    const rows = runData.benchmarks.filter((b) => b.category === cat.id);
    if (!rows.length) continue;
    const catSum = runData.summary.categories?.[cat.id];
    const sumBadge = cat.hasNative && catSum?.geomeanPctOfNative != null
      ? `<span class="pill ok">${t('table.geomean', { pct: fmtPct(catSum.geomeanPctOfNative), slow: fmtSlow(catSum.geomeanSlowdown) })}</span>`
      : '';

    let tableHtml = '';
    if (!cat.hasNative) {
      const body = rows.map((b) => renderBrowserRow(b)).join('');
      tableHtml = `
        <div class="table-scroll">
          <table class="bench-table">
            <thead>
              <tr>
                <th>${t('th.metric')}</th>
                <th class="num">${t('th.median')}</th>
                <th class="num">P25–P75 (ms)</th>
                <th class="num">Min–Max (ms)</th>
                <th>${t('th.transfer')}</th>
                <th>${t('th.status')}</th>
              </tr>
            </thead>
            <tbody>${body}</tbody>
          </table>
        </div>`;
    } else {
      const body = rows.map((b) => renderPairedRow(b)).join('');
      tableHtml = `
        <div class="table-scroll">
          <table class="bench-table">
            <thead>
              <tr>
                <th>${t('th.workload')}</th>
                <th class="num">${t('th.native')}</th>
                <th class="num">h5box (ms, P25–P75)</th>
                <th class="num">${t('th.pct')}</th>
                <th class="num">${t('th.slow')}</th>
                <th>${t('th.check')}</th>
              </tr>
            </thead>
            <tbody>${body}</tbody>
          </table>
        </div>`;
    }

    blocks.push(`
      <div class="cat-block">
        <div class="cat-header">
          <h3>${esc(dataText(cat.title))} ${cat.experimental ? `<span class="pill exp">${t('pill.exp')}</span>` : ''} ${sumBadge}</h3>
          <span class="cat-desc">${esc(dataText(cat.desc))}</span>
        </div>
        ${tableHtml}
      </div>
    `);
  }

  container.innerHTML = blocks.join('') || `<p class="muted">${t('table.empty')}</p>`;
  container.querySelectorAll('tr.row-main').forEach((tr) => {
    tr.addEventListener('click', () => {
      const id = tr.dataset.id;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderTables(runData);
    });
  });
}

function renderBrowserRow(b) {
  const open = state.expanded.has(b.id);
  const tr = b.h5box.transfer;
  const trText = tr ? `${tr.totalKiB} KiB · ${tr.requests} req · ${tr.h5imgRequests} .h5img` : '—';
  const flag = b.noisy ? '<span class="pill noisy">noisy</span>' : '<span class="pill ok">ok</span>';
  const main = `
    <tr class="row-main" data-id="${esc(b.id)}">
      <td><span class="w-name">${open ? '▾' : '▸'} ${esc(b.name)}</span><span class="w-label">${esc(dataText(b.label))}</span></td>
      <td class="num"><strong>${fmtMs(b.h5box.median)}</strong></td>
      <td class="num">${fmtMs(b.h5box.p25)}–${fmtMs(b.h5box.p75)}</td>
      <td class="num">${fmtMs(b.h5box.min)}–${fmtMs(b.h5box.max)}</td>
      <td><code>${esc(trText)}</code></td>
      <td>${flag}</td>
    </tr>`;
  if (!open) return main;
  return main + `
    <tr class="row-detail"><td colspan="6">
      <div class="detail-grid">
        <div><strong>${t('d.command')}:</strong> ${esc(dataText(b.command))}</div>
        <div><strong>${t('d.samples')}:</strong> [${b.h5box.samples.join(', ')}]</div>
        <div><strong>${t('d.iqr')}:</strong> ${b.h5box.iqrOverMedianPct}% (±${b.h5box.iqrHalfPct}%)</div>
        ${tr ? `<div><strong>${t('d.range')}:</strong> ${tr.h5imgKiB} KiB (${tr.h5imgRequests} req, ${tr.notModified}× 304)</div>` : ''}
      </div>
    </td></tr>`;
}

function renderPairedRow(b, { keyPrefix = '', extraCell = null } = {}) {
  const rowKey = `${keyPrefix}${b.id}`;
  const open = state.expanded.has(rowKey);
  const pct = b.paired?.pctOfNative?.median ?? null;
  const slow = b.paired?.slowdown?.median ?? null;
  const barW = pct !== null ? Math.min(100, Math.max(2, pct)) : 0;
  const barCls = pct >= 50 ? '' : pct >= 25 ? 'mid' : 'slow';
  const tpH5 = b.throughputMiB && b.h5box.throughputMiBs ? `<span class="iqr-sub">${b.h5box.throughputMiBs} MiB/s</span>` : '';
  const tpNat = b.throughputMiB && b.native?.throughputMiBs ? `<span class="iqr-sub">${b.native.throughputMiBs} MiB/s</span>` : '';
  const statusPill = !b.checkOk
    ? `<span class="pill bad">${t('status.mismatch')}</span>`
    : b.noisy
      ? '<span class="pill noisy">✓ noisy</span>'
      : `<span class="pill ok">✓ ${t('status.match')}</span>`;
  const faster = fasterNote(b, pct, keyPrefix);

  const main = `
    <tr class="row-main" data-id="${esc(rowKey)}">
      <td><span class="w-name">${open ? '▾' : '▸'} ${esc(b.name)}${revisionPill(b)}</span><span class="w-label">${esc(dataText(b.label))}</span>${faster ? `<span class="faster-tag" title="${esc(faster)}">${t('faster.tag')}</span>` : ''}</td>
      <td class="num">${fmtMs(b.native?.median)}${tpNat}</td>${extraCell ?? ''}
      <td class="num"><strong>${fmtMs(b.h5box.median)}</strong><span class="iqr-sub">${fmtMs(b.h5box.p25)}–${fmtMs(b.h5box.p75)} (±${b.h5box.iqrHalfPct}%)</span>${tpH5}</td>
      <td class="num">
        <span class="pct-cell">
          <span class="pct-bar-track"><span class="pct-bar-fill ${barCls}" style="width:${barW.toFixed(0)}%"></span></span>
          <strong>${fmtPct(pct)}</strong>
        </span>
      </td>
      <td class="num">${fmtSlow(slow)}</td>
      <td>${statusPill}</td>
    </tr>`;
  if (!open) return main;
  const notes = [...[b.note, b.shortNativeReason].filter(Boolean).map(dataText), pick(workloadRevision(b)?.note)]
    .filter(Boolean).join(getLang() === 'zh' ? '；' : '; ');
  return main + `
    <tr class="row-detail"><td colspan="${extraCell === null ? 6 : 7}">
      <div class="detail-grid">
        <div><strong>${t('d.command')}:</strong> ${esc(dataText(b.command))}</div>
        <div><strong>${t('d.check')}:</strong> ${esc(b.check || '—')}</div>
        <div><strong>${t('d.order')}:</strong> [${(b.paired?.order ?? []).join(', ')}]</div>
        <div><strong>${t('d.ratios')}:</strong> [${(b.paired?.pctOfNative?.samples ?? []).join(', ')}] (P25–P75: ${fmtPct(b.paired?.pctOfNative?.p25)}–${fmtPct(b.paired?.pctOfNative?.p75)})</div>
        <div><strong>${t('d.h5Raw')}:</strong> [${b.h5box.samples.join(', ')}] (min–max: ${b.h5box.min}–${b.h5box.max})</div>
        <div><strong>${t('d.nativeRaw')}:</strong> [${(b.native?.samples ?? []).join(', ')}] (min–max: ${b.native?.min ?? '—'}–${b.native?.max ?? '—'})</div>
      </div>
      ${notes ? `<div class="detail-note">${t('d.note', { text: esc(notes) })}</div>` : ''}
      ${faster ? `<div class="detail-note faster-note"><strong>${t('faster.tag')}</strong> ${esc(faster)}</div>` : ''}
    </td></tr>`;
}

function renderArm64Tables(armData, container) {
  const blocks = [];
  for (const cat of ARM64_CATEGORIES) {
    const rows = (armData.benchmarks || []).filter((b) => b.category === cat.id);
    if (!rows.length) continue;
    const catSum = armData.summary?.categories?.[cat.id];
    const sumBadge = catSum?.geomeanPctOfNative != null
      ? `<span class="pill ok">${t('table.geomean', { pct: fmtPct(catSum.geomeanPctOfNative), slow: fmtSlow(catSum.geomeanSlowdown) })}</span>`
      : '';
    const wasm = arm2WasmColumn(armData, cat.id);
    const body = rows.map((b) => renderPairedRow(b, { keyPrefix: 'arm64:', extraCell: wasm ? wasm.cell(b) : null })).join('');
    blocks.push(`
      <div class="cat-block">
        <div class="cat-header">
          <h3>${esc(dataText(cat.title))} ${sumBadge}${wasm ? ` ${wasm.badge}` : ''}</h3>
          <span class="cat-desc">${esc(dataText(cat.desc))}${wasm ? esc(wasm.desc) : ''}</span>
        </div>
        ${arm64Table(body, wasm ? wasm.head : '')}
      </div>
    `);
  }
  blocks.push(arm2ShowcaseHtml(armData));
  container.innerHTML = blocks.join('') || `<p class="muted">${t('arm.empty')}</p>`;
  container.querySelectorAll('tr.row-main').forEach((tr) => {
    tr.addEventListener('click', () => {
      const id = tr.dataset.id;
      if (state.expanded.has(id)) state.expanded.delete(id);
      else state.expanded.add(id);
      renderArm64Tables(armData, container);
    });
  });
}

function arm64Table(body, wasmHead = '') {
  return `
        <div class="table-scroll">
          <table class="bench-table">
            <thead>
              <tr>
                <th>${t('th.workload')}</th>
                <th class="num">${t('th.nativeArm')}</th>${wasmHead}
                <th class="num">h5box ARM64 (ms, P25–P75)</th>
                <th class="num">${t('th.pct')}</th>
                <th class="num">${t('th.slow')}</th>
                <th>${t('th.check')}</th>
              </tr>
            </thead>
            <tbody>${body}</tbody>
          </table>
        </div>`;
}

function renderMemoryOrderHtml(mo) {
  if (!mo) return '';
  const tot = mo.totals || {};
  const forbiddenSum = (tot.sb ?? 0) + (tot.sbDmb ?? 0) + (tot.mp ?? 0) + (tot.mpDmb ?? 0) + (tot.spinMismatches ?? 0);
  const pill = mo.passed
    ? `<span class="pill ok">${t('mo.passAll', { rounds: tot.totalRounds ?? 0 })}</span>`
    : `<span class="pill bad">${t('mo.failSome', { failed: tot.failedRounds ?? 0, rounds: tot.totalRounds ?? 0, forb: forbiddenSum })}</span>`;

  const rows = (mo.runs || [])
    .map((r) => {
      const rt = r.totals || {};
      const cell = (v) => `<td class="num${v > 0 ? ' bad-count' : ''}">${v ?? 0}</td>`;
      const hostLabel = r.host === 'node' ? t('mo.hostNode') : r.host === 'chromium' ? 'Chromium' : r.host;
      const engLabel = r.engine === 'interpreted' ? t('mo.interpreted') : r.engine === 'translated' ? t('mo.translated') : r.engine;
      return `
        <tr>
          <td><strong>${esc(hostLabel)}</strong> · ${esc(engLabel)}</td>
          <td class="num">${r.passedRounds}/${r.rounds}</td>
          ${cell(rt.sb)}
          ${cell(rt.sbDmb)}
          ${cell(rt.mp)}
          ${cell(rt.mpDmb)}
          ${cell(rt.spinMismatches)}
          <td class="num">${r.durationSec != null ? `${r.durationSec} s` : '—'}</td>
          <td>${r.passed ? `<span class="pill ok">${t('mo.pass')}</span>` : `<span class="pill bad">${t('mo.fail')}</span>`}</td>
        </tr>`;
    })
    .join('');

  const failures = (mo.runs || []).flatMap((r) =>
    (r.failures || []).map((f) => t('mo.failLine', { who: `${r.host}/${r.engine}`, round: f.round, msg: f.stdout || f.error || `exit=${f.exitCode}` })),
  );
  const failDisclosure = failures.length
    ? `<details class="notes-disclosure"><summary>${t('mo.failSummary', { n: failures.length })}</summary><ul>${failures.map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul></details>`
    : '';

  return `
    <div class="arm64-order-panel">
      <div class="arm64-order-head">
        <h3><span>${t('mo.title')}</span> ${pill}</h3>
        <span class="cat-desc">${t('mo.desc', { spin: mo.expectedSpin ?? 80000 })}</span>
      </div>
      <div class="table-scroll">
        <table class="arm64-order-table">
          <thead>
            <tr>
              <th>${t('mo.thHost')}</th>
              <th class="num">${t('mo.thRounds')}</th>
              <th class="num">${t('mo.thSb')}</th>
              <th class="num">${t('mo.thSbDmb')}</th>
              <th class="num">${t('mo.thMp')}</th>
              <th class="num">${t('mo.thMpDmb')}</th>
              <th class="num">${t('mo.thSpin')}</th>
              <th class="num">${t('mo.thTime')}</th>
              <th>${t('mo.thResult')}</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${failDisclosure}
    </div>
  `;
}

// ---- ARM64 lane: same-host Wasm column of the compute kernels, translation throughput (MIPS) ----
// Both sections are optional in an arm64 run JSON (wasmKernels, translationMips); runs without them render as before.

const ARM2_TEXT = {
  tagline: {
    zh: '同机三路对照：默认 Wasm 直跑接近原生，ARM64 动态翻译用于免重编运行现成 Linux 二进制',
    en: 'Three ways on one host: the default Wasm path runs close to native; ARM64 dynamic translation runs existing Linux binaries without recompiling',
  },
  wasmHead: { zh: 'h5box Wasm (ms)', en: 'h5box Wasm (ms)' },
  wasmDesc: {
    zh: '；Wasm 列为同一源码的 wasm32-wasi 版，在同一台 ARM 跑机的 Chromium 内运行，与原生交替配对',
    en: '; the Wasm column is the wasm32-wasi build of the same source, run in Chromium on the same ARM runner, paired with native',
  },
  wasmBadge: (pct, slow) => ({ zh: `Wasm 几何平均 ${pct} (${slow})`, en: `Wasm geomean ${pct} (${slow})` }),
  wasmOfNative: (pct) => ({ zh: `原生的 ${pct}`, en: `${pct} of native` }),
  wasmKpiTitle: { zh: 'h5box Wasm 计算核', en: 'h5box Wasm kernels' },
  wasmKpiSub: (slow, n) => ({ zh: `同机 ARM 原生占比 · ${slow}（${n} 项几何平均）`, en: `of native ARM on the same host · ${slow} (geomean of ${n})` }),
  mipsTitle: { zh: 'ARM64 翻译执行吞吐（稳态 MIPS）与弱内存序', en: 'ARM64 translation throughput (steady-state MIPS) and weak memory ordering' },
  mipsDesc: {
    zh: '同一台 ARM 跑机的 Chromium 内单线程反复运行 tests/programs/arm64 夹具至 exit(0)，预热到整轮不再编译后取样本中位数；指令数为翻译核心自身计数器，并与一轮纯解释运行核对一致',
    en: 'Each tests/programs/arm64 fixture runs to exit(0) again and again on one thread in Chromium on the same ARM runner; median of the samples taken once a whole run compiles nothing new. Instruction counts are the translator core’s own counter, checked against an interpreter-only run',
  },
  mipsSub: (p25, p75, insns, pct) => ({
    zh: `P25–P75 ${p25}–${p75} · 每轮 ${insns} 条 · 翻译执行 ${pct}`,
    en: `P25–P75 ${p25}–${p75} · ${insns} insns/run · ${pct} translated`,
  }),
  orderTitle: { zh: '弱内存序（smp order）', en: 'Weak memory ordering (smp order)' },
  orderSub: (forbidden) => ({
    zh: `轮通过 · 禁止结果 ${forbidden} · 真 ARM64 宿主（Node 解释/翻译 + Chromium 翻译）`,
    en: `rounds passed · ${forbidden} forbidden outcomes · real ARM64 host (Node interpreted/translated + Chromium translated)`,
  }),
  showcaseTitle: { zh: 'SHA 加密扩展展示：sha256sum', en: 'SHA crypto extension showcase: sha256sum' },
  showcasePill: { zh: '不计入排名', en: 'Not ranked' },
  showcaseDesc: {
    zh: '展示 SHA 加密扩展效果，不计入排名：同一份 Debian 13 arm64 sha256sum 哈希 256 MiB，由 OpenSSL 按 AT_HWCAP 选用 ARMv8 SHA2 指令（h5box 翻译器自 v0.11 上报 SHA1/SHA2），与同机原生交替配对；对照行设 OPENSSL_armcap=0x1，两侧都不用 SHA 指令。不进上方类别几何平均、KPI 卡片与 README 徽章。',
    en: 'Shows what the SHA crypto extension does; not ranked. The same Debian 13 arm64 sha256sum hashes 256 MiB, with OpenSSL picking the ARMv8 SHA2 instructions from AT_HWCAP (the h5box translator reports SHA1/SHA2 since v0.11), paired AB/BA with native on the same machine; the control row sets OPENSSL_armcap=0x1 so neither side uses the SHA instructions. Kept out of the category geometric means above, the KPI cards and the README badges.',
  },
  showcaseGain: (x) => ({ zh: `SHA 指令让 h5box 快 ${x}`, en: `SHA instructions make h5box ${x} faster` }),
};

/** The ARM64 showcase (run JSON `showcase`, never ranked) as a panel of its own under the category tables. */
function arm2ShowcaseHtml(armData) {
  const items = armData?.showcase?.items;
  if (!Array.isArray(items) || !items.length) return '';
  const h5 = (id) => items.find((b) => b.id === id)?.h5box?.median;
  const on = h5('showcase/sha256sum');
  const off = h5('showcase/sha256sum-noext');
  const gain = on > 0 && off > 0 ? ` <span class="pill ok">${esc(pick(ARM2_TEXT.showcaseGain(fmtSlow(off / on))))}</span>` : '';
  const body = items.map((b) => renderPairedRow(b, { keyPrefix: 'arm64:' })).join('');
  return `
      <div class="arm64-order-panel" id="arm64-showcase">
        <div class="arm64-order-head">
          <h3><span>${esc(pick(ARM2_TEXT.showcaseTitle))}</span> <span class="pill exp">${esc(pick(ARM2_TEXT.showcasePill))}</span>${gain}</h3>
          <span class="cat-desc">${esc(pick(ARM2_TEXT.showcaseDesc))}</span>
        </div>
        ${arm64Table(body)}
      </div>`;
}

/** The three-way tagline only stands above a run that has the same-host Wasm column. */
function arm2RenderTagline(armData = null) {
  const el = $('arm64-tagline');
  if (!el) return;
  const show = Boolean(armData?.wasmKernels?.benchmarks?.length);
  el.hidden = !show;
  el.textContent = show ? pick(ARM2_TEXT.tagline) : '';
}

/** The Wasm column of an ARM64 category table, or null (other categories, or a run without it). */
function arm2WasmColumn(armData, catId) {
  const wk = armData?.wasmKernels;
  if (catId !== 'kernels' || !wk || !Array.isArray(wk.benchmarks)) return null;
  const byId = new Map(wk.benchmarks.map((w) => [w.id, w]));
  const s = wk.summary || {};
  return {
    head: `<th class="num">${esc(pick(ARM2_TEXT.wasmHead))}</th>`,
    desc: pick(ARM2_TEXT.wasmDesc),
    badge: s.geomeanPctOfNative != null ? `<span class="pill ok">${esc(pick(ARM2_TEXT.wasmBadge(fmtPct(s.geomeanPctOfNative), fmtSlow(s.geomeanSlowdown))))}</span>` : '',
    cell: (b) => {
      const w = byId.get(b.id);
      if (!w) return '<td class="num">—</td>';
      const pct = w.paired?.pctOfNative?.median ?? null;
      const bad = w.checkOk === false ? ' <span class="pill bad">✗</span>' : '';
      return `<td class="num"><strong>${fmtMs(w.h5box?.median)}</strong>${bad}<span class="iqr-sub">${fmtMs(w.h5box?.p25)}–${fmtMs(w.h5box?.p75)}</span><span class="iqr-sub arm2-of-native">${esc(pick(ARM2_TEXT.wasmOfNative(fmtPct(pct))))}</span></td>`;
    },
  };
}

/** The Wasm kernels card of the ARM64 KPI row (none for a run without the column). */
function arm2WasmKpi(armData) {
  const s = armData?.wasmKernels?.summary;
  if (!s || s.geomeanPctOfNative == null) return [];
  return [`
    <div class="kpi">
      <div class="kpi-label"><span>${esc(pick(ARM2_TEXT.wasmKpiTitle))}</span><span class="pill ok">Wasm</span></div>
      <div class="kpi-value">${fmtPct(s.geomeanPctOfNative)}</div>
      <div class="kpi-sub">${esc(pick(ARM2_TEXT.wasmKpiSub(fmtSlow(s.geomeanSlowdown), s.itemCount ?? 0)))}</div>
    </div>`];
}

/** The MIPS cards with the memory-ordering card beside them; empty for a run without translationMips. */
function arm2ThroughputHtml(armData) {
  const tm = armData?.translationMips;
  if (!tm || !Array.isArray(tm.items) || !tm.items.length) return '';
  const num = (v) => (Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '—');
  const cards = tm.items.map((it) => `
    <div class="kpi">
      <div class="kpi-label"><span><code>${esc(it.name)}</code></span><span class="pill exp">MIPS</span></div>
      <div class="kpi-value">${num(it.mips?.median)}</div>
      <div class="kpi-sub">${esc(pick(ARM2_TEXT.mipsSub(num(it.mips?.p25), num(it.mips?.p75), num(it.insnsPerRun), fmtPct(it.translatedPct))))}</div>
    </div>`);
  const mo = armData.memoryOrder;
  if (mo) {
    const t = mo.totals || {};
    const total = t.totalRounds ?? 0;
    const forbidden = (t.sb ?? 0) + (t.sbDmb ?? 0) + (t.mp ?? 0) + (t.mpDmb ?? 0) + (t.spinMismatches ?? 0);
    cards.push(`
    <div class="kpi">
      <div class="kpi-label"><span>${esc(pick(ARM2_TEXT.orderTitle))}</span>${mo.passed ? '<span class="pill ok">PASS</span>' : '<span class="pill bad">FAIL</span>'}</div>
      <div class="kpi-value">${total - (t.failedRounds ?? 0)}/${total}</div>
      <div class="kpi-sub">${esc(pick(ARM2_TEXT.orderSub(forbidden)))}</div>
    </div>`);
  }
  return `
    <div class="arm64-order-panel arm2-mips-panel">
      <div class="arm64-order-head">
        <h3><span>${esc(pick(ARM2_TEXT.mipsTitle))}</span></h3>
        <span class="cat-desc">${esc(pick(ARM2_TEXT.mipsDesc))}</span>
      </div>
      <div class="kpi-grid arm2-mips-grid">${cards.join('')}</div>
    </div>`;
}

async function renderArm64Section(histEntry) {
  const statusPillEl = $('arm64-status-pill');
  const linksEl = $('arm64-links');
  const noticeEl = $('arm64-notice');
  const bodyEl = $('arm64-body');
  arm2RenderTagline();

  const h = state.history;
  const entries = h?.entries ?? [];
  let displayEntry = histEntry;
  let armMeta = histEntry?.arm64 ?? null;
  let noticeMsg = '';
  let noticeError = false;

  if (armMeta && armMeta.status !== 'ok') {
    noticeMsg = t('arm.noticeFailed', { run: esc(histEntry.runId), status: esc(armMeta.status), log: armMeta.runUrl ? ` — <a href="${esc(armMeta.runUrl)}" target="_blank" rel="noopener">${t('arm.viewActionsLog')}</a>` : '' });
    noticeError = true;
    statusPillEl.innerHTML = `<span class="pill bad">${t('arm.pillThis', { status: esc(armMeta.status) })}</span>`;
    const fallbackEntry = h?.latestArm64 ? entries.find((e) => e.runId === h.latestArm64 && e.arm64?.status === 'ok') : null;
    if (fallbackEntry) {
      displayEntry = fallbackEntry;
      armMeta = fallbackEntry.arm64;
      noticeMsg += t('arm.fallback', { run: esc(fallbackEntry.runId), commit: esc(fallbackEntry.commitShort) });
    } else {
      armMeta = null;
    }
  } else if (!armMeta) {
    const fallbackEntry = h?.latestArm64 ? entries.find((e) => e.runId === h.latestArm64 && e.arm64?.status === 'ok') : null;
    if (fallbackEntry) {
      displayEntry = fallbackEntry;
      armMeta = fallbackEntry.arm64;
      noticeMsg = t('arm.noArmInRun', { run: esc(histEntry.runId), latest: esc(fallbackEntry.runId), commit: esc(fallbackEntry.commitShort) });
    }
  }

  if (noticeMsg) {
    noticeEl.hidden = false;
    noticeEl.className = noticeError ? 'banner error' : 'banner';
    noticeEl.innerHTML = noticeMsg;
  } else {
    noticeEl.hidden = true;
  }

  if (!armMeta || !armMeta.file) {
    if (!noticeError) statusPillEl.innerHTML = `<span class="pill noisy">${t('arm.noData')}</span>`;
    linksEl.innerHTML = '';
    bodyEl.innerHTML = `<div class="arm64-empty">${t('arm.emptyBody')}</div>`;
    return;
  }

  try {
    const armData = await loadRunData(armMeta.file);
    const { run, env, summary, memoryOrder, skipped = [] } = armData;
    arm2RenderTagline(armData);
    const repo = h.repository || run.repository || 'h5box/h5box';
    const siteUrl = h.siteUrl || `${location.origin}${location.pathname.replace(/index\.html$/, '')}`;
    const baseName = armMeta.file.split('/').pop();
    const fullUrl = `${siteUrl.replace(/\/?$/, '/')}${armMeta.file}`;
    const wf = run.workflowRef || `${repo}/.github/workflows/bench.yml`;

    if (!noticeError) {
      statusPillEl.innerHTML = memoryOrder
        ? memoryOrder.passed
          ? `<span class="pill ok">${t('arm.moPass')}</span>`
          : `<span class="pill bad">${t('arm.moFail')}</span>`
        : '<span class="pill ok">ok</span>';
    }

    const links = [];
    links.push(`<a href="${esc(armMeta.file)}" target="_blank" rel="noopener">${t('link.armJson')}</a>`);
    if (armMeta.attestationUrl) links.push(`<a href="${esc(armMeta.attestationUrl)}" target="_blank" rel="noopener">GitHub Attestations</a>`);
    if (run.runUrl || armMeta.runUrl) links.push(`<a href="${esc(run.runUrl || armMeta.runUrl)}" target="_blank" rel="noopener">${t('link.actionsLog')}</a>`);
    linksEl.innerHTML = links.join('');

    const cats = summary?.categories || {};
    const kpiCards = [];
    const pushArmKpi = (id, title) => {
      const s = cats[id];
      if (!s) return;
      kpiCards.push(`
        <div class="kpi">
          <div class="kpi-label"><span>${esc(title)}</span><span class="pill exp">ARM64</span></div>
          <div class="kpi-value">${fmtPct(s.geomeanPctOfNative)}</div>
          <div class="kpi-sub">${t('arm.kpiSub', { slow: fmtSlow(s.geomeanSlowdown), n: s.itemCount })}</div>
        </div>
      `);
    };
    pushArmKpi('kernels', t('arm.kpiKernels'));
    kpiCards.push(...arm2WasmKpi(armData));
    pushArmKpi('tools', t('arm.kpiTools'));
    pushArmKpi('kernel', t('kpi.kernel'));
    pushArmKpi('python', 'Python 3.14');

    if (memoryOrder && !armData.translationMips) {
      const mt = memoryOrder.totals || {};
      const forb = (mt.sb ?? 0) + (mt.sbDmb ?? 0) + (mt.mp ?? 0) + (mt.mpDmb ?? 0) + (mt.spinMismatches ?? 0);
      kpiCards.push(`
        <div class="kpi">
          <div class="kpi-label"><span>${t('mo.kpi')}</span>${memoryOrder.passed ? '<span class="pill ok">PASS</span>' : '<span class="pill bad">FAIL</span>'}</div>
          <div class="kpi-value">${t('mo.kpiValue', { n: memoryOrder.passed ? 0 : forb })}</div>
          <div class="kpi-sub">${t('mo.kpiSub', { rounds: mt.totalRounds ?? 0, failed: mt.failedRounds ?? 0 })}</div>
        </div>
      `);
    }

    const commitUrl = `https://github.com/${repo}/commit/${run.commit}`;
    const runLink = run.runUrl ? `<a href="${esc(run.runUrl)}" target="_blank" rel="noopener">#${esc(run.id)}</a>` : esc(run.id);
    const envHtml = [
      `<div class="env-item"><span class="k">${t('env.commit')}</span><span class="v"><a href="${esc(commitUrl)}" target="_blank" rel="noopener">${esc(run.commitShort)}</a>${run.tag ? ` <span class="pill rel">${esc(run.tag)}</span>` : ''} · ${esc(run.trigger)} · ${fmtDate(run.timestampUtc)}</span></div>`,
      `<div class="env-item"><span class="k">${t('env.armRunner')}</span><span class="v">${esc(shortCpu(env.cpuModel))} (${env.cpuCores} vCPU / ${env.memGB} GiB · ${esc(env.arch || 'arm64')}) · steal ${env.cpuStealPct ?? '—'}%${env.cpuStealNoisy ? ' ⚠' : ''}</span></div>`,
      `<div class="env-item"><span class="k">${t('env.armNative')}</span><span class="v">native kernels-wall = ${summary.nativeKernelsWallMs !== null ? `${summary.nativeKernelsWallMs} ms` : '—'} (${esc(env.os)} · ${esc(env.kernel)})</span></div>`,
      `<div class="env-item"><span class="k">${t('env.armVersions')}</span><span class="v">${esc(env.browserName)} ${esc(env.browserVersion || '—')} · Node ${esc(env.nodeHost)} · Py ${esc(env.pythonNative || env.pythonBox || '—')} · zig ${esc(env.zigVersion || '—')}</span></div>`,
      `<div class="env-item"><span class="k">${t('env.armCi')}</span><span class="v">Run ${runLink} · ${run.durationSec ?? '—'} s · core.wasm <code>${esc((env.arm64CoreSha256 || '—').slice(0, 12))}</code></span></div>`,
      `<div class="env-item"><span class="k">${t('env.armJson')}</span><span class="v">SHA-256 <code>${esc((armMeta.sha256 || '—').slice(0, 16))}…</code> · prepare.sh <code>${esc((env.a64PrepareSha256 || '—').slice(0, 12))}</code></span></div>`,
    ].join('');

    const skippedHtml = skipped.length
      ? `<div class="arm64-skipped"><strong>${t('arm.skipped', { n: skipped.length })}</strong><ul>${skipped.map((s) => `<li><code>${esc(s.id)}</code>${getLang() === 'zh' ? '：' : ': '}${esc(dataText(s.reason))}</li>`).join('')}</ul></div>`
      : '';

    const armVerifyCmd = [
      `curl -fsSLO "${fullUrl}"`,
      `gh attestation verify "${baseName}" \\`,
      `  --repo "${repo}" \\`,
      `  --signer-workflow "${wf}"`,
    ].join('\n');

    bodyEl.innerHTML = `
      <div class="kpi-grid">${kpiCards.join('')}</div>
      <div class="env-strip">${envHtml}</div>
      ${arm2ThroughputHtml(armData)}
      ${renderMemoryOrderHtml(memoryOrder)}
      <div id="arm64-tables-container" class="arm64-subblock"></div>
      ${skippedHtml}
      <div class="arm64-verify-box">
        <div class="code-head">
          <h3>${t('arm.verifyTitle', { run: esc(displayEntry.runId) })}</h3>
          <button type="button" class="btn-copy" data-copy="arm64-verify-cmd">${t('btn.copy')}</button>
        </div>
        <pre><code id="arm64-verify-cmd"></code></pre>
      </div>
    `;
    $('arm64-verify-cmd').textContent = armVerifyCmd;
    renderArm64Tables(armData, $('arm64-tables-container'));
    bodyEl.querySelectorAll('.btn-copy').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const text = $(btn.dataset.copy)?.textContent || '';
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = t('btn.copied');
          setTimeout(() => (btn.textContent = orig), 1400);
        } catch {}
      });
    });
  } catch (err) {
    statusPillEl.innerHTML = `<span class="pill bad">${t('arm.loadFailedPill')}</span>`;
    bodyEl.innerHTML = `<div class="banner error">${t('arm.loadFailed', { file: esc(armMeta.file), msg: esc(err.message) })}</div>`;
  }
}

function renderVerify(runData, histEntry) {
  const repo = state.history.repository || runData.run.repository || 'h5box/h5box';
  const siteUrl = state.history.siteUrl || `${location.origin}${location.pathname.replace(/index\.html$/, '')}`;
  const br = histEntry?.browsers?.[state.browser];
  const file = br?.file || `data/runs/${runData.run.id}-${state.browser}.json`;
  const baseName = file.split('/').pop();
  const fullUrl = `${siteUrl.replace(/\/?$/, '/')}${file}`;
  const wf = runData.run.workflowRef || `${repo}/.github/workflows/bench.yml`;

  $('verify-cmd').textContent = [
    `curl -fsSLO "${fullUrl}"`,
    `gh attestation verify "${baseName}" \\`,
    `  --repo "${repo}" \\`,
    `  --signer-workflow "${wf}"`,
  ].join('\n');

  $('repro-cmd').textContent = [
    t('repro.fork'),
    t('repro.local'),
    `npm ci`,
    `node bench/ci/fetch-apps.mjs --verify-release-sums`,
    `BENCH_TARGETS="x86_64-linux-musl wasm32-wasi" bash bench/build.sh`,
    `npm run build`,
    `node tools/nodejs/fetch-fixtures.mjs vite standins`,
    `node bench/ci/run-ci.mjs --browser ${state.browser} --out run-local.json --summary-out summary.md`,
  ].join('\n');

  const links = [];
  links.push(`<a href="${esc(file)}" target="_blank" rel="noopener">${t('link.rawJson')}</a>`);
  if (br?.attestationUrl) links.push(`<a href="${esc(br.attestationUrl)}" target="_blank" rel="noopener">GitHub Attestations</a>`);
  if (runData.run.runUrl) links.push(`<a href="${esc(runData.run.runUrl)}" target="_blank" rel="noopener">${t('link.actionsLog')}</a>`);
  $('verify-links').innerHTML = links.join('');
}

// --- AI sandbox highlight cards (begin): run JSON `highlights` (bench/ci/highlights.mjs), all optional ---

const HL_TEXT = {
  title: { zh: 'AI 沙箱特色能力', en: 'AI sandbox highlights' },
  subtitle: {
    zh: '同一次 x86 Chromium 主榜运行里实测：原生 Linux 没有对应能力的沙箱原语、1 对 4 进程的多核加速比，以及按需加载的体量；数字全部来自本次运行或其构建产物。',
    en: 'Measured in the same x86 Chromium run: sandbox primitives native Linux has no counterpart of, 1 vs 4 process multi-core speedup, and how little on-demand loading pulls; every number comes from this run or its build output.',
  },
  primitives: { zh: 'AI 沙箱原语', en: 'AI sandbox primitives' },
  primitivesDesc: {
    zh: '单个 box 内经公开 API 计时（页面侧墙钟），每轮新快照、改文件、回滚并核对内容',
    en: 'Timed through the public API in one box (page-side wall clock); each round snapshots, edits, restores and checks the contents',
  },
  noNative: { zh: '原生 Linux 无对应能力', en: 'No native Linux counterpart' },
  parallel: { zh: '多核并行加速比', en: 'Multi-core speedup' },
  parallelDesc: {
    zh: '同一份工作单进程跑一次，再 4 个进程同时跑；加速比 = 4 × T(1) / T(4)，h5box 与同机原生各自计算（理想值 = 核数）',
    en: 'One copy of a job alone, then 4 copies at once; speedup = 4 × T(1) / T(4), for h5box and same-host native each (ideal = core count)',
  },
  footprint: { zh: '按需加载体量', en: 'On-demand loading footprint' },
  footprintDesc: {
    zh: '核心运行时由构建产物现算；冷/热启动流量为本次桌面首屏各轮服务器实发字节的中位数',
    en: 'Core runtime computed from the build output; cold/warm traffic is the median of bytes the server sent per desktop first-paint round',
  },
  median: { zh: '中位数', en: 'median' },
  kernelSide: { zh: '内核侧', en: 'kernel side' },
  restoreSub: { zh: (n) => `先改 ${n} 个文件再回滚`, en: (n) => `after changing ${n} files` },
  restoredOk: { zh: '内容已复原', en: 'contents restored' },
  cloneSub: { zh: '导出当前层并启动新 box', en: 'exports the current layer and boots a new box' },
  cloneOk: { zh: '克隆内容一致', en: 'clone contents match' },
  mismatch: { zh: '校验不符', en: 'check failed' },
  execSub: { zh: (n) => `Worker 池热复用后连续 ${n} 次 /bin/true`, en: (n) => `${n} back-to-back /bin/true on a warm Worker pool` },
  native: { zh: '原生', en: 'native' },
  procs: { zh: '1 / 4 进程', en: '1 / 4 processes' },
  vcpu: { zh: (n) => `跑机 ${n} vCPU`, en: (n) => `${n} vCPU runner` },
  coreRuntime: { zh: '核心运行时（gzip）', en: 'Core runtime (gzip)' },
  coreSub: { zh: (raw, br) => `原始 ${raw} · brotli ${br}`, en: (raw, br) => `raw ${raw} · brotli ${br}` },
  coldPull: { zh: '桌面冷启动实际拉取', en: 'Desktop cold start pulled' },
  coldSub: { zh: (p) => `仅为完整桌面镜像的 ${p}`, en: (p) => `only ${p} of the full desktop image` },
  fullImage: { zh: '完整桌面镜像', en: 'Full desktop image' },
  fullSub: { zh: '按需以 Range 请求分块读取', en: 'read in chunks on demand by Range requests' },
  warmReload: { zh: '热重载流量', en: 'Warm reload traffic' },
  warmSub: { zh: (r) => `全部命中缓存（${r} 个 304）`, en: (r) => `all served from cache (${r} × 304)` },
  ids: {
    'snapshot-create': { zh: '内存快照创建', en: 'Snapshot create' },
    'snapshot-restore': { zh: '快照回滚', en: 'Snapshot restore' },
    'box-clone': { zh: 'box 克隆', en: 'Box clone' },
    'exec-warm': { zh: '热池连续 exec', en: 'Warm-pool exec' },
    gzip: { zh: 'gzip 压缩+解压', en: 'gzip compress + decompress' },
    sha256: { zh: 'sha256sum 哈希', en: 'sha256sum hashing' },
  },
};

// Text of HL_TEXT[key] in the page language; a language's entry may be a function of the arguments.
const hlFn = (key, ...args) => {
  const v = pick(HL_TEXT[key]);
  return typeof v === 'function' ? v(...args) : v;
};

function hlSize(kib) {
  if (kib === null || kib === undefined || !Number.isFinite(kib)) return '—';
  if (kib >= 1024 * 1024) return `${(kib / 1024 / 1024).toFixed(2)} GiB`;
  if (kib >= 1024) return `${(kib / 1024).toFixed(kib >= 100 * 1024 ? 0 : 1)} MiB`;
  return `${kib.toFixed(kib >= 100 || Number.isInteger(kib) ? 0 : 1)} KiB`;
}

function hlMs(v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return v >= 100 ? `${Math.round(v)}` : v >= 10 ? v.toFixed(1) : v.toFixed(2);
}

function hlCard(label, value, sub, pill = '') {
  return `
    <div class="kpi hl-card">
      <div class="kpi-label"><span>${esc(label)}</span>${pill}</div>
      <div class="kpi-value">${value}</div>
      <div class="kpi-sub">${sub}</div>
    </div>`;
}

function hlBlock(title, desc, pills, cards) {
  if (!cards.length) return '';
  return `
    <div class="cat-block">
      <div class="cat-header">
        <h3>${esc(title)} ${pills}</h3>
        <span class="cat-desc">${esc(desc)}</span>
      </div>
      <div class="kpi-grid hl-grid">${cards.join('')}</div>
    </div>`;
}

/** Footprint of a run: its own section, else what older runs already carry (desktop traffic, image size). */
function hlFootprint(runData) {
  const own = runData.highlights?.footprint;
  if (own) return own;
  const dt = runData.summary?.categories?.desktop;
  if (!dt) return null;
  const warm = runData.benchmarks?.find((b) => b.id === 'desktop/desktop-splash-gone-warm')?.h5box?.transfer;
  return {
    coreRuntime: null,
    desktopColdKiB: dt.coldTransferKiB ?? null,
    desktopWarmKiB: dt.warmTransferKiB ?? null,
    desktopWarmNotModified: warm?.notModified ?? null,
    desktopImageBytes: runData.env?.desktopBytes ?? null,
  };
}

function renderHighlights(runData) {
  const section = $('highlights-section');
  if (!section) return;
  const hl = runData.highlights || {};
  const blocks = [];
  const okPill = (ok, text) => (ok === false ? `<span class="pill bad">${esc(hlFn('mismatch'))}</span>` : ok ? `<span class="pill ok">✓ ${esc(text)}</span>` : '');
  const noisyPill = (it) => (it?.noisy ? '<span class="pill noisy">noisy</span>' : '');

  const prim = hl.primitives;
  if (prim?.items?.length) {
    const cards = prim.items.map((it) => {
      const s = it.h5box || {};
      const range = `P25–P75 ${hlMs(s.p25)}–${hlMs(s.p75)} ms`;
      const kernel = it.kernelMs?.median != null ? ` · ${esc(hlFn('kernelSide'))} ${hlMs(it.kernelMs.median)} ms` : '';
      let sub = `${range}${kernel}`;
      let pill = noisyPill(it);
      if (it.id === 'snapshot-restore') {
        sub = `${esc(hlFn('restoreSub', it.files ?? prim.files))} · ${sub}`;
        pill = okPill(it.checkOk, hlFn('restoredOk')) + pill;
      } else if (it.id === 'box-clone') {
        sub = `${esc(hlFn('cloneSub'))} · ${sub}`;
        pill = okPill(it.checkOk, hlFn('cloneOk')) + pill;
      } else if (it.id === 'exec-warm') {
        sub = `${esc(hlFn('execSub', it.execsPerRep ?? 50))} · p90 ${hlMs(it.p90?.median)} ms · ${range}`;
      }
      return hlCard(pick(HL_TEXT.ids[it.id]) || it.id, `${hlMs(s.median)} ms`, sub, pill);
    });
    blocks.push(hlBlock(hlFn('primitives'), hlFn('primitivesDesc'), `<span class="pill exp">${esc(hlFn('noNative'))}</span>`, cards));
  }

  const par = hl.parallel;
  if (par?.items?.length) {
    const fx = (v) => (Number.isFinite(v) ? `${v.toFixed(2)}×` : '—');
    const cards = par.items.map((it) => {
      const h = it.h5box || {};
      const n = it.native || {};
      const value = `${fx(h.speedup?.median)} <span class="hl-vs">/ ${esc(hlFn('native'))} ${fx(n.speedup?.median)}</span>`;
      const sub = `${esc(hlFn('procs'))}: h5box ${fmtMs(h.one?.median)} / ${fmtMs(h.many?.median)} ms · ${esc(hlFn('native'))} ${fmtMs(n.one?.median)} / ${fmtMs(n.many?.median)} ms`;
      return hlCard(pick(HL_TEXT.ids[it.id]) || it.id, value, sub, okPill(it.checkOk, '') + noisyPill(it));
    });
    const cores = par.cpuCores ? `<span class="pill rel">${esc(hlFn('vcpu', par.cpuCores))}</span>` : '';
    blocks.push(hlBlock(hlFn('parallel'), hlFn('parallelDesc'), cores, cards));
  }

  const fp = hlFootprint(runData);
  if (fp) {
    const cards = [];
    const c = fp.coreRuntime;
    if (c?.gzipBytes) {
      const files = (c.files || []).map((f) => f.file).join(' + ');
      cards.push(hlCard(hlFn('coreRuntime'), hlSize(c.gzipBytes / 1024), `${esc(hlFn('coreSub', hlSize(c.bytes / 1024), hlSize(c.brotliBytes / 1024)))}<br><code>${esc(files)}</code>`));
    }
    const imageKiB = fp.desktopImageBytes ? fp.desktopImageBytes / 1024 : null;
    if (fp.desktopColdKiB != null) {
      const pct = imageKiB ? `${((fp.desktopColdKiB / imageKiB) * 100).toFixed(2)}%` : '—';
      cards.push(hlCard(hlFn('coldPull'), hlSize(fp.desktopColdKiB), esc(hlFn('coldSub', pct))));
    }
    if (imageKiB) cards.push(hlCard(hlFn('fullImage'), hlSize(imageKiB), esc(hlFn('fullSub'))));
    if (fp.desktopWarmKiB != null) {
      cards.push(hlCard(hlFn('warmReload'), hlSize(fp.desktopWarmKiB), esc(hlFn('warmSub', fp.desktopWarmNotModified ?? '—'))));
    }
    blocks.push(hlBlock(hlFn('footprint'), hlFn('footprintDesc'), '', cards));
  }

  const html = blocks.filter(Boolean).join('');
  section.hidden = !html;
  if (!html) return;
  $('highlights-title').textContent = hlFn('title');
  $('highlights-subtitle').textContent = hlFn('subtitle');
  $('highlights-body').innerHTML = html;
}

// --- AI sandbox highlight cards (end) ---

async function renderSelectedRun() {
  const entries = getEntriesForBrowser(state.browser);
  const histEntry = entries.find((e) => e.runId === state.runId) ?? entries.at(-1);
  if (!histEntry) {
    showBanner(t('err.noRuns'));
    return;
  }
  state.runId = histEntry.runId;
  const br = histEntry.browsers[state.browser];
  try {
    const runData = await loadRunData(br.file);
    populateChartSeriesSelector(runData);
    renderKpis(runData, histEntry);
    renderHighlights(runData);
    renderChart();
    renderTables(runData);
    renderVerify(runData, histEntry);
    await renderArm64Section(histEntry);
  } catch (err) {
    showBanner(t('err.loadRun', { msg: esc(err.message) }), true);
  }
}

function wireEvents() {
  $('browser-select').addEventListener('change', (e) => {
    state.browser = e.target.value;
    state.runId = null;
    populateSelectors();
    renderSelectedRun();
  });
  $('run-select').addEventListener('change', (e) => {
    state.runId = e.target.value;
    renderSelectedRun();
  });
  $('chart-series').addEventListener('change', (e) => {
    state.chartSeries = e.target.value;
    renderChart();
  });
  $('mode-pct').addEventListener('click', () => {
    state.chartMode = 'pct';
    renderChart();
  });
  $('mode-ms').addEventListener('click', () => {
    state.chartMode = 'ms';
    renderChart();
  });
  $('category-filter').addEventListener('change', (e) => {
    state.catFilter = e.target.value;
    renderSelectedRun();
  });
  document.querySelectorAll('.btn-copy').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = $(btn.dataset.copy)?.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = t('btn.copied');
        setTimeout(() => (btn.textContent = orig), 1400);
      } catch {}
    });
  });
}

// Rows steadily faster than native get a short explanation: faster.<prefix><id> from i18n.js when there is one,
// else faster.generic (ARM64 rows use the "arm64:" prefix, so the Wasm explanations never show there). Steadily
// means the paired P25 is above 100% too; a run without P25 needs a median above 102%.
function fasterNote(b, pct, keyPrefix = '') {
  const p25 = b.paired?.pctOfNative?.p25;
  if (!(Number.isFinite(p25) ? pct > 100 && p25 > 100 : pct > 102)) return '';
  const key = `faster.${keyPrefix}${b.id}`;
  return t(has(key) ? key : 'faster.generic');
}

function renderFooter() {
  if (!state.history) return;
  $('footer-meta').innerHTML = t('footer.meta', { date: fmtDate(state.history.updatedAt), n: state.history.entries.length });
}

// The address bar follows the page background, also when the theme button overrides the system theme.
function syncThemeColor() {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = bg;
}

function initLang() {
  applyStatic();
  syncThemeColor();
  $('theme-toggle').addEventListener('click', syncThemeColor);
  $('lang-toggle').addEventListener('click', () => {
    setLang(getLang() === 'zh' ? 'en' : 'zh');
    applyStatic();
    if (!state.history) return;
    renderFooter();
    populateSelectors();
    renderSelectedRun();
  });
}

async function boot() {
  initTheme();
  initLang();
  wireEvents();
  try {
    state.history = await fetchJson('data/history.json');
    const repo = state.history.repository || 'h5box/h5box';
    $('repo-link').href = `https://github.com/${repo}`;
    $('docs-link').href = `https://github.com/${repo}/blob/main/docs/bench-ci.md`;
    renderFooter();
    populateSelectors();
    await renderSelectedRun();
  } catch (err) {
    showBanner(t('err.history', { msg: esc(err.message) }), true);
  }
}

boot();
