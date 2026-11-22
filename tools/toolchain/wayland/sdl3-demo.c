/*
 * sdl3-demo: an SDL3 program for the display's tests (docs/display.md): SDL's Wayland video driver, its software
 * renderer, the keyboard through libxkbcommon.
 *
 *   sdl3-demo [WIDTH HEIGHT RRGGBB]          160 120 ffff00 by default
 *
 * Opens a resizable window (title "sdl3-demo", app id org.h5box.sdl3-demo) and draws four quadrants with the
 * renderer: red, green, blue and RRGGBB, as the other test clients do, again at each new size. Text input is on. It
 * prints what it is sent, a line each: "presented W H" (a frame is shown; first once the window is), "focus 1|0",
 * "mouse enter", "mouse leave", "motion X Y", "button B 1|0 X Y", "wheel X Y", "key down|up SCANCODE-NAME KEY-NAME
 * MODS" (MODS: the SDL_Keymod bits in hex), "text UTF-8", "maximized", "restored", "clipboard update", "quit" (the
 * window was asked to close: exit 0). Keys it acts on: F2 maximizes the window, or restores it if it is;
 * Ctrl+C sets the clipboard to "copied by sdl3-demo" ("copy"); Ctrl+V reads it ("paste TEXT").
 *
 * Built with the Wayland client stack (tools/toolchain/build-wayland.sh); h5box's, Apache-2.0 OR MIT.
 */
#include <SDL3/SDL.h>
#include <stdio.h>
#include <stdlib.h>

static void draw(SDL_Renderer *r, int w, int h, Uint32 rgb) {
  const SDL_FRect quads[4] = {
      {0, 0, (float)(w / 2), (float)(h / 2)},
      {(float)(w / 2), 0, (float)(w - w / 2), (float)(h / 2)},
      {0, (float)(h / 2), (float)(w / 2), (float)(h - h / 2)},
      {(float)(w / 2), (float)(h / 2), (float)(w - w / 2), (float)(h - h / 2)},
  };
  const Uint32 colours[4] = {0xff0000, 0x00ff00, 0x0000ff, rgb};
  for (int i = 0; i < 4; i++) {
    SDL_SetRenderDrawColor(r, colours[i] >> 16, (colours[i] >> 8) & 0xff, colours[i] & 0xff, 0xff);
    SDL_RenderFillRect(r, &quads[i]);
  }
  SDL_RenderPresent(r);
  printf("presented %d %d\n", w, h);
}

int main(int argc, char **argv) {
  int w = argc > 3 ? atoi(argv[1]) : 160;
  int h = argc > 3 ? atoi(argv[2]) : 120;
  Uint32 rgb = argc > 3 ? (Uint32)strtoul(argv[3], NULL, 16) : 0xffff00;
  setvbuf(stdout, NULL, _IOLBF, 0);

  SDL_SetAppMetadata("sdl3-demo", "1", "org.h5box.sdl3-demo");
  // Every click is printed, also one within 10 ms of the window getting the keyboard, which SDL's Wayland driver
  // would otherwise drop as the click that focused it (a new window gets the keyboard as it is mapped).
  SDL_SetHint(SDL_HINT_MOUSE_FOCUS_CLICKTHROUGH, "1");
  if (!SDL_Init(SDL_INIT_VIDEO)) {
    fprintf(stderr, "sdl3-demo: SDL_Init: %s\n", SDL_GetError());
    return 1;
  }
  SDL_Window *window = SDL_CreateWindow("sdl3-demo", w, h, SDL_WINDOW_RESIZABLE);
  if (!window) {
    fprintf(stderr, "sdl3-demo: SDL_CreateWindow: %s\n", SDL_GetError());
    return 1;
  }
  SDL_Renderer *renderer = SDL_CreateRenderer(window, SDL_SOFTWARE_RENDERER);
  if (!renderer) {
    fprintf(stderr, "sdl3-demo: SDL_CreateRenderer: %s\n", SDL_GetError());
    return 1;
  }
  printf("driver %s renderer %s\n", SDL_GetCurrentVideoDriver(), SDL_GetRendererName(renderer));
  SDL_StartTextInput(window);

  for (;;) {
    SDL_Event e;
    if (!SDL_WaitEvent(&e)) {
      fprintf(stderr, "sdl3-demo: SDL_WaitEvent: %s\n", SDL_GetError());
      return 1;
    }
    switch (e.type) {
    case SDL_EVENT_WINDOW_EXPOSED:
    case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED: {
      int pw, ph;
      SDL_GetWindowSizeInPixels(window, &pw, &ph);
      draw(renderer, pw, ph, rgb);
      break;
    }
    case SDL_EVENT_WINDOW_FOCUS_GAINED:
    case SDL_EVENT_WINDOW_FOCUS_LOST:
      printf("focus %d\n", e.type == SDL_EVENT_WINDOW_FOCUS_GAINED);
      break;
    case SDL_EVENT_WINDOW_MOUSE_ENTER:
      printf("mouse enter\n");
      break;
    case SDL_EVENT_WINDOW_MOUSE_LEAVE:
      printf("mouse leave\n");
      break;
    case SDL_EVENT_MOUSE_MOTION:
      printf("motion %.1f %.1f\n", e.motion.x, e.motion.y);
      break;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP:
      printf("button %d %d %.1f %.1f\n", e.button.button, e.button.down, e.button.x, e.button.y);
      break;
    case SDL_EVENT_MOUSE_WHEEL:
      printf("wheel %.1f %.1f\n", e.wheel.x, e.wheel.y);
      break;
    case SDL_EVENT_WINDOW_MAXIMIZED:
      printf("maximized\n");
      break;
    case SDL_EVENT_WINDOW_RESTORED:
      printf("restored\n");
      break;
    case SDL_EVENT_CLIPBOARD_UPDATE:
      printf("clipboard update\n");
      break;
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP:
      if (e.key.repeat) break;
      printf("key %s %s %s %04x\n", e.key.down ? "down" : "up", SDL_GetScancodeName(e.key.scancode),
             SDL_GetKeyName(e.key.key), e.key.mod);
      if (!e.key.down) break;
      if (e.key.scancode == SDL_SCANCODE_F2) {
        if (SDL_GetWindowFlags(window) & SDL_WINDOW_MAXIMIZED) SDL_RestoreWindow(window);
        else SDL_MaximizeWindow(window);
      } else if (e.key.scancode == SDL_SCANCODE_C && (e.key.mod & SDL_KMOD_CTRL)) {
        SDL_SetClipboardText("copied by sdl3-demo");
        printf("copy\n");
      } else if (e.key.scancode == SDL_SCANCODE_V && (e.key.mod & SDL_KMOD_CTRL)) {
        char *text = SDL_GetClipboardText();
        printf("paste %s\n", text);
        SDL_free(text);
      }
      break;
    case SDL_EVENT_TEXT_INPUT:
      printf("text %s\n", e.text.text);
      break;
    case SDL_EVENT_QUIT:
      printf("quit\n");
      SDL_DestroyRenderer(renderer);
      SDL_DestroyWindow(window);
      SDL_Quit();
      return 0;
    }
  }
}
