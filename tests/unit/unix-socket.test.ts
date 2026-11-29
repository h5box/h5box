// UNIX-domain stream sockets of the kernel (src/kernel/net/socket.ts) at the edges a host's service meets
// (net/unix-host.ts, the session bus): a send that waits when its connection ends, and a reader that looks for more.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSocketPair, NetStack, type NetHost, type Socket } from '../../src/kernel/net/socket.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';

const host: NetHost = { sigpipe: () => {}, listening: () => {}, bindUnixPath: () => {}, lookupUnixPath: () => null };
const pair = (): [Socket, Socket] => {
  const [a, b] = createSocketPair(new NetStack(host), A.AF_UNIX, A.SOCK_STREAM, 0);
  return [a.ref(), b.ref()];
};

/** `a`'s receive buffer at `b` full (without waiting), then a send of more that waits: its outcome, or 'waits' after 200 ms. */
async function waitingSend(a: Socket): Promise<{ end: () => Promise<number | string> }> {
  while ((await a.send(null, new Uint8Array(64 << 10), A.MSG_DONTWAIT | A.MSG_NOSIGNAL, null).catch(() => 0)) > 0);
  const p = a.send(null, new Uint8Array(1 << 20), A.MSG_NOSIGNAL, null).then(
    (n) => n,
    (err: unknown) => (err instanceof KError ? `E${err.errno === E.PIPE ? 'PIPE' : err.errno}` : String(err)),
  );
  return { end: () => Promise.race([p, new Promise<string>((r) => setTimeout(() => r('waits'), 200))]) };
}

describe('a UNIX-domain stream socket: a send that waits when its connection ends (as Linux)', () => {
  it('the peer closes: EPIPE', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a);
    b.closeFromHost();
    assert.equal(await s.end(), 'EPIPE');
    a.closeFromHost();
  });

  it('its own socket is closed (the host ends the connection): EPIPE at once, the peer still reads what was queued', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a);
    a.closeFromHost();
    assert.equal(await s.end(), 'EPIPE');
    assert.equal((await b.recv(null, 1 << 20, A.MSG_DONTWAIT)).data.byteLength, 256 << 10);
    b.closeFromHost();
  });

  it('its own sending side shut down: EPIPE', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a);
    a.shutdown(A.SHUT_WR);
    assert.equal(await s.end(), 'EPIPE');
    a.closeFromHost();
    b.closeFromHost();
  });
});

describe('a UNIX-domain stream socket: whether its reader looked for more since the last byte sent', () => {
  it('a read that finds nothing, a poll without input: yes; a byte sent since: no', async () => {
    const [a, b] = pair();
    assert.equal(b.lookedSinceSent, false);
    await a.send(null, new Uint8Array(3), 0, null);
    await b.recv(null, 2, A.MSG_DONTWAIT);
    assert.equal(b.lookedSinceSent, false, 'a byte not read');
    await b.recv(null, 10, A.MSG_DONTWAIT);
    assert.equal(b.lookedSinceSent, false, 'read, but not looked for more');
    await assert.rejects(b.recv(null, 10, A.MSG_DONTWAIT), { errno: E.AGAIN });
    assert.equal(b.lookedSinceSent, true);
    await a.send(null, new Uint8Array(1), 0, null);
    assert.equal(b.lookedSinceSent, false);
    assert.equal(b.poll() & A.POLLIN, A.POLLIN);
    assert.equal(b.lookedSinceSent, false, 'a poll that finds input');
    await b.recv(null, 10, 0);
    assert.equal(b.poll() & A.POLLIN, 0);
    assert.equal(b.lookedSinceSent, true, 'a poll without input');
    a.closeFromHost();
    b.closeFromHost();
  });
});
