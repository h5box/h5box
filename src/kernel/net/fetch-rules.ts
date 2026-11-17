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

/**
 * Whether `host` matches a pattern: a name ("registry.npmjs.org", matching
 * that name only), "*.example.com" (any name under example.com, not
 * example.com itself), an IPv4 address, or "*" (every host). Case does not
 * matter.
 */
export function hostMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase().replace(/\.$/, '');
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h;
}

export function anyHostMatches(patterns: readonly string[], host: string): boolean {
  return patterns.some((p) => hostMatches(p, host));
}

/** A request through a CORS proxy: "{url}" in the template is replaced by the encoded URL, else the URL is appended. */
export function proxied(template: string, url: string): string {
  return template.includes('{url}') ? template.replaceAll('{url}', encodeURIComponent(url)) : template + url;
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
