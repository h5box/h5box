#!/usr/bin/env node
// npm run regress on GitHub Actions (.github/workflows/regress.yml, docs/testing.md): a plan of
// `npm run regress -- --plan --json` split into one plan file for the type check and the unit tests and one for each
// shard of the integration tests, each run by `npm run regress -- --plan-file` in a job of its own; then the shards'
// result files merged into one a lane, which `npm run regress -- summary` reads, with the times of this run for the
// next one's shards, and the Job Summary's tables.
//
//   node scripts/regress-ci.ts split <plan.json> --out <dir> [--shards 4] [--times <dir>]
//       <dir>/plan.json (the plan without the files that run on the workstation alone), base.json, integration-<i>.json;
//       on stdout (for $GITHUB_OUTPUT) base=true|false and shards=[1,…] (JSON, [] when no integration test runs)
//   node scripts/regress-ci.ts merge <dir>... --out <dir> [--times <dir>]
//       one result file a lane from the lanes' and shards' result files under <dir>s, the plan.json among them copied;
//       with --times, each Node lane's times merged into <times>/<lane>.json
//   node scripts/regress-ci.ts report <dir>
//       Markdown of <dir> (merge's output): each test file and how it went, and what did not run and why

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LANES, NODE_TESTS, checkPlan, shard, type LanePlan, type Lane, type Plan } from './regress-plan.ts';
import { mergeTimes, type LaneResult, type Times } from './regress.ts';

const root = path.resolve(import.meta.dirname, '..');

/**
 * Test files that need what only the workstation has (docs/testing.md, 只在工作站跑): never run here, listed in each
 * run's summary. A file goes here with the reason; it runs in regress:docker on the workstation as before.
 */
export const WORKSTATION_ONLY: Record<string, string> = {};

const NODE_LANES = ['unit', 'integration'] as const;
/** The lanes that run here; the browser lanes of a plan stay on the workstation for now. */
const HERE: Lane[] = ['typecheck', ...NODE_LANES];
/** The plan the jobs run, and the lanes of the full plan that they do not. */
export type CiPlan = Plan & { elsewhere: Lane[] };
const laneFile = (lane: string) => `${lane.replace(':', '.')}.json`;
const writeJson = (file: string, data: unknown) => fs.writeFileSync(file, `${JSON.stringify(data, null, 1)}\n`);
const testsOf = (lane: (typeof NODE_LANES)[number]): string[] => {
  const dir = NODE_TESTS[lane].dir;
  return fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.test.ts')).map((f) => `${dir}/${f}`).sort();
};

/** A Node lane's plan with its files listed (not null), less those in `skip`. */
export function without(l: LanePlan, all: string[], skip: Record<string, string>): LanePlan {
  const files = (l.files ?? all).filter((f) => !(f in skip));
  return { ...l, files, why: Object.fromEntries(files.map((f) => [f, l.why[f] ?? l.why['*']])) };
}

/** `p` split for jobs of their own: the type check and unit tests in one, the integration tests in `n` shards by `times`. */
export function split(p: Plan, n: number, times: Map<string, number> | undefined, all: Record<'unit' | 'integration', string[]>, skip = WORKSTATION_ONLY): { plan: CiPlan; base: Plan | null; shards: Plan[] } {
  const elsewhere = p.lanes.filter((l) => !HERE.includes(l.lane)).map((l) => l.lane);
  const lanes = p.lanes.filter((l) => HERE.includes(l.lane)).map((l) => (l.lane === 'unit' || l.lane === 'integration' ? without(l, all[l.lane], skip) : l)).filter((l) => l.files === null || l.files.length);
  const plan = { ...p, lanes, elsewhere };
  const base = lanes.filter((l) => l.lane === 'typecheck' || l.lane === 'unit');
  const integration = lanes.find((l) => l.lane === 'integration');
  const shards = integration ? shard(integration.files!, n, times).map((files) => ({ ...plan, lanes: [{ ...integration, files, why: Object.fromEntries(files.map((f) => [f, integration.why[f]])) }] })) : [];
  return { plan, base: base.length ? { ...plan, lanes: base } : null, shards };
}

/**
 * One result of a lane's shards: the files, tests and failures of each, the counts summed, the longest shard's time.
 * A file of `planned` that no shard has a result of failed (its shard's job ended before it wrote one).
 */
export function mergeShards(rs: LaneResult[], planned: string[] | null = null): LaneResult {
  const sum = (k: keyof LaneResult['counts']) => rs.reduce((t, r) => t + r.counts[k], 0);
  const files = rs.flatMap((r) => r.files).sort((a, b) => a.file.localeCompare(b.file));
  const lost = (planned ?? []).filter((f) => !files.some((x) => x.file === f));
  return {
    ...rs[0],
    ok: rs.every((r) => r.ok) && !lost.length,
    ms: Math.max(...rs.map((r) => r.ms)),
    counts: { passed: sum('passed'), failed: sum('failed') + lost.length, skipped: sum('skipped'), todo: sum('todo'), cancelled: sum('cancelled'), skippedGroups: sum('skippedGroups') },
    files,
    failures: [...rs.flatMap((r) => r.failures), ...lost.map((file) => ({ file, name: 'no result', error: "its shard's job ended without a result file" }))],
    skips: rs.flatMap((r) => r.skips),
    cases: rs.flatMap((r) => r.cases),
    notes: [...new Set(rs.flatMap((r) => r.notes))],
    env: { ...rs[0].env, ...(rs.length > 1 ? { shards: rs.length } : {}) },
  };
}

/** The result files under `dirs` (any depth: one artifact a job), by lane; and the plan.json found among them. */
function readAll(dirs: string[]): { byLane: Map<Lane, LaneResult[]>; planned: string | undefined } {
  const byLane = new Map<Lane, LaneResult[]>();
  let planned: string | undefined;
  const walk = (p: string) => {
    if (fs.statSync(p).isDirectory()) return fs.readdirSync(p).sort().forEach((e) => walk(path.join(p, e)));
    if (!p.endsWith('.json')) return;
    if (path.basename(p) === 'plan.json') return void (planned ??= p);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (LANES.includes(data?.lane) && Array.isArray(data.cases)) byLane.set(data.lane, [...(byLane.get(data.lane) ?? []), data]);
  };
  dirs.forEach(walk);
  return { byLane, planned };
}

function readTimes(dir: string | undefined, lane: string): Times | undefined {
  if (!dir) return undefined;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, laneFile(lane)), 'utf8')) as Times;
  } catch {
    return undefined;
  }
}

/** The Job Summary: the verdict comes from `npm run regress -- summary`; this lists each file and what did not run. */
export function report(results: LaneResult[], p: CiPlan | null, skip = WORKSTATION_ONLY): string {
  const out: string[] = [];
  const ran = new Set(results.flatMap((r) => r.files.map((f) => f.file)));
  const missing = (p?.lanes ?? []).flatMap((l) => (NODE_LANES as readonly string[]).includes(l.lane) ? (l.files ?? []).filter((f) => !ran.has(f)).map((f) => `${l.lane}: ${f}`) : []);
  const skipped = Object.entries(skip);
  out.push('### Not run here', '');
  const elsewhere = p?.elsewhere ?? [];
  if (!skipped.length && !missing.length && !elsewhere.length) out.push('Every planned lane and test file ran.');
  for (const l of elsewhere) out.push(`- lane \`${l}\`: planned, runs on the workstation`);
  for (const [f, why] of skipped) out.push(`- \`${f}\`: on the workstation only (${why})`);
  for (const f of missing) out.push(`- \`${f}\`: planned, no result (its shard's job ended first): failed`);
  for (const r of results.filter((r) => r.files.length)) {
    out.push('', `### ${r.lane}: ${r.files.length} files`, '', '| file | result | passed | failed | skipped | time (s) |', '| --- | --- | --: | --: | --: | --: |');
    for (const f of r.files) out.push(`| \`${f.file}\` | ${f.failed ? 'FAIL' : 'ok'} | ${f.passed} | ${f.failed} | ${f.skipped} | ${(f.ms / 1000).toFixed(1)} |`);
  }
  return `${out.join('\n')}\n`;
}

function main(): number {
  const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, shards: { type: 'string' }, times: { type: 'string' } } });
  const [command, ...rest] = positionals;
  if (command === 'split') {
    if (rest.length !== 1 || !o.out) throw new Error('split <plan.json> --out <dir> [--shards n] [--times <dir>]');
    const p = checkPlan(JSON.parse(fs.readFileSync(rest[0], 'utf8')));
    const t = readTimes(o.times, 'integration');
    const s = split(p, Number(o.shards ?? 4), t && new Map(t.files.map((f) => [f.file, f.ms])), { unit: testsOf('unit'), integration: testsOf('integration') });
    fs.mkdirSync(o.out, { recursive: true });
    writeJson(path.join(o.out, 'plan.json'), s.plan);
    if (s.base) writeJson(path.join(o.out, 'base.json'), s.base);
    s.shards.forEach((x, i) => writeJson(path.join(o.out!, `integration-${i + 1}.json`), x));
    console.log(`base=${!!s.base}`);
    console.log(`shards=${JSON.stringify(s.shards.map((_, i) => i + 1))}`);
    return 0;
  }
  if (command === 'merge') {
    if (!rest.length || !o.out) throw new Error('merge <dir>... --out <dir> [--times <dir>]');
    const { byLane, planned } = readAll(rest);
    fs.mkdirSync(o.out, { recursive: true });
    const p = planned ? (checkPlan(JSON.parse(fs.readFileSync(planned, 'utf8'))) as CiPlan) : null;
    if (planned) fs.copyFileSync(planned, path.join(o.out, 'plan.json'));
    for (const [lane, rs] of byLane) {
      const r = mergeShards(rs, p?.lanes.find((l) => l.lane === lane)?.files ?? null);
      writeJson(path.join(o.out, laneFile(lane)), r);
      if (o.times && (NODE_LANES as readonly string[]).includes(lane) && r.files.length) {
        fs.mkdirSync(o.times, { recursive: true });
        writeJson(path.join(o.times, laneFile(lane)), mergeTimes(readTimes(o.times, lane), r, (f) => fs.existsSync(path.join(root, f))));
      }
    }
    return 0;
  }
  if (command === 'report') {
    if (rest.length !== 1) throw new Error('report <dir>');
    const { byLane, planned } = readAll(rest);
    const results = LANES.flatMap((l) => byLane.get(l) ?? []);
    process.stdout.write(report(results, planned ? (checkPlan(JSON.parse(fs.readFileSync(planned, 'utf8'))) as CiPlan) : null));
    return 0;
  }
  throw new Error(`unknown command ${command ?? ''}: split, merge or report`);
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`regress-ci: ${(err as Error).message}`);
    process.exitCode = 2;
  }
}
