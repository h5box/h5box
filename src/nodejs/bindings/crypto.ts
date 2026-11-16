// A small part of the crypto binding (node_crypto.cc over OpenSSL), enough
// for what package managers and web frameworks use: hashes, HMAC, PBKDF2,
// random bytes and timingSafeEqual, with @noble/hashes (MIT). Everything else
// (ciphers, keys, signatures, Diffie-Hellman, TLS, X.509, WebCrypto) is a
// stand-in that throws when used, so that the modules still load.

import { md5, ripemd160, sha1 } from '@noble/hashes/legacy';
import { hmac } from '@noble/hashes/hmac';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha224, sha256, sha384, sha512, sha512_224, sha512_256 } from '@noble/hashes/sha2';
import { sha3_224, sha3_256, sha3_384, sha3_512 } from '@noble/hashes/sha3';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { bytes, decodeBytes, encodeString, encodingNumber } from './buffer.ts';
import { withStandIns } from './standin.ts';

interface Hasher {
  update(data: Uint8Array): Hasher;
  digest(): Uint8Array;
  clone(): Hasher;
}
type HashFactory = { create(): Hasher; outputLen: number; blockLen: number };

const HASHES: Record<string, HashFactory> = {
  md5, sha1, ripemd160, ripemd: ripemd160, rmd160: ripemd160,
  sha224, sha256, sha384, sha512, 'sha512-224': sha512_224, 'sha512-256': sha512_256,
  'sha3-224': sha3_224, 'sha3-256': sha3_256, 'sha3-384': sha3_384, 'sha3-512': sha3_512,
} as unknown as Record<string, HashFactory>;
/** OpenSSL's spellings ("RSA-SHA256", "SHA256", "sha-256"): to our keys. */
function hashOf(name: string): HashFactory | undefined {
  const n = String(name).toLowerCase().replace(/^rsa-/, '').replace(/^sha-(\d)/, 'sha$1');
  return HASHES[n] ?? HASHES[n.replace(/-/g, '')];
}

const kCryptoJobAsync = 0;
const kCryptoJobSync = 1;

function bytesOf(data: unknown, encoding?: string): Uint8Array {
  if (typeof data === 'string') return encodeString(data, encodingNumber(encoding ?? 'utf8'));
  if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) return new Uint8Array(data);
  return bytes(data as ArrayBufferView);
}

export function createCryptoBinding(rt: Runtime): Binding {
  const toBuffer = (u: Uint8Array): Uint8Array => rt.require('buffer').Buffer.from(u.buffer, u.byteOffset, u.byteLength);
  const output = (digest: Uint8Array, encoding?: string): string | Uint8Array =>
    encoding && encoding !== 'buffer' ? decodeBytes(digest, encodingNumber(encoding)) : toBuffer(digest);
  const unsupported = (what: string): Error => new Error(`crypto: ${what} is not supported by this runtime`);
  const aliases: Record<string, number> = Object.fromEntries(Object.keys(HASHES).map((n, i) => [n, i]));

  class Hash {
    private readonly h: Hasher;
    private readonly xofLen: number | undefined;
    constructor(algorithm: string | Hash, xofLen?: number) {
      if (algorithm instanceof Hash) {
        this.h = algorithm.h.clone();
      } else {
        const f = hashOf(algorithm);
        if (!f) throw new Error('Digest method not supported');
        this.h = f.create();
      }
      this.xofLen = xofLen;
    }
    update(data: unknown, encoding?: string): boolean {
      this.h.update(bytesOf(data, encoding));
      return true;
    }
    digest(encoding?: string): string | Uint8Array {
      const d = this.h.digest();
      return output(this.xofLen !== undefined ? d.subarray(0, this.xofLen) : d, encoding);
    }
  }

  class Hmac {
    private h: Hasher | null = null;
    init(name: string, key: unknown): void {
      const f = hashOf(name);
      if (!f) throw new Error(`Invalid digest: ${name}`);
      const k = key && typeof key === 'object' && 'export' in (key as AnyObject) ? (key as AnyObject).export() : key;
      this.h = hmac.create(f as never, bytesOf(k)) as unknown as Hasher;
    }
    update(data: unknown, encoding?: string): boolean {
      this.h!.update(bytesOf(data, encoding));
      return true;
    }
    digest(encoding?: string): string | Uint8Array {
      return output(this.h!.digest(), encoding);
    }
  }

  /** A crypto job (crypto_util.h's CryptoJob): synchronous run() or asynchronous ondone. */
  const job = (work: (self: AnyObject) => unknown) =>
    class Job {
      readonly mode: number;
      readonly args: unknown[];
      ondone: ((err: unknown, result?: unknown) => void) | null = null;
      constructor(mode: number, ...args: unknown[]) {
        this.mode = mode;
        this.args = args;
      }
      run(): [unknown, unknown] | undefined {
        let err: unknown;
        let result: unknown;
        try {
          result = work(this);
        } catch (e) {
          err = e;
        }
        if (this.mode === kCryptoJobSync) return [err, result];
        rt.loop.defer(() => this.ondone?.call(this, err ?? null, result));
        return undefined;
      }
    };

  const randomFill = (buf: unknown, offset: number, size: number): void => {
    const all = bytesOf(buf);
    for (let at = 0; at < size; at += 65536) rt.host.getRandomValues(all.subarray(offset + at, offset + Math.min(size, at + 65536)));
  };

  const implemented: Binding = {
    kCryptoJobAsync,
    kCryptoJobSync,
    kCryptoJobWebCrypto: 2,
    Hash,
    Hmac,
    getCachedAliases: () => aliases,
    getHashes: () => Object.keys(HASHES),
    getCiphers: () => [],
    getSSLCiphers: () => [],
    getCurves: () => [],
    getFipsCrypto: () => 0,
    setFipsCrypto() {},
    testFipsCrypto: () => false,
    getFipsCryptoGeneration: () => 0,
    getRootCertificates: () => [],
    startLoadingCertificatesOffThread() {},
    secureHeapUsed: () => undefined,
    oneShotDigest(algorithm: string, _id: number, _cache: unknown, input: unknown, outputEncoding: string, _encId: number, outputLength?: number) {
      const f = hashOf(algorithm);
      if (!f) throw new Error('Digest method not supported');
      const d = f.create().update(bytesOf(input)).digest();
      return output(outputLength !== undefined ? d.subarray(0, outputLength) : d, outputEncoding);
    },
    timingSafeEqual(a: unknown, b: unknown): boolean {
      const x = bytesOf(a);
      const y = bytesOf(b);
      let diff = x.length ^ y.length;
      for (let i = 0; i < x.length && i < y.length; i++) diff |= x[i] ^ y[i];
      return diff === 0;
    },
    secureBuffer: (n: number) => new Uint8Array(n),
    randomFillSync: randomFill,
    RandomBytesJob: job((self) => {
      const [buf, offset, size] = self.args as [unknown, number, number];
      randomFill(buf, offset, size);
    }),
    PBKDF2Job: job((self) => {
      const [password, salt, iterations, keylen, digest] = self.args as [unknown, unknown, number, number, string];
      const f = hashOf(digest);
      if (!f) throw new TypeError(`Invalid digest: ${digest}`);
      return pbkdf2(f as never, bytesOf(password), bytesOf(salt), { c: iterations, dkLen: keylen }).buffer;
    }),
    HashJob: job((self) => {
      const [algorithm, data] = self.args as [string, unknown];
      const f = hashOf(algorithm);
      if (!f) throw new Error('Digest method not supported');
      return f.create().update(bytesOf(data)).digest().buffer;
    }),
  };

  return withStandIns('crypto', implemented);
}
