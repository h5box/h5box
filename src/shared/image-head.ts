// The first read of an image on a web server, which the page makes while the kernel starts (boot(), docs/images.md).
// Both sides use it, so the page knows what the kernel would have asked for; this module holds nothing of the image format.

/**
 * What the first request of an image asks for: the header and the whole index, unless the index is
 * longer (then one more request brings the rest). One chunk: the demo's index is about 90 KiB, and what
 * follows it is the start of the first files (/bin: the shell), which a boot reads next anyway.
 */
export const HEAD_PROBE = 256 * 1024;

/** The Cache API cache the kernel keeps an image's chunks in (and, for an image pinned by a digest, its header and index). */
export const IMAGE_CACHE = 'h5box-images';
/** Where cache keys live, under the image's origin; nothing is ever fetched from there. */
export const IMAGE_CACHE_PATH = '/.h5box-image/';

/**
 * The key of the header and index of the image at `url` that `sha256` (lowercase) pins: kept in the cache only for
 * such an image, as they are and with nothing else, and used only after their SHA-256 is that value (openImageUrl).
 */
export const pinnedHeadKey = (url: string, sha256: string): string => new URL(`${IMAGE_CACHE_PATH}pinned/${sha256}?${encodeURIComponent(url)}`, url).href;

/**
 * The answer to that request as the page got it: the body of a 206 response and the two headers the kernel
 * checks it by (the kernel judges it as it would one of its own, HttpSource.adopt).
 */
export interface ImageFirst {
  bytes: Uint8Array;
  etag: string | null;
  /** The Content-Range header. */
  range: string | null;
}

/**
 * Makes the first request of the image at `url` as the kernel would (`no-cache`: the server is asked every time, the
 * HTTP cache answers when it says nothing changed). Anything but a 206 with its body (a server that ignores Range
 * answers 200 with the whole file: that is cancelled at once), or any failure: null, and the kernel reads it itself.
 * `sha256`: the digest the image is pinned by, if one is given: with the image's header and index in the cache under it, null too.
 */
export async function prefetchImageHead(url: string, sha256?: string | null): Promise<ImageFirst | null> {
  try {
    // An image pinned by a digest whose header and index the cache has: the kernel takes them from there, and asks for nothing.
    if (sha256 && typeof caches !== 'undefined' && (await (await caches.open(IMAGE_CACHE)).match(pinnedHeadKey(url, sha256)))) return null;
    const res = await fetch(url, { headers: { Range: `bytes=0-${HEAD_PROBE - 1}` }, cache: 'no-cache' });
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    return { bytes: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get('ETag'), range: res.headers.get('Content-Range') };
  } catch {
    return null;
  }
}
