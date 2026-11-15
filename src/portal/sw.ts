// The portal service worker.
//
// It gives servers running inside a pod a URL on the page's own origin:
//
//   /__portal__/<pod id>/<port>/<path>
//
// Requests to those URLs never reach the network. The worker asks the page
// that owns the pod to perform the request against the pod's TCP port and
// answers with the result. Pages loaded through a portal (for example in an
// iframe) keep working when they use absolute paths such as "/style.css":
// requests made by a portal document are routed back to the same portal.

// (Typed alias: this file is checked together with DOM typings.)
const sw = self as unknown as ServiceWorkerGlobalScope;
export {};

const PREFIX = '/__portal__/';
const TIMEOUT_MS = 30000;

interface Target {
  pod: string;
  port: number;
  path: string;
}

interface PortalReply {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
}

/** Documents that were loaded through a portal, by client id. */
const portalClients = new Map<string, { pod: string; port: number }>();

function parse(pathname: string, search: string): Target | null {
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length);
  const m = /^([^/]+)\/(\d+)(\/.*)?$/.exec(rest);
  if (!m) return null;
  return { pod: m[1], port: Number(m[2]), path: (m[3] ?? '/') + search };
}

sw.addEventListener('install', () => {
  void sw.skipWaiting();
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(sw.clients.claim());
});

sw.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== sw.location.origin) return;

  let target = parse(url.pathname, url.search);
  if (!target) {
    // A request made *by* a portal document for an absolute path.
    let owner = portalClients.get(event.clientId);
    if (!owner && event.request.referrer) {
      const ref = new URL(event.request.referrer);
      const viaReferrer = ref.origin === url.origin ? parse(ref.pathname, '') : null;
      if (viaReferrer) owner = viaReferrer;
    }
    if (!owner) return; // not ours: let the browser handle it normally
    target = { pod: owner.pod, port: owner.port, path: url.pathname + url.search };
  }

  // Remember documents loaded through a portal so their subresources follow.
  const docClient = event.resultingClientId || (event.request.mode === 'navigate' ? event.clientId : '');
  if (docClient) portalClients.set(docClient, { pod: target.pod, port: target.port });

  event.respondWith(forward(target, event.request));
});

function failure(status: number, message: string): Response {
  return new Response(message + '\n', {
    status,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    },
  });
}

async function forward(target: Target, request: Request): Promise<Response> {
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? new Uint8Array(await request.arrayBuffer()) : null;
  const message = {
    type: 'linuxkit-portal-request',
    pod: target.pod,
    port: target.port,
    request: { method: request.method, path: target.path, headers: [...request.headers], body },
  };

  // The page that owns the pod answers; every other page ignores the message.
  const windows = await sw.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (windows.length === 0) return failure(502, 'The pod that serves this address is not running.');
  const reply = await new Promise<{ response?: PortalReply; error?: string }>((resolve) => {
    const timer = setTimeout(
      () => resolve({ error: 'The pod that serves this address did not answer (is its page still open?).' }),
      TIMEOUT_MS,
    );
    for (const client of windows) {
      const channel = new MessageChannel();
      channel.port1.onmessage = (ev: MessageEvent) => {
        clearTimeout(timer);
        resolve(ev.data);
      };
      client.postMessage(message, [channel.port2]);
    }
  });
  if (reply.error || !reply.response) return failure(502, reply.error ?? 'portal error');

  const r = reply.response;
  const headers = new Headers();
  for (const [name, value] of r.headers) {
    const lower = name.toLowerCase();
    // The body arrives decoded and complete: drop framing headers.
    if (
      lower === 'content-encoding' ||
      lower === 'content-length' ||
      lower === 'transfer-encoding' ||
      lower === 'connection'
    ) {
      continue;
    }
    headers.append(name, value);
  }
  // Let the response be embedded by the (cross-origin isolated) pod page.
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  const nullBody = r.status === 204 || r.status === 205 || r.status === 304 || request.method === 'HEAD';
  return new Response(nullBody ? null : (r.body as BodyInit), {
    status: r.status,
    statusText: r.statusText,
    headers,
  });
}
