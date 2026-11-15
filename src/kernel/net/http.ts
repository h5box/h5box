// A minimal HTTP/1.1 client used by portals: it sends one request over a
// connection into the box and reads the response.

import { E, KError } from '../../shared/errno.ts';
import type { Socket } from './socket.ts';

export interface HttpRequest {
  method: string;
  /** Path and query string, starting with "/". */
  path: string;
  headers: [string, string][];
  body?: Uint8Array | null;
}

export interface HttpResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Headers that describe the hop, not the resource: never forwarded. */
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'keep-alive']);

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function indexOfCrlfCrlf(buf: Uint8Array): number {
  for (let i = 3; i < buf.byteLength; i++) {
    if (buf[i] === 10 && buf[i - 1] === 13 && buf[i - 2] === 10 && buf[i - 3] === 13) return i + 1;
  }
  return -1;
}

function decodeChunked(buf: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  let pos = 0;
  for (;;) {
    let eol = pos;
    while (eol + 1 < buf.byteLength && !(buf[eol] === 13 && buf[eol + 1] === 10)) eol++;
    if (eol + 1 >= buf.byteLength) return null; // incomplete
    const size = parseInt(decoder.decode(buf.subarray(pos, eol)).split(';')[0].trim(), 16);
    if (Number.isNaN(size)) throw new KError(E.IO, 'bad chunked encoding');
    pos = eol + 2;
    if (size === 0) return concat(parts, total);
    if (pos + size + 2 > buf.byteLength) return null;
    parts.push(buf.subarray(pos, pos + size));
    total += size;
    pos += size + 2;
  }
}

/** Sends `req` on `conn` and resolves with the complete response. */
export async function httpRoundTrip(conn: Socket, port: number, req: HttpRequest): Promise<HttpResponse> {
  const body = req.body && req.body.byteLength > 0 ? req.body : null;
  let head = `${req.method} ${req.path} HTTP/1.1\r\nHost: localhost:${port}\r\n`;
  for (const [name, value] of req.headers) {
    if (!HOP_HEADERS.has(name.toLowerCase())) head += `${name}: ${value}\r\n`;
  }
  // Ask for an uncompressed body: the bridge hands bytes to the browser as-is.
  head += 'Accept-Encoding: identity\r\nConnection: close\r\n';
  if (body) head += `Content-Length: ${body.byteLength}\r\n`;
  head += '\r\n';
  await conn.send(null, encoder.encode(head), 0, null);
  if (body) await conn.send(null, body, 0, null);

  const chunks: Uint8Array[] = [];
  let total = 0;
  let headerEnd = -1;
  let status = 0;
  let statusText = '';
  let headers: [string, string][] = [];
  let contentLength = -1;
  let chunked = false;
  let buf: Uint8Array = new Uint8Array(0);

  for (;;) {
    const { data } = await conn.recv(null, 256 * 1024, 0);
    const eof = data.byteLength === 0;
    if (!eof) {
      chunks.push(data);
      total += data.byteLength;
      buf = concat(chunks, total);
      chunks.length = 0;
      chunks.push(buf);
    }
    if (headerEnd < 0) {
      headerEnd = indexOfCrlfCrlf(buf);
      if (headerEnd >= 0) {
        const lines = decoder.decode(buf.subarray(0, headerEnd - 4)).split('\r\n');
        const m = /^HTTP\/\d\.\d (\d{3}) ?(.*)$/.exec(lines[0] ?? '');
        if (!m) throw new KError(E.IO, 'malformed HTTP response');
        status = Number(m[1]);
        statusText = m[2];
        headers = [];
        for (const line of lines.slice(1)) {
          const colon = line.indexOf(':');
          if (colon <= 0) continue;
          const name = line.slice(0, colon).trim();
          const value = line.slice(colon + 1).trim();
          headers.push([name, value]);
          const lower = name.toLowerCase();
          if (lower === 'content-length') contentLength = Number(value);
          if (lower === 'transfer-encoding' && /chunked/i.test(value)) chunked = true;
        }
      }
    }
    if (headerEnd >= 0) {
      const payload = buf.subarray(headerEnd);
      const noBody = req.method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
      if (noBody) return { status, statusText, headers, body: new Uint8Array(0) };
      if (chunked) {
        const decoded = decodeChunked(payload);
        if (decoded) {
          return { status, statusText, headers: headers.filter(([n]) => n.toLowerCase() !== 'transfer-encoding'), body: decoded };
        }
      } else if (contentLength >= 0) {
        if (payload.byteLength >= contentLength) {
          return { status, statusText, headers, body: payload.slice(0, contentLength) };
        }
      } else if (eof) {
        return { status, statusText, headers, body: payload.slice() };
      }
    }
    if (eof) throw new KError(E.CONNRESET, 'the server closed the connection before completing its response');
  }
}
