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
//   git diff --name-only <base> | node scripts/regress-ci.ts tier [--full]
//       full or affected: full when asked or when the CI's own files changed (CI_FILES)
//   node scripts/regress-ci.ts node-key
//       the key of node.jsexe's cache: npm run regress's key of the build (scripts/regress-node.ts nodeKey())
//   node scripts/regress-ci.ts merge --plans <dir> --results <dir> --out <dir> [--times <dir>]
//       one result file a lane from each job's: <plans>/<part>.json and <results>/result-<part>/ (a lane a part planned
//       and has no result file of fails); <plans>/plan.json copied; with --times, each Node lane's times merged into
//       <times>/<lane>.json
//   node scripts/regress-ci.ts report <dir>
//       Markdown of <dir> (merge's output): each test file and how it went, and what did not run and why

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { LANES, NODE_TESTS, checkPlan, shard, type LanePlan, type Lane, type Plan, type Tier } from './regress-plan.ts';
import { RERUN_AT_MOST, failedFirst, mergeTimes, type LaneResult, type Times } from './regress.ts';
import { nodeKey } from './regress-node.ts';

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

/** The failure of the files of a lane whose job ended without its result file. */
export const NO_RESULT = 'no result';
/** A change of the CI's own files runs everything: an affected plan would not show the workflow works. */
export const CI_FILES = ['.github/workflows/regress.yml', 'scripts/regress-ci.ts'];

/** The tier of a run: full when asked (`full`) or when `changed` (since the merge base with main) has the CI's own files. */
export function tierOf(changed: string[], full: boolean): Tier {
  return full || changed.some((f) => CI_FILES.includes(f)) ? 'full' : 'affected';
}

/** The key of node.jsexe's cache: npm run regress's own key of the build (the whole Node.js version goes in). */
export function nodeCacheKey(tree = root): string {
  return nodeKey(tree, path.join(tree, 'demo/apps'), process.version);
}

/** A planned lane of a job that wrote no result file of it: its files (or the lane) failed. */
export function noResult(l: LanePlan, part: string): LaneResult {
  const files = l.files ?? [''];
  return {
    lane: l.lane,
    ok: false,
    recordOnly: l.recordOnly,
    ms: 0,
    counts: { passed: 0, failed: files.length, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 },
    files: [],
    failures: files.map((file) => ({ file, name: NO_RESULT, error: `the job ${part} ended without a result file of ${l.lane}` })),
    skips: [],
    cases: [],
    notes: [],
    env: { node: '', cpus: 0, apps: 0 },
  };
}

/** Each job's result of each lane its plan has, as the job judged it; a lane it has no result file of, noResult(). */
export function gather(parts: { part: string; plan: Plan; results: LaneResult[] }[]): LaneResult[] {
  return parts.flatMap(({ part, plan, results }) => plan.lanes.map((l) => results.find((r) => r.lane === l.lane) ?? noResult(l, part)));
}

/**
 * One result of a lane's shards: the files, tests and failures of each, the counts summed, the longest shard's time.
 * A lane runs its failed files again when at most RERUN_AT_MOST of them failed (regress.ts rerun(), failedFirst()), and
 * each shard did so on its own: with more than that across the shards, those that passed only when run again fail as well.
 */
export function mergeShards(rs: LaneResult[]): LaneResult {
  const sum = (k: keyof LaneResult['counts']) => rs.reduce((t, r) => t + r.counts[k], 0);
  // A failure of a whole page says its shard: each shard numbers its pages from 1.
  const which = <T extends { name: string; page?: true }>(f: T, i: number): T => (f.page && rs.length > 1 ? { ...f, name: `shard ${i + 1}: ${f.name}` } : f);
  const failures = rs.flatMap((r, i) => r.failures.map((f) => which(f, i)));
  // A file in more than one shard (run.mjs: every page has its `always` steps) once, with the failures of each.
  const ranAgain = rs.flatMap((r, i) => (r.passedOnRerun ?? []).map((p) => ({ ...p, failures: p.failures.map((f) => which(f, i)) })));
  let passedOnRerun = [...Map.groupBy(ranAgain, (p) => p.file)].map(([file, ps]) => ({ file, failures: ps.flatMap((p) => p.failures) }));
  const once = (list: string[]) => [...new Set(list)].sort();
  const unfinished = once(rs.flatMap((r) => r.unfinished ?? []));
  const stoppedIn = once(rs.flatMap((r) => r.stoppedIn ?? []));
  // One for each page.
  const pageWide = rs.flatMap((r, i) => (r.pageWide ?? []).map((w) => which({ name: w, page: true }, i).name));
  const notes = [...new Set(rs.flatMap((r) => r.notes))];
  let failed = sum('failed');
  // The files of a job that ended without its result file (NO_RESULT) did not get to run: they fail, uncounted.
  const first = failedFirst(rs.map((r) => ({ ...r, failures: r.failures.filter((f) => f.name !== NO_RESULT) })));
  if (first.count > RERUN_AT_MOST && passedOnRerun.length) {
    failures.push(...passedOnRerun.flatMap((p) => (p.failures.length ? p.failures : [{ name: 'did not get to run the first time', error: '' }]).map((f) => ({ file: p.file, ...f }))));
    failed += passedOnRerun.length;
    notes.push(`${first.what} failed the first time across the shards, more than ${RERUN_AT_MOST}: those that passed when run again (${passedOnRerun.map((p) => p.file).join(', ')}) count as failed`);
    passedOnRerun = [];
  }
  return {
    lane: rs[0].lane,
    recordOnly: rs[0].recordOnly,
    ok: rs.every((r) => r.ok) && !(first.count > RERUN_AT_MOST),
    ms: Math.max(...rs.map((r) => r.ms)),
    counts: { passed: sum('passed'), failed, skipped: sum('skipped'), todo: sum('todo'), cancelled: sum('cancelled'), skippedGroups: sum('skippedGroups') },
    files: rs.flatMap((r) => r.files).sort((a, b) => a.file.localeCompare(b.file)),
    failures,
    skips: rs.flatMap((r) => r.skips),
    cases: rs.flatMap((r) => r.cases),
    notes,
    ...(unfinished.length ? { unfinished } : {}),
    ...(stoppedIn.length ? { stoppedIn } : {}),
    ...(pageWide.length ? { pageWide } : {}),
    ...(passedOnRerun.length ? { passedOnRerun } : {}),
    env: { ...(rs.find((r) => r.env.node) ?? rs[0]).env, ...(rs.length > 1 ? { shards: rs.length } : {}) },
  };
}

/** The lane result files under `dir`, at any depth. */
function resultsUnder(dir: string): LaneResult[] {
  if (!fs.existsSync(dir)) return [];
  if (!fs.statSync(dir).isDirectory()) return [];
  return fs.readdirSync(dir).sort().flatMap((e) => {
    const p = path.join(dir, e);
    if (fs.statSync(p).isDirectory()) return resultsUnder(p);
    if (!p.endsWith('.json')) return [];
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return LANES.includes(data?.lane) && Array.isArray(data.cases) ? [data as LaneResult] : [];
  });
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
  const lost = results.flatMap((r) => r.failures.filter((f) => f.name === NO_RESULT).map((f) => ({ lane: r.lane, ...f })));
  const skipped = Object.entries(skip);
  const elsewhere = p?.elsewhere ?? [];
  out.push('### Not run here', '');
  if (!skipped.length && !lost.length && !elsewhere.length) out.push('Every planned lane and test file ran.');
  for (const l of elsewhere) out.push(`- lane \`${l}\`: planned, runs on the workstation`);
  for (const [f, why] of skipped) out.push(`- \`${f}\`: on the workstation only (${why})`);
  for (const f of lost) out.push(`- \`${f.lane}${f.file ? `: ${f.file}` : ''}\`: no result (${f.error}): failed`);
  for (const r of results.filter((r) => r.files.length)) {
    const failed = new Set(r.failures.map((f) => f.file));
    const again = new Set((r.passedOnRerun ?? []).map((x) => x.file));
    out.push('', `### ${r.lane}: ${r.files.length} files`, '', '| file | result | passed | failed | skipped | time (s) |', '| --- | --- | --: | --: | --: | --: |');
    for (const f of r.files) out.push(`| \`${f.file}\` | ${f.failed || failed.has(f.file) ? 'FAIL' : again.has(f.file) ? 'ok when run again' : 'ok'} | ${f.passed} | ${f.failed} | ${f.skipped} | ${(f.ms / 1000).toFixed(1)} |`);
  }
  return `${out.join('\n')}\n`;
}

const readPlan = (file: string) => checkPlan(JSON.parse(fs.readFileSync(file, 'utf8'))) as CiPlan;

function main(): number {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, shards: { type: 'string' }, times: { type: 'string' }, plans: { type: 'string' }, results: { type: 'string' }, full: { type: 'boolean' } },
  });
  const [command, ...rest] = positionals;
  if (command === 'tier') {
    const changed = fs.readFileSync(0, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    console.log(tierOf(changed, !!o.full));
    return 0;
  }
  if (command === 'node-key') {
    console.log(nodeCacheKey());
    return 0;
  }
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
    if (rest.length || !o.plans || !o.results || !o.out) throw new Error('merge --plans <dir> --results <dir> --out <dir> [--times <dir>]');
    const parts = fs.readdirSync(o.plans).filter((f) => f.endsWith('.json') && f !== 'plan.json').sort().map((f) => {
      const part = f.slice(0, -'.json'.length);
      return { part, plan: readPlan(path.join(o.plans!, f)), results: resultsUnder(path.join(o.results!, `result-${part}`)) };
    });
    fs.mkdirSync(o.out, { recursive: true });
    fs.copyFileSync(path.join(o.plans, 'plan.json'), path.join(o.out, 'plan.json'));
    const all = gather(parts);
    for (const lane of LANES) {
      const rs = all.filter((r) => r.lane === lane);
      if (!rs.length) continue;
      const r = mergeShards(rs);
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
    const results = resultsUnder(rest[0]).sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane));
    const planned = path.join(rest[0], 'plan.json');
    process.stdout.write(report(results, fs.existsSync(planned) ? readPlan(planned) : null));
    return 0;
  }
  throw new Error(`unknown command ${command ?? ''}: tier, node-key, split, merge or report`);
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`regress-ci: ${(err as Error).message}`);
    process.exitCode = 2;
  }
}
