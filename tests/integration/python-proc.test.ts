// Regression tests for kernel gaps found while running CPython's process test
// modules (test_subprocess, test_signal, test_threading, test_multiprocessing_*,
// test_concurrent_futures, test_pty).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { APPS_DIR, bootRootfs, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'xterm-256color' };
const ready = hasApp('python3') && hasApp('busybox') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

async function py(t: TestKernel, code: string, timeoutMs = 60000): Promise<string> {
  const r = await run(t.kernel, { path: '/usr/bin/python3', argv: ['python3', '-c', code], env: ENV, cwd: '/tmp', timeoutMs });
  assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  assert.equal(r.stderr, '', `unexpected stderr\n--- stdout\n${r.stdout}`);
  return r.stdout;
}

const problems = (t: TestKernel): string[] => t.logs.filter((l) => /fatal:|unimplemented import /.test(l));

describe('python proc compatibility', { skip: !ready }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs();
  });
  after(() => t?.stop());

  it('ITIMER_VIRTUAL and ITIMER_PROF deliver SIGVTALRM/SIGPROF on CPU time, reset on fork, survive exec', async () => {
    const out = await py(
      t,
      `
import errno, os, signal, sys, time

# Invalid which -> EINVAL on both setitimer and getitimer
for bad in (-1, 3):
    for fn in (lambda w: signal.getitimer(w), lambda w: signal.setitimer(w, 0)):
        try:
            fn(bad)
        except OSError as e:
            assert e.errno == errno.EINVAL, (bad, e.errno)
        else:
            raise AssertionError(f"expected EINVAL for which={bad}")

# Disarm with value=0 preserves interval as Linux does, and returns previous state
signal.setitimer(signal.ITIMER_VIRTUAL, 1.0, 0.5)
cur = signal.getitimer(signal.ITIMER_VIRTUAL)
assert cur[0] > 0.5 and abs(cur[1] - 0.5) < 1e-3, cur
old = signal.setitimer(signal.ITIMER_VIRTUAL, 0.0, 0.5)
assert old[0] > 0.5 and abs(old[1] - 0.5) < 1e-3, old
assert signal.getitimer(signal.ITIMER_VIRTUAL) == (0.0, 0.5)
signal.setitimer(signal.ITIMER_VIRTUAL, 0.0, 0.0)
assert signal.getitimer(signal.ITIMER_VIRTUAL) == (0.0, 0.0)

# Sleeping must not fire ITIMER_VIRTUAL or ITIMER_PROF
slept_fired = []
signal.signal(signal.SIGVTALRM, lambda s, f: slept_fired.append("vt"))
signal.signal(signal.SIGPROF, lambda s, f: slept_fired.append("prof"))
signal.setitimer(signal.ITIMER_VIRTUAL, 0.05)
signal.setitimer(signal.ITIMER_PROF, 0.05)
time.sleep(0.15)
assert slept_fired == [], slept_fired
signal.setitimer(signal.ITIMER_VIRTUAL, 0)
signal.setitimer(signal.ITIMER_PROF, 0)

# Periodic ITIMER_VIRTUAL fires repeatedly until disarmed
vt_count = 0
def on_vt(signum, frame):
    global vt_count
    assert signum == signal.SIGVTALRM
    vt_count += 1
    if vt_count == 3:
        signal.setitimer(signal.ITIMER_VIRTUAL, 0)

signal.signal(signal.SIGVTALRM, on_vt)
signal.setitimer(signal.ITIMER_VIRTUAL, 0.001, 0.001)
deadline = time.monotonic() + 10.0
while signal.getitimer(signal.ITIMER_VIRTUAL) != (0.0, 0.0):
    _ = sum(i * i for i in range(50000))
    assert time.monotonic() < deadline, f"ITIMER_VIRTUAL stuck, count={vt_count}"
assert vt_count == 3, vt_count

# ITIMER_PROF fires on CPU work and disarms cleanly
prof_fired = False
def on_prof(signum, frame):
    global prof_fired
    assert signum == signal.SIGPROF
    prof_fired = True
    signal.setitimer(signal.ITIMER_PROF, 0)

signal.signal(signal.SIGPROF, on_prof)
signal.setitimer(signal.ITIMER_PROF, 0.05, 0.05)
deadline = time.monotonic() + 10.0
while signal.getitimer(signal.ITIMER_PROF) != (0.0, 0.0):
    _ = sum(i * i for i in range(50000))
    assert time.monotonic() < deadline, "ITIMER_PROF stuck"
assert prof_fired

# fork resets itimers in child
signal.setitimer(signal.ITIMER_VIRTUAL, 5.0, 1.0)
signal.setitimer(signal.ITIMER_PROF, 5.0, 2.0)
rfd, wfd = os.pipe()
pid = os.fork()
if pid == 0:
    os.close(rfd)
    got = (signal.getitimer(signal.ITIMER_VIRTUAL), signal.getitimer(signal.ITIMER_PROF))
    os.write(wfd, repr(got).encode())
    os.close(wfd)
    os._exit(0)
os.close(wfd)
data = os.read(rfd, 256).decode()
os.close(rfd)
_, st = os.waitpid(pid, 0)
assert os.WIFEXITED(st) and os.WEXITSTATUS(st) == 0
assert data == "((0.0, 0.0), (0.0, 0.0))", data
signal.setitimer(signal.ITIMER_VIRTUAL, 0)
signal.setitimer(signal.ITIMER_PROF, 0)

# execve preserves armed itimers
rfd, wfd = os.pipe()
pid = os.fork()
if pid == 0:
    os.close(rfd)
    os.dup2(wfd, 1)
    os.close(wfd)
    signal.setitimer(signal.ITIMER_VIRTUAL, 10.0, 2.0)
    signal.setitimer(signal.ITIMER_PROF, 10.0, 3.0)
    os.execv(sys.executable, [sys.executable, "-c",
        "import signal; print(signal.getitimer(signal.ITIMER_VIRTUAL)[0] > 0, signal.getitimer(signal.ITIMER_VIRTUAL)[1], signal.getitimer(signal.ITIMER_PROF)[0] > 0, signal.getitimer(signal.ITIMER_PROF)[1])"])
os.close(wfd)
out = os.read(rfd, 256).decode().strip()
os.close(rfd)
_, st = os.waitpid(pid, 0)
assert os.WIFEXITED(st) and os.WEXITSTATUS(st) == 0
assert out == "True 2.0 True 3.0", out

# Default action for SIGVTALRM terminates the process
pid = os.fork()
if pid == 0:
    signal.signal(signal.SIGVTALRM, signal.SIG_DFL)
    signal.setitimer(signal.ITIMER_VIRTUAL, 0.02)
    while True:
        _ = sum(i * i for i in range(20000))
_, st = os.waitpid(pid, 0)
assert os.WIFSIGNALED(st) and os.WTERMSIG(st) == signal.SIGVTALRM, st

print("ok")
`,
    );
    assert.equal(out, 'ok\n');
    assert.deepEqual(problems(t), []);
  });
});
