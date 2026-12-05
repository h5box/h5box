// Asymmetric operations on AsymKey (keys.ts): signatures, RSA encryption,
// key agreement and key generation. RSA and ECDSA run in Mbed TLS's PSA
// Crypto on a digest computed here (@noble/hashes, as for createHash);
// Ed25519 and X25519 in @noble/curves.

import { ed25519, x25519 } from '@noble/curves/ed25519';
import type { Runtime } from '../runtime.ts';
import * as D from './der.ts';
import { AsymKey, type Curve, keyError, pad, pkcs1, withPsaKey, exportPsa, osslError } from './keys.ts';
import { PSA, PSA_HASH, mbedtls } from './mbedtls.ts';
import type { Lib } from './native.ts';

/** A message's digest, and the name of the hash that made it. */
export interface Hashed {
  name: string;
  digest: Uint8Array;
}

/** RSA padding and PSS salt length (Node's constants); ECDSA's signature encoding. */
export interface SignOptions {
  padding?: number;
  saltLength?: number;
  p1363?: boolean;
}

export const invalidDigest = (name?: string): Error =>
  Object.assign(new TypeError(name === undefined ? 'Invalid digest' : `Invalid digest: ${name}`), { code: 'ERR_CRYPTO_INVALID_DIGEST' });

export const RSA_PKCS1_PADDING = 1;
export const RSA_NO_PADDING = 3;
export const RSA_PKCS1_OAEP_PADDING = 4;
export const RSA_PKCS1_PSS_PADDING = 6;
const RSA_PSS_SALTLEN_DIGEST = -1;
const RSA_PSS_SALTLEN_MAX_SIGN = -2;
const RSA_PSS_SALTLEN_AUTO = -2;
/** Mbed TLS: verify a PSS signature whatever its salt length. */
const SALT_LEN_ANY = -1;

const opFailed = (what: string): Error => Object.assign(new Error(what), { code: 'ERR_CRYPTO_OPERATION_FAILED' });

const psaHash = (name: string): number => {
  const h = PSA_HASH[name];
  if (h === undefined) throw invalidDigest(name);
  return h;
};

/** PSA's algorithm for a PKCS#1 v1.5 or ECDSA signature. */
function signAlgorithm(key: AsymKey, hashName: string): number {
  const h = psaHash(hashName);
  return (key.kind === 'ec' ? PSA.ALG_ECDSA : PSA.ALG_RSA_PKCS1V15_SIGN) | (h & 0xff);
}

const isPss = (key: AsymKey, opts: SignOptions): boolean => key.kind === 'rsa-pss' || (!!key.rsa && opts.padding === RSA_PKCS1_PSS_PADDING);

/** Runs fn on an Mbed TLS RSA context (PSS with a chosen salt, raw RSA: what PSA leaves out). */
function withRsa<T>(rt: Runtime, key: AsymKey, priv: boolean, fn: (lib: Lib, ctx: number, len: number) => T): T {
  const lib = mbedtls(rt);
  const der = pkcs1(priv ? key : key.publicKey(rt));
  const p = lib.put(der);
  const ctx = lib.x.nt_rsa_new(priv ? 1 : 0, p, der.length);
  lib.free(p);
  if (!ctx) throw keyError(lib, lib.x.nt_status());
  try {
    return fn(lib, ctx, lib.x.nt_rsa_len(ctx));
  } finally {
    lib.x.nt_rsa_free(ctx);
  }
}

/** RSA-PSS as Node does it: salt length and MGF1 hash from the options or the key's parameters. */
function pss(rt: Runtime, key: AsymKey, hash: Hashed, opts: SignOptions, signature: Uint8Array | null): Uint8Array | boolean {
  const md = psaHash(hash.name) & 0xff;
  const mgf1 = psaHash(key.pss?.mgf1 ?? hash.name) & 0xff;
  let salt = opts.saltLength ?? key.pss?.salt ?? (signature ? RSA_PSS_SALTLEN_AUTO : RSA_PSS_SALTLEN_MAX_SIGN);
  const h = hash.digest;
  return withRsa(rt, key, signature === null, (lib, ctx, len) => {
    const maxSalt = Math.ceil((key.modulusBits() - 1) / 8) - h.length - 2;
    if (salt === RSA_PSS_SALTLEN_DIGEST) salt = h.length;
    if (signature) {
      if (salt === RSA_PSS_SALTLEN_AUTO) salt = SALT_LEN_ANY;
      else if (salt < 0 || salt > maxSalt) return false;
      if (signature.length !== len) return false;
      const hp = lib.put(h);
      const sp = lib.put(signature);
      const r = lib.x.nt_rsa_pss_verify(ctx, md, mgf1, hp, h.length, salt, sp);
      lib.free(hp, sp);
      return r === 0;
    }
    if (salt === RSA_PSS_SALTLEN_MAX_SIGN) salt = maxSalt;
    if (salt < 0 || salt > maxSalt) throw osslError('data too large for key size', 'rsa routines');
    const r = lib.run([h], len, ([hp], out) => lib.x.nt_rsa_pss_sign(ctx, md, mgf1, hp, h.length, salt, out) || len);
    if (typeof r === 'number') throw keyError(lib, r);
    return r;
  });
}

/** The default digest of a key type, as OpenSSL picks it for a null algorithm. */
export function defaultDigest(key: AsymKey): string | null {
  if (key.kind === 'ed25519') return null;
  return key.pss?.hash ?? 'sha256';
}

/** ECDSA signatures: PSA's r||s to DER and back. */
function rsToDer(sig: Uint8Array): Uint8Array {
  const n = sig.length / 2;
  return D.seq(D.int(sig.subarray(0, n)), D.int(sig.subarray(n)));
}

function derToRs(der: Uint8Array, curve: Curve): Uint8Array | null {
  try {
    const [r, s] = D.items(D.parse(der, D.TAG.SEQUENCE));
    const out = new Uint8Array(2 * curve.size);
    const rb = D.uint(r);
    const sb = D.uint(s);
    if (rb.length > curve.size || sb.length > curve.size) return null;
    out.set(pad(rb, curve.size));
    out.set(pad(sb, curve.size), curve.size);
    return out;
  } catch {
    return null;
  }
}

/** Signs `data` (or, with `prehashed`, its digest). dsaEncoding: 'der' or 'ieee-p1363'. */
export function sign(rt: Runtime, key: AsymKey, hash: Hashed | null, data: Uint8Array, opts: SignOptions): Uint8Array {
  if (!key.isPrivate) throw osslError('operation not supported for this keytype', 'Provider routines');
  if (key.kind === 'ed25519') return ed25519.sign(data, key.d!);
  if (key.kind === 'x25519') throw osslError('operation not supported for this keytype', 'Provider routines');
  if (!hash) throw invalidDigest();
  if (key.kind === 'rsa-pss' && opts.padding !== undefined && opts.padding !== RSA_PKCS1_PSS_PADDING) {
    throw osslError('illegal or unsupported padding mode', 'rsa routines');
  }
  if (key.kind === 'rsa' && opts.padding !== undefined && opts.padding !== RSA_PKCS1_PADDING && opts.padding !== RSA_PKCS1_PSS_PADDING) {
    throw osslError('illegal or unsupported padding mode', 'rsa routines');
  }
  if (isPss(key, opts)) return pss(rt, key, hash, opts, null) as Uint8Array;
  const h = hash.digest;
  const alg = signAlgorithm(key, hash.name);
  const lib = mbedtls(rt);
  const { type, data: material } = key.psa(rt);
  const size = key.rsa ? key.rsa.n.length + 1 : 2 * key.curve!.size;
  const sig = withPsaKey(lib, type, alg, PSA.USAGE_SIGN_HASH, material, (id) => {
    const r = lib.run([h], size, ([hp], out) => lib.x.nt_sign_hash(id, alg >>> 0, hp, h.length, out, size));
    if (typeof r === 'number') throw keyError(lib, r);
    return r;
  });
  return key.kind === 'ec' && !opts.p1363 ? rsToDer(sig) : sig;
}

export function verify(rt: Runtime, key: AsymKey, hash: Hashed | null, data: Uint8Array, signature: Uint8Array, opts: SignOptions): boolean {
  if (key.kind === 'ed25519') {
    try {
      return ed25519.verify(signature, data, key.point(rt));
    } catch {
      return false;
    }
  }
  if (key.kind === 'x25519') throw osslError('operation not supported for this keytype', 'Provider routines');
  if (!hash) throw invalidDigest();
  if (key.kind === 'rsa-pss' && opts.padding !== undefined && opts.padding !== RSA_PKCS1_PSS_PADDING) {
    throw osslError('illegal or unsupported padding mode', 'rsa routines');
  }
  if (key.kind === 'rsa' && opts.padding !== undefined && opts.padding !== RSA_PKCS1_PADDING && opts.padding !== RSA_PKCS1_PSS_PADDING) {
    throw osslError('illegal or unsupported padding mode', 'rsa routines');
  }
  if (isPss(key, opts)) return pss(rt, key, hash, opts, signature) as boolean;
  const h = hash.digest;
  let sig: Uint8Array | null = signature;
  if (key.kind === 'ec') {
    sig = opts.p1363 ? (signature.length === 2 * key.curve!.size ? signature : null) : derToRs(signature, key.curve!);
    if (!sig) return false;
  }
  const alg = signAlgorithm(key, hash.name);
  const lib = mbedtls(rt);
  const pub = key.publicKey(rt);
  const { type, data: material } = pub.psa(rt);
  return withPsaKey(lib, type, alg, PSA.USAGE_VERIFY_HASH, material, (id) => {
    const hp = lib.put(h);
    const sp = lib.put(sig);
    const r = lib.x.nt_verify_hash(id, alg >>> 0, hp, h.length, sp, sig!.length);
    lib.free(hp, sp);
    if (r === 0) return true;
    if (r === PSA.ERROR_INVALID_SIGNATURE || r === -135 /* PSA_ERROR_INVALID_ARGUMENT */) return false;
    throw keyError(lib, r);
  });
}

/** Raw RSA, for RSA_NO_PADDING and publicDecrypt; `input` is as long as the modulus. */
function rsaRaw(rt: Runtime, key: AsymKey, priv: boolean, input: Uint8Array): Uint8Array {
  return withRsa(rt, key, priv, (lib, ctx, len) => {
    if (input.length !== len) throw osslError(input.length > len ? 'data too large for modulus' : 'data too small for key size', 'rsa routines');
    const r = lib.run([input], len, ([p], out) => lib.x.nt_rsa_raw(ctx, priv ? 1 : 0, p, out) || len);
    if (typeof r === 'number') throw osslError('data too large for modulus', 'rsa routines');
    return r;
  });
}

/** publicEncrypt, privateDecrypt, privateEncrypt and publicDecrypt (the last two: PKCS#1 v1.5 type 1, a signature and its recovery). */
export function rsaCrypt(
  rt: Runtime,
  mode: 'publicEncrypt' | 'privateDecrypt' | 'privateEncrypt' | 'publicDecrypt',
  key: AsymKey,
  input: Uint8Array,
  padding: number,
  oaepHash: string,
  label: Uint8Array | null,
): Uint8Array {
  if (!key.rsa || key.kind === 'rsa-pss') throw osslError('operation not supported for this keytype', 'Provider routines');
  const lib = mbedtls(rt);
  const size = key.rsa.n.length + 1;
  if (padding === RSA_NO_PADDING) return rsaRaw(rt, key, mode.startsWith('private'), input);
  if (mode === 'publicDecrypt') {
    if (padding !== RSA_PKCS1_PADDING) throw opFailed(`publicDecrypt: padding ${padding} is not supported by this runtime`);
    // EM = 00 01 FF..FF 00 M (RFC 8017, 9.2), the padding of a PKCS#1 v1.5 signature.
    const em = rsaRaw(rt, key, false, pad(input, key.rsa.n.length));
    let i = 2;
    while (i < em.length && em[i] === 0xff) i++;
    if (em[0] !== 0 || em[1] !== 1 || i < 10 || em[i] !== 0) throw osslError('padding check failed', 'rsa routines');
    return em.slice(i + 1);
  }
  if (mode === 'privateEncrypt') {
    if (padding !== RSA_PKCS1_PADDING) throw opFailed(`privateEncrypt: padding ${padding} is not supported by this runtime`);
    const { type, data } = key.psa(rt);
    return withPsaKey(lib, type, PSA.ALG_RSA_PKCS1V15_SIGN, PSA.USAGE_SIGN_HASH, data, (id) => {
      const r = lib.run([input], size, ([p], out) => lib.x.nt_sign_hash(id, PSA.ALG_RSA_PKCS1V15_SIGN, p, input.length, out, size));
      if (typeof r === 'number') throw keyError(lib, r);
      return r;
    });
  }
  let alg: number;
  if (padding === RSA_PKCS1_OAEP_PADDING) {
    const h = PSA_HASH[oaepHash];
    if (h === undefined) throw Object.assign(new TypeError(`Invalid hash: ${oaepHash}`), { code: 'ERR_OSSL_EVP_INVALID_DIGEST' });
    alg = PSA.ALG_RSA_OAEP | (h & 0xff);
  } else if (padding === RSA_PKCS1_PADDING) {
    alg = PSA.ALG_RSA_PKCS1V15_CRYPT;
  } else {
    throw opFailed(`RSA padding ${padding} is not supported by this runtime`);
  }
  const encrypt = mode === 'publicEncrypt';
  const k = encrypt ? key.publicKey(rt) : key;
  const { type, data } = k.psa(rt);
  return withPsaKey(lib, type, alg, encrypt ? PSA.USAGE_ENCRYPT : PSA.USAGE_DECRYPT, data, (id) => {
    const r = lib.run([input, label && label.length ? label : null], size, ([p, l], out) =>
      lib.x.nt_crypt(encrypt ? 1 : 0, id, alg >>> 0, p, input.length, l, label ? label.length : 0, out, size));
    if (typeof r === 'number') {
      throw encrypt ? keyError(lib, r) : osslError(padding === RSA_PKCS1_OAEP_PADDING ? 'oaep decoding error' : 'padding check failed', 'rsa routines');
    }
    return r;
  });
}

/** ECDH and X25519: the shared secret of a private and a public key. */
export function derive(rt: Runtime, priv: AsymKey, pub: AsymKey): Uint8Array {
  if (priv.kind !== pub.kind) throw Object.assign(new Error('Incompatible key types for Diffie-Hellman'), { code: 'ERR_CRYPTO_INCOMPATIBLE_KEY' });
  if (priv.kind === 'x25519') return x25519.getSharedSecret(priv.d!, pub.point(rt));
  if (priv.kind !== 'ec' || priv.curve !== pub.curve) throw osslError('operation not supported for this keytype', 'Provider routines');
  return ecdh(rt, priv, pub.point(rt));
}

/** ECDH with a raw peer point. */
export function ecdh(rt: Runtime, priv: AsymKey, peer: Uint8Array): Uint8Array {
  const lib = mbedtls(rt);
  const { type, data } = priv.psa(rt);
  const c = priv.curve!;
  return withPsaKey(lib, type, PSA.ALG_ECDH, PSA.USAGE_DERIVE, data, (id) => {
    const r = lib.run([peer], c.size, ([p], out) => lib.x.nt_agree(id, p, peer.length, out, c.size));
    if (typeof r === 'number') {
      throw Object.assign(new Error('Public key is not valid for specified curve'), { code: 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY' });
    }
    return r;
  });
}

/** The largest RSA key the native library works with (PSA's limit): a larger one would be made by the host and fail at its first use. */
const RSA_MAX_BITS = 4096;

/** Whether the host's WebCrypto makes this RSA key (RSA key generation is slow in the box, see generateRsaHost). */
export function hostRsaWanted(rt: Runtime, bits: number, exponent: number): boolean {
  return !!rt.host.subtle && bits >= 1024 && bits <= RSA_MAX_BITS && (exponent === 0x10001 || exponent === 3);
}

/**
 * An RSA key pair made by the host's WebCrypto (native speed, a few tens of milliseconds for 2048 bits against
 * about a second in the box), and exported as JWK to hold its numbers; they stay in this process. Null when the
 * host refuses or returns a key that is not the one asked for: the caller then generates it with Mbed TLS.
 */
export async function generateRsaHost(rt: Runtime, kind: 'rsa' | 'rsa-pss', bits: number, exponent: number): Promise<AsymKey | null> {
  try {
    const subtle = rt.host.subtle!;
    const e = exponent === 3 ? Uint8Array.of(3) : Uint8Array.of(1, 0, 1);
    const pair = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: bits, publicExponent: e, hash: 'SHA-256' }, true, ['sign', 'verify']);
    const j = (await subtle.exportKey('jwk', pair.privateKey)) as Record<string, string>;
    const b = (name: string): Uint8Array => {
      const bin = atob(j[name].replace(/-/g, '+').replace(/_/g, '/'));
      return Uint8Array.from(bin, (c) => c.charCodeAt(0));
    };
    const rsa = { n: b('n'), e: b('e'), priv: ['d', 'p', 'q', 'dp', 'dq', 'qi'].map(b) };
    const int = (x: Uint8Array): bigint => x.reduce((acc, v) => (acc << 8n) | BigInt(v), 0n);
    if (int(rsa.n).toString(2).length !== bits || int(rsa.e) !== BigInt(exponent) || int(rsa.priv[1]) * int(rsa.priv[2]) !== int(rsa.n)) return null;
    return new AsymKey(kind, true, { rsa, pss: null });
  } catch {
    return null;
  }
}

/** A new key pair. */
export function generate(rt: Runtime, kind: string, opts: { bits?: number; exponent?: number; curve?: Curve }): AsymKey {
  if (kind === 'ed25519' || kind === 'x25519') {
    const d = rt.host.getRandomValues(new Uint8Array(32));
    return new AsymKey(kind, true, { d });
  }
  const lib = mbedtls(rt);
  if (kind === 'ec') {
    const c = opts.curve!;
    const type = PSA.ECC_KEY_PAIR | c.family;
    const id = lib.x.nt_key_generate(type, c.bits, PSA.ALG_ECDSA, PSA.USAGE_EXPORT, 0, 0);
    if (id < 0) throw keyError(lib, id);
    try {
      return new AsymKey('ec', true, { curve: c, d: exportPsa(lib, id, false, c.size), pub: exportPsa(lib, id, true, 2 * c.size + 1) });
    } finally {
      lib.x.nt_key_destroy(id);
    }
  }
  // RSA: PSA exports the pair as PKCS#1 RSAPrivateKey.
  const bits = opts.bits!;
  const e = opts.exponent ?? 0x10001;
  const eBytes = e === 0x10001 ? null : D.uint(D.parse(D.int(e)));
  const ep = lib.put(eBytes);
  const id = lib.x.nt_key_generate(PSA.KEY_TYPE_RSA_KEY_PAIR, bits, PSA.ALG_RSA_PKCS1V15_SIGN, PSA.USAGE_EXPORT, ep, eBytes ? eBytes.length : 0);
  lib.free(ep);
  if (id < 0) throw keyError(lib, id);
  try {
    const der = exportPsa(lib, id, false, bits);
    const f = D.items(D.parse(der, D.TAG.SEQUENCE));
    return new AsymKey(kind === 'rsa-pss' ? 'rsa-pss' : 'rsa', true, {
      rsa: { n: D.uint(f[1]), e: D.uint(f[2]), priv: f.slice(3, 9).map(D.uint) },
      pss: null,
    });
  } finally {
    lib.x.nt_key_destroy(id);
  }
}

/** Whether `der` is a valid point or key (WebCrypto's checks on import). */
export function validEcPoint(rt: Runtime, key: AsymKey): boolean {
  const lib = mbedtls(rt);
  const { type, data } = key.publicKey(rt).psa(rt);
  const p = lib.put(data);
  const id = lib.x.nt_key_import(type, PSA.ALG_ECDH, 0, p, data.length);
  lib.free(p);
  if (id < 0) return false;
  lib.x.nt_key_destroy(id);
  return true;
}
