// A fetch() that behaves like a browser's towards cross-origin servers, for
// the fetch network's tests under Node (whose own fetch knows no CORS): it
// drops the headers a page may not set, sends a preflight where a browser
// would and checks the answer, checks Access-Control-Allow-Origin on every
// response (redirects too), follows redirects itself, and shows only the
// response headers a page may read. `route` maps the URL a program asked for
// (https://registry.test/...) to the local test server that plays that host.

import type { FetchFunction, FetchResponse } from '../../src/kernel/net/fetch.ts';

/** Fetch's forbidden request headers, as the standard lists them. */
const FORBIDDEN = new Set([
  'accept-charset', 'accept-encoding', 'access-control-request-headers', 'access-control-request-method', 'connection',
  'content-length', 'cookie', 'cookie2', 'date', 'dnt', 'expect', 'host', 'keep-alive', 'origin', 'referer', 'set-cookie',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'via',
]);
const SIMPLE_TYPES = ['application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain'];
const SAFE_RESPONSE = new Set(['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma']);

function safelisted(name: string, value: string): boolean {
  if (name === 'accept' || name === 'accept-language' || name === 'content-language') return value.length <= 128;
  if (name === 'content-type') return SIMPLE_TYPES.includes(value.split(';')[0].trim().toLowerCase());
  return false;
}

const list = (v: string | null): string[] => (v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

export interface BrowserLog {
  /** Requests the "browser" refused, as "METHOD URL: why". */
  refused: string[];
  /** Preflights it sent. */
  preflights: string[];
}

export function browserFetch(origin: string, route: (url: URL) => string, log: BrowserLog = { refused: [], preflights: [] }): FetchFunction {
  return async (url, init) => {
    const headers: [string, string][] = [];
    for (const [n, v] of new Headers(init.headers)) {
      if (!FORBIDDEN.has(n) && !n.startsWith('proxy-') && !n.startsWith('sec-')) headers.push([n, v]);
    }
    let method = init.method ?? 'GET';
    let body = init.body;
    let current = new URL(url);
    let redirected = false;
    const refuse = (why: string): never => {
      log.refused.push(`${method} ${current.href}: ${why}`);
      throw new TypeError('Failed to fetch');
    };
    const allows = (res: Response): boolean => {
      const allow = res.headers.get('access-control-allow-origin');
      return allow === '*' || allow === origin;
    };
    for (let hops = 0; hops < 20; hops++) {
      const target = route(current);
      const unsafe = headers.filter(([n, v]) => !safelisted(n, v)).map(([n]) => n).sort();
      if (unsafe.length || !['GET', 'HEAD', 'POST'].includes(method)) {
        log.preflights.push(`${method} ${current.href} ${unsafe.join(',')}`);
        const pre = await fetch(target, {
          method: 'OPTIONS',
          headers: { origin, 'access-control-request-method': method, ...(unsafe.length ? { 'access-control-request-headers': unsafe.join(',') } : {}) },
          redirect: 'manual',
          signal: init.signal,
        }).catch(() => refuse('preflight failed'));
        await pre.arrayBuffer();
        if (!pre.ok || !allows(pre)) refuse(`preflight answered ${pre.status}`);
        const methods = list(pre.headers.get('access-control-allow-methods'));
        if (!['GET', 'HEAD', 'POST'].includes(method) && !methods.includes(method.toLowerCase()) && !methods.includes('*')) refuse('method not allowed');
        const allowed = list(pre.headers.get('access-control-allow-headers'));
        for (const h of unsafe) if (!allowed.includes(h) && !(allowed.includes('*') && h !== 'authorization')) refuse(`header ${h} not allowed`);
      }
      const res = await fetch(target, { method, headers: [...headers, ['origin', origin]], body, redirect: 'manual', signal: init.signal }).catch((err) => {
        if (init.signal?.aborted) throw err;
        return refuse('network error');
      });
      if (!allows(res)) {
        await res.body?.cancel();
        refuse('no Access-Control-Allow-Origin');
      }
      const location = res.headers.get('location');
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        await res.body?.cancel();
        if (init.redirect === 'manual') {
          return { status: 0, statusText: '', headers: new Headers(), body: null, url: '', redirected: false, type: 'opaqueredirect' } satisfies FetchResponse;
        }
        if (init.redirect === 'error') refuse('redirected');
        current = new URL(location, current);
        redirected = true;
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      const exposed = list(res.headers.get('access-control-expose-headers'));
      const visible = new Headers();
      for (const [n, v] of res.headers) {
        if ((SAFE_RESPONSE.has(n) || exposed.includes(n) || exposed.includes('*')) && n !== 'set-cookie') visible.append(n, v);
      }
      return { status: res.status, statusText: res.statusText, headers: visible, body: res.body, url: current.href, redirected, type: 'cors' };
    }
    return refuse('too many redirects');
  };
}
