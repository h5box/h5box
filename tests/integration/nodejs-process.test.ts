// process object behavior: process.env semantics, allowedNodeEnvironmentFlags,
// --title, chdir error details, #<process> constructor name, exitCode override
// on uncaught/beforeExit, active handle/resource tracking, and POSIX credentials.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js process bindings', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  const run = async (args: string[], cwd = '/work') => {
    const r = await t.exec(['/usr/bin/node', ...args], { cwd });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    return r.stdout;
  };

  it('implements process.env prototype, symbols, empty keys, structuredClone, and DEP0104', async () => {
    const code = `
      const assert = require('node:assert');
      const warnings = [];
      process.on('warning', (w) => warnings.push(w));

      assert.strictEqual(process.env.hasOwnProperty, Object.prototype.hasOwnProperty);
      assert.strictEqual(Object.hasOwn(process.env, 'hasOwnProperty'), false);
      process.env.hasOwnProperty = 'own';
      assert.strictEqual(process.env.hasOwnProperty, 'own');
      assert.strictEqual(Object.hasOwn(process.env, 'hasOwnProperty'), true);
      delete process.env.hasOwnProperty;

      const sym = Symbol('env');
      assert.strictEqual(process.env[sym], undefined);
      assert.strictEqual(sym in process.env, false);
      assert.strictEqual(delete process.env[sym], true);
      assert.throws(() => { process.env[sym] = 'x'; }, TypeError);
      assert.throws(() => { process.env.X = sym; }, TypeError);

      process.env[''] = 'ignored';
      assert.strictEqual(process.env[''], undefined);

      process.env.OBJ = undefined;
      assert.strictEqual(process.env.OBJ, 'undefined');

      const cloned = structuredClone(process.env);
      assert.deepEqual(cloned, process.env);

      setImmediate(() => {
        assert.strictEqual(warnings.length, 1);
        assert.strictEqual(warnings[0].name, 'DeprecationWarning');
        assert.strictEqual(warnings[0].code, 'DEP0104');
        console.log('ok');
      });
    `;
    assert.equal(await run(['--pending-deprecation', '-e', code]), 'ok\n');
  });

  it('supports --title, chdir error path/dest, allowedNodeEnvironmentFlags, and #<process>', async () => {
    const code = `
      'use strict';
      const assert = require('node:assert');
      assert.strictEqual(process.title, 'demo-title');
      assert.strictEqual(process.allowedNodeEnvironmentFlags.has('--perf-basic-prof'), true);
      assert.strictEqual(process.allowedNodeEnvironmentFlags.has('perf_basic_prof'), true);
      assert.strictEqual(process.allowedNodeEnvironmentFlags.has('-r'), true);
      assert.throws(() => { delete process.exitCode; }, /Cannot delete property 'exitCode' of #<process>/);
      assert.throws(() => process.chdir('no-such-dir'), {
        code: 'ENOENT',
        syscall: 'chdir',
        path: process.cwd(),
        dest: 'no-such-dir',
        message: /chdir .+ -> 'no-such-dir'/,
      });
      console.log('ok');
    `;
    assert.equal(await run(['--title=demo-title', '-e', code]), 'ok\n');
  });

  it('honors process.exitCode=0 set in exit listener after uncaught or beforeExit throw', async () => {
    const r1 = await t.exec(
      ['/usr/bin/node', '-e', `process.on('exit', () => { process.exitCode = 0; }); throw new Error('boom');`],
      { cwd: '/work' },
    );
    assert.equal(r1.code, 0, r1.stderr);

    const r2 = await t.exec(
      [
        '/usr/bin/node',
        '-e',
        `let exited = false;
         process.on('exit', () => { exited = true; process.exitCode = 0; console.log('exited'); });
         process.on('beforeExit', () => { throw new Error('beforeExit boom'); });`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, 'exited\n');
  });

  it('strips trailing -- from worker execArgv and tracks active TCP handles and resources', async () => {
    const code = `
      const assert = require('node:assert');
      const net = require('node:net');
      const { Worker } = require('node:worker_threads');

      const w = new Worker("require('worker_threads').parentPort.postMessage(process.execArgv)", {
        eval: true,
        execArgv: ['--pending-deprecation', '--'],
      });
      w.once('message', (argv) => {
        assert.deepStrictEqual(argv, ['--pending-deprecation']);
      });

      const srv = net.createServer((c) => {
        const handles = process._getActiveHandles();
        assert.ok(handles.includes(srv));
        assert.ok(handles.includes(c));
        assert.strictEqual(process.getActiveResourcesInfo().filter((x) => x === 'TCPServerWrap').length, 1);
        assert.strictEqual(process.getActiveResourcesInfo().filter((x) => x === 'TCPSocketWrap').length, 2);
        c.end();
        srv.close();
      }).listen(0, '127.0.0.1', () => {
        const cli = net.connect(srv.address().port, '127.0.0.1', () => {
          assert.ok(process._getActiveHandles().includes(cli));
        });
        cli.resume();
      });

      w.once('exit', (code) => {
        assert.strictEqual(code, 0);
        console.log('ok');
      });
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('resolves POSIX user/group names and reports unknown credentials and EPERM', async () => {
    const code = `
      const assert = require('node:assert');
      assert.throws(() => process.seteuid('no-such-user-xyz'), {
        code: 'ERR_UNKNOWN_CREDENTIAL',
        message: 'User identifier does not exist: no-such-user-xyz',
      });
      assert.throws(() => process.setegid('no-such-group-xyz'), {
        code: 'ERR_UNKNOWN_CREDENTIAL',
        message: 'Group identifier does not exist: no-such-group-xyz',
      });
      assert.throws(() => process.setgroups([0, 'no-such-group-xyz']), {
        code: 'ERR_UNKNOWN_CREDENTIAL',
        message: 'Group identifier does not exist: no-such-group-xyz',
      });
      assert.throws(() => process.initgroups('nobody', 'no-such-group-xyz'), {
        code: 'ERR_UNKNOWN_CREDENTIAL',
        message: 'Group identifier does not exist: no-such-group-xyz',
      });

      process.setegid('nogroup');
      assert.strictEqual(process.getegid(), 65534);
      process.seteuid('nobody');
      assert.strictEqual(process.geteuid(), 65534);
      // Drop back to root and permanently setuid to nobody to verify EPERM format.
      process.seteuid(0);
      process.setuid('nobody');
      assert.strictEqual(process.getuid(), 65534);
      assert.throws(() => process.setuid(0), /^Error: EPERM, .+/);
      console.log('ok');
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });
});
