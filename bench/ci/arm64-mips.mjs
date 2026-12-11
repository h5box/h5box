#!/usr/bin/env node
// ARM64 lane: steady-state throughput (MIPS) of the AArch64 translator on the compute, neon and float fixtures
// (tests/programs/arm64/bin), measured on the runner that runs the rest of the lane, in Chromium by
// run-ci.mjs --mode arm64 --arm64-mips, or in Node by this script alone. The instruction counts are the translator
// core's own counter (arm64-mips-harness.mjs); nothing is estimated.
//
// Standalone usage (Node host):
//   node bench/ci/arm64-mips.mjs [--programs compute,neon,float] [--out mips.json]

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { round, summarizeSamples } from './stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const HARNESS = path.join(HERE, 'arm64-mips-harness.mjs');
const FIXTURES = 'tests/programs/arm64/bin';

export const MIPS_PROGRAMS = ['compute', 'neon', 'float'];

const fixturePath = (name) => path.join(ROOT, FIXTURES, name);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** The harness as one classic script for a page: window.__h5boxMips.measureAll(...). */
async function bundleHarness() {
  const esbuild = await import('esbuild');
  const out = await esbuild.build({
    entryPoints: [HARNESS],
    bundle: true,
    format: 'iife',
    globalName: '__h5boxMips',
    platform: 'browser',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  });
  return out.outputFiles[0].text;
}

/** In a page of the bench server (cross-origin isolated, for the shared memory), with the core it serves from dist/. */
export async function runBrowserMips({ browser, server, programs = MIPS_PROGRAMS, options = {} }) {
  const script = await bundleHarness();
  const bytes = Object.fromEntries(programs.map((p) => [p, [...fs.readFileSync(fixturePath(p))]]));
  const ctx = await browser.newContext();
  try {
    const page = await ctx.newPage();
    await page.goto(`${server.origin}/__bench__/runner.html`);
    await page.waitForFunction(() => window.__benchRunnerReady === true, null, { timeout: 60_000 });
    await page.addScriptTag({ content: script });
    return await page.evaluate(
      async ({ bytes, options }) => {
        const res = await fetch('/__bench__/dist/arm64.core.wasm');
        if (!res.ok) throw new Error(`arm64.core.wasm: HTTP ${res.status}`);
        const core = await WebAssembly.compile(await res.arrayBuffer());
        const programs = Object.fromEntries(Object.entries(bytes).map(([n, b]) => [n, new Uint8Array(b)]));
        return window.__h5boxMips.measureAll(core, programs, options);
      },
      { bytes, options },
    );
  } finally {
    await ctx.close();
  }
}

/** In this Node process, with src/arm64/core.wasm. */
export async function runNodeMips({ programs = MIPS_PROGRAMS, options = {} } = {}) {
  const { measureAll } = await import(HARNESS);
  const core = await WebAssembly.compile(fs.readFileSync(path.join(ROOT, 'src/arm64/core.wasm')));
  return measureAll(core, Object.fromEntries(programs.map((p) => [p, new Uint8Array(fs.readFileSync(fixturePath(p)))])), options);
}

/** The result JSON's optional `translationMips` section from what the harness measured on `host`. */
export function buildTranslationMips(raw, { host, hostVersion = null }) {
  return {
    host,
    hostVersion,
    counter: 'translator core instruction counter (CPU_ICOUNT; translated share CPU_TRANSLATED), checked against an interpreter-only run',
    steadyState: 'same thread, translations kept, image reloaded per run; warm-up until a whole run compiles nothing new',
    unit: 'guest AArch64 instructions completed per microsecond of wall time over whole runs (the per-run image reload is inside the timed window)',
    threshold: raw.threshold,
    slice: raw.slice,
    items: raw.results.map((r) => ({
      name: r.name,
      binary: `${FIXTURES}/${r.name}`,
      binarySha256: sha256(fs.readFileSync(fixturePath(r.name))),
      insnsPerRun: r.insnsPerRun,
      warmupRuns: r.warmupRuns,
      warmupMs: round(r.warmupMs, 1),
      runs: r.runs,
      insns: r.insns,
      translatedPct: round(r.translatedPct, 3),
      regions: r.regions,
      compiledModules: r.compiled,
      mips: summarizeSamples(r.mipsSamples, 1),
    })),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { programs: { type: 'string', default: MIPS_PROGRAMS.join(',') }, out: { type: 'string', default: '' } } });
  const raw = await runNodeMips({ programs: values.programs.split(',').filter(Boolean) });
  const section = buildTranslationMips(raw, { host: 'node', hostVersion: process.version });
  for (const it of section.items) {
    console.error(`${it.name}: ${it.mips.median} MIPS (P25–P75 ${it.mips.p25}–${it.mips.p75}), ${it.insnsPerRun} insns/run × ${it.runs} runs, ${it.translatedPct}% translated`);
  }
  const text = JSON.stringify(section, null, 2) + '\n';
  if (values.out) fs.writeFileSync(values.out, text);
  else process.stdout.write(text);
}
