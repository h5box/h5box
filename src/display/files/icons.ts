// The pictures of the desktop's file views (docs/desktop.md 文件窗口): one for each kind of file (open.ts), for a
// folder, and for the places; drawn here, as SVG in data: URLs (what a frame's policy lets an <img> show). Simple
// shapes, legible at 20 pixels (a row of the details) and at 48 (an icon).

import type { FileKind } from './open.ts';

export const svg = (body: string, vb = '0 0 48 48'): string => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vb}">${body}</svg>`)}`;
/** A sheet of paper with its corner folded, and `mark` on it. */
const page = (mark = ''): string =>
  svg(`<path d="M12 4h17l9 9v27a4 4 0 0 1-4 4H12a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z" fill="#f4f6fa"/><path d="M29 4v6a3 3 0 0 0 3 3h6z" fill="#c3cad6"/>${mark}`);
const lines = (fill: string, ys: number[], x = 14): string => ys.map((y, i) => `<rect x="${x}" y="${y}" width="${i === ys.length - 1 ? 12 : 20}" height="2.4" rx="1.2" fill="${fill}"/>`).join('');
/** A coloured block on the lower part of a page (an office document), and `mark` on it in white. */
const block = (fill: string, mark: string): string => page(`<rect x="13" y="19" width="22" height="19" rx="2.5" fill="${fill}"/>${mark}`);

export const FOLDER = svg(
  '<defs><linearGradient id="a" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffd86b"/><stop offset="1" stop-color="#f5b638"/></linearGradient></defs>' +
    '<path d="M4 12a4 4 0 0 1 4-4h10.2a4 4 0 0 1 2.9 1.2L24 12h16a4 4 0 0 1 4 4v20a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="#e39a16"/>' +
    '<path d="M4 18a4 4 0 0 1 4-4h32a4 4 0 0 1 4 4v18a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4z" fill="url(#a)"/>',
);

/** A window in a box: an application without an icon of its own (the desktop's, the taskbar's). */
export const NO_ICON = svg('<rect x="4" y="7" width="40" height="34" rx="5" fill="#5b6b82"/><path d="M9 7h30a5 5 0 0 1 5 5v4H4v-4a5 5 0 0 1 5-5z" fill="#3e4b5e"/><rect x="9" y="20" width="30" height="16" rx="2" fill="#dfe5ee"/>');

export const KIND_ICONS: Record<FileKind, string> = {
  folder: FOLDER,
  file: page(),
  text: page(lines('#98a2b3', [20, 25.5, 31, 36.5])),
  code: page('<path d="M20 22l-5.5 6.5L20 35M28 22l5.5 6.5L28 35" fill="none" stroke="#3b82f6" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>'),
  image: page('<rect x="13" y="19" width="22" height="18" rx="2.5" fill="#8cc4ff"/><circle cx="19.5" cy="25" r="2.6" fill="#fff3a8"/><path d="M13 34.5l7-7 5.5 5 3.5-3 6 5.5v-.5a2.5 2.5 0 0 1-2.5 2.5h-17a2.5 2.5 0 0 1-2.5-2.5z" fill="#35a352"/>'),
  audio: page('<path d="M21.5 35a3.6 3.6 0 1 1-2.2-3.3V21.5l12.2-3V31a3.6 3.6 0 1 1-2.2-3.3v-5.4l-7.8 1.9z" fill="#8b5cf6"/>'),
  video: page('<rect x="13" y="20" width="22" height="17" rx="3.5" fill="#f0508f"/><path d="M21.5 24.6v7.8l7-3.9z" fill="#fff"/>'),
  archive: page('<path d="M18 5h4v3.4h-4zM22 8.4h4v3.4h-4zM18 11.8h4v3.4h-4zM22 15.2h4v3.4h-4zM18 18.6h4V22h-4z" fill="#c2930a"/><rect x="17" y="24" width="10" height="12" rx="2.5" fill="#e6ac0c"/><rect x="20" y="27" width="4" height="5" rx="1" fill="#fff6d6"/>'),
  pdf: page(`<rect x="8" y="25" width="30" height="13" fill="#e5484d"/>${lines('#fff', [28.5, 33], 13)}`),
  doc: block('#2b7cd3', lines('#fff', [23, 27.6, 32.2], 16).replace(/width="20"/g, 'width="16"')),
  sheet: block('#21a366', '<path d="M13 25.3h22M13 31.6h22M20.3 19v19M27.6 19v19" stroke="#fff" stroke-width="1.6"/>'),
  slides: block('#e8590c', '<circle cx="21" cy="28.5" r="4.6" fill="#fff"/><rect x="28" y="24" width="4.4" height="9" rx="1.2" fill="#fff"/>'),
  app: NO_ICON,
};

/** A drive, by the colours of its top, its front and its light. */
const drive = (top: string, front: string, light: string): string =>
  svg(
    `<rect x="5" y="15" width="38" height="20" rx="4.5" fill="${front}"/><rect x="5" y="15" width="38" height="13" rx="4.5" fill="${top}"/><rect x="5" y="23" width="38" height="5" fill="${top}"/>` +
      `<circle cx="36.5" cy="31.5" r="1.9" fill="${light}"/><rect x="10" y="30.6" width="12" height="1.8" rx=".9" fill="#5d6a80"/>`,
  );
/** External storage the embedder mounted; and the box's own file system, from its root. */
export const DRIVE = drive('#cfd6e2', '#8d99ae', '#4cc2ff');
export const ROOT = drive('#62a8f7', '#93a0b5', '#8ff0a4');
export const HOME = svg('<path d="M24 6.5 5.5 22H10v16a3 3 0 0 0 3 3h22a3 3 0 0 0 3-3V22h4.5z" fill="#4c9df3"/><path d="M24 6.5 5.5 22H10l14-11.7L38 22h4.5z" fill="#2f7fe0"/><rect x="20" y="28" width="8" height="13" rx="1.5" fill="#fff"/>');
export const DESKTOP = svg('<rect x="5" y="8" width="38" height="25" rx="3.5" fill="#3d8bef"/><rect x="8" y="11" width="32" height="19" rx="1.5" fill="#bfe0ff"/><path d="M20 33h8l1.5 6h-11z" fill="#8d99ae"/><rect x="14" y="38.5" width="20" height="3" rx="1.5" fill="#6b778c"/>');
/** What stands for the items the desktop has no room for. */
export const MORE = svg('<rect x="6" y="10" width="36" height="28" rx="6" fill="#ffffff" fill-opacity=".22"/><circle cx="15" cy="24" r="3" fill="#fff"/><circle cx="24" cy="24" r="3" fill="#fff"/><circle cx="33" cy="24" r="3" fill="#fff"/>');

/** The Recycle Bin: a bin with its lid on, empty; open, with papers in it, full. */
const bin = (lid: string, inside = ''): string =>
  svg(
    `${inside}<path d="M11 17h26l-2.4 23.2A4 4 0 0 1 30.6 44H17.4a4 4 0 0 1-4-3.8z" fill="#c3cbd8"/><path d="M19 22v16M24 22v16M29 22v16" stroke="#8d99ae" stroke-width="2.2" stroke-linecap="round"/>` +
      `<g${lid}><rect x="19" y="6" width="10" height="4" rx="1.5" fill="#6b778c"/><rect x="8" y="9" width="32" height="6" rx="2.5" fill="#97a4b8"/></g>`,
  );
export const TRASH_EMPTY = bin('');
export const TRASH_FULL = bin(' transform="rotate(-16 9 15) translate(0 -2)"', '<rect x="21" y="8" width="11" height="12" rx="1.2" transform="rotate(14 26 14)" fill="#8cc4ff"/><path d="M13 18l4-7 5 4 4-6 5 5 4-3 1 7z" fill="#f4f6fa"/>');

/** This PC: a silver screen on its stand, lit blue, a gleam on it (the Desktop's is blue with a pale screen). */
export const COMPUTER = svg(
  '<rect x="3" y="6" width="42" height="29" rx="3.5" fill="#cfd6e2"/><rect x="6" y="9" width="36" height="23" rx="1.5" fill="#3d8bef"/><path d="M7.5 9H23L6 26V10.5A1.5 1.5 0 0 1 7.5 9z" fill="#fff" fill-opacity=".22"/>' +
    '<path d="M20 35h8l1.5 4.5h-11z" fill="#8d99ae"/><rect x="14" y="39" width="20" height="3" rx="1.5" fill="#6b778c"/>',
);
