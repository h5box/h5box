// Wheels of C extensions built for the box (tools/toolchain/wheels/; wheel-cases.ts says where they
// come from): in a box booted from the demo's root filesystem, the box's pip installs each one offline,
// its recipe's check() passes, and pip uninstall leaves nothing behind; in a box booted from an image
// with them installed (mkrootfs --wheels), they import right away and pip knows them. Skipped without
// the interpreter or without the program package's wheels.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { installTree, run } from '../../src/node/index.ts';
import { bootRootfs, hasApp, type TestKernel } from './helpers.ts';
import { BOX_WHEELS, installCheckUninstall, packageWheels, RECIPE_DIR, recipeFiles, RECIPES, WHEELS_DIR } from './wheel-cases.ts';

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

describe('wheels: an image with the packages installed (mkrootfs --wheels)', { skip }, () => {
  let t: TestKernel;
  const projects = [...wheels.keys()];
  before(async () => {
    t = await bootRootfs({ wheels: projects });
    for (const f of recipeFiles()) {
      t.kernel.mkdirp(f.path.slice(0, f.path.lastIndexOf('/')));
      t.kernel.writeFile(f.path, f.data, 0o644);
    }
  });
  after(() => t?.stop());

  for (const project of projects) {
    it(`${project}: imports right after boot, its check passes`, async () => {
      const out = await sh(t, `. ${RECIPE_DIR}/${project}.sh && check`);
      assert.match(out, new RegExp(`(^|\\n)${project} ok\\n$`), out);
    });
  }

  it("pip lists them as installed by mkrootfs, takes them for installed, and uninstalls one without a trace", async () => {
    const list = await sh(t, 'pip3 list -v --disable-pip-version-check 2>/dev/null');
    for (const [project, wheel] of wheels) {
      const version = wheel.split('-')[1];
      assert.match(list, new RegExp(`^${project}\\s+${version.replace(/\./g, '\\.')}\\s+/usr/lib/python3\\.14/site-packages\\s+mkrootfs$`, 'im'), list);
    }
    const project = projects.includes('regex') ? 'regex' : projects[0];
    const again = await sh(t, `pip3 install --no-index ${project} 2>&1`);
    assert.match(again, new RegExp(`^Requirement already satisfied: ${project} in /usr/lib/python3\\.14/site-packages`, 'm'), again);
    const gone = await sh(t, `pip3 uninstall -y ${project} 2>&1 && ls /usr/lib/python3.14/site-packages | grep -ci "^${project}" ; python3 -c 'import ${project}' 2>&1 | tail -1`);
    assert.match(gone, new RegExp(`Successfully uninstalled ${project}-[^\\n]+\\n0\\nModuleNotFoundError: No module named '${project}'\\n$`), gone);
  });

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(
      t.logs.filter((l) => /fatal:|unimplemented import /.test(l)),
      [],
    );
  });
});
