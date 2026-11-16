// zlib's Brotli streams (node_zlib.cc's BrotliEncoderContext and
// BrotliDecoderContext) over Google's brotli in the native library
// (tools/toolchain/node-native/brotli.c). Node's lib/zlib.js drives them as
// it drives the zlib streams: init(params, writeState, callback, dictionary),
// write/writeSync(flush, in, inOff, inLen, out, outOff, outLen) reporting the
// space left of both buffers in writeState, reset(), close(); errors go to
// onerror(message, errno, code) with Node's codes (ERR_BROTLI_*,
// ERR__ERROR_FORMAT_*, Z_BUF_ERROR for a stream that ends early). Without the
// native library, constructing one throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM.

import type { Runtime } from '../runtime.ts';
import { bytes } from './buffer.ts';
import { native, type Lib } from './native.ts';

const BROTLI_OPERATION_FINISH = 2;
const BROTLI_DECODER_RESULT_ERROR = 0;
const BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT = 2;
const Z_BUF_ERROR = -5;

/**
 * lib/zlib.js hands a write all of its input, and repeats the write with
 * what is left whenever the output buffer (16 KiB by default) fills: copying
 * all of it in each time would be quadratic. The decoder gets it this much
 * at a time, which decodes the same. The encoder gets all of it, copied in
 * once, as in Node: it takes its size hint, and so its parameters, from it.
 */
const SLICE = 64 * 1024;

/** onerror's arguments: message, errno, code. */
type Failure = [string, number, string];

/** What a stream holds in the library, given back on close() or when the stream is dropped. */
interface Held {
  lib: Lib;
  stream: number;
  in: number;
  inSize: number;
  out: number;
  outSize: number;
}
function release(h: Held): void {
  if (h.stream) h.lib.x.br_free(h.stream);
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

export function createBrotliClasses(rt: Runtime) {
  class Brotli {
    [key: string | symbol]: any;
    onerror: ((message: string, errno: number, code: string) => void) | null = null;
    private readonly encode: boolean;
    private readonly held: Held;
    private writeState: Uint32Array | null = null;
    private callback: (() => void) | null = null;
    private dictionary: Uint8Array | null = null;
    /** The parameters set so far, by key: reset() sets them again. */
    private chosen = new Map<number, number>();
    /** A decoder's error stays, until reset(). */
    private failed: Failure | null = null;
    /** The encoder's input in the library (`size` bytes at held.in): the end of the write it came from, what is left. */
    private copied = { src: null as Uint8Array | null, end: 0, size: 0, left: 0 };
    private writing = false;
    private closeAfterWrite = false;

    constructor(encode: boolean) {
      this.encode = encode;
      this.held = { lib: native(rt), stream: 0, in: 0, inSize: 0, out: 0, outSize: 0 };
      cleanup.register(this, this.held, this.held);
    }

    init(params: Uint32Array, writeState: Uint32Array, callback: () => void, dictionary?: ArrayBufferView): void {
      this.writeState = writeState;
      this.callback = callback;
      this.dictionary = dictionary ? bytes(dictionary).slice() : null;
      this.chosen.clear();
      let err = this.start();
      for (let key = 0; !err && key < params.length; key++) {
        if (params[key] !== 0xffffffff) err = this.setParam(key, params[key]);
      }
      if (err) {
        this.onerror?.call(this, ...err);
        throw Object.assign(new Error('Initialization failed'), { code: 'ERR_ZLIB_INITIALIZATION_FAILED' });
      }
    }

    /** A new stream in the library (Init): the dictionary, not yet the parameters. */
    private start(): Failure | null {
      const h = this.held;
      const lib = h.lib;
      if (h.stream) lib.x.br_free(h.stream);
      h.stream = lib.x.br_new(this.encode ? 1 : 0);
      this.failed = null;
      this.copied.src = null;
      if (!h.stream) return ['Could not initialize Brotli instance', -1, 'ERR_ZLIB_INITIALIZATION_FAILED'];
      const dict = this.dictionary;
      if (dict && !lib.run([dict], 0, ([p]) => lib.x.br_dictionary(h.stream, p, dict.length))) {
        return ['Failed to attach brotli dictionary', -1, 'ERR_ZLIB_DICTIONARY_LOAD_FAILED'];
      }
      return null;
    }

    private setParam(key: number, value: number): Failure | null {
      if (!this.held.lib.x.br_param(this.held.stream, key, value)) return ['Setting parameter failed', -1, 'ERR_BROTLI_PARAM_SET_FAILED'];
      this.chosen.set(key, value);
      return null;
    }

    /** Brotli's parameters cannot change on the fly: a no-op, as in Node. */
    params(): void {}

    /** One write (DoThreadPoolWork, then GetErrorInfo): what went wrong, or null. */
    private run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): Failure | null {
      const h = this.held;
      const { lib } = h;
      const x = lib.x;
      if (!h.stream) throw new Error('zlib: write after close');
      if (!input) inLen = 0;
      [h.out, h.outSize] = space(lib, h.out, h.outSize, Math.max(1, outLen));
      let used = 0;
      let produced = 0;
      let r: number;
      if (this.encode) {
        const c = this.copied;
        // The rest of the input the last write left: it is in the library already.
        if (!(inLen && input === c.src && inOff + inLen === c.end && inLen === c.left)) {
          [h.in, h.inSize] = space(lib, h.in, h.inSize, Math.max(1, inLen));
          if (inLen) lib.u8().set(input!.subarray(inOff, inOff + inLen), h.in);
          c.size = inLen;
        }
        r = x.br_stream(h.stream, flush, h.in + c.size - inLen, inLen, h.out, outLen);
        c.left = x.br_avail_in(h.stream);
        Object.assign(c, { src: c.left ? input : null, end: inOff + inLen });
        used = inLen - c.left;
        produced = outLen - x.br_avail_out(h.stream);
      } else {
        [h.in, h.inSize] = space(lib, h.in, h.inSize, Math.max(1, Math.min(SLICE, inLen)));
        for (;;) {
          const n = Math.min(SLICE, inLen - used);
          if (n) lib.u8().set(input!.subarray(inOff + used, inOff + used + n), h.in);
          r = x.br_stream(h.stream, flush, h.in, n, h.out + produced, outLen - produced);
          used += n - x.br_avail_in(h.stream);
          produced = outLen - x.br_avail_out(h.stream);
          // Only a decoder that took all of the slice and wants more goes on to the next one.
          if (used === inLen || produced === outLen || r !== BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT) break;
        }
      }
      if (produced) out.set(lib.u8().subarray(h.out, h.out + produced), outOff);
      if (this.encode) {
        if (!r) return ['Compression failed', -1, 'ERR_BROTLI_COMPRESSION_FAILED'];
      } else if (r === BROTLI_DECODER_RESULT_ERROR) {
        const code = x.br_error(h.stream);
        this.failed = ['Decompression failed', code, `ERR_${lib.cstr(x.br_error_name(code))}`];
      }
      if (this.failed) return this.failed;
      if (!this.encode && flush === BROTLI_OPERATION_FINISH && r === BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT && used === inLen) {
        // The input ended inside the stream. As zlib does: Brotli has no code of its own for this.
        return ['unexpected end of file', Z_BUF_ERROR, 'Z_BUF_ERROR'];
      }
      this.writeState![0] = outLen - produced;
      this.writeState![1] = inLen - used;
      return null;
    }

    writeSync(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      const err = this.run(flush, input, inOff, inLen, out, outOff, outLen);
      if (err) this.onerror?.call(this, ...err);
    }

    write(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      // Like the thread pool: the work now, its outcome in the loop's next pending phase.
      const err = this.run(flush, input, inOff, inLen, out, outOff, outLen);
      this.writing = true;
      rt.loop.defer(() => {
        this.writing = false;
        if (err) this.onerror?.call(this, ...err);
        else this.callback?.call(this);
        if (this.closeAfterWrite) this.close();
      });
    }

    reset(): void {
      if (this.writing) throw new Error('Cannot reset zlib stream while a write is in progress');
      let err = this.start();
      for (const [key, value] of this.chosen) if (!err) err = this.setParam(key, value);
      if (err) this.onerror?.call(this, ...err);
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

  return {
    BrotliEncoder: class BrotliEncoder extends Brotli {
      constructor() {
        super(true);
      }
    },
    BrotliDecoder: class BrotliDecoder extends Brotli {
      constructor() {
        super(false);
      }
    },
  };
}
