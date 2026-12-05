// The crypto binding (node_crypto.cc over OpenSSL), over two libraries:
// hashes, HMAC, PBKDF2, HKDF and scrypt with @noble/hashes (MIT), and the
// rest with Mbed TLS (mbedtls.ts: ciphers and AEADs, RSA, ECDSA, ECDH, key
// generation, TLS) and @noble/curves (Ed25519, X25519); AES-KW is RFC 3394
// over the ECB cipher, TurboSHAKE and KangarooTwelve (RFC 9861) are @noble/hashes'
// TurboSHAKE with the tree. Key formats are in keys.ts, X.509 in x509.ts, TLS
// contexts in tls.ts. What is still missing (classic Diffie-Hellman, DSA,
// Ed448/X448, KMAC, Argon2, ML-DSA/ML-KEM, AES-OCB, PKCS#12, primes) is a
// stand-in that throws when used.

import { hkdf } from '@noble/hashes/hkdf';
import { hmac } from '@noble/hashes/hmac';
import { md5, ripemd160, sha1 } from '@noble/hashes/legacy';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { scrypt } from '@noble/hashes/scrypt';
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from '@noble/hashes/sha2';
import { sha3_224, sha3_256, sha3_384, sha3_512, shake128, shake256 } from '@noble/hashes/sha3';
import { turboshake128, turboshake256 } from '@noble/hashes/sha3-addons';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import * as asym from './asym.ts';
import { byteLengthOf, copyBytes, decodeBytes, encodeString, encodingNumber, ownArrayBuffer, safeBytes, subBytes } from './buffer.ts';
import * as D from './der.ts';
import {
  AsymKey,
  CURVES,
  KEY_ENCODING,
  KEY_FORMAT,
  type PssParams,
  curveNamed,
  encryptLegacyPem,
  encryptPkcs8,
  fromPkcs8,
  fromSpki,
  jwk,
  normalizeEcPoint,
  osslError,
  pad,
  parseKey,
  pkcs1,
  pkcs8,
  sec1Der,
  spki,
  keyError,
} from './keys.ts';
import { PSA, mbedtls, shortTag } from './mbedtls.ts';
import { nativeCloners } from './messaging.ts';
import type { Lib } from './native.ts';
import { withStandIns } from './standin.ts';
import { createTlsCrypto } from './tls.ts';
import { createX509Class, X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT, X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS, X509_CHECK_FLAG_NEVER_CHECK_SUBJECT, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS, X509_CHECK_FLAG_NO_WILDCARDS, X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS } from './x509.ts';

interface Hasher {
  update(data: Uint8Array): Hasher;
  digest(): Uint8Array;
  clone(): Hasher;
  xof?(bytes: number): Uint8Array;
}
type HashFactory = { (data: Uint8Array): Uint8Array; create(): Hasher; outputLen: number; blockLen: number };

const HASHES: Record<string, HashFactory> = {
  md5, sha1, dss1: sha1, ripemd160, ripemd: ripemd160, rmd160: ripemd160,
  sha224, sha256, sha384, sha512, 'sha512-224': sha512_224, 'sha512-256': sha512_256,
  'sha3-224': sha3_224, 'sha3-256': sha3_256, 'sha3-384': sha3_384, 'sha3-512': sha3_512,
} as unknown as Record<string, HashFactory>;

/** Extendable-output functions, with OpenSSL's default lengths. */
const XOFS: Record<string, [typeof shake128, number]> = { shake128: [shake128, 16], shake256: [shake256, 32] };

/** OpenSSL's spellings ("RSA-SHA256", "SHA256", "sha-256", "sha256WithRSAEncryption", "ecdsa-with-SHA256"): to our keys. */
export function hashName(name: unknown): string | undefined {
  const n = String(name)
    .toLowerCase()
    .replace(/^(rsa-|ecdsa-with-)/, '')
    .replace(/withrsaencryption$/, '')
    .replace(/^sha-(\d)/, 'sha$1');
  if (HASHES[n]) return n;
  const m = n.replace(/-/g, '');
  return HASHES[m] ? m : undefined;
}
const hashOf = (name: unknown): HashFactory | undefined => {
  const n = hashName(name);
  return n ? HASHES[n] : undefined;
};

const kCryptoJobAsync = 0;
const kCryptoJobSync = 1;
const kCryptoJobWebCrypto = 2;
const kKeyTypeSecret = 0;
const kKeyTypePublic = 1;
const kKeyTypePrivate = 2;
const kSigEncDER = 0;
const kSigEncP1363 = 1;
const kSignJobModeSign = 0;
const kSignJobModeVerify = 1;
const kWebCryptoCipherEncrypt = 0;
const kKeyVariantRSA_SSA_PKCS1_v1_5 = 0;
const kKeyVariantRSA_PSS = 1;
const kKeyVariantRSA_OAEP = 2;
/** AES variants of WebCrypto's jobs: mode and key size. */
const AES_VARIANTS = ['CTR', 'CBC', 'GCM', 'KW'].flatMap((mode) => [128, 192, 256].map((bits) => ({ mode, bits })));
const POINT_CONVERSION_COMPRESSED = 2;
const POINT_CONVERSION_HYBRID = 6;

function bytesOf(data: unknown, encoding?: string): Uint8Array {
  if (typeof data === 'string') return encodeString(data, encodingNumber(encoding ?? 'utf8'));
  return safeBytes(data as ArrayBufferView | ArrayBuffer | SharedArrayBuffer);
}

/** A chunk for update(): a Uint8Array (a Buffer) as it is, no view per call; anything else as bytesOf() has it. */
const chunkOf = (data: unknown, encoding?: string): Uint8Array => (data instanceof Uint8Array ? data : bytesOf(data, encoding));

const err = (ctor: ErrorConstructor, message: string, code: string): Error => Object.assign(new ctor(message), { code });
const unknownCipher = (): Error => err(Error, 'Unknown cipher', 'ERR_CRYPTO_UNKNOWN_CIPHER');
const invalidKeyLength = (): Error => err(RangeError, 'Invalid key length', 'ERR_CRYPTO_INVALID_KEYLEN');
const invalidIv = (): Error => err(TypeError, 'Invalid initialization vector', 'ERR_CRYPTO_INVALID_IV');
const authFailed = (): Error => new Error('Unsupported state or unable to authenticate data');
const invalidTag = (n: number): Error => err(TypeError, `Invalid authentication tag length: ${n}`, 'ERR_CRYPTO_INVALID_AUTH_TAG');

// --- ciphers ---------------------------------------------------------------------------------

interface CipherSpec {
  name: string;
  nid: number;
  mode: string;
  keyLength: number;
  ivLength: number;
  blockSize: number;
  aead: boolean;
}

const AES_NIDS: Record<string, number[]> = {
  ecb: [418, 422, 426], cbc: [419, 423, 427], ofb: [420, 424, 428], cfb: [421, 425, 429],
  gcm: [895, 898, 901], ccm: [896, 899, 902], ctr: [904, 905, 906],
};
const CIPHERS = new Map<string, CipherSpec>();
for (const [mode, nids] of Object.entries(AES_NIDS)) {
  [128, 192, 256].forEach((bits, i) => {
    const name = `aes-${bits}-${mode}`;
    const aead = mode === 'gcm' || mode === 'ccm';
    CIPHERS.set(name, { name, nid: nids[i], mode, keyLength: bits / 8, ivLength: mode === 'ecb' ? 0 : aead ? 12 : 16, blockSize: mode === 'cbc' || mode === 'ecb' ? 16 : 1, aead });
    if (mode === 'cbc') CIPHERS.set(`aes${bits}`, CIPHERS.get(name)!);
    if (aead) CIPHERS.set(`id-aes${bits}-${mode}`, CIPHERS.get(name)!);
  });
}
CIPHERS.set('chacha20-poly1305', { name: 'chacha20-poly1305', nid: 1018, mode: 'stream', keyLength: 32, ivLength: 12, blockSize: 1, aead: true });

const cipherSpec = (name: unknown): CipherSpec | undefined => CIPHERS.get(String(name).toLowerCase());

/** PSA's algorithm for a cipher (AEAD: with the tag length). */
function cipherAlg(spec: CipherSpec, padding: boolean, tagLength: number): number {
  switch (spec.mode) {
    case 'cbc':
      return padding ? PSA.ALG_CBC_PKCS7 : PSA.ALG_CBC_NO_PADDING;
    case 'ecb':
      return PSA.ALG_ECB_NO_PADDING;
    case 'ctr':
      return PSA.ALG_CTR;
    case 'cfb':
      return PSA.ALG_CFB;
    case 'ofb':
      return PSA.ALG_OFB;
    case 'gcm':
      return shortTag(PSA.ALG_GCM, tagLength);
    case 'ccm':
      return shortTag(PSA.ALG_CCM, tagLength);
  }
  return PSA.ALG_CHACHA20_POLY1305;
}

function validIvLength(spec: CipherSpec, n: number): boolean {
  if (spec.mode === 'gcm') return n > 0;
  if (spec.mode === 'ccm') return n >= 7 && n <= 13;
  return n === spec.ivLength;
}

/** A cipher operation in Mbed TLS (one per Cipheriv/Decipheriv, set up on first use). */
class CipherOp {
  private readonly lib: Lib;
  private readonly id: number;
  private readonly op: number;
  private readonly aead: boolean;
  private closed = false;

  constructor(lib: Lib, spec: CipherSpec, encrypt: boolean, alg: number, key: Uint8Array, iv: Uint8Array, lengths: [number, number] | null) {
    this.lib = lib;
    this.aead = spec.aead;
    const kp = lib.put(key);
    this.id = lib.x.nt_key_import(spec.mode === 'stream' ? PSA.KEY_TYPE_CHACHA20 : PSA.KEY_TYPE_AES, alg >>> 0, encrypt ? PSA.USAGE_ENCRYPT : PSA.USAGE_DECRYPT, kp, key.length);
    lib.free(kp);
    if (this.id < 0) throw keyError(lib, this.id);
    const ivp = lib.put(iv);
    this.op = this.aead
      ? lib.x.nt_aead_new(encrypt ? 1 : 0, this.id, alg >>> 0, ivp, iv.length, lengths ? lengths[0] : 0, lengths ? lengths[1] : -1)
      : lib.x.nt_cipher_new(encrypt ? 1 : 0, this.id, alg >>> 0, ivp, iv.length);
    lib.free(ivp);
    if (!this.op) {
      const status = lib.x.nt_status();
      lib.x.nt_key_destroy(this.id);
      throw keyError(lib, status);
    }
    cleanup.register(this, { lib, id: this.id, op: this.op, aead: this.aead }, this);
  }

  ad(data: Uint8Array): void {
    const p = this.lib.put(data);
    const r = this.lib.x.nt_aead_ad(this.op, p, data.length);
    this.lib.free(p);
    if (r < 0) throw keyError(this.lib, r);
  }

  /** Output, or a negative PSA error. */
  update(data: Uint8Array): Uint8Array | number {
    const n = byteLengthOf(data);
    const size = n + 32;
    const fn = this.aead ? this.lib.x.nt_aead_update : this.lib.x.nt_cipher_update;
    return this.lib.run([data], size, ([p], out) => fn(this.op, p, n, out, size));
  }

  finish(tagLength: number): Uint8Array | number {
    const lib = this.lib;
    const r = this.aead
      ? lib.run([], 32 + tagLength, (_, out) => lib.x.nt_aead_finish(this.op, out, 32 + tagLength, tagLength))
      : lib.run([], 32, (_, out) => lib.x.nt_cipher_finish(this.op, out, 32));
    this.close();
    return r;
  }

  verify(tag: Uint8Array): Uint8Array | number {
    const lib = this.lib;
    const r = lib.run([tag], 32, ([t], out) => lib.x.nt_aead_verify(this.op, out, 32, t, tag.length));
    this.close();
    return r;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    cleanup.unregister(this);
    release({ lib: this.lib, id: this.id, op: this.op, aead: this.aead });
  }
}

interface Held {
  lib: Lib;
  id: number;
  op: number;
  aead: boolean;
}
function release(h: Held): void {
  if (h.aead) h.lib.x.nt_aead_free(h.op);
  else h.lib.x.nt_cipher_free(h.op);
  h.lib.x.nt_key_destroy(h.id);
}
/** Cipher objects dropped before final() give their Mbed TLS state back. */
const cleanup = new FinalizationRegistry<Held>(release);

/** A whole AEAD or cipher operation (WebCrypto). */
function oneShot(lib: Lib, spec: CipherSpec, encrypt: boolean, key: Uint8Array, iv: Uint8Array, data: Uint8Array, opts: { tagLength?: number; ad?: Uint8Array; padding?: boolean } = {}): Uint8Array {
  const tagLength = opts.tagLength ?? 16;
  let input = data;
  let tag: Uint8Array | null = null;
  if (spec.aead && !encrypt) {
    if (data.length < tagLength) throw osslError('bad decrypt', 'Provider routines');
    input = data.subarray(0, data.length - tagLength);
    tag = data.subarray(data.length - tagLength);
  }
  const op = new CipherOp(lib, spec, encrypt, cipherAlg(spec, opts.padding ?? true, tagLength), key, iv, null);
  try {
    if (opts.ad?.length) op.ad(opts.ad);
    const a = op.update(input);
    if (typeof a === 'number') throw keyError(lib, a);
    const b = tag ? op.verify(tag) : op.finish(tagLength);
    if (typeof b === 'number') throw spec.aead ? authFailed() : osslError('bad decrypt', 'Provider routines');
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  } finally {
    op.close();
  }
}

/** KangarooTwelve (RFC 9861): KT128 or KT256 of `message` with `custom`, `length` bytes. */
function kangarooTwelve(strength: 128 | 256, message: Uint8Array, custom: Uint8Array, length: number): Uint8Array {
  const turbo = strength === 128 ? turboshake128 : turboshake256;
  const cv = strength / 4;
  const lengthEncode = (x: number): Uint8Array => {
    const out: number[] = [];
    for (; x > 0; x = Math.floor(x / 256)) out.unshift(x % 256);
    out.push(out.length);
    return Uint8Array.from(out);
  };
  const tail = lengthEncode(custom.length);
  const s = new Uint8Array(message.length + custom.length + tail.length);
  s.set(message);
  s.set(custom, message.length);
  s.set(tail, message.length + custom.length);
  const B = 8192;
  if (s.length <= B) return turbo(s, { D: 0x07, dkLen: length });
  const n = Math.ceil(s.length / B);
  const nodes = lengthEncode(n - 1);
  const final = new Uint8Array(B + 8 + (n - 1) * cv + nodes.length + 2);
  final.set(s.subarray(0, B));
  final[B] = 3;
  for (let i = 1; i < n; i++) final.set(turbo(s.subarray(i * B, (i + 1) * B), { D: 0x0b, dkLen: cv }), B + 8 + (i - 1) * cv);
  final.set(nodes, B + 8 + (n - 1) * cv);
  final.fill(0xff, final.length - 2);
  return turbo(final, { D: 0x06, dkLen: length });
}

/** AES Key Wrap (RFC 3394) over the ECB cipher: whole 64-bit blocks, two at least to wrap, three (with the check value) to unwrap. */
function aesKeyWrap(lib: Lib, spec: CipherSpec, wrap: boolean, key: Uint8Array, data: Uint8Array): Uint8Array {
  const n = data.length / 8 - (wrap ? 0 : 1);
  if (data.length % 8 !== 0 || n < 2) throw new Error('AES key wrap: invalid input length');
  const none = new Uint8Array(0);
  const r = Array.from({ length: n }, (_, i) => copyBytes(subBytes(data, (wrap ? i : i + 1) * 8, 8)));
  let a = wrap ? new Uint8Array(8).fill(0xa6) : copyBytes(subBytes(data, 0, 8));
  const buf = new Uint8Array(16);
  const step = (t: number, i: number): void => {
    buf.set(a);
    buf.set(r[i], 8);
    if (!wrap) for (let k = 0; k < 4; k++) buf[7 - k] ^= (t >>> (8 * k)) & 0xff;
    const b = oneShot(lib, spec, wrap, key, none, buf);
    a = copyBytes(subBytes(b, 0, 8));
    r[i] = copyBytes(subBytes(b, 8, 8));
    if (wrap) for (let k = 0; k < 4; k++) a[7 - k] ^= (t >>> (8 * k)) & 0xff;
  };
  if (wrap) for (let j = 0; j < 6; j++) for (let i = 0; i < n; i++) step(n * j + i + 1, i);
  else for (let j = 5; j >= 0; j--) for (let i = n - 1; i >= 0; i--) step(n * j + i + 1, i);
  if (!wrap && !a.every((x) => x === 0xa6)) throw authFailed();
  const out = new Uint8Array(8 * (wrap ? n + 1 : n));
  if (wrap) out.set(a);
  r.forEach((x, i) => out.set(x, (wrap ? i + 1 : i) * 8));
  return out;
}

// --- the binding -----------------------------------------------------------------------------

export function createCryptoBinding(rt: Runtime): Binding {
  const Buffer = (): AnyObject => rt.require('buffer').Buffer;
  /** A Buffer on exactly the bytes of `u`: the webcrypto code takes `.buffer` of what the handle exports. */
  const toBuffer = (u: Uint8Array): Uint8Array => Buffer().from(ownArrayBuffer(u));
  const toArrayBuffer = (u: Uint8Array): ArrayBuffer => ownArrayBuffer(u);
  const output = (digest: Uint8Array, encoding?: string): string | Uint8Array =>
    encoding && encoding !== 'buffer' ? decodeBytes(digest, encodingNumber(encoding)) : toBuffer(digest);
  const aliases: Record<string, number> = Object.fromEntries(Object.keys(HASHES).map((n, i) => [n, i]));
  const lib = (): Lib => mbedtls(rt);

  const evpErr = (reason: string, code: string): Error => Object.assign(osslError(reason, 'digital envelope routines'), { code });

  class Hash {
    private readonly h: Hasher;
    private readonly xofDefault: number | undefined;
    private readonly fixedLen: number | undefined;
    private readonly xofLen: number | undefined;
    private finalized: Uint8Array | null = null;
    constructor(algorithm: string | Hash, xofLen?: number) {
      if (algorithm instanceof Hash) {
        if (algorithm.finalized) throw evpErr('final error', 'ERR_OSSL_EVP_FINAL_ERROR');
        if (algorithm.xofDefault === undefined && xofLen !== undefined && xofLen !== algorithm.fixedLen) {
          throw evpErr('not XOF or invalid length', 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH');
        }
        this.h = algorithm.h.clone();
        this.xofDefault = algorithm.xofDefault;
        this.fixedLen = algorithm.fixedLen;
        this.xofLen = this.xofDefault !== undefined ? (xofLen ?? this.xofDefault) : xofLen;
        return;
      }
      const xof = XOFS[String(algorithm).toLowerCase()];
      if (xof) {
        this.xofDefault = xof[1];
        this.xofLen = xofLen ?? xof[1];
        this.h = xof[0].create({ dkLen: Math.max(1, this.xofLen) }) as unknown as Hasher;
        return;
      }
      const f = hashOf(algorithm);
      if (!f) throw new Error('Digest method not supported');
      if (xofLen !== undefined && xofLen !== f.outputLen) {
        throw evpErr('not XOF or invalid length', 'ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH');
      }
      this.fixedLen = f.outputLen;
      this.h = f.create();
      this.xofLen = xofLen;
    }
    update(data: unknown, encoding?: string): boolean {
      if (this.finalized) return false;
      this.h.update(chunkOf(data, encoding));
      return true;
    }
    digest(encoding?: string): string | Uint8Array {
      // Hash._flush() and Hash.digest() can both call the handle's digest() (Node's Hash::HashDigest caches it).
      if (!this.finalized) {
        if (this.xofLen === 0) this.finalized = new Uint8Array(0);
        else if (this.xofDefault !== undefined) this.finalized = this.h.xof!(this.xofLen!);
        else this.finalized = this.h.digest();
      }
      return output(this.finalized, encoding);
    }
  }

  /** A one-shot digest; XOFs take their output length in bytes. */
  const digestBytes = (algorithm: unknown, data: Uint8Array, length?: number): Uint8Array => {
    const xof = XOFS[String(algorithm).toLowerCase()];
    if (xof) {
      const dkLen = length ?? xof[1];
      return dkLen === 0 ? new Uint8Array(0) : xof[0](data, { dkLen });
    }
    const f = hashOf(algorithm);
    if (!f) throw new Error('Digest method not supported');
    if (length !== undefined && length !== f.outputLen) {
      throw new Error(`Output length ${length} is invalid for ${algorithm}, which does not support XOF`);
    }
    return f(data);
  };

  class Hmac {
    private h: Hasher | null = null;
    init(name: string, key: unknown): void {
      const f = hashOf(name);
      if (!f) throw err(TypeError, `Invalid digest: ${name}`, 'ERR_CRYPTO_INVALID_DIGEST');
      this.h = hmac.create(f as never, secretBytes(key)) as unknown as Hasher;
    }
    update(data: unknown, encoding?: string): boolean {
      if (!this.h) return false;
      this.h.update(chunkOf(data, encoding));
      return true;
    }
    digest(encoding?: string): string | Uint8Array {
      if (!this.h) return output(new Uint8Array(0), encoding);
      const d = this.h.digest();
      this.h = null;
      return output(d, encoding);
    }
  }

  // --- keys ------------------------------------------------------------------------------------

  /** node_crypto's KeyObjectHandle: a secret, or an asymmetric key. */
  class KeyObjectHandle {
    type = -1;
    secret: Uint8Array | null = null;
    key: AsymKey | null = null;

    init(type: number, data: unknown, format?: number | null, encoding?: number | string | null, passphrase?: Uint8Array | null, namedCurve?: string | null): void {
      this.type = type;
      if (type === kKeyTypeSecret) {
        this.secret = format === KEY_FORMAT.JWK ? jwkSecret(data as AnyObject) : copyBytes(bytesOf(data));
        return;
      }
      if (data instanceof KeyObjectHandle) {
        if (!data.key) throw osslError('unsupported');
        this.key = type === kKeyTypePublic ? data.key.publicKey(rt) : data.key;
        return;
      }
      const input = format === KEY_FORMAT.JWK ? (data as AnyObject) : bytesOf(data);
      const pass = passphrase ? bytesOf(passphrase) : null;
      const key = parseKey(rt, input, format ?? KEY_FORMAT.PEM, encoding ?? null, pass, namedCurve ?? null, type === kKeyTypePrivate ? false : null);
      this.key = type === kKeyTypePublic ? key.publicKey(rt) : key;
      if (type === kKeyTypePrivate && !this.key.isPrivate) throw osslError('unsupported');
    }

    getKeyType(): number {
      return this.type;
    }

    getSymmetricKeySize(): number {
      return this.secret!.length;
    }

    getAsymmetricKeyType(): string {
      return this.key!.kind;
    }

    keyDetail(out: AnyObject): AnyObject {
      const k = this.key!;
      if (k.rsa) {
        out.modulusLength = k.modulusBits();
        out.publicExponent = Uint8Array.from(k.rsa.e).buffer;
        if (k.pss) {
          if (k.pss.hash) out.hashAlgorithm = k.pss.hash;
          if (k.pss.mgf1) out.mgf1HashAlgorithm = k.pss.mgf1;
          if (k.pss.salt !== undefined) out.saltLength = k.pss.salt;
        }
      } else if (k.kind === 'ec') {
        out.namedCurve = k.curve!.name;
      }
      return out;
    }

    equals(other: KeyObjectHandle): boolean {
      if (this.secret) return !!other.secret && this.secret.length === other.secret.length && this.secret.every((x, i) => x === other.secret![i]);
      return !!other.key && this.key!.equals(other.key, rt);
    }

    export(format?: number, encoding?: number, cipher?: string | null, passphrase?: Uint8Array | null): string | Uint8Array {
      if (this.secret) return toBuffer(copyBytes(this.secret));
      const k = this.key!;
      let der: Uint8Array;
      let label: string;
      if (!k.isPrivate) {
        if (encoding === KEY_ENCODING.PKCS1) {
          der = pkcs1(k);
          label = 'RSA PUBLIC KEY';
        } else {
          der = spki(k, rt);
          label = 'PUBLIC KEY';
        }
      } else if (encoding === KEY_ENCODING.PKCS1 || encoding === KEY_ENCODING.SEC1) {
        der = encoding === KEY_ENCODING.PKCS1 ? pkcs1(k) : sec1Der(k, rt);
        label = encoding === KEY_ENCODING.PKCS1 ? 'RSA PRIVATE KEY' : 'EC PRIVATE KEY';
        if (cipher) return encryptLegacyPem(rt, label, der, cipher, bytesOf(passphrase));
      } else {
        der = pkcs8(k, rt);
        label = 'PRIVATE KEY';
        if (cipher) {
          der = encryptPkcs8(rt, der, cipher, bytesOf(passphrase));
          label = 'ENCRYPTED PRIVATE KEY';
        }
      }
      return format === KEY_FORMAT.PEM ? D.pem(label, der) : toBuffer(der);
    }

    exportJwk(out: AnyObject, handleRsaPss: boolean): AnyObject {
      if (this.secret) {
        out.kty = 'oct';
        out.k = decodeBytes(this.secret, 7);
        return out;
      }
      if (this.key!.kind === 'rsa-pss' && !handleRsaPss) {
        throw err(Error, 'Unsupported JWK Key Type.', 'ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE');
      }
      return jwk(this.key!, rt, out);
    }

    exportECPublicRaw(form: number): Uint8Array {
      const q = this.key!.point(rt);
      if (form === POINT_CONVERSION_HYBRID) {
        const out = copyBytes(q);
        out[0] = 6 + (q[2 * this.key!.curve!.size] & 1);
        return toBuffer(out);
      }
      if (form !== POINT_CONVERSION_COMPRESSED) return toBuffer(q);
      const size = this.key!.curve!.size;
      const out = new Uint8Array(1 + size);
      out[0] = 2 + (q[2 * size] & 1);
      out.set(q.subarray(1, 1 + size), 1);
      return toBuffer(out);
    }

    exportECPrivateRaw(): Uint8Array {
      return toBuffer(pad(this.key!.d!, this.key!.curve!.size));
    }

    exportECPrivatePkcs8(): Uint8Array {
      return toBuffer(pkcs8(this.key!, rt));
    }

    rawPublicKey(): Uint8Array {
      return toBuffer(this.key!.point(rt));
    }

    rawPrivateKey(): Uint8Array {
      return toBuffer(this.key!.d!);
    }

    checkEcKeyData(): boolean {
      try {
        return asym.validEcPoint(rt, this.key!);
      } catch {
        return false;
      }
    }
  }

  const handleOf = (key: AsymKey, type = key.isPrivate ? kKeyTypePrivate : kKeyTypePublic): KeyObjectHandle => {
    const h = new KeyObjectHandle();
    h.type = type;
    h.key = key;
    return h;
  };

  function secretBytes(key: unknown): Uint8Array {
    if (key instanceof KeyObjectHandle) return key.secret!;
    if (key && typeof key === 'object' && 'export' in (key as AnyObject) && !ArrayBuffer.isView(key)) return bytesOf((key as AnyObject).export());
    return bytesOf(key);
  }

  function jwkSecret(j: AnyObject): Uint8Array {
    if (j.kty !== 'oct' || typeof j.k !== 'string') throw err(TypeError, 'Invalid JWK secret key format', 'ERR_CRYPTO_INVALID_JWK');
    return encodeString(j.k, 7);
  }

  /** The key a prepared key argument names (keys.js: prepareAsymmetricKey's result). */
  function keyArg(data: unknown, format: number | null | undefined, encoding: number | string | null | undefined, passphrase: unknown, namedCurve: string | null | undefined, wantPrivate: boolean): AsymKey {
    if (data instanceof KeyObjectHandle) return data.key!;
    const input = format === KEY_FORMAT.JWK ? (data as AnyObject) : bytesOf(data);
    const pass = passphrase === null || passphrase === undefined ? null : bytesOf(passphrase);
    return parseKey(rt, input, format ?? KEY_FORMAT.PEM, encoding ?? null, pass, namedCurve ?? null, wantPrivate ? false : null);
  }

  const serializeHandle = (h: KeyObjectHandle): [number, Uint8Array, PssParams | null] => {
    if (h.type === kKeyTypeSecret) return [kKeyTypeSecret, copyBytes(h.secret!), null];
    const k = h.key!;
    return [h.type, h.type === kKeyTypePublic ? spki(k, rt) : pkcs8(k, rt), k.pss ? { ...k.pss } : null];
  };

  const restoreHandle = (type: number, data: Uint8Array, pss: PssParams | null): KeyObjectHandle => {
    const h = new KeyObjectHandle();
    if (type === kKeyTypeSecret) {
      h.init(kKeyTypeSecret, data);
      return h;
    }
    const key = type === kKeyTypePublic ? fromSpki(data) : fromPkcs8(data);
    h.type = type;
    h.key = pss && key.kind === 'rsa-pss' && !key.pss ? new AsymKey('rsa-pss', key.isPrivate, { rsa: key.rsa, pss }) : key;
    return h;
  };

  const cloneAlg = (alg: AnyObject): AnyObject => {
    const out: AnyObject = Object.create(null);
    for (const k of Object.keys(alg)) out[k] = alg[k];
    if (Object.hasOwn(out, 'hash') && out.hash) {
      const h: AnyObject = Object.create(null);
      for (const k of Object.keys(out.hash)) h[k] = out.hash[k];
      out.hash = h;
    }
    if (Object.hasOwn(out, 'publicExponent') && out.publicExponent) {
      out.publicExponent = copyBytes(out.publicExponent);
    }
    return out;
  };

  const keySlots = new WeakMap<object, KeyObjectHandle>();
  class NativeKeyObject {
    constructor(handle: KeyObjectHandle) {
      keySlots.set(this, handle);
      nativeCloners.set(this, () => ({ binding: 'crypto', ctor: 'CloneKeyObject', args: serializeHandle(handle) }));
    }
  }

  const cryptoKeySlots = new WeakMap<object, unknown[]>();
  class NativeCryptoKey {
    constructor(handle: KeyObjectHandle, algorithm: unknown, usages: number, extractable: boolean, secondary?: unknown, seed?: unknown) {
      const alg = algorithm && typeof algorithm === 'object' ? cloneAlg(algorithm as AnyObject) : algorithm;
      cryptoKeySlots.set(this, [handle.type, extractable, alg, usages, handle, secondary, seed]);
      nativeCloners.set(this, () => ({
        binding: 'crypto',
        ctor: 'CloneCryptoKey',
        args: [...serializeHandle(handle), alg, usages, extractable],
      }));
    }
  }
  let InternalCryptoKey: new (h: KeyObjectHandle, alg: unknown, usages: number, extractable: boolean) => object;

  // --- jobs ------------------------------------------------------------------------------------

  const domError = (cause: unknown): Error =>
    rt.require('internal/util').lazyDOMException('The operation failed for an operation-specific reason', { name: 'OperationError', cause });

  type HookInfo = { ah: AnyObject; id: number; trigger: number; resource: unknown };
  const asyncWrap = rt.binding('async_wrap');
  const kTotals = asyncWrap?.constants?.kTotals ?? 5;
  const asyncInit = (resource: unknown, type: string): HookInfo | null => {
    if (!asyncWrap || asyncWrap.async_hook_fields[kTotals] === 0) return null;
    const ah = rt.require('internal/async_hooks');
    const id = ah.newAsyncId();
    const trigger = ah.getDefaultTriggerAsyncId();
    ah.emitInit(id, type, trigger, resource);
    return { ah, id, trigger, resource };
  };
  const asyncRun = (hook: HookInfo | null, fn: () => void): void => {
    if (!hook) return fn();
    hook.ah.emitBefore(hook.id, hook.trigger, hook.resource);
    let threw = true;
    try {
      fn();
      threw = false;
    } catch (e) {
      rt.fatal(e);
    } finally {
      if (!threw) hook.ah.emitAfter(hook.id);
      hook.ah.emitDestroy(hook.id);
    }
  };

  /** Resolve a WebCrypto promise without triggering inherited `.then` accessors on the result object. */
  const resolvePlain = (resolve: (v: unknown) => void, value: unknown): void => {
    const obj = value !== null && (typeof value === 'object' || typeof value === 'function') && !(value instanceof Promise) && !Object.hasOwn(value as object, 'then');
    if (obj) Object.defineProperty(value, 'then', { value: undefined, configurable: true, writable: true });
    try {
      resolve(value);
    } finally {
      if (obj) delete (value as AnyObject).then;
    }
  };

  /** A crypto job (crypto_util.h's CryptoJob): synchronous, asynchronous (ondone) or WebCrypto (a promise). */
  const job = (work: (args: any[], self: AnyObject) => unknown, validate?: (args: any[], self: AnyObject) => void) =>
    class Job {
      readonly mode: number;
      readonly args: any[];
      private readonly hook: HookInfo | null;
      ondone: ((err: unknown, result?: unknown) => void) | null = null;
      constructor(mode: number, ...args: unknown[]) {
        this.mode = mode;
        this.args = args;
        validate?.(this.args, this);
        this.hook = mode === kCryptoJobAsync ? asyncInit(this, 'CRYPTOJOB') : null;
      }
      run(): unknown {
        let failed = false;
        let result: unknown;
        try {
          result = work(this.args, this);
        } catch (e) {
          failed = true;
          result = e;
        }
        if (this.mode === kCryptoJobSync) return failed ? [result] : [undefined, result];
        const deliver = (bad: boolean, value: unknown): unknown =>
          this.mode === kCryptoJobWebCrypto
            ? new Promise((resolve, reject) => rt.loop.defer(() => (bad ? reject(domError(value)) : resolvePlain(resolve, value))))
            : void rt.loop.defer(() => asyncRun(this.hook, () => this.ondone?.call(this, bad ? value : undefined, bad ? undefined : value)));
        // Work that waits for the host (RsaKeyPairGenJob) returns a promise; the loop stays alive until it settles.
        if (!failed && result instanceof Promise) {
          const done = rt.loop.hold(result.then((r) => [false, r] as const, (e) => [true, e] as const));
          return this.mode === kCryptoJobWebCrypto ? done.then(([bad, v]) => deliver(bad, v)) : void done.then(([bad, v]) => deliver(bad, v));
        }
        return deliver(failed, result);
      }
    };

  const randomFill = (buf: unknown, offset: number, size: number): void => {
    const all = bytesOf(buf);
    for (let at = 0; at < size; at += 65536) rt.host.getRandomValues(subBytes(all, offset + at, Math.min(size - at, 65536)));
  };

  const digestOf = (name: string | null | undefined, data: Uint8Array): asym.Hashed | null => {
    if (name === null || name === undefined) return null;
    const n = hashName(name);
    if (!n) throw asym.invalidDigest(name);
    return { name: n, digest: HASHES[n](data) };
  };

  /** Signs or verifies, as SignJob and Sign/Verify do. */
  function signOrVerify(key: AsymKey, algorithm: string | null | undefined, data: Uint8Array, padding: number | undefined, saltLength: number | undefined, dsaEnc: number | undefined, signature: Uint8Array | null): Uint8Array | boolean {
    const hash = digestOf(algorithm ?? asym.defaultDigest(key), data);
    const opts = { padding, saltLength, p1363: dsaEnc === kSigEncP1363 };
    return signature === null ? asym.sign(rt, key, hash, data, opts) : asym.verify(rt, key, hash, data, signature, opts);
  }

  /** Sign and Verify: a running digest, then the key. */
  class SignBase {
    protected h: Hasher | null = null;
    protected name = '';
    init(algorithm: string): void {
      const n = hashName(algorithm);
      if (!n) throw asym.invalidDigest(algorithm);
      this.name = n;
      this.h = HASHES[n].create();
    }
    update(data: unknown, encoding?: string): void {
      this.h!.update(chunkOf(data, encoding));
    }
  }
  class Sign extends SignBase {
    sign(data: unknown, format: number, type: number, passphrase: unknown, namedCurve: string, padding?: number, saltLength?: number, dsaEnc?: number): Uint8Array {
      const key = keyArg(data, format, type, passphrase, namedCurve, true);
      const opts = { padding, saltLength, p1363: dsaEnc === kSigEncP1363 };
      return toBuffer(asym.sign(rt, key, { name: this.name, digest: this.h!.digest() }, new Uint8Array(0), opts));
    }
  }
  class Verify extends SignBase {
    verify(data: unknown, format: number, type: number, passphrase: unknown, namedCurve: string, signature: unknown, padding?: number, saltLength?: number, dsaEnc?: number): boolean {
      const key = keyArg(data, format, type, passphrase, namedCurve, false);
      const opts = { padding, saltLength, p1363: dsaEnc === kSigEncP1363 };
      return asym.verify(rt, key, { name: this.name, digest: this.h!.digest() }, new Uint8Array(0), bytesOf(signature), opts);
    }
  }

  /** CipherBase: Cipheriv and Decipheriv. */
  class CipherBase {
    private readonly spec: CipherSpec;
    private readonly encrypt: boolean;
    private readonly key: Uint8Array;
    private readonly iv: Uint8Array;
    private tagLength: number;
    private readonly tagFixed: boolean;
    private padding = true;
    private op: CipherOp | null = null;
    private finished = false;
    private tag: Uint8Array | null = null;
    private lengths: [number, number] | null = null;
    private pendingAd: Uint8Array | null = null;
    /** ECB with padding (PSA's ECB has none): input held back until it makes whole blocks. */
    private held: Uint8Array | null = null;

    constructor(encrypt: boolean, name: string, key: unknown, iv: unknown, authTagLength: number, ctsMode?: string, xtsStandard?: string) {
      if (ctsMode !== undefined || xtsStandard !== undefined) {
        throw err(Error, 'Unsupported cipher option', 'ERR_CRYPTO_UNSUPPORTED_OPERATION');
      }
      const spec = cipherSpec(name);
      if (!spec) throw unknownCipher();
      lib();
      this.spec = spec;
      this.encrypt = encrypt;
      this.key = secretBytes(key);
      if (this.key.length !== spec.keyLength) throw invalidKeyLength();
      this.iv = iv === null || iv === undefined ? new Uint8Array(0) : copyBytes(bytesOf(iv));
      if (spec.mode === 'ecb' ? this.iv.length !== 0 : !validIvLength(spec, this.iv.length)) throw invalidIv();
      this.tagFixed = authTagLength !== -1 && authTagLength !== undefined;
      if (spec.aead && this.tagFixed && !(authTagLength >= 4 && authTagLength <= 16)) throw invalidTag(authTagLength);
      if (spec.mode === 'ccm' && !this.tagFixed) throw err(TypeError, `authTagLength required for ${spec.name}`, 'ERR_CRYPTO_INVALID_AUTH_TAG');
      this.tagLength = this.tagFixed ? authTagLength : 16;
    }

    private start(): CipherOp {
      if (!this.op) {
        this.op = new CipherOp(lib(), this.spec, this.encrypt, cipherAlg(this.spec, this.padding, this.tagLength), this.key, this.iv, this.lengths);
        if (this.pendingAd) this.op.ad(this.pendingAd);
        if (this.spec.mode === 'ecb' && this.padding) this.held = new Uint8Array(0);
      }
      return this.op;
    }

    update(data: unknown, encoding?: string): Uint8Array {
      if (this.finished) throw err(Error, 'Unsupported state', 'ERR_CRYPTO_INVALID_STATE');
      const op = this.start();
      let input = chunkOf(data, encoding);
      if (this.held) {
        const all = concatBytes(this.held, input);
        // Decryption keeps the last whole block: its padding is removed in final().
        const pass = this.encrypt ? all.length - (all.length % 16) : Math.max(0, all.length - (all.length % 16 || 16));
        input = all.subarray(0, pass);
        this.held = copyBytes(subBytes(all, pass, all.length - pass));
      }
      const r = op.update(input);
      if (typeof r === 'number') throw new Error('Trying to add data in unsupported state');
      return toBuffer(r);
    }

    /** ECB's last block: padded (encryption) or checked and unpadded (decryption). */
    private finalBlock(op: CipherOp): Uint8Array {
      const held = this.held!;
      let block = held;
      if (this.encrypt) {
        const n = 16 - held.length;
        block = concatBytes(held, new Uint8Array(n).fill(n));
      } else if (held.length !== 16) {
        throw osslError('wrong final block length', 'Provider routines');
      }
      const r = op.update(block);
      if (typeof r === 'number') throw keyError(lib(), r);
      if (this.encrypt) return r;
      const n = r[15];
      if (n < 1 || n > 16 || r.subarray(16 - n).some((x) => x !== n)) throw osslError('bad decrypt', 'Provider routines');
      return r.subarray(0, 16 - n);
    }

    final(): Uint8Array {
      if (this.finished) throw err(Error, 'Unsupported state', 'ERR_CRYPTO_INVALID_STATE');
      const op = this.start();
      this.finished = true;
      if (this.held) {
        try {
          return toBuffer(copyBytes(this.finalBlock(op)));
        } finally {
          op.close();
        }
      }
      if (this.spec.aead && !this.encrypt) {
        if (!this.tag) {
          op.close();
          throw authFailed();
        }
        const r = op.verify(this.tag);
        if (typeof r === 'number') throw authFailed();
        return toBuffer(r);
      }
      const r = op.finish(this.tagLength);
      if (typeof r === 'number') {
        if (this.spec.aead) throw authFailed();
        throw r === PSA.ERROR_INVALID_PADDING
          ? osslError('bad decrypt', 'Provider routines')
          : osslError(this.encrypt ? 'data not multiple of block length' : 'wrong final block length', 'Provider routines');
      }
      if (this.spec.aead) {
        this.tag = copyBytes(subBytes(r, r.length - this.tagLength, this.tagLength));
        return toBuffer(subBytes(r, 0, r.length - this.tagLength));
      }
      return toBuffer(r);
    }

    setAutoPadding(on: boolean): boolean {
      if (this.finished || this.op) return !this.finished;
      this.padding = on;
      return true;
    }

    getAuthTag(): Uint8Array | undefined {
      return this.encrypt && this.finished && this.tag ? toBuffer(this.tag) : undefined;
    }

    setAuthTag(tag: unknown): boolean {
      if (!this.spec.aead || this.encrypt || this.finished || this.tag) return false;
      const t = copyBytes(bytesOf(tag));
      const ok = this.spec.mode === 'gcm' ? (this.tagFixed ? t.length === 4 || t.length === 8 || (t.length >= 12 && t.length <= 16) : t.length === 16) : t.length >= 4 && t.length <= 16;
      if (!ok || (this.tagFixed && t.length !== this.tagLength)) throw invalidTag(t.length);
      if (this.op && t.length !== this.tagLength) throw invalidTag(t.length);
      this.tagLength = t.length;
      this.tag = t;
      return true;
    }

    setAAD(aad: unknown, plaintextLength: number): boolean {
      if (!this.spec.aead || this.finished || this.op) return false;
      const a = copyBytes(bytesOf(aad));
      if (this.spec.mode === 'ccm') {
        if (plaintextLength < 0) throw err(Error, 'options.plaintextLength required for CCM mode with AAD', 'ERR_CRYPTO_INVALID_STATE');
        this.lengths = [a.length, plaintextLength];
      }
      this.pendingAd = a;
      return true;
    }
  }

  function getCipherInfo(nameOrNid: string | number, keyLength?: number, ivLength?: number): AnyObject | undefined {
    const spec = typeof nameOrNid === 'number' ? [...CIPHERS.values()].find((c) => c.nid === nameOrNid) : cipherSpec(nameOrNid);
    if (!spec) return undefined;
    if (keyLength !== undefined && keyLength !== spec.keyLength) return undefined;
    if (ivLength !== undefined && (spec.mode === 'ecb' ? ivLength !== 0 : !validIvLength(spec, ivLength))) return undefined;
    const info: AnyObject = { mode: spec.mode, name: spec.name, nid: spec.nid };
    if (spec.mode !== 'stream') info.blockSize = spec.blockSize;
    if (spec.ivLength) info.ivLength = ivLength ?? spec.ivLength;
    info.keyLength = spec.keyLength;
    return info;
  }

  /** RSA's one-shot functions (publicEncrypt and friends). */
  const rsaFunction = (mode: 'publicEncrypt' | 'privateDecrypt' | 'privateEncrypt' | 'publicDecrypt') =>
    (data: unknown, format: number, type: number, passphrase: unknown, namedCurve: string, buffer: unknown, padding: number, oaepHash?: string, oaepLabel?: unknown): Uint8Array => {
      const key = keyArg(data, format, type, passphrase, namedCurve, mode.startsWith('private'));
      const hash = hashName(oaepHash ?? 'sha1');
      if (!hash) throw err(TypeError, `Invalid hash: ${oaepHash}`, 'ERR_OSSL_EVP_INVALID_DIGEST');
      return toBuffer(asym.rsaCrypt(rt, mode, key, bytesOf(buffer), padding, hash, oaepLabel ? bytesOf(oaepLabel) : null));
    };

  /** A key pair job's result: key objects, or encoded keys. */
  function encodePair(key: AsymKey, enc: unknown[]): [unknown, unknown] {
    const [pubFormat, pubType, privFormat, privType, cipher, passphrase] = enc as [number | undefined, number | undefined, number | undefined, number | undefined, string | undefined, unknown];
    const pub = handleOf(key.publicKey(rt));
    const priv = handleOf(key);
    const encode = (h: KeyObjectHandle, format: number | undefined, type: number | undefined, c?: string, p?: unknown): unknown => {
      if (format === undefined) return h;
      if (format === KEY_FORMAT.JWK) return h.exportJwk({}, true);
      if (format === KEY_FORMAT.RAW_PUBLIC) return h.rawPublicKey();
      if (format === KEY_FORMAT.RAW_PRIVATE) return h.rawPrivateKey();
      return h.export(format, type, c ?? null, (p as Uint8Array) ?? null);
    };
    return [encode(pub, pubFormat, pubType), encode(priv, privFormat, privType, cipher, passphrase)];
  }

  /** WebCrypto's key pair: two CryptoKeys. */
  function cryptoKeyPair(key: AsymKey, algorithm: unknown, pubUsages: number, privUsages: number, extractable: boolean): AnyObject {
    return {
      publicKey: new InternalCryptoKey(handleOf(key.publicKey(rt)), algorithm, pubUsages, true),
      privateKey: new InternalCryptoKey(handleOf(key), algorithm, privUsages, extractable),
    };
  }

  const { NativeX509Certificate, certOf } = createX509Class(rt, toBuffer, (k) => handleOf(k), (h) => (h instanceof KeyObjectHandle ? h.key : null));

  const implemented: Binding = {
    kCryptoJobAsync,
    kCryptoJobSync,
    kCryptoJobWebCrypto,
    kKeyTypeSecret,
    kKeyTypePublic,
    kKeyTypePrivate,
    kKeyFormatDER: KEY_FORMAT.DER,
    kKeyFormatPEM: KEY_FORMAT.PEM,
    kKeyFormatJWK: KEY_FORMAT.JWK,
    kKeyFormatRawPublic: KEY_FORMAT.RAW_PUBLIC,
    kKeyFormatRawPrivate: KEY_FORMAT.RAW_PRIVATE,
    kKeyFormatRawSeed: KEY_FORMAT.RAW_SEED,
    kKeyFormatStore: KEY_FORMAT.STORE,
    kKeyEncodingPKCS1: KEY_ENCODING.PKCS1,
    kKeyEncodingPKCS8: KEY_ENCODING.PKCS8,
    kKeyEncodingSPKI: KEY_ENCODING.SPKI,
    kKeyEncodingSEC1: KEY_ENCODING.SEC1,
    kWebCryptoKeyFormatRaw: 0,
    kWebCryptoKeyFormatPKCS8: KEY_ENCODING.PKCS8,
    kWebCryptoKeyFormatSPKI: KEY_ENCODING.SPKI,
    kWebCryptoKeyFormatJWK: 3,
    kWebCryptoCipherEncrypt,
    kWebCryptoCipherDecrypt: 1,
    kSigEncDER,
    kSigEncP1363,
    kSignJobModeSign,
    kSignJobModeVerify,
    kKeyVariantRSA_SSA_PKCS1_v1_5,
    kKeyVariantRSA_PSS,
    kKeyVariantRSA_OAEP,
    RSA_PKCS1_PSS_PADDING: asym.RSA_PKCS1_PSS_PADDING,
    OPENSSL_EC_EXPLICIT_CURVE: 0,
    OPENSSL_EC_NAMED_CURVE: 1,
    ...Object.fromEntries(AES_VARIANTS.map((v, i) => [`kKeyVariantAES_${v.mode}_${v.bits}`, i])),
    // Not implemented: WebCrypto leaves these algorithms out when the names are undefined.
    kKeyVariantAES_OCB_128: undefined,
    kKeyVariantAES_OCB_192: undefined,
    kKeyVariantAES_OCB_256: undefined,
    KmacJob: undefined,
    Argon2Job: undefined,
    X509_CHECK_FLAG_ALWAYS_CHECK_SUBJECT,
    X509_CHECK_FLAG_NEVER_CHECK_SUBJECT,
    X509_CHECK_FLAG_NO_WILDCARDS,
    X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS,
    X509_CHECK_FLAG_MULTI_LABEL_WILDCARDS,
    X509_CHECK_FLAG_SINGLE_LABEL_SUBDOMAINS,
    Hash,
    Hmac,
    Mac: class Mac {
      constructor() {
        throw err(Error, 'MAC is not supported', 'ERR_CRYPTO_MAC_NOT_SUPPORTED');
      }
    },
    Sign,
    Verify,
    CipherBase,
    KeyObjectHandle,
    getCachedAliases: () => aliases,
    getCachedMacAliases: () => ({}),
    getHashes: () => [...Object.keys(HASHES), ...Object.keys(XOFS)],
    getMacs: () => [],
    getCiphers: () => [...CIPHERS.keys()].sort(),
    getCurves: () => CURVES.map((c) => c.name),
    getCipherInfo,
    getFipsCrypto: () => 0,
    setFipsCrypto() {},
    testFipsCrypto: () => false,
    getFipsCryptoGeneration: () => 0,
    getOpenSSLSecLevelCrypto: () => 1,
    isKeyAlgorithmAvailable: (name: string) => name === 'Ed25519' || name === 'X25519',
    secureHeapUsed: () => undefined,
    secureBuffer: (n: number) => new Uint8Array(n),
    oneShotDigest(algorithm: string, _id: number, _cache: unknown, input: unknown, outputEncoding: string, _encId: number, outputLength?: number) {
      return output(digestBytes(algorithm, bytesOf(input), outputLength), outputEncoding);
    },
    timingSafeEqual(a: unknown, b: unknown): boolean {
      const x = bytesOf(a);
      const y = bytesOf(b);
      let diff = x.length ^ y.length;
      for (let i = 0; i < x.length && i < y.length; i++) diff |= x[i] ^ y[i];
      return diff === 0;
    },
    randomFillSync: randomFill,
    createNativeKeyObjectClass: (make: (base: typeof NativeKeyObject) => unknown) => make(NativeKeyObject),
    getKeyObjectSlots: (k: object) => {
      const h = keySlots.get(k);
      if (!h) throw err(TypeError, 'Value of "this" must be of type KeyObject', 'ERR_INVALID_THIS');
      return [h.type, h];
    },
    isKeyObject: (k: unknown) => !!k && typeof k === 'object' && keySlots.has(k),
    createCryptoKeyClass: (make: (base: typeof NativeCryptoKey) => unknown[]) => {
      const classes = make(NativeCryptoKey);
      InternalCryptoKey = classes[1] as typeof InternalCryptoKey;
      return classes;
    },
    getCryptoKeySlots: (k: object) => {
      const s = cryptoKeySlots.get(k);
      if (!s) throw err(TypeError, 'Value of "this" must be of type CryptoKey', 'ERR_INVALID_THIS');
      return s.slice();
    },
    isCryptoKey: (k: unknown) => !!k && typeof k === 'object' && cryptoKeySlots.has(k),
    createX509CertificateClass: (make: (base: unknown) => unknown) => make(NativeX509Certificate),
    isX509Certificate: (x: unknown) => certOf(x) !== null,
    CloneKeyObject: function (type: number, data: Uint8Array, pss: PssParams | null): object {
      const { SecretKeyObject, PublicKeyObject, PrivateKeyObject } = rt.require('internal/crypto/keys');
      const h = restoreHandle(type, data, pss);
      if (type === kKeyTypeSecret) return new SecretKeyObject(h);
      return type === kKeyTypePublic ? new PublicKeyObject(h) : new PrivateKeyObject(h);
    },
    CloneCryptoKey: function (type: number, data: Uint8Array, pss: PssParams | null, algorithm: unknown, usages: number, extractable: boolean): object {
      rt.require('internal/crypto/keys');
      const h = restoreHandle(type, data, pss);
      const alg = algorithm && typeof algorithm === 'object' ? cloneAlg(algorithm as AnyObject) : algorithm;
      return new InternalCryptoKey(h, alg, usages, extractable);
    },
    CloneX509Certificate: function (raw: Uint8Array): object {
      const { X509Certificate } = rt.require('internal/crypto/x509');
      return new X509Certificate(raw);
    },
    publicEncrypt: rsaFunction('publicEncrypt'),
    privateDecrypt: rsaFunction('privateDecrypt'),
    privateEncrypt: rsaFunction('privateEncrypt'),
    publicDecrypt: rsaFunction('publicDecrypt'),

    RandomBytesJob: job(([buf, offset, size]) => randomFill(buf, offset, size)),
    PBKDF2Job: job(
      ([password, salt, iterations, keylen, digest]) =>
        toArrayBuffer(pbkdf2(hashOf(digest)! as never, secretBytes(password), bytesOf(salt), { c: iterations, dkLen: keylen })),
      ([, , , , digest]) => {
        if (!hashOf(digest)) throw err(TypeError, `Invalid digest: ${digest}`, 'ERR_CRYPTO_INVALID_DIGEST');
      },
    ),
    HashJob: job(([algorithm, data, lengthBits]) =>
      toArrayBuffer(digestBytes(algorithm, bytesOf(data), lengthBits !== undefined ? lengthBits / 8 : undefined))),
    TurboShakeJob: job(([name, domain, length, data]) => toArrayBuffer((name === 'TurboSHAKE128' ? turboshake128 : turboshake256)(bytesOf(data), { D: domain, dkLen: length }))),
    KangarooTwelveJob: job(([name, customization, length, data]) =>
      toArrayBuffer(kangarooTwelve(name === 'KT128' ? 128 : 256, bytesOf(data), customization ? bytesOf(customization) : new Uint8Array(0), length))),
    HmacJob: job(([mode, hash, key, data, signature]) => {
      const f = hashOf(hash);
      if (!f) throw asym.invalidDigest(hash);
      const mac = hmac(f as never, secretBytes(key), bytesOf(data));
      if (mode === kSignJobModeSign) return toArrayBuffer(mac);
      const sig = bytesOf(signature);
      return sig.length === mac.length && implemented.timingSafeEqual(sig, mac);
    }),
    HKDFJob: job(
      ([hash, key, salt, info, length]) =>
        toArrayBuffer(hkdf(hashOf(hash)! as never, secretBytes(key), bytesOf(salt), bytesOf(info), length)),
      ([hash, , , info, length]) => {
        if (bytesOf(info).byteLength > 1024) throw err(RangeError, 'The value of "info" is out of range. It must be <= 1024 bytes.', 'ERR_OUT_OF_RANGE');
        const f = hashOf(hash);
        if (!f) throw asym.invalidDigest(hash);
        if (length > 255 * f.outputLen) throw invalidKeyLength();
      },
    ),
    ScryptJob: job(
      ([password, salt, N, r, p, maxmem, keylen]) => {
        try {
          return toArrayBuffer(scrypt(bytesOf(password), bytesOf(salt), { N, r, p, dkLen: keylen, maxmem }));
        } catch (e) {
          throw err(RangeError, `Invalid scrypt params: ${(e as Error).message}`, 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS');
        }
      },
      ([, , N, r, p, maxmem]) => {
        if (N <= 1 || (N & (N - 1)) !== 0 || r <= 0 || p <= 0) {
          throw err(RangeError, 'Invalid scrypt params', 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS');
        }
        if ((r * 16 < 53 && N >= 2 ** (r * 16)) || p > Math.floor((2 ** 30 - 1) / r) || 128 * r * (N + p + 2) > maxmem) {
          throw err(RangeError, 'Invalid scrypt params: memory limit exceeded', 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS');
        }
      },
    ),
    SignJob: job(([mode, keyData, format, type, passphrase, curve, data, algorithm, saltLength, padding, dsaEnc, , signature]) => {
      const key = keyArg(keyData, format, type, passphrase, curve, mode === kSignJobModeSign);
      const r = signOrVerify(key, algorithm, bytesOf(data), padding, saltLength, dsaEnc, mode === kSignJobModeSign ? null : bytesOf(signature));
      return typeof r === 'boolean' ? r : toArrayBuffer(r);
    }),
    DHBitsJob: job(([pubData, pubFormat, pubType, pubPass, pubCurve, privData, privFormat, privType, privPass, privCurve]) => {
      const pub = keyArg(pubData, pubFormat, pubType, pubPass, pubCurve, false);
      const priv = keyArg(privData, privFormat, privType, privPass, privCurve, true);
      return toArrayBuffer(asym.derive(rt, priv, pub));
    }),
    SecretKeyGenJob: job((args, self) => {
      const [length, algorithm, usages, extractable] = args;
      const n = self.mode === kCryptoJobWebCrypto ? Math.ceil(length / 8) : length >>> 3;
      const raw = rt.host.getRandomValues(new Uint8Array(n));
      if (self.mode === kCryptoJobWebCrypto && length % 8 !== 0) raw[n - 1] &= (0xff << (8 - (length % 8))) & 0xff;
      const h = new KeyObjectHandle();
      h.init(kKeyTypeSecret, raw);
      return self.mode === kCryptoJobWebCrypto ? new InternalCryptoKey(h, algorithm, usages, extractable) : h;
    }),
    RsaKeyPairGenJob: job((args, self) => {
      const [variant, bits, exponent] = args;
      const kind = variant === kKeyVariantRSA_PSS ? 'rsa-pss' : 'rsa';
      const finish = (key: AsymKey): unknown => {
        if (self.mode === kCryptoJobWebCrypto) return cryptoKeyPair(key, args[3], args[4], args[5], args[6]);
        if (variant !== kKeyVariantRSA_PSS) return encodePair(key, args.slice(3));
        const [hash, mgf1, salt] = args.slice(3, 6);
        const hName = hash ? hashName(hash) : undefined;
        const mName = mgf1 ? hashName(mgf1) : hName;
        const pss = hash || mgf1 || salt !== undefined
          ? { hash: hName ?? 'sha1', mgf1: mName ?? 'sha1', salt: salt !== undefined ? salt : (hName && HASHES[hName] ? HASHES[hName].outputLen : undefined) }
          : null;
        return encodePair(new AsymKey('rsa-pss', true, { rsa: key.rsa, pss: pss as never }), args.slice(6));
      };
      // Asynchronous generation is the host's WebCrypto's, when it can make this key; otherwise Mbed TLS's.
      if (self.mode !== kCryptoJobSync && asym.hostRsaWanted(rt, bits, exponent)) {
        return asym.generateRsaHost(rt, kind, bits, exponent).then((key) => finish(key ?? asym.generate(rt, kind, { bits, exponent })));
      }
      return finish(asym.generate(rt, kind, { bits, exponent }));
    }),
    EcKeyPairGenJob: job(
      (args, self) => {
        const key = asym.generate(rt, 'ec', { curve: curveNamed(args[0])! });
        return self.mode === kCryptoJobWebCrypto ? cryptoKeyPair(key, args[2], args[3], args[4], args[5]) : encodePair(key, args.slice(2));
      },
      ([curve]) => {
        if (!curveNamed(curve)) throw err(TypeError, 'Invalid EC curve name', 'ERR_CRYPTO_INVALID_CURVE');
      },
    ),
    NamedKeyPairGenJob: job(
      (args, self) => {
        const key = asym.generate(rt, String(args[0]).toLowerCase() as 'ed25519' | 'x25519', {});
        return self.mode === kCryptoJobWebCrypto ? cryptoKeyPair(key, args[1], args[2], args[3], args[4]) : encodePair(key, args.slice(1));
      },
      ([kind], self) => {
        const ok = self.mode === kCryptoJobWebCrypto
          ? kind === 'Ed25519' || kind === 'X25519' || kind === 'ed25519' || kind === 'x25519'
          : kind === 'ed25519' || kind === 'x25519';
        if (!ok) {
          throw err(TypeError, `The argument 'type' must be a supported key type. Received '${kind}'`, 'ERR_INVALID_ARG_VALUE');
        }
      },
    ),
    AESCipherJob: job(
      ([cipherMode, key, data, variant, a, b, c]) => {
        const v = AES_VARIANTS[variant];
        const spec = cipherSpec(`aes-${v.bits}-${v.mode.toLowerCase()}`)!;
        const encrypt = cipherMode === kWebCryptoCipherEncrypt;
        const k = secretBytes(key);
        const input = bytesOf(data);
        if (v.mode === 'KW') return toArrayBuffer(aesKeyWrap(lib(), cipherSpec(`aes-${v.bits}-ecb`)!, encrypt, k, input));
        if (v.mode === 'CTR') return toArrayBuffer(aesCtr(lib(), spec, encrypt, k, bytesOf(a), b, input));
        if (v.mode === 'CBC') return toArrayBuffer(oneShot(lib(), spec, encrypt, k, bytesOf(a), input));
        return toArrayBuffer(oneShot(lib(), spec, encrypt, k, bytesOf(a), input, { tagLength: b, ad: c ? bytesOf(c) : undefined }));
      },
      ([, , , variant, a]) => {
        const v = AES_VARIANTS[variant];
        if (!v) throw unknownCipher();
        if (v.mode === 'KW') return;
        const ivLen = bytesOf(a).length;
        if (v.mode === 'GCM' ? ivLen === 0 : ivLen !== 16) throw invalidIv();
      },
    ),
    ChaCha20Poly1305CipherJob: job(([cipherMode, key, data, iv, ad]) => {
      const spec = cipherSpec('chacha20-poly1305')!;
      return toArrayBuffer(oneShot(lib(), spec, cipherMode === kWebCryptoCipherEncrypt, secretBytes(key), bytesOf(iv), bytesOf(data), { ad: ad ? bytesOf(ad) : undefined }));
    }),
    RSACipherJob: job(([cipherMode, key, data, , hash, label]) => {
      const mode = cipherMode === kWebCryptoCipherEncrypt ? 'publicEncrypt' : 'privateDecrypt';
      const n = hashName(hash);
      if (!n) throw asym.invalidDigest(hash);
      return toArrayBuffer(asym.rsaCrypt(rt, mode, (key as KeyObjectHandle).key!, bytesOf(data), asym.RSA_PKCS1_OAEP_PADDING, n, label ? bytesOf(label) : null));
    }),
    ECDH: class ECDH {
      private readonly curve;
      private key: AsymKey | null = null;
      constructor(curve: string) {
        const c = curveNamed(curve);
        if (!c || (c.jwk === curve && c.name !== curve)) throw err(TypeError, 'Invalid EC curve name', 'ERR_CRYPTO_INVALID_CURVE');
        this.curve = c;
      }
      generateKeys(): void {
        this.key = asym.generate(rt, 'ec', { curve: this.curve });
      }
      computeSecret(peer: unknown): Uint8Array {
        if (!this.key) throw err(Error, 'Invalid key pair', 'ERR_CRYPTO_INVALID_KEYPAIR');
        return toBuffer(asym.ecdh(rt, this.key, bytesOf(peer)));
      }
      getPublicKey(form: number): Uint8Array {
        if (!this.key) throw err(Error, 'Failed to get ECDH public key', 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY');
        return handleOf(this.key).exportECPublicRaw(form);
      }
      getPrivateKey(): Uint8Array {
        if (!this.key) throw err(Error, 'Failed to get ECDH private key', 'ERR_CRYPTO_INVALID_KEYPAIR');
        return toBuffer(pad(this.key.d!, this.curve.size));
      }
      setPrivateKey(d: unknown): void {
        const key = new AsymKey('ec', true, { curve: this.curve, d: pad(bytesOf(d), this.curve.size) });
        try {
          key.point(rt);
        } catch {
          throw err(Error, 'Private key is not valid for specified curve.', 'ERR_CRYPTO_INVALID_KEYTYPE');
        }
        this.key = key;
      }
      setPublicKey(q: unknown): void {
        this.key = new AsymKey('ec', true, { curve: this.curve, d: this.key?.d ?? new Uint8Array(this.curve.size), pub: copyBytes(bytesOf(q)) });
      }
    },
    ECDHConvertKey(key: unknown, curve: string, form: number): Uint8Array {
      const c = curveNamed(curve);
      if (!c) throw err(TypeError, 'Invalid EC curve name', 'ERR_CRYPTO_INVALID_CURVE');
      const q = normalizeEcPoint(c, bytesOf(key));
      if (!q) throw err(Error, 'Failed to convert Buffer to EC_POINT', 'ERR_CRYPTO_OPERATION_FAILED');
      return handleOf(new AsymKey('ec', false, { curve: c, pub: q })).exportECPublicRaw(form);
    },
    ...createTlsCrypto(rt, { keyArg: (data, passphrase) => keyArg(data, KEY_FORMAT.PEM, null, passphrase, null, true), toBuffer }),
  };

  return withStandIns('crypto', implemented);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** AES-CTR with WebCrypto's counter length: the counter's low `bits` wrap around, the rest stays. */
function aesCtr(lib: Lib, spec: CipherSpec, encrypt: boolean, key: Uint8Array, counter: Uint8Array, bits: number, data: Uint8Array): Uint8Array {
  const blocks = Math.ceil(data.length / 16);
  // Blocks left before the low `bits` of the counter wrap.
  let low = 0n;
  for (const b of counter) low = (low << 8n) | BigInt(b);
  const mask = bits >= 128 ? (1n << 128n) - 1n : (1n << BigInt(bits)) - 1n;
  const left = mask - (low & mask) + 1n;
  if (BigInt(blocks) <= left) return oneShot(lib, spec, encrypt, key, counter, data);
  const split = Number(left) * 16;
  const wrapped = (low & ~mask) & ((1n << 128n) - 1n);
  const iv2 = new Uint8Array(16);
  for (let i = 15, v = wrapped; i >= 0; i--, v >>= 8n) iv2[i] = Number(v & 0xffn);
  const a = oneShot(lib, spec, encrypt, key, counter, data.subarray(0, split));
  const b = oneShot(lib, spec, encrypt, key, iv2, data.subarray(split));
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
