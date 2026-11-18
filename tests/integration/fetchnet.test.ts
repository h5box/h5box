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
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { CertAuthority } from '../../src/kernel/net/certs.ts';
import type { WebSocketLike } from '../../src/kernel/net/fetch.ts';
import { browserFetch, type BrowserLog } from './cors-fetch.ts';
import { httpAppsReady, outsideServers, type OutsideServers } from './http-box.ts';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { APPS_DIR, bootRootfs, hasApp, hasNode, type TestKernel } from './helpers.ts';

const ORIGIN = 'https://app.example';
/**
 * Pure-Python wheels of requests, httpx and aiohttp with their dependencies (never committed):
 *   pip download --only-binary=:all: --platform any --python-version 3.14 --implementation py --abi none \
 *     -d node_modules/.cache/h5box-fixtures/pip-http requests httpx aiohttp
 */
const PIP_HTTP = join(import.meta.dirname, '../../node_modules/.cache/h5box-fixtures/pip-http');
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
  const aborted: string[] = [];
  let releaseStream = (): void => {};
  const streaming = { held: false, release: new Promise<void>((resolve) => (releaseStream = resolve)) };

  const sh = async (script: string, timeoutMs?: number): Promise<string> => {
    const r = await t.exec(['/bin/sh', '-c', script], { env: ENV, cwd: '/root', timeoutMs });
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
      if (url.pathname === '/stream') {
        // 1 MiB at once, the rest only when the test says so: a client that gets the first part has it streamed.
        res.setHeader('Content-Type', 'application/octet-stream');
        res.write(Buffer.alloc(1 << 20, 0x41));
        streaming.held = true;
        return void streaming.release.then(() => {
          streaming.held = false;
          res.end(Buffer.alloc(1 << 20, 0x42));
        });
      }
      if (url.pathname === '/huge' || url.pathname === '/slow') {
        // 256 MiB made as it is sent, no faster than the client takes it; /slow pauses between pieces.
        const piece = Buffer.alloc(64 * 1024, 0x61);
        let left = 4096;
        const slow = url.pathname === '/slow';
        res.setHeader('Content-Type', 'application/octet-stream');
        res.on('close', () => {
          if (!res.writableFinished) aborted.push(url.pathname);
        });
        const more = (): void => {
          while (left > 0 && !res.destroyed) {
            left--;
            if (!res.write(piece)) return void res.once('drain', more);
            if (slow) return void setTimeout(more, 20);
          }
          if (left === 0) res.end();
        };
        return more();
      }
      if (url.pathname === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        let n = 0;
        const timer = setInterval(() => {
          res.write(`data: event ${++n}\n\n`);
          if (n === 4) {
            clearInterval(timer);
            res.end();
          }
        }, 300);
        return;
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
    // Whatever failed, nothing may be left running (an endless response included): the process must end.
    releaseStream();
    t?.stop();
    for (const ws of wss?.clients ?? []) ws.terminate();
    wss?.close();
    await outside?.stop();
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });

  it('curl: HTTP and HTTPS, request bodies, keep-alive, compression, redirects', async () => {
    const t0 = performance.now();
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
    console.log(`  curl over the fetch network: ${Math.round(performance.now() - t0)} ms`);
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
    const t0 = performance.now();
    const out = await sh(`pip3 install -q --disable-pip-version-check --no-cache-dir --index-url https://pypi.test/simple/ h5box-fetch 2>&1
      python3 -c 'import h5box_fetch; print(h5box_fetch.hello())'`);
    assert.equal(out, 'hello from a wheel over fetch\n');
    console.log(`  pip install over the fetch network: ${Math.round(performance.now() - t0)} ms`);
    // A refused index is a 403: pip does not retry it, and finds nothing there.
    const t1 = performance.now();
    const r = await shAll('pip3 install --disable-pip-version-check --no-cache-dir --index-url https://closed.test/simple/ h5box-other 2>&1; echo "exit=$?"');
    assert.match(r.stdout, /No matching distribution found for h5box-other\nexit=1\n$/);
    assert.ok(log.refused.some((l) => l.startsWith('GET https://closed.test/simple/h5box-other/')));
    console.log(`  pip against an index that refuses other origins: ${Math.round(performance.now() - t1)} ms`);
  });

  it('trusts this boot\'s authority where programs look by default: a program with an empty environment, Python, requests', async () => {
    // The usual bundle still holds the system's roots, with this boot's authority added at the end.
    assert.match(await sh('grep -c "BEGIN CERTIFICATE" /etc/ssl/certs/ca-certificates.crt'), /^[1-9]\d+\n$/);
    assert.equal(await sh('tail -n "$(wc -l < /run/h5box/fetch-ca.crt)" /etc/ssl/certs/ca-certificates.crt | cmp - /run/h5box/fetch-ca.crt && echo same'), 'same\n');
    assert.equal(await sh('env -i /usr/bin/curl -sS https://site.test/hello'), 'hello from outside\n');
    const blocked = await shAll('env -i /usr/bin/curl -sSf https://closed.test/; echo "exit=$?"');
    assert.match(blocked.stderr, /error: 403/);
    assert.match(blocked.stdout, /exit=22/);
    if (!hasApp('python3')) return;
    assert.equal(await sh(`env -i /usr/bin/python3 -c "import urllib.request; print(urllib.request.urlopen('https://site.test/hello').read().decode().strip())"`), 'hello from outside\n');
    const urllibBlocked = await shAll(`python3 -c "
import urllib.request, urllib.error
try:
    urllib.request.urlopen('https://closed.test/')
except urllib.error.HTTPError as e:
    print(e.code, e.headers['X-H5box-Fetch-Error'][:22])"`);
    assert.equal(urllibBlocked.stdout, '403 GET https://closed.tes\n');
    // requests (pip's own copy) trusts certifi's bundle, unless REQUESTS_CA_BUNDLE says otherwise.
    const requests = await sh(`python3 -c "
from pip._vendor import requests
print(requests.get('https://site.test/hello').text.strip())
print(requests.get('https://closed.test/').status_code)"`);
    assert.equal(requests, 'hello from outside\n403\n');
  });

  it('Python HTTP libraries installed with pip: whose bundle each trusts, with the environment and without', { skip: (!hasApp('python3') || !existsSync(PIP_HTTP)) && 'needs python3 in demo/apps and the wheels in node_modules/.cache/h5box-fixtures/pip-http' }, async () => {
    const projects = new Map<string, string[]>();
    for (const w of readdirSync(PIP_HTTP).filter((f) => f.endsWith('.whl'))) {
      const data = readFileSync(join(PIP_HTTP, w));
      files.set(`/packages/${w}`, data);
      const project = w.split('-')[0].toLowerCase().replace(/[-_.]+/g, '-');
      projects.set(project, [...(projects.get(project) ?? []), `<a href="https://files.test/packages/${w}#sha256=${createHash('sha256').update(data).digest('hex')}">${w}</a>`]);
    }
    for (const [project, links] of projects) files.set(`/simple/${project}/`, new TextEncoder().encode(`<!doctype html>${links.join('\\n')}\\n`));
    await sh('pip3 install -q --disable-pip-version-check --no-cache-dir --index-url https://pypi.test/simple/ requests httpx aiohttp 2>&1');
    t.kernel.writeFile('/root/clients.py', `
import asyncio, sys, urllib.request
url = sys.argv[1]
def get(name):
    if name == 'urllib': return urllib.request.urlopen(url).status
    if name == 'requests':
        import requests; return requests.get(url).status_code
    if name == 'httpx':
        import httpx; return httpx.get(url).status_code
    if name == 'urllib3':
        import urllib3; return urllib3.PoolManager().request('GET', url).status
    import aiohttp
    async def a():
        async with aiohttp.ClientSession() as s:
            async with s.get(url) as r: return r.status
    return asyncio.run(a())
out = []
for name in ('urllib', 'requests', 'httpx', 'urllib3', 'aiohttp'):
    try:
        out.append(f'{name} {get(name)}')
    except urllib.error.HTTPError as e:
        out.append(f'{name} {e.code}')
    except Exception as e:
        out.append(f'{name} {"certificate" if "CERTIFICATE_VERIFY_FAILED" in repr(e) else type(e).__name__}')
print(', '.join(out))
`, 0o644);
    const bare = 'env -i PATH=/usr/bin:/bin HOME=/root';
    // The kernel's variables reach every one of them; through a server without CORS each gets the 403.
    assert.equal(await sh('python3 /root/clients.py https://site.test/hello'), 'urllib 200, requests 200, httpx 200, urllib3 200, aiohttp 200\n');
    assert.equal(await sh('python3 /root/clients.py https://closed.test/'), 'urllib 403, requests 403, httpx 403, urllib3 403, aiohttp 403\n');
    // Without them, those on OpenSSL's defaults still trust the bundle; requests and httpx trust certifi's alone.
    assert.equal(await sh(`${bare} python3 /root/clients.py https://site.test/hello`), 'urllib 200, requests certificate, httpx certificate, urllib3 200, aiohttp 200\n');
    assert.equal(await sh(`${bare} REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt python3 /root/clients.py https://site.test/hello`), 'urllib 200, requests 200, httpx 200, urllib3 200, aiohttp 200\n');
  });

  it('streams a response as it arrives, and a stream of events one by one', async () => {
    // curl has the first MiB while the server still holds the rest.
    // -N: curl writes what it gets at once (stdio would hold the last few hundred bytes back).
    const first = await sh(`(curl -sSN -o /tmp/stream.bin https://site.test/stream </dev/null >/tmp/stream.log 2>&1 &)
      i=0; until [ -e /tmp/stream.bin ] && [ "$(wc -c < /tmp/stream.bin)" -ge 1048576 ]; do i=$((i + 1)); [ $i -lt 40 ] || { ls -l /tmp/stream.bin; cat /tmp/stream.log; exit 1; }; sleep 0.25; done
      wc -c < /tmp/stream.bin`);
    assert.equal(first, '1048576\n');
    assert.equal(streaming.held, true, 'the server had not finished');
    releaseStream();
    assert.equal(await sh('i=0; until [ "$(wc -c < /tmp/stream.bin)" -ge 2097152 ]; do i=$((i + 1)); [ $i -lt 40 ] || exit 1; sleep 0.25; done; wc -c < /tmp/stream.bin'), '2097152\n');
    if (!hasApp('python3')) return;
    const out = await sh(`python3 -c "
import time, urllib.request
start = time.monotonic()
seen = []
for line in urllib.request.urlopen('https://site.test/events'):
    if line.startswith(b'data:'):
        seen.append((line.decode().strip(), time.monotonic() - start))
print(len(seen), seen[0][0], seen[-1][0], round(seen[-1][1] - seen[0][1], 1) >= 0.6)"`);
    assert.equal(out, '4 data: event 1 data: event 4 True\n');
  });

  it('Node reads a stream of events as it arrives; a 256 MiB download holds no more than the window; a client that leaves cancels the request', async () => {
    if (hasNode()) {
      t.kernel.writeFile('/tmp/sse.mjs', `
        const start = performance.now();
        const res = await fetch('https://site.test/events');
        const times = [];
        const decoder = new TextDecoder();
        for await (const chunk of res.body) for (const line of decoder.decode(chunk).split('\\n')) if (line.startsWith('data:')) times.push(performance.now() - start);
        console.log(res.headers.get('content-type'), times.length, times[times.length - 1] - times[0] >= 600);
      `, 0o644);
      assert.equal(await sh('node /tmp/sse.mjs'), 'text/event-stream 4 true\n');
    }
    // The bridge reads from fetch() no faster than the box reads from it: what the host holds stays flat
    // (measured after a collection: every piece is copied a few times on its way, and that is garbage).
    // Sampled every 100 ms, the level it stays at is the median: about 5 MiB here, and 223 MiB when the
    // bridge was made to read the whole response first. Single samples reach 8–20 MiB now and then (Node's
    // own socket and fetch() hand over a burst), so the highest sample only has to stay far from 256 MiB.
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const held = (): number => {
      gc();
      const m = process.memoryUsage();
      return m.arrayBuffers + m.heapUsed;
    };
    const base = held();
    const samples: number[] = [];
    const watch = setInterval(() => samples.push(held() - base), 100);
    const t0 = performance.now();
    let size: string;
    try {
      // 8–14 s on an idle machine, over 20 s with other test files running.
      size = await sh('curl -sS -o /dev/null -w "%{size_download}" https://site.test/huge', 180000);
    } finally {
      clearInterval(watch);
    }
    assert.equal(size, String(256 * 1024 * 1024));
    const sorted = samples.toSorted((a, b) => a - b);
    const level = sorted[sorted.length >> 1] ?? 0;
    const peak = sorted.at(-1) ?? 0;
    const mib = (n: number): string => `${(n / 1048576).toFixed(1)} MiB`;
    console.log(`  256 MiB over HTTPS: ${Math.round(performance.now() - t0)} ms; the host held ${mib(level)} more than at the start (median of ${samples.length} samples), at most ${mib(peak)}`);
    assert.ok(level < 16 * 1048576, `the host held ${mib(level)} more for most of the download`);
    assert.ok(peak < 64 * 1048576, `the host held up to ${mib(peak)} more`);
    // curl stops after 100 kB (head exits, curl gets SIGPIPE): the server sees the request go away.
    await sh('curl -sS https://site.test/slow 2>/dev/null | head -c 100000 | wc -c', 60000);
    for (let i = 0; i < 100 && !aborted.includes('/slow'); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(aborted.includes('/slow'), 'the browser side was cancelled');
  });

  it('runs its helpers as the kernel\'s: marked, with a small memory, started again when killed', async () => {
    await sh('curl -sS https://site.test/hello >/dev/null');
    const helpers = [...t.kernel.procs.values()].filter((p) => p.comm === '[tlsproxy]' && p.state !== 'zombie');
    assert.ok(helpers.length >= 1);
    for (const p of helpers) assert.ok((p as unknown as { mm: { maxBytes: number } }).mm.maxBytes <= 32 << 20, `pid ${p.pid}`);
    assert.match(await sh('ps -o pid,args | grep "\\[tlsproxy\\] serve" | grep -v grep | head -1'), /\[tlsproxy\] serve -v \/run\/h5box\/tls\//);
    await sh(`for p in $(ps -o pid,args | grep "\\[tlsproxy\\]" | grep -v grep | awk '{print $1}'); do kill -9 $p; done; true`);
    assert.equal(await sh('curl -sS https://site.test/hello'), 'hello from outside\n');
  });

  it('git, Node https: refused by a server without CORS', async () => {
    if (hasApp('git')) {
      const r = await shAll('git clone -q https://closed.test/repo.git /tmp/refused 2>&1; echo "exit=$?"');
      assert.match(r.stdout, /returned error: 403[^]*exit=128/);
    }
    if (hasNode()) {
      t.kernel.writeFile('/tmp/https-refused.mjs', `
        import https from 'node:https';
        https.get('https://closed.test/', (res) => console.log(res.statusCode, res.headers['x-h5box-fetch-error'].slice(0, 9))).on('error', (e) => console.log('error', e.message));
      `, 0o644);
      assert.equal(await sh('node /tmp/https-refused.mjs'), '403 GET https\n');
    }
  });

  it('git: clone through the CORS proxy (a server without CORS)', { skip: !hasApp('git') && 'needs git in demo/apps' }, async () => {
    if (!outside) return;
    const t0 = performance.now();
    const out = await sh(`rm -rf /tmp/clone && git clone -q https://git.test/cgi-bin/git/repo.git /tmp/clone 2>&1 && git -C /tmp/clone log --format=%s | tail -1`);
    assert.equal(out, 'initial\n');
    console.log(`  git clone through the proxy: ${Math.round(performance.now() - t0)} ms`);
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
    const t0 = performance.now();
    const out = await sh(`cd /tmp/app && npm install tiny-pkg --registry https://registry.test/ --no-audit --no-fund --loglevel=error 2>&1
      node -p "require('tiny-pkg')"`);
    assert.match(out, /added 1 package[^]*\ntiny over fetch\n$/);
    console.log(`  npm install over the fetch network: ${Math.round(performance.now() - t0)} ms`);
    assert.deepEqual(log.preflights.slice(before), [], 'npm asked nothing that costs a preflight');
    // A refused registry is a 403: npm does not retry it (a 5xx it retries for a minute).
    const t1 = performance.now();
    const r = await shAll('cd /tmp/app && npm install other-pkg --registry https://closed.test/ --no-audit --no-fund 2>&1; echo "exit=$?"');
    assert.match(r.stdout, /npm error 403 403 Forbidden - GET https:\/\/closed\.test\/other-pkg[^]*exit=1\n$/);
    assert.ok(performance.now() - t1 < 15000, 'npm gave up at once');
  });
});

describe('fetch network: headers added outside the box, and an allowlist', { skip }, () => {
  const SECRET = `sk-h5box-${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 24)}`;
  let t: TestKernel;
  let api: http.Server;
  let other: http.Server;
  const seen: string[] = [];
  const otherSaw: string[] = [];
  const records: import('../../src/kernel/net/backend.ts').NetRecord[] = [];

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
          },
          allow: ['api.test', 'site.test'],
          onRequest: (r) => records.push(r),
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

  it('never saves the bundle it extends, nor anything of this boot\'s authority; nor a whiteout for a file a mount covers; takes in the box\'s own authorities', async () => {
    const { bootH5Box, mountImage, MemoryPersistStore } = await import('../../src/node/index.ts');
    const own = await CertAuthority.create();
    const { rootfsImage } = await import('./helpers.ts');
    const store = new MemoryPersistStore();
    const { box, kernel } = bootH5Box({ persistStore: store, network: { fetch: { fetch: browserFetch(ORIGIN, (u) => `http://127.0.0.1:${portOf(api)}${u.pathname}`) } } });
    try {
      await mountImage(kernel, await rootfsImage());
      await box.enablePersistence('fetch', ['/']);
      let out = '';
      // Another file of the image covered by a mount is not taken for removed either.
      await box.run('/bin/sh', ['-c', 'curl -sS https://api.test/plain && echo mine > /root/mine.txt && echo other > /tmp/other && mount -o bind /tmp/other /etc/profile && cat /etc/profile'], { onStdout: (d) => (out += new TextDecoder().decode(d)) });
      assert.equal(out, 'not authorized\ndone\nother\n');
      await box.sync();
      const paths = [...store.records.keys()];
      assert.ok(paths.includes('/root/mine.txt'), 'persistence works');
      assert.ok(!paths.some((p) => p.startsWith('/etc/') || p.startsWith('/run')), paths.join(' '));
      const ca = new TextDecoder().decode(await kernel.readFile('/run/h5box/fetch-ca.crt'));
      for (const r of store.records.values()) assert.ok(!r.data || !new TextDecoder().decode(r.data).includes(ca.split('\n')[1]), r.path);
      // The box's own authority, where Debian keeps them: saved as a file, in the bundle from the next boot on.
      await box.run('/bin/sh', ['-c', `mkdir -p /usr/local/share/ca-certificates && echo '${own.cert}' > /usr/local/share/ca-certificates/mine.crt && echo junk > /usr/local/share/ca-certificates/junk.crt`]);
      await box.sync();
      assert.ok(store.records.has('/usr/local/share/ca-certificates/mine.crt'));
    } finally {
      await box.shutdown();
    }
    const next = bootH5Box({ persistStore: store, network: { fetch: { fetch: browserFetch(ORIGIN, () => 'http://127.0.0.1:1/') } } });
    try {
      await mountImage(next.kernel, await rootfsImage());
      await next.box.enablePersistence('fetch', ['/']);
      await next.box.run('/bin/true', []);
      const bundle = new TextDecoder().decode(await next.kernel.readFile('/etc/ssl/certs/ca-certificates.crt'));
      const ca = new TextDecoder().decode(await next.kernel.readFile('/run/h5box/fetch-ca.crt'));
      assert.ok(bundle.endsWith(`\n${own.cert.trim()}\n\n${ca.trim()}\n`), bundle.slice(-2000));
      assert.ok(!bundle.includes('junk'));
    } finally {
      await next.box.shutdown();
    }
  });

  it('hosts outside the allowlist are refused, at connect and after a redirect', async () => {
    const r = await curl('https://other.test/');
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Failed to connect to other\.test/);
    const away = await curl('-i', 'https://site.test/away');
    assert.match(away.stdout, /^HTTP\/1\.1 403 Forbidden\r\n[^]*other\.test, which is not in the allowlist/);
    // On the record: the requests made with the key (injected), and the refusals.
    const brief = records.map((r) => `${r.kind} ${r.host} ${r.status ?? '-'} ${r.route}`);
    assert.ok(brief.includes('http api.test 200 injected'), brief.join('\n'));
    assert.ok(brief.includes('connect other.test - refused'), brief.join('\n'));
    assert.ok(brief.includes('http site.test 403 refused'), brief.join('\n'));
  });
});

describe('fetch network: a handler by host, beside headers added and fetch()', { skip }, () => {
  const TOKEN = `session-${createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 16)}`;
  let t: TestKernel;
  let server: http.Server;
  /** What the server got: "METHOD /host/path x-session authorization [body]". */
  const saw: string[] = [];
  /** What the handlers got: "name METHOD URL". */
  const handled: string[] = [];
  const records: import('../../src/kernel/net/backend.ts').NetRecord[] = [];
  const route = (u: URL): string => `http://127.0.0.1:${portOf(server)}/${u.hostname}${u.pathname}${u.search}`;
  /** The embedder's code for a host: adds a header the box never sees, and answers with what it got. */
  const handler = (name: string) => async (req: Request): Promise<Response> => {
    handled.push(`${name} ${req.method} ${req.url}`);
    if (req.url.endsWith('/boom')) throw new Error('no session for this user');
    const headers = new Headers(req.headers);
    headers.set('X-Session', TOKEN);
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();
    const res = await fetch(route(new URL(req.url)), { method: req.method, headers, body, signal: req.signal });
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  before(async () => {
    server = await serve({ origin: true, preflight: 'authorization' }, (req, body, res) => {
      saw.push(`${req.method} ${req.url} ${req.headers['x-session'] ?? '-'} ${req.headers.authorization ?? '-'}${body.length ? ` ${body}` : ''}`);
      res.setHeader('Content-Type', 'text/plain');
      res.end(`hello ${req.url}\n`);
    });
    const { boot, APPS_DIR: apps } = await import('./helpers.ts');
    t = boot({
      kernel: {
        network: {
          fetch: {
            fetch: browserFetch(ORIGIN, route),
            handler: { 'own.test': handler('own'), '*.corp.test': handler('corp'), 'git.corp.test': handler('git') },
            inject: { 'api.test': { Authorization: `Bearer ${TOKEN}` } },
          },
          allow: ['own.test', '*.corp.test', 'api.test', 'plain.test'],
          onRequest: (r) => records.push(r),
        },
      },
    });
    const { installFile } = await import('../../src/node/index.ts');
    installFile(t.kernel, join(apps, 'ca-certificates.crt'), '/etc/ssl/certs/ca-certificates.crt', 0o644);
  });

  after(() => {
    t?.stop();
    server?.close();
  });

  const curl = async (...args: string[]): Promise<string> => {
    const r = await t.exec(['/usr/bin/curl', '-sS', ...args], { env: ENV });
    assert.equal(r.code, 0, `curl ${args.join(' ')}: exit ${r.code}\n${r.stderr}`);
    return r.stdout;
  };

  it('the table\'s hosts reach their handler (the name before a pattern), which adds its own headers; the other hosts go to fetch() as before', async () => {
    assert.equal(await curl('https://own.test/a'), 'hello /own.test/a\n');
    assert.equal(await curl('-d', 'data', 'https://wiki.corp.test/b'), 'hello /wiki.corp.test/b\n');
    assert.equal(await curl('https://git.corp.test/c'), 'hello /git.corp.test/c\n');
    assert.equal(await curl('https://plain.test/d'), 'hello /plain.test/d\n');
    assert.equal(await curl('https://api.test/e'), 'hello /api.test/e\n');
    assert.deepEqual(handled, ['own GET https://own.test/a', 'corp POST https://wiki.corp.test/b', 'git GET https://git.corp.test/c']);
    assert.deepEqual(saw, [
      `GET /own.test/a ${TOKEN} -`,
      `POST /wiki.corp.test/b ${TOKEN} - data`,
      `GET /git.corp.test/c ${TOKEN} -`,
      'GET /plain.test/d - -',
      `GET /api.test/e - Bearer ${TOKEN}`,
    ]);
    // A handler that fails: the program gets a 403 that says so.
    assert.match(await curl('-i', 'https://wiki.corp.test/boom'), /^HTTP\/1\.1 403 Forbidden\r\n[^]*failed in the embedder's handler for wiki\.corp\.test: no session for this user/);
  });

  it('the host the program connected to decides, not the name it says (Host, SNI)', async () => {
    handled.length = 0;
    saw.length = 0;
    assert.equal(await curl('-H', 'Host: own.test', 'https://plain.test/f'), 'hello /plain.test/f\n');
    // To plain.test's address, while naming own.test in the handshake and the request.
    const ip = await curl('-o', '/dev/null', '-w', '%{remote_ip}', 'https://plain.test/ip');
    assert.equal(await curl('-k', '--resolve', `own.test:443:${ip}`, 'https://own.test/g'), 'hello /plain.test/g\n');
    assert.deepEqual(handled, []);
    assert.deepEqual(saw, ['GET /plain.test/f - -', 'GET /plain.test/ip - -', 'GET /plain.test/g - -']);
  });

  it('keeps to the allowlist, and records each request\'s route', async () => {
    const r = await t.exec(['/usr/bin/curl', '-sS', 'https://other.test/'], { env: ENV });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /Failed to connect to other\.test/);
    const brief = records.map((r) => `${r.kind} ${r.host} ${r.status ?? '-'} ${r.route}`);
    for (const line of ['http own.test 200 handler', 'http wiki.corp.test 200 handler', 'http git.corp.test 200 handler', 'http wiki.corp.test 403 failed', 'http plain.test 200 direct', 'http api.test 200 injected', 'connect other.test - refused']) {
      assert.ok(brief.includes(line), `${line}:\n${brief.join('\n')}`);
    }
  });

  it('boot fails for a table host the allowlist does not have, and for a host both in the table and in inject', async () => {
    const { bootH5Box } = await import('../../src/node/index.ts');
    const fn = async () => new Response('');
    assert.throws(() => bootH5Box({ network: { fetch: { handler: { 'own.test': fn } }, allow: ['plain.test'] } }), (err: Error) => err instanceof TypeError && /a handler is given for own\.test, which the allowlist does not have/.test(err.message));
    assert.throws(() => bootH5Box({ network: { fetch: { handler: { '*.corp.test': fn }, inject: { 'git.corp.test': { Authorization: 'x' } } } } }), (err: Error) => err instanceof TypeError && /\*\.corp\.test \(handler\) and git\.corp\.test \(inject\)/.test(err.message));
  });
});

describe('the allowlist through a gateway: the kernel at connect, the gateway by --allow-host', { skip: !hasApp('curl') && 'needs curl in demo/apps' }, () => {
  let t: TestKernel;
  let web: http.Server;
  let gateway: Awaited<ReturnType<typeof import('../../gateway/server.ts').startGateway>>;
  const logged: string[] = [];
  const records: string[] = [];

  before(async () => {
    const { startGateway } = await import('../../gateway/server.ts');
    web = await serve({ origin: false }, (req, _body, res) => res.end(`hello ${req.headers.host}\n`));
    gateway = await startGateway({
      port: 0,
      token: 'allow',
      allowPrivate: true,
      lookup: async (name) => (name.endsWith('.test') ? '127.0.0.1' : Promise.reject(new Error('not found'))),
      // The gateway lets through less than the kernel does: gw-only.test only by the kernel.
      allowHosts: ['ok.test', '*.cdn.test'],
      log: (line) => logged.push(line),
    });
    const { boot } = await import('./helpers.ts');
    t = boot({ kernel: { network: { wisp: gateway.url, allow: ['ok.test', '*.cdn.test', 'gw-only.test'], onRequest: (r) => records.push(`${r.host} ${r.route}`) } } });
  });

  after(async () => {
    t?.stop();
    await gateway?.close();
    web?.close();
  });

  const curl = (host: string) => t.exec(['/usr/bin/curl', '-sS', `http://${host}:${portOf(web)}/`], { env: ENV });

  it('reaches the hosts both allow; the kernel refuses the others before the gateway hears of them; the gateway refuses what only the kernel allows', async () => {
    assert.equal((await curl('ok.test')).stdout, `hello ok.test:${portOf(web)}\n`);
    assert.equal((await curl('a.cdn.test')).stdout, `hello a.cdn.test:${portOf(web)}\n`);
    const kernel = await curl('other.test');
    assert.notEqual(kernel.code, 0);
    assert.match(kernel.stderr, /Failed to connect to other\.test/);
    assert.ok(!logged.some((l) => l.includes('other.test')), 'the gateway never saw it');
    const both = await curl('gw-only.test');
    assert.notEqual(both.code, 0);
    assert.ok(logged.some((l) => /refused .* to gw-only\.test:\d+: not an allowed host/.test(l)), logged.join('\n'));
    // Each connection is on the record, with how it went.
    assert.deepEqual(records, ['ok.test gateway', 'a.cdn.test gateway', 'other.test refused', 'gw-only.test gateway']);
  });

  it('the kernel\'s own listeners hear the same records, without the embedder (NetStack.onRecord)', async () => {
    const heard: string[] = [];
    const stop = t.kernel.net.onRecord((r) => heard.push(`${r.kind} ${r.host} ${r.route}`));
    t.kernel.net.onRecord(() => {
      throw new Error('a listener that fails changes nothing');
    });
    assert.equal((await curl('ok.test')).code, 0);
    stop();
    await curl('a.cdn.test');
    assert.deepEqual(heard, ['connect ok.test gateway']);
  });
});
