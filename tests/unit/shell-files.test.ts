// The desktop's file layer without a page or a kernel (docs/desktop.md 文件窗口): what a file is by its name and what
// opens it (files/open.ts); the listings the views share, their order, and what is watched (files/model.ts); the
// operations over files of the test's own, in memory (files/ops.ts): names never taken twice, a move as a rename or,
// across file systems, a copy and a removal, uploads in pieces, a task stopped between two files, what a failure leaves;
// the clipboard; the words in both languages (files/words.ts).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AppInfo } from '../../src/display/apps.ts';
import { CHUNK, LIST_MAX, codeOf, dirOf, isDir, join, nameOf, within, type FileEntry, type Files } from '../../src/display/files/client.ts';
import { Dirs, itemsOf, sorted, type Item, type Listing } from '../../src/display/files/model.ts';
import { appFor, badName, extOf, freeName, pictureSize, previewOf, sizeText, textOf, typeOf } from '../../src/display/files/open.ts';
import { Clip, Ops, type Incoming, type Task } from '../../src/display/files/ops.ts';
import { fileWords, fill } from '../../src/display/files/words.ts';

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const app = (id: string, over: Partial<AppInfo> = {}): AppInfo => ({ id, type: 'Application', name: id.replace('.desktop', ''), categories: [], mimeTypes: [], file: `/usr/share/applications/${id}`, ...over });
const failure = (code: string, text = 'no'): Error => new Error(`${code}: ${text}`);

/**
 * Files in memory: paths to bytes, a directory's null, a symbolic link's target (absolute, or from its directory); `dev`
 * of a path's top directory (two tops are two file systems: a rename from one to the other is EXDEV); a top in
 * `readOnly` refuses every change (EROFS); `log` of the changes made; `fail`: what the next call of an operation
 * throws; `page`: the entries one list() gives.
 */
function memFiles(tree: Record<string, string | null | { link: string }> = {}, page = LIST_MAX) {
  const nodes = new Map<string, Uint8Array | null | { link: string }>([['/', null]]);
  const enc = new TextEncoder();
  for (const [p, v] of Object.entries(tree)) nodes.set(p, typeof v === 'string' ? enc.encode(v) : v);
  const log: string[] = [];
  const fail = new Map<string, Error>();
  const readOnly = new Set<string>();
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
    return { name: nameOf(p), type, size: n instanceof Uint8Array ? n.byteLength : 0, mode: 0o644, mtimeMs: 1000, dev: dev(p), ...(type === 'symlink' && { target: (n as { link: string }).link, targetType: nodes.get(real(p)) === null ? ('directory' as const) : ('file' as const) }) };
  };
  const files: Files = {
    page,
    async list(path, after) {
      hit('list');
      const dir = real(path);
      if (need(dir) !== null) throw failure('ENOTDIR', path);
      return [...nodes.keys()].filter((p) => p !== '/' && dirOf(p) === dir && (after === undefined || nameOf(p) > after)).sort().slice(0, page).map(entry);
    },
    stat: async (path) => ({ ...entry(real(path)), name: nameOf(path) }),
    async real(path) {
      need(real(path));
      return real(path);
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
      const had = nodes.get(path);
      const next = new Uint8Array((had instanceof Uint8Array && how === 'append' ? had.byteLength : 0) + data.byteLength);
      if (had instanceof Uint8Array && how === 'append') next.set(had);
      next.set(data, next.byteLength - data.byteLength);
      nodes.set(path, next);
      log.push(`write ${path} ${how} ${data.byteLength}`);
    },
    async mkdir(path) {
      hit('mkdir');
      path = at(path);
      change(path);
      if (nodes.has(path)) throw failure('EEXIST', path);
      if (need(dirOf(path)) !== null) throw failure('ENOTDIR', path);
      nodes.set(path, null);
      log.push(`mkdir ${path}`);
    },
    async rename(from, to) {
      hit('rename');
      [from, to] = [at(from), at(to)];
      need(from);
      if (dev(from) !== dev(to)) throw failure('EXDEV', `${from} ${to}`);
      change(from);
      change(to);
      if (nodes.get(from) === null && within(to, from)) throw failure('EINVAL', `${to} is inside ${from}`);
      if (nodes.has(to)) throw failure('EEXIST', to);
      for (const p of [...nodes.keys()]) {
        if (!within(p, from)) continue;
        nodes.set(to + p.slice(from.length), nodes.get(p)!);
        nodes.delete(p);
      }
      log.push(`rename ${from} ${to}`);
    },
    async remove(path) {
      hit('remove');
      path = at(path);
      need(path);
      change(path);
      for (const p of [...nodes.keys()]) if (within(p, path)) nodes.delete(p);
      log.push(`remove ${path}`);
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
        return n instanceof Uint8Array ? n.byteLength : 0;
      }
      const had = nodes.get(to);
      if (!(n instanceof Uint8Array) || !(had instanceof Uint8Array) || had.byteLength !== offset) throw failure('EINVAL', to);
      const next = new Uint8Array(Math.min(n.byteLength, offset + length));
      next.set(had);
      next.set(n.subarray(offset, offset + length), offset);
      nodes.set(to, next);
      log.push(`piece ${to} ${offset}`);
      return n.byteLength;
    },
  };
  const dec = new TextDecoder();
  /** The files there are, with their text (a directory: its path with a slash). */
  const all = (): string[] => [...nodes].filter(([p]) => p !== '/').map(([p, n]) => (n === null ? `${p}/` : n instanceof Uint8Array ? `${p} ${n.byteLength > 40 ? `${n.byteLength} bytes` : dec.decode(n)}` : `${p} -> ${n.link}`)).sort();
  return { files, nodes, log, fail, readOnly, all };
}

const ended = async (t: Task): Promise<Task> => {
  await t.over;
  return t;
};

describe("the desktop's files: what a file is and what opens it (files/open.ts)", () => {
  it('knows a file by its extension, whatever its case: its kind and type; a name without one is not known', () => {
    assert.deepEqual(typeOf('Report.DOCX'), { kind: 'doc', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    assert.deepEqual(typeOf('a.b.xlsx'), { kind: 'sheet', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    assert.deepEqual([typeOf('p.png').kind, typeOf('n.md').kind, typeOf('x.rs').kind, typeOf('a.tar').kind, typeOf('s.mp3').kind, typeOf('v.webm').kind, typeOf('d.pdf').kind, typeOf('k.pptx').kind], ['image', 'text', 'code', 'archive', 'audio', 'video', 'pdf', 'slides']);
    assert.deepEqual([typeOf('Makefile'), typeOf('.bashrc'), typeOf('x.unknown')], [{ kind: 'file', mime: null }, { kind: 'file', mime: null }, { kind: 'file', mime: null }]);
    assert.deepEqual([extOf('a.TXT'), extOf('.profile'), extOf('noext'), extOf('a.')], ['txt', '', '', '']);
  });

  it('picks the first program registered for the type, one out of the menus too; no link, no package, no launcher on the desktop', () => {
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const apps = [
      app('link.desktop', { type: 'Link', mimeTypes: [docx] }),
      app('org.example.pkg', { type: 'Package', mimeTypes: [docx] }),
      app('/root/Desktop/words.desktop', { desktop: true, mimeTypes: [docx] }),
      app('words.desktop', { noDisplay: true, mimeTypes: ['text/plain', docx] }),
      app('other.desktop', { mimeTypes: [docx] }),
      app('sheets.desktop', { mimeTypes: ['text/csv'] }),
    ];
    assert.equal(appFor(apps, 'a.docx')?.id, 'words.desktop');
    assert.equal(appFor(apps, 'notes.txt')?.id, 'words.desktop');
    assert.equal(appFor(apps, 'data.CSV')?.id, 'sheets.desktop');
    assert.equal(appFor(apps, 'p.png'), undefined);
    assert.equal(appFor(apps, 'noext'), undefined);
  });

  it('previews pictures and texts itself, looks at what has no extension, downloads the rest', () => {
    assert.deepEqual(['a.png', 'a.SVG', 'a.txt', 'a.rs', 'a.csv', 'README', 'a.zip', 'a.docx', 'a.mp4'].map(previewOf), ['image', 'image', 'text', 'text', 'text', 'sniff', 'download', 'download', 'download']);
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
  });
});

describe("the desktop's files: the listings the views share (files/model.ts)", () => {
  const entry = (name: string, over: Partial<FileEntry> = {}): FileEntry => ({ name, type: 'file', size: 1, mode: 0o644, mtimeMs: 0, dev: 1, ...over });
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

  it('orders them: places first as given, then directories, then the rest; by name with numbers by value, by size, time or type, either way', () => {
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
    assert.deepEqual(names('size'), ['usb', 'a', 'alpha', 'zeta', 'b10.txt', 'a.md', 'B2.txt']);
    // Directories have no size to go by: by name from A on, whichever way the sizes go.
    assert.deepEqual(names('size', true), ['usb', 'a', 'alpha', 'zeta', 'B2.txt', 'a.md', 'b10.txt']);
    assert.deepEqual(names('time'), ['usb', 'a', 'zeta', 'alpha', 'B2.txt', 'a.md', 'b10.txt']);
    assert.deepEqual(names('type'), ['usb', 'a', 'alpha', 'zeta', 'a.md', 'B2.txt', 'b10.txt']);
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
    files.list = async () => Array.from({ length: LIST_MAX }, (_, i) => ({ name: `f${i}`, type: 'file' as const, size: 0, mode: 0, mtimeMs: 0, dev: 1 }));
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
});

describe("the desktop's files: the operations (files/ops.ts)", () => {
  const setup = (tree: Parameters<typeof memFiles>[0], page?: number, piece?: number) => {
    const m = memFiles(tree, page);
    const changed: string[][] = [];
    const ops = new Ops(m.files, (dirs) => changed.push([...dirs].sort()), piece);
    const told: string[] = [];
    ops.on((t) => told.push(`${t.kind} ${t.state} ${t.done}/${t.total} ${t.current}`));
    return { ...m, ops, changed, told };
  };
  const TREE = { '/a': null, '/a/one.txt': '1', '/a/sub': null, '/a/sub/two.txt': '2', '/a/sub/empty': null, '/a/solo.txt': 's', '/b': null, '/b/solo.txt': 'other' };

  it('copies a tree a call for each file, directories first; a name that is taken becomes a free one; nothing is written over', async () => {
    const s = setup(TREE);
    const t = await ended(s.ops.transfer([{ path: '/a/sub', tree: true }, { path: '/a/solo.txt', tree: false }], '/b', 'copy'));
    assert.deepEqual([t.state, t.done, t.total, t.made, t.count, t.name, t.dest], ['done', 4, 4, ['/b/sub', '/b/solo (2).txt'], 2, 'sub', '/b']);
    assert.deepEqual(s.log, ['mkdir /b/sub', 'mkdir /b/sub/empty', 'copy /a/sub/two.txt /b/sub/two.txt', 'copy /a/solo.txt /b/solo (2).txt']);
    assert.deepEqual(s.changed, [['/b']]);
    assert.deepEqual(s.told, ['copy running 0/0 ', 'copy running 0/4 ', 'copy running 0/4 sub', 'copy running 1/4 empty', 'copy running 2/4 two.txt', 'copy running 3/4 solo.txt', 'copy done 4/4 solo.txt']);
    assert.equal(new TextDecoder().decode(s.nodes.get('/b/solo.txt') as Uint8Array), 'other', 'what was there is as it was');
    // Beside itself: by a free name, each time another.
    await ended(s.ops.transfer([{ path: '/a/solo.txt', tree: false }], '/a', 'copy'));
    const again = await ended(s.ops.transfer([{ path: '/a/solo.txt', tree: false }, { path: '/a/sub', tree: true }], '/a', 'copy'));
    assert.deepEqual(again.made, ['/a/solo (3).txt', '/a/sub (2)']);
    assert.ok(s.nodes.has('/a/solo (2).txt') && s.nodes.has('/a/sub (2)/two.txt'));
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
    // Across (EXDEV): each copied whole, then removed; the name taken there becomes a free one.
    t = await ended(s.ops.transfer([{ path: '/a/t', tree: true }, { path: '/a/solo.txt', tree: false }], '/b', 'move'));
    assert.deepEqual([t.state, t.made, t.done, t.total], ['done', ['/b/t', '/b/solo (2).txt'], 6, 6]);
    assert.deepEqual(s.log.splice(0), ['mkdir /b/t', 'copy /a/t/one.txt /b/t/one.txt', 'mkdir /b/t/sub', 'mkdir /b/t/sub/empty', 'copy /a/t/sub/two.txt /b/t/sub/two.txt', 'remove /a/t', 'copy /a/solo.txt /b/solo (2).txt', 'remove /a/solo.txt']);
    assert.deepEqual(s.all(), ['/a/', '/b/', '/b/solo (2).txt s', '/b/solo.txt other', '/b/t/', '/b/t/one.txt 1', '/b/t/sub/', '/b/t/sub/empty/', '/b/t/sub/two.txt 2']);
  });

  it('does not put a directory into itself; what fails says why and leaves what was done; one stopped stops before the next file', async () => {
    const s = setup(TREE);
    let t = await ended(s.ops.transfer([{ path: '/a', tree: true }], '/a/sub', 'copy'));
    assert.deepEqual([t.state, t.code, s.log], ['failed', 'EINVAL', []]);
    t = await ended(s.ops.transfer([{ path: '/a', tree: true }], '/a', 'move'));
    assert.deepEqual([t.state, t.code], ['failed', 'EINVAL']);
    // Nor through a symbolic link that leads into it (the paths do not say so: where they really are does), copied or moved.
    const l = setup({ ...TREE, '/a/into': { link: 'sub' }, '/c': null, '/c/link': { link: '/a' }, '/c/deep': { link: 'link/sub/empty' } });
    for (const dest of ['/a/into', '/a/into/empty', '/c/link', '/c/link/sub', '/c/deep']) {
      for (const how of ['copy', 'move'] as const) {
        t = await ended(l.ops.transfer([{ path: '/a/solo.txt', tree: false }, { path: '/a', tree: true }], dest, how));
        assert.deepEqual([t.state, t.code, l.log], ['failed', 'EINVAL', []], `${how} into ${dest}`);
      }
    }
    // What is in a directory, moved to that directory by another path: nothing to do (no "solo (2).txt" of itself).
    t = await ended(l.ops.transfer([{ path: '/a/solo.txt', tree: false }, { path: '/a/sub', tree: true }], '/c/link', 'move'));
    assert.deepEqual([t.state, t.made, t.finished, l.log], ['done', [], 2, []]);
    // A link to a directory is a link: it goes where it likes, as one.
    t = await ended(l.ops.transfer([{ path: '/a/into', tree: false }], '/a/sub', 'copy'));
    assert.deepEqual([t.state, t.made, l.log.splice(0)], ['done', ['/a/sub/into'], ['copy /a/into /a/sub/into']]);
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
    assert.deepEqual(s.ops.tasks.map((x) => x.state), ['failed', 'failed', 'failed'], 'they stay until dismissed');
    s.ops.dismiss(t);
    assert.equal(s.ops.tasks.length, 2);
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

  it('in a directory of more than one listing gives, a name is taken when the box says so: a move, a copy, an upload and new things get free names, a rename is refused; nothing is written over', async () => {
    // Three entries a listing: z.txt, "z (2).txt" and zdir are beyond what one says of /d.
    const tree = {
      '/d': null, '/d/a': '1', '/d/b': '2', '/d/c': '3', '/d/z.txt': 'kept', '/d/z (2).txt': 'kept 2', '/d/zdir': null, '/d/zdir/in': 'in',
      '/d/src': null, '/d/src/z.txt': 'moved', '/d/src/zdir': null, '/d/src/zdir/own': 'own',
      '/e': null, '/e/z.txt': 'copied', '/e/zdir': null, '/e/zdir/sub': null, '/e/zdir/sub/deep': 'deep',
    };
    const s = setup(tree, 3);
    assert.deepEqual((await s.files.list('/d')).map((e) => e.name), ['a', 'b', 'c']);
    // Within one file system: renames, which replace nothing.
    let t = await ended(s.ops.transfer([{ path: '/d/src/z.txt', tree: false }, { path: '/d/src/zdir', tree: true }], '/d', 'move'));
    assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/d/z (3).txt', '/d/zdir (2)']]);
    // From another: copies, each made new; a directory's own files follow it to its free name. A move the same, then the removal.
    t = await ended(s.ops.transfer([{ path: '/e/z.txt', tree: false }, { path: '/e/zdir', tree: true }], '/d', 'copy'));
    assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/d/z (4).txt', '/d/zdir (3)']]);
    t = await ended(s.ops.transfer([{ path: '/e/z.txt', tree: false }], '/d', 'move'));
    assert.deepEqual([t.state, t.error, t.made, s.nodes.has('/e/z.txt')], ['done', undefined, ['/d/z (5).txt'], false]);
    // From outside the box, and new things.
    t = await ended(s.ops.upload([{ name: 'z.txt', file: async () => new Blob(['up']) }, { name: 'zdir', children: async () => [{ name: 'child', file: async () => new Blob(['c']) }] }], '/d'));
    assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/d/z (6).txt', '/d/zdir (4)']]);
    assert.deepEqual([await s.ops.mkdir('/d', 'zdir'), await s.ops.create('/d', 'z.txt')], ['/d/zdir (5)', '/d/z (7).txt']);
    // A rename onto a name that is taken: refused, both as they were.
    await assert.rejects(s.ops.rename('/d/a', 'z.txt'), /^Error: EEXIST/);
    await assert.rejects(s.ops.rename('/d/zdir', 'z.txt'), /^Error: EEXIST/);
    assert.deepEqual(s.all().filter((p) => p.startsWith('/d/') && p !== '/d/'), [
      '/d/a 1', '/d/b 2', '/d/c 3', '/d/src/', '/d/z (2).txt kept 2', '/d/z (3).txt moved', '/d/z (4).txt copied', '/d/z (5).txt copied', '/d/z (6).txt up', '/d/z (7).txt ', '/d/z.txt kept',
      '/d/zdir (2)/', '/d/zdir (2)/own own', '/d/zdir (3)/', '/d/zdir (3)/sub/', '/d/zdir (3)/sub/deep deep', '/d/zdir (4)/', '/d/zdir (4)/child c', '/d/zdir (5)/', '/d/zdir/', '/d/zdir/in in',
    ]);
    // A name whose every number is taken, as far as it tries: EEXIST, nothing made.
    const full = setup({ '/d': null, '/e': null, '/e/n': 'x', ...Object.fromEntries(['n', ...Array.from({ length: 120 }, (_, i) => `n (${i + 2})`)].map((n) => [`/d/${n}`, 'taken'])) }, 3);
    t = await ended(full.ops.transfer([{ path: '/e/n', tree: false }], '/d', 'copy'));
    assert.deepEqual([t.state, t.code, t.made, full.log], ['failed', 'EEXIST', [], []]);
  });

  it('copies and moves all of a directory of more than one listing gives; a move across file systems removes a source only once all of it is copied', async () => {
    // Three entries a listing: /a/big has eight, one of them a directory of four.
    const tree: Record<string, string | null> = { '/a': null, '/a/big': null, '/a/big/dir': null, '/a/first.txt': 'first', '/b': null };
    for (let i = 1; i <= 7; i++) tree[`/a/big/f${i}`] = `${i}`;
    for (let i = 1; i <= 4; i++) tree[`/a/big/dir/g${i}`] = `g${i}`;
    const s = setup(tree, 3);
    const all = (dir: string): string[] => s.all().filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length));
    const had = all('/a/big');
    let t = await ended(s.ops.transfer([{ path: '/a/big', tree: true }], '/b', 'copy'));
    assert.deepEqual([t.state, t.error, t.done, t.total], ['done', undefined, 13, 13]);
    assert.deepEqual(all('/b/big'), had);
    // Moved across: the same, and the source goes after its last file, not before.
    t = await ended(s.ops.transfer([{ path: '/a/first.txt', tree: false }, { path: '/a/big', tree: true }], '/b', 'move'));
    assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/b/first.txt', '/b/big (2)']]);
    assert.deepEqual(all('/b/big (2)'), had);
    assert.deepEqual(s.all().filter((p) => p.startsWith('/a/')), ['/a/']);
    const moved = s.log.slice(s.log.indexOf('copy /a/first.txt /b/first.txt'));
    assert.deepEqual([moved[1], moved.at(-1), moved.filter((l) => l.startsWith('remove')).length], ['remove /a/first.txt', 'remove /a/big', 2]);
    // A file that cannot be copied: the task fails there. The source before it is moved whole; its own is whole where it was, and so is the one after.
    const f = setup({ ...tree, '/a/last.txt': 'last' }, 3);
    const copy = f.files.copy;
    f.files.copy = async (from, to, offset, length) => {
      if (from === '/a/big/f6') throw failure('EIO', 'cannot be read');
      return copy(from, to, offset, length);
    };
    t = await ended(f.ops.transfer([{ path: '/a/first.txt', tree: false }, { path: '/a/big', tree: true }, { path: '/a/last.txt', tree: false }], '/b', 'move'));
    assert.deepEqual([t.state, t.code, t.made], ['failed', 'EIO', ['/b/first.txt', '/b/big']]);
    assert.deepEqual(f.all().filter((p) => p.startsWith('/a/')), ['/a/', ...had.map((p) => `/a/big${p}`), '/a/last.txt last'].sort());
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
    assert.deepEqual([clip.pasting, clip.has('/ro/a.txt'), s.ops.paste('/to')], [true, true, null], 'still cut while it goes, and not pasted twice');
    await t.over;
    assert.deepEqual([t.state, t.error, t.kind, t.finished, t.kept, t.made], ['done', undefined, 'move', 3, ['/ro/a.txt', '/ro/dir'], ['/to/a.txt', '/to/dir', '/to/x.txt']]);
    assert.deepEqual(s.log.filter((l) => l.startsWith('remove')), ['remove /w/x.txt'], 'only what can go goes');
    assert.deepEqual(s.all().filter((p) => p.startsWith('/ro/') || p.startsWith('/to/')), ['/ro/', '/ro/a.txt a', '/ro/dir/', '/ro/dir/in in', '/to/', '/to/a.txt a', '/to/dir/', '/to/dir/in in', '/to/x.txt x']);
    assert.deepEqual([clip.sources, clip.cut, clip.pasting], [[], false, false]);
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
    await t.over;
    assert.deepEqual([clip.sources, clip.cut, clip.pasting], [[{ path: '/to/a.txt', tree: false }], false, false]);
    // Within one file system that is read-only, a move is refused whole (the rename): nothing is copied.
    const ro = setup({ '/ro': null, '/ro/a.txt': 'a', '/ro/sub': null });
    ro.readOnly.add('ro');
    t = await ended(ro.ops.transfer([{ path: '/ro/a.txt', tree: false }], '/ro/sub', 'move'));
    assert.deepEqual([t.state, t.code, t.kept, ro.log], ['failed', 'EROFS', [], []]);
  });

  it('copies a large file a piece at a time: the task says how far it is; stopped or failed between two, what was made of it goes', async () => {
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
    // Stopped after the second piece: the copy so far is removed, the source is as it was.
    const stop = setup(tree, undefined, 10);
    stop.ops.on((x) => x.part > 0.5 && x.stop());
    t = await ended(stop.ops.transfer([{ path: '/a/big.bin', tree: false }], '/b', 'copy'));
    assert.deepEqual([t.state, stop.log], ['stopped', ['copy /a/big.bin /b/big.bin', 'piece /b/big.bin 10', 'remove /b/big.bin']]);
    assert.ok(stop.nodes.has('/a/big.bin') && !stop.nodes.has('/b/big.bin'));
    // A piece refused (the storage is full): the same. A name that is taken is not removed for it: the first piece makes the file, or nothing.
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

  it('uploads files and folders: each a new file, in pieces; a name taken becomes a free one, also when it is taken meanwhile; stopped in a file, what was written of it goes', async () => {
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
    // Stopped after the first piece of a large file: the file is removed again.
    const stop = setup({ '/d': null });
    stop.ops.on((x) => x.part > 0 && x.part < 1 && x.stop());
    t = await ended(stop.ops.upload([{ name: 'big.bin', file: async () => new Blob([big]) }], '/d'));
    assert.deepEqual([t.state, stop.all()], ['stopped', ['/d/']]);
    assert.deepEqual(stop.log, [`write /d/big.bin new ${CHUNK}`, 'remove /d/big.bin']);
  });

  it('downloads files one after another, as Blobs with their names; makes new folders and files by free names; renames never over a name', async () => {
    const s = setup({ '/d': null, '/d/a.txt': 'aaa', '/d/b.txt': 'b', '/d/New folder': null });
    const saved: string[] = [];
    const t = await ended(s.ops.download([{ path: '/d/a.txt', size: 3 }, { path: '/d/b.txt', size: 1 }], (blob, name) => saved.push(`${name} ${blob.size} ${blob.type}`)));
    assert.deepEqual([t.state, saved], ['done', ['a.txt 3 application/octet-stream', 'b.txt 1 application/octet-stream']]);
    assert.equal(await s.ops.mkdir('/d', 'New folder'), '/d/New folder (2)');
    assert.equal(await s.ops.create('/d', 'New.txt'), '/d/New.txt');
    assert.equal(await s.ops.create('/d', 'New.txt'), '/d/New (2).txt');
    assert.equal(await s.ops.rename('/d/a.txt', 'c.txt'), '/d/c.txt');
    assert.equal(await s.ops.rename('/d/c.txt', 'c.txt'), '/d/c.txt');
    await assert.rejects(s.ops.rename('/d/c.txt', 'b.txt'), /^Error: EEXIST/);
    await assert.rejects(s.ops.rename('/d/c.txt', ''), /^Error: EINVAL/);
    await assert.rejects(s.ops.rename('/d/c.txt', 'x/y'), /^Error: EINVAL/);
    assert.ok(s.nodes.has('/d/c.txt') && s.nodes.has('/d/b.txt'));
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
  // The file windows' script (dist/desktop.files.js) has none of the file layer: the desktop, which made it, hands it
  // over (FileWindowHost.shell). Bundled here as the build bundles it, and what went in read off the bundler's account.
  it('desktop.files.js is the window and its words, with a few small functions of the file layer: not the layer, its view, its engine or its tables', async () => {
    const { build } = await import('esbuild');
    const r = await build({ entryPoints: ['src/display/files/window.ts'], absWorkingDir: new URL('../..', import.meta.url).pathname, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, metafile: true, outfile: 'desktop.files.js', logLevel: 'silent' });
    const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs);
    assert.deepEqual(inputs.filter(([, v]) => v.bytesInOutput > 0).map(([file]) => file).sort(), ['client', 'open', 'window', 'words'].map((n) => `src/display/files/${n}.ts`).concat('src/display/home.ts'));
    // Of the modules it shares with the desktop's script, little: no table of types, none of the layer's own words.
    const bytes = Object.fromEntries(inputs.map(([file, v]) => [file.slice(file.lastIndexOf('/') + 1), v.bytesInOutput]));
    assert.ok(bytes['client.ts'] < 300 && bytes['open.ts'] < 2500 && bytes['home.ts'] < 300, JSON.stringify(bytes));
    const code = r.outputFiles[0].text;
    for (const word of ['wordprocessingml', fileWords('zh').newFileName, fileWords('en').deleteNote]) assert.ok(!code.includes(word), word);
  });
});

describe("the desktop's files: its words (files/words.ts)", () => {
  it('Chinese for a zh language, else English; each has every word the other has; the blanks are filled in', () => {
    const zh = fileWords('zh-CN');
    const en = fileWords('fr');
    assert.deepEqual([zh.explorer, en.explorer, fileWords('zh').explorer, fileWords('en-US').explorer], ['文件资源管理器', 'File Explorer', '文件资源管理器', 'File Explorer']);
    const keys = (o: object): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v).map((x) => `${k}.${x}`) : [k])).sort();
    assert.deepEqual(keys(zh), keys(en));
    for (const w of [zh, en]) for (const v of Object.values(w)) if (typeof v === 'string') assert.ok(v.length > 0);
    assert.equal(fill(en.moveTo, { dir: 'Desktop' }), 'Move to Desktop');
    assert.equal(fill(zh.progress, { n: 2, total: 10, name: 'a.txt' }), '2 / 10：a.txt');
    assert.equal(fill('{a} {b} {a}', { a: '$&', b: 0 }), '$& 0 $&');
    assert.equal(fill('{missing}', {}), '{missing}');
  });
});
