// DER and PEM framing for the crypto and TLS bindings: keys (PKCS#1, PKCS#8,
// SPKI, SEC1), X.509 certificates and signatures are DER structures that
// JavaScript reads and writes here; the cryptography itself is Mbed TLS's
// (mbedtls.ts) or noble's. Only definite lengths (DER), no BER.

import { decodeBytes, encodeString } from './buffer.ts';

/** Encoding numbers of the buffer binding (ENCODINGS). */
const UTF8 = 1;
const BASE64 = 2;
const LATIN1 = 4;

export const TAG = {
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8: 0x0c,
  PRINTABLE: 0x13,
  T61: 0x14,
  IA5: 0x16,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  BMP: 0x1e,
  SEQUENCE: 0x30,
  SET: 0x31,
} as const;

/** One element: its tag, its contents, and where it ends in the buffer it was read from. */
export interface Der {
  tag: number;
  /** The contents (a view of the input). */
  body: Uint8Array;
  /** The whole element, header included (a view of the input). */
  raw: Uint8Array;
}

export class DerError extends Error {}

/** Reads the element at `pos` of `buf`. */
export function read(buf: Uint8Array, pos = 0): Der {
  if (pos + 2 > buf.length) throw new DerError('truncated DER');
  const tag = buf[pos];
  let len = buf[pos + 1];
  let at = pos + 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4 || at + n > buf.length) throw new DerError('bad DER length');
    len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + buf[at + i];
    at += n;
  }
  if (at + len > buf.length) throw new DerError('truncated DER');
  return { tag, body: buf.subarray(at, at + len), raw: buf.subarray(pos, at + len) };
}

/** The element `buf` must be exactly (with `tag`, if given). */
export function parse(buf: Uint8Array, tag?: number): Der {
  const d = read(buf);
  if (d.raw.length !== buf.length) throw new DerError('trailing data after DER');
  if (tag !== undefined && d.tag !== tag) throw new DerError('unexpected DER tag');
  return d;
}

/** The elements of a constructed element's contents. */
export function items(d: Der | Uint8Array): Der[] {
  const body = d instanceof Uint8Array ? d : d.body;
  const out: Der[] = [];
  for (let pos = 0; pos < body.length; ) {
    const e = read(body, pos);
    out.push(e);
    pos += e.raw.length;
  }
  return out;
}

/** An INTEGER's magnitude, without the sign byte (unsigned big-endian). */
export function uint(d: Der): Uint8Array {
  if (d.tag !== TAG.INTEGER) throw new DerError('expected an INTEGER');
  let b = d.body;
  while (b.length > 1 && b[0] === 0) b = b.subarray(1);
  return b;
}

export function small(d: Der): number {
  const b = uint(d);
  let n = 0;
  for (const x of b) n = n * 256 + x;
  return n;
}

/** A BIT STRING's bytes (no unused bits expected). */
export function bits(d: Der): Uint8Array {
  if (d.tag !== TAG.BIT_STRING) throw new DerError('expected a BIT STRING');
  return d.body.subarray(1);
}

export function oidString(d: Der): string {
  if (d.tag !== TAG.OID) throw new DerError('expected an OBJECT IDENTIFIER');
  const b = d.body;
  const parts: number[] = [];
  let v = 0;
  for (const x of b) {
    v = v * 128 + (x & 0x7f);
    if (!(x & 0x80)) {
      if (parts.length === 0) parts.push(v < 80 ? Math.floor(v / 40) : 2, v < 80 ? v % 40 : v - 80);
      else parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

/** A string type's text (UTF8String, PrintableString, IA5String, BMPString, ...). */
export function text(d: Der): string {
  if (d.tag === TAG.BMP) {
    let s = '';
    for (let i = 0; i + 1 < d.body.length; i += 2) s += String.fromCharCode((d.body[i] << 8) | d.body[i + 1]);
    return s;
  }
  return decodeBytes(d.body, d.tag === TAG.UTF8 ? UTF8 : LATIN1);
}

// --- writing ---------------------------------------------------------------------------------

export function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 0);
  const hdr = len < 0x80 ? [tag, len] : len < 0x100 ? [tag, 0x81, len] : len < 0x10000 ? [tag, 0x82, len >> 8, len & 0xff] : [tag, 0x83, len >> 16, (len >> 8) & 0xff, len & 0xff];
  const out = new Uint8Array(hdr.length + len);
  out.set(hdr);
  let at = hdr.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const seq = (...parts: Uint8Array[]): Uint8Array => tlv(TAG.SEQUENCE, ...parts);
export const octets = (b: Uint8Array): Uint8Array => tlv(TAG.OCTET_STRING, b);
export const bitString = (b: Uint8Array): Uint8Array => tlv(TAG.BIT_STRING, Uint8Array.of(0), b);
export const derNull = (): Uint8Array => Uint8Array.of(TAG.NULL, 0);
/** Context-specific constructed [n]. */
export const explicit = (n: number, ...parts: Uint8Array[]): Uint8Array => tlv(0xa0 | n, ...parts);

/** An unsigned big-endian integer as an INTEGER. */
export function int(b: Uint8Array | number): Uint8Array {
  if (typeof b === 'number') {
    const bytes: number[] = [];
    do {
      bytes.unshift(b & 0xff);
      b = Math.floor(b / 256);
    } while (b > 0);
    b = Uint8Array.from(bytes);
  }
  let i = 0;
  while (i < b.length - 1 && b[i] === 0) i++;
  b = b.subarray(i);
  return b.length && b[0] & 0x80 ? tlv(TAG.INTEGER, Uint8Array.of(0), b) : tlv(TAG.INTEGER, b.length ? b : Uint8Array.of(0));
}

export function oid(s: string): Uint8Array {
  const p = s.split('.').map(Number);
  const out: number[] = [];
  const push = (v: number): void => {
    const groups = [v & 0x7f];
    for (v = Math.floor(v / 128); v > 0; v = Math.floor(v / 128)) groups.unshift((v & 0x7f) | 0x80);
    out.push(...groups);
  };
  push(p[0] * 40 + p[1]);
  for (const v of p.slice(2)) push(v);
  return tlv(TAG.OID, Uint8Array.from(out));
}

// --- PEM -------------------------------------------------------------------------------------

export interface Pem {
  label: string;
  /** RFC 1421 headers (Proc-Type, DEK-Info), for old encrypted keys. */
  headers: Record<string, string>;
  der: Uint8Array;
}

/** Every PEM block in `s`, in order. */
export function pemBlocks(s: string): Pem[] {
  const out: Pem[] = [];
  const re = /-----BEGIN ([^-\r\n]+)-----\r?\n([\s\S]*?)-----END \1-----/g;
  for (let m = re.exec(s); m; m = re.exec(s)) {
    const headers: Record<string, string> = {};
    let body = m[2];
    const split = /\r?\n\r?\n/.exec(body);
    if (split && body.slice(0, split.index).includes(':')) {
      for (const line of body.slice(0, split.index).split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) headers[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
      body = body.slice(split.index + split[0].length);
    }
    out.push({ label: m[1], headers, der: encodeString(body.replace(/\s+/g, ''), BASE64) });
  }
  return out;
}

export function pem(label: string, der: Uint8Array, headers: Record<string, string> = {}): string {
  const b64 = decodeBytes(der, BASE64);
  const lines = [`-----BEGIN ${label}-----`];
  const names = Object.keys(headers);
  for (const h of names) lines.push(`${h}: ${headers[h]}`);
  if (names.length) lines.push('');
  for (let i = 0; i < b64.length; i += 64) lines.push(b64.slice(i, i + 64));
  lines.push(`-----END ${label}-----`, '');
  return lines.join('\n');
}

/** Whether `b` looks like PEM text rather than DER. */
export function isPem(b: Uint8Array): boolean {
  return decodeBytes(b.subarray(0, Math.min(b.length, 4096)), LATIN1).includes('-----BEGIN ');
}
