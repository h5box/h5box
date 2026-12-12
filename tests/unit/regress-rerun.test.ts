// npm run regress runs a lane's failed files again, once (scripts/regress.ts rerun, docs/testing.md "失败的归类"):
// what a run again makes of the result file and the summary, with --no-rerun and with too many failed files, on test
// files of a small tree of its own; and where regress:docker runs e2e-noapps:chromium (scripts/regress-docker.ts).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FIRST_FREE, LAYOUT, laneOptions, runSlots, slotsFor, type Lane as DockerLane } from '../../scripts/regress-docker.ts';
import { OWN_STEPS, shard } from '../../scripts/regress-plan.ts';
import { LAST_CHECK, RERUN_AT_MOST, mergeRuns, rerun, type LaneResult, type RunFile } from '../../scripts/regress.ts';

const root = path.join(import.meta.dirname, '../..');

type Status = 'ok' | 'fail' | 'skip';
/** A lane's result with these files' tests (one test each, named after its file). */
const result = (lane: LaneResult['lane'], tests: Record<string, Status>, ms = 100): LaneResult => {
  const entries = Object.entries(tests);
  const n = (s: Status) => entries.filter(([, x]) => x === s).length;
  const failures = entries.filter(([, s]) => s === 'fail').map(([file]) => ({ file, name: `${file} test`, error: `${file} failed (${ms})` }));
  return {
    lane,
    ok: failures.length === 0,
    recordOnly: lane === 'e2e:webkit',
    ms,
    counts: { passed: n('ok'), failed: n('fail'), skipped: n('skip'), todo: 0, cancelled: 0, skippedGroups: 0 },
    files: entries.map(([file, s]) => ({ file, ms, passed: s === 'ok' ? 1 : 0, failed: s === 'fail' ? 1 : 0, skipped: s === 'skip' ? 1 : 0 })),
    failures,
    skips: entries.filter(([, s]) => s === 'skip').map(([file]) => ({ file, name: `${file} test`, reason: 'no fixture', group: false })),
    cases: entries.map(([file, status]) => ({ file, name: `${file} test`, status })),
    notes: [],
    env: { node: 'v', cpus: 1, apps: 1 },
  };
};
/** `again` for rerun(), which notes what it was asked to run. */
const runs = (outcome: (files: string[]) => LaneResult) => {
  const asked: string[][] = [];
  return { asked, again: async (files: string[]) => (asked.push(files), outcome(files)) };
};

describe('regress: failed files run again, once', () => {
  it('a file that passes the second time: the lane passes, the file is listed with its first failure', async () => {
    const first = result('unit', { 'a.test.ts': 'fail', 'b.test.ts': 'ok', 'c.test.ts': 'skip' }, 300);
    const { asked, again } = runs(() => result('unit', { 'a.test.ts': 'ok' }, 50));
    const r = await rerun(first, again);
    assert.deepEqual(asked, [['a.test.ts']]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.failures, []);
    assert.deepEqual(r.passedOnRerun, [{ file: 'a.test.ts', failures: [{ name: 'a.test.ts test', error: 'a.test.ts failed (300)' }] }]);
    assert.deepEqual(r.counts, { passed: 2, failed: 0, skipped: 1, todo: 0, cancelled: 0, skippedGroups: 0 });
    assert.deepEqual(r.cases.map((c) => [c.file, c.status]).sort(), [['a.test.ts', 'ok'], ['b.test.ts', 'ok'], ['c.test.ts', 'skip']]);
    assert.deepEqual(r.skips.map((s) => s.file), ['c.test.ts']);
    // The files' times stay those of the first run (they order the next one); the lane took both runs.
    assert.deepEqual(r.files.map((f) => [f.file, f.ms, f.passed, f.failed]), [['a.test.ts', 300, 1, 0], ['b.test.ts', 300, 1, 0], ['c.test.ts', 300, 0, 0]]);
    assert.equal(r.ms, 350);
  });

  it('a file that fails again: the lane fails with both runs’ failures', async () => {
    const first = result('integration', { 'a.test.ts': 'fail', 'b.test.ts': 'fail', 'c.test.ts': 'ok' }, 300);
    const r = await rerun(first, async () => result('integration', { 'a.test.ts': 'fail', 'b.test.ts': 'ok' }, 50));
    assert.equal(r.ok, false);
    assert.deepEqual(
      r.failures.map((f) => [f.file, f.error, !!f.rerun]),
      [['a.test.ts', 'a.test.ts failed (300)', false], ['a.test.ts', 'a.test.ts failed (50)', true]],
    );
    assert.deepEqual(r.passedOnRerun?.map((p) => p.file), ['b.test.ts']);
    assert.deepEqual([r.counts.passed, r.counts.failed], [2, 1]);
  });

  it(`more than ${RERUN_AT_MOST} failed files run not again: the lane fails as it did, and says why`, async () => {
    const tests = Object.fromEntries([...Array(RERUN_AT_MOST + 1).keys()].map((i): [string, Status] => [`f${i}.test.ts`, 'fail']));
    const { asked, again } = runs(() => assert.fail('not run again'));
    const r = await rerun(result('integration', tests), again);
    assert.deepEqual(asked, []);
    assert.equal(r.ok, false);
    assert.equal(r.failures.length, RERUN_AT_MOST + 1);
    assert.deepEqual(r.notes, [`${RERUN_AT_MOST + 1} files failed, more than ${RERUN_AT_MOST}: none ran again`]);
    // As many as that do.
    const five = Object.fromEntries(Object.entries(tests).slice(0, RERUN_AT_MOST));
    const passed = await rerun(result('integration', five), async (files) => result('integration', Object.fromEntries(files.map((f) => [f, 'ok']))));
    assert.equal(passed.ok, true);
  });

  it('a lane that passed, or a failure of no file (the lane did not run), runs nothing again', async () => {
    const { asked, again } = runs(() => assert.fail('not run again'));
    const passed = result('unit', { 'a.test.ts': 'ok' });
    assert.equal(await rerun(passed, again), passed);
    const broken = { ...result('unit', {}), ok: false, failures: [{ file: '', name: 'the lane did not run', error: 'x' }] };
    assert.equal(await rerun(broken, again), broken);
    assert.deepEqual(asked, []);
  });

  it('running again throws (noapps builds its tree again): the first result stays, with a note', async () => {
    const first = result('e2e-noapps:chromium', { 'a.mjs': 'fail', 'b.mjs': 'ok' });
    const r = await rerun(first, async () => {
      throw new Error('the build failed');
    });
    assert.deepEqual({ ...r, notes: [] }, first);
    assert.match(r.notes[0], /^running a\.mjs again failed: Error: the build failed/);
  });

  it('a run again that ends early or leaves a file out passes nothing', async () => {
    const first = result('unit', { 'a.test.ts': 'fail', 'b.test.ts': 'fail' });
    // b.test.ts did not run at all; a.test.ts's file failed in node:test's eyes (a cancelled test) with no failure of its own.
    const again = { ...result('unit', { 'a.test.ts': 'ok' }), ok: false };
    const r = await rerun(first, async () => again);
    assert.equal(r.ok, false);
    assert.deepEqual(r.passedOnRerun?.map((p) => p.file), ['a.test.ts']);
    assert.deepEqual(r.failures.map((f) => [f.file, f.name, !!f.rerun]), [['b.test.ts', 'b.test.ts test', false], ['b.test.ts', 'did not run when run again', true]]);
  });
});

/** run.mjs's own steps (`always` ones in every page; the others where run.mjs is picked, else skipped). */
const BEFORE = [{ name: 'page is cross-origin isolated and boots', always: true }, { name: 'own step 1' }, { name: 'own step 2' }];
const AFTER = [{ name: 'own step after the step files' }, { name: 'the process worker script is downloaded once per boot, not once per process', always: true }, { name: 'own last step' }, { name: LAST_CHECK, always: true }];
/** What a step file does on a page: its step passes or fails, it throws outside its steps, the step hangs (STEP_TIMEOUT, then the run stops), it logs an error to the console. */
type Kind = 'ok' | 'fail' | 'throw' | 'stuck' | 'console' | 'skip';

/**
 * A page of tests/e2e/run.mjs with STEP_FILES=`units`, as it runs: run.mjs's steps before and after the step files, a step
 * file in `files` once it started (its finally), the run ended by a throw outside a step or a hang (Stuck), the console
 * check failing for an error any step file logged; `kind` says what a file does on its n-th page.
 */
function page(units: string[], kind: (file: string) => Kind): { code: number; run: RunFile; tail: string[]; units: string[] } {
  const own = units.includes(OWN_STEPS);
  const steps: RunFile['steps'] = [];
  const files: RunFile['files'] = [];
  let logged = false;
  const add = (s: { name: string; always?: boolean }, status: Status) => steps.push({ file: OWN_STEPS, name: s.name, status, ms: 5, always: !!s.always, ...(status === 'fail' ? { error: 'own' } : {}) });
  const done = () => ({ code: steps.some((x) => x.status === 'fail') || !steps.some((x) => x.name === LAST_CHECK) ? 1 : 0, run: { browser: 'chromium', version: '1', ms: 100, steps, files }, tail: [], units });
  for (const s of BEFORE) add(s, s.always || own ? 'ok' : 'skip');
  for (const file of units.filter((u) => u !== OWN_STEPS).sort()) {
    const k = kind(file);
    files.push({ file, ms: 40 });
    if (k === 'throw') return done();
    steps.push({ file, name: `${file} step`, status: k === 'fail' || k === 'stuck' ? 'fail' : k === 'skip' ? 'skip' : 'ok', ms: 30, ...(k === 'fail' || k === 'stuck' ? { error: `${file} ${k}` } : {}), ...(k === 'skip' ? { reason: 'no fixture' } : {}) });
    if (k === 'stuck') return done();
    if (k === 'console') logged = true;
  }
  for (const s of AFTER) add(s, s.name === LAST_CHECK ? (logged ? 'fail' : 'ok') : s.always || own ? 'ok' : 'skip');
  return done();
}

/** A browser lane of `units` in `shards` pages as regress runs it, each file doing what `kinds` says on its n-th page (the last one after that). */
function lane(kinds: Record<string, Kind[]>) {
  const seen = new Map<string, number>();
  const kind = (f: string) => {
    const n = seen.get(f) ?? 0;
    seen.set(f, n + 1);
    const list = kinds[f] ?? ['ok'];
    return list[Math.min(n, list.length - 1)];
  };
  return (units: string[], shards: number) => mergeRuns('e2e:chromium', shard(units, shards).map((list) => page(list, kind)), 100, { node: 'v', cpus: 1, apps: 1 });
}

describe('regress: run again, a browser lane as run.mjs runs it', () => {
  const all = [OWN_STEPS, 'zz1.mjs', 'zz2.mjs', 'zz3.mjs'];
  const clean = lane({})(all, 1);

  it('run.mjs: its last step is LAST_CHECK, the end of a page', () => {
    const text = fs.readFileSync(path.join(root, 'tests/e2e/run.mjs'), 'utf8');
    const last = text.slice(text.lastIndexOf('await step('));
    assert.ok(last.includes(`'${LAST_CHECK}'`) && last.includes('{ always: true }'), last.slice(0, 200));
  });

  it('a step file that throws outside its steps every time fails the lane (it once passed: run.mjs ran again alone)', async () => {
    const go = lane({ 'zz2.mjs': ['throw'] });
    const units = ['zz1.mjs', 'zz2.mjs', 'zz3.mjs'];
    const first = go(units, 1);
    const r = await rerun(first, async (files) => go(files, 1));
    assert.equal(r.ok, false);
    assert.ok(!r.passedOnRerun?.some((p) => p.file === 'zz2.mjs'), JSON.stringify(r.passedOnRerun));
    assert.ok(r.cases.every((c) => c.file !== 'zz2.mjs'), 'zz2 has no step that ran');
  });

  it('a step file that logs an error to the console every time fails the lane (the check is run.mjs’s)', async () => {
    const go = lane({ 'zz2.mjs': ['console'] });
    const r = await rerun(go(['zz1.mjs', 'zz2.mjs', 'zz3.mjs'], 1), async (files) => go(files, 1));
    assert.equal(r.ok, false);
    assert.deepEqual(r.failures.filter((f) => f.rerun).map((f) => f.name), [LAST_CHECK]);
  });

  it('a page that hangs once in a step file: run.mjs’s steps after the step files run again too, the counts are those of a clean run', async () => {
    const go = lane({ 'zz2.mjs': ['stuck', 'ok'] });
    const first = go(all, 1);
    assert.deepEqual(first.unfinished, [OWN_STEPS, 'zz2.mjs', 'zz3.mjs']);
    const r = await rerun(first, async (files) => go(files, 1));
    assert.equal(r.ok, true);
    assert.deepEqual(r.counts, clean.counts);
    assert.deepEqual(r.cases.map((c) => `${c.file} ${c.name} ${c.status}`).sort(), clean.cases.map((c) => `${c.file} ${c.name} ${c.status}`).sort());
    assert.deepEqual(r.passedOnRerun?.map((p) => [p.file, p.failures.length]), [[OWN_STEPS, 0], ['zz2.mjs', 1], ['zz3.mjs', 0]]);
  });

  it('in shards: failed files in two pages run again in two, the steps of every page and the skips counted once', async () => {
    const units = [OWN_STEPS, ...Array.from({ length: 8 }, (_, i) => `s${i}.mjs`)];
    const kinds = { 's1.mjs': ['fail', 'ok'] as Kind[], 's6.mjs': ['fail', 'ok'] as Kind[], 's3.mjs': ['skip'] as Kind[] };
    const go = lane(kinds);
    const first = go(units, 2);
    const asked: string[][] = [];
    const r = await rerun(first, async (files) => (asked.push(files), go(files, 2)));
    assert.deepEqual(asked, [['s1.mjs', 's6.mjs']]);
    const want = lane({ 's3.mjs': ['skip'] })(units, 2);
    assert.equal(r.ok, true);
    assert.deepEqual(r.counts, want.counts);
    assert.deepEqual(r.skips, want.skips);
    assert.deepEqual(r.passedOnRerun?.map((p) => p.file), ['s1.mjs', 's6.mjs']);
  });

  it('a page that crashes when run again: nothing it had passes', async () => {
    const go = lane({ 'zz2.mjs': ['fail'] });
    const first = go(['zz1.mjs', 'zz2.mjs'], 1);
    const r = await rerun(first, async (files) => mergeRuns('e2e:chromium', [{ code: 1, run: null, tail: ['crashed'], units: files }], 10, { node: 'v', cpus: 1, apps: 1 }));
    assert.equal(r.ok, false);
    assert.deepEqual(r.passedOnRerun, []);
  });

  it('WebKit runs again too, still for the record only', async () => {
    const first = { ...lane({ 'zz1.mjs': ['fail', 'ok'] })(['zz1.mjs'], 1), lane: 'e2e:webkit' as const, recordOnly: true };
    const r = await rerun(first, async (files) => ({ ...lane({})(files, 1), lane: 'e2e:webkit' as const, recordOnly: true }));
    assert.equal(r.ok, true);
    assert.equal(r.recordOnly, true);
  });
});

describe('regress: run again, end to end', () => {
  // A tree of the regress scripts and an integration lane of test files that fail, or fail once (a marker file).
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-rerun-'));
  const tests = path.join(tree, 'tests/integration');
  before(() => {
    fs.mkdirSync(path.join(tree, 'scripts'));
    for (const f of ['scripts/regress.ts', 'scripts/regress-plan.ts', 'scripts/regress-node.ts', 'scripts/tree.ts']) fs.copyFileSync(path.join(root, f), path.join(tree, f));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(tree, 'node_modules'));
    fs.mkdirSync(tests, { recursive: true });
  });
  after(() => fs.rmSync(tree, { recursive: true, force: true }));

  /**
   * Test files, two tests each: 'once' fails its first run only, 'fail' every time; 'cancel' fails the first time and the
   * second its test never settles (node:test cancels it), 'cancelled' never settles; 'load' throws as it loads the first
   * time. Each run of a file adds a line to <name>.runs.
   */
  const write = (files: Record<string, 'ok' | 'once' | 'fail' | 'cancel' | 'cancelled' | 'load'>) => {
    for (const f of fs.readdirSync(tests)) fs.rmSync(path.join(tests, f));
    for (const [name, kind] of Object.entries(files)) {
      const body = [
        "import fs from 'node:fs';",
        "import { it } from 'node:test';",
        `const runs = new URL('./${name}.runs', import.meta.url);`,
        "fs.appendFileSync(runs, 'ran\\n');",
        "const first = fs.readFileSync(runs, 'utf8').length === 4;",
        kind === 'load' ? `if (first) throw new Error('${name} failed to load');` : '',
        `it('${name} other test', () => {});`,
        `it('${name} test', () => {`,
        kind === 'fail' ? `  throw new Error('${name} is broken');` : '',
        kind === 'once' || kind === 'cancel' ? `  if (first) throw new Error('${name} failed the first time');` : '',
        kind === 'cancelled' || kind === 'cancel' ? `  if (${kind === 'cancel' ? '!first' : 'true'}) return new Promise(() => {});` : '',
        '});',
      ];
      fs.writeFileSync(path.join(tests, `${name}.test.ts`), `${body.join('\n')}\n`);
    }
    const files_ = Object.keys(files).map((n) => `tests/integration/${n}.test.ts`);
    const plan = { tier: 'affected', changed: [], unknown: [], quiet: [], lanes: [{ lane: 'integration', files: files_, why: Object.fromEntries(files_.map((f) => [f, ['by hand']])), recordOnly: false }] };
    fs.writeFileSync(path.join(tree, 'plan.json'), JSON.stringify(plan));
  };
  const ranTimes = (name: string) => fs.readFileSync(path.join(tests, `${name}.runs`), 'utf8').split('\n').filter(Boolean).length;
  // Not as a test of this run's: node:test would report the lane's test files to it.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const regress = (...args: string[]) => {
    const out = path.join(tree, 'out');
    fs.rmSync(out, { recursive: true, force: true });
    const r = spawnSync(process.execPath, [path.join(tree, 'scripts/regress.ts'), '--plan-file', path.join(tree, 'plan.json'), '--no-build', '--jobs', '2', '--out', out, ...args], { cwd: tree, env, encoding: 'utf8' });
    const summary = spawnSync(process.execPath, [path.join(tree, 'scripts/regress.ts'), 'summary', out], { cwd: tree, env, encoding: 'utf8' });
    const lane = JSON.parse(fs.readFileSync(path.join(out, 'integration.json'), 'utf8')) as LaneResult;
    return { ...r, summary, lane };
  };

  it('fails once, passes again: exit 0; the result file and the summary list it, counted', () => {
    write({ flaky: 'once', fine: 'ok' });
    const r = regress();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(ranTimes('flaky'), 2);
    assert.equal(ranTimes('fine'), 1);
    assert.equal(r.lane.ok, true);
    assert.deepEqual(r.lane.passedOnRerun?.map((p) => [p.file, p.failures.map((f) => f.name)]), [['tests/integration/flaky.test.ts', ['flaky test']]]);
    assert.deepEqual(r.lane.counts, { passed: 4, failed: 0, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 });
    assert.match(r.lane.passedOnRerun?.[0].failures[0].error ?? '', /flaky failed the first time/);
    for (const text of [r.stdout, r.summary.stdout]) {
      assert.match(text, /passed when run again \(1\):\n {2}integration: tests\/integration\/flaky\.test\.ts\n {4}the first time: flaky test\n {6}Error: flaky failed the first time/);
      assert.match(text, /result: passed, 1 passed only when run again/);
    }
    assert.equal(r.summary.status, 0);
  });

  it('--no-rerun: the same file fails the lane', () => {
    write({ flaky: 'once', fine: 'ok' });
    const r = regress('--no-rerun');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(ranTimes('flaky'), 1);
    assert.equal(r.lane.passedOnRerun, undefined);
    assert.match(r.summary.stdout, /result: FAILED \(integration\)\n/);
    assert.equal(r.summary.status, 1);
  });

  it('fails again: exit 1, both failures in the summary', () => {
    write({ broken: 'fail', flaky: 'once' });
    const r = regress();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(ranTimes('broken'), 2);
    assert.deepEqual(r.lane.failures.map((f) => [f.name, !!f.rerun]), [['broken test', false], ['broken test', true]]);
    assert.match(r.summary.stdout, /integration: FAIL tests\/integration\/broken\.test\.ts: broken test[^]*integration: FAIL \(run again\) tests\/integration\/broken\.test\.ts: broken test/);
    assert.match(r.summary.stdout, /result: FAILED \(integration\), 1 passed only when run again/);
    assert.equal(r.summary.status, 1);
  });

  it(`more than ${RERUN_AT_MOST} files fail: none runs again`, () => {
    write(Object.fromEntries([...Array(RERUN_AT_MOST + 1).keys()].map((i) => [`f${i}`, 'once' as const])));
    const r = regress();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    for (let i = 0; i <= RERUN_AT_MOST; i++) assert.equal(ranTimes(`f${i}`), 1);
    assert.match(r.summary.stdout, new RegExp(`note: integration: ${RERUN_AT_MOST + 1} files failed, more than ${RERUN_AT_MOST}: none ran again`));
  });

  it('a test node:test cancels when it runs again (it never settles) fails the lane', () => {
    write({ hangs: 'cancel', fine: 'ok' });
    const r = regress();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(ranTimes('hangs'), 2);
    assert.deepEqual(r.lane.passedOnRerun, []);
    assert.equal(r.lane.counts.cancelled, 1);
    assert.match(r.summary.stdout, /FAIL \(run again\) tests\/integration\/hangs\.test\.ts: hangs test/);
  });

  it('a file node:test cancels a test of every time runs again with a flaky one, and fails the lane', () => {
    write({ hangs: 'cancelled', flaky: 'once' });
    const r = regress();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(ranTimes('hangs'), 2);
    assert.deepEqual(r.lane.passedOnRerun?.map((p) => p.file), ['tests/integration/flaky.test.ts']);
    assert.equal(r.lane.counts.cancelled, 1);
    // Without running again it fails too, as node:test says.
    write({ hangs: 'cancelled', fine: 'ok' });
    assert.equal(regress('--no-rerun').status, 1);
  });

  it('a file that fails to load once: the counts are those of the run again', () => {
    write({ loads: 'load', fine: 'ok' });
    const r = regress();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(r.lane.counts, { passed: 4, failed: 0, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 });
    assert.match(r.summary.stdout, /integration +4 +0 +0 +0 .* ok/);
  });
});

describe('regress:docker: e2e-noapps:chromium', () => {
  it('two shards on the four cores of a full run', () => {
    const slot = slotsFor([...Array(16).keys()], LAYOUT.flatMap((s) => s.lanes), LAYOUT, false, (c) => [c - (c % 2), c - (c % 2) + 1]).find((s) => s.lanes.includes('e2e-noapps:chromium'));
    assert.equal(slot?.cpus.length, 4);
    assert.deepEqual(laneOptions('e2e-noapps:chromium', 4), ['--shards', '2']);
  });

  it('runs on the first slot to be done with its own lanes, not after Chromium', async () => {
    const slots = [
      { lanes: ['typecheck', 'unit', 'integration'] as DockerLane[], cpus: [0, 1] },
      { lanes: ['e2e:chromium', 'e2e-noapps:chromium'] as DockerLane[], cpus: [2, 3] },
      { lanes: ['e2e:firefox'] as DockerLane[], cpus: [4, 5] },
    ];
    const ms: Partial<Record<DockerLane, number>> = { typecheck: 5, unit: 5, integration: 10, 'e2e:chromium': 60, 'e2e:firefox': 80, 'e2e-noapps:chromium': 10 };
    const ran: [DockerLane, number[]][] = [];
    await runSlots(slots, FIRST_FREE, async (lane, cpus) => {
      await new Promise((r) => setTimeout(r, ms[lane]));
      ran.push([lane, cpus]);
    });
    assert.deepEqual(new Map(ran).get('e2e-noapps:chromium'), [0, 1]);
    assert.equal(ran.findIndex(([l]) => l === 'e2e-noapps:chromium') < ran.findIndex(([l]) => l === 'e2e:chromium'), true, JSON.stringify(ran));
    assert.equal(ran.length, 6, 'every lane once');
    // Alone, or with --slot (no floating lanes), it runs where its slot is.
    const alone: number[][] = [];
    await runSlots([{ lanes: ['e2e-noapps:chromium'], cpus: [7] }], FIRST_FREE, async (_, cpus) => void alone.push(cpus));
    assert.deepEqual(alone, [[7]]);
    const order: DockerLane[] = [];
    await runSlots(slots, [], async (lane) => void order.push(lane));
    assert.ok(order.indexOf('e2e-noapps:chromium') > order.indexOf('e2e:chromium'), JSON.stringify(order));
  });
});
