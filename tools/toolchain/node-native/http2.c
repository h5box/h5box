/*
 * HTTP/2 under the http2 binding of h5box's Node.js runtime: nghttp2 (MIT),
 * a part of the runtime's native library (native.c; used by
 * src/nodejs/bindings/http2.ts). The binding is a port of Node's
 * node_http2.cc and makes every decision; this file only turns nghttp2's API
 * into calls with plain numbers. Exports start with h2_.
 *
 * A session's callbacks go to the runtime's imports (h2cb_*) with the id the
 * runtime gave the session and the frame's fields flattened into arguments.
 * Pointers they pass (header names and values, DATA payload, frame headers)
 * point into this module's memory and are only valid during the callback.
 * The runtime may call back into the exports from a callback, as Node's C++
 * does (nghttp2 allows submitting frames from its callbacks).
 *
 * DATA goes out without being copied in: the data source answers how much
 * it has with NGHTTP2_DATA_FLAG_NO_COPY, and nghttp2 then hands the frame
 * header to h2cb_send_data, which sends the payload from the runtime's own
 * buffers (Node's Http2Session::OnSendData). nghttp2's allocations are
 * counted per session for Node's maxSessionMemory (h2_memory).
 */

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define NGHTTP2_NO_SSIZE_T
#include <nghttp2/nghttp2.h>

#include "native.h"

/* A function of the runtime that nghttp2's callbacks call (module "env"). */
#define IMPORT(name) __attribute__((import_module("env"), import_name(#name)))

IMPORT(h2cb_begin_headers) int cb_begin_headers(int32_t sid, int32_t id, int cat);
IMPORT(h2cb_header)
int cb_header(int32_t sid, int32_t id, const uint8_t *name, size_t namelen, const uint8_t *value, size_t valuelen,
              int flags);
/* A frame received: a, b, c and d depend on the type (frame() below). */
IMPORT(h2cb_frame)
int cb_frame(int32_t sid, int type, int flags, int32_t id, size_t length, int32_t a, int32_t b, int32_t c, int32_t d);
IMPORT(h2cb_not_sent) int cb_not_sent(int32_t sid, int type, int32_t id, int error);
IMPORT(h2cb_goaway_sent) int cb_goaway_sent(int32_t sid);
IMPORT(h2cb_close) int cb_close(int32_t sid, int32_t id, uint32_t code);
IMPORT(h2cb_data) int cb_data(int32_t sid, int flags, int32_t id, const uint8_t *data, size_t len);
IMPORT(h2cb_invalid_frame) int cb_invalid_frame(int32_t sid, int error);
IMPORT(h2cb_error) int cb_error(int32_t sid, int error);
IMPORT(h2cb_read) nghttp2_ssize cb_read(int32_t sid, int32_t id, size_t length, uint32_t *flags);
IMPORT(h2cb_send_data) int cb_send_data(int32_t sid, int32_t id, const uint8_t *framehd, size_t length, size_t padlen);

/* The indices of Node's options buffer (node_http2_state.h, Http2OptionsIndex). */
enum {
  OPT_MAX_DEFLATE_DYNAMIC_TABLE_SIZE,
  OPT_MAX_RESERVED_REMOTE_STREAMS,
  OPT_MAX_SEND_HEADER_BLOCK_LENGTH,
  OPT_PEER_MAX_CONCURRENT_STREAMS,
  OPT_PADDING_STRATEGY,
  OPT_MAX_HEADER_LIST_PAIRS,
  OPT_MAX_OUTSTANDING_PINGS,
  OPT_MAX_OUTSTANDING_SETTINGS,
  OPT_MAX_SESSION_MEMORY,
  OPT_MAX_SETTINGS,
  OPT_STREAM_RESET_RATE,
  OPT_STREAM_RESET_BURST,
  OPT_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION,
  OPT_CONNECTION_WINDOW_SIZE,
  OPT_FLAGS
};

/* Node's padding strategies (node_http2.h). */
enum { PADDING_NONE, PADDING_ALIGNED, PADDING_MAX };

typedef struct {
  nghttp2_session *ng;
  int32_t sid;  /* the runtime's id of the session */
  int padding;  /* the padding strategy */
  size_t mem;   /* what nghttp2 allocated and holds */
  uint32_t sent; /* frames sent (Node's statistics) */
} session;

/* nghttp2's allocator: blocks carry their size in front, so that the session knows what it holds. */
#define HEAD 8
static void *mem_malloc(size_t n, void *ud) {
  uint8_t *p = malloc(n + HEAD);
  if (!p) return NULL;
  memcpy(p, &n, sizeof n);
  ((session *)ud)->mem += n;
  return p + HEAD;
}
static void mem_free(void *p, void *ud) {
  if (!p) return;
  size_t n;
  memcpy(&n, (uint8_t *)p - HEAD, sizeof n);
  ((session *)ud)->mem -= n;
  free((uint8_t *)p - HEAD);
}
static void *mem_calloc(size_t count, size_t size, void *ud) {
  if (size && count > (SIZE_MAX - HEAD) / size) return NULL;
  void *p = mem_malloc(count * size, ud);
  if (p) memset(p, 0, count * size);
  return p;
}
static void *mem_realloc(void *p, size_t n, void *ud) {
  if (!p) return mem_malloc(n, ud);
  size_t old;
  memcpy(&old, (uint8_t *)p - HEAD, sizeof old);
  uint8_t *q = realloc((uint8_t *)p - HEAD, n + HEAD);
  if (!q) return NULL;
  memcpy(q, &n, sizeof n);
  ((session *)ud)->mem += n - old;
  return q + HEAD;
}

/* The stream a HEADERS or PUSH_PROMISE frame is about (Node's GetFrameID). */
static int32_t frame_id(const nghttp2_frame *f) {
  return f->hd.type == NGHTTP2_PUSH_PROMISE ? f->push_promise.promised_stream_id : f->hd.stream_id;
}

static int on_begin_headers(nghttp2_session *ng, const nghttp2_frame *f, void *ud) {
  (void)ng;
  int cat = f->hd.type == NGHTTP2_HEADERS ? (int)f->headers.cat : NGHTTP2_HCAT_REQUEST;
  return cb_begin_headers(((session *)ud)->sid, frame_id(f), cat);
}

static int on_header(nghttp2_session *ng, const nghttp2_frame *f, nghttp2_rcbuf *name, nghttp2_rcbuf *value,
                     uint8_t flags, void *ud) {
  (void)ng;
  nghttp2_vec n = nghttp2_rcbuf_get_buf(name), v = nghttp2_rcbuf_get_buf(value);
  return cb_header(((session *)ud)->sid, frame_id(f), n.base, n.len, v.base, v.len, flags);
}

/* Invalid header fields are ignored, as Node does (instead of resetting the stream). */
static int on_invalid_header(nghttp2_session *ng, const nghttp2_frame *f, nghttp2_rcbuf *name, nghttp2_rcbuf *value,
                             uint8_t flags, void *ud) {
  (void)ng, (void)f, (void)name, (void)value, (void)flags, (void)ud;
  return 0;
}

/*
 * A frame received. Besides the frame header, by type: HEADERS a = category;
 * PUSH_PROMISE a = promised stream; PRIORITY a, b, c = parent, weight,
 * exclusive; RST_STREAM a = error code; SETTINGS a = count, b = entries
 * (nghttp2_settings_entry); PING b = opaque data; GOAWAY a = error code,
 * b = last stream, c = opaque data, d = its length; ALTSVC a, b = origin and
 * length, c, d = field value and length; ORIGIN a = count, b = entries
 * (nghttp2_origin_entry).
 */
static int on_frame_recv(nghttp2_session *ng, const nghttp2_frame *f, void *ud) {
  (void)ng;
  int32_t a = 0, b = 0, c = 0, d = 0;
  switch (f->hd.type) {
  case NGHTTP2_HEADERS:
    a = (int32_t)f->headers.cat;
    break;
  case NGHTTP2_PUSH_PROMISE:
    a = f->push_promise.promised_stream_id;
    break;
  case NGHTTP2_PRIORITY:
    a = f->priority.pri_spec.stream_id, b = f->priority.pri_spec.weight, c = f->priority.pri_spec.exclusive;
    break;
  case NGHTTP2_RST_STREAM:
    a = (int32_t)f->rst_stream.error_code;
    break;
  case NGHTTP2_SETTINGS:
    a = (int32_t)f->settings.niv, b = (int32_t)(uintptr_t)f->settings.iv;
    break;
  case NGHTTP2_PING:
    b = (int32_t)(uintptr_t)f->ping.opaque_data;
    break;
  case NGHTTP2_GOAWAY:
    a = (int32_t)f->goaway.error_code, b = f->goaway.last_stream_id;
    c = (int32_t)(uintptr_t)f->goaway.opaque_data, d = (int32_t)f->goaway.opaque_data_len;
    break;
  case NGHTTP2_ALTSVC: {
    const nghttp2_ext_altsvc *x = f->ext.payload;
    a = (int32_t)(uintptr_t)x->origin, b = (int32_t)x->origin_len;
    c = (int32_t)(uintptr_t)x->field_value, d = (int32_t)x->field_value_len;
    break;
  }
  case NGHTTP2_ORIGIN: {
    const nghttp2_ext_origin *x = f->ext.payload;
    a = (int32_t)x->nov, b = (int32_t)(uintptr_t)x->ov;
    break;
  }
  }
  return cb_frame(((session *)ud)->sid, f->hd.type, f->hd.flags, f->hd.stream_id, f->hd.length, a, b, c, d);
}

static int on_invalid_frame(nghttp2_session *ng, const nghttp2_frame *f, int error, void *ud) {
  (void)ng, (void)f;
  return cb_invalid_frame(((session *)ud)->sid, error);
}

static int on_frame_not_sent(nghttp2_session *ng, const nghttp2_frame *f, int error, void *ud) {
  (void)ng;
  return cb_not_sent(((session *)ud)->sid, f->hd.type, f->hd.stream_id, error);
}

/* Counted here; only a GOAWAY interests the runtime (it may be nghttp2 ending the session on its own). */
static int on_frame_sent(nghttp2_session *ng, const nghttp2_frame *f, void *ud) {
  (void)ng;
  session *s = ud;
  s->sent++;
  return f->hd.type == NGHTTP2_GOAWAY ? cb_goaway_sent(s->sid) : 0;
}

static int on_stream_close(nghttp2_session *ng, int32_t id, uint32_t code, void *ud) {
  (void)ng;
  return cb_close(((session *)ud)->sid, id, code);
}

/* The connection's window is consumed as data arrives (Node's OnDataChunkReceived); a stream's when it is read. */
static int on_data_chunk(nghttp2_session *ng, uint8_t flags, int32_t id, const uint8_t *data, size_t len, void *ud) {
  if (len == 0) return 0;
  if (nghttp2_session_consume_connection(ng, len) != 0) return NGHTTP2_ERR_CALLBACK_FAILURE;
  return cb_data(((session *)ud)->sid, flags, id, data, len);
}

static int on_error(nghttp2_session *ng, int error, const char *msg, size_t len, void *ud) {
  (void)ng, (void)msg, (void)len;
  return cb_error(((session *)ud)->sid, error);
}

static int on_send_data(nghttp2_session *ng, nghttp2_frame *f, const uint8_t *framehd, size_t length,
                        nghttp2_data_source *src, void *ud) {
  (void)ng, (void)src;
  return cb_send_data(((session *)ud)->sid, f->hd.stream_id, framehd, length, f->data.padlen);
}

/* Padding as Node's OnSelectPadding: to an 8-byte boundary, or as much as the frame allows. */
static nghttp2_ssize on_select_padding(nghttp2_session *ng, const nghttp2_frame *f, size_t max, void *ud) {
  (void)ng;
  size_t len = f->hd.length;
  if (((session *)ud)->padding == PADDING_MAX) return (nghttp2_ssize)max;
  size_t r = (len + 9) % 8;
  if (r == 0) return (nghttp2_ssize)len;
  size_t pad = len + (8 - r);
  return (nghttp2_ssize)(pad < max ? pad : max);
}

/* The source of a stream's DATA: the runtime's queue of writes (Node's Http2Stream::Provider::Stream). */
static nghttp2_ssize on_read(nghttp2_session *ng, int32_t id, uint8_t *buf, size_t length, uint32_t *flags,
                             nghttp2_data_source *src, void *ud) {
  (void)ng, (void)buf, (void)src;
  return cb_read(((session *)ud)->sid, id, length, flags);
}

static const nghttp2_data_provider2 provider = {{0}, on_read};

/*
 * A session (server: 1) that calls back with `sid`, configured from Node's
 * options buffer `o` as Http2Options does what concerns nghttp2; NULL when
 * out of memory.
 */
EXPORT(h2_new) session *h2_new(int server, int32_t sid, const uint32_t *o) {
  session *s = calloc(1, sizeof *s);
  nghttp2_option *opt = NULL;
  nghttp2_session_callbacks *cbs = NULL;
  if (!s || nghttp2_option_new(&opt) || nghttp2_session_callbacks_new(&cbs)) goto fail;
  s->sid = sid;
  uint32_t flags = o[OPT_FLAGS];
#define HAS(i) (flags & (1u << (i)))
  if (HAS(OPT_PADDING_STRATEGY)) s->padding = (int)o[OPT_PADDING_STRATEGY];

  /* Closed streams are not kept (nor the priority tree); windows are updated as data is read (backpressure). */
  nghttp2_option_set_no_closed_streams(opt, 1);
  nghttp2_option_set_no_auto_window_update(opt, 1);
  if (!server) {
    nghttp2_option_set_builtin_recv_extension_type(opt, NGHTTP2_ALTSVC);
    nghttp2_option_set_builtin_recv_extension_type(opt, NGHTTP2_ORIGIN);
  }
  if (HAS(OPT_MAX_DEFLATE_DYNAMIC_TABLE_SIZE))
    nghttp2_option_set_max_deflate_dynamic_table_size(opt, o[OPT_MAX_DEFLATE_DYNAMIC_TABLE_SIZE]);
  if (HAS(OPT_MAX_RESERVED_REMOTE_STREAMS))
    nghttp2_option_set_max_reserved_remote_streams(opt, o[OPT_MAX_RESERVED_REMOTE_STREAMS]);
  if (HAS(OPT_MAX_SEND_HEADER_BLOCK_LENGTH))
    nghttp2_option_set_max_send_header_block_length(opt, o[OPT_MAX_SEND_HEADER_BLOCK_LENGTH]);
  nghttp2_option_set_peer_max_concurrent_streams(
    opt, HAS(OPT_PEER_MAX_CONCURRENT_STREAMS) ? o[OPT_PEER_MAX_CONCURRENT_STREAMS] : 100);
  if (HAS(OPT_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION))
    nghttp2_option_set_no_rfc9113_leading_and_trailing_ws_validation(
      opt, (int)o[OPT_STRICT_HTTP_FIELD_WHITESPACE_VALIDATION]);
  if (HAS(OPT_MAX_SETTINGS)) nghttp2_option_set_max_settings(opt, o[OPT_MAX_SETTINGS]);
  if (HAS(OPT_STREAM_RESET_BURST) && HAS(OPT_STREAM_RESET_RATE))
    nghttp2_option_set_stream_reset_rate_limit(opt, o[OPT_STREAM_RESET_BURST], o[OPT_STREAM_RESET_RATE]);
  int32_t window = HAS(OPT_CONNECTION_WINDOW_SIZE) ? (int32_t)o[OPT_CONNECTION_WINDOW_SIZE] : 65535;
#undef HAS

  nghttp2_session_callbacks_set_on_begin_headers_callback(cbs, on_begin_headers);
  nghttp2_session_callbacks_set_on_header_callback2(cbs, on_header);
  nghttp2_session_callbacks_set_on_frame_recv_callback(cbs, on_frame_recv);
  nghttp2_session_callbacks_set_on_stream_close_callback(cbs, on_stream_close);
  nghttp2_session_callbacks_set_on_data_chunk_recv_callback(cbs, on_data_chunk);
  nghttp2_session_callbacks_set_on_frame_not_send_callback(cbs, on_frame_not_sent);
  nghttp2_session_callbacks_set_on_invalid_header_callback2(cbs, on_invalid_header);
  nghttp2_session_callbacks_set_error_callback2(cbs, on_error);
  nghttp2_session_callbacks_set_send_data_callback(cbs, on_send_data);
  nghttp2_session_callbacks_set_on_invalid_frame_recv_callback(cbs, on_invalid_frame);
  nghttp2_session_callbacks_set_on_frame_send_callback(cbs, on_frame_sent);
  if (s->padding != PADDING_NONE) nghttp2_session_callbacks_set_select_padding_callback2(cbs, on_select_padding);

  nghttp2_mem mem = {s, mem_malloc, mem_free, mem_calloc, mem_realloc};
  int r = server ? nghttp2_session_server_new3(&s->ng, cbs, s, opt, &mem)
                 : nghttp2_session_client_new3(&s->ng, cbs, s, opt, &mem);
  if (r) goto fail;
  /* Settings the user gave apply from the start: a window cannot shrink once advertised. */
  if (nghttp2_session_set_local_window_size(s->ng, NGHTTP2_FLAG_NONE, 0, window)) goto fail;
  nghttp2_option_del(opt);
  nghttp2_session_callbacks_del(cbs);
  return s;
fail:
  if (s && s->ng) nghttp2_session_del(s->ng);
  nghttp2_option_del(opt);
  nghttp2_session_callbacks_del(cbs);
  free(s);
  return NULL;
}

EXPORT(h2_free) void h2_free(session *s) {
  nghttp2_session_del(s->ng);
  free(s);
}

/* What nghttp2 holds for the session, in bytes. */
EXPORT(h2_memory) size_t h2_memory(session *s) { return s->mem; }
EXPORT(h2_frames_sent) uint32_t h2_frames_sent(session *s) { return s->sent; }

EXPORT(h2_recv) nghttp2_ssize h2_recv(session *s, const uint8_t *in, size_t len) {
  return nghttp2_session_mem_recv2(s->ng, in, len);
}

/* The next bytes to send: their length (0: none), the bytes at *out. */
EXPORT(h2_send) nghttp2_ssize h2_send(session *s, const uint8_t **out) { return nghttp2_session_mem_send2(s->ng, out); }

/* 1: nghttp2 wants to read; 2: to write. */
EXPORT(h2_want) int h2_want(session *s) {
  return (nghttp2_session_want_read(s->ng) ? 1 : 0) | (nghttp2_session_want_write(s->ng) ? 2 : 0);
}

/*
 * Node's header lists (NgHeaders): `count` entries of name, NUL, value, NUL
 * and a flags byte in the `len` bytes at `buf`. A list that does not match
 * its count becomes one empty header, as in Node. Free the result.
 */
static nghttp2_nv *headers(const uint8_t *buf, size_t len, size_t *count) {
  nghttp2_nv *nva = calloc(*count ? *count : 1, sizeof *nva);
  if (!nva) return NULL;
  size_t n = 0;
  for (const uint8_t *p = buf; p < buf + len; n++) {
    if (n >= *count) {
      static uint8_t zero = 0;
      nva[0].name = nva[0].value = &zero;
      nva[0].namelen = nva[0].valuelen = 1;
      nva[0].flags = 0;
      *count = 1;
      return nva;
    }
    nva[n].name = (uint8_t *)p;
    nva[n].namelen = strlen((const char *)p);
    p += nva[n].namelen + 1;
    nva[n].value = (uint8_t *)p;
    nva[n].valuelen = strlen((const char *)p);
    p += nva[n].valuelen + 1;
    nva[n].flags = *p++;
  }
  *count = n;
  return nva;
}

/* A request with optional DATA (data: 1) and a priority: the stream's id, or a negative error. */
EXPORT(h2_request)
int32_t h2_request(session *s, int32_t parent, int32_t weight, int exclusive, const uint8_t *hdrs, size_t len,
                   size_t count, int data) {
  nghttp2_priority_spec pri;
  nghttp2_priority_spec_init(&pri, parent, weight, exclusive);
  nghttp2_nv *nva = headers(hdrs, len, &count);
  if (!nva) return NGHTTP2_ERR_NOMEM;
  int32_t r = nghttp2_submit_request2(s->ng, &pri, nva, count, data ? &provider : NULL, NULL);
  free(nva);
  return r;
}

EXPORT(h2_response) int h2_response(session *s, int32_t id, const uint8_t *hdrs, size_t len, size_t count, int data) {
  nghttp2_nv *nva = headers(hdrs, len, &count);
  if (!nva) return NGHTTP2_ERR_NOMEM;
  int r = nghttp2_submit_response2(s->ng, id, nva, count, data ? &provider : NULL);
  free(nva);
  return r;
}

/* Informational headers. */
EXPORT(h2_info) int h2_info(session *s, int32_t id, const uint8_t *hdrs, size_t len, size_t count) {
  nghttp2_nv *nva = headers(hdrs, len, &count);
  if (!nva) return NGHTTP2_ERR_NOMEM;
  int r = nghttp2_submit_headers(s->ng, NGHTTP2_FLAG_NONE, id, NULL, nva, count, NULL);
  free(nva);
  return r;
}

/* Trailers; none: an empty DATA frame ends the stream instead (empty trailers upset some browsers). */
EXPORT(h2_trailers) int h2_trailers(session *s, int32_t id, const uint8_t *hdrs, size_t len, size_t count) {
  if (count == 0) return nghttp2_submit_data2(s->ng, NGHTTP2_FLAG_END_STREAM, id, &provider);
  nghttp2_nv *nva = headers(hdrs, len, &count);
  if (!nva) return NGHTTP2_ERR_NOMEM;
  int r = nghttp2_submit_trailer(s->ng, id, nva, count);
  free(nva);
  return r;
}

/* The promised stream's id, or a negative error. */
EXPORT(h2_push_promise) int32_t h2_push_promise(session *s, int32_t id, const uint8_t *hdrs, size_t len, size_t count) {
  nghttp2_nv *nva = headers(hdrs, len, &count);
  if (!nva) return NGHTTP2_ERR_NOMEM;
  int32_t r = nghttp2_submit_push_promise(s->ng, NGHTTP2_FLAG_NONE, id, nva, count, NULL);
  free(nva);
  return r;
}

EXPORT(h2_priority)
int h2_priority(session *s, int32_t id, int32_t parent, int32_t weight, int exclusive, int silent) {
  nghttp2_priority_spec pri;
  nghttp2_priority_spec_init(&pri, parent, weight, exclusive);
  return silent ? nghttp2_session_change_stream_priority(s->ng, id, &pri)
                : nghttp2_submit_priority(s->ng, NGHTTP2_FLAG_NONE, id, &pri);
}

EXPORT(h2_rst_stream) int h2_rst_stream(session *s, int32_t id, uint32_t code) {
  return nghttp2_submit_rst_stream(s->ng, NGHTTP2_FLAG_NONE, id, code);
}

/* `iv`: `niv` nghttp2_settings_entry. */
EXPORT(h2_settings) int h2_settings(session *s, const nghttp2_settings_entry *iv, size_t niv) {
  return nghttp2_submit_settings(s->ng, NGHTTP2_FLAG_NONE, iv, niv);
}

EXPORT(h2_pack_settings)
nghttp2_ssize h2_pack_settings(uint8_t *out, size_t outlen, const nghttp2_settings_entry *iv, size_t niv) {
  return nghttp2_pack_settings_payload2(out, outlen, iv, niv);
}

EXPORT(h2_ping) int h2_ping(session *s, const uint8_t *payload) {
  return nghttp2_submit_ping(s->ng, NGHTTP2_FLAG_NONE, payload);
}

EXPORT(h2_goaway) int h2_goaway(session *s, int32_t last, uint32_t code, const uint8_t *data, size_t len) {
  return nghttp2_submit_goaway(s->ng, NGHTTP2_FLAG_NONE, last, code, data, len);
}

EXPORT(h2_altsvc)
int h2_altsvc(session *s, int32_t id, const uint8_t *origin, size_t olen, const uint8_t *value, size_t vlen) {
  return nghttp2_submit_altsvc(s->ng, NGHTTP2_FLAG_NONE, id, origin, olen, value, vlen);
}

/* `count` origins, each NUL-terminated, in `list` (Node's Origins); a list that does not match is one empty origin. */
EXPORT(h2_origin) int h2_origin(session *s, const uint8_t *list, size_t len, size_t count) {
  nghttp2_origin_entry *ov = calloc(count ? count : 1, sizeof *ov);
  if (!ov) return NGHTTP2_ERR_NOMEM;
  size_t n = 0;
  for (const uint8_t *p = list; p < list + len; n++) {
    if (n >= count) {
      static uint8_t zero = 0;
      ov[0].origin = &zero;
      ov[0].origin_len = 1;
      n = 1;
      break;
    }
    ov[n].origin = (uint8_t *)p;
    ov[n].origin_len = strlen((const char *)p);
    p += ov[n].origin_len + 1;
  }
  int r = nghttp2_submit_origin(s->ng, NGHTTP2_FLAG_NONE, ov, n);
  free(ov);
  return r;
}

EXPORT(h2_resume_data) int h2_resume_data(session *s, int32_t id) { return nghttp2_session_resume_data(s->ng, id); }

EXPORT(h2_consume_stream) int h2_consume_stream(session *s, int32_t id, size_t n) {
  return nghttp2_session_consume_stream(s->ng, id, n);
}

EXPORT(h2_terminate) int h2_terminate(session *s, uint32_t code) {
  return nghttp2_session_terminate_session(s->ng, code);
}

EXPORT(h2_set_next_stream_id) int h2_set_next_stream_id(session *s, int32_t id) {
  return nghttp2_session_set_next_stream_id(s->ng, id);
}

EXPORT(h2_set_local_window_size) int h2_set_local_window_size(session *s, int32_t size) {
  return nghttp2_session_set_local_window_size(s->ng, NGHTTP2_FLAG_NONE, 0, size);
}

/* A setting (by its id) in effect locally (acknowledged by the peer) or for the peer. */
EXPORT(h2_setting) uint32_t h2_setting(session *s, int local, int id) {
  return local ? nghttp2_session_get_local_settings(s->ng, (nghttp2_settings_id)id)
               : nghttp2_session_get_remote_settings(s->ng, (nghttp2_settings_id)id);
}

/* The session's state in the order of Node's Http2SessionStateIndex. */
EXPORT(h2_state) void h2_state(session *s, double *out) {
  nghttp2_session *ng = s->ng;
  out[0] = nghttp2_session_get_effective_local_window_size(ng);
  out[1] = nghttp2_session_get_effective_recv_data_length(ng);
  out[2] = nghttp2_session_get_next_stream_id(ng);
  out[3] = nghttp2_session_get_local_window_size(ng);
  out[4] = nghttp2_session_get_last_proc_stream_id(ng);
  out[5] = nghttp2_session_get_remote_window_size(ng);
  out[6] = (double)nghttp2_session_get_outbound_queue_size(ng);
  out[7] = (double)nghttp2_session_get_hd_deflate_dynamic_table_size(ng);
  out[8] = (double)nghttp2_session_get_hd_inflate_dynamic_table_size(ng);
}

/* A stream's state in the order of Node's Http2StreamStateIndex; 0 when nghttp2 has no such stream. */
EXPORT(h2_stream_state) int h2_stream_state(session *s, int32_t id, double *out) {
  nghttp2_stream *st = nghttp2_session_find_stream(s->ng, id);
  if (!st) return 0;
  out[0] = nghttp2_stream_get_state(st);
  out[1] = nghttp2_stream_get_weight(st);
  out[2] = nghttp2_stream_get_sum_dependency_weight(st);
  out[3] = nghttp2_session_get_stream_local_close(s->ng, id);
  out[4] = nghttp2_session_get_stream_remote_close(s->ng, id);
  out[5] = nghttp2_session_get_stream_local_window_size(s->ng, id);
  return 1;
}

EXPORT(h2_last_proc_stream_id) int32_t h2_last_proc_stream_id(session *s) {
  return nghttp2_session_get_last_proc_stream_id(s->ng);
}

EXPORT(h2_strerror) const char *h2_strerror(int code) { return nghttp2_strerror(code); }
EXPORT(h2_version) const char *h2_version(void) { return nghttp2_version(0)->version_str; }
