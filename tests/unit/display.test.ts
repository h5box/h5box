// The display (src/display) with a host of the test's own: the wire format, the objects of a client, what a bad
// client gets (it alone is dropped, with wl_display.error first, and what it held is let go), composition and PNG.
// The kernel's side and a real client are in tests/integration/display.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Display, type DisplayOptions } from '../../src/display/display.ts';
import type { ClientConnection, DisplayHost, FileHandle } from '../../src/display/host.ts';
import { KEYMAP_CODES, keymapText, MOD, Modifiers } from '../../src/display/keymap.ts';
import { KEY_CODES } from '../../src/display/keys.ts';
import { encodePng } from '../../src/display/png.ts';
import { decodeArgs, encodeMessage, INTERFACES, MAX_MESSAGE, ProtocolError, type Value } from '../../src/display/wire.ts';
import { decodePng } from '../integration/display-cases.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

class FakeConn implements ClientConnection {
  readonly pid: number;
  closed = false;
  /** What the display sent, in order. */
  readonly sent: { data: Uint8Array; files: FileHandle[] }[] = [];
  private inbox: { data: Uint8Array; files: FileHandle[] }[] = [];
  private waiting: ((m: { data: Uint8Array; files: FileHandle[] }) => void) | null = null;

  constructor(pid: number) {
    this.pid = pid;
  }

  push(data: Uint8Array, files: FileHandle[] = []): void {
    const m = { data, files };
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = null;
      w(m);
    } else this.inbox.push(m);
  }

  receive(): Promise<{ data: Uint8Array; files: FileHandle[] }> {
    if (this.closed) return Promise.resolve({ data: new Uint8Array(0), files: [] });
    const m = this.inbox.shift();
    return m ? Promise.resolve(m) : new Promise((r) => (this.waiting = r));
  }

  async send(data: Uint8Array, files: FileHandle[]): Promise<void> {
    if (this.closed) throw new Error('closed');
    this.sent.push({ data: data.slice(), files: [...files] });
  }

  close(): void {
    this.closed = true;
    this.waiting?.({ data: new Uint8Array(0), files: [] });
    this.waiting = null;
  }
}

class FakeHost implements DisplayHost {
  readonly files = new Map<FileHandle, Uint8Array>();
  path = '';
  private next = 1;
  private conns: FakeConn[] = [];
  private accepting: ((c: FakeConn) => void) | null = null;

  listen(path: string): void {
    this.path = path;
  }
  accept(): Promise<ClientConnection> {
    const c = this.conns.shift();
    return c ? Promise.resolve(c) : new Promise((r) => (this.accepting = r));
  }
  connect(pid: number): FakeConn {
    const c = new FakeConn(pid);
    if (this.accepting) {
      const a = this.accepting;
      this.accepting = null;
      a(c);
    } else this.conns.push(c);
    return c;
  }
  file(bytes: Uint8Array): FileHandle {
    const h = this.next++;
    this.files.set(h, bytes);
    return h;
  }
  read(h: FileHandle, offset: number, length: number): Uint8Array | null {
    const f = this.files.get(h);
    return f && offset + length <= f.byteLength ? f.subarray(offset, offset + length) : null;
  }
  createFile(data: Uint8Array): FileHandle {
    return this.file(data.slice());
  }
  release(h: FileHandle): void {
    assert.ok(this.files.delete(h), `file ${h} released twice`);
  }
}

interface Event {
  id: number;
  iface: string;
  name: string;
  args: Value[];
}

/** A client of the test's, speaking through a FakeConn: it names its objects by interface. */
class TestClient {
  readonly conn: FakeConn;
  private next = 2;
  readonly kinds = new Map<number, string>([[1, 'wl_display']]);
  private read = 0;
  globals = new Map<string, number>();

  constructor(conn: FakeConn) {
    this.conn = conn;
  }

  id(iface: string): number {
    const id = this.next++;
    this.kinds.set(id, iface);
    return id;
  }

  /** Request `name` of object `id`; new ids among `args` are given as numbers. */
  request(id: number, name: string, args: unknown[] = [], files: FileHandle[] = []): void {
    const iface = INTERFACES.get(this.kinds.get(id) ?? 'wl_display')!;
    const opcode = iface.requests.findIndex((m) => m.name === name);
    this.conn.push(encodeMessage(id, opcode, iface.requests[opcode], args, []), files);
  }

  raw(bytes: Uint8Array, files: FileHandle[] = []): void {
    this.conn.push(bytes, files);
  }

  /** The events sent since the last call. */
  events(): Event[] {
    const out: Event[] = [];
    for (; this.read < this.conn.sent.length; this.read++) {
      const { data, files } = this.conn.sent[this.read];
      const view = new DataView(data.buffer);
      const fds = [...files];
      for (let p = 0; p < data.byteLength; ) {
        const id = view.getUint32(p, true);
        const word = view.getUint32(p + 4, true);
        const size = word >>> 16;
        const iface = INTERFACES.get(this.kinds.get(id)!)!;
        const message = iface.events[word & 0xffff];
        out.push({ id, iface: iface.name, name: message.name, args: decodeArgs(id, message, new DataView(data.buffer, p + 8, size - 8), fds) });
        p += size;
      }
    }
    return out;
  }

  async setup(): Promise<{ compositor: number; shm: number; wm: number; seat: number; output: number; registry: number }> {
    const registry = this.id('wl_registry');
    this.request(1, 'get_registry', [registry]);
    await tick();
    for (const e of this.events()) if (e.name === 'global') this.globals.set(e.args[1] as string, e.args[0] as number);
    const bind = (iface: string, version: number): number => {
      const id = this.id(iface);
      this.request(registry, 'bind', [this.globals.get(iface), iface, version, id]);
      return id;
    };
    const ids = { compositor: bind('wl_compositor', 4), shm: bind('wl_shm', 1), wm: bind('xdg_wm_base', 1), seat: bind('wl_seat', 5), output: bind('wl_output', 3), registry };
    await tick();
    return ids;
  }

  /** A toplevel showing `pixels` (BGRA rows) of `w` × `h`, mapped. */
  async window(host: FakeHost, ids: Awaited<ReturnType<TestClient['setup']>>, w: number, h: number, pixels: Uint8Array, opts: { format?: number; scale?: number } = {}): Promise<{ surface: number; xdg: number; top: number; buffer: number; pool: number; file: FileHandle }> {
    const surface = this.id('wl_surface');
    const xdg = this.id('xdg_surface');
    const top = this.id('xdg_toplevel');
    this.request(ids.compositor, 'create_surface', [surface]);
    this.request(ids.wm, 'get_xdg_surface', [xdg, surface]);
    this.request(xdg, 'get_toplevel', [top]);
    this.request(top, 'set_title', ['t']);
    this.request(surface, 'commit');
    await tick();
    const serial = this.events().find((e) => e.name === 'configure' && e.iface === 'xdg_surface')!.args[0];
    this.request(xdg, 'ack_configure', [serial]);
    const file = host.file(pixels);
    const pool = this.id('wl_shm_pool');
    const buffer = this.id('wl_buffer');
    this.request(ids.shm, 'create_pool', [pool, file, pixels.byteLength], [file]);
    this.request(pool, 'create_buffer', [buffer, 0, w, h, w * 4, opts.format ?? 0]);
    if (opts.scale) this.request(surface, 'set_buffer_scale', [opts.scale]);
    this.request(surface, 'attach', [buffer, 0, 0]);
    this.request(surface, 'commit');
    await tick();
    return { surface, xdg, top, buffer, pool, file };
  }
}

function start(options: DisplayOptions = {}): { host: FakeHost; display: Display; logs: string[] } {
  const host = new FakeHost();
  const logs: string[] = [];
  const display = new Display(host, options, (m) => logs.push(m));
  display.start();
  return { host, display, logs };
}

async function connect(host: FakeHost, pid = 7): Promise<TestClient> {
  const c = new TestClient(host.connect(pid));
  await tick();
  return c;
}

const pixel = (img: { width: number; rgba: Uint8Array }, x: number, y: number): number[] => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4)];

/** `w` × `h` BGRA pixels of one colour. */
function solid(w: number, h: number, bgra: number[]): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < out.length; i += 4) out.set(bgra, i);
  return out;
}

describe('display: wire format', () => {
  it('encodes and decodes every argument type', () => {
    const message = { name: 'm', since: 1, args: (['i', 'u', 'f', 's', 's', 'o', 'n', 'a', 'h'] as const).map((type, i) => ({ type, nullable: i === 4, iface: null })) };
    const files: FileHandle[] = [];
    const bytes = encodeMessage(5, 3, message, [-7, 0xfffffffe, -1.5, 'héllo', null, 9, 10, Uint8Array.of(1, 2, 3), 77], files);
    assert.deepEqual(files, [77]);
    const view = new DataView(bytes.buffer);
    assert.equal(view.getUint32(0, true), 5);
    assert.equal(view.getUint32(4, true), (bytes.byteLength << 16) | 3);
    assert.equal(bytes.byteLength % 4, 0);
    const args = decodeArgs(5, message, new DataView(bytes.buffer, 8), [...files]);
    assert.deepEqual(args, [-7, 0xfffffffe, -1.5, 'héllo', null, 9, 10, Uint8Array.of(1, 2, 3), 77]);
  });

  it('refuses bodies that do not fit: short, long, unterminated or null strings, missing descriptors', () => {
    const msg = (...types: ('u' | 's' | 'h')[]) => ({ name: 'm', since: 1, args: types.map((type) => ({ type, nullable: false, iface: null })) });
    const fails = (m: ReturnType<typeof msg>, body: number[], files: FileHandle[] = []): void =>
      assert.throws(() => decodeArgs(9, m, new DataView(new Uint8Array(body).buffer), files), (e: unknown) => e instanceof ProtocolError && e.object === 9 && e.code === 1);
    fails(msg('u'), [1, 0]);
    fails(msg('u'), [1, 0, 0, 0, 2, 0, 0, 0]);
    fails(msg('s'), [2, 0, 0, 0, 0x61, 0x62, 0, 0]);
    fails(msg('s'), [0, 0, 0, 0]);
    fails(msg('s'), [200, 0, 0, 0, 0x61, 0, 0, 0]);
    fails(msg('h'), []);
  });

  it('has the opcodes of the protocol descriptions', () => {
    const op = (iface: string, name: string, kind: 'requests' | 'events' = 'requests'): number => INTERFACES.get(iface)![kind].findIndex((m) => m.name === name);
    assert.equal(op('wl_surface', 'commit'), 6);
    assert.equal(op('wl_surface', 'damage_buffer'), 9);
    assert.equal(INTERFACES.get('wl_surface')!.requests[9].since, 4);
    assert.equal(op('xdg_toplevel', 'set_app_id'), 3);
    assert.equal(op('xdg_toplevel', 'set_minimized'), 13);
    assert.equal(op('wl_pointer', 'axis_discrete', 'events'), 8);
    assert.equal(op('wl_keyboard', 'modifiers', 'events'), 4);
    assert.equal(op('wl_output', 'scale', 'events'), 3);
    assert.equal(op('xdg_wm_base', 'pong'), 3);
  });
});

describe('display: clients', () => {
  it('announces its globals, binds them, maps a window and shows it', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    assert.equal(host.path, '/run/user/0/wayland-0');
    const c = await connect(host);
    const ids = await c.setup();
    assert.deepEqual([...c.globals.keys()], ['wl_compositor', 'wl_shm', 'wl_seat', 'wl_output', 'xdg_wm_base']);
    const bound = c.events().map((e) => `${e.iface}.${e.name}`);
    assert.deepEqual(bound, ['wl_shm.format', 'wl_shm.format', 'wl_seat.capabilities', 'wl_seat.name', 'wl_output.geometry', 'wl_output.mode', 'wl_output.scale', 'wl_output.done']);
    const w = await c.window(host, ids, 10, 6, solid(10, 6, [0, 0, 255, 255]));
    const names = c.events().map((e) => `${e.iface}.${e.name}`);
    assert.ok(names.includes('wl_surface.enter') && names.includes('xdg_toplevel.configure'), names.join());
    assert.deepEqual(display.windowList(), [{ id: 1, title: 't', appId: '', x: 0, y: 0, width: 10, height: 6, focused: true, pid: 7 }]);
    const img = decodePng(await display.screenshot());
    assert.equal(img.width, 64);
    assert.deepEqual(pixel(img, 9, 5), [255, 0, 0, 255]);
    assert.deepEqual(pixel(img, 10, 5), [0x20, 0x20, 0x20, 255]);
    // A new buffer is shown; the old one is released.
    const second = c.id('wl_buffer');
    c.request(w.pool, 'create_buffer', [second, 0, 10, 6, 40, 1]);
    c.request(w.surface, 'attach', [second, 0, 0]);
    c.request(w.surface, 'commit');
    await tick();
    assert.ok(c.events().some((e) => e.id === w.buffer && e.name === 'release'));
  });

  it('drops a client that sends what it may not, after wl_display.error; the others go on', async () => {
    const cases: [string, (c: TestClient, ids: Awaited<ReturnType<TestClient['setup']>>) => void, number][] = [
      ['an object it has not', (c) => c.request(9999 as number, 'sync', [c.id('wl_callback')]), 0],
      ['an opcode the interface has not', (c) => c.raw(Uint8Array.of(1, 0, 0, 0, 9, 0, 8, 0)), 1],
      ['a size under the header', (c) => c.raw(Uint8Array.of(1, 0, 0, 0, 0, 0, 4, 0)), 1],
      ['a size past the limit', (c) => c.raw(new Uint8Array(new Uint32Array([1, ((MAX_MESSAGE + 4) << 16) | 0]).buffer)), 1],
      ['an id in use', (c, ids) => c.request(ids.compositor, 'create_region', [ids.shm]), 0],
      ['an id of the server\'s', (c, ids) => c.request(ids.compositor, 'create_region', [0xff000001]), 0],
      ['an object of another interface', (c, ids) => c.request(ids.compositor, 'create_surface', [c.id('wl_surface')]) as void, -1],
      ['a global it has not', (c, ids) => c.request(ids.registry, 'bind', [99, 'wl_shm', 1, c.id('wl_shm')]), 0],
      ['a newer version than offered', (c, ids) => c.request(ids.registry, 'bind', [2, 'wl_shm', 2, c.id('wl_shm')]), 0],
      ['a pool of no size', (c, ids) => c.request(ids.shm, 'create_pool', [c.id('wl_shm_pool'), 1000, 0], [1000]), 1],
      ['touch, which the seat has not', (c, ids) => c.request(ids.seat, 'get_touch', [c.id('wl_touch')]), 0],
      ['popups', (c, ids) => c.request(ids.wm, 'create_positioner', [c.id('xdg_positioner')]), 3],
    ];
    const { host, display } = start({ width: 32, height: 32 });
    const good = await connect(host, 1);
    const goodIds = await good.setup();
    await good.window(host, goodIds, 8, 8, solid(8, 8, [0, 255, 0, 255]));
    for (const [what, act, code] of cases) {
      const c = await connect(host, 2);
      const ids = await c.setup();
      c.events();
      if (code === -1) {
        // wl_surface where a wl_buffer goes.
        const s = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.kinds.set(s, 'wl_buffer');
        const other = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [other]);
        c.raw(encodeMessage(other, 1, INTERFACES.get('wl_surface')!.requests[1], [s, 0, 0], []));
      } else act(c, ids);
      if (what === 'a pool of no size') host.files.set(1000, new Uint8Array(4));
      await tick();
      await tick();
      const errors = c.events().filter((e) => e.name === 'error');
      assert.equal(errors.length, 1, what);
      if (code >= 0) assert.equal(errors[0].args[1], code, `${what}: ${errors[0].args[2]}`);
      assert.ok(c.conn.closed, what);
    }
    assert.ok(!host.files.has(1000), 'the pool\'s file was let go');
    assert.equal(display.windowList().length, 1);
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 4, 4), [0, 255, 0, 255]);
    assert.ok(!good.conn.closed);
  });

  it('survives random bytes: each client is served or dropped, nothing else', async () => {
    const { host, display } = start({ width: 16, height: 16 });
    let seed = 12345;
    const rand = (n: number): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    let dropped = 0;
    for (let round = 0; round < 300; round++) {
      const c = await connect(host, round);
      if (round % 2) await c.setup();
      const parts: number[] = [];
      for (let m = 0; m < 1 + rand(6); m++) {
        const size = 8 + 4 * rand(16);
        parts.push(rand(12), 0, 0, 0, rand(12), 0, size & 0xff, size >> 8);
        for (let i = 8; i < size; i++) parts.push(rand(4) === 0 ? rand(256) : rand(3));
      }
      c.raw(Uint8Array.from(parts));
      await tick();
      await tick();
      if (c.conn.closed) {
        dropped++;
        assert.equal(c.events().filter((e) => e.name === 'error').length, 1);
      }
      c.conn.close();
      await tick();
    }
    assert.ok(dropped > 100, `${dropped} dropped`);
    assert.deepEqual(display.windowList(), []);
    assert.deepEqual([...host.files.keys()].length, 1, 'only the keymap file is held');
  });

  it('limits a client\'s objects and the descriptors it sends ahead', async () => {
    const { host } = start({ width: 16, height: 16 });
    const c = await connect(host);
    const ids = await c.setup();
    const body: Uint8Array[] = [];
    for (let i = 0; i < 16400; i++) {
      const id = c.id('wl_region');
      body.push(encodeMessage(ids.compositor, 1, INTERFACES.get('wl_compositor')!.requests[1], [id], []));
    }
    for (const b of body) c.raw(b);
    for (let i = 0; i < 20 && !c.conn.closed; i++) await tick();
    const err = c.events().find((e) => e.name === 'error')!;
    assert.equal(err.args[1], 2);
    const d = await connect(host);
    const files = Array.from({ length: 70 }, () => host.file(new Uint8Array(4)));
    d.request(1, 'sync', [d.id('wl_callback')], files);
    await tick();
    await tick();
    assert.ok(d.conn.closed);
    for (const f of files) assert.ok(!host.files.has(f), 'every descriptor sent was let go');
  });

  it('refuses a buffer outside its pool, and one attached before the first configure', async () => {
    const { host } = start({ width: 16, height: 16 });
    const c = await connect(host);
    const ids = await c.setup();
    const pool = c.id('wl_shm_pool');
    const f = host.file(new Uint8Array(400));
    c.request(ids.shm, 'create_pool', [pool, f, 400], [f]);
    c.request(pool, 'create_buffer', [c.id('wl_buffer'), 0, 10, 11, 40, 0]);
    await tick();
    assert.equal(c.events().find((e) => e.name === 'error')!.args[1], 1);
    assert.ok(!host.files.has(f));

    const d = await connect(host);
    const dIds = await d.setup();
    const s = d.id('wl_surface');
    const x = d.id('xdg_surface');
    d.request(dIds.compositor, 'create_surface', [s]);
    d.request(dIds.wm, 'get_xdg_surface', [x, s]);
    d.request(x, 'get_toplevel', [d.id('xdg_toplevel')]);
    const p = d.id('wl_shm_pool');
    const b = d.id('wl_buffer');
    const g = host.file(new Uint8Array(400));
    d.request(dIds.shm, 'create_pool', [p, g, 400], [g]);
    d.request(p, 'create_buffer', [b, 0, 10, 10, 40, 0]);
    d.request(s, 'attach', [b, 0, 0]);
    d.request(s, 'commit');
    await tick();
    const err = d.events().find((e) => e.name === 'error')!;
    assert.deepEqual(err.args.slice(0, 2), [x, 3]);
  });

  it('gives a surface the same role again once its xdg_surface is gone; a cursor surface cannot become a window', async () => {
    const { host } = start({ width: 16, height: 16 });
    const c = await connect(host);
    const ids = await c.setup();
    const s = c.id('wl_surface');
    c.request(ids.compositor, 'create_surface', [s]);
    const x = c.id('xdg_surface');
    c.request(ids.wm, 'get_xdg_surface', [x, s]);
    c.request(x, 'destroy');
    c.request(ids.wm, 'get_xdg_surface', [c.id('xdg_surface'), s]);
    await tick();
    assert.ok(!c.conn.closed);
    const pointer = c.id('wl_pointer');
    const cursor = c.id('wl_surface');
    c.request(ids.seat, 'get_pointer', [pointer]);
    c.request(ids.compositor, 'create_surface', [cursor]);
    c.request(pointer, 'set_cursor', [0, cursor, 0, 0]);
    c.request(ids.wm, 'get_xdg_surface', [c.id('xdg_surface'), cursor]);
    await tick();
    assert.deepEqual(c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [ids.wm, 0]);
  });

  it('drops a client whose buffer it cannot read when drawing', async () => {
    const { host, display } = start({ width: 16, height: 16 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 4, 4, solid(4, 4, [1, 2, 3, 255]));
    host.files.set(w.file, new Uint8Array(8));
    const img = decodePng(await display.screenshot());
    assert.deepEqual(pixel(img, 1, 1), [0x20, 0x20, 0x20, 255]);
    assert.ok(c.conn.closed);
    assert.deepEqual(display.windowList(), []);
  });
});

describe('display: drawing and input', () => {
  it('blends premultiplied alpha, scales, and crops a window to its geometry', async () => {
    const { host, display } = start({ width: 40, height: 40, scale: 2 });
    const c = await connect(host);
    const ids = await c.setup();
    // 8 × 8 buffer pixels at buffer scale 1 on a scale-2 output: 16 × 16 output pixels. Half-transparent blue.
    const w = await c.window(host, ids, 8, 8, solid(8, 8, [128, 0, 0, 128]));
    const full = decodePng(await display.screenshot());
    assert.deepEqual(pixel(full, 15, 15), [0x10, 0x10, 0x10 + 128, 255]);
    assert.deepEqual(pixel(full, 16, 16), [0x20, 0x20, 0x20, 255]);
    assert.deepEqual(display.windowList()[0], { id: 1, title: 't', appId: '', x: 0, y: 0, width: 16, height: 16, focused: true, pid: 7 });
    c.request(w.xdg, 'set_window_geometry', [2, 2, 4, 4]);
    c.request(w.surface, 'commit');
    await tick();
    const one = decodePng(await display.screenshot({ window: 1 }));
    assert.deepEqual([one.width, one.height], [8, 8]);
    assert.deepEqual(pixel(one, 0, 0), [0, 0, 255, 128]);
    await assert.rejects(display.screenshot({ window: 5 }), { errno: 2 });
  });

  it('sends input to the surface under the pointer and to the focused window, in output pixels', async () => {
    const { host, display } = start({ width: 100, height: 100, scale: 2 });
    const a = await connect(host, 1);
    const aIds = await a.setup();
    const aPointer = a.id('wl_pointer');
    const aKeyboard = a.id('wl_keyboard');
    a.request(aIds.seat, 'get_pointer', [aPointer]);
    a.request(aIds.seat, 'get_keyboard', [aKeyboard]);
    await a.window(host, aIds, 20, 20, solid(20, 20, [0, 0, 255, 255]));
    const b = await connect(host, 2);
    const bIds = await b.setup();
    const bPointer = b.id('wl_pointer');
    b.request(bIds.seat, 'get_pointer', [bPointer]);
    await b.window(host, bIds, 20, 20, solid(20, 20, [0, 255, 0, 255]));
    // Cascaded: a at (0, 0), b at 32 units (64 pixels) on, on top and focused.
    assert.deepEqual(display.windowList().map((w) => [w.x, w.y, w.focused]), [[0, 0, false], [64, 64, true]]);
    a.events();
    b.events();
    display.input([{ type: 'pointer', x: 10, y: 6 }, { type: 'pointer', x: 12, y: 8 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }, { type: 'key', key: 'KeyA', pressed: true }, { type: 'scroll', dy: 2 }]);
    await tick();
    const seen = a.events().map((e) => `${e.name}(${e.args.filter((v) => typeof v !== 'object').join(',')})`);
    const want = ['enter', 'motion', 'button', 'key', 'axis_discrete', 'axis'];
    const got = seen.filter((s) => want.some((w) => s.startsWith(`${w}(`)));
    // The pointer was on a since it was mapped (at 0, 0); the click gives a the keyboard (enter) between press and release.
    assert.match(got.join(' '), /^motion\(\d+,5,3\) motion\(\d+,6,4\) button\(\d+,\d+,272,1\) enter\(\d+,\d+\) button\(\d+,\d+,272,0\) key\(\d+,\d+,30,1\) axis_discrete\(0,2\) axis\(\d+,0,20\)$/);
    assert.deepEqual(display.windowList().map((w) => w.focused), [true, false]);
    assert.ok(seen.some((s) => s.startsWith('configure(0,0')), 'a is configured again, activated');
    // Onto b: a hears the pointer leave, b that it entered at (3, 3) units of its own.
    display.input([{ type: 'pointer', x: 70, y: 70 }]);
    await tick();
    assert.ok(a.events().some((e) => e.id === aPointer && e.name === 'leave'));
    assert.deepEqual(b.events().filter((e) => e.id === bPointer && e.name === 'enter').map((e) => e.args.slice(2)), [[3, 3]]);
    assert.throws(() => display.input([{ type: 'key', key: 'NoSuchKey', pressed: true }]), { errno: 22 });
    assert.throws(() => display.input([{ type: 'wiggle' } as never]), { errno: 22 });
  });

  it('fires frame callbacks at the frame rate, and answers wl_display.sync at once', async () => {
    const { host } = start({ width: 16, height: 16, frameRate: 20 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 4, 4, solid(4, 4, [0, 0, 0, 255]));
    c.events();
    const times: number[] = [];
    for (let i = 0; i < 4; i++) {
      const cb = c.id('wl_callback');
      c.request(w.surface, 'frame', [cb]);
      c.request(w.surface, 'commit');
      const t0 = performance.now();
      while (!c.events().some((e) => e.id === cb && e.name === 'done')) await new Promise((r) => setTimeout(r, 2));
      times.push(performance.now() - t0);
    }
    // After the first, each waits for the next tick of 50 ms.
    for (const t of times.slice(1)) assert.ok(t > 40, times.join());
    const cb = c.id('wl_callback');
    c.request(1, 'sync', [cb]);
    await tick();
    assert.deepEqual(c.events().map((e) => e.name), ['done', 'delete_id']);
  });
});

describe('display: keyboard', () => {
  it('has a US keymap with every key input() knows, at XKB\'s key codes', () => {
    const text = keymapText();
    assert.match(text, /^xkb_keymap \{\nxkb_keycodes "evdev" \{/);
    assert.match(text, /name\[Group1\] = "English \(US\)";/);
    for (const [name, code] of Object.entries(KEY_CODES)) assert.ok(KEYMAP_CODES.has(code), `${name} (${code}) is in the keymap`);
    // Each key has its code (Linux's + 8) and its symbols, under one name.
    const codes = new Map([...text.matchAll(/^<(\w+)> = (\d+);$/gm)].map((m) => [m[1], Number(m[2])]));
    const syms = new Map([...text.matchAll(/^key <(\w+)> \{ \[ ([^\]]+) \] \};$/gm)].map((m) => [m[1], m[2].split(', ')]));
    assert.equal(codes.size, KEYMAP_CODES.size);
    assert.deepEqual([...codes.keys()], [...syms.keys()]);
    assert.equal(codes.get('AC01'), KEY_CODES.KeyA + 8);
    assert.deepEqual(syms.get('AC01'), ['a', 'A']);
    assert.deepEqual(syms.get('AE01'), ['1', 'exclam']);
    assert.deepEqual(syms.get('KP1'), ['KP_End', 'KP_1']);
    assert.match(text, /^modifier_map Mod1 \{ Alt_L, Alt_R \};$/m);
    assert.match(text, /^modifier_map Mod4 \{ Super_L, Super_R \};$/m);
    assert.equal(text.split('{').length, text.split('}').length);
  });

  it('tracks modifiers as the keymap\'s actions do: held while down, Caps Lock and Num Lock locked until pressed again', () => {
    const m = new Modifiers();
    const step = (code: number, down: boolean): [boolean, number, number] => [m.key(code, down), m.depressed, m.locked];
    assert.deepEqual(step(KEY_CODES.KeyA, true), [false, 0, 0]);
    assert.deepEqual(step(KEY_CODES.ShiftLeft, true), [true, MOD.shift, 0]);
    assert.deepEqual(step(KEY_CODES.ShiftRight, true), [false, MOD.shift, 0]);
    assert.deepEqual(step(KEY_CODES.ShiftLeft, false), [false, MOD.shift, 0]);
    assert.deepEqual(step(KEY_CODES.ShiftRight, false), [true, 0, 0]);
    // As libxkbcommon's LockMods: press locks, the release of the next press unlocks.
    assert.deepEqual(step(KEY_CODES.CapsLock, true), [true, MOD.lock, MOD.lock]);
    assert.deepEqual(step(KEY_CODES.CapsLock, false), [true, 0, MOD.lock]);
    assert.deepEqual(step(KEY_CODES.CapsLock, true), [true, MOD.lock, MOD.lock]);
    assert.deepEqual(step(KEY_CODES.CapsLock, false), [true, 0, 0]);
    assert.deepEqual(step(KEY_CODES.NumLock, true), [true, MOD.mod2, MOD.mod2]);
    assert.deepEqual(step(KEY_CODES.NumLock, false), [true, 0, MOD.mod2]);
    for (const [key, mod] of [['ControlRight', MOD.control], ['AltLeft', MOD.mod1], ['AltRight', MOD.mod1], ['MetaLeft', MOD.mod4]] as const) {
      assert.deepEqual(step(KEY_CODES[key], true), [true, mod, MOD.mod2], key);
      assert.deepEqual(step(KEY_CODES[key], false), [true, 0, MOD.mod2], key);
    }
  });

  it('sends the keymap and repeat_info, then keys with the modifiers they change; unpaired presses and releases do nothing', async () => {
    const { host, display } = start({ width: 32, height: 32 });
    const c = await connect(host);
    const ids = await c.setup();
    const keyboard = c.id('wl_keyboard');
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    await tick();
    const [keymap, repeat] = c.events().filter((e) => e.id === keyboard);
    assert.deepEqual([keymap.name, keymap.args[0], repeat.name, ...repeat.args], ['keymap', 1, 'repeat_info', 25, 600]);
    const file = host.files.get(keymap.args[1] as number)!;
    assert.equal(keymap.args[2], file.byteLength);
    assert.equal(new TextDecoder().decode(file), `${keymapText()}\0`);
    // What the keyboard is sent: key(code,state) and modifiers(depressed,latched,locked,group), serials and times left out.
    const shown = { key: (a: Value[]) => a.slice(2), modifiers: (a: Value[]) => a.slice(1) } as Record<string, (a: Value[]) => Value[]>;
    const sent = (): string[] => c.events().filter((e) => e.id === keyboard).map((e) => `${e.name}(${(shown[e.name]?.(e.args) ?? []).join(',')})`);
    const key = (name: string, pressed: boolean) => ({ type: 'key' as const, key: name, pressed });
    // Held before the window is mapped: the enter carries it, and the modifiers it makes.
    display.input([key('ShiftLeft', true)]);
    await c.window(host, ids, 4, 4, solid(4, 4, [0, 0, 0, 255]));
    assert.deepEqual(sent(), ['enter()', 'modifiers(1,0,0,0)']);
    display.input([key('KeyA', true), key('KeyA', false), key('ShiftLeft', false), key('ShiftLeft', false), key('KeyA', false)]);
    display.input([key('CapsLock', true), key('CapsLock', true), key('CapsLock', false), key('KeyA', true), key('KeyA', false)]);
    display.input([key('ControlLeft', true), key('AltRight', true), key('ControlLeft', false), key('AltRight', false)]);
    await tick();
    assert.deepEqual(sent(), [
      'key(30,1)', 'key(30,0)', 'key(42,0)', 'modifiers(0,0,0,0)',
      'key(58,1)', 'modifiers(2,0,2,0)', 'key(58,0)', 'modifiers(0,0,2,0)', 'key(30,1)', 'key(30,0)',
      'key(29,1)', 'modifiers(4,0,2,0)', 'key(100,1)', 'modifiers(12,0,2,0)', 'key(29,0)', 'modifiers(8,0,2,0)', 'key(100,0)', 'modifiers(0,0,2,0)',
    ]);
  });

  it('sends no repeat_info to a keyboard of version 3', async () => {
    const { host } = start({ width: 16, height: 16 });
    const c = await connect(host);
    const registry = c.id('wl_registry');
    c.request(1, 'get_registry', [registry]);
    await tick();
    const seat = c.id('wl_seat');
    c.request(registry, 'bind', [3, 'wl_seat', 3, seat]);
    const keyboard = c.id('wl_keyboard');
    c.request(seat, 'get_keyboard', [keyboard]);
    await tick();
    assert.deepEqual(c.events().filter((e) => e.id === keyboard).map((e) => e.name), ['keymap']);
  });
});

describe('display: PNG', () => {
  it('writes chunks with their CRCs, and pixels that inflate back', async () => {
    const rgba = Uint8Array.from({ length: 3 * 2 * 4 }, (_, i) => i * 7);
    const png = await encodePng(3, 2, rgba);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // IHDR's CRC (zlib.crc32 is the reference).
    const { crc32 } = await import('node:zlib');
    const view = new DataView(png.buffer);
    assert.equal(view.getUint32(8 + 8 + 13), crc32(png.subarray(12, 12 + 4 + 13)));
    assert.deepEqual(decodePng(png).rgba, rgba);
  });
});
