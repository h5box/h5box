// Asymmetric keys for the crypto binding: what node_crypto's KeyObjectHandle
// holds, read from and written to PEM, DER (PKCS#1, PKCS#8, SPKI, SEC1, with
// encrypted PKCS#8 and old-style encrypted PEM), JWK and raw forms. RSA and
// the NIST/SEC curves compute in Mbed TLS (mbedtls.ts); Ed25519 and X25519
// in @noble/curves, which Mbed TLS lacks.

import { ed25519, x25519 } from '@noble/curves/ed25519';
import { md5, sha1 } from '@noble/hashes/legacy';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2';
import type { Runtime } from '../runtime.ts';
import { haveNative } from '../lib.ts';
import { decodeBytes, encodeString } from './buffer.ts';
import * as D from './der.ts';
import { PSA, mbedtls, strerror } from './mbedtls.ts';
import type { Lib } from './native.ts';

export const OID = {
  rsa: '1.2.840.113549.1.1.1',
  rsaPss: '1.2.840.113549.1.1.10',
  mgf1: '1.2.840.113549.1.1.8',
  ec: '1.2.840.10045.2.1',
  ed25519: '1.3.101.112',
  x25519: '1.3.101.110',
  pbes2: '1.2.840.113549.1.5.13',
  pbkdf2: '1.2.840.113549.1.5.12',
};

export interface Curve {
  /** OpenSSL's name, as Node reports it. */
  name: string;
  oid: string;
  /** The JWK and WebCrypto name. */
  jwk: string;
  /** Bytes of a coordinate or private scalar. */
  size: number;
  bits: number;
  family: number;
  /** Short Weierstrass curve y^2 = x^3 + a*x + b (mod p) of order n (all four have p ≡ 3 mod 4). */
  p: bigint;
  a: bigint;
  b: bigint;
  n: bigint;
}

export const CURVES: Curve[] = [
  {
    name: 'prime256v1', oid: '1.2.840.10045.3.1.7', jwk: 'P-256', size: 32, bits: 256, family: PSA.ECC_FAMILY_SECP_R1,
    p: 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn,
    a: 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn,
    b: 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn,
    n: 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n,
  },
  {
    name: 'secp384r1', oid: '1.3.132.0.34', jwk: 'P-384', size: 48, bits: 384, family: PSA.ECC_FAMILY_SECP_R1,
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000ffffffffn,
    a: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffeffffffff0000000000000000fffffffcn,
    b: 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn,
    n: 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n,
  },
  {
    name: 'secp521r1', oid: '1.3.132.0.35', jwk: 'P-521', size: 66, bits: 521, family: PSA.ECC_FAMILY_SECP_R1,
    p: 0x01ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffn,
    a: 0x01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffcn,
    b: 0x0051953eb9618e1c9a1f929a21a0b68540eea2da725b99b315f3b8b489918ef109e156193951ec7e937b1652c0bd3bb1bf073573df883d2c34f1ef451fd46b503f00n,
    n: 0x01fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffa51868783bf2f966b7fcc0148f709a5d03bb5c9b8899c47aebb6fb71e91386409n,
  },
  {
    name: 'secp256k1', oid: '1.3.132.0.10', jwk: 'secp256k1', size: 32, bits: 256, family: PSA.ECC_FAMILY_SECP_K1,
    p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
    a: 0n,
    b: 7n,
    n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  },
];

function bytesToBigInt(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = 0; i < b.length; i++) v = (v << 8n) | BigInt(b[i]);
  return v;
}

function bigIntToBytes(v: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--, v >>= 8n) out[i] = Number(v & 0xffn);
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = base % mod;
  for (let e = exp; e > 0n; e >>= 1n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
  }
  return r;
}

/** Validates and normalizes an uncompressed (04), compressed (02/03), or hybrid (06/07) EC point to 04||x||y. */
export function normalizeEcPoint(c: Curve, data: Uint8Array): Uint8Array | null {
  if (data.length === 0) return null;
  const tag = data[0];
  const { p, a, b, size } = c;
  if ((tag === 4 || tag === 6 || tag === 7) && data.length === 1 + 2 * size) {
    const x = bytesToBigInt(data.subarray(1, 1 + size));
    const y = bytesToBigInt(data.subarray(1 + size));
    if (x >= p || y >= p) return null;
    if (tag !== 4 && (y & 1n) !== BigInt(tag & 1)) return null;
    const lhs = (y * y) % p;
    const rhs = ((((x * x) % p + a) % p) * x + b) % p;
    if (lhs !== rhs) return null;
    if (tag === 4) return data;
    const out = new Uint8Array(data.length);
    out.set(data);
    out[0] = 4;
    return out;
  }
  if ((tag === 2 || tag === 3) && data.length === 1 + size) {
    const x = bytesToBigInt(data.subarray(1));
    if (x >= p) return null;
    const rhs = ((((x * x) % p + a) % p) * x + b) % p;
    let y = modPow(rhs, (p + 1n) >> 2n, p);
    if ((y * y) % p !== rhs) return null;
    if ((y & 1n) !== BigInt(tag & 1)) y = p - y;
    const out = new Uint8Array(1 + 2 * size);
    out[0] = 4;
    out.set(data.subarray(1), 1);
    out.set(bigIntToBytes(y, size), 1 + size);
    return out;
  }
  return null;
}

export function curveNamed(name: string): Curve | undefined {
  const n = name === 'secp256r1' ? 'prime256v1' : name;
  return CURVES.find((c) => c.name === n || c.jwk === n);
}

/** Hash names Node uses, by their OIDs (RSA-PSS parameters, X.509, PBKDF2's PRF). */
export const HASH_OIDS: Record<string, string> = {
  '1.3.14.3.2.26': 'sha1',
  '2.16.840.1.101.3.4.2.4': 'sha224',
  '2.16.840.1.101.3.4.2.1': 'sha256',
  '2.16.840.1.101.3.4.2.2': 'sha384',
  '2.16.840.1.101.3.4.2.3': 'sha512',
  '1.2.840.113549.2.7': 'sha1',
  '1.2.840.113549.2.8': 'sha224',
  '1.2.840.113549.2.9': 'sha256',
  '1.2.840.113549.2.10': 'sha384',
  '1.2.840.113549.2.11': 'sha512',
};

export type KeyKind = 'rsa' | 'rsa-pss' | 'ec' | 'ed25519' | 'x25519';

export interface Rsa {
  n: Uint8Array;
  e: Uint8Array;
  /** d, p, q, dp, dq, qi: a private key's. */
  priv?: Uint8Array[];
}

export interface PssParams {
  hash?: string;
  mgf1?: string;
  salt?: number;
}

/** An OpenSSL-style error, as node_crypto reports them (code ERR_OSSL_*). */
export function osslError(reason: string, library = 'DECODER routines', ctor: ErrorConstructor = Error): Error {
  return Object.assign(new ctor(`error:1E08010C:${library}::${reason}`), {
    library,
    reason,
    code: `ERR_OSSL_${reason.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
  });
}

export const unsupportedKey = (): Error => osslError('unsupported');

/** An asymmetric key, private or public. */
export class AsymKey {
  readonly kind: KeyKind;
  readonly isPrivate: boolean;
  readonly rsa?: Rsa;
  readonly pss?: PssParams | null;
  readonly curve?: Curve;
  /** EC: the private scalar; Ed25519/X25519: the private key. */
  readonly d?: Uint8Array;
  private pub?: Uint8Array;

  constructor(kind: KeyKind, isPrivate: boolean, f: { rsa?: Rsa; pss?: PssParams | null; curve?: Curve; d?: Uint8Array; pub?: Uint8Array }) {
    this.kind = kind;
    this.isPrivate = isPrivate;
    this.rsa = f.rsa;
    this.pss = f.pss;
    this.curve = f.curve;
    this.d = f.d;
    this.pub = f.pub;
  }

  /** EC: the uncompressed point; Ed25519/X25519: the 32-byte public key. */
  point(rt: Runtime): Uint8Array {
    if (this.pub) return this.pub;
    if (this.kind === 'ed25519') this.pub = ed25519.getPublicKey(this.d!);
    else if (this.kind === 'x25519') this.pub = x25519.getPublicKey(this.d!);
    else this.pub = psaPublic(mbedtls(rt), this);
    return this.pub;
  }

  publicKey(rt: Runtime): AsymKey {
    if (!this.isPrivate) return this;
    const rsa = this.rsa ? { n: this.rsa.n, e: this.rsa.e } : undefined;
    return new AsymKey(this.kind, false, { rsa, pss: this.pss, curve: this.curve, pub: this.rsa ? undefined : this.point(rt) });
  }

  /** The key in PSA's import format, and its PSA type. */
  psa(rt: Runtime): { type: number; data: Uint8Array } {
    if (this.rsa) {
      return this.isPrivate
        ? { type: PSA.KEY_TYPE_RSA_KEY_PAIR, data: pkcs1(this) }
        : { type: PSA.KEY_TYPE_RSA_PUBLIC_KEY, data: pkcs1(this) };
    }
    const c = this.curve!;
    return this.isPrivate
      ? { type: PSA.ECC_KEY_PAIR | c.family, data: pad(this.d!, c.size) }
      : { type: PSA.ECC_PUBLIC_KEY | c.family, data: this.point(rt) };
  }

  modulusBits(): number {
    const n = this.rsa!.n;
    return (n.length - 1) * 8 + (32 - Math.clz32(n[0]));
  }

  equals(other: AsymKey, rt: Runtime): boolean {
    if (this.kind !== other.kind || this.isPrivate !== other.isPrivate) return false;
    const a = this.isPrivate ? pkcs8(this, rt) : spki(this, rt);
    const b = other.isPrivate ? pkcs8(other, rt) : spki(other, rt);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }
}

/** Left-pads a big-endian number to `size` bytes. */
export function pad(b: Uint8Array, size: number): Uint8Array {
  if (b.length >= size) return b.subarray(b.length - size);
  const out = new Uint8Array(size);
  out.set(b, size - b.length);
  return out;
}

function psaPublic(lib: Lib, key: AsymKey): Uint8Array {
  const c = key.curve!;
  const data = pad(key.d!, c.size);
  return withPsaKey(lib, PSA.ECC_KEY_PAIR | c.family, PSA.ALG_ECDSA, 0, data, (id) => exportPsa(lib, id, true, 2 * c.size + 1));
}

/** Imports `data` as a PSA key for `alg`, runs fn, destroys the key. */
export function withPsaKey<T>(lib: Lib, type: number, alg: number, usage: number, data: Uint8Array, fn: (id: number) => T): T {
  const p = lib.put(data);
  const id = lib.x.nt_key_import(type, alg >>> 0, usage, p, data.length);
  lib.free(p);
  if (id < 0) throw keyError(lib, id);
  try {
    return fn(id);
  } finally {
    lib.x.nt_key_destroy(id);
  }
}

export function exportPsa(lib: Lib, id: number, pub: boolean, size: number): Uint8Array {
  const r = lib.run([], size, (_, out) => lib.x.nt_key_export(id, pub ? 1 : 0, out, size));
  if (typeof r === 'number') throw keyError(lib, r);
  return r;
}

/** PSA's statuses (psa/crypto_values.h); mbedtls_strerror knows only Mbed TLS's own codes. */
const PSA_ERRORS: Record<number, string> = {
  [-132]: 'generic error', [-133]: 'operation not permitted', [-134]: 'operation not supported', [-135]: 'invalid argument',
  [-136]: 'invalid key handle', [-137]: 'bad state', [-138]: 'buffer too small', [-141]: 'insufficient memory',
  [-148]: 'insufficient entropy', [-149]: 'invalid signature', [-150]: 'invalid padding', [-151]: 'corruption detected',
  [-152]: 'data corrupt', [-153]: 'data invalid',
};

export function keyError(lib: Lib, code: number): Error {
  return Object.assign(new Error(PSA_ERRORS[code] ?? strerror(lib, code)), { code: 'ERR_CRYPTO_OPERATION_FAILED' });
}

// --- reading ---------------------------------------------------------------------------------

function algorithmId(d: D.Der): { oid: string; params: D.Der | null } {
  const [o, params] = D.items(d);
  return { oid: D.oidString(o), params: params ?? null };
}

function rsaPublic(der: Uint8Array, lenient = false): Rsa {
  if (lenient && der.length >= 2 && der[0] === D.TAG.SEQUENCE && der[1] === 0x80) {
    // Indefinite-length BER SEQUENCE: two INTEGERs followed by EOC (00 00).
    const n = D.read(der, 2);
    const e = D.read(der, 2 + n.raw.length);
    const end = 2 + n.raw.length + e.raw.length;
    if (end + 2 > der.length || der[end] !== 0 || der[end + 1] !== 0) throw new D.DerError('bad BER RSA public key');
    return { n: D.uint(n), e: D.uint(e) };
  }
  const top = lenient ? D.read(der) : D.parse(der, D.TAG.SEQUENCE);
  if (top.tag !== D.TAG.SEQUENCE) throw new D.DerError('unexpected DER tag');
  const f = D.items(top);
  if (f.length !== 2) throw new D.DerError('expected 2 RSA public key integers');
  return { n: D.uint(f[0]), e: D.uint(f[1]) };
}

function rsaPrivate(der: Uint8Array): Rsa {
  const f = D.items(D.parse(der, D.TAG.SEQUENCE));
  if (f.length < 9) throw unsupportedKey();
  return { n: D.uint(f[1]), e: D.uint(f[2]), priv: f.slice(3, 9).map(D.uint) };
}

function pssParams(params: D.Der | null): PssParams | null {
  if (!params || params.tag !== D.TAG.SEQUENCE || params.body.length === 0) return null;
  const out: PssParams = {};
  for (const f of D.items(params)) {
    const inner = D.items(f)[0];
    if (f.tag === 0xa0) out.hash = HASH_OIDS[algorithmId(inner).oid];
    else if (f.tag === 0xa1) {
      const mgf = algorithmId(inner);
      if (mgf.params) out.mgf1 = HASH_OIDS[algorithmId(mgf.params).oid];
    } else if (f.tag === 0xa2) out.salt = D.small(inner);
  }
  if (out.hash && !out.mgf1) out.mgf1 = out.hash;
  return out;
}

function curveOf(params: D.Der | null): Curve {
  const c = params && params.tag === D.TAG.OID ? CURVES.find((x) => x.oid === D.oidString(params)) : undefined;
  if (!c) throw unsupportedKey();
  return c;
}

/** SEC1 ECPrivateKey; `curve` comes from PKCS#8's algorithm when the key leaves it out. */
function sec1(der: Uint8Array, curve?: Curve): AsymKey {
  const f = D.items(D.parse(der, D.TAG.SEQUENCE));
  const d = f[1].body;
  let pub: Uint8Array | undefined;
  for (const x of f.slice(2)) {
    if (x.tag === 0xa0) curve = curveOf(D.items(x)[0]);
    else if (x.tag === 0xa1) pub = D.bits(D.items(x)[0]);
  }
  if (!curve) throw unsupportedKey();
  const dVal = bytesToBigInt(d);
  if (d.length === 0 || dVal === 0n || dVal >= curve.n) throw unsupportedKey();
  let normPub: Uint8Array | undefined;
  if (pub) {
    normPub = normalizeEcPoint(curve, pub) ?? undefined;
    if (!normPub) throw unsupportedKey();
  }
  return new AsymKey('ec', true, { curve, d: pad(d, curve.size), pub: normPub });
}

export function fromSpki(der: Uint8Array): AsymKey {
  const [alg, key] = D.items(D.parse(der, D.TAG.SEQUENCE));
  const { oid, params } = algorithmId(alg);
  const bytes = D.bits(key);
  switch (oid) {
    case OID.rsa:
      return new AsymKey('rsa', false, { rsa: rsaPublic(bytes) });
    case OID.rsaPss:
      return new AsymKey('rsa-pss', false, { rsa: rsaPublic(bytes), pss: pssParams(params) });
    case OID.ec: {
      const curve = curveOf(params);
      const norm = normalizeEcPoint(curve, bytes);
      if (!norm) throw unsupportedKey();
      return new AsymKey('ec', false, { curve, pub: norm });
    }
    case OID.ed25519:
      return new AsymKey('ed25519', false, { pub: bytes });
    case OID.x25519:
      return new AsymKey('x25519', false, { pub: bytes });
  }
  throw unsupportedKey();
}

export function fromPkcs8(der: Uint8Array): AsymKey {
  const f = D.items(D.parse(der, D.TAG.SEQUENCE));
  const { oid, params } = algorithmId(f[1]);
  const priv = f[2].body;
  switch (oid) {
    case OID.rsa:
      return new AsymKey('rsa', true, { rsa: rsaPrivate(priv) });
    case OID.rsaPss:
      return new AsymKey('rsa-pss', true, { rsa: rsaPrivate(priv), pss: pssParams(params) });
    case OID.ec:
      return sec1(priv, curveOf(params));
    case OID.ed25519:
    case OID.x25519:
      return new AsymKey(oid === OID.ed25519 ? 'ed25519' : 'x25519', true, { d: D.parse(priv, D.TAG.OCTET_STRING).body });
  }
  throw unsupportedKey();
}

export const KEY_ENCODING = { PKCS1: 0, PKCS8: 1, SPKI: 2, SEC1: 3 } as const;

/** A DER key: `encoding` when given, else whatever it parses as (private first when `wantPrivate`). */
function fromDer(der: Uint8Array, encoding: number | null, isPublic: boolean | null, passphrase: Uint8Array | null, rt: Runtime): AsymKey {
  const attempts: (() => AsymKey)[] = [];
  if (encoding === KEY_ENCODING.SPKI) attempts.push(() => fromSpki(der));
  else if (encoding === KEY_ENCODING.PKCS8) attempts.push(() => fromPkcs8OrEncrypted(der, passphrase, rt));
  else if (encoding === KEY_ENCODING.SEC1) attempts.push(() => sec1(der));
  else if (encoding === KEY_ENCODING.PKCS1) {
    if (isPublic !== false) attempts.push(() => new AsymKey('rsa', false, { rsa: rsaPublic(der, true) }));
    if (isPublic !== true) attempts.push(() => new AsymKey('rsa', true, { rsa: rsaPrivate(der) }));
  } else {
    if (isPublic !== true) attempts.push(() => fromPkcs8OrEncrypted(der, passphrase, rt), () => new AsymKey('rsa', true, { rsa: rsaPrivate(der) }), () => sec1(der));
    if (isPublic !== false) attempts.push(() => fromSpki(der), () => new AsymKey('rsa', false, { rsa: rsaPublic(der, true) }));
  }
  for (const a of attempts) {
    try {
      return a();
    } catch (e) {
      if (!(e instanceof D.DerError) && (e as { code?: string }).code !== 'ERR_OSSL_UNSUPPORTED') throw e;
    }
  }
  throw unsupportedKey();
}

function fromPkcs8OrEncrypted(der: Uint8Array, passphrase: Uint8Array | null, rt: Runtime): AsymKey {
  const f = D.items(D.parse(der, D.TAG.SEQUENCE));
  if (f[0].tag === D.TAG.SEQUENCE) {
    // EncryptedPrivateKeyInfo.
    if (passphrase === null) throw missingPassphrase();
    return decrypted(() => fromPkcs8(decryptPkcs8(f, passphrase, rt)));
  }
  return fromPkcs8(der);
}

function missingPassphrase(): Error {
  return Object.assign(new TypeError('Passphrase required for encrypted key'), { code: 'ERR_MISSING_PASSPHRASE' });
}

const badDecrypt = (): Error => osslError('bad decrypt', 'Provider routines');

/**
 * Parses what a passphrase decrypted. A wrong passphrase leaves valid padding
 * once in 256 times, and then bytes that are no key: that is a bad decrypt too.
 */
function decrypted(parse: () => AsymKey): AsymKey {
  try {
    return parse();
  } catch (e) {
    throw e instanceof D.DerError ? badDecrypt() : e;
  }
}

/** The private keys and public keys a PEM block can hold. */
function fromPem(text: string, isPublic: boolean | null, passphrase: Uint8Array | null, rt: Runtime): AsymKey {
  for (const block of D.pemBlocks(text)) {
    const { label, der } = block;
    if (isPublic !== true) {
      if (label === 'PRIVATE KEY') return fromPkcs8(der);
      if (label === 'ENCRYPTED PRIVATE KEY') return fromPkcs8OrEncrypted(der, passphrase, rt);
      if (label === 'RSA PRIVATE KEY' || label === 'EC PRIVATE KEY') {
        const encrypted = block.headers['Proc-Type']?.includes('ENCRYPTED');
        const plain = encrypted ? decryptLegacy(block, passphrase, rt) : der;
        const parse = (): AsymKey => (label === 'RSA PRIVATE KEY' ? new AsymKey('rsa', true, { rsa: rsaPrivate(plain) }) : sec1(plain));
        return encrypted ? decrypted(parse) : parse();
      }
    }
    if (isPublic !== false) {
      if (label === 'PUBLIC KEY') return fromSpki(der);
      if (label === 'RSA PUBLIC KEY') return new AsymKey('rsa', false, { rsa: rsaPublic(der, true) });
      if (label === 'CERTIFICATE' || label === 'X509 CERTIFICATE' || label === 'TRUSTED CERTIFICATE') return fromSpki(certificateSpki(der));
    }
  }
  throw osslError('no start line', 'PEM routines');
}

/** A certificate's SubjectPublicKeyInfo. */
export function certificateSpki(der: Uint8Array): Uint8Array {
  const tbs = D.items(D.items(D.parse(der, D.TAG.SEQUENCE))[0]);
  return tbs[tbs[0].tag === 0xa0 ? 6 : 5].raw;
}

function jwkBytes(v: unknown): Uint8Array {
  if (typeof v !== 'string') throw jwkError();
  return encodeString(v, 7);
}

const jwkError = (msg = 'Invalid JWK data'): Error => Object.assign(new TypeError(msg), { code: 'ERR_CRYPTO_INVALID_JWK' });

function stripLeadingZeros(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length && b[i] === 0) i++;
  return b.subarray(i);
}

export function fromJwk(jwk: Record<string, unknown>, isPublic: boolean | null, rt?: Runtime): AsymKey {
  const priv = isPublic === true ? false : jwk.d !== undefined;
  switch (jwk.kty) {
    case 'RSA': {
      if (isPublic === false && !priv) throw jwkError();
      const rsa: Rsa = { n: jwkBytes(jwk.n), e: jwkBytes(jwk.e) };
      if (priv) {
        rsa.priv = ['d', 'p', 'q', 'dp', 'dq', 'qi'].map((k) => jwkBytes(jwk[k]));
        if (bytesToBigInt(rsa.priv[1]) * bytesToBigInt(rsa.priv[2]) !== bytesToBigInt(rsa.n)) throw jwkError();
      }
      return new AsymKey('rsa', priv, { rsa });
    }
    case 'EC': {
      const curve = curveNamed(String(jwk.crv));
      if (!curve) throw jwkError('Unsupported JWK EC curve: ' + String(jwk.crv) + '.');
      if (isPublic === false && !priv) throw jwkError();
      const x = stripLeadingZeros(jwkBytes(jwk.x));
      const y = stripLeadingZeros(jwkBytes(jwk.y));
      if (x.length > curve.size || y.length > curve.size) throw jwkError();
      const pub = new Uint8Array(1 + 2 * curve.size);
      pub[0] = 4;
      pub.set(pad(x, curve.size), 1);
      pub.set(pad(y, curve.size), 1 + curve.size);
      if (!normalizeEcPoint(curve, pub)) throw jwkError();
      if (!priv) return new AsymKey('ec', false, { curve, pub });
      const rawD = jwkBytes(jwk.d);
      const dStripped = stripLeadingZeros(rawD);
      const dVal = bytesToBigInt(dStripped);
      if (rawD.length === 0 || dStripped.length > curve.size || dVal === 0n || dVal >= curve.n) throw jwkError();
      const d = pad(dStripped, curve.size);
      const key = new AsymKey('ec', true, { curve, d });
      if (rt && haveNative()) {
        const derived = key.point(rt);
        if (derived.length !== pub.length || !derived.every((v, i) => v === pub[i])) throw jwkError();
      }
      return new AsymKey('ec', true, { curve, pub, d });
    }
    case 'OKP': {
      const crv = jwk.crv;
      if (crv !== 'Ed25519' && crv !== 'X25519') throw jwkError('Invalid JWK OKP key');
      const kind = crv === 'Ed25519' ? 'ed25519' : 'x25519';
      const xVal = jwk.x;
      if (typeof xVal !== 'string') throw jwkError('Invalid JWK OKP key');
      const pub = encodeString(xVal, 7);
      if (pub.length !== 32) throw jwkError('Invalid JWK OKP key');
      const dVal = jwk.d;
      if (isPublic === false || (isPublic !== true && dVal !== undefined)) {
        if (typeof dVal !== 'string') throw jwkError('Invalid JWK OKP key');
        const d = encodeString(dVal, 7);
        if (d.length !== 32) throw jwkError('Invalid JWK OKP key');
        return new AsymKey(kind, true, { pub, d });
      }
      return new AsymKey(kind, false, { pub });
    }
  }
  throw jwkError('Invalid JWK "kty" Parameter');
}

const RAW_INCOMPATIBLE = new Set(['rsa', 'rsa-pss', 'dsa', 'dh']);
const RAW_UNSUPPORTED = new Set([
  'ed448', 'x448', 'ml-dsa-44', 'ml-dsa-65', 'ml-dsa-87', 'ml-kem-512', 'ml-kem-768', 'ml-kem-1024',
]);

/** Raw keys (Node 24's raw-public, raw-private, raw-seed formats; WebCrypto's raw). */
export function fromRaw(data: Uint8Array, kind: string, curveName: string | null, format: number, rt: Runtime): AsymKey {
  if (RAW_INCOMPATIBLE.has(kind)) {
    throw Object.assign(new Error('Incompatible key options'), { code: 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS' });
  }
  if (RAW_UNSUPPORTED.has(kind) || kind.startsWith('slh-dsa-')) {
    throw Object.assign(new TypeError('Unsupported key type'), { code: 'ERR_INVALID_ARG_VALUE' });
  }
  if (kind !== 'ec' && kind !== 'ed25519' && kind !== 'x25519') {
    throw Object.assign(new TypeError(`Invalid asymmetricKeyType: ${kind.split('\0')[0]}`), { code: 'ERR_INVALID_ARG_VALUE' });
  }
  if (format === KEY_FORMAT.RAW_SEED) {
    throw Object.assign(new Error('Incompatible key options'), { code: 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS' });
  }
  const isPrivate = format === KEY_FORMAT.RAW_PRIVATE;
  if (kind === 'ec') {
    const curve = curveName ? curveNamed(curveName) : undefined;
    if (!curve) throw Object.assign(new TypeError('Invalid EC curve name'), { code: 'ERR_CRYPTO_INVALID_CURVE' });
    if (isPrivate) return new AsymKey('ec', true, { curve, d: pad(data, curve.size) });
    const norm = normalizeEcPoint(curve, data);
    if (!norm) throw unsupportedKey();
    return new AsymKey('ec', false, { curve, pub: norm });
  }
  if (data.length === 32) {
    return new AsymKey(kind, isPrivate, isPrivate ? { d: data } : { pub: data });
  }
  void rt;
  throw unsupportedKey();
}

/** Formats of KeyObjectHandle.init and export (node_crypto's PKFormatType). */
export const KEY_FORMAT = { DER: 0, PEM: 1, JWK: 2, RAW_PUBLIC: 3, RAW_PRIVATE: 4, RAW_SEED: 5, STORE: 6 } as const;

/** Reads a key the way node_crypto's ParsePublicKeyOrPrivateKey / ParsePrivateKey do. */
export function parseKey(
  rt: Runtime,
  data: Uint8Array | Record<string, unknown>,
  format: number | null,
  encoding: number | string | null,
  passphrase: Uint8Array | null,
  namedCurve: string | null,
  isPublic: boolean | null,
): AsymKey {
  if (format === KEY_FORMAT.JWK) return fromJwk(data as Record<string, unknown>, isPublic, rt);
  const bytes = data as Uint8Array;
  if (format === KEY_FORMAT.RAW_PUBLIC || format === KEY_FORMAT.RAW_PRIVATE || format === KEY_FORMAT.RAW_SEED) {
    return fromRaw(bytes, String(encoding), namedCurve, format, rt);
  }
  if (format === KEY_FORMAT.DER) return fromDer(bytes, encoding as number | null, isPublic, passphrase, rt);
  if (format === KEY_FORMAT.STORE) throw unsupportedKey();
  return D.isPem(bytes) ? fromPem(decodeBytes(bytes, 4), isPublic, passphrase, rt) : fromDer(bytes, encoding as number | null, isPublic, passphrase, rt);
}

// --- writing ---------------------------------------------------------------------------------

function algorithmIdentifier(key: AsymKey): Uint8Array {
  switch (key.kind) {
    case 'rsa':
      return D.seq(D.oid(OID.rsa), D.derNull());
    case 'rsa-pss':
      return key.pss ? D.seq(D.oid(OID.rsaPss), pssEncode(key.pss)) : D.seq(D.oid(OID.rsaPss));
    case 'ec':
      return D.seq(D.oid(OID.ec), D.oid(key.curve!.oid));
    case 'ed25519':
      return D.seq(D.oid(OID.ed25519));
    case 'x25519':
      return D.seq(D.oid(OID.x25519));
  }
}

const HASH_OID_BY_NAME: Record<string, string> = {
  sha1: '1.3.14.3.2.26', sha224: '2.16.840.1.101.3.4.2.4', sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2', sha512: '2.16.840.1.101.3.4.2.3',
};

function pssEncode(p: PssParams): Uint8Array {
  const parts: Uint8Array[] = [];
  if (p.hash && p.hash !== 'sha1') parts.push(D.explicit(0, D.seq(D.oid(HASH_OID_BY_NAME[p.hash]))));
  if (p.mgf1 && p.mgf1 !== 'sha1') parts.push(D.explicit(1, D.seq(D.oid(OID.mgf1), D.seq(D.oid(HASH_OID_BY_NAME[p.mgf1])))));
  if (p.salt !== undefined && p.salt !== 20) parts.push(D.explicit(2, D.int(p.salt)));
  return D.seq(...parts);
}

export function pkcs1(key: AsymKey): Uint8Array {
  const r = key.rsa!;
  return key.isPrivate ? D.seq(D.int(0), D.int(r.n), D.int(r.e), ...r.priv!.map((x) => D.int(x))) : D.seq(D.int(r.n), D.int(r.e));
}

export function sec1Der(key: AsymKey, rt: Runtime, withCurve = true): Uint8Array {
  const c = key.curve!;
  return D.seq(D.int(1), D.octets(pad(key.d!, c.size)), ...(withCurve ? [D.explicit(0, D.oid(c.oid))] : []), D.explicit(1, D.bitString(key.point(rt))));
}

export function spki(key: AsymKey, rt: Runtime): Uint8Array {
  const pub = key.rsa ? pkcs1(key.publicKey(rt)) : key.point(rt);
  return D.seq(algorithmIdentifier(key), D.bitString(pub));
}

export function pkcs8(key: AsymKey, rt: Runtime): Uint8Array {
  let priv: Uint8Array;
  if (key.rsa) priv = pkcs1(key);
  else if (key.kind === 'ec') priv = sec1Der(key, rt, false);
  else priv = D.octets(key.d!);
  return D.seq(D.int(0), algorithmIdentifier(key), D.octets(priv));
}

export function jwk(key: AsymKey, rt: Runtime, out: Record<string, unknown>): Record<string, unknown> {
  const b64 = (b: Uint8Array): string => decodeBytes(b, 7);
  if (key.rsa) {
    out.kty = 'RSA';
    out.n = b64(key.rsa.n);
    out.e = b64(key.rsa.e);
    if (key.isPrivate) ['d', 'p', 'q', 'dp', 'dq', 'qi'].forEach((k, i) => (out[k] = b64(key.rsa!.priv![i])));
  } else if (key.kind === 'ec') {
    const c = key.curve!;
    const q = key.point(rt);
    out.kty = 'EC';
    out.crv = c.jwk;
    out.x = b64(q.subarray(1, 1 + c.size));
    out.y = b64(q.subarray(1 + c.size));
    if (key.isPrivate) out.d = b64(pad(key.d!, c.size));
  } else {
    out.crv = key.kind === 'ed25519' ? 'Ed25519' : 'X25519';
    out.x = b64(key.point(rt));
    if (key.isPrivate) out.d = b64(key.d!);
    out.kty = 'OKP';
  }
  return out;
}

// --- encrypted keys --------------------------------------------------------------------------

const AES_CBC: Record<string, { oid: string; keyLen: number }> = {
  'aes-128-cbc': { oid: '2.16.840.1.101.3.4.1.2', keyLen: 16 },
  'aes-192-cbc': { oid: '2.16.840.1.101.3.4.1.22', keyLen: 24 },
  'aes-256-cbc': { oid: '2.16.840.1.101.3.4.1.42', keyLen: 32 },
};
const PRF: Record<string, { oid: string; hash: typeof sha256 }> = {
  sha1: { oid: '1.2.840.113549.2.7', hash: sha1 },
  sha256: { oid: '1.2.840.113549.2.9', hash: sha256 },
  sha384: { oid: '1.2.840.113549.2.10', hash: sha384 },
  sha512: { oid: '1.2.840.113549.2.11', hash: sha512 },
};

function aesCbc(rt: Runtime, encrypt: boolean, key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  const lib = mbedtls(rt);
  return withPsaKey(lib, PSA.KEY_TYPE_AES, PSA.ALG_CBC_PKCS7, encrypt ? PSA.USAGE_ENCRYPT : PSA.USAGE_DECRYPT, key, (id) => {
    const out = runCipher(lib, encrypt, id, PSA.ALG_CBC_PKCS7, iv, data);
    if (out === null) throw badDecrypt();
    return out;
  });
}

/** A whole cipher operation; null when decryption fails (bad padding). */
export function runCipher(lib: Lib, encrypt: boolean, id: number, alg: number, iv: Uint8Array, data: Uint8Array): Uint8Array | null {
  const ivp = lib.put(iv);
  const op = lib.x.nt_cipher_new(encrypt ? 1 : 0, id, alg >>> 0, ivp, iv.length);
  lib.free(ivp);
  if (!op) throw keyError(lib, lib.x.nt_status());
  try {
    const size = data.length + 32;
    const a = lib.run([data], size, ([p], out) => lib.x.nt_cipher_update(op, p, data.length, out, size));
    if (typeof a === 'number') return null;
    const b = lib.run([], 32, (_, out) => lib.x.nt_cipher_finish(op, out, 32));
    if (typeof b === 'number') return null;
    const all = new Uint8Array(a.length + b.length);
    all.set(a);
    all.set(b, a.length);
    return all;
  } finally {
    lib.x.nt_cipher_free(op);
  }
}

function decryptPkcs8(f: D.Der[], passphrase: Uint8Array, rt: Runtime): Uint8Array {
  const { oid, params } = algorithmId(f[0]);
  if (oid !== OID.pbes2 || !params) throw unsupportedKey();
  const [kdf, enc] = D.items(params);
  const k = algorithmId(kdf);
  if (k.oid !== OID.pbkdf2 || !k.params) throw unsupportedKey();
  const kp = D.items(k.params);
  const salt = kp[0].body;
  const iterations = D.small(kp[1]);
  const prfAlg = kp.find((x) => x.tag === D.TAG.SEQUENCE);
  const prfName = prfAlg ? HASH_OIDS[algorithmId(prfAlg).oid] : 'sha1';
  const e = algorithmId(enc);
  const cipher = Object.values(AES_CBC).find((c) => c.oid === e.oid);
  if (!cipher || !e.params || !PRF[prfName]) throw unsupportedKey();
  const key = pbkdf2(PRF[prfName].hash, passphrase, salt, { c: iterations, dkLen: cipher.keyLen });
  return aesCbc(rt, false, key, e.params.body, f[1].body);
}

/** PKCS#8 encrypted as OpenSSL 3 does by default: PBES2, PBKDF2 with HMAC-SHA256, 2048 iterations. */
export function encryptPkcs8(rt: Runtime, der: Uint8Array, cipherName: string, passphrase: Uint8Array): Uint8Array {
  const cipher = AES_CBC[cipherName.toLowerCase()];
  if (!cipher) throw Object.assign(new TypeError('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' });
  const salt = rt.host.getRandomValues(new Uint8Array(16));
  const iv = rt.host.getRandomValues(new Uint8Array(16));
  const iterations = 2048;
  const key = pbkdf2(sha256, passphrase, salt, { c: iterations, dkLen: cipher.keyLen });
  const pbkdf2Params = D.seq(D.octets(salt), D.int(iterations), D.seq(D.oid(PRF.sha256.oid), D.derNull()));
  const alg = D.seq(D.oid(OID.pbes2), D.seq(D.seq(D.oid(OID.pbkdf2), pbkdf2Params), D.seq(D.oid(cipher.oid), D.octets(iv))));
  return D.seq(alg, D.octets(aesCbc(rt, true, key, iv, der)));
}

/** OpenSSL's EVP_BytesToKey with MD5 and one round: the key of old-style encrypted PEM. */
function bytesToKey(passphrase: Uint8Array, salt: Uint8Array, keyLen: number): Uint8Array {
  const out = new Uint8Array(keyLen);
  let prev: Uint8Array = new Uint8Array(0);
  for (let at = 0; at < keyLen; at += 16) {
    const h = md5.create().update(prev).update(passphrase).update(salt.subarray(0, 8)).digest();
    out.set(h.subarray(0, Math.min(16, keyLen - at)), at);
    prev = h;
  }
  return out;
}

function decryptLegacy(block: D.Pem, passphrase: Uint8Array | null, rt: Runtime): Uint8Array {
  if (passphrase === null) throw missingPassphrase();
  const [name, ivHex] = (block.headers['DEK-Info'] ?? '').split(',');
  const cipher = AES_CBC[name.toLowerCase()];
  if (!cipher || !ivHex) throw unsupportedKey();
  const iv = encodeString(ivHex, 5);
  return aesCbc(rt, false, bytesToKey(passphrase, iv, cipher.keyLen), iv, block.der);
}

/** PKCS#1 or SEC1 PEM encrypted the old way (Proc-Type, DEK-Info), as `openssl rsa -aes256` writes it. */
export function encryptLegacyPem(rt: Runtime, label: string, der: Uint8Array, cipherName: string, passphrase: Uint8Array): string {
  const cipher = AES_CBC[cipherName.toLowerCase()];
  if (!cipher) throw Object.assign(new TypeError('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' });
  const iv = rt.host.getRandomValues(new Uint8Array(16));
  const body = aesCbc(rt, true, bytesToKey(passphrase, iv, cipher.keyLen), iv, der);
  return D.pem(label, body, { 'Proc-Type': '4,ENCRYPTED', 'DEK-Info': `${cipherName.toUpperCase()},${decodeBytes(iv, 5).toUpperCase()}` });
}
