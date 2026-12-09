// A box on an origin of its own: messages between the embedding page and the
// frame page (frame.ts), and the frame's Content-Security-Policy.
//
//   frame → parent (window):  { type: FRAME_HELLO }, as soon as it runs
//   parent → frame (window):  FrameStart, with two MessagePorts:
//     [0] the kernel's: the frame hands it to its kernel worker, which then
//         takes calls on it and sends results and events back (api/link.ts);
//     [1] the frame's own: FrameRequest → FrameReply.

import type { WorkerReuse } from '../kernel/workerpool.ts';
import type { NetworkBoot } from '../api/link.ts';
import type { CaptureRequest } from '../portal/protocol.ts';
import type { Capture, DisplayInfo, WindowInfo } from '../display/display.ts';
import type { ScreenOptions } from '../display/page.ts';

/** Type of the frame's first message, and of the embedder's answer. */
import type { BoxLimits } from '../kernel/limits.ts';
import type { AuditOptions } from '../kernel/audit.ts';
import type { Arm64CacheOption } from '../kernel/platform.ts';
export const FRAME_HELLO = 'h5box-frame';

/** What the embedder tells the kernel at boot (api/link.ts BootMessage, less what the frame decides). */
export interface FrameBoot {
  hostname?: string;
  trace?: boolean;
  network?: NetworkBoot;
  jsExecutables?: boolean;
  arm64?: boolean | { jit?: boolean; cache?: boolean | Arm64CacheOption; memoryMaxBytes?: number };
  workerReuse?: boolean | WorkerReuse;
  fileLeases?: boolean;
  memory?: number;
  imageCacheBytes?: number;
  limits?: BoxLimits;
  audit?: boolean | AuditOptions;
  webcodecs?: boolean;
  serial?: boolean;
  /** More URLs that programs in the box may connect to (FrameOptions.connect). */
  connect: string[];
  /** BootOptions.preload: the frame asks for the display's scripts ahead of the embedder's attach(). */
  preload?: 'display' | 'desktop';
  /** 'lite': without shared memory, the frame starts a lite box's worker instead of refusing (BootOptions.fallback). */
  fallback?: 'lite';
}

/** The frame's first message; `persist`, `serial`, `agentHandoff`: it takes those requests/options (a frame.js older than h5box.js does not say so). */
export interface FrameHello {
  type: typeof FRAME_HELLO;
  persist?: true;
  serial?: true;
  agentHandoff?: true;
}

export interface FrameStart {
  type: typeof FRAME_HELLO;
  boot: FrameBoot;
}

export type FrameRequest =
  /**
   * Serve the portals of box `box` (H5Box.id) with the frame's service worker; with `csp`, which the worker adds to
   * every response (PortalOptions.csp: in its URL, one per origin, the latest call's).
   */
  | { type: 'portals'; id: number; box: string; csp?: string }
  /**
   * Hand `request` (box.capturePortal()) to the frame's service worker, with the MessagePort that comes with this
   * message: the document of the box holding its mark answers the embedder there (CaptureReply).
   */
  | { type: 'capture'; request: CaptureRequest }
  /** Are you there? The frame's main thread answers at once, whatever its kernel does (api/frame.ts watchFrame). */
  | { type: 'ping' }
  /** box.display.attach(), detach(), and DOM capture compositing for web/browser windows (docs/display.md). */
  | { type: 'display'; id: number; op: 'attach' | 'detach'; options?: ScreenOptions }
  | { type: 'display'; id: number; op: 'composite'; capture: Capture }
  | { type: 'display'; id: number; op: 'captureWindow'; window: WindowInfo; maxSide?: number; maxPixels?: number }
  /** box.persistStorage(): navigator.storage.persist() in the frame's document, whose origin keeps the box's storage. */
  | { type: 'persist'; id: number }
  /**
   * box.serial.request(): the frame's document asks the user for a serial port, in a gesture of its own: it shows a
   * bar with a button (serial.page.js) and opens the browser's chooser from that, with `options`.
   */
  | { type: 'serial'; id: number; options?: unknown }
  /**
   * While the display is shown: the keyboard went to an element of the embedder's page (`page`: web windows' pages may
   * not take it then, docs/desktop.md 网页窗口), or from there into the frame (`frame`: the frame answers `taken` if the
   * screen did not take it since, a page of the box's did). `seq` marks each focus epoch on the embedder's page so early
   * or late `taken` notices match only the epoch they came from. A frame.js older than h5box.js does nothing with either.
   * `now` and `at`: the embedder's `performance.now()` when it sent the word and when the user's gesture it tells of
   * (`to: 'page'`) happened, which the frame sets against its own press (`WordClock`, display/page.ts): words come in
   * the order they were sent, not the order the user acted in. Without them (an h5box.js older than frame.js) the frame
   * goes by the order the words came in.
   */
  | { type: 'keyboard'; to: 'page' | 'frame'; seq?: number; at?: number; now?: number };

export type FrameReply =
  /**
   * `csp`: the policy the frame's service worker says it adds to the portals' responses, which the embedder checks;
   * `worker`: it is the worker's word. A frame.js older than h5box.js has neither, or adds the policy itself (no
   * `worker`), which a page of the box gets around (docs/architecture.md, Portal: 信任模型). `errno`: the error's.
   * `capture`: the frame and its service worker take capture requests (older ones do not say so).
   */
  | { type: 'done'; id: number; error?: string; errno?: number; csp?: string; worker?: true; capture?: true }
  /** The frame's service worker adds `csp` (null: none) instead of what box `box` asked for: a later call on its origin gave it. */
  | { type: 'replaced'; box: string; csp: string | null }
  /** What the port the user chose says of itself (SerialPort.getInfo()), or the chooser's error, its name first (NotFoundError: none chosen). */
  | { type: 'serial'; id: number; port?: unknown; error?: string; errno?: number }
  /** The kernel worker reported an error (as a Worker's "error" event does). */
  | { type: 'failed'; message: string }
  | { type: 'pong' }
  /** How a display request went: the output once attached, DOM capture PNG bytes, or the error. */
  | { type: 'display'; id: number; info?: DisplayInfo; png?: Uint8Array; width?: number; height?: number; error?: string; errno?: number }
  /** The browser's answer to a persist request, or its error. */
  | { type: 'persisted'; id: number; persisted?: boolean; error?: string; errno?: number }
  /**
   * The keyboard and the embedder's page: `away`, the frame heard it went there (it speaks this); `taken`, a page of the
   * box's took it by itself: back to the element it came from (`seq`: the embedder's focus epoch it applies to; none:
   * the serial bar let it go with no screen: unheard, the embedder listens with one only). Older h5box.js ignore these.
   */
  | { type: 'keyboard'; is: 'away' | 'taken'; seq?: number };

/**
 * A URL as a CSP source expression: http(s) and ws(s) only, without query
 * or fragment. A path that ends in "/" allows everything below it; any other
 * path allows that resource alone.
 */
export function cspSource(url: string): string {
  const u = new URL(url);
  if (!/^(https?|wss?):$/.test(u.protocol) || u.username || u.password) {
    throw new TypeError(`not an endpoint the frame can allow: ${url}`);
  }
  // A policy is split at ";" and ",", and quotes mark keywords: percent-encode them.
  const path = u.pathname.replace(/[;,']/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${u.protocol}//${u.host}${path}`;
}

/**
 * The Content-Security-Policy that the frame puts in force before it starts
 * its kernel worker. Every worker in the frame is started from a blob: URL
 * and inherits it, so programs in the box (JavaScript ones too) can connect
 * to the frame's own origin and to `connect` (the Wisp gateway, anything the
 * embedder listed), and nowhere else. They may evaluate code and compile
 * WebAssembly, but load scripts only from the frame's origin, and start
 * workers only from blob: URLs, which inherit this policy (a worker loaded
 * from a URL would get the policy of that response instead). The one URL
 * besides is the portal service worker's script, which the frame registers
 * and which does nothing when started as a dedicated worker. Images may also
 * be data: URLs, which load nothing: the display's cursors that programs draw
 * (display/page.ts).
 */
export function framePolicy(serviceWorker: string, connect: string[], sources: string[] = []): string {
  return [
    "default-src 'self'",
    "img-src 'self' data:",
    "script-src 'self' blob: 'unsafe-eval' 'wasm-unsafe-eval'",
    `worker-src blob: ${cspSource(serviceWorker)}`,
    ["connect-src 'self'", ...connect.map(cspSource), ...sources].join(' '),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/**
 * What the fetch network needs the policy to allow (the requests the
 * embedding page makes are not the frame's): the allowed hosts at any port,
 * or every host; and the proxy. "http:" also matches https:, "ws:" wss:.
 */
export function fetchSources(net: NetworkBoot | undefined): string[] {
  const f = net?.fetch;
  if (!f || f.page) return [];
  const proxy = f.proxy ? [cspSource(new URL(f.proxy).origin + '/')] : [];
  const allow = net?.allow;
  if (!allow || allow.includes('*')) return ['http:', 'ws:', ...proxy];
  const hosts = allow.map((h) => h.replace(/[^0-9A-Za-z.*-]/g, ''));
  return [...hosts.flatMap((h) => [`http://${h}:*`, `ws://${h}:*`]), ...proxy];
}
