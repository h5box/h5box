// The fetch network: HTTP, HTTPS and WebSocket out of the box through the
// host's own fetch() and WebSocket, with no gateway (docs/fetch-network.md).
//
// Programs open TCP connections as usual; the bytes they send decide what
// happens. A connection that starts with a TLS record (0x16) goes to a TLS
// terminator: tlsproxy, a program of the box, run as the kernel's helper
// (one per server name and port, in a worker of its own, so that no
// cryptography runs on the kernel's thread). Its certificate for the name is
// signed by this boot's authority (certs.ts), which programs trust through
// environment(). It hands the decrypted bytes to FETCH_ADDRESS, port k, which
// stands for "https://<that host>:<port>". A connection that starts with an
// HTTP request line is HTTP itself. Either way HttpBridge reads the requests,
// makes each one with fetch() (whole body first: browsers cannot stream a
// request body over HTTP/1.1), and writes the response back as HTTP/1.1,
// framed again (the browser has decoded it): chunked, or up to the close. A WebSocket handshake opens a
// WebSocket and relays messages as frames. Anything else is reset.
//
// The browser applies CORS: a server that does not allow cross-origin
// requests is unreachable (a 403 that says why), cookies are never sent, and
// which headers go out and come back is in fetch-rules.ts. A CORS proxy
// (`proxy`) takes over the requests the browser may not make directly.

import { parseClientHello } from '../../shared/tls-hello.ts';
import {
  OP_BINARY,
  OP_CLOSE,
  OP_CONTINUATION,
  OP_PING,
  OP_PONG,
  OP_TEXT,
  encodeFrame,
  parseClientFrame,
} from '../../shared/wsframe.ts';
import { FETCH_ADDRESS, HOST_ADDRESS, HOST_LOOPBACK } from './addr.ts';
import { NetError, type BackendKernel, type NetBackend, type NetConnection, type NetRecord, type NetSink } from './backend.ts';
import { CertAuthority } from './certs.ts';
import {
  CONTINUE,
  RequestParser,
  chunk,
  hasBody,
  header,
  responseHead,
  textResponse,
  type Parsed,
  type RequestHead,
} from './fetch-http.ts';
import { canonicalHost } from '../../shared/hosts.ts';
import { anyHostMatches, checkEmbedderHosts, needsPreflight, proxied, refusalHint, requestHeaders, responseHeaders, unproxied } from './fetch-rules.ts';
import type { HostConnection } from './http.ts';

/** What the bridge reads of a response: fetch()'s Response has it all. */
export interface FetchResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Iterable<[string, string]>;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly url: string;
  readonly redirected: boolean;
  readonly type: string;
}

/** fetch() itself, or something with its signature (a CORS-checking stand-in in tests). */
export type FetchFunction = (url: string, init: RequestInit) => Promise<FetchResponse>;

/** The part of a WebSocket the bridge uses. */
export interface WebSocketLike {
  binaryType: string;
  readonly protocol: string;
  readonly bufferedAmount: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface FetchNetOptions {
  /** Makes the requests. Default: the host's fetch(). */
  fetch?: FetchFunction;
  /** Opens WebSockets. Default: the host's WebSocket. */
  webSocket?: (url: string, protocols: string[]) => WebSocketLike;
  /**
   * A CORS proxy for what the browser may not request directly: "{url}" is
   * replaced by the encoded URL, else the URL is appended. Requests go
   * direct first; a GET or HEAD, or one that a preflight stopped, is made
   * again through the proxy, and the host's later requests go there at once.
   */
  proxy?: string;
  /** Hosts (fetch-rules.ts hostMatches) whose requests get headers outside the box: never through the proxy. */
  injected?: string[];
  /** Hosts whose requests the embedder's handler makes (FetchHandlers, by host): its Response is the answer, never through the proxy. */
  handled?: string[];
  /** The embedder's handler makes every request (FetchHandlers as one function). */
  page?: boolean;
  /** The only hosts reachable through fetch() (patterns as hostMatches); others are refused. Default: all. */
  allow?: string[];
  /** The TLS terminator in the box. Default: /usr/bin/tlsproxy. */
  tlsproxy?: string;
  /**
   * `fetch` shows where a redirect leads (Node's own fetch(), redirect: 'manual'): the kernel follows redirects
   * one hop at a time, each hop's host checked against `allow` before it is asked. A browser's fetch() follows them
   * itself, and the final host is checked after it has been asked.
   */
  hops?: boolean;
}

/**
 * What a request the browser refused or could not make is answered with, the reason in the body and in
 * X-H5box-Fetch-Error. Not 502: npm retries a 5xx for about 70 s and pip for 10 s, and so they do a reset;
 * a 403 fails them at once (docs/fetch-network.md, 失败时).
 */
export const FAILURE_STATUS = 403;
/** Response header that says the answer comes from the fetch network, not from the server. */
const FAILURE_HEADER = 'X-H5box-Fetch-Error';
/** Largest request body taken (it is held whole before fetch()). */
const MAX_BODY = 128 * 1024 * 1024;
/** Largest total of request bodies buffered across all connections at once. */
const MAX_TOTAL_BODY = 128 * 1024 * 1024;
/** Request bytes taken ahead of the request being answered (pipelining). */
const INPUT_LIMIT = 1024 * 1024;
/** Most of a ClientHello waited for before it is given up on. */
const MAX_HELLO = 64 * 1024;
/** Largest WebSocket message from the box. */
const MAX_MESSAGE = 64 * 1024 * 1024;
/** WebSocket bytes waiting to be sent before the box is held back. */
const WS_SEND_LIMIT = 4 * 1024 * 1024;
const READ_SIZE = 64 * 1024;
/** Server names (and ports) with a TLS terminator running; beyond this, the least recently used one stops. */
const MAX_TERMINATORS = 32;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Where the trust in this boot's authority is put (never in a snapshot: /run). */
const RUN_DIR = '/run/h5box';
export const CA_FILE = `${RUN_DIR}/fetch-ca.crt`;
export const CA_DIR = `${RUN_DIR}/certs`;
/** Where curl, git, OpenSSL (Python) and Node look by default; this boot's authority is added there. */
export const SYSTEM_BUNDLE = '/etc/ssl/certs/ca-certificates.crt';
/** Certificates (PEM, *.crt) the bundle takes in at every boot: changes to the bundle itself are not kept. */
export const LOCAL_CAS = '/usr/local/share/ca-certificates';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY = new Uint8Array(0);

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function message(err: unknown): string {
  const e = err as { message?: string; cause?: { message?: string } } | null;
  const cause = e?.cause?.message ? ` (${e.cause.message})` : '';
  return `${e?.message ?? String(err)}${cause}`;
}

/** Whether a URL's host is this machine (which a secure page may still reach over plain HTTP). */
function loopback(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || host === '[::1]';
}

/** The statuses a redirect has, with a Location to follow (fetch()'s "redirect status"). */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** A URL as programs in the box name it: this machine's loopback is HOST_ADDRESS there. */
function boxUrl(url: string): string {
  const u = new URL(url);
  if (loopback(u.hostname)) u.hostname = HOST_ADDRESS;
  return u.href;
}

/**
 * Bytes delivered to the box's socket no faster than it reads them: send()
 * waits while `window` bytes are unread. Sends happen in the order asked.
 */
class Delivery {
  private unread = 0;
  private wake: (() => void) | null = null;
  private chain: Promise<void> = Promise.resolve();
  stopped = false;
  private readonly sink: NetSink;
  private readonly window: number;

  constructor(sink: NetSink, window: number) {
    this.sink = sink;
    this.window = window;
  }

  send(data: Uint8Array): Promise<void> {
    const next = this.chain.then(() => this.put(data));
    this.chain = next.catch(() => {});
    return next;
  }

  private async put(data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.byteLength; ) {
      if (this.stopped) throw new Error('closed');
      const room = this.window - this.unread;
      if (room <= 0) {
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      const part = data.subarray(at, at + room);
      this.unread += part.byteLength;
      at += part.byteLength;
      this.sink.onData(part);
    }
  }

  consumed(n: number): void {
    this.unread = Math.max(0, this.unread - n);
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** Bytes the box may take now. */
  get room(): number {
    return Math.max(0, this.window - this.unread);
  }

  /** Room to deliver more: resolves once the box has read some. */
  async waitRoom(): Promise<void> {
    while (!this.stopped && this.room === 0) await new Promise<void>((resolve) => (this.wake = resolve));
  }

  /** Everything queued has been delivered. */
  drained(): Promise<void> {
    return this.chain;
  }

  stop(): void {
    this.stopped = true;
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }
}

/** What a connection's requests are for: fetch()'s scheme, host and port. */
interface Origin {
  scheme: 'http' | 'https';
  host: string;
  port: number;
}

export class FetchBackend implements NetBackend {
  private readonly opts: FetchNetOptions;
  private kernel: BackendKernel | null = null;
  private ca: Promise<CertAuthority> | null = null;
  /** FETCH_ADDRESS ports: what each terminator's decrypted connections are for. */
  private readonly endpoints = new Map<number, Origin>();
  private nextEndpoint = 1;
  private readonly terminators = new Map<string, Terminator>();
  /** Origins whose requests needed the proxy: later ones go there at once. */
  private readonly needProxy = new Set<string>();
  private readonly connections = new Set<NetConnection>();
  /** Total request body bytes currently buffered across all connections. */
  private bodyBytes = 0;
  private warned = false;
  /** This boot's authority is in the system bundle. */
  private trusted = false;

  constructor(opts: FetchNetOptions = {}) {
    checkEmbedderHosts(opts);
    this.opts = opts;
  }

  attach(kernel: BackendKernel): void {
    this.kernel = kernel;
    kernel.watchHelper?.(this.opts.tlsproxy ?? '/usr/bin/tlsproxy');
    this.ca = CertAuthority.create();
    this.ca.catch((err) => kernel.log('warn', `fetch network: no certificate authority, HTTPS is unavailable: ${message(err)}`));
  }

  /**
   * Programs trust this boot's authority. It is added to the system bundle
   * in its usual place, so that every program finds it there whatever its
   * environment: once per boot, before the first program the embedder starts
   * (the image is there by then), as a file that no snapshot keeps and reads
   * the original only when it is read, with the box's own authorities first
   * (LOCAL_CAS, kept as files are). A program that replaces the bundle
   * afterwards keeps its own. The variables reach the clients that look
   * elsewhere: requests and httpx trust certifi's bundle unless told
   * (docs/fetch-network.md has who reads which).
   */
  async environment(): Promise<Record<string, string>> {
    const k = this.kernel;
    const ca = await this.ca?.catch(() => null);
    if (!k || !ca) return {};
    if (!k.exists(CA_FILE)) k.writeFile(CA_FILE, ca.cert, 0o644);
    if (!k.exists(`${CA_DIR}/${ca.hash}.0`)) k.writeFile(`${CA_DIR}/${ca.hash}.0`, ca.cert, 0o644);
    if (!this.trusted) {
      // The box's own authorities, kept where Debian keeps them: the bundle is remade at every boot.
      const own = (await k.readFiles(LOCAL_CAS, '.crt')).filter((t) => t.includes('-----BEGIN CERTIFICATE-----'));
      this.trusted = k.extendFile(SYSTEM_BUNDLE, [...own, ca.cert].map((pem) => `\n${pem.trim()}\n`).join(''));
    }
    // Variables that replace a client's bundle name the whole one (a gateway's hosts are checked against real roots).
    const bundle = this.trusted ? SYSTEM_BUNDLE : CA_FILE;
    return {
      SSL_CERT_FILE: bundle,
      CURL_CA_BUNDLE: bundle,
      REQUESTS_CA_BUNDLE: bundle,
      PIP_CERT: bundle,
      SSL_CERT_DIR: CA_DIR,
      GIT_SSL_CAPATH: CA_DIR,
      NODE_EXTRA_CA_CERTS: CA_FILE,
    };
  }

  allowed(host: string): boolean {
    return !this.opts.allow || anyHostMatches(this.opts.allow, host);
  }

  /** What became of a request or connection on the program's connection `sink`, to the kernel's listeners (NetStack.onRecord). */
  record(r: NetRecord, sink?: NetSink): void {
    this.kernel?.record(r, sink);
  }

  /** How requests for `host` are made, short of the proxy: by fetch(), with headers added outside the box, by the embedder's handler. */
  route(host: string): 'direct' | 'injected' | 'handler' {
    if (this.opts.injected && anyHostMatches(this.opts.injected, host)) return 'injected';
    return this.opts.page || this.handles(host) ? 'handler' : 'direct';
  }

  /** Whether the embedder's handler is given for `host` by name (FetchHandlers by host). */
  handles(host: string): boolean {
    return !!this.opts.handled && anyHostMatches(this.opts.handled, host);
  }

  /** Requests for `host` are the embedder's to make as it says (headers added, its handler): never through the proxy. */
  private embedders(host: string): boolean {
    return this.handles(host) || !!(this.opts.injected && anyHostMatches(this.opts.injected, host));
  }

  async connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    let conn: NetConnection;
    if (host === FETCH_ADDRESS) {
      const origin = this.endpoints.get(port);
      if (!origin) throw new NetError('ECONNREFUSED');
      conn = new HttpBridge(this, sink, window, origin);
    } else {
      // A URL is made of the name (url()): only a host name or address, as the URL will name it, is one.
      const name = canonicalHost(host);
      if (name === null || !this.allowed(name)) {
        this.record({ kind: 'connect', time: Date.now(), host, port, route: 'refused' }, sink); // wall clock: a record's time
        throw new NetError('EPERM', name === null ? `${JSON.stringify(host)} is not a host name` : `${host} is not in the fetch network's allowlist`);
      }
      conn = new Sniffer(this, sink, window, host, port);
    }
    this.connections.add(conn);
    return conn;
  }

  /** A connection is over. */
  forget(conn: NetConnection): void {
    this.connections.delete(conn);
  }

  /** Reserves `bytes` of request-body buffer across all connections and box limits. */
  reserveBody(bytes: number): boolean {
    if (bytes <= 0) return true;
    if (this.bodyBytes + bytes > MAX_TOTAL_BODY) return false;
    if (this.kernel?.chargeMemory && !this.kernel.chargeMemory(bytes)) return false;
    this.bodyBytes += bytes;
    return true;
  }

  /** Returns `bytes` of reserved request-body buffer. */
  releaseBody(bytes: number): void {
    if (bytes <= 0) return;
    const freed = Math.min(bytes, this.bodyBytes);
    this.bodyBytes -= freed;
    if (freed > 0) this.kernel?.chargeMemory?.(-freed);
  }

  close(): void {
    for (const conn of [...this.connections]) conn.close();
    for (const t of this.terminators.values()) t.stop();
    this.terminators.clear();
  }

  // --- requests ---------------------------------------------------------------------------

  /** Makes a request, through the proxy where the browser cannot (FetchNetOptions.proxy). */
  async request(url: string, init: RequestInit & { headers: [string, string][] }): Promise<{ res: FetchResponse; proxied: boolean }> {
    const fetch = this.opts.fetch ?? ((u, i) => globalThis.fetch(u, i));
    const target = new URL(url);
    const proxy = this.opts.proxy && !this.embedders(target.hostname) ? this.opts.proxy : null;
    const viaProxy = async (): Promise<{ res: FetchResponse; proxied: boolean }> => {
      const res = await fetch(proxied(proxy as string, url), init);
      this.needProxy.add(target.origin);
      // Where the proxy's redirects led needs it too: the box asks there next.
      if (res.redirected && res.url) this.needProxy.add(new URL(this.unproxied(res.url)).origin);
      return { res, proxied: true };
    };
    if (proxy && this.needProxy.has(target.origin)) return viaProxy();
    try {
      return { res: await fetch(url, init), proxied: false };
    } catch (err) {
      const method = init.method ?? 'GET';
      // A request that reached the server (one without a preflight) is not made twice, but a GET or HEAD.
      if (!proxy || init.signal?.aborted || !(method === 'GET' || method === 'HEAD' || needsPreflight(method, init.headers))) throw err;
      try {
        return await viaProxy();
      } catch (again) {
        throw new Error(`${message(err)}; through the proxy: ${message(again)}`);
      }
    }
  }

  /**
   * request(), following redirects one hop at a time where `fetch` shows them (FetchNetOptions.hops) and the host
   * is fetch()'s own to ask ('direct'): as fetch() would (at most 20 hops; 303, and 301 or 302 after a POST, become a
   * GET without a body; Authorization stays at its origin), except that a hop's host not in `allow` is not asked.
   * `final`: the URL that answered; `refused`: the host a redirect led to that is not allowed.
   */
  async follow(url: string, init: RequestInit & { headers: [string, string][] }): Promise<{ res: FetchResponse; proxied: boolean; final: string; refused?: string }> {
    if (!this.opts.hops || this.route(new URL(url).hostname) !== 'direct') {
      const got = await this.request(url, init);
      return { ...got, final: got.res.redirected && got.res.url ? this.unproxied(got.res.url) : url };
    }
    for (let at = url, req = { ...init, redirect: 'manual' as const }, hop = 0; ; hop++) {
      const got = await this.request(at, req);
      const location = REDIRECTS.has(got.res.status) ? new Headers([...got.res.headers]).get('location') : null;
      if (location === null) return { ...got, final: at };
      await got.res.body?.cancel().catch(() => {});
      if (hop === 20) throw new Error(`more than 20 redirects from ${url}`);
      const next = new URL(this.unproxied(new URL(location, at).href));
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`${at} redirects to ${next.protocol} URL`);
      if (!this.allowed(next.hostname) || this.route(next.hostname) !== 'direct') return { ...got, final: next.href, refused: next.hostname };
      const { status } = got.res;
      const method = req.method ?? 'GET';
      let headers = req.headers;
      if (status === 303 ? method !== 'GET' && method !== 'HEAD' : status <= 302 && method === 'POST') {
        req = { ...req, method: status === 303 && method === 'HEAD' ? 'HEAD' : 'GET', body: undefined };
        headers = headers.filter(([name]) => !/^content-(type|encoding|language|location|length)$/i.test(name));
      }
      if (next.origin !== new URL(at).origin) headers = headers.filter(([name]) => !/^(proxy-)?authorization$/i.test(name));
      req = { ...req, headers };
      at = next.href;
    }
  }

  /** The URL a response of the proxy's stands for (its redirects lead to more of the proxy's URLs). */
  unproxied(url: string): string {
    return this.opts.proxy ? unproxied(this.opts.proxy, url) : url;
  }

  webSocket(url: string, protocols: string[]): WebSocketLike {
    if (this.opts.webSocket) return this.opts.webSocket(url, protocols);
    const WS = (globalThis as { WebSocket?: new (url: string, protocols: string[]) => WebSocketLike }).WebSocket;
    if (!WS) throw new Error('this host has no WebSocket');
    return new WS(url, protocols);
  }

  // --- TLS ---------------------------------------------------------------------------------

  /** A connection to the terminator for `name` (the certificate's) in front of `origin`, carrying the program's connection `sink`. */
  async terminate(name: string, origin: Origin, sink: NetSink): Promise<HostConnection> {
    const key = `${name} ${origin.host} ${origin.port}`;
    for (let attempt = 0; ; attempt++) {
      let t = this.terminators.get(key);
      if (!t) {
        t = this.startTerminator(key, name, origin);
        this.terminators.set(key, t);
      }
      t.used = performance.now();
      const port = await t.ready;
      const conn = this.kernel?.connectInside(port, sink);
      if (conn) return conn;
      // It went away (a program in the box killed it): start another.
      t.stop();
      if (this.terminators.get(key) === t) this.terminators.delete(key);
      if (attempt > 0) throw new Error('the TLS terminator does not accept connections');
    }
  }

  private startTerminator(key: string, name: string, origin: Origin): Terminator {
    const k = this.kernel;
    const t = new Terminator();
    t.ready = (async () => {
      if (!k || !this.ca) throw new Error('no kernel');
      const program = this.opts.tlsproxy ?? '/usr/bin/tlsproxy';
      if (!(k.hasHelper ? k.hasHelper(program) : k.exists(program))) {
        if (!this.warned) k.log('warn', `fetch network: HTTPS needs ${program} (tlsproxy) in the box`);
        this.warned = true;
        throw new Error(`no ${program}`);
      }
      const { cert, key: privateKey } = await (await this.ca).issue(name);
      const dir = `${RUN_DIR}/tls/${name.replace(/[^0-9A-Za-z.-]|^\./g, '_')}`;
      k.writeFile(`${dir}/server.crt`, cert, 0o644);
      k.writeFile(`${dir}/server.key`, privateKey, 0o600);
      const endpoint = this.nextEndpoint++;
      this.endpoints.set(endpoint, origin);
      const listen = k.reservePort();
      t.release = () => {
        listen.release();
        this.endpoints.delete(endpoint);
      };
      const proc = await k.spawnHelper(program, ['tlsproxy', 'serve', '-v', dir, `127.0.0.1:${listen.port}`, `${FETCH_ADDRESS}:${endpoint}`]);
      let gone = false;
      t.kill = () => {
        if (!gone) proc.kill();
      };
      const exited = proc.exited.then(() => {
        gone = true;
        t.stop();
        if (this.terminators.get(key) === t) this.terminators.delete(key);
        return false;
      });
      if (!(await Promise.race([listen.listening.then(() => true), exited]))) throw new Error('tlsproxy exited');
      this.evict();
      return listen.port;
    })();
    t.ready.catch(() => {
      t.stop();
      if (this.terminators.get(key) === t) this.terminators.delete(key);
    });
    return t;
  }

  /** Stops the least recently used terminators beyond MAX_TERMINATORS. */
  private evict(): void {
    while (this.terminators.size > MAX_TERMINATORS) {
      let oldest: [string, Terminator] | null = null;
      for (const entry of this.terminators) if (!oldest || entry[1].used < oldest[1].used) oldest = entry;
      if (!oldest) return;
      oldest[1].stop();
      this.terminators.delete(oldest[0]);
    }
  }
}

/** A tlsproxy run by the kernel. */
class Terminator {
  ready!: Promise<number>;
  used = performance.now();
  kill: () => void = () => {};
  release: () => void = () => {};
  private stopped = false;

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    try {
      this.kill();
    } catch {
      // Gone already.
    }
    this.release();
  }
}

/**
 * A connection until its first bytes show what it is: a TLS ClientHello
 * (spliced to a terminator), an HTTP request (HttpBridge), or neither (reset).
 */
class Sniffer implements NetConnection {
  private readonly net: FetchBackend;
  private readonly sink: NetSink;
  private readonly window: number;
  private readonly host: string;
  private readonly port: number;
  private target: NetConnection | null = null;
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  private ended = false;
  private closed = false;
  private deciding = false;

  constructor(net: FetchBackend, sink: NetSink, window: number, host: string, port: number) {
    this.net = net;
    this.sink = sink;
    this.window = window;
    this.host = host;
    this.port = port;
  }

  write(data: Uint8Array): number {
    if (this.target) return this.target.write(data);
    if (this.closed) return 0;
    const n = Math.min(data.byteLength, MAX_HELLO - this.heldBytes);
    if (n === 0) return 0;
    this.held.push(data.slice(0, n));
    this.heldBytes += n;
    this.decide();
    return n;
  }

  get writeRoom(): number {
    return this.target ? this.target.writeRoom : MAX_HELLO - this.heldBytes;
  }

  consumed(n: number): void {
    this.target?.consumed(n);
  }

  end(): void {
    this.ended = true;
    if (this.target) this.target.end();
    else if (!this.deciding) this.become(new HttpBridge(this.net, this.sink, this.window, this.origin('http')));
  }

  close(): void {
    this.closed = true;
    this.target?.close();
    this.net.forget(this);
  }

  reset(): void {
    this.closed = true;
    if (this.target?.reset) this.target.reset();
    else this.target?.close();
    this.net.forget(this);
  }

  private origin(scheme: 'http' | 'https'): Origin {
    return { scheme, host: this.host, port: this.port };
  }

  private decide(): void {
    if (this.deciding) return;
    const bytes = concat(this.held);
    if (bytes[0] !== 0x16) return this.become(new HttpBridge(this.net, this.sink, this.window, this.origin('http')));
    const hello = parseClientHello(bytes);
    if (hello === 'more') {
      if (this.heldBytes >= MAX_HELLO) this.refuse();
      return;
    }
    if (hello === null) return this.refuse();
    this.deciding = true;
    // The certificate is for the name the client asked for; without one, for the address it connected to.
    const name = hello.servername ?? (this.host === HOST_LOOPBACK ? HOST_ADDRESS : this.host);
    this.net.terminate(name, this.origin('https'), this.sink).then(
      (c) => {
        if (this.closed) return c.close();
        this.become(new Splice(this.sink, this.window, c));
      },
      () => {
        if (!this.closed) this.refuse();
      },
    );
  }

  private refuse(): void {
    this.closed = true;
    this.sink.onClose('ECONNRESET');
    this.net.forget(this);
  }

  private become(target: NetConnection): void {
    this.target = target;
    const held = concat(this.held);
    this.held = [];
    const taken = target.write(held);
    if (taken < held.byteLength) {
      // Cannot happen: every target takes at least MAX_HELLO bytes at first.
      this.refuse();
      return;
    }
    if (this.ended) target.end();
    this.sink.onWritable();
  }
}

/** Bytes both ways between the box's connection and a connection into the box (a TLS terminator). */
class Splice implements NetConnection {
  private readonly sink: NetSink;
  private readonly out: Delivery;
  private readonly conn: HostConnection;
  private queue: Uint8Array[] = [];
  private queued = 0;
  private pumping = false;
  private blocked = false;
  private ended = false;
  private closed = false;

  constructor(sink: NetSink, window: number, conn: HostConnection) {
    this.sink = sink;
    this.out = new Delivery(sink, window);
    this.conn = conn;
    void this.receive();
  }

  private async receive(): Promise<void> {
    try {
      for (;;) {
        await this.out.waitRoom();
        if (this.closed) return;
        const data = await this.conn.read(Math.min(READ_SIZE, this.out.room));
        if (this.closed) return;
        if (data.byteLength === 0) break;
        await this.out.send(data);
      }
      await this.out.drained();
      if (this.closed) return;
      this.closed = true;
      this.sink.onEnd();
      this.sink.onClose(null);
    } catch {
      if (this.closed) return;
      this.closed = true;
      this.sink.onClose('ECONNRESET');
    }
  }

  write(data: Uint8Array): number {
    if (this.closed) return 0;
    const n = Math.min(data.byteLength, this.writeRoom);
    if (n < data.byteLength) this.blocked = true;
    if (n > 0) {
      this.queue.push(data.slice(0, n));
      this.queued += n;
      void this.pump();
    }
    return n;
  }

  get writeRoom(): number {
    return Math.max(0, INPUT_LIMIT - this.queued);
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length && !this.closed) {
        const data = this.queue.shift() as Uint8Array;
        await this.conn.write(data);
        this.queued -= data.byteLength;
        if (this.blocked) {
          this.blocked = false;
          this.sink.onWritable();
        }
      }
      if (this.ended && !this.closed) this.conn.shutdown();
    } catch {
      this.close();
    } finally {
      this.pumping = false;
    }
  }

  consumed(n: number): void {
    this.out.consumed(n);
  }

  end(): void {
    this.ended = true;
    if (!this.pumping) this.conn.shutdown();
  }

  close(): void {
    this.closed = true;
    this.out.stop();
    this.conn.close();
  }
}

/** HTTP/1.1 requests from the box, answered through fetch() (and WebSocket). */
class HttpBridge implements NetConnection {
  private readonly net: FetchBackend;
  private readonly sink: NetSink;
  private readonly out: Delivery;
  private readonly origin: Origin;
  private readonly parser = new RequestParser();
  private input: (() => void) | null = null;
  private blocked = false;
  private ended = false;
  private closed = false;
  private abort: AbortController | null = null;
  private bodyHeld = 0;
  // WebSocket mode
  private ws: WebSocketLike | null = null;
  private frames: Uint8Array = EMPTY;
  private message: Uint8Array[] | null = null;
  private messageType = 0;
  private messageBytes = 0;
  private wsPoll: ReturnType<typeof setInterval> | null = null;

  constructor(net: FetchBackend, sink: NetSink, window: number, origin: Origin) {
    this.net = net;
    this.sink = sink;
    this.out = new Delivery(sink, window);
    this.origin = origin;
    void this.serve();
  }

  // --- the box's side ----------------------------------------------------------------------

  write(data: Uint8Array): number {
    if (this.closed) return 0;
    if (this.ws) return this.wsWrite(data);
    const n = Math.min(data.byteLength, this.writeRoom);
    if (n < data.byteLength) this.blocked = true;
    if (n > 0) {
      this.parser.push(data.slice(0, n));
      this.wakeInput();
    }
    return n;
  }

  get writeRoom(): number {
    if (this.closed) return 0;
    if (this.ws) return Math.max(0, WS_SEND_LIMIT - this.ws.bufferedAmount - this.frames.byteLength);
    return Math.max(0, INPUT_LIMIT - this.parser.buffered);
  }

  consumed(n: number): void {
    this.out.consumed(n);
  }

  end(): void {
    this.ended = true;
    this.wakeInput();
    if (this.ws) this.ws.close(1000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.out.stop();
    this.abort?.abort();
    this.releaseBody();
    this.parser.rest();
    this.wakeInput();
    if (this.wsPoll) clearInterval(this.wsPoll);
    try {
      this.ws?.close(1000);
    } catch {
      // Already closing.
    }
    this.net.forget(this);
  }

  private releaseBody(): void {
    if (this.bodyHeld === 0) return;
    const n = this.bodyHeld;
    this.bodyHeld = 0;
    this.net.releaseBody(n);
  }

  private wakeInput(): void {
    const wake = this.input;
    this.input = null;
    wake?.();
  }

  /** The next thing the box sent; null once it sends no more. */
  private async next(): Promise<Parsed | null> {
    for (;;) {
      const ev = this.parser.next();
      if (this.blocked && this.parser.buffered < INPUT_LIMIT) {
        this.blocked = false;
        this.sink.onWritable();
      }
      if (ev) return ev;
      if (this.ended || this.closed) return null;
      await new Promise<void>((resolve) => (this.input = resolve));
    }
  }

  /** The connection is done: an orderly end, or a reset. */
  private async finish(error: string | null = null): Promise<void> {
    if (this.closed) return;
    await this.out.drained();
    if (this.closed) return;
    this.closed = true;
    this.out.stop();
    if (this.wsPoll) clearInterval(this.wsPoll);
    if (!error) this.sink.onEnd();
    this.sink.onClose(error);
    this.net.forget(this);
  }

  /** Answers a request the bridge cannot make, and closes the connection. */
  private async fail(status: number, text: string): Promise<void> {
    await this.out.send(textResponse(status, `h5box fetch network: ${text}`, [[FAILURE_HEADER, text.split('\n')[0].slice(0, 200)]])).catch(() => {});
    await this.finish();
  }

  // --- requests ----------------------------------------------------------------------------

  private async serve(): Promise<void> {
    try {
      for (;;) {
        const ev = await this.next();
        if (!ev) return await this.finish();
        if (ev.kind === 'error') {
          if (ev.status) return await this.fail(ev.status, ev.message);
          return await this.finish('ECONNRESET');
        }
        if (ev.kind !== 'head') continue;
        const head = ev.head;
        if (head.upgrade) return await this.openWebSocket(head);
        if (typeof head.body === 'number' && head.body > MAX_BODY) {
          return await this.fail(413, `request bodies are held whole, and at most ${MAX_BODY} bytes`);
        }
        if (head.expectContinue && head.body !== 0) await this.out.send(CONTINUE);
        const parts: Uint8Array[] = [];
        let size = 0;
        let keep = false;
        try {
          for (;;) {
            const b = await this.next();
            if (!b) return await this.finish();
            if (b.kind === 'error') return await this.fail(b.status || 400, b.message);
            if (b.kind === 'end') break;
            if (b.kind !== 'body') continue;
            size += b.data.byteLength;
            if (size > MAX_BODY || !this.net.reserveBody(b.data.byteLength)) {
              parts.length = 0;
              this.releaseBody();
              return await this.fail(
                413,
                size > MAX_BODY
                  ? `request bodies are held whole, and at most ${MAX_BODY} bytes`
                  : 'request body buffer limit reached',
              );
            }
            this.bodyHeld += b.data.byteLength;
            parts.push(b.data);
          }
          const body = parts.length ? concat(parts) : null;
          parts.length = 0;
          keep = await this.exchange(head, body);
        } finally {
          this.releaseBody();
        }
        if (!keep) return await this.finish();
      }
    } catch {
      await this.finish('ECONNRESET');
    }
  }

  /** The URL a request of the box is for, or null if its target is not one. */
  private url(target: string, ws = false): string | null {
    const { scheme, host, port } = this.origin;
    let path = target;
    if (/^https?:\/\//i.test(target)) {
      const u = new URL(target);
      path = u.pathname + u.search;
    }
    if (!path.startsWith('/')) return null;
    // A secure page cannot request plain HTTP (mixed content): the default port is asked over HTTPS instead.
    const upgrade = this.mixed() && port === 80;
    const s = upgrade ? 'https' : scheme;
    // What is asked for is the host the allowlist let through, and no other (connect() took host names only).
    const name = canonicalHost(host);
    if (name === null) return null;
    const deflt = (scheme === 'http' && port === 80) || (scheme === 'https' && port === 443);
    const base = `${ws ? (s === 'https' ? 'wss' : 'ws') : s}://${name}${deflt ? '' : `:${port}`}`;
    let url: URL;
    try {
      url = new URL(base + path);
    } catch {
      return null;
    }
    if (url.hostname !== name || url.username !== '' || url.password !== '' || url.port !== (deflt ? '' : String(port))) return null;
    return base + path;
  }

  /** Whether this connection's plain HTTP is mixed content: a secure page may request it of this machine only. */
  private mixed(): boolean {
    const secure = (globalThis as { isSecureContext?: boolean }).isSecureContext === true;
    return this.origin.scheme === 'http' && secure && !loopback(this.origin.host);
  }

  /** What a failed request's explanation adds about plain HTTP on a secure page. */
  private mixedNote(url: string): string {
    if (!this.mixed()) return '';
    if (this.origin.port === 80) {
      return `\nThis page is secure and may not request plain HTTP, so http://${this.origin.host}/ was asked over HTTPS (${url}): a server without TLS cannot be reached this way.`;
    }
    return '\nThis page is secure and may not request plain HTTP (mixed content) of other hosts than this machine.';
  }

  /** Makes one request and writes its response; false if the connection must close after it. */
  private async exchange(head: RequestHead, body: Uint8Array | null): Promise<boolean> {
    const { host, port } = this.origin;
    const rec: NetRecord = { kind: 'http', time: Date.now(), host, port, method: head.method, route: this.net.route(host), bytes: 0 }; // wall clock: a record's time
    const t0 = performance.now();
    try {
      return await this.respond(head, body, rec);
    } finally {
      rec.ms = Math.round(performance.now() - t0);
      if (this.closed && rec.status !== undefined && rec.route !== 'failed' && rec.route !== 'refused') rec.cut ||= !this.done;
      this.net.record(rec, this.sink);
    }
  }

  /** The request's response has been written in full (for the record). */
  private done = false;

  private async respond(head: RequestHead, body: Uint8Array | null, rec: NetRecord): Promise<boolean> {
    this.done = false;
    const url = this.url(head.target);
    rec.url = url ?? head.target;
    if (!url || head.method === 'CONNECT') {
      rec.route = 'failed';
      rec.status = url ? 501 : 400;
      await this.fail(rec.status, url ? 'CONNECT is not supported' : `cannot request ${head.target}`);
      return false;
    }
    const headers = requestHeaders(head.headers);
    const withBody = head.method !== 'GET' && head.method !== 'HEAD';
    this.abort = new AbortController();
    let got: { res: FetchResponse; proxied: boolean; final: string; refused?: string };
    try {
      got = await this.net.follow(url, {
        method: head.method,
        headers,
        body: withBody && body ? (body as Uint8Array<ArrayBuffer>) : undefined,
        mode: 'cors',
        credentials: 'omit',
        redirect: 'follow',
        cache: 'no-store',
        signal: this.abort.signal,
      });
    } catch (err) {
      rec.route = 'failed';
      rec.status = FAILURE_STATUS;
      if (this.closed) return false;
      // A host's own handler failed: neither the browser's rules nor a proxy are the matter.
      const why = this.net.handles(this.origin.host)
        ? `${head.method} ${url} failed in the embedder's handler for ${this.origin.host}: ${message(err)}`
        : `${head.method} ${url} failed in the browser: ${message(err)}\n` +
          `${refusalHint(url, headers, this.net.route(this.origin.host) === 'injected')} (docs/fetch-network.md)`;
      await this.fail(FAILURE_STATUS, why + this.mixedNote(url));
      return false;
    } finally {
      body = null;
      this.releaseBody();
    }
    const { res, proxied: viaProxy } = got;
    if (viaProxy) rec.route = 'proxy';
    rec.status = res.status;
    if (res.type === 'opaqueredirect') {
      // Headers added outside the box stop at a redirect (withInjection); other code that asked fetch() for 'manual' got one it cannot show.
      const injected = rec.route === 'injected';
      rec.route = injected ? 'refused' : 'failed';
      rec.status = FAILURE_STATUS;
      await res.body?.cancel().catch(() => {});
      await this.fail(
        FAILURE_STATUS,
        injected
          ? `${url} redirects, and redirects are not followed for a host whose requests get headers added`
          : `${url} redirects, and the embedder's code answered with fetch()'s opaque redirect (redirect: 'manual'), which shows no target`,
      );
      return false;
    }
    const { final } = got;
    if (final !== url) {
      const to = new URL(final).hostname;
      if (got.refused !== undefined || !this.net.allowed(to)) {
        rec.route = 'refused';
        rec.status = 403;
        await res.body?.cancel().catch(() => {});
        await this.fail(403, `${url} redirects to ${to}, which is not in the allowlist`);
        return false;
      }
      // The browser followed redirects (the proxy's too): tell the box where it ended, so that it asks there
      // (relative links; git learns the repository's URL from where info/refs ended).
      if (head.method === 'GET' || head.method === 'HEAD') {
        rec.status = 302;
        await res.body?.cancel().catch(() => {});
        await this.out.send(responseHead(302, '', [['Location', boxUrl(final)]], 0, head.keepAlive));
        this.done = true;
        return head.keepAlive;
      }
    }
    const body2 = hasBody(head.method, res.status);
    // A connection that closes after this response ends the body by closing (HTTP/1.0, Connection: close):
    // valid HTTP/1.1, and minimal clients that never read chunks understand it.
    const framing = !body2 ? 'none' : head.minor === 1 && head.keepAlive ? 'chunked' : 'close';
    const keep = head.keepAlive && framing !== 'close';
    await this.out.send(responseHead(res.status, res.statusText, responseHeaders(res.headers), framing, keep));
    if (!body2 || !res.body) {
      await res.body?.cancel().catch(() => {});
      if (body2) await this.out.send(chunk(EMPTY));
      this.done = true;
      return keep;
    }
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength) await this.out.send(framing === 'chunked' ? chunk(value) : value);
        rec.bytes = (rec.bytes ?? 0) + value.byteLength;
      }
    } catch {
      // The response broke off: so does the connection, as it would from the server.
      rec.cut = true;
      reader.cancel().catch(() => {});
      if (!this.closed) await this.finish('ECONNRESET');
      return false;
    }
    if (framing === 'chunked') await this.out.send(chunk(EMPTY));
    this.done = true;
    return keep;
  }

  // --- WebSocket -------------------------------------------------------------------------------

  private async openWebSocket(head: RequestHead): Promise<void> {
    const key = header(head.headers, 'sec-websocket-key');
    if (!key || header(head.headers, 'sec-websocket-version') !== '13') return this.fail(400, 'not a WebSocket version 13 handshake');
    const url = this.url(head.target, true);
    if (!url) return this.fail(400, `cannot request ${head.target}`);
    const protocols = (header(head.headers, 'sec-websocket-protocol') ?? '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const digest = await crypto.subtle.digest('SHA-1', encoder.encode(key + WS_GUID));
    const accept = btoa(String.fromCharCode(...new Uint8Array(digest)));
    let ws: WebSocketLike;
    try {
      ws = this.net.webSocket(url, protocols);
    } catch (err) {
      return this.fail(FAILURE_STATUS, `cannot open a WebSocket to ${url}: ${message(err)}`);
    }
    ws.binaryType = 'arraybuffer';
    // Messages may follow the opening at once: the 101 is queued in onopen, and every message after it.
    ws.onmessage = (ev) => {
      const data = ev.data;
      const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data as ArrayBuffer);
      this.out.send(encodeFrame(typeof data === 'string' ? OP_TEXT : OP_BINARY, bytes, false)).catch(() => {});
    };
    const opened = await new Promise<boolean>((resolve) => {
      ws.onopen = () => {
        const headers: [string, string][] = [
          ['Upgrade', 'websocket'],
          ['Connection', 'Upgrade'],
          ['Sec-WebSocket-Accept', accept],
        ];
        if (ws.protocol) headers.push(['Sec-WebSocket-Protocol', ws.protocol]);
        this.out.send(responseHead(101, '', headers, 'none', true)).catch(() => {});
        resolve(true);
      };
      ws.onerror = () => resolve(false);
      ws.onclose = () => resolve(false);
    });
    const host = this.origin.host;
    // Opened by the kernel for every host: neither headers outside the box nor a handler reach a WebSocket.
    this.net.record({ kind: 'websocket', time: Date.now(), host, port: this.origin.port, url, status: opened ? 101 : FAILURE_STATUS, route: opened ? 'direct' : 'failed' }, this.sink); // wall clock: a record's time
    if (this.closed) return void ws.close(1000);
    if (!opened) return this.fail(FAILURE_STATUS, `the browser could not open a WebSocket to ${url}`);
    this.ws = ws;
    ws.onerror = () => {};
    ws.onclose = (ev) => {
      const reason = encoder.encode(ev.reason ?? '').subarray(0, 123);
      const payload = new Uint8Array(2 + reason.byteLength);
      // 1005 and 1006 are never sent: no status, or none received.
      const code = ev.code === 1005 || ev.code === 1006 ? 1000 : ev.code;
      payload.set([code >> 8, code & 255]);
      payload.set(reason, 2);
      this.out.send(encodeFrame(OP_CLOSE, payload, false)).catch(() => {});
      void this.finish();
    };
    // What came after the handshake is already frames.
    const rest = this.parser.rest();
    if (rest.byteLength) this.wsWrite(rest);
    if (this.ended) ws.close(1000);
  }

  private wsWrite(data: Uint8Array): number {
    const ws = this.ws as WebSocketLike;
    const n = Math.min(data.byteLength, this.writeRoom);
    if (n === 0) {
      this.wsWait();
      return 0;
    }
    this.frames = this.frames.byteLength ? concat([this.frames, data.subarray(0, n)]) : data.slice(0, n);
    for (;;) {
      const got = parseClientFrame(this.frames, MAX_MESSAGE);
      if (got === null) break;
      if (got === 'bad') {
        this.protocolError();
        return n;
      }
      this.frames = this.frames.subarray(got.size);
      const { fin, opcode, payload } = got.frame;
      if (opcode === OP_PING) {
        this.out.send(encodeFrame(OP_PONG, payload, false)).catch(() => {});
      } else if (opcode === OP_CLOSE) {
        const code = payload.byteLength >= 2 ? (payload[0] << 8) | payload[1] : 1000;
        const reason = decoder.decode(payload.subarray(2));
        // The browser lets a page close with 1000 or 3000-4999 only.
        try {
          ws.close(code === 1000 || (code >= 3000 && code < 5000) ? code : 1000, reason);
        } catch {
          ws.close(1000);
        }
      } else if (opcode === OP_TEXT || opcode === OP_BINARY || opcode === OP_CONTINUATION) {
        if ((opcode === OP_CONTINUATION) !== (this.message !== null)) return this.protocolError(), n;
        if (opcode !== OP_CONTINUATION) {
          this.message = [];
          this.messageType = opcode;
          this.messageBytes = 0;
        }
        (this.message as Uint8Array[]).push(payload);
        this.messageBytes += payload.byteLength;
        if (this.messageBytes > MAX_MESSAGE) return this.protocolError(), n;
        if (fin) {
          const whole = concat(this.message as Uint8Array[]);
          this.message = null;
          ws.send(this.messageType === OP_TEXT ? decoder.decode(whole) : whole);
        }
      }
    }
    if (n < data.byteLength) this.wsWait();
    return n;
  }

  /** The box sends faster than the WebSocket does: tell it when there is room again. */
  private wsWait(): void {
    if (this.wsPoll) return;
    this.wsPoll = setInterval(() => {
      if (this.writeRoom > 0 || this.closed) {
        clearInterval(this.wsPoll as ReturnType<typeof setInterval>);
        this.wsPoll = null;
        if (!this.closed) this.sink.onWritable();
      }
    }, 20);
  }

  private protocolError(): void {
    const payload = new Uint8Array([1002 >> 8, 1002 & 255]);
    this.out.send(encodeFrame(OP_CLOSE, payload, false)).catch(() => {});
    this.ws?.close(1000);
    void this.finish();
  }
}
