// Mounts that reach the same directory: one mounted at two places, or one and a directory inside it
// (docs/local-dir.md, 同一个目录挂在两处). Each mount is a file system of its own to the box (its own tree and
// caches, read-only or in need of a grant on its own), so nothing told a program that a file reached by one is
// the one reached by another: cp and mv onto the file itself, at the other mount, emptied or removed it. Mounts
// that overlap are put in one group (DirGroup), in which a file has one identity whichever of them reaches it:
// a full box's device and inode number (kernel/fs/extfs.ts), a lite box's FsStat.identity (lite/dirfs.ts).
// What each knows of the tree stays its own, so what the box changes through one, the others are told
// (DirGroup.others()) and ask the storage of again.
//
// Whoever holds the handles tells which directories overlap (isSameEntry(), resolve()): the kernel those it has
// (the browser's, cloned into its worker; any under Node; a directory of the host by its real path), the page
// those it serves the box (ServedDirs: in a frame, of the embedder's own, a lite box's), saying so as it mounts one.

import type { DirHandleLike } from './dir-access.ts';

/** How a directory lies to another: `names` from the other down to it ([]: the same one), or (`holds`) from it down to the other. */
export interface DirOverlap {
  names: string[];
  holds: boolean;
}

/** How a directory the page serves lies to another it serves, by the key it gave that one (ServedDirs). */
export interface KeyedOverlap extends DirOverlap {
  key: number;
}

const SAME: DirOverlap = { names: [], holds: false };

/** `v` if it is names of a path (none of them "", "." or ".."), null otherwise. */
function pathNames(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((n) => typeof n === 'string' && n !== '' && n !== '.' && n !== '..' && !/[/\\\0]/.test(n)) ? v : null;
}

/** What the page said of another directory it serves (MountSource's `overlaps`), if it is one. */
export function keyedOverlap(v: unknown): KeyedOverlap | null {
  const o = v as Partial<KeyedOverlap> | null;
  const names = pathNames(o?.names);
  return names && typeof o?.key === 'number' ? { key: o.key, names, holds: o.holds === true && names.length > 0 } : null;
}

/**
 * How `handle`'s directory lies to `other`'s, as their isSameEntry() and resolve() say (FileSystemHandle's);
 * null where neither is in the other, or they cannot tell: without these, a handle is the same as itself only.
 * What they throw counts as no.
 */
export async function dirOverlap(handle: DirHandleLike, other: DirHandleLike): Promise<DirOverlap | null> {
  if (handle === other) return SAME;
  const ask = async (fn: () => Promise<unknown> | undefined): Promise<unknown> => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  if ((await ask(() => handle.isSameEntry?.(other))) === true) return SAME;
  const below = pathNames(await ask(() => other.resolve?.(handle)));
  if (below) return { names: below, holds: false };
  const above = pathNames(await ask(() => handle.resolve?.(other)));
  return above && { names: above, holds: above.length > 0 };
}

/** How directory `path` lies to `other` (absolute paths of the host, their links resolved). */
export function pathOverlap(path: string, other: string): DirOverlap | null {
  const a = path.split(/[\\/]/).filter((n) => n !== '');
  const b = other.split(/[\\/]/).filter((n) => n !== '');
  const under = (p: string[], q: string[]): boolean => p.length <= q.length && p.every((n, i) => n === q[i]);
  if (under(b, a)) return { names: a.slice(b.length), holds: false };
  return under(a, b) ? { names: b.slice(a.length), holds: true } : null;
}

/**
 * The directories a page serves its box (in a frame, the embedder's own handles, a lite box's), each under a key:
 * as the box mounts one, it hears how it lies to those it has (KeyedOverlap). One mount at a time, so that each
 * is told of every one before it.
 */
export class ServedDirs {
  private readonly dirs = new Map<number, DirHandleLike>();
  private nextKey = 1;
  private turn: Promise<unknown> = Promise.resolve();

  /** Runs `mount` with `handle`'s key and how it lies to each directory served now; it is served until forget(), or `mount` fails. */
  add<T>(handle: DirHandleLike, mount: (key: number, overlaps: KeyedOverlap[]) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const overlaps: KeyedOverlap[] = [];
      for (const [key, other] of this.dirs) {
        const o = await dirOverlap(handle, other);
        if (o) overlaps.push({ key, ...o });
      }
      const key = this.nextKey++;
      this.dirs.set(key, handle);
      try {
        return await mount(key, overlaps);
      } catch (err) {
        this.dirs.delete(key);
        throw err;
      }
    };
    const p = this.turn.then(run, run);
    this.turn = p.catch(() => {});
    return p;
  }

  /** The directory under `key` is not served any more. */
  forget(key: number): void {
    this.dirs.delete(key);
  }
}

/** A path a group has given a number: what is below it, by name. */
interface Slot {
  ino?: number;
  kids?: Map<string, Slot>;
}

/**
 * Mounts that overlap (members), each with where its root is: names from the group's top, the highest directory
 * one of them reaches. `id` stands for theirs (a full box's device number). The numbers: one for each path a
 * member asks of (ino()), which moves with the file there (moved()) and goes with it (removed()).
 */
export class DirGroup<M> {
  readonly id: number;
  private readonly at = new Map<M, string[]>();
  private top: Slot = {};
  private next: number;

  /** `first` alone, with the numbers it has given (`numbers`: by path from its root; `next`, above all it gave). */
  constructor(id: number, first: M, numbers: Iterable<[string[], number]> = [], next = 1) {
    this.id = id;
    this.next = next;
    this.at.set(first, []);
    for (const [path, ino] of numbers) {
      this.slot(path, true)!.ino = ino;
      if (ino >= this.next) this.next = ino + 1;
    }
  }

  /** The mounts in it. */
  members(): M[] {
    return [...this.at.keys()];
  }

  /** `names` below `member`'s root, from the group's top; null if it is no member. */
  path(member: M, names: string[]): string[] | null {
    const at = this.at.get(member);
    return at ? [...at, ...names] : null;
  }

  /**
   * The other members that reach what is at `names` below `member`'s root, each with its names below that one's
   * root ([] for that root itself, and for what holds it): what one of them changes, the others are told
   * (kernel/fs/extfs.ts, lite/dirfs.ts), since each keeps what it knows of the tree to itself.
   */
  others(member: M, names: string[]): { member: M; names: string[] }[] {
    const at = this.path(member, names);
    const out: { member: M; names: string[] }[] = [];
    for (const [m, root] of at ? this.at : []) {
      if (m !== member && root.slice(0, at!.length).every((name, i) => name === at![i])) out.push({ member: m, names: at!.slice(root.length) });
    }
    return out;
  }

  /** The number of what is at `names` below `member`'s root: the one given there, or a new one. */
  ino(member: M, names: string[]): number | null {
    const path = this.path(member, names);
    if (!path) return null;
    const s = this.slot(path, true)!;
    return (s.ino ??= this.next++);
  }

  /** A number no path has. */
  fresh(): number {
    return this.next++;
  }

  /** What was at `from` (below `member`'s root) is at `to` now, with all below it; what was at `to` is gone. */
  moved(member: M, from: string[], to: string[]): void {
    const src = this.path(member, from);
    const dst = this.path(member, to);
    if (!src?.length || !dst?.length) return;
    const up = this.slot(src.slice(0, -1), false);
    const s = up?.kids?.get(src[src.length - 1]);
    up?.kids?.delete(src[src.length - 1]);
    const there = this.slot(dst.slice(0, -1), true)!;
    if (s) (there.kids ??= new Map()).set(dst[dst.length - 1], s);
    else there.kids?.delete(dst[dst.length - 1]);
  }

  /** What was at `names` below `member`'s root is gone, with all below it. */
  removed(member: M, names: string[]): void {
    const path = this.path(member, names);
    if (path?.length) this.slot(path.slice(0, -1), false)?.kids?.delete(path[path.length - 1]);
  }

  /** `member` joins: it lies `o` to `other`, a member (the top moves up if it is above it). */
  add(member: M, other: M, o: DirOverlap): void {
    this.at.set(member, this.locate(this.at.get(other)!, o));
  }

  /**
   * Takes in `group`'s members, given this group's numbers (new ones but where it has one there already):
   * `member` (of this group) lies `o` to `other` (of that one). Returns them.
   */
  absorb(group: DirGroup<M>, member: M, other: M, o: DirOverlap): M[] {
    const there = this.locate(this.at.get(member)!, { names: o.names, holds: !o.holds });
    const top = this.locate(there, { names: group.at.get(other)!, holds: true });
    const graft = (s: Slot, path: string[]): void => {
      if (s.ino !== undefined) this.slot(path, true)!.ino ??= this.next++;
      for (const [name, kid] of s.kids ?? []) graft(kid, [...path, name]);
    };
    graft(group.top, top);
    for (const [m, at] of group.at) this.at.set(m, [...top, ...at]);
    return [...group.at.keys()];
  }

  /** `member` is unmounted. */
  leave(member: M): void {
    this.at.delete(member);
  }

  /** Where what lies `o` to `anchor` (a place in this group) is, from the top: the top moves up first if it is above. */
  private locate(anchor: string[], o: DirOverlap): string[] {
    if (!o.holds) return [...anchor, ...o.names];
    const up = o.names.length;
    if (up > anchor.length) {
      const above = o.names.slice(0, up - anchor.length);
      for (const [m, at] of this.at) this.at.set(m, [...above, ...at]);
      for (let i = above.length - 1; i >= 0; i--) this.top = { kids: new Map([[above[i], this.top]]) };
      anchor = [...above, ...anchor];
    }
    return anchor.slice(0, anchor.length - up);
  }

  private slot(path: string[], make: boolean): Slot | null {
    let s = this.top;
    for (const name of path) {
      let kid = s.kids?.get(name);
      if (!kid) {
        if (!make) return null;
        (s.kids ??= new Map()).set(name, (kid = {}));
      }
      s = kid;
    }
    return s;
  }
}

/**
 * Puts `member`, being mounted, in one group with each of `found` (and how it lies to that one), merging their
 * groups: `groupOf` gives a member's, making one for a mount alone. Returns the group and the members that came
 * into it from another (whose identities change), or null if `found` is empty.
 */
export function joinGroups<M>(member: M, found: { other: M; overlap: DirOverlap }[], groupOf: (m: M) => DirGroup<M>): { group: DirGroup<M>; moved: M[] } | null {
  let group: DirGroup<M> | null = null;
  const moved: M[] = [];
  for (const { other, overlap } of found) {
    const g = groupOf(other);
    if (!group) {
      g.add(member, other, overlap);
      group = g;
    } else if (g !== group) moved.push(...group.absorb(g, member, other, overlap));
  }
  return group && { group, moved };
}
