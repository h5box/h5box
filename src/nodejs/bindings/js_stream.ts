// The js_stream binding (src/js_stream.cc): wraps a JavaScript Duplex stream
// (via lib/internal/js_stream_socket.js) as a StreamBase handle so TLSWrap,
// Http2Session and HTTPParser can run over arbitrary JS streams (e.g.
// duplexPair, CONNECT tunnels, HTTP/2 proxies).
//
// Loaded lazily (lazy.ts): zero cost for processes that never use JSStream.

import type { AnyObject, Binding } from '../runtime.ts';
import { UV_EOF } from '../uv.ts';
import { encodeString, encodingNumber } from './buffer.ts';
import { PROVIDER } from './core.ts';
import { HandleWrap, WriteWrap, type StreamContext } from './stream.ts';

const ECANCELED = -125;

// streamBaseState fields (stream.ts).
const kReadBytesOrError = 0;
const kArrayBufferOffset = 1;
const kBytesWritten = 2;
const kLastWriteWasAsync = 3;
const kLastWriteErr = 4;

interface QueuedWrite {
  req: AnyObject;
  bufs: Uint8Array[];
  bytes: number;
}

export function createJsStreamBinding(ctx: StreamContext): Binding {
  const { rt, state } = ctx;
  let BufferCtor: AnyObject | null = null;
  const toBuffer = (u: Uint8Array): Uint8Array => (BufferCtor ??= rt.require('buffer').Buffer).from(u.buffer, u.byteOffset, u.byteLength);

  class JSStream extends HandleWrap {
    readonly isStreamBase = true;
    fd = -1;
    bytesRead = 0;
    bytesWritten = 0;
    onread: ((ab?: ArrayBuffer) => unknown) | null = null;
    onreadstart: (() => number) | null = null;
    onreadstop: (() => number) | null = null;
    onwrite: ((req: AnyObject, bufs: Uint8Array[]) => number) | null = null;
    onshutdown: ((req: AnyObject) => number) | null = null;
    isClosing: (() => boolean) | null = null;

    private userBuffer: Uint8Array | null = null;
    private eofEmitted = false;
    private activeWrite: QueuedWrite | null = null;
    private writeQueue: QueuedWrite[] = [];
    private pendingShutdown: AnyObject | null = null;
    private queuedBytes = 0;

    constructor() {
      // JSStream is an AsyncWrap, not an active OS handle that keeps the loop alive on its own.
      super(rt, PROVIDER.JSSTREAM, false);
    }

    get writeQueueSize(): number {
      return this.queuedBytes;
    }

    isAlive(): boolean {
      return !(this.isClosing?.() ?? this.closed);
    }

    useUserBuffer(buf: Uint8Array): void {
      this.userBuffer = buf;
    }

    readStart(): number {
      return this.onreadstart ? this.onreadstart() : 0;
    }

    readStop(): number {
      return this.onreadstop ? this.onreadstop() : 0;
    }

    /** Called by JSStreamSocket when the wrapped JS stream emits 'data'. */
    readBuffer(buf: Uint8Array): void {
      const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (view.length === 0) return;
      if (this.userBuffer) {
        let off = 0;
        while (off < view.length) {
          const ub: Uint8Array | null = this.userBuffer;
          if (!ub) {
            const rest = view.subarray(off);
            this.bytesRead += rest.length;
            state[kReadBytesOrError] = rest.length;
            state[kArrayBufferOffset] = rest.byteOffset;
            const next: unknown = this.onread?.call(this, rest.buffer as ArrayBuffer);
            if (ArrayBuffer.isView(next)) this.userBuffer = new Uint8Array(next.buffer, next.byteOffset, next.byteLength);
            break;
          }
          const n = Math.min(ub.length, view.length - off);
          ub.set(view.subarray(off, off + n));
          off += n;
          this.bytesRead += n;
          state[kReadBytesOrError] = n;
          state[kArrayBufferOffset] = ub.byteOffset;
          const next: unknown = this.onread?.call(this, ub.buffer as ArrayBuffer);
          if (ArrayBuffer.isView(next)) this.userBuffer = new Uint8Array(next.buffer, next.byteOffset, next.byteLength);
        }
        return;
      }
      this.bytesRead += view.length;
      state[kReadBytesOrError] = view.length;
      state[kArrayBufferOffset] = view.byteOffset;
      const next = this.onread?.call(this, view.buffer as ArrayBuffer);
      if (ArrayBuffer.isView(next)) this.userBuffer = new Uint8Array(next.buffer, next.byteOffset, next.byteLength);
    }

    /** Called by JSStreamSocket when the wrapped JS stream emits 'end'. */
    emitEOF(): void {
      if (this.eofEmitted) return;
      this.eofEmitted = true;
      state[kReadBytesOrError] = UV_EOF;
      state[kArrayBufferOffset] = 0;
      this.onread?.call(this, undefined);
    }

    private dispatchWrite(entry: QueuedWrite): number {
      this.activeWrite = entry;
      try {
        const err = this.onwrite ? this.onwrite(entry.req, entry.bufs) : -9;
        if (err < 0) {
          if (this.activeWrite === entry) {
            this.activeWrite = null;
            this.queuedBytes -= entry.bytes;
          }
          return err;
        }
        return 0;
      } catch (e) {
        if (this.activeWrite === entry) {
          this.activeWrite = null;
          this.queuedBytes -= entry.bytes;
        }
        throw e;
      }
    }

    private doWrite(callerReq: unknown, bufs: Uint8Array[]): number | AnyObject {
      let total = 0;
      for (let i = 0; i < bufs.length; i++) total += bufs[i].byteLength;
      if (bufs.length === 0) bufs = [toBuffer(new Uint8Array(0))];
      const reqObj = callerReq !== null && typeof callerReq === 'object' ? (callerReq as AnyObject) : null;
      const req: AnyObject = reqObj ?? new WriteWrap();
      state[kBytesWritten] = total;
      state[kLastWriteErr] = 0;
      state[kLastWriteWasAsync] = 1;
      this.bytesWritten += total;
      this.queuedBytes += total;
      const entry: QueuedWrite = { req, bufs, bytes: total };
      if (this.activeWrite === null) {
        const err = this.dispatchWrite(entry);
        if (err < 0) {
          state[kLastWriteWasAsync] = 0;
          return err;
        }
      } else {
        this.writeQueue.push(entry);
      }
      return reqObj ? 0 : req;
    }

    /** Called by JSStreamSocket.finishWrite(handle, errCode). */
    finishWrite(req: AnyObject, status: number): void {
      const cur = this.activeWrite;
      if (cur && cur.req === req) {
        this.activeWrite = null;
        this.queuedBytes -= cur.bytes;
      }
      if (typeof req.oncomplete === 'function') req.oncomplete(status, this, req);
      else req.writeStatus = status;

      if (status === ECANCELED) {
        // Closing: cancel any remaining queued writes and deferred shutdown.
        const rest = this.writeQueue.splice(0);
        for (let i = 0; i < rest.length; i++) {
          this.queuedBytes -= rest[i].bytes;
          const r = rest[i].req;
          if (typeof r.oncomplete === 'function') r.oncomplete(ECANCELED, this, r);
          else r.writeStatus = ECANCELED;
        }
        if (this.pendingShutdown) {
          const sreq = this.pendingShutdown;
          this.pendingShutdown = null;
          if (typeof sreq.oncomplete === 'function') sreq.oncomplete(ECANCELED, this, sreq);
        }
        return;
      }

      while (this.activeWrite === null && this.writeQueue.length > 0) {
        const next = this.writeQueue.shift()!;
        const err = this.dispatchWrite(next);
        if (err < 0) {
          if (typeof next.req.oncomplete === 'function') next.req.oncomplete(err, this, next.req);
          else next.req.writeStatus = err;
        }
      }
      if (this.activeWrite === null && this.pendingShutdown) {
        const sreq = this.pendingShutdown;
        this.pendingShutdown = null;
        const err = this.onshutdown ? this.onshutdown(sreq) : 0;
        if (err < 0 && typeof sreq.oncomplete === 'function') sreq.oncomplete(err, this, sreq);
      }
    }

    writeBuffer(req: unknown, buf: Uint8Array): number | AnyObject {
      return this.doWrite(req, [toBuffer(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice())]);
    }

    writev(req: unknown, chunks: unknown[], allBuffers: boolean): number | AnyObject {
      const bufs: Uint8Array[] = [];
      if (allBuffers) {
        for (const c of chunks as Uint8Array[]) {
          bufs.push(toBuffer(new Uint8Array(c.buffer, c.byteOffset, c.byteLength).slice()));
        }
      } else {
        for (let i = 0; i < chunks.length; i += 2) {
          const c = chunks[i];
          const u =
            typeof c === 'string'
              ? encodeString(c, encodingNumber(chunks[i + 1]))
              : new Uint8Array((c as Uint8Array).buffer, (c as Uint8Array).byteOffset, (c as Uint8Array).byteLength).slice();
          bufs.push(toBuffer(u));
        }
      }
      return this.doWrite(req, bufs);
    }

    writeUtf8String(req: unknown, s: string): number | AnyObject {
      return this.doWrite(req, [toBuffer(encodeString(s, 1))]);
    }

    writeAsciiString(req: unknown, s: string): number | AnyObject {
      return this.doWrite(req, [toBuffer(encodeString(s, 4))]);
    }

    writeLatin1String(req: unknown, s: string): number | AnyObject {
      return this.doWrite(req, [toBuffer(encodeString(s, 4))]);
    }

    writeUcs2String(req: unknown, s: string): number | AnyObject {
      return this.doWrite(req, [toBuffer(encodeString(s, 3))]);
    }

    shutdown(req: AnyObject): number {
      if (this.activeWrite !== null || this.writeQueue.length > 0) {
        this.pendingShutdown = req;
        return 0;
      }
      return this.onshutdown ? this.onshutdown(req) : 0;
    }

    /** Called by JSStreamSocket.finishShutdown(handle, errCode). */
    finishShutdown(req: AnyObject, status: number): void {
      if (typeof req.oncomplete === 'function') req.oncomplete(status, this, req);
    }
  }

  return { JSStream };
}
