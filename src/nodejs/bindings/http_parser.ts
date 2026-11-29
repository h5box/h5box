// The http_parser binding (node_http_parser.cc) over llhttp, the parser Node
// uses: its WebAssembly build that Node's own undici carries (in the undici
// builtin, as base64), compiled once per process. The glue follows
// node_http_parser.cc: callbacks collect the start line and headers, which go
// to lib/ when the headers are complete; header size is limited the same way;
// errors carry llhttp's codes and reasons. As the parser's AsyncWrap, a
// parser runs lib/'s callbacks in the async context frame of its initialize()
// (a reused socket's parser serves each request in that request's frame).

import { currentFrame, withFrame } from '../asynccontext.ts';
import { libSources } from '../lib.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { encodeString, encodingNumber } from './buffer.ts';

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
/** Header fields go to lib/ in parts (kOnHeaders) of one less than this, as node_http_parser.cc's kMaxHeaderFieldsCount. */
const MAX_FIELDS = 32;
const HPE_OK = 0;
const HPE_USER = 24;
const HPE_PAUSED_UPGRADE = 22;

/** lenient flag (HTTPParser.kLenient*) -> llhttp's setter. */
const LENIENT = [
  'headers', 'chunked_length', 'keep_alive', 'transfer_encoding', 'version', 'data_after_close',
  'optional_lf_after_cr', 'optional_crlf_after_chunk', 'optional_cr_before_lf', 'spaces_after_chunk_size',
];

interface Llhttp {
  memory: WebAssembly.Memory;
  malloc(n: number): number;
  free(p: number): void;
  [name: string]: any;
}

/** The parser that a callback from llhttp is for, by its llhttp_t. */
const parsers = new Map<number, AnyObject>();
let llhttp: Llhttp | null = null;
/** Error reasons set from JavaScript, as C strings in llhttp's memory (llhttp keeps the pointer). */
const reasons = new Map<string, number>();

/** llhttp's WebAssembly build, out of the undici builtin. */
function instance(): Llhttp {
  if (llhttp) return llhttp;
  const undici = libSources['internal/deps/undici/undici'];
  const base64 = /"([A-Za-z0-9+/]{1000,}=*)"/.exec(undici.slice(undici.indexOf('lib/llhttp/llhttp-wasm.js')))![1];
  const module = new WebAssembly.Module(encodeString(base64, encodingNumber('base64')) as Uint8Array<ArrayBuffer>);
  const on = (name: string) => (p: number, a: number, b: number, c: number): number => {
    const parser = parsers.get(p);
    return parser ? withFrame(parser.frame, () => parser.callback(name, a, b, c)) : 0;
  };
  const env: Record<string, (p: number, a: number, b: number, c: number) => number> = {};
  for (const name of ['message_begin', 'url', 'status', 'header_field', 'header_value', 'headers_complete', 'body', 'message_complete']) {
    env[`wasm_on_${name}`] = on(name);
  }
  llhttp = new WebAssembly.Instance(module, { env }).exports as unknown as Llhttp;
  return llhttp;
}

function cString(ll: Llhttp, p: number): string {
  const bytes = new Uint8Array(ll.memory.buffer, p);
  let s = '';
  for (let i = 0; bytes[i] !== 0; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function latin1(ll: Llhttp, at: number, len: number): string {
  const bytes = new Uint8Array(ll.memory.buffer, at, len);
  let s = '';
  for (let i = 0; i < len; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192) as unknown as number[]);
  return s;
}

export function createHttpParserBinding(rt: Runtime): Binding {
  const Buffer = (): AnyObject => rt.require('buffer').Buffer;
  /** The clock of the server's timeouts: the host's monotonic one, as node_http_parser.cc's uv_hrtime(). */
  const now = (): number => rt.host.now();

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
    #ptr = 0;
    #type = 0;
    #maxHeaderSize = 16 * 1024;
    #headerBytes = 0;
    #maxHeaderPairsCached = false;
    #maxHeaderPairsLimit = 0;
    #headerPairCount = 0;
    #fields: string[] = [];
    #values: string[] = [];
    #flushed = false;
    #url = '';
    #statusMessage = '';
    #exception: { error: unknown } | null = null;
    #pendingPause = false;
    #freed = false;
    #freedAbort = false;
    #idle = true;
    #inStreamRead = false;
    /** llhttp parsers freed while they executed. */
    #freeing: number[] = [];
    #current: Uint8Array | null = null;
    #consumedHandle: AnyObject | null = null;
    #previousOnread: unknown = null;
    #connections: ConnectionsList | null = null;
    /** When the message (or connection, before the first message) began, and whether its headers are complete (for server timeouts). */
    messageStart = 0;
    headersDone = false;
    /** The async context frame lib/'s callbacks run in. */
    frame: unknown;

    #resetHeaderPairs(): void {
      this.#maxHeaderPairsCached = false;
      this.#maxHeaderPairsLimit = 0;
      this.#headerPairCount = 0;
    }

    #abortIfFreed(): number {
      if (!this.#freed && this.#ptr) return 0;
      this.#freedAbort = true;
      return HPE_USER;
    }

    initialize(type: number, _resource: unknown, maxHeaderSize?: number, lenient?: number, connections?: ConnectionsList): void {
      const ll = instance();
      this.frame = currentFrame();
      this.#free();
      this.#ptr = ll.llhttp_alloc(type);
      this.#type = type;
      this.#freed = false;
      this.#freedAbort = false;
      parsers.set(this.#ptr, this);
      LENIENT.forEach((name, i) => (lenient ?? 0) & (1 << i) && ll[`llhttp_set_lenient_${name}`](this.#ptr, 1));
      this.#maxHeaderSize = maxHeaderSize || (rt.options['--max-http-header-size'] as number);
      this.#headerBytes = 0;
      this.#resetHeaderPairs();
      this.#fields = [];
      this.#values = [];
      this.#flushed = false;
      this.#url = this.#statusMessage = '';
      // A pre-request connection is idle (closeIdleConnections() closes it), yet still timed by headersTimeout.
      this.#idle = true;
      this.messageStart = connections ? now() : 0;
      this.headersDone = false;
      this.#connections = connections ?? null;
      this.#connections?.push(this);
    }

    /** Before the first request or between messages: the connection is idle. */
    get idle(): boolean {
      return this.#idle;
    }

    /** Drains nextTick after a callback invoked from OnStreamRead (top-level MakeCallback, matching node_http_parser.cc). */
    #drainStreamTicks(): void {
      if (this.#inStreamRead && !this.#freed && rt.loop.hooks.ticksPending()) {
        rt.call(rt.loop.hooks.ticks);
      }
    }

    /**
     * A callback from llhttp, as node_http_parser.cc's on_*: (at, length) of
     * data in llhttp's memory, or for headers_complete (status, upgrade,
     * keep-alive). An exception is kept for execute() to throw.
     */
    callback(name: string, at: number, len: number, keepAlive: number): number {
      if (this.#freed || !this.#ptr) {
        this.#freedAbort = true;
        return HPE_USER;
      }
      try {
        switch (name) {
          case 'message_begin':
            this.#fields = [];
            this.#values = [];
            this.#flushed = false;
            this.#resetHeaderPairs();
            this.#idle = false;
            this.headersDone = false;
            this.#url = this.#statusMessage = '';
            this.messageStart = now();
            this[kOnMessageBegin]?.();
            return this.#abortIfFreed();
          case 'url':
          case 'status':
          case 'header_field':
          case 'header_value': {
            this.#headerBytes += len;
            if (this.#headerBytes >= this.#maxHeaderSize) return this.#userError('HPE_HEADER_OVERFLOW:Header overflow');
            const text = latin1(instance(), at, len);
            if (name === 'url') this.#url += text;
            else if (name === 'status') this.#statusMessage += text;
            else if (name === 'header_field') {
              if (this.#fields.length === this.#values.length) {
                // Node enforces maxHeaderPairs overflow on REQUEST parsers only; RESPONSE parsers
                // truncate excess headers in JS (_addHeaderLines) without failing the parse.
                if (this.#type === REQUEST) {
                  if (!this.#maxHeaderPairsCached) {
                    const raw = this.maxHeaderPairs;
                    this.#maxHeaderPairsCached = true;
                    this.#maxHeaderPairsLimit = typeof raw === 'number' && raw > 0 ? Math.floor(raw) : 0;
                  }
                  this.#headerPairCount++;
                  if (this.#maxHeaderPairsLimit > 0 && this.#headerPairCount * 2 > this.#maxHeaderPairsLimit) {
                    return this.#userError('HPE_HEADER_OVERFLOW:Header overflow');
                  }
                }
                if (this.#fields.length === MAX_FIELDS - 1) this.#flush();
                this.#fields.push('');
              }
              this.#fields[this.#fields.length - 1] += text;
            } else {
              if (this.#values.length !== this.#fields.length) this.#values.push('');
              this.#values[this.#values.length - 1] += text;
            }
            return this.#abortIfFreed();
          }
          case 'headers_complete': {
            this.headersDone = true;
            this.#headerBytes = 0;
            // Trailers that follow a chunked body are a fresh header section.
            this.#resetHeaderPairs();
            const ll = instance();
            const p = this.#ptr;
            const isRequest = ll.llhttp_get_type(p) === REQUEST;
            let headers: string[] | undefined;
            let url: string | undefined;
            if (this.#flushed) this.#flush();
            else {
              headers = this.#headerList();
              if (isRequest) url = this.#url;
            }
            this.#fields = [];
            this.#values = [];
            const ret = this[kOnHeadersComplete]?.(
              ll.llhttp_get_http_major(p),
              ll.llhttp_get_http_minor(p),
              headers,
              isRequest ? ll.llhttp_get_method(p) : undefined,
              url,
              isRequest ? undefined : at,
              isRequest ? undefined : this.#statusMessage,
              len === 1,
              keepAlive === 1,
            );
            this.#drainStreamTicks();
            if (this.#abortIfFreed()) return HPE_USER;
            return typeof ret === 'number' ? ret : 0;
          }
          case 'body':
            if (len > 0) {
              this[kOnBody]?.(Buffer().from(new Uint8Array(instance().memory.buffer, at, len)));
              this.#drainStreamTicks();
            }
            return this.#abortIfFreed();
          case 'message_complete':
            this.#idle = true;
            this.messageStart = 0;
            this.#resetHeaderPairs();
            if (this.#fields.length) this.#flush();
            this[kOnMessageComplete]?.();
            this.#drainStreamTicks();
            return this.#abortIfFreed();
        }
        return 0;
      } catch (error) {
        this.#exception = { error };
        return -1;
      }
    }

    #userError(reason: string): number {
      const ll = instance();
      let p = reasons.get(reason);
      if (p === undefined) {
        const bytes = encodeString(`${reason}\0`, encodingNumber('latin1'));
        p = ll.malloc(bytes.length);
        new Uint8Array(ll.memory.buffer, p, bytes.length).set(bytes);
        reasons.set(reason, p);
      }
      ll.llhttp_set_error_reason(this.#ptr, p);
      return HPE_USER;
    }

    #headerList(): string[] {
      const out: string[] = [];
      this.#fields.forEach((f, i) => out.push(f, (this.#values[i] ?? '').trim()));
      return out;
    }

    /** Hands the headers so far to lib/ (kOnHeaders): many headers, or trailers. */
    #flush(): void {
      this[kOnHeaders]?.(this.#headerList(), this.#url);
      this.#fields = [];
      this.#values = [];
      this.#url = '';
      this.#flushed = true;
    }

    /** Parses a chunk; returns the bytes parsed, or the parse error. */
    execute(buf: Uint8Array): number | Error | undefined {
      if (!this.#ptr) return 0;
      const prevCurrent = this.#current;
      this.#current = buf;
      const ll = instance();
      const p = ll.malloc(Math.max(1, buf.byteLength));
      new Uint8Array(ll.memory.buffer, p, buf.byteLength).set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      const ptr = this.#ptr;
      try {
        return this.#run(ptr, ll.llhttp_execute(ptr, p, buf.byteLength), p, buf.byteLength);
      } finally {
        ll.free(p);
        this.#current = prevCurrent;
        if (!prevCurrent) {
          for (const q of this.#freeing.splice(0)) {
            parsers.delete(q);
            ll.llhttp_free(q);
          }
        }
      }
    }

    /** The end of the input: completes a body delimited by it, or reports a truncated message. */
    finish(): Error | undefined {
      if (!this.#ptr) return undefined;
      const r = this.#run(this.#ptr, instance().llhttp_finish(this.#ptr), 0, 0);
      return r instanceof Error ? r : undefined;
    }

    /** What execute() or finish() of `ptr` returns, as node_http_parser.cc's Execute(). */
    #run(ptr: number, err: number, data: number, len: number): number | Error | undefined {
      const ll = instance();
      let nread = len;
      if (err !== HPE_OK) {
        nread = data ? ll.llhttp_get_error_pos(ptr) - data : 0;
        if (err === HPE_PAUSED_UPGRADE) {
          err = HPE_OK;
          ll.llhttp_resume_after_upgrade(ptr);
        }
      }
      if (this.#pendingPause && ptr === this.#ptr) {
        this.#pendingPause = false;
        ll.llhttp_pause(ptr);
      }
      const exception = this.#exception;
      this.#exception = null;
      if (exception) throw exception.error;
      if (this.#freedAbort) {
        this.#freedAbort = false;
        return data ? nread : undefined;
      }
      if (!ll.llhttp_get_upgrade(ptr) && err !== HPE_OK) {
        const reason = cString(ll, ll.llhttp_get_error_reason(ptr));
        const colon = err === HPE_USER ? reason.indexOf(':') : -1;
        return Object.assign(new Error('Parse Error'), {
          bytesParsed: nread,
          code: colon >= 0 ? reason.slice(0, colon) : cString(ll, ll.llhttp_errno_name(err)),
          reason: colon >= 0 ? reason.slice(colon + 1) : reason,
        });
      }
      return data ? nread : undefined;
    }

    pause(): void {
      if (this.#current) this.#pendingPause = true;
      else if (this.#ptr) instance().llhttp_pause(this.#ptr);
    }

    resume(): void {
      this.#pendingPause = false;
      if (this.#ptr) instance().llhttp_resume(this.#ptr);
    }

    getCurrentBuffer(): unknown {
      return this.#current ? Buffer().from(this.#current) : Buffer().alloc(0);
    }

    /** Reads straight from a stream handle, reporting each execute() to kOnExecute. */
    consume(handle: AnyObject): void {
      this.#consumedHandle = handle;
      this.#previousOnread = handle.onread;
      const state = rt.binding('stream_wrap').streamBaseState as Int32Array;
      handle.onread = (ab?: ArrayBuffer) => {
        const nread = state[0];
        if (nread <= 0 || !ab) return (this.#previousOnread as (ab?: ArrayBuffer) => unknown).call(handle, ab);
        const buf = Buffer().from(ab, state[1], nread);
        this.#inStreamRead = true;
        let ret: number | Error | undefined;
        try {
          ret = this.execute(buf);
        } finally {
          this.#inStreamRead = false;
        }
        // getCurrentBuffer() works in kOnExecute, as node_http_parser.cc's OnStreamRead lets it.
        this.#current = buf;
        try {
          withFrame(this.frame, () => this[kOnExecute]?.(ret));
        } finally {
          this.#current = null;
        }
        return undefined;
      };
    }

    #unconsume(): void {
      if (!this.#consumedHandle) return;
      this.#consumedHandle.onread = this.#previousOnread;
      this.#consumedHandle = null;
    }

    unconsume(): void {
      this.#unconsume();
    }

    close(): void {
      this.#unconsume();
      this.#remove();
      this.#free();
    }

    /** Frees llhttp's parser; one that is executing, when execute() returns. */
    #free(): void {
      this.#freed = true;
      if (!this.#ptr) return;
      if (this.#current) {
        this.#freeing.push(this.#ptr);
      } else {
        parsers.delete(this.#ptr);
        instance().llhttp_free(this.#ptr);
      }
      this.#ptr = 0;
    }

    free(): void {
      this.#free();
    }

    #remove(): void {
      this.#connections?.pop(this);
      this.#connections = null;
    }

    remove(): void {
      this.#remove();
    }
  }

  return {
    HTTPParser,
    ConnectionsList: class extends ConnectionsList {
      constructor() {
        super(now);
      }
    },
    methods: HTTP_METHODS,
    allMethods: ALL_METHODS,
  };
}

/** A server's connections, by their parsers: for closeIdleConnections() and the request timeouts. */
class ConnectionsList {
  private readonly set = new Set<AnyObject>();
  /** The clock of the parsers' messageStart. */
  private readonly now: () => number;
  constructor(now: () => number) {
    this.now = now;
  }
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
    const now = this.now();
    const out: AnyObject[] = [];
    for (const p of this.set) {
      if (p.messageStart === 0) continue;
      const age = now - p.messageStart;
      if ((!p.headersDone && headersTimeout > 0 && age > headersTimeout) || (requestTimeout > 0 && age > requestTimeout)) {
        this.set.delete(p);
        out.push(p);
      }
    }
    return out;
  }
}
