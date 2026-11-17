// Outbound UDP in the browser: as 40-outbound.mjs does for TCP, the page
// boots a second box connected to a Wisp gateway started here, now with UDP
// allowed to the port of a UDP echo server on this machine (10.0.2.2 in the
// box). tests/programs/outnet.c checks the datagrams and measures a round
// trip and the datagrams per second; then a gateway with UDP off (its
// default) refuses them with EPERM.

import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export default async function ({ page, step, assert, root, url, requested }) {
  const { startGateway } = await import(pathToFileURL(path.join(root, 'gateway/server.ts')).href);
  const { PortSet } = await import(pathToFileURL(path.join(root, 'src/node/netpolicy.ts')).href);
  const { buildResponse, parseQuery } = await import(pathToFileURL(path.join(root, 'src/kernel/net/dns.ts')).href);
  const echo = dgram.createSocket('udp4');
  let received = 0;
  echo.on('message', (msg, r) => {
    received++;
    echo.send(msg, r.port, r.address);
  });
  // A DNS server: udp.example has an A and an AAAA record. It answers 100 ms late, as one far away does:
  // the answers then come while the program waits for them.
  const dns = dgram.createSocket('udp4');
  dns.on('message', (msg, r) => {
    const q = parseQuery(msg);
    if (!q) return;
    const data = { 1: Uint8Array.of(192, 0, 2, 77), 28: Uint8Array.of(0x20, 1, 0xd, 0xb8, ...Array(11).fill(0), 77) }[q.type];
    const known = q.name === 'udp.example';
    const answer = buildResponse(q, known ? 0 : 3, known && data ? [{ type: q.type, data }] : [], 512);
    setTimeout(() => dns.send(answer, r.port, r.address), 100);
  });
  for (const s of [echo, dns]) await new Promise((resolve) => s.bind(0, '127.0.0.1', resolve));
  const port = echo.address().port;
  const seen = requested.length;
  let gateway = null;
  // Boots window.udpbox on `gateway`; runs a program there and returns its exit code and output.
  const bootBox = (wisp) =>
    page.evaluate(async (wisp) => {
      window.udpbox = await window.boot({ rootfs: new URL('rootfs.h5img', location.href).href, network: { wisp } });
    }, wisp);
  const stopBox = () =>
    page.evaluate(async () => {
      await window.udpbox?.shutdown();
      delete window.udpbox;
    });
  const run = (cmd, args) =>
    page.evaluate(
      async ([cmd, args]) => {
        let out = '';
        const code = await window.udpbox.run(cmd, args, {
          cwd: '/root',
          onStdout: (d) => (out += new TextDecoder().decode(d)),
          onStderr: (d) => (out += new TextDecoder().decode(d)),
        });
        return { code, out };
      },
      [cmd, args],
    );
  const start = (opts) =>
    startGateway({ port: 0, token: randomBytes(12).toString('hex'), origins: [new URL(url).origin], allowPrivate: true, ...opts });
  try {
    await step('outbound UDP: datagrams to this machine through a Wisp gateway with UDP allowed', async () => {
      // The rate limit is not what this measures.
      gateway = await start({ udpPorts: new PortSet(`${port},${dns.address().port}`), udpPacketsPerSec: 100000, udpBytesPerSec: 1e9 });
      await bootBox(gateway.url);
      if (await page.evaluate(() => window.udpbox.exists('/usr/bin/busybox'))) {
        // Two queries at once on one socket (A and AAAA), as BusyBox sends them; the first while the
        // WebSocket to the gateway opens.
        for (let i = 0; i < 3; i++) {
          const ns = await run('/usr/bin/busybox', ['nslookup', 'udp.example', `10.0.2.2:${dns.address().port}`]);
          assert.equal(ns.code, 0, ns.out);
          assert.match(ns.out, /Address: 192\.0\.2\.77\n/, ns.out);
          assert.match(ns.out, /Address: 2001:db8::4d\n/, ns.out);
        }
      }
      assert.deepEqual(await run('/opt/tests/outnet', ['udp', '10.0.2.2', String(port)]), { code: 0, out: 'udp ok\n' });
      const bench = await run('/opt/tests/outnet', ['udpbench', '10.0.2.2', String(port), '200']);
      assert.equal(bench.code, 0, bench.out);
      console.log(`    ${bench.out.trim()}`);
      await stopBox();
      await gateway.close();
      gateway = null;
    });
    await step('outbound UDP: a gateway with UDP off refuses datagrams (EPERM)', async () => {
      // What the step before left behind if it failed: a process runs one gateway configuration at a time.
      await stopBox();
      await gateway?.close();
      gateway = await start({});
      await bootBox(gateway.url);
      const before = received;
      assert.deepEqual(await run('/opt/tests/outnet', ['udpexpect', '10.0.2.2', String(port), '1']), { code: 0, out: 'udpexpect ok\n' });
      assert.equal(received, before);
    });
  } finally {
    // The box first: its kernel closes the WebSocket before the gateway goes.
    await stopBox();
    await gateway?.close();
    echo.close();
    dns.close();
    // The runner later checks one worker-script download per page load: the
    // second box's own downloads are not those.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
