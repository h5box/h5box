// npm run regress runs a lane's failed files again, once (scripts/regress.ts rerun, docs/testing.md "失败的归类"):
// what a run again makes of the result file and the summary, with --no-rerun and with too many failed files, on test
// files of a small tree of its own; and where regress:docker runs e2e-noapps:chromium (scripts/regress-docker.ts).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, type TestContext } from 'node:test';
import { FIRST_FREE, LAYOUT, laneOptions, runSlots, slotsFor, type Lane as DockerLane } from '../../scripts/regress-docker.ts';
import { OWN_STEPS, shard } from '../../scripts/regress-plan.ts';
import { LAST_CHECK, RERUN_AT_MOST, mergeRuns, rerun, type LaneResult, type RunFile } from '../../scripts/regress.ts';
// Through the namespace: a function the script lacks fails its own test, not the file.
import * as script from '../../scripts/regress.ts';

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
type Page = { code: number; run: RunFile; tail: string[]; units: string[] };
function page(units: string[], kind: (file: string) => Kind): Page {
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

/**
 * A browser lane of `units` in `shards` pages as regress runs it, each file doing what `kinds` says on its n-th page (the
 * last one after that), and each page then as `then` makes it.
 */
function lane(kinds: Record<string, Kind[]>, then = (p: Page) => p) {
  const seen = new Map<string, number>();
  const kind = (f: string) => {
    const n = seen.get(f) ?? 0;
    seen.set(f, n + 1);
    const list = kinds[f] ?? ['ok'];
    return list[Math.min(n, list.length - 1)];
  };
  return (units: string[], shards: number) => mergeRuns('e2e:chromium', shard(units, shards).map((list) => then(page(list, kind))), 100, { node: 'v', cpus: 1, apps: 1 });
}

describe('regress: run again, a browser lane as run.mjs runs it', () => {
  const all = [OWN_STEPS, 'zz1.mjs', 'zz2.mjs', 'zz3.mjs'];
  const clean = lane({})(all, 1);

  it('run.mjs: its last step is LAST_CHECK, the end of a page', () => {
    const text = fs.readFileSync(path.join(root, 'tests/e2e/run.mjs'), 'utf8');
    const last = text.slice(text.lastIndexOf('await step('));
    assert.ok(last.includes(`'${LAST_CHECK}'`) && last.includes('{ always: true }'), last.slice(0, 200));
  });

  it('run.mjs: its first step is an `always` check, the start of a page (mergeRuns: checks before the other steps)', () => {
    const text = fs.readFileSync(path.join(root, 'tests/e2e/run.mjs'), 'utf8');
    const from = text.indexOf('await step(');
    const first = text.slice(from, text.indexOf('await step(', from + 1));
    assert.ok(first.includes(`'${BEFORE[0].name}'`) && first.includes('{ always: true }'), first.slice(0, 200));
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

// docs/tasks/rerun-cap.md: RERUN_AT_MOST counts the files that failed and the pages that failed as a whole
// (failedFirst), not the files a page that crashed did not get to; each of these failed on regress.ts before it.
describe('regress: the cap counts the files that failed, not those a crashed page did not get to', () => {
  const named = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `s${String(from + i).padStart(2, '0')}.mjs`);
  const kinds = (files: string[], k: Kind[]) => Object.fromEntries(files.map((f) => [f, k]));
  /** What failedFirst() counts of `r`: the files, and the pages that failed as a whole. */
  const counted = (r: LaneResult) => {
    const { files, pages, count } = script.failedFirst([r]);
    assert.equal(count, files.length + pages);
    return { files, pages };
  };
  /** rerun() of `first`, each run again by `go` in `shards` pages; what it was asked to run. */
  const twice = async (first: LaneResult, go: ReturnType<typeof lane>, shards: number) => {
    const asked: string[][] = [];
    const r = await rerun(first, async (files) => (asked.push(files), go(files, shards)));
    return { r, asked };
  };
  /** What summarize() prints of `r`, which passed. */
  const printed = (t: TestContext, r: LaneResult) => {
    const log = t.mock.method(console, 'log', () => {});
    assert.equal(script.summarize([r], null), true);
    log.mock.restore();
    return log.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  };
  /** rerun() of `first` that must not run anything again. */
  const none = async (first: LaneResult) => {
    const { asked, again } = runs(() => assert.fail('not run again'));
    const r = await rerun(first, again);
    assert.deepEqual(asked, []);
    assert.equal(r.ok, false);
    return r;
  };

  it('a page crashes in its 3rd step file, 40 after it not started: 1 failed; all run again, the lane passes and lists them', async (t) => {
    const units = [OWN_STEPS, ...named(43)];
    const go = lane({ 's03.mjs': ['stuck', 'ok'] });
    const first = go(units, 1);
    assert.deepEqual(first.unfinished, [OWN_STEPS, ...named(41, 3)]);
    assert.deepEqual(first.stoppedIn, ['s03.mjs']);
    assert.equal(first.pageWide, undefined);
    assert.deepEqual(counted(first), { files: ['s03.mjs'], pages: 0 });
    const { r, asked } = await twice(first, go, 1);
    assert.deepEqual(asked, [first.unfinished]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.failures, []);
    assert.deepEqual(r.counts, lane({})(units, 1).counts);
    assert.deepEqual(r.passedOnRerun?.map((p) => p.file), first.unfinished);
    assert.deepEqual(r.passedOnRerun?.filter((p) => p.failures.length).map((p) => p.file), ['s03.mjs']);
    // A run again keeps what the first run counted.
    assert.deepEqual(r.stoppedIn, ['s03.mjs']);
    assert.deepEqual(counted(r), { files: ['s03.mjs'], pages: 0 });
    // The summary tells the one that failed from the 41 its page did not get to.
    const text = printed(t, r);
    assert.match(text, /\npassed when run again \(1\):\n {2}e2e:chromium: s03\.mjs\n {4}the first time: s03\.mjs step\n/);
    assert.match(text, new RegExp(`\\nmay not have run to their end the first time, passed when run again \\(41\\):\\n {2}e2e:chromium: ${[OWN_STEPS, ...named(40, 4)].join(', ').replaceAll('.', '\\.')}\\n`));
    assert.match(text, /\nresult: passed, 1 passed only when run again, 41 may not have run to their end the first time$/);
  });

  it('three pages crash once each in a step: 3 failed; what they did not get to runs again, in three pages', async () => {
    const units = [OWN_STEPS, ...named(30)];
    const crashed = shard(units, 3).map((l) => l.filter((u) => u !== OWN_STEPS)[2]).sort();
    const go = lane(kinds(crashed, ['stuck', 'ok']));
    const first = go(units, 3);
    assert.deepEqual(counted(first), { files: crashed, pages: 0 });
    assert.ok((first.unfinished?.length ?? 0) > RERUN_AT_MOST, JSON.stringify(first.unfinished));
    const { r, asked } = await twice(first, go, 3);
    assert.deepEqual(asked, [first.unfinished]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.counts, lane({})(units, 3).counts);
  });

  it('three pages crash once each outside their steps, with no failed step: 3 failed (a page each); they run again whole', async () => {
    const units = [OWN_STEPS, ...named(30)];
    const crashed = shard(units, 3).map((l) => l.filter((u) => u !== OWN_STEPS)[2]).sort();
    const go = lane(kinds(crashed, ['throw', 'ok']));
    const first = go(units, 3);
    assert.equal(first.pageWide?.length, 3);
    assert.deepEqual(counted(first), { files: [], pages: 3 });
    const { r, asked } = await twice(first, go, 3);
    assert.deepEqual(asked, [units.toSorted()]);
    assert.equal(r.ok, true);
    assert.deepEqual(r.counts, lane({})(units, 3).counts);
    assert.deepEqual(r.pageWide, first.pageWide);
  });

  it(`${RERUN_AT_MOST + 1} step files fail, the last one crashing its page: none runs again; the note tells failed from not run to their end`, async () => {
    const units = [OWN_STEPS, ...named(20)];
    const r = await none(lane({ ...kinds(named(5), ['fail']), 's10.mjs': ['stuck'] })(units, 1));
    assert.deepEqual(counted(r), { files: [...named(5), 's10.mjs'], pages: 0 });
    // s11 to s20 and run.mjs's steps after the step files.
    assert.deepEqual(r.notes, [`${RERUN_AT_MOST + 1} files failed, more than ${RERUN_AT_MOST} (and 11 that may not have run to their end): none ran again`]);
    // As many as that do, with the files the crash left.
    const go = lane({ ...kinds(named(4), ['fail', 'ok']), 's10.mjs': ['stuck', 'ok'] });
    const five = await twice(go(units, 1), go, 1);
    assert.equal(five.asked[0].length, 4 + 12);
    assert.equal(five.r.ok, true);
  });

  it('a check of the whole page fails, or the page ends with no failed step: 1 failed (the page), its whole page runs again', async () => {
    const units = [OWN_STEPS, ...named(20)];
    const page = shard(units, 2).find((l) => l.includes('s05.mjs'))!;
    assert.ok(!page.includes(OWN_STEPS) && page.length > RERUN_AT_MOST);
    for (const k of ['console', 'throw'] as Kind[]) {
      const go = lane({ 's05.mjs': [k, 'ok'] });
      const first = go(units, 2);
      assert.deepEqual(counted(first), { files: [], pages: 1 }, k);
      assert.equal(first.pageWide?.length, 1, k);
      assert.equal(first.stoppedIn, undefined, k);
      const { r, asked } = await twice(first, go, 2);
      assert.deepEqual(asked, [[OWN_STEPS, ...page]], k);
      assert.equal(r.ok, true, k);
      assert.deepEqual(r.counts, lane({})(units, 2).counts, k);
    }
  });

  it('a page stops in a step file outside its steps after a failed step elsewhere: both count, both are listed as failed', async (t) => {
    const go = lane({ 's02.mjs': ['fail', 'ok'], 's04.mjs': ['throw', 'ok'] });
    const first = go([OWN_STEPS, ...named(8)], 1);
    assert.deepEqual(first.failures.map((f) => f.file), ['s02.mjs']);
    assert.deepEqual(counted(first), { files: ['s02.mjs', 's04.mjs'], pages: 0 });
    const { r } = await twice(first, go, 1);
    assert.equal(r.ok, true);
    const text = printed(t, r);
    assert.match(text, /\npassed when run again \(2\):\n {2}e2e:chromium: s02\.mjs\n {4}the first time: s02\.mjs step\n {6}s02\.mjs fail\n {2}e2e:chromium: s04\.mjs \(its page stopped in it the first time\)\n/);
    assert.match(text, /\nresult: passed, 2 passed only when run again, 5 may not have run to their end the first time$/);
  });

  it('12-12, Firefox alone in 8 pages: two crashed in a step, one outside its steps with no failed step; 3 failed, all run again', async () => {
    const crashes: Record<string, Kind[]> = { '99-display-pdfcraft.mjs': ['stuck', 'ok'], '99-display-shell-places.mjs': ['stuck', 'ok'], '55-nodejs-tls.mjs': ['throw', 'ok'] };
    const units = [OWN_STEPS, ...named(61), ...Object.keys(crashes)];
    const pages = shard(units, 8);
    assert.equal(new Set(Object.keys(crashes).map((f) => pages.findIndex((p) => p.includes(f)))).size, 3, 'in three pages');
    const go = lane(crashes);
    const first = go(units, 8);
    const files = [...new Set([...first.failures.map((f) => f.file), ...(first.unfinished ?? [])])];
    assert.ok(files.length > RERUN_AT_MOST, `${files.length} files`);
    assert.deepEqual(counted(first), { files: ['99-display-pdfcraft.mjs', '99-display-shell-places.mjs'], pages: 1 });
    const { r } = await twice(first, go, 8);
    assert.equal(r.ok, true);
    assert.deepEqual(r.counts, lane({})(units, 8).counts);
  });

  // The review's counterexamples: each page that failed as a whole counts, not run.mjs once for all of them.

  it('4 step files fail and 4 pages crash outside their steps: 8 failed, none runs again', async () => {
    const units = [OWN_STEPS, ...named(40)];
    const pages = shard(units, 8).map((p) => p.filter((u) => u !== OWN_STEPS));
    const threw = pages.slice(0, 4).map((p) => p[0]);
    const failed = pages.slice(4).map((p) => p[1]).sort();
    const first = lane({ ...kinds(threw, ['throw', 'ok']), ...kinds(failed, ['fail', 'ok']) })(units, 8);
    assert.deepEqual(counted(first), { files: failed, pages: 4 });
    const r = await none(first);
    assert.match(r.notes.at(-1)!, /^4 files and 4 whole pages failed, more than 5 \(and \d+ that may not have run to their end\): none ran again$/);
  });

  it('8 pages end with no result file: 8 failed, none runs again', async () => {
    const units = [OWN_STEPS, ...named(40)];
    const first = mergeRuns('e2e:chromium', shard(units, 8).map((list) => ({ code: 1, run: null, tail: ['killed'], units: list })), 100, { node: 'v', cpus: 1, apps: 1 });
    assert.equal(first.pageWide?.length, 8);
    assert.deepEqual(counted(first), { files: [], pages: 8 });
    const r = await none(first);
    assert.match(r.notes.at(-1)!, /^8 whole pages failed, more than 5 \(and 41 that may not have run to their end\): none ran again$/);
  });

  it('7 pages fail the console check: 7 failed, none runs again', async () => {
    const units = [OWN_STEPS, ...named(35)];
    const logged = shard(units, 7).map((p) => p.filter((u) => u !== OWN_STEPS)[0]);
    const first = lane(kinds(logged, ['console', 'ok']))(units, 7);
    assert.deepEqual(first.pageWide, Array.from({ length: 7 }, (_, i) => `run ${i + 1}: ${LAST_CHECK}`));
    assert.deepEqual(first.failures.map((f) => f.name), [LAST_CHECK]);
    assert.deepEqual(counted(first), { files: [], pages: 7 });
    await none(first);
  });

  it('a failed step of run.mjs’s own counts as a file, besides a page that failed as a whole', () => {
    const own = page([OWN_STEPS, 's01.mjs'], () => 'ok');
    const failing = { ...own, code: 1, run: { ...own.run, steps: own.run.steps.map((s) => (s.name === 'own step 1' ? { ...s, status: 'fail' as const, error: 'own' } : s)) } };
    const first = mergeRuns('e2e:chromium', [failing, { code: 1, run: null, tail: ['killed'], units: ['s02.mjs'] }], 100, { node: 'v', cpus: 1, apps: 1 });
    assert.deepEqual(counted(first), { files: [OWN_STEPS], pages: 1 });
  });

  // docs/tasks/rerun-cap-2.md: each of these failed on regress.ts before it.

  /** mergeRuns of pages of tests/e2e/run.mjs (page()), with the steps named in `fail` of each page failing. */
  const pages = (lists: string[][], kind: (file: string) => Kind, fail: string[][] = []) =>
    mergeRuns(
      'e2e:chromium',
      lists.map((units, i) => {
        const p = page(units, kind);
        const steps = p.run.steps.map((s) => (fail[i]?.includes(s.name) ? { ...s, status: 'fail' as const, error: 'check' } : s));
        return { ...p, code: steps.some((s) => s.status === 'fail') ? 1 : p.code, run: { ...p.run, steps } };
      }),
      100,
      { node: 'v', cpus: 1, apps: 1 },
    );
  const WORKERS = AFTER[1].name;

  it('1: a page with a failed step whose console check fails too counts its failed file, not the page: three such pages run again', async () => {
    const units = [OWN_STEPS, ...named(30)];
    const lists = shard(units, 3).map((l) => l.filter((u) => u !== OWN_STEPS));
    const go = lane({ ...kinds(lists.map((l) => l[1]), ['fail', 'ok']), ...kinds(lists.map((l) => l[3]), ['console', 'ok']) });
    const first = go(units, 3);
    assert.deepEqual(counted(first), { files: lists.map((l) => l[1]).sort(), pages: 0 });
    assert.equal(first.pageWide, undefined);
    assert.deepEqual(first.failures.filter((f) => f.file === OWN_STEPS).map((f) => [f.name, f.page]), [[LAST_CHECK, true]]);
    const { r, asked } = await twice(first, go, 3);
    // The pages run again whole, their console check with them; what counted stays as it was.
    assert.deepEqual(asked, [units]);
    assert.equal(r.ok, true);
    assert.deepEqual(counted(r), counted(first));
    // A page whose start failed, and its steps with it, still counts as well: 1 page and 5 files.
    const boot = pages([named(5)], () => 'fail', [[BEFORE[0].name]]);
    assert.deepEqual(counted(boot), { files: named(5), pages: 1 });
    assert.deepEqual(boot.pageWide, [`run 1: ${BEFORE[0].name}`]);
  });

  /**
   * A page with `file` on it that dies in run.mjs's first step after its step files (Target crashed), then throws outside
   * its steps; or just past that step, where it skips (a page without run.mjs's own).
   */
  const dies = (file: string) => (p: Page) => {
    const at = p.run.steps.findIndex((s) => s.name === AFTER[0].name);
    if (!p.units.includes(file) || at < 0) return p;
    const s = p.run.steps[at];
    return { ...p, code: 1, run: { ...p.run, steps: [...p.run.steps.slice(0, at), s.status === 'skip' ? s : { ...s, status: 'fail' as const, error: 'Target crashed' }] } };
  };

  it('2: a page that dies in run.mjs’s steps after its step files did not stop in the last of them; it runs again all the same', () => {
    // Every step file passed; run.mjs's next step crashed the page, then it threw outside its steps.
    const first = lane({}, dies('s02.mjs'))([OWN_STEPS, 's01.mjs', 's02.mjs'], 1);
    assert.equal(first.stoppedIn, undefined);
    assert.deepEqual(first.unfinished, [OWN_STEPS, 's02.mjs']);
    assert.deepEqual(counted(first), { files: [OWN_STEPS], pages: 0 });
    // The same past run.mjs's steps it skips (a page without run.mjs's own), after a failed step.
    const second = lane({ 's01.mjs': ['fail'] }, dies('s02.mjs'))(['s01.mjs', 's02.mjs'], 1);
    assert.equal(second.stoppedIn, undefined);
    assert.deepEqual(second.unfinished, ['s02.mjs']);
    assert.deepEqual(counted(second), { files: ['s01.mjs'], pages: 0 });
  });

  it('2: a step file on whose page run.mjs’s steps after the step files die every time fails the lane', async () => {
    // s03 on the page crashes run.mjs's first step after the step files.
    const units = [OWN_STEPS, 's01.mjs', 's02.mjs', 's03.mjs'];
    const go = lane({}, dies('s03.mjs'));
    const one = await twice(go(units, 1), go, 1);
    assert.equal(one.r.ok, false);
    assert.deepEqual(one.asked, [[OWN_STEPS, 's03.mjs']]);
    // A page without run.mjs's own: s02 fails once, s05 on the page makes it die past the step files.
    const without = lane({ 's02.mjs': ['fail', 'ok'] }, dies('s05.mjs'));
    const two = await twice(without(named(5), 1), without, 1);
    assert.equal(two.r.ok, false);
    assert.deepEqual(two.asked, [['s02.mjs', 's05.mjs']]);
  });

  it('3: a page whose two checks fail is one entry with its number, counted once; pages with the same check stay apart', () => {
    const one = pages([[OWN_STEPS, 's01.mjs']], () => 'console', [[WORKERS]]);
    assert.deepEqual(counted(one), { files: [], pages: 1 });
    assert.deepEqual(one.pageWide, [`run 1: ${WORKERS}; ${LAST_CHECK}`]);
    assert.ok(one.failures.every((f) => f.page), JSON.stringify(one.failures));
    const three = pages([[OWN_STEPS, 's01.mjs'], ['s02.mjs'], ['s03.mjs']], (f) => (f === 's02.mjs' ? 'ok' : 'console'), [[WORKERS], [], []]);
    assert.deepEqual(counted(three), { files: [], pages: 2 });
    assert.deepEqual(three.pageWide, [`run 1: ${WORKERS}; ${LAST_CHECK}`, `run 3: ${LAST_CHECK}`]);
  });

  it('4: a page whose console check failed ran its files to their end: the summary says they may not have', async (t) => {
    const units = [OWN_STEPS, ...named(10)];
    const go = lane({ 's05.mjs': ['console', 'ok'] });
    const { r } = await twice(go(units, 2), go, 2);
    assert.equal(r.ok, true);
    const text = printed(t, r);
    assert.match(text, new RegExp(`\\npassed when run again \\(1\\):\\n {2}e2e:chromium: ${OWN_STEPS}\\n {4}the first time: ${LAST_CHECK}\\n`));
    assert.match(text, /\nmay not have run to their end the first time, passed when run again \(5\):\n {2}e2e:chromium: s0[0-9]\.mjs, /);
    assert.match(text, /\nresult: passed, 1 passed only when run again, 5 may not have run to their end the first time$/);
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

describe('regress: run again, a browser lane end to end', () => {
  // A tree of the regress scripts whose tests/e2e/run.mjs stands in for the real one: a page of STEP_FILES writing
  // RESULTS, where the step files listed in crash.txt crash the page in their step the first time they run.
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-rerun-e2e-'));
  const e2e = path.join(tree, 'tests/e2e');
  const units = Array.from({ length: 30 }, (_, i) => `s${String(i + 1).padStart(2, '0')}.mjs`);
  before(() => {
    fs.mkdirSync(path.join(tree, 'scripts'));
    for (const f of ['scripts/regress.ts', 'scripts/regress-plan.ts', 'scripts/regress-node.ts', 'scripts/tree.ts']) fs.copyFileSync(path.join(root, f), path.join(tree, f));
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(tree, 'node_modules'));
    fs.mkdirSync(path.join(e2e, 'steps'), { recursive: true });
    for (const u of units) fs.writeFileSync(path.join(e2e, 'steps', u), '');
    const page = [
      "import fs from 'node:fs';",
      "const at = (f) => new URL(f, import.meta.url);",
      "const crash = fs.readFileSync(at('crash.txt'), 'utf8').split('\\n');",
      "const units = process.env.STEP_FILES.split(',');",
      'const steps = [];',
      'const files = [];',
      "const step = (file, name, ok, always = false) => steps.push({ file, name, status: ok ? 'ok' : 'fail', ms: 1, always, ...(ok ? {} : { error: 'page.evaluate: Target crashed' }) });",
      "const ran = (file) => (fs.appendFileSync(at('ran.txt'), `${file}\\n`), fs.readFileSync(at('ran.txt'), 'utf8').split('\\n').filter((l) => l === file).length);",
      'const end = (code) => {',
      "  fs.writeFileSync(process.env.RESULTS, JSON.stringify({ browser: 'chromium', version: '1', ms: 1, steps, files }));",
      '  console.log(`chromium 1: ${steps.length} steps`);',
      '  process.exit(code);',
      '};',
      "if (units.includes('run.mjs')) ran('run.mjs');",
      "step('run.mjs', 'page is cross-origin isolated and boots', true, true);",
      "for (const file of units.filter((u) => u !== 'run.mjs').sort()) {",
      '  const crashed = ran(file) === 1 && crash.includes(file);',
      '  files.push({ file, ms: 1 });',
      '  step(file, `${file} step`, !crashed);',
      '  if (crashed) end(1);',
      '}',
      "if (units.includes('run.mjs')) step('run.mjs', 'own step after the step files', true);",
      `step('run.mjs', '${LAST_CHECK}', true, true);`,
      'end(0);',
    ];
    fs.writeFileSync(path.join(e2e, 'run.mjs'), `${page.join('\n')}\n`);
    const plan = { tier: 'affected', changed: [], unknown: [], quiet: [], lanes: [{ lane: 'e2e:chromium', files: [OWN_STEPS, ...units], why: Object.fromEntries([OWN_STEPS, ...units].map((f) => [f, ['by hand']])), recordOnly: false }] };
    fs.writeFileSync(path.join(tree, 'plan.json'), JSON.stringify(plan));
  });
  after(() => fs.rmSync(tree, { recursive: true, force: true }));

  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  /** npm run regress of the plan in two pages, with `crash` crashing their page once; how often each unit ran. */
  const regress = (crash: string[], ...args: string[]) => {
    const out = path.join(tree, 'out');
    fs.rmSync(out, { recursive: true, force: true });
    fs.writeFileSync(path.join(e2e, 'crash.txt'), crash.join('\n'));
    fs.writeFileSync(path.join(e2e, 'ran.txt'), '');
    const r = spawnSync(process.execPath, [path.join(tree, 'scripts/regress.ts'), '--plan-file', path.join(tree, 'plan.json'), '--no-build', '--shards', '2', '--out', out, ...args], { cwd: tree, env, encoding: 'utf8' });
    const summary = spawnSync(process.execPath, [path.join(tree, 'scripts/regress.ts'), 'summary', out], { cwd: tree, env, encoding: 'utf8' });
    const ran = new Map<string, number>();
    for (const l of fs.readFileSync(path.join(e2e, 'ran.txt'), 'utf8').split('\n').filter(Boolean)) ran.set(l, (ran.get(l) ?? 0) + 1);
    return { ...r, summary, ran, lane: JSON.parse(fs.readFileSync(path.join(out, 'e2e.chromium.json'), 'utf8')) as LaneResult };
  };

  it('each page crashes in its 3rd step file: 2 failed; they and what the pages did not get to run again, in two pages, and pass', () => {
    const pages = shard([OWN_STEPS, ...units], 2);
    const crash = pages.map((p) => p.filter((u) => u !== OWN_STEPS)[2]);
    const r = regress(crash);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const again = r.lane.passedOnRerun?.map((p) => p.file) ?? [];
    assert.deepEqual(again, [OWN_STEPS, ...pages.flatMap((p) => p.filter((u) => u !== OWN_STEPS).slice(2))].sort());
    // Each ran to its end once; the pages that crashed started again with run.mjs's steps (in the first page).
    for (const u of [OWN_STEPS, ...units]) assert.equal(r.ran.get(u), crash.includes(u) || u === OWN_STEPS ? 2 : 1, u);
    assert.equal(r.stdout.match(/\[e2e:chromium 2\/2\] chromium/g)?.length, 2, 'run again in two pages');
    assert.equal(r.lane.counts.failed, 0);
    // The summary tells the two that failed from what their pages did not get to.
    assert.match(r.summary.stdout, new RegExp(`\\npassed when run again \\(2\\):\\n {2}e2e:chromium: ${crash.toSorted()[0]}\\n {4}the first time: `));
    assert.match(r.summary.stdout, new RegExp(`\\nmay not have run to their end the first time, passed when run again \\(${again.length - 2}\\):\\n {2}e2e:chromium: ${OWN_STEPS}, `));
    assert.match(r.summary.stdout, new RegExp(`result: passed, 2 passed only when run again, ${again.length - 2} may not have run to their end the first time\\n`));
  });

  it('--no-rerun: the same crashes fail the lane, nothing runs again', () => {
    const crash = shard([OWN_STEPS, ...units], 2).map((p) => p.filter((u) => u !== OWN_STEPS)[2]);
    const r = regress(crash, '--no-rerun');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.ok([...r.ran.values()].every((n) => n === 1));
    assert.equal(r.lane.passedOnRerun, undefined);
    assert.deepEqual(r.lane.stoppedIn, crash.sort());
    assert.match(r.summary.stdout, /result: FAILED \(e2e:chromium\)\n/);
  });
});

describe('regress:docker: e2e-noapps:chromium', () => {
  it('two shards on the four cores of a full run', () => {
    const slot = slotsFor([...Array(16).keys()], LAYOUT.flatMap((s) => s.lanes), LAYOUT, false, (c) => [c - (c % 2), c - (c % 2) + 1]).find((s) => s.lanes.includes('e2e-noapps:chromium'));
    assert.equal(slot?.cpus.length, 4);
    assert.deepEqual(laneOptions('e2e-noapps:chromium', 4), ['--shards', '2']);
  });

  it('runs on the first slot to be done with its own lanes, not after Chromium', async (t) => {
    // The lanes' times on a clock of the test's own: on a busy machine a stall of 40 ms reorders real timers.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => t.mock.timers.reset());
    const slots = [
      { lanes: ['typecheck', 'unit', 'integration'] as DockerLane[], cpus: [0, 1] },
      { lanes: ['e2e:chromium', 'e2e-noapps:chromium'] as DockerLane[], cpus: [2, 3] },
      { lanes: ['e2e:firefox'] as DockerLane[], cpus: [4, 5] },
    ];
    const ms: Partial<Record<DockerLane, number>> = { typecheck: 5, unit: 5, integration: 10, 'e2e:chromium': 60, 'e2e:firefox': 80, 'e2e-noapps:chromium': 10 };
    const ran: [DockerLane, number[]][] = [];
    let done = false;
    const running = runSlots(slots, FIRST_FREE, async (lane, cpus) => {
      await new Promise((r) => setTimeout(r, ms[lane]));
      ran.push([lane, cpus]);
    }).finally(() => (done = true));
    // The longest slot takes 80 ticks: one that never ends fails here rather than spinning (npm run regress has no timeout).
    for (let n = 0; !done; n++) {
      assert.ok(n < 1000, `runSlots did not end: ${JSON.stringify(ran)}`);
      t.mock.timers.tick(1);
      await new Promise(setImmediate);
    }
    await running;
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
