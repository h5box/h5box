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
      /** The server's, after the embedder's policy (PortalOptions.csp) when there is one: the owner puts it first. */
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
