/*
 * raylib-demo: a raylib window in h5box's display (docs/gui.md OpenGL ES → WebGL 2 桥与命令环), on raylib's GLFW platform (Wayland, OpenGL ES
 * 3.0 through h5box's EGL and GLES). A ball the arrow keys move and a click puts where it was clicked (in its next
 * colour); Space changes the background. L disables the cursor (raylib's DisableCursor(): GLFW locks the pointer,
 * zwp_pointer_constraints_v1, and reads relative motion, zwp_relative_pointer_v1), which then moves the ball, or
 * enables it again; F toggles fullscreen (ToggleFullscreen(): xdg_toplevel.set_fullscreen). For the display's tests
 * and for measuring:
 *
 *   raylib-demo [--frames N] [--lock]
 *
 * Prints a line for each thing that happens: "first-frame MS" (from start to the end of the first frame), "click X Y",
 * "key NAME", "key-to-frame MS" (from Space's press to the end of the frame that shows it), "cursor disabled",
 * "cursor enabled", "delta DX DY" (the mouse's movement in a frame, the cursor disabled), "fullscreen 1" or "0", and
 * after N frames "frames N mean MS median MS p95 MS cpu MS" (the time between frames, and the process's CPU time a
 * frame), then exits 0; "close" and exit 0 when the window is closed. --lock: the cursor disabled from the start.
 *
 * h5box's own (SPDX-License-Identifier: Apache-2.0 OR MIT).
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>

#include "raylib.h"

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return ts.tv_sec * 1e3 + ts.tv_nsec / 1e6;
}

/* The process's CPU time (its threads': the program's), as sdl3-gl-demo has it. */
static double cpu_ms(void) {
  struct rusage ru;
  getrusage(RUSAGE_SELF, &ru);
  return ru.ru_utime.tv_sec * 1e3 + ru.ru_utime.tv_usec / 1e3 + ru.ru_stime.tv_sec * 1e3 + ru.ru_stime.tv_usec / 1e3;
}

static int cmp(const void *a, const void *b) {
  double x = *(const double *)a, y = *(const double *)b;
  return x < y ? -1 : x > y;
}

int main(int argc, char **argv) {
  long frames = -1;
  int disabled = 0;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atol(argv[++i]);
    else if (!strcmp(argv[i], "--lock")) disabled = 1;
    else {
      fprintf(stderr, "usage: raylib-demo [--frames N] [--lock]\n");
      return 2;
    }
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  double start = now_ms();
  SetTraceLogLevel(LOG_WARNING);
  SetConfigFlags(FLAG_VSYNC_HINT);
  InitWindow(640, 360, "raylib-demo");
  if (!IsWindowReady()) {
    printf("no-window\n");
    return 3;
  }
  if (disabled) {
    DisableCursor();
    printf("cursor disabled\n");
  }
  static const Color balls[] = {{190, 33, 55, 255}, {0, 82, 172, 255}, {0, 158, 47, 255}};
  static const Color backgrounds[] = {{245, 245, 245, 255}, {80, 80, 80, 255}};
  Vector2 ball = {320, 200};
  int colour = 0, background = 0;
  double *times = frames > 0 ? calloc((size_t)frames, sizeof *times) : NULL;
  double last = 0, key_at = -1, cpu0 = 0;
  long done = 0;
  while (!WindowShouldClose()) {
    double t0 = now_ms();
    if (IsKeyDown(KEY_RIGHT)) ball.x += 4;
    if (IsKeyDown(KEY_LEFT)) ball.x -= 4;
    if (IsKeyDown(KEY_DOWN)) ball.y += 4;
    if (IsKeyDown(KEY_UP)) ball.y -= 4;
    if (IsKeyPressed(KEY_SPACE)) {
      background ^= 1;
      key_at = t0;
      printf("key space\n");
    }
    if (IsKeyPressed(KEY_L)) {
      disabled = !disabled;
      if (disabled) DisableCursor();
      else EnableCursor();
      printf("cursor %s\n", disabled ? "disabled" : "enabled");
    }
    if (disabled) {
      Vector2 d = GetMouseDelta();
      if (d.x || d.y) {
        ball.x += d.x;
        ball.y += d.y;
        printf("delta %g %g\n", d.x, d.y);
      }
    }
    if (IsKeyPressed(KEY_F)) {
      ToggleFullscreen();
      printf("fullscreen %d\n", IsWindowFullscreen());
    }
    if (IsMouseButtonPressed(MOUSE_BUTTON_LEFT)) {
      ball = GetMousePosition();
      colour = (colour + 1) % 3;
      printf("click %d %d\n", (int)ball.x, (int)ball.y);
    }
    BeginDrawing();
    ClearBackground(backgrounds[background]);
    DrawText("arrows move the ball, a click puts it there, space changes the background", 12, 12, 10, background ? RAYWHITE : DARKGRAY);
    DrawRectangle(12, 300, 120, 40, (Color){255, 161, 0, 255});
    DrawCircleV(ball, 30, balls[colour]);
    EndDrawing();
    double t = now_ms();
    if (done == 0) {
      printf("first-frame %.1f\n", t - start);
      cpu0 = cpu_ms();
    }
    if (key_at >= 0) {
      printf("key-to-frame %.2f\n", t - key_at);
      key_at = -1;
    }
    if (times && done > 0 && done <= frames) times[done - 1] = t - last;
    last = t;
    done++;
    if (frames > 0 && done > frames) {
      double sum = 0, cpu = (cpu_ms() - cpu0) / (double)frames;
      for (long i = 0; i < frames; i++) sum += times[i];
      qsort(times, (size_t)frames, sizeof *times, cmp);
      printf("frames %ld mean %.2f median %.2f p95 %.2f cpu %.2f\n", frames, sum / frames, times[frames / 2], times[(long)(frames * 0.95)], cpu);
      CloseWindow();
      return 0;
    }
  }
  printf("close\n");
  CloseWindow();
  return 0;
}
