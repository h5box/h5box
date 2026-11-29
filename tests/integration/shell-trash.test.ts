// The desktop's Recycle Bin against a real box under Node (docs/desktop.md 回收站): the trash of the freedesktop.org
// specification as the box's own tools see it (its directories the user's alone, an info file of each thing in it), the
// file system each thing is on as the kernel says (a mount's things do not go into it), and a window on it before it is
// there; with a page of the test's own attached as a desktop (the display's calls, as the screen makes them).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { boxFiles, idOf, nameOf } from '../../src/display/files/client.ts';
import { Dirs, type Item } from '../../src/display/files/model.ts';
import { Ops } from '../../src/display/files/ops.ts';
import * as engineModule from '../../src/display/files/engine.ts';
import { Trash } from '../../src/display/files/trash.ts';
import { readBin } from '../../src/display/files/trashinfo.ts';
import { fileWords } from '../../src/display/files/words.ts';
import { displayCall, KernelDisplayHost } from '../../src/kernel/display.ts';
import { dropStorage } from '../../src/kernel/service.ts';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { restarting } from '../../src/shared/errno.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { rootfsImage } from './helpers.ts';

/** The engine of the operations (desktop.files.js in the build), at once. */
const engine = async (): Promise<typeof engineModule> => engineModule;

const T = '/root/.local/share/Trash';

describe("the desktop's Recycle Bin (files/trash.ts), Node", () => {
  let box: H5Box;
  let kernel: Kernel;
  let host: string;
  let page: MessageChannel;
  let painter: MessageChannel;
  const call = (op: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(restarting(() => displayCall(kernel, op, args, () => {}, dropStorage(kernel))));
  const files = boxFiles((op, ...args) => call(op, ...args));

  before(async () => {
    ({ box, kernel } = bootH5Box());
    await mountImage(kernel, await rootfsImage(false));
    host = mkdtempSync(join(tmpdir(), 'h5box-shelltrash-'));
    mkdirSync(join(host, 'open'));
    writeFileSync(join(host, 'open', 'far.txt'), 'far');
    // Directories of a handle nothing reads before the test of them (each a Restart there first).
    mkdirSync(join(host, 'late', 'unread', 'deep'), { recursive: true });
    mkdirSync(join(host, 'late', 'unread2'));
    writeFileSync(join(host, 'late', 'unread2', 'note.txt'), 'note');
    // Applications in a directory of the handle (a link to it from the box's), one of them in a directory there; one to watch.
    mkdirSync(join(host, 'late', 'apps', 'sub'), { recursive: true });
    mkdirSync(join(host, 'late', 'unwatched', 'deep'), { recursive: true });
    const link = (name: string): string => `[Desktop Entry]\nType=Link\nName=${name}\nURL=https://example.com/\n`;
    writeFileSync(join(host, 'late', 'apps', 'hello.desktop'), link('Hello'));
    writeFileSync(join(host, 'late', 'apps', 'sub', 'inner.desktop'), link('Inner'));
    mkdirSync(join(host, 'data'));
    writeFileSync(join(host, 'data', 'precious.txt'), 'real');
    await box.createDirectory('/root/Desktop', { recursive: true });
    await box.createDirectory('/mnt', { recursive: true });
    await box.mount('/mnt/open', { type: 'directory', handle: fakeDirHandle(join(host, 'open')) }, { writable: 'always', git: false });
    await box.mount('/mnt/late', { type: 'directory', handle: fakeDirHandle(join(host, 'late')) }, { writable: 'always', git: false });
    // A folder of the home directory with the user's own folder mounted in it.
    await box.createDirectory('/root/work/data', { recursive: true });
    await box.writeFile('/root/work/w.txt', 'w');
    await box.mount('/root/work/data', { type: 'directory', handle: fakeDirHandle(join(host, 'data')) }, { writable: 'always', git: false });
    await box.exec('mkdir -p /usr/local/share && ln -s /mnt/late/apps /usr/local/share/applications');
    await box.display.enable();
    page = new MessageChannel();
    painter = new MessageChannel();
    page.port1.onmessage = () => {};
    painter.port1.onmessage = () => {};
    await call('attach', { page: page.port2, painter: painter.port2, width: 800, height: 600, scale: 1, visible: true, shell: { title: 30, border: 5, panel: 40 }, clipboard: false, desktop: true, lang: 'en' });
  });
  after(async () => {
    await call('detach');
    page.port1.close();
    painter.port1.close();
    await box.shutdown();
    rmSync(host, { recursive: true, force: true });
  });

  it('a window on the Recycle Bin opens before it is there; another directory that is not there does not', async () => {
    assert.equal(await box.exists(T), false);
    const id = (await call('openFiles', `${T}/files`)) as number;
    assert.deepEqual(((await box.display.windows()).find((w) => w.id === id) as { path?: string }).path, `${T}/files`);
    await call('close', id);
    await assert.rejects(call('openFiles', `${T}/nothing`), (err: Error) => /^ENOENT/.test(err.message));
    assert.equal(await box.exists(T), false, 'not made for it');
  });

  it("a window on a directory of a handle not read yet, and a notepad on a file there, open: the storage asked, not taken for nothing", async () => {
    const id = (await call('openFiles', '/mnt/late/unread/deep')) as number;
    const notepad = (await call('openNotepad', '/mnt/late/unread2/note.txt')) as number;
    const windows = await box.display.windows();
    assert.deepEqual([id, notepad].map((n) => (windows.find((w) => w.id === n) as { path?: string } | undefined)?.path), ['/mnt/late/unread/deep', '/mnt/late/unread2/note.txt']);
    for (const n of [id, notepad]) await call('close', n);
  });

  it('finds the applications in a directory of a handle not read yet (the storage asked), a directory there as one', async () => {
    const ids = ((await call('apps', {})) as { id: string }[]).map((a) => a.id);
    assert.deepEqual([ids.includes('hello.desktop'), ids.includes('sub-inner.desktop')], [true, true], JSON.stringify(ids));
  });

  it('a watch on a directory in one of a handle not read yet tells once that is read (what is there is news to whoever watches)', { timeout: 20_000 }, async () => {
    const files = new KernelDisplayHost(kernel, dropStorage(kernel)).boxFiles;
    await new Promise<void>((told) => {
      const stop = files.watch(['/mnt/late/unwatched/deep'], () => (stop(), told()));
    });
  });

  it('removes nothing where something is mounted on it or in it (EBUSY, saying where); a rename `whole` neither; a rename `expect` only of that thing', async () => {
    const kept = async (): Promise<void> => assert.deepEqual([existsSync(join(host, 'data', 'precious.txt')), await box.exists('/root/work/w.txt'), await box.exists('/root/work/data/precious.txt')], [true, true, true]);
    await assert.rejects(files.remove('/root/work'), (err: Error) => err.message === 'EBUSY: /root/work holds a mount at /root/work/data');
    await kept();
    await assert.rejects(files.remove('/root/work/data'), (err: Error) => err.message === 'EBUSY: /root/work/data holds a mount at /root/work/data');
    await kept();
    await assert.rejects(files.rename('/root/work', '/root/elsewhere', { whole: true }), (err: Error) => err.message === 'EBUSY: /root/work holds a mount at /root/work/data');
    await kept();
    const e = await files.stat('/root/work/w.txt', true);
    await assert.rejects(files.rename('/root/work/w.txt', '/root/w.txt', { expect: { ...idOf(e), ino: e.ino + 1 } }), (err: Error) => err.message.startsWith('ESTALE'));
    await files.rename('/root/work/w.txt', '/root/w.txt', { expect: idOf(e) });
    await files.rename('/root/w.txt', '/root/work/w.txt');
    await kept();
    // Moved by a program of the box: the mount table's path to it is the old one, and the tree is read instead.
    assert.equal((await box.exec('mv /root/work /root/moved')).exitCode, 0);
    await assert.rejects(files.remove('/root/moved'), (err: Error) => err.message === 'EBUSY: /root/moved holds a mount at /root/moved/data');
    assert.equal((await box.exec('mv /root/moved /root/work')).exitCode, 0);
    await kept();
  });

  it("a folder with a mount in it goes neither into the trash nor, moved, to another file system: the task fails saying where, nothing asked, copied or removed", async () => {
    const ops = new Ops(files, () => {}, engine);
    const asked: string[] = [];
    const trash = new Trash({ files, ops, dirs: new Dirs(files, () => {}), words: fileWords('en'), lang: 'en', confirm: async (text) => (asked.push(text), true), say: () => {}, open: () => {}, changed: () => {} });
    const work = (await files.list('/root')).filter((e) => e.name === 'work').map((e): Item => ({ path: '/root/work', name: 'work', dir: true, entry: e }));
    await trash.remove(work);
    await Promise.all(ops.tasks.map((t) => t.over));
    const move = ops.transfer([{ path: '/root/work', tree: true }], '/mnt/open', 'move');
    await move.over;
    assert.deepEqual(ops.tasks.map((t) => [t.kind, t.state, t.error]), [['trash', 'failed', 'EBUSY: /root/work holds a mount at /root/work/data'], ['move', 'failed', 'EBUSY: /root/work holds a mount at /root/work/data']]);
    assert.deepEqual([asked, readdirSync(join(host, 'open')), await box.exists(`${T}/files/work`), existsSync(join(host, 'data', 'precious.txt')), await box.exists('/root/work/data/precious.txt')], [[], ['far.txt'], false, true, true]);
    assert.deepEqual((await files.list(`${T}/info`).catch(() => [])).map((e) => e.name), [], 'its info gone with it');
  });

  it('looks for mounts without reading the tree: a folder of 200 folders on a directory mount not read yet goes into the trash and is removed', async () => {
    const wide = join(host, 'open', 'wide');
    for (let i = 0; i < 200; i++) {
      mkdirSync(join(wide, `d${i}`), { recursive: true });
      writeFileSync(join(wide, `d${i}`, 'f'), 'x');
    }
    await box.invalidate('/mnt/open', { recursive: true });
    await files.rename('/mnt/open/wide', '/mnt/open/wide2', { whole: true });
    await files.remove('/mnt/open/wide2');
    assert.equal(existsSync(join(host, 'open', 'wide2')), false);
  });

  it("what is on the trash's file system goes in as the specification says (the box's tools read it); a mount's is asked for, and goes for good", async () => {
    const ops = new Ops(files, () => {}, engine);
    const asked: string[] = [];
    const trash = new Trash({ files, ops, dirs: new Dirs(files, () => {}), words: fileWords('en'), lang: 'en', confirm: async (text) => (asked.push(text), true), say: () => {}, open: () => {}, changed: () => {} });
    await box.writeFile('/root/a b.txt', 'A');
    await box.createDirectory('/root/dir/sub', { recursive: true });
    const items = async (dir: string, names: string[]): Promise<Item[]> => (await files.list(dir)).filter((e) => names.includes(e.name)).map((e) => ({ path: `${dir === '/' ? '' : dir}/${e.name}`, name: e.name, dir: e.type === 'directory', entry: e }));
    await trash.remove(await items('/root', ['a b.txt', 'dir']));
    await Promise.all(ops.tasks.map((t) => t.over));
    assert.deepEqual([asked, ops.tasks.map((t) => [t.kind, t.state, t.error])], [[], [['trash', 'done', undefined]]]);
    // The directories the user's alone; an info file the box's own tools read.
    const sh = async (cmd: string): Promise<string> => {
      const r = await box.exec(cmd);
      return `${r.stdout}${r.stderr}`.trim();
    };
    const modes = (await sh(`ls -l /root/.local/share ${T}`)).split('\n').filter((l) => / (Trash|files|info)$/.test(l));
    assert.deepEqual(modes.map((l) => `${l.slice(0, 10)} ${l.slice(l.lastIndexOf(' ') + 1)}`), ['drwx------ Trash', 'drwx------ files', 'drwx------ info']);
    assert.equal(await sh(`ls ${T}/files`), 'a b.txt\ndir');
    assert.match(await sh(`cat '${T}/info/a b.txt.trashinfo'`), /^\[Trash Info\]\nPath=\/root\/a%20b\.txt\nDeletionDate=\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    // What the trash shows, and back where it was.
    const listed = await readBin(files, trash.putting, new Map());
    assert.deepEqual(listed.map((i) => [i.name, i.trashed!.origin, i.dir]), [['a b.txt', '/root/a b.txt', false], ['dir', '/root/dir', true]]);
    await ops.undo();
    await Promise.all(ops.tasks.map((t) => t.over));
    assert.deepEqual([await sh('ls /root/dir'), await sh("cat '/root/a b.txt'"), await sh(`ls -A ${T}/files ${T}/info`)], ['sub', 'A', `${T}/files:\n${T}/info:`]);
    // A mount is another file system: asked, and removed for good.
    await trash.remove(await items('/mnt/open', ['far.txt']));
    await Promise.all(ops.tasks.map((t) => t.over));
    assert.deepEqual([asked, await box.exists('/mnt/open/far.txt'), await sh(`ls -A ${T}/files`)], [['Are you sure you want to permanently delete “far.txt”?'], false, '']);
    assert.equal(nameOf(listed[0].path), 'a b.txt');
  });
});

describe("the desktop's look at the box's files (kernel/display.ts KernelFiles), Node", () => {
  it('a stat or a listing that waits for the storage ends (none) once the box is shut down, not when the storage answers', { timeout: 20_000 }, async () => {
    const { box, kernel } = bootH5Box();
    await mountImage(kernel, await rootfsImage(false));
    const host = mkdtempSync(join(tmpdir(), 'h5box-shellstop-'));
    mkdirSync(join(host, 'a', 'b'), { recursive: true });
    let letGo!: () => void;
    const held = new Promise<void>((r) => (letGo = r));
    let holding!: () => void;
    const asked = new Promise<void>((r) => (holding = r));
    try {
      await box.createDirectory('/mnt', { recursive: true });
      const listed = async (at: string): Promise<void> => {
        if (at === join(host, 'a')) holding(), await held;
      };
      await box.mount('/mnt/h', { type: 'directory', handle: fakeDirHandle(host, { listed }) }, { writable: 'always', git: false });
      const files = new KernelDisplayHost(kernel, dropStorage(kernel)).boxFiles;
      const waiting = Promise.all([files.stat('/mnt/h/a/b'), files.list('/mnt/h/a')]);
      await asked;
      await box.shutdown();
      assert.deepEqual(await waiting, [null, null]);
    } finally {
      letGo();
      rmSync(host, { recursive: true, force: true });
    }
  });
});
