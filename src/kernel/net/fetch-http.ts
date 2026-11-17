// HTTP/1.1 as a server speaks it (RFC 9112), for the fetch network
// (fetch.ts): the box's client sends requests on a connection, the bridge
// answers them. RequestParser takes the bytes as they come and yields each
// request's head, its body (Content-Length or chunked, decoded) and its end;
// the functions below write the responses.

import { headEnd, latin1 } from './http.ts';

export interface RequestHead {
  method: string;
  /** The request target as sent: "/path?query" (or an absolute URL, "*"). */
  target: string;
  /** 0 for HTTP/1.0, 1 for HTTP/1.1. */
  minor: number;
  headers: [string, string][];
  /** The connection stays open after the response. */
  keepAlive: boolean;
  /** The client waits for "100 Continue" before it sends the body. */
  expectContinue: boolean;
  /** A WebSocket opening handshake. */
  upgrade: boolean;
  /** The body follows: its length, 'chunked', or 0. */
  body: number | 'chunked';
}

export type Parsed =
  | { kind: 'head'; head: RequestHead }
  | { kind: 'body'; data: Uint8Array }
  | { kind: 'end' }
  /** Not HTTP or not well-formed: answer `status` (0: it is not HTTP at all) and close. */
  | { kind: 'error'; status: number; message: string };

const MAX_HEAD = 64 * 1024;
const MAX_CHUNK_LINE = 4096;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const REQUEST_LINE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\S+) HTTP\/1\.([01])$/;
/** Enough of a first line to call it an attempt at HTTP. */
const LOOKS_HTTP = /^[A-Z]+ \S/;
const EMPTY = new Uint8Array(0);

const has = (value: string | undefined, token: string): boolean =>
  !!value && value.split(',').some((v) => v.trim().toLowerCase() === token);

export function header(headers: [string, string][], name: string): string | undefined {
  const all = headers.filter(([n]) => n.toLowerCase() === name).map(([, v]) => v);
  return all.length ? all.join(', ') : undefined;
}

/** Parses the head of a request (without its blank line). */
export function parseRequestHead(bytes: Uint8Array): RequestHead | { status: number; message: string } {
  const lines = latin1(bytes).split('\r\n');
  const m = REQUEST_LINE.exec(lines[0]);
  if (!m) return LOOKS_HTTP.test(lines[0]) ? { status: 400, message: 'malformed request line' } : { status: 0, message: 'not HTTP' };
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon);
    if (colon <= 0 || !TOKEN.test(name)) return { status: 400, message: `malformed header line ${JSON.stringify(line.slice(0, 80))}` };
    headers.push([name, line.slice(colon + 1).trim()]);
  }
  const minor = Number(m[3]);
  const connection = header(headers, 'connection');
  const te = header(headers, 'transfer-encoding');
  const lengths = headers.filter(([n]) => n.toLowerCase() === 'content-length').map(([, v]) => v);
  let body: number | 'chunked' = 0;
  if (te !== undefined) {
    // As RFC 9112, 6.3: chunked must come last; a length beside it is ignored.
    if (!/(^|,)\s*chunked\s*$/i.test(te)) return { status: 400, message: `unsupported Transfer-Encoding ${te}` };
    body = 'chunked';
  } else if (lengths.length) {
    if (!lengths.every((v) => /^\d+$/.test(v) && v === lengths[0])) return { status: 400, message: 'bad Content-Length' };
    body = Number(lengths[0]);
  }
  const upgrade = has(header(headers, 'upgrade'), 'websocket') && has(connection, 'upgrade');
  return {
    method: m[1],
    target: m[2],
    minor,
    headers,
    keepAlive: minor === 1 ? !has(connection, 'close') : has(connection, 'keep-alive'),
    expectContinue: minor === 1 && (header(headers, 'expect') ?? '').toLowerCase() === '100-continue',
    upgrade,
    body,
  };
}

/** The requests on a connection, one after another. */
export class RequestParser {
  private buf: Uint8Array = EMPTY;
  private state: 'head' | 'length' | 'size' | 'data' | 'data-end' | 'trailers' | 'failed' = 'head';
  /** Bytes left of the body (Content-Length) or of the current chunk. */
  private left = 0;

  push(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    if (this.buf.byteLength === 0) {
      this.buf = data;
      return;
    }
    const all = new Uint8Array(this.buf.byteLength + data.byteLength);
    all.set(this.buf);
    all.set(data, this.buf.byteLength);
    this.buf = all;
  }

  /** Bytes received and not parsed yet. */
  get buffered(): number {
    return this.buf.byteLength;
  }

  /** Takes the bytes not parsed yet (after an upgrade, they are WebSocket frames). */
  rest(): Uint8Array {
    const rest = this.buf;
    this.buf = EMPTY;
    return rest;
  }

  private take(n: number): Uint8Array {
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  private fail(status: number, message: string): Parsed {
    this.state = 'failed';
    return { kind: 'error', status, message };
  }

  /** The line up to CRLF, or null until it is all there. */
  private line(): string | null {
    for (let i = 0; i + 1 < this.buf.byteLength; i++) {
      if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
        const text = latin1(this.buf.subarray(0, i));
        this.buf = this.buf.subarray(i + 2);
        return text;
      }
    }
    return null;
  }

  /** What the bytes so far hold next: null until more arrive. */
  next(): Parsed | null {
    switch (this.state) {
      case 'failed':
        return null;
      case 'head': {
        // Empty lines before a request are ignored (RFC 9112, 2.2).
        while (this.buf.byteLength >= 2 && this.buf[0] === 13 && this.buf[1] === 10) this.buf = this.buf.subarray(2);
        const end = headEnd(this.buf);
        if (end < 0) {
          if (this.buf.byteLength > MAX_HEAD) return this.fail(431, 'request head too large');
          // Not HTTP: say so as soon as the first byte or line shows it.
          const nl = this.buf.indexOf(10);
          const first = this.buf[0];
          if (first !== undefined && (first < 65 || first > 90)) return this.fail(0, 'not HTTP');
          if (nl >= 0 && !LOOKS_HTTP.test(latin1(this.buf.subarray(0, nl)))) return this.fail(0, 'not HTTP');
          return null;
        }
        const head = parseRequestHead(this.take(end).subarray(0, end - 4));
        if (!('method' in head)) return this.fail(head.status, head.message);
        if (head.upgrade) this.state = 'failed'; // what follows is not HTTP
        else if (head.body === 'chunked') this.state = 'size';
        else {
          this.state = 'length';
          this.left = head.body;
        }
        return { kind: 'head', head };
      }
      case 'length': {
        if (this.left === 0) {
          this.state = 'head';
          return { kind: 'end' };
        }
        if (this.buf.byteLength === 0) return null;
        const data = this.take(Math.min(this.left, this.buf.byteLength));
        this.left -= data.byteLength;
        return { kind: 'body', data };
      }
      case 'size': {
        const line = this.line();
        if (line === null) return this.buf.byteLength > MAX_CHUNK_LINE ? this.fail(400, 'bad chunk size') : null;
        const m = /^([0-9A-Fa-f]{1,12})[ \t]*(;.*)?$/.exec(line);
        if (!m) return this.fail(400, 'bad chunk size');
        this.left = parseInt(m[1], 16);
        this.state = this.left === 0 ? 'trailers' : 'data';
        return this.next();
      }
      case 'data': {
        if (this.buf.byteLength === 0) return null;
        const data = this.take(Math.min(this.left, this.buf.byteLength));
        this.left -= data.byteLength;
        if (this.left === 0) this.state = 'data-end';
        return { kind: 'body', data };
      }
      case 'data-end': {
        if (this.buf.byteLength < 2) return null;
        if (this.buf[0] !== 13 || this.buf[1] !== 10) return this.fail(400, 'bad chunked encoding');
        this.take(2);
        this.state = 'size';
        return this.next();
      }
      case 'trailers': {
        // Trailer fields are read and dropped, up to the blank line.
        for (;;) {
          const line = this.line();
          if (line === null) return this.buf.byteLength > MAX_HEAD ? this.fail(431, 'trailers too large') : null;
          if (line === '') {
            this.state = 'head';
            return { kind: 'end' };
          }
        }
      }
    }
  }
}

// --- responses ----------------------------------------------------------------------------

const encoder = new TextEncoder();

/** Reason phrases for the status line (HTTP/2 responses have none). */
const REASONS: Record<number, string> = {
  100: 'Continue',
  101: 'Switching Protocols',
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  206: 'Partial Content',
  301: 'Moved Permanently',
  302: 'Found',
  303: 'See Other',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  413: 'Content Too Large',
  416: 'Range Not Satisfiable',
  422: 'Unprocessable Content',
  429: 'Too Many Requests',
  431: 'Request Header Fields Too Large',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

/** Whether a response to `method` with `status` has a body (RFC 9110, 6.4.1). */
export function hasBody(method: string, status: number): boolean {
  return method !== 'HEAD' && status >= 200 && status !== 204 && status !== 304;
}

/**
 * A response head. `framing`: 'chunked' (HTTP/1.1), 'close' (the body ends
 * with the connection, for HTTP/1.0), a length, or 'none' (no body).
 */
export function responseHead(
  status: number,
  statusText: string,
  headers: [string, string][],
  framing: 'chunked' | 'close' | 'none' | number,
  keepAlive: boolean,
): Uint8Array {
  let text = `HTTP/1.1 ${status} ${(statusText || REASONS[status] || '').replace(/[\r\n]/g, '')}\r\n`;
  for (const [name, value] of headers) text += `${name}: ${value.replace(/[\r\n]/g, ' ')}\r\n`;
  if (framing === 'chunked') text += 'Transfer-Encoding: chunked\r\n';
  else if (typeof framing === 'number') text += `Content-Length: ${framing}\r\n`;
  if (status !== 101) text += `Connection: ${keepAlive && framing !== 'close' ? 'keep-alive' : 'close'}\r\n`;
  return encoder.encode(text + '\r\n');
}

/** One chunk of a chunked body; empty data is the last chunk. */
export function chunk(data: Uint8Array): Uint8Array {
  if (data.byteLength === 0) return encoder.encode('0\r\n\r\n');
  const size = encoder.encode(`${data.byteLength.toString(16)}\r\n`);
  const out = new Uint8Array(size.byteLength + data.byteLength + 2);
  out.set(size);
  out.set(data, size.byteLength);
  out.set([13, 10], size.byteLength + data.byteLength);
  return out;
}

/** A complete plain-text response that closes the connection. */
export function textResponse(status: number, message: string, headers: [string, string][] = []): Uint8Array {
  const body = encoder.encode(message.endsWith('\n') ? message : message + '\n');
  const head = responseHead(status, '', [['Content-Type', 'text/plain; charset=utf-8'], ...headers], body.byteLength, false);
  const out = new Uint8Array(head.byteLength + body.byteLength);
  out.set(head);
  out.set(body, head.byteLength);
  return out;
}

export const CONTINUE = encoder.encode('HTTP/1.1 100 Continue\r\n\r\n');
