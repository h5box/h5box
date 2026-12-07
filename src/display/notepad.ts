// The desktop's notepad (dist/desktop.notepad.js, docs/desktop.md 记事本): a window the desktop draws itself, loaded
// with the first, on one text file of the box. The file is read whole (NOTEPAD_MAX at most) with what it was then (its
// stamp), edited in a textarea, and saved whole in its own encoding and line endings through the display's call
// `files` (save: in place, or nothing changed; only while the file is still as it was read, the kernel checking that in
// the step that changes it). The question when it is not, or when the window closes with changes not saved, is the
// file layer's; so are the words (words.ts).

import { codeOf, dirOf, isDir, nameOf, type Stamp } from './files/client.ts';
import { extOf, NOTEPAD_MAX } from './files/open.ts';
import type { FileShell } from './files/shell.ts';
import type { PageOwner } from '../kernel/page-files.ts';
import { fill, notepadWindowWords, notepadWords, type NotepadWindowWords } from './files/words.ts';
import type { DisplayCall } from './page.ts';
import type { PickAnswer, PickFilter, PickOptions } from './pick.ts';
import type { PageWord, ScreenWindow } from './screen.ts';

type Loaded = Awaited<ReturnType<FileShell['files']['load']>>;

/** The most bytes a save puts in the file (kernel/page-files.ts SAVE_MAX). */
export const SAVE_MAX = 8 << 20;

/** How a file's bytes are its text: an encoding it is saved in again, or one it is only shown in (editable false). */
export interface Decoded {
  text: string;
  encoding: 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030' | 'windows-1252';
  /** It starts with a byte order mark (saved with it again). */
  bom: boolean;
  editable: boolean;
  /** Why it is not: not UTF-8 (nor UTF-16 with its mark), so read as the language's older encoding; or it is no text. */
  why?: 'legacy' | 'notText';
}

/**
 * The text of a file's `bytes`: UTF-16 by its byte order mark, or UTF-8 (with its mark or without), editable; what has
 * a NUL is no text, and what is neither is read as the encoding texts in language `lang` mostly had before (GB18030,
 * Windows-1252): both only shown, as saving would not give the same bytes back.
 */
export function decode(bytes: Uint8Array, lang: string): Decoded {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null;
  if (utf16) {
    try {
      return { text: new TextDecoder(utf16, { fatal: true }).decode(bytes), encoding: utf16, bom: true, editable: true };
    } catch {
      return { text: new TextDecoder(utf16).decode(bytes), encoding: utf16, bom: true, editable: false, why: 'notText' };
    }
  }
  if (bytes.includes(0)) return { text: new TextDecoder().decode(bytes), encoding: 'utf-8', bom: false, editable: false, why: 'notText' };
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'utf-8', bom, editable: true };
  } catch {
    const encoding = /^zh\b/i.test(lang) ? 'gb18030' : 'windows-1252';
    return { text: new TextDecoder(encoding).decode(bytes), encoding, bom: false, editable: false, why: 'legacy' };
  }
}

/** A text's line endings: CRLF, LF and CR alone, how many of each. */
export function endingsOf(text: string): { crlf: number; lf: number; cr: number } {
  const n = { crlf: 0, lf: 0, cr: 0 };
  for (let i = text.indexOf('\r') < 0 ? text.indexOf('\n') : 0; i >= 0 && i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        n.crlf++;
        i++;
      } else n.cr++;
    } else if (c === 10) n.lf++;
  }
  return n;
}

/**
 * What a text is saved with: CRLF where it has more of those than of the others, else LF; `mixed` where it has more
 * than one kind, or a CR alone (the textarea makes every ending LF: the file changes there as it is saved, even
 * unchanged here); `onlyCr`: every ending a CR alone (the old endings).
 */
export function endingOf(n: { crlf: number; lf: number; cr: number }): { eol: '\r\n' | '\n'; mixed: boolean; onlyCr: boolean } {
  return { eol: n.crlf > n.lf + n.cr ? '\r\n' : '\n', mixed: n.cr > 0 || (n.crlf > 0 && n.lf > 0), onlyCr: n.cr > 0 && n.crlf + n.lf === 0 };
}

/** `text` (its lines ended by LF, as a textarea has them) as the bytes of a file: lines ended by `eol`, in `encoding`, with its mark where `bom`. */
export function encode(text: string, eol: '\r\n' | '\n', encoding: Decoded['encoding'], bom: boolean): Uint8Array {
  const t = eol === '\n' ? text : text.replace(/\n/g, '\r\n');
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const out = new Uint8Array(2 + 2 * t.length);
    const v = new DataView(out.buffer);
    const le = encoding === 'utf-16le';
    v.setUint16(0, 0xfeff, le);
    for (let i = 0; i < t.length; i++) v.setUint16(2 + 2 * i, t.charCodeAt(i), le);
    return out;
  }
  if (encoding !== 'utf-8') throw new Error(`${encoding} is not saved`);
  const body = new TextEncoder().encode(t);
  if (!bom) return body;
  const out = new Uint8Array(3 + body.byteLength);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

/** What a key in the text or the find box does with the find bar open (`open`): Enter and Shift+Enter only while what was found is still the selection (`onHit`), F3 and Shift+F3 always; nothing while an input method composes. */
export function findKey(ev: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing'>, open: boolean, onHit: boolean): 'next' | 'previous' | 'close' | null {
  if (!open || ev.isComposing || ev.ctrlKey || ev.altKey || ev.metaKey) return null;
  if (ev.key === 'Escape') return 'close';
  if (ev.key === 'F3' || (ev.key === 'Enter' && onHit)) return ev.shiftKey ? 'previous' : 'next';
  return null;
}

/** The names the chooser lists as text (docs/desktop.md 记事本: 打开…、另存为…; 32, a filter's most), the first what a name with no extension is saved with. */
const TEXT_PATTERNS = ['*.txt', '*.md', '*.log', '*.csv', '*.tsv', '*.json', '*.yaml', '*.yml', '*.toml', '*.ini', '*.conf', '*.cfg', '*.xml', '*.html', '*.css', '*.svg',
  '*.js', '*.mjs', '*.ts', '*.py', '*.rs', '*.go', '*.c', '*.h', '*.cpp', '*.java', '*.sh', '*.sql', '*.desktop', '*.diff', 'Makefile', 'README*'];
/** The chooser's filters: text files, all files. */
export const notepadFilters = (words: Pick<NotepadWindowWords, 'textFiles' | 'allFiles'>): PickFilter[] => [
  { name: words.textFiles, patterns: TEXT_PATTERNS, mimes: [] },
  { name: words.allFiles, patterns: ['*'], mimes: [] },
];

const ENCODING_NAMES: Record<Decoded['encoding'], string> = { 'utf-8': 'UTF-8', 'utf-16le': 'UTF-16 LE', 'utf-16be': 'UTF-16 BE', gb18030: 'GB18030', 'windows-1252': 'Windows-1252' };
const same = (a: Stamp, b: Stamp): boolean => a.type === b.type && a.size === b.size && a.dev === b.dev && a.ino === b.ino && a.changes === b.changes;

export const NOTEPAD_STYLE = `
.np { position: absolute; display: flex; flex-direction: column; overflow: hidden; background: var(--f-bg); color: var(--f-fg); font: 13px/1.3 var(--f-font); }
.np-bar, .np-find { flex: none; display: flex; gap: 6px; align-items: center; padding: 5px 8px; background: var(--f-pane); border-bottom: 1px solid var(--f-line); }
.np-bar .f-btn, .np-find .f-btn { min-width: 0; height: 26px; padding: 0 10px; }
.np-bar .f-btn[aria-pressed="true"] { background: var(--f-sel); }
.np .f-btn[disabled] { opacity: 0.4; pointer-events: none; }
.np-find[hidden] { display: none; }
.np-find input { flex: 0 1 240px; min-width: 60px; height: 26px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--f-line); background: var(--f-bg); color: inherit; font: inherit; outline: none; }
.np-find input:focus { border-color: var(--f-accent); }
.np-found { color: var(--f-dim); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.np-text { flex: 1 1 0; min-height: 0; margin: 0; padding: 6px 10px; border: 0; resize: none; outline: none; background: var(--f-bg); color: var(--f-fg); font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; tab-size: 4; white-space: pre-wrap; overflow-wrap: anywhere; scrollbar-width: thin; scrollbar-color: rgb(255 255 255 / 25%) transparent; }
.np.nowrap .np-text { white-space: pre; overflow-wrap: normal; overflow-x: auto; }
.np-status { flex: none; display: flex; gap: 16px; padding: 4px 10px; background: var(--f-pane); border-top: 1px solid var(--f-line); color: var(--f-dim); font-size: 12px; white-space: nowrap; overflow: hidden; }
.np-note { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--f-fg); }
.np-note.bad { color: #ff8b8e; }
.np.drop::after { content: ''; position: absolute; inset: 0; pointer-events: none; box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--f-accent) 85%, transparent); background: color-mix(in srgb, var(--f-accent) 10%, transparent); }
`;

/** What the desktop gives the notepad. */
export interface NotepadHost {
  /** The file layer: its files, its questions, its language, and the screen's ways with the desktop's own elements. */
  shell: FileShell;
  /** The element the screen made for the window (page.ts): its content goes in it. */
  box: HTMLElement;
  window: ScreenWindow;
  whole: boolean;
  /** Tells the display (FromPage notepad: its title, and its file once saved as another; close: it goes). */
  send(m: PageWord): void;
  /** The display's calls: its file chooser's (`pick`), to open and to save as. */
  call: DisplayCall;
  /** The windows (the desktop's last layout): another notepad on the file chosen is raised, not opened twice. */
  windows(): readonly ScreenWindow[];
  /** A press in it: it is raised and has the keyboard; another notepad (`id`) where that one has the file chosen. */
  activate(id?: number): void;
}

export interface Notepad {
  readonly el: HTMLElement;
  layout(w: ScreenWindow, whole: boolean): void;
  focus(): void;
  /** It was asked to close with changes not saved (ToPage closing): it asks its user, and goes as they say. */
  closing(): void;
  remove(): void;
}

export function createNotepad(h: NotepadHost): Notepad {
  const { shell } = h;
  const words = { ...notepadWords(shell.lang), ...notepadWindowWords(shell.lang) };
  let path = h.window.notepad!.path;
  let name = nameOf(path);
  const id = h.window.id;
  const doc = h.box.ownerDocument;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = ''): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    return e;
  };
  const button = (label: string, run: () => void, key = ''): HTMLButtonElement => {
    const b = el('button', 'f-btn', label);
    b.type = 'button';
    if (key) b.title = `${label} (${key})`;
    b.addEventListener('click', run);
    return b;
  };

  const root = el('div', 'np');
  const bar = el('div', 'np-bar');
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', words.notepad);
  const openButton = button(words.open, () => void openFile(), 'Ctrl+O');
  const saveButton = button(words.save, () => void save(), 'Ctrl+S');
  const saveAsButton = button(words.saveAs, () => void saveAs(), 'Ctrl+Shift+S');
  const wrapButton = button(words.wrap, () => wrap(root.classList.contains('nowrap')));
  wrapButton.setAttribute('aria-pressed', 'true');
  const findButton = button(words.find, () => openFind(), 'Ctrl+F');
  bar.append(openButton, saveButton, saveAsButton, wrapButton, findButton);
  const findBar = el('div', 'np-find');
  findBar.setAttribute('role', 'search');
  findBar.hidden = true;
  const findInput = el('input');
  findInput.type = 'text';
  findInput.spellcheck = false;
  findInput.placeholder = words.findText;
  findInput.setAttribute('aria-label', words.findText);
  const found = el('span', 'np-found');
  found.setAttribute('role', 'status');
  const stepButtons = [button(words.previous, () => find(-1), 'Shift+Enter, Shift+F3'), button(words.next, () => find(1), 'Enter, F3')];
  // Pressed, they leave the keyboard where it is: the found stays selected in the text, drawn.
  for (const b of stepButtons) b.addEventListener('mousedown', (ev) => ev.preventDefault());
  findBar.append(findInput, ...stepButtons, button(words.closeFind, () => closeFind(), 'Esc'), found);
  const ta = el('textarea', 'np-text');
  ta.spellcheck = false;
  ta.readOnly = true;
  ta.setAttribute('autocomplete', 'off');
  ta.setAttribute('autocapitalize', 'off');
  ta.setAttribute('aria-label', name);
  const note = el('span', 'np-note', words.loading);
  note.setAttribute('role', 'status');
  const where = el('span');
  const ending = el('span');
  const encoding = el('span');
  const status = el('div', 'np-status');
  status.append(note, where, ending, encoding);
  root.append(bar, findBar, ta, status);

  /** What the file was as last read or saved: its stamp, how its bytes are its text, its endings; the text then (as the textarea has it). */
  let stamp: Stamp | null = null;
  /** Its permission bits and owner as read: what it is made with again where it is gone. */
  let owner: PageOwner | undefined;
  let decoded: Decoded | null = null;
  let eol: '\r\n' | '\n' = '\n';
  let saved = '';
  let dirty = false;
  /** A save under way, a question asked: the file is not read again meanwhile, nor saved twice. */
  let saving = false;
  let asking = false;
  /** Asked whether to save as it closes: a save asked for before goes on meanwhile. */
  let closing = false;

  const say = (text: string, bad = false): void => {
    note.textContent = text;
    note.classList.toggle('bad', bad);
  };
  const why = (err: unknown): string => {
    const code = codeOf(err);
    return code === 'EOPNOTSUPP' ? words.whole : shell.why(code) || String((err as Error)?.message ?? err);
  };
  /** Its title (a dot first where it has changes not saved) and file, as the display is told. */
  const titled = (): void => h.send({ type: 'title', window: id, title: `${dirty ? '● ' : ''}${fill(words.title, { name })}`, path });
  /** Whether it has changes not saved: the title says so, and closing it asks first. */
  const changed = (): void => {
    const now = !ta.readOnly && ta.value !== saved;
    if (now === dirty) return;
    dirty = now;
    titled();
  };
  /** Line and column of the caret. */
  let placing = 0;
  const place = (): void => {
    if (placing) return;
    placing = requestAnimationFrame(() => {
      placing = 0;
      const at = ta.selectionStart;
      const text = ta.value;
      let line = 1;
      for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) line++;
      where.textContent = fill(words.position, { line, column: at - text.lastIndexOf('\n', at - 1) });
    });
  };
  /** The file as read (`got`): in the textarea, the caret kept where it can be. */
  const take = (got: Loaded): void => {
    const d = decode(got.data, shell.lang);
    const ends = endingOf(endingsOf(d.text));
    const [from, to] = [ta.selectionStart, ta.selectionEnd];
    stamp = got.stamp;
    owner = got.owner;
    decoded = d;
    eol = ends.eol;
    ta.value = d.text;
    saved = ta.value;
    ta.setSelectionRange(Math.min(from, saved.length), Math.min(to, saved.length));
    // A place that is read-only (not one that needs a grant first: that may come) is said at once, not at the save.
    ta.readOnly = !d.editable || got.readOnly;
    saveButton.disabled = ta.readOnly;
    // Saved as another file: what is shown, wherever it is (the place may be read-only); not what is only shown in another encoding.
    saveAsButton.disabled = !d.editable;
    const coded = ENCODING_NAMES[d.encoding];
    encoding.textContent = d.bom ? fill(words.bom, { encoding: coded }) : coded;
    const crlf = eol === '\r\n' ? 'CRLF' : 'LF';
    ending.textContent = ends.onlyCr ? words.oldCr : ends.mixed ? fill(words.mixed, { eol: crlf }) : crlf;
    changed();
    place();
    say(d.why ? words[d.why] : got.readOnly ? words.readOnlyPlace : '');
  };
  const read = async (): Promise<void> => take(await shell.files.load(path, NOTEPAD_MAX));

  /**
   * Saves it: whole, in place, only while the file is as it was read; else asks (overwrite, reload, cancel), or, where
   * it is gone (its folder still there), whether to make it again there. Whether it was saved.
   */
  const store = async (): Promise<boolean> => {
    if (saving || asking || ta.readOnly || !decoded) return false;
    const text = ta.value;
    const data = encode(text, eol, decoded.encoding, decoded.bom);
    if (data.byteLength > SAVE_MAX) {
      say(fill(words.failed, { why: fill(words.tooLarge, { n: SAVE_MAX >> 20 }) }), true);
      return false;
    }
    saving = true;
    say(words.saving);
    let expect = stamp! as Stamp | 'new' | 'any';
    try {
      for (;;) {
        try {
          stamp = await shell.files.save(path, data, expect, expect === 'new' ? owner : undefined);
          break;
        } catch (err) {
          const code = codeOf(err);
          // Made anew where it was: ENOENT is its folder, gone too (not a question of the file).
          let question: 'stale' | 'gone' | null = code === 'ESTALE' || (code === 'EEXIST' && expect === 'new') ? 'stale' : code === 'ENOENT' && expect !== 'new' ? 'gone' : null;
          // Gone with its folder: making it again there could not work, so it is not asked.
          if (question === 'gone' && !(await shell.files.stat(dirOf(path)).then(isDir, (e) => codeOf(e) !== 'ENOENT' && codeOf(e) !== 'ENOTDIR'))) question = null;
          if (!question) {
            say(fill(words.failed, { why: code === 'ENOENT' ? words.noFolder : why(err) }), true);
            // No file and no folder for it: saved as another (the chooser asks where).
            if (code !== 'ENOENT') return false;
            saving = false;
            return await saveAs();
          }
          asking = true;
          const answer = await (question === 'stale'
            ? shell.ask(fill(words.stale, { name }), words.staleDetail, [words.overwrite, words.reload])
            : shell.ask(fill(words.gone, { name }), words.goneDetail, [words.saveBack])).finally(() => (asking = false));
          if (answer < 0) {
            say(question === 'gone' ? fill(words.gone, { name }) : words.changed, true);
            return false;
          }
          if (question === 'stale' && answer === 1) {
            saving = false;
            await read().catch((e) => say(fill(words.unread, { name, why: why(e) }), true));
            return false;
          }
          expect = question === 'gone' ? 'new' : 'any';
        }
      }
      saved = text;
      changed();
      say(words.saved);
      return true;
    } finally {
      saving = false;
    }
  };
  /**
   * Saves it (store), or, with a save under way, once more right after it: those asked for meanwhile are one, made only
   * where that one was saved and there is something new to save. Whether it was saved.
   */
  let current: Promise<boolean> | null = null;
  let next: Promise<boolean> | null = null;
  const save = (): Promise<boolean> => {
    if (next) return next;
    if (current)
      return (next = current.then((ok) => {
        next = null;
        return ok && (ta.value === saved || save());
      }));
    return (current = store().finally(() => (current = null)));
  };

  // The file changed in the box (its directory's word, ToPage files): read again where nothing here is unsaved; else only said.
  const check = async (): Promise<void> => {
    if (saving || asking || !stamp) return;
    let got: Loaded;
    try {
      got = await shell.files.load(path, NOTEPAD_MAX);
    } catch (err) {
      say(codeOf(err) === 'ENOENT' ? fill(words.gone, { name }) : words.changed, true);
      return;
    }
    if (saving || asking || same(got.stamp, stamp)) return;
    if (dirty) return say(words.changed, true);
    take(got);
    say(words.reloaded);
  };
  let unwatch = shell.dirs.watch(dirOf(path), () => void check());
  /** On file `to` from now on: its name, the directory watched, the display told. */
  const moveTo = (to: string): void => {
    unwatch();
    path = to;
    name = nameOf(to);
    ta.setAttribute('aria-label', name);
    unwatch = shell.dirs.watch(dirOf(path), () => void check());
    titled();
  };
  /** The chooser over this window (the display's pick): the paths chosen, or null (cancelled, or it could not be shown: said). */
  const choose = async (kind: 'open' | 'save'): Promise<string | null> => {
    const filters = notepadFilters(words);
    const options: Partial<PickOptions> = { kind, filters, currentFilter: kind === 'save' && !TEXT_PATTERNS.includes(`*.${extOf(name)}`) ? 1 : 0, currentName: kind === 'save' ? name : '', currentFolder: dirOf(path), window: id, app: 'notepad' };
    try {
      const got = (await h.call('pick', options)) as PickAnswer;
      return 'paths' in got ? got.paths[0] : null;
    } catch (err) {
      // One over it already (asked again before it showed): the display's EBUSY, nothing to say.
      if ((err as { code?: string }).code !== 'EBUSY') say(why(err), true);
      return null;
    }
  };
  /** Another notepad on file `to`: raised (each file has one window), and true. */
  const elsewhere = (to: string): boolean => {
    const other = h.windows().find((x) => x.id !== id && x.notepad?.path === to);
    if (other) h.activate(other.id);
    return !!other;
  };
  /** Loads file `to` and opens it in this window (dropped on it, or chosen by Open…): non-text and oversized files stay out. */
  const openPath = async (to: string, askSave: boolean): Promise<void> => {
    if (asking || closing || saving) return;
    if (to === path) {
      if (askSave) h.activate();
      return;
    }
    if (elsewhere(to)) return;
    let got: Loaded;
    try {
      got = await shell.files.load(to, NOTEPAD_MAX);
    } catch (err) {
      say(codeOf(err) === 'EFBIG' ? fill(words.tooBig, { name: nameOf(to), n: NOTEPAD_MAX >> 20 }) : fill(words.unread, { name: nameOf(to), why: why(err) }), true);
      return;
    }
    const pk = shell.previewOf(nameOf(to));
    if (decode(got.data, shell.lang).why === 'notText' || (askSave && pk !== 'text' && (pk !== 'sniff' || shell.textOf(got.data, shell.lang, true) === null))) {
      say(fill(shell.words.notTextFile, { name: nameOf(to) }), true);
      return;
    }
    if (askSave && dirty) {
      asking = true;
      const answer = await shell.ask(fill(words.closing, { name }), words.closingDetail, [words.save, words.dontSave]).finally(() => (asking = false));
      if (answer < 0 || (answer === 0 && !(await save())) || !root.isConnected) return;
    }
    moveTo(to);
    ta.setSelectionRange(0, 0);
    take(got);
    ta.scrollTop = 0;
    if (askSave) h.activate();
  };
  /**
   * Opens another file in this window (docs/desktop.md 记事本 打开…): changes not saved asked about first, as when it
   * closes; one too large or no text said so, and this one kept. One open in another notepad: that one is raised.
   */
  const openFile = async (): Promise<void> => {
    if (asking || closing || saving) return;
    if (dirty) {
      asking = true;
      const answer = await shell.ask(fill(words.closing, { name }), words.closingDetail, [words.save, words.dontSave]).finally(() => (asking = false));
      if (answer < 0 || (answer === 0 && !(await save()))) return;
    }
    const to = await choose('open');
    if (to === null || to === path || elsewhere(to)) return;
    await openPath(to, false);
  };
  /**
   * Saves what is shown as another file the chooser names (asked there whether to replace one): this window is on that
   * file from then on (its title, its saves). Whether it was saved.
   */
  const saveAs = async (): Promise<boolean> => {
    if (asking || closing || !decoded?.editable) return false;
    const to = await choose('save');
    if (to === null) return false;
    if (to !== path && elsewhere(to)) {
      say(fill(words.elsewhere, { name: nameOf(to) }), true);
      return false;
    }
    const text = ta.value;
    const data = encode(text, eol, decoded.encoding, decoded.bom);
    if (data.byteLength > SAVE_MAX) {
      say(fill(words.failed, { why: fill(words.tooLarge, { n: SAVE_MAX >> 20 }) }), true);
      return false;
    }
    saving = true;
    say(words.saving);
    try {
      // The chooser asked whether to replace one that is there: so it is replaced; else made, replacing nothing made meanwhile.
      const there = await shell.files.stat(to).then(() => true, () => false);
      stamp = await shell.files.save(to, data, there ? 'any' : 'new');
    } catch (err) {
      say(fill(words.failed, { why: why(err) }), true);
      return false;
    } finally {
      saving = false;
    }
    moveTo(to);
    saved = text;
    ta.readOnly = false;
    saveButton.disabled = false;
    dirty = true;
    changed();
    say(words.saved);
    return true;
  };

  const wrap = (on: boolean): void => {
    root.classList.toggle('nowrap', !on);
    wrapButton.setAttribute('aria-pressed', String(on));
  };
  const openFind = (): void => {
    if (findBar.hidden) {
      findBar.hidden = false;
      // What is selected (on one line) is what is looked for.
      const picked = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (picked && !picked.includes('\n')) findInput.value = picked;
    }
    shell.focus(findInput);
    findInput.select();
  };
  const closeFind = (): void => {
    findBar.hidden = true;
    found.textContent = '';
    shell.focus(ta);
  };
  /** What the last find selected, while it may still be the selection. */
  let hitAt: [number, number] | null = null;
  const onHit = (): boolean => !!hitAt && ta.selectionStart === hitAt[0] && ta.selectionEnd === hitAt[1];
  /** The next (`dir` 1) or the one before (-1) of what the box asks for, from the selection on, round the end: selected and scrolled to. */
  const find = (dir: 1 | -1): void => {
    const q = findInput.value;
    if (!q) return;
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const text = ta.value;
    let hit: RegExpExecArray | null = null;
    if (dir > 0) {
      re.lastIndex = ta.selectionEnd;
      hit = re.exec(text);
      if (!hit) {
        re.lastIndex = 0;
        hit = re.exec(text);
      }
    } else {
      // The last before the selection; none: the last of all.
      const before = ta.selectionStart;
      let last: RegExpExecArray | null = null;
      for (let m = re.exec(text); m; m = re.exec(text)) {
        if (m.index < before) hit = m;
        last = m;
      }
      hit ??= last;
    }
    if (!hit) {
      found.textContent = fill(words.notFound, { text: q });
      return;
    }
    found.textContent = '';
    // Selected with the keyboard in the text, so it is drawn; scrolled to as the textarea does for its caret.
    hitAt = [hit.index, hit.index + hit[0].length];
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(...hitAt);
    ta.blur();
    shell.focus(ta);
    place();
  };

  /** A Tab types a tab; after Escape, it goes on to the next thing that takes the keyboard (as Shift+Tab always does). */
  let tabOut = false;
  const findKeys = (ev: KeyboardEvent, inBox: boolean): boolean => {
    const does = findKey(ev, !findBar.hidden, inBox || onHit());
    if (!does) return false;
    ev.preventDefault();
    ev.stopPropagation();
    if (does === 'close') closeFind();
    else find(does === 'next' ? 1 : -1);
    return true;
  };
  ta.addEventListener('keydown', (ev) => {
    if (findKeys(ev, false)) tabOut = false;
    else if (ev.key === 'Escape') tabOut = true;
    else if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !tabOut && !ta.readOnly) {
      ev.preventDefault();
      // As typed: the browser's undo has it.
      if (!doc.execCommand('insertText', false, '\t')) {
        ta.setRangeText('\t', ta.selectionStart, ta.selectionEnd, 'end');
        ta.dispatchEvent(new Event('input'));
      }
    } else if (ev.key !== 'Shift') tabOut = false;
  });
  ta.addEventListener('input', () => {
    hitAt = null;
    changed();
    place();
  });
  for (const type of ['keyup', 'pointerup', 'select', 'focus'] as const) ta.addEventListener(type, place);
  findInput.addEventListener('keydown', (ev) => void findKeys(ev, true));
  root.addEventListener('keydown', (ev) => {
    const key = ev.key.toLowerCase();
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || (key !== 's' && key !== 'f' && key !== 'o')) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (key === 's') void (ev.shiftKey ? saveAs() : save());
    else if (key === 'o') void openFile();
    else openFind();
  });
  // A press anywhere in it: the window's, raised with the keyboard; on nothing that takes it, the text has it.
  root.addEventListener(
    'pointerdown',
    (ev) => {
      h.activate();
      if (!(ev.target as Element).closest('button, input, textarea')) {
        ev.preventDefault();
        shell.focus(ta);
      }
    },
    true,
  );
  root.addEventListener('h5box-drop', (ev) => void openPath((ev as CustomEvent<string>).detail, true));
  shell.own(root);

  const layout = (w: ScreenWindow, whole: boolean): void => {
    Object.assign(root.style, { left: `${whole ? 0 : w.x}px`, top: `${whole ? 0 : w.y}px`, width: `${w.width}px`, height: `${w.height}px` });
    root.classList.toggle('focused', w.info.focused);
  };
  h.box.append(root);
  layout(h.window, h.whole);
  read().catch((err) => {
    saveButton.disabled = true;
    say(fill(words.unread, { name, why: why(err) }), true);
  });

  return {
    el: root,
    layout,
    focus: () => shell.focus(findBar.contains(shell.root.activeElement) ? findInput : ta),
    closing() {
      if (asking || closing) return;
      if (!dirty) return h.send({ type: 'close', window: id });
      closing = true;
      void shell
        .ask(fill(words.closing, { name }), words.closingDetail, [words.save, words.dontSave])
        .finally(() => (closing = false))
        .then(async (answer) => {
          if (answer === 1 || (answer === 0 && (await save()))) h.send({ type: 'close', window: id });
        });
    },
    remove() {
      unwatch();
      if (placing) cancelAnimationFrame(placing);
      root.remove();
    },
  };
}
