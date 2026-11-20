// Images a model can be given: PNG, JPEG, WebP and GIF, told apart by their
// first bytes (not by a file's name). Their size is read from their headers
// here, nowhere else, and their structure is walked through (chunks,
// segments, blocks) so that a file cut short or with a forged header is
// refused with a reason instead of reaching a model's API. An animated GIF
// is cut to its first frame byte by byte (it needs no decoder); an image too
// large to give is made smaller by a Resizer: in a page, the browser's
// decoder and an OffscreenCanvas (canvasResizer); elsewhere the embedder's,
// if it gave one. Nothing larger than MAX_PIXELS is decoded.

import { ToolError, shq } from './text.ts';

export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/** What a file's header says of the image in it. */
export interface ImageInfo {
  mimeType: ImageType;
  width: number;
  height: number;
  /** 1 for a still image; an animated one's frames. */
  frames: number;
  /** A JPEG of a kind a model's API may not decode ('lossless', '12-bit', ...): it is converted, as an animated WebP is. */
  odd?: string;
}

/** An image for a model (ToolOutput.images): its bytes, type and size in pixels. */
export interface ToolImage {
  mimeType: string;
  data: Uint8Array;
  width: number;
  height: number;
}

/** What a model is given of an image, at most. */
export interface ImageLimits {
  /** Pixels of the longer side. */
  maxSide: number;
  /** Bytes of the file given. */
  maxBytes: number;
}

/**
 * Makes an image fit `limits` (scaled down; as a JPEG if it must be smaller
 * still), or a still image of an animated one or an odd JPEG. What it gives
 * is checked: its type and size are read from its bytes.
 */
export type Resizer = (bytes: Uint8Array, limits: ImageLimits) => Promise<{ data: Uint8Array; mimeType: string; width: number; height: number }>;

/** The longer side given by default: about what models take whole (Claude's 1568 or 2576, OpenAI's 2048), and legible. */
export const DEFAULT_MAX_SIDE = 1600;
/**
 * Bytes given by default: their base64 is 5,000,000 bytes, within the smallest
 * limit for one image (5 MB of base64: Claude on Amazon Bedrock and Google
 * Cloud; the Claude API's own is 10 MB, OpenAI's is on the request).
 */
export const DEFAULT_MAX_BYTES = 3_750_000;
/** Pixels decoded at most (8192 x 8192: a 48-megapixel photo fits; 256 MiB as RGBA). Larger ones count as too large. */
export const MAX_PIXELS = 1 << 26;

const NAMES: Record<ImageType, string> = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/gif': 'GIF' };

/** The name of an image type for a model ('PNG'), or the type itself if it is none of these. */
export function typeName(mimeType: string): string {
  return NAMES[mimeType as ImageType] ?? mimeType;
}

/** "a PNG image, 37x23 pixels, 421 bytes[, animated (3 frames)]": what a model is told an image is. */
export function describeImage(info: Pick<ImageInfo, 'mimeType' | 'width' | 'height' | 'frames' | 'odd'>, bytes: number): string {
  return `a ${typeName(info.mimeType)} image${info.odd ? ` (${info.odd})` : ''}, ${info.width}x${info.height} pixels, ${bytes} bytes${info.frames > 1 ? `, animated (${info.frames} frames)` : ''}`;
}

/** Whether a model can be given the image as its file has it (an animated GIF: its first frame). */
export function givenAsIs(info: ImageInfo): boolean {
  return !info.odd && (info.frames === 1 || info.mimeType === 'image/gif');
}

/** A damaged file: what is wrong with it. */
class Damaged extends Error {}

const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const u16le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u24le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
const u32le = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const u32be = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const CUT = 'it is cut short';

function need(b: Uint8Array, end: number): void {
  if (end > b.length) throw new Damaged(CUT);
}

function sized(mimeType: ImageType, width: number, height: number, frames = 1, odd?: string): ImageInfo {
  if (!(width > 0 && height > 0)) throw new Damaged(`its size is ${width}x${height}`);
  return { mimeType, width, height, frames, ...(odd ? { odd } : {}) };
}

/** The type an image's first bytes say it is, or null. */
function sniff(b: Uint8Array): ImageType | null {
  if (b.length >= 8 && u32be(b, 0) === 0x89504e47 && u32be(b, 4) === 0x0d0a1a0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (ascii(b, 0, 6) === 'GIF87a' || ascii(b, 0, 6) === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * The image in `bytes`: null if they are not one of these four types; an
 * Error saying what is wrong if they start like one but are cut short or
 * damaged.
 */
export function imageInfo(bytes: Uint8Array): ImageInfo | null {
  const type = sniff(bytes);
  if (!type) return null;
  try {
    if (type === 'image/png') return png(bytes);
    if (type === 'image/jpeg') return jpeg(bytes);
    if (type === 'image/gif') return gifBlocks(bytes).info;
    return webp(bytes);
  } catch (err) {
    if (err instanceof Damaged) throw new Error(`starts like a ${NAMES[type]} image but is damaged (${err.message})`);
    throw err;
  }
}

// --- PNG: chunks, each with its CRC -------------------------------------------------------------------

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(b: Uint8Array, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function png(b: Uint8Array): ImageInfo {
  need(b, 33);
  if (u32be(b, 8) !== 13 || ascii(b, 12, 4) !== 'IHDR') throw new Damaged('it does not start with an IHDR chunk');
  let data = false;
  for (let at = 8; ; ) {
    need(b, at + 12);
    const length = u32be(b, at);
    const type = ascii(b, at + 4, 4);
    need(b, at + 12 + length);
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(b, at + 4, at + 8 + length) !== u32be(b, at + 8 + length)) {
      throw new Damaged(`its ${/^[A-Za-z]{4}$/.test(type) ? type : 'unnamed'} chunk is corrupt: its CRC does not match`);
    }
    if (type === 'IDAT') data = true;
    at += 12 + length;
    if (type === 'IEND') break;
  }
  if (!data) throw new Damaged('it has no image data');
  return sized('image/png', u32be(b, 16), u32be(b, 20));
}

// --- JPEG: segments to the first scan, then scans to the end of the image -------------------------------

/**
 * The kind of a frame header SOFn that not every decoder takes, or undefined for those all do: baseline
 * (SOF0), extended (SOF1) and progressive (SOF2). Bit 2 of n is hierarchical, bit 3 arithmetic coding,
 * the low two bits sequential, progressive or lossless.
 */
function jpegKind(marker: number): string | undefined {
  const n = marker & 0x0f;
  if (n <= 2) return undefined;
  return [n & 4 ? 'hierarchical' : '', n & 8 ? 'arithmetic-coded' : '', (n & 3) === 2 ? 'progressive' : (n & 3) === 3 ? 'lossless' : ''].filter(Boolean).join(', ');
}

const isFrameHeader = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function jpeg(b: Uint8Array): ImageInfo {
  let frame: { marker: number; precision: number; width: number; height: number } | null = null;
  let at = 2;
  // A marker: 0xFF, fill bytes (more 0xFF), its code.
  const marker = (): number => {
    need(b, at + 2);
    if (b[at] !== 0xff) throw new Damaged(`no marker at byte ${at}`);
    while (b[at] === 0xff) need(b, ++at + 1);
    return b[at++];
  };
  const segment = (m: number): number => {
    need(b, at + 2);
    const length = (b[at] << 8) | b[at + 1];
    if (length < 2) throw new Damaged(`a segment of length ${length}`);
    need(b, at + length);
    if (isFrameHeader(m)) {
      if (length < 8) throw new Damaged('its frame header is too short');
      frame = { marker: m, precision: b[at + 2], height: (b[at + 3] << 8) | b[at + 4], width: (b[at + 5] << 8) | b[at + 6] };
    }
    return at + length;
  };
  for (;;) {
    const m = marker();
    if (m === 0xd9) throw new Damaged('it ends before its image data');
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) continue;
    at = segment(m);
    if (m === 0xda) break;
  }
  if (!frame) throw new Damaged('its image data comes before its frame header');
  // The scans: entropy-coded data (an 0xFF in it is followed by 0, or is a restart marker), and segments between scans.
  for (;;) {
    while (at + 1 < b.length && !(b[at] === 0xff && b[at + 1] !== 0 && !(b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7))) at++;
    const m = marker();
    if (m === 0xd9) break;
    at = segment(m);
  }
  const f = frame as { marker: number; precision: number; width: number; height: number };
  const odd = jpegKind(f.marker) || (f.precision !== 8 ? `${f.precision}-bit` : undefined);
  return sized('image/jpeg', f.width, f.height, 1, odd);
}

// --- GIF: blocks, to the trailer --------------------------------------------------------------------------

interface GifBlocks {
  info: ImageInfo;
  /** End of the header, the logical screen and the global colour table. */
  head: number;
  /** The blocks up to the end of the first image: [start, end, label] (label 0x2c for the image, else the extension's). */
  first: [number, number, number][];
}

function gifBlocks(b: Uint8Array): GifBlocks {
  need(b, 13);
  const table = (flags: number) => (flags & 0x80 ? 3 * (2 << (flags & 7)) : 0);
  let at = 13 + table(b[10]);
  const head = at;
  const first: [number, number, number][] = [];
  let frames = 0;
  // Data sub-blocks: a length byte, so many bytes; a length of 0 ends them.
  const subBlocks = () => {
    for (;;) {
      need(b, at + 1);
      const n = b[at++];
      if (n === 0) return;
      need(b, (at += n));
    }
  };
  for (;;) {
    // Without its trailer after a whole image, a GIF has all its pictures: browsers show it.
    if (at >= b.length && frames > 0) break;
    need(b, at + 1);
    const start = at;
    const label = b[at++];
    if (label === 0x3b) break;
    if (label === 0x21) {
      need(b, at + 1);
      const ext = b[at++];
      subBlocks();
      if (frames === 0) first.push([start, at, ext]);
    } else if (label === 0x2c) {
      need(b, at + 9);
      at += 9 + table(b[at + 8]) + 1;
      subBlocks();
      if (++frames === 1) first.push([start, at, 0x2c]);
    } else throw new Damaged(`an unknown block (0x${label.toString(16)}) at byte ${start}`);
  }
  if (frames === 0) throw new Damaged('it has no image');
  return { info: sized('image/gif', u16le(b, 6), u16le(b, 8), frames), head, first };
}

/**
 * An animated GIF's first frame as a GIF of its own: the header and colour
 * table, the first image with its graphic control (transparency), the
 * trailer; no other frame, nor the looping block.
 */
export function firstGifFrame(bytes: Uint8Array): Uint8Array {
  const { head, first } = gifBlocks(bytes);
  const kept = first.filter(([, , label]) => label === 0x2c || label === 0xf9);
  const out = new Uint8Array(head + kept.reduce((n, [s, e]) => n + e - s, 0) + 1);
  out.set(bytes.subarray(0, head));
  let at = head;
  for (const [s, e] of kept) {
    out.set(bytes.subarray(s, e), at);
    at += e - s;
  }
  out[at] = 0x3b;
  return out;
}

// --- WebP: RIFF chunks; VP8 (lossy), VP8L (lossless), VP8X (extended: alpha, animation) ---------------------

/** The size of the picture in a VP8 or VP8L chunk's data at `d` (`n` bytes). */
function bitstreamSize(b: Uint8Array, type: string, d: number, n: number): [number, number] {
  if (type === 'VP8 ') {
    if (n < 10) throw new Damaged('its VP8 chunk is too short');
    if (b[d] & 1 || b[d + 3] !== 0x9d || b[d + 4] !== 0x01 || b[d + 5] !== 0x2a) throw new Damaged('its VP8 chunk does not start with a key frame');
    return [u16le(b, d + 6) & 0x3fff, u16le(b, d + 8) & 0x3fff];
  }
  if (n < 5 || b[d] !== 0x2f) throw new Damaged('its VP8L chunk has no signature');
  const bits = u32le(b, d + 1);
  if (bits >>> 29) throw new Damaged('its VP8L chunk is of an unknown version');
  return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
}

function webp(b: Uint8Array): ImageInfo {
  need(b, 20);
  const end = 8 + u32le(b, 4);
  need(b, end);
  const chunks: [string, number, number][] = [];
  for (let at = 12; at < end; ) {
    need(b, at + 8);
    const n = u32le(b, at + 4);
    if (at + 8 + n > end) throw new Damaged(CUT);
    chunks.push([ascii(b, at, 4), at + 8, n]);
    at += 8 + n + (n & 1);
  }
  const [type, d, n] = chunks[0] ?? ['', 0, 0];
  if (type === 'VP8 ' || type === 'VP8L') return sized('image/webp', ...bitstreamSize(b, type, d, n));
  if (type !== 'VP8X') throw new Damaged(`its first chunk is ${JSON.stringify(type)}`);
  if (n < 10) throw new Damaged('its VP8X chunk is too short');
  const [width, height] = [u24le(b, d + 4) + 1, u24le(b, d + 7) + 1];
  if (b[d] & 0x02) {
    const frames = chunks.filter(([t]) => t === 'ANMF').length;
    if (frames === 0) throw new Damaged('it is animated but has no frames');
    return sized('image/webp', width, height, frames);
  }
  const picture = chunks.find(([t]) => t === 'VP8 ' || t === 'VP8L');
  if (!picture) throw new Damaged('it has no picture');
  const [w, h] = bitstreamSize(b, ...picture);
  if (w !== width || h !== height) throw new Damaged(`its canvas is ${width}x${height} but its picture ${w}x${h}`);
  return sized('image/webp', width, height);
}

// --- fitting an image to a model's limits -----------------------------------------------------------------

/** `width`x`height` scaled to have at most `maxSide` pixels a side. */
export function fitSize(width: number, height: number, maxSide: number): [number, number] {
  const long = Math.max(width, height);
  if (long <= maxSide) return [width, height];
  const scale = maxSide / long;
  return width >= height ? [maxSide, Math.max(1, Math.round(height * scale))] : [Math.max(1, Math.round(width * scale)), maxSide];
}

/** What a model is told to do with an image it cannot be given: make a copy that fits, with a command. */
function advice(path: string, info: ImageInfo, limits: ImageLimits): string {
  const [w, h] = fitSize(info.width, info.height, limits.maxSide);
  const base = path.slice(path.lastIndexOf('/') + 1).replace(/\.[^.]*$/, '') || 'image';
  const out = `/tmp/${base}-view.${info.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`;
  const scale = w !== info.width || h !== info.height ? ` -vf scale=${w}:${h}` : '';
  return `To see it, make a copy that can be shown with a program in the sandbox, if it has one (such as: ffmpeg -i ${shq(path)} -frames:v 1${scale} ${shq(out)}), and read that.`;
}

/**
 * What a model is given of the image `bytes` at `path` (described by
 * `info`): the file as it is if it fits `limits` (an animated GIF: its first
 * frame), else what `resize` makes of it. A ToolError says why when it
 * cannot be given.
 */
export async function fitImage(path: string, bytes: Uint8Array, info: ImageInfo, limits: ImageLimits, resize: Resizer | null): Promise<ToolImage> {
  let data = bytes;
  if (info.mimeType === 'image/gif' && info.frames > 1) data = firstGifFrame(bytes);
  const what = `${path}: ${describeImage(info, bytes.byteLength)}`;
  const over = Math.max(info.width, info.height) > limits.maxSide || data.byteLength > limits.maxBytes;
  if (givenAsIs(info) && !over) return { mimeType: info.mimeType, data, width: info.width, height: info.height };
  if (info.width * info.height > MAX_PIXELS) throw new ToolError(`${what}: too large to decode here (more than ${MAX_PIXELS} pixels). ${advice(path, info, limits)}`);
  if (!resize) {
    const why = over ? `more than can be shown (at most ${limits.maxSide} pixels a side and ${limits.maxBytes} bytes), and this host cannot scale images` : 'it cannot be shown as it is, and this host cannot convert images';
    throw new ToolError(`${what}: ${why}. ${advice(path, info, limits)}`);
  }
  let made: Awaited<ReturnType<Resizer>>;
  try {
    made = await resize(data, { ...limits });
  } catch (err) {
    throw new ToolError(`${what}, but it could not be ${over ? 'scaled' : 'converted'} here: ${(err as Error)?.message ?? err}`);
  }
  let got: ImageInfo | null = null;
  try {
    got = made && made.data instanceof Uint8Array ? imageInfo(made.data) : null;
  } catch {
    // Damaged: as not an image.
  }
  const small = `${path}: the image could not be made small enough to show`;
  if (!got) throw new ToolError(`${small}: the copy is not a PNG, JPEG, WebP or GIF image`);
  if (!givenAsIs(got) || got.frames !== 1 || Math.max(got.width, got.height) > limits.maxSide || made.data.byteLength > limits.maxBytes) {
    throw new ToolError(`${small}: the copy is ${got.width}x${got.height} pixels, ${made.data.byteLength} bytes (at most ${limits.maxSide} pixels a side and ${limits.maxBytes} bytes are shown)`);
  }
  return { mimeType: got.mimeType, data: made.data, width: got.width, height: got.height };
}

// --- in a page: the browser's decoder and an OffscreenCanvas -------------------------------------------------

/**
 * The browser's Resizer, where there are createImageBitmap and OffscreenCanvas
 * (null elsewhere: Node, or a browser without them). It decodes the whole
 * image (in the browser's decoder, off this thread), draws it at the size
 * that fits, and encodes it: as its own type (PNG for a GIF) when it was
 * scaled or converted, then as a JPEG on white if that is too many bytes,
 * smaller each time until it fits.
 */
export function canvasResizer(): Resizer | null {
  if (typeof OffscreenCanvas !== 'function' || typeof createImageBitmap !== 'function') return null;
  return async (bytes, { maxSide, maxBytes }) => {
    const info = imageInfo(bytes);
    if (!info) throw new Error('not an image');
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: info.mimeType }));
    } catch (err) {
      throw new Error(`the browser could not decode it (${(err as Error)?.message ?? err}); it may be damaged, or of a kind the browser cannot read`);
    }
    try {
      // The bitmap's size, not the header's: the browser turns a JPEG as its EXIF orientation says.
      let [w, h] = fitSize(bitmap.width, bitmap.height, maxSide);
      const natural = info.mimeType === 'image/gif' ? 'image/png' : info.mimeType;
      let tries: [string, number][] = [
        ...((w !== bitmap.width || h !== bitmap.height || !givenAsIs(info)) ? [[natural, 0.9] as [string, number]] : []),
        ['image/jpeg', 0.85],
        ['image/jpeg', 0.7],
      ];
      for (;;) {
        for (const [type, quality] of tries) {
          const canvas = new OffscreenCanvas(w, h);
          const ctx = canvas.getContext('2d');
          if (!ctx) throw new Error('the browser gave no 2D canvas');
          if (type === 'image/jpeg') {
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, w, h);
          }
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bitmap, 0, 0, w, h);
          const blob = await canvas.convertToBlob({ type, quality });
          if (blob.size <= maxBytes) return { data: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type, width: w, height: h };
        }
        if (Math.max(w, h) <= 16) throw new Error(`even at ${w}x${h} pixels it is more than ${maxBytes} bytes`);
        [w, h] = [Math.max(1, Math.round(w * 0.7)), Math.max(1, Math.round(h * 0.7))];
        tries = [['image/jpeg', 0.7]];
      }
    } finally {
      bitmap.close();
    }
  };
}
