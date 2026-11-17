// node:sqlite in the Node.js runtime (docs/node-sqlite.md): SQLite in the
// runtime's native library on its own unix VFS, whose locks are the kernel's
// fcntl record locks. The cases live in sqlite-cases.ts, which the browser
// test runs too: scripts with their exact output (a database file, threads
// of one process locking each other out, WAL without shared memory);
// node:sqlite, Python's sqlite3 and the sqlite3 program writing one database
// at once, and recovering a hot journal a killed writer left; WAL across
// processes (none gets shared-memory WAL, nothing is lost); better-sqlite3
// over node:sqlite (its stand-in) with Drizzle ORM and Kysely, against native
// better-sqlite3's output, and the files of its own test suite that pass
// whole. Skips itself without the runtime's native library; the interop part
// without python3, its library, sqlite3 and BusyBox in demo/apps; the
// better-sqlite3 part without the sqlite fixture
// (node tools/nodejs/fetch-fixtures.mjs sqlite).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, run, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, boot, bootRootfs, hasApp, nodeHasNative, type TestKernel } from './helpers.ts';
import { APP, appTools, bootApp } from './node-apps.ts';
import {
  BETTER_SQLITE3_CASES,
  BETTER_SQLITE3_SUITE,
  INTEROP_EXPECTED,
  INTEROP_SCRIPT,
  NODE_CASES,
  SHARING_EXPECTED,
  SHARING_SCRIPT,
  type NodeCase,
} from './sqlite-cases.ts';

const missing = !nodeHasNative() && 'needs demo/apps/node.jsexe with its native library (node tools/nodejs/build.mjs)';

describe('Node.js runtime: node:sqlite', { skip: missing }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/sq');
  });
  after(() => t.stop());

  for (const [i, c] of NODE_CASES.entries()) {
    it(c.name, async () => {
      t.kernel.writeFile(`/tmp/sq/case${i}.js`, c.script, 0o644);
      const r = await t.exec(['/usr/bin/node', `/tmp/sq/case${i}.js`], { cwd: '/tmp/sq' });
      assert.equal(r.stderr, '');
      assert.equal(r.code, 0);
      assert.equal(r.stdout, c.expected);
    });
  }
});

describe('node:sqlite, Python\'s sqlite3 and the sqlite3 program on one database', {
  skip: missing || (!(hasApp('python3') && hasApp('sqlite3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'))) &&
    'needs python3, its library, sqlite3 and BusyBox in demo/apps'),
}, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  /** Runs a BusyBox shell script; resolves with its output once it exits 0 with nothing on stderr. */
  const sh = async (script: string) => {
    const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin' }, cwd: '/root', timeoutMs: 300000 });
    assert.equal(r.stderr, '');
    assert.equal(r.code, 0);
    return r.stdout;
  };

  it('write at once with a busy timeout, and each recovers the hot journal a killed writer left', async () => {
    assert.equal(await sh(INTEROP_SCRIPT), INTEROP_EXPECTED);
  });

  it('WAL across processes: none of them gets WAL with shared memory, nothing is lost, exclusive WAL one at a time', async () => {
    assert.equal(await sh(SHARING_SCRIPT), SHARING_EXPECTED);
  });
});

const fixture = fixtureDir('sqlite');

describe('better-sqlite3 over node:sqlite', {
  skip: missing || (!fixture && 'needs the sqlite fixture (node tools/nodejs/fetch-fixtures.mjs sqlite)'),
}, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = await bootApp(fixture!));
    installTree(kernel, join(fixture!, '.upstream/better-sqlite3/test'), `${APP}/node_modules/better-sqlite3/test`);
  });
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  /** Native better-sqlite3 (the fixture's linux-x64 prebuild) runs `c` on this machine where it can. */
  const native = (c: NodeCase) => {
    if (process.platform !== 'linux' || process.arch !== 'x64') return;
    const dir = mkdtempSync(join(tmpdir(), 'h5box-sqlite-'));
    try {
      writeFileSync(join(dir, 'case.js'), c.script);
      const r = spawnSync(process.execPath, ['case.js'], { cwd: dir, encoding: 'utf8', env: { ...process.env, NODE_PATH: join(fixture!, 'node_modules') } });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, c.expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  for (const [i, c] of BETTER_SQLITE3_CASES.entries()) {
    it(c.name, async () => {
      kernel.writeFile(`${APP}/case${i}.js`, c.script, 0o644);
      const r = await sh(`node case${i}.js`);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, c.expected);
      native(c);
    });
  }

  it('passes the files of its own test suite that it passes whole', async () => {
    const files = BETTER_SQLITE3_SUITE.map((f) => `test/${f}`).join(' ');
    const r = await sh(`cd node_modules/better-sqlite3 && node ../mocha/bin/mocha.js --exit --timeout=20000 --reporter dot ${files}`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /\n {2}\d+ passing \(/);
    assert.doesNotMatch(r.out, /failing|pending/);
  });
});
