// curl and git reach HTTP and HTTPS servers outside their box through its
// outbound network: once with the direct backend, once through the Wisp
// gateway of gateway/. The cases are those of http-cases.ts; their servers
// run in a second box whose ports are published on this machine's loopback
// (outsideServers), so the client box talks to them over real TCP: names
// through the box's DNS server, TLS handshakes by Mbed TLS end to end, 16 MiB
// transfers in both directions, git's smart and dumb protocols. The programs
// are optional third-party files in demo/apps; the suite skips itself
// without them. tests/e2e/steps/40-outbound.mjs does the same in Chromium.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { startGateway } from '../../gateway/server.ts';
import { DirectBackend, WispBackend, type NetBackend } from '../../src/node/index.ts';
import { CURL_CASES, GIT_HTTP_CASES } from './http-cases.ts';
import { httpAppsReady, httpBox, outsideServers, type HttpBox, type OutsideServers } from './http-box.ts';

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

describe('curl and git reach servers outside the box', { skip: !httpAppsReady(true) }, () => {
  let servers: OutsideServers;
  before(async () => {
    servers = await outsideServers({ git: true });
  });
  after(() => servers?.stop());

  for (const [kind, makeNetwork] of KINDS) {
    describe(kind, () => {
      let net: Network;
      let box: HttpBox;
      before(async () => {
        net = await makeNetwork(servers);
        box = await httpBox(servers.target, { git: true, kernel: { network: net.backend } });
      });
      after(async () => {
        await box?.stop();
        await net?.close();
      });

      for (const c of [...CURL_CASES, ...GIT_HTTP_CASES]) {
        it(c.name, async () => {
          assert.equal(await box.sh(c.script), c.expected);
        });
      }

      it('no process faulted or called an unimplemented system call', () => {
        assert.deepEqual(box.problems(), []);
      });
    });
  }
});
