/*
 * gles3-check: OpenGL ES 3.0 as h5box's library and GPU worker give it on WebGL 2 (docs/gui.md OpenGL ES → WebGL 2 桥与命令环), checked on a
 * real WebGL in a pbuffer (EGL's surfaceless path, no window): samplers, 3D and array textures, pixel buffers,
 * mapped buffers, fences, occlusion queries, transform feedback, uniform blocks, integer attributes, non-square
 * matrices, the 64-bit and indexed queries, internal formats, what the library answers itself (glGet, glGetError),
 * and what WebGL has not (program binaries). For the browser tests:
 *
 *   gles3-check
 *
 * Prints "ok NAME" or "FAIL NAME: what" for each, then "checks N failed M"; exits with M (3 without a GPU, after
 * "no-gpu 0xE").
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES3/gl3.h>

static int checks, failed;

__attribute__((format(printf, 3, 4))) static void check(const char *name, int ok, const char *fmt, ...) {
  checks++;
  if (ok) {
    printf("ok %s\n", name);
    return;
  }
  failed++;
  printf("FAIL %s: ", name);
  va_list ap;
  va_start(ap, fmt);
  vprintf(fmt, ap);
  va_end(ap);
  printf("\n");
}

/* GL's error now (and none left after it). */
static GLenum error(void) {
  GLenum e = glGetError();
  while (glGetError() != GL_NO_ERROR) {
  }
  return e;
}

static GLuint program(const char *vs, const char *fs, const char *const *varyings, int nvaryings) {
  GLuint p = glCreateProgram();
  const char *src[2] = {vs, fs};
  GLenum types[2] = {GL_VERTEX_SHADER, GL_FRAGMENT_SHADER};
  for (int i = 0; i < 2; i++) {
    GLuint s = glCreateShader(types[i]);
    glShaderSource(s, 1, &src[i], NULL);
    glCompileShader(s);
    GLint ok = 0;
    glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
    if (!ok) {
      char log[512] = "";
      glGetShaderInfoLog(s, sizeof log, NULL, log);
      printf("shader: %s\n", log);
    }
    glAttachShader(p, s);
  }
  if (nvaryings) glTransformFeedbackVaryings(p, nvaryings, varyings, GL_INTERLEAVED_ATTRIBS);
  glLinkProgram(p);
  GLint ok = 0;
  glGetProgramiv(p, GL_LINK_STATUS, &ok);
  if (!ok) {
    char log[512] = "";
    glGetProgramInfoLog(p, sizeof log, NULL, log);
    printf("program: %s\n", log);
  }
  return p;
}

static const char *quad_vs = "#version 300 es\nin vec2 pos;\nvoid main() { gl_Position = vec4(pos, 0.0, 1.0); }\n";
static const char *red_fs = "#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0, 0.0, 0.0, 1.0); }\n";

/* A framebuffer with `tex` (2D) as its colour, bound for drawing and reading. */
static GLuint framebuffer_of(GLuint tex) {
  GLuint fb;
  glGenFramebuffers(1, &fb);
  glBindFramebuffer(GL_FRAMEBUFFER, fb);
  glFramebufferTexture2D(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, GL_TEXTURE_2D, tex, 0);
  return fb;
}

static GLuint texture2d(int w, int h, const void *pixels) {
  GLuint t;
  glGenTextures(1, &t);
  glBindTexture(GL_TEXTURE_2D, t);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, w, h, 0, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
  return t;
}

static void samplers(void) {
  GLuint s;
  glGenSamplers(1, &s);
  glBindSampler(0, s);
  glSamplerParameteri(s, GL_TEXTURE_MIN_FILTER, GL_NEAREST_MIPMAP_LINEAR);
  GLfloat lod = 2.5f;
  glSamplerParameterfv(s, GL_TEXTURE_MAX_LOD, &lod);
  GLint filter = 0;
  GLfloat got = 0;
  glGetSamplerParameteriv(s, GL_TEXTURE_MIN_FILTER, &filter);
  glGetSamplerParameterfv(s, GL_TEXTURE_MAX_LOD, &got);
  GLint bound = -1;
  glGetIntegerv(GL_SAMPLER_BINDING, &bound);
  int is = glIsSampler(s);
  glBindSampler(0, 0);
  glDeleteSamplers(1, &s);
  GLenum e = error();
  check("samplers", filter == GL_NEAREST_MIPMAP_LINEAR && got == 2.5f && bound == (GLint)s && is && !glIsSampler(s) && !e, "filter 0x%x lod %g bound %d is %d error 0x%x", filter, got, bound, is, e);
}

static void textures3d(void) {
  /* A 2x2 array texture of 3 layers, each its own colour; layer 1 read back through a framebuffer. */
  uint8_t px[3][4][4];
  for (int l = 0; l < 3; l++)
    for (int i = 0; i < 4; i++) px[l][i][0] = (uint8_t)(l * 100), px[l][i][1] = 7, px[l][i][2] = (uint8_t)(255 - l), px[l][i][3] = 255;
  GLuint t;
  glGenTextures(1, &t);
  glBindTexture(GL_TEXTURE_2D_ARRAY, t);
  glTexImage3D(GL_TEXTURE_2D_ARRAY, 0, GL_RGBA8, 2, 2, 3, 0, GL_RGBA, GL_UNSIGNED_BYTE, px);
  uint8_t green[4] = {0, 255, 0, 255};
  glTexSubImage3D(GL_TEXTURE_2D_ARRAY, 0, 1, 1, 2, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, green);
  GLuint fb;
  glGenFramebuffers(1, &fb);
  glBindFramebuffer(GL_FRAMEBUFFER, fb);
  glFramebufferTextureLayer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, t, 0, 1);
  uint8_t out[4] = {0};
  glReadPixels(0, 0, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, out);
  glFramebufferTextureLayer(GL_FRAMEBUFFER, GL_COLOR_ATTACHMENT0, t, 0, 2);
  uint8_t sub[4] = {0};
  glReadPixels(1, 1, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, sub);
  /* A 3D texture with storage, and a copy into it. */
  GLuint t3;
  glGenTextures(1, &t3);
  glBindTexture(GL_TEXTURE_3D, t3);
  glTexStorage3D(GL_TEXTURE_3D, 1, GL_RGBA8, 2, 2, 2);
  glCopyTexSubImage3D(GL_TEXTURE_3D, 0, 0, 0, 1, 0, 0, 2, 2);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteFramebuffers(1, &fb);
  GLenum e = error();
  check("textures3d", out[0] == 100 && out[1] == 7 && out[2] == 254 && sub[1] == 255 && sub[0] == 0 && !e, "layer 1 %u %u %u, the one set %u %u %u, error 0x%x", out[0], out[1], out[2], sub[0], sub[1], sub[2], e);
}

static void pixel_buffers(void) {
  /* Pixels into a texture from an unpack buffer, back out into a pack buffer, mapped to read. */
  uint8_t px[16];
  for (int i = 0; i < 16; i++) px[i] = (uint8_t)(i * 16 + 1);
  GLuint b[2];
  glGenBuffers(2, b);
  glBindBuffer(GL_PIXEL_UNPACK_BUFFER, b[0]);
  glBufferData(GL_PIXEL_UNPACK_BUFFER, 32, NULL, GL_STATIC_DRAW);
  glBufferSubData(GL_PIXEL_UNPACK_BUFFER, 16, 16, px);
  GLuint t = texture2d(2, 2, NULL);
  glTexSubImage2D(GL_TEXTURE_2D, 0, 0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, (const void *)16);
  glBindBuffer(GL_PIXEL_UNPACK_BUFFER, 0);
  GLuint fb = framebuffer_of(t);
  glBindBuffer(GL_PIXEL_PACK_BUFFER, b[1]);
  glBufferData(GL_PIXEL_PACK_BUFFER, 16, NULL, GL_STREAM_READ);
  glReadPixels(0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, 0);
  const uint8_t *got = glMapBufferRange(GL_PIXEL_PACK_BUFFER, 0, 16, GL_MAP_READ_BIT);
  int same = got && !memcmp(got, px, 16);
  glUnmapBuffer(GL_PIXEL_PACK_BUFFER);
  glBindBuffer(GL_PIXEL_PACK_BUFFER, 0);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteFramebuffers(1, &fb);
  GLenum e = error();
  check("pixel-buffers", same && !e, "mapped %p, the same %d, error 0x%x", (const void *)got, same, e);
}

static void mapped(void) {
  /* Written in part (the rest stays), flushed explicitly in part, read back mapped; its state while mapped. */
  uint8_t init[64];
  for (int i = 0; i < 64; i++) init[i] = (uint8_t)i;
  GLuint b;
  glGenBuffers(1, &b);
  glBindBuffer(GL_ARRAY_BUFFER, b);
  glBufferData(GL_ARRAY_BUFFER, 64, init, GL_DYNAMIC_DRAW);
  uint8_t *w = glMapBufferRange(GL_ARRAY_BUFFER, 8, 8, GL_MAP_WRITE_BIT);
  GLint mappedNow = 0, length = 0;
  glGetBufferParameteriv(GL_ARRAY_BUFFER, GL_BUFFER_MAPPED, &mappedNow);
  glGetBufferParameteriv(GL_ARRAY_BUFFER, GL_BUFFER_MAP_LENGTH, &length);
  void *pointer = NULL;
  glGetBufferPointerv(GL_ARRAY_BUFFER, GL_BUFFER_MAP_POINTER, &pointer);
  if (w) w[0] = 200, w[7] = 201;
  GLboolean unmapped = glUnmapBuffer(GL_ARRAY_BUFFER);
  uint8_t *f = glMapBufferRange(GL_ARRAY_BUFFER, 32, 16, GL_MAP_WRITE_BIT | GL_MAP_FLUSH_EXPLICIT_BIT | GL_MAP_INVALIDATE_RANGE_BIT);
  if (f) f[2] = 210, f[3] = 211;
  glFlushMappedBufferRange(GL_ARRAY_BUFFER, 2, 2);
  glUnmapBuffer(GL_ARRAY_BUFFER);
  const uint8_t *r = glMapBufferRange(GL_ARRAY_BUFFER, 0, 64, GL_MAP_READ_BIT);
  int ok = r && r[7] == 7 && r[8] == 200 && r[15] == 201 && r[16] == 16 && r[34] == 210 && r[35] == 211 && r[33] == 33;
  glUnmapBuffer(GL_ARRAY_BUFFER);
  /* Unmapping what is not mapped: GL_INVALID_OPERATION. */
  glUnmapBuffer(GL_ARRAY_BUFFER);
  GLenum not_mapped = error();
  glDeleteBuffers(1, &b);
  GLenum e = error();
  check("mapped", ok && mappedNow == 1 && length == 8 && pointer == w && unmapped && not_mapped == GL_INVALID_OPERATION && !e, "read back ok %d mapped %d length %d pointer %d unmapped %d, unmapping again 0x%x, error 0x%x",
        ok, mappedNow, length, pointer == w, unmapped, not_mapped, e);
}

static void fences(void) {
  /* A fence after a draw: waited for (the worker lets the browser have turns until it is signalled). */
  GLuint t = texture2d(4, 4, NULL);
  GLuint fb = framebuffer_of(t);
  glClearColor(0, 0, 1, 1);
  glClear(GL_COLOR_BUFFER_BIT);
  GLsync s = glFenceSync(GL_SYNC_GPU_COMMANDS_COMPLETE, 0);
  GLenum first = glClientWaitSync(s, 0, 0);
  GLenum waited = glClientWaitSync(s, GL_SYNC_FLUSH_COMMANDS_BIT, 5000000000ull);
  GLint status = 0, length = 0;
  glGetSynciv(s, GL_SYNC_STATUS, 1, &length, &status);
  glWaitSync(s, 0, GL_TIMEOUT_IGNORED);
  int is = glIsSync(s);
  glDeleteSync(s);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteFramebuffers(1, &fb);
  GLenum e = error();
  check("fences", (waited == GL_CONDITION_SATISFIED || waited == GL_ALREADY_SIGNALED) && (first == GL_TIMEOUT_EXPIRED || first == GL_ALREADY_SIGNALED) && status == GL_SIGNALED && length == 1 && is && !e,
        "first 0x%x, waited 0x%x, status 0x%x, is %d, error 0x%x", first, waited, status, is, e);
}

static GLuint quad(void) {
  static const float pos[] = {-1, -1, 1, -1, -1, 1, 1, 1};
  GLuint vao, b;
  glGenVertexArrays(1, &vao);
  glBindVertexArray(vao);
  glGenBuffers(1, &b);
  glBindBuffer(GL_ARRAY_BUFFER, b);
  glBufferData(GL_ARRAY_BUFFER, sizeof pos, pos, GL_STATIC_DRAW);
  glEnableVertexAttribArray(0);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 0, 0);
  return vao;
}

static void queries(void) {
  /* Occlusion: a quad drawn passes samples, one scissored away does not. GL_QUERY_RESULT waits for WebGL to have it. */
  GLuint t = texture2d(4, 4, NULL);
  GLuint fb = framebuffer_of(t);
  GLuint p = program(quad_vs, red_fs, NULL, 0);
  glBindAttribLocation(p, 0, "pos");
  glLinkProgram(p);
  glUseProgram(p);
  quad();
  glViewport(0, 0, 4, 4);
  GLuint q[2];
  glGenQueries(2, q);
  glBeginQuery(GL_ANY_SAMPLES_PASSED, q[0]);
  GLint current = 0;
  glGetQueryiv(GL_ANY_SAMPLES_PASSED, GL_CURRENT_QUERY, &current);
  glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
  glEndQuery(GL_ANY_SAMPLES_PASSED);
  glEnable(GL_SCISSOR_TEST);
  glScissor(0, 0, 0, 0);
  glBeginQuery(GL_ANY_SAMPLES_PASSED, q[1]);
  glDrawArrays(GL_TRIANGLE_STRIP, 0, 4);
  glEndQuery(GL_ANY_SAMPLES_PASSED);
  glDisable(GL_SCISSOR_TEST);
  GLuint passed = 7, none = 7, available = 0;
  glGetQueryObjectuiv(q[0], GL_QUERY_RESULT, &passed);
  glGetQueryObjectuiv(q[1], GL_QUERY_RESULT, &none);
  glGetQueryObjectuiv(q[1], GL_QUERY_RESULT_AVAILABLE, &available);
  int is = glIsQuery(q[0]);
  glDeleteQueries(2, q);
  glBindVertexArray(0);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteFramebuffers(1, &fb);
  GLenum e = error();
  check("queries", passed == 1 && none == 0 && available == 1 && current == (GLint)q[0] && is && !e, "passed %u none %u available %u current %d is %d error 0x%x", passed, none, available, current, is, e);
}

static void feedback(void) {
  /* Each point's input doubled, caught by transform feedback with nothing drawn (rasterizer discard). */
  static const char *vs = "#version 300 es\nin float a;\nout float doubled;\nvoid main() { doubled = a * 2.0; gl_Position = vec4(0.0); gl_PointSize = 1.0; }\n";
  static const char *fs = "#version 300 es\nprecision mediump float;\nout vec4 o;\nvoid main() { o = vec4(1.0); }\n";
  const char *varyings[] = {"doubled"};
  GLuint p = program(vs, fs, varyings, 1);
  glUseProgram(p);
  static const float in[] = {1, 2, 3, 4};
  GLuint vao, b[2], tf;
  glGenVertexArrays(1, &vao);
  glBindVertexArray(vao);
  glGenBuffers(2, b);
  glBindBuffer(GL_ARRAY_BUFFER, b[0]);
  glBufferData(GL_ARRAY_BUFFER, sizeof in, in, GL_STATIC_DRAW);
  GLint a = glGetAttribLocation(p, "a");
  glEnableVertexAttribArray((GLuint)a);
  glVertexAttribPointer((GLuint)a, 1, GL_FLOAT, GL_FALSE, 0, 0);
  glGenTransformFeedbacks(1, &tf);
  glBindTransformFeedback(GL_TRANSFORM_FEEDBACK, tf);
  glBindBufferBase(GL_TRANSFORM_FEEDBACK_BUFFER, 0, b[1]);
  glBufferData(GL_TRANSFORM_FEEDBACK_BUFFER, sizeof in, NULL, GL_STATIC_READ);
  glEnable(GL_RASTERIZER_DISCARD);
  glBeginTransformFeedback(GL_POINTS);
  glDrawArrays(GL_POINTS, 0, 2);
  glPauseTransformFeedback();
  glResumeTransformFeedback();
  glDrawArrays(GL_POINTS, 2, 2);
  glEndTransformFeedback();
  glDisable(GL_RASTERIZER_DISCARD);
  glBindTransformFeedback(GL_TRANSFORM_FEEDBACK, 0);
  GLsizei length = 0, size = 0;
  GLenum type = 0;
  char name[32] = "";
  glGetTransformFeedbackVarying(p, 0, sizeof name, &length, &size, &type, name);
  glBindBufferBase(GL_TRANSFORM_FEEDBACK_BUFFER, 0, 0);
  glBindBuffer(GL_COPY_READ_BUFFER, b[1]);
  const float *out = glMapBufferRange(GL_COPY_READ_BUFFER, 0, sizeof in, GL_MAP_READ_BIT);
  int ok = out && out[0] == 2 && out[1] == 4 && out[2] == 6 && out[3] == 8;
  glUnmapBuffer(GL_COPY_READ_BUFFER);
  glBindBuffer(GL_COPY_READ_BUFFER, 0);
  int is = glIsTransformFeedback(tf);
  glDeleteTransformFeedbacks(1, &tf);
  glBindVertexArray(0);
  GLenum e = error();
  check("feedback", ok && !strcmp(name, "doubled") && length == 7 && size == 1 && type == GL_FLOAT && is && !e, "doubled %s, varying %s (%d) size %d type 0x%x, is %d, error 0x%x", ok ? "yes" : "no", name, length, size, type, is, e);
}

static void blocks(void) {
  /* A uniform block: its index, size, name, members' offsets; bound to binding point 1 and asked back. */
  static const char *vs = "#version 300 es\nlayout(std140) uniform Look { vec4 tint; mat2x3 shape; };\nin vec2 pos;\nout vec4 c;\n"
                          "void main() { c = tint + vec4(shape[1], 0.0); gl_Position = vec4(pos, 0.0, 1.0); }\n";
  static const char *fs = "#version 300 es\nprecision mediump float;\nin vec4 c;\nlayout(location = 0) out vec4 o;\nuniform mat3x2 m;\nlayout(location = 1) out vec4 o2;\n"
                          "void main() { o = c + vec4(m[2], 0.0, 0.0); o2 = c; }\n";
  GLuint p = program(vs, fs, NULL, 0);
  GLuint index = glGetUniformBlockIndex(p, "Look");
  GLint size = 0, nameLength = 0, active = 0;
  glGetActiveUniformBlockiv(p, index, GL_UNIFORM_BLOCK_DATA_SIZE, &size);
  glGetActiveUniformBlockiv(p, index, GL_UNIFORM_BLOCK_NAME_LENGTH, &nameLength);
  glGetActiveUniformBlockiv(p, index, GL_UNIFORM_BLOCK_ACTIVE_UNIFORMS, &active);
  char name[16] = "";
  GLsizei length = 0;
  glGetActiveUniformBlockName(p, index, sizeof name, &length, name);
  const char *members[] = {"tint", "shape", "nothing"};
  GLuint indices[3] = {0};
  glGetUniformIndices(p, 3, members, indices);
  GLint offsets[2] = {-1, -1};
  glGetActiveUniformsiv(p, 2, indices, GL_UNIFORM_OFFSET, offsets);
  glUniformBlockBinding(p, index, 1);
  GLuint b;
  glGenBuffers(1, &b);
  glBindBufferRange(GL_UNIFORM_BUFFER, 1, b, 0, 64);
  GLint bound = 0, generic = 0;
  GLint64 start = -1;
  glGetIntegeri_v(GL_UNIFORM_BUFFER_BINDING, 1, &bound);
  glGetInteger64i_v(GL_UNIFORM_BUFFER_START, 1, &start);
  glGetIntegerv(GL_UNIFORM_BUFFER_BINDING, &generic);
  GLint frag = glGetFragDataLocation(p, "o2");
  /* A non-square matrix, set and read back. */
  glUseProgram(p);
  GLint m = glGetUniformLocation(p, "m");
  const GLfloat values[6] = {1, 2, 3, 4, 5, 6};
  glUniformMatrix3x2fv(m, 1, GL_FALSE, values);
  GLfloat got[6] = {0};
  glGetUniformfv(p, m, got);
  GLenum e = error();
  check("blocks", index != GL_INVALID_INDEX && size == 48 && nameLength == 5 && active == 2 && !strcmp(name, "Look") && length == 4 && indices[2] == GL_INVALID_INDEX && offsets[0] == 0 && offsets[1] == 16 && bound == (GLint)b && start == 0 &&
                      generic == (GLint)b && frag == 1 && got[4] == 5 && got[5] == 6 && !e,
        "index %u size %d name %s (%d, %d) active %d indices %u %u %u offsets %d %d binding %d start %lld generic %d frag %d m[2] %g %g error 0x%x", index, size, name, length, nameLength, active, indices[0], indices[1], indices[2], offsets[0], offsets[1], bound,
        (long long)start, generic, frag, got[4], got[5], e);
}

static void integers(void) {
  /* An integer attribute's current value, and queries WebGL answers otherwise than GL asks. */
  glVertexAttribI4i(3, -1, 2, -3, 4);
  GLint v[4] = {0};
  glGetVertexAttribIiv(3, GL_CURRENT_VERTEX_ATTRIB, v);
  const GLuint u[4] = {1, 2, 3, 0xffffffffu};
  glVertexAttribI4uiv(4, u);
  GLuint w[4] = {0};
  glGetVertexAttribIuiv(4, GL_CURRENT_VERTEX_ATTRIB, w);
  GLint64 max_index = 0;
  glGetInteger64v(GL_MAX_ELEMENT_INDEX, &max_index);
  GLint counts = 0, samples[8] = {0};
  glGetInternalformativ(GL_RENDERBUFFER, GL_RGBA8, GL_NUM_SAMPLE_COUNTS, 1, &counts);
  glGetInternalformativ(GL_RENDERBUFFER, GL_RGBA8, GL_SAMPLES, 8, samples);
  GLint major = 0;
  glGetIntegerv(GL_MAJOR_VERSION, &major);
  GLenum e = error();
  check("integers", v[0] == -1 && v[3] == 4 && w[3] == 0xffffffffu && max_index > 0 && counts > 0 && samples[0] > 0 && major == 3 && !e, "attribute %d %d, %u, max index %lld, sample counts %d (first %d), major %d, error 0x%x", v[0], v[3], w[3],
        (long long)max_index, counts, samples[0], major, e);
}

static double now_us(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e6 + ts.tv_nsec / 1e3;
}

static void local_answers(void) {
  /* What the library answers itself (glGet of its snapshot's pnames, glGetError with nothing put in since it said
   * none) holds: the viewport once set, a blend factor WebGL refused to set, a capability, a limit; and it is had
   * without a round trip, unlike a pname it has not. */
  GLint v[4] = {0};
  glViewport(1, 2, 3, 4);
  glGetIntegerv(GL_VIEWPORT, v);
  int set = v[0] == 1 && v[1] == 2 && v[2] == 3 && v[3] == 4;
  glBlendFunc(GL_ONE, GL_ZERO);
  GLint src = 0, after = 0;
  glGetIntegerv(GL_BLEND_SRC_RGB, &src);
  glBlendFunc(0x1234, GL_ONE);
  glGetIntegerv(GL_BLEND_SRC_RGB, &after);
  GLenum refused = glGetError(), then = glGetError();
  glEnable(GL_BLEND);
  GLboolean on = glIsEnabled(GL_BLEND);
  glDisable(GL_BLEND);
  GLboolean off = glIsEnabled(GL_BLEND);
  GLint max = 0;
  glGetIntegerv(GL_MAX_TEXTURE_SIZE, &max);
  GLfloat scissor[4] = {0};
  glScissor(0, 0, 5, 6);
  glGetFloatv(GL_SCISSOR_BOX, scissor);
  double t0 = now_us();
  for (int i = 0; i < 1000; i++) glGetIntegerv(GL_SCISSOR_BOX, v);
  double t1 = now_us();
  for (int i = 0; i < 200; i++) glGetIntegerv(GL_IMPLEMENTATION_COLOR_READ_FORMAT, v);
  double t2 = now_us();
  for (int i = 0; i < 200; i++) glGetError();
  double t3 = now_us();
  double local = (t1 - t0) / 1000, asked = (t2 - t1) / 200, errors = (t3 - t2) / 200;
  printf("local glGetIntegerv %.2f us, asked %.2f us, glGetError %.2f us\n", local, asked, errors);
  check("local", set && src == GL_ONE && after == GL_ONE && refused == GL_INVALID_ENUM && then == GL_NO_ERROR && on && !off && max >= 2048 && scissor[3] == 6 && local * 4 < asked && errors * 4 < asked,
        "viewport %d, blend %d then %d (0x%x, 0x%x), blend on %d off %d, max %d, scissor %g, %.2f %.2f %.2f us", set, src, after, refused, then, on, off, max, scissor[3], local, asked, errors);
}

/* The quickest of n stretches of `each` vertex array objects made, bound with element array buffer b, and deleted,
 * the worker caught up before each: microseconds each. */
static double quickest(GLuint b, int n, int each) {
  double q = 1e300;
  for (int s = 0; s < n; s++) {
    glFinish();
    double t0 = now_us();
    for (int i = 0; i < each; i++) {
      GLuint v;
      glGenVertexArrays(1, &v);
      glBindVertexArray(v);
      glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, b);
      glBindVertexArray(0);
      glDeleteVertexArrays(1, &v);
    }
    double t = (now_us() - t0) / each;
    if (t < q) q = t;
  }
  return q;
}

static void vertex_arrays(void) {
  /* Made and deleted over and over (Dear ImGui does it each frame), an element array buffer bound in each: what the
   * library keeps of one goes with it, so the last are made as quickly as the first. Timed is the library's part:
   * stretches of 5000 (4 commands, 44 bytes each time: 220 KB of the ring's 512 KiB), the worker caught up before
   * each, so that none waits for room (that would time the worker, whose pace the machine's load sets). The quickest
   * of the first 3 against the quickest of 8 after 5 more: load only ever adds time. A busy spell of the machine can
   * outlast 8 stretches (on a 4-core machine, an idle one, a sixth of the runs had all 8 at 1.7 to 2 times the start),
   * so 8 more are timed while the end is not under twice the start (4 times at most), and it fails only if the end
   * is then 3 times the start: a library that keeps something of each object gets slower with each 8, a busy machine
   * does not. The ring goes round once first, with the same binding outside any vertex array object (nothing kept
   * for it): stretches written before the ring had gone round were quicker than the later ones (0.065 against 0.08 us
   * on an idle machine). */
  enum { EACH = 5000, TRIES = 4 };
  GLuint b;
  glGenBuffers(1, &b);
  for (int i = 0; i < 50000; i++) glBindBuffer(GL_ELEMENT_ARRAY_BUFFER, b);
  double first = quickest(b, 3, EACH), last;
  quickest(b, 5, EACH);
  int tries = 0;
  do last = quickest(b, 8, EACH);
  while (++tries < TRIES && !(last < 2 * first));
  glFinish();
  glDeleteBuffers(1, &b);
  GLenum e = error();
  printf("vertex-arrays %.3f us each at first, %.3f us at the end (%d of %d)\n", first, last, tries, TRIES);
  check("vertex-arrays", last < 3 * first && !e, "%.3f us each at first, %.3f us at the end, error 0x%x", first, last, e);
}

static void binaries(void) {
  /* WebGL has no program binaries: no formats, and asking for one is an error. */
  GLint formats = -1;
  glGetIntegerv(GL_NUM_PROGRAM_BINARY_FORMATS, &formats);
  GLuint p = program(quad_vs, red_fs, NULL, 0);
  glProgramParameteri(p, GL_PROGRAM_BINARY_RETRIEVABLE_HINT, GL_TRUE);
  GLint hint = 0, length = -1;
  glGetProgramiv(p, GL_PROGRAM_BINARY_RETRIEVABLE_HINT, &hint);
  glGetProgramiv(p, GL_PROGRAM_BINARY_LENGTH, &length);
  GLenum e0 = error();
  char buffer[16];
  GLsizei got = -1;
  GLenum format = 0;
  glGetProgramBinary(p, sizeof buffer, &got, &format, buffer);
  GLenum e1 = error();
  glProgramBinary(p, 0x1234, buffer, 4);
  GLenum e2 = error();
  GLenum invalidate = GL_COLOR_ATTACHMENT0;
  GLuint t = texture2d(4, 4, NULL);
  GLuint fb = framebuffer_of(t);
  glInvalidateSubFramebuffer(GL_FRAMEBUFFER, 1, &invalidate, 0, 0, 2, 2);
  glBindFramebuffer(GL_FRAMEBUFFER, 0);
  glDeleteFramebuffers(1, &fb);
  GLenum e3 = error();
  check("binaries", formats == 0 && hint == 1 && length == 0 && !e0 && got == 0 && e1 == GL_INVALID_OPERATION && e2 == GL_INVALID_ENUM && !e3, "formats %d hint %d length %d (0x%x), got %d 0x%x, given 0x%x, invalidated 0x%x", formats, hint, length, e0, got, e1, e2, e3);
}

int main(void) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  EGLDisplay egl = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
  if (!eglInitialize(egl, NULL, NULL)) {
    printf("no-gpu 0x%x\n", eglGetError());
    return 3;
  }
  const EGLint attrs[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE};
  EGLConfig config;
  EGLint n = 0;
  eglChooseConfig(egl, attrs, &config, 1, &n);
  const EGLint pb[] = {EGL_WIDTH, 16, EGL_HEIGHT, 16, EGL_NONE};
  EGLSurface surface = eglCreatePbufferSurface(egl, config, pb);
  const EGLint ctx_attrs[] = {EGL_CONTEXT_MAJOR_VERSION, 3, EGL_NONE};
  EGLContext ctx = eglCreateContext(egl, config, EGL_NO_CONTEXT, ctx_attrs);
  if (!n || !ctx || !eglMakeCurrent(egl, surface, surface, ctx)) {
    printf("no-context 0x%x\n", eglGetError());
    return 4;
  }
  printf("gl %s\n", (const char *)glGetString(GL_VERSION));
  samplers();
  textures3d();
  pixel_buffers();
  mapped();
  fences();
  queries();
  feedback();
  blocks();
  integers();
  local_answers();
  vertex_arrays();
  binaries();
  printf("checks %d failed %d\n", checks, failed);
  eglMakeCurrent(egl, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  eglTerminate(egl);
  return failed;
}
