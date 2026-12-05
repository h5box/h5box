// Regression tests for kernel and WALI gaps found while running CPython's
// rest-lane test modules (test_termios, test_ioctl, test_time, ...).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('python3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

/** Runs a Python snippet in the box; fails on non-zero exit or stderr. */
async function py(t: TestKernel, code: string, timeoutMs = 60000): Promise<string> {
  const r = await run(t.kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', code], env: ENV, cwd: '/tmp', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('python rest compatibility', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  it('PTY TCFLSH and TCXONC validate args, flush master input, and suspend/resume output', async () => {
    const out = await py(
      t,
      `
import errno, fcntl, os, pty, select, termios, threading

m, s = pty.openpty()
try:
    attrs = termios.tcgetattr(s)
    attrs[3] &= ~(termios.ECHO | termios.ICANON)
    attrs[1] &= ~termios.OPOST
    termios.tcsetattr(s, termios.TCSANOW, attrs)

    # Invalid selector/action must raise EINVAL on both slave and master.
    for fd in (s, m):
        for bad in (-1, 3, 99):
            try:
                termios.tcflush(fd, bad)
            except termios.error as e:
                assert e.args[0] == errno.EINVAL, f"tcflush({bad}): {e}"
            else:
                raise AssertionError(f"tcflush({bad}) did not fail")
        for bad in (-1, 4, 99):
            try:
                termios.tcflow(fd, bad)
            except termios.error as e:
                assert e.args[0] == errno.EINVAL, f"tcflow({bad}): {e}"
            else:
                raise AssertionError(f"tcflow({bad}) did not fail")

    # Master TCIFLUSH discards unread slave output; master TCOFLUSH keeps it.
    os.write(s, b"abcdef")
    assert os.read(m, 2) == b"ab"
    termios.tcflush(m, termios.TCOFLUSH)
    assert os.read(m, 2) == b"cd"
    fcntl.ioctl(m, termios.TCFLSH, termios.TCIFLUSH)
    os.write(s, b"ABCDEF")
    assert os.read(m, 1024) == b"ABCDEF"

    # Slave TCIFLUSH discards unread master input.
    os.write(m, b"1234")
    termios.tcflush(s, termios.TCIFLUSH)
    r, _, _ = select.select([s], [], [], 0)
    assert not r, "slave input was not flushed"

    # Slave TCOOFF suspends blocking and non-blocking writes + poll POLLOUT; TCOON resumes.
    suspended = threading.Event()
    finished = threading.Event()
    def writer():
        os.write(s, b"abc")
        assert suspended.wait(5)
        os.write(s, b"def")
        finished.set()
    th = threading.Thread(target=writer)
    th.start()
    try:
        assert os.read(m, 3) == b"abc"
        termios.tcflow(s, termios.TCOOFF)
        _, w, _ = select.select([], [s], [], 0)
        assert not w, "slave still writable after TCOOFF"
        suspended.set()
        assert not finished.wait(0.25), "slave output was not suspended"
    finally:
        termios.tcflow(s, termios.TCOON)
    assert finished.wait(5), "slave output did not resume"
    th.join()
    assert os.read(m, 1024) == b"def"

    # Master TCOOFF suspends master writes independently of slave.
    termios.tcflow(m, termios.TCOOFF)
    _, wm, _ = select.select([], [m], [], 0)
    _, ws, _ = select.select([], [s], [], 0)
    assert not wm and ws, f"unexpected writability: master={bool(wm)} slave={bool(ws)}"
    os.set_blocking(m, False)
    try:
        try:
            os.write(m, b"Q")
        except BlockingIOError:
            pass
        else:
            raise AssertionError("non-blocking master write did not fail with EAGAIN")
    finally:
        os.set_blocking(m, True)
        termios.tcflow(m, termios.TCOON)

    # TCIOFF / TCION emit VSTOP / VSTART.
    termios.tcflow(s, termios.TCIOFF)
    termios.tcflow(s, termios.TCION)
    assert os.read(m, 16) == b"\\x13\\x11"
finally:
    os.close(m)
    os.close(s)
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
    assert.deepEqual(problems(t), []);
  });

  it('clock_gettime and clock_getres support dynamic thread and process CPU clock IDs', async () => {
    const out = await py(
      t,
      `
import errno, os, resource, threading, time

# Calling thread's pthread_getcpuclockid
clk = time.pthread_getcpuclockid(threading.get_ident())
assert isinstance(clk, int) and clk < 0 and clk != time.CLOCK_THREAD_CPUTIME_ID
res = time.clock_getres(clk)
assert 0 < res <= 1.0
t1 = time.clock_gettime(clk)
t2 = time.clock_gettime(clk)
assert 0 <= t1 <= t2

# Sibling thread while alive, then EINVAL after exit
ready_ev = threading.Event()
stop_ev = threading.Event()
child_clk = [None]
def worker():
    child_clk[0] = time.pthread_getcpuclockid(threading.get_ident())
    _ = sum(range(20000))
    ready_ev.set()
    stop_ev.wait()
th = threading.Thread(target=worker)
th.start()
assert ready_ev.wait(5)
ct1 = time.clock_gettime(child_clk[0])
ct2 = time.clock_gettime(child_clk[0])
assert 0 <= ct1 <= ct2
assert time.clock_getres(child_clk[0]) > 0
stop_ev.set()
th.join()
# Python's Thread.join() releases _tstate_lock slightly before the OS thread runs SYS_exit.
deadline = time.monotonic() + 2.0
while True:
    try:
        time.clock_gettime(child_clk[0])
    except OSError as e:
        assert e.errno == errno.EINVAL, f"dead thread errno={e.errno}"
        break
    if time.monotonic() >= deadline:
        raise AssertionError("dead thread clock never failed with EINVAL")
    time.sleep(0.01)

# Process CPU clocks (self pid and pid=0), PROF/VIRT/SCHED bits
for pid in (os.getpid(), 0):
    for which in (0, 1, 2):
        pclk = (~pid << 3) | which
        assert time.clock_gettime(pclk) >= 0
        assert time.clock_getres(pclk) > 0

# Invalid bottom bits (which=3) and nonexistent tid/pid -> EINVAL
for bad_clk in ((~os.getpid() << 3) | 3, (~threading.get_native_id() << 3) | 7, (~999999 << 3) | 6, (~999999 << 3) | 2):
    for fn in (time.clock_gettime, time.clock_getres):
        try:
            fn(bad_clk)
        except OSError as e:
            assert e.errno == errno.EINVAL, f"{fn.__name__}({bad_clk}) errno={e.errno}"
        else:
            raise AssertionError(f"{fn.__name__}({bad_clk}) did not fail")

# Invalid getrusage(who=-2) still fails with EINVAL
try:
    resource.getrusage(-2)
except ValueError:
    pass
except OSError as e:
    assert e.errno == errno.EINVAL
else:
    raise AssertionError("getrusage(-2) did not fail")
print("ok")
`,
    );
    assert.equal(out, 'ok\n');
    assert.deepEqual(problems(t), []);
  });
});
