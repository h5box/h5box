// The fetch network's rules (fetch.ts), as tables: which request headers go
// to the browser's fetch(), which response headers come back to the box,
// whether a request costs a CORS preflight, and how hosts are matched.
//
// A browser sends a cross-origin request with only "CORS-safelisted"
// headers as it is; any other header first costs a preflight (OPTIONS) that
// the server must answer with Access-Control-Allow-Headers. Package
// registries and CDNs allow any origin but often not the preflight (npm's
// returns 404, PyPI's allows a few headers), so headers that clients send
// only to describe themselves are dropped; headers that carry meaning
// (Authorization, Content-Type, Range, Git-Protocol, an API's own) are kept,
// and cost a preflight where the server is asked for one.

/** What becomes of a request header. */
export type RequestRule =
  /** framing of the box's connection: the bridge handles it */
  | 'hop'
  /** the browser sets it or refuses it (forbidden request headers) */
  | 'browser'
  /** a client describing itself or its cache: it would cost a preflight servers refuse */
  | 'noise'
  | 'keep';

/** Exact names (lower case) and prefixes (ending in "-"), with what becomes of them. */
const REQUEST_RULES: [string, RequestRule][] = [
  ['host', 'hop'],
  ['connection', 'hop'],
  ['keep-alive', 'hop'],
  ['proxy-connection', 'hop'],
  ['te', 'hop'],
  ['trailer', 'hop'],
  ['transfer-encoding', 'hop'],
  ['upgrade', 'hop'],
  ['content-length', 'hop'],
  ['expect', 'hop'],
  // Fetch's forbidden request headers; the browser negotiates compression itself.
  ['accept-charset', 'browser'],
  ['accept-encoding', 'browser'],
  ['access-control-request-headers', 'browser'],
  ['access-control-request-method', 'browser'],
  ['cookie', 'browser'],
  ['cookie2', 'browser'],
  ['date', 'browser'],
  ['dnt', 'browser'],
  ['origin', 'browser'],
  ['referer', 'browser'],
  ['set-cookie', 'browser'],
  ['via', 'browser'],
  ['x-http-method', 'browser'],
  ['x-http-method-override', 'browser'],
  ['x-method-override', 'browser'],
  ['proxy-', 'browser'],
  ['sec-', 'browser'],
  // Every client sends these; no server needs them. npm adds npm-command, npm-scope,
  // npm-session...; pip a JSON User-Agent and Cache-Control; git Pragma.
  ['user-agent', 'noise'],
  ['cache-control', 'noise'],
  ['pragma', 'noise'],
  ['if-none-match', 'noise'],
  ['if-modified-since', 'noise'],
  ['npm-', 'noise'],
  ['pacote-', 'noise'],
];

/** Response headers the box does not get: framing (the bridge frames the body again), cookies (never sent). */
const RESPONSE_DROPPED = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'trailer',
  'upgrade',
  // The browser has decoded the body: its encoding and length are gone.
  'content-encoding',
  'content-length',
  'set-cookie',
  'set-cookie2',
  // Offers of other protocols (HTTP/3) the box cannot take up through fetch().
  'alt-svc',
]);

export function requestRule(name: string): RequestRule {
  const n = name.toLowerCase();
  for (const [match, rule] of REQUEST_RULES) {
    if (match.endsWith('-') ? n.startsWith(match) : n === match) return rule;
  }
  return 'keep';
}

/** The headers fetch() is given for a request from the box. */
export function requestHeaders(headers: [string, string][]): [string, string][] {
  return headers.filter(([name]) => requestRule(name) === 'keep');
}

/** The response headers the box gets (as the host exposes them), in order. */
export function responseHeaders(headers: Iterable<[string, string]>): [string, string][] {
  const out: [string, string][] = [];
  for (const [name, value] of headers) if (!RESPONSE_DROPPED.has(name.toLowerCase())) out.push([name, value]);
  return out;
}

// --- CORS preflight ---------------------------------------------------------------------------

const SAFE_METHODS = new Set(['GET', 'HEAD', 'POST']);
const SAFE_CONTENT_TYPES = new Set(['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']);
/** Bytes a safelisted value must not contain (Fetch, "CORS-unsafe request-header byte"). */
const UNSAFE_BYTE = /[\x00-\x08\x0a-\x1f"():<>?@[\\\]{}\x7f]/;

function safelisted(name: string, value: string): boolean {
  if (value.length > 128) return false;
  switch (name) {
    case 'accept':
      return !UNSAFE_BYTE.test(value);
    case 'accept-language':
    case 'content-language':
      return /^[0-9A-Za-z *,\-.;=]*$/.test(value);
    case 'content-type':
      return !UNSAFE_BYTE.test(value) && SAFE_CONTENT_TYPES.has(value.split(';')[0].trim().toLowerCase());
    case 'range':
      return /^bytes=\d+-\d*$/.test(value);
    default:
      return false;
  }
}

/** Whether the browser asks the server first (a preflight) before sending this request. */
export function needsPreflight(method: string, headers: [string, string][]): boolean {
  if (!SAFE_METHODS.has(method)) return true;
  let total = 0;
  for (const [name, value] of headers) {
    const n = name.toLowerCase();
    if (!safelisted(n, value)) return true;
    total += value.length;
  }
  return total > 1024;
}

// --- hosts ------------------------------------------------------------------------------------

export { anyHostMatches, hostMatches } from '../../shared/hosts.ts';
import { closestPattern, hostMatches, patternsOverlap } from '../../shared/hosts.ts';

/** A request through a CORS proxy: "{url}" in the template is replaced by the encoded URL, else the URL is appended. */
export function proxied(template: string, url: string): string {
  return template.includes('{url}') ? template.replaceAll('{url}', encodeURIComponent(url)) : template + url;
}

/** The URL that `url`, one of the proxy's (proxied()), stands for; `url` itself if it is not one. */
export function unproxied(template: string, url: string): string {
  const coded = template.includes('{url}');
  const [head, tail = ''] = coded ? template.split('{url}') : [template];
  if (!url.startsWith(head) || !url.endsWith(tail) || url.length < head.length + tail.length) return url;
  const inner = url.slice(head.length, url.length - tail.length);
  try {
    const target = coded ? decodeURIComponent(inner) : inner;
    return /^https?:\/\//i.test(target) ? target : url;
  } catch {
    return url;
  }
}

// --- why the browser refused ------------------------------------------------------------------

/**
 * What a request the browser refused most likely ran into, and what reaches
 * the server instead: by the kind of site, as measured on the real ones
 * (docs/fetch-network.md, "不部署任何服务器时能做什么"). `injected`: the page adds
 * headers to this request, which the box does not see.
 */
export function refusalHint(url: string, headers: [string, string][], injected: boolean): string {
  const u = new URL(url);
  const host = u.hostname.toLowerCase();
  if (/\/info\/refs$/.test(u.pathname) && u.searchParams.get('service')?.startsWith('git-') || /\/git-(upload|receive)-pack$/.test(u.pathname)) {
    return 'Git hosts (GitHub, GitLab, Gitee, Bitbucket) do not allow cross-origin requests to their git endpoints: clone, fetch and push need a CORS proxy (network.fetch.proxy) or a gateway (network.wisp). Their REST APIs allow them.';
  }
  if (host === 'github.com' || host === 'codeload.github.com' || (host.endsWith('.githubusercontent.com') && host !== 'raw.githubusercontent.com')) {
    return 'github.com, its release assets and its archives do not allow cross-origin requests: a repository\'s files are at raw.githubusercontent.com or cdn.jsdelivr.net/gh/, its data at api.github.com; the rest needs a CORS proxy (network.fetch.proxy) or a gateway (network.wisp).';
  }
  if (host === 'api.anthropic.com' && !injected && !headers.some(([n]) => n.toLowerCase() === 'anthropic-dangerous-direct-browser-access')) {
    return 'api.anthropic.com answers a browser only with the header anthropic-dangerous-direct-browser-access: true (add it to the request, or with the key to network.fetch.inject).';
  }
  return 'The server may not allow cross-origin requests (CORS), or it cannot be reached: a CORS proxy (network.fetch.proxy) or a gateway (network.wisp) reaches such servers.';
}

// --- headers added outside the box ------------------------------------------------------------

/** Request headers added outside the box, by host pattern (hostMatches): API keys the box never sees. */
export type InjectRules = Record<string, Record<string, string>>;

/** The headers `rules` add to a request for `url`: only over HTTPS (or to this machine), the first matching pattern's. */
export function injectionFor(rules: InjectRules, url: string): Record<string, string> | null {
  const u = new URL(url);
  const host = u.hostname;
  const local = host === 'localhost' || host.startsWith('127.');
  if (u.protocol !== 'https:' && u.protocol !== 'wss:' && !local) return null;
  for (const [pattern, headers] of Object.entries(rules)) if (hostMatches(pattern, host)) return headers;
  return null;
}

/**
 * A fetch() that adds the headers of `rules` to the requests they are for.
 * Those requests follow no redirect ('manual'): fetch() would carry a custom
 * header along to wherever the server sends it.
 */
export function withInjection<R>(
  fetch: (url: string, init: RequestInit) => Promise<R>,
  rules: InjectRules,
): (url: string, init: RequestInit) => Promise<R> {
  return (url, init) => {
    const add = injectionFor(rules, url);
    if (!add) return fetch(url, init);
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(add)) headers.set(name, value);
    return fetch(url, { ...init, headers, redirect: 'manual' });
  };
}

// --- requests made by the embedder's own code ------------------------------------------------

/** Makes a request outside the box instead of fetch() (a Request in, a Response out). */
export type FetchHandler = (request: Request) => Promise<Response>;

/**
 * One handler for every request, or one per host ("api.example.com",
 * "*.example.com"; the name itself before a pattern, a longer pattern before
 * a shorter): the other hosts' requests go to fetch() as usual.
 */
export type FetchHandlers = FetchHandler | Record<string, FetchHandler>;

/** The handler of `handlers` for `url`'s host, if any. */
export function handlerFor(handlers: FetchHandlers | undefined, url: string): FetchHandler | undefined {
  if (!handlers || typeof handlers === 'function') return handlers;
  const pattern = closestPattern(Object.keys(handlers), new URL(url).hostname);
  return pattern === undefined ? undefined : handlers[pattern];
}

/** A fetch() that hands the requests `handlers` are for to them, as they are (their Response is the answer). */
export function withHandlers<R>(
  fetch: (url: string, init: RequestInit) => Promise<R>,
  handlers: FetchHandlers | undefined,
): (url: string, init: RequestInit) => Promise<R | Response> {
  if (!handlers) return fetch;
  return (url, init) => {
    const handler = handlerFor(handlers, url);
    return handler ? handler(new Request(url, init)) : fetch(url, init);
  };
}

/** Of `hosts`, those the allowlist does not have (a pattern only where it is listed itself, or "*"). */
function outsideAllow(hosts: readonly string[], allow: readonly string[]): string[] {
  return hosts.filter((h) => !allow.some((a) => a === '*' || a.toLowerCase() === h.toLowerCase() || (!h.startsWith('*') && hostMatches(a, h))));
}

/**
 * The hosts the embedder takes requests for make sense together, else a
 * TypeError (boot() fails): those given headers (`injected`) or a handler
 * (`handled`) must be in the allowlist (one that can never be reached is a
 * mistake), and no host may have both (the handler can add headers itself).
 */
export function checkEmbedderHosts({ allow, injected = [], handled = [] }: { allow?: readonly string[]; injected?: readonly string[]; handled?: readonly string[] }): void {
  const headers = allow ? outsideAllow(injected, allow) : [];
  if (headers.length) throw new TypeError(`fetch network: headers are added for ${headers.join(', ')}, which the allowlist does not have`);
  const handlers = allow ? outsideAllow(handled, allow) : [];
  if (handlers.length) throw new TypeError(`fetch network: a handler is given for ${handlers.join(', ')}, which the allowlist does not have`);
  const both = handled.flatMap((h) => injected.filter((i) => patternsOverlap(h, i)).map((i) => (h.toLowerCase() === i.toLowerCase() ? h : `${h} (handler) and ${i} (inject)`)));
  if (both.length) throw new TypeError(`fetch network: ${both.join(', ')}: a host has either headers added (inject) or a handler, not both; the handler can add the headers itself`);
}
