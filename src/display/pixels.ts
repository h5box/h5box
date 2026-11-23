// wl_shm's pixels to a canvas's: what the painter (painter.ts) does to each buffer it draws.

import { XRGB8888 } from './screen.ts';

/**
 * Converts `height` rows of `stride` bytes of B G R A (premultiplied; A unused for XRGB8888) in `src` to the
 * R G B A (straight) of ImageData, `width` × `height`, into `out`. Through Int32Arrays: every value stays a 32-bit
 * integer, where a Uint32Array's upper half reads as doubles (in WebKit, 50 ms instead of 1 for 1280 × 800).
 */
export function convert(src: Uint8Array, width: number, height: number, stride: number, format: number, out: Uint8ClampedArray): void {
  const dst = new Int32Array(out.buffer, out.byteOffset, width * height);
  // Rows one after another, four-byte aligned: one run over them all.
  const whole = stride === width * 4 && (src.byteOffset & 3) === 0;
  const runs = whole ? 1 : height;
  const n = whole ? width * height : width;
  for (let r = 0; r < runs; r++) {
    const at = src.byteOffset + r * stride;
    const run = (at & 3) === 0 ? new Int32Array(src.buffer, at, n) : new Int32Array(src.slice(r * stride, r * stride + n * 4).buffer);
    if (format === XRGB8888) opaque(run, dst, r * n, n);
    else straight(run, dst, r * n, n);
  }
}

/** X R G B (as an integer) to A B G R, A opaque. */
function opaque(run: Int32Array, dst: Int32Array, d: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const p = run[i];
    dst[d + i] = -16777216 | (p & 0xff00) | ((p >>> 16) & 0xff) | ((p & 0xff) << 16);
  }
}

/** A R G B, premultiplied, to A B G R, straight. */
function straight(run: Int32Array, dst: Int32Array, d: number, n: number): void {
  for (let i = 0; i < n; i++) {
    const p = run[i];
    const a = p >>> 24;
    if (a === 255 || a === 0) dst[d + i] = (p & -16711936) | ((p >>> 16) & 0xff) | ((p & 0xff) << 16);
    else {
      const k = 255 / a;
      dst[d + i] = (a << 24) | (Math.min(255, (p & 0xff) * k) << 16) | (Math.min(255, ((p >>> 8) & 0xff) * k) << 8) | Math.min(255, ((p >>> 16) & 0xff) * k);
    }
  }
}

/** `width` × `height` scaled to have at most `maxSide` pixels a side and `maxPixels` pixels (never up): what capture() gives. */
export function fitWithin(width: number, height: number, maxSide: number, maxPixels: number): [number, number] {
  const k = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
  return k >= 1 ? [width, height] : [Math.max(1, Math.floor(width * k)), Math.max(1, Math.floor(height * k))];
}
