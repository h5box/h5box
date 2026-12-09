/*
 * A thread's command ring for the process's GPU worker (ring.c, src/gpu/ring.ts): what h5box's libGLESv2 and
 * libEGL (h5gl.h) and its libwebgpu (tools/toolchain/webgpu) put their calls in.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#ifndef H5RING_H
#define H5RING_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

/* Shared-library builds (-fvisibility=hidden -DH5_SHARED) expose the ring/state glue between libGLESv2.so.2
 * and libEGL.so.1; WALI static builds leave H5_API empty. */
#ifndef H5_API
#ifdef H5_SHARED
#define H5_API __attribute__((visibility("default")))
#else
#define H5_API
#endif
#endif

/* Whether this process has its GPU worker for OpenGL ES (connecting the first time: /dev/gpu); errno says why not. */
H5_API int h5_connect(void);
/* The same for `api` (H5_GPU_API_*): a worker that has no WebGL may still have WebGPU, and the other way round. */
H5_API int h5_connect_as(int api);
/* The words of a new command `op` with `nargs` argument words and room after them for `bytes` of data (to fill
 * at h5_data(w, nargs)); NULL where the thread has no ring (no GPU, or it was lost). h5_end() puts it in. */
H5_API uint32_t *h5_begin(int op, int nargs, size_t bytes);
H5_API void h5_end(void);
/* Rings the bell and waits for the worker to answer the last command: its RESULT words, or NULL if the ring was lost. */
H5_API const uint32_t *h5_wait(void);
/* Rings the bell if anything was put in since it last rang: the worker gets on with it. 0 if the thread has no ring
 * or it was lost (the worker went, or gave it up): what was put in is not carried out. */
H5_API int h5_flush(void);
/* Identity (0 if none) and current write position of this thread's ring, and waiting until the worker has read up to
 * `pos` on that same ring (0 if the ring is gone or lost). */
H5_API uint64_t h5_ring_id(void);
H5_API uint32_t h5_pos(void);
H5_API int h5_wait_tail(uint64_t ring_id, uint32_t pos);
/* Whether the thread's ring was lost (the worker went, or gave it up): nothing it put in since will be answered. */
H5_API int h5_lost(void);
/* The thread's ring goes (h5CloseRing; the thread ends, or the process forked). */
H5_API void h5_close_ring(void);
/* Puts command `op`: `nargs` argument words from `args`, then `data` (`len` bytes; none if NULL) inline when short,
 * else by pointer, waiting for the worker to read it. Returns the answer's words if it waited, else NULL. */
H5_API const uint32_t *h5_data_cmd(int op, int nargs, const uint32_t *args, const void *data, size_t len);
/* The same for a command that answers however its data goes: its answer's words; NULL if it could not be put or the ring was lost. */
H5_API const uint32_t *h5_data_ask(int op, int nargs, const uint32_t *args, const void *data, size_t len);
/* Puts command `op` whose data is at `offset` in the bound pixel buffer (`len` bytes, where the call needs it). */
H5_API void h5_offset_cmd(int op, int nargs, const uint32_t *args, uintptr_t offset, size_t len);
/* The commands this thread has put in, ever (h5_begin). */
extern _Thread_local uint64_t h5_puts;
/* Waits while *p is `seen`, at most `ns` nanoseconds (the futex system call: a signal ends it too). */
H5_API void h5_sleep_on(volatile uint32_t *p, uint32_t seen, uint64_t ns);
/* Whether *p stops being `seen` while looked at a little (as h5_wait does before it sleeps: an awake worker answers
 * in a few microseconds, and waking from a sleep takes tens). */
H5_API int h5_spin_on(volatile uint32_t *p, uint32_t seen);

/* The first of webgpu.h's ops (src/gpu/webgpu-ops.ts's METHOD_OP; the unit tests check it): its commands keep the
 * order the program gives them across threads (ring.c). */
#define H5_ORDERED_OP 0x1000

static inline uint32_t h5_float(float f) {
  uint32_t u;
  memcpy(&u, &f, 4);
  return u;
}

/* The ops and the shared values (ring.ts, protocol.ts, commands.ts); with H5GL_DEFINE_FUNCTIONS (libGLESv2's gles2.c),
 * the GL functions that only put their command, which use the above. */
#include "commands.h"

#endif
