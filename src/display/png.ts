// PNG of RGBA pixels (8 bits a channel, no filtering, no interlace), compressed with the host's own
// CompressionStream('deflate'), which writes the zlib stream PNG's IDAT holds. Node and browsers have it.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, from: number, to: number): number {
  let c = 0xffffffff;
  for (let i = from; i < to; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.byteLength, crc32(out, 4, 8 + data.byteLength));
  return out;
}

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A PNG of `width` × `height` RGBA pixels, rows one after another. */
export async function encodePng(width: number, height: number, rgba: Uint8Array): Promise<Uint8Array> {
  const row = width * 4;
  const raw = new Uint8Array((row + 1) * height);
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), chunk('IHDR', ihdr), chunk('IDAT', await deflate(raw)), chunk('IEND', new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

/** The `width` × `height` part at (x, y) of RGBA pixels `stride` pixels a row. */
export function crop(px: Uint8ClampedArray, stride: number, x: number, y: number, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let r = 0; r < height; r++) out.set(px.subarray(((y + r) * stride + x) * 4, ((y + r) * stride + x + width) * 4), r * width * 4);
  return out;
}

/** RGBA pixels (premultiplied) `width` × `height` made `w` × `h` (no larger), each the average of the box of them it covers. */
export function shrink(px: Uint8ClampedArray, width: number, height: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  const xs = Int32Array.from({ length: w + 1 }, (_, i) => Math.floor((i * width) / w));
  const sum = new Float64Array(w * 4);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * height) / h);
    const y1 = Math.floor(((ty + 1) * height) / h);
    sum.fill(0);
    for (let y = y0; y < y1; y++) {
      let i = y * width * 4;
      for (let tx = 0; tx < w; tx++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let x = xs[tx]; x < xs[tx + 1]; x++, i += 4) {
          r += px[i];
          g += px[i + 1];
          b += px[i + 2];
          a += px[i + 3];
        }
        const o = tx * 4;
        sum[o] += r;
        sum[o + 1] += g;
        sum[o + 2] += b;
        sum[o + 3] += a;
      }
    }
    for (let tx = 0; tx < w; tx++) {
      const n = (xs[tx + 1] - xs[tx]) * (y1 - y0);
      for (let c = 0; c < 4; c++) out[(ty * w + tx) * 4 + c] = sum[tx * 4 + c] / n;
    }
  }
  return out;
}

/** Premultiplied alpha to straight (what PNG holds). */
export function unpremultiply(px: Uint8ClampedArray): void {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 0 || a === 255) continue;
    px[i] = (px[i] * 255) / a;
    px[i + 1] = (px[i + 1] * 255) / a;
    px[i + 2] = (px[i + 2] * 255) / a;
  }
}
