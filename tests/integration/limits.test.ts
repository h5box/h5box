// Resource limits (docs/limits.md): the rlimits, checked against expectations
// taken from Linux (tests/programs/limits.c), the box's own limits (boot
// option `limits`), the limits of a command (box.exec, the agent's tools), and
// the usage that the limits count. Runaway programs: a fork bomb, a program
// that maps memory until refused, one that computes forever, one that fills
// the file system; with demo/apps also BusyBox, bash and Python doing so.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mount, mountImage, run, type BoxLimits, type H5Box, type Kernel, type LimitEvent } from '../../src/node/index.ts';
import { RLIMIT_AS, RLIMIT_NOFILE } from '../../src/shared/abi.ts';
import { DEFAULT_CHANNEL_BYTES } from '../../src/shared/channel.ts';
import { AgentToolkit } from '../../src/agent/toolkit.ts';
import { boot, hasApp, hasNode, nodeHasNative, rootfsImage } from './helpers.ts';

const MiB = 1024 * 1024;
const BUSYBOX = hasApp('busybox');
const BASH = BUSYBOX && hasApp('bash');
const PYTHON = BUSYBOX && hasApp('python3');
const LIMITS = '/opt/tests/limits';

async function bootBox(limits?: BoxLimits): Promise<{ box: H5Box; kernel: Kernel; events: LimitEvent[] }> {
  const { box, kernel } = bootH5Box({ limits });
  await mountImage(kernel, await rootfsImage(BUSYBOX));
  const events: LimitEvent[] = [];
  box.onLimit((e) => events.push(e));
  return { box, kernel, events };
}

/** Live processes besides init. */
async function alive(box: H5Box): Promise<number> {
  return (await box.processes()).filter((p) => p.pid !== 1 && p.state !== 'zombie').length;
}

describe('rlimits, as Linux has them', () => {
  it('passes tests/programs/limits.c: NOFILE, AS, DATA, FSIZE, CPU, NPROC, inheritance, cores, getrusage', async () => {
    const t = boot();
    try {
      const r = await t.exec(['limits']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      const lines = r.stdout.trim().split('\n').map((l) => l.replace(/ \(.*\)$/, ''));
      assert.deepEqual(lines, ['basics ok', 'nofile ok', 'as ok', 'fsize ok', 'rusage ok', 'nproc ok', 'inherit ok', 'cpu ok']);
      console.log(`# ${r.stdout.trim().split('\n').filter((l) => l.includes('(')).join('; ')}`);
    } finally {
      t.stop();
    }
  });

  it('can be set by whoever starts a process in the kernel (SpawnOptions.rlimits)', async () => {
    const t = boot();
    try {
      const r = await run(t.kernel, { path: '/bin/limits', argv: ['limits', 'maps'], rlimits: { [RLIMIT_AS]: { cur: 32n * BigInt(MiB), max: 32n * BigInt(MiB) } } });
      // fork needs room in the process's own memory for its unwound stack: with all of it taken, ENOMEM (docs/limits.md).
      const m = /^mapped (\d+) MiB, then fork ENOMEM\n$/.exec(r.stdout);
      assert.ok(m && +m[1] > 20 && +m[1] < 32, r.stdout + r.stderr);
      const n = await run(t.kernel, { path: '/bin/limits', argv: ['limits', 'report-nofile'], rlimits: { [RLIMIT_NOFILE]: { cur: 77n, max: 88n } } });
      assert.equal(n.code, 0);
    } finally {
      t.stop();
    }
  });

  it('shows the defaults in /proc/self/limits', async () => {
    const t = boot();
    try {
      const r = await t.exec(['cat', '/proc/self/limits']);
      const row = (name: string) => r.stdout.split('\n').find((l) => l.startsWith(name))?.split(/\s{2,}/).slice(1, 3);
      assert.deepEqual(row('Max open files'), ['1024', '4096']);
      assert.deepEqual(row('Max processes'), ['256', '256']);
      assert.deepEqual(row('Max core file size'), ['0', 'unlimited']);
      assert.deepEqual(row('Max stack size'), ['8388608', 'unlimited']);
      assert.deepEqual(row('Max cpu time'), ['unlimited', 'unlimited']);
    } finally {
      t.stop();
    }
  });

  it('ulimit in BusyBox ash and bash sets them for what the shell runs', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const { box } = await bootBox();
    try {
      const r = await box.exec('ulimit -n 64; ulimit -Sn; ulimit -Hn; cat /proc/self/limits | grep "open files"');
      assert.match(r.stdout, /^64\n64\nMax open files\s+64\s+64/);
      // Up to the default hard limit, as on Linux.
      assert.equal((await box.exec('ulimit -n 4096 && ulimit -n')).stdout, '4096\n');
      // CPU time: past the soft limit SIGXCPU (128 + 24); `ulimit -t` sets the hard one too, and at the hard limit
      // it is SIGKILL (128 + 9), as bash on Linux shows.
      const t0 = performance.now();
      const soft = await box.exec('ulimit -St 1; yes > /dev/null; echo "status $?"');
      assert.equal(soft.stdout, 'status 152\n');
      const hard = await box.exec('ulimit -t 1; yes > /dev/null; echo "status $?"');
      assert.equal(hard.stdout, 'status 137\n');
      console.log(`# yes > /dev/null under ulimit -t 1, twice: ${Math.round(performance.now() - t0)} ms`);
      assert.ok(performance.now() - t0 < 8000);
      if (BASH) {
        const b = await box.exec(['bash', '-c', 'ulimit -f 1; head -c 4096 /dev/zero > /tmp/f; echo "status $? size $(stat -c %s /tmp/f)"']);
        // RLIMIT_FSIZE is in 1024-byte blocks for ulimit: the write is cut at 1024 bytes, the next one gets SIGXFSZ.
        assert.match(b.stdout + b.stderr, /status 153 size 1024/);
      }
    } finally {
      await box.shutdown();
    }
  });
});

describe('CPU time', () => {
  it('is not sampled while every thread sleeps in the kernel', async () => {
    const { box, kernel } = await bootBox();
    try {
      const cats = [0, 1, 2].map(() => box.run('/bin/cat', [], { openStdin: true }));
      await Promise.all(cats.map((p) => p.started));
      let ticking = true;
      for (let i = 0; i < 100 && ticking; i++) {
        await new Promise((r) => setTimeout(r, 50));
        ticking = kernel.acct.ticking;
      }
      assert.equal(ticking, false);
      // A thread that runs again starts the clock again.
      const spin = box.run(LIMITS, ['spin']);
      await spin.started;
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(kernel.acct.ticking, true);
    } finally {
      await box.shutdown();
    }
  });
});

describe("the box's limits", () => {
  it('tasks: fork fails with EAGAIN past the limit, root included; an event says so', async () => {
    const { box, events } = await bootBox({ tasks: 16 });
    try {
      const r = await box.exec([LIMITS, 'forks']);
      assert.equal(r.stdout, 'forked 15, then EAGAIN\n');
      assert.ok(events.some((e) => e.kind === 'tasks' && e.scope === 'box' && e.limit === 16));
      const u = await box.usage();
      assert.deepEqual(u.box.hits.map((h) => h.kind), ['tasks']);
      assert.equal(u.box.limits.tasks, 16);
    } finally {
      await box.shutdown();
    }
  });

  it('processes: fork fails with EAGAIN past the limit, threads aside; the defaults are 96 processes and 256 tasks', async () => {
    const { box, events } = await bootBox({ processes: 8 });
    try {
      const r = await box.exec([LIMITS, 'forks']);
      assert.equal(r.stdout, 'forked 7, then EAGAIN\n');
      assert.deepEqual(r.limitsHit, [{ kind: 'processes', scope: 'box', limit: 8, count: 1 }]);
      assert.ok(events.some((e) => e.kind === 'processes'));
    } finally {
      await box.shutdown();
    }
    const plain = await bootBox();
    try {
      assert.deepEqual((await plain.box.usage()).box.limits, { memoryBytes: null, processes: 96, tasks: 256, fsBytes: null, fsFiles: null });
    } finally {
      await plain.box.shutdown();
    }
  });

  it('tasks: a fork bomb stays under the limit, the kernel keeps answering, terminate() clears it', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const { box, events } = await bootBox({ tasks: 64 });
    try {
      // `:` is a special builtin in ash (POSIX), which a function cannot replace; bash lets it.
      const bomb = BASH ? box.run('/bin/bash', ['-c', ':(){ :|:& };:']) : box.run('/bin/sh', ['-c', 'b(){ b|b& };b']);
      const pid = await bomb.started;
      let most = 0;
      let slowest = 0;
      // Watch until the bomb has met the limit and grown to most of it, then a while
      // longer at the top: no fixed wall time, which a busy machine stretches.
      let atTop = 0;
      const deadline = performance.now() + 60_000;
      while (atTop < 20 && performance.now() < deadline) {
        const t0 = performance.now();
        const u = await box.usage();
        slowest = Math.max(slowest, performance.now() - t0);
        most = Math.max(most, u.box.tasks);
        if (most >= 32 && events.some((e) => e.kind === 'tasks' && e.scope === 'box')) atTop++;
        await new Promise((r) => setTimeout(r, 50));
      }
      const t0 = performance.now();
      await box.terminate(pid, { graceMs: 500 });
      const cleared = performance.now() - t0;
      assert.equal(await alive(box), 0);
      assert.ok(most <= 64 && most >= 32, `at most ${most} tasks`);
      console.log(`# fork bomb: at most ${most} of 64 tasks; usage() answered within ${slowest.toFixed(1)} ms; terminate took ${cleared.toFixed(0)} ms`);
      assert.ok(slowest < 1000);
    } finally {
      await box.shutdown();
    }
  });

  it('memory: mappings fail with ENOMEM and so does fork; meminfo shows the limit', async () => {
    const { box, events } = await bootBox({ memoryBytes: 64 * MiB });
    try {
      const r = await box.exec([LIMITS, 'maps']);
      const m = /^mapped (\d+) MiB, then fork ENOMEM\n$/.exec(r.stdout);
      assert.ok(m && +m[1] > 50 && +m[1] < 64, r.stdout + r.stderr);
      assert.ok(events.some((e) => e.kind === 'memory' && e.scope === 'box'));
      const meminfo = await box.exec(['cat', '/proc/meminfo']);
      assert.match(meminfo.stdout, /^MemTotal:\s+65536 kB$/m);
    } finally {
      await box.shutdown();
    }
  });

  it('memory: a Node.js program is held to it by its heap limit (Node host)', { skip: !(BUSYBOX && hasNode()) && 'needs BusyBox and the Node.js runtime' }, async () => {
    const { box, kernel } = bootH5Box({ limits: { memoryBytes: 128 * MiB }, jsExecutables: true });
    await mountImage(kernel, await rootfsImage(true));
    try {
      const r = await box.exec(['node', '-e', 'const a = []; for (;;) a.push(new Array(1e5).fill(Math.random()))'], { timeoutMs: 60_000 });
      assert.equal(r.signal, 'SIGKILL');
      assert.equal(r.timedOut, false);
      assert.ok(r.limitsHit.some((h) => h.kind === 'memory' && h.scope === 'box'), JSON.stringify(r.limitsHit));
      // The box carries on.
      assert.equal((await box.exec(['echo', 'ok'])).stdout, 'ok\n');
    } finally {
      await box.shutdown();
    }
  });

  it("memory: the Node.js runtime's native library counts, and is refused past a limit", { skip: !(BUSYBOX && hasNode() && nodeHasNative()) && 'needs BusyBox and the Node.js runtime with its native library' }, async () => {
    const { box, kernel } = bootH5Box({ jsExecutables: true });
    await mountImage(kernel, await rootfsImage(true));
    try {
      // Brotli is in the native library, which makes a memory of its own on first use.
      const script = "console.log(require('zlib').brotliCompressSync(Buffer.from('hello')).length); setTimeout(() => {}, 1500)";
      const p = box.run('/usr/bin/node', ['-e', script]);
      const pid = await p.started;
      let held = 0;
      for (let i = 0; i < 100 && held === 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
        held = (await box.usage()).processes.find((q) => q.pid === pid)?.memoryBytes ?? 0;
      }
      await p.exited;
      assert.ok(held > 1 * MiB, `${held} bytes`);
      const r = await box.exec(['node', '-e', script], { limits: { memoryBytes: 2 * MiB } });
      assert.notEqual(r.exitCode, 0);
      assert.deepEqual(r.limitsHit.map((h) => [h.kind, h.scope]), [['memory', 'command']]);
    } finally {
      await box.shutdown();
    }
  });

  it('file data: writes are cut short then fail with ENOSPC; statfs agrees; unlinking gives the room back', async () => {
    const { box, events } = await bootBox({ fsBytes: 8 * MiB });
    try {
      const r = await box.exec([LIMITS, 'fill']);
      const m = /^wrote (\d+) of (\d+), then ENOSPC; size (\d+), avail (\d+); after unlink (\d+)\n$/.exec(r.stdout);
      assert.ok(m, r.stdout + r.stderr);
      const [wrote, before, size, availFull, afterUnlink] = m.slice(1).map(Number);
      assert.equal(size, 8 * MiB);
      assert.equal(availFull, 0);
      // What was free, up to a page of rounding.
      assert.ok(Math.abs(wrote - before) < 4096 && wrote > 7 * MiB, `${wrote} of ${before}`);
      assert.equal(afterUnlink, before);
      assert.ok(events.some((e) => e.kind === 'fs'));
      assert.ok((await box.usage()).box.fsBytes < 1 * MiB);
    } finally {
      await box.shutdown();
    }
  });

  it('file data: dd stops with "No space left on device" and df shows the limit', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const { box } = await bootBox({ fsBytes: 16 * MiB });
    try {
      const dd = await box.exec('dd if=/dev/zero of=/tmp/big bs=1M count=64');
      assert.notEqual(dd.exitCode, 0);
      assert.match(dd.stderr, /No space left on device/);
      const df = await box.exec('df -k /tmp | tail -1');
      const [, size, used, avail] = df.stdout.trim().split(/\s+/);
      assert.equal(+size, 16 * 1024);
      assert.equal(+avail, 0);
      assert.equal(+used, 16 * 1024);
      await box.exec('rm /tmp/big');
      const df2 = await box.exec('df -k /tmp | tail -1');
      assert.ok(+df2.stdout.trim().split(/\s+/)[3] > 15 * 1024);
    } finally {
      await box.shutdown();
    }
  });

  it('files: making a node past the limit fails with ENOSPC; df -i and usage() agree; a hard link is none; removing makes room', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const { box, events } = await bootBox({ fsFiles: 300 });
    try {
      const before = (await box.usage()).box;
      assert.equal(before.limits.fsFiles, 300);
      // The image's nodes are its lower layer, as for fsBytes: what the kernel made at boot is all.
      assert.ok(before.fsFiles > 0 && before.fsFiles < 100, `${before.fsFiles} at boot`);
      const r = await box.exec(
        'mkdir /tmp/n && cd /tmp/n && i=0; while touch f$i 2>/dev/null; do i=$((i+1)); done; echo "made $i"; ' +
          'touch more; mkdir dir; ln -s f0 link; mkfifo fifo; ln f0 hard && echo "hard link"; df -i /tmp | tail -1',
      );
      const made = 300 - before.fsFiles - 1;
      const lines = r.stdout.trim().split('\n');
      assert.equal(lines[0], `made ${made}`);
      assert.equal(lines[1], 'hard link');
      assert.deepEqual(lines[2].split(/\s+/).slice(1, 5), ['300', '300', '0', '100%']);
      assert.equal(
        r.stderr,
        "touch: cannot touch 'more': No space left on device\nmkdir: cannot create directory ‘dir’: No space left on device\n" +
          "ln: failed to create symbolic link 'link': No space left on device\nmkfifo: cannot create fifo 'fifo': No space left on device\n",
      );
      assert.deepEqual(r.limitsHit, [{ kind: 'files', scope: 'box', limit: 300, count: 5 }]);
      assert.ok(events.some((e) => e.kind === 'files'));
      assert.equal((await box.usage()).box.fsFiles, 300);
      // f0 keeps its other name; f1 and f2 go, and two nodes fit again.
      const again = await box.exec('cd /tmp/n && rm f0 f1 f2 && mkdir dir && touch more && df -i /tmp | tail -1');
      assert.equal(again.stderr, '');
      assert.deepEqual(again.stdout.trim().split(/\s+/).slice(1, 4), ['300', '300', '0']);
      await box.exec('rm -r /tmp/n');
      assert.equal((await box.usage()).box.fsFiles, before.fsFiles);
    } finally {
      await box.shutdown();
    }
  });

  it('files: storage mounted from outside is not counted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-files-'));
    const { box, kernel } = await bootBox({ fsFiles: 100 });
    try {
      await mount(kernel, '/mnt/host', { type: 'host', directory: dir });
      const used = (await box.usage()).box.fsFiles;
      for (let i = 0; i < 150; i++) await box.writeFile(`/mnt/host/f${i}`, 'x');
      await box.createDirectory('/mnt/host/sub');
      assert.equal(readdirSync(dir).length, 151);
      assert.equal((await box.usage()).box.fsFiles, used);
      // Beside it, a file in the box's own memory counts.
      await box.writeFile('/root/one', 'x');
      assert.equal((await box.usage()).box.fsFiles, used + 1);
    } finally {
      await box.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('files: a node only a snapshot holds counts until the snapshot goes; a restore counts what came back', async () => {
    const { box } = await bootBox({ fsFiles: 1000 });
    try {
      await box.createDirectory('/root/s');
      for (let i = 0; i < 20; i++) await box.writeFile(`/root/s/f${i}`, 'x');
      const full = (await box.usage()).box;
      const snap = await box.snapshot();
      for (let i = 0; i < 20; i++) await box.remove(`/root/s/f${i}`);
      let u = (await box.usage()).box;
      assert.deepEqual([u.fsFiles, u.snapshotFiles], [full.fsFiles, 20]);
      await box.restoreSnapshot(snap.id);
      u = (await box.usage()).box;
      assert.deepEqual([u.fsFiles, u.snapshotFiles], [full.fsFiles, 0]);
      for (let i = 0; i < 10; i++) await box.remove(`/root/s/f${i}`);
      await box.dropSnapshot(snap.id);
      u = (await box.usage()).box;
      assert.deepEqual([u.fsFiles, u.snapshotFiles], [full.fsFiles - 10, 0]);
    } finally {
      await box.shutdown();
    }
  });
});

describe("a command's limits (box.exec)", () => {
  let box: H5Box;
  let events: LimitEvent[];
  before(async () => ({ box, events } = await bootBox()));
  after(() => box.shutdown());

  it('CPU: everything of it is killed, and limitsHit says why', async () => {
    const t0 = performance.now();
    const r = await box.exec([LIMITS, 'spin'], { limits: { cpuMs: 500 } });
    const took = Math.round(performance.now() - t0);
    assert.equal(r.signal, 'SIGKILL');
    assert.deepEqual(r.limitsHit, [{ kind: 'cpu', scope: 'command', limit: 500, count: 1 }]);
    assert.ok(took >= 450 && took < 3000, `took ${took} ms`);
    assert.ok(events.some((e) => e.kind === 'cpu' && e.scope === 'command' && e.group === r.pid));
  });

  it('CPU: the limit is for the whole tree, orphans included', { skip: !BUSYBOX && 'needs BusyBox' }, async () => {
    const t0 = performance.now();
    // Two spinners in the background of a shell that exits at once: their parent is gone.
    const r = await box.exec(`${LIMITS} spin & ${LIMITS} spin & exit 0`, { limits: { cpuMs: 1000 } });
    assert.equal(r.exitCode, 0);
    for (let i = 0; i < 100 && (await alive(box)) > 0; i++) await new Promise((res) => setTimeout(res, 50));
    const took = Math.round(performance.now() - t0);
    assert.equal(await alive(box), 0);
    // Two of them share the second: about half a second each.
    assert.ok(took < 3000, `took ${took} ms`);
  });

  it('memory: allocations fail with ENOMEM; the result says which limit', async () => {
    const r = await box.exec([LIMITS, 'maps'], { limits: { memoryBytes: 32 * MiB } });
    const m = /^mapped (\d+) MiB, then fork ENOMEM\n$/.exec(r.stdout);
    assert.ok(m && +m[1] > 20 && +m[1] < 32, r.stdout + r.stderr);
    assert.equal(r.limitsHit.length, 1);
    assert.deepEqual({ ...r.limitsHit[0], count: 0 }, { kind: 'memory', scope: 'command', limit: 32 * MiB, count: 0 });
    assert.ok(r.limitsHit[0].count >= 2);
  });

  it('tasks: fork fails with EAGAIN', async () => {
    const r = await box.exec([LIMITS, 'forks'], { limits: { tasks: 5 } });
    assert.equal(r.stdout, 'forked 4, then EAGAIN\n');
    assert.deepEqual(r.limitsHit, [{ kind: 'tasks', scope: 'command', limit: 5, count: 1 }]);
  });

  it('shows in usage() while it runs: its group, processes, memory and CPU time', async () => {
    const proc = box.run(LIMITS, ['spin'], { limits: { cpuMs: 60_000, memoryBytes: 256 * MiB } });
    const pid = await proc.started;
    await new Promise((r) => setTimeout(r, 1000));
    const u = await box.usage();
    const p = u.processes.find((q) => q.pid === pid)!;
    const g = u.groups.find((q) => q.id === pid)!;
    const stat = (await box.readFile(`/proc/${pid}/stat`, 'utf-8')).split(' ');
    await box.terminate(pid);
    assert.equal(p.group, pid);
    assert.ok(p.userMs >= 700 && p.userMs <= 1300, `${p.userMs} ms`);
    assert.ok(p.memoryBytes > 0 && p.memoryBytes === g.memoryBytes);
    assert.deepEqual(g.limits, { cpuMs: 60_000, memoryBytes: 256 * MiB });
    assert.deepEqual(g.pids, [pid]);
    // /proc/<pid>/stat: utime in ticks of 10 ms, by the same count.
    assert.ok(Math.abs(+stat[13] * 10 - p.userMs) < 200, `${stat[13]} ticks, ${p.userMs} ms`);
    assert.equal(+stat[23] * 4096, Math.floor(p.memoryBytes / 4096) * 4096);
  });

  it('Python allocating until it cannot: MemoryError', { skip: !PYTHON && 'needs Python' }, async () => {
    const r = await box.exec(['python3', '-c', 'a = []\nwhile True: a.append(bytearray(1 << 20))'], { limits: { memoryBytes: 128 * MiB } });
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /MemoryError/);
    assert.equal(r.limitsHit[0]?.kind, 'memory');
  });
});

describe('the agent tools', { skip: !BUSYBOX && 'needs BusyBox' }, () => {
  let box: H5Box;
  let kit: AgentToolkit;
  before(async () => {
    ({ box } = await bootBox());
    kit = new AgentToolkit(box, { limits: { cpuMs: 500, memoryBytes: 64 * MiB, tasks: 8 } });
  });
  after(async () => {
    await kit.close();
    await box.shutdown();
  });

  it('say which limit stopped a command, and the shell carries on', async () => {
    await kit.bash('cd /tmp && X=kept');
    const cpu = await kit.bash(`${LIMITS} spin`);
    assert.equal(cpu.isError, true);
    assert.match(cpu.content, /The command was killed: it used more CPU time than its limit of 0\.5 s\./);
    const mem = await kit.bash(`${LIMITS} maps`);
    assert.match(mem.content, /The command reached its memory limit of 64 MiB: memory allocations failed with ENOMEM/);
    const tasks = await kit.bash(`${LIMITS} forks`);
    assert.match(tasks.content, /forked 7, then EAGAIN[\s\S]*limit of 8 processes and threads: starting more failed with EAGAIN/);
    // Each command has a limit of its own: the next one starts afresh.
    const ok = await kit.bash('pwd; echo $X');
    assert.equal(ok.content, '/tmp\nkept');
  });
});

describe('a host out of shared memory', () => {
  it("fork and a new process fail with ENOMEM where a task's syscall channel cannot be had; nothing of them is left", async () => {
    const logs: string[] = [];
    const { box, kernel } = bootH5Box({ limits: { tasks: 8 }, log: (level, message) => logs.push(`[${level}] ${message}`) });
    await mountImage(kernel, await rootfsImage(BUSYBOX));
    // A page's shared memory is finite (WebKit counts it against a quota): the kernel's next channels are not to be had.
    const Real = globalThis.SharedArrayBuffer;
    let left = 4;
    globalThis.SharedArrayBuffer = new Proxy(Real, {
      construct(target, args, newTarget) {
        if (args[0] === DEFAULT_CHANNEL_BYTES && left-- <= 0) throw new RangeError('Array buffer allocation failed');
        return Reflect.construct(target, args, newTarget) as object;
      },
    });
    try {
      // The program's own channel and three children's, then none: it says what fork answered, and waits for the three.
      const r = await box.exec([LIMITS, 'forks'], { timeoutMs: 20_000 });
      assert.equal(r.stdout, 'forked 3, then ENOMEM\n');
      await assert.rejects(box.exec(['/bin/true']), { code: 'ENOMEM' });
      assert.equal(await alive(box), 0);
      for (const t0 = performance.now(); kernel.workers.stats().busy > 0; await new Promise((r) => setTimeout(r, 10))) {
        assert.ok(performance.now() - t0 < 10_000, JSON.stringify(kernel.workers.stats()));
      }
    } finally {
      globalThis.SharedArrayBuffer = Real;
    }
    try {
      // Nor a place under the limit: the tasks that were refused hold none of the eight.
      assert.equal((await box.exec([LIMITS, 'forks'])).stdout, 'forked 7, then EAGAIN\n');
      assert.deepEqual(logs.filter((l) => l.includes('kernel bug')), []);
    } finally {
      await box.shutdown();
    }
  });
});
