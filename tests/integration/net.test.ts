import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { boot, type TestKernel } from './helpers.ts';

describe('networking', () => {
  let t: TestKernel;
  before(() => {
    t = boot();
  });
  after(() => t.stop());

  it('sockets: socketpair, TCP loopback, poll, flow control, EPIPE', async () => {
    const r = await t.exec(['net']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    assert.equal(r.stdout, 'socketpair ok\ntcp ok\nbulk ok\nnames ok\nudp6 ok\nnet ok\n');
  });

  it('an HTTP server and client talk inside the box', async () => {
    t.kernel.writeFile('/srv/www/index.html', '<h1>hello from the box</h1>\n');
    t.kernel.writeFile('/srv/www/data.json', '{"ok":true}\n');
    const r = await t.exec([
      'sh',
      '-c',
      'httpd -p 8080 /srv/www > /tmp/httpd.log & sleep 0.2; curl http://localhost:8080/; curl -i http://127.0.0.1:8080/data.json; ' +
        'curl http://localhost:8080/missing; echo "status=$?"; curl http://localhost:9/ ; echo "refused=$?"; kill -TERM $!',
    ]);
    assert.match(r.stdout, /<h1>hello from the box<\/h1>/);
    assert.match(r.stdout, /HTTP\/1\.1 200 OK\r\nContent-Type: application\/json\r\nContent-Length: 12/);
    assert.match(r.stdout, /\{"ok":true\}/);
    assert.match(r.stdout, /not found\nstatus=22\n/);
    assert.match(r.stdout, /refused=7\n/);
    assert.match(r.stderr, /Connection refused/);
  });

  it('reports listening ports to the embedder and accepts connections from the host', async () => {
    const events: [number, boolean][] = [];
    t.kernel.onListen = (port, on) => events.push([port, on]);
    t.kernel.writeFile('/srv/site/index.html', 'portal content\n');
    const s = await t.session(['sh']);
    await s.waitFor(/# /);
    s.send('httpd -p 3000 /srv/site\r');
    await s.waitFor(/serving \/srv\/site on port 3000/);
    assert.deepEqual(events, [[3000, true]]);

    // The embedder connects to the box's port, as a portal would.
    const conn = t.kernel.net.connectFromHost(3000);
    assert.ok(conn, 'expected a listener on port 3000');
    await conn.send(null, new TextEncoder().encode('GET / HTTP/1.1\r\nHost: box\r\n\r\n'), 0, null);
    let response = '';
    for (;;) {
      const { data } = await conn.recv(null, 65536, 0);
      if (data.byteLength === 0) break;
      response += new TextDecoder().decode(data);
    }
    conn.closeFromHost();
    assert.match(response, /^HTTP\/1\.1 200 OK\r\n/);
    assert.match(response, /portal content\n$/);
    assert.equal(t.kernel.net.connectFromHost(3001), null);

    s.send('\x03');
    await s.waitFor(/# /);
    assert.deepEqual(events, [
      [3000, true],
      [3000, false],
    ]);
    s.send('exit\r');
    await s.exit;
  });
});
