// os, credentials, perf_hooks/Histogram/node:bench, uv constants & errmap,
// constants null-prototype, icu getStringWidth, and v8 cachedDataVersionTag
// (src/nodejs/loop.ts, uv.ts, bindings/{core,histogram,icu,index}.ts, cli.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js os, performance/histogram, bench, uv, icu and v8 bindings', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  it('supports live os.tmpdir, priority errors, buffer userInfo, and null-prototype constants', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '--expose-internals',
        '-e',
        `const assert = require('node:assert');
         const os = require('node:os');
         const { internalBinding } = require('internal/test/binding');
         process.env.TMPDIR = '/custom-tmp/';
         assert.strictEqual(os.tmpdir(), '/custom-tmp');
         process.env.TMPDIR = '/';
         assert.strictEqual(os.tmpdir(), '/');
         process.env.LIVE_ENV_TEST = 'hello';
         assert.strictEqual(internalBinding('credentials').safeGetenv('LIVE_ENV_TEST'), 'hello');
         const info = os.userInfo();
         const bufInfo = os.userInfo({ encoding: 'buffer' });
         assert.ok(Buffer.isBuffer(bufInfo.username));
         assert.strictEqual(bufInfo.username.toString('utf8'), info.username);
         assert.strictEqual(bufInfo.homedir.toString('utf8'), info.homedir);
         assert.throws(() => os.getPriority(999999), { code: 'ERR_SYSTEM_ERROR' });
         const c = internalBinding('constants');
         assert.strictEqual(Object.getPrototypeOf(c), null);
         assert.strictEqual(Object.getPrototypeOf(c.os), null);
         assert.strictEqual(Object.getPrototypeOf(c.fs), null);
         const nifs = os.networkInterfaces();
         assert.deepStrictEqual(Object.keys(nifs), ['lo', 'eth0']);
         assert.deepStrictEqual(nifs.lo.map((a) => [a.family, a.address, a.mac, a.internal]), [
           ['IPv4', '127.0.0.1', '00:00:00:00:00:00', true],
           ['IPv6', '::1', '00:00:00:00:00:00', true],
         ]);
         assert.strictEqual(nifs.lo[1].scopeid, 0);
         assert.deepStrictEqual(nifs.eth0.map((a) => [a.family, a.address, a.mac, a.internal]), [
           ['IPv4', '10.0.2.15', '52:54:00:12:34:56', false],
         ]);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it('tracks event loop milestones, uvMetricsInfo, ELU, ELD histogram, and Histogram CI/skewness', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `const assert = require('node:assert');
         const { performance, monitorEventLoopDelay, createHistogram } = require('node:perf_hooks');
         const nt = performance.nodeTiming;
         assert.ok(nt.nodeStart < nt.v8Start);
         assert.ok(nt.v8Start < nt.environment);
         assert.ok(nt.environment < nt.bootstrapComplete);
         assert.strictEqual(nt.loopExit, -1);
         assert.strictEqual(typeof nt.idleTime, 'number');
         const elu1 = performance.eventLoopUtilization();
         assert.ok(elu1.utilization >= 0 && elu1.utilization <= 1);
         const metrics = performance.nodeTiming.uvMetricsInfo;
         assert.strictEqual(typeof metrics.loopCount, 'number');
         const eld = monitorEventLoopDelay({ resolution: 10 });
         eld.enable();
         const h = createHistogram();
         for (const v of [10, 20, 30, 40, 50, 100]) h.record(v);
         const ci = h.meanCI({ confidence: 0.95 });
         assert.ok(ci.lower < ci.mean && ci.mean < ci.upper);
         const pci = h.percentileCI(50, { confidence: 0.95 });
         assert.ok(pci.lower <= pci.value && pci.value <= pci.upper);
         assert.strictEqual(typeof h.skewness, 'number');
         assert.strictEqual(typeof h.kurtosis, 'number');
         setTimeout(() => {
           eld.disable();
           assert.ok(performance.nodeTiming.loopStart >= performance.nodeTiming.bootstrapComplete);
           assert.ok(eld.count >= 1);
           assert.ok(performance.nodeTiming.uvMetricsInfo.loopCount >= 1);
           console.log('ok');
         }, 20);`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it('runs node:bench CLI and validates bench arguments', async () => {
    t.kernel.writeFile(
      '/work/sample.bench.cjs',
      `const { bench } = require('node:bench');
       bench('noop', { samples: 3, warmup: 1 }, (b) => {
         b.record({ duration_ns: 100n, operations: 1 });
       });\n`,
      0o644,
    );
    const ok = await t.exec(
      ['/usr/bin/node', '--no-warnings', '--experimental-bench', '--bench', '--bench-reporter=json', '/work/sample.bench.cjs'],
      { cwd: '/work' },
    );
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /"type":"bench:complete"/);
    assert.match(ok.stdout, /"type":"bench:summary"/);

    const badIso = await t.exec(
      ['/usr/bin/node', '--experimental-bench', '--bench', '--bench-isolation=invalid', '/work/sample.bench.cjs'],
      { cwd: '/work' },
    );
    assert.equal(badIso.code, 9);
    assert.match(badIso.stderr, /invalid value for --bench-isolation/);

    const badSamples = await t.exec(
      ['/usr/bin/node', '--experimental-bench', '--bench', '--bench-samples=0', '/work/sample.bench.cjs'],
      { cwd: '/work' },
    );
    assert.equal(badSamples.code, 9);
    assert.match(badSamples.stderr, /--bench-samples must be greater than 0/);
  });

  it('exposes read-only UV_* constants with extensible uv binding, ICU string width, and v8 version tag', async () => {
    const r = await t.exec(
      [
        '/usr/bin/node',
        '--expose-internals',
        '-e',
        `'use strict';
         const assert = require('node:assert');
         const util = require('node:util');
         const v8 = require('node:v8');
         const { internalBinding } = require('internal/test/binding');
         const uv = internalBinding('uv');
         assert.throws(() => { uv.UV_ENOENT = 1; }, TypeError);
         assert.strictEqual(uv.errname(-111111), 'Unknown system error -111111');
         assert.strictEqual(uv.getErrorMessage(-111111), 'Unknown system error -111111');
         assert.strictEqual(util.getSystemErrorName(uv.UV_ENOENT), 'ENOENT');
         assert.ok(util.getSystemErrorMessage(uv.UV_ENOENT).length > 0);
         // Hangul medial/final Jamo have zero width; emoji modifier with expandEmojiSequence=false has width 0
         const icu = internalBinding('icu');
         assert.strictEqual(icu.getStringWidth('\\u1161', false, false), 0);
         assert.strictEqual(icu.getStringWidth('\\u{1F44B}\\u{1F3FD}', false, false), 2);
         const tag1 = v8.cachedDataVersionTag();
         assert.ok(tag1 !== 0);
         v8.setFlagsFromString('--allow-natives-syntax');
         const tag2 = v8.cachedDataVersionTag();
         assert.notStrictEqual(tag1, tag2);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });

  it('lists each active Timeout, Immediate, and pending FSReqCallback in process.getActiveResourcesInfo()', async () => {
    t.kernel.writeFile('/work/ar.txt', 'hello', 0o644);
    const r = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `const assert = require('node:assert');
         const fs = require('node:fs');
         const timers = [];
         for (let i = 0; i < 5; i++) timers.push(setTimeout(() => {}, 1000));
         const unrefed = setTimeout(() => {}, 1000);
         unrefed.unref();
         const imms = [];
         for (let i = 0; i < 3; i++) imms.push(setImmediate(() => {}));
         let opened = 0;
         for (let i = 0; i < 4; i++) {
           fs.open('/work/ar.txt', 'r', (err, fd) => {
             assert.ifError(err);
             fs.closeSync(fd);
             opened++;
           });
         }
         const info = process.getActiveResourcesInfo();
         assert.strictEqual(info.filter((x) => x === 'Timeout').length, 5);
         assert.strictEqual(info.filter((x) => x === 'Immediate').length, 3);
         assert.strictEqual(info.filter((x) => x === 'FSReqCallback').length, 4);
         assert.strictEqual(process._getActiveRequests().length, 4);
         for (const tm of timers) clearTimeout(tm);
         for (const im of imms) clearImmediate(im);
         assert.strictEqual(process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length, 0);
         assert.strictEqual(process.getActiveResourcesInfo().filter((x) => x === 'Immediate').length, 0);
         setImmediate(() => {
           assert.strictEqual(opened, 4);
           assert.strictEqual(process.getActiveResourcesInfo().filter((x) => x === 'FSReqCallback').length, 0);
           console.log('ok');
         });`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
  });
});
