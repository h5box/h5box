// Which Atomics.waitAsync the kernel waits with (shared/wait-async.ts), as its
// log tells: the browser's own in Chromium and Firefox; waiting workers in
// WebKit, whose own misses wakeups (docs/architecture.md, 浏览器差异). Each probe
// writes a line; a failed one is tried again later. A box of its own (the
// demo's log has been cleared by sysmisc by now), read with dmesg (BusyBox).
export default async function ({ page, step, assert, has, browserName, requested }) {
  if (!(await has('/bin/busybox'))) return;
  const seen = requested.length;
  try {
    await step("waitAsync: the kernel waits with the browser's own where it works (dmesg)", async () => {
      const native = browserName !== 'webkit';
      const lines = await page.evaluate(async (want) => {
        const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href });
        try {
          let lines = '';
          for (const t0 = performance.now(); performance.now() - t0 < 60000; await new Promise((r) => setTimeout(r, 250))) {
            let out = '';
            await box.run('/bin/busybox', ['dmesg'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
            lines = out.split('\n').filter((l) => l.includes('waitAsync:')).join('\n');
            if (lines.includes(want)) break;
          }
          return lines;
        } finally {
          await box.shutdown();
        }
      }, native ? "the host's own" : 'waiting workers');
      console.log(`  ${lines.replace(/\n/g, '\n  ')}`);
      if (native) {
        assert.match(lines, /waitAsync: the host's own \(probe \d+: worker up after \d+ ms/);
      } else {
        assert.match(lines, /waitAsync: waiting workers (for now|from now on) \(probe 1: /);
        assert.doesNotMatch(lines, /the host's own/);
      }
    });
  } finally {
    // The runner checks one worker-script download per page load: this box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
