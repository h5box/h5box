// Compact binary encoding for syscall requests and responses that travel
// through a SharedArrayBuffer channel between a process worker and the kernel.
//
// Values are plain data: numbers, bigints, strings, byte arrays, arrays and
// string-keyed objects. Byte arrays are decoded as *views* into the channel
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
const T_BYTES = 7;
const T_ARRAY = 8;
const T_OBJECT = 9;
const T_BIGINT = 10;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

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
      this.need(5 + v.byteLength);
      this.u8[this.pos++] = T_BYTES;
      this.dv.setUint32(this.pos, v.byteLength, true);
      this.pos += 4;
      this.u8.set(v, this.pos);
      this.pos += v.byteLength;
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
      const tail = textEncoder.encode(i === 0 ? s : s.slice(i));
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
    let ascii = true;
    for (let i = start; i < end; i++) {
      if (u8[i] >= 0x80) {
        ascii = false;
        break;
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
    return textDecoder.decode(u8.slice(start, end));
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
