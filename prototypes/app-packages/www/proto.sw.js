// The prototype's service worker: a route that gives a package's files, /__app__/<variant>/<path>, from the host page
// (host.js holds the package, as h5box would read it from the box), and a record of every request it sees (with the
// client that made it), for the host to read. The variants (host.js VARIANTS): 'a' with COEP and CORP (as the Portal's
// responses), 'b' the same with `Content-Security-Policy: sandbox allow-scripts` on documents, 'b0' that without COEP
// and CORP (does an isolated page take it?), 'b-inline' as 'b' with the entry page the host made of the files inlined,
// 'b-locked' that with a policy (LOCKED).

// 'b-locked': b-inline with a policy of h5box's own besides the sandbox: what the page may load and reach.
const LOCKED = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

const seen = [];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('message', (e) => {
  if (e.data === 'seen') e.ports[0].postMessage(seen.splice(0));
});

/** The host page's answer for `file` of the package: { type, bytes } or null. */
async function ask(file, variant) {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const c of all) {
    const u = new URL(c.url);
    if (u.pathname !== '/embed.html' && u.pathname !== '/screen.html') continue;
    const reply = await new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = (m) => resolve(m.data);
      setTimeout(() => resolve(undefined), 2000);
      c.postMessage({ file, variant }, [ch.port2]);
    });
    if (reply !== undefined) return reply;
  }
  return null;
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  seen.push({ path: url.pathname, dest: e.request.destination, mode: e.request.mode, client: e.clientId || null, resulting: e.resultingClientId || null });
  if (!url.pathname.startsWith('/__app__/')) return;
  const [, , variant, ...rest] = url.pathname.split('/');
  const file = rest.join('/') || 'index.html';
  e.respondWith(
    (async () => {
      const f = await ask(file, variant);
      if (!f) return new Response('no such file in the package\n', { status: 404, headers: { 'Content-Type': 'text/plain', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } });
      const headers = { 'Content-Type': f.type, 'Cache-Control': 'no-store' };
      if (variant !== 'b0') Object.assign(headers, { 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      if (variant.startsWith('b') && f.type.startsWith('text/html')) headers['Content-Security-Policy'] = variant === 'b-locked' ? LOCKED : 'sandbox allow-scripts';
      return new Response(f.bytes, { status: 200, headers });
    })(),
  );
});
