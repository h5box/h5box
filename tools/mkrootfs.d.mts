// Types of tools/mkrootfs.mjs, for TypeScript callers (tests, embedders that build their own image).

import type { ImageFigures, ImageSpecEntry } from './mkimage.mjs';

export interface RootfsOptions {
  /** The programs to put in the image: every file of the directory (docs/images.md); without it, the toolbox alone. */
  appsDir?: string;
  /** Only these of them, by file name without its extension (busybox, node, npm), with what they need and want. */
  programs?: string[];
  /**
   * Python packages to install (project names): the wheel of each in `appsDir`/wheels, put into site-packages as
   * the box's pip would install it (tools/wheels.mjs installEntries), with the packages it needs that the wheels
   * there have (as pip installs dependencies); python3 comes along. Throws on a name without one wheel there, on a
   * wheel the box cannot use, on two packages with the same file.
   */
  wheels?: string[];
  /**
   * The embedder's own files (docs/images.md, "放自己的文件"): each host directory `from` at `to` (absolute) in
   * the image, after the system and in this order. A later file replaces what is at its path, directories merge
   * (one the system has keeps its mode, as with cp -r); owned by root, with the image's time. Throws on a `from`
   * that is not a directory or a `to` that is not absolute.
   */
  extra?: { from: string; to: string }[];
  /** What falls short (a file left out for lack of another, a program without a part: HTTPS, its data), and each
   * file of `extra` that replaces one of the system's. */
  onWarning?: (message: string) => void;
  /**
   * Paths of the image (a file, or a directory with what it holds) that lead its data, in this order (BuildOptions.first):
   * what a boot reads, for the first read of the image to bring. A path the image has not is a warning and left out.
   */
  first?: string[];
  /** Optional paths laid out contiguously after `first` (BuildOptions.colocate), without adding them to `warm`. */
  colocate?: string[];
  /** Chunk compression level passed to writeImage (default 9; 0 stores chunks uncompressed, for test images). */
  level?: number;
}

/** Files that cannot work without others (left out without them), and files without which a part does not work. */
export const NEEDS: Record<string, string[]>;
export const WANTS: Record<string, string[]>;
/** The files of `appsDir` an image takes (file name -> host path) and the warnings; throws on an unknown name, a
 * missing need or a node.jsexe the kernel would not run. */
export function appFiles(appsDir: string | undefined, programs?: string[]): { files: Map<string, string>; warnings: string[] };
export function allPrograms(appsDir: string | undefined): string[];
export function busyboxApplets(binary: string): Promise<string[]>;
/** Program `name`'s desktop entry and icon in `appsDir` (<name>.desktop, .svg, .png), as image entries (docs/desktop.md). */
export function desktopEntries(appsDir: string | undefined, name: string): ImageSpecEntry[];
export function rootfsEntries(options?: RootfsOptions): Promise<ImageSpecEntry[]>;
/**
 * matplotlib's font cache for an image of `entries` (all of them: rootfsEntries' and the files added after), as
 * entries to append: with matplotlib in the image, the one file its first import writes (/root/.cache/matplotlib/
 * fontlist-v<version>.json), made by the image's python3 in a kernel under Node; without matplotlib, none. When it
 * cannot be made, a warning and none. buildRootfs (and the command line) append it last.
 */
export function fontCacheEntries(entries: ImageSpecEntry[], options?: { onWarning?: (message: string) => void }): Promise<ImageSpecEntry[]>;
export function buildRootfs(outFile: string, options?: RootfsOptions): Promise<ImageFigures & { bytes: number; warnings: string[] }>;
/** The stand-ins for native packages without a wasm32 build, as image entries (src/nodejs/standins.cjs). */
export function standinEntries(): ImageSpecEntry[];
