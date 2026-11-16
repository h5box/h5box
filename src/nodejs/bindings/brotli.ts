// zlib's Brotli streams (node_zlib.cc's BrotliEncoderContext and
// BrotliDecoderContext) over Google's brotli in the native library
// (tools/toolchain/node-native/brotli.c), on what nativezlib.ts shares:
// init(params, writeState, callback, dictionary), and errors with Node's
// codes (ERR_BROTLI_*, ERR__ERROR_FORMAT_*, Z_BUF_ERROR for a stream that
// ends early).

import type { Runtime } from '../runtime.ts';
import { bytes } from './buffer.ts';
import { type Failure, NativeStream, SLICE } from './nativezlib.ts';

const BROTLI_OPERATION_FINISH = 2;
const BROTLI_DECODER_RESULT_ERROR = 0;
const BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT = 2;
const Z_BUF_ERROR = -5;

export function createBrotliClasses(rt: Runtime) {
  class Brotli extends NativeStream {
    private readonly encode: boolean;
    private dictionary: Uint8Array | null = null;
    /** The parameters set so far, by key: reset() sets them again. */
    private chosen = new Map<number, number>();
    /** A decoder's error stays, until reset(). */
    private failed: Failure | null = null;

    constructor(encode: boolean) {
      super(rt, 'br_free');
      this.encode = encode;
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
        this.report(err);
        throw Object.assign(new Error('Initialization failed'), { code: 'ERR_ZLIB_INITIALIZATION_FAILED' });
      }
    }

    /** A new stream in the library (Init): the dictionary, not yet the parameters. */
    private start(): Failure | null {
      const { lib } = this.held;
      const s = this.replace(() => lib.x.br_new(this.encode ? 1 : 0));
      this.failed = null;
      if (!s) return ['Could not initialize Brotli instance', -1, 'ERR_ZLIB_INITIALIZATION_FAILED'];
      const dict = this.dictionary;
      if (dict && !lib.run([dict], 0, ([p]) => lib.x.br_dictionary(s, p, dict.length))) {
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

    protected run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): Failure | null {
      const s = this.stream();
      const x = this.held.lib.x;
      const o = this.outBuffer(outLen);
      let used = 0;
      let produced = 0;
      let r: number;
      if (this.encode) {
        r = x.br_stream(s, flush, this.whole(input, inOff, inLen), inLen, o, outLen);
        const left = x.br_avail_in(s);
        this.left(input, inOff, inLen, left);
        used = inLen - left;
        produced = outLen - x.br_avail_out(s);
      } else {
        for (;;) {
          const n = Math.min(SLICE, inLen - used);
          r = x.br_stream(s, flush, this.slice(input, inOff + used, n), n, o + produced, outLen - produced);
          used += n - x.br_avail_in(s);
          produced = outLen - x.br_avail_out(s);
          // Only a decoder that took all of the slice and wants more goes on to the next one.
          if (used === inLen || produced === outLen || r !== BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT) break;
        }
      }
      this.deliver(out, outOff, produced);
      if (this.encode) {
        if (!r) return ['Compression failed', -1, 'ERR_BROTLI_COMPRESSION_FAILED'];
      } else if (r === BROTLI_DECODER_RESULT_ERROR) {
        const code = x.br_error(s);
        this.failed = ['Decompression failed', code, `ERR_${this.held.lib.cstr(x.br_error_name(code))}`];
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

    protected restart(): Failure | null {
      let err = this.start();
      for (const [key, value] of this.chosen) if (!err) err = this.setParam(key, value);
      return err;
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
