import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { StartMessage } from '../../src/kernel/platform.ts';
import { K } from '../../src/shared/kcalls.ts';
import { boot, type TestKernel } from './helpers.ts';

describe('syscall behaviour', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it("the wall clock follows the host's, the monotonic clock does not (the host's clock set ahead and back)", async () => {
    const uptime = async () => Number((await t.exec(['cat', '/proc/uptime'])).stdout.split(' ')[0]);
    const realNow = Date.now; // wall clock: the test moves it
    // The kernel compares the clocks when it reads its own, at most once a second: a step of the host's clock just
    // before (WSL sets it ahead by seconds at a time, docs/testing.md) is followed at the next comparison. Asked
    // until it is, on the monotonic clock.
    const away = async () => {
      let d = t.kernel.clock.now() - Date.now(); // wall clock: the box's clock against the host's
      for (const end = performance.now() + 3000; Math.abs(d) >= 50 && performance.now() < end; d = t.kernel.clock.now() - Date.now()) await new Promise((resolve) => setTimeout(resolve, 100)); // wall clock: the box's clock against the host's
      return d;
    };
    const up0 = await uptime();
    const d0 = await away();
    assert.ok(Math.abs(d0) < 50, `${d0} ms from the host's clock`);
    try {
      // The machine slept for an hour, or its clock was set: Date.now() went on, performance.now() did not.
      Date.now = () => realNow() + 3_600_000;
      await new Promise((resolve) => setTimeout(resolve, 1100));
      // With no thread running: the kernel compares when it reads the clock (a file the page writes is stamped).
      t.kernel.writeFile('/tmp/stamped', '');
      const mtime = t.kernel.vfs.resolveInode(t.kernel.hostCtx, t.kernel.vfs.root, '/tmp/stamped', true, null).mtime;
      assert.ok(Math.abs(mtime - Date.now()) < 50, `a file written an hour ahead: ${mtime - Date.now()} ms from the host's clock`); // wall clock: the box's clock against the host's
      const up1 = await uptime();
      const d1 = await away();
      assert.ok(Math.abs(d1) < 50, `an hour ahead: ${d1} ms from the host's clock`);
      assert.ok(up1 - up0 > 1 && up1 - up0 < 30, `uptime went from ${up0} to ${up1}`);
    } finally {
      Date.now = realNow;
    }
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await uptime();
    const d2 = await away();
    assert.ok(Math.abs(d2) < 50, `back: ${d2} ms from the host's clock`);
  });

  it('filesystem: files, directories, links, cwd, devices, /proc', async () => {
    const r = await t.exec(['fs']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /fs ok\n$/);
    // Directory listing: ".", "..", then entries in creation order.
    const entries = [...r.stdout.matchAll(/^entry (\S+) type=(\d+)$/gm)].map((m) => `${m[1]}:${m[2]}`);
    assert.deepEqual(entries, ['.:4', '..:4', 'b.txt:8', 'c.txt:8', 'link:10', 'sub:4']);
    assert.match(r.stdout, /^exe=\/bin\/fs$/m);
    assert.match(r.stdout, /^via \/dev\/stdout$/m);
    // Creating inside /proc fails with ENOENT on Linux, not EPERM.
    const ctx = t.kernel.vfs.rootContext();
    const cred = { uid: 0, euid: 0, suid: 0, gid: 0, egid: 0, sgid: 0, groups: [] };
    assert.throws(() => t.kernel.vfs.mkdir(ctx, cred, t.kernel.vfs.root, '/proc/cannot-create', 0o755, null), /ENOENT/);
    await assert.rejects(
      () => t.kernel.vfs.open(ctx, cred, t.kernel.vfs.root, '/proc/cannot-create', 0o100 | 0o1 /* O_CREAT | O_WRONLY */, 0o644, null),
      /ENOENT/,
    );
  });

  it('directories: reading while entries are removed and added (as on Linux)', async () => {
    const r = await t.exec(['dirscan']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'remove as returned ok\nchanges while reading ok\nseek to d_off ok\nrewind ok\ndirscan ok\n');
  });

  it('processes: fork, wait, pipes, exec', async () => {
    const r = await t.exec(['procs']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^fork\+wait ok$/m);
    assert.match(r.stdout, /^child sees shared=99 local=6 newpid=1 ppid_ok=1$/m);
    assert.match(r.stdout, /^exec: child argv2=arg two FOO=bar HOME=\(null\)$/m);
    assert.match(r.stdout, /procs ok\n$/);
  });

  it('signals: handlers, masks, default actions, EINTR, SA_RESTART', async () => {
    const r = await t.exec(['signals']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['handler ran', 'mask ok', 'default action ok', 'sigkill ok', 'eintr ok', 'restart ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /signals ok\n$/);
  });

  it("signals: Linux's SIG_IGN (1) ignores when no function is at table index 1", async () => {
    const r = await t.exec(['sigign']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'sigign ok\n');
  });

  it('setjmp/longjmp', async () => {
    const r = await t.exec(['jmp']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /^longjmp returned 7$/m);
    assert.match(r.stdout, /jmp ok\n$/);
  });

  it('memory: mmap, munmap, mremap, file mappings', async () => {
    const r = await t.exec(['mem']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /mem ok\n$/);
  });

  it('threads: several workers on one memory, joined with futexes', async () => {
    const r = await t.exec(['threads']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'threads ok counter=80000\n');
  });

  it('threads: a thread that stays in WebAssembly sees memory just grown for another (atomics there, growrace.c)', async () => {
    // V8 trapped in each run without the kernel's wait (sigpoll.ts growthSeen); each run grows the memory about 20 times.
    for (let i = 0; i < 3; i++) {
      const r = await t.exec(['growrace']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.match(r.stdout, /^growrace ok: grew \d+ times, first in round \d+\n$/);
    }
  });

  it("threads: with a reserve (Kernel.threadReserveBytes, WebKit's), the first mappings after the first thread do not grow the memory", async () => {
    // The first round of growrace's 4 MiB mappings that grew the WebAssembly memory, in a new box.
    const firstGrow = async (threadReserveBytes: number): Promise<number> => {
      const box = boot({ kernel: { threadReserveBytes } });
      try {
        const r = await box.exec(['growrace']);
        assert.equal(r.code, 0, r.stderr + r.stdout);
        return Number(/first in round (\d+)/.exec(r.stdout)?.[1]);
      } finally {
        box.stop();
      }
    };
    // 64 MiB reserved: about the first 15 mappings fit; without, the first already grows.
    assert.ok((await firstGrow(64 << 20)) >= 12);
    assert.ok((await firstGrow(0)) < 4);
  });

  // --- event syscalls (begin) ---
  it('events: eventfd, timerfd, epoll (level, edge, one-shot, fork, close, nesting)', async () => {
    const r = await t.exec(['event']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['eventfd ok', 'timerfd ok', 'epoll errors ok', 'epoll pipes ok', 'epoll sources ok', 'epoll lifetime ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /event ok\n$/);
  });

  it("timerfd: an absolute time on the realtime clock is a time on the box's clock (set an hour back)", async () => {
    t.kernel.clock.set(Date.now() - 3_600_000); // wall clock: the box's clock against the host's
    try {
      const r = await t.exec(['event']);
      assert.equal(r.code, 0, r.stderr + r.stdout);
      assert.ok(r.stdout.includes('timerfd ok\n'), r.stdout);
    } finally {
      t.kernel.clock.set(Date.now()); // wall clock: the box's clock against the host's
    }
  });
  // --- event syscalls (end) ---

  // --- pty and inotify ---
  it('pseudo-terminals: ptmx, /dev/pts, a shell on the slave, SIGWINCH, hangup', async () => {
    const r = await t.exec(['pty']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of [
      'master and slave ok', 'data flow ok', 'termios and window size ok', 'slave close ok', 'command output ok',
      'canonical editing ok', '^C ok', 'SIGWINCH ok', 'hangup ok', 'hung-up slave ok',
    ]) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /pty ok\n$/);
  });

  it('inotify: directory and file watches, rm_watch, oneshot, blocking reads, overflow', async () => {
    const r = await t.exec(['inotify']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['directory events ok', 'rm_watch ok', 'file watch ok', 'oneshot ok', 'mask flags ok', 'blocking read ok', 'overflow ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /inotify ok\n$/);
  });
  // --- end pty and inotify ---

  it("a process worker whose host clock may not be the kernel's asks the kernel for it, in each kind of start", async () => {
    // As if the host's wall clock was set a second ahead right after the kernel read it for each image it sent
    // (shared/channel.ts alignHostClock): every worker asks. Node.js's worker threads' clocks are the kernel's, so
    // nothing is moved, and the processes' clocks still read the kernel's (sysmisc kernel-clocks).
    const k = t.kernel as unknown as { startMessage(...a: unknown[]): StartMessage };
    const sent = k.startMessage;
    const answer = t.kernel.handlers[K.host_time];
    let asked = 0;
    t.kernel.handlers[K.host_time] = (...a) => (asked++, answer(...a));
    /** Runs a program, its threads, a shell's fork and exec: how many asked, and whether the host's clock was set meanwhile. */
    const run = async () => {
      const n = asked;
      const ahead = () => Date.now() - performance.now(); // wall clock: whether the host's was set meanwhile
      const before = ahead();
      for (const argv of [['sysmisc', 'kernel-clocks'], ['threads'], ['sh', '-c', 'sysmisc kernel-clocks; exit $?']]) {
        const r = await t.exec(argv);
        assert.equal(r.code, 0, `${argv.join(' ')}: ${r.stderr}${r.stdout}`);
      }
      return { asks: asked - n, set: Math.abs(ahead() - before) >= 50 };
    };
    try {
      // Where the host's clock was set right between the kernel's reading and a worker's (a workstation's every half
      // minute, H5BOX_CLOCK_STEP's), that worker asks, rightly: run again.
      let quiet = await run();
      for (let i = 0; quiet.set && i < 10; i++) quiet = await run();
      assert.equal(quiet.asks, 0, 'nobody asks where the host clocks agree');
      k.startMessage = function (...a) {
        const m = sent.apply(this, a);
        m.wallAhead -= 1000;
        return m;
      };
      const { asks } = await run();
      assert.ok(asks >= 6, `asked ${asks} times`);
    } finally {
      k.startMessage = sent;
      t.kernel.handlers[K.host_time] = answer;
    }
  });

  // --- administration, kernel log, SysV IPC, signalfd (begin) ---
  it("the kernel's clocks, sendfile, UNIX datagrams, kernel log, init, mounts, names, clock, sched, signalfd", async () => {
    const r = await t.exec(['sysmisc']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of [
      'kernel clocks ok', 'sendfile ok', 'unix datagram ok', 'kernel log ok', 'init ok', 'mounts ok', 'names and clock ok',
      'sched ok', 'refused ok', 'signalfd ok',
    ]) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /sysmisc ok\n$/);
  });

  it('System V IPC: message queues, semaphores, shared memory bookkeeping', async () => {
    const r = await t.exec(['ipc']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    for (const line of ['msg ok', 'sem ok', 'shm ok']) {
      assert.ok(r.stdout.includes(line + '\n'), `missing "${line}" in:\n${r.stdout}`);
    }
    assert.match(r.stdout, /ipc ok\n$/);
  });
  // --- administration, kernel log, SysV IPC, signalfd (end) ---

  // --- file locks (begin) ---
  it('file locks: fcntl record locks (classic and OFD) and flock, as on Linux', async () => {
    const r = await t.exec(['locks']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'conflicts ok\nranges ok\nownership ok\nwaiting ok\nofd ok\nflock ok\nlocks ok\n');
  });
  // --- file locks (end) ---

  it('a crashing program is reported as killed by a signal', async () => {
    const trap = await t.exec(['hello', 'trap']);
    assert.equal(trap.code, null);
    assert.equal(trap.signal, 4, 'unreachable -> SIGILL');
    const segv = await t.exec(['hello', 'segv']);
    assert.equal(segv.code, null);
    assert.equal(segv.signal, 11, 'out-of-bounds access -> SIGSEGV');
  });
});
