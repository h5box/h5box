/*
 * sdl3-demo: an SDL3 program for the display's tests (docs/display.md): SDL's Wayland video driver, its software
 * renderer, the keyboard through libxkbcommon, popup windows (xdg_popup).
 *
 *   sdl3-demo [WIDTH HEIGHT RRGGBB] [--hidpi] [--beep]   160 120 ffff00 by default
 *
 * Opens a resizable window (title "sdl3-demo", app id org.h5box.sdl3-demo) and draws four quadrants with the
 * renderer: red, green, blue and RRGGBB, as the other test clients do, again at each new size. Text input is on. It
 * prints what it is sent, a line each: "presented W H" (a frame is shown; first once the window is), "focus 1|0",
 * "mouse enter", "mouse leave", "motion X Y", "button B 1|0 X Y", "wheel X Y", "key down|up SCANCODE-NAME KEY-NAME
 * MODS" (MODS: the SDL_Keymod bits in hex), "text UTF-8", "maximized", "restored", "clipboard update", "quit" (the
 * window was asked to close: exit 0). Keys it acts on: F2 maximizes the window, or restores it if it is;
 * Ctrl+C sets the clipboard to "copied by sdl3-demo" ("copy"); Ctrl+V reads it ("paste TEXT"), and first its PNG image
 * if it has one ("paste image/png SIZE CRC32", the CRC in hex); F3 lets the screen blank or keeps it on again
 * (SDL_EnableScreenSaver, SDL_DisableScreenSaver: "screensaver 1|0"; SDL keeps it on by default).
 *
 * What is dragged onto the window and dropped there (SDL's drop events, on by default): "drop begin", "drop position X
 * Y", "drop file PATH SIZE CRC32" (the file read through), "drop text UTF-8", "drop complete".
 *
 * A press of the right button opens a menu there (SDL_CreatePopupWindow, SDL_WINDOW_POPUP_MENU: "menu X Y"): three
 * items of 120 × 24, light red, green and blue; a press of the left button on one chooses it ("menu item N"), and the
 * menu closes ("menu closed"), as it does at a press on the window, when the keyboard goes to another window, or when
 * the display dismisses it. The pointer resting on the window for half a second shows a tooltip below it
 * (SDL_WINDOW_TOOLTIP, 100 × 20, pale yellow: "tooltip X Y"), which goes when the pointer moves, a button is pressed or
 * the pointer leaves ("tooltip hidden"). --hidpi: the window draws at the display's scale, fractional ones too
 * (SDL_WINDOW_HIGH_PIXEL_DENSITY; "presented" then gives the pixels, not the units). --beep: SDL's audio too (OSS's
 * /dev/dsp in h5box, docs/audio.md; "audio DRIVER RATE" once it is open): a press of the left button or a key plays
 * a tone of 880 Hz for 200 ms ("beep").
 *
 * Built with the Wayland client stack (tools/toolchain/build-wayland.sh); h5box's, Apache-2.0 OR MIT.
 */
#include <SDL3/SDL.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MENU_ITEMS 3
#define ITEM_W 120
#define ITEM_H 24
#define TIP_W 100
#define TIP_H 20
#define TIP_MS 500
#define BEEP_RATE 48000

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

/** A popup window, its renderer, and what it shows: filled with `rgb`, and for a menu its items. */
struct popup {
  SDL_Window *window;
  SDL_Renderer *renderer;
  SDL_WindowFlags flags;
  Uint32 rgb;
};

static void close_popup(struct popup *p, const char *what) {
  if (!p->window) return;
  SDL_DestroyRenderer(p->renderer);
  SDL_DestroyWindow(p->window);
  p->window = NULL;
  p->renderer = NULL;
  printf("%s\n", what);
}

/** Draws a popup: at once, and again when it is exposed (a present before its first configure is not shown). */
static void draw_popup(struct popup *p) {
  SDL_SetRenderDrawColor(p->renderer, p->rgb >> 16, (p->rgb >> 8) & 0xff, p->rgb & 0xff, 0xff);
  SDL_RenderClear(p->renderer);
  if (p->flags & SDL_WINDOW_POPUP_MENU) {
    const Uint32 items[MENU_ITEMS] = {0xff8080, 0x80ff80, 0x8080ff};
    for (int i = 0; i < MENU_ITEMS; i++) {
      const SDL_FRect item = {0, (float)(i * ITEM_H), ITEM_W, ITEM_H - 1};
      SDL_SetRenderDrawColor(p->renderer, items[i] >> 16, (items[i] >> 8) & 0xff, items[i] & 0xff, 0xff);
      SDL_RenderFillRect(p->renderer, &item);
    }
  }
  SDL_RenderPresent(p->renderer);
}

/** Opens a popup of `flags` at (x, y) of `parent`, w × h, showing `rgb` (and its items, for a menu). */
static void open_popup(struct popup *p, SDL_Window *parent, int x, int y, int w, int h, SDL_WindowFlags flags, Uint32 rgb) {
  p->window = SDL_CreatePopupWindow(parent, x, y, w, h, flags);
  if (!p->window) {
    fprintf(stderr, "sdl3-demo: SDL_CreatePopupWindow: %s\n", SDL_GetError());
    return;
  }
  p->renderer = SDL_CreateRenderer(p->window, SDL_SOFTWARE_RENDERER);
  p->flags = flags;
  p->rgb = rgb;
  draw_popup(p);
}

/** The audio stream of --beep, at BEEP_RATE, mono; null if SDL has no audio (the window works without). */
static SDL_AudioStream *open_beep(void) {
  if (!SDL_InitSubSystem(SDL_INIT_AUDIO)) {
    fprintf(stderr, "sdl3-demo: no audio: %s\n", SDL_GetError());
    return NULL;
  }
  const SDL_AudioSpec spec = {SDL_AUDIO_S16, 1, BEEP_RATE};
  SDL_AudioStream *s = SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &spec, NULL, NULL);
  if (!s) {
    fprintf(stderr, "sdl3-demo: SDL_OpenAudioDeviceStream: %s\n", SDL_GetError());
    return NULL;
  }
  SDL_AudioSpec device;
  SDL_GetAudioDeviceFormat(SDL_GetAudioStreamDevice(s), &device, NULL);
  SDL_ResumeAudioStreamDevice(s);
  printf("audio %s %d\n", SDL_GetCurrentAudioDriver(), device.freq);
  return s;
}

/** 200 ms of 880 Hz at half scale, faded in and out over 5 ms. */
static void beep(SDL_AudioStream *s) {
  static Sint16 tone[BEEP_RATE / 5];
  const int n = (int)SDL_arraysize(tone), fade = BEEP_RATE / 200;
  for (int i = 0; i < n; i++) {
    float level = i < fade ? (float)i / fade : i >= n - fade ? (float)(n - 1 - i) / fade : 1;
    tone[i] = (Sint16)(16384 * level * sinf(2 * 3.14159265f * 880 * i / BEEP_RATE));
  }
  SDL_PutAudioStreamData(s, tone, sizeof tone);
  printf("beep\n");
}

/** A dropped file: its size and CRC-32, read through in pieces (a large one is not held whole). */
static void print_drop_file(const char *path) {
  SDL_IOStream *io = SDL_IOFromFile(path, "rb");
  if (!io) {
    printf("drop file %s unreadable: %s\n", path, SDL_GetError());
    return;
  }
  static Uint8 piece[1 << 16];
  Uint64 size = 0;
  Uint32 crc = 0;
  for (size_t n; (n = SDL_ReadIO(io, piece, sizeof piece)) > 0; size += n) crc = SDL_crc32(crc, piece, n);
  SDL_CloseIO(io);
  printf("drop file %s %llu %08x\n", path, (unsigned long long)size, crc);
}

int main(int argc, char **argv) {
  int hidpi = 0, with_beep = 0, args = argc;
  for (; args > 1 && strncmp(argv[args - 1], "--", 2) == 0; args--) {
    if (strcmp(argv[args - 1], "--hidpi") == 0) hidpi = 1;
    else if (strcmp(argv[args - 1], "--beep") == 0) with_beep = 1;
  }
  int w = args > 3 ? atoi(argv[1]) : 160;
  int h = args > 3 ? atoi(argv[2]) : 120;
  Uint32 rgb = args > 3 ? (Uint32)strtoul(argv[3], NULL, 16) : 0xffff00;
  setvbuf(stdout, NULL, _IOLBF, 0);

  SDL_SetAppMetadata("sdl3-demo", "1", "org.h5box.sdl3-demo");
  // Every click is printed, also one within 10 ms of the window getting the keyboard, which SDL's Wayland driver
  // would otherwise drop as the click that focused it (a new window gets the keyboard as it is mapped).
  SDL_SetHint(SDL_HINT_MOUSE_FOCUS_CLICKTHROUGH, "1");
  if (!SDL_Init(SDL_INIT_VIDEO)) {
    fprintf(stderr, "sdl3-demo: SDL_Init: %s\n", SDL_GetError());
    return 1;
  }
  SDL_Window *window = SDL_CreateWindow("sdl3-demo", w, h, SDL_WINDOW_RESIZABLE | (hidpi ? SDL_WINDOW_HIGH_PIXEL_DENSITY : 0));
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
  SDL_AudioStream *sound = with_beep ? open_beep() : NULL;
  SDL_StartTextInput(window);

  struct popup menu = {0}, tip = {0};
  // Where the pointer rests on the window, and since when (0: not on it, or a tooltip was shown for this rest).
  float rest_x = 0, rest_y = 0;
  Uint64 rest = 0;
  for (;;) {
    SDL_Event e;
    int ms = -1;
    if (rest && !tip.window && !menu.window) {
      Uint64 now = SDL_GetTicks();
      ms = now >= rest + TIP_MS ? 0 : (int)(rest + TIP_MS - now);
    }
    if (!SDL_WaitEventTimeout(&e, ms)) {
      if (ms < 0) {
        fprintf(stderr, "sdl3-demo: SDL_WaitEvent: %s\n", SDL_GetError());
        return 1;
      }
      // Rested long enough: the tooltip, below and right of the pointer.
      open_popup(&tip, window, (int)rest_x + 8, (int)rest_y + 16, TIP_W, TIP_H, SDL_WINDOW_TOOLTIP, 0xffffe0);
      if (tip.window) printf("tooltip %d %d\n", (int)rest_x + 8, (int)rest_y + 16);
      rest = 0;
      continue;
    }
    SDL_Window *on = SDL_GetWindowFromEvent(&e);
    if (on && on == menu.window) {
      // The menu's own events.
      if (e.type == SDL_EVENT_WINDOW_EXPOSED) draw_popup(&menu);
      else if (e.type == SDL_EVENT_MOUSE_BUTTON_DOWN && e.button.button == SDL_BUTTON_LEFT) {
        printf("menu item %d\n", (int)e.button.y / ITEM_H + 1);
        close_popup(&menu, "menu closed");
      } else if (e.type == SDL_EVENT_WINDOW_FOCUS_LOST || e.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED) {
        close_popup(&menu, "menu closed");
      }
      continue;
    }
    if (on && on == tip.window) {
      if (e.type == SDL_EVENT_WINDOW_EXPOSED) draw_popup(&tip);
      else if (e.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED) close_popup(&tip, "tooltip hidden");
      continue;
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
      rest = 0;
      close_popup(&tip, "tooltip hidden");
      break;
    case SDL_EVENT_MOUSE_MOTION:
      printf("motion %.1f %.1f\n", e.motion.x, e.motion.y);
      rest_x = e.motion.x;
      rest_y = e.motion.y;
      rest = SDL_GetTicks();
      close_popup(&tip, "tooltip hidden");
      break;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP:
      printf("button %d %d %.1f %.1f\n", e.button.button, e.button.down, e.button.x, e.button.y);
      if (!e.button.down) break;
      if (sound && e.button.button == SDL_BUTTON_LEFT) beep(sound);
      rest = 0;
      close_popup(&tip, "tooltip hidden");
      close_popup(&menu, "menu closed");
      if (e.button.button == SDL_BUTTON_RIGHT) {
        open_popup(&menu, window, (int)e.button.x, (int)e.button.y, ITEM_W, ITEM_H * MENU_ITEMS, SDL_WINDOW_POPUP_MENU, 0xffffff);
        if (menu.window) printf("menu %d %d\n", (int)e.button.x, (int)e.button.y);
      }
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
    case SDL_EVENT_DROP_BEGIN:
      printf("drop begin\n");
      break;
    case SDL_EVENT_DROP_POSITION:
      printf("drop position %.1f %.1f\n", e.drop.x, e.drop.y);
      break;
    case SDL_EVENT_DROP_FILE:
      print_drop_file(e.drop.data);
      break;
    case SDL_EVENT_DROP_TEXT:
      printf("drop text %s\n", e.drop.data);
      break;
    case SDL_EVENT_DROP_COMPLETE:
      printf("drop complete\n");
      break;
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP:
      if (e.key.repeat) break;
      printf("key %s %s %s %04x\n", e.key.down ? "down" : "up", SDL_GetScancodeName(e.key.scancode),
             SDL_GetKeyName(e.key.key), e.key.mod);
      if (!e.key.down) break;
      if (sound) beep(sound);
      if (e.key.scancode == SDL_SCANCODE_F2) {
        if (SDL_GetWindowFlags(window) & SDL_WINDOW_MAXIMIZED) SDL_RestoreWindow(window);
        else SDL_MaximizeWindow(window);
      } else if (e.key.scancode == SDL_SCANCODE_F3) {
        const bool allowed = !SDL_ScreenSaverEnabled();
        if (allowed) SDL_EnableScreenSaver();
        else SDL_DisableScreenSaver();
        printf("screensaver %d\n", allowed);
      } else if (e.key.scancode == SDL_SCANCODE_C && (e.key.mod & SDL_KMOD_CTRL)) {
        SDL_SetClipboardText("copied by sdl3-demo");
        printf("copy\n");
      } else if (e.key.scancode == SDL_SCANCODE_V && (e.key.mod & SDL_KMOD_CTRL)) {
        if (SDL_HasClipboardData("image/png")) {
          size_t size = 0;
          void *png = SDL_GetClipboardData("image/png", &size);
          printf("paste image/png %zu %08x\n", size, png ? SDL_crc32(0, png, size) : 0);
          SDL_free(png);
        }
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
      close_popup(&tip, "tooltip hidden");
      close_popup(&menu, "menu closed");
      SDL_DestroyAudioStream(sound);
      SDL_DestroyRenderer(renderer);
      SDL_DestroyWindow(window);
      SDL_Quit();
      return 0;
    }
  }
}
