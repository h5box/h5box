// dgram in the experimental Node.js runtime (src/nodejs/bindings/udp.ts over
// the kernel's UDP, src/kernel/net/socket.ts and udp.ts): dgram-cases.cjs
// runs in native Node and in the box and must print the same; multicast,
// broadcast and IPv6, which depend on the host's interfaces, are checked in
// the box alone, against what Linux does on one host; a C program's view of
// the same options (setsockopt with ip_mreq) goes through the WALI layer.
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';
const CASES = join(import.meta.dirname, 'dgram-cases.cjs');

describe('Node.js runtime: dgram', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  const node = async (script: string): Promise<string> => {
    t.kernel.writeFile('/tmp/dgram.cjs', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/dgram.cjs'], { cwd: '/tmp' });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };

  it('does what native Node does: unicast, several buffers, empty datagrams, connected sockets, errors and options', async () => {
    const native = execFileSync(process.execPath, [CASES], { encoding: 'utf8', timeout: 60_000 });
    const box = await node(readFileSync(CASES, 'utf8'));
    assert.deepEqual(box.split('\n'), native.split('\n'));
  });

  it('multicast reaches the box\'s sockets in the group (with loopback on), broadcast needs SO_BROADCAST, IPv6 on loopback', async () => {
    const out = await node(`
      const dgram = require('dgram'); const { once } = require('events');
      const outcome = (f) => { try { const r = f(); return r === undefined ? 'ok' : r; } catch (e) { return e.code; } };
      const bound = async (opts, ...args) => { const s = dgram.createSocket(opts); s.bind(...args); await once(s, 'listening'); return s; };
      const collect = (s, into) => s.on('message', (m, r) => into.push(String(m) + ' from ' + r.address));
      const settle = () => new Promise((resolve) => setTimeout(resolve, 150));
      (async () => {
        const out = {};
        const group = '239.1.2.3';
        const a = await bound({ type: 'udp4', reuseAddr: true }, 0);
        const port = a.address().port;
        const b = await bound({ type: 'udp4', reuseAddr: true }, port);
        const outsider = await bound({ type: 'udp4', reuseAddr: true }, port);
        const got = { a: [], b: [], outsider: [] };
        collect(a, got.a); collect(b, got.b); collect(outsider, got.outsider);
        out.join = [outcome(() => a.addMembership(group)), outcome(() => b.addMembership(group, '127.0.0.1')), outcome(() => a.addMembership(group)), outcome(() => a.addMembership(group, '192.168.99.1'))];
        const sender = await bound('udp4', 0);
        sender.send('to the group', port, group);
        await settle();
        sender.setMulticastLoopback(false);
        sender.send('not looped back', port, group);
        await settle();
        sender.setMulticastLoopback(true);
        b.dropMembership(group);
        sender.send('after b left', port, group);
        await settle();
        out.multicast = JSON.parse(JSON.stringify(got));
        // Source-specific: only from the chosen source.
        const ssm = await bound('udp4', 0);
        const heard = []; collect(ssm, heard);
        out.ssm = outcome(() => ssm.addSourceSpecificMembership('10.0.2.15', '232.1.1.1'));
        sender.send('from the source', ssm.address().port, '232.1.1.1');
        const other = await bound('udp4', 0, '127.0.0.1');
        other.send('from elsewhere', ssm.address().port, '232.1.1.1');
        await settle();
        out.heard = heard;
        // Broadcast.
        const bc = []; collect(outsider, bc);
        out.noFlag = await new Promise((resolve) => sender.send('x', port, '255.255.255.255', (err) => resolve(err && err.code)));
        sender.setBroadcast(true);
        got.a.length = got.b.length = got.outsider.length = 0;
        sender.send('broadcast', port, '255.255.255.255');
        await settle();
        out.broadcast = [got.a.length, got.b.length, got.outsider.length];
        // IPv6 on loopback.
        const six = await bound('udp6', 0, '::1');
        const six2 = await bound('udp6', 0);
        const m6 = once(six2, 'message');
        six.send('over IPv6', six2.address().port, '::1');
        const [msg, rinfo] = await m6;
        out.udp6 = [six.address().address, six2.address().address, String(msg), rinfo.address, rinfo.family];
        out.outside = await new Promise((resolve) => sender.send('x', 53, '8.8.8.8', (err) => resolve(err && err.code)));
        for (const s of [a, b, outsider, sender, ssm, other, six, six2]) s.close();
        console.log(JSON.stringify(out));
      })();`);
    const res = JSON.parse(out);
    assert.deepEqual(res.join, ['ok', 'ok', 'EADDRINUSE', 'ENODEV']);
    // Multicast comes from the box's address; the socket that left and the one never in the group hear nothing.
    assert.deepEqual(res.multicast, {
      a: ['to the group from 10.0.2.15', 'after b left from 10.0.2.15'],
      b: ['to the group from 10.0.2.15'],
      outsider: [],
    });
    assert.deepEqual([res.ssm, res.heard], ['ok', ['from the source from 10.0.2.15']]);
    assert.equal(res.noFlag, 'EACCES');
    assert.deepEqual(res.broadcast, [1, 1, 1]);
    assert.deepEqual(res.udp6, ['::1', '::', 'over IPv6', '::1', 'IPv6']);
    // Without a network backend, nothing outside the box is reachable over UDP.
    assert.equal(res.outside, 'ENETUNREACH');
  });

  it('rejects already-watched fds with EEXIST, auto-binds TCP.listen, reports queued UDP send info, and exposes UV_UNKNOWN', async () => {
    const out = await node(`
      const dgram = require('dgram');
      const { getSystemErrorName } = require('util');
      const { execFileSync } = require('child_process');
      (async () => {
        const out = {};
        // 1. bind({ fd }) on an already-listening UDP socket -> EEXIST; unbound TCP.listen() -> valid fd rejected as TCP.
        const r1 = execFileSync(process.execPath, ['--expose-internals', '-e', \`
          const dgram = require('dgram');
          const { kStateSymbol } = require('internal/dgram');
          const { internalBinding } = require('internal/test/binding');
          const { TCP, constants } = internalBinding('tcp_wrap');
          const { UV_UNKNOWN } = internalBinding('uv');
          const out = { unknown: UV_UNKNOWN, unknownName: getSystemErrorName(UV_UNKNOWN) };
          function getSystemErrorName(c) { return require('util').getSystemErrorName(c); }
          const tcp = new TCP(constants.SOCKET);
          out.tcpListen = tcp.listen();
          out.tcpFdValid = tcp.fd >= 0;
          const s2 = dgram.createSocket('udp4');
          try { s2.bind({ fd: tcp.fd }); } catch (e) { out.tcpErr = e.code; }
          tcp.close();
          const s1 = dgram.createSocket('udp4');
          s1.bind(0, () => {
            const dup = dgram.createSocket('udp4');
            try { dup.bind({ fd: s1[kStateSymbol].handle.fd }); } catch (e) { out.dupErr = e.code; }
            s1.close(() => console.log(JSON.stringify(out)));
          });
        \`], { encoding: 'utf8' });
        out.fdCheck = JSON.parse(r1);
        // 2. --test-udp-no-try-send queues sends and reports queue size & count, then delivers.
        const r2 = execFileSync(process.execPath, ['--test-udp-no-try-send', '-e', \`
          const dgram = require('dgram');
          const srv = dgram.createSocket('udp4');
          const cli = dgram.createSocket('udp4');
          const got = [];
          srv.on('message', (m) => {
            got.push(String(m));
            if (got.length === 2) {
              cli.close();
              srv.close();
              console.log(JSON.stringify({ queued, got }));
            }
          });
          let queued;
          srv.bind(0, () => {
            cli.connect(srv.address().port, () => {
              cli.send('hello');
              cli.send('world');
              queued = [cli.getSendQueueSize(), cli.getSendQueueCount()];
            });
          });
        \`], { encoding: 'utf8' });
        out.queueCheck = JSON.parse(r2);
        console.log(JSON.stringify(out));
      })();`);
    const res = JSON.parse(out);
    assert.deepEqual(res.fdCheck, {
      unknown: -4094,
      unknownName: 'UNKNOWN',
      tcpListen: 0,
      tcpFdValid: true,
      tcpErr: 'ERR_INVALID_FD_TYPE',
      dupErr: 'EEXIST',
    });
    assert.deepEqual(res.queueCheck, {
      queued: [10, 2],
      got: ['hello', 'world'],
    });
  });
});
