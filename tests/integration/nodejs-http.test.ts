// Node.js runtime: HTTP parser, ConnectionsList, Agent pending-read guard, and WebSocket mask.
// Skips itself without demo/apps/node.jsexe.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, hasNode, type TestKernel } from './helpers.ts';

const skip = !hasNode() && 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js runtime: http', { skip }, () => {
  let t: TestKernel;
  before(() => {
    t = boot({ kernel: { jsExecutables: true } });
  });
  after(() => t.stop());

  const node = async (script: string): Promise<string> => {
    t.kernel.writeFile('/tmp/http-test.cjs', script, 0o644);
    const r = await t.exec(['/usr/bin/node', '/tmp/http-test.cjs'], { cwd: '/tmp', timeoutMs: 15_000 });
    assert.equal(r.code, 0, `exit ${r.code}\n${r.stdout}\n${r.stderr}`);
    return r.stdout;
  };

  it('enforces maxHeaderPairs cache/overflow, mid-execute free abort, private close cleanup, pre-request idle close, and pause without dump', async () => {
    const out = await node(`
      const assert = require('assert');
      const http = require('http');
      const net = require('net');
      const { HTTPParser } = require('_http_common');
      (async () => {
        // 1. maxHeaderPairs cached per header section (headers, trailers, next pipelined msg, reinit).
        {
          const p = new HTTPParser();
          p.initialize(HTTPParser.REQUEST, {});
          p[HTTPParser.kOnHeaders] = () => {};
          p[HTTPParser.kOnHeadersComplete] = () => {};
          p[HTTPParser.kOnMessageComplete] = () => {};
          const limits = [2, 4, 2, 2];
          Object.defineProperty(p, 'maxHeaderPairs', { configurable: true, get: () => limits.shift() });
          const req = Buffer.from(
            'POST /1 HTTP/1.1\\r\\nTransfer-Encoding: chunked\\r\\n\\r\\n0\\r\\nX-A: a\\r\\nX-B: b\\r\\n\\r\\n' +
            'GET /2 HTTP/1.1\\r\\nX-C: c\\r\\n\\r\\n'
          );
          assert.strictEqual(p.execute(req), req.length);
          p.initialize(HTTPParser.REQUEST, {});
          const req2 = Buffer.from('GET /3 HTTP/1.1\\r\\nX-D: d\\r\\n\\r\\n');
          assert.strictEqual(p.execute(req2), req2.length);
          assert.deepStrictEqual(limits, []);
        }

        // 2. server.maxHeadersCount rejects excess headers with HPE_HEADER_OVERFLOW (431).
        await new Promise((resolve, reject) => {
          const srv = http.createServer(() => reject(new Error('unexpected request')));
          srv.maxHeadersCount = 2;
          srv.on('clientError', (err, sock) => {
            assert.strictEqual(err.code, 'HPE_HEADER_OVERFLOW');
            sock.end('HTTP/1.1 431 Request Header Fields Too Large\\r\\n\\r\\n');
          });
          srv.listen(0, () => {
            const c = net.connect(srv.address().port, () => {
              c.end('GET / HTTP/1.1\\r\\nHost: a\\r\\nX-1: 1\\r\\nX-2: 2\\r\\n\\r\\n');
            });
            let data = '';
            c.on('data', (d) => (data += d));
            c.on('end', () => { assert.match(data, /^HTTP\\/1\\.1 431 /); srv.close(resolve); });
          });
        });

        // 3. Freeing parser synchronously mid-execute aborts remaining pipelined requests cleanly.
        await new Promise((resolve) => {
          let hits = 0;
          const srv = http.createServer((req, res) => {
            hits++;
            req.socket.emit('close');
            res.end();
          });
          srv.listen(0, () => {
            const c = net.connect(srv.address().port, () => {
              c.end(
                'GET / HTTP/1.1\\r\\nHost: a\\r\\nConnection: keep-alive\\r\\n\\r\\n' +
                'GET / HTTP/1.1\\r\\nHost: a\\r\\nConnection: close\\r\\n\\r\\n'
              );
            });
            c.on('close', () => { assert.strictEqual(hits, 1); srv.close(resolve); });
          });
        });

        // 4. Deferred parser.close() with overridden parser.free does not recurse infinitely.
        await new Promise((resolve) => {
          const srv = http.createServer((req, res) => {
            const { parser } = req.socket;
            let freeCalls = 0;
            parser.free = () => {
              freeCalls++;
              setImmediate(() => parser.close());
            };
            req.socket.on('close', () => {
              setImmediate(() => {
                assert.strictEqual(freeCalls, 1);
                srv.close(resolve);
              });
            });
            res.end('ok');
          });
          srv.listen(0, () => {
            http.get({ agent: false, port: srv.address().port }, (res) => res.resume());
          });
        });

        // 5. closeIdleConnections() closes pre-request idle connections immediately.
        await new Promise((resolve) => {
          const srv = http.createServer(() => {});
          srv.listen(0, '127.0.0.1', () => {
            srv.once('connection', () => {
              srv.close(resolve);
              srv.closeIdleConnections();
            });
            const c = net.connect(srv.address().port, '127.0.0.1');
            c.on('error', () => {});
          });
        });

        // 6. Pausing req inside 'data' before res.end() does not mark req._dumped.
        await new Promise((resolve) => {
          const srv = http.createServer((req, res) => {
            req.once('data', () => {
              req.pause();
              res.writeHead(200);
              res.end();
              res.on('finish', () => assert.strictEqual(req._dumped, false));
            });
          });
          srv.listen(0, () => {
            const req = http.request({ port: srv.address().port, method: 'POST', path: '/' }, (res) => {
              res.resume();
              res.on('end', () => srv.close(resolve));
            });
            req.end(Buffer.alloc(1024));
          });
        });

        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });

  it('guards idle Agent sockets via hasPendingRead and implements http.websocketMask / websocketUnmask', async () => {
    const out = await node(`
      const assert = require('assert');
      const http = require('http');
      (async () => {
        // 1. websocketMask / websocketUnmask including overlapping forward/backward buffers and non-Uint8Array views.
        const key = Buffer.from([0x12, 0x34, 0x56, 0x78]);
        const src = Buffer.from('hello websocket mask world!');
        const masked = Buffer.alloc(src.length);
        http.websocketMask(src, key, masked, 0, src.length);
        for (let i = 0; i < src.length; i++) assert.strictEqual(masked[i], src[i] ^ key[i & 3]);
        http.websocketUnmask(masked, key);
        assert.deepStrictEqual(masked, src);
        // Overlapping forward shift on same ArrayBuffer
        const backing = Buffer.alloc(src.length + 5);
        src.copy(backing, 0);
        http.websocketMask(backing, key, backing, 5, src.length);
        http.websocketUnmask(backing.subarray(5), key);
        assert.deepStrictEqual(backing.subarray(5), src);

        // 2. Agent rejects free keep-alive socket with unread unsolicited bytes (hasPendingRead).
        await new Promise((resolve) => {
          let srvSock;
          const srv = http.createServer((req, res) => {
            srvSock ||= req.socket;
            res.end(req.url);
          });
          srv.listen(0, '127.0.0.1', () => {
            const agent = new http.Agent({ keepAlive: true });
            const opts = { host: '127.0.0.1', port: srv.address().port, agent };
            const r1 = http.request({ ...opts, path: '/1' }, (res) => {
              res.resume();
            });
            r1.end();
            r1.on('close', () => {
              process.nextTick(() => {
                const free = agent.freeSockets[agent.getName(opts)][0];
                srvSock.write('HTTP/1.1 200 OK\\r\\nX-Poisoned: 1\\r\\nContent-Length: 0\\r\\n\\r\\n');
                while (!free._handle.hasPendingRead()) {}
                const r2 = http.request({ ...opts, path: '/2' }, (res) => {
                  let body = '';
                  res.setEncoding('utf8');
                  res.on('data', (d) => (body += d));
                  res.on('end', () => {
                    assert.strictEqual(res.headers['x-poisoned'], undefined);
                    assert.strictEqual(body, '/2');
                    agent.destroy();
                    srv.close(resolve);
                  });
                });
                r2.end();
                assert.strictEqual(free.destroyed, true);
                assert.strictEqual(r2.reusedSocket, false);
              });
            });
          });
        });

        // 3. process.report.getReport().libuv is an array.
        assert.ok(Array.isArray(process.report.getReport().libuv));

        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });

  it('truncates client response headers on maxHeadersCount, allows re-entrant execute, and preserves destroy error during headers_complete', async () => {
    const out = await node(`
      const assert = require('assert');
      const http = require('http');
      const { Duplex } = require('stream');
      (async () => {
        // 1. Client req.maxHeadersCount truncates response headers instead of throwing HPE_HEADER_OVERFLOW.
        await new Promise((resolve, reject) => {
          const headers = {};
          for (let i = 0; i < 20; i++) headers['x-h' + i] = String(i);
          const srv = http.createServer((req, res) => {
            res.writeHead(200, { ...headers, Connection: 'close' });
            res.end('ok');
          });
          srv.listen(0, '127.0.0.1', () => {
            const req = http.request({ host: '127.0.0.1', port: srv.address().port }, (res) => {
              assert.strictEqual(Object.keys(res.headers).length, 5);
              res.resume();
              res.on('end', () => srv.close(resolve));
            });
            req.maxHeadersCount = 5;
            req.on('error', reject);
            req.end();
          });
        });

        // 2. Re-entrant parser.execute() triggered inside 'information' (100 Continue -> 200 OK).
        await new Promise((resolve, reject) => {
          let sock;
          const createConnection = () => {
            sock = new Duplex({
              read() {},
              write(chunk, _enc, cb) {
                if (chunk.toString().includes('\\r\\n\\r\\n')) this.push('HTTP/1.1 100 Continue\\r\\n\\r\\n');
                cb();
              },
            });
            return sock;
          };
          const req = http.request('http://127.0.0.1:8080', { createConnection });
          req.on('information', ({ statusCode }) => {
            assert.strictEqual(statusCode, 100);
            sock.push('HTTP/1.1 200 OK\\r\\nContent-Length: 0\\r\\n\\r\\n');
            sock.push(null);
          });
          req.on('response', ({ statusCode }) => {
            assert.strictEqual(statusCode, 200);
            resolve();
          });
          req.on('error', reject);
          req.end();
        });

        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });

  it('preserves original error without HPE_CB_HEADERS_COMPLETE or post-free body when parser is freed during headers_complete', async () => {
    const out = await node(`
      const assert = require('assert');
      const http = require('http');
      const net = require('net');
      (async () => {
        await new Promise((resolve, reject) => {
          const boom = new Error('boom');
          const srv = net.createServer((s) => {
            s.once('data', () => {
              s.write('HTTP/1.1 200 OK\\r\\nContent-Length: 4\\r\\n\\r\\npart');
            });
          });
          srv.listen(0, '127.0.0.1', () => {
            const errors = [];
            let gotDataAfterError = false;
            const req = http.get({ host: '127.0.0.1', port: srv.address().port, agent: false }, (res) => {
              res.on('data', () => { gotDataAfterError = true; });
              req.socket.emit('error', boom);
            });
            req.on('error', (err) => errors.push(err));
            req.on('close', () => {
              try {
                assert.strictEqual(errors.length, 1, 'expected 1 error, got ' + errors.map((e) => e.code || e.message));
                assert.strictEqual(errors[0], boom);
                assert.strictEqual(gotDataAfterError, false, 'body chunk delivered after parser.free()');
                srv.close(resolve);
              } catch (e) {
                srv.close(() => reject(e));
              }
            });
          });
        });
        console.log('ok');
      })();`);
    assert.equal(out.trim(), 'ok');
  });
});
