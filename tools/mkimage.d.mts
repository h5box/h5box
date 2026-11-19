// Types of tools/mkimage.mjs, for TypeScript callers (tests).

export interface ImageSpecEntry {
  path: string;
  type?: 'file' | 'dir' | 'symlink' | 'link' | 'char' | 'block' | 'fifo';
  mode?: number;
  uid?: number;
  gid?: number;
  /** ms since the epoch */
  mtime?: number;
  data?: string | Uint8Array;
  source?: string;
  target?: string;
  rdev?: number;
}

export interface BuildOptions {
  entries?: ImageSpecEntry[];
  chunkSize?: number;
  /** Time of entries that have none, ms since the epoch. */
  mtime?: number;
}

export interface ImageFigures {
  id: string;
  /** The image's digest: the SHA-256 of its header and index (hex), what boot({ rootfsSha256 }) takes. */
  sha256: string;
  entries: number;
  files: number;
  /** Total size of the files' contents. */
  size: number;
  /** Size of the content stream (identical files once). */
  stored: number;
  chunks: number;
}

export function entriesFromDirectory(
  hostDir: string,
  guestDir?: string,
  options?: { mtime?: number; keepOwners?: boolean },
): ImageSpecEntry[];
export function buildImage(options?: BuildOptions): ImageFigures & { image: Uint8Array };
export function writeImage(file: string, options?: BuildOptions): ImageFigures & { bytes: number };

export interface CheckedImage {
  /** 3; 1 and 2 are those written before (2: a layer), with CRC-32s. */
  version: number;
  id: string;
  /** The SHA-256 of its header and index (it pins the chunks of version 3 only). */
  sha256: string;
  /** A layer's lower images, else null. */
  lower: string[] | null;
  /** A layer of version 3: the digests of its lower images. */
  lowerSha256: string[] | null;
  /** A layer's directories kept in memory under storages, by their path in the box (ImageIndex.local). */
  local: string[];
  /** Length of the content stream. */
  size: number;
  entries: number;
  files: number;
  whiteouts: number;
  /** Files whose contents are in a lower image. */
  below: number;
}

/** Reads a whole image as a box would, every chunk against its checksum; with `sha256`, pinned by it. Throws on damage. */
export function checkImage(bytes: Uint8Array, options?: { sha256?: string }): Promise<CheckedImage>;
