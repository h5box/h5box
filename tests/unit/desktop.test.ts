// The box's applications (docs/desktop.md), without a kernel: desktop entries as the Desktop Entry Specification has
// them (groups, escapes, lists, localized keys, the Exec key's quoting and field codes), and the registry (apps.ts)
// over files of its own: precedence and desktop file IDs, Hidden, NoDisplay, TryExec, OnlyShowIn, the desktop and
// its defaults from /etc/skel, icons by the hicolor theme's directories, launches, changes told once they settle,
// and the limits.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { Apps, DESKTOP, LAUNCH_MS, MAX_ENTRIES, MAX_ENTRY, MAX_ICON, SKEL, type AppsEvents, type LaunchFailure } from '../../src/display/apps.ts';
import { expandExec, list, locales, localized, parseEntry, posixLocale, splitExec, unescape } from '../../src/display/desktop-entry.ts';
import type { BoxFiles } from '../../src/display/host.ts';
import { KernelDisplayHost } from '../../src/kernel/display.ts';

const enc = new TextEncoder();
const errno = (n: number) => (err: unknown): boolean => (err as { errno?: number }).errno === n;

describe('desktop entries', () => {
  it('reads the [Desktop Entry] group: comments, CRLF, spaces around =, a later key winning, later groups left', () => {
    const k = parseEntry('# a comment\r\n\r\n[Desktop Entry]\r\nType = Application\nName=A\nName[zh_CN]=甲\nName=B\n# x\n[Desktop Action new]\nName=New\n');
    assert.deepEqual([...k], [['Type', 'Application'], ['Name', 'B'], ['Name[zh_CN]', '甲']]);
  });

  it("h5box's own entries set no environment: a program started from a shell (an agent's) runs as from its icon", () => {
    const dir = new URL('../../tools/toolchain/desktop/', import.meta.url);
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop'));
    assert.ok(files.length >= 18, files.join());
    for (const f of files) {
      const exec = parseEntry(fs.readFileSync(new URL(f, dir), 'utf8')).get('Exec') ?? '';
      assert.notEqual(path.posix.basename(splitExec(exec)[0]), 'env', `${f}: Exec=${exec}`);
    }
  });

  it('refuses what is no desktop entry', () => {
    assert.throws(() => parseEntry('Name=A\n'), /a key before any group/);
    assert.throws(() => parseEntry('[KDE Desktop Entry]\nName=A\n'), /not \[Desktop Entry\]/);
    assert.throws(() => parseEntry('[Desktop Entry]\nName A\n'), /not a key = value line/);
    assert.throws(() => parseEntry('[Desktop Entry]\nN ame=A\n'), /not a key = value line/);
    assert.throws(() => parseEntry('# nothing\n'), /no \[Desktop Entry\] group/);
  });

  it('undoes escapes; splits lists at the semicolons not escaped', () => {
    assert.equal(unescape('a\\sb\\nc\\td\\re\\\\f\\x'), 'a b\nc\td\re\\f\\x');
    assert.deepEqual(list('System;TerminalEmulator;'), ['System', 'TerminalEmulator']);
    assert.deepEqual(list('a\\;b;c\\sd'), ['a;b', 'c d']);
    assert.deepEqual(list(undefined), []);
  });

  it('looks localized keys up as the specification orders them', () => {
    assert.deepEqual(locales('zh-CN'), ['zh_CN', 'zh']);
    assert.deepEqual(locales('zh-Hans-CN'), ['zh_CN', 'zh']);
    assert.deepEqual(locales('sr_RS.UTF-8@latin'), ['sr_RS@latin', 'sr_RS', 'sr@latin', 'sr']);
    assert.deepEqual(locales('en'), ['en']);
    assert.deepEqual(locales(''), []);
    assert.deepEqual(locales('C'), []);
    assert.deepEqual(locales('POSIX'), []);
    const k = parseEntry('[Desktop Entry]\nName=Files\nName[zh]=文件\nName[zh_TW]=檔案\nName[sr@latin]=Datoteke\n');
    assert.equal(localized(k, 'Name', locales('zh-TW')), '檔案');
    assert.equal(localized(k, 'Name', locales('zh-CN')), '文件');
    assert.equal(localized(k, 'Name', locales('sr-RS@latin')), 'Datoteke');
    assert.equal(localized(k, 'Name', locales('de')), 'Files');
    assert.equal(localized(k, 'Comment', locales('de')), undefined);
  });

  it('maps BCP 47 and POSIX language tags to POSIX UTF-8 locales', () => {
    const cases: [string | undefined, string][] = [
      ['zh-CN', 'zh_CN.UTF-8'],
      ['zh', 'zh_CN.UTF-8'],
      ['zh-Hans', 'zh_CN.UTF-8'],
      ['zh-Hans-CN', 'zh_CN.UTF-8'],
      ['zh-TW', 'zh_TW.UTF-8'],
      ['zh-Hant', 'zh_TW.UTF-8'],
      ['zh-HK', 'zh_HK.UTF-8'],
      ['sr-Latn-RS', 'sr_RS.UTF-8'],
      ['zh_CN.GB18030', 'zh_CN.UTF-8'],
      ['zh_CN', 'zh_CN.UTF-8'],
      ['sr_RS.UTF-8@latin', 'sr_RS.UTF-8'],
      ['en-US', 'en_US.UTF-8'],
      ['en', 'en_US.UTF-8'],
      ['en-GB', 'en_GB.UTF-8'],
      ['ja', 'ja_JP.UTF-8'],
      ['de-DE-u-co-phonebk', 'de_DE.UTF-8'],
      ['es-419', 'es_ES.UTF-8'],
      ['und', 'C.UTF-8'],
      ['x-foo', 'C.UTF-8'],
      ['', 'C.UTF-8'],
      [undefined, 'C.UTF-8'],
      ['C', 'C.UTF-8'],
      ['C.UTF-8', 'C.UTF-8'],
      ['POSIX', 'C.UTF-8'],
    ];
    for (const [tag, want] of cases) assert.equal(posixLocale(tag), want, String(tag));
  });

  it("splits Exec: double quotes with \\\" \\` \\$ \\\\ in them, the string's escapes first, nothing of a shell", () => {
    assert.deepEqual(splitExec('foot'), ['foot']);
    assert.deepEqual(splitExec('  vim   -p  %F '), ['vim', '-p', '%F']);
    assert.deepEqual(splitExec('sh -c "echo \\\\"a b\\\\" \\\\$HOME \\\\`x\\\\`"'), ['sh', '-c', 'echo "a b" $HOME `x`']);
    assert.deepEqual(splitExec('a "" b'), ['a', '', 'b']);
    assert.deepEqual(splitExec('prog --x=$HOME *.txt ~ | >'), ['prog', '--x=$HOME', '*.txt', '~', '|', '>']);
    assert.deepEqual(splitExec('a\\sb'), ['a', 'b']);
    assert.throws(() => splitExec('sh -c "echo'), /does not end/);
    assert.throws(() => splitExec('prog %x'), /unknown field code %x/);
    assert.throws(() => splitExec('prog --files=%F'), /%F is not an argument of its own/);
    assert.throws(() => splitExec('prog --icon=%i'), /%i is not an argument of its own/);
    assert.throws(() => splitExec('   '), /Exec is empty/);
  });

  it('fills the field codes in', () => {
    const fill = { files: [] as string[], uris: [] as string[], icon: 'foot', name: 'Foot', file: '/usr/share/applications/foot.desktop' };
    assert.deepEqual(expandExec(['foot', '%f'], fill), ['foot']);
    assert.deepEqual(expandExec(['foot', '%i', '%c', '%k', '100%%', '%d'], fill), ['foot', '--icon', 'foot', 'Foot', '/usr/share/applications/foot.desktop', '100%']);
    assert.deepEqual(expandExec(['vim', '%f'], { ...fill, files: ['/tmp/a b.txt'] }), ['vim', '/tmp/a b.txt']);
    assert.deepEqual(expandExec(['vim', '--file=%f'], { ...fill, uris: ['file:///tmp/a%20b.txt'] }), ['vim', '--file=/tmp/a b.txt']);
    assert.deepEqual(expandExec(['vim', '%F'], { ...fill, files: ['/a', '/b'], uris: ['file:///c'] }), ['vim', '/a', '/b', '/c']);
    assert.deepEqual(expandExec(['open', '%U'], { ...fill, files: ['/tmp/中 文'], uris: ['https://example.com/'] }), ['open', 'file:///tmp/%E4%B8%AD%20%E6%96%87', 'https://example.com/']);
    assert.deepEqual(expandExec(['x', '%i'], { ...fill, icon: undefined }), ['x']);
    assert.throws(() => expandExec(['foot'], { ...fill, files: ['/a'] }), errno(22));
    assert.throws(() => expandExec(['vim', '%f'], { ...fill, files: ['/a', '/b'] }), /one file or URI at a time/);
    assert.throws(() => expandExec(['vim', '%F'], { ...fill, uris: ['https://example.com/'] }), /opens files, not https/);
  });
});

/** Files of a box of its own: paths to bytes, directories, symbolic links; watches as they are asked for. */
class Files implements BoxFiles {
  readonly nodes = new Map<string, Uint8Array | 'dir' | { link: string; mode?: number }>([['/', 'dir']]);
  readonly modes = new Map<string, number>();
  watches: { dirs: string[]; changed: () => void; on: boolean }[] = [];
  reads = 0;

  put(path: string, data: string | Uint8Array, mode = 0o644): void {
    for (let p = path.slice(0, path.lastIndexOf('/')); p; p = p.slice(0, p.lastIndexOf('/'))) this.nodes.set(p, 'dir');
    this.nodes.set(path, typeof data === 'string' ? enc.encode(data) : data);
    this.modes.set(path, mode);
  }

  link(path: string, target: string): void {
    this.put(path, '');
    this.nodes.set(path, { link: target });
  }

  remove(path: string): void {
    for (const p of [...this.nodes.keys()]) if (p === path || p.startsWith(`${path}/`)) this.nodes.delete(p);
  }

  private resolve(path: string): string {
    const n = this.nodes.get(path);
    return n && typeof n === 'object' && 'link' in n ? this.resolve(n.link) : path;
  }

  async stat(path: string): Promise<{ dir: boolean; mode: number; size: number } | null> {
    return this.statNow(path);
  }

  statNow(path: string): { dir: boolean; mode: number; size: number } | null {
    const p = this.resolve(path);
    const n = this.nodes.get(p);
    if (!n) return null;
    return n === 'dir' ? { dir: true, mode: 0o755, size: 0 } : { dir: false, mode: this.modes.get(p) ?? 0o644, size: (n as Uint8Array).byteLength };
  }

  async list(path: string): Promise<{ name: string; dir: boolean }[] | null> {
    return this.listNow(path);
  }

  listNow(path: string): { name: string; dir: boolean }[] | null {
    const p = this.resolve(path);
    if (this.nodes.get(p) !== 'dir') return null;
    const names = [...this.nodes.keys()].filter((k) => k !== p && k.startsWith(p === '/' ? '/' : `${p}/`) && !k.slice(p.length + 1).includes('/'));
    return names.map((k) => ({ name: k.slice(p.length + 1), dir: this.statNow(k)?.dir === true }));
  }

  async read(path: string, max: number): Promise<Uint8Array | null> {
    this.reads++;
    const st = this.statNow(path);
    return st && !st.dir && st.size <= max ? (this.nodes.get(this.resolve(path)) as Uint8Array) : null;
  }

  async copyDir(from: string, path: string): Promise<void> {
    this.nodes.set(path, 'dir');
    for (const { name } of this.listNow(from)!) this.nodes.set(`${path}/${name}`, this.nodes.get(`${from}/${name}`)!);
  }

  watch(dirs: string[], changed: () => void): () => void {
    const w = { dirs, changed, on: true };
    this.watches.push(w);
    return () => (w.on = false);
  }

  /** A change in the box: every live watch hears of it, as the kernel's would. */
  change(): void {
    for (const w of this.watches) if (w.on) w.changed();
  }
}

interface Started {
  path: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  pid: number;
  exit(status: number, stderr?: string): void;
  /** What the kernel says of its program loading: an exec begun, or done (`unfetched`: it could not be fetched). */
  loading?: (on: boolean, unfetched?: boolean) => void;
  /** How many times the registry told the host to stop telling it (spawn()'s off()). */
  offs: number;
}

/** `hold`: what spawn() waits for before it answers (the program it starts still loading). */
function registry(files: Files, extraEnv: () => Record<string, string> = () => ({}), hold?: () => Promise<void>): { apps: Apps; started: Started[]; told: string[]; launches: number[]; failed: LaunchFailure[]; changed: () => number } {
  const started: Started[] = [];
  const told: string[] = [];
  const failed: LaunchFailure[] = [];
  const launches: number[] = [];
  let changes = 0;
  let pid = 100;
  const events: AppsEvents = { changed: () => changes++, launches: () => launches.push(apps.launching().length), failed: (f) => failed.push(f), log: (m) => told.push(m) };
  const apps: Apps = new Apps(
    files,
    async (path, argv, env, cwd, loading) => {
      await hold?.();
      let exit!: (r: { status: number; stderr: string }) => void;
      const exited = new Promise<{ status: number; stderr: string }>((r) => (exit = r));
      const s: Started = { path, argv, env, cwd, pid: ++pid, exit: (status: number, stderr = '') => exit({ status, stderr }), loading, offs: 0 };
      started.push(s);
      return { pid: s.pid, exited, off: () => s.offs++ };
    },
    () => ({ XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', ...extraEnv() }),
    events,
  );
  return { apps, started, told, launches, failed, changed: () => changes };
}

const entry = (keys: Record<string, string>): string => `[Desktop Entry]\n${Object.entries({ Type: 'Application', ...keys }).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the registry', () => {
  it('lists the applications directories by desktop file ID, the first in precedence winning, and the desktop', async () => {
    const f = new Files();
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot', Icon: 'foot', Categories: 'System;TerminalEmulator;', StartupWMClass: 'footwm' }));
    f.put('/root/.local/share/applications/foot.desktop', entry({ Name: 'My foot', 'Name[zh_CN]': '我的脚', Exec: 'foot -e top', Path: '/tmp', Terminal: 'false' }));
    f.put('/usr/local/share/applications/kde/org.example.Viewer.desktop', entry({ Name: 'Viewer', Exec: 'viewer %U', MimeType: 'image/png;image/jpeg;', Comment: 'Views\\simages' }));
    f.put('/usr/share/applications/site.desktop', entry({ Type: 'Link', Name: 'Site', URL: 'https://example.com/' }));
    f.put('/usr/share/applications/menu.directory', 'x');
    f.put('/root/Desktop/notes.desktop', entry({ Name: 'Notes', Exec: 'vim', Terminal: 'true', NoDisplay: 'true' }));
    f.put('/root/Desktop/readme.txt', 'not an entry');
    const { apps } = registry(f);
    const list = await apps.list({ lang: 'zh_CN.UTF-8' });
    assert.deepEqual(list.map((a) => a.id), ['foot.desktop', 'kde-org.example.Viewer.desktop', 'site.desktop', '/root/Desktop/notes.desktop']);
    assert.deepEqual(list[0], { id: 'foot.desktop', type: 'Application', name: '我的脚', exec: 'foot -e top', path: '/tmp', categories: [], mimeTypes: [], file: '/root/.local/share/applications/foot.desktop' });
    assert.deepEqual(list[1], { id: 'kde-org.example.Viewer.desktop', type: 'Application', name: 'Viewer', comment: 'Views images', exec: 'viewer %U', categories: [], mimeTypes: ['image/png', 'image/jpeg'], file: '/usr/local/share/applications/kde/org.example.Viewer.desktop' });
    assert.deepEqual(list[2], { id: 'site.desktop', type: 'Link', name: 'Site', url: 'https://example.com/', categories: [], mimeTypes: [], file: '/usr/share/applications/site.desktop' });
    assert.deepEqual(list[3], { id: '/root/Desktop/notes.desktop', type: 'Application', name: 'Notes', exec: 'vim', terminal: true, categories: [], mimeTypes: [], noDisplay: true, desktop: true, file: '/root/Desktop/notes.desktop' });
  });

  it('takes Hidden as deleted (hiding the ID), drops what TryExec finds missing, keeps NoDisplay and OnlyShowIn out of menus', async () => {
    const f = new Files();
    f.put('/usr/bin/there', 'x', 0o755);
    f.put('/usr/bin/plain', 'x', 0o644);
    f.put('/usr/share/applications/gone.desktop', entry({ Name: 'Gone', Exec: 'there' }));
    f.put('/root/.local/share/applications/gone.desktop', entry({ Name: 'Gone', Exec: 'there', Hidden: 'true' }));
    f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'there', TryExec: 'there' }));
    f.put('/usr/share/applications/b.desktop', entry({ Name: 'B', Exec: 'x', TryExec: 'missing' }));
    f.put('/usr/share/applications/c.desktop', entry({ Name: 'C', Exec: 'x', TryExec: '/usr/bin/plain' }));
    f.put('/usr/share/applications/d.desktop', entry({ Name: 'D', Exec: 'x', TryExec: '/usr/bin/there', OnlyShowIn: 'GNOME;KDE;' }));
    f.put('/usr/share/applications/e.desktop', entry({ Name: 'E', Exec: 'x', OnlyShowIn: 'h5box;' }));
    f.put('/usr/share/applications/f.desktop', entry({ Name: 'F', Exec: 'x', NotShowIn: 'h5box;' }));
    f.put('/usr/share/applications/g.desktop', entry({ Name: 'G', Exec: 'x', NoDisplay: 'true' }));
    const list = await registry(f).apps.list();
    assert.deepEqual(list.map((a) => [a.id, a.noDisplay ?? false]), [
      ['a.desktop', false],
      ['d.desktop', true],
      ['e.desktop', false],
      ['f.desktop', true],
      ['g.desktop', true],
    ]);
  });

  it('leaves out what is no application it can start, saying why once', async () => {
    const f = new Files();
    f.put('/usr/share/applications/1.desktop', '[Desktop Entry]\nName=No type\nExec=x\n');
    f.put('/usr/share/applications/2.desktop', entry({ Exec: 'x' }));
    f.put('/usr/share/applications/3.desktop', entry({ Name: 'D-Bus', DBusActivatable: 'true' }));
    f.put('/usr/share/applications/4.desktop', entry({ Name: 'Quote', Exec: 'sh -c "x' }));
    f.put('/usr/share/applications/5.desktop', entry({ Type: 'Link', Name: 'No URL' }));
    f.put('/usr/share/applications/6.desktop', '[Desktop Action x]\nName=y\n');
    f.put('/usr/share/applications/7.desktop', entry({ Type: 'Directory', Name: 'Menu' }));
    f.put('/usr/share/applications/8.desktop', entry({ Name: 'Big', Exec: 'x', Comment: 'x'.repeat(MAX_ENTRY) }));
    const { apps, told } = registry(f);
    assert.deepEqual(await apps.list(), []);
    await apps.list();
    assert.deepEqual(told, [
      'display: /usr/share/applications/1.desktop is left out: its Type is missing',
      'display: /usr/share/applications/2.desktop is left out: it has no Name',
      'display: /usr/share/applications/3.desktop is left out: it has no Exec (D-Bus activation is not supported)',
      'display: /usr/share/applications/4.desktop is left out: Exec has a quote that does not end',
      'display: /usr/share/applications/5.desktop is left out: a Link with no URL',
      'display: /usr/share/applications/6.desktop is no desktop entry: the first group is [Desktop Action x], not [Desktop Entry]',
      `display: /usr/share/applications/8.desktop is left out: more than ${MAX_ENTRY} bytes`,
    ]);
  });

  it(`reads at most ${MAX_ENTRIES} entries and three directories down; names and comments are cut at 256 characters`, async () => {
    const f = new Files();
    for (let i = 0; i < MAX_ENTRIES + 3; i++) f.put(`/usr/share/applications/a${String(i).padStart(4, '0')}.desktop`, entry({ Name: `A${i}`, Exec: 'x' }));
    f.put('/usr/local/share/applications/a/b/c/d.desktop', entry({ Name: 'Three down', Exec: 'x' }));
    f.put('/usr/local/share/applications/a/b/c/d/e.desktop', entry({ Name: 'Four down', Exec: 'x' }));
    f.put('/root/.local/share/applications/long.desktop', entry({ Name: 'n'.repeat(300), Exec: 'x' }));
    const { apps, told } = registry(f);
    const list = await apps.list();
    assert.equal(list.length, MAX_ENTRIES);
    assert.equal(list[0].name.length, 256);
    assert.ok(list.some((a) => a.id === 'a-b-c-d.desktop'));
    assert.ok(!list.some((a) => a.id === 'a-b-c-d-e.desktop'));
    assert.equal(told.filter((t) => t.includes(`more than ${MAX_ENTRIES} desktop entries`)).length, 1);
  });

  it("gives a new home the image's desktop (/etc/skel/Desktop), and never again once it has one", async () => {
    const f = new Files();
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    f.link(`${SKEL}/foot.desktop`, '/usr/share/applications/foot.desktop');
    f.put('/etc/skel/Desktop/web.desktop', entry({ Type: 'Link', Name: 'Web', URL: 'https://example.com/' }));
    const { apps } = registry(f);
    // No home: nothing to give.
    assert.deepEqual((await apps.list()).map((a) => a.id), ['foot.desktop']);
    f.nodes.set('/root', 'dir');
    assert.deepEqual((await apps.list()).filter((a) => a.desktop).map((a) => a.id), [`${DESKTOP}/foot.desktop`, `${DESKTOP}/web.desktop`]);
    assert.deepEqual(f.nodes.get(`${DESKTOP}/foot.desktop`), { link: '/usr/share/applications/foot.desktop' });
    // The user deletes one: it stays deleted.
    f.remove(`${DESKTOP}/web.desktop`);
    assert.deepEqual((await apps.list()).filter((a) => a.desktop).map((a) => a.id), [`${DESKTOP}/foot.desktop`]);
    // A link whose target went: no launcher.
    f.remove('/usr/share/applications/foot.desktop');
    assert.deepEqual(await apps.list(), []);
  });

  it('finds icons as the hicolor theme has them: the size, else SVG, else the nearest PNG; pixmaps; paths; an id', async () => {
    const f = new Files();
    const png = (w: number): Uint8Array => {
      const b = new Uint8Array(33);
      b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
      new DataView(b.buffer).setUint32(16, w);
      return b;
    };
    for (const n of [16, 48, 128]) f.put(`/usr/share/icons/hicolor/${n}x${n}/apps/term.png`, png(n));
    f.put('/usr/share/icons/hicolor/scalable/apps/term.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
    f.put('/usr/share/icons/hicolor/32x32/apps/onlypng.png', png(32));
    f.put('/usr/share/icons/hicolor/64x64/apps/onlypng.png', png(64));
    f.put('/usr/share/icons/hicolor/24x24@2/apps/hidpi.png', png(48));
    f.put('/root/.local/share/icons/hicolor/48x48/apps/term.png', png(49));
    f.put('/usr/share/pixmaps/old.png', png(40));
    f.put('/opt/x/logo.svg', '<?xml version="1.0"?>\n<svg width="1"/>');
    f.put('/opt/x/fake.png', 'GIF89a…');
    f.put('/opt/x/big.png', new Uint8Array(MAX_ICON + 1));
    f.put('/usr/share/applications/term.desktop', entry({ Name: 'Term', Exec: 'x', Icon: 'term.png' }));
    f.put('/usr/share/applications/none.desktop', entry({ Name: 'None', Exec: 'x' }));
    const { apps, told } = registry(f);
    const width = async (name: string, size?: number): Promise<number | null | undefined> => (await apps.icon(name, size === undefined ? {} : { size }))?.width;
    // ~/.local/share/icons comes first.
    assert.equal(await width('term'), 49);
    assert.equal(await width('term', 16), 16);
    assert.equal(await width('term', 100), null);
    assert.equal((await apps.icon('term', { size: 100 }))?.type, 'image/svg+xml');
    assert.equal(await width('onlypng', 48), 64);
    assert.equal(await width('onlypng', 40), 32);
    assert.equal(await width('hidpi', 48), 48);
    assert.equal(await width('old'), 40);
    assert.equal(await width('term.desktop', 128), 128);
    assert.equal(await apps.icon('none.desktop'), null);
    assert.equal(await apps.icon('nothing.desktop'), null);
    assert.equal((await apps.icon('/opt/x/logo.svg'))?.type, 'image/svg+xml');
    assert.equal(await apps.icon('/opt/x/fake.png'), null);
    assert.equal(await apps.icon('/opt/x/big.png'), null);
    assert.equal(await apps.icon('../x'), null);
    assert.equal(await apps.icon('missing'), null);
    assert.ok(told.includes(`display: the icon /opt/x/big.png is not shown: more than ${MAX_ICON} bytes`));
    await assert.rejects(apps.icon('term', { size: 0 }), errno(22));
    await assert.rejects(apps.icon('term', { size: 1.5 }), errno(22));
    await assert.rejects(apps.icon(''), errno(22));
  });

  it('launches: Exec without a shell, found on PATH, in its Path or home, with the environment; in foot for Terminal=true', async () => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/local/bin/viewer', 'x', 0o755);
    f.put('/tmp/x', 'x');
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    f.put('/usr/share/applications/viewer.desktop', entry({ Name: 'Viewer', Exec: 'viewer --title "%c" %F', Path: '/tmp' }));
    f.put('/usr/share/applications/top.desktop', entry({ Name: 'Top', Exec: 'viewer top', Terminal: 'true' }));
    f.put('/usr/share/applications/nope.desktop', entry({ Name: 'Nope', Exec: 'nope' }));
    f.put('/usr/share/applications/nodir.desktop', entry({ Name: 'No dir', Exec: 'foot', Path: '/nowhere' }));
    f.put('/usr/share/applications/site.desktop', entry({ Type: 'Link', Name: 'Site', URL: 'https://example.com/' }));
    const { apps, started } = registry(f);
    assert.equal(await apps.launch('foot.desktop', { env: { LANG: 'zh_CN.UTF-8', X: '1' } }), 101);
    assert.deepEqual(started[0], { ...started[0], path: '/usr/bin/foot', argv: ['foot'], cwd: '/root' });
    assert.deepEqual(started[0].env, { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', USER: 'root', LANG: 'zh_CN.UTF-8', XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', X: '1' });
    await apps.launch('viewer.desktop', { files: ['/tmp/a b'], uris: ['file:///tmp/c'] });
    assert.deepEqual([started[1].path, started[1].argv, started[1].cwd], ['/usr/local/bin/viewer', ['viewer', '--title', 'Viewer', '/tmp/a b', '/tmp/c'], '/tmp']);
    await apps.launch('top.desktop');
    assert.deepEqual([started[2].path, started[2].argv], ['/usr/bin/foot', ['foot', '--', 'viewer', 'top']]);
    await assert.rejects(apps.launch('nope.desktop'), /the box has no program nope/);
    await assert.rejects(apps.launch('nodir.desktop'), /no directory \/nowhere/);
    await assert.rejects(apps.launch('missing.desktop'), errno(2));
    await assert.rejects(apps.launch('site.desktop'), errno(95));
    await assert.rejects(apps.launch('foot.desktop', { files: ['/tmp/x'] }), /opens no files/);
    await assert.rejects(apps.launch('foot.desktop', { files: ['relative'] }), errno(22));
    await assert.rejects(apps.launch('foot.desktop', { env: { A: 1 as unknown as string } }), errno(22));
    f.remove('/usr/bin/foot');
    await assert.rejects(apps.launch('top.desktop'), /runs in a terminal \(Terminal=true\), and the box has no foot/);
  });

  it('takes the display language for LANG (caller env wins) and expands %c in the launch language', async () => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Terminal', 'Name[zh_CN]': '终端', Exec: 'foot --title=%c' }));
    let displayLang: string | undefined;
    const { apps, started } = registry(f, (): Record<string, string> => (displayLang ? { LANG: displayLang } : {}));
    // No display language, no caller LANG: C.UTF-8 and plain Name.
    await apps.launch('foot.desktop');
    assert.deepEqual([started[0].env.LANG, started[0].argv], ['C.UTF-8', ['foot', '--title=Terminal']]);
    // Explicit caller LANG without display language.
    await apps.launch('foot.desktop', { env: { LANG: 'zh_CN.UTF-8' } });
    assert.deepEqual([started[1].env.LANG, started[1].argv], ['zh_CN.UTF-8', ['foot', '--title=终端']]);
    await apps.launch('foot.desktop', { env: { LANG: 'C.UTF-8' } });
    assert.deepEqual([started[2].env.LANG, started[2].argv], ['C.UTF-8', ['foot', '--title=Terminal']]);
    // Display language sets default LANG and %c; caller env without LANG preserves it; caller LANG overrides it.
    displayLang = 'zh_CN.UTF-8';
    await apps.launch('foot.desktop');
    assert.deepEqual([started[3].env.LANG, started[3].argv], ['zh_CN.UTF-8', ['foot', '--title=终端']]);
    await apps.launch('foot.desktop', { env: { FOO: '1' } });
    assert.deepEqual([started[4].env.LANG, started[4].env.FOO, started[4].argv], ['zh_CN.UTF-8', '1', ['foot', '--title=终端']]);
    await apps.launch('foot.desktop', { env: { LANG: 'C.UTF-8' } });
    assert.deepEqual([started[5].env.LANG, started[5].argv], ['C.UTF-8', ['foot', '--title=Terminal']]);
    for (const s of started) s.exit(0);
    await pause(0);
  });

  it('a launch waits for its first window, by pid or app_id; one that quits first is a failure; windows know their application', async () => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    f.put('/usr/share/applications/org.example.Two.desktop', entry({ Name: 'Two', Exec: 'foot', StartupWMClass: 'two-wm' }));
    const { apps, started, launches, failed } = registry(f);
    const a = await apps.launch('foot.desktop');
    const b = await apps.launch('foot.desktop');
    const c = await apps.launch('org.example.Two.desktop');
    assert.deepEqual(apps.launching(), [{ pid: a, app: 'foot.desktop' }, { pid: b, app: 'foot.desktop' }, { pid: c, app: 'org.example.Two.desktop' }]);
    assert.equal(apps.appOf(a, 'whatever'), 'foot.desktop');
    assert.equal(apps.appOf(999, 'foot'), 'foot.desktop');
    assert.equal(apps.appOf(999, 'FOOT'), 'foot.desktop');
    assert.equal(apps.appOf(999, 'two-wm'), 'org.example.Two.desktop');
    assert.equal(apps.appOf(999, 'org.example.Two'), 'org.example.Two.desktop');
    assert.equal(apps.appOf(999, 'other'), undefined);
    apps.mapped(b, 'foot');
    // Another process's window of the application (a launcher that forks) ends the oldest launch of it.
    apps.mapped(555, 'two-wm');
    assert.deepEqual(apps.launching(), [{ pid: a, app: 'foot.desktop' }]);
    started[0].exit(1 << 8, 'foot: warn: x\nfoot: error: no wayland\n\n');
    started[1].exit(0);
    await pause(0);
    assert.deepEqual(failed, [{ app: 'foot.desktop', pid: a, code: 1, signal: null, stderr: 'foot: error: no wayland', unfetched: undefined }]);
    assert.deepEqual(apps.launching(), []);
    assert.deepEqual(launches, [1, 2, 3, 2, 1, 0]);
    assert.equal(apps.appOf(a, ''), undefined);
    assert.ok(LAUNCH_MS >= 10_000);
  });

  it("a window of a launcher on the desktop that is an application's own entry is the application's", async () => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    f.put('/usr/share/applications/other.desktop', entry({ Name: 'Other', Exec: 'foot' }));
    // A link to the application's entry (as /etc/skel/Desktop has them), a copy under another name, one that differs.
    f.link(`${DESKTOP}/foot.desktop`, '/usr/share/applications/foot.desktop');
    f.put(`${DESKTOP}/mine.desktop`, entry({ Name: 'Foot', Exec: 'foot' }));
    f.put(`${DESKTOP}/other.desktop`, entry({ Name: 'Other', Exec: 'foot --title=mine' }));
    const { apps, started } = registry(f);
    const linked = await apps.launch(`${DESKTOP}/foot.desktop`);
    const named = await apps.launch(`${DESKTOP}/mine.desktop`);
    const differs = await apps.launch(`${DESKTOP}/other.desktop`);
    assert.equal(apps.appOf(linked, 'foot'), 'foot.desktop');
    assert.equal(apps.appOf(named, 'foot'), `${DESKTOP}/mine.desktop`);
    assert.equal(apps.appOf(differs, 'foot'), `${DESKTOP}/other.desktop`);
    // What was launched is what is starting (the icon on the desktop shows it); the application's window ends it.
    assert.deepEqual(apps.launching(), [{ pid: linked, app: `${DESKTOP}/foot.desktop` }, { pid: named, app: `${DESKTOP}/mine.desktop` }, { pid: differs, app: `${DESKTOP}/other.desktop` }]);
    apps.mapped(555, 'foot');
    assert.deepEqual(apps.launching().map((l) => l.pid), [named, differs]);
    for (const s of started) s.exit(0);
    await pause(0);
  });

  it('launchers in a folder on the desktop are launchers (one folder down, not two); a link is its application', async () => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    f.link(`${DESKTOP}/示例/foot.desktop`, '/usr/share/applications/foot.desktop');
    f.put(`${DESKTOP}/示例/mine.desktop`, entry({ Name: 'Mine', Exec: 'foot' }));
    f.put(`${DESKTOP}/示例/deeper/far.desktop`, entry({ Name: 'Far', Exec: 'foot' }));
    const { apps, started } = registry(f);
    const list = await apps.list();
    assert.deepEqual(list.filter((a) => a.desktop).map((a) => a.id), [`${DESKTOP}/示例/foot.desktop`, `${DESKTOP}/示例/mine.desktop`]);
    const pid = await apps.launch(`${DESKTOP}/示例/foot.desktop`);
    assert.equal(apps.appOf(pid, 'foot'), 'foot.desktop');
    for (const s of started) s.exit(0);
    await pause(0);
  });

  /** The registry's clock and timers in the test's hands: `pass(ms)` is that much time, and what was due in it done. */
  const clock = (): { pass(ms: number): Promise<void>; restore(): void } => {
    let now = 1000;
    mock.timers.enable({ apis: ['setTimeout'] });
    const perf = mock.method(performance, 'now', () => now);
    // The reads the timers start are promises of the fake files: a few turns of the loop finish them.
    const idle = async (): Promise<void> => {
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    };
    return {
      async pass(ms) {
        for (let i = 0; i < ms; i++) {
          now++;
          mock.timers.tick(1);
        }
        await idle();
      },
      restore() {
        perf.mock.restore();
        mock.timers.reset();
      },
    };
  };

  it('while watched, reads again once changes settle and says so once, only when something changed', async () => {
    const t = clock();
    try {
      const f = new Files();
      f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
      const { apps, changed } = registry(f);
      apps.watch('embedder', true);
      await t.pass(0);
      assert.equal(f.watches.length, 1);
      assert.ok(f.watches[0].dirs.includes('/usr/share/applications') && f.watches[0].dirs.includes('/root/.local/share/applications') && f.watches[0].dirs.includes(DESKTOP));
      const reads = f.reads;
      // Listed from what was read while watched.
      await apps.list();
      assert.equal(f.reads, reads);
      f.put('/usr/share/applications/b.desktop', entry({ Name: 'B', Exec: 'x' }));
      f.change();
      f.change();
      f.change();
      await t.pass(250);
      assert.equal(changed(), 1);
      assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop', 'b.desktop']);
      // Watched again: the new read's directories.
      assert.equal(f.watches.filter((w) => w.on).length, 1);
      f.change();
      await t.pass(250);
      assert.equal(changed(), 1);
      apps.watch('embedder', false);
      assert.equal(f.watches.filter((w) => w.on).length, 0);
      f.put('/usr/share/applications/c.desktop', entry({ Name: 'C', Exec: 'x' }));
      f.change();
      await t.pass(250);
      assert.equal(changed(), 1);
      // Unwatched, a list reads anew.
      assert.equal((await apps.list()).length, 3);
    } finally {
      t.restore();
    }
  });

  it('first watch reuses an in-flight or just-completed scan instead of rescanning unconditionally', async () => {
    const t = clock();
    try {
      const f = new Files();
      f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
      const { apps, changed } = registry(f);
      // Unwatched list right before watch (as desktop's initial refresh() before attach).
      assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop']);
      const readsAfterList = f.reads;
      apps.watch('page', true);
      await t.pass(0);
      assert.equal(f.reads, readsAfterList, 'reuses the fresh scan without an immediate second gather');
      assert.equal(f.watches.filter((w) => w.on).length, 1);
      // A file written before the watch attached is still picked up by the settled reread.
      f.put('/usr/share/applications/b.desktop', entry({ Name: 'B', Exec: 'x' }));
      await t.pass(150);
      assert.equal(changed(), 1);
      assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop', 'b.desktop']);
      apps.watch('page', false);
    } finally {
      t.restore();
    }
  });

  it('recovers cleanly when an initial scan rejects before or during first watch()', async () => {
    const t = clock();
    try {
      const f = new Files();
      f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
      let failOnce = true;
      const origList = f.list.bind(f);
      f.list = async (dir) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient scan failure');
        }
        return origList(dir);
      };
      const { apps } = registry(f);
      await assert.rejects(apps.list(), /transient scan failure/);
      // First watch after a failed scan must start a fresh scan and register directory watches.
      apps.watch('page', true);
      await t.pass(0);
      assert.equal(f.watches.filter((w) => w.on).length, 1);
      assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop']);
      apps.watch('page', false);

      // In-flight scan reused by watch() that rejects must not leave fresh stuck or emit unhandledRejection.
      let rejectPending!: (err: Error) => void;
      f.list = () => new Promise((_, rej) => (rejectPending = rej));
      const pending = apps.list();
      apps.watch('page', true);
      await t.pass(0);
      rejectPending(new Error('mid-flight failure'));
      await assert.rejects(pending, /mid-flight failure/);
      await t.pass(0);
      f.list = origList;
      assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop']);
      apps.watch('page', false);
    } finally {
      t.restore();
    }
  });

  it('reads again once changes have been quiet for 100 ms, or a second after the first while they go on', async () => {
    const t = clock();
    try {
      const f = new Files();
      f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
      const { apps, changed } = registry(f);
      apps.watch('embedder', true);
      await t.pass(0);
      for (let i = 0; i < 6; i++) {
        f.put(`/usr/share/applications/x${i}.desktop`, entry({ Name: 'X', Exec: 'x' }));
        f.change();
        await t.pass(20);
      }
      // The last of them was 20 ms ago: quiet for 100 ms is 80 ms from now.
      await t.pass(79);
      assert.equal(changed(), 0, 'not while they have been quiet for less than 100 ms');
      await t.pass(1);
      assert.equal(changed(), 1, 'six changes close together, told once');
      await t.pass(300);
      assert.equal(changed(), 1);
      // Changes that go on, 30 ms apart: told a second after the first of them, and not before.
      let at = 0;
      for (let i = 0; i * 30 < 1600; i++) {
        f.put(`/usr/share/applications/y${i}.desktop`, entry({ Name: 'Y', Exec: 'x' }));
        f.change();
        await t.pass(30);
        if (!at && changed() === 2) at = (i + 1) * 30;
      }
      assert.equal(at, 1020, 'told in the 30 ms that hold the second after the first of the changes');
      apps.watch('embedder', false);
    } finally {
      t.restore();
    }
  });

  /** A registry with foot.desktop, on the test's clock; `held`: what spawn() waits for (its program still loading). */
  const launcher = (): ReturnType<typeof registry> & { hold(p: Promise<void> | null): void } => {
    const f = new Files();
    f.nodes.set('/root', 'dir');
    f.put('/usr/bin/foot', 'x', 0o755);
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    let held: Promise<void> | null = null;
    return { ...registry(f, undefined, () => held ?? Promise.resolve()), hold: (p) => (held = p) };
  };

  it('a launch is starting while its own program loads (a download takes what it takes), for as long as that takes, then LAUNCH_MS in all', async () => {
    const t = clock();
    try {
      const { apps, hold, launches } = launcher();
      let letGo!: () => void;
      hold(new Promise((r) => (letGo = r)));
      // spawn() has not answered (its program loads): starting from the first moment, for five minutes.
      const first = apps.launch('foot.desktop');
      await t.pass(0);
      assert.deepEqual(apps.launching(), [{ pid: 0, app: 'foot.desktop' }]);
      await t.pass(300_000);
      assert.deepEqual(apps.launching(), [{ pid: 0, app: 'foot.desktop' }]);
      hold(null);
      letGo();
      const pid = await first;
      // Loaded: the whole of LAUNCH_MS from now.
      await t.pass(LAUNCH_MS - 1);
      assert.deepEqual(apps.launching(), [{ pid, app: 'foot.desktop' }]);
      await t.pass(1);
      assert.deepEqual(apps.launching(), []);
      assert.deepEqual(launches, [1, 0]);
    } finally {
      t.restore();
    }
  });

  it('LAUNCH_MS is the time a launch has in all while its program does not load: what it executes loading pauses it, never starts it again', async () => {
    const t = clock();
    try {
      const { apps, started } = launcher();
      // A wrapper that executes something every 20 s (each loaded at once), and no window: given up on at 30 s of running.
      await apps.launch('foot.desktop');
      for (let i = 0; i < 2; i++) {
        await t.pass(20_000);
        if (apps.launching().length) (started[0].loading!(true), started[0].loading!(false));
      }
      assert.equal(LAUNCH_MS, 30_000);
      assert.deepEqual(apps.launching(), [], 'given up on after 30 s of running, the execs every 20 s notwithstanding');
      // env prog: env runs 10 s, then executes prog, which loads for ten minutes: still starting; then 20 s more, not 30.
      const pid = await apps.launch('foot.desktop');
      await t.pass(10_000);
      started[1].loading!(true);
      await t.pass(600_000);
      assert.deepEqual(apps.launching(), [{ pid, app: 'foot.desktop' }], 'still starting while what it executes loads');
      started[1].loading!(false);
      await t.pass(LAUNCH_MS - 10_000 - 1);
      assert.equal(apps.launching().length, 1);
      await t.pass(1);
      assert.deepEqual(apps.launching(), []);
      // Given up on: the same application launched again starts again.
      const again = await apps.launch('foot.desktop');
      assert.deepEqual(apps.launching(), [{ pid: again, app: 'foot.desktop' }]);
      for (const s of started) s.exit(0);
      await t.pass(0);
    } finally {
      t.restore();
    }
  });

  it('a launch that is done (its window, given up on, failed, quit) has the host stop telling it of loads, at once', async () => {
    const t = clock();
    try {
      const { apps, started, hold } = launcher();
      // Its window, by pid; given up on; quit without one; a window of its application before spawn() answered.
      const a = await apps.launch('foot.desktop');
      started[0].loading!(true);
      started[0].loading!(false);
      assert.equal(started[0].offs, 0);
      apps.mapped(a, 'foot');
      await apps.launch('foot.desktop');
      await t.pass(LAUNCH_MS);
      await apps.launch('foot.desktop');
      started[2].exit(1 << 8);
      await t.pass(0);
      let letGo!: () => void;
      hold(new Promise((r) => (letGo = r)));
      const d = apps.launch('foot.desktop');
      await t.pass(0);
      apps.mapped(999, 'foot');
      hold(null);
      letGo();
      await d;
      assert.deepEqual(started.map((s) => s.offs), [1, 1, 1, 1]);
      assert.deepEqual(apps.launching(), []);
      for (const s of started) s.exit(0);
      await t.pass(0);
      assert.deepEqual(started.map((s) => s.offs), [1, 1, 1, 1], 'once');
    } finally {
      t.restore();
    }
  });

  it('a launch that cannot load its program (it could not be fetched) says so: by its last load, cleared by a later one that loaded', async () => {
    const t = clock();
    try {
      const { apps, started, failed, hold } = launcher();
      // env, which ran, could not execute prog (unfetched), and quits.
      const a = await apps.launch('foot.desktop');
      started[0].loading!(true);
      started[0].loading!(false, true);
      started[0].exit(127 << 8, 'env: cannot execute prog: Input/output error');
      // A wrapper that could not execute one, then executed another that loaded, then quit (for another reason).
      const b = await apps.launch('foot.desktop');
      started[1].loading!(true);
      started[1].loading!(false, true);
      started[1].loading!(true);
      started[1].loading!(false);
      started[1].exit(1 << 8, 'prog: no wayland');
      await t.pass(0);
      assert.deepEqual(failed, [
        { app: 'foot.desktop', pid: a, code: 127, signal: null, stderr: 'env: cannot execute prog: Input/output error', unfetched: true },
        { app: 'foot.desktop', pid: b, code: 1, signal: null, stderr: 'prog: no wayland', unfetched: undefined },
      ]);
      // One spawn() refuses (its own program could not be fetched): no longer starting, refused as spawn() was.
      const refused = Promise.reject(Object.assign(new Error('EIO: cannot fetch'), { errno: 5, unfetched: true }));
      refused.catch(() => {});
      hold(refused);
      await assert.rejects(apps.launch('foot.desktop'), (err: { errno?: number; unfetched?: boolean }) => err.errno === 5 && err.unfetched === true);
      assert.deepEqual(apps.launching(), []);
    } finally {
      t.restore();
    }
  });

  it("two reads that overlap: the later one's answer stays (an earlier one that ends after it does not undo it)", async () => {
    let letGo: (() => void) | null = null;
    // The first read waits at the icon theme's directories (the entries read by then), until let go.
    class Slow extends Files {
      held = true;
      override async list(path: string): Promise<{ name: string; dir: boolean }[] | null> {
        if (path === '/root/.icons/hicolor' && this.held) {
          this.held = false;
          await new Promise<void>((r) => (letGo = r));
        }
        return super.list(path);
      }
    }
    const f = new Slow();
    f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
    const { apps } = registry(f);
    const older = apps.list();
    for (let i = 0; i < 20 && !letGo; i++) await pause(0);
    assert.ok(letGo, 'the first read is held');
    f.put('/usr/share/applications/b.desktop', entry({ Name: 'B', Exec: 'x' }));
    assert.deepEqual((await apps.list()).map((a) => a.id), ['a.desktop', 'b.desktop']);
    assert.equal(apps.appOf(999, 'b'), 'b.desktop');
    letGo!();
    assert.deepEqual((await older).map((a) => a.id), ['a.desktop']);
    assert.equal(apps.appOf(999, 'b'), 'b.desktop', 'what the later read found stays');
  });

  it('a directory that tells of a change each time it is watched (its storage never read: Restart all along) is read again less and less often', async () => {
    const t = clock();
    try {
      let reads = 0;
      class Echo extends Files {
        override async list(path: string): Promise<{ name: string; dir: boolean }[] | null> {
          if (path === '/usr/share/applications') reads++;
          return super.list(path);
        }
        override watch(dirs: string[], changed: () => void): () => void {
          const off = super.watch(dirs, changed);
          void Promise.resolve().then(() => this.watches.at(-1)?.on && changed());
          return off;
        }
      }
      const f = new Echo();
      f.put('/usr/share/applications/a.desktop', entry({ Name: 'A', Exec: 'x' }));
      const { apps, changed } = registry(f);
      apps.watch('embedder', true);
      for (let i = 0; i < 600; i++) await t.pass(100);
      assert.ok(reads <= 20, `${reads} reads in a minute`);
      // What does change is still found, in ten seconds at most.
      f.put('/usr/share/applications/b.desktop', entry({ Name: 'B', Exec: 'x' }));
      for (let i = 0; i < 100 && changed() === 0; i++) await t.pass(100);
      assert.equal(changed(), 1);
      apps.watch('embedder', false);
    } finally {
      t.restore();
    }
  });
});

describe('the registry: Link entries in web windows (docs/desktop.md 网页窗口)', () => {
  const link = (name: string, url: string): string => entry({ Type: 'Link', Name: name, URL: url });

  it("what launch() opens: a page of the box's own server (http: on its hosts), with its port and path; no other address", async () => {
    const f = new Files();
    f.put('/usr/share/applications/foot.desktop', entry({ Name: 'Foot', Exec: 'foot' }));
    const pages: [string, number, string][] = [
      ['http://localhost:8123/index.html?id=1#top', 8123, '/index.html?id=1#top'],
      ['http://127.0.0.2/', 80, '/'],
      ['http://app.localhost:3000/a/b', 3000, '/a/b'],
      ['http://0.0.0.0:5000', 5000, '/'],
      ['http://10.0.2.15:81/x', 81, '/x'],
      ['http://[::1]:8080/', 8080, '/'],
    ];
    pages.forEach(([url], i) => f.put(`/usr/share/applications/p${i}.desktop`, link(`P${i}`, url)));
    const other = ['https://localhost:8443/', 'http://example.com/', 'https://example.com/', 'http://192.168.1.2:8123/', 'http://localhost.example/', 'gopher://localhost/', 'file:///etc/passwd'];
    other.forEach((url, i) => f.put(`/usr/share/applications/o${i}.desktop`, link(`O${i}`, url)));
    const bad = ['http://u:p@localhost:8123/', `http://localhost:8123/${'a'.repeat(2048)}`, 'not an address'];
    bad.forEach((url, i) => f.put(`/usr/share/applications/b${i}.desktop`, link(`B${i}`, url)));
    const { apps } = registry(f);
    for (const [i, [url, port, path]] of pages.entries()) assert.deepEqual(await apps.webLaunch(`p${i}.desktop`), { app: `p${i}.desktop`, name: `P${i}`, url, port, path });
    for (const [i, url] of other.entries()) await assert.rejects(apps.webLaunch(`o${i}.desktop`), errno(95), url);
    for (const [i, url] of bad.entries()) await assert.rejects(apps.webLaunch(`b${i}.desktop`), errno(22), url);
    assert.equal(await apps.webLaunch('foot.desktop'), null);
    assert.equal(await apps.webLaunch('none.desktop'), null);
    await assert.rejects(apps.webLaunch('p0.desktop', { uris: ['http://localhost:8123/'] }), errno(22));
    await assert.rejects(apps.launch('p0.desktop'), errno(95));
    // Listed all the same (the desktop's launcher too): launch() says which open.
    assert.equal((await apps.list()).filter((a) => a.type === 'Link').length, pages.length + other.length + bad.length);
  });

  it('SingleMainWindow=true: an entry that should have one window (the desktop raises it)', async () => {
    const f = new Files();
    f.put('/usr/share/applications/one.desktop', entry({ Name: 'One', Exec: 'x', SingleMainWindow: 'true' }));
    f.put('/usr/share/applications/many.desktop', entry({ Name: 'Many', Exec: 'x', SingleMainWindow: 'false' }));
    f.put('/usr/share/applications/page.desktop', entry({ Type: 'Link', Name: 'Page', URL: 'http://localhost:8123/', SingleMainWindow: 'true' }));
    f.put('/usr/share/applications/other.desktop', link('Other', 'http://localhost:8124/'));
    const { apps } = registry(f);
    assert.deepEqual((await apps.list()).map((a) => [a.id, a.singleMainWindow]).sort(), [['many.desktop', undefined], ['one.desktop', true], ['other.desktop', undefined], ['page.desktop', true]]);
  });
});

describe('tools/toolchain/desktop.mjs', () => {
  it('puts h5box\'s own entries and icons next to the programs: the office programs\' and foot\'s own, app.svg for the rest', () => {
    const own = (f: string): Buffer => fs.readFileSync(new URL(`../../tools/toolchain/desktop/${f}`, import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-desktop-'));
    try {
      for (const p of ['wordcraft', 'gridcraft', 'deckcraft', 'pdfcraft', 'modeling', 'cadcraft', 'photocraft', 'foot', 'es2gears']) fs.writeFileSync(path.join(dir, `${p}.wasm`), '');
      fs.writeFileSync(path.join(dir, 'wordcraft.svg'), 'stale');
      execFileSync(process.execPath, [new URL('../../tools/toolchain/desktop.mjs', import.meta.url).pathname, dir], { stdio: 'pipe' });
      const same = (out: string, src: string): boolean => fs.readFileSync(path.join(dir, out)).equals(own(src));
      assert.deepEqual(
        [
          ['wordcraft.desktop', 'wordcraft.desktop'], ['wordcraft.svg', 'wordcraft.svg'],
          ['gridcraft.desktop', 'gridcraft.desktop'], ['gridcraft.svg', 'gridcraft.svg'],
          ['deckcraft.desktop', 'deckcraft.desktop'], ['deckcraft.svg', 'deckcraft.svg'],
          ['pdfcraft.desktop', 'pdfcraft.desktop'], ['pdfcraft.svg', 'pdfcraft.svg'],
          ['modeling.desktop', 'modeling.desktop'], ['modeling.svg', 'modeling.svg'],
          ['cadcraft.desktop', 'cadcraft.desktop'], ['cadcraft.svg', 'cadcraft.svg'],
          ['photocraft.desktop', 'photocraft.desktop'], ['photocraft.svg', 'photocraft.svg'],
          ['foot.desktop', 'foot.desktop'], ['foot.svg', 'foot.svg'], ['foot.png', 'foot.png'],
          ['es2gears.desktop', 'es2gears.desktop'], ['es2gears.svg', 'app.svg'],
        ].map(([out, src]) => [out, same(out, src)]),
        [['wordcraft.desktop', true], ['wordcraft.svg', true], ['gridcraft.desktop', true], ['gridcraft.svg', true],
          ['deckcraft.desktop', true], ['deckcraft.svg', true], ['pdfcraft.desktop', true], ['pdfcraft.svg', true],
          ['modeling.desktop', true], ['modeling.svg', true], ['cadcraft.desktop', true], ['cadcraft.svg', true],
          ['photocraft.desktop', true], ['photocraft.svg', true], ['foot.desktop', true],
          ['foot.svg', true], ['foot.png', true], ['es2gears.desktop', true], ['es2gears.svg', true]],
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the kernel's display host: what a launch hears of its program loading (Kernel.onLoad)", () => {
  it('hears of the process it started (what it executes in place), not of those under it; after off(), nothing, its entry gone', async () => {
    type Proc = { pid: number; parent: Proc | null };
    const k = {
      onLoad: null as ((p: Proc, on: boolean, unfetched?: boolean) => void) | null,
      spawn: async () => ({ pid: 7, parent: null }),
      waitExit: () => new Promise<number>(() => {}),
    };
    const host = new KernelDisplayHost(k as never, {} as never);
    const loads = (host as unknown as { loads: Map<number, unknown> }).loads;
    const heard: unknown[][] = [];
    const { pid, off } = await host.spawn('/usr/bin/env', ['env', 'prog'], {}, '/', (...a) => void heard.push(a));
    const proc: Proc = { pid, parent: null };
    const child: Proc = { pid: 8, parent: proc };
    // A child it forks loads what it loads: not the launch's.
    k.onLoad!(child, true);
    k.onLoad!(child, false, true);
    assert.deepEqual(heard, []);
    // env executes prog in place: heard, with whether it could not be fetched.
    k.onLoad!(proc, true);
    k.onLoad!(proc, false, true);
    assert.deepEqual(heard, [[true, undefined], [false, true]]);
    // The launch is done: no launch waits, the list is empty, and execs after are heard by none.
    off();
    assert.equal(loads.size, 0);
    for (let i = 0; i < 1000; i++) k.onLoad!(proc, i % 2 === 0);
    assert.equal(heard.length, 2);
    assert.equal(loads.size, 0);
  });
});
