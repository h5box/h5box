// The http2 binding (node_http2.cc): Node's HTTP/2 sessions and streams over
// nghttp2 in the native library (tools/toolchain/node-native/http2.c).
//
// This is a port of node_http2.cc, kept close to it because lib/internal/http2
// depends on its timing: which callbacks run inside nghttp2's receive loop,
// what is deferred to a native immediate (the loop's check phase), when a
// write request completes. The C side only adapts nghttp2's API; Node's
// decisions (memory accounting, backpressure, deferred closes and RST_STREAMs)
// are made here. Each class below names its Node counterpart.
//
// Calls into JavaScript follow MakeCallback: one made from the loop (a socket
// read, a write completing) is a callback of its own, after which nextTick
// callbacks run; one made while JavaScript called into the binding, or in a
// native immediate, is nested: an exception in it goes back to that caller
// (or, in an immediate, to the uncaught-exception path) and nothing runs in
// between. nghttp2 is never unwound through: callbacks catch.
//
// Data is not copied more than needed: a socket read is copied once into the
// library and DATA payloads reach JavaScript as views of the read itself (as
// Node's slices of its read buffer); outgoing DATA never enters the library:
// nghttp2 asks for it with NGHTTP2_DATA_FLAG_NO_COPY and the frame goes to the
// socket from the stream's queued buffers (Http2Session::OnSendData).

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import { currentFrame, withFrame } from '../asynccontext.ts';
import type { AnyObject, Binding } from '../runtime.ts';
import { UV_EOF } from '../uv.ts';
import { bytes, encodeString, encodingNumber } from './buffer.ts';
import { PROVIDER, concat } from './core.ts';
import { haveNative } from '../lib.ts';
import { type Lib, native, setCallbacks } from './native.ts';
import { WriteWrap, type StreamContext } from './stream.ts';

/** http2's public constants as the build host's Node reports them (tools/nodejs/build.mjs). */
declare const NODE_HTTP2_CONSTANTS: AnyObject;

// streamBaseState fields (stream.ts).
const kReadBytesOrError = 0;
const kArrayBufferOffset = 1;
const kBytesWritten = 2;
const kLastWriteWasAsync = 3;
const kLastWriteErr = 4;

const EPIPE = -32;
const ECANCELED = -125;

// nghttp2.h
const DATA = 0x0;
const HEADERS = 0x1;
const PRIORITY = 0x2;
const RST_STREAM = 0x3;
const SETTINGS = 0x4;
const PUSH_PROMISE = 0x5;
const PING = 0x6;
const GOAWAY = 0x7;
const ALTSVC = 0xa;
const ORIGIN = 0xc;
const FLAG_END_STREAM = 0x1;
const FLAG_ACK = 0x1;
const DATA_FLAG_EOF = 0x1;
const DATA_FLAG_NO_END_STREAM = 0x2;
const DATA_FLAG_NO_COPY = 0x4;
const NV_FLAG_NO_INDEX = 0x1;
const HCAT_HEADERS = 3;
const STREAM_STATE_IDLE = 1;
const SETTINGS_MAX_CONCURRENT_STREAMS = 3;
const SETTINGS_MAX_HEADER_LIST_SIZE = 6;
const ERR = {
  INVALID_ARGUMENT: -501,
  PROTO: -505,
  DEFERRED: -508,
  STREAM_ID_NOT_AVAILABLE: -509,
  STREAM_CLOSED: -510,
  STREAM_CLOSING: -511,
  TEMPORAL_CALLBACK_FAILURE: -521,
  FRAME_SIZE_ERROR: -522,
  HEADER_COMP: -523,
  FLOW_CONTROL: -524,
  SESSION_CLOSING: -530,
  HTTP_HEADER: -531,
  HTTP_MESSAGING: -532,
  REFUSED_STREAM: -533,
  SETTINGS_EXPECTED: -536,
  FATAL: -900,
  NOMEM: -901,
  CALLBACK_FAILURE: -902,
};
/** HTTP/2 error codes, by number (nameForErrorCode). */
const ERROR_CODES = [
  'NO_ERROR', 'PROTOCOL_ERROR', 'INTERNAL_ERROR', 'FLOW_CONTROL_ERROR', 'SETTINGS_TIMEOUT', 'STREAM_CLOSED',
  'FRAME_SIZE_ERROR', 'REFUSED_STREAM', 'CANCEL', 'COMPRESSION_ERROR', 'CONNECT_ERROR', 'ENHANCE_YOUR_CALM',
  'INADEQUATE_SECURITY', 'HTTP_1_1_REQUIRED',
].map((name) => `NGHTTP2_${name}`);
const NO_ERROR = 0;
const PROTOCOL_ERROR = 1;
const INTERNAL_ERROR = 2;
const FLOW_CONTROL_ERROR = 3;
const STREAM_CLOSED = 5;
const FRAME_SIZE_ERROR = 6;
const REFUSED_STREAM = 7;
const CANCEL = 8;
const COMPRESSION_ERROR = 9;
const ENHANCE_YOUR_CALM = 11;

// node_http2.h
const STREAM_OPTION_EMPTY_PAYLOAD = 0x1;
const STREAM_OPTION_GET_TRAILERS = 0x2;
/** Constants lib/ uses that Node defines as hidden (not enumerable) properties. */
const HIDDEN_CONSTANTS: Record<string, number> = {
  NGHTTP2_HCAT_REQUEST: 0,
  NGHTTP2_HCAT_RESPONSE: 1,
  NGHTTP2_HCAT_PUSH_RESPONSE: 2,
  NGHTTP2_HCAT_HEADERS: 3,
  NGHTTP2_NV_FLAG_NONE: 0,
  NGHTTP2_NV_FLAG_NO_INDEX: 1,
  NGHTTP2_ERR_DEFERRED: ERR.DEFERRED,
  NGHTTP2_ERR_STREAM_ID_NOT_AVAILABLE: ERR.STREAM_ID_NOT_AVAILABLE,
  NGHTTP2_ERR_INVALID_ARGUMENT: ERR.INVALID_ARGUMENT,
  NGHTTP2_ERR_STREAM_CLOSED: ERR.STREAM_CLOSED,
  NGHTTP2_ERR_NOMEM: ERR.NOMEM,
  STREAM_OPTION_EMPTY_PAYLOAD,
  STREAM_OPTION_GET_TRAILERS,
};

// Http2Stream's flags.
const S_SHUT = 0x1;
const S_READ_START = 0x2;
const S_READ_PAUSED = 0x4;
const S_CLOSED = 0x8;
const S_DESTROYED = 0x10;
const S_TRAILERS = 0x20;
const S_PEER_RESET = 0x40;
// Http2Session's flags.
const IN_SCOPE = 0x1;
const WRITE_SCHEDULED = 0x2;
const CLOSED = 0x4;
const CLOSING = 0x8;
const SENDING = 0x10;
const WRITE_IN_PROGRESS = 0x20;
const READING_STOPPED = 0x40;
const RECEIVING = 0x80;
const CLOSE_PENDING = 0x100;

// node_http2_state.h: the settings buffer's indices and the nghttp2 settings they hold, in the
// order of HTTP2_SETTINGS (that of a packed SETTINGS payload).
const IDX_SETTINGS_COUNT = 7;
const SETTINGS_ORDER: [idx: number, id: number, initial: number][] = [
  [0, 1, 4096], // HEADER_TABLE_SIZE
  [1, 2, 1], // ENABLE_PUSH
  [4, 3, 0xffffffff], // MAX_CONCURRENT_STREAMS
  [2, 4, 65535], // INITIAL_WINDOW_SIZE
  [3, 5, 16384], // MAX_FRAME_SIZE
  [5, 6, 65535], // MAX_HEADER_LIST_SIZE
  [6, 8, 0], // ENABLE_CONNECT_PROTOCOL
];
const MAX_ADDITIONAL_SETTINGS = 10;
const IDX_OPTIONS_MAX_HEADER_LIST_PAIRS = 5;
const IDX_OPTIONS_MAX_OUTSTANDING_PINGS = 6;
const IDX_OPTIONS_MAX_OUTSTANDING_SETTINGS = 7;
const IDX_OPTIONS_MAX_SESSION_MEMORY = 8;
const IDX_OPTIONS_FLAGS = 14;
// The session's fields shared with lib/ (SessionJSFields).
const kBitfield = 0;
const kSessionPriorityListenerCount = 1;
const kSessionFrameErrorListenerCount = 2;
const kSessionMaxInvalidFrames = 4;
const kSessionMaxRejectedStreams = 8;
const kSessionUint8FieldCount = 12;
const kSessionHasRemoteSettingsListeners = 0;
const kSessionRemoteSettingsIsUpToDate = 1;
const kSessionHasPingListeners = 2;
const kSessionHasAltsvcListeners = 3;

const DEFAULT_MAX_HEADER_LIST_PAIRS = 128;
const MAX_MAX_HEADER_LIST_SIZE = 16777215;
const DEFAULT_MAX_SESSION_MEMORY = 10_000_000;
const DATA_CHUNK_OVERHEAD = 128;
// What Node charges against maxSessionMemory for its own objects (their sizeof, about).
const SESSION_SIZE = 1200;
const STREAM_SIZE = 600;
const PING_SIZE = 100;
const SETTINGS_SIZE = 200;
const NODE_PERFORMANCE_ENTRY_TYPE_HTTP2 = 2;

/** MakeCallback's result when the callback threw (or was no function). */
const FAILED = Symbol('failed');
const NONE = Symbol('none');

interface CustomSettings {
  /** [id, value]; a remote id with bit 16 set has not been received yet. */
  entries: [number, number][];
}

/** The http2 binding, and stream_pipe's (it pipes into http2 streams only). */
export function createHttp2Bindings(streams: StreamContext): { http2: Binding; streamPipe: Binding } {
  const rt = streams.rt;
  const state = streams.state;
  let BufferCtor: AnyObject | null = null;
  const toBuffer = (u: Uint8Array): Uint8Array => (BufferCtor ??= rt.require('buffer').Buffer).from(u.buffer, u.byteOffset, u.byteLength);
  const hrtime = (): number => rt.host.now() * 1e6;

  // --- Http2State: the arrays shared with lib/ -------------------------------------------------
  const root = new ArrayBuffer(9 * 8 + 6 * 8 + 6 * 8 + 9 * 8 + 15 * 4 + (IDX_SETTINGS_COUNT + 2 + 2 * MAX_ADDITIONAL_SETTINGS) * 4);
  const sessionState = new Float64Array(root, 0, 9);
  const streamState = new Float64Array(root, 72, 6);
  const streamStats = new Float64Array(root, 120, 6);
  const sessionStats = new Float64Array(root, 168, 9);
  const optionsBuffer = new Uint32Array(root, 240, 15);
  const settingsBuffer = new Uint32Array(root, 300, IDX_SETTINGS_COUNT + 2 + 2 * MAX_ADDITIONAL_SETTINGS);

  /** lib/'s callbacks (setCallbackFunctions). */
  const cb: Record<string, (...args: any[]) => unknown> = {};

  // --- calls into JavaScript ------------------------------------------------------------------
  let depth = 0;
  let fromJs = 0;
  let thrown: unknown = NONE;

  /** MakeCallback: `fn` on `self`; FAILED when it threw. */
  function call(fn: unknown, self: unknown, args: unknown[]): unknown {
    if (typeof fn !== 'function') return FAILED;
    let result: unknown = FAILED;
    if (depth === 0) {
      rt.call(() => {
        depth++;
        try {
          result = fn.apply(self, args);
        } finally {
          depth--;
        }
      });
      return result;
    }
    try {
      return fn.apply(self, args);
    } catch (e) {
      if (fromJs > 0) {
        if (thrown === NONE) thrown = e;
      } else rt.fatal(e);
      return FAILED;
    }
  }

  /** A binding method called from JavaScript: callbacks inside are nested, and what they throw is thrown here. */
  function api<T>(fn: () => T): T {
    depth++;
    fromJs++;
    try {
      return fn();
    } finally {
      depth--;
      fromJs--;
      if (fromJs === 0 && thrown !== NONE) {
        const e = thrown;
        thrown = NONE;
        // eslint-disable-next-line no-unsafe-finally
        throw e;
      }
    }
  }

  /** Environment::SetImmediate: `fn` in the next check phase, its callbacks nested in one scope. */
  function immediate(fn: () => void): void {
    rt.loop.setImmediate(() => {
      depth++;
      try {
        fn();
      } finally {
        depth--;
      }
    });
  }

  /** EmitStatistics: a performance entry ('http2') for observers, made from what `details` gives now. */
  function emitStatistics(name: string, start: number, details: AnyObject): void {
    const perf = rt.binding('performance');
    if (!perf.observerCounts?.[NODE_PERFORMANCE_ENTRY_TYPE_HTTP2]) return;
    const duration = (hrtime() - start) / 1e6;
    const startTime = perf.now() - duration;
    immediate(() => {
      if (perf.observerCounts[NODE_PERFORMANCE_ENTRY_TYPE_HTTP2]) call(perf.entryCallback, undefined, [name, 'http2', startTime, duration, details]);
    });
  }

  // --- the library ------------------------------------------------------------------------------
  let lib: Lib | null = null;
  const sessions = new Map<number, Session>();
  let nextSid = 1;

  function h2(): Lib {
    if (lib) return lib;
    const l = native(rt);
    if (typeof l.x.h2_new !== 'function') {
      throw Object.assign(new Error('this Node.js runtime was built with a native library without nghttp2 (tools/toolchain/build-node-native.sh)'), {
        code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM',
      });
    }
    lib = l;
    // nghttp2's callbacks catch: an exception must not unwind through the library.
    const on = (fn: (s: Session, ...a: number[]) => number) => (sid: number, ...a: number[]): number => {
      const s = sessions.get(sid);
      if (!s) return 0;
      try {
        return fn(s, ...a);
      } catch (e) {
        rt.fatal(e);
        return ERR.CALLBACK_FAILURE;
      }
    };
    setCallbacks({
      h2cb_begin_headers: on((s, id, cat) => s.onBeginHeaders(id, cat)),
      h2cb_header: on((s, id, name, nlen, value, vlen, flags) => s.onHeader(id, name >>> 0, nlen, value >>> 0, vlen, flags)),
      h2cb_frame: on((s, type, flags, id, length, a, b, c, d) => s.onFrameReceive(type, flags, id, length, a, b, c, d)),
      h2cb_not_sent: on((s, type, id, error) => s.onFrameNotSent(type, id, error)),
      h2cb_goaway_sent: on((s) => s.onGoawaySent()),
      h2cb_close: on((s, id, code) => s.onStreamClose(id, code >>> 0)),
      h2cb_data: on((s, flags, id, data, len) => s.onDataChunk(id, data >>> 0, len)),
      h2cb_invalid_frame: on((s, error) => s.onInvalidFrame(error)),
      h2cb_error: on((s, error) => s.onError(error)),
      h2cb_read: on((s, id, length, flags) => s.onRead(id, length, flags >>> 0)),
      h2cb_send_data: on((s, id, framehd, length, padlen) => s.onSendData(id, framehd >>> 0, length, padlen)),
    });
    return l;
  }

  function latin1At(l: Lib, p: number, n: number): string {
    const u8 = l.u8();
    let s = '';
    for (let i = 0; i < n; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(p + i, p + Math.min(n, i + 8192)) as unknown as number[]);
    return s;
  }

  /** Header lists come from lib/ as [string, count]: name NUL value NUL flags, Latin-1. */
  function headerBytes(list: unknown): [Uint8Array, number] {
    const [s, count] = list as [string, number];
    return [encodeString(String(s), 4), count >>> 0];
  }

  /** Runs `fn` with `data` copied into the library: its pointer and length. */
  function withBytes<T>(l: Lib, data: Uint8Array, fn: (p: number, n: number) => T): T {
    const p = l.put(data);
    try {
      return fn(p, data.length);
    } finally {
      l.free(p);
    }
  }

  function settingsEntries(entries: [number, number][]): Uint8Array {
    const out = new Uint8Array(entries.length * 8);
    const v = new DataView(out.buffer);
    entries.forEach(([id, value], i) => {
      v.setInt32(i * 8, id, true);
      v.setUint32(i * 8 + 4, value, true);
    });
    return out;
  }

  /** Http2Settings::Init: the entries lib/ put in the settings buffer. */
  function settingsFromBuffer(): [number, number][] {
    const flags = settingsBuffer[IDX_SETTINGS_COUNT];
    const entries: [number, number][] = [];
    for (const [idx, id] of SETTINGS_ORDER) if (flags & (1 << idx)) entries.push([id, settingsBuffer[idx]]);
    const extra = settingsBuffer[IDX_SETTINGS_COUNT + 1];
    for (let i = 0; i < extra; i++) entries.push([settingsBuffer[IDX_SETTINGS_COUNT + 2 + i * 2] | 0, settingsBuffer[IDX_SETTINGS_COUNT + 3 + i * 2]]);
    return entries;
  }

  interface OutgoingWrite {
    /** The write request this completes (on the last of a request's buffers). */
    req: AnyObject | null;
    data: Uint8Array;
    stream: Stream | null;
  }

  // --- Http2Ping and Http2Settings ------------------------------------------------------------------
  class Ping {
    session: Session | null;
    readonly callback: unknown;
    readonly start = hrtime();
    readonly object = {};
    constructor(session: Session, callback: unknown) {
      this.session = session;
      this.callback = callback;
    }
    send(payload: Uint8Array | null): void {
      const s = this.session!;
      let data = payload;
      if (!data) {
        data = new Uint8Array(8);
        new DataView(data.buffer).setBigUint64(0, BigInt(Math.floor(this.start)), true);
      }
      if (s.ptr) s.scope(() => withBytes(s.lib, data, (p) => s.lib.x.h2_ping(s.ptr, p)));
    }
    done(ack: boolean, payload?: Uint8Array): void {
      const ns = hrtime() - this.start;
      if (this.session) this.session.stats.pingRtt = ns;
      call(this.callback, this.object, [ack, ns / 1e6, payload ? toBuffer(payload) : undefined]);
    }
  }

  class SettingsRequest {
    readonly session: Session;
    readonly callback: unknown;
    /** Node starts these at 0 (AddSettings), so the duration is the time since an arbitrary origin. */
    readonly start = 0;
    readonly entries = settingsFromBuffer();
    readonly object = {};
    constructor(session: Session, callback: unknown) {
      this.session = session;
      this.callback = callback;
    }
    send(): void {
      const s = this.session;
      if (!s.ptr) return;
      s.scope(() => {
        s.updateLocalCustomSettings(this.entries);
        withBytes(s.lib, settingsEntries(this.entries), (p) => s.lib.x.h2_settings(s.ptr, p, this.entries.length));
      });
    }
    done(ack: boolean): void {
      call(this.callback, this.object, [ack, (hrtime() - this.start) / 1e6]);
    }
  }

  // --- Http2Stream --------------------------------------------------------------------------------
  class Stream {
    readonly session: Session;
    readonly id: number;
    readonly handle: AnyObject;
    flags = 0;
    code = NO_ERROR;
    maxHeaderPairs: number;
    maxHeaderLength: number;
    headersCategory: number;
    headers: { name: string; value: string; flags: number }[] = [];
    currentHeadersLength = 0;
    retainedHeadersLength = 0;
    inboundConsumedWhilePaused = 0;
    inboundPausedMemory = 0;
    queue: OutgoingWrite[] = [];
    availableOutbound = 0;
    bytesRead = 0;
    bytesWritten = 0;
    /** A StreamPipe feeding this stream wants to know when it can take more (EmitWantsWrite). */
    onWantsWrite: ((size: number) => void) | null = null;
    /** The async context frame of its AsyncWrap: where it was made (a request's, for a client's stream). */
    readonly frame = currentFrame();
    readonly stats = { start: hrtime(), end: 0, firstHeader: 0, firstByte: 0, firstByteSent: 0, sentBytes: 0, receivedBytes: 0 };

    constructor(session: Session, id: number, category: number, options: number) {
      this.session = session;
      this.id = id;
      this.headersCategory = category;
      this.handle = new Http2Stream(this);
      this.maxHeaderPairs = session.maxHeaderPairs || DEFAULT_MAX_HEADER_LIST_PAIRS;
      this.maxHeaderLength = Math.min(session.setting(true, SETTINGS_MAX_HEADER_LIST_SIZE), MAX_MAX_HEADER_LIST_SIZE);
      if (options & STREAM_OPTION_GET_TRAILERS) this.flags |= S_TRAILERS;
      if (options & STREAM_OPTION_EMPTY_PAYLOAD) this.doShutdown();
      session.addStream(this);
    }

    get destroyed(): boolean {
      return !!(this.flags & S_DESTROYED);
    }
    get writable(): boolean {
      return !(this.flags & S_SHUT);
    }
    get reading(): boolean {
      return !!(this.flags & S_READ_START) && !(this.flags & S_READ_PAUSED);
    }

    startHeaders(category: number): void {
      this.session.memory -= this.currentHeadersLength;
      this.currentHeadersLength = 0;
      this.headers = [];
      this.headersCategory = category;
    }

    addHeader(name: string, value: string, flags: number): boolean {
      if (name.length === 0) return true;
      const length = name.length + value.length + 32;
      if (!this.session.hasMemory(length) || this.headers.length === this.maxHeaderPairs || this.currentHeadersLength + length > this.maxHeaderLength) {
        return false;
      }
      if (this.stats.firstHeader === 0) this.stats.firstHeader = hrtime();
      this.headers.push({ name, value, flags });
      this.currentHeadersLength += length;
      this.session.memory += length;
      return true;
    }

    close(code: number): void {
      this.flags |= S_CLOSED;
      this.code = code;
    }

    /** StreamBase's EmitRead into lib/'s onread: a view of `ab` at `offset`, or an error (UV_EOF). */
    emitRead(nread: number, ab?: ArrayBuffer, offset = 0): void {
      if (nread > 0) this.bytesRead += nread;
      const handle = this.handle;
      withFrame(this.frame, () =>
        call(
          function (this: AnyObject) {
            state[kReadBytesOrError] = nread;
            state[kArrayBufferOffset] = offset;
            return typeof handle.onread === 'function' ? handle.onread(ab) : undefined;
          },
          handle,
          [],
        ),
      );
    }

    doShutdown(): number {
      if (this.destroyed) return EPIPE;
      const s = this.session;
      s.scope(() => {
        this.flags |= S_SHUT;
        if (s.ptr) s.lib.x.h2_resume_data(s.ptr, this.id);
      });
      return 1;
    }

    destroy(): void {
      if (this.destroyed) return;
      this.flags |= S_DESTROYED;
      // During a receive, flushing the RST_STREAM or removing the stream would pull state from under nghttp2.
      if (this.session.flags & RECEIVING) {
        immediate(() => this.completeDestroyCleanup());
        return;
      }
      if (this.session.pendingRst.includes(this.id)) this.flushRstStream();
      this.completeDestroyCleanup();
    }

    completeDestroyCleanup(): void {
      const s = this.session;
      if (s.pendingRst.includes(this.id)) this.flushRstStream();
      const removed = s.removeStream(this.id);
      if (removed) {
        immediate(() => {
          for (const w of this.queue.splice(0)) if (w.req) s.writeDone(w.req, this, ECANCELED);
        });
      }
      const st = this.stats;
      st.end = hrtime();
      s.stats.streamAverageDuration = (st.end - st.start) / Math.max(1, s.stats.streamCount) / 1e6;
      // Times are since the stream started (a time never set is 0, so negative, as in Node).
      emitStatistics('Http2Stream', st.start, {
        bytesRead: st.receivedBytes,
        bytesWritten: st.sentBytes,
        id: this.id,
        timeToFirstByte: (st.firstByte - st.start) / 1e6,
        timeToFirstByteSent: (st.firstByteSent - st.start) / 1e6,
        timeToFirstHeader: (st.firstHeader - st.start) / 1e6,
      });
    }

    submitResponse(list: unknown, options: number): number {
      const s = this.session;
      if (!s.ptr) return ERR.STREAM_CLOSED;
      return s.scope(() => {
        if (options & STREAM_OPTION_GET_TRAILERS) this.flags |= S_TRAILERS;
        if (!this.writable) options |= STREAM_OPTION_EMPTY_PAYLOAD;
        const [hdrs, count] = headerBytes(list);
        return withBytes(s.lib, hdrs, (p, n) => s.lib.x.h2_response(s.ptr, this.id, p, n, count, options & STREAM_OPTION_EMPTY_PAYLOAD ? 0 : 1));
      });
    }

    submitInfo(list: unknown): number {
      const s = this.session;
      if (!s.ptr) return ERR.STREAM_CLOSED;
      return s.scope(() => {
        const [hdrs, count] = headerBytes(list);
        return withBytes(s.lib, hdrs, (p, n) => s.lib.x.h2_info(s.ptr, this.id, p, n, count));
      });
    }

    submitTrailers(list: unknown): number {
      const s = this.session;
      if (!s.ptr) return ERR.STREAM_CLOSED;
      return s.scope(() => {
        const [hdrs, count] = headerBytes(list);
        return withBytes(s.lib, hdrs, (p, n) => s.lib.x.h2_trailers(s.ptr, this.id, p, n, count));
      });
    }

    onTrailers(): void {
      this.flags &= ~S_TRAILERS;
      withFrame(this.frame, () => call(cb.streamTrailers, this.handle, []));
    }

    submitPriority(parent: number, weight: number, exclusive: boolean, silent: boolean): number {
      const s = this.session;
      if (!s.ptr) return ERR.STREAM_CLOSED;
      return s.scope(() => s.lib.x.h2_priority(s.ptr, this.id, parent | 0, weight | 0, exclusive ? 1 : 0, silent ? 1 : 0));
    }

    submitRstStream(code: number): void {
      this.code = code;
      const s = this.session;
      // No mem_send while nghttp2 is receiving: sending may close streams the receive still uses.
      if (s.flags & RECEIVING && this.availableOutbound === 0) {
        if (code === CANCEL) s.pendingRst.push(this.id);
        else this.flushRstStream();
        return;
      }
      // A CANCEL with a scope below on the stack waits for the scope's write; so does one for a
      // refused stream, without purging what is pending (that could re-enter nghttp2).
      if (s.flags & IN_SCOPE && code === CANCEL) {
        s.pendingRst.push(this.id);
        return;
      }
      if (s.flags & IN_SCOPE && code === REFUSED_STREAM) {
        this.flushRstStream();
        return;
      }
      // Send what is pending first, or after the write in progress: nghttp2 sends RST_STREAM before everything else.
      if (s.sendPendingData() !== 0) {
        s.pendingRst.push(this.id);
        return;
      }
      this.flushRstStream();
    }

    flushRstStream(): void {
      const s = this.session;
      s.pendingRst = s.pendingRst.filter((id) => id !== this.id);
      s.scope(() => {
        if (s.ptr) s.lib.x.h2_rst_stream(s.ptr, this.id, this.code);
      });
    }

    submitPushPromise(list: unknown, options: number): Stream | number {
      const s = this.session;
      if (!s.ptr) return ERR.STREAM_CLOSED;
      return s.scope(() => {
        const [hdrs, count] = headerBytes(list);
        const r = withBytes(s.lib, hdrs, (p, n) => s.lib.x.h2_push_promise(s.ptr, this.id, p, n, count));
        return r > 0 ? new Stream(s, r, HCAT_HEADERS, options) : r;
      });
    }

    readStart(): number {
      const s = this.session;
      s.scope(() => {
        this.flags = (this.flags | S_READ_START) & ~S_READ_PAUSED;
        // What JavaScript was handed while paused is consumed now: the window opens (backpressure).
        if (s.ptr) s.lib.x.h2_consume_stream(s.ptr, this.id, this.inboundConsumedWhilePaused);
        this.inboundConsumedWhilePaused = 0;
        if (this.inboundPausedMemory > 0) {
          s.memory -= this.inboundPausedMemory;
          s.inboundQueuedDataMemory -= this.inboundPausedMemory;
          this.inboundPausedMemory = 0;
        }
        s.maybeStartReading();
      });
      return 0;
    }

    readStop(): number {
      if (this.reading) this.flags |= S_READ_PAUSED;
      return 0;
    }

    /** Queues buffers as DATA; `req` completes once they are on the socket. */
    doWrite(req: AnyObject, bufs: Uint8Array[]): number {
      const s = this.session;
      return s.scope(() => {
        if (!this.writable || this.destroyed) return UV_EOF;
        bufs.forEach((data, i) => {
          this.queue.push({ req: i === bufs.length - 1 ? req : null, data, stream: this });
          this.availableOutbound += data.length;
          s.memory += data.length;
        });
        if (s.ptr) s.lib.x.h2_resume_data(s.ptr, this.id);
        return 0;
      });
    }

    takeOutbound(amount: number): void {
      this.availableOutbound -= amount;
      this.session.memory -= amount;
    }
  }

  // --- Http2Session ------------------------------------------------------------------------------
  class Session {
    readonly lib: Lib;
    ptr: number;
    readonly sid = nextSid++;
    readonly type: number;
    readonly handle: AnyObject;
    readonly fields = new Uint8Array(kSessionUint8FieldCount);
    private readonly fieldsView = new DataView(this.fields.buffer);
    private readonly outPtr: number;
    flags = 0;
    readonly maxHeaderPairs: number;
    readonly maxSessionMemory: number;
    private readonly maxOutstandingPings: number;
    private readonly maxOutstandingSettings: number;
    /** What the session holds besides nghttp2's own allocations (current_session_memory_). */
    memory = 0;
    inboundQueuedDataMemory = 0;
    private outgoingStorage = 0;
    readonly streams = new Map<number, Stream>();
    private outgoing: OutgoingWrite[] = [];
    private outgoingLength = 0;
    pendingRst: number[] = [];
    private pings: Ping[] = [];
    private settingsRequests: SettingsRequest[] = [];
    private readonly localCustom: CustomSettings = { entries: [] };
    private readonly remoteCustom: CustomSettings = { entries: [] };
    private chunksSentSinceLastWrite = 0;
    /** The read being received: what DATA payloads are views of. */
    private recvBuf: Uint8Array | null = null;
    private recvPtr = 0;
    private customRecvErrorCode: string | null = null;
    private pendingCloseCode = NO_ERROR;
    private pendingCloseSocketClosed = false;
    private rejectedStreamCount = 0;
    private invalidFrameCount = 0;
    /** The stream (socket handle) this session reads and writes, and its listener before (Consume). */
    private socket: AnyObject | null = null;
    private previousOnread: unknown = null;
    gracefulCloseInitiated = false;
    private goawayInitiated = false;
    private internalGoawaySent = false;
    readonly stats = { start: hrtime(), end: 0, pingRtt: 0, dataSent: 0, dataReceived: 0, frameCount: 0, streamCount: 0, maxConcurrentStreams: 0, streamAverageDuration: 0 };

    constructor(type: number, handle: AnyObject) {
      const l = h2();
      this.lib = l;
      this.type = type;
      this.handle = handle;
      // Http2Options: what concerns nghttp2 is read in h2_new.
      const flags = optionsBuffer[IDX_OPTIONS_FLAGS];
      const opt = (i: number, otherwise: number): number => (flags & (1 << i) ? optionsBuffer[i] : otherwise);
      this.maxSessionMemory = flags & (1 << IDX_OPTIONS_MAX_SESSION_MEMORY) ? optionsBuffer[IDX_OPTIONS_MAX_SESSION_MEMORY] * 1_000_000 : DEFAULT_MAX_SESSION_MEMORY;
      const pairs = opt(IDX_OPTIONS_MAX_HEADER_LIST_PAIRS, DEFAULT_MAX_HEADER_LIST_PAIRS);
      this.maxHeaderPairs = Math.max(pairs, type === 0 ? 4 : 1);
      this.maxOutstandingPings = opt(IDX_OPTIONS_MAX_OUTSTANDING_PINGS, 10);
      this.maxOutstandingSettings = opt(IDX_OPTIONS_MAX_OUTSTANDING_SETTINGS, 10);
      // FetchAllowedRemoteCustomSettings: bit 16 marks a value not received yet.
      const extra = settingsBuffer[IDX_SETTINGS_COUNT + 1];
      for (let i = 0; i < extra; i++) this.remoteCustom.entries.push([(settingsBuffer[IDX_SETTINGS_COUNT + 2 + i * 2] & 0xffff) | (1 << 16), 0]);
      this.ptr = withBytes(l, new Uint8Array(optionsBuffer.slice().buffer), (p) => l.x.h2_new(type === 0 ? 1 : 0, this.sid, p));
      if (!this.ptr) throw new RangeError('http2: out of memory in the native library');
      this.outPtr = l.alloc(4);
      this.fieldsView.setUint32(kSessionMaxInvalidFrames, 1000, true);
      this.fieldsView.setUint32(kSessionMaxRejectedStreams, 100, true);
      sessions.set(this.sid, this);
    }

    // --- state ---
    get destroyed(): boolean {
      return !!(this.flags & CLOSED) || !this.ptr;
    }
    private want(): number {
      return this.ptr ? this.lib.x.h2_want(this.ptr) : 0;
    }
    setting(local: boolean, id: number): number {
      return this.ptr ? this.lib.x.h2_setting(this.ptr, local ? 1 : 0, id) >>> 0 : 0;
    }
    private get totalMemory(): number {
      return this.memory + SESSION_SIZE + (this.ptr ? this.lib.x.h2_memory(this.ptr) >>> 0 : 0) + this.outgoingStorage;
    }
    hasMemory(amount: number): boolean {
      return this.totalMemory + amount <= this.maxSessionMemory;
    }
    private get maxInvalidFrames(): number {
      return this.fieldsView.getUint32(kSessionMaxInvalidFrames, true);
    }

    /** Http2Scope: a write is scheduled when the outermost scope ends. */
    scope<T>(fn: () => T): T {
      if (this.flags & (IN_SCOPE | WRITE_SCHEDULED)) return fn();
      this.flags |= IN_SCOPE;
      try {
        return fn();
      } finally {
        this.flags &= ~IN_SCOPE;
        if (!(this.flags & WRITE_SCHEDULED)) this.maybeScheduleWrite();
      }
    }

    maybeScheduleWrite(): void {
      if (!this.ptr || !(this.want() & 2)) return;
      this.flags |= WRITE_SCHEDULED;
      immediate(() => {
        // Sent early (a stream reset), or destroyed meanwhile.
        if (!this.ptr || !(this.flags & WRITE_SCHEDULED)) return;
        this.sendPendingData();
      });
    }

    maybeStopReading(): void {
      if (this.flags & (READING_STOPPED | CLOSING)) return;
      // Stop when nghttp2 wants no more, or when the paused streams hold the memory budget's worth.
      if (!(this.want() & 1) || this.inboundQueuedDataMemory >= this.maxSessionMemory) {
        this.flags |= READING_STOPPED;
        this.socket?.readStop();
      }
    }

    maybeStartReading(): void {
      if (!(this.flags & READING_STOPPED) || this.flags & CLOSING || this.destroyed) return;
      if (this.want() & 1 && !(this.flags & WRITE_IN_PROGRESS) && this.inboundQueuedDataMemory < this.maxSessionMemory) {
        this.flags &= ~READING_STOPPED;
        this.socket?.readStart();
      }
    }

    hasPendingData(): boolean {
      return this.want() !== 0;
    }

    private hasStreamsAbandoned(): boolean {
      if (this.hasPendingData()) return false;
      for (const s of this.streams.values()) if (!(s.flags & (S_CLOSED | S_DESTROYED))) return true;
      return false;
    }

    private maybeNotifyGracefulCloseComplete(): void {
      if (this.gracefulCloseInitiated && this.want() === 0) call(this.handle.ongracefulclosecomplete, this.handle, []);
    }

    // --- streams ---
    canAddStream(): boolean {
      return this.streams.size < this.setting(true, SETTINGS_MAX_CONCURRENT_STREAMS) && this.hasMemory(STREAM_SIZE);
    }

    addStream(stream: Stream): void {
      this.stats.streamCount++;
      this.streams.set(stream.id, stream);
      this.stats.maxConcurrentStreams = Math.max(this.stats.maxConcurrentStreams, this.streams.size);
      this.memory += STREAM_SIZE;
    }

    removeStream(id: number): Stream | null {
      if (this.streams.size === 0) return null;
      const stream = this.streams.get(id) ?? null;
      if (stream) {
        this.streams.delete(id);
        // Headers JavaScript never got (an oversized block that reset the stream) are released too.
        stream.headers = [];
        this.memory -= stream.currentHeadersLength + stream.retainedHeadersLength + stream.inboundPausedMemory + STREAM_SIZE;
        this.inboundQueuedDataMemory -= stream.inboundPausedMemory;
        stream.currentHeadersLength = stream.retainedHeadersLength = stream.inboundPausedMemory = 0;
      }
      this.maybeStartReading();
      return stream;
    }

    /** A write request done (WriteWrap::Done): its oncomplete, as Node's stream listener reports it. */
    writeDone(req: AnyObject, stream: Stream, status: number): void {
      call(req.oncomplete, req, [status, stream.handle, undefined]);
    }

    // --- the socket ---
    consume(handle: AnyObject): void {
      this.socket = handle;
      this.previousOnread = handle.onread;
      handle.onread = (ab?: ArrayBuffer) => {
        const n = state[kReadBytesOrError];
        this.onStreamRead(n, n > 0 ? new Uint8Array(ab!, state[kArrayBufferOffset], n).slice() : null);
      };
    }

    /** Http2Session::OnStreamRead: bytes from the socket (a copy the session owns), or its error. */
    onStreamRead(nread: number, data: Uint8Array | null): void {
      this.scope(() => {
        if (nread <= 0) {
          if (nread < 0) this.passReadError(nread);
          return;
        }
        this.stats.dataReceived += nread;
        this.memory += nread;
        this.recvBuf = data;
        this.consumeData();
        this.maybeStopReading();
      });
    }

    /** PassReadErrorToPreviousListener: the socket's own onread learns of the error or end. */
    private passReadError(nread: number): void {
      const socket = this.socket;
      const prev = this.previousOnread;
      call(
        function () {
          state[kReadBytesOrError] = nread;
          return typeof prev === 'function' ? prev.call(socket, undefined) : undefined;
        },
        socket,
        [],
      );
    }

    /** ConsumeHTTP2Data: the read through nghttp2, whose callbacks do the rest. */
    private consumeData(): void {
      const data = this.recvBuf!;
      const l = this.lib;
      let ret = 0;
      this.customRecvErrorCode = null;
      if (this.ptr) {
        this.recvPtr = l.put(data);
        this.flags |= RECEIVING;
        try {
          ret = l.x.h2_recv(this.ptr, this.recvPtr, data.length);
        } finally {
          this.flags &= ~RECEIVING;
          l.free(this.recvPtr);
          this.recvPtr = 0;
        }
      }
      this.memory -= data.length;
      this.recvBuf = null;
      // A Close() deferred during the receive goes first: GOAWAY must not follow pending RST_STREAMs.
      this.maybeFinishPendingClose();
      if (ret >= 0 && !this.destroyed) this.sendPendingData();
      if (ret < 0) call(cb.error, this.handle, [ret, this.customRecvErrorCode]);
    }

    // --- nghttp2's callbacks ---
    onBeginHeaders(id: number, cat: number): number {
      const stream = this.streams.get(id);
      if (!stream) {
        // A Close() deferred during this receive: later HEADERS must not create streams JavaScript never sees.
        if (this.flags & CLOSING) {
          this.lib.x.h2_rst_stream(this.ptr, id, REFUSED_STREAM);
          return ERR.TEMPORAL_CALLBACK_FAILURE;
        }
        if (!this.canAddStream()) {
          if (this.rejectedStreamCount++ > this.fieldsView.getUint32(kSessionMaxRejectedStreams, true)) return ERR.CALLBACK_FAILURE;
          this.lib.x.h2_rst_stream(this.ptr, id, ENHANCE_YOUR_CALM);
          return ERR.TEMPORAL_CALLBACK_FAILURE;
        }
        new Stream(this, id, cat, 0);
        this.rejectedStreamCount = 0;
      } else if (!stream.destroyed) {
        stream.startHeaders(cat);
      }
      return 0;
    }

    onHeader(id: number, name: number, nameLen: number, value: number, valueLen: number, flags: number): number {
      const stream = this.streams.get(id);
      if (!stream) return ERR.TEMPORAL_CALLBACK_FAILURE;
      if (!stream.destroyed && !stream.addHeader(latin1At(this.lib, name, nameLen), latin1At(this.lib, value, valueLen), flags)) {
        // More headers than allowed.
        stream.submitRstStream(ENHANCE_YOUR_CALM);
        return ERR.TEMPORAL_CALLBACK_FAILURE;
      }
      return 0;
    }

    onFrameReceive(type: number, flags: number, id: number, length: number, a: number, b: number, c: number, d: number): number {
      this.stats.frameCount++;
      switch (type) {
        case DATA:
          return this.handleDataFrame(flags, id, length);
        case PUSH_PROMISE:
        case HEADERS:
          this.handleHeadersFrame(type === PUSH_PROMISE ? a : id, flags);
          break;
        case RST_STREAM: {
          // A reset by the peer, as opposed to a natural close with the same code.
          const stream = this.streams.get(id);
          if (stream) stream.flags |= S_PEER_RESET;
          break;
        }
        case SETTINGS:
          this.handleSettingsFrame(flags, a, b >>> 0);
          break;
        case PRIORITY:
          if (this.fields[kSessionPriorityListenerCount] !== 0) call(cb.priority, this.handle, [id, a, b, !!c]);
          break;
        case GOAWAY:
          call(cb.goawayData, this.handle, [a >>> 0, b, d > 0 ? toBuffer(this.lib.take(c >>> 0, d)) : undefined]);
          break;
        case PING:
          this.handlePingFrame(flags, b >>> 0);
          break;
        case ALTSVC:
          if (this.fields[kBitfield] & (1 << kSessionHasAltsvcListeners)) {
            call(cb.altsvc, this.handle, [id, latin1At(this.lib, a >>> 0, b), latin1At(this.lib, c >>> 0, d)]);
          }
          break;
        case ORIGIN: {
          const origins: string[] = [];
          const v = new DataView(this.lib.u8().buffer);
          for (let i = 0; i < a; i++) origins.push(latin1At(this.lib, v.getUint32((b >>> 0) + i * 8, true), v.getUint32((b >>> 0) + i * 8 + 4, true)));
          call(cb.origin, this.handle, [origins]);
          break;
        }
      }
      return 0;
    }

    private handleDataFrame(flags: number, id: number, length: number): number {
      const stream = this.streams.get(id);
      if (stream && !stream.destroyed && flags & FLAG_END_STREAM) {
        stream.emitRead(UV_EOF);
      } else if (length === 0 && this.invalidFrameCount++ > this.maxInvalidFrames) {
        // A flood of empty DATA frames without END_STREAM.
        this.customRecvErrorCode = 'ERR_HTTP2_TOO_MANY_INVALID_FRAMES';
        return 1;
      }
      return 0;
    }

    private handleHeadersFrame(id: number, flags: number): void {
      const stream = this.streams.get(id);
      if (!stream || stream.destroyed) return;
      // [name, value, name, value...] for lib/ to make the headers object of.
      const list: string[] = [];
      const sensitive: string[] = [];
      for (const h of stream.headers) {
        list.push(h.name, h.value);
        if (h.flags & NV_FLAG_NO_INDEX) sensitive.push(h.name);
      }
      stream.headers = [];
      // Still charged while JavaScript can keep the headers alive with the stream.
      stream.retainedHeadersLength += stream.currentHeadersLength;
      stream.currentHeadersLength = 0;
      call(cb.headers, this.handle, [stream.handle, id, stream.headersCategory, flags, list, sensitive]);
    }

    private handleSettingsFrame(flags: number, niv: number, iv: number): void {
      if (!(flags & FLAG_ACK)) {
        this.fields[kBitfield] &= ~(1 << kSessionRemoteSettingsIsUpToDate);
        if (this.remoteCustom.entries.length > 0) {
          const v = new DataView(this.lib.u8().buffer);
          for (let i = 0; i < niv; i++) {
            const id = v.getInt32(iv + i * 8, true);
            if (id < IDX_SETTINGS_COUNT) continue;
            const entry = this.remoteCustom.entries.find((e) => (e[0] & 0xffff) === id);
            if (entry) {
              entry[0] = id;
              entry[1] = v.getUint32(iv + i * 8 + 4, true);
            }
          }
        }
        if (this.fields[kBitfield] & (1 << kSessionHasRemoteSettingsListeners)) call(cb.settings, this.handle, []);
        return;
      }
      const request = this.popSettings();
      if (request) {
        request.done(true);
        return;
      }
      // An unsolicited acknowledgement (nghttp2 does not let one through).
      call(cb.error, this.handle, [ERR.PROTO]);
    }

    private handlePingFrame(flags: number, data: number): void {
      if (flags & FLAG_ACK) {
        const ping = this.popPing();
        // An unsolicited acknowledgement is a connection error here.
        if (!ping) call(cb.error, this.handle, [ERR.PROTO]);
        else ping.done(true, this.lib.take(data, 8));
        return;
      }
      if (this.fields[kBitfield] & (1 << kSessionHasPingListeners)) call(cb.ping, this.handle, [toBuffer(this.lib.take(data, 8))]);
    }

    onInvalidFrame(error: number): number {
      if (this.invalidFrameCount++ > this.maxInvalidFrames) {
        this.customRecvErrorCode = 'ERR_HTTP2_TOO_MANY_INVALID_FRAMES';
        return 1;
      }
      // nghttp2 has sent GOAWAY for these: the error lets the session be destroyed.
      if (error < ERR.FATAL || error === ERR.STREAM_CLOSED || error === ERR.FLOW_CONTROL || error === ERR.PROTO) {
        call(cb.error, this.handle, [error]);
      }
      return 0;
    }

    onFrameNotSent(type: number, id: number, error: number): number {
      if (error === ERR.SESSION_CLOSING || error === ERR.STREAM_CLOSED || error === ERR.STREAM_CLOSING) {
        // DecrefHeaders: what was received for the stream is let go.
        const stream = this.streams.get(id);
        if (stream && !stream.destroyed && stream.headers.length > 0) {
          stream.headers = [];
          this.memory -= stream.currentHeadersLength;
          stream.currentHeadersLength = 0;
        }
        // A GOAWAY that could not be sent leaves nothing to close the session: report it.
        if (type !== GOAWAY) return 0;
      }
      call(cb.frameError, this.handle, [id, type, translateError(error)]);
      return 0;
    }

    /** A GOAWAY went out that nobody here asked for: nghttp2 ended the session (reported after the write). */
    onGoawaySent(): number {
      if (!(this.flags & CLOSING) && !this.destroyed && !this.gracefulCloseInitiated && !this.goawayInitiated) this.internalGoawaySent = true;
      return 0;
    }

    onStreamClose(id: number, code: number): number {
      const stream = this.streams.get(id);
      if (!stream || stream.destroyed) return 0;
      stream.close(code);
      // false: the stream never reached JavaScript; destroy it now.
      const answer = withFrame(stream.frame, () => call(cb.streamClose, stream.handle, [code, !!(stream.flags & S_PEER_RESET)]));
      if (answer === FAILED || answer === false) stream.destroy();
      return 0;
    }

    onDataChunk(id: number, data: number, len: number): number {
      const stream = this.streams.get(id);
      if (!stream || stream.destroyed) return 0;
      stream.stats.receivedBytes += len;
      // The payload lies in the read being received: JavaScript gets a view of the copy it came from.
      const offset = data - this.recvPtr;
      if (this.recvBuf && this.recvPtr && offset >= 0 && offset + len <= this.recvBuf.length) {
        stream.emitRead(len, this.recvBuf.buffer as ArrayBuffer, offset);
      } else {
        stream.emitRead(len, this.lib.take(data, len).buffer as ArrayBuffer, 0);
      }
      // JavaScript may have destroyed the stream in onread.
      if (stream.destroyed) return 0;
      if (stream.reading) {
        this.lib.x.h2_consume_stream(this.ptr, id, len);
      } else {
        // Consumed when the stream reads again; charged meanwhile, overhead included, so that tiny frames add up.
        stream.inboundConsumedWhilePaused += len;
        const memory = len + DATA_CHUNK_OVERHEAD;
        stream.inboundPausedMemory += memory;
        this.inboundQueuedDataMemory += memory;
        this.memory += memory;
      }
      if (this.outgoingLength > 4096 || stream.availableOutbound > 4096) this.sendPendingData();
      return 0;
    }

    /** The peer is not speaking HTTP/2: the only way nghttp2 tells (SETTINGS expected). */
    onError(error: number): number {
      if (error === ERR.SETTINGS_EXPECTED) call(cb.error, this.handle, [ERR.PROTO]);
      return 0;
    }

    /** Http2Stream::Provider::Stream::OnRead: how much DATA the stream has for a frame of up to `length`. */
    onRead(id: number, length: number, flagsPtr: number): number {
      const stream = this.streams.get(id);
      if (!stream) return 0;
      if (stream.stats.firstByteSent === 0) stream.stats.firstByteSent = hrtime();
      let flags = 0;
      let amount = 0;
      // Empty writes are done here: write('', cb) is a way to learn when the stream takes data.
      while (stream.queue.length > 0 && stream.queue[0].data.length === 0) {
        const w = stream.queue.shift()!;
        if (w.req) this.writeDone(w.req, stream, 0);
      }
      if (stream.queue.length > 0) {
        amount = Math.min(stream.availableOutbound, length);
        if (amount > 0) {
          flags |= DATA_FLAG_NO_COPY;
          stream.takeOutbound(amount);
        }
      }
      if (amount === 0 && stream.writable) {
        stream.onWantsWrite?.(length);
        // Something came in meanwhile: start over.
        if (stream.availableOutbound > 0 || !stream.writable) return this.onRead(id, length, flagsPtr);
        return ERR.DEFERRED;
      }
      if (stream.availableOutbound === 0 && !stream.writable) {
        flags |= DATA_FLAG_EOF;
        if (stream.flags & S_TRAILERS) {
          flags |= DATA_FLAG_NO_END_STREAM;
          stream.onTrailers();
        }
      }
      stream.stats.sentBytes += amount;
      const v = new DataView(this.lib.u8().buffer);
      v.setUint32(flagsPtr, v.getUint32(flagsPtr, true) | flags, true);
      return amount;
    }

    /** Http2Session::OnSendData: a DATA frame's header from nghttp2, its payload from the stream's queue. */
    onSendData(id: number, framehd: number, length: number, padlen: number): number {
      const stream = this.streams.get(id);
      if (!stream) return 0;
      this.copyOutgoing(this.lib.take(framehd, 9));
      if (padlen > 0) this.copyOutgoing(Uint8Array.of(padlen - 1));
      while (length > 0) {
        const w = stream.queue[0];
        if (w.data.length <= length) {
          length -= w.data.length;
          this.pushOutgoing(w);
          stream.queue.shift();
          continue;
        }
        // A part of the first write; the request completes with its last part.
        this.pushOutgoing({ req: null, data: w.data.subarray(0, length), stream });
        w.data = w.data.subarray(length);
        break;
      }
      if (padlen > 0) this.pushOutgoing({ req: null, data: new Uint8Array(padlen - 1), stream: null });
      return 0;
    }

    // --- sending ---
    private pushOutgoing(w: OutgoingWrite): void {
      this.outgoingLength += w.data.length;
      this.outgoing.push(w);
    }

    private copyOutgoing(data: Uint8Array): void {
      this.outgoingStorage += data.length;
      this.pushOutgoing({ req: null, data, stream: null });
    }

    /** What nghttp2 has to send, to the socket; non-zero when a send is already going on. */
    sendPendingData(): number {
      if (this.destroyed) return 0;
      this.flags &= ~WRITE_SCHEDULED;
      if (this.flags & SENDING) return 1;
      this.flags |= SENDING;
      const l = this.lib;
      for (;;) {
        const n = l.x.h2_send(this.ptr, this.outPtr);
        if (n <= 0) break;
        this.copyOutgoing(l.take(new DataView(l.u8().buffer).getUint32(this.outPtr, true), n));
      }
      const socket = this.socket;
      if (!socket) {
        this.clearOutgoing(ECANCELED);
        return 0;
      }
      if (this.outgoing.length === 0) {
        this.clearOutgoing(0);
        this.maybeNotifyGracefulCloseComplete();
        return 0;
      }
      for (const w of this.outgoing) this.stats.dataSent += w.data.length;
      this.chunksSentSinceLastWrite++;
      this.flags |= WRITE_IN_PROGRESS;
      const r =
        this.outgoing.length === 1
          ? socket.writeBuffer(null, this.outgoing[0].data)
          : socket.writev(null, this.outgoing.map((w) => w.data), true);
      if (typeof r === 'number') {
        this.flags &= ~WRITE_IN_PROGRESS;
        this.clearOutgoing(r);
        this.maybeNotifyGracefulCloseComplete();
      } else {
        r.oncomplete = (status: number) => this.onStreamAfterWrite(status);
      }
      this.maybeStopReading();
      // nghttp2 ended the session on its own while sending, or abandoned open streams: an error.
      if (this.internalGoawaySent || this.hasStreamsAbandoned()) {
        this.internalGoawaySent = false;
        if (!(this.flags & CLOSING) && !this.destroyed) call(cb.error, this.handle, [ERR.PROTO]);
      }
      return 0;
    }

    private onStreamAfterWrite(status: number): void {
      this.maybeNotifyGracefulCloseComplete();
      this.flags &= ~WRITE_IN_PROGRESS;
      this.clearOutgoing(status);
      if (this.flags & READING_STOPPED && !(this.flags & WRITE_IN_PROGRESS) && this.want() & 1) {
        this.flags &= ~READING_STOPPED;
        this.socket?.readStart();
      }
      if (this.destroyed) {
        call(this.handle.ondone, this.handle, []);
        if (this.socket) {
          // Reads again, to see the other end finish.
          this.flags &= ~READING_STOPPED;
          this.socket.readStart();
        }
        return;
      }
      if (!(this.flags & WRITE_SCHEDULED)) this.maybeScheduleWrite();
    }

    /** The writes on the socket are done: their requests complete, then pending RST_STREAMs go out. */
    private clearOutgoing(status: number): void {
      void status; // Node too reports success to the requests (a TODO there).
      this.flags &= ~SENDING;
      if (this.outgoing.length > 0) {
        this.outgoingStorage = 0;
        this.outgoingLength = 0;
        const done = this.outgoing;
        this.outgoing = [];
        for (const w of done) if (w.req && w.stream) this.writeDone(w.req, w.stream, 0);
      }
      if (this.pendingRst.length > 0) {
        const ids = this.pendingRst;
        this.pendingRst = [];
        this.sendPendingData();
        for (const id of ids) this.streams.get(id)?.flushRstStream();
      }
    }

    // --- closing ---
    close(code: number, socketClosed: boolean): void {
      if (this.flags & CLOSING) return;
      this.flags |= CLOSING;
      // Not from inside nghttp2's receive: ConsumeHTTP2Data finishes it.
      if (this.flags & RECEIVING) {
        this.flags |= CLOSE_PENDING;
        this.pendingCloseCode = code;
        this.pendingCloseSocketClosed = socketClosed;
        return;
      }
      this.finishClose(code, socketClosed);
    }

    private maybeFinishPendingClose(): void {
      if (!(this.flags & CLOSE_PENDING) || this.destroyed) return;
      this.flags &= ~CLOSE_PENDING;
      this.finishClose(this.pendingCloseCode, this.pendingCloseSocketClosed);
    }

    private finishClose(code: number, socketClosed: boolean): void {
      const socket = this.socket;
      if (socket) {
        this.flags |= READING_STOPPED;
        socket.readStop();
      }
      if (!socketClosed) {
        // A closing GOAWAY, best effort.
        if (this.ptr) this.lib.x.h2_terminate(this.ptr, code);
        this.sendPendingData();
      } else if (socket) {
        // The socket's own listener gets what comes later.
        socket.onread = this.previousOnread;
        this.socket = null;
      }
      this.flags |= CLOSED;
      if (!(this.flags & WRITE_IN_PROGRESS) || !this.socket) {
        call(this.handle.ondone, this.handle, []);
        if (this.socket) {
          this.flags &= ~READING_STOPPED;
          this.socket.readStart();
        }
      }
      for (const ping of this.pings.splice(0)) {
        ping.session = null;
        immediate(() => ping.done(false));
      }
      const st = this.stats;
      st.end = hrtime();
      emitStatistics('Http2Session', st.start, {
        bytesWritten: st.dataSent,
        bytesRead: st.dataReceived,
        framesReceived: st.frameCount,
        framesSent: this.ptr ? this.lib.x.h2_frames_sent(this.ptr) : 0,
        maxConcurrentStreams: st.maxConcurrentStreams,
        pingRTT: st.pingRtt,
        streamAverageDuration: st.streamAverageDuration,
        streamCount: st.streamCount,
        type: this.type === 0 ? 'server' : 'client',
      });
      // nghttp2's session goes once no call into it can be on the stack.
      immediate(() => this.free());
    }

    private free(): void {
      if (!this.ptr) return;
      this.lib.x.h2_free(this.ptr);
      this.lib.free(this.outPtr);
      this.ptr = 0;
      sessions.delete(this.sid);
    }

    // --- pings and settings ---
    private popPing(): Ping | null {
      const ping = this.pings.shift() ?? null;
      if (ping) this.memory -= PING_SIZE;
      return ping;
    }

    addPing(payload: Uint8Array | null, callback: unknown): boolean {
      const ping = new Ping(this, callback);
      if (this.pings.length === this.maxOutstandingPings) {
        ping.done(false);
        return false;
      }
      this.memory += PING_SIZE;
      ping.send(payload);
      this.pings.push(ping);
      return true;
    }

    private popSettings(): SettingsRequest | null {
      const request = this.settingsRequests.shift() ?? null;
      if (request) this.memory -= SETTINGS_SIZE;
      return request;
    }

    addSettings(callback: unknown): boolean {
      const request = new SettingsRequest(this, callback);
      if (this.settingsRequests.length === this.maxOutstandingSettings) {
        request.done(false);
        return false;
      }
      this.memory += SETTINGS_SIZE;
      request.send();
      this.settingsRequests.push(request);
      return true;
    }

    updateLocalCustomSettings(entries: [number, number][]): void {
      const local = this.localCustom.entries;
      for (const [id, value] of entries) {
        if (id < IDX_SETTINGS_COUNT) continue;
        const e = local.find((x) => x[0] === id);
        if (e) e[1] = value;
        else if (local.length < MAX_ADDITIONAL_SETTINGS) local.push([id, value]);
      }
    }

    /** Http2Settings::Update: the settings in effect into the settings buffer. */
    refreshSettings(local: boolean): void {
      for (const [idx, id] of SETTINGS_ORDER) settingsBuffer[idx] = this.setting(local, id);
      let count = 0;
      for (const [id, value] of (local ? this.localCustom : this.remoteCustom).entries.slice(0, MAX_ADDITIONAL_SETTINGS)) {
        // Remote ones not received yet have bit 16 set.
        if (id & ~0xffff) continue;
        const key = id & 0xffff;
        let j = 0;
        for (; j < count; j++) {
          if ((settingsBuffer[IDX_SETTINGS_COUNT + 2 + j * 2] & 0xffff) === key) {
            settingsBuffer[IDX_SETTINGS_COUNT + 3 + j * 2] = value;
            break;
          }
        }
        if (j === count && count < MAX_ADDITIONAL_SETTINGS) {
          settingsBuffer[IDX_SETTINGS_COUNT + 2 + count * 2] = key;
          settingsBuffer[IDX_SETTINGS_COUNT + 3 + count * 2] = value;
          count++;
        }
      }
      settingsBuffer[IDX_SETTINGS_COUNT + 1] = count;
    }

    // --- requests from JavaScript ---
    request(list: unknown, options: number, parent: number, weight: number, exclusive: boolean): Stream | number {
      if (!this.ptr) return ERR.STREAM_ID_NOT_AVAILABLE;
      return this.scope(() => {
        const [hdrs, count] = headerBytes(list);
        const data = options & STREAM_OPTION_EMPTY_PAYLOAD ? 0 : 1;
        const r = withBytes(this.lib, hdrs, (p, n) => this.lib.x.h2_request(this.ptr, parent | 0, weight | 0, exclusive ? 1 : 0, p, n, count, data));
        return r > 0 ? new Stream(this, r, HCAT_HEADERS, options) : r;
      });
    }

    goaway(code: number, lastStreamID: number, data: Uint8Array | null): void {
      if (this.destroyed) return;
      this.goawayInitiated = true;
      this.scope(() => {
        const last = lastStreamID <= 0 ? this.lib.x.h2_last_proc_stream_id(this.ptr) : lastStreamID;
        withBytes(this.lib, data ?? new Uint8Array(0), (p, n) => this.lib.x.h2_goaway(this.ptr, last, code, p, n));
      });
    }

    updateChunksSent(): number {
      this.handle.chunksSentSinceLastWrite = this.chunksSentSinceLastWrite;
      return this.chunksSentSinceLastWrite;
    }
  }

  function translateError(error: number): number {
    switch (error) {
      case ERR.STREAM_CLOSED:
        return STREAM_CLOSED;
      case ERR.HEADER_COMP:
        return COMPRESSION_ERROR;
      case ERR.FRAME_SIZE_ERROR:
        return FRAME_SIZE_ERROR;
      case ERR.FLOW_CONTROL:
        return FLOW_CONTROL_ERROR;
      case ERR.REFUSED_STREAM:
        return REFUSED_STREAM;
      case ERR.PROTO:
      case ERR.HTTP_HEADER:
      case ERR.HTTP_MESSAGING:
        return PROTOCOL_ERROR;
      default:
        return INTERNAL_ERROR;
    }
  }

  // --- the objects lib/ sees ------------------------------------------------------------------------
  const cores = new WeakMap<object, Session | Stream>();
  const sessionOf = (h: object): Session => cores.get(h) as Session;
  const streamOf = (h: object): Stream => cores.get(h) as Stream;

  class Http2Session {
    [key: string | symbol]: any;
    constructor(type: number) {
      const core = new Session(type, this);
      cores.set(this, core);
      this.fields = core.fields;
    }
    getAsyncId(): number {
      return -1;
    }
    getProviderType(): number {
      return PROVIDER.HTTP2SESSION;
    }
    consume(handle: AnyObject): void {
      sessionOf(this).consume(handle);
    }
    /** Bytes the socket had read before the session took it over. */
    receive(data: ArrayBufferView): void {
      const s = sessionOf(this);
      api(() => s.onStreamRead(data.byteLength, bytes(data).slice()));
    }
    destroy(code: number, socketClosed: boolean): void {
      const s = sessionOf(this);
      api(() => s.close(code >>> 0, socketClosed === true));
    }
    goaway(code: number, lastStreamID: number, opaqueData?: ArrayBufferView): void {
      const s = sessionOf(this);
      api(() => s.goaway(code >>> 0, lastStreamID | 0, ArrayBuffer.isView(opaqueData) ? bytes(opaqueData) : null));
    }
    hasPendingData(): boolean {
      return sessionOf(this).hasPendingData();
    }
    settings(callback: unknown): boolean {
      const s = sessionOf(this);
      return api(() => s.addSettings(callback));
    }
    request(headers: unknown, options: number, parent: number, weight: number, exclusive: boolean): AnyObject | number {
      const s = sessionOf(this);
      const r = api(() => s.request(headers, options | 0, parent, weight, exclusive === true));
      return typeof r === 'number' ? r : r.handle;
    }
    setNextStreamID(id: number): boolean {
      const s = sessionOf(this);
      return s.ptr ? s.lib.x.h2_set_next_stream_id(s.ptr, id | 0) >= 0 : false;
    }
    setLocalWindowSize(size: number): number {
      const s = sessionOf(this);
      return s.ptr ? s.lib.x.h2_set_local_window_size(s.ptr, size | 0) : 0;
    }
    updateChunksSent(): number {
      return sessionOf(this).updateChunksSent();
    }
    refreshState(): void {
      const s = sessionOf(this);
      if (!s.ptr) return;
      const out = s.lib.run([], 9 * 8, (_, p) => (s.lib.x.h2_state(s.ptr, p), 9 * 8)) as Uint8Array;
      sessionState.set(new Float64Array(out.buffer, out.byteOffset, 9));
    }
    localSettings(): void {
      sessionOf(this).refreshSettings(true);
    }
    remoteSettings(): void {
      sessionOf(this).refreshSettings(false);
    }
    ping(payload: ArrayBufferView | undefined, callback: unknown): boolean {
      const s = sessionOf(this);
      return api(() => s.addPing(ArrayBuffer.isView(payload) ? bytes(payload).slice(0, 8) : null, callback));
    }
    altsvc(id: number, origin: unknown, value: unknown): void {
      const s = sessionOf(this);
      const o = encodeString(String(origin), 4);
      const v = encodeString(String(value), 4);
      if (!s.ptr) return;
      api(() =>
        s.scope(() => withBytes(s.lib, o, (op, on) => withBytes(s.lib, v, (vp, vn) => s.lib.x.h2_altsvc(s.ptr, id | 0, op, on, vp, vn)))),
      );
    }
    origin(origins: unknown, count: number): void {
      const s = sessionOf(this);
      const list = encodeString(String(origins), 4);
      if (!s.ptr) return;
      api(() => s.scope(() => withBytes(s.lib, list, (p, n) => s.lib.x.h2_origin(s.ptr, p, n, count >>> 0))));
    }
    setGracefulClose(): void {
      sessionOf(this).gracefulCloseInitiated = true;
    }
  }

  class Http2Stream {
    [key: string | symbol]: any;
    readonly isStreamBase = true;
    onread: unknown = null;
    constructor(core: Stream) {
      cores.set(this, core);
    }
    get fd(): number {
      return -1;
    }
    get bytesRead(): number {
      return streamOf(this).bytesRead;
    }
    get bytesWritten(): number {
      return streamOf(this).bytesWritten;
    }
    getAsyncId(): number {
      return -1;
    }
    getProviderType(): number {
      return PROVIDER.HTTP2STREAM;
    }
    id(): number {
      return streamOf(this).id;
    }
    destroy(): void {
      const s = streamOf(this);
      api(() => s.destroy());
    }
    priority(parent: number, weight: number, exclusive: boolean, silent: boolean): void {
      const s = streamOf(this);
      api(() => s.submitPriority(parent, weight, exclusive === true, silent === true));
    }
    pushPromise(headers: unknown, options: number): AnyObject | number {
      const s = streamOf(this);
      const r = api(() => s.submitPushPromise(headers, options | 0));
      return typeof r === 'number' ? r : r.handle;
    }
    info(headers: unknown): number {
      const s = streamOf(this);
      return api(() => s.submitInfo(headers));
    }
    trailers(headers: unknown): number {
      const s = streamOf(this);
      return api(() => s.submitTrailers(headers));
    }
    respond(headers: unknown, options: number): number {
      const s = streamOf(this);
      return api(() => s.submitResponse(headers, options | 0));
    }
    rstStream(code: number): void {
      const s = streamOf(this);
      if (!s.destroyed) api(() => s.submitRstStream(code >>> 0));
    }
    refreshState(): void {
      const s = streamOf(this);
      const session = s.session;
      const out = session.ptr ? (session.lib.run([], 6 * 8, (_, p) => (session.lib.x.h2_stream_state(session.ptr, s.id, p) ? 6 * 8 : 0)) as Uint8Array) : null;
      if (out && out.length === 6 * 8) {
        streamState.set(new Float64Array(out.buffer, out.byteOffset, 6));
      } else {
        streamState.fill(0);
        streamState[0] = STREAM_STATE_IDLE;
      }
    }

    // StreamBase
    readStart(): number {
      const s = streamOf(this);
      return s.destroyed ? 0 : api(() => s.readStart());
    }
    readStop(): number {
      const s = streamOf(this);
      return s.destroyed ? 0 : s.readStop();
    }
    shutdown(): number {
      const s = streamOf(this);
      return api(() => s.doShutdown());
    }
    useUserBuffer(): void {}
    private write(parts: Uint8Array[]): number | AnyObject {
      const s = streamOf(this);
      const total = parts.reduce((n, p) => n + p.length, 0);
      s.bytesWritten += total;
      const req = new WriteWrap();
      const err = api(() => s.doWrite(req, parts));
      state[kBytesWritten] = total;
      state[kLastWriteWasAsync] = err === 0 ? 1 : 0;
      state[kLastWriteErr] = err;
      return err === 0 ? req : err;
    }
    writeBuffer(_req: unknown, buf: ArrayBufferView): number | AnyObject {
      return this.write([bytes(buf)]);
    }
    writev(_req: unknown, chunks: unknown[], allBuffers: boolean): number | AnyObject {
      const parts: Uint8Array[] = [];
      if (allBuffers) {
        for (const c of chunks) parts.push(bytes(c as ArrayBufferView));
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const c = chunks[i];
          parts.push(typeof c === 'string' ? encodeString(c, encodingNumber(chunks[i + 1])) : bytes(c as ArrayBufferView));
        }
      }
      return this.write(parts);
    }
    writeUtf8String(_req: unknown, s: string): number | AnyObject {
      return this.write([encodeString(s, 1)]);
    }
    writeAsciiString(_req: unknown, s: string): number | AnyObject {
      return this.write([encodeString(s, 4)]);
    }
    writeLatin1String(_req: unknown, s: string): number | AnyObject {
      return this.write([encodeString(s, 4)]);
    }
    writeUcs2String(_req: unknown, s: string): number | AnyObject {
      return this.write([encodeString(s, 3)]);
    }
  }
  // The class names lib/ and programs may see (the build minifies names).
  Object.defineProperty(Http2Session, 'name', { value: 'Http2Session' });
  Object.defineProperty(Http2Stream, 'name', { value: 'Http2Stream' });

  /**
   * stream_pipe's StreamPipe, for what lib/ pipes in C++: a file (fs's
   * FileHandle with an offset and length) into an Http2Stream
   * (respondWithFD, respondWithFile). As in stream_pipe.cc the sink asks for
   * data (EmitWantsWrite) when nghttp2 wants a DATA frame; each read is done
   * in a native immediate (Node's FileHandle reads in the thread pool), and
   * the next waits until the sink asks again. A pipe or socket is read once
   * the loop sees it readable (through a duplicate, as fs.read does).
   */
  class StreamPipe {
    [key: string | symbol]: any;
    #sink: Stream;
    #closed = true;
    #reading = false;
    #eof = false;
    #pending = 0;
    #wanted = 65536;
    #position: number;
    #remaining: number;
    /** For a descriptor that is not a file: a duplicate the loop watches, -1 otherwise. */
    #watch = -1;
    #armed = false;
    constructor(source: AnyObject, sink: AnyObject) {
      const core = cores.get(sink);
      if (!(core instanceof Stream) || typeof source?.fd !== 'number') throw new TypeError('StreamPipe: only a FileHandle into an Http2Stream is supported');
      this.#sink = core;
      this.#position = source.offset ?? -1;
      this.#remaining = source.length ?? -1;
      this.source = source;
      this.sink = sink;
      source.pipeTarget = this;
      sink.pipeSource = this;
      core.onWantsWrite = (size) => this.#wantsWrite(size);
      const st = rt.sys.call(K.fstat, source.fd) as { mode: number } | number;
      if (typeof st === 'object' && (st.mode & A.S_IFMT) !== A.S_IFREG) this.#watch = rt.sys.n(K.dup, source.fd);
    }
    start(): void {
      this.#closed = false;
      this.#wantsWrite(65536);
    }
    unpipe(): void {
      if (this.#closed) return;
      this.#closed = true;
      this.#reading = false;
      if (this.#pending === 0) this.#sink.onWantsWrite = null;
      if (this.#watch >= 0) {
        this.#disarm();
        rt.sys.call(K.close, this.#watch);
        this.#watch = -1;
      }
      immediate(() => {
        if (call(this.onunpipe, this, []) === FAILED && typeof this.onunpipe === 'function') return;
        if (!this.source || !this.sink) return;
        this.source.pipeTarget = null;
        this.sink.pipeSource = null;
        this.source = this.sink = null;
      });
    }
    isClosed(): boolean {
      return this.#closed;
    }
    pendingWrites(): number {
      return this.#pending;
    }
    getAsyncId(): number {
      return -1;
    }
    #wantsWrite(size: number): void {
      this.#wanted = size;
      if (this.#reading || this.#closed) return;
      this.#reading = true;
      if (this.#watch < 0) {
        immediate(() => this.#read());
        return;
      }
      this.#armed = true;
      rt.loop.ref();
      rt.loop.watch(this.#watch, A.EPOLLIN, () => {
        this.#disarm();
        depth++;
        try {
          this.#read();
        } finally {
          depth--;
        }
      });
    }
    #disarm(): void {
      if (!this.#armed) return;
      this.#armed = false;
      rt.loop.watch(this.#watch, 0, () => {});
      rt.loop.unref();
    }
    #read(): void {
      if (!this.#reading || this.#closed) return;
      const n = Math.min(this.#wanted, 65536, this.#remaining < 0 ? Infinity : this.#remaining);
      const fd = this.source.fd;
      const r = n === 0 ? new Uint8Array(0) : this.#position < 0 ? rt.sys.call(K.read, fd, n) : rt.sys.call(K.pread, fd, n, this.#position);
      if (typeof r === 'number') return this.#end(r);
      const data = r as Uint8Array;
      if (data.length === 0) return this.#end(UV_EOF);
      if (this.#position >= 0) this.#position += data.length;
      if (this.#remaining >= 0) this.#remaining -= data.length;
      // ProcessData: one write to the sink at a time; the next read when it asks again.
      const req = new WriteWrap();
      req.oncomplete = (status: number) => this.#afterWrite(status);
      this.#pending++;
      const err = this.#sink.doWrite(req, [data]);
      this.#reading = false;
      if (err !== 0) this.#afterWrite(err);
    }
    /** The file ended or failed: its own listener (lib/'s onread) hears it; the sink ends after its writes. */
    #end(nread: number): void {
      this.#eof = true;
      this.#reading = false;
      const source = this.source;
      call(
        function () {
          state[kReadBytesOrError] = nread;
          return typeof source.onread === 'function' ? source.onread(undefined) : undefined;
        },
        source,
        [],
      );
      if (this.#pending === 0) {
        this.#sink.doShutdown();
        this.unpipe();
      }
    }
    #afterWrite(status: number): void {
      this.#pending--;
      if (this.#closed) {
        if (this.#pending === 0) this.#sink.onWantsWrite = null;
        return;
      }
      if (this.#eof) {
        this.#sink.doShutdown();
        this.unpipe();
        return;
      }
      if (status !== 0) this.unpipe();
    }
  }
  Object.defineProperty(StreamPipe, 'name', { value: 'StreamPipe' });

  const constants: AnyObject = { ...NODE_HTTP2_CONSTANTS };
  for (const [name, value] of Object.entries(HIDDEN_CONSTANTS)) Object.defineProperty(constants, name, { value, enumerable: false });

  const binding: Binding = {
    sessionState,
    streamState,
    settingsBuffer,
    optionsBuffer,
    streamStats,
    sessionStats,
    kBitfield,
    kSessionPriorityListenerCount,
    kSessionFrameErrorListenerCount,
    kSessionMaxInvalidFrames,
    kSessionMaxRejectedStreams,
    kSessionUint8FieldCount,
    kSessionHasRemoteSettingsListeners,
    kSessionRemoteSettingsIsUpToDate,
    kSessionHasPingListeners,
    kSessionHasAltsvcListeners,
    nghttp2ErrorString: (code: number) => (haveNative() ? h2().cstr(h2().x.h2_strerror(code | 0)) : 'Unknown error code'),
    refreshDefaultSettings() {
      let flags = 0;
      for (const [idx, , initial] of SETTINGS_ORDER) {
        settingsBuffer[idx] = initial;
        flags |= 1 << idx;
      }
      settingsBuffer[IDX_SETTINGS_COUNT] = flags;
      settingsBuffer[IDX_SETTINGS_COUNT + 1] = 0;
    },
    /** A SETTINGS payload of what lib/ put in the settings buffer (Http2-Settings headers, getPackedSettings()). */
    packSettings() {
      const l = h2();
      const entries = settingsFromBuffer();
      const out = l.run([settingsEntries(entries)], entries.length * 6, (p, o) => l.x.h2_pack_settings(o, entries.length * 6, p[0], entries.length));
      return typeof out === 'number' ? undefined : toBuffer(out);
    },
    setCallbackFunctions(...fns: ((...args: any[]) => unknown)[]) {
      const names = ['error', 'priority', 'settings', 'ping', 'headers', 'frameError', 'goawayData', 'altsvc', 'origin', 'streamTrailers', 'streamClose'];
      names.forEach((name, i) => (cb[name] = fns[i]));
    },
    Http2Session,
    Http2Stream,
    nameForErrorCode: ERROR_CODES,
    constants,
  };
  return { http2: binding, streamPipe: { StreamPipe } };
}
