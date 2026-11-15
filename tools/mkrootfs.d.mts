// Types of tools/mkrootfs.mjs, for TypeScript callers (tests).

import type { ImageFigures, ImageSpecEntry } from './mkimage.mjs';

export function rootfsEntries(options?: { appsDir?: string }): ImageSpecEntry[];
export function buildRootfs(outFile: string, options?: { appsDir?: string }): ImageFigures & { bytes: number };
