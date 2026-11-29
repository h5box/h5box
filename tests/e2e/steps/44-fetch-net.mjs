// The fetch network in a real browser (src/kernel/net/fetch.ts): the demo
// boots its box with it by default (no gateway, no frame), and programs in
// the box reach servers on this machine (10.0.2.2 in the box) through the
// browser's fetch() and WebSocket, under its CORS rules. One server allows
// other origins (plain HTTP and HTTPS, a redirect, WebSockets), one does not.
// HTTPS needs a certificate the browser accepts: the step opens the demo in
// a context of its own that ignores certificate errors (the box's side of
// TLS is the real thing: tlsproxy in the box, this boot's authority).

import { existsSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export default async function ({ page, step, assert, root, url, requested }) {
  const { CertAuthority } = await import(pathToFileURL(path.join(root, 'src/kernel/net/certs.ts')).href);
  const { WebSocketServer } = createRequire(path.join(root, 'package.json'))('ws');
  const origin = new URL(url).origin;
  const handler = (cors) => (req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (cors) res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Headers', 'content-type, x-api-key');
        return void res.writeHead(204).end();
      }
      if (req.url === '/moved') return void res.writeHead(302, { Location: '/hello' }).end();
      if (req.url === '/echo') return void res.end(JSON.stringify({ method: req.method, body, origin: req.headers.origin, ua: req.headers['user-agent'], key: req.headers['x-api-key'] }) + '\n');
      res.end(cors ? 'hello through fetch\n' : 'you cannot read this\n');
    });
  };
  // HTTPS with a certificate the browser does not know (this context ignores it).
  const ca = await CertAuthority.create();
  const { cert, key } = await ca.issue('127.0.0.1');
  const open = http.createServer(handler(true));
  const closed = http.createServer(handler(false));
  const secure = https.createServer({ cert, key }, handler(true));
  for (const s of [open, closed, secure]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const sockets = [];
  for (const s of [open, secure]) {
    const wss = new WebSocketServer({ server: s });
    wss.on('connection', (ws, req) => {
      ws.send(`hello websocket ${req.url}`);
      ws.on('message', (data) => ws.send(`echo ${data}`));
      if (req.url === '/once') ws.close(1000);
    });
    sockets.push(wss);
  }
  const port = (s) => s.address().port;
  const seen = requested.length;
  const context = await page.context().browser().newContext({ ignoreHTTPSErrors: true });
  const p = await context.newPage();
  const run = (script) =>
    p.evaluate(async (script) => {
      let out = '';
      const code = await window.h5box.run('/bin/sh', ['-c', script], {
        cwd: '/root',
        onStdout: (d) => (out += new TextDecoder().decode(d)),
        onStderr: (d) => (out += new TextDecoder().decode(d)),
      });
      return { code, out };
    }, script);
  // Without demo/apps there is no curl, tlsproxy or BusyBox: the toolbox's curl speaks plain HTTP.
  const apps = ['curl', 'tlsproxy', 'busybox'].every((n) => existsSync(path.join(root, 'demo/apps', `${n}.wasm`)));
  try {
    if (!apps) {
      await step('fetch network: the demo boots with it; the toolbox reaches a server over HTTP, not one without CORS', async () => {
        await p.goto(url);
        await p.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
        const curl = (u) =>
          p.evaluate(async (u) => {
            let out = '';
            const code = await window.h5box.run('/bin/toolbox', ['curl', u], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
            return { code, out };
          }, u);
        assert.deepEqual(await curl(`http://10.0.2.2:${port(open)}/hello`), { code: 0, out: 'hello through fetch\n' });
        assert.match((await curl(`http://10.0.2.2:${port(closed)}/`)).out, /h5box fetch network: GET http:\/\/127\.0\.0\.1:\d+\/ failed in the browser/);
      });
      return;
    }
    await step('fetch network: the demo boots with it; curl reaches a server that allows other origins, over HTTP and HTTPS', async () => {
      await p.goto(`${url}?node=1`);
      await p.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
      assert.match(await p.textContent('#status'), /HTTP\(S\) through fetch\(\)/);
      const plain = await run(`curl -sS http://10.0.2.2:${port(open)}/hello`);
      assert.deepEqual(plain, { code: 0, out: 'hello through fetch\n' });
      const t0 = performance.now();
      const tls = await run(`curl -sS https://10.0.2.2:${port(secure)}/hello && curl -sS https://10.0.2.2:${port(secure)}/hello`);
      console.log(`    two curls over HTTPS (the first starts the TLS terminator): ${Math.round(performance.now() - t0)} ms`);
      assert.deepEqual(tls, { code: 0, out: 'hello through fetch\n'.repeat(2) });
      // This boot's authority is in the usual bundle: a program with an empty environment trusts it.
      const bare = await run(`env -i /usr/bin/curl -sS https://10.0.2.2:${port(secure)}/hello`);
      assert.deepEqual(bare, { code: 0, out: 'hello through fetch\n' });
      const echo = await run(`curl -sS -H 'X-Api-Key: k' -H 'Content-Type: application/json' -d '{"x":1}' https://10.0.2.2:${port(secure)}/echo`);
      assert.equal(echo.code, 0, echo.out);
      const j = JSON.parse(echo.out);
      assert.deepEqual([j.method, j.body, j.origin, j.key], ['POST', '{"x":1}', origin, 'k']);
      assert.doesNotMatch(j.ua, /curl/, 'the browser names itself, not curl');
      // The browser follows the redirect; the box is told where it ended.
      const moved = await run(`curl -sS -o /dev/null -w '%{http_code} %{redirect_url}\\n' http://10.0.2.2:${port(open)}/moved; curl -sSL http://10.0.2.2:${port(open)}/moved`);
      assert.deepEqual(moved, { code: 0, out: `302 http://10.0.2.2:${port(open)}/hello\nhello through fetch\n` });
    });

    await step('fetch network: a server that does not allow other origins gets a 403 that says why', async () => {
      const r = await run(`curl -sS -i http://10.0.2.2:${port(closed)}/; curl -sSf http://10.0.2.2:${port(closed)}/ >/dev/null; echo "exit=$?"`);
      assert.match(r.out, /^HTTP\/1\.1 403 Forbidden\r\n/);
      assert.match(r.out, /X-H5box-Fetch-Error: GET http:\/\/127\.0\.0\.1:\d+\/ failed in the browser/);
      assert.match(r.out, /exit=22\n$/);
    });

    await step('fetch network: WebSockets through the browser (curl, and Node when the image has it)', async () => {
      // curl prints the message, then the payload of the closing frame (status 1000), as it does with any server.
      const ws = await run(`curl -sS --max-time 10 ws://10.0.2.2:${port(open)}/once; echo; curl -sS --max-time 10 wss://10.0.2.2:${port(secure)}/once`);
      assert.deepEqual(ws, { code: 0, out: 'hello websocket /once\x03\ufffd\nhello websocket /once\x03\ufffd' });
      if (!(await p.evaluate(() => window.h5box.exists('/usr/bin/node')))) return;
      await p.evaluate(
        (script) => window.h5box.writeFile('/tmp/ws.mjs', script),
        `const ws = new WebSocket('wss://10.0.2.2:${port(secure)}/chat');
         const got = [];
         ws.onmessage = (ev) => { got.push(ev.data); if (got.length === 1) ws.send('ping'); else ws.close(); };
         ws.onclose = () => console.log(got.join(' | '));`,
      );
      assert.deepEqual(await run('node /tmp/ws.mjs'), { code: 0, out: 'hello websocket /chat | echo ping\n' });
    });

    await step('fetch network: headers the page adds never enter the box; a handler for every host, and one by host; an allowlist', async () => {
      const secret = `sk-e2e-${Math.random().toString(36).slice(2)}`;
      const r = await p.evaluate(
        async ([secret, securePort, closedPort, openPort]) => {
          const rootfs = new URL('rootfs.h5img', location.href).href;
          const records = [];
          const box = await window.boot({
            rootfs,
            network: {
              fetch: { inject: { '127.0.0.1': { 'X-Api-Key': secret } } },
              allow: ['127.0.0.1', 'api.test'],
              onRequest: (r) => records.push(`${r.kind} ${r.host} ${r.method ?? '-'} ${r.status ?? '-'} ${r.route}`),
            },
          });
          const run = async (script) => {
            let out = '';
            const code = await box.run('/bin/sh', ['-c', script], {
              cwd: '/root',
              onStdout: (d) => (out += new TextDecoder().decode(d)),
              onStderr: (d) => (out += new TextDecoder().decode(d)),
            });
            return { code, out };
          };
          const echo = await run(`curl -sS https://10.0.2.2:${securePort}/echo`);
          // The key is nowhere in the box: files under /run, /root, /tmp, /etc, nor any environment.
          const look = await run(`grep -rl "${secret}" /run /root /tmp /etc 2>/dev/null; cat /proc/*/environ | grep -c "${secret}"; true`);
          const refused = await run('curl -sS http://example.org/ 2>&1; echo "exit=$?"');
          await box.shutdown();
          // A handler of the page's own answers every request.
          const heard = [];
          const onRequest = (r) => heard.push(`${r.kind} ${r.host} ${r.method ?? '-'} ${r.status ?? '-'} ${r.route}`);
          const own = await window.boot({
            rootfs,
            network: { fetch: { handler: async (req) => new Response(`handled ${req.method} ${new URL(req.url).pathname} ${req.headers.get('accept')}\n`) }, onRequest },
          });
          let out = '';
          await own.run('/usr/bin/curl', ['-sS', `http://10.0.2.2:${closedPort}/any`], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
          await own.shutdown();
          // A handler for one host, which adds a header of its own (the box never sees it); the other hosts as before.
          const byHost = await window.boot({
            rootfs,
            network: {
              fetch: {
                handler: {
                  'api.test': async (req) => {
                    const res = await fetch(`https://127.0.0.1:${securePort}/echo`, { method: req.method, headers: { 'X-Api-Key': 'added by the page' }, body: await req.text() });
                    return new Response(await res.text());
                  },
                },
              },
              onRequest,
            },
          });
          let table = '';
          await byHost.run('/bin/sh', ['-c', `curl -sS -d hi https://api.test/v1 && curl -sS http://10.0.2.2:${openPort}/hello`], { onStdout: (d) => (table += new TextDecoder().decode(d)) });
          await byHost.shutdown();
          // A host both given headers and a handler, a handler's host the allowlist does not have: boot() fails.
          const fails = (network) => window.boot({ rootfs, network }).then(() => 'booted', (err) => `${err.name}: ${err.message}`);
          const bad = [
            await fails({ fetch: { handler: { 'api.test': fetch }, inject: { '*.test': { 'X-Api-Key': 'k' } } } }),
            await fails({ fetch: { handler: { 'api.test': fetch } }, allow: ['127.0.0.1'] }),
          ];
          return { echo, look, refused, handled: out, table, records, heard, bad };
        },
        [secret, port(secure), port(closed), port(open)],
      );
      assert.equal(r.echo.code, 0, r.echo.out);
      assert.equal(JSON.parse(r.echo.out).key, secret);
      assert.equal(r.look.out, '0\n');
      assert.match(r.refused.out, /Failed to connect to example\.org[^]*exit=7\n$/);
      assert.equal(r.handled, 'handled GET /any */*\n');
      const [echoed, rest] = r.table.split('\n');
      const { ua: _, ...asked } = JSON.parse(echoed);
      assert.deepEqual(asked, { method: 'POST', body: 'hi', origin, key: 'added by the page' });
      assert.equal(rest, 'hello through fetch');
      // Every request a handler made is on the record as the handler's; the rest as before.
      assert.deepEqual(r.heard, ['http 127.0.0.1 GET 200 handler', 'http api.test POST 200 handler', 'http 127.0.0.1 GET 200 direct'], r.heard.join('\n'));
      assert.match(r.bad[0], /^TypeError: [^]*api\.test \(handler\) and \*\.test \(inject\)/);
      assert.match(r.bad[1], /^TypeError: [^]*a handler is given for api\.test, which the allowlist does not have/);
      // What became of each request, heard on the page (the kernel's records, NetStack.onRecord).
      assert.ok(r.records.includes('http 127.0.0.1 GET 200 injected'), r.records.join('\n'));
      assert.ok(r.records.includes('connect example.org - - refused'), r.records.join('\n'));
    });

    await step('fetch network: a name that is no host name gets no address, and the browser is asked for no other host (K2)', async () => {
      // A wildcard entry once let "evil.test/x.example.com" through, and fetch() was asked for http://evil.test/x.example.com/...
      const name = 'evil.test/x.example.com';
      const query = ['\\x12\\x34\\x01\\x00\\x00\\x01\\x00\\x00\\x00\\x00\\x00\\x00', ...name.split('.').map((l) => `\\x${l.length.toString(16).padStart(2, '0')}${l}`), '\\x00\\x00\\x01\\x00\\x01'].join('');
      const asked = [];
      const onRequest = (req) => {
        if (new URL(req.url()).hostname === 'evil.test') asked.push(req.url());
      };
      context.on('request', onRequest);
      try {
        const r = await p.evaluate(async (script) => {
          const records = [];
          const box = await window.boot({
            rootfs: new URL('rootfs.h5img', location.href).href,
            network: { fetch: {}, allow: ['*.example.com'], onRequest: (r) => records.push(`${r.kind} ${r.host} ${r.route}`) },
          });
          let out = '';
          await box.run('/bin/sh', ['-c', script], { onStdout: (d) => (out += new TextDecoder().decode(d)), onStderr: (d) => (out += new TextDecoder().decode(d)) });
          await box.shutdown();
          return { out, records };
        }, [
          `printf '${query}' | busybox nc -u -w 2 10.0.2.3 53 > /tmp/a`,
          "od -An -tu1 /tmp/a | tr -s ' ' '\\n' | grep . > /tmp/b",
          'echo rcode=$(( $(sed -n 4p /tmp/b) % 16 ))',
          // The address it would have had (the first stand-in), connected to all the same.
          "printf 'GET /k2 HTTP/1.1\\r\\nHost: x\\r\\nConnection: close\\r\\n\\r\\n' | nc -w 3 198.18.0.1 80; echo nc=$?",
        ].join('; '));
        assert.match(r.out, /^rcode=3\n[^]*nc=1\n$/, r.out);
        assert.deepEqual(r.records.filter((x) => x.startsWith('http')), [], r.records.join('\n'));
        assert.deepEqual(asked, []);
      } finally {
        context.off('request', onRequest);
      }
    });

    await step('fetch network: in a frame on another origin, its policy lets the kernel reach the servers', async () => {
      const frameUrl = `http://localhost:${new URL(url).port}/dist/frame.html`;
      const f = await context.newPage();
      try {
        await f.goto(`${url}?frame=${encodeURIComponent(frameUrl)}&fetch=1`);
        await f.waitForSelector('#status[data-state="ready"]', { timeout: 60000 });
        const out = await f.evaluate(async ([open, secure, closed]) => {
          let out = '';
          await window.h5box.run('/bin/sh', ['-c', `curl -sS http://10.0.2.2:${open}/hello https://10.0.2.2:${secure}/hello; curl -s -o /dev/null -w "%{http_code}\\n" http://10.0.2.2:${closed}/`], {
            onStdout: (d) => (out += new TextDecoder().decode(d)),
            onStderr: (d) => (out += new TextDecoder().decode(d)),
          });
          return out;
        }, [port(open), port(secure), port(closed)]);
        assert.equal(out, 'hello through fetch\nhello through fetch\n403\n');
        await f.evaluate(() => window.h5box.shutdown()).catch(() => {});
      } finally {
        await f.close();
      }
    });
  } finally {
    await p.evaluate(() => window.h5box?.shutdown()).catch(() => {});
    await context.close();
    for (const wss of sockets) wss.close();
    for (const s of [open, closed, secure]) s.close();
    // The runner later checks one worker-script download per page load of its own: these boxes' are not.
    for (let i = requested.length - 1; i >= seen; i--) {
      if (requested[i].endsWith('/process.worker.js')) requested.splice(i, 1);
    }
  }
}
