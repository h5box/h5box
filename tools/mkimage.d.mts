// Types of tools/mkimage.mjs, for embedders that build their own image and for tests. Putting
// rootfsEntries() (tools/mkrootfs.mjs) and entriesFromDirectory() together and writing them with
// writeImage() or buildImage() is a supported way (docs/images.md, "放自己的文件"): the signatures of
// these functions do not change unannounced; a change is written down there.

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
  /** When true and the file is a Wasm module, pre-normalize it via prepareModule() for runtime's zero-copy fast path. */
  prepareWasm?: boolean;
  target?: string;
  rdev?: number;
}

export interface BuildOptions {
  entries?: ImageSpecEntry[];
  chunkSize?: number;
  /** Time of entries that have none, ms since the epoch. */
  mtime?: number;
  /** zlib's deflate level for the chunks, 0–9 (default 9); 0 stores them as they are, quick for an image looked into once. */
  level?: number;
  /**
   * Absolute paths (a file, or a directory with what it holds, laid out as the tree would) that lead the data, in this
   * order, the rest following in the tree's order: what a boot reads, which the first read of the image then brings
   * with its index (the index's `warm` says how much; the kernel asks for what that read cut off at once). Throws on a path the image does not have.
   */
  first?: string[];
  /**
   * Optional absolute paths laid out contiguously right after `first` (outside `warm`), so directory files
   * stay adjacent even when another path earlier in tree order holds identical bytes. Missing paths are ignored.
   */
  colocate?: string[];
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

/** Splits `<host dir>[:<guest dir>]` at the first colon, as the command lines take it; `to` is / when left out. */
export function splitDirSpec(spec: string): { from: string; to: string };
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
