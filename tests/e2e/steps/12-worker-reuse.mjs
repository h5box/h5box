// Worker reuse in the browser (kernel/workerpool.ts): the worker of a thread
// that ended cleanly serves the next one. A box of its own runs short
// processes that exit or are killed in every state, threads, fork then exec,
// exec that fails and whole process groups killed; after each part the pool
// adds up (as many workers out as threads running, few idle, few memories
// kept alive by idle heaps), and once quiet it keeps nothing a process used.
// WORKER_REUSE=<JSON> boots the box with that BootOptions.workerReuse (false, or
// {"shareHeld":false,"pinned":2}) to compare.
export default async function ({ page, step, assert, has, requested }) {
  if (!(await has('/opt/tests/reuse'))) return;
  const workerReuse = process.env.WORKER_REUSE ? JSON.parse(process.env.WORKER_REUSE) : undefined;
  const seen = requested.length;
  try {
    await step('worker reuse: 120 processes exiting and killed, threads, fork and exec, process groups', async () => {
      const r = await page.evaluate(async (workerReuse) => {
        const box = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, workerReuse });
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const checks = [];
        const check = async (label, settle = false) => {
          const pool = await box.link.call('workerPool', settle);
          const threads = (await box.processes()).reduce((n, p) => n + p.threads.length, 0);
          checks.push({ label, threads, ...pool });
        };
        /**
         * Starts a program and waits until its main thread is in channel state `state` (and printed `marker`).
         * The process comes wrapped: awaiting a Process yields its exit code.
         */
        const startIn = async (exe, args, state, marker = '', opts = {}) => {
          let out = '';
          const p = box.run(exe, args, { ...opts, onStdout: (d) => (out += new TextDecoder().decode(d)) });
          const pid = await p.started;
          for (let i = 0; ; i++) {
            const info = (await box.processes()).find((x) => x.pid === pid);
            if (out.includes(marker) && info?.threads[0]?.channel === state) return { p };
            if (i > 3000) throw new Error(`${exe} ${args.join(' ')} never got to ${state}`);
            await sleep(2);
          }
        };
        const killed = async ({ p }) => {
          await p.kill(9);
          return (await p.exited).signal;
        };
        try {
          const kinds = [
            async () => (await box.run('/bin/true', [])) === 0,
            async () => (await killed(await startIn('/bin/sleep', ['60'], 'waiting'))) === 9,
            async () => (await killed(await startIn('/bin/cat', [], 'request', '', { openStdin: true }))) === 9,
            async () => (await killed(await startIn('/opt/tests/reuse', ['futex'], 'waiting'))) === 9,
            async () => (await killed(await startIn('/opt/tests/reuse', ['spin'], 'idle', 'spinning'))) === 9,
            async () => (await box.run('/opt/tests/reuse', ['check'])) === 0,
          ];
          let failed = 0;
          // 120 = 20 rounds × 6 states (15× the 8-worker idle cap).
          for (let i = 0; i < 120; i++) {
            if (!(await kinds[i % kinds.length]())) failed++;
            if (i % 30 === 29) await check(`${i + 1} processes`);
          }
          for (let i = 0; i < 4; i++) if ((await box.run('/opt/tests/threads', [])) !== 0) failed++;
          for (let i = 0; i < 8; i++) {
            const p = box.run('/opt/tests/threads', []);
            await p.started;
            await sleep(i % 7);
            await p.kill(9);
            await p.exited;
          }
          await check('threads');
          // A list of commands, each a fork and an exec (the toolbox's sh has no loops).
          const times = (cmd) => `${Array(30).fill(cmd).join('; ')}; echo done`;
          if ((await box.run('/bin/sh', ['-c', times('/bin/true')])) !== 0) failed++;
          if ((await box.run('/bin/sh', ['-c', times('/no/such/program 2>/dev/null')])) !== 0) failed++;
          await check('fork and exec');
          for (let i = 0; i < 4; i++) {
            const leader = box.run('/bin/sh', ['-c', 'sleep 60 | cat | /opt/tests/reuse futex | /opt/tests/reuse spin; echo after']);
            const pid = await leader.started;
            // One job: its own group where the shell has job control (the toolbox's), else the shell's (BusyBox's ash).
            let job = [];
            for (let k = 0; job.length < 4 || job.some((p) => p.pgid !== job[0].pgid); k++) {
              if (k > 3000) throw new Error('the job never started');
              await sleep(2);
              job = (await box.processes()).filter((p) => p.ppid === pid);
            }
            await sleep(i % 5);
            const pgid = job[0].pgid;
            await box.kill(-pgid, 9);
            const exited = await leader.exited;
            if (pgid === pid ? exited.signal !== 9 : exited.code !== 0) failed++;
          }
          await check('process groups');
          // As if quiet a while: the used workers go, fresh ones load and say they hold nothing.
          await check('settled', true);
          for (let k = 0; ; k++) {
            const pool = await box.link.call('workerPool');
            if (pool.ready === pool.idle) break;
            if (k > 1000) throw new Error('fresh workers never got ready');
            await sleep(10);
          }
          await check('quiet');
          return { failed, checks };
        } finally {
          await box.shutdown();
        }
      }, workerReuse);
      for (const c of r.checks) console.log(`  ${JSON.stringify(c)}`);
      assert.equal(r.failed, 0);
      for (const c of r.checks) {
        assert.equal(c.busy, c.threads, `${c.label}: as many workers out as threads running`);
        assert.ok(c.idle <= 8, `${c.label}: ${c.idle} idle workers`);
        assert.ok(c.pinned <= 16, `${c.label}: ${c.pinned} memories kept alive by worker heaps`);
      }
      const quiet = r.checks.at(-1);
      assert.deepEqual([quiet.busy, quiet.pinned], [0, 0]);
      // 20 of the processes were killed in user code; nearly all the others reused a worker (by default).
      if (workerReuse === false) assert.equal(quiet.reused, 0);
      else if (workerReuse === undefined) assert.ok(quiet.reused >= 120, `only ${quiet.reused} starts reused a worker`);
    });
  } finally {
    // The runner checks one worker-script download per page load: this box's are not those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
