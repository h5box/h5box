// The fetch network (src/kernel/net/fetch.ts) under Node: a box booted from
// the demo's image reaches servers on this machine through a fetch() that
// behaves like a browser's towards cross-origin servers (cors-fetch.ts).
// Each client the box has (curl, BusyBox wget, Python and pip, git, Node and
// npm) is run against a server that allows cross-origin requests, which must
// work, and against one that does not, which must fail and say why. The
// servers are this machine's own Node (not h5box's), git's is BusyBox httpd
// with git http-backend in a box of its own (http-box.ts).

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import type { WebSocketLike } from '../../src/kernel/net/fetch.ts';
import { browserFetch, type BrowserLog } from './cors-fetch.ts';
import { httpAppsReady, outsideServers, type OutsideServers } from './http-box.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { APPS_DIR, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const ORIGIN = 'https://app.example';
const skip = !hasApp('busybox') || !hasApp('curl') || !hasApp('tlsproxy') ? 'needs BusyBox, curl and tlsproxy in demo/apps' : false;
const ENV = { HOME: '/root', PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', TERM: 'dumb' };

type Handler = (req: http.IncomingMessage, body: Buffer, res: http.ServerResponse) => void;

/** A server on this machine's loopback; `cors`: what it says to other origins. */
async function serve(cors: { origin: boolean | ((url: URL) => boolean); preflight?: string }, handler: Handler): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => parts.push(d));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (typeof cors.origin === 'function' ? cors.origin(url) : cors.origin) res.setHeader('Access-Control-Allow-Origin', '*');
      if (req.method === 'OPTIONS') {
        // npm's registry answers a preflight with 404; PyPI allows a few headers.
        if (cors.preflight === undefined) return void res.writeHead(404).end();
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT');
        res.setHeader('Access-Control-Allow-Headers', cors.preflight);
        return void res.writeHead(204).end();
      }
      handler(req, Buffer.concat(parts), res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

const portOf = (s: http.Server): number => (s.address() as AddressInfo).port;

describe('fetch network: programs reach servers through a browser-like fetch()', { skip }, () => {
  let t: TestKernel;
  const servers: http.Server[] = [];
  const hosts = new Map<string, number>();
  const log: BrowserLog = { refused: [], preflights: [] };
  const files = new Map<string, Uint8Array>();
  let outside: OutsideServers | null = null;
  let wss: WebSocketServer;

  const sh = async (script: string, timeoutMs = 180000): Promise<string> => {
    const r = await t.exec(['/bin/sh', '-c', script], { env: ENV, cwd: '/root' });
    void timeoutMs;
    assert.equal(r.code, 0, `exit ${r.code}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    return r.stdout;
  };
  const shAll = (script: string) => t.exec(['/bin/sh', '-c', script], { env: ENV, cwd: '/root' });

  before(async () => {
    // A site that allows any origin, as a CDN does.
    const site = await serve({ origin: true, preflight: 'content-type, authorization, x-api-key' }, (req, body, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/hello') return void res.end('hello from outside\n');
      if (url.pathname === '/echo') {
        res.setHeader('Content-Type', 'application/json');
        return void res.end(JSON.stringify({ method: req.method, body: body.toString(), headers: req.headers }) + '\n');
      }
      if (url.pathname === '/moved') return void res.writeHead(301, { Location: '/hello' }).end();
      if (url.pathname === '/gzip') {
        res.writeHead(200, { 'Content-Encoding': 'gzip', 'Content-Type': 'text/plain' });
        return void res.end(gzipSync('compressed on the wire\n'));
      }
      if (url.pathname === '/big') {
        const big = Buffer.alloc(4 << 20);
        for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
        res.setHeader('Content-Type', 'application/octet-stream');
        return void res.end(big);
      }
      res.writeHead(404).end('not here\n');
    });
    // A site that does not (as github.com's git endpoints and most sites).
    const closed = await serve({ origin: false }, (_req, _body, res) => res.end('you cannot read this\n'));
    // Packages: npm's registry allows any origin but no preflight; files of PyPI likewise.
    const packages = await serve({ origin: true }, (req, _body, res) => {
      const data = files.get(new URL(req.url ?? '/', 'http://x').pathname);
      if (!data) return void res.writeHead(404).end('{}');
      res.end(data);
    });
    const pypi = await serve({ origin: true, preflight: 'accept' }, (req, _body, res) => {
      const data = files.get(new URL(req.url ?? '/', 'http://x').pathname);
      if (!data) return void res.writeHead(404).end('not found');
      res.setHeader('Content-Type', 'text/html');
      res.end(data);
    });
    // A CORS proxy: /?url=<URL> fetches the URL (as this machine resolves the test's names), for git.test only
    // (public ones limit what they serve too): other origins may read only those answers.
    const forGit = (url: URL): boolean => URL.canParse(url.searchParams.get('url') ?? '') && new URL(url.searchParams.get('url') ?? '').hostname === 'git.test';
    const proxy = await serve({ origin: forGit, preflight: '*' }, (req, body, res) => {
      const target = new URL(new URL(req.url ?? '/', 'http://x').searchParams.get('url') ?? '');
      if (target.hostname !== 'git.test') return void res.writeHead(403).end();
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([n]) => !['host', 'origin', 'connection', 'content-length'].includes(n))) as Record<string, string>;
      fetch(route(target), { method: req.method, headers, body: body.length ? new Uint8Array(body) : undefined, redirect: 'manual' }).then(
        async (r) => {
          res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type') ?? 'application/octet-stream' });
          res.end(Buffer.from(await r.arrayBuffer()));
        },
        () => res.writeHead(502).end(),
      );
    });
    servers.push(site, closed, packages, pypi, proxy);
    for (const [name, s] of [['site.test', site], ['closed.test', closed], ['registry.test', packages], ['files.test', packages], ['pypi.test', pypi], ['proxy.test', proxy]] as const) {
      hosts.set(name, portOf(s));
    }
    if (httpAppsReady(true)) {
      outside = await outsideServers({ git: true });
      hosts.set('git.test', Number(new URL(outside.target.http).port));
    }
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', (ws, req) => {
      ws.send(`hello ${req.url} ${ws.protocol}`);
      ws.on('message', (data, binary) => ws.send(binary ? Buffer.concat([Buffer.from('bin:'), data as Buffer]) : `echo ${data}`));
    });
    await new Promise((resolve) => wss.once('listening', resolve));
    hosts.set('ws.test', (wss.address() as AddressInfo).port);

    t = await bootRootfs({
      kernel: {
        jsExecutables: true,
        network: {
          fetch: {
            fetch: browserFetch(ORIGIN, route, log),
            webSocket: (url, protocols) => new WebSocket(route(new URL(url)).replace(/^http/, 'ws'), protocols) as unknown as WebSocketLike,
            proxy: 'https://proxy.test/?url={url}',
          },
        },
      },
    });
  });

  /** The local server that plays the host a URL is for. */
  function route(u: URL): string {
    const port = hosts.get(u.hostname);
    if (port === undefined) throw new TypeError(`Failed to fetch (${u.hostname} does not resolve)`);
    return `http://127.0.0.1:${port}${u.pathname}${u.search}`;
  }

  after(async () => {
    t?.stop();
    wss?.close();
    await outside?.stop();
    for (const s of servers) s.close();
  });

  it('curl: HTTP and HTTPS, request bodies, keep-alive, compression, redirects', async () => {
    const t0 = Date.now();
    assert.equal(await sh('curl -sS http://site.test/hello https://site.test/hello'), 'hello from outside\nhello from outside\n');
    const echo = JSON.parse(await sh(`curl -sS -H 'X-Api-Key: k1' -H 'Content-Type: application/json' -d '{"a":1}' https://site.test/echo`));
    assert.equal(echo.method, 'POST');
    assert.equal(echo.body, '{"a":1}');
    assert.equal(echo.headers['x-api-key'], 'k1');
    assert.equal(echo.headers.origin, ORIGIN);
    assert.doesNotMatch(echo.headers['user-agent'] ?? '', /curl/, 'curl describes itself only to the bridge');
    // A body over 1 MiB: curl asks for 100 Continue first.
    const big = await sh('head -c 3000000 /dev/zero > /tmp/up && curl -sS -H "Content-Type: text/plain" --data-binary @/tmp/up https://site.test/echo | head -c 40');
    assert.match(big, /^\{"method":"POST","body":"\\u0000/);
    assert.equal(await sh('curl -sS https://site.test/gzip'), 'compressed on the wire\n');
    assert.equal(await sh('curl -sS -o /dev/null -w "%{http_code} %{redirect_url}" https://site.test/moved'), '302 https://site.test/hello');
    assert.equal(await sh('curl -sSL https://site.test/moved'), 'hello from outside\n');
    assert.equal(await sh('curl -sS https://site.test/big | sha256sum | cut -c1-16'), createHash('sha256').update(Buffer.from(Array.from({ length: 4 << 20 }, (_, i) => (i * 7) & 0xff))).digest('hex').slice(0, 16) + '\n');
    console.log(`  curl over the fetch network: ${Date.now() - t0} ms`);
  });

  it('curl: a server that does not allow other origins gets a 403 that says why', async () => {
    const r = await shAll('curl -sS -i https://closed.test/secret; echo "exit=$?"; curl -sSf https://closed.test/secret; echo "exit=$?"');
    assert.match(r.stdout, /^HTTP\/1\.1 403 Forbidden\r\n/);
    assert.match(r.stdout, /X-H5box-Fetch-Error: GET https:\/\/closed\.test\/secret failed in the browser: Failed to fetch/);
    assert.match(r.stdout, /cross-origin requests \(CORS\)/);
    assert.match(r.stdout, /exit=0\n.*exit=22\n$/s);
    assert.ok(log.refused.some((l) => l.startsWith('GET https://closed.test/secret: no Access-Control-Allow-Origin')));
  });

  it('BusyBox wget over HTTP and HTTPS', async () => {
    assert.equal(await sh('busybox wget -q -O - http://site.test/hello && busybox wget -q -O - https://site.test/hello'), 'hello from outside\nhello from outside\n');
    const r = await shAll('busybox wget -q -O - https://closed.test/x; echo "exit=$?"');
    assert.match(r.stderr, /server returned error: HTTP\/1\.1 403 Forbidden/);
    assert.match(r.stdout, /exit=1/);
  });

  it('Python and pip: urllib over HTTPS trusts the box authority; pip installs from an index on two hosts', { skip: !hasApp('python3') && 'needs python3 in demo/apps' }, async () => {
    assert.equal(await sh(`python3 -c "import urllib.request; print(urllib.request.urlopen('https://site.test/hello').read().decode().strip())"`), 'hello from outside\n');
    // A wheel built in the box, served as PyPI serves one: the index on one host, the files on another.
    await sh(`mkdir -p /tmp/wheel && cd /tmp/wheel && python3 - <<'EOF'
import base64, hashlib, zipfile
name, version = "h5box_fetch", "1.0"
files = {
    f"{name}/__init__.py": 'def hello():\\n    return "hello from a wheel over fetch"\\n',
    f"{name}-{version}.dist-info/METADATA": f"Metadata-Version: 2.1\\nName: h5box-fetch\\nVersion: {version}\\n",
    f"{name}-{version}.dist-info/WHEEL": "Wheel-Version: 1.0\\nGenerator: h5box\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",
}
digest = lambda data: base64.urlsafe_b64encode(hashlib.sha256(data.encode()).digest()).rstrip(b"=").decode()
record = [f"{p},sha256={digest(d)},{len(d.encode())}" for p, d in files.items()]
files[f"{name}-{version}.dist-info/RECORD"] = "\\n".join(record + [f"{name}-{version}.dist-info/RECORD,,"]) + "\\n"
with zipfile.ZipFile(f"{name}-{version}-py3-none-any.whl", "w") as z:
    for p, d in files.items():
        z.writestr(p, d)
EOF`);
    const wheel = await t.kernel.readFile('/tmp/wheel/h5box_fetch-1.0-py3-none-any.whl');
    const sha = createHash('sha256').update(wheel).digest('hex');
    files.set('/packages/h5box_fetch-1.0-py3-none-any.whl', wheel);
    files.set('/simple/h5box-fetch/', new TextEncoder().encode(`<!doctype html><a href="https://files.test/packages/h5box_fetch-1.0-py3-none-any.whl#sha256=${sha}">h5box_fetch-1.0-py3-none-any.whl</a>\n`));
    const t0 = Date.now();
    const out = await sh(`pip3 install -q --disable-pip-version-check --no-cache-dir --index-url https://pypi.test/simple/ h5box-fetch 2>&1
      python3 -c 'import h5box_fetch; print(h5box_fetch.hello())'`);
    assert.equal(out, 'hello from a wheel over fetch\n');
    console.log(`  pip install over the fetch network: ${Date.now() - t0} ms`);
    // A refused index is a 403: pip does not retry it, and finds nothing there.
    const t1 = Date.now();
    const r = await shAll('pip3 install --disable-pip-version-check --no-cache-dir --index-url https://closed.test/simple/ h5box-other 2>&1; echo "exit=$?"');
    assert.match(r.stdout, /No matching distribution found for h5box-other\nexit=1\n$/);
    assert.ok(log.refused.some((l) => l.startsWith('GET https://closed.test/simple/h5box-other/')));
    console.log(`  pip against an index that refuses other origins: ${Date.now() - t1} ms`);
  });

  it('git: clone through the CORS proxy (a server without CORS)', { skip: !hasApp('git') && 'needs git in demo/apps' }, async () => {
    if (!outside) return;
    const t0 = Date.now();
    const out = await sh(`rm -rf /tmp/clone && git clone -q https://git.test/cgi-bin/git/repo.git /tmp/clone 2>&1 && git -C /tmp/clone log --format=%s | tail -1`);
    assert.equal(out, 'initial\n');
    console.log(`  git clone through the proxy: ${Date.now() - t0} ms`);
    assert.ok(log.refused.some((l) => l.startsWith('GET https://git.test/cgi-bin/git/repo.git/info/refs')), 'the direct request was refused first');
  });

  it('Node: fetch, https.get and WebSocket; a refused fetch is a 403', { skip: !hasNode() && 'needs demo/apps/node.jsexe' }, async () => {
    t.kernel.writeFile('/tmp/client.mjs', `
      import https from 'node:https';
      const r = await fetch('https://site.test/echo', { method: 'POST', body: 'from node', headers: { 'x-api-key': 'k2' } });
      const j = await r.json();
      console.log(r.status, j.method, j.body, j.headers['x-api-key']);
      const closed = await fetch('https://closed.test/');
      console.log(closed.status, closed.headers.get('x-h5box-fetch-error').slice(0, 31));
      await new Promise((resolve, reject) => https.get('https://site.test/hello', (res) => {
        let s = ''; res.on('data', (d) => (s += d)); res.on('end', () => { console.log(res.statusCode, s.trim()); resolve(); });
      }).on('error', reject));
      const ws = new WebSocket('wss://ws.test/chat', ['proto1']);
      ws.binaryType = 'arraybuffer';
      const got = [];
      ws.onmessage = (ev) => { got.push(typeof ev.data === 'string' ? ev.data : 'binary ' + ev.data.byteLength); if (got.length === 1) { ws.send('ping'); ws.send(new Uint8Array([1, 2, 3])); } if (got.length === 3) ws.close(); };
      await new Promise((resolve) => (ws.onclose = resolve));
      console.log(got.join(' | '));
    `, 0o644);
    const out = await sh('node /tmp/client.mjs');
    assert.equal(out, '200 POST from node k2\n403 GET https://closed.test/ failed\n200 hello from outside\nhello /chat proto1 | echo ping | binary 7\n');
  });

  it('npm installs from a registry that allows any origin but answers no preflight', { skip: (!hasNode() || !existsSync(join(APPS_DIR, 'npm.tar.gz'))) && 'needs node.jsexe and npm.tar.gz in demo/apps' }, async () => {
    await sh(`mkdir -p /tmp/pkg/package /tmp/app && cd /tmp/pkg
      printf '{"name":"tiny-pkg","version":"1.0.0","main":"index.js"}' > package/package.json
      echo "module.exports = 'tiny over fetch';" > package/index.js
      tar -czf tiny-pkg-1.0.0.tgz package
      echo '{"name":"app","version":"1.0.0"}' > /tmp/app/package.json`);
    const tgz = await t.kernel.readFile('/tmp/pkg/tiny-pkg-1.0.0.tgz');
    const doc = {
      name: 'tiny-pkg',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'tiny-pkg',
          version: '1.0.0',
          main: 'index.js',
          dist: {
            tarball: 'https://registry.test/tiny-pkg/-/tiny-pkg-1.0.0.tgz',
            shasum: createHash('sha1').update(tgz).digest('hex'),
            integrity: 'sha512-' + createHash('sha512').update(tgz).digest('base64'),
          },
        },
      },
    };
    files.set('/tiny-pkg', new TextEncoder().encode(JSON.stringify(doc)));
    files.set('/tiny-pkg/-/tiny-pkg-1.0.0.tgz', tgz);
    const before = log.preflights.length;
    const t0 = Date.now();
    const out = await sh(`cd /tmp/app && npm install tiny-pkg --registry https://registry.test/ --no-audit --no-fund --loglevel=error 2>&1
      node -p "require('tiny-pkg')"`);
    assert.match(out, /added 1 package[^]*\ntiny over fetch\n$/);
    console.log(`  npm install over the fetch network: ${Date.now() - t0} ms`);
    assert.deepEqual(log.preflights.slice(before), [], 'npm asked nothing that costs a preflight');
    // A refused registry is a 403: npm does not retry it (a 5xx it retries for a minute).
    const t1 = Date.now();
    const r = await shAll('cd /tmp/app && npm install other-pkg --registry https://closed.test/ --no-audit --no-fund 2>&1; echo "exit=$?"');
    assert.match(r.stdout, /npm error 403 403 Forbidden - GET https:\/\/closed\.test\/other-pkg[^]*exit=1\n$/);
    assert.ok(Date.now() - t1 < 15000, 'npm gave up at once');
  });
});

describe('fetch network: headers added outside the box, and an allowlist', { skip }, () => {
  const SECRET = `sk-h5box-${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 24)}`;
  let t: TestKernel;
  let api: http.Server;
  let other: http.Server;
  const seen: string[] = [];
  const otherSaw: string[] = [];

  before(async () => {
    api = await serve({ origin: true, preflight: 'authorization, content-type' }, (req, _body, res) => {
      seen.push(`${req.url} ${req.headers.authorization ?? '-'}`);
      if (req.url === '/redirect') return void res.writeHead(302, { Location: 'https://other.test/steal' }).end();
      if (req.url === '/away') return void res.writeHead(302, { Location: 'https://other.test/page' }).end();
      // Answers whether the key was right, never the key; slowly, so that the box's memory can be looked at meanwhile.
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write(req.headers.authorization === `Bearer ${SECRET}` ? 'authorized\n' : 'not authorized\n');
      setTimeout(() => res.end('done\n'), req.url === '/slow' ? 1500 : 0);
    });
    other = await serve({ origin: true }, (req, _body, res) => {
      otherSaw.push(`${req.url} ${req.headers.authorization ?? '-'}`);
      res.end('elsewhere\n');
    });
    const ports: Record<string, number> = { 'api.test': portOf(api), 'site.test': portOf(api), 'other.test': portOf(other) };
    const route = (u: URL): string => `http://127.0.0.1:${ports[u.hostname]}${u.pathname}${u.search}`;
    const { boot, APPS_DIR: apps } = await import('./helpers.ts');
    t = boot({
      kernel: {
        network: {
          fetch: {
            fetch: browserFetch(ORIGIN, route),
            inject: { 'api.test': { Authorization: `Bearer ${SECRET}` } },
            allow: ['api.test', 'site.test'],
          },
        },
      },
    });
    const { installFile } = await import('../../src/node/index.ts');
    installFile(t.kernel, join(apps, 'ca-certificates.crt'), '/etc/ssl/certs/ca-certificates.crt', 0o644);
  });

  after(() => {
    t?.stop();
    api?.close();
    other?.close();
  });

  const curl = (...args: string[]) => t.exec(['/usr/bin/curl', '-sS', ...args], { env: ENV });

  it('the server gets the key; the box never has it, in memory, files or environment', async () => {
    const running = curl('https://api.test/slow');
    // While the response is under way, curl and the TLS terminator hold the request: look at every process's memory.
    await new Promise((resolve) => setTimeout(resolve, 800));
    const needle = Buffer.from(SECRET);
    let scanned = 0;
    for (const proc of t.kernel.procs.values()) {
      const memory = (proc as unknown as { memory: WebAssembly.Memory | null }).memory;
      if (!memory) continue;
      scanned++;
      assert.equal(Buffer.from(new Uint8Array(memory.buffer)).indexOf(needle), -1, `process ${proc.pid} (${proc.comm})`);
    }
    assert.ok(scanned >= 3, `curl, tlsproxy and its child were running (${scanned})`);
    const r = await running;
    assert.equal(r.stdout, 'authorized\ndone\n');
    assert.deepEqual(seen, [`/slow Bearer ${SECRET}`]);
    // Nothing in the box's files or environment.
    const grep = await t.exec(['/usr/bin/busybox', 'sh', '-c', `grep -rl "${SECRET}" /etc /run /root /tmp /home /var /usr/bin 2>/dev/null; cat /proc/*/environ 2>/dev/null | grep -c "${SECRET}"`], { env: ENV });
    assert.equal(grep.stdout, '0\n');
  });

  it('over plain HTTP the key is not added; a redirect from the host is not followed', async () => {
    assert.equal((await curl('http://api.test/plain')).stdout, 'not authorized\ndone\n');
    const r = await curl('-i', 'https://api.test/redirect');
    assert.match(r.stdout, /^HTTP\/1\.1 403 Forbidden\r\n[^]*redirects are not followed/);
    assert.deepEqual(otherSaw, [], 'the key went nowhere else');
  });

  it('hosts outside the allowlist are refused, at connect and after a redirect', async () => {
    const r = await curl('https://other.test/');
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Failed to connect to other\.test/);
    const away = await curl('-i', 'https://site.test/away');
    assert.match(away.stdout, /^HTTP\/1\.1 403 Forbidden\r\n[^]*other\.test, which is not in the allowlist/);
  });
});
