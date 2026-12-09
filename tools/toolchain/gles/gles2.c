/*
 * libGLESv2 (docs/gui.md 第 3 节): OpenGL ES 2.0 and 3.0, as commands for the process's GPU worker, which carries
 * them out on WebGL 2 (src/gpu/gles.ts). The functions that only put their command in the ring come from
 * commands.h; here are those that keep state (bindings, pixel storage, client vertex arrays, names, mapped
 * buffers), carry data (inline when short, else by pointer: the worker reads the process's memory and the call
 * waits; or at an offset in a bound pixel buffer), or answer. Object names are made here (glGen*, glCreate*,
 * glFenceSync); the worker makes WebGL's objects for them.
 *
 * What WebGL 2 does not have ends in a GL error (docs/gui.md 3.1): program binaries (there are no formats),
 * glShaderBinary; glMapBufferRange is a copy in the process's memory that goes back by glBufferSubData. OpenGL
 * ES 3.1 and later are not here (calls to them do not link; eglGetProcAddress gives NULL).
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#ifndef __wasm__
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#endif
#include <stdio.h>
#include <stdlib.h>

#define H5GL_DEFINE_FUNCTIONS 1
#include "h5gl.h"

#if UINTPTR_MAX > UINT32_MAX
/* Ring words are 32-bit: guest pointers lie in [0, 2^32) and WebGL buffer offsets/sizes in [0, INT32_MAX]. */
static inline int bad_ptr(const void *p) { return (uintptr_t)p > UINT32_MAX; }
static inline int bad_off(uintptr_t v) { return v > INT32_MAX; }
static inline int bad_len(size_t v) { return v > UINT32_MAX; }
#else
static inline int bad_ptr(const void *p) { (void)p; return 0; }
static inline int bad_off(uintptr_t v) { (void)v; return 0; }
static inline int bad_len(size_t v) { (void)v; return 0; }
#endif

_Thread_local struct h5_gl *h5_current;

/* Names the library gives, by kind of object, for the whole process (no name is given twice). */
enum { N_BUFFER, N_TEXTURE, N_PROGRAM, N_FRAMEBUFFER, N_RENDERBUFFER, N_VERTEX_ARRAY, N_SAMPLER, N_QUERY, N_TRANSFORM_FEEDBACK, N_SYNC, N_KINDS };
static uint32_t next_name[N_KINDS];

static GLuint name_of(int kind) { return __atomic_add_fetch(&next_name[kind], 1, __ATOMIC_RELAXED); }

void h5_gl_init(struct h5_gl *gl) {
  memset(gl, 0, sizeof *gl);
  gl->pack[0] = gl->unpack[0] = 4;
  h5_gl_current(gl);
}

/* Made current on a thread: what was answered on another thread's count of commands is not known to hold. */
void h5_gl_current(struct h5_gl *gl) {
  gl->clean = gl->snapped = UINT64_MAX;
}

void h5_gl_free(struct h5_gl *gl) {
  for (int i = 0; i < 6; i++) free(gl->strings[i]);
  free(gl->extensions);
  free(gl->snapshot);
  for (struct h5_vao *v = gl->vaos, *n; v; v = n) {
    n = v->next;
    free(v);
  }
  for (struct h5_map *m = gl->maps, *n; m; m = n) {
    n = m->next;
    free(m->ptr);
    free(m);
  }
}

void h5_error(GLenum error, const char *why) {
  struct h5_gl *gl = h5_current;
  if (gl && !gl->error) gl->error = error;
  static const char *said[32];
  static int n;
  if (!why) return;
  for (int i = 0; i < n; i++)
    if (said[i] == why) return;
  if (n < 32) said[n++] = why;
  fprintf(stderr, "libGLESv2: %s\n", why);
}

/* A command of all words (args), no data, no answer. */
static void put(int op, int n, const uint32_t *args) {
  uint32_t *w = h5_begin(op, n, 0);
  if (!w) return;
  memcpy(w, args, (size_t)n * 4);
  h5_end();
}

/* Of the commands this thread put in (h5_puts), the queries: they change no state (what glGet answers stays). */
static _Thread_local uint64_t queries;
/* The count of commands that may have changed state, as the thread put them. */
static uint64_t changes(void) { return h5_puts - queries; }
uint64_t h5_gl_changes(void) { return changes(); }

/* A query (it changes no state) that answers: its first RESULT word (0 if the ring is lost). */
static uint32_t ask(int op, int n, const uint32_t *args) {
  uint32_t *w = h5_begin(op, n, 0);
  if (!w) return 0;
  queries++;
  memcpy(w, args, (size_t)n * 4);
  h5_end();
  const uint32_t *r = h5_wait();
  return r ? r[0] : 0;
}

/* The same for a query with data (names, indices): its answer's words, or NULL. */
static const uint32_t *ask_data(int op, int nargs, const uint32_t *args, const void *data, size_t len) {
  uint64_t before = h5_puts;
  const uint32_t *r = h5_data_ask(op, nargs, args, data, len);
  queries += h5_puts - before;
  return r;
}

/* --- sizes of pixels -------------------------------------------------------------------------------------- */

static int channels(GLenum format) {
  switch (format) {
  case GL_RED: case GL_RED_INTEGER: case GL_ALPHA: case GL_LUMINANCE: case GL_DEPTH_COMPONENT: case GL_STENCIL_INDEX8:
    return 1;
  case GL_RG: case GL_RG_INTEGER: case GL_LUMINANCE_ALPHA: case GL_DEPTH_STENCIL:
    return 2;
  case GL_RGB: case GL_RGB_INTEGER:
    return 3;
  default:
    return 4;
  }
}

static int pixel_bytes(GLenum format, GLenum type) {
  switch (type) {
  case GL_UNSIGNED_SHORT_5_6_5: case GL_UNSIGNED_SHORT_4_4_4_4: case GL_UNSIGNED_SHORT_5_5_5_1:
    return 2;
  case GL_UNSIGNED_INT_24_8: case GL_UNSIGNED_INT_10F_11F_11F_REV: case GL_UNSIGNED_INT_5_9_9_9_REV: case GL_UNSIGNED_INT_2_10_10_10_REV:
    return 4;
  case GL_FLOAT_32_UNSIGNED_INT_24_8_REV:
    return 8;
  case GL_FLOAT: case GL_INT: case GL_UNSIGNED_INT:
    return 4 * channels(format);
  case GL_HALF_FLOAT: case GL_HALF_FLOAT_OES: case GL_SHORT: case GL_UNSIGNED_SHORT:
    return 2 * channels(format);
  default:
    return channels(format);
  }
}

/* The bytes of a width × height image of `format` and `type` as pixel storage `st` (alignment, row length, skip rows,
 * skip pixels) lays it out in memory, from the pointer GL is given: what WebGL reads or writes there. */
static size_t image_bytes(const GLint *st, GLsizei width, GLsizei height, GLenum format, GLenum type) {
  if (width <= 0 || height <= 0) return 0;
  size_t px = (size_t)pixel_bytes(format, type);
  size_t row = (size_t)(st[1] > 0 ? st[1] : width) * px;
  size_t align = (size_t)(st[0] > 0 ? st[0] : 4);
  row = (row + align - 1) / align * align;
  return ((size_t)st[2] + (size_t)height - 1) * row + ((size_t)st[3] + (size_t)width) * px;
}

/* The same for a width × height × depth image as the unpack storage lays it out (+ image height, skip images). */
static size_t image_bytes3d(const GLint *st, GLsizei width, GLsizei height, GLsizei depth, GLenum format, GLenum type) {
  if (width <= 0 || height <= 0 || depth <= 0) return 0;
  size_t px = (size_t)pixel_bytes(format, type);
  size_t row = (size_t)(st[1] > 0 ? st[1] : width) * px;
  size_t align = (size_t)(st[0] > 0 ? st[0] : 4);
  row = (row + align - 1) / align * align;
  size_t rows = (size_t)(st[4] > 0 ? st[4] : height);
  return (((size_t)st[5] + (size_t)depth - 1) * rows + (size_t)st[2] + (size_t)height - 1) * row + ((size_t)st[3] + (size_t)width) * px;
}

/* --- state ------------------------------------------------------------------------------------------------ */

static struct h5_vao *vao(struct h5_gl *gl, GLuint name, int make) {
  for (struct h5_vao *v = gl->vaos; v; v = v->next)
    if (v->name == name) return v;
  if (!make) return NULL;
  struct h5_vao *v = calloc(1, sizeof *v);
  if (!v) return NULL;
  v->name = name;
  v->next = gl->vaos;
  gl->vaos = v;
  return v;
}

/* The element array buffer bound now (the vertex array object's, if one is bound). */
static GLuint element_buffer(struct h5_gl *gl) {
  if (!gl->vao) return gl->element_buffer;
  struct h5_vao *v = vao(gl, gl->vao, 0);
  return v ? v->element : 0;
}

/* Where the binding of buffer target `target` is kept (the element array buffer's is the vertex array object's);
 * NULL for a target of none. */
static GLuint *binding(struct h5_gl *gl, GLenum target) {
  switch (target) {
  case GL_ARRAY_BUFFER: return &gl->array_buffer;
  case GL_ELEMENT_ARRAY_BUFFER: {
    if (!gl->vao) return &gl->element_buffer;
    struct h5_vao *v = vao(gl, gl->vao, 1);
    return v ? &v->element : NULL;
  }
  case GL_COPY_READ_BUFFER: return &gl->bound[H5_COPY_READ];
  case GL_COPY_WRITE_BUFFER: return &gl->bound[H5_COPY_WRITE];
  case GL_PIXEL_PACK_BUFFER: return &gl->bound[H5_PIXEL_PACK];
  case GL_PIXEL_UNPACK_BUFFER: return &gl->bound[H5_PIXEL_UNPACK];
  case GL_TRANSFORM_FEEDBACK_BUFFER: return &gl->bound[H5_TRANSFORM_FEEDBACK];
  case GL_UNIFORM_BUFFER: return &gl->bound[H5_UNIFORM];
  default: return NULL;
  }
}

/* The buffer bound to `target` now (0: none). */
static GLuint bound_buffer(GLenum target) {
  if (h5_current && target == GL_ELEMENT_ARRAY_BUFFER) return element_buffer(h5_current);
  GLuint *b = h5_current ? binding(h5_current, target) : NULL;
  return b ? *b : 0;
}

/* Buffer `buffer`'s mapping (glMapBufferRange), if it is mapped; with `drop`, it goes (its data store was replaced
 * or deleted: nothing goes back). */
static struct h5_map *mapping(struct h5_gl *gl, GLuint buffer, int drop) {
  for (struct h5_map **p = gl ? &gl->maps : NULL; p && *p; p = &(*p)->next) {
    struct h5_map *m = *p;
    if (m->buffer != buffer || !buffer) continue;
    if (!drop) return m;
    *p = m->next;
    free(m->ptr);
    free(m);
    return NULL;
  }
  return NULL;
}

GL_APICALL void GL_APIENTRY glBindBuffer(GLenum target, GLuint buffer) {
  GLuint *b = h5_current ? binding(h5_current, target) : NULL;
  if (b) *b = buffer;
  put(H5_OP_glBindBuffer, 2, (uint32_t[]){target, buffer});
}

GL_APICALL void GL_APIENTRY glBindVertexArray(GLuint array) {
  if (h5_current) h5_current->vao = array;
  put(H5_OP_glBindVertexArray, 1, (uint32_t[]){array});
}

GL_APICALL void GL_APIENTRY glPixelStorei(GLenum pname, GLint param) {
  struct h5_gl *gl = h5_current;
  if (gl) {
    switch (pname) {
    case GL_PACK_ALIGNMENT: gl->pack[0] = param; break;
    case GL_PACK_ROW_LENGTH: gl->pack[1] = param; break;
    case GL_PACK_SKIP_ROWS: gl->pack[2] = param; break;
    case GL_PACK_SKIP_PIXELS: gl->pack[3] = param; break;
    case GL_UNPACK_ALIGNMENT: gl->unpack[0] = param; break;
    case GL_UNPACK_ROW_LENGTH: gl->unpack[1] = param; break;
    case GL_UNPACK_SKIP_ROWS: gl->unpack[2] = param; break;
    case GL_UNPACK_SKIP_PIXELS: gl->unpack[3] = param; break;
    case GL_UNPACK_IMAGE_HEIGHT: gl->unpack[4] = param; break;
    case GL_UNPACK_SKIP_IMAGES: gl->unpack[5] = param; break;
    }
  }
  put(H5_OP_glPixelStorei, 2, (uint32_t[]){pname, (uint32_t)param});
}

GL_APICALL void GL_APIENTRY glEnableVertexAttribArray(GLuint index) {
  if (h5_current && index < H5_MAX_ATTRIBS) h5_current->attribs[index].enabled = 1;
  put(H5_OP_glEnableVertexAttribArray, 1, (uint32_t[]){index});
}

GL_APICALL void GL_APIENTRY glDisableVertexAttribArray(GLuint index) {
  if (h5_current && index < H5_MAX_ATTRIBS) h5_current->attribs[index].enabled = 0;
  put(H5_OP_glDisableVertexAttribArray, 1, (uint32_t[]){index});
}

GL_APICALL void GL_APIENTRY glVertexAttribPointer(GLuint index, GLint size, GLenum type, GLboolean normalized, GLsizei stride, const void *pointer) {
  struct h5_gl *gl = h5_current;
  if (gl && index < H5_MAX_ATTRIBS) {
    struct h5_attrib *a = &gl->attribs[index];
    *a = (struct h5_attrib){a->enabled, size, type, normalized, stride, pointer, gl->vao ? 1 : gl->array_buffer};
    /* A client array (no buffer bound): its data goes with each draw that uses it (h5ClientArray). */
    if (!gl->vao && !gl->array_buffer) return;
  }
  if (bad_off((uintptr_t)pointer)) return h5_error(GL_INVALID_VALUE, NULL);
  put(H5_OP_glVertexAttribPointer, 6, (uint32_t[]){index, (uint32_t)size, type, normalized ? 1u : 0u, (uint32_t)stride, (uint32_t)(uintptr_t)pointer});
}

GL_APICALL void GL_APIENTRY glVertexAttribIPointer(GLuint index, GLint size, GLenum type, GLsizei stride, const void *pointer) {
  if (h5_current && !h5_current->vao && !h5_current->array_buffer && pointer) {
    h5_error(GL_INVALID_OPERATION, "glVertexAttribIPointer: client arrays of integers are not supported, use a buffer");
    return;
  }
  if (bad_off((uintptr_t)pointer)) return h5_error(GL_INVALID_VALUE, NULL);
  put(H5_OP_glVertexAttribIPointer, 5, (uint32_t[]){index, (uint32_t)size, type, (uint32_t)stride, (uint32_t)(uintptr_t)pointer});
}

GL_APICALL void GL_APIENTRY glGetVertexAttribPointerv(GLuint index, GLenum pname, void **pointer) {
  if (pname != GL_VERTEX_ATTRIB_ARRAY_POINTER) return h5_error(GL_INVALID_ENUM, NULL);
  if (!h5_current || index >= H5_MAX_ATTRIBS) return h5_error(GL_INVALID_VALUE, NULL);
  *pointer = (void *)h5_current->attribs[index].pointer;
}

static int type_bytes(GLenum type) {
  switch (type) {
  case GL_BYTE: case GL_UNSIGNED_BYTE: return 1;
  case GL_SHORT: case GL_UNSIGNED_SHORT: case GL_HALF_FLOAT: case GL_HALF_FLOAT_OES: return 2;
  default: return 4;
  }
}

/* The client arrays the next draw uses, rows 0 to `rows` - 1 of each, to the worker (h5ClientArray). */
static void client_arrays(GLsizei rows) {
  struct h5_gl *gl = h5_current;
  if (!gl || gl->vao || rows <= 0) return;
  for (GLuint i = 0; i < H5_MAX_ATTRIBS; i++) {
    struct h5_attrib *a = &gl->attribs[i];
    if (!a->enabled || a->buffer || !a->pointer) continue;
    size_t elem = (size_t)a->size * (size_t)type_bytes(a->type);
    size_t stride = a->stride ? (size_t)a->stride : elem;
    size_t bytes = ((size_t)rows - 1) * stride + elem;
    h5_data_cmd(H5_OP_h5ClientArray, 5, (uint32_t[]){i, (uint32_t)a->size, a->type, a->normalized ? 1u : 0u, (uint32_t)a->stride}, a->pointer, bytes);
  }
}

static int uses_client_arrays(void) {
  struct h5_gl *gl = h5_current;
  if (!gl || gl->vao) return 0;
  for (int i = 0; i < H5_MAX_ATTRIBS; i++)
    if (gl->attribs[i].enabled && !gl->attribs[i].buffer && gl->attribs[i].pointer) return 1;
  return 0;
}

GL_APICALL void GL_APIENTRY glDrawArrays(GLenum mode, GLint first, GLsizei count) {
  if (count > 0 && uses_client_arrays()) client_arrays(first + count);
  put(H5_OP_glDrawArrays, 3, (uint32_t[]){mode, (uint32_t)first, (uint32_t)count});
}

GL_APICALL void GL_APIENTRY glDrawArraysInstanced(GLenum mode, GLint first, GLsizei count, GLsizei instancecount) {
  if (count > 0 && uses_client_arrays()) client_arrays(first + count);
  put(H5_OP_glDrawArraysInstanced, 4, (uint32_t[]){mode, (uint32_t)first, (uint32_t)count, (uint32_t)instancecount});
}

/* A draw with indices: in the element array buffer (an offset), or the client's (sent along, and the client
 * arrays as far as the largest index); `args` are the command's arguments before its data. */
static void draw_elements(int op, int nargs, uint32_t *args, GLsizei count, GLenum type, const void *indices) {
  struct h5_gl *gl = h5_current;
  int client = gl && !element_buffer(gl);
  if (count < 0 || (client ? bad_ptr(indices) : bad_off((uintptr_t)indices))) return h5_error(GL_INVALID_VALUE, NULL);
  if (count > 0 && uses_client_arrays()) {
    if (!client) return h5_error(GL_INVALID_OPERATION, "glDrawElements: client vertex arrays with indices in a buffer are not supported");
    GLuint max = 0;
    for (GLsizei i = 0; i < count; i++) {
      GLuint v = type == GL_UNSIGNED_BYTE ? ((const uint8_t *)indices)[i] : type == GL_UNSIGNED_SHORT ? ((const uint16_t *)indices)[i] : ((const uint32_t *)indices)[i];
      if (v > max) max = v;
    }
    client_arrays((GLsizei)max + 1);
  }
  if (!client || !indices) h5_data_cmd(op, nargs, args, NULL, 0);
  else h5_data_cmd(op, nargs, args, indices, (size_t)count * (size_t)type_bytes(type));
}

GL_APICALL void GL_APIENTRY glDrawElements(GLenum mode, GLsizei count, GLenum type, const void *indices) {
  int client = h5_current && !element_buffer(h5_current);
  draw_elements(H5_OP_glDrawElements, 4, (uint32_t[]){mode, (uint32_t)count, type, client ? 0u : (uint32_t)(uintptr_t)indices}, count, type, indices);
}

GL_APICALL void GL_APIENTRY glDrawElementsInstanced(GLenum mode, GLsizei count, GLenum type, const void *indices, GLsizei instancecount) {
  int client = h5_current && !element_buffer(h5_current);
  draw_elements(H5_OP_glDrawElementsInstanced, 5, (uint32_t[]){mode, (uint32_t)count, type, client ? 0u : (uint32_t)(uintptr_t)indices, (uint32_t)instancecount}, count, type, indices);
}

GL_APICALL void GL_APIENTRY glDrawRangeElements(GLenum mode, GLuint start, GLuint end, GLsizei count, GLenum type, const void *indices) {
  int client = h5_current && !element_buffer(h5_current);
  draw_elements(H5_OP_glDrawRangeElements, 6, (uint32_t[]){mode, start, end, (uint32_t)count, type, client ? 0u : (uint32_t)(uintptr_t)indices}, count, type, indices);
}

/* --- objects ---------------------------------------------------------------------------------------------- */

static void gen(int kind, GLsizei n, GLuint *names) {
  if (n < 0) return h5_error(GL_INVALID_VALUE, NULL);
  for (GLsizei i = 0; i < n; i++) names[i] = name_of(kind);
}

GL_APICALL void GL_APIENTRY glGenBuffers(GLsizei n, GLuint *buffers) { gen(N_BUFFER, n, buffers); }
GL_APICALL void GL_APIENTRY glGenTextures(GLsizei n, GLuint *textures) { gen(N_TEXTURE, n, textures); }
GL_APICALL void GL_APIENTRY glGenFramebuffers(GLsizei n, GLuint *framebuffers) { gen(N_FRAMEBUFFER, n, framebuffers); }
GL_APICALL void GL_APIENTRY glGenRenderbuffers(GLsizei n, GLuint *renderbuffers) { gen(N_RENDERBUFFER, n, renderbuffers); }
GL_APICALL void GL_APIENTRY glGenVertexArrays(GLsizei n, GLuint *arrays) { gen(N_VERTEX_ARRAY, n, arrays); }

static void delete(int op, GLsizei n, const GLuint *names) {
  if (n < 0) return h5_error(GL_INVALID_VALUE, NULL);
  if (n) h5_data_cmd(op, 0, NULL, names, (size_t)n * 4);
}

GL_APICALL void GL_APIENTRY glDeleteBuffers(GLsizei n, const GLuint *buffers) {
  struct h5_gl *gl = h5_current;
  for (GLsizei i = 0; gl && i < n; i++) {
    if (gl->array_buffer == buffers[i]) gl->array_buffer = 0;
    if (gl->element_buffer == buffers[i]) gl->element_buffer = 0;
    for (int t = 0; t < H5_TARGETS; t++)
      if (gl->bound[t] == buffers[i]) gl->bound[t] = 0;
    mapping(gl, buffers[i], 1);
  }
  delete(H5_OP_glDeleteBuffers, n, buffers);
}
GL_APICALL void GL_APIENTRY glDeleteTextures(GLsizei n, const GLuint *textures) { delete(H5_OP_glDeleteTextures, n, textures); }
GL_APICALL void GL_APIENTRY glDeleteFramebuffers(GLsizei n, const GLuint *framebuffers) { delete(H5_OP_glDeleteFramebuffers, n, framebuffers); }
GL_APICALL void GL_APIENTRY glDeleteRenderbuffers(GLsizei n, const GLuint *renderbuffers) { delete(H5_OP_glDeleteRenderbuffers, n, renderbuffers); }
GL_APICALL void GL_APIENTRY glDeleteVertexArrays(GLsizei n, const GLuint *arrays) {
  struct h5_gl *gl = h5_current;
  for (GLsizei i = 0; gl && i < n; i++) {
    if (gl->vao == arrays[i]) gl->vao = 0;
    /* What the library kept of it goes too (Dear ImGui makes and deletes one each frame). */
    for (struct h5_vao **p = &gl->vaos; *p; p = &(*p)->next) {
      if ((*p)->name != arrays[i]) continue;
      struct h5_vao *v = *p;
      *p = v->next;
      free(v);
      break;
    }
  }
  delete(H5_OP_glDeleteVertexArrays, n, arrays);
}

GL_APICALL GLuint GL_APIENTRY glCreateProgram(void) {
  GLuint p = name_of(N_PROGRAM);
  put(H5_OP_glCreateProgram, 1, (uint32_t[]){p});
  return p;
}

GL_APICALL GLuint GL_APIENTRY glCreateShader(GLenum type) {
  if (type != GL_VERTEX_SHADER && type != GL_FRAGMENT_SHADER) {
    h5_error(GL_INVALID_ENUM, NULL);
    return 0;
  }
  /* Programs and shaders share their names, as in GL. */
  GLuint s = name_of(N_PROGRAM);
  put(H5_OP_glCreateShader, 2, (uint32_t[]){s, type});
  return s;
}

static GLboolean is(int kind, GLuint name) { return name && ask(H5_OP_glIs, 2, (uint32_t[]){(uint32_t)kind, name}) ? GL_TRUE : GL_FALSE; }
GL_APICALL GLboolean GL_APIENTRY glIsBuffer(GLuint buffer) { return is(H5_IS_BUFFER, buffer); }
GL_APICALL GLboolean GL_APIENTRY glIsFramebuffer(GLuint framebuffer) { return is(H5_IS_FRAMEBUFFER, framebuffer); }
GL_APICALL GLboolean GL_APIENTRY glIsProgram(GLuint program) { return is(H5_IS_PROGRAM, program); }
GL_APICALL GLboolean GL_APIENTRY glIsRenderbuffer(GLuint renderbuffer) { return is(H5_IS_RENDERBUFFER, renderbuffer); }
GL_APICALL GLboolean GL_APIENTRY glIsShader(GLuint shader) { return is(H5_IS_SHADER, shader); }
GL_APICALL GLboolean GL_APIENTRY glIsTexture(GLuint texture) { return is(H5_IS_TEXTURE, texture); }
GL_APICALL GLboolean GL_APIENTRY glIsVertexArray(GLuint array) { return is(H5_IS_VERTEX_ARRAY, array); }

/* --- shaders and programs --------------------------------------------------------------------------------- */

GL_APICALL void GL_APIENTRY glShaderSource(GLuint shader, GLsizei count, const GLchar *const *string, const GLint *length) {
  if (count < 0) return h5_error(GL_INVALID_VALUE, NULL);
  size_t total = 0;
  for (GLsizei i = 0; i < count; i++) total += length && length[i] >= 0 ? (size_t)length[i] : strlen(string[i]);
  char *text = malloc(total + 1);
  if (!text) return h5_error(GL_OUT_OF_MEMORY, NULL);
  size_t at = 0;
  for (GLsizei i = 0; i < count; i++) {
    size_t n = length && length[i] >= 0 ? (size_t)length[i] : strlen(string[i]);
    memcpy(text + at, string[i], n);
    at += n;
  }
  h5_data_cmd(H5_OP_glShaderSource, 1, (uint32_t[]){shader}, text, total);
  free(text);
}

GL_APICALL void GL_APIENTRY glShaderBinary(GLsizei count, const GLuint *shaders, GLenum binaryFormat, const void *binary, GLsizei length) {
  (void)count, (void)shaders, (void)binaryFormat, (void)binary, (void)length;
  h5_error(GL_INVALID_ENUM, "glShaderBinary: there are no shader binary formats (GL_NUM_SHADER_BINARY_FORMATS is 0)");
}

GL_APICALL void GL_APIENTRY glReleaseShaderCompiler(void) {}

/* A command that answers, with a string (a name) as its data: its first RESULT word, or `none`. */
static GLint named(int op, uint32_t object, const GLchar *name, GLint none) {
  if (!name) {
    h5_error(GL_INVALID_VALUE, NULL);
    return none;
  }
  const uint32_t *r = ask_data(op, 1, (uint32_t[]){object}, name, strlen(name) + 1);
  return r ? (GLint)r[0] : none;
}

GL_APICALL void GL_APIENTRY glBindAttribLocation(GLuint program, GLuint index, const GLchar *name) {
  if (!name) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glBindAttribLocation, 2, (uint32_t[]){program, index}, name, strlen(name) + 1);
}

GL_APICALL GLint GL_APIENTRY glGetAttribLocation(GLuint program, const GLchar *name) { return named(H5_OP_glGetAttribLocation, program, name, -1); }
GL_APICALL GLint GL_APIENTRY glGetUniformLocation(GLuint program, const GLchar *name) { return named(H5_OP_glGetUniformLocation, program, name, -1); }
GL_APICALL GLuint GL_APIENTRY glGetUniformBlockIndex(GLuint program, const GLchar *name) { return (GLuint)named(H5_OP_glGetUniformBlockIndex, program, name, -1); }

GL_APICALL void GL_APIENTRY glGetProgramiv(GLuint program, GLenum pname, GLint *params) {
  if (bad_ptr(params)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetProgramiv, 3, (uint32_t[]){program, pname, (uint32_t)(uintptr_t)params});
}
GL_APICALL void GL_APIENTRY glGetShaderiv(GLuint shader, GLenum pname, GLint *params) {
  if (bad_ptr(params)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetShaderiv, 3, (uint32_t[]){shader, pname, (uint32_t)(uintptr_t)params});
}

static void text(int op, GLuint object, GLsizei bufSize, GLsizei *length, GLchar *out) {
  if (bufSize < 0 || bad_ptr(length) || bad_ptr(out)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(op, 4, (uint32_t[]){object, (uint32_t)bufSize, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)out});
}
GL_APICALL void GL_APIENTRY glGetProgramInfoLog(GLuint program, GLsizei bufSize, GLsizei *length, GLchar *infoLog) { text(H5_OP_glGetProgramInfoLog, program, bufSize, length, infoLog); }
GL_APICALL void GL_APIENTRY glGetShaderInfoLog(GLuint shader, GLsizei bufSize, GLsizei *length, GLchar *infoLog) { text(H5_OP_glGetShaderInfoLog, shader, bufSize, length, infoLog); }
GL_APICALL void GL_APIENTRY glGetShaderSource(GLuint shader, GLsizei bufSize, GLsizei *length, GLchar *source) { text(H5_OP_glGetShaderSource, shader, bufSize, length, source); }

static void active(int op, GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) {
  if (bufSize < 0 || bad_ptr(length) || bad_ptr(size) || bad_ptr(type) || bad_ptr(name)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(op, 7, (uint32_t[]){program, index, (uint32_t)bufSize, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)size, (uint32_t)(uintptr_t)type, (uint32_t)(uintptr_t)name});
}
GL_APICALL void GL_APIENTRY glGetActiveAttrib(GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) { active(H5_OP_glGetActiveAttrib, program, index, bufSize, length, size, type, name); }
GL_APICALL void GL_APIENTRY glGetActiveUniform(GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) { active(H5_OP_glGetActiveUniform, program, index, bufSize, length, size, type, name); }

GL_APICALL void GL_APIENTRY glGetAttachedShaders(GLuint program, GLsizei maxCount, GLsizei *count, GLuint *shaders) {
  if (maxCount < 0 || bad_ptr(count) || bad_ptr(shaders)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetAttachedShaders, 4, (uint32_t[]){program, (uint32_t)maxCount, (uint32_t)(uintptr_t)count, (uint32_t)(uintptr_t)shaders});
}

GL_APICALL void GL_APIENTRY glGetShaderPrecisionFormat(GLenum shadertype, GLenum precisiontype, GLint *range, GLint *precision) {
  if (bad_ptr(range) || bad_ptr(precision)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetShaderPrecisionFormat, 4, (uint32_t[]){shadertype, precisiontype, (uint32_t)(uintptr_t)range, (uint32_t)(uintptr_t)precision});
}

/* --- uniforms and attributes ------------------------------------------------------------------------------ */

/* glUniform*v: `kind` is the place of its suffix in UNIFORM_KINDS (src/gpu/commands.ts); `per` values an element. */
static void uniformv(int kind, GLint location, GLsizei count, GLboolean transpose, const void *value, int per) {
  if (count < 0) return h5_error(GL_INVALID_VALUE, NULL);
  if (location == -1 || !count) return;
  h5_data_cmd(H5_OP_glUniformv, 4, (uint32_t[]){(uint32_t)kind, (uint32_t)location, (uint32_t)count, transpose ? 1u : 0u}, value, (size_t)count * (size_t)per * 4);
}
GL_APICALL void GL_APIENTRY glUniform1fv(GLint location, GLsizei count, const GLfloat *value) { uniformv(0, location, count, 0, value, 1); }
GL_APICALL void GL_APIENTRY glUniform2fv(GLint location, GLsizei count, const GLfloat *value) { uniformv(1, location, count, 0, value, 2); }
GL_APICALL void GL_APIENTRY glUniform3fv(GLint location, GLsizei count, const GLfloat *value) { uniformv(2, location, count, 0, value, 3); }
GL_APICALL void GL_APIENTRY glUniform4fv(GLint location, GLsizei count, const GLfloat *value) { uniformv(3, location, count, 0, value, 4); }
GL_APICALL void GL_APIENTRY glUniform1iv(GLint location, GLsizei count, const GLint *value) { uniformv(4, location, count, 0, value, 1); }
GL_APICALL void GL_APIENTRY glUniform2iv(GLint location, GLsizei count, const GLint *value) { uniformv(5, location, count, 0, value, 2); }
GL_APICALL void GL_APIENTRY glUniform3iv(GLint location, GLsizei count, const GLint *value) { uniformv(6, location, count, 0, value, 3); }
GL_APICALL void GL_APIENTRY glUniform4iv(GLint location, GLsizei count, const GLint *value) { uniformv(7, location, count, 0, value, 4); }
GL_APICALL void GL_APIENTRY glUniformMatrix2fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(8, location, count, transpose, value, 4); }
GL_APICALL void GL_APIENTRY glUniformMatrix3fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(9, location, count, transpose, value, 9); }
GL_APICALL void GL_APIENTRY glUniformMatrix4fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(10, location, count, transpose, value, 16); }
GL_APICALL void GL_APIENTRY glUniform1uiv(GLint location, GLsizei count, const GLuint *value) { uniformv(11, location, count, 0, value, 1); }
GL_APICALL void GL_APIENTRY glUniform2uiv(GLint location, GLsizei count, const GLuint *value) { uniformv(12, location, count, 0, value, 2); }
GL_APICALL void GL_APIENTRY glUniform3uiv(GLint location, GLsizei count, const GLuint *value) { uniformv(13, location, count, 0, value, 3); }
GL_APICALL void GL_APIENTRY glUniform4uiv(GLint location, GLsizei count, const GLuint *value) { uniformv(14, location, count, 0, value, 4); }

GL_APICALL void GL_APIENTRY glVertexAttrib4f(GLuint index, GLfloat x, GLfloat y, GLfloat z, GLfloat w) {
  put(H5_OP_glVertexAttrib4f, 5, (uint32_t[]){index, h5_float(x), h5_float(y), h5_float(z), h5_float(w)});
}
GL_APICALL void GL_APIENTRY glVertexAttrib1f(GLuint index, GLfloat x) { glVertexAttrib4f(index, x, 0, 0, 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib2f(GLuint index, GLfloat x, GLfloat y) { glVertexAttrib4f(index, x, y, 0, 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib3f(GLuint index, GLfloat x, GLfloat y, GLfloat z) { glVertexAttrib4f(index, x, y, z, 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib1fv(GLuint index, const GLfloat *v) { glVertexAttrib4f(index, v[0], 0, 0, 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib2fv(GLuint index, const GLfloat *v) { glVertexAttrib4f(index, v[0], v[1], 0, 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib3fv(GLuint index, const GLfloat *v) { glVertexAttrib4f(index, v[0], v[1], v[2], 1); }
GL_APICALL void GL_APIENTRY glVertexAttrib4fv(GLuint index, const GLfloat *v) { glVertexAttrib4f(index, v[0], v[1], v[2], v[3]); }

/* --- buffers and textures --------------------------------------------------------------------------------- */

GL_APICALL void GL_APIENTRY glBufferData(GLenum target, GLsizeiptr size, const void *data, GLenum usage) {
  if (size < 0 || bad_off((uintptr_t)size) || bad_ptr(data)) return h5_error(GL_INVALID_VALUE, NULL);
  /* A new data store: a mapping of the old one goes (GL unmaps it). */
  mapping(h5_current, bound_buffer(target), 1);
  h5_data_cmd(H5_OP_glBufferData, 3, (uint32_t[]){target, (uint32_t)size, usage}, data, data ? (size_t)size : 0);
}

GL_APICALL void GL_APIENTRY glBufferSubData(GLenum target, GLintptr offset, GLsizeiptr size, const void *data) {
  if (size < 0 || offset < 0 || bad_off((uintptr_t)offset) || bad_off((uintptr_t)size) || bad_ptr(data)) return h5_error(GL_INVALID_VALUE, NULL);
  if (!size || !data) return;
  h5_data_cmd(H5_OP_glBufferSubData, 2, (uint32_t[]){target, (uint32_t)offset}, data, (size_t)size);
}

/* A texture's pixels: from the bound pixel unpack buffer, at the offset `pixels` is (GL ES 3.0), else `bytes` of
 * the process's memory (none for NULL). */
static void pixels_cmd(int op, int nargs, const uint32_t *args, const void *pixels, size_t bytes) {
  if (bound_buffer(GL_PIXEL_UNPACK_BUFFER)) {
    if (bad_off((uintptr_t)pixels) || bad_len(bytes)) return h5_error(GL_INVALID_VALUE, NULL);
    h5_offset_cmd(op, nargs, args, (uintptr_t)pixels, bytes);
  } else {
    if (bad_ptr(pixels) || bad_len(bytes)) return h5_error(GL_INVALID_VALUE, NULL);
    h5_data_cmd(op, nargs, args, bytes ? pixels : NULL, bytes);
  }
}

GL_APICALL void GL_APIENTRY glTexImage2D(GLenum target, GLint level, GLint internalformat, GLsizei width, GLsizei height, GLint border, GLenum format, GLenum type, const void *pixels) {
  size_t n = pixels && h5_current ? image_bytes(h5_current->unpack, width, height, format, type) : 0;
  pixels_cmd(H5_OP_glTexImage2D, 8, (uint32_t[]){target, (uint32_t)level, (uint32_t)internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)border, format, type}, pixels, n);
}

GL_APICALL void GL_APIENTRY glTexSubImage2D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLsizei width, GLsizei height, GLenum format, GLenum type, const void *pixels) {
  int pbo = bound_buffer(GL_PIXEL_UNPACK_BUFFER) != 0;
  if (!pixels && !pbo) return h5_error(GL_INVALID_VALUE, "glTexSubImage2D without pixels");
  size_t n = h5_current ? image_bytes(h5_current->unpack, width, height, format, type) : 0;
  if (!n) return;
  pixels_cmd(H5_OP_glTexSubImage2D, 8, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)width, (uint32_t)height, format, type}, pixels, n);
}

GL_APICALL void GL_APIENTRY glCompressedTexImage2D(GLenum target, GLint level, GLenum internalformat, GLsizei width, GLsizei height, GLint border, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || (!data && !bound_buffer(GL_PIXEL_UNPACK_BUFFER))) return h5_error(GL_INVALID_VALUE, NULL);
  pixels_cmd(H5_OP_glCompressedTexImage2D, 6, (uint32_t[]){target, (uint32_t)level, internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)border}, data, (size_t)imageSize);
}

GL_APICALL void GL_APIENTRY glCompressedTexSubImage2D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLsizei width, GLsizei height, GLenum format, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || (!data && !bound_buffer(GL_PIXEL_UNPACK_BUFFER))) return h5_error(GL_INVALID_VALUE, NULL);
  pixels_cmd(H5_OP_glCompressedTexSubImage2D, 7, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)width, (uint32_t)height, format}, data, (size_t)imageSize);
}

GL_APICALL void GL_APIENTRY glTexParameterfv(GLenum target, GLenum pname, const GLfloat *params) { glTexParameterf(target, pname, params[0]); }
GL_APICALL void GL_APIENTRY glTexParameteriv(GLenum target, GLenum pname, const GLint *params) { glTexParameteri(target, pname, params[0]); }

GL_APICALL void GL_APIENTRY glReadPixels(GLint x, GLint y, GLsizei width, GLsizei height, GLenum format, GLenum type, void *pixels) {
  /* Into the bound pixel pack buffer, at the offset `pixels` is (GL ES 3.0). */
  if (bound_buffer(GL_PIXEL_PACK_BUFFER)) {
    if (bad_off((uintptr_t)pixels)) return h5_error(GL_INVALID_VALUE, NULL);
    return put(H5_OP_h5ReadPixelsToBuffer, 7, (uint32_t[]){(uint32_t)x, (uint32_t)y, (uint32_t)width, (uint32_t)height, format, type, (uint32_t)(uintptr_t)pixels});
  }
  size_t n = h5_current ? image_bytes(h5_current->pack, width, height, format, type) : 0;
  if (!n) return;
  if (bad_ptr(pixels) || bad_len(n)) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glReadPixels, 8, (uint32_t[]){(uint32_t)x, (uint32_t)y, (uint32_t)width, (uint32_t)height, format, type, (uint32_t)(uintptr_t)pixels, (uint32_t)n});
}

/* --- ES 3.0 that the library has --------------------------------------------------------------------------- */

GL_APICALL void GL_APIENTRY glDrawBuffers(GLsizei n, const GLenum *bufs) {
  if (n < 0) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glDrawBuffers, 0, NULL, bufs, (size_t)n * 4);
}

GL_APICALL void GL_APIENTRY glInvalidateFramebuffer(GLenum target, GLsizei numAttachments, const GLenum *attachments) {
  if (numAttachments < 0) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glInvalidateFramebuffer, 1, (uint32_t[]){target}, attachments, (size_t)numAttachments * 4);
}

static void clear_buffer(int op, GLenum buffer, GLint drawbuffer, const void *value) {
  /* Colour takes four values, depth and stencil one. */
  size_t n = buffer == GL_COLOR ? 4 : 1;
  h5_data_cmd(op, 2, (uint32_t[]){buffer, (uint32_t)drawbuffer}, value, n * 4);
}
GL_APICALL void GL_APIENTRY glClearBufferfv(GLenum buffer, GLint drawbuffer, const GLfloat *value) { clear_buffer(H5_OP_glClearBufferfv, buffer, drawbuffer, value); }
GL_APICALL void GL_APIENTRY glClearBufferiv(GLenum buffer, GLint drawbuffer, const GLint *value) { clear_buffer(H5_OP_glClearBufferiv, buffer, drawbuffer, value); }
GL_APICALL void GL_APIENTRY glClearBufferuiv(GLenum buffer, GLint drawbuffer, const GLuint *value) { clear_buffer(H5_OP_glClearBufferuiv, buffer, drawbuffer, value); }

/* An indexed binding binds the generic one too (GL ES 3.0 2.10.1.1). */
static void bind_indexed(GLenum target, GLuint buffer) {
  GLuint *b = (target == GL_UNIFORM_BUFFER || target == GL_TRANSFORM_FEEDBACK_BUFFER) && h5_current ? binding(h5_current, target) : NULL;
  if (b) *b = buffer;
}
GL_APICALL void GL_APIENTRY glBindBufferBase(GLenum target, GLuint index, GLuint buffer) {
  bind_indexed(target, buffer);
  put(H5_OP_glBindBufferBase, 3, (uint32_t[]){target, index, buffer});
}
GL_APICALL void GL_APIENTRY glBindBufferRange(GLenum target, GLuint index, GLuint buffer, GLintptr offset, GLsizeiptr size) {
  if ((offset > 0 && bad_off((uintptr_t)offset)) || (size > 0 && bad_off((uintptr_t)size))) return h5_error(GL_INVALID_VALUE, NULL);
  bind_indexed(target, buffer);
  put(H5_OP_glBindBufferRange, 5, (uint32_t[]){target, index, buffer, (uint32_t)offset, (uint32_t)size});
}

/* GL_OES_vertex_array_object, which the extensions name (WebGL 2 has them). */
GL_APICALL void GL_APIENTRY glBindVertexArrayOES(GLuint array) { glBindVertexArray(array); }
GL_APICALL void GL_APIENTRY glDeleteVertexArraysOES(GLsizei n, const GLuint *arrays) { glDeleteVertexArrays(n, arrays); }
GL_APICALL void GL_APIENTRY glGenVertexArraysOES(GLsizei n, GLuint *arrays) { glGenVertexArrays(n, arrays); }
GL_APICALL GLboolean GL_APIENTRY glIsVertexArrayOES(GLuint array) { return glIsVertexArray(array); }

/* --- the rest of ES 3.0 ------------------------------------------------------------------------------------ */

/* Samplers. */
GL_APICALL void GL_APIENTRY glGenSamplers(GLsizei count, GLuint *samplers) { gen(N_SAMPLER, count, samplers); }
GL_APICALL void GL_APIENTRY glDeleteSamplers(GLsizei count, const GLuint *samplers) { delete(H5_OP_glDeleteSamplers, count, samplers); }
GL_APICALL GLboolean GL_APIENTRY glIsSampler(GLuint sampler) { return is(H5_IS_SAMPLER, sampler); }
/* A sampler's parameters are single values in ES 3.0 (a border colour is 3.2's). */
GL_APICALL void GL_APIENTRY glSamplerParameteriv(GLuint sampler, GLenum pname, const GLint *param) { glSamplerParameteri(sampler, pname, param[0]); }
GL_APICALL void GL_APIENTRY glSamplerParameterfv(GLuint sampler, GLenum pname, const GLfloat *param) { glSamplerParameterf(sampler, pname, param[0]); }
GL_APICALL void GL_APIENTRY glGetSamplerParameteriv(GLuint sampler, GLenum pname, GLint *params) { ask(H5_OP_glGetSamplerParameter, 4, (uint32_t[]){sampler, pname, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetSamplerParameterfv(GLuint sampler, GLenum pname, GLfloat *params) { ask(H5_OP_glGetSamplerParameter, 4, (uint32_t[]){sampler, pname, H5_GET_FLOAT, (uint32_t)(uintptr_t)params}); }

/* Queries: GL_QUERY_RESULT waits until WebGL has it (the worker lets the browser have turns meanwhile). */
GL_APICALL void GL_APIENTRY glGenQueries(GLsizei n, GLuint *ids) { gen(N_QUERY, n, ids); }
GL_APICALL void GL_APIENTRY glDeleteQueries(GLsizei n, const GLuint *ids) { delete(H5_OP_glDeleteQueries, n, ids); }
GL_APICALL GLboolean GL_APIENTRY glIsQuery(GLuint id) { return is(H5_IS_QUERY, id); }
GL_APICALL void GL_APIENTRY glGetQueryiv(GLenum target, GLenum pname, GLint *params) { ask(H5_OP_glGetQueryiv, 3, (uint32_t[]){target, pname, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetQueryObjectuiv(GLuint id, GLenum pname, GLuint *params) { ask(H5_OP_glGetQueryObjectuiv, 3, (uint32_t[]){id, pname, (uint32_t)(uintptr_t)params}); }

/* Syncs: a GLsync is a name of the library's. */
static uint32_t sync_name(GLsync sync) { return bad_ptr(sync) ? UINT32_MAX : (uint32_t)(uintptr_t)sync; }

GL_APICALL GLsync GL_APIENTRY glFenceSync(GLenum condition, GLbitfield flags) {
  if (condition != GL_SYNC_GPU_COMMANDS_COMPLETE) return h5_error(GL_INVALID_ENUM, NULL), (GLsync)0;
  if (flags) return h5_error(GL_INVALID_VALUE, NULL), (GLsync)0;
  GLuint s = name_of(N_SYNC);
  put(H5_OP_glFenceSync, 3, (uint32_t[]){s, condition, flags});
  return (GLsync)(uintptr_t)s;
}
GL_APICALL void GL_APIENTRY glDeleteSync(GLsync sync) {
  if (sync) put(H5_OP_glDeleteSync, 1, (uint32_t[]){sync_name(sync)});
}
GL_APICALL GLboolean GL_APIENTRY glIsSync(GLsync sync) { return is(H5_IS_SYNC, sync_name(sync)); }
GL_APICALL void GL_APIENTRY glWaitSync(GLsync sync, GLbitfield flags, GLuint64 timeout) {
  if (flags || timeout != GL_TIMEOUT_IGNORED) return h5_error(GL_INVALID_VALUE, NULL);
  put(H5_OP_glWaitSync, 2, (uint32_t[]){sync_name(sync), flags});
}
GL_APICALL GLenum GL_APIENTRY glClientWaitSync(GLsync sync, GLbitfield flags, GLuint64 timeout) {
  const uint32_t *r = NULL;
  uint32_t *w = h5_begin(H5_OP_glClientWaitSync, 4, 0);
  if (w) {
    w[0] = sync_name(sync), w[1] = flags, w[2] = (uint32_t)timeout, w[3] = (uint32_t)(timeout >> 32);
    h5_end();
    r = h5_wait();
  }
  return r ? (GLenum)r[0] : GL_WAIT_FAILED;
}
GL_APICALL void GL_APIENTRY glGetSynciv(GLsync sync, GLenum pname, GLsizei count, GLsizei *length, GLint *values) {
  if (count < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetSynciv, 5, (uint32_t[]){sync_name(sync), pname, (uint32_t)count, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)values});
}

/* Buffers mapped: a copy in the process's memory. It starts as the buffer's bytes (read from the worker) unless it
 * is to be written all over (GL_MAP_INVALIDATE_*); what is written goes back by glBufferSubData, at
 * glFlushMappedBufferRange (GL_MAP_FLUSH_EXPLICIT_BIT) or glUnmapBuffer. Never unsynchronized: a copy is always
 * consistent. */
GL_APICALL void *GL_APIENTRY glMapBufferRange(GLenum target, GLintptr offset, GLsizeiptr length, GLbitfield access) {
  struct h5_gl *gl = h5_current;
  GLuint buffer = bound_buffer(target);
  GLbitfield known = GL_MAP_READ_BIT | GL_MAP_WRITE_BIT | GL_MAP_INVALIDATE_RANGE_BIT | GL_MAP_INVALIDATE_BUFFER_BIT | GL_MAP_FLUSH_EXPLICIT_BIT | GL_MAP_UNSYNCHRONIZED_BIT;
  if (!gl) return NULL;
  if (!binding(gl, target)) return h5_error(GL_INVALID_ENUM, NULL), NULL;
  if (offset < 0 || length < 0 || bad_off((uintptr_t)offset) || bad_off((uintptr_t)length) || (access & ~known)) return h5_error(GL_INVALID_VALUE, NULL), NULL;
  int read = (access & GL_MAP_READ_BIT) != 0, write = (access & GL_MAP_WRITE_BIT) != 0;
  if (!buffer || mapping(gl, buffer, 0) || length == 0 || (!read && !write) ||
      (read && (access & (GL_MAP_INVALIDATE_RANGE_BIT | GL_MAP_INVALIDATE_BUFFER_BIT | GL_MAP_UNSYNCHRONIZED_BIT))) ||
      ((access & GL_MAP_FLUSH_EXPLICIT_BIT) && !write))
    return h5_error(GL_INVALID_OPERATION, NULL), NULL;
  struct h5_map *m = calloc(1, sizeof *m);
  void *ptr = malloc((size_t)length);
  if (!m || !ptr || bad_ptr(ptr)) {
    free(m), free(ptr);
    return h5_error(GL_OUT_OF_MEMORY, NULL), NULL;
  }
  /* The buffer's bytes, where they are read or written only in part; the worker checks the range is the buffer's. */
  if (read || !(access & (GL_MAP_INVALIDATE_RANGE_BIT | GL_MAP_INVALIDATE_BUFFER_BIT))) {
    const uint32_t *r = NULL;
    uint32_t *w = h5_begin(H5_OP_h5GetBufferSubData, 4, 0);
    if (w) {
      w[0] = target, w[1] = (uint32_t)offset, w[2] = (uint32_t)(uintptr_t)ptr, w[3] = (uint32_t)length;
      h5_end();
      r = h5_wait();
    }
    if (!r || !r[0]) {
      free(m), free(ptr);
      return NULL;
    }
  }
  *m = (struct h5_map){buffer, ptr, offset, length, access, gl->maps};
  gl->maps = m;
  return ptr;
}

GL_APICALL void GL_APIENTRY glFlushMappedBufferRange(GLenum target, GLintptr offset, GLsizeiptr length) {
  struct h5_map *m = mapping(h5_current, bound_buffer(target), 0);
  if (!m || !(m->access & GL_MAP_FLUSH_EXPLICIT_BIT)) return h5_error(GL_INVALID_OPERATION, NULL);
  if (offset < 0 || length < 0 || offset > m->length || length > m->length - offset) return h5_error(GL_INVALID_VALUE, NULL);
  if (length) glBufferSubData(target, m->offset + offset, length, (char *)m->ptr + offset);
}

GL_APICALL GLboolean GL_APIENTRY glUnmapBuffer(GLenum target) {
  struct h5_gl *gl = h5_current;
  GLuint buffer = bound_buffer(target);
  struct h5_map *m = mapping(gl, buffer, 0);
  if (!m) return h5_error(gl && !binding(gl, target) ? GL_INVALID_ENUM : GL_INVALID_OPERATION, NULL), GL_FALSE;
  if ((m->access & GL_MAP_WRITE_BIT) && !(m->access & GL_MAP_FLUSH_EXPLICIT_BIT)) glBufferSubData(target, m->offset, m->length, m->ptr);
  mapping(gl, buffer, 1);
  return GL_TRUE;
}

GL_APICALL void GL_APIENTRY glGetBufferPointerv(GLenum target, GLenum pname, void **params) {
  if (pname != GL_BUFFER_MAP_POINTER) return h5_error(GL_INVALID_ENUM, NULL);
  struct h5_map *m = mapping(h5_current, bound_buffer(target), 0);
  *params = m ? m->ptr : NULL;
}

/* A buffer's parameter: those of its mapping are the library's; the rest the worker's (WebGL's sizes are 32-bit). */
static int buffer_parameter(GLenum target, GLenum pname, GLint64 *value) {
  struct h5_map *m = mapping(h5_current, bound_buffer(target), 0);
  switch (pname) {
  case GL_BUFFER_MAPPED: *value = m != NULL; return 1;
  case GL_BUFFER_ACCESS_FLAGS: *value = m ? (GLint64)m->access : 0; return 1;
  case GL_BUFFER_MAP_LENGTH: *value = m ? m->length : 0; return 1;
  case GL_BUFFER_MAP_OFFSET: *value = m ? m->offset : 0; return 1;
  }
  return 0;
}

/* 3D and array textures. */
GL_APICALL void GL_APIENTRY glTexImage3D(GLenum target, GLint level, GLint internalformat, GLsizei width, GLsizei height, GLsizei depth, GLint border, GLenum format, GLenum type, const void *pixels) {
  size_t n = pixels && h5_current ? image_bytes3d(h5_current->unpack, width, height, depth, format, type) : 0;
  pixels_cmd(H5_OP_glTexImage3D, 9, (uint32_t[]){target, (uint32_t)level, (uint32_t)internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)depth, (uint32_t)border, format, type}, pixels, n);
}
GL_APICALL void GL_APIENTRY glTexSubImage3D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLint zoffset, GLsizei width, GLsizei height, GLsizei depth, GLenum format, GLenum type, const void *pixels) {
  if (!pixels && !bound_buffer(GL_PIXEL_UNPACK_BUFFER)) return h5_error(GL_INVALID_VALUE, "glTexSubImage3D without pixels");
  size_t n = h5_current ? image_bytes3d(h5_current->unpack, width, height, depth, format, type) : 0;
  if (!n) return;
  pixels_cmd(H5_OP_glTexSubImage3D, 10, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)zoffset, (uint32_t)width, (uint32_t)height, (uint32_t)depth, format, type}, pixels, n);
}
GL_APICALL void GL_APIENTRY glCompressedTexImage3D(GLenum target, GLint level, GLenum internalformat, GLsizei width, GLsizei height, GLsizei depth, GLint border, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || (!data && !bound_buffer(GL_PIXEL_UNPACK_BUFFER))) return h5_error(GL_INVALID_VALUE, NULL);
  pixels_cmd(H5_OP_glCompressedTexImage3D, 7, (uint32_t[]){target, (uint32_t)level, internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)depth, (uint32_t)border}, data, (size_t)imageSize);
}
GL_APICALL void GL_APIENTRY glCompressedTexSubImage3D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLint zoffset, GLsizei width, GLsizei height, GLsizei depth, GLenum format, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || (!data && !bound_buffer(GL_PIXEL_UNPACK_BUFFER))) return h5_error(GL_INVALID_VALUE, NULL);
  pixels_cmd(H5_OP_glCompressedTexSubImage3D, 9, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)zoffset, (uint32_t)width, (uint32_t)height, (uint32_t)depth, format}, data, (size_t)imageSize);
}

/* Transform feedback. */
GL_APICALL void GL_APIENTRY glGenTransformFeedbacks(GLsizei n, GLuint *ids) { gen(N_TRANSFORM_FEEDBACK, n, ids); }
GL_APICALL void GL_APIENTRY glDeleteTransformFeedbacks(GLsizei n, const GLuint *ids) { delete(H5_OP_glDeleteTransformFeedbacks, n, ids); }
GL_APICALL GLboolean GL_APIENTRY glIsTransformFeedback(GLuint id) { return is(H5_IS_TRANSFORM_FEEDBACK, id); }
GL_APICALL void GL_APIENTRY glEndTransformFeedback(void) { put(H5_OP_glEndTransformFeedback, 0, NULL); }
GL_APICALL void GL_APIENTRY glPauseTransformFeedback(void) { put(H5_OP_glPauseTransformFeedback, 0, NULL); }
GL_APICALL void GL_APIENTRY glResumeTransformFeedback(void) { put(H5_OP_glResumeTransformFeedback, 0, NULL); }

/* Names, each NUL-ended, one after another (malloc'd; NULL for none, or no memory). */
static char *joined(GLsizei count, const GLchar *const *names, size_t *total) {
  *total = 0;
  for (GLsizei i = 0; i < count; i++) *total += strlen(names[i]) + 1;
  char *all = malloc(*total ? *total : 1), *at = all;
  for (GLsizei i = 0; all && i < count; i++) at = stpcpy(at, names[i]) + 1;
  return all;
}

GL_APICALL void GL_APIENTRY glTransformFeedbackVaryings(GLuint program, GLsizei count, const GLchar *const *varyings, GLenum bufferMode) {
  if (count < 0) return h5_error(GL_INVALID_VALUE, NULL);
  size_t total;
  char *all = joined(count, varyings, &total);
  if (!all) return h5_error(GL_OUT_OF_MEMORY, NULL);
  h5_data_cmd(H5_OP_glTransformFeedbackVaryings, 2, (uint32_t[]){program, bufferMode}, all, total);
  free(all);
}
GL_APICALL void GL_APIENTRY glGetTransformFeedbackVarying(GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLsizei *size, GLenum *type, GLchar *name) {
  active(H5_OP_glGetTransformFeedbackVarying, program, index, bufSize, length, size, type, name);
}

/* A program's uniforms and blocks. */
GL_APICALL void GL_APIENTRY glUniformMatrix2x3fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(15, location, count, transpose, value, 6); }
GL_APICALL void GL_APIENTRY glUniformMatrix3x2fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(16, location, count, transpose, value, 6); }
GL_APICALL void GL_APIENTRY glUniformMatrix2x4fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(17, location, count, transpose, value, 8); }
GL_APICALL void GL_APIENTRY glUniformMatrix4x2fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(18, location, count, transpose, value, 8); }
GL_APICALL void GL_APIENTRY glUniformMatrix3x4fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(19, location, count, transpose, value, 12); }
GL_APICALL void GL_APIENTRY glUniformMatrix4x3fv(GLint location, GLsizei count, GLboolean transpose, const GLfloat *value) { uniformv(20, location, count, transpose, value, 12); }
GL_APICALL void GL_APIENTRY glGetUniformuiv(GLuint program, GLint location, GLuint *params) { ask(H5_OP_glGetUniform, 4, (uint32_t[]){program, (uint32_t)location, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }

GL_APICALL void GL_APIENTRY glGetUniformIndices(GLuint program, GLsizei uniformCount, const GLchar *const *uniformNames, GLuint *uniformIndices) {
  if (uniformCount < 0) return h5_error(GL_INVALID_VALUE, NULL);
  if (!uniformCount) return;
  size_t total;
  char *all = joined(uniformCount, uniformNames, &total);
  if (!all) return h5_error(GL_OUT_OF_MEMORY, NULL);
  ask_data(H5_OP_glGetUniformIndices, 2, (uint32_t[]){program, (uint32_t)(uintptr_t)uniformIndices}, all, total);
  free(all);
}
GL_APICALL void GL_APIENTRY glGetActiveUniformsiv(GLuint program, GLsizei uniformCount, const GLuint *uniformIndices, GLenum pname, GLint *params) {
  if (uniformCount < 0) return h5_error(GL_INVALID_VALUE, NULL);
  if (!uniformCount) return;
  ask_data(H5_OP_glGetActiveUniformsiv, 3, (uint32_t[]){program, pname, (uint32_t)(uintptr_t)params}, uniformIndices, (size_t)uniformCount * 4);
}
GL_APICALL void GL_APIENTRY glGetActiveUniformBlockiv(GLuint program, GLuint uniformBlockIndex, GLenum pname, GLint *params) {
  ask(H5_OP_glGetActiveUniformBlockiv, 4, (uint32_t[]){program, uniformBlockIndex, pname, (uint32_t)(uintptr_t)params});
}
GL_APICALL void GL_APIENTRY glGetActiveUniformBlockName(GLuint program, GLuint uniformBlockIndex, GLsizei bufSize, GLsizei *length, GLchar *uniformBlockName) {
  if (bufSize < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetActiveUniformBlockName, 5, (uint32_t[]){program, uniformBlockIndex, (uint32_t)bufSize, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)uniformBlockName});
}
GL_APICALL GLint GL_APIENTRY glGetFragDataLocation(GLuint program, const GLchar *name) { return named(H5_OP_glGetFragDataLocation, program, name, -1); }

/* Program binaries: WebGL has none, so there are no formats (GL_NUM_PROGRAM_BINARY_FORMATS is 0). */
GL_APICALL void GL_APIENTRY glGetProgramBinary(GLuint program, GLsizei bufSize, GLsizei *length, GLenum *binaryFormat, void *binary) {
  (void)program, (void)bufSize, (void)binaryFormat, (void)binary;
  if (length) *length = 0;
  h5_error(GL_INVALID_OPERATION, "glGetProgramBinary: there are no program binary formats (GL_NUM_PROGRAM_BINARY_FORMATS is 0)");
}
GL_APICALL void GL_APIENTRY glProgramBinary(GLuint program, GLenum binaryFormat, const void *binary, GLsizei length) {
  (void)program, (void)binaryFormat, (void)binary, (void)length;
  h5_error(GL_INVALID_ENUM, "glProgramBinary: there are no program binary formats (GL_NUM_PROGRAM_BINARY_FORMATS is 0)");
}

/* Integer attributes. */
GL_APICALL void GL_APIENTRY glVertexAttribI4iv(GLuint index, const GLint *v) { glVertexAttribI4i(index, v[0], v[1], v[2], v[3]); }
GL_APICALL void GL_APIENTRY glVertexAttribI4uiv(GLuint index, const GLuint *v) { glVertexAttribI4ui(index, v[0], v[1], v[2], v[3]); }
GL_APICALL void GL_APIENTRY glGetVertexAttribIiv(GLuint index, GLenum pname, GLint *params) { ask(H5_OP_glGetVertexAttrib, 4, (uint32_t[]){index, pname, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetVertexAttribIuiv(GLuint index, GLenum pname, GLuint *params) { ask(H5_OP_glGetVertexAttrib, 4, (uint32_t[]){index, pname, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }

/* Indexed and 64-bit queries, internal formats. */
GL_APICALL void GL_APIENTRY glGetIntegeri_v(GLenum target, GLuint index, GLint *data) { ask(H5_OP_glGetIndexed, 4, (uint32_t[]){target, index, H5_GET_INTEGER, (uint32_t)(uintptr_t)data}); }
GL_APICALL void GL_APIENTRY glGetInteger64i_v(GLenum target, GLuint index, GLint64 *data) { ask(H5_OP_glGetIndexed, 4, (uint32_t[]){target, index, H5_GET_INTEGER64, (uint32_t)(uintptr_t)data}); }
GL_APICALL void GL_APIENTRY glGetInternalformativ(GLenum target, GLenum internalformat, GLenum pname, GLsizei count, GLint *params) {
  if (count < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetInternalformativ, 5, (uint32_t[]){target, internalformat, pname, (uint32_t)count, (uint32_t)(uintptr_t)params});
}

GL_APICALL void GL_APIENTRY glInvalidateSubFramebuffer(GLenum target, GLsizei numAttachments, const GLenum *attachments, GLint x, GLint y, GLsizei width, GLsizei height) {
  if (numAttachments < 0) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glInvalidateSubFramebuffer, 5, (uint32_t[]){target, (uint32_t)x, (uint32_t)y, (uint32_t)width, (uint32_t)height}, attachments, (size_t)numAttachments * 4);
}

/* --- queries ---------------------------------------------------------------------------------------------- */

/* What the library answers itself (docs/gui.md 二期第 2 步): glGetError when no command was put in since GL last
 * said it had none; and glGet of SNAPSHOT's pnames from one h5Snapshot: the limits for good, the rest until a command
 * that may change state (any but a query) is put in. Each answer is the worker's own, as it gave it then. */

GL_APICALL GLenum GL_APIENTRY glGetError(void) {
  struct h5_gl *gl = h5_current;
  if (!gl) return GL_NO_ERROR;
  GLenum e = gl->error;
  if (e) {
    gl->error = GL_NO_ERROR;
    return e;
  }
  if (gl->clean == h5_puts) return GL_NO_ERROR;
  e = ask(H5_OP_glGetError, 0, NULL);
  if (e == GL_NO_ERROR) gl->clean = h5_puts;
  return e;
}

/* The values of `pname` as the snapshot has them (`*count` of them), asking for one if `fetch` and it has none that
 * holds; NULL for a pname it has not. */
static const int32_t *snapshot_of(struct h5_gl *gl, GLenum pname, int *count, int fetch) {
  int at = 0;
  size_t i = 0;
  for (; i < sizeof h5_snapshot / sizeof h5_snapshot[0] && h5_snapshot[i].pname != pname; i++) at += h5_snapshot[i].count;
  if (!gl || i == sizeof h5_snapshot / sizeof h5_snapshot[0]) return NULL;
  if (!(gl->snapped == changes() || (h5_snapshot[i].limit && gl->limits))) {
    if (!fetch || (!gl->snapshot && !(gl->snapshot = malloc(H5_SNAPSHOT_WORDS * 4)))) return NULL;
    /* A query that cannot fail: what glGetError would answer stays as it was. */
    int clean = gl->clean == h5_puts;
    if (ask(H5_OP_h5Snapshot, 1, (uint32_t[]){(uint32_t)(uintptr_t)gl->snapshot}) != H5_SNAPSHOT_WORDS) return NULL;
    gl->snapped = changes();
    gl->limits = 1;
    if (clean) gl->clean = h5_puts;
  }
  *count = h5_snapshot[i].count;
  return &gl->snapshot[at];
}

GL_APICALL GLenum GL_APIENTRY glCheckFramebufferStatus(GLenum target) { return ask(H5_OP_glCheckFramebufferStatus, 1, (uint32_t[]){target}); }

/* glGet: the snapshot's values (glGetIntegerv's words, written as the type asks: as the worker writes them), else the worker's. */
static void get(GLenum pname, int type, void *data) {
  if (bad_ptr(data)) return h5_error(GL_INVALID_VALUE, NULL);
  int n = 0;
  const int32_t *v = type != H5_GET_INTEGER64 ? snapshot_of(h5_current, pname, &n, 1) : NULL;
  if (!v) {
    ask(H5_OP_glGet, 3, (uint32_t[]){pname, (uint32_t)type, (uint32_t)(uintptr_t)data});
    return;
  }
  for (int i = 0; i < n; i++) {
    if (type == H5_GET_BOOLEAN) ((GLboolean *)data)[i] = v[i] != 0;
    else if (type == H5_GET_FLOAT) ((GLfloat *)data)[i] = (GLfloat)v[i];
    else ((GLint *)data)[i] = v[i];
  }
}

/* The unit active already (Dear ImGui makes GL_TEXTURE0 active each frame, between its queries): changes nothing,
 * so the snapshot holds on. */
GL_APICALL void GL_APIENTRY glActiveTexture(GLenum texture) {
  struct h5_gl *gl = h5_current;
  int n = 0;
  const int32_t *now = snapshot_of(gl, GL_ACTIVE_TEXTURE, &n, 0);
  int same = now && (GLenum)now[0] == texture;
  put(H5_OP_glActiveTexture, 1, (uint32_t[]){texture});
  if (same) gl->snapped = changes();
}
GL_APICALL void GL_APIENTRY glGetBooleanv(GLenum pname, GLboolean *data) { get(pname, H5_GET_BOOLEAN, data); }
GL_APICALL void GL_APIENTRY glGetIntegerv(GLenum pname, GLint *data) { get(pname, H5_GET_INTEGER, data); }
GL_APICALL void GL_APIENTRY glGetFloatv(GLenum pname, GLfloat *data) { get(pname, H5_GET_FLOAT, data); }

/* WebGL answers a capability's state as a parameter too. */
GL_APICALL GLboolean GL_APIENTRY glIsEnabled(GLenum cap) {
  GLboolean on = GL_FALSE;
  get(cap, H5_GET_BOOLEAN, &on);
  return on;
}

GL_APICALL void GL_APIENTRY glGetBufferParameteriv(GLenum target, GLenum pname, GLint *params) {
  GLint64 v;
  if (buffer_parameter(target, pname, &v)) *params = (GLint)v;
  else ask(H5_OP_glGetBufferParameteriv, 3, (uint32_t[]){target, pname, (uint32_t)(uintptr_t)params});
}
GL_APICALL void GL_APIENTRY glGetBufferParameteri64v(GLenum target, GLenum pname, GLint64 *params) {
  GLint v = 0;
  if (buffer_parameter(target, pname, params)) return;
  glGetBufferParameteriv(target, pname, &v);
  *params = v;
}
GL_APICALL void GL_APIENTRY glGetInteger64v(GLenum pname, GLint64 *data) { get(pname, H5_GET_INTEGER64, data); }
GL_APICALL void GL_APIENTRY glGetRenderbufferParameteriv(GLenum target, GLenum pname, GLint *params) { ask(H5_OP_glGetRenderbufferParameteriv, 3, (uint32_t[]){target, pname, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetFramebufferAttachmentParameteriv(GLenum target, GLenum attachment, GLenum pname, GLint *params) {
  ask(H5_OP_glGetFramebufferAttachmentParameteriv, 4, (uint32_t[]){target, attachment, pname, (uint32_t)(uintptr_t)params});
}
GL_APICALL void GL_APIENTRY glGetTexParameterfv(GLenum target, GLenum pname, GLfloat *params) { ask(H5_OP_glGetTexParameter, 4, (uint32_t[]){target, pname, H5_GET_FLOAT, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetTexParameteriv(GLenum target, GLenum pname, GLint *params) { ask(H5_OP_glGetTexParameter, 4, (uint32_t[]){target, pname, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetUniformfv(GLuint program, GLint location, GLfloat *params) { ask(H5_OP_glGetUniform, 4, (uint32_t[]){program, (uint32_t)location, H5_GET_FLOAT, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetUniformiv(GLuint program, GLint location, GLint *params) { ask(H5_OP_glGetUniform, 4, (uint32_t[]){program, (uint32_t)location, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetVertexAttribfv(GLuint index, GLenum pname, GLfloat *params) { ask(H5_OP_glGetVertexAttrib, 4, (uint32_t[]){index, pname, H5_GET_FLOAT, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetVertexAttribiv(GLuint index, GLenum pname, GLint *params) { ask(H5_OP_glGetVertexAttrib, 4, (uint32_t[]){index, pname, H5_GET_INTEGER, (uint32_t)(uintptr_t)params}); }

/* A string of the context's (h5String), asked once and kept with it. */
static char *context_string(int what) {
  struct h5_gl *gl = h5_current;
  if (!gl) return NULL;
  if (gl->strings[what]) return gl->strings[what];
  size_t room = 256;
  for (;;) {
    char *s = malloc(room);
    if (!s) return NULL;
    int32_t n = (int32_t)ask(H5_OP_h5String, 3, (uint32_t[]){(uint32_t)what, (uint32_t)(uintptr_t)s, (uint32_t)room});
    if (n < 0 || (size_t)n + 1 <= room) {
      if (n < 0) s[0] = 0;
      return gl->strings[what] = s;
    }
    free(s);
    room = (size_t)n + 1;
  }
}

GL_APICALL const GLubyte *GL_APIENTRY glGetString(GLenum name) {
  int what = name == GL_VENDOR ? H5_STRING_VENDOR : name == GL_RENDERER ? H5_STRING_RENDERER : name == GL_VERSION ? H5_STRING_VERSION
           : name == GL_SHADING_LANGUAGE_VERSION ? H5_STRING_GLSL : name == GL_EXTENSIONS ? H5_STRING_EXTENSIONS : 0;
  if (!what) {
    h5_error(GL_INVALID_ENUM, NULL);
    return NULL;
  }
  return (const GLubyte *)context_string(what);
}

GL_APICALL const GLubyte *GL_APIENTRY glGetStringi(GLenum name, GLuint index) {
  struct h5_gl *gl = h5_current;
  if (name != GL_EXTENSIONS) {
    h5_error(GL_INVALID_ENUM, NULL);
    return NULL;
  }
  if (gl && !gl->extensions) {
    /* The string, split where it has spaces: a copy (kept in strings' unused first place), the string stays as it is. */
    const char *all = context_string(H5_STRING_EXTENSIONS);
    char *copy = gl->strings[0] = all ? strdup(all) : NULL;
    int n = 0;
    for (char *p = copy; p && *p; p++)
      if (*p != ' ' && (p == copy || p[-1] == ' ')) n++;
    char **list = calloc((size_t)n + 1, sizeof *list);
    int i = 0;
    for (char *p = copy; list && p && *p; p++) {
      if (*p == ' ') *p = 0;
      else if (p == copy || !p[-1]) list[i++] = p;
    }
    gl->extensions = list;
    gl->num_extensions = list ? n : 0;
  }
  if (!gl || index >= (GLuint)gl->num_extensions) {
    h5_error(GL_INVALID_VALUE, NULL);
    return NULL;
  }
  return (const GLubyte *)gl->extensions[index];
}

/* --- frames ----------------------------------------------------------------------------------------------- */

GL_APICALL void GL_APIENTRY glFlush(void) {
  put(H5_OP_glFlush, 0, NULL);
  h5_flush();
}

GL_APICALL void GL_APIENTRY glFinish(void) {
  ask(H5_OP_h5Sync, 0, NULL);
}
