// Git built with the real C toolchain (tools/toolchain/build-git.sh), with
// BusyBox as the shell, pager and editor. Both are optional third-party
// binaries in demo/apps; the suite skips itself without them. The scenarios
// live in git-cases.ts, which the browser test runs as well.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { run } from '../../src/node/index.ts';
import { GIT_CASES, GIT_LAYOUT, GIT_PERF_STEPS } from './git-cases.ts';
import { boot, hasApp, type TestKernel } from './helpers.ts';

const ENV = {
  HOME: '/root',
  PATH: '/usr/local/bin:/usr/bin:/bin',
  TERM: 'xterm-256color',
};

describe('git (built with tools/toolchain/build-git.sh)', { skip: !(hasApp('git') && hasApp('busybox')) }, () => {
  let t: TestKernel;

  /** Runs a BusyBox shell script (with set -e) and returns its output; fails on a non-zero exit or any stderr. */
  async function sh(script: string, timeoutMs = 60000): Promise<string> {
    const r = await run(t.kernel, {
      path: '/usr/bin/busybox',
      argv: ['sh', '-c', `set -e\n${script}`],
      env: ENV,
      cwd: '/root',
      timeoutMs,
    });
    assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    // Nothing here is expected to warn: templates, hooks and the transports
    // all stay quiet when the box behaves like Linux.
    assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
    return r.stdout;
  }

  before(async () => {
    t = boot();
    // BusyBox is the system shell and provides less and vi.
    await sh(`mkdir -p /usr/local/bin && busybox --install -s /usr/local/bin
      ln -sf /usr/bin/busybox /bin/sh
      ${GIT_LAYOUT}`);
  });
  after(() => t.stop());

  for (const c of GIT_CASES) {
    it(c.name, async () => {
      assert.equal(await sh(c.script), c.expected);
    });
  }

  it('commit through an editor and log through a pager (BusyBox vi and less on a terminal)', async () => {
    await sh('git init -q /tmp/e && cd /tmp/e && echo 1 > f && git add f');
    const s = await t.session(['/usr/bin/busybox', 'sh'], { env: { ...ENV, PS1: 'box$ ' }, cwd: '/tmp/e' });
    const pause = () => new Promise((r) => setTimeout(r, 300));
    await s.waitFor(/box\$ $/);
    s.send('git commit\n');
    await s.waitFor(/Please enter the commit message/, 30000);
    s.send('iwritten in vi');
    // vi waits briefly after ESC to tell it from an escape sequence.
    await pause();
    s.send('\x1b');
    await pause();
    s.send(':wq\r');
    await s.waitFor(/\] written in vi\r?\n/, 30000);
    await s.waitFor(/box\$ $/);
    // On a terminal, git log runs less; q leaves it.
    s.send('git log --format=%s\n');
    await s.waitFor(/written in vi/, 30000);
    await pause();
    s.send('q');
    s.send('\recho "pager done $(git log -1 --format=%s)"\n');
    await s.waitFor(/pager done written in vi\r?\n/, 30000);
    s.send('exit\n');
    assert.equal(await s.exit, 0);
  });

  it('performance: 1,000 files and 50 commits', async (ctx) => {
    const timings: string[] = [];
    for (const [name, script, expected] of GIT_PERF_STEPS) {
      const t0 = performance.now();
      assert.equal(await sh(script, 600000), expected, name);
      timings.push(`${name} ${Math.round(performance.now() - t0)} ms`);
    }
    ctx.diagnostic(timings.join(', '));
  });

  it('no process faulted or called an unimplemented system call', () => {
    // BusyBox's tar and unzip try sendfile first and fall back to read/write.
    const problems = t.logs.filter((l) => /fatal:|unimplemented import (?!wali\.SYS_sendfile )/.test(l));
    assert.deepEqual(problems, []);
  });
});
