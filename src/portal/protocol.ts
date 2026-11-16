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
