// ripgrep and fd in the browser: programs of the registry (tools/userland.mjs,
// built with tools/toolchain/rust), in the root filesystem image like the GNU
// programs. Full CLI cases run under Node (tests/integration/rust.test.ts);
// here we keep the registry check and the parallel walk over 3,000 files
// across browser Web Workers (which caught WebKit worker memory limits).
import { ON_DEMAND } from '../../../tools/userland.mjs';
import { RUST_CASES, RUST_TREE } from '../../integration/rust-cases.ts';

export default async function ({ step, assert, has, capture }) {
  if (!(await has('/usr/bin/rg')) || !(await has('/usr/bin/fd')) || !(await has('/bin/busybox'))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', RUST_TREE + script]);

  await step('rust: rg and fd are programs of the registry; agent.md lists them', async () => {
    for (const [app, re] of [
      ['rg', /^ripgrep 15\./],
      ['fd', /^fd 10\./],
    ]) {
      assert.ok(ON_DEMAND.some((p) => p.app === app), `${app} is not in tools/userland.mjs`);
      const r = await capture(`/usr/bin/${app}`, ['--version']);
      assert.equal(r.code, 0, r.out);
      assert.match(r.out, re);
    }
    const r = await capture('/bin/busybox', ['sh', '-c', 'command -v rg; command -v fd; grep -o "rg, fd" /etc/h5box/agent.md']);
    assert.equal(r.out, '/usr/bin/rg\n/usr/bin/fd\nrg, fd\n');
  });

  const rustCases = RUST_CASES.filter((c) => c.browser);
  assert.ok(rustCases.length > 0, 'no RUST_CASES marked for browser');
  for (const c of rustCases) {
    await step(c.name, async () => {
      const t0 = performance.now();
      const r = await sh(c.script);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, c.expected);
      if (process.env.VERBOSE) console.log(`  ${Math.round(performance.now() - t0)} ms`);
    });
  }
}
