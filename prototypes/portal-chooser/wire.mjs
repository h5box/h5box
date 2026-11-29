// D-Bus wire format: signatures, marshalling of values, and whole messages (D-Bus specification, "Message Protocol").
// No I/O here: bus.mjs frames the stream and routes; this file turns bytes into messages and back.
//
// Values in JavaScript:
//   y n q i u h d  number          x t  bigint          b  boolean          s o g  string
//   a<T>           array           a{KV}  Map (an object is taken too when encoding)
//   (...)          array of the fields                  v  { sig, value }
// Messages are { type, flags, serial, path, iface, member, error, replySerial, dest, sender, sig, fds, body: [] }.

export const CALL = 1;
export const RETURN = 2;
export const ERROR = 3;
export const SIGNAL = 4;
export const NO_REPLY_EXPECTED = 1;
export const TYPE_NAMES = ['', 'call', 'return', 'error', 'signal'];
export const MAX_MESSAGE = 1 << 27; // 128 MiB: the specification's limit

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
];
const BASIC = { y: 1, b: 4, n: 2, q: 2, i: 4, u: 4, x: 8, t: 8, d: 8, h: 4, s: 4, o: 4, g: 1 };

/** The alignment of the type that starts `sig`. */
function align(sig) {
  const c = sig[0];
  if (c === 'a') return 4;
  if (c === '(' || c === '{') return 8;
  if (c === 'v') return 1;
  const a = BASIC[c];
  if (!a) throw new Error(`bad signature ${sig}`);
  return a;
}

/** The length of the one complete type at the start of `sig`. */
function oneLength(sig, at = 0) {
  const c = sig[at];
  if (c === 'a') return 1 + oneLength(sig, at + 1);
  if (c === '(' || c === '{') {
    const close = c === '(' ? ')' : '}';
    let i = at + 1;
    while (sig[i] !== close) {
      if (i >= sig.length) throw new Error(`unbalanced signature ${sig}`);
      i += oneLength(sig, i);
    }
    return i + 1 - at;
  }
  if (c === 'v' || BASIC[c]) return 1;
  throw new Error(`bad signature ${sig}`);
}

/** The complete types of `sig`, in order: 'sa{sv}' gives ['s', 'a{sv}']. */
export function splitSignature(sig) {
  const out = [];
  for (let i = 0; i < sig.length; ) {
    const n = oneLength(sig, i);
    out.push(sig.slice(i, i + n));
    i += n;
  }
  return out;
}

const inner = (sig) => splitSignature(sig.slice(1, -1));

export class Writer {
  constructor(little = true) {
    this.little = little;
    this.buf = new Uint8Array(256);
    this.view = new DataView(this.buf.buffer);
    this.len = 0;
  }
  room(n) {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }
  pad(n) {
    const to = Math.ceil(this.len / n) * n;
    this.room(to - this.len);
    this.buf.fill(0, this.len, to);
    this.len = to;
  }
  bytes(data) {
    this.room(data.length);
    this.buf.set(data, this.len);
    this.len += data.length;
  }
  string(text, lengthBytes) {
    const data = new TextEncoder().encode(text);
    if (data.includes(0)) throw new Error('a D-Bus string cannot hold NUL');
    if (lengthBytes === 1) this.write('y', data.length);
    else this.write('u', data.length);
    this.bytes(data);
    this.bytes([0]);
  }
  /** Writes `value` as the single complete type `sig`. */
  write(sig, value) {
    const c = sig[0];
    this.pad(align(sig));
    const v = this.view;
    const at = this.len;
    switch (c) {
      case 'y': this.room(1); v.setUint8(at, value); this.len += 1; return;
      case 'b': this.room(4); v.setUint32(at, value ? 1 : 0, this.little); this.len += 4; return;
      case 'n': this.room(2); v.setInt16(at, value, this.little); this.len += 2; return;
      case 'q': this.room(2); v.setUint16(at, value, this.little); this.len += 2; return;
      case 'i': this.room(4); v.setInt32(at, value, this.little); this.len += 4; return;
      case 'u': case 'h': this.room(4); v.setUint32(at, value, this.little); this.len += 4; return;
      case 'x': this.room(8); v.setBigInt64(at, BigInt(value), this.little); this.len += 8; return;
      case 't': this.room(8); v.setBigUint64(at, BigInt(value), this.little); this.len += 8; return;
      case 'd': this.room(8); v.setFloat64(at, value, this.little); this.len += 8; return;
      case 's': case 'o': this.string(value, 4); return;
      case 'g': this.string(value, 1); return;
      case 'v': {
        this.string(value.sig, 1);
        this.write(value.sig, value.value);
        return;
      }
      case '(': case '{': {
        const types = inner(sig);
        types.forEach((t, i) => this.write(t, value[i]));
        return;
      }
      case 'a': {
        const elem = sig.slice(1);
        this.write('u', 0);
        const lengthAt = this.len - 4;
        this.pad(align(elem)); // padding before the first element is not counted in the length
        const start = this.len;
        const items = elem[0] === '{' ? entries(value) : value;
        for (const item of items) this.write(elem, item);
        this.view.setUint32(lengthAt, this.len - start, this.little);
        return;
      }
    }
    throw new Error(`cannot write ${sig}`);
  }
  result() {
    return this.buf.slice(0, this.len);
  }
}

const entries = (value) => (value instanceof Map ? [...value] : Object.entries(value));

export class Reader {
  constructor(bytes, little, base = 0) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.little = little;
    this.pos = 0;
    this.base = base; // the offset of bytes[0] in the message, for alignment
  }
  pad(n) {
    const abs = this.base + this.pos;
    this.pos += (Math.ceil(abs / n) * n) - abs;
  }
  need(n) {
    if (this.pos + n > this.bytes.length) throw new Error('message too short');
  }
  string(lengthBytes) {
    const n = lengthBytes === 1 ? this.read('y') : this.read('u');
    this.need(n + 1);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(this.bytes.subarray(this.pos, this.pos + n));
    if (this.bytes[this.pos + n] !== 0) throw new Error('string without its NUL');
    this.pos += n + 1;
    return text;
  }
  /** Reads one value of the single complete type `sig`. */
  read(sig) {
    const c = sig[0];
    this.pad(align(sig));
    const v = this.view;
    const at = this.pos;
    const size = BASIC[c];
    if (size && c !== 's' && c !== 'o' && c !== 'g') {
      this.need(size);
      this.pos += size;
    }
    switch (c) {
      case 'y': return v.getUint8(at);
      case 'b': {
        const b = v.getUint32(at, this.little);
        if (b > 1) throw new Error(`boolean ${b}`);
        return b === 1;
      }
      case 'n': return v.getInt16(at, this.little);
      case 'q': return v.getUint16(at, this.little);
      case 'i': return v.getInt32(at, this.little);
      case 'u': case 'h': return v.getUint32(at, this.little);
      case 'x': return v.getBigInt64(at, this.little);
      case 't': return v.getBigUint64(at, this.little);
      case 'd': return v.getFloat64(at, this.little);
      case 's': case 'o': return this.string(4);
      case 'g': return this.string(1);
      case 'v': {
        const vsig = this.string(1);
        if (splitSignature(vsig).length !== 1) throw new Error(`variant of ${vsig}`);
        return { sig: vsig, value: this.read(vsig) };
      }
      case '(': case '{': return inner(sig).map((t) => this.read(t));
      case 'a': {
        const n = this.read('u');
        if (n > 1 << 26) throw new Error(`array of ${n} bytes`);
        const elem = sig.slice(1);
        this.pad(align(elem));
        const end = this.pos + n;
        this.need(n);
        const out = [];
        while (this.pos < end) out.push(this.read(elem));
        if (this.pos !== end) throw new Error('array length does not match its elements');
        return elem[0] === '{' ? new Map(out) : out;
      }
    }
    throw new Error(`cannot read ${sig}`);
  }
}

/** Encodes `values` as a body of signature `sig` (empty for none). */
export function encodeBody(sig, values, little = true) {
  const w = new Writer(little);
  splitSignature(sig).forEach((t, i) => w.write(t, values[i]));
  return w.result();
}

export function decodeBody(sig, bytes, little = true) {
  const r = new Reader(bytes, little);
  const out = splitSignature(sig).map((t) => r.read(t));
  if (r.pos !== bytes.length) throw new Error('bytes left after the body');
  return out;
}

/** The whole length of the message at the start of `buf`, or 0 when its fixed header is not all there yet. */
export function messageLength(buf) {
  if (buf.length < 16) return 0;
  const little = buf[0] === 0x6c; // 'l'
  if (!little && buf[0] !== 0x42) throw new Error(`bad endianness byte ${buf[0]}`);
  const v = new DataView(buf.buffer, buf.byteOffset, 16);
  const body = v.getUint32(4, little);
  const fields = v.getUint32(12, little);
  const total = Math.ceil((16 + fields) / 8) * 8 + body;
  if (total > MAX_MESSAGE) throw new Error(`message of ${total} bytes`);
  return total;
}

/** Decodes one whole message (`messageLength` bytes). The body is decoded too; `raw` keeps its bytes. */
export function decodeMessage(buf) {
  const little = buf[0] === 0x6c;
  const r = new Reader(buf, little);
  r.pos = 1;
  const type = r.read('y');
  const flags = r.read('y');
  const version = r.read('y');
  if (version !== 1) throw new Error(`protocol version ${version}`);
  const bodyLength = r.read('u');
  const serial = r.read('u');
  if (serial === 0) throw new Error('serial 0');
  const msg = { type, flags, serial, little };
  for (const [code, value] of r.read('a(yv)')) {
    const field = FIELDS.find(([c]) => c === code);
    if (field) msg[field[1]] = value.value; // unknown fields are ignored, as the specification asks
  }
  r.pad(8);
  msg.raw = buf.subarray(r.pos, r.pos + bodyLength);
  msg.sig ??= '';
  msg.body = msg.fds ? null : decodeBody(msg.sig, msg.raw, little); // a body with descriptors is passed on, not read
  return msg;
}

/** Encodes a message; `body` (values) is encoded with `sig` unless `raw` (bytes, in the message's byte order) is given. */
export function encodeMessage(msg) {
  const little = msg.little ?? true;
  const raw = msg.raw ?? encodeBody(msg.sig ?? '', msg.body ?? [], little);
  const fields = [];
  for (const [code, name, sig] of FIELDS) {
    if (msg[name] !== undefined && !(name === 'sig' && msg.sig === '')) fields.push([code, { sig, value: msg[name] }]);
  }
  const w = new Writer(little);
  w.write('y', little ? 0x6c : 0x42);
  w.write('y', msg.type);
  w.write('y', msg.flags ?? 0);
  w.write('y', 1);
  w.write('u', raw.length);
  w.write('u', msg.serial);
  w.write('a(yv)', fields);
  w.pad(8);
  w.bytes(raw);
  return w.result();
}

/** One line for the log: the header, then the body as JSON-ish text. */
export function describe(msg) {
  const parts = [TYPE_NAMES[msg.type] ?? `type${msg.type}`, `#${msg.serial}`];
  if (msg.replySerial !== undefined) parts.push(`re#${msg.replySerial}`);
  if (msg.sender) parts.push(`from=${msg.sender}`);
  if (msg.dest) parts.push(`to=${msg.dest}`);
  if (msg.path) parts.push(msg.path);
  if (msg.iface || msg.member) parts.push(`${msg.iface ?? ''}.${msg.member ?? ''}`);
  if (msg.error) parts.push(msg.error);
  if (msg.flags & NO_REPLY_EXPECTED) parts.push('no-reply');
  parts.push(`(${msg.sig})`);
  if (msg.fds) parts.push(`fds=${msg.fds}`);
  if (msg.body?.length) parts.push(show(msg.body));
  return parts.join(' ');
}

export function show(value) {
  return JSON.stringify(value, (_, v) => {
    if (typeof v === 'bigint') return `${v}n`;
    if (v instanceof Map) return Object.fromEntries(v);
    if (v && typeof v === 'object' && typeof v.sig === 'string' && 'value' in v && Object.keys(v).length === 2) return { [`<${v.sig}>`]: v.value };
    return v;
  });
}
