// The desktop's file chooser (docs/desktop.md 选择框): what is asked of it and what it answers, the same whoever asks
// (box.display.pick(), the desktop's own windows, later a program of the box through the portal). What is asked comes
// from anyone who may call the display: each part is checked here, and the call is refused naming the part that is wrong.

import { utf8Length } from './textinput.ts';

/** What the chooser chooses: a file (or several) to open, a name to save as, a folder. */
export type PickKind = 'open' | 'save' | 'folder';

/** A choice of what is listed: files whose names match one of `patterns` (globs: `*`, `?`, `[...]`) or whose type is one of `mimes`. */
export interface PickFilter {
  name: string;
  patterns: string[];
  mimes: string[];
}

export interface PickOptions {
  kind: PickKind;
  /** Several files (open) or folders (folder) at once. */
  multiple: boolean;
  /** The window's title ('' : the kind's), the accept button's word ('': the kind's). Text only. */
  title: string;
  acceptLabel: string;
  filters: PickFilter[];
  /** The filter chosen first (an index of `filters`), or null: the first. */
  currentFilter: number | null;
  /** The name a save starts with. */
  currentName: string;
  /** The folder it starts in, if there is such a folder ('' : none given). */
  currentFolder: string;
  /** The window it is over (modal), or null: a window of its own. */
  window: number | null;
  /** Who asks (a program's name): the folder it was last accepted in is where it starts next time. */
  app: string;
}

/** The paths chosen, with the filter that was chosen last (an index of the options' filters); or nothing chosen. */
export type PickAnswer = { paths: string[]; filter?: number } | { cancel: true };

/**
 * The most of each part, as the programs that ask have them (an office suite's or a painter's open dialog has a couple of
 * hundred filters), the same for the portal: filters, patterns and types of each; UTF-8 bytes of a pattern or a type, of
 * the title, the accept button's word, a filter's name and `app`, of `currentName` and `currentFolder`.
 */
export const PICK_FILTERS_MAX = 256;
export const PICK_PATTERNS_MAX = 256;
export const PICK_GLOB_MAX = 255;
export const PICK_TEXT_MAX = 1024;
export const PICK_NAME_MAX = 255;
/** The most UTF-8 bytes of a path in the box (`currentFolder`, each of an answer's), and the most paths an answer has. */
export const PATH_MAX = 4096;
const PICK_PATHS_MAX = 4096;

/** Whether `s` is longer than `max` UTF-8 bytes: counted only where its length leaves it in doubt (a long one is not gone through). */
export const over = (s: string, max: number): boolean => s.length > max || (s.length * 3 > max && utf8Length(s) > max);

/** An absolute path in the box (no NUL, at most PATH_MAX bytes). */
export const filesPath = (path: unknown): path is string => typeof path === 'string' && path.startsWith('/') && !path.includes('\0') && !over(path, PATH_MAX);

/** `options` as PickOptions (what is left out: its default), or an Error naming the part that is wrong (EINVAL's words). */
export function checkPick(options: unknown): PickOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw new Error('pick: the options are not an object');
  const o = options as Record<string, unknown>;
  const text = (v: unknown, name: string, max = PICK_TEXT_MAX): string => {
    if (v === undefined || v === null) return '';
    if (typeof v !== 'string') throw new Error(`pick: ${name} is not a string`);
    if (over(v, max)) throw new Error(`pick: ${name} is longer than ${max} bytes`);
    return v;
  };
  const list = (v: unknown, name: string): string[] => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) throw new Error(`pick: ${name} is not an array`);
    if (v.length > PICK_PATTERNS_MAX) throw new Error(`pick: ${name} has more than ${PICK_PATTERNS_MAX}`);
    return v.map((s, i) => text(s, `${name}[${i}]`, PICK_GLOB_MAX));
  };
  if (o.kind !== 'open' && o.kind !== 'save' && o.kind !== 'folder') throw new Error(`pick: kind is not 'open', 'save' or 'folder': ${String(o.kind).slice(0, 40)}`);
  if (o.multiple !== undefined && typeof o.multiple !== 'boolean') throw new Error('pick: multiple is not a boolean');
  if (o.filters !== undefined && o.filters !== null && !Array.isArray(o.filters)) throw new Error('pick: filters is not an array');
  const given = (o.filters ?? []) as unknown[];
  if (given.length > PICK_FILTERS_MAX) throw new Error(`pick: filters has more than ${PICK_FILTERS_MAX}`);
  const filters = given.map((f, i): PickFilter => {
    if (typeof f !== 'object' || f === null || Array.isArray(f)) throw new Error(`pick: filters[${i}] is not an object`);
    const g = f as Record<string, unknown>;
    return { name: text(g.name, `filters[${i}].name`), patterns: list(g.patterns, `filters[${i}].patterns`), mimes: list(g.mimes, `filters[${i}].mimes`) };
  });
  const current = o.currentFilter ?? null;
  if (current !== null && (!Number.isInteger(current) || (current as number) < 0 || (current as number) >= filters.length)) throw new Error('pick: currentFilter is not an index of filters');
  const window = o.window ?? null;
  if (window !== null && (!Number.isSafeInteger(window) || (window as number) < 1)) throw new Error('pick: window is not a window id');
  return {
    kind: o.kind,
    multiple: o.multiple === true && o.kind !== 'save',
    title: text(o.title, 'title'),
    acceptLabel: text(o.acceptLabel, 'acceptLabel'),
    filters,
    currentFilter: current as number | null,
    currentName: text(o.currentName, 'currentName', PICK_NAME_MAX),
    currentFolder: text(o.currentFolder, 'currentFolder', PATH_MAX),
    window: window as number | null,
    app: text(o.app, 'app'),
  };
}

/** The page's answer to `o` as a PickAnswer, or null where it is none (absolute paths, one unless multiple; a filter of `o`'s). */
export function checkAnswer(answer: unknown, o: PickOptions): PickAnswer | null {
  if (typeof answer !== 'object' || answer === null) return null;
  const a = answer as Record<string, unknown>;
  if (a.cancel === true) return { cancel: true };
  const { paths, filter } = a;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > (o.multiple ? PICK_PATHS_MAX : 1)) return null;
  if (!paths.every(filesPath)) return null;
  if (filter !== undefined && (!Number.isInteger(filter) || (filter as number) < 0 || (filter as number) >= o.filters.length)) return null;
  return filter === undefined ? { paths } : { paths, filter: filter as number };
}
