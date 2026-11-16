// Mbed TLS in a node process: the TLS part of the native library
// (tools/toolchain/node-native/tls.c: Mbed TLS 4 and its PSA Crypto, exports
// nt_*; native.ts loads it). Its constants, its error text, and PSA's
// initialisation before the first use.

import { native, type Lib } from './native.ts';
import type { Runtime } from '../runtime.ts';

/** PSA's constants (checked against the headers in tls.c). */
export const PSA = {
  KEY_TYPE_AES: 0x2400,
  KEY_TYPE_CHACHA20: 0x2004,
  KEY_TYPE_RSA_KEY_PAIR: 0x7001,
  KEY_TYPE_RSA_PUBLIC_KEY: 0x4001,
  ECC_KEY_PAIR: 0x7100,
  ECC_PUBLIC_KEY: 0x4100,
  ECC_FAMILY_SECP_R1: 0x12,
  ECC_FAMILY_SECP_K1: 0x17,
  ALG_RSA_PKCS1V15_SIGN: 0x06000200,
  ALG_RSA_PSS: 0x06000300,
  ALG_RSA_PSS_ANY_SALT: 0x06001300,
  ALG_ECDSA: 0x06000600,
  ALG_RSA_PKCS1V15_CRYPT: 0x07000200,
  ALG_RSA_OAEP: 0x07000300,
  ALG_ECDH: 0x09020000,
  ALG_CTR: 0x04c01000,
  ALG_CFB: 0x04c01100,
  ALG_OFB: 0x04c01200,
  ALG_ECB_NO_PADDING: 0x04404400,
  ALG_CBC_NO_PADDING: 0x04404000,
  ALG_CBC_PKCS7: 0x04404100,
  ALG_GCM: 0x05500200,
  ALG_CCM: 0x05500100,
  ALG_CHACHA20_POLY1305: 0x05100500,
  USAGE_EXPORT: 0x1,
  USAGE_ENCRYPT: 0x100,
  USAGE_DECRYPT: 0x200,
  USAGE_SIGN_HASH: 0x1000,
  USAGE_VERIFY_HASH: 0x2000,
  USAGE_DERIVE: 0x4000,
  ERROR_INVALID_SIGNATURE: -149,
  ERROR_INVALID_PADDING: -150,
} as const;

/** PSA's hash algorithm numbers, by Node's names. */
export const PSA_HASH: Record<string, number> = {
  md5: 0x02000003, ripemd160: 0x02000004, sha1: 0x02000005, sha224: 0x02000008, sha256: 0x02000009,
  sha384: 0x0200000a, sha512: 0x0200000b, 'sha3-224': 0x02000010, 'sha3-256': 0x02000011,
  'sha3-384': 0x02000012, 'sha3-512': 0x02000013,
};

/** An AEAD algorithm with a tag of `len` bytes. */
export const shortTag = (alg: number, len: number): number => ((alg & ~0x003f0000) | (len << 16)) >>> 0;

export const SSL = {
  WANT_READ: -0x6900,
  WANT_WRITE: -0x6880,
  PEER_CLOSE_NOTIFY: -0x7880,
  FATAL_ALERT_MESSAGE: -0x7780,
  VERIFY_NONE: 0,
  VERIFY_OPTIONAL: 1,
} as const;

/** The message text of an Mbed TLS or PSA error. */
export function strerror(lib: Lib, code: number): string {
  return lib.cstr(lib.x.nt_strerror(code));
}

let ready = false;

/** The native library with PSA Crypto initialised; throws where the runtime was built without it. */
export function mbedtls(rt: Runtime): Lib {
  const lib = native(rt);
  if (!ready) {
    const r = lib.x.nt_init();
    if (r !== 0) throw new Error(`Mbed TLS: psa_crypto_init: ${strerror(lib, r)}`);
    ready = true;
  }
  return lib;
}
