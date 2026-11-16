/*
 * Brotli under the zlib binding of h5box's Node.js runtime: Google's brotli
 * library, a part of the runtime's native library (native.c; used by
 * src/nodejs/bindings/brotli.ts). A stream is a decoder or an encoder; each
 * call is one BrotliDecoderDecompressStream or BrotliEncoderCompressStream
 * on buffers in this module's memory, as node_zlib.cc's
 * BrotliCompressionStream makes them. Exports start with br_.
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <brotli/decode.h>
#include <brotli/encode.h>
#include <brotli/shared_dictionary.h>

#include "native.h"

/* The values src/nodejs/bindings/brotli.ts hard-codes. */
_Static_assert(BROTLI_OPERATION_PROCESS == 0 && BROTLI_OPERATION_FLUSH == 1 && BROTLI_OPERATION_FINISH == 2,
               "operations");
_Static_assert(BROTLI_DECODER_RESULT_ERROR == 0 && BROTLI_DECODER_RESULT_SUCCESS == 1 &&
                   BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT == 2 && BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT == 3,
               "decoder results");

/*
 * The library is built with BROTLI_STATIC_INIT_LAZY (build-node-native.sh):
 * the tables that would be compiled in (the encoder's static dictionary
 * index, about 290 KiB) are computed when the first stream needs them, and
 * a process that only decodes never computes the encoder's.
 */
void BrotliDecoderLazyStaticInitInner(void);
void BrotliEncoderLazyStaticInitInner(void);

typedef struct {
  BrotliDecoderState *dec; /* one of these two */
  BrotliEncoderState *enc;
  BrotliEncoderPreparedDictionary *prepared;
  uint8_t *dictionary; /* the stream's copy: Brotli keeps a pointer to it */
  size_t avail_in, avail_out; /* what the last br_stream left of its buffers */
} stream;

/* A decoder or an encoder with the default parameters, or NULL. */
EXPORT(br_new) stream *br_new(int encode) {
  static int dec_tables, enc_tables;
  stream *s = calloc(1, sizeof *s);
  if (!s) return NULL;
  if (encode) {
    if (!enc_tables) BrotliEncoderLazyStaticInitInner(), enc_tables = 1;
    s->enc = BrotliEncoderCreateInstance(NULL, NULL, NULL);
  } else {
    if (!dec_tables) BrotliDecoderLazyStaticInitInner(), dec_tables = 1;
    s->dec = BrotliDecoderCreateInstance(NULL, NULL, NULL);
  }
  if (!s->enc && !s->dec) {
    free(s);
    return NULL;
  }
  return s;
}

EXPORT(br_free) void br_free(stream *s) {
  if (s->dec) BrotliDecoderDestroyInstance(s->dec);
  if (s->enc) BrotliEncoderDestroyInstance(s->enc);
  if (s->prepared) BrotliEncoderDestroyPreparedDictionary(s->prepared);
  free(s->dictionary);
  free(s);
}

/* BrotliDecoderSetParameter or BrotliEncoderSetParameter: 1, or 0 when refused. */
EXPORT(br_param) int br_param(stream *s, int key, uint32_t value) {
  return s->dec ? BrotliDecoderSetParameter(s->dec, (BrotliDecoderParameter)key, value)
                : BrotliEncoderSetParameter(s->enc, (BrotliEncoderParameter)key, value);
}

/* A raw (LZ77 prefix) dictionary, copied; 1, or 0 when it cannot be used. */
EXPORT(br_dictionary) int br_dictionary(stream *s, const uint8_t *data, size_t len) {
  if (s->dictionary || !(s->dictionary = malloc(len ? len : 1))) return 0;
  memcpy(s->dictionary, data, len);
  if (s->dec) return BrotliDecoderAttachDictionary(s->dec, BROTLI_SHARED_DICTIONARY_RAW, len, s->dictionary);
  s->prepared = BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, len, s->dictionary, BROTLI_MAX_QUALITY,
                                               NULL, NULL, NULL);
  return s->prepared && BrotliEncoderAttachPreparedDictionary(s->enc, s->prepared);
}

/*
 * Decodes or encodes from `in` into `out`: a decoder's BrotliDecoderResult,
 * or an encoder's 1 (0: failed); `op` is the encoder's operation. What is
 * left of the buffers: br_avail_in(), br_avail_out().
 */
EXPORT(br_stream) int br_stream(stream *s, int op, const uint8_t *in, size_t in_len, uint8_t *out, size_t out_len) {
  s->avail_in = in_len;
  s->avail_out = out_len;
  return s->dec ? BrotliDecoderDecompressStream(s->dec, &s->avail_in, &in, &s->avail_out, &out, NULL)
                : BrotliEncoderCompressStream(s->enc, (BrotliEncoderOperation)op, &s->avail_in, &in, &s->avail_out,
                                              &out, NULL);
}

EXPORT(br_avail_in) int br_avail_in(stream *s) { return (int)s->avail_in; }
EXPORT(br_avail_out) int br_avail_out(stream *s) { return (int)s->avail_out; }

/* A decoder's error (BrotliDecoderErrorCode, negative), and its name as Node gives it after "ERR_". */
EXPORT(br_error) int br_error(stream *s) { return BrotliDecoderGetErrorCode(s->dec); }
EXPORT(br_error_name) const char *br_error_name(int code) { return BrotliDecoderErrorString((BrotliDecoderErrorCode)code); }
