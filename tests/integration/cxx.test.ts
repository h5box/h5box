// C++ exceptions (docs/dynamic-loading.md, C++ 异常): the programs of
// tests/programs/bin/cxx (sources and how they are built: tests/programs/cxx/)
// in a box under Node; the browsers run the same cases (tests/e2e/steps/79-cxx.mjs).
// Neither the programs nor the libraries are in the root filesystem images:
// the tests put them into their box.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installFile } from '../../src/node/index.ts';
import { CXX_CASES, CXX_DIR, checkCxx } from './cxx-cases.ts';
import { boot, type TestKernel } from './helpers.ts';

const BIN = join(import.meta.dirname, '../programs/bin/cxx');
/** A C program that loads libraries (tests/programs/dl): it has no tag of its own. */
const DLTEST = join(import.meta.dirname, '../programs/bin/dl/dltest.wasm');

describe('C++ exceptions', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
    t.kernel.mkdirp(CXX_DIR);
    for (const name of readdirSync(BIN)) {
      if (name.endsWith('.wasm')) installFile(t.kernel, join(BIN, name), `/bin/${name.slice(0, -5)}`);
      else installFile(t.kernel, join(BIN, name), `${CXX_DIR}/${name}`, 0o644);
    }
    installFile(t.kernel, DLTEST, '/bin/dltest');
  });
  after(() => t.stop());

  for (const c of CXX_CASES) {
    it(c.name, async () => {
      const r = await t.exec([c.prog, ...c.args.map((a) => (a === '$DIR' ? CXX_DIR : a))], { timeoutMs: 60000 });
      const out = r.stdout + r.stderr;
      const status = r.code ?? 128 + (r.signal ?? 0);
      const problem = checkCxx(c, status, out);
      assert.equal(problem, null, `${problem}\n${out}\n${t.logs.join('\n')}`);
    });
  }

  it('a program with exceptions, static, or a C program that loaded a library that has them, does not give its worker back', async () => {
    const pool = t.kernel.workers;
    const back: boolean[] = [];
    const giveBack = pool.giveBack;
    pool.giveBack = (worker, release) => {
      back.push(release !== null);
      giveBack.call(pool, worker, release);
    };
    try {
      for (const argv of [['cxxexc', 'throw'], ['cxxdl', 'cross', CXX_DIR], ['dltest', 'open', `${CXX_DIR}/libcxa.so`]]) {
        const r = await t.exec(argv, { timeoutMs: 60000 });
        assert.equal(r.code, 0, r.stdout + r.stderr);
      }
    } finally {
      pool.giveBack = giveBack;
    }
    assert.ok(back.length >= 4 && back.every((reusable) => !reusable), String(back));
  });

  it('no process faulted', () => {
    assert.deepEqual(
      t.logs.filter((l) => /trap|fault|unimplemented/i.test(l)),
      [],
    );
  });
});
