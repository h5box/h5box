/*
 * The cryptography and TLS under h5box's Node.js runtime: Mbed TLS and its
 * PSA Crypto, a part of the runtime's native library (native.c; used by
 * src/nodejs/bindings/mbedtls.ts). JavaScript does the framing (PEM, DER,
 * JWK, X.509 fields) and Node's API; this file only exposes what needs
 * Mbed TLS (its exports start with nt_):
 *
 *  - PSA keys and operations: import, generate, export, sign and verify a
 *    hash, asymmetric encryption, key agreement, multi-part ciphers and AEADs;
 *  - certificate chains and private keys for TLS, and TLS connections whose
 *    records go through memory buffers: the runtime feeds what the socket
 *    received and sends what the connection produced.
 *
 * Calls return a negative Mbed TLS or PSA error, or a non-negative result
 * (a length, a pointer); out-parameters are avoided so that JavaScript needs
 * no scratch memory. The numbers JavaScript uses for PSA's constants are
 * checked below at compile time.
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <psa/crypto.h>
#include <mbedtls/error.h>
#include <mbedtls/pk.h>
#include <mbedtls/platform.h>
#include <mbedtls/private/rsa.h>
#include <mbedtls/psa_util.h>
#include <mbedtls/ssl.h>
#include <mbedtls/ssl_ticket.h>
#include <mbedtls/x509_crt.h>

#include "native.h"

/* The values src/nodejs/bindings/mbedtls.ts hard-codes. */
_Static_assert(PSA_KEY_TYPE_AES == 0x2400, "PSA_KEY_TYPE_AES");
_Static_assert(PSA_KEY_TYPE_CHACHA20 == 0x2004, "PSA_KEY_TYPE_CHACHA20");
_Static_assert(PSA_KEY_TYPE_RSA_KEY_PAIR == 0x7001, "PSA_KEY_TYPE_RSA_KEY_PAIR");
_Static_assert(PSA_KEY_TYPE_RSA_PUBLIC_KEY == 0x4001, "PSA_KEY_TYPE_RSA_PUBLIC_KEY");
_Static_assert(PSA_KEY_TYPE_ECC_KEY_PAIR(PSA_ECC_FAMILY_SECP_R1) == 0x7112, "ECC key pair");
_Static_assert(PSA_KEY_TYPE_ECC_PUBLIC_KEY(PSA_ECC_FAMILY_SECP_K1) == 0x4117, "ECC public key");
_Static_assert(PSA_ALG_SHA_256 == 0x02000009, "PSA_ALG_SHA_256");
_Static_assert(PSA_ALG_SHA3_512 == 0x02000013, "PSA_ALG_SHA3_512");
_Static_assert(PSA_ALG_RSA_PKCS1V15_SIGN(PSA_ALG_SHA_256) == 0x06000209, "PKCS1V15_SIGN");
_Static_assert(PSA_ALG_RSA_PKCS1V15_SIGN_RAW == 0x06000200, "PKCS1V15_SIGN_RAW");
_Static_assert(PSA_ALG_RSA_PSS(PSA_ALG_SHA_256) == 0x06000309, "RSA_PSS");
_Static_assert(PSA_ALG_RSA_PSS_ANY_SALT(PSA_ALG_SHA_256) == 0x06001309, "RSA_PSS_ANY_SALT");
_Static_assert(PSA_ALG_ECDSA(PSA_ALG_SHA_256) == 0x06000609, "ECDSA");
_Static_assert(PSA_ALG_RSA_PKCS1V15_CRYPT == 0x07000200, "PKCS1V15_CRYPT");
_Static_assert(PSA_ALG_RSA_OAEP(PSA_ALG_SHA_1) == 0x07000305, "RSA_OAEP");
_Static_assert(PSA_ALG_ECDH == 0x09020000, "ECDH");
_Static_assert(PSA_ALG_CTR == 0x04c01000, "CTR");
_Static_assert(PSA_ALG_CFB == 0x04c01100, "CFB");
_Static_assert(PSA_ALG_OFB == 0x04c01200, "OFB");
_Static_assert(PSA_ALG_ECB_NO_PADDING == 0x04404400, "ECB");
_Static_assert(PSA_ALG_CBC_NO_PADDING == 0x04404000, "CBC");
_Static_assert(PSA_ALG_CBC_PKCS7 == 0x04404100, "CBC_PKCS7");
_Static_assert(PSA_ALG_GCM == 0x05500200, "GCM");
_Static_assert(PSA_ALG_CCM == 0x05500100, "CCM");
_Static_assert(PSA_ALG_CHACHA20_POLY1305 == 0x05100500, "CHACHA20_POLY1305");
_Static_assert(PSA_ALG_AEAD_WITH_SHORTENED_TAG(PSA_ALG_GCM, 12) == 0x054c0200, "shortened tag");
_Static_assert(PSA_KEY_USAGE_EXPORT == 0x1 && PSA_KEY_USAGE_ENCRYPT == 0x100 && PSA_KEY_USAGE_DECRYPT == 0x200 &&
                   PSA_KEY_USAGE_SIGN_HASH == 0x1000 && PSA_KEY_USAGE_VERIFY_HASH == 0x2000 && PSA_KEY_USAGE_DERIVE == 0x4000,
               "key usage flags");
_Static_assert(PSA_ERROR_INVALID_SIGNATURE == -149 && PSA_ERROR_INVALID_PADDING == -150, "PSA errors");
_Static_assert(MBEDTLS_ERR_SSL_WANT_READ == -0x6900 && MBEDTLS_ERR_SSL_WANT_WRITE == -0x6880, "SSL want");
_Static_assert(MBEDTLS_ERR_SSL_PEER_CLOSE_NOTIFY == -0x7880, "close notify");
_Static_assert(MBEDTLS_SSL_VERIFY_NONE == 0 && MBEDTLS_SSL_VERIFY_OPTIONAL == 1, "authmode");

/* Protocol versions are numbered as on the wire, as in OpenSSL and Node (0x0303 = TLS 1.2). */
_Static_assert(MBEDTLS_SSL_VERSION_TLS1_2 == 0x0303 && MBEDTLS_SSL_VERSION_TLS1_3 == 0x0304, "versions");

/* The runtime's random generator (the host's crypto.getRandomValues). */
__attribute__((import_module("env"), import_name("random"))) void runtime_random(unsigned char *out, size_t len);

/* PSA's entropy source (MBEDTLS_PSA_DRIVER_GET_ENTROPY, tls-config.h). */
int mbedtls_platform_get_entropy(psa_driver_get_entropy_flags_t flags, size_t *estimate_bits, unsigned char *output,
                                 size_t output_size) {
  if (flags) return PSA_ERROR_NOT_SUPPORTED;
  runtime_random(output, output_size);
  *estimate_bits = 8 * output_size;
  return 0;
}

EXPORT(nt_init) int nt_init(void) { return psa_crypto_init(); }

/* Message text of an Mbed TLS or PSA error. */
static char error_text[160];
EXPORT(nt_strerror) const char *nt_strerror(int code) {
  mbedtls_strerror(code, error_text, sizeof error_text);
  return error_text;
}

/* Why the last call that returns a pointer returned NULL. */
static int status;
EXPORT(nt_status) int nt_status(void) { return status; }

/* --- PSA keys -------------------------------------------------------------------------------- */

static psa_key_attributes_t attributes(uint32_t type, uint32_t bits, uint32_t alg, uint32_t usage) {
  psa_key_attributes_t a = PSA_KEY_ATTRIBUTES_INIT;
  psa_set_key_type(&a, (psa_key_type_t)type);
  if (bits) psa_set_key_bits(&a, bits);
  psa_set_key_algorithm(&a, alg);
  psa_set_key_usage_flags(&a, usage);
  return a;
}

/* A volatile key for one algorithm; returns its id (> 0) or an error. */
EXPORT(nt_key_import)
int nt_key_import(uint32_t type, uint32_t alg, uint32_t usage, const uint8_t *data, size_t len) {
  psa_key_attributes_t a = attributes(type, 0, alg, usage);
  psa_key_id_t id;
  psa_status_t s = psa_import_key(&a, data, len, &id);
  return s ? s : (int)id;
}

/* A new key; for RSA, `e` is the public exponent (big-endian), or empty for 65537. */
EXPORT(nt_key_generate)
int nt_key_generate(uint32_t type, uint32_t bits, uint32_t alg, uint32_t usage, const uint8_t *e, size_t elen) {
  psa_key_attributes_t a = attributes(type, bits, alg, usage);
  psa_key_id_t id;
  psa_status_t s;
  if (elen) {
    psa_custom_key_parameters_t custom = PSA_CUSTOM_KEY_PARAMETERS_INIT;
    s = psa_generate_key_custom(&a, &custom, e, elen, &id);
  } else {
    s = psa_generate_key(&a, &id);
  }
  return s ? s : (int)id;
}

EXPORT(nt_key_destroy) int nt_key_destroy(uint32_t id) { return psa_destroy_key(id); }

/* The key (or its public part) in PSA's format. */
EXPORT(nt_key_export) int nt_key_export(uint32_t id, int pub, uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = pub ? psa_export_public_key(id, out, size, &len) : psa_export_key(id, out, size, &len);
  return s ? s : (int)len;
}

EXPORT(nt_sign_hash)
int nt_sign_hash(uint32_t id, uint32_t alg, const uint8_t *hash, size_t hlen, uint8_t *sig, size_t size) {
  size_t len = 0;
  psa_status_t s = psa_sign_hash(id, alg, hash, hlen, sig, size, &len);
  return s ? s : (int)len;
}

EXPORT(nt_verify_hash)
int nt_verify_hash(uint32_t id, uint32_t alg, const uint8_t *hash, size_t hlen, const uint8_t *sig, size_t slen) {
  return psa_verify_hash(id, alg, hash, hlen, sig, slen);
}

/* RSA encryption and decryption (PKCS#1 v1.5, OAEP with `label`). */
EXPORT(nt_crypt)
int nt_crypt(int encrypt, uint32_t id, uint32_t alg, const uint8_t *in, size_t ilen, const uint8_t *label, size_t llen,
             uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = encrypt ? psa_asymmetric_encrypt(id, alg, in, ilen, label, llen, out, size, &len)
                           : psa_asymmetric_decrypt(id, alg, in, ilen, label, llen, out, size, &len);
  return s ? s : (int)len;
}

/* ECDH: the shared secret of a private key and a peer's public key. */
EXPORT(nt_agree) int nt_agree(uint32_t id, const uint8_t *peer, size_t plen, uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = psa_raw_key_agreement(PSA_ALG_ECDH, id, peer, plen, out, size, &len);
  return s ? s : (int)len;
}

/* --- RSA beyond PSA ----------------------------------------------------------------------------
 * Node's raw RSA (RSA_NO_PADDING, publicDecrypt) and PSS with any salt length and MGF1 hash: Mbed TLS's
 * RSA module under PSA. The key is PKCS#1 DER (RSAPrivateKey, or RSAPublicKey with `priv` 0).
 */

/* rsa.c's parsers (declared in rsa_internal.h, which is not installed). */
int mbedtls_rsa_parse_key(mbedtls_rsa_context *rsa, const unsigned char *key, size_t keylen);
int mbedtls_rsa_parse_pubkey(mbedtls_rsa_context *rsa, const unsigned char *key, size_t keylen);

_Static_assert(MBEDTLS_MD_SHA256 == 0x09 && MBEDTLS_RSA_SALT_LEN_ANY == -1, "md types and salt");

EXPORT(nt_rsa_new) mbedtls_rsa_context *nt_rsa_new(int priv, const uint8_t *der, size_t len) {
  mbedtls_rsa_context *rsa = calloc(1, sizeof *rsa);
  if (!rsa) return NULL;
  mbedtls_rsa_init(rsa);
  status = priv ? mbedtls_rsa_parse_key(rsa, der, len) : mbedtls_rsa_parse_pubkey(rsa, der, len);
  if (status) {
    mbedtls_rsa_free(rsa);
    free(rsa);
    return NULL;
  }
  return rsa;
}

EXPORT(nt_rsa_free) void nt_rsa_free(mbedtls_rsa_context *rsa) {
  mbedtls_rsa_free(rsa);
  free(rsa);
}

/* The modulus's length in bytes: what raw operations take and give. */
EXPORT(nt_rsa_len) int nt_rsa_len(mbedtls_rsa_context *rsa) { return (int)mbedtls_rsa_get_len(rsa); }

EXPORT(nt_rsa_raw) int nt_rsa_raw(mbedtls_rsa_context *rsa, int priv, const uint8_t *in, uint8_t *out) {
  return priv ? mbedtls_rsa_private(rsa, mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE, in, out)
              : mbedtls_rsa_public(rsa, in, out);
}

EXPORT(nt_rsa_pss_sign)
int nt_rsa_pss_sign(mbedtls_rsa_context *rsa, int md, int mgf1, const uint8_t *hash, size_t hlen, int salt, uint8_t *sig) {
  int r = mbedtls_rsa_set_padding(rsa, MBEDTLS_RSA_PKCS_V21, (mbedtls_md_type_t)mgf1);
  return r ? r
           : mbedtls_rsa_rsassa_pss_sign_ext(rsa, mbedtls_psa_get_random, MBEDTLS_PSA_RANDOM_STATE,
                                             (mbedtls_md_type_t)md, hlen, hash, salt, sig);
}

/* `salt` is the expected salt length, or MBEDTLS_RSA_SALT_LEN_ANY. */
EXPORT(nt_rsa_pss_verify)
int nt_rsa_pss_verify(mbedtls_rsa_context *rsa, int md, int mgf1, const uint8_t *hash, size_t hlen, int salt,
                      const uint8_t *sig) {
  int r = mbedtls_rsa_set_padding(rsa, MBEDTLS_RSA_PKCS_V21, (mbedtls_md_type_t)mgf1);
  return r ? r
           : mbedtls_rsa_rsassa_pss_verify_ext(rsa, (mbedtls_md_type_t)md, hlen, hash, (mbedtls_md_type_t)mgf1, salt,
                                               sig);
}

/* --- ciphers and AEADs ------------------------------------------------------------------------ */

/* A cipher operation, or NULL. */
EXPORT(nt_cipher_new)
psa_cipher_operation_t *nt_cipher_new(int encrypt, uint32_t id, uint32_t alg, const uint8_t *iv, size_t ivlen) {
  psa_cipher_operation_t *op = calloc(1, sizeof *op);
  if (!op) {
    status = PSA_ERROR_INSUFFICIENT_MEMORY;
    return NULL;
  }
  *op = psa_cipher_operation_init();
  status = encrypt ? psa_cipher_encrypt_setup(op, id, alg) : psa_cipher_decrypt_setup(op, id, alg);
  if (!status && ivlen) status = psa_cipher_set_iv(op, iv, ivlen);
  if (status) {
    psa_cipher_abort(op);
    free(op);
    return NULL;
  }
  return op;
}

EXPORT(nt_cipher_update)
int nt_cipher_update(psa_cipher_operation_t *op, const uint8_t *in, size_t ilen, uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = psa_cipher_update(op, in, ilen, out, size, &len);
  return s ? s : (int)len;
}

EXPORT(nt_cipher_finish) int nt_cipher_finish(psa_cipher_operation_t *op, uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = psa_cipher_finish(op, out, size, &len);
  return s ? s : (int)len;
}

EXPORT(nt_cipher_free) void nt_cipher_free(psa_cipher_operation_t *op) {
  psa_cipher_abort(op);
  free(op);
}

/* An AEAD operation; `plen` >= 0 announces the lengths (CCM needs them). */
EXPORT(nt_aead_new)
psa_aead_operation_t *nt_aead_new(int encrypt, uint32_t id, uint32_t alg, const uint8_t *nonce, size_t nlen,
                                  int adlen, int plen) {
  psa_aead_operation_t *op = calloc(1, sizeof *op);
  if (!op) {
    status = PSA_ERROR_INSUFFICIENT_MEMORY;
    return NULL;
  }
  *op = psa_aead_operation_init();
  status = encrypt ? psa_aead_encrypt_setup(op, id, alg) : psa_aead_decrypt_setup(op, id, alg);
  if (!status && plen >= 0) status = psa_aead_set_lengths(op, adlen, plen);
  if (!status) status = psa_aead_set_nonce(op, nonce, nlen);
  if (status) {
    psa_aead_abort(op);
    free(op);
    return NULL;
  }
  return op;
}

EXPORT(nt_aead_ad) int nt_aead_ad(psa_aead_operation_t *op, const uint8_t *ad, size_t len) {
  return psa_aead_update_ad(op, ad, len);
}

EXPORT(nt_aead_update)
int nt_aead_update(psa_aead_operation_t *op, const uint8_t *in, size_t ilen, uint8_t *out, size_t size) {
  size_t len = 0;
  psa_status_t s = psa_aead_update(op, in, ilen, out, size, &len);
  return s ? s : (int)len;
}

/* Encryption's end: the rest of the output, then the tag right after it. */
EXPORT(nt_aead_finish) int nt_aead_finish(psa_aead_operation_t *op, uint8_t *out, size_t size, size_t tagsize) {
  size_t len = 0, taglen = 0;
  psa_status_t s = psa_aead_finish(op, out, size - tagsize, &len, out + size - tagsize, tagsize, &taglen);
  if (s) return s;
  memmove(out + len, out + size - tagsize, taglen);
  return (int)(len + taglen);
}

/* Decryption's end: checks the tag. */
EXPORT(nt_aead_verify)
int nt_aead_verify(psa_aead_operation_t *op, uint8_t *out, size_t size, const uint8_t *tag, size_t taglen) {
  size_t len = 0;
  psa_status_t s = psa_aead_verify(op, out, size, &len, tag, taglen);
  return s ? s : (int)len;
}

EXPORT(nt_aead_free) void nt_aead_free(psa_aead_operation_t *op) {
  psa_aead_abort(op);
  free(op);
}

/* --- certificates and keys for TLS ------------------------------------------------------------ */

/* A certificate list: trust anchors, or a chain to present. */
EXPORT(nt_crt_new) mbedtls_x509_crt *nt_crt_new(void) {
  mbedtls_x509_crt *c = calloc(1, sizeof *c);
  if (c) mbedtls_x509_crt_init(c);
  return c;
}

EXPORT(nt_crt_add) int nt_crt_add(mbedtls_x509_crt *c, const uint8_t *der, size_t len) {
  return mbedtls_x509_crt_parse_der(c, der, len);
}

EXPORT(nt_crt_free) void nt_crt_free(mbedtls_x509_crt *c) {
  mbedtls_x509_crt_free(c);
  free(c);
}

/* A private key (PKCS#1, SEC1 or PKCS#8 DER, unencrypted), or NULL (nt_status() says why). */
EXPORT(nt_pk_new) mbedtls_pk_context *nt_pk_new(const uint8_t *der, size_t len) {
  mbedtls_pk_context *k = calloc(1, sizeof *k);
  if (!k) return NULL;
  mbedtls_pk_init(k);
  status = mbedtls_pk_parse_key(k, der, len, NULL, 0);
  if (status) {
    mbedtls_pk_free(k);
    free(k);
    return NULL;
  }
  return k;
}

EXPORT(nt_pk_free) void nt_pk_free(mbedtls_pk_context *k) {
  mbedtls_pk_free(k);
  free(k);
}

/* --- TLS connections -------------------------------------------------------------------------- */

typedef struct {
  uint8_t *data;
  size_t len, cap, off;
} buffer;

static int buffer_put(buffer *b, const uint8_t *data, size_t len) {
  if (b->off && b->off == b->len) b->off = b->len = 0;
  if (b->len + len > b->cap) {
    if (b->off) {
      memmove(b->data, b->data + b->off, b->len - b->off);
      b->len -= b->off;
      b->off = 0;
    }
    if (b->len + len > b->cap) {
      size_t cap = b->cap ? b->cap : 16384;
      while (cap < b->len + len) cap *= 2;
      uint8_t *p = realloc(b->data, cap);
      if (!p) return -1;
      b->data = p;
      b->cap = cap;
    }
  }
  memcpy(b->data + b->len, data, len);
  b->len += len;
  return 0;
}

#define MAX_ALPN 16
#define MAX_SUITES 64
#define MAX_GROUPS 16

typedef struct {
  mbedtls_ssl_config conf;
  mbedtls_ssl_context ssl;
  buffer in;  /* records from the peer, not yet read by Mbed TLS */
  buffer out; /* records for the peer, not yet taken by the runtime */
  uint8_t alpn_data[256];
  const char *alpn[MAX_ALPN + 1];
  int suites[MAX_SUITES + 1];
  uint16_t groups[MAX_GROUPS + 1];
  int alert; /* the last fatal alert the peer sent */
  int full;  /* the handshake went through the server's Certificate: it did not resume a session */
  /*
   * Sessions for the runtime, each a 4-byte length (little-endian) and
   * mbedtls_ssl_session_save()'s bytes: a client's resumable sessions (TLS
   * 1.2: after a full handshake; TLS 1.3: one per NewSessionTicket), a
   * server's sessions the TLS 1.2 session cache stores (the session ID
   * first, as a record of its own).
   */
  buffer sessions;
  buffer resume; /* a server's session to resume, which the runtime got for the client's session ID */
} conn;

static int bio_send(void *p, const unsigned char *data, size_t len) {
  conn *c = p;
  return buffer_put(&c->out, data, len) ? MBEDTLS_ERR_SSL_ALLOC_FAILED : (int)len;
}

static int bio_recv(void *p, unsigned char *data, size_t len) {
  conn *c = p;
  size_t have = c->in.len - c->in.off;
  if (have == 0) return MBEDTLS_ERR_SSL_WANT_READ;
  if (len > have) len = have;
  memcpy(data, c->in.data + c->in.off, len);
  c->in.off += len;
  return (int)len;
}

/* --- sessions -------------------------------------------------------------------------------- */

/* Appends a record (length, bytes) to a connection's sessions; 0, or -1 without memory. */
static int record(conn *c, const uint8_t *data, size_t len) {
  uint8_t n[4] = {len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff, (uint8_t)(len >> 24)};
  return buffer_put(&c->sessions, n, 4) || buffer_put(&c->sessions, data, len) ? -1 : 0;
}

/* Appends a session to a connection's sessions. */
static int save(conn *c, const mbedtls_ssl_session *s) {
  size_t n = 0;
  mbedtls_ssl_session_save(s, NULL, 0, &n);
  uint8_t *p = malloc(n ? n : 1);
  int r = !p ? MBEDTLS_ERR_SSL_ALLOC_FAILED : mbedtls_ssl_session_save(s, p, n, &n);
  if (!r) r = record(c, p, n);
  free(p);
  return r;
}

/* A client's resumable session (once per session: Mbed TLS exports each one once). */
static void export_session(conn *c) {
  mbedtls_ssl_session s;
  mbedtls_ssl_session_init(&s);
  if (mbedtls_ssl_get_session(&c->ssl, &s) == 0) save(c, &s);
  mbedtls_ssl_session_free(&s);
}

/* The TLS 1.2 session cache of a server, which is the runtime's (Node's newSession and resumeSession events). */
static int cache_set(void *p, const unsigned char *id, size_t id_len, const mbedtls_ssl_session *s) {
  conn *c = p;
  return record(c, id, id_len) || save(c, s) ? -1 : 0;
}

static int cache_get(void *p, const unsigned char *id, size_t id_len, mbedtls_ssl_session *s) {
  conn *c = p;
  (void)id, (void)id_len;
  if (!c->resume.len) return -1;
  int r = mbedtls_ssl_session_load(s, c->resume.data, c->resume.len);
  c->resume.len = 0;
  return r;
}

/*
 * Session tickets of a server: Mbed TLS's ticket module with one key, from
 * the 48 bytes of Node's ticket keys (a SecureContext's): the name's first 4
 * bytes name it, and the HMAC and AES keys make one AES-256-GCM key. Tickets
 * stay valid for `lifetime` seconds; then Mbed TLS replaces the key with a
 * random one, as it does to keep keys from living for ever.
 */
EXPORT(nt_ticket_new) mbedtls_ssl_ticket_context *nt_ticket_new(void) {
  mbedtls_ssl_ticket_context *t = calloc(1, sizeof *t);
  if (!t) return NULL;
  mbedtls_ssl_ticket_init(t);
  if ((status = mbedtls_ssl_ticket_setup(t, PSA_ALG_GCM, PSA_KEY_TYPE_AES, 256, 300))) {
    mbedtls_ssl_ticket_free(t);
    free(t);
    return NULL;
  }
  return t;
}

/* Sets the key (both of the module's slots: tickets under the previous key are no longer valid). */
EXPORT(nt_ticket_keys) int nt_ticket_keys(mbedtls_ssl_ticket_context *t, const uint8_t *keys, uint32_t lifetime) {
  int r = mbedtls_ssl_ticket_rotate(t, keys, MBEDTLS_SSL_TICKET_KEY_NAME_BYTES, keys + 16, 32, lifetime);
  return r ? r : mbedtls_ssl_ticket_rotate(t, keys, MBEDTLS_SSL_TICKET_KEY_NAME_BYTES, keys + 16, 32, lifetime);
}

EXPORT(nt_ticket_free) void nt_ticket_free(mbedtls_ssl_ticket_context *t) {
  mbedtls_ssl_ticket_free(t);
  free(t);
}

/* --- connections ------------------------------------------------------------------------------ */

/* nt_conn_new's flags. */
#define CONN_SESSION_CACHE 1 /* a server's TLS 1.2 session cache is the runtime's */

/*
 * A connection. `alpn` is the protocol list in its wire format (length-
 * prefixed names); `suites` and `groups` are 0-terminated IANA numbers or
 * NULL for the defaults; `host` is the server's name for SNI (a client's;
 * NULL: no name, and no name check: the runtime checks the name itself).
 * A server with `ticket` issues session tickets and resumes them.
 */
EXPORT(nt_conn_new)
conn *nt_conn_new(int server, int authmode, int min, int max, mbedtls_x509_crt *ca, mbedtls_x509_crt *chain,
                  mbedtls_pk_context *key, const uint8_t *alpn, size_t alpnlen, const char *host, const int *suites,
                  const uint16_t *groups, mbedtls_ssl_ticket_context *ticket, int flags) {
  conn *c = calloc(1, sizeof *c);
  if (!c) {
    status = MBEDTLS_ERR_SSL_ALLOC_FAILED;
    return NULL;
  }
  mbedtls_ssl_config_init(&c->conf);
  mbedtls_ssl_init(&c->ssl);
  status = mbedtls_ssl_config_defaults(&c->conf, server ? MBEDTLS_SSL_IS_SERVER : MBEDTLS_SSL_IS_CLIENT,
                                       MBEDTLS_SSL_TRANSPORT_STREAM, MBEDTLS_SSL_PRESET_DEFAULT);
  if (status) goto fail;
  mbedtls_ssl_conf_min_tls_version(&c->conf, (mbedtls_ssl_protocol_version)min);
  mbedtls_ssl_conf_max_tls_version(&c->conf, (mbedtls_ssl_protocol_version)max);
  mbedtls_ssl_conf_authmode(&c->conf, authmode);
  if (ca) mbedtls_ssl_conf_ca_chain(&c->conf, ca, NULL);
  if (chain && key && (status = mbedtls_ssl_conf_own_cert(&c->conf, chain, key))) goto fail;
  if (alpnlen) {
    size_t n = 0, at = 0;
    if (alpnlen >= sizeof c->alpn_data) alpnlen = sizeof c->alpn_data - 1;
    memcpy(c->alpn_data, alpn, alpnlen);
    /* Length prefixes become the previous name's terminating NUL. */
    while (at < alpnlen && n < MAX_ALPN) {
      size_t l = c->alpn_data[at];
      if (at + 1 + l > alpnlen) break;
      memmove(c->alpn_data + at, c->alpn_data + at + 1, l);
      c->alpn_data[at + l] = 0;
      c->alpn[n++] = (const char *)c->alpn_data + at;
      at += l + 1;
    }
    c->alpn[n] = NULL;
    if (n && (status = mbedtls_ssl_conf_alpn_protocols(&c->conf, c->alpn))) goto fail;
  }
  if (suites) {
    size_t n = 0;
    while (suites[n] && n < MAX_SUITES) c->suites[n] = suites[n], n++;
    c->suites[n] = 0;
    mbedtls_ssl_conf_ciphersuites(&c->conf, c->suites);
  }
  if (groups) {
    size_t n = 0;
    while (groups[n] && n < MAX_GROUPS) c->groups[n] = groups[n], n++;
    c->groups[n] = 0;
    mbedtls_ssl_conf_groups(&c->conf, c->groups);
  }
  if (server && ticket) {
    mbedtls_ssl_conf_session_tickets_cb(&c->conf, mbedtls_ssl_ticket_write, mbedtls_ssl_ticket_parse, ticket);
    /* Two NewSessionTicket messages after a TLS 1.3 handshake, as OpenSSL sends. */
    mbedtls_ssl_conf_new_session_tickets(&c->conf, 2);
  }
  if (server && (flags & CONN_SESSION_CACHE)) mbedtls_ssl_conf_session_cache(&c->conf, c, cache_get, cache_set);
  if ((status = mbedtls_ssl_setup(&c->ssl, &c->conf))) goto fail;
  mbedtls_ssl_set_bio(&c->ssl, c, bio_send, bio_recv, NULL);
  if (!server && (status = mbedtls_ssl_set_hostname(&c->ssl, host))) goto fail;
  return c;
fail:
  mbedtls_ssl_free(&c->ssl);
  mbedtls_ssl_config_free(&c->conf);
  free(c);
  return NULL;
}

EXPORT(nt_conn_free) void nt_conn_free(conn *c) {
  mbedtls_ssl_free(&c->ssl);
  mbedtls_ssl_config_free(&c->conf);
  free(c->in.data);
  free(c->out.data);
  free(c->sessions.data);
  free(c->resume.data);
  free(c);
}

/* A client's session to resume (saved by Mbed TLS), before the handshake; 0 or an error. */
EXPORT(nt_conn_set_session) int nt_conn_set_session(conn *c, const uint8_t *data, size_t len) {
  mbedtls_ssl_session s;
  mbedtls_ssl_session_init(&s);
  int r = mbedtls_ssl_session_load(&s, data, len);
  if (!r) r = mbedtls_ssl_set_session(&c->ssl, &s);
  mbedtls_ssl_session_free(&s);
  return r;
}

/* A server's session for the session ID the client offers (Node's loadSession), before the ClientHello. */
EXPORT(nt_conn_resume) int nt_conn_resume(conn *c, const uint8_t *data, size_t len) {
  c->resume.len = c->resume.off = 0;
  return buffer_put(&c->resume, data, len) ? MBEDTLS_ERR_SSL_ALLOC_FAILED : 0;
}

/* The sessions for the runtime (see conn): nt_conn_sessions() bytes at nt_conn_sessions_data(); then cleared. */
EXPORT(nt_conn_sessions) int nt_conn_sessions(conn *c) { return (int)c->sessions.len; }
EXPORT(nt_conn_sessions_data) const uint8_t *nt_conn_sessions_data(conn *c) { return c->sessions.data; }
EXPORT(nt_conn_sessions_clear) void nt_conn_sessions_clear(conn *c) { c->sessions.len = c->sessions.off = 0; }

/* Whether the handshake resumed a session (it did without the server's certificate). */
EXPORT(nt_conn_resumed) int nt_conn_resumed(conn *c) { return mbedtls_ssl_is_handshake_over(&c->ssl) && !c->full; }

/* The session ticket a client got (TLS 1.2) or the last one (TLS 1.3), and its length (nt_crt_len()). */
static size_t crt_len;
EXPORT(nt_conn_ticket) const uint8_t *nt_conn_ticket(conn *c) {
  const mbedtls_ssl_session *s = c->ssl.MBEDTLS_PRIVATE(session);
  if (!s || !s->MBEDTLS_PRIVATE(ticket_len)) return NULL;
  crt_len = s->MBEDTLS_PRIVATE(ticket_len);
  return s->MBEDTLS_PRIVATE(ticket);
}

/* Records that arrived from the peer. */
EXPORT(nt_conn_feed) int nt_conn_feed(conn *c, const uint8_t *data, size_t len) {
  return buffer_put(&c->in, data, len) ? MBEDTLS_ERR_SSL_ALLOC_FAILED : 0;
}

/* Records to send to the peer: nt_conn_out() bytes at nt_conn_out_data(); nt_conn_out_clear() once sent. */
EXPORT(nt_conn_out) int nt_conn_out(conn *c) { return (int)(c->out.len - c->out.off); }
EXPORT(nt_conn_out_data) const uint8_t *nt_conn_out_data(conn *c) { return c->out.data + c->out.off; }
EXPORT(nt_conn_out_clear) void nt_conn_out_clear(conn *c) { c->out.len = c->out.off = 0; }

static int track(conn *c, int r) {
  if (r == MBEDTLS_ERR_SSL_FATAL_ALERT_MESSAGE) c->alert = c->ssl.MBEDTLS_PRIVATE(in_msg)[1];
  return r;
}

/*
 * 0 when the handshake is done, MBEDTLS_ERR_SSL_WANT_READ while it needs
 * more from the peer. It is mbedtls_ssl_handshake() a step at a time, to see
 * whether it goes through the server's Certificate: a handshake that resumes
 * a session skips it (TLS 1.2 goes from the ServerHello to the server's
 * ChangeCipherSpec, TLS 1.3 from the EncryptedExtensions to the server's
 * Finished), and Mbed TLS keeps no record of it once the handshake is over.
 */
EXPORT(nt_conn_handshake) int nt_conn_handshake(conn *c) {
  int r = 0;
  while (!mbedtls_ssl_is_handshake_over(&c->ssl)) {
    if (c->ssl.MBEDTLS_PRIVATE(state) == MBEDTLS_SSL_SERVER_CERTIFICATE) c->full = 1;
    if ((r = mbedtls_ssl_handshake_step(&c->ssl))) break;
  }
  /* A client's TLS 1.2 session can be resumed from now on; TLS 1.3's come with the tickets after the handshake. */
  if (!r && mbedtls_ssl_conf_get_endpoint(&c->conf) == MBEDTLS_SSL_IS_CLIENT && c->full &&
      mbedtls_ssl_get_version_number(&c->ssl) == MBEDTLS_SSL_VERSION_TLS1_2)
    export_session(c);
  return track(c, r);
}

/*
 * Mbed TLS handles a handshake message that follows the handshake (the
 * NewSessionTicket messages a TLS 1.3 server sends right after it, or with
 * its first response) in two steps: the call that meets it returns WANT_READ
 * and leaves the state machine waiting to process it, and the next call, a
 * read or a write, processes it and returns RECEIVED_NEW_SESSION_TICKET
 * without having read or written anything. A caller on a socket would find
 * the socket readable and call again. Here what the peer sent behind that
 * message is already in the buffer, and nothing would bring the caller
 * back: the calls are repeated for as long as they get somewhere. Each
 * ticket a client gets is a session it can resume: it is saved for the
 * runtime (Node's 'session' event) before the next one replaces it.
 */

/* Application data, or WANT_READ (feed more records), PEER_CLOSE_NOTIFY or an error. */
EXPORT(nt_conn_read) int nt_conn_read(conn *c, uint8_t *data, size_t len) {
  for (;;) {
    size_t unread = c->in.len - c->in.off;
    int state = (int)c->ssl.MBEDTLS_PRIVATE(state);
    int r = mbedtls_ssl_read(&c->ssl, data, len);
    if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) {
      export_session(c);
      continue;
    }
    /* It consumed input or moved the state machine: there may be more to do. */
    if (r == MBEDTLS_ERR_SSL_WANT_READ &&
        (c->in.len - c->in.off != unread || (int)c->ssl.MBEDTLS_PRIVATE(state) != state))
      continue;
    return track(c, r);
  }
}

/* Encrypts up to one record of `data`; returns how much it took. */
EXPORT(nt_conn_write) int nt_conn_write(conn *c, const uint8_t *data, size_t len) {
  for (;;) {
    int r = mbedtls_ssl_write(&c->ssl, data, len);
    /* A ticket was still waiting, and was processed instead: now write. */
    if (r == MBEDTLS_ERR_SSL_RECEIVED_NEW_SESSION_TICKET) {
      export_session(c);
      continue;
    }
    return track(c, r);
  }
}

EXPORT(nt_conn_close_notify) int nt_conn_close_notify(conn *c) { return mbedtls_ssl_close_notify(&c->ssl); }

EXPORT(nt_conn_alert) int nt_conn_alert(conn *c) { return c->alert; }
EXPORT(nt_conn_version) const char *nt_conn_version(conn *c) { return mbedtls_ssl_get_version(&c->ssl); }
EXPORT(nt_conn_suite) int nt_conn_suite(conn *c) { return mbedtls_ssl_get_ciphersuite_id_from_ssl(&c->ssl); }
EXPORT(nt_conn_alpn) const char *nt_conn_alpn(conn *c) { return mbedtls_ssl_get_alpn_protocol(&c->ssl); }
EXPORT(nt_conn_verify) uint32_t nt_conn_verify(conn *c) { return mbedtls_ssl_get_verify_result(&c->ssl); }

/* The peer's certificates as it sent them: the i-th one's DER (nt_crt_len() bytes), or NULL. */
EXPORT(nt_conn_peer) const uint8_t *nt_conn_peer(conn *c, int i) {
  const mbedtls_x509_crt *crt = mbedtls_ssl_get_peer_cert(&c->ssl);
  while (crt && i-- > 0) crt = crt->next;
  if (!crt || !crt->raw.len) return NULL;
  crt_len = crt->raw.len;
  return crt->raw.p;
}
EXPORT(nt_crt_len) int nt_crt_len(void) { return (int)crt_len; }
