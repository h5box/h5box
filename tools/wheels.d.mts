// Types of tools/wheels.mjs, for TypeScript callers (tests, embedders that build their own image).

/** The platform tag of the box's wheels. */
export const PLATFORM: string;
/** The suffix of the box's extension modules. */
export const EXT_SUFFIX: string;

export interface ZipEntry {
  name: string;
  method: number;
  crc: number;
  size: number;
  /** The bytes as stored (compressed). */
  raw: Uint8Array;
  madeBy: number;
  flags: number;
  time: number;
  date: number;
  internalAttr: number;
  externalAttr: number;
  /** writeZip: new content, compressed as the entry was. */
  content?: Uint8Array;
}
export function readZip(bytes: Uint8Array): ZipEntry[];
export function entryData(e: ZipEntry): Uint8Array;
export function writeZip(entries: ZipEntry[]): Uint8Array;

export function normalizeName(name: string): string;
export function wheelName(file: string): { distribution: string; version: string; tags: string[] };
export function supportedTag(tag: string): boolean;
/** Whether a requirement's environment marker (PEP 508, after the `;`) holds in the box; one it cannot read does. */
export function markerApplies(marker: string): boolean;
export function headers(text: string): Map<string, string[]>;
export function parseCsv(text: string): string[][];
export function csvText(rows: string[][]): string;
export function recordHash(data: Uint8Array): string;

export interface OpenWheel {
  distribution: string;
  version: string;
  tags: string[];
  /** The files, by name. */
  entries: Map<string, ZipEntry>;
  /** Its <name>-<version>.dist-info directory. */
  distInfo: string;
  wheel: Map<string, string[]>;
  metadata: Map<string, string[]>;
  record: string[][];
}
export function openWheel(file: string, bytes: Uint8Array): OpenWheel;
/** What keeps the box from installing the wheel or loading its extension modules (empty: nothing), and what it is. */
export function checkWheel(file: string, bytes: Uint8Array): { problems: string[]; summary: string };
export function repackWheel(
  file: string,
  bytes: Uint8Array,
  opts?: { flags?: string[]; jobs?: number },
): Promise<{ bytes: Uint8Array; before: number; after: number; libs: number }>;
/** Writes a static package index (PEP 503) of the wheels to outDir/simple; returns the projects. */
export function writeIndex(outDir: string, wheels: string[], opts?: { url?: string }): string[];

/** pip's name for the tool that installed a package (.dist-info/INSTALLER). */
export const INSTALLER: string;
/**
 * What installing the wheel into an image puts there, as the box's pip would: image entries (site-packages, scripts,
 * .dist-info with INSTALLER, REQUESTED unless `requested` is false (a dependency) and RECORD), the project's
 * normalized name, its version and what it needs in the box (Requires-Dist whose marker, if any, holds there).
 * Throws on a wheel checkWheel finds fault with.
 */
export function installEntries(
  file: string,
  bytes: Uint8Array,
  opts: { site: string; prefix?: string; python: string; requested?: boolean },
): { project: string; version: string; entries: { path: string; data: Uint8Array; mode: number }[]; requires: string[] };
