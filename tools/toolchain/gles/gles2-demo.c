/*
 * gles2-demo: a window drawn with OpenGL ES 2.0 through h5box's EGL and GLES (docs/gui.md OpenGL ES → WebGL 2 桥与命令环): a triangle that
 * turns, textured with a checkerboard, over a background whose colour a key press changes. For the display's tests
 * and for measuring:
 *
 *   gles2-demo [--frames N] [--size WxH] [--interval 0|1] [--es 2|3] [--pbuffer] [--bench N] [--compositor 1-4]
 *              [--resize WxH]
 *
 * Prints a line for each thing that happens: "gl VERSION | RENDERER", "first-frame MS" (from start to the first
 * eglSwapBuffers), "pixel R G B A" (the middle of the first frame, read back), "configure W H", "key CODE",
 * "key-to-frame MS" (from a key press arriving to the end of the frame that shows it), "error 0xE" for a GL error,
 * and after N frames (default: until closed) "frames N mean MS median MS p95 MS" (the time between swaps), then
 * exits 0; "close" and exit 0 when the window is closed. --pbuffer draws one frame into a pbuffer, prints its
 * pixel and exits (no window: EGL's surfaceless and pbuffer paths). --bench N first times N glUniform4f calls put
 * into the ring and carried out, the ring's round trip (glFinish) and glGetError's, then what the library answers
 * itself ("bench N put NS end-to-end NS round-trip US p90 US glGetError US glGetError-again US glGetIntegerv-local US
 * glGetIntegerv-asked US"). --compositor N binds wl_compositor at version N (default 4), as clients that bind an
 * older one (GLFW: 3) do. --resize WxH resizes the wl_egl_window with no eglMakeCurrent after it, as eframe does:
 * right before the second frame (it is drawn at WxH), then back to the first size once the third is drawn into (it
 * keeps WxH, the fourth has the first size); after each of the three swaps it prints "resize CASE W H attached AW AH"
 * (CASE before-drawing, while-drawing, next; W H the window's size, AW AH the buffer's, wl_egl_window_get_attached_size).
 * Without a GPU (eglInitialize fails) it prints "no-gpu" and exits 3.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <math.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GLES2/gl2.h>
#include <wayland-client.h>
#include <wayland-egl.h>

#include "xdg-shell-client-protocol.h"

static struct wl_compositor *compositor;
static struct xdg_wm_base *wm;
static struct wl_seat *seat;
static int width = 320, height = 240;
/* The version of wl_compositor bound (--compositor; GLFW binds 3, whose surfaces have no damage_buffer). */
static uint32_t compositor_version = 4;
static int configured, closed, resized;
static double key_at = -1;
static int key_count;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

static void ping(void *data, struct xdg_wm_base *b, uint32_t serial) {
  (void)data;
  xdg_wm_base_pong(b, serial);
}
static const struct xdg_wm_base_listener wm_listener = {ping};

static void key_keymap(void *d, struct wl_keyboard *k, uint32_t format, int32_t fd, uint32_t size) {
  (void)d, (void)k, (void)format, (void)size;
  close(fd);
}
static void key_enter(void *d, struct wl_keyboard *k, uint32_t serial, struct wl_surface *s, struct wl_array *keys) { (void)d, (void)k, (void)serial, (void)s, (void)keys; }
static void key_leave(void *d, struct wl_keyboard *k, uint32_t serial, struct wl_surface *s) { (void)d, (void)k, (void)serial, (void)s; }
static void key_key(void *d, struct wl_keyboard *k, uint32_t serial, uint32_t time, uint32_t key, uint32_t state) {
  (void)d, (void)k, (void)serial, (void)time;
  if (state != WL_KEYBOARD_KEY_STATE_PRESSED) return;
  printf("key %u\n", key);
  fflush(stdout);
  key_at = now_ms();
  key_count++;
}
static void key_modifiers(void *d, struct wl_keyboard *k, uint32_t serial, uint32_t dep, uint32_t lat, uint32_t lock, uint32_t group) {
  (void)d, (void)k, (void)serial, (void)dep, (void)lat, (void)lock, (void)group;
}
static void key_repeat(void *d, struct wl_keyboard *k, int32_t rate, int32_t delay) { (void)d, (void)k, (void)rate, (void)delay; }
static const struct wl_keyboard_listener key_listener = {key_keymap, key_enter, key_leave, key_key, key_modifiers, key_repeat};

static void seat_caps(void *d, struct wl_seat *s, uint32_t caps) {
  (void)d;
  static struct wl_keyboard *kb;
  if ((caps & WL_SEAT_CAPABILITY_KEYBOARD) && !kb) {
    kb = wl_seat_get_keyboard(s);
    wl_keyboard_add_listener(kb, &key_listener, NULL);
  }
}
static void seat_name(void *d, struct wl_seat *s, const char *name) { (void)d, (void)s, (void)name; }
static const struct wl_seat_listener seat_listener = {seat_caps, seat_name};

static void global(void *data, struct wl_registry *r, uint32_t name, const char *iface, uint32_t version) {
  (void)data;
  if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, compositor_version);
  else if (!strcmp(iface, xdg_wm_base_interface.name)) {
    wm = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
    xdg_wm_base_add_listener(wm, &wm_listener, NULL);
  } else if (!strcmp(iface, wl_seat_interface.name)) {
    seat = wl_registry_bind(r, name, &wl_seat_interface, version < 5 ? version : 5);
    wl_seat_add_listener(seat, &seat_listener, NULL);
  }
}
static void global_remove(void *d, struct wl_registry *r, uint32_t name) { (void)d, (void)r, (void)name; }
static const struct wl_registry_listener registry_listener = {global, global_remove};

static void xs_configure(void *d, struct xdg_surface *s, uint32_t serial) {
  (void)d;
  xdg_surface_ack_configure(s, serial);
  configured = 1;
}
static const struct xdg_surface_listener xs_listener = {xs_configure};

static void top_configure(void *d, struct xdg_toplevel *t, int32_t w, int32_t h, struct wl_array *states) {
  (void)d, (void)t, (void)states;
  if (w > 0 && h > 0 && (w != width || h != height)) {
    width = w;
    height = h;
    resized = 1;
  }
}
static void top_close(void *d, struct xdg_toplevel *t) {
  (void)d, (void)t;
  closed = 1;
}
static const struct xdg_toplevel_listener top_listener = {top_configure, top_close};

static const char *vs_src =
    "attribute vec2 pos;\n"
    "attribute vec2 uv;\n"
    "uniform mat2 turn;\n"
    "varying vec2 v_uv;\n"
    "void main() { v_uv = uv; gl_Position = vec4(turn * pos, 0.0, 1.0); }\n";
static const char *fs_src =
    "precision mediump float;\n"
    "varying vec2 v_uv;\n"
    "uniform sampler2D tex;\n"
    "uniform vec4 tint;\n"
    "void main() { gl_FragColor = texture2D(tex, v_uv) * tint; }\n";

static GLuint shader(GLenum type, const char *src) {
  GLuint s = glCreateShader(type);
  glShaderSource(s, 1, &src, NULL);
  glCompileShader(s);
  GLint ok = 0;
  glGetShaderiv(s, GL_COMPILE_STATUS, &ok);
  if (!ok) {
    char log[1024];
    glGetShaderInfoLog(s, sizeof log, NULL, log);
    fprintf(stderr, "gles2-demo: shader: %s\n", log);
    exit(1);
  }
  return s;
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

static void check(const char *where) {
  GLenum e = glGetError();
  if (e) printf("error 0x%x %s\n", e, where);
}

int main(int argc, char **argv) {
  long frames = -1, bench = 0;
  int interval = 1, es = 2, pbuffer = 0, resize_w = 0, resize_h = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atol(argv[++i]);
    else if (!strcmp(argv[i], "--bench") && i + 1 < argc) bench = atol(argv[++i]);
    else if (!strcmp(argv[i], "--size") && i + 1 < argc) sscanf(argv[++i], "%dx%d", &width, &height);
    else if (!strcmp(argv[i], "--interval") && i + 1 < argc) interval = atoi(argv[++i]);
    else if (!strcmp(argv[i], "--es") && i + 1 < argc) es = atoi(argv[++i]);
    else if (!strcmp(argv[i], "--pbuffer")) pbuffer = 1;
    else if (!strcmp(argv[i], "--resize") && i + 1 < argc && sscanf(argv[i + 1], "%dx%d", &resize_w, &resize_h) == 2 && resize_w > 0 && resize_h > 0) i++;
    else if (!strcmp(argv[i], "--compositor") && i + 1 < argc && atoi(argv[i + 1]) >= 1 && atoi(argv[i + 1]) <= 4) compositor_version = (uint32_t)atoi(argv[++i]);
    else {
      fprintf(stderr, "usage: gles2-demo [--frames N] [--size WxH] [--interval 0|1] [--es 2|3] [--pbuffer] [--bench N] [--compositor 1-4] [--resize WxH]\n");
      return 2;
    }
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  double start = now_ms();
  struct wl_display *display = NULL;
  EGLDisplay egl;
  if (pbuffer) egl = eglGetPlatformDisplay(EGL_PLATFORM_SURFACELESS_MESA, EGL_DEFAULT_DISPLAY, NULL);
  else {
    display = wl_display_connect(NULL);
    if (!display) {
      fprintf(stderr, "gles2-demo: no Wayland display\n");
      return 1;
    }
    egl = eglGetPlatformDisplay(EGL_PLATFORM_WAYLAND_KHR, display, NULL);
  }
  if (!eglInitialize(egl, NULL, NULL)) {
    printf("no-gpu 0x%x\n", eglGetError());
    return 3;
  }
  EGLint attribs[] = {EGL_RED_SIZE, 8, EGL_GREEN_SIZE, 8, EGL_BLUE_SIZE, 8, EGL_ALPHA_SIZE, 0, EGL_RENDERABLE_TYPE, EGL_OPENGL_ES2_BIT,
                      EGL_SURFACE_TYPE, pbuffer ? EGL_PBUFFER_BIT : EGL_WINDOW_BIT, EGL_NONE};
  EGLConfig config;
  EGLint n = 0;
  if (!eglChooseConfig(egl, attribs, &config, 1, &n) || n < 1) {
    fprintf(stderr, "gles2-demo: no config\n");
    return 1;
  }
  EGLint ctx_attribs[] = {EGL_CONTEXT_MAJOR_VERSION, es, EGL_NONE};
  EGLContext ctx = eglCreateContext(egl, config, EGL_NO_CONTEXT, ctx_attribs);
  if (ctx == EGL_NO_CONTEXT) {
    fprintf(stderr, "gles2-demo: eglCreateContext: 0x%x\n", eglGetError());
    return 1;
  }

  struct wl_surface *surface = NULL;
  struct wl_egl_window *window = NULL;
  struct xdg_toplevel *top = NULL;
  EGLSurface egl_surface;
  if (pbuffer) {
    EGLint pb[] = {EGL_WIDTH, width, EGL_HEIGHT, height, EGL_NONE};
    egl_surface = eglCreatePbufferSurface(egl, config, pb);
  } else {
    struct wl_registry *registry = wl_display_get_registry(display);
    wl_registry_add_listener(registry, &registry_listener, NULL);
    wl_display_roundtrip(display);
    if (!compositor || !wm) {
      fprintf(stderr, "gles2-demo: the display has no wl_compositor or xdg_wm_base\n");
      return 1;
    }
    surface = wl_compositor_create_surface(compositor);
    struct xdg_surface *xs = xdg_wm_base_get_xdg_surface(wm, surface);
    xdg_surface_add_listener(xs, &xs_listener, NULL);
    top = xdg_surface_get_toplevel(xs);
    xdg_toplevel_add_listener(top, &top_listener, NULL);
    xdg_toplevel_set_title(top, "gles2-demo");
    xdg_toplevel_set_app_id(top, "gles2-demo");
    wl_surface_commit(surface);
    while (!configured)
      if (wl_display_dispatch(display) < 0) return 1;
    window = wl_egl_window_create(surface, width, height);
    egl_surface = eglCreateWindowSurface(egl, config, (EGLNativeWindowType)window, NULL);
  }
  if (egl_surface == EGL_NO_SURFACE || !eglMakeCurrent(egl, egl_surface, egl_surface, ctx)) {
    fprintf(stderr, "gles2-demo: no surface or eglMakeCurrent: 0x%x\n", eglGetError());
    return 1;
  }
  eglSwapInterval(egl, interval);
  printf("gl %s | %s\n", glGetString(GL_VERSION), glGetString(GL_RENDERER));

  GLuint prog = glCreateProgram();
  glAttachShader(prog, shader(GL_VERTEX_SHADER, vs_src));
  glAttachShader(prog, shader(GL_FRAGMENT_SHADER, fs_src));
  glBindAttribLocation(prog, 0, "pos");
  glBindAttribLocation(prog, 1, "uv");
  glLinkProgram(prog);
  GLint linked = 0;
  glGetProgramiv(prog, GL_LINK_STATUS, &linked);
  if (!linked) {
    fprintf(stderr, "gles2-demo: the program did not link\n");
    return 1;
  }
  glUseProgram(prog);
  GLint turn = glGetUniformLocation(prog, "turn"), tint = glGetUniformLocation(prog, "tint");
  glUniform1i(glGetUniformLocation(prog, "tex"), 0);

  /* A triangle in a buffer; its texture is 256 x 256 (256 KiB: it goes by pointer, the worker reads it here). */
  static const GLfloat verts[] = {0.0f, 0.8f, 0.5f, 1.0f, -0.7f, -0.6f, 0.0f, 0.0f, 0.7f, -0.6f, 1.0f, 0.0f};
  GLuint vbo;
  glGenBuffers(1, &vbo);
  glBindBuffer(GL_ARRAY_BUFFER, vbo);
  glBufferData(GL_ARRAY_BUFFER, sizeof verts, verts, GL_STATIC_DRAW);
  glVertexAttribPointer(0, 2, GL_FLOAT, GL_FALSE, 16, (void *)0);
  glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, 16, (void *)8);
  glEnableVertexAttribArray(0);
  glEnableVertexAttribArray(1);
  static uint8_t checker[256 * 256 * 4];
  for (int y = 0; y < 256; y++)
    for (int x = 0; x < 256; x++) {
      uint8_t *p = &checker[(y * 256 + x) * 4];
      int on = ((x >> 5) ^ (y >> 5)) & 1;
      p[0] = on ? 255 : 255, p[1] = on ? 255 : 200, p[2] = on ? 255 : 0, p[3] = 255;
    }
  GLuint tex;
  glGenTextures(1, &tex);
  glBindTexture(GL_TEXTURE_2D, tex);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
  glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
  glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, 256, 256, 0, GL_RGBA, GL_UNSIGNED_BYTE, checker);
  check("setup");

  if (bench > 0) {
    /* The cost of a command: N glUniform4f put into the ring (the program's side), then waited for to be carried out
     * (end to end, glFinish); and the round trip of a call that answers (glGetError), its median. */
    double t0 = now_ms();
    for (long i = 0; i < bench; i++) glUniform4f(tint, 1.0f, (float)(i & 1), 1.0f, 1.0f);
    double t1 = now_ms();
    glFinish();
    double t2 = now_ms();
    /* The ring's own round trip (glFinish: nothing for WebGL to do), and glGetError's (WebGL's getError is a round
     * trip of its own to the browser's GPU process). */
    double rt[201], err[201];
    for (int i = 0; i < 201; i++) {
      double a = now_ms();
      glFinish();
      double b = now_ms();
      glGetError();
      rt[i] = b - a;
      err[i] = now_ms() - b;
    }
    /* What the library answers itself: glGetError with nothing put in since it said none, glGetIntegerv of a pname of
     * its snapshot asked again; and one of no snapshot's (a round trip each time). */
    double again[201], snap[201], asked[201];
    GLint v[4];
    for (int i = 0; i < 201; i++) {
      glFinish();
      glGetError();
      double a = now_ms();
      glGetError();
      double b = now_ms();
      glGetIntegerv(GL_VIEWPORT, v);
      double c = now_ms();
      glGetIntegerv(GL_VIEWPORT, v);
      double d = now_ms();
      glGetIntegerv(GL_IMPLEMENTATION_COLOR_READ_FORMAT, v);
      again[i] = b - a, snap[i] = d - c, asked[i] = now_ms() - d;
    }
    qsort(rt, 201, sizeof rt[0], cmp);
    qsort(err, 201, sizeof err[0], cmp);
    qsort(again, 201, sizeof again[0], cmp);
    qsort(snap, 201, sizeof snap[0], cmp);
    qsort(asked, 201, sizeof asked[0], cmp);
    printf("bench %ld put %.1f ns end-to-end %.1f ns round-trip %.1f us p90 %.1f us glGetError %.1f us"
           " glGetError-again %.2f us glGetIntegerv-local %.2f us glGetIntegerv-asked %.1f us\n",
           bench, (t1 - t0) * 1e6 / bench, (t2 - t0) * 1e6 / bench, rt[100] * 1e3, rt[180] * 1e3, err[100] * 1e3, again[100] * 1e3, snap[100] * 1e3, asked[100] * 1e3);
  }

  /* Backgrounds a key press steps through. */
  static const GLfloat backgrounds[][3] = {{0.0f, 0.25f, 0.5f}, {0.5f, 0.0f, 0.25f}, {0.0f, 0.5f, 0.0f}};
  double *times = frames > 0 ? calloc((size_t)frames, sizeof *times) : NULL;
  double last = 0;
  long done = 0;
  int seen_keys = 0;
  const int first_w = width, first_h = height;
  for (;;) {
    if (display) {
      /* What came on the connection, without waiting for it (the frames are paced by eglSwapBuffers). */
      while (wl_display_prepare_read(display) != 0) wl_display_dispatch_pending(display);
      wl_display_flush(display);
      struct pollfd pfd = {wl_display_get_fd(display), POLLIN, 0};
      if (poll(&pfd, 1, 0) > 0) wl_display_read_events(display);
      else wl_display_cancel_read(display);
      if (wl_display_dispatch_pending(display) < 0) return 1;
      if (closed) {
        printf("close\n");
        return 0;
      }
      if (resized) {
        resized = 0;
        wl_egl_window_resize(window, width, height, 0, 0);
        printf("configure %d %d\n", width, height);
      }
    }
    const char *resize_case = NULL;
    if (window && resize_w > 0 && done >= 1 && done <= 3) {
      resize_case = done == 1 ? "before-drawing" : done == 2 ? "while-drawing" : "next";
      if (done == 1) {
        width = resize_w, height = resize_h;
        wl_egl_window_resize(window, width, height, 0, 0);
      }
    }
    int w = width, h = height;
    glViewport(0, 0, w, h);
    const GLfloat *bg = backgrounds[key_count % 3];
    glClearColor(bg[0], bg[1], bg[2], 1.0f);
    glClear(GL_COLOR_BUFFER_BIT);
    if (resize_case && done == 2) {
      width = first_w, height = first_h;
      wl_egl_window_resize(window, width, height, 0, 0);
    }
    double a = done * 0.03;
    GLfloat m[4] = {(GLfloat)cos(a), (GLfloat)sin(a), (GLfloat)-sin(a), (GLfloat)cos(a)};
    glUniformMatrix2fv(turn, 1, GL_FALSE, m);
    glUniform4f(tint, 1.0f, 1.0f, 1.0f, 1.0f);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    if (done == 0) {
      uint8_t px[4] = {0};
      glReadPixels(w / 2, h / 2, 1, 1, GL_RGBA, GL_UNSIGNED_BYTE, px);
      printf("pixel %d %d %d %d\n", px[0], px[1], px[2], px[3]);
      check("frame");
      if (pbuffer) return 0;
    }
    if (!eglSwapBuffers(egl, egl_surface)) {
      fprintf(stderr, "gles2-demo: eglSwapBuffers: 0x%x\n", eglGetError());
      return 1;
    }
    double t = now_ms();
    if (resize_case) {
      int aw = 0, ah = 0;
      wl_egl_window_get_attached_size(window, &aw, &ah);
      printf("resize %s %d %d attached %d %d\n", resize_case, width, height, aw, ah);
    }
    if (done == 0) printf("first-frame %.1f\n", t - start);
    if (key_at >= 0 && seen_keys != key_count) {
      printf("key-to-frame %.2f\n", t - key_at);
      seen_keys = key_count;
      key_at = -1;
    }
    if (times && done > 0 && done <= frames) times[done - 1] = t - last;
    last = t;
    done++;
    if (frames > 0 && done > frames) {
      qsort(times, (size_t)frames, sizeof *times, cmp);
      double sum = 0;
      for (long i = 0; i < frames; i++) sum += times[i];
      printf("frames %ld mean %.2f median %.2f p95 %.2f\n", frames, sum / frames, times[frames / 2], times[(long)(frames * 0.95)]);
      return 0;
    }
  }
}
