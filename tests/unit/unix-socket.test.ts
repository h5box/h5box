// UNIX-domain stream sockets of the kernel (src/kernel/net/socket.ts) at the edges a host's service meets
// (net/unix-host.ts, the session bus): a send that waits when its connection ends (TCP over loopback beside it), and a
// reader that looks for more.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSocketPair, NetStack, type NetHost, type Socket } from '../../src/kernel/net/socket.ts';
import { HostUnixConnection } from '../../src/kernel/net/unix-host.ts';
import type { Task } from '../../src/kernel/task.ts';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';

let pipes = 0;
const host: NetHost = { sigpipe: () => void pipes++, listening: () => {}, bindUnixPath: () => {}, lookupUnixPath: () => null };
const pair = (domain = A.AF_UNIX): [Socket, Socket] => {
  const [a, b] = createSocketPair(new NetStack(host), domain, A.SOCK_STREAM, 0);
  return [a.ref(), b.ref()];
};
/** A thread of the box's, for the SIGPIPE a send may raise (host.sigpipe counts them). */
const thread = { waiter: null, hasInterruptingSignal: () => false } as unknown as Task;
/** Lets every wake-up so far run its course (no timer: what is still pending after it waits for something else). */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));
/** Resolves once `cond()` holds (looked at on each turn of the event loop). */
const until = async (cond: () => boolean): Promise<void> => {
  while (!cond()) await settle();
};

/** `a`'s receive buffer at `b` full (without waiting), then a send of 1 MiB more (`flags`) that waits: its outcome once it ends. */
async function waitingSend(a: Socket, flags = A.MSG_NOSIGNAL): Promise<{ ended: () => number | string | undefined; end: Promise<number | string>; queued: number }> {
  let queued = 0;
  for (let n; (n = await a.send(null, new Uint8Array(64 << 10), A.MSG_DONTWAIT | A.MSG_NOSIGNAL, null).catch(() => 0)) > 0; ) queued += n;
  let out: number | string | undefined;
  const end = a.send(thread, new Uint8Array(1 << 20), flags, null).then(
    (n) => (out = n),
    (err: unknown) => (out = err instanceof KError ? `E${err.errno === E.PIPE ? 'PIPE' : err.errno}` : String(err)),
  );
  await settle();
  assert.equal(out, undefined, 'the send waits');
  pipes = 0;
  return { ended: () => out, end, queued };
}

describe('a stream socket: a send that waits when its connection ends (as Linux)', () => {
  it('UNIX-domain, the peer closes: EPIPE', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a);
    b.closeFromHost();
    assert.equal(await s.end, 'EPIPE');
    a.closeFromHost();
  });

  it('UNIX-domain, its own sending side shut down: EPIPE without SIGPIPE', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a, 0);
    a.shutdown(A.SHUT_WR);
    assert.equal(await s.end, 'EPIPE');
    assert.equal(pipes, 0);
    a.closeFromHost();
    b.closeFromHost();
  });

  it('TCP over loopback, its own sending side shut down: EPIPE and SIGPIPE', async () => {
    const [a, b] = pair(A.AF_INET);
    const s = await waitingSend(a, 0);
    a.shutdown(A.SHUT_WR);
    assert.equal(await s.end, 'EPIPE');
    assert.equal(pipes, 1);
    a.closeFromHost();
    b.closeFromHost();
  });

  for (const domain of [A.AF_UNIX, A.AF_INET]) {
    it(`${domain === A.AF_UNIX ? 'UNIX-domain' : 'TCP over loopback'}, another thread closes its descriptor: it still waits, and sends all once the peer reads`, async () => {
      const [a, b] = pair(domain);
      const s = await waitingSend(a, 0);
      a.unref();
      await settle();
      assert.equal(s.ended(), undefined);
      assert.equal(pipes, 0);
      let got = 0;
      while (s.ended() === undefined) {
        got += (await b.recv(null, 1 << 20, 0)).data.byteLength;
        await settle();
      }
      assert.equal(await s.end, 1 << 20);
      assert.equal(pipes, 0);
      b.closeFromHost();
    });
  }

  for (const domain of [A.AF_UNIX, A.AF_INET]) {
    it(`${domain === A.AF_UNIX ? 'UNIX-domain' : 'TCP over loopback'}, another thread closes its descriptor and the peer reads to the end: all of it before EOF, the send whole`, async () => {
      const [a, b] = pair(domain);
      const s = await waitingSend(a, 0);
      a.unref();
      let got = 0;
      for (let n; (n = (await b.recv(null, 1 << 20, 0)).data.byteLength) > 0; ) got += n;
      assert.equal(got, s.queued + (1 << 20));
      assert.equal(await s.end, 1 << 20);
      assert.equal(pipes, 0);
      b.closeFromHost();
    });
  }

  it('the host ends the connection (closeFromHost, as the session bus does): its send ends at once (EPIPE), the peer still reads what was queued', async () => {
    const [a, b] = pair();
    const s = await waitingSend(a);
    a.closeFromHost();
    assert.equal(await s.end, 'EPIPE');
    assert.equal((await b.recv(null, 1 << 20, A.MSG_DONTWAIT)).data.byteLength, 256 << 10);
    b.closeFromHost();
  });
});

describe('a UNIX-domain stream socket the host closes while the process holds its end (the session bus)', () => {
  it('lets go of its receive buffer and what it had not read; the process still reads its own, then sees the end', async () => {
    const [box, bus] = pair();
    await box.send(null, new Uint8Array(1000), 0, null);
    await bus.send(null, new Uint8Array(3000), 0, null);
    bus.closeFromHost();
    assert.equal(bus.rx.capacity, 0);
    assert.equal(bus.rx.available, 0);
    assert.equal(box.poll() & (A.POLLOUT | A.POLLHUP), A.POLLOUT | A.POLLHUP);
    await assert.rejects(box.send(null, new Uint8Array(1), A.MSG_NOSIGNAL, null), (e: KError) => e.errno === E.PIPE);
    assert.equal((await box.recv(null, 1 << 20, 0)).data.byteLength, 3000);
    assert.equal((await box.recv(null, 1 << 20, 0)).data.byteLength, 0);
    box.closeFromHost();
  });
});

describe('a host connection: idle() for a process that reads exactly what it was sent and never looks for more', () => {
  it('waits `ms` once after the read; asked again with nothing sent since, at once; after more is sent, `ms` again', async () => {
    const [box, bus] = pair();
    const conn = new HostUnixConnection(bus);
    const done = (p: Promise<void>): (() => boolean) => {
      let ended = false;
      void p.then(() => (ended = true));
      return () => ended;
    };
    await conn.send(new Uint8Array(10), []);
    await box.recv(null, 10, 0);
    const first = done(conn.idle(30));
    await settle();
    assert.equal(first(), false, 'it waits');
    await until(first);
    const again = done(conn.idle(30));
    await settle();
    assert.equal(again(), true, 'nothing sent since: (a) still holds');
    await conn.send(new Uint8Array(10), []);
    await box.recv(null, 10, 0);
    const later = done(conn.idle(30));
    await settle();
    assert.equal(later(), false, 'sent since: it waits again');
    await until(later);
    conn.close();
    box.closeFromHost();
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
