// The display (docs/display.md) in a box under Node, with a Wayland client in Python (display-cases.ts) in the
// demo's root filesystem: nothing before enable(); the socket and the variables after; windows(), pictures of the
// output and of a window, input, two clients one above the other, a client that breaks the protocol, close(), a
// client killed (its window goes, what it held is let go), frame callbacks at the frame rate, and an output with
// a scale of 2. Then, in the same box, real client libraries (demo/apps, tools/toolchain/build-wayland.sh): a C
// client on libwayland-client (the same window and input, with the modifiers, and a protocol error), and an SDL3
// program drawn by SDL's software renderer, whose keys go through the keymap (libxkbcommon) into text. Last, foot (an
// image of its own): typing, a resize the shell hears of, the clipboard both ways, the wheel through the scrollback,
// and SIGHUP for the shell when its window is closed. OpenGL ES has no GPU under Node: EGL says so, SDL3 draws without.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, type DisplayInput, type H5Box, type Kernel, type WindowInfo } from '../../src/node/index.ts';
import { decodePng, keysFor, quadrant, WAYLAND_CLIENT_PY } from './display-cases.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';
import { FOOT_PAD } from '../foot-pad.mjs';
import { cachedRootfsImage } from './image-cache.ts';

const ready = hasApp('python3') && existsSync(join(APPS_DIR, 'python3-lib.tar.gz'));
const decoder = new TextDecoder();

interface Client {
  pid: number;
  /** What it printed so far. */
  readonly out: string;
  /** Waits for its output to match. */
  until(pattern: RegExp, ms?: number): Promise<void>;
  exit: Promise<number>;
  kill(): Promise<void>;
}

async function startBox(logs: string[]): Promise<{ box: H5Box; kernel: Kernel }> {
  const { box, kernel } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
  await box.mountImage(await rootfsImage());
  await box.writeFile('/tmp/wl.py', WAYLAND_CLIENT_PY);
  return { box, kernel };
}

/** The Python client (display-cases.ts). */
const client = (box: H5Box, args: string[]): Promise<Client> => program(box, '/usr/bin/python3', ['/tmp/wl.py', ...args]);

async function program(box: H5Box, path: string, args: string[], env?: Record<string, string>): Promise<Client> {
  let out = '';
  const proc = box.run(path, args, {
    env,
    onStdout: (d) => (out += decoder.decode(d)),
    onStderr: (d) => (out += decoder.decode(d)),
  });
  const pid = await proc.started;
  return {
    pid,
    get out() {
      return out;
    },
    async until(pattern, ms = 30000) {
      const end = performance.now() + ms;
      while (!pattern.test(out)) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${pattern}; the client printed:\n${out}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
    exit: proc.then((code) => code),
    kill: () => proc.kill(9),
  };
}

const at = (img: ReturnType<typeof decodePng>, x: number, y: number): number[] => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];

/** Checks the four quadrants of a `w` × `h` window drawn at (x, y) of `img`. */
function showsWindow(img: ReturnType<typeof decodePng>, x: number, y: number, w: number, h: number, rgb: string): void {
  for (const [qx, qy] of [[w / 4, h / 4], [(3 * w) / 4, h / 4], [w / 4, (3 * h) / 4], [(3 * w) / 4, (3 * h) / 4]]) {
    assert.deepEqual(at(img, x + qx, y + qy), quadrant(qx, qy, w, h, rgb), `pixel ${qx}, ${qy} of the window at ${x}, ${y}`);
  }
}

/**
 * The cases foot 1.28.0 lost an input method's commits in: keys, then text; a preedit, then text; each with these gaps
 * between the two (ms), one right after another. A commit right behind one of the client's own (foot's of its moved
 * cursor) comes with the serial before it, which foot as released does not apply (docs/display.md 输入法).
 */
const COMMIT_CASES = (['keys', 'preedit'] as const).flatMap((how) => [0, 2, 5, 20].map((gap) => ({ how, gap })));

/** `n` times: keys (or a preedit), `gap` ms, a text of one character of its own (U+4E00 + `first` on); the texts sent. */
async function commitEach(box: H5Box, how: 'keys' | 'preedit', gap: number, n: number, first: number): Promise<string> {
  let sent = '';
  for (let i = 0; i < n; i++) {
    await box.display.input(how === 'keys' ? keysFor('x') : [{ type: 'preedit', text: 'zh', cursor: 2 }]);
    if (gap) await new Promise((r) => setTimeout(r, gap));
    const text = String.fromCodePoint(0x4e00 + first + i);
    await box.display.input([{ type: 'text', text }]);
    sent += text;
  }
  return sent;
}

/** The texts of commitEach() in `s`, in order (its other characters dropped). */
const committed = (s: string): string => [...s].filter((c) => c >= '一' && c <= '鿿').join('');

describe('display', { skip: ready ? false : 'needs python3 and its library in demo/apps' }, () => {
  const logs: string[] = [];
  let box: H5Box;
  let kernel: Kernel;
  const base = { sockets: 0, files: 0, bytes: 0 };
  const counts = () => ({ sockets: kernel.net.sockets.size, files: kernel.limits.filesUsed, bytes: kernel.limits.fsUsed });

  before(async () => {
    ({ box, kernel } = await startBox(logs));
  });
  after(() => box?.shutdown());

  it('has no socket, no variables and nothing listening before enable()', async () => {
    assert.equal(await box.exists('/run/user/0/wayland-0'), false);
    assert.equal(await box.exists('/run/user/0/bus'), false);
    assert.equal(box.env.WAYLAND_DISPLAY, undefined);
    assert.equal(box.env.DBUS_SESSION_BUS_ADDRESS, undefined);
    assert.equal(box.env.XDG_RUNTIME_DIR, undefined);
    assert.equal(kernel.net.sockets.size, 0);
    await assert.rejects(box.display.windows(), { code: 'ENODEV' });
    await assert.rejects(box.display.screenshot(), { code: 'ENODEV' });
  });

  it('enable(): the socket and the variables; again, the same, or EBUSY with other options', async () => {
    const info = await box.display.enable();
    assert.deepEqual(info, {
      width: 1280,
      height: 800,
      scale: 1,
      frameRate: 10,
      socket: '/run/user/0/wayland-0',
      env: { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus' },
    });
    assert.equal(box.env.WAYLAND_DISPLAY, 'wayland-0');
    assert.equal(box.env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/0/bus');
    assert.equal((await box.stat('/run/user/0/bus')).type, 'other');
    assert.equal((await box.stat('/run/user/0')).mode, 0o700);
    assert.equal((await box.stat('/run/user/0/wayland-0')).type, 'other');
    assert.deepEqual(await box.display.enable({ width: 1280 }), info);
    await assert.rejects(box.display.enable({ width: 640 }), { code: 'EBUSY' });
    await assert.rejects(box.display.enable({ scale: 1.5 }), { code: 'EBUSY' });
    await assert.rejects(box.display.enable({ scale: 1.3333 }), { code: 'EINVAL' });
    assert.deepEqual(await box.display.windows(), []);
    // No page under Node to show it on.
    await assert.rejects(box.display.attach({ nodeType: 1 } as Element), { code: 'EOPNOTSUPP' });
    await assert.rejects(box.display.detach(), { code: 'EOPNOTSUPP' });
    Object.assign(base, counts());
  });

  let first: Client;
  it('maps a client\'s window: windows(), a picture of the output and of the window', async () => {
    first = await client(box, ['first', 'org.example.first', '200', '100', 'ffff00']);
    await first.until(/^mapped$/m);
    const [w] = await box.display.windows();
    assert.deepEqual(w, { id: 1, title: 'first', appId: 'org.example.first', x: 0, y: 0, width: 200, height: 100, focused: true, pid: first.pid, state: 'normal', decorated: true, resizable: true });
    assert.match(first.out, /keymap 1 \d+\n/);
    assert.match(first.out, /configure 0 0 activated\n/);
    const full = decodePng(await box.display.screenshot());
    assert.deepEqual([full.width, full.height], [1280, 800]);
    showsWindow(full, 0, 0, 200, 100, 'ffff00');
    assert.deepEqual(at(full, 300, 300), [0x20, 0x20, 0x20]);
    const one = decodePng(await box.display.screenshot({ window: 1 }));
    assert.deepEqual([one.width, one.height], [200, 100]);
    showsWindow(one, 0, 0, 200, 100, 'ffff00');
  });

  it('sends the client pointer, button, wheel and key events, in output pixels', async () => {
    await box.display.input([
      { type: 'pointer', x: 300, y: 300 },
      { type: 'pointer', x: 40, y: 30 },
      { type: 'pointer', x: 41.5, y: 32 },
      { type: 'button', pressed: true },
      { type: 'button', pressed: false },
      { type: 'button', button: 'right', pressed: true },
      { type: 'scroll', dy: 1 },
      { type: 'key', key: 'KeyA', pressed: true },
      { type: 'key', key: 'KeyA', pressed: false },
      { type: 'key', key: 28, pressed: true },
    ]);
    await first.until(/key 28 1\n/);
    const tail = first.out.slice(first.out.indexOf('mapped\n'));
    assert.match(tail, /pointer leave\npointer enter 40\.0 30\.0\npointer motion 41\.5 32\.0\nbutton 272 1\nbutton 272 0\nbutton 273 1\ndiscrete 0 1\naxis 0 10\.0\nkey 30 1\nkey 30 0\nkey 28 1\n/);
    await assert.rejects(box.display.input([{ type: 'key', key: 'Hyper', pressed: true }]), { code: 'EINVAL' });
  });

  let second: Client;
  it('puts a second window above the first; a click on the first raises it and gives it the keyboard', async () => {
    second = await client(box, ['second', 'org.example.second', '160', '120', '00ffff']);
    await second.until(/^mapped$/m);
    const list = await box.display.windows();
    assert.deepEqual(list.map((w) => [w.title, w.focused, w.pid]), [['first', false, first.pid], ['second', true, second.pid]]);
    const [a, b] = list;
    assert.deepEqual([b.x, b.y], [32, 32]);
    await first.until(/keyboard leave\n/);
    let full = decodePng(await box.display.screenshot());
    showsWindow(full, b.x, b.y, 160, 120, '00ffff');
    // Where the second leaves the first uncovered, the first.
    assert.deepEqual(at(full, 10, 10), [255, 0, 0]);
    await box.display.input([{ type: 'pointer', x: a.x + 5, y: a.y + 5 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await first.until(/keyboard enter\n.*configure 0 0 activated\n/s);
    assert.deepEqual((await box.display.windows()).map((w) => [w.title, w.focused]), [['second', false], ['first', true]]);
    // Raised: where the two overlap, the first.
    full = decodePng(await box.display.screenshot());
    assert.deepEqual(at(full, b.x + 10, b.y + 10), quadrant(b.x + 10, b.y + 10, 200, 100, 'ffff00'));
  });

  it('drops a client that breaks the protocol, after wl_display.error; the others go on', async () => {
    const bad = await client(box, ['bad', 'org.example.bad', '50', '50', 'ffffff', '--bad']);
    assert.equal(await bad.exit, 1);
    assert.match(bad.out, /error 1 0 invalid object 9999\n/);
    // Its window took the keyboard as it was mapped; gone, the keyboard goes to the window on top.
    assert.deepEqual((await box.display.windows()).map((w) => [w.title, w.focused]), [['second', false], ['first', true]]);
    await box.display.input([{ type: 'key', key: 'KeyB', pressed: true }]);
    await first.until(/key 48 1\n/);
  });

  it('close() asks the client, which exits; a killed client\'s window goes and what it held is let go', async () => {
    await box.display.close(1);
    await first.until(/close\n/);
    assert.equal(await first.exit, 0);
    await second.kill();
    await second.exit;
    for (let i = 0; i < 100 && (await box.display.windows()).length > 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await box.display.windows(), []);
    await assert.rejects(box.display.close(2), { code: 'ENOENT' });
    for (let i = 0; i < 100 && JSON.stringify(counts()) !== JSON.stringify(base); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(counts(), base);
    assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
  });

  it('fires frame callbacks at the frame rate (10 a second)', async () => {
    const c = await client(box, ['frames', 'org.example.frames', '64', '64', '808080', '--frames', '10']);
    await c.until(/^frames 10 \d+$/m);
    const ms = Number(/^frames 10 (\d+)$/m.exec(c.out)![1]);
    assert.ok(ms >= 850 && ms < 3000, `10 frame callbacks took ${ms} ms`);
    await c.kill();
    await c.exit;
  });

  it('update() moves, resizes, maximizes, minimizes and restores a window; its client draws at the size asked; onWindows tells of each change', async () => {
    const seen: string[] = [];
    const stop = box.display.onWindows((list) => seen.push(list.map((w) => `${w.title} ${w.x},${w.y} ${w.width}x${w.height} ${w.state}`).join('; ')));
    const c = await client(box, ['managed', 'org.example.managed', '200', '100', 'ff00ff', '--resize']);
    await c.until(/^mapped$/m);
    const id = (await box.display.windows()).find((w) => w.pid === c.pid)!.id;
    const info = async () => (await box.display.windows()).find((w) => w.id === id)!;
    await box.display.update(id, { x: 300, y: 200 });
    assert.deepEqual([(await info()).x, (await info()).y], [300, 200]);
    showsWindow(decodePng(await box.display.screenshot()), 300, 200, 200, 100, 'ff00ff');
    await box.display.update(id, { width: 320, height: 160 });
    await c.until(/^configure 320 160 activated\ndrawn 320 160$/m);
    for (let i = 0; i < 100 && (await info()).width !== 320; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([(await info()).width, (await info()).height], [320, 160]);
    showsWindow(decodePng(await box.display.screenshot()), 300, 200, 320, 160, 'ff00ff');
    await box.display.update(id, { state: 'maximized' });
    await c.until(/^configure 1280 800 maximized,activated\ndrawn 1280 800$/m);
    for (let i = 0; i < 100 && (await info()).state !== 'maximized'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([(await info()).x, (await info()).y, (await info()).width], [0, 0, 1280]);
    showsWindow(decodePng(await box.display.screenshot()), 0, 0, 1280, 800, 'ff00ff');
    await box.display.update(id, { state: 'minimized' });
    assert.equal((await info()).state, 'minimized');
    assert.deepEqual(at(decodePng(await box.display.screenshot()), 100, 100), [0x20, 0x20, 0x20]);
    await box.display.update(id, { state: 'normal' });
    await c.until(/^configure 320 160 activated\ndrawn 320 160$/m);
    for (let i = 0; i < 100 && (await info()).state !== 'normal'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([(await info()).x, (await info()).y, (await info()).width], [300, 200, 320]);
    await assert.rejects(box.display.update(id, { state: 'shaded' as never }), { code: 'EINVAL' });
    await assert.rejects(box.display.update(99, { focused: true }), { code: 'ENOENT' });
    await box.display.close(id);
    assert.equal(await c.exit, 0);
    for (let i = 0; i < 100 && seen.at(-1) !== ''; i++) await new Promise((r) => setTimeout(r, 10));
    stop();
    for (const want of ['managed 300,200 200x100 normal', 'managed 300,200 320x160 normal', 'managed 0,0 1280x800 maximized', 'managed 0,0 1280x800 minimized', 'managed 300,200 320x160 normal']) {
      assert.ok(seen.includes(want), `onWindows told of "${want}": ${seen.join(' | ')}`);
    }
  });

  it('the clipboard: a client\'s copy read by the embedder and pasted by another client; the embedder\'s text pasted; large text', async () => {
    assert.equal(await box.display.readClipboard(), null);
    const a = await client(box, ['copier', 'org.example.copier', '100', '50', 'ff00ff', '--copy', 'héllo from a']);
    await a.until(/^keyboard enter$/m);
    for (let i = 0; i < 100 && (await box.display.readClipboard()) === null; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(await box.display.readClipboard(), 'héllo from a');
    assert.match(a.out, /^sent text\/plain;charset=utf-8$/m);
    // Another client gets the keyboard, and with it the selection, which it reads from a.
    const b = await client(box, ['paster', 'org.example.paster', '100', '50', '00ffff', '--paste']);
    await b.until(/^paste héllo from a$/m);
    // The embedder's text: a's source is cancelled; b, which has the keyboard, is offered it at once.
    await box.display.writeClipboard('from the embedder');
    await b.until(/^paste from the embedder$/m);
    await a.until(/^cancelled$/m);
    // Large: 300 000 bytes, more than a pipe holds, both ways.
    const big = await client(box, ['big', 'org.example.big', '50', '50', 'ffffff', '--copy-bytes', '300000']);
    await big.until(/^keyboard enter$/m);
    let text: string | null = null;
    for (let i = 0; i < 100 && (text = await box.display.readClipboard())?.length !== 300000; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(text, 'x'.repeat(300000));
    await box.display.writeClipboard('y'.repeat(300000));
    await box.display.update((await box.display.windows()).find((w) => w.pid === b.pid)!.id, { focused: true });
    await b.until(/^paste y{40} \+299960$/m);
    for (const c of [a, b, big]) {
      await c.kill();
      await c.exit;
    }
    // The program of the selection gone: none.
    await box.display.writeClipboard('');
    assert.equal(await box.display.readClipboard(), '');
  });

  it('popups (xdg_popup): a press opens one that grabs, a press on it one on it, a press outside dismisses both, topmost first', async () => {
    const c = await client(box, ['menus', 'org.example.menus', '200', '100', 'ff00ff', '--popup']);
    await c.until(/^mapped$/m);
    const w = (await box.display.windows()).find((x) => x.pid === c.pid)!;
    const press = (x: number, y: number) => box.display.input([{ type: 'pointer', x, y }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await press(w.x + 20, w.y + 10);
    await c.until(/^popup 1 20 10 40 30$/m);
    // Its window's keyboard went to the popup; the popup is drawn over the window, the window's list is as it was.
    await c.until(/^keyboard leave\nkeyboard enter$/m);
    const yellow = [255, 255, 0];
    let img: ReturnType<typeof decodePng>;
    for (let i = 0; i < 100 && JSON.stringify(at((img = decodePng(await box.display.screenshot())), w.x + 25, w.y + 15)) !== JSON.stringify(yellow); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(at(img!, w.x + 25, w.y + 15), yellow);
    assert.deepEqual((await box.display.windows()).find((x) => x.pid === c.pid), w);
    // On it, another: at the place pressed, relative to the first.
    await press(w.x + 30, w.y + 20);
    await c.until(/^popup 2 10 10 40 30$/m);
    for (let i = 0; i < 100 && JSON.stringify(at((img = decodePng(await box.display.screenshot())), w.x + 35, w.y + 25)) !== '[255,0,255]'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(at(img!, w.x + 35, w.y + 25), [255, 0, 255]);
    // Outside the client's surfaces: both dismissed, the topmost first; the press goes to no one.
    const before = c.out.length;
    await press(1200, 700);
    await c.until(/^popup_done 2\npopup_done 1$/m);
    assert.doesNotMatch(c.out.slice(before), /^button /m);
    for (let i = 0; i < 100 && JSON.stringify(at((img = decodePng(await box.display.screenshot())), w.x + 25, w.y + 15)) === JSON.stringify(yellow); i++) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(at(img!, w.x + 25, w.y + 15), quadrant(25, 15, 200, 100, 'ff00ff'));
    await c.kill();
    await c.exit;
  });

  it('pointer lock (zwp_pointer_constraints_v1) and relative motion (zwp_relative_pointer_v1): on its window with the keyboard, relative motion alone, off and on again with the keyboard; fullscreen as the client asks', async () => {
    const c = await client(box, ['locker', 'org.example.locker', '200', '100', 'ff00ff', '--lock', '--fullscreen']);
    await c.until(/^mapped$/m);
    const w = (await box.display.windows()).find((x) => x.pid === c.pid)!;
    // Headless, the lock activates once the pointer is on its surface (its window, new, has the keyboard).
    await box.display.input([{ type: 'pointer', x: w.x + 10, y: w.y + 10 }]);
    await c.until(/^pointer enter 10\.0 10\.0\nlocked$/m);
    // Locked: the pointer stays where it is, the client hears relative motion alone; buttons as ever.
    let from = c.out.length;
    await box.display.input([{ type: 'pointer', x: w.x + 50, y: w.y + 50 }, { type: 'relative', dx: 7, dy: -3 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await c.until(/^relative 7\.0 -3\.0\nbutton 272 1\nbutton 272 0$/m);
    assert.doesNotMatch(c.out.slice(from), /^pointer (motion|leave)/m);
    // Another window takes the keyboard: unlocked; its window has it again: locked again (a persistent lock).
    const other = await client(box, ['other', 'org.example.other', '50', '50', '00ffff']);
    await c.until(/^unlocked$/m);
    from = c.out.length;
    await box.display.update(w.id, { focused: true });
    await box.display.input([{ type: 'pointer', x: w.x + 12, y: w.y + 11 }]);
    for (let i = 0; i < 1500 && !/^locked$/m.test(c.out.slice(from)); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(c.out.slice(from), /^locked$/m);
    await other.kill();
    await other.exit;
    // F: the client asks for fullscreen, the configure has the output's size and the state; again: back.
    await box.display.input([key('KeyF', true), key('KeyF', false)]);
    await c.until(/^ask fullscreen\n(key 33 0\n)?configure 1280 800 fullscreen,activated$/m);
    for (let i = 0; i < 100 && (await box.display.windows()).find((x) => x.id === w.id)?.state !== 'fullscreen'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await box.display.windows()).find((x) => x.id === w.id)?.state, 'fullscreen');
    await box.display.input([key('KeyF', true), key('KeyF', false)]);
    await c.until(/^ask normal\n(key 33 0\n)?configure 200 100 activated$/m);
    await c.kill();
    await c.exit;
  });

  it('text input (zwp_text_input_v3): enter with the keyboard, preedit and commit from input(), done with its commits; leave; keys for a client with none', async () => {
    const c = await client(box, ['typist', 'org.example.typist', '200', '100', 'ffff00', '--text-input']);
    await c.until(/^mapped$/m);
    await c.until(/^ti enter$/m);
    let from = c.out.length;
    // The client enabled it at enter (its first commit): composing, then committing (a surrogate pair among them).
    await box.display.input([{ type: 'preedit', text: 'ni', cursor: 1 }, { type: 'preedit', text: '你𠮷', cursor: 1, cursorEnd: 3 }, { type: 'text', text: '你好𠮷' }]);
    await c.until(/^commit "你好𠮷"\ndone 1$/m);
    assert.match(c.out.slice(from), /^preedit "ni" 1 1\ndone 1\npreedit "你𠮷" 3 7\ndone 1\ncommit "你好𠮷"\ndone 1\n/m);
    // It sent its cursor again after that done (its second commit): the next done counts it.
    await new Promise((r) => setTimeout(r, 50));
    await box.display.input([{ type: 'text', text: 'ok' }]);
    await c.until(/^commit "ok"\ndone 2$/m);
    // Another client takes the keyboard: leave; text for it, which has no text input, is typed with keys.
    const other = await client(box, ['keys', 'org.example.keys', '50', '50', '00ffff']);
    await other.until(/^keyboard enter$/m);
    await c.until(/^ti leave$/m);
    await box.display.input([{ type: 'text', text: 'hI' }]);
    await other.until(/^key 42 0$/m);
    assert.match(other.out, /^key 35 1\nkey 35 0\nkey 42 1\nkey 23 1\nkey 23 0\nkey 42 0$/m);
    await assert.rejects(box.display.input([{ type: 'text', text: '中' }]), { code: 'EINVAL' });
    await assert.rejects(box.display.input([{ type: 'preedit', text: 'x' }]), { code: 'EINVAL' });
    await other.kill();
    await other.exit;
    // The keyboard back: enter again, enabled again.
    from = c.out.length;
    await c.until(/^ti enter$/m);
    for (let i = 0; i < 100 && !/^ti enter$/m.test(c.out.slice(from)); i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 50));
    await box.display.input([{ type: 'text', text: '好' }]);
    await c.until(/^commit "好"$/m);
    await c.kill();
    await c.exit;
  });

  // Real client libraries (tools/toolchain/build-wayland.sh): libwayland-client, and SDL3 with libxkbcommon.
  const key = (name: string, pressed: boolean): DisplayInput => ({ type: 'key', key: name, pressed });
  const gone = async (pid: number): Promise<void> => {
    for (let i = 0; i < 100 && (await box.display.windows()).some((w) => w.pid === pid); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(!(await box.display.windows()).some((w) => w.pid === pid), `the window of process ${pid} is gone`);
  };

  it('a client on libwayland-client (C): its window and pixels, input with the modifiers it changes, close', { skip: hasApp('wl-client') ? false : 'needs wl-client in demo/apps (tools/toolchain/build-wayland.sh)' }, async () => {
    const c = await program(box, '/usr/bin/wl-client', ['libwayland', 'org.example.c', '120', '80', 'ff00ff']);
    await c.until(/^mapped$/m);
    // The keymap read through a private mapping of the sealed file (as toolkits read it), then the repeat rate.
    assert.match(c.out, /^keymap 1 \d+ xkb_keymap\nrepeat 25 600\n/m);
    const w = (await box.display.windows()).find((x) => x.pid === c.pid)!;
    assert.deepEqual([w.title, w.appId, w.width, w.height, w.focused], ['libwayland', 'org.example.c', 120, 80, true]);
    showsWindow(decodePng(await box.display.screenshot({ window: w.id })), 0, 0, 120, 80, 'ff00ff');
    showsWindow(decodePng(await box.display.screenshot()), w.x, w.y, 120, 80, 'ff00ff');
    await box.display.input([
      // From off the window (it may have been mapped under the pointer).
      { type: 'pointer', x: 1279, y: 799 },
      { type: 'pointer', x: w.x + 10, y: w.y + 20 },
      { type: 'button', pressed: true },
      { type: 'button', pressed: false },
      { type: 'scroll', dy: -2 },
      key('ShiftLeft', true), key('KeyA', true), key('KeyA', false), key('ShiftLeft', false),
      key('CapsLock', true), key('CapsLock', false), key('CapsLock', true), key('CapsLock', false),
    ]);
    await c.until(/key 58 0\nmodifiers 0 0 0 0\n/);
    assert.match(c.out.slice(c.out.indexOf('mapped\n')), new RegExp([
      'pointer enter 10.0 20.0', 'button 272 1', 'button 272 0', 'discrete 0 -2', 'axis 0 -20.0',
      'key 42 1', 'modifiers 1 0 0 0', 'key 30 1', 'key 30 0', 'key 42 0', 'modifiers 0 0 0 0',
      'key 58 1', 'modifiers 2 0 2 0', 'key 58 0', 'modifiers 0 0 2 0', 'key 58 1', 'modifiers 2 0 2 0', 'key 58 0', 'modifiers 0 0 0 0', '',
    ].join('\n').replaceAll('.', '\\.')));
    await box.display.close(w.id);
    assert.equal(await c.exit, 0);
    assert.match(c.out, /close\n$/);
    await gone(c.pid);
  });

  it('a libwayland client that breaks the protocol gets the error, as libwayland reports it', { skip: hasApp('wl-client') ? false : 'needs wl-client in demo/apps' }, async () => {
    const c = await program(box, '/usr/bin/wl-client', ['bad', 'org.example.bad', '40', '40', 'ffffff', '--bad']);
    assert.equal(await c.exit, 1);
    assert.match(c.out, /^wl_surface#\d+: error 0: invalid scale 0$/m);
    assert.match(c.out, /^error wl_surface \d+ 0$/m);
    await gone(c.pid);
  });

  it('an SDL3 program (Wayland driver, software renderer): its frame, input through libxkbcommon, Shift and text, close', { skip: hasApp('sdl3-demo') ? false : 'needs sdl3-demo in demo/apps (tools/toolchain/build-wayland.sh)' }, async () => {
    const t0 = performance.now();
    const c = await program(box, '/usr/bin/sdl3-demo', ['160', '120', '00ffff']);
    await c.until(/^presented 160 120$/m);
    const firstFrame = Math.round(performance.now() - t0);
    assert.match(c.out, /^driver wayland renderer software$/m);
    // SDL prints "presented" before libwayland sends the commit (on its next pump): the window may come a moment later.
    let w: WindowInfo | undefined;
    for (const end = performance.now() + 30000; !(w = (await box.display.windows()).find((x) => x.pid === c.pid)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() > end) throw new Error(`no window of sdl3-demo 30 s after it presented; it printed:\n${c.out}`);
    }
    assert.deepEqual([w.title, w.appId, w.width, w.height, w.focused], ['sdl3-demo', 'org.h5box.sdl3-demo', 160, 120, true]);
    showsWindow(decodePng(await box.display.screenshot({ window: w.id })), 0, 0, 160, 120, '00ffff');
    await box.display.input([
      { type: 'pointer', x: w.x + 40, y: w.y + 30 },
      { type: 'button', pressed: true },
      { type: 'button', pressed: false },
      { type: 'scroll', dy: 1 },
      key('KeyA', true), key('KeyA', false),
      key('ShiftLeft', true), key('KeyA', true), key('KeyA', false), key('Digit1', true), key('Digit1', false), key('ShiftLeft', false),
    ]);
    await c.until(/key up Left Shift Left Shift 0000\n/);
    const tail = c.out.slice(c.out.indexOf('focus 1\n'));
    assert.match(tail, /motion 40\.0 30\.0\nbutton 1 1 40\.0 30\.0\nbutton 1 0 40\.0 30\.0\nwheel 0\.0 -1\.0\n/);
    // Key codes through the keymap (libxkbcommon), text with and without Shift; mods 0001 is SDL_KMOD_LSHIFT.
    assert.match(tail, /key down A A 0000\ntext a\nkey up A A 0000\nkey down Left Shift Left Shift 0001\nkey down A A 0001\ntext A\nkey up A A 0001\nkey down 1 1 0001\ntext !\nkey up 1 1 0001\n/);
    await box.display.close(w.id);
    assert.equal(await c.exit, 0);
    assert.match(c.out, /quit\n$/);
    await gone(c.pid);
    console.log(`  sdl3-demo: first frame ${firstFrame} ms after start`);
  });

  it('libwayland-client with a text input (--text-input): enter, preedit, commit with a surrogate pair, done; its cursor sent again after the done', { skip: hasApp('wl-client') && readFileSync(join(APPS_DIR, 'wl-client.wasm')).includes('--text-input') ? false : 'needs the wl-client of apps-g10 (--text-input)' }, async () => {
    const c = await program(box, '/usr/bin/wl-client', ['ime', 'org.example.ime', '120', '80', '808080', '--text-input']);
    await c.until(/^ti enter$/m);
    // It enabled its text input at enter (its first commit).
    for (let i = 0; i < 100; i++) {
      try {
        await box.display.input([{ type: 'preedit', text: 'pin', cursor: 1, cursorEnd: 3 }]);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    await box.display.input([{ type: 'text', text: '拼音😀' }]);
    await c.until(/^commit "拼音😀"\ndone 1$/m);
    assert.match(c.out, /^preedit "pin" 1 3\ndone 1\n/m);
    // Three characters on, it sends its cursor again: the next done counts that commit.
    await new Promise((r) => setTimeout(r, 50));
    await box.display.input([{ type: 'text', text: 'x' }]);
    await c.until(/^commit "x"\ndone 2$/m);
    await box.display.close((await box.display.windows()).find((w) => w.pid === c.pid)!.id);
    assert.equal(await c.exit, 0);
    await gone(c.pid);
  });

  it('an SDL3 program enables text input (SDL_StartTextInput: zwp_text_input_v3): text an input method commits is its text', { skip: hasApp('sdl3-demo') ? false : 'needs sdl3-demo in demo/apps' }, async () => {
    const c = await program(box, '/usr/bin/sdl3-demo', ['160', '120', 'ff8000']);
    await c.until(/^presented 160 120$/m);
    let w: WindowInfo | undefined;
    for (const end = performance.now() + 30000; !(w = (await box.display.windows()).find((x) => x.pid === c.pid && x.focused)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() > end) throw new Error(`no window of sdl3-demo with the keyboard; it printed:\n${c.out}`);
    }
    // SDL enables its text input once its window has the keyboard: until then the text has no text input to go to.
    for (let i = 0; i < 100; i++) {
      try {
        await box.display.input([{ type: 'preedit', text: 'ni' }]);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 30));
      }
    }
    await box.display.input([{ type: 'text', text: '你好𠮷' }]);
    await c.until(/^text 你好𠮷$/m);
    await box.display.close(w.id);
    assert.equal(await c.exit, 0);
    await gone(c.pid);
  });

  it('each commit comes once, in order, to the Python client, wl-client and sdl3-demo: keys or a preedit, then text, at gaps of 0, 2, 5 and 20 ms', async () => {
    const n = 25;
    const clients: [string, () => Promise<Client>][] = [['the Python client', () => client(box, ['each', 'org.example.each', '120', '80', 'ff0000', '--text-input'])]];
    if (hasApp('wl-client') && readFileSync(join(APPS_DIR, 'wl-client.wasm')).includes('--text-input')) clients.push(['wl-client', () => program(box, '/usr/bin/wl-client', ['each', 'org.example.each', '120', '80', '808080', '--text-input'])]);
    if (hasApp('sdl3-demo')) clients.push(['sdl3-demo', () => program(box, '/usr/bin/sdl3-demo', ['160', '120', 'ff8000'])]);
    for (const [name, start] of clients) {
      const c = await start();
      // Its text input enabled (with the keyboard): until then a preedit has none to go to.
      for (let i = 0; ; i++) {
        try {
          await box.display.input([{ type: 'preedit', text: 'zh', cursor: 2 }]);
          break;
        } catch (err) {
          if (i === 300) throw new Error(`no text input of ${name} enabled: ${err}; it printed:\n${c.out}`);
          await new Promise((r) => setTimeout(r, 30));
        }
      }
      const from = c.out.length;
      let sent = '';
      for (const { how, gap } of COMMIT_CASES) sent += await commitEach(box, how, gap, n, sent.length);
      for (const end = performance.now() + 10000; committed(c.out.slice(from)).length < sent.length && performance.now() < end; ) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(committed(c.out.slice(from)), sent, name);
      const w = (await box.display.windows()).find((x) => x.pid === c.pid)!;
      await box.display.close(w.id);
      await c.exit;
      await gone(c.pid);
    }
  });

  // What the program package has of the clients' resize, maximize and clipboard (apps-g4 on): the test of each needs it.
  const wlNew = hasApp('wl-client') && readFileSync(join(APPS_DIR, 'wl-client.wasm')).includes('--maximize');
  const sdlNew = hasApp('sdl3-demo') && readFileSync(join(APPS_DIR, 'sdl3-demo.wasm')).includes('copied by sdl3-demo');

  it('libwayland-client: asks to be maximized, draws at each size asked, pastes the embedder\'s text, copies its own', { skip: wlNew ? false : 'needs the wl-client of apps-g4 (--resize, --maximize, --copy, --paste)' }, async () => {
    const c = await program(box, '/usr/bin/wl-client', ['wm', 'org.example.wm', '120', '80', 'ff00ff', '--resize', '--maximize', '--paste']);
    await c.until(/^configure 1280 800 maximized,activated\ndrawn 1280 800$/m);
    const id = (await box.display.windows()).find((w) => w.pid === c.pid)!.id;
    const info = async () => (await box.display.windows()).find((w) => w.id === id)!;
    for (let i = 0; i < 100 && (await info()).state !== 'maximized'; i++) await new Promise((r) => setTimeout(r, 10));
    showsWindow(decodePng(await box.display.screenshot()), 0, 0, 1280, 800, 'ff00ff');
    await box.display.update(id, { state: 'normal' });
    await c.until(/^configure 120 80 activated\ndrawn 120 80$/m);
    await box.display.update(id, { width: 300, height: 200, x: 100, y: 50 });
    await c.until(/^configure 300 200 activated\ndrawn 300 200$/m);
    for (let i = 0; i < 100 && (await info()).width !== 300; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual([(await info()).x, (await info()).y, (await info()).state], [100, 50, 'normal']);
    showsWindow(decodePng(await box.display.screenshot()), 100, 50, 300, 200, 'ff00ff');
    await box.display.writeClipboard('to wl-client');
    await c.until(/^paste to wl-client$/m);
    const d = await program(box, '/usr/bin/wl-client', ['copier', 'org.example.copier', '50', '50', 'ffffff', '--copy', 'from wl-client']);
    await d.until(/^keyboard enter$/m);
    let text: string | null = null;
    for (let i = 0; i < 100 && (text = await box.display.readClipboard()) !== 'from wl-client'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(text, 'from wl-client');
    await c.until(/^paste from wl-client$/m).catch(() => {});
    for (const x of [c, d]) {
      await box.display.close((await box.display.windows()).find((w) => w.pid === x.pid)!.id);
      assert.equal(await x.exit, 0);
    }
  });

  it('SDL3: resized by update() it draws again; F2 maximizes and restores; Ctrl+C and Ctrl+V go through the clipboard', { skip: sdlNew ? false : 'needs the sdl3-demo of apps-g4 (resizable, F2, Ctrl+C, Ctrl+V)' }, async () => {
    const c = await program(box, '/usr/bin/sdl3-demo', ['160', '120', '00ffff']);
    await c.until(/^presented 160 120$/m);
    let w: WindowInfo | undefined;
    for (const end = performance.now() + 30000; !(w = (await box.display.windows()).find((x) => x.pid === c.pid)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() > end) throw new Error(`no window of sdl3-demo; it printed:\n${c.out}`);
    }
    assert.equal(w.resizable, true);
    await box.display.update(w.id, { width: 320, height: 240 });
    await c.until(/^presented 320 240$/m);
    for (let i = 0; i < 100 && (await box.display.windows()).find((x) => x.id === w!.id)!.width !== 320; i++) await new Promise((r) => setTimeout(r, 10));
    showsWindow(decodePng(await box.display.screenshot({ window: w.id })), 0, 0, 320, 240, '00ffff');
    await box.display.input([key('F2', true), key('F2', false)]);
    await c.until(/^maximized$/m);
    await c.until(/^presented 1280 800$/m);
    // Its commit of the new state may come a little after it prints (libwayland sends at its next flush).
    for (let i = 0; i < 100 && (await box.display.windows()).find((x) => x.id === w!.id)!.state !== 'maximized'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal((await box.display.windows()).find((x) => x.id === w!.id)!.state, 'maximized');
    await box.display.input([key('F2', true), key('F2', false)]);
    await c.until(/^restored$/m);
    await c.until(/presented 320 240\n(.*\n)*$/);
    await box.display.input([key('ControlLeft', true), key('KeyC', true), key('KeyC', false), key('ControlLeft', false)]);
    await c.until(/^copy$/m);
    let text: string | null = null;
    for (let i = 0; i < 100 && (text = await box.display.readClipboard()) !== 'copied by sdl3-demo'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(text, 'copied by sdl3-demo');
    await box.display.writeClipboard('to sdl3-demo');
    await box.display.input([key('ControlLeft', true), key('KeyV', true), key('KeyV', false), key('ControlLeft', false)]);
    await c.until(/^paste to sdl3-demo$/m);
    await box.display.close(w.id);
    assert.equal(await c.exit, 0);
  });

  const sdlPopups = hasApp('sdl3-demo') && readFileSync(join(APPS_DIR, 'sdl3-demo.wasm')).includes('menu item %d');

  it('SDL3: a right-click menu (xdg_popup) where the press was, an item chosen, closed by a press beside it; a tooltip where the pointer rests', { skip: sdlPopups ? false : 'needs the sdl3-demo of apps-g6 (menu and tooltip: SDL_CreatePopupWindow)' }, async () => {
    const c = await program(box, '/usr/bin/sdl3-demo', ['160', '120', '00ffff']);
    await c.until(/^presented 160 120$/m);
    let w: WindowInfo | undefined;
    for (let i = 0; i < 300 && !(w = (await box.display.windows()).find((x) => x.pid === c.pid)); i++) await new Promise((r) => setTimeout(r, 20));
    const to = (x: number, y: number): DisplayInput => ({ type: 'pointer', x: w!.x + x, y: w!.y + y });
    const press = (button: 'left' | 'right'): DisplayInput[] => [{ type: 'button', button, pressed: true }, { type: 'button', button, pressed: false }];
    // An earlier test left the right button down (a press of it again would be none).
    await box.display.input([{ type: 'button', button: 'right', pressed: false }]);
    /** The colour at (x, y) of the window, once it is `rgb`. */
    const shows = async (x: number, y: number, rgb: number[]): Promise<void> => {
      let got: number[] = [];
      for (let i = 0; i < 200 && JSON.stringify((got = at(decodePng(await box.display.screenshot()), w!.x + x, w!.y + y))) !== JSON.stringify(rgb); i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(got, rgb, `the colour at ${x}, ${y} of the window; sdl3-demo printed:\n${c.out}`);
    };
    await box.display.input([to(40, 30), ...press('right')]);
    await c.until(/^menu 40 30$/m);
    // Its three items over the window and past its right edge; no new window in the list.
    await shows(45, 35, [255, 128, 128]);
    await shows(45, 60, [128, 255, 128]);
    await shows(155, 85, [128, 128, 255]);
    assert.equal((await box.display.windows()).filter((x) => x.pid === c.pid).length, 1);
    await box.display.input([to(60, 30 + 24 + 10), ...press('left')]);
    await c.until(/^menu item 2\nmenu closed$/m);
    await shows(45, 35, [255, 0, 0]);
    // Again; a press on the window beside it closes it.
    await box.display.input([to(20, 20), ...press('right')]);
    await c.until(/^menu 20 20$/m);
    await shows(25, 25, [255, 128, 128]);
    await box.display.input([to(150, 110), ...press('left')]);
    await c.until(/menu 20 20\n(.*\n)*menu closed\n/);
    await shows(25, 25, [255, 0, 0]);
    // The pointer at rest: a tooltip below it; moved, gone.
    await box.display.input([to(30, 40)]);
    await c.until(/^tooltip 38 56$/m);
    await shows(45, 60, [255, 255, 224]);
    await box.display.input([to(31, 41)]);
    await c.until(/tooltip 38 56\n(.*\n)*tooltip hidden\n/);
    await shows(45, 60, [0, 0, 255]);
    await box.display.close(w!.id);
    assert.equal(await c.exit, 0);
  });

  it('SDL3 at a scale of 1.5 with SDL_WINDOW_HIGH_PIXEL_DENSITY: it draws at 1.5 itself (wp_fractional_scale_v1), its window 1.5 times its units', { skip: sdlPopups ? false : 'needs the sdl3-demo of apps-g6 (--hidpi)' }, async () => {
    const { box: scaled } = bootH5Box();
    try {
      await scaled.mountImage(await rootfsImage());
      await scaled.display.enable({ width: 640, height: 400, scale: 1.5 });
      const c = await program(scaled, '/usr/bin/sdl3-demo', ['160', '120', '00ffff', '--hidpi']);
      await c.until(/^presented 240 180$/m);
      let w: WindowInfo | undefined;
      for (let i = 0; i < 300 && !(w = (await scaled.display.windows())[0]); i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([w!.width, w!.height], [240, 180]);
      showsWindow(decodePng(await scaled.display.screenshot({ window: w!.id })), 0, 0, 240, 180, '00ffff');
      await scaled.display.close(w!.id);
      assert.equal(await c.exit, 0);
    } finally {
      await scaled.shutdown();
    }
  });

  it('left nothing behind: no window, sockets and file counts as before, no complaint in the kernel\'s log', async () => {
    assert.deepEqual(await box.display.windows(), []);
    for (let i = 0; i < 100 && JSON.stringify(counts()) !== JSON.stringify(base); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(counts(), base);
    assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
  });
});

describe('display at a scale of 2', { skip: ready ? false : 'needs python3 and its library in demo/apps' }, () => {
  it('lays out and draws in units of two pixels; input comes in pixels', async () => {
    const logs: string[] = [];
    const { box } = await startBox(logs);
    try {
      assert.equal((await box.display.enable({ width: 320, height: 200, scale: 2 })).scale, 2);
      const c = await client(box, ['hidpi', 'org.example.hidpi', '60', '40', 'ff00ff', '--scale', '2']);
      await c.until(/^mapped$/m);
      const [w] = await box.display.windows();
      assert.deepEqual([w.x, w.y, w.width, w.height], [0, 0, 120, 80]);
      const full = decodePng(await box.display.screenshot());
      assert.deepEqual([full.width, full.height], [320, 200]);
      showsWindow(full, 0, 0, 120, 80, 'ff00ff');
      await box.display.input([{ type: 'pointer', x: 50, y: 30 }]);
      await c.until(/pointer motion 25\.0 15\.0\n/);
      await box.display.close(w.id);
      assert.equal(await c.exit, 0);
    } finally {
      await box.shutdown();
    }
  });
});

// foot (tools/toolchain/build-foot.sh, foot-data.mjs): only in an image that names it (mkrootfs's NAMED_ONLY), so one of
// its own, with BusyBox and bash; the shell is bash without its files, with a prompt of its own.
const footReady = ['foot', 'busybox', 'bash'].every(hasApp) && existsSync(join(APPS_DIR, 'foot-data.tar.gz'));

describe('foot, the terminal', { skip: footReady ? false : 'needs foot.wasm and foot-data.tar.gz in demo/apps (tools/toolchain/build-foot.sh, foot-data.mjs), with busybox and bash' }, () => {
  const logs: string[] = [];
  let box: H5Box;
  let foot: Client;
  let id = 0;
  /** A cell of foot's grid, in pixels (the output's scale is 1): its window at 80 × 24 cells. */
  const cell = { width: 0, height: 0 };
  const PROMPT = '$ ';
  const type = (text: string) => box.display.input(keysFor(text));
  const chord = (...keys: string[]) => box.display.input([...keys.map((key) => ({ type: 'key' as const, key, pressed: true })), ...keys.reverse().map((key) => ({ type: 'key' as const, key, pressed: false }))]);
  const window = async () => (await box.display.windows()).find((w) => w.id === id)!;
  /** Waits for `path` in the box to hold what `test` likes; gives its text. */
  const fileThat = async (path: string, test: (text: string) => boolean, ms = 30000): Promise<string> => {
    let text = '';
    for (const end = performance.now() + ms; performance.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      if (await box.exists(path)) {
        text = await box.readFile(path, 'utf-8');
        if (test(text)) return text;
      }
    }
    throw new Error(`${path}: ${JSON.stringify(text)} after ${ms} ms; foot printed:\n${foot.out}`);
  };
  /** The window's picture: pixels unlike foot's background (#242424) in each row of cells, top to bottom. */
  const inked = async (): Promise<number[]> => {
    const img = decodePng(await box.display.screenshot({ window: id }));
    const rows: number[] = [];
    for (let r = 0; FOOT_PAD + r * cell.height + cell.height <= img.height; r++) {
      let n = 0;
      for (let y = FOOT_PAD + r * cell.height; y < FOOT_PAD + (r + 1) * cell.height; y++) {
        for (let x = 0; x < img.width; x++) if (at(img, x, y).some((v) => Math.abs(v - 0x24) > 24)) n++;
      }
      rows.push(n);
    }
    return rows;
  };

  before(async () => {
    ({ box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) }));
    await box.mountImage(await cachedRootfsImage({ label: 'foot', appsDir: APPS_DIR, programs: ['busybox', 'bash', 'foot'] }));
    await box.display.enable();
  });
  after(() => box?.shutdown());

  it('starts with its window and a prompt drawn, reading no font directory and writing no font cache', async () => {
    const caches = (await box.readDirectory('/var/cache/fontconfig')).map((e) => e.name).sort();
    assert.equal(caches.length, 2, 'the caches of /usr/share/fonts and of its dejavu/');
    const t0 = performance.now();
    foot = await program(box, '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: PROMPT });
    let w: WindowInfo | undefined;
    for (const end = performance.now() + 30000; !(w = (await box.display.windows()).find((x) => x.pid === foot.pid)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() > end) throw new Error(`no window of foot; it printed:\n${foot.out}`);
    }
    const mapped = Math.round(performance.now() - t0);
    id = w.id;
    assert.deepEqual([w.title, w.appId, w.focused], ['foot', 'foot', true]);
    // 80 × 24 cells (foot.ini) of DejaVu Sans Mono at 11 points.
    assert.ok((w.width - 2 * FOOT_PAD) % 80 === 0 && (w.height - 2 * FOOT_PAD) % 24 === 0, `${w.width} x ${w.height}`);
    Object.assign(cell, { width: (w.width - 2 * FOOT_PAD) / 80, height: (w.height - 2 * FOOT_PAD) / 24 });
    // The prompt, in the first row only.
    let rows: number[] = [];
    for (const end = performance.now() + 30000; !((rows = await inked())[0] > 0); await new Promise((r) => setTimeout(r, 50))) {
      if (performance.now() > end) throw new Error(`no prompt drawn; foot printed:\n${foot.out}`);
    }
    assert.ok(rows.slice(1).every((n) => n === 0), `ink below the first row: ${rows}`);
    console.log(`  foot: window ${mapped} ms after start, the prompt drawn ${Math.round(performance.now() - t0)} ms after; cells ${cell.width} x ${cell.height}`);
    assert.deepEqual((await box.readDirectory('/var/cache/fontconfig')).map((e) => e.name).sort(), caches);
    assert.equal(await box.exists('/usr/share/fonts/.uuid'), false);
  });

  it('types into the shell: the command runs, and its line and output are drawn in the rows below', async () => {
    await type('echo made-by-foot > /tmp/foot-made; echo done\n');
    assert.equal(await fileThat('/tmp/foot-made', (t) => t.length > 0), 'made-by-foot\n');
    let rows: number[] = [];
    for (const end = performance.now() + 10000; !((rows = await inked())[2] > 0) && performance.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    // The command (row 0), "done" (1), the next prompt (2).
    assert.ok(rows[0] > 0 && rows[1] > 0 && rows[2] > 0 && rows.slice(3).every((n) => n === 0), `ink by row: ${rows}`);
  });

  it('resized, the shell has the new rows and columns (TIOCSWINSZ, SIGWINCH)', async () => {
    await type("trap 'echo winch >> /tmp/foot-winch' WINCH; stty size > /tmp/foot-size\n");
    assert.equal(await fileThat('/tmp/foot-size', (t) => t.length > 0), '24 80\n');
    // Resized only once the shell waits for input again. Before that the signal goes to stty's group while stty still
    // has the terminal, or reaches bash while readline sets up its handlers, and bash runs the trap only at the next
    // key: as on Linux, where the gaps are a few microseconds; a busy machine widens them here to tens of milliseconds.
    for (const end = performance.now() + 30000; ; await new Promise((r) => setTimeout(r, 20))) {
      const shell = (await box.processes()).find((p) => p.ppid === foot.pid && p.comm === 'bash');
      if (shell?.threads.every((t) => t.call === 'poll')) break;
      if (performance.now() > end) throw new Error(`the shell is not waiting for input: ${JSON.stringify(shell)}`);
    }
    await box.display.update(id, { width: 400, height: 300 });
    for (const end = performance.now() + 30000; (await window()).width === 80 * cell.width + 2 * FOOT_PAD && performance.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    const w = await window();
    const [rows, cols] = [Math.floor((300 - 2 * FOOT_PAD) / cell.height), Math.floor((400 - 2 * FOOT_PAD) / cell.width)];
    assert.deepEqual([w.width, w.height], [cols * cell.width + 2 * FOOT_PAD, rows * cell.height + 2 * FOOT_PAD], 'resized by whole cells');
    await fileThat('/tmp/foot-winch', (t) => t.includes('winch'));
    await type('stty size > /tmp/foot-size\n');
    // Not the file the redirection has just made empty, before stty writes it.
    assert.equal(await fileThat('/tmp/foot-size', (t) => t.length > 0 && t !== '24 80\n'), `${rows} ${cols}\n`);
  });

  it('pastes the embedder\'s text at Ctrl+Shift+V; what the mouse selects is the clipboard\'s (selection-target=clipboard)', async () => {
    await box.display.writeClipboard('echo pasted-in-foot > /tmp/foot-pasted');
    await chord('ControlLeft', 'ShiftLeft', 'KeyV');
    await type('\n');
    assert.equal(await fileThat('/tmp/foot-pasted', (t) => t.length > 0), 'pasted-in-foot\n');
    // Shift+Insert pastes the clipboard too (foot.ini: there is no primary selection).
    await box.display.writeClipboard('echo by-shift-insert > /tmp/foot-si');
    await chord('ShiftLeft', 'Insert');
    await type('\n');
    assert.equal(await fileThat('/tmp/foot-si', (t) => t.length > 0), 'by-shift-insert\n');
    // "copy-me" alone on the first row, then dragged over with the left button.
    await type('clear; echo copy-me\n');
    let rows: number[] = [];
    for (const end = performance.now() + 10000; !((rows = await inked())[1] > 0 && rows[2] === 0) && performance.now() < end; ) await new Promise((r) => setTimeout(r, 50));
    const w = await window();
    const y = w.y + FOOT_PAD + cell.height / 2;
    await box.display.input([
      { type: 'pointer', x: w.x + 1, y },
      { type: 'button', pressed: true },
      { type: 'pointer', x: w.x + FOOT_PAD + 4 * cell.width, y },
      { type: 'pointer', x: w.x + FOOT_PAD + 7 * cell.width - 1, y },
      { type: 'button', pressed: false },
    ]);
    let text: string | null = null;
    for (let i = 0; i < 200 && (text = await box.display.readClipboard()) !== 'copy-me'; i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(text, 'copy-me');
  });

  it('scrolls back with the wheel through what went past, and down again', async () => {
    await type('seq 1 100\n');
    let bottom = '';
    for (let i = 0, last = ''; i < 100; i++, last = bottom) {
      await new Promise((r) => setTimeout(r, 50));
      bottom = Buffer.from(await box.display.screenshot({ window: id })).toString('base64');
      if (bottom === last && i > 4) break;
    }
    await box.display.input([{ type: 'pointer', x: (await window()).x + 50, y: (await window()).y + 50 }, { type: 'scroll', dy: -5 }]);
    let up = bottom;
    for (let i = 0; i < 100 && up === bottom; i++) {
      await new Promise((r) => setTimeout(r, 50));
      up = Buffer.from(await box.display.screenshot({ window: id })).toString('base64');
    }
    assert.notEqual(up, bottom, 'the view moved back');
    await box.display.input([{ type: 'scroll', dy: 20 }]);
    let down = up;
    for (let i = 0; i < 100 && down !== bottom; i++) {
      await new Promise((r) => setTimeout(r, 50));
      down = Buffer.from(await box.display.screenshot({ window: id })).toString('base64');
    }
    assert.equal(down, bottom, 'back at the bottom, as before');
  });

  it('closed, it ends, and the shell gets SIGHUP', async () => {
    // A shell that waits for a command, as bash does not: bash at its prompt reads the end of the hung-up terminal
    // and exits without running its HUP trap, here as on Linux (a pty closed under it, then SIGHUP to its group).
    await type(`exec sh -c 'trap "echo hup > /tmp/foot-hup; exit" HUP; echo ready > /tmp/foot-ready; while :; do sleep 1; done'\n`);
    await fileThat('/tmp/foot-ready', (t) => t === 'ready\n');
    await box.display.close(id);
    await foot.exit;
    assert.equal(await fileThat('/tmp/foot-hup', (t) => t.length > 0), 'hup\n');
    for (let i = 0; i < 100 && (await box.display.windows()).length; i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(await box.display.windows(), []);
    assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
  });
});

// foot built with IME (its text-input-v3 interface is in it then: apps-g10 on) and the CJK font layer
// (fonts-noto-sans-sc.tar.gz, tools/toolchain/fonts-cjk.mjs): two boxes of foot's image, one with the layer mounted.
const footIme = footReady && readFileSync(join(APPS_DIR, 'foot.wasm')).includes('zwp_text_input_manager_v3');
const cjkLayer = existsSync(join(APPS_DIR, 'fonts-noto-sans-sc.tar.gz'));

describe('foot with an input method, and the CJK font layer', { skip: footIme ? false : 'needs a foot.wasm built with IME (the program package apps-g10), foot-data.tar.gz, busybox and bash' }, () => {
  const boxes: H5Box[] = [];
  after(async () => {
    for (const b of boxes) await b.shutdown();
  });
  /** A box of foot's image (the layer mounted on it with `layer`), foot running bash, its window, and how long and how much. */
  const footBox = async (layer: Uint8Array | null) => {
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    boxes.push(box);
    await box.mountImage(await cachedRootfsImage({ label: 'foot', appsDir: APPS_DIR, programs: ['busybox', 'bash', 'foot'] }));
    const mounted = layer && (await box.mountImage(layer));
    await box.display.enable();
    const caches = (await box.readDirectory('/var/cache/fontconfig')).map((e) => e.name).sort();
    const t0 = performance.now();
    const foot = await program(box, '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: '$ ' });
    let w: WindowInfo | undefined;
    for (const end = performance.now() + 30000; !(w = (await box.display.windows()).find((x) => x.pid === foot.pid)); await new Promise((r) => setTimeout(r, 20))) {
      if (performance.now() > end) throw new Error(`no window of foot; it printed:\n${foot.out}`);
    }
    const mapped = performance.now() - t0;
    const memory = (await box.usage()).processes.filter((p) => p.pid === foot.pid).reduce((n, p) => n + p.memoryBytes, 0);
    return { box, foot, w, logs, caches, mapped, memory, mountMs: mounted?.mountMs ?? 0 };
  };
  /** The cells of row `r` of `w`'s picture from column `c` for `n` columns, as RGB bytes; and whether any is unlike the background. */
  const cells = async (box: H5Box, w: WindowInfo, r: number, c: number, n: number) => {
    const img = decodePng(await box.display.screenshot({ window: w.id }));
    const cw = (w.width - 2 * FOOT_PAD) / 80;
    const ch = (w.height - 2 * FOOT_PAD) / 24;
    const out: number[] = [];
    for (let y = FOOT_PAD + r * ch; y < FOOT_PAD + (r + 1) * ch; y++) for (let x = FOOT_PAD + c * cw; x < FOOT_PAD + (c + n) * cw; x++) out.push(...at(img, x, y));
    return { bytes: Buffer.from(out), ink: out.some((v) => Math.abs(v - 0x24) > 24) };
  };

  it('commits Chinese text from input() to bash (text-input-v3), and shows what is composed; with the layer the characters are drawn, not boxes; no font directory read, no cache written', async () => {
    // The layer as an embedder mounts it: the package unpacked, an image of it dated like the system's (docs/images.md).
    let layer: Uint8Array | null = null;
    if (cjkLayer) {
      const { buildImage, entriesFromDirectory } = await import('../../tools/mkimage.mjs');
      const { IMAGE_EPOCH } = await import('../../tools/image-epoch.mjs');
      const dir = mkdtempSync(join(tmpdir(), 'h5box-cjk-'));
      try {
        execFileSync('tar', ['-xzf', join(APPS_DIR, 'fonts-noto-sans-sc.tar.gz'), '-C', dir]);
        const mtime = IMAGE_EPOCH * 1000;
        layer = buildImage({ entries: entriesFromDirectory(dir, '/', { mtime }).filter((e) => e.path !== '/'), mtime, level: 0 }).image;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const results: { name: string; halves: boolean[]; same: boolean }[] = [];
    for (const l of cjkLayer ? [null, layer] : [null]) {
      const { box, foot, w, logs, caches, mapped, memory, mountMs } = await footBox(l);
      const type = (text: string) => box.display.input(keysFor(text));
      // The prompt drawn: then the keyboard is foot's.
      for (const end = performance.now() + 30000; !(await cells(box, w, 0, 0, 2)).ink; await new Promise((r) => setTimeout(r, 50))) {
        if (performance.now() > end) throw new Error(`no prompt; foot printed:\n${foot.out}`);
      }
      // Its text input is enabled once foot has read the compositor's enter, which its first frames can come ahead of:
      // an empty preedit (nothing to foot) is refused until then. What follows is not retried.
      for (const end = performance.now() + 30000; ; await new Promise((r) => setTimeout(r, 20))) {
        const refused = await box.display.input([{ type: 'preedit', text: '' }]).then(() => null, (err: Error) => err);
        if (!refused) break;
        if (performance.now() > end || !refused.message.includes('no text input enabled')) throw refused;
      }
      const t0 = performance.now();
      await type('clear; echo ');
      // Composing: foot draws the preedit at its cursor (row 0, after "$ clear; echo ", 14 columns).
      const before = await cells(box, w, 0, 14, 4);
      await box.display.input([{ type: 'preedit', text: 'zhong', cursor: 5 }]);
      let during = before;
      for (let i = 0; i < 100 && during.bytes.equals(before.bytes); i++) {
        await new Promise((r) => setTimeout(r, 30));
        during = await cells(box, w, 0, 14, 4);
      }
      assert.ok(!during.bytes.equals(before.bytes), 'the preedit drawn at the cursor');
      await box.display.input([{ type: 'text', text: '中文' }]);
      await type(' > /tmp/cjk; cat /tmp/cjk\n');
      for (const end = performance.now() + 30000; !(await box.exists('/tmp/cjk')) || (await box.readFile('/tmp/cjk', 'utf-8')) !== '中文\n'; await new Promise((r) => setTimeout(r, 50))) {
        if (performance.now() > end) throw new Error(`/tmp/cjk: ${(await box.exists('/tmp/cjk')) ? JSON.stringify(await box.readFile('/tmp/cjk', 'utf-8')) : 'none'}; foot printed:\n${foot.out}`);
      }
      const committed = performance.now() - t0;
      // Once the next prompt is drawn (row 1; clear ran first), cat's line is row 0: 中 in columns 0-1, 文 in 2-3 (double
      // width). Boxes (or nothing) are the same for both; glyphs differ.
      for (const end = performance.now() + 10000; !(await cells(box, w, 1, 0, 2)).ink && performance.now() < end; ) await new Promise((r) => setTimeout(r, 30));
      await new Promise((r) => setTimeout(r, 200));
      const left = await cells(box, w, 0, 0, 2);
      const right = await cells(box, w, 0, 2, 2);
      const name = l ? 'with the layer' : 'without';
      results.push({ name, halves: [left.ink, right.ink], same: left.bytes.equals(right.bytes) });
      // No font directory read, no cache written: the caches are the image's (and the layer's).
      assert.deepEqual((await box.readDirectory('/var/cache/fontconfig')).map((e) => e.name).sort(), caches);
      assert.equal(caches.length, l ? 3 : 2);
      assert.deepEqual(logs.filter((x) => /\[(warn|error)\]|unimplemented/.test(x)), []);
      console.log(`  foot ${name}: window ${Math.round(mapped)} ms after start, memory ${Math.round(memory / 1048576)} MiB; text committed and run ${Math.round(committed)} ms${l ? `; the layer mounted in ${Math.round(mountMs)} ms` : ''}`);
      await box.display.close(w.id);
      await foot.exit;
    }
    // Without the layer: no glyph for either (the same box, or nothing); with it: two different characters, both drawn.
    assert.equal(results[0].same, true, `without the layer: ${JSON.stringify(results[0])}`);
    if (cjkLayer) assert.deepEqual(results[1], { name: 'with the layer', halves: [true, true], same: false });
  });

  it('every commit reaches the terminal once, in order: keys or a preedit, then text, at gaps of 0, 2, 5 and 20 ms, 40 times each', async () => {
    const { box, foot, w } = await footBox(null);
    for (const end = performance.now() + 30000; !(await cells(box, w, 0, 0, 2)).ink; await new Promise((r) => setTimeout(r, 50))) {
      if (performance.now() > end) throw new Error(`no prompt; foot printed:\n${foot.out}`);
    }
    // cat writes each line it reads (the terminal echoes what is typed, so foot's cursor moves at each).
    // 40 × 8 cases = 320 commits (~96% catch rate on a 1% drop rate).
    const n = 40;
    const results: string[] = [];
    let first = 0;
    for (const { how, gap } of COMMIT_CASES) {
      const file = `/tmp/commits-${how}-${gap}`;
      await box.display.input(keysFor(`cat > ${file}\n`));
      await new Promise((r) => setTimeout(r, 300));
      const sent = await commitEach(box, how, gap, n, first);
      first += n;
      await box.display.input(keysFor('\n'));
      let got = '';
      for (const end = performance.now() + 10000; !got.endsWith('\n') && performance.now() < end; await new Promise((r) => setTimeout(r, 20))) {
        if (await box.exists(file)) got = await box.readFile(file, 'utf-8');
      }
      await box.display.input([{ type: 'key', key: 'ControlLeft', pressed: true }, ...keysFor('d'), { type: 'key', key: 'ControlLeft', pressed: false }]);
      const arrived = committed(got);
      const lost = [...sent].filter((c) => !arrived.includes(c)).join('');
      const odd = arrived === [...sent].filter((c) => arrived.includes(c)).join('') ? '' : ', doubled or out of order';
      results.push(`${how}, then text, gap ${gap} ms: ${arrived.length} of ${n}${lost && `, lost ${lost}`}${odd}`);
    }
    console.log(results.map((r) => `  foot: ${r}`).join('\n'));
    assert.deepEqual(results.filter((r) => !r.endsWith(` ${n} of ${n}`)), []);
    await box.display.close(w.id);
    await foot.exit;
  });
});

describe('LVGL\'s widgets demo (tools/toolchain/build-lvgl.sh)', { skip: hasApp('lvgl-demo') ? false : 'needs lvgl-demo.wasm in demo/apps (tools/toolchain/build-lvgl.sh; the program package apps-g6)' }, () => {
  it('starts with its window drawn; a click on a tab shows it, a click on a text area and keys type into it; closed, it exits', async () => {
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    try {
      await box.mountImage(await cachedRootfsImage({ label: 'lvgl', appsDir: APPS_DIR, programs: ['busybox', 'lvgl-demo'] }));
      await box.display.enable();
      const t0 = performance.now();
      const lvgl = await program(box, '/usr/bin/lvgl-demo', []);
      await lvgl.until(/^lvgl 800 480$/m);
      let w: WindowInfo | undefined;
      for (let i = 0; i < 300 && !(w = (await box.display.windows())[0]); i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([w!.title, w!.appId, w!.width, w!.height], ['lvgl-demo', 'lvgl-demo', 800, 480]);
      /** The window's picture, once it shows something and two in a row are alike (LVGL draws at its own pace). */
      const settled = async (): Promise<string> => {
        let last = '';
        for (let i = 0; i < 200; i++) {
          const png = createHash('sha256').update(await box.display.screenshot({ window: w!.id })).digest('hex');
          if (png === last) return png;
          last = png;
          await new Promise((r) => setTimeout(r, 100));
        }
        return last;
      };
      const first = await settled();
      console.log(`  lvgl-demo: window ${Math.round(performance.now() - t0)} ms after start, drawn and still`);
      // LVGL reads the pointer's state every 16 ms: a press and a release closer than that would be no click to it.
      const click = async (x: number, y: number): Promise<void> => {
        await box.display.input([{ type: 'pointer', x: w!.x + x, y: w!.y + y }, { type: 'button', pressed: true }]);
        await new Promise((r) => setTimeout(r, 60));
        await box.display.input([{ type: 'button', pressed: false }]);
      };
      // The second tab ("Analytics", at the top right): its charts instead of the profile.
      await click(600, 37);
      const tab = await settled();
      assert.notEqual(tab, first, 'the tab changed the picture');
      // Back on the first tab, the user name's text area: what is typed shows there.
      await click(466, 37);
      assert.equal(await settled(), first, 'the first tab as it was');
      await click(120, 415);
      const focused = await settled();
      await box.display.input(keysFor('hi'));
      assert.notEqual(await settled(), focused, 'typed into the text area');
      await box.display.close(w!.id);
      assert.equal(await lvgl.exit, 0);
      assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
    } finally {
      await box.shutdown();
    }
  });
});

describe('OpenGL ES without a GPU (Node: no WebGL, no GPU worker)', { skip: hasApp('gles2-demo') && hasApp('sdl3-gl-demo') ? false : 'needs gles2-demo and sdl3-gl-demo in demo/apps (tools/toolchain/build-gles.sh; the program package apps-g7)' }, () => {
  it('eglInitialize fails (EGL_NOT_INITIALIZED, no /dev/gpu), saying why once; SDL3 has no GL renderer and draws with its software one', async () => {
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    try {
      await box.mountImage(await cachedRootfsImage({ label: 'gl-node', appsDir: APPS_DIR, programs: ['busybox', 'gles2-demo', 'sdl3-gl-demo'] }));
      const ls = await program(box, '/bin/busybox', ['ls', '/dev/gpu']);
      assert.notEqual(await ls.exit, 0, 'no /dev/gpu');
      // Surfaceless (a pbuffer): no display needed.
      const pbuffer = await program(box, '/usr/bin/gles2-demo', ['--pbuffer']);
      assert.equal(await pbuffer.exit, 3);
      assert.match(pbuffer.out, /^libEGL: no GPU here \(\/dev\/gpu: No such file or directory\): OpenGL ES needs a browser page with WebGL 2 in workers$/m);
      assert.match(pbuffer.out, /^no-gpu 0x3001$/m);
      await box.display.enable();
      const win = await program(box, '/usr/bin/gles2-demo', []);
      assert.equal(await win.exit, 3);
      assert.match(win.out, /^no-gpu 0x3001$/m);
      const gl = await program(box, '/usr/bin/sdl3-gl-demo', ['--renderer', 'opengles2']);
      assert.equal(await gl.exit, 3);
      assert.match(gl.out, /^no-renderer opengles2/m);
      const sw = await program(box, '/usr/bin/sdl3-gl-demo', ['--frames', '10', '--sprites', '0']);
      assert.equal(await sw.exit, 0);
      assert.match(sw.out, /^renderer software$/m);
      assert.match(sw.out, /^frames 10 /m);
      assert.deepEqual(await box.display.windows(), []);
      assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
    } finally {
      await box.shutdown();
    }
  });
});

describe('WebGPU without a GPU (Node: no WebGPU, no GPU worker)', { skip: hasApp('wgpu-triangle') ? false : 'needs wgpu-triangle in demo/apps (tools/toolchain/build-webgpu.sh; the program package apps-g12e)' }, () => {
  it('requestAdapter\'s callback says unavailable, and why (no /dev/gpu), once; the program exits, nothing hangs', async () => {
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    try {
      await box.mountImage(await cachedRootfsImage({ label: 'wgpu-triangle', appsDir: APPS_DIR, programs: ['busybox', 'wgpu-triangle'] }));
      await box.display.enable();
      const t0 = performance.now();
      const p = await program(box, '/usr/bin/wgpu-triangle', ['--frames', '3']);
      assert.equal(await p.exit, 3);
      assert.ok(performance.now() - t0 < 20000, 'it does not wait for an answer that cannot come');
      // WebGPU's own status (WGPURequestAdapterStatus_Unavailable is 3) and the library's message.
      assert.match(p.out, /^no-adapter 3 no GPU here \(\/dev\/gpu: No such file or directory\): WebGPU needs a browser page with WebGPU in workers$/m);
      assert.equal(p.out.match(/^libwebgpu: no GPU here/gm)?.length, 1, 'said once');
      assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
    } finally {
      await box.shutdown();
    }
  });
});

describe('foot at a fractional scale (wp_fractional_scale_v1, wp_viewporter)', { skip: footReady ? false : 'needs foot.wasm and foot-data.tar.gz in demo/apps, with busybox and bash' }, () => {
  it('draws at 1.5 itself: buffers of the units times 1.5, its viewport the units; the picture is its buffer, one for one', async () => {
    const logs: string[] = [];
    const { box } = bootH5Box({ log: (level, message) => logs.push(`[${level}] ${message}`) });
    try {
      await box.mountImage(await cachedRootfsImage({ label: 'foot', appsDir: APPS_DIR, programs: ['busybox', 'bash', 'foot'] }));
      assert.equal((await box.display.enable({ scale: 1.5 })).scale, 1.5);
      // libwayland's own trace of what foot asks (WAYLAND_DEBUG): its buffers and its viewport's destination.
      const foot = await program(box, '/usr/bin/foot', ['bash', '--norc', '--noprofile'], { HOME: '/root', PS1: '$ ', WAYLAND_DEBUG: '1' });
      await foot.until(/preferred_scale\(180\)/);
      await foot.until(/wp_viewport#\d+\.set_destination\(\d+, \d+\)/);
      const [, dw, dh] = /wp_viewport#\d+\.set_destination\((\d+), (\d+)\)/.exec(foot.out)!.map(Number);
      const [, bw, bh] = /wl_shm_pool#\d+\.create_buffer\(new id wl_buffer#\d+, 0, (\d+), (\d+),/.exec(foot.out)!.map(Number);
      assert.deepEqual([bw, bh], [Math.round(dw * 1.5), Math.round(dh * 1.5)], 'a buffer of the units times 1.5');
      let w: WindowInfo | undefined;
      for (let i = 0; i < 300 && !(w = (await box.display.windows())[0]); i++) await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([w!.width, w!.height], [bw, bh]);
      // Its prompt drawn: ink in the picture's first rows; the picture is as many pixels as its buffer.
      const inked = (img: ReturnType<typeof decodePng>): boolean => img.rgba.subarray(0, img.width * 4 * 30).some((v, j) => j % 4 !== 3 && Math.abs(v - 0x24) > 24);
      let img = decodePng(await box.display.screenshot({ window: w!.id }));
      for (let i = 0; i < 300 && !inked(img); i++) {
        await new Promise((r) => setTimeout(r, 20));
        img = decodePng(await box.display.screenshot({ window: w!.id }));
      }
      assert.deepEqual([img.width, img.height], [bw, bh]);
      assert.ok(inked(img), 'the prompt is drawn');
      await box.display.close(w!.id);
      await foot.exit;
      assert.deepEqual(logs.filter((l) => /\[(warn|error)\]|unimplemented/.test(l)), []);
    } finally {
      await box.shutdown();
    }
  });
});
