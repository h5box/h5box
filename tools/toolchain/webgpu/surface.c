/*
 * h5box's libwebgpu: surfaces on Wayland (WGPUSurfaceSourceWaylandSurface), as its EGL does (gles/egl.c): the display
 * hears of the surface through h5box_gpu_v1 (gles/h5box-gpu-v1.xml) and gives the process's GPU worker a canvas for
 * it; each present attaches a buffer that stands for that canvas and commits. With Fifo, a present first waits for
 * the frame callback of the one before (the page's next frame). Its own object file: a program that makes no surface
 * links no Wayland.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include <wayland-client.h>

#include "h5box-gpu-v1-client-protocol.h"
#include "h5wgpu.h"

struct h5w_wl {
  struct wl_display *display;
  /* The library's queue on the program's connection, and the display's h5box_gpu_v1 there. */
  struct wl_event_queue *queue;
  struct h5box_gpu_v1 *gpu;
  struct wl_surface *surface;
  /* The surface on the library's queue (its frame callbacks come there). */
  struct wl_surface *wrapper;
  struct h5box_gpu_surface_v1 *gs;
  /* The buffer that stands for the canvas, and its size. */
  struct wl_buffer *buffer;
  uint32_t bw, bh;
  struct wl_callback *throttle;
};

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *iface, uint32_t version) {
  (void)version;
  struct h5w_wl *w = data;
  if (!strcmp(iface, h5box_gpu_v1_interface.name)) w->gpu = wl_registry_bind(registry, name, &h5box_gpu_v1_interface, 1);
}

static void global_remove(void *data, struct wl_registry *registry, uint32_t name) { (void)data, (void)registry, (void)name; }

static const struct wl_registry_listener registry_listener = {global, global_remove};

static void frame_done(void *data, struct wl_callback *callback, uint32_t time) {
  (void)time;
  struct h5w_wl *w = data;
  if (w->throttle == callback) w->throttle = NULL;
  wl_callback_destroy(callback);
}

static const struct wl_callback_listener frame_listener = {frame_done};

static int present(struct h5w_surface *s, void (*send)(struct h5w_surface *s)) {
  struct h5w_wl *w = s->wl;
  if (!w || !w->gs) return 0;
  /* Fifo: the frame before is on the page first. */
  while (w->throttle)
    if (wl_display_dispatch_queue(w->display, w->queue) < 0) return 0;
  send(s);
  if (!w->buffer || w->bw != s->width || w->bh != s->height) {
    struct wl_buffer *old = w->buffer;
    w->buffer = h5box_gpu_surface_v1_create_buffer(w->gs, (int32_t)s->width, (int32_t)s->height);
    w->bw = s->width, w->bh = s->height;
    if (old) wl_buffer_destroy(old);
  }
  if (s->present_mode == WGPUPresentMode_Fifo || s->present_mode == WGPUPresentMode_FifoRelaxed || s->present_mode == WGPUPresentMode_Undefined) {
    w->throttle = wl_surface_frame(w->wrapper);
    wl_callback_add_listener(w->throttle, &frame_listener, w);
  }
  wl_surface_attach(w->surface, w->buffer, 0, 0);
  /* A surface of an older wl_compositor has no damage_buffer: the whole surface then. */
  if (wl_proxy_get_version((struct wl_proxy *)w->surface) >= WL_SURFACE_DAMAGE_BUFFER_SINCE_VERSION)
    wl_surface_damage_buffer(w->surface, 0, 0, INT32_MAX, INT32_MAX);
  else
    wl_surface_damage(w->surface, 0, 0, INT32_MAX, INT32_MAX);
  wl_surface_commit(w->surface);
  wl_display_flush(w->display);
  return 1;
}

static void destroy(struct h5w_surface *s) {
  struct h5w_wl *w = s->wl;
  if (!w) return;
  if (w->throttle) wl_callback_destroy(w->throttle);
  if (w->buffer) wl_buffer_destroy(w->buffer);
  if (w->gs) h5box_gpu_surface_v1_destroy(w->gs);
  if (w->gpu) h5box_gpu_v1_destroy(w->gpu);
  if (w->wrapper) wl_proxy_wrapper_destroy(w->wrapper);
  wl_display_flush(w->display);
  if (w->queue) wl_event_queue_destroy(w->queue);
  free(w);
  s->wl = NULL;
}

static const struct h5w_wl_ops ops = {present, destroy};

WGPU_EXPORT WGPUSurface wgpuInstanceCreateSurface(WGPUInstance instance, WGPUSurfaceDescriptor const *descriptor) {
  const WGPUSurfaceSourceWaylandSurface *src = NULL;
  for (const WGPUChainedStruct *c = descriptor ? descriptor->nextInChain : NULL; c; c = c->next)
    if (c->sType == WGPUSType_SurfaceSourceWaylandSurface) src = (const WGPUSurfaceSourceWaylandSurface *)c;
  if (!src || !src->display || !src->surface) {
    fprintf(stderr, "libwebgpu: a surface is made on a Wayland surface here (WGPUSurfaceSourceWaylandSurface)\n");
    return NULL;
  }
  struct h5w_surface *s = h5w_surface_new();
  if (!s) return NULL;
  h5w_wl = &ops;
  /* No GPU worker: a surface all the same (the program hears why when it asks for an adapter). */
  if (!h5w_connected()) return (WGPUSurface)s;
  struct h5w_wl *w = calloc(1, sizeof *w);
  if (!w) return (WGPUSurface)s;
  s->wl = w;
  w->display = src->display;
  w->surface = src->surface;
  w->queue = wl_display_create_queue(w->display);
  struct wl_display *wrapper = wl_proxy_create_wrapper(w->display);
  wl_proxy_set_queue((struct wl_proxy *)wrapper, w->queue);
  struct wl_registry *registry = wl_display_get_registry(wrapper);
  wl_proxy_wrapper_destroy(wrapper);
  wl_registry_add_listener(registry, &registry_listener, w);
  wl_display_roundtrip_queue(w->display, w->queue);
  wl_registry_destroy(registry);
  if (!w->gpu) {
    fprintf(stderr, "libwebgpu: the Wayland display has no h5box_gpu_v1: no window can be drawn with WebGPU there\n");
    return (WGPUSurface)s;
  }
  w->wrapper = wl_proxy_create_wrapper(w->surface);
  wl_proxy_set_queue((struct wl_proxy *)w->wrapper, w->queue);
  /* The display makes the surface's canvas on the page now, for the worker: a key of WebGPU's (EGL's have not the bit). */
  w->gs = h5box_gpu_v1_get_surface(w->gpu, w->surface, h5w_surface_key(s));
  wl_display_flush(w->display);
  h5w_surface_made(instance, s, descriptor);
  return (WGPUSurface)s;
}
