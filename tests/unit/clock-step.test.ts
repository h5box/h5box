// scripts/clock-step.ts, the stepped wall clock tests can be run under (docs/testing.md, 宿主时钟被拨): preloaded,
// it steps Date.now(), new Date() and Date() in the thread and in the worker threads it starts, at the same moments,
// and leaves the monotonic clock; the script it gives pages does the same in a realm of its own.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { clockStep, stepClock } from '../../scripts/clock-step.ts';

const root = path.join(import.meta.dirname, '../..');

/** How far the wall clock is ahead of the host clock, in steps of 1000 ms. */
const PROBE = `
const ahead = () => Math.round((Date.now() - (performance.timeOrigin + performance.now())) / 1000); // wall clock: what is stepped
const { Worker } = require('node:worker_threads');
const a = ahead();
const t0 = performance.now();
while (performance.now() - t0 < 250);
const b = ahead();
// A module, as the kernel's workers under Node are: an eval'd script's worker does not run --import.
const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent('import { parentPort } from "node:worker_threads"; parentPort.postMessage(Math.round((Date.now() - (performance.timeOrigin + performance.now())) / 1000));'))); // wall clock: what is stepped
w.once('message', (inWorker) => {
  console.log(JSON.stringify({ a, b, inWorker, main: ahead(), date: Math.round((new Date().getTime() - Date.now()) / 1000), given: new Date(5).getTime(), text: typeof Date(), real: new Date() instanceof Date })); // wall clock: what is stepped
  w.terminate();
});
`;

describe('the stepped wall clock', () => {
  it('steps in the thread and its worker threads alike, and nothing without H5BOX_CLOCK_STEP', () => {
    const run = (step?: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, H5BOX_CLOCK_STEP: step ?? '' };
      delete env.H5BOX_CLOCK_STEP_FROM;
      return JSON.parse(execFileSync(process.execPath, ['--import', path.join(root, 'scripts/clock-step.ts'), '--input-type=commonjs', '-e', PROBE], { env, encoding: 'utf8' }));
    };
    const s = run('1000/50');
    // 250 ms: 5 steps (one either way at the ends), and the worker on the same count as the thread that started it.
    assert.ok(s.b - s.a >= 4 && s.b - s.a <= 6, JSON.stringify(s));
    assert.ok(Math.abs(s.inWorker - s.main) <= 1, JSON.stringify(s));
    assert.deepEqual([s.date, s.given, s.text, s.real], [0, 5, 'string', true]);
    const none = run();
    assert.deepEqual([none.a, none.b, none.inWorker, none.main], [0, 0, 0, 0]);
  });

  it("a page's realm: the same steps from the same moment", () => {
    const ctx = vm.createContext({ performance });
    vm.runInContext(`(${stepClock})(1000, 50, ${performance.timeOrigin + performance.now()});`, ctx);
    const ahead = () => Math.round(vm.runInContext('Date.now() - (performance.timeOrigin + performance.now())', ctx) / 1000); // wall clock: what is stepped
    const a = ahead();
    const t0 = performance.now();
    while (performance.now() - t0 < 250);
    assert.ok(ahead() - a >= 4, `${a} to ${ahead()}`);
    assert.equal(vm.runInContext('new Date(7).getTime()', ctx), 7);
  });

  it('reads <step>/<every> and refuses anything else', () => {
    assert.deepEqual(clockStep('3000/32000'), { step: 3000, every: 32000 });
    assert.equal(clockStep(''), null);
    assert.throws(() => clockStep('3000'), /<step ms>\/<every ms>/);
    assert.throws(() => clockStep('3000/0'), /<step ms>\/<every ms>/);
  });
});
