// ARM64 lane, third column of the compute kernels: bench/c/kernels.c built for wasm32-wasi, run by h5box in
// Chromium the way the x86 board runs it (boot({ rootfs: '/rootfs.h5img' }), `kernels.wasm all`), on the same
// ubuntu-24.04-arm runner, paired AB/BA with fresh native runs of the aarch64 kernels there. Only this runner's
// numbers: nothing is taken from the x86 job.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { buildBenchmarkEntry, geomean, round } from './stats.mjs';
import { KERNEL_SUMS } from './workloads.mjs';

const BOX_PATH = '/tmp/kernels.wasm';

/**
 * Runs the Wasm kernels `warmup` + `reps` times in a box of its own, each formal round paired with the native
 * kernels (`nativeRunner`, absent with --h5box-only) in alternating order. `parse` reads a kernels output into rows
 * ({ name, ms, check }). Returns the samples by workload id and the problems met (a wrong checksum is one).
 */
export async function runArm64WasmKernels({ browser, server, kernelsWasm, nativeRunner, parse, reps, warmup, scale, timeoutMs = 600_000, log = () => {} }) {
  const bytes = [...fs.readFileSync(kernelsWasm)];
  const store = new Map();
  const problems = [];
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.goto(`${server.origin}/__bench__/runner.html`);
    await page.waitForFunction(() => window.__benchRunnerReady === true, null, { timeout: 60_000 });
    await page.evaluate(
      async ({ bytes, at }) => {
        window.__wasmKernelsBox = await window.__benchBoot({ rootfs: '/rootfs.h5img', jsExecutables: false });
        await window.__wasmKernelsBox.writeFile(at, new Uint8Array(bytes), { mode: 0o755 });
      },
      { bytes, at: BOX_PATH },
    );
    const runWasm = () =>
      page.evaluate(
        async ({ at, timeoutMs }) => {
          const t0 = performance.now();
          const res = await window.__wasmKernelsBox.exec([at, 'all'], { timeoutMs });
          return { wall: performance.now() - t0, status: res.exitCode, out: res.stdout, err: res.stderr };
        },
        { at: BOX_PATH, timeoutMs },
      );

    for (let rep = -warmup + 1; rep <= reps; rep++) {
      const order = nativeRunner ? (rep % 2 !== 0 ? 'NH' : 'HN') : 'H';
      const results = {};
      for (const side of order === 'H' ? ['h5box'] : order === 'NH' ? ['native', 'h5box'] : ['h5box', 'native']) {
        const r = side === 'native' ? nativeRunner.runPart('kernels', { scale }) : await runWasm();
        const { rows } = parse(r.out);
        log(`kernels-wasm ${rep > 0 ? `rep ${rep}/${reps} (${order})` : 'warmup'} ${side}: ${rows.length} rows, ${(r.wall / 1000).toFixed(1)}s`);
        if (r.status !== 0 || rows.length === 0) problems.push(`kernels-wasm ${side} rep ${rep}: exit ${r.status}, err=${String(r.err).slice(-300)}`);
        results[side] = new Map(rows.map((x) => [x.name, x]));
      }
      if (rep <= 0) continue;
      for (const [name, h] of results.h5box) {
        const id = `kernels/${name}`;
        const n = results.native?.get(name);
        if (nativeRunner && !n) {
          problems.push(`kernels-wasm ${id} rep ${rep}: missing native measurement`);
          continue;
        }
        if (!store.has(id)) store.set(id, { h5: [], nat: [], order: [], check: KERNEL_SUMS[name], checkOk: true });
        const slot = store.get(id);
        slot.h5.push(h.ms);
        if (n) slot.nat.push(n.ms);
        slot.order.push(order);
        for (const [side, row] of [['h5box', h], ['native', n]]) {
          if (row && row.check !== KERNEL_SUMS[name]) {
            slot.checkOk = false;
            problems.push(`kernels-wasm ${id} rep ${rep}: ${side} checksum ${row.check} !== expected ${KERNEL_SUMS[name]}`);
          }
        }
      }
    }
    await page.evaluate(() => window.__wasmKernelsBox.shutdown()).catch(() => {});
  } finally {
    await ctx.close();
  }
  return { store, problems, sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex'), bytes: bytes.length };
}

/** The result JSON's optional `wasmKernels` section: one entry per kernel as `benchmarks` has, and their geomean. */
export function buildWasmKernelsSection({ store, sha256, bytes }, { host, pairing, cpuStealNoisy, noiseThresholdPct }) {
  const benchmarks = [];
  for (const [id, s] of store) {
    const entry = buildBenchmarkEntry({
      id,
      h5boxSamples: s.h5,
      nativeSamples: s.nat.length ? s.nat : null,
      pairOrder: s.nat.length ? s.order : null,
      check: s.check,
      checkOk: s.checkOk,
      cpuStealNoisy,
      noiseThresholdPct,
      noteOverride: '',
      experimentalOverride: false,
    });
    if (entry) benchmarks.push({ ...entry, command: `${BOX_PATH} all` });
  }
  const pcts = benchmarks.map((b) => b.paired?.pctOfNative?.median).filter((v) => v > 0);
  const slows = benchmarks.map((b) => b.paired?.slowdown?.median).filter((v) => v > 0);
  return {
    host,
    pairing,
    binary: 'bench/out/kernels.wasm (wasm32-wasi)',
    binarySha256: sha256,
    binaryBytes: bytes,
    summary: {
      itemCount: benchmarks.length,
      noisyCount: benchmarks.filter((b) => b.noisy).length,
      geomeanPctOfNative: round(geomean(pcts), 1),
      geomeanSlowdown: round(geomean(slows), 2),
    },
    benchmarks,
  };
}

const fmt = (v, d = 1) => (typeof v === 'number' ? v.toFixed(d) : '—');

/** Job Summary lines for the ARM64 lane's optional sections (empty when the run has none). */
export function renderArm64ExtrasMarkdown({ wasmKernels = null, translationMips = null, showcase = null, benchmarks = [] }) {
  const lines = [];
  if (wasmKernels) {
    const arm = new Map(benchmarks.filter((b) => b.category === 'kernels').map((b) => [b.id, b]));
    const s = wasmKernels.summary;
    lines.push('## Compute Kernels: Same-Host Wasm Column', '');
    lines.push(`- **h5box Wasm** (\`kernels.wasm\`, ${wasmKernels.host}): **${fmt(s.geomeanPctOfNative)}%** of native ARM64 (${fmt(s.geomeanSlowdown, 2)}×), geomean of ${s.itemCount} items${s.noisyCount ? `, ${s.noisyCount} noisy` : ''}`, '');
    lines.push('| Kernel | Native ARM64 (ms) | h5box Wasm (ms) | Wasm % of Native | h5box ARM64 (ms) | Check |');
    lines.push('| --- | ---: | ---: | ---: | ---: | --- |');
    for (const b of wasmKernels.benchmarks) {
      lines.push(`| \`${b.name}\` | ${fmt(b.native?.median)} | ${fmt(b.h5box.median)} | ${fmt(b.paired?.pctOfNative?.median)}% | ${fmt(arm.get(b.id)?.h5box?.median)} | ${b.checkOk ? '✓' : '❌ mismatch'} |`);
    }
    lines.push('');
  }
  if (translationMips) {
    lines.push(`## ARM64 Translation Throughput (steady state, ${translationMips.host})`, '');
    lines.push('| Fixture | MIPS (median) | P25–P75 | Instructions / run | Runs | Translated |');
    lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const it of translationMips.items) {
      lines.push(`| \`${it.name}\` | **${fmt(it.mips?.median, 0)}** | ${fmt(it.mips?.p25, 0)}–${fmt(it.mips?.p75, 0)} | ${it.insnsPerRun} | ${it.runs} | ${fmt(it.translatedPct, 3)}% |`);
    }
    lines.push('', `- Counter: ${translationMips.counter}`, '');
  }
  if (showcase) {
    lines.push('## Showcase: SHA Crypto Extension (not ranked)', '');
    lines.push('| Workload | Native ARM64 (ms) | h5box ARM64 (ms) | % of Native | Check |');
    lines.push('| --- | ---: | ---: | ---: | --- |');
    for (const b of showcase.items) {
      const flag = !b.checkOk ? '❌ mismatch' : b.noisy ? '⚠️ noisy' : '✓';
      const pct = b.paired ? `${fmt(b.paired.pctOfNative?.median)}%` : '—';
      lines.push(`| \`${b.name}\` | ${fmt(b.native?.median)} | ${fmt(b.h5box.median)} | ${pct} | ${flag} |`);
    }
    lines.push('', '- Kept out of every category summary, geometric mean and badge.', '');
  }
  return lines.join('\n');
}
