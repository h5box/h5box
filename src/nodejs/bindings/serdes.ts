// V8's value serialization format (v8/src/objects/value-serializer.cc,
// version 15) in JavaScript: what v8.serialize() and v8.deserialize() use
// (the serdes binding), and the form messages between threads take
// (messaging.ts), as in Node. The byte layout is V8's, so data written by
// Node's v8.serialize() reads here and the other way round.
//
// What JavaScript cannot see is approximated: arrays are written densely
// when they have no holes (V8 goes by its elements kind), errors are told by
// their string tag, and views on resizable buffers are not written as
// length-tracking.

import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { decodeBytes, encodeString, encodingNumber, utf8Decode } from './buffer.ts';

const VERSION = 15;
const LATIN1 = encodingNumber('latin1');
const UTF16LE = encodingNumber('utf16le');
const objectKeys = Object.keys;

const tag = (c: string): number => c.charCodeAt(0);
const TAG = {
  version: 0xff,
  padding: 0,
  verifyObjectCount: tag('?'),
  hole: tag('-'),
  undefined: tag('_'),
  null: tag('0'),
  true: tag('T'),
  false: tag('F'),
  int32: tag('I'),
  uint32: tag('U'),
  double: tag('N'),
  bigint: tag('Z'),
  utf8String: tag('S'),
  oneByteString: tag('"'),
  twoByteString: tag('c'),
  reference: tag('^'),
  beginObject: tag('o'),
  endObject: tag('{'),
  beginSparseArray: tag('a'),
  endSparseArray: tag('@'),
  beginDenseArray: tag('A'),
  endDenseArray: tag('$'),
  date: tag('D'),
  trueObject: tag('y'),
  falseObject: tag('x'),
  numberObject: tag('n'),
  bigintObject: tag('z'),
  stringObject: tag('s'),
  regexp: tag('R'),
  beginMap: tag(';'),
  endMap: tag(':'),
  beginSet: tag("'"),
  endSet: tag(','),
  arrayBuffer: tag('B'),
  immutableArrayBuffer: tag('C'),
  resizableArrayBuffer: tag('~'),
  arrayBufferTransfer: tag('t'),
  arrayBufferView: tag('V'),
  sharedArrayBuffer: tag('u'),
  wasmModuleTransfer: tag('w'),
  hostObject: tag('\\'),
  error: tag('r'),
};

/** ArrayBufferViewTag, by the view's string tag. */
const VIEW_TAGS: Record<string, string> = {
  Int8Array: 'b', Uint8Array: 'B', Uint8ClampedArray: 'C', Int16Array: 'w', Uint16Array: 'W', Int32Array: 'd',
  Uint32Array: 'D', Float16Array: 'h', Float32Array: 'f', Float64Array: 'F', BigInt64Array: 'q',
  BigUint64Array: 'Q', DataView: '?',
};
const VIEW_TYPES = Object.fromEntries(Object.entries(VIEW_TAGS).map(([name, t]) => [tag(t), name]));

/** ErrorTag. */
const ERR_PROTOTYPES: Record<string, string> = {
  EvalError: 'E', RangeError: 'R', ReferenceError: 'F', SyntaxError: 'S', TypeError: 'T', URIError: 'U',
};
const ERR_CTORS = Object.fromEntries(Object.entries(ERR_PROTOTYPES).map(([name, t]) => [tag(t), name]));
const ERR_MESSAGE = tag('m');
const ERR_CAUSE = tag('c');
const ERR_STACK = tag('s');
const ERR_END = tag('.');

/** JSRegExp::Flags bits, in order. */
const REGEXP_FLAGS = 'gimyusvd';
const REGEXP_BITS: Record<string, number> = { g: 1, i: 2, m: 4, y: 8, u: 16, s: 32, d: 128, v: 256 };

/** Built-ins V8 refuses to clone (no JavaScript-visible state to copy). */
const UNCLONEABLE = new Set([
  'Promise', 'WeakMap', 'WeakSet', 'WeakRef', 'FinalizationRegistry', 'Generator', 'AsyncGenerator',
  'Map Iterator', 'Set Iterator', 'Array Iterator', 'String Iterator', 'RegExp String Iterator', 'Arguments',
]);

const toTag = (v: unknown): string => Object.prototype.toString.call(v).slice(8, -1);
const hasOwn = (o: object, k: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(o, k);
const brand = (method: (this: unknown) => unknown) => (v: unknown): boolean => {
  try {
    method.call(v);
    return true;
  } catch {
    return false;
  }
};
const byteLengthOf = (proto: object): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(proto, 'byteLength')!.get as (this: unknown) => unknown;
export const isArrayBuffer = brand(byteLengthOf(ArrayBuffer.prototype));
export const isSharedArrayBuffer = brand(byteLengthOf(SharedArrayBuffer.prototype));
const isDate = brand(Date.prototype.getTime);
const isRegExp = brand(Object.getOwnPropertyDescriptor(RegExp.prototype, 'source')!.get as () => unknown);
const isMap = brand(Map.prototype.has as () => unknown);
const isSet = brand(Set.prototype.has as () => unknown);
const isBooleanObject = brand(Boolean.prototype.valueOf);
const isNumberObject = brand(Number.prototype.valueOf);
const isStringObject = brand(String.prototype.valueOf);
const isBigIntObject = brand(BigInt.prototype.valueOf);
const isSymbolObject = brand(Symbol.prototype.valueOf);
const errorIsError = (Error as unknown as { isError?: (v: unknown) => boolean }).isError;
const isError = (v: object): boolean => (errorIsError ? errorIsError(v) : toTag(v) === 'Error');

/** A canonical array index ("0", "1", ...) is written as a number, as V8 keeps it. */
function propertyKey(key: string): string | number {
  if (key === '0') return 0;
  if (!/^[1-9]\d{0,9}$/.test(key)) return key;
  const n = Number(key);
  return n < 2 ** 32 - 1 ? n : key;
}

/** How a value looks in V8's "could not be cloned" messages. */
export function describe(v: unknown): string {
  if (typeof v === 'function') return Function.prototype.toString.call(v);
  if (typeof v === 'symbol') return v.toString();
  if (typeof v === 'object' && v !== null) {
    const ctor = (v as AnyObject).constructor;
    return `#<${typeof ctor === 'function' && ctor.name ? ctor.name : 'Object'}>`;
  }
  return String(v);
}

/** What a serializer asks of its user (ValueSerializer::Delegate). */
export interface SerializeDelegate {
  /** Objects written by writeHostObject() rather than by their properties. */
  isHostObject(obj: object): boolean;
  writeHostObject(ser: ValueSerializer, obj: object): void;
  sharedArrayBufferId(sab: SharedArrayBuffer): number;
  /** WebAssembly modules and memories, which only the host can carry. */
  hostCarriedId?(obj: object): number;
  /** The error to throw for a value that cannot be written. */
  cloneError(message: string): unknown;
}

export interface DeserializeDelegate {
  readHostObject(des: ValueDeserializer): object;
  /** A SharedArrayBuffer by the id its serializer gave it; else transferArrayBuffer()'s. */
  sharedArrayBuffer?(id: number): SharedArrayBuffer | undefined;
  hostCarried?(id: number): object;
}

export class ValueSerializer {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private pos = 0;
  private readonly ids = new Map<object, number>();
  private nextId = 0;
  private readonly transfers = new Map<ArrayBuffer, number>();
  private readonly delegate: SerializeDelegate;
  /** Node's v8.serialize() writes typed arrays and Buffers itself (DefaultSerializer). */
  viewsAsHostObjects = false;

  constructor(delegate: SerializeDelegate) {
    this.delegate = delegate;
  }

  /** The bytes written so far, which the serializer gives up. */
  release(): Uint8Array {
    const out = this.buf.subarray(0, this.pos);
    this.buf = new Uint8Array(256);
    this.view = new DataView(this.buf.buffer);
    this.pos = 0;
    return out;
  }

  private reserve(n: number): number {
    const at = this.pos;
    if (at + n > this.buf.length) {
      const grown = new Uint8Array(Math.max(at + n, this.buf.length * 2) + 64);
      grown.set(this.buf.subarray(0, at));
      this.buf = grown;
      this.view = new DataView(grown.buffer);
    }
    this.pos = at + n;
    return at;
  }

  writeHeader(): void {
    this.writeByte(TAG.version);
    this.writeVarint(VERSION);
  }

  writeByte(b: number): void {
    const at = this.reserve(1);
    this.buf[at] = b;
  }

  /** An unsigned integer below 2^53, 7 bits a byte. */
  writeVarint(n: number): void {
    while (n >= 0x80) {
      this.writeByte((n & 0x7f) | 0x80);
      n = Math.floor(n / 128);
    }
    this.writeByte(n);
  }

  writeUint32(n: number): void {
    this.writeVarint(n >>> 0);
  }

  writeUint64(hi: number, lo: number): void {
    let v = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
    while (v >= 0x80n) {
      this.writeByte(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.writeByte(Number(v));
  }

  writeDouble(d: number): void {
    const at = this.reserve(8);
    this.view.setFloat64(at, d, true);
  }

  writeRawBytes(bytes: Uint8Array): void {
    const at = this.reserve(bytes.length);
    this.buf.set(bytes, at);
  }

  transferArrayBuffer(id: number, ab: ArrayBuffer): void {
    this.transfers.set(ab, id);
  }

  private fail(message: string): never {
    throw this.delegate.cloneError(message);
  }

  writeValue(v: unknown): boolean {
    switch (typeof v) {
      case 'undefined':
        this.writeByte(TAG.undefined);
        break;
      case 'boolean':
        this.writeByte(v ? TAG.true : TAG.false);
        break;
      case 'number':
        if ((v | 0) === v && !Object.is(v, -0)) {
          this.writeByte(TAG.int32);
          this.writeVarint(((v << 1) ^ (v >> 31)) >>> 0);
        } else {
          this.writeByte(TAG.double);
          this.writeDouble(v);
        }
        break;
      case 'bigint':
        this.writeByte(TAG.bigint);
        this.writeBigInt(v);
        break;
      case 'string':
        this.writeString(v);
        break;
      case 'symbol':
        this.fail(`${describe(v)} could not be cloned.`);
        break;
      default:
        if (v === null) this.writeByte(TAG.null);
        else this.writeObject(v as object);
    }
    return true;
  }

  private writeBigInt(v: bigint): void {
    const negative = v < 0n;
    let mag = negative ? -v : v;
    const digits: bigint[] = [];
    while (mag > 0n) {
      digits.push(mag & 0xffffffffffffffffn);
      mag >>= 64n;
    }
    this.writeVarint(digits.length * 16 + (negative ? 1 : 0));
    const at = this.reserve(digits.length * 8);
    digits.forEach((d, i) => this.view.setBigUint64(at + 8 * i, d, true));
  }

  private writeString(s: string): void {
    if (!/[^\u0000-ÿ]/.test(s)) {
      this.writeByte(TAG.oneByteString);
      this.writeVarint(s.length);
      this.writeRawBytes(encodeString(s, LATIN1));
      return;
    }
    const byteLength = s.length * 2;
    // Readers expect two-byte strings aligned to two bytes.
    let varintSize = 1;
    for (let n = byteLength; n >= 0x80; n = Math.floor(n / 128)) varintSize++;
    if ((this.pos + 1 + varintSize) & 1) this.writeByte(TAG.padding);
    this.writeByte(TAG.twoByteString);
    this.writeVarint(byteLength);
    this.writeRawBytes(encodeString(s, UTF16LE));
  }

  private writeObject(obj: object): void {
    const seen = this.ids.get(obj);
    if (seen !== undefined) {
      this.writeByte(TAG.reference);
      this.writeVarint(seen);
      return;
    }
    // A view writes its buffer first, before taking its own id (V8 does too).
    const isView = ArrayBuffer.isView(obj);
    if (isView && !this.viewsAsHostObjects) this.writeObject((obj as ArrayBufferView).buffer);
    this.ids.set(obj, this.nextId++);
    if (typeof obj === 'function') this.fail(`${describe(obj)} could not be cloned.`);
    if (Array.isArray(obj)) return this.writeArray(obj);
    if (isView) return this.viewsAsHostObjects ? this.writeHostObject(obj) : this.writeView(obj as ArrayBufferView);
    // The string tag says what a built-in may be (cheaply); a brand check confirms it.
    const t = toTag(obj);
    switch (t) {
      case 'ArrayBuffer':
        if (isArrayBuffer(obj)) return this.writeArrayBuffer(obj as ArrayBuffer);
        break;
      case 'SharedArrayBuffer':
        if (!isSharedArrayBuffer(obj)) break;
        this.writeByte(TAG.sharedArrayBuffer);
        this.writeVarint(this.delegate.sharedArrayBufferId(obj as SharedArrayBuffer));
        return;
      case 'Date':
        if (!isDate(obj)) break;
        this.writeByte(TAG.date);
        this.writeDouble((obj as Date).getTime());
        return;
      case 'RegExp': {
        if (!isRegExp(obj)) break;
        const re = obj as RegExp;
        this.writeByte(TAG.regexp);
        this.writeString(re.source);
        this.writeVarint([...re.flags].reduce((bits, f) => bits | (REGEXP_BITS[f] ?? 0), 0));
        return;
      }
      case 'Map':
        if (isMap(obj)) return this.writeCollection([...(obj as Map<unknown, unknown>)].flat(), TAG.beginMap, TAG.endMap);
        break;
      case 'Set':
        if (isSet(obj)) return this.writeCollection([...(obj as Set<unknown>)], TAG.beginSet, TAG.endSet);
        break;
      case 'Boolean':
        if (isBooleanObject(obj)) return this.writeByte((obj as Boolean).valueOf() ? TAG.trueObject : TAG.falseObject);
        break;
      case 'Number':
        if (!isNumberObject(obj)) break;
        this.writeByte(TAG.numberObject);
        this.writeDouble((obj as Number).valueOf());
        return;
      case 'BigInt':
        if (!isBigIntObject(obj)) break;
        this.writeByte(TAG.bigintObject);
        this.writeBigInt((obj as BigInt).valueOf());
        return;
      case 'String':
        if (!isStringObject(obj)) break;
        this.writeByte(TAG.stringObject);
        this.writeString((obj as String).valueOf());
        return;
      case 'Symbol':
        if (isSymbolObject(obj)) this.fail(`${describe(obj)} could not be cloned.`);
        break;
      case 'WebAssembly.Module':
      case 'WebAssembly.Memory':
        if (!this.delegate.hostCarriedId) this.fail(`${describe(obj)} could not be cloned.`);
        this.writeByte(TAG.wasmModuleTransfer);
        this.writeVarint(this.delegate.hostCarriedId(obj));
        return;
    }
    if (this.delegate.isHostObject(obj)) return this.writeHostObject(obj);
    if (t === 'Error' && isError(obj)) return this.writeError(obj as Error);
    if (UNCLONEABLE.has(t)) this.fail(`${describe(obj)} could not be cloned.`);
    this.writeByte(TAG.beginObject);
    const n = this.writeProperties(obj, objectKeys(obj));
    this.writeByte(TAG.endObject);
    this.writeVarint(n);
  }

  private writeHostObject(obj: object): void {
    this.writeByte(TAG.hostObject);
    this.delegate.writeHostObject(this, obj);
  }

  private writeProperties(obj: object, keys: string[]): number {
    let n = 0;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      // A getter may have removed it meanwhile.
      if (!hasOwn(obj, key)) continue;
      const value = (obj as AnyObject)[key];
      this.writeValue(propertyKey(key));
      this.writeValue(value);
      n++;
    }
    return n;
  }

  private writeArray(arr: unknown[]): void {
    const length = arr.length;
    let dense = true;
    for (let i = 0; i < length && dense; i++) dense = hasOwn(arr, i);
    if (!dense) {
      this.writeByte(TAG.beginSparseArray);
      this.writeVarint(length);
      const n = this.writeProperties(arr, objectKeys(arr));
      this.writeByte(TAG.endSparseArray);
      this.writeVarint(n);
      this.writeVarint(length);
      return;
    }
    this.writeByte(TAG.beginDenseArray);
    this.writeVarint(length);
    for (let i = 0; i < length; i++) {
      if (hasOwn(arr, i)) this.writeValue(arr[i]);
      else this.writeByte(TAG.hole);
    }
    const n = this.writeProperties(arr, objectKeys(arr).filter((k) => typeof propertyKey(k) === 'string'));
    this.writeByte(TAG.endDenseArray);
    this.writeVarint(n);
    this.writeVarint(length);
  }

  /** A map's keys and values, or a set's values: copied first, as getters reached while writing could change them. */
  private writeCollection(items: unknown[], begin: number, end: number): void {
    this.writeByte(begin);
    for (let i = 0; i < items.length; i++) this.writeValue(items[i]);
    this.writeByte(end);
    this.writeVarint(items.length);
  }

  private writeArrayBuffer(ab: ArrayBuffer): void {
    const id = this.transfers.get(ab);
    if (id !== undefined) {
      this.writeByte(TAG.arrayBufferTransfer);
      this.writeVarint(id);
      return;
    }
    if ((ab as unknown as { detached?: boolean }).detached) this.fail('An ArrayBuffer is detached and could not be cloned.');
    const resizable = (ab as unknown as { resizable?: boolean }).resizable;
    this.writeByte(resizable ? TAG.resizableArrayBuffer : TAG.arrayBuffer);
    this.writeVarint(ab.byteLength);
    if (resizable) this.writeVarint((ab as unknown as { maxByteLength: number }).maxByteLength);
    this.writeRawBytes(new Uint8Array(ab));
  }

  private writeView(view: ArrayBufferView): void {
    const subtag = VIEW_TAGS[toTag(view)];
    if (!subtag) this.fail(`${describe(view)} could not be cloned.`);
    this.writeByte(TAG.arrayBufferView);
    this.writeByte(tag(subtag));
    this.writeVarint(view.byteOffset);
    this.writeVarint(view.byteLength);
    this.writeVarint(0);
  }

  private writeError(err: Error): void {
    const message = Object.getOwnPropertyDescriptor(err, 'message');
    const cause = Object.getOwnPropertyDescriptor(err, 'cause');
    this.writeByte(TAG.error);
    const proto = ERR_PROTOTYPES[String(err.name)];
    if (proto) this.writeByte(tag(proto));
    if (message && 'value' in message) {
      this.writeByte(ERR_MESSAGE);
      this.writeString(String(message.value));
    }
    const stack = err.stack;
    if (typeof stack === 'string') {
      this.writeByte(ERR_STACK);
      this.writeString(stack);
    }
    if (cause && 'value' in cause) {
      this.writeByte(ERR_CAUSE);
      this.writeValue(cause.value);
    }
    this.writeByte(ERR_END);
  }
}

/** Thrown for data that is not in the format. */
function invalid(): never {
  throw new Error('Unable to deserialize cloned data.');
}

export class ValueDeserializer {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;
  private version = 0;
  private readonly objects = new Map<number, unknown>();
  private nextId = 0;
  private readonly transfers = new Map<number, ArrayBuffer | SharedArrayBuffer>();
  private readonly delegate: DeserializeDelegate;

  constructor(bytes: Uint8Array, delegate: DeserializeDelegate) {
    // A plain view: a Buffer's slice() would not copy.
    this.bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.delegate = delegate;
  }

  get wireFormatVersion(): number {
    return this.version;
  }

  readHeader(): boolean {
    if (this.bytes[this.pos] === TAG.version) {
      this.pos++;
      this.version = this.readVarint();
      if (this.version > VERSION) throw new Error('Unable to deserialize cloned data due to invalid or unsupported version.');
    }
    return true;
  }

  transferArrayBuffer(id: number, ab: ArrayBuffer | SharedArrayBuffer): void {
    this.transfers.set(id, ab);
  }

  readByte(): number {
    if (this.pos >= this.bytes.length) invalid();
    return this.bytes[this.pos++];
  }

  readVarint(): number {
    let n = 0;
    let scale = 1;
    for (;;) {
      const b = this.readByte();
      n += (b & 0x7f) * scale;
      if (b < 0x80) return n;
      scale *= 128;
    }
  }

  readUint32(): number {
    return this.readVarint() >>> 0;
  }

  readUint64(): [number, number] {
    let v = 0n;
    let shift = 0n;
    for (;;) {
      const b = this.readByte();
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) break;
      shift += 7n;
    }
    return [Number((v >> 32n) & 0xffffffffn), Number(v & 0xffffffffn)];
  }

  readDouble(): number {
    if (this.pos + 8 > this.bytes.length) invalid();
    const d = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return d;
  }

  /** Skips `length` raw bytes and returns where they start. */
  readRawBytes(length: number): number {
    if (!(length >= 0) || this.pos + length > this.bytes.length) invalid();
    const at = this.pos;
    this.pos += length;
    return at;
  }

  private raw(length: number): Uint8Array {
    const at = this.readRawBytes(length);
    return this.bytes.subarray(at, at + length);
  }

  private readTag(): number {
    for (;;) {
      const t = this.readByte();
      if (t === TAG.padding) continue;
      if (t === TAG.verifyObjectCount) {
        this.readVarint();
        continue;
      }
      return t;
    }
  }

  private peekTag(): number {
    const at = this.pos;
    const t = this.pos < this.bytes.length ? this.readTag() : -1;
    this.pos = at;
    return t;
  }

  private remember<T>(id: number, value: T): T {
    this.objects.set(id, value);
    return value;
  }

  /** Buffers read so far: a view may follow any of them. */
  private readonly buffers = new WeakSet<object>();

  private buffer<T extends ArrayBuffer | SharedArrayBuffer>(id: number, ab: T): T {
    this.buffers.add(ab);
    return this.remember(id, ab);
  }

  readValue(): unknown {
    return this.readObject();
  }

  private readObject(): unknown {
    const v = this.readObjectInternal();
    // A view follows the buffer it is on.
    if (typeof v === 'object' && v !== null && this.buffers.has(v) && this.peekTag() === TAG.arrayBufferView) {
      this.readTag();
      return this.readView(v as ArrayBuffer);
    }
    return v;
  }

  private readString(t: number): string {
    const length = this.readVarint();
    if (t === TAG.oneByteString) return decodeBytes(this.raw(length), LATIN1);
    if (t === TAG.twoByteString) return decodeBytes(this.raw(length), UTF16LE);
    return utf8Decode(this.raw(length));
  }

  private readBigInt(): bigint {
    const bitfield = this.readVarint();
    const bytes = Math.floor(bitfield / 2);
    const at = this.readRawBytes(bytes);
    let v = 0n;
    for (let i = bytes - 8; i >= 0; i -= 8) v = (v << 64n) | this.view.getBigUint64(at + i, true);
    return bitfield & 1 ? -v : v;
  }

  private readObjectInternal(): unknown {
    const t = this.readTag();
    switch (t) {
      case TAG.undefined:
        return undefined;
      case TAG.null:
        return null;
      case TAG.true:
        return true;
      case TAG.false:
        return false;
      case TAG.int32: {
        const z = this.readVarint();
        return z % 2 ? -(z + 1) / 2 : z / 2;
      }
      case TAG.uint32:
        return this.readVarint();
      case TAG.double:
        return this.readDouble();
      case TAG.bigint:
        return this.readBigInt();
      case TAG.oneByteString:
      case TAG.twoByteString:
      case TAG.utf8String:
        return this.readString(t);
      case TAG.reference: {
        const id = this.readVarint();
        if (!this.objects.has(id)) invalid();
        return this.objects.get(id);
      }
      case TAG.beginObject: {
        const obj = this.remember(this.nextId++, {});
        this.readProperties(obj, TAG.endObject);
        this.readVarint();
        return obj;
      }
      case TAG.beginDenseArray: {
        const length = this.readVarint();
        const arr = this.remember(this.nextId++, new Array(length));
        for (let i = 0; i < length; i++) {
          if (this.peekTag() === TAG.hole) {
            this.readTag();
            continue;
          }
          arr[i] = this.readObject();
        }
        this.readProperties(arr, TAG.endDenseArray);
        this.readVarint();
        this.readVarint();
        return arr;
      }
      case TAG.beginSparseArray: {
        const arr = this.remember(this.nextId++, new Array(this.readVarint()));
        this.readProperties(arr, TAG.endSparseArray);
        this.readVarint();
        this.readVarint();
        return arr;
      }
      case TAG.date:
        return this.remember(this.nextId++, new Date(this.readDouble()));
      case TAG.trueObject:
      case TAG.falseObject:
        return this.remember(this.nextId++, Object(t === TAG.trueObject));
      case TAG.numberObject:
        return this.remember(this.nextId++, Object(this.readDouble()));
      case TAG.bigintObject:
        return this.remember(this.nextId++, Object(this.readBigInt()));
      case TAG.stringObject: {
        const id = this.nextId++;
        return this.remember(id, Object(this.readObject() as string));
      }
      case TAG.regexp: {
        const id = this.nextId++;
        const source = this.readObject();
        const bits = this.readVarint();
        if (typeof source !== 'string') invalid();
        const flags = [...REGEXP_FLAGS].filter((f) => bits & REGEXP_BITS[f]).join('');
        return this.remember(id, new RegExp(source, flags));
      }
      case TAG.beginMap: {
        const map = this.remember(this.nextId++, new Map());
        while (this.peekTag() !== TAG.endMap) map.set(this.readObject(), this.readObject());
        this.readTag();
        this.readVarint();
        return map;
      }
      case TAG.beginSet: {
        const set = this.remember(this.nextId++, new Set());
        while (this.peekTag() !== TAG.endSet) set.add(this.readObject());
        this.readTag();
        this.readVarint();
        return set;
      }
      case TAG.arrayBuffer:
      case TAG.immutableArrayBuffer: {
        const length = this.readVarint();
        return this.buffer(this.nextId++, this.raw(length).slice().buffer);
      }
      case TAG.resizableArrayBuffer: {
        const length = this.readVarint();
        const maxByteLength = this.readVarint();
        const ab = new (ArrayBuffer as unknown as new (n: number, o: object) => ArrayBuffer)(length, { maxByteLength });
        new Uint8Array(ab).set(this.raw(length));
        return this.buffer(this.nextId++, ab);
      }
      case TAG.arrayBufferTransfer:
      case TAG.sharedArrayBuffer: {
        const transferId = this.readVarint();
        const shared = t === TAG.sharedArrayBuffer ? this.delegate.sharedArrayBuffer?.(transferId) : undefined;
        const ab = shared ?? this.transfers.get(transferId);
        if (!ab) invalid();
        return this.buffer(this.nextId++, ab);
      }
      case TAG.wasmModuleTransfer: {
        const id = this.readVarint();
        if (!this.delegate.hostCarried) invalid();
        return this.remember(this.nextId++, this.delegate.hostCarried(id));
      }
      case TAG.hostObject: {
        const id = this.nextId++;
        const obj = this.delegate.readHostObject(this);
        return this.remember(id, obj);
      }
      case TAG.error:
        return this.readError();
      default:
        invalid();
    }
  }

  private readProperties(obj: object, end: number): void {
    while (this.peekTag() !== end) {
      const key = this.readObject();
      const value = this.readObject();
      if (typeof key !== 'string' && typeof key !== 'number') invalid();
      Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
    }
    this.readTag();
  }

  private readView(buffer: ArrayBuffer): ArrayBufferView {
    const subtag = this.readByte();
    const byteOffset = this.readVarint();
    const byteLength = this.readVarint();
    const flags = this.version >= 14 ? this.readVarint() : 0;
    const name = VIEW_TYPES[subtag];
    const Ctor = name && ((globalThis as AnyObject)[name] as new (b: ArrayBuffer, o: number, l?: number) => ArrayBufferView);
    if (!Ctor) invalid();
    const id = this.nextId++;
    const per = (Ctor as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
    const view = flags & 1 ? new Ctor(buffer, byteOffset) : new Ctor(buffer, byteOffset, byteLength / per);
    return this.remember(id, view);
  }

  private readError(): Error {
    const id = this.nextId++;
    let Ctor: ErrorConstructor = Error;
    const err = this.remember(id, new Error());
    delete (err as { stack?: string }).stack;
    for (;;) {
      const t = this.readByte();
      if (t === ERR_END) break;
      const define = (key: string, value: unknown): void => {
        Object.defineProperty(err, key, { value, writable: true, enumerable: false, configurable: true });
      };
      if (ERR_CTORS[t]) {
        Ctor = (globalThis as AnyObject)[ERR_CTORS[t]];
        Object.setPrototypeOf(err, Ctor.prototype);
      } else if (t === ERR_MESSAGE) define('message', this.readObject());
      else if (t === ERR_STACK) define('stack', this.readObject());
      else if (t === ERR_CAUSE) define('cause', this.readObject());
      else invalid();
    }
    return err;
  }
}

// --- the serdes binding: v8.Serializer and v8.Deserializer ----------------------------------

function argTypeError(message: string): TypeError {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}

export function createSerdesBinding(rt: Runtime): Binding {
  const serializers = new WeakMap<object, ValueSerializer>();
  const deserializers = new WeakMap<object, ValueDeserializer>();
  const ser = (self: object): ValueSerializer => serializers.get(self) ?? invalid();
  const des = (self: object): ValueDeserializer => deserializers.get(self) ?? invalid();
  const bytesOf = (v: unknown, what: string): Uint8Array => {
    if (!ArrayBuffer.isView(v)) throw argTypeError(`${what} must be a TypedArray or a DataView`);
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  };

  // Methods JavaScript subclasses may provide (_writeHostObject, ...) are looked up on the object, as Node does.
  class Serializer {
    constructor() {
      const self = this as AnyObject;
      const cloneError = (message: string): unknown => {
        const make = self._getDataCloneError;
        return typeof make === 'function' ? make.call(self, message) : new Error(message);
      };
      serializers.set(
        this,
        new ValueSerializer({
          isHostObject: () => false,
          writeHostObject: (_s, obj) => {
            if (typeof self._writeHostObject !== 'function') throw cloneError(`${describe(obj)} could not be cloned.`);
            self._writeHostObject(obj);
          },
          sharedArrayBufferId: (sab) => {
            if (typeof self._getSharedArrayBufferId !== 'function') throw cloneError(`${describe(sab)} could not be cloned.`);
            return self._getSharedArrayBufferId(sab) >>> 0;
          },
          cloneError,
        }),
      );
    }
    writeHeader(): void {
      ser(this).writeHeader();
    }
    writeValue(v: unknown): boolean {
      return ser(this).writeValue(v);
    }
    releaseBuffer(): Uint8Array {
      const out = ser(this).release();
      return rt.require('buffer').Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    }
    transferArrayBuffer(id: number, ab: unknown): void {
      if (!isArrayBuffer(ab)) throw argTypeError('arrayBuffer must be an ArrayBuffer');
      ser(this).transferArrayBuffer(id >>> 0, ab as ArrayBuffer);
    }
    writeUint32(n: number): void {
      ser(this).writeUint32(n);
    }
    writeUint64(hi: number, lo: number): void {
      ser(this).writeUint64(hi, lo);
    }
    writeDouble(d: number): void {
      ser(this).writeDouble(Number(d));
    }
    writeRawBytes(source: unknown): void {
      ser(this).writeRawBytes(bytesOf(source, 'source'));
    }
    _setTreatArrayBufferViewsAsHostObjects(on: unknown): void {
      ser(this).viewsAsHostObjects = !!on;
    }
  }

  class Deserializer {
    constructor(buffer: unknown) {
      const self = this as AnyObject;
      const bytes = bytesOf(buffer, 'buffer');
      self.buffer = buffer;
      deserializers.set(
        this,
        new ValueDeserializer(bytes, {
          readHostObject: () => {
            if (typeof self._readHostObject !== 'function') invalid();
            const obj = self._readHostObject();
            if (obj === null || typeof obj !== 'object') throw new TypeError('readHostObject must return an object');
            return obj;
          },
        }),
      );
    }
    readHeader(): boolean {
      return des(this).readHeader();
    }
    readValue(): unknown {
      return des(this).readValue();
    }
    transferArrayBuffer(id: number, ab: unknown): void {
      if (!isArrayBuffer(ab) && !isSharedArrayBuffer(ab)) throw argTypeError('arrayBuffer must be an ArrayBuffer or SharedArrayBuffer');
      des(this).transferArrayBuffer(id >>> 0, ab as ArrayBuffer);
    }
    getWireFormatVersion(): number {
      return des(this).wireFormatVersion;
    }
    readUint32(): number {
      return des(this).readUint32();
    }
    readUint64(): [number, number] {
      return des(this).readUint64();
    }
    readDouble(): number {
      return des(this).readDouble();
    }
    _readRawBytes(length: number): number {
      return des(this).readRawBytes(Number(length));
    }
  }

  // Names programs see: the build minifies class names.
  Object.defineProperty(Serializer, 'name', { value: 'Serializer' });
  Object.defineProperty(Deserializer, 'name', { value: 'Deserializer' });
  return { Serializer, Deserializer };
}

// --- the ipc_serdes binding: child_process's 'advanced' serialization -------------------------

/** Typed array types by the index Node's DefaultSerializer writes (lib/v8.js; 10 is a Buffer). */
const IPC_VIEWS = [
  'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'DataView', 'Buffer', 'BigInt64Array', 'BigUint64Array', 'Float16Array',
];
const IPC_BUFFER = 10;

const IPC_TAG_VIEW = 0;
const IPC_TAG_OBJECT = 1;

/**
 * Messages between a process and its child (lib/internal/child_process/
 * serialization.js): a big-endian length, then V8's format with views and
 * Buffers written as Node's node_ipc_serdes.cc writes them (tagged 0 for views,
 * 1 for non-view host objects).
 */
export function createIpcSerdesBinding(rt: Runtime): Binding {
  const cloneError = (message: string): Error =>
    new (rt.binding('messaging').DOMException as new (m: string, n: string) => Error)(message, 'DataCloneError');
  const invalidState = (message: string): Error => new (rt.require('internal/errors').codes.ERR_INVALID_STATE)(message);
  return {
    serialize(value: unknown, Buffer: AnyObject): Uint8Array {
      const ser = new ValueSerializer({
        isHostObject: () => false,
        writeHostObject(s, obj) {
          if (ArrayBuffer.isView(obj)) {
            const index = obj.constructor === Buffer ? IPC_BUFFER : IPC_VIEWS.indexOf(toTag(obj));
            if (index < 0) throw invalidState(`Unserializable host object: ${describe(obj)}`);
            s.writeUint32(IPC_TAG_VIEW);
            s.writeUint32(index);
            s.writeUint32(obj.byteLength);
            s.writeRawBytes(new Uint8Array(obj.buffer, obj.byteOffset, obj.byteLength));
            return;
          }
          s.writeUint32(IPC_TAG_OBJECT);
          const copy: AnyObject = {};
          for (const key of Object.keys(obj)) {
            Object.defineProperty(copy, key, { value: (obj as AnyObject)[key], writable: true, enumerable: true, configurable: true });
          }
          s.writeValue(copy);
        },
        sharedArrayBufferId: (sab) => {
          throw cloneError(`${describe(sab)} could not be cloned.`);
        },
        cloneError,
      });
      ser.viewsAsHostObjects = true;
      ser.writeHeader();
      ser.writeValue(value);
      const body = ser.release();
      const out = Buffer.allocUnsafe(4 + body.length) as Uint8Array;
      new DataView(out.buffer, out.byteOffset, 4).setUint32(0, body.length);
      out.set(body, 4);
      return out;
    },
    deserialize(data: Uint8Array): unknown {
      const des = new ValueDeserializer(data, {
        readHostObject(d) {
          const tag = d.readUint32();
          if (tag === IPC_TAG_OBJECT) {
            const val = d.readValue();
            if (val === null || typeof val !== 'object') throw invalidState('Host object must be an object');
            return val;
          }
          if (tag !== IPC_TAG_VIEW) throw invalidState('Invalid host object tag');
          const index = d.readUint32();
          const length = d.readUint32();
          const at = d.readRawBytes(length);
          // A copy: a Buffer's slice() would be a view of the message.
          const copy = Uint8Array.prototype.slice.call(data, at, at + length);
          if (index === IPC_BUFFER) return rt.require('buffer').Buffer.from(copy.buffer, copy.byteOffset, length);
          const Ctor = (globalThis as AnyObject)[IPC_VIEWS[index]] as (new (b: ArrayBuffer, o: number, l: number) => object) & { BYTES_PER_ELEMENT?: number };
          if (!Ctor) invalid();
          return new Ctor(copy.buffer, 0, length / (Ctor.BYTES_PER_ELEMENT ?? 1));
        },
      });
      des.readHeader();
      return des.readValue();
    },
  };
}
