// The wall clock right after clock_settime() (docs/architecture.md, 浏览器差异,
// 缺口 10): sysmisc.c sets the clock a year ahead and reads it at once, in a
// process worker whose host clock may be a little behind the kernel's. It runs
// SYSMISC_RUNS times (default 20), each in a box of its own (it clears the
// kernel log, which it checks first); every failed run counts.
export default async function ({ page, step, assert, has, requested }) {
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
}
