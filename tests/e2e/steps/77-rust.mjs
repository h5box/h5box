// ripgrep and fd in the browser: rg.wasm and fd.wasm (tools/toolchain/rust,
// prepared) from demo/apps; without them the step is skipped. It reports the
// first start of each and runs the cases of tests/integration/rust-cases.ts:
// a tree of 3,000 files walked by several threads (each a Web Worker), rg -P
// (PCRE2), a reader that stops early (std ignores SIGPIPE), fd running
// commands for what it finds.
import { RUST_CASES, RUST_TREE } from '../../integration/rust-cases.ts';

export default async function ({ step, assert, has, capture }) {
  if (!(await has('/usr/bin/rg')) || !(await has('/usr/bin/fd')) || !(await has('/bin/busybox'))) return;
  const sh = (script) => capture('/bin/busybox', ['sh', '-c', RUST_TREE + script]);

  await step('rust: rg and fd start (first start downloads the program)', async () => {
    for (const [cmd, re] of [
      ['/usr/bin/rg', /^ripgrep 15\./],
      ['/usr/bin/fd', /^fd 10\./],
    ]) {
      const times = [];
      for (let i = 0; i < 2; i++) {
        const t0 = Date.now();
        const r = await capture(cmd, ['--version']);
        times.push(Date.now() - t0);
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, re);
      }
      console.log(`  ${cmd} --version: first start ${times[0]} ms, then ${times[1]} ms`);
    }
  });

  for (const c of RUST_CASES) {
    await step(c.name, async () => {
      const t0 = Date.now();
      const r = await sh(c.script);
      assert.equal(r.code, 0, r.out);
      assert.equal(r.out, c.expected);
      if (process.env.VERBOSE) console.log(`  ${Date.now() - t0} ms`);
    });
  }
}
