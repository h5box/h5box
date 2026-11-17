// HTTP/2 in the browser: as in 40-outbound.mjs, the page boots a second box
// connected to a Wisp gateway started here, and curl and git in it run the
// cases of tests/integration/h2-cases.ts against Node's own http2 servers on
// this machine (in front of the fixture's git http-backend, which runs in a
// box of its own, outsideServers), as tests/integration/outnet-h2.test.ts
// does under Node. Then the timings of h2Bench, for the log. Skipped without
// curl, git and BusyBox in demo/apps, or when that curl has no HTTP/2.

import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_LAYOUT } from '../../integration/git-cases.ts';
import { CURL_H2_CASES, GIT_H2_CASES, H2_CA, H2_CA_PEM, h2Bench, h2Vars, startH2Servers } from '../../integration/h2-cases.ts';
import { httpAppsReady, outsideServers } from '../../integration/http-box.ts';
import { GIT_HTTP_LAYOUT, NET_DIR, netSetup, netVars } from '../../integration/http-cases.ts';

export default async function ({ page, step, assert, capture, root, url, requested, browserName }) {
  if (!httpAppsReady(true) || !/^Features:.* HTTP2\b/m.test((await capture('/usr/bin/curl', ['-V'])).out)) return;
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const servers = await outsideServers({ git: true });
  const h2 = await startH2Servers({ upstream: servers.target.http.replace('10.0.2.2', '127.0.0.1') });
  const gateway = await startGateway({
    port: 0,
    token: randomBytes(12).toString('hex'),
    origins: [new URL(url).origin],
    allowPrivate: true,
    lookup: servers.resolve,
  });
  const seen = requested.length;
  // A shell script in the second box (window.outbox), after the cases' variables.
  const sh = (script) =>
    page.evaluate(
      async (script) => {
        let out = '';
        const code = await window.outbox.run('/bin/sh', ['-c', script], {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      `set -e\n${netVars(servers.target)}${h2Vars(h2)}${script}`,
    );
  const cases = async (list) => {
    for (const c of list) {
      const r = await sh(c.script);
      assert.equal(r.code, 0, `${c.name}\n${r.out}`);
      assert.equal(r.out, c.expected, c.name);
    }
  };
  try {
    await step('HTTP/2: curl in a box through a Wisp gateway (the integration cases)', async () => {
      await page.evaluate(async (wisp) => {
        window.outbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { wisp } });
      }, gateway.url);
      await page.evaluate(
        async (files) => {
          for (const [file, text] of files) await window.outbox.writeFile(file, text);
        },
        [
          [`${NET_DIR}/ca.crt`, servers.target.ca],
          [H2_CA, H2_CA_PEM],
        ],
      );
      const setup = await sh(GIT_LAYOUT + GIT_HTTP_LAYOUT + netSetup(servers.target, { git: true }));
      assert.equal(setup.code, 0, setup.out);
      await cases(CURL_H2_CASES);
    });
    await step('HTTP/2: git clone, push and fetch through a Wisp gateway', () => cases(GIT_H2_CASES));
    await step('HTTP/2: timings of 20 small requests and 32 MiB downloads, against HTTP/1.1', async () => {
      const line = await h2Bench(async (script) => {
        const r = await sh(script);
        assert.equal(r.code, 0, r.out);
      });
      console.log(`     ${browserName}: ${line}`);
    });
  } finally {
    await page.evaluate(async () => {
      await window.outbox?.shutdown();
      delete window.outbox;
    });
    await gateway.close();
    await h2.close();
    await servers.stop();
    // As in 40-outbound.mjs: the second box's worker script is not one of the page's own loads.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
