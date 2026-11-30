// A directory of the user's disk mounted into the box (src/kernel/fs/localdir.ts,
// src/shared/dir-access.ts, the `shared` parts of src/kernel/fs/extfs.ts),
// against a FileSystemDirectoryHandle over a temporary directory of the host
// that behaves as Chromium's does (tests/integration/dir-handle.ts): what the
// box writes is held and written back whole, what changes on the disk shows
// in the box, names fold case where the disk does, chosen subdirectories stay
// in memory, the permission decides, and the same goes through a MessagePort.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import * as A from '../../src/shared/abi.ts';
import { E, KError, restarting } from '../../src/shared/errno.ts';
import { handleAccess, portAccess, serveAccess, type DirHandleLike } from '../../src/shared/dir-access.ts';
import { H5Box } from '../../src/api/h5box.ts';
import { serializeError, WorkerLink } from '../../src/api/link.ts';
import { KernelService } from '../../src/kernel/service.ts';
import { createKernel, mount, unmount, type Kernel } from '../../src/node/index.ts';
import { ExtFs, checkClock, takeStorageWork } from '../../src/kernel/fs/extfs.ts';
import type { File } from '../../src/kernel/fs/file.ts';
import { Extents, HOLD, KEEP_REMOVED, localDirDriver } from '../../src/kernel/fs/localdir.ts';
import { MemFs, type FsHost } from '../../src/kernel/fs/memfs.ts';
import { InotifyGroup } from '../../src/kernel/inotify.ts';
import { Vfs } from '../../src/kernel/fs/vfs.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { fakeDirHandle, installFakeObserver, type FakeOptions } from '../integration/dir-handle.ts';

const host: FsHost = {
  openDevice: () => {
    throw new Error('no devices here');
  },
  openFifo: () => {
    throw new Error('no fifos here');
  },
};

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const str = (b: Uint8Array): string => new TextDecoder().decode(b);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The time the checks of the disk go by stands still unless a test moves it: a busy machine changes nothing.
let now = 0;
checkClock.now = () => now;
const tick = (ms: number): void => void (now += ms);

/** Waits for what comes on its own (the observer's news), failing only after a long while. */
async function until(cond: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; !(await cond()); i++) {
    if (i >= 1000) assert.fail(`waited 10 s for ${what}`);
    await sleep(10);
  }
}

const temps: string[] = [];
const mounts: ExtFs[] = [];
after(async () => {
  // Unmounted: the storage (and the ports to it) let go.
  for (const m of mounts) m.release();
  await Promise.all(mounts.map((m) => m.closed));
  for (const t of temps) fs.rmSync(t, { recursive: true, force: true });
});

function tempDir(files: Record<string, string> = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-localdir-'));
  temps.push(dir);
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    if (name.endsWith('/')) fs.mkdirSync(path.join(dir, name), { recursive: true });
    else fs.writeFileSync(path.join(dir, name), data);
  }
  return dir;
}

/** Mounts `dir` at /mnt, through `opts` (FakeOptions; `local` for LocalDirs, `port` to go through a MessagePort). */
async function setup(dir: string, opts: FakeOptions & { local?: string[]; port?: boolean; readOnly?: boolean } = {}) {
  const vfs = new Vfs(new MemFs(host));
  const ctx = vfs.rootContext();
  const cred = rootCred();
  vfs.mkdir(ctx, cred, vfs.root, '/mnt', 0o755, null);
  const calls = (opts.calls ??= new Map());
  const readOnly = opts.readOnly ?? false;
  let access = await handleAccess(fakeDirHandle(dir, opts), readOnly);
  if (opts.port) {
    const channel = new MessageChannel();
    serveAccess(access, channel.port1);
    access = portAccess(channel.port2, access.name);
  }
  const driver = await localDirDriver(access, readOnly);
  const local = opts.local ? { paths: opts.local, fs: new MemFs(host) } : null;
  const ext = await ExtFs.mount(driver, local);
  mounts.push(ext);
  const errors: string[] = [];
  ext.log = (m) => errors.push(m);
  vfs.mount('/mnt', ext, { source: 'test', fstype: ext.fstype });
  /** Runs a call as the kernel does: again whenever it has to ask the disk first, waiting for its changes. */
  const call = async <T>(fn: () => T | Promise<T>): Promise<T> =>
    restarting(async () => {
      takeStorageWork();
      const r = await fn();
      await takeStorageWork();
      return r;
    });
  const open = (p: string, flags = A.O_RDWR): Promise<File> => call(async () => (await vfs.open(ctx, cred, vfs.root, p, flags, 0o644, null)).ref());
  /** close(2): waits for what is written back. */
  const close = (f: File): Promise<void> => call(() => f.unref());
  const write = async (p: string, data: string, flags = A.O_WRONLY | A.O_CREAT | A.O_TRUNC): Promise<void> => {
    const f = await open(p, flags);
    await f.write(null, text(data));
    await close(f);
  };
  const read = async (p: string): Promise<string> => {
    const f = await open(p, A.O_RDONLY);
    let out = '';
    for (let d; (d = await f.read(null, 1 << 20)).byteLength > 0; ) out += str(d);
    await close(f);
    return out;
  };
  return {
    vfs,
    ctx,
    cred,
    ext,
    calls,
    errors,
    call,
    open,
    close,
    write,
    read,
    ls: (p: string) => call(() => vfs.resolveInode(ctx, vfs.root, p, true, null).readdir(null).map((e) => e.name).sort()),
    stat: (p: string) => call(() => vfs.stat(ctx, vfs.root, p, 0, null)),
    exists: (p: string) => call(() => vfs.stat(ctx, vfs.root, p, 0, null)).then(() => true, (err) => (err?.errno === E.NOENT ? false : Promise.reject(err))),
    mkdir: (p: string) => call(() => vfs.mkdir(ctx, cred, vfs.root, p, 0o755, null)),
    rmdir: (p: string) => call(() => vfs.rmdir(ctx, cred, vfs.root, p, null)),
    unlink: (p: string) => call(() => vfs.unlink(ctx, cred, vfs.root, p, null)),
    rename: (a: string, b: string) => call(() => vfs.rename(ctx, cred, vfs.root, a, vfs.root, b, 0, null)),
    host: (p: string) => fs.readFileSync(path.join(dir, p), 'utf8'),
    hostNames: (p = '') => fs.readdirSync(path.join(dir, p)).sort(),
  };
}

/** For FakeOptions.listed: the next listing of directory `at` after hold() stops once read, until open(). */
function gate(at: string) {
  let next: { reached: () => void; opened: Promise<void> } | null = null;
  let open = (): void => {};
  return {
    listed: (p: string): Promise<void> | void => {
      if (p !== at || !next) return;
      const n = next;
      next = null;
      n.reached();
      return n.opened;
    },
    /** Resolves once that listing is read and held. */
    hold: (): Promise<void> =>
      new Promise<void>((reached) => {
        const opened = new Promise<void>((r) => (open = r));
        next = { reached, opened };
      }),
    open: () => open(),
  };
}

/** Rejects with `errno`. */
async function fails(p: Promise<unknown>, errno: number): Promise<void> {
  await assert.rejects(p, (err: unknown) => (err as KError)?.errno === errno || assert.fail(`expected errno ${errno}, got ${err}`));
}

describe('extents of writes held in memory', () => {
  it('merge, cut and answer reads as a byte array would', () => {
    // A reference: what a file of these writes holds, and which bytes were written.
    let seed = 42;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) >>> 0) % n);
    const size = 4096;
    const ref = new Uint8Array(size);
    const has = new Uint8Array(size);
    const e = new Extents();
    for (let i = 0; i < 3000; i++) {
      if (rnd(10) === 0) {
        const n = rnd(size);
        e.cut(n);
        ref.fill(0, n);
        has.fill(0, n);
      } else {
        // Appends often, as programs do.
        const pos = rnd(3) === 0 ? rnd(size - 100) : Math.min(size - 100, has.lastIndexOf(1) + 1);
        const data = new Uint8Array(1 + rnd(99)).map(() => rnd(256));
        e.put(pos, data);
        ref.set(data, pos);
        has.fill(1, pos, pos + data.byteLength);
      }
      assert.equal(e.bytes, has.reduce((a, b) => a + b, 0));
    }
    const out = new Uint8Array(size);
    e.copyTo(out, 0);
    assert.deepEqual(out, ref.map((b, k) => (has[k] ? b : 0)));
    for (const { pos, data } of e.list()) {
      assert.ok(e.covers(pos, pos + data.byteLength));
      assert.ok(!e.covers(pos, pos + data.byteLength + 1));
    }
  });
});

describe('a directory of the user\'s disk', () => {
  it('reads the top when mounted and the rest as it is used', async () => {
    const dir = tempDir({ 'a.txt': 'hello\n', 'src/deep/x.c': 'int x;\n', 'src/y.c': 'int y;\n' });
    const t = await setup(dir);
    assert.equal(t.calls.get('entries'), 2, 'the top, and the case probe');
    assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'src']);
    assert.equal(t.calls.get('entries'), 2);
    assert.deepEqual(await t.ls('/mnt/src'), ['deep', 'y.c']);
    assert.equal(await t.read('/mnt/src/deep/x.c'), 'int x;\n');
    assert.equal(t.calls.get('entries'), 4);
    // Files show 0644, directories 0755, and any file may be executed (its mode is made up).
    const st = await t.stat('/mnt/a.txt');
    assert.equal(st.mode & 0o7777, 0o644);
    assert.equal((await t.stat('/mnt/src')).mode & 0o7777, 0o755);
    const inode = t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/a.txt', true, null);
    t.vfs.mayAccess(inode, t.cred, A.X_OK);
    t.vfs.mayAccess(inode, { ...t.cred, euid: 1000, uid: 1000 }, A.X_OK);
    // chmod keeps the execute bits only, in the overlay (memory).
    t.vfs.chmod(inode, t.cred, 0o700, null);
    assert.equal(inode.mode & 0o7777, 0o755);
    t.vfs.chmod(inode, t.cred, 0o600, null);
    assert.equal(inode.mode & 0o7777, 0o644);
    assert.deepEqual(t.errors, []);
  });

  it("takes sizes and times from a handle of the embedder's own without reading its files (getMetadata())", async () => {
    const dir = tempDir({ 'a.txt': 'hello\n', 'src/y.c': 'int y;\n' });
    const t = await setup(dir, { metadata: true });
    t.ext.recheckMs = 50;
    assert.deepEqual(await t.ls('/mnt/src'), ['y.c']);
    assert.equal((await t.stat('/mnt/src/y.c')).size, 7);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'changed!\n');
    tick(60);
    assert.equal((await t.stat('/mnt/a.txt')).size, 9);
    assert.equal(t.calls.get('getFile') ?? 0, 0);
    assert.ok((t.calls.get('getMetadata') ?? 0) >= 3);
    // Its contents, when they are read.
    assert.equal(await t.read('/mnt/a.txt'), 'changed!\n');
    assert.equal(t.calls.get('getFile'), 1);
  });

  it('takes from getMetadata() only a size and a time, falls back to getFile() for anything else, and never asks the browser\'s handles', async () => {
    const answers: Record<string, unknown> = {
      'neg.txt': { size: -1, lastModified: 1 },
      'frac.txt': { size: 1.5, lastModified: 1 },
      'str.txt': { size: '4', lastModified: 1 },
      'big.txt': { size: 2 ** 53, lastModified: 1 },
      'nan.txt': { size: 4, lastModified: Number.NaN },
      'inf.txt': { size: 4, lastModified: Number.POSITIVE_INFINITY },
      'date.txt': { size: 4, lastModified: new Date(1) },
      'bigint.txt': { size: 4n, lastModified: 1 },
      'null.txt': null,
      'none.txt': undefined,
      'num.txt': 4,
    };
    const files: Record<string, string> = { 'ok.txt': 'okay' };
    for (const name of Object.keys(answers)) files[`d/${name}`] = 'four';
    const dir = tempDir(files);
    const pick = (real: { size: number; lastModified: number }, at: string) => {
      const name = path.basename(at);
      return name in answers ? answers[name] : real;
    };
    const t = await setup(dir, { metadata: pick });
    // Each file of d: a snapshot instead, its size and time right, no error.
    const before = t.calls.get('getFile') ?? 0;
    assert.deepEqual(await t.ls('/mnt/d'), Object.keys(answers).sort());
    assert.equal((t.calls.get('getFile') ?? 0) - before, Object.keys(answers).length);
    for (const name of Object.keys(answers)) {
      const st = await t.stat(`/mnt/d/${name}`);
      assert.deepEqual([st.size, st.mtime], [4, Math.floor(fs.statSync(path.join(dir, 'd', name)).mtimeMs)], name);
    }
    // A good answer: no snapshot.
    const snapshots = t.calls.get('getFile');
    assert.equal((await t.stat('/mnt/ok.txt')).size, 4);
    assert.equal(t.calls.get('getFile'), snapshots);
    // What it throws is the file's error, as getFile()'s would be, and no snapshot is taken instead: a file gone
    // meanwhile is left out of a listing (and is not there for stat), a refusal fails them.
    let why = 'NotFoundError';
    const calls = new Map<string, number>();
    const access = await handleAccess(
      fakeDirHandle(tempDir({ 'a.txt': 'a', 'b.txt': 'b' }), {
        calls,
        metadata: (real, at) => {
          if (at.endsWith('b.txt')) throw new DOMException(why, why);
          return real;
        },
      }),
      false,
    );
    assert.deepEqual((await access.list([])).map((e) => e.name), ['a.txt']);
    assert.equal(await access.stat(['b.txt']), null);
    why = 'NotAllowedError';
    await fails(access.list([]), E.ACCES);
    await fails(access.stat(['b.txt']), E.ACCES);
    why = 'TimeoutError';
    await fails(access.stat(['b.txt']), E.TIMEDOUT);
    assert.equal(calls.get('getFile') ?? 0, 0);
    access.close();
    // The browser's own file handles (FileSystemHandle) are not asked: their getFile() reads nothing.
    const g = globalThis as { FileSystemHandle?: unknown };
    const native = await setup(tempDir({ 'n/c.txt': 'cc' }), { metadata: true });
    g.FileSystemHandle = Object.getPrototypeOf(await (await fakeDirHandle(dir).getFileHandle('ok.txt'))).constructor;
    try {
      assert.deepEqual(await native.ls('/mnt/n'), ['c.txt']);
      assert.equal((await native.stat('/mnt/n/c.txt')).size, 2);
      assert.deepEqual([native.calls.get('getMetadata') ?? 0, native.calls.get('getFile')], [0, 1]);
    } finally {
      delete g.FileSystemHandle;
    }
  });

  it('writes a file back whole when it is closed, without copying what a write replaces', async () => {
    const dir = tempDir({ 'old.txt': 'old contents\n' });
    const t = await setup(dir);
    await t.write('/mnt/new.txt', 'brand new\n');
    assert.equal(t.host('new.txt'), 'brand new\n');
    assert.equal(t.calls.get('createWritable'), 1);
    // O_TRUNC and written whole: nothing to keep.
    await t.write('/mnt/old.txt', 'replaced\n');
    assert.equal(t.host('old.txt'), 'replaced\n');
    assert.equal(t.calls.get('createWritable(keep)'), undefined);
    // Appending keeps what the file has (the browser copies it).
    await t.write('/mnt/old.txt', 'and more\n', A.O_WRONLY | A.O_APPEND);
    assert.equal(t.host('old.txt'), 'replaced\nand more\n');
    assert.equal(t.calls.get('createWritable(keep)'), 1);
    // Two descriptors see each other's writes at once; the disk gets them at the last close.
    const a = await t.open('/mnt/old.txt');
    const b = await t.open('/mnt/old.txt', A.O_RDONLY);
    await a.pwriteAsync(text('R'), 0);
    assert.equal(str(await b.preadAsync(3, 0)), 'Rep');
    await t.close(a);
    assert.equal(t.host('old.txt'), 'replaced\nand more\n');
    await t.close(b);
    assert.equal(t.host('old.txt'), 'Replaced\nand more\n');
    assert.deepEqual(t.hostNames(), ['new.txt', 'old.txt'], 'no swap files left');
  });

  it('keeps a writer open for a large file, writes it once, and reads back what it handed over', async () => {
    const dir = tempDir();
    const t = await setup(dir);
    const f = await t.open('/mnt/big', A.O_RDWR | A.O_CREAT);
    const chunk = new Uint8Array(1 << 20);
    const total = HOLD * 3;
    for (let pos = 0; pos < total; pos += chunk.byteLength) {
      chunk.fill((pos >> 20) & 0xff);
      await f.write(null, chunk);
    }
    // Handed over, not written back yet: one writer, nothing copied.
    assert.equal(t.calls.get('createWritable'), 1);
    assert.equal(fs.statSync(path.join(dir, 'big')).size, 0);
    // Reading what was handed over writes it back first.
    assert.deepEqual([...(await f.preadAsync(2, 5 << 20))], [5, 5]);
    assert.equal(fs.statSync(path.join(dir, 'big')).size, total);
    // Cut, then made longer: zeros between.
    f.truncate(10);
    await f.pwriteAsync(text('end'), 100);
    await t.close(f);
    const disk = fs.readFileSync(path.join(dir, 'big'));
    assert.equal(disk.byteLength, 103);
    assert.deepEqual([...disk.subarray(0, 10)], Array(10).fill(0));
    assert.deepEqual([...disk.subarray(10, 100)], Array(90).fill(0));
    assert.equal(disk.subarray(100).toString(), 'end');
    assert.deepEqual(t.errors, []);
  });

  it('sees what changes on the disk once it looks again, and reads a file afresh', async () => {
    const dir = tempDir({ 'a.txt': 'one\n', 'gone.txt': 'x', 'sub/': '' });
    const t = await setup(dir);
    t.ext.recheckMs = 50;
    assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'gone.txt', 'sub']);
    const f = await t.open('/mnt/a.txt', A.O_RDONLY);
    assert.equal(str(await f.preadAsync(10, 0)), 'one\n');
    tick(20);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two, longer\n');
    fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n');
    fs.rmSync(path.join(dir, 'gone.txt'));
    fs.writeFileSync(path.join(dir, 'sub/inner.txt'), 'in\n');
    // Within the interval the box's idea stands.
    assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'gone.txt', 'sub']);
    tick(60);
    assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'new.txt', 'sub']);
    assert.equal((await t.stat('/mnt/a.txt')).size, 12);
    // The open file reads the new contents (its snapshot fails, and is taken again).
    assert.equal(str(await f.preadAsync(20, 0)), 'two, longer\n');
    await t.close(f);
    assert.equal(await t.read('/mnt/sub/inner.txt'), 'in\n');
    await t.call(() => t.vfs.stat(t.ctx, t.vfs.root, '/mnt/gone.txt', 0, null)).then(
      () => assert.fail('gone.txt is still there'),
      (err) => assert.equal(err.errno, E.NOENT),
    );
  });

  it('reads a file that another writer is replacing whole right then: the snapshot is taken again, no ENOENT', async () => {
    const dir = tempDir({ 'a.txt': 'one\n', 'b.txt': 'two\n', 'c.txt': 'three\n' });
    // The reads of a snapshot that fail as Chromium's do while a createWritable() elsewhere closes on the file.
    let reads = 0;
    let fail = (_n: number): boolean => false;
    const t = await setup(dir, { reading: () => (fail(++reads) ? 'NotFoundError' : undefined) });
    const snapshots = (): number => t.calls.get('getFile') ?? 0;
    // The snapshots a file's first read takes when none fails.
    let before = snapshots();
    assert.equal(await t.read('/mnt/b.txt'), 'two\n');
    const plain = snapshots() - before;
    // The first read fails: the file as it is all the same, from one snapshot more.
    [reads, fail, before] = [0, (n) => n === 1, snapshots()];
    assert.equal(await t.read('/mnt/a.txt'), 'one\n');
    assert.deepEqual([reads, snapshots() - before], [2, plain + 1], 'read again, from one snapshot more');
    assert.deepEqual(t.errors, []);
    // Every read failing so: the file's error after three snapshots more, not a loop.
    [reads, fail, before] = [0, () => true, snapshots()];
    await assert.rejects(t.read('/mnt/c.txt'), (err: KError) => err.errno === E.NOENT);
    assert.deepEqual([reads, snapshots() - before], [4, plain + 3], 'four reads, three snapshots more');
    // And read once it can be.
    fail = () => false;
    assert.equal(await t.read('/mnt/c.txt'), 'three\n');
    // A file that is really gone since it was opened: not there at the snapshot taken again.
    const f = await t.open('/mnt/a.txt', A.O_RDONLY);
    fs.rmSync(path.join(dir, 'a.txt'));
    [reads, fail, before] = [0, () => true, snapshots()];
    await assert.rejects(Promise.resolve(f.preadAsync(10, 0)), (err: KError) => err.errno === E.NOENT);
    assert.deepEqual([reads, snapshots() - before], [1, 1], 'one read, one snapshot asked for');
    await t.close(f);
  });

  it('is told what changes on the disk where the browser can (FileSystemObserver), and tells inotify', async () => {
    const { uninstall } = installFakeObserver();
    try {
      const dir = tempDir({ 'a.txt': 'one\n', 'sub/b.txt': 'b' });
      const t = await setup(dir);
      assert.equal(t.ext.watching, true);
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt']);
      // The box's own writes come back as news it already has.
      await t.write('/mnt/sub/c.txt', 'mine');
      await sleep(150);
      const lists = t.calls.get('entries');
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt', 'c.txt']);
      assert.equal(t.calls.get('entries'), lists);
      // inotify on the directory, as a watcher in the box (a dev server) would have.
      const sub = t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/sub', true, null);
      const events: string[] = [];
      const ino = new InotifyGroup();
      ino.enqueue = (_wd, mask, _cookie, name) => void events.push(`${mask & A.IN_CREATE ? 'create' : mask & A.IN_DELETE ? 'delete' : 'modify'} ${name}`);
      ino.addWatch(sub, A.IN_CREATE | A.IN_DELETE);
      fs.writeFileSync(path.join(dir, 'sub/new.txt'), 'outside');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'two, longer\n');
      fs.rmSync(path.join(dir, 'sub/b.txt'));
      // Seen with the clock standing still.
      await until(() => events.length >= 2, 'inotify');
      assert.deepEqual(await t.ls('/mnt/sub'), ['c.txt', 'new.txt']);
      await until(async () => (await t.stat('/mnt/a.txt')).size === 12, 'a.txt as written outside');
      assert.deepEqual(events.sort(), ['create new.txt', 'delete b.txt']);
    } finally {
      uninstall();
    }
  });

  it('weighs what it is told while it lists a directory against the list, and lists again if the box changed the disk meanwhile', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'a.txt': 'a', 'sub/x.txt': '' });
      const g = gate(dir);
      const t = await setup(dir, { listed: g.listed });
      assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'sub']);
      // Told of d, the box lists the directory, d there; before the list is in, d goes and c.txt comes.
      let held = g.hold();
      fs.mkdirSync(path.join(dir, 'd'));
      tell([{ type: 'appeared', relativePathComponents: ['d'] }]);
      await held;
      fs.rmdirSync(path.join(dir, 'd'));
      fs.writeFileSync(path.join(dir, 'c.txt'), 'c');
      tell([
        { type: 'disappeared', relativePathComponents: ['d'] },
        { type: 'appeared', relativePathComponents: ['c.txt'] },
      ]);
      g.open();
      await until(async () => (await t.ls('/mnt')).join() === 'a.txt,c.txt,sub', 'the list as the disk has it');
      // A list from while the box wrote a file back says nothing: the box lists again.
      const f = await t.open('/mnt/sub/x.txt', A.O_WRONLY);
      held = g.hold();
      fs.mkdirSync(path.join(dir, 'e'));
      tell([{ type: 'appeared', relativePathComponents: ['e'] }]);
      await held;
      await f.write(null, text('box'));
      await t.close(f);
      g.open();
      await until(async () => (await t.ls('/mnt')).includes('e'), 'e');
      assert.equal(t.host('sub/x.txt'), 'box');
    } finally {
      uninstall();
    }
  });

  it('reads a directory again when another is moved over it, and what it read below; inotify hears the difference', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'docs/a.txt': 'a', 'docs/sub/x.txt': 'x', 'next/b.txt': 'b', 'next/sub/y.txt': 'y' });
      const t = await setup(dir);
      assert.deepEqual(await t.ls('/mnt/docs'), ['a.txt', 'sub']);
      assert.deepEqual(await t.ls('/mnt/docs/sub'), ['x.txt']);
      const events: string[] = [];
      const ino = new InotifyGroup();
      ino.enqueue = (_wd, mask, _cookie, name) => void events.push(`${mask & A.IN_CREATE ? 'create' : 'delete'} ${name}`);
      ino.addWatch(t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/docs', true, null), A.IN_CREATE | A.IN_DELETE);
      // Outside: mv docs docs.old && mv next docs. What the box is told: two moves, nothing of what they hold.
      fs.renameSync(path.join(dir, 'docs'), path.join(dir, 'docs.old'));
      fs.renameSync(path.join(dir, 'next'), path.join(dir, 'docs'));
      tell([
        { type: 'moved', relativePathComponents: ['docs.old'], relativePathMovedFrom: ['docs'] },
        { type: 'moved', relativePathComponents: ['docs'], relativePathMovedFrom: ['next'] },
      ]);
      // A program watching docs hears of it without a look of its own.
      await until(() => events.length >= 2, 'inotify');
      assert.deepEqual(events.sort(), ['create b.txt', 'delete a.txt']);
      assert.deepEqual(await t.ls('/mnt'), ['docs', 'docs.old']);
      assert.deepEqual(await t.ls('/mnt/docs'), ['b.txt', 'sub']);
      assert.deepEqual(await t.ls('/mnt/docs/sub'), ['y.txt']);
      assert.equal(await t.read('/mnt/docs/sub/y.txt'), 'y');
      assert.deepEqual(await t.ls('/mnt/docs.old/sub'), ['x.txt']);
      assert.deepEqual(t.errors, []);
    } finally {
      uninstall();
    }
  });

  it('reads a directory again when told only that it appeared, though the box has read it (filled meanwhile)', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'a.txt': 'a' });
      const t = await setup(dir);
      assert.deepEqual(await t.ls('/mnt'), ['a.txt']);
      // Outside: docs is made and one file written; the box hears of something else and lists the top.
      fs.mkdirSync(path.join(dir, 'docs'));
      fs.writeFileSync(path.join(dir, 'docs/one.txt'), '1');
      fs.writeFileSync(path.join(dir, 'z.txt'), 'z');
      tell([{ type: 'appeared', relativePathComponents: ['z.txt'] }]);
      await until(async () => (await t.ls('/mnt')).includes('docs'), 'docs listed');
      assert.deepEqual(await t.ls('/mnt/docs'), ['one.txt']);
      // More is written there before the browser watches docs: all the box is told is that docs appeared.
      fs.writeFileSync(path.join(dir, 'docs/two.txt'), '2');
      tell([{ type: 'appeared', relativePathComponents: ['docs'] }]);
      assert.deepEqual(await t.ls('/mnt/docs'), ['one.txt', 'two.txt']);
    } finally {
      uninstall();
    }
  });

  it("hears the directories it makes and moves come back without listing them, however many (npm install on the mount)", async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'package.json': '{}' });
      const t = await setup(dir);
      assert.deepEqual(await t.ls('/mnt'), ['package.json']);
      const before = { entries: t.calls.get('entries')!, getFile: t.calls.get('getFile') ?? 0 };
      // As npm extracts packages: 100 of them, three directories deep, two files in each directory (300 and 600),
      // then one moved; each change comes back as the browser reports it, once the box made it.
      const appeared = (p: string) => tell([{ type: 'appeared', relativePathComponents: p.split('/') }]);
      await t.mkdir('/mnt/m');
      appeared('m');
      const dirs = (p: string) => [`m/${p}`, `m/${p}/lib`, `m/${p}/lib/x`];
      for (let p = 0; p < 100; p++) {
        for (const d of dirs(`p${p}`)) {
          await t.mkdir(`/mnt/${d}`);
          appeared(d);
          for (const f of ['a.js', 'package.json']) {
            await t.write(`/mnt/${d}/${f}`, d);
            appeared(`${d}/${f}`);
          }
        }
      }
      await t.rename('/mnt/m/p0', '/mnt/m/q0');
      for (const d of dirs('q0')) {
        appeared(d);
        for (const f of ['a.js', 'package.json']) tell([{ type: 'moved', relativePathComponents: `${d}/${f}`.split('/'), relativePathMovedFrom: `${d.replace('q0', 'p0')}/${f}`.split('/') }]);
      }
      // Then all of it used: every directory listed, every file looked at.
      for (const p of ['q0', ...Array.from({ length: 99 }, (_, i) => `p${i + 1}`)]) {
        for (const d of dirs(p)) {
          assert.equal((await t.ls(`/mnt/${d}`)).length, d.endsWith('/x') ? 2 : 3);
          for (const f of ['a.js', 'package.json']) assert.equal((await t.stat(`/mnt/${d}/${f}`)).size, d.length);
        }
      }
      const calls = { entries: t.calls.get('entries')! - before.entries, getFile: (t.calls.get('getFile') ?? 0) - before.getFile };
      console.log(`  300 directories and 600 files the box made, one moved, then used: ${calls.entries} listings, ${calls.getFile} snapshots`);
      // Not a directory listed for it. (Each file is asked once more as it comes back: another may have been moved over it.)
      assert.equal(calls.entries, 0);
      assert.deepEqual(t.errors, []);
    } finally {
      uninstall();
    }
  });

  it('sees a directory swapped for another by the clock where nothing tells it (no FileSystemObserver)', async () => {
    const dir = tempDir({ 'docs/a.txt': 'a', 'docs/sub/x.txt': 'x', 'next/b.txt': 'b', 'next/sub/y.txt': 'y' });
    const t = await setup(dir);
    assert.equal(t.ext.watching, false);
    assert.deepEqual(await t.ls('/mnt/docs'), ['a.txt', 'sub']);
    assert.deepEqual(await t.ls('/mnt/docs/sub'), ['x.txt']);
    fs.renameSync(path.join(dir, 'docs'), path.join(dir, 'docs.old'));
    fs.renameSync(path.join(dir, 'next'), path.join(dir, 'docs'));
    // Within the interval what the box knows stands; once it is over each directory is listed again as it is used.
    assert.deepEqual(await t.ls('/mnt/docs'), ['a.txt', 'sub']);
    tick(t.ext.recheckMs);
    assert.deepEqual(await t.ls('/mnt'), ['docs', 'docs.old']);
    assert.deepEqual(await t.ls('/mnt/docs'), ['b.txt', 'sub']);
    assert.deepEqual(await t.ls('/mnt/docs/sub'), ['y.txt']);
    assert.deepEqual(await t.ls('/mnt/docs.old/sub'), ['x.txt']);
  });

  it('tells of a file changed outside however the box sees it first: opening it, or told (a git index)', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ '.git/index': 'old index' });
      const t = await setup(dir);
      const told: string[] = [];
      t.ext.onOutsideChange = (p) => void told.push(p.join('/'));
      const replace = (text: string): void => {
        fs.writeFileSync(path.join(dir, '.git/index.lock'), text);
        fs.renameSync(path.join(dir, '.git/index.lock'), path.join(dir, '.git/index'));
      };
      const moved = { type: 'moved', relativePathComponents: ['.git', 'index'], relativePathMovedFrom: ['.git', 'index.lock'] };
      assert.equal(await t.read('/mnt/.git/index'), 'old index');
      // Outside (git checkout on the host): a new index moved over the old one. The box's git opens it before
      // the news is in, and rewrites it as git status does (its own index.lock moved over it); the news comes after.
      replace('the new index, longer');
      assert.equal(await t.read('/mnt/.git/index'), 'the new index, longer');
      assert.deepEqual(told, ['.git/index']);
      await t.write('/mnt/.git/index.lock', 'the new index, refreshed');
      await t.rename('/mnt/.git/index.lock', '/mnt/.git/index');
      tell([moved]);
      assert.equal((await t.stat('/mnt/.git/index')).size, 24);
      assert.deepEqual(told, ['.git/index'], 'what the box wrote itself is no news');
      // Told before the box looks: as before.
      replace('another branch');
      tell([moved]);
      assert.equal(await t.read('/mnt/.git/index'), 'another branch');
      assert.deepEqual(told, ['.git/index', '.git/index']);
    } finally {
      uninstall();
    }
  });

  it('reads a file again when another is moved over it, as git moves index.lock over its index', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ index: 'old' });
      const t = await setup(dir);
      assert.equal((await t.stat('/mnt/index')).size, 3);
      fs.writeFileSync(path.join(dir, 'index.lock'), 'new index');
      fs.renameSync(path.join(dir, 'index.lock'), path.join(dir, 'index'));
      // What the box hears: index.lock went (it never had it), index appeared where it has one.
      tell([{ type: 'moved', relativePathComponents: ['index'], relativePathMovedFrom: ['index.lock'] }]);
      await until(async () => (await t.stat('/mnt/index')).size === 9, 'the index moved there');
      assert.equal(await t.read('/mnt/index'), 'new index');
    } finally {
      uninstall();
    }
  });

  it('lists all again where the browser cannot say what changed, and checks by the clock once it stops telling', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'sub/b.txt': 'b' });
      const t = await setup(dir);
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt']);
      // Not told: what the box has stands, however long.
      fs.writeFileSync(path.join(dir, 'sub/c.txt'), 'c');
      tick(t.ext.recheckMs * 10);
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt']);
      // Too much to tell (the observer's records overflowed).
      tell([{ type: 'unknown', relativePathComponents: [] }]);
      await until(async () => (await t.ls('/mnt/sub')).length === 2, 'sub listed again');
      // The observer fails: everything is listed again, and from then on checked by the clock.
      fs.writeFileSync(path.join(dir, 'sub/d.txt'), 'd');
      tell([{ type: 'errored', relativePathComponents: [] }]);
      assert.equal(t.ext.watching, false);
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt', 'c.txt', 'd.txt']);
      fs.writeFileSync(path.join(dir, 'sub/e.txt'), 'e');
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt', 'c.txt', 'd.txt']);
      tick(t.ext.recheckMs);
      assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt', 'c.txt', 'd.txt', 'e.txt']);
    } finally {
      uninstall();
    }
  });

  it('reads a directory it made again when another is moved over it, though the news of its own making was lost', async () => {
    const { tell, uninstall } = installFakeObserver({ watch: false });
    try {
      const dir = tempDir({ 'next/b.txt': 'b', 'next/sub/y.txt': 'y' });
      const t = await setup(dir);
      assert.deepEqual(await t.ls('/mnt'), ['next']);
      // The box makes a directory and fills it. That it appeared is never told: the observer's records overflowed,
      // which it does say. Everything is listed again, and the box no longer waits for news of its own.
      await t.mkdir('/mnt/out');
      await t.write('/mnt/out/a.txt', 'a');
      fs.writeFileSync(path.join(dir, 'out/more.txt'), 'm');
      tell([{ type: 'unknown', relativePathComponents: [] }]);
      await until(async () => (await t.ls('/mnt/out')).join() === 'a.txt,more.txt', 'out listed again');
      // Outside: mv out out.old && mv next out. Told of the directories only: not the box's own doing.
      fs.renameSync(path.join(dir, 'out'), path.join(dir, 'out.old'));
      fs.renameSync(path.join(dir, 'next'), path.join(dir, 'out'));
      tell([
        { type: 'moved', relativePathComponents: ['out.old'], relativePathMovedFrom: ['out'] },
        { type: 'moved', relativePathComponents: ['out'], relativePathMovedFrom: ['next'] },
      ]);
      await until(async () => (await t.ls('/mnt')).join() === 'out,out.old', 'the top listed again');
      assert.deepEqual(await t.ls('/mnt/out'), ['b.txt', 'sub']);
      assert.equal(await t.read('/mnt/out/sub/y.txt'), 'y');
      assert.deepEqual(await t.ls('/mnt/out.old'), ['a.txt', 'more.txt']);
      assert.deepEqual(t.errors, []);
    } finally {
      uninstall();
    }
  });

  it('keeps its own idea of a file while it writes it', async () => {
    const dir = tempDir({ 'a.txt': '' });
    const t = await setup(dir);
    t.ext.recheckMs = 50;
    const f = await t.open('/mnt/a.txt', A.O_WRONLY);
    await f.write(null, text('box'));
    tick(60);
    assert.equal((await t.stat('/mnt/a.txt')).size, 3);
    await t.close(f);
    assert.equal(t.host('a.txt'), 'box');
    assert.equal((await t.stat('/mnt/a.txt')).size, 3);
  });

  it('forgets what it knows of a path when the embedder says so (invalidate): the next look asks the disk', async () => {
    const dir = tempDir({ 'a.txt': 'one\n', 'sub/b.txt': 'b', 'd/x.txt': 'x', 'd/e/y.txt': 'y', 'd/e/f/z.txt': 'z' });
    // A handle whose snapshot is a copy (storage elsewhere): what it gave reads as it was, whatever changes since.
    const t = await setup(dir, { copy: true });
    const invalidate = (p: string, recursive = false) => t.ext.invalidate(t.ext.root, p.split('/').filter((n) => n !== ''), recursive);
    for (const d of ['/mnt/sub', '/mnt/d', '/mnt/d/e', '/mnt/d/e/f']) await t.ls(d);
    const f = await t.open('/mnt/a.txt', A.O_RDONLY);
    assert.equal(str(await f.preadAsync(20, 0)), 'one\n');
    // The page writes through the handle (it cannot tell the box). The clock stands still: what the box knows stands.
    fs.writeFileSync(path.join(dir, 'sub/new.txt'), 'new\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two, longer\n');
    assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt']);
    assert.equal((await t.stat('/mnt/a.txt')).size, 4);
    assert.equal(str(await f.preadAsync(20, 0)), 'one\n');
    // A file the box does not know yet: its directory is asked again at the next look.
    invalidate('/sub/new.txt');
    assert.deepEqual(await t.ls('/mnt/sub'), ['b.txt', 'new.txt']);
    assert.equal(await t.read('/mnt/sub/new.txt'), 'new\n');
    // A file it knows: its size, time and contents, an open one's too.
    invalidate('/a.txt');
    assert.equal((await t.stat('/mnt/a.txt')).size, 12);
    assert.equal(str(await f.preadAsync(20, 0)), 'two, longer\n');
    await t.close(f);
    // A directory: its list; what is below it only with recursive.
    for (const p of ['d/new1', 'd/e/new2', 'd/e/f/new3']) fs.writeFileSync(path.join(dir, p), p);
    invalidate('/d');
    assert.deepEqual(await t.ls('/mnt/d'), ['e', 'new1', 'x.txt']);
    assert.deepEqual(await t.ls('/mnt/d/e'), ['f', 'y.txt']);
    invalidate('/d', true);
    assert.deepEqual(await t.ls('/mnt/d/e'), ['f', 'new2', 'y.txt']);
    assert.deepEqual(await t.ls('/mnt/d/e/f'), ['new3', 'z.txt']);
    // Paths the box does not know at all: the nearest directory it has read says.
    fs.mkdirSync(path.join(dir, 'made/deep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'made/deep/m.txt'), 'm');
    invalidate('/made/deep/m.txt');
    assert.equal(await t.read('/mnt/made/deep/m.txt'), 'm');
    // Something gone, a directory become a file: seen too.
    fs.rmSync(path.join(dir, 'd/e'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'd/e'), 'a file now');
    invalidate('/d/e', true);
    assert.equal((await t.stat('/mnt/d/e')).mode & A.S_IFMT, A.S_IFREG);
    assert.deepEqual(t.errors, []);
  });

  it('asks the disk nothing to invalidate, nor more than a look asks however many files it knows', async () => {
    /** The calls after invalidating everything and looking at one file, in a tree of `dirs` directories of 10 files. */
    const after = async (dirs: number) => {
      const files: Record<string, string> = {};
      for (let d = 0; d < dirs; d++) for (let i = 0; i < 10; i++) files[`skills/s${d}/f${i}.md`] = `${d}.${i}`;
      const t = await setup(tempDir(files), { metadata: true });
      for (let d = 0; d < dirs; d++) await t.ls(`/mnt/skills/s${d}`);
      t.calls.clear();
      t.ext.invalidate(t.ext.root, [], true);
      // Nothing is listed now, nor soon (no program watches).
      await sleep(150);
      const meanwhile = [...t.calls.values()].reduce((a, b) => a + b, 0);
      assert.equal((await t.stat('/mnt/skills/s3/f1.md')).size, 3);
      return { meanwhile, look: Object.fromEntries(t.calls) };
    };
    const small = await after(5);
    const large = await after(200);
    assert.deepEqual([small.meanwhile, large.meanwhile], [0, 0]);
    // The top, skills, and s3 listed again: s3's ten files' sizes; nothing of the other directories.
    assert.deepEqual(small.look, { entries: 3, getMetadata: 10 });
    assert.deepEqual(large.look, small.look);
  });

  it('tells a program watching a directory (inotify) of what invalidate() finds, without a look; leaves what the box writes alone', async () => {
    const dir = tempDir({ 'sub/b.txt': 'b', 'w.txt': '' });
    const t = await setup(dir);
    const sub = t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/sub', true, null);
    await t.ls('/mnt/sub');
    const events: string[] = [];
    const ino = new InotifyGroup();
    ino.enqueue = (_wd, mask, _cookie, name) => void events.push(`${mask & A.IN_CREATE ? 'create' : mask & A.IN_DELETE ? 'delete' : 'modify'} ${name}`);
    ino.addWatch(sub, A.IN_CREATE | A.IN_DELETE | A.IN_MODIFY);
    fs.writeFileSync(path.join(dir, 'sub/new.txt'), 'new');
    fs.writeFileSync(path.join(dir, 'sub/b.txt'), 'b, longer');
    t.ext.invalidate(t.ext.root, ['sub', 'new.txt'], false);
    await until(() => events.length >= 2, 'inotify');
    assert.deepEqual(events.sort(), ['create new.txt', 'modify b.txt']);
    // What the box is writing is the box's until it is written back.
    const f = await t.open('/mnt/w.txt', A.O_WRONLY);
    await f.write(null, text('box'));
    fs.writeFileSync(path.join(dir, 'w.txt'), 'from outside, longer');
    t.ext.invalidate(t.ext.root, ['w.txt'], false);
    assert.equal((await t.stat('/mnt/w.txt')).size, 3);
    await t.close(f);
    assert.equal(t.host('w.txt'), 'box');
  });

  it('checks again after invalidate() even what a look under way was reading then', async () => {
    const dir = tempDir({ 'sub/a.txt': 'a' });
    const g = gate(path.join(dir, 'sub'));
    const t = await setup(dir, { listed: g.listed });
    assert.deepEqual(await t.ls('/mnt/sub'), ['a.txt']);
    t.ext.invalidate(t.ext.root, ['sub'], false);
    const held = g.hold();
    const under = t.ls('/mnt/sub');
    // The list is read (a.txt only) and held when the page writes and says so.
    await held;
    fs.writeFileSync(path.join(dir, 'sub/b.txt'), 'b');
    t.ext.invalidate(t.ext.root, ['sub', 'b.txt'], false);
    g.open();
    await under;
    assert.deepEqual(await t.ls('/mnt/sub'), ['a.txt', 'b.txt']);
  });

  it('keeps symbolic links in memory; refuses hard links, special files and names the disk would not take', async () => {
    const dir = tempDir();
    const t = await setup(dir);
    await t.write('/mnt/f', 'x');
    await t.call(() => t.vfs.symlink(t.ctx, t.cred, 'f', t.vfs.root, '/mnt/l', null));
    assert.equal(await t.read('/mnt/l'), 'x');
    assert.deepEqual(await t.ls('/mnt'), ['f', 'l']);
    await fails(t.call(() => t.vfs.link(t.ctx, t.cred, t.vfs.root, '/mnt/f', t.vfs.root, '/mnt/h', true, null)), E.PERM);
    await fails(t.call(() => t.vfs.mknod(t.ctx, t.cred, t.vfs.root, '/mnt/p', A.S_IFIFO | 0o644, 0, null)), E.PERM);
    await fails(t.write('/mnt/a\\b', 'x'), E.INVAL);
    assert.deepEqual(t.hostNames(), ['f']);
    await t.unlink('/mnt/l');
    assert.deepEqual(await t.ls('/mnt'), ['f']);
  });

  it('refuses names beyond ASCII (EILSEQ) where the browser cannot take them, asking once; asks nothing for ASCII', async () => {
    const nonAscii = /[^\x00-\x7f]/;
    /** A handle whose getFileHandle() at the top records the names it is asked. */
    const recorded = (dir: string, opts: FakeOptions) => {
      const fake = fakeDirHandle(dir, opts);
      const asked: string[] = [];
      const root = Object.assign(Object.create(fake), {
        getFileHandle: (name: string, o?: { create?: boolean }) => (asked.push(name), fake.getFileHandle(name, o)),
      }) as DirHandleLike;
      return { root, asked };
    };
    const warned: string[] = [];
    const warn = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args.join(' '));
    try {
      // Chromium on Linux outside a UTF-8 locale: each such name is the directory it is in.
      const dir = tempDir({ 'keep.txt': 'k' });
      const bad = recorded(dir, { asciiOnly: true });
      const access = await handleAccess(bad.root, false);
      await access.create(['a.txt'], false);
      assert.equal((await access.stat(['a.txt']))?.dir, false);
      assert.equal(bad.asked.filter((n) => nonAscii.test(n)).length, 0);
      await fails(access.create(['会议.txt'], false), E.ILSEQ);
      // Was EEXIST (the directory itself is there), and a recursive remove took the whole directory.
      await fails(access.create(['会议'], true), E.ILSEQ);
      await fails(access.remove(['会议'], true), E.ILSEQ);
      await fails(access.list(['会议']), E.ILSEQ);
      await fails(access.writer(['a.txt', 'é'], false), E.ILSEQ);
      assert.equal(bad.asked.filter((n) => nonAscii.test(n)).length, 1);
      assert.deepEqual(fs.readdirSync(dir).sort(), ['a.txt', 'keep.txt']);
      assert.equal(warned.length, 1);
      assert.match(warned[0], /UTF-8 locale.*LANG=C\.UTF-8/);
      // The same through the kernel's file system.
      const t = await setup(tempDir(), { asciiOnly: true });
      await fails(t.write('/mnt/会议.txt', 'x'), E.ILSEQ);
      await fails(t.mkdir('/mnt/会议'), E.ILSEQ);
      await t.write('/mnt/a.txt', 'a');
      assert.equal(warned.length, 2);

      // A browser that takes them: asked once, then as any other name.
      const good = recorded(tempDir(), {});
      const ok = await handleAccess(good.root, false);
      await ok.create(['会议.txt'], false);
      await ok.create(['テスト'], true);
      assert.deepEqual((await ok.list([])).map((e) => e.name).sort(), ['テスト', '会议.txt']);
      assert.equal(good.asked.filter((n) => nonAscii.test(n) && n !== '会议.txt' && n !== 'テスト').length, 1);
      assert.equal(warned.length, 2);
    } finally {
      console.warn = warn;
    }
  });

  it('renames, removes and moves directories one file at a time', async () => {
    const dir = tempDir({ 'd/a.txt': 'a', 'd/e/b.txt': 'b', 'keep.txt': 'k' });
    const t = await setup(dir);
    // A directory not read yet is read whole before it moves.
    await t.rename('/mnt/d', '/mnt/moved');
    assert.deepEqual(t.hostNames(), ['keep.txt', 'moved']);
    assert.equal(t.host('moved/e/b.txt'), 'b');
    await t.rename('/mnt/keep.txt', '/mnt/moved/a.txt');
    assert.equal(t.host('moved/a.txt'), 'k');
    await fails(t.rmdir('/mnt/moved'), E.NOTEMPTY);
    await t.unlink('/mnt/moved/e/b.txt');
    await t.rmdir('/mnt/moved/e');
    assert.deepEqual(t.hostNames('moved'), ['a.txt']);
    assert.deepEqual(t.errors, []);
  });

  it('folds case where the disk does, as vfat', async () => {
    const dir = tempDir({ 'README.md': 'read me\n' });
    const t = await setup(dir, { foldCase: true });
    assert.equal(t.ext.foldsCase, true);
    assert.equal(await t.read('/mnt/readme.MD'), 'read me\n');
    await fails(t.open('/mnt/Readme.md', A.O_WRONLY | A.O_CREAT | A.O_EXCL), E.EXIST);
    // Only the case changes.
    await t.rename('/mnt/README.md', '/mnt/Readme.md');
    assert.deepEqual(t.hostNames(), ['Readme.md']);
    assert.deepEqual(await t.ls('/mnt'), ['Readme.md']);
    // Without folding (Linux), the other case is another file.
    const u = await setup(tempDir({ 'README.md': 'x' }));
    assert.equal(u.ext.foldsCase, false);
    assert.equal(await u.exists('/mnt/readme.md'), false);
  });

  it('finds out about case from names that are there, making none to probe with', async () => {
    // Names without letters at the top, one a little way down.
    const deep = tempDir({ '1/2/Name.txt': 'n', '3': '' });
    const d = await setup(deep, { foldCase: true });
    assert.equal(d.ext.foldsCase, true);
    assert.equal(d.calls.get('getFileHandle(create)') ?? 0, 0);
    // An empty directory: not known until a name with letters appears, the box's own here.
    const dir = tempDir();
    const t = await setup(dir, { foldCase: true });
    assert.equal(t.ext.foldsCase, false);
    await t.write('/mnt/123', 'digits');
    assert.equal(t.ext.foldsCase, false);
    await t.write('/mnt/Foo.txt', 'foo');
    await t.ext.drain();
    assert.equal(t.ext.foldsCase, true);
    assert.equal(await t.read('/mnt/FOO.TXT'), 'foo');
    assert.deepEqual(t.hostNames(), ['123', 'Foo.txt']);
    // Read-only and empty: nothing is made, ever.
    const r = await setup(tempDir(), { foldCase: true, readOnly: true });
    assert.equal(r.ext.foldsCase, false);
    assert.equal(r.calls.get('getFileHandle(create)'), undefined);
  });

  it('keeps a file removed while open in memory, leaving nothing on the disk', async () => {
    const dir = tempDir({ 'open.txt': 'held open\n', 'target.txt': 'old target\n', big: '' });
    fs.truncateSync(path.join(dir, 'big'), KEEP_REMOVED + 1);
    const t = await setup(dir);
    const f = await t.open('/mnt/open.txt');
    await f.pwriteAsync(text('HELD'), 0);
    await t.unlink('/mnt/open.txt');
    assert.deepEqual(t.hostNames(), ['big', 'target.txt']);
    // Still read and written through the descriptor, with what the disk had and what the box wrote.
    assert.equal(str(await f.preadAsync(100, 0)), 'HELD open\n');
    await f.pwriteAsync(text('more'), 10);
    assert.equal(str(await f.preadAsync(100, 0)), 'HELD open\nmore');
    // Up to a limit; past it, ENOSPC.
    await fails(Promise.resolve().then(() => f.pwriteAsync(text('x'), KEEP_REMOVED)), E.NOSPC);
    await t.close(f);
    // Renamed over while open: the old contents stay readable, the disk has the new file.
    const g = await t.open('/mnt/target.txt', A.O_RDONLY);
    await t.write('/mnt/new.txt', 'new target\n');
    await t.rename('/mnt/new.txt', '/mnt/target.txt');
    assert.equal(t.host('target.txt'), 'new target\n');
    assert.equal(str(await g.preadAsync(100, 0)), 'old target\n');
    await t.close(g);
    assert.deepEqual(t.hostNames(), ['big', 'target.txt']);
    // A file too large to keep: removing it while open is refused.
    const b = await t.open('/mnt/big', A.O_RDONLY);
    await fails(t.unlink('/mnt/big'), E.BUSY);
    await t.close(b);
    await t.unlink('/mnt/big');
    assert.deepEqual(t.hostNames(), ['target.txt']);
    assert.deepEqual(t.errors, []);
  });

  it('keeps an overlay of execute bits and links in memory, seeded, and the disk wins', async () => {
    const dir = tempDir({ 'run.sh': '#!/bin/sh\n', 'a.txt': 'a', 'deep/er/tool': 'bin', 'deep/x.txt': 'x', 'real': 'on disk' });
    const t = await setup(dir);
    const seed = (entries: { path: string[]; exec?: boolean; link?: string }[], replace = true) => t.ext.seed(entries, replace);
    // Into a directory not read yet too (applied when it is read); a link where the disk has a file does not hide it.
    seed([
      { path: ['run.sh'], exec: true },
      { path: ['deep', 'er', 'tool'], exec: true },
      { path: ['link'], link: 'a.txt' },
      { path: ['deep', 'er', 'up'], link: '../x.txt' },
      { path: ['real'], link: 'a.txt' },
    ]);
    assert.equal((await t.stat('/mnt/run.sh')).mode & 0o777, 0o755);
    assert.equal((await t.stat('/mnt/a.txt')).mode & 0o777, 0o644);
    assert.equal((await t.stat('/mnt/deep/er/tool')).mode & 0o777, 0o755);
    assert.equal(await t.read('/mnt/link'), 'a');
    assert.equal(await t.read('/mnt/deep/er/up'), 'x');
    assert.equal(await t.read('/mnt/real'), 'on disk');
    // The box's own: a link and an execute bit, which a later seed leaves alone; what the seed no longer says goes.
    await t.call(() => t.vfs.symlink(t.ctx, t.cred, 'x.txt', t.vfs.root, '/mnt/mine', null));
    t.vfs.chmod(t.vfs.resolveInode(t.ctx, t.vfs.root, '/mnt/a.txt', true, null), t.cred, 0o755, null);
    seed([{ path: ['deep', 'er', 'tool'], exec: true }]);
    assert.deepEqual(await t.ls('/mnt'), ['a.txt', 'deep', 'mine', 'real', 'run.sh']);
    assert.equal((await t.stat('/mnt/run.sh')).mode & 0o777, 0o644);
    assert.equal((await t.stat('/mnt/a.txt')).mode & 0o777, 0o755);
    assert.deepEqual(await t.ls('/mnt/deep/er'), ['tool']);
    // Links move in memory, also inside a directory that moves; one put over a file removes the file from the disk.
    await t.rename('/mnt/mine', '/mnt/deep/moved');
    await t.rename('/mnt/deep', '/mnt/deep2');
    assert.equal(await t.read('/mnt/deep2/moved'), 'x', 'a relative link resolves where it now is');
    await fails(t.rmdir('/mnt/deep2/er'), E.NOTEMPTY);
    await t.rename('/mnt/deep2/moved', '/mnt/run.sh');
    assert.deepEqual(t.hostNames(), ['a.txt', 'deep2', 'real']);
    assert.deepEqual(t.hostNames('deep2'), ['er', 'x.txt']);
    // Nothing of the overlay is on the disk; something real that appears under a link's name wins.
    t.ext.recheckMs = 50;
    await t.call(() => t.vfs.symlink(t.ctx, t.cred, 'a.txt', t.vfs.root, '/mnt/soon', null));
    fs.writeFileSync(path.join(dir, 'soon'), 'real now');
    tick(60);
    assert.equal(await t.read('/mnt/soon'), 'real now');
    assert.deepEqual(t.errors, []);
  });

  it('keeps the chosen subdirectories in memory, hiding what the disk has there', async () => {
    const dir = tempDir({ 'package.json': '{}', 'node_modules/old/index.js': 'host', 'pkg/a/node_modules/': '' });
    const t = await setup(dir, { local: ['node_modules', '**/node_modules'] });
    assert.deepEqual(await t.ls('/mnt/node_modules'), []);
    await t.mkdir('/mnt/node_modules/dep');
    await t.write('/mnt/node_modules/dep/index.js', 'box');
    assert.equal(await t.read('/mnt/node_modules/dep/index.js'), 'box');
    assert.deepEqual(t.hostNames('node_modules'), ['old']);
    // Anywhere below too, and made by the box.
    assert.deepEqual(await t.ls('/mnt/pkg/a/node_modules'), []);
    await t.mkdir('/mnt/pkg/b');
    await t.mkdir('/mnt/pkg/b/node_modules');
    await t.write('/mnt/pkg/b/node_modules/x', 'y');
    assert.deepEqual(t.hostNames('pkg/b'), []);
    // Removed and made again (npm ci), and not moved across.
    await fails(t.rename('/mnt/pkg/b/node_modules', '/mnt/pkg/nm'), E.XDEV);
    await t.unlink('/mnt/pkg/b/node_modules/x');
    await t.rmdir('/mnt/pkg/b/node_modules');
    await t.mkdir('/mnt/pkg/b/node_modules');
    assert.notEqual((await t.stat('/mnt/node_modules')).dev, (await t.stat('/mnt')).dev);
  });

  it('leaves out of those kept in memory what an entry after "!" names, written as the others; exclusions alone are EINVAL', async () => {
    const dir = tempDir({ 'node_modules/a/x': 'host', 'packages/legacy/node_modules/b/y': 'host', 'packages/new/node_modules/c/z': 'host' });
    const t = await setup(dir, { local: ['**/node_modules', '!packages/legacy/node_modules'] });
    assert.deepEqual(await t.ls('/mnt/node_modules'), []);
    assert.deepEqual(await t.ls('/mnt/packages/new/node_modules'), []);
    assert.equal(await t.read('/mnt/packages/legacy/node_modules/b/y'), 'host');
    // What the box makes goes by the same rules.
    await t.mkdir('/mnt/packages/other');
    await t.mkdir('/mnt/packages/other/node_modules');
    await t.write('/mnt/packages/legacy/node_modules/b/w', 'box');
    assert.deepEqual(t.hostNames('packages'), ['legacy', 'new', 'other']);
    assert.deepEqual(t.hostNames('packages/other'), []);
    assert.equal(t.host('packages/legacy/node_modules/b/w'), 'box');
    // "**/name" after "!" too; an exclusion wins whatever the order.
    const all = await setup(dir, { local: ['!**/node_modules', 'node_modules', '**/node_modules'] });
    assert.deepEqual(await all.ls('/mnt/node_modules'), ['a']);
    for (const local of [['!node_modules'], ['!**/node_modules', '!a'], ['node_modules', '!'], ['!**'], ['!../x']]) {
      await fails(setup(dir, { local }), E.INVAL);
    }
  });

  it("gives back to the box's limits what the subdirectories kept in memory were charged, once it is unmounted", async () => {
    const k = createKernel({ log: () => {}, workerPool: 0 });
    try {
      k.mkdirp('/mnt/p');
      const before = [k.quota.fsUsed, k.quota.filesUsed];
      await mount(k, '/mnt/p', { type: 'directory', handle: fakeDirHandle(tempDir({ 'node_modules/': '' })), local: ['node_modules'] });
      k.mkdirp('/mnt/p/node_modules/dep');
      k.writeFile('/mnt/p/node_modules/dep/a.bin', new Uint8Array(100_000));
      assert.equal(k.quota.fsUsed - before[0], 100_000);
      await unmount(k, '/mnt/p');
      assert.deepEqual([k.quota.fsUsed, k.quota.filesUsed], before);
    } finally {
      k.stop();
    }
  });

  it('removes or moves a directory that holds one of the disk hidden by one kept in memory only as the disk can: the hidden one stays', async () => {
    const dir = tempDir({ 'pkg/a.js': 'a', 'pkg/node_modules/dep/index.js': 'host', 'deep/x/node_modules/': '', 'empty/': '' });
    const t = await setup(dir, { local: ['**/node_modules'] });
    await t.write('/mnt/pkg/node_modules/mine.js', 'box');
    // rm -rf /mnt/pkg, as rm goes about it: what the box shows goes, the directory does not.
    await t.unlink('/mnt/pkg/node_modules/mine.js');
    await t.rmdir('/mnt/pkg/node_modules');
    await t.unlink('/mnt/pkg/a.js');
    await fails(t.rmdir('/mnt/pkg'), E.NOTEMPTY);
    assert.deepEqual(await t.ls('/mnt'), ['deep', 'empty', 'pkg']);
    tick(2000);
    assert.deepEqual(await t.ls('/mnt'), ['deep', 'empty', 'pkg']);
    // Nor does a directory go over it.
    await fails(t.rename('/mnt/empty', '/mnt/pkg'), E.NOTEMPTY);
    // Moved one entry at a time, it would leave the hidden one behind: EXDEV (mv copies and removes instead).
    await fails(t.rename('/mnt/deep', '/mnt/deep2'), E.XDEV);
    assert.deepEqual(await t.ls('/mnt/deep/x'), ['node_modules']);
    assert.deepEqual(t.hostNames(), ['deep', 'empty', 'pkg']);
    assert.deepEqual(t.hostNames('pkg'), ['node_modules']);
    assert.equal(t.host('pkg/node_modules/dep/index.js'), 'host');
    assert.deepEqual(t.hostNames('deep/x'), ['node_modules']);
    // Where the disk hides nothing, as before.
    await t.rename('/mnt/empty', '/mnt/moved');
    await t.rmdir('/mnt/moved');
    assert.deepEqual(t.hostNames(), ['deep', 'pkg']);
    assert.deepEqual(t.errors, []);
  });

  it('needs the permission, and answers EACCES once it is taken back', async () => {
    const dir = tempDir({ 'a.txt': 'a' });
    let state = 'prompt';
    await fails(setup(dir, { permission: () => state }), E.ACCES);
    state = 'granted';
    const t = await setup(dir, { permission: (mode) => (mode === 'read' ? 'granted' : state) });
    await t.write('/mnt/b.txt', 'b');
    state = 'denied';
    // Writes fail with EACCES, reads go on.
    await fails(t.write('/mnt/c.txt', 'c'), E.ACCES);
    await fails(t.write('/mnt/a.txt', 'x'), E.ACCES);
    assert.equal(await t.read('/mnt/a.txt'), 'a');
    // Read-only mounts need read permission only.
    const r = await setup(dir, { permission: (mode) => (mode === 'read' ? 'granted' : 'denied'), readOnly: true });
    assert.equal(await r.read('/mnt/a.txt'), 'a');
  });

  it("answers a handle's NoModificationAllowedError with EROFS from the embedder's own, EBUSY (a lock) from the browser's", async () => {
    const dir = tempDir({ 'a.txt': 'a', 'ro/b.txt': 'b' });
    const refuse = (at: string) => (at.includes(`${path.sep}ro`) ? 'NoModificationAllowedError' : undefined);
    // Node has no FileSystemHandle: every handle is an object of the embedder's.
    const own = await setup(dir, { refuse });
    await fails(own.write('/mnt/ro/b.txt', 'x'), E.ROFS);
    await fails(own.unlink('/mnt/ro/b.txt'), E.ROFS);
    await fails(own.mkdir('/mnt/ro/d'), E.ROFS);
    await own.write('/mnt/a.txt', 'written');
    assert.equal(own.host('a.txt'), 'written');
    // InvalidStateError (WebKit's name for a lock) is EBUSY from either.
    const busy = await setup(dir, { refuse: (at) => (at.endsWith('a.txt') ? 'InvalidStateError' : undefined) });
    await fails(busy.write('/mnt/a.txt', 'x'), E.BUSY);
    // The same, as if the handle were the browser's (its class a FileSystemHandle): a lock, EBUSY.
    const g = globalThis as { FileSystemHandle?: unknown };
    g.FileSystemHandle = Object.getPrototypeOf(fakeDirHandle(dir)).constructor;
    try {
      const native = await setup(dir, { refuse });
      await fails(native.write('/mnt/ro/b.txt', 'x'), E.BUSY);
      await fails(native.unlink('/mnt/ro/b.txt'), E.BUSY);
    } finally {
      delete g.FileSystemHandle;
    }
    assert.equal(own.host('ro/b.txt'), 'b');
  });

  it('goes through a MessagePort for a box in a frame, which can reach nothing but the directory', async () => {
    const outside = tempDir({ 'secret.txt': 'secret' });
    const dir = tempDir({ 'a.txt': 'a' });
    const t = await setup(dir, { port: true });
    assert.equal(await t.read('/mnt/a.txt'), 'a');
    await t.mkdir('/mnt/d');
    await t.write('/mnt/d/b.txt', 'via the page');
    await t.rename('/mnt/d/b.txt', '/mnt/c.txt');
    assert.equal(t.host('c.txt'), 'via the page');
    // What a frame might send: paths that leave the directory.
    const channel = new MessageChannel();
    serveAccess(await handleAccess(fakeDirHandle(dir), false), channel.port1);
    const evil = portAccess(channel.port2, 'x');
    const rel = path.relative(dir, outside).split(path.sep);
    await fails(evil.file([...rel, 'secret.txt']), E.INVAL);
    await fails(evil.list(['..']), E.INVAL);
    await fails(evil.file(['a/../../secret.txt']), E.INVAL);
    evil.close();
    channel.port1.close();
  });

  it("answers a handle's getFile() that gives no File over the port with EIO, instead of never", async () => {
    const notFound = async (): Promise<never> => {
      throw new DOMException('no', 'NotFoundError');
    };
    const odd: DirHandleLike = {
      kind: 'directory',
      name: 'odd',
      getDirectoryHandle: notFound,
      getFileHandle: async (name) => ({ kind: 'file', name, getFile: async () => ({ size: 1, text: async () => 'a' }) as unknown as globalThis.File, createWritable: notFound }),
      removeEntry: notFound,
      async *entries() {},
    };
    const channel = new MessageChannel();
    try {
      serveAccess(await handleAccess(odd, false), channel.port1);
      const access = portAccess(channel.port2, 'x');
      await assert.rejects(access.file(['a.txt']), (err: KError) => err.errno === E.IO && /cannot go to the box \(DataCloneError/.test(err.message));
      access.close();
    } finally {
      channel.port1.close();
    }
  });
});

describe("H5Box.mount() of a directory: where the handle goes", () => {
  const kernels: Kernel[] = [];
  const ports: MessagePort[] = [];
  const boxes: H5Box[] = [];
  // Whatever happened: a port left open keeps the test runner waiting.
  after(async () => {
    await Promise.all(boxes.map((b) => b.shutdown().catch(() => {})));
    for (const k of kernels) k.stop();
    for (const p of ports) p.close();
  });
  /**
   * A box whose kernel is behind a port, as in a browser (its calls are structured clones), without a frame;
   * `older`: a kernel older than h5box.js (a frame's), whose mount() takes the third argument for readOnly
   * and says nothing of grants.
   */
  const workerBox = (older = false): H5Box => {
    const kernel = createKernel({ log: () => {} });
    kernels.push(kernel);
    const { port1, port2 } = new MessageChannel();
    ports.push(port1 as unknown as MessagePort, port2 as unknown as MessagePort);
    const service = new KernelService(kernel, (event) => port2.postMessage({ type: 'event', event }));
    port2.onmessage = (ev: MessageEvent) => {
      const { id, method, args } = ev.data as { id: number; method: string; args: unknown[] };
      const old = older && method === 'mount';
      Promise.resolve()
        .then(() => restarting(() => (service as unknown as Record<string, (...a: unknown[]) => unknown>)[method](...(old ? [args[0], args[1], !!args[2]] : args))))
        .then((result) => (old ? { ...(result as object), writable: undefined } : result))
        .then(
          (result) => port2.postMessage({ type: 'result', id, result }),
          (err) => port2.postMessage({ type: 'result', id, error: serializeError(err) }),
        );
    };
    const box = new H5Box(new WorkerLink(port1 as never, null, () => port1.close()));
    boxes.push(box);
    return box;
  };

  it("refuses writable: 'granted' where the kernel is older than h5box.js: the mount, read-only meanwhile, goes again", async () => {
    const dir = tempDir({ 'a.txt': 'a' });
    const calls = new Map<string, number>();
    const box = workerBox(true);
    const mount = box.mount('/mnt/old', { type: 'directory', handle: fakeDirHandle(dir, { calls }) as unknown as FileSystemDirectoryHandle }, { writable: 'granted', git: false });
    await assert.rejects(mount, (err: Error & { code?: string }) => err.code === 'EOPNOTSUPP' && /older than h5box\.js/.test(err.message));
    assert.equal(await box.exists('/mnt/old/a.txt'), false);
    assert.equal(['createWritable', 'getFileHandle(create)', 'removeEntry', 'move'].reduce((n, k) => n + (calls.get(k) ?? 0), 0), 0);
    // writable: 'always' (or none) is what such a kernel has always done.
    const info = await box.mount('/mnt/old', { type: 'directory', handle: fakeDirHandle(dir) as unknown as FileSystemDirectoryHandle }, { writable: 'always', git: false });
    assert.equal(info.fstype, 'localdir');
    await box.unmount('/mnt/old');
  });

  it("serves a handle of the embedder's own over a port from the page where the kernel is in a worker, the browser's own going there", async () => {
    const dir = tempDir({ 'a.txt': 'from the page\n', 'ro/b.txt': 'b' });
    const calls = new Map<string, number>();
    const handle = fakeDirHandle(dir, { calls, metadata: true, refuse: (at) => (at.includes(`${path.sep}ro`) ? 'NoModificationAllowedError' : undefined) });
    const box = workerBox();
    const served = (box as unknown as { served: Set<unknown> }).served;
    const info = await box.mount('/mnt/own', { type: 'directory', handle: handle as unknown as FileSystemDirectoryHandle }, { git: false });
    assert.deepEqual(info, { path: '/mnt/own', fstype: 'localdir', writable: 'always', files: 1, directories: 1, bytes: 14 });
    assert.equal(served.size, 1);
    assert.equal(new TextDecoder().decode(await box.readFile('/mnt/own/a.txt')), 'from the page\n');
    await box.writeFile('/mnt/own/new.txt', 'from the box\n');
    assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'from the box\n');
    await box.rename('/mnt/own/new.txt', '/mnt/own/moved.txt');
    await box.remove('/mnt/own/a.txt');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['moved.txt', 'ro']);
    await assert.rejects(box.writeFile('/mnt/own/ro/b.txt', 'x'), { code: 'EROFS' });
    fs.writeFileSync(path.join(dir, 'later.txt'), 'l');
    await box.invalidate('/mnt/own/later.txt');
    assert.deepEqual((await box.readDirectory('/mnt/own')).map((e) => e.name).sort(), ['later.txt', 'moved.txt', 'ro']);
    // Unmounted: the kernel's end of the port ends the page's, which lets go of the handle.
    await box.unmount('/mnt/own');
    await until(() => served.size === 0, 'the page to let go of the handle');
    const before = [...calls.values()].reduce((a, b) => a + b, 0);
    await sleep(20);
    assert.equal([...calls.values()].reduce((a, b) => a + b, 0), before);
    // A permission the page has not: refused in the page, as an H5BoxError, nothing left served.
    await assert.rejects(box.mount('/mnt/no', { type: 'directory', handle: fakeDirHandle(dir, { permission: () => 'prompt' }) as unknown as FileSystemDirectoryHandle }), (err: Error & { code?: string }) => err.name === 'H5BoxError' && err.code === 'EACCES');
    // Refused by the kernel (mounted there already): the page's end goes too.
    await box.mount('/mnt/again', { type: 'directory', handle: handle as unknown as FileSystemDirectoryHandle }, { git: false });
    await assert.rejects(box.mount('/mnt/again', { type: 'directory', handle: handle as unknown as FileSystemDirectoryHandle }, { git: false }), { code: 'EBUSY' });
    assert.equal(served.size, 1);
    // Shut down: what is still served ends once the kernel is gone.
    await box.shutdown();
    assert.equal(served.size, 0);
    // The browser's own handle (here: its class a FileSystemHandle) goes into the kernel's worker, cloned: not served here.
    const g = globalThis as { FileSystemHandle?: unknown };
    g.FileSystemHandle = Object.getPrototypeOf(handle).constructor;
    try {
      const other = workerBox();
      // (This one does not clone, being no browser's: what an object of the embedder's met there before.)
      await assert.rejects(
        other.mount('/mnt/native', { type: 'directory', handle: handle as unknown as FileSystemDirectoryHandle }, { git: false }),
        (err: Error & { code?: string }) => err.name === 'H5BoxError' && err.code === 'EINVAL' && /DataCloneError/.test(err.message),
      );
      assert.equal((other as unknown as { served: Set<unknown> }).served.size, 0);
      await other.shutdown();
    } finally {
      delete g.FileSystemHandle;
    }
  });

  it('tells the kernel which of the handles it serves reach the same directory: a file is one file whichever mount reaches it', async () => {
    const dir = tempDir({ 'a.txt': 'a', 'sub/b.txt': 'b' });
    const box = workerBox();
    const kernel = kernels[kernels.length - 1];
    const served = (box as unknown as { served: Set<unknown> }).served;
    const own = (d: string) => fakeDirHandle(d, { metadata: true }) as unknown as FileSystemDirectoryHandle;
    const id = async (p: string): Promise<string> =>
      restarting(() => {
        const st = kernel.vfs.stat(kernel.hostCtx, kernel.vfs.root, p, 0, null);
        return `${st.dev}:${st.ino}`;
      });
    // The one inside first, then the directory twice; and another directory.
    await box.mount('/mnt/s', { type: 'directory', handle: own(path.join(dir, 'sub')) }, { git: false });
    await box.mount('/mnt/x', { type: 'directory', handle: own(dir) }, { git: false });
    await box.mount('/mnt/y', { type: 'directory', handle: own(dir) }, { git: false });
    await box.mount('/mnt/o', { type: 'directory', handle: own(tempDir({ 'a.txt': 'a' })) }, { git: false });
    assert.equal(served.size, 4);
    assert.equal(await id('/mnt/x/a.txt'), await id('/mnt/y/a.txt'));
    assert.equal(await id('/mnt/x/sub/b.txt'), await id('/mnt/s/b.txt'));
    assert.equal(await id('/mnt/y/sub'), await id('/mnt/s'));
    assert.notEqual(await id('/mnt/x/a.txt'), await id('/mnt/x/sub/b.txt'));
    assert.notEqual((await id('/mnt/o/a.txt')).split(':')[0], (await id('/mnt/x/a.txt')).split(':')[0]);
    // Renamed onto itself at another mount: left as it is.
    await box.rename('/mnt/x/a.txt', '/mnt/y/a.txt');
    await box.rename('/mnt/s/b.txt', '/mnt/x/sub/b.txt');
    assert.deepEqual([fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), fs.readFileSync(path.join(dir, 'sub/b.txt'), 'utf8')], ['a', 'b']);
    // Unmounted, it is served no more; mounted again, it is told from those still served.
    await box.unmount('/mnt/x');
    await until(() => served.size === 3, 'the page to let go of the handle');
    await box.mount('/mnt/x', { type: 'directory', handle: own(dir) }, { git: false });
    assert.equal(await id('/mnt/x/sub/b.txt'), await id('/mnt/s/b.txt'));
    assert.equal(await id('/mnt/x/a.txt'), await id('/mnt/y/a.txt'));
    for (const at of ['/mnt/s', '/mnt/x', '/mnt/y', '/mnt/o']) await box.unmount(at);
  });
});
