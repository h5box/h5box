// curl with Mbed TLS (tools/toolchain/build-curl.sh) against servers in the
// box: BusyBox httpd and tlsproxy with a test CA. curl, tlsproxy, BusyBox and
// the CA bundle are optional third-party files in demo/apps; the suite skips
// itself without them. The cases live in http-cases.ts, which the browser
// test runs as well; H5BOX_NET_* point them at servers outside the box (the
// box then gets this machine's network), and outnet-http.test.ts runs them
// through both network backends.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { CURL_CASES, netTarget } from './http-cases.ts';
import { OUTSIDE, httpAppsReady, httpBox, type HttpBox } from './http-box.ts';

describe('curl (built with tools/toolchain/build-curl.sh)', { skip: !httpAppsReady(false) }, () => {
  const target = netTarget(process.env, (path) => readFileSync(path, 'utf8'));
  let box: HttpBox;

  before(async () => {
    box = await httpBox(target, { git: false, kernel: target.local ? {} : OUTSIDE });
  });
  after(() => box?.stop());

  for (const c of CURL_CASES) {
    it(c.name, async () => {
      assert.equal(await box.sh(c.script), c.expected);
    });
  }

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(box.problems(), []);
  });
});
