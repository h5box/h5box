/*
 * h5box's libEGL and libGLESv2 (docs/gui.md 二期): what their parts share. A thread's GL and EGL calls become
 * commands in its ring, in the process's own memory (ring.c, src/gpu/ring.ts), which the process's GPU worker
 * carries out on WebGL (src/gpu). Most calls only put their command there; those that answer ring the bell and
 * wait for the worker.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#ifndef H5GL_H
#define H5GL_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define GL_GLEXT_PROTOTYPES 1
#include <GLES2/gl2.h>
#include <GLES2/gl2ext.h>
#include <GLES3/gl3.h>

/* --- the ring (ring.c)----------------------------------------------------------------------------------- */

/* Whether this process has its GPU worker (connecting the first time: /dev/gpu); errno says why not. */
int h5_connect(void);
/* The words of a new command `op` with `nargs` argument words and room after them for `bytes` of data (to fill
 * at h5_data(w, nargs)); NULL where the thread has no ring (no GPU, or it was lost). h5_end() puts it in. */
uint32_t *h5_begin(int op, int nargs, size_t bytes);
void h5_end(void);
/* Rings the bell and waits for the worker to answer the last command: its RESULT words, or NULL if the ring was lost. */
const uint32_t *h5_wait(void);
/* Rings the bell if anything was put in since it last rang: the worker gets on with it. 0 if the thread has no ring
 * or it was lost (the worker went, or gave it up): what was put in is not carried out. */
int h5_flush(void);
/* The thread's ring goes (h5CloseRing; the thread ends, or the process forked). */
void h5_close_ring(void);
/* Puts command `op`: `nargs` argument words from `args`, then `data` (`len` bytes; none if NULL) inline when short,
 * else by pointer, waiting for the worker to read it. Returns the answer's words if it waited, else NULL. */
const uint32_t *h5_data_cmd(int op, int nargs, const uint32_t *args, const void *data, size_t len);
/* The same for a command that answers however its data goes: its answer's words; NULL if it could not be put or the ring was lost. */
const uint32_t *h5_data_ask(int op, int nargs, const uint32_t *args, const void *data, size_t len);
/* Puts command `op` whose data is at `offset` in the bound pixel buffer (`len` bytes, where the call needs it). */
void h5_offset_cmd(int op, int nargs, const uint32_t *args, uintptr_t offset, size_t len);
/* The commands this thread has put in, ever (h5_begin). */
extern _Thread_local uint64_t h5_puts;

static inline uint32_t h5_float(float f) {
  uint32_t u;
  memcpy(&u, &f, 4);
  return u;
}

/* --- a context's GL state the library keeps (gles2.c) ---------------------------------------------------- */

#define H5_MAX_ATTRIBS 16

struct h5_attrib {
  int enabled;
  GLint size;
  GLenum type;
  GLboolean normalized;
  GLsizei stride;
  const void *pointer;
  /* The array buffer it was given with (0: a client array). */
  GLuint buffer;
};

/* A vertex array object's element array buffer (the default one's is the context's). */
struct h5_vao {
  GLuint name;
  GLuint element;
  struct h5_vao *next;
};

/* A buffer mapped (glMapBufferRange): a copy in the process's memory, which goes back when it is unmapped or flushed. */
struct h5_map {
  GLuint buffer;
  void *ptr;
  GLintptr offset;
  GLsizeiptr length;
  GLbitfield access;
  struct h5_map *next;
};

/* The buffer targets the library keeps the binding of, besides the array and element array buffers. */
enum { H5_COPY_READ, H5_COPY_WRITE, H5_PIXEL_PACK, H5_PIXEL_UNPACK, H5_TRANSFORM_FEEDBACK, H5_UNIFORM, H5_TARGETS };

struct h5_gl {
  /* The error the library itself found, for glGetError (the worker has its own). */
  GLenum error;
  GLuint array_buffer;
  GLuint element_buffer;
  GLuint bound[H5_TARGETS];
  GLuint vao;
  struct h5_vao *vaos;
  struct h5_map *maps;
  GLint pack[4], unpack[6]; /* alignment, row length, skip rows, skip pixels; unpack: + image height, skip images */
  struct h5_attrib attribs[H5_MAX_ATTRIBS];
  /* glGetString's strings, asked once; the extensions one by one (glGetStringi). */
  char *strings[6];
  char **extensions;
  GLint num_extensions;
  /* What glGet of SNAPSHOT's pnames answers (h5Snapshot), as of the count of state changes `snapped`; its limits
   * hold once it was had. h5_puts when glGetError last answered that there was none. */
  int32_t *snapshot;
  uint64_t snapped;
  int limits;
  uint64_t clean;
};

/* The GL state of the thread's current context (egl.c makes it current); NULL for none. */
extern _Thread_local struct h5_gl *h5_current;
void h5_gl_init(struct h5_gl *gl);
/* `gl` is made current on this thread (h5_current): what the library answered by another's commands goes. */
void h5_gl_current(struct h5_gl *gl);
void h5_gl_free(struct h5_gl *gl);
/* Records `error` for glGetError (the first one stays until it is taken); `why`, if not NULL, goes to stderr once. */
void h5_error(GLenum error, const char *why);

/* The ops and the shared values; with H5GL_DEFINE_FUNCTIONS (gles2.c), the GL functions that only put their command. */
#include "commands.h"

#endif
