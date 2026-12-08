// What a file is by its name, and what opens it (docs/desktop.md 文件窗口): its type (a MIME type, as the box's desktop
// entries name what they handle in MimeType), the application registered for it, what the shell previews itself, and
// the picture and the words it is shown with. The desktop and the file windows ask the same questions here.

import type { AppInfo } from '../apps.ts';

/** What a file is drawn as: the shell's own pictures (icons.ts), and its words for the type (words.ts). */
export type FileKind = 'folder' | 'file' | 'text' | 'code' | 'image' | 'audio' | 'video' | 'archive' | 'pdf' | 'doc' | 'sheet' | 'slides' | 'app';

/** Extensions by kind, each with its MIME type (the first of a kind's list is what a bare kind means; 'file' holds extensions with a known MIME type and no dedicated icon kind). */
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
  [
    'file',
    {
      sc: 'application/x-modeling', scprt: 'application/x-modeling', scasm: 'application/x-modeling',
      step: 'model/step', stp: 'model/step', iges: 'model/iges', igs: 'model/iges',
      stl: 'model/stl', '3mf': 'model/3mf', obj: 'model/obj', glb: 'model/gltf-binary', gltf: 'model/gltf+json',
      dxf: 'image/vnd.dxf', dwg: 'image/vnd.dwg', dwt: 'image/vnd.dwg',
      pcraft: 'application/x-photocraft', psd: 'image/vnd.adobe.photoshop', psb: 'image/x-psb', tif: 'image/tiff', tiff: 'image/tiff',
      tga: 'image/x-tga', exr: 'image/x-exr', qoi: 'image/qoi', pnm: 'image/x-portable-anymap', pbm: 'image/x-portable-bitmap',
      pgm: 'image/x-portable-graymap', ppm: 'image/x-portable-pixmap', ora: 'image/openraster', kra: 'application/x-krita', krz: 'application/x-krita',
      pdn: 'image/x-paintnet', hdr: 'image/vnd.radiance', dng: 'image/x-adobe-dng', cr2: 'image/x-canon-cr2',
      nef: 'image/x-nikon-nef', nrw: 'image/x-nikon-nef', arw: 'image/x-sony-arw', pef: 'image/x-pentax-pef',
      rw2: 'image/x-panasonic-rw2', raf: 'image/x-fuji-raf', '3fr': 'image/x-hasselblad-3fr', fff: 'image/x-hasselblad-3fr',
    },
  ],
];

const BY_EXT = /* @__PURE__ */ new Map<string, { kind: FileKind; mime: string }>(/* @__PURE__ */ TYPES.flatMap(([kind, exts]) => Object.entries(exts).map(([ext, mime]) => [ext, { kind, mime }])));

/** Whether MIME type `mime` is one of the table's (`type/*`: of that type), not minding case. */
export function knownMime(mime: string): boolean {
  const m = mime.toLowerCase();
  for (const t of BY_EXT.values()) if (t.mime === m || (m.endsWith('/*') && t.mime.startsWith(m.slice(0, -1)))) return true;
  return false;
}

/** A name's extension, lower case, without the dot: '' for none (a leading dot is none: ".bashrc"). */
export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/** What a file named `name` is, by its extension: its kind and MIME type (`'file'` with `null` mime when unknown; 3D/CAD and non-previewable image/RAW formats keep `'file'` with their MIME type). */
export function typeOf(name: string): { kind: FileKind; mime: string | null } {
  return BY_EXT.get(extOf(name)) ?? { kind: 'file', mime: null };
}

/**
 * The application that opens a file named `name`: of `apps` (as apps() lists them, in its order), the first program
 * (not a Link; one out of the menus too: NoDisplay) whose MimeType has the file's type, and no launcher
 * on the desktop (its application is listed itself). None: the shell previews it, or downloads it.
 */
export function appFor(apps: readonly AppInfo[], name: string): AppInfo | undefined {
  const { mime } = typeOf(name);
  return mime === null ? undefined : apps.find((a) => a.type === 'Application' && !a.desktop && a.mimeTypes.includes(mime));
}

/** The most bytes of a file the desktop's notepad takes (docs/desktop.md 记事本): a larger text is only previewed, its start. */
export const NOTEPAD_MAX = 1 << 20;

/**
 * How the shell itself shows a file no application opens: an image as a picture; a text as text, if it is one (what
 * is named so and is none is downloaded: textOf()); one whose name does not say is looked at ('sniff': text if its
 * start is); anything else is downloaded.
 */
export function previewOf(name: string): 'image' | 'text' | 'sniff' | 'download' {
  const { kind } = typeOf(name);
  if (kind === 'image') return 'image';
  if (kind === 'text' || kind === 'code' || extOf(name) === 'csv' || extOf(name) === 'tsv') return 'text';
  return extOf(name) === '' ? 'sniff' : 'download';
}

/**
 * `bytes` (a file, or with `cut` its start) as text, or null: it is none. Text is what has a byte order mark of UTF-16,
 * or no NUL and is UTF-8 (of a start, a sequence cut at the end is fine); and, unless `strict` (a file whose name does
 * not say it is text), what has no NUL and is not UTF-8: read as the encoding texts in language `lang` mostly had
 * before it.
 */
export function textOf(bytes: Uint8Array, lang: string, strict: boolean, cut = false): string | null {
  const marked = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : '';
  if (marked) return new TextDecoder(marked).decode(bytes);
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return strict ? null : new TextDecoder(/^zh\b/i.test(lang) ? 'gb18030' : 'windows-1252').decode(bytes);
  }
}

/**
 * Of a JPEG segment at the start of `b`: its frame's width and height where it is the frame's header (SOF0 to SOF15,
 * but for the three of those numbers that are other things), else how far on the next segment is; null where `b` has
 * no segment.
 */
function jpegSegment(b: Uint8Array): [number, number] | number | null {
  if (b.length < 9 || b[0] !== 0xff) return null;
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const m = b[1];
  return m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc ? [v.getUint16(7), v.getUint16(5)] : 2 + v.getUint16(2);
}

/**
 * A JPEG's width and height, its segments read one at a time (a few bytes of each, by `read`): where what comes before
 * the frame (metadata, a colour profile, a thumbnail) is longer than the start of the file read at once. Null where
 * there is no frame header within JPEG_SEGMENTS of them.
 */
export async function jpegSize(read: (at: number, length: number) => Promise<Uint8Array>): Promise<[number, number] | null> {
  for (let at = 2, n = 0; n < JPEG_SEGMENTS; n++) {
    const seg = jpegSegment(await read(at, 9));
    if (typeof seg !== 'number') return seg;
    at += seg;
  }
  return null;
}
const JPEG_SEGMENTS = 4096;

/**
 * The width and height a picture's file says it has, read off its start (`b`): PNG, GIF, BMP, WebP, JPEG, AVIF. Null
 * where it does not say there (another kind of picture, or more of the file is needed).
 */
export function pictureSize(b: Uint8Array): [number, number] | null {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tag = (at: number, text: string): boolean => [...text].every((c, i) => b[at + i] === c.charCodeAt(0));
  const u24 = (at: number): number => b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
  if (b.length < 32) return null;
  if (tag(1, 'PNG')) return [v.getUint32(16), v.getUint32(20)];
  if (tag(0, 'GIF8')) return [v.getUint16(6, true), v.getUint16(8, true)];
  if (tag(0, 'BM')) return [Math.abs(v.getInt32(18, true)), Math.abs(v.getInt32(22, true))];
  if (tag(0, 'RIFF') && tag(8, 'WEBP')) {
    if (tag(12, 'VP8X')) return [1 + u24(24), 1 + u24(27)];
    if (tag(12, 'VP8L')) return [1 + (v.getUint32(21, true) & 0x3fff), 1 + ((v.getUint32(21, true) >> 14) & 0x3fff)];
    return tag(12, 'VP8 ') ? [v.getUint16(26, true) & 0x3fff, v.getUint16(28, true) & 0x3fff] : null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let at = 2; ; ) {
      const seg = jpegSegment(b.subarray(at));
      if (typeof seg !== 'number') return seg;
      at += seg;
    }
  }
  if (tag(4, 'ftyp')) {
    // AVIF: the largest of its items' sizes (the picture's, not a thumbnail's).
    let best: [number, number] | null = null;
    for (let at = 12; at + 16 <= b.length; at++) {
      if (b[at] !== 0x69 || !tag(at, 'ispe')) continue;
      const size: [number, number] = [v.getUint32(at + 8), v.getUint32(at + 12)];
      if (!best || size[0] * size[1] > best[0] * best[1]) best = size;
    }
    return best;
  }
  return null;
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

/**
 * `text` (a failure's words, with paths in it) short enough for a card: each long path its start, "…" and its end;
 * what is still too long its start and end. A path may be as long as 4096 (PATH_MAX), more than a card has room for.
 */
export function clipPaths(text: string, path = 72, all = 240): string {
  const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, Math.floor(n / 3))}…${s.slice(s.length - (n - Math.floor(n / 3) - 1))}`);
  return clip(text.replace(/\/[^\s,]+/g, (p) => clip(p, path)), all);
}

/** When a file was changed, by `format`; nothing for a time of 0, which says only that its storage keeps none (an image's files, a mount of Blobs). */
export const timeText = (format: Intl.DateTimeFormat, ms: number): string => (ms ? format.format(ms) : '');

/** A size as people read it: bytes, then KB, MB, GB by 1024, one decimal below 10. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) (v /= 1024), u++;
  return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ${units[u]}`;
}
