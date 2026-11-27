// Node.js timers binding (src/nodejs/bindings/core.ts, createTimersBinding): when a timer set late in a tick is due.
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: timers', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  it('a timer set after a long synchronous stretch waits its full delay (getLibuvNow brings the loop time up to date)', async () => {
    // As readline's crlfDelay test does: work first, then a timer; the loop's time from the start of the tick is stale.
    // The script in the box measures with Date.now() as readline does (its crlfDelay compares wall-clock times).
    const script = [
      'const busy = Date.now();', // wall clock: the box's script, as readline measures
      'while (Date.now() - busy < 80);', // wall clock: the box's script, as readline measures
      'const set = Date.now();', // wall clock: the box's script, as readline measures
      'setTimeout(() => console.log(Date.now() - set), 100);', // wall clock: the box's script, as readline measures
    ].join('\n');
    t.kernel.writeFile('/tmp/timer-late.js', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/timer-late.js']);
    assert.equal(r.code, 0, r.stderr);
    const waited = Number(r.stdout.trim());
    assert.ok(waited >= 100, `the 100 ms timer ran after ${waited} ms`);
  });
});
