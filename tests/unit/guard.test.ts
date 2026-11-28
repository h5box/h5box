// The checks the gateway and the relay share (src/node/guard.ts): what a client is counted by.

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { Guard, clientKey } from '../../src/node/guard.ts';

describe('guard', () => {
  it('counts an IPv4 address as itself, also IPv4-mapped, and an IPv6 address by its /64', () => {
    assert.equal(clientKey('192.0.2.7'), '192.0.2.7');
    assert.equal(clientKey('::ffff:192.0.2.7'), '192.0.2.7');
    assert.equal(clientKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:db8:1:2::ffff'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:DB8:0001:0002:0:0:0:9'), '2001:db8:1:2::/64');
    assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(clientKey('::1'), '0:0:0:0::/64');
    assert.equal(clientKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
    assert.notEqual(clientKey('2001:db8:1:3::1'), clientKey('2001:db8:1:2::1'));
    assert.equal(clientKey(undefined), '?');
  });

  it('limits WebSockets per client: the addresses of one /64 are one client', () => {
    const g = new Guard({ token: 't', maxConnections: 100, maxPerClient: 2 });
    const admit = (address: string) => g.admit({ url: g.path, headers: {}, socket: { remoteAddress: address } }, new PassThrough());
    assert.deepEqual(['2001:db8::1', '2001:db8::2', '2001:db8::3', '2001:db8:0:1::1', '::ffff:192.0.2.1', '192.0.2.1', '192.0.2.1'].map(admit), [true, true, false, true, true, true, false]);
  });
});
