// External storage (src/kernel/fs/extfs.ts) against a driver that behaves
// as OPFS does at its strictest: an open file cannot be opened again, moved
// or removed (nor the directory holding it), directories may not move, and
// the storage fills up. Files are sparse, so offsets beyond 4 GiB cost nothing.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { E, KError } from '../../src/shared/errno.ts';
import { blobDriver } from '../../src/kernel/fs/blobs.ts';
import { ExtFs, ExtOpenFile, TRASH, takeStorageWork, type ExtDriver, type ExtEntry, type ExtHandle } from '../../src/kernel/fs/extfs.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { rootCred } from '../../src/kernel/task.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices here');
  },
  openFifo: () => {
    throw new Error('no fifos here');
  },
};

const PAGE = 1 << 16;
const GiB = 1024 ** 3;

/** A sparse file: pages of bytes by index. */
class Sparse {
  size = 0;
  pages = new Map<number, Uint8Array>();
  mtime = 1_700_000_000_000;
  read(pos: number, len: number): Uint8Array {
    const n = Math.max(0, Math.min(len, this.size - pos));
    const out = new Uint8Array(n);
    for (let off = 0; off < n; ) {
      const p = Math.floor((pos + off) / PAGE);
      const at = (pos + off) % PAGE;
      const k = Math.min(PAGE - at, n - off);
      const page = this.pages.get(p);
      if (page) out.set(page.subarray(at, at + k), off);
      off += k;
    }
    return out;
  }
  write(pos: number, data: Uint8Array): void {
    for (let off = 0; off < data.byteLength; ) {
      const p = Math.floor((pos + off) / PAGE);
      const at = (pos + off) % PAGE;
      const k = Math.min(PAGE - at, data.byteLength - off);
      let page = this.pages.get(p);
      if (!page) this.pages.set(p, (page = new Uint8Array(PAGE)));
      page.set(data.subarray(off, off + k), at);
      off += k;
    }
    this.size = Math.max(this.size, pos + data.byteLength);
  }
  truncate(size: number): void {
    for (const p of [...this.pages.keys()]) if (p * PAGE >= size) this.pages.delete(p);
    const last = this.pages.get(Math.floor(size / PAGE));
    if (last) last.fill(0, size % PAGE);
    this.size = size;
  }
}

type Node = Map<string, Node> | Sparse;

/** OPFS at its strictest, in memory. */
class StrictDriver implements ExtDriver {
  readonly fstype = 'test';
  readonly readOnly = false;
  movesDirectories = false;
  readonly root: Map<string, Node>;
  /** Files with a handle open (by this kernel or "another tab"). */
  readonly locked: Set<Sparse>;
  /** list() says that it is asked, and waits for this. */
  onList: (() => void) | null = null;
  holdList: Promise<void> | null = null;
  opens = 0;
  closed = false;
  /** Bytes the storage takes before it is full (pages count whole). */
  capacity = Infinity;
  readonly log: string[] = [];
  /** Answer reads later, as Blobs do. */
  asyncReads = false;

  /** `of`: the same storage as that driver has, reached once more. */
  constructor(of?: StrictDriver) {
    this.root = of?.root ?? new Map();
    this.locked = of?.locked ?? new Set();
  }

  private used(): number {
    let n = 0;
    const walk = (d: Map<string, Node>): void => {
      for (const v of d.values()) if (v instanceof Sparse) n += v.pages.size * PAGE; else walk(v);
    };
    walk(this.root);
    return n;
  }
  private dirAt(path: string[]): Map<string, Node> {
    let d = this.root;
    for (const n of path) {
      const next = d.get(n);
      if (!next) throw new KError(E.NOENT, path.join('/'));
      if (next instanceof Sparse) throw new KError(E.NOTDIR);
      d = next;
    }
    return d;
  }
  at(path: string[]): Node | undefined {
    return this.dirAt(path.slice(0, -1)).get(path[path.length - 1]);
  }
  private holdsLocked(n: Node): boolean {
    if (n instanceof Sparse) return this.locked.has(n);
    for (const v of n.values()) if (this.holdsLocked(v)) return true;
    return false;
  }
  async list(path: string[]): Promise<ExtEntry[]> {
    this.onList?.();
    if (this.holdList) await this.holdList;
    return [...this.dirAt(path)].map(([name, n]) => (n instanceof Sparse ? { name, dir: false, size: n.size, mtime: n.mtime } : { name, dir: true, size: 0, mtime: 0 }));
  }
  async open(path: string[]): Promise<ExtHandle> {
    const f = this.at(path);
    if (!f) throw new KError(E.NOENT, path.join('/'));
    if (!(f instanceof Sparse)) throw new KError(E.ISDIR);
    if (this.locked.has(f)) throw new KError(E.BUSY, 'locked');
    this.locked.add(f);
    this.opens++;
    this.log.push(`open ${path.join('/')}`);
    const drv = this;
    return {
      asyncReads: this.asyncReads,
      read: (pos, len) => (drv.asyncReads ? Promise.resolve(f.read(pos, len)) : f.read(pos, len)),
      write(pos, data) {
        const before = f.pages.size;
        f.write(pos, data);
        if (drv.used() > drv.capacity) {
          // Roughly as a full disk would: what did not fit is not there.
          if (f.pages.size > before) f.truncate(Math.max(pos, before * PAGE));
          throw new KError(E.NOSPC);
        }
      },
      truncate: (size) => f.truncate(size),
      size: () => f.size,
      flush() {},
      close() {
        drv.locked.delete(f);
        drv.log.push(`close ${path.join('/')}`);
      },
    };
  }
  async create(path: string[]): Promise<void> {
    const d = this.dirAt(path.slice(0, -1));
    if (d.has(path[path.length - 1])) throw new KError(E.EXIST);
    if (path[path.length - 1] === 'refused') throw new KError(E.NOSPC);
    d.set(path[path.length - 1], new Sparse());
  }
  async mkdir(path: string[]): Promise<void> {
    const d = this.dirAt(path.slice(0, -1));
    if (d.has(path[path.length - 1])) throw new KError(E.EXIST);
    d.set(path[path.length - 1], new Map());
  }
  async remove(path: string[], recursive: boolean): Promise<void> {
    const d = this.dirAt(path.slice(0, -1));
    const n = d.get(path[path.length - 1]);
    if (!n) throw new KError(E.NOENT);
    if (this.holdsLocked(n)) throw new KError(E.BUSY, `remove of open ${path.join('/')}`);
    if (!(n instanceof Sparse) && n.size > 0 && !recursive) throw new KError(E.NOTEMPTY);
    d.delete(path[path.length - 1]);
    this.log.push(`remove ${path.join('/')}`);
  }
  async move(from: string[], to: string[]): Promise<void> {
    const n = this.at(from);
    if (!n) throw new KError(E.NOENT);
    if (!(n instanceof Sparse) && !this.movesDirectories) throw new KError(E.INVAL, 'no directory moves');
    if (this.holdsLocked(n)) throw new KError(E.BUSY, `move of open ${from.join('/')}`);
    const d = this.dirAt(to.slice(0, -1));
    if (d.has(to[to.length - 1])) throw new KError(E.EXIST);
    this.dirAt(from.slice(0, -1)).delete(from[from.length - 1]);
    d.set(to[to.length - 1], n);
    this.log.push(`move ${from.join('/')} ${to.join('/')}`);
  }
  async usage(): Promise<{ total: number; free: number }> {
    return { total: this.capacity === Infinity ? 1 << 30 : this.capacity, free: this.capacity === Infinity ? 1 << 29 : this.capacity - this.used() };
  }
  async blob(path: string[]): Promise<Blob> {
    const f = this.at(path) as Sparse;
    return new Blob([f.read(0, f.size) as Uint8Array<ArrayBuffer>]);
  }
  close(): void {
    this.closed = true;
  }
  /** The names in a directory of the storage. */
  names(path: string[] = []): string[] {
    return [...this.dirAt(path).keys()].sort();
  }
}

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);

async function setup(driver: ExtDriver = new StrictDriver()) {
  const vfs = new Vfs(new MemFs(host));
  const ctx = vfs.rootContext();
  const cred = rootCred();
  vfs.mkdir(ctx, cred, vfs.root, '/mnt', 0o755, null);
  const fs = await ExtFs.mount(driver);
  const errors: string[] = [];
  fs.log = (m) => errors.push(m);
  vfs.mount('/mnt', fs, { source: 'test', fstype: fs.fstype });
  /** Runs a change and waits for the storage, as a syscall does. */
  const settle = async (change: () => unknown): Promise<void> => {
    takeStorageWork();
    change();
    await takeStorageWork();
  };
  const open = async (path: string, flags = A.O_RDWR): Promise<File> => {
    const f = await vfs.open(ctx, cred, vfs.root, path, flags, 0o644, null);
    return f.ref();
  };
  const write = async (path: string, data: string | Uint8Array): Promise<void> => {
    const f = await open(path, A.O_WRONLY | A.O_CREAT | A.O_TRUNC);
    await f.write(null, typeof data === 'string' ? text(data) : data);
    f.unref();
  };
  const read = async (path: string): Promise<string> => {
    const f = await open(path, A.O_RDONLY);
    const data = await f.read(null, 1 << 20);
    f.unref();
    return str(data);
  };
  return {
    vfs,
    ctx,
    cred,
    fs,
    errors,
    settle,
    open,
    write,
    read,
    unlink: (p: string) => settle(() => vfs.unlink(ctx, cred, vfs.root, p, null)),
    rename: (a: string, b: string, flags = 0) => settle(() => vfs.rename(ctx, cred, vfs.root, a, vfs.root, b, flags, null)),
    mkdir: (p: string) => settle(() => vfs.mkdir(ctx, cred, vfs.root, p, 0o755, null)),
    rmdir: (p: string) => settle(() => vfs.rmdir(ctx, cred, vfs.root, p, null)),
    ls: (p: string) => vfs.resolveInode(ctx, vfs.root, p, true, null).readdir(null).map((e) => e.name).sort(),
    stat: (p: string) => vfs.stat(ctx, vfs.root, p, 0, null),
  };
}

/** Lets queued storage work finish (closes run in the background). */
const idle = (fs: ExtFs) => fs.drain();

describe('external storage', () => {
  it('shows the tree the storage has, and creates, writes and reads files and directories in it', async () => {
    const d = new StrictDriver();
    d.root.set('docs', new Map([['a.txt', Object.assign(new Sparse(), { size: 0 })]]));
    const t = await setup(d);
    assert.deepEqual(t.ls('/mnt'), ['docs']);
    assert.deepEqual(t.ls('/mnt/docs'), ['a.txt']);
    await t.mkdir('/mnt/new');
    await t.write('/mnt/new/b.txt', 'hello');
    assert.equal(await t.read('/mnt/new/b.txt'), 'hello');
    assert.equal(t.stat('/mnt/new/b.txt').size, 5);
    assert.deepEqual(d.names(['new']), ['b.txt']);
    assert.equal(str((d.at(['new', 'b.txt']) as Sparse).read(0, 5)), 'hello');
    // Modes are the storage's (vfat-like): chmod and utimensat succeed and change nothing.
    const inode = t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/new/b.txt', true, null);
    t.vfs.chmod(inode, t.cred, 0o600, null);
    assert.equal(t.stat('/mnt/new/b.txt').mode & 0o7777, 0o755);
    const mtime = inode.mtime;
    t.vfs.utimes(inode, t.cred, 0, 0, 0, 0, null);
    assert.equal(inode.mtime, mtime);
    await idle(t.fs);
    assert.deepEqual(t.errors, []);
  });

  it('reads, writes and seeks at offsets beyond 4 GiB', async () => {
    const t = await setup();
    const f = await t.open('/mnt/big', A.O_RDWR | A.O_CREAT);
    const at = 5 * GiB + 123;
    assert.equal(await f.pwriteAsync(text('far'), at), 3);
    assert.equal(f.stat().size, at + 3);
    assert.equal(str(await f.preadAsync(3, at)), 'far');
    assert.equal(f.seek(-3, A.SEEK_END), at);
    assert.equal(str(await f.read(null, 10)), 'far');
    f.truncate(4 * GiB + 1);
    assert.equal(f.stat().size, 4 * GiB + 1);
    assert.equal((await f.preadAsync(10, 4 * GiB)).byteLength, 1);
    f.unref();
  });

  it('shares one handle among all who have a file open', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    await t.write('/mnt/f', 'x');
    const a = await t.open('/mnt/f');
    const b = await t.open('/mnt/f', A.O_RDONLY);
    await a.write(null, text('ab'));
    assert.equal(str(await b.read(null, 10)), 'ab');
    assert.equal(d.locked.size, 1);
    a.unref();
    b.unref();
    await idle(t.fs);
    assert.equal(d.locked.size, 0);
  });

  it('keeps a file removed while open readable and writable, and removes it at the last close', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    await t.write('/mnt/f', 'old');
    const f = await t.open('/mnt/f');
    await t.unlink('/mnt/f');
    assert.deepEqual(t.ls('/mnt'), []);
    // The name is free again at once, in the box and on the storage.
    await t.write('/mnt/f', 'new');
    assert.equal(str(await f.preadAsync(10, 0)), 'old');
    await f.pwriteAsync(text('OLD'), 0);
    assert.equal(await t.read('/mnt/f'), 'new');
    assert.deepEqual(d.names(), [TRASH, 'f']);
    f.unref();
    await idle(t.fs);
    assert.deepEqual(d.names(), ['f']);
    assert.deepEqual(t.errors, []);
  });

  it('clears what a box that went away with files open left in the trash, when it mounts again', async () => {
    const d = new StrictDriver();
    d.root.set(TRASH, new Map([['1-abc', Object.assign(new Sparse(), { size: 3 })]]));
    d.root.set('kept', Object.assign(new Sparse(), { size: 1 }));
    const t = await setup(d);
    assert.deepEqual(t.ls('/mnt'), ['kept']);
    await idle(t.fs);
    assert.deepEqual(d.names(), ['kept']);
  });

  it('renames over an open file, and renames an open file', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    await t.write('/mnt/a', 'aaa');
    await t.write('/mnt/b', 'bbb');
    const a = await t.open('/mnt/a');
    const b = await t.open('/mnt/b');
    await t.rename('/mnt/a', '/mnt/b');
    assert.deepEqual(t.ls('/mnt'), ['b']);
    assert.equal(str(await a.preadAsync(3, 0)), 'aaa');
    assert.equal(str(await b.preadAsync(3, 0)), 'bbb');
    await a.pwriteAsync(text('A'), 0);
    assert.equal(await t.read('/mnt/b'), 'Aaa');
    a.unref();
    b.unref();
    await idle(t.fs);
    assert.deepEqual(d.names(), ['b']);
    assert.equal(str((d.at(['b']) as Sparse).read(0, 3)), 'Aaa');
    // RENAME_NOREPLACE, and no RENAME_EXCHANGE (as vfat).
    await t.write('/mnt/c', 'c');
    await assert.rejects(t.rename('/mnt/c', '/mnt/b', A.RENAME_NOREPLACE), /EEXIST/);
    await assert.rejects(t.rename('/mnt/c', '/mnt/b', A.RENAME_EXCHANGE), /EINVAL/);
    assert.deepEqual(t.errors, []);
  });

  for (const moves of [false, true]) {
    it(`moves a directory with an open file in it (storage ${moves ? 'with' : 'without'} directory moves)`, async () => {
      const d = new StrictDriver();
      d.movesDirectories = moves;
      const t = await setup(d);
      await t.mkdir('/mnt/d');
      await t.mkdir('/mnt/d/sub');
      await t.write('/mnt/d/sub/f', 'deep');
      await t.write('/mnt/d/g', 'g');
      const f = await t.open('/mnt/d/sub/f');
      await t.rename('/mnt/d', '/mnt/e');
      assert.deepEqual(t.ls('/mnt/e'), ['g', 'sub']);
      await f.pwriteAsync(text('D'), 0);
      assert.equal(await t.read('/mnt/e/sub/f'), 'Deep');
      f.unref();
      await idle(t.fs);
      assert.deepEqual(d.names(), ['e']);
      assert.deepEqual(d.names(['e']), ['g', 'sub']);
      assert.equal(str((d.at(['e', 'sub', 'f']) as Sparse).read(0, 4)), 'Deep');
      // Moving a directory into itself.
      await assert.rejects(t.rename('/mnt/e', '/mnt/e/sub/x'), /EINVAL/);
      assert.deepEqual(t.errors, []);
    });
  }

  it('reports a file that something else holds open as EBUSY, and a full storage as ENOSPC', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    await t.write('/mnt/f', 'x');
    d.locked.add(d.at(['f']) as Sparse);
    await assert.rejects(t.open('/mnt/f'), /EBUSY/);
    d.locked.clear();
    d.capacity = 4 * PAGE;
    const f = await t.open('/mnt/g', A.O_RDWR | A.O_CREAT);
    await f.write(null, new Uint8Array(2 * PAGE));
    assert.throws(() => f.write(null, new Uint8Array(4 * PAGE)), /ENOSPC/);
    f.unref();
    await idle(t.fs);
    // A file the storage would not create is not there afterwards.
    await assert.rejects(t.open('/mnt/refused', A.O_RDWR | A.O_CREAT), /ENOSPC/);
    assert.deepEqual(t.ls('/mnt'), ['f', 'g']);
  });

  it('refuses what the storage cannot hold, with the errnos vfat gives', async () => {
    const t = await setup();
    const { vfs, ctx, cred } = t;
    await t.write('/mnt/f', 'x');
    assert.throws(() => vfs.symlink(ctx, cred, 'f', vfs.root, '/mnt/l', null), /EPERM/);
    assert.throws(() => vfs.link(ctx, cred, vfs.root, '/mnt/f', vfs.root, '/mnt/h', false, null), /EPERM/);
    await t.write('/elsewhere', 'x');
    assert.throws(() => vfs.link(ctx, cred, vfs.root, '/elsewhere', vfs.root, '/mnt/h', false, null), /EXDEV/);
    assert.throws(() => vfs.mknod(ctx, cred, vfs.root, '/mnt/p', A.S_IFIFO | 0o644, 0, null), /EPERM/);
    assert.throws(() => vfs.mknod(ctx, cred, vfs.root, '/mnt/s', A.S_IFSOCK | 0o644, 0, null), /EPERM/);
    await assert.rejects(t.write('/mnt/back\\slash', 'x'), /EINVAL/);
    await assert.rejects(t.write(`/mnt/${'é'.repeat(128)}`, 'x'), /ENAMETOOLONG/);
    await assert.rejects(t.mkdir(`/mnt/${TRASH}`), /EINVAL/);
    // Regular files by mknod are fine.
    vfs.mknod(ctx, cred, vfs.root, '/mnt/r', A.S_IFREG | 0o644, 0, null);
    await idle(t.fs);
    assert.deepEqual(t.ls('/mnt'), ['f', 'r']);
  });

  it('removes directories, and lets go of the storage when unmounted and closed', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    await t.mkdir('/mnt/d');
    await t.write('/mnt/d/f', 'x');
    await assert.rejects(t.rmdir('/mnt/d'), /ENOTEMPTY/);
    const f = await t.open('/mnt/d/f');
    await t.unlink('/mnt/d/f');
    await t.rmdir('/mnt/d');
    assert.deepEqual(t.ls('/mnt'), []);
    const m = t.vfs.listMounts().find((x) => x.sb === t.fs)!;
    t.vfs.removeMount(m);
    await idle(t.fs);
    assert.equal(d.closed, false, 'a file is still open');
    f.unref();
    await t.fs.closed;
    assert.equal(d.closed, true);
    assert.deepEqual(d.names(), []);
  });

  it('serves mmap() from storage that answers later, and the loader', async () => {
    const d = new StrictDriver();
    d.asyncReads = true;
    const t = await setup(d);
    await t.write('/mnt/f', 'mapped bytes');
    const f = (await t.open('/mnt/f', A.O_RDONLY)) as ExtOpenFile;
    assert.ok(f instanceof ExtOpenFile);
    assert.throws(() => f.pread(6, 0), /EIO/);
    await f.prepareMap(0, 4096);
    assert.equal(str(f.pread(6, 0)), 'mapped');
    assert.equal(str(f.pread(100, 7)), 'bytes');
    f.endMap();
    f.unref();
    const inode = t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/f', true, null);
    assert.equal(str(await inode.readAsync(0, 6)), 'mapped');
  });
});

describe('Blob storage', () => {
  it('mounts Blobs read-only, in directories, and reads them in chunks', async () => {
    const big = new Uint8Array(3 * 1024 * 1024 + 5);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    const t = await setup(
      blobDriver([
        { path: 'a.txt', blob: new Blob(['hello']) },
        { path: 'dir/sub/big.bin', blob: new Blob([big]) },
      ]),
    );
    assert.deepEqual(t.ls('/mnt'), ['a.txt', 'dir']);
    assert.equal(await t.read('/mnt/a.txt'), 'hello');
    assert.equal(t.stat('/mnt/dir/sub/big.bin').size, big.length);
    const f = await t.open('/mnt/dir/sub/big.bin', A.O_RDONLY);
    // In order and across chunk boundaries, then from the cache at once.
    const out = new Uint8Array(big.length);
    let pos = 0;
    for (;;) {
      const chunk = await f.read(null, 700_000);
      if (chunk.byteLength === 0) break;
      out.set(chunk, pos);
      pos += chunk.byteLength;
    }
    assert.equal(pos, big.length);
    assert.deepEqual(out, big);
    const again = f.preadAsync(10, big.length - 10);
    assert.ok(again instanceof Uint8Array, 'a cached chunk answers at once');
    f.unref();
    await assert.rejects(t.open('/mnt/a.txt', A.O_RDWR), /EROFS/);
    await assert.rejects(t.write('/mnt/new', 'x'), /EROFS/);
    assert.throws(() => t.vfs.mkdir(t.ctx, t.cred, t.vfs.root, '/mnt/d', 0o755, null), /EROFS/);
    const st = t.fs.statfs();
    assert.equal(st.bfree, 0);
  });
});

describe('external storage read whole when mounted: two mounts of one directory', () => {
  /** The storage of `a` mounted at /mnt/a, and once more (through `b`) at /mnt/b: one group. */
  async function two() {
    const a = new StrictDriver();
    a.root.set('docs', new Map([['old.txt', new Sparse()]]));
    const b = new StrictDriver(a);
    const vfs = new Vfs(new MemFs(host));
    const ctx = vfs.rootContext();
    const cred = rootCred();
    const errors: string[] = [];
    const mounted: ExtFs[] = [];
    vfs.mkdir(ctx, cred, vfs.root, '/mnt', 0o755, null);
    for (const [at, driver] of [['/mnt/a', a], ['/mnt/b', b]] as const) {
      vfs.mkdir(ctx, cred, vfs.root, at, 0o755, null);
      const fs = await ExtFs.mount(driver);
      fs.log = (m) => errors.push(m);
      vfs.mount(at, fs, { source: 'test', fstype: fs.fstype });
      mounted.push(fs);
    }
    mounted[1].join([{ other: mounted[0], overlap: { names: [], holds: false } }]);
    const settle = async (change: () => unknown): Promise<void> => {
      takeStorageWork();
      change();
      await takeStorageWork();
    };
    const write = async (path: string, data: string, flags = A.O_WRONLY | A.O_CREAT | A.O_TRUNC): Promise<void> => {
      const f = (await vfs.open(ctx, cred, vfs.root, path, flags, 0o644, null)).ref();
      await f.write(null, text(data));
      await settle(() => f.unref());
    };
    return {
      a,
      b,
      fs: mounted,
      vfs,
      ctx,
      cred,
      errors,
      settle,
      write,
      make: (path: string) => settle(() => vfs.mknod(ctx, cred, vfs.root, path, A.S_IFREG | 0o644, 0, null)),
      ls: (p: string) => vfs.resolveInode(ctx, vfs.root, p, true, null).readdir(null).map((e) => e.name).sort(),
      size: (p: string) => vfs.stat(ctx, vfs.root, p, 0, null).size,
    };
  }

  it('what one makes, writes, moves or removes, the other has once the call is back', async () => {
    const t = await two();
    await t.make('/mnt/a/docs/new.txt');
    assert.deepEqual(t.ls('/mnt/b/docs'), ['new.txt', 'old.txt']);
    await t.write('/mnt/b/docs/new.txt', 'hello');
    assert.equal(t.size('/mnt/a/docs/new.txt'), 5);
    await t.write('/mnt/a/docs/new.txt', ' there', A.O_WRONLY | A.O_APPEND);
    assert.equal(t.size('/mnt/b/docs/new.txt'), 11);
    await t.settle(() => t.vfs.mkdir(t.ctx, t.cred, t.vfs.root, '/mnt/b/deep', 0o755, null));
    await t.write('/mnt/b/deep/f.txt', 'f');
    await t.settle(() => t.vfs.rename(t.ctx, t.cred, t.vfs.root, '/mnt/a/docs/old.txt', t.vfs.root, '/mnt/a/deep/moved.txt', 0, null));
    assert.deepEqual([t.ls('/mnt/b'), t.ls('/mnt/b/docs'), t.ls('/mnt/b/deep'), t.ls('/mnt/a/deep')], [['deep', 'docs'], ['new.txt'], ['f.txt', 'moved.txt'], ['f.txt', 'moved.txt']]);
    await t.settle(() => t.vfs.unlink(t.ctx, t.cred, t.vfs.root, '/mnt/b/deep/f.txt', null));
    assert.deepEqual([t.ls('/mnt/a/deep'), t.a.names(['deep']), t.errors], [['moved.txt'], ['moved.txt'], []]);
  });

  it('a list taken for what the other made leaves what this one is making meanwhile', async () => {
    const t = await two();
    // /mnt/b lists its directory again for what /mnt/a made; while the storage answers, /mnt/b makes a file there.
    let open!: () => void;
    t.b.holdList = new Promise((r) => (open = r));
    const asked = new Promise<void>((r) => (t.b.onList = r));
    const first = t.make('/mnt/a/docs/a.txt');
    await asked;
    const second = t.make('/mnt/b/docs/b.txt');
    t.b.holdList = null;
    open();
    await Promise.all([first, second]);
    assert.deepEqual(t.ls('/mnt/b/docs'), ['b.txt', 'old.txt'].concat(t.ls('/mnt/b/docs').includes('a.txt') ? ['a.txt'] : []).sort());
    // ... and has what the other made once that is asked again, after its own.
    await idle(t.fs[1]);
    const all = ['a.txt', 'b.txt', 'old.txt'];
    assert.deepEqual([t.ls('/mnt/b/docs'), t.ls('/mnt/a/docs'), t.a.names(['docs']), t.errors], [all, all, all, []]);
  });
});

describe('external storage: its room (statfs, the desktop\'s This PC)', () => {
  it('room(): a question to the storage already under way is waited for, not answered with what it had before', async () => {
    const d = new StrictDriver();
    const t = await setup(d);
    let answer!: () => void;
    const asked = new Promise<void>((r) => (answer = r));
    d.usage = async () => {
      await asked;
      return { total: 5000, free: 4000 };
    };
    const first = t.fs.room();
    const second = t.fs.room();
    answer();
    assert.deepEqual(await second, { total: 5000, free: 4000 });
    assert.deepEqual(await first, { total: 5000, free: 4000 });
  });
});
