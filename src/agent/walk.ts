// Walking a directory tree in a box the way a code search does: hidden
// entries and .git left out, .gitignore files obeyed (theirs and those of
// the directories above, up to the repository's root), node_modules skipped
// even without one. Directories are read several at a time; entries come out
// in a fixed order (level by level, sorted), so results do not depend on timing.

import ignore, { type Ignore } from 'ignore';
import type { FileStat, H5Box } from '../api/h5box.ts';

/** What walking a tree reads of a box (a full or a lite one). */
type TreeBox = Pick<H5Box, 'exists' | 'readDirectory' | 'readFile'>;

export interface WalkOptions {
  /** Hidden files and directories (names starting with "."), .git still excepted. Default false. */
  hidden?: boolean;
  /** Neither obey .gitignore files nor skip node_modules. Default false. */
  noIgnore?: boolean;
  /** Directory names never walked into (default .git and node_modules; noIgnore keeps only .git). */
  skip?: ReadonlySet<string>;
  /** Directories read at once. Default 16. */
  concurrency?: number;
}

export type EntryType = FileStat['type'];

interface Rules {
  dir: string;
  ig: Ignore;
}

/** Trees no walk enters: the kernel's views of itself. */
export const VIRTUAL = new Set(['/proc', '/sys', '/dev']);
export const DEFAULT_SKIP: ReadonlySet<string> = new Set(['.git', 'node_modules']);

/** How long walking or matching keeps the thread before it lets the event loop run (timers, input, painting). */
const SLICE_MS = 50;

/**
 * A new macrotask, not a timer: a hidden page runs timers at most once a
 * second (Chromium, after five minutes hidden, once a minute), and a page
 * serving its box to a remote agent is often hidden. setImmediate where there
 * is one (Node), else a message on a channel of its own, closed once it has
 * come (an open port keeps some hosts running). As src/nodejs/host.ts's hop and
 * the kernel's yieldMacrotask do; neither is the public API this layer uses.
 */
function macrotask(): Promise<void> {
  return new Promise((resolve) => {
    const immediate = (globalThis as { setImmediate?: (cb: () => void) => unknown }).setImmediate;
    if (typeof immediate === 'function') return void immediate(resolve);
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => (port1.close(), resolve());
    port2.postMessage(null);
  });
}

/**
 * A pause for the event loop once the caller has had the thread SLICE_MS
 * since the last one, else null: on a page, a search's callbacks would
 * otherwise run back to back on resolved promises alone.
 */
function breather(): () => Promise<void> | null {
  let since = performance.now();
  return () => (performance.now() - since < SLICE_MS ? null : macrotask().then(() => void (since = performance.now())));
}

const parentOf = (p: string): string => (p.lastIndexOf('/') > 0 ? p.slice(0, p.lastIndexOf('/')) : '/');
const join = (dir: string, name: string): string => (dir === '/' ? `/${name}` : `${dir}/${name}`);

/** Whether `path` is ignored by the rules of the directories above it (the deepest file decides). */
function ignored(rules: readonly Rules[], path: string, isDir: boolean): boolean {
  let out = false;
  for (const r of rules) {
    const prefix = r.dir === '/' ? '/' : `${r.dir}/`;
    if (!path.startsWith(prefix)) continue;
    const t = r.ig.test(path.slice(prefix.length) + (isDir ? '/' : ''));
    if (t.ignored) out = true;
    else if (t.unignored) out = false;
  }
  return out;
}

async function loadRules(box: TreeBox, dir: string): Promise<Rules | null> {
  const text = await box.readFile(join(dir, '.gitignore'), 'utf-8').catch(() => '');
  return text.trim() ? { dir, ig: ignore().add(text) } : null;
}

/**
 * The .gitignore rules that apply to `root` from the directories above it:
 * those from the repository's root (the nearest directory above with a .git)
 * down. None if `root` is not in a repository, or is itself ignored (a path
 * asked for by name is searched).
 */
async function rulesAbove(box: TreeBox, root: string): Promise<Rules[]> {
  const above: string[] = [];
  let repo: string | null = null;
  for (let d = root; ; d = parentOf(d)) {
    if (d !== root) above.unshift(d);
    if (await box.exists(join(d, '.git'))) {
      repo = d;
      break;
    }
    if (d === '/') break;
  }
  if (repo === null || repo === root) return [];
  const rules = (await Promise.all(above.slice(above.indexOf(repo)).map((d) => loadRules(box, d)))).filter((r): r is Rules => r !== null);
  return ignored(rules, root, true) ? [] : rules;
}

/**
 * Calls `visit` for each entry below `root` (not into symbolic links or the
 * skipped and ignored directories); `visit` returning false ends the walk.
 */
export async function walk(box: TreeBox, root: string, options: WalkOptions, visit: (path: string, type: EntryType) => boolean | void): Promise<void> {
  const skip = options.skip ?? (options.noIgnore ? new Set(['.git']) : DEFAULT_SKIP);
  const concurrency = options.concurrency ?? 16;
  const read = async (dir: string, rules: Rules[]) => {
    let names: { name: string; type: EntryType }[];
    try {
      names = await box.readDirectory(dir);
    } catch {
      return { rules, entries: [] }; // unreadable: left out
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (!options.noIgnore && names.some((e) => e.name === '.gitignore')) {
      const own = await loadRules(box, dir);
      if (own) rules = [...rules, own];
    }
    const entries = names
      .filter((e) => (options.hidden || !e.name.startsWith('.')) && !(e.type === 'directory' && skip.has(e.name)))
      .map((e) => ({ path: join(dir, e.name), type: e.type }))
      .filter((e) => options.noIgnore || !ignored(rules, e.path, e.type === 'directory'));
    return { rules, entries };
  };

  let level: { dir: string; rules: Rules[] }[] = [{ dir: root, rules: options.noIgnore ? [] : await rulesAbove(box, root) }];
  const breathe = breather();
  while (level.length) {
    const next: typeof level = [];
    for (let i = 0; i < level.length; i += concurrency) {
      const batch = await Promise.all(level.slice(i, i + concurrency).map((d) => read(d.dir, d.rules)));
      for (const { rules, entries } of batch) {
        for (const e of entries) {
          if (visit(e.path, e.type) === false) return;
          if (e.type === 'directory' && !VIRTUAL.has(e.path)) next.push({ dir: e.path, rules });
          const pause = breathe();
          if (pause) await pause;
        }
      }
    }
    level = next;
  }
}

/**
 * Runs `work` on each item with up to `concurrency` at once, and hands the
 * results to `take` in the items' order; `take` returning false stops it.
 */
export async function ordered<T, R>(items: readonly T[], concurrency: number, work: (item: T) => Promise<R>, take: (result: R, item: T) => boolean | void): Promise<void> {
  const pending: Promise<R>[] = [];
  let started = 0;
  const fill = () => {
    while (started < items.length && pending.length < concurrency) pending.push(work(items[started++]));
  };
  fill();
  const breathe = breather();
  for (let i = 0; i < items.length; i++) {
    const r = await pending.shift()!;
    if (take(r, items[i]) === false) return;
    fill();
    const pause = breathe();
    if (pause) await pause;
  }
}
