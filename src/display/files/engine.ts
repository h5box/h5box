// The engine of the desktop's file operations (docs/desktop.md 文件窗口, 回收站与撤销): the work of the tasks that
// Ops (ops.ts) and the Trash (trash.ts) start. It comes with the file windows' script (desktop.files.js), which the
// desktop loads when the first operation starts (or before, once it is drawn): a task is there, and
// counted as a step to wait for, from the moment it is asked for, and its work begins once this is loaded.

import { BIN, TRASH } from '../home.ts';
import { CHUNK, codeOf, dirOf, idOf, join, nameOf, within, type Stamp } from './client.ts';
import { badName, freeName } from './open.ts';
import { entriesOf } from '../page-drop.ts';
import { STOPPED, TRIES, failure, type Incoming, type Moved, type Ops, type Outside, type Source, type Task } from './ops.ts';
import type { Item } from './model.ts';
import type { Doomed, InBin, Trash } from './trash.ts';
import { INFO, SUFFIX, binName, infoText } from './trashinfo.ts';
import { fill, mountedText, opWords } from './words.ts';

/** The names directory `dir` has, as far as one listing says: which to try first, no more (fresh()). */
async function names(ops: Ops, dir: string): Promise<Set<string>> {
  return new Set((await ops.files.list(dir)).map((e) => e.name));
}

/**
 * Makes something in `dir` by a name that is free there: `name`, or where that is taken "name (2)", "name (3)", …
 * (before a file's extension; `tree`: a directory's whole name). `make` makes it at the path it is given, or throws
 * EEXIST: the name is taken, and the next is tried, `most` names in all (1: that name or none). `taken`: the names known to be taken (it
 * learns those found so). The path it was made at.
 */
async function fresh(dir: string, name: string, tree: boolean, taken: Set<string>, make: (path: string) => Promise<void>, most = TRIES): Promise<string> {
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

/** A new directory in `dir` named `name`, or by a free name made of it: its path (Ops.mkdir). */
export async function mkdir(ops: Ops, dir: string, name: string): Promise<string> {
  const path = await fresh(dir, name, true, await names(ops, dir), (to) => ops.files.mkdir(to));
  ops.changed([dir]);
  return path;
}

/** A new empty file in `dir` named `name`, or by a free name made of it: its path (Ops.create). */
export async function create(ops: Ops, dir: string, name: string): Promise<string> {
  const path = await fresh(dir, name, false, await names(ops, dir), (to) => ops.files.write(to, new Uint8Array(0), 'new'));
  ops.changed([dir]);
  return path;
}

/**
 * One thing a copy or an upload makes: a directory, or a file (a copy's from `from`, an upload's of `file`'s bytes),
 * named `name` in the directory step `up` made (-1: in the destination itself, where its name may be taken).
 */
interface Step {
  up: number;
  name: string;
  dir: boolean;
  from?: string;
  file?: () => Promise<Blob>;
}

/**
 * The tree at `from` as steps: itself (in what step `up` makes, named `as`), then all it holds, directories before what
 * is in them. `whole` (a move's top): EBUSY where something is mounted in it, found before anything is copied (what is
 * mounted is someone's elsewhere, and the move would remove it from there).
 */
async function plan(ops: Ops, from: string, tree: boolean, up: number, out: Step[], check: () => void, as = nameOf(from), whole?: string): Promise<void> {
  check();
  const at = out.push({ up, name: as, dir: tree, from }) - 1;
  if (!tree) return;
  // All it holds, however many: a listing gives so many (Files.page), the next those after its last name.
  for (let after: string | undefined; ; ) {
    const page = await ops.files.list(from, after);
    for (const e of page) {
      // Gone since the directory was read: nothing to take. Anything else the box cannot say is not left behind unsaid.
      if (e.error === 'ENOENT') continue;
      if (e.error) throw failure(e.error, `${join(from, e.name)} cannot be read`);
      if (whole !== undefined && e.mount) throw failure('EBUSY', `${whole} holds a mount at ${join(from, e.name)}`);
      await plan(ops, join(from, e.name), e.type === 'directory', at, out, check, undefined, whole);
    }
    if (page.length < ops.files.page) return;
    after = page[page.length - 1].name;
  }
}

/**
 * Makes what `steps` say, in order, in directory `dest`: those of `dest` itself by free names (`taken`: its names as
 * far as known), the others in the directories their steps made. `file` makes a step's file at a path (EEXIST where
 * the name is taken), and says what it copied (Stamp). `whole` hears of each step of `dest` itself once all that came
 * with it is made (a directory with all it holds): the steps from `first` to `last`, with what `file` said of each.
 * `most`: the names tried for each of `dest` itself (fresh()).
 */
async function carry(ops: Ops, t: Task, check: () => void, dest: string, taken: Set<string>, steps: Step[], file: (step: Step, to: string) => Promise<Stamp | void>, whole?: (first: number, last: number, stamps: (Stamp | void)[]) => Promise<void>, most = TRIES): Promise<void> {
  t.total = steps.length;
  ops.tell(t);
  const made: string[] = [];
  const stamps: (Stamp | void)[] = [];
  let first = 0;
  for (const [i, step] of steps.entries()) {
    try {
      check();
      t.current = step.name;
      t.part = 0;
      ops.tell(t);
      const make = async (to: string): Promise<void> => {
        if (step.dir) await ops.files.mkdir(to);
        else stamps[i] = await file(step, to);
      };
      if (step.up < 0) {
        first = i;
        t.made.push((made[i] = await fresh(dest, step.name, step.dir, taken, make, most)));
      } else await make((made[i] = join(made[step.up], step.name)));
    } catch (err) {
      if (step.up >= 0) t.unfinished = { from: steps[first].from ?? steps[first].name, path: made[first], items: i - first - 1 };
      throw err;
    }
    t.done++;
    t.part = 0;
    if ((steps[i + 1]?.up ?? -1) < 0) {
      await whole?.(first, i, stamps);
      t.finished++;
    }
  }
}

/**
 * Removes where they were the things `steps` from `first` to `last` copied, deepest first: each file only as it was
 * copied (`stamps`), each directory only once it is empty. Not the tree as it is by then: what came into it while it
 * was copied, or changed after, was never copied, and would be lost. What stays fails the task, by name.
 */
async function clear(ops: Ops, steps: Step[], stamps: (Stamp | void)[], first: number, last: number): Promise<void> {
  const left: string[] = [];
  let code = '';
  for (let i = last; i >= first; i--) {
    const { from, dir } = steps[i];
    try {
      await ops.files.remove(from!, dir ? { type: 'directory', size: 0, dev: 0, ino: 0, changes: 0 } : (stamps[i] as Stamp));
    } catch (err) {
      code ||= codeOf(err);
      if (!dir) left.push(from!);
      else {
        // A directory stays for what is in it: what stayed is said already, what came meanwhile is said here.
        const came = (await ops.files.list(from!).catch(() => [])).map((e) => join(from!, e.name)).filter((p) => !left.some((l) => within(l, p)));
        left.push(...(came.length || left.some((l) => within(l, from!)) ? came : [from!]));
      }
    }
  }
  if (left.length) throw failure(code, `left where it was, not moved: ${left.slice(0, 3).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''}`);
}

/**
 * The work of a copy or a move as Ops.transfer() starts it (its task `t`); what it moves out of directories goes into `touched`.
 */
export async function transfer(ops: Ops, t: Task, check: () => void, sources: Source[], dest: string, how: 'copy' | 'move', touched: Set<string>, gone?: (path: string) => void, exact = false): Promise<void> {
  const most = exact ? 1 : TRIES;
  // What a move takes out of the trash takes its info with it, at once: left, it would say where another thing of that name was.
  const out = async (path: string): Promise<void> => {
    if (how === 'move' && dirOf(path) === BIN) await ops.files.unlink(join(INFO, nameOf(path) + SUFFIX)).catch(() => {});
  };
  const over = new Set<string>();
  const finished = (path: string): void => {
    over.add(path);
    gone?.(path);
  };
  const work = async (): Promise<void> => {
    // By what the directories are, whatever links or mounts their paths go through: a directory goes neither into
    // itself nor into what it holds, and what is moved to the directory it is in stays as it is.
    const below = new Map<string, number>();
    const depth = async (dir: string): Promise<number> => below.get(dir) ?? (below.set(dir, await ops.files.within(dest, dir)), below.get(dir)!);
    // (One no longer there goes nowhere: an undo says so of it, and puts back the others.)
    for (const s of sources) if (s.tree && (await depth(s.path).catch((err) => (exact && codeOf(err) === 'ENOENT' ? -1 : Promise.reject(err)))) >= 0) throw failure('EINVAL', `${dest} is inside ${s.path}`);
    const taken = await names(ops, dest);
    const removable = new Map<string, boolean>();
    // What a move cannot rename is copied (planned first, so that the count is there before the first file).
    const steps: Step[] = [];
    for (const s of sources) {
      check();
      const from = dirOf(s.path);
      if (how === 'move') {
        touched.add(from);
        try {
          if ((await depth(from)) !== 0) {
            const to = await fresh(dest, s.as ?? nameOf(s.path), s.tree, taken, (to) => ops.files.rename(s.path, to, s.expect && { expect: s.expect }), most);
            t.made.push(to);
            t.moved.push({ from: s.path, to, tree: s.tree, id: await ops.id(to) });
            await out(s.path);
          }
          t.finished++;
          finished(s.path);
          continue;
        } catch (err) {
          if (codeOf(err) !== 'EXDEV') {
            // An undo puts back what it can: the others it says, each with why.
            if (!exact || err === STOPPED) throw err;
            t.left.push({ name: s.as ?? nameOf(s.path), code: codeOf(err) });
            continue;
          }
        }
        if (!removable.has(from)) removable.set(from, await ops.files.writable(from));
        if (!removable.get(from)) t.kept.push(s.path);
      }
      await plan(ops, s.path, s.tree, -1, steps, check, s.as, how === 'move' ? s.path : undefined);
    }
    await carry(
      ops,
      t,
      check,
      dest,
      taken,
      steps,
      (step, to) => copyFile(ops, step.from!, to, t, check),
      async (first, last, stamps) => {
        const from = steps[first].from!;
        if (how === 'move' && !t.kept.includes(from)) {
          await clear(ops, steps, stamps, first, last);
          const to = t.made[t.made.length - 1];
          t.moved.push({ from, to, tree: steps[first].dir, id: await ops.id(to) });
          await out(from);
        }
        finished(from);
      },
      most,
    );
    if (t.left.length) throw failure(t.left[0].code, `not put back: ${t.left.map((l) => l.name).join(', ')}`);
  };
  try {
    await work();
  } catch (err) {
    // An undo that ended early: what it did not put back, by the name it was to have.
    const said = new Set(t.left.map((l) => l.name));
    if (exact) t.left.push(...sources.map((s) => s.as ?? nameOf(s.path)).filter((n, i) => !over.has(sources[i].path) && !said.has(n)).map((name) => ({ name, code: err === STOPPED ? 'ECANCELED' : codeOf(err) })));
    throw err;
  }
}

/** Puts back what a move took (Task.moved), each where it was by its name there, replacing nothing, and only if it is still that thing. */
export async function moveBack(ops: Ops, moved: Moved[]): Promise<void> {
  for (const dir of new Set(moved.map((m) => dirOf(m.from)))) {
    const back = moved.filter((m) => dirOf(m.from) === dir).map((m): Source => ({ path: m.to, tree: m.tree, as: nameOf(m.from), expect: m.id }));
    await ops.transfer(back, dir, 'move', undefined, true).over;
  }
}

/**
 * Copies file `from` (or a symbolic link, as one) to `to`, which is made new (EEXIST where anything is there), a piece
 * at a time: the task says how far it is, and is stopped between two. Stopped or failed after the first, what was
 * made of it goes: half a file is no file.
 */
async function copyFile(ops: Ops, from: string, to: string, t: Task, check: () => void): Promise<Stamp> {
  // What it was as the copy began: what it is when it is removed, if it is (a move), or it changed meanwhile.
  const began = await ops.files.copy(from, to, 0, ops.piece);
  let size = began.size;
  try {
    for (let at = ops.piece; at < size; at += ops.piece) {
      t.part = at / size;
      ops.tell(t);
      check();
      size = (await ops.files.copy(from, to, at, ops.piece)).size;
    }
  } catch (err) {
    await ops.files.remove(to).catch(() => {});
    throw err;
  }
  return began;
}

/** Removes `paths`, directories with all they hold (Ops.remove()). */
export async function removeAll(ops: Ops, t: Task, check: () => void, paths: string[]): Promise<void> {
  t.total = paths.length;
  for (const p of paths) {
    check();
    t.current = nameOf(p);
    ops.tell(t);
    await ops.files.remove(p);
    t.done++;
    t.finished++;
  }
}

/** What comes from outside as what is read of it as it goes in: a file's bytes, a folder's entries. */
const incoming = (e: Outside): Incoming =>
  e instanceof Blob
    ? { name: e.name, file: async () => e }
    : !('isDirectory' in e)
      ? e
      : e.isDirectory
        ? { name: e.name, children: async () => (await entriesOf(e as FileSystemDirectoryEntry)).map(incoming) }
        : { name: e.name, file: () => new Promise<Blob>((resolve, reject) => (e as FileSystemFileEntry).file(resolve, reject)) };

/** Puts `outside` into directory `dest` (Ops.upload()). */
export async function upload(ops: Ops, t: Task, check: () => void, outside: Outside[], dest: string): Promise<void> {
  const taken = await names(ops, dest);
  const steps: Step[] = [];
  const walk = async (list: Incoming[], up: number): Promise<void> => {
    for (const i of list) {
      check();
      if (badName(i.name)) throw failure('EINVAL', `not a file name: ${JSON.stringify(i.name.slice(0, 80))}`);
      const at = steps.push({ up, name: i.name, dir: !i.file, file: i.file }) - 1;
      if (!i.file) await walk((await i.children?.()) ?? [], at);
    }
  };
  await walk(outside.map(incoming), -1);
  await carry(ops, t, check, dest, taken, steps, async (step, to) => writeNew(ops, to, await step.file!(), t, check));
}

/** Writes `blob` as new file `path` (EEXIST where anything is there), a piece at a time. Stopped or failed after the first, what was written goes. */
async function writeNew(ops: Ops, path: string, blob: Blob, t: Task, check: () => void): Promise<void> {
  let made = false;
  try {
    for (let at = 0; at === 0 || at < blob.size; at += CHUNK) {
      check();
      await ops.files.write(path, new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), at === 0 ? 'new' : 'append');
      made = true;
      t.part = blob.size ? Math.min(1, (at + CHUNK) / blob.size) : 1;
      if (blob.size > CHUNK) ops.tell(t);
    }
  } catch (err) {
    if (made) await ops.files.remove(path).catch(() => {});
    throw err;
  }
}

/** Reads `sources` out of the box, one after another (Ops.download()). */
export async function download(ops: Ops, t: Task, check: () => void, sources: { path: string; size: number }[], to: ((blob: Blob, name: string) => void) | HTMLElement): Promise<void> {
  const save =
    typeof to === 'function'
      ? to
      : (blob: Blob, as: string): void => {
          const url = URL.createObjectURL(blob);
          const a = to.ownerDocument.createElement('a');
          a.href = url;
          a.download = as;
          to.append(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        };
  t.total = sources.length;
  for (const s of sources) {
    check();
    t.current = nameOf(s.path);
    t.part = 0;
    ops.tell(t);
    const blob = await ops.files.blob(s.path, 'application/octet-stream', (bytes) => {
      t.part = s.size ? Math.min(1, bytes / s.size) : 0;
      if (s.size > CHUNK) ops.tell(t);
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
    t.finished++;
  }
  t.part = 0;
}

// --- the Recycle Bin's (trash.ts) ---

const enc = new TextEncoder();

/**
 * The file system a thing has to be on to go into the trash: the trash's; where it is not there yet, that of the
 * nearest directory above it that is (where it would be made). Null: none can be said.
 */
async function devOf(trash: Trash): Promise<number | null> {
  for (let p = BIN; ; p = dirOf(p)) {
    try {
      return (await trash.h.files.stat(p)).dev;
    } catch (err) {
      if (p === '/' || (codeOf(err) !== 'ENOENT' && codeOf(err) !== 'ENOTDIR')) return null;
    }
  }
}

/** Makes the trash where it is not there yet: the user's alone (0700). */
async function make(trash: Trash): Promise<void> {
  for (const d of [TRASH, BIN, INFO]) {
    try {
      await trash.h.files.mkdir(d, { parents: d === TRASH, mode: 0o700 });
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') throw err;
      // There already: as a directory (followed, a link to one too) that can be changed, or it is no trash to use.
      if ((await trash.h.files.stat(d)).type !== 'directory') throw new Error(`ENOTDIR: ${d} is not a directory`);
    }
  }
  for (const d of [BIN, INFO]) if (!(await trash.h.files.writable(d))) throw new Error(`EROFS: ${d} cannot be changed`);
}

/**
 * The names in directory `dir` (those of info files without their suffix), all of them; `strict`: a page that cannot
 * be listed fails it (else those listed so far: which to try first, no more).
 */
async function namesIn(trash: Trash, dir: string, strip = '', strict = false): Promise<string[]> {
  const out: string[] = [];
  for (let after: string | undefined; ; ) {
    const page = await trash.h.files.list(dir, after).catch((err) => (strict ? Promise.reject(err) : []));
    for (const e of page) if (e.name.endsWith(strip)) out.push(e.name.slice(0, e.name.length - strip.length));
    if (page.length < trash.h.files.page) return out;
    after = page[page.length - 1].name;
  }
}

/** The work of Trash.remove(): which go into the trash, which for good (asked first), and starting both. */
export async function deleteItems(trash: Trash, items: Doomed[], forGood: boolean, at?: number): Promise<void> {
  const w = opWords(trash.h.lang);
  const from = items.filter((i) => i.entry);
  if (!from.length) return;
  let bin: Doomed[] = [];
  const rest: Doomed[] = [];
  let why = '';
  if (forGood) rest.push(...from);
  else {
    const dev = await devOf(trash);
    for (const i of from) {
      const said = i.trashed || within(i.path, TRASH) ? w.trash.inside : within(TRASH, i.path) ? w.trash.holds : dev === null || i.entry!.dev !== dev ? w.trash.notHere : '';
      if (said) rest.push(i);
      else bin.push(i);
      why ||= said;
    }
    if (bin.length) {
      try {
        await make(trash);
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
      const busy = await trash.h.files.unmounted(i.path).then(
        () => '',
        (err) => (codeOf(err) === 'EBUSY' ? mountedText(w, String((err as Error).message), 'delete') : ''),
      );
      if (busy) return trash.h.say(busy);
    }
    const text = rest.length === 1 ? fill(w.deleteOne, { name: rest[0].name }) : fill(w.deleteMany, { n: rest.length });
    if (why === w.trash.inside && rest.length === 1) why = w.trash.insideOne;
    if (!(await trash.h.confirm(text, why ? `${why}${w.deleteNote}` : w.deleteNote, trash.h.words.remove))) return;
  }
  // Each as it was listed: what its undo takes back (no stat of each once it is in: the listing gave which it is).
  if (bin.length) putAll(trash, bin.map((i) => ({ path: i.path, tree: i.entry!.type === 'directory', expect: idOf(i.entry!) })), at);
  if (!rest.length) return;
  const own = rest.filter((i) => within(i.path, BIN) && dirOf(i.path) === BIN);
  if (own.length) purgeAll(trash, own.map((i) => nameOf(i.path)));
  const others = rest.filter((i) => !own.includes(i));
  if (others.length) trash.h.ops.remove(others.map((i) => i.path));
}

/**
 * Puts `sources` into the trash, one after another, each by a rename that replaces nothing: its info first (a name
 * free in both directories: "name (2)" where it is taken), then itself. Where the rename fails (another file system
 * after all: EXDEV), its info goes and the task fails, the thing where it was. Can be undone (it is restored).
 */
function putAll(trash: Trash, sources: Source[], at?: number): Task {
  const done: InBin[] = [];
  const { ops } = trash.h;
  const t = ops.run('trash', nameOf(sources[0].path), sources.length, undefined, new Set([...sources.map((s) => dirOf(s.path)), BIN]), (t, check) => put(trash, t, check, sources, done));
  t.undoable = true;
  void t.over.then(() => {
    if (done.length) ops.did({ kind: 'trash', count: done.length, undo: () => restoreAll(trash, done, true).over, bin: done.map((d) => d.name) }, at ?? t.id);
  });
  return t;
}

/** The work of putAll(): each of `sources` in, by a free name; what went in, in `done`. */
async function put(trash: Trash, t: Task, check: () => void, sources: Source[], done: InBin[]): Promise<void> {
  const { ops, files } = trash.h;
  t.total = sources.length;
  const taken = new Set([...(await namesIn(trash, BIN)), ...(await namesIn(trash, INFO, SUFFIX))]);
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
      trash.putting.add(name);
      try {
        await files.rename(s.path, join(BIN, name), { whole: true, expect: s.expect });
      } catch (err) {
        await files.unlink(join(INFO, name + SUFFIX)).catch(() => {});
        if (codeOf(err) === 'EEXIST' && tries < TRIES) continue;
        throw codeOf(err) === 'EXDEV' ? new Error(`EXDEV: ${opWords(trash.h.lang).trash.otherDisk} ${s.path}`) : err;
      } finally {
        trash.putting.delete(name);
      }
      done.push({ name, origin: s.path, tree: s.tree, id: s.expect ?? (await ops.id(join(BIN, name))) });
      break;
    }
    t.done++;
    t.finished++;
  }
}

/**
 * Puts things of the trash (by their names there) back where they were, making the directories that are no longer
 * there; by a rename that replaces nothing: where the name is taken, "name (2)" (said once it is done), or, `exact`
 * (an undo), a failure. Their info files go after them.
 */
export function restoreAll(trash: Trash, list: InBin[], exact = false): Task {
  const { ops } = trash.h;
  const t = ops.run('restore', nameOf(list[0]?.origin ?? ''), list.length, undefined, new Set([BIN, ...list.map((x) => dirOf(x.origin))]), (t, check) => restore(trash, t, check, list, exact));
  t.undo = exact;
  return t;
}

/** Restores those of `items` (of the trash, which only a file window shows) whose place is known; of the others, says how many could not be. */
export function restoreItems(trash: Trash, items: Item[]): void {
  const known = items.filter((i) => i.trashed?.origin);
  if (known.length) restoreAll(trash, known.map((i) => ({ name: nameOf(i.path), origin: i.trashed!.origin!, tree: i.entry?.type === 'directory' })));
  if (known.length < items.length) trash.h.say(fill(opWords(trash.h.lang).trash.unknownLeft, { n: items.length - known.length }));
}

/** Removes things of the trash for good, by their names there: each, then its info; one that is no longer there is passed over (its info too). */
export function purgeAll(trash: Trash, names: string[]): Task {
  const purged = new Set<string>();
  const { ops } = trash.h;
  const t = ops.run('delete', names[0] ?? '', names.length, undefined, new Set([BIN]), (t, check) => purge(trash, t, check, names, purged));
  // What went for good can no longer be restored: the steps that put only that in are no steps.
  void t.over.then(() => ops.forget(purged));
  return t;
}

/** The work of restoreAll(): each back where it was (`exact`: by its own name or not at all); those renamed, said. */
async function restore(trash: Trash, t: Task, check: () => void, list: InBin[], exact: boolean): Promise<void> {
  const renamed: { name: string; to: string }[] = [];
  const { ops, files } = trash.h;
  t.total = list.length;
  for (const x of list) {
    check();
    t.current = nameOf(x.origin);
    ops.tell(t);
    try {
      const dir = dirOf(x.origin);
      await files.mkdir(dir, { parents: true });
      const to = await fresh(dir, nameOf(x.origin), x.tree, new Set(), (to) => files.rename(join(BIN, x.name), to, x.id && { expect: x.id }), exact ? 1 : TRIES);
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
  // Those put back by another name, said (with the others not put back, if any).
  if (renamed.length) trash.h.say(renamed.length === 1 ? fill(opWords(trash.h.lang).trash.restoredAs, renamed[0]) : fill(opWords(trash.h.lang).trash.restoredMany, { n: renamed.length }));
  if (t.left.length) throw new Error(`${t.left[0].code}: not restored: ${t.left.map((l) => l.name).join(', ')}`);
}

/** The work of purgeAll(): each for good, then its info; those done, in `purged`. */
async function purge(trash: Trash, t: Task, check: () => void, names: string[], purged: Set<string>): Promise<void> {
  t.total = names.length;
  for (const name of names) {
    check();
    t.current = name;
    trash.h.ops.tell(t);
    const gone = await trash.h.files.remove(join(BIN, name)).then(
      () => true,
      (err) => (codeOf(err) === 'ENOENT' ? false : Promise.reject(err)),
    );
    if (gone) await trash.h.files.unlink(join(INFO, name + SUFFIX)).catch(() => {});
    purged.add(name);
    t.done++;
    t.finished++;
  }
}

/**
 * Empties the trash, asked first (how many it holds): what it held when asked, and no more (what comes in after that
 * stays); what is not done can be stopped. Null: not asked, or said no.
 */
export async function empty(trash: Trash): Promise<Task | null> {
  const w = opWords(trash.h.lang);
  let names: string[];
  try {
    names = await namesIn(trash, BIN, '', true);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return null;
    trash.h.say(fill(w.trash.emptyFailed, { error: String((err as Error)?.message ?? err) }));
    return null;
  }
  if (!names.length || !(await trash.h.confirm(names.length === 1 ? w.trash.emptyAskOne : fill(w.trash.emptyAsk, { n: names.length }), w.deleteNote, trash.h.words.remove))) return null;
  return purgeAll(trash, names);
}
