// A WebSocket client (RFC 6455) over a byte stream, with the browser's
// WebSocket interface. box.webSocket() runs it over a connection into the
// box; documents loaded through a portal get it from the shim (see shim.ts).
//
// It speaks the protocol itself: the opening handshake (Sec-WebSocket-Key
// and -Accept, subprotocols), masked client frames, text and binary
// messages, fragmented messages, ping/pong and the closing handshake. It
// offers no extensions (no compression).

import { headEnd, parseHead } from '../kernel/net/http.ts';

/** The two directions of a connection to the server. */
export interface ByteDuplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  /** Called once the WebSocket is done with the connection. */
  close?(): void;
}

export interface WebSocketTarget {
  /** The value of the url property. */
  url: string;
  /** The Host header. */
  host: string;
  /** Path and query string of the request. */
  path: string;
  protocols?: string | string[];
  /** More handshake headers, such as Origin or Cookie. */
  headers?: [string, string][];
}

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MAX_HEAD = 64 * 1024;
/** How long close() waits for the server's half of the closing handshake. */
const CLOSE_TIMEOUT_MS = 5000;
/** How long to wait for the server to drop the connection after the closing handshake. */
const LINGER_MS = 1000;

const encoder = new TextEncoder();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const ignore = (): void => {};

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

/** A client frame: FIN set, masked with a fresh key. */
function encodeFrame(opcode: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const n = payload.byteLength;
  const lengthBytes = n < 126 ? 0 : n < 65536 ? 2 : 8;
  const frame = new Uint8Array(2 + lengthBytes + 4 + n);
  frame[0] = 0x80 | opcode;
  frame[1] = 0x80 | (n < 126 ? n : n < 65536 ? 126 : 127);
  for (let i = 0, v = n; i < lengthBytes; i++, v = Math.floor(v / 256)) frame[1 + lengthBytes - i] = v % 256;
  const mask = crypto.getRandomValues(new Uint8Array(4));
  const at = 2 + lengthBytes;
  frame.set(mask, at);
  for (let i = 0; i < n; i++) frame[at + 4 + i] = payload[i] ^ mask[i & 3];
  return frame;
}

/** Received bytes waiting to be parsed. */
class ByteQueue {
  private chunks: Uint8Array[] = [];
  length = 0;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.byteLength;
  }

  take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let off = 0; off < n; ) {
      const c = this.chunks[0];
      const k = Math.min(c.byteLength, n - off);
      out.set(c.subarray(0, k), off);
      off += k;
      if (k === c.byteLength) this.chunks.shift();
      else this.chunks[0] = c.subarray(k);
    }
    this.length -= n;
    return out;
  }
}

function closeEvent(code: number, reason: string, wasClean: boolean): Event {
  if (typeof CloseEvent === 'function') return new CloseEvent('close', { code, reason, wasClean });
  return Object.assign(new Event('close'), { code, reason, wasClean });
}

type Handler<E extends Event> = ((this: BoxWebSocket, ev: E) => unknown) | null;

export class BoxWebSocket extends EventTarget {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  declare readonly CONNECTING: 0;
  declare readonly OPEN: 1;
  declare readonly CLOSING: 2;
  declare readonly CLOSED: 3;

  readonly url: string;
  /** How binary messages are delivered: as a Blob or an ArrayBuffer. */
  binaryType: BinaryType = 'blob';
  onopen: Handler<Event> = null;
  onmessage: Handler<MessageEvent> = null;
  onerror: Handler<Event> = null;
  onclose: Handler<CloseEvent> = null;

  #state = CONNECTING;
  #protocol = '';
  #buffered = 0;
  #duplex: ByteDuplex | null = null;
  #reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  #writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  /** Frames are written one after another, in this chain. */
  #out: Promise<void> = Promise.resolve();
  #closeSent = false;
  #closeTimer: ReturnType<typeof setTimeout> | undefined;
  #done = false;

  /** `connect` is called once the arguments have been checked. */
  constructor(connect: () => Promise<ByteDuplex>, target: WebSocketTarget) {
    super();
    const protocols = target.protocols === undefined ? [] : typeof target.protocols === 'string' ? [target.protocols] : [...target.protocols];
    if (protocols.some((p) => !TOKEN.test(p)) || new Set(protocols).size !== protocols.length) {
      throw new DOMException('The subprotocol is invalid or repeated.', 'SyntaxError');
    }
    this.url = target.url;
    for (const type of ['open', 'message', 'error', 'close']) {
      this.addEventListener(type, (event) => {
        const handler = (this as unknown as Record<string, unknown>)[`on${type}`];
        if (typeof handler === 'function') handler.call(this, event);
      });
    }
    void this.#run(connect, target, protocols);
  }

  get readyState(): number {
    return this.#state;
  }

  /** Bytes passed to send() and not yet handed to the connection. */
  get bufferedAmount(): number {
    return this.#buffered;
  }

  /** The subprotocol the server chose. */
  get protocol(): string {
    return this.#protocol;
  }

  /** No extensions are offered. */
  get extensions(): string {
    return '';
  }

  send(data: string | ArrayBufferLike | ArrayBufferView | Blob): void {
    if (this.#state === CONNECTING) {
      throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
    }
    let payload: Uint8Array | Blob;
    if (typeof data === 'string') payload = encoder.encode(data);
    else if (data instanceof Blob) payload = data;
    else if (ArrayBuffer.isView(data)) payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    else payload = new Uint8Array(data).slice();
    const size = payload instanceof Blob ? payload.size : payload.byteLength;
    this.#buffered += size;
    // After close(), data is counted but not sent, as browsers do.
    if (this.#state !== OPEN) return;
    this.#write(typeof data === 'string' ? 1 : 2, payload, size);
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999)) {
      throw new DOMException(`The close code must be 1000 or between 3000 and 4999, not ${code}.`, 'InvalidAccessError');
    }
    const reasonBytes = encoder.encode(reason ?? '');
    if (reasonBytes.byteLength > 123) throw new DOMException('The close reason is longer than 123 bytes.', 'SyntaxError');
    if (this.#state === CLOSING || this.#state === CLOSED) return;
    const wasConnecting = this.#state === CONNECTING;
    this.#state = CLOSING;
    if (wasConnecting) {
      queueMicrotask(() => this.#fail());
      return;
    }
    this.#sendClose(code ?? (reasonBytes.byteLength ? 1000 : undefined), reasonBytes);
    this.#closeTimer = setTimeout(() => {
      this.#abortTransport();
      this.#finish(1006, '', false);
    }, CLOSE_TIMEOUT_MS);
  }

  async #run(connect: () => Promise<ByteDuplex>, target: WebSocketTarget, protocols: string[]): Promise<void> {
    try {
      const duplex = await connect();
      this.#duplex = duplex;
      this.#reader = duplex.readable.getReader();
      this.#writer = duplex.writable.getWriter();
      // close() was called while connecting: it has failed the connection already.
      if (this.#state !== CONNECTING) return this.#abortTransport();

      const key = base64(crypto.getRandomValues(new Uint8Array(16)));
      let request =
        `GET ${target.path} HTTP/1.1\r\nHost: ${target.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`;
      if (protocols.length) request += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
      for (const [name, value] of target.headers ?? []) request += `${name}: ${value}\r\n`;
      await this.#writer.write(encoder.encode(request + '\r\n'));
      const digest = await crypto.subtle.digest('SHA-1', encoder.encode(key + GUID));

      // The response head; whatever follows it is already frames.
      let buf: Uint8Array = new Uint8Array(0);
      let end: number;
      while ((end = headEnd(buf)) < 0) {
        const { value, done } = await this.#reader.read();
        if (done || buf.byteLength > MAX_HEAD) return this.#fail();
        buf = join([buf, value]);
      }
      const head = parseHead(buf.subarray(0, end - 4));
      const header = (name: string): string | undefined => head.headers.find(([n]) => n.toLowerCase() === name)?.[1];
      const protocol = header('sec-websocket-protocol') ?? '';
      const accepted =
        head.status === 101 &&
        header('upgrade')?.toLowerCase() === 'websocket' &&
        /(^|,)\s*upgrade\s*(,|$)/i.test(header('connection') ?? '') &&
        header('sec-websocket-accept') === base64(new Uint8Array(digest)) &&
        (protocol === '' || protocols.includes(protocol)) &&
        !header('sec-websocket-extensions');
      if (!accepted) return this.#fail();
      if (this.#state !== CONNECTING) return;
      this.#protocol = protocol;
      this.#state = OPEN;
      this.dispatchEvent(new Event('open'));
      const queue = new ByteQueue();
      queue.push(buf.subarray(end));
      await this.#receive(queue);
    } catch {
      this.#fail();
    }
  }

  /** Reads frames until the closing handshake or the end of the connection. */
  async #receive(queue: ByteQueue): Promise<void> {
    const reader = this.#reader as ReadableStreamDefaultReader<Uint8Array>;
    const need = async (n: number): Promise<boolean> => {
      while (queue.length < n) {
        const { value, done } = await reader.read();
        if (done) return false;
        queue.push(value);
      }
      return true;
    };
    let message: Uint8Array[] | null = null;
    let messageType = 0;
    for (;;) {
      // The connection ended without a closing handshake.
      if (!(await need(2))) return this.#lost();
      const [b0, b1] = queue.take(2);
      let length = b1 & 0x7f;
      if (length >= 126) {
        const n = length === 126 ? 2 : 8;
        if (!(await need(n))) return this.#lost();
        length = queue.take(n).reduce((v, b) => v * 256 + b, 0);
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      // Reserved bits, masked server frames, fragmented or long control frames.
      if (b0 & 0x70 || b1 & 0x80 || (opcode >= 8 && (!fin || length > 125)) || length > Number.MAX_SAFE_INTEGER) {
        return this.#fail();
      }
      if (!(await need(length))) return this.#lost();
      const payload = queue.take(length);
      if (opcode === 0 || opcode === 1 || opcode === 2) {
        if ((opcode === 0) !== (message !== null)) return this.#fail();
        if (opcode !== 0) {
          message = [];
          messageType = opcode;
        }
        (message as Uint8Array[]).push(payload);
        if (fin) {
          const data = join(message as Uint8Array[]);
          message = null;
          if (!this.#deliver(messageType, data)) return;
        }
      } else if (opcode === 8) {
        return this.#closeReceived(payload);
      } else if (opcode === 9) {
        if (!this.#closeSent) this.#write(10, payload, 0);
      } else if (opcode !== 10) {
        return this.#fail();
      }
    }
  }

  #deliver(type: number, bytes: Uint8Array): boolean {
    // Messages that arrive after close() are dropped.
    if (this.#state !== OPEN) return true;
    let data: string | ArrayBuffer | Blob;
    if (type === 1) {
      try {
        data = strictUtf8.decode(bytes);
      } catch {
        this.#fail();
        return false;
      }
    } else {
      data = this.binaryType === 'arraybuffer' ? (bytes.buffer as ArrayBuffer) : new Blob([bytes as Uint8Array<ArrayBuffer>]);
    }
    let origin = '';
    try {
      origin = new URL(this.url).origin;
    } catch {
      // Not a URL with an origin.
    }
    this.dispatchEvent(new MessageEvent('message', { data, origin }));
    return true;
  }

  async #closeReceived(payload: Uint8Array): Promise<void> {
    if (payload.byteLength === 1) return this.#fail();
    let code = 1005;
    let reason = '';
    if (payload.byteLength >= 2) {
      code = (payload[0] << 8) | payload[1];
      try {
        reason = strictUtf8.decode(payload.subarray(2));
      } catch {
        return this.#fail();
      }
    }
    clearTimeout(this.#closeTimer);
    this.#state = CLOSING;
    // Answer the server's close, with its code.
    if (!this.#closeSent) this.#sendClose(code === 1005 ? undefined : code, new Uint8Array(0));
    await this.#shutdownTransport();
    this.#finish(code, reason, true);
  }

  #sendClose(code: number | undefined, reason: Uint8Array): void {
    this.#closeSent = true;
    const payload = new Uint8Array(code === undefined ? 0 : 2 + reason.byteLength);
    if (code !== undefined) {
      payload[0] = code >> 8;
      payload[1] = code & 0xff;
      payload.set(reason, 2);
    }
    this.#write(8, payload, 0);
  }

  /** Queues a frame; `size` bytes leave bufferedAmount once it is written. */
  #write(opcode: number, payload: Uint8Array | Blob, size: number): void {
    const writer = this.#writer as WritableStreamDefaultWriter<Uint8Array<ArrayBuffer>>;
    const sent = (): void => {
      this.#buffered -= size;
    };
    this.#out = this.#out
      .then(async () => {
        const bytes = payload instanceof Blob ? new Uint8Array(await payload.arrayBuffer()) : payload;
        await writer.write(encodeFrame(opcode, bytes));
      })
      .then(sent, sent);
  }

  /** After the closing handshake: the server is expected to drop the connection first. */
  async #shutdownTransport(): Promise<void> {
    const reader = this.#reader as ReadableStreamDefaultReader<Uint8Array>;
    await this.#out;
    await this.#writer?.close().catch(ignore);
    const timer = setTimeout(() => void reader.cancel().catch(ignore), LINGER_MS);
    try {
      while (!(await reader.read()).done);
    } catch {
      // Cancelled.
    }
    clearTimeout(timer);
    this.#duplex?.close?.();
  }

  #abortTransport(): void {
    this.#reader?.cancel().catch(ignore);
    this.#writer?.abort().catch(ignore);
    this.#duplex?.close?.();
  }

  /** The connection ended without a closing handshake. */
  #lost(): void {
    this.#abortTransport();
    this.#finish(1006, '', false);
  }

  /** Fails the WebSocket connection: an error, then a close event. */
  #fail(): void {
    if (this.#done) return;
    this.#abortTransport();
    this.dispatchEvent(new Event('error'));
    this.#finish(1006, '', false);
  }

  #finish(code: number, reason: string, wasClean: boolean): void {
    if (this.#done) return;
    this.#done = true;
    clearTimeout(this.#closeTimer);
    this.#state = CLOSED;
    this.dispatchEvent(closeEvent(code, reason, wasClean));
  }
}

for (const [name, value] of [
  ['CONNECTING', CONNECTING],
  ['OPEN', OPEN],
  ['CLOSING', CLOSING],
  ['CLOSED', CLOSED],
] as const) {
  Object.defineProperty(BoxWebSocket.prototype, name, { value, enumerable: true });
}
