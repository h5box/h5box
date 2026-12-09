// portal.capture.js: draws the portal document it is loaded in (box.capturePortal(); docs/architecture.md, Portal:
// 截图). The portal shim loads it, from the document's own origin, only when a capture is asked for (capture.ts):
// the shim is in every document and stays small.
//
// The DOM is redrawn by SnapDOM (MIT, the version pinned in package.json): it inlines what an SVG image cannot load
// (styles, images, fonts: an SVG image loads nothing it names), and makes up for what serializing loses (a canvas's
// drawing, typed input values, scroll positions), then draws the SVG <foreignObject> as a data: image on a canvas (a
// blob: one taints the canvas in Chromium and WebKit; tests/e2e/browser-quirks.mjs). It takes resources with this
// document's own fetch(), under this document's policy. What it cannot draw is counted (`missing`).

import { snapdom } from '@zumer/snapdom';
import {
  CAPTURE_GLOBAL,
  CAPTURE_MAX_BYTES,
  CAPTURE_MAX_PIXELS,
  CAPTURE_MAX_SIDE,
  CAPTURE_VERSION,
  type CaptureReply,
  type CaptureScript,
  type CaptureSettings,
} from './protocol.ts';
import { captureError } from './capture.ts';

/** SnapDOM's warnings for something it left out, one each (an image that failed is counted by its address instead). */
const LEFT_OUT = new Set(['canvas-tainted', 'iframe-cross-origin', 'iframe-failed', 'embed-fallback']);

/**
 * What of the document's policy keeps out the data: image the capture is drawn through (null: nothing): one is
 * loaded, and the policy says so with a violation event before the load fails.
 */
async function imagesRefused(): Promise<string | null> {
  let refused: string | null = null;
  const violation = (ev: SecurityPolicyViolationEvent): void => {
    if (ev.blockedURI === 'data' || ev.blockedURI.startsWith('data:')) refused = `"${ev.effectiveDirective}"`;
  };
  addEventListener('securitypolicyviolation', violation);
  try {
    const loaded = await new Promise<boolean>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
      img.src = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%221%22%20height%3D%221%22%2F%3E';
    });
    // The event comes before the error (the same task source); a turn more, for a browser that queues it after.
    if (!loaded) await new Promise((resolve) => setTimeout(resolve));
    return loaded ? null : (refused ?? 'image source');
  } finally {
    removeEventListener('securitypolicyviolation', violation);
  }
}

/** The colour the browser paints the document's canvas with: the root's background, else the body's (it propagates), else white. */
function canvasColor(): string {
  for (const el of [document.documentElement, document.body]) {
    const color = el && getComputedStyle(el).backgroundColor;
    if (color && color !== 'transparent' && !/^rgba\(.*,\s*0\)$/.test(color)) return color;
  }
  return '#ffffff';
}

/**
 * The area drawn, in CSS pixels of the page: the viewport where it is scrolled to, or the whole document (cut to
 * fit). The viewport is the scrolling element's, without its scroll bars: <html>'s, and <body>'s in quirks mode,
 * where <html> is as tall as its content. EINVAL for a document without one: there is nothing of it to draw.
 */
function area(settings: CaptureSettings): { x: number; y: number; width: number; height: number } {
  const scrolling = document.scrollingElement;
  const view = { width: scrolling?.clientWidth || innerWidth, height: scrolling?.clientHeight || innerHeight };
  if (view.width < 1 || view.height < 1) {
    throw new Error(`EINVAL: the document has no viewport to draw (${view.width} x ${view.height} CSS pixels): the iframe it is in is not displayed, or has no size`);
  }
  if (settings.clip) {
    return {
      x: Math.max(0, settings.clip.x),
      y: Math.max(0, settings.clip.y),
      width: Math.max(1, settings.clip.width),
      height: Math.max(1, settings.clip.height),
    };
  }
  if (!settings.fullPage) return { x: scrollX, y: scrollY, ...view };
  const root = document.documentElement;
  const s = settings.scale;
  const width = Math.max(root.scrollWidth, document.body?.scrollWidth ?? 0, view.width);
  const height = Math.max(root.scrollHeight, document.body?.scrollHeight ?? 0, view.height);
  // A long page is cut at the most an image may have.
  const most = Math.floor(Math.min(CAPTURE_MAX_SIDE / s, CAPTURE_MAX_PIXELS / (width * s * s)));
  return { x: 0, y: 0, width, height: Math.max(1, Math.min(height, most)) };
}

/** <video> elements whose picture this document may not read (another origin's): drawn without it. */
function unreadableVideos(): number {
  let n = 0;
  const probe = document.createElement('canvas').getContext('2d');
  for (const video of document.querySelectorAll('video')) {
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !probe) continue;
    try {
      probe.drawImage(video, 0, 0, 1, 1);
      probe.getImageData(0, 0, 1, 1);
    } catch {
      n++;
    }
  }
  return n;
}

/** The captures under way: what each asked of the document's fetch() and did not get. */
const watching = new Set<Set<string>>();
/** While there are any: the document's own fetch(), and the one in its place that notes what fails. */
let watched: { own: typeof fetch; noting: typeof fetch } | null = null;

/**
 * Notes in `failed` the addresses the document's fetch() does not get, until the function returned is called. One
 * fetch() in place of the document's serves every capture under way (two of one document may overlap) and goes with
 * the last of them, unless the page has put another in its place meanwhile.
 */
function watchFetch(failed: Set<string>): () => void {
  if (!watched) {
    const own = globalThis.fetch;
    const noting = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      const url = input instanceof Request ? input.url : String(input);
      const note = (): void => watching.forEach((set) => set.add(url));
      try {
        const res = await own.call(this, input, init);
        if (!res.ok && res.type !== 'opaque') note();
        return res;
      } catch (err) {
        note();
        throw err;
      }
    };
    watched = { own, noting };
    globalThis.fetch = noting;
  }
  watching.add(failed);
  return () => {
    watching.delete(failed);
    if (watching.size > 0 || !watched) return;
    if (globalThis.fetch === watched.noting) globalThis.fetch = watched.own;
    watched = null;
  };
}

/**
 * Encodes `canvas` synchronously via toDataURL() instead of canvas.toBlob(): under CPU load, Chromium's
 * HTMLCanvasElement.toBlob() schedules encoding on Blink's main-thread idle task queue (CanvasAsyncBlobCreator),
 * which stalls for 1 s (idle-start timeout) or 4 s (idle-complete fallback) when the renderer is busy.
 */
function encodeCanvas(canvas: HTMLCanvasElement, type: string, quality?: number): Blob | null {
  const url = quality === undefined ? canvas.toDataURL(type) : canvas.toDataURL(type, quality);
  const comma = url.indexOf(',');
  if (comma < 0) return null;
  const header = url.slice(0, comma);
  const mime = /^data:([^;,]+)/.exec(header)?.[1] ?? '';
  if (!mime || !header.endsWith(';base64')) return null;
  const b64 = url.slice(comma + 1);
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  let bytes: Uint8Array<ArrayBuffer>;
  if (typeof fromBase64 === 'function') {
    bytes = fromBase64(b64);
  } else {
    const bin = atob(b64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/** Draws the document onto a 2D canvas as `settings` say, and counts what could not be drawn. */
async function drawCanvas(settings: CaptureSettings, signal: AbortSignal): Promise<{ canvas: HTMLCanvasElement; missing: number }> {
  signal.throwIfAborted();
  const refused = await imagesRefused();
  signal.throwIfAborted();
  if (refused) {
    throw new Error(`EACCES: the document's Content-Security-Policy refuses data: images, through which the capture is drawn: its ${refused} must allow data:`);
  }
  const clip = area(settings);
  const width = Math.round(clip.width * settings.scale);
  const height = Math.round(clip.height * settings.scale);
  if (width > CAPTURE_MAX_SIDE || height > CAPTURE_MAX_SIDE || width * height > CAPTURE_MAX_PIXELS) {
    throw new Error(`EFBIG: ${width} x ${height} pixels is more than an image may have (${CAPTURE_MAX_SIDE} a side, ${CAPTURE_MAX_PIXELS} in all)`);
  }
  // What the capture asked of the document's fetch() and did not get, by address: an image, a font, a style sheet.
  const failed = new Set<string>();
  const unwatch = watchFetch(failed);
  let canvas: HTMLCanvasElement;
  let left = 0;
  try {
    const result = await snapdom(document.documentElement, {
      clip,
      scale: settings.scale,
      dpr: 1,
      backgroundColor: canvasColor(),
      // Every capture afresh: what the page changed since the last one, and what failed then is asked again.
      cache: 'disabled',
      invalidate: true,
      fallbackURL: ({ src }) => (src && failed.add(src), ''),
      // SnapDOM's margin-collapse pass strips top/bottom margins from first/last-in-flow descendants when the captured
      // element is not a BFC, forgetting that <html> is always a BFC as the document root (CSS 2.2 §9.4.1); and inside
      // <foreignObject> the cloned <html> is no longer a root. Restore those margins on the detached clone and give it
      // flow-root — never mutating the live document.
      plugins: [
        {
          name: 'root-bfc',
          afterClone(ctx) {
            const root = ctx.clone;
            if (!(root instanceof HTMLElement) || getComputedStyle(document.documentElement).display !== 'block') return;
            root.style.display = 'flow-root';
            const map = ctx.nodeMap as Map<Node, Node> | undefined;
            const origOf = (el: Element): Element | null => {
              const o = map?.get(el);
              return o instanceof Element ? o : null;
            };
            for (const side of ['Top', 'Bottom'] as const) {
              const prop = side === 'Top' ? 'marginTop' : 'marginBottom';
              const css = side === 'Top' ? 'margin-top' : 'margin-bottom';
              let cur: HTMLElement | null = root;
              while (cur) {
                const kids: Element[] = Array.from(cur.children);
                if (side === 'Bottom') kids.reverse();
                let next: HTMLElement | null = null;
                for (const k of kids) {
                  if (!(k instanceof HTMLElement)) continue;
                  const orig = origOf(k);
                  const st = orig && getComputedStyle(orig);
                  if (!st || st.display === 'none' || st.position === 'absolute' || st.position === 'fixed') continue;
                  if (st.float !== 'none' || st.display.startsWith('inline')) break;
                  next = k;
                  if (k.style[prop] === '0px' && parseFloat(st[prop]) > 0 && !(side === 'Top' && orig.tagName === 'PRE')) {
                    k.style.removeProperty(css);
                  }
                  break;
                }
                cur = next;
              }
            }
          },
        },
      ],
    });
    signal.throwIfAborted();
    canvas = await result.toCanvas();
    left = result.warnings.filter((w) => LEFT_OUT.has(w.code)).length;
  } finally {
    unwatch();
  }
  signal.throwIfAborted();
  return { canvas, missing: failed.size + left + unreadableVideos() };
}

/** Draws the document as `settings` say: its picture, and what of it could not be drawn. */
async function draw(settings: CaptureSettings, signal: AbortSignal): Promise<{ blob: Blob; missing: number }> {
  const { canvas, missing } = await drawCanvas(settings, signal);
  const blob = encodeCanvas(canvas, settings.type, settings.quality);
  if (!blob) throw new Error(`EIO: the browser did not encode the ${canvas.width} x ${canvas.height} picture as ${settings.type}`);
  if (blob.type !== settings.type) throw new Error(`EOPNOTSUPP: this browser does not encode ${settings.type} (it gave ${blob.type})`);
  if (blob.size > CAPTURE_MAX_BYTES) throw new Error(`EFBIG: the picture is ${blob.size} bytes as ${settings.type}, more than ${CAPTURE_MAX_BYTES}`);
  return { blob, missing };
}

/** Waits for the document, its fonts, and the requested post-load delay. */
async function waitReady(delayMs: number | null, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (document.readyState !== 'complete') {
    await new Promise<void>((resolve, reject) => {
      const done = (err?: unknown): void => {
        removeEventListener('load', onLoad);
        signal.removeEventListener('abort', onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onLoad = (): void => done();
      const onAbort = (): void => done(signal.reason ?? new Error('aborted'));
      addEventListener('load', onLoad, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  signal.throwIfAborted();
  if (document.fonts?.ready) {
    await new Promise<void>((resolve, reject) => {
      const done = (err?: unknown): void => {
        signal.removeEventListener('abort', onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onAbort = (): void => done(signal.reason ?? new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      document.fonts.ready.then(() => done(), done);
    });
  }
  signal.throwIfAborted();
  // Two frames: what the page changed last is laid out and painted. A frame the browser does not paint (the
  // document is out of sight) is not waited for long.
  const frame = (): Promise<void> => {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        cancelAnimationFrame(raf);
        signal.removeEventListener('abort', onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };
      const onAbort = (): void => done(signal.reason ?? new Error('aborted'));
      const t = setTimeout(() => done(), 100);
      const raf = requestAnimationFrame(() => done());
      signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  if (delayMs === null) {
    await frame();
    await frame();
  } else {
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('aborted'));
      };
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
  signal.throwIfAborted();
}

/** Draws the document once it has loaded, and answers on `reply`, unless the requester cancelled first. */
async function capture(settings: CaptureSettings, reply: MessagePort): Promise<void> {
  const abort = new AbortController();
  reply.onmessage = (ev: MessageEvent) => void ((ev.data as { type?: string } | null)?.type === 'cancel' && abort.abort());
  let answer: CaptureReply;
  try {
    await waitReady(settings.delayMs, abort.signal);
    answer = { type: 'captured', ...(await draw(settings, abort.signal)) };
  } catch (err) {
    answer = captureError(err);
  }
  if (!abort.signal.aborted) reply.postMessage(answer);
  reply.close();
}

/** Draws the viewport directly to straight RGBA (`width` x `height`), skipping PNG encode and decode. */
async function captureRgba(width: number, height: number, signal?: AbortSignal): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  const sig = signal ?? new AbortController().signal;
  await waitReady(0, sig);
  const { canvas } = await drawCanvas({ fullPage: false, scale: 1, type: 'image/png', delayMs: 0 }, sig);
  sig.throwIfAborted();
  const w = Math.max(1, Math.round(width || canvas.width));
  const h = Math.max(1, Math.round(height || canvas.height));
  let out = canvas;
  if (canvas.width !== w || canvas.height !== h) {
    out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const octx = out.getContext('2d');
    if (!octx) throw new Error('no 2d canvas context');
    octx.drawImage(canvas, 0, 0, w, h);
  }
  const ctx = out.getContext('2d');
  if (!ctx) throw new Error('no 2d canvas context');
  const data = ctx.getImageData(0, 0, w, h).data;
  return { rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(), width: w, height: h };
}

(globalThis as Record<symbol, CaptureScript>)[Symbol.for(CAPTURE_GLOBAL)] = {
  version: CAPTURE_VERSION,
  capture: (settings, reply) => void capture(settings, reply),
  captureRgba,
};
