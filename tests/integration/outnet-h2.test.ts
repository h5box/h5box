// curl and git in a box speak HTTP/2 to servers outside it (h2-cases.ts:
// Node's own http2, in front of the fixture's git http-backend), once with the
// direct backend and once through the Wisp gateway of gateway/. Skips itself
// without curl, git and BusyBox in demo/apps, or when that curl was built
// without nghttp2 (`curl -V` lists no HTTP2). tests/e2e/steps/43-curl-h2.mjs
// does the same in the browser.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startGateway } from '../../gateway/server.ts';
import { DirectBackend, WispBackend, type NetBackend } from '../../src/node/index.ts';
import { CURL_H2_CASES, GIT_H2_CASES, H2_CA, H2_CA_PEM, h2Bench, h2Vars, startH2Servers, type H2Servers } from './h2-cases.ts';
import { httpAppsReady, httpBox, outsideServers, type HttpBox, type OutsideServers } from './http-box.ts';
import { boot } from './helpers.ts';

/** Whether demo/apps' curl has HTTP/2, by its own account. */
async function curlHasHttp2(): Promise<boolean> {
  if (!httpAppsReady(true)) return false;
  const t = boot();
  try {
    return /^Features:.* HTTP2\b/m.test((await t.exec(['/usr/bin/curl', '-V'])).stdout);
  } finally {
    t.stop();
  }
}

interface Network {
  backend: NetBackend;
  close(): Promise<void>;
}

const KINDS: [string, (servers: OutsideServers) => Promise<Network>][] = [
  [
    'with the direct backend',
    async (servers) => ({
      backend: new DirectBackend({
        allowPrivate: true,
        lookup: async (name) => [{ address: await servers.resolve(name), family: 4 }],
      }),
      close: async () => {},
    }),
  ],
  [
    'through the Wisp gateway',
    async (servers) => {
      const gw = await startGateway({ port: 0, token: 'test-token', allowPrivate: true, lookup: servers.resolve });
      return { backend: new WispBackend({ url: gw.url }), close: () => gw.close() };
    },
  ],
];

describe('curl and git speak HTTP/2 to servers outside the box', { skip: !(await curlHasHttp2()) }, () => {
  let servers: OutsideServers;
  let h2: H2Servers;
  before(async () => {
    servers = await outsideServers({ git: true });
    h2 = await startH2Servers({ upstream: servers.target.http.replace('10.0.2.2', '127.0.0.1') });
  });
  after(async () => {
    await h2?.close();
    await servers?.stop();
  });

  for (const [kind, makeNetwork] of KINDS) {
    describe(kind, () => {
      let net: Network;
      let box: HttpBox;
      before(async () => {
        net = await makeNetwork(servers);
        box = await httpBox(servers.target, { git: true, kernel: { network: net.backend } });
        box.t.kernel.writeFile(H2_CA, H2_CA_PEM);
      });
      after(async () => {
        await box?.stop();
        await net?.close();
      });

      for (const c of [...CURL_H2_CASES, ...GIT_H2_CASES]) {
        it(c.name, async () => {
          assert.equal(await box.sh(h2Vars(h2) + c.script), c.expected);
        });
      }

      it('numbers: 20 small requests, 32 MiB downloads (HTTP/2 against HTTP/1.1)', async (t) => {
        t.diagnostic(await h2Bench((script) => box.sh(h2Vars(h2) + script)));
      });

      it('no process faulted or called an unimplemented system call', () => {
        assert.deepEqual(box.problems(), []);
      });
    });
  }
});
