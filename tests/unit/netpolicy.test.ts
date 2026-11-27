import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DirectBackend, PortSet } from '../../src/node/net.ts';
import { NetSet, addressAllowed, classifyAddress } from '../../src/node/netpolicy.ts';
import type { NetSink } from '../../src/kernel/net/backend.ts';

describe('destination filter', () => {
  it('classifies addresses', () => {
    const cases: [string, string][] = [
      ['93.184.215.14', 'public'],
      ['8.8.8.8', 'public'],
      ['2606:4700:4700::1111', 'public'],
      ['::ffff:8.8.8.8', 'public'],
      ['127.0.0.1', 'private'],
      ['127.255.0.9', 'private'],
      ['10.0.2.2', 'private'],
      ['172.16.5.4', 'private'],
      ['172.31.255.255', 'private'],
      ['192.168.1.1', 'private'],
      ['100.64.0.1', 'private'],
      ['169.254.169.254', 'private'], // cloud metadata
      ['198.18.0.1', 'private'],
      ['192.0.2.1', 'private'],
      ['::1', 'private'],
      ['fe80::1', 'private'],
      ['fe80::1%eth0', 'private'],
      ['fd00::1', 'private'],
      ['::ffff:127.0.0.1', 'private'], // IPv4-mapped loopback
      ['0:0:0:0:0:ffff:7f00:1', 'private'],
      ['::ffff:a9fe:a9fe', 'private'],
      ['64:ff9b::a00:1', 'private'], // NAT64 of 10.0.0.1
      ['0.0.0.0', 'forbidden'],
      ['0.1.2.3', 'forbidden'],
      ['::', 'forbidden'],
      ['::127.0.0.1', 'forbidden'], // IPv4-compatible
      ['224.0.0.1', 'forbidden'],
      ['239.255.255.250', 'forbidden'],
      ['255.255.255.255', 'forbidden'],
      ['ff02::1', 'forbidden'],
      ['::ffff:0.0.0.0', 'forbidden'],
      ['2002:7f00:1::1', 'forbidden'], // 6to4
      ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'forbidden'], // Teredo
      ['2001:4860:4860::8888', 'public'],
      ['example.com', 'invalid'],
      ['127.1', 'invalid'],
      ['', 'invalid'],
    ];
    for (const [addr, want] of cases) assert.equal(classifyAddress(addr), want, addr);
  });

  it('allows single networks of the private class without allowing the rest', () => {
    const allowNets = new NetSet('198.18.0.0/15, fd12:3456::/32');
    for (const addr of ['198.18.1.193', '198.19.255.255', '::ffff:198.18.0.1', 'fd12:3456::1', '8.8.8.8']) {
      assert.equal(addressAllowed(addr, { allowNets }), true, addr);
    }
    for (const addr of ['198.51.100.1', '127.0.0.1', '10.0.0.1', '169.254.169.254', 'fd13::1', '::1']) {
      assert.equal(addressAllowed(addr, { allowNets }), false, addr);
    }
    // A forbidden address stays forbidden even if a listed network holds it.
    assert.equal(addressAllowed('224.0.0.1', { allowNets: new NetSet('224.0.0.0/4') }), false);
    for (const bad of ['', '198.18.0.0', '198.18.0.0/33', '198.18.0.0/15/1', 'example.com/8', 'fd00::/129', '10.0.0.0/x']) {
      assert.throws(() => new NetSet(bad), bad);
    }
  });

  it('allows private destinations only when asked to, and never forbidden ones', () => {
    assert.equal(addressAllowed('8.8.8.8', {}), true);
    assert.equal(addressAllowed('127.0.0.1', {}), false);
    assert.equal(addressAllowed('127.0.0.1', { allowPrivate: true }), true);
    assert.equal(addressAllowed('224.0.0.1', { allowPrivate: true }), false);
    assert.equal(addressAllowed('0.0.0.0', { allowPrivate: true }), false);
    assert.equal(addressAllowed('localhost', { allowPrivate: true }), false);
  });

  it('parses port lists', () => {
    const p = new PortSet('80, 443,8000-8010');
    assert.deepEqual([79, 80, 443, 8000, 8005, 8010, 8011].map((n) => p.has(n)), [false, true, true, true, true, true, false]);
    for (const bad of ['', '0', '70000', '10-5', 'http', '1-']) assert.throws(() => new PortSet(bad), bad);
  });
});

describe('direct backend policy', () => {
  const sink: NetSink = { onData() {}, onEnd() {}, onWritable() {}, onClose() {} };
  const names: Record<string, string[]> = {
    'rebind.test': ['127.0.0.1'],
    'meta.test': ['169.254.169.254'],
    'private.test': ['10.0.0.1', '192.168.1.1'],
  };
  const lookup = async (name: string) => {
    if (!(name in names)) throw Object.assign(new Error('no'), { code: 'ENOTFOUND' });
    return names[name].map((address) => ({ address, family: 4 }));
  };
  const code = (p: Promise<unknown>) => p.then(() => 'ok', (err) => (err as { code: string }).code);

  it('refuses a public name that points at a private address, after resolving it', async () => {
    const b = new DirectBackend({ lookup });
    assert.equal(await code(b.connect('rebind.test', 80, sink, 1024)), 'EPERM');
    assert.equal(await code(b.connect('meta.test', 80, sink, 1024)), 'EPERM');
    assert.equal(await code(b.connect('private.test', 80, sink, 1024)), 'EPERM');
    assert.equal(await code(b.connect('127.0.0.1', 80, sink, 1024)), 'EPERM');
    assert.equal(await code(b.connect('::ffff:127.0.0.1', 80, sink, 1024)), 'EPERM');
    // A name that does not resolve is a host that cannot be reached.
    assert.equal(await code(b.connect('missing.test', 80, sink, 1024)), 'EHOSTUNREACH');
    assert.equal(await code(b.connect('bad name!', 80, sink, 1024)), 'EHOSTUNREACH');
  });

  it('refuses ports outside the allow-list', async () => {
    const b = new DirectBackend({ lookup, allowPrivate: true, ports: new PortSet('443') });
    assert.equal(await code(b.connect('127.0.0.1', 80, sink, 1024)), 'EPERM');
    assert.equal(await code(b.connect('127.0.0.1', 0, sink, 1024)), 'EPERM');
  });

  it('rotates across allowed addresses of the preferred address family', async () => {
    const multi = async () => [
      { address: '10.0.0.1', family: 4 },
      { address: '93.184.215.14', family: 4 },
      { address: '93.184.215.15', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ];
    const b = new DirectBackend({ lookup: multi });
    assert.deepEqual(
      [await b.destination('cdn.test', 443), await b.destination('cdn.test', 443), await b.destination('cdn.test', 443)],
      ['93.184.215.14', '93.184.215.15', '93.184.215.14'],
    );
  });
});
