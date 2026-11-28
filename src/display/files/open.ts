// What a file is by its name, and what opens it (docs/desktop.md 文件窗口): its type (a MIME type, as the box's desktop
// entries name what they handle in MimeType), the application registered for it, what the shell previews itself, and
// the picture and the words it is shown with. The desktop and the file windows ask the same questions here.

import type { AppInfo } from '../apps.ts';

/** What a file is drawn as: the shell's own pictures (icons.ts), and its words for the type (words.ts). */
export type FileKind = 'folder' | 'file' | 'text' | 'code' | 'image' | 'audio' | 'video' | 'archive' | 'pdf' | 'doc' | 'sheet' | 'slides' | 'app';

/** Extensions by kind, each with its MIME type (the first of a kind's list is what a bare kind means). */
const TYPES: [FileKind, Record<string, string>][] = [
  ['text', { txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', log: 'text/plain', ini: 'text/plain', conf: 'text/plain', cfg: 'text/plain', rtf: 'application/rtf' }],
  [
    'code',
    {
      json: 'application/json', js: 'text/javascript', mjs: 'text/javascript', cjs: 'text/javascript', ts: 'text/x-typescript', tsx: 'text/x-typescript', jsx: 'text/javascript',
      css: 'text/css', html: 'text/html', htm: 'text/html', xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml', toml: 'application/toml',
      sh: 'application/x-shellscript', bash: 'application/x-shellscript', py: 'text/x-python', rs: 'text/rust', c: 'text/x-csrc', h: 'text/x-chdr', cc: 'text/x-c++src',
      cpp: 'text/x-c++src', hpp: 'text/x-c++hdr', go: 'text/x-go', java: 'text/x-java', rb: 'application/x-ruby', php: 'application/x-php', sql: 'application/sql',
      lua: 'text/x-lua', desktop: 'application/x-desktop',
    },
  ],
  ['image', { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' }],
  ['audio', { mp3: 'audio/mpeg', wav: 'audio/x-wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', opus: 'audio/ogg' }],
  ['video', { mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', avi: 'video/x-msvideo' }],
  ['archive', { zip: 'application/zip', tar: 'application/x-tar', gz: 'application/gzip', tgz: 'application/gzip', bz2: 'application/x-bzip2', xz: 'application/x-xz', zst: 'application/zstd', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar' }],
  ['pdf', { pdf: 'application/pdf' }],
  [
    'doc',
    {
      docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword', odt: 'application/vnd.oasis.opendocument.text',
      dotx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.template',
    },
  ],
  [
    'sheet',
    {
      xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel', ods: 'application/vnd.oasis.opendocument.spreadsheet',
      csv: 'text/csv', tsv: 'text/tab-separated-values', xlsm: 'application/vnd.ms-excel.sheet.macroenabled.12',
    },
  ],
  ['slides', { pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', ppt: 'application/vnd.ms-powerpoint', odp: 'application/vnd.oasis.opendocument.presentation' }],
];

const BY_EXT = /* @__PURE__ */ new Map<string, { kind: FileKind; mime: string }>(/* @__PURE__ */ TYPES.flatMap(([kind, exts]) => Object.entries(exts).map(([ext, mime]) => [ext, { kind, mime }])));

/** A name's extension, lower case, without the dot: '' for none (a leading dot is none: ".bashrc"). */
export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** What a file named `name` is, by its extension: its kind and MIME type ('file', none: not known). */
export function typeOf(name: string): { kind: FileKind; mime: string | null } {
  return BY_EXT.get(extOf(name)) ?? { kind: 'file', mime: null };
}

/**
 * The application that opens a file named `name`: of `apps` (as apps() lists them, in its order), the first program
 * (not a Link, not a package; one out of the menus too: NoDisplay) whose MimeType has the file's type, and no launcher
 * on the desktop (its application is listed itself). None: the shell previews it, or downloads it.
 */
export function appFor(apps: readonly AppInfo[], name: string): AppInfo | undefined {
  const { mime } = typeOf(name);
  return mime === null ? undefined : apps.find((a) => a.type === 'Application' && !a.desktop && a.mimeTypes.includes(mime));
}

/**
 * How the shell itself shows a file no application opens: an image as a picture, a text as text; one whose name does
 * not say is looked at ('sniff': text if its start is, looksLikeText()); anything else is downloaded.
 */
export function previewOf(name: string): 'image' | 'text' | 'sniff' | 'download' {
  const { kind } = typeOf(name);
  if (kind === 'image') return 'image';
  if (kind === 'text' || kind === 'code' || extOf(name) === 'csv' || extOf(name) === 'tsv') return 'text';
  return extOf(name) === '' ? 'sniff' : 'download';
}

/** Whether `bytes` (the start of a file) look like text: no NUL, UTF-8 (a sequence cut at the end is fine). */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * A name not in `taken` made of `name`: itself if free, else "a (2).txt", "a (3).txt", … (before a file's extension; a
 * directory's whole name).
 */
export function freeName(name: string, taken: { has(name: string): boolean }, dir = false): string {
  if (!taken.has(name)) return name;
  const dot = dir ? -1 : name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 2; ; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!taken.has(next)) return next;
  }
}

/** Why `name` is no name for one entry (the code of the words that say so), or null: it is one. */
export function badName(name: string): 'empty' | 'slash' | 'dots' | 'long' | null {
  if (name === '') return 'empty';
  if (name === '.' || name === '..') return 'dots';
  if (name.includes('/') || name.includes('\0')) return 'slash';
  return new TextEncoder().encode(name).byteLength > 255 ? 'long' : null;
}

/** A size as people read it: bytes, then KB, MB, GB by 1024, one decimal below 10. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) (v /= 1024), u++;
  return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ${units[u]}`;
}
