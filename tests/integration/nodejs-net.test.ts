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
});
