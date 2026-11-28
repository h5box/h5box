// window.h5box.files of a package's page (docs/app-packages.md 第 5 步), the kernel's side (kernel/page-files.ts), in a
// real box under Node: each operation and its errors (errno), as the screen passes the page's arguments on; large
// files in pieces; a mount whose changes need a grant read but not changed (EROFS), with nothing removed of a tree
// that has one below it; the changes in the audit record as the kernel's own (pid 0); and the display's call `files`
// without a display or for a window that is no package's.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { injectRestarts } from '../../src/kernel/fs/extfs.ts';
import { PageFiles, type PageFileEntry } from '../../src/kernel/page-files.ts';
import { restarting } from '../../src/shared/errno.ts';
import { FILE_CHUNK } from '../../src/shared/app-api.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { rootfsImage } from './helpers.ts';

const code = (name: string) => (err: unknown): boolean => {
  const e = err as { errno?: number; message?: string };
  return typeof e.message === 'string' && (e.message === name || e.message.startsWith(`${name}:`)) && typeof e.errno === 'number';
};

describe("a package's page's files (kernel/page-files.ts, Node)", () => {
  let box: H5Box;
  let kernel: Kernel;
  let files: PageFiles;
  let host: string;
  const call = (op: string, ...args: unknown[]) => files.call(op, args);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  before(async () => {
    ({ box, kernel } = bootH5Box({ audit: true }));
    await mountImage(kernel, await rootfsImage(false));
    files = new PageFiles(kernel);
    host = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-'));
    writeFileSync(join(host, 'kept.txt'), 'kept');
    await box.createDirectory('/root/t/mnt', { recursive: true });
    // A directory of the user's disk: it can hold links (the overlay's, in the box's memory only).
    await box.mount('/root/t/mnt/granted', { type: 'directory', handle: fakeDirHandle(host) }, { writable: 'granted', git: false });
  });
  after(async () => {
    await box.shutdown();
    rmSync(host, { recursive: true, force: true });
  });

  it('write, read, stat, list: what a file manager needs, with types, sizes and times', async () => {
    await call('mkdir', '/root/t/a/b', { recursive: true });
    await call('write', '/root/t/a/hello.txt', enc.encode('hello'));
    await call('write', '/root/t/a/hello.txt', enc.encode(' world'), { append: true });
    assert.equal(dec.decode((await call('read', '/root/t/a/hello.txt')) as Uint8Array), 'hello world');
    assert.equal(dec.decode((await call('read', '/root/t/a/hello.txt', { offset: 6, length: 3 })) as Uint8Array), 'wor');
    assert.equal(((await call('read', '/root/t/a/hello.txt', { offset: 100 })) as Uint8Array).byteLength, 0);
    // Truncates without append.
    await call('write', '/root/t/a/hello.txt', enc.encode('hi'));
    assert.equal(await box.readFile('/root/t/a/hello.txt', 'utf-8'), 'hi');
    const st = (await call('stat', '/root/t/a/hello.txt')) as PageFileEntry;
    assert.deepEqual([st.name, st.type, st.size, st.mode], ['hello.txt', 'file', 2, 0o644]);
    assert.ok(Math.abs(st.mtimeMs - Date.now()) < 60_000, `mtime ${st.mtimeMs}`); // wall clock: mtime is the wall clock
    await box.symlink('hello.txt', '/root/t/a/link');
    await box.symlink('b', '/root/t/a/dirlink');
    await box.symlink('nowhere', '/root/t/a/dangling');
    const list = ((await call('list', '/root/t/a')) as PageFileEntry[]).map((e) => `${e.name} ${e.type}${e.target ? ` -> ${e.target} ${e.targetType}` : ''}`).sort();
    assert.deepEqual(list, ['b directory', 'dangling symlink -> nowhere missing', 'dirlink symlink -> b directory', 'hello.txt file', 'link symlink -> hello.txt file']);
    // stat() follows a link; list() does not.
    assert.equal(((await call('stat', '/root/t/a/dirlink')) as PageFileEntry).type, 'directory');
    assert.ok(((await call('list', '/')) as PageFileEntry[]).some((e) => e.name === 'root' && e.type === 'directory'));
  });

  it('write with exclusive makes a new file only: EEXIST where anything is there (a dangling link too); not with append', async () => {
    await call('write', '/root/t/new-only', enc.encode('first'), { exclusive: true });
    assert.equal(await box.readFile('/root/t/new-only', 'utf-8'), 'first');
    await call('write', '/root/t/new-only', enc.encode(' more'), { append: true });
    await box.symlink('/root/t/nowhere-yet', '/root/t/new-dangling');
    for (const at of ['/root/t/new-only', '/root/t/new-dangling', '/root/t/a']) {
      await assert.rejects(call('write', at, enc.encode('x'), { exclusive: true }), code('EEXIST'), at);
    }
    assert.equal(await box.readFile('/root/t/new-only', 'utf-8'), 'first more');
    assert.equal(await box.exists('/root/t/nowhere-yet'), false);
    await assert.rejects(call('write', '/root/t/other', enc.encode('x'), { append: true, exclusive: true }), code('EINVAL'));
    await assert.rejects(call('write', '/root/t/other', enc.encode('x'), { exclusive: 'yes' }), code('EINVAL'));
    assert.equal(await box.exists('/root/t/other'), false);
  });

  it('mkdir with recursive resolves each part as without it: ".." after a link is the link target\'s parent', async () => {
    await call('mkdir', '/root/t/f7/far/inner', { recursive: true });
    await box.symlink('/root/t/f7/far/inner', '/root/t/f7/link');
    await call('mkdir', '/root/t/f7/link/../plain');
    await call('mkdir', '/root/t/f7/link/../deep/er', { recursive: true });
    assert.equal(((await call('stat', '/root/t/f7/far/plain')) as PageFileEntry).type, 'directory');
    assert.equal(((await call('stat', '/root/t/f7/far/deep/er')) as PageFileEntry).type, 'directory');
    await assert.rejects(call('stat', '/root/t/f7/deep'), code('ENOENT'));
  });

  it('large files go in pieces of at most FILE_CHUNK bytes; a larger one is refused', async () => {
    const piece = new Uint8Array(FILE_CHUNK).map((_, i) => i % 253);
    await call('write', '/root/t/big', piece);
    await call('write', '/root/t/big', piece, { append: true });
    assert.equal(((await call('stat', '/root/t/big')) as PageFileEntry).size, FILE_CHUNK * 2);
    const second = (await call('read', '/root/t/big', { offset: FILE_CHUNK })) as Uint8Array;
    assert.deepEqual(second, piece);
    await assert.rejects(call('write', '/root/t/big', new Uint8Array(FILE_CHUNK + 1)), code('EINVAL'));
    await assert.rejects(call('read', '/root/t/big', { length: FILE_CHUNK + 1 }), code('EINVAL'));
  });

  it('rename (also to another directory), copy (directories recursive, in the box), remove (directories only recursive)', async () => {
    await call('mkdir', '/root/t/src');
    await call('write', '/root/t/src/one', enc.encode('1'));
    await call('mkdir', '/root/t/src/sub');
    await call('write', '/root/t/src/sub/two', enc.encode('22'));
    await box.symlink('one', '/root/t/src/l');
    await box.chmod('/root/t/src/one', 0o600);
    await call('copy', '/root/t/src', '/root/t/dst', { recursive: true });
    assert.equal(await box.readFile('/root/t/dst/sub/two', 'utf-8'), '22');
    assert.equal(((await call('stat', '/root/t/dst/one')) as PageFileEntry).mode, 0o600);
    assert.equal(((await call('list', '/root/t/dst')) as PageFileEntry[]).find((e) => e.name === 'l')?.target, 'one');
    await call('copy', '/root/t/src/one', '/root/t/one-copy');
    assert.equal(await box.readFile('/root/t/one-copy', 'utf-8'), '1');
    await call('rename', '/root/t/one-copy', '/root/t/dst/sub/moved');
    assert.equal(await box.readFile('/root/t/dst/sub/moved', 'utf-8'), '1');
    await assert.rejects(call('stat', '/root/t/one-copy'), code('ENOENT'));
    await call('rename', '/root/t/dst', '/root/t/a/b/dst');
    assert.equal(await box.readFile('/root/t/a/b/dst/sub/two', 'utf-8'), '22');
    await assert.rejects(call('remove', '/root/t/a/b/dst'), code('EISDIR'));
    await call('remove', '/root/t/a/b/dst', { recursive: true });
    await assert.rejects(call('stat', '/root/t/a/b/dst'), code('ENOENT'));
    await call('remove', '/root/t/src/l');
    assert.equal(await box.readFile('/root/t/src/one', 'utf-8'), '1', 'the link, not what it points to');
  });

  it("each failure with its errno: what is not there, what is in the way, what is not a directory, the page's bad arguments", async () => {
    const cases: [string, unknown[], string][] = [
      ['read', ['/root/t/none'], 'ENOENT'],
      ['read', ['/root/t'], 'EISDIR'],
      ['list', ['/root/t/big'], 'ENOTDIR'],
      ['list', ['/root/t/none'], 'ENOENT'],
      ['mkdir', ['/root/t/src'], 'EEXIST'],
      ['mkdir', ['/root/t/none/x'], 'ENOENT'],
      ['mkdir', ['/root/t/big/x', { recursive: true }], 'ENOTDIR'],
      ['write', ['/root/t/none/x', new Uint8Array(1)], 'ENOENT'],
      ['write', ['/root/t/src', new Uint8Array(1)], 'EISDIR'],
      ['rename', ['/root/t/none', '/root/t/x'], 'ENOENT'],
      ['remove', ['/root/t/none'], 'ENOENT'],
      ['copy', ['/root/t/src', '/root/t/src2'], 'EISDIR'],
      ['copy', ['/root/t/src', '/root/t/src/in', { recursive: true }], 'EINVAL'],
      ['copy', ['/root/t/src', '/root/t/src-link/in', { recursive: true }], 'EINVAL'],
      ['copy', ['/root/t/src/one', '/root/t/big'], 'EEXIST'],
      ['copy', ['/dev/null', '/root/t/null'], 'EOPNOTSUPP'],
      // Regular files only (their links followed): a FIFO or a device would keep the call waiting, or never end.
      ['read', ['/root/t/fifo'], 'EINVAL'],
      ['write', ['/root/t/fifo', new Uint8Array(1)], 'EINVAL'],
      ['read', ['/root/t/fifo-link'], 'EINVAL'],
      ['read', ['/dev/zero'], 'EINVAL'],
      ['write', ['/dev/null', new Uint8Array(1)], 'EINVAL'],
      ['copy', ['/root/t/none', '/root/t/x'], 'ENOENT'],
      // The page's arguments, checked here.
      ['read', ['relative'], 'EINVAL'],
      ['read', [42], 'EINVAL'],
      ['read', ['/a\0b'], 'EINVAL'],
      ['read', [`/${'x'.repeat(5000)}`], 'ENAMETOOLONG'],
      ['read', ['/root/t/big', { offset: -1 }], 'EINVAL'],
      ['read', ['/root/t/big', 'options'], 'EINVAL'],
      ['write', ['/root/t/x', 'text'], 'EINVAL'],
      ['write', ['/root/t/x', new Uint8Array(1), { append: 'yes' }], 'EINVAL'],
      ['remove', ['/root/t/src', { recursive: 1 }], 'EINVAL'],
      ['run', ['ls'], 'EINVAL'],
    ];
    await box.symlink('src', '/root/t/src-link');
    kernel.vfs.mknod(kernel.hostCtx, kernel.hostCred, kernel.vfs.root, '/root/t/fifo', 0o010644, 0, null);
    await box.symlink('fifo', '/root/t/fifo-link');
    for (const [op, args, name] of cases) await assert.rejects(call(op, ...args), code(name), `${op} ${JSON.stringify(args).slice(0, 60)}: ${name}`);
  });

  // A mount whose changes need a grant: the page reads it but changes nothing there (EROFS), whatever path leads there.
  const stored = (): Record<string, string> => Object.fromEntries(readdirSync(host, { recursive: true, encoding: 'utf8' }).sort().map((n) => [n, readFileSync(join(host, n), 'utf8')]));
  const refused = async (cases: [string, ...unknown[]][]): Promise<void> => {
    for (const [op, ...args] of cases) await assert.rejects(call(op, ...args), code('EROFS'), `${op} ${String(args[0])} ${String(args[1] ?? '')}`);
    assert.deepEqual(stored(), { 'kept.txt': 'kept' }, 'nothing reached the storage');
  };

  it('a mount whose changes need a grant: read; a dangling link outside it that leads into it is not written through (EROFS)', async () => {
    assert.equal(dec.decode((await call('read', '/root/t/mnt/granted/kept.txt')) as Uint8Array), 'kept');
    assert.ok(((await call('list', '/root/t/mnt/granted')) as PageFileEntry[]).some((e) => e.name === 'kept.txt'));
    await box.symlink('/root/t/mnt/granted/planted', '/root/t/dangling-in');
    await box.symlink('granted/planted', '/root/t/mnt/dangling-rel');
    await refused([
      ['write', '/root/t/dangling-in', new Uint8Array(1)],
      ['write', '/root/t/dangling-in', new Uint8Array(1), { append: true }],
      ['write', '/root/t/mnt/dangling-rel', new Uint8Array(1)],
    ]);
    assert.equal(await box.exists('/root/t/mnt/granted/planted'), false);
    await call('remove', '/root/t/dangling-in');
    await call('remove', '/root/t/mnt/dangling-rel');
  });

  it('a link outside it that leads into it is renamed and removed itself, what it leads to left', async () => {
    await box.symlink('/root/t/mnt/granted/kept.txt', '/root/t/to-kept');
    await box.symlink('/root/t/mnt/granted', '/root/t/to-mnt');
    await call('rename', '/root/t/to-kept', '/root/t/to-kept2');
    await call('remove', '/root/t/to-kept2');
    await call('rename', '/root/t/to-mnt', '/root/t/to-mnt2');
    await call('remove', '/root/t/to-mnt2', { recursive: true });
    assert.equal(await box.readFile('/root/t/mnt/granted/kept.txt', 'utf-8'), 'kept');
    assert.deepEqual(stored(), { 'kept.txt': 'kept' });
  });

  it('in it: each change refused (EROFS), also of a link there that leads out; copying out of it is fine', async () => {
    await call('write', '/root/t/outside.txt', enc.encode('out'));
    await box.symlink('/root/t/outside.txt', '/root/t/mnt/granted/out-link');
    await refused([
      ['write', '/root/t/mnt/granted/new.txt', new Uint8Array(1)],
      ['write', '/root/t/mnt/granted/kept.txt', new Uint8Array(1)],
      ['write', '/root/t/mnt/granted/kept.txt', new Uint8Array(1), { append: true }],
      ['mkdir', '/root/t/mnt/granted/d'],
      ['mkdir', '/root/t/mnt/granted/d/e', { recursive: true }],
      ['remove', '/root/t/mnt/granted/kept.txt'],
      ['remove', '/root/t/mnt/granted/out-link'],
      ['rename', '/root/t/mnt/granted/kept.txt', '/root/t/mnt/granted/renamed.txt'],
      ['rename', '/root/t/mnt/granted/out-link', '/root/t/mnt/granted/renamed-link'],
      ['copy', '/root/t/big', '/root/t/mnt/granted/big'],
      ['copy', '/root/t/src', '/root/t/mnt/granted/src', { recursive: true }],
    ]);
    assert.equal(kernel.vfs.readlink(kernel.hostCtx, kernel.vfs.root, '/root/t/mnt/granted/out-link', null), '/root/t/outside.txt');
    assert.equal(await box.readFile('/root/t/outside.txt', 'utf-8'), 'out');
    await call('copy', '/root/t/mnt/granted/kept.txt', '/root/t/kept-copy');
    assert.equal(await box.readFile('/root/t/kept-copy', 'utf-8'), 'kept');
  });

  it("where the directory a change goes to is a link that leads into it: refused (EROFS)", async () => {
    await box.symlink('/root/t/mnt/granted', '/root/t/to-mnt');
    await refused([
      ['write', '/root/t/to-mnt/new.txt', new Uint8Array(1)],
      ['write', '/root/t/to-mnt/kept.txt', new Uint8Array(1)],
      ['mkdir', '/root/t/to-mnt/d'],
      ['mkdir', '/root/t/to-mnt/d/e', { recursive: true }],
      ['copy', '/root/t/big', '/root/t/to-mnt/big'],
      ['copy', '/root/t/src', '/root/t/to-mnt/src', { recursive: true }],
      ['rename', '/root/t/to-mnt/kept.txt', '/root/t/to-mnt/renamed.txt'],
      ['remove', '/root/t/to-mnt/kept.txt'],
    ]);
    // Into it or out of it, rename is EXDEV (as Linux, which says so before EROFS); copy and remove then refuse as above.
    for (const [from, to] of [['/root/t/big', '/root/t/to-mnt/big'], ['/root/t/to-mnt/kept.txt', '/root/t/out.txt']]) {
      await assert.rejects(call('rename', from, to), code('EXDEV'), `rename ${from} ${to}`);
    }
    assert.deepEqual(stored(), { 'kept.txt': 'kept' });
    await call('remove', '/root/t/to-mnt');
  });

  it('a tree with it below: nothing of it removed (EROFS)', async () => {
    await call('mkdir', '/root/t/mnt/side/deep', { recursive: true });
    await call('write', '/root/t/mnt/side/deep/f', enc.encode('f'));
    await call('write', '/root/t/mnt/sibling', enc.encode('s'));
    await refused([['remove', '/root/t/mnt', { recursive: true }]]);
    assert.ok(await box.exists('/root/t/mnt/sibling'));
    assert.ok(await box.exists('/root/t/mnt/side/deep/f'));
    assert.ok(await box.exists('/root/t/mnt/granted/kept.txt'));
  });

  it('its changes are in the audit record as the kernel’s own (pid 0)', async () => {
    // A directory of its own: many changes in one directory within a second are summed up (audit.ts FOLD_MS).
    await call('mkdir', '/root/audited');
    await call('write', '/root/audited/a', enc.encode('abc'));
    await call('rename', '/root/audited/a', '/root/audited/b');
    await call('remove', '/root/audited/b');
    const events = (await box.audit.read({ limit: 100000 })).events as unknown as { type: string; op?: string; path?: string; pid?: number; bytes?: number }[];
    const mine = events.filter((e) => e.type === 'file' && e.path?.startsWith('/root/audited/'));
    assert.deepEqual(
      mine.map((e) => `${e.op} ${e.path} ${e.pid}`),
      ['create /root/audited/a 0', 'rename /root/audited/a 0', 'unlink /root/audited/b 0'],
    );
    assert.equal(mine[0].bytes, 3);
  });

  // A lookup in a directory of the user's disk that must ask the disk again (not read yet, or last checked RECHECK_MS
  // ago) throws a Restart, and the call runs again (restarting(), as the kernel's service runs each call): a call of
  // many steps must not do a step twice, nor fail on what its own earlier steps did. injectRestarts makes every check
  // of every call throw once first; the same work must then leave the same files.
  it('a Restart in the middle of a call does nothing twice (a directory not read yet; every check, injected): write, append, exclusive, mkdir, copy both ways, rename, remove', async () => {
    const run = async (inject: boolean): Promise<string[]> => {
      const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-restart-'));
      writeFileSync(join(dir, 'on-disk'), 'disk');
      // On the disk before the mount, so not read yet when the copy comes to them (a Restart even without injecting).
      mkdirSync(join(dir, 'pre', 'x', 'y'), { recursive: true });
      for (const f of ['pre/p', 'pre/x/q', 'pre/x/y/r']) writeFileSync(join(dir, f), f);
      const at = `/root/t/restart-${inject}`;
      await box.mount(at, { type: 'directory', handle: fakeDirHandle(dir) }, { writable: 'always', git: false });
      const go = (op: string, ...args: unknown[]) => restarting(() => files.call(op, args));
      const before = injectRestarts.count;
      injectRestarts.on = inject;
      try {
        await go('mkdir', `${at}/a/b/c`, { recursive: true });
        await go('write', `${at}/a/new`, enc.encode('one'), { exclusive: true });
        await go('write', `${at}/a/new`, enc.encode(' two'), { append: true });
        await go('write', `${at}/a/b/plain`, enc.encode('plain'));
        await go('copy', '/root/t/restart-src', `${at}/in`, { recursive: true });
        await go('copy', `${at}/pre`, `/root/t/pre-out-${inject}`, { recursive: true });
        await go('copy', `${at}/a`, `/root/t/out-${inject}`, { recursive: true });
        await go('copy', `${at}/a`, `${at}/a2`, { recursive: true });
        await go('rename', `${at}/a2/new`, `${at}/renamed`);
        await go('remove', `${at}/a2`, { recursive: true });
      } finally {
        injectRestarts.on = false;
      }
      if (inject) assert.ok(injectRestarts.count > before, 'no restarts made');
      const disk = (d: string, p = ''): string[] =>
        readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? [`${p}${e.name}/`, ...disk(d, `${p}${e.name}/`)] : [`${p}${e.name} ${readFileSync(join(d, p, e.name), 'utf8')}`],
        );
      const out = (await box.readFile(`/root/t/out-${inject}/new`, 'utf-8')) + (await box.readFile(`/root/t/out-${inject}/b/plain`, 'utf-8')) + (await box.readFile(`/root/t/pre-out-${inject}/x/y/r`, 'utf-8'));
      await box.unmount(at);
      const got = [...disk(dir).sort(), out];
      rmSync(dir, { recursive: true, force: true });
      return got;
    };
    await call('mkdir', '/root/t/restart-src/sub', { recursive: true });
    for (let i = 0; i < 5; i++) await call('write', `/root/t/restart-src/sub/f${i}`, enc.encode(`f${i}`));
    await call('write', '/root/t/restart-src/top', enc.encode('top'));
    const plain = await run(false);
    assert.deepEqual(await run(true), plain);
    assert.ok(plain.includes('a/new one two') && plain.includes('in/sub/f4 f4') && plain.includes('renamed one two'), plain.join('\n'));
  });

  // An entry of a directory of the user's disk whose attributes the storage is to be asked for first throws a Restart
  // when it is looked at (a file changed outside the box: fs/extfs.ts fresh()). list() looks at each entry: one that
  // throws so must make the listing run again, not be left out of it (as a name that went meanwhile is).
  it('list: an entry the storage is to be asked about first is waited for, not left out (a Restart for each entry, injected)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-list-'));
    for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f${String(i).padStart(3, '0')}`), String(i));
    mkdirSync(join(dir, 'sub'));
    await box.mount('/root/t/listed', { type: 'directory', handle: fakeDirHandle(dir) }, { writable: 'always', git: false });
    const names = async (inject: boolean): Promise<string[]> => {
      const before = injectRestarts.count;
      injectRestarts.on = inject;
      try {
        const entries = (await restarting(() => files.call('list', ['/root/t/listed']))) as PageFileEntry[];
        if (inject) assert.ok(injectRestarts.count - before > 200, `a Restart for each entry: ${injectRestarts.count - before}`);
        return entries.map((e) => `${e.name} ${e.type}`).sort();
      } finally {
        injectRestarts.on = false;
      }
    };
    try {
      const plain = await names(false);
      assert.equal(plain.length, 201);
      assert.deepEqual(await names(true), plain);
    } finally {
      await box.unmount('/root/t/listed');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the display's call files: ENODEV without a display", async () => {
    const storage = { mount: async () => {}, unmount: async () => {} };
    await assert.rejects(displayCall(kernel, 'files', [1, 'list', '/'], () => {}, storage as never), (err: { errno?: number }) => err.errno === 19);
  });
});
