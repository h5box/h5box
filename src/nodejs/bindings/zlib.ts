// The zlib binding (node_zlib.cc), over pako's port of zlib (MIT and Zlib
// licences): deflate, inflate, gzip, gunzip (several members), raw and
// automatic detection, dictionaries, flush modes, params(), crc32. Brotli is
// in brotli.ts. Zstandard is not implemented: its classes throw.

import crc32 from 'pako/lib/zlib/crc32.js';
import * as deflate from 'pako/lib/zlib/deflate.js';
import * as inflate from 'pako/lib/zlib/inflate.js';
import ZStream from 'pako/lib/zlib/zstream.js';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { createBrotliClasses } from './brotli.ts';
import { bytes, utf8Encode } from './buffer.ts';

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
const Z_BUF_ERROR = -5;
const Z_FINISH = 4;
const Z_DEFLATED = 8;
const CODES: Record<number, string> = {
  [Z_OK]: 'Z_OK', [Z_STREAM_END]: 'Z_STREAM_END', [Z_NEED_DICT]: 'Z_NEED_DICT', [-1]: 'Z_ERRNO',
  [-2]: 'Z_STREAM_ERROR', [-3]: 'Z_DATA_ERROR', [-4]: 'Z_MEM_ERROR', [Z_BUF_ERROR]: 'Z_BUF_ERROR', [-6]: 'Z_VERSION_ERROR',
};

export function createZlibBinding(rt: Runtime): Binding {
  class Zlib {
    [key: string | symbol]: any;
    private mode: number;
    private strm: AnyObject = new ZStream();
    private writeState: Uint32Array | null = null;
    private callback: (() => void) | null = null;
    private dictionary: Uint8Array | null = null;
    private level = 0;
    private windowBits = 15;
    private memLevel = 8;
    private strategy = 0;
    private err = Z_OK;
    private flush = 0;
    onerror: ((message: string, errno: number, code: string) => void) | null = null;

    constructor(mode: number) {
      this.mode = mode;
    }

    init(windowBits: number, level: number, memLevel: number, strategy: number, writeState: Uint32Array, callback: () => void, dictionary?: Uint8Array): number {
      this.windowBits = windowBits || 15;
      this.level = level;
      this.memLevel = memLevel;
      this.strategy = strategy;
      this.writeState = writeState;
      this.callback = callback;
      this.dictionary = dictionary ? bytes(dictionary) : null;
      return this.start();
    }

    private start(): number {
      const strm = (this.strm = new ZStream());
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
    private run(flush: number, input: Uint8Array, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): boolean {
      const strm = this.strm;
      this.flush = flush;
      strm.input = input;
      strm.next_in = inOff;
      strm.avail_in = inLen;
      strm.output = out;
      strm.next_out = outOff;
      strm.avail_out = outLen;
      const compress = this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW;
      if (compress) {
        this.err = deflate.deflate(strm, flush);
      } else {
        this.err = inflate.inflate(strm, flush);
        if (this.err === Z_NEED_DICT && this.dictionary) {
          this.err = inflate.inflateSetDictionary(strm, this.dictionary);
          if (this.err === Z_OK) this.err = inflate.inflate(strm, flush);
        }
        // Another gzip member after the end of one: decode it too.
        while (strm.avail_in > 0 && this.mode !== INFLATE && this.mode !== INFLATERAW && this.err === Z_STREAM_END && strm.input[strm.next_in] !== 0) {
          const nextIn = strm.next_in;
          const availIn = strm.avail_in;
          this.start();
          Object.assign(this.strm, { input, next_in: nextIn, avail_in: availIn, output: out, next_out: strm.next_out, avail_out: strm.avail_out });
          this.err = inflate.inflate(this.strm, flush);
        }
      }
      this.writeState![0] = this.strm.avail_out;
      this.writeState![1] = this.strm.avail_in;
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
          message = this.strm.msg || 'Zlib error';
      }
      if (message === null) return true;
      const err = this.err === Z_OK ? Z_BUF_ERROR : this.err;
      this.onerror?.call(this, message, err, CODES[err] ?? 'Z_UNKNOWN');
      return false;
    }

    writeSync(flush: number, input: Uint8Array, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      this.run(flush, input, inOff, inLen, out, outOff, outLen);
    }

    write(flush: number, input: Uint8Array, inOff: number, inLen: number, out: Uint8Array, outOff: number, outLen: number): void {
      // Like the thread pool: the work now, the callback in the loop's next pending phase.
      const ok = this.run(flush, input, inOff, inLen, out, outOff, outLen);
      rt.loop.defer(() => {
        if (ok) this.callback?.call(this);
      });
    }

    params(level: number, strategy: number): void {
      if (this.mode === DEFLATE || this.mode === GZIP || this.mode === DEFLATERAW) {
        this.level = level;
        this.strategy = strategy;
        deflate.deflateParams(this.strm, level, strategy);
      }
    }

    reset(): void {
      this.start();
    }

    close(): void {
      this.mode = NONE;
    }

  }

  const notSupported = (name: string) =>
    class {
      constructor() {
        throw new Error(`zlib: ${name} is not supported by this runtime`);
      }
    };

  return {
    Zlib,
    ...createBrotliClasses(rt),
    ZstdCompress: notSupported('Zstandard'),
    ZstdDecompress: notSupported('Zstandard'),
    crc32: (data: ArrayBufferView | string, value = 0) => {
      const input = typeof data === 'string' ? utf8Encode(data) : bytes(data);
      return crc32(value, input, input.length, 0) >>> 0;
    },
  };
}
