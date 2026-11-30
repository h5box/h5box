// The desktop's file layer against a real box under Node (docs/desktop.md 文件窗口): the display's calls its views make
// (files, places, watchFiles, openFiles, as the screen makes them: kernel/display.ts), with a page of the test's own
// attached as a desktop; the kernel's watch of the directories shown, told to the page once changes settle; the places
// with what the embedder mounted; a file opened with the application registered for it (launch() with files); and the
// operations (files/ops.ts) over the box's real files: copies and moves within and across file systems, uploads,
// removals, names taken, a mount that needs a grant (EROFS), stopped in the middle; with a Restart injected at every
// check of the storage (fs/extfs.ts injectRestarts), which must leave the same files.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { boxFiles, nameOf, type FileEntry } from '../../src/display/files/client.ts';
import { Ops, type Outside, type Task } from '../../src/display/files/ops.ts';
import * as engineModule from '../../src/display/files/engine.ts';
import { fill as fillWords, opWords } from '../../src/display/files/words.ts';
import type { FilePlace } from '../../src/display/host.ts';
import type { ToPage } from '../../src/display/screen.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { injectRestarts } from '../../src/kernel/fs/extfs.ts';
import { PageFiles } from '../../src/kernel/page-files.ts';
import { dropStorage } from '../../src/kernel/service.ts';
import { bootH5Box, hostDirVolumeStore, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { restarting } from '../../src/shared/errno.ts';
import { fakeDirHandle } from './dir-handle.ts';
import { rootfsImage } from './helpers.ts';

/** The engine of the operations (desktop.files.js in the build), at once. */
const engine = async (): Promise<typeof engineModule> => engineModule;

const code = (name: string) => (err: unknown): boolean => new RegExp(`^${name}(:|$)`).test(String((err as Error)?.message));
const until = async (cond: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> => {
  for (const end = performance.now() + ms; !(await cond()); await new Promise((r) => setTimeout(r, 10))) {
    if (performance.now() > end) assert.fail(`timed out: ${what}`);
  }
};

describe("the desktop's files (display calls files, places, watchFiles, openFiles; files/ops.ts), Node", () => {
  let box: H5Box;
  let kernel: Kernel;
  let host: string;
  let page: MessageChannel;
  let painter: MessageChannel;
  const toPage: ToPage[] = [];
  /** A display call as the kernel's service makes it for the screen (run again where the storage asks). */
  const call = (op: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(restarting(() => displayCall(kernel, op, args, () => {}, dropStorage(kernel))));
  const files = boxFiles((op, ...args) => call(op, ...args));
  /**
   * The same files as the display's call makes them (new PageFiles(kernel).call()), each call run again where the storage
   * asks: with injectRestarts, every check of the storage a call makes throws a Restart first (the checks are counted by
   * the call that runs when they are made, which the display's own call is not by then: it waits for the display first).
   */
  const direct = (): ReturnType<typeof boxFiles> => {
    const pf = new PageFiles(kernel);
    return boxFiles((_files, op, ...args) => Promise.resolve(restarting(() => pf.call(op, args))));
  };
  const told = (): string[][] => toPage.filter((m): m is Extract<ToPage, { type: 'files' }> => m.type === 'files').map((m) => m.dirs);
  const attach = (): Promise<unknown> => {
    page = new MessageChannel();
    painter = new MessageChannel();
    page.port1.onmessage = (ev) => toPage.push(ev.data as ToPage);
    painter.port1.onmessage = () => {};
    return call('attach', { page: page.port2, painter: painter.port2, width: 800, height: 600, scale: 1, visible: true, shell: { title: 30, border: 5, panel: 40 }, clipboard: false, desktop: true, lang: 'en' });
  };
  const detach = async (): Promise<void> => {
    await call('detach');
    page.port1.close();
    painter.port1.close();
  };

  before(async () => {
    ({ box, kernel } = bootH5Box());
    await mountImage(kernel, await rootfsImage(false));
    host = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-'));
    for (const d of ['granted', 'open', 'ro']) mkdirSync(join(host, d));
    writeFileSync(join(host, 'ro', 'kept.txt'), 'kept');
    await box.createDirectory('/root/Desktop', { recursive: true });
    await box.createDirectory('/mnt', { recursive: true });
    // Mounted here, not by the first test that uses them: each test that goes across file systems has them, run alone too.
    await box.mount('/mnt/granted', { type: 'directory', handle: fakeDirHandle(join(host, 'granted')) }, { writable: 'granted', git: false });
    await box.mount('/mnt/open', { type: 'directory', handle: fakeDirHandle(join(host, 'open')) }, { writable: 'always', git: false });
    await box.mount('/mnt/ro', { type: 'directory', handle: fakeDirHandle(join(host, 'ro')) }, { readOnly: true, git: false });
    await box.display.enable();
  });
  after(async () => {
    await box.shutdown();
    rmSync(host, { recursive: true, force: true });
  });

  it("the calls are a desktop's: ENODEV before the display, EPERM and EOPNOTSUPP while none is attached", async () => {
    await assert.rejects(call('files', 'list', '/root'), code('EPERM'));
    await assert.rejects(call('places'), code('EPERM'));
    await assert.rejects(call('watchFiles', ['/root']), code('EPERM'));
    await assert.rejects(call('openFiles'), code('EOPNOTSUPP'));
    // The embedder's own call says the same.
    await assert.rejects(box.display.openFiles('/root'), { code: 'EOPNOTSUPP' });
    // Nothing to watch needs no desktop (what detach() and a screen that goes send).
    await call('watchFiles', []);
  });

  it("files: a listing's entries say which file system they are on; the places are the home, the desktop and what the embedder mounted", async () => {
    await attach();
    try {
      const places = (await call('places')) as FilePlace[];
      assert.deepEqual(
        places.map(({ storage, total, free, used, ...p }) => p),
        [
          { path: '/root', name: '', kind: 'home', readOnly: false, granted: false },
          { path: '/root/Desktop', name: '', kind: 'desktop', readOnly: false, granted: false },
          { path: '/', name: '', kind: 'root', readOnly: false, granted: false },
          { path: '/mnt/granted', name: 'granted', kind: 'mount', readOnly: false, granted: true },
          { path: '/mnt/open', name: 'open', kind: 'mount', readOnly: false, granted: false },
          { path: '/mnt/ro', name: 'ro', kind: 'mount', readOnly: true, granted: false },
        ],
      );
      await box.writeFile('/root/Desktop/a.txt', 'a');
      const [home, mount, ro] = await Promise.all([files.stat('/root'), files.stat('/mnt/open'), files.list('/mnt/ro')]);
      const desk = await files.list('/root/Desktop');
      assert.deepEqual(desk.map((e) => [e.name, e.type, e.size, e.dev === home.dev]), [['a.txt', 'file', 1, true]]);
      assert.notEqual(mount.dev, home.dev, 'a mount is another file system');
      assert.deepEqual(ro.map((e: FileEntry) => e.name), ['kept.txt']);
    } finally {
      await detach();
    }
  });

  it("places: each of the embedder's mounts once; a program's bind mount of one, or of a directory in one, is no place of its own", async () => {
    await attach();
    const vfs = kernel.vfs;
    // As mount(2) with MS_BIND makes one (sys/mount.ts): the test's image has no mount(8).
    const bind = (from: string, to: string) => {
      const at = vfs.walk(kernel.hostCtx, vfs.root, from, true, null).path;
      const of = vfs.mountOf(at);
      return vfs.addMount(vfs.walk(kernel.hostCtx, vfs.root, to, true, null).path, { sb: at[at.length - 1].inode.sb, root: at[at.length - 1].inode, rootPath: from.slice(of.path.length) || '/', source: of.source, fstype: of.fstype, statfs: of.statfs });
    };
    await box.exec('mkdir -p /srv/again /srv/part /srv/ro /mnt/open/sub');
    const binds = [bind('/mnt/open', '/srv/again'), bind('/mnt/open/sub', '/srv/part'), bind('/mnt/ro', '/srv/ro')];
    try {
      const places = (await call('places')) as FilePlace[];
      assert.deepEqual(places.filter((p) => p.kind === 'mount').map((p) => p.path), ['/mnt/granted', '/mnt/open', '/mnt/ro']);
      // The embedder's names (DesktopOptions.places), which the call brings: one named, one left out.
      const named = (await call('places', { '/mnt/open': 'Open', '/mnt/ro': false })) as FilePlace[];
      assert.deepEqual(named.filter((p) => p.kind === 'mount').map((p) => [p.path, p.name]), [['/mnt/granted', 'granted'], ['/mnt/open', 'Open']]);
    } finally {
      for (const m of binds.reverse()) vfs.removeMount(m);
      await box.exec('rmdir /mnt/open/sub');
      await detach();
    }
  });

  it('places say what each is stored on (memory, a volume, a local folder, files given read-only) and how much room it has, where the storage can say', async () => {
    await box.mount('/mnt/vol', { type: 'volume', store: hostDirVolumeStore(join(host, 'vol')), key: 'v', size: 8 << 20 });
    await box.writeFile('/mnt/vol/one', new Uint8Array(1 << 20));
    await box.mount('/mnt/bare', { type: 'volume', store: hostDirVolumeStore(join(host, 'bare')), key: 'b' });
    await box.writeFile('/mnt/bare/one', new Uint8Array(1 << 10));
    await box.mount('/mnt/given', { type: 'files', files: [{ path: 'b.txt', blob: new Blob(['bbbb']) }] });
    await attach();
    let home = false;
    try {
      const places = (await call('places')) as FilePlace[];
      const of = (path: string) => places.find((p) => p.path === path)!;
      // The box's own file system, from its root, is a place too (its capacity: the kernel's, or the box's limit).
      assert.deepEqual(places.map((p) => [p.path, p.kind, p.storage]), [
        ['/root', 'home', 'memory'],
        ['/root/Desktop', 'desktop', 'memory'],
        ['/', 'root', 'memory'],
        ['/mnt/granted', 'mount', 'local'],
        ['/mnt/open', 'mount', 'local'],
        ['/mnt/ro', 'mount', 'local'],
        ['/mnt/vol', 'mount', 'volume'],
        ['/mnt/bare', 'mount', 'volume'],
        ['/mnt/given', 'mount', 'files'],
      ]);
      // In memory with no limit set (no limits.fsBytes): what it holds, no total (the nominal 4 GiB statfs() names is none).
      const root = of('/');
      assert.ok(root.used! > 0 && !('total' in root) && !('free' in root), JSON.stringify(root));
      assert.deepEqual([of('/root').used, 'total' in of('/root')], [root.used, false], 'the home directory is on the root here');
      // A volume with no size: the same; one with a size: its size and what is left of it.
      assert.ok(of('/mnt/bare').used! >= 1 << 10 && !('total' in of('/mnt/bare')), JSON.stringify(of('/mnt/bare')));
      // Files given: theirs, nothing free; a folder of the user's computer: not said (no numbers).
      assert.equal(of('/mnt/vol').total, 8 << 20);
      assert.ok(of('/mnt/vol').free! <= (8 << 20) - (1 << 20), JSON.stringify(of('/mnt/vol')));
      assert.deepEqual([of('/mnt/given').total, of('/mnt/given').free, of('/mnt/given').readOnly], [4, 0, true]);
      assert.deepEqual(['total' in of('/mnt/open'), 'free' in of('/mnt/open')], [false, false]);
      // The home directory on a volume: a place of its own besides the folder, after the root.
      await box.mount('/root', { type: 'volume', store: hostDirVolumeStore(join(host, 'home')), key: 'h', size: 4 << 20 });
      home = true;
      const again = (await call('places')) as FilePlace[];
      assert.deepEqual(again.filter((p) => p.path === '/root').map((p) => [p.kind, p.storage, p.total]), [
        ['home', 'volume', 4 << 20],
        ['mount', 'volume', 4 << 20],
      ]);
    } finally {
      await detach();
      if (home) await box.unmount('/root');
      await box.unmount('/mnt/given');
      await box.unmount('/mnt/bare');
      await box.unmount('/mnt/vol');
    }
  });

  it('watchFiles: the page hears of a name that comes, is written, renamed or goes in a directory shown, once settled; of one made later; of the mounts; nothing once it shows it no more', async () => {
    await attach();
    try {
      toPage.length = 0;
      // (The applications' own watch is there by now: the desktop reads them as it is attached.)
      await box.display.apps();
      await new Promise((r) => setTimeout(r, 100));
      await call('watchFiles', ['/root/Desktop', '/root/later']);
      const next = async (dir: string, what: string): Promise<void> => {
        const n = told().length;
        await until(() => told().length > n, what);
        assert.ok(told().slice(n).flat().includes(dir), `${what}: ${JSON.stringify(told().slice(n))}`);
        // Settled: no more comes of it.
        await new Promise((r) => setTimeout(r, 150));
      };
      // A program of the box's writes there.
      void box.exec('echo hello > /root/Desktop/new.txt');
      await next('/root/Desktop', 'a file a program made');
      void box.exec('echo more >> /root/Desktop/new.txt');
      await next('/root/Desktop', 'a file written');
      void box.exec('mv /root/Desktop/new.txt /root/Desktop/renamed.txt');
      await next('/root/Desktop', 'a file renamed');
      void box.exec('rm /root/Desktop/renamed.txt');
      await next('/root/Desktop', 'a file removed');
      // Many changes close together: told once (or a few times while they go on), not once each.
      const before = told().length;
      for (let i = 1; i <= 20; i++) await box.writeFile(`/root/Desktop/f${i}`, String(i));
      await until(() => told().length > before, 'the burst told');
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(told().length - before <= 4, `20 files told ${told().length - before} times`);
      // A directory that is not there yet: once it is made; then what comes in it.
      void box.exec('mkdir /root/later');
      await next('/root/later', 'the directory made');
      void box.exec('echo x > /root/later/in.txt');
      await next('/root/later', 'a file in the directory made later');
      // One removed and made again is another directory: still told.
      await box.exec('rm -r /root/later && mkdir /root/later');
      await new Promise((r) => setTimeout(r, 300));
      void box.exec('echo y > /root/later/again.txt');
      await next('/root/later', 'a file in the directory made again');
      // Where its path leads changes with nothing changing in it (found in review: a window stayed on a directory whose
      // parent had been renamed): a directory above it renamed, one put back under the name, a link put in its place;
      // what changes beside the path, in the directories above, is none of it.
      await box.exec('mkdir -p /root/up/mid/shown /root/up/other');
      await call('watchFiles', ['/root/later', '/root/up/mid/shown']);
      void box.exec('mv /root/up/mid /root/up/moved');
      await next('/root/up/mid/shown', 'a directory above it renamed');
      void box.exec('mkdir -p /root/up/mid/shown');
      await next('/root/up/mid/shown', 'made again under the name');
      void box.exec('rm -r /root/up/mid && ln -s moved /root/up/mid');
      await next('/root/up/mid/shown', 'a link put where the directory above it was');
      void box.exec('touch /root/up/moved/shown/through-the-link');
      await next('/root/up/mid/shown', 'what comes in the directory the path now leads to');
      // Told of, they would be told before what a later change in another directory shown brings (or with it): the
      // kernel tells of a change as it makes it, and the changes are made one after another.
      const quiet = told().length;
      await box.exec('touch /root/up/beside && mkdir /root/up/other/x && rm -r /root/up/other && touch /root/in-home');
      void box.exec('touch /root/later/after');
      await until(() => told().slice(quiet).flat().includes('/root/later'), 'a change after them');
      assert.deepEqual(told().slice(quiet).flat().filter((d) => d !== '/root/later'), [], 'changes beside the path are not its own');
      // The mounts: also once the applications were read again meanwhile (a launcher put on the desktop), whose watch
      // hears of the mounts too (the two once took turns at the one place the VFS tells: the later reading dropped this).
      await box.writeFile('/root/Desktop/extra.desktop', '[Desktop Entry]\nType=Application\nName=Extra\nExec=/bin/true\n');
      await until(async () => (await box.display.apps()).some((a) => a.id === '/root/Desktop/extra.desktop'), 'the applications read again');
      toPage.length = 0;
      await box.mount('/mnt/blobs', { type: 'files', files: [{ path: 'b.txt', blob: new Blob(['b']) }] });
      await until(() => toPage.some((m) => m.type === 'places'), 'told of a mount');
      assert.ok(((await call('places')) as FilePlace[]).some((p) => p.path === '/mnt/blobs' && p.readOnly));
      await box.unmount('/mnt/blobs');
      // No longer shown: no longer told.
      await call('watchFiles', ['/root/later', '/root/up/mid/shown']);
      toPage.length = 0;
      await box.exec('echo z > /root/Desktop/unseen.txt');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(told(), []);
    } finally {
      await detach();
    }
  });

  it("openFiles: a window of kind 'files' with its directory; a file opens in the application registered for its type (launch with files)", async () => {
    await attach();
    try {
      const id = (await call('openFiles', '/root/Desktop')) as number;
      const w = (await box.display.windows()).find((x) => x.id === id)!;
      assert.deepEqual([w.kind, w.path, w.pid, w.appId, w.title, w.focused], ['files', '/root/Desktop', 0, '', 'Desktop', true]);
      assert.equal(await box.display.openFiles(), id + 1, "the embedder's call opens the home directory");
      assert.equal((await box.display.windows()).at(-1)!.path, '/root');
      await assert.rejects(box.display.openFiles('/root/Desktop/a.txt'), { code: 'ENOTDIR' });
      // An entry that takes .docx (MimeType), started with the file: its program has the path as its argument.
      await box.writeFile('/usr/share/applications/words.desktop', '[Desktop Entry]\nType=Application\nName=Words\nExec=/opt/tests/wlwin Words words 200 100 2a5db0 /tmp/words.log %f\nMimeType=application/vnd.openxmlformats-officedocument.wordprocessingml.document;\nNoDisplay=true\n');
      await box.writeFile('/root/Desktop/report.docx', 'docx');
      // (While a desktop watches them, the applications are read again once the change has settled.)
      await until(async () => (await box.display.apps()).some((a) => a.id === 'words.desktop'), 'the entry registered');
      assert.deepEqual((await box.display.apps()).find((a) => a.id === 'words.desktop')?.mimeTypes, ['application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
      await call('launch', 'words.desktop', { files: ['/root/Desktop/report.docx'] });
      await until(async () => (await box.readFile('/tmp/words.log', 'utf-8').catch(() => '')).includes('mapped'), 'the program shows its window');
      assert.match(await box.readFile('/tmp/words.log', 'utf-8'), /^arg \/root\/Desktop\/report\.docx\n/);
      const win = (await box.display.windows()).find((x) => x.app === 'words.desktop')!;
      assert.equal(win.title, 'Words');
      await box.display.close(win.id);
    } finally {
      await detach();
    }
    assert.deepEqual((await box.display.windows()).filter((w) => w.kind === 'files'), [], 'the file windows went with the page');
  });

  /** The files below `dir` of the box, each with its bytes (a directory: its name with a slash; a link: where it points). */
  const tree = async (dir: string, at = ''): Promise<string[]> => {
    const out: string[] = [];
    for (const e of (await files.list(dir)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.type === 'directory') out.push(`${at}${e.name}/`, ...(await tree(`${dir}/${e.name}`, `${at}${e.name}/`)));
      else if (e.type === 'symlink') out.push(`${at}${e.name} -> ${e.target}`);
      else out.push(`${at}${e.name} ${e.size > 64 ? `${e.size} bytes` : await box.readFile(`${dir}/${e.name}`, 'utf-8')}`);
    }
    return out;
  };
  const ended = async (t: Task): Promise<Task> => {
    await t.over;
    return t;
  };

  it('the operations over real files: copy and move within and across file systems, never over a name; uploads; stopped; a mount that needs a grant; with a Restart at every check', async () => {
    await attach();
    const run = async (inject: boolean): Promise<Record<string, unknown>> => {
      const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-ops-'));
      // On the disk before the mount: not read yet when an operation comes to it (a Restart even without injecting).
      mkdirSync(join(disk, 'pre', 'deep'), { recursive: true });
      writeFileSync(join(disk, 'pre', 'p.txt'), 'p');
      writeFileSync(join(disk, 'pre', 'deep', 'q.txt'), 'q');
      const mnt = `/mnt/ops-${inject}`;
      const src = `/root/ops-${inject}`;
      await box.mount(mnt, { type: 'directory', handle: fakeDirHandle(disk) }, { writable: 'always', git: false });
      await box.exec(`mkdir -p ${src}/tree/sub/empty ${src}/out && echo one > ${src}/tree/one.txt && echo two > ${src}/tree/sub/two.txt && ln -s one.txt ${src}/tree/link && echo solo > ${src}/solo.txt`);
      const changed: string[] = [];
      const ops = new Ops(direct(), (dirs) => changed.push(...dirs), engine);
      const counts = injectRestarts.count;
      injectRestarts.on = inject;
      const result: Record<string, unknown> = {};
      try {
        // Into the mount: a tree with a link and an empty directory, and a file; again: by free names.
        const sources = [{ path: `${src}/tree`, tree: true }, { path: `${src}/solo.txt`, tree: false }];
        let t = await ended(ops.transfer(sources, mnt, 'copy'));
        assert.deepEqual([t.state, t.error, t.done, t.total, t.made], ['done', undefined, 7, 7, [`${mnt}/tree`, `${mnt}/solo.txt`]]);
        t = await ended(ops.transfer(sources, mnt, 'copy'));
        assert.deepEqual([t.state, t.made], ['done', [`${mnt}/tree (2)`, `${mnt}/solo (2).txt`]]);
        // Beside itself: a copy by a free name; a move to where it is: nothing.
        t = await ended(ops.transfer([{ path: `${src}/solo.txt`, tree: false }], src, 'copy'));
        assert.deepEqual([t.state, t.made], ['done', [`${src}/solo (2).txt`]]);
        t = await ended(ops.transfer([{ path: `${src}/solo.txt`, tree: false }], src, 'move'));
        assert.deepEqual([t.state, t.made, t.total], ['done', [], 0]);
        // Out of the mount, what was on the disk before; a move within one file system is a rename, across two a copy and a removal.
        t = await ended(ops.transfer([{ path: `${mnt}/pre`, tree: true }], `${src}/out`, 'copy'));
        assert.deepEqual([t.state, t.error], ['done', undefined]);
        t = await ended(ops.transfer([{ path: `${mnt}/tree (2)`, tree: true }], `${mnt}/pre`, 'move'));
        assert.deepEqual([t.state, t.error, t.total, t.made], ['done', undefined, 0, [`${mnt}/pre/tree (2)`]]);
        t = await ended(ops.transfer([{ path: `${mnt}/pre`, tree: true }, { path: `${mnt}/solo (2).txt`, tree: false }], `${src}/out`, 'move'));
        assert.deepEqual([t.state, t.error, t.kind, t.made], ['done', undefined, 'move', [`${src}/out/pre (2)`, `${src}/out/solo (2).txt`]]);
        // From outside the box: a folder with what it holds (an empty one too), a file of three pieces and one as the browser gives it (a File); a name taken: a free one.
        const big = new Uint8Array((2 << 20) + 5).fill(7);
        const incoming: Outside[] = [
          { name: 'album', children: async () => [{ name: 'a.txt', file: async () => new Blob(['A']) }, { name: 'nested', children: async () => [{ name: 'empty', children: async () => [] }, { name: 'b.txt', file: async () => new Blob(['B']) }] }] },
          { name: 'big.bin', file: async () => new Blob([big]) },
          new File(['from outside'], 'solo.txt'),
        ];
        t = await ended(ops.upload(incoming, mnt));
        assert.deepEqual([t.state, t.error, t.done, t.total, t.made], ['done', undefined, 7, 7, [`${mnt}/album`, `${mnt}/big.bin`, `${mnt}/solo (2).txt`]]);
        assert.deepEqual([...readFileSync(join(disk, 'big.bin'))].every((b) => b === 7) && readFileSync(join(disk, 'big.bin')).byteLength, big.byteLength);
        t = await ended(ops.upload([{ name: 'a/b', file: async () => new Blob(['x']) }], mnt));
        assert.deepEqual([t.state, t.code], ['failed', 'EINVAL']);
        // Read back out, in pieces.
        const saved: [string, number][] = [];
        t = await ended(ops.download([{ path: `${mnt}/big.bin`, size: big.byteLength }, { path: `${mnt}/album/a.txt`, size: 1 }], (blob, name) => saved.push([name, blob.size])));
        assert.deepEqual([t.state, saved], ['done', [['big.bin', big.byteLength], ['a.txt', 1]]]);
        // A large file a piece at a time (the pieces are small here), in the box and to and from the mount: the same bytes,
        // the permission bits in the box; stopped between two pieces, the copy so far goes.
        const pieces = new Ops(direct(), () => {}, engine, 64 << 10);
        const large = new Uint8Array(300_000).map((_, i) => i % 253);
        await box.writeFile(`${src}/large.bin`, large);
        await box.chmod(`${src}/large.bin`, 0o700);
        const parts = new Set<number>();
        pieces.on((task) => parts.add(task.part));
        t = await ended(pieces.transfer([{ path: `${src}/large.bin`, tree: false }], `${src}/out`, 'copy'));
        assert.deepEqual([t.state, t.error, (await files.stat(`${src}/out/large.bin`)).mode], ['done', undefined, 0o700]);
        assert.ok(parts.size >= 5, `the progress of each piece: ${[...parts]}`);
        t = await ended(pieces.transfer([{ path: `${src}/out/large.bin`, tree: false }], mnt, 'move'));
        assert.deepEqual([t.state, t.error, Buffer.compare(readFileSync(join(disk, 'large.bin')), large)], ['done', undefined, 0]);
        await assert.rejects(files.stat(`${src}/out/large.bin`), code('ENOENT'));
        const stopper = new Ops(direct(), () => {}, engine, 64 << 10);
        stopper.on((task) => task.part > 0.3 && task.stop());
        t = await ended(stopper.transfer([{ path: `${mnt}/large.bin`, tree: false }], src, 'copy'));
        assert.deepEqual([t.state, (await files.list(src)).filter((e) => e.name.startsWith('large')).map((e) => e.name)], ['stopped', ['large.bin']], 'the copy so far is gone, its free name too');
        t = await ended(ops.remove([`${src}/large.bin`, `${mnt}/large.bin`]));
        assert.deepEqual([t.state, t.error], ['done', undefined]);
        // New things by free names; a rename never over a name.
        assert.equal(await ops.mkdir(mnt, 'New folder'), `${mnt}/New folder`);
        assert.equal(await ops.mkdir(mnt, 'New folder'), `${mnt}/New folder (2)`);
        assert.equal(await ops.create(mnt, 'New.txt'), `${mnt}/New.txt`);
        assert.equal(await ops.create(mnt, 'New.txt'), `${mnt}/New (2).txt`);
        assert.equal(await ops.rename(`${mnt}/New.txt`, 'named.txt'), `${mnt}/named.txt`);
        await assert.rejects(ops.rename(`${mnt}/named.txt`, 'big.bin'), code('EEXIST'));
        await assert.rejects(ops.rename(`${mnt}/named.txt`, 'a/b'), code('EINVAL'));
        // Removed, directories with all they hold.
        t = await ended(ops.remove([`${mnt}/tree`, `${mnt}/New folder (2)`, `${mnt}/New (2).txt`]));
        assert.deepEqual([t.state, t.error, t.done], ['done', undefined, 3]);
        assert.ok(changed.includes(mnt) && changed.includes(src));
        result.disk = (function walk(d: string, p = ''): string[] {
          return readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${p}${e.name}/`, ...walk(d, `${p}${e.name}/`)] : [`${p}${e.name} ${e.name === 'big.bin' ? 'big' : readFileSync(join(d, p, e.name), 'utf8')}`]));
        })(disk).sort();
        result.box = (await tree(src)).sort();
      } finally {
        injectRestarts.on = false;
      }
      if (inject) assert.ok(injectRestarts.count > counts, 'no restarts made');
      await box.unmount(mnt);
      rmSync(disk, { recursive: true, force: true });
      return result;
    };
    try {
      const plain = await run(false);
      const injected = await run(true);
      assert.deepEqual(injected.disk, plain.disk);
      assert.deepEqual(injected.box, plain.box);
      assert.deepEqual(plain.disk, ['New folder/', 'album/', 'album/a.txt A', 'album/nested/', 'album/nested/b.txt B', 'album/nested/empty/', 'big.bin big', 'named.txt ', 'solo (2).txt from outside', 'solo.txt solo\n']);
      assert.deepEqual(plain.box, [
        'out/', 'out/pre/', 'out/pre/deep/', 'out/pre/deep/q.txt q', 'out/pre/p.txt p',
        'out/pre (2)/', 'out/pre (2)/deep/', 'out/pre (2)/deep/q.txt q', 'out/pre (2)/p.txt p', 'out/pre (2)/tree (2)/', 'out/pre (2)/tree (2)/link -> one.txt', 'out/pre (2)/tree (2)/one.txt one\n', 'out/pre (2)/tree (2)/sub/', 'out/pre (2)/tree (2)/sub/empty/',
        'out/pre (2)/tree (2)/sub/two.txt two\n', 'out/solo (2).txt solo\n', 'solo (2).txt solo\n', 'solo.txt solo\n', 'tree/', 'tree/link -> one.txt', 'tree/one.txt one\n', 'tree/sub/', 'tree/sub/empty/', 'tree/sub/two.txt two\n',
      ].sort());

      // A mount whose changes need a grant: nothing goes in (EROFS), and the task says so; one that is read-only likewise.
      const ops = new Ops(files, () => {}, engine);
      for (const dest of ['/mnt/granted', '/mnt/ro']) {
        const t = await ended(ops.transfer([{ path: '/root/Desktop/a.txt', tree: false }], dest, 'copy'));
        assert.deepEqual([t.state, t.code, t.made], ['failed', 'EROFS', []], dest);
        const u = await ended(ops.upload([{ name: 'u.txt', file: async () => new Blob(['u']) }], dest));
        assert.deepEqual([u.state, u.code], ['failed', 'EROFS'], dest);
        await assert.rejects(ops.mkdir(dest, 'New folder'), code('EROFS'));
      }
      assert.deepEqual(readdirSync(join(host, 'granted')), []);
      // Stopped in the middle: what is done stays, the rest is not begun; a file half written goes.
      await box.exec('mkdir -p /root/many /root/many-out');
      for (let i = 0; i < 10; i++) await box.writeFile(`/root/many/f${i}`, String(i));
      const seen: number[] = [];
      const stopping = new Ops(files, () => {}, engine);
      stopping.on((t) => {
        seen.push(t.done);
        if (t.done === 4) t.stop();
      });
      const t = await ended(stopping.transfer([{ path: '/root/many', tree: true }], '/root/many-out', 'copy'));
      assert.equal(t.state, 'stopped');
      const copied = (await files.list('/root/many-out/many')).length;
      assert.ok(copied >= 3 && copied < 10, `stopped after ${copied} files`);
      let pieces = 0;
      const half = new Ops(files, () => {}, engine);
      half.on((task) => task.part > 0 && ++pieces === 1 && task.stop());
      const u = await ended(half.upload([{ name: 'half.bin', file: async () => new Blob([new Uint8Array(3 << 20)]) }], '/root/many-out'));
      assert.equal(u.state, 'stopped');
      assert.deepEqual((await files.list('/root/many-out')).map((e) => e.name), ['many'], 'what was written of the file is gone');
    } finally {
      await detach();
    }
  });

  /** The files as the display's call gives them, `page` entries a listing: a directory of more is one a listing does not say all of. */
  const paged = (page: number): ReturnType<typeof boxFiles> => boxFiles((op, ...args) => call(op, ...args), page);

  // Found in review (11-28), in a directory of more entries than one listing gives (10 000; 4 here): a file moved in
  // under a name the listing did not show replaced the one there, a rename onto such a name removed a file, and a copy
  // of one failed whole (EEXIST).
  it('a directory of more than one listing gives: what is moved, copied or dropped in gets a free name, a rename onto a name there is refused; nothing is written over', async () => {
    await attach();
    try {
      const names = Array.from({ length: 10 }, (_, i) => `f${i}`);
      await box.createDirectory('/root/over/in', { recursive: true });
      await box.createDirectory('/root/over/from');
      for (const n of names) await box.writeFile(`/root/over/in/${n}`, `old ${n}`);
      for (const n of ['f7', 'f8', 'f9']) await box.writeFile(`/root/over/from/${n}`, `new ${n}`);
      await box.writeFile('/mnt/open/f9', 'from the mount');
      assert.notEqual((await files.stat('/mnt/open')).dev, (await files.stat('/root/over/in')).dev, 'the mount is another file system');
      const few = paged(4);
      assert.deepEqual((await few.list('/root/over/in')).map((e) => e.name), ['f0', 'f1', 'f2', 'f3']);
      const ops = new Ops(few, () => {}, engine);
      // Moved in, within one file system (a rename) and from another (a copy and the removal); copied in; dropped in.
      let t = await ended(ops.transfer([{ path: '/root/over/from/f8', tree: false }], '/root/over/in', 'move'));
      assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/root/over/in/f8 (2)']]);
      t = await ended(ops.transfer([{ path: '/mnt/open/f9', tree: false }], '/root/over/in', 'move'));
      assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/root/over/in/f9 (2)']]);
      t = await ended(ops.transfer([{ path: '/root/over/from/f9', tree: false }], '/root/over/in', 'copy'));
      assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/root/over/in/f9 (3)']]);
      t = await ended(ops.upload([{ name: 'f7', file: async () => new Blob(['dropped']) }], '/root/over/in'));
      assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/root/over/in/f7 (2)']]);
      assert.deepEqual([await ops.mkdir('/root/over/in', 'f6'), await ops.create('/root/over/in', 'f5')], ['/root/over/in/f6 (2)', '/root/over/in/f5 (2)']);
      // A directory copied in under a name that is taken: its own files follow it to its free name.
      await box.createDirectory('/root/over/from/f4/deep', { recursive: true });
      await box.writeFile('/root/over/from/f4/deep/own', 'own');
      t = await ended(ops.transfer([{ path: '/root/over/from/f4', tree: true }], '/root/over/in', 'copy'));
      assert.deepEqual([t.state, t.error, t.made, await box.readFile('/root/over/in/f4 (2)/deep/own', 'utf-8'), await box.readFile('/root/over/in/f4', 'utf-8')], ['done', undefined, ['/root/over/in/f4 (2)'], 'own', 'old f4']);
      // Renamed onto a name there: refused, and both files are as they were.
      await assert.rejects(ops.rename('/root/over/in/f0', 'f9'), code('EEXIST'));
      assert.deepEqual(await tree('/root/over/in'), [
        ...names.slice(0, 5).map((n) => `${n} old ${n}`), 'f4 (2)/', 'f4 (2)/deep/', 'f4 (2)/deep/own own', 'f5 old f5', 'f5 (2) ', 'f6 old f6', 'f6 (2)/', 'f7 old f7', 'f7 (2) dropped', 'f8 old f8', 'f8 (2) new f8', 'f9 old f9', 'f9 (2) from the mount', 'f9 (3) new f9',
      ]);
      assert.deepEqual((await files.list('/root/over/from')).map((e) => e.name), ['f4', 'f7', 'f9'], 'what was moved is gone from where it was, what was copied is not');
      await assert.rejects(files.stat('/mnt/open/f9'), code('ENOENT'));
    } finally {
      await detach();
    }
  });

  // Found in review (11-28): a directory of more entries than one listing gives, moved to another file system, arrived
  // without those the listing did not say, and was removed where it was: the rest were lost.
  it('a directory of more than one listing gives goes to another file system whole; a move removes it only once all of it is copied', async () => {
    await attach();
    try {
      const disk = join(host, 'open');
      const walk = (d: string, p = ''): string[] => readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${p}${e.name}/`, ...walk(d, `${p}${e.name}/`)] : [`${p}${e.name} ${readFileSync(join(d, p, e.name), 'utf8')}`])).sort();
      const fill = async (dir: string): Promise<void> => {
        await box.createDirectory(`${dir}/sub`, { recursive: true });
        for (let i = 0; i < 10; i++) await box.writeFile(`${dir}/f${i}`, `f${i}`);
        for (let i = 0; i < 6; i++) await box.writeFile(`${dir}/sub/g${i}`, `g${i}`);
      };
      const whole = [...Array.from({ length: 10 }, (_, i) => `f${i} f${i}`), 'sub/', ...Array.from({ length: 6 }, (_, i) => `sub/g${i} g${i}`)];
      await fill('/root/wide');
      assert.notEqual((await files.stat('/mnt/open')).dev, (await files.stat('/root/wide')).dev, 'the mount is another file system');
      const ops = new Ops(paged(4), () => {}, engine);
      let t = await ended(ops.transfer([{ path: '/root/wide', tree: true }], '/mnt/open', 'copy'));
      assert.deepEqual([t.state, t.error, t.done, t.total], ['done', undefined, 18, 18]);
      assert.deepEqual(walk(join(disk, 'wide')), whole);
      t = await ended(ops.transfer([{ path: '/root/wide', tree: true }], '/mnt/open', 'move'));
      assert.deepEqual([t.state, t.error, t.made], ['done', undefined, ['/mnt/open/wide (2)']]);
      assert.deepEqual(walk(join(disk, 'wide (2)')), whole);
      await assert.rejects(files.stat('/root/wide'), code('ENOENT'));
      // And back, out of the mount (a Restart at every check of the storage).
      injectRestarts.on = true;
      try {
        t = await ended(new Ops(boxFiles((_files, op, ...args) => Promise.resolve(restarting(() => new PageFiles(kernel).call(op, args))), 4), () => {}, engine).transfer([{ path: '/mnt/open/wide (2)', tree: true }], '/root', 'move'));
      } finally {
        injectRestarts.on = false;
      }
      assert.deepEqual([t.state, t.error, t.made, readdirSync(disk).includes('wide (2)')], ['done', undefined, ['/root/wide (2)'], false]);
      assert.deepEqual(await tree('/root/wide (2)'), whole);
      // One file of it cannot go there (the storage takes no such name): the move fails at it, and the directory is whole where it was.
      await fill('/root/stays');
      await box.writeFile('/root/stays/f5\\x', 'refused');
      t = await ended(ops.transfer([{ path: '/root/stays', tree: true }], '/mnt/open', 'move'));
      assert.deepEqual([t.state, t.code], ['failed', 'EINVAL']);
      assert.deepEqual((await tree('/root/stays')).sort(), [...whole, 'f5\\x refused'].sort());
      assert.ok(readdirSync(join(disk, 'stays')).length < 11, 'what was copied before it stays, and is not all');
      // Said: the source is whole, and where the unfinished copy is, with how much of it there is (left, not removed).
      assert.deepEqual(t.unfinished, { from: '/root/stays', path: '/mnt/open/stays', items: walk(join(disk, 'stays')).length });
      const said = (lang: string): string => fillWords(opWords(lang).unfinished, { name: nameOf(t.unfinished!.from), dir: t.unfinished!.path, n: t.unfinished!.items });
      assert.deepEqual([said('zh'), said('en')], ['“stays”原样留在原处；/mnt/open/stays 里是没做完的一份（已复制 6 项）。', '“stays” is whole where it was; /mnt/open/stays holds an unfinished copy of it (6 items copied).']);
    } finally {
      await detach();
    }
  });

  // Found in review (11-28): two files cut on a read-only mount and pasted where they can be written were both copied,
  // could not be removed where they were (EROFS), and the task failed, with the clipboard emptied as it began.
  it('what is cut where nothing can be removed (a read-only mount, one that needs a grant) is copied when pasted, and the task says what it left; the clipboard is emptied once it is done', async () => {
    await attach();
    const disks = ['ro', 'grant'].map((n) => mkdtempSync(join(tmpdir(), `h5box-shellfiles-${n}-`)));
    try {
      for (const d of disks) {
        writeFileSync(join(d, 'a.txt'), 'a');
        mkdirSync(join(d, 'dir'));
        writeFileSync(join(d, 'dir', 'b.txt'), 'b');
      }
      await box.mount('/mnt/cut-ro', { type: 'directory', handle: fakeDirHandle(disks[0]) }, { readOnly: true, git: false });
      await box.mount('/mnt/cut-grant', { type: 'directory', handle: fakeDirHandle(disks[1]) }, { writable: 'granted', git: false });
      assert.deepEqual(await Promise.all(['/mnt/cut-ro', '/mnt/cut-grant', '/mnt/open', '/root'].map((d) => files.writable(d))), [false, false, true, true]);
      const ops = new Ops(files, () => {}, engine);
      for (const [i, mnt] of ['/mnt/cut-ro', '/mnt/cut-grant'].entries()) {
        const to = `/root/pasted-${i}`;
        await box.createDirectory(to);
        ops.clip.set([{ path: `${mnt}/a.txt`, tree: false }, { path: `${mnt}/dir`, tree: true }], true);
        const t = ops.paste(to)!;
        assert.equal(ops.clip.has(`${mnt}/a.txt`), true, 'cut until it is done');
        await t.over;
        assert.deepEqual([t.state, t.error, t.kept, t.made, t.finished], ['done', undefined, [`${mnt}/a.txt`, `${mnt}/dir`], [`${to}/a.txt`, `${to}/dir`], 2], mnt);
        assert.deepEqual(await tree(to), ['a.txt a', 'dir/', 'dir/b.txt b'], mnt);
        assert.deepEqual([readdirSync(disks[i]).sort(), readdirSync(join(disks[i], 'dir'))], [['a.txt', 'dir'], ['b.txt']], 'where they were, as they were');
        assert.deepEqual([ops.clip.sources, ops.clip.cut], [[], false]);
      }
      // From a mount that can be changed, the same paste moves.
      await box.writeFile('/mnt/open/goes.txt', 'goes');
      ops.clip.set([{ path: '/mnt/open/goes.txt', tree: false }], true);
      const t = await ended(ops.paste('/root/pasted-0')!);
      assert.deepEqual([t.state, t.kept, readdirSync(join(host, 'open')).includes('goes.txt')], ['done', [], false]);
    } finally {
      for (const m of ['/mnt/cut-ro', '/mnt/cut-grant']) await box.unmount(m).catch(() => {});
      for (const d of disks) rmSync(d, { recursive: true, force: true });
      await detach();
    }
  });

  // Found in review (11-28): /root/treelink leads to /root/tree, and /root/tree copied to /root/treelink/sub went into
  // its own subdirectory: "not into itself" compared the paths as written.
  it('a directory goes neither into itself nor into what it holds, whatever symbolic links lead there; moved to where it is by another path, it stays', async () => {
    await attach();
    try {
      await box.exec('mkdir -p /root/self/tree/sub/deeper /root/self/other && echo f > /root/self/tree/f && ln -s tree /root/self/treelink && ln -s /root/self/treelink/sub /root/self/other/abs && ln -s ../tree/sub/deeper /root/self/other/rel');
      const before = await tree('/root/self');
      const ops = new Ops(files, () => {}, engine);
      for (const dest of ['/root/self/treelink', '/root/self/treelink/sub', '/root/self/other/abs', '/root/self/other/rel', '/root/self/other/abs/deeper/../..']) {
        for (const how of ['copy', 'move'] as const) {
          const t = await ended(ops.transfer([{ path: '/root/self/tree', tree: true }], dest, how));
          assert.deepEqual([t.state, t.code, t.made], ['failed', 'EINVAL', []], `${how} into ${dest}`);
        }
      }
      assert.deepEqual(await tree('/root/self'), before, 'nothing was made');
      // Its file, moved to the directory it is in by the link: nothing to do; copied there: beside itself.
      let t = await ended(ops.transfer([{ path: '/root/self/tree/f', tree: false }], '/root/self/treelink', 'move'));
      assert.deepEqual([t.state, t.made, await tree('/root/self')], ['done', [], before]);
      t = await ended(ops.transfer([{ path: '/root/self/tree/f', tree: false }], '/root/self/treelink', 'copy'));
      assert.deepEqual([t.state, t.made], ['done', ['/root/self/treelink/f (2)']]);
      // A directory beside the link's target is no part of it: it goes in. And the link itself is a link: it goes where it likes, as one.
      t = await ended(ops.transfer([{ path: '/root/self/other', tree: true }, { path: '/root/self/treelink', tree: false }], '/root/self/treelink/sub', 'copy'));
      assert.deepEqual([t.state, t.error, (await tree('/root/self/tree/sub')).sort()], ['done', undefined, ['deeper/', 'other/', 'other/abs -> /root/self/treelink/sub', 'other/rel -> ../tree/sub/deeper', 'treelink -> tree']]);
    } finally {
      await detach();
    }
  });

  // Found in review (11-28): a copy whose first piece failed (the box's storage full) left the file it had made, cut
  // short, under the name it was given; again, a "name (2)" of none; an upload the same, empty.
  it('a copy or an upload that fails in its first piece leaves nothing where it was going, and tries the same name again', async () => {
    const small = bootH5Box({ limits: { fsBytes: 3 << 20 } });
    const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-full-'));
    try {
      writeFileSync(join(disk, 'big.bin'), Buffer.alloc(6 << 20, 7));
      await small.box.createDirectory('/mnt', { recursive: true });
      await small.box.mount('/mnt/src', { type: 'directory', handle: fakeDirHandle(disk) }, { writable: 'always', git: false });
      await small.box.createDirectory('/root/full', { recursive: true });
      const pf = new PageFiles(small.kernel);
      const sf = boxFiles((_files, op, ...args) => Promise.resolve(restarting(() => pf.call(op, args))));
      const ops = new Ops(sf, () => {}, engine);
      for (let i = 0; i < 2; i++) {
        const t = await ended(ops.transfer([{ path: '/mnt/src/big.bin', tree: false }], '/root/full', 'copy'));
        assert.deepEqual([t.state, t.code, t.made, await sf.list('/root/full')], ['failed', 'ENOSPC', [], []], `copy ${i}`);
      }
      const t = await ended(ops.upload([{ name: 'up.bin', file: async () => new Blob([new Uint8Array(6 << 20)]) }], '/root/full'));
      assert.deepEqual([t.state, t.code, await sf.list('/root/full')], ['failed', 'ENOSPC', []], 'upload');
    } finally {
      await small.box.shutdown();
      rmSync(disk, { recursive: true, force: true });
    }
  });

  // Found in review (11-28): an entry the box could not say anything of (its path 4096 or longer) was left out of the
  // listing, and a copy of its directory said it was done without it.
  it('an entry that cannot be read is in the listing, said so, and fails a copy by its name', async () => {
    const seg = 'd'.repeat(250);
    const deep = `/root/deep/${Array.from({ length: 16 }, () => seg).join('/')}`;
    const long = 'L'.repeat(254);
    const r = await box.exec(`mkdir -p ${deep} && cd ${deep} && echo s > short && echo l > ${long}`);
    assert.equal(r.exitCode, 0);
    const files = direct();
    const list = await files.list(deep);
    assert.deepEqual(list.map((e) => [e.name.slice(0, 5), e.error]), [['LLLLL', 'ENAMETOOLONG'], ['short', undefined]]);
    await box.createDirectory('/root/deep-copy');
    const t = await ended(new Ops(files, () => {}, engine).transfer([{ path: deep, tree: true }], '/root/deep-copy', 'copy'));
    assert.deepEqual([t.state, t.code], ['failed', 'ENAMETOOLONG']);
    assert.ok(String(t.error).includes(long), String(t.error));
    await box.exec('rm -rf /root/deep /root/deep-copy');
  });

  // Found in review (11-28): a directory mounted twice (or it and a directory in it), its folder moved into its own
  // subdirectory by the other mount's path: copied into itself, then removed where it was, with the copy in it: all lost.
  it('a directory goes neither into itself nor into what it holds by the path of another mount of it', async () => {
    const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-twice-'));
    const walk = (d: string, p = ''): string[] => readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [`${p}${e.name}/`, ...walk(d, `${p}${e.name}/`)] : [`${p}${e.name} ${readFileSync(join(d, p, e.name), 'utf8')}`])).sort();
    const mounts = ['/mnt/twice-a', '/mnt/twice-b', '/mnt/twice-proj'];
    try {
      mkdirSync(join(disk, 'proj', 'sub'), { recursive: true });
      writeFileSync(join(disk, 'proj', 'a.txt'), 'a');
      writeFileSync(join(disk, 'proj', 'sub', 'b.txt'), 'b');
      const whole = walk(disk);
      await box.mount(mounts[0], { type: 'directory', handle: fakeDirHandle(disk) }, { writable: 'always', git: false });
      await box.mount(mounts[1], { type: 'directory', handle: fakeDirHandle(disk) }, { writable: 'always', git: false });
      await box.mount(mounts[2], { type: 'directory', handle: fakeDirHandle(join(disk, 'proj')) }, { writable: 'always', git: false });
      const files = direct();
      const ops = new Ops(files, () => {}, engine);
      for (const dest of ['/mnt/twice-b/proj', '/mnt/twice-b/proj/sub', '/mnt/twice-proj', '/mnt/twice-proj/sub']) {
        for (const how of ['move', 'copy'] as const) {
          const t = await ended(ops.transfer([{ path: '/mnt/twice-a/proj', tree: true }], dest, how));
          assert.deepEqual([t.state, t.code, t.made], ['failed', 'EINVAL', []], `${how} into ${dest}`);
          assert.deepEqual(walk(disk), whole, `${how} into ${dest}: nothing made, nothing gone`);
        }
      }
      // Its file moved to the directory it is in by the other mount's path: nothing to do.
      const t = await ended(ops.transfer([{ path: '/mnt/twice-a/proj/a.txt', tree: false }], '/mnt/twice-proj', 'move'));
      assert.deepEqual([t.state, t.made, walk(disk)], ['done', [], whole]);
    } finally {
      for (const m of mounts) await box.unmount(m).catch(() => {});
      rmSync(disk, { recursive: true, force: true });
    }
  });

  // Found in review (11-28): a directory moved to another file system was removed where it was with all it held by
  // then: a file written into it while it was copied went with it, never copied.
  it('a move to another file system removes only what it copied, as it copied it: what came or changed meanwhile stays, and the task says so', async () => {
    await attach();
    try {
      await moveWhileWritten();
    } finally {
      await detach();
    }
  });
  const moveWhileWritten = async (): Promise<void> => {
    await box.exec('mkdir -p /root/live && echo f0 > /root/live/f0 && echo f1 > /root/live/f1 && echo f2 > /root/live/f2');
    assert.notEqual((await files.stat('/mnt/open')).dev, (await files.stat('/root/live')).dev);
    const plain = direct();
    let once = false;
    const hooked: typeof plain = {
      ...plain,
      async copy(from, to, offset, length) {
        const r = await plain.copy(from, to, offset, length);
        // Once f1 is copied: f0, copied before it, is written again, and a file comes that the move never saw.
        if (from.endsWith('/f1') && !once) {
          once = true;
          await box.exec('echo again >> /root/live/f0 && echo late > /root/live/late.txt');
        }
        return r;
      },
    };
    const t = await ended(new Ops(hooked, () => {}, engine).transfer([{ path: '/root/live', tree: true }], '/mnt/open', 'move'));
    assert.equal(t.state, 'failed');
    assert.ok(String(t.error).includes('/root/live/f0') && String(t.error).includes('/root/live/late.txt'), String(t.error));
    assert.deepEqual(await tree('/root/live'), ['f0 f0\nagain\n', 'late.txt late\n'], 'what changed or came stays where it was');
    assert.deepEqual(await tree('/mnt/open/live'), ['f0 f0\n', 'f1 f1\n', 'f2 f2\n'], 'what was copied is there');
    await box.exec('rm -rf /root/live /mnt/open/live');
  };

  // Found in review (11-28): a file on a directory mount just written in the box, moved away at once, was taken for
  // one changed meanwhile and left (ESTALE): its time was the box's clock as it was copied, the storage's own once
  // written back. Only what changes its content is a change.
  it('a move to another file system of what was just written on a directory mount: its time from the storage after it was copied is no change', async () => {
    const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-fresh-'));
    try {
      // Its writing back takes a while (a browser's directory handle: some tens of milliseconds), until the copy is under
      // way; the storage's time (whole milliseconds, of its own clock) then takes the place of the box's.
      let hold: Promise<void> = Promise.resolve();
      let release = (): void => {};
      await box.mount('/mnt/fresh', { type: 'directory', handle: fakeDirHandle(disk, { closing: () => hold }) }, { writable: 'always', git: false });
      const files = direct();
      for (let i = 0; i < 5; i++) {
        await box.exec(`mkdir -p /mnt/fresh/d${i} && echo one > /mnt/fresh/d${i}/f`);
        hold = new Promise((r) => (release = r));
        await box.exec(`echo two >> /mnt/fresh/d${i}/f`);
        // The move's copy of it begins while the append is written back (what it takes of the file is taken as it
        // begins), and the writing back ends then.
        const plain = files.copy;
        const t = await ended(new Ops({ ...files, copy: (...a) => { const r = plain(...a); release(); return r; } }, () => {}, engine).transfer([{ path: `/mnt/fresh/d${i}`, tree: true }], '/root', 'move'));
        assert.deepEqual([t.state, t.error, readdirSync(disk).includes(`d${i}`), await box.readFile(`/root/d${i}/f`, 'utf-8')], ['done', undefined, false, 'one\ntwo\n'], `move ${i}`);
        await box.exec(`rm -rf /root/d${i}`);
      }
    } finally {
      await box.unmount('/mnt/fresh').catch(() => {});
      rmSync(disk, { recursive: true, force: true });
    }
  });

  // A mount of a directory that the box cannot tell is mounted elsewhere too (a handle without isSameEntry() and
  // resolve()): "not into itself" cannot see it; moved into itself, nothing is lost all the same.
  it('a directory moved into itself by the path of a mount not known to be of it: the task fails, and every file is still somewhere', async () => {
    const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-unknown-'));
    const walk = (d: string, p = ''): string[] => readdirSync(join(d, p), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d, `${p}${e.name}/`) : [`${e.name} ${readFileSync(join(d, p, e.name), 'utf8')}`]));
    try {
      mkdirSync(join(disk, 'proj', 'sub'), { recursive: true });
      writeFileSync(join(disk, 'proj', 'a.txt'), 'a');
      writeFileSync(join(disk, 'proj', 'sub', 'b.txt'), 'b');
      await box.mount('/mnt/unknown-a', { type: 'directory', handle: fakeDirHandle(disk, { noSame: true }) }, { writable: 'always', git: false });
      await box.mount('/mnt/unknown-b', { type: 'directory', handle: fakeDirHandle(disk, { noSame: true }) }, { writable: 'always', git: false });
      const files = direct();
      assert.notEqual((await files.stat('/mnt/unknown-a')).dev, (await files.stat('/mnt/unknown-b')).dev, 'two file systems to the box');
      const t = await ended(new Ops(files, () => {}, engine).transfer([{ path: '/mnt/unknown-a/proj', tree: true }], '/mnt/unknown-b/proj/sub', 'move'));
      assert.equal(t.state, 'failed');
      const left = walk(disk).sort();
      for (const f of ['a.txt a', 'b.txt b']) assert.ok(left.includes(f), `${f} is somewhere: ${JSON.stringify(left)}`);
    } finally {
      for (const m of ['/mnt/unknown-a', '/mnt/unknown-b']) await box.unmount(m).catch(() => {});
      rmSync(disk, { recursive: true, force: true });
    }
  });

  it('a directory of 5000 entries on a mount lists whole, with a Restart at every check; one of more than 10 000 is cut at 10 000', async () => {
    await attach();
    const disk = mkdtempSync(join(tmpdir(), 'h5box-shellfiles-many-'));
    try {
      for (let i = 0; i < 5000; i++) writeFileSync(join(disk, `f${String(i).padStart(4, '0')}.txt`), '');
      mkdirSync(join(disk, 'dir'));
      await box.mount('/mnt/many', { type: 'directory', handle: fakeDirHandle(disk) }, { writable: 'always', git: false });
      const list = async (inject: boolean): Promise<{ n: number; dirs: string[]; ms: number }> => {
        const before = injectRestarts.count;
        injectRestarts.on = inject;
        try {
          const t0 = performance.now();
          const entries = await direct().list('/mnt/many');
          if (inject) assert.ok(injectRestarts.count - before > 5000, `a Restart for each entry: ${injectRestarts.count - before}`);
          return { n: entries.length, dirs: entries.filter((e) => e.type === 'directory').map((e) => e.name), ms: Math.round(performance.now() - t0) };
        } finally {
          injectRestarts.on = false;
        }
      };
      const plain = await list(false);
      const injected = await list(true);
      assert.deepEqual([plain.n, plain.dirs, injected.n, injected.dirs], [5001, ['dir'], 5001, ['dir']]);
      console.log(`    5001 entries of a directory mount listed in ${plain.ms} ms; with a Restart at every check ${injected.ms} ms`);
      await box.unmount('/mnt/many');
      // In the box's memory: more than the most a listing gives.
      await box.createDirectory('/root/huge');
      for (let i = 0; i < 10050; i += 50) await Promise.all(Array.from({ length: 50 }, (_, k) => box.writeFile(`/root/huge/f${i + k}`, '')));
      const t0 = performance.now();
      const huge = await files.list('/root/huge');
      console.log(`    a directory of 10 050 files: ${huge.length} entries listed in ${Math.round(performance.now() - t0)} ms`);
      assert.equal(huge.length, 10000);
    } finally {
      await detach();
      rmSync(disk, { recursive: true, force: true });
    }
  });

  it("the file of where the desktop's icons are: written whole beside it and renamed over it, through no link; read back as written; a bad one read as none", async () => {
    const { save } = await import('../../src/display/files/place.ts');
    const { SPOTS, SPOTS_MAX, spotsOf } = await import('../../src/display/files/spots.ts');
    const files = direct();
    const text = (path: string): Promise<string> => box.readFile(path, 'utf-8').catch(() => '');
    const names = async (dir: string): Promise<string[]> => (await files.list(dir)).map((e) => e.name).sort();
    await box.exec('rm -rf /root/.config /root/elsewhere && mkdir -p /root/elsewhere');
    // Made with its directories (the user's alone), and read back.
    await save(files, '{"version":1,"files":{"a.txt":[2,3]}}');
    assert.equal(await text(SPOTS), '{"version":1,"files":{"a.txt":[2,3]}}');
    assert.deepEqual([...spotsOf((await files.load(SPOTS, SPOTS_MAX)).data)], [['a.txt', [2, 3]]]);
    assert.equal((await files.stat('/root/.config/h5box')).mode & 0o777, 0o700);
    // Over what is there: a stale file beside it (a write cut short) goes; nothing else is left beside it.
    await box.writeFile(`${SPOTS}.new`, 'stale');
    await save(files, '{"version":1}');
    assert.equal(await text(SPOTS), '{"version":1}');
    assert.deepEqual(await names('/root/.config/h5box'), ['desktop.json']);
    // A link where the file is: replaced by the file, what it pointed to not written.
    await box.exec(`echo kept > /root/elsewhere/target && rm ${SPOTS} && ln -s /root/elsewhere/target ${SPOTS}`);
    await save(files, '{"version":1,"files":{}}');
    assert.equal((await files.stat(SPOTS, true)).type, 'file');
    assert.equal(await text('/root/elsewhere/target'), 'kept\n');
    // A link where its directory is: nothing written anywhere (ENOTDIR).
    await box.exec('rm -rf /root/.config/h5box && ln -s /root/elsewhere /root/.config/h5box');
    await assert.rejects(save(files, '{"version":1}'), code('ENOTDIR'));
    assert.deepEqual(await names('/root/elsewhere'), ['target']);
    // Too large to be read whole: as none (the desktop's load fails, EFBIG).
    await box.exec('rm /root/.config/h5box && mkdir /root/.config/h5box');
    await box.writeFile(SPOTS, new Uint8Array(SPOTS_MAX + 1).fill(32));
    await assert.rejects(files.load(SPOTS, SPOTS_MAX), code('EFBIG'));
    await box.exec('rm -rf /root/.config /root/elsewhere');
  });
});
