// What the desktop tools use of a box's display (docs/agent.md 桌面工具): box.display here (boxDisplay), or a
// page's across a connection (remote/client.ts RemoteDisplay), which the page serves with boxDisplay
// (remote/serve.ts). Loaded with agent.js; the tools themselves (desktop.ts) only when first used.

import type { AppInfo } from '../display/apps.ts';
import type { Capture, DisplayInfo, InputEvent, InputOptions, Operator, WindowChange, WindowInfo } from '../display/index.ts';
import type { H5Box } from '../api/h5box.ts';
import { toolImage, type Resizer, type ToolImage } from './image.ts';
/** A picture's longer side at most, and its pixels: Claude's standard tier takes such images as they are (1568 px, 1568 patches of 28), OpenAI's `original` too. */
export const DESKTOP_MAX_SIDE = 1568;
export const DESKTOP_MAX_PIXELS = 1_150_000;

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
  /** The box's programs (box.display.apps(), docs/desktop.md), and starting one by its id (with files for %f, %F): its process's number. */
  apps(): Promise<AppInfo[]>;
  launch(id: string, options: { source: 'agent'; files?: string[] }): Promise<number>;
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
    writeClipboard: (text) => d.writeClipboard(text, { source: 'agent' }),
    apps: () => d.apps(),
    launch: (id, options) => d.launch(id, options),
    wait: (until, match, ms, signal) => waitWindows(d, until, match, ms, signal),
  };
}
