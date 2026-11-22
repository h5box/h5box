/*
 * libGLESv2 (docs/gui.md 第 3 节): OpenGL ES 2.0 and part of 3.0, as commands for the process's GPU worker, which
 * carries them out on WebGL 2 (src/gpu/gles.ts). The functions that only put their command in the ring come from
 * commands.h; here are those that keep state (bindings, pixel storage, client vertex arrays, names), carry data
 * (inline when short, else by pointer: the worker reads the process's memory and the call waits), or answer.
 * Object names are made here (glGen*, glCreate*); the worker makes WebGL's objects for them.
 *
 * Not here (calls to them do not link; eglGetProcAddress gives NULL): the rest of OpenGL ES 3.0 (3D and array
 * textures, samplers, queries, transform feedback, sync objects, glMapBufferRange, glGetBufferSubData, program
 * binaries, integer and indexed glGet* beyond glGetIntegerv), 3.1 and later. glShaderBinary is an error
 * (no formats). See docs/gui.md for what WebGL itself does otherwise than OpenGL ES.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <stdio.h>
#include <stdlib.h>

#define H5GL_DEFINE_FUNCTIONS 1
#include "h5gl.h"

_Thread_local struct h5_gl *h5_current;

/* Names the library gives, by kind of object, for the whole process (no name is given twice). */
enum { N_BUFFER, N_TEXTURE, N_PROGRAM, N_FRAMEBUFFER, N_RENDERBUFFER, N_VERTEX_ARRAY, N_KINDS };
static uint32_t next_name[N_KINDS];

static GLuint name_of(int kind) { return __atomic_add_fetch(&next_name[kind], 1, __ATOMIC_RELAXED); }

void h5_gl_init(struct h5_gl *gl) {
  memset(gl, 0, sizeof *gl);
  gl->pack[0] = gl->unpack[0] = 4;
}

void h5_gl_free(struct h5_gl *gl) {
  for (int i = 0; i < 6; i++) free(gl->strings[i]);
  free(gl->extensions);
  for (struct h5_vao *v = gl->vaos, *n; v; v = n) {
    n = v->next;
    free(v);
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

/* A command that answers: its first RESULT word (0 if the ring is lost). */
static uint32_t ask(int op, int n, const uint32_t *args) {
  uint32_t *w = h5_begin(op, n, 0);
  if (!w) return 0;
  memcpy(w, args, (size_t)n * 4);
  h5_end();
  const uint32_t *r = h5_wait();
  return r ? r[0] : 0;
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

GL_APICALL void GL_APIENTRY glBindBuffer(GLenum target, GLuint buffer) {
  struct h5_gl *gl = h5_current;
  if (gl && target == GL_ARRAY_BUFFER) gl->array_buffer = buffer;
  if (gl && target == GL_ELEMENT_ARRAY_BUFFER) {
    if (gl->vao) {
      struct h5_vao *v = vao(gl, gl->vao, 1);
      if (v) v->element = buffer;
    } else gl->element_buffer = buffer;
  }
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
  put(H5_OP_glVertexAttribPointer, 6, (uint32_t[]){index, (uint32_t)size, type, normalized ? 1u : 0u, (uint32_t)stride, (uint32_t)(uintptr_t)pointer});
}

GL_APICALL void GL_APIENTRY glVertexAttribIPointer(GLuint index, GLint size, GLenum type, GLsizei stride, const void *pointer) {
  if (h5_current && !h5_current->vao && !h5_current->array_buffer && pointer) {
    h5_error(GL_INVALID_OPERATION, "glVertexAttribIPointer: client arrays of integers are not supported, use a buffer");
    return;
  }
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
  }
  delete(H5_OP_glDeleteBuffers, n, buffers);
}
GL_APICALL void GL_APIENTRY glDeleteTextures(GLsizei n, const GLuint *textures) { delete(H5_OP_glDeleteTextures, n, textures); }
GL_APICALL void GL_APIENTRY glDeleteFramebuffers(GLsizei n, const GLuint *framebuffers) { delete(H5_OP_glDeleteFramebuffers, n, framebuffers); }
GL_APICALL void GL_APIENTRY glDeleteRenderbuffers(GLsizei n, const GLuint *renderbuffers) { delete(H5_OP_glDeleteRenderbuffers, n, renderbuffers); }
GL_APICALL void GL_APIENTRY glDeleteVertexArrays(GLsizei n, const GLuint *arrays) {
  struct h5_gl *gl = h5_current;
  for (GLsizei i = 0; gl && i < n; i++)
    if (gl->vao == arrays[i]) gl->vao = 0;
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
  const uint32_t *r = h5_data_ask(op, 1, (uint32_t[]){object}, name, strlen(name) + 1);
  return r ? (GLint)r[0] : none;
}

GL_APICALL void GL_APIENTRY glBindAttribLocation(GLuint program, GLuint index, const GLchar *name) {
  if (!name) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glBindAttribLocation, 2, (uint32_t[]){program, index}, name, strlen(name) + 1);
}

GL_APICALL GLint GL_APIENTRY glGetAttribLocation(GLuint program, const GLchar *name) { return named(H5_OP_glGetAttribLocation, program, name, -1); }
GL_APICALL GLint GL_APIENTRY glGetUniformLocation(GLuint program, const GLchar *name) { return named(H5_OP_glGetUniformLocation, program, name, -1); }
GL_APICALL GLuint GL_APIENTRY glGetUniformBlockIndex(GLuint program, const GLchar *name) { return (GLuint)named(H5_OP_glGetUniformBlockIndex, program, name, -1); }

GL_APICALL void GL_APIENTRY glGetProgramiv(GLuint program, GLenum pname, GLint *params) { ask(H5_OP_glGetProgramiv, 3, (uint32_t[]){program, pname, (uint32_t)(uintptr_t)params}); }
GL_APICALL void GL_APIENTRY glGetShaderiv(GLuint shader, GLenum pname, GLint *params) { ask(H5_OP_glGetShaderiv, 3, (uint32_t[]){shader, pname, (uint32_t)(uintptr_t)params}); }

static void text(int op, GLuint object, GLsizei bufSize, GLsizei *length, GLchar *out) {
  if (bufSize < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(op, 4, (uint32_t[]){object, (uint32_t)bufSize, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)out});
}
GL_APICALL void GL_APIENTRY glGetProgramInfoLog(GLuint program, GLsizei bufSize, GLsizei *length, GLchar *infoLog) { text(H5_OP_glGetProgramInfoLog, program, bufSize, length, infoLog); }
GL_APICALL void GL_APIENTRY glGetShaderInfoLog(GLuint shader, GLsizei bufSize, GLsizei *length, GLchar *infoLog) { text(H5_OP_glGetShaderInfoLog, shader, bufSize, length, infoLog); }
GL_APICALL void GL_APIENTRY glGetShaderSource(GLuint shader, GLsizei bufSize, GLsizei *length, GLchar *source) { text(H5_OP_glGetShaderSource, shader, bufSize, length, source); }

static void active(int op, GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) {
  if (bufSize < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(op, 7, (uint32_t[]){program, index, (uint32_t)bufSize, (uint32_t)(uintptr_t)length, (uint32_t)(uintptr_t)size, (uint32_t)(uintptr_t)type, (uint32_t)(uintptr_t)name});
}
GL_APICALL void GL_APIENTRY glGetActiveAttrib(GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) { active(H5_OP_glGetActiveAttrib, program, index, bufSize, length, size, type, name); }
GL_APICALL void GL_APIENTRY glGetActiveUniform(GLuint program, GLuint index, GLsizei bufSize, GLsizei *length, GLint *size, GLenum *type, GLchar *name) { active(H5_OP_glGetActiveUniform, program, index, bufSize, length, size, type, name); }

GL_APICALL void GL_APIENTRY glGetAttachedShaders(GLuint program, GLsizei maxCount, GLsizei *count, GLuint *shaders) {
  if (maxCount < 0) return h5_error(GL_INVALID_VALUE, NULL);
  ask(H5_OP_glGetAttachedShaders, 4, (uint32_t[]){program, (uint32_t)maxCount, (uint32_t)(uintptr_t)count, (uint32_t)(uintptr_t)shaders});
}

GL_APICALL void GL_APIENTRY glGetShaderPrecisionFormat(GLenum shadertype, GLenum precisiontype, GLint *range, GLint *precision) {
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
  if (size < 0) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glBufferData, 3, (uint32_t[]){target, (uint32_t)size, usage}, data, data ? (size_t)size : 0);
}

GL_APICALL void GL_APIENTRY glBufferSubData(GLenum target, GLintptr offset, GLsizeiptr size, const void *data) {
  if (size < 0 || offset < 0) return h5_error(GL_INVALID_VALUE, NULL);
  if (!size || !data) return;
  h5_data_cmd(H5_OP_glBufferSubData, 2, (uint32_t[]){target, (uint32_t)offset}, data, (size_t)size);
}

GL_APICALL void GL_APIENTRY glTexImage2D(GLenum target, GLint level, GLint internalformat, GLsizei width, GLsizei height, GLint border, GLenum format, GLenum type, const void *pixels) {
  size_t n = pixels && h5_current ? image_bytes(h5_current->unpack, width, height, format, type) : 0;
  h5_data_cmd(H5_OP_glTexImage2D, 8, (uint32_t[]){target, (uint32_t)level, (uint32_t)internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)border, format, type}, n ? pixels : NULL, n);
}

GL_APICALL void GL_APIENTRY glTexSubImage2D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLsizei width, GLsizei height, GLenum format, GLenum type, const void *pixels) {
  if (!pixels) return h5_error(GL_INVALID_VALUE, "glTexSubImage2D without pixels (a pixel unpack buffer) is not supported");
  size_t n = h5_current ? image_bytes(h5_current->unpack, width, height, format, type) : 0;
  if (!n) return;
  h5_data_cmd(H5_OP_glTexSubImage2D, 8, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)width, (uint32_t)height, format, type}, pixels, n);
}

GL_APICALL void GL_APIENTRY glCompressedTexImage2D(GLenum target, GLint level, GLenum internalformat, GLsizei width, GLsizei height, GLint border, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || !data) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glCompressedTexImage2D, 6, (uint32_t[]){target, (uint32_t)level, internalformat, (uint32_t)width, (uint32_t)height, (uint32_t)border}, data, (size_t)imageSize);
}

GL_APICALL void GL_APIENTRY glCompressedTexSubImage2D(GLenum target, GLint level, GLint xoffset, GLint yoffset, GLsizei width, GLsizei height, GLenum format, GLsizei imageSize, const void *data) {
  if (imageSize < 0 || !data) return h5_error(GL_INVALID_VALUE, NULL);
  h5_data_cmd(H5_OP_glCompressedTexSubImage2D, 7, (uint32_t[]){target, (uint32_t)level, (uint32_t)xoffset, (uint32_t)yoffset, (uint32_t)width, (uint32_t)height, format}, data, (size_t)imageSize);
}

GL_APICALL void GL_APIENTRY glTexParameterfv(GLenum target, GLenum pname, const GLfloat *params) { glTexParameterf(target, pname, params[0]); }
GL_APICALL void GL_APIENTRY glTexParameteriv(GLenum target, GLenum pname, const GLint *params) { glTexParameteri(target, pname, params[0]); }

GL_APICALL void GL_APIENTRY glReadPixels(GLint x, GLint y, GLsizei width, GLsizei height, GLenum format, GLenum type, void *pixels) {
  size_t n = h5_current ? image_bytes(h5_current->pack, width, height, format, type) : 0;
  if (!n) return;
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

GL_APICALL void GL_APIENTRY glBindBufferBase(GLenum target, GLuint index, GLuint buffer) { put(H5_OP_glBindBufferBase, 3, (uint32_t[]){target, index, buffer}); }
GL_APICALL void GL_APIENTRY glBindBufferRange(GLenum target, GLuint index, GLuint buffer, GLintptr offset, GLsizeiptr size) {
  put(H5_OP_glBindBufferRange, 5, (uint32_t[]){target, index, buffer, (uint32_t)offset, (uint32_t)size});
}

/* GL_OES_vertex_array_object, which the extensions name (WebGL 2 has them). */
GL_APICALL void GL_APIENTRY glBindVertexArrayOES(GLuint array) { glBindVertexArray(array); }
GL_APICALL void GL_APIENTRY glDeleteVertexArraysOES(GLsizei n, const GLuint *arrays) { glDeleteVertexArrays(n, arrays); }
GL_APICALL void GL_APIENTRY glGenVertexArraysOES(GLsizei n, GLuint *arrays) { glGenVertexArrays(n, arrays); }
GL_APICALL GLboolean GL_APIENTRY glIsVertexArrayOES(GLuint array) { return glIsVertexArray(array); }

/* --- queries ---------------------------------------------------------------------------------------------- */

GL_APICALL GLenum GL_APIENTRY glGetError(void) {
  struct h5_gl *gl = h5_current;
  if (!gl) return GL_NO_ERROR;
  GLenum e = gl->error;
  if (e) {
    gl->error = GL_NO_ERROR;
    return e;
  }
  return ask(H5_OP_glGetError, 0, NULL);
}

GL_APICALL GLenum GL_APIENTRY glCheckFramebufferStatus(GLenum target) { return ask(H5_OP_glCheckFramebufferStatus, 1, (uint32_t[]){target}); }

static void get(GLenum pname, int type, void *data) { ask(H5_OP_glGet, 3, (uint32_t[]){pname, (uint32_t)type, (uint32_t)(uintptr_t)data}); }
GL_APICALL void GL_APIENTRY glGetBooleanv(GLenum pname, GLboolean *data) { get(pname, H5_GET_BOOLEAN, data); }
GL_APICALL void GL_APIENTRY glGetIntegerv(GLenum pname, GLint *data) { get(pname, H5_GET_INTEGER, data); }
GL_APICALL void GL_APIENTRY glGetFloatv(GLenum pname, GLfloat *data) { get(pname, H5_GET_FLOAT, data); }

/* WebGL answers a capability's state as a parameter too. */
GL_APICALL GLboolean GL_APIENTRY glIsEnabled(GLenum cap) {
  GLboolean on = GL_FALSE;
  get(cap, H5_GET_BOOLEAN, &on);
  return on;
}

GL_APICALL void GL_APIENTRY glGetBufferParameteriv(GLenum target, GLenum pname, GLint *params) { ask(H5_OP_glGetBufferParameteriv, 3, (uint32_t[]){target, pname, (uint32_t)(uintptr_t)params}); }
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
