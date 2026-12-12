#!/usr/bin/env node
// The regression in one command (docs/testing.md): plans what a change needs (scripts/regress-plan.ts),
// prints the plan, runs it lane by lane, writes a result file per lane and sums them up.
//
//   npm run regress                              affected: the changes since origin/main (committed or not)
//   npm run regress -- full                      everything, as before a release
//   npm run regress -- --plan [--json]           print the plan only (--json: for scripts)
//   npm run regress -- --since <rev>             the changes since the merge base with <rev>
//   npm run regress -- --changed <file>          the changed paths, one a line (a tree without .git)
//   npm run regress -- --plan-file <plan.json>   run a plan --plan --json wrote (one lane a container)
//   npm run regress -- --lane <lane>[,<lane>]    only these lanes of the plan
//   npm run regress -- --jobs <n>                integration test files at once (default: cores less one)
//   npm run regress -- --shards <n>              pages a browser lane splits its step files over (default 1)
//   npm run regress -- --pages <n>               at most n of those pages at once, each a new browser (default: all)
//   npm run regress -- --parallel                the lanes at once instead of one after another
//   npm run regress -- --out <dir>               result files (default .regress/)
//   npm run regress -- --times <dir>             each lane's times, merged run after run, to order and shard by (default <out>/times)
//   npm run regress -- --no-build                use what is there: dist/, demo/apps's node.jsexe, the fixtures
//   npm run regress -- --no-rerun                a lane's failed files do not run again (they do once when at most 5 failed)
//   npm run regress -- summary [<dir|file>...]   the table of result files and the verdict (exit code)
//   npm run regress -- compare <a.json> <b.json> the tests or steps that ran in one result file and not the other
//   npm run regress -- replay <from>..<to>...    the affected plan of each range of commits, with estimates

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from 'node:test';
import { parseArgs } from 'node:util';
import {
  LANES,
  NODE_TESTS,
  OWN_STEPS,
  RECORD_ONLY,
  STEPS_DIR,
  buildGraph,
  checkPlan,
  plan,
  planWithoutGraph,
  shard,
  type Lane,
  type NodeLane,
  type Plan,
  type Tier,
} from './regress-plan.ts';
import { NODE_BUILD, NODE_OUTPUTS, digest, filesUnder, nodeKey } from './regress-node.ts';
import { copyTree } from './tree.ts';

const root = path.resolve(import.meta.dirname, '..');
/** Paths on the command line are relative to where it was typed (npm run starts in the root). */
const typedIn = process.env.INIT_CWD ?? process.cwd();
const given = (p: string) => path.resolve(typedIn, p);

/** A lane's result file. */
export interface LaneResult {
  lane: Lane;
  ok: boolean;
  recordOnly: boolean;
  ms: number;
  counts: { passed: number; failed: number; skipped: number; todo: number; cancelled: number; skippedGroups: number };
  /** Test files or step units, with their time and counts. */
  files: { file: string; ms: number; passed: number; failed: number; skipped: number }[];
  /**
   * `rerun`: a failure when the file ran again (its failures the first time are there too). `page`: a failure of a whole
   * browser page, on run.mjs (a check that looks at the whole page, or the page ended with no failed step): it counts by
   * its page (pageWide), not as a file.
   */
  failures: { file: string; name: string; error: string; rerun?: true; page?: true }[];
  skips: { file: string; name: string; reason: string; group: boolean }[];
  /** Every test or step and how it went: two runs of a lane compare by these (regress compare). */
  cases: { file: string; name: string; status: string }[];
  notes: string[];
  /**
   * Step files of a browser page that failed which may not have run to their end: those it did not start, the one it
   * stopped in, and run.mjs's own (they come after the step files); all of the page's when a check of run.mjs that looks
   * at the whole page failed (always) or it ended with no failed step. They run again with the failed files.
   */
  unfinished?: string[];
  /**
   * Of `unfinished`, the step file each page stopped in (none for a page that failed as a whole): it failed, though its
   * page may not have got to say so. After a run again (mergeRerun) it is the first run's, while `unfinished` is the run again's.
   */
  stoppedIn?: string[];
  /**
   * One entry for each page that counts as failed as a whole (failedFirst): its number and what failed. A page that ended
   * with no failed step, or whose start (a check before its other steps) failed; one whose checks after its steps failed
   * when none of its steps did (with a failed step, its files count instead). After a run again (mergeRerun), the first run's.
   */
  pageWide?: string[];
  /** Files that failed (or did not get to run) and passed when they ran again, with their failures the first time. */
  passedOnRerun?: { file: string; failures: { name: string; error: string; page?: true }[] }[];
  env: { node: string; cpus: number; apps: number; browser?: string; jobs?: number; shards?: number; pages?: number };
}

/** Integration files at once, as many as node --test runs unit files (docs/testing.md: what 2 to 4 took on 4 cores). */
const DEFAULT_JOBS = Math.max(1, os.availableParallelism() - 1);
const laneFile = (lane: string) => `${lane.replace(':', '.')}.json`;
const short = (text: string, lines = 30) => text.split('\n').slice(0, lines).join('\n').slice(0, 4000);
const apps = (tree: string) => (fs.existsSync(path.join(tree, 'demo/apps')) ? fs.readdirSync(path.join(tree, 'demo/apps')).length : 0);
const env = (tree = root) => ({ node: process.version, cpus: os.availableParallelism(), apps: apps(tree) });
const seconds = (ms: number) => `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
const emptyCounts = () => ({ passed: 0, failed: 0, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 });

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 }).trim();
}
const lines = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

/** A file's text at `rev`, when it has one there. */
const textAt = (rev: string) => (file: string) => {
  try {
    return execFileSync('git', ['show', `${rev}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
};

/** The paths changed since the merge base of HEAD and `since`, committed or not, untracked ones too; and that base. */
function changedSince(since: string): { changed: string[]; base: string } {
  if (!fs.existsSync(path.join(root, '.git'))) throw new Error('not a git checkout: give the changed paths with --changed <file>');
  const base = git('merge-base', since, 'HEAD');
  // Untracked links to directories (demo/apps, node_modules linked from another checkout) are not changes.
  const untracked = lines(git('ls-files', '--others', '--exclude-standard')).filter((f) => !fs.statSync(f, { throwIfNoEntry: false })?.isDirectory());
  return { changed: [...new Set([...lines(git('diff', '--name-only', '--no-renames', base)), ...untracked])].sort(), base };
}

/**
 * A lane's times (--times <dir>/<lane>.json), which order and shard its next run: each test file's or step unit's
 * time when it last ran, and what a browser page takes besides its step units (boot, the steps every page runs).
 */
export interface Times {
  files: { file: string; ms: number }[];
  page?: number;
}

function readTimes(dir: string, lane: string): Times | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, laneFile(lane)), 'utf8')) as Times;
  } catch {
    return undefined;
  }
}

function earlierTimes(dir: string, lane: string): Map<string, number> | undefined {
  const t = readTimes(dir, lane);
  return t && new Map(t.files.map((f) => [f.file, f.ms]));
}

/** `earlier` with the times of the files `r` ran in place of theirs; those not in the tree (`exists`) go. */
export function mergeTimes(earlier: Times | undefined, r: LaneResult, exists: (file: string) => boolean): Times {
  const files = new Map((earlier?.files ?? []).map((f) => [f.file, f.ms]));
  for (const f of r.files) files.set(f.file, f.ms);
  // A page's own time shows in a lane of one page.
  const page = r.lane.startsWith('e2e') && r.env.shards === 1 && r.files.length ? r.ms - r.files.reduce((t, f) => t + f.ms, 0) : earlier?.page;
  return {
    files: [...files].filter(([f]) => exists(f)).sort(([a], [b]) => a.localeCompare(b)).map(([file, ms]) => ({ file, ms })),
    ...(page === undefined ? {} : { page }),
  };
}

function keepTimes(dir: string, r: LaneResult): void {
  if (!r.files.length) return;
  const exists = (f: string) => (r.lane.startsWith('e2e') ? f === OWN_STEPS || fs.existsSync(path.join(root, STEPS_DIR, f)) : fs.existsSync(path.join(root, f)));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, laneFile(r.lane)), `${JSON.stringify(mergeTimes(readTimes(dir, r.lane), r, exists), null, 1)}\n`);
}

/**
 * The cloud containers' Chromium headless shell is a launcher in front of Playwright's: by default it starts another build
 * (Chromium 158), drops switches a caller gives (--use-angle=swiftshader, which the WebGPU steps start a browser with, and
 * --disable-dev-shm-usage) and adds others. These ask it for Playwright's own, as downloaded and as regress:docker's browser
 * image has it (Chromium 153), with the switches as given; elsewhere nothing reads them.
 */
const PLAYWRIGHT_SHELL = {
  CHROMIUM_HEADLESS_SHELL: 'playwright',
  CHROMIUM_KEEP_GL_SWITCHES: '1',
  CHROMIUM_NO_DEV_SHM: '1',
  CHROMIUM_LAZY_SOURCE_POSITIONS: '1',
  CHROMIUM_LATE_FRAME_SINK: '1',
  CHROMIUM_KEEP_XSLT: '1',
};

/** V8's heap sizes, which a host may set in NODE_OPTIONS. */
const HEAP = /^--max[-_](old[-_]space|semi[-_]space|heap)[-_]size(=|$)/;

/** NODE_OPTIONS without the heap sizes, and those: the lanes' processes run with V8's own limits, as in regress:docker's containers. */
export function withoutHeapSizes(options: string): { options: string; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  const words = options.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    if (!HEAP.test(words[i])) kept.push(words[i]);
    else dropped.push(words[i].includes('=') || i + 1 === words.length ? words[i] : `${words[i]} ${words[++i]}`);
  }
  return { options: kept.join(' '), dropped };
}

// --- printing a plan ---

function printPlan(p: Plan, source: string): void {
  console.log(`plan: ${p.tier}, ${p.changed.length} changed path(s) ${source}`);
  for (const q of p.quiet) console.log(`  ${q.path}: runs nothing (${q.why})`);
  if (p.unknown.length) console.log(`  not covered by imports, names or rules, so the full Node, Chromium and Firefox lanes: ${p.unknown.join(', ')}`);
  if (!p.lanes.length) console.log('  nothing to run');
  for (const l of p.lanes) {
    const tag = l.recordOnly ? ' (record only)' : '';
    if (l.files === null) {
      console.log(`  ${l.lane}${tag}: all (${l.why['*'].slice(0, 3).join('; ')}${l.why['*'].length > 3 ? '; …' : ''})`);
      continue;
    }
    const what = l.lane.startsWith('e2e') ? 'step file(s), with the steps marked always' : 'file(s)';
    console.log(`  ${l.lane}${tag}: ${l.files.length} ${what}`);
    for (const f of l.files.slice(0, 10)) console.log(`    ${f}  ← ${l.why[f].slice(0, 2).join('; ')}${l.why[f].length > 2 ? '; …' : ''}`);
    if (l.files.length > 10) console.log(`    … ${l.files.length - 10} more (--plan --json lists them all)`);
  }
}

// --- the lanes ---

function typecheck(): Promise<LaneResult> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const child = spawn('npm', ['run', '--silent', 'typecheck'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('close', (code) => {
      const ok = code === 0;
      if (!ok) process.stdout.write(output);
      resolve({
        lane: 'typecheck',
        ok,
        recordOnly: false,
        ms: Math.round(performance.now() - t0),
        counts: { ...emptyCounts(), passed: ok ? 1 : 0, failed: ok ? 0 : 1 },
        files: [],
        failures: ok ? [] : [{ file: 'tsconfig.json', name: 'npm run typecheck', error: short(output, 40) }],
        skips: [],
        cases: [{ file: 'tsconfig.json', name: 'npm run typecheck', status: ok ? 'ok' : 'fail' }],
        notes: [],
        env: env(),
      });
    });
  });
}

/** A Node lane through node:test's run(), with the flags of its npm script. */
async function nodeLane(lane: NodeLane, files: string[], jobs: number, times: Map<string, number> | undefined, log: fs.WriteStream): Promise<LaneResult> {
  const t0 = performance.now();
  const preload = NODE_TESTS[lane].preload;
  const concurrency = lane === 'integration' ? jobs : Math.max(1, os.availableParallelism() - 1);
  const result: LaneResult = {
    lane,
    ok: false,
    recordOnly: false,
    ms: 0,
    counts: emptyCounts(),
    files: [],
    failures: [],
    skips: [],
    cases: [],
    notes: [],
    env: { ...env(), jobs: concurrency },
  };
  /** The names of the tests running in each file, by nesting. */
  const names = new Map<string, string[]>();
  /** Each file's time from the start of its process to its end, and its counts. */
  const walls = new Map<string, number>();
  const counted = new Map<string, Omit<LaneResult['files'][number], 'file'>>();
  /** Tests cancelled (by a failed parent, or by the end of their file: a promise that never settles), and files that failed. */
  const cancelled = new Map<string, LaneResult['failures']>();
  const unsuccessful = new Set<string>();
  const rel = (file: string | undefined) => (file ? path.relative(root, file) : '');
  // The longest first (by an earlier run's times; new files count as long), so that no long file starts last.
  const order = times ? [...files].sort((a, b) => (times.get(b) ?? Infinity) - (times.get(a) ?? Infinity) || a.localeCompare(b)) : files;
  const stream = run({ files: order.map((f) => path.join(root, f)), concurrency, execArgv: preload ? ['--import', `./${preload}`] : [] });
  for await (const ev of stream) {
    const data = ev.data as Record<string, any>;
    const file = rel(data.file);
    if (ev.type === 'test:stdout' || ev.type === 'test:stderr') log.write(`${file}: ${data.message}`);
    else if (ev.type === 'test:diagnostic') log.write(`${file ? `${file}: ` : ''}# ${data.message}\n`);
    else if (ev.type === 'test:start') {
      const stack = names.get(file) ?? [];
      stack.length = data.nesting;
      stack.push(data.name);
      names.set(file, stack);
    } else if (ev.type === 'test:pass' || ev.type === 'test:fail') {
      const suite = data.details?.type === 'suite';
      const name = [...(names.get(file) ?? []).slice(0, data.nesting), data.name].join(' > ');
      const skipped = data.skip !== undefined && data.skip !== false;
      if (skipped) result.skips.push({ file, name, reason: data.skip === true ? '' : String(data.skip), group: suite });
      const error = data.details?.error;
      if (!suite) result.cases.push({ file, name, status: ev.type === 'test:fail' ? 'fail' : skipped ? 'skip' : data.todo ? 'todo' : 'ok' });
      if (ev.type === 'test:fail' && !(suite && error?.failureType === 'subtestsFailed') && error?.failureType !== 'cancelledByParent') {
        const text = short(String(error?.cause?.stack ?? error?.cause ?? error?.stack ?? error));
        result.failures.push({ file, name, error: text });
        log.write(`${file}: not ok ${name}\n${text}\n`);
      } else if (ev.type === 'test:fail' && !suite && error?.failureType === 'cancelledByParent') {
        cancelled.set(file, [...(cancelled.get(file) ?? []), { file, name, error: short(String(error?.cause?.stack ?? error?.cause ?? error)) }]);
      }
    } else if (ev.type === 'test:complete' && data.nesting === 0 && data.name === data.file) {
      // A file's own test ends as its process does (the tests in it are reported later, in file order).
      walls.set(file, Math.round(data.details.duration_ms));
      console.log(`[${lane}] ${data.details.passed ? 'ok  ' : 'FAIL'} ${file}  ${seconds(data.details.duration_ms)}`);
    } else if (ev.type === 'test:summary') {
      const c = data.counts;
      if (data.file) {
        counted.set(file, { ms: Math.round(data.duration_ms), passed: c.passed, failed: c.failed, skipped: c.skipped });
        if (!data.success) unsuccessful.add(file);
      } else {
        result.ok = data.success;
        result.counts = { passed: c.passed, failed: c.failed, skipped: c.skipped, todo: c.todo, cancelled: c.cancelled, skippedGroups: 0 };
      }
    }
  }
  // Every file that failed has a failure: a cancelled test is one when nothing else in its file failed.
  for (const file of unsuccessful) {
    if (result.failures.some((f) => f.file === file)) continue;
    result.failures.push(...(cancelled.get(file) ?? [{ file, name: file, error: 'node:test failed the file with no failed test' }]));
  }
  result.files = [...counted].map(([file, c]) => ({ ...c, file, ms: walls.get(file) ?? c.ms })).sort((a, b) => a.file.localeCompare(b.file));
  result.counts.skippedGroups = result.skips.filter((s) => s.group).length;
  result.ms = Math.round(performance.now() - t0);
  return result;
}

export interface RunFile {
  browser: string;
  version: string;
  ms: number;
  /** `reason`: why a step file could not run the step here (its skip(); a step another run picks has none). */
  steps: { file: string; name: string; status: 'ok' | 'fail' | 'skip'; ms?: number; always?: boolean; error?: string; reason?: string }[];
  files: { file: string; ms: number }[];
}

/** Runs tests/e2e/run.mjs once: in `tree`, with STEP_FILES unless `units` is null. */
function runSteps(tree: string, browser: string, units: string[] | null, label: string, log: fs.WriteStream): Promise<{ code: number | null; run: RunFile | null; tail: string[] }> {
  const results = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-steps-')), 'run.json');
  // The plan says what runs: not a STEPS or STEP_FILES of the caller's.
  const { STEPS: _s, STEP_FILES: _f, ...inherited } = process.env;
  const childEnv = { ...inherited, BROWSER: browser, RESULTS: results, ...(units ? { STEP_FILES: units.join(',') } : {}) };
  const child = spawn(process.execPath, ['tests/e2e/run.mjs'], { cwd: tree, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const tail: string[] = [];
  let partial = '';
  const out = (d: Buffer) => {
    const text = partial + d;
    const parts = text.split('\n');
    partial = parts.pop() as string;
    for (const line of parts) {
      log.write(`${label} ${line}\n`);
      if (/^(ok|FAIL|chromium|firefox|webkit) /.test(line)) console.log(`${label} ${line}`);
      tail.push(line);
      if (tail.length > 40) tail.shift();
    }
  };
  child.stdout.on('data', out);
  child.stderr.on('data', out);
  return new Promise((resolve) =>
    child.on('close', (code) => {
      let r: RunFile | null = null;
      try {
        r = JSON.parse(fs.readFileSync(results, 'utf8')) as RunFile;
      } catch {}
      fs.rmSync(path.dirname(results), { recursive: true, force: true });
      resolve({ code, run: r, tail });
    }),
  );
}

/** A tree for the lane without demo/apps: this one when it has none, else a copy of it, built. */
async function treeWithoutApps(log: fs.WriteStream): Promise<string> {
  if (!apps(root)) return root;
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-noapps-'));
  copyTree(root, tree);
  if (!(await build(tree, log))) throw new Error(`the build in ${tree} failed`);
  return tree;
}

/** Runs `cmd` in `cwd`, its output into `log`; whether it succeeded. */
function logged(cmd: string[], cwd: string, log: fs.WriteStream): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => log.write(d));
    child.stderr.on('data', (d) => log.write(d));
    child.on('close', (code) => resolve(code === 0));
  });
}

function build(tree: string, log: fs.WriteStream): Promise<boolean> {
  console.log(`build: node scripts/build.mjs (${tree === root ? 'this tree' : tree})`);
  return logged([process.execPath, 'scripts/build.mjs'], tree, log);
}

/** Where the last node.jsexe build of this tree says what it was built from and what it made. */
const NODE_STAMP = path.join(root, 'node_modules/.cache/h5box-regress/node.json');

/** node.jsexe and npm.tar.gz in demo/apps built from this tree, as regress:docker builds them in its cache (scripts/regress-node.ts). */
async function nodePrograms(log: fs.WriteStream): Promise<boolean> {
  const dir = path.join(root, 'demo/apps');
  if (!apps(root)) {
    console.log('build: no demo/apps, so no node.jsexe: the tests that need its programs skip');
    return true;
  }
  const key = nodeKey(root, dir, process.version);
  const made = () => digest(filesUnder(dir, NODE_OUTPUTS));
  let last: { key?: string; made?: string } = {};
  try {
    last = JSON.parse(fs.readFileSync(NODE_STAMP, 'utf8'));
  } catch {}
  if (last.key === key && last.made === made()) {
    console.log(`build: node.jsexe ${key} is built from this tree`);
    return true;
  }
  console.log(`build: node.jsexe ${key} (tools/nodejs/build.mjs into demo/apps)`);
  if (!(await logged(NODE_BUILD, root, log))) return false;
  fs.mkdirSync(path.dirname(NODE_STAMP), { recursive: true });
  fs.writeFileSync(NODE_STAMP, `${JSON.stringify({ key, made: made() })}\n`);
  return true;
}

/** Runs `fn` on each of `items`, at most `n` at once; the results in the order of `items`. */
export async function inPool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return results;
}

/** A browser lane: its step units in `shards` pages, `pages` of them at once (a new browser each), the shards' outcomes merged. */
async function browserLane(lane: Lane, units: string[] | null, shards: number, pages: number, times: Map<string, number> | undefined, log: fs.WriteStream): Promise<LaneResult> {
  const t0 = performance.now();
  const browser = lane.split(':')[1];
  const tree = lane.startsWith('e2e-noapps') ? await treeWithoutApps(log) : root;
  try {
    const all = [...fs.readdirSync(path.join(tree, STEPS_DIR)).filter((f) => f.endsWith('.mjs')), OWN_STEPS].sort();
    const lists = shards <= 1 ? [units] : shard(units ?? all, shards, times);
    const runs = await inPool(lists, pages, async (list, i) => ({ ...(await runSteps(tree, browser, list, `[${lane}${lists.length > 1 ? ` ${i + 1}/${lists.length}` : ''}]`, log)), units: list ?? all }));
    return mergeRuns(lane, runs, Math.round(performance.now() - t0), { ...env(tree), browser, shards: lists.length, pages: Math.min(pages, lists.length) });
  } finally {
    if (tree !== root) fs.rmSync(tree, { recursive: true, force: true });
  }
}

/** The last step of run.mjs (always): a run that has it got to its end (tests/unit/regress-rerun.test.ts checks it is). */
export const LAST_CHECK = 'no errors were logged to the browser console';

/**
 * One result of a browser lane's runs: each step by its file and name (the `always` ones ran in every shard); a run that
 * failed leaves of its `units` those that may not have run to their end unfinished (LaneResult.unfinished).
 */
export function mergeRuns(lane: Lane, runs: { code: number | null; run: RunFile | null; tail: string[]; units?: string[] }[], ms: number, laneEnv: LaneResult['env']): LaneResult {
  const steps = new Map<string, RunFile['steps'][number]>();
  const files = new Map<string, number>();
  const crashes: LaneResult['failures'] = [];
  const unfinished = new Set<string>();
  const stoppedIn = new Set<string>();
  const pageWide: string[] = [];
  const notes: string[] = [];
  const rank = { fail: 2, ok: 1, skip: 0 };
  runs.forEach((r, i) => {
    const seen = new Map<string, number>();
    for (const s of r.run?.steps ?? []) {
      // A name can come twice in a file: its n-th time is the same step in every shard.
      const base = `${s.file}\0${s.name}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      const key = `${base}\0${n}`;
      const before = steps.get(key);
      if (!before || rank[s.status] > rank[before.status]) steps.set(key, s);
      if (s.file === OWN_STEPS && !s.always && s.status !== 'skip') files.set(OWN_STEPS, (files.get(OWN_STEPS) ?? 0) + (s.ms ?? 0));
    }
    for (const f of r.run?.files ?? []) files.set(f.file, f.ms);
    const failedSteps = (r.run?.steps ?? []).some((s) => s.status === 'fail');
    const crash = r.code !== 0 && !failedSteps ? `run ${i + 1}: exited with ${r.code} and no failed step` : undefined;
    if (crash) crashes.push({ file: OWN_STEPS, name: crash, error: r.tail.slice(-20).join('\n'), page: true });
    if (r.code !== 0) {
      const own = r.run?.steps ?? [];
      const units = r.units ?? [];
      const ended = own.some((s) => s.always && s.file === OWN_STEPS && s.name === LAST_CHECK);
      // A step file is in run.files once it started, whether or not it threw outside its steps.
      const started = (r.run?.files ?? []).map((f) => f.file);
      const checks = own.filter((s) => s.status === 'fail' && s.always);
      // Checks before the page's other steps are its start; those after them look back at what the steps did.
      const other = own.findIndex((s) => !s.always);
      const start = checks.some((s) => other < 0 || own.indexOf(s) < other);
      const whole = !!crash || checks.length > 0;
      if (crash || start || (checks.length && !own.some((s) => s.status === 'fail' && !s.always))) pageWide.push(crash ?? `run ${i + 1}: ${checks.map((s) => s.name).join('; ')}`);
      // Past its step files (run.mjs's steps after the last step file's), it stopped in none of them; the last runs again
      // all the same, as what the page died of may be on it.
      const last = own.findLastIndex((s) => s.file !== OWN_STEPS);
      const past = last >= 0 && own.slice(last + 1).some((s) => s.file === OWN_STEPS);
      const stopped = whole || ended || past ? [] : started.slice(-1);
      const suspect = whole ? [...units, OWN_STEPS] : ended ? [] : [...units.filter((u) => u === OWN_STEPS || !started.includes(u)), ...started.slice(-1)];
      for (const u of suspect) unfinished.add(u);
      for (const u of stopped) stoppedIn.add(u);
    }
  });
  const failures = [...[...steps.values()].filter((s) => s.status === 'fail').map((s) => ({ file: s.file, name: s.name, error: short(s.error ?? ''), ...(s.always ? { page: true as const } : {}) })), ...crashes];
  const count = (status: string) => [...steps.values()].filter((s) => s.status === status).length;
  if (!laneEnv.apps) notes.push('demo/apps is not there: the steps that need its programs did not run');
  return {
    lane,
    ok: failures.length === 0,
    recordOnly: RECORD_ONLY.includes(lane),
    ms,
    counts: { ...emptyCounts(), passed: count('ok'), failed: count('fail'), skipped: count('skip') },
    files: [...files].map(([file, t]) => {
      const own = [...steps.values()].filter((s) => s.file === file);
      return { file, ms: t, passed: own.filter((s) => s.status === 'ok').length, failed: own.filter((s) => s.status === 'fail').length, skipped: own.filter((s) => s.status === 'skip').length };
    }),
    failures,
    skips: [...steps.values()].filter((s) => s.status === 'skip' && s.reason).map((s) => ({ file: s.file, name: s.name, reason: s.reason!, group: false })),
    cases: [...steps.values()].map((s) => ({ file: s.file, name: s.name, status: s.status })),
    notes,
    ...(unfinished.size ? { unfinished: [...unfinished].sort() } : {}),
    ...(stoppedIn.size ? { stoppedIn: [...stoppedIn].sort() } : {}),
    ...(pageWide.length ? { pageWide } : {}),
    env: { ...laneEnv, browser: `${runs[0]?.run?.browser ?? lane.split(':')[1]} ${runs[0]?.run?.version ?? ''}`.trim() },
  };
}

// --- running failed files again ---

/** A lane runs its failed files again, once, when at most this many failed (failedFirst): more are likely broken, not flaky. */
export const RERUN_AT_MOST = 5;

/**
 * What failed the first time in the results of a lane (one, or its shards), as RERUN_AT_MOST counts it: the files with a
 * failed test or step or a page stopped in them (stoppedIn), and the pages that count as failed as a whole (pageWide);
 * a failure of a whole page (`page`) counts with its page, not as a file. The other unfinished files (not started,
 * run.mjs's steps after the step files) run again, uncounted. Of a result as it ran, or after a run again: the failures
 * not marked `rerun`, and those of passedOnRerun.
 */
export function failedFirst(rs: LaneResult[]): { files: string[]; pages: number; count: number; what: string } {
  const files = new Set<string>();
  let pages = 0;
  for (const r of rs) {
    pages += r.pageWide?.length ?? 0;
    const failed = [...r.failures.filter((f) => !f.rerun), ...(r.passedOnRerun ?? []).flatMap((p) => p.failures.map((f) => ({ ...f, file: p.file })))];
    for (const f of failed) if (f.file && !f.page) files.add(f.file);
    for (const f of r.stoppedIn ?? []) files.add(f);
  }
  const n = (k: number, what: string) => (k ? [`${k} ${what}${k === 1 ? '' : 's'}`] : []);
  const what = [...n(files.size, 'file'), ...n(pages, 'whole page')].join(' and ');
  return { files: [...files].sort(), pages, count: files.size + pages, what };
}

/**
 * `first` with its failed files (and its unfinished step files) run again by `again`, when a few failed; as it is
 * when it passed, when a failure has no file, or when more than RERUN_AT_MOST failed. When running them again
 * throws, `first` with a note.
 */
export async function rerun(first: LaneResult, again: (files: string[]) => Promise<LaneResult>): Promise<LaneResult> {
  if (first.ok || first.failures.some((f) => !f.file)) return first;
  const files = [...new Set([...first.failures.map((f) => f.file), ...(first.unfinished ?? [])])].sort();
  if (!files.length) return first;
  const failed = failedFirst([first]);
  const rest = files.filter((f) => !failed.files.includes(f)).length;
  if (failed.count > RERUN_AT_MOST) return { ...first, notes: [...first.notes, `${failed.what} failed, more than ${RERUN_AT_MOST}${rest ? ` (and ${rest} that may not have run to their end)` : ''}: none ran again`] };
  console.log(`[${first.lane}] running again: ${files.join(', ')}`);
  let second: LaneResult;
  try {
    second = await again(files);
  } catch (err) {
    return { ...first, notes: [...first.notes, `running ${files.join(', ')} again failed: ${short(String((err as Error)?.stack ?? err), 5)}`] };
  }
  return mergeRerun(first, second, files);
}

type Counted = Pick<LaneResult['files'][number], 'passed' | 'failed' | 'skipped'>;

/**
 * The result of a lane whose `files` ran again (`again`): theirs from that run, the others' as they were. A file passed
 * when it ran again to its end with no failure (passedOnRerun, with its first failures); one that did not keeps its first
 * failures besides those of the run again. The lane passes when nothing outside `files` failed and the run again passed.
 */
export function mergeRerun(first: LaneResult, again: LaneResult, files: string[]): LaneResult {
  const set = new Set(files);
  const ranAgain = (x: { file: string }) => set.has(x.file);
  const kept = (x: { file: string }) => !set.has(x.file);
  const failedAgain = new Set([...again.failures.map((f) => f.file), ...(again.unfinished ?? [])]);
  const ran = new Set([...again.cases.map((c) => c.file), ...again.files.map((f) => f.file)]);
  const passed = files.filter((f) => ran.has(f) && !failedAgain.has(f));
  const failures = [
    ...first.failures.filter((f) => !passed.includes(f.file)),
    ...again.failures.map((f) => ({ ...f, rerun: true as const })),
    ...files.filter((f) => !ran.has(f) && !again.failures.some((x) => x.file === f)).map((file) => ({ file, name: 'did not run when run again', error: '', rerun: true as const })),
  ];
  const skips = [...first.skips.filter(kept), ...again.skips.filter(ranAgain)];
  const cases = [...first.cases.filter(kept), ...again.cases.filter(ranAgain)];
  const n = (list: { status: string }[], status: string) => list.filter((c) => c.status === status).length;
  // A browser lane counts its steps (mergeRuns); a Node lane takes node:test's counts, less a file's first and plus its
  // second (from its cases when node:test has no counts of the file: it ended before it could say).
  const of = (r: LaneResult, f: string): Counted => {
    const own = r.cases.filter((c) => c.file === f);
    return r.files.find((x) => x.file === f) ?? { passed: n(own, 'ok'), failed: n(own, 'fail'), skipped: n(own, 'skip') };
  };
  const node = (k: keyof Counted) => first.counts[k] + files.reduce((t, f) => t - of(first, f)[k] + of(again, f)[k], 0);
  const browser = first.lane.startsWith('e2e');
  const firstMs = new Map(first.files.map((f) => [f.file, f.ms]));
  return {
    ...first,
    ok: failures.length === 0 && again.ok,
    ms: first.ms + again.ms,
    counts: {
      passed: browser ? n(cases, 'ok') : node('passed'),
      failed: browser ? n(cases, 'fail') : node('failed'),
      skipped: browser ? n(cases, 'skip') : node('skipped'),
      todo: first.counts.todo - n(first.cases.filter(ranAgain), 'todo') + n(again.cases.filter(ranAgain), 'todo'),
      // A cancelled test fails its file (nodeLane), and every failed file ran again.
      cancelled: again.counts.cancelled,
      skippedGroups: skips.filter((s) => s.group).length,
    },
    // A file's time is that of the first run, with the others (the times order and shard the next run).
    files: [...first.files.filter(kept), ...again.files.filter(ranAgain).map((f) => ({ ...f, ms: firstMs.get(f.file) ?? f.ms }))].sort((a, b) => a.file.localeCompare(b.file)),
    failures,
    skips,
    cases,
    notes: [...new Set([...first.notes, ...again.notes])],
    unfinished: again.unfinished,
    passedOnRerun: passed.map((file) => ({ file, failures: first.failures.filter((x) => x.file === file).map(({ name, error, page }) => ({ name, error, ...(page ? { page } : {}) })) })),
  };
}

// --- results ---

/** Prints the tests or steps that ran (passed or failed) in one result file and not in the other. */
function compare(a: string, b: string): boolean {
  const ran = (f: string) => {
    const r = JSON.parse(fs.readFileSync(f, 'utf8')) as LaneResult;
    const keys = r.cases.filter((c) => c.status === 'ok' || c.status === 'fail').map((c) => `${c.file}: ${c.name}`);
    return { lane: r.lane, keys: new Set(keys), n: keys.length };
  };
  const [x, y] = [ran(a), ran(b)];
  const only = (p: typeof x, q: typeof x) => [...p.keys].filter((k) => !q.keys.has(k));
  const [onlyA, onlyB] = [only(x, y), only(y, x)];
  console.log(`${a} (${x.lane}): ${x.n} ran; ${b} (${y.lane}): ${y.n} ran`);
  for (const k of onlyA) console.log(`  only in the first: ${k}`);
  for (const k of onlyB) console.log(`  only in the second: ${k}`);
  console.log(onlyA.length + onlyB.length ? 'they differ' : 'the same tests ran');
  return onlyA.length + onlyB.length === 0;
}

function readResults(paths: string[]): { results: LaneResult[]; planned: Plan | null } {
  const results: LaneResult[] = [];
  let planned: Plan | null = null;
  for (const p of paths) {
    const files = fs.statSync(p).isDirectory() ? fs.readdirSync(p).filter((f) => f.endsWith('.json')).map((f) => path.join(p, f)) : [p];
    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (path.basename(f) === 'plan.json') planned = data as Plan;
      else if (LANES.includes(data.lane)) results.push(data as LaneResult);
    }
  }
  results.sort((a, b) => LANES.indexOf(a.lane) - LANES.indexOf(b.lane));
  return { results, planned };
}

/** Prints the table of `results` and returns whether the run passed (record-only lanes aside). */
export function summarize(results: LaneResult[], planned: Plan | null): boolean {
  const pad = (s: string | number, n: number) => String(s).padStart(n);
  console.log(`\n${'lane'.padEnd(22)}${pad('passed', 8)}${pad('failed', 8)}${pad('skipped', 9)}${pad('groups skipped', 16)}${pad('time', 9)}  result`);
  for (const r of results) {
    const c = r.counts;
    const verdict = r.ok ? 'ok' : r.recordOnly ? 'failed (record only)' : 'FAILED';
    const extra = [r.env.jobs ? `${r.env.jobs} jobs` : '', r.env.shards && r.env.shards > 1 ? `${r.env.shards} shards${r.env.pages && r.env.pages < r.env.shards ? `, ${r.env.pages} at once` : ''}` : '', r.env.browser ?? ''].filter(Boolean).join(', ');
    console.log(`${r.lane.padEnd(22)}${pad(c.passed, 8)}${pad(c.failed, 8)}${pad(c.skipped, 9)}${pad(c.skippedGroups, 16)}${pad(seconds(r.ms), 9)}  ${verdict}${extra ? ` (${extra})` : ''}`);
  }
  const missing = (planned?.lanes ?? []).filter((l) => !results.some((r) => r.lane === l.lane));
  for (const m of missing) console.log(`${m.lane.padEnd(22)}${'no result file'.padStart(41)}${m.recordOnly ? '  (record only)' : '  FAILED'}`);
  for (const r of results) {
    for (const f of r.failures) console.log(`\n${r.lane}: FAIL${f.rerun ? ' (run again)' : ''} ${f.file}: ${f.name}\n    ${f.error.split('\n').join('\n    ')}`);
  }
  // Those that failed the first time (a failure, or their page stopped in them): a third time on main in a week makes a
  // task of one (docs/testing.md). And those a page did not get to, or may not have run to their end, the first time.
  const ranAgain = results.flatMap((r) => (r.passedOnRerun ?? []).map((p) => ({ ...p, lane: r.lane, stopped: !!r.stoppedIn?.includes(p.file) })));
  const flaky = ranAgain.filter((p) => p.failures.length || p.stopped);
  const finished = ranAgain.filter((p) => !p.failures.length && !p.stopped);
  if (flaky.length) {
    console.log(`\npassed when run again (${flaky.length}):`);
    for (const p of flaky) {
      console.log(`  ${p.lane}: ${p.file}${p.failures.length ? '' : ' (its page stopped in it the first time)'}`);
      for (const f of p.failures) console.log(`    the first time: ${f.name}\n      ${short(f.error, 6).split('\n').join('\n      ')}`);
    }
  }
  if (finished.length) {
    console.log(`\nmay not have run to their end the first time, passed when run again (${finished.length}):`);
    for (const lane of new Set(finished.map((p) => p.lane))) console.log(`  ${lane}: ${finished.filter((p) => p.lane === lane).map((p) => p.file).join(', ')}`);
  }
  const reasons = new Map<string, number>();
  for (const r of results) {
    for (const s of r.skips) {
      const key = `${r.lane}: ${s.group ? `group "${s.name}"` : 'test'} skipped: ${s.reason || '(no reason)'}`;
      reasons.set(key, (reasons.get(key) ?? 0) + 1);
    }
  }
  if (reasons.size) console.log(`\nskipped:\n${[...reasons].map(([k, n]) => `  ${k}${n > 1 ? ` (${n})` : ''}`).join('\n')}`);
  for (const r of results) for (const n of r.notes) console.log(`note: ${r.lane}: ${n}`);
  const failed = [...results.filter((r) => !r.ok && !r.recordOnly).map((r) => r.lane), ...missing.filter((m) => !m.recordOnly).map((m) => m.lane)];
  const again = [flaky.length ? `, ${flaky.length} passed only when run again` : '', finished.length ? `, ${finished.length} may not have run to their end the first time` : ''].join('');
  console.log(`\nresult: ${failed.length ? `FAILED (${failed.join(', ')})` : results.length ? 'passed' : 'nothing ran'}${again}`);
  return failed.length === 0;
}

// --- replay ---

/** Estimated time of a lane's files: the sum, and the longest of `parallel` queues. */
function estimate(times: Map<string, number> | undefined, files: string[] | null, parallel: number): { sum: number; wall: number } | null {
  if (!times) return null;
  const chosen = files ?? [...times.keys()];
  const ts = chosen.map((f) => times.get(f) ?? 0).sort((a, b) => b - a);
  const queues = Array(Math.max(1, parallel)).fill(0);
  for (const t of ts) queues[queues.indexOf(Math.min(...queues))] += t;
  return { sum: ts.reduce((a, b) => a + b, 0), wall: Math.max(...queues) };
}

async function replay(ranges: string[], timesIn: string, jobs: number, json: boolean): Promise<void> {
  const times = Object.fromEntries(LANES.map((l) => [l, earlierTimes(timesIn, l)])) as Record<Lane, Map<string, number> | undefined>;
  const pageCost = readTimes(timesIn, 'e2e:chromium')?.page ?? 0;
  const rows = [];
  for (const range of ranges) {
    const [from, to] = range.split('..');
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-replay-'));
    try {
      execFileSync('sh', ['-c', 'git archive "$1" | tar -x -C "$2"', 'sh', to, tree], { cwd: root });
      fs.symlinkSync(fs.realpathSync(path.join(root, 'node_modules')), path.join(tree, 'node_modules'));
      const graph = await buildGraph(tree);
      const changed = lines(git('diff', '--name-only', '--no-renames', from, to));
      const p = plan(graph, changed, 'affected', textAt(from));
      const lane = (l: Lane) => p.lanes.find((x) => x.lane === l);
      const count = (l: Lane) => {
        const x = lane(l);
        return x === undefined ? 0 : x.files === null ? (l.startsWith('e2e') ? graph.steps.length : graph.tests[l as NodeLane].length) : x.files.length;
      };
      const est = (l: Lane, parallel: number) => {
        if (!lane(l)) return { sum: 0, wall: 0 };
        const e = estimate(times[l], lane(l)?.files ?? null, parallel);
        return e && l.startsWith('e2e') ? { sum: e.sum + pageCost, wall: e.wall + pageCost } : e;
      };
      rows.push({
        range,
        changed: changed.length,
        unknown: p.unknown,
        typecheck: !!lane('typecheck'),
        unit: count('unit'),
        integration: count('integration'),
        steps: count('e2e:chromium'),
        stepsAll: lane('e2e:chromium')?.files === null,
        estimate: { unit: est('unit', os.availableParallelism() - 1), integration: est('integration', jobs), chromium: est('e2e:chromium', 1) },
        plan: p,
      });
    } finally {
      fs.rmSync(tree, { recursive: true, force: true });
    }
  }
  if (json) {
    console.log(JSON.stringify(rows, null, 1));
    return;
  }
  const s = (e: { sum: number; wall: number } | null) => (e ? `${Math.round(e.wall / 1000)} s` : '?');
  console.log(`range                 changed  unit  integration  steps   est. unit  integration (${jobs} jobs)  chromium (1 page)  not covered`);
  for (const r of rows) {
    console.log(
      `${r.range.padEnd(22)}${String(r.changed).padStart(7)}${String(r.unit).padStart(6)}${String(r.integration).padStart(13)}${`${r.steps}${r.stepsAll ? ' (all)' : ''}`.padStart(11)}${s(r.estimate.unit).padStart(12)}${s(r.estimate.integration).padStart(25)}${s(r.estimate.chromium).padStart(19)}  ${r.unknown.join(' ')}`,
    );
  }
}

// --- the command ---

async function main(): Promise<number> {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      plan: { type: 'boolean' },
      json: { type: 'boolean' },
      since: { type: 'string' },
      changed: { type: 'string' },
      'plan-file': { type: 'string' },
      lane: { type: 'string', multiple: true },
      jobs: { type: 'string' },
      shards: { type: 'string' },
      pages: { type: 'string' },
      times: { type: 'string' },
      parallel: { type: 'boolean' },
      out: { type: 'string' },
      'no-build': { type: 'boolean' },
      'no-rerun': { type: 'boolean' },
    },
  });
  const out = o.out ? given(o.out) : path.join(root, '.regress');
  const jobs = Number(o.jobs ?? DEFAULT_JOBS);
  const shards = Number(o.shards ?? 1);
  const pages = Number(o.pages ?? shards);
  const timesIn = o.times ? given(o.times) : path.join(out, 'times');
  const [command, ...rest] = positionals;
  if (command === 'summary') {
    const from = rest.length ? rest.map(given) : [out];
    const { results, planned } = readResults(from);
    // A wrong directory must not read as a run that passed.
    if (!results.length && !planned) throw new Error(`no result files and no plan.json in ${from.join(', ')}`);
    return summarize(results, planned) ? 0 : 1;
  }
  if (command === 'compare') {
    if (rest.length !== 2) throw new Error('compare <result.json> <result.json>');
    return compare(given(rest[0]), given(rest[1])) ? 0 : 1;
  }
  if (command === 'replay') {
    await replay(rest, timesIn, jobs, !!o.json);
    return 0;
  }
  if (command !== undefined && command !== 'affected' && command !== 'full') throw new Error(`unknown command ${command}: affected, full, summary, compare or replay`);
  const tier: Tier = command === 'full' ? 'full' : 'affected';

  let p: Plan;
  let source: string;
  if (o['plan-file']) {
    p = checkPlan(JSON.parse(fs.readFileSync(given(o['plan-file']), 'utf8')));
    source = `from ${o['plan-file']}`;
  } else {
    let changed: string[];
    let before: ((file: string) => string | undefined) | undefined;
    if (o.changed) [changed, source] = [lines(fs.readFileSync(given(o.changed), 'utf8')), `listed in ${o.changed}`];
    else if (tier === 'full') [changed, source] = [[], ''];
    else {
      const since = o.since ?? 'origin/main';
      const c = changedSince(since);
      [changed, source, before] = [c.changed, `since ${since}`, textAt(c.base)];
    }
    try {
      p = plan(await buildGraph(root), changed, tier, before);
    } catch (err) {
      const why = `the import graph failed: ${String(err).split('\n')[0]}`;
      console.error(`regress: ${why}`);
      p = planWithoutGraph(changed, tier, why);
    }
  }
  const only = o.lane?.flatMap((l) => l.split(',')) ?? null;
  for (const l of only ?? []) if (!LANES.includes(l as Lane)) throw new Error(`--lane ${l}: one of ${LANES.join(', ')}`);
  const lanes = p.lanes.filter((l) => !only || only.includes(l.lane));
  if (o.plan) {
    if (o.json) console.log(JSON.stringify(p, null, 1));
    else printPlan(p, source);
    return 0;
  }
  const heap = withoutHeapSizes(process.env.NODE_OPTIONS ?? '');
  if (heap.dropped.length) {
    process.env.NODE_OPTIONS = heap.options;
    console.log(`note: the lanes run without ${heap.dropped.join(' ')} of NODE_OPTIONS, with V8's own heap limits, as in regress:docker's containers`);
  }
  for (const [k, v] of Object.entries(PLAYWRIGHT_SHELL)) process.env[k] ??= v;
  printPlan(p, source);
  fs.mkdirSync(out, { recursive: true });
  // With --plan-file each lane may run elsewhere into the same directory: the plan file is the caller's to put there.
  if (!o['plan-file']) fs.writeFileSync(path.join(out, 'plan.json'), `${JSON.stringify({ ...p, lanes }, null, 1)}\n`);
  // Earlier runs' times order the files and split the shards: read before this run's are merged in.
  const times = new Map(lanes.map((l) => [l.lane, earlierTimes(timesIn, l.lane)]));
  for (const l of lanes) fs.rmSync(path.join(out, laneFile(l.lane)), { force: true });
  const logOf = (name: string) => fs.createWriteStream(path.join(out, `${name.replace(':', '.')}.log`));
  // The lanes that run tests in this tree run demo/apps's node.jsexe built from it; every browser lane that runs here
  // needs its build (e2e-noapps builds a copy when this tree has demo/apps). In this order, as in regress:docker.
  const tests = lanes.some((l) => l.lane !== 'typecheck' && !l.lane.startsWith('e2e-noapps'));
  const here = lanes.some((l) => l.lane.startsWith('e2e:') || (l.lane.startsWith('e2e-noapps') && !apps(root)));
  for (const [name, needed, make] of [
    // The npm packages some tests run in a box, as regress:docker's preparing step fetches them (those there are kept).
    ['fixtures', tests, (log: fs.WriteStream) => (console.log('fixtures: node tools/nodejs/fetch-fixtures.mjs'), logged([process.execPath, 'tools/nodejs/fetch-fixtures.mjs'], root, log))],
    ['node', tests, nodePrograms],
    ['build', here, (log: fs.WriteStream) => build(root, log)],
  ] as const) {
    if (!needed || o['no-build']) continue;
    const log = logOf(name);
    const built = await make(log);
    log.end();
    if (!built) {
      console.error(`regress: ${name === 'fixtures' ? 'fetching the fixtures' : 'the build'} failed (${path.join(out, `${name}.log`)})`);
      return 1;
    }
  }
  // A lane's failed files run again, once (rerun).
  const twice = async (files: string[] | null, go: (files: string[] | null) => Promise<LaneResult>) => {
    const first = await go(files);
    return o['no-rerun'] ? first : rerun(first, go);
  };
  const runLane = async (l: (typeof lanes)[number]): Promise<void> => {
    const log = logOf(l.lane);
    let r: LaneResult;
    try {
      if (l.lane === 'typecheck') r = await typecheck();
      else if (l.lane === 'unit' || l.lane === 'integration') {
        const [lane, dir] = [l.lane, NODE_TESTS[l.lane].dir];
        const all = l.files ?? fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts')).map((f) => `${dir}/${f}`).sort();
        r = await twice(all, (files) => nodeLane(lane, files ?? all, jobs, times.get(lane), log));
      } else r = await twice(l.files, (files) => browserLane(l.lane, files, shards, pages, times.get(l.lane), log));
    } catch (err) {
      const error = short(String((err as Error)?.stack ?? err));
      r = { lane: l.lane, ok: false, recordOnly: l.recordOnly, ms: 0, counts: { ...emptyCounts(), failed: 1 }, files: [], failures: [{ file: '', name: 'the lane did not run', error }], skips: [], cases: [], notes: [], env: env() };
    } finally {
      log.end();
    }
    fs.writeFileSync(path.join(out, laneFile(l.lane)), `${JSON.stringify(r, null, 1)}\n`);
    keepTimes(timesIn, r);
    console.log(`[${l.lane}] ${r.ok ? 'passed' : 'FAILED'}: ${r.counts.passed} passed, ${r.counts.failed} failed, ${r.counts.skipped} skipped in ${seconds(r.ms)}`);
  };
  if (o.parallel) await Promise.all(lanes.map(runLane));
  else for (const l of lanes) await runLane(l);
  const { results } = readResults([out]);
  return summarize(results.filter((r) => lanes.some((l) => l.lane === r.lane)), { ...p, lanes }) ? 0 : 1;
}

if (import.meta.main) {
  process.chdir(root);
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(`regress: ${(err as Error).message}`);
    process.exitCode = 2;
  }
}
