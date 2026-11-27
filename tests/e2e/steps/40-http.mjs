// curl, and git over HTTP, in the browser: the cases of
// tests/integration/http-cases.ts against BusyBox httpd and tlsproxy in the
// box. curl, tlsproxy, git-remote-http and the CA bundle come from demo/apps
// (tools/toolchain/build-curl.sh and build-git.sh); without them the step is
// skipped. The demo's root filesystem holds the programs but not the CA
// bundle, so the step copies that in. The servers listen on TCP ports 18080
// and 18443 (git cannot reach a server over a UNIX socket), so the demo
// previews them; tlsproxy hands such plain-HTTP previews to httpd. The step
// stops both servers at the end.
import fs from 'node:fs';
import path from 'node:path';
import { GIT_LAYOUT } from '../../integration/git-cases.ts';
import {
  CURL_CASES,
  GIT_HTTP_CASES,
  GIT_HTTP_LAYOUT,
  NET_DIR,
  NET_TEARDOWN,
  netSetup,
  netTarget,
  netVars,
} from '../../integration/http-cases.ts';

export default async function ({ page, step, assert, has, capture, root }) {
  const bundle = path.join(root, 'demo/apps/ca-certificates.crt');
  const programs = ['/usr/bin/curl', '/usr/bin/tlsproxy', '/usr/bin/busybox'];
  for (const p of programs) if (!(await has(p))) return;
  if (!fs.existsSync(bundle)) return;
  const git = (await has('/usr/bin/git')) && (await has('/usr/bin/git-remote-http'));

  const target = netTarget(process.env, (file) => fs.readFileSync(file, 'utf8'));
  // As in the Git step: BusyBox's applets first in PATH, HOME under /tmp.
  const env = `set -e\nexport HOME=/tmp/githome PATH=/tmp/bbin:$PATH\n${netVars(target)}`;
  const sh = (script) => capture('/usr/bin/busybox', ['sh', '-c', env + script]);
  const write = (file, text) => page.evaluate(([f, t]) => window.h5box.writeFile(f, t), [file, text]);

  await step(`real program: curl${git ? ' and git' : ''} over HTTPS (CA bundle, TLS 1.2/1.3, portals detach)`, async () => {
    if (!(await has('/etc/ssl/certs/ca-certificates.crt'))) {
      await write('/etc/ssl/certs/ca-certificates.crt', fs.readFileSync(bundle, 'utf8'));
    }
    await write(`${NET_DIR}/http-fixture.sh`, fs.readFileSync(path.join(root, 'tests/integration/http-fixture.sh'), 'utf8'));
    if (target.ca !== null) await write(`${NET_DIR}/ca.crt`, target.ca);
    // httpd and git run scripts with /bin/sh: BusyBox's for this step.
    const shell = (await capture('/usr/bin/busybox', ['readlink', '/bin/sh'])).out.trim();
    try {
      const setup = await sh(`mkdir -p $HOME /tmp/bbin && /usr/bin/busybox --install -s /tmp/bbin
        ln -sf /usr/bin/busybox /bin/sh
        ${git ? GIT_LAYOUT + GIT_HTTP_LAYOUT : ''}
        ${netSetup(target, { git })}`);
      assert.equal(setup.code, 0, setup.out);
      // Representative in-box HTTPS cases marked with `browser` in http-cases.ts; full matrices run in curl.test.ts and git-http.test.ts.
      const curlCases = CURL_CASES.filter((c) => c.browser);
      const gitCases = git ? GIT_HTTP_CASES.filter((c) => c.browser) : [];
      assert.ok(curlCases.length > 0, 'no CURL_CASES marked for browser');
      if (git) assert.ok(gitCases.length > 0, 'no GIT_HTTP_CASES marked for browser');
      for (const c of [...curlCases, ...gitCases]) {
        const r = await sh(c.script);
        assert.equal(r.code, 0, `${c.name}\n${r.out}`);
        assert.equal(r.out, c.expected, c.name);
      }
    } finally {
      await sh(NET_TEARDOWN);
      await capture('/usr/bin/busybox', ['ln', '-sf', shell, '/bin/sh']);
    }
    // The servers are gone, and with them their portals.
    for (const port of [18080, 18443]) {
      await page.waitForSelector(`#portals a[data-port="${port}"]`, { state: 'detached', timeout: 10000 });
    }
  });
}
