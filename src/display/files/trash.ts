// The Recycle Bin of the desktop's files (docs/desktop.md 回收站): the home directory's trash of the freedesktop.org
// Trash specification 1.0, so that the box's own tools that follow it know it. What is deleted goes into `files` by a
// rename that replaces nothing (only what is on the trash's file system goes there: nothing is copied, no room is
// taken); where it was and when goes into `info/<name>.trashinfo`, written first, so that a put cut short leaves no more
// than an info file of nothing (cleared as the trash is read: what is in `files` without one is shown, its origin not
// known). Restored, a thing goes back by a rename that replaces nothing (a name taken there becomes "name (2)"), and its
// info file goes after it. What is not on the trash's file system is removed for good, asked first, and said why.

import { BIN, TRASH } from '../home.ts';
import { codeOf, dirOf, join, nameOf, within, type Files, type Id } from './client.ts';
import { TRASH_EMPTY, TRASH_FULL } from './icons.ts';
import type { Dirs, Item, SystemIcon } from './model.ts';
import { freeName } from './open.ts';
import type { Ops, Source, Task } from './ops.ts';
import type { MenuItem } from './shell.ts';
import { INFO, SUFFIX, binName, infoText } from './trashinfo.ts';
import { fill, mountedText, type FileWords } from './words.ts';

/** How many names are tried for one thing (as Ops.fresh). */
const TRIES = 100;
const enc = new TextEncoder();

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

/** A thing in the trash, by its name there: where it was, whether it is a directory itself, and which thing it is (what an undo takes back only if it is still there). */
interface InBin {
  name: string;
  origin: string;
  tree: boolean;
  id?: Id;
}

/** One thing to remove: its path, whether it is a directory itself, its file system; in the trash, as it is there. */
type Doomed = Pick<Item, 'path' | 'name' | 'entry' | 'trashed'>;

export class Trash {
  private readonly h: TrashHost;
  /** The names of things in the trash whose info is written and that are not in yet: their info is no info of nothing (readBin()). */
  readonly putting = new Set<string>();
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
        // There already: as a directory (followed, a link to one too) that can be changed, or it is no trash to use.
        if ((await this.h.files.stat(d)).type !== 'directory') throw new Error(`ENOTDIR: ${d} is not a directory`);
      }
    }
    for (const d of [BIN, INFO]) if (!(await this.h.files.writable(d))) throw new Error(`EROFS: ${d} cannot be changed`);
  }

  /**
   * The names in directory `dir` (those of info files without their suffix), all of them; `strict`: a page that cannot
   * be listed fails it (else those listed so far: which to try first, no more).
   */
  private async names(dir: string, strip = '', strict = false): Promise<string[]> {
    const out: string[] = [];
    for (let after: string | undefined; ; ) {
      const page = await this.h.files.list(dir, after).catch((err) => (strict ? Promise.reject(err) : []));
      for (const e of page) if (e.name.endsWith(strip)) out.push(e.name.slice(0, e.name.length - strip.length));
      if (page.length < this.h.files.page) return out;
      after = page[page.length - 1].name;
    }
  }

  /**
   * Deletes `items`: those on the trash's file system go into it, at once; the rest are removed for good once the user
   * says so, the question saying why they do not go into the trash (another file system, the trash itself or what holds
   * it, a trash that cannot be made). `forGood` (Shift): all of them for good, asked first; so are those in the trash.
   * One of those for good that holds a mount is said before anything is asked, and none of it goes. An undo asked for
   * meanwhile waits for it (it may become the last step).
   */
  remove(items: Doomed[], forGood = false): Promise<void> {
    return this.h.ops.pending(this.removing(items, forGood));
  }

  private async removing(items: Doomed[], forGood: boolean): Promise<void> {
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
    // Some for good: none of it goes where one holds a mount (the box would refuse it: said now, not after a yes);
    // else asked first, and on no, none of it goes (not even what would have gone into the trash).
    if (rest.length) {
      for (const i of rest) {
        const busy = await this.h.files.unmounted(i.path).then(
          () => '',
          (err) => (codeOf(err) === 'EBUSY' ? mountedText(w, String((err as Error).message), 'delete') : ''),
        );
        if (busy) return this.h.say(busy);
      }
      const text = rest.length === 1 ? fill(w.deleteOne, { name: rest[0].name }) : fill(w.deleteMany, { n: rest.length });
      if (why === w.trash.inside && rest.length === 1) why = w.trash.insideOne;
      if (!(await this.h.confirm(text, why ? `${why}${w.deleteNote}` : w.deleteNote, w.remove))) return;
    }
    if (bin.length) this.put(bin.map((i) => ({ path: i.path, tree: i.entry!.type === 'directory' })));
    if (!rest.length) return;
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
    const done: InBin[] = [];
    const { ops, files } = this.h;
    const t = ops.run('trash', nameOf(sources[0].path), sources.length, undefined, new Set([...sources.map((s) => dirOf(s.path)), BIN]), async (t, check) => {
      t.undoable = true;
      t.total = sources.length;
      const taken = new Set([...(await this.names(BIN)), ...(await this.names(INFO, SUFFIX))]);
      for (const s of sources) {
        check();
        t.current = nameOf(s.path);
        ops.tell(t);
        const info = enc.encode(infoText(s.path, new Date())); // wall clock: the deletion date its info records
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
            await files.rename(s.path, join(BIN, name), { whole: true });
          } catch (err) {
            await files.unlink(join(INFO, name + SUFFIX)).catch(() => {});
            if (codeOf(err) === 'EEXIST' && tries < TRIES) continue;
            throw codeOf(err) === 'EXDEV' ? new Error(`EXDEV: ${this.h.words.trash.otherDisk} ${s.path}`) : err;
          } finally {
            this.putting.delete(name);
          }
          done.push({ name, origin: s.path, tree: s.tree, id: await ops.id(join(BIN, name)) });
          break;
        }
        t.done++;
        t.finished++;
      }
    });
    void t.over.then(() => {
      if (done.length) ops.did({ kind: 'trash', count: done.length, undo: () => this.restore(done, true).over, bin: done.map((d) => d.name) });
    });
    return t;
  }

  /**
   * Puts things of the trash (by their names there) back where they were, making the directories that are no longer
   * there; by a rename that replaces nothing: where the name is taken, "name (2)" (said once it is done), or, `exact`
   * (an undo), a failure. Their info files go after them.
   */
  restore(list: InBin[], exact = false): Task {
    const { ops, files, words } = this.h;
    const renamed: { name: string; to: string }[] = [];
    const t = ops.run('restore', nameOf(list[0]?.origin ?? ''), list.length, undefined, new Set([BIN, ...list.map((x) => dirOf(x.origin))]), async (t, check) => {
      t.total = list.length;
      for (const x of list) {
        check();
        t.current = nameOf(x.origin);
        ops.tell(t);
        try {
          const dir = dirOf(x.origin);
          await files.mkdir(dir, { parents: true });
          const to = await ops.fresh(dir, nameOf(x.origin), x.tree, new Set(), (to) => files.rename(join(BIN, x.name), to, x.id && { expect: x.id }), exact ? 1 : TRIES);
          t.made.push(to);
          if (to !== x.origin) renamed.push({ name: nameOf(x.origin), to: nameOf(to) });
          await files.unlink(join(INFO, x.name + SUFFIX)).catch(() => {});
          t.finished++;
        } catch (err) {
          // What cannot be put back (gone, its place taken, another by now) is said; the others are done.
          t.left.push({ name: nameOf(x.origin), code: codeOf(err) });
        }
        t.done++;
      }
      if (t.left.length) throw new Error(`${t.left[0].code}: not restored: ${t.left.map((l) => l.name).join(', ')}`);
    });
    t.undo = exact;
    void t.over.then(() => {
      if (renamed.length) this.h.say(renamed.length === 1 ? fill(words.trash.restoredAs, renamed[0]) : fill(words.trash.restoredMany, { n: renamed.length }));
    });
    return t;
  }

  /** Removes things of the trash for good, by their names there: each, then its info; one that is no longer there is passed over (its info too). */
  purge(names: string[]): Task {
    const purged = new Set<string>();
    const t = this.h.ops.run('delete', names[0] ?? '', names.length, undefined, new Set([BIN]), async (t, check) => {
      t.total = names.length;
      for (const name of names) {
        check();
        t.current = name;
        this.h.ops.tell(t);
        const gone = await this.h.files.remove(join(BIN, name)).then(
          () => true,
          (err) => (codeOf(err) === 'ENOENT' ? false : Promise.reject(err)),
        );
        if (gone) await this.h.files.unlink(join(INFO, name + SUFFIX)).catch(() => {});
        purged.add(name);
        t.done++;
        t.finished++;
      }
    });
    // What went for good can no longer be restored: the steps that put only that in are no steps.
    void t.over.then(() => this.h.ops.forget(purged));
    return t;
  }

  /**
   * Empties the trash, asked first (how many it holds): what it held when asked, and no more (what comes in after that
   * stays); what is not done can be stopped. Null: not asked, or said no.
   */
  async empty(): Promise<Task | null> {
    const w = this.h.words;
    let names: string[];
    try {
      names = await this.names(BIN, '', true);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return null;
      this.h.say(fill(w.trash.emptyFailed, { error: String((err as Error)?.message ?? err) }));
      return null;
    }
    if (!names.length || !(await this.h.confirm(names.length === 1 ? w.trash.emptyAskOne : fill(w.trash.emptyAsk, { n: names.length }), w.deleteNote, w.remove))) return null;
    return this.purge(names);
  }

  /** Restores those of `items` (of the trash) whose place is known; of the others, says how many could not be. */
  restoreItems(items: Item[]): void {
    const known = items.filter((i) => i.trashed?.origin);
    if (known.length) this.restore(known.map((i) => ({ name: nameOf(i.path), origin: i.trashed!.origin!, tree: i.entry?.type === 'directory' })));
    if (known.length < items.length) this.h.say(fill(this.h.words.trash.unknownLeft, { n: items.length - known.length }));
  }
}
