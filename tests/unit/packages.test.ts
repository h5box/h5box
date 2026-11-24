// Application packages (docs/app-packages.md), without a kernel: the manifest and its checks, the registry's packages
// (apps.ts over packages.ts) with files of its own: precedence, a desktop entry of the same ID, what apps() lists, icons,
// launch's web window, watching the two directories (a directory first, its manifest after); and a package's files as
// the Portal gives them: paths, methods, Content-Type, large files.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Apps, type AppsEvents } from '../../src/display/apps.ts';
import type { BoxFiles } from '../../src/display/host.ts';
import { contentType, INLINE_MAX, MAX_MANIFEST, packageFile, packagePath, parseManifest, requestPath } from '../../src/display/packages.ts';
import { portalAt, portalName } from '../../src/portal/protocol.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const USER = '/root/.local/share/h5box/apps';
const SYSTEM = '/usr/share/h5box/apps';
const errno = (n: number) => (err: unknown): boolean => (err as { errno?: number }).errno === n;

/** Files of a box of its own: paths to bytes or directories, symbolic links; watches told of a name's coming, going or being written in their directory. */
class Files implements BoxFiles {
  readonly nodes = new Map<string, Uint8Array | 'dir' | { link: string } | 'device'>([['/', 'dir']]);
  watches: { dirs: string[]; changed: () => void; on: boolean }[] = [];
  reads: string[] = [];
  /** Called when `stat` is asked about a path (the test's hook into a scan). */
  onStat: ((path: string) => void) | null = null;

  put(path: string, data: string | Uint8Array | 'device'): void {
    this.mkdir(path.slice(0, path.lastIndexOf('/')));
    this.nodes.set(path, data === 'device' || data instanceof Uint8Array ? data : enc.encode(data));
    this.changed(path);
  }

  mkdir(path: string): void {
    for (let p = path; p; p = p.slice(0, p.lastIndexOf('/'))) {
      if (this.nodes.has(p)) break;
      this.nodes.set(p, 'dir');
      this.changed(p);
    }
  }

  link(path: string, target: string): void {
    this.mkdir(path.slice(0, path.lastIndexOf('/')));
    this.nodes.set(path, { link: target });
    this.changed(path);
  }

  remove(path: string): void {
    for (const p of [...this.nodes.keys()]) if (p === path || p.startsWith(`${path}/`)) this.nodes.delete(p);
    this.changed(path);
  }

  /** As inotify on the directories watched: a name in one of them came, went or was written. */
  private changed(path: string): void {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    for (const w of this.watches) if (w.on && w.dirs.some((d) => d === parent || (!this.nodes.has(d) && d.startsWith(`${path}/`)))) w.changed();
  }

  private resolve(path: string): string {
    const n = this.nodes.get(path);
    return n && typeof n === 'object' && 'link' in n ? this.resolve(n.link) : path;
  }

  stat(path: string): { dir: boolean; mode: number; size: number } | null {
    this.onStat?.(path);
    const n = this.nodes.get(this.resolve(path));
    if (!n) return null;
    if (n === 'dir') return { dir: true, mode: 0o755, size: 0 };
    return { dir: false, mode: 0o644, size: n === 'device' ? 0 : (n as Uint8Array).byteLength };
  }

  list(path: string): { name: string; dir: boolean }[] | null {
    const p = this.resolve(path);
    if (this.nodes.get(p) !== 'dir') return null;
    const names = [...this.nodes.keys()].filter((k) => k !== p && k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'));
    return names.map((k) => ({ name: k.slice(p.length + 1), dir: this.stat(k)?.dir === true }));
  }

  async read(path: string, max: number): Promise<Uint8Array | null> {
    await new Promise((r) => setImmediate(r));
    this.reads.push(path);
    const n = this.nodes.get(this.resolve(path));
    if (n === 'device') throw new Error(`read ${path}: a device has no end`);
    return n instanceof Uint8Array && n.byteLength <= max ? n : null;
  }

  async copyDir(): Promise<void> {}

  watch(dirs: string[], changed: () => void): () => void {
    const w = { dirs, changed, on: true };
    this.watches.push(w);
    return () => void (w.on = false);
  }
}

const manifest = (o: Record<string, unknown>): string => JSON.stringify(o);
const notes = (over: Record<string, unknown> = {}): string => manifest({ id: 'org.example.notes', name: 'Notes', 'name@zh-CN': '笔记', icon: 'icon.svg', entry: 'index.html', ...over });

function registry(files = new Files()) {
  const logs: string[] = [];
  let changes = 0;
  const events: AppsEvents = { changed: () => changes++, launches: () => {}, failed: () => {}, log: (m) => logs.push(m) };
  const apps = new Apps(files, async () => ({ pid: 1, exited: new Promise(() => {}) }), () => ({}), events);
  return { files, apps, logs, changes: () => changes };
}

const until = async (what: string, test: () => boolean | Promise<boolean>, ms = 3000): Promise<void> => {
  for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 10))) if (await test()) return;
  assert.fail(what);
};

describe('packages: the manifest', () => {
  it('takes id, name, entry; name@<lang>, icon, version, comment; keys it does not know are ignored and said', () => {
    const { pkg, ignored } = parseManifest(enc.encode(notes({ version: '1.0', comment: 'Takes notes', 'name@zh': '记事', 'x-tool': 1 })), `${USER}/org.example.notes`, 'org.example.notes');
    assert.deepEqual(pkg, {
      id: 'org.example.notes',
      dir: `${USER}/org.example.notes`,
      file: `${USER}/org.example.notes/manifest.json`,
      name: 'Notes',
      names: { zh_CN: '笔记', zh: '记事' },
      entry: 'index.html',
      icon: 'icon.svg',
      version: '1.0',
      comment: 'Takes notes',
    });
    assert.deepEqual(ignored, ['x-tool']);
  });

  it('refuses what is no manifest, saying why', () => {
    const bad = (text: string | Uint8Array, re: RegExp, name = 'org.example.notes') =>
      assert.throws(() => parseManifest(typeof text === 'string' ? enc.encode(text) : text, `${USER}/${name}`, name), re);
    bad('{', /no JSON/);
    bad(new Uint8Array([0x7b, 0xff, 0x7d]), /no JSON in UTF-8/);
    bad('[]', /no JSON object/);
    bad('null', /no JSON object/);
    bad(manifest({ name: 'N', entry: 'i.html' }), /id is missing/);
    bad(notes({ name: '' }), /name is not a string/);
    bad(notes({ entry: undefined }), /entry is missing/);
    bad(notes({ entry: 3 }), /entry is not a string/);
    bad(notes({ id: 'Org.Example' }), /id "Org\.Example" is not 1 to 128 of a-z/, 'Org.Example');
    bad(notes({ id: 'a/b' }), /is not 1 to 128/);
    bad(notes({ id: 'a'.repeat(129) }), /is not 1 to 128/, 'a'.repeat(129));
    bad(notes(), /its id is org\.example\.notes, not the name of its directory/, 'org.example.other');
    for (const entry of ['../x.html', '/index.html', 'a//b.html', './i.html', 'a/', 'a\0b']) bad(notes({ entry }), /entry .* is no path within the package/);
    bad(notes({ icon: '../icon.svg' }), /icon .* is no path within the package/);
    bad(notes({ comment: 7 }), /comment is not a string/);
    bad(notes({ 'name@C': 'x' }), /name@C: C is no language tag/);
    bad(notes({ 'name@zh': 1 }), /name@zh is not a string/);
  });

  it('paths within a package: relative, no empty, "." or ".." segment, no NUL', () => {
    assert.deepEqual(packagePath('a/b c/d.js'), ['a', 'b c', 'd.js']);
    for (const p of ['', '/a', 'a/../b', 'a//b', 'a/./b', 'a\0', 'x/'.repeat(600)]) assert.equal(packagePath(p), null, p);
  });
});

describe('packages: the registry', () => {
  it("lists packages of both directories, the user's over the system's; a bad one hides none and is said; a desktop entry of the same ID wins", async () => {
    const { files, apps, logs } = registry();
    files.put(`${SYSTEM}/org.example.notes/manifest.json`, notes({ name: 'System notes' }));
    files.put(`${USER}/org.example.notes/manifest.json`, notes({ name: 'My notes' }));
    files.put(`${SYSTEM}/org.example.calc/manifest.json`, manifest({ id: 'org.example.calc', name: 'Calc', entry: 'calc.html' }));
    files.put(`${USER}/org.example.calc/manifest.json`, '{ not json');
    files.put(`${USER}/wrong.name/manifest.json`, notes());
    files.put(`${USER}/empty/manifest.json`, '');
    files.put(`${USER}/device/manifest.json`, 'device');
    files.put(`${USER}/large/manifest.json`, ' '.repeat(MAX_MANIFEST + 1));
    files.mkdir(`${USER}/none`);
    files.put(`${USER}/stray.json`, '{}');
    files.put('/usr/share/applications/same.desktop', '[Desktop Entry]\nType=Application\nName=Same\nExec=/bin/true\n');
    files.put('/bin/true', '');
    files.put(`${SYSTEM}/same.desktop/manifest.json`, manifest({ id: 'same.desktop', name: 'Package', entry: 'i.html' }));
    const list = await apps.list({ lang: 'zh-CN' });
    assert.deepEqual(
      list.map((a) => [a.id, a.type, a.name]),
      [
        ['same.desktop', 'Application', 'Same'],
        ['org.example.notes', 'Package', '笔记'],
        ['org.example.calc', 'Package', 'Calc'],
      ],
    );
    assert.deepEqual(list[1], {
      id: 'org.example.notes',
      type: 'Package',
      name: '笔记',
      icon: `${USER}/org.example.notes/icon.svg`,
      entry: 'index.html',
      categories: [],
      mimeTypes: [],
      file: `${USER}/org.example.notes/manifest.json`,
    });
    assert.equal((await apps.list()).find((a) => a.id === 'org.example.notes')?.name, 'My notes');
    assert.deepEqual(logs.filter((l) => l.includes('/h5box/apps')).sort(), [
      `display: ${USER}/device is left out: its manifest.json is empty`,
      `display: ${USER}/empty is left out: its manifest.json is empty`,
      `display: ${USER}/large is left out: its manifest.json has more than ${MAX_MANIFEST} bytes`,
      `display: ${USER}/none is left out: it has no manifest.json`,
      `display: ${USER}/org.example.calc is left out: manifest.json: it is no JSON in UTF-8 (${(() => { try { JSON.parse('{ not json'); } catch (e) { return (e as Error).message.slice(0, 80); } })()})`,
      `display: ${USER}/wrong.name is left out: manifest.json: its id is org.example.notes, not the name of its directory`,
      `display: ${SYSTEM}/same.desktop is left out: a desktop entry has the ID same.desktop, and it wins`,
    ]);
    // Nothing was read that has no end, nor what is past the limit.
    assert.ok(!files.reads.some((r) => /device|large|empty/.test(r)), files.reads.join());
  });

  it('draws its icon by id (icon() of the absolute path in the package), launches its entry in a web window', async () => {
    const { files, apps } = registry();
    files.put(`${SYSTEM}/org.example.notes/manifest.json`, notes({ entry: 'pages/main page.html' }));
    files.put(`${SYSTEM}/org.example.notes/icon.svg`, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    files.put(`${SYSTEM}/org.example.plain/manifest.json`, manifest({ id: 'org.example.plain', name: 'Plain', entry: 'i.html' }));
    assert.equal((await apps.icon('org.example.notes'))?.type, 'image/svg+xml');
    assert.equal((await apps.icon(`${SYSTEM}/org.example.notes/icon.svg`))?.type, 'image/svg+xml');
    assert.equal(await apps.icon('org.example.plain'), null);
    // An icon, or a desktop entry, that is a device: nothing to read (it would not end), none shown.
    files.put('/dev/zero', 'device');
    files.put(`${SYSTEM}/org.example.dev/manifest.json`, manifest({ id: 'org.example.dev', name: 'Dev', entry: 'i.html', icon: 'icon.png' }));
    files.link(`${SYSTEM}/org.example.dev/icon.png`, '/dev/zero');
    files.link('/usr/share/applications/zero.desktop', '/dev/zero');
    assert.equal(await apps.icon('org.example.dev'), null);
    assert.deepEqual((await apps.list()).map((a) => a.id).sort(), ['org.example.dev', 'org.example.notes', 'org.example.plain']);
    assert.deepEqual(await apps.webLaunch('org.example.notes'), {
      app: 'org.example.notes',
      name: 'Notes',
      url: `file://${SYSTEM}/org.example.notes/pages/main%20page.html`,
      path: '/pages/main%20page.html',
    });
    await assert.rejects(apps.webLaunch('org.example.notes', { files: ['/tmp/a'] }), errno(22));
    // Not as a program (it has no Exec): launch() goes by webLaunch() first; the registry's own launch() knows no such program.
    await assert.rejects(apps.launch('org.example.notes'), errno(2));
  });

  it('watches the two directories: a package directory, then its manifest, comes; a change elsewhere in it is no change; it goes with its directory', async () => {
    const { files, apps, changes } = registry();
    apps.watch('test', true);
    const ids = async () => (await apps.list()).map((a) => a.id);
    await until('the watch', () => files.watches.some((w) => w.on));
    // The manifest is written while the scan that found its directory is under way: the directory was not watched yet.
    files.onStat = (path) => {
      if (path !== `${USER}/org.example.notes/manifest.json`) return;
      files.onStat = null;
      queueMicrotask(() => files.put(path, notes()));
    };
    files.mkdir(`${USER}/org.example.notes`);
    await until('registered', async () => (await ids()).includes('org.example.notes'));
    const told = changes();
    assert.ok(told >= 1);
    files.put(`${USER}/org.example.notes/app.js`, 'x');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(changes(), told, 'another file of it changed: the registry did not');
    files.remove(`${USER}/org.example.notes`);
    await until('gone', async () => !(await ids()).includes('org.example.notes'));
    apps.watch('test', false);
  });
});

describe("packages: the Portal's files", () => {
  it('parses a package portal\'s address and names it as the shim\'s attribute has it', () => {
    assert.deepEqual(portalAt('b1/app/org.example.notes/a/b.js'), { portal: { box: 'b1', app: 'org.example.notes' }, path: '/a/b.js' });
    assert.deepEqual(portalAt('b1/8080'), { portal: { box: 'b1', port: 8080 }, path: '/' });
    for (const bad of ['b1/app', 'b1/app/', 'b1/x/y', 'b1']) assert.equal(portalAt(bad), null, bad);
    assert.equal(portalName({ box: 'b1', app: 'org.x' }), 'b1/app/org.x');
    assert.equal(portalName({ box: 'b1', port: 8080 }), 'b1/8080');
  });

  it('a request path: decoded, then checked; the query left out; a trailing "/" is a directory', () => {
    assert.deepEqual(requestPath('/a/b%20c.js?v=2'), { segments: ['a', 'b c.js'], dir: false });
    assert.deepEqual(requestPath('/sub/'), { segments: ['sub'], dir: true });
    assert.deepEqual(requestPath('/'), { segments: [], dir: true });
    // What the URL parser leaves for the worker: encoded slashes and dots; a URL's own ".." are gone before this.
    assert.equal(new URL('http://h/p/..%2f..%2fetc').pathname, '/p/..%2f..%2fetc');
    for (const p of ['/..%2f..%2fetc%2fpasswd', '/a%2f..%2f..%2fx', '/%2e%2e/x', '/a/%00', '/%zz', '/a//b', 'x']) assert.equal(requestPath(p), null, p);
  });

  it('Content-Type by extension; text as UTF-8; anything else bytes', () => {
    const cases: [string, string][] = [
      ['a/index.html', 'text/html; charset=utf-8'],
      ['m.MJS', 'text/javascript; charset=utf-8'],
      ['s.css', 'text/css; charset=utf-8'],
      ['d.json', 'application/json; charset=utf-8'],
      ['i.svg', 'image/svg+xml; charset=utf-8'],
      ['p.png', 'image/png'],
      ['f.woff2', 'font/woff2'],
      ['w.wasm', 'application/wasm'],
      ['v.webm', 'video/webm'],
      ['s.mp3', 'audio/mpeg'],
      ['n.txt', 'text/plain; charset=utf-8'],
      ['.hidden', 'application/octet-stream'],
      ['noext', 'application/octet-stream'],
      ['x.unknown', 'application/octet-stream'],
    ];
    for (const [path, type] of cases) assert.equal(contentType(path), type, path);
  });

  it('GET and HEAD of a registered package\'s files; 404, 400, 405 for the rest; a large file as a stream; one of no size unread', async () => {
    const { files, apps } = registry();
    const dir = `${SYSTEM}/org.example.notes`;
    files.put(`${dir}/manifest.json`, notes());
    files.put(`${dir}/index.html`, '<!doctype html><p>hi');
    files.put(`${dir}/sub/data.json`, '{"a":1}');
    files.put(`${dir}/big.bin`, new Uint8Array(INLINE_MAX + 1));
    files.put(`${dir}/zero`, 'device');
    files.link(`${dir}/outside.txt`, '/etc/motd');
    files.put('/etc/motd', 'hello');
    const p = await apps.package('org.example.notes');
    const get = (path: string, method = 'GET') => packageFile(files, p, 'org.example.notes', method, path);
    const text = (r: { body: Uint8Array | null }) => dec.decode(r.body ?? new Uint8Array(0));
    const ok = await get('/index.html?x=1');
    assert.deepEqual([ok.status, ok.headers, text(ok)], [200, [['Content-Type', 'text/html; charset=utf-8'], ['Cache-Control', 'no-store'], ['Content-Length', '20']], '<!doctype html><p>hi']);
    assert.equal(text(await get('/sub/data.json')), '{"a":1}');
    // Symbolic links: followed as the box's programs follow them.
    assert.equal(text(await get('/outside.txt')), 'hello');
    const head = await get('/sub/data.json', 'HEAD');
    assert.deepEqual([head.status, head.body, head.headers.at(-1)], [200, null, ['Content-Length', '7']]);
    const big = await get('/big.bin');
    assert.deepEqual([big.status, big.body, big.file], [200, null, `${dir}/big.bin`]);
    const zero = await get('/zero');
    assert.deepEqual([zero.status, zero.body?.byteLength], [200, 0]);
    assert.ok(!files.reads.some((r) => r.endsWith('/zero') || r.endsWith('/big.bin')), files.reads.join());
    const status = async (path: string, method = 'GET') => {
      const r = await get(path, method);
      return [r.status, text(r).trim()];
    };
    assert.deepEqual(await status('/missing.js'), [404, '/missing.js of package org.example.notes: no such file']);
    assert.deepEqual(await status('/sub'), [404, '/sub of package org.example.notes: a directory (give its file: there are no index pages)']);
    assert.deepEqual(await status('/index.html/'), [404, '/index.html/ of package org.example.notes: not a directory']);
    assert.deepEqual(await status('/..%2fmanifest.json'), [400, '/..%2fmanifest.json of package org.example.notes: no path within the package']);
    const post = await get('/index.html', 'POST');
    assert.deepEqual([post.status, post.headers.at(-1)], [405, ['Allow', 'GET, HEAD']]);
    const none = await packageFile(files, await apps.package('org.example.other'), 'org.example.other', 'GET', '/index.html');
    assert.deepEqual([none.status, text(none).trim()], [404, 'no package org.example.other is registered']);
  });
});
