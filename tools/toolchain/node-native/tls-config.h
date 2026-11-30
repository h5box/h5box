/*
 * Mbed TLS and TF-PSA-Crypto configuration of the runtime's native library
 * (build-node-native.sh), on top of the defaults: the library lives inside a
 * node process, so it takes its entropy from the runtime (tls.c: mbedtls_platform_get_entropy)
 * and keeps no keys in files; DTLS and debug output are left out. RSA keys
 * down to 512 bits can be generated, as with OpenSSL (Node's tests use them).
 * GCM uses the large tables: WebAssembly has no carry-less multiply, and they
 * make GHASH (and AES-GCM) a few times faster for 3.75 KiB per context.
 * Modular exponentiation uses a window of 6 bits (default 3): RSA key
 * generation 6% faster, for 64 instead of 8 precomputed values.
 */
#define MBEDTLS_MPI_WINDOW_SIZE 6
#define MBEDTLS_RSA_GEN_KEY_MIN_BITS 512
#define MBEDTLS_GCM_LARGE_TABLE
#undef MBEDTLS_PSA_BUILTIN_GET_ENTROPY
#define MBEDTLS_PSA_DRIVER_GET_ENTROPY
#undef MBEDTLS_PSA_CRYPTO_STORAGE_C
#undef MBEDTLS_PSA_ITS_FILE_C
#undef MBEDTLS_FS_IO
#undef MBEDTLS_DEBUG_C
#undef MBEDTLS_SSL_PROTO_DTLS
#undef MBEDTLS_SSL_DTLS_ANTI_REPLAY
#undef MBEDTLS_SSL_DTLS_CLIENT_PORT_REUSE
#undef MBEDTLS_SSL_DTLS_CONNECTION_ID
#undef MBEDTLS_SSL_DTLS_HELLO_VERIFY
#undef MBEDTLS_SSL_COOKIE_C
