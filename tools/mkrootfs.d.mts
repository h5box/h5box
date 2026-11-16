// Types of tools/mkrootfs.mjs, for TypeScript callers (tests).

import type { ImageFigures, ImageSpecEntry } from './mkimage.mjs';

export function busyboxApplets(binary: string): Promise<string[]>;
export function rootfsEntries(options?: { appsDir?: string }): Promise<ImageSpecEntry[]>;
export function buildRootfs(outFile: string, options?: { appsDir?: string }): Promise<ImageFigures & { bytes: number }>;
/** The stand-ins for native packages without a wasm32 build, as image entries (src/nodejs/standins.cjs). */
export function standinEntries(): ImageSpecEntry[];
