// The Recycle Bin of the desktop's files (docs/desktop.md 回收站): the home directory's trash of the freedesktop.org
// Trash specification 1.0, so that the box's own tools that follow it know it. What is deleted goes into `files` by a
// rename that replaces nothing (only what is on the trash's file system goes there: nothing is copied, no room is
// taken); where it was and when goes into `info/<name>.trashinfo`, written first, so that a put cut short leaves no more
// than an info file of nothing (cleared as the trash is read: what is in `files` without one is shown, its origin not
// known). Restored, a thing goes back by a rename that replaces nothing (a name taken there becomes "name (2)"), and its
// info file goes after it. What is not on the trash's file system is removed for good, asked first, and said why.

import { BIN, TRASH } from '../home.ts';
import { codeOf, dirOf, isDir, join, nameOf, within, type FileEntry, type Files } from './client.ts';
import type { Dirs, Item, SystemIcon, Trashed } from './model.ts';
import { freeName } from './open.ts';
import type { Ops, Source, Task } from './ops.ts';
import type { MenuItem } from './shell.ts';
import { fill, type FileWords } from './words.ts';
import { TRASH_EMPTY, TRASH_FULL } from './icons.ts';

/** Where each thing in the trash (BIN) says where it was. */
const INFO = `${TRASH}/info`;
const SUFFIX = '.trashinfo';
/** How many names are tried for one thing (as Ops.fresh). */
const TRIES = 100;
/** The most bytes of a name in the trash: its info file's name (with SUFFIX) is one name too (NAME_MAX 255). */
const NAME_BYTES = 240;

const enc = new TextEncoder();
const two = (n: number): string => String(n).padStart(2, '0');

/** An info file: where `path` was (each name percent-encoded, as a URL's), and `when` it went, in local time. */
export function infoText(path: string, when: Date): string {
  const at = `${when.getFullYear()}-${two(when.getMonth() + 1)}-${two(when.getDate())}T${two(when.getHours())}:${two(when.getMinutes())}:${two(when.getSeconds())}`;
  return `[Trash Info]\nPath=${path.split('/').map(encodeURIComponent).join('/')}\nDeletionDate=${at}\n`;
}

/** What an info file says: where it was (an absolute path, else not known) and when it went (local time). */
export function parseInfo(text: string): Trashed {
  const out: Trashed = { origin: null, date: null };
  let group = false;
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (l.startsWith('[')) group = l === '[Trash Info]';
    else if (group && l.startsWith('Path=') && out.origin === null) {
      try {
        const p = decodeURIComponent(l.slice(5));
        if (p.startsWith('/') && !p.includes('\0')) out.origin = p;
      } catch {}
    } else if (group && l.startsWith('DeletionDate=') && out.date === null) {
      const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(l.slice(13));
      if (m) out.date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    }
  }
  return out;
}

/** `name`, cut to so many bytes that its info file's name is one (by whole characters; the extension kept where it can be). */
export function binName(name: string): string {
  if (enc.encode(name).byteLength <= NAME_BYTES) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
  const chars = Array.from(name.slice(0, name.length - ext.length));
  while (enc.encode(chars.join('') + ext).byteLength > NAME_BYTES) chars.pop();
  return chars.join('') + ext;
}

/** What the trash is given by the file layer. */
export interface TrashHost {
  files: Files;
  ops: Ops;
  dirs: Dirs;
  words: FileWords;
  /** Asks before something goes for good (shell.confirm). */
  confirm(text: string, detail: string, yes: string): Promise<boolean>;
  say(text: string): void;
  /** Opens a file window on the trash. */
  open(): void;
  /** The trash's icon changed (empty, or not). */
  changed(): void;
}

/** One thing to remove: its path, whether it is a directory itself, its file system; in the trash, as it is there. */
type Doomed = Pick<Item, 'path' | 'name' | 'entry' | 'trashed'>;

export class Trash {
  private readonly h: TrashHost;
  /** The names of things in the trash whose info is written and that are not in yet: their info is no info of nothing. */
  private readonly putting = new Set<string>();
  /** What each info file said, by its name: read again where its size or its time changed. */
  private readonly read = new Map<string, { key: string; said: Trashed }>();
  private full = false;
  private offWatch: (() => void) | null = null;
  /** The desktop's icon of the trash (and the one at the side of a file window). */
  readonly icon: SystemIcon;

  constructor(h: TrashHost) {
    this.h = h;
    const w = h.words.trash;
    this.icon = {
      id: 'trash',
      name: w.name,
      path: BIN,
      drop: true,
      icon: TRASH_EMPTY,
      open: () => h.open(),
      menu: (): MenuItem[] => [{ label: h.words.open, strong: true, run: () => h.open() }, null, { label: w.empty, disabled: !this.full, run: () => void this.empty() }],
    };
  }

  /** Watches the trash from now on, for its icon (once the desktop's files may be asked for); its end. */
  start(): void {
    this.offWatch ??= this.h.dirs.watch(BIN, (l) => {
      const full = l.state === 'ready' && l.entries.length > 0;
      if (full === this.full) return;
      this.full = full;
      this.icon.icon = full ? TRASH_FULL : TRASH_EMPTY;
      this.h.changed();
    });
  }

  stop(): void {
    this.offWatch?.();
    this.offWatch = null;
  }

  /**
   * The file system a thing has to be on to go into the trash: the trash's; where it is not there yet, that of the
   * nearest directory above it that is (where it would be made). Null: none can be said.
   */
  private async dev(): Promise<number | null> {
    for (let p = BIN; ; p = dirOf(p)) {
      try {
        return (await this.h.files.stat(p)).dev;
      } catch (err) {
        if (p === '/' || (codeOf(err) !== 'ENOENT' && codeOf(err) !== 'ENOTDIR')) return null;
      }
    }
  }

  /** Makes the trash where it is not there yet: the user's alone (0700). */
  private async make(): Promise<void> {
    for (const d of [TRASH, BIN, INFO]) {
      try {
        await this.h.files.mkdir(d, { parents: d === TRASH, mode: 0o700 });
      } catch (err) {
        if (codeOf(err) !== 'EEXIST') throw err;
      }
    }
  }

  /** The names in directory `dir` (those of info files without their suffix): which to try first, no more. */
  private async names(dir: string, strip = ''): Promise<string[]> {
    const out: string[] = [];
    for (let after: string | undefined; ; ) {
      const page = await this.h.files.list(dir, after).catch(() => []);
      for (const e of page) if (e.name.endsWith(strip)) out.push(e.name.slice(0, e.name.length - strip.length));
      if (page.length < this.h.files.page) return out;
      after = page[page.length - 1].name;
    }
  }

  /**
   * Deletes `items`: those on the trash's file system go into it, at once; the rest are removed for good once the user
   * says so, the question saying why they do not go into the trash (another file system, the trash itself or what holds
   * it, a trash that cannot be made). `forGood` (Shift): all of them for good, asked first; so are those in the trash.
   */
  async remove(items: Doomed[], forGood = false): Promise<void> {
    const w = this.h.words;
    const from = items.filter((i) => i.entry);
    if (!from.length) return;
    let bin: Doomed[] = [];
    const rest: Doomed[] = [];
    let why = '';
    if (forGood) rest.push(...from);
    else {
      const dev = await this.dev();
      for (const i of from) {
        const said = i.trashed || within(i.path, TRASH) ? w.trash.inside : within(TRASH, i.path) ? w.trash.holds : dev === null || i.entry!.dev !== dev ? w.trash.notHere : '';
        if (said) rest.push(i);
        else bin.push(i);
        why ||= said;
      }
      if (bin.length) {
        try {
          await this.make();
        } catch (err) {
          rest.push(...bin);
          bin = [];
          why = fill(w.trash.none, { code: codeOf(err) });
        }
      }
    }
    if (bin.length) this.put(bin.map((i) => ({ path: i.path, tree: i.entry!.type === 'directory' })));
    if (!rest.length) return;
    const text = rest.length === 1 ? fill(w.deleteOne, { name: rest[0].name }) : fill(w.deleteMany, { n: rest.length });
    if (!(await this.h.confirm(text, why ? `${why}${w.deleteNote}` : w.deleteNote, w.remove))) return;
    const own = rest.filter((i) => within(i.path, BIN) && dirOf(i.path) === BIN);
    if (own.length) this.purge(own.map((i) => nameOf(i.path)));
    const others = rest.filter((i) => !own.includes(i));
    if (others.length) this.h.ops.remove(others.map((i) => i.path));
  }

  /**
   * Puts `sources` into the trash, one after another, each by a rename that replaces nothing: its info first (a name
   * free in both directories: "name (2)" where it is taken), then itself. Where the rename fails (another file system
   * after all: EXDEV), its info goes and the task fails, the thing where it was. Can be undone (it is restored).
   */
  put(sources: Source[]): Task {
    const done: { name: string; origin: string; tree: boolean }[] = [];
    const { ops, files } = this.h;
    const t = ops.run('delete', nameOf(sources[0].path), sources.length, undefined, new Set([...sources.map((s) => dirOf(s.path)), BIN]), async (t, check) => {
      t.total = sources.length;
      const taken = new Set([...(await this.names(BIN)), ...(await this.names(INFO, SUFFIX))]);
      for (const s of sources) {
        check();
        t.current = nameOf(s.path);
        ops.tell(t);
        const info = enc.encode(infoText(s.path, new Date()));
        for (let tries = 1; ; tries++) {
          const name = freeName(binName(nameOf(s.path)), taken, s.tree);
          taken.add(name);
          try {
            await files.write(join(INFO, name + SUFFIX), info, 'new');
          } catch (err) {
            if (codeOf(err) === 'EEXIST' && tries < TRIES) continue;
            throw err;
          }
          this.putting.add(name);
          try {
            await files.rename(s.path, join(BIN, name));
          } catch (err) {
            await files.remove(join(INFO, name + SUFFIX)).catch(() => {});
            if (codeOf(err) === 'EEXIST' && tries < TRIES) continue;
            throw codeOf(err) === 'EXDEV' ? new Error(`EXDEV: ${this.h.words.trash.otherDisk} ${s.path}`) : err;
          } finally {
            this.putting.delete(name);
          }
          done.push({ name, origin: s.path, tree: s.tree });
          break;
        }
        t.done++;
        t.finished++;
      }
    });
    void t.over.then(() => {
      if (done.length) ops.did({ kind: 'trash', count: done.length, undo: () => this.restore(done, true).over });
    });
    return t;
  }

  /**
   * Puts things of the trash (by their names there) back where they were, making the directories that are no longer
   * there; by a rename that replaces nothing: where the name is taken, "name (2)" (said once it is done), or, `exact`
   * (an undo), a failure. Their info files go after them.
   */
  restore(list: { name: string; origin: string; tree: boolean }[], exact = false): Task {
    const { ops, files, words } = this.h;
    const renamed: { name: string; to: string }[] = [];
    const t = ops.run('restore', nameOf(list[0]?.origin ?? ''), list.length, undefined, new Set([BIN, ...list.map((x) => dirOf(x.origin))]), async (t, check) => {
      t.total = list.length;
      for (const x of list) {
        check();
        t.current = nameOf(x.origin);
        ops.tell(t);
        const dir = dirOf(x.origin);
        await files.mkdir(dir, { parents: true });
        const to = await ops.fresh(dir, nameOf(x.origin), x.tree, new Set(), (to) => files.rename(join(BIN, x.name), to), exact ? 1 : TRIES);
        t.made.push(to);
        if (to !== x.origin) renamed.push({ name: nameOf(x.origin), to: nameOf(to) });
        await files.remove(join(INFO, x.name + SUFFIX)).catch(() => {});
        t.done++;
        t.finished++;
      }
    });
    void t.over.then(() => {
      if (renamed.length) this.h.say(renamed.length === 1 ? fill(words.trash.restoredAs, renamed[0]) : fill(words.trash.restoredMany, { n: renamed.length }));
    });
    return t;
  }

  /** Removes things of the trash for good, by their names there: each, then its info. */
  purge(names: string[]): Task {
    return this.h.ops.run('delete', names[0] ?? '', names.length, undefined, new Set([BIN]), async (t, check) => {
      t.total = names.length;
      for (const name of names) {
        check();
        t.current = name;
        this.h.ops.tell(t);
        await this.h.files.remove(join(BIN, name));
        await this.h.files.remove(join(INFO, name + SUFFIX)).catch(() => {});
        t.done++;
        t.finished++;
      }
    });
  }

  /** Empties the trash, asked first (how many it holds); what is not done can be stopped. Null: not asked, or said no. */
  async empty(): Promise<Task | null> {
    const l = this.h.dirs.get(BIN);
    const n = l?.state === 'ready' ? l.entries.length : (await this.names(BIN)).length;
    const w = this.h.words;
    if (!n || !(await this.h.confirm(fill(w.trash.emptyAsk, { n: l?.truncated ? `${n}+` : n }), w.deleteNote, w.remove))) return null;
    return this.purge(await this.names(BIN));
  }

  /**
   * What is in the trash, as items: the name each had (its own, where its info does not say), where it was and when it
   * went. Info files of nothing (a put or a removal cut short) are removed: the info directory is listed before the
   * files are, so that one written meanwhile is not taken for such (and the page's own puts under way are known).
   */
  async items(): Promise<Item[]> {
    const { files } = this.h;
    const infos = new Map<string, FileEntry>();
    for (let after: string | undefined; ; ) {
      const page = await files.list(INFO, after).catch((err) => (codeOf(err) === 'ENOENT' ? [] : Promise.reject(err)));
      for (const e of page) if (e.name.endsWith(SUFFIX)) infos.set(e.name.slice(0, -SUFFIX.length), e);
      if (page.length < files.page) break;
      after = page[page.length - 1].name;
    }
    const all: FileEntry[] = [];
    for (let after: string | undefined; ; ) {
      const page = await files.list(BIN, after).catch((err) => (codeOf(err) === 'ENOENT' ? [] : Promise.reject(err)));
      all.push(...page);
      if (page.length < files.page) break;
      after = page[page.length - 1].name;
    }
    const there = new Set(all.map((e) => e.name));
    for (const [name] of infos) {
      if (there.has(name) || this.putting.has(name)) continue;
      infos.delete(name);
      this.read.delete(name);
      await files.remove(join(INFO, name + SUFFIX)).catch(() => {});
    }
    const out: Item[] = [];
    for (const e of all.slice(0, files.page)) {
      const info = infos.get(e.name);
      let said: Trashed = { origin: null, date: null };
      if (info) {
        const key = `${info.size} ${info.mtimeMs}`;
        const known = this.read.get(e.name);
        if (known?.key === key) said = known.said;
        else {
          said = parseInfo(new TextDecoder().decode(await files.read(join(INFO, info.name), 0, 64 << 10).catch(() => new Uint8Array())));
          this.read.set(e.name, { key, said });
        }
      }
      out.push({ path: join(BIN, e.name), name: said.origin ? nameOf(said.origin) : e.name, dir: isDir(e), entry: e, trashed: said });
    }
    return out;
  }

  /**
   * Hears what is in the trash (items()) each time it changes, from now on (null: being read; an Error: it could not
   * be); one reading at a time. Returns what ends it.
   */
  watch(heard: (items: Item[] | Error | null) => void): () => void {
    let over = false;
    let reading = false;
    let again = false;
    const read = async (): Promise<void> => {
      if (reading) return void (again = true);
      reading = true;
      const got = await this.items().catch((err: Error) => err);
      reading = false;
      if (over) return;
      heard(got);
      if (again) {
        again = false;
        void read();
      }
    };
    heard(null);
    const off = this.h.dirs.watch(BIN, (l) => l.state !== 'loading' && void read());
    return () => {
      over = true;
      off();
    };
  }
}
