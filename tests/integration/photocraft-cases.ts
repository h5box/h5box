import { deflateSync } from 'node:zlib';

export const PHOTOCRAFT = 'photocraft';
export const PHOTOCRAFT_CLI = 'photocraft-cli';
export const PHOTOCRAFT_ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
};

export const SAMPLE_PNG_PATH = '/tmp/photocraft-sample.png';
export const SAMPLE_PCRAFT_PATH = '/tmp/photocraft-sample.pcraft';
export const SAMPLE_JPG_PATH = '/tmp/photocraft-sample.jpg';
export const SAMPLE_WEBP_PATH = '/tmp/photocraft-sample.webp';
export const CHINESE_LAYER_NAME = '简体中文图层';

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width, false);
  v.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0; // filter None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), row + 1);
  }
  const idat = deflateSync(raw);
  const sig = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const chunks = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))];
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/** Build a small colorful RGBA8 PNG with an orange center circle (235, 120, 45) on a blue-teal gradient. */
export function makeTestPng(width = 160, height = 120): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = (y * width + x) * 4;
      const inCircle = (x - width / 2) ** 2 + (y - height / 2) ** 2 < (Math.min(width, height) * 0.35) ** 2;
      rgba[p] = inCircle ? 235 : Math.round((x / width) * 200);
      rgba[p + 1] = inCircle ? 120 : Math.round((y / height) * 180 + 40);
      rgba[p + 2] = inCircle ? 45 : 210;
      rgba[p + 3] = 255;
    }
  }
  return encodeRgbaPng(width, height, rgba);
}

/** Build a solid-color RGBA8 PNG (for clipboard / save round-trip pixel verification). */
export function makeSolidPng(width: number, height: number, r: number, g: number, b: number, a = 255): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
  return encodeRgbaPng(width, height, rgba);
}

export function pixelAt(img: { width: number; rgba: Uint8Array }, x: number, y: number): [number, number, number, number] {
  const i = (y * img.width + x) * 4;
  return [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2], img.rgba[i + 3]];
}
