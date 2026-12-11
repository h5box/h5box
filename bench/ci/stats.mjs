// Statistical helpers, result aggregation, validation and Markdown Job Summary formatting.
// Pure standard library ESM so run-ci.mjs and publish.mjs share identical formulas.

import { ARM64_SHOWCASE_MAP, CATEGORIES, CATEGORY_MAP, WORKLOADS, WORKLOAD_MAP } from './workloads.mjs';

export const SCHEMA_VERSION = 1;
export const NOISE_IQR_PCT = 15;
export const STEAL_NOISY_PCT = 5;

/** Linearly interpolated quantile in [0, 1]. For N=5: q=0.25 -> s[1], q=0.5 -> s[2], q=0.75 -> s[3]. */
export function quantile(values, q) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0];
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

export function round(x, digits = 2) {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** Robust summary stats for a numeric sample array. */
export function summarizeSamples(samples, digits = 2) {
  const clean = samples.filter((x) => typeof x === 'number' && Number.isFinite(x));
  if (!clean.length) return null;
  const s = [...clean].sort((a, b) => a - b);
  const med = quantile(s, 0.5);
  const p25 = quantile(s, 0.25);
  const p75 = quantile(s, 0.75);
  const iqrOverMedianPct = med > 0 ? ((p75 - p25) / med) * 100 : 0;
  return {
    median: round(med, digits),
    p25: round(p25, digits),
    p75: round(p75, digits),
    min: round(s[0], digits),
    max: round(s[s.length - 1], digits),
    iqrOverMedianPct: round(iqrOverMedianPct, 2),
    iqrHalfPct: round(iqrOverMedianPct / 2, 2),
    samples: clean.map((v) => round(v, digits)),
  };
}

/** Geometric mean of strictly positive numbers. */
export function geomean(values) {
  const pos = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!pos.length) return null;
  const sumLog = pos.reduce((acc, v) => acc + Math.log(v), 0);
  return Math.exp(sumLog / pos.length);
}

/** Build one benchmark entry from raw per-rep observations. */
export function buildBenchmarkEntry({
  id,
  h5boxSamples,
  nativeSamples = null,
  pairOrder = null,
  check = '',
  checkOk = true,
  transferSamples = null,
  throughputMiB = null,
  cpuStealNoisy = false,
  noiseThresholdPct = NOISE_IQR_PCT,
  noteOverride = null,
  experimentalOverride = null,
}) {
  const meta = WORKLOAD_MAP[id] ?? ARM64_SHOWCASE_MAP[id] ?? {
    id,
    category: id.split('/')[0],
    name: id.split('/')[1] ?? id,
    label: id,
    command: '',
  };
  const cat = CATEGORY_MAP[meta.category];
  const hasNative = Array.isArray(nativeSamples) && nativeSamples.length > 0;
  const h5 = summarizeSamples(h5boxSamples, 2);
  if (!h5) return null;
  const tpMiB = throughputMiB ?? meta.throughputMiB ?? null;

  if (tpMiB && h5.median > 0) {
    h5.throughputMiBs = round(tpMiB / (h5.median / 1000), 1);
  }
  if (Array.isArray(transferSamples) && transferSamples.length) {
    const medOf = (fn, d = 1) => round(quantile(transferSamples.map(fn).filter(Number.isFinite), 0.5), d);
    h5.transfer = {
      totalKiB: medOf((t) => t.totalBytes / 1024, 1),
      requests: medOf((t) => t.requests, 0),
      h5imgKiB: medOf((t) => t.h5imgBytes / 1024, 1),
      h5imgRequests: medOf((t) => t.h5imgRequests, 0),
      notModified: medOf((t) => t.notModified ?? 0, 0),
    };
  }

  let nat = null;
  let paired = null;
  if (hasNative) {
    nat = summarizeSamples(nativeSamples, 2);
    if (nat && tpMiB && nat.median > 0) {
      nat.throughputMiBs = round(tpMiB / (nat.median / 1000), 1);
    }
    const n = Math.min(h5boxSamples.length, nativeSamples.length);
    const pcts = [];
    const slowdowns = [];
    for (let i = 0; i < n; i++) {
      const hv = h5boxSamples[i];
      const nv = nativeSamples[i];
      if (hv > 0 && nv > 0) {
        pcts.push((nv / hv) * 100);
        slowdowns.push(hv / nv);
      }
    }
    paired = {
      order: pairOrder ?? Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 'NH' : 'HN')),
      pctOfNative: summarizeSamples(pcts, 2),
      slowdown: summarizeSamples(slowdowns, 3),
    };
  }

  const noisy =
    Boolean(cpuStealNoisy) ||
    (h5.iqrOverMedianPct ?? 0) > noiseThresholdPct ||
    (nat ? (nat.iqrOverMedianPct ?? 0) > noiseThresholdPct : false) ||
    (paired?.pctOfNative ? (paired.pctOfNative.iqrOverMedianPct ?? 0) > noiseThresholdPct : false);

  const shortNative = nat && nat.median < 50 ? meta.shortNativeReason || 'native median < 50 ms on this host' : null;

  return {
    id: meta.id,
    category: meta.category,
    name: meta.name,
    label: meta.label,
    unit: 'ms',
    hasNative,
    experimental: experimentalOverride !== null ? Boolean(experimentalOverride) : Boolean(meta.experimental || cat?.experimental),
    note: noteOverride !== null ? noteOverride : meta.note || '',
    shortNativeReason: shortNative,
    command: meta.command || '',
    throughputMiB: tpMiB,
    check,
    checkOk: Boolean(checkOk),
    noisy,
    h5box: h5,
    native: nat,
    paired,
    ...workloadRevisionFields(meta),
  };
}

/** Optional fields that tell a re-measured workload (new amount of work, new id) apart from the one it replaces. */
function workloadRevisionFields(meta) {
  if (!meta.workloadVersion) return {};
  return { workloadVersion: meta.workloadVersion, supersedes: meta.supersedes ?? null };
}

/** Compute per-category geometric mean summaries and headline metrics. */
export function buildSummary(benchmarks) {
  const byCat = new Map();
  for (const b of benchmarks) {
    if (!byCat.has(b.category)) byCat.set(b.category, []);
    byCat.get(b.category).push(b);
  }
  const byId = Object.fromEntries(benchmarks.map((b) => [b.id, b]));
  const categories = {};

  for (const cat of CATEGORIES) {
    const items = byCat.get(cat.id);
    if (!items || !items.length) continue;
    if (cat.id === 'startup') {
      const readyCold = byId['startup/boot-ready-cold'];
      const readyWarm = byId['startup/boot-ready-warm'];
      const firstCold = byId['startup/boot-first-exec-cold'];
      const firstWarm = byId['startup/boot-first-exec-warm'];
      const promptCold = byId['startup/boot-shell-prompt-cold'];
      const promptWarm = byId['startup/boot-shell-prompt-warm'];
      categories.startup = {
        hasNative: false,
        itemCount: items.length,
        noisyCount: items.filter((i) => i.noisy).length,
        bootReadyColdMs: readyCold?.h5box.median ?? null,
        bootReadyWarmMs: readyWarm?.h5box.median ?? null,
        bootFirstExecColdMs: firstCold?.h5box.median ?? null,
        bootFirstExecWarmMs: firstWarm?.h5box.median ?? null,
        bootPromptColdMs: promptCold?.h5box.median ?? null,
        bootPromptWarmMs: promptWarm?.h5box.median ?? null,
        coldTransferKiB: promptCold?.h5box.transfer?.totalKiB ?? readyCold?.h5box.transfer?.totalKiB ?? null,
        warmTransferKiB: promptWarm?.h5box.transfer?.totalKiB ?? readyWarm?.h5box.transfer?.totalKiB ?? null,
      };
    } else if (cat.id === 'desktop') {
      const readyCold = byId['desktop/desktop-ready-cold'];
      const readyWarm = byId['desktop/desktop-ready-warm'];
      const goneCold = byId['desktop/desktop-splash-gone-cold'];
      const goneWarm = byId['desktop/desktop-splash-gone-warm'];
      categories.desktop = {
        hasNative: false,
        itemCount: items.length,
        noisyCount: items.filter((i) => i.noisy).length,
        desktopReadyColdMs: readyCold?.h5box.median ?? null,
        desktopReadyWarmMs: readyWarm?.h5box.median ?? null,
        splashGoneColdMs: goneCold?.h5box.median ?? null,
        splashGoneWarmMs: goneWarm?.h5box.median ?? null,
        coldTransferKiB: goneCold?.h5box.transfer?.totalKiB ?? readyCold?.h5box.transfer?.totalKiB ?? null,
        warmTransferKiB: goneWarm?.h5box.transfer?.totalKiB ?? readyWarm?.h5box.transfer?.totalKiB ?? null,
        coldH5imgRequests: goneCold?.h5box.transfer?.h5imgRequests ?? null,
        warmH5imgRequests: goneWarm?.h5box.transfer?.h5imgRequests ?? null,
      };
    } else {
      const pcts = items.map((i) => i.paired?.pctOfNative?.median).filter((v) => typeof v === 'number' && v > 0);
      const slows = items.map((i) => i.paired?.slowdown?.median).filter((v) => typeof v === 'number' && v > 0);
      categories[cat.id] = {
        hasNative: true,
        experimental: Boolean(cat.experimental),
        itemCount: items.length,
        noisyCount: items.filter((i) => i.noisy).length,
        geomeanPctOfNative: round(geomean(pcts), 1),
        geomeanSlowdown: round(geomean(slows), 2),
      };
    }
  }

  // Native reference score: sum of native kernel medians (helps spot Azure runner hardware changes).
  const kernelItems = byCat.get('kernels') ?? [];
  const nativeKernelsWallMs =
    kernelItems.length && kernelItems.every((b) => typeof b.native?.median === 'number')
      ? round(kernelItems.reduce((s, b) => s + b.native.median, 0), 1)
      : null;

  return { nativeKernelsWallMs, categories };
}

/**
 * Moves the ARM64 showcase entries (workloads.mjs ARM64_SHOWCASE) out of `benchmarks` in place, before
 * buildSummary(), and returns the run JSON's `showcase` section ({ ranked: false, items }), or null without any.
 */
export function takeShowcase(benchmarks) {
  const items = [];
  for (let i = 0; i < benchmarks.length; ) {
    if (Object.hasOwn(ARM64_SHOWCASE_MAP, benchmarks[i].id)) items.push(...benchmarks.splice(i, 1));
    else i++;
  }
  return items.length ? { ranked: false, items } : null;
}

/** Validate a run JSON object before writing or publishing. Returns list of error strings. */
export function validateRunData(data, { requireFull = false, expectedSha = null, expectedRunId = null } = {}) {
  const errs = [];
  if (!data || typeof data !== 'object') return ['run JSON is not an object'];
  if (data.schemaVersion !== SCHEMA_VERSION) errs.push(`unsupported schemaVersion: ${data.schemaVersion}`);
  if (!data.run || typeof data.run !== 'object') errs.push('missing run metadata');
  if (!data.env || typeof data.env !== 'object') errs.push('missing env metadata');
  if (!Array.isArray(data.benchmarks) || data.benchmarks.length === 0) errs.push('missing or empty benchmarks array');
  if (!Array.isArray(data.problems)) errs.push('missing problems array');
  else if (data.problems.length > 0) errs.push(`run has ${data.problems.length} problem(s): ${data.problems.slice(0, 3).join('; ')}`);

  if (data.run) {
    if (!data.run.id) errs.push('missing run.id');
    if (!data.run.browser) errs.push('missing run.browser');
    if (!data.run.commit || !/^[0-9a-f]{7,40}$/i.test(data.run.commit)) errs.push(`invalid run.commit: ${data.run.commit}`);
    if (!data.run.timestampUtc) errs.push('missing run.timestampUtc');
    if (requireFull && data.run.scale !== 'full') errs.push(`refusing to publish scale="${data.run.scale}" (requires "full")`);
    if (requireFull && data.run.h5boxOnly) errs.push('refusing to publish h5boxOnly run without native comparison');
    if (expectedSha && data.run.commit !== expectedSha) errs.push(`run.commit ${data.run.commit} !== expected ${expectedSha}`);
    if (expectedRunId && String(data.run.id) !== String(expectedRunId)) errs.push(`run.id ${data.run.id} !== expected ${expectedRunId}`);
  }
  if (data.env && !data.env.cpuModel) errs.push('missing env.cpuModel');
  if (data.memoryOrder !== undefined && data.memoryOrder !== null) {
    if (typeof data.memoryOrder.passed !== 'boolean' || !Array.isArray(data.memoryOrder.runs)) {
      errs.push('malformed memoryOrder section');
    }
  }
  // ARM64 lane extras (optional): the same-host Wasm column and the translator's steady-state MIPS.
  if (data.wasmKernels !== undefined && data.wasmKernels !== null) {
    if (!Array.isArray(data.wasmKernels.benchmarks) || data.wasmKernels.benchmarks.length === 0) errs.push('malformed wasmKernels section');
    else for (const b of data.wasmKernels.benchmarks) if (b.checkOk === false) errs.push(`checksum mismatch on wasm ${b.id}`);
  }
  if (data.translationMips !== undefined && data.translationMips !== null) {
    const items = data.translationMips.items;
    if (!Array.isArray(items) || items.length === 0 || items.some((it) => !(it?.mips?.median > 0) || !(it.insnsPerRun > 0))) {
      errs.push('malformed translationMips section');
    }
  }

  // ARM64 showcase (optional): only in its own section, never among the ranked benchmarks.
  if (data.showcase !== undefined && data.showcase !== null) {
    const items = data.showcase.items;
    if (data.run?.mode !== 'arm64') errs.push('showcase section outside an arm64 run');
    if (data.showcase.ranked !== false || !Array.isArray(items) || items.length === 0) errs.push('malformed showcase section');
    else {
      for (const b of items) {
        if (!Object.hasOwn(ARM64_SHOWCASE_MAP, b?.id) || typeof b.h5box?.median !== 'number') errs.push(`malformed showcase entry: ${b?.id}`);
        else if (b.checkOk === false) errs.push(`checksum mismatch on ${b.id}`);
      }
    }
  }

  if (Array.isArray(data.benchmarks)) {
    for (const b of data.benchmarks) {
      if (!b.id || !b.h5box || typeof b.h5box.median !== 'number') {
        errs.push(`malformed benchmark entry: ${b?.id}`);
        continue;
      }
      if (Object.hasOwn(ARM64_SHOWCASE_MAP, b.id)) errs.push(`showcase entry ${b.id} among the ranked benchmarks`);
      if (b.checkOk === false) errs.push(`checksum mismatch on ${b.id}`);
    }
  }
  return errs;
}

const fmtMs = (v) => (v === null || v === undefined ? '—' : v >= 100 ? v.toFixed(0) : v.toFixed(1));
const fmtPct = (v) => (v === null || v === undefined ? '—' : `${v.toFixed(1)}%`);
const fmtSlow = (v) => (v === null || v === undefined ? '—' : `${v.toFixed(2)}×`);

/** Render a concise, transparent Markdown summary for GitHub Actions Job Summary & logs. */
export function renderMarkdownSummary(data, { jsonSha256 = null, jsonFile = null } = {}) {
  const { run, env, summary, benchmarks, problems, skipped = [], memoryOrder = null } = data;
  const isArm64 = run.mode === 'arm64';
  const lines = [];
  lines.push(
    isArm64
      ? `# h5box Public Benchmark — ARM64 Translation, Experimental (${run.browser})`
      : `# h5box Public Benchmark (${run.browser})`,
  );
  lines.push('');
  lines.push(
    `- **Commit**: \`${run.commitShort}\` (\`${run.ref}\`${run.tag ? `, tag \`${run.tag}\`` : ''}) · **Trigger**: \`${run.trigger}\` · **Scale**: \`${run.scale}\`${run.h5boxOnly ? ' · **h5box-only**' : ''}`,
  );
  lines.push(`- **Timestamp (UTC)**: ${run.timestampUtc} · **Duration**: ${run.durationSec ?? '—'} s`);
  lines.push(`- **Runner / CPU**: ${env.cpuModel} (${env.cpuCores} vCPU, ${env.memGB} GiB RAM, ${env.os}, ${env.kernel}, CPU steal ${env.cpuStealPct ?? '—'}%${env.cpuStealNoisy ? ' ⚠️ noisy' : ''})`);
  lines.push(`- **Versions**: ${env.browserName} ${env.browserVersion || '—'} · Node host ${env.nodeHost} (V8 ${env.v8Version || '—'}) · Python native ${env.pythonNative || '—'} / box ${env.pythonBox || '—'} · zig ${env.zigVersion || '—'}`);
  if (env.appsTag) lines.push(`- **Program bundle**: \`${env.appsTag}\` (\`${env.appsAsset || ''}\`, sha256 \`${(env.appsSha256 || '').slice(0, 16)}…\`, nodeRebuilt=${Boolean(env.nodeRebuilt)})`);
  if (isArm64 && env.arm64CoreSha256) {
    lines.push(`- **ARM64 artifacts**: \`core.wasm\` sha256 \`${env.arm64CoreSha256.slice(0, 16)}…\` · \`prepare.sh\` sha256 \`${(env.a64PrepareSha256 || '').slice(0, 16)}…\``);
  }
  if (jsonSha256) lines.push(`- **Result JSON SHA-256**: \`${jsonSha256}\`${jsonFile ? ` (\`${jsonFile}\`)` : ''}`);
  if (summary.nativeKernelsWallMs !== null) lines.push(`- **Native reference score** (\`kernels\` wall): **${summary.nativeKernelsWallMs} ms**`);
  lines.push('');

  lines.push('## Category Summary');
  lines.push('');
  lines.push('| Category | Result | Details |');
  lines.push('| --- | --- | --- |');
  for (const cat of CATEGORIES) {
    const s = summary.categories[cat.id];
    if (!s) continue;
    if (cat.id === 'startup') {
      lines.push(`| ${cat.title} | boot ${fmtMs(s.bootReadyColdMs)} / ${fmtMs(s.bootReadyWarmMs)} ms | shell prompt ${fmtMs(s.bootPromptColdMs)} / ${fmtMs(s.bootPromptWarmMs)} ms (cold / warm) |`);
    } else if (cat.id === 'desktop') {
      lines.push(`| ${cat.title} | ready ${fmtMs(s.desktopReadyColdMs)} / ${fmtMs(s.desktopReadyWarmMs)} ms | splash gone ${fmtMs(s.splashGoneColdMs)} / ${fmtMs(s.splashGoneWarmMs)} ms, Range ${s.coldH5imgRequests ?? '—'}/${s.warmH5imgRequests ?? '—'} |`);
    } else {
      const exp = s.experimental ? ' (experimental)' : '';
      lines.push(`| ${cat.title}${exp} | **${fmtPct(s.geomeanPctOfNative)}** native (${fmtSlow(s.geomeanSlowdown)}) | geomean of ${s.itemCount} items${s.noisyCount ? `, ${s.noisyCount} noisy` : ''} |`);
    }
  }
  lines.push('');

  for (const cat of CATEGORIES) {
    const rows = benchmarks.filter((b) => b.category === cat.id);
    if (!rows.length) continue;
    lines.push(`## ${cat.title}`);
    lines.push('');
    if (!cat.hasNative) {
      lines.push('| Metric | Median (ms) | P25–P75 (ms) | Transfer | Flag |');
      lines.push('| --- | ---: | ---: | --- | --- |');
      for (const b of rows) {
        const t = b.h5box.transfer
          ? `${b.h5box.transfer.totalKiB} KiB · ${b.h5box.transfer.requests} req (${b.h5box.transfer.h5imgRequests} .h5img)`
          : '—';
        lines.push(`| \`${b.name}\` | ${fmtMs(b.h5box.median)} | ${fmtMs(b.h5box.p25)}–${fmtMs(b.h5box.p75)} | ${t} | ${b.noisy ? '⚠️ noisy' : 'ok'} |`);
      }
    } else {
      lines.push('| Workload | Native (ms) | h5box (ms, P25–P75) | % of Native | Slowdown | Check |');
      lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
      for (const b of rows) {
        const tp = b.throughputMiB && b.h5box.throughputMiBs ? ` (${b.h5box.throughputMiBs} MiB/s)` : '';
        const natTp = b.throughputMiB && b.native?.throughputMiBs ? ` (${b.native.throughputMiBs} MiB/s)` : '';
        const flag = !b.checkOk ? '❌ mismatch' : b.noisy ? '⚠️ noisy' : '✓';
        lines.push(
          `| \`${b.name}\` | ${fmtMs(b.native?.median)}${natTp} | ${fmtMs(b.h5box.median)} (${fmtMs(b.h5box.p25)}–${fmtMs(b.h5box.p75)})${tp} | ${fmtPct(b.paired?.pctOfNative?.median)} | ${fmtSlow(b.paired?.slowdown?.median)} | ${flag} |`,
        );
      }
    }
    lines.push('');
  }

  if (memoryOrder) {
    const t = memoryOrder.totals || {};
    lines.push('## Memory Ordering Verification (`smp order`)');
    lines.push('');
    lines.push(
      `- **Overall**: ${memoryOrder.passed ? '✅ PASS' : '❌ FAIL'} (${t.failedRounds ?? 0} / ${t.totalRounds ?? 0} failed rounds; forbidden counts: SB=${t.sb ?? 0}, SB+DMB=${t.sbDmb ?? 0}, MP=${t.mp ?? 0}, MP+DMB=${t.mpDmb ?? 0}, spin mismatches=${t.spinMismatches ?? 0})`,
    );
    lines.push('');
    lines.push('| Host / Engine | Rounds | SB | SB+DMB | MP | MP+DMB | Spin mismatches | Status |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
    for (const r of memoryOrder.runs || []) {
      const rt = r.totals || {};
      lines.push(
        `| ${r.host} (${r.engine}) | ${r.passedRounds}/${r.rounds} | ${rt.sb ?? 0} | ${rt.sbDmb ?? 0} | ${rt.mp ?? 0} | ${rt.mpDmb ?? 0} | ${rt.spinMismatches ?? 0} | ${r.passed ? '✅ pass' : '❌ fail'} |`,
      );
    }
    lines.push('');
  }

  if (skipped.length) {
    lines.push('## Skipped Workloads');
    lines.push('');
    for (const s of skipped) lines.push(`- \`${s.id}\`: ${s.reason}`);
    lines.push('');
  }

  if (problems.length) {
    lines.push('## Problems');
    lines.push('');
    for (const p of problems) lines.push(`- ${p.replace(/\n/g, ' ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

export { CATEGORIES, CATEGORY_MAP, WORKLOADS, WORKLOAD_MAP };
