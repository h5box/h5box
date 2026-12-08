// The box's applications (docs/desktop.md) under Node, headless: box.display.apps(), icon(), launch(), onApps() over
// desktop entries in a real box; windows that know their application (by the launched process, by app_id); a
// launch that quits before its window; the desktop of a new home from /etc/skel, on a volume mounted before or after
// enable(), a launcher deleted staying deleted in the next box, and one whose entry is gone (off the desktop, in a file
// window, back with its entry); the image's entries and icons (mkrootfs's desktopEntries); foot's, WordCraft's and
// GridCraft's entries and icons (h5box's own), in the program package.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { boxFiles } from '../../src/display/files/client.ts';
import { itemsOf, onDesk, type Listing } from '../../src/display/files/model.ts';
import type { ToPage } from '../../src/display/screen.ts';
import { displayCall } from '../../src/kernel/display.ts';
import { dropStorage } from '../../src/kernel/service.ts';
import { bootH5Box, hostDirVolumeStore, type AppInfo, type H5Box, type WindowInfo } from '../../src/node/index.ts';
import { restarting } from '../../src/shared/errno.ts';
import { WAYLAND_CLIENT_PY } from './display-cases.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';
import { cachedRootfsImage } from './image-cache.ts';

const entry = (keys: Record<string, string>): string => `[Desktop Entry]\n${Object.entries({ Type: 'Application', ...keys }).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
const code = (c: string) => (err: unknown): boolean => (err as { code?: string }).code === c;

async function until<T>(what: string, get: () => Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  for (const end = performance.now() + ms; ; await new Promise((r) => setTimeout(r, 20))) {
    const v = await get();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
  }
}

const PY = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));

describe('applications in the demo image', { skip: !PY && 'needs python3 (demo/apps)' }, () => {
  let box: H5Box;
  const logs: string[] = [];
  before(async () => {
    ({ box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }));
    await box.mountImage(await rootfsImage());
    await box.writeFile('/tmp/wl.py', WAYLAND_CLIENT_PY);
    await box.writeFile('/usr/share/applications/org.example.Py.desktop', entry({ Name: 'Python client', 'Name[zh_CN]': 'Python 客户', Exec: 'python3 /tmp/wl.py py org.example.other 120 80 ff0000', Icon: 'sdl3-demo' }));
    await box.writeFile('/usr/local/share/applications/wm.desktop', entry({ Name: 'By WM class', Exec: 'python3 /tmp/wl.py wm org.example.wm 100 60 00ff00', StartupWMClass: 'org.example.wm' }));
    await box.writeFile('/usr/share/applications/quits.desktop', entry({ Name: 'Quits', Exec: 'sh -c "echo something went wrong >&2; exit 3"' }));
    await box.writeFile('/usr/share/applications/top.desktop', entry({ Name: 'Top', Exec: 'top', Terminal: 'true' }));
    await box.writeFile('/usr/share/applications/site.desktop', entry({ Type: 'Link', Name: 'Site', URL: 'https://example.com/' }));
    await box.writeFile('/usr/share/applications/page.desktop', entry({ Type: 'Link', Name: 'Page', URL: 'http://localhost:8123/' }));
  });
  after(() => box?.shutdown());

  it('says ENODEV before enable()', async () => {
    await assert.rejects(box.display.apps(), code('ENODEV'));
    await assert.rejects(box.display.launch('x.desktop'), code('ENODEV'));
  });

  it('lists the entries, localized, the package\'s with them; the new home\'s desktop from /etc/skel', async () => {
    await box.display.enable();
    const t0 = performance.now();
    const apps = await box.display.apps({ lang: 'zh-CN' });
    const ms = performance.now() - t0;
    const py = apps.find((a) => a.id === 'org.example.Py.desktop');
    assert.deepEqual(py, { id: 'org.example.Py.desktop', type: 'Application', name: 'Python 客户', icon: 'sdl3-demo', exec: 'python3 /tmp/wl.py py org.example.other 120 80 ff0000', categories: [], mimeTypes: [], file: '/usr/share/applications/org.example.Py.desktop' });
    assert.ok(apps.some((a) => a.id === 'wm.desktop' && a.startupWMClass === 'org.example.wm'));
    assert.ok(apps.some((a) => a.id === 'site.desktop' && a.type === 'Link' && a.url === 'https://example.com/'));
    // Named-only programs' entries are not in an image of every file.
    assert.ok(!apps.some((a) => a.id === 'foot.desktop' || a.id === 'lvgl-demo.desktop'));
    if (existsSync(join(APPS_DIR, 'sdl3-demo.desktop'))) {
      const sdl = apps.find((a) => a.id === 'sdl3-demo.desktop');
      assert.equal(sdl?.name, 'SDL3 演示');
      assert.ok(apps.some((a) => a.id === '/root/Desktop/sdl3-demo.desktop' && a.desktop), 'the default launcher');
      assert.equal((await box.exec('readlink /root/Desktop/sdl3-demo.desktop')).stdout, '/usr/share/applications/sdl3-demo.desktop\n');
      const icon = await box.display.icon('sdl3-demo.desktop', { size: 64 });
      assert.equal(icon?.type, 'image/svg+xml');
    }
    console.log(`  apps(): ${apps.length} applications in ${ms.toFixed(1)} ms`);
  });

  it('launches: the window is the application\'s by its process; another by its app_id', async () => {
    const pid = await box.display.launch('org.example.Py.desktop');
    const w = await until('the launched window', async () => (await box.display.windows()).find((x) => x.pid === pid));
    assert.deepEqual([w.title, w.appId, w.app], ['py', 'org.example.other', 'org.example.Py.desktop']);
    // Started otherwise (not by launch()): known by its app_id, as StartupWMClass says.
    const other = box.run('/usr/bin/python3', ['/tmp/wl.py', 'wm2', 'org.example.wm', '90', '50', '0000ff']);
    const opid = await other.started;
    const w2 = await until('the other window', async () => (await box.display.windows()).find((x) => x.pid === opid));
    assert.equal(w2.app, 'wm.desktop');
    // One of no application: no app.
    const third = box.run('/usr/bin/python3', ['/tmp/wl.py', 'none', 'org.example.none', '90', '50', '0000ff']);
    const tpid = await third.started;
    const w3 = await until('the third window', async () => (await box.display.windows()).find((x) => x.pid === tpid));
    assert.equal('app' in w3, false);
    for (const x of [w, w2, w3]) await box.display.close(x.id);
    await until('the windows gone', async () => (await box.display.windows()).length === 0);
  });

  it("takes an agent's launch and started() (source 'agent'; what they change shows on a page alone); EINVAL for other sources", async () => {
    const pid = await box.display.launch('org.example.Py.desktop', { source: 'agent' });
    const w = await until('the launched window', async () => (await box.display.windows()).find((x) => x.pid === pid));
    // Headless there is no user: on top with the keyboard, as any.
    assert.deepEqual([w.app, w.focused], ['org.example.Py.desktop', true]);
    await box.display.started(pid, { source: 'agent' });
    // A process that is no more: nothing to say.
    await box.display.started(99999, { source: 'agent' });
    await assert.rejects(box.display.launch('org.example.Py.desktop', { source: 'robot' as never }), code('EINVAL'));
    await assert.rejects(box.display.started(pid, {} as never), code('EINVAL'));
    await assert.rejects(box.display.started(0, { source: 'agent' }), code('EINVAL'));
    await box.display.close(w.id);
    await until('the window gone', async () => (await box.display.windows()).length === 0);
  });

  it('says why a launched program quit before it showed a window; errors for what cannot be launched', async () => {
    const pid = await box.display.launch('quits.desktop');
    const line = await until('the log line', async () => logs.find((l) => l.includes(`quits.desktop (process ${pid}) quit before it showed a window`)));
    assert.match(line, /exit code 3: something went wrong$/);
    await assert.rejects(box.display.launch('top.desktop'), (err: Error & { code?: string }) => err.code === 'ENOENT' && /Terminal=true\), and the box has no foot/.test(err.message));
    // A Link: a page of the box's own server opens in a web window, which needs a page (docs/desktop.md 网页窗口); no other address.
    await assert.rejects(box.display.launch('site.desktop'), (err: Error & { code?: string }) => err.code === 'EOPNOTSUPP' && /pages of the box's own servers only/.test(err.message));
    await assert.rejects(box.display.launch('page.desktop'), (err: Error & { code?: string }) => err.code === 'EOPNOTSUPP' && /needs the display on a page/.test(err.message));
    assert.ok((await box.display.windows()).every((w) => !('kind' in w)), "the clients' windows have no kind");
    await assert.rejects(box.display.launch('nothing.desktop'), code('ENOENT'));
    await assert.rejects(box.display.launch('org.example.Py.desktop', { files: ['/tmp/wl.py'] }), code('EINVAL'));
    await assert.rejects(box.display.icon('sdl3-demo', { size: 0 }), code('EINVAL'));
    assert.equal(await box.display.icon('no-such-icon'), null);
  });

  it('tells of changes once they settle, merged; a mount over the home is one', async () => {
    const seen: AppInfo[][] = [];
    const stop = box.display.onApps((apps) => seen.push(apps), { lang: 'zh-CN' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(seen.length, 0, 'none on subscribing');
    await box.writeFile('/root/.local/share/applications/a.desktop', entry({ Name: 'A', Exec: 'true' }));
    await box.writeFile('/root/.local/share/applications/b.desktop', entry({ Name: 'B', Exec: 'true' }));
    await until('a change', async () => seen.length > 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(seen.length, 1, 'two files, one change');
    assert.ok(seen[0].some((a) => a.id === 'a.desktop') && seen[0].some((a) => a.id === 'b.desktop'));
    // A launcher put on the desktop.
    await box.exec('cp /usr/share/applications/org.example.Py.desktop /root/Desktop/py.desktop');
    await until('the launcher', async () => seen.at(-1)!.some((a) => a.id === '/root/Desktop/py.desktop' && a.name === 'Python 客户'));
    // A tmpfs over the home: its desktop goes (and a new one comes from /etc/skel).
    const n = seen.length;
    await box.exec('mount -t tmpfs none /root');
    await until('the mount', async () => seen.length > n && !seen.at(-1)!.some((a) => a.id === '/root/Desktop/py.desktop'));
    stop();
    await box.exec('umount /root');
  });
});

describe('the desktop of a home on a volume', { skip: !hasApp('busybox') && 'needs BusyBox (demo/apps)' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'h5box-desktop-'));
  const boxes: H5Box[] = [];
  let image: Uint8Array;
  before(async () => {
    image = await cachedRootfsImage({
      label: 'desktop-vol',
      appsDir: APPS_DIR,
      programs: ['busybox'],
      extraEntries: [
        { path: '/usr/share/applications/one.desktop', data: entry({ Name: 'One', Exec: 'true' }), mode: 0o644 },
        { path: '/usr/share/applications/two.desktop', data: entry({ Name: 'Two', Exec: 'true' }), mode: 0o644 },
        { path: '/etc/skel/Desktop/one.desktop', type: 'symlink', target: '/usr/share/applications/one.desktop' },
        { path: '/etc/skel/Desktop/two.desktop', type: 'symlink', target: '/usr/share/applications/two.desktop' },
      ],
    });
  });
  after(async () => {
    await Promise.all(boxes.map((b) => b.shutdown().catch(() => {})));
    rmSync(dir, { recursive: true, force: true });
  });
  const boot = async (): Promise<H5Box> => {
    const { box } = bootH5Box();
    boxes.push(box);
    await box.mountImage(image);
    return box;
  };
  const volume = (name: string) => ({ type: 'volume' as const, store: hostDirVolumeStore(join(dir, name)), key: name });
  const launchers = async (box: H5Box): Promise<string[]> => (await box.display.apps()).filter((a) => a.desktop).map((a) => a.id);

  it('has the defaults on an empty volume mounted before enable(); one deleted stays deleted in the next box, mounted after', async () => {
    const a = await boot();
    await a.mount('/root', volume('v1'));
    await a.display.enable();
    assert.deepEqual(await launchers(a), ['/root/Desktop/one.desktop', '/root/Desktop/two.desktop']);
    assert.equal((await a.exec('rm /root/Desktop/two.desktop')).exitCode, 0);
    assert.deepEqual(await launchers(a), ['/root/Desktop/one.desktop']);
    await a.shutdown();
    // The next box: the image's own /root gets the defaults first (listed before the mount), then the volume covers it.
    const b = await boot();
    await b.display.enable();
    const seen: string[][] = [];
    b.display.onApps((apps) => seen.push(apps.filter((x) => x.desktop).map((x) => x.id)));
    assert.deepEqual(await launchers(b), ['/root/Desktop/one.desktop', '/root/Desktop/two.desktop']);
    await b.mount('/root', volume('v1'));
    await until('the volume\'s desktop', async () => seen.length > 0);
    assert.deepEqual(seen.at(-1), ['/root/Desktop/one.desktop']);
    assert.deepEqual(await launchers(b), ['/root/Desktop/one.desktop']);
  });

  it('has the defaults on an empty volume mounted after enable(), whose home already had a desktop', async () => {
    const c = await boot();
    await c.display.enable();
    // A home of its own: the volume's first mount takes what /root had, so a volume of a home without a desktop.
    await c.exec('rm -rf /root/Desktop');
    const store = volume('v2');
    await c.mount('/root', store);
    await c.unmount('/root');
    await c.exec('mkdir -p /root/Desktop && touch /root/Desktop/not-a-launcher');
    await c.mount('/root', store);
    assert.deepEqual(await launchers(c), ['/root/Desktop/one.desktop', '/root/Desktop/two.desktop']);
  });

  it('puts no defaults on a home whose changes need a grant (as a program without one)', async () => {
    const home = mkdtempSync(join(dir, 'granted-'));
    const d = await boot();
    await d.mount('/root', { type: 'host', directory: home }, { writable: 'granted' });
    await d.display.enable();
    assert.deepEqual(await launchers(d), []);
    assert.equal(existsSync(join(home, 'Desktop')), false);
    // With a grant a command makes it; the display's launchers come from there.
    const made = await d.exec('mkdir /root/Desktop && cp /usr/share/applications/one.desktop /root/Desktop/', { writable: ['/root'] });
    assert.equal(made.exitCode, 0, made.stderr);
    await until('the launcher', async () => (await launchers(d)).length > 0);
    assert.deepEqual(await launchers(d), ['/root/Desktop/one.desktop']);
  });

  it("a launcher whose entry is gone (a default's link that leads nowhere) is not on the desktop, a file window lists it; it is back with its entry", async () => {
    const { box, kernel } = bootH5Box();
    boxes.push(box);
    await box.mountImage(image);
    await box.mount('/root', volume('v3'));
    await box.display.enable();
    // A page of the test's own attached as a desktop, showing ~/Desktop: the display's calls as the screen makes them for its views.
    const call = (op: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(restarting(() => displayCall(kernel, op, args, () => {}, dropStorage(kernel))));
    const page = new MessageChannel();
    const painter = new MessageChannel();
    const told: ToPage[] = [];
    page.port1.onmessage = (ev) => told.push(ev.data as ToPage);
    painter.port1.onmessage = () => {};
    try {
      await call('attach', { page: page.port2, painter: painter.port2, width: 800, height: 600, scale: 1, visible: true, shell: { title: 30, border: 5, panel: 40 }, clipboard: false, desktop: true, lang: 'en' });
      await call('watchFiles', ['/root/Desktop']);
      const files = boxFiles((op, ...args) => call(op, ...args));
      /** ~/Desktop as a file window lists it and as the desktop shows it (files/model.ts): its paths, a launcher's as its application's id. */
      const look = async (): Promise<{ window: string[]; desk: string[] }> => {
        const apps = await box.display.apps();
        const l: Listing = { path: '/root/Desktop', entries: await files.list('/root/Desktop'), state: 'ready', truncated: false, dev: -1 };
        const items = itemsOf(l, new Map(apps.map((a) => [a.file, a])));
        const paths = (list: typeof items): string[] => list.map((i) => (i.app ? `app ${i.app.id}` : i.path)).sort();
        return { window: paths(items), desk: paths(items.filter(onDesk)) };
      };
      /** Word, after the first `from` messages, that the applications changed and then that ~/Desktop is to be listed again. */
      const heard = (from: number): boolean => {
        const at = told.findIndex((m, i) => i >= from && m.type === 'apps');
        return at >= 0 && told.slice(at).some((m) => m.type === 'files' && m.dirs.includes('/root/Desktop'));
      };
      await until('the defaults', async () => (await launchers(box)).length === 2);
      // Another link that leads nowhere, not named as a launcher: a file on the desktop as before.
      assert.equal((await box.exec('ln -s /nowhere /root/Desktop/elsewhere')).exitCode, 0);
      const all = ['/root/Desktop/elsewhere', 'app /root/Desktop/one.desktop', 'app /root/Desktop/two.desktop'];
      assert.deepEqual(await look(), { window: all, desk: all });
      // The program goes (as an image without it): its entry with it; the home's link stays, leading nowhere.
      let from = told.length;
      assert.equal((await box.exec('rm /usr/share/applications/two.desktop')).exitCode, 0);
      // The registry's watch saw it: the page hears to list ~/Desktop again, though no name in it changed.
      await until('word that ~/Desktop is to be listed again', async () => heard(from));
      const off = await look();
      assert.deepEqual(off, { window: ['/root/Desktop/elsewhere', '/root/Desktop/two.desktop', 'app /root/Desktop/one.desktop'], desk: ['/root/Desktop/elsewhere', 'app /root/Desktop/one.desktop'] });
      const link = (await files.list('/root/Desktop')).find((e) => e.name === 'two.desktop');
      assert.deepEqual([link?.type, link?.targetType], ['symlink', 'missing']);
      // It comes back: the launcher is on the desktop again.
      from = told.length;
      await box.writeFile('/usr/share/applications/two.desktop', entry({ Name: 'Two', Exec: 'true' }));
      await until('word that ~/Desktop is to be listed again', async () => heard(from));
      assert.deepEqual(await look(), { window: all, desk: all });
    } finally {
      await call('detach').catch(() => {});
      page.port1.close();
      painter.port1.close();
    }
  });
});

const FOOT = ['foot.wasm', 'foot-data.tar.gz', 'foot.desktop', 'foot.svg', 'foot.png', 'bash.wasm', 'busybox.wasm'].every((f) => existsSync(join(APPS_DIR, f)));

describe("foot's own entry and icons", { skip: !FOOT && 'needs foot with its desktop entry and icons in demo/apps (apps-dk1b)' }, () => {
  let box: H5Box;
  const logs: string[] = [];
  before(async () => {
    ({ box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }));
    await box.mountImage(await cachedRootfsImage({ label: 'foot', appsDir: APPS_DIR, programs: ['busybox', 'bash', 'foot'] }));
    await box.writeFile('/usr/share/applications/hello.desktop', entry({ Name: 'Hello', Exec: 'sh -c "echo hello-from-terminal > /tmp/hello; exec sleep 600"', Terminal: 'true' }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it('is in the image where foot\'s install puts it, on the new home\'s desktop', async () => {
    const files = await box.exec('ls -l /usr/share/applications/foot.desktop /usr/share/icons/hicolor/48x48/apps/foot.png /usr/share/icons/hicolor/scalable/apps/foot.svg && readlink /etc/skel/Desktop/foot.desktop');
    assert.equal(files.exitCode, 0, files.stderr);
    assert.match(files.stdout, /\/usr\/share\/applications\/foot\.desktop\n$/);
    const plain = await box.display.apps();
    const footPlain = plain.find((a) => a.id === 'foot.desktop');
    assert.deepEqual(footPlain, { id: 'foot.desktop', type: 'Application', name: 'Terminal', genericName: 'Terminal', comment: 'Open a command-line shell', icon: 'foot', exec: 'foot --title=%c', categories: ['System', 'TerminalEmulator'], mimeTypes: [], file: '/usr/share/applications/foot.desktop' });
    const apps = await box.display.apps({ lang: 'zh-CN' });
    const foot = apps.find((a) => a.id === 'foot.desktop');
    assert.deepEqual(foot, { id: 'foot.desktop', type: 'Application', name: '终端', genericName: '终端', comment: '打开命令行终端', icon: 'foot', exec: 'foot --title=%c', categories: ['System', 'TerminalEmulator'], mimeTypes: [], file: '/usr/share/applications/foot.desktop' });
    assert.ok(apps.some((a) => a.id === '/root/Desktop/foot.desktop'));
    const png = await box.display.icon('foot.desktop', { size: 48 });
    assert.deepEqual([png?.type, png?.width], ['image/png', 48]);
    const svg = await box.display.icon('foot', { size: 96 });
    assert.equal(svg?.type, 'image/svg+xml');
    // The package carries h5box's own entry and icons for foot, not its release's (whose icons are CC BY-SA 4.0): tools/toolchain/desktop.mjs.
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    assert.deepEqual([Buffer.from(png?.data ?? []).equals(own('foot.png')), Buffer.from(svg?.data ?? []).equals(own('foot.svg'))], [true, true]);
    assert.equal(Buffer.from(await box.readFile('/usr/share/applications/foot.desktop')).equals(own('foot.desktop')), true);
  });

  it('launches foot: its window is foot.desktop\'s with localized title; Terminal=true runs the command in foot', async () => {
    const t0 = performance.now();
    // Headless under Node: no page attached, so box.exec and launch() stay C.UTF-8 and %c expands to plain Name.
    assert.equal((await box.exec('echo "$LANG"')).stdout, 'C.UTF-8\n');
    const pid = await box.display.launch('foot.desktop');
    const w = await until('foot\'s window', async () => (await box.display.windows()).find((x: WindowInfo) => x.pid === pid));
    console.log(`  launch('foot.desktop'): window ${Math.round(performance.now() - t0)} ms after`);
    assert.deepEqual([w.appId, w.app, w.title], ['foot', 'foot.desktop', 'Terminal']);
    // Explicit LANG=zh_CN.UTF-8: %c expands to Name[zh_CN], so foot's initial window title is "终端".
    const zhPid = await box.display.launch('foot.desktop', { env: { LANG: 'zh_CN.UTF-8' } });
    const zh = await until('foot\'s Chinese window', async () => (await box.display.windows()).find((x: WindowInfo) => x.pid === zhPid));
    assert.deepEqual([zh.appId, zh.app, zh.title], ['foot', 'foot.desktop', '终端']);
    const hpid = await box.display.launch('hello.desktop');
    const h = await until('the terminal\'s window', async () => (await box.display.windows()).find((x) => x.pid === hpid));
    assert.deepEqual([h.appId, h.app], ['foot', 'hello.desktop']);
    // From its launcher on the desktop (a link to the application's entry): the same application, not another.
    const dpid = await box.display.launch('/root/Desktop/foot.desktop');
    const d = await until('the window of the launcher on the desktop', async () => (await box.display.windows()).find((x) => x.pid === dpid));
    assert.deepEqual([d.appId, d.app, d.title], ['foot', 'foot.desktop', 'Terminal']);
    assert.equal(await until('the command\'s file', async () => (await box.exists('/tmp/hello')) && (await box.readFile('/tmp/hello', 'utf-8'))), 'hello-from-terminal\n');
    for (const x of [w, zh, h, d]) await box.display.close(x.id);
    await until('the windows gone', async () => (await box.display.windows()).length === 0);
    assert.deepEqual(logs.filter((l) => l.includes('quit before it showed a window')), []);
  });
});

const OFFICE = ['wordcraft', 'gridcraft'].every((a) => ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `${a}.${x}`))));

describe("the office programs' own entries and icons", { skip: !OFFICE && 'needs wordcraft and gridcraft with their desktop entries and icons in demo/apps (apps-sc1j)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'office', appsDir: APPS_DIR, programs: ['busybox', 'wordcraft', 'gridcraft'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("are h5box's, as tools/toolchain/desktop.mjs puts them, under their interface names", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const names = { wordcraft: ['Documents', '文档'], gridcraft: ['Spreadsheets', '表格'] };
    const plain = await box.display.apps();
    const zh = await box.display.apps({ lang: 'zh-CN' });
    for (const [app, [en, cn]] of Object.entries(names)) {
      assert.deepEqual([plain.find((a) => a.id === `${app}.desktop`)?.name, zh.find((a) => a.id === `${app}.desktop`)?.name], [en, cn]);
      assert.equal(Buffer.from(await box.readFile(`/usr/share/applications/${app}.desktop`)).equals(own(`${app}.desktop`)), true, app);
      assert.equal(Buffer.from(await box.readFile(`/usr/share/icons/hicolor/scalable/apps/${app}.svg`)).equals(own(`${app}.svg`)), true, app);
      const svg = await box.display.icon(app, { size: 96 });
      assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own(`${app}.svg`))], ['image/svg+xml', true]);
    }
  });
});

const DECKCRAFT_APP = ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `deckcraft.${x}`)));

describe("DeckCraft's own entry and icon", { skip: !DECKCRAFT_APP && 'needs deckcraft with its desktop entry and icon in demo/apps (apps-sc3e2-deck)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'deckcraft-desktop', appsDir: APPS_DIR, programs: ['busybox', 'deckcraft'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("are h5box's, as tools/toolchain/desktop.mjs puts them, under Presentations / 演示", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const plain = await box.display.apps();
    const zh = await box.display.apps({ lang: 'zh-CN' });
    assert.deepEqual([plain.find((a) => a.id === 'deckcraft.desktop')?.name, zh.find((a) => a.id === 'deckcraft.desktop')?.name], ['Presentations', '演示']);
    assert.equal(Buffer.from(await box.readFile('/usr/share/applications/deckcraft.desktop')).equals(own('deckcraft.desktop')), true);
    assert.equal(Buffer.from(await box.readFile('/usr/share/icons/hicolor/scalable/apps/deckcraft.svg')).equals(own('deckcraft.svg')), true);
    const svg = await box.display.icon('deckcraft', { size: 96 });
    assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own('deckcraft.svg'))], ['image/svg+xml', true]);
  });
});

const PDFCRAFT = ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `pdfcraft.${x}`)));

describe("pdfcraft's own entry and icon", { skip: !PDFCRAFT && 'needs pdfcraft with its desktop entry and icon in demo/apps (apps-sc3f-pdf)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'pdfcraft-desktop', appsDir: APPS_DIR, programs: ['busybox', 'pdfcraft'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("is h5box's, under the interface name PDF with application/pdf MIME association", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const plain = (await box.display.apps()).find((a) => a.id === 'pdfcraft.desktop');
    const zh = (await box.display.apps({ lang: 'zh-CN' })).find((a) => a.id === 'pdfcraft.desktop');
    assert.deepEqual([plain?.name, zh?.name], ['PDF', 'PDF']);
    assert.deepEqual(plain?.mimeTypes, ['application/pdf']);
    assert.equal(Buffer.from(await box.readFile('/usr/share/applications/pdfcraft.desktop')).equals(own('pdfcraft.desktop')), true);
    assert.equal(Buffer.from(await box.readFile('/usr/share/icons/hicolor/scalable/apps/pdfcraft.svg')).equals(own('pdfcraft.svg')), true);
    const svg = await box.display.icon('pdfcraft', { size: 96 });
    assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own('pdfcraft.svg'))], ['image/svg+xml', true]);
  });
});

const MODELING = ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `modeling.${x}`)));

describe("3D Modeling's own entry and icon", { skip: !MODELING && 'needs modeling with its desktop entry and icon in demo/apps (apps-sc3i-modeling)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'modeling-desktop', appsDir: APPS_DIR, programs: ['busybox', 'modeling'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("is h5box's, under 3D Modeling / 三维建模 without upstream brand names, with CAD MIME associations", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const plain = (await box.display.apps()).find((a) => a.id === 'modeling.desktop');
    const zh = (await box.display.apps({ lang: 'zh-CN' })).find((a) => a.id === 'modeling.desktop');
    assert.deepEqual([plain?.name, zh?.name], ['3D Modeling', '三维建模']);
    assert.equal(plain?.startupWMClass, 'modeling');
    assert.equal(plain?.exec, 'modeling %F');
    assert.ok(plain?.mimeTypes.includes('application/x-modeling') && plain.mimeTypes.includes('model/step') && plain.mimeTypes.includes('model/gltf+json'), JSON.stringify(plain?.mimeTypes));
    assert.equal(plain?.mimeTypes.includes('image/vnd.dxf'), false, 'DXF belongs to CAD, not modeling.desktop');
    const desktopBytes = Buffer.from(await box.readFile('/usr/share/applications/modeling.desktop'));
    assert.equal(desktopBytes.equals(own('modeling.desktop')), true);
    assert.doesNotMatch(desktopBytes.toString('utf8'), /solidcraft/i);
    assert.equal(Buffer.from(await box.readFile('/usr/share/icons/hicolor/scalable/apps/modeling.svg')).equals(own('modeling.svg')), true);
    const svg = await box.display.icon('modeling', { size: 96 });
    assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own('modeling.svg'))], ['image/svg+xml', true]);
  });
});

const CADCRAFT = ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `cadcraft.${x}`)));

describe("cadcraft's own entry and icon", { skip: !CADCRAFT && 'needs cadcraft with its desktop entry and icon in demo/apps (apps-sc3n-cad)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'cadcraft-desktop', appsDir: APPS_DIR, programs: ['busybox', 'cadcraft'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("is h5box's, under the interface name CAD with DXF/DWG MIME associations", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const plain = (await box.display.apps()).find((a) => a.id === 'cadcraft.desktop');
    const zh = (await box.display.apps({ lang: 'zh-CN' })).find((a) => a.id === 'cadcraft.desktop');
    assert.deepEqual([plain?.name, zh?.name], ['CAD', 'CAD']);
    assert.equal(plain?.startupWMClass, 'ai.storyteller.cadcraft');
    assert.equal(plain?.exec, 'cadcraft %F');
    assert.deepEqual(plain?.mimeTypes, ['image/vnd.dxf', 'application/dxf', 'image/vnd.dwg', 'application/acad', 'application/x-acad']);
    assert.equal(Buffer.from(await box.readFile('/usr/share/applications/cadcraft.desktop')).equals(own('cadcraft.desktop')), true);
    assert.equal(Buffer.from(await box.readFile('/usr/share/icons/hicolor/scalable/apps/cadcraft.svg')).equals(own('cadcraft.svg')), true);
    const svg = await box.display.icon('cadcraft', { size: 96 });
    assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own('cadcraft.svg'))], ['image/svg+xml', true]);
  });
});

const PHOTOCRAFT = ['wasm', 'desktop', 'svg'].every((x) => existsSync(join(APPS_DIR, `photocraft.${x}`)));

describe("photocraft's own entry and icon", { skip: !PHOTOCRAFT && 'needs photocraft with its desktop entry and icon in demo/apps (apps-sc3o-photo)' }, () => {
  let box: H5Box;
  before(async () => {
    ({ box } = bootH5Box());
    await box.mountImage(await cachedRootfsImage({ label: 'photocraft-desktop', appsDir: APPS_DIR, programs: ['busybox', 'photocraft'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it("is h5box's, under the interface name Image Editor / 图像编辑 with non-previewable image/RAW MIME associations", async () => {
    const own = (f: string): Buffer => readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const plain = (await box.display.apps()).find((a) => a.id === 'photocraft.desktop');
    const zh = (await box.display.apps({ lang: 'zh-CN' })).find((a) => a.id === 'photocraft.desktop');
    assert.deepEqual([plain?.name, zh?.name], ['Image Editor', '图像编辑']);
    for (const mime of ['application/x-photocraft', 'image/vnd.adobe.photoshop', 'image/tiff', 'image/x-exr', 'image/openraster', 'application/x-krita', 'image/x-paintnet', 'image/vnd.radiance', 'image/x-adobe-dng']) {
      assert.ok(plain?.mimeTypes?.includes(mime), `missing MIME ${mime} in ${JSON.stringify(plain?.mimeTypes)}`);
    }
    for (const excluded of ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/bmp', 'image/x-icon', 'image/avif', 'image/x-canon-cr3', 'image/x-sony-srf', 'image/x-olympus-orf']) {
      assert.ok(!plain?.mimeTypes?.includes(excluded), `excluded MIME ${excluded} must not be claimed by photocraft.desktop`);
    }
    assert.equal(Buffer.from(await box.readFile('/usr/share/applications/photocraft.desktop')).equals(own('photocraft.desktop')), true);
    assert.equal(Buffer.from(await box.readFile('/usr/share/icons/hicolor/scalable/apps/photocraft.svg')).equals(own('photocraft.svg')), true);
    const svg = await box.display.icon('photocraft', { size: 96 });
    assert.deepEqual([svg?.type, Buffer.from(svg?.data ?? []).equals(own('photocraft.svg'))], ['image/svg+xml', true]);
  });
});
