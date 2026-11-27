// JavaScript executables (kernel/loader.ts): processes without a linear
// memory, and the kernel calls made for them, spawn (posix_spawn) and
// wait_events (a cancellable epoll_wait), exercised by a small program
// bundled here with esbuild (jsexe-probe.ts). Needs neither demo/apps nor the
// Node.js runtime. They run only in a kernel booted with jsExecutables.

import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import * as esbuild from 'esbuild';
import { SCRIPT_MAGIC, SCRIPT_TAIL_MARKER } from '../../src/kernel/loader.ts';
import { DATA_MARKER } from '../../src/runtime/script.ts';
import { boot, type TestKernel } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));

describe('JavaScript executables', () => {
  let t: TestKernel;
  let probe: string;
  before(async () => {
    t = boot({ kernel: { jsExecutables: true } });
    const out = await esbuild.build({ entryPoints: [join(here, 'jsexe-probe.ts')], bundle: true, write: false, format: 'iife', target: 'es2022' });
    probe = SCRIPT_MAGIC + out.outputFiles[0].text;
    t.kernel.writeFile('/bin/probe', probe, 0o755);
    t.kernel.writeFile('/tmp/script', '#!/bin/probe args\n', 0o755);
  });
  after(() => t.stop());

  it('are not executable unless the kernel was booted with jsExecutables', async () => {
    const plain = boot();
    try {
      plain.kernel.writeFile('/bin/probe', probe, 0o755);
      await assert.rejects(plain.exec(['/bin/probe', 'args']), /EACCES/);
      const viaShell = await plain.exec(['sh', '-c', '/bin/probe args; echo status=$?']);
      assert.match(viaShell.stdout, /status=12[67]\n$/);
      assert.doesNotMatch(viaShell.stdout, /\["\/bin\/probe"/);
    } finally {
      plain.stop();
    }
  });

  it('run as processes with arguments and an exit status, also through #!', async () => {
    const r = await t.exec(['/bin/probe', 'args', 'x']);
    assert.deepEqual([r.code, r.stdout], [7, '["/bin/probe","args","x"] true\n']);
    const viaShell = await t.exec(['sh', '-c', '/tmp/script y; echo status=$?']);
    assert.equal(viaShell.stdout, '["/bin/probe","args","/tmp/script","y"] true\nstatus=7\n');
  });

  it('start children with spawn', async () => {
    const r = await t.exec(['/bin/probe', 'spawn']);
    assert.equal(r.code, 0, r.stderr);
    const lines = r.stdout.split('\n');
    assert.equal(lines[0], 'echo: from child');
    assert.equal(lines[1], 'waited true status 0');
    assert.equal(lines[2], 'cwd: /tmp');
    assert.equal(lines[3], 'own group: true true');
    assert.equal(lines[4], 'missing: -2');
    assert.equal(lines[5], 'bad request: -22');
  });

  it('wait for events in a way a synchronous call or a signal ends', async () => {
    const r = await t.exec(['/bin/probe', 'wait']);
    assert.equal(r.stdout, 'cancelled with [] by the call, then /\ntimeout: []\nsignal: -4\n', r.stderr);
    assert.equal(r.code, 0);
  });
  it('get the data after the program, without what follows the tail marker (the program reads that from its file)', async () => {
    t.kernel.writeFile('/bin/probe-tail', `${probe}${DATA_MARKER}abc${SCRIPT_TAIL_MARKER}xyz`, 0o755);
    const r = await t.exec(['/bin/probe-tail', 'data']);
    assert.deepEqual([r.code, r.stdout], [0, '"abc"\n'], r.stderr);
  });
});
