// The http_parser binding (node_http_parser.cc over llhttp), in JavaScript:
// HTTP/1.0 and 1.1 requests and responses, Content-Length, chunked bodies
// with trailers, bodies delimited by the end of the connection, upgrades and
// CONNECT, keep-alive and pipelining. Node's lib drives it exactly as it
// drives llhttp: execute() per chunk, callbacks by index.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';

/** llhttp's method numbers: allMethods[n] is method n. */
const ALL_METHODS = [
  'DELETE', 'GET', 'HEAD', 'POST', 'PUT', 'CONNECT', 'OPTIONS', 'TRACE', 'COPY', 'LOCK', 'MKCOL', 'MOVE',
  'PROPFIND', 'PROPPATCH', 'SEARCH', 'UNLOCK', 'BIND', 'REBIND', 'UNBIND', 'ACL', 'REPORT', 'MKACTIVITY',
  'CHECKOUT', 'MERGE', 'M-SEARCH', 'NOTIFY', 'SUBSCRIBE', 'UNSUBSCRIBE', 'PATCH', 'PURGE', 'MKCALENDAR',
  'LINK', 'UNLINK', 'SOURCE', 'PRI', 'DESCRIBE', 'ANNOUNCE', 'SETUP', 'PLAY', 'PAUSE', 'TEARDOWN',
  'GET_PARAMETER', 'SET_PARAMETER', 'REDIRECT', 'RECORD', 'FLUSH', 'QUERY',
];
/** The HTTP ones (http.METHODS). */
const HTTP_METHODS = [...ALL_METHODS.slice(0, 34), 'QUERY'];

const REQUEST = 1;
const RESPONSE = 2;
const kOnMessageBegin = 0;
const kOnHeaders = 1;
const kOnHeadersComplete = 2;
const kOnBody = 3;
const kOnMessageComplete = 4;
const kOnExecute = 5;
const kOnTimeout = 6;
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

type State = 'start' | 'headers' | 'body' | 'chunk-size' | 'chunk-data' | 'chunk-end' | 'trailers' | 'eof-body' | 'upgraded' | 'dead';

function parseError(code: string, reason: string, bytesParsed: number): Error {
  const err = new Error(`Parse Error: ${reason}`) as Error & AnyObject;
  err.code = code;
  err.reason = reason;
  err.bytesParsed = bytesParsed;
  return err;
}

export function createHttpParserBinding(rt: Runtime): Binding {
  const Buffer = (): AnyObject => rt.require('buffer').Buffer;

  class HTTPParser {
    static REQUEST = REQUEST;
    static RESPONSE = RESPONSE;
    static kOnMessageBegin = kOnMessageBegin;
    static kOnHeaders = kOnHeaders;
    static kOnHeadersComplete = kOnHeadersComplete;
    static kOnBody = kOnBody;
    static kOnMessageComplete = kOnMessageComplete;
    static kOnExecute = kOnExecute;
    static kOnTimeout = kOnTimeout;
    static kLenientNone = 0;
    static kLenientHeaders = 1;
    static kLenientChunkedLength = 2;
    static kLenientKeepAlive = 4;
    static kLenientTransferEncoding = 8;
    static kLenientVersion = 16;
    static kLenientDataAfterClose = 32;
    static kLenientOptionalLFAfterCR = 64;
    static kLenientOptionalCRLFAfterChunk = 128;
    static kLenientOptionalCRBeforeLF = 256;
    static kLenientSpacesAfterChunkSize = 512;
    static kLenientHeaderValueRelaxed = 1024;
    static kLenientAll = 2047;

    [key: string | symbol | number]: any;
    private type = REQUEST;
    private maxHeaderSize = 16 * 1024;
    private state: State = 'start';
    private head = '';
    private remaining = 0;
    private keepAlive = false;
    private skipBody = false;
    private paused = false;
    private current: Uint8Array | null = null;
    private consumedHandle: AnyObject | null = null;
    private previousOnread: unknown = null;
    private trailers: string[] = [];
    private connections: ConnectionsList | null = null;
    /** When the message being parsed began, and whether its headers are complete (for the server's timeouts). */
    messageStart = 0;
    headersDone = false;

    initialize(type: number, _resource: unknown, maxHeaderSize?: number, _lenient?: number, connections?: ConnectionsList): void {
      this.type = type;
      if (maxHeaderSize) this.maxHeaderSize = maxHeaderSize;
      this.state = 'start';
      this.head = '';
      this.paused = false;
      this.messageStart = 0;
      this.connections = connections ?? null;
      this.connections?.push(this);
    }

    /** Between messages: the connection is idle. */
    get idle(): boolean {
      return this.state === 'start' && this.head === '';
    }

    /** Parses a chunk; returns the bytes parsed, or the parse error. */
    execute(buf: Uint8Array): number | Error {
      this.current = buf;
      const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      let at = 0;
      try {
        while (at < data.length && !this.paused) {
          const n = this.step(data, at);
          if (n < 0) break;
          at += n;
          if (this.state === 'upgraded') break;
        }
      } catch (err) {
        (err as AnyObject).bytesParsed = at;
        return err as Error;
      } finally {
        this.current = null;
      }
      return at;
    }

    /** The end of the input: completes a body delimited by it, or reports a truncated message. */
    finish(): Error | undefined {
      if (this.state === 'eof-body') {
        this.state = 'start';
        this[kOnMessageComplete]?.();
        return undefined;
      }
      if (this.state === 'start' || this.state === 'upgraded' || this.state === 'dead') return undefined;
      if (this.state === 'headers' && this.head.length === 0) return undefined;
      return parseError('HPE_INVALID_EOF_STATE', 'Invalid EOF state', 0);
    }

    /** Consumes from `data` at `at`; returns how many bytes. */
    private step(data: Uint8Array, at: number): number {
      switch (this.state) {
        case 'start':
        case 'headers': {
          if (this.state === 'start') {
            // Empty lines between pipelined messages are allowed.
            if (data[at] === 13 || data[at] === 10) return 1;
            this.state = 'headers';
            this.head = '';
            this.messageStart = Date.now();
            this.headersDone = false;
            this[kOnMessageBegin]?.();
          }
          const chunk = latin1(data, at, data.length);
          const joined = this.head + chunk;
          const end = joined.indexOf('\r\n\r\n');
          const endLf = end < 0 ? joined.indexOf('\n\n') : -1;
          if (end < 0 && endLf < 0) {
            if (joined.length > this.maxHeaderSize) throw parseError('HPE_HEADER_OVERFLOW', 'Header overflow', 0);
            this.head = joined;
            return data.length - at;
          }
          const headEnd = end >= 0 ? end + 4 : endLf + 2;
          if (headEnd > this.maxHeaderSize) throw parseError('HPE_HEADER_OVERFLOW', 'Header overflow', 0);
          const used = headEnd - this.head.length;
          this.onHead(joined.slice(0, headEnd));
          return used;
        }
        case 'body': {
          const n = Math.min(this.remaining, data.length - at);
          this.remaining -= n;
          this.body(data, at, n);
          if (this.remaining === 0) this.complete();
          return n;
        }
        case 'eof-body': {
          this.body(data, at, data.length - at);
          return data.length - at;
        }
        case 'chunk-size': {
          const nl = data.indexOf(10, at);
          const chunk = latin1(data, at, nl < 0 ? data.length : nl + 1);
          this.head += chunk;
          if (nl < 0) {
            if (this.head.length > 1024) throw parseError('HPE_INVALID_CHUNK_SIZE', 'Invalid character in chunk size', 0);
            return data.length - at;
          }
          const line = this.head.replace(/\r?\n$/, '');
          this.head = '';
          const m = /^([0-9a-fA-F]+)[ \t]*(;.*)?$/.exec(line);
          if (!m) throw parseError('HPE_INVALID_CHUNK_SIZE', 'Invalid character in chunk size', 0);
          this.remaining = parseInt(m[1], 16);
          this.state = this.remaining === 0 ? 'trailers' : 'chunk-data';
          return nl + 1 - at;
        }
        case 'chunk-data': {
          const n = Math.min(this.remaining, data.length - at);
          this.remaining -= n;
          this.body(data, at, n);
          if (this.remaining === 0) this.state = 'chunk-end';
          return n;
        }
        case 'chunk-end': {
          const c = data[at];
          if (c === 13) return 1;
          if (c !== 10) throw parseError('HPE_STRICT', 'Expected LF after chunk data', 0);
          this.state = 'chunk-size';
          return 1;
        }
        case 'trailers': {
          const chunk = latin1(data, at, data.length);
          const joined = this.head + chunk;
          const end = /\r?\n/.exec(joined);
          if (!end) {
            this.head = joined;
            return data.length - at;
          }
          if (end.index === 0) {
            // The empty line: done.
            const used = end[0].length - this.head.length;
            this.head = '';
            this.complete();
            return used;
          }
          // A trailer line: collect it, then look for the end again.
          const lineEnd = end.index + end[0].length;
          const used = lineEnd - this.head.length;
          const [name, value] = splitHeader(joined.slice(0, end.index));
          this.trailers.push(name, value);
          this.head = '';
          return used;
        }
        default:
          return -1;
      }
    }

    private onHead(text: string): void {
      const lines = text.split(/\r?\n/);
      while (lines.length && lines[lines.length - 1] === '') lines.pop();
      const first = lines.shift() ?? '';
      let major = 1;
      let minor = 1;
      let method: number | undefined;
      let url: string | undefined;
      let status = 0;
      let statusMessage = '';
      if (this.type === REQUEST) {
        const m = /^([A-Z\-_]+) (\S+) HTTP\/(\d)\.(\d)$/.exec(first);
        if (!m) throw parseError(/^[A-Z\-_]+ /.test(first) ? 'HPE_INVALID_VERSION' : 'HPE_INVALID_METHOD', 'Invalid method encountered', 0);
        method = ALL_METHODS.indexOf(m[1]);
        if (method < 0) throw parseError('HPE_INVALID_METHOD', 'Invalid method encountered', 0);
        url = m[2];
        major = Number(m[3]);
        minor = Number(m[4]);
      } else {
        const m = /^HTTP\/(\d)\.(\d) (\d{3})(?: (.*))?$/.exec(first);
        if (!m) throw parseError('HPE_INVALID_CONSTANT', 'Expected HTTP/', 0);
        major = Number(m[1]);
        minor = Number(m[2]);
        status = Number(m[3]);
        statusMessage = m[4] ?? '';
      }
      const headers: string[] = [];
      let contentLength = -1;
      let chunked = false;
      let connection = '';
      let upgradeHeader = false;
      for (const line of lines) {
        const [name, value] = splitHeader(line);
        if (!TOKEN.test(name)) throw parseError('HPE_INVALID_HEADER_TOKEN', 'Invalid header token', 0);
        headers.push(name, value);
        const lower = name.toLowerCase();
        if (lower === 'content-length') {
          if (!/^\d+$/.test(value) || (contentLength >= 0 && Number(value) !== contentLength)) {
            throw parseError('HPE_INVALID_CONTENT_LENGTH', 'Invalid character in Content-Length', 0);
          }
          contentLength = Number(value);
        } else if (lower === 'transfer-encoding') {
          chunked = /(?:^|,)\s*chunked\s*$/i.test(value);
        } else if (lower === 'connection') {
          connection += `${value.toLowerCase()},`;
        } else if (lower === 'upgrade') {
          upgradeHeader = true;
        }
      }
      if (chunked && contentLength >= 0) {
        throw parseError('HPE_UNEXPECTED_CONTENT_LENGTH', 'Content-Length can\'t be present with Transfer-Encoding', 0);
      }
      const close = /(?:^|,)\s*close\s*(?:,|$)/.test(connection);
      const keepAliveToken = /(?:^|,)\s*keep-alive\s*(?:,|$)/.test(connection);
      const isConnect = this.type === REQUEST && method === 5;
      const upgrade = isConnect || (upgradeHeader && /(?:^|,)\s*upgrade\s*(?:,|$)/.test(connection)) || (this.type === RESPONSE && status === 101);
      const bodyless = this.type === RESPONSE && ((status >= 100 && status < 200) || status === 204 || status === 304);
      const untilEof = this.type === RESPONSE && !bodyless && !chunked && contentLength < 0;
      this.keepAlive = !close && !untilEof && (major > 1 || (major === 1 && minor >= 1) || keepAliveToken);

      this.headersDone = true;
      const ret = this[kOnHeadersComplete]?.(major, minor, headers, method, url, status, statusMessage, upgrade, this.keepAlive);
      this.skipBody = ret === 1 || ret === 2;
      if (upgrade && (ret === 2 || this.type === REQUEST || status === 101)) {
        this.state = 'upgraded';
        return;
      }
      if (this.skipBody || bodyless) this.complete();
      else if (chunked) {
        this.state = 'chunk-size';
        this.head = '';
        this.trailers = [];
      } else if (contentLength > 0) {
        this.state = 'body';
        this.remaining = contentLength;
      } else if (untilEof) this.state = 'eof-body';
      else this.complete();
    }

    private body(data: Uint8Array, at: number, n: number): void {
      if (n === 0 || this.skipBody) return;
      const B = Buffer();
      this[kOnBody]?.(B.from(data.slice(at, at + n)));
    }

    private complete(): void {
      this.state = 'start';
      this.head = '';
      if (this.trailers.length) {
        this[kOnHeaders]?.(this.trailers, '');
        this.trailers = [];
      }
      this[kOnMessageComplete]?.();
    }

    pause(): void {
      this.paused = true;
    }

    resume(): void {
      this.paused = false;
    }

    getCurrentBuffer(): unknown {
      return this.current ? Buffer().from(this.current) : Buffer().alloc(0);
    }

    /** Reads straight from a stream handle, reporting each execute() to kOnExecute. */
    consume(handle: AnyObject): void {
      this.consumedHandle = handle;
      this.previousOnread = handle.onread;
      const state = rt.binding('stream_wrap').streamBaseState as Int32Array;
      handle.onread = (ab?: ArrayBuffer) => {
        const nread = state[0];
        if (nread <= 0 || !ab) return (this.previousOnread as (ab?: ArrayBuffer) => unknown).call(handle, ab);
        const ret = this.execute(Buffer().from(ab, state[1], nread));
        this[kOnExecute]?.(ret);
        return undefined;
      };
    }

    unconsume(): void {
      if (!this.consumedHandle) return;
      this.consumedHandle.onread = this.previousOnread;
      this.consumedHandle = null;
    }

    close(): void {
      this.unconsume();
      this.remove();
    }

    free(): void {}

    remove(): void {
      this.connections?.pop(this);
      this.connections = null;
    }

  }

  return { HTTPParser, ConnectionsList, methods: HTTP_METHODS, allMethods: ALL_METHODS };
}

/** A server's connections, by their parsers: for closeIdleConnections() and the request timeouts. */
class ConnectionsList {
  private readonly set = new Set<AnyObject>();
  push(p: AnyObject): void {
    this.set.add(p);
  }
  pop(p: AnyObject): void {
    this.set.delete(p);
  }
  all(): AnyObject[] {
    return [...this.set];
  }
  idle(): AnyObject[] {
    return this.all().filter((p) => p.idle);
  }
  active(): AnyObject[] {
    return this.all().filter((p) => !p.idle);
  }
  /** Connections whose headers or whole request took too long (and stop being tracked). */
  expired(headersTimeout: number, requestTimeout: number): AnyObject[] {
    const now = Date.now();
    const out: AnyObject[] = [];
    for (const p of this.set) {
      if (p.idle || !p.messageStart) continue;
      const age = now - p.messageStart;
      if ((!p.headersDone && headersTimeout > 0 && age > headersTimeout) || (requestTimeout > 0 && age > requestTimeout)) {
        this.set.delete(p);
        out.push(p);
      }
    }
    return out;
  }
}

function latin1(data: Uint8Array, from: number, to: number): string {
  let s = '';
  for (let i = from; i < to; i += 8192) {
    s += String.fromCharCode.apply(null, data.subarray(i, Math.min(to, i + 8192)) as unknown as number[]);
  }
  return s;
}

function splitHeader(line: string): [string, string] {
  const colon = line.indexOf(':');
  if (colon <= 0) throw parseError('HPE_INVALID_HEADER_TOKEN', 'Invalid header token', 0);
  return [line.slice(0, colon), line.slice(colon + 1).trim()];
}
