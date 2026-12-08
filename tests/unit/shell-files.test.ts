// The desktop's file layer without a page or a kernel (docs/desktop.md 文件窗口): what a file is by its name and what
// opens it (files/open.ts); the listings the views share, their order, and what is watched (files/model.ts); the
// operations over files of the test's own, in memory (files/ops.ts): names never taken twice, a move as a rename or,
// across file systems, a copy and a removal, uploads in pieces, a task stopped between two files, what a failure leaves;
// the clipboard; the words in both languages (files/words.ts).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { list as desktopList, parseEntry } from '../../src/display/desktop-entry.ts';
import type { AppInfo } from '../../src/display/apps.ts';
import type { FilePlace } from '../../src/display/host.ts';
import { placeNames } from '../../src/kernel/display.ts';
import { CHUNK, LIST_MAX, codeOf, dirOf, isDir, join, nameOf, within, type FileEntry, type Files } from '../../src/display/files/client.ts';
import { Dirs, itemsOf, sorted, sourceOf, type Item, type Listing } from '../../src/display/files/model.ts';
import { appFor, badName, clipPaths, extOf, freeName, jpegSize, knownMime, pictureSize, previewOf, sizeText, textOf, timeText, typeOf } from '../../src/display/files/open.ts';
import { Clip, Ops, type Incoming, type Source, type Task } from '../../src/display/files/ops.ts';
import * as engineModule from '../../src/display/files/engine.ts';
import { execFileLimit, splitExec } from '../../src/display/desktop-entry.ts';
import { appTakes, drag } from '../../src/display/files/drag.ts';
import { Trash } from '../../src/display/files/trash.ts';
import { binName, infoText, parseInfo, readBin } from '../../src/display/files/trashinfo.ts';
import { fileWords, fill, mountedText, opWords, pickerWords, windowWords } from '../../src/display/files/words.ts';

/** The engine of the operations (desktop.files.js in the build), at once. */
const engine = async (): Promise<typeof engineModule> => engineModule;

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const app = (id: string, over: Partial<AppInfo> = {}): AppInfo => ({ id, type: 'Application', name: id.replace('.desktop', ''), categories: [], mimeTypes: [], file: `/usr/share/applications/${id}`, ...over });
const failure = (code: string, text = 'no'): Error => new Error(`${code}: ${text}`);
/** The bound of desktop.js gzipped (-9), what it was once slimmed (27 266 with the engine and the cards moved out), the drag's own picture and its ends (27 928), and a little; the icons where the user put them (27 958, the drag itself moved out to desktop.files.js); after their review (27 994: 排序方式 moved out, the drag that waits for its script and the idle preload in); the keyboard's word in order, not by time (27 951: CLAIM_MS out, a press always said); the preload at most 2 s after the desktop is drawn (27 963); slimmed again with the windows' snapping (27 138), then the launches' words and the keyboard's one way in (27 436, 11-30; later desktop additions to 27 985 before 3D Modeling); files/open.ts MIME tables: 3D Modeling (+93 B, 28 078), CAD DXF/DWG/DWT (+22 B, 28 100), and Image Editor 27 non-previewable image/RAW extensions (+267 B, 28 367, 12-08). */
const DESKTOP_GZ = 28_450;

/**
 * Files in memory: paths to bytes, a directory's null, a symbolic link's target (absolute, or from its directory); `dev`
 * of a path's top directory (two tops are two file systems: a rename from one to the other is EXDEV); a top in
 * `readOnly` refuses every change (EROFS); `log` of the changes made; `fail`: what the next call of an operation
 * throws; `page`: the entries one list() gives; `mounts`: the directories something is mounted on (EBUSY for what
 * removes them or what holds them, a rename `whole` of what holds them); each node its own inode number, which a
 * rename keeps, `mtime` its time (1000 unless set).
 */
function memFiles(tree: Record<string, string | null | { link: string }> = {}, page = LIST_MAX) {
  const nodes = new Map<string, Uint8Array | null | { link: string }>([['/', null]]);
  const enc = new TextEncoder();
  for (const [p, v] of Object.entries(tree)) nodes.set(p, typeof v === 'string' ? enc.encode(v) : v);
  const log: string[] = [];
  const fail = new Map<string, Error>();
  const readOnly = new Set<string>();
  const mounts = new Set<string>();
  const mtime = new Map<string, number>();
  const inos = new Map<string, number>();
  let lastIno = 0;
  const inoOf = (p: string): number => inos.get(p) ?? (inos.set(p, ++lastIno), lastIno);
  /** EBUSY where something is mounted on `p` or (`below`) in it. */
  const unmounted = (p: string, below: boolean): void => {
    const m = [...mounts].find((x) => x === p || (below && within(x, p)));
    if (m) throw failure('EBUSY', `${p} holds a mount at ${m}`);
  };
  const top = (p: string): string => p.split('/')[1] ?? '';
  const devs = new Map<string, number>();
  const dev = (p: string): number => devs.get(top(p)) ?? (devs.set(top(p), devs.size + 1), devs.size);
  const hit = (op: string): void => {
    const err = fail.get(op);
    if (err) {
      fail.delete(op);
      throw err;
    }
  };
  /** `path` with every symbolic link on its way followed. */
  const real = (path: string): string => {
    let cur = '';
    for (const name of path.split('/').filter(Boolean)) {
      const n = nodes.get(`${cur}/${name}`);
      cur = n && !(n instanceof Uint8Array) ? real(n.link.startsWith('/') ? n.link : `${cur}/${n.link}`) : `${cur}/${name}`;
    }
    return cur || '/';
  };
  /** `path` as its directory really is (the links on the way there followed, its own name kept). */
  const at = (path: string): string => (path === '/' ? path : join(real(dirOf(path)), nameOf(path)));
  const need = (p: string): Uint8Array | null | { link: string } => {
    if (!nodes.has(p)) throw failure('ENOENT', p);
    return nodes.get(p)!;
  };
  /** A change at `p`: refused on a top that is read-only. */
  const change = (p: string): void => {
    if (readOnly.has(top(p))) throw failure('EROFS', p);
  };
  const entry = (p: string): FileEntry => {
    const n = need(p);
    const type = n === null ? 'directory' : n instanceof Uint8Array ? 'file' : 'symlink';
    return { name: nameOf(p), type, size: n instanceof Uint8Array ? n.byteLength : 0, mode: 0o644, mtimeMs: mtime.get(p) ?? 1000, dev: dev(p), ino: inoOf(p), ...(mounts.has(p) && { mount: true as const }), ...(type === 'symlink' && { target: (n as { link: string }).link, targetType: nodes.get(real(p)) === null ? ('directory' as const) : ('file' as const) }) };
  };
  const files: Files = {
    page,
    load: () => Promise.reject(failure('EOPNOTSUPP', 'load')),
    save: () => Promise.reject(failure('EOPNOTSUPP', 'save')),
    async list(path, after) {
      hit('list');
      const dir = real(path);
      if (need(dir) !== null) throw failure('ENOTDIR', path);
      return [...nodes.keys()].filter((p) => p !== '/' && dirOf(p) === dir && (after === undefined || nameOf(p) > after)).sort().slice(0, page).map(entry);
    },
    stat: async (path, link) => ({ ...entry(link ? at(path) : real(path)), name: nameOf(path) }),
    async within(path, dir) {
      const [p, d] = [real(path), real(dir)];
      need(p);
      need(d);
      return within(p, d) ? (p === d ? 0 : p.slice(d.length).split('/').filter(Boolean).length) : -1;
    },
    writable: async (path) => !readOnly.has(top(real(path))),
    async read(path, offset, length) {
      const n = need(real(path));
      if (!(n instanceof Uint8Array)) throw failure('EISDIR', path);
      return n.slice(offset, offset + length);
    },
    async blob(path, type, progress) {
      const n = need(real(path)) as Uint8Array;
      for (let at = 0; at < n.byteLength; at += CHUNK) if (progress && !progress(Math.min(n.byteLength, at + CHUNK))) return null;
      return new Blob([n as Uint8Array<ArrayBuffer>], { type });
    },
    async write(path, data, how) {
      hit('write');
      path = at(path);
      change(path);
      if (how === 'new' && nodes.has(path)) throw failure('EEXIST', path);
      if (how === 'new') inos.delete(path);
      const had = nodes.get(path);
      const next = new Uint8Array((had instanceof Uint8Array && how === 'append' ? had.byteLength : 0) + data.byteLength);
      if (had instanceof Uint8Array && how === 'append') next.set(had);
      next.set(data, next.byteLength - data.byteLength);
      nodes.set(path, next);
      log.push(`write ${path} ${how} ${data.byteLength}`);
    },
    async mkdir(path, how) {
      hit('mkdir');
      if (how?.parents) {
        if (nodes.get(real(path)) === null) return;
        if (!nodes.has(at(dirOf(path)))) await files.mkdir(dirOf(path), { parents: true });
      }
      path = at(path);
      change(path);
      if (nodes.has(path)) throw failure('EEXIST', path);
      if (need(dirOf(path)) !== null) throw failure('ENOTDIR', path);
      nodes.set(path, null);
      inos.delete(path);
      log.push(`mkdir ${path}${how?.mode === undefined ? '' : ` ${how.mode.toString(8)}`}`);
    },
    async unmounted(path) {
      unmounted(at(path), true);
    },
    async rename(from, to, how) {
      hit('rename');
      [from, to] = [at(from), at(to)];
      need(from);
      if (how?.expect) {
        const e = entry(from);
        if (e.type !== how.expect.type || e.dev !== how.expect.dev || e.ino !== how.expect.ino) throw failure('ESTALE', `${from} is not the one it was`);
      }
      unmounted(from, how?.whole === true);
      if (dev(from) !== dev(to)) throw failure('EXDEV', `${from} ${to}`);
      change(from);
      change(to);
      if (nodes.get(from) === null && within(to, from)) throw failure('EINVAL', `${to} is inside ${from}`);
      if (nodes.has(to)) throw failure('EEXIST', to);
      for (const p of [...nodes.keys()]) {
        if (!within(p, from)) continue;
        nodes.set(to + p.slice(from.length), nodes.get(p)!);
        nodes.delete(p);
        if (inos.has(p)) inos.set(to + p.slice(from.length), inos.get(p)!);
        inos.delete(p);
      }
      log.push(`rename ${from} ${to}`);
    },
    async remove(path, expect) {
      hit('remove');
      path = at(path);
      const n = need(path);
      change(path);
      unmounted(path, !expect);
      if (expect) {
        const e = entry(path);
        if (e.type !== expect.type || (n !== null && e.size !== expect.size)) throw failure('ESTALE', path);
        if (n === null && [...nodes.keys()].some((p) => p !== path && within(p, path))) throw failure('ENOTEMPTY', path);
        nodes.delete(path);
        log.push(`remove ${path}`);
        return;
      }
      for (const p of [...nodes.keys()]) if (within(p, path)) nodes.delete(p);
      log.push(`remove ${path}`);
    },
    async unlink(path) {
      hit('remove');
      path = at(path);
      if (need(path) === null) throw failure('EISDIR', path);
      change(path);
      nodes.delete(path);
      log.push(`unlink ${path}`);
    },
    async copy(from, to, offset, length) {
      hit('copy');
      [from, to] = [at(from), at(to)];
      const n = need(from);
      if (n === null) throw failure('EISDIR', from);
      change(to);
      if (offset === 0) {
        if (nodes.has(to)) throw failure('EEXIST', to);
        nodes.set(to, n instanceof Uint8Array ? n.slice(0, length) : n);
        log.push(`copy ${from} ${to}`);
        return { type: entry(from).type, size: n instanceof Uint8Array ? n.byteLength : 0, dev: 1, ino: 1, changes: 0 };
      }
      const had = nodes.get(to);
      if (!(n instanceof Uint8Array) || !(had instanceof Uint8Array) || had.byteLength !== offset) throw failure('EINVAL', to);
      const next = new Uint8Array(Math.min(n.byteLength, offset + length));
      next.set(had);
      next.set(n.subarray(offset, offset + length), offset);
      nodes.set(to, next);
      log.push(`piece ${to} ${offset}`);
      return { type: 'file' as const, size: n.byteLength, dev: 1, ino: 1, changes: 0 };
    },
  };
  const dec = new TextDecoder();
  /** The files there are, with their text (a directory: its path with a slash). */
  const all = (): string[] => [...nodes].filter(([p]) => p !== '/').map(([p, n]) => (n === null ? `${p}/` : n instanceof Uint8Array ? `${p} ${n.byteLength > 40 ? `${n.byteLength} bytes` : dec.decode(n)}` : `${p} -> ${n.link}`)).sort();
  return { files, nodes, log, fail, readOnly, mounts, mtime, all, inoOf };
}

const ended = async (t: Task): Promise<Task> => {
  await t.over;
  return t;
};

describe("the desktop's files: what a file is and what opens it (files/open.ts)", () => {
  it('knows a file by its extension, whatever its case: its kind and type; a name without one is not known', () => {
    assert.deepEqual(typeOf('Report.DOCX'), { kind: 'doc', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    assert.deepEqual(typeOf('a.b.xlsx'), { kind: 'sheet', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    assert.deepEqual(typeOf('plate.SC'), { kind: 'file', mime: 'application/x-modeling' });
    assert.deepEqual(typeOf('part.scprt'), { kind: 'file', mime: 'application/x-modeling' });
    assert.deepEqual(typeOf('assy.scasm'), { kind: 'file', mime: 'application/x-modeling' });
    assert.deepEqual([typeOf('a.STEP'), typeOf('a.stp')], [{ kind: 'file', mime: 'model/step' }, { kind: 'file', mime: 'model/step' }]);
    assert.deepEqual([typeOf('a.iges'), typeOf('a.IGS')], [{ kind: 'file', mime: 'model/iges' }, { kind: 'file', mime: 'model/iges' }]);
    assert.deepEqual([typeOf('a.stl'), typeOf('a.3mf'), typeOf('a.obj'), typeOf('a.glb'), typeOf('a.gltf')], [{ kind: 'file', mime: 'model/stl' }, { kind: 'file', mime: 'model/3mf' }, { kind: 'file', mime: 'model/obj' }, { kind: 'file', mime: 'model/gltf-binary' }, { kind: 'file', mime: 'model/gltf+json' }]);
    assert.deepEqual(typeOf('plan.DXF'), { kind: 'file', mime: 'image/vnd.dxf' });
    assert.deepEqual(typeOf('part.dwg'), { kind: 'file', mime: 'image/vnd.dwg' });
    assert.deepEqual(typeOf('tpl.dwt'), { kind: 'file', mime: 'image/vnd.dwg' });
    assert.deepEqual([typeOf('p.png').kind, typeOf('n.md').kind, typeOf('x.rs').kind, typeOf('a.tar').kind, typeOf('s.mp3').kind, typeOf('v.webm').kind, typeOf('d.pdf').kind, typeOf('k.pptx').kind], ['image', 'text', 'code', 'archive', 'audio', 'video', 'pdf', 'slides']);
    assert.deepEqual([typeOf('Makefile'), typeOf('.bashrc'), typeOf('x.unknown')], [{ kind: 'file', mime: null }, { kind: 'file', mime: null }, { kind: 'file', mime: null }]);
    assert.deepEqual([extOf('a.TXT'), extOf('.profile'), extOf('noext'), extOf('a.')], ['txt', '', '', '']);
  });

  it('picks the first program registered for the type, one out of the menus too; no link, no launcher on the desktop', () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const apps = [
      app('link.desktop', { type: 'Link', mimeTypes: [docx] }),
      app('/root/Desktop/words.desktop', { desktop: true, mimeTypes: [docx] }),
      app('words.desktop', { noDisplay: true, mimeTypes: ['text/plain', docx] }),
      app('other.desktop', { mimeTypes: [docx] }),
      app('sheets.desktop', { mimeTypes: ['text/csv'] }),
      app('modeling.desktop', { mimeTypes: ['application/x-modeling', 'model/step', 'model/iges', 'model/stl', 'model/3mf', 'model/obj', 'model/gltf-binary', 'model/gltf+json'] }),
      app('cadcraft.desktop', { mimeTypes: ['image/vnd.dxf', 'image/vnd.dwg'] }),
    ];
    assert.equal(appFor(apps, 'a.docx')?.id, 'words.desktop');
    assert.equal(appFor(apps, 'notes.txt')?.id, 'words.desktop');
    assert.equal(appFor(apps, 'data.CSV')?.id, 'sheets.desktop');
    for (const f of ['a.sc', 'a.scprt', 'a.scasm', 'a.STEP', 'a.stp', 'a.iges', 'a.igs', 'a.stl', 'a.3mf', 'a.obj', 'a.glb', 'a.gltf']) {
      assert.equal(appFor(apps, f)?.id, 'modeling.desktop', f);
    }
    assert.equal(appFor(apps, 'plan.dxf')?.id, 'cadcraft.desktop');
    assert.equal(appFor(apps, 'part.DWG')?.id, 'cadcraft.desktop');
    assert.equal(appFor(apps, 'tpl.dwt')?.id, 'cadcraft.desktop');
    assert.equal(appFor(apps, 'p.png'), undefined);
    assert.equal(appFor(apps, 'noext'), undefined);
  });

  it('previews pictures and texts itself, looks at what has no extension, downloads the rest', () => {
    assert.deepEqual(['a.png', 'a.SVG', 'a.txt', 'a.rs', 'a.csv', 'README', 'a.zip', 'a.docx', 'a.mp4', 'a.sc', 'a.step', 'a.stl', 'a.dxf', 'a.dwg'].map(previewOf), ['image', 'image', 'text', 'text', 'text', 'sniff', 'download', 'download', 'download', 'download', 'download', 'download', 'download', 'download']);
  });

  it('keeps shell-previewable images on shell preview and maps non-previewable image/RAW formats to Image Editor', () => {
    const entry = parseEntry(readFileSync(new URL('../../tools/toolchain/desktop/photocraft.desktop', import.meta.url), 'utf8'));
    const photo = app('photocraft.desktop', { name: 'Image Editor', mimeTypes: desktopList(entry.get('MimeType')) });
    const apps = [photo];
    // Shell-previewable images stay on shell preview and do not offer Image Editor in Open With.
    for (const file of ['a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.svg', 'a.bmp', 'a.ico', 'a.avif']) {
      assert.equal(previewOf(file), 'image', file);
      assert.equal(appFor(apps, file), undefined, `${file} must not open in Image Editor`);
    }
    // Non-previewable formats that PhotoCraft decodes map to Image Editor.
    const expected: Record<string, string> = {
      'a.psd': 'image/vnd.adobe.photoshop',
      'a.psb': 'image/x-psb',
      'a.tif': 'image/tiff',
      'a.tiff': 'image/tiff',
      'a.pcraft': 'application/x-photocraft',
      'a.tga': 'image/x-tga',
      'a.qoi': 'image/qoi',
      'a.pnm': 'image/x-portable-anymap',
      'a.pbm': 'image/x-portable-bitmap',
      'a.pgm': 'image/x-portable-graymap',
      'a.ppm': 'image/x-portable-pixmap',
      'a.kra': 'application/x-krita',
      'a.krz': 'application/x-krita',
      'a.ora': 'image/openraster',
      'a.pdn': 'image/x-paintnet',
      'a.exr': 'image/x-exr',
      'a.hdr': 'image/vnd.radiance',
      'a.dng': 'image/x-adobe-dng',
      'a.cr2': 'image/x-canon-cr2',
      'a.nef': 'image/x-nikon-nef',
      'a.nrw': 'image/x-nikon-nef',
      'a.arw': 'image/x-sony-arw',
      'a.pef': 'image/x-pentax-pef',
      'a.rw2': 'image/x-panasonic-rw2',
      'a.raf': 'image/x-fuji-raf',
      'a.3fr': 'image/x-hasselblad-3fr',
      'a.fff': 'image/x-hasselblad-3fr',
    };
    for (const [file, mime] of Object.entries(expected)) {
      assert.deepEqual(typeOf(file), { kind: 'file', mime }, file);
      assert.equal(previewOf(file), 'download', file);
      assert.equal(appFor(apps, file)?.id, 'photocraft.desktop', file);
    }
    // Formats PhotoCraft does not fully sensor-decode in this build (heif feature off; jxl encode-only; cr3/srf/sr2/orf preview-only) are not claimed.
    for (const file of ['a.heif', 'a.heic', 'a.jxl', 'a.cr3', 'a.srf', 'a.sr2', 'a.orf']) {
      assert.equal(appFor(apps, file), undefined, file);
    }
  });

  it('tells a text by what it holds: UTF-8, UTF-16 by its mark; what is no UTF-8 as an older encoding of the language, unless its name does not say it is text; nothing with a NUL', () => {
    const enc = new TextEncoder();
    assert.equal(textOf(enc.encode('héllo 中\n'), 'en', true), 'héllo 中\n');
    // A sequence cut at the end of what was read of a longer file is no reason; at the end of a whole file it is.
    assert.equal(textOf(enc.encode('a中').subarray(0, 3), 'en', true, true), 'a');
    assert.equal(textOf(enc.encode('a中').subarray(0, 3), 'en', true), null);
    assert.equal(textOf(new Uint8Array([104, 0, 105]), 'en', false), null, 'a binary named .txt');
    assert.equal(textOf(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), 'en', false), null);
    assert.equal(textOf(new Uint8Array([0xff, 0xfe, 0x41, 0, 0x2d, 0x4e]), 'en', true), 'A中');
    assert.equal(textOf(new Uint8Array([0xfe, 0xff, 0, 0x41, 0x4e, 0x2d]), 'en', true), 'A中');
    // "中文" in GBK, "café" in Latin-1: text for a file named as one, by the language; not for one whose name does not say.
    assert.equal(textOf(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), 'zh-CN', false), '中文');
    assert.equal(textOf(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), 'en-US', false), 'café');
    assert.equal(textOf(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]), 'zh-CN', true), null);
    assert.equal(textOf(new Uint8Array(0), 'en', true), '');
  });

  it("reads a picture's size off the start of its file: PNG, GIF, BMP, WebP, JPEG, AVIF; null where it does not say", () => {
    const bytes = (...parts: (string | number[])[]): Uint8Array => {
      const all = parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p));
      return new Uint8Array([...all, ...new Array<number>(Math.max(0, 40 - all.length)).fill(0)]);
    };
    const be32 = (n: number): number[] => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const le16 = (n: number): number[] => [n & 255, n >> 8];
    const le32 = (n: number): number[] => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
    assert.deepEqual(pictureSize(bytes([0x89], 'PNG\r\n', [0x1a, 0x0a], be32(13), 'IHDR', be32(9000), be32(9001))), [9000, 9001]);
    assert.deepEqual(pictureSize(bytes('GIF89a', le16(640), le16(480))), [640, 480]);
    assert.deepEqual(pictureSize(bytes('BM', new Array<number>(16).fill(0), le32(300), le32(-200 >>> 0))), [300, 200], 'a height below zero: top down');
    assert.deepEqual(pictureSize(bytes('RIFF', le32(100), 'WEBPVP8X', le32(10), [0, 0, 0, 0], [0xff, 0x0f, 0], [0x57, 0x02, 0])), [4096, 600]);
    assert.deepEqual(pictureSize(bytes('RIFF', le32(100), 'WEBPVP8L', le32(10), [0x2f], le32((99 << 14) | 199))), [200, 100]);
    assert.deepEqual(pictureSize(bytes('RIFF', le32(100), 'WEBPVP8 ', le32(10), [0, 0, 0, 0x9d, 0x01, 0x2a], le16(320), le16(240))), [320, 240]);
    // JPEG: an application segment, then a table, then the frame (progressive: SOF2), which has the height first.
    const jpeg = bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc4, 0, 3, 9, 0xff, 0xc2, 0, 17, 8], [0x0b, 0xb8], [0x0f, 0xa0]);
    assert.deepEqual(pictureSize(jpeg), [4000, 3000]);
    assert.equal(pictureSize(jpeg.subarray(0, 14)), null, 'the frame is further on than what was read');
    assert.deepEqual(pictureSize(bytes([0, 0, 0, 24], 'ftypavif', new Array<number>(8).fill(0), [0, 0, 0, 20], 'ispe', [0, 0, 0, 0], be32(160), be32(90), [0, 0, 0, 20], 'ispe', [0, 0, 0, 0], be32(8000), be32(6000))), [8000, 6000]);
    assert.equal(pictureSize(bytes('not a picture at all')), null);
    assert.equal(pictureSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47])), null);
  });

  it("finds a JPEG's frame further on than the start read: a segment at a time, as far as it goes", async () => {
    // Four metadata segments of 60 000 bytes (a colour profile, say) before the frame: past the first 256 KiB.
    const app = (n: number): number[] => [0xff, 0xe2, 60002 >> 8, 60002 & 255, ...new Array<number>(60000).fill(n)];
    const file = new Uint8Array([0xff, 0xd8, ...app(1), ...app(2), ...app(3), ...app(4), ...app(5), 0xff, 0xc0, 0, 17, 8, 0x23, 0x28, 0x1f, 0x40, 3]);
    const reads: number[] = [];
    const read = async (at: number, length: number): Promise<Uint8Array> => (reads.push(at), file.subarray(at, at + length));
    assert.equal(pictureSize(file.subarray(0, 256 << 10)), null);
    assert.deepEqual(await jpegSize(read), [8000, 9000]);
    assert.equal(reads.length, 6, 'one small read for each segment');
    assert.equal(await jpegSize(async (at, length) => file.subarray(0, 300000).subarray(at, at + length)), null, 'none where the file ends first');
  });

  it('makes a free name of one that is taken: before the extension of a file, at the end of a directory', () => {
    const taken = new Set(['a.txt', 'a (2).txt', 'dir', 'x.tar.gz', '.env']);
    assert.equal(freeName('b.txt', taken), 'b.txt');
    assert.equal(freeName('a.txt', taken), 'a (3).txt');
    assert.equal(freeName('dir', taken, true), 'dir (2)');
    assert.equal(freeName('x.tar.gz', taken), 'x.tar (2).gz');
    assert.equal(freeName('.env', taken), '.env (2)');
    assert.equal(freeName('v1.0', new Set(['v1.0']), true), 'v1.0 (2)');
  });

  it('refuses what is no name of one entry; says a size as people read it', () => {
    assert.deepEqual(['', '.', '..', 'a/b', 'a\0b', 'x'.repeat(256), '中'.repeat(86), 'ok.txt', '中'.repeat(85)].map(badName), ['empty', 'dots', 'dots', 'slash', 'slash', 'long', 'long', null, null]);
    assert.deepEqual([0, 1023, 1024, 1536, 10 * 1024, 1024 * 1024, 3.25 * 1024 ** 3].map(sizeText), ['0 B', '1023 B', '1 KB', '1.5 KB', '10 KB', '1 MB', '3.3 GB']);
    // A time of 0 (the image's own files, a mount of Blobs) is none: no 1970 in the column.
    const time = new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeZone: 'UTC' });
    assert.deepEqual([0, Date.UTC(2026, 10, 28)].map((ms) => timeText(time, ms)), ['', '11/28/26']);
    // A failure's words with a path of 4000 in them: the path's start and end, short enough for a card; short ones as they are.
    const deep = `/root/${'d'.repeat(250)}/`.repeat(16) + 'LAST.txt';
    const said = clipPaths(`ENAMETOOLONG: ${deep} cannot be read`);
    assert.equal(said, `ENAMETOOLONG: ${deep.slice(0, 24)}…${deep.slice(-47)} cannot be read`);
    assert.equal(clipPaths('EROFS: /mnt/usb/readme.txt is read-only'), 'EROFS: /mnt/usb/readme.txt is read-only');
    assert.ok(clipPaths(Array.from({ length: 9 }, (_, i) => `/p${i}/${'x'.repeat(60)}`).join(', ')).length <= 240);
  });
});

describe("the desktop's files: the listings the views share (files/model.ts)", () => {
  const entry = (name: string, over: Partial<FileEntry> = {}): FileEntry => ({ name, type: 'file', size: 1, mode: 0o644, mtimeMs: 0, dev: 1, ino: 1, ...over });
  const listing = (path: string, entries: FileEntry[]): Listing => ({ path, entries, state: 'ready', truncated: false, dev: 1 });

  it('makes items of a listing: a registered desktop entry is its application, by its name; names with a dot first are hidden unless asked for', () => {
    const term = app('term.desktop', { name: '终端', file: '/root/Desktop/term.desktop' });
    const l = listing('/root/Desktop', [entry('term.desktop'), entry('stray.desktop'), entry('.hidden'), entry('docs', { type: 'directory' }), entry('link', { type: 'symlink', target: 'docs', targetType: 'directory' })]);
    const items = itemsOf(l, new Map([[term.file, term]]));
    assert.deepEqual(items.map((i) => [i.path, i.name, i.dir, i.app?.id]), [
      ['/root/Desktop/term.desktop', '终端', false, 'term.desktop'],
      ['/root/Desktop/stray.desktop', 'stray.desktop', false, undefined],
      ['/root/Desktop/docs', 'docs', true, undefined],
      ['/root/Desktop/link', 'link', true, undefined],
    ]);
    assert.equal(itemsOf(l, new Map(), true).length, 5);
    assert.deepEqual(itemsOf(listing('/', [entry('etc', { type: 'directory' })]), new Map()).map((i) => i.path), ['/etc']);
  });

  it('orders them: places first (as given, but by another column or the other way round: by it too, This PC\'s), then directories, then the rest; by name with numbers by value, by size, time or type, either way', () => {
    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
    const item = (name: string, over: Partial<Item> = {}, e: Partial<FileEntry> = {}): Item => ({ path: `/d/${name}`, name, dir: false, entry: entry(name, e), ...over });
    const items = [
      item('b10.txt', {}, { size: 5, mtimeMs: 30 }),
      item('B2.txt', {}, { size: 50, mtimeMs: 10 }),
      item('zeta', { dir: true }, { type: 'directory', mtimeMs: 5 }),
      item('a.md', {}, { size: 7, mtimeMs: 20 }),
      { path: '/mnt/usb', name: 'usb', dir: true, place: { path: '/mnt/usb', name: 'usb', kind: 'mount' as const, readOnly: false, granted: false } },
      item('alpha', { dir: true }, { type: 'directory', mtimeMs: 50 }),
      { path: '/mnt/a', name: 'a', dir: true, place: { path: '/mnt/a', name: 'a', kind: 'mount' as const, readOnly: false, granted: false } },
    ];
    // By name, or by what the caller says of each (as a file window does of its columns: size, time, type).
    const by = { name: undefined, size: (i: Item) => (i.dir ? 0 : (i.entry?.size ?? 0)), time: (i: Item) => i.entry?.mtimeMs ?? 0, type: (i: Item) => (i.dir ? '' : extOf(i.name)) };
    const names = (key: keyof typeof by, desc = false): string[] => sorted(items, collator, desc, by[key]).map((i) => i.name);
    assert.deepEqual(names('name'), ['usb', 'a', 'alpha', 'zeta', 'a.md', 'B2.txt', 'b10.txt']);
    assert.deepEqual(names('name', true), ['usb', 'a', 'zeta', 'alpha', 'b10.txt', 'B2.txt', 'a.md']);
    assert.deepEqual(names('size'), ['a', 'usb', 'alpha', 'zeta', 'b10.txt', 'a.md', 'B2.txt']);
    // Directories have no size to go by: by name from A on, whichever way the sizes go.
    assert.deepEqual(names('size', true), ['a', 'usb', 'alpha', 'zeta', 'B2.txt', 'a.md', 'b10.txt']);
    assert.deepEqual(names('time'), ['a', 'usb', 'zeta', 'alpha', 'B2.txt', 'a.md', 'b10.txt']);
    assert.deepEqual(names('type'), ['a', 'usb', 'alpha', 'zeta', 'a.md', 'B2.txt', 'b10.txt']);
    assert.deepEqual(items.map((i) => i.name)[0], 'b10.txt', 'what was given is as it was');
  });

  it('reads a directory once for all the views that show it, again when it changed, one reading at a time; tells the display what is shown, before it is first read', async () => {
    const { files, nodes } = memFiles({ '/a': null, '/a/x.txt': 'x', '/b': null });
    let lists = 0;
    const list = files.list;
    let gate: Promise<void> | null = null;
    const order: string[] = [];
    files.list = async (p) => {
      lists++;
      order.push(`list ${p}`);
      await gate;
      return list(p);
    };
    const watched: string[][] = [];
    const dirs = new Dirs(files, (d) => (order.push(`watch ${d}`), watched.push(d)));
    const seen: [string, string, number][] = [];
    const view = (tag: string) => (l: Listing): void => void seen.push([tag, l.state, l.entries.length]);
    const off1 = dirs.watch('/a', view('one'));
    const off2 = dirs.watch('/a', view('two'));
    assert.deepEqual(seen.splice(0), [['one', 'loading', 0], ['two', 'loading', 0]], 'what is there at once');
    await tick();
    assert.deepEqual([lists, seen.splice(0), watched.splice(0)], [1, [['one', 'ready', 1], ['two', 'ready', 1]], [['/a']]]);
    // The display watches the directory before it is read: a change between the two is not missed (in a frame the two
    // calls are further apart, and a window was seen not to show what a program had just renamed).
    assert.deepEqual(order.splice(0), ['watch /a', 'list /a']);
    assert.deepEqual([dirs.get('/a')?.dev, dirs.devOf('/a'), dirs.devOf('/a/x.txt'), dirs.devOf('/elsewhere')], [1, 1, 1, undefined]);
    // A third view later: what was read, at once.
    const off3 = dirs.watch('/a', view('three'));
    assert.deepEqual(seen.splice(0), [['three', 'ready', 1]]);
    // Changed several times while it is read: one more reading, not one for each.
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    nodes.set('/a/y.txt', new Uint8Array(1));
    dirs.changed(['/a', '/a', '/nowhere']);
    dirs.changed(['/a']);
    void dirs.refresh('/a');
    open();
    gate = null;
    await tick();
    await tick();
    assert.equal(lists, 3);
    assert.deepEqual(seen.at(-1), ['three', 'ready', 2]);
    // What can no longer be read says why; the views that leave end its watch.
    nodes.delete('/a/x.txt');
    nodes.delete('/a/y.txt');
    nodes.delete('/a');
    dirs.changed(['/a']);
    await tick();
    assert.deepEqual([dirs.get('/a')?.state, dirs.get('/a')?.code], ['error', 'ENOENT']);
    order.length = 0;
    dirs.watch('/b', () => {});
    off1();
    off2();
    await tick();
    assert.deepEqual([watched.splice(0), order.slice(0, 2)], [[['/a', '/b']], ['watch /a,/b', 'list /b']]);
    off3();
    off3();
    await tick();
    assert.deepEqual([watched.splice(0), dirs.get('/a')], [[['/b']], undefined]);
  });

  it(`says a listing of ${LIST_MAX} may have more`, async () => {
    const { files } = memFiles({ '/big': null });
    files.list = async () => Array.from({ length: LIST_MAX }, (_, i) => ({ name: `f${i}`, type: 'file' as const, size: 0, mode: 0, mtimeMs: 0, dev: 1, ino: i + 1 }));
    const dirs = new Dirs(files, () => {});
    let last: Listing | null = null;
    dirs.watch('/big', (l) => (last = l));
    await tick();
    assert.deepEqual([last!.truncated, last!.entries.length], [true, LIST_MAX]);
  });

  it('paths', () => {
    assert.deepEqual([dirOf('/a/b'), dirOf('/a'), nameOf('/a/b.txt'), join('/', 'a'), join('/a', 'b')], ['/a', '/', 'b.txt', '/a', '/a/b']);
    assert.deepEqual([within('/a/b', '/a'), within('/a', '/a'), within('/ab', '/a'), within('/x', '/')], [true, true, false, true]);
    assert.deepEqual([isDir({ type: 'directory' }), isDir({ type: 'symlink', targetType: 'directory' }), isDir({ type: 'symlink', targetType: 'file' }), isDir({ type: 'file' })], [true, true, false, false]);
    assert.deepEqual([codeOf(new Error('EROFS: read-only')), codeOf(new Error('EROFS')), codeOf(new Error('weird')), codeOf('ENOENT: x')], ['EROFS', 'EROFS', 'EIO', 'ENOENT']);
  });

  it("the places' names (kernel/display.ts placeNames): the embedder's name or none (DesktopOptions.places); two of one name each by its path", () => {
    const place = (path: string): FilePlace => ({ path, name: nameOf(path), kind: 'mount', readOnly: false, granted: false });
    const names = (paths: string[], given?: unknown): [string, string][] => placeNames(paths.map(place), given).map((p) => [p.path, p.name]);
    // As they were where nothing is given and no two are of one name; the home directory's volume is named by the shell ('').
    assert.deepEqual(names(['/mnt/data', '/mnt/work', '/root']), [['/mnt/data', 'data'], ['/mnt/work', 'work'], ['/root', '']]);
    // Two volumes at /a/data and /b/data; nested, /mnt/data and /mnt/data/data; each by its path.
    assert.deepEqual(names(['/a/data', '/b/data', '/mnt/media']), [['/a/data', '/a/data'], ['/b/data', '/b/data'], ['/mnt/media', 'media']]);
    assert.deepEqual(names(['/mnt/data', '/mnt/data/data', '/x/mnt/data']), [['/mnt/data', '/mnt/data'], ['/mnt/data/data', '/mnt/data/data'], ['/x/mnt/data', '/x/mnt/data']]);
    // The embedder's: a name in place of the path's, false: not shown; what is neither a non-empty string nor false is not used.
    assert.deepEqual(names(['/mnt/data', '/mnt/media', '/mnt/work', '/root'], { '/mnt/data': 'Data', '/mnt/media': false, '/mnt/work': 7, '/nowhere': 'x' }), [['/mnt/data', 'Data'], ['/mnt/work', 'work'], ['/root', '']]);
    assert.deepEqual(names(['/root'], { '/root': 'Home volume' }), [['/root', 'Home volume']]);
    assert.deepEqual(names(['/root'], { '/root': false }), [], 'the volume left out (the home folder is no mount)');
    for (const bad of [null, 'x', ['/a'], { '/mnt/data': '' }, { '/mnt/data': true }]) assert.deepEqual(names(['/mnt/data'], bad), [['/mnt/data', 'data']]);
    // One of the path's name beside one the embedder gave that name: it is told apart, the given one stays as given; two given one name stay so.
    assert.deepEqual(names(['/mnt/data', '/srv/x'], { '/srv/x': 'data' }), [['/mnt/data', '/mnt/data'], ['/srv/x', 'data']]);
    assert.deepEqual(names(['/a/x', '/b/y'], { '/a/x': 'Same', '/b/y': 'Same' }), [['/a/x', 'Same'], ['/b/y', 'Same']]);
  });
});

describe("the desktop's files: the operations (files/ops.ts)", () => {
  const setup = (tree: Parameters<typeof memFiles>[0], page?: number, piece?: number) => {
    const m = memFiles(tree, page);
    const changed: string[][] = [];
    const ops = new Ops(m.files, (dirs) => changed.push([...dirs].sort()), engine, piece);
    const told: string[] = [];
    ops.on((t) => told.push(`${t.kind} ${t.state} ${t.done}/${t.total} ${t.current}`));
    return { ...m, ops, changed, told };
  };
  const TREE = { '/a': null, '/a/one.txt': '1', '/a/sub': null, '/a/sub/two.txt': '2', '/a/sub/empty': null, '/a/solo.txt': 's', '/b': null, '/b/solo.txt': 'other' };

  it('copies a tree a call for each file, directories first, and says how far it is; a name that is taken becomes a free one', async () => {
    const s = setup(TREE);
    const t = await ended(s.ops.transfer([{ path: '/a/sub', tree: true }, { path: '/a/solo.txt', tree: false }], '/b', 'copy'));
    assert.deepEqual([t.state, t.done, t.total, t.made, t.count, t.name, t.dest], ['done', 4, 4, ['/b/sub', '/b/solo (2).txt'], 2, 'sub', '/b']);
    assert.deepEqual(s.log, ['mkdir /b/sub', 'mkdir /b/sub/empty', 'copy /a/sub/two.txt /b/sub/two.txt', 'copy /a/solo.txt /b/solo (2).txt']);
    assert.deepEqual(s.changed, [['/b']]);
    assert.deepEqual(s.told, ['copy running 0/0 ', 'copy running 0/4 ', 'copy running 0/4 sub', 'copy running 1/4 empty', 'copy running 2/4 two.txt', 'copy running 3/4 solo.txt', 'copy done 4/4 solo.txt']);
    assert.equal(new TextDecoder().decode(s.nodes.get('/b/solo.txt') as Uint8Array), 'other', 'what was there is as it was');
  });

  it('moves by a rename within one file system; across two, by a copy and then the removal; to where it is, nothing', async () => {
    const s = setup({ ...TREE, '/a/t': null });
    // Within /a: one rename each, however much they hold.
    let t = await ended(s.ops.transfer([{ path: '/a/sub', tree: true }, { path: '/a/one.txt', tree: false }], '/a/t', 'move'));
    assert.deepEqual([t.state, t.made, t.total, s.log.splice(0)], ['done', ['/a/t/sub', '/a/t/one.txt'], 0, ['rename /a/sub /a/t/sub', 'rename /a/one.txt /a/t/one.txt']]);
    assert.deepEqual(s.changed.splice(0), [['/a', '/a/t']]);
    // To the directory it is in: nothing to do.
    t = await ended(s.ops.transfer([{ path: '/a/solo.txt', tree: false }], '/a', 'move'));
    assert.deepEqual([t.state, t.made, s.log.splice(0)], ['done', [], []]);
    // Across (EXDEV): each copied whole, then what was copied removed, deepest first; the name taken there becomes a free one.
    t = await ended(s.ops.transfer([{ path: '/a/t', tree: true }, { path: '/a/solo.txt', tree: false }], '/b', 'move'));
    assert.deepEqual([t.state, t.made, t.done, t.total], ['done', ['/b/t', '/b/solo (2).txt'], 6, 6]);
    assert.deepEqual(s.log.splice(0), ['mkdir /b/t', 'copy /a/t/one.txt /b/t/one.txt', 'mkdir /b/t/sub', 'mkdir /b/t/sub/empty', 'copy /a/t/sub/two.txt /b/t/sub/two.txt', 'remove /a/t/sub/two.txt', 'remove /a/t/sub/empty', 'remove /a/t/sub', 'remove /a/t/one.txt', 'remove /a/t', 'copy /a/solo.txt /b/solo (2).txt', 'remove /a/solo.txt']);
    assert.deepEqual(s.all(), ['/a/', '/b/', '/b/solo (2).txt s', '/b/solo.txt other', '/b/t/', '/b/t/one.txt 1', '/b/t/sub/', '/b/t/sub/empty/', '/b/t/sub/two.txt 2']);
  });

  it('what fails says why and leaves what was done; one stopped stops before the next file', async () => {
    const s = setup(TREE);
    let t: Task;
    // The second file refused: the first stays, the rest is not begun, the task says the errno.
    let n = 0;
    const copy = s.files.copy;
    s.files.copy = async (...a) => {
      if (++n === 2) throw failure('EROFS', 'needs a grant');
      return copy(...a);
    };
    t = await ended(s.ops.transfer([{ path: '/a', tree: true }], '/b', 'copy'));
    assert.deepEqual([t.state, t.code, t.error, t.done], ['failed', 'EROFS', 'EROFS: needs a grant', 2]);
    assert.ok(s.nodes.has('/b/a/one.txt') && !s.nodes.has('/b/a/solo.txt') && !s.nodes.has('/b/a/sub'));
    assert.deepEqual(s.ops.tasks.map((x) => x.state), ['failed'], 'it stays until dismissed');
    s.ops.dismiss(t);
    assert.equal(s.ops.tasks.length, 0);
    // Stopped once two are done.
    s.files.copy = copy;
    const stop = setup(TREE);
    stop.ops.on((x) => x.done === 2 && x.stop());
    t = await ended(stop.ops.transfer([{ path: '/a', tree: true }], '/b', 'copy'));
    assert.equal(t.state, 'stopped');
    assert.deepEqual(stop.log, ['mkdir /b/a', 'copy /a/one.txt /b/a/one.txt', 'copy /a/solo.txt /b/a/solo.txt']);
    // A task that is running is not dismissed.
    const slow = stop.ops.remove(['/b/a']);
    stop.ops.dismiss(slow);
    assert.ok(stop.ops.tasks.includes(slow));
    await slow.over;
  });

  it('tries the next name for as long as the box says each is taken, a listing or not; after so many, EEXIST and nothing made', async () => {
    // Three entries a listing: what is taken beyond them is found as each is tried.
    const taken = (n: number): Record<string, string | null> => ({ '/d': null, '/e': null, '/e/n': 'x', ...Object.fromEntries(['n', ...Array.from({ length: n }, (_, i) => `n (${i + 2})`)].map((name) => [`/d/${name}`, 'taken'])) });
    const some = setup(taken(40), 3);
    let t = await ended(some.ops.transfer([{ path: '/e/n', tree: false }], '/d', 'copy'));
    assert.deepEqual([t.state, t.error, t.made, some.log], ['done', undefined, ['/d/n (42)'], ['copy /e/n /d/n (42)']]);
    const full = setup(taken(120), 3);
    t = await ended(full.ops.transfer([{ path: '/e/n', tree: false }], '/d', 'copy'));
    assert.deepEqual([t.state, t.code, t.made, full.log], ['failed', 'EEXIST', [], []]);
  });

  it('a move across file systems removes each source once all of it is copied, and none that is not: one that fails is whole where it was, with those after it', async () => {
    // Three entries a listing: /a/big has eight, one of them a directory of four.
    const tree: Record<string, string | null> = { '/a': null, '/a/big': null, '/a/big/dir': null, '/a/first.txt': 'first', '/a/last.txt': 'last', '/b': null };
    for (let i = 1; i <= 7; i++) tree[`/a/big/f${i}`] = `${i}`;
    for (let i = 1; i <= 4; i++) tree[`/a/big/dir/g${i}`] = `g${i}`;
    const sources = [{ path: '/a/first.txt', tree: false }, { path: '/a/big', tree: true }, { path: '/a/last.txt', tree: false }];
    const s = setup(tree, 3);
    const had = s.all().filter((p) => p.startsWith('/a/big'));
    let t = await ended(s.ops.transfer(sources, '/b', 'move'));
    assert.deepEqual([t.state, t.error, t.made, t.done, t.total], ['done', undefined, ['/b/first.txt', '/b/big', '/b/last.txt'], 15, 15]);
    assert.deepEqual([s.all().filter((p) => p.startsWith('/a/')), s.all().filter((p) => p.startsWith('/b/big')).length], [['/a/'], had.length]);
    // Each source removed right after the last file of its own, before the next is copied.
    const at = (line: string): number => s.log.indexOf(line);
    assert.deepEqual([at('remove /a/first.txt') - at('copy /a/first.txt /b/first.txt'), at('remove /a/big/f7') - at('copy /a/big/f7 /b/big/f7'), at('copy /a/last.txt /b/last.txt') - at('remove /a/big'), at('remove /a/last.txt'), s.log.length - 1], [1, 1, 1, s.log.length - 1, at('remove /a/last.txt')]);
    // A file that cannot be copied: the task fails there.
    const f = setup(tree, 3);
    const copy = f.files.copy;
    f.files.copy = async (from, to, offset, length) => {
      if (from === '/a/big/f6') throw failure('EIO', 'cannot be read');
      return copy(from, to, offset, length);
    };
    t = await ended(f.ops.transfer(sources, '/b', 'move'));
    assert.deepEqual([t.state, t.code, t.made, t.finished], ['failed', 'EIO', ['/b/first.txt', '/b/big'], 1]);
    assert.deepEqual(f.all().filter((p) => p.startsWith('/a/')), ['/a/', ...had, '/a/last.txt last'].sort());
    assert.deepEqual(f.log.filter((l) => l.startsWith('remove')), ['remove /a/first.txt']);
  });

  it('a move from where nothing can be removed is a copy, found out before anything is copied, and says what it left; what was cut is the clipboard\'s until it has gone', async () => {
    const tree = { '/ro': null, '/ro/a.txt': 'a', '/ro/dir': null, '/ro/dir/in': 'in', '/w': null, '/w/x.txt': 'x', '/w/y.txt': 'y', '/w/z.txt': 'z', '/to': null };
    const s = setup(tree);
    s.readOnly.add('ro');
    const { clip } = s.ops;
    const cut = (...paths: string[]): void => clip.set(paths.map((path) => ({ path, tree: path.endsWith('dir') })), true);
    // Cut where nothing can be removed, pasted elsewhere: copied, nothing removed, no failure; and the clipboard is empty after, not before.
    cut('/ro/a.txt', '/ro/dir', '/w/x.txt');
    let t = s.ops.paste('/to')!;
    assert.deepEqual([clip.pasting === clip.sources, clip.has('/ro/a.txt'), s.ops.paste('/to')], [true, true, null], 'still cut while it goes, and not pasted twice');
    await t.over;
    assert.deepEqual([t.state, t.error, t.kind, t.finished, t.kept, t.made], ['done', undefined, 'move', 3, ['/ro/a.txt', '/ro/dir'], ['/to/a.txt', '/to/dir', '/to/x.txt']]);
    assert.deepEqual(s.log.filter((l) => l.startsWith('remove')), ['remove /w/x.txt'], 'only what can go goes');
    assert.deepEqual(s.all().filter((p) => p.startsWith('/ro/') || p.startsWith('/to/')), ['/ro/', '/ro/a.txt a', '/ro/dir/', '/ro/dir/in in', '/to/', '/to/a.txt a', '/to/dir/', '/to/dir/in in', '/to/x.txt x']);
    assert.deepEqual([clip.sources, clip.cut, clip.pasting], [[], false, null]);
    assert.equal(s.ops.paste('/to'), null, 'nothing to paste');
    // A move that fails in the middle: what it was done with is off the clipboard, what it did not come to is still cut.
    const copy = s.files.copy;
    s.files.copy = async (from, to, offset, length) => {
      if (from === '/w/z.txt') throw failure('EIO', 'cannot be read');
      return copy(from, to, offset, length);
    };
    cut('/w/y.txt', '/w/z.txt');
    t = await ended(s.ops.paste('/to')!);
    assert.deepEqual([t.state, t.code, t.finished, t.count, clip.sources, clip.cut], ['failed', 'EIO', 1, 2, [{ path: '/w/z.txt', tree: false }], true]);
    assert.ok(s.nodes.has('/w/z.txt') && !s.nodes.has('/w/y.txt') && s.nodes.has('/to/y.txt'));
    s.files.copy = copy;
    t = await ended(s.ops.paste('/to')!);
    assert.deepEqual([t.state, t.made, clip.sources, s.nodes.has('/w/z.txt')], ['done', ['/to/z.txt'], [], false]);
    // What was copied stays on the clipboard, to paste again; something cut or copied while a paste goes on is the clipboard's after it.
    clip.set([{ path: '/to/z.txt', tree: false }], false);
    assert.deepEqual([(await ended(s.ops.paste('/w')!)).made, (await ended(s.ops.paste('/w')!)).made, clip.sources.length], [['/w/z.txt'], ['/w/z (2).txt'], 1]);
    cut('/w/z.txt');
    t = s.ops.paste('/to')!;
    clip.set([{ path: '/to/a.txt', tree: false }], false);
    const other = s.ops.paste('/w');
    assert.ok(other, 'what was copied meanwhile is pasted at once, the move still going');
    await Promise.all([t.over, other.over]);
    assert.deepEqual([clip.sources, clip.cut, clip.pasting, other.made, t.made], [[{ path: '/to/a.txt', tree: false }], false, null, ['/w/a.txt'], ['/to/z (2).txt']]);
    // Within one file system that is read-only, a move is refused whole (the rename): nothing is copied.
    const ro = setup({ '/ro': null, '/ro/a.txt': 'a', '/ro/sub': null });
    ro.readOnly.add('ro');
    t = await ended(ro.ops.transfer([{ path: '/ro/a.txt', tree: false }], '/ro/sub', 'move'));
    assert.deepEqual([t.state, t.code, t.kept, ro.log], ['failed', 'EROFS', [], []]);
  });

  it('copies a large file a piece at a time: the task says how far it is; failed between two, what was made of it goes', async () => {
    const big = 'x'.repeat(25);
    const tree = { '/a': null, '/a/big.bin': big, '/a/small.txt': 'abc', '/a/exact.bin': 'y'.repeat(20), '/a/link': { link: 'big.bin' }, '/b': null };
    const s = setup(tree, undefined, 10);
    const parts: number[] = [];
    s.ops.on((t) => t.current === 'big.bin' && t.state === 'running' && parts.push(t.part));
    let t = await ended(s.ops.transfer(['big.bin', 'small.txt', 'exact.bin', 'link'].map((n) => ({ path: `/a/${n}`, tree: false })), '/b', 'copy'));
    assert.deepEqual([t.state, t.error, t.done, t.total, t.part], ['done', undefined, 4, 4, 0]);
    assert.deepEqual(s.log.splice(0), ['copy /a/big.bin /b/big.bin', 'piece /b/big.bin 10', 'piece /b/big.bin 20', 'copy /a/small.txt /b/small.txt', 'copy /a/exact.bin /b/exact.bin', 'piece /b/exact.bin 10', 'copy /a/link /b/link']);
    assert.deepEqual(s.all().filter((p) => p.startsWith('/b/') && p !== '/b/'), ['/b/big.bin xxxxxxxxxxxxxxxxxxxxxxxxx', '/b/exact.bin yyyyyyyyyyyyyyyyyyyy', '/b/link -> big.bin', '/b/small.txt abc']);
    assert.deepEqual(parts, [0, 0.4, 0.8]);
    // A piece refused (the storage is full): the copy so far is removed. A name that is taken is not removed for it: the first piece makes the file, or nothing.
    const full = setup({ ...tree, '/b/big.bin': 'kept' }, undefined, 10);
    const copy = full.files.copy;
    full.files.copy = async (from, to, offset, length) => {
      if (offset === 20) throw failure('ENOSPC', 'no space left');
      return copy(from, to, offset, length);
    };
    t = await ended(full.ops.transfer([{ path: '/a/big.bin', tree: false }], '/b', 'copy'));
    assert.deepEqual([t.state, t.code, full.log], ['failed', 'ENOSPC', ['copy /a/big.bin /b/big (2).bin', 'piece /b/big (2).bin 10', 'remove /b/big (2).bin']]);
    assert.deepEqual(full.all().filter((p) => p.startsWith('/b/') && p !== '/b/'), ['/b/big.bin kept']);
  });

  it('removes each with all it holds; a failure leaves the rest', async () => {
    const s = setup(TREE);
    let t = await ended(s.ops.remove(['/a/sub', '/a/one.txt']));
    assert.deepEqual([t.state, t.done, t.total, s.log.splice(0), s.changed.splice(0)], ['done', 2, 2, ['remove /a/sub', 'remove /a/one.txt'], [['/a']]]);
    s.fail.set('remove', failure('EROFS'));
    t = await ended(s.ops.remove(['/a/solo.txt', '/b/solo.txt']));
    assert.deepEqual([t.state, t.code, t.done, s.nodes.has('/a/solo.txt'), s.nodes.has('/b/solo.txt')], ['failed', 'EROFS', 0, true, true]);
  });

  it('uploads files and folders: each a new file, in pieces; a name taken becomes a free one, also when it is taken meanwhile; a name that is none fails the whole', async () => {
    const s = setup({ '/d': null, '/d/a.txt': 'old', '/d/album': null });
    const big = new Uint8Array(2 * CHUNK + 3).fill(9);
    const incoming: Incoming[] = [
      { name: 'album', children: async () => [{ name: 'x.txt', file: async () => new Blob(['x']) }, { name: 'in', children: async () => [{ name: 'empty', children: async () => [] }] }] },
      { name: 'a.txt', file: async () => new Blob(['new']) },
      { name: 'big.bin', file: async () => new Blob([big]) },
      { name: 'none.txt', file: async () => new Blob([]) },
    ];
    let t = await ended(s.ops.upload(incoming, '/d'));
    assert.deepEqual([t.state, t.error, t.done, t.total, t.made], ['done', undefined, 7, 7, ['/d/album (2)', '/d/a (2).txt', '/d/big.bin', '/d/none.txt']]);
    assert.deepEqual(s.log.splice(0), [
      'mkdir /d/album (2)', 'write /d/album (2)/x.txt new 1', 'mkdir /d/album (2)/in', 'mkdir /d/album (2)/in/empty', 'write /d/a (2).txt new 3',
      `write /d/big.bin new ${CHUNK}`, `write /d/big.bin append ${CHUNK}`, 'write /d/big.bin append 3', 'write /d/none.txt new 0',
    ]);
    assert.equal(new TextDecoder().decode(s.nodes.get('/d/a.txt') as Uint8Array), 'old');
    assert.equal((s.nodes.get('/d/big.bin') as Uint8Array).byteLength, big.byteLength);
    // The name was free when the directory was read, and is taken when the file is made: read again, another name.
    const names = s.files.list;
    let first = true;
    s.files.list = async (p) => (first ? ((first = false), (await names(p)).filter((e) => e.name !== 'late.txt')) : names(p));
    s.nodes.set('/d/late.txt', new Uint8Array(1));
    t = await ended(s.ops.upload([{ name: 'late.txt', file: async () => new Blob(['L']) }], '/d'));
    assert.deepEqual([t.state, t.made], ['done', ['/d/late (2).txt']]);
    // A name that is none: nothing is made of the drop.
    s.log.length = 0;
    t = await ended(s.ops.upload([{ name: 'ok.txt', file: async () => new Blob(['k']) }, { name: 'bad/name', file: async () => new Blob(['b']) }], '/d'));
    assert.deepEqual([t.state, t.code, s.log], ['failed', 'EINVAL', []]);
  });

  it('downloads files one after another, as Blobs with their names; a rename to no name is refused before the box is asked', async () => {
    const s = setup({ '/d': null, '/d/a.txt': 'aaa', '/d/b.txt': 'b', '/d/New folder': null });
    const saved: string[] = [];
    const t = await ended(s.ops.download([{ path: '/d/a.txt', size: 3 }, { path: '/d/b.txt', size: 1 }], (blob, name) => saved.push(`${name} ${blob.size} ${blob.type}`)));
    assert.deepEqual([t.state, saved], ['done', ['a.txt 3 application/octet-stream', 'b.txt 1 application/octet-stream']]);
    // A rename to the name it has: nothing asked; to what is no name: refused before the box is asked.
    s.log.length = s.changed.length = 0;
    assert.equal(await s.ops.rename('/d/a.txt', 'a.txt'), '/d/a.txt');
    await assert.rejects(s.ops.rename('/d/a.txt', ''), /^Error: EINVAL/);
    await assert.rejects(s.ops.rename('/d/a.txt', 'x/y'), /^Error: EINVAL/);
    assert.deepEqual([s.log, s.changed.length], [[], 0]);
    // What the box refuses for another reason than the name is the caller's to hear.
    s.fail.set('mkdir', failure('EROFS'));
    await assert.rejects(s.ops.mkdir('/d', 'x'), /^Error: EROFS/);
  });

  it('the clipboard: what was copied or cut, for every view; only what is cut shows as such', () => {
    const clip = new Clip();
    let told = 0;
    const off = clip.on(() => told++);
    clip.set([{ path: '/a', tree: true }], false);
    assert.deepEqual([clip.has('/a'), clip.cut, clip.sources.length, told], [false, false, 1, 1]);
    clip.set([{ path: '/a', tree: true }, { path: '/b.txt', tree: false }], true);
    assert.deepEqual([clip.has('/a'), clip.has('/b.txt'), clip.has('/c'), told], [true, true, false, 2]);
    clip.set([], true);
    assert.deepEqual([clip.cut, clip.has('/a'), told], [false, false, 3]);
    off();
    clip.set([{ path: '/a', tree: true }], true);
    assert.equal(told, 3);
  });
});

describe("the desktop's files: what each of its two scripts holds (scripts/build.mjs)", () => {
  // Bundled here as the build bundles them, and what went in read off the bundler's account.
  const bundle = async (entry: string) => {
    const { build } = await import('esbuild');
    const r = await build({ entryPoints: [entry], absWorkingDir: new URL('../..', import.meta.url).pathname, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, metafile: true, outfile: 'out.js', logLevel: 'silent' });
    const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs).filter(([, v]) => v.bytesInOutput > 0);
    return { code: r.outputFiles[0].text, bytes: r.outputFiles[0].contents, inputs: Object.fromEntries(inputs.map(([file, v]) => [file, v.bytesInOutput])) };
  };

  // The file windows' script (dist/desktop.files.js) has none of the file layer: the desktop, which made it, hands it
  // over (FileWindowHost.shell). It brings the operations' engine and cards, and their words, which the desktop's script
  // does without until the first operation (or a choice) loads it.
  it('desktop.files.js is the window, the engine of the operations and their cards, with their words and a few small functions of the file layer: not the layer, its view or its tables', async () => {
    const { code, inputs } = await bundle('src/display/files/window.ts');
    assert.deepEqual(Object.keys(inputs).sort(), ['src/display/desktop-entry.ts', ...['cards', 'client', 'drag', 'engine', 'model', 'open', 'ops', 'picker', 'place', 'props', 'spots', 'trashinfo', 'window', 'words'].map((n) => `src/display/files/${n}.ts`), 'src/display/home.ts', 'src/display/page-drop.ts', 'src/display/winkeys.ts']);
    // Of the modules it shares with the desktop's script, little: no table of types, none of the layer's own words.
    const bytes = (n: string): number => inputs[`src/display/files/${n}`] ?? inputs[`src/display/${n}`];
    assert.ok(bytes('desktop-entry.ts') < 300 && bytes('client.ts') < 400 && bytes('open.ts') < 2500 && bytes('home.ts') < 300 && bytes('ops.ts') < 200 && bytes('page-drop.ts') < 300 && bytes('model.ts') < 200 && bytes('spots.ts') < 300, JSON.stringify(inputs));
    for (const word of ['wordprocessingml', fileWords('zh').newFileName, fileWords('en').notLoaded]) assert.ok(!code.includes(word), word);
    assert.ok(code.includes(opWords('en').deleteNote) && code.includes(opWords('en').trash.notHere));
  });

  // What the desktop downloads as it starts: kept small (docs/desktop.md 数字). Over its bound, look at what grew (the
  // bundler's account above) before raising it.
  it(`desktop.js is the desktop, the file layer and its view, without the engine, the cards or their words, and at most ${DESKTOP_GZ} bytes gzipped`, async () => {
    const { code, bytes, inputs } = await bundle('src/display/desktop.ts');
    // Nor the file chooser (files/picker.ts, docs/desktop.md 选择框): only its entry (a kind of window, the view's ViewHost.pick).
    // Nor what drags, puts the icons elsewhere, orders and writes them (docs/desktop.md 桌面图标的位置): only reading where they are.
    for (const n of ['engine', 'cards', 'window', 'props', 'trashinfo', 'picker', 'drag', 'place']) assert.ok(!(`src/display/files/${n}.ts` in inputs), n);
    // Nor the cards' own styles (a card, the toast is, stays), nor what is read out of the box to download or put into it from outside (the engine's).
    assert.ok(code.includes('.f-task strong') && !code.includes('.f-task progress') && !code.includes('toast limit') && !code.includes('.f-task .x') && !code.includes('createObjectURL') && !('src/display/page-drop.ts' in inputs), JSON.stringify(inputs));
    // Nor the desktop's 排序方式 (its menu comes with what orders the icons).
    for (const word of [opWords('en').deleteNote, opWords('en').copying, opWords('en').trash.emptyFailed, pickerWords('en').replace, pickerWords('zh').readOnly, 'Sort by', 'Date modified']) assert.ok(!code.includes(word), word);
    // Nor the question before something goes (window.ts ask()), what a drag draws and says, the details' cells, a download's word, the trash's restore.
    for (const word of ['alertdialog', '.f-dialog', '.f-ghost', '.fv .icon i {', windowWords('en').moveTo, windowWords('en').noFolderDownload, opWords('en').trash.unknownLeft]) assert.ok(!code.includes(word), word);
    // Nor the keys for windows past a look at Meta: show desktop's account, Meta+arrows (winkeys.ts, docs/desktop.md 显示桌面与窗口的按键).
    assert.ok(!('src/display/winkeys.ts' in inputs), 'winkeys');
    assert.ok(!code.includes('tiled-left'), 'tiled-left');
    // Nor the trash's entries to its tasks, which only the engine calls (engine.ts putAll(), restoreAll(), purgeAll()): what each leaves in the code.
    for (const word of ['kind:"trash"', '.putting.add(', '"restore"', '.forget(']) assert.ok(!code.includes(word), word);
    const { gzipSync } = await import('node:zlib');
    const gz = gzipSync(bytes, { level: 9 }).byteLength;
    assert.ok(gz <= DESKTOP_GZ, `desktop.js: ${gz} bytes gzipped, over ${DESKTOP_GZ}: ${JSON.stringify(inputs)}`);
  });

  it('appTakes: counts how many files a launcher Exec accepts (%f/%u: 1, %F/%U: many, none/Link/%%: 0)', () => {
    assert.equal(appTakes({ type: 'Application', exec: 'pdfcraft %F' }), Infinity);
    assert.equal(appTakes({ type: 'Application', exec: 'prog %U' }), Infinity);
    assert.equal(appTakes({ type: 'Application', exec: 'prog %f' }), 1);
    assert.equal(appTakes({ type: 'Application', exec: 'prog %u' }), 1);
    assert.equal(appTakes({ type: 'Application', exec: 'prog --title=%c' }), 0);
    assert.equal(appTakes({ type: 'Application', exec: 'prog --fmt=%%F' }), 0);
    assert.equal(appTakes({ type: 'Application', exec: 'prog --fmt=%%F %f' }), 1);
    assert.equal(appTakes({ type: 'Application', exec: 'prog --fmt=%%f %F' }), Infinity);
    assert.equal(appTakes({ type: 'Link', exec: 'prog %F' }), 0);
    assert.equal(appTakes({ type: 'Application' }), 0);
    assert.equal(appTakes(undefined), 0);
    assert.equal(execFileLimit(splitExec('prog "--name=%c" %F')), Infinity);
    assert.equal(execFileLimit(splitExec('prog "%%F" %u')), 1);
    assert.equal(execFileLimit(splitExec('prog "%%f"')), 0);
  });

  it('drag over Wayland canvases: sends shell: true on every drag (paths on first), and switching canvases without compositor none keeps copy and drops (A1/B1)', () => {
    class FakeEl {
      tag: string;
      className = '';
      textContent = '';
      inert = false;
      isConnected = true;
      style: Record<string, unknown> = { setProperty() {} };
      dataset: Record<string, string> = {};
      parentElement: FakeEl | null = null;
      children: FakeEl[] = [];
      listeners = new Map<string, ((ev: unknown) => void)[]>();
      private classes = new Set<string>();
      classList = {
        add: (...cs: string[]) => cs.forEach((c) => this.classes.add(c)),
        remove: (...cs: string[]) => cs.forEach((c) => this.classes.delete(c)),
        toggle: (c: string, on?: boolean) => (on === undefined ? (this.classes.has(c) ? this.classes.delete(c) : this.classes.add(c)) : on ? this.classes.add(c) : this.classes.delete(c)),
        contains: (c: string) => this.classes.has(c),
      };
      constructor(tag = 'div', cls = '') {
        this.tag = tag;
        this.className = cls;
        for (const c of cls.split(/\s+/).filter(Boolean)) this.classes.add(c);
      }
      append(...cs: FakeEl[]) {
        for (const c of cs) {
          c.parentElement = this;
          this.children.push(c);
        }
      }
      remove() {
        this.isConnected = false;
      }
      setAttribute() {}
      removeAttribute() {}
      cloneNode() { return new FakeEl(this.tag, this.className); }
      getAttribute() {
        return null;
      }
      closest(sel: string): FakeEl | null {
        for (let cur: FakeEl | null = this; cur; cur = cur.parentElement) {
          if (sel === '.window' && cur.classList.contains('window')) return cur;
        }
        return null;
      }
      querySelector() {
        return null;
      }
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
      }
      addEventListener(t: string, f: (ev: unknown) => void) {
        this.listeners.set(t, [...(this.listeners.get(t) ?? []), f]);
      }
      removeEventListener(t: string, f: (ev: unknown) => void) {
        this.listeners.set(t, (this.listeners.get(t) ?? []).filter((x) => x !== f));
      }
      dispatch(t: string, ev: Record<string, unknown>) {
        for (const f of [...(this.listeners.get(t) ?? [])]) f(ev);
      }
      setPointerCapture() {}
      hasPointerCapture() {
        return false;
      }
      releasePointerCapture() {}
    }
    class FakeCanvas extends FakeEl {
      constructor() {
        super('canvas');
      }
    }
    const prevEl = globalThis.Element;
    const prevCanvas = globalThis.HTMLCanvasElement;
    const prevStyle = globalThis.getComputedStyle;
    Object.assign(globalThis, { Element: FakeEl, HTMLCanvasElement: FakeCanvas, getComputedStyle: () => Object.assign([], { getPropertyValue: () => '' }) });
    try {
      const doc = {
        createElement: (tag: string) => (tag === 'canvas' ? new FakeCanvas() : new FakeEl(tag)),
        addEventListener: () => {},
        removeEventListener: () => {},
      };
      const winA = new FakeEl('div', 'window');
      const winB = new FakeEl('div', 'window');
      const canvasParent = new FakeCanvas();
      const canvasSub = new FakeCanvas();
      const canvasB = new FakeCanvas();
      winA.append(canvasParent, canvasSub);
      winB.append(canvasB);
      let hitTarget: FakeEl = canvasParent;
      const root = {
        elementFromPoint: () => hitTarget,
        querySelector: (sel: string) => (sel.includes('data-window="1"') ? { textContent: 'AppOne' } : null),
      };
      const layer = new FakeEl('div', 'f-layer');
      const screen = new FakeEl('div', 'screen');
      const from = new FakeEl('div', 'fv');
      Object.assign(from, { ownerDocument: doc });
      const sent: unknown[] = [];
      let activeDrag: { end: () => void; effect?: (e: 'copy' | 'none', window?: number) => void } | null = null;
      const heldEl = new FakeEl('button', 'icon');
      const item = { path: '/root/a.txt', name: 'a.txt', dir: false, entry: { type: 'file', size: 5, dev: 1, ino: 2, mtime: 0 } };
      drag(
        {
          shell: {
            lang: 'en',
            root,
            files: { stat: async () => ({ dev: 1 }) },
            dirs: { devOf: () => 1 },
            ops: { transfer: () => ({ over: Promise.resolve(), made: [] }) },
            trash: { remove: async () => {} },
            words: { openWith: 'Open with {name}' },
            previewOf: () => 'text',
            name: (p: string) => p,
            fail: () => {},
            views: new Set(),
          } as never,
          host: {
            screen: screen as never,
            apps: () => [],
            send: (m: unknown) => sent.push(m),
            where: (p: { clientX: number; clientY: number }) => ({ x: p.clientX, y: p.clientY }),
            call: async () => {},
            launch: () => {},
          },
          layer: layer as never,
          destOf: () => null,
          dropOver: () => {},
          devs: new Map(),
          closeMenu: () => {},
          set: (d) => (activeDrag = d),
        },
        { clientX: 10, clientY: 10, ctrlKey: false, metaKey: false, shiftKey: false, pointerId: 1 } as never,
        from as never,
        [item as never],
        { el: heldEl as never, x: 0, y: 0 },
      );
      const ghost = layer.children[0];
      assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 10, y: 10, files: true, shell: true, paths: ['/root/a.txt'] }]);
      activeDrag!.effect!('copy', 1);
      assert.equal(ghost.classList.contains('drop-ok'), true);
      assert.equal(ghost.classList.contains('no-drop'), false);
      assert.equal(from.style.cursor, 'copy');
      // 1. Move onto an empty-input subsurface canvas in the same .window: compositor sends no none -> stays copy!
      hitTarget = canvasSub;
      from.dispatch('pointermove', { clientX: 25, clientY: 10, ctrlKey: false, metaKey: false, shiftKey: false });
      assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 25, y: 10, files: true, shell: true }]);
      assert.equal(ghost.classList.contains('drop-ok'), true, 'subsurface canvas switch does not reset to no-drop');
      assert.equal(ghost.classList.contains('no-drop'), false);
      assert.equal(from.style.cursor, 'copy');
      // 2. Move from window A's CSD shadow canvas onto window B's canvas: compositor stays on window 1 (no none) -> stays copy!
      hitTarget = canvasB;
      from.dispatch('pointermove', { clientX: 40, clientY: 10, ctrlKey: false, metaKey: false, shiftKey: false });
      assert.deepEqual(sent.splice(0), [{ type: 'drag', x: 40, y: 10, files: true, shell: true }]);
      assert.equal(ghost.classList.contains('drop-ok'), true, 'shadow-to-body canvas switch stays copy');
      assert.equal(from.style.cursor, 'copy');
      // Release -> drops cleanly with real paths!
      from.dispatch('pointerup', {});
      assert.deepEqual(sent.splice(0), [{ type: 'drop', x: 40, y: 10, files: [], text: null, paths: ['/root/a.txt'] }]);
    } finally {
      Object.assign(globalThis, { Element: prevEl, HTMLCanvasElement: prevCanvas, getComputedStyle: prevStyle });
    }
  });
});

describe("the desktop's file chooser: what it lists, what a name becomes, where it starts (files/picker.ts, pick.ts)", () => {
  const table = { typeOf, knownMime };

  it('globs match whole names, not minding case: *, ?, [...] and [!...] (a ] first in the set is one of it); what is none of one is left out', async () => {
    const { globOf } = await import('../../src/display/files/picker.ts');
    const t = (glob: string, name: string): boolean => globOf(glob)!(name);
    assert.ok(t('*.txt', 'A.TXT') && t('*.TXT', 'a.txt') && !t('*.txt', 'a.txt.bak') && !t('*.txt', 'atxt'));
    assert.ok(t('?.c', 'a.c') && !t('?.c', 'ab.c'));
    assert.ok(t('[ab].md', 'B.md') && !t('[ab].md', 'c.md') && t('[!ab].md', 'c.md') && !t('[!ab].md', 'a.md') && t('[a-c]x', 'bx'));
    assert.ok(t('[]a]', ']') && t('[]a]', 'a') && t('a[b', 'a[b'), 'a ] first is one of the set; an unclosed [ is itself');
    assert.ok(t('a.(b)+$', 'a.(b)+$') && !t('a.b', 'axb'), 'what is not a glob is itself');
    assert.equal(globOf(''), null);
    assert.equal(globOf('[z-a]'), null, 'a set that is none');
  });

  it('globs never backtrack: *a*a*…*b against 40, 400 and 4000 a answers in milliseconds; the corners of sets and stars', async () => {
    const { globOf } = await import('../../src/display/files/picker.ts');
    const g = globOf('*a*a*a*a*a*a*a*a*a*a*b')!;
    for (const n of [40, 400, 4000]) {
      const t0 = performance.now();
      assert.equal(g('a'.repeat(n)), false);
      assert.ok(performance.now() - t0 < 50, `${n} a: ${performance.now() - t0} ms`);
    }
    assert.ok(g(`${'a'.repeat(4000)}b`));
    const t = (glob: string, name: string): boolean => globOf(glob)!(name);
    assert.ok(t('[ab', '[AB') && !t('[ab', 'a'), 'an unclosed [ is itself');
    assert.ok(t('[]]', ']') && !t('[]]', 'a') && t('[]', '[]'), 'a ] first is one of the set; [] is itself');
    assert.ok(t('[!a-c]', 'd') && !t('[!a-c]', 'B') && t('[^a-c]x', 'zx') && t('[A-C]', 'b') && t('[a-]', '-'), 'not, ranges either case, a - last is itself');
    assert.ok(t('a**b', 'ab') && t('a***', 'a') && t('***', '') && t('**x', 'yx') && !t('a**b', 'ac'), 'stars in a row are one');
    assert.ok(t('?', '中') && !t('??', '中') && t('[中]', '中'), 'a character is a code point');
    assert.equal(globOf(''), null, 'the empty pattern is none');
  });

  it("a pass of a filter over a listing has a budget of steps: 256 globs made to be slow over 2000 names made to be end in bounded time (the rest listed); a filter of 200 *.ext over 5000 files is far from it, each answer right", async () => {
    const { filterOf, FILTER_STEPS } = await import('../../src/display/files/picker.ts');
    const slow = Array.from({ length: 256 }, (_, i) => `*${'a'.repeat(250)}${String.fromCharCode(98 + (i % 20))}*`);
    const names = Array.from({ length: 2000 }, (_, i) => `${'a'.repeat(251)}${String(i).padStart(4, '0')}`);
    const t0 = performance.now();
    const pass = filterOf({ name: '', patterns: slow, mimes: [] }, table)();
    assert.ok(names.map(pass).every(Boolean), 'what the budget did not reach is listed');
    assert.ok(performance.now() - t0 < 1000, `${performance.now() - t0} ms`);
    const exts = ['txt', 'md', 'c', 'js', 'py', 'png', 'odt', 'docx', 'xlsx', 'pdf'];
    const patterns = Array.from({ length: 200 }, (_, i) => `*.${exts[i % exts.length]}${i < exts.length ? '' : i}`);
    const files = Array.from({ length: 5000 }, (_, i) => `Some file ${i}.${['txt', 'bin', 'PNG', 'md', 'tar.gz', 'pdf5'][i % 6]}`);
    const want = files.map((f) => /\.(txt|png|md)$/i.test(f));
    // A third of the budget gives the same answers (it takes about a quarter): the whole is far from spent.
    for (const steps of [FILTER_STEPS, FILTER_STEPS / 3]) assert.deepEqual(files.map(filterOf({ name: '', patterns, mimes: [] }, table, steps)()), want, String(steps));
  });

  it('a filter with no name is called by its first three patterns in the list, … where there are more', async () => {
    const { filterLabel } = await import('../../src/display/files/picker.ts');
    const f = (name: string, patterns: string[]) => filterLabel({ name, patterns, mimes: [] });
    assert.deepEqual(
      [f('Text', ['*.txt']), f('', ['*.a', '*.b']), f('', Array.from({ length: 256 }, (_, i) => `*.${'x'.repeat(250)}${i}`)).length, f('', ['*.a', '*.b', '*.c', '*.d']), f('', [])],
      ['Text', '*.a *.b', 3 * 253 + 3 + 1, '*.a *.b *.c …', '*'],
    );
  });

  it('the budget counts the cheap ways too: a glob of another length tried, a type compared; each a step at least', async () => {
    const { filterOf } = await import('../../src/display/files/picker.ts');
    const names = Array.from({ length: 1000 }, (_, i) => `f${i % 10}.txt`);
    const kept = (f: { patterns?: string[]; mimes?: string[] }) => names.filter(filterOf({ name: '', patterns: f.patterns ?? [], mimes: f.mimes ?? [] }, table, 256 * 100)()).length;
    // 256 tries a name, ~100 names within the budget; the rest listed.
    for (const f of [{ patterns: Array(256).fill('abc') }, { mimes: Array(256).fill('image/png') }]) assert.ok(kept(f) >= 850, `${kept(f)} kept: ${Object.keys(f)}`);
  });

  it('a filter keeps a name one of its globs matches, or whose type (by its extension) is one of its types (type/* too); types not known, globs that are none left out; none left: all', async () => {
    const { filterOf } = await import('../../src/display/files/picker.ts');
    const keeps = (f: { patterns?: string[]; mimes?: string[] } | undefined, name: string) => filterOf(f && { name: '', patterns: f.patterns ?? [], mimes: f.mimes ?? [] }, table)()(name);
    assert.ok(keeps({ patterns: ['*.md'] }, 'R.MD') && !keeps({ patterns: ['*.md'] }, 'a.txt'));
    assert.ok(keeps({ mimes: ['image/png'] }, 'p.PNG') && !keeps({ mimes: ['image/png'] }, 'p.jpg'));
    assert.ok(keeps({ mimes: ['IMAGE/*'] }, 'p.jpg') && !keeps({ mimes: ['image/*'] }, 'a.txt'));
    assert.ok(!keeps({ mimes: ['image/*'] }, 'plan.dxf') && !keeps({ mimes: ['image/*'] }, 'part.dwg') && !keeps({ mimes: ['image/*'] }, 'tpl.dwt'), 'image/* excludes CAD drawings');
    assert.ok(keeps({ mimes: ['image/vnd.dxf'] }, 'plan.dxf') && keeps({ mimes: ['image/vnd.dwg'] }, 'part.dwg') && keeps({ mimes: ['image/vnd.dwg'] }, 'tpl.dwt'));
    assert.ok(!keeps({ patterns: ['*.md'], mimes: ['x-unknown/thing'] }, 'a.txt'), 'an unknown type is left out, the glob stays');
    for (const f of [undefined, {}, { patterns: [''], mimes: ['x-unknown/thing'] }, { patterns: ['[z-a]'] }]) assert.ok(keeps(f, 'anything.bin'), JSON.stringify(f));
  });

  it('the name a save starts with: the last part of what was asked; none where that is empty, . or ..', async () => {
    const { startName } = await import('../../src/display/files/picker.ts');
    const asked = ['新 #1.txt', '../../etc/passwd', '/root/.profile', 'a/b/', 'x/..', '.', '..', '', '/'];
    assert.deepEqual(asked.map(startName), ['新 #1.txt', 'passwd', '.profile', '', '', '', '', '', '']);
  });

  it("a name to save as: the filter's extension where it has none and the filter's first glob is *.<extension>; checked as a name is (empty, . and .., a slash, past 255 bytes), each said in both languages", async () => {
    const { withExtension } = await import('../../src/display/files/picker.ts');
    const f = (...patterns: string[]) => ({ name: '', patterns, mimes: [] });
    assert.deepEqual(
      [withExtension('a', f('*.txt', '*.md')), withExtension('a.md', f('*.txt')), withExtension('a', f('*')), withExtension('a', f('*.t?t')), withExtension('a', f('note*.txt')), withExtension('a', undefined)],
      ['a.txt', 'a.md', 'a', 'a', 'a', 'a'],
    );
    for (const lang of ['en', 'zh']) for (const bad of ['', '.', 'a/b', 'é'.repeat(128)]) assert.ok(pickerWords(lang)[badName(bad)!], `${lang}: ${bad.slice(0, 9)}`);
    // Checked again once it has the extension: 253 bytes and .txt is past 255.
    const { saveName } = await import('../../src/display/files/picker.ts');
    assert.deepEqual(
      [saveName('x'.repeat(253), f('*.txt')), saveName('x'.repeat(251), f('*.txt')), saveName('', f('*.txt')), saveName('..', f('*.txt')), saveName('a.md', f('*.txt'))],
      [{ bad: 'long' }, `${'x'.repeat(251)}.txt`, { bad: 'empty' }, { bad: 'dots' }, 'a.md'],
    );
  });

  it('what is typed is a path from the folder shown (the home folder on This PC), ~ the home folder, . and .. named away', async () => {
    const { typedPath } = await import('../../src/display/files/picker.ts');
    assert.deepEqual(
      ['b.txt', 'sub/../c', '/etc/x', '~', '~/d', ' e '].map((t) => typedPath(t, '/root/a', '/root')),
      ['/root/a/b.txt', '/root/a/c', '/etc/x', '/root', '/root/d', '/root/a/e'],
    );
    assert.equal(typedPath('f', '', '/root'), '/root/f');
  });

  it("where it starts: the folder asked for where it is one; else the one its asker last accepted in, where it still is; else ~/Documents, else ~", async () => {
    const { startFolder } = await import('../../src/display/files/picker.ts');
    const dirs = new Set(['/root', '/root/Documents', '/srv', '/old']);
    const files = { stat: async (p: string) => (dirs.has(p) ? { type: 'directory' } : p === '/root/f' ? { type: 'file' } : Promise.reject(new Error('ENOENT: no'))) } as never;
    const last = new Map([['notepad', '/old']]);
    const from = (currentFolder: string, app = 'notepad') => startFolder(files, { currentFolder, app }, '/root', last);
    assert.deepEqual(await Promise.all([from('/srv/'), from('/root/f'), from('/none'), from(''), from('', 'other')]), ['/srv', '/old', '/old', '/old', '/root/Documents']);
    dirs.delete('/old');
    dirs.delete('/root/Documents');
    assert.deepEqual(await Promise.all([from(''), from('relative')]), ['/root', '/root']);
  });

  it('the options are checked part by part (what is left out its default; UTF-8 bytes: texts 1024, a name 255, a pattern 255, a folder 4096; 256 filters of 256), the answer against them (4096 paths of 4096 bytes)', async () => {
    const { checkAnswer, checkPick } = await import('../../src/display/pick.ts');
    assert.deepEqual(checkPick({ kind: 'save', multiple: true }), { kind: 'save', multiple: false, title: '', acceptLabel: '', filters: [], currentFilter: null, currentName: '', currentFolder: '', window: null, app: '' });
    const filters = (n: number, m: number, pattern = '*') => Array.from({ length: n }, () => ({ name: 'n', patterns: Array(m).fill(pattern), mimes: Array(m).fill('a/b') }));
    assert.doesNotThrow(() =>
      checkPick({ kind: 'open', title: '中'.repeat(341), app: 'x'.repeat(1024), currentName: 'é'.repeat(127), currentFolder: `/${'é'.repeat(2047)}x`, filters: filters(256, 256, `*.${'x'.repeat(253)}`) }),
    );
    for (const [bad, re] of [
      [{ kind: 'open', acceptLabel: 'x'.repeat(1025) }, /acceptLabel is longer than 1024/],
      [{ kind: 'open', title: '中'.repeat(342) }, /title is longer than 1024 bytes/],
      [{ kind: 'save', currentName: 'é'.repeat(128) }, /currentName is longer than 255/],
      [{ kind: 'open', currentFolder: `/${'x'.repeat(4096)}` }, /currentFolder is longer than 4096/],
      [{ kind: 'open', filters: filters(257, 1) }, /filters has more than 256/],
      [{ kind: 'open', filters: filters(1, 257) }, /filters\[0\]\.patterns has more than 256/],
      [{ kind: 'open', filters: filters(1, 1, `*.${'é'.repeat(127)}`) }, /filters\[0\]\.patterns\[0\] is longer than 255/],
      [{ kind: 'open', filters: [{ name: 'n', patterns: '*.txt' }] }, /filters\[0\]\.patterns is not an array/],
      [{ kind: 'open', filters: [7] }, /filters\[0\] is not an object/],
      [{ kind: 'open', app: {} }, /app is not a string/],
      [{ kind: 'open', currentFilter: 0 }, /currentFilter/],
      [{ kind: 'open', window: 0 }, /window/],
    ] as const)
      assert.throws(() => checkPick(bad), re);
    const o = checkPick({ kind: 'open', filters: [{ name: 'a' }] });
    assert.deepEqual([checkAnswer({ paths: ['/a'], filter: 0 }, o), checkAnswer({ cancel: true }, o), checkAnswer({ paths: ['/a', '/b'] }, o), checkAnswer({ paths: ['/a'], filter: 1 }, o), checkAnswer({ paths: ['rel'] }, o)], [{ paths: ['/a'], filter: 0 }, { cancel: true }, null, null, null]);
    const many = checkPick({ kind: 'open', multiple: true });
    assert.deepEqual(checkAnswer({ paths: ['/a', '/b'] }, many), { paths: ['/a', '/b'] });
    const long = `/${'é'.repeat(2047)}x`;
    assert.deepEqual([checkAnswer({ paths: [long] }, many), checkAnswer({ paths: [`${long}x`] }, many), checkAnswer({ paths: ['/a\0'] }, many)], [{ paths: [long] }, null, null], 'a path: 4096 bytes at most');
    assert.equal((checkAnswer({ paths: Array(4096).fill('/a') }, many) as { paths: string[] }).paths.length, 4096);
    assert.equal(checkAnswer({ paths: Array(4097).fill('/a') }, many), null);
  });

  it('its words in both languages, each one there', () => {
    const [en, zh] = [pickerWords('en'), pickerWords('zh')];
    assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
    for (const k of Object.keys(zh) as (keyof typeof zh)[]) assert.notDeepEqual(zh[k], en[k], k);
  });
});

describe("the desktop's files: This PC and properties (files/props.ts)", () => {
  it('counts what a folder holds a page at a time, as it goes: not into what is mounted, nor through a link; what cannot be read counted; stopped when asked', async () => {
    const { measure } = await import('../../src/display/files/props.ts');
    const m = memFiles({ '/w': null, '/w/a': 'aaa', '/w/sub': null, '/w/sub/b': 'bb', '/w/sub/c': 'c', '/w/data': null, '/w/data/big': 'x'.repeat(100), '/w/to': { link: '/w/data' }, '/w/gone': null }, 2);
    m.mounts.add('/w/data');
    const told: number[] = [];
    const listGone = m.files.list;
    m.files.list = (path, after) => (path === '/w/gone' ? Promise.reject(failure('EACCES')) : listGone(path, after));
    const t = await measure(m.files, [{ path: '/w', entry: await m.files.stat('/w') }], (x) => told.push(x.files), () => false);
    // a, b, c and the link (its own size) are files; sub, data (mounted: not gone into) and gone are folders, one of them unread.
    assert.deepEqual(t, { files: 4, dirs: 3, bytes: 6, unreadable: 1 });
    assert.ok(told.length >= 4, `told as it went: ${told}`);
    // Several, a file among them; stopped at once: nothing listed.
    let lists = 0;
    m.files.list = (path, after) => (lists++, listGone(path, after));
    assert.deepEqual(await measure(m.files, [{ path: '/w/a', entry: await m.files.stat('/w/a') }, { path: '/w/sub', entry: await m.files.stat('/w/sub') }], () => {}, () => false), { files: 3, dirs: 0, bytes: 6, unreadable: 0 });
    lists = 0;
    assert.deepEqual(await measure(m.files, [{ path: '/w', entry: await m.files.stat('/w') }], () => {}, () => true), { files: 0, dirs: 0, bytes: 0, unreadable: 0 });
    assert.equal(lists, 0, 'nothing read once it is closed');
    // An entry gone between the listing and its look (ENOENT): neither counted nor said to be unreadable.
    m.files.list = async (path, after) => (path === '/w/sub' ? [...(await listGone(path, after)), { ...(await m.files.stat('/w/a')), name: 'went', error: 'ENOENT' }] : listGone(path, after));
    assert.deepEqual(await measure(m.files, [{ path: '/w/sub', entry: await m.files.stat('/w/sub') }], () => {}, () => false), { files: 2, dirs: 0, bytes: 3, unreadable: 0 });
  });

  it('writes permissions as ls does and in octal; a place\'s room where its storage says it, none where it does not', async () => {
    const { modeText, roomOf } = await import('../../src/display/files/props.ts');
    assert.deepEqual([modeText(0o755), modeText(0o644), modeText(0o4750), modeText(0o1777), modeText(0o2640)], ['rwxr-xr-x (0755)', 'rw-r--r-- (0644)', 'rwsr-x--- (4750)', 'rwxrwxrwt (1777)', 'rw-r-S--- (2640)']);
    const own = windowWords('en');
    const place = { path: '/mnt/v', name: 'v', kind: 'mount' as const, readOnly: false, granted: false };
    assert.deepEqual(roomOf(own, { ...place, total: 8 << 20, free: 2 << 20 }), { text: '2 MB free of 8 MB', used: 0.75 });
    assert.equal(roomOf(own, place), null);
    assert.equal(roomOf(own, { ...place, total: 0, free: 0 }), null);
    // In memory with no limit: what it holds, no bar; files given read-only: their size, no bar; read-only: no bar either.
    assert.deepEqual(roomOf(own, { ...place, storage: 'memory', used: 3 << 20 }), { text: '3 MB used' });
    assert.deepEqual(roomOf(own, { ...place, storage: 'files', readOnly: true, total: 5, free: 0 }), { text: 'Size 5 B' });
    assert.deepEqual(roomOf(own, { ...place, storage: 'opfs', readOnly: true, total: 8 << 20, free: 2 << 20 }), { text: '6 MB used' });
    // The browser's storage: the whole site's quota, said to be.
    assert.deepEqual(roomOf(own, { ...place, storage: 'opfs', total: 8 << 20, free: 2 << 20 }), { text: '2 MB free of 8 MB (shared by the whole site)', used: 0.75 });
    // The marks first (a line cut short keeps them); the embedder's words for the storage where it gave them.
    const { storageText } = await import('../../src/display/files/props.ts');
    const shell = { storage: { memory: 'Kept in a snapshot' } } as unknown as Parameters<typeof storageText>[0];
    assert.equal(storageText(shell, own, { ...place, storage: 'local', granted: true }), 'Needs a grant to write · Local folder: on your computer');
    assert.equal(storageText(shell, own, { ...place, storage: 'memory', readOnly: true }), 'Read-only · Kept in a snapshot');
  });

  it('reads the room again every 5 s at most while This PC is in sight, and keeps no timer while it is not', async (t) => {
    const { Every, ROOM_MS } = await import('../../src/display/files/props.ts');
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    let runs = 0;
    const every = new Every(ROOM_MS, async () => void runs++, () => Date.now()); // wall clock: the test's mocked one, which its timers move
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    every.set(true);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(runs, 1, 'at once when shown');
    t.mock.timers.tick(ROOM_MS - 1);
    await settle();
    assert.equal(runs, 1);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(runs, 2, 'again after 5 s');
    // Out of sight: no timer at all; back within 5 s of the last: not before those 5 s are up.
    every.set(false);
    t.mock.timers.tick(ROOM_MS * 3);
    await settle();
    assert.equal(runs, 2, 'none while out of sight');
    every.set(true);
    t.mock.timers.tick(0);
    await settle();
    assert.equal(runs, 3, 'back in sight long after: at once');
    every.set(false);
    every.set(true);
    t.mock.timers.tick(ROOM_MS - 1);
    await settle();
    assert.equal(runs, 3, 'back in sight soon after: not before 5 s');
    t.mock.timers.tick(1);
    await settle();
    assert.equal(runs, 4);
    every.set(false);
  });
});

describe("the desktop's files: the file window's pictures (files/window.ts)", () => {
  it('draws "Empty Recycle Bin" unlike "Delete": no stroke of one is in the other (found in review: one bin for both, once a narrow window shows pictures alone)', async () => {
    const { GLYPHS } = await import('../../src/display/files/window.ts');
    const strokes = (d: string): string[] => d.split(/(?=M)/).map((x) => x.trim());
    const remove = new Set(strokes(GLYPHS.remove));
    assert.deepEqual(strokes(GLYPHS.empty).filter((x) => remove.has(x)), []);
  });
});

describe("the desktop's files: its words (files/words.ts)", () => {
  it('Chinese for a zh language, else English; each has every word the other has; the blanks are filled in', () => {
    const zh = fileWords('zh-CN');
    const en = fileWords('fr');
    assert.deepEqual([zh.home, en.home, fileWords('zh').home, fileWords('en-US').home], ['主文件夹', 'Home', '主文件夹', 'Home']);
    const keys = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v).map((x) => `${k}.${x}`) : [k])).sort();
    assert.deepEqual(keys(zh), keys(en));
    assert.deepEqual(keys(opWords('zh')), keys(opWords('en')));
    for (const w of [zh, en, opWords('zh'), opWords('en')]) for (const v of Object.values(w)) if (typeof v === 'string') assert.ok(v.length > 0);
    assert.equal(fill(windowWords('fr').moveTo, { dir: 'Desktop' }), 'Move to Desktop');
    assert.equal(fill(opWords('zh').progress, { n: 2, total: 10, name: 'a.txt' }), '2 / 10：a.txt');
    assert.equal(fill('{a} {b} {a}', { a: '$&', b: 0 }), '$& 0 $&');
    assert.equal(fill('{missing}', {}), '{missing}');
  });

  it('says one in the singular in English: no "1 items" anywhere (found in review: a restore, the status line)', () => {
    const texts = (o: object): string[] => Object.values(o).flatMap((v) => (typeof v === 'object' ? texts(v) : [v as string]));
    const all = [...texts(fileWords('en')), ...texts(windowWords('en')), ...texts(opWords('en'))].filter((t) => t.includes('{n'));
    for (const t of all) {
      const one = fill(t, { n: 1, total: 2, left: 1, name: 'a', dir: 'b', what: 'c', names: 'd' });
      assert.doesNotMatch(one, /\b1 (items|have|were|are)\b/, t);
    }
    assert.equal(fill(windowWords('en').items, { n: 1 }), '1 item');
    assert.equal(fill(windowWords('en').items, { n: 2 }), '2 items');
    assert.equal(fill(opWords('en').trash.unknownLeft, { n: 1 }), '1 item has no known original location and was not restored.');
    assert.equal(fill(opWords('en').trash.unknownLeft, { n: 3 }), '3 items have no known original location and were not restored.');
    assert.equal(fill(windowWords('zh').items, { n: 1 }), '1 个项目');
  });

  it('says a deletion or a move refused for a mount in what it takes, and what to do; other failures are not that', () => {
    const [zh, en] = [opWords('zh'), opWords('en')];
    assert.equal(mountedText(zh, 'EBUSY: /root/work holds a mount at /root/work/data', 'delete'), '“work”里面有挂进来的位置（data），删不了；先卸下它。');
    assert.equal(mountedText(zh, 'EBUSY: /root/work holds a mount at /root/work/a/data', 'move'), '“work”里面有挂进来的位置（a/data），移不走；先卸下它。');
    assert.equal(mountedText(en, 'EBUSY: /mnt/usb holds a mount at /mnt/usb', 'delete'), '“usb” is a mounted location: it cannot be deleted; unmount it first.');
    assert.deepEqual([mountedText(en, 'EBUSY: busy', 'delete'), mountedText(en, 'EBUSY: /a holds a mount at /b', 'delete'), mountedText(en, 'EBUSY: /a holds a mount at /a/b', 'copy')], ['', '', '']);
  });
});

describe("the desktop's files: the Recycle Bin and undo (files/trash.ts, files/ops.ts)", () => {
  const T = '/root/.local/share/Trash';
  /** Files under /root (one file system: the trash's) and /mnt (another), the trash in memory; what the user is asked, answered `yes`. */
  const setup = (tree: Parameters<typeof memFiles>[0] = {}, yes = true, page = LIST_MAX) => {
    const m = memFiles({ '/root': null, '/root/docs': null, '/root/docs/a.txt': 'A', '/root/docs/b.txt': 'B', '/root/docs/sub': null, '/root/docs/sub/c.txt': 'C', '/mnt': null, '/mnt/far.txt': 'F', ...tree }, page);
    const ops = new Ops(m.files, () => {}, engine);
    const dirs = new Dirs(m.files, () => {});
    const asked: string[] = [];
    const said: string[] = [];
    let icon = 0;
    /** What happens while the user is asked (before the answer). */
    const asking = { then: (): void => {} };
    const trash = new Trash({ files: m.files, ops, dirs, words: fileWords('en'), lang: 'en', confirm: async (text, detail) => (asked.push(`${text} | ${detail}`), asking.then(), yes), say: (t) => void said.push(t), open: () => {}, changed: () => void icon++ });
    const item = (path: string): Item => ({ path, name: nameOf(path), dir: m.nodes.get(path) === null, entry: { name: nameOf(path), type: m.nodes.get(path) === null ? 'directory' : 'file', size: 1, mode: 0o644, mtimeMs: 0, dev: path.startsWith('/mnt') ? 2 : 1, ino: m.inoOf(path) } });
    /** Until the operations under way are over. */
    const settled = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) {
        await Promise.all(ops.tasks.map((t) => t.over));
        await tick();
      }
    };
    const text = (p: string): string => new TextDecoder().decode(m.nodes.get(p) as Uint8Array);
    return { ...m, ops, dirs, trash, asked, asking, said, item, settled, text, icon: () => icon };
  };

  it('writes and reads the info of one thing: its path percent-encoded, the date in local time; a name too long for an info file is cut', () => {
    const text = infoText('/root/a b/资料#1.txt', new Date(2026, 10, 28, 9, 5, 7));
    assert.equal(text, '[Trash Info]\nPath=/root/a%20b/%E8%B5%84%E6%96%99%231.txt\nDeletionDate=2026-11-28T09:05:07\n');
    assert.deepEqual(parseInfo(text), { origin: '/root/a b/资料#1.txt', date: new Date(2026, 10, 28, 9, 5, 7).getTime() });
    assert.deepEqual(parseInfo('[Other]\nPath=/x\n[Trash Info]\nPath=rel/x\nDeletionDate=never'), { origin: null, date: null }, 'not its group, not absolute, no date');
    assert.deepEqual(parseInfo('[Trash Info]\nPath=/bad%E8\n'), { origin: null, date: null });
    const long = `${'名'.repeat(84)}.txt`;
    assert.ok(new TextEncoder().encode(binName(long)).byteLength <= 240 && binName(long).endsWith('.txt') && binName('a.txt') === 'a.txt');
  });

  it('deletes what is on its file system into the trash, unasked: the trash made then (0700, not before), the info first, then a rename; names taken become free ones', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a.txt`]: 'old', [`${T}/info/b.txt.trashinfo`]: 'stale' });
    // Not there before: made on first use, the user's alone.
    const fresh = setup();
    fresh.trash.start();
    await tick();
    assert.equal(fresh.nodes.has(T), false, 'not made to show its icon');
    await fresh.trash.remove([fresh.item('/root/docs/a.txt')]);
    await fresh.settled();
    assert.deepEqual(fresh.log.slice(0, 5), ['mkdir /root/.local', 'mkdir /root/.local/share', `mkdir ${T} 700`, `mkdir ${T}/files 700`, `mkdir ${T}/info 700`]);
    assert.deepEqual(fresh.log.slice(5), [`write ${T}/info/a.txt.trashinfo new 68`, `rename /root/docs/a.txt ${T}/files/a.txt`], 'its info before it');
    assert.deepEqual(fresh.asked, []);
    await s.trash.remove([s.item('/root/docs/a.txt'), s.item('/root/docs/b.txt'), s.item('/root/docs/sub')]);
    await s.settled();
    assert.deepEqual(s.asked, [], 'nothing asked');
    assert.deepEqual(s.all().filter((p) => p.startsWith(`${T}/files/`)), [`${T}/files/`, `${T}/files/a (2).txt A`, `${T}/files/a.txt old`, `${T}/files/b (2).txt B`, `${T}/files/sub/`, `${T}/files/sub/c.txt C`]);
    assert.match(s.text(`${T}/info/b (2).txt.trashinfo`), /^\[Trash Info\]\nPath=\/root\/docs\/b\.txt\nDeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\n$/);
    assert.equal(s.nodes.has('/root/docs/a.txt'), false);
  });

  it('asks before what does not go into the trash, saying why: another file system, the trash or what holds it, one in the trash, Shift, a trash that cannot be made; no says nothing goes', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/x`]: 'X', '/root/.local/share/Trash/info/x.trashinfo': '[Trash Info]\nPath=/root/x\n' });
    await s.trash.remove([s.item('/mnt/far.txt')]);
    await s.trash.remove([s.item('/root/.local')]);
    await s.trash.remove([{ ...s.item(`${T}/files/x`), trashed: { origin: '/root/x', date: null } }]);
    await s.trash.remove([s.item('/root/docs/a.txt')], true);
    await s.settled();
    const words = opWords('en');
    assert.deepEqual(s.asked, [
      `Are you sure you want to permanently delete “far.txt”? | ${words.trash.notHere}${words.deleteNote}`,
      `Are you sure you want to permanently delete “.local”? | ${words.trash.holds}${words.deleteNote}`,
      `Are you sure you want to permanently delete “x”? | ${words.trash.insideOne}${words.deleteNote}`,
      `Are you sure you want to permanently delete “a.txt”? | ${words.deleteNote}`,
    ]);
    assert.deepEqual([s.nodes.has('/mnt/far.txt'), s.nodes.has('/root/.local'), s.nodes.has(`${T}/files/x`), s.nodes.has(`${T}/info/x.trashinfo`), s.nodes.has('/root/docs/a.txt')], [false, false, false, false, false], 'gone for good');
    // No: nothing goes. A trash that cannot be made: asked, for good.
    const n = setup({}, false);
    n.readOnly.add('root');
    await n.trash.remove([n.item('/root/docs/a.txt'), n.item('/mnt/far.txt')]);
    await n.settled();
    assert.deepEqual(n.asked, [`Are you sure you want to permanently delete these 2 items? | ${fill(words.trash.none, { code: 'EROFS' })}${words.deleteNote}`]);
    assert.deepEqual([n.nodes.has('/root/docs/a.txt'), n.nodes.has('/mnt/far.txt'), n.nodes.has(T)], [true, true, false]);
    // Its info is a file: no trash either, asked and said why (not a task that fails, saying ENOTDIR alone).
    const f = setup({ [`${T}/files`]: null, [`${T}/info`]: 'a file' });
    await f.trash.remove([f.item('/root/docs/a.txt')]);
    await f.settled();
    assert.deepEqual([f.asked, f.nodes.has('/root/docs/a.txt'), f.ops.tasks.map((t) => t.state)], [[`Are you sure you want to permanently delete “a.txt”? | ${fill(words.trash.none, { code: 'ENOTDIR' })}${words.deleteNote}`], false, ['done']]);
  });

  it('a rename into the trash that fails (another file system after all) fails the task, the thing where it was and its info gone: never deleted for good instead', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    s.fail.set('rename', failure('EXDEV', 'cross-device'));
    await s.trash.remove([s.item('/root/docs/a.txt')]);
    await s.settled();
    const t = s.ops.tasks[0];
    assert.deepEqual([t.state, t.code, s.asked, s.nodes.has('/root/docs/a.txt'), s.all().filter((p) => p.startsWith(T))], ['failed', 'EXDEV', [], true, [`${T}/`, `${T}/files/`, `${T}/info/`]]);
    assert.match(t.error!, /^EXDEV: Not on the file system of the Recycle Bin/);
  });

  it('lists the trash by the names they had, where they were, when; clears info files of nothing; shows what has no info, its origin not known', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a (2).txt`]: 'A', [`${T}/info/a (2).txt.trashinfo`]: infoText('/root/docs/a.txt', new Date(2026, 0, 2, 3, 4, 5)), [`${T}/files/lost`]: 'L', [`${T}/info/gone.trashinfo`]: infoText('/root/gone', new Date()) }); // wall clock: a deletion date, any will do
    const items = await readBin(s.files, s.trash.putting, new Map());
    assert.deepEqual(items.map((i) => [i.path, i.name, i.trashed]), [[`${T}/files/a (2).txt`, 'a.txt', { origin: '/root/docs/a.txt', date: new Date(2026, 0, 2, 3, 4, 5).getTime() }], [`${T}/files/lost`, 'lost', { origin: null, date: null }]]);
    assert.equal(s.nodes.has(`${T}/info/gone.trashinfo`), false, 'an info of nothing is cleared');
    // A thing put in by someone else between the two listings: its info is no info of nothing.
    const list = s.files.list;
    let first = true;
    s.files.list = async (dir, after) => {
      const got = await list(dir, after);
      if (first) {
        first = false;
        s.nodes.set(`${T}/info/other.trashinfo`, new TextEncoder().encode(infoText('/root/other', new Date()))); // wall clock: a deletion date, any will do
        s.nodes.set(`${T}/files/other`, new Uint8Array());
      }
      return got;
    };
    await readBin(s.files, s.trash.putting, new Map());
    s.files.list = list;
    assert.equal(s.nodes.has(`${T}/info/other.trashinfo`), true);
    // An info whose thing is still going in (the page's own put) is not one of nothing.
    let let_go!: () => void;
    const rename = s.files.rename;
    s.files.rename = async (from, to) => (await new Promise<void>((r) => (let_go = r)), rename(from, to));
    await s.trash.remove([s.item('/root/docs/b.txt')]);
    await until(() => s.nodes.has(`${T}/info/b.txt.trashinfo`));
    await readBin(s.files, s.trash.putting, new Map());
    assert.equal(s.nodes.has(`${T}/info/b.txt.trashinfo`), true);
    let_go();
    await s.settled();
    assert.deepEqual((await readBin(s.files, s.trash.putting, new Map())).map((i) => i.trashed!.origin), ['/root/docs/a.txt', '/root/docs/b.txt', null, '/root/other']);
  });

  it('restores where it was, the directory made again; a name taken there becomes a free one, said; its info goes after it; for good: the thing, then its info', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a.txt`]: 'A', [`${T}/info/a.txt.trashinfo`]: infoText('/root/docs/a.txt', new Date()), [`${T}/files/d`]: null, [`${T}/info/d.trashinfo`]: infoText('/root/gone/deep/d', new Date()), [`${T}/files/p`]: 'P', [`${T}/info/p.trashinfo`]: '' }); // wall clock: a deletion date, any will do
    s.log.splice(0);
    const e = await engine();
    let t = await ended(e.restoreAll(s.trash, [{ name: 'a.txt', origin: '/root/docs/a.txt', tree: false }, { name: 'd', origin: '/root/gone/deep/d', tree: true }]));
    assert.deepEqual([t.state, t.made], ['done', ['/root/docs/a (2).txt', '/root/gone/deep/d']]);
    assert.deepEqual(s.log.splice(0), [`rename ${T}/files/a.txt /root/docs/a (2).txt`, `unlink ${T}/info/a.txt.trashinfo`, 'mkdir /root/gone', 'mkdir /root/gone/deep', `rename ${T}/files/d /root/gone/deep/d`, `unlink ${T}/info/d.trashinfo`], 'each renamed back before its info goes');
    await tick();
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/a (2).txt'), s.said], ['A', 'A', [fill(opWords('en').trash.restoredAs, { name: 'a.txt', to: 'a (2).txt' })]]);
    t = await ended(e.purgeAll(s.trash, ['p']));
    assert.deepEqual([t.state, s.log.splice(0)], ['done', [`remove ${T}/files/p`, `unlink ${T}/info/p.trashinfo`]]);
  });

  it('empties the trash once asked, saying how many; a task that can be stopped', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a`]: 'A', [`${T}/files/b`]: 'B', [`${T}/info/a.trashinfo`]: '' });
    const t = await s.trash.empty();
    assert.ok(t);
    await t.over;
    assert.deepEqual([s.asked, s.all()], [[`Are you sure you want to permanently delete the 2 items in the Recycle Bin? | ${opWords('en').deleteNote}`], ['/mnt/', '/mnt/far.txt F', '/root/', `${T}/files/`, `${T}/info/`, '/root/docs/', '/root/docs/a.txt A', '/root/docs/b.txt B', '/root/docs/sub/', '/root/docs/sub/c.txt C']]);
    // One: “the item”; more than a listing gives: all of them listed, their number said as it is.
    const one = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a`]: 'A' }, false);
    await one.trash.empty();
    const many = setup({ [`${T}/files`]: null, [`${T}/info`]: null, ...Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`${T}/files/f${i}`, 'F'])) }, false, 2);
    await many.trash.empty();
    assert.deepEqual([one.asked, many.asked], [[`${opWords('en').trash.emptyAskOne} | ${opWords('en').deleteNote}`], [`Are you sure you want to permanently delete the 5 items in the Recycle Bin? | ${opWords('en').deleteNote}`]]);
    const no = setup({ [`${T}/files`]: null, [`${T}/files/a`]: 'A' }, false);
    assert.equal(await no.trash.empty(), null);
    assert.equal(no.nodes.has(`${T}/files/a`), true);
    assert.equal(await setup().trash.empty(), null, 'empty: nothing asked');
  });

  it('undoes, the last first: a delete (restored), a rename, a move across file systems too; each by its own name, replacing nothing; at most 20; copies are not undone', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, '/mnt/dest': null });
    await s.trash.remove([s.item('/root/docs/a.txt'), s.item('/root/docs/sub')]);
    await s.settled();
    await s.ops.rename('/root/docs/b.txt', 'bee.txt');
    await ended(s.ops.transfer([{ path: '/root/docs/bee.txt', tree: false }], '/mnt/dest', 'move'));
    await ended(s.ops.transfer([{ path: '/mnt/far.txt', tree: false }], '/mnt/dest', 'copy'));
    await s.settled();
    assert.deepEqual(s.ops.undos.map((u) => [u.kind, u.count]), [['trash', 2], ['rename', 1], ['move', 1]]);
    await s.ops.undo();
    await s.settled();
    assert.deepEqual([s.text('/root/docs/bee.txt'), s.nodes.has('/mnt/dest/bee.txt')], ['B', false], 'moved back across file systems');
    await s.ops.undo();
    assert.deepEqual([s.text('/root/docs/b.txt'), s.nodes.has('/root/docs/bee.txt')], ['B', false]);
    await s.ops.undo();
    await s.settled();
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/sub/c.txt'), s.all().filter((p) => p.startsWith(T))], ['A', 'C', [`${T}/`, `${T}/files/`, `${T}/info/`]]);
    assert.deepEqual(s.ops.undos, []);
    // Where what it would put back is taken: it fails and says so, and is forgotten.
    await s.ops.rename('/root/docs/a.txt', 'z.txt');
    s.nodes.set('/root/docs/a.txt', new TextEncoder().encode('new'));
    await assert.rejects(s.ops.undo(), /^Error: EEXIST/);
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/z.txt'), s.ops.undos.length], ['new', 'A', 0]);
    await s.trash.remove([s.item('/root/docs/z.txt')]);
    await s.settled();
    s.nodes.set('/root/docs/z.txt', new TextEncoder().encode('again'));
    await s.ops.undo();
    await s.settled();
    const t = s.ops.tasks.findLast((x) => x.kind === 'restore')!;
    assert.deepEqual([t.state, t.code, s.text('/root/docs/z.txt'), s.text(`${T}/files/z.txt`)], ['failed', 'EEXIST', 'again', 'A'], 'not restored as another name');
    for (let i = 0; i < 25; i++) s.ops.did({ kind: 'rename', count: 1, undo: async () => {} });
    assert.equal(s.ops.undos.length, 20);
  });

  it('empties what it asked about, with their info: not what came after the question; one gone meanwhile is passed over', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a`]: 'A', [`${T}/files/b`]: 'B', [`${T}/info/a.trashinfo`]: '', [`${T}/info/b.trashinfo`]: '' });
    s.asking.then = () => {
      s.nodes.set(`${T}/files/late`, new Uint8Array());
      s.nodes.set(`${T}/info/late.trashinfo`, new Uint8Array());
      s.nodes.delete(`${T}/files/a`);
    };
    const t = await ended((await s.trash.empty())!);
    assert.deepEqual([t.state, s.asked.length, s.all().filter((p) => p.startsWith(`${T}/`))], ['done', 1, [`${T}/files/`, `${T}/files/late `, `${T}/info/`, `${T}/info/a.trashinfo `, `${T}/info/late.trashinfo `]]);
  });

  it('takes no info for one that says nothing it may: a Path not plain, decoding to a slash or NUL, not UTF-8, into the trash; nor one that is no file, nor an info directory that is none', async () => {
    const bad = ['rel/x', '/root/../etc/x', '/root/./x', '/root//x', '/root/x/', '/', '/root/a%2Fb', '/root/a%00b', '/root/%E8', `${T}/files/x`, `${T}/info/x.trashinfo`];
    for (const p of bad) assert.equal(parseInfo(`[Trash Info]\nPath=${p}\n`).origin, null, p);
    assert.equal(parseInfo('[Trash Info]\r\nPath=/root/%E8%B5%84 x\r\nPath=/root/second\r\n').origin, '/root/资 x', 'CRLF; the first of two');
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/x`]: 'X', [`${T}/files/y`]: 'Y', [`${T}/info/y.trashinfo`]: null, [`${T}/info/y.trashinfo/keep.txt`]: 'K' });
    s.nodes.set(`${T}/info/x.trashinfo`, new Uint8Array([...new TextEncoder().encode('[Trash Info]\nPath=/root/'), 0xff, 0x0a]));
    const items = await readBin(s.files, s.trash.putting, new Map());
    assert.deepEqual(items.map((i) => [i.name, i.trashed!.origin]), [['x', null], ['y', null]]);
    assert.equal(s.text(`${T}/info/y.trashinfo/keep.txt`), 'K', 'what is no file is left as it is');
    const f = setup({ [`${T}/files`]: null, [`${T}/info`]: 'not a directory', [`${T}/files/z`]: 'Z' });
    assert.deepEqual((await readBin(f.files, f.trash.putting, new Map())).map((i) => [i.name, i.trashed!.origin]), [['z', null]]);
  });

  it('clears an info of nothing only once it is a minute old (one being put in by another is new), and only a file', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/info/old.trashinfo`]: '', [`${T}/info/new.trashinfo`]: '', [`${T}/info/dir.trashinfo`]: null, [`${T}/info/dir.trashinfo/k`]: 'K' });
    s.mtime.set(`${T}/info/new.trashinfo`, Date.now() - 5_000); // wall clock: a file's time, as the listing compares it
    s.mtime.set(`${T}/info/dir.trashinfo`, 0);
    s.log.splice(0);
    await readBin(s.files, new Set(), new Map());
    assert.deepEqual(s.log, [`unlink ${T}/info/old.trashinfo`]);
    assert.deepEqual([s.nodes.has(`${T}/info/new.trashinfo`), s.text(`${T}/info/dir.trashinfo/k`)], [true, 'K']);
  });

  it('cuts a name to leave room for " (100)" and the info suffix: never more than a name may be', () => {
    for (const name of [`${'名'.repeat(84)}.txt`, 'x'.repeat(300), `${'é'.repeat(130)}.tar.gz`]) {
      const cut = binName(name);
      assert.ok(cut.length < name.length && new TextEncoder().encode(freeName(cut, { has: (n: string) => !n.includes('(100)') })).byteLength === new TextEncoder().encode(cut).byteLength + 6, name);
      assert.ok(new TextEncoder().encode(cut).byteLength + 6 + 10 <= 255, name);
    }
  });

  it('asks first where some of what is chosen goes into the trash and some does not: no leaves all of it; yes puts the first in and removes the rest', async () => {
    const no = setup({ [`${T}/files`]: null, [`${T}/info`]: null }, false);
    await no.trash.remove([no.item('/root/docs/a.txt'), no.item('/mnt/far.txt')]);
    await no.settled();
    assert.deepEqual([no.asked.length, no.nodes.has('/root/docs/a.txt'), no.nodes.has('/mnt/far.txt'), no.nodes.has(`${T}/files/a.txt`)], [1, true, true, false]);
    const yes = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    await yes.trash.remove([yes.item('/root/docs/a.txt'), yes.item('/mnt/far.txt')]);
    await yes.settled();
    assert.deepEqual([yes.asked.length, yes.nodes.has('/root/docs/a.txt'), yes.nodes.has('/mnt/far.txt'), yes.text(`${T}/files/a.txt`)], [1, false, false, 'A']);
  });

  it('restores those whose place is known, and says how many it could not', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a.txt`]: 'A', [`${T}/files/u`]: 'U', [`${T}/files/v`]: 'V' });
    const known = { path: `${T}/files/a.txt`, name: 'a.txt', dir: false, entry: s.item(`${T}/files/a.txt`).entry, trashed: { origin: '/root/docs/a.txt', date: null } };
    const unknown = (n: string): Item => ({ path: `${T}/files/${n}`, name: n, dir: false, entry: s.item(`${T}/files/${n}`).entry, trashed: { origin: null, date: null } });
    s.nodes.delete('/root/docs/a.txt');
    (await engine()).restoreItems(s.trash, [known, unknown('u'), unknown('v')]);
    await s.settled();
    assert.deepEqual([s.text('/root/docs/a.txt'), s.nodes.has(`${T}/files/u`), s.said], ['A', true, [fill(opWords('en').trash.unknownLeft, { n: 2 })]]);
  });

  it('undoes only the thing it did: where another of that name is there by now, it fails (ESTALE) and moves nothing; a delete, a rename, a move on one file system and across', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, '/mnt/dest': null });
    const fresh = async (path: string, text: string): Promise<void> => {
      s.nodes.delete(path);
      await s.files.write(path, new TextEncoder().encode(text), 'new');
    };
    // Into the trash, out of it by hand, and another of that name in.
    await s.trash.remove([s.item('/root/docs/a.txt')]);
    await s.settled();
    s.nodes.delete(`${T}/files/a.txt`);
    await fresh(`${T}/files/a.txt`, 'other');
    s.nodes.set(`${T}/info/a.txt.trashinfo`, new TextEncoder().encode(infoText('/root/elsewhere/a.txt', new Date()))); // wall clock: a deletion date, any will do
    await s.ops.undo();
    await s.settled();
    let t = s.ops.tasks.findLast((x) => x.kind === 'restore')!;
    assert.deepEqual([t.state, t.code, t.undo, t.left, s.nodes.has('/root/docs/a.txt'), s.text(`${T}/files/a.txt`), s.nodes.has(`${T}/info/a.txt.trashinfo`)], ['failed', 'ESTALE', true, [{ name: 'a.txt', code: 'ESTALE' }], false, 'other', true]);
    // Renamed, and another of the new name in its place.
    await s.ops.rename('/root/docs/b.txt', 'bee.txt');
    await fresh('/root/docs/bee.txt', 'new bee');
    await assert.rejects(s.ops.undo(), /^Error: ESTALE/);
    assert.deepEqual([s.nodes.has('/root/docs/b.txt'), s.text('/root/docs/bee.txt'), s.ops.undos.length], [false, 'new bee', 0]);
    // Moved on one file system, and across: another in its place.
    await ended(s.ops.transfer([{ path: '/root/docs/sub/c.txt', tree: false }], '/root/docs', 'move'));
    await ended(s.ops.transfer([{ path: '/root/docs/bee.txt', tree: false }], '/mnt/dest', 'move'));
    await s.settled();
    await fresh('/root/docs/c.txt', 'new c');
    await fresh('/mnt/dest/bee.txt', 'new bee 2');
    for (const want of ['bee.txt', 'c.txt']) {
      await s.ops.undo();
      await s.settled();
      t = s.ops.tasks.at(-1)!;
      assert.deepEqual([t.kind, t.state, t.code, t.undo, t.left], ['move', 'failed', 'ESTALE', true, [{ name: want, code: 'ESTALE' }]]);
    }
    assert.deepEqual([s.text('/mnt/dest/bee.txt'), s.text('/root/docs/c.txt'), s.nodes.has('/root/docs/bee.txt'), s.nodes.has('/root/docs/sub/c.txt')], ['new bee 2', 'new c', false, false]);
  });

  it('undoes one step after another, as many as asked for, each once what becomes a step is over: replies that come back out of order change nothing', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    // 25 renames, then 25 undos asked for at once; the box answers the later calls first.
    for (let i = 1; i <= 25; i++) await s.ops.rename(`/root/docs/${i === 1 ? 'b.txt' : `b${i - 1}.txt`}`, `b${i}.txt`);
    assert.equal(s.ops.undos.length, 20);
    const rename = s.files.rename;
    let calls = 0;
    s.files.rename = async (from, to, how) => {
      const late = 40 - calls++;
      for (let i = 0; i < late; i++) await tick();
      return rename(from, to, how);
    };
    const asked = Array.from({ length: 25 }, () => s.ops.undo());
    const ends = await Promise.allSettled(asked);
    s.files.rename = rename;
    assert.deepEqual([ends.filter((e) => e.status === 'rejected').length, s.text('/root/docs/b5.txt'), s.ops.undos.length], [0, 'B', 0], 'twenty steps back, in order');
    // An undo asked for while what becomes a step goes on: that one is undone, once it is over (not the rename before it).
    await s.ops.rename('/root/docs/b5.txt', 'bee.txt');
    let let_go!: () => void;
    s.files.rename = async (from, to, how) => (await new Promise<void>((r) => (let_go = r)), rename(from, to, how));
    await s.trash.remove([s.item('/root/docs/a.txt')]);
    await until(() => let_go !== undefined);
    const undone = s.ops.undo();
    let_go();
    s.files.rename = rename;
    await undone;
    await s.settled();
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/bee.txt'), s.ops.undos.map((u) => u.kind)], ['A', 'B', ['rename']]);
  });

  it('before the engine is loaded (desktop.files.js): what is asked for meanwhile is a task at once, and done once it is there, in order, nothing lost; an undo waits for it', async () => {
    const m = memFiles({ '/root': null, '/root/a.txt': 'A', '/root/b.txt': 'B', '/root/dest': null });
    let load!: () => void;
    const loaded = new Promise<void>((r) => (load = r));
    const ops = new Ops(m.files, () => {}, async () => (await loaded, engineModule));
    const copy = ops.transfer([{ path: '/root/a.txt', tree: false }], '/root/dest', 'copy');
    const move = ops.transfer([{ path: '/root/b.txt', tree: false }], '/root/dest', 'move');
    const undone = ops.undo();
    assert.deepEqual([ops.tasks.map((t) => [t.kind, t.state]), m.log], [[['copy', 'running'], ['move', 'running']], []]);
    for (let i = 0; i < 5; i++) await tick();
    assert.deepEqual(m.log, [], 'nothing done before it is there');
    load();
    await Promise.all([ended(copy), ended(move), undone]);
    assert.deepEqual([copy.state, move.state, m.all()], ['done', 'done', ['/root/', '/root/a.txt A', '/root/b.txt B', '/root/dest/', '/root/dest/a.txt A']], 'copied, moved, and the move undone');
  });

  it('an undo asked for in the same turn as a deletion undoes that deletion, once it is in the trash (not the step before it)', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    await s.ops.rename('/root/docs/b.txt', 'bee.txt');
    const removed = s.trash.remove([s.item('/root/docs/a.txt')]);
    await s.ops.undo();
    await removed;
    await s.settled();
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/bee.txt'), s.ops.undos.map((u) => u.kind)], ['A', 'B', ['rename']]);
  });

  it('puts into the trash only the thing that was listed: one put in its place since is left where it is (ESTALE)', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    const listed = s.item('/root/docs/a.txt');
    s.nodes.delete('/root/docs/a.txt');
    await s.files.write('/root/docs/a.txt', new TextEncoder().encode('other'), 'new');
    await s.trash.remove([listed]);
    await s.settled();
    const t = s.ops.tasks.at(-1)!;
    assert.deepEqual([t.kind, t.state, t.code, s.text('/root/docs/a.txt'), s.all().filter((p) => p.startsWith(`${T}/`)), s.ops.undos.length], ['trash', 'failed', 'ESTALE', 'other', [`${T}/`, `${T}/files/`, `${T}/info/`], 0]);
  });

  it('two undos asked for while two deletions are under way undo both, the last first', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    const removed = [s.trash.remove([s.item('/root/docs/a.txt')]), s.trash.remove([s.item('/root/docs/b.txt')])];
    await Promise.all([s.ops.undo(), s.ops.undo(), ...removed]);
    await s.settled();
    const back = s.log.filter((l) => l.startsWith(`rename ${T}/files/`));
    assert.deepEqual([s.text('/root/docs/a.txt'), s.text('/root/docs/b.txt'), back, s.ops.undos.length], ['A', 'B', [`rename ${T}/files/b.txt /root/docs/b.txt`, `rename ${T}/files/a.txt /root/docs/a.txt`], 0]);
  });

  it('a deletion for good of what holds a mount is refused before it is asked, said as what to do; nothing goes', async () => {
    const s = setup({ '/mnt/work': null, '/mnt/work/data': null, '/mnt/work/x.txt': 'X' });
    s.mounts.add('/mnt/work/data');
    for (const forGood of [true, false]) await s.trash.remove([s.item('/root/docs/a.txt'), s.item('/mnt/work')], forGood);
    await s.settled();
    const said = mountedText(opWords('en'), 'EBUSY: /mnt/work holds a mount at /mnt/work/data', 'delete');
    assert.deepEqual([s.asked, s.said, s.ops.tasks.length, s.text('/mnt/work/x.txt'), s.text('/root/docs/a.txt')], [[], [said, said], 0, 'X', 'A']);
  });

  it('undoes what it can of a step: the others are said by name and why; a restore too', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null });
    // Three into the trash; one restored by hand, one whose place is taken: the third goes back.
    s.nodes.set('/root/docs/d.txt', new TextEncoder().encode('D'));
    await s.trash.remove([s.item('/root/docs/a.txt'), s.item('/root/docs/b.txt'), s.item('/root/docs/d.txt')]);
    await s.settled();
    await ended((await engine()).restoreAll(s.trash, [{ name: 'a.txt', origin: '/root/docs/a.txt', tree: false }]));
    s.nodes.set('/root/docs/b.txt', new TextEncoder().encode('new'));
    await s.ops.undo();
    await s.settled();
    const t = s.ops.tasks.at(-1)!;
    assert.deepEqual([t.state, t.finished, t.left, s.text('/root/docs/d.txt'), s.text(`${T}/files/b.txt`), s.ops.undos.length], ['failed', 1, [{ name: 'a.txt', code: 'ENOENT' }, { name: 'b.txt', code: 'EEXIST' }], 'D', 'B', 0]);
    // Two moved; one taken back by another meanwhile: the other goes back, that one is said.
    await ended(s.ops.transfer([{ path: '/root/docs/sub', tree: true }, { path: '/root/docs/d.txt', tree: false }], '/root', 'move'));
    await s.settled();
    s.nodes.delete('/root/sub');
    s.nodes.delete('/root/sub/c.txt');
    await s.ops.undo();
    await s.settled();
    const u = s.ops.tasks.at(-1)!;
    assert.deepEqual([u.state, u.finished, u.left, s.text('/root/docs/d.txt')], ['failed', 1, [{ name: 'sub', code: 'ENOENT' }], 'D']);
    // Emptied: the step that put in what is gone is no step.
    await s.trash.remove([s.item('/root/docs/d.txt')]);
    await s.settled();
    assert.deepEqual(s.ops.undos.map((x) => x.kind), ['trash']);
    await ended((await s.trash.empty())!);
    await s.settled();
    assert.deepEqual(s.ops.undos, []);
  });

  it('undoes while what is under way is no step of its own (an upload, a download, a copy); not while a delete, a move or an undo is', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, '/mnt/dest': null });
    await s.ops.rename('/root/docs/b.txt', 'bee.txt');
    let let_go!: () => void;
    const copy = s.files.copy;
    s.files.copy = async (...a) => (await new Promise<void>((r) => (let_go = r)), copy(...a));
    const t = s.ops.transfer([{ path: '/mnt/far.txt', tree: false }], '/mnt/dest', 'copy');
    await until(() => let_go !== undefined);
    await s.ops.undo();
    assert.deepEqual([t.state, s.text('/root/docs/b.txt'), s.ops.undos.length], ['running', 'B', 0], 'undone while the copy goes on');
    let_go();
    s.files.copy = copy;
    await ended(t);
  });

  it('empties nothing where what the trash holds cannot all be listed: it says why, and asks nothing', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a`]: 'A', [`${T}/info/a.trashinfo`]: '' });
    s.fail.set('list', failure('EIO', 'the storage failed'));
    assert.equal(await s.trash.empty(), null);
    assert.deepEqual([s.asked, s.said, s.text(`${T}/files/a`)], [[], [fill(opWords('en').trash.emptyFailed, { error: 'EIO: the storage failed' })], 'A']);
  });

  it('what is cut out of the trash goes by the name it had, and is no move to undo', async () => {
    const s = setup({ [`${T}/files`]: null, [`${T}/info`]: null, [`${T}/files/a (2).txt`]: 'A', [`${T}/files/q`]: 'Q', [`${T}/info/a (2).txt.trashinfo`]: '', [`${T}/info/q.trashinfo`]: '', [`${T}/info/keep.trashinfo`]: '' });
    const out = (name: string, as: string): Source => sourceOf({ path: `${T}/files/${name}`, name: as, dir: false, entry: s.item('/root/docs/b.txt').entry, trashed: { origin: `/root/docs/${as}`, date: null } });
    // Across file systems (a copy), and within the trash's (a rename).
    const t = await ended(s.ops.transfer([out('a (2).txt', 'a.txt')], '/mnt', 'move'));
    const u = await ended(s.ops.transfer([out('q', 'q.md')], '/root/docs/sub', 'move'));
    await tick();
    assert.deepEqual([t.made, u.made, s.text('/mnt/a.txt'), s.text('/root/docs/sub/q.md'), s.ops.undos], [['/mnt/a.txt'], ['/root/docs/sub/q.md'], 'A', 'Q', []]);
    assert.deepEqual([s.nodes.has(`${T}/info/a (2).txt.trashinfo`), s.nodes.has(`${T}/info/q.trashinfo`), s.text(`${T}/info/keep.trashinfo`)], [false, false, ''], 'their info gone with them, at once; others kept');
  });
});

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; !cond(); i++) {
    if (i > 1000) assert.fail('timed out');
    await tick();
  }
}
