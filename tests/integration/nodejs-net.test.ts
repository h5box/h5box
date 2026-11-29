// Node.js runtime: net / TCP / Pipe / event-loop timer interactions.
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: net', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  const node = async (script: string, extraArgs: string[] = []): Promise<string> => {
    t.kernel.writeFile('/tmp/net-test.cjs', script, 0o644);
    const r = await t.exec(['/usr/bin/node', ...extraArgs, '/tmp/net-test.cjs'], { cwd: '/tmp', timeoutMs: 15_000 });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };

  it('supports onread static/generator buffers, bytesWritten dispatch accounting, TOS options, and default autoselect timeout', async () => {
    const out = await node(`
      const assert = require('assert');
      const net = require('net');
      (async () => {
        // 1. Default autoSelectFamilyAttemptTimeout matches Node 26 (500 ms).
        assert.strictEqual(net.getDefaultAutoSelectFamilyAttemptTimeout(), 500);

        // 2. onread buffer pool with non-zero byteOffset and callback rotation.
        const msg = Buffer.from('hello world');
        const pool = [Buffer.alloc(2), Buffer.alloc(2), Buffer.alloc(2)];
        let idx = -1;
        let calls = 0;
        const chunks = [];
        await new Promise((resolve, reject) => {
          const srv = net.createServer((s) => { srv.close(); s.end(msg); });
          srv.listen(0, () => {
            net.connect({
              port: srv.address().port,
              onread: {
                buffer: () => { calls++; idx = (idx + 1) % pool.length; return pool[idx]; },
                callback: (nread, buf) => {
                  assert.strictEqual(buf, pool[idx]);
                  chunks.push(Buffer.from(buf.subarray(0, nread)));
                },
              },
            }).on('end', () => {
              assert.deepStrictEqual(Buffer.concat(chunks), msg);
              assert.strictEqual(calls, 7);
              resolve();
            }).on('error', reject);
          });
        });

        // 3. bytesWritten includes both synchronously written and queued bytes.
        const N = 1_000_000;
        await new Promise((resolve, reject) => {
          const srv = net.createServer((s) => {
            s.end(Buffer.alloc(N, 0x61), () => assert.strictEqual(s.bytesWritten, N));
            assert.strictEqual(s.bytesWritten, N);
          });
          srv.listen(0, () => {
            const c = net.connect(srv.address().port);
            c.resume();
            c.on('close', () => { assert.strictEqual(c.bytesRead, N); srv.close(resolve); });
            c.on('error', reject);
          });
        });

        // 4. Pre-connect and active IP_TOS get/set roundtrip.
        await new Promise((resolve, reject) => {
          const srv = net.createServer((s) => s.end());
          srv.listen(0, () => {
            const c = new net.Socket();
            c.setTypeOfService(0x10);
            c.connect(srv.address().port);
            c.on('connect', () => {
              assert.strictEqual(c.getTypeOfService() & 0xfc, 0x10);
              c.setTypeOfService(0x3c);
              assert.strictEqual(c.getTypeOfService() & 0xfc, 0x3c);
              c.end();
            });
            c.on('end', () => srv.close(resolve));
            c.on('error', reject);
          });
        });

        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });

  it('enforces Unix pipe path length, missing-parent EACCES, fchmod, async connect error formatting, and ShutdownWrap handle arg', async () => {
    const out = await node(
      `
      const assert = require('assert');
      const fs = require('fs');
      const net = require('net');
      const { internalBinding } = require('internal/test/binding');
      const { TCP, constants: TCPConstants, TCPConnectWrap } = internalBinding('tcp_wrap');
      const { ShutdownWrap } = internalBinding('stream_wrap');
      (async () => {
        // 1. Missing parent dir -> EACCES; overlong path -> EINVAL (bind & connect).
        assert.throws(() => new net.BoundSocket({ path: '/tmp/no-such-dir-xyz/a.sock' }), { code: 'EACCES', syscall: 'bind' });
        const overlong = '/tmp/' + 'x'.repeat(200) + '.sock';
        assert.throws(() => new net.BoundSocket({ path: overlong }), { code: 'EINVAL', syscall: 'bind' });
        await new Promise((resolve) => {
          net.connect(overlong).on('error', (err) => {
            assert.strictEqual(err.code, 'EINVAL');
            resolve();
          });
        });

        // 2. Async connect error to missing socket has no "- Local (undefined:undefined)".
        await new Promise((resolve) => {
          const missing = '/tmp/does-not-exist-sock-999';
          net.connect(missing).on('error', (err) => {
            assert.strictEqual(err.code, 'ENOENT');
            assert.strictEqual(err.message, 'connect ENOENT ' + missing);
            resolve();
          });
        });

        // 3. readableAll / writableAll applies Pipe.fchmod.
        const sockPath = '/tmp/fchmod-test.sock';
        try { fs.unlinkSync(sockPath); } catch {}
        await new Promise((resolve, reject) => {
          const srv = net.createServer().listen({ path: sockPath, readableAll: true, writableAll: true }, () => {
            const mode = fs.statSync(sockPath).mode;
            assert.notStrictEqual(mode & fs.constants.S_IROTH, 0);
            assert.notStrictEqual(mode & fs.constants.S_IWOTH, 0);
            srv.close(resolve);
          }).on('error', reject);
        });

        // 4. ShutdownWrap.oncomplete receives (status, handle).
        await new Promise((resolve, reject) => {
          const srv = net.createServer((s) => { s.resume(); s.on('end', () => { s.destroy(); srv.close(resolve); }); });
          srv.listen(0, () => {
            const client = new TCP(TCPConstants.SOCKET);
            const req = new TCPConnectWrap();
            assert.strictEqual(client.connect(req, '127.0.0.1', srv.address().port), 0);
            req.oncomplete = (status, h) => {
              assert.strictEqual(status, 0);
              assert.strictEqual(h, client);
              const sreq = new ShutdownWrap();
              assert.strictEqual(client.shutdown(sreq), 0);
              sreq.oncomplete = (st, handle, err) => {
                assert.strictEqual(st, 0);
                assert.strictEqual(handle, client);
                assert.strictEqual(err, undefined);
                client.close();
              };
            };
          }).on('error', reject);
        });

        console.log('ok');
      })();`,
      ['--expose-internals'],
    );
    assert.equal(out.trim(), 'ok');
  });

  it('does not clobber timers scheduled from nextTick triggered by a timer callback (throttled socket + idle timeout)', async () => {
    const out = await node(`
      const assert = require('assert');
      const net = require('net');
      const SIZE = 100_000, N = 8;
      let flushed = 0, received = 0, finalTimerRan = false;
      const buf = Buffer.alloc(SIZE, 'a');
      const srv = net.createServer((socket) => {
        socket.setTimeout(9999);
        socket.on('timeout', () => { throw new Error('unexpected socket timeout'); });
        for (let i = 0; i < N; i++) socket.write(buf, () => { if (++flushed === N) socket.setTimeout(0); });
        socket.end();
      }).listen(0, () => {
        const conn = net.connect(srv.address().port);
        conn.on('data', (chunk) => {
          received += chunk.length;
          conn.pause();
          setTimeout(() => {
            if (received === SIZE * N) finalTimerRan = true;
            conn.resume();
          }, 15);
        });
        conn.on('end', () => { srv.close(); });
      });
      process.on('exit', () => {
        assert.strictEqual(received, SIZE * N);
        assert.strictEqual(finalTimerRan, true);
        console.log('ok');
      });`);
    assert.equal(out.trim(), 'ok');
  });

  it('transfers BoundSocket, Server, and accepted Socket handles across worker threads', async () => {
    const out = await node(`
      const assert = require('assert');
      const net = require('net');
      const { Worker, parentPort, threadId, workerData } = require('worker_threads');
      if (workerData?.mode === 'bound') {
        parentPort.once('message', ({ bound, port }) => {
          assert.ok(bound instanceof net.BoundSocket);
          assert.strictEqual(bound.address().port, port);
          const srv = net.createServer((s) => s.end('bound:' + threadId));
          srv.listen(bound, () => parentPort.postMessage('ready'));
        });
        return;
      }
      if (workerData?.mode === 'server') {
        parentPort.once('message', ({ server }) => {
          assert.ok(server instanceof net.Server);
          server.on('connection', (s) => s.end('srv:' + threadId));
        });
        return;
      }
      if (workerData?.mode === 'socket') {
        parentPort.once('message', ({ socket }) => {
          assert.ok(socket instanceof net.Socket);
          socket.setEncoding('utf8');
          socket.on('data', (d) => socket.end('sock:' + d));
        });
        return;
      }
      const fetch = (port, send) => new Promise((resolve, reject) => {
        const c = net.connect(port, '127.0.0.1', () => { if (send) c.write(send); });
        c.setEncoding('utf8');
        let s = '';
        c.on('data', (d) => (s += d));
        c.on('end', () => resolve(s));
        c.on('error', reject);
      });
      (async () => {
        // 1. BoundSocket transfer
        const w1 = new Worker(__filename, { workerData: { mode: 'bound' } });
        const bound = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
        const p1 = bound.address().port;
        w1.postMessage({ bound, port: p1 }, [bound]);
        assert.throws(() => bound.address(), { code: 'ERR_SOCKET_HANDLE_ADOPTED' });
        await new Promise((r) => w1.once('message', r));
        assert.match(await fetch(p1), /^bound:\\d+$/);
        await w1.terminate();

        // 2. Listening Server transfer
        const w2 = new Worker(__filename, { workerData: { mode: 'server' } });
        const srv2 = net.createServer();
        await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
        const p2 = srv2.address().port;
        w2.postMessage({ server: srv2 }, [srv2]);
        assert.strictEqual(srv2._handle, null);
        assert.match(await fetch(p2), /^srv:\\d+$/);
        await w2.terminate();

        // 3. Accepted Socket transfer
        const w3 = new Worker(__filename, { workerData: { mode: 'socket' } });
        const srv3 = net.createServer((sock) => {
          w3.postMessage({ socket: sock }, [sock]);
          assert.strictEqual(sock._handle, null);
          assert.strictEqual(sock.destroyed, true);
          srv3.close();
        });
        await new Promise((r) => srv3.listen(0, '127.0.0.1', r));
        assert.strictEqual(await fetch(srv3.address().port, 'hi'), 'sock:hi');
        await w3.terminate();

        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });

  it('does not leak fds on unread port close, terminated worker, or failed postMessage clone (TCP & FileHandle)', async () => {
    const out = await node(`
      const assert = require('assert');
      const fs = require('fs');
      const fsp = require('fs/promises');
      const net = require('net');
      const { MessageChannel, Worker } = require('worker_threads');

      const openFds = () => fs.readdirSync('/proc/self/fd').length;
      const openTransferFds = () =>
        fs.readdirSync('/proc/self/fd').filter((f) => {
          try {
            const target = fs.readlinkSync('/proc/self/fd/' + f);
            return target.startsWith('socket:') || target === '/tmp/fd-leak-test.txt';
          } catch {
            return false;
          }
        });

      (async () => {
        fs.writeFileSync('/tmp/fd-leak-test.txt', 'hello-fh');
        // Warm up messaging so baseline fd count includes any lazy handles.
        const warm = new MessageChannel();
        warm.port1.close();
        warm.port2.close();
        await new Promise((r) => setImmediate(r));
        const base = openFds();
        assert.deepStrictEqual(openTransferFds(), []);

        // 1. Unread messages when receiving port closes (TCP BoundSocket + FileHandle).
        const mc1 = new MessageChannel();
        for (let i = 0; i < 60; i++) {
          const b = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
          mc1.port1.postMessage(b, [b]);
        }
        for (let i = 0; i < 30; i++) {
          const fh = await fsp.open('/tmp/fd-leak-test.txt', 'r');
          mc1.port1.postMessage(fh, [fh]);
        }
        mc1.port2.close();
        mc1.port1.close();
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(openFds(), base, 'unread port close leaked fds');

        // 2. Posting to an already-closed port must not leak.
        const bClosed = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
        mc1.port1.postMessage(bClosed, [bClosed]);
        assert.strictEqual(openFds(), base, 'post to closed port leaked fd');

        // 3. Worker terminated before reading queued TCP & FileHandle messages (both immediate and post-online).
        for (const waitOnline of [false, true]) {
          const w = new Worker('setInterval(() => {}, 1000);', { eval: true });
          if (waitOnline) await new Promise((r) => w.once('online', r));
          for (let i = 0; i < 40; i++) {
            const b = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
            w.postMessage(b, [b]);
          }
          for (let i = 0; i < 15; i++) {
            const fh = await fsp.open('/tmp/fd-leak-test.txt', 'r');
            w.postMessage(fh, [fh]);
          }
          const mcNested = new MessageChannel();
          for (let i = 0; i < 10; i++) {
            const b = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
            mcNested.port1.postMessage(b, [b]);
          }
          w.postMessage(mcNested.port2, [mcNested.port2]);
          mcNested.port1.close();
          await w.terminate();
          await new Promise((r) => setImmediate(r));
          assert.deepStrictEqual(openTransferFds(), [], 'terminated worker leaked fds (waitOnline=' + waitOnline + ')');
        }

        // 4. Failed postMessage clone leaves BoundSocket, Socket, and FileHandle intact and leaks 0 fds.
        const base4 = openFds();
        const mc4 = new MessageChannel();
        const b4 = new net.BoundSocket({ host: '127.0.0.1', port: 0 });
        const b4Port = b4.address().port;
        assert.throws(() => mc4.port1.postMessage([b4, () => {}], [b4]), { name: 'DataCloneError' });
        assert.strictEqual(b4.address().port, b4Port, 'BoundSocket must stay usable after failed clone');
        b4.close();

        const fh4 = await fsp.open('/tmp/fd-leak-test.txt', 'r');
        assert.throws(() => mc4.port1.postMessage([fh4, () => {}], [fh4]), { name: 'DataCloneError' });
        assert.ok(fh4.fd >= 0, 'FileHandle must stay open after failed clone');
        assert.strictEqual(await fh4.readFile('utf8'), 'hello-fh');
        await fh4.close();

        await new Promise((resolve, reject) => {
          const srv = net.createServer((sock) => {
            try {
              assert.throws(() => mc4.port1.postMessage([sock, () => {}], [sock]), { name: 'DataCloneError' });
              assert.ok(sock._handle !== null && !sock.destroyed, 'Socket must stay usable after failed clone');
              sock.end('still-alive');
            } catch (e) {
              reject(e);
            }
          });
          srv.listen(0, '127.0.0.1', () => {
            const c = net.connect(srv.address().port, '127.0.0.1');
            let data = '';
            c.setEncoding('utf8');
            c.on('data', (d) => (data += d));
            c.on('end', () => {
              assert.strictEqual(data, 'still-alive');
              srv.close(resolve);
            });
            c.on('error', reject);
          });
        });
        mc4.port1.close();
        mc4.port2.close();
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(openFds(), base4, 'failed clone test leaked fds');
        assert.deepStrictEqual(openTransferFds(), []);

        console.log('ok');
      })().catch((e) => { console.error(e); process.exit(1); });`);
    assert.equal(out.trim(), 'ok');
  });
});
