// Node.js url binding compatibility tests (src/nodejs/bindings/url.ts, isInsideNodeModules).
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: url', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/tmp/url-test');
  });
  after(() => t.stop());

  const run = async (script: string, file = '/tmp/url-test/case.js') => {
    t.kernel.mkdirp(file.slice(0, file.lastIndexOf('/')) || '/');
    t.kernel.writeFile(file, script, 0o644);
    return t.exec(['/usr/bin/node', file], { cwd: '/tmp/url-test' });
  };

  it('validates Windows UNC hostnames and percent-encodes POSIX/Windows file paths in pathToFileURL', async () => {
    const r = await run(`
      const assert = require('node:assert/strict');
      const { pathToFileURL } = require('node:url');

      // Forbidden UNC hostname characters throw ERR_INVALID_URL
      for (const bad of [
        '\\\\\\\\exa mple\\\\share\\\\file.txt',
        '\\\\\\\\host@name\\\\share\\\\file.txt',
        '\\\\\\\\host:name\\\\share\\\\file.txt',
        '\\\\\\\\host[name\\\\share\\\\file.txt',
        '\\\\\\\\host]name\\\\share\\\\file.txt',
      ]) {
        assert.throws(() => pathToFileURL(bad, { windows: true }), { code: 'ERR_INVALID_URL' });
      }

      // Hostname state terminators (#, ?, /) and ignored code points (\\t, \\r, \\n)
      assert.equal(pathToFileURL('\\\\\\\\host#name\\\\share\\\\file.txt', { windows: true }).href, 'file://host/share/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\host?name\\\\share\\\\file.txt', { windows: true }).href, 'file://host/share/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\host/name\\\\share\\\\file.txt', { windows: true }).href, 'file://host/share/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\host\\nname\\\\share\\\\file.txt', { windows: true }).href, 'file://hostname/share/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\host\\rname\\\\share\\\\file.txt', { windows: true }).href, 'file://hostname/share/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\host\\tname\\\\share\\\\file.txt', { windows: true }).href, 'file://hostname/share/file.txt');

      // Windows drive, extended local, UNC, and extended UNC paths
      assert.equal(pathToFileURL('C:\\\\dir\\\\foo bar', { windows: true }).href, 'file:///C:/dir/foo%20bar');
      assert.equal(pathToFileURL('\\\\\\\\?\\\\C:\\\\path\\\\to\\\\file.txt', { windows: true }).href, 'file:///C:/path/to/file.txt');
      assert.equal(pathToFileURL('\\\\\\\\nas\\\\My Docs\\\\File.doc', { windows: true }).href, 'file://nas/My%20Docs/File.doc');
      assert.equal(pathToFileURL('\\\\\\\\?\\\\UNC\\\\server\\\\share\\\\f.txt', { windows: true }).href, 'file://server/share/f.txt');

      // POSIX unsafe characters and non-BMP UTF-8
      assert.equal(
        pathToFileURL('/foo\\r\\n\\t<>"#%{}|^[\\\\~]\`?bar', { windows: false }).href,
        'file:///foo%0D%0A%09%3C%3E%22%23%25%7B%7D%7C%5E%5B%5C%7E%5D%60%3Fbar',
      );
      assert.equal(pathToFileURL('/🚀', { windows: false }).href, 'file:///%F0%9F%9A%80');
    `);
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stderr}`);
  });

  it('suppresses DEP0169 url.parse/url.resolve deprecation warnings inside node_modules', async () => {
    const app = await run(`
      const url = require('node:url');
      url.parse('http://example.com/a');
    `, '/tmp/url-test/app.js');
    assert.equal(app.code, 0, app.stderr);
    assert.match(app.stderr, /DEP0169/);

    const dep = await run(`
      const url = require('node:url');
      url.resolve('http://example.com/a', 'b');
      url.parse('http://example.com/a');
    `, '/tmp/url-test/node_modules/pkg/index.js');
    assert.equal(dep.code, 0, dep.stderr);
    assert.doesNotMatch(dep.stderr, /DEP0169/);
  });
});
