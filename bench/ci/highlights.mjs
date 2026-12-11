// Highlight cards of the public benchmark (x86 Chromium main job), kept out of the paired categories:
//   - primitives: AI sandbox primitives native Linux has no counterpart of (snapshot create / restore after
//     changing 100 files, box.clone(), warm Worker-pool exec latency), measured through the public API in a page;
//   - parallel:   1 vs 4 concurrent processes (gzip, sha256sum) of the same job, h5box and same-host native,
//                 reported as speedup = 4 × T(1) / T(4); its rows come from the paired loop (suite.sh ci-parallel);
//   - footprint:  on-demand loading, from the build output (core runtime gzip) and this run's startup/desktop traffic.
// They go to the optional `highlights` field of the run JSON; readers must accept runs without it or any part.

import fs from 'node:fs';
import path from 'node:path';
import { gzipSync, brotliCompressSync, constants as zc } from 'node:zlib';
import { NOISE_IQR_PCT, quantile, round, summarizeSamples } from './stats.mjs';

export const PARALLEL_JOBS = 4;
export const PARALLEL_WORKLOADS = ['gzip', 'sha256'];
export const CORE_RUNTIME_FILES = ['h5box.js', 'kernel.worker.js', 'process.worker.js'];
export const SANDBOX_FILES = 100;
/** Snapshots taken (and dropped) per round, and edit → restore cycles per round on one snapshot: each round reports their median. */
export const SNAPSHOTS_PER_REP = 5;
export const RESTORES_PER_REP = 3;

const noisyOf = (s) => (s?.iqrOverMedianPct ?? 0) > NOISE_IQR_PCT;

async function withTimeout(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs in the runner page: one box, warmup + reps rounds of
 *   warm exec ×execs → snapshot S → (change every file → snapshot → drop) ×snapshots
 *   → (change every file → restore S → digest check) ×restores → drop S → clone → digest check in the clone.
 * Every snapshot timed comes after an edit of all the files, as an agent's checkpoint after a step would.
 */
async function sandboxRounds({ reps, warmup, files, execs, snapshots, restores, dir }) {
  const box = await window.__benchBoot({ rootfs: '/rootfs.h5img' });
  const sh = async (cmd) => {
    const r = await box.exec(['/bin/sh', '-c', cmd], { timeoutMs: 120000 });
    if (r.exitCode !== 0) throw new Error(`sh ${cmd}: exit ${r.exitCode}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const digestCmd = `cd ${dir} && ls | wc -l && md5sum f*.txt | md5sum`;
  await sh(`mkdir -p ${dir} && cd ${dir} && i=1; while [ $i -le ${files} ]; do seq $i $((i + 300)) >f$i.txt; i=$((i + 1)); done`);
  const base = await sh(digestCmd);
  const out = { create: [], createKernel: [], restore: [], restoreKernel: [], changed: [], clone: [], execMedian: [], execP90: [], restoredOk: true, cloneOk: true, failures: [] };
  const pct = (sorted, q) => {
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  try {
    for (let r = -warmup + 1; r <= reps; r++) {
      const keep = r > 0;
      // Warm Worker pool: a few execs first, then `execs` back-to-back /bin/true, each timed from the page.
      for (let i = 0; i < 5; i++) await box.exec(['/bin/true']);
      const lat = [];
      for (let i = 0; i < execs; i++) {
        const t = performance.now();
        const x = await box.exec(['/bin/true']);
        lat.push(performance.now() - t);
        if (x.exitCode !== 0) throw new Error(`/bin/true exit ${x.exitCode}`);
      }
      lat.sort((a, b) => a - b);

      const edit = (tag) => sh(`cd ${dir} && for f in f*.txt; do echo edited ${r} ${tag} >>"$f"; done`);
      const snap = await box.snapshot();
      const creates = [];
      const createsKernel = [];
      for (let i = 0; i < snapshots; i++) {
        await edit(`s${i}`);
        const t = performance.now();
        const s = await box.snapshot();
        creates.push(performance.now() - t);
        createsKernel.push(s.ms);
        await box.dropSnapshot(s.id);
      }
      const restoresMs = [];
      const restoresKernel = [];
      const changed = [];
      for (let i = 0; i < restores; i++) {
        await edit(`r${i}`);
        if ((await sh(digestCmd)) === base) throw new Error('changing the files left the digest unchanged');
        const t = performance.now();
        const res = await box.restoreSnapshot(snap.id);
        restoresMs.push(performance.now() - t);
        restoresKernel.push(res.ms);
        changed.push(res.changed);
        const after = await sh(digestCmd);
        if (after !== base) {
          out.restoredOk = false;
          out.failures.push(`round ${r}: restore ${i + 1} left ${JSON.stringify(after)}, expected ${JSON.stringify(base)}`);
        }
      }
      await box.dropSnapshot(snap.id);

      const t = performance.now();
      const clone = await box.clone();
      const cloneMs = performance.now() - t;
      try {
        const c = await clone.exec(['/bin/sh', '-c', digestCmd], { timeoutMs: 120000 });
        if (c.exitCode !== 0 || c.stdout.trim() !== base) {
          out.cloneOk = false;
          out.failures.push(`round ${r}: clone has ${JSON.stringify(c.stdout.trim())} (exit ${c.exitCode}), expected ${JSON.stringify(base)}`);
        }
      } finally {
        await clone.shutdown();
      }

      if (keep) {
        out.create.push(pct(creates.sort((a, b) => a - b), 0.5));
        out.createKernel.push(pct(createsKernel.sort((a, b) => a - b), 0.5));
        out.restore.push(pct(restoresMs.sort((a, b) => a - b), 0.5));
        out.restoreKernel.push(pct(restoresKernel.sort((a, b) => a - b), 0.5));
        out.changed.push(...changed);
        out.clone.push(cloneMs);
        out.execMedian.push(pct(lat, 0.5));
        out.execP90.push(pct(lat, 0.9));
      }
    }
  } finally {
    await box.shutdown();
  }
  return { ...out, base };
}

/** AI sandbox primitives (no native counterpart): one box in a fresh browser context. */
export async function measurePrimitives(browser, server, { reps, warmup, scale }) {
  const execs = scale === 'small' ? 20 : 50;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const pageErrors = [];
  try {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    await page.goto(`${server.origin}/__bench__/runner.html`);
    await page.waitForFunction(() => window.__benchRunnerReady === true, null, { timeout: 60_000 });
    const raw = await withTimeout(
      page.evaluate(sandboxRounds, {
        reps,
        warmup,
        files: SANDBOX_FILES,
        execs,
        snapshots: SNAPSHOTS_PER_REP,
        restores: RESTORES_PER_REP,
        dir: '/root/sandbox-bench',
      }),
      600_000,
      'sandbox primitives',
    );
    if (pageErrors.length) raw.failures.push(`page errors: ${pageErrors.join('; ')}`);
    const item = (id, samples, extra = {}) => {
      const h5box = summarizeSamples(samples, 3);
      return { id, h5box, noisy: noisyOf(h5box), ...extra };
    };
    const items = [
      item('snapshot-create', raw.create, { kernelMs: summarizeSamples(raw.createKernel, 3), perRep: SNAPSHOTS_PER_REP }),
      item('snapshot-restore', raw.restore, {
        kernelMs: summarizeSamples(raw.restoreKernel, 3),
        changed: round(quantile(raw.changed, 0.5), 0),
        files: SANDBOX_FILES,
        perRep: RESTORES_PER_REP,
        checkOk: raw.restoredOk,
      }),
      item('box-clone', raw.clone, { checkOk: raw.cloneOk }),
      item('exec-warm', raw.execMedian, { p90: summarizeSamples(raw.execP90, 3), execsPerRep: execs }),
    ];
    process.stderr.write(
      `primitives: snapshot ${items[0].h5box?.median} ms, restore ${items[1].h5box?.median} ms (${items[1].changed} changed), clone ${items[2].h5box?.median} ms, exec ${items[3].h5box?.median}/${items[3].p90?.median} ms (median/p90)\n`,
    );
    return { section: { hasNative: false, reps, warmup, files: SANDBOX_FILES, digest: raw.base, items }, problems: raw.failures.map((f) => `primitives ${f}`) };
  } finally {
    await ctx.close();
  }
}

/**
 * Takes the parallel/<workload>-<n> entries the paired loop built out of `benchmarks` (in place) and turns them
 * into speedups per side; samples of one round sit at the same index in both entries.
 */
export function takeParallel(benchmarks, { cpuCores }) {
  const picked = new Map();
  for (let i = benchmarks.length - 1; i >= 0; i--) {
    if (benchmarks[i].category === 'parallel') picked.set(benchmarks[i].name, benchmarks.splice(i, 1)[0]);
  }
  if (!picked.size) return null;
  const side = (one, many, key) => {
    const a = one?.[key]?.samples;
    const b = many?.[key]?.samples;
    if (!a?.length || !b?.length) return null;
    const n = Math.min(a.length, b.length);
    const speedups = [];
    for (let i = 0; i < n; i++) if (a[i] > 0 && b[i] > 0) speedups.push((PARALLEL_JOBS * a[i]) / b[i]);
    const speedup = summarizeSamples(speedups, 3);
    return { one: one[key], many: many[key], speedup };
  };
  const items = [];
  for (const w of PARALLEL_WORKLOADS) {
    const one = picked.get(`${w}-1`);
    const many = picked.get(`${w}-${PARALLEL_JOBS}`);
    if (!one || !many) continue;
    const h5box = side(one, many, 'h5box');
    const native = side(one, many, 'native');
    items.push({
      id: w,
      h5box,
      native,
      check: one.check,
      checkOk: one.checkOk && many.checkOk,
      noisy: one.noisy || many.noisy || noisyOf(h5box?.speedup) || noisyOf(native?.speedup),
    });
  }
  return { jobs: PARALLEL_JOBS, cpuCores, items };
}

/** On-demand loading: core runtime gzip size from dist/, and the traffic the startup/desktop rounds saw. */
export function measureFootprint({ distDir, benchmarks, rootfsPath, desktopPath }) {
  const core = [];
  for (const f of CORE_RUNTIME_FILES) {
    const p = path.join(distDir, f);
    if (!fs.existsSync(p)) return null;
    const buf = fs.readFileSync(p);
    core.push({
      file: f,
      bytes: buf.length,
      gzipBytes: gzipSync(buf, { level: 9 }).length,
      brotliBytes: brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length,
    });
  }
  const sum = (k) => core.reduce((s, c) => s + c[k], 0);
  const byId = Object.fromEntries(benchmarks.map((b) => [b.id, b]));
  const kib = (id) => byId[id]?.h5box?.transfer?.totalKiB ?? null;
  const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : null);
  return {
    coreRuntime: { files: core, bytes: sum('bytes'), gzipBytes: sum('gzipBytes'), brotliBytes: sum('brotliBytes') },
    bootColdKiB: kib('startup/boot-ready-cold'),
    bootWarmKiB: kib('startup/boot-ready-warm'),
    shellColdKiB: kib('startup/boot-shell-prompt-cold'),
    shellWarmKiB: kib('startup/boot-shell-prompt-warm'),
    desktopColdKiB: kib('desktop/desktop-splash-gone-cold'),
    desktopWarmKiB: kib('desktop/desktop-splash-gone-warm'),
    desktopWarmNotModified: byId['desktop/desktop-splash-gone-warm']?.h5box?.transfer?.notModified ?? null,
    rootfsImageBytes: size(rootfsPath),
    desktopImageBytes: size(desktopPath),
  };
}

const f1 = (v, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');
const fx = (v) => (typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(2)}×` : '—');
const mib = (b) => (typeof b === 'number' ? `${(b / 2 ** 20).toFixed(1)} MiB` : '—');

/** Markdown for the Job Summary, appended after the category tables. */
export function renderHighlightsMarkdown({ primitives = null, parallel = null, footprint = null }) {
  const lines = [];
  if (primitives) {
    lines.push('## AI Sandbox Primitives (no native counterpart)', '');
    lines.push('| Primitive | Median (ms) | P25–P75 (ms) | Kernel-side (ms) | Flag |');
    lines.push('| --- | ---: | ---: | ---: | --- |');
    for (const it of primitives.items) {
      const extra = it.id === 'exec-warm' ? ` · p90 ${f1(it.p90?.median, 2)}` : '';
      const flag = it.checkOk === false ? '❌ mismatch' : it.noisy ? '⚠️ noisy' : '✓';
      lines.push(`| \`${it.id}\` | ${f1(it.h5box?.median, 2)}${extra} | ${f1(it.h5box?.p25, 2)}–${f1(it.h5box?.p75, 2)} | ${f1(it.kernelMs?.median, 2)} | ${flag} |`);
    }
    lines.push('');
  }
  if (parallel?.items?.length) {
    lines.push(`## Multi-core Scaling (1 vs ${parallel.jobs} processes, ${parallel.cpuCores} vCPU)`, '');
    lines.push(`| Workload | h5box 1 / ${parallel.jobs} (ms) | h5box speedup | Native 1 / ${parallel.jobs} (ms) | Native speedup | Flag |`);
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const it of parallel.items) {
      const flag = it.checkOk === false ? '❌ mismatch' : it.noisy ? '⚠️ noisy' : '✓';
      lines.push(
        `| \`${it.id}\` | ${f1(it.h5box?.one?.median, 0)} / ${f1(it.h5box?.many?.median, 0)} | ${fx(it.h5box?.speedup?.median)} | ${f1(it.native?.one?.median, 0)} / ${f1(it.native?.many?.median, 0)} | ${fx(it.native?.speedup?.median)} | ${flag} |`,
      );
    }
    lines.push('');
  }
  if (footprint) {
    const c = footprint.coreRuntime;
    lines.push('## On-demand Loading Footprint', '');
    lines.push(`- **Core runtime** (${c.files.map((f) => `\`${f.file}\``).join(' + ')}): ${(c.bytes / 1024).toFixed(0)} KiB raw, **${(c.gzipBytes / 1024).toFixed(0)} KiB gzip**, ${(c.brotliBytes / 1024).toFixed(0)} KiB brotli`);
    lines.push(`- **Desktop cold start pulled** ${f1(footprint.desktopColdKiB)} KiB of a ${mib(footprint.desktopImageBytes)} desktop image · warm reload ${f1(footprint.desktopWarmKiB)} KiB`);
    lines.push(`- **Minimal boot cold** ${f1(footprint.bootColdKiB)} KiB (rootfs image ${mib(footprint.rootfsImageBytes)}) · warm reload ${f1(footprint.bootWarmKiB)} KiB`);
    lines.push('');
  }
  return lines.length ? `\n${lines.join('\n')}\n` : '';
}
