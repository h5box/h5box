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
});
