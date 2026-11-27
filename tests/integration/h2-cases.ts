// HTTP/2 for curl and git in a box: servers outside the box made with Node's
// own http2 module (nghttp2), and the cases as BusyBox shell scripts with the
// exact output each prints. tests/integration/outnet-h2.test.ts runs them with
// the direct backend and through the Wisp gateway, tests/e2e/steps/43-curl-h2.mjs
// in the browser.
//
// Three listeners share one handler: TLS with ALPN (h2, and HTTP/1.1 for
// clients that ask for it), plain HTTP/2 for clients with prior knowledge
// (h2c), and plain HTTP/1.1 that switches to h2c on `Upgrade: h2c`. Node does
// not implement that upgrade, so a shim answers 101 and hands the connection
// to the plain HTTP/2 server with the upgraded request as stream 1. Paths
// outside /h2/ are passed on to an HTTP/1.1 upstream (the fixture's BusyBox
// httpd with git http-backend, see outsideServers in http-box.ts): git talks
// HTTP/2 to the front, the repository stays in a box.

import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import type { AddressInfo, Server, Socket } from 'node:net';
import { gzipSync } from 'node:zlib';
import { NET_DIR, type NetCase } from './http-cases.ts';
import { BOX_CERT, BOX_KEY } from './tls-fixture.ts';

type Req = http.IncomingMessage | http2.Http2ServerRequest;
/** What the handler uses of a response: the same in http and in http2's compatibility API. */
interface Res extends NodeJS.WritableStream {
  writeHead(status: number, headers?: http.OutgoingHttpHeaders): unknown;
  addTrailers(headers: http.OutgoingHttpHeaders): void;
}

/** The body of /h2/big: incompressible, larger than curl's HTTP/2 windows (10 MiB) and the sockets' buffers together. */
export const H2_BIG = 32 * 1024 * 1024;

export interface H2Servers {
  /** Base URLs as a box sees them: TLS (by a name in BOX_CERT), h2c with prior knowledge, HTTP/1.1 with the upgrade. */
  tls: string;
  h2c: string;
  upgrade: string;
  close(): Promise<void>;
}

/**
 * Starts the three listeners on this machine's loopback. `upstream`: where
 * other paths go, an http:// URL on this machine. The box must resolve
 * box.test (BOX_CERT's name) to this machine, as outsideServers' resolve() does.
 */
export async function startH2Servers(opts: { upstream: string }): Promise<H2Servers> {
  const handler = h2Handler(new URL(opts.upstream));
  const tls = http2.createSecureServer({ key: BOX_KEY, cert: BOX_CERT, allowHTTP1: true }, handler);
  const h2c = http2.createServer(handler);
  const upgrade = http.createServer(handler);
  upgrade.on('upgrade', (req: http.IncomingMessage, socket: Socket, head: Buffer) => upgradeToH2c(req, socket, head, h2c));
  const sockets = new Set<Socket>();
  const servers: Server[] = [tls, h2c, upgrade];
  for (const s of servers) {
    s.on('connection', (c: Socket) => sockets.add(c.on('close', () => sockets.delete(c))));
    await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  }
  const [t, c, u] = servers.map((s) => (s.address() as AddressInfo).port);
  return {
    tls: `https://box.test:${t}`,
    h2c: `http://10.0.2.2:${c}`,
    upgrade: `http://10.0.2.2:${u}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
    },
  };
}

/**
 * Shell variables for the cases, after http-cases.ts' netVars(): the servers, the CA of the TLS one and $RUN,
 * new for every script (a box's process IDs repeat from box to box, so $$ does not tell runs apart).
 */
export function h2Vars(s: H2Servers): string {
  const run = randomBytes(6).toString('hex');
  return [`H2='${s.tls}'`, `H2C='${s.h2c}'`, `UP='${s.upgrade}'`, `H2CA=${H2_CA}`, `RUN=${run}`, ''].join('\n');
}

/** Where the box keeps the TLS server's certificate (self-signed, so it is its own CA). */
export const H2_CA = `${NET_DIR}/h2ca.crt`;
export const H2_CA_PEM = BOX_CERT;

const lines = (...l: string[]): string => [...l, ''].join('\n');

/** curl's checks. Every script runs with `set -e` after netVars() and h2Vars(). */
export const CURL_H2_CASES: NetCase[] = [
  {
    name: 'HTTPS: HTTP/2 by ALPN by default, HTTP/1.1 on request, --http2 falls back where there is only HTTP/1.1',
    browser: 'HTTP/2 ALPN negotiation over browser Wisp WebSocket gateway',
    script: `
      curl -sS --cacert "$H2CA" -w '%{http_version}\\n' "$H2/h2/proto"
      curl -sS --cacert "$H2CA" -I -o $T/head "$H2/h2/proto"
      head -1 $T/head | cut -d' ' -f1,2
      curl -sS --cacert "$H2CA" --http1.1 -w '%{http_version}\\n' "$H2/h2/proto"
      # BusyBox httpd ignores the Upgrade header; tlsproxy offers no ALPN.
      curl -sS --http2 -o /dev/null -w '%{http_version}\\n' "$HTTP/hello.txt"
      curl -sS --http2 --cacert "$CA" -o /dev/null -w '%{http_version}\\n' "$HTTPS/hello.txt"
    `,
    expected: lines('HTTP/2.0 https', '2', 'HTTP/2 200', 'HTTP/1.1 https', '1.1', '1.1', '1.1'),
  },
  {
    name: 'clear text: HTTP/2 with prior knowledge (h2c), and the upgrade from HTTP/1.1',
    script: `
      curl -sS --http2-prior-knowledge -w '%{http_version}\\n' "$H2C/h2/proto"
      curl -sS --http2 -w '%{http_version}\\n' "$UP/h2/proto"
      curl -sS -w '%{http_version}\\n' "$UP/h2/proto"
    `,
    expected: lines('HTTP/2.0 http', '2', 'HTTP/2.0 http', '2', 'HTTP/1.1 http', '1.1'),
  },
  {
    // The server answers only when all six wait at once: they were in flight together.
    name: 'six requests at once on one connection (--parallel)',
    browser: 'Multiplexed parallel HTTP/2 streams over browser Wisp WebSocket gateway',
    script: `
      curl -sS --cacert "$H2CA" --parallel --parallel-max 10 -o "$T/p#1" "$H2/h2/barrier?n=6&i=[1-6]"
      cat $T/p1 $T/p2 $T/p3 $T/p4 $T/p5 $T/p6 > $T/p
      cut -d' ' -f1 $T/p | sort -u | wc -l | tr -d ' '
      cut -d' ' -f2 $T/p | sort -u | wc -l | tr -d ' '
    `,
    expected: lines('1', '6'),
  },
  {
    // The slow reader stops reading for 3 s: its window runs out and the server has to wait.
    name: 'large bodies: 32 MiB down and up, a reader that falls behind',
    script: `
      curl -sS --cacert "$H2CA" -o $T/h2big "$H2/h2/big"
      sum=$(sha256sum $T/h2big | cut -d' ' -f1)
      test "$sum" = "$(curl -sS --cacert "$H2CA" "$H2/h2/big.sha256")" && echo download-ok
      test "$(curl -sS --cacert "$H2CA" --data-binary @$T/h2big "$H2/h2/sum")" = "${H2_BIG} $sum" && echo upload-ok
      rm -f $T/h2big
      got=$(curl -sS --cacert "$H2CA" "$H2/h2/big?watch=$RUN" | { sleep 3; sha256sum; } | cut -d' ' -f1)
      test "$got" = "$sum" && echo slow-reader-ok
      curl -sS --cacert "$H2CA" "$H2/h2/waited?watch=$RUN&ms=1000"
    `,
    expected: lines('download-ok', 'upload-ok', 'slow-reader-ok', 'waited'),
  },
  {
    name: 'the server ends a stream or the connection: RST_STREAM, REFUSED_STREAM, GOAWAY',
    script: `
      curl -sS --cacert "$H2CA" -o /dev/null "$H2/h2/rst" 2>$T/err || echo "rst=$?"
      cat $T/err
      # A refused stream was not processed: curl asks again (the server refuses only the first time).
      curl -sS --cacert "$H2CA" "$H2/h2/refused?key=$RUN" | sed 's/^conn=[0-9]* //'
      # The message varies with what curl notices first (a write to the closed connection may fail).
      curl -v -sS --cacert "$H2CA" -o /dev/null "$H2/h2/goaway" 2>$T/err || echo "goaway=$?"
      grep 'received GOAWAY, error=11' $T/err
      # After a GOAWAY without an error the next request goes on a new connection.
      curl -sS --cacert "$H2CA" "$H2/h2/bye" "$H2/h2/conn" > $T/bye
      test "$(sed -n '1s/ .*//p' $T/bye)" != "$(sed -n '2s/ .*//p' $T/bye)" && sed -n '2s/^conn=[0-9]* //p' $T/bye
    `,
    expected: lines(
      'rst=92',
      'curl: (92) HTTP/2 stream 1 reset by server (error 0x2 INTERNAL_ERROR)',
      'retried',
      'goaway=18',
      '* received GOAWAY, error=11, last_stream=1',
      'stream=1',
    ),
  },
  {
    name: 'trailers and gzip over HTTP/2',
    script: `
      curl -sS --cacert "$H2CA" -D $T/h "$H2/h2/trailers"
      tr -d '\\r' < $T/h | grep '^x-checksum:'
      curl -sS --cacert "$H2CA" --compressed -D $T/h "$H2/h2/gzip" | uniq
      tr -d '\\r' < $T/h | grep '^content-encoding:'
    `,
    expected: lines(
      'body before the trailers',
      'x-checksum: sha256-of-nothing',
      'compressed over HTTP/2',
      'content-encoding: gzip',
    ),
  },
];

/**
 * git through the TLS server to the fixture's repository, after
 * GIT_HTTP_LAYOUT (http-cases.ts). Pushes of more than http.postBuffer (1 MiB)
 * have no length: chunks over HTTP/1.1, DATA frames until END_STREAM over
 * HTTP/2 (the server tells how they arrived).
 */
export const GIT_H2_CASES: NetCase[] = [
  {
    name: 'git clone, push and fetch over HTTP/2; http.version=HTTP/1.1 goes back',
    browser: 'git-remote-http over HTTP/2 through Wisp gateway (docs/testing.md: WebKit 43-curl-h2 timeout)',
    script: `
      cd "$T" && rm -rf g2 g2b
      GIT_TRACE_CURL=$T/clone.trace git -c http.sslCAInfo="$H2CA" clone -q "$H2/cgi-bin/git/repo.git" g2
      grep -q 'Recv header: HTTP/2 200' $T/clone.trace && echo clone-h2
      git -C g2 log --format=%s | tail -1
      git -c http.sslCAInfo="$H2CA" clone -q "$H2/cgi-bin/git/repo.git" g2b
      git -C g2 config http.sslCAInfo "$H2CA"
      git -C g2b config http.sslCAInfo "$H2CA"
      echo "$RUN" > g2/h2.txt; git -C g2 add h2.txt; git -C g2 commit -q -m 'over HTTP/2'
      GIT_TRACE_CURL=$T/push.trace git -C g2 push -q origin main
      grep -q 'Send header: POST /cgi-bin/git/repo.git/git-receive-pack HTTP/2' $T/push.trace && echo push-h2
      GIT_TRACE_CURL=$T/fetch.trace git -C g2b fetch -q
      grep -q 'Recv header: HTTP/2 200' $T/fetch.trace && echo fetch-h2
      test "$(git -C g2b rev-parse origin/main)" = "$(git -C g2 rev-parse HEAD)" && echo fetched
      GIT_TRACE_CURL=$T/v1.trace git -C g2b -c http.version=HTTP/1.1 ls-remote origin > /dev/null
      grep -q 'Recv header: HTTP/1.1 200' $T/v1.trace && ! grep -q 'HTTP/2' $T/v1.trace && echo http1.1-on-request
    `,
    expected: lines('clone-h2', 'initial', 'push-h2', 'fetch-h2', 'fetched', 'http1.1-on-request'),
  },
  {
    name: 'git push of more than http.postBuffer: DATA frames over HTTP/2, chunks over HTTP/1.1',
    script: `
      cd $T/g2
      head -c 3145728 /dev/urandom > big1.bin; git add big1.bin; git commit -q -m 'big over HTTP/2'
      git push -q origin main
      head -c 3145728 /dev/urandom > big2.bin; git add big2.bin; git commit -q -m 'big over HTTP/1.1'
      git -c http.version=HTTP/1.1 push -q origin main
      curl -sS --cacert "$H2CA" "$H2/h2/posts"
      test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$(git rev-parse HEAD)" && echo pushed
      git -C $T/g2b pull -q --ff-only && git -C $T/g2b log -1 --format=%s
    `,
    expected: lines('HTTP/2.0 streamed big', 'HTTP/1.1 chunked big', 'pushed', 'big over HTTP/1.1'),
  },
];

/**
 * Times what HTTP/2 changes, one curl run each as the host sees it (the start
 * of the shell and curl included): 20 small requests over HTTP/1.1 one after
 * the other against HTTP/2 all at once on one connection, and a 32 MiB
 * download over TLS and in clear text with each protocol. `sh` runs a script
 * (after h2Vars()) and fails unless it succeeds. Returns a line for the log.
 */
export async function h2Bench(sh: (script: string) => Promise<unknown>): Promise<string> {
  const runs: [string, string][] = [
    ['20 small: HTTP/1.1 in turn', `curl -sS --cacert "$H2CA" --http1.1 "$H2/h2/conn?i=[1-20]" > /dev/null`],
    ['HTTP/2 --parallel', `curl -sS --cacert "$H2CA" --parallel "$H2/h2/conn?i=[1-20]" > /dev/null`],
    ['32 MiB over TLS: HTTP/1.1', `curl -sS --cacert "$H2CA" --http1.1 -o /dev/null "$H2/h2/big"`],
    ['HTTP/2', `curl -sS --cacert "$H2CA" -o /dev/null "$H2/h2/big"`],
    ['32 MiB in clear text: HTTP/1.1', `curl -sS -o /dev/null "$UP/h2/big"`],
    ['h2c', `curl -sS --http2-prior-knowledge -o /dev/null "$H2C/h2/big"`],
  ];
  const out: string[] = [];
  for (const [what, script] of runs) {
    const t0 = performance.now();
    await sh(script);
    out.push(`${what} ${Math.round(performance.now() - t0)} ms`);
  }
  return out.join(', ');
}

function h2Handler(upstream: URL): (req: Req, res: Res) => void {
  const big = randomBytes(H2_BIG);
  const bigSum = createHash('sha256').update(big).digest('hex');
  // Connections by the order of their first request, so that a box can tell them apart.
  const conns = new WeakMap<object, number>();
  let connCount = 0;
  const connOf = (req: Req): number => {
    const key = 'stream' in req ? req.stream.session : req.socket;
    let id = conns.get(key!);
    if (id === undefined) conns.set(key!, (id = ++connCount));
    return id;
  };
  let barrier: (() => void)[] = [];
  /** The longest wait for the client to take more of /h2/big?watch=<name>, in ms. */
  const waits = new Map<string, number>();
  /** How large request bodies passed on to the upstream arrived: protocol, framing, size. */
  let posts: string[] = [];
  const refused = new Set<string>();

  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://h2.test');
    const send = (text: string, status = 200): void => {
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(text);
    };
    const stream = 'stream' in req ? req.stream : null;
    switch (url.pathname) {
      case '/h2/proto':
        return send(`HTTP/${req.httpVersion} ${stream ? req.headers[':scheme'] : 'encrypted' in req.socket ? 'https' : 'http'}\n`);
      case '/h2/conn':
        return send(`conn=${connOf(req)} stream=${stream?.id ?? '-'}\n`);
      case '/h2/barrier': {
        // Answers once n requests wait here at the same time: they were in flight together.
        const n = Number(url.searchParams.get('n'));
        const answer = (): void => send(`conn=${connOf(req)} stream=${stream?.id ?? '-'}\n`);
        const timer = setTimeout(() => {
          barrier = barrier.filter((f) => f !== answer);
          send('alone\n', 504);
        }, 10000);
        barrier.push(answer);
        if (barrier.length >= n) for (const f of barrier.splice(0)) f();
        res.on('finish', () => clearTimeout(timer));
        return;
      }
      case '/h2/big': {
        const name = url.searchParams.get('watch');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': H2_BIG });
        let closed = false;
        res.on('close', () => (closed = true));
        (async () => {
          let longest = 0;
          for (let at = 0; at < H2_BIG && !closed; at += 65536) {
            if (!res.write(big.subarray(at, at + 65536))) {
              const t0 = performance.now();
              await new Promise<void>((resolve) => {
                const done = (): void => {
                  res.off('drain', done).off('close', done);
                  resolve();
                };
                res.on('drain', done).on('close', done);
              });
              longest = Math.max(longest, performance.now() - t0);
            }
          }
          res.end();
          if (name) waits.set(name, longest);
        })();
        return;
      }
      case '/h2/big.sha256':
        return send(`${bigSum}\n`);
      case '/h2/waited': {
        // Whether the server had to wait at least `ms` for the client to read on (flow control).
        const longest = waits.get(url.searchParams.get('watch') ?? '');
        return send(longest === undefined ? 'unknown\n' : longest >= Number(url.searchParams.get('ms')) ? 'waited\n' : `${Math.round(longest)} ms\n`);
      }
      case '/h2/sum':
        return void body(req).then((b) => send(`${b.length} ${createHash('sha256').update(b).digest('hex')}\n`));
      case '/h2/trailers':
        res.writeHead(200, { 'content-type': 'text/plain', trailer: 'x-checksum' });
        res.write('body before the trailers\n');
        res.addTrailers({ 'x-checksum': 'sha256-of-nothing' });
        return void res.end();
      case '/h2/gzip': {
        const text = 'compressed over HTTP/2\n'.repeat(4);
        if (!/\bgzip\b/.test(String(req.headers['accept-encoding']))) return send(text);
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        return void res.end(gzipSync(text));
      }
      case '/h2/rst':
        // Part of the body, then RST_STREAM with INTERNAL_ERROR.
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('part of it\n');
        return void setTimeout(() => stream?.close(http2.constants.NGHTTP2_INTERNAL_ERROR), 100);
      case '/h2/refused': {
        // RST_STREAM with REFUSED_STREAM before any response, once per `key`: the client may retry.
        const key = url.searchParams.get('key') ?? '';
        if (stream && !refused.has(key)) {
          refused.add(key);
          return void stream.close(http2.constants.NGHTTP2_REFUSED_STREAM);
        }
        return send(`conn=${connOf(req)} retried\n`);
      }
      case '/h2/goaway':
        // Part of the body, then GOAWAY with ENHANCE_YOUR_CALM, and the connection ends. (The GOAWAY that
        // destroy(undefined, code) sends says NO_ERROR, so the one with the code goes first.)
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('part of it\n');
        return void setTimeout(() => {
          stream?.session?.goaway(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM, stream.id);
          setTimeout(() => stream?.session?.destroy(), 100);
        }, 100);
      case '/h2/bye':
        // GOAWAY without an error, naming this stream the last, then the whole response: the next
        // request needs a new connection. (Sent after the response, it may come too late: the client
        // has its next stream open by then.)
        stream?.session?.goaway(http2.constants.NGHTTP2_NO_ERROR, stream.id);
        res.on('finish', () => stream?.session?.close());
        return send(`conn=${connOf(req)} bye\n`);
      case '/h2/posts': {
        const text = posts.join('');
        posts = [];
        return send(text);
      }
    }
    // Anything else: to the upstream, the request body whole and with its length (BusyBox httpd takes no chunks).
    body(req).then(
      (b) => {
        if (req.method === 'POST' && b.length > 1 << 20) {
          const framing = req.headers['content-length'] ? 'length' : (req.headers['transfer-encoding'] ?? 'streamed');
          posts.push(`HTTP/${req.httpVersion} ${framing} big\n`);
        }
        const headers: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (!k.startsWith(':') && !HOP_BY_HOP.has(k)) headers[k] = v;
        }
        headers['content-length'] = b.length;
        const out = http.request(
          { host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers },
          (up) => {
            const back: http.OutgoingHttpHeaders = {};
            for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(k)) back[k] = v;
            res.writeHead(up.statusCode ?? 502, back);
            up.pipe(res);
          },
        );
        out.on('error', () => send('upstream failed\n', 502));
        out.end(b);
      },
      () => {},
    );
  };
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'http2-settings', 'host', 'te']);

function body(req: Req): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * HTTP/1.1 to h2c (RFC 7540 3.2): answer 101, wait for the client's preface
 * and SETTINGS, then give the connection to the HTTP/2 server with the
 * upgraded request put in as stream 1's HEADERS (END_STREAM: it had no body)
 * right after them. The fields are literals without indexing, so the
 * server's HPACK table stays what the client's encoder assumes.
 */
function upgradeToH2c(req: http.IncomingMessage, socket: Socket, head: Buffer, h2c: http2.Http2Server): void {
  if (req.headers.upgrade?.toLowerCase() !== 'h2c') return void socket.destroy();
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n');
  const fields: [string, string][] = [
    [':method', req.method ?? 'GET'],
    [':scheme', 'http'],
    [':authority', req.headers.host ?? ''],
    [':path', req.url ?? '/'],
  ];
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k) && typeof v === 'string') fields.push([k, v]);
  }
  const block = Buffer.concat(
    fields.map(([k, v]) => {
      if (k.length > 126 || v.length > 126) throw new Error(`${k}: too long for a one-byte HPACK length`);
      return Buffer.concat([Buffer.from([0, k.length]), Buffer.from(k), Buffer.from([v.length]), Buffer.from(v)]);
    }),
  );
  const frame = Buffer.alloc(9);
  frame.writeUIntBE(block.length, 0, 3);
  frame[3] = 0x1; // HEADERS
  frame[4] = 0x5; // END_STREAM | END_HEADERS
  frame.writeUInt32BE(1, 5);
  const PREFACE = 24;
  let got = head;
  const onData = (chunk: Buffer): void => {
    got = Buffer.concat([got, chunk]);
    if (got.length < PREFACE + 9) return;
    const settingsEnd = PREFACE + 9 + got.readUIntBE(PREFACE, 3);
    if (got.length < settingsEnd) return;
    socket.off('data', onData);
    socket.pause();
    socket.unshift(Buffer.concat([got.subarray(0, settingsEnd), frame, block, got.subarray(settingsEnd)]));
    h2c.emit('connection', socket);
  };
  socket.on('data', onData);
  onData(Buffer.alloc(0));
}
