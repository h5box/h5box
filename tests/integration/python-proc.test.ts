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
signal.setitimer(signal.ITIMER_VIRTUAL, 0.1)
signal.setitimer(signal.ITIMER_PROF, 0.1)
time.sleep(0.5)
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

  it('/proc/<pid>/status reports SigPnd, ShdPnd, SigBlk, SigIgn, and SigCgt masks', async () => {
    const out = await py(
      t,
      `
import os, signal, subprocess

def masks(text):
    d = {}
    for line in text.splitlines():
        if line.startswith(("SigPnd", "ShdPnd", "SigBlk", "SigIgn", "SigCgt")):
            k, v = line.split(":", 1)
            v = v.strip()
            assert len(v) == 16, (k, v)
            d[k] = int(v, 16)
    return d

signal.signal(signal.SIGPIPE, signal.SIG_IGN)
signal.signal(signal.SIGUSR2, lambda s, f: None)
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR1})
os.kill(os.getpid(), signal.SIGUSR1)

status = open("/proc/self/status").read()
m = masks(status)
# Where Linux has them: SigQ (pending for the user / RLIMIT_SIGPENDING) between Threads and the masks.
keys = [line.split(":", 1)[0] for line in status.splitlines()]
i = keys.index("Threads")
assert keys[i:i + 7] == ["Threads", "SigQ", "SigPnd", "ShdPnd", "SigBlk", "SigIgn", "SigCgt"], keys
queued, limit = (int(x) for x in status.splitlines()[i + 1].split(":", 1)[1].strip().split("/"))
assert queued >= 1 and limit > 0, (queued, limit)
assert m["SigIgn"] & (1 << (signal.SIGPIPE - 1)), hex(m["SigIgn"])
assert m["SigCgt"] & (1 << (signal.SIGUSR2 - 1)), hex(m["SigCgt"])
assert m["SigBlk"] & (1 << (signal.SIGUSR1 - 1)), hex(m["SigBlk"])
assert m["ShdPnd"] & (1 << (signal.SIGUSR1 - 1)), hex(m["ShdPnd"])
assert m["SigPnd"] == 0, hex(m["SigPnd"])

# Thread-directed pending signal appears in SigPnd
signal.pthread_kill(signal.pthread_self() if hasattr(signal, "pthread_self") else __import__("threading").get_ident(), signal.SIGUSR1)
m2 = masks(open("/proc/self/status").read())
assert m2["SigPnd"] & (1 << (signal.SIGUSR1 - 1)), hex(m2["SigPnd"])

# /proc/self/task/<tid>/status shows that thread's own mask and pending set, /proc/self/status the main thread's
import threading
ready, done, tids = threading.Event(), threading.Event(), []
def blocker():
    signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGUSR2})
    tids.append(threading.get_native_id())
    ready.set()
    done.wait()
th = threading.Thread(target=blocker)
th.start()
ready.wait()
signal.pthread_kill(th.ident, signal.SIGUSR2)
usr2 = 1 << (signal.SIGUSR2 - 1)
mine = masks(open("/proc/self/status").read())
theirs = masks(open(f"/proc/self/task/{tids[0]}/status").read())
assert theirs["SigBlk"] & usr2 and theirs["SigPnd"] & usr2, (hex(theirs["SigBlk"]), hex(theirs["SigPnd"]))
assert not (mine["SigBlk"] & usr2) and not (mine["SigPnd"] & usr2), (hex(mine["SigBlk"]), hex(mine["SigPnd"]))
# A thread's directory has no task/ of its own, as Linux's (a walk of /proc ends)
inner = os.listdir(f"/proc/self/task/{tids[0]}")
assert "task" not in inner and "status" in inner, inner
done.set()
th.join()

# Unblock after ignoring so the queued SIGUSR1 does not kill the test
signal.signal(signal.SIGUSR1, signal.SIG_IGN)
signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGUSR1})

# Matches CPython test_subprocess.POSIXProcessTestCase.test_restore_signals
keep = masks(subprocess.check_output(["cat", "/proc/self/status"], restore_signals=False).decode())
restored = masks(subprocess.check_output(["cat", "/proc/self/status"], restore_signals=True).decode())
assert keep["SigIgn"] & (1 << (signal.SIGPIPE - 1)), hex(keep["SigIgn"])
assert not (restored["SigIgn"] & (1 << (signal.SIGPIPE - 1))), hex(restored["SigIgn"])

print("ok")
`,
    );
    assert.equal(out, 'ok\n');
    assert.deepEqual(problems(t), []);
  });
});
