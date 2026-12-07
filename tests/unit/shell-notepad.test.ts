// The desktop's notepad (docs/desktop.md 记事本, src/display/notepad.ts): how a file's bytes are its text and back (the
// encodings it edits and those it only shows), its line endings, the words in both languages, and what its script
// (dist/desktop.notepad.js) holds.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileWords, fill, notepadWindowWords, opWords, notepadWords, windowWords } from '../../src/display/files/words.ts';
import { previewOf, textOf } from '../../src/display/files/open.ts';
import { decode, encode, endingOf, endingsOf, findKey } from '../../src/display/notepad.ts';

const bytes = (...parts: (number[] | string)[]): Uint8Array => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...new TextEncoder().encode(p)] : p)));
/** Through a textarea and back unchanged: every ending LF, saved with the ending it had. */
const again = (b: Uint8Array, lang = 'en'): Uint8Array => {
  const d = decode(b, lang);
  return encode(d.text.replace(/\r\n?/g, '\n'), endingOf(endingsOf(d.text)).eol, d.encoding, d.bom);
};

describe("the desktop's notepad (notepad.ts)", () => {
  it('UTF-8 (with its mark or without) and UTF-16 with its mark are edited, and saved back to the same bytes', () => {
    for (const b of [bytes('héllo\n世界\n'), bytes([0xef, 0xbb, 0xbf], 'a\r\nb\r\n'), bytes(''), bytes([0xff, 0xfe, 0x61, 0, 0x0d, 0, 0x0a, 0, 0x3d, 0xd8, 0x00, 0xde]), bytes([0xfe, 0xff, 0, 0x61, 0, 0x0a])]) {
      const d = decode(b, 'en');
      assert.equal(d.editable, true, JSON.stringify(d));
      assert.deepEqual(again(b), b);
    }
    assert.deepEqual([decode(bytes([0xef, 0xbb, 0xbf], 'x'), 'en').bom, decode(bytes('x'), 'en').bom], [true, false]);
    assert.equal(decode(bytes([0xff, 0xfe, 0x61, 0]), 'en').text, 'a');
  });

  it('what is not UTF-8 is read as the language\'s older encoding and only shown; what has a NUL, or is bad UTF-16, is no text', () => {
    const gbk = bytes([0xc4, 0xe3, 0xba, 0xc3]);
    assert.deepEqual([decode(gbk, 'zh-CN').text, decode(gbk, 'zh-CN').encoding, decode(gbk, 'zh-CN').editable, decode(gbk, 'zh-CN').why], ['你好', 'gb18030', false, 'legacy']);
    assert.deepEqual([decode(bytes([0xe9]), 'en').text, decode(bytes([0xe9]), 'en').encoding, decode(bytes([0xe9]), 'en').editable], ['é', 'windows-1252', false]);
    assert.deepEqual([decode(bytes('a', [0], 'b'), 'en').editable, decode(bytes('a', [0], 'b'), 'en').why], [false, 'notText']);
    // An odd byte, or half a surrogate pair.
    for (const b of [bytes([0xff, 0xfe, 0x61]), bytes([0xff, 0xfe, 0x3d, 0xd8, 0x61, 0])]) assert.deepEqual([decode(b, 'en').editable, decode(b, 'en').why], [false, 'notText']);
    assert.throws(() => encode('x', '\n', 'gb18030', false));
  });

  it('line endings: all CRLF saved CRLF, all LF saved LF; mixed (or a CR alone) said so, saved as the most of them', () => {
    assert.deepEqual(endingsOf('a\r\nb\nc\rd\r\n'), { crlf: 2, lf: 1, cr: 1 });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\r\n')), { eol: '\r\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\nb\n')), { eol: '\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('no ending')), { eol: '\n', mixed: false, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\r\nc\n')), { eol: '\r\n', mixed: true, onlyCr: false });
    assert.deepEqual(endingOf(endingsOf('a\r\nb\nc\n')), { eol: '\n', mixed: true, onlyCr: false });
    // CR alone, all of them: the old endings, said so (not "mixed"); saved as LF all the same.
    assert.deepEqual(endingOf(endingsOf('a\rb\r')), { eol: '\n', mixed: true, onlyCr: true });
    assert.deepEqual(endingOf(endingsOf('a\rb\n')), { eol: '\n', mixed: true, onlyCr: false });
    assert.deepEqual(encode('a\nb\n', '\r\n', 'utf-8', false), bytes('a\r\nb\r\n'));
  });

  it('has every word in both languages: each Chinese one in Chinese, not left in English', () => {
    for (const words of [notepadWords, notepadWindowWords]) {
      const [zh, en] = [words('zh-CN'), words('en')];
      assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
      for (const [key, v] of Object.entries(en)) {
        assert.ok(v.length > 0, key);
        assert.match(zh[key as keyof typeof zh], /[\u4e00-\u9fff]/, `zh ${key}`);
      }
    }
    assert.deepEqual([notepadWords('zh-TW').title, notepadWords('fr').title], ['{name} - 记事本', '{name} - Notepad']);
  });

  // Bundled as the build bundles it (scripts/build.mjs): the file layer is the desktop's, handed over.
  it("desktop.notepad.js is the window and its words, with small parts of the file layer: not the layer, its view, its engine; the window's words are not in desktop.js", async () => {
    const { build } = await import('esbuild');
    const at = new URL('../..', import.meta.url).pathname;
    const r = await build({ entryPoints: ['src/display/notepad.ts'], absWorkingDir: at, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, metafile: true, outfile: 'desktop.notepad.js', logLevel: 'silent' });
    const inputs = Object.entries(Object.values(r.metafile.outputs)[0].inputs).filter(([, v]) => v.bytesInOutput > 0);
    assert.deepEqual(inputs.map(([file]) => file).sort(), ['src/display/files/client.ts', 'src/display/files/open.ts', 'src/display/files/words.ts', 'src/display/notepad.ts']);
    for (const word of [fileWords('zh').newFileName, opWords('en').deleteNote, windowWords('en').hidden]) assert.ok(!r.outputFiles[0].text.includes(word), word);
    const desk = await build({ entryPoints: ['src/display/desktop.ts'], absWorkingDir: at, bundle: true, minify: true, format: 'esm', target: 'es2022', write: false, logLevel: 'silent' });
    for (const word of [notepadWindowWords('en').staleDetail, notepadWindowWords('en').closingDetail]) {
      assert.ok(r.outputFiles[0].text.includes(word), word);
      assert.ok(!desk.outputFiles[0].text.includes(word), word);
    }
  });
});

// The window itself, on a fake document and fake files whose saves finish only when the test lets them.
class El {
  className = '';
  textContent = '';
  hidden = false;
  disabled = false;
  readOnly = false;
  isConnected = true;
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  [k: string]: unknown;
  style = {};
  children: El[] = [];
  listeners = new Map<string, ((ev: unknown) => void)[]>();
  attrs = new Map<string, string>();
  classList = { toggle: () => {}, contains: () => false };
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  append(...c: El[]): void {
    this.children.push(...c);
  }
  addEventListener(type: string, f: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), f]);
  }
  dispatchEvent(ev: { type: string; [k: string]: unknown }): void {
    for (const f of this.listeners.get(ev.type) ?? []) f(ev);
  }
  setSelectionRange(a: number, b: number): void {
    [this.selectionStart, this.selectionEnd] = [a, b];
  }
  find(cls: string): El | undefined {
    return this.className.split(' ').includes(cls) ? this : this.children.map((c) => c.find(cls)).find(Boolean);
  }
  contains = (): boolean => false;
  remove(): void {}
  focus(): void {}
  select(): void {}
}
Object.assign(globalThis, { requestAnimationFrame: (f: () => void) => setImmediate(f), cancelAnimationFrame: () => {} });

type Gate = { path: string; data: string; expect: unknown; done: (err?: Error) => void };
const stampOf = (n: number) => ({ type: 'file', size: n, dev: 1, ino: 2, changes: n });
/** A notepad on '/d/f.txt' (holding `text`): its saves wait in `saves` until done; `stat` and `ask` as given. */
async function notepadOn(text: string, how: { stat?: (path: string) => Promise<unknown>; ask?: () => Promise<number>; pick?: unknown; load?: (path: string) => string | Error; windows?: unknown[] } = {}) {
  const { createNotepad } = await import('../../src/display/notepad.ts');
  const saves: Gate[] = [];
  const asked: string[] = [];
  const sent: { type: string; title?: string; path?: string }[] = [];
  const activated: (number | undefined)[] = [];
  let n = 0;
  const box = new El();
  box.ownerDocument = { createElement: () => new El() };
  const files = {
    load: async (path: string) => {
      const r = how.load?.(path) ?? text;
      if (r instanceof Error) throw r;
      return { data: new TextEncoder().encode(r), stamp: stampOf(0), owner: { mode: 0o644, uid: 0, gid: 0 }, readOnly: false };
    },
    save: (path: string, data: Uint8Array, expect: unknown) =>
      new Promise((resolve, reject) => saves.push({ path, data: new TextDecoder().decode(data), expect, done: (err) => (err ? reject(err) : resolve(stampOf(++n))) })),
    stat: async (...args: unknown[]) => {
      stats.push(String(args[0]));
      return (how.stat ?? (async () => ({ type: 'directory' })))(String(args[0]));
    },
  };
  const stats: string[] = [];
  const shell = {
    lang: 'en',
    words: fileWords('en'),
    files,
    root: { activeElement: null },
    dirs: { watch: () => () => {} },
    previewOf,
    textOf,
    why: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    own: () => {},
    focus: () => {},
    ask: (q: string) => {
      asked.push(q);
      return (how.ask ?? (async () => -1))();
    },
  };
  const win = { id: 7, x: 0, y: 0, width: 1, height: 1, notepad: { path: '/d/f.txt' }, info: { focused: true } };
  const picks: Record<string, unknown>[] = [];
  const call = async (op: string, o: Record<string, unknown>) => (op === 'pick' ? (picks.push(o), typeof how.pick === 'function' ? how.pick() : (how.pick ?? { cancel: true })) : undefined);
  const pad = createNotepad({ shell, box, window: win, whole: false, send: (m: { type: string }) => sent.push(m), call, windows: () => how.windows ?? [], activate: (id?: number) => activated.push(id) } as never);
  const root = pad.el as unknown as El;
  const ta = root.find('np-text')!;
  const note = root.find('np-note')!;
  await until(() => ta.value === text);
  return {
    pad,
    saves,
    asked,
    sent,
    activated,
    stats,
    picks,
    text: () => ta.value,
    note: () => note.textContent,
    title: () => sent.filter((m) => m.type === 'title').at(-1)?.title ?? 'f.txt - Notepad',
    type: (to: string) => {
      ta.value = to;
      ta.dispatchEvent({ type: 'input' });
    },
    ctrlS: (shiftKey = false) => root.dispatchEvent({ type: 'keydown', key: shiftKey ? 'S' : 's', ctrlKey: true, shiftKey, preventDefault() {}, stopPropagation() {} }),
    ctrlO: () => root.dispatchEvent({ type: 'keydown', key: 'o', ctrlKey: true, preventDefault() {}, stopPropagation() {} }),
    drop: (path: string) => root.dispatchEvent({ type: 'h5box-drop', detail: path }),
  };
}
/** Turns of the event loop until `test` holds (at most 1000). */
async function until(test: () => unknown): Promise<void> {
  for (let i = 0; i < 1000; i++, await new Promise((r) => setImmediate(r))) if (test()) return;
  throw new Error(`not so: ${test}`);
}
const turns = async (k = 20): Promise<void> => {
  for (let i = 0; i < k; i++) await new Promise((r) => setImmediate(r));
};
const pw = notepadWindowWords('en');

describe("the desktop's notepad: its saves (notepad.ts, on fake files)", () => {
  it('a save asked for while one is under way is made right after it, once for all of them: the file ends with the latest text, the mark gone', async () => {
    const np = await notepadOn('one\n');
    np.type('one\nA');
    np.ctrlS();
    await until(() => np.saves.length === 1);
    for (const t of ['one\nAB', 'one\nABC']) {
      np.type(t);
      np.ctrlS();
    }
    await turns();
    assert.equal(np.saves.length, 1, 'one at a time');
    np.saves[0].done();
    await until(() => np.saves.length === 2);
    assert.equal(np.saves[1].data, 'one\nABC');
    np.saves[1].done();
    await until(() => np.note() === pw.saved);
    await turns();
    assert.deepEqual([np.saves.length, np.title()], [2, 'f.txt - Notepad']);
  });

  it('the one under way failing: the one asked for meanwhile is not tried (left to the user), the failure said', async () => {
    const np = await notepadOn('one\n');
    np.type('one\nA');
    np.ctrlS();
    await until(() => np.saves.length === 1);
    np.type('one\nAB');
    np.ctrlS();
    np.saves[0].done(new Error('EIO: no'));
    await until(() => np.note().startsWith('Could not save'));
    await turns();
    assert.deepEqual([np.saves.length, np.title()], [1, '● f.txt - Notepad']);
  });

  it('closing, Save answered while a save is under way: saved again after it, then closed; that failing: said, the window kept', async () => {
    for (const fail of [false, true]) {
      const np = await notepadOn('one\n', { ask: async () => 0 });
      np.type('one\nA');
      np.ctrlS();
      await until(() => np.saves.length === 1);
      np.type('one\nAB');
      np.pad.closing();
      await until(() => np.asked.length === 1);
      await turns();
      np.saves[0].done();
      await until(() => np.saves.length === 2);
      assert.equal(np.saves[1].data, 'one\nAB');
      np.saves[1].done(fail ? new Error('EIO: no') : undefined);
      if (fail) {
        await until(() => np.note().startsWith('Could not save'));
        await turns();
        assert.ok(!np.sent.some((m) => m.type === 'close'), 'kept');
      } else await until(() => np.sent.some((m) => m.type === 'close'));
    }
  });

  it('a save asked for before closing goes on while the closing question waits', async () => {
    let answer = (_n: number) => {};
    const np = await notepadOn('one\n', { ask: () => new Promise((r) => (answer = r)) });
    np.type('one\nA');
    np.ctrlS();
    await until(() => np.saves.length === 1);
    np.type('one\nAB');
    np.ctrlS();
    np.pad.closing();
    await until(() => np.asked.length === 1);
    np.saves[0].done();
    await until(() => np.saves.length === 2);
    np.saves[1].done();
    await until(() => np.title() === 'f.txt - Notepad');
    answer(-1);
    await turns();
    assert.deepEqual([np.saves.length, np.sent.some((m) => m.type === 'close')], [2, false]);
  });

  it('gone with its folder: said at once, not asked first; gone with its folder there: asked; a save that works looks at no folder', async () => {
    const gone = await notepadOn('one\n', { stat: async () => Promise.reject(new Error('ENOENT: no such file or directory')) });
    gone.type('one\nG');
    gone.ctrlS();
    await until(() => gone.saves.length === 1);
    gone.saves[0].done(new Error('ENOENT: gone'));
    await until(() => gone.note().startsWith('Could not save'));
    assert.deepEqual([gone.note(), gone.asked, gone.stats], [fill(pw.failed, { why: pw.noFolder }), [], ['/d']]);
    // No file and no folder for it: saved as another, the chooser over this window asking where (here: cancelled).
    await until(() => gone.picks.length === 1);
    assert.deepEqual([gone.picks[0].kind, gone.picks[0].window, gone.picks[0].currentName, gone.picks[0].currentFolder, gone.saves.length], ['save', 7, 'f.txt', '/d', 1]);
    const there = await notepadOn('one\n');
    there.type('one\nG');
    there.ctrlS();
    await until(() => there.saves.length === 1);
    there.saves[0].done(new Error('ENOENT: gone'));
    await until(() => there.asked.length === 1);
    assert.equal(there.asked[0], fill(pw.gone, { name: 'f.txt' }));
    const fine = await notepadOn('one\n');
    fine.type('one\nG');
    fine.ctrlS();
    await until(() => fine.saves.length === 1);
    fine.saves[0].done();
    await until(() => fine.note() === pw.saved);
    assert.deepEqual(fine.stats, []);
  });

  it('Save As…: the chooser over this window; made where nothing is (replaced where the chooser asked), this window on that file from then on: its title, its path, its saves', async () => {
    const np = await notepadOn('one\n', { pick: { paths: ['/e/g.txt'], filter: 0 }, stat: (p) => (p === '/e/g.txt' ? Promise.reject(new Error('ENOENT: no')) : Promise.resolve({ type: 'directory' })) });
    np.type('one\nA');
    np.ctrlS(true);
    await until(() => np.saves.length === 1);
    assert.deepEqual([np.picks[0].kind, np.picks[0].window, np.picks[0].currentName, np.picks[0].currentFolder, np.picks[0].app, np.picks[0].currentFilter], ['save', 7, 'f.txt', '/d', 'notepad', 0]);
    assert.deepEqual([np.saves[0].path, np.saves[0].data, np.saves[0].expect], ['/e/g.txt', 'one\nA', 'new']);
    np.saves[0].done();
    await until(() => np.note() === pw.saved);
    const last = np.sent.filter((m) => m.type === 'title').at(-1)!;
    assert.deepEqual([last.title, last.path], ['g.txt - Notepad', '/e/g.txt']);
    // Saved again: to the new file, as it was saved (its stamp).
    np.type('one\nAB');
    np.ctrlS();
    await until(() => np.saves.length === 2);
    assert.deepEqual([np.saves[1].path, (np.saves[1].expect as { size: number }).size], ['/e/g.txt', 1]);
  });

  it('Open…: changes asked about first (cancel: nothing chosen); the file chosen read into this window; one that is no text said, this one kept', async () => {
    const np = await notepadOn('one\n', { pick: { paths: ['/e/h.txt'] }, ask: async () => -1, load: (p) => (p === '/e/h.txt' ? 'h\n' : p === '/e/n.txt' ? 'a\0b' : 'one\n') });
    np.type('one\nX');
    np.ctrlO();
    await until(() => np.asked.length === 1);
    await turns();
    assert.equal(np.picks.length, 0, 'cancelled at the question: nothing chosen');
    np.type('one\n');
    np.ctrlO();
    await until(() => np.text() === 'h\n');
    assert.deepEqual([np.picks[0].kind, np.picks[0].window, np.picks[0].currentFolder], ['open', 7, '/d']);
    assert.equal(np.sent.filter((m) => m.type === 'title').at(-1)!.path, '/e/h.txt');
    const other = await notepadOn('one\n', { pick: { paths: ['/e/n.txt'] }, load: (p) => (p === '/e/n.txt' ? 'a\0b' : 'one\n') });
    other.ctrlO();
    await until(() => other.note() !== '' && other.note() !== pw.loading);
    assert.deepEqual([other.note(), other.text()], ['“n.txt” is not a text file: it was not opened.', 'one\n']);
  });

  // The keyboard is told through the desktop's one way (desktop.ts claim(), its seq and its account of the last word):
  // the notepad asks it to raise the other one; it sends nothing of the keyboard itself (docs/desktop.md 键盘归谁).
  it('Open… of a file another notepad has: that one raised by the desktop (activate), this one kept, nothing of the keyboard sent', async () => {
    const np = await notepadOn('one\n', { pick: { paths: ['/e/h.txt'] }, windows: [{ id: 9, notepad: { path: '/e/h.txt' } }] });
    np.ctrlO();
    await until(() => np.activated.length === 1);
    await turns();
    assert.deepEqual(np.activated, [9]);
    assert.deepEqual([np.text(), np.sent.filter((m) => m.type !== 'title')], ['one\n', []]);
  });

  it("the display is told of the keyboard in one place: the page's DesktopHost.keyboard() (none of the desktop's scripts makes that message)", async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const dir = new URL('../../src/display/', import.meta.url);
    const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith('.ts'));
    const makers = [];
    for (const f of files) if (/type: 'keyboard',/.test(await readFile(new URL(f, dir), 'utf8'))) makers.push(f);
    // display.ts: the same word taken from the calls' way (Display.keyboardWord(), page.ts ordered), not another maker.
    assert.deepEqual(makers.sort(), ['display.ts', 'page.ts']);
  });

  it("Open… again while the last chooser's answer is still on its way (the chooser gone, this window with the keyboard): asked again, not lost; one over it already (EBUSY) said by nothing", async () => {
    const answers: ((a: unknown) => void)[] = [];
    let busy = false;
    const np = await notepadOn('one\n', {
      pick: () => (busy ? Promise.reject(Object.assign(new Error('pick: window 7 has a modal window over it already'), { code: 'EBUSY' })) : new Promise((resolve) => answers.push(resolve))),
    });
    np.ctrlO();
    await until(() => np.picks.length === 1);
    np.ctrlO();
    await until(() => np.picks.length === 2);
    answers[0]({ cancel: true });
    busy = true;
    np.ctrlO();
    await until(() => np.picks.length === 3);
    await turns();
    assert.equal(np.note(), '');
    answers[1]({ cancel: true });
  });

  it("the chooser's filters are options the display takes (each part within its limits)", async () => {
    const { notepadFilters } = await import('../../src/display/notepad.ts');
    const { checkPick } = await import('../../src/display/pick.ts');
    for (const lang of ['en', 'zh']) assert.equal(checkPick({ kind: 'open', filters: notepadFilters(notepadWindowWords(lang)) }).filters.length, 2);
  });
});

describe('notepad: a key and the find bar', () => {
  const k = (key: string, more: Partial<Parameters<typeof findKey>[0]> = {}) => ({ key, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, ...more });
  it('Enter finds on only while what was found is still selected; Shift+Enter goes back', () => {
    assert.equal(findKey(k('Enter'), true, true), 'next');
    assert.equal(findKey(k('Enter', { shiftKey: true }), true, true), 'previous');
    assert.equal(findKey(k('Enter'), true, false), null);
    assert.equal(findKey(k('Enter', { ctrlKey: true }), true, true), null);
  });
  it('F3 and Shift+F3 whenever the bar is open; Escape closes it', () => {
    assert.equal(findKey(k('F3'), true, false), 'next');
    assert.equal(findKey(k('F3', { shiftKey: true }), true, false), 'previous');
    assert.equal(findKey(k('Escape'), true, false), 'close');
  });
  it('nothing with the bar closed, or while an input method composes', () => {
    for (const key of ['Enter', 'F3', 'Escape']) assert.equal(findKey(k(key), false, true), null);
    assert.equal(findKey(k('Enter', { isComposing: true }), true, true), null);
    assert.equal(findKey(k('a'), true, true), null);
  });

  it('h5box-drop: dirty window asks (cancel keeps, dontSave replaces, save succeeds then opens, save fails keeps); same file, elsewhere, EFBIG (>1 MiB) and non-text handled before asking', async () => {
    // 1. Dirty + Cancel (-1): original text and path kept, no save.
    const c = await notepadOn('orig\n', { ask: async () => -1, load: (p) => (p === '/e/new.txt' ? 'new\n' : 'orig\n') });
    c.type('orig\nDIRTY');
    c.drop('/e/new.txt');
    await until(() => c.asked.length === 1);
    await turns();
    assert.deepEqual([c.text(), c.saves.length, c.title()], ['orig\nDIRTY', 0, '● f.txt - Notepad']);

    // 2. Dirty + Don't save (1): replaced with dropped file, activated.
    const ds = await notepadOn('orig\n', { ask: async () => 1, load: (p) => (p === '/e/new.txt' ? 'dropped\n' : 'orig\n') });
    ds.type('orig\nDIRTY');
    ds.drop('/e/new.txt');
    await until(() => ds.text() === 'dropped\n');
    assert.deepEqual([ds.saves.length, ds.title(), ds.activated], [0, 'new.txt - Notepad', [undefined]]);

    // 3. Dirty + Save (0) succeeds: saves original first, then opens dropped file.
    const sv = await notepadOn('orig\n', { ask: async () => 0, load: (p) => (p === '/e/new.txt' ? 'after-save\n' : 'orig\n') });
    sv.type('orig\nSAVED');
    sv.drop('/e/new.txt');
    await until(() => sv.saves.length === 1);
    assert.deepEqual([sv.saves[0].path, sv.saves[0].data], ['/d/f.txt', 'orig\nSAVED']);
    sv.saves[0].done();
    await until(() => sv.text() === 'after-save\n');
    assert.deepEqual([sv.title(), sv.activated], ['new.txt - Notepad', [undefined]]);

    // 4. Dirty + Save (0) fails: error shown, original dirty content and path kept.
    const sf = await notepadOn('orig\n', { ask: async () => 0, load: (p) => (p === '/e/new.txt' ? 'never\n' : 'orig\n') });
    sf.type('orig\nFAIL');
    sf.drop('/e/new.txt');
    await until(() => sf.saves.length === 1);
    sf.saves[0].done(Object.assign(new Error('EIO: disk full'), { code: 'EIO' }));
    await until(() => sf.note() === fill(pw.failed, { why: 'EIO' }));
    await turns();
    assert.deepEqual([sf.text(), sf.title()], ['orig\nFAIL', '● f.txt - Notepad']);

    // 5. File already open in another notepad (id 9): raises that window without asking.
    const ew = await notepadOn('orig\n', { windows: [{ id: 9, notepad: { path: '/e/other.txt' } }], ask: async () => 1 });
    ew.type('orig\nDIRTY');
    ew.drop('/e/other.txt');
    await until(() => ew.activated.length === 1);
    await turns();
    assert.deepEqual([ew.activated, ew.asked.length, ew.text()], [[9], 0, 'orig\nDIRTY']);

    // 6. Dropping the same file: activates self without asking or reloading dirty text.
    const same = await notepadOn('orig\n', { ask: async () => 1 });
    same.type('orig\nDIRTY');
    same.drop('/d/f.txt');
    await until(() => same.activated.length === 1);
    await turns();
    assert.deepEqual([same.activated, same.asked.length, same.text()], [[undefined], 0, 'orig\nDIRTY']);

    // 7. File > 1 MiB (EFBIG): rejected with tooBig message without asking.
    const big = await notepadOn('orig\n', {
      ask: async () => 1,
      load: (p) => (p === '/e/huge.txt' ? Object.assign(new Error('EFBIG: too large'), { code: 'EFBIG' }) : 'orig\n'),
    });
    big.type('orig\nDIRTY');
    big.drop('/e/huge.txt');
    await until(() => big.note().includes('huge.txt'));
    await turns();
    assert.deepEqual([big.asked.length, big.text()], [0, 'orig\nDIRTY']);

    // 8. Non-text extension (.png) or NUL bytes: rejected without asking.
    const bin = await notepadOn('orig\n', { ask: async () => 1, load: (p) => (p === '/e/pic.png' ? 'plain' : p === '/e/nul.txt' ? 'a\0b' : 'orig\n') });
    bin.type('orig\nDIRTY');
    bin.drop('/e/pic.png');
    await until(() => bin.note().includes('pic.png'));
    bin.drop('/e/nul.txt');
    await until(() => bin.note().includes('nul.txt'));
    await turns();
    assert.deepEqual([bin.asked.length, bin.text()], [0, 'orig\nDIRTY']);
  });
});
