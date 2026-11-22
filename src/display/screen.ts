// The display on a page (docs/display.md, 页面上的屏幕): what goes between the display, which stays where it is
// (the kernel's worker; the protocol, the windows, focus, input and pictures), and the page that shows it. The
// page (or, in a frame, the frame's document) gives each window a canvas and hands it to a worker of its own, the
// painter, which draws the windows' buffers into them straight from the clients' memory and keeps the clock of
// the page's frames. Two ports, which the page makes and the display is given when it is attached:
//
//   page    ⇄ display: the windows' places (ToPage); input, the output's size and scale, visibility (FromPage)
//   painter ⇄ display: the buffers to draw (ToPainter); what was drawn, the page's frames (FromPainter)

import type { InputEvent } from './display.ts';

/** A window as the page places it: where its surface starts and its size, in units (CSS pixels), bottom to top. */
export interface ScreenWindow {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ToPage = { type: 'layout'; windows: ScreenWindow[] };

export type FromPage =
  /** Input from the page's events, as box.display.input() takes it. */
  | { type: 'input'; events: InputEvent[] }
  /** The output is now `width` × `height` pixels at `scale` (the container resized, devicePixelRatio changed). */
  | { type: 'output'; width: number; height: number; scale: number }
  /** The page is shown or hidden (document.visibilityState): frames come from the page or, hidden, at the frame rate. */
  | { type: 'visible'; visible: boolean };

export type ToPainter =
  /**
   * Draw `pixels` (rows of `stride` bytes, B G R A, premultiplied; A unused for XRGB8888) into window `window`'s
   * canvas, `width` × `height`, and say `drawn` with `serial` once done with them: until then they are the
   * client's buffer as it committed it, in its own memory. `committed`: when, as performance.timeOrigin +
   * performance.now() (the painter keeps the times of its last frames for measurements).
   */
  | { type: 'draw'; window: number; serial: number; pixels: Uint8Array; width: number; height: number; stride: number; format: number; committed: number }
  /** Frame callbacks wait: `tick` at the page's next frame. */
  | { type: 'frame' };

export type FromPainter =
  | { type: 'drawn'; serial: number }
  | { type: 'tick' }
  /**
   * A message of the display's could not be read here (a messageerror: Firefox 155 now and then, for one with shared
   * memory in it): the display sends what it has not heard back about again, as copies, and copies from then on.
   */
  | { type: 'unreadable' };

/** What the page gives its painter (the worker's own messages). */
export type ToPainterFromPage =
  | { type: 'start'; port: MessagePort }
  | { type: 'canvas'; window: number; canvas: OffscreenCanvas }
  | { type: 'gone'; window: number };

/** box.display.attach() as the display gets it: the two ports, and the output and visibility of the page. */
export interface ScreenInit {
  page: MessagePort;
  painter: MessagePort;
  width: number;
  height: number;
  scale: number;
  visible: boolean;
}

/** The pixel formats of wl_shm the display takes. */
export const ARGB8888 = 0;
export const XRGB8888 = 1;
