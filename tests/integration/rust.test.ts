// ripgrep and fd built with the Rust toolchain (tools/toolchain/rust:
// build-ripgrep.sh, build-fd.sh, then prepare-wasm), in a box booted from the
// demo's root filesystem (BusyBox as the system). rg.wasm, fd.wasm and
// BusyBox are optional third-party files in demo/apps; the suite skips itself
// without them. The cases live in rust-cases.ts, which the browser test runs
// too.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { RUST_CASES, RUST_TREE } from './rust-cases.ts';

const ENV = { HOME: '/root', PATH: '/usr/bin:/bin', TERM: 'xterm-256color' };
const ready = hasApp('rg') && hasApp('fd') && hasApp('busybox');

/** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('ripgrep and fd (built with tools/toolchain/rust)', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  const sh = (script: string) =>
    run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', RUST_TREE + script], env: ENV, cwd: '/root', timeoutMs: 120000 });

  for (const c of RUST_CASES) {
    it(c.name, async () => {
      const r = await sh(c.script);
      assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
      assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
      assert.equal(r.stdout, c.expected);
    });
  }

  it('rg -P is PCRE2 without its JIT (there is none for wasm)', async () => {
    const r = await sh('rg --pcre2-version');
    assert.match(r.stdout, /^PCRE2 10\.\d+ is available \(JIT is unavailable\)\n/);
  });

  it('nothing faulted and no system call was missing', () => {
    assert.deepEqual(problems(t), []);
  });
});
