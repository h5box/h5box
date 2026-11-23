/*
 * wgpu-windows: two windows of one process drawn with webgpu.h through h5box's libwebgpu (docs/webgpu.md), one device,
 * a surface for each (WGPUSurfaceSourceWaylandSurface), each configured and presented on a thread of its own with Fifo:
 * each one's frames follow its own frame callbacks, and a window that is not shown does not hold the other back. The
 * main thread handles the windows' events (configure, close).
 *
 *   wgpu-windows [--frames N]
 *
 * Window 1 ("wgpu-window-1") is cleared to red (0.8, 0.2, 0.2), window 2 ("wgpu-window-2") to green (0.2, 0.6, 0.25),
 * both 320x240. Prints "window I first-frame MS" (from start), after each N frames of a window (default 60) "window I
 * frames DONE mean MS median MS" (between its last N presents) and goes on drawing; "window I closed" once its window is
 * closed (its surface let go, its thread ended: the other window goes on); exits 0 when both are. Without an adapter:
 * "no-adapter STATUS MESSAGE", exit 3.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <wayland-client.h>
#include <webgpu/webgpu.h>

#include "xdg-shell-client-protocol.h"

static struct wl_display *display;
static struct wl_compositor *compositor;
static struct xdg_wm_base *wm;
static WGPUInstance instance;
static WGPUAdapter adapter;
static WGPUDevice device;
static WGPUQueue queue;
static long frames = 60;
static double start;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

struct window {
  int n;
  double r, g, b;
  struct wl_surface *surface;
  struct xdg_surface *xs;
  struct xdg_toplevel *top;
  pthread_t thread;
  /* Set by the main thread's events, read by the window's. */
  volatile int configured, closed;
};

static struct window windows[2] = {{.n = 1, .r = 0.8, .g = 0.2, .b = 0.2}, {.n = 2, .r = 0.2, .g = 0.6, .b = 0.25}};

static void ping(void *data, struct xdg_wm_base *b, uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(b, serial);
}
static const struct xdg_wm_base_listener wm_listener = {ping};

static void global(void *data, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version) {
  (void)data, (void)version;
  if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
  else if (!strcmp(iface, xdg_wm_base_interface.name)) {
    wm = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
    xdg_wm_base_add_listener(wm, &wm_listener, NULL);
  }
}
static void global_remove(void *d, struct wl_registry *r, uint32_t name) { (void)d, (void)r, (void)name; }
static const struct wl_registry_listener registry_listener = {global, global_remove};

static void xs_configure(void *data, struct xdg_surface *s, uint32_t serial) {
  xdg_surface_ack_configure(s, serial);
  ((struct window *)data)->configured = 1;
}
static const struct xdg_surface_listener xs_listener = {xs_configure};

static void top_configure(void *d, struct xdg_toplevel *t, int32_t w, int32_t h, struct wl_array *states) { (void)d, (void)t, (void)w, (void)h, (void)states; }
static void top_close(void *data, struct xdg_toplevel *t) {
  (void)t;
  ((struct window *)data)->closed = 1;
}
static const struct xdg_toplevel_listener top_listener = {top_configure, top_close};

struct answer {
  int done;
  uint32_t status;
  void *object;
  char message[200];
};

static void keep(struct answer *a, uint32_t status, void *object, WGPUStringView m) {
  size_t len = m.data ? (m.length == WGPU_STRLEN ? strlen(m.data) : m.length) : 0;
  if (len >= sizeof a->message) len = sizeof a->message - 1;
  memcpy(a->message, m.data ? m.data : "", len);
  a->message[len] = 0;
  a->status = status;
  a->object = object;
  a->done = 1;
}
static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, a, m);
}
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *u1, void *u2) {
  (void)u2;
  keep(u1, s, d, m);
}

static void wait_for(WGPUFuture f) {
  WGPUFutureWaitInfo info = {f, 0};
  WGPUWaitStatus s;
  while ((s = wgpuInstanceWaitAny(instance, 1, &info, UINT64_MAX)) == WGPUWaitStatus_TimedOut);
  if (s != WGPUWaitStatus_Success) {
    printf("wait-error %u\n", s);
    exit(5);
  }
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

/* A window's thread: its surface, configured and presented with Fifo until the window is closed. */
static void *draw(void *data) {
  struct window *w = data;
  WGPUSurfaceSourceWaylandSurface src = {.chain = {.sType = WGPUSType_SurfaceSourceWaylandSurface}, .display = display, .surface = w->surface};
  WGPUSurface surface = wgpuInstanceCreateSurface(instance, &(WGPUSurfaceDescriptor){.nextInChain = &src.chain});
  WGPUSurfaceCapabilities caps = {0};
  wgpuSurfaceGetCapabilities(surface, adapter, &caps);
  WGPUTextureFormat format = caps.formats[0];
  wgpuSurfaceCapabilitiesFreeMembers(caps);
  wgpuSurfaceConfigure(surface, &(WGPUSurfaceConfiguration){.device = device, .format = format, .usage = WGPUTextureUsage_RenderAttachment, .width = 320,
                                                            .height = 240, .alphaMode = WGPUCompositeAlphaMode_Opaque, .presentMode = WGPUPresentMode_Fifo});
  double *times = calloc((size_t)frames, sizeof *times), last = 0;
  for (long done = 0; !w->closed; done++) {
    WGPUSurfaceTexture st;
    wgpuSurfaceGetCurrentTexture(surface, &st);
    WGPUTextureView view = wgpuTextureCreateView(st.texture, NULL);
    WGPUCommandEncoder enc = wgpuDeviceCreateCommandEncoder(device, NULL);
    WGPURenderPassColorAttachment ca = {.view = view, .depthSlice = WGPU_DEPTH_SLICE_UNDEFINED, .loadOp = WGPULoadOp_Clear, .storeOp = WGPUStoreOp_Store,
                                        .clearValue = {w->r, w->g, w->b, 1.0}};
    WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(enc, &(WGPURenderPassDescriptor){.colorAttachmentCount = 1, .colorAttachments = &ca});
    wgpuRenderPassEncoderEnd(pass);
    WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, NULL);
    wgpuQueueSubmit(queue, 1, &cb);
    wgpuSurfacePresent(surface);
    wgpuCommandBufferRelease(cb);
    wgpuRenderPassEncoderRelease(pass);
    wgpuCommandEncoderRelease(enc);
    wgpuTextureViewRelease(view);
    wgpuTextureRelease(st.texture);
    double t = now_ms();
    if (done == 0) printf("window %d first-frame %.1f\n", w->n, t - start);
    else times[(done - 1) % frames] = t - last;
    last = t;
    if (done > 0 && done % frames == 0) {
      double sum = 0;
      for (long i = 0; i < frames; i++) sum += times[i];
      qsort(times, (size_t)frames, sizeof *times, cmp);
      printf("window %d frames %ld mean %.2f median %.2f\n", w->n, done, sum / frames, times[frames / 2]);
    }
  }
  free(times);
  wgpuSurfaceUnconfigure(surface);
  wgpuSurfaceRelease(surface);
  return NULL;
}

int main(int argc, char **argv) {
  start = now_ms();
  for (int i = 1; i < argc; i++)
    if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atol(argv[++i]);
  if (frames < 1) frames = 1;
  setvbuf(stdout, NULL, _IOLBF, 0);
  display = wl_display_connect(NULL);
  if (!display) {
    fprintf(stderr, "wgpu-windows: no Wayland display\n");
    return 1;
  }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  if (!compositor || !wm) {
    fprintf(stderr, "wgpu-windows: the display has no wl_compositor or xdg_wm_base\n");
    return 1;
  }
  for (int i = 0; i < 2; i++) {
    struct window *w = &windows[i];
    char title[32];
    snprintf(title, sizeof title, "wgpu-window-%d", w->n);
    w->surface = wl_compositor_create_surface(compositor);
    w->xs = xdg_wm_base_get_xdg_surface(wm, w->surface);
    xdg_surface_add_listener(w->xs, &xs_listener, w);
    w->top = xdg_surface_get_toplevel(w->xs);
    xdg_toplevel_add_listener(w->top, &top_listener, w);
    xdg_toplevel_set_title(w->top, title);
    xdg_toplevel_set_app_id(w->top, title);
    wl_surface_commit(w->surface);
  }
  while (!windows[0].configured || !windows[1].configured)
    if (wl_display_dispatch(display) < 0) return 1;

  WGPUInstanceFeatureName timed = WGPUInstanceFeatureName_TimedWaitAny;
  instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &timed});
  struct answer a = {0}, d = {0};
  wait_for(wgpuInstanceRequestAdapter(instance, NULL, (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter, .userdata1 = &a}));
  if (a.status != WGPURequestAdapterStatus_Success) {
    printf("no-adapter %u %s\n", a.status, a.message);
    return 3;
  }
  adapter = a.object;
  wait_for(wgpuAdapterRequestDevice(adapter, NULL, (WGPURequestDeviceCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_device, .userdata1 = &d}));
  if (d.status != WGPURequestDeviceStatus_Success) {
    printf("no-device %u %s\n", d.status, d.message);
    return 4;
  }
  device = d.object;
  queue = wgpuDeviceGetQueue(device);
  for (int i = 0; i < 2; i++) pthread_create(&windows[i].thread, NULL, draw, &windows[i]);
  /* The windows' events; a closed window goes once its thread has let its surface go, the other draws on. */
  for (int left = 2; left > 0;) {
    if (wl_display_dispatch(display) < 0) return 1;
    for (int i = 0; i < 2; i++) {
      struct window *w = &windows[i];
      if (!w->closed || !w->top) continue;
      pthread_join(w->thread, NULL);
      xdg_toplevel_destroy(w->top);
      xdg_surface_destroy(w->xs);
      wl_surface_destroy(w->surface);
      w->top = NULL;
      wl_display_flush(display);
      printf("window %d closed\n", w->n);
      left--;
    }
  }
  return 0;
}
