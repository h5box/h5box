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
import { OWN_STEPS } from '../../scripts/regress-plan.ts';
import { RERUN_AT_MOST, mergeRuns, rerun, type LaneResult, type RunFile } from '../../scripts/regress.ts';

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

  it('a browser lane: the step files a page did not get to run again too; WebKit is still for the record only', async () => {
    const step = (file: string, status: Status): RunFile['steps'][number] => ({ file, name: `${file} step`, status, ms: 10 });
    const run = (steps: RunFile['steps'], files: string[]): RunFile => ({ browser: 'webkit', version: '1', ms: 100, steps, files: files.map((file) => ({ file, ms: 40 })) });
    // The second page crashed in b.mjs: c.mjs, after it, did not run; the third wrote no results at all.
    const first = mergeRuns(
      'e2e:webkit',
      [
        { code: 0, run: run([step(OWN_STEPS, 'ok'), step('a.mjs', 'ok')], ['a.mjs']), tail: [], units: [OWN_STEPS, 'a.mjs'] },
        { code: 1, run: run([step('b.mjs', 'fail')], ['b.mjs']), tail: [], units: ['b.mjs', 'c.mjs'] },
        { code: 1, run: null, tail: ['crashed'], units: ['d.mjs'] },
      ],
      300,
      { node: 'v', cpus: 1, apps: 1 },
    );
    assert.deepEqual(first.unfinished, ['c.mjs', 'd.mjs']);
    const { asked, again } = runs((files) =>
      mergeRuns('e2e:webkit', [{ code: 0, run: run(files.map((f) => step(f, 'ok')), files), tail: [], units: files }], 80, { node: 'v', cpus: 1, apps: 1 }),
    );
    const r = await rerun(first, again);
    // run.mjs carries the page that crashed without a failed step.
    assert.deepEqual(asked, [[OWN_STEPS, 'b.mjs', 'c.mjs', 'd.mjs'].sort()]);
    assert.equal(r.ok, true);
    assert.equal(r.recordOnly, true);
    assert.equal(r.unfinished, undefined);
    assert.deepEqual(
      r.passedOnRerun?.map((p) => [p.file, p.failures.length]),
      [['b.mjs', 1], ['c.mjs', 0], ['d.mjs', 0], [OWN_STEPS, 1]],
    );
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

  /** Test files: 'once' fails its first run only; each run of a file adds a line to <name>.runs. */
  const write = (files: Record<string, 'ok' | 'once' | 'fail'>) => {
    for (const f of fs.readdirSync(tests)) fs.rmSync(path.join(tests, f));
    for (const [name, kind] of Object.entries(files)) {
      const body = [
        "import fs from 'node:fs';",
        "import { it } from 'node:test';",
        `it('${name} test', () => {`,
        `  const runs = new URL('./${name}.runs', import.meta.url);`,
        "  fs.appendFileSync(runs, 'ran\\n');",
        kind === 'fail' ? `  throw new Error('${name} is broken');` : kind === 'once' ? `  if (fs.readFileSync(runs, 'utf8').length === 4) throw new Error('${name} failed the first time');` : '',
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
