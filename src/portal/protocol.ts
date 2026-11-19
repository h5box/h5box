// Messages between the portal service worker, the page that owns a box and
// documents loaded through a portal.
//
//   service worker → every window:  OwnerQuery, with a MessagePort
//   owner → service worker, on it:  { type: 'owner' }; the port is then theirs
//   service worker → owner:         FetchOp | ConnectOp | { type: 'cancel' }
//   owner → service worker:         FetchReply
//
// A document asks for a connection with a ConnectRequest to the service
// worker and a MessagePort; the owner answers on that port (ConnectReply).
//
// The embedder's policy (PortalOptions.csp) is in the URL the worker is
// registered with (portalWorkerUrl): one per origin. A PolicyQuery with a
// MessagePort asks the worker which policy it adds (a Policy on the port);
// once activated, it tells every window the same (a Policy).

/** URL path prefix of portals: /__portal__/<box id>/<port>/<path>. */
export const PORTAL_PREFIX = '/__portal__/';
export const OWNER_QUERY = 'h5box-portal';
export const CONNECT_REQUEST = 'h5box-portal-connect';
/** Attribute of the script element that installs the WebSocket shim: "<box id>/<port>". */
export const SHIM_ATTRIBUTE = 'data-h5box-portal';
/** The longest Content-Security-Policy the embedder may add to a box's portal responses (PortalOptions.csp). */
export const PORTAL_CSP_MAX = 4096;

/**
 * What is wrong with `csp` as the policy added to a box's portal responses (PortalOptions.csp), or null. It
 * must be one policy of printable ASCII: nothing that ends a header (CR, LF, NUL) or would let it take more
 * than its own place in the header list, where browsers split at commas and keep double quotes together.
 */
export function portalPolicyError(csp: unknown): string | null {
  if (typeof csp !== 'string') return `must be a string, not ${csp === null ? 'null' : typeof csp}`;
  if (!csp.trim()) return 'is empty';
  if (csp.length > PORTAL_CSP_MAX) return `is longer than ${PORTAL_CSP_MAX} characters`;
  const bad = /[^\x20-\x7e]|[,"]/.exec(csp);
  if (bad) return `has ${JSON.stringify(bad[0])} at ${bad.index}: one policy, of printable ASCII without commas or double quotes`;
  return null;
}

/** The query parameter of the portal service worker's URL that holds the embedder's policy (PortalOptions.csp). */
const POLICY_PARAM = 'csp';

/** `script` (portal.sw.js) as the URL to register the portal service worker with: with `csp` in it, or with none. */
export function portalWorkerUrl(script: URL, csp: string | undefined): string {
  const url = new URL(script);
  url.searchParams.delete(POLICY_PARAM);
  if (csp !== undefined) url.searchParams.append(POLICY_PARAM, csp);
  return url.href;
}

/** What the URL of a portal service worker (portalWorkerUrl) says: the policy (null: none), and the script's URL without it. */
export function portalWorkerPolicy(href: string): { csp: string | null; script: URL } {
  const script = new URL(href);
  const csp = script.searchParams.get(POLICY_PARAM) || null;
  script.searchParams.delete(POLICY_PARAM);
  return { csp, script };
}

/** The directives that decide whether a document may start a worker of a URL, a service worker too, in the order they apply. */
const WORKER_DIRECTIVES = ['worker-src', 'child-src', 'script-src', 'default-src'];
/** Sources that let in no script at a URL of the document's origin: blob: workers take the policy of the document. */
const NO_SCRIPT_URL = /^('none'|'unsafe-inline'|'unsafe-eval'|'wasm-unsafe-eval'|'unsafe-hashes'|'report-sample'|'inline-speculation-rules'|'nonce-[^']*'|'sha(256|384|512)-[^']*'|blob:|data:)$/i;

/**
 * What in `csp` (a valid PortalOptions.csp) lets a document under it register a service worker from a script of its
 * own origin, or null if nothing does. A page of the box that may could register the portal service worker again,
 * with another policy or none (docs/architecture.md, Portal: 信任模型). Directives fall back from worker-src to
 * child-src, script-src and default-src; 'strict-dynamic' lets in any script that no parser inserted; a host
 * source is taken to name the document's origin.
 */
export function portalPolicyLeak(csp: string): string | null {
  const directives = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    // The first of a name counts.
    if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), sources);
  }
  const name = WORKER_DIRECTIVES.find((d) => directives.has(d));
  if (!name) return `it has none of ${WORKER_DIRECTIVES.join(', ')}`;
  const lets = (directives.get(name) as string[]).filter((source) => !NO_SCRIPT_URL.test(source));
  return lets.length ? `${name} allows ${lets.join(' ')}` : null;
}

export const POLICY_QUERY = 'h5box-portal-policy-query';
export const POLICY = 'h5box-portal-policy';

/** Comes with a MessagePort, on which the worker answers with a Policy. */
export interface PolicyQuery {
  type: typeof POLICY_QUERY;
}

/** The policy the portal service worker adds to every response it gives for a box (null: none). */
export interface Policy {
  type: typeof POLICY;
  csp: string | null;
}

export interface OwnerQuery {
  type: typeof OWNER_QUERY;
  box: string;
}

export interface PlainRequest {
  method: string;
  path: string;
  headers: [string, string][];
  body: Uint8Array | null;
}

export interface FetchOp {
  type: 'fetch';
  port: number;
  request: PlainRequest;
}

/** Comes with the requesting document's MessagePort, which receives a ConnectReply. */
export interface ConnectOp {
  type: 'connect';
  port: number;
  /** A Web Lock the document holds while it uses the connection (see ConnectRequest). */
  lock: string;
}

export type FetchReply =
  | {
      type: 'response';
      status: number;
      statusText: string;
      /** The server's, as it sent them (the worker adds the embedder's policy, PortalOptions.csp). */
      headers: [string, string][];
      /** A transferred stream; the whole body where streams cannot be transferred. */
      body: ReadableStream<Uint8Array> | Uint8Array;
    }
  | { type: 'error'; message: string };

export interface ConnectRequest {
  type: typeof CONNECT_REQUEST;
  box: string;
  port: number;
  /**
   * The name of a Web Lock the document holds for as long as it uses the
   * connection. The browser releases it when the document goes away, closed
   * or not, which is how the owner learns to close the connection.
   */
  lock: string;
}

export type ConnectReply =
  | { type: 'connected'; readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> }
  | { type: 'error'; message: string };
