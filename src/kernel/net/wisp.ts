// A Wisp client: the network backend that works in browsers (and in Node).
//
// Wisp (https://github.com/MercuryWorkshop/wisp-protocol, version 1.2)
// carries any number of TCP streams over one WebSocket; the packets are in
// src/shared/wisp.ts. The server's first CONTINUE, on stream 0, must arrive
// before the client sends anything.
//
// The server resolves the host name it is given, so names never need to be
// resolved inside the box (dns.ts). What Wisp lacks, and how the box copes:
//
// - No confirmation that a stream connected: connect() completes once the
//   CONNECT is sent; a refused or unreachable destination shows up as an
//   error on the socket right after (SO_ERROR, the next read).
// - No half-close: shutdown(SHUT_WR) stays inside the box.
// - CLOSE drops what the server still buffers for the stream: a closed
//   socket sends its CLOSE only a moment after its last write (LINGER_MS).
// - Flow control only towards the server (CONTINUE credits, honoured here).
//   Bytes from the server that the box has not read are held per stream;
//   with WebSocketStream (Chromium) the client stops reading the WebSocket
//   while more than HOLD_LIMIT bytes are held, so memory stays bounded (and
//   every stream waits for the slowest reader). With a plain WebSocket there
//   is no way to push back and what is held is not bounded.
//
// Wisp v2 (INFO packets, extensions, password authentication) is not used:
// the client sends no Sec-WebSocket-Protocol header, which asks for v1.
// Authentication is the URL path prefix, as the protocol suggests.

import {
  WISP_CLOSE,
  WISP_CONTINUE,
  WISP_DATA,
  WISP_INFO,
  WISP_VOLUNTARY,
  decodeContinue,
  decodePacket,
  encodeClose,
  encodeConnect,
  encodePacket,
  wispUrl,
} from '../../shared/wisp.ts';
import { NetError, type NetBackend, type NetConnection, type NetSink } from './backend.ts';

/** Largest DATA payload this client sends: each DATA packet costs one credit, whatever its size. */
export const MAX_DATA = 32 * 1024;
/** Bytes held for the box across streams before reading from a WebSocketStream stops. */
export const HOLD_LIMIT = 4 * 1024 * 1024;
/** How long after its last write a closed stream sends CLOSE. */
export const LINGER_MS = 1000;

/**
 * The errno name for a close reason. `confirmed`: the stream has shown it is
 * connected (data or credit came for it); before that a network error is
 * the connection attempt failing. null: an orderly close.
 */
export function closeReasonError(reason: number, confirmed: boolean): string | null {
  switch (reason) {
    case WISP_VOLUNTARY:
      return null;
    case 0x41: // invalid destination
    case 0x48: // blocked by the server
      return 'EPERM';
    case 0x42:
      return 'EHOSTUNREACH';
    case 0x43: // the destination did not answer
    case 0x47: // a transfer timed out
      return 'ETIMEDOUT';
    case 0x44:
      return 'ECONNREFUSED';
    case 0x04: // incompatible extensions
    case 0xc0: // authentication failed
    case 0xc1:
    case 0xc2:
      return 'EACCES';
    default:
      // 0x01 unknown, 0x03 network error, 0x49 throttled, anything else.
      return confirmed ? 'ECONNRESET' : 'ECONNREFUSED';
  }
}

/** The parts of WebSocketStream used here (not in every DOM library yet). */
export interface WebSocketStreamLike {
  readonly opened: Promise<{ readable: ReadableStream<ArrayBuffer | string>; writable: WritableStream<Uint8Array> }>;
  readonly closed: Promise<unknown>;
  close(info?: { closeCode?: number; reason?: string }): void;
}
export type WebSocketStreamClass = new (url: string) => WebSocketStreamLike;

export interface WispOptions {
  /** The server's URL, ending in "/"; its path may carry a token. */
  url: string | URL;
  /** Gives up opening the WebSocket after this long (ENETUNREACH). Default 15 s. */
  timeoutMs?: number;
  /** Closes the WebSocket after this long without streams. Default 30 s. */
  idleMs?: number;
  /** The WebSocket class (default: the global one). */
  WebSocket?: typeof WebSocket;
  /** The WebSocketStream class, used when there is one (default: the global one); null: never. */
  WebSocketStream?: WebSocketStreamClass | null;
}

/** Every TCP connection of a kernel, over one WebSocket to a Wisp server. */
export class WispBackend implements NetBackend {
  readonly url: string;
  private readonly opts: WispOptions;
  private session: WispSession | null = null;

  constructor(opts: WispOptions) {
    this.url = wispUrl(opts.url);
    this.opts = opts;
  }

  async connect(host: string, port: number, sink: NetSink, window: number): Promise<NetConnection> {
    if (!(port >= 1 && port <= 65535)) throw new NetError('ECONNREFUSED', `port ${port}`);
    if (host.length === 0 || host.length > 253) throw new NetError('EHOSTUNREACH', 'bad host name');
    let s = this.session;
    if (!s || s.gone) {
      s = new WispSession(this.url, this.opts);
      this.session = s;
    }
    await s.ready;
    return s.open(host, port, sink, window);
  }

  close(): void {
    this.session?.fail('ECONNRESET', 'closed');
    this.session = null;
  }
}

interface Transport {
  send(packet: Uint8Array<ArrayBuffer>): void;
  close(): void;
}

function unrefTimer(t: ReturnType<typeof setTimeout>): void {
  (t as { unref?: () => void }).unref?.();
}

/** One WebSocket and its streams. */
class WispSession {
  readonly ready: Promise<void>;
  gone = false;
  /** Credit each new stream starts with (from the first CONTINUE). */
  private initialCredit = -1;
  private readonly streams = new Map<number, WispStream>();
  private nextId = 1;
  private transport: Transport | null = null;
  private settle: ((err?: NetError) => void) | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly idleMs: number;
  /** Bytes received for streams and not yet delivered to the box, across streams. */
  held = 0;
  private resumeReading: (() => void) | null = null;

  constructor(url: string, opts: WispOptions) {
    this.idleMs = opts.idleMs ?? 30000;
    this.ready = new Promise<void>((resolve, reject) => {
      this.settle = (err) => (err ? reject(err) : resolve());
    });
    // A rejection nobody awaits yet is not an error.
    this.ready.catch(() => {});
    const timer = setTimeout(() => this.fail('ENETUNREACH', 'the Wisp server did not answer'), opts.timeoutMs ?? 15000);
    unrefTimer(timer);
    void this.ready.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
    const WSS =
      opts.WebSocketStream === null
        ? undefined
        : (opts.WebSocketStream ?? (globalThis as { WebSocketStream?: WebSocketStreamClass }).WebSocketStream);
    try {
      this.transport = WSS ? this.openStream(WSS, url) : this.openSocket(opts.WebSocket ?? globalThis.WebSocket, url);
    } catch (err) {
      this.fail('ENETUNREACH', (err as Error).message);
    }
  }

  private openSocket(WS: typeof WebSocket | undefined, url: string): Transport {
    if (!WS) throw new Error('this host has no WebSocket');
    const ws = new WS(url);
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev: MessageEvent) => {
      if (typeof ev.data === 'string') this.fail('ECONNRESET', 'the server sent text');
      else this.packet(new Uint8Array(ev.data as ArrayBuffer));
    };
    // Some hosts (Node 22) report a failed WebSocket with "error" and no "close".
    ws.onerror = ws.onclose = () => this.fail(this.initialCredit < 0 ? 'ENETUNREACH' : 'ECONNRESET', 'the WebSocket closed');
    return {
      send: (p) => {
        if (ws.readyState === 1) ws.send(p);
      },
      close: () => {
        ws.onerror = ws.onclose = ws.onmessage = null;
        ws.close();
      },
    };
  }

  /** A WebSocketStream: reading pauses while the box has too much to read (see the top of this file). */
  private openStream(WSS: WebSocketStreamClass, url: string): Transport {
    const wss = new WSS(url);
    let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
    const pending: Uint8Array[] = [];
    void (async () => {
      try {
        const { readable, writable } = await wss.opened;
        writer = writable.getWriter();
        for (const p of pending.splice(0)) writer.write(p).catch(() => {});
        const reader = readable.getReader();
        for (;;) {
          while (this.held > HOLD_LIMIT && !this.gone) await new Promise<void>((resolve) => (this.resumeReading = resolve));
          const { value, done } = await reader.read();
          if (done || this.gone) break;
          if (typeof value === 'string') return this.fail('ECONNRESET', 'the server sent text');
          this.packet(new Uint8Array(value));
        }
      } catch {
        // The WebSocket failed or closed.
      }
      this.fail(this.initialCredit < 0 ? 'ENETUNREACH' : 'ECONNRESET', 'the WebSocket closed');
    })();
    return {
      send: (p) => {
        if (writer) writer.write(p).catch(() => {});
        else pending.push(p);
      },
      close: () => {
        try {
          wss.close();
        } catch {
          // already closed
        }
      },
    };
  }

  /** Called as streams deliver held bytes: reading may go on. */
  drained(): void {
    if (this.resumeReading && this.held <= HOLD_LIMIT / 2) {
      const resume = this.resumeReading;
      this.resumeReading = null;
      resume();
    }
  }

  send(packet: Uint8Array<ArrayBuffer>): void {
    this.transport?.send(packet);
  }

  private packet(bytes: Uint8Array): void {
    const p = decodePacket(bytes);
    if (!p) return this.fail('ECONNRESET', 'a malformed packet');
    if (this.initialCredit < 0) {
      // Wisp v1: the server speaks first, with the credit of every stream.
      const credit = p.type === WISP_CONTINUE && p.stream === 0 ? decodeContinue(p.payload) : null;
      if (credit !== null) {
        this.initialCredit = credit;
        this.settle?.();
        this.settle = null;
        this.armIdle();
      } else if (p.type === WISP_CLOSE && p.stream === 0) {
        this.fail(closeReasonError(p.payload[0] ?? 0x01, false) ?? 'ECONNREFUSED', 'the server refused the connection');
      } else {
        this.fail('ECONNRESET', p.type === WISP_INFO ? 'the server wants Wisp v2' : 'no initial CONTINUE');
      }
      return;
    }
    if (p.stream === 0) {
      // A CLOSE on stream 0 ends the whole connection; anything else there is ignored.
      if (p.type === WISP_CLOSE) this.fail(closeReasonError(p.payload[0] ?? 0x01, true) ?? 'ECONNRESET', 'the server closed');
      return;
    }
    const s = this.streams.get(p.stream);
    if (!s) return;
    const credit = p.type === WISP_CONTINUE ? decodeContinue(p.payload) : null;
    if (p.type === WISP_DATA) s.data(p.payload);
    else if (credit !== null) s.continued(credit);
    else if (p.type === WISP_CLOSE) {
      this.remove(p.stream);
      s.closedByServer(p.payload[0] ?? 0x01);
    }
  }

  open(host: string, port: number, sink: NetSink, window: number): WispStream {
    if (this.gone) throw new NetError('ENETUNREACH', 'the WebSocket closed');
    let id = this.nextId;
    while (id === 0 || this.streams.has(id)) id = (id + 1) >>> 0;
    this.nextId = (id + 1) >>> 0;
    const s = new WispStream(this, id, sink, window, this.initialCredit);
    this.streams.set(id, s);
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.send(encodeConnect(id, port, host));
    return s;
  }

  remove(id: number): void {
    if (!this.streams.delete(id)) return;
    this.armIdle();
  }

  /** Closes the WebSocket once no stream has used it for a while. */
  private armIdle(): void {
    if (this.streams.size > 0 || this.gone || this.idleTimer !== null) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.streams.size === 0) this.fail('ECONNRESET', 'idle');
    }, this.idleMs);
    unrefTimer(this.idleTimer);
  }

  /** Ends the session: pending connects fail with `code`, open streams are reset. */
  fail(code: string, message: string): void {
    if (this.gone) return;
    this.gone = true;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.settle?.(new NetError(code, message));
    this.settle = null;
    this.transport?.close();
    this.transport = null;
    const streams = [...this.streams.values()];
    this.streams.clear();
    for (const s of streams) s.reset();
    this.resumeReading?.();
  }
}

/** One TCP stream. */
class WispStream implements NetConnection {
  readonly id: number;
  private readonly session: WispSession;
  private sink: NetSink | null;
  private readonly window: number;
  /** DATA packets we may still send. */
  private credit: number;
  /** Data or credit came for this stream: it is connected. */
  private confirmed = false;
  /** Bytes delivered and not yet consumed. */
  private inFlight = 0;
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  private wantWritable = false;
  /** How the server closed the stream (undefined: it has not). */
  private serverClose: string | null | undefined = undefined;
  private lastSend = 0;
  private lingerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(session: WispSession, id: number, sink: NetSink, window: number, credit: number) {
    this.session = session;
    this.id = id;
    this.sink = sink;
    this.window = window;
    this.credit = credit;
  }

  data(payload: Uint8Array): void {
    this.confirmed = true;
    if (!this.sink || payload.byteLength === 0) return;
    this.held.push(payload);
    this.heldBytes += payload.byteLength;
    this.session.held += payload.byteLength;
    this.pump();
  }

  continued(credit: number): void {
    this.confirmed = true;
    this.credit = credit;
    if (this.wantWritable && credit > 0) {
      this.wantWritable = false;
      this.sink?.onWritable();
    }
  }

  closedByServer(reason: number): void {
    if (this.lingerTimer !== null) clearTimeout(this.lingerTimer);
    this.serverClose = closeReasonError(reason, this.confirmed);
    // An error ends the stream at once; after an orderly close the box still reads what came.
    if (this.serverClose) this.dropHeld();
    this.pump();
  }

  /** The WebSocket is gone. */
  reset(): void {
    if (this.lingerTimer !== null) clearTimeout(this.lingerTimer);
    if (this.serverClose !== undefined) return;
    this.serverClose = 'ECONNRESET';
    this.dropHeld();
    this.pump();
  }

  private dropHeld(): void {
    this.session.held -= this.heldBytes;
    this.held = [];
    this.heldBytes = 0;
    this.session.drained();
  }

  /** Delivers held bytes as the window allows, then the close. */
  private pump(): void {
    const sink = this.sink;
    if (!sink) return;
    while (this.held.length > 0 && this.inFlight < this.window) {
      let chunk = this.held[0];
      const room = this.window - this.inFlight;
      if (chunk.byteLength > room) {
        this.held[0] = chunk.subarray(room);
        chunk = chunk.subarray(0, room);
      } else {
        this.held.shift();
      }
      this.inFlight += chunk.byteLength;
      this.heldBytes -= chunk.byteLength;
      this.session.held -= chunk.byteLength;
      sink.onData(chunk);
      if (this.sink !== sink) return;
    }
    this.session.drained();
    if (this.held.length > 0 || this.serverClose === undefined) return;
    this.sink = null;
    if (this.serverClose === null) sink.onEnd();
    sink.onClose(this.serverClose);
  }

  get writeRoom(): number {
    if (!this.sink || this.serverClose !== undefined || this.session.gone) return 0;
    return this.credit * MAX_DATA;
  }

  write(data: Uint8Array): number {
    if (this.writeRoom === 0) {
      if (data.byteLength > 0) this.wantWritable = true;
      return 0;
    }
    let off = 0;
    while (off < data.byteLength && this.credit > 0) {
      const n = Math.min(MAX_DATA, data.byteLength - off);
      this.session.send(encodePacket(WISP_DATA, this.id, data.subarray(off, off + n)));
      this.credit--;
      off += n;
    }
    if (off > 0) this.lastSend = Date.now();
    if (off < data.byteLength) this.wantWritable = true;
    return off;
  }

  consumed(n: number): void {
    this.inFlight = Math.max(0, this.inFlight - n);
    this.pump();
  }

  /** Wisp cannot half-close: nothing reaches the server. */
  end(): void {}

  close(): void {
    this.sink = null;
    this.dropHeld();
    if (this.serverClose !== undefined || this.session.gone) return;
    // CLOSE drops what the server has not written yet: give it a moment after the last write.
    const sendClose = (): void => {
      this.lingerTimer = null;
      if (this.serverClose !== undefined) return;
      this.serverClose = null;
      this.session.send(encodeClose(this.id, WISP_VOLUNTARY));
      this.session.remove(this.id);
    };
    const wait = this.lastSend + LINGER_MS - Date.now();
    if (wait <= 0) return sendClose();
    this.lingerTimer = setTimeout(sendClose, wait);
    unrefTimer(this.lingerTimer);
  }
}
