// What dgram does, printed as JSON lines: the same script runs in native
// Node and in the box (tests/integration/nodejs-dgram.test.ts), and the two
// outputs must be the same. Only what a single Linux host shows the same way
// anywhere is here (unicast on loopback, errors, options); multicast,
// broadcast and IPv6, which depend on the host's interfaces, are checked in
// the box alone.
'use strict';
const dgram = require('dgram');
const { once } = require('events');

const out = [];
const log = (...a) => out.push(a);
const outcome = (f) => {
  try {
    const r = f();
    return r === undefined ? 'ok' : r;
  } catch (e) {
    return [e.code, e.message];
  }
};
const bound = async (type, ...args) => {
  const s = dgram.createSocket(type);
  s.bind(...args);
  await once(s, 'listening');
  return s;
};
const message = (s) => new Promise((resolve) => s.once('message', (msg, rinfo) => resolve([msg, rinfo])));

(async () => {
  const a = await bound('udp4', 0, '127.0.0.1');
  const b = await bound('udp4', 0);
  log('addresses', a.address().address, a.address().family, b.address().address, Number.isInteger(b.address().port));

  // A datagram, several buffers as one, an empty one; the send callback gets the length.
  let got = message(b);
  const sent = await new Promise((resolve) => a.send('hello', b.address().port, '127.0.0.1', (err, n) => resolve([err, n])));
  let [msg, rinfo] = await got;
  log('send', sent, String(msg), rinfo.address, rinfo.family, rinfo.port === a.address().port, rinfo.size);
  got = message(b);
  a.send([Buffer.from('one '), 'two ', new Uint8Array([51])], b.address().port, '127.0.0.1');
  log('list', String((await got)[0]));
  got = message(b);
  a.send(Buffer.alloc(0), b.address().port, '127.0.0.1');
  [msg, rinfo] = await got;
  log('empty', msg.length, rinfo.size);
  // Offset and length; then a burst, which arrives in order.
  got = message(b);
  a.send(Buffer.from('xxpartxx'), 2, 4, b.address().port, '127.0.0.1');
  log('slice', String((await got)[0]));
  const burst = [];
  const all = new Promise((resolve) => {
    const on = (m) => {
      burst.push(String(m));
      if (burst.length === 20) {
        b.off('message', on);
        resolve();
      }
    };
    b.on('message', on);
  });
  for (let i = 0; i < 20; i++) a.send(`d${i}`, b.address().port, '127.0.0.1');
  await all;
  log('burst', burst.join(','));

  // Too large for UDP over IPv4.
  log('too big', await new Promise((resolve) => a.send(Buffer.alloc(65508), b.address().port, '127.0.0.1', (err) => resolve(err && [err.code, err.message.replace(/:\d+$/, ':port')]))));
  log('largest', await new Promise((resolve) => {
    b.once('message', (m) => resolve(m.length));
    a.send(Buffer.alloc(65507), b.address().port, '127.0.0.1');
  }));

  // Connected: no address on send; datagrams from others are not heard.
  const c = dgram.createSocket('udp4');
  c.connect(b.address().port, '127.0.0.1');
  await once(c, 'connect');
  log('connected', c.remoteAddress().address, c.remoteAddress().port === b.address().port, outcome(() => c.connect(1, '127.0.0.1')));
  log('send to', outcome(() => c.send(Buffer.from('x'), 0, 1, 1, '127.0.0.1')));
  got = message(b);
  c.send('from c');
  [msg, rinfo] = await got;
  log('connected send', String(msg), rinfo.address);
  const heard = [];
  c.on('message', (m) => heard.push(String(m)));
  a.send('from a, not heard', c.address().port, '127.0.0.1');
  b.send('from b', c.address().port, '127.0.0.1');
  await new Promise((resolve) => setTimeout(resolve, 200));
  log('filter', heard);
  c.disconnect();
  log('disconnected', outcome(() => c.remoteAddress()), outcome(() => c.disconnect()));
  c.close();

  // Options.
  log('ttl', outcome(() => a.setTTL(64)), outcome(() => a.setTTL(0)), outcome(() => a.setTTL(256)), outcome(() => a.setTTL('x')));
  log('multicast ttl', outcome(() => a.setMulticastTTL(0)), outcome(() => a.setMulticastTTL(1000)));
  log('loopback', outcome(() => a.setMulticastLoopback(false)), outcome(() => a.setMulticastLoopback(true)));
  log('broadcast flag', outcome(() => a.setBroadcast(true)), outcome(() => a.setBroadcast(false)));
  log('interface', outcome(() => a.setMulticastInterface('224.0.0.2')), outcome(() => a.setMulticastInterface('not an address')));
  log('membership', outcome(() => a.addMembership('256.256.256.256')), outcome(() => a.addMembership('127.0.0.1')), outcome(() => a.dropMembership('224.0.0.114')));
  log('source membership', outcome(() => a.addSourceSpecificMembership('224.0.0.114', '0')), outcome(() => a.dropSourceSpecificMembership('10.0.0.1', '224.0.0.114')));
  a.setRecvBufferSize(10000);
  a.setSendBufferSize(20000);
  log('buffers', a.getRecvBufferSize(), a.getSendBufferSize());

  // Ports: in use, shared with reuseAddr, implicit bind on send.
  log('in use', await new Promise((resolve) => {
    const d = dgram.createSocket('udp4');
    d.on('error', (e) => resolve([e.code, e.syscall])).bind(b.address().port);
  }));
  const r1 = await bound({ type: 'udp4', reuseAddr: true }, 0);
  const r2 = await bound({ type: 'udp4', reuseAddr: true }, r1.address().port);
  log('reuseAddr', r2.address().port === r1.address().port);
  r1.close();
  r2.close();
  const implicit = dgram.createSocket('udp4');
  await new Promise((resolve) => implicit.send('x', b.address().port, '127.0.0.1', resolve));
  log('implicit bind', implicit.address().address, implicit.address().port > 0);
  implicit.close();

  // After close.
  await new Promise((resolve) => a.close(resolve));
  log('closed', outcome(() => a.send('x', 1, '127.0.0.1')), outcome(() => a.address()));
  b.close();

  for (const line of out) console.log(JSON.stringify(line));
})().catch((e) => {
  console.log(JSON.stringify(['failed', e.code, e.message]));
  process.exit(1);
});
