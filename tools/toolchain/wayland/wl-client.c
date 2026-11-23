/*
 * wl-client: a Wayland client on libwayland-client, for the display's tests (docs/display.md). It does what the
 * Python client of tests/integration/display-cases.ts does, through the library:
 *
 *   wl-client TITLE APP_ID WIDTH HEIGHT RRGGBB [--frames N] [--bad] [--scale N] [--resize] [--maximize]
 *             [--copy TEXT] [--paste] [--text-input]
 *
 * Connects to $XDG_RUNTIME_DIR/$WAYLAND_DISPLAY, makes a toplevel window whose wl_shm buffer (a memfd it maps)
 * holds four quadrants: red, green, blue and RRGGBB; answers configures, and prints what it is sent, a line each,
 * until the window is closed ("close", exit 0). Lines: "keymap FORMAT SIZE FIRST-WORD" (the keymap read through a
 * private mapping, as toolkits read it), "repeat RATE DELAY", "modifiers DEPRESSED LATCHED LOCKED GROUP",
 * "configure W H STATES" (maximized, fullscreen, resizing, activated, joined by commas; "-" for none), "mapped",
 * "pointer enter X Y", "pointer leave", "pointer motion X Y",
 * "button B S", "axis A V", "discrete A V", "keyboard enter", "keyboard leave", "key K S", "release",
 * "surface enter". --frames N: then asks for N frame callbacks one after another and prints "frames N MS".
 * --bad: once mapped, asks for a buffer scale of 0, which the protocol forbids, and prints the error the
 * display answers with ("error INTERFACE ID CODE", exit 1). --scale N: a buffer N times the size, with
 * wl_surface.set_buffer_scale(N). --resize: draws the quadrants again at the size a configure asks for (not 0) and
 * prints "drawn W H". --maximize: once mapped, asks to be maximized (xdg_toplevel.set_maximized). --copy TEXT: once
 * it has the keyboard, sets the selection (wl_data_device) to a source of text/plain;charset=utf-8 that writes TEXT
 * ("sent TYPE"; "cancelled" once replaced). --paste: reads each selection it is offered as that type and prints
 * "paste TEXT", or "selection none". --text-input: a text input (zwp_text_input_v3), enabled at each enter with the
 * content type terminal and a cursor rectangle of 2 × 18 at (X, 20), X 10 at first and 10 more for each character
 * committed (sent again after the done that answers its commit): "ti enter", "ti leave", "preedit TEXT BEGIN END"
 * (TEXT in double quotes), "commit TEXT", "done SERIAL".
 *
 * Built with the Wayland client stack (tools/toolchain/build-wayland.sh); h5box's, Apache-2.0 OR MIT.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#include <wayland-client.h>

#include "text-input-unstable-v3-client-protocol.h"
#include "xdg-shell-client-protocol.h"

static struct wl_compositor *compositor;
static struct wl_shm *shm;
static struct wl_seat *seat;
static struct wl_output *output;
static struct xdg_wm_base *wm_base;
static struct wl_data_device_manager *data_manager;
static struct wl_display *display;
static struct wl_surface *surface;
static struct xdg_surface *xdg_surface;
static int configured;
static int mapped;
static int closed;
static int resize, scale = 1;
static uint32_t rgb;
/* The size a configure asked for (0: the client's), and the size drawn. */
static int asked_width, asked_height, drawn_width, drawn_height;
static const char *copy_text;
static int paste;
static struct zwp_text_input_manager_v3 *text_input_manager;

static void fail(const char *what) {
  fprintf(stderr, "wl-client: %s: %s\n", what, strerror(errno));
  exit(2);
}

/* --- the registry --------------------------------------------------------------------------------------------- */

static uint32_t up_to(uint32_t offered, uint32_t wanted) {
  return offered < wanted ? offered : wanted;
}

static void registry_global(void *data, struct wl_registry *registry, uint32_t name, const char *interface,
                            uint32_t version) {
  if (strcmp(interface, wl_compositor_interface.name) == 0)
    compositor = wl_registry_bind(registry, name, &wl_compositor_interface, up_to(version, 4));
  else if (strcmp(interface, wl_shm_interface.name) == 0)
    shm = wl_registry_bind(registry, name, &wl_shm_interface, 1);
  else if (strcmp(interface, wl_seat_interface.name) == 0)
    seat = wl_registry_bind(registry, name, &wl_seat_interface, up_to(version, 5));
  else if (strcmp(interface, wl_output_interface.name) == 0)
    output = wl_registry_bind(registry, name, &wl_output_interface, up_to(version, 3));
  else if (strcmp(interface, xdg_wm_base_interface.name) == 0)
    wm_base = wl_registry_bind(registry, name, &xdg_wm_base_interface, 1);
  else if (strcmp(interface, wl_data_device_manager_interface.name) == 0)
    data_manager = wl_registry_bind(registry, name, &wl_data_device_manager_interface, up_to(version, 3));
  else if (strcmp(interface, zwp_text_input_manager_v3_interface.name) == 0)
    text_input_manager = wl_registry_bind(registry, name, &zwp_text_input_manager_v3_interface, 1);
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {}

static const struct wl_registry_listener registry_listener = {registry_global, registry_global_remove};

static void wm_base_ping(void *data, struct xdg_wm_base *base, uint32_t serial) {
  xdg_wm_base_pong(base, serial);
}

static const struct xdg_wm_base_listener wm_base_listener = {wm_base_ping};

/* --- the window ----------------------------------------------------------------------------------------------- */

static void surface_enter(void *data, struct wl_surface *s, struct wl_output *o) {
  printf("surface enter\n");
}

static void surface_leave(void *data, struct wl_surface *s, struct wl_output *o) {}

static void surface_preferred_buffer_scale(void *data, struct wl_surface *s, int32_t factor) {}

static void surface_preferred_buffer_transform(void *data, struct wl_surface *s, uint32_t transform) {}

static const struct wl_surface_listener surface_listener = {surface_enter, surface_leave,
                                                            surface_preferred_buffer_scale,
                                                            surface_preferred_buffer_transform};

static struct wl_buffer *quadrants(int width, int height, uint32_t rgb);

static void xdg_surface_configure(void *data, struct xdg_surface *x, uint32_t serial) {
  xdg_surface_ack_configure(x, serial);
  configured = 1;
  if (!mapped) return;
  if (resize && asked_width > 0 && asked_height > 0 && (asked_width != drawn_width || asked_height != drawn_height)) {
    drawn_width = asked_width;
    drawn_height = asked_height;
    wl_surface_attach(surface, quadrants(drawn_width * scale, drawn_height * scale, rgb), 0, 0);
    wl_surface_damage_buffer(surface, 0, 0, drawn_width * scale, drawn_height * scale);
    wl_surface_commit(surface);
    printf("drawn %d %d\n", drawn_width, drawn_height);
  } else
    wl_surface_commit(surface);
}

static const struct xdg_surface_listener xdg_surface_listener = {xdg_surface_configure};

static void toplevel_configure(void *data, struct xdg_toplevel *t, int32_t width, int32_t height,
                               struct wl_array *states) {
  static const char *const names[] = {"?", "maximized", "fullscreen", "resizing", "activated"};
  char list[128] = "";
  uint32_t *state;
  wl_array_for_each(state, states) {
    if (list[0]) strcat(list, ",");
    strcat(list, *state < 5 ? names[*state] : "?");
  }
  printf("configure %d %d %s\n", width, height, list[0] ? list : "-");
  asked_width = width;
  asked_height = height;
}

static void toplevel_close(void *data, struct xdg_toplevel *t) {
  printf("close\n");
  closed = 1;
}

static void toplevel_configure_bounds(void *data, struct xdg_toplevel *t, int32_t width, int32_t height) {}

static void toplevel_wm_capabilities(void *data, struct xdg_toplevel *t, struct wl_array *capabilities) {}

static const struct xdg_toplevel_listener toplevel_listener = {toplevel_configure, toplevel_close,
                                                               toplevel_configure_bounds, toplevel_wm_capabilities};

static void buffer_release(void *data, struct wl_buffer *buffer) {
  printf("release\n");
  if (resize) wl_buffer_destroy(buffer);
}

static const struct wl_buffer_listener buffer_listener = {buffer_release};

/* A buffer of width × height pixels in four quadrants: red, green, blue and rgb (released: destroyed). */
static struct wl_buffer *quadrants(int width, int height, uint32_t rgb) {
  int stride = width * 4;
  int size = stride * height;
  int fd = memfd_create("wl-buffer", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  if (fd < 0) fail("memfd_create");
  if (ftruncate(fd, size) < 0) fail("ftruncate");
  uint32_t *px = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (px == MAP_FAILED) fail("mmap");
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++) {
      uint32_t c = y < height / 2 ? (x < width / 2 ? 0xff0000 : 0x00ff00) : (x < width / 2 ? 0x0000ff : rgb);
      px[y * width + x] = 0xff000000 | c;
    }
  }
  struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, size);
  close(fd);
  struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, width, height, stride, WL_SHM_FORMAT_ARGB8888);
  wl_shm_pool_destroy(pool);
  wl_buffer_add_listener(buffer, &buffer_listener, NULL);
  return buffer;
}

/* --- the seat --------------------------------------------------------------------------------------------------- */

static void pointer_enter(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *s, wl_fixed_t x,
                          wl_fixed_t y) {
  printf("pointer enter %.1f %.1f\n", wl_fixed_to_double(x), wl_fixed_to_double(y));
}

static void pointer_leave(void *data, struct wl_pointer *p, uint32_t serial, struct wl_surface *s) {
  printf("pointer leave\n");
}

static void pointer_motion(void *data, struct wl_pointer *p, uint32_t time, wl_fixed_t x, wl_fixed_t y) {
  printf("pointer motion %.1f %.1f\n", wl_fixed_to_double(x), wl_fixed_to_double(y));
}

static void pointer_button(void *data, struct wl_pointer *p, uint32_t serial, uint32_t time, uint32_t button,
                           uint32_t state) {
  printf("button %u %u\n", button, state);
}

static void pointer_axis(void *data, struct wl_pointer *p, uint32_t time, uint32_t axis, wl_fixed_t value) {
  printf("axis %u %.1f\n", axis, wl_fixed_to_double(value));
}

static void pointer_frame(void *data, struct wl_pointer *p) {}

static void pointer_axis_source(void *data, struct wl_pointer *p, uint32_t source) {}

static void pointer_axis_stop(void *data, struct wl_pointer *p, uint32_t time, uint32_t axis) {}

static void pointer_axis_discrete(void *data, struct wl_pointer *p, uint32_t axis, int32_t discrete) {
  printf("discrete %u %d\n", axis, discrete);
}

static void pointer_axis_value120(void *data, struct wl_pointer *p, uint32_t axis, int32_t value120) {}

static void pointer_axis_relative_direction(void *data, struct wl_pointer *p, uint32_t axis, uint32_t direction) {}

static const struct wl_pointer_listener pointer_listener = {
    pointer_enter,       pointer_leave,     pointer_motion,        pointer_button,
    pointer_axis,        pointer_frame,     pointer_axis_source,   pointer_axis_stop,
    pointer_axis_discrete, pointer_axis_value120, pointer_axis_relative_direction};

static void keyboard_keymap(void *data, struct wl_keyboard *k, uint32_t format, int32_t fd, uint32_t size) {
  char first[16] = "-";
  if (size > 0) {
    char *map = mmap(NULL, size, PROT_READ, MAP_PRIVATE, fd, 0);
    if (map == MAP_FAILED) fail("mmap of the keymap");
    sscanf(map, "%15s", first);
    munmap(map, size);
  }
  close(fd);
  printf("keymap %u %u %s\n", format, size, first);
}

/* --- the clipboard --------------------------------------------------------------------------------------------- */

#define TEXT_TYPE "text/plain;charset=utf-8"

static struct wl_data_device *data_device;
static struct wl_data_offer *offered;
static int offered_text;

static void source_target(void *data, struct wl_data_source *s, const char *type) {}

static void source_send(void *data, struct wl_data_source *s, const char *type, int32_t fd) {
  for (size_t at = 0, n = strlen(copy_text); at < n;) {
    ssize_t w = write(fd, copy_text + at, n - at);
    if (w <= 0) break;
    at += w;
  }
  close(fd);
  printf("sent %s\n", type);
}

static void source_cancelled(void *data, struct wl_data_source *s) {
  printf("cancelled\n");
  wl_data_source_destroy(s);
}

static void source_dnd(void *data, struct wl_data_source *s) {}

static void source_action(void *data, struct wl_data_source *s, uint32_t action) {}

static const struct wl_data_source_listener source_listener = {source_target, source_send, source_cancelled,
                                                               source_dnd, source_dnd, source_action};

static void offer_offer(void *data, struct wl_data_offer *o, const char *type) {
  if (o == offered && strcmp(type, TEXT_TYPE) == 0) offered_text = 1;
}

static void offer_actions(void *data, struct wl_data_offer *o, uint32_t actions) {}

static const struct wl_data_offer_listener offer_listener = {offer_offer, offer_actions, offer_actions};

static void device_data_offer(void *data, struct wl_data_device *d, struct wl_data_offer *o) {
  offered = o;
  offered_text = 0;
  wl_data_offer_add_listener(o, &offer_listener, NULL);
}

static void device_enter(void *data, struct wl_data_device *d, uint32_t serial, struct wl_surface *s, wl_fixed_t x,
                         wl_fixed_t y, struct wl_data_offer *o) {}

static void device_leave(void *data, struct wl_data_device *d) {}

static void device_motion(void *data, struct wl_data_device *d, uint32_t time, wl_fixed_t x, wl_fixed_t y) {}

static void device_drop(void *data, struct wl_data_device *d) {}

/* The selection: read now (the request flushed first), until the source closes the pipe. */
static void device_selection(void *data, struct wl_data_device *d, struct wl_data_offer *o) {
  static struct wl_data_offer *last;
  if (last && last != o) wl_data_offer_destroy(last);
  last = o;
  if (!o) {
    printf("selection none\n");
    return;
  }
  if (!paste || !offered_text) return;
  int p[2];
  if (pipe2(p, O_CLOEXEC) < 0) fail("pipe2");
  wl_data_offer_receive(o, TEXT_TYPE, p[1]);
  close(p[1]);
  wl_display_flush(display);
  size_t len = 0, cap = 4096;
  char *text = malloc(cap);
  for (ssize_t r; (r = read(p[0], text + len, cap - len - 1)) > 0;) {
    len += r;
    if (cap - len < 2) text = realloc(text, cap *= 2);
  }
  close(p[0]);
  text[len] = 0;
  printf("paste %s\n", text);
  free(text);
}

static const struct wl_data_device_listener device_listener = {device_data_offer, device_enter, device_leave,
                                                               device_motion, device_drop, device_selection};

static void keyboard_enter(void *data, struct wl_keyboard *k, uint32_t serial, struct wl_surface *s,
                           struct wl_array *keys) {
  printf("keyboard enter\n");
  static int copied;
  if (copy_text && data_device && !copied) {
    copied = 1;
    struct wl_data_source *source = wl_data_device_manager_create_data_source(data_manager);
    wl_data_source_add_listener(source, &source_listener, NULL);
    wl_data_source_offer(source, TEXT_TYPE);
    wl_data_device_set_selection(data_device, source, serial);
  }
}

static void keyboard_leave(void *data, struct wl_keyboard *k, uint32_t serial, struct wl_surface *s) {
  printf("keyboard leave\n");
}

static void keyboard_key(void *data, struct wl_keyboard *k, uint32_t serial, uint32_t time, uint32_t key,
                         uint32_t state) {
  printf("key %u %u\n", key, state);
}

static void keyboard_modifiers(void *data, struct wl_keyboard *k, uint32_t serial, uint32_t depressed,
                               uint32_t latched, uint32_t locked, uint32_t group) {
  printf("modifiers %u %u %u %u\n", depressed, latched, locked, group);
}

static void keyboard_repeat_info(void *data, struct wl_keyboard *k, int32_t rate, int32_t delay) {
  printf("repeat %d %d\n", rate, delay);
}

static const struct wl_keyboard_listener keyboard_listener = {keyboard_keymap, keyboard_enter,     keyboard_leave,
                                                              keyboard_key,    keyboard_modifiers, keyboard_repeat_info};

/* --- text input ----------------------------------------------------------------------------------------------- */

/* The cursor's x as last sent and as it is now; the commits made (what a done's serial counts). */
static int32_t ti_sent = -1, ti_x = 10;
static uint32_t ti_commits;

static void ti_commit(struct zwp_text_input_v3 *ti) {
  zwp_text_input_v3_set_cursor_rectangle(ti, ti_x, 20, 2, 18);
  zwp_text_input_v3_commit(ti);
  ti_sent = ti_x;
  ti_commits++;
}

static void ti_enter(void *data, struct zwp_text_input_v3 *ti, struct wl_surface *s) {
  printf("ti enter\n");
  zwp_text_input_v3_enable(ti);
  zwp_text_input_v3_set_content_type(ti, ZWP_TEXT_INPUT_V3_CONTENT_HINT_NONE, ZWP_TEXT_INPUT_V3_CONTENT_PURPOSE_TERMINAL);
  ti_commit(ti);
}

static void ti_leave(void *data, struct zwp_text_input_v3 *ti, struct wl_surface *s) {
  printf("ti leave\n");
}

static void ti_preedit(void *data, struct zwp_text_input_v3 *ti, const char *text, int32_t begin, int32_t end) {
  printf("preedit \"%s\" %d %d\n", text ? text : "", begin, end);
}

/* The characters of UTF-8 `text` (its bytes that do not continue one). */
static int32_t characters(const char *text) {
  int32_t n = 0;
  for (; *text; text++) n += (*text & 0xc0) != 0x80;
  return n;
}

static void ti_commit_string(void *data, struct zwp_text_input_v3 *ti, const char *text) {
  printf("commit \"%s\"\n", text ? text : "");
  if (text) ti_x += 10 * characters(text);
}

static void ti_delete(void *data, struct zwp_text_input_v3 *ti, uint32_t before, uint32_t after) {
  printf("delete %u %u\n", before, after);
}

static void ti_done(void *data, struct zwp_text_input_v3 *ti, uint32_t serial) {
  printf("done %u\n", serial);
  if (serial == ti_commits && ti_x != ti_sent) ti_commit(ti);
}

static const struct zwp_text_input_v3_listener text_input_listener = {ti_enter, ti_leave, ti_preedit, ti_commit_string,
                                                                      ti_delete, ti_done};

/* --- frames ----------------------------------------------------------------------------------------------------- */

static int frame_done;

static void frame_callback_done(void *data, struct wl_callback *cb, uint32_t time) {
  frame_done = 1;
  wl_callback_destroy(cb);
}

static const struct wl_callback_listener frame_listener = {frame_callback_done};

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

/* Dispatches until the display is gone; on a protocol error, prints it and exits 1. */
static void dispatch(struct wl_display *display) {
  if (wl_display_dispatch(display) != -1) return;
  const struct wl_interface *iface = NULL;
  uint32_t id = 0;
  int err = wl_display_get_error(display);
  if (err == EPROTO) {
    uint32_t code = wl_display_get_protocol_error(display, &iface, &id);
    printf("error %s %u %u\n", iface ? iface->name : "?", id, code);
    exit(1);
  }
  printf("eof\n");
  exit(2);
}

int main(int argc, char **argv) {
  if (argc < 6) {
    fprintf(stderr, "usage: wl-client TITLE APP_ID WIDTH HEIGHT RRGGBB [--frames N] [--bad] [--scale N] [--resize] [--maximize]"
                    " [--copy TEXT] [--paste] [--text-input]\n");
    return 2;
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  const char *title = argv[1], *app_id = argv[2];
  int width = atoi(argv[3]), height = atoi(argv[4]);
  rgb = strtoul(argv[5], NULL, 16);
  int frames = 0, bad = 0, maximize = 0, text_input = 0;
  for (int i = 6; i < argc; i++) {
    if (strcmp(argv[i], "--frames") == 0 && i + 1 < argc) frames = atoi(argv[++i]);
    else if (strcmp(argv[i], "--scale") == 0 && i + 1 < argc) scale = atoi(argv[++i]);
    else if (strcmp(argv[i], "--copy") == 0 && i + 1 < argc) copy_text = argv[++i];
    else if (strcmp(argv[i], "--bad") == 0) bad = 1;
    else if (strcmp(argv[i], "--resize") == 0) resize = 1;
    else if (strcmp(argv[i], "--maximize") == 0) maximize = 1;
    else if (strcmp(argv[i], "--paste") == 0) paste = 1;
    else if (strcmp(argv[i], "--text-input") == 0) text_input = 1;
  }

  display = wl_display_connect(NULL);
  if (!display) fail("wl_display_connect");
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  if (!compositor || !shm || !seat || !output || !wm_base) {
    fprintf(stderr, "wl-client: a global is missing\n");
    return 2;
  }
  xdg_wm_base_add_listener(wm_base, &wm_base_listener, NULL);
  wl_pointer_add_listener(wl_seat_get_pointer(seat), &pointer_listener, NULL);
  wl_keyboard_add_listener(wl_seat_get_keyboard(seat), &keyboard_listener, NULL);
  if ((copy_text || paste) && data_manager) {
    data_device = wl_data_device_manager_get_data_device(data_manager, seat);
    wl_data_device_add_listener(data_device, &device_listener, NULL);
  }
  if (text_input && text_input_manager)
    zwp_text_input_v3_add_listener(zwp_text_input_manager_v3_get_text_input(text_input_manager, seat), &text_input_listener,
                                   NULL);

  surface = wl_compositor_create_surface(compositor);
  wl_surface_add_listener(surface, &surface_listener, NULL);
  xdg_surface = xdg_wm_base_get_xdg_surface(wm_base, surface);
  xdg_surface_add_listener(xdg_surface, &xdg_surface_listener, NULL);
  struct xdg_toplevel *toplevel = xdg_surface_get_toplevel(xdg_surface);
  xdg_toplevel_add_listener(toplevel, &toplevel_listener, NULL);
  xdg_toplevel_set_title(toplevel, title);
  xdg_toplevel_set_app_id(toplevel, app_id);
  wl_surface_commit(surface);
  while (!configured) dispatch(display);

  drawn_width = width;
  drawn_height = height;
  struct wl_buffer *buffer = quadrants(width * scale, height * scale, rgb);
  if (scale != 1) wl_surface_set_buffer_scale(surface, scale);
  wl_surface_attach(surface, buffer, 0, 0);
  wl_surface_damage_buffer(surface, 0, 0, width * scale, height * scale);
  wl_surface_commit(surface);
  wl_display_roundtrip(display);
  mapped = 1;
  printf("mapped\n");

  if (maximize) xdg_toplevel_set_maximized(toplevel);
  if (bad) {
    wl_surface_set_buffer_scale(surface, 0);
    for (;;) dispatch(display);
  }
  if (frames) {
    double t0 = now_ms();
    for (int n = 0; n < frames; n++) {
      frame_done = 0;
      wl_callback_add_listener(wl_surface_frame(surface), &frame_listener, NULL);
      wl_surface_commit(surface);
      while (!frame_done) dispatch(display);
    }
    printf("frames %d %.0f\n", frames, now_ms() - t0);
  }
  while (!closed) dispatch(display);
  wl_display_disconnect(display);
  return 0;
}
