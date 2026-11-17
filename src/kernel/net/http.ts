// Byte streams between the embedder and servers in the box, used by portals.
//
// The embedder reaches a listening TCP port through a connection made from
// outside the box (NetStack.connectFromHost). HostConnection is the host's
// end of it: reads that wait for data and that closing interrupts, and writes
// that wait for room. HttpExchange sends one HTTP/1.1 request over such a
// connection and reads the response as the server produces it, with the body
// framing (Content-Length, chunked, until close) removed.
//
// Nothing is read from the box before the embedder asks for it: a server that
// produces data faster than it is consumed fills the socket's receive buffer
// and blocks, like it would on a real network.

import * as A from '../../shared/abi.ts';
import { E, KError } from '../../shared/errno.ts';
import type { Socket } from './socket.ts';

export interface HttpRequest {
  method: string;
  /** Path and query string, starting with "/". */
  path: string;
  headers: [string, string][];
  body?: Uint8Array | null;
}

export interface HttpHead {
  status: number;
  statusText: string;
  headers: [string, string][];
}

/** Most bytes the host takes from a socket at once. */
export const READ_SIZE = 64 * 1024;
const MAX_HEAD = 64 * 1024;
const MAX_LINE = 8 * 1024;
const EMPTY = new Uint8Array(0);
const CRLF = [13, 10];
const CRLFCRLF = [13, 10, 13, 10];

const encoder = new TextEncoder();

/** Header bytes as characters U+0000-U+00FF, one each (what fetch's Headers accept). */
export function latin1(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.byteLength; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return text;
}

/**
 * Headers that describe the hop, not the resource: never forwarded. Upgrades
 * are not HTTP exchanges; they go through a raw connection instead.
 */
const HOP_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'transfer-encoding',
  'accept-encoding',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
]);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

function indexOf(buf: Uint8Array, seq: number[], from: number): number {
  outer: for (let i = Math.max(0, from); i + seq.length <= buf.byteLength; i++) {
    for (let j = 0; j < seq.length; j++) if (buf[i + j] !== seq[j]) continue outer;
    return i;
  }
  return -1;
}

/** The index just past the blank line that ends an HTTP head, or -1. */
export function headEnd(buf: Uint8Array): number {
  const i = indexOf(buf, CRLFCRLF, 0);
  return i < 0 ? -1 : i + 4;
}

/** Parses a response head (status line and header lines, without the blank line). */
export function parseHead(bytes: Uint8Array): HttpHead {
  const lines = latin1(bytes).split('\r\n');
  const m = /^HTTP\/\d\.\d (\d{3})(?: (.*))?$/.exec(lines[0] ?? '');
  if (!m) throw new KError(E.IO, 'malformed HTTP response');
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return { status: Number(m[1]), statusText: m[2] ?? '', headers };
}

/** The host's end of a TCP connection into the box. */
export class HostConnection {
  private readonly sock: Socket;
  /** Received bytes not handed out yet. */
  private buffered: Uint8Array = EMPTY;
  private closed = false;
  /** Ends the reads in progress with no data: closing interrupts them. */
  private readonly waiting = new Set<() => void>();

  constructor(sock: Socket) {
    this.sock = sock;
  }

  private recv(max: number): Promise<Uint8Array> {
    if (this.closed) return Promise.resolve(EMPTY);
    return new Promise((resolve, reject) => {
      const interrupt = (): void => resolve(EMPTY);
      this.waiting.add(interrupt);
      this.sock.recv(null, max, 0).then(
        ({ data }) => {
          this.waiting.delete(interrupt);
          resolve(data);
        },
        (err: unknown) => {
          this.waiting.delete(interrupt);
          reject(err);
        },
      );
    });
  }

  /** Up to `max` bytes, waiting for some; empty at the end of the stream or once closed. */
  read(max: number = READ_SIZE): Promise<Uint8Array> {
    if (this.buffered.byteLength === 0) return this.recv(max);
    const out = this.buffered.subarray(0, max);
    this.buffered = this.buffered.subarray(out.byteLength);
    return Promise.resolve(out);
  }

  /** The bytes up to and including `delimiter`, or null if the stream ends first. */
  async readUntil(delimiter: number[], limit: number): Promise<Uint8Array | null> {
    let from = 0;
    for (;;) {
      const i = indexOf(this.buffered, delimiter, from);
      if (i >= 0) {
        const out = this.buffered.subarray(0, i + delimiter.length);
        this.buffered = this.buffered.subarray(out.byteLength);
        return out;
      }
      if (this.buffered.byteLength > limit) throw new KError(E.IO, 'the server sent an overlong line');
      from = this.buffered.byteLength - delimiter.length + 1;
      const data = await this.recv(READ_SIZE);
      if (data.byteLength === 0) return null;
      this.buffered = this.buffered.byteLength ? concat(this.buffered, data) : data;
    }
  }

  /** Sends all of `data`, waiting while the server does not read. */
  async write(data: Uint8Array): Promise<void> {
    let done = 0;
    while (done < data.byteLength) {
      if (this.closed) throw new KError(E.PIPE);
      done += await this.sock.send(null, data.subarray(done), 0, null);
    }
  }

  /** Ends what the host sends: the server reads end-of-file. */
  shutdown(): void {
    if (this.closed) return;
    try {
      this.sock.shutdown(A.SHUT_WR);
    } catch {
      // Already disconnected.
    }
  }

  /** Closes the connection; a server writing to it gets EPIPE. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.buffered = EMPTY;
    for (const interrupt of this.waiting) interrupt();
    this.waiting.clear();
    this.sock.closeFromHost();
  }
}

/**
 * One HTTP request and its response. The request is sent at once; `head`
 * resolves when the response head has arrived, read() delivers the body.
 */
export class HttpExchange {
  readonly head: Promise<HttpHead>;
  private readonly conn: HostConnection;
  private framing: 'none' | 'length' | 'chunked' | 'close' = 'none';
  /** Body bytes left (Content-Length), or left in the current chunk. */
  private remaining = 0;
  /** A chunk's data ended and its CRLF is still to be read. */
  private chunkEnd = false;
  private done = false;

  constructor(conn: HostConnection, port: number, req: HttpRequest) {
    this.conn = conn;
    this.head = this.start(port, req);
    // Whoever reads the body sees a failure; nobody need wait for the head.
    this.head.catch(() => {});
  }

  private async start(port: number, req: HttpRequest): Promise<HttpHead> {
    const body = req.body && req.body.byteLength > 0 ? req.body : null;
    let text = `${req.method} ${req.path} HTTP/1.1\r\nHost: localhost:${port}\r\n`;
    for (const [name, value] of req.headers) {
      if (!HOP_HEADERS.has(name.toLowerCase())) text += `${name}: ${value}\r\n`;
    }
    // Ask for an uncompressed body: the bridge hands bytes to the browser as-is.
    text += 'Accept-Encoding: identity\r\nConnection: close\r\n';
    if (body) text += `Content-Length: ${body.byteLength}\r\n`;
    await this.conn.write(encoder.encode(text + '\r\n'));
    if (body) await this.conn.write(body);

    for (;;) {
      const raw = await this.conn.readUntil(CRLFCRLF, MAX_HEAD);
      if (!raw) throw new KError(E.CONNRESET, 'the server closed the connection without a response');
      const head = parseHead(raw.subarray(0, raw.byteLength - 4));
      if (head.status === 101) throw new KError(E.IO, 'the server switched protocols without being asked to');
      // Interim responses (100 Continue, 103 Early Hints) precede the real one.
      if (head.status < 200) continue;
      this.setFraming(req.method, head);
      return head;
    }
  }

  private setFraming(method: string, head: HttpHead): void {
    const get = (name: string): string | undefined => head.headers.find(([n]) => n.toLowerCase() === name)?.[1];
    if (method === 'HEAD' || head.status === 204 || head.status === 304) {
      this.finish();
    } else if (/(^|,)\s*chunked\s*$/i.test(get('transfer-encoding') ?? '')) {
      // The body is delivered decoded: its framing headers no longer apply.
      head.headers = head.headers.filter(([n]) => !/^(transfer-encoding|content-length)$/i.test(n));
      this.framing = 'chunked';
    } else if (get('content-length') !== undefined && /^\d+$/.test(get('content-length') ?? '')) {
      this.framing = 'length';
      this.remaining = Number(get('content-length'));
      if (this.remaining === 0) this.finish();
    } else {
      this.framing = 'close';
    }
  }

  /** The body is complete: the connection is no longer needed. */
  private finish(): Uint8Array {
    this.done = true;
    this.conn.close();
    return EMPTY;
  }

  private truncated(): never {
    this.finish();
    throw new KError(E.CONNRESET, 'the server closed the connection before completing its response');
  }

  /** The next part of the body, at most `max` bytes; empty once it is complete. */
  async read(max: number = READ_SIZE): Promise<Uint8Array> {
    await this.head;
    for (;;) {
      if (this.done) return EMPTY;
      if (this.framing === 'close') {
        const data = await this.conn.read(max);
        return data.byteLength ? data : this.finish();
      }
      if (this.framing === 'length') {
        const data = await this.conn.read(Math.min(max, this.remaining));
        if (!data.byteLength) this.truncated();
        this.remaining -= data.byteLength;
        if (this.remaining === 0) this.finish();
        return data;
      }
      // Chunked: size line, data, CRLF, ..., a zero size, trailers, blank line.
      if (this.remaining > 0) {
        const data = await this.conn.read(Math.min(max, this.remaining));
        if (!data.byteLength) this.truncated();
        this.remaining -= data.byteLength;
        this.chunkEnd = this.remaining === 0;
        return data;
      }
      const line = await this.conn.readUntil(CRLF, MAX_LINE);
      if (!line) this.truncated();
      const text = latin1(line.subarray(0, line.byteLength - 2));
      if (this.chunkEnd) {
        if (text !== '') throw new KError(E.IO, 'bad chunked encoding');
        this.chunkEnd = false;
        continue;
      }
      const size = parseInt(text.split(';')[0].trim(), 16);
      if (!/^[0-9a-f]/i.test(text) || !Number.isSafeInteger(size)) throw new KError(E.IO, 'bad chunked encoding');
      if (size > 0) {
        this.remaining = size;
        continue;
      }
      // The last chunk: skip the trailers.
      for (;;) {
        const trailer = await this.conn.readUntil(CRLF, MAX_LINE);
        if (!trailer || trailer.byteLength === 2) return this.finish();
      }
    }
  }

  close(): void {
    this.done = true;
    this.conn.close();
  }
}
