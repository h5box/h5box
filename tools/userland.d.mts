// Types of tools/userland.mjs, for TypeScript callers (tests).

import type { ImageSpecEntry } from './mkimage.mjs';

export interface OnDemandProgram {
  /** demo/apps/<app>.wasm, installed as /usr/bin/<app>; none for a line that is only data. */
  app?: string;
  /** The names a multi-call program answers to (default [app]). */
  commands?: string[];
  /** Commands that are a shell script around it: name -> body after #!/bin/sh. */
  scripts?: Record<string, string>;
  /** Files it reads: demo/apps/<data>.tar.gz, unpacked at /. */
  data?: string;
}

export const COREUTILS: string[];
export const ON_DEMAND: OnDemandProgram[];
export function onDemandCommands(apps: { has(app: string): boolean }): Map<string, string>;
export function onDemandEntries(
  apps: { has(app: string): boolean },
  entries: ImageSpecEntry[],
  unpack?: (name: string) => ImageSpecEntry[] | null,
): ImageSpecEntry[];
export function shims(apps: { has(app: string): boolean }): Record<string, string>;
export function shimEntries(has: (path: string) => boolean, apps: { has(app: string): boolean }): ImageSpecEntry[];
export interface OfficeCtlApp {
  app: string;
  label: string;
  commandsHint: string;
  offlineCommands: string | null;
  offlineCliTools?: string;
  liveCommands: string;
  commandsFormat: string;
  common: string;
  note?: string;
  commandsCase: string;
}

export const OFFICE_CTL_APPS: OfficeCtlApp[];
export function officeCtlEntries(apps: { has(app: string): boolean }): ImageSpecEntry[];
export function agentNotes(apps: { has(app: string): boolean }): string;
