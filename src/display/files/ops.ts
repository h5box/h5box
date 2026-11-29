// What the desktop's views do to the box's files (docs/desktop.md 文件窗口), for the desktop and the file windows alike:
// the clipboard they share (cut in one, pasted in another), and the operations, each a task with its progress, which can
// be stopped between two files, or two pieces of a large one, and says why it failed. Here: the tasks, the clipboard and
// the undo steps; what each task does is the engine's (engine.ts), loaded with the file windows' script. A copy or a
// move walks the tree there, a call for each file and each piece of a large one (the kernel runs each of a call's steps again alone where
// the storage asks, kernel/page-files.ts), so that what is done stays done. Nothing is ever written over: a name taken
// becomes "name (2)". Whether a name is taken is the box's to say, as the thing is made (a file made new, a rename that
// replaces nothing: EEXIST), not a listing's, which may be cut short or out of date.

import { codeOf, dirOf, idOf, join, nameOf, within, type FileEntry, type Files, type Id } from './client.ts';
import { TRASH } from '../home.ts';
import { badName, freeName } from './open.ts';

/** The engine of the tasks (engine.ts), which the file windows' script brings (desktop.files.js). */
export type Engine = typeof import('./engine.ts');

/**
 * A file or directory an operation takes: `tree`, a directory itself (not a link to one), taken with all it holds; `as`:
 * the name it goes by where it goes (its own by default: one in the trash goes out by the name it had).
 */
export interface Source {
  path: string;
  tree: boolean;
  as?: string;
  /** Only if it is still that thing (an undo: what is there may be another by now), ESTALE otherwise. */
  expect?: Id;
}

/** Something from outside the box (a dropped or chosen file, a folder with what it holds), read only as it goes in. */
export interface Incoming {
  name: string;
  /** A file's bytes. */
  file?: () => Promise<Blob>;
  /** A folder's own files and folders. */
  children?: () => Promise<Incoming[]>;
}
/** What is put into the box from outside: as the browser gave it (a chosen or dropped file, a dropped folder's entry), or so. */
export type Outside = Incoming | File | FileSystemEntry;

export interface Task {
  readonly id: number;
  readonly kind: 'copy' | 'move' | 'delete' | 'trash' | 'upload' | 'download' | 'restore';
  /** The first thing it takes, by name, and how many it takes in all (what was chosen, not what those hold). */
  readonly name: string;
  readonly count: number;
  /** Where it puts them (a copy, a move, an upload). */
  readonly dest?: string;
  /** Files and directories done, of how many (0: still counting); the one under way, and how far it is (0 to 1). */
  done: number;
  total: number;
  current: string;
  part: number;
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** Why it failed: the errno's name, and the kernel's words. */
  code?: string;
  error?: string;
  /** How many of the `count` it is done with: one that failed or was stopped left the others as they were. */
  finished: number;
  /** What it made in `dest`, by path (to select). */
  readonly made: string[];
  /** What a move copied and left where it was, by path: nothing can be removed there (a read-only file system, a mount that needs a grant). */
  readonly kept: string[];
  /** What a move took away from where it was (not what it `kept`): from where, to where. */
  readonly moved: Moved[];
  /** An undo's (Ops.undo): it puts back. */
  undo: boolean;
  /** One that becomes a step to undo once it is over (a move, a put into the trash). */
  undoable: boolean;
  /** What it did not do of those it was to (an undo, a restore: the others were done), by name, and why (the errno's name). */
  readonly left: { name: string; code: string }[];
  /**
   * Where it failed or was stopped in the middle of a directory: what it was taking (`from`, still whole where it was),
   * and the directory it made of it (`path`), which holds the `items` copied so far. It is left there (not removed: a
   * removal that goes wrong would be worse than a copy to throw away), and said.
   */
  unfinished?: { from: string; path: string; items: number };
  /** Stops it before the next file (what is done stays). */
  stop(): void;
  /** Resolves once it is over, however it went. */
  readonly over: Promise<void>;
}

/** The clipboard of the desktop's views: what was copied or cut, by path. */
export class Clip {
  sources: Source[] = [];
  cut = false;
  /** What was cut and is being pasted (Ops.paste): it is the clipboard's until it has gone, and is not pasted twice. */
  pasting: Source[] | null = null;
  private readonly heard = new Set<() => void>();

  set(sources: Source[], cut: boolean): void {
    this.sources = sources;
    this.cut = cut && sources.length > 0;
    for (const l of [...this.heard]) l();
  }

  /** Whether `path` is cut (the views draw it faded until it is pasted). */
  has(path: string): boolean {
    return this.cut && this.sources.some((s) => s.path === path);
  }

  on(listener: () => void): () => void {
    this.heard.add(listener);
    return () => void this.heard.delete(listener);
  }
}

/**
 * A thing the user did that can be undone (Ctrl+Z): `undo` does the opposite, replacing nothing (where what it would put
 * back is taken, it fails and says so). `kind` and `count` name it in the menu.
 */
export interface Undoable {
  kind: 'trash' | 'rename' | 'move';
  count: number;
  undo(): Promise<void>;
  /** A put into the trash's: the names there of what it put in (Ops.forget()). */
  bin?: string[];
  /** Where it was asked for among the others (Ops.order()). */
  at?: number;
}

/** The most things the desktop's views can undo, the last first. */
export const UNDO_MAX = 20;

/** What a move took away: from where, to where, and which thing it is there (what its undo takes back only if it is still there). */
export interface Moved {
  from: string;
  to: string;
  tree: boolean;
  id?: Id;
}

/** Thrown to end a task that was stopped (one symbol for both scripts, desktop.js and the engine's desktop.files.js). */
export const STOPPED = Symbol.for('h5box.files.stopped');
/** How many names are tried for one thing where each is taken (those a listing did not say: it is cut short, or they came meanwhile). */
export const TRIES = 100;
/** The most bytes of a file one call copies: a larger file goes in as many pieces, its progress told and a stop heeded between two. */
export const PIECE = 8 << 20;

export const failure = (code: string, message: string): Error => new Error(`${code}: ${message}`);

export class Ops {
  readonly tasks: Task[] = [];
  readonly clip = new Clip();
  /** What can be undone, the last at the end: the desktop's and every file window's, as the clipboard is. */
  readonly undos: Undoable[] = [];
  /** The undos asked for, one after another (undo()). */
  private undoing: Promise<void> = Promise.resolve();
  /** What becomes a step once it is over, and is no task (a rename under way). */
  private readonly coming = new Set<Promise<unknown>>();
  readonly files: Files;
  /** Directories an operation changed: the views that show them read them again. */
  readonly changed: (dirs: string[]) => void;
  /** The engine (engine.ts, in desktop.files.js): what each task does, loaded as the first one starts. */
  readonly engine: () => Promise<Engine>;
  readonly piece: number;
  private readonly heard = new Set<(t: Task) => void>();
  private next = 1;

  /** `piece`: the bytes of a file one call copies (PIECE; a test's is smaller). */
  constructor(files: Files, changed: (dirs: string[]) => void, engine: () => Promise<Engine>, piece = PIECE) {
    this.files = files;
    this.changed = changed;
    this.engine = engine;
    this.piece = piece;
  }

  /** Hears each task as it starts, goes on and ends. */
  on(listener: (t: Task) => void): () => void {
    this.heard.add(listener);
    return () => void this.heard.delete(listener);
  }

  /** Takes a task that is over off the list. */
  dismiss(t: Task): void {
    const i = this.tasks.indexOf(t);
    if (i < 0 || t.state === 'running') return;
    this.tasks.splice(i, 1);
    this.tell(t);
  }

  /** Tells those that hear the tasks how `t` goes. */
  tell(t: Task): void {
    for (const l of [...this.heard]) l(t);
  }

  /** A number in the order things are asked for (task ids among them): the step one becomes goes by it (did()). */
  order(): number {
    return this.next++;
  }

  /**
   * Something the user did, which can be undone from now on (the oldest of too many is forgotten): among the steps by
   * when it was asked for (`at`), not when it was over (two that wait for the engine may end the other way round).
   */
  did(u: Undoable, at = this.order()): void {
    let i = this.undos.length;
    while (i > 0 && this.undos[i - 1].at! > at) i--;
    this.undos.splice(i, 0, { ...u, at });
    if (this.undos.length > UNDO_MAX) this.undos.shift();
  }

  /**
   * Undoes the last thing done (none: nothing); what cannot be undone is forgotten, and its failure thrown. One after
   * another: as many as are asked for, each once the one before it is over; and once what becomes a step (a move, a put
   * into the trash, a rename) is over, so that it is that one which is undone, not the one before it. A copy, an upload
   * or a download is no step: not waited for.
   */
  undo(): Promise<void> {
    const step = this.undoing.then(async () => {
      for (;;) {
        const coming = [...this.coming, ...this.tasks.filter((t) => t.state === 'running' && t.undoable).map((t) => t.over)];
        if (!coming.length) break;
        await Promise.all(coming.map((p) => p.catch(() => {})));
      }
      await this.undos.pop()?.undo();
    });
    this.undoing = step.catch(() => {});
    return step;
  }

  /** The steps that put into the trash only what is no longer there (`gone`, by the names there): nothing to undo. */
  forget(gone: ReadonlySet<string>): void {
    for (let i = this.undos.length - 1; i >= 0; i--) if (this.undos[i].bin?.every((n) => gone.has(n))) this.undos.splice(i, 1);
  }

  /** Which thing `path` names now (a link itself); null where that cannot be said. */
  async id(path: string): Promise<Id | undefined> {
    return this.files.stat(path, true).then(idOf, () => undefined);
  }

  /** Runs `work` as a task; the directories in `touched` are read again when it ends. */
  run(kind: Task['kind'], name: string, count: number, dest: string | undefined, touched: Set<string>, work: (t: Task, check: () => void) => Promise<void>): Task {
    let stopped = false;
    let done!: () => void;
    const t: Task = { id: this.next++, kind, name, count, dest, done: 0, total: 0, current: '', part: 0, state: 'running', finished: 0, made: [], kept: [], moved: [], undo: false, undoable: false, left: [], stop: () => void (stopped = true), over: new Promise<void>((r) => (done = r)) };
    const check = (): void => {
      if (stopped) throw STOPPED;
    };
    this.tasks.push(t);
    this.tell(t);
    void work(t, check)
      .then(
        () => void (t.state = 'done'),
        (err) => {
          if (err === STOPPED) return void (t.state = 'stopped');
          t.state = 'failed';
          t.code = codeOf(err);
          t.error = String((err as Error)?.message ?? err);
        },
      )
      .then(() => {
        this.changed([...touched]);
        this.tell(t);
        done();
      });
    return t;
  }

  /** The names directory `dir` has, as far as one listing says: which to try first, no more (fresh()). */
  async names(dir: string): Promise<Set<string>> {
    return new Set((await this.files.list(dir)).map((e) => e.name));
  }

  /**
   * Makes something in `dir` by a name that is free there: `name`, or where that is taken "name (2)", "name (3)", …
   * (before a file's extension; `tree`: a directory's whole name). `make` makes it at the path it is given, or throws
   * EEXIST: the name is taken, and the next is tried, `most` names in all (1: that name or none). `taken`: the names known to be taken (it
   * learns those found so). The path it was made at.
   */
  async fresh(dir: string, name: string, tree: boolean, taken: Set<string>, make: (path: string) => Promise<void>, most = TRIES): Promise<string> {
    for (let tries = 1; ; tries++) {
      const free = most === 1 ? name : freeName(name, taken, tree);
      taken.add(free);
      try {
        await make(join(dir, free));
        return join(dir, free);
      } catch (err) {
        if (codeOf(err) === 'EEXIST' && tries < most) continue;
        // Not made, and not for its name: the name is as free as it was.
        if (codeOf(err) !== 'EEXIST') taken.delete(free);
        throw err;
      }
    }
  }

  /**
   * Copies or moves `sources` into directory `dest`, each under its name, or a free one where that is taken (a copy
   * beside itself: "a (2).txt"). A move within one file system is a rename, which replaces nothing; across two, a copy
   * and then the removal of what was copied: of each source once all of it is copied, and of none that is not (a
   * failure or a stop leaves it whole where it was); only what was copied, as it was (clear()). Where nothing can be removed (a read-only file system, a mount that
   * needs a grant), that is found out before anything is copied: the source is copied and left (Task.kept). A directory
   * does not go into itself (EINVAL). `gone` hears of each source the task is done with, by path. `exact`: each by its
   * name alone (EEXIST where that is taken: an undo, which puts back, replaces nothing and takes no other name). A move
   * that is not `exact` can be undone (Ops.undo), but out of the trash (what goes back there has no record of it).
   */
  transfer(sources: Source[], dest: string, how: 'copy' | 'move', gone?: (path: string) => void, exact = false): Task {
    const touched = new Set([dest]);
    const task = this.run(how, sources[0]?.as ?? nameOf(sources[0]?.path ?? ''), sources.length, dest, touched, async (t, check) => (await this.engine()).transfer(this, t, check, sources, dest, how, touched, gone, exact));
    task.undo = exact;
    task.undoable = how === 'move' && !exact;
    if (how === 'move' && !exact) {
      void task.over.then(() => {
        const moved = task.moved.filter((m) => !within(m.from, TRASH));
        if (moved.length) this.did({ kind: 'move', count: moved.length, undo: async () => (await this.engine()).moveBack(this, moved) }, task.id);
      });
    }
    return task;
  }

  /**
   * Pastes the clipboard into directory `dest`: a copy of what was copied; what was cut is moved, and stays the
   * clipboard's until it has gone (what a move that failed or was stopped did not come to is still cut, to paste
   * again). Null: nothing to paste, or what was cut is being pasted already.
   */
  paste(dest: string): Task | null {
    const { clip } = this;
    const sources = clip.sources;
    if (!sources.length || clip.pasting === sources) return null;
    if (!clip.cut) return this.transfer(sources, dest, 'copy');
    const left = new Set(sources.map((s) => s.path));
    clip.pasting = sources;
    const t = this.transfer(sources, dest, 'move', (path) => left.delete(path));
    void t.over.then(() => {
      if (clip.pasting === sources) clip.pasting = null;
      // Another cut or copy made meanwhile is the clipboard's now (and can be pasted while this one still goes).
      if (clip.sources === sources) clip.set(sources.filter((s) => left.has(s.path)), true);
    });
    return t;
  }

  /** Removes `paths`, directories with all they hold. */
  remove(paths: string[]): Task {
    return this.run('delete', nameOf(paths[0] ?? ''), paths.length, undefined, new Set(paths.map(dirOf)), async (t, check) => (await this.engine()).removeAll(this, t, check, paths));
  }

  /**
   * Puts `incoming` (files and folders from outside the box) into directory `dest`: each a new file or folder, never over
   * one there (a free name where its own is taken); a folder with all it holds. Stopped or failed in the middle of a
   * file, what was written of that file goes.
   */
  upload(incoming: Outside[], dest: string): Task {
    return this.run('upload', incoming[0]?.name ?? '', incoming.length, dest, new Set([dest]), async (t, check) => (await this.engine()).upload(this, t, check, incoming, dest));
  }

  /**
   * Reads `sources` (files) out of the box, one after another: `save` is given each as a Blob with its name; an element
   * is where the engine clicks a link to it, the browser's download.
   */
  download(sources: { path: string; size: number }[], save: ((blob: Blob, name: string) => void) | HTMLElement): Task {
    return this.run('download', nameOf(sources[0]?.path ?? ''), sources.length, undefined, new Set(), async (t, check) => (await this.engine()).download(this, t, check, sources, save));
  }

  /** A new directory in `dir` named `name`, or by a free name made of it: its path. */
  async mkdir(dir: string, name: string): Promise<string> {
    const path = await this.fresh(dir, name, true, await this.names(dir), (to) => this.files.mkdir(to));
    this.changed([dir]);
    return path;
  }

  /** A new empty file in `dir` named `name`, or by a free name made of it: its path. */
  async create(dir: string, name: string): Promise<string> {
    const path = await this.fresh(dir, name, false, await this.names(dir), (to) => this.files.write(to, new Uint8Array(0), 'new'));
    this.changed([dir]);
    return path;
  }

  /** Gives `path` the name `name` in its directory: the new path. EEXIST where the directory has that name (nothing is replaced: the box says so as it renames). */
  rename(path: string, name: string): Promise<string> {
    return this.pending(this.renamed(path, name, this.order()));
  }

  /** `done`, which may become a step (an undo waits for it, then takes the last step: Ops.undo()). */
  pending<T>(done: Promise<T>): Promise<T> {
    this.coming.add(done);
    void done.catch(() => {}).then(() => this.coming.delete(done));
    return done;
  }

  private async renamed(path: string, name: string, at: number): Promise<string> {
    const dir = dirOf(path);
    const to = join(dir, name);
    if (to === path) return path;
    if (badName(name)) throw failure('EINVAL', `not a file name: ${JSON.stringify(name.slice(0, 80))}`);
    await this.files.rename(path, to);
    this.changed([dir]);
    const id = await this.id(to);
    this.did({
      kind: 'rename',
      count: 1,
      undo: async () => {
        await this.files.rename(to, path, id && { expect: id });
        this.changed([dir]);
      },
    }, at);
    return to;
  }
}

/** The sources of `entries` in directory `dir` (a listing's). */
export const sourcesOf = (dir: string, entries: FileEntry[]): Source[] => entries.map((e) => ({ path: join(dir, e.name), tree: e.type === 'directory' }));
