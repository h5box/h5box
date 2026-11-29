// A page's files: what the screen asks for the desktop's own views (display op `files`: the desktop and the file
// windows, docs/desktop.md 文件窗口), once the display said a desktop is shown. The page has what
// a program of the box's root has, its changes are the kernel's own (pid 0 in the audit record, docs/audit.md) and
// count towards the box's limits as any; a mount whose changes need a grant (docs/local-dir.md) it reads but does not
// change (EROFS): it acts with pageCred(), which holds no grant, so the VFS refuses there what it refuses a process
// without one, however the path leads there.
// Nothing is held between calls: a large file is read and written in pieces of at most CHUNK bytes, copied in pieces of
// at most PIECE_MAX, a large directory listed LIST_MAX entries a call; each call opens what it needs again, so that a
// page that goes away leaves nothing open.

import * as A from '../shared/abi.ts';
import { E, errnoName, KError, Restart, restarting } from '../shared/errno.ts';
import type { KStat } from '../shared/kcalls.ts';
import { ExtFile, storageWorkOf } from './fs/extfs.ts';
import type { File, Path } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import { MemFile } from './fs/memfs.ts';
import type { Vfs } from './fs/vfs.ts';
import type { Kernel } from './kernel.ts';
import { pageCred, type FsContext } from './task.ts';

/** The most bytes one read or write moves. */
const CHUNK = 1 << 20;
/** The longest path taken (PATH_MAX). */
const PATH_MAX = 4096;
/** The most entries one list() gives: the rest of a directory is asked for after the last name given. */
const LIST_MAX = 10_000;
/** The most bytes one piece of a copy in pieces has. */
const PIECE_MAX = 64 << 20;
/** The most bytes save() puts in a file at once (a text the desktop's notepad holds, docs/desktop.md 记事本). */
const SAVE_MAX = 8 << 20;

/** A file as the page sees it (list(), stat()). */
export interface PageFileEntry {
  name: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  /** Permission bits. */
  mode: number;
  mtimeMs: number;
  /** The file system it is on (st_dev): two of one number are renamed into one another, others copied (EXDEV). */
  dev: number;
  /** Its inode number: with `dev` and `type`, which thing it is (PageId). */
  ino: number;
  /** A listing's: something is mounted on it (a move that would copy it takes it whole or not at all: EBUSY). */
  mount?: true;
  /** A symbolic link's: what it points to, and what that is ('missing': nothing). */
  target?: string;
  targetType?: 'file' | 'directory' | 'other' | 'missing';
  /** Why nothing could be said of it (the errno's name: 'ENAMETOOLONG'); its other fields say nothing then. */
  error?: string;
}

function typeOf(mode: number): PageFileEntry['type'] {
  const t = mode & A.S_IFMT;
  return t === A.S_IFREG ? 'file' : t === A.S_IFDIR ? 'directory' : t === A.S_IFLNK ? 'symlink' : 'other';
}

/** `path` if it is one the page may name: absolute, without NUL, not too long (EINVAL, ENAMETOOLONG otherwise). */
function pathArg(what: string, path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) throw new KError(E.INVAL, `${what}: not an absolute path`);
  if (path.length > PATH_MAX) throw new KError(E.NAMETOOLONG, `${what}: longer than ${PATH_MAX}`);
  return path;
}

function count(what: string, n: unknown, max: number): number {
  if (n === undefined) return 0;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0 || n > max) throw new KError(E.INVAL, `${what}: not a whole number from 0 to ${max}`);
  return n;
}

function options(o: unknown): Record<string, unknown> {
  if (o === undefined || o === null) return {};
  if (typeof o !== 'object' || Array.isArray(o)) throw new KError(E.INVAL, 'options: not an object');
  return o as Record<string, unknown>;
}

/**
 * What a file was when a copy of it was made (copy() in pieces gives it): its type, size, device and inode number, and
 * how many times its content had changed (Inode.modCount; not its time, which a storage may give anew without any change).
 */
export interface PageStamp {
  type: PageFileEntry['type'];
  size: number;
  dev: number;
  ino: number;
  changes: number;
}

const sameStamp = (a: PageStamp, b: PageStamp): boolean => a.type === b.type && a.size === b.size && a.dev === b.dev && a.ino === b.ino && a.changes === b.changes;

function stampArg(v: unknown): PageStamp {
  const o = options(v);
  const types: unknown[] = ['file', 'directory', 'symlink', 'other'];
  if (!types.includes(o.type) || ![o.size, o.dev, o.ino, o.changes].every((n) => typeof n === 'number')) throw new KError(E.INVAL, 'expect: not a type, size, dev, ino and changes');
  return { type: o.type as PageStamp['type'], size: o.size as number, dev: o.dev as number, ino: o.ino as number, changes: o.changes as number };
}

/** Whose a file save() makes anew is, and its permission bits (those of the one that was there, load() gives them). */
export interface PageOwner {
  mode: number;
  uid: number;
  gid: number;
}

function ownerArg(o: Record<string, unknown>): PageOwner | undefined {
  if (o.mode === undefined && o.uid === undefined && o.gid === undefined) return undefined;
  const ids = [o.uid, o.gid].map((n) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0xfffffffe ? n : -1));
  if (typeof o.mode !== 'number' || !Number.isInteger(o.mode) || o.mode < 0 || o.mode > 0o777 || ids.includes(-1)) throw new KError(E.INVAL, 'mode, uid and gid: permission bits (0 to 0777) and two ids, all three');
  return { mode: o.mode, uid: ids[0], gid: ids[1] };
}

/** Which thing a path names (its own, not what a link of it points to): what a rename with `expect` takes only if it is still there. */
export interface PageId {
  type: PageFileEntry['type'];
  dev: number;
  ino: number;
}

function idArg(v: unknown): PageId {
  const o = options(v);
  const types: unknown[] = ['file', 'directory', 'symlink', 'other'];
  if (!types.includes(o.type) || ![o.dev, o.ino].every((n) => typeof n === 'number')) throw new KError(E.INVAL, 'expect: not a type, dev and ino');
  return { type: o.type as PageId['type'], dev: o.dev as number, ino: o.ino as number };
}

function flag(o: Record<string, unknown>, name: string): boolean {
  const v = o[name];
  if (v !== undefined && typeof v !== 'boolean') throw new KError(E.INVAL, `${name}: not true or false`);
  return v === true;
}

/**
 * One step of a call that makes several changes (copy): run again alone when it throws a Restart (shared/errno.ts),
 * which a step throws before it changes anything. Left to the call's own restarting(), the whole call would run again
 * from the start, over what its earlier steps made (EEXIST, and half a copy left).
 */
function step<T>(fn: () => T | Promise<T>): Promise<T> {
  return Promise.resolve(restarting(fn));
}

/** The page's files of kernel `k`. */
export class PageFiles {
  private readonly vfs: Vfs;
  private readonly ctx: FsContext;
  /** What every change here is made with (pageCred()). */
  private readonly cred = pageCred();

  constructor(k: Kernel) {
    this.vfs = k.vfs;
    this.ctx = k.hostCtx;
  }

  /** Operation `op` with the page's arguments, checked here (they come from a page). */
  async call(op: unknown, args: unknown[]): Promise<unknown> {
    switch (op) {
      case 'read': {
        const o = options(args[1]);
        return await this.read(pathArg('path', args[0]), count('offset', o.offset, Number.MAX_SAFE_INTEGER), o.length === undefined ? CHUNK : count('length', o.length, CHUNK));
      }
      case 'write': {
        const data = args[1];
        if (!(data instanceof Uint8Array) || data.byteLength > CHUNK) throw new KError(E.INVAL, `data: not a Uint8Array of at most ${CHUNK} bytes`);
        const o = options(args[2]);
        const [append, exclusive] = [flag(o, 'append'), flag(o, 'exclusive')];
        if (append && exclusive) throw new KError(E.INVAL, 'append and exclusive: one or the other');
        await this.write(pathArg('path', args[0]), data, append ? 'append' : exclusive ? 'new' : 'replace');
        return undefined;
      }
      case 'load': {
        const o = options(args[1]);
        return await this.load(pathArg('path', args[0]), o.max === undefined ? CHUNK : count('max', o.max, CHUNK));
      }
      case 'save': {
        const data = args[1];
        if (!(data instanceof Uint8Array) || data.byteLength > SAVE_MAX) throw new KError(E.INVAL, `data: not a Uint8Array of at most ${SAVE_MAX} bytes`);
        const o = options(args[2]);
        const how = [o.expect !== undefined, flag(o, 'create'), flag(o, 'overwrite')];
        if (how.filter(Boolean).length !== 1) throw new KError(E.INVAL, 'expect, create or overwrite: one of them');
        const owner = ownerArg(o);
        if (owner && !how[1]) throw new KError(E.INVAL, 'mode, uid and gid: with create only');
        return await this.save(pathArg('path', args[0]), data, how[1] ? 'new' : how[2] ? 'any' : stampArg(o.expect), owner);
      }
      case 'list': {
        const o = options(args[1]);
        if (o.after !== undefined && typeof o.after !== 'string') throw new KError(E.INVAL, 'after: not a name');
        return this.list(pathArg('path', args[0]), o.after, o.limit === undefined ? LIST_MAX : count('limit', o.limit, LIST_MAX));
      }
      case 'stat':
        return this.entry(pathArg('path', args[0]), !flag(options(args[1]), 'link'));
      case 'mkdir': {
        const o = options(args[1]);
        await this.mkdir(pathArg('path', args[0]), flag(o, 'recursive'), o.mode === undefined ? 0o755 : count('mode', o.mode, 0o7777));
        return undefined;
      }
      case 'rename': {
        const o = options(args[2]);
        await this.rename(pathArg('from', args[0]), pathArg('to', args[1]), flag(o, 'exclusive'), { whole: flag(o, 'whole'), expect: o.expect === undefined ? undefined : idArg(o.expect) });
        return undefined;
      }
      case 'remove': {
        const o = options(args[1]);
        if (o.expect !== undefined) await this.removeAs(pathArg('path', args[0]), stampArg(o.expect));
        else await this.remove(pathArg('path', args[0]), flag(o, 'recursive'));
        return undefined;
      }
      case 'copy': {
        const o = options(args[2]);
        const [from, to, recursive] = [pathArg('from', args[0]), pathArg('to', args[1]), flag(o, 'recursive')];
        if (o.length !== undefined) return await this.copyPiece(from, to, count('offset', o.offset, Number.MAX_SAFE_INTEGER), count('length', o.length, PIECE_MAX));
        await this.copy(from, to, recursive);
        return undefined;
      }
      case 'within':
        return this.within(pathArg('path', args[0]), pathArg('dir', args[1]));
      case 'unmounted':
        // Asked before a deletion for good: what remove() would refuse, found before the user is asked.
        this.unmounted(pathArg('path', args[0]), true);
        return undefined;
      case 'writable':
        return !this.vfs.readOnlyAt(this.resolved(pathArg('path', args[0])), this.cred, null);
      default:
        throw new KError(E.INVAL, `no files call ${String(op)}`);
    }
  }

  /** What `path` (itself, not what a link of it points to) is now: see PageStamp. */
  private stamp(path: string): PageStamp {
    const r = this.vfs.walk(this.ctx, this.vfs.root, path, false, null);
    const inode = r.file?.inode ?? r.path[r.path.length - 1].inode;
    const st = r.file ? r.file.stat() : inode.stat();
    return { type: typeOf(st.mode), size: st.size, dev: st.dev, ino: st.ino, changes: inode.modCount };
  }

  /** What an open file is now: see PageStamp. */
  private stampOf(f: File): PageStamp {
    const st = f.stat();
    return { type: typeOf(st.mode), size: st.size, dev: st.dev, ino: st.ino, changes: f.inode!.modCount };
  }

  /**
   * What `inode` is as this step left it, the storage not asked again (a Restart now would run a call that changed
   * something again): what save() gives, taken in the step that changes the file, before anything else can.
   */
  private stampNow(inode: Inode): PageStamp {
    return { type: typeOf(inode.mode), size: inode.size, dev: inode.sb.dev, ino: inode.ino, changes: inode.modCount };
  }

  /** Where `path` leads, every symbolic link on the way followed (the last name's too). */
  private resolved(path: string): Path {
    return this.vfs.walk(this.ctx, this.vfs.root, path, true, null).path;
  }

  /**
   * How far below directory `dir` the directory `path` is (0: it is `dir`; -1: it is not below it), the links of both
   * followed. By what each directory on the way up from `path` is (its device and inode number), not by its name: the
   * mounts of one directory (fs/extfs.ts, a group) reach the same directories by other paths, and give them one number.
   */
  within(path: string, dir: string): number {
    const id = (i: Inode): string => `${i.sb.dev} ${i.ino}`;
    const want = id(this.vfs.resolveInode(this.ctx, this.vfs.root, dir, true, null));
    const up = this.resolved(path);
    for (let i = up.length - 1; i >= 0; i--) if (id(up[i].inode) === want) return up.length - 1 - i;
    return -1;
  }

  private lstat(path: string, follow = false): KStat {
    return this.vfs.stat(this.ctx, this.vfs.root, path, follow ? 0 : A.AT_SYMLINK_NOFOLLOW, null);
  }

  private open(path: string, flags: number, mode = 0o644): Promise<File> {
    return this.vfs.open(this.ctx, this.cred, this.vfs.root, path, flags, mode, null).then((f) => f.ref());
  }

  /** As close(2): a file on external storage is written back by then, and its error is this call's. */
  private async close(f: File): Promise<void> {
    await storageWorkOf(() => f.unref());
  }

  entry(path: string, follow: boolean, name = path.slice(path.lastIndexOf('/') + 1)): PageFileEntry {
    const st = this.lstat(path, follow);
    const e: PageFileEntry = { name, type: typeOf(st.mode), size: st.size, mode: st.mode & 0o7777, mtimeMs: st.mtime, dev: st.dev, ino: st.ino };
    if (e.type === 'symlink') {
      e.target = this.vfs.readlink(this.ctx, this.vfs.root, path, null);
      try {
        const t = typeOf(this.lstat(path, true).mode);
        e.targetType = t === 'symlink' ? 'other' : t;
      } catch {
        e.targetType = 'missing';
      }
    }
    return e;
  }

  /**
   * The entries of directory `path` by name (as code units order them): at most `limit`, those after the name `after`
   * where one is given. One call gives LIST_MAX at most: what has as many may have more, which the next call gives
   * after the last name of this one (a name that comes meanwhile is in one call or in none, never in two). An entry
   * that cannot be looked at is there with its `error`: left out, it would cut the call short of `limit`, which says
   * the directory has no more, and whoever copies the directory would not know it left it behind.
   */
  list(path: string, after?: string, limit = LIST_MAX): PageFileEntry[] {
    const inode = this.vfs.resolveInode(this.ctx, this.vfs.root, path, true, null);
    if (!inode.isDir) throw new KError(E.NOTDIR, `${path} is not a directory`);
    const dir = path === '/' ? '' : path;
    const names: string[] = [];
    for (const { name } of inode.readdir(null)) if (name !== '.' && name !== '..' && (after === undefined || name > after)) names.push(name);
    names.sort();
    const out: PageFileEntry[] = [];
    // Entries the storage is to be asked about first (external storage: a Restart each, shared/errno.ts): asked
    // together, and the directory listed again once all have answered (left out instead, they would be missing from
    // the listing; thrown one at a time, a directory of many such would be listed once for each).
    const asked: Promise<unknown>[] = [];
    for (const name of names) {
      if (out.length + asked.length >= limit) break;
      try {
        const e = this.entry(`${dir}/${name}`, false, name);
        if (this.vfs.isMountPoint(inode.lookup(name, null)!)) e.mount = true;
        out.push(e);
      } catch (err) {
        if (err instanceof Restart) asked.push(err.ready);
        else out.push({ name, type: 'other', size: 0, mode: 0, mtimeMs: 0, dev: -1, ino: 0, error: err instanceof KError ? errnoName(err.errno) : 'EIO' });
      }
    }
    if (asked.length) throw new Restart(Promise.allSettled(asked).then(() => {}));
    return out;
  }

  /**
   * Throws unless `path` (its symbolic links followed) is a regular file, or, with `absent`, nothing: a directory EISDIR,
   * anything else EINVAL (a FIFO or a device would keep the call waiting, or never end). Nothing is awaited between
   * this and the open after it.
   */
  private regular(path: string, absent = false): void {
    let type: PageFileEntry['type'];
    try {
      type = typeOf(this.lstat(path, true).mode);
    } catch (err) {
      if (absent && err instanceof KError && err.errno === E.NOENT) return;
      throw err;
    }
    if (type === 'directory') throw new KError(E.ISDIR, `${path} is a directory`);
    if (type !== 'file') throw new KError(E.INVAL, `${path} is not a regular file`);
  }

  async read(path: string, offset: number, length: number): Promise<Uint8Array> {
    this.regular(path);
    const f = await this.open(path, A.O_RDONLY);
    try {
      return (await f.preadAsync(length, offset)).slice();
    } finally {
      f.unref();
    }
  }

  /**
   * Writes `data` to `path`: in place of what the file had ('replace'), at its end ('append'), or into a new file only
   * ('new': EEXIST where anything is there, a symbolic link too, as O_EXCL).
   */
  async write(path: string, data: Uint8Array, how: 'replace' | 'append' | 'new'): Promise<void> {
    const put = async (f: File): Promise<void> => {
      for (let at = 0; at < data.byteLength; ) at += await f.write(null, data.subarray(at));
      if (f.audit) f.audit.bytes += data.byteLength;
    };
    if (how === 'new') return this.made(path, 0o644, put);
    this.regular(path, true);
    const f = await this.open(path, A.O_WRONLY | A.O_CREAT | (how === 'append' ? A.O_APPEND : A.O_TRUNC));
    try {
      await put(f);
    } finally {
      await this.close(f);
    }
  }

  /**
   * All of file `path` (its links followed), with what it was as it was read (PageStamp, what save() is to find it
   * still), its permission bits and owner, and whether its place is read-only: EFBIG where it has more than `max` bytes. Read again where it changed while it was read (external storage
   * answers later), EAGAIN if it kept changing.
   */
  async load(path: string, max: number): Promise<{ data: Uint8Array; stamp: PageStamp; owner: PageOwner; readOnly: boolean }> {
    this.regular(path);
    const f = await this.open(path, A.O_RDONLY);
    try {
      for (let tries = 0; tries < 3; tries++) {
        const stamp = this.stampOf(f);
        if (stamp.size > max) throw new KError(E.FBIG, `${path} has more than ${max} bytes`);
        const data = (await f.preadAsync(max + 1, 0)).slice();
        const now = this.stampOf(f);
        const st = f.stat();
        if (now.size === data.byteLength && now.changes === stamp.changes) {
          // Read-only for good (the storage, the mount): not one whose changes need a grant, which may come.
          const readOnly = f.inode!.sb.readOnly || (this.vfs.mountOf(this.resolved(path)).flags & A.MS_RDONLY) !== 0;
          return { data, stamp: now, owner: { mode: st.mode & 0o777, uid: st.uid, gid: st.gid }, readOnly };
        }
      }
      throw new KError(E.AGAIN, `${path} kept changing while it was read`);
    } finally {
      f.unref();
    }
  }

  /**
   * Puts `data` in file `path` in place of all it had, or nothing at all: what fails (no room, a read-only place, one
   * whose writes need a grant) leaves the file as it was, never cut short. The file stays the one it was (its inode,
   * permission bits, owner and other links; a symbolic link is followed and stays as it is). `expect`: only if the
   * file is still as it says (ESTALE otherwise, looked at in the step that changes it); 'any': whatever file is there;
   * 'new': `path` is made, where nothing is there (EEXIST otherwise, a symbolic link too), with `owner`'s permission bits
   * and owner where given (0644 and the page's otherwise). What the file is then (PageStamp), taken in the step that
   * changed it: a change that comes after is not in it, and the storage is not asked again (a Restart then would run
   * the call again, over its own change). Saved is with the storage when this resolves.
   * In the box's memory the contents are replaced in one step (MemFile.setContents: no room is ENOSPC before anything
   * changes); on external storage, as the storage can (ExtFs.replace: a writer's swap file, or a file beside it renamed
   * over it), the file's reads and writes held from the step that checks; other storage cannot promise it: EOPNOTSUPP.
   */
  async save(path: string, data: Uint8Array, expect: PageStamp | 'new' | 'any', owner?: PageOwner): Promise<PageStamp> {
    let stamp: PageStamp | null = null;
    if (expect === 'new') {
      await this.made(path, owner?.mode ?? 0o644, async (f) => {
        const inode = f.inode!;
        if (owner) {
          this.vfs.chmod(inode, this.cred, owner.mode, null);
          this.vfs.chown(inode, this.cred, owner.uid, owner.gid, null);
        }
        for (let at = 0; at < data.byteLength; ) at += await f.write(null, data.subarray(at));
        if (f.audit) f.audit.bytes += data.byteLength;
        stamp = this.stampNow(inode);
      });
      return stamp!;
    }
    this.regular(path);
    const f = await this.open(path, A.O_WRONLY);
    try {
      // A file of external storage whose handle is closed around a change (ExtFile.parking): looked at once it is back.
      for (let p = f.inode instanceof ExtFile ? f.inode.parking : null; p; p = (f.inode as ExtFile).parking) await p;
      const now = this.stampOf(f);
      if (expect !== 'any' && !sameStamp(now, expect)) throw new KError(E.STALE, `${path} is not as it was when it was read`);
      const inode = f.inode;
      if (inode instanceof MemFile) {
        inode.setContents(data.slice());
        stamp = this.stampNow(inode);
      } else if (inode instanceof ExtFile) {
        // As the replacing left it, before the file's waiting reads and writes go on.
        stamp = { type: 'file', size: data.byteLength, dev: inode.sb.dev, ino: inode.ino, changes: await inode.sb.replace(inode, data) };
      } else throw new KError(E.OPNOTSUPP, `${path} is on storage that cannot replace a file whole: saving it could leave it cut short`);
      if (f.audit) f.audit.bytes += data.byteLength;
      return stamp;
    } finally {
      await this.close(f);
    }
  }

  /**
   * Makes new file `path` (EEXIST where anything is there, as O_EXCL) and has `fill` write it. Where that or writing it
   * back fails, the file this call made goes before the failure is told: only here is it known to be this call's, and
   * left, it would be taken for someone else's (a name taken) by a try again, or for a whole copy by whoever sees it.
   */
  private async made(path: string, mode: number, fill: (f: File) => Promise<void>): Promise<void> {
    const f = await this.open(path, A.O_WRONLY | A.O_CREAT | A.O_EXCL, mode);
    const own = f.inode;
    try {
      await fill(f);
    } catch (err) {
      await this.close(f).catch(() => {});
      await this.unmake(path, own);
      throw err;
    }
    try {
      await this.close(f);
    } catch (err) {
      await this.unmake(path, own);
      throw err;
    }
  }

  /** Removes `path` if it is still `own` (a file made by this call), else leaves it. */
  private async unmake(path: string, own: Inode | null): Promise<void> {
    const vfs = this.vfs;
    await step(() => {
      let there: Inode;
      try {
        there = vfs.resolveInode(this.ctx, vfs.root, path, false, null);
      } catch (err) {
        if (err instanceof Restart) throw err;
        return null;
      }
      return there === own ? storageWorkOf(() => vfs.unlink(this.ctx, this.cred, vfs.root, path, null)) : null;
    }).catch(() => {});
  }

  /** `mode`: the last directory's permission bits (those `recursive` makes on the way have 0755). */
  async mkdir(path: string, recursive: boolean, mode = 0o755): Promise<void> {
    const vfs = this.vfs;
    const make = (p: string, bits = 0o755): Promise<void> | null => storageWorkOf(() => vfs.mkdir(this.ctx, this.cred, vfs.root, p, bits, null));
    if (!recursive) return void (await make(path, mode));
    // Each part as the VFS resolves it, links followed, as without `recursive` (not "." and ".." taken out first).
    let cur = '';
    for (const name of path.split('/').filter((n) => n !== '')) {
      cur += `/${name}`;
      if (name === '.' || name === '..') continue;
      try {
        if (vfs.resolveInode(this.ctx, vfs.root, cur, true, null).isDir) continue;
      } catch {
        await make(cur, cur === path ? mode : 0o755);
        continue;
      }
      throw new KError(E.NOTDIR, `${cur} is not a directory`);
    }
  }

  /**
   * As rename(2): what `to` names is replaced, unless `exclusive` (EEXIST where anything is there, as RENAME_NOREPLACE).
   * `whole`: not where something is mounted in what `from` holds (EBUSY, naming where: a mount follows the directory it
   * is on, and would go with it). `expect`: only if `from` is still that thing (ESTALE otherwise). Both are looked at in
   * the step that renames.
   */
  async rename(from: string, to: string, exclusive = false, how: { whole?: boolean; expect?: PageId } = {}): Promise<void> {
    const vfs = this.vfs;
    await storageWorkOf(() => {
      if (how.expect) {
        const st = this.lstat(from);
        if (typeOf(st.mode) !== how.expect.type || st.dev !== how.expect.dev || st.ino !== how.expect.ino) throw new KError(E.STALE, `${from} is not the one it was`);
      }
      this.unmounted(from, how.whole === true);
      vfs.rename(this.ctx, this.cred, vfs.root, from, vfs.root, to, exclusive ? A.RENAME_NOREPLACE : 0, null);
    });
  }

  /**
   * Throws EBUSY where something is mounted on `path` itself (not following it, where it is a link), or, `below`, on
   * anything in the tree it holds: "<path> holds a mount at <where>". Not by reading the tree (on a directory mount, each
   * directory not read yet is a Restart, and a wide tree runs out of them): by the mount table, each mount's point
   * looked up by its path, and below `path` where that way goes through it. A point its path no longer leads to (a
   * directory above it renamed meanwhile) cannot be placed so: then the tree is read after all.
   */
  private unmounted(path: string, below: boolean): void {
    const vfs = this.vfs;
    const { dir, name } = vfs.walkParent(this.ctx, vfs.root, path, null);
    const top = name === '' || name === '.' || name === '..' ? null : dir[dir.length - 1].inode.lookup(name, null);
    if (!top) return;
    const busy = (at: string): never => {
      throw new KError(E.BUSY, `${path} holds a mount at ${at}`);
    };
    if (vfs.isMountPoint(top)) busy(path);
    if (!below || !top.isDir) return;
    let lost = false;
    for (const m of vfs.listMounts()) {
      if (!m.over) continue;
      let way: Path;
      let last: string;
      try {
        const p = vfs.walkParent(this.ctx, vfs.root, m.path, null);
        if (p.dir[p.dir.length - 1].inode.lookup(p.name, null) !== m.over) throw new KError(E.NOENT);
        [way, last] = [p.dir, p.name];
      } catch (err) {
        if (err instanceof Restart) throw err;
        lost = true;
        continue;
      }
      const k = way.findIndex((n) => n.inode === top);
      if (k >= 0) busy([path, ...way.slice(k + 1).map((n) => n.name), last].join('/'));
    }
    if (!lost) return;
    const find = (inode: Inode, at: string): string | null => {
      if (vfs.isMountPoint(inode)) return at;
      if (!inode.isDir) return null;
      for (const { name } of inode.readdir(null)) {
        if (name === '.' || name === '..') continue;
        const child = inode.lookup(name, null);
        const found = child && find(child, `${at}/${name}`);
        if (found) return found;
      }
      return null;
    };
    const at = find(top, path);
    if (at !== null) busy(at);
  }

  /**
   * A directory only with `recursive` (EISDIR otherwise); symbolic links themselves, not what they point to. What it
   * holds is listed first, and nothing removed where something is mounted on it or anywhere in it (EBUSY, unmounted()),
   * nor where a directory of it refuses the page's changes (EROFS: it is in a mount whose changes need a grant).
   */
  async remove(path: string, recursive: boolean): Promise<void> {
    if (typeOf(this.lstat(path).mode) === 'directory' && !recursive) throw new KError(E.ISDIR, `${path} is a directory: remove it with recursive`);
    // Nothing where something is mounted on it or in it: what is mounted is someone's elsewhere, and its mount point stays.
    this.unmounted(path, true);
    const vfs = this.vfs;
    // Depth first, each directory after what it holds.
    const doomed: { path: string; dir: boolean }[] = [];
    const walk = (p: string): void => {
      const inode = vfs.resolveInode(this.ctx, vfs.root, p, false, null);
      if (inode.isDir) {
        if (inode.sb.ungranted(null, this.cred)) throw new KError(E.ROFS, `${p} needs a grant to change`);
        for (const { name } of inode.readdir(null)) if (name !== '.' && name !== '..') walk(`${p}/${name}`);
      }
      doomed.push({ path: p, dir: inode.isDir });
    };
    walk(path);
    const work: (Promise<void> | null)[] = [];
    for (const d of doomed) {
      work.push(storageWorkOf(() => (d.dir ? vfs.rmdir(this.ctx, this.cred, vfs.root, d.path, null) : vfs.unlink(this.ctx, this.cred, vfs.root, d.path, null))));
    }
    await Promise.all(work);
  }

  /**
   * Removes `path` only if it is still what `was` says, looked at and removed in one step: a directory only if it is
   * empty (ENOTEMPTY, as rmdir), anything else only as it was (its stamp(): ESTALE otherwise). What a
   * move copied goes so, and nothing that came or changed after it was copied.
   */
  async removeAs(path: string, was: PageStamp): Promise<void> {
    const vfs = this.vfs;
    const now = this.stamp(path);
    const type = now.type;
    if (type !== was.type || (type !== 'directory' && !sameStamp(now, was))) throw new KError(E.STALE, `${path} is not as it was copied`);
    await storageWorkOf(() => (type === 'directory' ? vfs.rmdir(this.ctx, this.cred, vfs.root, path, null) : vfs.unlink(this.ctx, this.cred, vfs.root, path, null)));
  }

  /**
   * Copies `from` to `to`, which must not be there yet (EEXIST): a file with its permission bits, a symbolic link as one,
   * a directory with all it holds only with `recursive` (EISDIR otherwise), not into itself, also through a symbolic link
   * or another mount of it (EINVAL). Other kinds of file
   * are not copied (EOPNOTSUPP).
   */
  async copy(from: string, to: string, recursive: boolean): Promise<void> {
    const st = this.lstat(from);
    const type = typeOf(st.mode);
    if (type === 'directory') {
      if (!recursive) throw new KError(E.ISDIR, `${from} is a directory: copy it with recursive`);
      // Inside it also through a symbolic link or another mount of it.
      if (this.within(to.slice(0, to.lastIndexOf('/')) || '/', from) >= 0) throw new KError(E.INVAL, `${to} is inside ${from}`);
    }
    try {
      this.lstat(to);
      throw new KError(E.EXIST, `${to} is there already`);
    } catch (err) {
      if (!(err instanceof KError) || err.errno !== E.NOENT) throw err;
    }
    await this.copyOne(from, to);
  }

  /**
   * One piece of a copy made in pieces (a large file's: each call is short, and whoever copies can stop between two):
   * the bytes of file `from` from `offset`, at most `length`. At 0 `to` is made (EEXIST where anything is there), with
   * the file's permission bits; a symbolic link is copied whole there, as one. After 0 they are added to `to`, which
   * must be the copy so far: a regular file of `offset` bytes (EINVAL otherwise). Returns what `from` is as the piece
   * begins (its size: the copy is whole once offset + length reaches it; the first piece's, what removeAs() takes). A
   * directory is EISDIR.
   */
  async copyPiece(from: string, to: string, offset: number, length: number): Promise<PageStamp> {
    const [st, stamp] = [this.lstat(from), this.stamp(from)];
    const { type } = stamp;
    if (type === 'directory') throw new KError(E.ISDIR, `${from} is a directory`);
    if (type !== 'file') {
      if (offset) throw new KError(E.INVAL, `${from} is not a regular file`);
      await this.copy(from, to, false);
      return stamp;
    }
    if (offset) {
      this.regular(to);
      if (this.lstat(to, true).size !== offset) throw new KError(E.INVAL, `${to} is not the first ${offset} bytes of a copy`);
    }
    const src = await this.open(from, A.O_RDONLY);
    const fill = async (dst: File): Promise<void> => {
      for (let at = offset; at < offset + length; ) {
        const data = await step(() => src.preadAsync(Math.min(CHUNK, offset + length - at), at));
        if (data.byteLength === 0) break;
        for (let put = 0; put < data.byteLength; ) put += await dst.write(null, data.subarray(put));
        if (dst.audit) dst.audit.bytes += data.byteLength;
        at += data.byteLength;
      }
    };
    try {
      if (!offset) await this.made(to, st.mode & 0o7777, fill);
      else {
        const dst = await this.open(to, A.O_WRONLY | A.O_APPEND);
        try {
          await fill(dst);
        } finally {
          await this.close(dst);
        }
      }
    } finally {
      src.unref();
    }
    return stamp;
  }

  /** Each step on its own (step()): what an earlier one made stays made when a later one is run again. */
  private async copyOne(from: string, to: string): Promise<void> {
    const vfs = this.vfs;
    const st = await step(() => this.lstat(from));
    switch (typeOf(st.mode)) {
      case 'symlink': {
        const target = await step(() => vfs.readlink(this.ctx, vfs.root, from, null));
        await step(() => storageWorkOf(() => vfs.symlink(this.ctx, this.cred, target, vfs.root, to, null)));
        return;
      }
      case 'directory': {
        await step(() => storageWorkOf(() => vfs.mkdir(this.ctx, this.cred, vfs.root, to, st.mode & 0o7777, null)));
        const names = await step(() => vfs.resolveInode(this.ctx, vfs.root, from, false, null).readdir(null).map((e) => e.name));
        for (const name of names) {
          if (name !== '.' && name !== '..') await this.copyOne(`${from}/${name}`, `${to}/${name}`);
        }
        return;
      }
      case 'file': {
        const src = await step(() => this.open(from, A.O_RDONLY));
        try {
          const dst = await step(() => this.open(to, A.O_WRONLY | A.O_CREAT | A.O_EXCL, st.mode & 0o7777));
          try {
            for (let at = 0; ; ) {
              const data = await step(() => src.preadAsync(CHUNK, at));
              if (data.byteLength === 0) break;
              for (let put = 0; put < data.byteLength; ) put += await dst.write(null, data.subarray(put));
              if (dst.audit) dst.audit.bytes += data.byteLength;
              at += data.byteLength;
            }
          } finally {
            await this.close(dst);
          }
        } finally {
          src.unref();
        }
        return;
      }
      default:
        throw new KError(E.OPNOTSUPP, `${from} is not a file, directory or symbolic link`);
    }
  }
}
