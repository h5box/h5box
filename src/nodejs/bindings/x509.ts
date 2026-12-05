// X.509 certificates as Node presents them: crypto.X509Certificate and the
// legacy objects of tlsSocket.getPeerCertificate(), with OpenSSL's spellings
// (names, dates, fingerprints, subjectAltName). Parsing is framing (der.ts);
// signatures are checked with asym.ts.

import { sha1 } from '@noble/hashes/legacy';
import { sha224, sha256, sha384, sha512 } from '@noble/hashes/sha2';
import type { AnyObject, Runtime } from '../runtime.ts';
import { verify } from './asym.ts';
import { copyBytes, decodeBytes } from './buffer.ts';
import * as D from './der.ts';
import { AsymKey, CURVES, HASH_OIDS, fromSpki, spki } from './keys.ts';
import { nativeCloners } from './messaging.ts';

const NAMES: Record<string, string> = {
  '2.5.4.3': 'CN', '2.5.4.6': 'C', '2.5.4.7': 'L', '2.5.4.8': 'ST', '2.5.4.10': 'O', '2.5.4.11': 'OU',
  '2.5.4.5': 'serialNumber', '2.5.4.9': 'street', '2.5.4.12': 'title', '2.5.4.42': 'GN', '2.5.4.4': 'SN',
  '2.5.4.43': 'initials', '2.5.4.44': 'generationQualifier', '2.5.4.46': 'dnQualifier', '2.5.4.65': 'pseudonym',
  '2.5.4.17': 'postalCode', '2.5.4.15': 'businessCategory', '2.5.4.97': 'organizationIdentifier', '2.5.4.41': 'name',
  '1.2.840.113549.1.9.1': 'emailAddress', '0.9.2342.19200300.100.1.25': 'DC', '0.9.2342.19200300.100.1.1': 'UID',
  '1.3.6.1.4.1.311.60.2.1.3': 'jurisdictionC', '1.3.6.1.4.1.311.60.2.1.2': 'jurisdictionST',
  '1.3.6.1.4.1.311.60.2.1.1': 'jurisdictionL',
};

const SIGNATURES: Record<string, { name: string; hash: string | null; pss?: boolean }> = {
  '1.2.840.113549.1.1.5': { name: 'sha1WithRSAEncryption', hash: 'sha1' },
  '1.2.840.113549.1.1.14': { name: 'sha224WithRSAEncryption', hash: 'sha224' },
  '1.2.840.113549.1.1.11': { name: 'sha256WithRSAEncryption', hash: 'sha256' },
  '1.2.840.113549.1.1.12': { name: 'sha384WithRSAEncryption', hash: 'sha384' },
  '1.2.840.113549.1.1.13': { name: 'sha512WithRSAEncryption', hash: 'sha512' },
  '1.2.840.113549.1.1.10': { name: 'RSASSA-PSS', hash: null, pss: true },
  '1.2.840.10045.4.1': { name: 'ecdsa-with-SHA1', hash: 'sha1' },
  '1.2.840.10045.4.3.1': { name: 'ecdsa-with-SHA224', hash: 'sha224' },
  '1.2.840.10045.4.3.2': { name: 'ecdsa-with-SHA256', hash: 'sha256' },
  '1.2.840.10045.4.3.3': { name: 'ecdsa-with-SHA384', hash: 'sha384' },
  '1.2.840.10045.4.3.4': { name: 'ecdsa-with-SHA512', hash: 'sha512' },
  '1.3.101.112': { name: 'ED25519', hash: null },
};

const EXT = {
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  extKeyUsage: '2.5.29.37',
  infoAccess: '1.3.6.1.5.5.7.1.1',
};

const ACCESS_METHODS: Record<string, string> = { '1.3.6.1.5.5.7.48.1': 'OCSP', '1.3.6.1.5.5.7.48.2': 'CA Issuers' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Rdn = [string, string][];

/** A parsed certificate. */
export class Certificate {
  readonly raw: Uint8Array;
  readonly tbs: Uint8Array;
  readonly serial: Uint8Array;
  readonly issuerRaw: Uint8Array;
  readonly subjectRaw: Uint8Array;
  readonly issuer: Rdn;
  readonly subject: Rdn;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly spki: Uint8Array;
  readonly sigOid: string;
  readonly sigParams: D.Der | null;
  readonly signature: Uint8Array;
  readonly extensions = new Map<string, Uint8Array>();
  /** The peer chain's next certificate, when returned by a TLS connection (X509Certificate.issuerCertificate). */
  issuerCert: Certificate | undefined = undefined;

  constructor(der: Uint8Array) {
    this.raw = der;
    const [tbs, sigAlg, sig] = D.items(D.parse(der, D.TAG.SEQUENCE));
    this.tbs = tbs.raw;
    const f = D.items(tbs);
    const at = f[0].tag === 0xa0 ? 1 : 0;
    this.serial = D.uint(f[at]);
    this.issuerRaw = f[at + 2].raw;
    this.issuer = names(f[at + 2]);
    const [nb, na] = D.items(f[at + 3]);
    this.notBefore = time(nb);
    this.notAfter = time(na);
    this.subjectRaw = f[at + 4].raw;
    this.subject = names(f[at + 4]);
    this.spki = f[at + 5].raw;
    for (const x of f.slice(at + 6)) {
      if (x.tag !== 0xa3) continue;
      for (const ext of D.items(D.items(x)[0])) {
        const e = D.items(ext);
        this.extensions.set(D.oidString(e[0]), e[e.length - 1].body);
      }
    }
    const [sigOid, sigParams] = D.items(sigAlg);
    this.sigOid = D.oidString(sigOid);
    this.sigParams = sigParams ?? null;
    this.signature = D.bits(sig);
  }

  get selfIssued(): boolean {
    return same(this.issuerRaw, this.subjectRaw);
  }

  publicKey(): AsymKey {
    return fromSpki(this.spki);
  }

  isCA(): boolean {
    const bc = this.extensions.get(EXT.basicConstraints);
    if (!bc) return false;
    const f = D.items(D.parse(bc, D.TAG.SEQUENCE));
    return f.length > 0 && f[0].tag === D.TAG.BOOLEAN && f[0].body[0] !== 0;
  }

  /** subjectAltName entries as [type, value], or null when the SAN extension is present but malformed. */
  altNames(): [string, string][] | null {
    const san = this.extensions.get(EXT.subjectAltName);
    if (!san) return [];
    const out: [string, string][] = [];
    let entries: D.Der[];
    try {
      entries = D.items(D.parse(san, D.TAG.SEQUENCE));
    } catch {
      return null;
    }
    for (const g of entries) {
      const latin1 = (): string => decodeBytes(g.body, 4);
      switch (g.tag) {
        case 0x82:
          out.push(['DNS', latin1()]);
          break;
        case 0x81:
          out.push(['email', latin1()]);
          break;
        case 0x86:
          out.push(['URI', latin1()]);
          break;
        case 0x87:
          out.push(['IP Address', ipString(g.body)]);
          break;
        case 0xa4:
          out.push(['DirName', nameString(names(D.items(g)[0]), '/')]);
          break;
        case 0x88:
          out.push(['Registered ID', D.oidString({ tag: D.TAG.OID, body: g.body, raw: g.raw })]);
          break;
        case 0xa0:
        case 0xa3:
        case 0xa5:
          out.push(['othername', '<unsupported>']);
          break;
        default:
          return null;
      }
    }
    return out;
  }

  extKeyUsage(): string[] | undefined {
    const eku = this.extensions.get(EXT.extKeyUsage);
    return eku ? D.items(D.parse(eku, D.TAG.SEQUENCE)).map(D.oidString) : undefined;
  }

  infoAccess(): string | undefined {
    const aia = this.extensions.get(EXT.infoAccess);
    if (!aia) return undefined;
    return D.items(D.parse(aia, D.TAG.SEQUENCE))
      .map((desc) => {
        const [method, location] = D.items(desc);
        const m = ACCESS_METHODS[D.oidString(method)] ?? D.oidString(method);
        return `${m} - ${location.tag === 0x86 ? `URI:${quoted(decodeBytes(location.body, 4))}` : '<unsupported>'}`;
      })
      .join('\n');
  }

  /** Whether `issuer` issued this certificate: names match and its key verifies the signature. */
  issuedBy(rt: Runtime, issuer: Certificate): boolean {
    return same(this.issuerRaw, issuer.subjectRaw) && this.verifyWith(rt, issuer.publicKey());
  }

  verifyWith(rt: Runtime, key: AsymKey): boolean {
    return verifySigned(rt, key, this.tbs, this.sigOid, this.sigParams, this.signature);
  }
}

const HASHES: Record<string, (data: Uint8Array) => Uint8Array> = { sha1, sha224, sha256, sha384, sha512 };

function verifySigned(
  rt: Runtime,
  key: AsymKey,
  tbs: Uint8Array,
  sigOid: string,
  sigParams: D.Der | null,
  signature: Uint8Array,
): boolean {
  const s = SIGNATURES[sigOid];
  if (!s) return false;
  const opts: { padding?: number; saltLength?: number } = {};
  let hash = s.hash;
  if (s.pss) {
    const params = sigParams ? D.items(sigParams) : [];
    hash = 'sha1';
    for (const p of params) {
      if (p.tag === 0xa0) hash = HASH_OIDS[D.oidString(D.items(D.items(p)[0])[0])] ?? hash;
      if (p.tag === 0xa2) opts.saltLength = D.small(D.items(p)[0]);
    }
    opts.padding = 6;
  }
  try {
    const digest = hash ? { name: hash, digest: HASHES[hash](tbs) } : null;
    return verify(rt, key, digest, tbs, signature, opts);
  } catch {
    return false;
  }
}

export function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

const ASN1_STRING_TAGS = new Set([0x0c, 0x12, 0x13, 0x14, 0x15, 0x16, 0x19, 0x1a, 0x1b, 0x1c, 0x1e]);

function names(d: D.Der): Rdn {
  const out: Rdn = [];
  for (const rdn of D.items(d)) {
    for (const atv of D.items(rdn)) {
      const [type, value] = D.items(atv);
      if (!ASN1_STRING_TAGS.has(value.tag)) continue;
      const oid = D.oidString(type);
      out.push([NAMES[oid] ?? oid, D.text(value)]);
    }
  }
  return out;
}

function time(d: D.Der): Date {
  const s = decodeBytes(d.body, 4);
  const m = d.tag === D.TAG.UTC_TIME ? /^(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s) : /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)?Z$/.exec(s);
  if (!m) throw new D.DerError('bad certificate time');
  let year = Number(m[1]);
  if (d.tag === D.TAG.UTC_TIME) year += year < 50 ? 2000 : 1900;
  return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)));
}

/** OpenSSL's ASN1_TIME_print: "Jan  5 12:00:00 2024 GMT". */
function opensslDate(t: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${MONTHS[t.getUTCMonth()]} ${String(t.getUTCDate()).padStart(2, ' ')} ${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())} ${t.getUTCFullYear()} GMT`;
}

function ipString(b: Uint8Array): string {
  if (b.length === 4) return Array.from(b).join('.');
  if (b.length !== 16) return '<invalid>';
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((b[i] << 8) | b[i + 1]).toString(16).toUpperCase());
  return groups.join(':');
}

/** Values that would make an entry ambiguous are JSON strings (as Node prints them). */
function quoted(v: string): string {
  return /[,"'\\\x00-\x1f\x7f-\uffff]/.test(v) ? JSON.stringify(v) : v;
}

function escape2253(v: string): string {
  return v.replace(/([,+"\\<>;])/g, '\\$1').replace(/^([ #])/, '\\$1').replace(/ $/, '\\ ');
}

function nameString(n: Rdn, sep: string): string {
  return n.map(([k, v]) => `${k}=${escape2253(v)}`).join(sep);
}

function colonHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).toUpperCase().padStart(2, '0')).join(':');
}

export const hexUpper = (b: Uint8Array): string => decodeBytes(b, 5).toUpperCase();

export interface ParsedCrl {
  issuerRaw: Uint8Array;
  thisUpdate: Date;
  nextUpdate: Date | null;
  revokedSerials: Set<string>;
  verifyWith(rt: Runtime, key: AsymKey): boolean;
}

/** Parses one DER-encoded X.509 CRL (CertificateList). */
export function parseCrl(der: Uint8Array): ParsedCrl {
  const top = D.items(D.parse(der, D.TAG.SEQUENCE));
  if (top.length !== 3 || top[0].tag !== D.TAG.SEQUENCE || top[1].tag !== D.TAG.SEQUENCE || top[2].tag !== D.TAG.BIT_STRING) {
    throw new D.DerError('invalid CRL');
  }
  const tbs = top[0].raw;
  const outerAlg = D.items(top[1]);
  if (outerAlg.length < 1) throw new D.DerError('invalid CRL signatureAlgorithm');
  const sigOid = D.oidString(outerAlg[0]);
  const sigParams = outerAlg[1] ?? null;
  const signature = D.bits(top[2]);
  const f = D.items(top[0]);
  let at = 0;
  if (f[at]?.tag === D.TAG.INTEGER) at++;
  if (at + 3 > f.length || f[at].tag !== D.TAG.SEQUENCE || f[at + 1].tag !== D.TAG.SEQUENCE) {
    throw new D.DerError('invalid TBSCertList');
  }
  const tbsAlg = D.items(f[at]);
  if (tbsAlg.length < 1) throw new D.DerError('invalid TBSCertList signature');
  if (D.oidString(tbsAlg[0]) !== sigOid) throw new D.DerError('mismatched CRL signatureAlgorithm');
  for (const rdn of D.items(f[at + 1])) {
    if (rdn.tag !== D.TAG.SET) throw new D.DerError('invalid CRL issuer RDN');
    for (const atv of D.items(rdn)) {
      if (atv.tag !== D.TAG.SEQUENCE) throw new D.DerError('invalid CRL issuer ATV');
      const pair = D.items(atv);
      if (pair.length !== 2) throw new D.DerError('invalid CRL issuer ATV');
      D.oidString(pair[0]);
    }
  }
  const issuerRaw = f[at + 1].raw;
  const thisUpdate = time(f[at + 2]);
  let nextUpdate: Date | null = null;
  let next = at + 3;
  if (f[next] && (f[next].tag === D.TAG.UTC_TIME || f[next].tag === D.TAG.GENERALIZED_TIME)) {
    nextUpdate = time(f[next]);
    next++;
  }
  const revokedSerials = new Set<string>();
  if (f[next]?.tag === D.TAG.SEQUENCE) {
    for (const entry of D.items(f[next])) {
      const fields = D.items(D.parse(entry.raw, D.TAG.SEQUENCE));
      if (fields.length < 2) throw new D.DerError('invalid revoked certificate entry');
      revokedSerials.add(hexUpper(D.uint(fields[0])));
      time(fields[1]);
    }
    next++;
  }
  if (f[next]?.tag === 0xa0) {
    for (const ext of D.items(D.parse(f[next].body, D.TAG.SEQUENCE))) {
      const ef = D.items(ext);
      if (ef.length < 2) throw new D.DerError('invalid CRL extension');
      D.oidString(ef[0]);
    }
    next++;
  }
  if (next !== f.length) throw new D.DerError('invalid TBSCertList trailing fields');
  return {
    issuerRaw,
    thisUpdate,
    nextUpdate,
    revokedSerials,
    verifyWith: (rt, key) => verifySigned(rt, key, tbs, sigOid, sigParams, signature),
  };
}

export function fingerprints(raw: Uint8Array): { fingerprint: string; fingerprint256: string; fingerprint512: string } {
  return { fingerprint: colonHex(sha1(raw)), fingerprint256: colonHex(sha256(raw)), fingerprint512: colonHex(sha512(raw)) };
}

function nameObject(n: Rdn): AnyObject {
  const out: AnyObject = Object.create(null);
  for (const [k, v] of n) {
    if (k in out) out[k] = Array.isArray(out[k]) ? [...out[k], v] : [out[k], v];
    else out[k] = v;
  }
  return out;
}

/** The legacy certificate object (node_crypto's X509ToObject). */
export function legacyObject(rt: Runtime, c: Certificate, toBuffer: (b: Uint8Array) => Uint8Array): AnyObject {
  const o: AnyObject = {
    subject: nameObject(c.subject),
    issuer: nameObject(c.issuer),
  };
  const san = c.altNames();
  if (san === null) o.subjectaltname = 'DNS:';
  else if (san.length) o.subjectaltname = san.map(([k, v]) => `${k}:${quoted(v)}`).join(', ');
  const ia = c.infoAccess();
  if (ia) o.infoAccess = ia;
  o.ca = c.isCA();
  try {
    const key = c.publicKey();
    if (key.rsa) {
      o.modulus = hexUpper(key.rsa.n);
      o.bits = key.modulusBits();
      o.exponent = `0x${decodeBytes(key.rsa.e, 5).replace(/^0+(?=.)/, '')}`;
      o.pubkey = toBuffer(c.spki);
    } else if (key.kind === 'ec') {
      const curve = CURVES.find((x) => x === key.curve)!;
      o.bits = curve.bits;
      o.pubkey = toBuffer(key.point(rt));
      o.asn1Curve = curve.name;
      if (curve.jwk.startsWith('P-')) o.nistCurve = curve.jwk;
    }
  } catch {
    // A key type this runtime does not read: the object goes without its fields.
  }
  o.valid_from = opensslDate(c.notBefore);
  o.valid_to = opensslDate(c.notAfter);
  Object.assign(o, fingerprints(c.raw));
  const eku = c.extKeyUsage();
  if (eku) o.ext_key_usage = eku;
  o.serialNumber = hexUpper(c.serial);
  o.raw = toBuffer(c.raw);
  return o;
}

/** DNS names in the certificate (subjectAltName; the subject's CNs when there are none, as OpenSSL). */
function hostNames(c: Certificate, flags: number): string[] {
  const san = c.altNames();
  if (san === null) return [];
  const dns = san.filter(([k]) => k === 'DNS').map(([, v]) => v);
  const cn = c.subject.filter(([k]) => k === 'CN').map(([, v]) => v);
  if (flags & X509_CHECK_FLAG_NEVER_CHECK_SUBJECT) return dns;
  return dns.length && !(flags & X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT) ? dns : [...dns, ...cn];
}

export const X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT = 0x1;
export const X509_CHECK_FLAG_NO_WILDCARDS = 0x2;
export const X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS = 0x4;
export const X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS = 0x8;
export const X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS = 0x10;
export const X509_CHECK_FLAG_NEVER_CHECK_SUBJECT = 0x20;

function hostMatches(pattern: string, host: string, flags: number): boolean {
  const p = pattern.toLowerCase();
  const h = host.toLowerCase().replace(/\.$/, '');
  if (p === h) return true;
  if (flags & X509_CHECK_FLAG_NO_WILDCARDS || !p.includes('*')) return false;
  const [first, ...rest] = p.split('.');
  const [hFirst, ...hRest] = h.split('.');
  // The wildcard is in the leftmost label, at least two labels follow, and they match exactly.
  if (rest.length < 2 || rest.join('.') !== hRest.join('.') || rest.some((l) => l.includes('*'))) return false;
  if (first === '*') return hFirst.length > 0;
  if (flags & X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS || first.split('*').length !== 2) return false;
  const [pre, post] = first.split('*');
  return hFirst.length >= pre.length + post.length && hFirst.startsWith(pre) && hFirst.endsWith(post) && !p.startsWith('xn--');
}

/** The X509Certificate class's native part (node_crypto's X509Certificate). */
export function createX509Class(rt: Runtime, toBuffer: (b: Uint8Array) => Uint8Array, publicKeyHandle: (k: AsymKey) => unknown, keyOf: (handle: unknown) => AsymKey | null): {
  NativeX509Certificate: new (input: unknown) => AnyObject;
  certOf(x: unknown): Certificate | null;
} {
  const certs = new WeakMap<object, Certificate>();
  const certOf = (x: unknown): Certificate | null => (x && typeof x === 'object' ? (certs.get(x) ?? null) : null);
  const cert = (self: object): Certificate => {
    const c = certs.get(self);
    if (!c) throw Object.assign(new TypeError('Value of "this" must be of type X509Certificate'), { code: 'ERR_INVALID_THIS' });
    return c;
  };
  class NativeX509Certificate {
    constructor(input: unknown) {
      let c: Certificate | null = certOf(input) ?? (input instanceof Certificate ? input : null);
      if (!c) {
        const bytes = new Uint8Array((input as Uint8Array).buffer, (input as Uint8Array).byteOffset, (input as Uint8Array).byteLength);
        try {
          c = new Certificate(D.isPem(bytes) ? (D.pemBlocks(decodeBytes(bytes, 4)).find((b) => /CERTIFICATE/.test(b.label))?.der ?? bytes) : bytes);
        } catch {
          throw Object.assign(new Error('error:0680007B:asn1 encoding routines::header too long'), { code: 'ERR_OSSL_ASN1_HEADER_TOO_LONG' });
        }
      }
      certs.set(this, c);
      nativeCloners.set(this, () => ({ binding: 'crypto', ctor: 'CloneX509Certificate', args: [copyBytes(c.raw)] }));
    }
    subject(): string { return nameString(cert(this).subject, '\n'); }
    issuer(): string { return nameString(cert(this).issuer, '\n'); }
    subjectAltName(): string | undefined {
      const san = cert(this).altNames();
      if (san === null) throw Object.assign(new Error('Failed to format subject alternative name'), { code: 'ERR_CRYPTO_OPERATION_FAILED' });
      return san.length ? san.map(([k, v]) => `${k}:${quoted(v)}`).join(', ') : undefined;
    }
    infoAccess(): string | undefined { return cert(this).infoAccess(); }
    validFrom(): string { return opensslDate(cert(this).notBefore); }
    validTo(): string { return opensslDate(cert(this).notAfter); }
    validFromDate(): Date { return new Date(cert(this).notBefore.getTime()); }
    validToDate(): Date { return new Date(cert(this).notAfter.getTime()); }
    fingerprint(): string { return fingerprints(cert(this).raw).fingerprint; }
    fingerprint256(): string { return fingerprints(cert(this).raw).fingerprint256; }
    fingerprint512(): string { return fingerprints(cert(this).raw).fingerprint512; }
    keyUsage(): string[] | undefined { return cert(this).extKeyUsage(); }
    serialNumber(): string { return hexUpper(cert(this).serial); }
    signatureAlgorithm(): string | undefined { return SIGNATURES[cert(this).sigOid]?.name; }
    signatureAlgorithmOid(): string { return cert(this).sigOid; }
    raw(): Uint8Array { return toBuffer(cert(this).raw); }
    pem(): string { return D.pem('CERTIFICATE', cert(this).raw); }
    publicKey(): unknown { return publicKeyHandle(cert(this).publicKey()); }
    checkCA(): boolean { return cert(this).isCA(); }
    checkHost(name: string, flags: number): string | undefined {
      return hostNames(cert(this), flags).find((n) => hostMatches(n, name, flags));
    }
    checkEmail(email: string, flags: number): string | undefined {
      const c = cert(this);
      const san = c.altNames();
      if (san === null) return undefined;
      const all = san.filter(([k]) => k === 'email').map(([, v]) => v);
      if (!all.length || flags & X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT) all.push(...c.subject.filter(([k]) => k === 'emailAddress').map(([, v]) => v));
      return all.find((e) => e.toLowerCase() === email.toLowerCase()) ? email : undefined;
    }
    checkIP(ip: string): string | undefined {
      const want = canonicalIp(ip);
      const san = cert(this).altNames();
      return san && san.some(([k, v]) => k === 'IP Address' && canonicalIp(v) === want) ? ip : undefined;
    }
    checkIssued(other: unknown): boolean {
      const o = certOf(other);
      return !!o && cert(this).issuedBy(rt, o);
    }
    checkPrivateKey(handle: unknown): boolean {
      const k = keyOf(handle);
      if (!k) return false;
      try {
        return same(cert(this).spki, spki(k.publicKey(rt), rt));
      } catch {
        return false;
      }
    }
    verify(handle: unknown): boolean {
      const k = keyOf(handle);
      return !!k && cert(this).verifyWith(rt, k);
    }
    toLegacy(): AnyObject { return legacyObject(rt, cert(this), toBuffer); }
    getIssuerCert(): Certificate | undefined { return cert(this).issuerCert; }
  }
  return { NativeX509Certificate, certOf };
}

/** An IP address in a form two spellings of the same address share. */
function canonicalIp(s: string): string {
  if (!s.includes(':')) return s;
  const [head, tail] = s.split('::');
  const parse = (x: string | undefined): number[] => (x ? x.split(':').filter(Boolean).map((g) => parseInt(g, 16)) : []);
  const h = parse(head);
  const t = parse(tail);
  const groups = tail === undefined ? h : [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
  return groups.map((g) => g.toString(16)).join(':');
}
