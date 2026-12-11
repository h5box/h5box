// The display: a Wayland compositor with no screen (docs/display.md). Clients in the box connect to a socket in
// $XDG_RUNTIME_DIR, make windows (xdg_toplevel) out of surfaces whose buffers they share (wl_shm), and commit
// frames; the embedder lists the windows, takes pictures of the output or of one window, and sends pointer and
// keyboard input, which goes the way a page's input will go (docs/display.md).
//
// Headless, nothing is drawn until a picture is asked for: a committed buffer stays the client's, read where the
// client keeps it (DisplayHost.read) when a picture is taken, and released once the surface shows another. Frame
// callbacks fire at a low rate (DisplayOptions.frameRate), as nobody is looking. Attached to a page (attach(),
// screen.ts), each commit of a window's new content goes to the page's painter, which draws it into the window's
// canvas, and frame callbacks follow the page's frames; the rest stays as it is.
//
// Coordinates: the output is width × height pixels; with a scale of n, a surface's size and the positions
// clients see are in units of n pixels (wl_output.scale). Everything the embedder is given or gives is in
// output pixels, what a picture shows. On a page a unit is a CSS pixel.
//
// Windows are managed here, headless and on a page alike: their stacking (a press raises a window and gives it
// the keyboard), place, size (asked of the client with xdg_toplevel.configure, the window has it once the client
// commits it), and states: maximized, fullscreen (the client's requests and update() alike), minimized. A window
// the client does not ask to draw the frame of (zxdg_decoration_manager_v1) gets one from the page's shell: the
// display knows the shell's metrics (ShellMetrics), and a press on a frame moves, resizes or maximizes the
// window, as a press does that the client asks to start a move or resize with (xdg_toplevel.move, resize).
//
// Popups (xdg_popup) belong to the window their chain of parents ends in: placed by their positioner's rules
// (positioner.ts) within the output, shown over the window's own surfaces, part of its pictures and of its element on
// a page, but no window of their own. One that grabs (xdg_popup.grab) has the keyboard while its window stays
// activated; a press anywhere but on its client's surfaces dismisses the grabbing popups, and goes to no one.

import type { AppIcon, AppInfo, Apps, AppsOptions, IconOptions, LaunchOptions } from './apps.ts';
import { BIN, COMPUTER, DESKTOP, HOME, plainPath, posixLocale } from './home.ts';
import { type AgentActivity, Arbiter, type Operator } from './arbiter.ts';
import { Client, type ClientHost, type Resource } from './client.ts';
import { Clipboard, type HostData, hostData, MAX_DATA, textData } from './clipboard.ts';
import { Drags, dropData } from './dnd.ts';
import type { BoxFiles, DisplayHost, FileHandle, FilePlace, GpuLink, Listener } from './host.ts';
import { BusGate } from './bus-gate.ts';
import { keymapText, MOD, Modifiers } from './keymap.ts';
import { BUTTON_CODES, KEY_CODES, keyFor, typedKeys, VISIBLE_ASCII } from './keys.ts';
import { checkAnswer, checkPick, filesPath, type PickAnswer, type PickOptions } from './pick.ts';
import { PICK_TITLES_EN, PICK_TITLES_ZH } from './files/words.ts';
import type { Tell } from './portal.ts';
import { convert, fitWithin } from './pixels.ts';
import { ADJUST_BITS, complete, MAX_ANCHOR, newRules, place as placePopup, type Rect, type Rules } from './positioner.ts';
import { CURSOR_SHAPES, ERR, GLOBALS } from './protocol.ts';
import { ARGB8888, BOTTOM, framePart, LEFT, RIGHT, SCALE_STEPS, scaleOf, span, TITLE, toPixels, TOP, XRGB8888, type FromPage, type FromPainter, type ScreenCursor, type ScreenField, type ScreenFrame, type FilesContent, type ScreenInit, type ScreenWindow, type ShellMetrics, type ToPage, type ToPainter, type WebContent } from './screen.ts';
import { MAX_PIECE, TextInputs, utf8Length } from './textinput.ts';
import { INTERFACES, ProtocolError } from './wire.ts';

export interface DisplayOptions {
  /** The output's size in pixels: 1280 × 800 by default. */
  width?: number;
  height?: number;
  /**
   * Pixels per unit of the clients' coordinates, 1 to 4 in 120ths (1.25, 1.5): 1 by default. Clients that scale by
   * fractions (wp_fractional_scale_v1) are told it; the others it rounded (wl_output.scale: 1.25 is 1, 1.5 is 2):
   * at 1.25, a quarter of the pixels of rounding up, blurred as the page scales them up (docs/display.md).
   */
  scale?: number;
  /** How often frame callbacks fire, per second: 10 by default. */
  frameRate?: number;
}

export interface DisplayInfo {
  width: number;
  height: number;
  scale: number;
  frameRate: number;
  /** Where clients connect. */
  socket: string;
  /** What a client's environment needs to find it. */
  env: Record<string, string>;
  /**
   * The desktop's LANG while attached to a page with a language (posixLocale of its lang): what launch() gives programs
   * (docs/desktop.md 登记与启动). Not in `env`, which box.exec() gets; absent otherwise.
   */
  lang?: string;
}

export interface WindowInfo {
  id: number;
  title: string;
  appId: string;
  /** The window's geometry (xdg_surface.set_window_geometry, else its surface) on the output, in pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** It has the keyboard. */
  focused: boolean;
  /** The process that made it. */
  pid: number;
  /** Maximized, fullscreen or tiled (to the left or right half of the work area) once its client has drawn it so; minimized (not shown) at once. */
  state: WindowState;
  /** Its frame is the shell's to draw (server-side decoration): its client did not ask to draw its own. */
  decorated: boolean;
  /** Its client lets its size change (its minimum and maximum size are not the same). */
  resizable: boolean;
  /**
   * Its program asks for the screen to stay on (zwp_idle_inhibitor_v1 on a surface of the window shown: not minimized);
   * left out otherwise. On a page, the page keeps the screen on meanwhile (Screen Wake Lock).
   */
  inhibitsIdle?: true;
  /**
   * The application it belongs to (AppInfo.id, docs/desktop.md): the one launch() started its process as (for a launcher
   * on the desktop that is an application's own entry, that application), or the one its app_id names (a desktop file ID,
   * or StartupWMClass); left out where none is known.
   */
  app?: string;
  /**
   * What kind of window it is: left out for a client's (a Wayland toplevel); 'web' for a web window (docs/desktop.md
   * 网页窗口), whose content is the page's: its pid is 0 (no process), its appId '', its app the application it shows;
   * 'files' for a file window of the desktop's (docs/desktop.md 文件窗口): the shell's own, no process (pid 0, appId ''),
   * no application; what it shows is drawn by the page, not in pictures; 'tasks' for the desktop's task manager
   * (docs/desktop.md 任务管理器), the same but for what it shows (the box's processes), and only one of it; 'notepad' for
   * the desktop's notepad (docs/desktop.md 记事本) on one file (`path`), one window a file; 'picker' for the desktop's file
   * chooser (docs/desktop.md 选择框, box.display.pick()), modal over the window it was asked for.
   */
  kind?: 'web' | 'files' | 'tasks' | 'notepad' | 'picker' | 'browser';
  /** A web window's address in the box (its Link's URL: a page of the box's own server). */
  url?: string;
  /** A file window's directory in the box, as it is now (the user goes from one to another in it), '' while it shows This PC (docs/desktop.md 此电脑), no directory; the notepad's file. */
  path?: string;
}

export type WindowState = 'normal' | 'maximized' | 'fullscreen' | 'minimized' | 'tiled-left' | 'tiled-right';

/** What update() changes of a window, in output pixels; what is left out stays as it is. */
export interface WindowChange {
  /** Raise it and give it the keyboard (shown again if minimized). */
  focused?: true;
  state?: WindowState;
  /** Where its geometry's top left goes, at once (maximized or fullscreen: where it goes back to). */
  x?: number;
  y?: number;
  /**
   * The size to ask its client for (xdg_toplevel.configure), within the client's minimum and maximum; the window
   * has it once the client draws at it, and with it the place given along.
   */
  width?: number;
  height?: number;
}

/** Input, in output pixels; a button or key is pressed (`pressed: true`) and released (`pressed: false`). */
export type InputEvent =
  | { type: 'pointer'; x: number; y: number }
  /** The pointer moved by so much (a mouse's movement): while a program has it locked, only that program hears of it. */
  | { type: 'relative'; dx?: number; dy?: number }
  | { type: 'button'; button?: 'left' | 'right' | 'middle' | 'side' | 'extra' | number; pressed: boolean }
  /** Wheel steps, down and right positive. */
  | { type: 'scroll'; dx?: number; dy?: number }
  /** A KeyboardEvent.code ("KeyA", "Enter") or a Linux key code. */
  | { type: 'key'; key: string | number; pressed: boolean }
  /**
   * Text an input method commits, to the program with the keyboard: as text (zwp_text_input_v3.commit_string) where it
   * has text input enabled, ending any composing text; else typed with the keymap's keys, which only ASCII has
   * (EINVAL for text with other characters then).
   */
  | { type: 'text'; text: string }
  /**
   * The text an input method is composing (preedit), shown by the program with the keyboard where it has text input
   * enabled (EINVAL where none has): its cursor from UTF-16 index `cursor` (the end by default) to `cursorEnd`
   * (`cursor` by default; past it: a selection); '' ends it.
   */
  | { type: 'preedit'; text: string; cursor?: number; cursorEnd?: number }
  /**
   * Files (Files under their names, or Blobs under paths of one's own, a directory's Blob null) or else text, dragged
   * from outside the box and dropped at (x, y): the program there is offered them as a user's drag (wl_data_device)
   * and has up to a second to say whether it takes them; dropped files go into the box read-only (/run/user/0/drop/N,
   * docs/display.md 拖放) and it is given their file:// URIs. The drop is done once the program has answered: the
   * events after it do not wait.
   */
  | { type: 'drop'; x: number; y: number; files?: (File | { path: string; blob: Blob | null })[]; text?: string };

/**
 * Whose call it is (input(), update(), close()): `source: 'agent'`, an agent's, which the user's input comes before
 * (arbiter.ts: EBUSY, ECANCELED); none, the embedder's own. `output`: the output the call's coordinates were worked out
 * for (as capture() gave it): ESTALE, and nothing done, if it is another now. `sync` (input() alone): resolve once the
 * target client has read this batch (xdg_wm_base.ping answered) and then committed a window surface (bounded by
 * SYNC_MS), twice when the batch committed text through a text input: the batch has had a frame of its own, as a
 * client may take one frame's input out of order; after an input method's commit craft-libs drops Return, Escape,
 * Backspace, Delete and Space in its next pass (ime.rs GUARD_FRAMES), so the next batch waits a frame more.
 */
export interface InputOptions {
  source?: 'agent';
  output?: { width: number; height: number; scale: number };
  sync?: boolean;
}

/** A picture capture() took, with what was on the output then. */
export interface Capture {
  /** PNG, `width` × `height` pixels: `area` of the output, scaled down to fit if asked. */
  png: Uint8Array;
  width: number;
  height: number;
  /** What it shows, in output pixels: the output, a window's geometry, or a region of the output. */
  area: { x: number; y: number; width: number; height: number };
  output: { width: number; height: number; scale: number };
  windows: WindowInfo[];
}

/** A failure of the embedder's call, with its errno. */
export class DisplayError extends Error {
  readonly errno: number;
  constructor(errno: number, message: string) {
    super(message);
    this.errno = errno;
  }
}
const EPERM = 1;
const ENOENT = 2;
const EAGAIN = 11;
const EACCES = 13;
const EBUSY = 16;
const ENOTDIR = 20;
const EISDIR = 21;
const EINVAL = 22;
const EOPNOTSUPP = 95;
const ESTALE = 116;

/**
 * What the embedder is asked when Link entry `app` is launched (ServiceEvent 'webAsk', docs/desktop.md 网页窗口): whether
 * its page of the box's own server, `url` as the entry has it (`port`, `path`), opens in a web window, and at which
 * address of the Portal's. It answers with webAnswer().
 */
export interface WebAsk {
  ask: number;
  app: string;
  url: string;
  port: number;
  path: string;
}

/** The page's own windows open at once, at most; the size one starts at (units); the characters of a title. */
const MAX_PAGE_WINDOWS = 16;
const WEB_WIDTH = 800;
const WEB_HEIGHT = 600;
const FILES_WIDTH = 760;
const FILES_HEIGHT = 500;
const TASKS_WIDTH = 640;
const TASKS_HEIGHT = 460;
const NOTEPAD_WIDTH = 640;
const NOTEPAD_HEIGHT = 480;
/** A notepad's least size: its bars whole (the find bar's too), some text between them; the other windows of the page's, 1. */
const NOTEPAD_MIN = [360, 200];
const leastOf = (w: PageWindow): number[] => (w.notepad ? NOTEPAD_MIN : [1, 1]);
const PICK_WIDTH = 720;
const PICK_HEIGHT = 460;
const MAX_TITLE = 256;
/** The directories the shell's views are told about, at most (a path is pick.ts's filesPath). */
const MAX_WATCHED = 32;
/** How long a watched directory's changes are to be quiet before the page hears of them, and how long it waits at most while they go on. */
const DIR_SETTLE_MS = 100;
const DIR_MAX_SETTLE_MS = 1000;
/** How long a Link's launch waits for the embedder to say whether its page opens. */
const ASK_MS = 30_000;
/** What a picture of the output shows where a web window is: its content is the page's, not the display's. */
const WEB_PLACEHOLDER = [0x3c, 0x44, 0x52, 0xff];

const RUNTIME_DIR = '/run/user/0';
const SOCKET = 'wayland-0';
/** The session bus's socket (portal.ts). */
const BUS = 'bus';
const MAX_CLIENTS = 64;
/** Sub-surfaces in sub-surfaces: toolkits nest a few; deeper only exhausts the stack of what walks the tree (K12). */
const MAX_SUBSURFACE_DEPTH = 64;
/** The largest shared-memory pool, buffer side and output side. */
const MAX_POOL = 256 << 20;
const MAX_SIDE = 8192;
/**
 * A cursor image's longest side: browsers show none much larger (128 CSS pixels in Chromium and Firefox; 256 is that
 * at scale 2), and a larger one would only cost the kernel and the page its copies and its PNG.
 */
const MAX_CURSOR = 256;
/** wl_seat capabilities: pointer and keyboard. */
const CAPABILITIES = 3;
/** wl_output.mode flags: current and preferred. */
const MODE_FLAGS = 3;
/** xdg_toplevel's states. */
const MAXIMIZED = 1;
const FULLSCREEN = 2;
const RESIZING = 3;
const ACTIVATED = 4;
/** The values xdg_toplevel.resize_edge has (TOP, BOTTOM, LEFT, RIGHT and their corners). */
const RESIZE_EDGES = new Set([0, 1, 2, 4, 5, 6, 8, 9, 10]);
/** zxdg_toplevel_decoration_v1's modes. */
const CLIENT_SIDE = 1;
const SERVER_SIDE = 2;
/** zwp_pointer_constraints_v1's lifetimes. */
const ONESHOT = 1;
const PERSISTENT = 2;
const STATES: readonly WindowState[] = ['normal', 'maximized', 'fullscreen', 'minimized', 'tiled-left', 'tiled-right'];
/** A window's half of the work area, as its state says ('' for none); where letting go of a move puts it, maximized too. */
type Tiled = '' | 'tiled-left' | 'tiled-right';
type Zone = Tiled | 'maximized';
/** The tiled state that `state` is, or ''. */
const tiling = (state: string): Tiled => (state[0] === 't' ? (state as Tiled) : '');
/**
 * A move let go with the pointer this near the output's left or right edge (units, or past it) tiles the window to that
 * half of the work area, near its top maximizes it; a tiled or maximized window's title bar dragged further than this goes back to normal.
 */
const SNAP = 8;
/** Two presses on a title bar this soon one after the other and this close together (units) maximize or restore the window. */
const DOUBLE_PRESS_MS = 400;
const DOUBLE_PRESS_SLOP = 4;
/** Moved, a window keeps this much of it on the output (units), its title bar below the top. */
const REACH = 32;
/** On a page with a shell, a new window whose frame takes this much of the work area or more starts maximized (as GNOME's auto-maximize). */
const BIG_SHARE = 0.8;
const BTN_LEFT = 0x110;
/** What a wheel step moves (as Weston). */
const STEP = 10;
/** wl_keyboard.keymap's format: XKB's text format. */
const XKB_V1 = 1;
/** Key repeat (wl_keyboard.repeat_info, which clients carry out): 25 a second, after 600 ms. */
const REPEAT_RATE = 25;
const REPEAT_DELAY = 600;
const BACKGROUND = [0x20, 0x20, 0x20, 0xff];
/** The refresh rate wl_output.mode gives on a page, whose frames come at the rate of its screen (nominal). */
const PAGE_RATE = 60;

interface Pool {
  file: FileHandle;
  size: number;
  /** The pool object, if not destroyed, and its buffers. */
  refs: number;
}

interface Buffer {
  res: Resource;
  /** Where its pixels are: a pool's (wl_shm), or a GPU worker's canvas (h5box_gpu_surface_v1.create_buffer, then pool is null). */
  pool: Pool | null;
  gpu: GpuSurface | null;
  offset: number;
  width: number;
  height: number;
  stride: number;
  format: number;
  /** The surfaces showing it. */
  shownOn: Set<Surface>;
  /** Draws of it the page's painter has not finished with; its release waits for them (releaseDue). */
  lent: number;
  releaseDue: boolean;
}

/**
 * A surface a process draws with EGL (h5box_gpu_v1.get_surface): its frames are on a canvas of its GPU worker's
 * (src/gpu), which the page gives the worker, not in memory; `key` is the surface's number in that worker.
 */
interface GpuSurface {
  res: Resource;
  surface: Surface;
  key: number;
  link: GpuLink;
}

/** How long screenshot() waits for a GPU worker's next frame of a surface before leaving the surface out. */
const CAPTURE_MS = 1000;
/** How long input(..., { sync: true }) waits for a client's pong and window commit before going on. */
const SYNC_MS = 500;

/** Pixels to draw: rows of `stride` bytes, B G R A (A unused for XRGB8888), premultiplied. */
interface Pixels {
  bytes: Uint8Array;
  width: number;
  height: number;
  stride: number;
  format: number;
}

/** A wl_region: rectangles added and taken away, in order (units); a point is in it if the last one holding it added. */
type Region = { add: boolean; x: number; y: number; width: number; height: number }[];

function inRegion(r: Region, x: number, y: number): boolean {
  let inside = false;
  for (const o of r) if (x >= o.x && y >= o.y && x < o.x + o.width && y < o.y + o.height) inside = o.add;
  return inside;
}

/**
 * A surface's double-buffered state, as requests set it until a commit applies it (a synchronized sub-surface's
 * waits for its parent's): its buffer (undefined: unchanged), scale, damage, frame callbacks, input region (null:
 * all of it; undefined: unchanged), how far an attach moved its content (a cursor's hotspot moves back so far), and
 * its viewport's source and destination (null: none; undefined: unchanged).
 */
interface SurfaceState {
  buffer: Buffer | null | undefined;
  scale: number | undefined;
  damaged: boolean;
  frames: Resource[];
  input: Region | null | undefined;
  dx: number;
  dy: number;
  source: Rect | null | undefined;
  destination: { width: number; height: number } | null | undefined;
}

const newState = (): SurfaceState => ({ buffer: undefined, scale: undefined, damaged: false, frames: [], input: undefined, dx: 0, dy: 0, source: undefined, destination: undefined });

/** State `b` committed after `a`, both waiting (a synchronized sub-surface's). */
const mergeState = (a: SurfaceState, b: SurfaceState): SurfaceState => ({
  buffer: b.buffer !== undefined ? b.buffer : a.buffer,
  scale: b.scale ?? a.scale,
  damaged: a.damaged || b.damaged,
  frames: [...a.frames, ...b.frames],
  input: b.input !== undefined ? b.input : a.input,
  dx: a.dx + b.dx,
  dy: a.dy + b.dy,
  source: b.source !== undefined ? b.source : a.source,
  destination: b.destination !== undefined ? b.destination : a.destination,
});

/** What makes a surface a sub-surface (wl_subsurface): its parent (null once the parent is gone) and place in it, units. */
interface Subsurface {
  res: Resource;
  parent: Surface | null;
  x: number;
  y: number;
  /** set_position, which the parent's next commit applies. */
  at: { x: number; y: number } | null;
  sync: boolean;
}

class Surface {
  readonly res: Resource;
  pending = newState();
  /** Commits of a synchronized sub-surface, waiting for its parent's. */
  cached: SurfaceState | null = null;
  buffer: Buffer | null = null;
  /** The last frame of a buffer destroyed while it was shown. */
  kept: Pixels | null = null;
  scale = 1;
  /** Where pointer input lands on it (null: anywhere). */
  input: Region | null = null;
  role: 'xdg' | 'cursor' | 'subsurface' | null = null;
  xdg: XdgSurface | null = null;
  sub: Subsurface | null = null;
  /** It and its sub-surfaces, bottom to top, as committed; and as its next commit makes them (new ones, place_above, place_below). */
  stack: Surface[] = [this];
  pendingStack: Surface[] | null = null;
  /** On a page: its canvas (0: none yet); the serial of the draw of it the painter has not finished, and whether it shows something else since. */
  canvas = 0;
  drawing = 0;
  stale = false;
  /** Its h5box_gpu_surface_v1, if a process's GPU worker draws it. */
  gpu: GpuSurface | null = null;
  /** Its wp_viewport and wp_fractional_scale_v1, if it has them; the viewport's source (units of the buffer at its scale) and destination. */
  viewport: Resource | null = null;
  fractional: Resource | null = null;
  source: Rect | null = null;
  destination: { width: number; height: number } | null = null;
  /** The pointer constraint its client asked for on it (one at most). */
  constraint: Constraint | null = null;

  constructor(res: Resource) {
    this.res = res;
  }

  get client(): Client {
    return this.res.client;
  }
  /** Size in units: its viewport's destination, else its source; else buffer pixels over the buffer scale. */
  get width(): number {
    const p = this.buffer ?? this.kept;
    return p ? (this.destination?.width ?? this.source?.width ?? Math.floor(p.width / this.scale)) : 0;
  }
  get height(): number {
    const p = this.buffer ?? this.kept;
    return p ? (this.destination?.height ?? this.source?.height ?? Math.floor(p.height / this.scale)) : 0;
  }
  /** The part of its content it shows, in buffer pixels: its viewport's source; else all of it (in whole units without a destination). */
  get crop(): Rect {
    const p = (this.buffer ?? this.kept)!;
    const k = this.scale;
    if (this.source) return { x: this.source.x * k, y: this.source.y * k, width: this.source.width * k, height: this.source.height * k };
    if (this.destination) return { x: 0, y: 0, width: p.width, height: p.height };
    return { x: 0, y: 0, width: this.width * k, height: this.height * k };
  }
  /** Committed content. */
  get mapped(): boolean {
    return !!(this.buffer ?? this.kept);
  }
}

/**
 * A pointer constraint (zwp_pointer_constraints_v1) on a surface: a lock (zwp_locked_pointer_v1), or a confinement
 * (zwp_confined_pointer_v1), which never activates: a browser can lock the pointer, not confine it. Its region (null:
 * the whole surface), and the one set_region gives at the surface's next commit; active; defunct (a oneshot one once
 * deactivated, or its surface gone): never active again.
 */
interface Constraint {
  res: Resource;
  lock: boolean;
  persistent: boolean;
  region: Region | null;
  pending: Region | null | undefined;
  active: boolean;
  defunct: boolean;
}

/** A configure sequence sent: its serial, and the states it gave (a toplevel's) or the place (a popup's). */
interface Configured {
  serial: number;
  maximized: boolean;
  fullscreen: boolean;
  tiled: Tiled;
  rect?: Rect;
}

class XdgSurface {
  readonly res: Resource;
  readonly surface: Surface;
  /** The xdg_wm_base that made it: its errors are that interface's. */
  readonly wm: Resource;
  toplevel: Toplevel | null = null;
  popup: Popup | null = null;
  /** The popups whose parent it is, oldest first. */
  readonly children = new Set<Popup>();
  /** The first commit (that asks for the first configure) was made. */
  started = false;
  /** A configure was acknowledged: buffers may be attached. */
  configured = false;
  /** Configures sent and not acknowledged; the one acknowledged since the last commit; the serial of the last one committed. */
  sent: Configured[] = [];
  acked: Configured | null = null;
  committed = 0;
  geometry: { x: number; y: number; width: number; height: number } | null = null;
  pendingGeometry: XdgSurface['geometry'] | undefined = undefined;

  constructor(res: Resource, surface: Surface, wm: Resource) {
    this.res = res;
    this.surface = surface;
    this.wm = wm;
  }
}

/** An xdg_popup: its parent's xdg_surface and the positioner's rules it is placed by (a copy of them). */
class Popup {
  readonly res: Resource;
  readonly xdg: XdgSurface;
  readonly parent: XdgSurface | null;
  rules: Rules;
  /** Its window geometry relative to its parent's (units): as its client committed it, and as the last configure gave it. */
  rect: Rect = { x: 0, y: 0, width: 0, height: 0 };
  asked: Rect | null = null;
  /** It asked for an explicit grab (xdg_popup.grab). */
  grab = false;
  /** The window it is shown in (Window.popups), while it is; dismissed (popup_done sent): never shown again. */
  window: Window | null = null;
  dismissed = false;

  constructor(res: Resource, xdg: XdgSurface, parent: XdgSurface | null, rules: Rules) {
    this.res = res;
    this.xdg = xdg;
    this.parent = parent;
    this.rules = rules;
  }
}

/** A positioner's rules as a popup keeps them (later changes to the positioner do not move it). */
const copyRules = (r: Rules): Rules => ({ ...r, anchorRect: r.anchorRect && { ...r.anchorRect } });

class Toplevel {
  readonly res: Resource;
  readonly xdg: XdgSurface;
  title = '';
  appId = '';
  window: Window | null = null;
  /** Its zxdg_toplevel_decoration_v1, and the mode its client asked for there (0: none). */
  decoration: Resource | null = null;
  mode = 0;
  /** The states it is asked to be in (configure), those of the last configure its client committed, and minimized (the display's alone). */
  maximized = false;
  fullscreen = false;
  /** Fullscreen as its client asked (set_fullscreen), which on a page the page goes to with it. */
  ownFullscreen = false;
  /** Tiled to a half of the work area, as maximized is: under fullscreen it stays, and comes back after. */
  tiled: Tiled = '';
  applied: { maximized: boolean; fullscreen: boolean; tiled: Tiled } = { maximized: false, fullscreen: false, tiled: '' };
  minimized = false;
  /** Its client's bounds (set_min_size, set_max_size; 0: none), in units, and those its next commit sets. */
  min: [number, number] = [0, 0];
  max: [number, number] = [0, 0];
  pendingMin: [number, number] | null = null;
  pendingMax: [number, number] | null = null;
  /** A size asked of the client (units), which configures carry until it commits after the last of them (sizeSerial). */
  size: [number, number] | null = null;
  sizeSerial = 0;
  /** An interactive resize goes on (configure says resizing); the serial of its last configure not acknowledged, and whether a newer size waits for that. */
  resizing = false;
  resizeSent = 0;
  resizeWanted = false;
  /** Its size in the normal state, to go back to from maximized, fullscreen or tiled. */
  normalSize: [number, number] | null = null;
  /** A resize by the left or top edge keeps the right or bottom one where it is, until the client commits after configure `until` (0: going on). */
  anchor: { edges: number; right: number; bottom: number; until: number } | null = null;
  /**
   * Where its geometry goes once its client commits after configure `serial` (update() with a size and a place); with
   * `share`, `x` is the pointer's, `share` of its width to the left of it (dragged off from tiled or maximized).
   */
  placeAt: { serial: number; x: number; y: number; share?: number } | null = null;

  constructor(res: Resource, xdg: XdgSurface) {
    this.res = res;
    this.xdg = xdg;
  }
}

interface Window {
  id: number;
  top: Toplevel;
  /** Where the window's geometry starts on the output in its normal state, in units. */
  x: number;
  y: number;
  /** Its popups shown, bottom to top. */
  popups: Popup[];
}

/**
 * A window of the page's own: no client, no surface; what it shows is the page's. A web window (docs/desktop.md 网页窗口:
 * `web`, a page of the box's own server in an iframe) or a file window of the desktop's (文件窗口: `files`, a directory
 * the shell draws itself). It is in the stack with the clients' windows; its place, size and states are the display's
 * alone, in effect at once.
 */
interface PageWindow {
  id: number;
  web?: WebContent;
  files?: FilesContent;
  /** The desktop's task manager (docs/desktop.md 任务管理器). */
  tasks?: true;
  /** The desktop's notepad (docs/desktop.md 记事本) on file `path` (closing it asks its page first). */
  notepad?: { path: string };
  /** The desktop's file chooser (docs/desktop.md 选择框), what it was asked. */
  picker?: PickOptions;
  /** The desktop's browser application (docs/browser.md). */
  browser?: true;
  /** The window it is modal over (docs/desktop.md 选择框 模态): kept above it, which takes no input while it is there; `flash`: how many times a press on that one brought it forward. */
  over?: Shown;
  flash?: number;
  /** A web window's address in the box (WindowInfo.url); '' for a file window. */
  address: string;
  title: string;
  /** Where its geometry starts in its normal state, and its size then, in units. */
  x: number;
  y: number;
  width: number;
  height: number;
  state: Exclude<WindowState, 'minimized'>;
  minimized: boolean;
}

/** A window of the stack: a client's, or one of the page's own (a web window, a file window). */
type Shown = Window | PageWindow;
const isPage = (w: Shown): w is PageWindow => !('top' in w);
/**
 * What a window of the page's own is (WindowInfo.kind): a web window, or one the desktop draws itself (a file window, the
 * task manager), which takes the keyboard from the page as the desktop gives it (FromPage keyboard). Another kind of the
 * desktop's own: a flag here and in ScreenWindow, its open call (openPage), its name in kindOf().
 */
const kindOf = (w: PageWindow): NonNullable<WindowInfo['kind']> => (w.web ? 'web' : w.files ? 'files' : w.notepad ? 'notepad' : w.picker ? 'picker' : w.browser ? 'browser' : 'tasks');

/** A surface shown as part of a window, where it starts relative to the window's surface (units). */
interface Placed {
  s: Surface;
  x: number;
  y: number;
}

/**
 * What one client has bound of the seat and the output; the serial of the last wl_pointer.enter it was sent, and of
 * the last press of a button or key (what a popup's grab answers).
 */
interface Seat {
  pointers: Set<Resource>;
  /** Its zwp_relative_pointer_v1 objects. */
  relative: Set<Resource>;
  keyboards: Set<Resource>;
  outputs: Set<Resource>;
  entered: number;
  pressed: number;
}

/** The cursor a client set while the pointer was on one of its surfaces: a surface's (null: hidden) and its hotspot, or a shape's value. */
type Cursor = { surface: Surface | null; x: number; y: number } | { shape: number };

/** The page the display is attached to (screen.ts). */
interface Screen {
  page: MessagePort;
  painter: MessagePort;
  visible: boolean;
  /** A tick was asked of the painter and has not come. */
  ticking: boolean;
  /** The layout last sent, as JSON. */
  layout: string;
  /** The seq of the last FromPage keyboard: each layout says it (ToPage layout heard). */
  heard: number;
  /** Draws the painter has not said it is done with, by serial: their surface and buffer, what lets the client's memory go, the message. */
  drawing: Map<number, { surface: Surface; buffer: Buffer | null; done: () => void; message: ToPainter }>;
  /** The cursor the page shows over the windows, as last sent. */
  cursor: ScreenCursor;
  /** The painter could not read a draw (FromPainter's unreadable): draws go as copies, not views of the clients' memory. */
  copies: boolean;
  /** The page's shell, which frames windows; null: none. */
  shell: ShellMetrics | null;
  /** The page passes text between the selection and the system's clipboard. */
  clipboard: boolean;
  /** What the page was last told programs want of the browser (ToPage lock, fullscreen). */
  lockWanted: boolean;
  fullscreenWanted: boolean;
  /** The text field the page was last told of (ToPage field), as JSON: 'null' for none. */
  field: string;
  /** The page shows a desktop (ScreenInit.desktop): it hears of the applications and the launches. */
  desktop: boolean;
  /** Whether the page may resume a paused agent via FromPage { type: 'agent', action: 'resume' }. */
  allowResume: boolean;
  /** Default LANG for launch() while attached (posixLocale(ScreenInit.lang)); undefined when none was given. */
  lang?: string;
}

/** A move or resize the display makes of a window as the pointer goes, until the buttons are up: by its frame, or as its client asked. */
interface Grab {
  w: Shown;
  /** 0: a move; else the edges resized (TOP, BOTTOM, LEFT, RIGHT). */
  edges: number;
  /** It takes the buttons and moves nothing (a web window's press that starts no move: a double press, another button). */
  hold?: true;
  /** A tiled or maximized window's move: nothing moves until the pointer is SNAP away, then it is normal again (dragOff()). */
  stuck: boolean;
  /** Dragged off: the share of its width left of the pointer, and how far the pointer is below its geometry's top (units). */
  share?: number;
  below?: number;
  /** Where letting go may put it (snapsOf(): 0 nowhere, 1 maximized, 2 a half too), and would now ('': where it is). */
  snaps: number;
  zone: Zone;
  /** Where the pointer and the window's geometry were when it began, in units. */
  px: number;
  py: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

const now32 = (): number => Math.floor(performance.now()) >>> 0;

function positive(name: string, v: unknown, fallback: number, max: number, integer = true): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !(v > 0) || v > max || (integer && !Number.isInteger(v))) throw new DisplayError(EINVAL, `${name}: not ${integer ? 'an integer' : 'a number'} from 1 to ${max}: ${String(v)}`);
  return v;
}

/** The agent's quiet/idle times, handoff mode, and page resume flag attach() gives (ScreenInit.agent); defaults for invalid values. */
function agentTimes(a: ScreenInit['agent']): { quietMs?: number; idleMs?: number; handoff: 'quiet' | 'pause'; allowResume: boolean } {
  const ms = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 60000 ? (v as number) : undefined);
  return { quietMs: ms(a?.quietMs), idleMs: ms(a?.idleMs), handoff: a?.handoff === 'pause' ? 'pause' : 'quiet', allowResume: a?.allowResume === true };
}

/** A shell's metric (ShellMetrics, units): an integer from 0 to 256, else 0. */
const metric = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 256 ? (v as number) : 0);

/** The options with their defaults; EINVAL for one out of range. */
function settings(o: DisplayOptions): Required<DisplayOptions> {
  if (typeof o !== 'object' || o === null) throw new DisplayError(EINVAL, 'the options are not an object');
  const scale = o.scale === undefined ? 1 : scaleOf(o.scale);
  if (scale === null) throw new DisplayError(EINVAL, `scale: not a number from 1 to 4 in 120ths: ${String(o.scale)}`);
  return {
    width: positive('width', o.width, 1280, MAX_SIDE),
    height: positive('height', o.height, 800, MAX_SIDE),
    scale,
    frameRate: positive('frameRate', o.frameRate, 10, 240, false),
  };
}

/** Whether two cursors are the same: the same name, or images alike in every pixel, size, hotspot and scale. */
function sameCursor(a: ScreenCursor, b: ScreenCursor): boolean {
  if (typeof a === 'string' || typeof b === 'string') return a === b;
  return a.width === b.width && a.height === b.height && a.x === b.x && a.y === b.y && a.scale === b.scale && a.rgba.every((v, i) => v === b.rgba[i]);
}

export class Display implements ClientHost {
  /** The output, as enable() gave it or, attached, as the page has it. */
  width: number;
  height: number;
  scale: number;
  readonly frameRate: number;
  /** The output enable() gave: the display's without a page. */
  private readonly headless: { width: number; height: number; scale: number };
  private screen: Screen | null = null;
  private drawSerial = 0;
  private readonly host: DisplayHost;
  private readonly clients = new Set<Client>();
  private readonly seats = new Map<Client, Seat>();
  private readonly buffers = new WeakMap<Resource, Buffer>();
  private readonly surfaces = new WeakMap<Resource, Surface>();
  /** Surfaces GPU workers draw (Surface.gpu). */
  private readonly gpuSurfaces = new Set<Surface>();
  private readonly xdgs = new WeakMap<Resource, XdgSurface>();
  private readonly toplevels = new WeakMap<Resource, Toplevel>();
  private readonly regions = new WeakMap<Resource, Region>();
  private readonly positioners = new WeakMap<Resource, Rules>();
  /** The wp_fractional_scale_v1 objects, told the scale again when it changes. */
  private readonly fractionals = new Set<Resource>();
  /** Mapped windows and web windows, bottom to top: the one stack. */
  private readonly stack: Shown[] = [];
  /** The clients' windows of the stack, bottom to top (what input goes to: web windows are the page's). */
  private get windows(): Window[] {
    return this.stack.filter((w): w is Window => !isPage(w));
  }
  /** The window of the page's own with the keyboard (then no client has it: focus is null). */
  private pageFocus: PageWindow | null = null;
  /** The file choosers open, each with its asker's resolve (pick()). */
  private readonly picks = new Map<PageWindow, (answer: PickAnswer) => void>();
  /** The directories the page's views show (watchFiles()), each with what stops its watch; those changed and not told yet. */
  private readonly watchedDirs = new Map<string, () => void>();
  private readonly changedDirs = new Set<string>();
  private dirTimer: ReturnType<typeof setTimeout> | null = null;
  private dirSince = 0;
  private unwatchMounts: (() => void) | null = null;
  /** Asks the embedder whether a Link's page opens, and where (ServiceEvent 'webAsk'), and the asks waiting for its answer (webAnswer()). */
  asker: ((ask: WebAsk) => void) | null = null;
  private readonly asks = new Map<number, { resolve(reply: unknown): void; timer: ReturnType<typeof setTimeout> }>();
  private nextAsk = 1;
  /** The session bus and its file chooser portal (bus-gate.ts, portal.ts), from start(); when each window last got the keyboard. */
  private portal: BusGate | null = null;
  private readonly focusedAt = new WeakMap<Window, number>();
  private focusCount = 0;
  private nextWindow = 1;
  private nextCanvas = 1;
  /** The cursor the client under the pointer set since the pointer came to it (null: none yet, the default). */
  private cursor: Cursor | null = null;
  private placed = 0;
  /** With a shell, where the cascade starts (units on from its first place): it goes half a step on each time it starts over. */
  private half = 0;
  private serial = 0;
  private focus: Window | null = null;
  /** The popups that grab, bottom to top (each the parent of the next); the surface with the keyboard. */
  private grabs: Popup[] = [];
  private keyboardOn: Surface | null = null;
  /** Dismissals under way (dismiss() of a popup on a popup): the keyboard moves once they are done. */
  private dismissing = 0;
  /** Buttons whose press dismissed the grabbing popups (or came after it): the pointer is no surface's until they are up. */
  private readonly swallowed = new Set<number>();
  /** Where the pointer is, in units, and the surface under it; `away`: it left the windows for the page (FromPage's leave). */
  private pointerX = 0;
  private pointerY = 0;
  private pointerOn: Surface | null = null;
  private away = false;
  /**
   * Pointer constraints that exist (nothing is looked at while there are none), the lock active, and whether the
   * browser has locked the pointer to the page (a lock activates on a page only then; headless at once).
   */
  private constraints = 0;
  private locked: Constraint | null = null;
  private pageLock = false;
  /** A move or resize going on, and the last press on a title bar (two make a double press). */
  private moving: Grab | null = null;
  private titlePress: { w: Shown; at: number; x: number; y: number } | null = null;
  /** Who hears of the windows when they change (watch()), and the list it heard last, as JSON. */
  private watcher: ((windows: WindowInfo[]) => void) | null = null;
  private watched = '[]';
  private refreshing = false;
  /** Buttons down, and the surface the first of them went down on: the pointer stays on it until all are up (an implicit grab). */
  private readonly buttonsDown = new Set<number>();
  private grab: Surface | null = null;
  private readonly keysDown = new Set<number>();
  private readonly mods = new Modifiers();
  private frames: Resource[] = [];
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  private lastFrame = -Infinity;
  /** The file wl_keyboard.keymap sends (keymap.ts, with its terminating NUL), and its size. */
  private keymap: FileHandle | null = null;
  private keymapSize = 0;
  private readonly log_: (message: string) => void;
  private readonly clipboard: Clipboard;
  /** zwp_text_input_v3: what input methods compose and commit, for the client with the keyboard. */
  private readonly textInputs = new TextInputs(() => this.refresh());
  /** zwp_idle_inhibitor_v1 objects, counted by the surface each is on (WindowInfo.inhibitsIdle). */
  private readonly inhibitors = new Map<Surface, number>();
  /**
   * Drags from outside the box (dnd.ts); the page hears what its dropEffect should be. The embedder's drops, one after
   * another (and after a drop of the page's that is going into the box); while one is under way, the drag is not the page's.
   */
  private readonly drags: Drags;
  private dropping: Promise<void> = Promise.resolve();
  /** The box's applications (apps.ts, display.apps.js), loaded when first needed; who hears they changed (watchApps). */
  private appRegistry: Apps | null = null;
  private appsLoading: Promise<Apps> | null = null;
  private appsFailed = false;
  private appsWatch = { page: false, embedder: false };
  private appsWatcher: (() => void) | null = null;
  /**
   * The user's input and an agent's on the one seat (arbiter.ts). Who is operating goes to the page and the watcher
   * (operator()) once an agent has called, or someone watches: before, nothing is sent and no timer runs.
   */
  private readonly arbiter = new Arbiter(() => performance.now());
  private agentSeen = false;
  /** The groups of the processes an agent started (launch() with source 'agent', started()), while they last (DisplayHost.process). */
  private readonly agentGroups = new WeakSet<object>();
  private operatorWatcher: ((operator: Operator) => void) | null = null;
  private operatorTold = '';
  private operatorTimer: ReturnType<typeof setTimeout> | null = null;
  /** Each client's live xdg_wm_base resources, for ping/pong round trips (waitSynced). */
  private readonly wmBases = new Map<Client, Set<Resource>>();
  /** Pending input(..., { sync: true }) waits: resolved on matching pong + subsequent window commit, user takeover, disconnect or SYNC_MS. */
  private readonly syncWaiters = new Set<{ client: Client; serial: number; ponged: boolean; step(): void; done(): void }>();
  /** Whether the input being fed committed text through a text input (input(): its sync waits a frame more). */
  private textCommitted = false;
  /** Whether the input being fed is an agent's (input() with source 'agent'): its printable ASCII is typed as keys. */
  private agentFeeding = false;

  constructor(host: DisplayHost, options: DisplayOptions = {}, log: (message: string) => void = () => {}) {
    this.host = host;
    this.log_ = log;
    this.clipboard = new Clipboard(host, () => this.focus?.top.res.client ?? null, () => this.copied());
    this.drags = new Drags(host, (c) => this.clipboard.deviceOf(c), () => ++this.serial, (m) => this.screen?.page.postMessage(m), (x, y) => this.dragTo(x, y), () => this.updatePointer(), log);
    ({ width: this.width, height: this.height, scale: this.scale, frameRate: this.frameRate } = settings(options));
    this.headless = { width: this.width, height: this.height, scale: this.scale };
  }

  /** Starts listening; clients may connect from now on. */
  start(): DisplayInfo {
    const wayland = this.host.listen(`${RUNTIME_DIR}/${SOCKET}`);
    // The windows as the portal looks for a caller's (portal.ts Windows).
    const windows = () => this.windows.map((w) => [w.top.res.client.pid, w.id, this.focusedAt.get(w) ?? 0, this.appOf(w.top).app || w.top.appId] as const);
    this.portal = new BusGate(this.host.listen(`${RUNTIME_DIR}/${BUS}`), this.host, windows, this.log_, this);
    const keymap = new TextEncoder().encode(`${keymapText()}\0`);
    this.keymap = this.host.createFile(keymap);
    this.keymapSize = keymap.byteLength;
    void this.acceptLoop(wayland);
    return this.info();
  }

  info(): DisplayInfo {
    return {
      width: this.width,
      height: this.height,
      scale: this.scale,
      frameRate: this.frameRate,
      socket: `${RUNTIME_DIR}/${SOCKET}`,
      env: { XDG_RUNTIME_DIR: RUNTIME_DIR, WAYLAND_DISPLAY: SOCKET, DBUS_SESSION_BUS_ADDRESS: `unix:path=${RUNTIME_DIR}/${BUS}` },
      ...(this.screen?.lang && { lang: this.screen.lang }),
    };
  }

  /** Whether `options` ask for this display as it is (enable() again). */
  matches(options: DisplayOptions): boolean {
    const o = settings(options);
    const h = this.headless;
    return o.width === h.width && o.height === h.height && o.scale === h.scale && o.frameRate === this.frameRate;
  }

  private async acceptLoop(wayland: Listener): Promise<void> {
    for (;;) {
      const conn = await wayland.accept();
      if (this.clients.size >= MAX_CLIENTS) {
        this.log_(`display: more than ${MAX_CLIENTS} clients: the connection of process ${conn.pid} is closed`);
        conn.close();
        continue;
      }
      const client = new Client(conn, this);
      this.clients.add(client);
      this.seats.set(client, { pointers: new Set(), relative: new Set(), keyboards: new Set(), outputs: new Set(), entered: 0, pressed: 0 });
      client.display.impl = {
        sync: (cb: Resource) => {
          cb.post('done', this.serial);
          cb.destroy();
        },
        get_registry: (reg: Resource) => this.registry(reg),
      };
      void client.run();
    }
  }

  // --- ClientHost --------------------------------------------------------------

  release(file: FileHandle): void {
    this.host.release(file);
  }

  gone(client: Client): void {
    this.clients.delete(client);
    this.seats.delete(client);
    this.wmBases.delete(client);
    for (const w of [...this.syncWaiters]) if (w.client === client) w.done();
  }

  log(message: string): void {
    this.log_(message);
  }

  // --- globals -----------------------------------------------------------------

  /** Whether the display offers global `iface`: h5box_gpu_v1 only where processes have GPU workers. */
  private offers(iface: string): boolean {
    return iface !== 'h5box_gpu_v1' || !!this.host.gpu;
  }

  private registry(reg: Resource): void {
    GLOBALS.forEach(([name, version], i) => this.offers(name) && reg.post('global', i + 1, name, version));
    reg.impl.bind = (name: number, iface: string, version: number, id: number) => {
      const g = GLOBALS[name - 1];
      if (!g || g[0] !== iface || version < 1 || version > g[1] || !this.offers(iface)) reg.fail(ERR.display.invalidObject, `invalid global ${iface} (${name}) at version ${version}`);
      this.bind(reg.client.create(id, INTERFACES.get(iface)!, version));
    };
  }

  private bind(res: Resource): void {
    const seat = this.seats.get(res.client)!;
    switch (res.iface.name) {
      case 'wl_compositor':
        res.impl = {
          create_surface: (s: Resource) => this.newSurface(s),
          create_region: (r: Resource) => {
            const region: Region = [];
            this.regions.set(r, region);
            const op = (add: boolean) => (x: number, y: number, width: number, height: number) => void region.push({ add, x, y, width, height });
            r.impl = { destroy: () => r.destroy(), add: op(true), subtract: op(false) };
          },
        };
        break;
      case 'wl_subcompositor':
        res.impl = {
          destroy: () => res.destroy(),
          get_subsurface: (r: Resource, s: Resource, parent: Resource) => this.newSubsurface(res, r, this.surfaces.get(s)!, this.surfaces.get(parent)!),
        };
        break;
      case 'wp_cursor_shape_manager_v1':
        res.impl = {
          destroy: () => res.destroy(),
          get_pointer: (d: Resource, p: Resource) => {
            d.impl = {
              destroy: () => d.destroy(),
              set_shape: (serial: number, shape: number) => {
                if (!Number.isInteger(shape) || shape < 1 || shape > CURSOR_SHAPES.length) d.fail(ERR.cursorShape.invalidShape, `invalid cursor shape ${shape}`);
                if (!p.destroyed) this.setCursor(p.client, serial, { shape });
              },
            };
          },
        };
        break;
      case 'wl_shm':
        res.impl.create_pool = (p: Resource, file: FileHandle, size: number) => this.newPool(res, p, file, size);
        res.post('format', ARGB8888);
        res.post('format', XRGB8888);
        break;
      case 'wl_seat':
        res.impl = {
          get_pointer: (p: Resource) => this.newPointer(seat, p),
          get_keyboard: (k: Resource) => this.newKeyboard(seat, k),
          get_touch: () => res.fail(ERR.seat.missingCapability, 'the seat has no touch'),
          release: () => res.destroy(),
        };
        res.post('capabilities', CAPABILITIES);
        res.post('name', 'seat0');
        break;
      case 'wl_output':
        seat.outputs.add(res);
        res.onDestroy = () => seat.outputs.delete(res);
        res.impl.release = () => res.destroy();
        this.postOutput(res);
        break;
      case 'xdg_wm_base': {
        let set = this.wmBases.get(res.client);
        if (!set) this.wmBases.set(res.client, (set = new Set()));
        set.add(res);
        res.onDestroy = () => {
          set.delete(res);
          if (!set.size) this.wmBases.delete(res.client);
        };
        res.impl = {
          destroy: () => res.destroy(),
          create_positioner: (p: Resource) => this.newPositioner(p),
          get_xdg_surface: (x: Resource, s: Resource) => this.newXdgSurface(res, x, this.surfaces.get(s)!),
          pong: (serial: number) => this.onPong(res.client, serial),
        };
        break;
      }
      case 'wl_data_device_manager':
        this.clipboard.bind(res);
        break;
      case 'ext_data_control_manager_v1':
        this.clipboard.bindControl(res);
        break;
      case 'zwp_text_input_manager_v3':
        this.textInputs.bind(res);
        break;
      case 'wp_viewporter':
        res.impl = {
          destroy: () => res.destroy(),
          get_viewport: (v: Resource, s: Resource) => this.newViewport(res, v, this.surfaces.get(s)!),
        };
        break;
      case 'wp_fractional_scale_manager_v1':
        res.impl = {
          destroy: () => res.destroy(),
          get_fractional_scale: (f: Resource, surface: Resource) => {
            const s = this.surfaces.get(surface)!;
            if (s.fractional) res.fail(ERR.fractionalScale.exists, 'the surface has a wp_fractional_scale_v1 already');
            s.fractional = f;
            this.fractionals.add(f);
            f.impl.destroy = () => f.destroy();
            f.onDestroy = () => {
              this.fractionals.delete(f);
              if (s.fractional === f) s.fractional = null;
            };
            f.post('preferred_scale', Math.round(this.scale * SCALE_STEPS));
          },
        };
        break;
      case 'zxdg_decoration_manager_v1':
        res.impl = {
          destroy: () => res.destroy(),
          get_toplevel_decoration: (d: Resource, top: Resource) => this.newDecoration(d, this.toplevels.get(top)!),
        };
        break;
      case 'h5box_gpu_v1':
        res.impl = {
          destroy: () => res.destroy(),
          get_surface: (g: Resource, surface: Resource, key: number) => this.newGpuSurface(res, g, this.surfaces.get(surface)!, key),
        };
        break;
      case 'zwp_relative_pointer_manager_v1':
        res.impl = {
          destroy: () => res.destroy(),
          get_relative_pointer: (r: Resource) => {
            seat.relative.add(r);
            r.impl.destroy = () => r.destroy();
            r.onDestroy = () => seat.relative.delete(r);
          },
        };
        break;
      case 'zwp_pointer_constraints_v1': {
        const constrain = (lock: boolean) => (c: Resource, s: Resource, _p: Resource, region: Resource | null, lifetime: number) => this.newConstraint(res, c, this.surfaces.get(s)!, region, lifetime, lock);
        res.impl = { destroy: () => res.destroy(), lock_pointer: constrain(true), confine_pointer: constrain(false) };
        break;
      }
      case 'zwp_idle_inhibit_manager_v1':
        res.impl = {
          destroy: () => res.destroy(),
          create_inhibitor: (i: Resource, surface: Resource) => {
            const s = this.surfaces.get(surface)!;
            const count = (n: number): void => void (n ? this.inhibitors.set(s, n) : this.inhibitors.delete(s));
            count((this.inhibitors.get(s) ?? 0) + 1);
            i.impl.destroy = () => i.destroy();
            i.onDestroy = () => {
              count(this.inhibitors.get(s)! - 1);
              this.refresh();
            };
            this.refresh();
          },
        };
        break;
    }
  }

  /**
   * zwp_pointer_constraints_v1.lock_pointer, confine_pointer: a constraint on `s` (already_constrained if it has one),
   * which constrain() activates when it may.
   */
  private newConstraint(manager: Resource, res: Resource, s: Surface, region: Resource | null, lifetime: number, lock: boolean): void {
    if (s.constraint) manager.fail(ERR.constraints.alreadyConstrained, 'the surface has a pointer constraint already');
    if (lifetime !== ONESHOT && lifetime !== PERSISTENT) res.client.display.fail(ERR.display.invalidMethod, `invalid pointer constraint lifetime ${lifetime}`);
    const c: Constraint = { res, lock, persistent: lifetime === PERSISTENT, region: region && [...this.regions.get(region)!], pending: undefined, active: false, defunct: false };
    s.constraint = c;
    this.constraints++;
    res.impl = {
      destroy: () => res.destroy(),
      set_region: (r: Resource | null) => (c.pending = r && [...this.regions.get(r)!]),
    };
    res.onDestroy = () => {
      this.constraints--;
      if (s.constraint === c) s.constraint = null;
      if (this.locked === c) this.locked = null;
      this.constrain();
    };
    this.constrain();
  }

  /**
   * The lock that may be active: on the surface under the pointer, whose window has the keyboard, with the pointer in
   * its region (only for it to activate: a locked pointer does not move).
   */
  private lockable(): Constraint | null {
    const s = this.pointerOn;
    const c = s?.constraint;
    if (!c?.lock || c.defunct || !this.focus || this.windowOf(s!) !== this.focus) return null;
    if (c.active || !c.region) return c;
    const at = this.local(s!);
    return inRegion(c.region, at.x, at.y) ? c : null;
  }

  /**
   * The lock that may be active is (on a page, once the browser has locked the pointer), and one that may not any
   * more is not: `unlocked`, a oneshot one defunct. On a page, the page hears whether a lock is wanted.
   */
  private constrain(): void {
    const screen = this.screen;
    if (!this.constraints && !this.locked && !screen?.lockWanted) return;
    const c = this.lockable();
    const on = c && (!screen || this.pageLock) ? c : null;
    const old = this.locked;
    if (old && old !== on) {
      this.locked = null;
      old.active = false;
      old.res.post('unlocked');
      if (!old.persistent) old.defunct = true;
    }
    if (on && !on.defunct && !this.locked) {
      this.locked = on;
      on.active = true;
      on.res.post('locked');
    }
    const wanted = !!c && !c.defunct;
    if (screen && screen.lockWanted !== wanted) {
      screen.lockWanted = wanted;
      screen.page.postMessage({ type: 'lock', on: wanted });
    }
  }

  /**
   * Relative motion (units) to the relative pointers of the client under the pointer, if it has any (whether it had):
   * the same as accelerated and not, which the page does not tell apart. The wl_pointer.frame is the caller's.
   */
  private relative(dx: number, dy: number): boolean {
    const s = this.pointerOn;
    const seat = s && this.seats.get(s.client);
    if (!seat?.relative.size || (!dx && !dy)) return false;
    // A 64-bit time in microseconds, of no particular base.
    const us = Math.round(performance.now() * 1000);
    for (const r of seat.relative) r.post('relative_motion', Math.floor(us / 2 ** 32), us >>> 0, dx, dy, dx, dy);
    return true;
  }

  /**
   * h5box_gpu_v1.get_surface: `s` is drawn by its client's GPU worker from now on, on a canvas of its own (a new one
   * on the page, which the page makes now and the worker gets: its context is made on it before anything is shown).
   */
  private newGpuSurface(manager: Resource, res: Resource, s: Surface, key: number): void {
    if (s.gpu) manager.fail(ERR.gpu.surfaceExists, 'the surface has an h5box_gpu_surface_v1 already');
    const link = this.host.gpu?.(res.client.pid);
    if (!link) manager.fail(ERR.gpu.noGpu, `process ${res.client.pid} has no GPU worker`);
    const g: GpuSurface = { res, surface: s, key, link: link! };
    s.gpu = g;
    this.gpuSurfaces.add(s);
    // Not the canvas a painter had for it, if it had one.
    s.canvas = this.nextCanvas++;
    if (this.screen) this.screen.page.postMessage({ type: 'gpu', surface: s.canvas });
    else g.link.canvas(key, null);
    res.impl = {
      destroy: () => res.destroy(),
      create_buffer: (b: Resource, width: number, height: number) => {
        if (!(width > 0 && height > 0 && width <= MAX_SIDE && height <= MAX_SIDE)) res.fail(ERR.gpuSurface.invalidSize, `invalid buffer ${width}x${height}`);
        const buffer: Buffer = { res: b, pool: null, gpu: g, offset: 0, width, height, stride: width * 4, format: ARGB8888, shownOn: new Set(), lent: 0, releaseDue: false };
        this.buffers.set(b, buffer);
        b.impl.destroy = () => b.destroy();
        b.onDestroy = () => {
          for (const x of buffer.shownOn) x.buffer = null;
          buffer.shownOn.clear();
        };
      },
    };
    res.onDestroy = () => {
      if (s.gpu !== g) return;
      s.gpu = null;
      this.gpuSurfaces.delete(s);
      // Whatever it shows next is the painter's again, on a canvas of its own.
      s.canvas = 0;
    };
  }

  /** What a wl_output is told of the output: when bound, and again when it changes (setOutput). */
  private postOutput(res: Resource): void {
    const model = this.screen ? 'page' : 'headless';
    const rate = this.screen ? PAGE_RATE : this.frameRate;
    res.post('geometry', 0, 0, Math.round((this.width * 25.4) / 96), Math.round((this.height * 25.4) / 96), 0, 'h5box', model, 0);
    res.post('mode', MODE_FLAGS, this.width, this.height, Math.round(rate * 1000));
    res.post('scale', Math.round(this.scale));
    res.post('done');
  }

  /**
   * The output is `width` × `height` pixels at `scale` from now on (if it changed, or `always`): every wl_output hears
   * of it, maximized and fullscreen windows are configured for it, and the others kept within reach.
   */
  private setOutput(width: number, height: number, scale: number, always = false): void {
    if (!always && width === this.width && height === this.height && scale === this.scale) return;
    const rescaled = scale !== this.scale;
    this.width = width;
    this.height = height;
    this.scale = scale;
    for (const seat of this.seats.values()) for (const out of seat.outputs) this.postOutput(out);
    if (rescaled) for (const f of this.fractionals) f.post('preferred_scale', Math.round(scale * SCALE_STEPS));
    for (const w of this.windows) {
      if (w.top.maximized || w.top.fullscreen || w.top.tiled) this.configure(w.top);
      if (this.screen) Object.assign(w, this.reach(w, w.x, w.y));
    }
    this.updatePointer();
    this.refresh();
  }

  /** The output in units. */
  private units(): { width: number; height: number } {
    return { width: Math.max(1, Math.floor(this.width / this.scale)), height: Math.max(1, Math.floor(this.height / this.scale)) };
  }

  // --- shared memory -------------------------------------------------------------

  private newPool(shm: Resource, res: Resource, file: FileHandle, size: number): void {
    const pool: Pool = { file, size, refs: 1 };
    const unref = (): void => {
      if (--pool.refs === 0) this.host.release(pool.file);
    };
    res.onDestroy = unref;
    if (size <= 0) shm.fail(ERR.shm.invalidStride, `invalid pool size ${size}`);
    if (size > MAX_POOL) shm.fail(ERR.shm.invalidFd, `a pool of ${size} bytes is larger than ${MAX_POOL}`);
    res.impl = {
      destroy: () => res.destroy(),
      resize: (next: number) => {
        if (next < pool.size) shm.fail(ERR.shm.invalidStride, 'a pool cannot shrink');
        if (next > MAX_POOL) shm.fail(ERR.shm.invalidFd, `a pool of ${next} bytes is larger than ${MAX_POOL}`);
        pool.size = next;
      },
      create_buffer: (b: Resource, offset: number, width: number, height: number, stride: number, format: number) => {
        if (format !== ARGB8888 && format !== XRGB8888) shm.fail(ERR.shm.invalidFormat, `unsupported format ${format}`);
        if (offset < 0 || width <= 0 || height <= 0 || width > MAX_SIDE || height > MAX_SIDE || stride < width * 4 || offset + stride * height > pool.size) {
          shm.fail(ERR.shm.invalidStride, `invalid buffer ${width}x${height}, stride ${stride} at ${offset} of a ${pool.size}-byte pool`);
        }
        const buffer: Buffer = { res: b, pool, gpu: null, offset, width, height, stride, format, shownOn: new Set(), lent: 0, releaseDue: false };
        pool.refs++;
        this.buffers.set(b, buffer);
        b.impl.destroy = () => b.destroy();
        b.onDestroy = () => {
          // A client that goes takes its surfaces with it: no need to keep their frames.
          for (const s of buffer.shownOn) {
            s.kept = b.client.dead ? null : this.pixels(buffer, true);
            s.buffer = null;
          }
          buffer.shownOn.clear();
          unref();
        };
      },
    };
  }

  /**
   * A buffer's pixels where the client keeps them (copied with `copy`); null, and the client dropped, if it has none
   * there. Null for a GPU worker's (its pixels are on a canvas: screenshot() asks the worker).
   */
  private pixels(b: Buffer, copy = false): Pixels | null {
    if (!b.pool) return null;
    const bytes = this.host.read(b.pool.file, b.offset, b.stride * b.height);
    if (!bytes) {
      b.res.client.postError(b.res.id, ERR.shm.invalidFd, 'error accessing SHM buffer');
      return null;
    }
    return { bytes: copy ? bytes.slice() : bytes, width: b.width, height: b.height, stride: b.stride, format: b.format };
  }

  // --- surfaces --------------------------------------------------------------------

  private newSurface(res: Resource): void {
    const s = new Surface(res);
    this.surfaces.set(res, s);
    res.impl = {
      destroy: () => res.destroy(),
      attach: (b: Resource | null, dx: number, dy: number) => {
        s.pending.buffer = b ? this.buffers.get(b)! : null;
        s.pending.dx += dx;
        s.pending.dy += dy;
      },
      damage: () => (s.pending.damaged = true),
      damage_buffer: () => (s.pending.damaged = true),
      frame: (cb: Resource) => s.pending.frames.push(cb),
      set_input_region: (r: Resource | null) => (s.pending.input = r ? [...this.regions.get(r)!] : null),
      commit: () => this.commit(s),
      set_buffer_transform: (t: number) => {
        if (t < 0 || t > 7) res.fail(ERR.surface.invalidTransform, `invalid transform ${t}`);
      },
      set_buffer_scale: (n: number) => {
        if (n < 1) res.fail(ERR.surface.invalidScale, `invalid scale ${n}`);
        s.pending.scale = n;
      },
    };
    res.onDestroy = () => {
      if (s.xdg?.toplevel) this.unmap(s.xdg.toplevel);
      if (s.xdg?.popup) this.unmapPopup(s.xdg.popup);
      if (this.keyboardOn === s) this.keyboardOn = null;
      const w = this.windowOf(s);
      if (s.sub) this.unparent(s);
      // Its sub-surfaces stay, out of the tree: unmapped until it, which they are part of, is gone (their wl_subsurface does nothing).
      for (const c of new Set([...s.stack, ...(s.pendingStack ?? [])])) if (c !== s && c.sub) c.sub.parent = null;
      s.stack = [s];
      s.pendingStack = null;
      this.show(s, null);
      if (this.cursor && 'surface' in this.cursor && this.cursor.surface === s) this.cursor = { surface: null, x: 0, y: 0 };
      // Its constraint is defunct (the client is to destroy it), unlocked first if it was locked.
      const c = s.constraint;
      if (c) {
        if (this.locked === c) this.locked = null;
        if (c.active) c.res.post('unlocked');
        Object.assign(c, { active: false, defunct: true });
        s.constraint = null;
      }
      if (this.pointerOn === s) this.pointerOn = null;
      if (this.grab === s) this.grab = null;
      if (w) {
        this.updatePointer();
        this.refresh();
      }
    };
  }

  /** wl_subcompositor.get_subsurface: `s` a sub-surface of `parent`, on top of its siblings once the parent commits. */
  private newSubsurface(compositor: Resource, r: Resource, s: Surface, parent: Surface): void {
    if ((s.role && s.role !== 'subsurface') || s.sub) compositor.fail(ERR.subcompositor.badSurface, 'the surface already has a role');
    let depth = 1;
    for (let p: Surface | null = parent; p; p = p.sub?.parent ?? null, depth++) {
      if (p === s) compositor.fail(ERR.subcompositor.badParent, 'the parent is the surface or one of its sub-surfaces');
    }
    // What is below `s` counts too: a chain may be built from the bottom up.
    for (let level = [s]; level.length > 0; depth++) {
      if (depth > MAX_SUBSURFACE_DEPTH) throw new ProtocolError(1, ERR.display.noMemory, `sub-surfaces nested deeper than ${MAX_SUBSURFACE_DEPTH}`);
      level = level.flatMap((x) => (x.pendingStack ?? x.stack).filter((t) => t !== x));
    }
    s.role = 'subsurface';
    const sub: Subsurface = { res: r, parent, x: 0, y: 0, at: null, sync: true };
    s.sub = sub;
    (parent.pendingStack ??= [...parent.stack]).push(s);
    // A sibling or the parent; the order changes when the parent commits.
    const place = (above: boolean) => (sibling: Resource) => {
      const t = this.surfaces.get(sibling)!;
      const p = sub.parent;
      if (!p || (t !== p && t.sub?.parent !== p) || t === s) r.fail(ERR.subsurface.badSurface, 'not a sibling or the parent');
      const order = (p.pendingStack ??= [...p.stack]).filter((x) => x !== s);
      order.splice(order.indexOf(t) + (above ? 1 : 0), 0, s);
      p.pendingStack = order;
    };
    r.impl = {
      destroy: () => r.destroy(),
      set_position: (x: number, y: number) => (sub.at = { x, y }),
      place_above: place(true),
      place_below: place(false),
      set_sync: () => (sub.sync = true),
      set_desync: () => {
        sub.sync = false;
        // What waited for the parent goes now, unless an ancestor still holds it.
        if (s.cached && !this.synchronized(s)) {
          const st = s.cached;
          s.cached = null;
          this.apply(s, st);
        }
      },
    };
    r.onDestroy = () => {
      if (s.sub !== sub) return;
      const w = this.windowOf(s);
      this.unparent(s);
      if (w) {
        this.updatePointer();
        this.refresh();
      }
    };
  }

  /**
   * wp_viewporter.get_viewport: the source (part of the buffer, in its units) and destination (the surface's size)
   * of `s`, double-buffered; -1s unset them (bad_value for other values not over 0), and so does its going.
   */
  private newViewport(viewporter: Resource, v: Resource, s: Surface): void {
    if (s.viewport) viewporter.fail(ERR.viewporter.viewportExists, 'the surface has a wp_viewport already');
    s.viewport = v;
    const surface = (): void => {
      if (s.res.destroyed) v.fail(ERR.viewport.noSurface, 'the wl_surface is gone');
    };
    v.impl = {
      destroy: () => v.destroy(),
      set_source: (x: number, y: number, width: number, height: number) => {
        surface();
        if (x === -1 && y === -1 && width === -1 && height === -1) s.pending.source = null;
        else if (x < 0 || y < 0 || !(width > 0) || !(height > 0)) v.fail(ERR.viewport.badValue, `invalid source ${x},${y} ${width}x${height}`);
        else s.pending.source = { x, y, width, height };
      },
      set_destination: (width: number, height: number) => {
        surface();
        if (width === -1 && height === -1) s.pending.destination = null;
        else if (!(width > 0) || !(height > 0)) v.fail(ERR.viewport.badValue, `invalid destination ${width}x${height}`);
        else s.pending.destination = { width, height };
      },
    };
    v.onDestroy = () => {
      if (s.viewport !== v) return;
      s.viewport = null;
      Object.assign(s.pending, { source: null, destination: null });
    };
  }

  /** Takes sub-surface `s` out of its parent's stack, at once; its wl_subsurface goes, its role stays. */
  private unparent(s: Surface): void {
    const p = s.sub?.parent;
    if (p) {
      p.stack = p.stack.filter((x) => x !== s);
      if (p.pendingStack) p.pendingStack = p.pendingStack.filter((x) => x !== s);
    }
    s.sub = null;
    s.cached = null;
  }

  /** Its commits wait for its parent's: it, or a sub-surface it is in, is synchronized. */
  private synchronized(s: Surface): boolean {
    let t: Surface | null = s;
    while (t?.sub) {
      if (t.sub.sync) return true;
      t = t.sub.parent;
    }
    return false;
  }

  /** The surface whose tree `s` is in (itself if it is no sub-surface); null if a parent on the way is gone. */
  private root(s: Surface): Surface | null {
    let t = s;
    while (t.sub) {
      if (!t.sub.parent) return null;
      t = t.sub.parent;
    }
    return t;
  }

  /**
   * The window `s` is part of (its own surface, a sub-surface in its tree, a popup of it shown), whether shown or not;
   * null if none.
   */
  private windowOf(s: Surface): Window | null {
    const x = this.root(s)?.xdg;
    return x?.toplevel?.window ?? x?.popup?.window ?? null;
  }

  /** The mapped surfaces of `s`'s tree, bottom to top, where each starts relative to `s` (units). */
  private tree(s: Surface, x = 0, y = 0, out: Placed[] = []): Placed[] {
    for (const t of s.stack) {
      if (t === s) {
        if (s.mapped) out.push({ s, x, y });
      } else if (t.sub && t.mapped) this.tree(t, x + t.sub.x, y + t.sub.y, out);
    }
    return out;
  }

  /**
   * Whether `s` is shown as part of a window (minimized or not): it and every surface it is in mapped, each in its
   * parent's stack, and the last a window's or a popup's shown.
   */
  private shown(s: Surface): boolean {
    let t = s;
    while (t.sub) {
      const p = t.sub.parent;
      if (!p || !t.mapped || !p.stack.includes(t)) return false;
      t = p;
    }
    return t.mapped && !!(t.xdg?.toplevel?.window ?? t.xdg?.popup?.window);
  }

  /** Where `s` starts on the output (units), as part of its window (or a popup of it); null if it is in none. */
  private originOf(s: Surface): { x: number; y: number } | null {
    let x = 0;
    let y = 0;
    let t = s;
    while (t.sub) {
      if (!t.sub.parent) return null;
      x += t.sub.x;
      y += t.sub.y;
      t = t.sub.parent;
    }
    const w = t.xdg?.toplevel?.window;
    const p = t.xdg?.popup;
    const o = w ? this.origin(w) : p?.window ? this.popupOrigin(p) : null;
    return o && { x: o.x + x, y: o.y + y };
  }

  /** Where the window geometry of `x` (a toplevel's shown, or a popup's) starts on the output (units); null if it is not shown. */
  private geometryAt(x: XdgSurface | null): { x: number; y: number } | null {
    if (x?.toplevel?.window) return this.place(x.toplevel.window);
    const p = x?.popup;
    const o = p ? this.geometryAt(p.parent) : null;
    return o && { x: o.x + p!.rect.x, y: o.y + p!.rect.y };
  }

  /** Where popup `p`'s surface starts on the output (units); null if its parent is not shown. */
  private popupOrigin(p: Popup): { x: number; y: number } | null {
    const o = this.geometryAt(p.xdg);
    const g = this.geometryOf(p.xdg);
    return o && { x: o.x - g.x, y: o.y - g.y };
  }

  /**
   * `s` shows `b` from now on: the buffer it showed is released, unless it is `b` or shown elsewhere; once the
   * painter is done with it, if it is drawing it.
   */
  private show(s: Surface, b: Buffer | null): void {
    const old = s.buffer;
    s.buffer = b;
    s.kept = null;
    if (b) {
      b.shownOn.add(s);
      b.releaseDue = false;
    }
    if (old && old !== b && old.shownOn.delete(s) && old.shownOn.size === 0) {
      if (old.lent) old.releaseDue = true;
      else old.res.post('release');
    }
  }

  /** wl_surface.commit: its state applies now, or (a synchronized sub-surface) when its parent's does. */
  private commit(s: Surface): void {
    const st = s.pending;
    s.pending = newState();
    if (s.sub && this.synchronized(s)) s.cached = s.cached ? mergeState(s.cached, st) : st;
    else this.apply(s, st);
  }

  /**
   * What a commit of `s` set (SurfaceState) and what it sets of its sub-surfaces (their order and places), then the
   * commits of its synchronized sub-surfaces that waited for it. Then the window's place and size (on a page, to the
   * page), the content new on the page, and (at the page's next frame) the frame callbacks.
   */
  private apply(s: Surface, st: SurfaceState): void {
    const before = this.windowOf(s);
    const shape = before && this.shape(before);
    const was = before && new Set(this.layers(before).map((p) => p.s));
    if (st.scale !== undefined) s.scale = st.scale;
    if (st.input !== undefined) s.input = st.input;
    const c = s.constraint;
    if (c?.pending !== undefined) {
      c.region = c.pending;
      c.pending = undefined;
      this.constrain();
    }
    if (st.source !== undefined) s.source = st.source;
    if (st.destination !== undefined) s.destination = st.destination;
    if (st.buffer !== undefined) {
      const x = s.xdg;
      if (st.buffer && x && !x.configured) x.res.fail(ERR.xdgSurface.unconfiguredBuffer, 'a buffer was attached before the first configure was acknowledged');
      this.show(s, st.buffer);
    }
    const src = s.source;
    if (src && s.buffer && s.viewport) {
      if (!s.destination && !(Number.isInteger(src.width) && Number.isInteger(src.height))) s.viewport.fail(ERR.viewport.badSize, 'a source not of whole units without a destination');
      if (src.x + src.width > s.buffer.width / s.scale || src.y + src.height > s.buffer.height / s.scale) s.viewport.fail(ERR.viewport.outOfBuffer, 'the source is outside the buffer');
    }
    if (s.pendingStack) s.stack = s.pendingStack;
    s.pendingStack = null;
    for (const c of s.stack) {
      if (!c.sub?.at) continue;
      ({ x: c.sub.x, y: c.sub.y } = c.sub.at);
      c.sub.at = null;
    }
    this.commitRole(s);
    if (s.role === 'cursor') this.cursorCommitted(s, st);
    for (const c of [...s.stack]) {
      if (c === s || !c.cached || !this.synchronized(c)) continue;
      const waited = c.cached;
      c.cached = null;
      this.apply(c, waited);
    }
    const w = this.windowOf(s);
    if (w && (w !== before || this.shape(w) !== shape)) {
      this.updatePointer();
      this.refresh();
    }
    const fresh = st.buffer !== undefined || st.damaged || st.source !== undefined;
    if (w && this.screen) {
      // What it shows anew, and what is new on the page: newly shown in the window (a window mapped, the tree of a
      // popup mapped in it).
      const root = this.root(s);
      for (const p of this.layers(w)) if ((p.s === s && fresh) || (was ? !was.has(p.s) : this.root(p.s) === root)) this.paint(p.s);
    }
    if (st.frames.length) {
      this.frames.push(...st.frames);
      this.scheduleFrames();
    }
    // A bare frame-callback request (wl_surface.frame + commit with no attach/damage, as winit sends before redrawing)
    // is not a completed frame for waitSynced().
    if ((w || before) && (fresh || !st.frames.length)) this.onClientCommit(s.client);
  }

  /**
   * What a commit does to an xdg_surface's state: its geometry, the bounds and states the client committed, the first
   * configure, mapping and unmapping, and where the window is once it has the size or the state it was asked for.
   */
  private commitRole(s: Surface): void {
    const x = s.xdg;
    if (!x) return;
    if (x.pendingGeometry !== undefined) x.geometry = x.pendingGeometry;
    x.pendingGeometry = undefined;
    if (x.popup) return this.commitPopup(x.popup);
    const t = x.toplevel;
    if (!t) {
      if (s.buffer) x.res.fail(ERR.xdgSurface.notConstructed, 'the xdg_surface has no role');
      return;
    }
    t.min = t.pendingMin ?? t.min;
    t.max = t.pendingMax ?? t.max;
    t.pendingMin = t.pendingMax = null;
    if ((t.max[0] && t.min[0] > t.max[0]) || (t.max[1] && t.min[1] > t.max[1])) t.res.fail(ERR.toplevel.invalidSize, 'the minimum size is over the maximum size');
    if (x.acked) {
      t.applied = { maximized: x.acked.maximized, fullscreen: x.acked.fullscreen, tiled: x.acked.tiled };
      x.committed = x.acked.serial;
      x.acked = null;
    }
    if (!x.started) {
      x.started = true;
      this.configure(t);
    } else if (s.buffer && !t.window) this.map(t);
    else if (!s.buffer && t.window) {
      // Unmapped: the client starts over with a first commit, and the toplevel with the states it had at first.
      this.unmap(t);
      x.started = x.configured = false;
      Object.assign(t, { maximized: false, fullscreen: false, tiled: '', applied: { maximized: false, fullscreen: false, tiled: '' }, minimized: false, size: null, normalSize: null, anchor: null, placeAt: null, resizing: false });
    }
    if (t.window) this.settle(t, t.window);
  }

  /**
   * What a commit does to a popup: the place of the configure its client acknowledged, the first configure (it must
   * have a parent: no protocol here gives one later), mapping it once its parent is shown, unmapping it.
   */
  private commitPopup(p: Popup): void {
    const x = p.xdg;
    if (x.acked) {
      p.rect = x.acked.rect ?? p.rect;
      x.committed = x.acked.serial;
      x.acked = null;
    }
    if (!x.started) {
      if (!p.parent) x.wm.fail(ERR.wmBase.invalidPopupParent, 'the popup has no parent');
      x.started = true;
      if (!p.dismissed) this.configurePopup(p);
    } else if (x.surface.buffer && !p.window && !p.dismissed) this.mapPopup(p);
    else if (!x.surface.buffer && p.window) {
      // Unmapped by its client: it starts over with a first commit.
      this.unmapPopup(p);
      x.started = x.configured = false;
    }
  }

  /** Where a window goes as its client commits what it was asked: the anchored edges of a resize, a place given with a size. */
  private settle(t: Toplevel, w: Window): void {
    const done = t.xdg.committed;
    if (t.size && !t.resizing && done >= t.sizeSerial) t.size = null;
    const a = t.anchor;
    if (a) {
      const g = this.geometry(w);
      if (a.edges & LEFT) w.x = a.right - g.width;
      if (a.edges & TOP) w.y = a.bottom - g.height;
      if (a.until && done >= a.until) t.anchor = null;
    }
    const at = t.placeAt;
    if (at && done >= at.serial) {
      const p = at.share === undefined ? at : this.reach(w, at.x - at.share * this.geometry(w).width, at.y);
      w.x = p.x;
      w.y = p.y;
      t.placeAt = null;
    }
  }

  // --- frame callbacks ----------------------------------------------------------------

  /** Frame callbacks wait: at the page's next frame, on a page that is shown; else at the next tick of the frame rate. */
  private scheduleFrames(): void {
    if (this.frames.length === 0) return;
    const screen = this.screen;
    if (screen?.visible) {
      if (!screen.ticking) {
        screen.ticking = true;
        screen.painter.postMessage({ type: 'frame' });
      }
      return;
    }
    if (this.frameTimer !== null) return;
    const now = performance.now();
    const at = Math.max(this.lastFrame + 1000 / this.frameRate, now);
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      this.fireFrames();
    }, at - now);
  }

  private fireFrames(): void {
    this.lastFrame = performance.now();
    const time = now32();
    for (const cb of this.frames.splice(0)) {
      cb.post('done', time);
      cb.destroy();
    }
  }

  // --- xdg-shell ---------------------------------------------------------------------

  private newXdgSurface(wm: Resource, res: Resource, s: Surface): void {
    // A surface may get the same role again once the object that gave it went.
    if ((s.role && s.role !== 'xdg') || s.xdg) wm.fail(ERR.wmBase.role, 'the surface already has a role');
    if (s.buffer || s.pending.buffer) wm.fail(ERR.wmBase.invalidSurfaceState, 'the surface already has a buffer');
    const x = new XdgSurface(res, s, wm);
    s.role = 'xdg';
    s.xdg = x;
    this.xdgs.set(res, x);
    res.impl = {
      destroy: () => res.destroy(),
      get_toplevel: (t: Resource) => this.newToplevel(x, t),
      get_popup: (p: Resource, parent: Resource | null, positioner: Resource) => this.newPopup(x, p, parent && this.xdgs.get(parent)!, this.positioners.get(positioner)!),
      set_window_geometry: (gx: number, gy: number, width: number, height: number) => {
        if (width > 0 && height > 0) x.pendingGeometry = { x: gx, y: gy, width, height };
      },
      ack_configure: (serial: number) => {
        const i = x.sent.findIndex((c) => c.serial === serial);
        if (i < 0) return;
        x.acked = x.sent[i];
        x.sent.splice(0, i + 1);
        x.configured = true;
        // An interactive resize sends the next size once the client has the last.
        const t = x.toplevel;
        if (t && t.resizeSent && serial >= t.resizeSent) {
          t.resizeSent = 0;
          if (t.resizeWanted) this.configure(t);
        }
      },
    };
    res.onDestroy = () => {
      if (x.toplevel) this.unmap(x.toplevel);
      if (x.popup) this.unmapPopup(x.popup);
      s.xdg = null;
    };
  }

  /** xdg_wm_base.create_positioner: rules for placing popups, checked as they are set (invalid_input). */
  private newPositioner(r: Resource): void {
    const rules = newRules();
    this.positioners.set(r, rules);
    const check = (ok: boolean, what: string): void => {
      if (!ok) r.fail(ERR.positioner.invalidInput, what);
    };
    r.impl = {
      destroy: () => r.destroy(),
      set_size: (width: number, height: number) => {
        check(width > 0 && height > 0, `invalid size ${width}x${height}`);
        Object.assign(rules, { width, height });
      },
      set_anchor_rect: (x: number, y: number, width: number, height: number) => {
        check(width >= 0 && height >= 0, `invalid anchor rectangle size ${width}x${height}`);
        rules.anchorRect = { x, y, width, height };
      },
      set_anchor: (anchor: number) => {
        check(anchor <= MAX_ANCHOR, `invalid anchor ${anchor}`);
        rules.anchor = anchor;
      },
      set_gravity: (gravity: number) => {
        check(gravity <= MAX_ANCHOR, `invalid gravity ${gravity}`);
        rules.gravity = gravity;
      },
      set_constraint_adjustment: (adjust: number) => {
        check((adjust & ~ADJUST_BITS) === 0, `invalid constraint adjustment ${adjust}`);
        rules.adjust = adjust;
      },
      set_offset: (x: number, y: number) => Object.assign(rules, { offsetX: x, offsetY: y }),
      set_reactive: () => (rules.reactive = true),
    };
  }

  /**
   * xdg_surface.get_popup: `x` becomes a popup of `parent` (a toplevel's or a popup's xdg_surface), placed by a copy of
   * `rules` (complete, else invalid_positioner).
   */
  private newPopup(x: XdgSurface, res: Resource, parent: XdgSurface | null, rules: Rules): void {
    if (x.toplevel || x.popup) x.res.fail(ERR.xdgSurface.alreadyConstructed, 'the xdg_surface has a role already');
    if (!complete(rules)) x.wm.fail(ERR.wmBase.invalidPositioner, 'the positioner has no size or no anchor rectangle');
    if (parent && (parent === x || (!parent.toplevel && !parent.popup))) x.wm.fail(ERR.wmBase.invalidPopupParent, 'the parent is no toplevel or popup');
    const p = new Popup(res, x, parent, copyRules(rules));
    x.popup = p;
    parent?.children.add(p);
    res.impl = {
      // The topmost first: not while a popup on it is shown (once dismissed, in any order).
      destroy: () => {
        if ([...x.children].some((c) => c.window)) x.wm.fail(ERR.wmBase.notTheTopmostPopup, 'a popup was destroyed under one that is shown');
        res.destroy();
      },
      grab: (_seat: Resource, serial: number) => {
        if (p.window) res.fail(ERR.popup.invalidGrab, 'the popup grabbed once mapped');
        if (parent?.popup && !parent.popup.grab) res.fail(ERR.popup.invalidGrab, 'the parent is a popup that does not grab');
        p.grab = true;
        // A grab answers the user's press (the last of a button or key the client was sent): any other is denied,
        // as on a grabbing parent already dismissed, and the popup dismissed at once.
        if (this.seats.get(res.client)?.pressed !== serial || parent?.popup?.dismissed) this.dismiss(p);
      },
      reposition: (positioner: Resource, token: number) => {
        const r = this.positioners.get(positioner)!;
        if (!complete(r)) x.wm.fail(ERR.wmBase.invalidPositioner, 'the positioner has no size or no anchor rectangle');
        p.rules = copyRules(r);
        if (!x.started || p.dismissed) return;
        res.post('repositioned', token);
        this.configurePopup(p);
      },
    };
    res.onDestroy = () => {
      this.unmapPopup(p);
      parent?.children.delete(p);
      if (x.popup === p) x.popup = null;
    };
  }

  /** The area popups are kept within, relative to `p`'s parent's window geometry (units): the output, less the shell's panel. */
  private workArea(p: Popup): Rect {
    const o = this.geometryAt(p.parent) ?? { x: 0, y: 0 };
    const u = this.units();
    return { x: -o.x, y: -o.y, width: u.width, height: Math.max(1, u.height - (this.screen?.shell?.panel ?? 0)) };
  }

  /** xdg_popup.configure: where its rules put it now, then xdg_surface.configure. */
  private configurePopup(p: Popup): void {
    const rect = placePopup(p.rules, this.workArea(p));
    const serial = ++this.serial;
    p.asked = rect;
    p.res.post('configure', rect.x, rect.y, rect.width, rect.height);
    p.xdg.res.post('configure', serial);
    p.xdg.sent.push({ serial, maximized: false, fullscreen: false, tiled: '', rect });
  }

  /**
   * Shows popup `p` over its window, once its parent is shown (else it is dismissed). One that grabs starts a chain
   * of grabs on a toplevel (another chain is dismissed) or goes on the topmost grabbing popup (not_the_topmost_popup on
   * any other), and has the keyboard.
   */
  private mapPopup(p: Popup): void {
    const parent = p.parent!;
    const w = parent.toplevel?.window ?? parent.popup?.window;
    // A grab is for the window with the keyboard (the press it answers gave it the keyboard).
    if (!w || (p.grab && this.focus !== w)) return this.dismiss(p);
    if (p.grab) {
      if (!parent.popup) this.dismissGrabs();
      else if (this.grabs.at(-1) !== parent.popup) p.xdg.wm.fail(ERR.wmBase.notTheTopmostPopup, 'a grabbing popup was mapped on one that is not the topmost');
      this.grabs.push(p);
    }
    p.window = w;
    w.popups.push(p);
    const s = p.xdg.surface;
    for (const out of this.seats.get(s.client)?.outputs ?? []) s.res.post('enter', out.id);
    this.updateKeyboard();
    this.updatePointer();
    this.refresh();
  }

  /** Takes popup `p` off its window, and out of the chain of grabs with those above it; its client is not told. */
  private unmapPopup(p: Popup): void {
    for (const c of [...p.xdg.children].reverse()) if (c.window) this.dismiss(c);
    const w = p.window;
    if (!w) return;
    p.window = null;
    w.popups.splice(w.popups.indexOf(p), 1);
    const g = this.grabs.indexOf(p);
    if (g >= 0) this.grabs.splice(g);
    this.updateKeyboard();
    this.updatePointer();
    this.refresh();
  }

  /** Dismisses popup `p` (popup_done), the popups on it first (topmost first): unmapped, never shown again. */
  private dismiss(p: Popup): void {
    if (p.dismissed) return;
    this.dismissing++;
    try {
      for (const c of [...p.xdg.children].reverse()) this.dismiss(c);
      p.dismissed = true;
      this.unmapPopup(p);
      p.res.post('popup_done');
    } finally {
      this.dismissing--;
    }
    this.updateKeyboard();
  }

  /** Dismisses the popups that grab, and those on them. */
  private dismissGrabs(): void {
    if (this.grabs.length) this.dismiss(this.grabs[0]);
  }

  /** Dismisses the popups of toplevel `t`'s window (and those on them). */
  private dismissPopups(t: Toplevel): void {
    for (const c of [...t.xdg.children].reverse()) this.dismiss(c);
  }

  private newToplevel(x: XdgSurface, res: Resource): void {
    if (x.toplevel || x.popup) x.res.fail(ERR.xdgSurface.alreadyConstructed, 'the xdg_surface has a role already');
    const t = new Toplevel(res, x);
    x.toplevel = t;
    this.toplevels.set(res, t);
    const size = (w: number, h: number): [number, number] => {
      if (w < 0 || h < 0) res.fail(ERR.toplevel.invalidSize, `a negative size ${w}x${h}`);
      return [w, h];
    };
    res.impl = {
      destroy: () => res.destroy(),
      set_title: (title: string) => {
        t.title = title;
        this.refresh();
      },
      set_app_id: (appId: string) => {
        t.appId = appId;
        this.refresh();
      },
      move: () => this.beginGrab(t, 0, true),
      resize: (_seat: Resource, _serial: number, edges: number) => {
        if (!RESIZE_EDGES.has(edges)) res.fail(ERR.toplevel.invalidResizeEdge, `invalid resize edge ${edges}`);
        if (edges) this.beginGrab(t, edges, true);
      },
      set_min_size: (w: number, h: number) => (t.pendingMin = size(w, h)),
      set_max_size: (w: number, h: number) => (t.pendingMax = size(w, h)),
      set_maximized: () => this.ask(t, true, t.fullscreen),
      unset_maximized: () => this.ask(t, false, t.fullscreen, t.tiled),
      set_fullscreen: () => this.fullscreen(t, true),
      unset_fullscreen: () => this.fullscreen(t, false),
      set_minimized: () => t.window && this.minimize(t.window),
    };
    res.onDestroy = () => {
      this.unmap(t);
      if (x.toplevel === t) x.toplevel = null;
    };
  }

  /** zxdg_toplevel_decoration_v1: the client says who draws its toplevel's frame; the display answers (configure). */
  private newDecoration(d: Resource, t: Toplevel): void {
    if (t.decoration) d.fail(ERR.decoration.alreadyConstructed, 'the xdg_toplevel has a decoration object already');
    const s = t.xdg.surface;
    if (s.buffer || s.pending.buffer) d.fail(ERR.decoration.unconfiguredBuffer, 'the xdg_toplevel has a buffer already');
    t.decoration = d;
    const set = (mode: number): void => {
      t.mode = mode;
      if (t.xdg.started) this.configure(t);
      this.refresh();
    };
    d.impl = {
      destroy: () => d.destroy(),
      set_mode: (mode: number) => {
        if (mode !== CLIENT_SIDE && mode !== SERVER_SIDE) d.fail(ERR.decoration.invalidMode, `invalid decoration mode ${mode}`);
        set(mode);
      },
      unset_mode: () => set(0),
    };
    // Gone, the toplevel is the client's to frame (without an error if the toplevel went first).
    d.onDestroy = () => {
      if (t.decoration !== d) return;
      t.decoration = null;
      t.mode = CLIENT_SIDE;
      this.refresh();
    };
    if (t.xdg.started) this.configure(t);
  }

  /** The display draws the frame: the client did not ask to draw it (a client that says nothing gets one too). */
  private decorated(t: Toplevel): boolean {
    return t.mode !== CLIENT_SIDE;
  }

  /** It has a frame on the page: the page's shell draws the frames the display draws. */
  private framed(t: Toplevel): boolean {
    return !!this.screen?.shell && this.decorated(t);
  }

  /** The client lets its size change: not the same minimum and maximum in both directions. */
  private resizable(t: Toplevel): boolean {
    return !(t.min[0] && t.min[0] === t.max[0] && t.min[1] && t.min[1] === t.max[1]);
  }

  /** `width` × `height` (units) within the client's bounds and the display's. */
  private bounded(t: Toplevel, width: number, height: number): [number, number] {
    const side = Math.floor(MAX_SIDE / this.scale);
    const fit = (v: number, min: number, max: number): number => Math.min(Math.max(Math.round(v), min, 1), max || side, side);
    return [fit(width, t.min[0], t.max[0]), fit(height, t.min[1], t.max[1])];
  }

  /**
   * xdg_toplevel.configure: the size asked of the client (0 × 0: it picks; maximized and fullscreen windows the size
   * of their place), its states (activated if it has the keyboard), the frame's mode first (decoration), then
   * xdg_surface.configure. Returns its serial.
   */
  private configure(t: Toplevel): number {
    const serial = ++this.serial;
    const states: number[] = [];
    const tiled = t.fullscreen || t.maximized ? '' : t.tiled;
    if (t.fullscreen) states.push(FULLSCREEN);
    else if (t.maximized) states.push(MAXIMIZED);
    // xdg_toplevel's tiled_left (5) or tiled_right (6), tiled_top, tiled_bottom: version 2 on.
    else if (tiled && t.res.version > 1) states.push(tiled === 'tiled-left' ? 5 : 6, 7, 8);
    if (t.resizing) states.push(RESIZING);
    if (this.focus?.top === t) states.push(ACTIVATED);
    const u = this.units();
    const a = this.areaFor(this.framed(t), tiled);
    const [width, height] = t.fullscreen ? [u.width, u.height] : t.maximized || tiled ? [a.width, a.height] : (t.size ?? [0, 0]);
    if (t.size) t.sizeSerial = serial;
    if (t.resizing) t.resizeSent = serial;
    t.resizeWanted = false;
    t.decoration?.post('configure', this.decorated(t) ? SERVER_SIDE : CLIENT_SIDE);
    t.res.post('configure', width, height, new Uint8Array(new Uint32Array(states).buffer));
    t.xdg.res.post('configure', serial);
    t.xdg.sent.push({ serial, maximized: t.maximized && !t.fullscreen, fullscreen: t.fullscreen, tiled });
    return serial;
  }

  /**
   * Asks the client for states (maximized, fullscreen, tiled to a half): configured at once (the client's
   * own requests are answered even when nothing changes). From the normal state, the size to go back to is kept (the one
   * asked of it, where it has not drawn at it yet); back to it, asked for. The configure's serial.
   */
  private ask(t: Toplevel, maximized: boolean, fullscreen: boolean, tiled: Tiled = ''): number {
    const normal = !t.maximized && !t.fullscreen && !t.tiled;
    if (normal && (maximized || fullscreen || tiled) && t.window) {
      const g = this.geometry(t.window);
      t.normalSize = t.size ?? [g.width, g.height];
    }
    if (this.moving?.w === t.window) this.endGrab();
    t.maximized = maximized;
    t.fullscreen = fullscreen;
    t.tiled = tiled;
    if (!normal && !maximized && !fullscreen && !tiled) {
      // Moved now (where its client had not drawn the state it leaves): the page hears of it.
      if (t.window) this.within(t.window), this.refresh();
      t.size = t.normalSize;
    }
    return t.xdg.started ? this.configure(t) : 0;
  }

  /**
   * Going back to the normal state on a page with a shell: its frame wholly in the work area as it is now (the output
   * may have got smaller), the size to go back to cut to three quarters of it where it is past it, the place moved in.
   */
  private within(w: Window): void {
    const t = w.top;
    const shell = this.screen?.shell;
    if (!shell || !t.normalSize) return;
    const [title, border] = this.framed(t) ? [shell.title, shell.border] : [0, 0];
    const u = this.units();
    const work = { width: u.width - 2 * border, height: u.height - shell.panel - title - 2 * border };
    const [width, height] = t.normalSize;
    if (width > work.width || height > work.height) t.normalSize = this.bounded(t, Math.min(width, Math.floor((work.width * 3) / 4)), Math.min(height, Math.floor((work.height * 3) / 4)));
    const [fw, fh] = [t.normalSize[0] + 2 * border, t.normalSize[1] + title + 2 * border];
    w.x = Math.max(0, Math.min(w.x - border, u.width - fw)) + border;
    w.y = Math.max(0, Math.min(w.y - title - border, u.height - shell.panel - fh)) + title + border;
  }

  /** The client's own set_fullscreen, unset_fullscreen (and the browser leaving the fullscreen the page went to for it). */
  private fullscreen(t: Toplevel, on: boolean): void {
    t.ownFullscreen = on;
    this.ask(t, t.maximized, on, t.tiled);
    this.refresh();
  }

  /** Asks the client for a size (units): an interactive resize (`resizing`) asks for the next once the client has the last. */
  private resize(t: Toplevel, width: number, height: number, resizing: boolean): number {
    if (t.size?.[0] === width && t.size[1] === height && t.resizing === resizing) return t.sizeSerial;
    t.size = [width, height];
    t.resizing = resizing;
    if (resizing && t.resizeSent) {
      t.resizeWanted = true;
      return t.sizeSerial;
    }
    return this.configure(t);
  }

  private map(t: Toplevel): void {
    const w: Window = { id: this.nextWindow++, top: t, x: 0, y: 0, popups: [] };
    t.window = w;
    Object.assign(w, this.arrange(t, this.geometry(w)));
    this.appRegistry?.mapped(t.res.client.pid, t.appId);
    const s = t.xdg.surface;
    for (const out of this.seats.get(s.client)?.outputs ?? []) s.res.post('enter', out.id);
    this.add(w, this.userOperating() && this.agentClient(t.res.client));
    this.updatePointer();
    this.refresh();
  }

  /**
   * A new window goes on top with the keyboard; one of an agent's (`aside`, while the user operates) under the window
   * with the keyboard, which keeps it (on top where none has it), so that what the user types stays theirs.
   */
  private add(w: Shown, aside: boolean): void {
    const keeps = aside ? (this.focus ?? this.pageFocus) : null;
    if (keeps) this.stack.splice(this.stack.indexOf(keeps), 0, w);
    else this.stack.push(w);
    if (!aside) this.focusOn(w);
  }

  /** The user operates the seat now, or agent control is paused (arbiter.ts). */
  private userOperating(): boolean {
    const s = this.arbiter.state();
    return s.who === 'user' || s.paused === true;
  }

  /**
   * Whether `c`'s windows are an agent's: its process is in the group of one an agent started, not on a terminal (what
   * someone typed there), and it is not the client with the keyboard (the user in an agent's program opens its dialog).
   */
  private agentClient(c: Client): boolean {
    if (this.focus?.top.res.client === c) return false;
    const p = this.host.process?.(c.pid);
    return !!p?.group && !p.terminal && this.agentGroups.has(p.group);
  }

  /**
   * Process `pid` is one an agent started (`source: 'agent'`): the windows of its group (it, and what it starts but on
   * a terminal) are an agent's. Nothing for a process that is no more. EINVAL for a source or pid that is none.
   */
  started(pid: number, options: { source: 'agent' }): void {
    if (options?.source !== 'agent') throw new DisplayError(EINVAL, `started: source: not 'agent': ${String(options?.source)}`);
    if (!Number.isSafeInteger(pid) || pid < 1) throw new DisplayError(EINVAL, `started: not a process id: ${String(pid)}`);
    const group = this.host.process?.(pid)?.group;
    if (group) this.agentGroups.add(group);
  }

  private unmap(t: Toplevel): void {
    this.dismissPopups(t);
    const w = t.window;
    if (!w) return;
    if (this.moving?.w === w) this.moving = null;
    t.window = null;
    this.stack.splice(this.stack.indexOf(w), 1);
    if (this.focus === w) this.focusOn(this.topmost());
    this.unblock(w);
    this.updatePointer();
    this.refresh();
  }

  /** The window modal over `w` (docs/desktop.md 选择框), if there is one. */
  private modalOf(w: Shown): PageWindow | undefined {
    return this.stack.find((x): x is PageWindow => isPage(x) && x.over === w);
  }

  /** Window `w` is gone: the one modal over it goes with it (a file chooser answers that nothing was chosen). */
  private unblock(w: Shown): void {
    const m = this.modalOf(w);
    if (m) this.closePage(m);
  }

  /** The topmost window shown (not minimized), of either kind. */
  private topmost(): Shown | null {
    for (let i = this.stack.length - 1; i >= 0; i--) if (!this.hidden(this.stack[i])) return this.stack[i];
    return null;
  }

  /** Minimized: not shown. */
  private hidden(w: Shown): boolean {
    return isPage(w) ? w.minimized || !!w.web?.hidden : w.top.minimized;
  }

  /**
   * Gives a window the keyboard: a client's (setFocus), or a web window, which the page gives it to (no client has it
   * then: the one that had it is told it left).
   */
  private focusOn(w: Shown | null): void {
    // Not a window under a modal one: that one has the keyboard.
    for (let m = w && this.modalOf(w); m; m = this.modalOf(m)) w = m;
    if (w && isPage(w)) {
      this.setFocus(null);
      this.pageFocus = w;
      this.refresh();
    } else {
      const had = this.pageFocus;
      this.pageFocus = null;
      this.setFocus(w);
      // From a page's window to none: no client's keyboard changed with it, and the page hears all the same.
      if (had && !w) this.refresh();
    }
  }

  /** Raises a window, shows it if minimized and gives it the keyboard. */
  private activate(w: Shown): void {
    // Shown and on top; a modal one's owner first, under it.
    for (const x of [isPage(w) ? w.over : undefined, w]) {
      if (!x) continue;
      if (isPage(x)) x.minimized = false;
      else x.top.minimized = false;
      this.stack.push(...this.stack.splice(this.stack.indexOf(x), 1));
    }
    // Under a modal one: that one comes forward over it, has the keyboard, and its title bar flashes.
    const m = this.modalOf(w);
    if (m) {
      m.flash = (m.flash ?? 0) + 1;
      return this.activate(m);
    }
    this.focusOn(w);
    this.updatePointer();
    this.refresh();
  }

  /** Hides a window (its client is not told: xdg-shell has no such state); the keyboard goes to the topmost one shown. */
  private minimize(w: Shown): void {
    // A modal one and its owner go together.
    if (isPage(w) && w.over) return this.minimize(w.over);
    for (let m = this.modalOf(w); m; m = this.modalOf(m)) m.minimized = true;
    if (this.moving?.w === w) this.endGrab();
    if (isPage(w)) w.minimized = true;
    else {
      this.dismissPopups(w.top);
      w.top.minimized = true;
    }
    // A window hidden has not the keyboard, nor has the modal one over it.
    const had = this.pageFocus ?? this.focus;
    if (had && this.hidden(had)) this.focusOn(this.topmost());
    this.updatePointer();
    this.refresh();
  }

  /**
   * Where a new client's window goes, its geometry `g` (docs/display.md 窗口管理): with a shell, one that does not fit
   * the work area (or takes BIG_SHARE of it) is maximized, going back to three quarters of the work area; one of a size
   * it cannot change goes to the top left. The others, and the restored size, cascade().
   */
  private arrange(t: Toplevel, g: { width: number; height: number }): { x: number; y: number } {
    const shell = this.screen?.shell;
    const [title, border] = this.framed(t) ? [shell!.title, shell!.border] : [0, 0];
    if (!shell) return this.cascade(g.width, g.height, title, border);
    const u = this.units();
    const work = { width: u.width, height: u.height - shell.panel };
    const [fw, fh] = [g.width + 2 * border, g.height + title + 2 * border];
    if (fw <= work.width && fh <= work.height && fw * fh < BIG_SHARE * work.width * work.height) return this.cascade(fw, fh, title, border);
    // A size it cannot change, or not to one that fits (its minimum is past the work area): not maximized.
    if (!this.resizable(t) || t.min[0] + 2 * border > work.width || t.min[1] + title + 2 * border > work.height) return { x: border, y: title + border };
    // Maximized or fullscreen as its client asked before its first frame: so it stays.
    if (!t.maximized && !t.fullscreen) this.ask(t, true, false);
    const size = this.bounded(t, Math.min(g.width, Math.floor(((work.width - 2 * border) * 3) / 4)), Math.min(g.height, Math.floor(((work.height - title - 2 * border) * 3) / 4)));
    t.normalSize = size;
    return this.cascade(size[0] + 2 * border, size[1] + title + 2 * border, title, border);
  }

  /**
   * Where a new window's geometry goes (units), its frame `fw` × `fh` with a title bar and borders of `title`, `border`:
   * right of the desktop's icons (ShellMetrics.left), each 32 on from the last. With a shell, its frame within the work
   * area: where the next step would go past it, the cascade starts over, and a frame still past it moves left and up.
   */
  private cascade(fw: number, fh: number, title: number, border: number): { x: number; y: number } {
    const shell = this.screen?.shell;
    let step = 32 * (this.placed++ % 8);
    if (!shell) return { x: step + border, y: step + title + border };
    const u = this.units();
    const [left, bottom] = [shell.left ?? 0, u.height - shell.panel];
    if (step && (left + step + this.half + fw > u.width || step + this.half + fh > bottom)) {
      step = 0;
      this.placed = 1;
      // Each time over, half a step on from the last time: not right over the first window of the round before.
      this.half = this.half ? 0 : 16;
    }
    step += this.half;
    return { x: Math.max(0, Math.min(left + step, u.width - fw)) + border, y: Math.max(0, Math.min(step, bottom - fh)) + title + border };
  }

  /**
   * The place of a maximized window's geometry (units): the output, less the panel and (`framed`) its title bar; of a
   * tiled one, the half its state (`side`) says: the odd unit is the right half's.
   */
  private areaFor(framed: boolean, side = ''): { x: number; y: number; width: number; height: number } {
    const u = this.units();
    const top = framed ? this.screen!.shell!.title : 0;
    const panel = this.screen?.shell?.panel ?? 0;
    const half = Math.max(1, u.width >> 1);
    const right = side === 'tiled-right';
    return { x: right ? half : 0, y: top, width: side === 'tiled-left' ? half : right ? Math.max(1, u.width - half) : u.width, height: Math.max(1, u.height - panel - top) };
  }

  /** Where a window's geometry starts on the output, in units: maximized at its place, fullscreen in the middle of the output. */
  private place(w: Shown): { x: number; y: number } {
    if (isPage(w)) return w.state === 'fullscreen' ? { x: 0, y: 0 } : w.state !== 'normal' ? this.areaFor(!!this.screen?.shell, w.state) : { x: w.x, y: w.y };
    const t = w.top;
    if (t.applied.fullscreen) {
      const u = this.units();
      const g = this.geometry(w);
      return { x: Math.max(0, Math.floor((u.width - g.width) / 2)), y: Math.max(0, Math.floor((u.height - g.height) / 2)) };
    }
    if (t.applied.maximized || t.applied.tiled) return this.areaFor(this.framed(t), t.applied.tiled);
    return { x: w.x, y: w.y };
  }

  /** (x, y) for a window's geometry in its normal state, such that enough of it stays on the output to take it by: its title bar below the top. */
  private reach(w: Shown, x: number, y: number): { x: number; y: number } {
    const u = this.units();
    const g = this.geometry(w);
    const top = (isPage(w) ? this.screen?.shell : this.framed(w.top)) ? this.screen!.shell!.title : 0;
    const bottom = u.height - (this.screen?.shell?.panel ?? 0);
    const keep = Math.min(REACH, g.width);
    // What a move or a drag-off puts a window at comes here: never a place that is not a number.
    if (!(x + y > -Infinity)) [x, y] = [w.x, w.y];
    return { x: Math.round(Math.min(Math.max(x, keep - g.width), u.width - keep)), y: Math.round(Math.min(Math.max(y, top), Math.max(top, bottom - REACH))) };
  }

  /** The frame the page's shell draws around a window (units): a title bar, and a border to resize it by in its normal state. */
  private frameOf(w: Shown): ScreenFrame | null {
    const shell = this.screen?.shell;
    // Maximized or tiled: no border.
    const [maximized, fullscreen] = isPage(w) ? [w.state !== 'normal', w.state === 'fullscreen'] : [w.top.applied.maximized || !!w.top.applied.tiled, w.top.applied.fullscreen];
    if (!shell || (isPage(w) ? w.web?.decorated === false : !this.decorated(w.top)) || fullscreen) return null;
    const p = this.place(w);
    const g = this.geometry(w);
    const border = maximized ? 0 : shell.border;
    return { x: p.x - border, y: p.y - shell.title - border, width: g.width + 2 * border, height: g.height + shell.title + 2 * border, title: shell.title, border };
  }

  /** What a window's place, size and states look like, with its surfaces and its popups', to tell whether a commit changed them. */
  private shape(w: Window): string {
    const o = this.origin(w);
    const tree = this.layers(w).map((p) => `${p.x},${p.y},${p.s.width},${p.s.height}`);
    return `${o.x} ${o.y} ${w.top.applied.maximized} ${w.top.applied.fullscreen} ${w.top.applied.tiled} ${tree.join(' ')}`;
  }

  /**
   * A window's surfaces, bottom to top: its own tree, then its popups' (each over its parent, the newest on top),
   * where each starts relative to the window's surface (units).
   */
  private layers(w: Shown): Placed[] {
    if (isPage(w)) return [];
    const out = this.tree(w.top.xdg.surface);
    if (w.popups.length === 0) return out;
    const o = this.origin(w);
    for (const p of w.popups) {
      const at = this.popupOrigin(p);
      if (at) this.tree(p.xdg.surface, at.x - o.x, at.y - o.y, out);
    }
    return out;
  }

  /** Where a window's surface starts on the output, in units. */
  private origin(w: Shown): { x: number; y: number } {
    const g = isPage(w) ? null : w.top.xdg.geometry;
    const p = this.place(w);
    return { x: p.x - (g?.x ?? 0), y: p.y - (g?.y ?? 0) };
  }

  /**
   * The window's geometry relative to its surface (units): as its client set it, else the box around its surface and
   * sub-surfaces; a web window's, its size in its state.
   */
  private geometry(w: Shown): Rect {
    if (!isPage(w)) return this.geometryOf(w.top.xdg);
    const size = w.state === 'fullscreen' ? this.units() : w.state !== 'normal' ? this.areaFor(!!this.screen?.shell, w.state) : w;
    return { x: 0, y: 0, width: size.width, height: size.height };
  }

  /** The window geometry of xdg_surface `x` (a toplevel's or a popup's), as geometry() says. */
  private geometryOf(xdg: XdgSurface): Rect {
    if (xdg.geometry) return xdg.geometry;
    const tree = this.tree(xdg.surface);
    if (tree.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
    const x = Math.min(...tree.map((p) => p.x));
    const y = Math.min(...tree.map((p) => p.y));
    return { x, y, width: Math.max(...tree.map((p) => p.x + p.s.width)) - x, height: Math.max(...tree.map((p) => p.y + p.s.height)) - y };
  }

  // --- the seat ------------------------------------------------------------------------

  private newPointer(seat: Seat, p: Resource): void {
    seat.pointers.add(p);
    p.onDestroy = () => seat.pointers.delete(p);
    p.impl = {
      set_cursor: (serial: number, surface: Resource | null, x: number, y: number) => {
        const s = surface && this.surfaces.get(surface)!;
        if (s && s.role && s.role !== 'cursor') p.fail(ERR.pointer.role, 'the surface has another role');
        if (s) s.role = 'cursor';
        this.setCursor(p.client, serial, { surface: s, x, y });
      },
      release: () => p.destroy(),
    };
    const on = this.pointerOn;
    if (on && on.client === p.client) {
      const at = this.local(on);
      p.post('enter', (seat.entered = ++this.serial), on.res.id, at.x, at.y);
      p.post('frame');
    }
  }

  private newKeyboard(seat: Seat, k: Resource): void {
    seat.keyboards.add(k);
    k.onDestroy = () => seat.keyboards.delete(k);
    k.impl.release = () => k.destroy();
    k.post('keymap', XKB_V1, this.keymap, this.keymapSize);
    k.post('repeat_info', REPEAT_RATE, REPEAT_DELAY);
    const f = this.keyboardOn;
    if (f && f.client === k.client) this.enterKeyboard(k, f);
  }

  private enterKeyboard(k: Resource, s: Surface): void {
    const keys = new Uint8Array(new Uint32Array([...this.keysDown]).buffer);
    k.post('enter', ++this.serial, s.res.id, keys);
    this.postModifiers(k);
  }

  private postModifiers(k: Resource): void {
    k.post('modifiers', ++this.serial, this.mods.depressed, 0, this.mods.locked, 0);
  }

  /**
   * Gives `w` the keyboard (another window's grabbing popups are dismissed); its toplevel and the one that had it are
   * configured again (activated or not).
   */
  private setFocus(w: Window | null): void {
    const old = this.focus;
    if (old === w) return;
    if (this.grabs.length && this.grabs[0].window !== w) this.dismissGrabs();
    this.focus = w;
    if (w) this.focusedAt.set(w, ++this.focusCount);
    this.keyboardTo(null);
    if (old?.top.window) this.configure(old.top);
    if (w) {
      const s = w.top.xdg.surface;
      // A client is offered the selection just before it gets the keyboard (not again for another window of its own).
      if (s.client !== old?.top.res.client) this.clipboard.focus(s.client);
      this.updateKeyboard();
      this.configure(w.top);
    }
    this.constrain();
    this.refresh();
  }

  /** The keyboard goes where it should be: on the topmost grabbing popup, else the focused window (not while popups are being dismissed). */
  private updateKeyboard(): void {
    if (this.dismissing === 0) this.keyboardTo(this.grabs.at(-1)?.xdg.surface ?? this.focus?.top.xdg.surface ?? null);
  }

  /** Moves the keyboard to surface `s` (or none): leave for the one that had it, enter for `s`. */
  private keyboardTo(s: Surface | null): void {
    const old = this.keyboardOn;
    if (old === s) return;
    this.keyboardOn = s;
    if (old && !old.res.destroyed) for (const k of this.seats.get(old.client)?.keyboards ?? []) k.post('leave', ++this.serial, old.res.id);
    if (s) for (const k of this.seats.get(s.client)?.keyboards ?? []) this.enterKeyboard(k, s);
    // Text-input focus follows the keyboard.
    this.textInputs.focus(s?.res ?? null);
  }

  /** The pointer's position on surface `s`, in its units. */
  private local(s: Surface): { x: number; y: number } {
    const o = this.originOf(s) ?? { x: 0, y: 0 };
    return { x: this.pointerX - o.x, y: this.pointerY - o.y };
  }

  /**
   * The surface under the pointer: while buttons are down, the one they went down on, if it is still a window; none
   * while the display moves or resizes a window, or the pointer is away.
   */
  private surfaceAtPointer(): Surface | null {
    if (this.moving || this.swallowed.size || this.drags.active) return null;
    if (this.grab && this.shown(this.grab)) return this.grab;
    const s = this.under()?.s ?? null;
    // A window under a modal one has no pointer: a press on it brings that one forward (activate()).
    if (s && this.modalOf(this.windowOf(s)!)) return null;
    // While popups grab, the pointer is their client's alone (its own surfaces get it as usual).
    return s && this.grabs.length && s.client !== this.grabs[0].res.client ? null : s;
  }

  /** The topmost window shown under the pointer: its surface, or (`s` null) the part of its frame: TITLE, edges, or 0. */
  private under(): { w: Window; s: Surface | null; part: number } | null {
    if (this.away) return null;
    const px = this.pointerX;
    const py = this.pointerY;
    for (let i = this.windows.length - 1; i >= 0; i--) {
      const w = this.windows[i];
      if (w.top.minimized) continue;
      const o = this.origin(w);
      // Its surfaces and its popups', top first: where the pointer is in one and in its input region.
      const tree = this.layers(w);
      for (let j = tree.length - 1; j >= 0; j--) {
        const { s, x, y } = tree[j];
        const lx = px - o.x - x;
        const ly = py - o.y - y;
        if (lx >= 0 && ly >= 0 && lx < s.width && ly < s.height && (!s.input || inRegion(s.input, lx, ly))) return { w, s, part: 0 };
      }
      const f = this.frameOf(w);
      if (f && px >= f.x && py >= f.y && px < f.x + f.width && py < f.y + f.height) return { w, s: null, part: framePart(f, px, py) };
    }
    return null;
  }

  /**
   * Starts moving (`edges` 0) or resizing window `t` as the pointer goes, until the buttons are up: for a press on its
   * frame, or as its client asks (`client`: only while a button it was sent is down on it). Not fullscreen windows, nor
   * resizes of maximized or tiled ones or of one whose client fixed its size; a maximized or tiled one is moved once
   * dragged off (dragOff()).
   */
  private beginGrab(t: Toplevel, edges: number, client = false): void {
    const w = t.window;
    if (!w || this.moving || this.buttonsDown.size === 0 || (client && (!this.grab || this.windowOf(this.grab) !== w))) return;
    // Dragged off and not drawn yet (placeAt.share): still where it was stuck, dragged off once more.
    const stuck = !!(t.tiled || t.applied.tiled) || t.maximized || t.applied.maximized || t.placeAt?.share !== undefined;
    if (t.fullscreen || t.applied.fullscreen || (edges && (stuck || !this.resizable(t)))) return;
    const g = this.geometry(w);
    this.moving = { w, edges, px: this.pointerX, py: this.pointerY, x: w.x, y: w.y, width: g.width, height: g.height, stuck, snaps: edges ? 0 : this.snapsOf(w), zone: '' };
    if (edges) t.anchor = { edges, right: w.x + g.width, bottom: w.y + g.height, until: 0 };
    // The pointer is the display's meanwhile: the surface under it hears it leave.
    this.grab = null;
    this.updatePointer();
  }

  /**
   * The pointer moved during a grab: the window goes with it (and where letting go would tile or maximize it, the page
   * hears: ToPage layout's snap), or is asked for the size it makes.
   */
  private drag(): void {
    const m = this.moving!;
    const { pointerX: px, pointerY: py } = this;
    const dx = px - m.px;
    const dy = py - m.py;
    if (m.hold) return;
    if (m.stuck) {
      if (Math.abs(dx) <= SNAP && Math.abs(dy) <= SNAP) return;
      this.dragOff(m);
    }
    const w = m.w;
    if (isPage(w) && w.state !== 'normal') return;
    if (!m.edges) {
      if (m.snaps) {
        // A side first (a corner is the side's); not where the pointer has not moved (a press on a title bar at the edge).
        const moved = dx || dy;
        let z: Zone = moved && m.snaps > 1 ? (px <= SNAP ? 'tiled-left' : px >= this.width / this.scale - SNAP ? 'tiled-right' : '') : '';
        if (!z && moved && py <= SNAP) z = 'maximized';
        if (z !== m.zone) {
          m.zone = z;
          this.refresh();
        }
      }
      // Dragged off: the pointer at the same share of its width (a client's once it has drawn at its size).
      const t = isPage(w) ? null : w.top;
      if (t?.placeAt?.share !== undefined) return void Object.assign(t.placeAt, { x: px, y: py - m.below! });
      const at = m.share === undefined ? this.reach(w, m.x + dx, m.y + dy) : this.reach(w, px - m.share * this.geometry(w).width, py - m.below!);
      if (at.x === w.x && at.y === w.y) return;
      Object.assign(w, at);
      this.refresh();
      return;
    }
    if (isPage(m.w)) return m.w.web?.resizable === false ? undefined : this.resizePage(m.w, m, dx, dy);
    const t = m.w.top;
    const [width, height] = this.bounded(t, m.width + (m.edges & RIGHT ? dx : m.edges & LEFT ? -dx : 0), m.height + (m.edges & BOTTOM ? dy : m.edges & TOP ? -dy : 0));
    this.resize(t, width, height, true);
  }

  /**
   * A tiled or maximized window's move went SNAP off: normal again (a client's asked to be, where it goes once it draws
   * at its size), the pointer at the share of its width it was pressed at, as far below its top as then.
   */
  private dragOff(m: Grab): void {
    const w = m.w;
    const p = this.place(w);
    m.stuck = false;
    m.share = Math.min(1, Math.max(0, (m.px - p.x) / (this.geometry(w).width || 1)));
    m.below = m.py - p.y;
    if (isPage(w)) return void (w.state = 'normal');
    // Not the end of this move, as a state asked for otherwise is.
    this.moving = null;
    const serial = this.ask(w.top, false, false);
    this.moving = m;
    w.top.placeAt = { serial, x: this.pointerX, y: this.pointerY - m.below, share: m.share };
  }

  /**
   * Where a move of window `w` may tile or maximize it as it is let go (Grab.snaps): nowhere without a shell, for a size
   * its client fixed or a window the shell has no maximize for (a file chooser); maximized alone where its width cannot
   * be a half's (its minimum past the left one, its maximum short of the right one). `shell`: whether there is one
   * (update() tiles without one: the drag alone needs it).
   */
  private snapsOf(w: Shown, shell: unknown = this.screen?.shell): number {
    if (!shell || (isPage(w) ? w.picker || w.web?.resizable === false : !this.resizable(w.top))) return 0;
    if (isPage(w)) return 2;
    const t = w.top;
    const u = this.units().width;
    return t.min[0] <= u >> 1 && !(t.max[0] && t.max[0] < u - (u >> 1)) ? 2 : 1;
  }

  /**
   * Ends a grab: a resize is configured once more without `resizing`, and keeps its anchor until the client commits that.
   * A move let go (`drop`) where it tiles or maximizes the window does so; the place it goes back to is where it began.
   */
  private endGrab(drop = false): void {
    const m = this.moving!;
    this.moving = null;
    const t = isPage(m.w) ? null : m.w.top;
    const z = m.zone;
    if (z) {
      // Judged again as it is let go: its client may have changed its bounds meanwhile.
      if (drop && this.snapsOf(m.w) > +(z !== 'maximized')) {
        if (t) t.placeAt = { serial: this.ask(t, z === 'maximized', false, tiling(z)), x: m.x, y: m.y };
        else this.pageState(Object.assign(m.w, { x: m.x, y: m.y }) as PageWindow, z);
      }
      this.refresh();
    } else if (t?.resizing) {
      t.resizing = false;
      const serial = this.configure(t);
      if (t.anchor) t.anchor.until = serial;
    } else if (t && m.edges) t.anchor = null;
    this.updatePointer();
  }

  /** A press of the left button on a window's frame: on the title bar a move, or (twice) maximized or restored; on the border a resize. */
  private framePress(w: Window, part: number): void {
    const t = w.top;
    if (this.modalOf(w)) return;
    if (part === TITLE) {
      const last = this.titlePress;
      const now = performance.now();
      this.titlePress = { w, at: now, x: this.pointerX, y: this.pointerY };
      if (last?.w === w && now - last.at < DOUBLE_PRESS_MS && Math.abs(last.x - this.pointerX) <= DOUBLE_PRESS_SLOP && Math.abs(last.y - this.pointerY) <= DOUBLE_PRESS_SLOP) {
        this.titlePress = null;
        if (this.resizable(t)) this.ask(t, !t.maximized, t.fullscreen);
        return;
      }
      this.beginGrab(t, 0);
    } else if (part) this.beginGrab(t, part);
  }

  /**
   * A press on web window `w`'s frame at (x, y), units, which the page tells of ahead of the button (FromPage press): the
   * window is raised and has the keyboard; the left button's (`part`: framePart()) moves it by the title bar (twice:
   * maximized or restored) or resizes it by the border. The grab takes the buttons until they are up, so that the press
   * goes to no client under the frame.
   */
  private pagePress(w: PageWindow, part: number, x: number, y: number): void {
    if (this.moving) return;
    this.activate(w);
    // A window under a modal one is not moved: the press brought that one forward.
    if (this.modalOf(w)) return;
    let hold = part === 0;
    if (part === TITLE) {
      const last = this.titlePress;
      const now = performance.now();
      this.titlePress = { w, at: now, x, y };
      if (last?.w === w && now - last.at < DOUBLE_PRESS_MS && Math.abs(last.x - x) <= DOUBLE_PRESS_SLOP && Math.abs(last.y - y) <= DOUBLE_PRESS_SLOP) {
        this.titlePress = null;
        // A file chooser or modal dialog is not maximized: it has no button for it either.
        if (!w.picker && !w.over) this.pageState(w, w.state === 'maximized' ? 'normal' : 'maximized');
        hold = true;
      }
    }
    const stuck = !hold && part === TITLE && w.state !== 'normal' && w.state !== 'fullscreen';
    this.moving = { w, edges: part === TITLE ? 0 : part, px: x, py: y, x: w.x, y: w.y, width: w.width, height: w.height, ...(hold && { hold: true as const }), stuck, snaps: part === TITLE ? this.snapsOf(w) : 0, zone: '' };
    this.updatePointer();
  }

  /** A web window resized by its border as the pointer goes (dx, dy from where the grab began, units): its far edges stay. */
  private resizePage(w: PageWindow, m: Grab, dx: number, dy: number): void {
    const width = this.fit(w, m.width + (m.edges & RIGHT ? dx : m.edges & LEFT ? -dx : 0), 0);
    const height = this.fit(w, m.height + (m.edges & BOTTOM ? dy : m.edges & TOP ? -dy : 0), 1);
    Object.assign(w, { width, height, x: m.edges & LEFT ? m.x + m.width - width : m.x, y: m.edges & TOP ? m.y + m.height - height : m.y });
    this.refresh();
  }

  /** Sends enter and leave if the surface under the pointer changed (a lock there may activate, or end); whether it did. */
  private updatePointer(): boolean {
    const changed = this.repoint();
    this.constrain();
    return changed;
  }

  private repoint(): boolean {
    const s = this.surfaceAtPointer();
    const old = this.pointerOn;
    if (s === old) return false;
    this.pointerOn = s;
    if (old && !old.res.destroyed) {
      for (const p of this.seats.get(old.client)?.pointers ?? []) {
        p.post('leave', ++this.serial, old.res.id);
        p.post('frame');
      }
    }
    // Another client's (or none): the default cursor until it sets one.
    if (old?.client !== s?.client) {
      this.cursor = null;
      this.sendCursor();
    }
    if (s) {
      const at = this.local(s);
      const seat = this.seats.get(s.client);
      for (const p of seat?.pointers ?? []) {
        p.post('enter', (seat!.entered = ++this.serial), s.res.id, at.x, at.y);
        p.post('frame');
      }
    }
    return true;
  }

  /**
   * wl_pointer.set_cursor, wp_cursor_shape_device_v1.set_shape: `client`'s cursor, if the pointer is on a surface of its
   * and `serial` is not older than the enter it was last sent (one older is late: ignored). As Weston: a client may
   * answer with a later event's serial (foot sets its cursor with that of a button).
   */
  private setCursor(client: Client, serial: number, cursor: Cursor): void {
    const entered = this.seats.get(client)?.entered;
    if (this.pointerOn?.client !== client || entered === undefined || (serial - entered) >>> 0 >= 0x80000000) return;
    this.cursor = cursor;
    this.sendCursor();
  }

  /** A cursor surface committed: a new image, or its hotspot moved back by the attach's offset. */
  private cursorCommitted(s: Surface, st: SurfaceState): void {
    const c = this.cursor;
    if (!c || !('surface' in c) || c.surface !== s) return;
    c.x -= st.dx;
    c.y -= st.dy;
    this.sendCursor();
  }

  /** The cursor to the page, if it changed: a CSS cursor's name, or the client's image (straight RGBA). */
  private sendCursor(): void {
    const screen = this.screen;
    if (!screen) return;
    const c = this.cursor;
    let cursor: ScreenCursor = 'default';
    if (c && 'shape' in c) cursor = CURSOR_SHAPES[c.shape - 1];
    else if (c && !c.surface?.mapped) cursor = 'none';
    else if (c?.surface) {
      const s = c.surface;
      const p = s.buffer ? this.pixels(s.buffer) : s.kept;
      if (!p) return;
      if (p.width <= MAX_CURSOR && p.height <= MAX_CURSOR) {
        const rgba = new Uint8ClampedArray(p.width * p.height * 4);
        convert(p.bytes, p.width, p.height, p.stride, p.format, rgba);
        cursor = { rgba, width: p.width, height: p.height, x: c.x, y: c.y, scale: s.scale };
      }
    }
    if (sameCursor(cursor, screen.cursor)) return;
    screen.cursor = cursor;
    screen.page.postMessage({ type: 'cursor', cursor });
  }

  private pointers(): Set<Resource> {
    return (this.pointerOn && this.seats.get(this.pointerOn.client)?.pointers) || new Set();
  }

  // --- the page --------------------------------------------------------------------------

  /** Shows the windows on a page from now on (screen.ts); EBUSY if on one already, EINVAL for an output out of range. */
  attach(init: ScreenInit): DisplayInfo {
    if (this.screen) throw new DisplayError(EBUSY, 'the display is attached to a page already');
    if (init.lang !== undefined && (typeof init.lang !== 'string' || init.lang.length > 64)) {
      throw new DisplayError(EINVAL, 'lang: not a string of at most 64 characters');
    }
    const lang = init.lang === undefined ? undefined : posixLocale(init.lang);
    const { width, height, scale } = settings({ width: init.width, height: init.height, scale: init.scale });
    const shell = init.shell ? { title: metric(init.shell.title), border: metric(init.shell.border), panel: metric(init.shell.panel), left: metric(init.shell.left) } : null;
    const ag = agentTimes(init.agent);
    const screen: Screen = { page: init.page, painter: init.painter, visible: init.visible, ticking: false, layout: '', heard: 0, drawing: new Map(), cursor: 'default', copies: false, shell, clipboard: init.clipboard === true, lockWanted: false, fullscreenWanted: false, field: 'null', desktop: init.desktop === true, allowResume: ag.allowResume, ...(lang !== undefined && { lang }) };
    if (screen.desktop) {
      if (!this.host.boxFiles || !this.host.spawn) throw new DisplayError(EOPNOTSUPP, 'this display has no box to find applications in');
      this.appsWatch.page = true;
      if (this.appRegistry) this.appRegistry.watch('page', true);
      else void this.apps_().catch(() => {});
    }
    this.screen = screen;
    this.arbiter.attach(ag);
    this.operatorTold = '';
    // A lock on a page waits for the browser's.
    this.pageLock = false;
    screen.page.onmessage = (ev: MessageEvent<FromPage>) => this.screen === screen && this.fromPage(screen, ev.data);
    screen.painter.onmessage = (ev: MessageEvent<FromPainter>) => this.screen === screen && this.fromPainter(screen, ev.data);
    this.setOutput(width, height, scale, true);
    // Surfaces GPU workers draw get canvases on this page (their workers show their frames there from now on).
    for (const s of this.gpuSurfaces) screen.page.postMessage({ type: 'gpu', surface: s.canvas });
    for (const w of this.windows) for (const p of this.layers(w)) this.paint(p.s);
    this.sendCursor();
    this.reschedule();
    if (screen.desktop) screen.page.postMessage({ type: 'launches', launches: this.appRegistry?.launching() ?? [] });
    this.tellOperator();
    this.portal?.set(true, this.portal.tell);
    return this.info();
  }

  /** Back to no page, with the output enable() gave. */
  detach(): void {
    const screen = this.screen;
    if (!screen) return;
    this.screen = null;
    // What the painter may still be reading is let go, but the clients' memory it is in is not given to another process.
    for (const d of screen.drawing.values()) {
      this.lentBack(d.buffer);
      d.surface.drawing = 0;
      d.surface.stale = false;
    }
    screen.page.close();
    screen.painter.close();
    if (screen.desktop) {
      this.appsWatch.page = false;
      this.appRegistry?.watch('page', false);
    }
    this.pageLock = false;
    // A drag of the page's that was going on is over.
    this.drags.detach();
    const h = this.headless;
    this.setOutput(h.width, h.height, h.scale, true);
    this.reschedule();
    // Web windows and file windows are the page's: they go with it, and what its views watched.
    for (const w of this.stack.filter(isPage)) this.closePage(w);
    this.watchFiles([]);
    this.arbiter.detach();
    this.tellOperator();
    this.portal?.set(false, this.portal.tell);
  }

  /** Frame callbacks that wait are asked for again, the way they come now (the page's frames, or the timer). */
  private reschedule(): void {
    if (this.frameTimer !== null) clearTimeout(this.frameTimer);
    this.frameTimer = null;
    if (this.screen) this.screen.ticking = false;
    this.scheduleFrames();
  }

  private fromPage(screen: Screen, m: FromPage): void {
    try {
      // Each word of where the keyboard is is answered by a layout (one that changes nothing too), saying it was had: first,
      // so that the page never waits on one this task failed in (desktop.ts keyboard()).
      if (m.type === 'keyboard') {
        // Each once: the page sends one ahead of its next call too (page.ts ordered), and the other comes after.
        if (Number(m.seq) <= screen.heard) return;
        screen.heard = Number(m.seq) || 0;
        screen.layout = '';
        this.refresh();
      }
      if (m.type === 'input') {
        if (this.fromUser(m.events)) this.feed(m.events, true);
        return;
      }
      if (m.type === 'press' || m.type === 'drag' || m.type === 'drop' || m.type === 'paste' || m.type === 'keyboard') this.fromUser([]);
      if (m.type === 'agent') {
        if (m.action === 'pause') this.pauseAgent('user');
        else if (m.action === 'resume' && screen.allowResume) this.resumeAgent();
      } else if (m.type === 'leave') {
        this.arbiter.leave();
        if (this.buttonsDown.size || this.moving) return;
        this.away = true;
        this.updatePointer();
      } else if (m.type === 'drag' || m.type === 'dragleave' || m.type === 'drop') {
        const p = this.drags.page(m, this.scale);
        if (p) this.dropping = this.dropping.then(() => p).catch(() => {});
      } else if (m.type === 'paste') {
        if (screen.clipboard && typeof m.text === 'string') this.paste(m.text, m.image);
      } else if (m.type === 'output') {
        const { width, height, scale } = settings({ width: m.width, height: m.height, scale: m.scale });
        this.setOutput(width, height, scale);
      } else if (m.type === 'visible' && screen.visible !== m.visible) {
        screen.visible = m.visible;
        this.reschedule();
      } else if (m.type === 'canvas') {
        // The page's canvas of a surface a GPU worker draws: the worker's (a surface gone meanwhile has none).
        const s = [...this.gpuSurfaces].find((x) => x.canvas === m.surface);
        if (s?.gpu) s.gpu.link.canvas(s.gpu.key, m.canvas);
      } else if (m.type === 'lock') {
        this.pageLock = m.on === true;
        this.constrain();
        // Locked by the browser with no lock to activate (it ended meanwhile): let it go.
        if (this.pageLock && !this.locked) screen.page.postMessage({ type: 'lock', on: (screen.lockWanted = false) });
      } else if (m.type === 'fullscreen') {
        for (const w of this.windows) if (w.top.ownFullscreen) this.fullscreen(w.top, false);
      } else if (m.type === 'refused' && m.what === 'wake-lock') {
        const how = !m.blocked
          ? 'asked again when the page is shown again, or a program asks again'
          : String(m.why).startsWith('NotSupportedError')
            ? 'this browser cannot keep the screen on'
            : "a box in a frame needs boot({ frame: { url, allow: ['screen-wake-lock'] } })";
        this.log_(`display: the browser did not keep the screen on for a program that asked (${String(m.why)}): ${how}`);
      } else if (m.type === 'refused') {
        const lock = m.what === 'keyboard-lock';
        const how = lock
          ? m.blocked ? 'Chromium locks it in a top-level page only, not in a frame' : 'asked again at the next fullscreen'
          : m.blocked ? `a box in a frame needs boot({ frame: { url, allow: ['${m.what}'] } })` : 'asked again at the next press on the screen';
        this.log_(`display: the browser did not ${lock ? 'lock the keyboard' : m.what === 'fullscreen' ? 'go fullscreen' : 'lock the pointer'} for a program that asked (${String(m.why)}): ${how}`);
      } else if (m.type === 'press') {
        const w = this.stack.find((x) => x.id === m.window);
        if (w && isPage(w) && Number.isInteger(m.part) && Number.isFinite(m.x) && Number.isFinite(m.y)) this.pagePress(w, m.part, m.x / this.scale, m.y / this.scale);
      } else if (m.type === 'keyboard') {
        // The user gave the keyboard to the desktop itself: no window has it (the client that had it hears it leave);
        // or to a file window: raised, with the keyboard, as by a press on its frame.
        const w = m.window === null ? null : this.stack.find((x) => x.id === m.window);
        if (screen.desktop && m.window === null) {
          if (this.focus || this.pageFocus) this.focusOn(null);
        } else if (screen.desktop && w && isPage(w) && !w.web && !w.minimized && this.pageFocus !== w) this.activate(w);
      } else if (m.type === 'files') {
        // A file window went to another directory (or to This PC): its path and title, as windows() and its frame have them.
        const w = this.stack.find((x) => x.id === m.window);
        if (w && isPage(w) && w.files && (filesPath(m.path) || m.path === COMPUTER) && typeof m.title === 'string') {
          w.files = { path: m.path && plainPath(m.path) };
          w.title = m.title.slice(0, MAX_TITLE);
          this.refresh();
        }
      } else if (m.type === 'title') {
        // A notepad's, browser's, or app window's title (and a notepad's file where it was saved as another).
        const w = this.stack.find((x) => x.id === m.window);
        if (w && isPage(w) && (w.notepad || w.browser || w.web?.hostTab) && typeof m.title === 'string') {
          w.title = m.title.slice(0, MAX_TITLE);
          if (w.notepad && filesPath(m.path)) w.notepad = { path: plainPath(m.path) };
          this.refresh();
        }
      } else if (m.type === 'picked') {
        // A file chooser answered: its asker has the answer (one that is none: nothing chosen), and it goes.
        const w = this.stack.find((x) => x.id === m.window);
        const resolve = w && isPage(w) && w.picker && this.picks.get(w);
        if (resolve) {
          this.picks.delete(w);
          resolve(checkAnswer(m.answer, w.picker!) ?? { cancel: true });
          this.closePage(w);
        }
      } else if (m.type === 'close') {
        // The user answered a notepad's or app window's close confirmation: it goes.
        const w = this.stack.find((x) => x.id === m.window);
        if (w && isPage(w) && (w.notepad || w.web?.hostTab)) this.closePage(w);
      }
    } catch (err) {
      this.log_(`display: the page sent what the display does not take: ${(err as Error).message}`);
    }
  }

  private fromPainter(screen: Screen, m: FromPainter): void {
    if (m.type === 'tick') {
      screen.ticking = false;
      if (screen.visible) this.fireFrames();
      return;
    }
    if (m.type === 'unreadable') {
      // Which draw it was is not known: all those not done with go again (one drawn twice does no harm).
      screen.copies = true;
      for (const d of screen.drawing.values()) this.post(screen, d.message);
      return;
    }
    const d = screen.drawing.get(m.serial);
    if (!d) return;
    screen.drawing.delete(m.serial);
    d.done();
    this.lentBack(d.buffer);
    // What the surface shows by now, if that is something else, is drawn next.
    const s = d.surface;
    s.drawing = 0;
    if (s.stale && this.shown(s)) {
      s.stale = false;
      this.paint(s);
    }
  }

  /** The painter is done with a draw of `b`: released if the surface showed another meanwhile. */
  private lentBack(b: Buffer | null): void {
    if (!b || --b.lent > 0 || !b.releaseDue) return;
    b.releaseDue = false;
    b.res.post('release');
  }

  /** Once the task is done: the windows to the page and to the watcher, those that changed. */
  private refresh(): void {
    if (this.refreshing) return;
    this.refreshing = true;
    queueMicrotask(() => {
      this.refreshing = false;
      this.reconstrain();
      const screen = this.screen;
      if (!screen && !this.watcher) return;
      const list = this.windowList();
      if (this.watcher) {
        const json = JSON.stringify(list);
        if (json !== this.watched) {
          this.watched = json;
          this.watcher(list);
        }
      }
      if (!screen) return;
      const fullscreen = this.windows.some((w) => w.top.ownFullscreen && !w.top.minimized);
      if (fullscreen !== screen.fullscreenWanted) screen.page.postMessage({ type: 'fullscreen', on: (screen.fullscreenWanted = fullscreen) });
      const field = this.field();
      const json = JSON.stringify(field);
      if (json !== screen.field) {
        screen.field = json;
        screen.page.postMessage({ type: 'field', field });
      }
      const windows: ScreenWindow[] = this.stack.map((w, i) => {
        const o = this.origin(w);
        if (isPage(w)) {
          const g = this.geometry(w);
          const shows = w.web ? { web: w.web } : w.files ? { files: w.files } : w.notepad ? { notepad: { path: w.notepad.path } } : w.picker ? { picker: w.picker } : w.browser ? { browser: true as const } : { tasks: true as const };
          return { id: w.id, x: o.x, y: o.y, width: g.width, height: g.height, hidden: this.hidden(w), frame: this.frameOf(w), surfaces: [], info: list[i], ...shows, ...((w.picker || w.over) && { modal: { owner: w.over?.id ?? null, flash: w.flash ?? 0 } }), ...(this.modalOf(w) && { blocked: true as const }) };
        }
        const s = w.top.xdg.surface;
        const surfaces = this.layers(w).map((p) => {
          const px = this.contentSize(p.s);
          return { id: this.canvasOf(p.s), x: p.x, y: p.y, width: p.s.width, height: p.s.height, pw: px.width, ph: px.height, ...(p.s.gpu && p.s.buffer?.gpu && { gpu: true as const }) };
        });
        return { id: w.id, x: o.x, y: o.y, width: s.width, height: s.height, hidden: w.top.minimized, frame: this.frameOf(w), surfaces, info: list[i], ...(this.modalOf(w) && { blocked: true as const }) };
      });
      // Where letting go of the window moved would tile or maximize it (the frame's place): only while it would.
      const zone = this.moving?.zone;
      const snap = zone ? this.areaFor(false, zone) : undefined;
      const layout = JSON.stringify(windows);
      const key = snap ? layout + JSON.stringify(snap) : layout;
      if (key === screen.layout) return;
      screen.layout = key;
      screen.page.postMessage({ type: 'layout', windows, heard: screen.heard, ...(snap && { snap }) });
    });
  }

  /**
   * The text field of the enabled text input, as the page puts its textarea there: its cursor rectangle on the output
   * (units; the surface's corner, of no size, where its client gave none) and its content type. Null: none enabled, or
   * its surface not shown.
   */
  private field(): ScreenField | null {
    const t = this.textInputs.enabled();
    const s = t && this.surfaces.get(t.surface);
    const o = s && this.shown(s) && this.originOf(s);
    if (!o) return null;
    const r = t.rect ?? { x: 0, y: 0, width: 0, height: 0 };
    return { x: o.x + r.x, y: o.y + r.y, width: r.width, height: r.height, hint: t.hint, purpose: t.purpose };
  }

  /** Reactive popups (version 3) whose place would change (their parent moved, the output changed) are configured again. */
  private reconstrain(): void {
    for (const w of this.windows) {
      for (const p of w.popups) {
        if (!p.rules.reactive) continue;
        const r = placePopup(p.rules, this.workArea(p));
        const last = p.asked ?? p.rect;
        if (r.x !== last.x || r.y !== last.y || r.width !== last.width || r.height !== last.height) this.configurePopup(p);
      }
    }
  }

  /** Calls `listener` with the windows (as windowList() gives them) each time they change, once the task that changed them is done; null: no one. */
  watch(listener: ((windows: WindowInfo[]) => void) | null): void {
    this.watcher = listener;
    this.watched = JSON.stringify(this.windowList());
  }

  /** What `s`'s canvas holds, in pixels: its buffer, or the part of it its viewport's source says. */
  private contentSize(s: Surface): { width: number; height: number } {
    const p = s.buffer ?? s.kept;
    if (!p) return { width: 0, height: 0 };
    if (!s.source) return { width: p.width, height: p.height };
    const c = s.crop;
    return { width: Math.round(c.width), height: Math.round(c.height) };
  }

  /** The number of `s`'s canvas on the page (ScreenSurface, ToPainter), given the first time it is asked for. */
  private canvasOf(s: Surface): number {
    return (s.canvas ||= this.nextCanvas++);
  }

  /** A surface's content, to the painter: a view of the client's memory, which stays out of reuse until it is drawn. */
  private paint(s: Surface): void {
    const screen = this.screen!;
    // One draw of a surface at a time, however fast its client commits: the painter always has the latest to do next,
    // and never a queue of them.
    if (s.drawing) {
      s.stale = true;
      return;
    }
    const b = s.buffer;
    let lent: { bytes: Uint8Array; done(): void } | null;
    let p: Omit<Pixels, 'bytes'>;
    // A GPU worker draws it into its canvas itself.
    if (b?.gpu) return;
    if (b?.pool) {
      lent = this.host.lend(b.pool.file, b.offset, b.stride * b.height);
      if (!lent) {
        b.res.client.postError(b.res.id, ERR.shm.invalidFd, 'error accessing SHM buffer');
        return;
      }
      b.lent++;
      p = b;
    } else if (s.kept) {
      lent = { bytes: s.kept.bytes, done: () => {} };
      p = s.kept;
    } else return;
    const serial = ++this.drawSerial;
    const { width, height, stride, format } = p;
    const message: ToPainter = { type: 'draw', surface: this.canvasOf(s), serial, pixels: lent.bytes, width, height, stride, format, committed: performance.timeOrigin + performance.now(), ...(s.source && { crop: s.crop }) };
    s.drawing = serial;
    screen.drawing.set(serial, { surface: s, buffer: b, done: lent.done, message });
    this.post(screen, message);
  }

  /** A message to the painter; a draw as a copy of the pixels (handed over, not cloned) where views do not get through. */
  private post(screen: Screen, m: ToPainter): void {
    if (m.type !== 'draw' || !screen.copies) return screen.painter.postMessage(m);
    const pixels = m.pixels.slice();
    screen.painter.postMessage({ ...m, pixels }, [pixels.buffer]);
  }

  // --- the embedder's calls ---------------------------------------------------------------

  windowList(): WindowInfo[] {
    const k = this.scale;
    return this.stack.map((w) => {
      const g = this.geometry(w);
      const p = this.place(w);
      const at = { x: toPixels(p.x, k), y: toPixels(p.y, k), width: toPixels(g.width, k), height: toPixels(g.height, k) };
      if (isPage(w)) {
        const state: WindowState = w.minimized ? 'minimized' : w.state;
        const own = { id: w.id, title: w.title, appId: '', ...at, focused: this.pageFocus === w, pid: w.web?.pid ?? 0, state, decorated: w.web?.decorated ?? true, resizable: w.web?.resizable ?? true };
        return w.web ? { ...own, app: w.web.app, kind: 'web' as const, url: w.address } : w.files ? { ...own, kind: 'files' as const, path: w.files.path } : w.notepad ? { ...own, kind: 'notepad' as const, path: w.notepad.path } : { ...own, kind: kindOf(w) };
      }
      const t = w.top;
      return {
        id: w.id,
        title: t.title,
        appId: t.appId,
        x: toPixels(p.x, k),
        y: toPixels(p.y, k),
        width: toPixels(g.width, k),
        height: toPixels(g.height, k),
        focused: this.focus === w,
        pid: t.res.client.pid,
        state: t.minimized ? 'minimized' : t.applied.fullscreen ? 'fullscreen' : t.applied.maximized ? 'maximized' : t.applied.tiled || 'normal',
        decorated: this.decorated(t),
        resizable: this.resizable(t),
        ...(this.inhibitors.size > 0 && !t.minimized && this.layers(w).some((p) => this.inhibitors.has(p.s)) && { inhibitsIdle: true as const }),
        ...this.appOf(t),
      };
    });
  }

  /** The application of a window's toplevel, where the registry knows it (it is read only once asked for). */
  private appOf(t: Toplevel): { app?: string } {
    const app = this.appRegistry?.appOf(t.res.client.pid, t.appId);
    return app ? { app } : {};
  }

  // --- applications (apps.ts, docs/desktop.md) ---------------------------------------

  /** The registry of the box's applications, loaded on demand: its changes go to the watcher and the page. */
  private apps_(): Promise<Apps> {
    if (this.appRegistry) return Promise.resolve(this.appRegistry);
    const { boxFiles: files, spawn } = this.host;
    if (!files || !spawn) return Promise.reject(new DisplayError(EOPNOTSUPP, 'this display has no box to find applications in'));
    if (this.appsLoading) return this.appsLoading;
    const loading = this.host
      .loadApps()
      .then((m) => {
        if (this.appRegistry) return this.appRegistry;
        if (typeof m?.Apps !== 'function') throw new Error('display.apps.js did not export Apps');
        const toPage = (msg: ToPage): void => {
          if (this.screen?.desktop) this.screen.page.postMessage(msg);
        };
        const notify = (): void => {
          this.appsWatcher?.();
          toPage({ type: 'apps' });
          // A link in ~/Desktop to an entry that came or went (the registry watches the applications directories) is listed
          // otherwise now (its targetType, kernel/page-files.ts), though no name in ~/Desktop changed: the desktop leaves out
          // one that leads nowhere (files/model.ts onDesk).
          if (this.watchedDirs.has(DESKTOP)) toPage({ type: 'files', dirs: [DESKTOP] });
          // The windows' applications may be others now.
          this.refresh();
        };
        const recovered = this.appsFailed;
        const r: Apps = new m.Apps(files, spawn.bind(this.host), () => { const { env, lang } = this.info(); return lang ? { ...env, LANG: lang } : env; }, {
          changed: notify,
          ready: () => {
            if (recovered && (this.appsWatch.page || this.appsWatch.embedder)) notify();
            else if (this.windows.length) this.refresh();
          },
          launches: () => toPage({ type: 'launches', launches: r.launching() }),
          failed: (f) => {
            this.log_(`display: ${f.app} (process ${f.pid}) quit before it showed a window: ${f.signal ? `signal ${f.signal}` : `exit code ${f.code}`}${f.stderr ? `: ${f.stderr}` : ''}`);
            toPage({ type: 'failed', ...f });
          },
          log: this.log_,
        });
        this.appRegistry = r;
        this.appsLoading = null;
        this.appsFailed = false;
        if (this.appsWatch.page) r.watch('page', true);
        if (this.appsWatch.embedder) r.watch('embedder', true);
        return r;
      })
      .catch((err) => {
        this.appsLoading = null;
        if (this.appsWatch.page || this.appsWatch.embedder) this.appsFailed = true;
        this.log_(`display: display.apps.js could not be loaded: ${err}`);
        throw err;
      });
    return (this.appsLoading = loading);
  }

  async apps(options: AppsOptions = {}): Promise<AppInfo[]> {
    return (await this.apps_()).list(options);
  }

  async icon(name: string, options: IconOptions = {}): Promise<AppIcon | null> {
    return (await this.apps_()).icon(name, options);
  }

  /**
   * Starts application `id`: a program (its process id), or a Link to a page of the box's own server in a web window
   * (its id), once the embedder said where it opens (asker, webAnswer()).
   */
  async launch(id: string, options: LaunchOptions = {}): Promise<number> {
    const source = options?.source;
    if (source !== undefined && source !== 'agent') throw new DisplayError(EINVAL, `launch: source: not 'agent': ${String(source)}`);
    const checkPaused = (): void => {
      if (source === 'agent' && this.arbiter.state().paused) {
        const refused = this.arbiter.refusal()!;
        this.tellOperator();
        throw new DisplayError(refused.errno, refused.message);
      }
    };
    checkPaused();
    const apps = await this.apps_();
    checkPaused();
    const link = await apps.webLaunch(id, options);
    checkPaused();
    if (!link) {
      const pid = await apps.launch(id, options, checkPaused);
      if (source) this.started(pid, { source });
      return pid;
    }
    if (!this.screen) throw new DisplayError(EOPNOTSUPP, `${id} opens in a web window, which needs the display on a page (box.display.attach()): it has none`);
    const ask = this.nextAsk++;
    const url = await this.askLink({ ask, app: link.app, url: link.url, port: link.port, path: link.path });
    checkPaused();
    return this.openWeb({ app: link.app, url }, link.url, link.name, source === 'agent');
  }

  /** Whether the embedder lets a Link's page open: the Portal's address of it, or its error (EACCES by default). */
  private askLink(a: WebAsk): Promise<string> {
    const asker = this.asker;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise<unknown>((resolve) => {
      if (!asker) return resolve({ errno: EACCES, error: `EACCES: ${a.app}: no embedder to let ${a.url} open` });
      timer = setTimeout(() => resolve({ errno: EACCES, error: `EACCES: ${a.app}: the embedder did not say within ${ASK_MS / 1000} s whether ${a.url} opens` }), ASK_MS);
      this.asks.set(a.ask, { resolve, timer });
      asker(a);
    }).then((reply) => {
      clearTimeout(timer);
      this.asks.delete(a.ask);
      const r = (reply ?? {}) as { url?: unknown; error?: unknown; errno?: unknown };
      if (typeof r.url === 'string' && /^https?:\/\//.test(r.url)) return r.url;
      throw new DisplayError(typeof r.errno === 'number' ? r.errno : EACCES, String(r.error ?? `EACCES: ${a.app}: ${a.url} is not let open`));
    });
  }

  /** The embedder's answer to ask `ask` (ServiceEvent webAsk): { url } (the Portal's) to open, or { error, errno }. */
  webAnswer(ask: number, reply: unknown): void {
    const a = this.asks.get(ask);
    if (!a) return;
    clearTimeout(a.timer);
    a.resolve(reply);
  }

  /** Who hears of the programs' file chooser requests (portal.ts), and that one is void; null: no one (they are answered 2). */
  watchFileAsks(tell: Tell | null): void {
    this.portal?.set(this.portal.page, tell);
  }

  /** The embedder's answer to file ask `ask` (FileAnswer; anything else is a cancel). */
  fileAnswer(ask: number, reply: unknown): void {
    this.portal?.answer(ask, reply);
  }

  /**
   * A web window showing `web` (`address` in the box), titled `title`, WEB_WIDTH × WEB_HEIGHT units (within the output's
   * work area), placed as new windows are, on top with the keyboard (an agent's, as add() says); its id. EAGAIN past
   * MAX_PAGE_WINDOWS.
   */
  private openWeb(web: WebContent, address: string, title: string, agent: boolean): number {
    if (!this.screen) throw new DisplayError(EOPNOTSUPP, `${web.app} opens in a web window, which needs the display on a page: it was taken off`);
    return this.openPage({ web, address, title }, web.app, WEB_WIDTH, WEB_HEIGHT, agent);
  }

  /**
   * A window of the page's own showing `shows`, `width` × `height` units (within the output's work area), placed as new
   * windows are, on top with the keyboard (an agent's, as add() says); its id. EAGAIN past MAX_PAGE_WINDOWS (`what`: for
   * the error).
   */
  private openPage(shows: Pick<PageWindow, 'web' | 'files' | 'tasks' | 'notepad' | 'picker' | 'browser' | 'address' | 'title'>, what: string, width: number, height: number, agent: boolean): number {
    if (this.stack.filter(isPage).length >= MAX_PAGE_WINDOWS) throw new DisplayError(EAGAIN, `${what}: ${MAX_PAGE_WINDOWS} windows of the page's own (web windows, file windows, the task manager, notepads, file choosers) are open already`);
    const f = this.screen!.shell;
    const area = this.areaFor(!!f);
    const [title, border] = f ? [f.title, f.border] : [0, 0];
    const size = { width: Math.max(1, Math.min(width, area.width - 2 * border)), height: Math.max(1, Math.min(height, area.height - 2 * border)) };
    const w: PageWindow = {
      id: this.nextWindow++,
      ...shows,
      title: shows.title.slice(0, MAX_TITLE),
      ...this.cascade(size.width + 2 * border, size.height + title + 2 * border, title, border),
      ...size,
      state: 'normal',
      minimized: false,
    };
    this.add(w, agent && this.userOperating());
    this.updatePointer();
    this.refresh();
    return w.id;
  }

  /**
   * A file window of the desktop's (docs/desktop.md 文件窗口) showing directory `path` of the box (the home directory by
   * default): its id. The page's shell draws it (ScreenWindow.files) and says where the user goes in it (FromPage
   * files). EOPNOTSUPP unless the display is on a page with a desktop; EINVAL for a path that is none; ENOENT (not for the
   * trash's BIN, which shows as the Recycle Bin, empty), ENOTDIR. '' (COMPUTER): This PC, the page's overview of the box's storage.
   */
  async openFiles(path?: unknown): Promise<number> {
    const desktop = (): void => {
      if (!this.screen?.desktop) throw new DisplayError(EOPNOTSUPP, "file windows are the desktop's: the display is on no page with one (box.display.attach(el, { desktop: true }))");
    };
    desktop();
    // This PC: no directory, titled as such until the page says how it calls it.
    if (path === COMPUTER) return this.openPage({ files: { path }, address: '', title: 'This PC' }, 'openFiles', FILES_WIDTH, FILES_HEIGHT, false);
    if (path !== undefined && path !== null && !filesPath(path)) throw new DisplayError(EINVAL, `openFiles: not an absolute path in the box: ${String(path).slice(0, 80)}`);
    const dir = plainPath(path ?? HOME);
    const st = await this.host.boxFiles?.stat(dir);
    // Still on a page with a desktop once the storage has said.
    desktop();
    // The Recycle Bin is there before its directory is (made when something is first deleted).
    if (!st && dir !== BIN) throw new DisplayError(ENOENT, `openFiles: no ${dir}`);
    if (st && !st.dir) throw new DisplayError(ENOTDIR, `openFiles: ${dir} is not a directory`);
    return this.openPage({ files: { path: dir }, address: '', title: dir.slice(dir.lastIndexOf('/') + 1) || '/' }, 'openFiles', FILES_WIDTH, FILES_HEIGHT, false);
  }

  /** Singleton desktop page window (task manager or browser): raised if already open. */
  private openOnce(kind: 'tasks' | 'browser', title: unknown, fallback: string, width: number, height: number): number {
    if (!this.screen?.desktop) throw new DisplayError(EOPNOTSUPP, `the ${kind === 'tasks' ? 'task manager' : kind} is the desktop's: the display is on no page with one (box.display.attach(el, { desktop: true }))`);
    const there = this.stack.find((w): w is PageWindow => isPage(w) && !!w[kind]);
    if (there) return (this.activate(there), there.id);
    return this.openPage({ [kind]: true, address: '', title: typeof title === 'string' && title ? title : fallback } as never, kind === 'tasks' ? 'openTasks' : 'openBrowser', width, height, false);
  }

  /**
   * The desktop's task manager (docs/desktop.md 任务管理器), titled `title` (the desktop's word for it): there is one at
   * most, so the one there is raised with the keyboard (shown if it was minimized) where there is one; its id. The page's
   * shell draws it (ScreenWindow.tasks) from the box's processes (display call tasks). EOPNOTSUPP unless the display is
   * on a page with a desktop; EAGAIN past MAX_PAGE_WINDOWS.
   */
  openTasks(title?: unknown): number {
    return this.openOnce('tasks', title, 'Task Manager', TASKS_WIDTH, TASKS_HEIGHT);
  }

  /** The desktop's browser application (docs/browser.md): one window at most, raised if open. */
  openBrowser(title?: unknown): number {
    return this.openOnce('browser', title, 'Browser', 960, 640);
  }

  /** Opens a chromeless host-managed app window (pywebview / Electron, docs/browser.md); its id. */
  openAppWeb(raw: unknown): number {
    if (!this.screen) throw new DisplayError(EOPNOTSUPP, 'app windows need the display on a page (box.display.attach())');
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const hostTab = typeof o.hostTab === 'string' && o.hostTab ? o.hostTab : '';
    if (!hostTab) throw new DisplayError(EINVAL, 'openAppWeb: hostTab');
    const pid = typeof o.pid === 'number' && Number.isInteger(o.pid) && o.pid > 0 ? o.pid : 0;
    const pids = Array.isArray(o.pids) ? o.pids.filter((n): n is number => Number.isInteger(n) && n > 0) : pid ? [pid] : [];
    const appId = typeof o.appId === 'string' ? o.appId : '';
    const app = (typeof o.app === 'string' && o.app) || pids.map((p) => this.appRegistry?.appOf(p, appId)).find(Boolean) || this.appRegistry?.appOf(pid, appId) || '';
    const web: WebContent = {
      app,
      url: typeof o.portalUrl === 'string' ? o.portalUrl : '',
      hostTab,
      ...(pid ? { pid } : {}),
      ...(o.resizable === false ? { resizable: false } : {}),
      ...(o.decorated === false ? { decorated: false } : {}),
      ...(o.askClose ? { askClose: true } : {}),
      ...(o.hidden ? { hidden: true } : {}),
      ...(typeof o.bg === 'string' && o.bg ? { bg: o.bg.slice(0, 64) } : {}),
    };
    let owner: Shown | undefined;
    if (o.owner !== undefined && o.owner !== null) {
      if (typeof o.owner !== 'number' || !Number.isInteger(o.owner)) throw new DisplayError(EINVAL, 'openAppWeb: owner');
      owner = this.modalOwner(o.owner, 'openAppWeb');
    }
    const width = typeof o.width === 'number' && o.width > 0 ? Math.round(o.width) : WEB_WIDTH;
    const height = typeof o.height === 'number' && o.height > 0 ? Math.round(o.height) : WEB_HEIGHT;
    const id = this.openPage({ web, address: typeof o.url === 'string' ? o.url : '', title: typeof o.title === 'string' ? o.title : '' }, 'openAppWeb', width, height, o.focus === false);
    const w = this.stack.find((x): x is PageWindow => x.id === id)!;
    if (owner) this.centerOver(w, owner);
    if (typeof o.x === 'number' && Number.isFinite(o.x)) w.x = Math.round(o.x);
    if (typeof o.y === 'number' && Number.isFinite(o.y)) w.y = Math.round(o.y);
    if (!owner && (o.state === 'maximized' || o.state === 'fullscreen')) this.pageState(w, o.state);
    if (o.minimized) this.minimize(w);
    if (web.hidden && this.pageFocus === w) this.focusOn(this.topmost());
    for (const p of pids) this.appRegistry?.mapped(p, appId);
    this.refresh();
    return id;
  }

  /** The page's word of where the keyboard is (FromPage keyboard), sent ahead of a call of its desktop (page.ts ordered). */
  keyboardWord(window: unknown, seq: unknown): void {
    if (this.screen && (window === null || Number.isInteger(window)) && Number.isInteger(seq)) this.fromPage(this.screen, { type: 'keyboard', window: window as number | null, seq: seq as number });
  }

  /**
   * The desktop's notepad (docs/desktop.md 记事本) on file `path` of the box, titled `title`: one window a file, so the
   * one there is raised with the keyboard (shown if it was minimized) where there is one; its id. The page's shell draws
   * it (ScreenWindow.notepad), reads and saves the file (display call files). EOPNOTSUPP unless the display is on a page
   * with a desktop; EINVAL for a path that is none; ENOENT, EISDIR; EAGAIN past MAX_PAGE_WINDOWS.
   */
  async openNotepad(path: unknown, title?: unknown): Promise<number> {
    const desktop = (): void => {
      if (!this.screen?.desktop) throw new DisplayError(EOPNOTSUPP, "the notepad is the desktop's: the display is on no page with one (box.display.attach(el, { desktop: true }))");
    };
    desktop();
    if (!filesPath(path)) throw new DisplayError(EINVAL, `openNotepad: not an absolute path in the box: ${String(path).slice(0, 80)}`);
    const file = plainPath(path);
    const notepads = (): (PageWindow & { notepad: { path: string } })[] => this.stack.filter((w): w is PageWindow & { notepad: { path: string } } => isPage(w) && !!w.notepad);
    const raise = (w: PageWindow): number => (this.activate(w), w.id);
    const there = (): PageWindow | undefined => notepads().find((w) => w.notepad.path === file);
    if (there()) return raise(there()!);
    const files = this.host.boxFiles;
    const st = await files?.stat(file);
    if (!st) throw new DisplayError(ENOENT, `openNotepad: no ${file}`);
    if (st.dir) throw new DisplayError(EISDIR, `openNotepad: ${file} is a directory`);
    // The same file by another name (a link, a hard link): by what each window's name leads to now (one saved back where
    // it was is another file then).
    const others = st.ino === undefined ? [] : await Promise.all(notepads().map(async (w) => ({ w, o: await files!.stat(w.notepad.path) })));
    // As things are once the storage has said: a window on it may have opened meanwhile, or the desktop gone.
    desktop();
    if (there()) return raise(there()!);
    const same = others.find(({ w, o }) => this.stack.includes(w) && o?.ino === st.ino && o?.dev === st.dev)?.w;
    if (same) return raise(same);
    const name = typeof title === 'string' && title ? title : file.slice(file.lastIndexOf('/') + 1);
    return this.openPage({ notepad: { path: file }, address: '', title: name }, 'openNotepad', NOTEPAD_WIDTH, NOTEPAD_HEIGHT, false);
  }

  /** Whether the page's shell may ask for the box's processes and end them (display calls tasks, kill): a desktop is shown. */
  shellTasks(): void {
    if (!this.screen?.desktop) throw new DisplayError(EPERM, "the box's processes are the desktop's to ask for here: the display is on no page with one");
  }

  /**
   * One of the box's limits took effect (box.onLimit's event, of the box's, not a command's): a desktop hears it, as a
   * shell in a frame hears nothing the kernel tells the embedder (docs/desktop.md 任务管理器: 上限提示).
   */
  limit(kind: string): void {
    if (this.screen?.desktop) this.screen.page.postMessage({ type: 'limit', kind });
  }

  /** Whether the page's shell may ask for the box's files and places (display calls files, places, watchFiles): a desktop is shown. */
  shellFiles(): BoxFiles {
    const files = this.host.boxFiles;
    if (!this.screen?.desktop || !files) throw new DisplayError(EPERM, "the box's files are the desktop's to ask for: the display is on no page with one");
    return files;
  }

  /**
   * The places a file window's side bar and the desktop show (docs/desktop.md 文件窗口): the home directory, the desktop,
   * the box's own file system from its root, and the external storage the embedder mounted (BoxFiles.places(); the home
   * directory too where it is one: then twice, as the folder and as the mount); each with what it is stored on and its
   * room (BoxFiles.space()). `given`: the embedder's names of mounts (DesktopOptions.places), passed on.
   */
  places(given?: unknown): Promise<FilePlace[]> {
    const files = this.shellFiles();
    const own = (path: string, kind: FilePlace['kind']): FilePlace => ({ path, name: '', kind, readOnly: false, granted: false });
    // The home directory mounted (a volume): a place of its own too, besides the folder (docs/desktop.md 此电脑).
    const list = [own(HOME, 'home'), own(DESKTOP, 'desktop'), own('/', 'root'), ...(files.places?.(given) ?? [])];
    return Promise.all(list.map(async (p) => ({ ...p, ...(await files.space?.(p.path).catch(() => undefined)) })));
  }

  /**
   * The directories the page's views show now, `dirs` (at most MAX_WATCHED, the first ones): the page hears (ToPage
   * files) when a name in one comes, goes or is written, once the changes have been quiet for DIR_SETTLE_MS (or
   * DIR_MAX_SETTLE_MS after the first), and (ToPage places) when the box's mounts change. None: nothing is watched.
   */
  watchFiles(dirs: unknown): void {
    const list = Array.isArray(dirs) ? [...new Set(dirs.filter(filesPath))].slice(0, MAX_WATCHED) : [];
    const files = list.length ? this.shellFiles() : this.host.boxFiles;
    for (const [dir, stop] of this.watchedDirs) {
      if (list.includes(dir)) continue;
      stop();
      this.watchedDirs.delete(dir);
      this.changedDirs.delete(dir);
    }
    for (const dir of list) {
      if (this.watchedDirs.has(dir) || !files?.watchDir) continue;
      this.watchedDirs.set(dir, files.watchDir(dir, () => this.dirChanged(dir)));
    }
    if (list.length && !this.unwatchMounts) this.unwatchMounts = files?.watchMounts?.(() => this.screen?.desktop && this.screen.page.postMessage({ type: 'places' })) ?? null;
    else if (!list.length) {
      this.unwatchMounts?.();
      this.unwatchMounts = null;
      if (this.dirTimer !== null) clearTimeout(this.dirTimer);
      this.dirTimer = null;
    }
  }

  /** Watched directory `dir` changed: told to the page once changes settle. */
  private dirChanged(dir: string): void {
    const now = performance.now();
    if (this.dirTimer !== null) clearTimeout(this.dirTimer);
    else this.dirSince = now;
    this.changedDirs.add(dir);
    const timer = setTimeout(() => {
      this.dirTimer = null;
      const dirs = [...this.changedDirs].filter((d) => this.watchedDirs.has(d));
      this.changedDirs.clear();
      // Watched anew from here: the directory may be another by now (removed and made again), or only now be there.
      const files = this.host.boxFiles;
      for (const d of dirs) {
        this.watchedDirs.get(d)!();
        this.watchedDirs.set(d, files!.watchDir!(d, () => this.dirChanged(d)));
      }
      if (dirs.length && this.screen?.desktop) this.screen.page.postMessage({ type: 'files', dirs });
    }, Math.max(0, Math.min(DIR_SETTLE_MS, this.dirSince + DIR_MAX_SETTLE_MS - now)));
    (timer as { unref?: () => void }).unref?.();
    this.dirTimer = timer;
  }

  /** A window of the page's own goes: out of the stack (and off the page); the keyboard to the topmost window shown if it had it. */
  private closePage(w: PageWindow): void {
    const i = this.stack.indexOf(w);
    if (i < 0) return;
    if (this.moving?.w === w) this.moving = null;
    this.stack.splice(i, 1);
    // A file chooser that goes unanswered (closed, its owner gone, the page gone): nothing was chosen.
    this.picks.get(w)?.({ cancel: true });
    this.picks.delete(w);
    this.unblock(w);
    // A modal one gives the keyboard back to the window it was over.
    if (w.over && this.screen && this.stack.includes(w.over)) this.activate(w.over);
    else if (this.pageFocus === w) this.focusOn(this.topmost());
    this.updatePointer();
    this.refresh();
  }

  /**
   * The desktop's file chooser (docs/desktop.md 选择框) for `options` (PickOptions, each part checked: EINVAL naming the
   * one that is wrong), modal over window `options.window` where it is given (ENOENT for no such window, EBUSY for one
   * that has a modal one already); a window of its own otherwise. Resolves with the paths chosen, or { cancel: true }
   * when it goes unanswered: closed, its owner gone, the display taken off the page. EOPNOTSUPP unless the display is
   * on a page with a desktop; EAGAIN past MAX_PAGE_WINDOWS. `shown` (the portal's, portal.ts Chooser) hears its window's id.
   */
  async pick(options: unknown, shown?: (id: number) => void): Promise<PickAnswer> {
    if (!this.screen?.desktop) throw new DisplayError(EOPNOTSUPP, "the file chooser is the desktop's: the display is on no page with one (box.display.attach(el, { desktop: true }))");
    let o: PickOptions;
    try {
      o = checkPick(options);
    } catch (err) {
      throw new DisplayError(EINVAL, (err as Error).message);
    }
    const owner = o.window === null ? undefined : this.modalOwner(o.window, 'pick');
    const id = this.openPage({ picker: o, address: '', title: o.title || (/^zh(?![a-z])/i.test(this.screen.lang ?? '') ? PICK_TITLES_ZH : PICK_TITLES_EN)[o.kind] }, 'pick', PICK_WIDTH, PICK_HEIGHT, false);
    const w = this.stack.find((x): x is PageWindow => x.id === id)!;
    shown?.(id);
    if (owner) {
      this.centerOver(w, owner);
      this.refresh();
    }
    return await new Promise((resolve) => this.picks.set(w, resolve));
  }

  /** Looks up the owner window of a modal window (`op`), refusing missing (ENOENT) or already-modalized (EBUSY) ones. */
  private modalOwner(id: number, op: string): Shown {
    const owner = this.stack.find((w) => w.id === id);
    if (!owner) throw new DisplayError(ENOENT, `${op}: no window ${id}`);
    if (this.modalOf(owner)) throw new DisplayError(EBUSY, `${op}: window ${id} has a modal window over it already`);
    return owner;
  }

  /** Makes `w` modal over `owner` and centers it over `owner` within the work area. */
  private centerOver(w: PageWindow, owner: Shown): void {
    w.over = owner;
    const p = this.place(owner);
    const g = this.geometry(owner);
    const a = this.areaFor(true);
    const border = this.screen?.shell?.border ?? 0;
    w.x = Math.round(Math.max(a.x + border, Math.min(p.x + (g.width - w.width) / 2, a.x + a.width - w.width - border)));
    w.y = Math.round(Math.max(a.y + border, Math.min(p.y + (g.height - w.height) / 2, a.y + a.height - w.height - border)));
  }

  /** Shown again with the modal ones over it and, a modal one, its owner: they go together (docs/desktop.md 选择框). */
  private unminimize(w: Shown): void {
    while (isPage(w) && w.over) w = w.over;
    if (!isPage(w)) w.top.minimized = false;
    for (let x: Shown | undefined = w; x; x = this.modalOf(x)) if (isPage(x)) x.minimized = false;
  }

  /** A page window's state (not minimized: shown in it). */
  private pageState(w: PageWindow, state: PageWindow['state']): void {
    this.unminimize(w);
    w.state = state;
    this.refresh();
  }

  /** Calls `listener` when the applications change (settled, once for changes close together); null: no one. */
  watchApps(listener: (() => void) | null): void {
    if (listener !== null && (!this.host.boxFiles || !this.host.spawn)) {
      throw new DisplayError(EOPNOTSUPP, 'this display has no box to find applications in');
    }
    this.appsWatcher = listener;
    this.appsWatch.embedder = listener !== null;
    if (this.appRegistry) this.appRegistry.watch('embedder', listener !== null);
    else if (listener !== null) void this.apps_().catch(() => {});
  }

  /**
   * Changes a window as the shell would (WindowChange): ENOENT for no such window, EINVAL for a change that is none;
   * an agent's (InputOptions) may be refused.
   */
  update(id: number, change: WindowChange, options?: InputOptions): void {
    const agent = this.fromAgent(options);
    const w = this.window(id);
    if (typeof change !== 'object' || change === null) throw new DisplayError(EINVAL, 'update: the change is not an object');
    const k = this.scale;
    const num = (name: 'x' | 'y' | 'width' | 'height', positive = false): number | undefined => {
      const v = change[name];
      if (v === undefined) return undefined;
      if (typeof v !== 'number' || !Number.isFinite(v) || (positive && !(v > 0))) throw new DisplayError(EINVAL, `update: ${name} is not a ${positive ? 'positive ' : ''}number: ${String(v)}`);
      return v / k;
    };
    const x = num('x');
    const y = num('y');
    const width = num('width', true);
    const height = num('height', true);
    const { state, focused } = change;
    if (state !== undefined && !STATES.includes(state)) throw new DisplayError(EINVAL, `update: unknown state ${String(state)}`);
    if (focused !== undefined && focused !== true) throw new DisplayError(EINVAL, 'update: focused can only be true');
    if (focused && state === 'minimized') throw new DisplayError(EINVAL, 'update: a minimized window cannot have the keyboard');
    if (tiling(state ?? '') && this.snapsOf(w, 1) < 2) throw new DisplayError(EOPNOTSUPP, `window ${id} cannot be tiled: its size cannot be half the work area's`);
    if (isPage(w)) {
      const hidden = w.web?.hostTab && typeof (change as { hidden?: unknown }).hidden === 'boolean' ? (change as { hidden: boolean }).hidden : undefined;
      this.updatePage(w, { x, y, width, height, state, focused, hidden });
      if (agent) this.agentDid([]);
      return;
    }
    const t = w.top;
    // The embedder's state: no fullscreen of the page's for it (minimized, the client's comes back with the window).
    if (state && state !== 'minimized') t.ownFullscreen = false;
    if (state === 'minimized') this.minimize(w);
    else if (state) {
      this.unminimize(w);
      this.ask(t, state === 'maximized' || (state === 'fullscreen' && t.maximized), state === 'fullscreen', state === 'fullscreen' ? t.tiled : tiling(state));
    }
    const normal = !t.maximized && !t.fullscreen && !t.tiled;
    let sized = 0;
    if (width !== undefined || height !== undefined) {
      const g = this.geometry(w);
      const size = this.bounded(t, width ?? g.width, height ?? g.height);
      if (normal) sized = this.resize(t, size[0], size[1], false);
      else t.normalSize = size;
    }
    if (x !== undefined || y !== undefined) {
      const at = { x: Math.round(x ?? w.x), y: Math.round(y ?? w.y) };
      t.anchor = null;
      // With a size, where it goes once the client has drawn at it; else at once.
      t.placeAt = sized ? { serial: sized, ...at } : null;
      if (!sized) Object.assign(w, at);
    }
    if (focused) this.activate(w);
    this.updatePointer();
    this.refresh();
    if (agent) this.agentDid([]);
  }

  /**
   * update() of a web window: in effect at once (no client to ask), units. Its size is kept within its least (leastOf) and the largest
   * side; a size or place given while it is maximized or fullscreen is the one it goes back to.
   */
  private updatePage(w: PageWindow, c: { x?: number; y?: number; width?: number; height?: number; state?: WindowState; focused?: true; hidden?: boolean }): void {
    if (c.width !== undefined) w.width = this.fit(w, c.width, 0);
    if (c.height !== undefined) w.height = this.fit(w, c.height, 1);
    if (c.x !== undefined) w.x = Math.round(c.x);
    if (c.y !== undefined) w.y = Math.round(c.y);
    if (c.hidden !== undefined && w.web) {
      if (c.hidden) {
        w.web.hidden = true;
        if (this.pageFocus === w) this.focusOn(this.topmost());
      } else delete w.web.hidden;
    }
    if (c.state === 'minimized') this.minimize(w);
    else if (c.state) this.pageState(w, c.state);
    if (c.focused) this.activate(w);
    this.updatePointer();
    this.refresh();
  }

  /** Side `i` (0: the width) `v` of web window `w`, units: within its least (leastOf) and the largest side. */
  private fit(w: PageWindow, v: number, i: number): number {
    return Math.min(Math.max(Math.round(v), leastOf(w)[i]), Math.floor(MAX_SIDE / this.scale));
  }

  private window(id: unknown): Shown {
    const w = this.stack.find((x) => x.id === id);
    if (!w) throw new DisplayError(ENOENT, `no window ${String(id)}`);
    return w;
  }

  /** Asks the window's client to close it (xdg_toplevel.close), a web window closes at once; an agent's call (InputOptions) may be refused. */
  close(id: number, options?: InputOptions): void {
    const agent = this.fromAgent(options);
    const w = this.window(id);
    // One a modal one is over: that one goes first (a file chooser answers that nothing was chosen).
    this.unblock(w);
    // A notepad or app window with askClose: asks its page first (ToPage closing); the page closes it (FromPage close).
    if (isPage(w) && ((w.notepad && this.screen?.desktop) || (w.web?.askClose && this.screen))) this.screen.page.postMessage({ type: 'closing', window: w.id });
    else if (isPage(w)) this.closePage(w);
    else w.top.res.post('close');
    if (agent) this.agentDid([]);
  }

  /**
   * Feeds input, in order, as a page's would come; resolves once the drops among it (and before it) are done, and with
   * `sync`, once the target client has answered xdg_wm_base.ping and committed a window surface (or SYNC_MS passed). An
   * agent's (InputOptions) may be refused, whole: EBUSY, ECANCELED (arbiter.ts), ESTALE (another output).
   */
  input(events: InputEvent[], options?: InputOptions): Promise<void> {
    const agent = this.fromAgent(options);
    this.textCommitted = false;
    this.agentFeeding = agent;
    try {
      this.feed(events, false);
    } finally {
      this.agentFeeding = false;
    }
    if (agent) this.agentDid(events);
    const target = options?.sync ? (this.keyboardOn ?? this.pointerOn) : null;
    const click = !this.textCommitted && events.some((e) => e.type === 'button' && !e.pressed);
    const synced = target ? this.waitSynced(target, this.textCommitted || click ? 2 : 1, click ? 150 : 0) : null;
    return synced ? this.dropping.then(() => synced) : this.dropping;
  }

  /**
   * Waits for the target's client to read the events just queued (xdg_wm_base.ping -> pong) and then commit a window
   * surface `frames` times (InputOptions), bounded by SYNC_MS (with optional shorter `grace` ms cap for an extra
   * post-click frame); wakes early if the client goes or the user takes over. Flushing here writes the input events and
   * ping together in one socket send so they arrive in wire order.
   */
  private waitSynced(target: Surface, frames: number, grace = 0): Promise<void> {
    const client = target.client;
    const wm = this.wmBases.get(client)?.values().next().value;
    if (!wm || client.dead) {
      client.flush();
      return Promise.resolve();
    }
    const serial = ++this.serial;
    wm.post('ping', serial);
    client.flush();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        if (this.syncWaiters.delete(waiter)) resolve();
      };
      const waiter = {
        client,
        serial,
        ponged: false,
        step: () => {
          if (--frames === 0) done();
          else if (grace) {
            clearTimeout(timer);
            timer = setTimeout(done, grace);
            (timer as { unref?: () => void }).unref?.();
          }
        },
        done,
      };
      let timer = setTimeout(() => {
        if (!waiter.ponged) {
          const w = this.windowOf(target);
          this.log_(`display: input sync: the program of ${w ? `window ${w.id} "${w.top.title}"` : 'a surface'} (process ${client.pid}) did not answer a ping within ${SYNC_MS} ms; the input goes on`);
        }
        done();
      }, SYNC_MS);
      (timer as { unref?: () => void }).unref?.();
      this.syncWaiters.add(waiter);
    });
  }

  private onPong(client: Client, serial: number): void {
    for (const w of this.syncWaiters) if (w.client === client && w.serial === serial) w.ponged = true;
  }

  private onClientCommit(client: Client): void {
    for (const w of [...this.syncWaiters]) if (w.client === client && w.ponged) w.step();
  }

  /** Whether a call is an agent's (and taken now): EINVAL for options that are none, the arbiter's refusal, ESTALE. */
  private fromAgent(options: InputOptions | undefined): boolean {
    if (options === undefined) return false;
    if (typeof options !== 'object' || options === null) throw new DisplayError(EINVAL, 'the options are not an object');
    const { source, output, sync } = options;
    if (source !== undefined && source !== 'agent') throw new DisplayError(EINVAL, `source: not 'agent': ${String(source)}`);
    if (sync !== undefined && typeof sync !== 'boolean') throw new DisplayError(EINVAL, 'sync must be a boolean');
    if (source) {
      this.agentSeen = true;
      const refused = this.arbiter.refusal();
      if (refused) {
        this.tellOperator();
        throw new DisplayError(refused.errno, refused.message);
      }
    }
    if (output !== undefined && (output?.width !== this.width || output.height !== this.height || output.scale !== this.scale)) {
      const was = output && typeof output === 'object' ? `${String(output.width)}x${String(output.height)} at scale ${String(output.scale)}` : String(output);
      throw new DisplayError(ESTALE, `the output is ${this.width}x${this.height} at scale ${this.scale} now, not ${was}: the coordinates were worked out for another`);
    }
    return source === 'agent';
  }

  /** An agent's call was taken. */
  private agentDid(events: InputEvent[]): void {
    this.arbiter.agent(events);
    this.tellOperator();
  }

  /** The user's input (the page's: `events`, or a drag, a drop, a paste): the agent's keys and buttons released first. Returns false when ignored as jitter. */
  private fromUser(events: InputEvent[]): boolean {
    const before = this.arbiter.user(events);
    if (before === null) return false;
    if (before.length) this.feed(before, true);
    for (const w of [...this.syncWaiters]) w.done();
    this.tellOperator();
    return true;
  }

  /** Who is operating the seat now (arbiter.ts). */
  operator(): Operator {
    return this.arbiter.state();
  }

  /** Calls `listener` with who is operating each time that changes (who, the agent's pointer, holding); null: no one. */
  watchOperator(listener: ((operator: Operator) => void) | null): void {
    this.operatorWatcher = listener;
    this.tellOperator();
  }

  /** Who is operating, to the page and the watcher if it changed (once an agent called, or while watched); again when the quiet or idle time runs out. */
  private tellOperator(): void {
    if (this.operatorTimer !== null) clearTimeout(this.operatorTimer);
    this.operatorTimer = null;
    if (!this.agentSeen && !this.operatorWatcher) return;
    const operator = this.arbiter.state();
    const json = JSON.stringify([operator.who, operator.pointer, operator.holding, operator.paused ?? false, operator.pausedBy ?? null, operator.activity ?? null]);
    if (json !== this.operatorTold) {
      this.operatorTold = json;
      this.screen?.page.postMessage({ type: 'operator', operator });
      this.operatorWatcher?.(operator);
    }
    const next = this.arbiter.next();
    if (next === null) return;
    const timer = setTimeout(() => {
      this.operatorTimer = null;
      this.tellOperator();
    }, next + 1);
    // Under Node, it keeps no process alive.
    (timer as { unref?: () => void }).unref?.();
    this.operatorTimer = timer;
  }

  /** Input from the embedder, or from the page (`page`: its text where no text input is enabled any more is dropped). */
  private feed(events: InputEvent[], page: boolean): void {
    if (!Array.isArray(events)) throw new DisplayError(EINVAL, 'input: not a list of events');
    const checked = events.map((e) => this.check(e, page));
    for (const e of checked) e();
  }

  /** What one event does, once all are known to be good. */
  private check(e: InputEvent, page = false): () => void {
    const time = now32;
    const num = (v: unknown, name: string): number => {
      if (v === undefined) return 0;
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new DisplayError(EINVAL, `input: ${name} is not a number`);
      return v;
    };
    const pressed = (v: unknown): number => {
      if (typeof v !== 'boolean') throw new DisplayError(EINVAL, 'input: pressed must be true or false');
      return v ? 1 : 0;
    };
    switch (e?.type) {
      case 'pointer': {
        const x = num(e.x, 'x') / this.scale;
        const y = num(e.y, 'y') / this.scale;
        return () => this.movePointer(x, y);
      }
      case 'relative': {
        const dx = num(e.dx, 'dx') / this.scale;
        const dy = num(e.dy, 'dy') / this.scale;
        // Locked, the pointer stays: the lock's client alone hears of the movement.
        return () => {
          if (!this.locked) return this.movePointer(this.pointerX + dx, this.pointerY + dy);
          if (this.relative(dx, dy)) for (const p of this.pointers()) p.post('frame');
        };
      }
      case 'button': {
        const b = e.button ?? 'left';
        const code = typeof b === 'number' ? b : BUTTON_CODES[b];
        if (!Number.isInteger(code) || code < 0) throw new DisplayError(EINVAL, `input: unknown button ${String(b)}`);
        const state = pressed(e.pressed);
        return () => {
          // Paired as keys are: a press of a button that is down, or a release of one that is not, does nothing.
          if (this.buttonsDown.has(code) === Boolean(state)) return;
          if (state) {
            this.buttonsDown.add(code);
            if (this.buttonsDown.size === 1) this.grab = this.pointerOn;
          } else this.buttonsDown.delete(code);
          // A move or resize takes the buttons until they are all up.
          if (this.moving) {
            if (this.buttonsDown.size === 0) this.endGrab(true);
            return;
          }
          const s = this.pointerOn;
          // A press off the client of the grabbing popups dismisses them, and goes to no one, nor its release, nor
          // another press until those are up.
          if (state ? !s && (this.grabs.length > 0 || this.swallowed.size > 0) : this.swallowed.has(code)) {
            if (state) {
              this.dismissGrabs();
              this.swallowed.add(code);
            } else if (this.swallowed.delete(code) && this.swallowed.size === 0) this.updatePointer();
            return;
          }
          if (s) {
            const seat = this.seats.get(s.client)!;
            for (const p of this.pointers()) {
              const serial = ++this.serial;
              p.post('button', serial, time(), code, state);
              p.post('frame');
              if (state) seat.pressed = serial;
            }
            const w = this.windowOf(s);
            if (state && w) this.activate(w);
          } else if (state && this.buttonsDown.size === 1) {
            // On a frame: the window is raised; its title bar or border moves, resizes or maximizes it.
            const u = this.under();
            if (u) {
              this.activate(u.w);
              if (code === BTN_LEFT) this.framePress(u.w, u.part);
            }
          }
          if (this.buttonsDown.size === 0) {
            this.grab = null;
            this.updatePointer();
          }
        };
      }
      case 'scroll': {
        const axes = [num(e.dy, 'dy'), num(e.dx, 'dx')];
        return () => {
          for (const p of this.pointers()) {
            p.post('axis_source', 0);
            axes.forEach((v, axis) => {
              if (!v) return;
              p.post('axis_discrete', axis, Math.trunc(v));
              p.post('axis', time(), axis, v * STEP);
            });
            p.post('frame');
          }
        };
      }
      case 'key': {
        const code = typeof e.key === 'number' ? e.key : KEY_CODES[e.key];
        if (!Number.isInteger(code) || code < 0) throw new DisplayError(EINVAL, `input: unknown key ${String(e.key)}`);
        const state = pressed(e.pressed);
        return () => {
          // A key goes down once and up once, as on a keyboard: a press of a key that is down, or a release of
          // one that is not, does nothing.
          if (this.keysDown.has(code) === Boolean(state)) return;
          if (state) this.keysDown.add(code);
          else this.keysDown.delete(code);
          const changed = this.mods.key(code, Boolean(state));
          const s = this.keyboardOn;
          if (!s) return;
          const seat = this.seats.get(s.client);
          for (const k of seat?.keyboards ?? []) {
            const serial = ++this.serial;
            k.post('key', serial, time(), code, state);
            if (state) seat!.pressed = serial;
            if (changed) this.postModifiers(k);
          }
        };
      }
      case 'text': {
        const { text } = e;
        if (typeof text !== 'string') throw new DisplayError(EINVAL, 'input: text is not a string');
        // Where no text input is enabled, typed with the keymap's keys: decided now, so that a batch is all or nothing.
        const keyless = page || this.textInputs.enabled() || typedKeys(text) ? undefined : [...text].find((ch) => !keyFor(ch));
        if (keyless !== undefined) throw new DisplayError(EINVAL, `input: the program with the keyboard has no text input enabled (zwp_text_input_v3), and no key types ${JSON.stringify(keyless)}`);
        const agent = this.agentFeeding;
        return () => {
          // An agent's printable ASCII into a program: keys, as a keyboard types it, Shift as the Caps Lock asks; no
          // input method's commit, and so no key dropped after it (InputOptions) and no frame more to wait for.
          if (agent && this.keyboardOn && VISIBLE_ASCII.test(text)) {
            for (const key of typedKeys(text, (this.mods.locked & MOD.lock) !== 0) ?? []) this.check(key)();
            return;
          }
          if (this.textInputs.commit(text)) {
            this.textCommitted = true;
            return;
          }
          if (page) return;
          for (const key of typedKeys(text) ?? []) this.check(key)();
        };
      }
      case 'preedit': {
        const { text } = e;
        if (typeof text !== 'string' || utf8Length(text) > MAX_PIECE) throw new DisplayError(EINVAL, `input: preedit text is not a string of at most ${MAX_PIECE} UTF-8 bytes`);
        const at = (v: unknown, fallback: number, name: string): number => {
          if (v === undefined) return fallback;
          if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > text.length) throw new DisplayError(EINVAL, `input: ${name} is not an index into the preedit text`);
          return v as number;
        };
        const cursor = at(e.cursor, text.length, 'cursor');
        const end = at(e.cursorEnd, cursor, 'cursorEnd');
        if (end < cursor) throw new DisplayError(EINVAL, 'input: cursorEnd is before cursor');
        if (!page && !this.textInputs.enabled()) throw new DisplayError(EINVAL, 'input: the program with the keyboard has no text input enabled (zwp_text_input_v3): there is nothing to compose into');
        return () => void this.textInputs.preedit(text, cursor, end);
      }
      case 'drop': {
        const x = num(e.x, 'x') / this.scale;
        const y = num(e.y, 'y') / this.scale;
        const data = dropData(e.files, e.text);
        // One drop after another: a drop waits for its program's answer, the next one for it.
        return () => void (this.dropping = this.dropping.then(() => this.drags.dropAt(x, y, data)).catch((err) => this.log_(`display: a drop failed: ${(err as Error)?.message ?? err}`)));
      }
      default:
        throw new DisplayError(EINVAL, `input: unknown event type ${String((e as { type?: unknown })?.type)}`);
    }
  }

  /**
   * The pointer to (x, y), units, unless it is locked: enter and leave, or motion on the same surface and relative
   * motion with it (not with an enter: from off the surface, the movement is no client's); a window moved or resized
   * with it.
   */
  private movePointer(x: number, y: number): void {
    if (this.locked) return;
    const dx = x - this.pointerX;
    const dy = y - this.pointerY;
    this.pointerX = x;
    this.pointerY = y;
    this.away = false;
    if (this.moving) return this.drag();
    if (!this.repoint() && this.pointerOn) {
      this.relative(dx, dy);
      const at = this.local(this.pointerOn);
      for (const p of this.pointers()) {
        p.post('motion', now32(), at.x, at.y);
        p.post('frame');
      }
    }
    // A lock activates once the pointer is where it may.
    this.constrain();
  }

  /** A drag is at (x, y), units: the pointer is there (no client's while the drag goes on), the drag over what is there. */
  private dragTo(x: number, y: number): void {
    this.pointerX = x;
    this.pointerY = y;
    this.away = false;
    this.updatePointer();
    // A window under a modal one takes no drop: that one is over it, and a file chooser takes none.
    const u = this.under();
    const s = u && !this.modalOf(u.w) ? u.s : null;
    this.drags.over(s ? { surface: s.res, window: u!.w.id, ...this.local(s) } : null);
  }

  /**
   * The selection's text: null if there is none or it has none (Clipboard.read); with a `type`, its bytes as that type,
   * null if it offers none (Clipboard.readData).
   */
  readClipboard(type?: string): Promise<string | Uint8Array | null> {
    if (type === undefined) return this.clipboard.read();
    if (typeof type !== 'string' || !type) throw new DisplayError(EINVAL, 'readClipboard: the type is not a string');
    return this.clipboard.readData(type);
  }

  /** `data` as the selection: text, or bytes by type (hostData()); an agent's (`options`) may be refused. */
  writeClipboard(data: string | Record<string, Uint8Array | Blob | string>, options?: InputOptions): void {
    const agent = this.fromAgent(options);
    this.clipboard.write(hostData(data));
    if (agent) this.agentDid([]);
  }

  /** Sticky-pauses agent control (releasing any keys or buttons the agent held and waking synced input waiters). */
  pauseAgent(by: 'user' | 'embedder' = 'embedder'): void {
    if (by !== 'user' && by !== 'embedder') throw new DisplayError(EINVAL, `pauseAgent: by: not 'user' or 'embedder': ${String(by)}`);
    this.agentSeen = true;
    const before = this.arbiter.pause(by);
    if (before.length) this.feed(before, true);
    for (const w of [...this.syncWaiters]) w.done();
    this.tellOperator();
  }

  /** Resumes sticky-paused agent control immediately with no quietMs residue. */
  resumeAgent(): void {
    this.arbiter.resume();
    this.tellOperator();
  }

  /** Sets or clears high-level agent activity shown on operator() (fields truncated to 80/24/24 chars). */
  setAgentActivity(activity: AgentActivity | null): void {
    if (activity !== null && (typeof activity !== 'object' || Array.isArray(activity))) {
      throw new DisplayError(EINVAL, 'setAgentActivity: activity must be an object or null');
    }
    this.agentSeen = true;
    this.arbiter.setActivity(
      activity
        ? {
            ...(typeof activity.label === 'string' ? { label: activity.label.slice(0, 80) } : {}),
            ...(typeof activity.window === 'number' && Number.isInteger(activity.window) && activity.window > 0 ? { window: activity.window } : {}),
            ...(typeof activity.badge === 'string' ? { badge: activity.badge.slice(0, 24) } : {}),
            ...(typeof activity.keys === 'string' ? { keys: activity.keys.slice(0, 24) } : {}),
          }
        : null,
    );
    this.tellOperator();
  }

  /**
   * The page's paste (with the clipboard on): its text, as the text types where there is some or no image, and its
   * image as its type unless it is larger than MAX_DATA (then the log says so).
   */
  private paste(text: string, image: unknown): void {
    const taken = image instanceof Blob && image.type.startsWith('image/') && image.size <= MAX_DATA ? image : null;
    if (image instanceof Blob && image.size > MAX_DATA) this.log_(`display: a pasted image of ${image.size} bytes is not offered to programs: more than ${MAX_DATA >> 20} MiB`);
    const data: HostData = text || !taken ? textData(text) : new Map();
    if (taken) data.set(taken.type, taken);
    this.clipboard.write(data);
  }

  /** The process with the keyboard copied text: on a page with the clipboard, the page gets it. */
  private copied(): void {
    const screen = this.screen;
    if (!screen?.clipboard) return;
    this.clipboard.read().then(
      (text) => text !== null && this.screen === screen && screen.page.postMessage({ type: 'copy', text }),
      (err) => this.log_(`display: the selection could not be read for the page: ${(err as Error).message}`),
    );
  }

  /** A PNG of the output, or of one window (its geometry, with its own transparency). */
  async screenshot(options: { window?: number } = {}): Promise<Uint8Array> {
    return (await this.capture({ window: options?.window })).png;
  }

  /**
   * A picture of the output, of a window (its geometry, with its own transparency) or of a region of the output (output
   * pixels), scaled down to at most `maxSide` pixels a side and `maxPixels` pixels (averaging; never up), with the output
   * and the windows as they were when it was drawn: what coordinates on it mean.
   */
  async capture(options: { window?: number; region?: { x: number; y: number; width: number; height: number }; maxSide?: number; maxPixels?: number } = {}): Promise<Capture> {
    if (typeof options !== 'object' || options === null) throw new DisplayError(EINVAL, 'capture: the options are not an object');
    const { window, region } = options;
    const limit = (v: unknown, name: string): number => {
      if (v === undefined) return Infinity;
      if (!Number.isSafeInteger(v) || (v as number) < 1) throw new DisplayError(EINVAL, `capture: ${name} is not a positive integer: ${String(v)}`);
      return v as number;
    };
    const maxSide = limit(options.maxSide, 'maxSide');
    const maxPixels = limit(options.maxPixels, 'maxPixels');
    if (window !== undefined && region !== undefined) throw new DisplayError(EINVAL, 'capture: a window or a region, not both');
    const k = this.scale;
    let out: Uint8ClampedArray;
    let area: Capture['area'];
    let windows: WindowInfo[];
    if (window !== undefined) {
      const w = this.window(window);
      if (isPage(w)) throw new DisplayError(EOPNOTSUPP, `window ${w.id} is ${{ web: 'a web window', files: 'a file window', tasks: 'the task manager', notepad: 'a notepad', picker: 'a file chooser', browser: 'the browser' }[kindOf(w)]}: its content is not in pictures`);
      const g = this.geometry(w);
      const width = toPixels(g.width, k);
      const height = toPixels(g.height, k);
      if (width === 0 || height === 0) throw new DisplayError(EBUSY, `window ${w.id} has nothing to show yet`);
      const got = await this.captures(this.layers(w).map((p) => p.s));
      // What it is now (the window may have gone, or changed, meanwhile).
      const now = this.geometry(this.window(window));
      out = new Uint8ClampedArray(width * height * 4);
      for (const p of this.layers(w)) this.draw(out, width, height, p.s, toPixels(p.x - now.x, k), toPixels(p.y - now.y, k), got);
      windows = this.windowList();
      const info = windows.find((i) => i.id === w.id)!;
      area = { x: info.x, y: info.y, width, height };
    } else {
      const got = await this.captures(this.windows.flatMap((w) => (w.top.minimized ? [] : this.layers(w).map((p) => p.s))));
      out = new Uint8ClampedArray(this.width * this.height * 4);
      const px = new Uint32Array(out.buffer);
      px.fill(new Uint32Array(new Uint8Array(BACKGROUND).buffer)[0]);
      // A web window or a file window is a block of one colour: what it shows is the page's (docs/desktop.md).
      const placeholder = new Uint32Array(new Uint8Array(WEB_PLACEHOLDER).buffer)[0];
      // Drawing may drop a client whose buffer is gone (pixels()), and its windows with it.
      for (const w of [...this.stack]) {
        if (this.hidden(w)) continue;
        const o = this.origin(w);
        if (isPage(w)) {
          const g = this.geometry(w);
          const x0 = Math.max(0, toPixels(o.x, k));
          const y0 = Math.max(0, toPixels(o.y, k));
          const x1 = Math.min(this.width, toPixels(o.x + g.width, k));
          for (let y = y0; y < Math.min(this.height, toPixels(o.y + g.height, k)); y++) if (x1 > x0) px.fill(placeholder, y * this.width + x0, y * this.width + x1);
          continue;
        }
        for (const p of this.layers(w)) this.draw(out, this.width, this.height, p.s, toPixels(o.x + p.x, k), toPixels(o.y + p.y, k), got);
      }
      windows = this.windowList();
      area = { x: 0, y: 0, width: this.width, height: this.height };
      if (region !== undefined) {
        const r = region as Partial<Capture['area']> | null;
        const ok = (v: unknown): v is number => Number.isSafeInteger(v);
        if (!r || typeof r !== 'object' || !ok(r.x) || !ok(r.y) || !ok(r.width) || !ok(r.height)) throw new DisplayError(EINVAL, 'capture: region is not { x, y, width, height } in whole pixels');
        const x0 = Math.max(0, r.x);
        const y0 = Math.max(0, r.y);
        const x1 = Math.min(this.width, r.x + r.width);
        const y1 = Math.min(this.height, r.y + r.height);
        if (x1 <= x0 || y1 <= y0) throw new DisplayError(EINVAL, `capture: region ${r.width}x${r.height} at ${r.x},${r.y} is not on the ${this.width}x${this.height} output`);
        area = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      }
    }
    const pngMod = await this.host.loadPng();
    if (window === undefined && region !== undefined) out = pngMod.crop(out, this.width, area.x, area.y, area.width, area.height);
    const output = { width: this.width, height: this.height, scale: this.scale };
    const [width, height] = fitWithin(area.width, area.height, maxSide, maxPixels);
    if (width !== area.width || height !== area.height) out = pngMod.shrink(out, area.width, area.height, width, height);
    if (window !== undefined) pngMod.unpremultiply(out);
    return { png: await pngMod.encodePng(width, height, new Uint8Array(out.buffer, out.byteOffset, out.byteLength)), width, height, area, output, windows };
  }

  /**
   * The pictures of the surfaces among `surfaces` that GPU workers draw: their last presented frame of this buffer's
   * size (or the next one if none was presented at this size yet), asked of their workers at once. A surface that never
   * presents a frame of this size within CAPTURE_MS is left out of the picture.
   */
  private async captures(surfaces: Surface[]): Promise<Map<Surface, Pixels>> {
    const got = new Map<Surface, Pixels>();
    await Promise.all(
      surfaces.map(async (s) => {
        const b = s.buffer;
        if (!b?.gpu) return;
        const r = await b.gpu.link.capture(b.gpu.key, CAPTURE_MS, { width: b.width, height: b.height });
        if (!r || r.width !== b.width || r.height !== b.height) {
          this.log_(`display: process ${s.client.pid} showed no frame of a surface it draws with EGL within ${CAPTURE_MS} ms: the picture leaves it out`);
          return;
        }
        // RGBA as GL has it (premultiplied) to the B G R A of a wl_shm buffer.
        const px = r.rgba;
        for (let i = 0; i < px.length; i += 4) [px[i], px[i + 2]] = [px[i + 2], px[i]];
        got.set(s, { bytes: px, width: r.width, height: r.height, stride: r.width * 4, format: ARGB8888 });
      }),
    );
    return got;
  }

  /**
   * Draws `s` over `out` (premultiplied RGBA, `width` × `height`) with its top left at (x0, y0), in pixels: the part of
   * its content it shows, one for one where its client drew at the scale (span()), else scaled to its size; a GPU
   * worker's surface as `got` has it.
   */
  private draw(out: Uint8ClampedArray, width: number, height: number, s: Surface, x0: number, y0: number, got: Map<Surface, Pixels>): void {
    const p = got.get(s) ?? (s.buffer ? this.pixels(s.buffer) : s.kept);
    if (!p) return;
    const k = this.scale;
    const c = s.crop;
    const w = span(s.width, c.width, k);
    const h = span(s.height, c.height, k);
    const rx = c.width / w;
    const ry = c.height / h;
    const right = Math.min(width, x0 + w);
    const bottom = Math.min(height, y0 + h);
    const src = p.bytes;
    const opaque = p.format === XRGB8888;
    for (let y = Math.max(0, y0); y < bottom; y++) {
      const row = Math.floor(c.y + (y - y0) * ry) * p.stride;
      let d = (y * width + Math.max(0, x0)) * 4;
      for (let x = Math.max(0, x0); x < right; x++, d += 4) {
        const i = row + Math.floor(c.x + (x - x0) * rx) * 4;
        const a = opaque ? 255 : src[i + 3];
        if (a === 255) {
          out[d] = src[i + 2];
          out[d + 1] = src[i + 1];
          out[d + 2] = src[i];
          out[d + 3] = 255;
        } else if (a !== 0) {
          const keep = (255 - a) / 255;
          out[d] = src[i + 2] + out[d] * keep;
          out[d + 1] = src[i + 1] + out[d + 1] * keep;
          out[d + 2] = src[i] + out[d + 2] * keep;
          out[d + 3] = a + out[d + 3] * keep;
        }
      }
    }
  }
}
