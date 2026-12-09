// The display on a page (dist/screen.js, docs/display.md 页面上的屏幕): what box.display.attach() puts into the
// embedder's container (in a frame, into the frame's own document): an element that fills it, in a shadow root of
// its own (its styles reach nothing of the page's, and the page's not it), an element in it for each window, at the
// window's place, holding a canvas for each of its surfaces (sub-surfaces too), and a worker that draws them (the
// painter, painter.ts), and the cursor the client under the pointer sets; unless asked not to, the default shell
// (shell.ts, dist/shell.js, loaded then) frames the windows and puts a panel along the bottom. The output is the
// element's size: a unit is a CSS pixel, and the scale devicePixelRatio in 120ths (1 to 4) unless one is given. The
// element's pointer, wheel and key events go to the display as box.display.input() takes them; with the clipboard
// on, a paste there becomes the box's selection, and a copy in the box goes to the system's clipboard while the
// user's gesture lasts.

import type { FrameDisplayOp } from '../api/link.ts';
import { FRAME_OWN, KEYBOARD_BACK } from '../frame/own.ts';
import type { BrowserHostApi } from '../browser/host.ts';
import { agentMark, noticeText, type AgentMark } from './agent-mark.ts';
import type { Operator } from './arbiter.ts';
import type { Desktop, DesktopOptions } from './desktop.ts';
import type { Capture, DisplayInfo, InputEvent, WindowInfo } from './display.ts';
import { KEY_CODES } from './keys.ts';
import { listenDrops, type PageDrops } from './page-drop.ts';
import { fitWithin } from './pixels.ts';
import { SCALE_STEPS, scaleOf, span, toPixels, type FromPage, type ScreenCursor, type ScreenField, type ScreenInit, type ScreenWindow, type ShellMetrics, type ToPage, type ToPainterFromPage } from './screen.ts';
import type { Shell, WindowOps } from './shell.ts';
import { ScreenWake } from './wake.ts';
import type { WebWindows } from './webwin.ts';

export interface ScreenOptions {
  /** Pixels per CSS pixel, 1 to 4 in 120ths: devicePixelRatio (in 120ths) by default, and following it. */
  scale?: number;
  /** The default shell (window frames and a panel): true by default; false: the windows alone, for a shell of one's own. */
  shell?: boolean;
  /** Text between the box's clipboard and the system's, in the user's gestures: true by default; false: none. */
  clipboard?: boolean;
  /** Files and text dragged onto the screen go to the window under them, the files into the box (read-only): true by default; false: drags are the page's. */
  drop?: boolean;
  /** The default shell's desktop mode (docs/desktop.md): launchers on the desktop, a taskbar with a launcher and a clock; false by default. */
  desktop?: boolean | DesktopOptions;
  /**
   * An agent's input and the user's (input() with source 'agent', docs/display.md 输入的来源与仲裁): how long an agent's
   * input waits after the user's (`quietMs`, 2000 by default) and counts as operating after its last (`idleMs`, 5000),
   * whole ms up to 60000; the notice shown meanwhile over the screen with the agent's pointer: its text (by default
   * Chinese or English, as the browser's language), or false: none (onOperator() to show one's own).
   */
  agent?: { quietMs?: number; idleMs?: number; notice?: string | false; handoff?: 'quiet' | 'pause'; controls?: boolean | 'pause-only'; highlight?: boolean };
}

/**
 * The kernel's calls of the display that the screen makes: attach (with a ScreenInit), detach, the window operations of
 * the shell, and the applications' calls of a desktop (box.display's apps, icon, launch).
 */
export type DisplayCall = (op: FrameDisplayOp, ...args: unknown[]) => Promise<unknown>;

/**
 * What the embedder's word says of its clock (`performance.now()` there, which is not this document's): `now`, when it
 * sent the word, and `at`, when the user's gesture it tells of happened (a word that the keyboard went to its page).
 */
export interface WordClock {
  at?: number;
  now: number;
}

export interface Screen {
  /** The output as it was when attached. */
  readonly info: DisplayInfo;
  /**
   * Where the keyboard went, as the embedder's page sees it (the screen in a frame sees none of it): to an element of that
   * page, or from it into the frame (a page of the box's took it if the screen did not since: `taken`, attachScreen()).
   */
  keyboardTo(to: 'page' | 'frame', seq?: number, clock?: WordClock): void;
  /** Composites visible web and browser windows' DOM screenshots onto a display capture PNG (null if unchanged). */
  composite(capture: Capture): Promise<Uint8Array | null>;
  /** Captures a single web or browser window's DOM as PNG, respecting maxSide/maxPixels (null if unavailable). */
  captureWindow(window: WindowInfo, options?: { maxSide?: number; maxPixels?: number }): Promise<{ png: Uint8Array; width: number; height: number } | null>;
  /** Detaches and closes open web windows sharing the Portal renderer after an origin-wide browser crash. */
  crashWebWindows(): void;
  /** Takes the screen off the page and the display back to no page. */
  detach(): Promise<void>;
  /** Takes the screen off the page, without telling the display (the box is gone). */
  remove(): void;
}

const EIO = 5;
const EINVAL = 22;
const MAX_SIDE = 8192;
/** PointerEvent.button to the display's buttons. */
const BUTTONS = ['left', 'middle', 'right', 'side', 'extra'] as const;
/** PointerEvent.buttons' bit of each of BUTTONS. */
const BUTTON_BITS = [1, 4, 2, 8, 16];
/** What a wheel step is: CSS pixels (Chromium's notch), lines (Firefox's), pages (WheelEvent.deltaMode 0, 1, 2). */
const STEP = [100, 3, 1];

/** Layouts the screen keeps the times of, for measurements (docs/display.md, 数字): on its element, h5boxLayouts. */
const TIMINGS = 64;
/**
 * How long after the user's press on the screen what a program asks of the browser (a pointer lock, fullscreen) is
 * still asked for in that gesture: while the screen still has the keyboard (`focused()`, and not `away`: in a frame the
 * embedder's page tells when the user went there, ScreenKeyboard.to('page')), when `navigator.userActivation`
 * exists its transient activation decides (bounded to `ACTIVATION_MS`, 5 s, matching Chromium, Firefox and WebKit);
 * without it, `GESTURE_MS` (1 s) is the fallback. Moving focus elsewhere on the page keeps clicks or typing there
 * from granting fullscreen or a pointer lock until the next press on the screen.
 */
const GESTURE_MS = 1000;
const ACTIVATION_MS = 5000;

/** Whether a program request at `now` still belongs to the user's press on the screen at `pressed`. */
export const withinGesture = (pressed: number, now: number, activation?: { readonly isActive?: boolean } | null): boolean =>
  now - pressed < (activation ? ACTIVATION_MS : GESTURE_MS) && activation?.isActive !== false;

/** What a program may want of the browser (ToPage lock, fullscreen), as the display's log names them (FromPage refused). */
type Want = 'pointer-lock' | 'fullscreen';

const STYLE = `
:host { all: initial; display: block; position: relative; width: 100%; height: 100%; }
.screen { position: absolute; inset: 0; overflow: hidden; background: #202020; outline: none; touch-action: none; user-select: none; -webkit-user-select: none; isolation: isolate; }
.window, canvas { position: absolute; }
.ime { position: absolute; z-index: -1; opacity: 0; pointer-events: none; padding: 0; border: 0; margin: 0; resize: none; overflow: hidden; white-space: pre; }
`;

/** A text field's purpose (zwp_text_input_v3.content_purpose) to the inputmode of a soft keyboard: digits, number, phone, url, email, pin. */
const INPUT_MODES: Record<number, string> = { 2: 'numeric', 3: 'decimal', 4: 'tel', 5: 'url', 6: 'email', 9: 'numeric' };
/** content_hint's bits the textarea follows: spellcheck, auto_capitalization, uppercase, titlecase, multiline; the purpose terminal. */
const HINT = { spellcheck: 0x2, capitalize: 0x4, upper: 0x10, title: 0x20, multiline: 0x200 };
const TERMINAL = 13;
/**
 * What the input method's textarea holds while nothing is composed, the caret after it: spaces, no word of any input
 * method's. An input method that deletes what it committed (the letters a candidate replaces, a Backspace that is its
 * own edit and no key) deletes of these, and the program gets a Backspace for each. With nothing before the caret such
 * a deletion is no event at all (Chromium on Android: InputMethodController::DeleteSurroundingText does nothing).
 */
const PAD = ' '.repeat(16);
/** The keys of an input method's edits that are no composition (beforeinput's inputType): its line breaks, a deletion after the caret. */
const EDIT_KEYS: Record<string, string> = { insertLineBreak: 'Enter', insertParagraph: 'Enter', deleteContentForward: 'Delete' };
/** Key `code` pressed and released, `times` times. */
const tap = (code: string, times = 1): InputEvent[] =>
  Array.from({ length: times }, (): InputEvent[] => [
    { type: 'key', key: code, pressed: true },
    { type: 'key', key: code, pressed: false },
  ]).flat();

/** The input method's textarea and its composition: where it starts, what follows it, the pads it took the place of. */
interface Ime {
  ta: HTMLTextAreaElement;
  composing: boolean;
  base: number;
  tail: number;
  /** Pads the composition replaced: Backspaces the program had for them. */
  gone: number;
  /** An input of the composition came: it changed the textarea. */
  edited: boolean;
  /** The textarea's value when the composition started. */
  was: string;
  /** beforeinput made keys of the edit under way: its input, where the browser makes the edit all the same, is none. */
  skip: boolean;
}

/** An error with its errno, as the display's (DisplayError, which this module does not load). */
const failure = (errno: number, message: string): Error => Object.assign(new Error(message), { errno });

/** The scale for `devicePixelRatio`: in 120ths, 1 to 4. */
const scaleFor = (ratio: number): number => Math.min(4, Math.max(1, Math.round((ratio || 1) * SCALE_STEPS) / SCALE_STEPS));

/**
 * A key that pastes (Ctrl+V, Cmd+V, with Shift too, Shift+Insert): the browser fires `paste` after its keydown, unless
 * prevented, where something is editable (Firefox fires it for Ctrl+V alone where nothing is: the screen is editable
 * while such a key is held back, PageScreen.flushHeld).
 */
const pastes = (ev: KeyboardEvent): boolean => ((ev.ctrlKey || ev.metaKey) && ev.code === 'KeyV') || (ev.shiftKey && ev.code === 'Insert');

/**
 * Puts the display on the page in `container` (the element made fills it: give the container a size), with a
 * painter that `painter` starts, through `call`. Rejects with the display's error (ENODEV: not enabled; EBUSY:
 * on a page already; EINVAL) after taking what it put there away again. `embedder`: the screen is in a frame, and the
 * embedder's page hears of the keyboard once it went there (keyboardTo()): that the screen heard so (`away`), that a
 * page of the box's took it by itself (`taken`: back to the embedder's element); without it, the page the screen is in
 * is the embedder's.
 */
export async function attachScreen(container: Element, call: DisplayCall, painter: () => Worker | Promise<Worker>, options: ScreenOptions = {}, embedder?: (is: 'away' | 'taken', seq?: number) => void, browserHost?: () => Promise<BrowserHostApi>): Promise<Screen> {
  const scale = options.scale === undefined ? undefined : scaleOf(options.scale);
  if (scale === null) throw failure(EINVAL, `EINVAL: scale: not a number from 1 to 4 in 120ths: ${String(options.scale)}`);
  const desktop = options.desktop === true ? {} : options.desktop || null;
  if (desktop !== null && (typeof desktop !== 'object' || options.shell === false)) {
    throw failure(EINVAL, `EINVAL: desktop: ${options.shell === false ? "it is the default shell's, which shell: false leaves out" : 'not true, false or an object'}`);
  }
  const screen = new PageScreen(container, call, scale, options.clipboard !== false, options.drop !== false, options.agent, embedder, browserHost);
  try {
    if (options.shell !== false) await screen.withShell();
    if (desktop) await screen.withDesktop(desktop);
    await screen.start(await painter());
  } catch (err) {
    screen.remove();
    throw err;
  }
  return screen;
}

/**
 * Tracks whether the keyboard is on the embedder's page (`away`) vs in this screen, coordinating frame-mode handoff
 * against MessagePort/Input IPC reordering (a delayed 'page' arriving after a click, or pointerdown arriving ahead of
 * an already-queued Chromium OOPIF blur IPC).
 */
export class ScreenKeyboard {
  away = true;
  private pageSeq: number | undefined;
  private pagePending = false;
  private took = false;
  /** The embedder said the keyboard came into the frame since the screen last took it (but by the re-take below). */
  private entry = false;
  private retaking = false;
  private winFocused = false;
  private refocus: ReturnType<typeof setTimeout> | undefined;
  private gone = false;
  /**
   * This document's clock less the embedder's, as far as its words showed it: the least of what each came to (a word
   * only comes later than it was sent). Where the user went to the embedder's page, `pageAt`, and when they last pressed
   * on the screen, `pressAt`, both in this document's clock: the words come in the order they were sent, this order is
   * the user's. An embedder that sends no clock leaves `pageAt` where it is, and the words' order decides.
   */
  private lag = Infinity;
  private pressAt = -Infinity;
  private pageAt = -Infinity;
  private readonly now: () => number;
  private readonly hasFocus: () => boolean;
  private readonly onAway: (on: boolean) => void;
  private readonly onTake: () => void;
  private readonly embedder: ((is: 'away' | 'taken', seq?: number) => void) | undefined;
  /**
   * In a frame, elements of its own over the screen (FRAME_OWN, the serial bar): where the keyboard was before they took
   * it (since the screen last had it), the screen or the embedder's page: 'page' too once the embedder said the user went
   * there meanwhile (to('page')), not for leaving the browser's window; `ownHas`: one of them has it.
   */
  private ownFrom: 'screen' | 'page' | undefined;
  private ownHas = false;

  constructor(hasFocus: () => boolean, onAway: (on: boolean) => void, onTake: () => void, embedder?: (is: 'away' | 'taken', seq?: number) => void, now: () => number = () => performance.now()) {
    this.now = now;
    this.hasFocus = hasFocus;
    this.onAway = onAway;
    this.onTake = onTake;
    this.embedder = embedder;
  }

  /** The user pressed on the screen: `at` is the event's time stamp, from when the press was made, not when it is handled. */
  pressed(at: number): void {
    this.pressAt = Math.max(this.pressAt, Math.min(at, this.now()));
  }

  /** The user went to the embedder's page after their last press on the screen: what this document holds since is not theirs. */
  private left(): boolean {
    return this.pageAt > this.pressAt;
  }

  /** Syncs initial focus state once the screen starts listening. */
  init(away: boolean): void {
    this.winFocused = this.hasFocus();
    this.setAway(away);
  }

  setAway(on: boolean): void {
    this.away = on;
    this.onAway(on);
  }

  /** The screen is taking the keyboard (runs `focus` to move DOM focus to the screen's target). */
  take(focus: () => void): void {
    const had = this.hasFocus();
    if (this.away || !had) this.took = true;
    this.entry &&= this.retaking;
    this.pagePending = false;
    this.setAway(false);
    focus();
    if (this.hasFocus()) this.winFocused = true;
    // Chromium OOPIF: a click's pointerdown can arrive ahead of an already-queued blur IPC from the embedder taking
    // focus. document.hasFocus() is still stale true then, so focus() above is a no-op and the queued blur drops focus
    // next; once those queued IPCs drain, re-take focus if the document lost it.
    if (this.embedder && had) {
      clearTimeout(this.refocus);
      this.refocus = setTimeout(() => {
        this.refocus = undefined;
        if (this.gone || this.hasFocus() || this.left()) return;
        this.retaking = true;
        try {
          this.onTake();
        } finally {
          this.retaking = false;
        }
      }, 0);
    }
  }

  /** focusin on an element of the screen's host (not a web window's iframe). */
  entered(): void {
    if (this.away || !this.winFocused) this.took = true;
    this.entry &&= this.retaking;
    this.pagePending = false;
    this.winFocused = true;
    this.ownFrom = undefined;
    this.ownHas = false;
    this.setAway(false);
  }

  /** focusin outside the screen's host: on an element of the frame's own (`own`) or of the page's. Away. */
  outside(own: boolean): void {
    if (own) this.ownFrom ??= this.away ? 'page' : 'screen';
    this.ownHas = own;
    this.setAway(true);
  }

  /** focusin on a web window's iframe in the screen (its page has the keyboard): not an element of the frame's own. */
  inner(): void {
    this.ownHas = false;
  }

  /** The frame's own elements give the keyboard back (they have it no more): to where it was before they had it. */
  back(): 'screen' | 'page' {
    const from = this.ownFrom ?? (this.away ? 'page' : 'screen');
    this.ownFrom = undefined;
    this.ownHas = false;
    return from;
  }

  /** window.blur on the screen's document. */
  blurred(): void {
    // Only when focus left this frame document altogether (not into a web window's iframe inside it).
    if (!this.hasFocus()) {
      this.winFocused = false;
      this.ownHas = false;
      this.took = false;
      if (this.pagePending) {
        this.pagePending = false;
        this.setAway(true);
      }
    }
  }

  /** Embedder reports keyboard moved to `page` or into `frame`. */
  to(where: 'page' | 'frame', seq?: number, clock?: WordClock): void {
    if (clock) {
      this.lag = Math.min(this.lag, this.now() - clock.now);
      if (where === 'page' && clock.at !== undefined) this.pageAt = Math.min(clock.at, clock.now) + this.lag;
    }
    if (where === 'frame') {
      this.entry = true;
      this.pagePending = false;
      if (this.took) {
        this.took = false;
        if (this.away) this.setAway(false);
        return;
      }
      // Not a page of the box's: an element of the frame's own (the serial bar), which has it for a while.
      if (this.away && !this.ownHas) this.embedder?.('taken', seq ?? this.pageSeq);
      return;
    }
    this.pageSeq = seq;
    // After a 'frame' (one port, in order) that came since the screen's own last take, or after the press by the clocks
    // (a press handled late, the word's gesture the user's last): the user went to the embedder's page after that take,
    // so whatever this document holds since (the 0 ms re-take, ahead of this word or still to come) is not the user's:
    // the keyboard is away, and a 'frame' after this is a page of the box's that took it.
    if (this.entry || this.left()) {
      clearTimeout(this.refocus);
      this.refocus = undefined;
      this.took = false;
    }
    // A delayed 'page' from before this screen took the keyboard (e.g. a click's pointerdown jumped ahead of this
    // MessagePort task): answer 'away' so the embedder arms, but stay not-away for the 'frame' that follows.
    else if (this.took && this.hasFocus()) {
      this.pagePending = true;
      this.embedder?.('away', seq);
      return;
    }
    this.pagePending = false;
    if (!this.hasFocus()) {
      this.winFocused = false;
      this.took = false;
    }
    if (this.ownFrom) this.ownFrom = 'page';
    this.setAway(true);
    this.embedder?.('away', seq);
  }

  /** A web window's page took focus while keyboard was away on the embedder's page; true if told to embedder. */
  giveBack(): boolean {
    if (!this.embedder) return false;
    this.embedder('taken', this.pageSeq);
    return true;
  }

  stop(): void {
    this.gone = true;
    clearTimeout(this.refocus);
  }
}

class PageScreen implements Screen {
  info!: DisplayInfo;
  private readonly host: HTMLDivElement;
  private readonly shadow: ShadowRoot;
  private readonly root: HTMLDivElement;
  private readonly call: DisplayCall;
  private readonly fixedScale: number | undefined;
  private readonly clipboard: boolean;
  private shell: Shell | null = null;
  private metrics: ShellMetrics | null = null;
  /** The shell's desktop mode (desktop.ts, dist/desktop.js), when asked for. */
  private desktop: Desktop | null = null;
  private worker: Worker | null = null;
  private readonly page = new MessageChannel();
  /** Each window's element (by window) and each surface's canvas in it (by canvas number, ScreenSurface). */
  private readonly boxes = new Map<number, HTMLDivElement>();
  /** Over each window of the page's own that a modal one is over (ScreenWindow.blocked): what takes the presses on it, which bring that one forward. */
  private readonly shields = new Map<number, HTMLDivElement>();
  private readonly canvases = new Map<number, HTMLCanvasElement>();
  /** Canvases of surfaces GPU workers draw that no layout had yet (their windows are not shown yet). */
  private readonly early = new Set<number>();
  /** The windows as the last layout had them. */
  private windows: ScreenWindow[] = [];
  /** The seq of the last FromPage keyboard sent; of the last the display had before its last layout. */
  private said = 0;
  private heard = 0;
  /** The window of the last FromPage keyboard sent (null: none). */
  private word: number | null = null;
  /**
   * The desktop's calls, at once; a keyboard word the display has not answered yet (said > heard) goes ahead of each on
   * the calls' way too, and the display takes each word once (its seq). The screen's port and the calls are two ways in
   * no order between them: a window a call opened or raised would otherwise lose the keyboard to the word after it.
   */
  private ordered: DisplayCall = (...a) => {
    if (this.heard < this.said) this.call('keyboard', this.word, this.said).catch(() => {});
    return this.call(...a);
  };
  /** The keys (KeyboardEvent.code) and buttons this screen pressed and has not released. */
  private readonly keys = new Set<string>();
  private readonly buttons = new Set<number>();
  /** A pasting key's press, held back until the paste it brings (if any) has gone to the display. */
  private held: InputEvent[] = [];
  /** The system's clipboard's text as this page last saw it (a paste) or put it there (a copy). */
  private systemText: string | null = null;
  /** Wheel movement short of a step, in steps. */
  private wheel = { x: 0, y: 0 };
  private output = { width: 0, height: 0, scale: 0 };
  /** Where the pointer was last sent to. */
  private pointer = { x: NaN, y: NaN };
  /**
   * What programs want of the browser now (ToPage lock, fullscreen); the pointer locked to the screen (a request for it
   * under way; locked once at least: no sandbox keeps it out); the page fullscreen for them; when the user last pressed
   * a button or key on the screen
   * (performance.now()); pointer locks tried with unadjusted movement (until the browser says it has none); what this
   * document may never have (the frame's sandbox or permissions policy keeps it out: not asked for again); the
   * refusals told to the display's log (by what and error, once each).
   */
  private readonly wants = { 'pointer-lock': false, fullscreen: false };
  private locked = false;
  private locking = false;
  private lockedOnce = false;
  private fullscreen = false;
  private pressed = -Infinity;
  private unadjusted = true;
  private readonly blocked = new Set<Want>();
  private readonly told = new Set<string>();
  /** The document's pointerlockchange and fullscreenchange are listened to (from a program's first want on). */
  private watching = false;
  /**
   * While a program has text input enabled (ToPage field): the textarea an input method composes in, at the program's
   * cursor, and of a composition under way the part of the textarea's text before and after it (`base`, `tail`).
   */
  private ime: Ime | null = null;
  /** The screen kept on while a window's program asks (WindowInfo.inhibitsIdle). */
  private readonly wake = new ScreenWake(document, (err, blocked) => this.refuse('wake-lock', err, blocked));
  /** Drags onto the screen (page-drop.ts), unless the embedder keeps them. */
  private readonly dropping: boolean;
  private drops: PageDrops | null = null;
  /** An agent's options (attach()'s), and its mark and notice, made on the display's first word of an agent. */
  private readonly agent: ScreenOptions['agent'];
  private mark: AgentMark | null = null;
  private readonly off: (() => void)[] = [];
  private gone = false;
  /** Web windows' content (webwin.ts, dist/webwin.js), loaded with the first of them. */
  private webwin: WebWindows | Promise<void> | null = null;
  /**
   * The keyboard is away on the embedder's page (an element of it has the focus, or no element: not the screen): web
   * windows' pages may not take it (webwin.ts). From the focus going there (this page's focusin; a frame's:
   * keyboardTo()) until the screen takes it (takeKeyboard()) or it comes into the screen (not into a web window's page);
   * the screen's element has the class away meanwhile. Where it went in this page (`outside`), to give it back there; in a
   * frame the embedder's page is told (`embedder`).
   */
  private readonly kb: ScreenKeyboard;
  private outside: HTMLElement | null = null;
  private readonly inFrame: boolean;
  /**
   * In a frame: the element of the frame's own over the screen (FRAME_OWN, the serial bar) that took the keyboard last,
   * until the document loses it or another of its elements takes it (a web window's page that does gets it taken back
   * there, giveBack()).
   */
  private ownAt: Element | null = null;
  /**
   * Elements of the desktop's own in the screen (its icons' view, its file windows: desktop.ts): presses, moves and wheels
   * on them are theirs, not the screen's (the display hears only that the user did something); and the one of them that
   * last took the keyboard through the screen (takeKeyboard(el)), which a frame's document takes back to.
   */
  private readonly owned = new WeakSet<EventTarget>();
  private kept: HTMLElement | null = null;
  private readonly browserHost: (() => Promise<BrowserHostApi>) | undefined;

  constructor(container: Element, call: DisplayCall, scale: number | undefined, clipboard: boolean, drop: boolean, agent: ScreenOptions['agent'], embedder?: (is: 'away' | 'taken', seq?: number) => void, browserHost?: () => Promise<BrowserHostApi>) {
    this.inFrame = embedder !== undefined;
    this.browserHost = browserHost;
    this.call = call;
    this.agent = agent;
    this.fixedScale = scale;
    this.clipboard = clipboard;
    this.dropping = drop;
    this.host = document.createElement('div');
    this.shadow = this.host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(STYLE);
    this.shadow.adoptedStyleSheets = [sheet];
    const root = (this.root = document.createElement('div'));
    root.className = 'screen';
    // Focusable, so that keys come to it; no scrolling, panning or selecting of the page from it.
    root.tabIndex = 0;
    this.shadow.append(root);
    container.append(this.host);
    this.kb = new ScreenKeyboard(
      () => this.root.ownerDocument.hasFocus(),
      (on) => {
        this.root.classList.toggle('away', on);
        if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.sync();
      },
      () => this.takeKeyboard(this.kept?.isConnected ? this.kept : undefined),
      embedder,
    );
  }

  /** Loads the default shell (shell.js, next to this script) into the screen. */
  async withShell(): Promise<void> {
    const { createShell, METRICS } = (await import(/* @vite-ignore */ new URL('shell.js', import.meta.url).href)) as typeof import('./shell.ts');
    this.metrics = METRICS;
    const ops: WindowOps = { update: (id, change) => this.call('update', id, change) as Promise<void>, close: (id) => this.call('close', id) as Promise<void> };
    this.shell = createShell({ screen: this.root, root: this.shadow, focus: () => this.takeKeyboard(), ops });
    this.shadow.adoptedStyleSheets = [...this.shadow.adoptedStyleSheets, this.shell.sheet];
  }

  /** Loads the desktop (desktop.js, next to this script) into the shell; its taskbar's height is the panel's. */
  async withDesktop(options: DesktopOptions): Promise<void> {
    const { createDesktop } = (await import(/* @vite-ignore */ new URL('desktop.js', import.meta.url).href)) as typeof import('./desktop.ts');
    const desktop = (this.desktop = createDesktop({
      host: this.host,
      root: this.shadow,
      screen: this.root,
      shell: this.shell!,
      call: this.ordered,
      options,
      focus: () => this.takeKeyboard(),
      keyboard: (window) => this.send({ type: 'keyboard', window }),
      focusOn: (el) => this.takeKeyboard(el),
      own: (el) => this.own(el),
      box: (id) => this.boxes.get(id),
      send: (m) => this.send(m),
      where: (ev) => this.where(ev),
      scale: () => this.output.scale,
      focused: () => this.focused(),
      away: () => this.kb.away,
      pressing: () => this.buttons.size > 0,
      behind: () => this.heard < this.said,
      browserHost: this.browserHost,
    }));
    this.shadow.adoptedStyleSheets = [...this.shadow.adoptedStyleSheets, desktop.sheet];
    this.metrics = { ...this.metrics!, panel: desktop.panel(), left: desktop.left() };
  }

  async start(worker: Worker): Promise<void> {
    this.worker = worker;
    const painter = new MessageChannel();
    let started = false;
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = () => {
        started = true;
        resolve();
      };
      // Not started: attach() fails. Later: the page's console hears of it (a window would stop being drawn).
      worker.onerror = (ev) => {
        ev.preventDefault();
        if (!started) reject(failure(EIO, `EIO: the display's worker (display.worker.js) did not start: ${ev.message || 'it could not be loaded'}`));
        else console.error(`[h5box] the display's worker failed: ${ev.message}`);
      };
      worker.postMessage({ type: 'start', port: painter.port1 } satisfies ToPainterFromPage, [painter.port1]);
    });
    const port = this.page.port1;
    port.onmessage = (ev: MessageEvent<ToPage>) => {
      if (ev.data.type === 'layout') {
        this.heard = ev.data.heard;
        this.layout(ev.data.windows, ev.data.snap);
      }
      else if (ev.data.type === 'copy') this.copy(ev.data.text);
      else if (ev.data.type === 'cursor') this.cursor(ev.data.cursor);
      else if (ev.data.type === 'gpu') this.gpuCanvas(ev.data.surface);
      else if (ev.data.type === 'lock') this.want('pointer-lock', ev.data.on);
      else if (ev.data.type === 'fullscreen') this.want('fullscreen', ev.data.on);
      else if (ev.data.type === 'field') this.field(ev.data.field);
      else if (ev.data.type === 'drag') {
        if (ev.data.shell) this.desktop?.message(ev.data);
        else if (this.drops) this.drops.effect = ev.data.effect;
      }
      else if (ev.data.type === 'closing') {
        const winId = ev.data.window;
        const w = this.windows.find((x) => x.id === winId);
        if (w?.web?.hostTab && this.browserHost) void this.browserHost().then((h) => h.requestCloseAppWindow(winId));
        else this.desktop?.message(ev.data);
      } else if (ev.data.type === 'apps' || ev.data.type === 'launches' || ev.data.type === 'failed' || ev.data.type === 'files' || ev.data.type === 'places' || ev.data.type === 'limit') this.desktop?.message(ev.data);
      else if (ev.data.type === 'operator') this.operator(ev.data.operator);
    };
    this.output = this.measure();
    const { quietMs, idleMs, handoff, controls } = this.agent ?? {};
    const init: ScreenInit = { page: this.page.port2, painter: painter.port2, ...this.output, visible: !document.hidden, shell: this.metrics, clipboard: this.clipboard, ...(this.desktop && { desktop: true, lang: this.desktop.lang() }), agent: { quietMs, idleMs, handoff, allowResume: controls === true } };
    this.info = (await this.call('attach', init)) as DisplayInfo;
    this.listen();
    await this.desktop?.attached();
  }

  /**
   * Captures a web or browser window's DOM as straight RGBA pixels (`width` x `height`, a browser window's with `top`
   * rows of its title bar over it: `width` x (`top` + `height`)), or null if unavailable.
   */
  private async snapRgba(window: number, width: number, height: number, top = 0): Promise<Uint8Array | null> {
    if (this.gone || width <= 0 || height <= 0) return null;
    try {
      const w = this.windows.find((x) => x.id === window);
      if (w?.browser && this.desktop) return await this.desktop.captureWindow(window, width, height, top);
      if (w?.web && this.webwin) {
        if (this.webwin instanceof Promise) await this.webwin;
        if (!this.gone && this.webwin && !(this.webwin instanceof Promise)) return await this.webwin.capture(window, width, height);
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Encodes an HTMLCanvasElement as PNG bytes synchronously via toDataURL() instead of canvas.toBlob():
   * under CPU load Chromium's HTMLCanvasElement.toBlob() schedules on Blink's main-thread idle queue
   * (CanvasAsyncBlobCreator) and can stall for 1-4 s waiting for an idle window.
   */
  private canvasPng(canvas: HTMLCanvasElement): Uint8Array | null {
    const url = canvas.toDataURL('image/png');
    const comma = url.indexOf(',');
    if (comma < 0 || !url.slice(0, comma).endsWith(';base64')) return null;
    const b64 = url.slice(comma + 1);
    const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
    if (typeof fromBase64 === 'function') return fromBase64(b64);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /**
   * Composites visible web and browser windows' DOM screenshots onto a display capture PNG (null if unchanged): a
   * browser window's with its title bar, which has its tabs (docs/browser.md), where the frame has one.
   */
  async composite(c: Capture): Promise<Uint8Array | null> {
    if (this.gone || c.width <= 0 || c.height <= 0 || c.area.width <= 0 || c.area.height <= 0) return null;
    const targets = c.windows
      .map((w, idx) => {
        const f = w.kind === 'browser' ? this.windows.find((x) => x.id === w.id)?.frame : null;
        const top = f ? toPixels(f.title, this.output.scale) : 0;
        return { w, idx, top, y: w.y - top, height: w.height + top };
      })
      .filter(({ w, y, height }) =>
        w.state !== 'minimized' &&
        (w.kind === 'web' || w.kind === 'browser') &&
        w.width > 0 && w.height > 0 &&
        w.x + w.width > c.area.x && w.x < c.area.x + c.area.width &&
        y + height > c.area.y && y < c.area.y + c.area.height);
    if (!targets.length) return null;
    const snaps = await Promise.all(targets.map(async (t) => ({ ...t, rgba: await this.snapRgba(t.w.id, t.w.width, t.w.height, t.top) })));
    const ready = snaps.filter((s): s is typeof s & { rgba: Uint8Array } => s.rgba !== null && s.rgba.byteLength === s.w.width * s.height * 4);
    if (!ready.length || this.gone) return null;
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(c.png)], { type: 'image/png' }));
    const canvas = document.createElement('canvas');
    canvas.width = c.width;
    canvas.height = c.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return null;
    }
    ctx.drawImage(bitmap, 0, 0, c.width, c.height);
    bitmap.close();
    const img = ctx.getImageData(0, 0, c.width, c.height);
    const dst = img.data;
    const sx = c.width / c.area.width;
    const sy = c.height / c.area.height;
    for (const { w, idx, rgba, y, height } of ready) {
      const ix0 = Math.max(0, Math.floor((w.x - c.area.x) * sx));
      const iy0 = Math.max(0, Math.floor((y - c.area.y) * sy));
      const ix1 = Math.min(c.width, Math.ceil((w.x + w.width - c.area.x) * sx));
      const iy1 = Math.min(c.height, Math.ceil((y + height - c.area.y) * sy));
      const above = c.windows
        .slice(idx + 1)
        .filter((u) => u.state !== 'minimized' && u.width > 0 && u.height > 0)
        .map((u) => [
          Math.floor((u.x - c.area.x) * sx),
          Math.floor((u.y - c.area.y) * sy),
          Math.ceil((u.x + u.width - c.area.x) * sx),
          Math.ceil((u.y + u.height - c.area.y) * sy),
        ] as const);
      for (let iy = iy0; iy < iy1; iy++) {
        const srcY = Math.min(height - 1, Math.max(0, Math.floor(iy / sy + c.area.y - y)));
        for (let ix = ix0; ix < ix1; ix++) {
          const d = (iy * c.width + ix) * 4;
          let covered = false;
          for (const [ax0, ay0, ax1, ay1] of above) {
            if (ix >= ax0 && ix < ax1 && iy >= ay0 && iy < ay1) {
              if (Math.abs(dst[d] - 0x3c) > 2 || Math.abs(dst[d + 1] - 0x44) > 2 || Math.abs(dst[d + 2] - 0x52) > 2) {
                covered = true;
                break;
              }
            }
          }
          if (covered) continue;
          const srcX = Math.min(w.width - 1, Math.max(0, Math.floor(ix / sx + c.area.x - w.x)));
          const s = (srcY * w.width + srcX) * 4;
          dst[d] = rgba[s];
          dst[d + 1] = rgba[s + 1];
          dst[d + 2] = rgba[s + 2];
          dst[d + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    return this.canvasPng(canvas);
  }

  /** Captures a single web or browser window's DOM as PNG, scaled to maxSide/maxPixels if set. */
  async captureWindow(w: WindowInfo, options: { maxSide?: number; maxPixels?: number } = {}): Promise<{ png: Uint8Array; width: number; height: number } | null> {
    const rgba = await this.snapRgba(w.id, w.width, w.height);
    if (!rgba || rgba.byteLength !== w.width * w.height * 4) return null;
    const src = document.createElement('canvas');
    src.width = w.width;
    src.height = w.height;
    const sctx = src.getContext('2d');
    if (!sctx) return null;
    const img = sctx.createImageData(w.width, w.height);
    img.data.set(rgba);
    sctx.putImageData(img, 0, 0);
    const [width, height] = fitWithin(w.width, w.height, options.maxSide ?? Infinity, options.maxPixels ?? Infinity);
    let outCanvas = src;
    if (width !== w.width || height !== w.height) {
      outCanvas = document.createElement('canvas');
      outCanvas.width = width;
      outCanvas.height = height;
      const octx = outCanvas.getContext('2d');
      if (!octx) return null;
      octx.drawImage(src, 0, 0, width, height);
    }
    const png = this.canvasPng(outCanvas);
    return png ? { png, width, height } : null;
  }

  /** Who operates the seat: while an agent does, its mark and notice (unless the embedder turned them off). */
  private operator(o: Operator): void {
    const notice = this.agent?.notice;
    if (notice === false || (!this.mark && o.who !== 'agent')) return;
    this.mark ??= agentMark(this.shadow, typeof notice === 'string' ? notice : noticeText());
    this.mark.show(o, this.output.scale);
  }

  /** The output for the element's size now. */
  private measure(): { width: number; height: number; scale: number } {
    const scale = this.fixedScale ?? scaleFor(devicePixelRatio);
    const units = (css: number): number => Math.max(1, Math.min(Math.floor(MAX_SIDE / scale), Math.floor(css)));
    return { width: toPixels(units(this.root.clientWidth), scale), height: toPixels(units(this.root.clientHeight), scale), scale };
  }

  private send(m: FromPage): void {
    if (m.type === 'keyboard') (m.seq = ++this.said), (this.word = m.window);
    if (!this.gone) this.page.port1.postMessage(m);
  }

  private input(events: InputEvent[]): void {
    if (events.length) this.send({ type: 'input', events });
  }

  private resized(): void {
    const o = this.measure();
    if (o.width === this.output.width && o.height === this.output.height && o.scale === this.output.scale) return;
    const rescaled = o.scale !== this.output.scale;
    this.output = o;
    this.send({ type: 'output', ...o });
    // The canvases are placed by the scale (layout()).
    if (rescaled) this.layout(this.windows);
  }

  /** The pointer's move by an event: where it is (at()), or, locked to the screen, its movement (output pixels). */
  private moved(ev: MouseEvent): InputEvent[] {
    if (!this.locked) return this.at(ev);
    const k = this.output.scale;
    return ev.movementX || ev.movementY ? [{ type: 'relative', dx: ev.movementX * k, dy: ev.movementY * k }] : [];
  }

  /** Where an event is, in output pixels. */
  private where(ev: { clientX: number; clientY: number }): { x: number; y: number } {
    const r = this.root.getBoundingClientRect();
    const k = this.output.scale;
    return { x: ((ev.clientX - r.left) * this.root.clientWidth * k) / (r.width || 1), y: ((ev.clientY - r.top) * this.root.clientHeight * k) / (r.height || 1) };
  }

  /** The pointer's move to where an event is, in output pixels: none if it is where it was. */
  private at(ev: { clientX: number; clientY: number }): InputEvent[] {
    const { x, y } = this.where(ev);
    if (x === this.pointer.x && y === this.pointer.y) return [];
    this.pointer = { x, y };
    return [{ type: 'pointer', x, y }];
  }

  private on<K extends keyof HTMLElementEventMap>(type: K, handler: (ev: HTMLElementEventMap[K]) => void, passive = true): void {
    this.root.addEventListener(type, handler, { passive });
    this.off.push(() => this.root.removeEventListener(type, handler));
  }

  /**
   * Whether `node` is where the screen has the keyboard: its element, or the textarea of an input method in it (not
   * the shell's buttons). A prototype in the three browsers: focus moving between the two fires blur and focusout on
   * the one left, with the other as relatedTarget, in a page and in a frame alike.
   */
  private mine(node: EventTarget | null): boolean {
    return node !== null && (node === this.root || node === this.ime?.ta);
  }

  /** The screen has the keyboard (key events in it are its own, not those of the shell's buttons). */
  private focused(): boolean {
    return this.mine(this.shadow.activeElement);
  }

  /** What takes the keyboard in the screen: the input method's textarea while there is one, else the screen's element. */
  private keyTarget(): HTMLElement {
    return this.ime?.ta ?? this.root;
  }

  /**
   * Gives the screen the keyboard, or `el`, an element of the desktop's own in it (a file window's view, an icon: the
   * keys there are the desktop's, not a program's). Out of a web window's iframe first, where it is: Firefox does not
   * move the focus to the screen's element from an element inside it (a workstation experiment: focus() there left it in
   * the iframe).
   */
  private takeKeyboard(el?: HTMLElement): void {
    const active = this.shadow.activeElement as HTMLElement | null;
    this.kept = el ?? null;
    if (active && active !== el && !this.mine(active) && this.root.contains(active)) active.blur();
    this.kb.take(() => (el ?? this.keyTarget()).focus({ preventScroll: true }));
  }

  /**
   * `el` is the desktop's own (DesktopHost.own): its presses, moves, wheels and menus go no further (the screen would
   * take the keyboard and send them to the display); the pointer that comes onto it is on none of the clients' windows.
   * A wheel there scrolls what scrolls under it and nothing else (not the page the screen is in); no menu of the
   * browser's but in a text field.
   */
  private own(el: HTMLElement): void {
    this.owned.add(el);
    for (const type of ['pointerdown', 'pointerup', 'pointermove', 'pointercancel', 'mousedown'] as const) el.addEventListener(type, (ev) => ev.stopPropagation());
    el.addEventListener('pointerenter', (ev) => ev.buttons || this.leaveWindows());
    el.addEventListener('contextmenu', (ev) => {
      ev.stopPropagation();
      if (!(ev.target instanceof HTMLInputElement)) ev.preventDefault();
    });
    el.addEventListener(
      'wheel',
      (ev) => {
        ev.stopPropagation();
        const scrolls = ev.composedPath().some((n) => n instanceof HTMLElement && el.contains(n) && n.scrollHeight > n.clientHeight && /auto|scroll/.test(getComputedStyle(n).overflowY));
        if (!scrolls || ev.ctrlKey) ev.preventDefault();
      },
      { passive: false },
    );
  }

  keyboardTo(to: 'page' | 'frame', seq?: number, clock?: WordClock): void {
    this.kb.to(to, seq, clock);
  }

  /** The keyboard back to the embedder's page, from a page of the box's that took it while it was away there. */
  private giveBack(): void {
    // To a frame's own element it was taken from (the serial bar), once out of the page's focus event.
    const own = this.ownAt;
    if (own?.isConnected) return void setTimeout(() => own.ownerDocument.hasFocus() && (own as HTMLElement).focus({ preventScroll: true }));
    if (this.kb.giveBack()) return;
    const outside = this.outside;
    if (!outside?.isConnected) return void (this.shadow.activeElement as HTMLElement | null)?.blur();
    // Firefox and WebKit may keep it as the active element while the page has the keyboard: focus() alone does nothing
    // then; Firefox moves the keyboard back with its window's focus().
    outside.ownerDocument.defaultView?.focus();
    outside.blur();
    outside.focus({ preventScroll: true });
  }

  private listen(): void {
    const root = this.root;
    const resize = new ResizeObserver(() => this.resized());
    resize.observe(root);
    this.off.push(() => resize.disconnect());
    // devicePixelRatio changes (zoom, another screen): a query of the ratio now, asked again each time.
    let ratio: MediaQueryList | null = null;
    const onRatio = (): void => {
      ratio?.removeEventListener('change', onRatio);
      ratio = matchMedia(`(resolution: ${devicePixelRatio}dppx)`);
      ratio.addEventListener('change', onRatio);
      this.resized();
    };
    onRatio();
    this.off.push(() => ratio?.removeEventListener('change', onRatio));
    const onVisibility = (): void => {
      this.send({ type: 'visible', visible: !document.hidden });
      if (!document.hidden) this.wake.shown();
    };
    document.addEventListener('visibilitychange', onVisibility);
    this.off.push(() => document.removeEventListener('visibilitychange', onVisibility));

    // One pointer: the primary one (a mouse, a pen, the first finger). Captured while a button is down, so that a
    // drag out of the element goes on to the window it started on.
    const button = (b: number, pressed: boolean): InputEvent[] => {
      if (b < 0 || b >= BUTTONS.length || this.buttons.has(b) === pressed) return [];
      if (pressed) this.buttons.add(b);
      else this.buttons.delete(b);
      return [{ type: 'button', button: BUTTONS[b], pressed }];
    };
    this.on(
      'pointerdown',
      (ev) => {
        if (!ev.isPrimary) return;
        this.drops?.ended();
        // Taken from the page: no text selection or dragging; focus is given by hand.
        ev.preventDefault();
        this.takeKeyboard();
        // A locked pointer cannot be captured (and needs no capture).
        if (!this.locked) root.setPointerCapture(ev.pointerId);
        this.gesture();
        this.input([...this.moved(ev), ...button(ev.button, true)]);
        root.classList.toggle('held', this.buttons.size > 0);
      },
      false,
    );
    this.on('pointermove', (ev) => {
      if (!ev.isPrimary || this.overWeb(ev)) return;
      this.drops?.ended();
      // A second button pressed or released while one is down comes as a move (chorded buttons).
      const chord = ev.button >= 0 ? button(ev.button, (ev.buttons & BUTTON_BITS[ev.button]) !== 0) : [];
      this.input([...this.moved(ev), ...chord]);
    });
    this.on('pointerup', (ev) => {
      if (ev.isPrimary) this.input([...this.moved(ev), ...button(ev.button, false)]);
      this.buttonsUp();
    });
    this.on('pointercancel', (ev) => {
      if (ev.isPrimary) this.input([...this.buttons].flatMap((b) => button(b, false)));
      this.buttonsUp();
    });
    // Off the screen (out of the container, onto the shell's panel): no window is under the pointer.
    this.on('pointerleave', (ev) => {
      if (!ev.isPrimary || this.buttons.size || this.locked) return;
      this.pointer = { x: NaN, y: NaN };
      this.send({ type: 'leave' });
    });
    this.on(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const step = STEP[ev.deltaMode] ?? 1;
        this.wheel.x += ev.deltaX / step;
        this.wheel.y += ev.deltaY / step;
        const dx = Math.trunc(this.wheel.x);
        const dy = Math.trunc(this.wheel.y);
        this.wheel.x -= dx;
        this.wheel.y -= dy;
        if (dx || dy) this.input([...this.moved(ev), { type: 'scroll', dx, dy }]);
      },
      false,
    );
    this.on('contextmenu', (ev) => ev.preventDefault(), false);
    this.on(
      'keydown',
      (ev) => {
        // An input method's keys are its own: those of a composition, and the one that starts it (keyCode 229, before
        // compositionstart, not isComposing yet); they bring preedit and text instead (field()). Not prevented.
        if (!this.mine(ev.target) || ev.isComposing || ev.keyCode === 229) return;
        if (!Object.hasOwn(KEY_CODES, ev.code)) {
          // A soft keyboard's key (a phone's: no code) whose key names a key as a code does (Enter, the arrows; iOS's
          // as UIKit does, UIKeyInputLeftArrow): pressed and released at once, as its keyup may not come or not match.
          const soft = ev.key.replace(/^UIKeyInput(Escape|(\w+)Arrow)$/, (_, esc: string, arrow?: string) => (arrow ? `Arrow${arrow}` : esc));
          if (ev.code !== '' || !Object.hasOwn(KEY_CODES, soft)) return;
          ev.preventDefault();
          if (soft !== 'Escape') this.gesture();
          return this.input(tap(soft));
        }
        // Repeats are the client's to make (wl_keyboard.repeat_info).
        if (ev.repeat || this.keys.has(ev.code)) return ev.preventDefault();
        this.keys.add(ev.code);
        // Esc gives no activation (it leaves a lock or fullscreen).
        if (ev.code !== 'Escape') this.gesture();
        const key: InputEvent = { type: 'key', key: ev.code, pressed: true };
        // With the clipboard, a pasting key brings the browser's paste: the key waits for it, so that the client
        // has the pasted text as the selection when it sees the key.
        if (this.clipboard && pastes(ev)) {
          this.held.push(key);
          // Editable for this key, so that every browser pastes (its paste is prevented: nothing goes in); the input
          // method's textarea is.
          if (ev.target === root) root.contentEditable = 'true';
          setTimeout(() => this.flushHeld());
          return;
        }
        ev.preventDefault();
        this.input([key]);
      },
      false,
    );
    this.on(
      'keyup',
      (ev) => {
        if (!this.keys.delete(ev.code)) return;
        ev.preventDefault();
        this.flushHeld();
        this.input([{ type: 'key', key: ev.code, pressed: false }]);
      },
      false,
    );
    // Focus gone (elsewhere on the page, another window): what is down would never come up. Not when it goes between
    // the screen's element and the input method's textarea.
    this.on('focusout', (ev) => this.mine(ev.target) && !this.mine(ev.relatedTarget) && this.releaseAll());
    // The shell's and the desktop's own things (buttons of the frames and the taskbar, the launcher and its menu, the
    // desktop's icons) take their presses, keys, wheels and clicks (a click alone: assistive technology), which the screen
    // does not see: they are the user's input too (an agent's waits after it, docs/display.md 输入的来源与仲裁), the
    // display hears of it first.
    const chrome = (ev: Event): void => {
      const path = ev.composedPath();
      const screens = ev.type === 'keydown' ? this.mine(path[0] ?? null) : path.includes(root) && !path.some((t) => t instanceof HTMLButtonElement || this.owned.has(t));
      if (!screens) this.send({ type: 'input', events: [] });
    };
    for (const type of ['pointerdown', 'keydown', 'wheel', 'click'] as const) {
      this.shadow.addEventListener(type, chrome, { capture: true, passive: true });
      this.off.push(() => this.shadow.removeEventListener(type, chrome, { capture: true }));
    }
    // Where the keyboard is: the screen (focusin in its host, not in a web window's page: its element, the input
    // method's textarea, the shell's buttons), or an element of the page outside it, a frame's own one too (ownAt).
    // Away until the screen has it.
    const doc = root.ownerDocument;
    const focusIn = (ev: FocusEvent): void => {
      const path = ev.composedPath();
      const at = path[0];
      if (path.includes(this.host)) {
        if (at instanceof HTMLIFrameElement) return this.kb.inner();
        this.ownAt = null;
        return this.kb.entered();
      }
      const own = this.inFrame && at instanceof Element && at.closest(`[${FRAME_OWN}]`) !== null;
      this.ownAt = own ? (at as Element) : null;
      this.outside = at instanceof HTMLElement ? at : null;
      this.kb.outside(own);
    };
    // The keyboard the frame's own elements give back (KEYBOARD_BACK): to the embedder's page, or the screen takes it
    // where the display has it.
    const onBack = (ev: Event): void => {
      ev.preventDefault();
      if (this.kb.back() === 'page') return void this.kb.giveBack();
      this.takeKeyboard(this.kept?.isConnected ? this.kept : undefined);
      if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.keyboard();
    };
    const onWinBlur = (): void => {
      // The focus left this document (not for a web window's iframe in it).
      if (!doc.hasFocus()) this.ownAt = null;
      this.kb.blurred();
    };
    const onPress = (ev: PointerEvent): void => {
      if (ev.isTrusted) this.kb.pressed(ev.timeStamp);
    };
    doc.addEventListener('focusin', focusIn, true);
    doc.addEventListener('pointerdown', onPress, true);
    doc.defaultView?.addEventListener('blur', onWinBlur);
    doc.addEventListener(KEYBOARD_BACK, onBack);
    this.off.push(() => {
      doc.removeEventListener(KEYBOARD_BACK, onBack);
      doc.removeEventListener('focusin', focusIn, true);
      doc.removeEventListener('pointerdown', onPress, true);
      doc.defaultView?.removeEventListener('blur', onWinBlur);
    });
    let active = doc.activeElement;
    while (active?.shadowRoot?.activeElement && active !== this.host) active = active.shadowRoot.activeElement;
    if (active instanceof HTMLElement && active !== doc.body && active !== this.host) this.outside = active;
    this.kb.init(!doc.hasFocus() || this.shadow.activeElement === null);
    if (this.dropping) {
      const drops = (this.drops = listenDrops(
        root,
        this.shadow,
        (ev) => this.where(ev),
        (m) => this.send(m),
        this.desktop ?? undefined,
        (id) => void this.ordered('update', id, { focused: true }).catch(() => {}),
      ));
      this.off.push(() => drops.off());
    }
    if (!this.clipboard) return;
    // Firefox and WebKit fire paste at the document (the screen is not editable), Chromium at the screen.
    const onPaste = (ev: ClipboardEvent): void => {
      if (!this.focused()) return;
      ev.preventDefault();
      const text = ev.clipboardData?.getData('text/plain') ?? '';
      // An image on the system's clipboard comes as a file of the paste (image/png in the three browsers); the
      // display reads it only when a program asks for it.
      const image = [...(ev.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
      // Only what is new on the system's clipboard: unchanged since this page saw it or put it there, a copy in
      // the box that could not reach it (no gesture) stays the selection. An image is always taken (not compared).
      if (image || text !== this.systemText) {
        this.systemText = text;
        this.send({ type: 'paste', text, ...(image && { image }) });
      }
      this.flushHeld();
    };
    doc.addEventListener('paste', onPaste, true);
    this.off.push(() => doc.removeEventListener('paste', onPaste, true));
  }

  /** The user pressed a button or key on the screen: what programs want of the browser is asked for in this gesture. */
  private gesture(): void {
    this.pressed = performance.now();
    this.grant();
  }

  /** What programs want of the browser and do not have yet, asked for (in a gesture). */
  private grant(): void {
    if (this.wants['pointer-lock'] && !this.locked) void this.lockPointer();
    if (this.wants.fullscreen && !this.fullscreen) void this.goFullscreen();
  }

  /**
   * A program wants a pointer lock or fullscreen (`on`), or no longer: asked for now if the user pressed something on
   * the screen just before (the program asked in answer), else at the next press; let go.
   */
  private want(what: Want, on: boolean): void {
    this.wants[what] = on;
    const doc = this.root.ownerDocument;
    if (on) {
      this.watch();
      if (this.focused() && !this.kb.away && withinGesture(this.pressed, performance.now(), navigator.userActivation)) this.grant();
    } else if (what === 'pointer-lock' && this.locked) doc.exitPointerLock();
    else if (what === 'fullscreen' && this.fullscreen) this.leaveFullscreen();
  }

  /** From a program's first want on: the browser's lock and fullscreen as they come and go (Esc, another window). */
  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    const doc = this.root.ownerDocument;
    const onLock = (): void => {
      const locked = this.shadow.pointerLockElement === this.root;
      if (locked === this.locked) return;
      this.locked = locked;
      this.lockedOnce ||= locked;
      // Unlocked, the pointer is where the browser shows it: the next move says where.
      this.pointer = { x: NaN, y: NaN };
      this.send({ type: 'lock', on: locked });
    };
    const onFullscreen = (): void => {
      if (!this.fullscreen || this.inFullscreen()) return;
      this.leaveFullscreen();
      this.wants.fullscreen = false;
      this.send({ type: 'fullscreen', on: false });
    };
    doc.addEventListener('pointerlockchange', onLock);
    doc.addEventListener('fullscreenchange', onFullscreen);
    this.off.push(() => {
      doc.removeEventListener('pointerlockchange', onLock);
      doc.removeEventListener('fullscreenchange', onFullscreen);
    });
  }

  /**
   * Locks the pointer to the screen, without the system's acceleration where the browser can (unadjustedMovement: on
   * Linux none of the three headless can, NotSupportedError), else with: in the same gesture, one request at a time.
   * All three answer with a promise (pointerlockerror comes for the first try too, so it says nothing here).
   */
  private async lockPointer(): Promise<void> {
    const ask = (options?: { unadjustedMovement: true }): Promise<void> | undefined => (this.root.requestPointerLock as (o?: object) => Promise<void> | undefined).call(this.root, options);
    if (this.blocked.has('pointer-lock') || this.locking) return;
    this.locking = true;
    try {
      if (this.unadjusted) {
        try {
          return await ask({ unadjustedMovement: true });
        } catch (err) {
          if ((err as Error)?.name !== 'NotSupportedError') throw err;
          this.unadjusted = false;
        }
      }
      await ask();
    } catch (err) {
      // A frame without allow-pointer-lock in its sandbox: SecurityError (all three), before any lock here (one
      // after a lock, as for a user's Escape, is not the sandbox). Others pass (Chromium's NotAllowedError for requests
      // too soon after the last lock, WebKit's WrongDocumentError without focus).
      this.refuse('pointer-lock', err, (err as Error)?.name === 'SecurityError' && !this.lockedOnce);
    } finally {
      this.locking = false;
    }
  }

  /**
   * The screen fullscreen, with the keyboard locked as far as the browser lets: Firefox 151 and Safari 26.4 by the
   * keyboardLock option (Chromium reads none), Chromium by navigator.keyboard.lock(), in a top-level page only.
   */
  private async goFullscreen(): Promise<void> {
    if (this.blocked.has('fullscreen')) return;
    // A frame without allow="fullscreen" in its iframe.
    if (!this.root.ownerDocument.fullscreenEnabled) return this.refuse('fullscreen', new TypeError('fullscreen is disabled in this document'), true);
    this.fullscreen = true;
    try {
      await this.shadow.host.requestFullscreen({ navigationUI: 'hide', keyboardLock: 'browser' } as FullscreenOptions);
    } catch (err) {
      this.fullscreen = false;
      return this.refuse('fullscreen', err, false);
    }
    // The program left fullscreen while the browser was going there (want() found nothing to leave yet): out again.
    if (!this.wants.fullscreen) return this.leaveFullscreen();
    this.fullscreen = true;
    const keyboard = (navigator as { keyboard?: { lock?(): Promise<void> } }).keyboard;
    // InvalidStateError in a frame (Chromium: top-level pages only).
    keyboard?.lock?.().catch((err: unknown) => this.refuse('keyboard-lock', err, (err as Error)?.name === 'InvalidStateError'));
  }

  /** Out of the fullscreen this page went to, the keyboard let go. */
  private leaveFullscreen(): void {
    this.fullscreen = false;
    (navigator as { keyboard?: { unlock?(): void } }).keyboard?.unlock?.();
    if (this.inFullscreen()) void this.root.ownerDocument.exitFullscreen().catch(() => {});
  }

  /**
   * Whether the browser has the screen fullscreen, as the root its element is in says: the document's
   * fullscreenElement is the outermost shadow host where the container is in a shadow root of the page's.
   */
  private inFullscreen(): boolean {
    return (this.shadow.host.getRootNode() as Document | ShadowRoot).fullscreenElement === this.shadow.host;
  }

  /** What the browser refused, to the display's log (once for each error); `blocked`: this document may never have it. */
  private refuse(what: Want | 'keyboard-lock' | 'wake-lock', err: unknown, blocked: boolean): void {
    const { name, message } = (err ?? {}) as Error;
    if (blocked && (what === 'pointer-lock' || what === 'fullscreen')) this.blocked.add(what);
    if (this.told.has(`${what} ${name}`)) return;
    this.told.add(`${what} ${name}`);
    this.send({ type: 'refused', what, why: `${name}: ${message}`, blocked });
  }

  /**
   * A program has text input enabled, its cursor rectangle at `f` (units; null: none has any more): a textarea there
   * takes the keyboard while the screen has it, so that an input method composes in it and the browser puts its
   * candidate window by the program's cursor; nothing of it shows (the program draws what is composed). Its composition
   * goes to the program as preedit (each update) and text (at its end); text put in without one (an emoji panel,
   * dictation) as text; what the input method deletes before its caret as Backspaces (PAD); keys go as before (keydown),
   * prevented, so that nothing a key types comes twice. None, it goes: nothing listens or is sent.
   */
  private field(f: ScreenField | null): void {
    let ime = this.ime;
    if (!f) {
      if (!ime) return;
      this.ime = null;
      if (this.shadow.activeElement === ime.ta) this.root.focus({ preventScroll: true });
      ime.ta.remove();
      return;
    }
    if (!ime) {
      const ta = document.createElement('textarea');
      ta.className = 'ime';
      for (const [k, v] of Object.entries({ autocomplete: 'off', tabindex: '-1', 'aria-hidden': 'true' })) ta.setAttribute(k, v);
      const had = this.focused();
      ime = this.ime = { ta, composing: false, base: 0, tail: 0, gone: 0, edited: false, was: '', skip: false };
      this.listenField(ime);
      this.root.append(ta);
      if (had) ta.focus({ preventScroll: true });
    }
    const height = f.height || 16;
    const ta = ime.ta;
    const size = { width: `${Math.max(1, f.width)}px`, fontSize: `${height}px` };
    const resized = ta.style.width !== size.width || ta.style.fontSize !== size.fontSize;
    Object.assign(ta.style, { left: `${f.x}px`, top: `${f.y}px`, height: `${height}px`, lineHeight: `${height}px`, ...size });
    // The caret, after the pads, in sight: the candidate window is where the caret is.
    if (resized) ta.scrollLeft = 1e6;
    ta.inputMode = INPUT_MODES[f.purpose] ?? 'text';
    ta.autocapitalize = f.hint & HINT.upper ? 'characters' : f.hint & HINT.title ? 'words' : f.hint & HINT.capitalize ? 'sentences' : 'off';
    ta.spellcheck = (f.hint & HINT.spellcheck) !== 0;
    ta.setAttribute('autocorrect', ta.spellcheck ? 'on' : 'off');
    if (f.hint & HINT.multiline || f.purpose === TERMINAL) ta.enterKeyHint = 'enter';
    else ta.removeAttribute('enterkeyhint');
  }

  /**
   * The textarea's composition, text and deletions, to the display. A composition is read from the textarea at each of
   * its input events (after the update: the text and the selection in it); its end commits its data. Text arrives once:
   * Firefox fires one more input after compositionend (insertCompositionText, not composing), which is no new text.
   * Between the input method's edits the textarea holds its pads alone, the caret after them.
   */
  private listenField(ime: Ime): void {
    const ta = ime.ta;
    const pad = (): void => {
      if (ta.value !== PAD) ta.value = PAD;
      else if (ta.selectionStart !== PAD.length || ta.selectionEnd !== PAD.length) ta.setSelectionRange(PAD.length, PAD.length);
      ta.scrollLeft = 1e6;
    };
    pad();
    ta.addEventListener('compositionstart', () => {
      Object.assign(ime, { composing: true, base: ta.selectionStart, tail: ta.value.length - ta.selectionEnd, gone: 0, edited: false, was: ta.value });
    });
    // A soft keyboard's Enter may be the input method's edit (keyCode 229, Gboard's), or a line break put in with no
    // key: a key of the program, as the screen's keys are, and not left in the textarea.
    ta.addEventListener('beforeinput', (ev) => {
      const e = ev as globalThis.InputEvent;
      if (ime.composing || e.isComposing) return;
      const lines = e.inputType === 'insertText' ? e.data?.split('\n') : undefined;
      const key = Object.hasOwn(EDIT_KEYS, e.inputType) ? EDIT_KEYS[e.inputType] : null;
      if (!key && !(lines && lines.length > 1)) return;
      e.preventDefault();
      ime.skip = true;
      setTimeout(() => (ime.skip = false));
      this.input(key ? tap(key) : lines!.flatMap((text, i): InputEvent[] => [...(i ? tap('Enter') : []), ...(text ? [{ type: 'text' as const, text }] : [])]));
    });
    ta.addEventListener('input', (ev) => {
      const e = ev as globalThis.InputEvent;
      const v = ta.value;
      if (ime.composing && (e.isComposing || e.inputType === 'insertCompositionText')) {
        const end = v.length - ime.tail;
        // The composition starts where the selection was. One that took in what was before it (Android's
        // setComposingRegion, which moves no selection) is known by its text, in which what it replaced then ends.
        const data = e.data ?? '';
        if (data.length > end - ime.base && v.endsWith(data, end)) ime.base = end - data.length;
        const text = v.slice(ime.base, end);
        const at = (i: number): number => Math.min(Math.max(i - ime.base, 0), text.length);
        // The pads it took the place of (selected for it, or taken in): characters of the program's to the input method.
        const gone = Math.max(ime.gone, PAD.length - ime.base - ime.tail);
        this.input([...tap('Backspace', gone - ime.gone), { type: 'preedit', text, cursor: at(ta.selectionStart), cursorEnd: at(ta.selectionEnd) }]);
        ime.gone = gone;
        ime.edited = true;
      } else if (!ime.composing) {
        // Each pad gone is a Backspace of the program's, what is there besides the pads new text; nothing of it stays
        // (nor what an edit the browser did not let be prevented put there: a line break).
        if (!ime.skip && e.inputType !== 'insertCompositionText') {
          let lead = 0;
          while (lead < PAD.length && v[lead] === ' ') lead++;
          let trail = 0;
          while (trail < PAD.length - lead && v.length - trail > lead && v[v.length - 1 - trail] === ' ') trail++;
          const text = v.slice(lead, v.length - trail);
          this.input([...tap('Backspace', PAD.length - lead - trail), ...(text ? [{ type: 'text' as const, text }] : [])]);
        }
        pad();
      }
    });
    ta.addEventListener('compositionend', (ev) => {
      ime.composing = false;
      const data = ev.data ?? '';
      // One that changed nothing (an input method that marked pads as composed, and let go) commits nothing.
      if (!ime.edited && ta.value === ime.was && /^ *$/.test(data)) return;
      this.input([{ type: 'text', text: data }]);
      pad();
    });
  }

  private flushHeld(): void {
    this.root.removeAttribute('contenteditable');
    const keys = this.held;
    this.held = [];
    this.input(keys);
  }

  /**
   * The box's selection, `text`, to the system's clipboard, if the screen has the keyboard and the user's gesture
   * (the key or click that made the program copy) still lasts; a gesture elsewhere on the page is none for the box's
   * programs. execCommand('copy') with the text put in its copy event, or else the Clipboard API (WebKit's
   * execCommand lasts about a second of the gesture, its writeText longer; Chromium allows no writeText in a frame
   * without the clipboard-write permission).
   */
  private copy(text: string): void {
    if (!this.focused() || (navigator.userActivation && !navigator.userActivation.isActive)) return;
    const doc = this.root.ownerDocument;
    let put = false;
    const onCopy = (ev: ClipboardEvent): void => {
      ev.clipboardData?.setData('text/plain', text);
      ev.preventDefault();
      put = true;
    };
    doc.addEventListener('copy', onCopy, true);
    try {
      doc.execCommand('copy');
    } catch {
      // Not there, or refused: the Clipboard API instead.
    }
    doc.removeEventListener('copy', onCopy, true);
    if (put) this.systemText = text;
    else
      navigator.clipboard?.writeText(text).then(
        () => (this.systemText = text),
        () => {},
      );
  }

  /** Releases every key and button this screen pressed. */
  private releaseAll(): void {
    this.flushHeld();
    const events: InputEvent[] = [...this.keys].map((key) => ({ type: 'key', key, pressed: false }));
    for (const b of this.buttons) events.push({ type: 'button', button: BUTTONS[b], pressed: false });
    this.keys.clear();
    this.buttons.clear();
    if (events.length) this.input(events);
    this.buttonsUp();
  }

  /**
   * The screen's buttons are up: no longer held (while they are, its element has the class held: web windows' iframes
   * take no pointer events, webwin.ts); a web window's keyboard, which waits for them, goes where the display has it.
   */
  private buttonsUp(): void {
    this.root.classList.toggle('held', this.buttons.size > 0);
    const web = this.webwin;
    if (this.buttons.size) return;
    // The desktop's own views first (out of one of them the keyboard comes to the screen, whence a web window takes it).
    this.desktop?.keyboard();
    if (web && !(web instanceof Promise)) web.keyboard();
  }

  /**
   * The windows' elements, at their places, stacked as the windows are, with their surfaces' canvases in them stacked
   * as the surfaces are; a new canvas's drawing is the painter's. The shell, then. When each came and how long it took
   * (ms) are kept on the element (h5boxLayouts).
   *
   * At a whole scale a canvas goes at its place in CSS pixels, its size the surface's units. At a fractional one those
   * places fall between device pixels (and CSS lengths are not exact there: Chromium keeps 64ths of a pixel), so the
   * browser would resample: there a canvas's CSS box is in device pixels, at the output's corner, and its transform
   * scales it down by the scale after moving it to its place in device pixels; its pixels are the device's one for one
   * where the client drew at the scale (span()), as screenshot() has them. (A prototype in the three browsers at 1.25,
   * 1.5, 1.75: no pixel resampled this way; in CSS pixels, or with image-rendering: pixelated, the edges were.)
   */
  private layout(windows: ScreenWindow[], snap?: Extract<ToPage, { type: 'layout' }>['snap']): void {
    if (this.gone) return;
    // The focus in a window going or hidden now (its content, its frame's buttons), or in the content of one that a modal
    // window is over now (inert below: the browser takes the focus from it, a little later): to the screen's element
    // first, so it stays in the screen (and follows the keyboard from there) rather than falls out of it, where nothing
    // moves it back.
    const a = this.kb.away ? null : this.shadow.activeElement;
    if (a) {
      let of = Number((a.closest('.frame') as HTMLElement | null)?.dataset.window);
      let within = false;
      for (const [id, box] of this.boxes) if (box.contains(a)) (of = id), (within = true);
      if (of && !windows.some((w) => w.id === of && !w.hidden && !(within && w.blocked))) this.takeKeyboard();
    }
    this.windows = windows;
    const t0 = performance.now();
    const seen = new Set<number>();
    const boxes = new Set<number>();
    const k = this.output.scale;
    const whole = Number.isInteger(k);
    windows.forEach((w, i) => {
      let box = this.boxes.get(w.id);
      if (!box) {
        box = document.createElement('div');
        box.className = 'window';
        box.dataset.window = String(w.id);
        this.boxes.set(w.id, box);
        this.root.append(box);
      }
      Object.assign(box.style, { left: `${whole ? w.x : 0}px`, top: `${whole ? w.y : 0}px`, zIndex: String(2 * i + 2), display: w.hidden ? 'none' : '' });
      boxes.add(w.id);
      // Under a modal window: its content takes neither the keyboard nor the pointer (a client's: the display gives it neither).
      box.inert = w.blocked === true;
      if (w.blocked && !w.surfaces.length) this.shield(w, box);
      w.surfaces.forEach((s, j) => {
        this.early.delete(s.id);
        let c = this.canvases.get(s.id);
        if (!c && s.gpu) c = this.gpuCanvas(s.id);
        else if (!c) {
          c = document.createElement('canvas');
          const canvas = c.transferControlToOffscreen();
          this.worker!.postMessage({ type: 'canvas', surface: s.id, canvas } satisfies ToPainterFromPage, [canvas]);
          this.canvases.set(s.id, c);
        }
        if (box.children[j] !== c) box.insertBefore(c, box.children[j] ?? null);
        if (whole) Object.assign(c.style, { left: `${s.x}px`, top: `${s.y}px`, width: `${s.width}px`, height: `${s.height}px`, transform: '' });
        else {
          const at = `translate(${toPixels(w.x + s.x, k)}px, ${toPixels(w.y + s.y, k)}px)`;
          Object.assign(c.style, { left: '0', top: '0', width: `${span(s.width, s.pw, k)}px`, height: `${span(s.height, s.ph, k)}px`, transformOrigin: '0 0', transform: `scale(${1 / k}) ${at}` });
        }
        seen.add(s.id);
      });
    });
    for (const [id, c] of this.canvases) {
      if (seen.has(id) || this.early.has(id)) continue;
      c.remove();
      this.canvases.delete(id);
      this.worker!.postMessage({ type: 'gone', surface: id } satisfies ToPainterFromPage);
    }
    for (const [id, box] of this.boxes) if (!boxes.has(id)) (box.remove(), this.boxes.delete(id));
    for (const [id, s] of this.shields) if (!windows.some((w) => w.id === id && w.blocked)) (s.remove(), this.shields.delete(id));
    if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.layout(windows);
    else if (!this.webwin && windows.some((w) => w.web)) this.webwin = this.loadWebWindows();
    this.shell?.layout(windows, snap);
    if (this.desktop) {
      this.desktop.layout(windows);
      // The keyboard a view of the desktop's gave back to the screen (a web window has it at the display): on into its iframe.
      if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.keyboard();
    }
    this.wake.want(windows.some((w) => w.info.inhibitsIdle === true));
    const timings = ((this.host as { h5boxLayouts?: { at: number; ms: number }[] }).h5boxLayouts ??= []);
    if (timings.push({ at: t0, ms: performance.now() - t0 }) > TIMINGS) timings.shift();
  }

  /** Over window `w` of the page's own, which a modal one is over (after its `box`): a press there brings that one forward (FromPage press: the display does so). */
  private shield(w: ScreenWindow, box: HTMLDivElement): void {
    let s = this.shields.get(w.id);
    if (!s) {
      s = document.createElement('div');
      s.className = 'window shield';
      this.own(s);
      s.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        this.send({ type: 'press', window: w.id, part: 0, ...this.where(ev) });
      });
      this.shields.set(w.id, s);
    }
    if (s.previousSibling !== box) box.after(s);
    Object.assign(s.style, { left: `${w.x}px`, top: `${w.y}px`, width: `${w.width}px`, height: `${w.height}px`, zIndex: box.style.zIndex, display: box.style.display });
  }

  /** The pointer left the clients' windows for a web window (once: until it moves over them again). */
  private leaveWindows(): void {
    if (Number.isNaN(this.pointer.x)) return;
    this.pointer = { x: NaN, y: NaN };
    this.send({ type: 'leave' });
  }

  /** A move with no button down over the frame of a web window or a file window: on none of the clients' windows (the display does not hit-test the page's own). */
  private overWeb(ev: PointerEvent): boolean {
    const web = this.webwin;
    if (this.buttons.size || !((web && !(web instanceof Promise) && web.over(ev)) || this.desktop?.over(ev))) return false;
    this.leaveWindows();
    return true;
  }

  /** Loads the web windows' content (webwin.js, next to this script) for the first layout that has one; then lays them out. */
  private async loadWebWindows(): Promise<void> {
    try {
      const { createWebWindows } = (await import(/* @vite-ignore */ new URL('webwin.js', import.meta.url).href)) as typeof import('./webwin.ts');
      if (this.gone) return;
      const web = createWebWindows({
        screen: this.root,
        shadow: this.shadow,
        box: (id) => this.boxes.get(id),
        call: this.call,
        send: (m) => this.send(m),
        leave: () => this.leaveWindows(),
        where: (ev) => this.where(ev),
        scale: () => this.output.scale,
        focused: () => this.focused(),
        focusScreen: () => this.takeKeyboard(),
        away: () => this.kb.away,
        inFrame: this.inFrame,
        giveBack: () => this.giveBack(),
        pressing: () => this.buttons.size > 0,
        relayout: () => {
          this.shell?.layout(this.windows);
          this.desktop?.layout(this.windows);
        },
        browserHost: this.browserHost,
      });
      this.webwin = web;
      this.shadow.adoptedStyleSheets = [...this.shadow.adoptedStyleSheets, web.sheet];
      this.layout(this.windows);
    } catch (err) {
      console.error(`[h5box] web windows could not be shown: webwin.js did not load: ${(err as Error)?.message ?? err}`);
    }
  }

  /**
   * The canvas of surface `id`, which a process's GPU worker draws (ToPage 'gpu'): made now, before its window is
   * shown (the process's WebGL context is made on it), and handed to the display for the worker; placed by layouts.
   */
  private gpuCanvas(id: number): HTMLCanvasElement {
    let c = this.canvases.get(id);
    if (c) return c;
    c = document.createElement('canvas');
    const canvas = c.transferControlToOffscreen();
    this.canvases.set(id, c);
    this.early.add(id);
    if (!this.gone) this.page.port1.postMessage({ type: 'canvas', surface: id, canvas } satisfies FromPage, [canvas]);
    return c;
  }

  /**
   * The cursor over the windows (the screen's; the shell's frames have their own): a name, or the client's image as a
   * PNG in a data: URL at its scale (a frame's policy allows data: images for it, frame/protocol.ts).
   */
  private cursor(c: ScreenCursor): void {
    if (typeof c === 'string') {
      this.root.style.cursor = c;
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = c.width;
    canvas.height = c.height;
    canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(c.rgba), c.width, c.height), 0, 0);
    const at = (v: number): number => Math.max(0, Math.round(v));
    this.root.style.cursor = `image-set(url(${canvas.toDataURL()}) ${c.scale}x) ${at(c.x)} ${at(c.y)}, default`;
  }

  crashWebWindows(): void {
    if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.crashAll();
  }

  async detach(): Promise<void> {
    if (this.gone) return;
    this.releaseAll();
    // Ahead of the detach, on the same way: the desktop's may not be sent once it is done (a process still to be killed).
    this.desktop?.detaching();
    try {
      await this.call('detach');
    } finally {
      this.remove();
    }
  }

  remove(): void {
    this.gone = true;
    this.kb.stop();
    this.wake.want(false);
    if (this.locked) this.root.ownerDocument.exitPointerLock();
    if (this.fullscreen) this.leaveFullscreen();
    for (const off of this.off.splice(0)) off();
    if (this.webwin && !(this.webwin instanceof Promise)) this.webwin.remove();
    this.desktop?.remove();
    this.shell?.remove();
    this.host.remove();
    this.worker?.terminate();
    this.page.port1.close();
  }
}
