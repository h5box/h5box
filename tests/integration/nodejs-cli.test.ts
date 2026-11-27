// CLI flags, NODE_OPTIONS, dotenv (--env-file / util.parseEnv), --disable-proto,
// --disallow-code-generation-from-strings, --stack-trace-limit, --check stdin,
// and --abort-on-uncaught-exception (src/nodejs/cli.ts, bootstrap.ts, core.ts).

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js CLI, dotenv and abort-on-uncaught behavior', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  it('handles -p optional values, \\- escaping, --check stdin and flag conflicts', async () => {
    const p1 = await t.exec(['/usr/bin/node', '-p', '\\-42'], { cwd: '/work' });
    assert.equal(p1.code, 0, p1.stderr);
    assert.equal(p1.stdout, '-42\n');

    const p2 = await t.exec(['/usr/bin/node', '--print', '--eval=-0'], { cwd: '/work' });
    assert.equal(p2.code, 0, p2.stderr);
    assert.equal(p2.stdout, '-0\n');

    const bad = await t.exec(['/usr/bin/node', '-c', '-e', '1'], { cwd: '/work' });
    assert.equal(bad.code, 9);
    assert.match(bad.stderr, /either --check or --eval can be used, not both/);

    const neg = await t.exec(['/usr/bin/node', '--no-max-http-header-size', '-e', ''], { cwd: '/work' });
    assert.equal(neg.code, 9);
    assert.match(neg.stderr, /invalid negation because it is not a boolean option/);

    const dis = await t.exec(['/usr/bin/node', '-e', ''], { cwd: '/work', env: { NODE_OPTIONS: '--eval' } });
    assert.equal(dis.code, 9);
    assert.match(dis.stderr, /--eval is not allowed in NODE_OPTIONS/);

    const chk = await t.exec(['/bin/sh', '-c', 'printf "const x = 1;\\n" | /usr/bin/node --check'], { cwd: '/work' });
    assert.equal(chk.code, 0, chk.stderr);
  });

  it('loads --env-file and --env-file-if-exists before NODE_OPTIONS and supports util.parseEnv', async () => {
    t.kernel.writeFile(
      '/work/base.env',
      '# comment\nexport A = 1\nMULTI="line1\nline2"\nEXPAND="a\\nb"\nUNCLOSED="\nAFTER=ok\nNODE_NO_WARNINGS=1\n',
      0o644,
    );
    t.kernel.writeFile('/work/override.env', 'A=2\n', 0o644);

    const r = await t.exec(
      [
        '/usr/bin/node',
        '--env-file=/work/base.env',
        '--env-file=/work/override.env',
        '--env-file-if-exists=/work/missing.env',
        '-e',
        `const assert = require('node:assert');
         const util = require('node:util');
         assert.strictEqual(process.env.A, '2');
         assert.strictEqual(process.env.KEEP, 'parent');
         assert.strictEqual(process.env.MULTI, 'line1\\nline2');
         assert.strictEqual(process.env.EXPAND, 'a\\nb');
         assert.strictEqual(process.env.UNCLOSED, '"');
         assert.strictEqual(process.env.AFTER, 'ok');
         const parsed = util.parseEnv('K=v\\n');
         assert.strictEqual(Object.getPrototypeOf(parsed), null);
         assert.strictEqual(parsed.K, 'v');
         console.log('ok');`,
      ],
      { cwd: '/work', env: { KEEP: 'parent', PATH: '/usr/bin:/bin' } },
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'ok\n');
    assert.match(r.stderr, /\/work\/missing\.env not found/);

    const miss = await t.exec(['/usr/bin/node', '--env-file=/work/missing.env', '-e', ''], { cwd: '/work' });
    assert.equal(miss.code, 9);
    assert.match(miss.stderr, /\/work\/missing\.env: not found/);
  });

  it('supports --no-* negated flags, --pending_deprecation normalization, --disable-proto and --disallow-code-generation-from-strings', async () => {
    const r1 = await t.exec(
      [
        '/usr/bin/node',
        '--no-experimental-websocket',
        '--pending_deprecation',
        '--disable-proto=throw',
        '--disallow-code-generation-from-strings',
        '--stack-trace-limit=25',
        '-e',
        `const assert = require('node:assert');
         assert.strictEqual(typeof globalThis.WebSocket, 'undefined');
         assert.strictEqual(Error.stackTraceLimit, 25);
         assert.throws(() => ({}).__proto__, { code: 'ERR_PROTO_ACCESS' });
         assert.throws(() => eval('1'), EvalError);
         console.log('ok');`,
      ],
      { cwd: '/work' },
    );
    assert.equal(r1.code, 0, r1.stderr);
    assert.equal(r1.stdout, 'ok\n');

    const r2 = await t.exec(
      ['/usr/bin/node', '--disable-proto=delete', '-e', "const assert = require('node:assert'); assert.strictEqual(Object.hasOwn(Object.prototype, '__proto__'), false); console.log('ok');"],
      { cwd: '/work' },
    );
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, 'ok\n');
  });

  it('aborts on uncaught exception with --abort-on-uncaught-exception unless a domain error handler catches it', async () => {
    const aborted = await t.exec(
      [
        '/usr/bin/node',
        '--abort-on-uncaught-exception',
        '-e',
        "process.on('uncaughtException', () => { console.log('ran'); process.exit(0); }); throw new Error('boom');",
      ],
      { cwd: '/work' },
    );
    assert.equal(aborted.stdout, '');
    assert.ok(aborted.code === 134 || aborted.signal === 6, `expected abort, got code=${aborted.code} signal=${aborted.signal}`);

    const caught = await t.exec(
      [
        '/usr/bin/node',
        '--abort_on_uncaught_exception',
        '-e',
        `const domain = require('node:domain');
         const d = domain.create();
         d.on('error', () => console.log('caught'));
         d.run(() => { throw new Error('handled'); });`,
      ],
      { cwd: '/work' },
    );
    assert.equal(caught.code, 0, caught.stderr);
    assert.equal(caught.stdout, 'caught\n');
  });
});
