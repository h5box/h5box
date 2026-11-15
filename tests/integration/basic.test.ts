import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

describe('running a program', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it('passes arguments and environment, and captures stdout/stderr', async () => {
    const r = await t.exec(['hello', 'one', 'two words'], { env: { GREETING: 'ni hao' } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^hello from linuxkit\n/);
    assert.match(r.stdout, /argc=3\n/);
    assert.match(r.stdout, /argv\[0\]=hello\n/);
    assert.match(r.stdout, /argv\[2\]=two words\n/);
    assert.match(r.stdout, /HOME=\/root\n/);
    assert.match(r.stdout, /GREETING=ni hao\n/);
    assert.match(r.stdout, /pid>1=1 ppid=1\n/);
    assert.equal(r.stderr, 'this goes to stderr\n');
  });

  it('reports the exit status', async () => {
    const r = await t.exec(['hello', 'fail']);
    assert.equal(r.code, 3);
    assert.equal(r.signal, null);
  });

  it('fails cleanly for a missing executable', async () => {
    await assert.rejects(() => t.exec(['/bin/does-not-exist']), /ENOENT/);
  });
});
