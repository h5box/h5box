// The painter (dist/display.worker.js): a worker of the page's that draws the display's windows into their
// canvases (docs/display.md, 页面上的屏幕). The page hands it each surface's canvas (an OffscreenCanvas) and a port
// to the display; the display sends it the buffers clients commit, as views of the clients' own memory, which it
// reads once into the canvas and says it is done with; and asks it for ticks of the page's frames, which
// requestAnimationFrame gives. It never blocks: a worker that does shows no frames in Chromium and WebKit.

import { convert } from './pixels.ts';
import type { FromPainter, ToPainter, ToPainterFromPage } from './screen.ts';

declare const self: DedicatedWorkerGlobalScope;

type Draw = Extract<ToPainter, { type: 'draw' }>;

interface Canvas {
  ctx: OffscreenCanvasRenderingContext2D;
  image: ImageData | null;
}

/**
 * The last frames drawn, for measurements (docs/display.md, 数字): their size, when each was put into its canvas (as
 * performance.timeOrigin + performance.now()), and how long each took (ms) from the commit to the draw arriving here,
 * to convert the pixels, to put them into the canvas, and from there to the page's next frame (requestAnimationFrame),
 * when the browser shows it. On self.h5boxFrames.
 */
interface FrameTiming {
  width: number;
  height: number;
  at: number;
  wait: number;
  convert: number;
  put: number;
  shown?: number;
}
const TIMINGS = 64;
const timings: FrameTiming[] = [];
/**
 * What came, for the same purpose: messages from the display and those that could not be read, draws, canvases, and
 * canvases that gave no 2D context. On self.h5boxPainter.
 */
const counts = { messages: 0, unreadable: 0, draws: 0, canvases: 0, noContext: 0 };
Object.assign(self, { h5boxFrames: timings, h5boxPainter: counts });

let port: MessagePort | null = null;
const canvases = new Map<number, Canvas>();
/** The latest draw of a surface whose canvas has not come yet. */
const waiting = new Map<number, Draw>();
/** A tick is owed to the display at the page's next frame; frames drawn wait for it to be shown. */
let ticking = false;
const unshown: { timing: FrameTiming; at: number }[] = [];
let frameAsked = false;

const send = (m: FromPainter): void => port?.postMessage(m);

function draw(c: Canvas, m: Draw): void {
  const arrived = performance.timeOrigin + performance.now();
  const { width, height, crop } = m;
  const canvas = c.ctx.canvas;
  // The canvas holds the part of the buffer the surface shows (all of it, unless cropped).
  const cw = crop ? Math.round(crop.width) : width;
  const ch = crop ? Math.round(crop.height) : height;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  if (c.image?.width !== width || c.image.height !== height) c.image = new ImageData(width, height);
  const t0 = performance.now();
  convert(m.pixels, width, height, m.stride, m.format, c.image.data);
  const t1 = performance.now();
  if (crop) c.ctx.putImageData(c.image, -Math.round(crop.x), -Math.round(crop.y), Math.round(crop.x), Math.round(crop.y), cw, ch);
  else c.ctx.putImageData(c.image, 0, 0);
  const t2 = performance.now();
  const timing: FrameTiming = { width, height, at: performance.timeOrigin + t2, wait: arrived - m.committed, convert: t1 - t0, put: t2 - t1 };
  if (timings.push(timing) > TIMINGS) timings.shift();
  unshown.push({ timing, at: t2 });
  nextFrame();
}

/** At the page's next frame: the tick owed, and when the frames drawn since are shown. */
function nextFrame(): void {
  if (frameAsked) return;
  frameAsked = true;
  requestAnimationFrame(() => {
    frameAsked = false;
    const t = performance.now();
    for (const u of unshown.splice(0)) u.timing.shown = t - u.at;
    if (!ticking) return;
    ticking = false;
    send({ type: 'tick' });
  });
}

function fromDisplay(m: ToPainter): void {
  if (m.type === 'frame') {
    ticking = true;
    nextFrame();
    return;
  }
  counts.draws++;
  const c = canvases.get(m.surface);
  if (!c) {
    // Its canvas is on its way: the latest draw waits for it, an earlier one is done with.
    const earlier = waiting.get(m.surface);
    if (earlier) send({ type: 'drawn', serial: earlier.serial });
    waiting.set(m.surface, m);
    return;
  }
  try {
    draw(c, m);
  } finally {
    send({ type: 'drawn', serial: m.serial });
  }
}

self.onmessage = (ev: MessageEvent<ToPainterFromPage>) => {
  const m = ev.data;
  if (m.type === 'start') {
    port = m.port;
    port.onmessage = (e: MessageEvent<ToPainter>) => {
      counts.messages++;
      fromDisplay(e.data);
    };
    port.onmessageerror = () => {
      counts.unreadable++;
      send({ type: 'unreadable' });
    };
    // Running: the page may attach the display.
    self.postMessage('ready');
    return;
  }
  const w = waiting.get(m.surface);
  waiting.delete(m.surface);
  if (m.type === 'canvas') {
    counts.canvases++;
    const ctx = m.canvas.getContext('2d');
    if (ctx) canvases.set(m.surface, { ctx, image: null });
    else counts.noContext++;
    if (w) fromDisplay(w);
  } else {
    canvases.delete(m.surface);
    if (w) send({ type: 'drawn', serial: w.serial });
  }
};
