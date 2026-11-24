// The wall clock right after clock_settime() (docs/architecture.md, 浏览器差异,
// 缺口 10): sysmisc.c sets the clock a year ahead and reads it at once, in a
// process worker whose host clock may be a little behind the kernel's. It runs
// SYSMISC_RUNS times (default 20), each in a box of its own (it clears the
// kernel log, which it checks first); every failed run counts.
//
// Then the clocks of processes in workers started after the host's wall clock
// was set (浏览器差异, 缺口 19): in the demo's box, booted with the page, a
// dozen `sysmisc kernel-clocks` at once, four or more in workers started now,
// compare CLOCK_MONOTONIC with the kernel's uptime and CLOCK_REALTIME with the
// time the kernel stamps a file with. Only where the host's clock has been set
// since the page loaded (the workstation's, every half minute), or within
// HOST_STEP_WAIT seconds: elsewhere the step is skipped.
export default async function ({ page, step, skip, assert, has, requested }) {
  if (!(await has('/opt/tests/sysmisc'))) return;
  const runs = Number(process.env.SYSMISC_RUNS || 20);
  const seen = requested.length;
  try {
    await step(`clock_settime: the time read right after is never earlier (sysmisc, ${runs} boxes)`, async () => {
      const r = await page.evaluate(async (runs) => {
        const failures = {};
        const t0 = performance.now();
        for (let i = 0; i < runs; i++) {
          const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href });
          let out = '';
          const add = (d) => (out += new TextDecoder().decode(d));
          try {
            const code = await box.run('/opt/tests/sysmisc', [], { onStdout: add, onStderr: add });
            if (code === 0 && out.endsWith('sysmisc ok\n')) continue;
            const where = /CHECK failed: .*\((\S+:\d+)\)/.exec(out)?.[1] ?? `exit ${code}`;
            failures[where] = (failures[where] ?? 0) + 1;
          } finally {
            await box.shutdown();
          }
        }
        return { failures, ms: performance.now() - t0 };
      }, runs);
      console.log(`  sysmisc: ${runs} boxes, ${Math.round(r.ms / runs)} ms each, failed: ${JSON.stringify(r.failures)}`);
      assert.deepEqual(r.failures, {});
    });
  } finally {
    // The runner checks one worker-script download per page load: these boxes' are not.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }

  const name = "clock: processes in workers started after the host's wall clock was set read the kernel's clocks";
  // How far the host's wall clock has been set since the page's time origin (WebKit's follows it: 0 there); with
  // HOST_STEP_WAIT=<s>, if it has not been, first waiting that long at most for it to be.
  const moved = await page.evaluate(async (wait) => {
    const moved = () => Date.now() - (performance.timeOrigin + performance.now()); // wall clock: how far it was set
    for (const end = performance.now() + wait; Math.abs(moved()) < 100 && performance.now() < end; ) await new Promise((done) => setTimeout(done, 100));
    return moved();
  }, Number(process.env.HOST_STEP_WAIT || 0) * 1000);
  if (Math.abs(moved) < 100) return skip(name, "the host's wall clock has not been set since the page loaded");
  await step(name, async () => {
    const r = await page.evaluate(async () => {
      const box = window.h5box;
      // The used workers end; more processes at once than the pool keeps idle (8) get workers started now.
      await box.link.call('workerPool', true);
      return Promise.all(
        Array.from({ length: 12 }, async () => {
          let out = '';
          const add = (d) => (out += new TextDecoder().decode(d));
          const code = await box.run('/opt/tests/sysmisc', ['kernel-clocks'], { onStdout: add, onStderr: add });
          return { code, out };
        }),
      );
    });
    console.log(`  the host's wall clock was set ${Math.round(moved)} ms since the page loaded`);
    for (const { code, out } of r) assert.equal(code, 0, out);
  });
}
