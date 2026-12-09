// Python's C extension modules (docs/dynamic-loading.md, 调用跳板、ABI 陷阱与构建坑): the
// interpreter of demo/apps (tools/toolchain/build-python.sh, with dynamic
// loading) imports the modules of tests/programs/bin/py (sources and how
// they are built: tests/programs/py), prepared both ways, in a box booted
// from the demo's root filesystem. Skipped without the interpreter, or with
// one that cannot load extension modules (an older demo/apps). The cases
// the browsers run too are in python-ext-cases.ts.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installTree, run } from '../../src/node/index.ts';
import { padded, registryEntries } from './dl-cases.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import {
  EXT_SUFFIX,
  PY_EXT_DIR,
  PY_EXT_MEMORY,
  PY_EXT_PIP,
  PY_EXT_PLATFORM,
  PY_EXT_REFUSED,
  pyExtCases,
  pyExtMany,
} from './python-ext-cases.ts';
import { PY_VARS } from './python-cases.ts';

const PY_BIN = join(import.meta.dirname, '../programs/bin/py');
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
const MIB = 1 << 20;
const ready =
  hasApp('python3') &&
  hasApp('busybox') &&
  // The interpreter loads extension modules: it imports the runtime's call trampoline.
  readFileSync(join(APPS_DIR, 'python3.wasm')).includes('call_side');

/** Runs a BusyBox shell script; fails on a non-zero exit or any stderr. */
async function sh(t: TestKernel, script: string, timeoutMs = 120000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n--- log\n${t.logs.join('\n')}`);
  assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

/** Kernel log lines that say a process faulted or called a system call the kernel does not have. */
const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('python: C extension modules (shared libraries)', { skip: !ready && 'no python3 with dynamic loading in demo/apps' }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
    installTree(t.kernel, PY_BIN, PY_EXT_DIR);
  });
  after(() => t?.stop());

  it(PY_EXT_PLATFORM.name, async () => {
    assert.equal(await sh(t, PY_VARS + PY_EXT_PLATFORM.script), PY_EXT_PLATFORM.expected);
  });

  for (const site of ['plain', 'async'] as const) {
    for (const c of pyExtCases(site)) {
      it(c.name, async () => {
        assert.equal(await sh(t, c.script), c.expected);
      });
    }
  }

  it(PY_EXT_REFUSED.name, async () => {
    assert.equal(await sh(t, PY_EXT_REFUSED.script), PY_EXT_REFUSED.expected);
  });

  const many = pyExtMany(ready ? (registryEntries(new Uint8Array(readFileSync(join(APPS_DIR, 'python3.wasm')))) ?? 0) - 1 : 0);
  it(many.name, async () => {
    assert.equal(await sh(t, many.script), many.expected);
  });

  it('C extensions: under a memory limit, importing a module that does not fit is an ImportError, the interpreter goes on', async () => {
    // h5ext with 16 MiB more in its file: the kernel holds the file's content, which counts as the process's memory.
    t.kernel.mkdirp('/tmp/py/big');
    t.kernel.writeFile(`/tmp/py/big/h5ext${EXT_SUFFIX}`, padded(new Uint8Array(readFileSync(join(PY_BIN, 'plain', `h5ext${EXT_SUFFIX}`))), 16 * MIB), 0o644);
    const python = (memoryBytes?: number) =>
      run(t.kernel, {
        path: '/usr/bin/python3',
        argv: ['python3', '-c', PY_EXT_MEMORY('/tmp/py/big')],
        env: ENV,
        limits: memoryBytes ? { memoryBytes } : undefined,
        timeoutMs: 60000,
      });
    const free = await python();
    assert.equal(free.code, 0, free.stdout + free.stderr);
    assert.match(free.stdout, /^imported noargs$/m);
    const vmKb = Number(/^VmSize (\d+)$/m.exec(free.stdout)?.[1]);
    assert.ok(vmKb > 0, free.stdout);
    // Room for the interpreter to go on, not for the file.
    const limited = await python(vmKb * 1024 + 8 * MIB);
    assert.equal(limited.code, 0, limited.stdout + limited.stderr);
    assert.match(limited.stdout, /^ImportError no memory to hold the file \(errno 12\)$/m);
    assert.match(limited.stdout, /^still alive 45$/m);
  });

  it(PY_EXT_PIP.name, async () => {
    assert.equal(await sh(t, PY_EXT_PIP.script, 300000), PY_EXT_PIP.expected);
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(problems(t), []);
  });
});
