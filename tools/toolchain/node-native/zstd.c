/*
 * Zstandard under the zlib binding of h5box's Node.js runtime: Meta's zstd
 * library (BSD licence), a part of the runtime's native library (native.c;
 * used by src/nodejs/bindings/zstd.ts). A stream is a compression or a
 * decompression context; each call is one ZSTD_compressStream2 or
 * ZSTD_decompressStream on buffers in this module's memory, as node_zlib.cc's
 * ZstdCompressContext and ZstdDecompressContext make them. What Node does
 * between those calls (frame boundaries, trailing data, pledged sizes) is in
 * the binding. Exports start with zs_.
 */

#include <stdint.h>
#include <stdlib.h>

#include <zstd.h>
#include <zstd_errors.h>

#include "native.h"

typedef struct {
  ZSTD_CCtx *c; /* one of these two */
  ZSTD_DCtx *d;
  size_t in_pos, out_pos; /* how far the last zs_stream got in its buffers */
} stream;

/* A compression or decompression context with the default parameters, or NULL. */
EXPORT(zs_new) stream *zs_new(int compress) {
  stream *s = calloc(1, sizeof *s);
  if (!s) return NULL;
  if (compress) s->c = ZSTD_createCCtx();
  else s->d = ZSTD_createDCtx();
  if (!s->c && !s->d) {
    free(s);
    return NULL;
  }
  return s;
}

EXPORT(zs_free) void zs_free(stream *s) {
  ZSTD_freeCCtx(s->c);
  ZSTD_freeDCtx(s->d);
  free(s);
}

/* A zstd result as an int: 0 or a positive count, or minus its ZSTD_ErrorCode. */
static int result(size_t r) {
  if (ZSTD_isError(r)) return -(int)ZSTD_getErrorCode(r);
  return r > INT32_MAX ? INT32_MAX : (int)r;
}

/*
 * ZSTD_CCtx_setParameter or ZSTD_DCtx_setParameter. The library is built
 * without threads: the multithreading parameters are accepted, and the
 * stream compresses on the calling thread (as with nbWorkers 0).
 */
EXPORT(zs_param) int zs_param(stream *s, int key, int value) {
  if (s->c && value >= 0 && (key == ZSTD_c_nbWorkers || key == ZSTD_c_jobSize || key == ZSTD_c_overlapLog)) return 0;
  return result(s->c ? ZSTD_CCtx_setParameter(s->c, (ZSTD_cParameter)key, value)
                     : ZSTD_DCtx_setParameter(s->d, (ZSTD_dParameter)key, value));
}

/* A dictionary (zstd copies it). */
EXPORT(zs_dictionary) int zs_dictionary(stream *s, const void *data, size_t len) {
  return result(s->c ? ZSTD_CCtx_loadDictionary(s->c, data, len) : ZSTD_DCtx_loadDictionary(s->d, data, len));
}

/* The size of the next frame's content; negative: unknown. A double, so that JavaScript passes a plain number. */
EXPORT(zs_pledge) int zs_pledge(stream *s, double size) {
  return result(ZSTD_CCtx_setPledgedSrcSize(s->c, size < 0 ? ZSTD_CONTENTSIZE_UNKNOWN : (unsigned long long)size));
}

/* Drops the frame in progress (ZSTD_reset_session_only); parameters and dictionary stay. */
EXPORT(zs_reset) int zs_reset(stream *s) {
  return result(s->c ? ZSTD_CCtx_reset(s->c, ZSTD_reset_session_only) : ZSTD_DCtx_reset(s->d, ZSTD_reset_session_only));
}

/*
 * Compresses (with the end directive `op`) or decompresses from `in` into
 * `out`: zstd's result (a hint, 0 when a frame is done, or minus the error).
 * How much of the buffers it used: zs_in_pos(), zs_out_pos().
 */
EXPORT(zs_stream) int zs_stream(stream *s, int op, const void *in, size_t in_len, void *out, size_t out_len) {
  ZSTD_inBuffer input = {in, in_len, 0};
  ZSTD_outBuffer output = {out, out_len, 0};
  size_t r = s->c ? ZSTD_compressStream2(s->c, &output, &input, (ZSTD_EndDirective)op)
                  : ZSTD_decompressStream(s->d, &output, &input);
  s->in_pos = input.pos;
  s->out_pos = output.pos;
  return result(r);
}

EXPORT(zs_in_pos) int zs_in_pos(stream *s) { return (int)s->in_pos; }
EXPORT(zs_out_pos) int zs_out_pos(stream *s) { return (int)s->out_pos; }

/* An error's message, and its name as Node gives it for a code (node_zlib.cc's ZstdStrerror). */
EXPORT(zs_error_string) const char *zs_error_string(int code) { return ZSTD_getErrorString((ZSTD_ErrorCode)code); }

#define ZSTD_ERROR_CODES(V)                                                                                         \
  V(ZSTD_error_no_error)                                                                                            \
  V(ZSTD_error_GENERIC)                                                                                             \
  V(ZSTD_error_prefix_unknown)                                                                                      \
  V(ZSTD_error_version_unsupported)                                                                                 \
  V(ZSTD_error_frameParameter_unsupported)                                                                          \
  V(ZSTD_error_frameParameter_windowTooLarge)                                                                       \
  V(ZSTD_error_corruption_detected)                                                                                 \
  V(ZSTD_error_checksum_wrong)                                                                                      \
  V(ZSTD_error_literals_headerWrong)                                                                                \
  V(ZSTD_error_dictionary_corrupted)                                                                                \
  V(ZSTD_error_dictionary_wrong)                                                                                    \
  V(ZSTD_error_dictionaryCreation_failed)                                                                           \
  V(ZSTD_error_parameter_unsupported)                                                                               \
  V(ZSTD_error_parameter_combination_unsupported)                                                                   \
  V(ZSTD_error_parameter_outOfBound)                                                                                \
  V(ZSTD_error_tableLog_tooLarge)                                                                                   \
  V(ZSTD_error_maxSymbolValue_tooLarge)                                                                             \
  V(ZSTD_error_maxSymbolValue_tooSmall)                                                                             \
  V(ZSTD_error_stabilityCondition_notRespected)                                                                     \
  V(ZSTD_error_stage_wrong)                                                                                         \
  V(ZSTD_error_init_missing)                                                                                        \
  V(ZSTD_error_memory_allocation)                                                                                   \
  V(ZSTD_error_workSpace_tooSmall)                                                                                  \
  V(ZSTD_error_dstSize_tooSmall)                                                                                    \
  V(ZSTD_error_srcSize_wrong)                                                                                       \
  V(ZSTD_error_dstBuffer_null)                                                                                      \
  V(ZSTD_error_noForwardProgress_destFull)                                                                          \
  V(ZSTD_error_noForwardProgress_inputEmpty)

EXPORT(zs_error_name) const char *zs_error_name(int code) {
#define V(name) \
  if (code == name) return #name;
  ZSTD_ERROR_CODES(V)
#undef V
  return "ZSTD_error_GENERIC";
}
