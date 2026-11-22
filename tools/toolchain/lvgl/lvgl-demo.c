/*
 * lvgl-demo: LVGL's widgets demo in a window of h5box's display (docs/display.md), on LVGL's Wayland driver.
 *
 *   lvgl-demo [WIDTH HEIGHT] [--slideshow]        800 480 by default
 *
 * Opens a window (title and app id "lvgl-demo") of WIDTH × HEIGHT and shows the demo in it: the pointer clicks and drags
 * (which scrolls), the keyboard types into the text area that has the focus, the wheel moves the focus. --slideshow:
 * the demo scrolls through its tabs by itself, for ever (for frame rates). Prints "lvgl W H" once the demo is made,
 * and LVGL's warnings; exits 0 when the window is closed.
 *
 * Built with tools/toolchain/build-lvgl.sh; h5box's, Apache-2.0 OR MIT.
 */
#include "lvgl.h"
#include "demos/lv_demos.h"
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv) {
  int width = 800, height = 480, slideshow = 0;
  char title[] = "lvgl-demo";
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--slideshow") == 0) slideshow = 1;
    else if (i + 1 < argc) {
      width = atoi(argv[i]);
      height = atoi(argv[++i]);
    }
  }
  setvbuf(stdout, NULL, _IOLBF, 0);

  lv_init();
  lv_display_t *display = lv_wayland_window_create(width, height, title, NULL);
  if (!display) {
    fprintf(stderr, "lvgl-demo: no window\n");
    return 1;
  }
  // The keyboard and the wheel act on the focused widget of the default group, which the demo's widgets join.
  lv_group_t *group = lv_group_create();
  lv_group_set_default(group);
  lv_indev_set_group(lv_wayland_get_keyboard(display), group);
  lv_indev_set_group(lv_wayland_get_pointeraxis(display), group);
  lv_demo_widgets();
  if (slideshow) lv_demo_widgets_start_slideshow();
  printf("lvgl %d %d\n", width, height);

  // LVGL's timers, then a wait for the display's events until the next of them is due.
  for (;;) {
    uint32_t ms = lv_timer_handler();
    if (ms == LV_NO_TIMER_READY) ms = LV_DEF_REFR_PERIOD;
    struct pollfd fd = {.fd = lv_wayland_get_fd(), .events = POLLIN};
    poll(&fd, 1, (int)ms);
  }
}
