/*
 * h5box's libwebgpu (docs/webgpu.md): webgpu.h on the browser's WebGPU. A call becomes a command in the thread's ring
 * (tools/toolchain/gles/ring.c), which the process's GPU worker carries out (src/gpu/webgpu.ts); the worker answers
 * futures in the process's event ring, which the library reads when it waits or processes events. What the parts of
 * the library share.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#ifndef H5WGPU_H
#define H5WGPU_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

#include <webgpu/webgpu.h>

#include "h5ring.h"

/* Every object starts so: its id (the worker knows it by it), its references. */
struct h5w_object {
  uint32_t id;
  uint32_t refs;
  uint32_t type;
};

/* A struct's member as the walker puts it in a stream (wgpu-gen.h has the tables). */
struct h5w_member {
  uint8_t kind, elem;
  uint16_t ref;
  uint32_t offset, count;
};
struct h5w_struct {
  const struct h5w_member *members;
  uint32_t size;
  uint32_t sType;
};

/* A stream of words being made: a command's arguments that are not all of fixed size. */
struct h5w_buf {
  uint32_t *w;
  size_t n, cap;
  int failed;
};

static inline uint32_t h5w_id(const void *o) { return o ? ((const struct h5w_object *)o)->id : 0; }
static inline uint32_t h5w_f32(float f) { return h5_float(f); }
static inline void h5w_put64(uint32_t *w, const void *v, size_t n) {
  (void)n;
  memcpy(w, v, 8);
}

/* A new id: objects and futures alike. */
uint32_t h5w_new_id(void);
/* A new object of `type` (H5W_T_*), `size` bytes (zeroed, one reference); NULL if out of memory. */
struct h5w_object *h5w_make(int type, size_t size);
void h5w_add_ref(struct h5w_object *o);
void h5w_release(struct h5w_object *o);
/* The thread's stream, empty. */
struct h5w_buf *h5w_stream(void);
void h5w_word(struct h5w_buf *b, uint32_t w);
/* Puts value `p` of kind `kind` (H5W_K_*; `ref`: its struct) in the stream; an array: `count` elements from `p`. */
void h5w_put_value(struct h5w_buf *b, int kind, int ref, const void *p);
void h5w_put_array(struct h5w_buf *b, int elem, int ref, const void *p, size_t count);
/* Puts command `op`: `nwords` words, then the stream (inline when short, else by pointer: it waits for the worker). */
void h5w_send(int op, int nwords, const uint32_t *words, struct h5w_buf *b);

/* A surface (surface.c makes it on a wl_surface). */
struct h5w_wl;
struct h5w_surface {
  struct h5w_object o;
  struct h5w_wl *wl;
  /* The configuration (wgpuSurfaceConfigure): 0 for none. */
  int configured;
  WGPUTextureFormat format;
  WGPUTextureUsage usage;
  uint32_t width, height;
  WGPUPresentMode present_mode;
};

/* What surface.c does for wgpu.c (set by wgpuInstanceCreateSurface: a program that makes no surface links no Wayland). */
struct h5w_wl_ops {
  /* Presents a frame: with Fifo, first waits for the frame before to be shown; then `send` (the command), then attach,
   * damage and commit. 0 if the window cannot be drawn (no display that shows the GPU worker's canvases). */
  int (*present)(struct h5w_surface *s, void (*send)(struct h5w_surface *s));
  void (*destroy)(struct h5w_surface *s);
};
extern const struct h5w_wl_ops *h5w_wl;
/* wgpu.c's half of wgpuInstanceCreateSurface: a new surface, and the command for surface `s` of `instance`. */
struct h5w_surface *h5w_surface_new(void);
/* Its key in the display (h5box_gpu_v1.get_surface): EGL's surfaces' keys have not its high bit. */
uint32_t h5w_surface_key(const struct h5w_surface *s);
void h5w_surface_made(WGPUInstance instance, struct h5w_surface *s, WGPUSurfaceDescriptor const *descriptor);
/* Whether this process has its GPU worker for WebGPU; why not (for messages). */
int h5w_connected(void);
const char *h5w_why_not(void);

#endif
