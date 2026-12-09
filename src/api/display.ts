// The box's display as the embedder drives it (docs/display.md): box.display.

import type { BrowserHostApi } from '../browser/host.ts';
import type { AppIcon, AppInfo, AppsOptions, IconOptions, LaunchOptions } from '../display/apps.ts';
import type { DesktopOptions, DesktopStrings } from '../display/desktop.ts';
import type { AgentActivity, Capture, DisplayInfo, DisplayOptions, FileAnswer, FileAsk, InputEvent, InputOptions, Operator, PickAnswer, PickFilter, PickKind, PickOptions, WebAsk, WindowChange, WindowInfo, WindowState } from '../display/index.ts';
import type { Screen, ScreenOptions } from '../display/page.ts';
import type { GpuStart } from '../gpu/protocol.ts';
import { E } from '../shared/errno.ts';
import { handedIfBlob } from '../shared/handoff.ts';
import { preloadModules, ScreenLoad, screenModules } from './display-load.ts';
import { H5BoxError, type KernelLink, type WorkerLink } from './link.ts';

export type { AgentActivity, Capture as DisplayCapture, DisplayInfo, DisplayOptions, InputEvent as DisplayInput, InputOptions as DisplayInputOptions, Operator as DisplayOperator, WindowChange, WindowInfo, WindowState };
export type { AppIcon, AppInfo, AppsOptions, DesktopOptions, DesktopStrings, IconOptions, LaunchOptions };
export type { FileAnswer, FileAsk, FileFilter } from '../display/index.ts';
export type { PickAnswer, PickFilter, PickKind, PickOptions };

/** What box.display.attach() takes: the screen's options, and which of the box's pages open in web windows (`web`). */
export interface AttachOptions extends ScreenOptions {
  web?: WebWindowOptions;
}

/** attach(el, { web }) (docs/desktop.md 网页窗口): which Link entries' pages of the box's own servers open in web windows. */
/** Answers a program's file chooser request (BoxDisplay.onFileAsk): the chosen paths, or a cancel. */
export type FileAskHandler = (ask: FileAsk, signal: AbortSignal) => FileAnswer | Promise<FileAnswer>;

export interface WebWindowOptions {
  /**
   * Whether Link entry `app`'s page (`url` as the entry has it, on the box's server at `port`) opens: true, it does. By default the box's pages open where the screen is in the
   * box's frame, and none where it is in this page (launch() is EACCES): there a page of the box's would be on this page's
   * origin. The embedder keeps it (a frame is not given it).
   */
  links?: (link: WebLink) => boolean | Promise<boolean>;
}

/** What WebWindowOptions.links is asked about: a Link entry's page. */
export type WebLink = { type: 'Link'; url: string; app: string; port: number };

/** Where the display goes on a page: this page (pageScreens), or the box's frame (api/frame.ts). */
export interface ScreenHost {
  attach(container: Element, options: ScreenOptions): Promise<DisplayInfo>;
  detach(): Promise<void>;
  /** Composites visible web and browser windows' DOM screenshots onto a display capture PNG (null if unchanged). */
  composite?(capture: Capture): Promise<Uint8Array | null>;
  /** Captures a single web or browser window's DOM as PNG (null if unavailable). */
  captureWindow?(window: WindowInfo, options?: { maxSide?: number; maxPixels?: number }): Promise<{ png: Uint8Array; width: number; height: number } | null>;
  /** Detaches and closes open web windows sharing the Portal renderer after an origin-wide browser crash. */
  crashWebWindows?(): void;
  /** Pre-starts one standby GPU worker during idle time after the desktop is ready (no-op if already warm or active). */
  warmGpu?(): void;
  /** The box is gone: what is on the page goes, without a word to the box. */
  remove(): void;
  /** Whether the screen is in this page's document (not in the box's frame). */
  readonly here: boolean;
}

/** An error of the display's own code (DisplayError, page.ts), with its errno, as the API's. */
function apiError(err: unknown): unknown {
  const errno = (err as { errno?: unknown })?.errno;
  return typeof errno === 'number' && !(err instanceof H5BoxError) ? new H5BoxError((err as Error).message, errno) : err;
}

/**
 * The display on this page: screen.js (the page's side, src/display/page.ts) is loaded from `base`, where h5box's
 * scripts are, when first attached, and starts its painter from display.worker.js there. The kernel's processes
 * that draw with OpenGL ES get their GPU workers (gpu.worker.js there, src/gpu) from this page too, attached or not.
 */
export function pageScreens(link: WorkerLink, base: URL, preload?: 'display' | 'desktop', browserHost?: () => Promise<BrowserHostApi>, onRemove?: () => void): ScreenHost {
  let screen: Screen | null = null;
  let busy = false;
  // BootOptions.preload: the first attach() finds its scripts and painter asked for already.
  let ahead: ScreenLoad | null = null;
  if (preload) {
    try {
      ahead = new ScreenLoad(base, preloadModules(preload));
    } catch {
      // Only a hint.
    }
  }
  const gpus = new Set<Worker>();
  let standbyGpu: Worker | null = null;
  let gpuRenderer: string | undefined;
  let removed = false;
  const dropStandby = (): void => {
    if (!standbyGpu) return;
    standbyGpu.terminate();
    standbyGpu = null;
  };
  const listenGpu = (worker: Worker): void => {
    // It posts 'closed' once it has finished and is closing itself; on error it may still be alive, so keep it for remove() to terminate (K18).
    worker.onmessage = (ev) => {
      if (ev.data === 'closed') gpus.delete(worker);
      else if (ev.data?.type === 'renderer' && typeof ev.data.renderer === 'string') gpuRenderer = ev.data.renderer;
    };
  };
  link.onGpu = (port) => {
    if (removed) return;
    let worker: Worker;
    if (standbyGpu) {
      worker = standbyGpu;
      standbyGpu = null;
      worker.onerror = null;
    } else {
      worker = new Worker(new URL('gpu.worker.js', base), { name: 'h5box-gpu' });
    }
    gpus.add(worker);
    listenGpu(worker);
    worker.postMessage({ type: 'gpu-port', port, ...(gpuRenderer && { renderer: gpuRenderer }) } satisfies GpuStart, [port]);
  };
  return {
    here: true,
    async attach(container, options) {
      if (screen || busy) throw new H5BoxError('EBUSY: box.display is attached to a page already: detach() first', E.BUSY);
      busy = true;
      let load: ScreenLoad | undefined;
      try {
        // The scripts and the painter's worker are asked for together (at boot() with `preload`, and now what it did
        // not name but these options want); attachScreen() then finds them there.
        load = ahead ?? new ScreenLoad(base, screenModules(options));
        ahead = null;
        const { attachScreen } = await load.modules.with(screenModules(options));
        const own = load;
        const attached = await attachScreen(container, (op, ...args) => link.call('display', op, ...args), () => own.takeWorker(), options, undefined, browserHost);
        if (removed) {
          attached.remove();
          return attached.info;
        }
        screen = attached;
        return screen.info;
      } catch (err) {
        load?.discard();
        throw apiError(err);
      } finally {
        busy = false;
      }
    },
    async detach() {
      dropStandby();
      const s = screen;
      screen = null;
      await s?.detach();
    },
    composite(capture) {
      return screen ? screen.composite(capture).catch(() => null) : Promise.resolve(null);
    },
    captureWindow(window, options) {
      return screen ? screen.captureWindow(window, options).catch(() => null) : Promise.resolve(null);
    },
    crashWebWindows() {
      screen?.crashWebWindows();
    },
    warmGpu() {
      if (removed || standbyGpu || gpus.size > 0) return;
      try {
        const worker = new Worker(new URL('gpu.worker.js', base), { name: 'h5box-gpu' });
        standbyGpu = worker;
        listenGpu(worker);
        worker.onerror = () => {
          if (standbyGpu === worker) standbyGpu = null;
          worker.terminate();
        };
        if (!gpuRenderer) worker.postMessage({ type: 'gpu-probe' } satisfies GpuStart);
      } catch {
        // Only an idle hint.
      }
    },
    remove() {
      removed = true;
      screen?.remove();
      screen = null;
      ahead?.discard();
      ahead = null;
      dropStandby();
      for (const w of gpus) w.terminate();
      gpus.clear();
      onRemove?.();
    },
  };
}

interface BrowserLinkPolicy {
  canOpenLinks(): { ok: boolean; reason?: string };
  allowLink(url: string, port: number): Promise<{ allowed: boolean; reason?: string }>;
}

const browserPolicies = new WeakMap<BoxDisplay, BrowserLinkPolicy>();

/** @internal Accesses BoxDisplay's web.links policy for the in-box browser Page Host. */
export function browserLinkPolicy(display: BoxDisplay): BrowserLinkPolicy {
  return (
    browserPolicies.get(display) ?? {
      canOpenLinks: () => ({ ok: false, reason: 'no page is attached to this box' }),
      allowLink: async () => ({ allowed: false, reason: 'no page is attached to this box' }),
    }
  );
}

/**
 * After the desktop is ready and painted, pre-warms fresh process workers (up to 4) and a standby
 * GPU worker during the idle window (e.g. while the splash fades out) so first-screen paint is
 * never delayed, warmup finishes before the user launches an app, and idle workers sleep at 0 CPU.
 */
function scheduleIdleWarm(run: () => void): () => void {
  let idleId: number | null = null;
  let active = true;
  const fire = (): void => {
    idleId = null;
    if (!active) return;
    active = false;
    run();
  };
  const timer = setTimeout(() => {
    if (!active) return;
    if (typeof requestIdleCallback === 'function') idleId = requestIdleCallback(fire, { timeout: 2000 });
    else fire();
  }, 40);
  return () => {
    active = false;
    clearTimeout(timer);
    if (idleId !== null) {
      const id = idleId;
      idleId = null;
      if (typeof cancelIdleCallback === 'function') {
        try {
          cancelIdleCallback(id);
        } catch {
          // Test harnesses may stub requestIdleCallback with setTimeout while keeping cancelIdleCallback real.
          clearTimeout(id);
        }
      }
    }
  };
}

export class BoxDisplay {
  /** null: a lite box, which has none. */
  private readonly link: KernelLink | null;
  /** The environment programs the embedder starts get (H5Box.env). */
  private readonly env: () => Record<string, string>;
  /** null: no page to show it on (Node). */
  private readonly screens: ScreenHost | null;
  /** Who hears of the windows as they change (onWindows), and of who operates the seat (onOperator). */
  private listeners: ((windows: WindowInfo[]) => void)[] = [];
  private operatorListeners: ((operator: Operator) => void)[] = [];
  /** Who hears of the applications as they change (onApps), with the language each wants them in. */
  private appListeners: { listener: (apps: AppInfo[]) => void; options: AppsOptions }[] = [];
  /** Where the box's portals are (/__portal__/<box>/ on their origin), once box.enablePortals() made them (null: not yet). */
  private readonly portalBase: () => string | null;
  /** The screen attach() put on a page, with its web.links (which Link entries' pages open in web windows); null on none. */
  private shown: { links: WebWindowOptions['links'] } | null = null;
  /** The attach() and detach() still going on. */
  private changing: Promise<unknown> = Promise.resolve();
  /** Who answers the programs' file choosers (onFileAsk), and the asks it has not answered, each with what says it is void. */
  private fileHandler: FileAskHandler | null = null;
  private readonly fileAsks = new Map<number, AbortController>();

  constructor(link: KernelLink | null, env: () => Record<string, string>, screens: ScreenHost | null = null, portalBase: () => string | null = () => null) {
    this.link = link;
    this.env = env;
    this.screens = screens;
    this.portalBase = portalBase;
    browserPolicies.set(this, {
      canOpenLinks: (): { ok: boolean; reason?: string } => {
        if (!this.screens) return { ok: false, reason: 'no page is attached to this box' };
        if (!this.screens.here) return { ok: true };
        if (this.shown?.links) return { ok: true };
        return { ok: false, reason: "the screen is in this page, where box pages open only if attach(el, { web: { links } }) lets them" };
      },
      allowLink: async (url: string, port: number): Promise<{ allowed: boolean; reason?: string }> => {
        const screens = this.screens;
        if (!screens) return { allowed: false, reason: 'no page is attached to this box' };
        let c: unknown;
        do await (c = this.changing);
        while (c !== this.changing);
        const links = this.shown?.links;
        if (!links) {
          if (!screens.here) return { allowed: true };
          return { allowed: false, reason: "the screen is in this page, where box pages open only if attach(el, { web: { links } }) lets them" };
        }
        try {
          const yes = (await links({ type: 'Link', url, app: 'h5box-browser', port })) === true;
          return yes ? { allowed: true } : { allowed: false, reason: "attach()'s web.links does not let this address open" };
        } catch (err) {
          return { allowed: false, reason: String((err as Error)?.message ?? err) };
        }
      },
    });
  }

  private call<T>(op: string, ...args: unknown[]): Promise<T> {
    if (!this.link) return Promise.reject(new H5BoxError(`EOPNOTSUPP: box.display.${op}() is not available in a lite box, which has no kernel (docs/lite.md)`, E.OPNOTSUPP));
    return this.link.call<T>('display', op, ...args);
  }

  /**
   * Starts the display (again: resolves the same, or EBUSY for other options): clients may connect to `socket`
   * from now on, and programs started from now on get XDG_RUNTIME_DIR and WAYLAND_DISPLAY (H5Box.env).
   */
  async enable(options: DisplayOptions = {}): Promise<DisplayInfo> {
    const info = await this.call<DisplayInfo>('enable', options);
    Object.assign(this.env(), info.env);
    if (this.listeners.length) this.watch(true);
    if (this.appListeners.length) this.watchApps(true);
    if (this.operatorListeners.length) this.watchOperator(true);
    if (this.fileHandler) this.watchFileAsks(true);
    return info;
  }

  /** The display as it is now: as enable() answered, with the output as it is (attached: the page's). */
  info(): Promise<DisplayInfo> {
    return this.call('info');
  }

  /** The windows on the output, bottom to top. */
  windows(): Promise<WindowInfo[]> {
    return this.call('windows');
  }

  /** A PNG of the output, or of one window (`window`: its id). */
  async screenshot(options: { window?: number } = {}): Promise<Uint8Array> {
    if (this.shown && this.screens?.composite) return (await this.capture(options)).png;
    return this.call('screenshot', options);
  }

  /**
   * A picture as screenshot() takes it, or of a `region` of the output (output pixels), scaled down to at most
   * `maxSide` pixels a side and `maxPixels` pixels if larger, with the output and the windows as they were when it
   * was drawn: what its pixels are on the output (`area`). An agent's coordinates on it are worked out from these.
   */
  async capture(options: { window?: number; region?: { x: number; y: number; width: number; height: number }; maxSide?: number; maxPixels?: number } = {}): Promise<Capture> {
    if (options.window !== undefined) {
      try {
        return await this.call<Capture>('capture', options);
      } catch (err) {
        if ((err as { errno?: unknown })?.errno === E.OPNOTSUPP && this.shown && this.screens?.captureWindow) {
          const [windows, info] = await Promise.all([this.windows(), this.info()]);
          const w = windows.find((x) => x.id === options.window);
          if (w && (w.kind === 'web' || w.kind === 'browser') && w.width > 0 && w.height > 0) {
            const got = await this.screens.captureWindow(w, { maxSide: options.maxSide, maxPixels: options.maxPixels });
            if (got) {
              return {
                png: got.png,
                width: got.width,
                height: got.height,
                area: { x: w.x, y: w.y, width: w.width, height: w.height },
                output: { width: info.width, height: info.height, scale: info.scale },
                windows,
              };
            }
          }
        }
        throw err;
      }
    }
    const c = await this.call<Capture>('capture', options);
    if (this.shown && this.screens?.composite && c.windows.some((w) => w.state !== 'minimized' && (w.kind === 'web' || w.kind === 'browser'))) {
      const png = await this.screens.composite(c);
      if (png) return { ...c, png };
    }
    return c;
  }

  /**
   * Pointer, button, wheel and key events, in order, as a page's input would come; and an input method's `text` and
   * `preedit`, for the program with the keyboard's enabled text input (zwp_text_input_v3; without one, `text` is typed
   * key by key and `preedit` is EINVAL).
   */
  input(events: InputEvent[], options?: InputOptions): Promise<void> {
    // Dropped files go to the kernel handed over (shared/handoff.ts); the kernel checks the rest.
    const handed = (e: InputEvent): InputEvent =>
      e?.type === 'drop' && Array.isArray(e.files)
        ? { ...e, files: e.files.map((f) => (f instanceof Blob ? handedIfBlob(f) : f && typeof f === 'object' ? { ...f, blob: handedIfBlob(f.blob) } : f)) }
        : e;
    return this.call('input', Array.isArray(events) ? events.map(handed) : events, ...(options === undefined ? [] : [options]));
  }

  /** Asks a window's program to close it (xdg_toplevel.close); `options` as input()'s. */
  close(window: number, options?: InputOptions): Promise<void> {
    return this.call('close', window, ...(options === undefined ? [] : [options]));
  }

  /**
   * Changes a window as a shell does (WindowChange: raise and focus it, its state, its place, the size asked of its
   * program). ENOENT for no such window, EINVAL for a change that is none.
   */
  update(window: number, change: WindowChange, options?: InputOptions): Promise<void> {
    return this.call('update', window, change, ...(options === undefined ? [] : [options]));
  }

  /**
   * Who is operating the display's seat: the user (on the page: holding a key or button, or within the quiet time
   * after their input), an agent (input(), update() and close() with `source: 'agent'`, within its idle time), or
   * neither; where the agent put the pointer; how long an agent's input waits (docs/display.md 输入的来源与仲裁).
   */
  operator(): Promise<Operator> {
    return this.call('operator');
  }

  /** Sticky-pauses agent control (releasing any keys or buttons the agent held); only the embedder may call it. */
  pauseAgent(by?: 'user' | 'embedder'): Promise<void> {
    return this.call('pauseAgent', ...(by === undefined ? [] : [by]));
  }

  /** Resumes sticky-paused agent control immediately with no quietMs residue; only the embedder may call it. */
  resumeAgent(): Promise<void> {
    return this.call('resumeAgent');
  }

  /** Sets or clears high-level agent activity on operator() (auto-expires after idleMs); only the embedder may call it. */
  setAgentActivity(activity: AgentActivity | null): Promise<void> {
    return this.call('setAgentActivity', activity);
  }

  /** Calls `listener` with operator() each time who operates, the agent's pointer or the user's holding changes; returns what stops it. */
  onOperator(listener: (operator: Operator) => void): () => void {
    this.operatorListeners.push(listener);
    if (this.operatorListeners.length === 1) this.watchOperator(true);
    return () => {
      const n = this.operatorListeners.length;
      this.operatorListeners = this.operatorListeners.filter((l) => l !== listener);
      if (n && !this.operatorListeners.length) this.watchOperator(false);
    };
  }

  private watchOperator(on: boolean): void {
    if (this.link) this.link.call('display', 'watchOperator', on).catch(() => {});
  }

  /** @internal Who operates the seat changed (ServiceEvent 'operator'). */
  deliverOperator(operator: Operator): void {
    for (const l of this.operatorListeners) l(operator);
  }

  /**
   * The text of the box's clipboard (the selection a program set, or writeClipboard()'s): null if there is none or
   * it has no text. A program's is read from it: ETIMEDOUT if it writes nothing for 5 s, EFBIG past 16 MiB. With a
   * `type` (a MIME type: 'image/png'), its bytes as that type: null if it offers none (EFBIG past 64 MiB).
   */
  readClipboard(): Promise<string | null>;
  readClipboard(type: string): Promise<Uint8Array | null>;
  readClipboard(type?: string): Promise<string | Uint8Array | null> {
    return this.call('readClipboard', type);
  }

  /**
   * Makes `data` the box's clipboard, which the program with the keyboard is offered (and others as they get it):
   * text, offered as the text types; or bytes by type ({ 'image/png': bytes }: a Uint8Array, a Blob, or text as UTF-8),
   * offered as those types alone. EINVAL for anything else.
   */
  writeClipboard(data: string | Record<string, Uint8Array | Blob | string>, options?: InputOptions): Promise<void> {
    // Blobs go to the kernel handed over (shared/handoff.ts); the kernel checks the rest.
    const handed = data && typeof data === 'object' && Object.getPrototypeOf(data) === Object.prototype ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, handedIfBlob(v)])) : data;
    return this.call('writeClipboard', handed, ...(options === undefined ? [] : [options]));
  }

  /**
   * Calls `listener` with the windows, as windows() gives them, each time they change (a window comes, goes, moves,
   * is resized, focused, retitled or changes state); returns what stops it. A lite box has no windows to tell of.
   */
  onWindows(listener: (windows: WindowInfo[]) => void): () => void {
    this.listeners.push(listener);
    if (this.listeners.length === 1) this.watch(true);
    return () => {
      const n = this.listeners.length;
      this.listeners = this.listeners.filter((l) => l !== listener);
      if (n && !this.listeners.length) this.watch(false);
    };
  }

  /** Asks the display to send its windows as they change, or to stop (before enable(): from enable() on). */
  private watch(on: boolean): void {
    if (this.link) this.link.call('display', 'watch', on).catch(() => {});
  }

  /** @internal The windows changed (ServiceEvent 'windows'). */
  deliver(windows: WindowInfo[]): void {
    for (const l of this.listeners) l(windows);
  }

  /**
   * The applications of the box (docs/desktop.md): the desktop entries in the applications directories
   * (~/.local/share, /usr/local/share, /usr/share; the first of an id wins) and the launchers in ~/Desktop, by id. Names
   * in `lang` where the entries have them.
   */
  apps(options: AppsOptions = {}): Promise<AppInfo[]> {
    return this.call('apps', options);
  }

  /**
   * The picture of an icon (a name in the icon theme, an absolute path, or an application's id for its Icon), at
   * about `size` pixels: PNG or SVG, to be shown as an image; null if there is none.
   */
  icon(name: string, options: IconOptions = {}): Promise<AppIcon | null> {
    return this.call('icon', name, options);
  }

  /**
   * Starts application `id` (its Exec, not through a shell; in foot where Terminal=true), with `files` or `uris` for
   * its field codes: resolves with the process id once it has started. A Link to a page of the box's own server opens
   * in a web window instead (docs/desktop.md 网页窗口): resolves with the window's id (WindowInfo.id; it has no process). ENOENT for no such application or program;
   * EOPNOTSUPP for a Link to another address, or a web window without a page or without the Portal
   * (box.enablePortals()); EACCES for one attach()'s web.links does not let open.
   */
  launch(id: string, options: LaunchOptions = {}): Promise<number> {
    return this.call('launch', id, options);
  }

  /**
   * Opens a file window of the desktop's (docs/desktop.md 文件窗口) on directory `path` of the box (the home directory by
   * default): a window of the shell's own, in the stack with the programs' (windows() has it with kind 'files' and its
   * `path`; update() and close() take it). Resolves with its id. EOPNOTSUPP unless the display is attached with a
   * desktop (attach(el, { desktop })); ENOENT, ENOTDIR; EAGAIN past 16 web and file windows. `''`: This PC, the
   * overview of the box's storage (its `path` is '' while it shows that).
   */
  openFiles(path?: string): Promise<number> {
    return this.call('openFiles', ...(path === undefined ? [] : [path]));
  }

  /**
   * The desktop's file chooser (docs/desktop.md 选择框): asks the user for files to open (`kind: 'open'`, several with
   * `multiple`), a file to save as ('save'), or a folder ('folder'), in a window of the shell's own (windows() has it
   * with kind 'picker'), modal over window `window` where it is given. Resolves with `{ paths, filter }` (paths in the
   * box; filter: the index of the filter chosen last) or `{ cancel: true }` (closed, Escape, its owner window gone,
   * detach()). The chooser itself makes and changes nothing. EINVAL naming a part of the options that is wrong (UTF-8
   * bytes: title, acceptLabel, a filter's name and app 1024, currentName 255, currentFolder 4096, a pattern or type 255;
   * 256 filters of 256 patterns and 256 types); ENOENT for no window `window`, EBUSY for one that has a modal one
   * already; EOPNOTSUPP unless the display is attached with a desktop; EAGAIN past 16 windows of the shell's own.
   *
   * The answer may come from the box, not from the user's hand: in frame mode on Firefox and WebKit a page of the box
   * can answer the chooser, and in page mode a page of the box can work the embedding page anyway. Take its paths as
   * data the box gave before acting on them. update() (and the agent's desktop_* tools) still move, resize and make
   * fullscreen an owner the chooser is over, and the chooser stays where it is: what a program does is not the modal's
   * to stop, only what the user does. Minimized and shown again they go together, either way (the taskbar, update(),
   * desktop_*): no owner left shown that the user cannot use.
   */
  pick(options: Partial<PickOptions> & Pick<PickOptions, 'kind'>): Promise<PickAnswer> {
    return this.call('pick', options);
  }

  /**
   * Says that process `pid` is one an agent started (`source: 'agent'`; launch() with it says so itself): while the user
   * operates, the new windows of it and of what it starts (not of what is typed on a terminal) take neither the keyboard
   * nor the top of the stack (docs/display.md 输入的来源与仲裁). Nothing for a process that is no more.
   */
  started(pid: number, options: { source: 'agent' }): Promise<void> {
    return this.call('started', pid, options);
  }

  /**
   * @internal Does a Link entry's page of the box's own server open in a web window, and where
   * (ServiceEvent webAsk)? attach()'s web.links says whether, else: where the screen is in the box's frame it does, where
   * it is in this page it does not (its page would be on this page's origin); it opens through the Portal
   * (box.enablePortals() first).
   */
  answerLink(ask: WebAsk): void {
    const screens = this.screens;
    // No page (Node): web windows cannot be; there is nothing to ask.
    if (!screens) return;
    const answer = async (): Promise<{ url: string }> => {
      // The display asks as soon as it has the screen, and until it has none: the answer is of the screen that an
      // attach() or detach() still going on ends with (its web.links, not what a frame does without one).
      let c: unknown;
      do await (c = this.changing);
      while (c !== this.changing);
      const shown = this.shown;
      if (!shown) throw new H5BoxError(`EOPNOTSUPP: ${ask.app}: ${ask.url} opens in a web window, and the display is on no page`, E.OPNOTSUPP);
      const links = shown.links;
      const link: WebLink = { type: 'Link', url: ask.url, app: ask.app, port: ask.port };
      const yes = links ? (await links(link)) === true : !screens.here;
      if (shown !== this.shown) throw new H5BoxError(`EACCES: ${ask.app}: ${ask.url}: the display was taken off the page while web.links was asked`, E.ACCES);
      if (!yes) {
        const why = links ? "attach()'s web.links does not let it open" : "the screen is in this page, where it opens only if attach(el, { web: { links } }) lets it: its page would be on this page's origin";
        throw new H5BoxError(`EACCES: ${ask.app}: ${ask.url}: ${why}`, E.ACCES);
      }
      const portal = this.portalBase();
      if (portal === null) throw new H5BoxError(`EOPNOTSUPP: ${ask.app}: ${ask.url} is a page of the box's own server, which opens through the Portal: box.enablePortals() first`, E.OPNOTSUPP);
      return { url: `${portal}${ask.port}${ask.path}` };
    };
    void answer()
      .catch((err: unknown) => ({ error: String((err as Error)?.message ?? err), errno: (err as { errno?: number })?.errno ?? E.ACCES }))
      .then((reply) => this.link?.call('display', 'webAnswer', ask.ask, reply).catch(() => {}));
  }

  /**
   * Answers the file choosers the box's programs ask for through the session bus's portal (docs/display.md 会话总线与
   * portal), while the display is on a page: `handler` is called with each request (FileAsk) and a signal that aborts
   * when it is void (the program closed it or ended, the page went), and answers with the chosen paths in the box (and
   * the filter chosen, an index of ask.filters) or `{ cancel: true }`; a throw, or an answer that is neither (paths not
   * absolute, with NUL, or more than one where one was asked for), is a cancel. Without a handler (or under Node, where
   * the display is on no page), the programs are told at once that there is none and use their own dialogs. No time
   * limit: the user may be choosing. Returns what stops it; EBUSY while another handler answers.
   */
  onFileAsk(handler: FileAskHandler): () => void {
    if (typeof handler !== 'function') throw new H5BoxError('EINVAL: box.display.onFileAsk(): the handler is not a function', E.INVAL);
    if (this.fileHandler) throw new H5BoxError('EBUSY: box.display.onFileAsk(): another handler answers the file choosers', E.BUSY);
    this.fileHandler = handler;
    this.watchFileAsks(true);
    return () => {
      if (this.fileHandler !== handler) return;
      this.fileHandler = null;
      this.watchFileAsks(false);
      for (const c of this.fileAsks.values()) c.abort();
      this.fileAsks.clear();
    };
  }

  private watchFileAsks(on: boolean): void {
    if (this.link) this.link.call('display', 'watchFileAsks', on).catch(() => {});
  }

  /** @internal A program asks for a file chooser (ServiceEvent fileAsk): the handler answers (display call fileAnswer). */
  answerFile(event: FileAsk & { type?: unknown }): void {
    const { type: _, ...ask } = event;
    const handler = this.fileHandler;
    const control = new AbortController();
    this.fileAsks.set(ask.ask, control);
    void Promise.resolve()
      .then(() => {
        if (!handler) throw new Error('no handler');
        return handler(ask, control.signal);
      })
      .catch((): FileAnswer => ({ cancel: true }))
      .then((answer) => {
        if (control.signal.aborted) return;
        this.fileAsks.delete(ask.ask);
        this.link?.call('display', 'fileAnswer', ask.ask, answer).catch(() => {});
      });
  }

  /** @internal File ask `ask` is void (ServiceEvent fileAskGone). */
  fileAskGone(ask: number): void {
    this.fileAsks.get(ask)?.abort();
    this.fileAsks.delete(ask);
  }

  /**
   * Calls `listener` with the applications, as apps(options) gives them, each time they change (an entry or a
   * launcher added, changed or removed; a mount): changes close together come as one. Returns what stops it.
   */
  onApps(listener: (apps: AppInfo[]) => void, options: AppsOptions = {}): () => void {
    const entry = { listener, options: { ...options } };
    this.appListeners.push(entry);
    if (this.appListeners.length === 1) this.watchApps(true);
    return () => {
      const n = this.appListeners.length;
      this.appListeners = this.appListeners.filter((e) => e !== entry);
      if (n && !this.appListeners.length) this.watchApps(false);
    };
  }

  /** Asks the display to say when its applications change, or to stop (before enable(): from enable() on). */
  private watchApps(on: boolean): void {
    if (this.link) this.link.call('display', 'watchApps', on).catch(() => {});
  }

  /** @internal The applications changed (ServiceEvent 'apps'): each listener gets them in its language. */
  deliverApps(): void {
    const byLang = new Map<string | undefined, Promise<AppInfo[]>>();
    for (const { listener, options } of this.appListeners) {
      let list = byLang.get(options.lang);
      if (!list) byLang.set(options.lang, (list = this.apps(options)));
      list.then(listener, () => {});
    }
  }

  /** Cancels a pending post-desktop idle warmup timer/callback. */
  private cancelIdleWarm: (() => void) | null = null;
  /** True after remove() (box shutdown): guards against late attach() resolutions scheduling idle warmup. */
  private removed = false;

  /**
   * Shows the display in `container`, an element of this page, which it fills (give it a size): each window is a
   * canvas there, its input goes to the windows. The output follows the element's size, in CSS pixels times
   * `scale` (devicePixelRatio in 120ths, 1 to 4, unless given). The default shell frames the windows and lists them in
   * a panel, unless `shell: false`; a copy in the box goes to the system's clipboard and a paste there into the box,
   * in the user's gestures, unless `clipboard: false`. Resolves with the output as it is then. ENODEV before
   * enable(), EBUSY while attached, EOPNOTSUPP where there is no page (Node, a lite box).
   */
  attach(container: Element, options: AttachOptions = {}): Promise<DisplayInfo> {
    if (!this.link) return this.call('attach');
    if (!this.screens) return Promise.reject(new H5BoxError('EOPNOTSUPP: box.display.attach() needs a page to show the display on: under Node it has none (box.display.screenshot() works everywhere)', E.OPNOTSUPP));
    if (container?.nodeType !== 1) return Promise.reject(new H5BoxError('EINVAL: box.display.attach(): the container is not an element', E.INVAL));
    const { web, ...screen } = options ?? {};
    const links = web?.links;
    if (web !== undefined && (typeof web !== 'object' || web === null || (links !== undefined && typeof links !== 'function'))) {
      return Promise.reject(new H5BoxError('EINVAL: box.display.attach(): web is not { links?: a function }', E.INVAL));
    }
    // Which pages open stays with the embedder (a function would not go into a frame); the screen has the rest.
    return this.change(
      this.screens.attach(container, screen).then((info) => {
        if (this.removed) return info;
        this.shown = { links };
        if (screen.desktop) {
          this.cancelIdleWarm?.();
          this.cancelIdleWarm = scheduleIdleWarm(() => {
            this.cancelIdleWarm = null;
            if (this.removed || !this.shown || !this.link) return;
            this.link.call('warmWorkers', 4).catch(() => {});
            this.screens?.warmGpu?.();
          });
        }
        return info;
      }),
    );
  }

  /** An attach() or detach() going on: asks about Link pages wait for it (answerLink()). */
  private change<T>(op: Promise<T>): Promise<T> {
    this.changing = Promise.allSettled([this.changing, op]);
    return op;
  }

  /** Takes the display off the page: headless again, with the output enable() gave. */
  detach(): Promise<void> {
    if (!this.link) return this.call('detach');
    if (!this.screens) return Promise.reject(new H5BoxError('EOPNOTSUPP: box.display.detach(): under Node the display has no page', E.OPNOTSUPP));
    this.cancelIdleWarm?.();
    this.cancelIdleWarm = null;
    return this.change(
      this.screens.detach().then(() => {
        this.cancelIdleWarm?.();
        this.cancelIdleWarm = null;
        this.shown = null;
      }),
    );
  }

  /** @internal The box is gone: what is on the page goes. */
  remove(): void {
    this.removed = true;
    this.cancelIdleWarm?.();
    this.cancelIdleWarm = null;
    this.shown = null;
    this.screens?.remove();
  }
}
