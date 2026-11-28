// The protocol between a relay (relay/server.ts) and a page that shares
// ports in its box through it (share.ts). One WebSocket carries both:
//
// Streams, in Wisp v1 packets (src/shared/wisp.ts, binary messages), with
// the roles turned around: the relay accepts connections from the public
// and opens a stream for each (CONNECT, as a Wisp client would, naming the
// share and its port); the page connects the stream to that port in its box
// (as a Wisp server connects to a host). Where this differs from Wisp, both
// ends being h5box's own:
//
// - Credit in both directions. Each side first sends CONTINUE on stream 0:
//   how many DATA packets the other may send ahead on every new stream. The
//   sender's credit becomes the value of each CONTINUE (Wisp's "buffer
//   remaining"); a receiver sends CONTINUE(id, credit) again only once the
//   sender has used all of it (so nothing is in flight that the value would
//   not count) and all it received has been passed on. A receiver therefore
//   never holds more than one credit's worth; more is a protocol error.
//   Nothing is read from an endpoint without credit, so a slow reader on
//   either side stops the writer on the other, and no side buffers without
//   bound. The price: a stream moves at most TUNNEL_CREDIT packets per round trip.
// - Half-close: an empty DATA packet ends one direction (a TCP FIN; it costs
//   no credit). A stream is done, and forgotten by both sides, once both
//   directions have ended and been passed on.
// - CLOSE aborts a stream at once, both ways: what is still queued is
//   dropped. Its reason is a Wisp close reason.
// - DATA carries at most TUNNEL_DATA bytes.
//
// Control messages, as JSON text messages (ControlMessage): the page
// registers a share with a secret and a port, the relay answers with its URL.
// The share's id is derived from the secret (shareId), so only whoever holds
// the secret can claim the id again, after reconnecting.

import {
  WISP_CLOSE,
  WISP_CONNECT,
  WISP_CONTINUE,
  WISP_DATA,
  WISP_NETWORK_ERROR,
  WISP_TCP,
  WISP_THROTTLED,
  WISP_UNSPECIFIED,
  decodeConnect,
  decodeContinue,
  decodePacket,
  encodeClose,
  encodeConnect,
  encodeContinue,
  encodePacket,
} from '../shared/wisp.ts';

/** Most bytes in one DATA packet. */
export const TUNNEL_DATA = 32 * 1024;
/** DATA packets the other side may send ahead on a stream. */
export const TUNNEL_CREDIT = 16;
/** Streams a tunnel accepts at once (CONNECTs beyond are refused). */
export const TUNNEL_STREAMS = 256;

/** One end of the streams: a connection in the box, or one from the public. */
export interface Endpoint {
  /** Up to `max` bytes, waiting for some; empty at the end of the stream. Rejects if the connection broke. */
  read(max: number): Promise<Uint8Array>;
  /** Resolves once the bytes are taken (so that more may come). */
  write(data: Uint8Array): Promise<void>;
  /** Nothing more will be written (half-close). */
  end(): void;
  /** Releases the endpoint: after both directions ended, or aborted with a Wisp close `reason`. */
  close(reason?: number): void;
}

export interface TunnelOptions {
  /** Sends a packet to the other side (one binary WebSocket message). */
  send(packet: Uint8Array<ArrayBuffer>): void;
  /**
   * The endpoint for a stream the other side opens, or a Wisp close reason
   * to refuse it. Without it, CONNECT is a protocol error.
   */
  accept?(host: string, port: number): Promise<Endpoint | number>;
  /**
   * Null while the WebSocket can take more; otherwise resolves once it can. Each stream asks before it reads its
   * endpoint for a DATA packet, so that a side that does not read stops the endpoints' reads (their connections then
   * stop at TCP) rather than filling this side's send buffer.
   */
  room?(): Promise<void> | null;
}

/** The other side broke the protocol: close the WebSocket. */
export class TunnelError extends Error {}

interface Stream {
  readonly id: number;
  /** What the stream was opened for: the share's id, and its port. */
  readonly host: string;
  endpoint: Endpoint | null;
  /** DATA received and not yet written to the endpoint; an empty one is the end. */
  readonly inbox: Uint8Array[];
  writing: boolean;
  /** DATA packets received since credit was last given (at most TUNNEL_CREDIT). */
  received: number;
  /** DATA packets that may still be sent. */
  credit: number;
  /** Wakes the sender waiting for credit. */
  wake: (() => void) | null;
  /** The other side's end arrived / was passed to the endpoint; ours was sent. */
  gotEnd: boolean;
  passedEnd: boolean;
  sentEnd: boolean;
  gone: boolean;
}

/** The streams of one WebSocket. */
export class Tunnel {
  private readonly opts: TunnelOptions;
  private readonly streams = new Map<number, Stream>();
  /** Credit of every new stream towards the other side (its first CONTINUE); -1 until it came. */
  private peerCredit = -1;
  private nextId = 1;
  private closed = false;

  constructor(opts: TunnelOptions) {
    this.opts = opts;
  }

  /** Gives the other side its credit: call once, as the WebSocket opens. */
  start(): void {
    this.opts.send(encodeContinue(0, TUNNEL_CREDIT));
  }

  /** The other side has given its credit: streams can be opened. */
  get ready(): boolean {
    return this.peerCredit >= 0 && !this.closed;
  }

  /** Streams open now. */
  get size(): number {
    return this.streams.size;
  }

  /** Handles a packet from the other side; throws a TunnelError if it breaks the protocol. */
  receive(bytes: Uint8Array): void {
    if (this.closed) return;
    const p = decodePacket(bytes);
    if (!p) throw new TunnelError('a malformed packet');
    if (p.stream === 0) {
      const credit = p.type === WISP_CONTINUE ? decodeContinue(p.payload) : null;
      if (credit === null || this.peerCredit >= 0) throw new TunnelError(`unexpected packet ${p.type} on stream 0`);
      if (credit > TUNNEL_CREDIT) throw new TunnelError(`an initial credit of ${credit}, beyond ${TUNNEL_CREDIT}`);
      this.peerCredit = credit;
      return;
    }
    if (this.peerCredit < 0) throw new TunnelError('no initial CONTINUE');
    if (p.type === WISP_CONNECT) return this.connected(p.stream, p.payload);
    const s = this.streams.get(p.stream);
    if (p.type === WISP_DATA) {
      if (s) this.data(s, p.payload);
    } else if (p.type === WISP_CONTINUE) {
      const credit = decodeContinue(p.payload);
      if (credit === null) throw new TunnelError('a malformed CONTINUE');
      if (s) {
        // Credit is given again only once all of it is spent, and never more than a receiver may hold.
        if (credit > TUNNEL_CREDIT || s.credit > 0) throw new TunnelError(`a CONTINUE of ${credit} with ${s.credit} unspent`);
        s.credit = credit;
        wake(s);
      }
    } else if (p.type === WISP_CLOSE) {
      if (s) this.drop(s, p.payload[0] ?? WISP_UNSPECIFIED, false);
    } else {
      throw new TunnelError(`unknown packet type ${p.type}`);
    }
  }

  /** Opens a stream to `host` and `port` on the other side, for `endpoint`. Returns its id. */
  open(host: string, port: number, endpoint: Endpoint): number {
    if (!this.ready) throw new Error('the tunnel is not ready');
    let id = this.nextId;
    while (id === 0 || this.streams.has(id)) id = (id + 1) >>> 0;
    this.nextId = (id + 1) >>> 0;
    const s = this.add(id, host);
    this.opts.send(encodeConnect(id, port, host));
    this.attach(s, endpoint);
    return id;
  }

  /**
   * Aborts a stream whose endpoint broke, telling the other side. (A broken
   * endpoint is also noticed when it is next read or written, but a stream
   * may wait for credit for a long time.)
   */
  reset(id: number): void {
    const s = this.streams.get(id);
    if (s) this.drop(s, WISP_NETWORK_ERROR, true);
  }

  /** Aborts the streams opened for `host`, telling the other side. */
  abort(host: string, reason: number): void {
    for (const s of [...this.streams.values()]) if (s.host === host) this.drop(s, reason, true);
  }

  /** The WebSocket is gone: every stream is aborted. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const s of [...this.streams.values()]) this.drop(s, WISP_NETWORK_ERROR, false);
  }

  private add(id: number, host: string): Stream {
    const s: Stream = {
      id,
      host,
      endpoint: null,
      inbox: [],
      writing: false,
      received: 0,
      credit: this.peerCredit,
      wake: null,
      gotEnd: false,
      passedEnd: false,
      sentEnd: false,
      gone: false,
    };
    this.streams.set(id, s);
    return s;
  }

  private connected(id: number, payload: Uint8Array): void {
    const accept = this.opts.accept;
    const c = decodeConnect(payload);
    if (!accept || !c || c.type !== WISP_TCP || this.streams.has(id)) throw new TunnelError('unexpected CONNECT');
    if (this.streams.size >= TUNNEL_STREAMS) return this.opts.send(encodeClose(id, WISP_THROTTLED));
    const s = this.add(id, c.host);
    accept(c.host, c.port).then(
      (endpoint) => {
        if (typeof endpoint === 'number') this.drop(s, endpoint, true);
        else if (s.gone) endpoint.close(WISP_NETWORK_ERROR);
        else this.attach(s, endpoint);
      },
      () => this.drop(s, WISP_NETWORK_ERROR, true),
    );
  }

  private attach(s: Stream, endpoint: Endpoint): void {
    s.endpoint = endpoint;
    void this.pumpIn(s);
    void this.pumpOut(s);
  }

  private data(s: Stream, payload: Uint8Array): void {
    if (s.gotEnd) throw new TunnelError('DATA after the end of a stream');
    if (payload.byteLength === 0) s.gotEnd = true;
    else if (payload.byteLength > TUNNEL_DATA || ++s.received > TUNNEL_CREDIT) throw new TunnelError('DATA beyond the credit');
    s.inbox.push(payload);
    void this.pumpIn(s);
  }

  /** Writes what arrived to the endpoint, in order; gives credit again once all of it was used and written. */
  private async pumpIn(s: Stream): Promise<void> {
    const endpoint = s.endpoint;
    if (!endpoint || s.writing) return;
    s.writing = true;
    try {
      while (s.inbox.length > 0 && !s.gone) {
        const chunk = s.inbox.shift() as Uint8Array;
        if (chunk.byteLength > 0) {
          await endpoint.write(chunk);
        } else {
          endpoint.end();
          s.passedEnd = true;
        }
      }
    } catch {
      this.drop(s, WISP_NETWORK_ERROR, true);
    } finally {
      s.writing = false;
    }
    if (s.gone) return;
    if (s.received === TUNNEL_CREDIT) {
      s.received = 0;
      this.opts.send(encodeContinue(s.id, TUNNEL_CREDIT));
    }
    this.settle(s);
  }

  /** Reads from the endpoint and sends, while there is credit; then the end. */
  private async pumpOut(s: Stream): Promise<void> {
    const endpoint = s.endpoint as Endpoint;
    try {
      for (;;) {
        while (s.credit <= 0 && !s.gone) await new Promise<void>((resolve) => (s.wake = resolve));
        if (s.gone) return;
        const room = this.opts.room?.();
        if (room) {
          await room;
          if (s.gone) return;
        }
        const chunk = await endpoint.read(TUNNEL_DATA);
        if (s.gone) return;
        this.opts.send(encodePacket(WISP_DATA, s.id, chunk));
        if (chunk.byteLength === 0) break;
        s.credit--;
      }
    } catch {
      return this.drop(s, WISP_NETWORK_ERROR, true);
    }
    s.sentEnd = true;
    this.settle(s);
  }

  /** Both directions ended: the stream is done. */
  private settle(s: Stream): void {
    if (s.gone || !s.sentEnd || !s.passedEnd) return;
    s.gone = true;
    this.streams.delete(s.id);
    s.endpoint?.close();
  }

  private drop(s: Stream, reason: number, notify: boolean): void {
    if (s.gone) return;
    s.gone = true;
    this.streams.delete(s.id);
    s.inbox.length = 0;
    if (notify && !this.closed) this.opts.send(encodeClose(s.id, reason));
    s.endpoint?.close(reason);
    wake(s);
  }
}

function wake(s: Stream): void {
  const w = s.wake;
  s.wake = null;
  w?.();
}

// --- control messages -------------------------------------------------------------------

/** JSON text messages: page → relay, then relay → page. */
export type ControlMessage =
  | { type: 'share'; secret: string; port: number }
  | { type: 'unshare'; id: string }
  | { type: 'ping' }
  | { type: 'shared'; id: string; url: string }
  | { type: 'refused'; id: string; reason: string }
  | { type: 'unshared'; id: string; reason: string }
  | { type: 'pong' };

/** What a share's secret looks like on the wire: base64url, at least 128 bits. */
export const SECRET_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
/** Characters of a share id: 160 bits in lower-case base32, so that it is a DNS label. */
export const SHARE_ID_LENGTH = 32;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** The id of the share registered with `secret`: the first 160 bits of its SHA-256, in base32. */
export async function shareId(secret: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`h5box share id\n${secret}`)));
  let id = '';
  let value = 0;
  let bits = 0;
  for (const byte of hash) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    for (; bits >= 5 && id.length < SHARE_ID_LENGTH; bits -= 5) id += BASE32[(value >>> (bits - 5)) & 31];
  }
  return id;
}
