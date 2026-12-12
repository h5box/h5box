// scripts/regress-ci.ts: how a plan splits into the jobs of .github/workflows/regress.yml, and how their result
// files come together again for npm run regress -- summary.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
// Through the namespace: a function the script lacks fails its own test, not the file.
import * as ci from '../../scripts/regress-ci.ts';
import { checkPlan, type Plan } from '../../scripts/regress-plan.ts';
import { RERUN_AT_MOST, type LaneResult } from '../../scripts/regress.ts';
import { nodeKey } from '../../scripts/regress-node.ts';

const { WORKSTATION_ONLY, mergeShards, report, split } = ci;
const root = path.resolve(import.meta.dirname, '../..');

const all = { unit: ['tests/unit/a.test.ts', 'tests/unit/b.test.ts'], integration: ['tests/integration/a.test.ts', 'tests/integration/b.test.ts', 'tests/integration/c.test.ts', 'tests/integration/d.test.ts', 'tests/integration/e.test.ts'] };
const lane = (name: Plan['lanes'][number]['lane'], files: string[] | null) => ({ lane: name, files, why: Object.fromEntries((files ?? ['*']).map((f) => [f, ['because']])), recordOnly: false });
const full: Plan = { tier: 'full', changed: [], unknown: [], quiet: [], lanes: [lane('typecheck', null), lane('unit', null), lane('integration', null), lane('e2e:chromium', null)] };

function result(files: { file: string; failed?: number }[], ms: number): LaneResult {
  return {
    lane: 'integration',
    ok: files.every((f) => !f.failed),
    recordOnly: false,
    ms,
    counts: { passed: files.length, failed: files.filter((f) => f.failed).length, skipped: 1, todo: 0, cancelled: 0, skippedGroups: 0 },
    files: files.map((f) => ({ file: f.file, ms: 1000, passed: 1, failed: f.failed ?? 0, skipped: 0 })),
    failures: files.filter((f) => f.failed).map((f) => ({ file: f.file, name: 'x', error: 'e' })),
    skips: [],
    cases: files.map((f) => ({ file: f.file, name: 'x', status: f.failed ? 'fail' : 'ok' })),
    notes: ['n'],
    env: { node: 'v22', cpus: 4, apps: 1, jobs: 3 },
  };
}

describe('regress-ci', () => {
  it('the workstation-only list names unit or integration test files that are in the tree', () => {
    for (const f of Object.keys(WORKSTATION_ONLY)) assert.ok(/^tests\/(unit|integration)\/[^/]+\.test\.ts$/.test(f) && fs.existsSync(path.join(root, f)), f);
  });

  it('a full plan: the type check and unit tests in one job, the integration tests in shards that hold each file once; the browser lanes elsewhere', () => {
    const s = split(full, 4, undefined, all, { 'tests/integration/c.test.ts': 'a toolchain' });
    assert.deepEqual(s.base?.lanes.map((l) => [l.lane, l.files]), [['typecheck', null], ['unit', all.unit]]);
    const files = s.shards.flatMap((p) => p.lanes.flatMap((l) => l.files ?? []));
    assert.deepEqual(files.sort(), all.integration.filter((f) => f !== 'tests/integration/c.test.ts'));
    assert.equal(s.shards.length, 4);
    for (const p of [s.plan, s.base!, ...s.shards]) checkPlan(JSON.parse(JSON.stringify(p)));
    assert.deepEqual(s.plan.elsewhere, ['e2e:chromium']);
    assert.ok(!s.plan.lanes.some((l) => l.lane.startsWith('e2e')));
  });

  it('shards by the earlier times when there are some: the longest file alone', () => {
    const times = new Map([['tests/integration/a.test.ts', 600], ['tests/integration/b.test.ts', 100], ['tests/integration/c.test.ts', 100], ['tests/integration/d.test.ts', 100], ['tests/integration/e.test.ts', 100]]);
    const s = split(full, 2, times, all, {});
    assert.deepEqual(s.shards.map((p) => p.lanes[0].files), [['tests/integration/a.test.ts'], ['tests/integration/b.test.ts', 'tests/integration/c.test.ts', 'tests/integration/d.test.ts', 'tests/integration/e.test.ts']]);
  });

  it('an affected plan of no integration test has no shards; one of nothing has no jobs', () => {
    const s = split({ ...full, tier: 'affected', lanes: [lane('typecheck', null), lane('unit', ['tests/unit/a.test.ts'])] }, 4, undefined, all, {});
    assert.equal(s.shards.length, 0);
    assert.deepEqual(s.base?.lanes.map((l) => l.files), [null, ['tests/unit/a.test.ts']]);
    const none = split({ ...full, tier: 'affected', lanes: [] }, 4, undefined, all, {});
    assert.equal(none.base, null);
    assert.equal(none.shards.length, 0);
  });

  it('a plan whose only integration file runs on the workstation leaves no empty lane', () => {
    const s = split({ ...full, lanes: [lane('integration', ['tests/integration/a.test.ts'])] }, 4, undefined, all, { 'tests/integration/a.test.ts': 'x' });
    assert.deepEqual(s.plan.lanes, []);
    assert.equal(s.shards.length, 0);
  });

  it("merges shards: every file, test and failure, the counts summed, failed if one failed, the longest shard's time", () => {
    const m = mergeShards([result([{ file: 'tests/integration/b.test.ts' }], 50), result([{ file: 'tests/integration/a.test.ts', failed: 1 }], 70)]);
    assert.equal(m.ok, false);
    assert.equal(m.ms, 70);
    assert.deepEqual(m.files.map((f) => f.file), ['tests/integration/a.test.ts', 'tests/integration/b.test.ts']);
    assert.deepEqual([m.counts.passed, m.counts.failed, m.counts.skipped], [2, 1, 2]);
    assert.equal(m.failures.length, 1);
    assert.equal(m.cases.length, 2);
    assert.deepEqual(m.notes, ['n']);
    assert.equal(m.env.shards, 2);
  });

  it('the report lists each file, the workstation-only ones and the lanes that ran elsewhere', () => {
    const s = split(full, 2, undefined, all, { 'tests/integration/e.test.ts': 'a toolchain' });
    const text = report([result([{ file: 'tests/integration/a.test.ts', failed: 1 }, { file: 'tests/integration/b.test.ts' }], 1)], s.plan, { 'tests/integration/e.test.ts': 'a toolchain' });
    assert.match(text, /`tests\/integration\/e\.test\.ts`: on the workstation only \(a toolchain\)/);
    assert.match(text, /lane `e2e:chromium`: planned, runs on the workstation/);
    assert.match(text, /\| `tests\/integration\/a\.test\.ts` \| FAIL \| 1 \| 1 \| 0 \| 1\.0 \|/);
  });

  // Review of 12-12 (docs/tasks/ci-actions.report.md, 返工): each of these failed on the script before it.

  const twelve = Array.from({ length: 12 }, (_, i) => `tests/integration/f${String(i).padStart(2, '0')}.test.ts`);
  /** A shard of `files` that each failed the first time and passed when run again. */
  const flaky = (files: string[]): LaneResult => ({ ...result(files.map((file) => ({ file })), 10), passedOnRerun: files.map((file) => ({ file, failures: [{ name: 'x', error: 'first' }] })) });

  it(`1: more than ${RERUN_AT_MOST} files that failed the first time across the shards fail the lane, as in one lane`, () => {
    const m = mergeShards([0, 1, 2, 3].map((i) => flaky(twelve.slice(i * 3, i * 3 + 3))));
    assert.equal(m.ok, false);
    assert.equal(m.passedOnRerun, undefined);
    assert.deepEqual([...new Set(m.failures.map((f) => f.file))].sort(), twelve);
    assert.ok(m.notes.some((n) => n.includes(`more than ${RERUN_AT_MOST}`)));
    const few = mergeShards([flaky(twelve.slice(0, 2)), flaky(twelve.slice(2, 4))]);
    assert.equal(few.ok, true);
    assert.equal(few.passedOnRerun?.length, 4);
  });

  /**
   * A shard of a browser lane after its run again (regress.ts mergeRerun): its page stopped in `stopped` (with a failed
   * step, or outside its steps with none), `after` not started; all of them passed when run again.
   */
  const crashed = (stopped: string, after: string[], failedStep = true): LaneResult => ({
    ...result([stopped, ...after].map((file) => ({ file })), 10),
    stoppedIn: [stopped],
    passedOnRerun: [{ file: stopped, failures: failedStep ? [{ name: 'x', error: 'Target crashed' }] : [] }, ...after.map((file) => ({ file, failures: [] }))],
  });
  const steps = (shard: number, n: number) => Array.from({ length: n }, (_, i) => `s${shard}-${String(i).padStart(2, '0')}.mjs`);

  it(`7: across 4 shards the cap counts as one lane does (failedFirst): the files that failed and those a page stopped in`, () => {
    const four = [0, 1, 2, 3].map((i) => crashed(`c${i}.mjs`, steps(i, 10), i !== 3));
    const m = mergeShards(four);
    assert.equal(m.ok, true, m.notes.join('\n'));
    assert.equal(m.passedOnRerun?.length, 44);
    assert.deepEqual(m.stoppedIn, ['c0.mjs', 'c1.mjs', 'c2.mjs', 'c3.mjs']);
    // Two more that failed a step and passed when run again: 6, more than RERUN_AT_MOST.
    const six = mergeShards([...four.slice(0, 3), { ...four[3], passedOnRerun: [...four[3].passedOnRerun!, ...['f1.mjs', 'f2.mjs'].map((file) => ({ file, failures: [{ name: 'x', error: 'first' }] }))] }]);
    assert.equal(six.ok, false);
    assert.equal(six.passedOnRerun, undefined);
    assert.ok(six.notes.some((n) => n.startsWith(`6 files failed the first time across the shards, more than ${RERUN_AT_MOST}`)), six.notes.join('\n'));
  });

  it(`8: exactly ${RERUN_AT_MOST} across the shards pass; each page that failed as a whole counts, not run.mjs once for all`, () => {
    const four = [0, 1, 2, 3].map((i) => crashed(`c${i}.mjs`, steps(i, 10)));
    const first = (file: string, failures: NonNullable<LaneResult['passedOnRerun']>[number]['failures'] = [{ name: 'x', error: 'first' }]) => ({ file, failures });
    // 4 a page stopped in and one more that failed a step.
    const five = mergeShards([...four.slice(0, 3), { ...four[3], passedOnRerun: [...four[3].passedOnRerun!, first('f1.mjs')] }]);
    assert.equal(five.ok, true, five.notes.join('\n'));
    assert.equal(five.passedOnRerun?.length, 45);
    // A shard whose one page crashed with no failed step (regress.ts mergeRuns), all of it passing when run again.
    const crash = 'run 1: exited with 1 and no failed step';
    const whole = (i: number): LaneResult => ({
      ...result([{ file: `w${i}.mjs` }], 10),
      unfinished: ['run.mjs', `w${i}.mjs`],
      pageWide: [crash],
      passedOnRerun: [first('run.mjs', [{ name: crash, error: '', page: true }]), first(`w${i}.mjs`, [])],
    });
    const pages = (n: number) => mergeShards([...four.slice(0, 3), ...Array.from({ length: n }, (_, i) => whole(i))]);
    // 3 files and 2 pages: 5.
    const two = pages(2);
    assert.equal(two.ok, true, two.notes.join('\n'));
    assert.deepEqual(two.pageWide, [`shard 4: ${crash}`, `shard 5: ${crash}`]);
    assert.deepEqual(two.passedOnRerun?.filter((p) => p.file === 'run.mjs').map((p) => p.failures.length), [2]);
    assert.deepEqual(two.unfinished, ['run.mjs', 'w0.mjs', 'w1.mjs']);
    // A third page: 6.
    const three = pages(3);
    assert.equal(three.ok, false);
    assert.equal(three.passedOnRerun, undefined);
    assert.ok(three.notes.some((n) => n.startsWith(`3 files and 3 whole pages failed the first time across the shards, more than ${RERUN_AT_MOST}`)), three.notes.join('\n'));
  });

  // docs/tasks/rerun-cap-2.md: it failed on regress-ci.ts before it.
  it('9: a failure of a whole page says its shard: each shard numbers its pages from 1', () => {
    const crash = 'run 1: exited with 1 and no failed step';
    const failed = (i: number): LaneResult => ({
      ...result([{ file: `w${i}.mjs` }], 10),
      ok: false,
      failures: [{ file: 'run.mjs', name: crash, error: 'Target crashed', page: true }, { file: `w${i}.mjs`, name: 'x', error: 'e' }],
      pageWide: [crash],
      passedOnRerun: [{ file: 'run.mjs', failures: [{ name: crash, error: '', page: true }] }],
    });
    const m = mergeShards([failed(0), failed(1)]);
    assert.deepEqual(m.failures.map((f) => f.name), [`shard 1: ${crash}`, 'x', `shard 2: ${crash}`, 'x']);
    assert.deepEqual(m.pageWide, [`shard 1: ${crash}`, `shard 2: ${crash}`]);
    assert.deepEqual(m.passedOnRerun?.[0].failures.map((f) => f.name), [`shard 1: ${crash}`, `shard 2: ${crash}`]);
    // One shard: as it was.
    assert.deepEqual(mergeShards([failed(0)]).pageWide, [crash]);
  });

  const parts = (results: LaneResult[][]) =>
    results.map((rs, i) => ({ part: `integration-${i + 1}`, plan: { ...full, lanes: [lane('integration', [`tests/integration/p${i}.test.ts`, `tests/integration/q${i}.test.ts`])] }, results: rs }));

  it("2: a shard's own verdict stands when it has a result file: a file with no counts of its own (no tests, process.exit) does not fail", () => {
    const g = ci.gather(parts([[result([{ file: 'tests/integration/p0.test.ts' }], 1)]]));
    assert.equal(g.length, 1);
    assert.equal(mergeShards(g).ok, true);
    assert.equal(mergeShards(g).failures.length, 0);
  });

  it('2: a file killed in its shard counts once, not again as "no result"', () => {
    const killed = { ...result([{ file: 'tests/integration/p0.test.ts' }], 1), ok: false, counts: { passed: 1, failed: 1, skipped: 0, todo: 0, cancelled: 0, skippedGroups: 0 }, failures: [{ file: 'tests/integration/q0.test.ts', name: 'q0', error: 'killed' }] };
    const m = mergeShards(ci.gather(parts([[killed]])));
    assert.equal(m.failures.length, 1);
    assert.equal(m.counts.failed, 1);
    assert.doesNotMatch(report([m], null), /no result/);
  });

  it('2: a job with no result file of its lane fails each file it planned', () => {
    const m = mergeShards(ci.gather(parts([[result([{ file: 'tests/integration/p0.test.ts' }, { file: 'tests/integration/q0.test.ts' }], 1)], []])));
    assert.equal(m.ok, false);
    assert.deepEqual(m.failures.map((f) => [f.file, f.name]), [['tests/integration/p1.test.ts', ci.NO_RESULT], ['tests/integration/q1.test.ts', ci.NO_RESULT]]);
    assert.match(report([m], null), /`integration: tests\/integration\/p1\.test\.ts`: no result \(the job integration-2 ended without a result file of integration\): failed/);
  });

  it('3: passedOnRerun, unfinished and stoppedIn come from every shard, each file once', () => {
    const m = mergeShards([result([{ file: 'tests/integration/a.test.ts' }], 1), { ...flaky(['tests/integration/b.test.ts']), unfinished: ['tests/integration/b.test.ts'] }]);
    assert.deepEqual(m.passedOnRerun?.map((p) => p.file), ['tests/integration/b.test.ts']);
    assert.deepEqual(m.unfinished, ['tests/integration/b.test.ts']);
    // run.mjs is on every page: unfinished in both shards, it is there once.
    const page = (i: number): LaneResult => ({ ...flaky([`s${i}.mjs`]), unfinished: ['run.mjs', `s${i}.mjs`, 'x.mjs'], stoppedIn: [`s${i}.mjs`, 'x.mjs'], passedOnRerun: [{ file: 'run.mjs', failures: [] }, { file: `s${i}.mjs`, failures: [{ name: 'x', error: 'first' }] }] });
    const two = mergeShards([page(0), page(1)]);
    assert.deepEqual(two.unfinished, ['run.mjs', 's0.mjs', 's1.mjs', 'x.mjs']);
    assert.deepEqual(two.stoppedIn, ['s0.mjs', 's1.mjs', 'x.mjs']);
    assert.deepEqual(two.passedOnRerun?.map((p) => p.file), ['run.mjs', 's0.mjs', 's1.mjs']);
  });

  it('4: the report marks FAIL a file with a failure though node:test counted none failed (a cancelled test)', () => {
    const r = { ...result([{ file: 'tests/integration/a.test.ts' }], 1), ok: false, failures: [{ file: 'tests/integration/a.test.ts', name: 'never ends', error: 'cancelled' }] };
    assert.match(report([r], null), /\| `tests\/integration\/a\.test\.ts` \| FAIL \|/);
  });

  it("5: a change of the CI's own files runs everything; others what they reach", () => {
    assert.equal(ci.tierOf(['.github/workflows/regress.yml'], false), 'full');
    assert.equal(ci.tierOf(['docs/testing.md', 'scripts/regress-ci.ts'], false), 'full');
    assert.equal(ci.tierOf(['src/kernel/kernel.ts'], false), 'affected');
    assert.equal(ci.tierOf([], true), 'full');
  });

  it("6: node.jsexe's cache key is regress's own key of the build, with the whole Node.js version", () => {
    assert.equal(ci.nodeCacheKey(root), nodeKey(root, path.join(root, 'demo/apps'), process.version));
    assert.notEqual(ci.nodeCacheKey(root), nodeKey(root, path.join(root, 'demo/apps'), 'v22.0.0'));
  });
});
