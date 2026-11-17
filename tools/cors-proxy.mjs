#!/usr/bin/env node
// A stateless CORS proxy: the one thing to deploy when the fetch network
// (docs/fetch-network.md) must reach sites that do not allow cross-origin
// requests, git hosts above all, and no gateway runs. It forwards a request
// to the URL in its query and answers with Access-Control-Allow-Origin; it
// keeps nothing (no cookies, no cache, no log). A token the box sends (for a
// push) passes through it: run it where you would trust with that token.
//
// One handler of the standard fetch() API: a Cloudflare Worker (`export
// default`, with ALLOW_ORIGINS and ALLOW_HOSTS as variables), Deno
// (`Deno.serve(corsProxy({...}))`), Bun; under Node:
//
//   ALLOW_ORIGINS=https://app.example node tools/cors-proxy.mjs [port=8787]
//
// The fetch network then uses it with { proxy: 'https://<the proxy>/?{url}' }
// (the demo: &proxy=https://<the proxy>/?{url}).

/** Where it may go unless told: git hosts and GitHub's downloads. */
export const DEFAULT_HOSTS = ['github.com', 'codeload.github.com', '*.githubusercontent.com', 'gitlab.com', 'gitee.com', 'bitbucket.org'];
const HOP = ['connection', 'keep-alive', 'transfer-encoding', 'te', 'upgrade', 'proxy-authorization', 'proxy-connection'];
const PRIVATE = ['origin', 'referer', 'cookie', 'host'];

/** The handler: requests from `origins` (or "*") to `hosts` (exact, or "*.domain"), over HTTPS. */
export function corsProxy({ origins, hosts = DEFAULT_HOSTS }) {
  const hostAllowed = (name) => hosts.some((h) => name === h || (h.startsWith('*.') && name.endsWith(h.slice(1))));
  return async (req) => {
    const origin = req.headers.get('origin') ?? '';
    const allowed = origins.includes('*') || origins.includes(origin);
    const cors = { 'access-control-allow-origin': allowed ? origin || '*' : 'null', vary: 'origin' };
    if (req.method === 'OPTIONS') {
      const asked = req.headers.get('access-control-request-headers') ?? '';
      const allow = { 'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE', 'access-control-allow-headers': asked, 'access-control-max-age': '86400' };
      return new Response(null, { status: 204, headers: { ...cors, ...allow } });
    }
    let target;
    try {
      target = new URL(decodeURIComponent(new URL(req.url).search.slice(1)));
    } catch {
      return new Response('usage: /?<the encoded URL>\n', { status: 400, headers: cors });
    }
    if (!allowed || target.protocol !== 'https:' || !hostAllowed(target.hostname)) {
      return new Response(`not allowed: ${origin || 'no origin'} to ${target.host}\n`, { status: 403, headers: cors });
    }
    const headers = new Headers(req.headers);
    for (const name of [...headers.keys()]) {
      if (HOP.includes(name) || PRIVATE.includes(name) || /^(sec-|cf-|x-forwarded-)/.test(name)) headers.delete(name);
    }
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body;
    const res = await fetch(target, { method: req.method, headers, body, duplex: 'half', redirect: 'manual' });
    const out = new Headers(res.headers);
    // A redirect leads to the proxy again; the client sees where it ended (git learns its repository's URL so).
    const location = res.headers.get('location');
    if (location) {
      const self = new URL(req.url);
      out.set('location', `${self.origin}${self.pathname}?${encodeURIComponent(new URL(location, target).href)}`);
    }
    // fetch() has decoded the body already; the cookies are not the page's.
    for (const name of ['content-encoding', 'content-length', 'set-cookie', ...HOP]) out.delete(name);
    for (const [name, value] of Object.entries({ ...cors, 'access-control-expose-headers': '*' })) out.set(name, value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
  };
}

const list = (value) => (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/** A Cloudflare Worker: ALLOW_ORIGINS and ALLOW_HOSTS (comma-separated) from its variables. */
export default {
  fetch: (req, env) => corsProxy({ origins: list(env.ALLOW_ORIGINS), hosts: env.ALLOW_HOSTS ? list(env.ALLOW_HOSTS) : DEFAULT_HOSTS })(req),
};

// Under Node: a small server around the handler.
if (typeof process !== 'undefined' && process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href) {
  const { createServer } = await import('node:http');
  const { Readable } = await import('node:stream');
  const origins = list(process.env.ALLOW_ORIGINS);
  if (!origins.length) throw new Error('ALLOW_ORIGINS: the origins of the pages that may use the proxy ("*" for any)');
  const handler = corsProxy({ origins, hosts: process.env.ALLOW_HOSTS ? list(process.env.ALLOW_HOSTS) : DEFAULT_HOSTS });
  const port = Number(process.argv[2] ?? 8787);
  createServer(async (req, res) => {
    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : Readable.toWeb(req);
    const headers = Object.entries(req.headers).flatMap(([n, v]) => (Array.isArray(v) ? v.map((x) => [n, x]) : [[n, v]]));
    const answer = await handler(new Request(`http://${req.headers.host}${req.url}`, { method: req.method, headers, body, duplex: 'half' })).catch(
      (err) => new Response(`${err.cause?.message ?? err.message}\n`, { status: 502, headers: { 'access-control-allow-origin': req.headers.origin ?? '*' } }),
    );
    res.writeHead(answer.status, [...answer.headers].flat());
    if (answer.body) Readable.fromWeb(answer.body).pipe(res);
    else res.end();
  }).listen(port, () => console.log(`CORS proxy on http://localhost:${port}/?<URL>, for ${origins.join(' ')}`));
}
