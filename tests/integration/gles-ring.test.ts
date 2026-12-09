// GLES/EGL command-ring swap backpressure (tools/toolchain/gles/ring.c, egl.c; docs/gui.md 默认帧缓冲、浏览器出帧怪癖与 EGL 约定):
// runs the committed WALI test binary gles-ring (tools/toolchain/gles/ring-test.c) in the real h5box
// kernel with real pthreads and SYS_futex, covering 2^32 wraparound, >2 GiB out-of-window positions,
// thread exit / ring replacement, multi-surface alternating swaps, interval 1 vs 0 backpressure,
// ring LOST (pre-lost and mid-wait), and a multi-surface wraparound stress test.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

describe('GLES/EGL command-ring swap backpressure (gles-ring)', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  for (const mode of ['window', 'ring-change', 'multi-surface', 'lost', 'stress-wrap']) {
    it(`passes ${mode} without hanging`, async () => {
      const r = await t.exec(['gles-ring', mode], { timeoutMs: 15000 });
      assert.equal(r.signal, null, `gles-ring ${mode} killed by signal ${r.signal} (timeout?):\n${r.stdout}\n${r.stderr}`);
      assert.equal(r.code, 0, `gles-ring ${mode} failed (code ${r.code}):\n${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /^checks \d+ failed 0$/m, r.stdout);
    });
  }
});
