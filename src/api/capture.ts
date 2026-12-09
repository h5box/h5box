// box.capturePortal(): a picture of a page of the box, drawn by the page itself (docs/architecture.md, Portal: 截图).
//
// The embedder posts the document a one-time mark (CaptureMark), and once it has confirmed it, asks the portal service
// worker of its origin (this page's, or through the box's frame) to have the document that holds the mark draw
// itself (CaptureRequest). The picture comes straight from that document, on a MessagePort of this page: it is the
// box's word, so it is checked here (its type, its size) and handed on as an image only.

import { E } from '../shared/errno.ts';
import { imageInfo, typeName, type ImageInfo } from '../shared/image.ts';
import {
  CAPTURE_MARK,
  CAPTURE_MARKED,
  CAPTURE_MAX_BYTES,
  CAPTURE_MAX_SIDE,
  CAPTURE_REQUEST,
  CAPTURE_TYPES,
  capturePolicyError,
  type CaptureMark,
  type CaptureReply,
  type CaptureRequest,
  type CaptureSettings,
  type CaptureType,
} from '../portal/protocol.ts';
import { refusedBy } from './frame.ts';
import { H5BoxError } from './link.ts';

export interface CaptureOptions {
  /** With a port: the path to load, from "/". Default "/". */
  path?: string;
  /** With a port: the viewport, in CSS pixels. Default 1280 x 800. (An iframe is captured at its size: EINVAL for one that shows nothing.) */
  width?: number;
  height?: number;
  /** The whole document, from its top, not the viewport at its scroll position; cut at 16384 pixels (after `scale`). */
  fullPage?: boolean;
  /** Pixels of the image per CSS pixel. Default 1. */
  scale?: number;
  /** Default "image/png". */
  type?: CaptureType;
  /** JPEG and WebP: 0 to 1 (the browser's default where not given). */
  quality?: number;
  /** How long the document waits once it has loaded, in milliseconds. Default: two frames. */
  delayMs?: number;
  /** Default 15000: then ETIMEDOUT. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A picture of a page of the box: an image only, of the type asked for (the box's page decided what is in it). */
export interface PortalCapture {
  blob: Blob;
  /** In pixels of the image. */
  width: number;
  height: number;
  /** Resources that could not be drawn (docs/architecture.md, Portal: 截图). */
  missing: number;
}

/** What a box gives capturePortal(). */
export interface CaptureHost {
  box: string;
  /** The URL that "<port>/" is appended to; null while portals are not enabled. */
  base: string | null;
  /** The policy its portals get in force (PortalOptions.csp; null: none). */
  policy: string | null;
  /** Whether the portal service worker (and the frame, for a box in one) take capture requests. */
  supported: boolean;
  /** The ports listening in the box. */
  listening(): Promise<number[]>;
  /** Hands `request` to the portal service worker, with the port its document answers on. */
  send(request: CaptureRequest, reply: MessagePort): void;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_SCALE = 8;
const MAX_DELAY_MS = 60_000;
/** The error codes a document's answer may carry; any other is EIO. */
const CODES: Record<string, number> = { EACCES: E.ACCES, EOPNOTSUPP: E.OPNOTSUPP, EFBIG: E.FBIG, EINVAL: E.INVAL, EIO: E.IO, ENOENT: E.NOENT, ETIMEDOUT: E.TIMEDOUT };

const invalid = (what: string): H5BoxError => new H5BoxError(`EINVAL: capturePortal(): ${what}`, E.INVAL);

const isIframe = (target: unknown): target is HTMLIFrameElement => (target as Element | null)?.localName === 'iframe' && 'contentWindow' in (target as object);

/** The settings of a capture of `target`, and what of `options` is for a port; EINVAL for what does not fit. */
export function captureSettings(target: unknown, options: CaptureOptions): { settings: CaptureSettings; path: string; width: number; height: number; timeoutMs: number } {
  if (typeof target === 'number') {
    if (!Number.isInteger(target) || target < 1 || target > 65535) throw invalid(`${target} is no TCP port`);
  } else if (!isIframe(target)) throw invalid('the target is an iframe or a port');
  else if (options.path !== undefined || options.width !== undefined || options.height !== undefined) {
    throw invalid('path, width and height are for a port: an iframe is captured as it shows its page');
  }
  const { path = '/', width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, scale = 1, type = 'image/png', quality, delayMs, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (typeof path !== 'string' || !path.startsWith('/') || /[\x00-\x20\x7f]/.test(path)) throw invalid(`path ${JSON.stringify(path)} starts with "/", without spaces or control characters`);
  for (const [name, v] of [['width', width], ['height', height]] as const) {
    if (!Number.isInteger(v) || v < 1 || v > CAPTURE_MAX_SIDE) throw invalid(`${name} ${v} is a whole number of pixels, 1 to ${CAPTURE_MAX_SIDE}`);
  }
  if (typeof scale !== 'number' || !(scale > 0 && scale <= MAX_SCALE)) throw invalid(`scale ${scale} is above 0, at most ${MAX_SCALE}`);
  if (typeof target === 'number' && (width * scale > CAPTURE_MAX_SIDE || height * scale > CAPTURE_MAX_SIDE)) {
    throw invalid(`${width} x ${height} at scale ${scale} is more than ${CAPTURE_MAX_SIDE} pixels a side`);
  }
  if (!(CAPTURE_TYPES as readonly unknown[]).includes(type)) throw invalid(`type ${JSON.stringify(type)} is one of ${CAPTURE_TYPES.join(', ')}`);
  if (quality !== undefined && (typeof quality !== 'number' || !(quality >= 0 && quality <= 1))) throw invalid(`quality ${quality} is 0 to 1`);
  if (delayMs !== undefined && (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS)) throw invalid(`delayMs ${delayMs} is 0 to ${MAX_DELAY_MS}`);
  if (typeof timeoutMs !== 'number' || !(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw invalid(`timeoutMs ${timeoutMs} is above 0`);
  if (options.fullPage !== undefined && typeof options.fullPage !== 'boolean') throw invalid('fullPage is true or false');
  const settings: CaptureSettings = { fullPage: options.fullPage === true, scale, type, delayMs: delayMs ?? null, ...(quality === undefined ? {} : { quality }) };
  return { settings, path, width, height, timeoutMs };
}

/** What a document answered, as the capture the embedder gets: an image of `type` only, or the error it said. */
export async function capturedFrom(reply: CaptureReply | null, type: CaptureType): Promise<PortalCapture> {
  if (reply?.type === 'error') {
    const code = typeof reply.code === 'string' && CODES[reply.code] ? reply.code : 'EIO';
    // The page's own words: not too many of them.
    const said = String(reply.message ?? '').replace(/^E[A-Z0-9]+:\s*/, '').slice(0, 1000);
    throw new H5BoxError(`${code}: capturePortal(): ${said}`, CODES[code]);
  }
  if (reply?.type !== 'captured' || !(reply.blob instanceof Blob) || !Number.isSafeInteger(reply.missing) || reply.missing < 0) {
    throw new H5BoxError('EIO: capturePortal(): the document answered with something else than a picture', E.IO);
  }
  if (reply.blob.size > CAPTURE_MAX_BYTES) throw new H5BoxError(`EFBIG: capturePortal(): the picture is ${reply.blob.size} bytes, more than ${CAPTURE_MAX_BYTES}`, E.FBIG);
  const bytes = new Uint8Array(await reply.blob.arrayBuffer());
  // Its type and size from its own bytes, whole (a forged header, or one cut short, is no picture).
  let image: ImageInfo | null = null;
  try {
    image = imageInfo(bytes);
  } catch {
    // Damaged: as something else.
  }
  if (!image || image.mimeType !== type || image.frames !== 1 || image.odd) {
    throw new H5BoxError(`EIO: capturePortal(): the document answered with something else than ${typeName(type)} (${type})`, E.IO);
  }
  return { blob: new Blob([bytes], { type }), width: image.width, height: image.height, missing: reply.missing };
}

/** A random mark: 32 hexadecimal digits. */
function newMark(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Captures `target` (an iframe of this page that shows a page of the box, or a port of the box loaded afresh). */
export async function capturePortal(host: CaptureHost, target: HTMLIFrameElement | number, options: CaptureOptions = {}): Promise<PortalCapture> {
  const { settings, path, width, height, timeoutMs } = captureSettings(target, options);
  const { signal } = options;
  signal?.throwIfAborted();
  if (!host.base) throw invalid('portals are not enabled: call enablePortals() first');
  if (!host.supported) {
    throw new H5BoxError("EOPNOTSUPP: capturePortal(): the portals' service worker (or the box's frame) is older than h5box.js: it takes no capture requests", E.OPNOTSUPP);
  }
  const refused = host.policy === null ? null : capturePolicyError(host.policy);
  if (refused) throw new H5BoxError(`EACCES: capturePortal(): the portals' Content-Security-Policy (enablePortals({ csp })) keeps the capture out: its ${refused}`, E.ACCES);
  if (typeof target === 'number' && !(await host.listening()).includes(target)) {
    throw new H5BoxError(`ECONNREFUSED: capturePortal(): nothing listens on port ${target} in the box`, E.CONNREFUSED);
  }
  const origin = new URL(host.base).origin;
  let stage = typeof target === 'number' ? 'the page did not load' : 'the document in the iframe did not answer';
  const undo: (() => void)[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new H5BoxError(`ETIMEDOUT: capturePortal(): nothing within ${timeoutMs} ms: ${stage}`, E.TIMEDOUT)), timeoutMs);
    const aborted = (): void => reject(signal?.reason);
    signal?.addEventListener('abort', aborted, { once: true });
    undo.push(() => signal?.removeEventListener('abort', aborted));
  });
  const until = <T>(p: Promise<T>): Promise<T> => Promise.race([p, stop]);
  try {
    let frame: HTMLIFrameElement;
    if (typeof target === 'number') {
      frame = hiddenFrame(`${host.base}${target}${path}`, width, height);
      undo.push(() => frame.remove());
      await until(loaded(frame, undo));
      // Not the size asked for (a pixel of rounding apart, where this page is zoomed): the picture would not be either.
      if (Math.abs(frame.clientWidth - width) > 1 || Math.abs(frame.clientHeight - height) > 1) {
        throw new H5BoxError(
          `EIO: capturePortal(): the invisible iframe the page is loaded in is ${frame.clientWidth} x ${frame.clientHeight} CSS pixels, not ${width} x ${height}: this page does not display it (is its <body> displayed?)`,
          E.IO,
        );
      }
      stage = `the page ${frame.src} did not answer: does its server send a page (text/html), and does its policy let in portal.sw.js?`;
    } else {
      frame = target;
      // In a document (else: refused below), but not displayed, or collapsed: its document has no viewport to draw.
      if (frame.contentWindow && (frame.clientWidth < 1 || frame.clientHeight < 1)) {
        throw invalid(
          `the iframe shows nothing to capture: it is ${frame.clientWidth} x ${frame.clientHeight} CSS pixels (not displayed, or collapsed). Capture it while it is shown, or the port instead`,
        );
      }
      stage = `the document in the iframe did not answer: is it a page of this box, loaded, and does its policy let in portal.sw.js?`;
    }
    const win = frame.contentWindow;
    if (!win) throw invalid('the iframe is not in a document');
    const mark = newMark();
    await until(confirmed(win, origin, mark, undo));
    stage = 'the page did not draw itself in time';
    const channel = new MessageChannel();
    undo.push(() => {
      channel.port1.postMessage({ type: 'cancel' });
      channel.port1.close();
    });
    const replied = new Promise<CaptureReply | null>((resolve) => (channel.port1.onmessage = (ev: MessageEvent) => resolve(ev.data as CaptureReply | null)));
    host.send({ type: CAPTURE_REQUEST, box: host.box, port: typeof target === 'number' ? target : 0, mark, settings }, channel.port2);
    return await until(replied.then((reply) => capturedFrom(reply, settings.type)));
  } finally {
    clearTimeout(timer);
    stop.catch(() => {});
    for (const u of undo.reverse()) u();
  }
}

/**
 * An iframe of `url`, `width` x `height`, that takes part in the layout but is not seen: browsers paint no iframe out
 * of the viewport (no animation frames), so it is in it, with opacity 0 (tests/e2e/browser-quirks.mjs). Its styles
 * are !important: what this page's style sheets say of its iframes (max-width: 100% is common) neither resizes nor
 * shows it. It has no scroll bars (the page in it scrolls all the same): where they take room, the viewport would
 * be that much smaller than asked for. It may run the page's scripts and keep its origin (its portal), nothing
 * else: no popups, dialogs or navigating this page.
 */
function hiddenFrame(url: string, width: number, height: number): HTMLIFrameElement {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.setAttribute('scrolling', 'no');
  frame.tabIndex = -1;
  frame.title = 'h5box capture';
  const box = [`width:${width}px`, `height:${height}px`, 'min-width:0', 'min-height:0', 'max-width:none', 'max-height:none', 'border:0', 'margin:0', 'padding:0'];
  const styles = ['position:fixed', 'left:0', 'top:0', ...box, 'display:block', 'visibility:visible', 'opacity:0', 'pointer-events:none'];
  frame.style.cssText = styles.map((style) => `${style} !important`).join(';');
  frame.src = url;
  return frame;
}

/** Puts `frame` into this page and resolves once it has loaded; EACCES if this page's policy refuses it (frame-src). */
function loaded(frame: HTMLIFrameElement, undo: (() => void)[]): Promise<void> {
  const url = new URL(frame.src);
  return new Promise((resolve, reject) => {
    const onRefused = (ev: Event): void => {
      const directive = refusedBy(ev as SecurityPolicyViolationEvent, url);
      if (directive) reject(new H5BoxError(`EACCES: capturePortal(): this page's Content-Security-Policy refuses the iframe ${url.href}: its "${directive}" must allow ${url.origin}`, E.ACCES));
    };
    addEventListener('securitypolicyviolation', onRefused, true);
    undo.push(() => removeEventListener('securitypolicyviolation', onRefused, true));
    frame.onload = () => resolve();
    (document.body ?? document.documentElement).append(frame);
    // Lay out the iframe before its navigation commits: otherwise a fast load into a warm isolated process (DIP)
    // can reach load and fragment scrolling before this page's next frame syncs the viewport, leaving it 0 x 0.
    void frame.clientWidth;
  });
}

/** Posts `win` the mark; resolves once it says it holds it (from that window, of the portals' origin). */
function confirmed(win: Window, origin: string, mark: string, undo: (() => void)[]): Promise<void> {
  return new Promise((resolve) => {
    const onMessage = (ev: MessageEvent): void => {
      const said = ev.data as CaptureMark | null;
      if (ev.source === win && ev.origin === origin && said?.type === CAPTURE_MARKED && said.mark === mark) resolve();
    };
    addEventListener('message', onMessage);
    undo.push(() => removeEventListener('message', onMessage));
    win.postMessage({ type: CAPTURE_MARK, mark } satisfies CaptureMark, origin);
  });
}
