// child_process and cluster: IPC handle passing (TCP, Pipe, UDP), SO_REUSEPORT,
// Unix socket cleanup, blocking stdio inheritance, advanced IPC host-object
// framing, and disconnect-before-exit ordering on SIGKILL.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bootRootfs, hasNode, type TestKernel } from './helpers.ts';

const skip = hasNode() ? false : 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)';

describe('Node.js child_process and cluster', { skip }, () => {
  let t: TestKernel;
  before(async () => {
    t = await bootRootfs({ kernel: { jsExecutables: true } });
    t.kernel.mkdirp('/work');
  });
  after(() => t.stop());

  const run = async (args: string[], cwd = '/work') => {
    const r = await t.exec(['/usr/bin/node', ...args], { cwd });
    assert.equal(r.code, 0, r.stderr || r.stdout);
    return r.stdout;
  };

  it('keeps ENOEXEC for a JavaScript executable of another version rather than running it with /bin/sh', async () => {
    t.kernel.writeFile('/work/old-jsexe', '//h5box:jsexe 1\nreturn 0;\n', 0o755);
    const out = await run([
      '-e',
      `const cp = require('node:child_process');
const r = cp.spawnSync('/work/old-jsexe', ['-v'], { encoding: 'utf8' });
let code;
try { cp.execFileSync('/work/old-jsexe', ['-v']); } catch (e) { code = e.code; }
console.log(r.error?.code, r.status, code);`,
    ]);
    assert.equal(out, 'ENOEXEC null ENOEXEC\n');
  });

  it('passes TCP servers, TCP sockets, and UDP sockets over child_process IPC', async () => {
    t.kernel.writeFile(
      '/work/ipc-handles.cjs',
      `const assert = require('node:assert');
const cp = require('node:child_process');
const net = require('node:net');
const dgram = require('node:dgram');

if (process.argv[2] === 'tcp-socket') {
  process.on('message', (msg, sock) => {
    if (msg === 'socket') sock.end('hello-from-child');
  });
} else if (process.argv[2] === 'tcp-server') {
  process.on('message', (msg, srv) => {
    if (msg === 'server') {
      srv.on('connection', (c) => { c.end('accepted-in-child'); srv.close(); });
      process.send('ready');
    }
  });
} else if (process.argv[2] === 'udp') {
  process.on('message', (msg, sock) => {
    if (msg === 'udp') {
      sock.once('message', (buf, rinfo) => {
        sock.send(Buffer.from('echo:' + buf.toString()), rinfo.port, rinfo.address, () => sock.close());
      });
      process.send('ready');
    }
  });
} else {
  async function testTcpSocket() {
    const child = cp.fork(__filename, ['tcp-socket']);
    const srv = net.createServer((sock) => child.send('socket', sock));
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(srv.address().port, '127.0.0.1');
      let data = '';
      c.on('data', (d) => (data += d));
      c.on('end', () => resolve(data));
      c.on('error', reject);
    });
    assert.strictEqual(got, 'hello-from-child');
    srv.close();
    child.disconnect();
    await new Promise((r) => child.once('exit', r));
  }

  async function testTcpServer() {
    const child = cp.fork(__filename, ['tcp-server']);
    const srv = net.createServer();
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const ready = new Promise((r) => child.once('message', r));
    child.send('server', srv);
    srv.close();
    await ready;
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1');
      let data = '';
      c.on('data', (d) => (data += d));
      c.on('end', () => resolve(data));
      c.on('error', reject);
    });
    assert.strictEqual(got, 'accepted-in-child');
    child.disconnect();
    await new Promise((r) => child.once('exit', r));
  }

  async function testUdpSocket() {
    const child = cp.fork(__filename, ['udp']);
    const srv = dgram.createSocket('udp4');
    await new Promise((r) => srv.bind(0, '127.0.0.1', r));
    const port = srv.address().port;
    const ready = new Promise((r) => child.once('message', r));
    child.send('udp', srv);
    srv.close();
    await ready;
    const cli = dgram.createSocket('udp4');
    const got = await new Promise((resolve, reject) => {
      cli.once('message', (buf) => resolve(buf.toString()));
      cli.once('error', reject);
      cli.send('ping', port, '127.0.0.1');
    });
    assert.strictEqual(got, 'echo:ping');
    cli.close();
    child.disconnect();
    await new Promise((r) => child.once('exit', r));
  }

  (async () => {
    await testTcpSocket();
    await testTcpServer();
    await testUdpSocket();
    console.log('ok');
  })().catch((e) => { console.error(e); process.exit(1); });
}
`,
      0o644,
    );
    assert.equal(await run(['/work/ipc-handles.cjs']), 'ok\n');
  });

  it('inherits blocking stdio pipes across chained child processes', async () => {
    const code = `
      const assert = require('node:assert');
      const { spawn } = require('node:child_process');
      const p1 = spawn('/bin/sh', ['-c', 'printf "alpha\\nbeta\\ngamma\\n"']);
      const p2 = spawn('/bin/sh', ['-c', 'grep beta'], { stdio: [p1.stdout, 'pipe', 'inherit'] });
      let out = '';
      p2.stdout.setEncoding('utf8');
      p2.stdout.on('data', (d) => (out += d));
      p2.on('close', (code) => {
        assert.strictEqual(code, 0);
        assert.strictEqual(out, 'beta\\n');
        console.log('ok');
      });
    `;
    assert.equal(await run(['-e', code]), 'ok\n');
  });

  it('validates advanced IPC serialization host-object tags', async () => {
    const code = `
      const assert = require('node:assert');
      const { internalBinding } = require('internal/test/binding');
      const { serialize, deserialize } = internalBinding('ipc_serdes');
      const buf = serialize(new Uint8Array([1, 2, 3]), Buffer);
      assert.deepStrictEqual(deserialize(buf.subarray(4)), new Uint8Array([1, 2, 3]));

      // Invalid host-object tag (99) after kHostObject ('\\\\') throws ERR_INVALID_STATE.
      const bad = new Uint8Array([0xff, 0x0f, 0x5c, 99]);
      assert.throws(() => deserialize(bad), { code: 'ERR_INVALID_STATE' });
      console.log('ok');
    `;
    assert.equal(await run(['--expose-internals', '-e', code]), 'ok\n');
  });

  it('supports cluster HTTP distribution, reusePort, Unix pipe cleanup, and SIGKILL disconnect ordering', async () => {
    t.kernel.writeFile(
      '/work/cluster-check.cjs',
      `const assert = require('node:assert');
const cluster = require('node:cluster');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

if (cluster.isWorker) {
  const mode = process.env.MODE;
  if (mode === 'http') {
    http.createServer((req, res) => res.end('w:' + cluster.worker.id)).listen(0, '127.0.0.1');
  } else if (mode === 'reuseport') {
    net.createServer((s) => s.end('rp')).listen(
      { host: '127.0.0.1', port: Number(process.env.PORT), reusePort: true },
      () => process.send('ready'),
    );
  } else if (mode === 'unix') {
    const srv = net.createServer((s) => s.end('ux')).listen(process.env.SOCK);
    process.on('message', (m) => { if (m === 'close') srv.close(() => process.exit(0)); });
  }
} else {
  async function testKillOrder() {
    const w = cluster.fork({ MODE: 'http' });
    let sawDisconnect = false;
    w.on('disconnect', () => {
      sawDisconnect = true;
      assert.strictEqual(w.exitedAfterDisconnect, false);
      assert.strictEqual(w.state, 'disconnected');
    });
    const exited = new Promise((resolve) => {
      w.once('exit', (code, signal) => {
        assert.strictEqual(code, null);
        assert.strictEqual(signal, 'SIGKILL');
        assert.strictEqual(Object.keys(cluster.workers).length, 0);
        resolve();
      });
    });
    w.once('listening', () => w.kill('SIGKILL'));
    await exited;
    assert.strictEqual(sawDisconnect, true);
  }

  async function testUnixUnlink() {
    const sock = 'cluster-rel.sock';
    const w = cluster.fork({ MODE: 'unix', SOCK: sock });
    await new Promise((r) => w.once('listening', r));
    assert.strictEqual(fs.existsSync(sock), true);
    w.send('close');
    await new Promise((r) => w.once('exit', r));
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(fs.existsSync(sock), false);
  }

  async function testReusePort() {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));
    const w1 = cluster.fork({ MODE: 'reuseport', PORT: String(port) });
    const w2 = cluster.fork({ MODE: 'reuseport', PORT: String(port) });
    await Promise.all([
      new Promise((r) => w1.once('message', r)),
      new Promise((r) => w2.once('message', r)),
    ]);
    const got = await new Promise((resolve, reject) => {
      const c = net.connect(port, '127.0.0.1');
      let data = '';
      c.on('data', (d) => (data += d));
      c.on('end', () => resolve(data));
      c.on('error', reject);
    });
    assert.strictEqual(got, 'rp');
    w1.kill('SIGKILL');
    w2.kill('SIGKILL');
    await Promise.all([
      new Promise((r) => w1.once('exit', r)),
      new Promise((r) => w2.once('exit', r)),
    ]);
  }

  (async () => {
    await testKillOrder();
    await testUnixUnlink();
    await testReusePort();
    console.log('ok');
  })().catch((e) => { console.error(e); process.exit(1); });
}
`,
      0o644,
    );
    assert.equal(await run(['/work/cluster-check.cjs']), 'ok\n');
  });

  it('closes and untracks received IPC handle when handle.open() fails', async () => {
    t.kernel.writeFile(
      '/work/ipc-open-fail.cjs',
      `
const assert = require('node:assert');
const { fork } = require('node:child_process');
const net = require('node:net');

if (process.argv[2] === 'child') {
  const { internalBinding } = require('internal/test/binding');
  const { TCP } = internalBinding('tcp_wrap');
  let failCount = 0;
  TCP.prototype.open = function() {
    failCount++;
    return -22;
  };
  let beforeHandles = 0;
  process.on('message', (msg) => {
    if (msg !== 'check') return;
    assert.ok(failCount >= 1, 'expected wrapReceivedFd open() failure');
    setImmediate(() => {
      const resources = process.getActiveResourcesInfo();
      assert.strictEqual(resources.includes('TCPSocketWrap'), false, 'leaked TCPSocketWrap: ' + JSON.stringify(resources));
      assert.strictEqual(resources.some((r) => r.includes('TCP')), false, 'leaked TCP resource: ' + JSON.stringify(resources));
      assert.strictEqual(process._getActiveHandles().length, beforeHandles, 'leaked active handle');
      process.send('clean');
      process.disconnect();
    });
  });
  process.send('ready');
  beforeHandles = process._getActiveHandles().length;
} else {
  const child = fork(__filename, ['child'], { execArgv: ['--expose-internals'] });
  const srv = net.createServer();
  let gotClean = false;
  child.on('message', (m) => {
    if (m === 'ready') {
      srv.listen(0, '127.0.0.1', () => {
        child.send('sock', srv, () => {
          srv.close();
          child.send('check');
        });
      });
    } else if (m === 'clean') {
      gotClean = true;
    }
  });
  child.on('exit', (code) => {
    assert.strictEqual(code, 0);
    assert.strictEqual(gotClean, true);
    console.log('ok');
  });
}
`,
      0o644,
    );
    assert.equal(await run(['/work/ipc-open-fail.cjs']), 'ok\n');
  });
});

