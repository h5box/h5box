// A page's files (the desktop's own views, docs/desktop.md 文件窗口), the kernel's side (kernel/page-files.ts), in a
// real box under Node: each operation and its errors (errno), as the screen passes the page's arguments on; large
// files in pieces; what the desktop's views ask for besides (a directory listed by name, a call at a time; a rename that replaces nothing; a copy in pieces; where a
// path really is, and whether what is there can be changed); a mount whose changes need a grant read but not changed
// (EROFS), with nothing removed of a tree that has one below it; the changes in the audit record as the kernel's own
// (pid 0); and the display's call `files` without a display.

import assert from 'node:assert/strict';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mount, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { checkClock, injectRestarts, storageWorkOf } from '../../src/kernel/fs/extfs.ts';
import { PageFiles, type PageFileEntry, type PageStamp } from '../../src/kernel/page-files.ts';
import { restarting } from '../../src/shared/errno.ts';
import { rootCred } from '../../src/kernel/task.ts';
import { injectReplaceFailure } from '../../src/node/hostdir.ts';
import { CHUNK as FILE_CHUNK } from '../../src/display/files/client.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { rootfsImage } from './helpers.ts';

const code = (name: string) => (err: unknown): boolean => {
  const e = err as { errno?: number; message?: string };
  return typeof e.message === 'string' && (e.message === name || e.message.startsWith(`${name}:`)) && typeof e.errno === 'number';
};

describe("a page's files (kernel/page-files.ts, Node)", () => {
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

  it('list by name, a call at a time: the entries after a name, at most as many as asked for; each entry in one call', async () => {
    await call('mkdir', '/root/t/many');
    // Made in another order than their names', with names that numbers and code units order differently.
    const made = ['b', 'a10', 'Z', 'a9', 'c', 'a', '中', 'a b', '.hidden'];
    for (const n of made) await call('write', `/root/t/many/${n}`, enc.encode(n));
    await call('mkdir', '/root/t/many/dir');
    const all = [...made, 'dir'].sort();
    const names = async (o?: unknown): Promise<string[]> => ((await call('list', '/root/t/many', o)) as PageFileEntry[]).map((e) => e.name);
    assert.deepEqual(await names({}), all, 'in the order of their code units');
    assert.deepEqual(await names(), all, 'without options: the same');
    assert.deepEqual(await names({ limit: 3 }), all.slice(0, 3));
    assert.deepEqual(await names({ after: all[2], limit: 4 }), all.slice(3, 7));
    assert.deepEqual(await names({ after: 'a1' }), all.filter((n) => n > 'a1'), 'a name that is not there: those after where it would be');
    assert.deepEqual(await names({ after: all.at(-1) }), []);
    // A call after another, each after the last name of the one before: every entry once, also one removed or made meanwhile.
    const seen: string[] = [];
    for (let after: string | undefined; ; ) {
      const page = await names({ after, limit: 4 });
      seen.push(...page);
      if (seen.length === 4) {
        await call('remove', '/root/t/many/a');
        await call('write', '/root/t/many/zz', enc.encode('zz'));
      }
      if (page.length < 4) break;
      after = page.at(-1);
    }
    assert.deepEqual(seen, [...all, 'zz'].sort(), 'the one that went was given before it went; the one that came is after the last name given');
    await assert.rejects(call('list', '/root/t/many', { after: 1 }), code('EINVAL'));
    await assert.rejects(call('list', '/root/t/many', { limit: 10_001 }), code('EINVAL'));
    await assert.rejects(call('list', '/root/t/many', { limit: -1 }), code('EINVAL'));
    await call('remove', '/root/t/many', { recursive: true });
  });

  it('rename with exclusive replaces nothing: EEXIST where anything is there (a file, a directory, a dangling link)', async () => {
    await call('mkdir', '/root/t/x/dir', { recursive: true });
    await call('write', '/root/t/x/one', enc.encode('one'));
    await call('write', '/root/t/x/two', enc.encode('two'));
    await box.symlink('nowhere', '/root/t/x/dangling');
    for (const to of ['two', 'dir', 'dangling']) await assert.rejects(call('rename', '/root/t/x/one', `/root/t/x/${to}`, { exclusive: true }), code('EEXIST'), to);
    assert.deepEqual([await box.readFile('/root/t/x/one', 'utf-8'), await box.readFile('/root/t/x/two', 'utf-8')], ['one', 'two']);
    await call('rename', '/root/t/x/one', '/root/t/x/three', { exclusive: true });
    assert.equal(await box.readFile('/root/t/x/three', 'utf-8'), 'one');
    // Without it, as rename(2): the file there is replaced.
    await call('rename', '/root/t/x/three', '/root/t/x/two');
    assert.equal(await box.readFile('/root/t/x/two', 'utf-8'), 'one');
    await assert.rejects(call('rename', '/root/t/x/two', '/root/t/x/dir', { exclusive: 1 }), code('EINVAL'));
    await call('remove', '/root/t/x', { recursive: true });
  });

  it('copy in pieces: the first makes the file new, with its permission bits; the rest are added; the size of the source each time', async () => {
    await call('mkdir', '/root/t/p');
    const bytes = new Uint8Array(2 * FILE_CHUNK + 5).map((_, i) => (i * 7) % 251);
    await box.writeFile('/root/t/p/src', bytes);
    await box.chmod('/root/t/p/src', 0o750);
    const piece = FILE_CHUNK + 100;
    assert.equal(((await call('copy', '/root/t/p/src', '/root/t/p/dst', { length: piece })) as { size: number }).size, bytes.byteLength);
    assert.equal(((await call('stat', '/root/t/p/dst')) as PageFileEntry).size, piece, 'a piece is a piece, larger than one read too');
    assert.equal(((await call('stat', '/root/t/p/dst')) as PageFileEntry).mode, 0o750);
    // Not the copy so far: refused, nothing added.
    await assert.rejects(call('copy', '/root/t/p/src', '/root/t/p/dst', { offset: piece - 1, length: piece }), code('EINVAL'));
    await assert.rejects(call('copy', '/root/t/p/src', '/root/t/p/none', { offset: piece, length: piece }), code('ENOENT'));
    assert.equal(((await call('copy', '/root/t/p/src', '/root/t/p/dst', { offset: piece, length: piece })) as { size: number }).size, bytes.byteLength);
    assert.deepEqual(new Uint8Array(await box.readFile('/root/t/p/dst')), bytes);
    // Past the end: nothing more.
    await call('copy', '/root/t/p/src', '/root/t/p/dst', { offset: bytes.byteLength, length: piece });
    assert.equal(((await call('stat', '/root/t/p/dst')) as PageFileEntry).size, bytes.byteLength);
    // The first piece never over what is there; a link whole, as one; a directory not at all.
    await assert.rejects(call('copy', '/root/t/p/src', '/root/t/p/dst', { length: piece }), code('EEXIST'));
    await box.symlink('src', '/root/t/p/link');
    assert.equal(((await call('copy', '/root/t/p/link', '/root/t/p/link2', { length: piece })) as { type: string }).type, 'symlink');
    assert.equal(((await call('list', '/root/t/p')) as PageFileEntry[]).find((e) => e.name === 'link2')?.target, 'src');
    await assert.rejects(call('copy', '/root/t/p/link', '/root/t/p/link3', { offset: 1, length: piece }), code('EINVAL'));
    await assert.rejects(call('copy', '/root/t/p', '/root/t/p2', { length: piece }), code('EISDIR'));
    await assert.rejects(call('copy', '/root/t/p/src', '/root/t/p/big', { length: (64 << 20) + 1 }), code('EINVAL'));
    await call('remove', '/root/t/p', { recursive: true });
  });

  it('within: how far below a directory another is, links followed; writable: whether what is in a directory can be changed', async () => {
    await call('mkdir', '/root/t/r/tree/sub', { recursive: true });
    await box.symlink('tree', '/root/t/r/treelink');
    await box.symlink('/root/t/r/treelink/sub', '/root/t/r/deep');
    assert.equal(await call('within', '/root/t/r/treelink/sub', '/root/t/r/tree'), 1);
    assert.equal(await call('within', '/root/t/r/deep/../sub/.', '/root/t/r/treelink/sub'), 0);
    assert.equal(await call('within', '/root/t/r/tree', '/root/t/r/deep'), -1);
    assert.equal(await call('within', '/root/t/r/deep', '/'), 5);
    await assert.rejects(call('within', '/root/t/r/none', '/root'), code('ENOENT'));
    await assert.rejects(call('within', '/root', 'relative'), code('EINVAL'));
    assert.equal(await call('writable', '/root/t/r/deep'), true);
    // A mount whose changes need a grant, which the page has not: nothing in it can be changed, however the path leads there.
    assert.equal(await call('writable', '/root/t/mnt/granted'), false);
    await box.symlink('/root/t/mnt/granted', '/root/t/r/into');
    assert.equal(await call('writable', '/root/t/r/into'), false);
    assert.equal(await call('within', '/root/t/r/into', '/root/t/mnt/granted'), 0);
    await call('remove', '/root/t/r', { recursive: true });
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

  it('a tree with it below: nothing of it removed (EBUSY: something is mounted in it, whatever its grant)', async () => {
    await call('mkdir', '/root/t/mnt/side/deep', { recursive: true });
    await call('write', '/root/t/mnt/side/deep/f', enc.encode('f'));
    await call('write', '/root/t/mnt/sibling', enc.encode('s'));
    await assert.rejects(call('remove', '/root/t/mnt', { recursive: true }), (err: Error) => err.message === 'EBUSY: /root/t/mnt holds a mount at /root/t/mnt/granted');
    // Asked alone first (a deletion for good, before the user is asked): the same answer, nothing done; none where nothing is mounted.
    await assert.rejects(call('unmounted', '/root/t/mnt'), (err: Error) => err.message === 'EBUSY: /root/t/mnt holds a mount at /root/t/mnt/granted');
    assert.equal(await call('unmounted', '/root/t/mnt/side'), undefined);
    assert.deepEqual(stored(), { 'kept.txt': 'kept' }, 'nothing reached the storage');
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
  it('a Restart in the middle of a call does nothing twice (a directory not read yet; every check, injected): write, append, exclusive, mkdir, copy both ways (whole and in pieces), rename, remove', async () => {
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
        // In pieces, out of it and into it: 'pre/x/q' is 7 bytes.
        for (const [from, to] of [[`${at}/pre/x/q`, `/root/t/piece-${inject}`], [`/root/t/piece-${inject}`, `${at}/piece`]]) {
          for (let offset = 0, size = 1; offset < size; offset += 3) size = ((await go('copy', from, to, { offset, length: 3 })) as { size: number }).size;
        }
        await go('rename', `${at}/piece`, `${at}/piece-renamed`, { exclusive: true });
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
    assert.ok(plain.includes('a/new one two') && plain.includes('in/sub/f4 f4') && plain.includes('renamed one two') && plain.includes('piece-renamed pre/x/q'), plain.join('\n'));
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

  // The desktop's notepad (docs/desktop.md 记事本): a file read whole with what it was, and saved in place or not at all.
  type Loaded = { data: Uint8Array; stamp: PageStamp };
  it('load: the whole file and its stamp, links followed; EFBIG past max; save replaces it whole and gives the stamp after', async () => {
    await box.writeFile('/root/t/n.txt', 'one');
    await box.symlink('/root/t/n.txt', '/root/t/n-link');
    const a = (await call('load', '/root/t/n-link')) as Loaded;
    assert.equal(dec.decode(a.data), 'one');
    assert.equal(a.stamp.type, 'file');
    await assert.rejects(call('load', '/root/t/n.txt', { max: 2 }), code('EFBIG'));
    await assert.rejects(call('load', '/root/t'), code('EISDIR'));
    const { vfs, hostCtx } = kernel;
    const inode = vfs.resolveInode(hostCtx, vfs.root, '/root/t/n.txt', true, null);
    const kernelStat = async (p: string) => {
      const st = vfs.resolveInode(hostCtx, vfs.root, p, true, null).stat();
      return `${st.ino} ${(st.mode & 0o7777).toString(8)} ${st.uid} ${st.nlink}`;
    };
    await box.chmod('/root/t/n.txt', 0o600);
    inode.uid = inode.gid = 7;
    vfs.link(hostCtx, rootCred(), vfs.root, '/root/t/n.txt', vfs.root, '/root/t/n-hard', false, null);
    const before = await kernelStat('/root/t/n.txt');
    // Through the link: the file it leads to changes, the link stays a link.
    const after = (await call('save', '/root/t/n-link', enc.encode('two, longer'), { expect: a.stamp })) as PageStamp;
    assert.equal(await box.readFile('/root/t/n.txt', 'utf-8'), 'two, longer');
    assert.equal(await box.readFile('/root/t/n-hard', 'utf-8'), 'two, longer');
    assert.equal((await call('stat', '/root/t/n-link', { link: true }) as PageFileEntry).type, 'symlink');
    assert.equal(await kernelStat('/root/t/n.txt'), before);
    assert.match(before, / 600 7 2$/);
    assert.equal(after.size, 11);
    assert.deepEqual(((await call('load', '/root/t/n.txt')) as Loaded).stamp, after);
    // Again with the stamp it gave: the next save goes.
    await call('save', '/root/t/n.txt', enc.encode('three'), { expect: after });
    assert.equal(await box.readFile('/root/t/n.txt', 'utf-8'), 'three');
  });

  it('save with expect: ESTALE, nothing changed, where the file changed, was replaced or is gone; create makes it where nothing is', async () => {
    await box.writeFile('/root/t/s.txt', 'mine');
    const { stamp } = (await call('load', '/root/t/s.txt')) as Loaded;
    // Changed to as many bytes: the number of changes tells.
    await box.writeFile('/root/t/s.txt', 'MINE');
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x'), { expect: stamp }), code('ESTALE'));
    assert.equal(await box.readFile('/root/t/s.txt', 'utf-8'), 'MINE');
    // Replaced by another file (an editor's rename over it).
    const now = ((await call('load', '/root/t/s.txt')) as Loaded).stamp;
    await box.writeFile('/root/t/s2.txt', 'MINE');
    await box.rename('/root/t/s2.txt', '/root/t/s.txt');
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x'), { expect: now }), code('ESTALE'));
    assert.equal(await box.readFile('/root/t/s.txt', 'utf-8'), 'MINE');
    await box.remove('/root/t/s.txt');
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x'), { expect: now }), code('ENOENT'));
    // Back where it was: made new, nothing replaced.
    await call('save', '/root/t/s.txt', enc.encode('back'), { create: true });
    assert.equal(await box.readFile('/root/t/s.txt', 'utf-8'), 'back');
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x'), { create: true }), code('EEXIST'));
    await box.symlink('/root/t/nowhere', '/root/t/s-dangling');
    await assert.rejects(call('save', '/root/t/s-dangling', enc.encode('x'), { create: true }), code('EEXIST'));
    assert.equal(await box.exists('/root/t/nowhere'), false);
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x')), code('EINVAL'));
    await assert.rejects(call('save', '/root/t/s.txt', enc.encode('x'), { create: true, expect: now }), code('EINVAL'));
    // Overwrite: whatever file is there now, in place all the same.
    await box.writeFile('/root/t/s.txt', 'theirs');
    await call('save', '/root/t/s.txt', enc.encode('mine after all'), { overwrite: true });
    assert.equal(await box.readFile('/root/t/s.txt', 'utf-8'), 'mine after all');
    await assert.rejects(call('save', '/root/t/gone.txt', enc.encode('x'), { overwrite: true }), code('ENOENT'));
  });

  it('save where it cannot be done leaves the file as it was: a mount that needs a grant (EROFS)', async () => {
    const kept = ((await call('load', '/root/t/mnt/granted/kept.txt')) as Loaded).stamp;
    await assert.rejects(call('save', '/root/t/mnt/granted/kept.txt', enc.encode('x'), { expect: kept }), code('EROFS'));
    assert.equal(readFileSync(join(host, 'kept.txt'), 'utf-8'), 'kept');
  });

  it("save on a directory of the host: a file beside it, renamed over it, with its permission bits and owner; a failure (writing it, renaming it) leaves the file as it was and no file beside it; the next save takes the stamp it gave", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-host-'));
    writeFileSync(join(dir, 'a.txt'), 'as it was');
    chmodSync(join(dir, 'a.txt'), 0o640);
    // Only root can give a file to someone else: as root it is 7:8, anyone else keeps it their own; either way a save keeps the owner.
    if (process.getuid?.() === 0) chownSync(join(dir, 'a.txt'), 7, 8);
    const owner = ((st) => [st.uid, st.gid])(statSync(join(dir, 'a.txt')));
    if (process.getuid?.() === 0) assert.deepEqual(owner, [7, 8]);
    const left = () => readdirSync(dir).filter((n) => n !== 'a.txt');
    await mount(kernel, '/root/t/hostdir', { type: 'host', directory: dir });
    try {
      await box.symlink('/root/t/hostdir/a.txt', '/root/t/to-host');
      let { stamp } = (await call('load', '/root/t/to-host')) as Loaded;
      const hostIno = statSync(join(dir, 'a.txt')).ino;
      stamp = (await call('save', '/root/t/to-host', enc.encode('saved once'), { expect: stamp })) as PageStamp;
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved once');
      const st = statSync(join(dir, 'a.txt'));
      assert.deepEqual([st.mode & 0o777, st.uid, st.gid, st.ino !== hostIno, left()], [0o640, ...owner, true, []]);
      // The box's file is the same one, its stamp the one save gave: the next save goes, unasked.
      assert.deepEqual(((await call('load', '/root/t/hostdir/a.txt')) as Loaded).stamp, stamp);
      stamp = (await call('save', '/root/t/hostdir/a.txt', enc.encode('saved twice'), { expect: stamp })) as PageStamp;
      for (const at of ['write', 'rename'] as const) {
        injectReplaceFailure.at = at;
        await assert.rejects(call('save', '/root/t/hostdir/a.txt', enc.encode('not to be seen'), { expect: stamp }), code(at === 'write' ? 'ENOSPC' : 'EIO'));
        assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf-8'), left()], ['saved twice', []], at);
        assert.equal(dec.decode(((await call('load', '/root/t/hostdir/a.txt')) as Loaded).data), 'saved twice');
      }
      // Changed in the box since: ESTALE, nothing written, nothing beside it.
      await box.writeFile('/root/t/hostdir/a.txt', 'theirs');
      await assert.rejects(call('save', '/root/t/hostdir/a.txt', enc.encode('mine'), { expect: stamp }), code('ESTALE'));
      assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf-8'), left()], ['theirs', []]);
      // Open in the box meanwhile (its handle closed around the change, opened again): what it reads after is what was saved.
      const { vfs, hostCtx } = kernel;
      const f = (await vfs.open(hostCtx, rootCred(), vfs.root, '/root/t/hostdir/a.txt', 0, 0, null)).ref();
      try {
        assert.equal(dec.decode(await f.preadAsync(100, 0)), 'theirs');
        stamp = ((await call('load', '/root/t/hostdir/a.txt')) as Loaded).stamp;
        await call('save', '/root/t/hostdir/a.txt', enc.encode('while open'), { expect: stamp });
        assert.equal(dec.decode(await f.preadAsync(100, 0)), 'while open');
      } finally {
        f.unref();
      }
    } finally {
      injectReplaceFailure.at = null;
      await box.unmount('/root/t/hostdir');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("save on a directory's handle: written whole through the swap file; a failure as it closes, or as it writes, leaves the file as it was, in the box too, and no swap file", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-save-'));
    writeFileSync(join(dir, 'a.txt'), 'as it was');
    let full = false;
    // The how manyth ask for writing is refused (0: none): the swap file's write, after createWritable() made it.
    let refuse = 0;
    const handle = fakeDirHandle(dir, {
      closing: () => {
        if (full) throw new DOMException('quota (test)', 'QuotaExceededError');
      },
      permission: (mode) => (mode === 'readwrite' && refuse > 0 && --refuse === 0 ? 'denied' : 'granted'),
    });
    await box.mount('/root/t/handle', { type: 'directory', handle }, { writable: 'always', git: false });
    try {
      const { stamp } = (await call('load', '/root/t/handle/a.txt')) as Loaded;
      const after = (await call('save', '/root/t/handle/a.txt', enc.encode('saved'), { expect: stamp })) as PageStamp;
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved');
      full = true;
      await assert.rejects(call('save', '/root/t/handle/a.txt', enc.encode('this does not fit'), { expect: after }), code('ENOSPC'));
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved');
      assert.equal(dec.decode(((await call('load', '/root/t/handle/a.txt')) as Loaded).data), 'saved');
      // Writing the swap file fails: the save drops it (what a failure as it closes leaves is the browser's to drop).
      full = false;
      refuse = 2;
      await assert.rejects(call('save', '/root/t/handle/a.txt', enc.encode('not this either'), { expect: after }));
      assert.equal(refuse, 0, 'the write was refused');
      assert.deepEqual([readFileSync(join(dir, 'a.txt'), 'utf-8'), readdirSync(dir)], ['saved', ['a.txt']]);
    } finally {
      await box.unmount('/root/t/handle');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("save gives what the file is as its change left it: a write that comes after is not in it, and a save with that stamp asks (ESTALE)", async () => {
    await box.writeFile('/root/t/after.txt', 'mine');
    const { stamp } = (await call('load', '/root/t/after.txt')) as Loaded;
    // Another's write as the save closes the file (as one on a directory's handle waits for the storage then).
    const close = Reflect.get(files, 'close') as (f: unknown) => Promise<void>;
    Reflect.set(files, 'close', async (f: unknown) => {
      await close.call(files, f);
      Reflect.set(files, 'close', close);
      await box.writeFile('/root/t/after.txt', 'theirs');
    });
    let given: PageStamp;
    try {
      given = (await call('save', '/root/t/after.txt', enc.encode('mine, saved'), { expect: stamp })) as PageStamp;
    } finally {
      Reflect.set(files, 'close', close);
    }
    assert.notDeepEqual(given, ((await call('load', '/root/t/after.txt')) as Loaded).stamp);
    await assert.rejects(call('save', '/root/t/after.txt', enc.encode('mine again'), { expect: given }), code('ESTALE'));
    assert.equal(await box.readFile('/root/t/after.txt', 'utf-8'), 'theirs');
  });

  it('save is not done twice where the storage is to be asked again after its change (a Restart): neither ESTALE nor EEXIST for its own change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-again-'));
    writeFileSync(join(dir, 'a.txt'), 'as it was');
    // The storage's writing back takes longer than the box waits before it asks the storage again.
    let now = 0;
    const clock = checkClock.now;
    checkClock.now = () => now;
    const handle = fakeDirHandle(dir, { closing: () => void (now += 10_000) });
    await box.mount('/root/t/again', { type: 'directory', handle }, { writable: 'always', git: false });
    const again = (op: string, ...args: unknown[]) => Promise.resolve(restarting(() => files.call(op, args)));
    try {
      const { stamp } = (await again('load', '/root/t/again/a.txt')) as Loaded;
      const after = (await again('save', '/root/t/again/a.txt', enc.encode('saved'), { expect: stamp })) as PageStamp;
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved');
      rmSync(join(dir, 'a.txt'));
      now += 10_000;
      await assert.rejects(again('save', '/root/t/again/a.txt', enc.encode('x'), { expect: after }), code('ENOENT'));
      await again('save', '/root/t/again/a.txt', enc.encode('back'), { create: true });
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'back');
    } finally {
      checkClock.now = clock;
      await box.unmount('/root/t/again');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("save on a directory's handle while the box has the file open, writes of it held: those first, then the save, with the storage once save resolves", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-open-'));
    writeFileSync(join(dir, 'a.txt'), 'as it was');
    await box.mount('/root/t/open', { type: 'directory', handle: fakeDirHandle(dir) }, { writable: 'always', git: false });
    const { vfs, hostCtx } = kernel;
    const f = (await vfs.open(hostCtx, rootCred(), vfs.root, '/root/t/open/a.txt', 2, 0, null)).ref();
    try {
      await f.pwriteAsync(enc.encode('HELD'), 0);
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'as it was', 'held in the box');
      const { stamp } = (await call('load', '/root/t/open/a.txt')) as Loaded;
      await call('save', '/root/t/open/a.txt', enc.encode('saved'), { expect: stamp });
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved');
      assert.equal(dec.decode(await f.preadAsync(100, 0)), 'saved');
    } finally {
      await storageWorkOf(() => f.unref());
      assert.equal(readFileSync(join(dir, 'a.txt'), 'utf-8'), 'saved', 'not written over as it closes');
      await box.unmount('/root/t/open');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('save with expect: a file of another device is another file (ESTALE), nothing changed', async () => {
    await box.writeFile('/root/t/dev.txt', 'one');
    const { stamp } = (await call('load', '/root/t/dev.txt')) as Loaded;
    await assert.rejects(call('save', '/root/t/dev.txt', enc.encode('x'), { expect: { ...stamp, dev: stamp.dev + 1 } }), code('ESTALE'));
    assert.equal(await box.readFile('/root/t/dev.txt', 'utf-8'), 'one');
  });

  it('save made anew (create) with the permission bits and owner it is given, as load gave those of the file there; not more than 0777', async () => {
    await box.writeFile('/root/t/own.sh', 'one');
    await box.chmod('/root/t/own.sh', 0o750);
    const { vfs, hostCtx } = kernel;
    const inode = vfs.resolveInode(hostCtx, vfs.root, '/root/t/own.sh', true, null);
    inode.uid = 7;
    inode.gid = 8;
    const got = (await call('load', '/root/t/own.sh')) as Loaded & { owner: { mode: number; uid: number; gid: number } };
    assert.deepEqual(got.owner, { mode: 0o750, uid: 7, gid: 8 });
    await box.remove('/root/t/own.sh');
    await assert.rejects(call('save', '/root/t/own.sh', enc.encode('x'), { create: true, mode: 0o4750, uid: 7, gid: 8 }), code('EINVAL'));
    await assert.rejects(call('save', '/root/t/own.sh', enc.encode('x'), { overwrite: true, ...got.owner }), code('EINVAL'));
    const made = (await call('save', '/root/t/own.sh', enc.encode('two'), { create: true, ...got.owner })) as PageStamp;
    const st = vfs.resolveInode(hostCtx, vfs.root, '/root/t/own.sh', true, null).stat();
    assert.deepEqual([(st.mode & 0o7777).toString(8), st.uid, st.gid, made.ino, made.size], ['750', 7, 8, st.ino, 3]);
  });

  it('save with no room: ENOSPC, the file as it was (not cut short)', async () => {
    const { box: small, kernel: k } = bootH5Box({ limits: { fsBytes: 1 << 20 } });
    try {
      await mountImage(k, await rootfsImage(false));
      const pf = new PageFiles(k);
      await small.writeFile('/tmp/full.txt', 'as it was');
      const { stamp } = (await pf.call('load', ['/tmp/full.txt'])) as Loaded;
      await assert.rejects(pf.call('save', ['/tmp/full.txt', new Uint8Array(2 << 20), { expect: stamp }]), code('ENOSPC'));
      assert.equal(await small.readFile('/tmp/full.txt', 'utf-8'), 'as it was');
    } finally {
      await small.shutdown();
    }
  });

  it("the display's call files: ENODEV without a display", async () => {
    const storage = { mount: async () => {}, unmount: async () => {} };
    await assert.rejects(displayCall(kernel, 'files', [1, 'list', '/'], () => {}, storage as never), (err: { errno?: number }) => err.errno === 19);
  });
});
