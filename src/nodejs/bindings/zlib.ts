// The zlib binding (node_zlib.cc), over pako's port of zlib (MIT and Zlib
// licences): deflate, inflate, gzip, gunzip (several members), raw and
// automatic detection, dictionaries, flush modes, params(), crc32. Brotli
// (brotli.ts) and Zstandard (zstd.ts) are the native library's.

import crc32 from 'pako/lib/zlib/crc32.js';
import * as deflate from 'pako/lib/zlib/deflate.js';
import * as inflate from 'pako/lib/zlib/inflate.js';
import ZStream from 'pako/lib/zlib/zstream.js';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { createBrotliClasses } from './brotli.ts';
import { bytes, checkedBytes, utf8Encode } from './buffer.ts';
import { createZstdClasses } from './zstd.ts';

const NONE = 0;
const DEFLATE = 1;
const INFLATE = 2;
const GZIP = 3;
const GUNZIP = 4;
const DEFLATERAW = 5;
const INFLATERAW = 6;
const UNZIP = 7;

const Z_OK = 0;
const Z_STREAM_END = 1;
const Z_NEED_DICT = 2;
const Z_DATA_ERROR = -3;
const Z_BUF_ERROR = -5;
const Z_FINISH = 4;
const Z_DEFLATED = 8;
const CODES: Record<number, string> = {
  [Z_OK]: 'Z_OK', [Z_STREAM_END]: 'Z_STREAM_END', [Z_NEED_DICT]: 'Z_NEED_DICT', [-1]: 'Z_ERRNO',
  [-2]: 'Z_STREAM_ERROR', [Z_DATA_ERROR]: 'Z_DATA_ERROR', [-4]: 'Z_MEM_ERROR', [Z_BUF_ERROR]: 'Z_BUF_ERROR', [-6]: 'Z_VERSION_ERROR',
};
const LEVEL_CFG: [number, number, number, number][] = [
  [0, 0, 0, 0], [4, 4, 8, 4], [4, 5, 16, 8], [4, 6, 32, 32], [4, 4, 16, 16],
  [8, 16, 32, 32], [8, 16, 128, 128], [8, 32, 128, 256], [32, 128, 258, 1024], [32, 258, 258, 4096],
];

export function createZlibBinding(rt: Runtime): Binding {
  class Zlib {
    [key: string | symbol]: any;
    private mode: number;
    private strm: AnyObject = new ZStream();
    private writeState: Uint32Array | null = null;
    private callback: (() => void) | null = null;
    private dictionary: Uint8Array | null = null;
    private rejectGarbage = false;
    private level = 0;
    private windowBits = 15;
    private memLevel = 8;
    private strategy = 0;
    private err = Z_OK;
    private flush = 0;
    private badDict = false;
    private writing = false;
    private closeAfterWrite = false;
    private emitted = false;
    private frameComplete = true;
    private gzipMember = false;
    private sawFirst = false;
    onerror: ((message: string, errno: number, code: string) => void) | null = null;

    constructor(mode: number) {
      this.mode = mode;
    }

    init(
      windowBits: number,
      level: number,
      memLevel: number,
      strategy: number,
      writeState: Uint32Array,
      callback: () => void,
      dictionary?: Uint8Array,
      rejectGarbage?: boolean,
    ): number {
      this.windowBits = windowBits || 15;
      this.level = level;
      this.memLevel = memLevel;
      this.strategy = strategy;
      this.writeState = writeState;
      this.callback = callback;
      this.dictionary = dictionary ? bytes(dictionary) : null;
      this.rejectGarbage = rejectGarbage === true;
      return this.start();
    }

    private start(): number {
      const strm = (this.strm = new ZStream());
      this.badDict = false;
      this.emitted = false;
      this.frameComplete = true;
      this.gzipMember = this.mode === GUNZIP;
      this.sawFirst = false;
      let wb = this.windowBits;
      if (this.mode === GZIP || this.mode === GUNZIP) wb += 16;
      else if (this.mode === UNZIP) wb += 32;
      else if (this.mode === DEFLATERAW || this.mode === INFLATERAW) wb = -wb;
      const compress = this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW;
      this.err = compress
        ? deflate.deflateInit2(strm, this.level, Z_DEFLATED, wb, this.memLevel, this.strategy)
        : inflate.inflateInit2(strm, wb);
      if (this.err !== Z_OK) return this.err;
      if (this.dictionary && (compress || this.mode === INFLATERAW)) {
        this.err = compress ? deflate.deflateSetDictionary(strm, this.dictionary) : inflate.inflateSetDictionary(strm, this.dictionary);
      }
      return this.err;
    }

    /** One zlib call over the given buffers (DoThreadPoolWork), then the error check. */
    private run(flush: number, input: Uint8Array | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): boolean {
      let strm = this.strm;
      this.flush = flush;
      this.badDict = false;
      strm.input = input ?? new Uint8Array(0);
      strm.next_in = inOff;
      strm.avail_in = inLen;
      strm.output = out;
      strm.next_out = outOff;
      strm.avail_out = outLen;
      const compress = this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW;
      if (compress) {
        this.err = deflate.deflate(strm, flush);
        if (strm.avail_out < outLen) this.emitted = true;
        if (this.err === Z_STREAM_END) {
          this.frameComplete = true;
          this.emitted = false;
        } else if (inLen > 0 || strm.avail_out < outLen) {
          this.frameComplete = false;
        }
      } else {
        if (!this.sawFirst && inLen > 0) {
          this.sawFirst = true;
          if (this.mode === UNZIP) this.gzipMember = strm.input[inOff] === 0x1f;
        }
        this.err = inflate.inflate(strm, flush);
        if (this.err === Z_NEED_DICT && this.dictionary) {
          this.err = inflate.inflateSetDictionary(strm, this.dictionary);
          if (this.err === Z_DATA_ERROR) this.badDict = true;
          else if (this.err === Z_OK) this.err = inflate.inflate(strm, flush);
        }
        // As node_zlib.cc: a non-zero byte after a gzip member starts the next member (garbage fails there).
        while (this.gzipMember && this.err === Z_STREAM_END && !this.rejectGarbage && strm.avail_in > 0 && strm.input[strm.next_in] !== 0) {
          const { next_in, avail_in, next_out, avail_out } = strm;
          this.start();
          this.gzipMember = this.sawFirst = true;
          strm = this.strm;
          Object.assign(strm, { input: input!, next_in, avail_in, output: out, next_out, avail_out });
          this.err = inflate.inflate(strm, flush);
        }
      }
      this.writeState![0] = strm.avail_out;
      this.writeState![1] = strm.avail_in;
      return this.check();
    }

    private check(): boolean {
      let message: string | null = null;
      switch (this.err) {
        case Z_OK:
        case Z_BUF_ERROR:
          if (this.strm.avail_out !== 0 && this.flush === Z_FINISH) message = 'unexpected end of file';
          break;
        case Z_STREAM_END:
          break;
        case Z_NEED_DICT:
          message = this.dictionary ? 'Bad dictionary' : 'Missing dictionary';
          break;
        default:
          message = this.badDict ? 'Bad dictionary' : (this.strm.msg || 'Zlib error');
      }
      if (message === null) return true;
      const err = this.err === Z_OK ? Z_BUF_ERROR : this.err;
      this.onerror?.call(this, message, err, CODES[err] ?? 'Z_UNKNOWN');
      return false;
    }

    // The input is any ArrayBufferView (lib/zlib.js passes a Uint16Array or a DataView as it is); offsets are in bytes.
    writeSync(flush: number, input: ArrayBufferView | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      const inBuf = input && checkedBytes(input, inOff, inLen);
      const outBuf = checkedBytes(out, outOff, outLen);
      this.run(flush, inBuf, inBuf ? inOff : 0, inBuf ? inLen : 0, outBuf, outOff, outLen);
    }

    write(flush: number, input: ArrayBufferView | null, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      const inBuf = input && checkedBytes(input, inOff, inLen);
      const outBuf = checkedBytes(out, outOff, outLen);
      // Like the thread pool: the work now, the callback in the loop's next pending phase.
      const ok = this.run(flush, inBuf, inBuf ? inOff : 0, inBuf ? inLen : 0, outBuf, outOff, outLen);
      this.writing = true;
      rt.loop.defer(() => {
        this.writing = false;
        if (ok) this.callback?.call(this);
        if (this.closeAfterWrite) this.close();
      });
    }

    params(level: number, strategy: number): void {
      // As SetParams: deflateParams() for deflate and raw deflate only, gzip keeps its parameters.
      if (this.mode !== DEFLATE && this.mode !== DEFLATERAW) return;
      const lv = level === -1 ? 6 : level;
      this.level = lv;
      this.strategy = strategy;
      const s = this.strm.state;
      if (!s) return;
      if (s.level === 0 && s.matches !== 0 && lv !== 0) {
        s.head.fill(0);
        s.matches = 0;
      }
      s.level = lv;
      s.strategy = strategy;
      const [good, lazy, nice, chain] = LEVEL_CFG[lv] ?? LEVEL_CFG[6];
      s.good_match = good;
      s.max_lazy_match = lazy;
      s.nice_match = nice;
      s.max_chain_length = chain;
    }

    reset(): void {
      if (this.writing) throw new Error('Cannot reset zlib stream while a write is in progress');
      if (this.mode === GZIP && this.emitted && !this.frameComplete) {
        this.onerror?.call(this, 'Cannot reset a gzip stream with an incomplete member; end the stream or start a new gzip compressor', -2, 'ERR_ZLIB_INCOMPLETE_FRAME');
        return;
      }
      this.start();
    }

    close(): void {
      if (this.writing) {
        this.closeAfterWrite = true;
        return;
      }
      this.closeAfterWrite = false;
      this.mode = NONE;
    }

  }

  return {
    Zlib,
    ...createBrotliClasses(rt),
    ...createZstdClasses(rt),
    crc32: (data: ArrayBufferView | string, value = 0) => {
      const input = typeof data === 'string' ? utf8Encode(data) : bytes(data);
      return crc32(value, input, input.length, 0) >>> 0;
    },
  };
}
