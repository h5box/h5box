/*
 * GLFW's modules for h5box (tools/toolchain/build-raylib.sh): GLFW's Wayland backend loads libwayland-client,
 * -cursor, -egl, libxkbcommon, libEGL and libGLESv2 by name (posix_module.c: dlopen and dlsym). In h5box they are
 * static libraries linked into the program, so this file, in posix_module.c's place, gives GLFW those modules as
 * tables of the functions it asks for by name; EGL and GLES functions come from eglGetProcAddress (its table has
 * them all). libdecor is not here: GLFW then draws no decorations itself and asks the compositor for them
 * (xdg-decoration), which h5box's display gives.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <string.h>

#include <EGL/egl.h>
#include <wayland-client.h>
#include <wayland-cursor.h>
#include <wayland-egl.h>
#include <xkbcommon/xkbcommon-compose.h>
#include <xkbcommon/xkbcommon.h>

typedef void (*GLFWproc)(void);

struct symbol {
  const char *name;
  GLFWproc f;
};

#define S(f) {#f, (GLFWproc)f}
static const struct symbol client[] = {
    S(wl_display_connect), S(wl_display_disconnect), S(wl_display_flush), S(wl_display_get_fd),
    S(wl_display_prepare_read), S(wl_display_prepare_read_queue), S(wl_display_read_events), S(wl_display_cancel_read),
    S(wl_display_dispatch_pending), S(wl_display_dispatch_queue_pending), S(wl_display_roundtrip), S(wl_display_create_queue),
    S(wl_event_queue_destroy), S(wl_proxy_add_listener), S(wl_proxy_create_wrapper), S(wl_proxy_destroy),
    S(wl_proxy_get_tag), S(wl_proxy_get_user_data), S(wl_proxy_get_version), S(wl_proxy_marshal),
    S(wl_proxy_marshal_constructor), S(wl_proxy_marshal_constructor_versioned), S(wl_proxy_marshal_flags), S(wl_proxy_set_queue),
    S(wl_proxy_set_tag), S(wl_proxy_set_user_data), S(wl_proxy_wrapper_destroy), {NULL, NULL},
};
static const struct symbol cursor[] = {
    S(wl_cursor_image_get_buffer), S(wl_cursor_theme_destroy), S(wl_cursor_theme_get_cursor), S(wl_cursor_theme_load), {NULL, NULL},
};
static const struct symbol egl_window[] = {S(wl_egl_window_create), S(wl_egl_window_destroy), S(wl_egl_window_resize), {NULL, NULL}};
static const struct symbol xkb[] = {
    S(xkb_context_new), S(xkb_context_unref), S(xkb_keymap_new_from_string), S(xkb_keymap_unref),
    S(xkb_keymap_mod_get_index), S(xkb_keymap_key_repeats), S(xkb_keymap_key_get_syms_by_level), S(xkb_state_new),
    S(xkb_state_unref), S(xkb_state_key_get_syms), S(xkb_state_update_mask), S(xkb_state_key_get_layout),
    S(xkb_state_mod_index_is_active), S(xkb_keysym_to_utf32), S(xkb_keysym_to_utf8), S(xkb_compose_table_new_from_locale),
    S(xkb_compose_table_unref), S(xkb_compose_state_new), S(xkb_compose_state_unref), S(xkb_compose_state_feed),
    S(xkb_compose_state_get_status), S(xkb_compose_state_get_one_sym), {NULL, NULL},
};
#undef S

/* EGL's and GLES's: every function the two libraries have, by eglGetProcAddress. */
static const struct symbol gl[] = {{NULL, NULL}};

void *_glfwPlatformLoadModule(const char *path) {
  if (!strcmp(path, "libwayland-client.so.0")) return (void *)client;
  if (!strcmp(path, "libwayland-cursor.so.0")) return (void *)cursor;
  if (!strcmp(path, "libwayland-egl.so.1")) return (void *)egl_window;
  if (!strcmp(path, "libxkbcommon.so.0")) return (void *)xkb;
  if (!strncmp(path, "libEGL", 6) || !strncmp(path, "libGLESv2", 9)) return (void *)gl;
  return NULL;
}

void _glfwPlatformFreeModule(void *module) { (void)module; }

/* GLFW's null platform is not built (raylib's rglfw.c does the same): it is never chosen. */
int _glfwConnectNull(int platformID, void *platform) {
  (void)platformID, (void)platform;
  return 0;
}

GLFWproc _glfwPlatformGetModuleSymbol(void *module, const char *name) {
  if (module == (void *)gl) return !strcmp(name, "eglGetProcAddress") ? (GLFWproc)eglGetProcAddress : (GLFWproc)eglGetProcAddress(name);
  for (const struct symbol *s = module; s && s->name; s++)
    if (!strcmp(s->name, name)) return s->f;
  return NULL;
}
