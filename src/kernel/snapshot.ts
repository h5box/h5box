// Snapshots of the root filesystem: checkpoints in memory to go back to, and
// layers written out to start other boxes from (docs/snapshots.md).
//
// A snapshot is a tree of records, one per inode: its attributes, a
// directory's entries, a file's contents. Taking one visits every inode of
// the root filesystem, but other mounts and what persistence leaves out too
// (/tmp, /run, volatile files), and makes records only for what changed since
// the previous snapshot; everything else is shared with it. A file's bytes
// are not copied: the snapshot holds the buffer the file has, and the file
// copies it before its next change (MemFile.freeze); an image's contents,
// unchanged, it holds as their loader. Going back puts the records into the
// same inodes, so that open files, working directories and mount points stay
// valid; what was left out stays as it is.
//
// Accounting (limits.ts, fsBytes): what only snapshots hold, the old contents
// of files changed or removed since, is charged to the root filesystem as the
// files' own was (MemFs.retained): at the change, which fails with ENOSPC if
// it does not fit; a restore or a drop counts it again and gives back what
// nothing holds any longer.
//
// Written out, a snapshot is a layer (image.ts): what differs from the base
// (the kernel's base system and the plain images mounted, which every boot
// recreates the same), with whiteouts for what the base has and the snapshot
// does not, and the digests of the images below. Mounted over the same
// images, it gives the same tree.
// It also carries the directories kept in memory under mounted storages
// (LocalDirs, extfs.ts), as they are when it is written, whichever snapshot
// it is: they are not in checkpoints; a storage mounted at the same path in
// the box that starts from it gets them back (imagefs.ts, savedLocalDirs).

import { IN_MODIFY, SIG } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { ExtFs } from './fs/extfs.ts';
import { encodeImage, type ContentPiece, type EncodeOptions, type ImageEntry } from './fs/image.ts';
import { baseImages, baseOrigin, imageContent, pendingLocalDirs } from './fs/imagefs.ts';
import type { Inode } from './fs/inode.ts';
import { MemDir, MemFile, MemNode, MemSymlink, type FileContent } from './fs/memfs.ts';
import { fsnotify, fsnotifyCreate, fsnotifyDelete } from './inotify.ts';
import type { Kernel } from './kernel.ts';
import { isVolatile } from './persist.ts';

/** One inode as a snapshot has it. Records never change once made. */
interface Rec {
  readonly inode: Inode;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly atime: number;
  readonly mtime: number;
  readonly ctime: number;
  readonly nlink: number;
  readonly rdev: number;
  /** Files. */
  readonly content?: FileContent;
  /** Directories: their entries, but mount points and volatile places. */
  readonly entries?: ReadonlyMap<string, Rec>;
  /** Directories: the names left out of `entries` (they are not the snapshot's). */
  readonly hidden?: readonly string[];
}

export interface SnapshotInfo {
  id: number;
  /** When it was taken (ms since the epoch, the box's clock). */
  time: number;
  /** Inodes in it, and those of them recorded anew (the others it shares with the snapshot before). */
  inodes: number;
  recorded: number;
  /** Bytes of file contents of the box's own in it (shared with the filesystem while unchanged); an image's are not. */
  bytes: number;
  /** Time taken, ms. */
  ms: number;
}

export interface RestoreInfo {
  /** Inodes whose state was put back, and entries that went or came back. */
  changed: number;
  /** Processes ended first (RestoreOptions.processes 'kill'). */
  killed: number[];
  ms: number;
}

export interface RestoreOptions {
  /**
   * What happens to the box's processes: 'kill' (the default) ends them all
   * first, as a reboot would; 'keep' leaves them running on the restored
   * tree (their open files show what the snapshot has).
   */
  processes?: 'kill' | 'keep';
}

export interface ExportOptions extends Pick<EncodeOptions, 'compress'> {}

export interface ExportInfo {
  blob: Blob;
  id: string;
  /**
   * The layer's digest (the SHA-256 of its header and index, hex): kept where
   * nothing in the box's origin can write it, it pins the layer and, through
   * the digests its index lists, the images below (BootOptions.snapshotSha256).
   */
  sha256: string;
  /** Entries in the layer (whiteouts included), and bytes of file contents it holds itself. */
  entries: number;
  bytes: number;
  ms: number;
}

interface Snapshot {
  info: SnapshotInfo;
  root: Rec;
}

/** Snapshots a box keeps at most (what export(null) takes for itself is not counted): one more is refused until one is dropped. */
export const MAX_SNAPSHOTS = 64;

export class Snapshots {
  private readonly kernel: Kernel;
  private readonly taken = new Map<number, Snapshot>();
  /** Snapshots being written out: what they hold stays theirs until done, dropped or not (export(null)'s are not listed). */
  private readonly passing: Snapshot[] = [];
  /** Storages whose directories kept in memory are being written out, and by how many exports: their files share their buffers until done. */
  private readonly holding = new Map<ExtFs, number>();
  /**
   * The records of the last snapshot kept, by inode, for the next one to
   * share; forgotten with that snapshot (they would keep what it held).
   */
  private latest = new WeakMap<Inode, Rec>();
  private latestId = 0;
  private nextId = 1;

  constructor(kernel: Kernel) {
    this.kernel = kernel;
  }

  /** Whether `name` in `dir` is left out of snapshots: a mount point, or what persistence leaves out too (/tmp, /run, volatile files). */
  private hidden(dir: MemDir, name: string, inode: Inode): boolean {
    return this.kernel.vfs.isMountPoint(inode) || isVolatile(dir === this.kernel.rootfs.root ? `/${name}` : null, inode);
  }

  /** Records the root filesystem as it is now; `keep`: false for one that is used at once and dropped (export). */
  take(keep = true): SnapshotInfo {
    if (keep && this.taken.size >= MAX_SNAPSHOTS) throw new KError(E.NOSPC, `a box keeps at most ${MAX_SNAPSHOTS} snapshots: drop one first`);
    const started = performance.now();
    const memo = new Map<Inode, Rec>();
    const latest = keep ? new WeakMap<Inode, Rec>() : null;
    const buffers = new Set<Uint8Array>();
    let recorded = 0;
    let bytes = 0;
    const record = (inode: Inode): Rec => {
      const done = memo.get(inode);
      if (done) return done;
      this.kernel.rootfs.keepNode(inode);
      const prev = this.latest.get(inode);
      let rec: Rec;
      if (inode instanceof MemDir) {
        const entries = new Map<string, Rec>();
        let hidden: string[] | undefined;
        let same = prev?.entries !== undefined && sameAttributes(prev, inode);
        for (const [name, child] of inode.entries) {
          if (this.hidden(inode, name, child)) {
            (hidden ??= []).push(name);
            continue;
          }
          const r = record(child);
          entries.set(name, r);
          if (same && prev!.entries!.get(name) !== r) same = false;
        }
        if (same && prev!.entries!.size === entries.size && sameNames(prev!.hidden, hidden)) rec = prev!;
        else rec = { ...attributes(inode), entries, hidden };
      } else if (inode instanceof MemFile) {
        const content = inode.freeze();
        if (content.data && content.data.length > 0 && !buffers.has(content.data)) {
          buffers.add(content.data);
          bytes += content.size;
        }
        const c = prev?.content;
        if (prev && c && sameAttributes(prev, inode) && c.data === content.data && c.size === content.size && c.source === content.source) {
          rec = prev;
        } else rec = { ...attributes(inode), content };
      } else {
        rec = prev && sameAttributes(prev, inode) ? prev : attributes(inode);
      }
      if (rec !== prev) recorded++;
      memo.set(inode, rec);
      latest?.set(inode, rec);
      return rec;
    };
    const root = record(this.kernel.rootfs.root);
    const info: SnapshotInfo = {
      id: this.nextId++,
      time: this.kernel.clock.now(),
      inodes: memo.size,
      recorded,
      bytes,
      ms: performance.now() - started,
    };
    this.taken.set(info.id, { info, root });
    if (latest) {
      this.latest = latest;
      this.latestId = info.id;
    }
    return info;
  }

  list(): SnapshotInfo[] {
    return [...this.taken.values()].map((s) => s.info);
  }

  /** Forgets a snapshot; what only it held is freed. */
  drop(id: number): void {
    if (!this.taken.delete(id)) throw new KError(E.NOENT, `no snapshot ${id}`);
    this.settle();
    if (id !== this.latestId) return;
    // The next snapshot shares with the newest one left instead.
    this.latest = new WeakMap();
    this.latestId = 0;
    const newest = [...this.taken.values()].pop();
    if (!newest) return;
    this.latestId = newest.info.id;
    const walk = (r: Rec): void => {
      if (this.latest.get(r.inode) === r) return;
      this.latest.set(r.inode, r);
      for (const c of r.entries?.values() ?? []) walk(c);
    };
    walk(newest.root);
  }

  private get(id: number): Snapshot {
    const s = this.taken.get(id);
    if (!s) throw new KError(E.NOENT, `no snapshot ${id}`);
    return s;
  }

  /** Bytes of file contents only snapshots hold (the filesystem has changed or removed the files since). */
  retainedBytes(): number {
    return this.kernel.rootfs.retained;
  }

  /**
   * Counts what only snapshots hold, exactly, and charges it (MemFs.retained):
   * a buffer one of them holds that no file of the root filesystem has.
   * Files sharing a buffer no snapshot holds any longer are told so.
   */
  private settle(): void {
    const held = new Map<Uint8Array, number>();
    const seen = new Set<Rec>();
    const nodes = new Set<Inode>();
    const walk = (r: Rec): void => {
      if (seen.has(r)) return;
      seen.add(r);
      nodes.add(r.inode);
      const c = r.content;
      if (c?.data && c.size > 0) held.set(c.data, c.size);
      for (const child of r.entries?.values() ?? []) walk(child);
    };
    for (const s of this.taken.values()) walk(s.root);
    for (const s of this.passing) walk(s.root);
    const fs = this.kernel.rootfs;
    const visited = new Set<Inode>();
    const visit = (inode: Inode): void => {
      if (visited.has(inode)) return;
      visited.add(inode);
      if (inode instanceof MemFile) {
        const data = inode.peek().data;
        if (data && !held.delete(data)) inode.unshare();
      } else if (inode instanceof MemDir) {
        // All of it: what snapshots leave out (/tmp, ...) may have a file they hold, moved there.
        for (const child of inode.entries.values()) if (child.sb === fs && !this.kernel.vfs.isMountPoint(child)) visit(child);
      }
    };
    visit(fs.root);
    let bytes = 0;
    for (const size of held.values()) bytes += size;
    fs.charge(bytes - fs.retained, true);
    fs.retained = bytes;
    // Nodes (fsFiles): those in the tree, mount points and what lies under them included, and those only snapshots hold.
    const live = new Set<Inode>();
    const tree = (inode: Inode): void => {
      if (live.has(inode)) return;
      live.add(inode);
      if (inode instanceof MemDir) for (const child of inode.entries.values()) if (child.sb === fs) tree(child);
    };
    tree(fs.root);
    fs.settleNodes(live, nodes);
  }

  private walkLive(visit: (inode: Inode) => void): void {
    const seen = new Set<Inode>();
    const walk = (inode: Inode): void => {
      if (seen.has(inode)) return;
      seen.add(inode);
      visit(inode);
      if (inode instanceof MemDir) for (const [name, child] of inode.entries) if (!this.hidden(inode, name, child)) walk(child);
    };
    walk(this.kernel.rootfs.root);
  }

  /**
   * Puts the root filesystem back as snapshot `id` has it, in the same
   * inodes. Mount points, /tmp, /run and volatile files stay as they are.
   * Files created since are gone from the tree (open ones live on, unlinked).
   */
  restore(id: number, options: RestoreOptions = {}): RestoreInfo {
    const started = performance.now();
    const snap = this.get(id);
    const k = this.kernel;
    const killed: number[] = [];
    if ((options.processes ?? 'kill') === 'kill') {
      for (const p of [...k.procs.values()]) {
        if (p === k.init || p.state !== 'running') continue;
        killed.push(p.pid);
        k.sendSignal(p, SIG.KILL);
      }
    }
    const before = new Set<Inode>();
    this.walkLive((inode) => before.add(inode));
    let changed = 0;
    const done = new Set<Rec>();
    const apply = (r: Rec): void => {
      if (done.has(r)) return;
      done.add(r);
      const inode = r.inode;
      if (!sameAttributes(r, inode) || inode.nlink !== r.nlink || inode.atime !== r.atime) changed++;
      inode.mode = r.mode;
      inode.uid = r.uid;
      inode.gid = r.gid;
      inode.atime = r.atime;
      inode.mtime = r.mtime;
      inode.ctime = r.ctime;
      inode.nlink = r.nlink;
      inode.rdev = r.rdev;
      if (inode instanceof MemFile && r.content) {
        const now = inode.peek();
        if (now.data !== r.content.data || now.size !== r.content.size || now.source !== r.content.source) {
          inode.thaw(r.content);
          fsnotify(inode, IN_MODIFY);
          changed++;
        }
        inode.settle();
      }
      if (inode instanceof MemDir && r.entries) {
        const dir = inode;
        // What is left out of snapshots stays: mount points, /tmp, /run, volatile files.
        const kept: [string, Inode][] = [];
        for (const [name, child] of dir.entries) if (this.hidden(dir, name, child)) kept.push([name, child]);
        const old = new Map(dir.entries);
        dir.entries.clear();
        for (const [name, child] of r.entries) dir.entries.set(name, child.inode);
        for (const [name, child] of kept) dir.entries.set(name, child);
        let subdirs = 0;
        for (const child of dir.entries.values()) if (child.isDir) subdirs++;
        dir.nlink = 2 + subdirs;
        for (const [name, child] of old) {
          if (dir.entries.get(name) !== child) {
            fsnotifyDelete(dir, name, child);
            changed++;
          }
        }
        for (const [name, child] of dir.entries) {
          if (old.get(name) !== child) {
            fsnotifyCreate(dir, name, child);
            changed++;
          }
        }
        for (const child of r.entries.values()) apply(child);
      }
    };
    apply(snap.root);
    // What was in the tree and is not now: unlinked, as rm would leave it.
    const after = new Set<Inode>();
    this.walkLive((inode) => after.add(inode));
    for (const inode of before) {
      if (after.has(inode)) continue;
      inode.nlink = 0;
      if (!inode.isDir) inode.evict();
    }
    this.settle();
    this.keepMountPoints();
    k.rootfs.changed(k.rootfs.root);
    return { changed, killed, ms: performance.now() - started };
  }

  /** Mount points on the root filesystem whose directories the snapshot did not have: put back on their paths. */
  private keepMountPoints(): void {
    const k = this.kernel;
    for (const m of k.vfs.listMounts()) {
      if (!m.over || m.over.sb !== k.rootfs) continue;
      const names = m.path.split('/').filter((n) => n !== '');
      let dir: MemDir = k.rootfs.root;
      for (let i = 0; i < names.length; i++) {
        const last = i === names.length - 1;
        const there = dir.entries.get(names[i]);
        if (last ? there === m.over : there instanceof MemDir && !k.vfs.isMountPoint(there)) {
          if (!last) dir = there as MemDir;
          continue;
        }
        if (there && !last && k.vfs.isMountPoint(there)) break; // under another mount: not ours to mend
        const next: Inode = last ? m.over : new MemDir(k.rootfs, 0o755);
        if (there?.isDir) dir.nlink--;
        dir.entries.set(names[i], next);
        dir.nlink++;
        if (last) break;
        dir = next as MemDir;
      }
    }
  }

  /**
   * Writes snapshot `id` (or the filesystem as it is now, for null) as a
   * layer over the plain images mounted: what differs from the base, with
   * whiteouts for what it removed. Contents still those of a base image are
   * referred to, not copied.
   */
  async export(id: number | null, options: ExportOptions = {}): Promise<ExportInfo> {
    const started = performance.now();
    let snap: Snapshot;
    if (id === null) {
      const info = this.take(false);
      snap = this.get(info.id);
      this.taken.delete(info.id);
    } else snap = this.get(id);
    this.passing.push(snap);
    try {
      return await this.write(snap.root, options, started);
    } finally {
      this.passing.splice(this.passing.indexOf(snap), 1);
      if (!this.taken.has(snap.info.id)) this.settle();
    }
  }

  private async write(root: Rec, options: ExportOptions, started: number): Promise<ExportInfo> {

    const lower = baseImages(this.kernel);
    const lowerIndex = new Map(lower.map(({ id }, i) => [id, i]));
    const pieces: ContentPiece[] = [];
    let size = 0;
    let entries = 0;
    /** Inodes with several names: all of them go in, under one key, if any of them must. */
    const keys = new Map<Rec, number>();
    const linked = new Set<Rec>();
    const offsets = new Map<Rec, number>();
    /** Whether a file, symlink or node at `name` is the base's entry there, unchanged. */
    const isBase = (r: Rec, origin: ReturnType<typeof baseOrigin>): boolean =>
      origin !== null && sameAsOrigin(r, origin) && (!r.content || r.content.source === origin.source);
    /** The base's directory at this place: the layer merges with it rather than replacing it. */
    const originOf = (r: Rec, parent: Rec | null, name: string, base: boolean) =>
      parent === null ? baseOrigin(r.inode, r.inode, '') : base ? baseOrigin(r.inode, parent.inode, name) : null;

    // Which hard-linked inodes must go in: those with a name that is not the base's, unchanged.
    const scan = (r: Rec, parent: Rec | null, name: string, base: boolean): void => {
      const origin = originOf(r, parent, name, base);
      if (r.entries) {
        for (const [child, cr] of r.entries) scan(cr, r, child, origin !== null || parent === null);
      } else if (r.nlink > 1 && !isBase(r, origin)) linked.add(r);
    };
    scan(root, null, '', true);

    const entryOf = (name: string, r: Rec, parent: Rec | null, base: boolean): ImageEntry | null => {
      const inode = r.inode;
      const multi = !r.entries && linked.has(r);
      if (multi) {
        const key = keys.get(r);
        if (key !== undefined) {
          entries++;
          return { n: name, i: key } as ImageEntry;
        }
      }
      const origin = originOf(r, parent, name, base);
      if (r.entries) {
        // A directory of the base merges with it: only what differs goes in.
        const merge = origin !== null || parent === null;
        const children: ImageEntry[] = [];
        for (const [child, cr] of [...r.entries].sort(byName)) {
          const e = entryOf(child, cr, r, merge);
          if (e) children.push(e);
        }
        const same = origin !== null && sameAsOrigin(r, origin);
        if (merge) {
          for (const gone of origin?.names ?? []) {
            if (!r.entries.has(gone) && !r.hidden?.includes(gone)) children.push({ n: gone, w: 1 } as ImageEntry);
          }
          children.sort(byName);
          if (same && children.length === 0 && parent !== null) return null;
        }
        entries++;
        const e: ImageEntry = { n: name, m: r.mode, t: r.mtime, c: children };
        if (r.uid) e.u = r.uid;
        if (r.gid) e.g = r.gid;
        // Only there for what is below it: the directory keeps the base's attributes.
        if (merge && same) e.k = 1;
        // Something of the base's at this name that this directory replaces.
        if (!merge && base) e.q = 1;
        return e;
      }
      if (!multi && isBase(r, origin)) return null;
      if (inode instanceof MemNode && (r.mode & 0o170000) === 0o140000) return null; // sockets
      entries++;
      const e: ImageEntry = { n: name, m: r.mode, t: r.mtime };
      if (r.uid) e.u = r.uid;
      if (r.gid) e.g = r.gid;
      if (multi) {
        e.i = keys.size;
        keys.set(r, e.i);
      }
      if (inode instanceof MemSymlink) e.l = inode.target;
      else if (inode instanceof MemNode) e.r = r.rdev;
      else if (r.content) {
        const c = r.content;
        e.s = c.size;
        const at = imageContent(c.source);
        const k = at && lowerIndex.get(at.id);
        if (at && k !== undefined && k !== null) {
          e.b = k;
          e.o = at.offset;
        } else {
          const known = offsets.get(r);
          if (known !== undefined) e.o = known;
          else {
            e.o = size;
            offsets.set(r, size);
            size += c.size;
            pieces.push(c.data ? c.data.subarray(0, c.size) : () => Promise.resolve((c.source as () => Uint8Array | Promise<Uint8Array>)()));
          }
        }
      }
      return e;
    };
    const top = entryOf('', root, null, true) ?? { n: '', m: root.mode, t: root.mtime, c: [] };

    // Directories kept in memory under mounted storages, as they are now; then those saved before that no storage took.
    const local: Record<string, ImageEntry> = {};
    const held: ExtFs[] = [];
    const piece = (s: number, read: ContentPiece): number => {
      const at = size;
      size += s;
      pieces.push(read);
      return at;
    };
    for (const m of this.kernel.vfs.listMounts()) {
      const fs = m.sb;
      if (!(fs instanceof ExtFs) || !fs.localFs || m.root !== fs.root || held.includes(fs)) continue;
      held.push(fs);
      this.holding.set(fs, (this.holding.get(fs) ?? 0) + 1);
      for (const { path, dir } of fs.localDirs()) {
        const keys = new Map<Inode, number>();
        const entryOfLocal = (name: string, inode: Inode): ImageEntry | null => {
          const key = keys.get(inode);
          if (key !== undefined) return { n: name, i: key } as ImageEntry;
          if (inode instanceof MemNode && (inode.mode & 0o170000) === 0o140000) return null; // sockets
          entries++;
          const e: ImageEntry = { n: name, m: inode.mode, t: inode.mtime };
          if (inode.uid) e.u = inode.uid;
          if (inode.gid) e.g = inode.gid;
          if (inode instanceof MemDir) {
            e.c = [...inode.entries].sort(byName).flatMap(([n, child]) => entryOfLocal(n, child) ?? []);
            return e;
          }
          if (inode.nlink > 1) keys.set(inode, (e.i = keys.size));
          if (inode instanceof MemSymlink) e.l = inode.target;
          else if (inode instanceof MemNode) e.r = inode.rdev;
          else if (inode instanceof MemFile) {
            // Shared until the export is done: a change meanwhile copies the file first (MemFile.freeze).
            const c = inode.freeze();
            e.s = c.size;
            e.o = piece(c.size, c.data ? c.data.subarray(0, c.size) : () => Promise.resolve((c.source as () => Uint8Array | Promise<Uint8Array>)()));
          }
          return e;
        };
        local[`${m.path === '/' ? '' : m.path}/${path.join('/')}`] = entryOfLocal('', dir)!;
      }
    }
    for (const [path, saved] of pendingLocalDirs(this.kernel)) {
      if (path in local) continue;
      const copy = (e: ImageEntry): ImageEntry => {
        if (e.m === undefined) return e; // a further name of a hard link
        entries++;
        if (e.c) return { ...e, c: e.c.map(copy) };
        if ((e.m & 0o170000) !== 0o100000) return e;
        const { o, s } = e as { o: number; s: number };
        return { ...e, o: piece(s, () => saved.reader.read(o, s)) };
      };
      local[path] = copy(saved.entry);
    }

    try {
      const out = await encodeImage(top, pieces, { lower, local, compress: options.compress, pack: this.kernel.platform.packChunk });
      return { blob: out.blob, id: out.id, sha256: out.sha256, entries, bytes: out.size, ms: performance.now() - started };
    } finally {
      for (const fs of held) this.letGo(fs);
    }
  }

  /**
   * An export of what is kept in memory under `fs` is done: once none is
   * left, its files no longer share their buffers, and the old contents of
   * those changed meanwhile, which only the exports held, are given back.
   */
  private letGo(fs: ExtFs): void {
    const n = this.holding.get(fs)! - 1;
    if (n > 0) {
      this.holding.set(fs, n);
      return;
    }
    this.holding.delete(fs);
    const walk = (inode: Inode): void => {
      if (inode instanceof MemFile) inode.unshare();
      else if (inode instanceof MemDir) for (const child of inode.entries.values()) walk(child);
    };
    for (const { dir } of fs.localDirs()) walk(dir);
    const mem = fs.localFs!;
    mem.charge(-mem.retained, true);
    mem.retained = 0;
  }
}

const byName = (a: [string, unknown] | ImageEntry, b: [string, unknown] | ImageEntry): number => {
  const x = Array.isArray(a) ? a[0] : a.n;
  const y = Array.isArray(b) ? b[0] : b.n;
  return x < y ? -1 : x > y ? 1 : 0;
};

function attributes(inode: Inode): Rec {
  return {
    inode,
    mode: inode.mode,
    uid: inode.uid,
    gid: inode.gid,
    atime: inode.atime,
    mtime: inode.mtime,
    ctime: inode.ctime,
    nlink: inode.nlink,
    rdev: inode.rdev,
  };
}

function sameAttributes(r: Rec, inode: Inode): boolean {
  return (
    r.mode === inode.mode &&
    r.uid === inode.uid &&
    r.gid === inode.gid &&
    r.mtime === inode.mtime &&
    r.ctime === inode.ctime &&
    r.atime === inode.atime &&
    r.nlink === inode.nlink &&
    r.rdev === inode.rdev
  );
}

function sameNames(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b) return !a === !b;
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

function sameAsOrigin(r: Rec, o: { mode: number; mtime: number; uid: number; gid: number; size: number }): boolean {
  return r.mode === o.mode && r.mtime === o.mtime && r.uid === o.uid && r.gid === o.gid && (r.content?.size ?? o.size) === o.size;
}
