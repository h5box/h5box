// git over http:// and https:// (tools/toolchain/build-git.sh: git and
// git-remote-http, with libcurl and Mbed TLS) against servers in the box:
// BusyBox httpd runs git http-backend as a CGI script and serves the dumb
// protocol's files, tlsproxy puts TLS in front of it. The programs are
// optional third-party files in demo/apps; the suite skips itself without
// them. The cases live in http-cases.ts, which the browser test runs as well;
// H5BOX_NET_* point them at servers outside the box.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { installFile, run } from '../../src/node/index.ts';
import { GIT_LAYOUT } from './git-cases.ts';
import { GIT_HTTP_CASES, GIT_HTTP_LAYOUT, NET_DIR, NET_TEARDOWN, netSetup, netTarget, netVars } from './http-cases.ts';
import { APPS_DIR, boot, hasApp, type TestKernel } from './helpers.ts';

const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin', TERM: 'xterm-256color' };
const CA_BUNDLE = join(APPS_DIR, 'ca-certificates.crt');
const ready =
  ['git', 'git-remote-http', 'curl', 'tlsproxy', 'busybox'].every((app) => hasApp(app)) && existsSync(CA_BUNDLE);

describe('git over HTTP and HTTPS (built with tools/toolchain/build-git.sh)', { skip: !ready }, () => {
  const target = netTarget(process.env, (path) => readFileSync(path, 'utf8'));
  let t: TestKernel;

  /** Runs a BusyBox shell script (with set -e) and returns its output; fails on a non-zero exit or any stderr. */
  async function sh(script: string, timeoutMs = 180000): Promise<string> {
    const r = await run(t.kernel, {
      path: '/usr/bin/busybox',
      argv: ['sh', '-c', `set -e\n${netVars(target)}${script}`],
      env: ENV,
      cwd: '/root',
      timeoutMs,
    });
    assert.equal(r.code, 0, `exit ${r.code}, signal ${r.signal}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    assert.equal(r.stderr, '', `unexpected output on stderr\n--- stdout\n${r.stdout}`);
    return r.stdout;
  }

  before(async () => {
    t = boot();
    installFile(t.kernel, CA_BUNDLE, '/etc/ssl/certs/ca-certificates.crt', 0o644);
    installFile(t.kernel, new URL('./http-fixture.sh', import.meta.url).pathname, `${NET_DIR}/http-fixture.sh`, 0o644);
    if (target.ca !== null) t.kernel.writeFile(`${NET_DIR}/ca.crt`, target.ca);
    // BusyBox is the system shell (git and httpd run scripts with /bin/sh).
    await sh(`mkdir -p /usr/local/bin && busybox --install -s /usr/local/bin
      ln -sf /usr/bin/busybox /bin/sh
      ${GIT_LAYOUT}
      ${GIT_HTTP_LAYOUT}
      ${netSetup(target, { git: true })}`);
  });
  after(async () => {
    if (t) {
      await sh(NET_TEARDOWN).catch(() => {});
      t.stop();
    }
  });

  for (const c of GIT_HTTP_CASES) {
    it(c.name, async () => {
      assert.equal(await sh(c.script), c.expected);
    });
  }

  it('no process faulted or called an unimplemented system call', () => {
    const problems = t.logs.filter((l) => /fatal:|unimplemented import (?!wali\.SYS_sendfile )/.test(l));
    assert.deepEqual(problems, []);
  });
});
