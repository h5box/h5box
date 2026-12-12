// scripts/regress-ci.ts: how a plan splits into the jobs of .github/workflows/regress.yml, and how their result
// files come together again for npm run regress -- summary.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WORKSTATION_ONLY, mergeShards, report, split } from '../../scripts/regress-ci.ts';
import { checkPlan, type Plan } from '../../scripts/regress-plan.ts';
import type { LaneResult } from '../../scripts/regress.ts';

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
  it('the workstation-only list names test files that are there', () => {
    for (const f of Object.keys(WORKSTATION_ONLY)) assert.ok(/^tests\/(unit|integration)\/[^/]+\.test\.ts$/.test(f), f);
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

  it("a planned file that no shard has a result of fails the lane (its shard's job ended first)", () => {
    const shards = [result([{ file: 'tests/integration/a.test.ts' }], 50)];
    assert.equal(mergeShards(shards, ['tests/integration/a.test.ts']).ok, true);
    const m = mergeShards(shards, ['tests/integration/a.test.ts', 'tests/integration/b.test.ts']);
    assert.equal(m.ok, false);
    assert.equal(m.counts.failed, 1);
    assert.deepEqual(m.failures.map((f) => [f.file, f.name]), [['tests/integration/b.test.ts', 'no result']]);
  });

  it('the report lists each file, the workstation-only ones, a shard that left no result and the lanes that ran elsewhere', () => {
    const s = split(full, 2, undefined, all, { 'tests/integration/e.test.ts': 'a toolchain' });
    const text = report([result([{ file: 'tests/integration/a.test.ts', failed: 1 }, { file: 'tests/integration/b.test.ts' }], 1)], s.plan, { 'tests/integration/e.test.ts': 'a toolchain' });
    assert.match(text, /`tests\/integration\/e\.test\.ts`: on the workstation only \(a toolchain\)/);
    assert.match(text, /`integration: tests\/integration\/c\.test\.ts`: planned, no result/);
    assert.match(text, /lane `e2e:chromium`: planned, runs on the workstation/);
    assert.match(text, /\| `tests\/integration\/a\.test\.ts` \| FAIL \| 1 \| 1 \| 0 \| 1\.0 \|/);
  });
});
