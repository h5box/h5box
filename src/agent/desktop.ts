// The desktop tools (docs/agent.md 桌面工具): the box's display (box.display) for a model, as three tools: look
// (the windows, a screenshot of the screen or of one window, waiting for a window, the clipboard's text), input (the
// pointer and keys, in order) and manage (start a graphical program, a window's operations, the clipboard's text).
//
// A position the model gives or is given is a pixel of a picture as it sees it: of the screen (the list of windows is
// in the same pixels, screenshot or not), or of one window (`window`); here it becomes output pixels, bound to the
// output as the model last saw it: once that changed (a page's container, devicePixelRatio, attached or not), the
// display refuses (ESTALE) and the model is told to look again. Its input is an agent's (source 'agent'): the
// user's comes first (docs/display.md 输入的来源与仲裁), and a refusal says what to do. Pictures are scaled to at most
// DESKTOP_MAX_SIDE pixels a side and DESKTOP_MAX_PIXELS pixels, which the models' APIs take as they are.

import type { AppInfo } from '../display/apps.ts';
import type { Capture, DisplayInfo, InputEvent, InputOptions, Operator, WindowChange, WindowInfo } from '../display/index.ts';
import { KEY_CODES, keyFor } from '../display/keys.ts';
import { fitWithin } from '../display/pixels.ts';
import { isH5BoxError } from '../api/link.ts';
import type { H5Box } from '../api/h5box.ts';
import { toolImage, type ImageLimits, type Resizer, type ToolImage } from './image.ts';
import { clip, ToolError } from './text.ts';
import type { JobOps, ToolOutput } from './toolkit.ts';

/** A picture's longer side at most, and its pixels: Claude's standard tier takes such images as they are (1568 px, 1568 patches of 28), OpenAI's `original` too. */
export const DESKTOP_MAX_SIDE = 1568;
export const DESKTOP_MAX_PIXELS = 1_150_000;
/** How long after input the windows are watched for what it changed. */
const SETTLE_MS = 300;
/** How long `run` waits for a window by default, and a wait at most. */
const RUN_MS = 10000;
const WAIT_MAX_MS = 60000;
/** A pause among input actions at most, and a drag's steps between its ends. */
const PAUSE_MAX_MS = 10000;
const DRAG_STEPS = 4;
const DRAG_STEP_MS = 15;
/** An app id written as it is: reverse-DNS names and the like. Anything else is quoted, as titles are. */
const PLAIN_ID = /^[\w.-]+$/;

export interface DesktopOptions {
  /** Pixels of a screenshot's longer side, at most. Default DESKTOP_MAX_SIDE. */
  maxSide?: number;
  /** Pixels of a screenshot, at most. Default DESKTOP_MAX_PIXELS. */
  maxPixels?: number;
}

export type Rect = { x: number; y: number; width: number; height: number };

/** A picture for the model: the image given, and what it shows (capture()). */
export interface DesktopCapture {
  image: ToolImage;
  area: Rect;
  output: Capture['output'];
  windows: WindowInfo[];
}

/** Which windows a wait is about: by id, a part of the title (any case), the app id; `except`: windows that do not count. */
export interface WindowMatch {
  id?: number;
  title?: string;
  appId?: string;
  except?: number[];
}

export type WaitUntil = 'appears' | 'closes' | 'changes';

/** What the tools use of the box's display: box.display here (boxDisplay), or a page's across a connection (RemoteDisplay). */
export interface DisplayOps {
  info(): Promise<DisplayInfo>;
  windows(): Promise<WindowInfo[]>;
  capture(options: { window?: number; region?: Rect; maxSide: number; maxPixels: number; maxBytes: number }): Promise<DesktopCapture>;
  input(events: InputEvent[], options: InputOptions): Promise<void>;
  update(id: number, change: WindowChange, options: InputOptions): Promise<void>;
  close(id: number, options: InputOptions): Promise<void>;
  operator(): Promise<Operator>;
  readClipboard(): Promise<string | null>;
  writeClipboard(text: string): Promise<void>;
  /** The box's programs (box.display.apps(), docs/desktop.md), and starting one by its id: its process's number. */
  apps(): Promise<AppInfo[]>;
  launch(id: string): Promise<number>;
  /** Waits until windows matching `match` appear, are all closed, or change (the list, if `match` names none): at most `timeoutMs`. */
  wait(until: WaitUntil, match: WindowMatch, timeoutMs: number, signal?: AbortSignal): Promise<{ met: boolean; windows: WindowInfo[]; ms: number }>;
}

/** Whether `w` is one `m` names. */
function matching(w: WindowInfo, m: WindowMatch): boolean {
  return (m.id === undefined || w.id === m.id) && (m.title === undefined || w.title.toLowerCase().includes(m.title.toLowerCase())) && (m.appId === undefined || w.appId === m.appId) && !m.except?.includes(w.id);
}

function waitMet(until: WaitUntil, m: WindowMatch, start: WindowInfo[], now: WindowInfo[]): boolean {
  if (until === 'appears') return now.some((w) => matching(w, m));
  if (until === 'closes') return !now.some((w) => matching(w, m));
  const of = (list: WindowInfo[]) => JSON.stringify(list.filter((w) => matching(w, m)));
  return of(start) !== of(now);
}

/** DisplayOps.wait on a display that tells its windows as they change (box.display): subscribed before the first look. */
export async function waitWindows(
  display: { windows(): Promise<WindowInfo[]>; onWindows(listener: (windows: WindowInfo[]) => void): () => void },
  until: WaitUntil,
  match: WindowMatch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ met: boolean; windows: WindowInfo[]; ms: number }> {
  const t0 = performance.now();
  let latest: WindowInfo[] | null = null;
  let wake = (): void => {};
  const stop = display.onWindows((list) => {
    latest = list;
    wake();
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => wake();
  signal?.addEventListener('abort', onAbort);
  try {
    const start = await display.windows();
    let now = latest ?? start;
    const end = t0 + timeoutMs;
    for (;;) {
      const ms = Math.round(performance.now() - t0);
      if (waitMet(until, match, start, now)) return { met: true, windows: now, ms };
      if (signal?.aborted || performance.now() >= end) return { met: false, windows: now, ms };
      await new Promise<void>((resolve) => {
        wake = resolve;
        timer = setTimeout(resolve, end - performance.now());
      });
      clearTimeout(timer);
      now = latest ?? now;
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    stop();
  }
}

/** The box's own display (box.display) for the tools; pictures over the limits are made to fit by `resize` (default: the page's canvas). */
export function boxDisplay(box: H5Box, resize?: Resizer): DisplayOps {
  const d = box.display;
  return {
    info: () => d.info(),
    windows: () => d.windows(),
    async capture({ maxBytes, ...options }) {
      const c = await d.capture(options);
      const image = await toolImage(c.png, { maxSide: options.maxSide, maxBytes, resize, name: 'the screenshot' });
      return { image, area: c.area, output: c.output, windows: c.windows };
    },
    input: (events, options) => d.input(events, options),
    update: (id, change, options) => d.update(id, change, options),
    close: (id, options) => d.close(id, options),
    operator: () => d.operator(),
    readClipboard: () => d.readClipboard(),
    writeClipboard: (text) => d.writeClipboard(text),
    apps: () => d.apps(),
    launch: (id) => d.launch(id),
    wait: (until, match, ms, signal) => waitWindows(d, until, match, ms, signal),
  };
}

// --- keys ---------------------------------------------------------------------------------

/** Names of keys as models write them (xdotool's, OpenAI's, KeyboardEvent.key's), lowercase, to KeyboardEvent.code. */
const KEY_NAMES: Record<string, string> = {
  ctrl: 'ControlLeft', control: 'ControlLeft', ctrl_l: 'ControlLeft', control_l: 'ControlLeft', ctrl_r: 'ControlRight', control_r: 'ControlRight',
  shift: 'ShiftLeft', shift_l: 'ShiftLeft', shift_r: 'ShiftRight', alt: 'AltLeft', alt_l: 'AltLeft', alt_r: 'AltRight', option: 'AltLeft', altgr: 'AltRight',
  super: 'MetaLeft', super_l: 'MetaLeft', super_r: 'MetaRight', meta: 'MetaLeft', meta_l: 'MetaLeft', cmd: 'MetaLeft', command: 'MetaLeft', win: 'MetaLeft', windows: 'MetaLeft',
  enter: 'Enter', return: 'Enter', kp_enter: 'NumpadEnter', tab: 'Tab', space: 'Space', ' ': 'Space', escape: 'Escape', esc: 'Escape',
  backspace: 'Backspace', back_space: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  home: 'Home', end: 'End', pageup: 'PageUp', page_up: 'PageUp', prior: 'PageUp', pagedown: 'PageDown', page_down: 'PageDown', next: 'PageDown',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight',
  menu: 'ContextMenu', contextmenu: 'ContextMenu', capslock: 'CapsLock', caps_lock: 'CapsLock', numlock: 'NumLock', num_lock: 'NumLock', scrolllock: 'ScrollLock', scroll_lock: 'ScrollLock',
  print: 'PrintScreen', printscreen: 'PrintScreen', pause: 'Pause',
  minus: 'Minus', equal: 'Equal', comma: 'Comma', period: 'Period', slash: 'Slash', backslash: 'Backslash', semicolon: 'Semicolon', apostrophe: 'Quote', quote: 'Quote',
  grave: 'Backquote', backquote: 'Backquote', bracketleft: 'BracketLeft', bracketright: 'BracketRight',
};
/** Signs by name ("ctrl+plus"), typed as their characters are. */
const SIGNS: Record<string, string> = { plus: '+', asterisk: '*', underscore: '_', at: '@', exclam: '!', question: '?', colon: ':', less: '<', greater: '>' };
const MODIFIERS = new Set(['ControlLeft', 'ControlRight', 'ShiftLeft', 'ShiftRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight']);

/** A key's code for one name: a KeyboardEvent.code itself, a name, F1..F24, a letter or digit, or a character (with Shift if it needs it). */
function keyCode(name: string): string[] {
  if (Object.hasOwn(KEY_CODES, name)) return [name];
  const low = name.toLowerCase();
  if (Object.hasOwn(KEY_NAMES, low)) return [KEY_NAMES[low]];
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(low) && Object.hasOwn(KEY_CODES, low.toUpperCase())) return [low.toUpperCase()];
  if (/^[a-z]$/.test(low)) return [`Key${low.toUpperCase()}`];
  if (Object.hasOwn(SIGNS, low)) return keyCode(SIGNS[low]);
  if ([...name].length === 1) {
    const k = keyFor(name);
    if (k) return k.shift ? ['ShiftLeft', k.code] : [k.code];
  }
  throw new ToolError(`no key ${JSON.stringify(name)}: use names such as Return, Tab, Escape, BackSpace, Delete, Up, F5, ctrl, shift, alt, super, or a letter, digit or sign`);
}

/** The codes of a key or combination ("ctrl+shift+t", "Return", "+"), modifiers first, each once. */
export function keyCodes(spec: string | string[]): string[] {
  if (typeof spec !== 'string' && !Array.isArray(spec)) throw new ToolError('keys must be a string, such as "ctrl+s"');
  const names = Array.isArray(spec) ? spec : spec === '+' ? ['+'] : spec.endsWith('++') ? [...spec.slice(0, -2).split('+'), '+'] : spec.split('+');
  if (!names.length || names.some((n) => typeof n !== 'string' || n === '')) throw new ToolError(`no keys in ${JSON.stringify(spec)}: name them joined by +, such as "ctrl+s"`);
  const codes = [...new Set(names.flatMap(keyCode))];
  return [...codes.filter((c) => MODIFIERS.has(c)), ...codes.filter((c) => !MODIFIERS.has(c))];
}

/** Presses `codes` in order and releases them the other way round, `times` times. */
function combo(codes: string[], times = 1): InputEvent[] {
  const down = codes.map((key): InputEvent => ({ type: 'key', key, pressed: true }));
  const up = [...codes].reverse().map((key): InputEvent => ({ type: 'key', key, pressed: false }));
  return Array.from({ length: times }, () => [...down, ...up]).flat();
}

// --- the tools ------------------------------------------------------------------------------

/** The screen as the model last saw it (a screenshot, or the list): the output then, and image pixels per output pixel. */
interface ScreenView {
  output: Capture['output'];
  width: number;
  height: number;
  kx: number;
  ky: number;
}

/** A window as the model last saw it in a screenshot of it alone. */
interface WindowView {
  width: number;
  height: number;
  kx: number;
  ky: number;
  /** Its size then, in output pixels. */
  size: [number, number];
}

/** What the desktop tools need of their toolkit. */
export interface DesktopHost {
  display: DisplayOps;
  jobs: JobOps;
  /** What a picture may be at most (bytes): null if the model is given no images. */
  imageLimits: ImageLimits | null;
  /** Why no images are given, if none are. */
  noImages: string;
  maxChars: number;
}

/** One of desktop_input's actions (its schema in generic.ts); `side`, `extra` (back, forward) and `path` are the vendors' tools'. */
export type InputAction = {
  type: 'move' | 'click' | 'double_click' | 'triple_click' | 'mouse_down' | 'mouse_up' | 'drag' | 'scroll' | 'key' | 'type' | 'wait';
  x?: number;
  y?: number;
  to_x?: number;
  to_y?: number;
  /** drag: the points it goes through after x, y, the last where it ends (instead of to_x, to_y). */
  path?: [number, number][];
  button?: 'left' | 'right' | 'middle' | 'side' | 'extra';
  keys?: string;
  repeat?: number;
  text?: string;
  dx?: number;
  dy?: number;
  ms?: number;
};

/** A failure of one of the desktop's calls: the model is told what it means and what to do. */
function displayFailure(err: unknown, what: string): ToolError | null {
  if (!isH5BoxError(err)) return null;
  switch (err.code) {
    case 'ENODEV':
      return new ToolError('the sandbox has no desktop on: the application around it has not turned its display on');
    case 'EOPNOTSUPP':
      // A lite box has no display (the tools are not offered); here: what the display cannot do, such as a web window's picture.
      return new ToolError(`${what}: ${err.message.replace(/^E[A-Z]+: /, '')}`);
    case 'EBUSY':
      if (/nothing to show/.test(err.message)) return new ToolError(`${what}: the window has not drawn anything yet; wait a moment and try again`);
      return null;
    case 'ENOENT':
      return new ToolError(`${what}: there is no such window (any more); list the windows`);
    default:
      return null;
  }
}

/** A pixel of `size` pixels of output per `k` image pixels: its middle. */
const toOutput = (v: number, k: number): number => Math.round(((v + 0.5) / k) * 100) / 100;

export class Desktop {
  private readonly host: DesktopHost;
  private readonly maxSide: number;
  private readonly maxPixels: number;
  private screen: ScreenView | null = null;
  private readonly seenWindows = new Map<number, WindowView>();
  /** Where this agent put the pointer last (output pixels). */
  private pointer: { x: number; y: number } | null = null;

  constructor(host: DesktopHost, options: DesktopOptions = {}) {
    this.host = host;
    this.maxSide = options.maxSide ?? DESKTOP_MAX_SIDE;
    this.maxPixels = options.maxPixels ?? DESKTOP_MAX_PIXELS;
  }

  private get display(): DisplayOps {
    return this.host.display;
  }

  /** Runs a call of the display's; its failures said for the model. */
  private async call<T>(what: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw displayFailure(err, what) ?? err;
    }
  }

  /** The screen as the model sees it now (no picture): the output, scaled as a screenshot would be; what its positions are in from now on. */
  private async look(): Promise<ScreenView> {
    return (this.screen = await this.peek());
  }

  /** The screen as a screenshot would show it now, for what is said of the windows: not what the model's positions are in. */
  private async peek(): Promise<ScreenView> {
    const info = await this.call('the desktop', () => this.display.info());
    return viewOf({ width: info.width, height: info.height, scale: info.scale }, ...fitWithin(info.width, info.height, this.maxSide, this.maxPixels));
  }

  private view(output: Capture['output'], width: number, height: number): ScreenView {
    return (this.screen = viewOf(output, width, height));
  }

  private place(w: WindowInfo, v: ScreenView): string {
    if (w.state === 'minimized') return 'minimized';
    const r = (n: number, k: number) => Math.round(n * k);
    return `at ${r(w.x, v.kx)}, ${r(w.y, v.ky)}, ${r(w.width, v.kx)}x${r(w.height, v.ky)}${w.state === 'normal' ? '' : `, ${w.state}`}`;
  }

  /** A window as the model reads it: a web window (kind 'web', docs/desktop.md) has no process, no app id, nothing in pictures. The title and the app id are the program's own words: quoted, so that neither can pass for a line of this list. */
  private describe(w: WindowInfo, v: ScreenView): string {
    const web = 'kind' in w && w.kind === 'web';
    return `${web ? 'web window' : 'window'} ${w.id} ${JSON.stringify(w.title)}${w.appId ? ` (${PLAIN_ID.test(w.appId) ? w.appId : JSON.stringify(w.appId)})` : ''}: ${this.place(w, v)}${w.focused ? ', has the keyboard' : ''}`;
  }

  private list(windows: WindowInfo[], v: ScreenView): string {
    if (!windows.length) return 'There are no windows.';
    return ['Windows, bottom to top:', ...windows.map((w) => `- ${this.describe(w, v)}`)].join('\n');
  }

  /** What changed between two lists of the windows, in the model's words; '' if nothing. */
  private changes(before: WindowInfo[], after: WindowInfo[], v: ScreenView): string {
    const was = new Map(before.map((w) => [w.id, w]));
    const now = new Map(after.map((w) => [w.id, w]));
    const out: string[] = [];
    for (const w of after) {
      const b = was.get(w.id);
      if (!b) out.push(`New: ${this.describe(w, v)}.`);
      else if (b.title !== w.title || this.place(b, v) !== this.place(w, v)) out.push(`Changed: ${this.describe(w, v)}.`);
    }
    for (const b of before) if (!now.has(b.id)) out.push(`Closed: window ${b.id} ${JSON.stringify(b.title)}.`);
    const keyboard = after.find((w) => w.focused);
    if (keyboard && !before.find((w) => w.focused && w.id === keyboard.id) && was.has(keyboard.id) && !out.some((l) => l.startsWith(`Changed: window ${keyboard.id} `))) out.push(`Window ${keyboard.id} has the keyboard now.`);
    return out.join('\n');
  }

  /** The windows as they settle after an action: what changed within SETTLE_MS. */
  private async settled(before: WindowInfo[], signal?: AbortSignal): Promise<WindowInfo[]> {
    const now = await this.display.windows();
    if (JSON.stringify(now) !== JSON.stringify(before)) return now;
    return (await this.display.wait('changes', {}, SETTLE_MS, signal)).windows;
  }

  // --- look -----------------------------------------------------------------------------

  /** The windows, in the pixels of the screen's screenshot. */
  async windows(): Promise<string> {
    const v = await this.look();
    const windows = await this.call('the windows', () => this.display.windows());
    return `The screen, as you see it in screenshots: ${v.width}x${v.height} pixels; positions are in these pixels.\n${this.list(windows, v)}`;
  }

  /** A screenshot of the screen, a window, or a region of the screen (`region`: [x0, y0, x1, y1] of the screen's screenshot), and what it shows. */
  async screenshot(window?: number, region?: [number, number, number, number], limits?: { maxSide?: number; maxPixels?: number }): Promise<ToolOutput> {
    const image = this.host.imageLimits;
    if (!image) throw new ToolError(this.host.noImages);
    const maxSide = limits?.maxSide ?? this.maxSide;
    const maxPixels = limits?.maxPixels ?? this.maxPixels;
    let area: Rect | undefined;
    if (region) {
      const v = this.screen ?? (await this.look());
      const [x0, y0, x1, y1] = region;
      if (!(x1 > x0 && y1 > y0)) throw new ToolError('region must be [x0, y0, x1, y1] with x1 above x0 and y1 above y0');
      area = { x: Math.floor(x0 / v.kx), y: Math.floor(y0 / v.ky), width: Math.ceil((x1 - x0) / v.kx), height: Math.ceil((y1 - y0) / v.ky) };
    }
    const c = await this.call(window === undefined ? 'the screenshot' : `the screenshot of window ${window}`, () => this.display.capture({ window, region: area, maxSide, maxPixels, maxBytes: image.maxBytes }));
    c.image.detail = 'original';
    const { width, height } = c.image;
    if (region) {
      const v = this.screen!;
      return { content: `A closer look at the region ${region.join(', ')} of the screen, ${width}x${height} pixels. Positions stay those of the screen's screenshot (${v.width}x${v.height}), not of this image.`, isError: false, images: [c.image] };
    }
    if (window === undefined) {
      const v = this.view(c.output, width, height);
      return { content: `A screenshot of the screen, ${width}x${height} pixels: x, y for desktop_input are pixels of it. The windows' title bars are not in it.\n${this.list(c.windows, v)}`, isError: false, images: [c.image] };
    }
    const w = c.windows.find((i) => i.id === window)!;
    this.seenWindows.set(window, { width, height, kx: width / c.area.width, ky: height / c.area.height, size: [c.area.width, c.area.height] });
    return { content: `A screenshot of window ${window} ${JSON.stringify(w.title)} alone, ${width}x${height} pixels: give desktop_input window: ${window}, and x, y are pixels of this image.`, isError: false, images: [c.image] };
  }

  async wait(until: WaitUntil, match: WindowMatch, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    const ms = Math.min(Math.max(0, timeoutMs), WAIT_MAX_MS);
    const v = this.screen ?? (await this.look());
    const r = await this.call('the wait', () => this.display.wait(until, match, ms, signal));
    const named = match.id !== undefined ? `Window ${match.id}` : match.title !== undefined ? `A window with ${JSON.stringify(match.title)} in its title` : match.appId !== undefined ? `A window of ${match.appId}` : null;
    const which = named ?? (until === 'closes' ? 'Every window' : until === 'appears' ? 'A window' : 'The windows');
    const verb = { appears: ['appeared', 'did not appear'], closes: ['closed', 'did not close'], changes: ['changed', 'did not change'] }[until];
    const head = r.met ? `${which} ${verb[0]} (after ${r.ms / 1000} s).` : `${which} ${verb[1]} within ${ms / 1000} s.`;
    return `${head}\n${this.list(r.windows, v)}`;
  }

  async readClipboard(): Promise<string> {
    const text = await this.call('the clipboard', () => this.display.readClipboard());
    if (text === null) return 'The clipboard has no text.';
    return `The clipboard's text (${text.length} characters):\n${clip(text, this.host.maxChars, 'paste it into a file instead (in a terminal) and read that in parts')}`;
  }

  /** The programs to launch: those the desktop's launcher lists (applications, not hidden, not the desktop's launchers). */
  async apps(): Promise<string> {
    const all = await this.call('the programs', () => this.display.apps());
    const list = all.filter((a) => a.type === 'Application' && !a.noDisplay && !a.desktop);
    if (!list.length) return 'The sandbox lists no programs: start one with desktop_manage, action run (a command line).';
    const line = (a: AppInfo): string =>
      `- ${JSON.stringify(a.id)}: ${JSON.stringify(a.name)}${a.genericName ? ` (${JSON.stringify(a.genericName)})` : ''}${a.comment ? `, ${JSON.stringify(a.comment)}` : ''}${a.terminal ? ', runs in a terminal' : ''}`;
    return clip([`Programs (${list.length}), by id: start one with desktop_manage, action launch.`, ...list.map(line)].join('\n'), this.host.maxChars);
  }

  // --- input ----------------------------------------------------------------------------

  /** A point of the model's (x, y in the last screenshot of the screen, or of window `window`) in output pixels, and the output it is bound to. */
  private async point(x: unknown, y: unknown, window: number | undefined, windows: WindowInfo[]): Promise<{ x: number; y: number }> {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) throw new ToolError('x and y are required, numbers');
    if (window === undefined) {
      const v = this.screen!;
      if (x < 0 || y < 0 || x >= v.width || y >= v.height) throw new ToolError(`${x}, ${y} is off the screen, which is ${v.width}x${v.height} pixels as you see it`);
      return { x: toOutput(x, v.kx), y: toOutput(y, v.ky) };
    }
    const seen = this.seenWindows.get(window)!;
    const w = windows.find((i) => i.id === window);
    if (!w) throw new ToolError(`there is no window ${window} any more; list the windows`);
    if (w.width !== seen.size[0] || w.height !== seen.size[1]) throw new StaleView(`window ${window} changed size since your screenshot of it: take a new one`);
    if (x < 0 || y < 0 || x >= seen.width || y >= seen.height) throw new ToolError(`${x}, ${y} is off your screenshot of window ${window}, which is ${seen.width}x${seen.height} pixels`);
    return { x: w.x + toOutput(x, seen.kx), y: w.y + toOutput(y, seen.ky) };
  }

  /** The events of one action, in batches (a drag's press, its steps, its release), and what it did, said. */
  private async events(a: InputAction, window: number | undefined, windows: WindowInfo[]): Promise<{ batches: InputEvent[][]; pauses: number[]; said: string }> {
    const button = a.button ?? 'left';
    if (!['left', 'right', 'middle', 'side', 'extra'].includes(button)) throw new ToolError(`button must be left, right or middle, not ${JSON.stringify(button)}`);
    const at = async (): Promise<InputEvent[]> => {
      if (a.x === undefined && a.y === undefined) return [];
      const p = await this.point(a.x, a.y, window, windows);
      this.pointer = p;
      return [{ type: 'pointer', ...p }];
    };
    const where = a.x === undefined ? '' : ` at ${a.x}, ${a.y}`;
    const mods = a.keys === undefined ? [] : keyCodes(a.keys);
    const held = (inner: InputEvent[]): InputEvent[] => [...mods.map((key): InputEvent => ({ type: 'key', key, pressed: true })), ...inner, ...[...mods].reverse().map((key): InputEvent => ({ type: 'key', key, pressed: false }))];
    const withKeys = mods.length ? ` with ${a.keys} held` : '';
    const one = (batches: InputEvent[][], said: string, pauses: number[] = []) => ({ batches, said, pauses });
    switch (a.type) {
      case 'move':
        return one([await at()], `moved the pointer${where}`);
      case 'click':
      case 'double_click':
      case 'triple_click': {
        const times = { click: 1, double_click: 2, triple_click: 3 }[a.type];
        const press: InputEvent[] = Array.from({ length: times }, (): InputEvent[] => [{ type: 'button', button, pressed: true }, { type: 'button', button, pressed: false }]).flat();
        return one([[...(await at()), ...held(press)]], `${times === 1 ? '' : `${a.type.split('_')[0]}-`}clicked ${button === 'left' ? '' : `${button} `}${where.trim() || 'where the pointer is'}${withKeys}`.replace(/  +/g, ' '));
      }
      case 'mouse_down':
      case 'mouse_up': {
        const pressed = a.type === 'mouse_down';
        return one([[...(await at()), { type: 'button', button, pressed }]], `${pressed ? 'pressed' : 'released'} the ${button} button${where}${pressed ? ' (it stays down until mouse_up)' : ''}`);
      }
      case 'drag': {
        const from = await at();
        const end = a.path?.at(-1) ?? (a.to_x === undefined || a.to_y === undefined ? undefined : [a.to_x, a.to_y]);
        if (!end) throw new ToolError('drag needs x, y (where it starts) and to_x, to_y (where it ends)');
        const through = await Promise.all((a.path ?? []).slice(0, -1).map(([px, py]) => this.point(px, py, window, windows)));
        const to = await this.point(end[0], end[1], window, windows);
        const start = from[0]?.type === 'pointer' ? from[0] : this.pointer;
        if (!start) throw new ToolError('drag needs x, y: where it starts');
        this.pointer = to;
        const line = Array.from({ length: DRAG_STEPS }, (_, i) => ({ x: start.x + ((to.x - start.x) * (i + 1)) / (DRAG_STEPS + 1), y: start.y + ((to.y - start.y) * (i + 1)) / (DRAG_STEPS + 1) }));
        const steps = (a.path ? through : line).map((p): InputEvent[] => [{ type: 'pointer', ...p }]);
        const press: InputEvent[] = [...from, ...mods.map((key): InputEvent => ({ type: 'key', key, pressed: true })), { type: 'button', button, pressed: true }];
        const release: InputEvent[] = [{ type: 'pointer', ...to }, { type: 'button', button, pressed: false }, ...[...mods].reverse().map((key): InputEvent => ({ type: 'key', key, pressed: false }))];
        const batches: InputEvent[][] = [press, ...steps, release];
        return one(batches, `dragged from ${a.x}, ${a.y} to ${end[0]}, ${end[1]}${withKeys}`, batches.map(() => DRAG_STEP_MS));
      }
      case 'scroll': {
        const dx = a.dx ?? 0;
        const dy = a.dy ?? 0;
        if (!Number.isInteger(dx) || !Number.isInteger(dy) || (!dx && !dy)) throw new ToolError('scroll needs dy (steps of the wheel, down positive) or dx (right positive), whole numbers');
        return one([[...(await at()), ...held([{ type: 'scroll', dx, dy }])]], `scrolled ${[dy && `${Math.abs(dy)} ${dy > 0 ? 'down' : 'up'}`, dx && `${Math.abs(dx)} ${dx > 0 ? 'right' : 'left'}`].filter(Boolean).join(' and ')}${where}${withKeys}`);
      }
      case 'key': {
        if (typeof a.keys !== 'string') throw new ToolError('key needs keys: a key or keys joined by +, such as "Return" or "ctrl+s"');
        const times = a.repeat ?? 1;
        if (!Number.isInteger(times) || times < 1 || times > 100) throw new ToolError('repeat must be a whole number from 1 to 100');
        return { batches: [[...(await at()), ...combo(keyCodes(a.keys), times)]], pauses: [], said: `pressed ${a.keys}${times > 1 ? ` ${times} times` : ''}` };
      }
      case 'type':
        if (typeof a.text !== 'string' || a.text === '') throw new ToolError('type needs text');
        return one([[...(await at()), { type: 'text', text: a.text }]], `typed ${[...a.text].length} character(s)`);
      case 'wait': {
        const ms = a.ms ?? 500;
        if (!Number.isInteger(ms) || ms < 0 || ms > PAUSE_MAX_MS) throw new ToolError(`wait needs ms, a whole number from 0 to ${PAUSE_MAX_MS}`);
        return one([], `waited ${ms / 1000} s`, [ms]);
      }
      default:
        throw new ToolError(`unknown action type ${JSON.stringify((a as { type?: unknown }).type)}: use move, click, double_click, triple_click, mouse_down, mouse_up, drag, scroll, key, type or wait`);
    }
  }

  /**
   * Runs the model's input actions in order (each one whole, or not at all), with positions in its last screenshot of
   * the screen or of `window`; says what was done and what changed in the windows, and with `screenshot`, adds one.
   */
  async input(actions: InputAction[], options: { window?: number; screenshot?: boolean; signal?: AbortSignal } = {}): Promise<ToolOutput> {
    if (!Array.isArray(actions) || actions.length === 0) throw new ToolError('actions must be a list of at least one action');
    const { window, signal } = options;
    const positioned = actions.some((a) => a && (a.x !== undefined || a.to_x !== undefined));
    if (positioned && window === undefined && !this.screen) throw new ToolError('look first: x, y are pixels of a screenshot of the screen (or of the list of windows), and you have not taken one');
    if (positioned && window !== undefined && !this.seenWindows.has(window)) throw new ToolError(`take a screenshot of window ${window} first: with window, x, y are pixels of it`);
    const before = await this.call('the windows', () => this.display.windows());
    const done: string[] = [];
    let failure: string | null = null;
    let error = false;
    for (let i = 0; i < actions.length && !failure; i++) {
      const a = actions[i];
      if (!a || typeof a !== 'object') throw new ToolError(`action ${i + 1} is not an object`);
      let plan;
      try {
        plan = await this.events(a, window, before);
      } catch (err) {
        if (err instanceof StaleView) {
          failure = `${err.message}.`;
          error = true;
          break;
        }
        if (i === 0) throw err;
        failure = `Action ${i + 1} (${a.type}) was not done: ${(err as Error).message}.`;
        error = true;
        break;
      }
      const bound: InputOptions = window === undefined && this.screen ? { source: 'agent', output: this.screen.output } : { source: 'agent' };
      for (let b = 0; b < Math.max(plan.batches.length, plan.pauses.length); b++) {
        if (signal?.aborted) {
          failure = `Cancelled before action ${i + 1}.`;
          break;
        }
        const events = plan.batches[b];
        if (events?.length) {
          try {
            await this.display.input(events, bound);
          } catch (err) {
            failure = this.refused(err, i, actions.length, b > 0 ? a.type : null);
            error = true;
            break;
          }
        }
        if (plan.pauses[b]) await pause(plan.pauses[b], signal);
      }
      if (!failure) done.push(plan.said);
    }
    const v = this.screen ?? (await this.peek());
    const after = await this.settled(before, signal);
    const changed = this.changes(before, after, v);
    const parts = [done.length ? `Done: ${done.join('; ')}.` : '', failure ?? '', changed || (done.length ? 'No window changed.' : '')].filter(Boolean);
    const out: ToolOutput = { content: parts.join('\n'), isError: error };
    if (!options.screenshot) return out;
    try {
      const shot = window !== undefined ? await this.screenshot(window) : await this.screenshot();
      return { content: `${out.content}\n${shot.content}`, isError: error, images: shot.images };
    } catch (err) {
      return { content: `${out.content}\nNo screenshot: ${(err as Error).message}.`, isError: error };
    }
  }

  /** What a refused input means for the model (and what to do), or the error itself. */
  private refused(err: unknown, index: number, count: number, midway: string | null): string {
    const rest = count - index > 1 ? ` Actions ${index + 1} to ${count} were not done.` : ` Action ${index + 1} was not done.`;
    if (isH5BoxError(err, 'EBUSY')) {
      const held = /holds a key or button/.test(err.message);
      const wait = /\((\d+) ms more\)/.exec(err.message);
      const when = held ? 'they are holding a key or button' : wait ? `they used it just now; wait at least ${Math.ceil(Number(wait[1]) / 100) / 10} s` : 'they are using it';
      return `The user is using the desktop (${when}): what they do comes first.${rest} Wait, then take a screenshot (things may have changed) before you try again; if they keep using it, ask them.`;
    }
    if (isH5BoxError(err, 'ECANCELED')) return `The user took over the desktop while you held keys or buttons down${midway ? ` (during ${midway})` : ''}: they were released for you.${rest} Take a screenshot before you go on.`;
    if (isH5BoxError(err, 'ESTALE')) {
      this.screen = null;
      return `The screen changed since you last looked (its size or scale): your positions no longer fit it.${rest} Take a new screenshot, or list the windows, and work the positions out again.`;
    }
    if (isH5BoxError(err, 'EINVAL') && /no key types (".*")/.test(err.message)) return `The program with the keyboard takes no text from an input method, and the keyboard cannot type ${/no key types (".*")/.exec(err.message)![1]}: only ASCII can be typed into it.${rest}`;
    const said = displayFailure(err, 'the input');
    if (said) return `${said.message[0].toUpperCase()}${said.message.slice(1)}.${rest}`;
    throw err;
  }

  // --- manage ---------------------------------------------------------------------------

  /** A window operation, as the user's shell would do it: activate, close, maximize, minimize, restore, fullscreen, move, resize. */
  async manage(action: string, window: number, change: { x?: number; y?: number; width?: number; height?: number } = {}, signal?: AbortSignal): Promise<ToolOutput> {
    if (!Number.isInteger(window)) throw new ToolError(`${action} needs window: the number of a window (list the windows)`);
    const v = this.screen ?? (await this.look());
    const before = await this.call('the windows', () => this.display.windows());
    if (!before.some((w) => w.id === window)) throw new ToolError(`there is no window ${window}; list the windows`);
    const px = (n: number | undefined, k: number, name: string, positive = false): number | undefined => {
      if (n === undefined) return undefined;
      if (typeof n !== 'number' || !Number.isFinite(n) || (positive && n <= 0)) throw new ToolError(`${name} must be a ${positive ? 'positive ' : ''}number`);
      return Math.round(n / k);
    };
    const ops: Record<string, () => Promise<void>> = {
      activate: () => this.display.update(window, { focused: true }, { source: 'agent' }),
      close: () => this.display.close(window, { source: 'agent' }),
      maximize: () => this.display.update(window, { state: 'maximized' }, { source: 'agent' }),
      minimize: () => this.display.update(window, { state: 'minimized' }, { source: 'agent' }),
      restore: () => this.display.update(window, { state: 'normal' }, { source: 'agent' }),
      fullscreen: () => this.display.update(window, { state: 'fullscreen' }, { source: 'agent' }),
      move: () => {
        if (change.x === undefined && change.y === undefined) throw new ToolError('move needs x and y: where the window\'s top left goes, in screenshot pixels');
        return this.display.update(window, { x: px(change.x, v.kx, 'x'), y: px(change.y, v.ky, 'y') }, { source: 'agent', output: v.output });
      },
      resize: () => {
        if (change.width === undefined && change.height === undefined) throw new ToolError('resize needs width and height, in screenshot pixels');
        return this.display.update(window, { width: px(change.width, v.kx, 'width', true), height: px(change.height, v.ky, 'height', true) }, { source: 'agent', output: v.output });
      },
    };
    const op = Object.hasOwn(ops, action) ? ops[action] : undefined;
    if (!op) throw new ToolError(`unknown action ${JSON.stringify(action)}`);
    try {
      await op();
    } catch (err) {
      if (err instanceof ToolError) throw err;
      return { content: this.refused(err, 0, 1, null).replace(' Action 1 was not done.', ` The window was not ${action === 'activate' ? 'activated' : action === 'close' ? 'asked to close' : `changed (${action})`}.`), isError: true };
    }
    const after = await this.settled(before, signal);
    const did = action === 'close' ? `Asked window ${window} to close (its program may ask first, such as to save).` : `Window ${window}: ${action}.`;
    return { content: [did, this.changes(before, after, v) || 'No window changed yet (its program may take a moment).'].join('\n'), isError: false };
  }

  /** Starts a graphical program in the background (with the display's variables), and says which window it opened, or how it ended. */
  async run(command: string, timeoutMs = RUN_MS, signal?: AbortSignal): Promise<ToolOutput> {
    if (typeof command !== 'string' || !command.trim()) throw new ToolError('run needs command: the program to start, such as "foot" or "python3 app.py"');
    const v = this.screen ?? (await this.look());
    const info = await this.call('the desktop', () => this.display.info());
    const before = await this.display.windows();
    const job = await this.host.jobs.start(command, { env: info.env });
    const ms = Math.min(Math.max(0, timeoutMs), WAIT_MAX_MS);
    const stop = new AbortController();
    const signals = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    // Whether it ended, asked of the list (which reads none of its output) until a window comes.
    const ended = (async () => {
      while (!signals.aborted) {
        const info = (await this.host.jobs.list()).find((j) => j.id === job.id);
        if (!info?.running) return true;
        await pause(100, signals);
      }
      return false;
    })();
    const fresh = await this.opened(before, ms, AbortSignal.any([signals, abortOn(ended)]));
    stop.abort();
    if (fresh) return { content: `Started ${JSON.stringify(command)} in the background (job ${job.id}).\n${fresh.map((w) => `New: ${this.describe(w, v)}.`).join('\n')}`, isError: false };
    const r = (await ended) ? await this.host.jobs.read(job.id) : null;
    if (r && !r.running) {
      const output = this.host.maxChars > 0 ? clip(`${r.stdout}${r.stderr}`.trim(), Math.min(4000, this.host.maxChars)) : '';
      return { content: `${JSON.stringify(command)} ended (${r.signal ? `signal ${r.signal}` : `exit code ${r.exitCode}`}) without showing a window.${output ? `\nIts output:\n${output}` : ''}`, isError: true };
    }
    return { content: `Started ${JSON.stringify(command)} in the background (job ${job.id}): it is still running, and no window appeared within ${ms / 1000} s. Wait for one (desktop_look, action wait) or list the windows.`, isError: false };
  }

  /** Starts a program the box lists (apps) by its id, as the desktop's launcher would, and says which window it opened. */
  async launch(id: string, timeoutMs = RUN_MS, signal?: AbortSignal): Promise<ToolOutput> {
    if (typeof id !== 'string' || !id) throw new ToolError('launch needs app: the id of a program (desktop_look, action apps)');
    const v = this.screen ?? (await this.look());
    const before = await this.call('the windows', () => this.display.windows());
    try {
      // What it answers is a process's number, or a web window's (docs/desktop.md): the new windows say what came.
      await this.display.launch(id);
    } catch (err) {
      if (isH5BoxError(err) && err.code !== 'ENODEV') {
        throw new ToolError(`launch ${JSON.stringify(id)}: ${err.message.replace(/^E[A-Z]+: /, '')}${err.code === 'ENOENT' ? ' (list the programs: desktop_look, action apps)' : ''}`);
      }
      throw displayFailure(err, 'launch') ?? err;
    }
    const ms = Math.min(Math.max(0, timeoutMs), WAIT_MAX_MS);
    const fresh = await this.opened(before, ms, signal);
    if (fresh) return { content: `Launched ${JSON.stringify(id)}.\n${fresh.map((w) => `New: ${this.describe(w, v)}.`).join('\n')}`, isError: false };
    return { content: `Launched ${JSON.stringify(id)}: no window appeared within ${ms / 1000} s (it may still be starting, or it quit). Wait for one (desktop_look, action wait) or list the windows.`, isError: false };
  }

  /** The windows that appear that were not `before`, within `ms`; null if none did. */
  private async opened(before: WindowInfo[], ms: number, signal?: AbortSignal): Promise<WindowInfo[] | null> {
    const shown = await this.display.wait('appears', { except: before.map((w) => w.id) }, ms, signal);
    return shown.met ? shown.windows.filter((w) => !before.some((b) => b.id === w.id)) : null;
  }

  async writeClipboard(text: string): Promise<string> {
    if (typeof text !== 'string') throw new ToolError('write_clipboard needs text');
    await this.call('the clipboard', () => this.display.writeClipboard(text));
    return `The clipboard holds that text now (${text.length} characters): paste it with ctrl+v (in a terminal such as foot, ctrl+shift+v).`;
  }

  /** Holds `keys` down for `ms` (Claude's hold_key): released at the end, or at once if the user takes over (said). */
  async hold(keys: string, ms: number, signal?: AbortSignal): Promise<ToolOutput> {
    if (!Number.isFinite(ms) || ms < 0 || ms > 300000) throw new ToolError('duration must be from 0 to 300 seconds');
    const codes = keyCodes(keys);
    const down = codes.map((key): InputEvent => ({ type: 'key', key, pressed: true }));
    const up = [...codes].reverse().map((key): InputEvent => ({ type: 'key', key, pressed: false }));
    try {
      await this.display.input(down, { source: 'agent' });
    } catch (err) {
      return { content: this.refused(err, 0, 1, null), isError: true };
    }
    await pause(ms, signal);
    try {
      await this.display.input(up, { source: 'agent' });
    } catch (err) {
      if (isH5BoxError(err, 'ECANCELED')) return { content: `The user took over the desktop while you held ${keys}: it was released for you before the ${ms / 1000} s were up. Take a screenshot before you go on.`, isError: true };
      // Refused (the user is there): what was held is the user's to have released (they used the desktop).
      return { content: this.refused(err, 0, 1, null).replace(' Action 1 was not done.', ` ${keys} may not have been released for you: take a screenshot.`), isError: true };
    }
    return { content: `Held ${keys} for ${ms / 1000} s.`, isError: false };
  }

  /** A pause (Claude's wait), cut short if the call is cancelled. */
  async pause(ms: number, signal?: AbortSignal): Promise<string> {
    if (!Number.isFinite(ms) || ms < 0 || ms > 300000) throw new ToolError('duration must be from 0 to 300 seconds');
    const t0 = performance.now();
    await pause(ms, signal);
    return signal?.aborted ? `Cancelled after ${Math.round(performance.now() - t0) / 1000} s.` : `Waited ${ms / 1000} s.`;
  }

  /** Where this agent put the pointer last, in the screen's screenshot pixels (Claude's cursor_position), or null. */
  pointerSeen(): { x: number; y: number } | null {
    const v = this.screen;
    return v && this.pointer ? { x: Math.floor(this.pointer.x * v.kx), y: Math.floor(this.pointer.y * v.ky) } : null;
  }
}

/** A window's picture is out of date: the model is told to take a new one (not an error of its arguments). */
class StaleView extends Error {}

const viewOf = (output: Capture['output'], width: number, height: number): ScreenView => ({ output, width, height, kx: width / output.width, ky: height / output.height });

/** A signal that aborts once `done` resolves true. */
function abortOn(done: Promise<boolean>): AbortSignal {
  const ac = new AbortController();
  void done.then((yes) => yes && ac.abort(), () => {});
  return ac.signal;
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}
