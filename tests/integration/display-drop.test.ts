// The display's browser capabilities without a browser (docs/display.md, 拖入、剪贴板、常亮), in a box under Node with the
// Python client of display-cases.ts: files and text the embedder drops (input()'s drop) reach the client as Wayland's
// drag and drop, the files in the box read-only (their contents the same, a large one read in place, not copied whole),
// a folder with what is in it, a refusal leaves nothing; the clipboard's bytes by type both ways (an image); the client's
// idle inhibitor in windows(). Then sdl3-demo (its drop events, its PNG paste, SDL's own inhibitor and F3), where the
// program package has the sdl3-demo that prints them.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, openAsBlob, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { crc32 } from 'node:zlib';
import { bootH5Box, type H5Box, type WindowInfo } from '../../src/node/index.ts';
import { WAYLAND_CLIENT_PY } from './display-cases.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';

const ready = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
/** The sdl3-demo that prints SDL's drop events and its PNG paste (tools/toolchain/wayland/sdl3-demo.c). */
const sdlDrops = hasApp('sdl3-demo') && readFileSync(join(APPS_DIR, 'sdl3-demo.wasm')).includes('drop complete');
const decoder = new TextDecoder();
const sha = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const hex8 = (n: number): string => n.toString(16).padStart(8, '0');
// A garbage collection on demand, to measure what memory stays.
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

interface Program {
  readonly out: string;
  until(pattern: RegExp, ms?: number): Promise<void>;
  exit: Promise<number>;
}

function run(box: H5Box, path: string, args: string[], env?: Record<string, string>): Program {
  let out = '';
  const proc = box.run(path, args, { env, onStdout: (d) => (out += decoder.decode(d)), onStderr: (d) => (out += decoder.decode(d)) });
  return {
    get out() {
      return out;
    },
    async until(pattern, ms = 30000) {
      for (const end = performance.now() + ms; !pattern.test(out); await new Promise((r) => setTimeout(r, 20))) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${pattern}; it printed:\n${out}`);
      }
    },
    exit: proc.then((c) => c),
  };
}

describe('display: drops, typed clipboard and idle inhibitors under Node', { skip: ready ? false : 'needs python3 and its library in demo/apps' }, () => {
  const logs: string[] = [];
  let box: H5Box;
  const dir = mkdtempSync(join(tmpdir(), 'h5box-drop-'));
  /** A window of the Python client's with `args`, at the output's top left; its id. */
  const client = async (title: string, args: string[]): Promise<{ p: Program; w: WindowInfo }> => {
    const p = run(box, '/usr/bin/python3', ['/tmp/wl.py', title, `org.example.${title}`, '200', '100', 'ff00ff', ...args]);
    await p.until(/^mapped$/m);
    const w = (await box.display.windows()).find((x) => x.title === title)!;
    await box.display.update(w.id, { x: 0, y: 0, focused: true });
    return { p, w };
  };
  const close = async (c: { p: Program; w: WindowInfo }) => {
    await box.display.close(c.w.id);
    assert.equal(await c.p.exit, 0);
  };

  before(async () => {
    box = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }).box;
    await box.mountImage(await rootfsImage());
    await box.writeFile('/tmp/wl.py', WAYLAND_CLIENT_PY);
    await box.display.enable({ width: 400, height: 300 });
  });
  after(async () => {
    await box?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it('drops files on a window that takes them: their URIs, the same bytes in the box, a large one read in place; a folder; text', async () => {
    const c = await client('drops', ['--drop']);
    const small = new TextEncoder().encode('hello, 中文\n');
    // A large file on disk, as a dropped File is: a Blob read in pieces.
    const bigPath = join(dir, 'big.bin');
    const big = new Uint8Array(96 << 20);
    for (let i = 0; i < big.length; i += 4096) big[i] = i >> 12;
    writeFileSync(bigPath, big);
    const bigSha = sha(big);
    const bigBlob = await openAsBlob(bigPath);
    // The host's array buffers (the Blob's pieces are read into them): at the most while the box reads the file, and
    // what stays after a collection.
    gc();
    const before = process.memoryUsage().arrayBuffers;
    let peak = 0;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - before)), 20);
    await box.display.input([
      {
        type: 'drop',
        x: 20,
        y: 10,
        files: [
          { path: 'a file 中.txt', blob: new Blob([small]) },
          { path: 'big.bin', blob: bigBlob },
        ],
      },
    ]);
    const t0 = performance.now();
    await c.p.until(/^dropped .*big\.bin \d+ \w+$/m, 60000);
    const ms = performance.now() - t0;
    clearInterval(sampler);
    // On a busy machine the count of array buffers comes down a little after the collection (read at once it was
    // still +27 to +52 MiB in 4 runs of 10 under load; a round or two later, 0).
    let kept = Infinity;
    for (const end = performance.now() + 5000; kept >= 24 << 20 && performance.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
      gc();
      kept = process.memoryUsage().arrayBuffers - before;
    }
    assert.match(c.p.out, /^drag enter 20\.0 10\.0 text\/uri-list$/m);
    assert.match(c.p.out, /^action 1$/m);
    assert.match(c.p.out, new RegExp(`^dropped /run/user/0/drop/1/a file 中\\.txt ${small.byteLength} ${sha(small)}$`, 'm'));
    assert.match(c.p.out, new RegExp(`^dropped /run/user/0/drop/1/big\\.bin ${big.byteLength} ${bigSha}$`, 'm'));
    const mib = (n: number): string => (n / 2 ** 20).toFixed(1);
    console.log(`  a ${big.byteLength >> 20} MiB file dropped and read through in the box (${ms.toFixed(0)} ms): the host's array buffers at most +${mib(peak)} MiB, after a collection +${mib(kept)} MiB`);
    // The mount's cache of pieces (16 of 1 MiB) and what is in flight, not the file.
    assert.ok(kept < 24 << 20, `not read whole into memory: +${mib(kept)} MiB kept`);
    // Read-only, and in /proc/mounts.
    const mounts = decoder.decode(await box.readFile('/proc/mounts'));
    assert.match(mounts, /^blobs \/run\/user\/0\/drop\/1 blobfs ro,/m);
    // A folder: its files and an empty directory in it.
    await box.display.input([
      {
        type: 'drop',
        x: 20,
        y: 10,
        files: [
          { path: 'folder/one.txt', blob: new Blob(['1']) },
          { path: 'folder/sub/two.txt', blob: new Blob(['22']) },
          { path: 'folder/empty', blob: null },
        ],
      },
    ]);
    await c.p.until(/^dropped \/run\/user\/0\/drop\/2\/folder dir 2$/m);
    assert.equal(decoder.decode(await box.readFile('/run/user/0/drop/2/folder/sub/two.txt')), '22');
    assert.equal((await box.stat('/run/user/0/drop/2/folder/empty')).type, 'directory');
    await assert.rejects(box.writeFile('/run/user/0/drop/2/folder/new.txt', 'x'), { code: 'EROFS' });
    // Text.
    await box.display.input([{ type: 'drop', x: 30, y: 20, text: 'dragged 文字' }]);
    await c.p.until(/^dropped text "dragged 文字"$/m);
    await close(c);
  });

  it('a window that refuses: leave, no drop, nothing mounted', async () => {
    const c = await client('refuser', ['--drop-refuse']);
    const before = (await box.readDirectory('/run/user/0/drop')).map((e) => e.name);
    const t0 = performance.now();
    await box.display.input([{ type: 'drop', x: 20, y: 10, files: [{ path: 'x.txt', blob: new Blob(['x']) }] }]);
    await c.p.until(/^drag leave$/m);
    const ms = performance.now() - t0;
    assert.doesNotMatch(c.p.out, /^drop$/m);
    assert.deepEqual((await box.readDirectory('/run/user/0/drop')).map((e) => e.name), before);
    console.log(`  a refusal to leave: ${ms.toFixed(0)} ms`);
    await close(c);
  });

  it("the clipboard's bytes by type: the embedder's image to a client, a client's image to the embedder", async () => {
    const png = readFileSync(join(APPS_DIR, '..', '..', 'docs', 'demo.png'));
    const c = await client('paster', ['--paste-type', 'image/png']);
    await box.display.writeClipboard({ 'image/png': png });
    await c.p.until(/^paste-data /m);
    assert.match(c.p.out, new RegExp(`^paste-data image/png ${png.byteLength} ${sha(png)}$`, 'm'));
    await close(c);
    await box.writeFile('/tmp/copy.png', png);
    const d = await client('copier', ['--copy-file', 'image/png', '/tmp/copy.png']);
    await d.p.until(/^keyboard enter$/m);
    for (let i = 0; i < 100 && (await box.display.readClipboard('image/png')) === null; i++) await new Promise((r) => setTimeout(r, 20));
    const got = await box.display.readClipboard('image/png');
    assert.equal(got && sha(got), sha(png));
    assert.equal(await box.display.readClipboard(), null, 'no text type');
    assert.equal(await box.display.readClipboard('image/jpeg'), null);
    await close(d);
  });

  it("a client's idle inhibitor: windows() says so, onWindows() hears it go and come back", async () => {
    const c = await client('awake', ['--inhibit']);
    await c.p.until(/^inhibit on$/m);
    assert.equal((await box.display.windows()).find((w) => w.id === c.w.id)?.inhibitsIdle, true);
    const heard: (true | undefined)[] = [];
    const stop = box.display.onWindows((list) => heard.push(list.find((w) => w.id === c.w.id)?.inhibitsIdle));
    await box.display.input([
      { type: 'key', key: 'KeyI', pressed: true },
      { type: 'key', key: 'KeyI', pressed: false },
    ]);
    await c.p.until(/^inhibit off$/m);
    await box.display.input([
      { type: 'key', key: 'KeyI', pressed: true },
      { type: 'key', key: 'KeyI', pressed: false },
    ]);
    await c.p.until(/^inhibit on\n(.*\n)*inhibit on$/m);
    for (let i = 0; i < 100 && heard.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    stop();
    assert.deepEqual(heard, [undefined, true]);
    await close(c);
  });

  it('sdl3-demo: SDL drops files and text, pastes a PNG, keeps the screen on by default and lets it go at F3', { skip: sdlDrops ? false : 'needs the sdl3-demo that prints its drop events (program package apps-g11)' }, async () => {
    const p = run(box, '/usr/bin/sdl3-demo', ['160', '120', '00ffff']);
    await p.until(/^presented /m);
    let w: WindowInfo | undefined;
    for (let i = 0; i < 500 && !(w = (await box.display.windows()).find((x) => x.title === 'sdl3-demo')); i++) await new Promise((r) => setTimeout(r, 20));
    await box.display.update(w!.id, { x: 0, y: 0, focused: true });
    // SDL keeps the screen on by default (SDL_HINT_VIDEO_ALLOW_SCREENSAVER is off): an inhibitor on its window.
    for (let i = 0; i < 100 && !(await box.display.windows()).find((x) => x.id === w!.id)?.inhibitsIdle; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await box.display.windows()).find((x) => x.id === w!.id)?.inhibitsIdle, true);
    const bytes = new TextEncoder().encode('sdl drop\n');
    await box.display.input([{ type: 'drop', x: 30, y: 20, files: [{ path: 'for sdl 中.txt', blob: new Blob([bytes]) }] }]);
    await p.until(/^drop complete$/m);
    assert.match(p.out, /^drop begin$/m);
    assert.match(p.out, /^drop position 30\.0 20\.0$/m);
    assert.match(p.out, new RegExp(`^drop file /run/user/0/drop/\\d+/for sdl 中\\.txt ${bytes.byteLength} ${hex8(crc32(bytes))}$`, 'm'));
    await box.display.input([{ type: 'drop', x: 30, y: 20, text: 'sdl text' }]);
    await p.until(/^drop text sdl text$/m);
    // A PNG on the clipboard: Ctrl+V reads it (SDL_GetClipboardData).
    const png = readFileSync(join(APPS_DIR, '..', '..', 'docs', 'demo.png'));
    await box.display.writeClipboard({ 'image/png': png, 'text/plain;charset=utf-8': 'with a picture' });
    const ctrl = (key: string) => [
      { type: 'key', key: 'ControlLeft', pressed: true },
      { type: 'key', key, pressed: true },
      { type: 'key', key, pressed: false },
      { type: 'key', key: 'ControlLeft', pressed: false },
    ] as const;
    await box.display.input([...ctrl('KeyV')]);
    await p.until(/^paste with a picture$/m);
    assert.match(p.out, new RegExp(`^paste image/png ${png.byteLength} ${hex8(crc32(png))}$`, 'm'));
    // F3: SDL_EnableScreenSaver(): its inhibitor goes.
    await box.display.input([
      { type: 'key', key: 'F3', pressed: true },
      { type: 'key', key: 'F3', pressed: false },
    ]);
    await p.until(/^screensaver 1$/m);
    for (let i = 0; i < 100 && (await box.display.windows()).find((x) => x.id === w!.id)?.inhibitsIdle; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await box.display.windows()).find((x) => x.id === w!.id)?.inhibitsIdle, undefined);
    await box.display.close(w!.id);
    assert.equal(await p.exit, 0);
  });

  it('left no warnings in the kernel log', () => {
    assert.deepEqual(logs.filter((l) => l.startsWith('[warn]') && !/couldn't find a Compose file/.test(l)), []);
  });
});

describe('display: a drop where a change needs a grant', { skip: ready ? false : 'needs python3 and its library in demo/apps' }, () => {
  const logs: string[] = [];
  let box: H5Box;
  const dir = mkdtempSync(join(tmpdir(), 'h5box-drop-granted-'));
  before(async () => {
    box = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }).box;
    await box.mountImage(await rootfsImage());
    await box.writeFile('/tmp/wl.py', WAYLAND_CLIENT_PY);
    // Where drops go (display/dnd.ts DROP_DIR), on a mount whose changes need a grant.
    await box.mount('/run/user/0/drop', { type: 'host', directory: dir }, { writable: 'granted' });
    await box.display.enable({ width: 400, height: 300 });
  });
  after(async () => {
    await box?.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  it('is not taken, as a program without a grant changes nothing there: the drag leaves, nothing is made, the log says why', async () => {
    const p = run(box, '/usr/bin/python3', ['/tmp/wl.py', 'granted', 'org.example.granted', '200', '100', 'ff00ff', '--drop']);
    await p.until(/^mapped$/m);
    const w = (await box.display.windows()).find((x) => x.title === 'granted')!;
    await box.display.update(w.id, { x: 0, y: 0, focused: true });
    await box.display.input([{ type: 'drop', x: 20, y: 10, files: [{ path: 'x.txt', blob: new Blob(['x']) }] }]);
    await p.until(/^drag leave$/m);
    assert.doesNotMatch(p.out, /^dropped /m);
    assert.deepEqual(readdirSync(dir), []);
    assert.ok(logs.some((l) => /drop\/1 needs a grant to change/.test(l)), logs.join('\n'));
    await box.display.close(w.id);
    assert.equal(await p.exit, 0);
  });
});

// The display's own changes for drops, kernel/display.ts mountFiles() and unmountFiles(): a box's program (root) may
// make the drop directory a link into a mount whose changes need a grant (docs/local-dir.md), before or while the
// display works there; neither the mount point made nor the one taken away may change that mount, the user's disk.
describe("display: drops' mount points where a link leads into a mount that needs a grant", () => {
  it('makes and removes them as a page would: nothing made or removed on the disk (EROFS)', async () => {
    const { box, kernel } = bootH5Box({});
    const host = mkdtempSync(join(tmpdir(), 'h5box-drop-grant-'));
    try {
      const { fakeDirHandle } = await import('./dir-handle.ts');
      const { KernelDisplayHost } = await import('../../src/kernel/display.ts');
      const { dropStorage } = await import('../../src/kernel/service.ts');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(host, 'empty'));
      await box.mount('/root/granted', { type: 'directory', handle: fakeDirHandle(host) }, { writable: 'granted', git: false });
      const vfs = kernel.vfs;
      // The box has looked at it (so that no lookup there has to wait for the disk, a Restart).
      const { restarting } = await import('../../src/shared/errno.ts');
      const names = await restarting(() => vfs.resolveInode(kernel.hostCtx, vfs.root, '/root/granted/empty', true, null).readdir(null).map((e) => e.name));
      assert.deepEqual(names.filter((n) => n !== '.' && n !== '..'), []);
      const display = new KernelDisplayHost(kernel, dropStorage(kernel));
      await box.createDirectory('/run/user/0/drop', { recursive: true });
      // Taking a drop away: its directory leads into the mount now.
      vfs.rmdir(kernel.hostCtx, kernel.hostCred, vfs.root, '/run/user/0/drop', null);
      vfs.symlink(kernel.hostCtx, kernel.hostCred, '/root/granted', vfs.root, '/run/user/0/drop', null);
      assert.equal(await display.unmountFiles!('/run/user/0/drop/empty'), true);
      await new Promise((r) => setTimeout(r, 300));
      assert.ok(existsSync(join(host, 'empty')), 'the empty directory on the disk was removed');
      // Making one: the path is a directory when the display looks, a link into the mount once it makes it.
      vfs.unlink(kernel.hostCtx, kernel.hostCred, vfs.root, '/run/user/0/drop', null);
      await box.createDirectory('/run/user/0/drop');
      const made = display.mountFiles!('/run/user/0/drop/1', [{ path: 'a.txt', blob: new Blob(['a']) }]);
      vfs.rmdir(kernel.hostCtx, kernel.hostCred, vfs.root, '/run/user/0/drop', null);
      vfs.symlink(kernel.hostCtx, kernel.hostCred, '/root/granted', vfs.root, '/run/user/0/drop', null);
      await assert.rejects(made, (err: { errno?: number }) => err.errno === 30);
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(readdirSync(host).sort(), ['empty'], 'a directory was made on the disk');
    } finally {
      await box.shutdown();
      rmSync(host, { recursive: true, force: true });
    }
  });
});
