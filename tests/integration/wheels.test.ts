// Wheels of C extensions built for the box (tools/toolchain/wheels/; wheel-cases.ts says where they
// come from): in a box booted from the demo's root filesystem, the box's pip installs each one offline,
// its recipe's check() passes, and pip uninstall leaves nothing behind. Skipped without the interpreter
// or without the program package's wheels.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { installTree, run } from '../../src/node/index.ts';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { BOX_WHEELS, installCheckUninstall, packageWheels, recipeFiles, RECIPES, WHEELS_DIR } from './wheel-cases.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
const wheels = packageWheels();
const skip = !hasApp('python3') || !hasApp('busybox') ? 'needs python3 and BusyBox in demo/apps' : wheels.size === 0 ? `no wheels in ${WHEELS_DIR}` : false;

/** Runs a BusyBox shell script; fails on a non-zero exit or any stderr. */
async function sh(t: TestKernel, script: string, timeoutMs = 300000): Promise<string> {
  const r = await run(t.kernel, { path: '/bin/busybox', argv: ['sh', '-c', script], env: ENV, cwd: '/root', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}\n--- log\n${t.logs.slice(-20).join('\n')}`);
  assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

describe('wheels: C extensions built for the box, installed with its pip', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
    installTree(t.kernel, WHEELS_DIR, BOX_WHEELS);
    for (const f of recipeFiles()) {
      t.kernel.mkdirp(f.path.slice(0, f.path.lastIndexOf('/')));
      t.kernel.writeFile(f.path, f.data, 0o644);
    }
  });
  after(() => t?.stop());

  for (const project of Object.keys(RECIPES)) {
    const wheel = wheels.get(project);
    it(`${project}: pip installs the wheel offline, its check passes, pip uninstall leaves nothing`, { skip: !wheel && `no wheel of ${project}` }, async () => {
      const t0 = performance.now();
      const out = await sh(t, installCheckUninstall(project, wheel!));
      assert.match(out, new RegExp(`(^|\\n)${project} ok\\n$`), out);
      console.log(`  ${wheel}: ${Math.round(performance.now() - t0)} ms\n${out.replace(/^/gm, '    ').trimEnd()}`);
    });
  }

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(
      t.logs.filter((l) => /fatal:|unimplemented import /.test(l)),
      [],
    );
  });
});
