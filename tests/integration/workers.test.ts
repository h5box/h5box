// Worker reuse (kernel/workerpool.ts): the worker of a thread that ended
// cleanly serves the next one. Thousands of short processes that exit or are
// killed in every state, threads, fork then exec, exec that fails, whole
// process groups killed, a fork bomb ended by terminate(), every process ended
// at once by a rollback; the audit record and host commands the same as
// without reuse; after each, the pools add up, no worker is left running that
// nobody knows of, and worker heaps keep few memories alive.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { WorkerLike } from '../../src/kernel/platform.ts';
import type { Process, Task } from '../../src/kernel/task.ts';
import { CHANNEL_PROTOCOL, CH_STATE, REPLY_READY, ST_IDLE, ST_REQUEST, ST_WAITING } from '../../src/shared/channel.ts';
import { K } from '../../src/shared/kcalls.ts';
import { bootH5Box, mountImage } from '../../src/node/index.ts';
import { boot, bootRootfs, hasApp, rootfsImage, type TestKernel } from './helpers.ts';

/** Workers alive, counted at the platform: made and not terminated. */
function countWorkers(t: TestKernel): Set<WorkerLike> {
  const live = new Set<WorkerLike>();
  const track = (worker: WorkerLike): WorkerLike => {
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => {
      live.delete(worker);
      terminate();
    };
    live.add(worker);
    return worker;
  };
  // Those the pool made before now, then every new one.
  for (const worker of (t.kernel.workers as unknown as { known: Map<WorkerLike, unknown> }).known.keys()) track(worker);
  const platform = t.kernel.platform;
  const create = platform.createProcessWorker.bind(platform);
  platform.createProcessWorker = () => track(create());
  return live;
}

/** The pool adds up: every worker alive is idle or runs a thread; few memories are kept alive by heaps alone. */
function consistent(t: TestKernel, live: Set<WorkerLike>, label: string): void {
  const s = t.kernel.workers.stats();
  const running = [...t.kernel.tasks.values()].filter((task) => task.worker).length;
  assert.equal(s.busy, running, `${label}: workers out = threads running (${JSON.stringify(s)})`);
  assert.equal(live.size, s.idle + running, `${label}: workers alive = idle + running (${JSON.stringify(s)})`);
  assert.ok(s.idle <= 8, `${label}: ${s.idle} idle workers`);
  assert.ok(s.pinned <= 16, `${label}: ${s.pinned} memories kept alive by idle heaps`);
  const pool = t.kernel.memoryPool as unknown as { pool: { written: number }[]; bytes: number };
  const written = pool.pool.reduce((n, e) => n + e.written, 0);
  assert.equal(pool.bytes, written, `${label}: the memory pool adds up`);
  assert.ok(pool.pool.length <= 8 && written <= 128 << 20, `${label}: ${pool.pool.length} memories, ${written} bytes pooled`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts `argv`, then waits until its thread is in channel state `state` with `marker` in its output. */
async function startIn(t: TestKernel, argv: string[], state: number, marker = ''): Promise<Process> {
  const tty = t.kernel.createTty();
  let out = '';
  tty.onOutput = (d) => (out += new TextDecoder().decode(d));
  const proc = await t.kernel.spawn({ path: `/bin/${argv[0]}`, argv, env: [], tty });
  const hdr = t.kernel.tasks.get(proc.pid)!.server!.channel.hdr;
  for (let i = 0; !out.includes(marker) || Atomics.load(hdr, CH_STATE) !== state; i++) {
    assert.ok(i < 4000, `${argv.join(' ')} never got there`);
    await sleep(1);
  }
  return proc;
}

async function kill(t: TestKernel, proc: Process): Promise<number> {
  t.kernel.sendSignal(proc, 9);
  return t.kernel.waitExit(proc);
}

describe('worker reuse', () => {
  let t: TestKernel;
  let live: Set<WorkerLike>;
  before(() => {
    t = boot();
    live = countWorkers(t);
  });
  after(() => t.stop());

  it('hundreds of short processes, exiting and killed in every state, reuse workers and leak none', async (ctx) => {
    const before = t.kernel.workers.stats();
    // Killed in user code: the worker is ended, never reused. Otherwise it comes back.
    const kinds: (() => Promise<void>)[] = [
      async () => assert.equal((await t.exec(['true'])).code, 0),
      async () => assert.equal(await kill(t, await startIn(t, ['sleep', '60'], ST_WAITING)), 9),
      async () => assert.equal(await kill(t, await startIn(t, ['cat'], ST_REQUEST)), 9),
      async () => assert.equal(await kill(t, await startIn(t, ['reuse', 'futex'], ST_WAITING)), 9),
      async () => assert.equal(await kill(t, await startIn(t, ['reuse', 'spin'], ST_IDLE, 'spinning')), 9),
      async () => {
        const r = await t.exec(['reuse', 'check']);
        assert.equal(r.code, 0, r.stderr + r.stdout);
      },
    ];
    // 240 = 40 rounds × 6 states (30× the 8-worker idle cap, 15× the 16-memory pin cap).
    const N = 240;
    for (let i = 0; i < N; i++) {
      await kinds[i % kinds.length]();
      if (i % 60 === 59) consistent(t, live, `after ${i + 1} processes`);
    }
    const s = t.kernel.workers.stats();
    ctx.diagnostic(`${N} processes: ${s.made - before.made} workers made, ${s.reused - before.reused} reuses, ${s.ended - before.ended} ended`);
    const spins = N / kinds.length;
    assert.ok(s.ended - before.ended >= spins, `${s.ended - before.ended} workers ended, ${spins} killed in user code`);
    assert.ok(s.reused - before.reused >= N - spins - 16, `only ${s.reused - before.reused} of ${N} starts reused a worker`);
    assert.ok(s.made - before.made <= spins + 16, `${s.made - before.made} workers made`);
  });

  it('processes with threads, run to the end and killed at any moment', async () => {
    for (let i = 0; i < 8; i++) {
      const r = await t.exec(['threads']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^threads ok counter=80000\n$/);
    }
    consistent(t, live, 'threads run to the end');
    for (let i = 0; i < 16; i++) {
      const proc = await t.kernel.spawn({ path: '/bin/threads', argv: ['threads'], env: [] });
      await sleep(i % 7);
      await kill(t, proc).catch(() => 0);
      await t.kernel.waitExit(proc);
    }
    consistent(t, live, 'threads killed');
    const r = await t.exec(['threads']);
    assert.match(r.stdout, /^threads ok/);
  });

  it('fork then exec at once, exec that fails, fork and exec in a test program', async () => {
    // The toolbox's sh has no loops: a list of commands, each a fork and an exec.
    const times = (cmd: string, n: number) => `${Array(n).fill(cmd).join('; ')}; echo done`;
    const before = t.kernel.workers.stats();
    const ok = await t.exec(['sh', '-c', times('/bin/true', 60)]);
    assert.deepEqual([ok.code, ok.stdout, ok.stderr], [0, 'done\n', '']);
    assert.ok(t.kernel.workers.stats().reused - before.reused >= 55, 'each /bin/true in a worker that came back');
    consistent(t, live, 'fork and exec');
    const failing = await t.exec(['sh', '-c', times('/no/such/program 2>/dev/null', 40)]);
    assert.deepEqual([failing.code, failing.stdout, failing.stderr], [0, 'done\n', '']);
    consistent(t, live, 'exec that fails');
    for (let i = 0; i < 3; i++) {
      const r = await t.exec(['procs']);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /procs ok\n$/);
    }
    consistent(t, live, 'procs');
  });

  it('a whole process group killed at once', async () => {
    for (let i = 0; i < 6; i++) {
      // One job: waiting in a sleep, two reads (cat), a futex; spinning in user code.
      const leader = await t.kernel.spawn({ path: '/bin/sh', argv: ['sh', '-c', 'sleep 60 | cat | cat | reuse futex | reuse spin; echo after'], env: [] });
      let job: Process[] = [];
      // All five started and in the job's group (each joins it after its fork).
      const formed = () => job.length === 5 && job.every((p) => p.pgid === job[0].pgid && p.pgid !== leader.pgid);
      for (let k = 0; !formed(); k++) {
        assert.ok(k < 4000, 'the job never started');
        await sleep(1);
        job = [...t.kernel.procs.values()].filter((p) => p.parent === leader);
      }
      await sleep(i % 5);
      t.kernel.signalProcessGroup(job[0].pgid, 9);
      assert.equal(await t.kernel.waitExit(leader), 0);
      for (const p of job) assert.equal(await t.kernel.waitExit(p), 9);
      consistent(t, live, `group ${i}`);
    }
  });

  it('a program that may catch WebAssembly exceptions does not give its worker back', async () => {
    const pool = t.kernel.workers;
    const back: boolean[] = [];
    const giveBack = pool.giveBack;
    pool.giveBack = (worker, release) => {
      back.push(release !== null);
      giveBack.call(pool, worker, release);
    };
    try {
      const r = await t.exec(['musl-sjlj']);
      assert.equal(r.code, 0, r.stderr);
    } finally {
      pool.giveBack = giveBack;
    }
    // Its main thread and a thread of its own.
    assert.ok(back.length > 0 && back.every((reusable) => !reusable), String(back));
  });

  it('a thread that cannot read the reply to its call traps, and its worker is ended, not given back', async () => {
    const pool = t.kernel.workers;
    const back: boolean[] = [];
    const giveBack = pool.giveBack;
    pool.giveBack = (worker, release) => {
      back.push(release !== null);
      giveBack.call(pool, worker, release);
    };
    // A reply in a format the thread does not know, as from a kernel of another build (an unknown tag: shared/codec.ts).
    const corrupt = (task: Task): string => {
      task.server!.channel.data[0] = 0xff;
      return REPLY_READY;
    };
    const write = t.kernel.handlers[K.write];
    t.kernel.handlers[K.write] = corrupt;
    let code: number | null;
    try {
      code = (await t.exec(['echo', 'hi'])).code;
    } finally {
      t.kernel.handlers[K.write] = write;
      pool.giveBack = giveBack;
    }
    assert.notEqual(code, 0);
    assert.ok(t.logs.some((l) => l.includes('fatal: corrupt syscall message')), t.logs.slice(-5).join('\n'));
    assert.deepEqual(back, [false]);
    // No idle worker waits for a release it never sees.
    for (let k = 0, s = pool.stats(); s.ready < s.idle; k++, s = pool.stats()) {
      assert.ok(k < 400, `an idle worker never got ready: ${JSON.stringify(s)}`);
      await sleep(5);
    }
    consistent(t, live, 'unreadable reply');
    assert.equal((await t.exec(['echo', 'ok'])).stdout, 'ok\n');
  });

  it('once the pool is quiet, the workers that served processes are gone and no memory is kept', async () => {
    t.kernel.workers.settle();
    // Fresh workers come on a later task, load, and say they hold nothing.
    for (let k = 0, s = t.kernel.workers.stats(); s.idle < s.target || s.ready < s.idle; k++, s = t.kernel.workers.stats()) {
      assert.ok(k < 2000, 'fresh workers never got ready');
      await sleep(5);
    }
    const s = t.kernel.workers.stats();
    consistent(t, live, 'quiet');
    assert.deepEqual([s.busy, s.pinned], [0, 0]);
    assert.ok(s.idle >= 2 && s.idle <= 8, JSON.stringify(s));
  });
});

describe('worker reuse with the demo image', { skip: !hasApp('python3') || !hasApp('bash') }, () => {
  let t: TestKernel;
  let live: Set<WorkerLike>;
  before(async () => {
    t = await bootRootfs();
    live = countWorkers(t);
  });
  after(() => t.stop());

  it('a Python process killed while its threads sleep gives every worker back', async () => {
    const script = 'import threading, time\nfor _ in range(3): threading.Thread(target=time.sleep, args=(60,)).start()\nprint("up", flush=True)\ntime.sleep(60)';
    for (let i = 0; i < 5; i++) {
      const tty = t.kernel.createTty();
      let out = '';
      tty.onOutput = (d) => (out += new TextDecoder().decode(d));
      const proc = await t.kernel.spawn({ path: '/usr/bin/python3', argv: ['python3', '-c', script], env: ['HOME=/root'], tty });
      for (let k = 0; !out.includes('up') || proc.threads.size < 4; k++) {
        assert.ok(k < 20000, `python never got its threads up: ${out}`);
        await sleep(1);
      }
      await sleep(20);
      const before = t.kernel.workers.stats();
      assert.equal(await kill(t, proc), 9);
      const s = t.kernel.workers.stats();
      assert.equal(s.ended, before.ended, 'all four threads were waiting: every worker comes back');
      consistent(t, live, `python ${i}`);
    }
  });

  it('bash loops, pipelines and git reuse workers', async () => {
    const run = (cmd: string) => t.exec(['/usr/bin/bash', '-c', cmd], { env: { PATH: '/usr/bin:/bin', HOME: '/root' } });
    const r = await run('for i in $(seq 60); do /bin/true; done; for i in $(seq 8); do echo a b c | tr a-z A-Z | sort | uniq -c | wc -l > /dev/null; done; echo ok');
    assert.equal(r.stdout, 'ok\n', r.stderr);
    consistent(t, live, 'bash');
    const s = t.kernel.workers.stats();
    assert.ok(s.reused > 80, JSON.stringify(s));
  });
});

describe('a fork bomb ended by terminate()', { skip: !hasApp('busybox') && 'needs BusyBox' }, () => {
  it('leaves the pools adding up, no worker running, every memory accounted for', async () => {
    const { box, kernel } = bootH5Box({ limits: { tasks: 64 } });
    const t = { kernel } as TestKernel;
    const live = countWorkers(t);
    try {
      await mountImage(kernel, await rootfsImage());
      for (let round = 0; round < 2; round++) {
        const bomb = box.run('/bin/sh', ['-c', 'b(){ b|b& };b']);
        const pid = await bomb.started;
        await sleep(1500);
        // Grown by now on a quiet machine; a loaded one is given until it has (15 workers after 1.5 s were seen).
        for (const t0 = performance.now(); t.kernel.workers.stats().busy <= 16; await sleep(20)) {
          assert.ok(performance.now() - t0 < 30_000, JSON.stringify(t.kernel.workers.stats()));
        }
        await box.terminate(pid, { graceMs: 200 });
        assert.equal((await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').length, 0);
        consistent(t, live, `bomb ${round}`);
        assert.equal(kernel.workers.stats().busy, 0, 'no thread runs');
        const r = await box.exec(['/bin/sh', '-c', 'for i in 1 2 3 4 5 6 7 8; do echo $i | cat; done | wc -l']);
        assert.equal(r.stdout.trim(), '8', r.stderr);
        consistent(t, live, `after bomb ${round}`);
      }
      const s = kernel.workers.stats();
      console.log(`# fork bomb: ${JSON.stringify(s)}; memory pool ${JSON.stringify(kernel.memoryPool.stats)}`);
      assert.ok(s.reused > 0, JSON.stringify(s));
    } finally {
      await box.shutdown();
    }
  });
});

describe('a rollback, which ends every process at once (snapshot.ts)', { skip: !hasApp('busybox') && 'needs BusyBox' }, () => {
  it('gives back or ends every worker, and the next commands run in reused ones', async () => {
    const { box, kernel } = bootH5Box();
    const t = { kernel } as TestKernel;
    const live = countWorkers(t);
    try {
      await mountImage(kernel, await rootfsImage());
      const cp = await box.snapshot();
      for (let round = 0; round < 2; round++) {
        // Asleep, blocked on pipes, waiting for children, forking and exec'ing, and in user code (not given back).
        const runs = [
          box.run('/bin/sleep', ['60']),
          box.run('/bin/sh', ['-c', 'sleep 60 | cat | cat']),
          box.run('/bin/sh', ['-c', 'sleep 60 & sleep 60 & wait']),
          box.run('/bin/sh', ['-c', 'while :; do /bin/true; done']),
          box.run('/bin/sh', ['-c', 'while :; do :; done']),
        ];
        await Promise.all(runs.map((r) => r.started));
        for (let i = 0; kernel.workers.stats().busy < 9 && i < 100; i++) await sleep(50);
        const out = kernel.workers.stats().busy;
        assert.ok(out >= 9, JSON.stringify(kernel.workers.stats()));
        const r = await box.restoreSnapshot(cp.id);
        assert.ok(r.killed.length >= out - 1, `${r.killed.length} killed of ${out}`);
        for (const run of runs) assert.equal((await run.exited).signal, 9);
        assert.equal((await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').length, 0);
        consistent(t, live, `rollback ${round}`);
        assert.equal(kernel.workers.stats().busy, 0, 'no thread runs');
        const reused = kernel.workers.stats().reused;
        const p = await box.exec(['/bin/sh', '-c', 'for i in 1 2 3 4 5 6 7 8; do echo $i | cat; done | wc -l']);
        assert.equal(p.stdout.trim(), '8', p.stderr);
        assert.ok(kernel.workers.stats().reused > reused, 'the next commands ran in reused workers');
        consistent(t, live, `after rollback ${round}`);
      }
    } finally {
      await box.shutdown();
    }
  });
});

describe('the audit record, with worker reuse on and off (audit.ts)', { skip: !hasApp('busybox') && 'needs BusyBox' }, () => {
  type Ev = { type: string; pid: number; path?: string; code?: number; signal?: number };
  /** Runs the same commands in a box that keeps an audit record; resolves with its exec and exit events. */
  async function audited(workerReuse: boolean): Promise<{ events: Ev[]; reused: number }> {
    const { box, kernel } = bootH5Box({ audit: true, workerReuse });
    const running = async () => (await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie');
    try {
      await mountImage(kernel, await rootfsImage());
      for (let i = 0; i < 10; i++) assert.equal((await box.exec(['/bin/true'])).exitCode, 0);
      // Fork then exec, pipelines, an exec that fails (the fork is left out of the record), a shell that execs.
      const r = await box.exec(['/bin/sh', '-c', 'for i in 1 2 3 4 5 6 7 8; do echo $i | /bin/cat | /bin/cat; done >/dev/null; /nonexistent 2>/dev/null; exec /bin/true']);
      assert.equal(r.exitCode, 0, r.stderr);
      // Whole process groups killed: asleep, blocked on a pipe, in user code.
      for (const [script, comms] of [
        ['/bin/sleep 60', ['sleep']],
        ['/bin/sleep 60 | /bin/cat', ['cat', 'sleep']],
        ['while :; do :; done', ['sh']],
      ] as [string, string[]][]) {
        const run = box.run('/bin/sh', ['-c', script]);
        await run.started;
        let ps = await running();
        for (let i = 0; comms.some((c) => !ps.some((p) => p.comm === c)) && i < 200; i++) ps = (await sleep(20), await running());
        await box.kill(-ps[0].pgid, 9);
        assert.equal((await run.exited).signal, 9);
      }
      for (let i = 0; (await running()).length && i < 200; i++) await sleep(20);
      const events = (await box.audit.read({ limit: 100000 })).events as unknown as Ev[];
      return { events: events.filter((e) => e.type === 'exec' || e.type === 'exit'), reused: kernel.workers.stats().reused };
    } finally {
      await box.shutdown();
    }
  }

  /** The record without its pids: what each process ran, how each ended; one exit for each process that ran a program. */
  function shape(events: Ev[]): { execs: string[]; exits: string[] } {
    const execs = new Map<number, string[]>();
    const exits = new Map<number, number>();
    for (const e of events) {
      if (e.type === 'exec') execs.set(e.pid, [...(execs.get(e.pid) ?? []), e.path!]);
      else {
        assert.ok(execs.has(e.pid), `an exit before any exec: ${JSON.stringify(e)}`);
        exits.set(e.pid, (exits.get(e.pid) ?? 0) + 1);
      }
    }
    for (const [pid, n] of exits) assert.equal(n, 1, `pid ${pid} ended ${n} times`);
    assert.deepEqual([...execs.keys()].filter((pid) => !exits.has(pid)), [], 'every process that ran a program has ended');
    return {
      execs: [...execs.values()].map((paths) => paths.join(' > ')).sort(),
      exits: events.filter((e) => e.type === 'exit').map((e) => (e.signal ? `signal ${e.signal}` : `code ${e.code}`)).sort(),
    };
  }

  it('records one exec for each program a process runs and one exit for each process, as without reuse', async () => {
    const off = await audited(false);
    const on = await audited(true);
    assert.equal(off.reused, 0);
    assert.ok(on.reused >= 20, `${on.reused} reuses`);
    const expected = shape(off.events);
    assert.ok(expected.execs.length >= 30, JSON.stringify(expected));
    assert.deepEqual(shape(on.events), expected);
  });
});

describe('host commands, with worker reuse on and off (hostcmd.ts)', { skip: !hasApp('busybox') && 'needs BusyBox' }, () => {
  /**
   * Calls a host command 60 times in a row, ends calls in progress with signals and whole process groups with
   * SIGKILL: each call reaches its handler once, and each ended one aborts its handler (the stub's /dev/hostcmd
   * descriptor closes as its process exits, in a worker that may serve the next process at once).
   */
  async function calls(workerReuse: boolean): Promise<{ ended: string[]; reused: number }> {
    let ticks = 0;
    const hanging = new Map<number, AbortSignal>();
    const ended: string[] = [];
    const { box, kernel } = bootH5Box({
      workerReuse,
      commands: {
        tick: () => void ticks++,
        hang: (ctx) =>
          new Promise((_, reject) => {
            hanging.set(ctx.pid, ctx.signal);
            ctx.signal.addEventListener('abort', () => {
              hanging.delete(ctx.pid);
              ended.push((ctx.signal.reason as Error).message.replace(/^.*: /, ''));
              reject(ctx.signal.reason);
            });
          }),
      },
    });
    const until = async (what: string, check: () => boolean): Promise<void> => {
      for (let i = 0; !check(); i++) assert.ok(i < 500, `never ${what}`), await sleep(10);
    };
    try {
      await mountImage(kernel, await rootfsImage());
      const n = Array.from({ length: 60 }, (_, i) => i).join(' ');
      const r = await box.exec(['/bin/sh', '-c', `for i in ${n}; do tick $i || exit 1; done`]);
      assert.equal(r.exitCode, 0, r.stderr);
      assert.equal(ticks, 60);
      for (const sig of [15, 9, 2, 15, 9, 2, 15, 9, 2, 15]) {
        const run = box.run('/usr/local/bin/hang', []);
        const pid = await run.started;
        await until('in the handler', () => hanging.has(pid));
        await box.kill(pid, sig);
        assert.equal((await run.exited).signal, sig);
        await until('aborted', () => !hanging.has(pid));
      }
      for (let i = 0; i < 5; i++) {
        const run = box.run('/bin/sh', ['-c', 'hang a | hang b; tick']);
        const pid = await run.started;
        await until('both in their handlers', () => hanging.size === 2);
        const pgid = (await box.processes()).find((p) => p.pid === pid)!.pgid;
        await box.kill(-pgid, 9);
        assert.equal((await run.exited).signal, 9);
        await until('both aborted', () => hanging.size === 0);
      }
      assert.equal(ticks, 60, 'the group was ended before tick');
      return { ended, reused: kernel.workers.stats().reused };
    } finally {
      await box.shutdown();
    }
  }

  it('reach their handler once per call, and are aborted with their process, as without reuse', async () => {
    const off = await calls(false);
    const on = await calls(true);
    assert.equal(off.reused, 0);
    assert.ok(on.reused >= 55, `${on.reused} reuses`);
    const expected = [...Array(4).fill('killed by SIGTERM'), ...Array(3).fill('killed by SIGKILL'), ...Array(3).fill('killed by SIGINT')];
    assert.deepEqual(off.ended.slice(0, 10).sort(), expected.sort());
    assert.deepEqual(off.ended.slice(10), Array(10).fill('killed by SIGKILL'));
    assert.deepEqual(on.ended, off.ended);
  });
});

describe('worker reuse switched off, and kept from memories old instances hang on', () => {
  it('off: every worker ends with its thread, as before', async () => {
    const t = boot({ kernel: { workerReuse: false } });
    const live = countWorkers(t);
    try {
      for (let i = 0; i < 10; i++) assert.equal((await t.exec(['true'])).code, 0);
      assert.match((await t.exec(['threads'])).stdout, /^threads ok/);
      assert.equal((await t.exec(['procs'])).code, 0);
      const s = t.kernel.workers.stats();
      assert.equal(s.reused, 0);
      consistent(t, live, 'off');
    } finally {
      t.stop();
    }
  });

  it('shareHeld off: no process gets a memory that a worker heap may still hold an old instance on', async () => {
    const t = boot({ kernel: { workerReuse: { shareHeld: false, pinned: 2 } } });
    const live = countWorkers(t);
    const pool = t.kernel.memoryPool;
    const acquire = pool.acquire.bind(pool);
    let given = 0;
    let held = 0;
    pool.acquire = async (...args) => {
      const got = await acquire(...args);
      given++;
      if (!t.kernel.workers.mayShare(got.memory)) held++;
      return got;
    };
    try {
      // 36 = 18× the pinned=2 cap, 12 of each kind.
      for (let i = 0; i < 36; i++) {
        if (i % 3 === 2) assert.equal(await kill(t, await startIn(t, ['sleep', '60'], ST_WAITING)), 9);
        else assert.equal((await t.exec([i % 3 ? 'true' : 'procs'])).code, 0);
      }
      assert.match((await t.exec(['threads'])).stdout, /^threads ok/);
      const s = t.kernel.workers.stats();
      assert.equal(held, 0, `${held} of ${given} memories were still held by a worker heap`);
      assert.ok(s.reused > 0 && s.pinned <= 2, JSON.stringify(s));
      consistent(t, live, 'shareHeld off');
    } finally {
      t.stop();
    }
  });
});

/** `worker` as one of another build would be: its word that it is ready carries no protocol (WorkerToKernel 'ready'). */
function ofAnotherBuild(worker: WorkerLike): WorkerLike {
  const outer: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (message) => worker.postMessage(message),
    terminate: () => worker.terminate(),
  };
  worker.onmessage = (data) => {
    const msg = data as { type?: string; protocol?: number };
    outer.onmessage?.(msg?.type === 'ready' ? { ...msg, protocol: undefined } : data);
  };
  worker.onerror = (err) => outer.onerror?.(err);
  return outer;
}

describe('a kernel and process workers of different builds (a cache serving one of each)', () => {
  it('a worker refuses to start an image a kernel of another build sends it', async () => {
    const t = boot();
    try {
      const kernel = t.kernel as unknown as { startMessage(...args: unknown[]): object };
      const startMessage = kernel.startMessage;
      kernel.startMessage = function (...args) {
        return { ...startMessage.apply(this, args), protocol: CHANNEL_PROTOCOL + 1 };
      };
      const r = await t.exec(['true']);
      assert.notEqual(r.code, 0);
      assert.ok(t.logs.some((l) => /fatal: .*different builds/.test(l)), t.logs.join('\n'));
    } finally {
      t.stop();
    }
  });

  it('the kernel ends a worker of another build when it says it is ready, and the process given it fails', async () => {
    const t = boot();
    try {
      const platform = t.kernel.platform;
      const create = platform.createProcessWorker.bind(platform);
      let made = 0;
      platform.createProcessWorker = () => (made++, ofAnotherBuild(create()));
      const r = await t.exec(['sleep', '5']);
      assert.notEqual(r.code, 0);
      assert.ok(t.logs.some((l) => /fatal: .*different builds/.test(l)), t.logs.join('\n'));
      assert.equal(t.logs.filter((l) => /different builds/.test(l) && !l.includes('fatal:')).length, 1, t.logs.join('\n'));
      // It says so once and does not keep starting workers that cannot serve.
      await sleep(200);
      const s = t.kernel.workers.stats();
      assert.ok(made <= 4 && s.idle === 0, `${made} made, ${JSON.stringify(s)}`);
    } finally {
      t.stop();
    }
  });
});
