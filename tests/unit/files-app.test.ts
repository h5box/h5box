// The file manager (apps/files/, docs/app-packages.md 第 6 步), without a browser: its side of the box (box.ts: the
// directories read, what each operation does with window.h5box.files), its uploads (upload.ts: react-file-manager's
// XMLHttpRequest, written in pieces), what a double click opens and the language (strings.ts), over a box of its own.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { freeName, join, operations, parentOf, Tree, within } from '../../apps/files/src/box.ts';
import { drawnFirst, imageType, language, looksLikeText, previewKind, words } from '../../apps/files/src/strings.ts';
import { BoxUpload, UPLOAD_URL, uploads, writeInPieces, writeNew } from '../../apps/files/src/upload.ts';
import type { FileEntry, PageFiles } from '../../src/portal/app.ts';
import { FILE_CHUNK } from '../../src/shared/app-api.ts';

const fail = (code: string, errno: number, what: string) => Object.assign(new Error(`${code}: ${what}`), { code, errno });

/** window.h5box.files over paths to bytes or directories (the root: "/"); `exdev`: renames across these fail EXDEV. */
class Box implements PageFiles {
  readonly nodes = new Map<string, Uint8Array | 'dir'>([['/', 'dir']]);
  readonly calls: string[] = [];
  exdev: string[] = [];

  put(path: string, data: string | 'dir' = ''): void {
    for (let p = parentOf(path); p && !this.nodes.has(p); p = parentOf(p)) this.nodes.set(p, 'dir');
    this.nodes.set(path, data === 'dir' ? 'dir' : new TextEncoder().encode(data));
  }
  text(path: string): string {
    const n = this.nodes.get(path);
    return n instanceof Uint8Array ? new TextDecoder().decode(n) : String(n);
  }
  private parent(path: string): string {
    return parentOf(path) || '/';
  }
  private need(path: string): Uint8Array | 'dir' {
    const n = this.nodes.get(path);
    if (n === undefined) throw fail('ENOENT', 2, path);
    return n;
  }
  private children(path: string): string[] {
    const pre = path === '/' ? '/' : `${path}/`;
    return [...this.nodes.keys()].filter((p) => p !== '/' && p.startsWith(pre) && !p.slice(pre.length).includes('/'));
  }
  private entry(path: string): FileEntry {
    const n = this.need(path);
    return { name: path.slice(path.lastIndexOf('/') + 1), type: n === 'dir' ? 'directory' : 'file', size: n === 'dir' ? 0 : n.byteLength, mode: 0o644, mtimeMs: 0 };
  }

  async read(path: string, o: { offset?: number; length?: number } = {}) {
    this.calls.push(`read ${path}`);
    const n = this.need(path);
    if (n === 'dir') throw fail('EISDIR', 21, path);
    return n.slice(o.offset ?? 0, (o.offset ?? 0) + (o.length ?? n.byteLength));
  }
  async blob(path: string) {
    return new Blob([(await this.read(path)) as Uint8Array<ArrayBuffer>]);
  }
  async write(path: string, data: string | Uint8Array | ArrayBuffer | Blob, o: { append?: boolean; exclusive?: boolean } = {}) {
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data as ArrayBuffer);
    assert.ok(bytes.byteLength <= FILE_CHUNK, 'a piece at most');
    this.calls.push(`write ${path} ${bytes.byteLength}${o.append ? ' append' : ''}${o.exclusive ? ' new' : ''}`);
    if (this.nodes.get(this.parent(path)) !== 'dir') throw fail('ENOENT', 2, this.parent(path));
    if (o.exclusive && this.nodes.has(path)) throw fail('EEXIST', 17, path);
    const old = o.append ? this.nodes.get(path) : undefined;
    const next = new Uint8Array((old instanceof Uint8Array ? old.byteLength : 0) + bytes.byteLength);
    if (old instanceof Uint8Array) next.set(old);
    next.set(bytes, next.byteLength - bytes.byteLength);
    this.nodes.set(path, next);
  }
  async list(path: string) {
    if (this.need(path) !== 'dir') throw fail('ENOTDIR', 20, path);
    return this.children(path).map((p) => this.entry(p));
  }
  async stat(path: string) {
    return this.entry(path);
  }
  async mkdir(path: string) {
    this.calls.push(`mkdir ${path}`);
    if (this.nodes.has(path)) throw fail('EEXIST', 17, path);
    this.nodes.set(path, 'dir');
  }
  async rename(from: string, to: string) {
    this.calls.push(`rename ${from} ${to}`);
    if (this.exdev.some((d) => within(to, d) !== within(from, d))) throw fail('EXDEV', 18, to);
    this.need(from);
    for (const [p, n] of [...this.nodes]) {
      if (!within(p, from)) continue;
      this.nodes.delete(p);
      this.nodes.set(to + p.slice(from.length), n);
    }
  }
  async remove(path: string, o: { recursive?: boolean } = {}) {
    this.calls.push(`remove ${path}${o.recursive ? ' -r' : ''}`);
    if (this.need(path) === 'dir' && !o.recursive) throw fail('EISDIR', 21, path);
    for (const p of [...this.nodes.keys()]) if (within(p, path)) this.nodes.delete(p);
  }
  async copy(from: string, to: string) {
    this.calls.push(`copy ${from} ${to}`);
    if (this.nodes.has(to)) throw fail('EEXIST', 17, to);
    if (within(to, from)) throw fail('EINVAL', 22, to);
    this.need(from);
    for (const [p, n] of [...this.nodes]) if (within(p, from)) this.nodes.set(to + p.slice(from.length), n === 'dir' ? n : n.slice());
  }
}

describe('the file manager: its side of the box (apps/files/src/box.ts)', () => {
  it('paths as react-file-manager has them ("" the root); free names for copies', () => {
    assert.deepEqual([parentOf('/root/a.txt'), parentOf('/root'), join('', 'root'), join('/root', 'a')], ['/root', '', '/root', '/root/a']);
    assert.ok(within('/a/b', '/a') && within('/a', '/a') && !within('/ab', '/a'));
    const taken = new Set(['a.txt', 'a (2).txt', 'dir.v1', 'Makefile', '.bashrc']);
    assert.equal(freeName('b.txt', taken, false), 'b.txt');
    assert.equal(freeName('a.txt', taken, false), 'a (3).txt');
    assert.equal(freeName('dir.v1', taken, true), 'dir.v1 (2)');
    assert.equal(freeName('Makefile', taken, false), 'Makefile (2)');
    assert.equal(freeName('.bashrc', taken, false), '.bashrc (2)');
  });

  it('reads a folder and every one above it; a folder that went is forgotten with what was read below it', async () => {
    const box = new Box();
    box.put('/root/notes.md', 'hi');
    box.put('/root/src/main.c', 'int main;');
    box.put('/etc/hostname', 'box');
    const tree = new Tree(box);
    await tree.open('/root/src');
    assert.deepEqual(tree.items().map((i) => `${i.path}${i.isDirectory ? '/' : ` ${i.size}`}`).sort(), ['/etc/', '/root/', '/root/notes.md 2', '/root/src/', '/root/src/main.c 9']);
    await box.remove('/root/src', { recursive: true });
    await tree.reload(['/root/src']);
    assert.deepEqual(tree.items().map((i) => i.path).sort(), ['/etc', '/root', '/root/notes.md']);
    // A folder that went itself: the one above shows it.
    await box.remove('/root', { recursive: true });
    await tree.reload(['/root/notes.md', '/root']);
    assert.deepEqual(tree.items().map((i) => i.path), ['/etc']);
  });

  it('new folder, rename, delete (recursive), copy and move', async () => {
    const box = new Box();
    box.put('/root/a.txt', 'A');
    box.put('/root/d/x', 'X');
    box.put('/tmp', 'dir');
    const tree = new Tree(box);
    await tree.open('/root');
    const ops = operations(box, tree);
    assert.deepEqual(await ops.createFolder('/root', 'new'), { name: 'new', isDirectory: true, path: '/root/new' });
    assert.deepEqual(await ops.rename('/root/a.txt', 'b.txt'), ['/root/a.txt', '/root/b.txt']);
    assert.equal(box.text('/root/b.txt'), 'A');
    // A name that would name another place (pasted: react-file-manager refuses a "/" typed): EINVAL, nothing done.
    box.calls.length = 0;
    for (const name of ['d/x', '..', '.', '']) {
      await assert.rejects(ops.rename('/root/b.txt', name), { code: 'EINVAL' }, name);
      await assert.rejects(ops.createFolder('/root', name), { code: 'EINVAL' }, name);
    }
    assert.deepEqual(box.calls, []);
    // To its own name: nothing to do.
    box.calls.length = 0;
    await ops.rename('/root/b.txt', 'b.txt');
    assert.deepEqual(box.calls, []);
    await tree.load('/root');
    // A copy into the folder it is in gets a free name; elsewhere its own.
    const [b, d] = [tree.items().find((i) => i.name === 'b.txt')!, tree.items().find((i) => i.name === 'd')!];
    assert.deepEqual(await ops.paste([b, d], '/root', 'copy'), ['/root/b (2).txt', '/root/d (2)']);
    assert.equal(box.text('/root/d (2)/x'), 'X');
    await tree.load('/tmp');
    assert.deepEqual(await ops.paste([b], '/tmp', 'copy'), ['/tmp/b.txt']);
    // Onto a file of the same name elsewhere: EEXIST, not replaced.
    await tree.load('/tmp');
    await assert.rejects(ops.paste([b], '/tmp', 'copy'), { code: 'EEXIST' });
    // A folder into itself: EINVAL.
    await assert.rejects(ops.paste([d], '/root/d', 'copy'), { code: 'EINVAL' });
    // Moves: into the same folder, nothing; elsewhere a rename.
    box.calls.length = 0;
    assert.deepEqual(await ops.paste([b], '/root', 'move'), []);
    assert.deepEqual(await ops.paste([d], '/tmp', 'move'), ['/root/d', '/tmp/d']);
    assert.deepEqual(box.calls, ['rename /root/d /tmp/d']);
    assert.equal(box.text('/tmp/d/x'), 'X');
    // To another file system: copied, then removed.
    box.exdev = ['/tmp'];
    box.calls.length = 0;
    const moved = { name: 'd', isDirectory: true, path: '/tmp/d' };
    assert.deepEqual(await ops.paste([moved], '/root', 'move'), ['/tmp/d', '/root/d']);
    assert.deepEqual(box.calls, ['rename /tmp/d /root/d', 'copy /tmp/d /root/d', 'remove /tmp/d -r']);
    assert.ok(!box.nodes.has('/tmp/d') && box.text('/root/d/x') === 'X');
    // Delete: recursive, each.
    assert.deepEqual(await ops.remove(['/root/d', '/root/b.txt']), ['/root/d', '/root/b.txt']);
    assert.ok(!box.nodes.has('/root/d/x') && !box.nodes.has('/root/b.txt'));
  });
});

describe('the file manager: uploads (apps/files/src/upload.ts)', () => {
  /** react-file-manager's upload of `file` into folder `dir`, as it makes it (fileUploader.jsx); its events. */
  function upload(xhr: BoxUpload, file: File, dir: string, url = UPLOAD_URL) {
    const events: string[] = [];
    const done = new Promise<void>((resolve) => {
      xhr.upload.onprogress = (ev) => void events.push(`progress ${ev.loaded}/${ev.total}`);
      xhr.onload = () => (events.push(`load ${xhr.status}`), resolve());
      xhr.onerror = () => (events.push(`error ${xhr.statusText}`), resolve());
    });
    xhr.open('POST', url, true);
    const form = new FormData();
    form.append('file', file);
    form.append('path', dir);
    xhr.send(form);
    return { events, done };
  }

  it("writes the form's file into its folder a piece at a time, telling the progress; other URLs fail", async () => {
    const box = new Box();
    box.put('/root', 'dir');
    const written: string[] = [];
    uploads.files = box;
    uploads.done = (p) => written.push(p);
    const size = FILE_CHUNK + 10;
    const u = upload(new BoxUpload(), new File([new Uint8Array(size).fill(7)], 'big.bin'), '/root');
    await u.done;
    assert.deepEqual(u.events, [`progress ${FILE_CHUNK}/${size}`, `progress ${size}/${size}`, 'load 200']);
    assert.equal((box.nodes.get('/root/big.bin') as Uint8Array).byteLength, size);
    assert.deepEqual(box.calls, [`write /root/big.bin ${FILE_CHUNK} new`, 'write /root/big.bin 10 append']);
    assert.deepEqual(written, ['/root/big.bin']);
    // An empty file: made.
    await upload(new BoxUpload(), new File([], 'empty'), '/root').done;
    assert.equal((box.nodes.get('/root/empty') as Uint8Array).byteLength, 0);
    // A failure in the box: onerror with its message.
    const bad = upload(new BoxUpload(), new File(['x'], 'x'), '/nope');
    await bad.done;
    assert.deepEqual(bad.events, ['error ENOENT: /nope']);
    const other = upload(new BoxUpload(), new File(['x'], 'x'), '/root', 'https://example.com/upload');
    await other.done;
    assert.deepEqual(other.events, ['error EINVAL: no upload to https://example.com/upload']);
    assert.ok(!box.nodes.has('/root/x'));
  });

  it('never writes over a file: one there by its name (put there after the folder was read) gets a free name', async () => {
    const box = new Box();
    box.put('/root/a.txt', 'mine');
    box.put('/root/a (2).txt', 'mine too');
    uploads.files = box;
    const written: string[] = [];
    uploads.done = (p) => written.push(p);
    const xhr = new BoxUpload();
    const u = upload(xhr, new File(['new'], 'a.txt'), '/root');
    await u.done;
    assert.deepEqual([box.text('/root/a.txt'), box.text('/root/a (2).txt'), box.text('/root/a (3).txt')], ['mine', 'mine too', 'new']);
    assert.deepEqual([xhr.response, written], [{ path: '/root/a (3).txt' }, ['/root/a (3).txt']]);
    // writeNew() as a drop calls it, with what the folder had when last read (nothing): the same.
    assert.equal(await writeNew(box, '/root', 'a.txt', new Blob(['newer']), () => {}, () => false), '/root/a (4).txt');
    assert.equal(box.text('/root/a.txt'), 'mine');
  });

  it('a cancelled upload leaves no part of its file, and only of its own', async () => {
    const box = new Box();
    box.put('/root', 'dir');
    uploads.files = box;
    const xhr = new BoxUpload();
    const u = upload(xhr, new File([new Uint8Array(FILE_CHUNK * 3)], 'big.bin'), '/root');
    const gone = new Promise<string>((resolve) => (uploads.done = resolve));
    xhr.abort();
    assert.equal(await gone, '/root/big.bin');
    assert.ok(!box.nodes.has('/root/big.bin'));
    assert.ok(!u.events.includes('load 200'));
    // Cancelled while a file of its name was there: that file stays.
    box.put('/root/kept.bin', 'kept');
    const again = new BoxUpload();
    upload(again, new File([new Uint8Array(FILE_CHUNK * 3)], 'kept.bin'), '/root');
    const gone2 = new Promise<string>((resolve) => (uploads.done = resolve));
    again.abort();
    await gone2;
    assert.equal(box.text('/root/kept.bin'), 'kept');
    assert.ok(![...box.nodes.keys()].some((p) => p.startsWith('/root/kept (')));
  });

  it('writeNew() stopped before its first piece removes nothing (a file by that name is not its own)', async () => {
    const box = new Box();
    box.put('/root/f', 'theirs');
    assert.equal(await writeNew(box, '/root', 'f', new Blob([new Uint8Array(FILE_CHUNK * 2)]), () => {}, () => true), null);
    assert.equal(box.text('/root/f'), 'theirs');
    assert.ok(!box.calls.some((c) => c.startsWith('remove')));
  });

  it('writeInPieces() stops between pieces once told', async () => {
    const box = new Box();
    box.put('/root', 'dir');
    let pieces = 0;
    const whole = await writeInPieces(box, '/root/f', new Blob([new Uint8Array(FILE_CHUNK * 3)]), () => pieces++, () => pieces >= 1);
    assert.equal(whole, false);
    assert.equal((box.nodes.get('/root/f') as Uint8Array).byteLength, FILE_CHUNK);
  });
});

describe("the file manager: what opens, in which language (apps/files/src/strings.ts)", () => {
  it('Chinese for a browser whose first language is, else English', () => {
    assert.equal(language(['zh-CN', 'en']), 'zh');
    assert.equal(language(['zh-Hant-TW']), 'zh');
    assert.equal(language(['en-US', 'zh-CN']), 'en');
    assert.equal(language(['zhx']), 'en');
    assert.equal(language([]), 'en');
    assert.deepEqual(Object.keys(words('zh')).sort(), Object.keys(words('en')).sort());
  });

  it('a double click previews an image or a text, looks into a file without an extension, downloads anything else', () => {
    assert.deepEqual(['a.PNG', 'b.svg', 'c.md', 'Notes.Txt', 'x.desktop', 'Makefile', '.bashrc', 'z.tar.gz', 'v.mp4', 'w.wasm'].map(previewKind), ['image', 'image', 'text', 'text', 'text', 'sniff', 'sniff', 'download', 'download', 'download']);
    // An image is shown as the type of its name, never none (a browser would sniff it); an SVG drawn as a picture first.
    assert.deepEqual(['a.PNG', 'b.svg', 'c.jpeg', 'd.ico'].map(imageType), ['image/png', 'image/svg+xml', 'image/jpeg', 'image/x-icon']);
    assert.deepEqual(['image/svg+xml', 'image/png'].map(drawnFirst), [true, false]);
    assert.equal(looksLikeText(new TextEncoder().encode('héllo\n')), true);
    // A character cut at the end of what was read is still text.
    assert.equal(looksLikeText(new TextEncoder().encode('日本').subarray(0, 4)), true);
    assert.equal(looksLikeText(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0])), false);
    assert.equal(looksLikeText(new Uint8Array([0xff, 0xfe, 0x41])), false);
  });
});
