// window.h5box.files of a package's page (docs/app-packages.md 第 5 步), the kernel's side (kernel/page-files.ts), in a
// real box under Node: each operation and its errors (errno), as the screen passes the page's arguments on; large
// files in pieces; a mount whose changes need a grant read but not changed (EROFS), with nothing removed of a tree
// that has one below it; the changes in the audit record as the kernel's own (pid 0); and the display's call `files`
// without a display or for a window that is no package's.

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { PageFiles, type PageFileEntry } from '../../src/kernel/page-files.ts';
import { FILE_CHUNK } from '../../src/shared/app-api.ts';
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
    // As the display makes it (display.ts needsGrant()): a mount with grants needs one.
    files = new PageFiles(kernel, (path) => {
      for (let p = path; ; p = p.slice(0, p.lastIndexOf('/')) || '/') {
        try {
          return kernel.vfs.resolveInode(kernel.hostCtx, kernel.vfs.root, p, true, null).sb.grants !== null;
        } catch {
          if (p === '/') return false;
        }
      }
    });
    host = mkdtempSync(join(tmpdir(), 'h5box-pagefiles-'));
    writeFileSync(join(host, 'kept.txt'), 'kept');
    await box.createDirectory('/root/t/mnt', { recursive: true });
    await box.mount('/root/t/mnt/granted', { type: 'host', directory: host }, { writable: 'granted' });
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
      ['copy', ['/root/t/src/one', '/root/t/big'], 'EEXIST'],
      ['copy', ['/dev/null', '/root/t/null'], 'EOPNOTSUPP'],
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
    for (const [op, args, name] of cases) await assert.rejects(call(op, ...args), code(name), `${op} ${JSON.stringify(args).slice(0, 60)}: ${name}`);
  });

  it("a mount whose changes need a grant: read, not changed (EROFS); nothing removed of a tree with one below it", async () => {
    assert.equal(dec.decode((await call('read', '/root/t/mnt/granted/kept.txt')) as Uint8Array), 'kept');
    assert.ok(((await call('list', '/root/t/mnt/granted')) as PageFileEntry[]).some((e) => e.name === 'kept.txt'));
    for (const [op, ...args] of [
      ['write', '/root/t/mnt/granted/new.txt', new Uint8Array(1)],
      ['write', '/root/t/mnt/granted/kept.txt', new Uint8Array(1), { append: true }],
      ['mkdir', '/root/t/mnt/granted/d'],
      ['mkdir', '/root/t/mnt/granted/d/e', { recursive: true }],
      ['remove', '/root/t/mnt/granted/kept.txt'],
      ['rename', '/root/t/mnt/granted/kept.txt', '/root/t/out.txt'],
      ['rename', '/root/t/big', '/root/t/mnt/granted/big'],
      ['copy', '/root/t/big', '/root/t/mnt/granted/big'],
      ['remove', '/root/t/mnt', { recursive: true }],
    ] as [string, ...unknown[]][]) {
      await assert.rejects(call(op, ...args), code('EROFS'), `${op} ${String(args[0])}`);
    }
    // Copying out of it is fine.
    await call('copy', '/root/t/mnt/granted/kept.txt', '/root/t/kept-copy');
    assert.equal(await box.readFile('/root/t/kept-copy', 'utf-8'), 'kept');
    assert.deepEqual(readdirSync(host), ['kept.txt']);
    assert.ok(await box.exists('/root/t/mnt/granted/kept.txt'));
  });

  it('its changes are in the audit record as the kernel’s own (pid 0)', async () => {
    await call('write', '/root/t/audited', enc.encode('abc'));
    await call('rename', '/root/t/audited', '/root/t/audited2');
    await call('remove', '/root/t/audited2');
    const events = (await box.audit.read({ limit: 100000 })).events as unknown as { type: string; op?: string; path?: string; pid?: number; bytes?: number }[];
    const mine = events.filter((e) => e.type === 'file' && e.path?.startsWith('/root/t/audited'));
    assert.deepEqual(
      mine.map((e) => `${e.op} ${e.path} ${e.pid}`),
      ['create /root/t/audited 0', 'rename /root/t/audited 0', 'unlink /root/t/audited2 0'],
    );
    assert.equal(mine[0].bytes, 3);
  });

  it("the display's call files: ENODEV without a display", async () => {
    const storage = { mount: async () => {}, unmount: async () => {} };
    await assert.rejects(displayCall(kernel, 'files', [1, 'list', '/'], () => {}, storage as never), (err: { errno?: number }) => err.errno === 19);
  });
});
