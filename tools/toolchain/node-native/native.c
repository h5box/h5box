/*
 * The native library of h5box's Node.js runtime: the C libraries under its
 * bindings, compiled into one WebAssembly module (build-node-native.sh) that
 * the runtime instantiates once in a node process, when a binding first
 * needs it (src/nodejs/bindings/native.ts). One module and one memory for
 * all of them: Chromium caps the WebAssembly memories of a page (about 120,
 * shared by every process of the box).
 *
 *  - tls.c: Mbed TLS and its PSA Crypto (crypto, tls; exports nt_*);
 *  - brotli.c: Google's Brotli (zlib's Brotli streams; exports br_*);
 *  - zstd.c: Meta's Zstandard (zlib's Zstandard streams; exports zs_*);
 *  - http2.c: nghttp2 (http2; exports h2_*);
 *  - sqlite.c: SQLite (sqlite; exports sq_* and part of SQLite's API).
 *
 * It is a WALI program linked against wali-musl; the runtime runs _start
 * once for musl's start-up, then calls the exports. Pointers it gets and
 * gives are offsets into the module's memory: the runtime copies bytes in
 * with native_alloc and out before native_free.
 */

#include <stdlib.h>

#include "native.h"

/* Start-up only. */
int main(void) { return 0; }

EXPORT(native_alloc) void *native_alloc(size_t n) { return malloc(n ? n : 1); }
EXPORT(native_free) void native_free(void *p) { free(p); }
