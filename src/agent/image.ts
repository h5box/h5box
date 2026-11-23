// Images a model can be given: PNG, JPEG, WebP and GIF. What a file is, its
// size and whether it is whole are read from its bytes (shared/image.ts);
// here, what a model is given of it: the file as it is, an animated GIF's
// first frame, or, for an image too large to give, a smaller one made by a
// Resizer: in a page, the browser's decoder and an OffscreenCanvas
// (canvasResizer); elsewhere the embedder's, if it gave one. Nothing larger
// than MAX_PIXELS is decoded.

import { firstGifFrame, imageInfo, typeName, type ImageInfo } from '../shared/image.ts';
import { ToolError, shq } from './text.ts';

export { firstGifFrame, imageInfo, typeName, type ImageInfo, type ImageType } from '../shared/image.ts';

/** An image for a model (ToolOutput.images): its bytes, type and size in pixels. */
export interface ToolImage {
  mimeType: string;
  data: Uint8Array;
  width: number;
  height: number;
  /** 'original': positions on it matter (a desktop's screenshot): an API that would scale it is asked not to (OpenAI's detail). */
  detail?: 'original';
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


/** "a PNG image, 37x23 pixels, 421 bytes[, animated (3 frames)]": what a model is told an image is. */
export function describeImage(info: Pick<ImageInfo, 'mimeType' | 'width' | 'height' | 'frames' | 'odd'>, bytes: number): string {
  return `a ${typeName(info.mimeType)} image${info.odd ? ` (${info.odd})` : ''}, ${info.width}x${info.height} pixels, ${bytes} bytes${info.frames > 1 ? `, animated (${info.frames} frames)` : ''}`;
}

/** Whether a model can be given the image as its file has it (an animated GIF: its first frame). */
export function givenAsIs(info: ImageInfo): boolean {
  return !info.odd && (info.frames === 1 || info.mimeType === 'image/gif');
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
 * What a model is given of the image `bytes` at `path` in the box (described
 * by `info`): the file as it is if it fits `limits` (an animated GIF: its
 * first frame), else what `resize` makes of it. A ToolError says why when it
 * cannot be given, and what the model can do about the file.
 */
export function fitImage(path: string, bytes: Uint8Array, info: ImageInfo, limits: ImageLimits, resize: Resizer | null): Promise<ToolImage> {
  return fit(path, ` ${advice(path, info, limits)}`, bytes, info, limits, resize);
}

/** What toolImage() takes besides the bytes: the limits (default: DEFAULT_MAX_SIDE, DEFAULT_MAX_BYTES) and two more. */
export interface ToolImageOptions extends Partial<ImageLimits> {
  /** Makes an image over the limits fit. Default: the browser's (an OffscreenCanvas), where there is one. */
  resize?: Resizer;
  /** What the errors call the image. Default: "the image". */
  name?: string;
}

/**
 * What a model is given of the image in `bytes`, as the file tools give an
 * image file, for an image that is no file of the box (a page a PDF viewer
 * rendered, a chart the embedder drew): the bytes as they are if they fit the
 * limits (an animated GIF: its first frame), else a smaller copy (as a JPEG
 * if it must be smaller still). A ToolError says why when it cannot be given:
 * no PNG, JPEG, WebP or GIF image, a damaged one, one too large to decode, or
 * nothing here that scales images (under Node, without `resize`).
 */
export async function toolImage(bytes: Uint8Array, options: ToolImageOptions = {}): Promise<ToolImage> {
  const name = options.name ?? 'the image';
  const limits: ImageLimits = { maxSide: options.maxSide ?? DEFAULT_MAX_SIDE, maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES };
  for (const [key, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${key} must be a positive integer`);
  }
  let info: ImageInfo | null;
  try {
    info = imageInfo(bytes);
  } catch (err) {
    throw new ToolError(`${name} ${(err as Error).message}`);
  }
  if (!info) throw new ToolError(`${name} is not a PNG, JPEG, WebP or GIF image`);
  return fit(name, '', bytes, info, limits, options.resize ?? canvasResizer());
}

/** fitImage() and toolImage(): `name` is what the errors call the image, `tip` what they end with. */
async function fit(name: string, tip: string, bytes: Uint8Array, info: ImageInfo, limits: ImageLimits, resize: Resizer | null): Promise<ToolImage> {
  let data = bytes;
  if (info.mimeType === 'image/gif' && info.frames > 1) data = firstGifFrame(bytes);
  const what = `${name}: ${describeImage(info, bytes.byteLength)}`;
  const over = Math.max(info.width, info.height) > limits.maxSide || data.byteLength > limits.maxBytes;
  if (givenAsIs(info) && !over) return { mimeType: info.mimeType, data, width: info.width, height: info.height };
  if (info.width * info.height > MAX_PIXELS) throw new ToolError(`${what}: too large to decode here (more than ${MAX_PIXELS} pixels).${tip}`);
  if (!resize) {
    const why = over ? `more than can be shown (at most ${limits.maxSide} pixels a side and ${limits.maxBytes} bytes), and this host cannot scale images` : 'it cannot be shown as it is, and this host cannot convert images';
    throw new ToolError(`${what}: ${why}.${tip}`);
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
  const small = `${name}: the image could not be made small enough to show`;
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
