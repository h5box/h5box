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

/* The ring (ring.c), with the ops and the shared values; with H5GL_DEFINE_FUNCTIONS (gles2.c), the GL functions that
 * only put their command (commands.h). */
#include "h5ring.h"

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
H5_API extern _Thread_local struct h5_gl *h5_current;
H5_API void h5_gl_init(struct h5_gl *gl);
/* `gl` is made current on this thread (h5_current): what the library answered by another's commands goes. */
H5_API void h5_gl_current(struct h5_gl *gl);
H5_API void h5_gl_free(struct h5_gl *gl);
/* The count of commands this thread put in that may have changed state (queries left out): while it stays the
 * same, nothing was drawn. */
H5_API uint64_t h5_gl_changes(void);
/* Records `error` for glGetError (the first one stays until it is taken); `why`, if not NULL, goes to stderr once. */
void h5_error(GLenum error, const char *why);

#endif
