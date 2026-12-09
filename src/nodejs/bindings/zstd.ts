// zlib's Zstandard streams (node_zlib.cc's ZstdCompressContext and
// ZstdDecompressContext) over Meta's zstd in the native library
// (tools/toolchain/node-native/zstd.c), on what nativezlib.ts shares:
// init(params, pledgedSrcSize, writeState, callback, dictionary,
// rejectGarbageAfterEnd). As in Node, the decompressor decodes frame after
// frame, skips skippable frames, ignores (or rejects) what follows the last
// frame, and reports a stream that ends inside a frame as Z_BUF_ERROR; the
// compressor checks that a frame got the pledged number of bytes and refuses
// a reset once part of an unfinished frame has been written out.

import type { Runtime } from '../runtime.ts';
import { bytes } from './buffer.ts';
import { type Failure, NativeStream, SLICE } from './nativezlib.ts';

const ZSTD_e_end = 2;
const ZSTD_error_GENERIC = 1;
const ZSTD_error_stage_wrong = 60;
const ZSTD_error_srcSize_wrong = 72;
const Z_BUF_ERROR = -5;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
/** Skippable frames: 0x184D2A5? little-endian, the first byte's low nibble being anything. */
const SKIPPABLE_MAGIC = [0x50, 0x2a, 0x4d, 0x18];
const TRAILING_JUNK: Failure = ['Trailing junk found after the end of the compressed stream', -1, 'ERR_TRAILING_JUNK_AFTER_STREAM_END'];

const err = (ctor: ErrorConstructor, message: string, code: string): Error => Object.assign(new ctor(message), { code });

export function createZstdClasses(rt: Runtime) {
  abstract class Zstd extends NativeStream {
    /** The error of the last write (error_), kept until a reset. */
    protected failed: Failure | null = null;

    constructor() {
      super(rt, 'zs_free');
    }

    init(params: Uint32Array, pledged: unknown, writeState: Uint32Array, callback: () => void, dictionary?: unknown, rejectGarbage?: boolean): void {
      let size = -1;
      if (pledged !== undefined) {
        if (typeof pledged !== 'number') throw err(TypeError, 'pledgedSrcSize must be a number', 'ERR_INVALID_ARG_TYPE');
        if (!Number.isSafeInteger(pledged)) throw err(RangeError, 'pledgedSrcSize must be a safe integer', 'ERR_OUT_OF_RANGE');
        if (pledged < 0) throw err(RangeError, 'pledgedSrcSize must be non-negative', 'ERR_OUT_OF_RANGE');
        size = pledged;
      }
      if (dictionary !== undefined && !ArrayBuffer.isView(dictionary)) {
        throw err(TypeError, 'dictionary must be an ArrayBufferView if provided', 'ERR_INVALID_ARG_TYPE');
      }
      this.writeState = writeState;
      this.callback = callback;
      let e = this.start(size, dictionary ? bytes(dictionary as ArrayBufferView) : null, rejectGarbage === true);
      for (let key = 0; !e && key < params.length; key++) {
        if (params[key] !== 0xffffffff && this.held.lib.x.zs_param(this.held.stream, key, params[key] | 0) < 0) {
          e = ['Setting parameter failed', -1, 'ERR_ZSTD_PARAM_SET_FAILED'];
        }
      }
      if (e) {
        this.report(e);
        throw err(Error, e[0], 'ERR_ZLIB_INITIALIZATION_FAILED');
      }
    }

    /** Init: the context in the library and its dictionary; what went wrong, or null. */
    protected start(_size: number, dictionary: Uint8Array | null, _rejectGarbage: boolean): Failure | null {
      const { lib } = this.held;
      const s = this.replace(() => lib.x.zs_new(this instanceof Compress ? 1 : 0));
      if (!s) return ['Could not initialize zstd instance', -1, 'ERR_ZLIB_INITIALIZATION_FAILED'];
      if (!dictionary?.length) return null;
      const p = lib.put(dictionary);
      const r = lib.x.zs_dictionary(s, p, dictionary.length);
      lib.free(p);
      return r < 0 ? ['Failed to load zstd dictionary', -1, 'ERR_ZLIB_DICTIONARY_LOAD_FAILED'] : null;
    }

    /** A zstd error (a negative result) as Node reports it. */
    protected zstdError(r: number): Failure {
      const { lib } = this.held;
      return [lib.cstr(lib.x.zs_error_string(-r)), -r, lib.cstr(lib.x.zs_error_name(-r))];
    }

    /** Brotli's and zstd's parameters cannot change on the fly: a no-op, as in Node. */
    params(): void {}
  }

  class Compress extends Zstd {
    private pledged = -1;
    /** Bytes taken into the frame so far, when a size was pledged. */
    private consumed: number | null = null;
    private frameComplete = true;
    private frameOutputEmitted = false;

    protected start(size: number, dictionary: Uint8Array | null, rejectGarbage: boolean): Failure | null {
      this.pledged = size;
      this.frameComplete = true;
      this.frameOutputEmitted = false;
      this.consumed = size < 0 ? null : 0;
      const e = super.start(size, dictionary, rejectGarbage);
      if (e) return e;
      if (this.held.lib.x.zs_pledge(this.held.stream, size) < 0) return ['Could not set pledged src size', -1, 'ERR_ZLIB_INITIALIZATION_FAILED'];
      return null;
    }

    protected run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): Failure | null {
      const s = this.stream();
      const x = this.held.lib.x;
      // zstd sizes a frame that ends in its first call by that call's input: all of it, once.
      const r = x.zs_stream(s, flush, this.whole(input, inOff, inLen), inLen, this.outBuffer(outLen), outLen);
      const used = x.zs_in_pos(s);
      const produced = x.zs_out_pos(s);
      this.left(input, inOff, inLen, inLen - used);
      this.deliver(out, outOff, produced);
      if (this.consumed !== null) this.consumed += used;
      if (produced > 0) this.frameOutputEmitted = true;
      if (r < 0) {
        this.failed = this.zstdError(r);
        this.frameComplete = false;
      } else if (r === 0 && flush === ZSTD_e_end) {
        this.frameComplete = true;
        this.frameOutputEmitted = false;
        if (this.consumed !== null) {
          const consumed = this.consumed;
          this.consumed = null;
          if (consumed !== this.pledged) this.failed = this.zstdError(-ZSTD_error_srcSize_wrong);
        }
      } else {
        this.frameComplete = false;
      }
      if (this.failed) return this.failed;
      this.writeState![0] = outLen - produced;
      this.writeState![1] = inLen - used;
      return null;
    }

    protected restart(): Failure | null {
      // Bytes already written out cannot be taken back.
      if (!this.frameComplete && this.frameOutputEmitted) {
        return ['Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far', ZSTD_error_stage_wrong, 'ERR_ZLIB_INCOMPLETE_FRAME'];
      }
      const x = this.held.lib.x;
      const s = this.stream();
      let r = x.zs_reset(s);
      if (r >= 0) r = x.zs_pledge(s, this.pledged);
      if (r < 0) return this.zstdError(r);
      this.consumed = this.pledged < 0 ? null : 0;
      this.frameComplete = true;
      this.frameOutputEmitted = false;
      this.failed = null;
      return null;
    }
  }

  class Decompress extends Zstd {
    private frameComplete = false;
    private decodingFrameAfterComplete = false;
    private rejectGarbage = false;
    private ignoringTrailingInput = false;
    /** How many bytes of the next frame's magic number have been seen, and what it can still be (1: zstd, 2: skippable). */
    private framePrefixSize = 0;
    private possibleFrameTypes = 0;

    protected start(size: number, dictionary: Uint8Array | null, rejectGarbage: boolean): Failure | null {
      this.rejectGarbage = rejectGarbage;
      this.forget();
      return super.start(size, dictionary, rejectGarbage);
    }

    private forget(): void {
      this.frameComplete = this.decodingFrameAfterComplete = this.ignoringTrailingInput = false;
      this.framePrefixSize = this.possibleFrameTypes = 0;
    }

    protected run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): Failure | null {
      const s = this.stream();
      const x = this.held.lib.x;
      const o = this.outBuffer(outLen);
      let used = 0;
      let produced = 0;
      // DoThreadPoolWork. The JavaScript loop retries with no input when the output buffer filled:
      // that is not the start of a new, incomplete frame.
      work: if (!this.ignoringTrailingInput && !(this.frameComplete && inLen === 0)) {
        do {
          if (this.frameComplete) {
            this.decodingFrameAfterComplete = true;
            this.framePrefixSize = 0;
            this.possibleFrameTypes = 3;
          }
          if (this.decodingFrameAfterComplete && this.framePrefixSize < 4) {
            for (let at = used; this.framePrefixSize < 4 && at < inLen; at++) {
              const i = this.framePrefixSize++;
              const byte = input![inOff + at];
              if (byte !== ZSTD_MAGIC[i]) this.possibleFrameTypes &= ~1;
              if (i === 0 ? (byte & 0xf0) !== SKIPPABLE_MAGIC[0] : byte !== SKIPPABLE_MAGIC[i]) this.possibleFrameTypes &= ~2;
            }
            if (this.possibleFrameTypes === 0) {
              this.frameComplete = true;
              this.decodingFrameAfterComplete = false;
              if (this.rejectGarbage) this.failed = [TRAILING_JUNK[0], ZSTD_error_GENERIC, TRAILING_JUNK[2]];
              else this.ignoringTrailingInput = true;
              break work;
            }
          }
          // One ZSTD_decompressStream over the rest of the input, a slice at a time.
          let r: number;
          for (;;) {
            const n = Math.min(SLICE, inLen - used);
            r = x.zs_stream(s, 0, this.slice(input, inOff + used, n), n, o + produced, outLen - produced);
            used += x.zs_in_pos(s);
            produced += x.zs_out_pos(s);
            if (r <= 0 || used === inLen || produced === outLen || x.zs_in_pos(s) < n) break;
          }
          if (r < 0) {
            this.frameComplete = false;
            this.failed = this.zstdError(r);
            break work;
          }
          this.frameComplete = r === 0;
          if (this.frameComplete) this.decodingFrameAfterComplete = false;
        } while (this.frameComplete && used < inLen && produced < outLen);
      }
      this.deliver(out, outOff, produced);
      // GetErrorInfo.
      if (this.failed) return this.failed;
      if (flush === ZSTD_e_end && !this.frameComplete && used === inLen && produced < outLen) {
        if (!(this.decodingFrameAfterComplete && this.framePrefixSize < 4)) return ['unexpected end of file', Z_BUF_ERROR, 'Z_BUF_ERROR'];
        if (this.rejectGarbage) return TRAILING_JUNK;
      }
      this.writeState![0] = outLen - produced;
      this.writeState![1] = inLen - used;
      return null;
    }

    protected restart(): Failure | null {
      const r = this.held.lib.x.zs_reset(this.stream());
      if (r < 0) return this.zstdError(r);
      this.forget();
      this.failed = null;
      return null;
    }
  }

  return {
    ZstdCompress: class ZstdCompress extends Compress {},
    ZstdDecompress: class ZstdDecompress extends Decompress {},
  };
}
