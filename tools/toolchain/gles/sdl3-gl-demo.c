/*
 * sdl3-gl-demo: SDL3's renderers side by side (docs/gui.md OpenGL ES → WebGL 2 桥与命令环): the same frames drawn by the OpenGL ES 2 renderer
 * (h5box's EGL and GLES, the GPU worker) or by the software renderer (SDL's wl_shm framebuffer).
 *
 *   sdl3-gl-demo [--renderer opengles2|software] [--frames N] [--size WxH] [--sprites N]
 *
 * Opens a resizable window (title "sdl3-gl-demo", app id org.h5box.sdl3-gl-demo) and draws, every frame, a
 * background of #3366cc, a white square of 40 × 40 in the top left corner at (8, 8), and N sprites (default 200:
 * 32 × 32 copies of a checkerboard texture) that move about; with VSync on (the display's frames). Prints
 * "renderer NAME" (what SDL made: opengles2 or software), "presented W H" for the first frame, "key NAME" for a
 * key press, and after N frames (default: until closed) "frames N mean MS median MS p95 MS cpu MS" (the time
 * between presents, and the process's CPU time a frame: user and system), then exits 0; "quit" and exit 0 when
 * the window is closed. Exits 3 with "no-renderer NAME" if SDL could not make the renderer asked for (no GPU).
 * Without --renderer SDL chooses: OpenGL ES where there is a GPU, else software.
 *
 * Built with the Wayland client stack, SDL3 with OpenGL ES and h5box's EGL and GLES
 * (tools/toolchain/build-gles.sh); h5box's, Apache-2.0 OR MIT.
 */
#include <SDL3/SDL.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>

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
  const char *want = NULL;
  long frames = -1;
  int w = 640, h = 400, sprites = 200;
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "--renderer") && i + 1 < argc) want = argv[++i];
    else if (!strcmp(argv[i], "--frames") && i + 1 < argc) frames = atol(argv[++i]);
    else if (!strcmp(argv[i], "--size") && i + 1 < argc) sscanf(argv[++i], "%dx%d", &w, &h);
    else if (!strcmp(argv[i], "--sprites") && i + 1 < argc) sprites = atoi(argv[++i]);
    else {
      fprintf(stderr, "usage: sdl3-gl-demo [--renderer opengles2|software] [--frames N] [--size WxH] [--sprites N]\n");
      return 2;
    }
  }
  setvbuf(stdout, NULL, _IOLBF, 0);
  SDL_SetAppMetadata("sdl3-gl-demo", "1.0", "org.h5box.sdl3-gl-demo");
  /* The software renderer draws into SDL's window framebuffer (wl_shm), not a texture of a GL renderer. */
  if (want && !strcmp(want, "software")) SDL_SetHint(SDL_HINT_FRAMEBUFFER_ACCELERATION, "0");
  if (!SDL_Init(SDL_INIT_VIDEO)) {
    fprintf(stderr, "sdl3-gl-demo: SDL_Init: %s\n", SDL_GetError());
    return 1;
  }
  SDL_Window *window = SDL_CreateWindow("sdl3-gl-demo", w, h, SDL_WINDOW_RESIZABLE);
  if (!window) {
    fprintf(stderr, "sdl3-gl-demo: SDL_CreateWindow: %s\n", SDL_GetError());
    return 1;
  }
  SDL_Renderer *r = SDL_CreateRenderer(window, want);
  if (!r) {
    printf("no-renderer %s: %s\n", want ? want : "any", SDL_GetError());
    return 3;
  }
  SDL_SetRenderVSync(r, 1);
  printf("renderer %s\n", SDL_GetRendererName(r));

  SDL_Surface *checker = SDL_CreateSurface(32, 32, SDL_PIXELFORMAT_RGBA32);
  for (int y = 0; y < 32; y++)
    for (int x = 0; x < 32; x++) ((Uint32 *)checker->pixels)[y * 32 + x] = ((x >> 3) ^ (y >> 3)) & 1 ? 0xff00ffffu : 0xff0080ffu;
  SDL_Texture *tex = SDL_CreateTextureFromSurface(r, checker);
  SDL_DestroySurface(checker);

  float *pos = calloc((size_t)sprites * 4, sizeof *pos);
  srand(1);
  for (int i = 0; i < sprites; i++) {
    pos[i * 4] = (float)(rand() % w), pos[i * 4 + 1] = (float)(rand() % h);
    pos[i * 4 + 2] = (float)(rand() % 7 - 3) + 0.5f, pos[i * 4 + 3] = (float)(rand() % 7 - 3) + 0.5f;
  }
  double *times = frames > 0 ? calloc((size_t)frames, sizeof *times) : NULL;
  double last = 0, cpu0 = 0;
  long done = 0;
  for (;;) {
    SDL_Event ev;
    while (SDL_PollEvent(&ev)) {
      if (ev.type == SDL_EVENT_QUIT) {
        printf("quit\n");
        return 0;
      }
      if (ev.type == SDL_EVENT_KEY_DOWN) printf("key %s\n", SDL_GetKeyName(ev.key.key));
    }
    int ow, oh;
    SDL_GetCurrentRenderOutputSize(r, &ow, &oh);
    SDL_SetRenderDrawColor(r, 0x33, 0x66, 0xcc, 0xff);
    SDL_RenderClear(r);
    for (int i = 0; i < sprites; i++) {
      float *p = &pos[i * 4];
      p[0] += p[2], p[1] += p[3];
      if (p[0] < 0 || p[0] > ow - 32) p[2] = -p[2];
      if (p[1] < 0 || p[1] > oh - 32) p[3] = -p[3];
      const SDL_FRect d = {p[0], p[1], 32, 32};
      SDL_RenderTexture(r, tex, NULL, &d);
    }
    SDL_SetRenderDrawColor(r, 0xff, 0xff, 0xff, 0xff);
    const SDL_FRect square = {8, 8, 40, 40};
    SDL_RenderFillRect(r, &square);
    SDL_RenderPresent(r);
    double t = (double)SDL_GetTicksNS() / 1e6;
    if (done == 0) {
      printf("presented %d %d\n", ow, oh);
      cpu0 = cpu_ms();
    }
    if (times && done > 0 && done <= frames) times[done - 1] = t - last;
    last = t;
    done++;
    if (frames > 0 && done > frames) {
      double cpu = (cpu_ms() - cpu0) / (double)frames;
      qsort(times, (size_t)frames, sizeof *times, cmp);
      double sum = 0;
      for (long i = 0; i < frames; i++) sum += times[i];
      printf("frames %ld mean %.2f median %.2f p95 %.2f cpu %.2f\n", frames, sum / frames, times[frames / 2], times[(long)(frames * 0.95)], cpu);
      SDL_DestroyRenderer(r);
      SDL_DestroyWindow(window);
      SDL_Quit();
      return 0;
    }
  }
}
