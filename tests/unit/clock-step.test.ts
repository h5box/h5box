// scripts/clock-step.ts, the stepped wall clock tests can be run under (docs/testing.md, 宿主时钟被拨): preloaded,
// it steps Date.now(), new Date() and Date() in the thread and in the worker threads it starts, at the same moments,
// and leaves the monotonic clock; the script it gives pages does the same in a realm of its own. Each reading is
// checked against the steps due by the host clock around it, so a busy machine changes how many, not whether; the
// steps are of STEP ms, so that the host's own wall clock, stepped by seconds meanwhile, does not count.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { clockStep, stepClock } from '../../scripts/clock-step.ts';

const root = path.join(import.meta.dirname, '../..');
/** A step, in ms: far more than time synchronisation ever steps the host's wall clock. */
const STEP = 100_000_000;

/**
 * A reading of the wall clock: how far ahead of the host clock it is, in whole steps of STEP ms, and the steps due by
 * the host clock just before and just after it (every 50 ms since `from`).
 */
const READ = `(from) => {
  const before = performance.timeOrigin + performance.now();
  const wall = Date.now(); // wall clock: what is stepped
  const after = performance.timeOrigin + performance.now();
  return { ahead: Math.round((wall - after) / ${STEP}), due: [Math.floor(before / 50) - Math.floor(from / 50), Math.floor(after / 50) - Math.floor(from / 50)] };
}`;

const PROBE = `
const read = ${READ};
const from = Number(process.env.H5BOX_CLOCK_STEP_FROM || performance.timeOrigin + performance.now());
const { Worker } = require('node:worker_threads');
const first = read(from);
const t0 = performance.now();
while (performance.now() - t0 < 250);
const later = read(from);
// A module, as the kernel's workers under Node are: an eval'd script's worker does not run --import.
const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent('import { parentPort } from "node:worker_threads"; parentPort.postMessage((' + ${JSON.stringify(READ)} + ')(' + from + '));')));
w.once('message', (inWorker) => {
  console.log(JSON.stringify({ first, later, inWorker, date: Math.round((new Date().getTime() - Date.now()) / ${STEP}), given: new Date(5).getTime(), text: typeof Date(), real: new Date() instanceof Date })); // wall clock: what is stepped
  w.terminate();
});
`;

/** Whether a reading is as many steps ahead as were due around it. */
const onTime = (r: { ahead: number; due: [number, number] }) => r.ahead >= r.due[0] && r.ahead <= r.due[1];

describe('the stepped wall clock', () => {
  it('steps in the thread and its worker threads alike, and nothing without H5BOX_CLOCK_STEP', () => {
    const run = (step?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, H5BOX_CLOCK_STEP: step ?? '' };
      delete env.H5BOX_CLOCK_STEP_FROM;
      return JSON.parse(execFileSync(process.execPath, ['--import', path.join(root, 'scripts/clock-step.ts'), '--input-type=commonjs', '-e', PROBE], { env, encoding: 'utf8' }));
    };
    const s = run(`${STEP}/50`);
    for (const r of [s.first, s.later, s.inWorker]) assert.ok(onTime(r), JSON.stringify(s));
    // 250 ms of the host clock: at least 4 steps more.
    assert.ok(s.later.ahead - s.first.ahead >= 4, JSON.stringify(s));
    assert.deepEqual([s.date, s.given, s.text, s.real], [0, 5, 'string', true]);
    const none = run();
    assert.deepEqual([none.first.ahead, none.later.ahead, none.inWorker.ahead], [0, 0, 0]);
  });

  it("a page's realm: the same steps from the same moment", () => {
    const from = performance.timeOrigin + performance.now();
    const ctx = vm.createContext({ performance });
    vm.runInContext(`(${stepClock})(${STEP}, 50, ${from});`, ctx);
    const read = vm.runInContext(READ, ctx);
    const first = read(from);
    const t0 = performance.now();
    while (performance.now() - t0 < 250);
    const later = read(from);
    assert.ok(onTime(first) && onTime(later) && later.ahead - first.ahead >= 4, JSON.stringify({ first, later }));
    assert.equal(vm.runInContext('new Date(7).getTime()', ctx), 7);
  });

  it('reads <step>/<every> and refuses anything else', () => {
    assert.deepEqual(clockStep('3000/32000'), { step: 3000, every: 32000 });
    assert.equal(clockStep(''), null);
    assert.throws(() => clockStep('3000'), /<step ms>\/<every ms>/);
    assert.throws(() => clockStep('3000/0'), /<step ms>\/<every ms>/);
  });
});
