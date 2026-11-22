/*
 * eglut's native part on Wayland for h5box's display: xdg-shell windows, the keyboard by evdev key codes, no
 * libdecor (mesa-demos' own eglut_wayland.c needs it, and its plugins). With mesa-demos' eglut.c (MIT) it runs
 * the EGL demos, es2gears among them (tools/toolchain/build-gles.sh). Escape quits (eglut's default), the arrow
 * keys are eglut's special keys, closing the window exits 0.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include <wayland-client.h>
#include <wayland-egl.h>

#include "eglutint.h"
#include "xdg-shell-client-protocol.h"

static struct wl_display *display;
static struct wl_compositor *compositor;
static struct xdg_wm_base *wm;
static struct wl_surface *surface;
static struct xdg_surface *xsurface;
static struct xdg_toplevel *toplevel;
static int configured, closed, width, height, resized;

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
  struct eglut_window *win = _eglut->current;
  if (state != WL_KEYBOARD_KEY_STATE_PRESSED || !win) return;
  /* evdev's KEY_ESC, KEY_UP, KEY_LEFT, KEY_RIGHT, KEY_DOWN. */
  int special = key == 103 ? EGLUT_KEY_UP : key == 105 ? EGLUT_KEY_LEFT : key == 106 ? EGLUT_KEY_RIGHT : key == 108 ? EGLUT_KEY_DOWN : 0;
  if (key == 1 && win->keyboard_cb) win->keyboard_cb(27);
  else if (special && win->special_cb) win->special_cb(special);
  _eglut->redisplay = 1;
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
  if (!strcmp(iface, wl_compositor_interface.name)) compositor = wl_registry_bind(r, name, &wl_compositor_interface, 4);
  else if (!strcmp(iface, xdg_wm_base_interface.name)) {
    wm = wl_registry_bind(r, name, &xdg_wm_base_interface, 1);
    xdg_wm_base_add_listener(wm, &wm_listener, NULL);
  } else if (!strcmp(iface, wl_seat_interface.name)) {
    struct wl_seat *seat = wl_registry_bind(r, name, &wl_seat_interface, version < 5 ? version : 5);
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

void _eglutNativeInitDisplay(void) {
  display = wl_display_connect(_eglut->display_name);
  if (!display) _eglutFatal("failed to connect to the Wayland display");
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  if (!compositor || !wm) _eglutFatal("the Wayland display has no wl_compositor or xdg_wm_base");
  _eglut->native_dpy = (EGLNativeDisplayType)display;
  _eglut->surface_type = EGL_WINDOW_BIT;
}

void _eglutNativeFiniDisplay(void) {
  wl_display_disconnect(display);
}

void _eglutNativeInitWindow(struct eglut_window *win, const char *title, int x, int y, int w, int h) {
  (void)x, (void)y;
  width = w;
  height = h;
  surface = wl_compositor_create_surface(compositor);
  xsurface = xdg_wm_base_get_xdg_surface(wm, surface);
  xdg_surface_add_listener(xsurface, &xs_listener, NULL);
  toplevel = xdg_surface_get_toplevel(xsurface);
  xdg_toplevel_add_listener(toplevel, &top_listener, NULL);
  xdg_toplevel_set_title(toplevel, title);
  xdg_toplevel_set_app_id(toplevel, title);
  wl_surface_commit(surface);
  while (!configured)
    if (wl_display_dispatch(display) < 0) _eglutFatal("the Wayland display went");
  resized = 0;
  win->native.u.window = (EGLNativeWindowType)wl_egl_window_create(surface, width, height);
  win->native.width = width;
  win->native.height = height;
}

void _eglutNativeFiniWindow(struct eglut_window *win) {
  wl_egl_window_destroy((struct wl_egl_window *)win->native.u.window);
  xdg_toplevel_destroy(toplevel);
  xdg_surface_destroy(xsurface);
  wl_surface_destroy(surface);
}

void _eglutNativeEventLoop(void) {
  struct eglut_window *win = _eglut->current;
  for (;;) {
    /* What came, without waiting: eglSwapBuffers paces the frames (its swap interval of 1). */
    while (wl_display_prepare_read(display) != 0) wl_display_dispatch_pending(display);
    wl_display_flush(display);
    struct pollfd pfd = {wl_display_get_fd(display), POLLIN, 0};
    if (poll(&pfd, 1, _eglut->idle_cb || _eglut->redisplay ? 0 : -1) > 0) wl_display_read_events(display);
    else wl_display_cancel_read(display);
    if (wl_display_dispatch_pending(display) < 0) _eglutFatal("the Wayland display went");
    if (closed) exit(0);
    if (resized) {
      resized = 0;
      wl_egl_window_resize((struct wl_egl_window *)win->native.u.window, width, height, 0, 0);
      win->native.width = width;
      win->native.height = height;
      if (win->reshape_cb) win->reshape_cb(width, height);
      _eglut->redisplay = 1;
    }
    if (_eglut->idle_cb) _eglut->idle_cb();
    if (_eglut->redisplay) {
      _eglut->redisplay = 0;
      if (win->display_cb) win->display_cb();
      eglSwapBuffers(_eglut->dpy, win->surface);
    }
  }
}
