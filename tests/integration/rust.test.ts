// ripgrep and fd built with the Rust toolchain (tools/toolchain/rust:
// build-ripgrep.sh, build-fd.sh, then prepare-wasm), programs of the registry
// (tools/userland.mjs), in a box booted from the demo's root filesystem image
// (BusyBox as the system), which carries them like the GNU programs. rg.wasm,
// fd.wasm and BusyBox are third-party files in demo/apps; the suite skips
// itself without them. The cases live in rust-cases.ts, which the browser
// test runs too.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { ON_DEMAND } from '../../tools/userland.mjs';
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

  it('rg and fd are programs of the registry: PATH finds them in /usr/bin, agent.md lists them', async () => {
    for (const app of ['rg', 'fd']) assert.ok(ON_DEMAND.some((p) => p.app === app), `${app} is not in tools/userland.mjs`);
    const r = await run(t.kernel, {
      path: '/bin/busybox',
      argv: ['sh', '-c', 'command -v rg; command -v fd; grep -o "rg, fd" /etc/h5box/agent.md'],
      env: ENV,
      cwd: '/root',
    });
    assert.equal(r.stdout, '/usr/bin/rg\n/usr/bin/fd\nrg, fd\n', r.stderr);
  });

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
