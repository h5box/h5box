// Outbound networking in the browser: the page boots a second box connected
// to a Wisp gateway started here, and programs in it reach servers on this
// machine (10.0.2.2 in the box is the gateway host's loopback) and names
// through the box's DNS server. The download makes the box read late, so
// that (in Chromium, with WebSocketStream) the client stops reading for a while.
// With curl and git in demo/apps, the box then runs the cases of
// tests/integration/http-cases.ts against their servers outside the box
// (outsideServers), as tests/integration/outnet-http.test.ts does under Node.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { GIT_LAYOUT } from '../../integration/git-cases.ts';
import { httpAppsReady, outsideServers } from '../../integration/http-box.ts';
import { CURL_CASES, GIT_HTTP_CASES, GIT_HTTP_LAYOUT, NET_DIR, netSetup, netVars } from '../../integration/http-cases.ts';

const DOWNLOAD = 8 * 1024 * 1024;

export default async function ({ page, step, assert, root, url, requested }) {
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const web = http.createServer((req, res) => res.end(`hello ${req.url}\n`));
  // Sends DOWNLOAD bytes of the pattern tests/programs/outnet.c checks.
  const bulk = net.createServer((s) => {
    const data = Buffer.alloc(DOWNLOAD);
    for (let i = 0; i < DOWNLOAD; i++) data[i] = (i * 7 + Math.floor(i / 1024)) & 0xff;
    s.on('error', () => {});
    s.end(data);
  });
  for (const s of [web, bulk]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const servers = httpAppsReady(true) ? await outsideServers({ git: true }) : null;
  const gateway = await startGateway({
    port: 0,
    token: randomBytes(12).toString('hex'),
    origins: [new URL(url).origin],
    allowPrivate: true,
    lookup: async (name) => {
      if (name === 'web.test') return '127.0.0.1';
      if (servers) return servers.resolve(name);
      throw new Error(`${name}: not found`);
    },
  });
  const seen = requested.length;
  // Runs a program in the second box (window.outbox) and returns its exit code and output.
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.outbox.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  try {
    await step('outbound network: a second box reaches this machine through a Wisp gateway', async () => {
      await page.evaluate(async (wisp) => {
        window.outbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { wisp } });
      }, gateway.url);
      assert.equal((await run('/bin/cat', ['/etc/resolv.conf'])).out, 'nameserver 10.0.2.3\n');
      const curl = await run('/bin/toolbox', ['curl', `http://10.0.2.2:${web.address().port}/from-the-box`]);
      assert.equal(curl.code, 0, curl.out);
      assert.match(curl.out, /hello \/from-the-box\n/);
      assert.deepEqual(await run('/opt/tests/outnet', ['dns', 'web.test', 'standin']), { code: 0, out: 'dns ok\n' });
      assert.deepEqual(
        await run('/opt/tests/outnet', ['download', '10.0.2.2', String(bulk.address().port), String(DOWNLOAD), '1000']),
        { code: 0, out: 'download ok\n' },
      );
      if (await page.evaluate(() => window.outbox.exists('/usr/bin/busybox'))) {
        const wget = await run('/usr/bin/busybox', ['wget', '-q', '-O', '-', `http://web.test:${web.address().port}/by-name`]);
        assert.deepEqual(wget, { code: 0, out: 'hello /by-name\n' });
      }
    });
    if (servers) {
      // The box as the image makes it: BusyBox is /bin/sh, git and the CA bundle are installed.
      const sh = (script) => run('/bin/sh', ['-c', `set -e\n${netVars(servers.target)}${script}`]);
      await step('outbound network: curl and git over HTTPS through Wisp (16 MiB down/up, clone/push/fetch)', async () => {
        await page.evaluate(([file, text]) => window.outbox.writeFile(file, text), [`${NET_DIR}/ca.crt`, servers.target.ca]);
        // Seed $T/hs that the HTTPS git fetch case fetches into; full matrices run in outnet-http.test.ts.
        const setup = await sh(`${GIT_LAYOUT}${GIT_HTTP_LAYOUT}${netSetup(servers.target, { git: true })}\ngit clone -q "$HTTP/cgi-bin/git/repo.git" "$T/hs"`);
        assert.equal(setup.code, 0, setup.out);
        const curlCases = CURL_CASES.filter((c) => c.browserOutbound);
        const gitCases = GIT_HTTP_CASES.filter((c) => c.browserOutbound);
        assert.ok(curlCases.length > 0, 'no CURL_CASES marked for outbound browser');
        assert.ok(gitCases.length > 0, 'no GIT_HTTP_CASES marked for outbound browser');
        for (const c of [...curlCases, ...gitCases]) {
          const r = await sh(c.script);
          assert.equal(r.code, 0, `${c.name}\n${r.out}`);
          assert.equal(r.out, c.expected, c.name);
        }
      });
    }
  } finally {
    await page.evaluate(async () => {
      await window.outbox?.shutdown();
      delete window.outbox;
    });
    await gateway.close();
    await servers?.stop();
    for (const s of [web, bulk]) await new Promise((resolve) => s.close(resolve));
    // The runner later checks one worker-script download per page load: the
    // second box's own download is not one of those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
