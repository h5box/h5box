// The display (docs/display.md) in a box under Node, with a Wayland client in Python (display-cases.ts) in the
// demo's root filesystem: nothing before enable(); the socket and the variables after; windows(), pictures of the
// output and of a window, input, two clients one above the other, a client that breaks the protocol, close(), a
// client killed (its window goes, what it held is let go), frame callbacks at the frame rate, and an output with
// a scale of 2.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, type H5Box, type Kernel } from '../../src/node/index.ts';
import { decodePng, quadrant, WAYLAND_CLIENT_PY } from './display-cases.ts';
import { APPS_DIR, hasApp, rootfsImage } from './helpers.ts';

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

async function client(box: H5Box, args: string[]): Promise<Client> {
  let out = '';
  const proc = box.run('/usr/bin/python3', ['/tmp/wl.py', ...args], {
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
    assert.equal(box.env.WAYLAND_DISPLAY, undefined);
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
      env: { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0' },
    });
    assert.equal(box.env.WAYLAND_DISPLAY, 'wayland-0');
    assert.equal((await box.stat('/run/user/0')).mode, 0o700);
    assert.equal((await box.stat('/run/user/0/wayland-0')).type, 'other');
    assert.deepEqual(await box.display.enable({ width: 1280 }), info);
    await assert.rejects(box.display.enable({ width: 640 }), { code: 'EBUSY' });
    await assert.rejects(box.display.enable({ scale: 1.5 }), { code: 'EINVAL' });
    assert.deepEqual(await box.display.windows(), []);
    Object.assign(base, counts());
  });

  let first: Client;
  it('maps a client\'s window: windows(), a picture of the output and of the window', async () => {
    first = await client(box, ['first', 'org.example.first', '200', '100', 'ffff00']);
    await first.until(/^mapped$/m);
    const [w] = await box.display.windows();
    assert.deepEqual(w, { id: 1, title: 'first', appId: 'org.example.first', x: 0, y: 0, width: 200, height: 100, focused: true, pid: first.pid });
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
  it('puts a second window above the first; a click gives the first the keyboard, not the top', async () => {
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
    assert.deepEqual((await box.display.windows()).map((w) => [w.title, w.focused]), [['first', true], ['second', false]]);
    full = decodePng(await box.display.screenshot());
    showsWindow(full, b.x, b.y, 160, 120, '00ffff');
  });

  it('drops a client that breaks the protocol, after wl_display.error; the others go on', async () => {
    const bad = await client(box, ['bad', 'org.example.bad', '50', '50', 'ffffff', '--bad']);
    assert.equal(await bad.exit, 1);
    assert.match(bad.out, /error 1 0 invalid object 9999\n/);
    // Its window took the keyboard as it was mapped; gone, the keyboard goes to the window on top.
    assert.deepEqual((await box.display.windows()).map((w) => [w.title, w.focused]), [['first', false], ['second', true]]);
    await box.display.input([{ type: 'key', key: 'KeyB', pressed: true }]);
    await second.until(/key 48 1\n/);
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
