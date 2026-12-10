#!/usr/bin/env node
// Runs the AArch64 multi-threaded memory-ordering litmus test (`tests/programs/arm64/bin/smp order`)
// under h5box (Node host: interpreted + translated, matching .github/workflows/arm64-order.yml;
// plus optional browser host: Chromium translated) and records exact forbidden-outcome counts.
// Never suppresses or retries failures: forbidden outcomes are recorded faithfully in the output JSON.
//
// Standalone usage:
//   node bench/ci/arm64-order.mjs [--rounds 20] [--engines interpreted,translated] [--timeout-ms 60000]

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { round } from './stats.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

export const DEFAULT_SMP_PATH = path.join(ROOT, 'tests/programs/arm64/bin/smp');
export const EXPECTED_SPIN = 80000;
export const ROUNDS_PER_CASE = 200000;

const ORDER_LINE_RE = /^order:\s+sb=(\d+)\s+sb\+dmb=(\d+)\s+mp=(\d+)\s+mp\+dmb=(\d+)\s+spin=(\d+)\s*$/m;

/** Parses stdout of `smp order`. Returns null if the expected line is missing or malformed. */
export function parseOrderOutput(text) {
  const m = ORDER_LINE_RE.exec(String(text || '').replace(/\r/g, ''));
  if (!m) return null;
  const sb = Number(m[1]);
  const sbDmb = Number(m[2]);
  const mp = Number(m[3]);
  const mpDmb = Number(m[4]);
  const spin = Number(m[5]);
  const spinOk = spin === EXPECTED_SPIN;
  const passed = sb === 0 && sbDmb === 0 && mp === 0 && mpDmb === 0 && spinOk;
  return { sb, sbDmb, mp, mpDmb, spin, spinOk, passed };
}

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function summarizeEngineRun({ host, engine, rounds, results, durationSec }) {
  const totals = { sb: 0, sbDmb: 0, mp: 0, mpDmb: 0, spinMismatches: 0 };
  const failures = [];
  let passedRounds = 0;
  let failedRounds = 0;

  for (const r of results) {
    if (r.parsed) {
      totals.sb += r.parsed.sb;
      totals.sbDmb += r.parsed.sbDmb;
      totals.mp += r.parsed.mp;
      totals.mpDmb += r.parsed.mpDmb;
      if (!r.parsed.spinOk) totals.spinMismatches++;
    }
    const ok = r.exitCode === 0 && Boolean(r.parsed?.passed) && !r.error;
    if (ok) {
      passedRounds++;
    } else {
      failedRounds++;
      if (failures.length < 20) {
        failures.push({
          round: r.round,
          exitCode: r.exitCode,
          error: r.error || null,
          parsed: r.parsed,
          stdout: (r.stdout || '').trim().slice(0, 300),
          stderr: (r.stderr || '').trim().slice(0, 300),
        });
      }
    }
  }

  return {
    host,
    engine,
    rounds,
    passedRounds,
    failedRounds,
    passed: rounds > 0 && failedRounds === 0,
    durationSec: round(durationSec, 2),
    totals,
    failures,
  };
}

/** Runs `smp order` in fresh Node-hosted h5box instances (mirrors .github/workflows/arm64-order.yml). */
export async function runNodeMemoryOrder({
  rounds = 20,
  engines = ['interpreted', 'translated'],
  smpPath = DEFAULT_SMP_PATH,
  timeoutMs = 60_000,
} = {}) {
  if (!fs.existsSync(smpPath)) {
    throw new Error(`missing arm64 smp test binary: ${smpPath}`);
  }
  const { bootH5Box, installFile } = await import('../../src/node/index.ts');
  const out = [];

  for (const engine of engines) {
    const arm64Opt = engine === 'interpreted' ? { jit: false } : true;
    const t0 = performance.now();
    const results = [];

    for (let i = 1; i <= rounds; i++) {
      let box = null;
      let res = null;
      let errMsg = null;
      try {
        const booted = bootH5Box({ arm64: arm64Opt });
        box = booted.box;
        booted.kernel.mkdirp('/a64');
        installFile(booted.kernel, smpPath, '/a64/smp');
        res = await box.exec(['/a64/smp', 'order'], { timeoutMs });
      } catch (err) {
        errMsg = String(err?.message || err);
      } finally {
        if (box) await box.shutdown().catch(() => {});
      }
      const stdout = res?.stdout ?? '';
      const stderr = res?.stderr ?? '';
      const exitCode = res?.exitCode ?? null;
      const parsed = parseOrderOutput(stdout);
      const ok = exitCode === 0 && Boolean(parsed?.passed) && !errMsg;
      process.stderr.write(
        `order[node/${engine}] ${i}/${rounds}: ${ok ? 'ok' : 'FAIL'} ${stdout.trim() || errMsg || `exit=${exitCode}`}\n`,
      );
      results.push({ round: i, exitCode, stdout, stderr, error: errMsg, parsed });
    }

    out.push(
      summarizeEngineRun({
        host: 'node',
        engine,
        rounds,
        results,
        durationSec: (performance.now() - t0) / 1000,
      }),
    );
  }
  return out;
}

/** Runs `smp order` inside headless browser (Chromium) with `boot({ arm64: true })`. */
export async function runBrowserMemoryOrder({
  browser,
  browserName = 'chromium',
  server,
  rounds = 5,
  engines = ['translated'],
  smpPath = DEFAULT_SMP_PATH,
  timeoutMs = 90_000,
} = {}) {
  if (!fs.existsSync(smpPath)) {
    throw new Error(`missing arm64 smp test binary: ${smpPath}`);
  }
  const smpBytes = [...fs.readFileSync(smpPath)];
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const out = [];
  try {
    const page = await ctx.newPage();
    await page.goto(`${server.origin}/__bench__/runner.html`);
    await page.waitForFunction(() => window.__benchRunnerReady === true, null, { timeout: 60_000 });
    await page.evaluate((bytes) => {
      window.__smpBytes = new Uint8Array(bytes);
    }, smpBytes);

    for (const engine of engines) {
      const arm64Opt = engine === 'interpreted' ? { jit: false } : true;
      const t0 = performance.now();
      const results = [];

      for (let i = 1; i <= rounds; i++) {
        let r;
        try {
          r = await page.evaluate(
            async ({ arm64Opt, timeoutMs }) => {
              const box = await window.__benchBoot({ arm64: arm64Opt });
              try {
                await box.writeFile('/tmp/smp', window.__smpBytes, { mode: 0o755 });
                const res = await box.exec(['/tmp/smp', 'order'], { timeoutMs });
                return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, error: null };
              } catch (err) {
                return { exitCode: null, stdout: '', stderr: '', error: String(err?.message || err) };
              } finally {
                await box.shutdown().catch(() => {});
              }
            },
            { arm64Opt, timeoutMs },
          );
        } catch (err) {
          r = { exitCode: null, stdout: '', stderr: '', error: String(err?.message || err) };
        }
        const parsed = parseOrderOutput(r.stdout);
        const ok = r.exitCode === 0 && Boolean(parsed?.passed) && !r.error;
        process.stderr.write(
          `order[${browserName}/${engine}] ${i}/${rounds}: ${ok ? 'ok' : 'FAIL'} ${(r.stdout || '').trim() || r.error || `exit=${r.exitCode}`}\n`,
        );
        results.push({ round: i, ...r, parsed });
      }

      out.push(
        summarizeEngineRun({
          host: browserName,
          engine,
          rounds,
          results,
          durationSec: (performance.now() - t0) / 1000,
        }),
      );
    }
  } finally {
    await ctx.close().catch(() => {});
  }
  return out;
}

/** Combines Node and browser memory-ordering runs into the result JSON `memoryOrder` block. */
export function combineMemoryOrderRuns(runs, { smpPath = DEFAULT_SMP_PATH } = {}) {
  const totals = {
    totalRounds: 0,
    failedRounds: 0,
    sb: 0,
    sbDmb: 0,
    mp: 0,
    mpDmb: 0,
    spinMismatches: 0,
  };
  for (const r of runs) {
    totals.totalRounds += r.rounds;
    totals.failedRounds += r.failedRounds;
    totals.sb += r.totals.sb;
    totals.sbDmb += r.totals.sbDmb;
    totals.mp += r.totals.mp;
    totals.mpDmb += r.totals.mpDmb;
    totals.spinMismatches += r.totals.spinMismatches;
  }
  return {
    passed: runs.length > 0 && runs.every((r) => r.passed),
    binary: path.relative(ROOT, smpPath).replace(/\\/g, '/'),
    binarySha256: sha256File(smpPath),
    expectedSpin: EXPECTED_SPIN,
    roundsPerCase: ROUNDS_PER_CASE,
    runs,
    totals,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      rounds: { type: 'string', default: '20' },
      engines: { type: 'string', default: 'interpreted,translated' },
      'timeout-ms': { type: 'string', default: '60000' },
      out: { type: 'string', default: '' },
    },
  });
  const rounds = Number(values.rounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100) {
    console.error('--rounds must be an integer in 1..100');
    process.exit(2);
  }
  const engines = values.engines.split(',').map((s) => s.trim()).filter(Boolean);
  const runs = await runNodeMemoryOrder({ rounds, engines, timeoutMs: Number(values['timeout-ms']) });
  const combined = combineMemoryOrderRuns(runs);
  const json = JSON.stringify(combined, null, 2) + '\n';
  if (values.out) {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(path.resolve(values.out), json);
  } else {
    process.stdout.write(json);
  }
  if (!combined.passed) process.exitCode = 1;
}
