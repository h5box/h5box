// The D-Bus wire format (D-Bus specification, "Message Protocol"): signatures, the values of each type, whole
// messages. Every byte read here comes from a program in the box, so everything is checked as the specification
// asks (alignment padding of zeros, UTF-8 strings without NUL, booleans 0 or 1, valid names, paths and signatures,
// nesting depth) and anything else is a WireError; bus.ts drops the connection it came on. No I/O here.
//
// Values: y n q i u h d → number; x t → bigint; b → boolean; s o g → string; ay → Uint8Array; other arrays →
// arrays; a{..} → Map; structs → arrays of their fields; v → { sig, value }.

export const CALL = 1;
export const RETURN = 2;
export const ERROR = 3;
export const SIGNAL = 4;
export const NO_REPLY_EXPECTED = 1;
export const TYPE_NAMES = ['', 'method_call', 'method_return', 'error', 'signal'] as const;

/** The specification's own bounds: a signature's length, an array's bytes, nesting of arrays, of structs, of all containers. */
const MAX_SIGNATURE = 255;
const MAX_ARRAY = 1 << 26;
const MAX_ARRAY_DEPTH = 32;
const MAX_STRUCT_DEPTH = 32;
const MAX_DEPTH = 64;
const MAX_NAME = 255;

export class WireError extends Error {}

export interface Variant {
  sig: string;
  value: Value;
}
export type Value = number | bigint | boolean | string | Uint8Array | Value[] | Map<Value, Value> | Variant;

export interface Message {
  type: number;
  flags: number;
  serial: number;
  path?: string;
  iface?: string;
  member?: string;
  error?: string;
  replySerial?: number;
  dest?: string;
  sender?: string;
  /** The body's signature ('' for none). */
  sig: string;
  /** The body as it came, in the message's byte order (`little`): passed on unchanged. */
  raw: Uint8Array;
  little: boolean;
  /** The body's values: of a message decoded (decodeMessage), decoded the first time they are read (readBody). */
  body: Value[];
}

const BASIC = 'ybnqiuxtdhsog';
const ALIGN: Record<string, number> = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1, v: 1, a: 4, '(': 8, '{': 8 };

const ELEMENT = '[A-Za-z_][A-Za-z0-9_]*';
const IFACE = new RegExp(`^${ELEMENT}(\\.${ELEMENT})+$`);
const MEMBER = new RegExp(`^${ELEMENT}$`);
const PATH = /^\/$|^(\/[A-Za-z0-9_]+)+$/;
const UNIQUE = /^:[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)+$/;
const WELL_KNOWN = /^[A-Za-z_-][A-Za-z0-9_-]*(\.[A-Za-z_-][A-Za-z0-9_-]*)+$/;

export const isInterface = (s: string): boolean => s.length <= MAX_NAME && IFACE.test(s);
export const isMember = (s: string): boolean => s.length <= MAX_NAME && MEMBER.test(s);
export const isPath = (s: string): boolean => PATH.test(s);
export const isBusName = (s: string): boolean => s.length <= MAX_NAME && (s.startsWith(':') ? UNIQUE : WELL_KNOWN).test(s);

/** Where the complete type at `at` of `sig` ends; throws for an invalid one. `arrays`, `structs`: the nesting around it. */
function typeEnd(sig: string, at: number, arrays: number, structs: number): number {
  const c = sig[at];
  if (c === undefined) throw new WireError(`signature ${sig} ends inside a type`);
  if (c === 'v' || BASIC.includes(c)) return at + 1;
  if (c === 'a') {
    if (arrays >= MAX_ARRAY_DEPTH) throw new WireError(`signature ${sig}: arrays nested too deep`);
    if (sig[at + 1] !== '{') return typeEnd(sig, at + 1, arrays + 1, structs);
    if (structs >= MAX_STRUCT_DEPTH) throw new WireError(`signature ${sig}: structs nested too deep`);
    if (!BASIC.includes(sig[at + 2] ?? '-')) throw new WireError(`signature ${sig}: a dict entry's key is not of a basic type`);
    const end = typeEnd(sig, at + 3, arrays + 1, structs + 1);
    if (sig[end] !== '}') throw new WireError(`signature ${sig}: a dict entry has not two types`);
    return end + 1;
  }
  if (c === '(') {
    if (structs >= MAX_STRUCT_DEPTH) throw new WireError(`signature ${sig}: structs nested too deep`);
    let i = at + 1;
    if (sig[i] === ')') throw new WireError(`signature ${sig}: an empty struct`);
    while (sig[i] !== ')') i = typeEnd(sig, i, arrays, structs + 1);
    return i + 1;
  }
  throw new WireError(`signature ${sig}: ${JSON.stringify(c)} is no type here`);
}

const split = new Map<string, string[]>();
/** The complete types of signature `sig` ('sa{sv}' → ['s', 'a{sv}']); throws for an invalid one. */
export function splitSignature(sig: string): string[] {
  let types = split.get(sig);
  if (types) return types;
  if (sig.length > MAX_SIGNATURE) throw new WireError(`a signature of ${sig.length} characters`);
  types = [];
  for (let i = 0; i < sig.length; ) {
    const end = typeEnd(sig, i, 0, 0);
    types.push(sig.slice(i, end));
    i = end;
  }
  // Signatures repeat (a program says the same things): the checked ones are kept, a bounded few.
  if (split.size >= 512) split.clear();
  split.set(sig, types);
  return types;
}

/** The fields' types of struct or dict entry type `sig`. */
const fieldsOf = (sig: string): string[] => splitSignature(sig.slice(1, -1));

const utf8 = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

class Reader {
  private readonly bytes: Uint8Array;
  private readonly little: boolean;
  /** Strings of more bytes are cut to this many (at a character's start), the rest not read. */
  cap = Infinity;
  /** Where bytes[0] is in the message (alignment counts from the message's start). */
  private readonly base: number;
  private readonly view: DataView;
  pos = 0;
  private depth = 0;

  constructor(bytes: Uint8Array, little: boolean, base = 0) {
    this.bytes = bytes;
    this.little = little;
    this.base = base;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get left(): number {
    return this.bytes.length - this.pos;
  }

  private need(n: number): void {
    if (n > this.bytes.length - this.pos) throw new WireError('the message ends inside a value');
  }

  /** Skips the padding to a multiple of `n`, which must be zeros. */
  align(n: number): void {
    const pad = -(this.base + this.pos) & (n - 1);
    this.need(pad);
    for (let i = 0; i < pad; i++) if (this.bytes[this.pos + i] !== 0) throw new WireError('padding that is not zero');
    this.pos += pad;
  }

  private string(length: number): string {
    this.need(length + 1);
    const at = this.pos;
    if (this.bytes[at + length] !== 0) throw new WireError('a string not ended by NUL');
    let raw = this.bytes.subarray(at, at + length);
    if (raw.includes(0)) throw new WireError('a string with NUL in it');
    if (length > this.cap) {
      let end = this.cap;
      while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
      raw = raw.subarray(0, end);
    }
    let text: string;
    try {
      text = utf8.decode(raw);
    } catch {
      throw new WireError('a string that is not UTF-8');
    }
    this.pos += length + 1;
    return text;
  }

  /** One value of the single complete type `sig` (checked already). */
  read(sig: string): Value {
    const c = sig[0];
    this.align(ALIGN[c]);
    const v = this.view;
    const at = this.pos;
    const le = this.little;
    switch (c) {
      case 'y':
        this.need(1);
        this.pos += 1;
        return v.getUint8(at);
      case 'b': {
        this.need(4);
        this.pos += 4;
        const b = v.getUint32(at, le);
        if (b > 1) throw new WireError(`a boolean of ${b}`);
        return b === 1;
      }
      case 'n':
      case 'q':
        this.need(2);
        this.pos += 2;
        return c === 'n' ? v.getInt16(at, le) : v.getUint16(at, le);
      case 'i':
      case 'u':
        this.need(4);
        this.pos += 4;
        return c === 'i' ? v.getInt32(at, le) : v.getUint32(at, le);
      case 'h':
        // A descriptor's index: no message here carries descriptors (bus.ts), so none is valid.
        throw new WireError('a descriptor (h) in a message without descriptors');
      case 'x':
      case 't':
        this.need(8);
        this.pos += 8;
        return c === 'x' ? v.getBigInt64(at, le) : v.getBigUint64(at, le);
      case 'd':
        this.need(8);
        this.pos += 8;
        return v.getFloat64(at, le);
      case 's':
      case 'o': {
        this.need(4);
        this.pos += 4;
        const text = this.string(v.getUint32(at, le));
        if (c === 'o' && !isPath(text)) throw new WireError(`an object path ${JSON.stringify(text.slice(0, 64))}`);
        return text;
      }
      case 'g': {
        this.need(1);
        this.pos += 1;
        const text = this.string(v.getUint8(at));
        splitSignature(text);
        return text;
      }
      case 'v': {
        if (++this.depth > MAX_DEPTH) throw new WireError('variants nested too deep');
        this.need(1);
        this.pos += 1;
        const vsig = this.string(v.getUint8(at));
        if (splitSignature(vsig).length !== 1) throw new WireError(`a variant of ${JSON.stringify(vsig)}`);
        const value = this.read(vsig);
        this.depth--;
        return { sig: vsig, value };
      }
      case '(':
      case '{':
        return fieldsOf(sig).map((t) => this.read(t));
      case 'a': {
        this.need(4);
        this.pos += 4;
        const n = v.getUint32(at, le);
        if (n > MAX_ARRAY) throw new WireError(`an array of ${n} bytes`);
        const elem = sig.slice(1);
        this.align(ALIGN[elem[0]]);
        this.need(n);
        const end = this.pos + n;
        if (elem === 'y') {
          this.pos = end;
          return this.bytes.slice(end - n, end);
        }
        if (elem[0] === '{') {
          const map = new Map<Value, Value>();
          while (this.pos < end) {
            const [k, val] = this.read(elem) as Value[];
            map.set(k, val);
          }
          if (this.pos !== end) throw new WireError("an array's length that ends inside an element");
          return map;
        }
        const out: Value[] = [];
        while (this.pos < end) out.push(this.read(elem));
        if (this.pos !== end) throw new WireError("an array's length that ends inside an element");
        return out;
      }
    }
    throw new WireError(`no type ${c}`);
  }
}

class Writer {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  len = 0;
  private readonly little: boolean;

  constructor(little: boolean) {
    this.little = little;
  }

  private room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  align(n: number): void {
    const pad = -this.len & (n - 1);
    this.room(pad);
    this.buf.fill(0, this.len, this.len + pad);
    this.len += pad;
  }

  bytes(data: Uint8Array): void {
    this.room(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }

  private string(text: string, wide: boolean): void {
    const data = encoder.encode(text);
    if (data.includes(0)) throw new WireError('a D-Bus string cannot hold NUL');
    this.write(wide ? 'u' : 'y', data.length);
    this.bytes(data);
    this.bytes(new Uint8Array(1));
  }

  /** Writes `value` as the single complete type `sig`. */
  write(sig: string, value: Value): void {
    const c = sig[0];
    this.align(ALIGN[c]);
    const size = c === 'y' ? 1 : c === 'n' || c === 'q' ? 2 : 'biuh'.includes(c) ? 4 : 'xtd'.includes(c) ? 8 : 0;
    this.room(size);
    const v = this.view;
    const at = this.len;
    const le = this.little;
    this.len += size;
    switch (c) {
      case 'y': return v.setUint8(at, value as number);
      case 'b': return v.setUint32(at, value ? 1 : 0, le);
      case 'n': return v.setInt16(at, value as number, le);
      case 'q': return v.setUint16(at, value as number, le);
      case 'i': return v.setInt32(at, value as number, le);
      case 'u': case 'h': return v.setUint32(at, value as number, le);
      case 'x': return v.setBigInt64(at, BigInt(value as number), le);
      case 't': return v.setBigUint64(at, BigInt(value as number), le);
      case 'd': return v.setFloat64(at, value as number, le);
      case 's': case 'o': return this.string(value as string, true);
      case 'g': return this.string(value as string, false);
      case 'v': {
        const { sig: vsig, value: inner } = value as Variant;
        this.string(vsig, false);
        return this.write(vsig, inner);
      }
      case '(': case '{': {
        const fields = value as Value[];
        fieldsOf(sig).forEach((t, i) => this.write(t, fields[i]));
        return;
      }
      case 'a': {
        const elem = sig.slice(1);
        this.write('u', 0);
        const lengthAt = this.len - 4;
        // The padding before the first element is not counted in the length.
        this.align(ALIGN[elem[0]]);
        const start = this.len;
        if (elem === 'y') this.bytes(value instanceof Uint8Array ? value : Uint8Array.from(value as number[]));
        else for (const item of value instanceof Map ? [...value] : (value as Value[])) this.write(elem, item as Value);
        this.view.setUint32(lengthAt, this.len - start, le);
        return;
      }
    }
    throw new WireError(`cannot write ${sig}`);
  }

  result(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

/** `values` as a body of signature `sig`. */
export function encodeBody(sig: string, values: Value[], little = true): Uint8Array {
  const w = new Writer(little);
  splitSignature(sig).forEach((t, i) => w.write(t, values[i]));
  return w.result();
}

/** The values of body `bytes` of signature `sig`; it must hold them and nothing more. Strings past `cap` bytes are cut (Reader.cap). */
export function decodeBody(sig: string, bytes: Uint8Array, little = true, cap = Infinity): Value[] {
  const r = new Reader(bytes, little);
  r.cap = cap;
  const out = splitSignature(sig).map((t) => r.read(t));
  if (r.left !== 0) throw new WireError('bytes left after the body');
  return out;
}

/** The header fields: code, name, type. */
const FIELDS = [
  [1, 'path', 'o'],
  [2, 'iface', 's'],
  [3, 'member', 's'],
  [4, 'error', 's'],
  [5, 'replySerial', 'u'],
  [6, 'dest', 's'],
  [7, 'sender', 's'],
  [8, 'sig', 'g'],
  [9, 'fds', 'u'],
] as const;

/**
 * The whole length of the message starting `head` (its first 16 bytes at least), checked against `max`; throws for
 * a byte order that is neither, or one longer than `max`.
 */
export function messageLength(head: Uint8Array, max: number): number {
  const little = head[0] === 0x6c;
  if (!little && head[0] !== 0x42) throw new WireError(`a byte order of ${head[0]}`);
  const v = new DataView(head.buffer, head.byteOffset, 16);
  const body = v.getUint32(4, little);
  const fields = v.getUint32(12, little);
  const total = Math.ceil((16 + fields) / 8) * 8 + body;
  if (total > max) throw new WireError(`a message of ${total} bytes (at most ${max})`);
  return total;
}

/**
 * Decodes one whole message: its header checked (version 1, a serial, the fields the type needs, valid names); its
 * body is decoded when it is first read (readBody), and a message passed on unread is passed on unchecked. null for a message of a type the specification has not (to be ignored). A message that says it
 * carries descriptors is a WireError: none were agreed (bus.ts answers NEGOTIATE_UNIX_FD with ERROR).
 */
export function decodeMessage(bytes: Uint8Array): Message | null {
  const little = bytes[0] === 0x6c;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = bytes[1];
  const flags = bytes[2];
  if (bytes[3] !== 1) throw new WireError(`protocol version ${bytes[3]}`);
  const bodyLength = v.getUint32(4, little);
  const serial = v.getUint32(8, little);
  if (serial === 0) throw new WireError('a serial of 0');
  const r = new Reader(bytes.subarray(12), little, 12);
  const fields = r.read('a(yv)') as [number, Variant][];
  r.align(8);
  if (r.left !== bodyLength) throw new WireError("the body's length does not match the message's");
  if (type < CALL || type > SIGNAL) return null;
  const msg: Message = { type, flags, serial, sig: '', raw: bytes.subarray(bytes.length - bodyLength), little, body: [] };
  const seen = new Set<number>();
  for (const [code, value] of fields) {
    const field = FIELDS.find(([c]) => c === code);
    // Fields not known are ignored, as the specification asks (and not passed on).
    if (!field) continue;
    if (seen.has(code)) throw new WireError(`header field ${code} twice`);
    seen.add(code);
    if (value.sig !== field[2]) throw new WireError(`header field ${field[1]} of type ${value.sig}`);
    (msg as unknown as Record<string, unknown>)[field[1]] = value.value;
  }
  const m = msg as Message & { fds?: number };
  if (m.fds) throw new WireError('descriptors in a message, which were not agreed');
  delete m.fds;
  if (m.iface !== undefined && !isInterface(m.iface)) throw new WireError(`an interface ${JSON.stringify(m.iface.slice(0, 64))}`);
  if (m.member !== undefined && !isMember(m.member)) throw new WireError(`a member ${JSON.stringify(m.member.slice(0, 64))}`);
  if (m.error !== undefined && !isInterface(m.error)) throw new WireError(`an error name ${JSON.stringify(m.error.slice(0, 64))}`);
  if (m.dest !== undefined && !isBusName(m.dest)) throw new WireError(`a destination ${JSON.stringify(m.dest.slice(0, 64))}`);
  if (m.sender !== undefined && !isBusName(m.sender)) throw new WireError(`a sender ${JSON.stringify(m.sender.slice(0, 64))}`);
  if (type === CALL && (m.path === undefined || m.member === undefined)) throw new WireError('a method call without its path or member');
  if (type === SIGNAL && (m.path === undefined || m.iface === undefined || m.member === undefined)) throw new WireError('a signal without its path, interface or member');
  if (type === ERROR && (m.error === undefined || m.replySerial === undefined)) throw new WireError('an error without its name or reply serial');
  if (type === RETURN && m.replySerial === undefined) throw new WireError('a return without its reply serial');
  if (m.replySerial === 0) throw new WireError('a reply serial of 0');
  Object.defineProperty(m, 'body', { configurable: true, enumerable: true, get: () => readBody(m) });
  return m;
}

/**
 * The body of `msg` (from decodeMessage), decoded now if it was not (strings past `cap` bytes cut, Reader.cap), and
 * kept: a message is decoded once. A WireError for a malformed one.
 */
export function readBody(msg: Message, cap = Infinity): Value[] {
  const d = Object.getOwnPropertyDescriptor(msg, 'body');
  if (d && 'value' in d) return d.value as Value[];
  const body = decodeBody(msg.sig, msg.raw, msg.little, cap);
  Object.defineProperty(msg, 'body', { configurable: true, enumerable: true, writable: true, value: body });
  return body;
}

/** What encodeMessage() takes: a message's header, and its body as values (`body`) or as bytes in its byte order (`raw`). */
export type Outgoing = Omit<Message, 'raw' | 'little' | 'body' | 'flags' | 'sig'> & { flags?: number; sig?: string; raw?: Uint8Array; little?: boolean; body?: Value[] };

/** The bytes of message `msg`. */
export function encodeMessage(msg: Outgoing): Uint8Array {
  const little = msg.little ?? true;
  const sig = msg.sig ?? '';
  const raw = msg.raw ?? encodeBody(sig, msg.body ?? [], little);
  const fields: [number, Variant][] = [];
  for (const [code, name, type] of FIELDS) {
    const value = (msg as Record<string, unknown>)[name];
    if (value !== undefined && !(name === 'sig' && value === '')) fields.push([code, { sig: type, value: value as Value }]);
  }
  const w = new Writer(little);
  w.write('y', little ? 0x6c : 0x42);
  w.write('y', msg.type);
  w.write('y', msg.flags ?? 0);
  w.write('y', 1);
  w.write('u', raw.length);
  w.write('u', msg.serial);
  w.write('a(yv)', fields);
  w.align(8);
  w.bytes(raw);
  return w.result();
}
