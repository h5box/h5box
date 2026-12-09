/*
 * libEGL (docs/gui.md 3.3): EGL 1.5 for OpenGL ES 2.0 and 3.0 contexts (WebGL 2 in the process's GPU worker), on
 * Wayland (wl_egl_window, which libwayland-egl makes), surfaceless (EGL_MESA_platform_surfaceless) and with
 * pbuffers. A window surface's frames are shown from the worker's canvas: the display hears of the surface
 * through h5box's own protocol (h5box-gpu-v1.xml) and gets a buffer that stands for the canvas, which
 * eglSwapBuffers attaches and commits; with a swap interval of 1 (the default) it waits for both the frame callback
 * of the frame before (as Mesa does) and for the GPU worker to have read the previous swap on the same ring (at most
 * one frame in flight, preventing a slow GPU from building a ring backlog); with interval 0 it waits for neither.
 *
 * Where there is no GPU worker (Node, a browser without WebGL in a worker), eglInitialize fails: EGL_FALSE,
 * eglGetError() is EGL_NOT_INITIALIZED, and stderr says why once. Not here: OpenGL ES 1, OpenGL, OpenVG, contexts
 * that share objects (EGL_BAD_MATCH), pixmaps, EGLImages, and drawing into one surface while reading another.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define EGL_EGLEXT_PROTOTYPES 1
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <wayland-client.h>
#include <wayland-egl-backend.h>

#include "h5box-gpu-v1-client-protocol.h"
#include "h5gl.h"

/* WALI's long has 64 bits, its pointers 32: Khronos' Unix types (unsigned long) and Wayland's (pointers) differ, so
 * a client and the library must agree. They all take Wayland's, from egl.pc's -DWL_EGL_PLATFORM. */
_Static_assert(sizeof(EGLNativeWindowType) == sizeof(struct wl_egl_window *), "EGL's native types are Wayland's: -DWL_EGL_PLATFORM");

/* A worker has room for so many live WebGL contexts (Chromium's limit for a worker). */
#define MAX_CONTEXTS 4

struct display {
  EGLenum platform;
  struct wl_display *wl;
  int initialized;
  /* EGL's own queue on the client's connection, and h5box_gpu_v1 there (Wayland only). */
  struct wl_event_queue *queue;
  struct h5box_gpu_v1 *gpu;
  struct display *next;
};

struct config {
  EGLint id, red, green, blue, alpha, depth, stencil, samples;
};

struct context {
  int id;
  int version;
  const struct config *config;
  struct display *display;
  struct h5_gl gl;
  /* The thread it is current on (0: none). */
  pthread_t thread;
  int current;
};

struct surface {
  int id;
  EGLint type;
  const struct config *config;
  struct display *display;
  int width, height;
  /* A window's: its wl_egl_window and wl_surface (with a wrapper on EGL's queue), the display's object for it,
   * the buffer it attaches (and its size), the frame callback it waits for, the swap interval. */
  struct wl_egl_window *window;
  struct wl_surface *wl;
  struct wl_surface *wrapper;
  struct h5box_gpu_surface_v1 *gs;
  struct wl_buffer *buffer;
  int bw, bh;
  struct wl_callback *throttle;
  int interval;
  /* Ring identity and write position after the previous swap (for GPU backpressure when interval > 0). */
  uint64_t swap_ring;
  uint32_t prev_swap;
  int has_prev_swap;
  /* h5_gl_changes() when its frame was begun (eglMakeCurrent, the swap before): while it is the same, the frame is
   * not drawn into yet. */
  uint64_t begun;
  /* The wl_egl_window went (destroyed before the surface). */
  int orphan;
};

/* Red, green, blue and alpha bits, depth, stencil, samples. */
static const struct config configs[] = {
    {1, 8, 8, 8, 8, 24, 8, 0}, {2, 8, 8, 8, 0, 24, 8, 0}, {3, 8, 8, 8, 8, 0, 0, 0},
    {4, 8, 8, 8, 0, 0, 0, 0},  {5, 8, 8, 8, 8, 24, 8, 4}, {6, 8, 8, 8, 0, 24, 8, 4},
};
#define NCONFIGS (int)(sizeof configs / sizeof configs[0])

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static struct display *displays;
static int next_id;
static int live_contexts;
static _Thread_local EGLint last_error = EGL_SUCCESS;
static _Thread_local struct context *current;
static _Thread_local struct surface *current_draw;
static _Thread_local EGLenum api = EGL_OPENGL_ES_API;

static EGLBoolean fail(EGLint error) {
  last_error = error;
  return EGL_FALSE;
}

static EGLBoolean ok(void) {
  last_error = EGL_SUCCESS;
  return EGL_TRUE;
}

/* --- displays ------------------------------------------------------------------------------------------- */

static struct display *display_for(EGLenum platform, void *native) {
  pthread_mutex_lock(&lock);
  struct display *d;
  for (d = displays; d; d = d->next)
    if (d->platform == platform && d->wl == native) break;
  if (!d && (d = calloc(1, sizeof *d))) {
    d->platform = platform;
    d->wl = native;
    d->next = displays;
    displays = d;
  }
  pthread_mutex_unlock(&lock);
  return d;
}

static struct display *display_of(EGLDisplay dpy) {
  for (struct display *d = displays; d; d = d->next)
    if (d == dpy) return d;
  return NULL;
}

EGLAPI EGLDisplay EGLAPIENTRY eglGetPlatformDisplay(EGLenum platform, void *native_display, const EGLAttrib *attrib_list) {
  (void)attrib_list;
  if (platform != EGL_PLATFORM_WAYLAND_KHR && platform != EGL_PLATFORM_SURFACELESS_MESA) {
    last_error = EGL_BAD_PARAMETER;
    return EGL_NO_DISPLAY;
  }
  if (platform == EGL_PLATFORM_SURFACELESS_MESA && native_display) {
    last_error = EGL_BAD_PARAMETER;
    return EGL_NO_DISPLAY;
  }
  last_error = EGL_SUCCESS;
  return display_for(platform, native_display);
}

EGLAPI EGLDisplay EGLAPIENTRY eglGetPlatformDisplayEXT(EGLenum platform, void *native_display, const EGLint *attrib_list) {
  (void)attrib_list;
  return eglGetPlatformDisplay(platform, native_display, NULL);
}

/* A native display is a wl_display; EGL_DEFAULT_DISPLAY too has Wayland's windows, on their own connections. */
EGLAPI EGLDisplay EGLAPIENTRY eglGetDisplay(EGLNativeDisplayType display_id) {
  return eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, (void *)display_id, NULL);
}

static void global(void *data, struct wl_registry *registry, uint32_t name, const char *iface, uint32_t version) {
  (void)version;
  struct display *d = data;
  if (!strcmp(iface, h5box_gpu_v1_interface.name)) d->gpu = wl_registry_bind(registry, name, &h5box_gpu_v1_interface, 1);
}

static void global_remove(void *data, struct wl_registry *registry, uint32_t name) {
  (void)data, (void)registry, (void)name;
}

static const struct wl_registry_listener registry_listener = {global, global_remove};

/* EGL's queue on the connection of `d` (the client's), and the display's h5box_gpu_v1, if it has one. */
static void wayland(struct display *d) {
  if (d->queue || !d->wl) return;
  d->queue = wl_display_create_queue(d->wl);
  struct wl_display *wrapper = wl_proxy_create_wrapper(d->wl);
  wl_proxy_set_queue((struct wl_proxy *)wrapper, d->queue);
  struct wl_registry *registry = wl_display_get_registry(wrapper);
  wl_proxy_wrapper_destroy(wrapper);
  wl_registry_add_listener(registry, &registry_listener, d);
  wl_display_roundtrip_queue(d->wl, d->queue);
  wl_registry_destroy(registry);
}

EGLAPI EGLBoolean EGLAPIENTRY eglInitialize(EGLDisplay dpy, EGLint *major, EGLint *minor) {
  struct display *d = display_of(dpy);
  if (!d) return fail(EGL_BAD_DISPLAY);
  if (!h5_connect()) {
    static int said;
    if (!said++) fprintf(stderr, "libEGL: no GPU here (/dev/gpu: %s): OpenGL ES needs a browser page with WebGL 2 in workers\n", strerror(errno));
    return fail(EGL_NOT_INITIALIZED);
  }
  if (d->platform == EGL_PLATFORM_WAYLAND_KHR) wayland(d);
  d->initialized = 1;
  if (major) *major = 1;
  if (minor) *minor = 5;
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglTerminate(EGLDisplay dpy) {
  struct display *d = display_of(dpy);
  if (!d) return fail(EGL_BAD_DISPLAY);
  d->initialized = 0;
  return ok();
}

static struct display *initialized(EGLDisplay dpy) {
  struct display *d = display_of(dpy);
  if (!d) last_error = EGL_BAD_DISPLAY;
  else if (!d->initialized) last_error = EGL_NOT_INITIALIZED;
  return d && d->initialized ? d : NULL;
}

EGLAPI const char *EGLAPIENTRY eglQueryString(EGLDisplay dpy, EGLint name) {
  if (dpy == EGL_NO_DISPLAY && name == EGL_EXTENSIONS) {
    last_error = EGL_SUCCESS;
    return "EGL_EXT_client_extensions EGL_EXT_platform_base EGL_KHR_platform_wayland EGL_EXT_platform_wayland EGL_MESA_platform_surfaceless";
  }
  if (!initialized(dpy)) return NULL;
  last_error = EGL_SUCCESS;
  switch (name) {
  case EGL_VENDOR: return "h5box";
  case EGL_VERSION: return "1.5 h5box";
  case EGL_CLIENT_APIS: return "OpenGL_ES";
  case EGL_EXTENSIONS: return "EGL_KHR_create_context EGL_KHR_surfaceless_context EGL_KHR_get_all_proc_addresses EGL_KHR_client_get_all_proc_addresses";
  }
  last_error = EGL_BAD_PARAMETER;
  return NULL;
}

/* --- configs ---------------------------------------------------------------------------------------------- */

static const struct config *config_of(EGLConfig c) {
  for (int i = 0; i < NCONFIGS; i++)
    if (&configs[i] == c) return c;
  return NULL;
}

static EGLint attrib_of(const struct config *c, EGLint attribute, EGLBoolean *known) {
  *known = EGL_TRUE;
  switch (attribute) {
  case EGL_CONFIG_ID: return c->id;
  case EGL_RED_SIZE: return c->red;
  case EGL_GREEN_SIZE: return c->green;
  case EGL_BLUE_SIZE: return c->blue;
  case EGL_ALPHA_SIZE: return c->alpha;
  case EGL_BUFFER_SIZE: return c->red + c->green + c->blue + c->alpha;
  case EGL_DEPTH_SIZE: return c->depth;
  case EGL_STENCIL_SIZE: return c->stencil;
  case EGL_SAMPLES: return c->samples;
  case EGL_SAMPLE_BUFFERS: return c->samples ? 1 : 0;
  case EGL_RENDERABLE_TYPE: case EGL_CONFORMANT: return EGL_OPENGL_ES2_BIT | EGL_OPENGL_ES3_BIT;
  case EGL_SURFACE_TYPE: return EGL_WINDOW_BIT | EGL_PBUFFER_BIT;
  case EGL_COLOR_BUFFER_TYPE: return EGL_RGB_BUFFER;
  case EGL_CONFIG_CAVEAT: return EGL_NONE;
  /* What GL draws, the window system (the display) shows: Mesa's EGL says so too, and wgpu presents only with a config
   * that does (otherwise its gles backend finds no adapter for a window). */
  case EGL_NATIVE_RENDERABLE: return EGL_TRUE;
  case EGL_NATIVE_VISUAL_ID: return 0;
  case EGL_NATIVE_VISUAL_TYPE: return EGL_NONE;
  case EGL_LEVEL: case EGL_LUMINANCE_SIZE: case EGL_ALPHA_MASK_SIZE: return 0;
  case EGL_TRANSPARENT_TYPE: return EGL_NONE;
  case EGL_TRANSPARENT_RED_VALUE: case EGL_TRANSPARENT_GREEN_VALUE: case EGL_TRANSPARENT_BLUE_VALUE: return 0;
  case EGL_BIND_TO_TEXTURE_RGB: case EGL_BIND_TO_TEXTURE_RGBA: return EGL_FALSE;
  case EGL_MIN_SWAP_INTERVAL: return 0;
  case EGL_MAX_SWAP_INTERVAL: return 1;
  case EGL_MAX_PBUFFER_WIDTH: case EGL_MAX_PBUFFER_HEIGHT: return 8192;
  case EGL_MAX_PBUFFER_PIXELS: return 8192 * 8192;
  }
  *known = EGL_FALSE;
  return 0;
}

EGLAPI EGLBoolean EGLAPIENTRY eglGetConfigAttrib(EGLDisplay dpy, EGLConfig config, EGLint attribute, EGLint *value) {
  if (!initialized(dpy)) return EGL_FALSE;
  const struct config *c = config_of(config);
  if (!c) return fail(EGL_BAD_CONFIG);
  EGLBoolean known;
  EGLint v = attrib_of(c, attribute, &known);
  if (!known) return fail(EGL_BAD_ATTRIBUTE);
  *value = v;
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglGetConfigs(EGLDisplay dpy, EGLConfig *out, EGLint size, EGLint *num) {
  if (!initialized(dpy)) return EGL_FALSE;
  if (!num) return fail(EGL_BAD_PARAMETER);
  int n = 0;
  for (int i = 0; i < NCONFIGS && (!out || n < size); i++) {
    if (out) out[n] = (EGLConfig)&configs[i];
    n++;
  }
  *num = n;
  return ok();
}

/* Whether config `c` has what `attribs` asks (sizes are at least; ids, types and bits exact or all of). */
static int matches(const struct config *c, const EGLint *attribs) {
  for (const EGLint *a = attribs; a && a[0] != EGL_NONE; a += 2) {
    EGLint want = a[1];
    if (want == EGL_DONT_CARE) continue;
    EGLBoolean known;
    EGLint have = attrib_of(c, a[0], &known);
    switch (a[0]) {
    case EGL_RED_SIZE: case EGL_GREEN_SIZE: case EGL_BLUE_SIZE: case EGL_ALPHA_SIZE: case EGL_BUFFER_SIZE:
    case EGL_DEPTH_SIZE: case EGL_STENCIL_SIZE: case EGL_SAMPLES: case EGL_SAMPLE_BUFFERS:
      if (have < want) return 0;
      break;
    case EGL_RENDERABLE_TYPE: case EGL_SURFACE_TYPE: case EGL_CONFORMANT:
      if ((have & want) != want) return 0;
      break;
    case EGL_CONFIG_ID: case EGL_COLOR_BUFFER_TYPE: case EGL_NATIVE_RENDERABLE: case EGL_CONFIG_CAVEAT:
      if (have != want) return 0;
      break;
    case EGL_MIN_SWAP_INTERVAL: case EGL_MAX_SWAP_INTERVAL: case EGL_LEVEL:
      break;
    default:
      if (!known && want) return 0;
    }
  }
  return 1;
}

EGLAPI EGLBoolean EGLAPIENTRY eglChooseConfig(EGLDisplay dpy, const EGLint *attrib_list, EGLConfig *out, EGLint size, EGLint *num) {
  if (!initialized(dpy)) return EGL_FALSE;
  if (!num) return fail(EGL_BAD_PARAMETER);
  /* The table is in EGL's order already: fewer samples, then the rest as listed (alpha before none, then depth). */
  int n = 0;
  for (int i = 0; i < NCONFIGS; i++) {
    if (!matches(&configs[i], attrib_list)) continue;
    if (out && n < size) out[n] = (EGLConfig)&configs[i];
    if (!out || n < size) n++;
  }
  *num = n;
  return ok();
}

/* --- contexts --------------------------------------------------------------------------------------------- */

EGLAPI EGLBoolean EGLAPIENTRY eglBindAPI(EGLenum which) {
  if (which != EGL_OPENGL_ES_API) return fail(EGL_BAD_PARAMETER);
  api = which;
  return ok();
}

EGLAPI EGLenum EGLAPIENTRY eglQueryAPI(void) { return api; }

EGLAPI EGLContext EGLAPIENTRY eglCreateContext(EGLDisplay dpy, EGLConfig config, EGLContext share_context, const EGLint *attrib_list) {
  struct display *d = initialized(dpy);
  if (!d) return EGL_NO_CONTEXT;
  const struct config *c = config_of(config);
  if (!c && config != EGL_NO_CONFIG_KHR) {
    last_error = EGL_BAD_CONFIG;
    return EGL_NO_CONTEXT;
  }
  int major = 1, minor = 0;
  for (const EGLint *a = attrib_list; a && a[0] != EGL_NONE; a += 2) {
    if (a[0] == EGL_CONTEXT_MAJOR_VERSION) major = a[1];
    else if (a[0] == EGL_CONTEXT_MINOR_VERSION) minor = a[1];
  }
  /* OpenGL ES 2.0 and 3.0 are WebGL 2 (an ES 2.0 context may be a later version, as EGL allows); 1 and 3.1 on are not here. */
  if (share_context != EGL_NO_CONTEXT || major < 2 || major > 3 || (major == 3 && minor > 0) || (major == 2 && minor > 0)) {
    last_error = EGL_BAD_MATCH;
    return EGL_NO_CONTEXT;
  }
  pthread_mutex_lock(&lock);
  int room = live_contexts < MAX_CONTEXTS;
  if (room) live_contexts++;
  int id = ++next_id;
  pthread_mutex_unlock(&lock);
  if (!room) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_CONTEXT;
  }
  struct context *ctx = calloc(1, sizeof *ctx);
  if (!ctx) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_CONTEXT;
  }
  ctx->id = id;
  ctx->version = major;
  ctx->config = c ? c : &configs[0];
  ctx->display = d;
  h5_gl_init(&ctx->gl);
  const struct config *k = ctx->config;
  uint32_t bits = (k->alpha ? H5_CONTEXT_ALPHA : 0) | (k->depth ? H5_CONTEXT_DEPTH : 0) | (k->stencil ? H5_CONTEXT_STENCIL : 0) | (k->samples ? H5_CONTEXT_ANTIALIAS : 0);
  uint32_t *w = h5_begin(H5_OP_h5CreateContext, 4, 0);
  if (w) {
    w[0] = (uint32_t)id, w[1] = (uint32_t)major, w[2] = bits, w[3] = (uint32_t)k->samples;
    h5_end();
  }
  last_error = EGL_SUCCESS;
  return ctx;
}

EGLAPI EGLBoolean EGLAPIENTRY eglDestroyContext(EGLDisplay dpy, EGLContext context) {
  if (!initialized(dpy)) return EGL_FALSE;
  struct context *ctx = context;
  if (!ctx) return fail(EGL_BAD_CONTEXT);
  if (ctx == current) eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  uint32_t *w = h5_begin(H5_OP_h5DestroyContext, 1, 0);
  if (w) {
    w[0] = (uint32_t)ctx->id;
    h5_end();
  }
  h5_gl_free(&ctx->gl);
  pthread_mutex_lock(&lock);
  live_contexts--;
  pthread_mutex_unlock(&lock);
  free(ctx);
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglQueryContext(EGLDisplay dpy, EGLContext context, EGLint attribute, EGLint *value) {
  if (!initialized(dpy)) return EGL_FALSE;
  struct context *ctx = context;
  if (!ctx) return fail(EGL_BAD_CONTEXT);
  switch (attribute) {
  case EGL_CONFIG_ID: *value = ctx->config->id; break;
  case EGL_CONTEXT_CLIENT_TYPE: *value = EGL_OPENGL_ES_API; break;
  case EGL_CONTEXT_CLIENT_VERSION: *value = ctx->version; break;
  case EGL_RENDER_BUFFER: *value = EGL_BACK_BUFFER; break;
  default: return fail(EGL_BAD_ATTRIBUTE);
  }
  return ok();
}

/* --- surfaces --------------------------------------------------------------------------------------------- */

static void put_surface(int op, int n, const uint32_t *args) {
  uint32_t *w = h5_begin(op, n, 0);
  if (!w) return;
  memcpy(w, args, (size_t)n * 4);
  h5_end();
}

static void window_gone(void *data) {
  struct surface *s = data;
  s->window = NULL;
  s->orphan = 1;
}

/* The window's size now (wl_egl_window_resize): the worker's from the next frame on. */
static void follow_size(struct surface *s) {
  if (!s->window || (s->window->width == s->width && s->window->height == s->height)) return;
  s->width = s->window->width > 0 ? s->window->width : 1;
  s->height = s->window->height > 0 ? s->window->height : 1;
  put_surface(H5_OP_h5ResizeSurface, 3, (uint32_t[]){(uint32_t)s->id, (uint32_t)s->width, (uint32_t)s->height});
}

/* The wl_egl_window changed its size. As with Mesa (resize_callback in platform_wayland.c), a frame not drawn into
 * yet is that size at once: a program that resizes and then draws one frame, with no eglMakeCurrent between (eframe's
 * Glow, idle after it), draws it at the new size, not into the old one shown scaled into the new. A frame begun
 * keeps its size (resizing the canvas now would lose what is drawn), and the size is the next frame's, after the swap;
 * as is the size of a surface not current on this thread, at eglMakeCurrent. */
static void resized(struct wl_egl_window *win, void *data) {
  (void)win;
  struct surface *s = data;
  if (s != current_draw || h5_gl_changes() != s->begun) return;
  follow_size(s);
  s->begun = h5_gl_changes();
}

static EGLSurface window_surface(struct display *d, const struct config *c, struct wl_egl_window *win) {
  if (!win || !win->surface) {
    last_error = EGL_BAD_NATIVE_WINDOW;
    return EGL_NO_SURFACE;
  }
  if (win->driver_private) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SURFACE;
  }
#if WAYLAND_VERSION_MAJOR > 1 || (WAYLAND_VERSION_MAJOR == 1 && WAYLAND_VERSION_MINOR >= 23)
  /* A window may be on a connection of its own (EGL_DEFAULT_DISPLAY): EGL's display for that connection. */
  struct wl_display *wl = wl_proxy_get_display((struct wl_proxy *)win->surface);
  if (d->wl != wl) {
    d = display_for(EGL_PLATFORM_WAYLAND_KHR, wl);
    if (!d) {
      last_error = EGL_BAD_ALLOC;
      return EGL_NO_SURFACE;
    }
    wayland(d);
    d->initialized = 1;
  }
#endif
  if (!d->gpu) {
    fprintf(stderr, "libEGL: the Wayland display has no h5box_gpu_v1: no window can be drawn with OpenGL ES there\n");
    last_error = EGL_BAD_NATIVE_WINDOW;
    return EGL_NO_SURFACE;
  }
  struct surface *s = calloc(1, sizeof *s);
  if (!s) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SURFACE;
  }
  pthread_mutex_lock(&lock);
  s->id = ++next_id;
  pthread_mutex_unlock(&lock);
  s->type = EGL_WINDOW_BIT;
  s->config = c;
  s->display = d;
  s->window = win;
  s->wl = win->surface;
  s->interval = 1;
  s->width = win->width > 0 ? win->width : 1;
  s->height = win->height > 0 ? win->height : 1;
  put_surface(H5_OP_h5CreateSurface, 4, (uint32_t[]){(uint32_t)s->id, H5_SURFACE_WINDOW, (uint32_t)s->width, (uint32_t)s->height});
  s->wrapper = wl_proxy_create_wrapper(s->wl);
  wl_proxy_set_queue((struct wl_proxy *)s->wrapper, d->queue);
  s->gs = h5box_gpu_v1_get_surface(d->gpu, s->wl, (uint32_t)s->id);
  /* The display makes the surface's canvas on the page now: the context is made on it when first made current. */
  wl_display_flush(d->wl);
  win->driver_private = s;
  win->resize_callback = resized;
  win->destroy_window_callback = window_gone;
  last_error = EGL_SUCCESS;
  return s;
}

EGLAPI EGLSurface EGLAPIENTRY eglCreateWindowSurface(EGLDisplay dpy, EGLConfig config, EGLNativeWindowType win, const EGLint *attrib_list) {
  (void)attrib_list;
  struct display *d = initialized(dpy);
  if (!d) return EGL_NO_SURFACE;
  const struct config *c = config_of(config);
  if (!c) {
    last_error = EGL_BAD_CONFIG;
    return EGL_NO_SURFACE;
  }
  return window_surface(d, c, (struct wl_egl_window *)win);
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePlatformWindowSurface(EGLDisplay dpy, EGLConfig config, void *native_window, const EGLAttrib *attrib_list) {
  (void)attrib_list;
  return eglCreateWindowSurface(dpy, config, (EGLNativeWindowType)native_window, NULL);
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePlatformWindowSurfaceEXT(EGLDisplay dpy, EGLConfig config, void *native_window, const EGLint *attrib_list) {
  (void)attrib_list;
  return eglCreateWindowSurface(dpy, config, (EGLNativeWindowType)native_window, NULL);
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePbufferSurface(EGLDisplay dpy, EGLConfig config, const EGLint *attrib_list) {
  struct display *d = initialized(dpy);
  if (!d) return EGL_NO_SURFACE;
  const struct config *c = config_of(config);
  if (!c) {
    last_error = EGL_BAD_CONFIG;
    return EGL_NO_SURFACE;
  }
  int width = 0, height = 0;
  for (const EGLint *a = attrib_list; a && a[0] != EGL_NONE; a += 2) {
    if (a[0] == EGL_WIDTH) width = a[1];
    else if (a[0] == EGL_HEIGHT) height = a[1];
  }
  if (width < 0 || height < 0 || width > 8192 || height > 8192) {
    last_error = EGL_BAD_PARAMETER;
    return EGL_NO_SURFACE;
  }
  struct surface *s = calloc(1, sizeof *s);
  if (!s) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SURFACE;
  }
  pthread_mutex_lock(&lock);
  s->id = ++next_id;
  pthread_mutex_unlock(&lock);
  s->type = EGL_PBUFFER_BIT;
  s->config = c;
  s->display = d;
  s->width = width ? width : 1;
  s->height = height ? height : 1;
  put_surface(H5_OP_h5CreateSurface, 4, (uint32_t[]){(uint32_t)s->id, H5_SURFACE_PBUFFER, (uint32_t)s->width, (uint32_t)s->height});
  last_error = EGL_SUCCESS;
  return s;
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePixmapSurface(EGLDisplay dpy, EGLConfig config, EGLNativePixmapType pixmap, const EGLint *attrib_list) {
  (void)dpy, (void)config, (void)pixmap, (void)attrib_list;
  last_error = EGL_BAD_MATCH;
  return EGL_NO_SURFACE;
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePlatformPixmapSurface(EGLDisplay dpy, EGLConfig config, void *native_pixmap, const EGLAttrib *attrib_list) {
  (void)dpy, (void)config, (void)native_pixmap, (void)attrib_list;
  last_error = EGL_BAD_MATCH;
  return EGL_NO_SURFACE;
}

EGLAPI EGLSurface EGLAPIENTRY eglCreatePbufferFromClientBuffer(EGLDisplay dpy, EGLenum buftype, EGLClientBuffer buffer, EGLConfig config, const EGLint *attrib_list) {
  (void)dpy, (void)buftype, (void)buffer, (void)config, (void)attrib_list;
  last_error = EGL_BAD_PARAMETER;
  return EGL_NO_SURFACE;
}

EGLAPI EGLBoolean EGLAPIENTRY eglDestroySurface(EGLDisplay dpy, EGLSurface surface) {
  if (!initialized(dpy)) return EGL_FALSE;
  struct surface *s = surface;
  if (!s) return fail(EGL_BAD_SURFACE);
  if (s == current_draw) eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  put_surface(H5_OP_h5DestroySurface, 1, (uint32_t[]){(uint32_t)s->id});
  if (s->type == EGL_WINDOW_BIT) {
    if (s->throttle) wl_callback_destroy(s->throttle);
    if (s->buffer) wl_buffer_destroy(s->buffer);
    if (s->gs) h5box_gpu_surface_v1_destroy(s->gs);
    if (s->wrapper) wl_proxy_wrapper_destroy(s->wrapper);
    if (s->window) {
      s->window->driver_private = NULL;
      s->window->resize_callback = NULL;
      s->window->destroy_window_callback = NULL;
    }
    wl_display_flush(s->display->wl);
  }
  free(s);
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglQuerySurface(EGLDisplay dpy, EGLSurface surface, EGLint attribute, EGLint *value) {
  if (!initialized(dpy)) return EGL_FALSE;
  struct surface *s = surface;
  if (!s) return fail(EGL_BAD_SURFACE);
  switch (attribute) {
  case EGL_WIDTH: *value = s->window ? s->window->width : s->width; break;
  case EGL_HEIGHT: *value = s->window ? s->window->height : s->height; break;
  case EGL_CONFIG_ID: *value = s->config->id; break;
  case EGL_RENDER_BUFFER: *value = EGL_BACK_BUFFER; break;
  case EGL_SWAP_BEHAVIOR: *value = EGL_BUFFER_DESTROYED; break;
  case EGL_MULTISAMPLE_RESOLVE: *value = EGL_MULTISAMPLE_RESOLVE_DEFAULT; break;
  case EGL_TEXTURE_FORMAT: case EGL_TEXTURE_TARGET: *value = EGL_NO_TEXTURE; break;
  case EGL_LARGEST_PBUFFER: case EGL_MIPMAP_TEXTURE: case EGL_MIPMAP_LEVEL: *value = 0; break;
  case EGL_HORIZONTAL_RESOLUTION: case EGL_VERTICAL_RESOLUTION: case EGL_PIXEL_ASPECT_RATIO: *value = EGL_UNKNOWN; break;
  default: return fail(EGL_BAD_ATTRIBUTE);
  }
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglSurfaceAttrib(EGLDisplay dpy, EGLSurface surface, EGLint attribute, EGLint value) {
  if (!initialized(dpy)) return EGL_FALSE;
  if (!surface) return fail(EGL_BAD_SURFACE);
  /* Frames are not kept after a swap (WebGL's preserveDrawingBuffer is the context's, not the surface's). */
  if (attribute == EGL_SWAP_BEHAVIOR && value == EGL_BUFFER_DESTROYED) return ok();
  if (attribute == EGL_MIPMAP_LEVEL || attribute == EGL_MULTISAMPLE_RESOLVE) return ok();
  return fail(attribute == EGL_SWAP_BEHAVIOR ? EGL_BAD_MATCH : EGL_BAD_ATTRIBUTE);
}

EGLAPI EGLBoolean EGLAPIENTRY eglBindTexImage(EGLDisplay dpy, EGLSurface surface, EGLint buffer) {
  (void)dpy, (void)surface, (void)buffer;
  return fail(EGL_BAD_MATCH);
}

EGLAPI EGLBoolean EGLAPIENTRY eglReleaseTexImage(EGLDisplay dpy, EGLSurface surface, EGLint buffer) {
  (void)dpy, (void)surface, (void)buffer;
  return fail(EGL_BAD_MATCH);
}

/* --- current --------------------------------------------------------------------------------------------- */

EGLAPI EGLBoolean EGLAPIENTRY eglMakeCurrent(EGLDisplay dpy, EGLSurface draw, EGLSurface read, EGLContext context) {
  struct display *d = display_of(dpy);
  if (!d) return fail(EGL_BAD_DISPLAY);
  struct context *ctx = context;
  struct surface *s = draw;
  if (!ctx) {
    if (draw != EGL_NO_SURFACE || read != EGL_NO_SURFACE) return fail(EGL_BAD_MATCH);
    if (current) {
      /* Released: everything it was told on this thread is done before another thread goes on with it. */
      const uint32_t *r = NULL;
      uint32_t *w = h5_begin(H5_OP_h5MakeCurrent, 3, 0);
      if (w) {
        w[0] = w[1] = w[2] = 0;
        h5_end();
        r = h5_wait();
      }
      (void)r;
      pthread_mutex_lock(&lock);
      current->current = 0;
      pthread_mutex_unlock(&lock);
    }
    if (current_draw) current_draw->has_prev_swap = 0;
    current = NULL;
    current_draw = NULL;
    h5_current = NULL;
    return ok();
  }
  if (!d->initialized) return fail(EGL_NOT_INITIALIZED);
  if (draw != read) return fail(EGL_BAD_MATCH);
  pthread_mutex_lock(&lock);
  int busy = ctx->current && !pthread_equal(ctx->thread, pthread_self());
  pthread_mutex_unlock(&lock);
  if (busy) return fail(EGL_BAD_ACCESS);
  if (s && s->orphan) return fail(EGL_BAD_NATIVE_WINDOW);
  if (s) follow_size(s);
  uint32_t *w = h5_begin(H5_OP_h5MakeCurrent, 3, 0);
  if (!w) return fail(EGL_CONTEXT_LOST);
  w[0] = (uint32_t)ctx->id;
  w[1] = w[2] = s ? (uint32_t)s->id : 0;
  h5_end();
  const uint32_t *r = h5_wait();
  if (!r) return fail(EGL_CONTEXT_LOST);
  if (r[0]) return fail((EGLint)r[0]);
  pthread_mutex_lock(&lock);
  if (current && current != ctx) current->current = 0;
  ctx->current = 1;
  ctx->thread = pthread_self();
  pthread_mutex_unlock(&lock);
  if (current_draw) current_draw->has_prev_swap = 0;
  if (s) s->has_prev_swap = 0;
  current = ctx;
  current_draw = s;
  h5_current = &ctx->gl;
  h5_gl_current(h5_current);
  if (s) s->begun = h5_gl_changes();
  return ok();
}

EGLAPI EGLContext EGLAPIENTRY eglGetCurrentContext(void) { return current ? current : EGL_NO_CONTEXT; }
EGLAPI EGLDisplay EGLAPIENTRY eglGetCurrentDisplay(void) { return current ? current->display : EGL_NO_DISPLAY; }
EGLAPI EGLSurface EGLAPIENTRY eglGetCurrentSurface(EGLint readdraw) {
  (void)readdraw;
  return current_draw ? current_draw : EGL_NO_SURFACE;
}

EGLAPI EGLint EGLAPIENTRY eglGetError(void) {
  EGLint e = last_error;
  last_error = EGL_SUCCESS;
  return e;
}

EGLAPI EGLBoolean EGLAPIENTRY eglReleaseThread(void) {
  if (current) eglMakeCurrent(current->display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglWaitClient(void) {
  if (current) glFinish();
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglWaitGL(void) { return eglWaitClient(); }

EGLAPI EGLBoolean EGLAPIENTRY eglWaitNative(EGLint engine) {
  (void)engine;
  return ok();
}

/* --- frames ----------------------------------------------------------------------------------------------- */

static void frame_done(void *data, struct wl_callback *callback, uint32_t time) {
  (void)time;
  struct surface *s = data;
  if (s->throttle == callback) s->throttle = NULL;
  wl_callback_destroy(callback);
}

static const struct wl_callback_listener frame_listener = {frame_done};

EGLAPI EGLBoolean EGLAPIENTRY eglSwapInterval(EGLDisplay dpy, EGLint interval) {
  if (!initialized(dpy)) return EGL_FALSE;
  if (!current_draw) return fail(EGL_BAD_SURFACE);
  current_draw->interval = interval < 0 ? 0 : interval > 1 ? 1 : interval;
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglSwapBuffers(EGLDisplay dpy, EGLSurface surface) {
  struct display *d = initialized(dpy);
  if (!d) return EGL_FALSE;
  struct surface *s = surface;
  if (!s || s != current_draw) return fail(EGL_BAD_SURFACE);
  if (s->type != EGL_WINDOW_BIT) return ok();
  if (s->orphan) return fail(EGL_BAD_NATIVE_WINDOW);
  struct display *sd = s->display;
  /* Swap interval 1: the display's frame callback of the frame before first (its next frame on the page),
   * and wait for the previous swap to finish on the GPU worker so a slow GPU cannot build an unbounded ring backlog. */
  while (s->throttle)
    if (wl_display_dispatch_queue(sd->wl, sd->queue) < 0) return fail(EGL_CONTEXT_LOST);
  if (s->interval > 0 && s->has_prev_swap && s->swap_ring && s->swap_ring == h5_ring_id()) {
    if (!h5_wait_tail(s->swap_ring, s->prev_swap)) return fail(EGL_CONTEXT_LOST);
  }
  uint32_t *w = h5_begin(H5_OP_h5Swap, 1, 0);
  if (!w) return fail(EGL_CONTEXT_LOST);
  w[0] = (uint32_t)s->id;
  h5_end();
  if (!h5_flush()) return fail(EGL_CONTEXT_LOST);
  s->prev_swap = h5_pos();
  s->swap_ring = h5_ring_id();
  s->has_prev_swap = s->swap_ring != 0;
  /* The buffer that stands for the canvas, at the size the frame was drawn at. */
  if (!s->buffer || s->bw != s->width || s->bh != s->height) {
    struct wl_buffer *old = s->buffer;
    s->buffer = h5box_gpu_surface_v1_create_buffer(s->gs, s->width, s->height);
    s->bw = s->width;
    s->bh = s->height;
    if (old) wl_buffer_destroy(old);
  }
  if (s->interval > 0) {
    s->throttle = wl_surface_frame(s->wrapper);
    wl_callback_add_listener(s->throttle, &frame_listener, s);
  }
  int dx = s->window ? s->window->dx : 0, dy = s->window ? s->window->dy : 0;
  wl_surface_attach(s->wl, s->buffer, dx, dy);
  /* A surface of an older wl_compositor (GLFW binds 3) has no damage_buffer: the whole surface then. */
  if (wl_proxy_get_version((struct wl_proxy *)s->wl) >= WL_SURFACE_DAMAGE_BUFFER_SINCE_VERSION)
    wl_surface_damage_buffer(s->wl, 0, 0, INT32_MAX, INT32_MAX);
  else
    wl_surface_damage(s->wl, 0, 0, INT32_MAX, INT32_MAX);
  wl_surface_commit(s->wl);
  if (s->window) {
    s->window->attached_width = s->bw;
    s->window->attached_height = s->bh;
    s->window->dx = s->window->dy = 0;
  }
  wl_display_flush(sd->wl);
  /* A size the window was given meanwhile is the next frame's. */
  follow_size(s);
  s->begun = h5_gl_changes();
  return ok();
}

EGLAPI EGLBoolean EGLAPIENTRY eglCopyBuffers(EGLDisplay dpy, EGLSurface surface, EGLNativePixmapType target) {
  (void)dpy, (void)surface, (void)target;
  return fail(EGL_BAD_NATIVE_PIXMAP);
}

/* --- syncs and images (EGL 1.5): a fence is done once everything before it is (glFinish) --------------------- */

struct sync {
  EGLenum type;
};

EGLAPI EGLSync EGLAPIENTRY eglCreateSync(EGLDisplay dpy, EGLenum type, const EGLAttrib *attrib_list) {
  (void)attrib_list;
  if (!initialized(dpy)) return EGL_NO_SYNC;
  if (type != EGL_SYNC_FENCE) {
    last_error = EGL_BAD_ATTRIBUTE;
    return EGL_NO_SYNC;
  }
  if (!current) {
    last_error = EGL_BAD_MATCH;
    return EGL_NO_SYNC;
  }
  struct sync *sync = calloc(1, sizeof *sync);
  if (!sync) {
    last_error = EGL_BAD_ALLOC;
    return EGL_NO_SYNC;
  }
  sync->type = type;
  last_error = EGL_SUCCESS;
  return sync;
}

EGLAPI EGLBoolean EGLAPIENTRY eglDestroySync(EGLDisplay dpy, EGLSync sync) {
  if (!initialized(dpy)) return EGL_FALSE;
  if (!sync) return fail(EGL_BAD_PARAMETER);
  free(sync);
  return ok();
}

EGLAPI EGLint EGLAPIENTRY eglClientWaitSync(EGLDisplay dpy, EGLSync sync, EGLint flags, EGLTime timeout) {
  (void)flags, (void)timeout;
  if (!initialized(dpy)) return EGL_FALSE;
  if (!sync) {
    last_error = EGL_BAD_PARAMETER;
    return EGL_FALSE;
  }
  if (current) glFinish();
  last_error = EGL_SUCCESS;
  return EGL_CONDITION_SATISFIED;
}

EGLAPI EGLBoolean EGLAPIENTRY eglWaitSync(EGLDisplay dpy, EGLSync sync, EGLint flags) {
  (void)flags;
  if (!initialized(dpy)) return EGL_FALSE;
  return sync ? ok() : fail(EGL_BAD_PARAMETER);
}

EGLAPI EGLBoolean EGLAPIENTRY eglGetSyncAttrib(EGLDisplay dpy, EGLSync sync, EGLint attribute, EGLAttrib *value) {
  if (!initialized(dpy)) return EGL_FALSE;
  struct sync *s = sync;
  if (!s) return fail(EGL_BAD_PARAMETER);
  switch (attribute) {
  case EGL_SYNC_TYPE: *value = s->type; break;
  case EGL_SYNC_STATUS: *value = EGL_SIGNALED; break;
  case EGL_SYNC_CONDITION: *value = EGL_SYNC_PRIOR_COMMANDS_COMPLETE; break;
  default: return fail(EGL_BAD_ATTRIBUTE);
  }
  return ok();
}

EGLAPI EGLImage EGLAPIENTRY eglCreateImage(EGLDisplay dpy, EGLContext ctx, EGLenum target, EGLClientBuffer buffer, const EGLAttrib *attrib_list) {
  (void)dpy, (void)ctx, (void)target, (void)buffer, (void)attrib_list;
  last_error = EGL_BAD_PARAMETER;
  return EGL_NO_IMAGE;
}

EGLAPI EGLBoolean EGLAPIENTRY eglDestroyImage(EGLDisplay dpy, EGLImage image) {
  (void)dpy, (void)image;
  return fail(EGL_BAD_PARAMETER);
}
