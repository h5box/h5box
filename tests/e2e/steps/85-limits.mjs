// Resource limits in the page (docs/limits.md): the rlimits of
// tests/programs/limits.c, then runaway programs in a second box booted with
// limits of its own: a fork bomb, a program that maps memory until refused,
// Python allocating until MemoryError, `yes > /dev/null` past a CPU limit, dd
// filling the file system. While each runs, the page's main thread is timed
// (the longest gap between MessageChannel ticks, and long tasks) and so is
// the kernel (the slowest usage() call): neither may stall.
const MiB = 1024 * 1024;
const LIMITS = { tasks: 64, memoryBytes: 512 * MiB, fsBytes: 32 * MiB };

export default async function ({ page, step, assert, has, requested }) {
  if (!(await has('/opt/tests/limits'))) return;
  const busybox = await has('/bin/busybox');
  const seen = requested.length;

  /**
   * Runs `fn` (a function body, given the box) in the page while timing the
   * main thread and the kernel; returns its result with those numbers.
   */
  const timed = (body, arg) =>
    page.evaluate(
      async ([body, arg]) => {
        const box = window.limbox;
        let longestGap = 0;
        let longTasks = 0;
        let slowestKernel = 0;
        let running = true;
        const obs = new PerformanceObserver((list) => (longTasks += list.getEntries().length));
        try {
          obs.observe({ entryTypes: ['longtask'] });
        } catch {}
        const ticks = (async () => {
          const ch = new MessageChannel();
          let last = performance.now();
          while (running) {
            await new Promise((r) => {
              ch.port1.onmessage = r;
              ch.port2.postMessage(0);
            });
            const now = performance.now();
            longestGap = Math.max(longestGap, now - last);
            last = now;
            await new Promise((r) => setTimeout(r, 1));
          }
        })();
        const kernel = (async () => {
          while (running) {
            const t0 = performance.now();
            await box.usage();
            slowestKernel = Math.max(slowestKernel, performance.now() - t0);
            await new Promise((r) => setTimeout(r, 20));
          }
        })();
        try {
          const result = await new Function('box', 'arg', `return (async () => { ${body} })();`)(box, arg);
          return { result, longestGap: Math.round(longestGap), longTasks, slowestKernel: Math.round(slowestKernel) };
        } finally {
          running = false;
          await Promise.all([ticks, kernel]);
          obs.disconnect();
        }
      },
      [body, arg],
    );
  const report = (what, r) => console.log(`  ${what}: main thread longest gap ${r.longestGap} ms, long tasks ${r.longTasks}, slowest kernel call ${r.slowestKernel} ms`);

  try {
    await page.evaluate(async (limits) => {
      window.limbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, limits });
    }, LIMITS);

    await step('limits: the rlimits of limits.c behave as on Linux', async () => {
      const r = await timed(`
        let out = '';
        const code = await box.run('/opt/tests/limits', [], { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
        return { code, out };`);
      assert.equal(r.result.code, 0, r.result.out);
      assert.deepEqual(r.result.out.trim().split('\n').map((l) => l.replace(/ \(.*\)$/, '')), ['basics ok', 'nofile ok', 'as ok', 'fsize ok', 'rusage ok', 'nproc ok', 'inherit ok', 'cpu ok']);
      console.log(`  ${r.result.out.trim().split('\n').filter((l) => l.includes('(')).join('; ')}`);
      report('limits.c', r);
    });

    // Before the step that maps memory up to the box's limit: in WebKit the page is short of memory for a while after
    // it (the kernel's DecompressionStream then fails with "Out of memory" loading python3 from the image).
    if ((await has('/usr/bin/python3')) && busybox) {
      await step('limits: Python allocating until it cannot gets MemoryError', async () => {
        const r = await timed(`
          return await box.exec(['python3', '-c', 'a = []\\nwhile True: a.append(bytearray(1 << 20))'], { limits: { memoryBytes: 128 * 1024 * 1024 } });`);
        assert.equal(r.result.exitCode, 1);
        assert.match(r.result.stderr, /MemoryError/);
        assert.equal(r.result.limitsHit[0]?.kind, 'memory');
        report('python MemoryError', r);
      });
    }

    await step('limits: memory past the box limit fails with ENOMEM, fork too', async () => {
      const r = await timed(`return await box.exec(['/opt/tests/limits', 'maps']);`);
      const m = /^mapped (\d+) MiB, then fork ENOMEM\n$/.exec(r.result.stdout);
      assert.ok(m && +m[1] > 400 && +m[1] < 512, r.result.stdout + r.result.stderr);
      assert.ok(r.longestGap < 200);
      report(`mapped ${m[1]} MiB`, r);
    });

    await step('limits: a command past its CPU limit is killed; ulimit -St gives SIGXCPU', async () => {
      const r = await timed(`
        const t0 = performance.now();
        const spin = await box.exec(['/opt/tests/limits', 'spin'], { limits: { cpuMs: 1000 } });
        return { spin, ms: Math.round(performance.now() - t0) };`);
      assert.equal(r.result.spin.signal, 'SIGKILL');
      assert.deepEqual(r.result.spin.limitsHit, [{ kind: 'cpu', scope: 'command', limit: 1000, count: 1 }]);
      assert.ok(r.result.ms >= 900 && r.result.ms < 5000, `${r.result.ms} ms`);
      report(`spin killed after ${r.result.ms} ms`, r);
      if (!busybox) return;
      const y = await timed(`
        const t0 = performance.now();
        const soft = await box.exec('ulimit -St 1; yes > /dev/null; echo "status $?"');
        const capped = await box.exec('yes > /dev/null', { limits: { cpuMs: 1000 } });
        return { soft: soft.stdout, capped, ms: Math.round(performance.now() - t0) };`);
      assert.equal(y.result.soft, 'status 152\n');
      assert.equal(y.result.capped.limitsHit[0]?.kind, 'cpu');
      report(`yes > /dev/null twice, ${y.result.ms} ms`, y);
    });

    if (busybox) {
      await step('limits: dd fills the file system: ENOSPC, and df agrees', async () => {
        const r = await timed(`
          const dd = await box.exec('dd if=/dev/zero of=/tmp/big bs=1M count=64');
          const df = await box.exec('df -k /tmp | tail -1');
          await box.exec('rm -f /tmp/big');
          return { dd, df: df.stdout };`);
        assert.match(r.result.dd.stderr, /No space left on device/);
        const [, size, , avail] = r.result.df.trim().split(/\s+/);
        assert.equal(+size, 32 * 1024);
        assert.equal(+avail, 0);
        report('dd', r);
      });

      await step('limits: a fork bomb stays under the task limit, the page and the kernel keep going, terminate() clears it', async () => {
        const r = await timed(`
          const shell = (await box.exists('/bin/bash')) ? ['/bin/bash', ['-c', ':(){ :|:& };:']] : ['/bin/sh', ['-c', 'b(){ b|b& };b']];
          const bomb = box.run(...shell);
          const pid = await bomb.started;
          let most = 0;
          const until = performance.now() + 5000;
          while (performance.now() < until) {
            most = Math.max(most, (await box.usage()).box.tasks);
            await new Promise((r) => setTimeout(r, 100));
          }
          const t0 = performance.now();
          await box.terminate(pid, { graceMs: 500 });
          const cleared = Math.round(performance.now() - t0);
          const left = (await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').length;
          return { most, cleared, left };`);
        assert.ok(r.result.most <= LIMITS.tasks, `${r.result.most} tasks`);
        assert.equal(r.result.left, 0);
        assert.ok(r.slowestKernel < 1000, `kernel call took ${r.slowestKernel} ms`);
        report(`fork bomb: at most ${r.result.most} tasks, terminate ${r.result.cleared} ms`, r);
      });
    }
  } finally {
    await page.evaluate(async () => {
      await window.limbox?.shutdown();
      delete window.limbox;
    });
    // The runner checks one worker-script download per page load: the second box's is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
