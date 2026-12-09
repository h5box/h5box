// The display on a page (docs/display.md, 页面上的屏幕): what goes between the display, which stays where it is
// (the kernel's worker; the protocol, the windows, focus, input and pictures), and the page that shows it. The
// page (or, in a frame, the frame's document) gives each window a canvas and hands it to a worker of its own, the
// painter, which draws the windows' buffers into them straight from the clients' memory and keeps the clock of
// the page's frames. Two ports, which the page makes and the display is given when it is attached:
//
//   page    ⇄ display: the windows, their places, surfaces and frames, the cursor (ToPage); input, the pointer
//                      leaving, the output's size and scale, visibility (FromPage)
//   painter ⇄ display: the buffers to draw (ToPainter); what was drawn, the page's frames (FromPainter)

import type { LaunchFailure } from './apps.ts';
import type { Operator } from './arbiter.ts';
import type { InputEvent, WindowInfo } from './display.ts';
import type { PickAnswer, PickOptions } from './pick.ts';
import type { Rect } from './positioner.ts';

/**
 * What a shell draws around and beside the windows, in units (CSS pixels): the title bar above a framed window and
 * the border around it to resize it by (server-side decoration), and the panel along the bottom of the output,
 * which maximized windows leave free. The display hit-tests frames by them: a frame is no surface's.
 */
export interface ShellMetrics {
  title: number;
  border: number;
  panel: number;
  /** How far from the left new windows start (a desktop leaves its column of icons free); none: 0. */
  left?: number;
}

/** A window's frame, where the shell draws it, in units: its title bar is `title` high above the window's geometry, its border `border` wide all round. */
export interface ScreenFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  title: number;
  border: number;
}

/** The edges a frame's border resizes (xdg_toplevel.resize_edge's bits), and its title bar. */
export const TOP = 1;
export const BOTTOM = 2;
export const LEFT = 4;
export const RIGHT = 8;
export const TITLE = 16;
/** A frame's border this near a corner (units, along the edge) resizes both edges. */
const CORNER = 16;

/**
 * What frame `f` has at (x, y), a point within it (units): the edges its border resizes (both near a corner), TITLE
 * on its title bar, else 0. The display acts on a press by it; the shell shows the cursor by it.
 */
export function framePart(f: ScreenFrame, x: number, y: number): number {
  const b = f.border;
  const gx = f.x + b;
  const gy = f.y + b + f.title;
  let e = 0;
  if (b) {
    if (y < f.y + b) e |= TOP;
    else if (y >= f.y + f.height - b) e |= BOTTOM;
    if (x < gx) e |= LEFT;
    else if (x >= f.x + f.width - b) e |= RIGHT;
    if (e && !(e & (LEFT | RIGHT))) e |= x < f.x + CORNER ? LEFT : x >= f.x + f.width - CORNER ? RIGHT : 0;
    if (e && !(e & (TOP | BOTTOM))) e |= y < f.y + CORNER ? TOP : y >= f.y + f.height - CORNER ? BOTTOM : 0;
  }
  return e || (y < gy ? TITLE : 0);
}

/** A window as the page places it, bottom to top: where its surface starts and its size, in units (CSS pixels). */
export interface ScreenWindow {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Minimized: not shown. */
  hidden: boolean;
  /** The frame the shell draws, if the page has a shell and the window one. */
  frame: ScreenFrame | null;
  /** Its surface and sub-surfaces with content, bottom to top: a canvas each. */
  surfaces: ScreenSurface[];
  /** As box.display.windows() gives it. */
  info: WindowInfo;
  /** A web window's content (docs/desktop.md 网页窗口), which the page makes in its element (webwin.ts): no surfaces. */
  web?: WebContent;
  /** A file window's (docs/desktop.md 文件窗口), which the desktop draws in its element (files/window.ts): no surfaces. */
  files?: FilesContent;
  /** The desktop's task manager (docs/desktop.md 任务管理器), which it draws in its element (tasks.ts): no surfaces. */
  tasks?: true;
  /** The desktop's notepad (docs/desktop.md 记事本) on file `path`, which it draws in its element (notepad.ts): no surfaces. */
  notepad?: { path: string };
  /** The desktop's file chooser (docs/desktop.md 选择框), asked `picker`, which it draws in its element (files/picker.ts): no surfaces. */
  picker?: PickOptions;
  /** The desktop's browser application (docs/browser.md), which it draws in its element (browser.ts): no surfaces. */
  browser?: true;
  /**
   * It is modal over window `owner` (null: over none): kept above it, no button of its own in the taskbar, no minimize or
   * maximize. `flash` counts the presses on the owner that brought it forward instead (its title bar flashes at each).
   */
  modal?: { owner: number | null; flash: number };
  /** A window under a modal one (`modal.owner`): it takes no keyboard and no pointer; a press on it brings that one forward. */
  blocked?: true;
  /** The page's own: a web window whose content is loading (the desktop shows it as starting). */
  loading?: true;
}

/** What a web window shows: application `app`'s page of the box's own server, at `url`, the Portal's address of it (an iframe). */
export interface WebContent {
  app: string;
  url: string;
  /** Host-managed app window tabId (browser.host.js, for pywebview / Electron): no address bar or tabs. */
  hostTab?: string;
  /** Owning process PID in the box (0 for Link web windows). */
  pid?: number;
  /** Whether the window may be resized by the user (default true). */
  resizable?: boolean;
  /** Whether the shell draws title bar and borders (default true; false for frameless). */
  decorated?: boolean;
  /** Whether close() asks the page (ToPage closing) before destroying the window. */
  askClose?: boolean;
  /** Whether the window is hidden via hide() (distinct from minimized). */
  hidden?: boolean;
  /** Initial background CSS color of the window container. */
  bg?: string;
}

/** What a file window shows when it opens: directory `path` of the box (the user goes on from there; WindowInfo.path follows). */
export interface FilesContent {
  path: string;
}

/**
 * A surface of a window: its canvas's number (ToPainter's), where it starts relative to the window's surface, its size
 * (units); and the size of its content in pixels (the canvas's).
 */
export interface ScreenSurface {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  pw: number;
  ph: number;
  /** Its canvas is a GPU worker's (a process draws it with EGL, src/gpu): the page made it on ToPage 'gpu', not for the painter. */
  gpu?: true;
}

/**
 * The cursor over the windows: a CSS cursor's name ('none': hidden), or a client's image: R G B A (straight), `width` ×
 * `height` pixels at `scale` pixels to a unit, the pointer's place in it (`x`, `y`) in units.
 */
export type ScreenCursor = string | { rgba: Uint8ClampedArray; width: number; height: number; x: number; y: number; scale: number };

/**
 * The text field of the text input enabled on the seat (zwp_text_input_v3): its cursor rectangle on the output, in units,
 * where the page puts its textarea, so that the browser's candidate window goes there; its content type (hint, purpose).
 */
export interface ScreenField {
  x: number;
  y: number;
  width: number;
  height: number;
  hint: number;
  purpose: number;
}

export type ToPage =
  /**
   * `heard`: the seq of the last FromPage keyboard the display had before it (0: none). `snap`, only while a window is
   * moved with the pointer where letting go tiles or maximizes it: the place its frame would take (units).
   */
  | { type: 'layout'; windows: ScreenWindow[]; heard: number; snap?: Rect }
  /** A text input is enabled, or its field moved or changed (null: none is): the page has its textarea there, or none. */
  | { type: 'field'; field: ScreenField | null }
  /** The client with the keyboard set the selection, whose text this is (with the clipboard on): the page's to put on the system's clipboard, in a user's gesture. */
  | { type: 'copy'; text: string }
  /** The cursor over the windows changed (the client under the pointer set one, or the pointer went to another's). */
  | { type: 'cursor'; cursor: ScreenCursor }
  /**
   * Surface canvas `surface` is drawn by a process's GPU worker: the page makes its canvas now (before the surface
   * shows anything: the process's context is made on it) and sends it back to go to the worker (FromPage 'canvas').
   */
  | { type: 'gpu'; surface: number }
  /**
   * A program's pointer lock may activate (zwp_locked_pointer_v1: the pointer on its surface, its window with the
   * keyboard) once the browser locks the pointer to the screen: the page asks for that in the user's gesture (the
   * press that made a program want it, or the next press on the screen); false: no lock is wanted, let it go.
   */
  | { type: 'lock'; on: boolean }
  /** A program asked for fullscreen (xdg_toplevel.set_fullscreen) and has it: the page goes fullscreen in the user's gesture; false: it leaves the fullscreen it went to. */
  | { type: 'fullscreen'; on: boolean }
  /** What the page's drag over the screen does now (its dropEffect): copy where the program under it takes it (`shell`: a desktop shell drag; `window`: the entered window's id). */
  | { type: 'drag'; effect: 'copy' | 'none'; shell?: boolean; window?: number }
  /** To a desktop (ScreenInit.desktop): the box's applications changed (box.display.apps() has them). */
  | { type: 'apps' }
  /** To a desktop: the launches waiting for their first window (box.display.launch()'s), oldest first. */
  | { type: 'launches'; launches: { pid: number; app: string }[] }
  /** To a desktop: a launched program quit before it showed a window. */
  | ({ type: 'failed' } & LaunchFailure)
  /** Who is operating the seat (arbiter.ts), once an agent has: the page shows the agent's pointer and a notice while it is the agent. */
  | { type: 'operator'; operator: Operator }
  /** To a desktop: directories its views watch (display call watchFiles) changed, settled: `dirs` are to be listed again. */
  | { type: 'files'; dirs: string[] }
  /** To a desktop: the box's mounts changed (display call places has them). */
  | { type: 'places' }
  /** To a desktop: one of the box's limits took effect (box.onLimit's `kind`, of a limit of the box's). */
  | { type: 'limit'; kind: string }
  /** To a desktop: notepad `window` was asked to close: it asks its user first where it has changes not saved (FromPage close once it may go). */
  | { type: 'closing'; window: number };

export type FromPage =
  /** Input from the page's events, as box.display.input() takes it. */
  | { type: 'input'; events: InputEvent[] }
  /**
   * The user pasted `text` (with the clipboard on), and `image` if the paste had one (a File of the clipboard's, read
   * only when a program asks for it): the selection from now on, for the keys that follow.
   */
  | { type: 'paste'; text: string; image?: Blob }
  /** The pointer left the windows (for the page's own things, or the page): no surface is under it until it moves. */
  | { type: 'leave' }
  /** A drag from outside the box is over the screen at (x, y), output pixels: it carries files, or else text. */
  | { type: 'drag'; x: number; y: number; files: boolean; shell?: false; paths?: undefined }
  /** A drag from the desktop shell is over the screen at (x, y), output pixels: always `files: true` and `shell: true`, with `paths` on the first drag of each Wayland entry. */
  | { type: 'drag'; x: number; y: number; files: true; shell: true; paths?: string[] }
  /** That drag left the screen, or ended without a drop. */
  | { type: 'dragleave' }
  /**
   * It was dropped at (x, y): files from outside the box (paths below the drop's directory, Blobs read in place; a
   * directory's null), or else text (`error`: what was dropped could not be read); or paths already in the box (a shell
   * drag, offered as file:// URIs directly without mounting).
   */
  | { type: 'drop'; x: number; y: number; files: { path: string; blob: Blob | null }[]; text: string | null; paths?: string[]; error?: string }
  /** The output is now `width` × `height` pixels at `scale` (the container resized, devicePixelRatio changed). */
  | { type: 'output'; width: number; height: number; scale: number }
  /** The page is shown or hidden (document.visibilityState): frames come from the page or, hidden, at the frame rate. */
  | { type: 'visible'; visible: boolean }
  /** The canvas of a surface a GPU worker draws (ToPage 'gpu'), handed over (transferred) for the worker. */
  | { type: 'canvas'; surface: number; canvas: OffscreenCanvas }
  /** The browser locked the pointer to the screen, or let it go (Esc, another window, the page hidden, exitPointerLock()). */
  | { type: 'lock'; on: boolean }
  /** The browser left the fullscreen the page went to for programs (Esc): they are configured out of it. */
  | { type: 'fullscreen'; on: false }
  /**
   * The browser refused what a program wanted of it (its error, once each): the display's log says so; `blocked`: the
   * document may never have it (a frame's sandbox or permissions policy, or not top-level), it is not asked for again.
   */
  | { type: 'refused'; what: 'pointer-lock' | 'fullscreen' | 'keyboard-lock' | 'wake-lock'; why: string; blocked: boolean }
  /**
   * A button goes down on the frame of `window`, one of the page's own (a web window, a file window) at (x, y), output pixels, at `part` of it (framePart(); 0: not the
   * left button): told ahead of the input, so that the display moves, resizes or raises the window and the press goes
   * to no client under it.
   */
  | { type: 'press'; window: number; part: number; x: number; y: number }
  /**
   * The user gave the keyboard to something of the desktop's own (a press in it, Tab into it): file window `window`,
   * which is raised as by a press on it; or the desktop itself (null): no window has it from now on. One message for
   * both, on this one port: the display hears them in the order the user did them. `seq`: 1, 2, … in the order the page
   * sent them; each layout after says the last it had (ToPage layout heard): the page knows which are older than its word.
   */
  | { type: 'keyboard'; window: number | null; seq?: number }
  /** File window `window` shows directory `path` now, titled `title` (the user went there): WindowInfo.path and title. */
  | { type: 'files'; window: number; path: string; title: string }
  /**
   * Notepad `window` is titled `title` now (marked where it has changes not saved; on file `path` where it changed,
   * saved as another).
   */
  | { type: 'title'; window: number; title: string; path?: string }
  /** File chooser `window` is answered: it goes, and its asker has `answer`. */
  | { type: 'picked'; window: number; answer: PickAnswer }
  /** Notepad `window` goes (its user said so, asked as it closed). */
  | { type: 'close'; window: number }
  /** Agent control action from the screen's HUD: pause always allowed; resume requires ScreenInit.agent.allowResume. */
  | { type: 'agent'; action: 'pause' | 'resume' };

/** What the desktop and its windows may send: not `keyboard`, which only DesktopHost.keyboard() says (its seq, the desktop's account of it). */
export type PageWord = Exclude<FromPage, { type: 'keyboard' }>;

export type ToPainter =
  /**
   * Draw `pixels` (rows of `stride` bytes, B G R A, premultiplied; A unused for XRGB8888) into surface `surface`'s
   * canvas, `width` × `height` (or the part `crop` says, its source on wp_viewport, in its pixels), and say `drawn` with `serial` once done with them: until
   * then they are the client's buffer as it committed it, in its own memory. `committed`: when, as
   * performance.timeOrigin + performance.now() (the painter keeps the times of its last frames for measurements).
   */
  | { type: 'draw'; surface: number; serial: number; pixels: Uint8Array; width: number; height: number; stride: number; format: number; committed: number; crop?: Rect }
  /** Frame callbacks wait: `tick` at the page's next frame. */
  | { type: 'frame' };

export type FromPainter =
  | { type: 'drawn'; serial: number }
  | { type: 'tick' }
  /**
   * A message of the display's could not be read here (a messageerror: Firefox 155 now and then, for one with shared
   * memory in it): the display sends what it has not heard back about again, as copies, and copies from then on.
   */
  | { type: 'unreadable' };

/** What the page gives its painter (the worker's own messages). */
export type ToPainterFromPage =
  | { type: 'start'; port: MessagePort }
  | { type: 'canvas'; surface: number; canvas: OffscreenCanvas }
  | { type: 'gone'; surface: number };

/**
 * box.display.attach() as the display gets it: the two ports, the output and visibility of the page, its shell's
 * metrics (none without one), and whether the page passes text between the selection and the system's clipboard.
 */
export interface ScreenInit {
  page: MessagePort;
  painter: MessagePort;
  width: number;
  height: number;
  scale: number;
  visible: boolean;
  shell: ShellMetrics | null;
  clipboard: boolean;
  /** The page shows a desktop (docs/desktop.md): it is told of the applications and the launches. */
  desktop?: boolean;
  /** The desktop's language (Desktop.lang()): while attached, launch() uses posixLocale(lang) as the default LANG. */
  lang?: string;
  /** How long an agent's input waits after the user's, counts as operating after its last, handoff mode, and whether page-side resume is allowed (arbiter.ts); defaults if left out. */
  agent?: { quietMs?: number; idleMs?: number; handoff?: 'quiet' | 'pause'; allowResume?: boolean };
}

/** The pixel formats of wl_shm the display takes. */
export const ARGB8888 = 0;
export const XRGB8888 = 1;

/** wp_fractional_scale_v1's scales are in 120ths. */
export const SCALE_STEPS = 120;

/** A scale as the display takes it: a number from 1 to 4 in 120ths (1.25, 1.5, 1.1), made exactly so; else null. */
export function scaleOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v * SCALE_STEPS : Number.NaN;
  return n >= SCALE_STEPS && n <= 4 * SCALE_STEPS && Math.abs(n - Math.round(n)) < 1e-6 ? Math.round(n) / SCALE_STEPS : null;
}

/** Where a place `units` from the output's corner falls, in pixels at `scale` (pictures and the page round alike). */
export const toPixels = (units: number, scale: number): number => Math.round(units * scale);

/**
 * The pixels `units` of a surface take at `scale` when its content is `px` pixels across: those, one for one, where
 * its client drew at the scale (within rounding: a fractional scale's buffer is the size rounded); else the units scaled.
 */
export const span = (units: number, px: number, scale: number): number => (Math.abs(px - units * scale) < 1 ? px : Math.round(units * scale));
