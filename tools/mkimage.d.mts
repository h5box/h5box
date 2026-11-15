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
