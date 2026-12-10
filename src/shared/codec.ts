// Compact binary encoding for syscall requests and responses that travel
// through a SharedArrayBuffer channel between a process worker and the kernel.
//
// Values are plain data: numbers, bigints, strings, byte arrays, arrays and
// string-keyed objects. Byte arrays are padded to an 8-byte boundary in the
// backing buffer (so TypedArray.prototype.set across SharedArrayBuffer hits
// V8's aligned 64-bit copy fast path) and decoded as *views* into the channel
// buffer (zero-copy); they stay valid only until the channel is reused, so the
// receiver must copy anything it wants to keep.

export type KValue =
  | null
  | undefined
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | KValue[]
  | { [key: string]: KValue };

const T_UNDEF = 0;
const T_NULL = 1;
const T_FALSE = 2;
const T_TRUE = 3;
const T_INT = 4;
const T_F64 = 5;
const T_STR = 6;
// Tag 7 was the legacy unaligned byte-array tag; retired so mismatched peers fail fast instead of shifting bytes.
const T_ARRAY = 8;
const T_OBJECT = 9;
const T_BIGINT = 10;
const T_BYTES = 11;

const textEncoder = new TextEncoder();
// ignoreBOM: a leading EF BB BF is part of the name, argument or text, not a mark to drop.
const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
const fatalTextDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export class CodecOverflow extends Error {
  constructor() {
    super('syscall message does not fit in the channel buffer');
    this.name = 'CodecOverflow';
  }
}

export class Encoder {
  pos = 0;
  private readonly u8: Uint8Array;
  private readonly dv: DataView;
  private readonly end: number;

  constructor(u8: Uint8Array) {
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.end = u8.byteLength;
  }

  reset(): this {
    this.pos = 0;
    return this;
  }

  private need(n: number): void {
    if (this.pos + n > this.end) throw new CodecOverflow();
  }

  value(v: KValue): void {
    switch (typeof v) {
      case 'undefined':
        this.need(1);
        this.u8[this.pos++] = T_UNDEF;
        return;
      case 'boolean':
        this.need(1);
        this.u8[this.pos++] = v ? T_TRUE : T_FALSE;
        return;
      case 'number':
        if ((v | 0) === v) {
          this.need(5);
          this.u8[this.pos++] = T_INT;
          this.dv.setInt32(this.pos, v, true);
          this.pos += 4;
        } else {
          this.need(9);
          this.u8[this.pos++] = T_F64;
          this.dv.setFloat64(this.pos, v, true);
          this.pos += 8;
        }
        return;
      case 'bigint':
        this.need(9);
        this.u8[this.pos++] = T_BIGINT;
        this.dv.setBigInt64(this.pos, BigInt.asIntN(64, v), true);
        this.pos += 8;
        return;
      case 'string':
        this.need(5);
        this.u8[this.pos++] = T_STR;
        this.str(v);
        return;
      case 'object':
        break;
      default:
        throw new TypeError(`cannot encode ${typeof v}`);
    }
    if (v === null) {
      this.need(1);
      this.u8[this.pos++] = T_NULL;
    } else if (v instanceof Uint8Array) {
      const start = this.writeBytesHeader(v.byteLength);
      this.u8.set(v, start);
    } else if (Array.isArray(v)) {
      this.need(5);
      this.u8[this.pos++] = T_ARRAY;
      this.dv.setUint32(this.pos, v.length, true);
      this.pos += 4;
      for (let i = 0; i < v.length; i++) this.value(v[i]);
    } else {
      const keys = Object.keys(v);
      this.need(5);
      this.u8[this.pos++] = T_OBJECT;
      this.dv.setUint32(this.pos, keys.length, true);
      this.pos += 4;
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        this.need(4);
        this.str(k);
        this.value((v as { [key: string]: KValue })[k]);
      }
    }
  }

  /**
   * Writes a T_BYTES tag, length and 8-byte alignment padding for `len` bytes,
   * advances `pos` past the payload, and returns the payload start offset in `u8`.
   */
  writeBytesHeader(len: number): number {
    const pad = -(this.u8.byteOffset + this.pos + 5) & 7;
    this.need(5 + pad + len);
    this.u8[this.pos++] = T_BYTES;
    this.dv.setUint32(this.pos, len, true);
    this.pos += 4 + pad;
    const start = this.pos;
    this.pos += len;
    return start;
  }

  /** Writes a u32 byte length followed by UTF-8 bytes. */
  private str(s: string): void {
    const lenPos = this.pos;
    this.pos += 4;
    const n = s.length;
    this.need(n);
    let p = this.pos;
    let i = 0;
    const u8 = this.u8;
    for (; i < n; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x80) break;
      u8[p++] = c;
    }
    if (i < n) {
      // Non-ASCII tail: TextEncoder cannot write into shared memory directly.
      const tail = encodeOsBytes(i === 0 ? s : s.slice(i));
      this.pos = p;
      this.need(tail.byteLength);
      u8.set(tail, p);
      p += tail.byteLength;
    }
    this.dv.setUint32(lenPos, p - lenPos - 4, true);
    this.pos = p;
  }
}

export class Decoder {
  pos = 0;
  private readonly u8: Uint8Array;
  private readonly dv: DataView;

  constructor(u8: Uint8Array) {
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  }

  reset(): this {
    this.pos = 0;
    return this;
  }

  value(): KValue {
    const tag = this.u8[this.pos++];
    switch (tag) {
      case T_UNDEF:
        return undefined;
      case T_NULL:
        return null;
      case T_FALSE:
        return false;
      case T_TRUE:
        return true;
      case T_INT: {
        const v = this.dv.getInt32(this.pos, true);
        this.pos += 4;
        return v;
      }
      case T_F64: {
        const v = this.dv.getFloat64(this.pos, true);
        this.pos += 8;
        return v;
      }
      case T_BIGINT: {
        const v = this.dv.getBigInt64(this.pos, true);
        this.pos += 8;
        return v;
      }
      case T_STR:
        return this.str();
      case T_BYTES: {
        const len = this.dv.getUint32(this.pos, true);
        this.pos += 4;
        this.pos += -(this.u8.byteOffset + this.pos) & 7;
        const v = this.u8.subarray(this.pos, this.pos + len);
        this.pos += len;
        return v;
      }
      case T_ARRAY: {
        const n = this.dv.getUint32(this.pos, true);
        this.pos += 4;
        const out: KValue[] = new Array(n);
        for (let i = 0; i < n; i++) out[i] = this.value();
        return out;
      }
      case T_OBJECT: {
        const n = this.dv.getUint32(this.pos, true);
        this.pos += 4;
        const out: { [key: string]: KValue } = {};
        for (let i = 0; i < n; i++) {
          const k = this.str();
          out[k] = this.value();
        }
        return out;
      }
      default:
        throw new Error(`corrupt syscall message (tag ${tag} at ${this.pos - 1})`);
    }
  }

  private str(): string {
    const len = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    const start = this.pos;
    const end = start + len;
    this.pos = end;
    const u8 = this.u8;
    // Longer, as UTF-8 below: apply() would pass more arguments than V8 takes (about 125 K; K30).
    let ascii = len <= 0x10000;
    if (ascii) {
      for (let i = start; i < end; i++) {
        if (u8[i] >= 0x80) {
          ascii = false;
          break;
        }
      }
    }
    if (ascii) {
      if (len < 64) {
        let s = '';
        for (let i = start; i < end; i++) s += String.fromCharCode(u8[i]);
        return s;
      }
      return String.fromCharCode.apply(null, u8.subarray(start, end) as unknown as number[]);
    }
    // TextDecoder refuses SharedArrayBuffer-backed views: copy first.
    return decodeOsBytes(u8.slice(start, end));
  }
}

/** UTF-8 helpers that are safe to use with SharedArrayBuffer-backed views. */
export function utf8Decode(bytes: Uint8Array): string {
  if (bytes.buffer instanceof ArrayBuffer) return textDecoder.decode(bytes);
  return textDecoder.decode(bytes.slice());
}

export function utf8Encode(s: string): Uint8Array {
  return textEncoder.encode(s);
}

/**
 * Decodes OS byte strings (paths, filenames, argv/env) as UTF-8 with PEP 383
 * surrogateescape: invalid UTF-8 bytes 0x80..0xff become lone surrogates
 * U+DC80..U+DCFF so arbitrary Linux filenames round-trip without colliding.
 */
export function decodeOsBytes(bytes: Uint8Array): string {
  const src = bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice();
  try {
    return fatalTextDecoder.decode(src);
  } catch {
    let out = '';
    const n = src.byteLength;
    for (let i = 0; i < n; ) {
      const b0 = src[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i++;
      } else if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < n && (src[i + 1] & 0xc0) === 0x80) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (src[i + 1] & 0x3f));
        i += 2;
      } else if (
        b0 >= 0xe0 &&
        b0 <= 0xef &&
        i + 2 < n &&
        (src[i + 1] & 0xc0) === 0x80 &&
        (src[i + 2] & 0xc0) === 0x80 &&
        !(b0 === 0xe0 && src[i + 1] < 0xa0) &&
        !(b0 === 0xed && src[i + 1] >= 0xa0)
      ) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((src[i + 1] & 0x3f) << 6) | (src[i + 2] & 0x3f));
        i += 3;
      } else if (
        b0 >= 0xf0 &&
        b0 <= 0xf4 &&
        i + 3 < n &&
        (src[i + 1] & 0xc0) === 0x80 &&
        (src[i + 2] & 0xc0) === 0x80 &&
        (src[i + 3] & 0xc0) === 0x80 &&
        !(b0 === 0xf0 && src[i + 1] < 0x90) &&
        !(b0 === 0xf4 && src[i + 1] >= 0x90)
      ) {
        const cp = ((b0 & 0x07) << 18) | ((src[i + 1] & 0x3f) << 12) | ((src[i + 2] & 0x3f) << 6) | (src[i + 3] & 0x3f);
        out += String.fromCodePoint(cp);
        i += 4;
      } else {
        out += String.fromCharCode(0xdc00 | b0);
        i++;
      }
    }
    return out;
  }
}

/** Byte length of `encodeOsBytes(s)`. */
export function osBytesLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else if (c >= 0xdc80 && c <= 0xdcff) n += 1;
    else n += 3;
  }
  return n;
}

/** Encodes a string from `decodeOsBytes()` back to exact OS bytes. */
export function encodeOsBytes(s: string): Uint8Array {
  if (s.isWellFormed()) return textEncoder.encode(s);
  const out = new Uint8Array(osBytesLength(s));
  let p = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) {
      out[p++] = c;
    } else if (c < 0x800) {
      out[p++] = 0xc0 | (c >> 6);
      out[p++] = 0x80 | (c & 0x3f);
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      const cp = 0x10000 + ((c - 0xd800) << 10) + (s.charCodeAt(++i) - 0xdc00);
      out[p++] = 0xf0 | (cp >> 18);
      out[p++] = 0x80 | ((cp >> 12) & 0x3f);
      out[p++] = 0x80 | ((cp >> 6) & 0x3f);
      out[p++] = 0x80 | (cp & 0x3f);
    } else if (c >= 0xdc80 && c <= 0xdcff) {
      out[p++] = c - 0xdc00;
    } else if (c >= 0xd800 && c <= 0xdfff) {
      out[p++] = 0xef;
      out[p++] = 0xbf;
      out[p++] = 0xbd;
    } else {
      out[p++] = 0xe0 | (c >> 12);
      out[p++] = 0x80 | ((c >> 6) & 0x3f);
      out[p++] = 0x80 | (c & 0x3f);
    }
  }
  return out;
}
