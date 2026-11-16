// git over http:// and https:// (tools/toolchain/build-git.sh: git and
// git-remote-http, with libcurl and Mbed TLS) against servers in the box:
// BusyBox httpd runs git http-backend as a CGI script and serves the dumb
// protocol's files, tlsproxy puts TLS in front of it. The programs are
// optional third-party files in demo/apps; the suite skips itself without
// them. The cases live in http-cases.ts, which the browser test runs as well;
// H5BOX_NET_* point them at servers outside the box (the box then gets this
// machine's network), and outnet-http.test.ts runs them through both network
// backends.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { GIT_HTTP_CASES, netTarget } from './http-cases.ts';
import { OUTSIDE, httpAppsReady, httpBox, type HttpBox } from './http-box.ts';

describe('git over HTTP and HTTPS (built with tools/toolchain/build-git.sh)', { skip: !httpAppsReady(true) }, () => {
  const target = netTarget(process.env, (path) => readFileSync(path, 'utf8'));
  let box: HttpBox;

  before(async () => {
    box = await httpBox(target, { git: true, kernel: target.local ? {} : OUTSIDE });
  });
  after(() => box?.stop());

  for (const c of GIT_HTTP_CASES) {
    it(c.name, async () => {
      assert.equal(await box.sh(c.script), c.expected);
    });
  }

  it('no process faulted or called an unimplemented system call', () => {
    assert.deepEqual(box.problems(), []);
  });
});
