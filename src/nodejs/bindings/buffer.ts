// The buffer, string_decoder and encoding_binding bindings: Node's string
// encodings over bytes (node_buffer.cc, string_bytes.cc, string_decoder.cc).

import type { Binding } from '../runtime.ts';

/** Node's `enum encoding`, in order (string_decoder's `encodings`). */
export const ENCODINGS = ['ascii', 'utf8', 'base64', 'utf16le', 'latin1', 'hex', 'buffer', 'base64url'];
const ASCII = 0;
const UTF8 = 1;
const BASE64 = 2;
const UCS2 = 3;
const LATIN1 = 4;
const HEX = 5;
const BUFFER = 6;
const BASE64URL = 7;

// The host's codecs, taken when the bundle loads: Node's lib replaces the globals with its own, built on these.
const HostTextDecoder = TextDecoder;
// Node's toString('utf8') keeps a leading BOM.
const utf8 = new HostTextDecoder('utf-8', { ignoreBOM: true });
const utf8Fatal = new HostTextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** Decoding accepts both alphabets; -1 for anything else. */
const B64_VALUE = new Int8Array(256).fill(-1);
for (let i = 0; i < 64; i++) {
  B64_VALUE[B64.charCodeAt(i)] = i;
  B64_VALUE[B64URL.charCodeAt(i)] = i;
}

const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype);
const taBuffer = Object.getOwnPropertyDescriptor(TypedArrayProto, 'buffer')!.get!;
const taByteOffset = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteOffset')!.get!;
const taByteLength = Object.getOwnPropertyDescriptor(TypedArrayProto, 'byteLength')!.get!;
/** The typed array's own type name, undefined for anything else (a DataView, an ArrayBuffer). */
const taTag = Object.getOwnPropertyDescriptor(TypedArrayProto, Symbol.toStringTag)!.get!;
const dvBuffer = Object.getOwnPropertyDescriptor(DataView.prototype, 'buffer')!.get!;
const dvByteOffset = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteOffset')!.get!;
const dvByteLength = Object.getOwnPropertyDescriptor(DataView.prototype, 'byteLength')!.get!;
const abByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const sabByteLength = typeof SharedArrayBuffer === 'function' ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength')?.get : undefined;
const abDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached')?.get;
const nonDetachable = new WeakSet<ArrayBuffer>();
let detachHooked = false;

function hookDetach(): void {
  if (detachHooked) return;
  detachHooked = true;
  const proto = ArrayBuffer.prototype as unknown as Record<string, unknown>;
  for (const name of ['transfer', 'transferToFixedLength']) {
    const orig = proto[name];
    if (typeof orig !== 'function') continue;
    const fn = function (this: ArrayBuffer, ...a: unknown[]) {
      if (nonDetachable.has(this)) throw new TypeError('Cannot transfer a non-detachable ArrayBuffer');
      return orig.apply(this, a);
    };
    Object.defineProperty(fn, 'name', { value: name, configurable: true });
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true });
  }
}

export function markNonDetachable(obj: unknown, key: unknown = true): void {
  if (!(obj instanceof ArrayBuffer)) return;
  hookDetach();
  if (key === undefined) nonDetachable.delete(obj);
  else nonDetachable.add(obj);
}

export function isDetached(ab: ArrayBufferLike): boolean {
  return ab instanceof ArrayBuffer && !!abDetached?.call(ab);
}

const isShared = (ab: ArrayBufferLike): boolean => sabByteLength !== undefined && ab instanceof SharedArrayBuffer;

/** A Uint8Array (a Buffer) by its internal slot, whatever its prototype says. */
const isUint8Array = (v: unknown): v is Uint8Array => taTag.call(v) === 'Uint8Array';

/** A typed array's byteLength from its internal slot, whatever its own properties say. */
export const byteLengthOf = (u: Uint8Array): number => taByteLength.call(u);

/** The bytes of a binding call's `len` bytes at `off` in `v`: a Uint8Array as it is, else through safeBytes(). */
export function checkedBytes(v: ArrayBufferView, off: number, len: number): Uint8Array {
  const b = v instanceof Uint8Array ? v : safeBytes(v);
  if (off < 0 || len < 0 || off + len > taByteLength.call(b)) throw Object.assign(new RangeError('Out of range'), { code: 'ERR_OUT_OF_RANGE' });
  return b;
}

/** Internal-slot view extraction: ignores shadowed own getters on TypedArray/DataView/Buffer. */
export function safeBytes(v: ArrayBufferView | ArrayBuffer | SharedArrayBuffer): Uint8Array {
  if (ArrayBuffer.isView(v)) {
    const dv = v instanceof DataView;
    const ab: ArrayBufferLike = (dv ? dvBuffer : taBuffer).call(v);
    if (isDetached(ab)) return new Uint8Array(0);
    return new Uint8Array(ab, (dv ? dvByteOffset : taByteOffset).call(v), (dv ? dvByteLength : taByteLength).call(v));
  }
  if (isDetached(v)) return new Uint8Array(0);
  return new Uint8Array(v);
}

/** Species- and getter-safe copy of `u` into a fresh Uint8Array. */
export function copyBytes(u: Uint8Array): Uint8Array {
  const out = new Uint8Array(taByteLength.call(u));
  out.set(u);
  return out;
}

/** Species- and getter-safe subarray of `u` sharing its backing buffer. */
export function subBytes(u: Uint8Array, start: number, len: number): Uint8Array {
  return new Uint8Array(taBuffer.call(u), taByteOffset.call(u) + start, len);
}

/** An ArrayBuffer covering exactly `u` (zero-copy when `u` already owns the whole ArrayBuffer). */
export function ownArrayBuffer(u: Uint8Array): ArrayBuffer {
  const buf: ArrayBufferLike = taBuffer.call(u);
  const len: number = taByteLength.call(u);
  const off: number = taByteOffset.call(u);
  const bufLen: number = buf instanceof ArrayBuffer ? abByteLength.call(buf) : sabByteLength ? sabByteLength.call(buf) : buf.byteLength;
  if (off === 0 && len === bufLen && buf instanceof ArrayBuffer) return buf;
  return taBuffer.call(copyBytes(u)) as ArrayBuffer;
}

/** The bytes a view of any type covers: Node's bindings count offsets and lengths in bytes. */
export function bytes(view: ArrayBufferView): Uint8Array {
  return view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

export function utf8Decode(bytes: Uint8Array): string {
  return utf8.decode(bytes);
}

export function utf8Encode(s: string): Uint8Array {
  return encoder.encode(s);
}

/** Bytes of `s` in UTF-8, lone surrogates counting as U+FFFD. */
export function byteLengthUtf8(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function latin1(bytes: Uint8Array, mask = 0xff): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    const chunk = bytes.subarray(i, i + 8192);
    out += String.fromCharCode.apply(null, (mask === 0xff ? chunk : chunk.map((b) => b & mask)) as unknown as number[]);
  }
  return out;
}

function ucs2(bytes: Uint8Array): string {
  const n = bytes.length >> 1;
  const units = new Uint16Array(n);
  for (let i = 0; i < n; i++) units[i] = bytes[2 * i] | (bytes[2 * i + 1] << 8);
  let out = '';
  for (let i = 0; i < n; i += 8192) out += String.fromCharCode.apply(null, units.subarray(i, i + 8192) as unknown as number[]);
  return out;
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return out;
}

function base64(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + alphabet[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + (pad ? '==' : '');
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += alphabet[n >> 18] + alphabet[(n >> 12) & 63] + alphabet[(n >> 6) & 63] + (pad ? '=' : '');
  }
  return out;
}

/** Node's lenient base64 decoding: either alphabet, skips anything else, stops at '='. */
function base64Decode(s: string): Uint8Array {
  const out = new Uint8Array(Math.ceil((s.length * 3) / 4));
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 61) break; // '='
    const v = c < 256 ? B64_VALUE[c] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, n);
}

function hexDecode(s: string): Uint8Array {
  const out = new Uint8Array(s.length >> 1);
  let n = 0;
  for (; n < out.length; n++) {
    const v = parseInt(s.substr(2 * n, 2), 16);
    if (!/^[0-9a-fA-F]{2}$/.test(s.substr(2 * n, 2))) break;
    out[n] = v;
  }
  return out.subarray(0, n);
}

function latin1Encode(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function ucs2Encode(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[2 * i] = c & 0xff;
    out[2 * i + 1] = c >> 8;
  }
  return out;
}

/** Bytes of `s` in Node's encoding number `enc`. */
export function encodeString(s: string, enc: number): Uint8Array {
  switch (enc) {
    case UTF8:
    case BUFFER:
      return encoder.encode(s);
    case UCS2:
      return ucs2Encode(s);
    case BASE64:
    case BASE64URL:
      return base64Decode(s);
    case HEX:
      return hexDecode(s);
    default:
      return latin1Encode(s);
  }
}

export function decodeBytes(bytes: Uint8Array, enc: number): string {
  switch (enc) {
    case ASCII:
      return latin1(bytes, 0x7f);
    case LATIN1:
      return latin1(bytes);
    case UCS2:
      return ucs2(bytes);
    case BASE64:
      return base64(bytes, B64, true);
    case BASE64URL:
      return base64(bytes, B64URL, false);
    case HEX:
      return hex(bytes);
    default:
      return utf8.decode(bytes);
  }
}

/** Node's encoding number for an encoding name (lib normalizes names first). */
export function encodingNumber(name: unknown): number {
  const i = ENCODINGS.indexOf(String(name ?? 'utf8').toLowerCase().replace('-', ''));
  if (i >= 0) return i;
  return name === 'binary' ? LATIN1 : name === 'ucs2' || name === 'ucs-2' || name === 'utf-16le' ? UCS2 : UTF8;
}

function view(b: ArrayBufferView): Uint8Array {
  return b instanceof Uint8Array ? b : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

/** IndexOfOffset in node_buffer.cc. */
function startOffset(length: number, offset: number, needle: number, forward: boolean): number {
  if (offset < 0) {
    if (offset + length >= 0) return length + offset;
    if (forward || needle === 0) return 0;
    return -1;
  }
  if (offset + needle <= length) return offset;
  if (needle === 0) return length;
  if (forward) return -1;
  return length - 1;
}

function search(hay: Uint8Array, needle: Uint8Array, offset: number, forward: boolean, step = 1): number {
  const start = startOffset(hay.length, offset, needle.length, forward);
  if (needle.length === 0) return start;
  if (hay.length === 0 || start < 0 || hay.length < needle.length) return -1;
  const matches = (at: number): boolean => {
    for (let j = 0; j < needle.length; j++) if (hay[at + j] !== needle[j]) return false;
    return true;
  };
  if (forward) {
    for (let i = start; i + needle.length <= hay.length; i++) if (i % step === 0 && matches(i)) return i;
  } else {
    for (let i = Math.min(start, hay.length - needle.length); i >= 0; i--) if (i % step === 0 && matches(i)) return i;
  }
  return -1;
}

export function createBufferBinding(): Binding {
  const slice = (enc: number) => (buf: ArrayBufferView, start?: number, end?: number) => {
    const b = view(buf);
    const s = start === undefined ? 0 : Math.max(0, Math.min(start | 0, b.length));
    const e = end === undefined ? b.length : Math.max(s, Math.min(end | 0, b.length));
    return decodeBytes(b.subarray(s, e), enc);
  };
  const write = (enc: number) => (buf: ArrayBufferView, s: string, offset = 0, length?: number) => {
    const b = view(buf);
    const room = Math.min(length ?? b.length - offset, b.length - offset);
    if (room <= 0) return 0;
    if (enc === UTF8) return encoder.encodeInto(s, b.subarray(offset, offset + room)).written;
    let bytes = encodeString(s, enc);
    if (enc === UCS2 && bytes.length > room) bytes = bytes.subarray(0, room & ~1);
    const n = Math.min(bytes.length, room);
    b.set(bytes.subarray(0, n), offset);
    return n;
  };
  return {
    kMaxLength: 2 ** 53 - 1,
    kStringMaxLength: (1 << 29) - 24,
    mask(source: ArrayBufferView, output: ArrayBufferView, offset: number, length: number, maskValue: number): boolean {
      if ((output.buffer as { immutable?: boolean }).immutable) return false;
      if (length === 0) return true;
      const src = new Uint8Array(source.buffer, source.byteOffset, length);
      const dst = new Uint8Array(output.buffer, output.byteOffset + offset, length);
      const m0 = maskValue & 0xff;
      const m1 = (maskValue >>> 8) & 0xff;
      const m2 = (maskValue >>> 16) & 0xff;
      const m3 = (maskValue >>> 24) & 0xff;
      const dstStart = output.byteOffset + offset;
      // Overlapping forward copy (dst starts inside src): iterate backward to preserve unread source bytes.
      if (source.buffer === output.buffer && dstStart > source.byteOffset && dstStart < source.byteOffset + length) {
        for (let i = length - 1; i >= 0; i--) {
          const r = i & 3;
          dst[i] = src[i] ^ (r === 0 ? m0 : r === 1 ? m1 : r === 2 ? m2 : m3);
        }
      } else {
        let i = 0;
        const limit = length - 3;
        for (; i < limit; i += 4) {
          dst[i] = src[i] ^ m0;
          dst[i + 1] = src[i + 1] ^ m1;
          dst[i + 2] = src[i + 2] ^ m2;
          dst[i + 3] = src[i + 3] ^ m3;
        }
        for (; i < length; i++) {
          const r = i & 3;
          dst[i] = src[i] ^ (r === 0 ? m0 : r === 1 ? m1 : r === 2 ? m2 : m3);
        }
      }
      return true;
    },
    atob(input: string): string | number {
      const s = input.replace(/[\t\n\f\r ]/g, '');
      let body = s.length % 4 === 0 ? s.replace(/==?$/, '') : s;
      if (/[^A-Za-z0-9+/]/.test(body)) return -2;
      if (body.length % 4 === 1) return -1;
      body = body.replace(/=+$/, '');
      return latin1(base64Decode(body));
    },
    btoa(input: string): string | number {
      for (let i = 0; i < input.length; i++) if (input.charCodeAt(i) > 0xff) return -1;
      return base64(latin1Encode(input), B64, true);
    },
    setBufferPrototype() {},
    setDetachKey(obj: unknown, key: unknown) {
      markNonDetachable(obj, key);
    },
    createUnsafeArrayBuffer: (size: number) => new ArrayBuffer(size),
    arrayBufferAlignedOffset: (_ab: ArrayBuffer, _alignment: number) => 0,
    byteLengthUtf8,
    stringLengthUtf8(v: ArrayBufferView | ArrayBuffer | SharedArrayBuffer): number {
      const b = safeBytes(v);
      return utf8.decode(b.buffer instanceof SharedArrayBuffer ? new Uint8Array(b) : b).length;
    },
    asciiSlice: slice(ASCII),
    base64Slice: slice(BASE64),
    base64urlSlice: slice(BASE64URL),
    latin1Slice: slice(LATIN1),
    hexSlice: slice(HEX),
    ucs2Slice: slice(UCS2),
    utf8Slice: slice(UTF8),
    asciiWriteStatic: write(LATIN1),
    latin1WriteStatic: write(LATIN1),
    utf8WriteStatic: write(UTF8),
    base64Write: write(BASE64),
    base64urlWrite: write(BASE64URL),
    hexWrite: write(HEX),
    ucs2Write: write(UCS2),
    copy(source: ArrayBufferView, target: ArrayBufferView, targetStart: number, sourceStart: number, nb: number) {
      const t = view(target);
      t.set(view(source).subarray(sourceStart, sourceStart + nb), targetStart);
      return nb;
    },
    copyArrayBuffer(dest: ArrayBuffer, destOffset: number, src: ArrayBuffer, srcOffset: number, len: number) {
      new Uint8Array(dest, destOffset, len).set(new Uint8Array(src, srcOffset, len));
    },
    compare(a: ArrayBufferView, b: ArrayBufferView) {
      return compareBytes(view(a), view(b));
    },
    compareOffset(source: ArrayBufferView, target: ArrayBufferView, targetStart: number, sourceStart: number, targetEnd: number, sourceEnd: number) {
      return compareBytes(view(source).subarray(sourceStart, sourceEnd), view(target).subarray(targetStart, targetEnd));
    },
    fill(buf: ArrayBufferView, value: unknown, offset: number, end: number, encoding?: string) {
      const b = view(buf);
      if (offset < 0 || end < 0) {
        throw Object.assign(new RangeError('Index out of range'), { code: 'ERR_OUT_OF_RANGE' });
      }
      if (offset > end || end > b.length) return -2;
      let bytes: Uint8Array;
      if (typeof value === 'string') bytes = encodeString(value, encodingNumber(encoding));
      else if (ArrayBuffer.isView(value)) bytes = view(value);
      else {
        b.fill(Number(value) & 255, offset, end);
        return undefined;
      }
      if (bytes.length === 0) return -1;
      for (let i = offset; i < end; i += bytes.length) b.set(bytes.subarray(0, Math.min(bytes.length, end - i)), i);
      return undefined;
    },
    indexOfString(buf: ArrayBufferView, val: string, offset: number, enc: number, forward: boolean) {
      return search(view(buf), encodeString(val, enc), offset, forward, enc === UCS2 ? 2 : 1);
    },
    indexOfBuffer(buf: ArrayBufferView, val: ArrayBufferView, offset: number, enc: number, forward: boolean) {
      return search(view(buf), view(val), offset, forward, enc === UCS2 ? 2 : 1);
    },
    indexOfNumber(buf: ArrayBufferView, val: number, offset: number, forward: boolean) {
      return search(view(buf), new Uint8Array([val & 255]), offset, forward);
    },
    swap16: (buf: ArrayBufferView) => swap(view(buf), 2),
    swap32: (buf: ArrayBufferView) => swap(view(buf), 4),
    swap64: (buf: ArrayBufferView) => swap(view(buf), 8),
    // TextDecoder reads the view's internal slots (a detached one decodes as empty); engines that refuse
    // shared memory get a copy of it.
    isUtf8(v: ArrayBufferView | ArrayBuffer) {
      try {
        utf8Fatal.decode(v);
        return true;
      } catch {
        if (!isShared(taTag.call(v) !== undefined ? taBuffer.call(v) : v)) return false;
      }
      try {
        utf8Fatal.decode(copyBytes(safeBytes(v)));
        return true;
      } catch {
        return false;
      }
    },
    isAscii(v: ArrayBufferView | ArrayBuffer) {
      // A short Buffer is walked as it is. Past that a fresh view pays for itself: its own length bounds the
      // loop, so V8 drops the bounds check of each read (a Buffer's own length may lie).
      const n: number = isUint8Array(v) ? taByteLength.call(v) : -1;
      if (n >= 0 && n < 256) {
        for (let i = 0; i < n; i++) if ((v as Uint8Array)[i] >= 0x80) return false;
        return true;
      }
      const b = safeBytes(v);
      for (let i = 0; i < b.length; i++) if (b[i] >= 0x80) return false;
      return true;
    },
    isLatin1: (s: string) => !/[^\u0000-ÿ]/.test(s),
  };
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

function swap(b: Uint8Array, size: number): Uint8Array {
  for (let i = 0; i + size <= b.length; i += size) b.subarray(i, i + size).reverse();
  return b;
}

// --- string_decoder ------------------------------------------------------------------

// The decoder's state lives in a Buffer the lib allocates (kSize bytes).
const kIncompleteCharactersStart = 0;
const kIncompleteCharactersEnd = 4;
const kMissingBytes = 4;
const kBufferedBytes = 5;
const kEncodingField = 6;
const kNumFields = 7;

/** How many bytes a sequence starting with `b` needs in all, in `enc`; 0: complete on its own. */
function charLength(b: number, enc: number): number {
  if (enc === UTF8) return b >= 0xf0 && b <= 0xf4 ? 4 : b >= 0xe0 ? 3 : b >= 0xc2 && b < 0xe0 ? 2 : 1;
  if (enc === UCS2) return 2;
  return 3; // base64: groups of three bytes
}

export function createStringDecoderBinding(): Binding {
  const decodeComplete = (bytes: Uint8Array, enc: number): string => decodeBytes(bytes, enc === BUFFER ? UTF8 : enc);
  /** Splits off an incomplete character at the end of `bytes`. */
  const incompleteTail = (bytes: Uint8Array, enc: number): number => {
    if (enc === UTF8) {
      for (let back = 1; back <= Math.min(3, bytes.length); back++) {
        const b = bytes[bytes.length - back];
        if ((b & 0xc0) === 0x80) continue;
        const need = charLength(b, enc);
        return need > back ? back : 0;
      }
      return 0;
    }
    if (enc === UCS2) {
      if (bytes.length & 1) return 1;
      if (bytes.length >= 2) {
        const unit = bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8);
        if (unit >= 0xd800 && unit <= 0xdbff) return 2;
      }
      return 0;
    }
    if (enc === BASE64 || enc === BASE64URL) return bytes.length % 3;
    return 0;
  };
  return {
    encodings: ENCODINGS,
    kIncompleteCharactersStart,
    kIncompleteCharactersEnd,
    kMissingBytes,
    kBufferedBytes,
    kEncodingField,
    kNumFields,
    kSize: 7,
    decode(state: Uint8Array, chunk: ArrayBufferView): string {
      const enc = state[kEncodingField];
      let bytes = view(chunk);
      if (enc !== UTF8 && enc !== UCS2 && enc !== BASE64 && enc !== BASE64URL && enc !== BUFFER) {
        return decodeComplete(bytes, enc);
      }
      const buffered = state[kBufferedBytes];
      if (enc === UCS2 && buffered > 0 && bytes.length < state[kMissingBytes]) {
        state.set(bytes, kIncompleteCharactersStart + buffered);
        state[kBufferedBytes] = buffered + bytes.length;
        state[kMissingBytes] -= bytes.length;
        return '';
      }
      if (buffered > 0) {
        const joined = new Uint8Array(buffered + bytes.length);
        joined.set(state.subarray(kIncompleteCharactersStart, kIncompleteCharactersStart + buffered));
        joined.set(bytes, buffered);
        bytes = joined;
      }
      const tail = incompleteTail(bytes, enc === BUFFER ? UTF8 : enc);
      const keep = bytes.subarray(bytes.length - tail);
      state.set(keep, kIncompleteCharactersStart);
      state[kBufferedBytes] = tail;
      state[kMissingBytes] = tail > 0 ? (enc === UCS2 ? (tail === 2 ? 2 : 1) : charLength(keep[0], enc === BUFFER ? UTF8 : enc) - tail) : 0;
      return decodeComplete(bytes.subarray(0, bytes.length - tail), enc);
    },
    flush(state: Uint8Array): string {
      const enc = state[kEncodingField];
      const n = state[kBufferedBytes];
      state[kBufferedBytes] = 0;
      state[kMissingBytes] = 0;
      if (n === 0) return '';
      const rest = state.slice(kIncompleteCharactersStart, kIncompleteCharactersStart + n);
      if (enc === UCS2) return decodeBytes(rest.subarray(0, n & ~1), UCS2);
      return decodeComplete(rest, enc);
    },
  };
}

// --- encoding_binding (TextEncoder / TextDecoder for UTF-8) ---------------------------

export function createEncodingBinding(): Binding {
  const encodeIntoResults = new Uint32Array(2);
  return {
    encodeIntoResults,
    encodeUtf8String: (s: string) => encoder.encode(s),
    encodeInto(source: string, dest: Uint8Array) {
      const r = encoder.encodeInto(source, dest);
      encodeIntoResults[0] = r.read;
      encodeIntoResults[1] = r.written;
    },
    decodeUTF8(input: ArrayBufferView | ArrayBuffer, ignoreBOM: boolean, fatal: boolean): string {
      const bytes = ArrayBuffer.isView(input) ? view(input) : new Uint8Array(input);
      return new HostTextDecoder('utf-8', { ignoreBOM, fatal }).decode(bytes);
    },
    toASCII: (s: string) => s,
    toUnicode: (s: string) => s,
  };
}
