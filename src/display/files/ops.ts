// What the desktop's views do to the box's files (docs/desktop.md 文件窗口), for the desktop and the file windows alike:
// the clipboard they share (cut in one, pasted in another), and the operations, each a task with its progress, which can
// be stopped between two files, or two pieces of a large one, and says why it failed. A copy or a move walks the tree
// here, a call for each file and each piece of a large one (the kernel runs each of a call's steps again alone where
// the storage asks, kernel/page-files.ts), so that what is done stays done. Nothing is ever written over: a name taken
// becomes "name (2)".

import { CHUNK, codeOf, dirOf, join, nameOf, within, type FileEntry, type Files } from './client.ts';
import { badName, freeName } from './open.ts';

/** A file or directory an operation takes: `tree`, a directory itself (not a link to one), taken with all it holds. */
export interface Source {
  path: string;
  tree: boolean;
}

/** Something from outside the box (a dropped or chosen file, a folder with what it holds), read only as it goes in. */
export interface Incoming {
  name: string;
  /** A file's bytes. */
  file?: () => Promise<Blob>;
  /** A folder's own files and folders. */
  children?: () => Promise<Incoming[]>;
}

export interface Task {
  readonly id: number;
  readonly kind: 'copy' | 'move' | 'delete' | 'upload' | 'download';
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
  /** What it made in `dest`, by path (to select). */
  readonly made: string[];
  /** Stops it before the next file (what is done stays). */
  stop(): void;
  /** Resolves once it is over, however it went. */
  readonly over: Promise<void>;
}

/** The clipboard of the desktop's views: what was copied or cut, by path. */
export class Clip {
  sources: Source[] = [];
  cut = false;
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

/** Thrown to end a task that was stopped. */
const STOPPED = Symbol('stopped');
/** How many names a new file tries where the one it was given is taken meanwhile. */
const TRIES = 20;
/** The most bytes of a file one call copies: a larger file goes in as many pieces, its progress told and a stop heeded between two. */
export const PIECE = 8 << 20;

const failure = (code: string, message: string): Error => new Error(`${code}: ${message}`);

export class Ops {
  readonly tasks: Task[] = [];
  private readonly files: Files;
  /** Directories an operation changed: the views that show them read them again. */
  private readonly changed: (dirs: string[]) => void;
  private readonly heard = new Set<(t: Task) => void>();
  private readonly piece: number;
  private next = 1;

  /** `piece`: the bytes of a file one call copies (PIECE; a test's is smaller). */
  constructor(files: Files, changed: (dirs: string[]) => void, piece = PIECE) {
    this.files = files;
    this.changed = changed;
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

  private tell(t: Task): void {
    for (const l of [...this.heard]) l(t);
  }

  /** Runs `work` as a task; the directories in `touched` are read again when it ends. */
  private run(kind: Task['kind'], name: string, count: number, dest: string | undefined, touched: Set<string>, work: (t: Task, check: () => void) => Promise<void>): Task {
    let stopped = false;
    let done!: () => void;
    const t: Task = { id: this.next++, kind, name, count, dest, done: 0, total: 0, current: '', part: 0, state: 'running', made: [], stop: () => void (stopped = true), over: new Promise<void>((r) => (done = r)) };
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

  /** The names directory `dir` has now. */
  private async names(dir: string): Promise<Set<string>> {
    return new Set((await this.files.list(dir)).map((e) => e.name));
  }

  /** The tree at `from` as it goes to `to`: itself, then all it holds, directories before what is in them. */
  private async plan(from: string, to: string, tree: boolean, out: { from: string; to: string; dir: boolean }[], check: () => void): Promise<void> {
    check();
    out.push({ from, to, dir: tree });
    if (!tree) return;
    for (const e of await this.files.list(from)) await this.plan(join(from, e.name), join(to, e.name), e.type === 'directory', out, check);
  }

  /**
   * Copies or moves `sources` into directory `dest`, each under its name, or a free one where that is taken (a copy
   * beside itself: "a (2).txt"). A move within one file system is a rename; across two, a copy and then the removal of
   * what was copied. A directory does not go into itself (EINVAL).
   */
  transfer(sources: Source[], dest: string, how: 'copy' | 'move'): Task {
    const touched = new Set([dest]);
    return this.run(how, nameOf(sources[0]?.path ?? ''), sources.length, dest, touched, async (t, check) => {
      for (const s of sources) if (s.tree && within(dest, s.path)) throw failure('EINVAL', `${dest} is inside ${s.path}`);
      const taken = await this.names(dest);
      // What a move cannot rename is copied (planned first, so that the count is there before the first file).
      const copies: { source: Source; to: string }[] = [];
      for (const s of sources) {
        check();
        if (how === 'move' && dirOf(s.path) === dest) continue;
        const to = join(dest, freeName(nameOf(s.path), taken, s.tree));
        taken.add(nameOf(to));
        if (how === 'move') {
          touched.add(dirOf(s.path));
          try {
            await this.files.rename(s.path, to);
            t.made.push(to);
            continue;
          } catch (err) {
            if (codeOf(err) !== 'EXDEV') throw err;
          }
        }
        copies.push({ source: s, to });
      }
      const steps: { from: string; to: string; dir: boolean }[] = [];
      for (const c of copies) await this.plan(c.source.path, c.to, c.source.tree, steps, check);
      t.total = steps.length;
      this.tell(t);
      for (const step of steps) {
        check();
        t.current = nameOf(step.from);
        t.part = 0;
        this.tell(t);
        if (step.dir) await this.files.mkdir(step.to);
        else await this.copyFile(step.from, step.to, t, check);
        if (dirOf(step.to) === dest) t.made.push(step.to);
        t.done++;
      }
      t.part = 0;
      if (how === 'move') for (const c of copies) await this.files.remove(c.source.path);
    });
  }

  /**
   * Copies file `from` (or a symbolic link, as one) to `to`, which is made new (EEXIST where anything is there), a piece
   * at a time: the task says how far it is, and is stopped between two. Stopped or failed after the first, what was
   * made of it goes: half a file is no file.
   */
  private async copyFile(from: string, to: string, t: Task, check: () => void): Promise<void> {
    let size = await this.files.copy(from, to, 0, this.piece);
    try {
      for (let at = this.piece; at < size; at += this.piece) {
        t.part = at / size;
        this.tell(t);
        check();
        size = await this.files.copy(from, to, at, this.piece);
      }
    } catch (err) {
      await this.files.remove(to).catch(() => {});
      throw err;
    }
  }

  /** Removes `paths`, directories with all they hold. */
  remove(paths: string[]): Task {
    const touched = new Set(paths.map(dirOf));
    return this.run('delete', nameOf(paths[0] ?? ''), paths.length, undefined, touched, async (t, check) => {
      t.total = paths.length;
      for (const p of paths) {
        check();
        t.current = nameOf(p);
        this.tell(t);
        await this.files.remove(p);
        t.done++;
      }
    });
  }

  /**
   * Puts `incoming` (files and folders from outside the box) into directory `dest`: each a new file or folder, never over
   * one there (a free name where its own is taken); a folder with all it holds. Stopped in the middle of a file, what
   * was written of that file goes.
   */
  upload(incoming: Incoming[], dest: string): Task {
    return this.run('upload', incoming[0]?.name ?? '', incoming.length, dest, new Set([dest]), async (t, check) => {
      const taken = await this.names(dest);
      const steps: { to: string; top: boolean; file?: () => Promise<Blob> }[] = [];
      const walk = async (list: Incoming[], dir: string, top: boolean): Promise<void> => {
        for (const i of list) {
          check();
          const bad = badName(i.name);
          if (bad) throw failure('EINVAL', `not a file name: ${JSON.stringify(i.name.slice(0, 80))}`);
          const name = top ? freeName(i.name, taken, !i.file) : i.name;
          if (top) taken.add(name);
          const to = join(dir, name);
          steps.push({ to, top, file: i.file });
          if (!i.file) await walk((await i.children?.()) ?? [], to, false);
        }
      };
      await walk(incoming, dest, true);
      t.total = steps.length;
      this.tell(t);
      for (const step of steps) {
        check();
        t.current = nameOf(step.to);
        t.part = 0;
        this.tell(t);
        let to = step.to;
        if (!step.file) await this.files.mkdir(to);
        else to = await this.writeNew(to, await step.file(), step.top ? taken : null, t, check);
        if (step.top) t.made.push(to);
        t.done++;
      }
      t.part = 0;
    });
  }

  /**
   * Writes `blob` as new file `path`, a piece at a time: where the name is taken meanwhile (EEXIST) and `taken` is given,
   * as another free name of its directory, read again. Its path. Stopped: what it made of it is removed.
   */
  private async writeNew(path: string, blob: Blob, taken: Set<string> | null, t: Task, check: () => void): Promise<string> {
    for (let tries = 1; ; tries++) {
      let made = false;
      try {
        for (let at = 0; at === 0 || at < blob.size; at += CHUNK) {
          check();
          await this.files.write(path, new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), at === 0 ? 'new' : 'append');
          made = true;
          t.part = blob.size ? Math.min(1, (at + CHUNK) / blob.size) : 1;
          if (blob.size > CHUNK) this.tell(t);
        }
        return path;
      } catch (err) {
        if (err === STOPPED && made) await this.files.remove(path).catch(() => {});
        if (err === STOPPED || made || !taken || codeOf(err) !== 'EEXIST' || tries >= TRIES) throw err;
        const dir = dirOf(path);
        for (const n of await this.names(dir)) taken.add(n);
        const name = freeName(nameOf(path), taken);
        taken.add(name);
        path = join(dir, name);
      }
    }
  }

  /**
   * Reads `sources` (files) out of the box, one after another: `save` is given each as a Blob with its name (the page
   * hands it to the browser as a download).
   */
  download(sources: { path: string; size: number }[], save: (blob: Blob, name: string) => void): Task {
    return this.run('download', nameOf(sources[0]?.path ?? ''), sources.length, undefined, new Set(), async (t, check) => {
      t.total = sources.length;
      for (const s of sources) {
        check();
        t.current = nameOf(s.path);
        t.part = 0;
        this.tell(t);
        const blob = await this.files.blob(s.path, 'application/octet-stream', (bytes) => {
          t.part = s.size ? Math.min(1, bytes / s.size) : 0;
          if (s.size > CHUNK) this.tell(t);
          try {
            check();
            return true;
          } catch {
            return false;
          }
        });
        check();
        if (blob) save(blob, nameOf(s.path));
        t.done++;
      }
      t.part = 0;
    });
  }

  /** A new directory in `dir` named `name`, or by a free name made of it: its path. */
  async mkdir(dir: string, name: string): Promise<string> {
    for (let tries = 1; ; tries++) {
      const path = join(dir, freeName(name, await this.names(dir), true));
      try {
        await this.files.mkdir(path);
        this.changed([dir]);
        return path;
      } catch (err) {
        if (codeOf(err) !== 'EEXIST' || tries >= TRIES) throw err;
      }
    }
  }

  /** A new empty file in `dir` named `name`, or by a free name made of it: its path. */
  async create(dir: string, name: string): Promise<string> {
    for (let tries = 1; ; tries++) {
      const path = join(dir, freeName(name, await this.names(dir)));
      try {
        await this.files.write(path, new Uint8Array(0), 'new');
        this.changed([dir]);
        return path;
      } catch (err) {
        if (codeOf(err) !== 'EEXIST' || tries >= TRIES) throw err;
      }
    }
  }

  /** Gives `path` the name `name` in its directory: the new path. EEXIST where the directory has that name (nothing is replaced). */
  async rename(path: string, name: string): Promise<string> {
    const dir = dirOf(path);
    const to = join(dir, name);
    if (to === path) return path;
    if (badName(name)) throw failure('EINVAL', `not a file name: ${JSON.stringify(name.slice(0, 80))}`);
    if ((await this.names(dir)).has(name)) throw failure('EEXIST', `${to} is there already`);
    await this.files.rename(path, to);
    this.changed([dir]);
    return to;
  }
}

/** The sources of `entries` in directory `dir` (a listing's). */
export const sourcesOf = (dir: string, entries: FileEntry[]): Source[] => entries.map((e) => ({ path: join(dir, e.name), tree: e.type === 'directory' }));
