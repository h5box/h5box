// The display: a Wayland compositor with no screen (docs/display.md). Clients in the box connect to a socket in
// $XDG_RUNTIME_DIR, make windows (xdg_toplevel) out of surfaces whose buffers they share (wl_shm), and commit
// frames; the embedder lists the windows, takes pictures of the output or of one window, and sends pointer and
// keyboard input, which goes the way a page's input will go (docs/gui.md, 一期的分步).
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

import { Client, type ClientHost, type Resource } from './client.ts';
import type { DisplayHost, FileHandle } from './host.ts';
import { keymapText, Modifiers } from './keymap.ts';
import { BUTTON_CODES, KEY_CODES } from './keys.ts';
import { encodePng } from './png.ts';
import { ERR, GLOBALS } from './protocol.ts';
import { ARGB8888, XRGB8888, type FromPage, type FromPainter, type ScreenInit, type ScreenWindow, type ToPainter } from './screen.ts';
import { INTERFACES, ProtocolError } from './wire.ts';

export interface DisplayOptions {
  /** The output's size in pixels: 1280 × 800 by default. */
  width?: number;
  height?: number;
  /** Pixels per unit of the clients' coordinates (wl_output.scale): 1 by default. */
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
}

/** Input, in output pixels; a button or key is pressed (`pressed: true`) and released (`pressed: false`). */
export type InputEvent =
  | { type: 'pointer'; x: number; y: number }
  | { type: 'button'; button?: 'left' | 'right' | 'middle' | 'side' | 'extra' | number; pressed: boolean }
  /** Wheel steps, down and right positive. */
  | { type: 'scroll'; dx?: number; dy?: number }
  /** A KeyboardEvent.code ("KeyA", "Enter") or a Linux key code. */
  | { type: 'key'; key: string | number; pressed: boolean };

/** A failure of the embedder's call, with its errno. */
export class DisplayError extends Error {
  readonly errno: number;
  constructor(errno: number, message: string) {
    super(message);
    this.errno = errno;
  }
}
const ENOENT = 2;
const EBUSY = 16;
const EINVAL = 22;

const RUNTIME_DIR = '/run/user/0';
const SOCKET = 'wayland-0';
const MAX_CLIENTS = 64;
/** The largest shared-memory pool, buffer side and output side. */
const MAX_POOL = 256 << 20;
const MAX_SIDE = 8192;
/** wl_seat capabilities: pointer and keyboard. */
const CAPABILITIES = 3;
/** wl_output.mode flags: current and preferred. */
const MODE_FLAGS = 3;
/** xdg_toplevel's activated state. */
const ACTIVATED = 4;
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
  pool: Pool;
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

/** Pixels to draw: rows of `stride` bytes, B G R A (A unused for XRGB8888), premultiplied. */
interface Pixels {
  bytes: Uint8Array;
  width: number;
  height: number;
  stride: number;
  format: number;
}

class Surface {
  readonly res: Resource;
  /** undefined: not changed since the last commit. */
  pendingBuffer: Buffer | null | undefined = undefined;
  pendingScale: number | undefined = undefined;
  /** Damage was asked for since the last commit: the buffer has new content. */
  damaged = false;
  pendingFrames: Resource[] = [];
  buffer: Buffer | null = null;
  /** The last frame of a buffer destroyed while it was shown. */
  kept: Pixels | null = null;
  scale = 1;
  role: 'xdg' | 'cursor' | null = null;
  xdg: XdgSurface | null = null;

  constructor(res: Resource) {
    this.res = res;
  }

  get client(): Client {
    return this.res.client;
  }
  /** Size in units (buffer pixels over the buffer scale). */
  get width(): number {
    const p = this.buffer ?? this.kept;
    return p ? Math.floor(p.width / this.scale) : 0;
  }
  get height(): number {
    const p = this.buffer ?? this.kept;
    return p ? Math.floor(p.height / this.scale) : 0;
  }
}

class XdgSurface {
  readonly res: Resource;
  readonly surface: Surface;
  toplevel: Toplevel | null = null;
  /** The first commit (that asks for the first configure) was made. */
  started = false;
  /** A configure was acknowledged: buffers may be attached. */
  configured = false;
  /** Serials of configures sent and not acknowledged. */
  sent: number[] = [];
  geometry: { x: number; y: number; width: number; height: number } | null = null;
  pendingGeometry: XdgSurface['geometry'] | undefined = undefined;

  constructor(res: Resource, surface: Surface) {
    this.res = res;
    this.surface = surface;
  }
}

class Toplevel {
  readonly res: Resource;
  readonly xdg: XdgSurface;
  title = '';
  appId = '';
  window: Window | null = null;

  constructor(res: Resource, xdg: XdgSurface) {
    this.res = res;
    this.xdg = xdg;
  }
}

interface Window {
  id: number;
  top: Toplevel;
  /** Where the window's geometry starts on the output, in units. */
  x: number;
  y: number;
  /** On a page: the serial of the draw of it the painter has not finished (0: none), and whether it shows something else since. */
  drawing: number;
  stale: boolean;
}

/** What one client has bound of the seat and the output. */
interface Seat {
  pointers: Set<Resource>;
  keyboards: Set<Resource>;
  outputs: Set<Resource>;
}

/** The page the display is attached to (screen.ts). */
interface Screen {
  page: MessagePort;
  painter: MessagePort;
  visible: boolean;
  /** A tick was asked of the painter and has not come. */
  ticking: boolean;
  /** The layout last sent, as JSON. */
  layout: string;
  /** Draws the painter has not said it is done with, by serial: their window and buffer, what lets the client's memory go, the message. */
  drawing: Map<number, { window: Window; buffer: Buffer | null; done: () => void; message: ToPainter }>;
  /** The painter could not read a draw (FromPainter's unreadable): draws go as copies, not views of the clients' memory. */
  copies: boolean;
}

const now32 = (): number => Math.floor(performance.now()) >>> 0;

function positive(name: string, v: unknown, fallback: number, max: number, integer = true): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !(v > 0) || v > max || (integer && !Number.isInteger(v))) throw new DisplayError(EINVAL, `${name}: not ${integer ? 'an integer' : 'a number'} from 1 to ${max}: ${String(v)}`);
  return v;
}

/** The options with their defaults; EINVAL for one out of range. */
function settings(o: DisplayOptions): Required<DisplayOptions> {
  if (typeof o !== 'object' || o === null) throw new DisplayError(EINVAL, 'the options are not an object');
  return {
    width: positive('width', o.width, 1280, MAX_SIDE),
    height: positive('height', o.height, 800, MAX_SIDE),
    scale: positive('scale', o.scale, 1, 4),
    frameRate: positive('frameRate', o.frameRate, 10, 240, false),
  };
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
  private readonly xdgs = new WeakMap<Resource, XdgSurface>();
  /** Mapped windows, bottom to top. */
  private readonly windows: Window[] = [];
  private nextWindow = 1;
  private placed = 0;
  private serial = 0;
  private focus: Window | null = null;
  /** Where the pointer is, in units, and the surface under it. */
  private pointerX = 0;
  private pointerY = 0;
  private pointerOn: Surface | null = null;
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

  constructor(host: DisplayHost, options: DisplayOptions = {}, log: (message: string) => void = () => {}) {
    this.host = host;
    this.log_ = log;
    ({ width: this.width, height: this.height, scale: this.scale, frameRate: this.frameRate } = settings(options));
    this.headless = { width: this.width, height: this.height, scale: this.scale };
  }

  /** Starts listening; clients may connect from now on. */
  start(): DisplayInfo {
    this.host.listen(`${RUNTIME_DIR}/${SOCKET}`);
    const keymap = new TextEncoder().encode(`${keymapText()}\0`);
    this.keymap = this.host.createFile(keymap);
    this.keymapSize = keymap.byteLength;
    void this.acceptLoop();
    return this.info();
  }

  info(): DisplayInfo {
    return {
      width: this.width,
      height: this.height,
      scale: this.scale,
      frameRate: this.frameRate,
      socket: `${RUNTIME_DIR}/${SOCKET}`,
      env: { XDG_RUNTIME_DIR: RUNTIME_DIR, WAYLAND_DISPLAY: SOCKET },
    };
  }

  /** Whether `options` ask for this display as it is (enable() again). */
  matches(options: DisplayOptions): boolean {
    const o = settings(options);
    const h = this.headless;
    return o.width === h.width && o.height === h.height && o.scale === h.scale && o.frameRate === this.frameRate;
  }

  private async acceptLoop(): Promise<void> {
    for (;;) {
      const conn = await this.host.accept();
      if (this.clients.size >= MAX_CLIENTS) {
        this.log_(`display: more than ${MAX_CLIENTS} clients: the connection of process ${conn.pid} is closed`);
        conn.close();
        continue;
      }
      const client = new Client(conn, this);
      this.clients.add(client);
      this.seats.set(client, { pointers: new Set(), keyboards: new Set(), outputs: new Set() });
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
  }

  log(message: string): void {
    this.log_(message);
  }

  // --- globals -----------------------------------------------------------------

  private registry(reg: Resource): void {
    GLOBALS.forEach(([name, version], i) => reg.post('global', i + 1, name, version));
    reg.impl.bind = (name: number, iface: string, version: number, id: number) => {
      const g = GLOBALS[name - 1];
      if (!g || g[0] !== iface || version < 1 || version > g[1]) reg.fail(ERR.display.invalidObject, `invalid global ${iface} (${name}) at version ${version}`);
      this.bind(reg.client.create(id, INTERFACES.get(iface)!, version));
    };
  }

  private bind(res: Resource): void {
    const seat = this.seats.get(res.client)!;
    switch (res.iface.name) {
      case 'wl_compositor':
        res.impl = {
          create_surface: (s: Resource) => this.newSurface(s),
          create_region: (r: Resource) => (r.impl.destroy = () => r.destroy()),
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
      case 'xdg_wm_base':
        res.impl = {
          destroy: () => res.destroy(),
          create_positioner: () => {
            throw new ProtocolError(1, ERR.display.implementation, 'popups are not supported (xdg_positioner)');
          },
          get_xdg_surface: (x: Resource, s: Resource) => this.newXdgSurface(res, x, this.surfaces.get(s)!),
        };
        break;
    }
  }

  /** What a wl_output is told of the output: when bound, and again when it changes (setOutput). */
  private postOutput(res: Resource): void {
    const model = this.screen ? 'page' : 'headless';
    const rate = this.screen ? PAGE_RATE : this.frameRate;
    res.post('geometry', 0, 0, Math.round((this.width * 25.4) / 96), Math.round((this.height * 25.4) / 96), 0, 'h5box', model, 0);
    res.post('mode', MODE_FLAGS, this.width, this.height, Math.round(rate * 1000));
    res.post('scale', this.scale);
    res.post('done');
  }

  /** The output is `width` × `height` pixels at `scale` from now on: every wl_output hears of it (if it changed, or `always`). */
  private setOutput(width: number, height: number, scale: number, always = false): void {
    if (!always && width === this.width && height === this.height && scale === this.scale) return;
    this.width = width;
    this.height = height;
    this.scale = scale;
    for (const seat of this.seats.values()) for (const out of seat.outputs) this.postOutput(out);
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
        const buffer: Buffer = { res: b, pool, offset, width, height, stride, format, shownOn: new Set(), lent: 0, releaseDue: false };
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

  /** A buffer's pixels where the client keeps them (copied with `copy`); null, and the client dropped, if it has none there. */
  private pixels(b: Buffer, copy = false): Pixels | null {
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
      attach: (b: Resource | null) => (s.pendingBuffer = b ? this.buffers.get(b)! : null),
      damage: () => (s.damaged = true),
      damage_buffer: () => (s.damaged = true),
      frame: (cb: Resource) => s.pendingFrames.push(cb),
      commit: () => this.commit(s),
      set_buffer_transform: (t: number) => {
        if (t < 0 || t > 7) res.fail(ERR.surface.invalidTransform, `invalid transform ${t}`);
      },
      set_buffer_scale: (n: number) => {
        if (n < 1) res.fail(ERR.surface.invalidScale, `invalid scale ${n}`);
        s.pendingScale = n;
      },
    };
    res.onDestroy = () => {
      if (s.xdg?.toplevel) this.unmap(s.xdg.toplevel);
      this.show(s, null);
      if (this.pointerOn === s) this.pointerOn = null;
      if (this.grab === s) this.grab = null;
    };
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

  private commit(s: Surface): void {
    const fresh = s.pendingBuffer !== undefined || s.damaged;
    s.damaged = false;
    if (s.pendingScale !== undefined) s.scale = s.pendingScale;
    if (s.pendingBuffer !== undefined) {
      const x = s.xdg;
      if (s.pendingBuffer && x && !x.configured) x.res.fail(ERR.xdgSurface.unconfiguredBuffer, 'a buffer was attached before the first configure was acknowledged');
      this.show(s, s.pendingBuffer);
    }
    s.pendingBuffer = undefined;
    s.pendingScale = undefined;
    this.commitRole(s);
    // On a page: the window's place and size, then its new content, then (at the page's next frame) its callbacks.
    const w = s.xdg?.toplevel?.window;
    if (w && this.screen) {
      this.sendLayout();
      if (fresh) this.paint(w);
    }
    if (s.pendingFrames.length) {
      this.frames.push(...s.pendingFrames);
      s.pendingFrames = [];
      this.scheduleFrames();
    }
  }

  /** What a commit does to an xdg_surface's state: its geometry, the first configure, mapping and unmapping. */
  private commitRole(s: Surface): void {
    const x = s.xdg;
    if (!x) return;
    if (x.pendingGeometry !== undefined) x.geometry = x.pendingGeometry;
    x.pendingGeometry = undefined;
    const t = x.toplevel;
    if (!t) {
      if (s.buffer) x.res.fail(ERR.xdgSurface.notConstructed, 'the xdg_surface has no role');
      return;
    }
    if (!x.started) {
      x.started = true;
      this.configure(t);
    } else if (s.buffer && !t.window) this.map(t);
    else if (!s.buffer && t.window) {
      // Unmapped: the client starts over with a first commit.
      this.unmap(t);
      x.started = x.configured = false;
    } else if (t.window) this.updatePointer();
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
    if (s.buffer || s.pendingBuffer) wm.fail(ERR.wmBase.invalidSurfaceState, 'the surface already has a buffer');
    const x = new XdgSurface(res, s);
    s.role = 'xdg';
    s.xdg = x;
    this.xdgs.set(res, x);
    res.impl = {
      destroy: () => res.destroy(),
      get_toplevel: (t: Resource) => this.newToplevel(x, t),
      get_popup: () => {
        throw new ProtocolError(1, ERR.display.implementation, 'popups are not supported (xdg_popup)');
      },
      set_window_geometry: (gx: number, gy: number, width: number, height: number) => {
        if (width > 0 && height > 0) x.pendingGeometry = { x: gx, y: gy, width, height };
      },
      ack_configure: (serial: number) => {
        const i = x.sent.indexOf(serial);
        if (i < 0) return;
        x.sent.splice(0, i + 1);
        x.configured = true;
      },
    };
    res.onDestroy = () => {
      if (x.toplevel) this.unmap(x.toplevel);
      s.xdg = null;
    };
  }

  private newToplevel(x: XdgSurface, res: Resource): void {
    if (x.toplevel) x.res.fail(ERR.xdgSurface.alreadyConstructed, 'the xdg_surface has a role already');
    const t = new Toplevel(res, x);
    x.toplevel = t;
    res.impl = {
      destroy: () => res.destroy(),
      set_title: (title: string) => (t.title = title),
      set_app_id: (appId: string) => (t.appId = appId),
    };
    res.onDestroy = () => {
      this.unmap(t);
      if (x.toplevel === t) x.toplevel = null;
    };
  }

  /** xdg_toplevel.configure (the client picks its size; activated if it has the keyboard) and xdg_surface.configure. */
  private configure(t: Toplevel): void {
    const serial = ++this.serial;
    const states = this.focus?.top === t ? new Uint8Array(new Uint32Array([ACTIVATED]).buffer) : new Uint8Array(0);
    t.res.post('configure', 0, 0, states);
    t.xdg.res.post('configure', serial);
    t.xdg.sent.push(serial);
  }

  private map(t: Toplevel): void {
    const step = 32 * (this.placed++ % 8);
    const w: Window = { id: this.nextWindow++, top: t, x: step, y: step, drawing: 0, stale: false };
    t.window = w;
    this.windows.push(w);
    const s = t.xdg.surface;
    for (const out of this.seats.get(s.client)?.outputs ?? []) s.res.post('enter', out.id);
    this.setFocus(w);
    this.updatePointer();
    this.sendLayout();
  }

  private unmap(t: Toplevel): void {
    const w = t.window;
    if (!w) return;
    t.window = null;
    this.windows.splice(this.windows.indexOf(w), 1);
    if (this.focus === w) this.setFocus(this.windows[this.windows.length - 1] ?? null);
    this.updatePointer();
    this.sendLayout();
  }

  /** Where a window's surface starts on the output, in units. */
  private origin(w: Window): { x: number; y: number } {
    const g = w.top.xdg.geometry;
    return { x: w.x - (g?.x ?? 0), y: w.y - (g?.y ?? 0) };
  }

  private geometry(w: Window): { x: number; y: number; width: number; height: number } {
    const s = w.top.xdg.surface;
    return w.top.xdg.geometry ?? { x: 0, y: 0, width: s.width, height: s.height };
  }

  // --- the seat ------------------------------------------------------------------------

  private newPointer(seat: Seat, p: Resource): void {
    seat.pointers.add(p);
    p.onDestroy = () => seat.pointers.delete(p);
    p.impl = {
      set_cursor: (_serial: number, surface: Resource | null) => {
        const s = surface && this.surfaces.get(surface)!;
        if (!s) return;
        if (s.role && s.role !== 'cursor') p.fail(ERR.pointer.role, 'the surface has another role');
        s.role = 'cursor';
      },
      release: () => p.destroy(),
    };
    const on = this.pointerOn;
    if (on && on.client === p.client) {
      const at = this.local(on);
      p.post('enter', ++this.serial, on.res.id, at.x, at.y);
      p.post('frame');
    }
  }

  private newKeyboard(seat: Seat, k: Resource): void {
    seat.keyboards.add(k);
    k.onDestroy = () => seat.keyboards.delete(k);
    k.impl.release = () => k.destroy();
    k.post('keymap', XKB_V1, this.keymap, this.keymapSize);
    k.post('repeat_info', REPEAT_RATE, REPEAT_DELAY);
    const f = this.focus?.top.xdg.surface;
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

  /** Gives `w` the keyboard; its toplevel and the one that had it are configured again (activated or not). */
  private setFocus(w: Window | null): void {
    const old = this.focus;
    if (old === w) return;
    this.focus = w;
    if (old) {
      const s = old.top.xdg.surface;
      if (!s.res.destroyed) for (const k of this.seats.get(s.client)?.keyboards ?? []) k.post('leave', ++this.serial, s.res.id);
      if (old.top.window) this.configure(old.top);
    }
    if (w) {
      const s = w.top.xdg.surface;
      for (const k of this.seats.get(s.client)?.keyboards ?? []) this.enterKeyboard(k, s);
      this.configure(w.top);
    }
  }

  /** The pointer's position on surface `s`, in its units. */
  private local(s: Surface): { x: number; y: number } {
    const w = s.xdg?.toplevel?.window;
    const o = w ? this.origin(w) : { x: 0, y: 0 };
    return { x: this.pointerX - o.x, y: this.pointerY - o.y };
  }

  /** The topmost window's surface under the pointer; while buttons are down, the one they went down on, if it is still a window. */
  private surfaceAtPointer(): Surface | null {
    if (this.grab?.xdg?.toplevel?.window) return this.grab;
    for (let i = this.windows.length - 1; i >= 0; i--) {
      const w = this.windows[i];
      const s = w.top.xdg.surface;
      const o = this.origin(w);
      if (this.pointerX >= o.x && this.pointerY >= o.y && this.pointerX < o.x + s.width && this.pointerY < o.y + s.height) return s;
    }
    return null;
  }

  /** Sends enter and leave if the surface under the pointer changed; whether it did. */
  private updatePointer(): boolean {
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
    if (s) {
      const at = this.local(s);
      for (const p of this.seats.get(s.client)?.pointers ?? []) {
        p.post('enter', ++this.serial, s.res.id, at.x, at.y);
        p.post('frame');
      }
    }
    return true;
  }

  private pointers(): Set<Resource> {
    return (this.pointerOn && this.seats.get(this.pointerOn.client)?.pointers) || new Set();
  }

  // --- the page --------------------------------------------------------------------------

  /** Shows the windows on a page from now on (screen.ts); EBUSY if on one already, EINVAL for an output out of range. */
  attach(init: ScreenInit): DisplayInfo {
    if (this.screen) throw new DisplayError(EBUSY, 'the display is attached to a page already');
    const { width, height, scale } = settings({ width: init.width, height: init.height, scale: init.scale });
    const screen: Screen = { page: init.page, painter: init.painter, visible: init.visible, ticking: false, layout: '', drawing: new Map(), copies: false };
    this.screen = screen;
    screen.page.onmessage = (ev: MessageEvent<FromPage>) => this.screen === screen && this.fromPage(screen, ev.data);
    screen.painter.onmessage = (ev: MessageEvent<FromPainter>) => this.screen === screen && this.fromPainter(screen, ev.data);
    this.setOutput(width, height, scale, true);
    this.sendLayout();
    for (const w of this.windows) this.paint(w);
    this.reschedule();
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
      d.window.drawing = 0;
      d.window.stale = false;
    }
    screen.page.close();
    screen.painter.close();
    const h = this.headless;
    this.setOutput(h.width, h.height, h.scale, true);
    this.reschedule();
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
      if (m.type === 'input') this.input(m.events);
      else if (m.type === 'output') {
        const { width, height, scale } = settings({ width: m.width, height: m.height, scale: m.scale });
        this.setOutput(width, height, scale);
      } else if (m.type === 'visible' && screen.visible !== m.visible) {
        screen.visible = m.visible;
        this.reschedule();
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
    // What the window shows by now, if that is something else, is drawn next.
    const w = d.window;
    w.drawing = 0;
    if (w.stale && w.top.window === w) {
      w.stale = false;
      this.paint(w);
    }
  }

  /** The painter is done with a draw of `b`: released if the surface showed another meanwhile. */
  private lentBack(b: Buffer | null): void {
    if (!b || --b.lent > 0 || !b.releaseDue) return;
    b.releaseDue = false;
    b.res.post('release');
  }

  /** The windows' places, to the page, if they changed. */
  private sendLayout(): void {
    const screen = this.screen;
    if (!screen) return;
    const windows: ScreenWindow[] = this.windows.map((w) => {
      const o = this.origin(w);
      const s = w.top.xdg.surface;
      return { id: w.id, x: o.x, y: o.y, width: s.width, height: s.height };
    });
    const layout = JSON.stringify(windows);
    if (layout === screen.layout) return;
    screen.layout = layout;
    screen.page.postMessage({ type: 'layout', windows });
  }

  /** The window's content, to the painter: a view of the client's memory, which stays out of reuse until it is drawn. */
  private paint(w: Window): void {
    const screen = this.screen!;
    // One draw of a window at a time, however fast its client commits: the painter always has the latest to do next,
    // and never a queue of them.
    if (w.drawing) {
      w.stale = true;
      return;
    }
    const s = w.top.xdg.surface;
    const b = s.buffer;
    let lent: { bytes: Uint8Array; done(): void } | null;
    let p: Omit<Pixels, 'bytes'>;
    if (b) {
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
    const message: ToPainter = { type: 'draw', window: w.id, serial, pixels: lent.bytes, width, height, stride, format, committed: performance.timeOrigin + performance.now() };
    w.drawing = serial;
    screen.drawing.set(serial, { window: w, buffer: b, done: lent.done, message });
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
    return this.windows.map((w) => {
      const g = this.geometry(w);
      return {
        id: w.id,
        title: w.top.title,
        appId: w.top.appId,
        x: w.x * k,
        y: w.y * k,
        width: g.width * k,
        height: g.height * k,
        focused: this.focus === w,
        pid: w.top.res.client.pid,
      };
    });
  }

  private window(id: unknown): Window {
    const w = this.windows.find((x) => x.id === id);
    if (!w) throw new DisplayError(ENOENT, `no window ${String(id)}`);
    return w;
  }

  /** Asks the window's client to close it (xdg_toplevel.close). */
  close(id: number): void {
    this.window(id).top.res.post('close');
  }

  /** Feeds input, in order, as a page's would come. */
  input(events: InputEvent[]): void {
    if (!Array.isArray(events)) throw new DisplayError(EINVAL, 'input: not a list of events');
    const checked = events.map((e) => this.check(e));
    for (const e of checked) e();
  }

  /** What one event does, once all are known to be good. */
  private check(e: InputEvent): () => void {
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
        return () => {
          this.pointerX = x;
          this.pointerY = y;
          if (this.updatePointer() || !this.pointerOn) return;
          const at = this.local(this.pointerOn);
          for (const p of this.pointers()) {
            p.post('motion', time(), at.x, at.y);
            p.post('frame');
          }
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
          const s = this.pointerOn;
          if (s) {
            for (const p of this.pointers()) {
              p.post('button', ++this.serial, time(), code, state);
              p.post('frame');
            }
            const w = s.xdg?.toplevel?.window;
            if (state && w) this.setFocus(w);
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
          const s = this.focus?.top.xdg.surface;
          if (!s) return;
          for (const k of this.seats.get(s.client)?.keyboards ?? []) {
            k.post('key', ++this.serial, time(), code, state);
            if (changed) this.postModifiers(k);
          }
        };
      }
      default:
        throw new DisplayError(EINVAL, `input: unknown event type ${String((e as { type?: unknown })?.type)}`);
    }
  }

  /** A PNG of the output, or of one window (its geometry, with its own transparency). */
  async screenshot(options: { window?: number } = {}): Promise<Uint8Array> {
    const k = this.scale;
    if (options.window !== undefined) {
      const w = this.window(options.window);
      const g = this.geometry(w);
      const width = g.width * k;
      const height = g.height * k;
      if (width === 0 || height === 0) throw new DisplayError(EBUSY, `window ${w.id} has nothing to show yet`);
      const out = new Uint8ClampedArray(width * height * 4);
      this.draw(out, width, height, w.top.xdg.surface, -g.x * k, -g.y * k);
      unpremultiply(out);
      return encodePng(width, height, new Uint8Array(out.buffer));
    }
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    const px = new Uint32Array(out.buffer);
    px.fill(new Uint32Array(new Uint8Array(BACKGROUND).buffer)[0]);
    // Drawing may drop a client whose buffer is gone (pixels()), and its windows with it.
    for (const w of [...this.windows]) {
      const o = this.origin(w);
      this.draw(out, this.width, this.height, w.top.xdg.surface, o.x * k, o.y * k);
    }
    return encodePng(this.width, this.height, new Uint8Array(out.buffer));
  }

  /** Draws `s` over `out` (premultiplied RGBA, `width` × `height`) with its top left at (x0, y0), in pixels. */
  private draw(out: Uint8ClampedArray, width: number, height: number, s: Surface, x0: number, y0: number): void {
    const p = s.buffer ? this.pixels(s.buffer) : s.kept;
    if (!p) return;
    const k = this.scale;
    const ratio = s.scale / k;
    const right = Math.min(width, x0 + s.width * k);
    const bottom = Math.min(height, y0 + s.height * k);
    const src = p.bytes;
    const opaque = p.format === XRGB8888;
    for (let y = Math.max(0, y0); y < bottom; y++) {
      const row = Math.floor((y - y0) * ratio) * p.stride;
      let d = (y * width + Math.max(0, x0)) * 4;
      for (let x = Math.max(0, x0); x < right; x++, d += 4) {
        const i = row + Math.floor((x - x0) * ratio) * 4;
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

/** Premultiplied alpha to straight (what PNG holds). */
function unpremultiply(px: Uint8ClampedArray): void {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 0 || a === 255) continue;
    px[i] = (px[i] * 255) / a;
    px[i + 1] = (px[i + 1] * 255) / a;
    px[i + 2] = (px[i + 2] * 255) / a;
  }
}
