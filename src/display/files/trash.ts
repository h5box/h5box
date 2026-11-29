// The Recycle Bin of the desktop's files (docs/desktop.md 回收站): the home directory's trash of the freedesktop.org
// Trash specification 1.0, so that the box's own tools that follow it know it. What is deleted goes into `files` by a
// rename that replaces nothing (only what is on the trash's file system goes there: nothing is copied, no room is
// taken); where it was and when goes into `info/<name>.trashinfo`, written first, so that a put cut short leaves no more
// than an info file of nothing (cleared as the trash is read: what is in `files` without one is shown, its origin not
// known). Restored, a thing goes back by a rename that replaces nothing (a name taken there becomes "name (2)"), and its
// info file goes after it. What is not on the trash's file system is removed for good, asked first, and said why.

import { BIN } from '../home.ts';
import { dirOf, nameOf, type Files, type Id } from './client.ts';
import { TRASH_EMPTY, TRASH_FULL } from './icons.ts';
import type { Dirs, Item, SystemIcon } from './model.ts';
import type { Ops, Source, Task } from './ops.ts';
import type { MenuItem } from './shell.ts';
import { fill, type FileWords } from './words.ts';

/** What the trash is given by the file layer. */
export interface TrashHost {
  files: Files;
  ops: Ops;
  dirs: Dirs;
  words: FileWords;
  /** The language of the words (opWords(), the engine's and the cards'). */
  lang: string;
  /** Asks before something goes for good (shell.confirm). */
  confirm(text: string, detail: string, yes: string): Promise<boolean>;
  say(text: string): void;
  /** Opens a file window on the trash. */
  open(): void;
  /** The trash's icon changed (empty, or not). */
  changed(): void;
}

/** A thing in the trash, by its name there: where it was, whether it is a directory itself, and which thing it is (what an undo takes back only if it is still there). */
export interface InBin {
  name: string;
  origin: string;
  tree: boolean;
  id?: Id;
}

/** One thing to remove: its path, whether it is a directory itself, its file system; in the trash, as it is there. */
export type Doomed = Pick<Item, 'path' | 'name' | 'entry' | 'trashed'>;

export class Trash {
  readonly h: TrashHost;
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
   * Deletes `items`: those on the trash's file system go into it, at once; the rest are removed for good once the user
   * says so, the question saying why they do not go into the trash (another file system, the trash itself or what holds
   * it, a trash that cannot be made). `forGood` (Shift): all of them for good, asked first; so are those in the trash.
   * One of those for good that holds a mount is said before anything is asked, and none of it goes. An undo asked for
   * meanwhile waits for it (it may become the last step).
   */
  remove(items: Doomed[], forGood = false): Promise<void> {
    const { ops } = this.h;
    const at = ops.order();
    return ops.pending(ops.engine().then((e) => e.deleteItems(this, items, forGood, at)));
  }

  /**
   * Puts `sources` into the trash, one after another, each by a rename that replaces nothing: its info first (a name
   * free in both directories: "name (2)" where it is taken), then itself. Where the rename fails (another file system
   * after all: EXDEV), its info goes and the task fails, the thing where it was. Can be undone (it is restored).
   */
  put(sources: Source[], at?: number): Task {
    const done: InBin[] = [];
    const { ops } = this.h;
    const t = ops.run('trash', nameOf(sources[0].path), sources.length, undefined, new Set([...sources.map((s) => dirOf(s.path)), BIN]), async (t, check) => (await ops.engine()).put(this, t, check, sources, done));
    t.undoable = true;
    void t.over.then(() => {
      if (done.length) ops.did({ kind: 'trash', count: done.length, undo: () => this.restore(done, true).over, bin: done.map((d) => d.name) }, at ?? t.id);
    });
    return t;
  }

  /**
   * Puts things of the trash (by their names there) back where they were, making the directories that are no longer
   * there; by a rename that replaces nothing: where the name is taken, "name (2)" (said once it is done), or, `exact`
   * (an undo), a failure. Their info files go after them.
   */
  restore(list: InBin[], exact = false): Task {
    const { ops } = this.h;
    const t = ops.run('restore', nameOf(list[0]?.origin ?? ''), list.length, undefined, new Set([BIN, ...list.map((x) => dirOf(x.origin))]), async (t, check) => (await ops.engine()).restore(this, t, check, list, exact));
    t.undo = exact;
    return t;
  }

  /** Removes things of the trash for good, by their names there: each, then its info; one that is no longer there is passed over (its info too). */
  purge(names: string[]): Task {
    const purged = new Set<string>();
    const { ops } = this.h;
    const t = ops.run('delete', names[0] ?? '', names.length, undefined, new Set([BIN]), async (t, check) => (await ops.engine()).purge(this, t, check, names, purged));
    // What went for good can no longer be restored: the steps that put only that in are no steps.
    void t.over.then(() => ops.forget(purged));
    return t;
  }

  /**
   * Empties the trash, asked first (how many it holds): what it held when asked, and no more (what comes in after that
   * stays); what is not done can be stopped. Null: not asked, or said no.
   */
  async empty(): Promise<Task | null> {
    return (await this.h.ops.engine()).empty(this);
  }

  /** Restores those of `items` (of the trash) whose place is known; of the others, says how many could not be. */
  restoreItems(items: Item[]): void {
    const known = items.filter((i) => i.trashed?.origin);
    if (known.length) this.restore(known.map((i) => ({ name: nameOf(i.path), origin: i.trashed!.origin!, tree: i.entry?.type === 'directory' })));
    if (known.length < items.length) this.h.say(fill(this.h.words.trash.unknownLeft, { n: items.length - known.length }));
  }
}
