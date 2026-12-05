// What the zlib binding's streams over the native library share (Brotli:
// brotli.ts, Zstandard: zstd.ts): node_zlib.cc's CompressionStream. Node's
// lib/zlib.js drives them as it drives the zlib streams:
// write/writeSync(flush, in, inOff, inLen, out, outOff, outLen) reporting the
// space left of both buffers in writeState, reset(), close(); errors go to
// onerror(message, errno, code). A subclass does one write's work (run) and
// a reset's (restart) on buffers in the library that this class keeps.
// Without the native library, constructing one throws
// ERR_FEATURE_UNAVAILABLE_ON_PLATFORM.

import type { Runtime } from '../runtime.ts';
import { safeBytes } from './buffer.ts';
import { native, type Lib } from './native.ts';

/**
 * lib/zlib.js hands a write all of its input, and repeats the write with
 * what is left whenever the output buffer (16 KiB by default) fills: copying
 * all of it in each time would be quadratic. A decoder gets it this much at
 * a time (slice()), which decodes the same. An encoder gets all of it, copied
 * in once (whole()), as in Node: Brotli takes its size hint from it, zstd
 * the size of a frame that ends in the same call.
 */
export const SLICE = 64 * 1024;

/** onerror's arguments: message, errno, code. */
export type Failure = [string, number, string];

/** What a stream holds in the library, given back on close() or when the stream is dropped. */
interface Held {
  lib: Lib;
  /** The library's function that frees `stream`. */
  free: string;
  stream: number;
  in: number;
  inSize: number;
  out: number;
  outSize: number;
}
function release(h: Held): void {
  if (h.stream) h.lib.x[h.free](h.stream);
  h.lib.free(h.in, h.out);
  h.stream = h.in = h.out = h.inSize = h.outSize = 0;
}
const cleanup = new FinalizationRegistry<Held>(release);

/** A buffer of at least `size` bytes in the library, in place of `p` (of `have` bytes). */
function space(lib: Lib, p: number, have: number, size: number): [number, number] {
  if (size <= have) return [p, have];
  lib.free(p);
  return [lib.alloc(size), size];
}

export abstract class NativeStream {
  [key: string | symbol]: any;
  onerror: ((message: string, errno: number, code: string) => void) | null = null;
  protected readonly held: Held;
  protected writeState: Uint32Array | null = null;
  protected callback: (() => void) | null = null;
  /** The input whole() copied (`size` bytes at held.in): the memory and end of the write it came from, what is left. */
  private copied = { src: null as ArrayBufferLike | null, base: 0, end: 0, size: 0, left: 0 };
  private writing = false;
  private closeAfterWrite = false;
  private readonly rt: Runtime;

  constructor(rt: Runtime, free: string) {
    this.rt = rt;
    this.held = { lib: native(rt), free, stream: 0, in: 0, inSize: 0, out: 0, outSize: 0 };
    cleanup.register(this, this.held, this.held);
  }

  /** One write (DoThreadPoolWork, then GetErrorInfo; on success the write result): what went wrong, or null. */
  protected abstract run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): Failure | null;

  /** A reset's work (ResetStream): what went wrong, or null. */
  protected abstract restart(): Failure | null;

  /** A new stream in the library in place of the old one (made by `make`); forgets the copied input. */
  protected replace(make: () => number): number {
    const h = this.held;
    if (h.stream) h.lib.x[h.free](h.stream);
    this.copied.src = null;
    return (h.stream = make());
  }

  /** The stream in the library; throws after close(). */
  protected stream(): number {
    if (!this.held.stream) throw new Error('zlib: write after close');
    return this.held.stream;
  }

  /** The output buffer in the library, for `outLen` bytes. */
  protected outBuffer(outLen: number): number {
    const h = this.held;
    [h.out, h.outSize] = space(h.lib, h.out, h.outSize, Math.max(1, outLen));
    return h.out;
  }

  /** Copies `n` bytes of the output buffer to `out`. */
  protected deliver(out: Uint8Array, outOff: number, n: number): void {
    if (n) out.set(this.held.lib.u8().subarray(this.held.out, this.held.out + n), outOff);
  }

  /** A write's whole input in the library, copied once across the repeats of the write: where it starts. */
  protected whole(input: Uint8Array | null, inOff: number, inLen: number): number {
    const h = this.held;
    const c = this.copied;
    // The rest of the input the last write left: it is in the library already.
    if (!(inLen && input!.buffer === c.src && input!.byteOffset === c.base && inOff + inLen === c.end && inLen === c.left)) {
      [h.in, h.inSize] = space(h.lib, h.in, h.inSize, Math.max(1, inLen));
      if (inLen) h.lib.u8().set(input!.subarray(inOff, inOff + inLen), h.in);
      c.size = inLen;
    }
    return h.in + c.size - inLen;
  }

  /** After a call on whole()'s input: how much of it is left. */
  protected left(input: Uint8Array | null, inOff: number, inLen: number, left: number): void {
    Object.assign(this.copied, { left, src: left ? input!.buffer : null, base: input?.byteOffset ?? 0, end: inOff + inLen });
  }

  /** Bytes `at`..`at + n` of a write's input in the library (n <= SLICE): where they are. */
  protected slice(input: Uint8Array | null, at: number, n: number): number {
    const h = this.held;
    [h.in, h.inSize] = space(h.lib, h.in, h.inSize, Math.max(1, n));
    if (n) h.lib.u8().set(input!.subarray(at, at + n), h.in);
    return h.in;
  }

  protected report(err: Failure | null): void {
    if (err) this.onerror?.call(this, ...err);
  }

  private checked(input: ArrayBufferView | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): [Uint8Array | null, Uint8Array] {
    const inBuf = input ? safeBytes(input) : null;
    const outBuf = safeBytes(out);
    if ((inBuf && (inOff < 0 || inLen < 0 || inOff + inLen > inBuf.byteLength)) || outOff < 0 || outLen < 0 || outOff + outLen > outBuf.byteLength) {
      throw Object.assign(new RangeError('Out of range'), { code: 'ERR_OUT_OF_RANGE' });
    }
    return [inBuf, outBuf];
  }

  // The input is any ArrayBufferView (a Uint16Array, a DataView), its offset and length in bytes.
  writeSync(flush: number, input: ArrayBufferView | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
    const [inBuf, outBuf] = this.checked(input, inOff, inLen, out, outOff, outLen);
    this.report(this.run(flush, inBuf, inBuf ? inOff : 0, inBuf ? inLen : 0, outBuf, outOff, outLen));
  }

  write(flush: number, input: ArrayBufferView | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
    const [inBuf, outBuf] = this.checked(input, inOff, inLen, out, outOff, outLen);
    // Like the thread pool: the work now, its outcome in the loop's next pending phase.
    const err = this.run(flush, inBuf, inBuf ? inOff : 0, inBuf ? inLen : 0, outBuf, outOff, outLen);
    this.writing = true;
    this.rt.loop.defer(() => {
      this.writing = false;
      if (err) this.report(err);
      else this.callback?.call(this);
      if (this.closeAfterWrite) this.close();
    });
  }

  reset(): void {
    if (this.writing) throw new Error('Cannot reset zlib stream while a write is in progress');
    this.report(this.restart());
  }

  close(): void {
    if (this.writing) {
      this.closeAfterWrite = true;
      return;
    }
    this.closeAfterWrite = false;
    cleanup.unregister(this.held);
    release(this.held);
  }
}
