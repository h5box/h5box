// The display (src/display) with a host of the test's own: the wire format, the objects of a client, what a bad
// client gets (it alone is dropped, with wl_display.error first, and what it held is let go), composition and PNG.
// The kernel's side and a real client are in tests/integration/display.test.ts.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client, MAX_OBJECTS } from '../../src/display/client.ts';
import { Display, type DisplayOptions, type WebAsk } from '../../src/display/display.ts';
import { dropData } from '../../src/display/dnd.ts';
import type { ClientConnection, DisplayHost, FileHandle, GpuLink, Listener } from '../../src/display/host.ts';
import { KEYMAP_CODES, keymapText, MOD, Modifiers } from '../../src/display/keymap.ts';
import { KEY_CODES } from '../../src/display/keys.ts';
import { convert } from '../../src/display/pixels.ts';
import { encodePng } from '../../src/display/png.ts';
import { ADJUST, newRules, place, type Rules } from '../../src/display/positioner.ts';
import { GLOBALS } from '../../src/display/protocol.ts';
import type { FromPage, FromPainter, ScreenCursor, ScreenFrame, ToPage, ToPainter } from '../../src/display/screen.ts';
import { utf8Length, utf8Pieces } from '../../src/display/textinput.ts';
import { decodeArgs, encodeMessage, INTERFACES, MAX_MESSAGE, ProtocolError, type Value } from '../../src/display/wire.ts';
import { decodePng } from '../integration/display-cases.ts';
import { Peer, until as untilGot } from './dbus-peer.ts';
import type { FileAskEvent } from '../../src/display/portal.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

class FakeConn implements ClientConnection {
  readonly pid: number;
  closed = false;
  /** What the display sent, in order. */
  readonly sent: { data: Uint8Array; files: FileHandle[] }[] = [];
  private inbox: { data: Uint8Array; files: FileHandle[] }[] = [];
  private waiting: ((m: { data: Uint8Array; files: FileHandle[] }) => void) | null = null;
  private readonly host: FakeHost;

  constructor(pid: number, host: FakeHost) {
    this.pid = pid;
    this.host = host;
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
    // An end of a pipe the client is sent is a descriptor of its own, as the kernel's would be.
    this.sent.push({ data: data.slice(), files: files.map((f) => (this.host.pipes.has(f) ? this.host.dup(f) : f)) });
  }

  close(): void {
    this.closed = true;
    this.waiting?.({ data: new Uint8Array(0), files: [] });
    this.waiting = null;
    // As the process exits: the ends of pipes it was sent and still has are closed.
    for (const { files } of this.sent) for (const f of files) if (this.host.pipes.has(f)) this.host.release(f);
  }
}

class FakeHost implements DisplayHost {
  readonly files = new Map<FileHandle, Uint8Array>();
  path = '';
  private next = 1;
  private conns: FakeConn[] = [];
  private accepting: ((c: FakeConn) => void) | null = null;

  listen(path: string): Listener {
    // The session bus's socket: its clients come from busConnect().
    if (path.endsWith('/bus')) {
      this.busPath = path;
      return { accept: () => new Promise((r) => (this.busAccepting = r)) };
    }
    this.path = path;
    return { accept: () => this.accept() };
  }
  accept(): Promise<ClientConnection> {
    const c = this.conns.shift();
    return c ? Promise.resolve(c) : new Promise((r) => (this.accepting = r));
  }
  busPath = '';
  /** The session bus's module (DisplayHost.loadBus), and how many times it was asked for. */
  busLoads = 0;
  loadBus(): Promise<typeof import('../../src/display/portal.ts')> {
    this.busLoads++;
    return import('../../src/display/portal.ts');
  }
  appsLoads = 0;
  loadPng(): Promise<typeof import('../../src/display/png.ts')> {
    return import('../../src/display/png.ts');
  }
  loadApps(): Promise<typeof import('../../src/display/apps.ts')> {
    this.appsLoads++;
    return import('../../src/display/apps.ts');
  }
  private busAccepting: ((c: ClientConnection) => void) | null = null;
  /** A client of the session bus (one at a time, accepted before the next). */
  busConnect(peer: Peer): void {
    const a = this.busAccepting!;
    this.busAccepting = null;
    a(peer);
  }
  connect(pid: number): FakeConn {
    const c = new FakeConn(pid, this);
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
  /** Lent and not given back yet. */
  lent = 0;
  lend(h: FileHandle, offset: number, length: number): { bytes: Uint8Array; done(): void } | null {
    const bytes = this.read(h, offset, length);
    if (!bytes) return null;
    this.lent++;
    let held = true;
    return {
      bytes,
      done: () => {
        if (held) this.lent--;
        held = false;
      },
    };
  }
  createFile(data: Uint8Array): FileHandle {
    return this.file(data.slice());
  }
  /** The processes the test says what they are (DisplayHost.process): by default none is known. */
  readonly procs = new Map<number, { group: object; terminal: boolean; parent?: number; name?: string }>();
  process(pid: number): { group: object | null; terminal: boolean; parent?: number; name?: string } | null {
    return this.procs.get(pid) ?? null;
  }
  release(h: FileHandle): void {
    assert.ok(this.files.delete(h), `file ${h} released twice`);
    const end = this.pipes.get(h);
    this.pipes.delete(h);
    if (end) end.pipe[end.reads ? 'readers' : 'writers']--;
    end?.pipe.wake();
  }

  /** Pipes: each end's handle, which end it is, and the pipe's bytes; an end the client is sent is a handle of its own (dup). */
  readonly pipes = new Map<FileHandle, { reads: boolean; pipe: FakePipe }>();
  private end(pipe: FakePipe, reads: boolean): FileHandle {
    const h = this.file(new Uint8Array(0));
    this.pipes.set(h, { reads, pipe });
    pipe[reads ? 'readers' : 'writers']++;
    return h;
  }
  pipe(): { read: FileHandle; write: FileHandle } {
    const pipe = new FakePipe();
    return { read: this.end(pipe, true), write: this.end(pipe, false) };
  }
  dup(h: FileHandle): FileHandle {
    const e = this.pipes.get(h)!;
    return this.end(e.pipe, e.reads);
  }
  async readSome(h: FileHandle, max: number, ms: number): Promise<Uint8Array | null> {
    const p = this.pipes.get(h)!.pipe;
    const end = performance.now() + ms;
    while (!p.data.byteLength && p.writers > 0) {
      if (performance.now() > end) return null;
      await p.changed(end - performance.now());
    }
    const out = p.data.slice(0, max);
    p.data = p.data.slice(out.byteLength);
    return out;
  }
  async writeAll(h: FileHandle, data: Uint8Array): Promise<boolean> {
    const p = this.pipes.get(h)!.pipe;
    if (p.readers === 0) return false;
    const next = new Uint8Array(p.data.byteLength + data.byteLength);
    next.set(p.data);
    next.set(data, p.data.byteLength);
    p.data = next;
    p.wake();
    return true;
  }
  /** What a client writes into a pipe end it was given, and then its close of it. */
  feed(h: FileHandle, text: string): void {
    void this.writeAll(h, new TextEncoder().encode(text));
    this.release(h);
  }
  /** What a client reads from a pipe end until the writers are gone, as text; then its close of it. */
  async drain(h: FileHandle, ms = 2000): Promise<string> {
    let text = '';
    for (;;) {
      const b = await this.readSome(h, 1 << 20, ms);
      assert.ok(b, 'the pipe was written and closed in time');
      if (!b.byteLength) break;
      text += new TextDecoder().decode(b);
    }
    this.release(h);
    return text;
  }
}

class FakePipe {
  data = new Uint8Array(0);
  readers = 0;
  writers = 0;
  private waiters: (() => void)[] = [];
  wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }
  changed(ms: number): Promise<void> {
    return new Promise((r) => {
      const t = setTimeout(r, Math.max(0, ms));
      this.waiters.push(() => {
        clearTimeout(t);
        r();
      });
    });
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
        const args = decodeArgs(id, message, new DataView(data.buffer, p + 8, size - 8), fds);
        // An object the server made (wl_data_device.data_offer).
        message.args.forEach((a, i) => a.type === 'n' && a.iface && this.kinds.set(args[i] as number, a.iface));
        out.push({ id, iface: iface.name, name: message.name, args });
        p += size;
      }
    }
    return out;
  }

  async setup(wmVersion = 1): Promise<{ compositor: number; shm: number; wm: number; seat: number; output: number; registry: number }> {
    const registry = this.id('wl_registry');
    this.request(1, 'get_registry', [registry]);
    await tick();
    for (const e of this.events()) if (e.name === 'global') this.globals.set(e.args[1] as string, e.args[0] as number);
    const bind = (iface: string, version: number): number => {
      const id = this.id(iface);
      this.request(registry, 'bind', [this.globals.get(iface), iface, version, id]);
      return id;
    };
    const ids = { compositor: bind('wl_compositor', 4), shm: bind('wl_shm', 1), wm: bind('xdg_wm_base', wmVersion), seat: bind('wl_seat', 5), output: bind('wl_output', 3), registry };
    await tick();
    return ids;
  }

  /** A toplevel showing `pixels` (BGRA rows) of `w` × `h`, mapped. */
  async window(host: FakeHost, ids: Awaited<ReturnType<TestClient['setup']>>, w: number, h: number, pixels: Uint8Array, opts: { format?: number; scale?: number; fixed?: boolean } = {}): Promise<{ surface: number; xdg: number; top: number; buffer: number; pool: number; file: FileHandle }> {
    const surface = this.id('wl_surface');
    const xdg = this.id('xdg_surface');
    const top = this.id('xdg_toplevel');
    this.request(ids.compositor, 'create_surface', [surface]);
    this.request(ids.wm, 'get_xdg_surface', [xdg, surface]);
    this.request(xdg, 'get_toplevel', [top]);
    this.request(top, 'set_title', ['t']);
    // fixed: a size it cannot change (the same minimum and maximum).
    if (opts.fixed) for (const r of ['set_min_size', 'set_max_size']) this.request(top, r, [w, h]);
    this.request(surface, 'commit');
    await tick();
    const serial = this.events().find((e) => e.name === 'configure' && e.id === xdg)!.args[0];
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
    assert.equal(op('zwp_relative_pointer_manager_v1', 'get_relative_pointer'), 1);
    assert.equal(op('zwp_pointer_constraints_v1', 'confine_pointer'), 2);
    assert.equal(op('zwp_locked_pointer_v1', 'set_region'), 2);
    assert.equal(op('zwp_locked_pointer_v1', 'unlocked', 'events'), 1);
    assert.equal(op('zwp_confined_pointer_v1', 'unconfined', 'events'), 1);
    // relative_motion: a 64-bit time in microseconds as two words, then four fixed (24.8) values.
    const rel = INTERFACES.get('zwp_relative_pointer_v1')!;
    const bytes = encodeMessage(9, 0, rel.events[0], [1, 0x80000001, 2.5, -0.25, 2.5, -0.25], []);
    assert.deepEqual([...new Int32Array(bytes.slice().buffer)], [9, (32 << 16) | 0, 1, 0x80000001 | 0, 640, -64, 640, -64]);
    const lock = INTERFACES.get('zwp_pointer_constraints_v1')!.requests[1];
    assert.deepEqual(lock.args.map((a) => `${a.nullable ? '?' : ''}${a.type}:${a.iface}`), ['n:zwp_locked_pointer_v1', 'o:wl_surface', 'o:wl_pointer', '?o:wl_region', 'u:null']);
    // text-input-unstable-v3.xml, in the order there.
    const names = (iface: string, kind: 'requests' | 'events'): string[] => INTERFACES.get(iface)![kind].map((m) => m.name);
    assert.deepEqual(names('zwp_text_input_manager_v3', 'requests'), ['destroy', 'get_text_input']);
    assert.deepEqual(names('zwp_text_input_v3', 'requests'), ['destroy', 'enable', 'disable', 'set_surrounding_text', 'set_text_change_cause', 'set_content_type', 'set_cursor_rectangle', 'commit']);
    assert.deepEqual(names('zwp_text_input_v3', 'events'), ['enter', 'leave', 'preedit_string', 'commit_string', 'delete_surrounding_text', 'done']);
    const preedit = INTERFACES.get('zwp_text_input_v3')!.events[2];
    const pre = encodeMessage(9, 2, preedit, ['中a', 3, 4], []);
    assert.deepEqual([...pre.subarray(8)], [5, 0, 0, 0, 0xe4, 0xb8, 0xad, 0x61, 0, 0, 0, 0, 3, 0, 0, 0, 4, 0, 0, 0]);
  });
});

describe('display: clients', () => {
  it('announces its globals, binds them, maps a window and shows it', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    assert.equal(host.path, '/run/user/0/wayland-0');
    const c = await connect(host);
    const ids = await c.setup();
    assert.deepEqual([...c.globals.keys()], ['wl_compositor', 'wl_shm', 'wl_seat', 'wl_output', 'xdg_wm_base', 'zxdg_decoration_manager_v1', 'wl_data_device_manager', 'wl_subcompositor', 'wp_cursor_shape_manager_v1', 'wp_viewporter', 'wp_fractional_scale_manager_v1', 'zwp_relative_pointer_manager_v1', 'zwp_pointer_constraints_v1', 'zwp_text_input_manager_v3', 'zwp_idle_inhibit_manager_v1', 'ext_data_control_manager_v1']);
    const bound = c.events().map((e) => `${e.iface}.${e.name}`);
    assert.deepEqual(bound, ['wl_shm.format', 'wl_shm.format', 'wl_seat.capabilities', 'wl_seat.name', 'wl_output.geometry', 'wl_output.mode', 'wl_output.scale', 'wl_output.done']);
    const w = await c.window(host, ids, 10, 6, solid(10, 6, [0, 0, 255, 255]));
    const names = c.events().map((e) => `${e.iface}.${e.name}`);
    assert.ok(names.includes('wl_surface.enter') && names.includes('xdg_toplevel.configure'), names.join());
    assert.deepEqual(display.windowList(), [{ id: 1, title: 't', appId: '', x: 0, y: 0, width: 10, height: 6, focused: true, pid: 7, state: 'normal', decorated: true, resizable: true }]);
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
      ['a popup of an incomplete positioner', (c, ids) => {
        const p = c.id('xdg_positioner');
        c.request(ids.wm, 'create_positioner', [p]);
        const s = c.id('wl_surface');
        const x = c.id('xdg_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.request(ids.wm, 'get_xdg_surface', [x, s]);
        c.request(x, 'get_popup', [c.id('xdg_popup'), 0, p]);
      }, 5],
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
    assert.deepEqual(display.windowList()[0], { id: 1, title: 't', appId: '', x: 0, y: 0, width: 16, height: 16, focused: true, pid: 7, state: 'normal', decorated: true, resizable: true });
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
    // The click raised a, too.
    assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[2, false], [1, true]]);
    assert.ok(seen.some((s) => s.startsWith('configure(0,0')), 'a is configured again, activated');
    // Onto b: a hears the pointer leave, b that it entered at (3, 3) units of its own.
    display.input([{ type: 'pointer', x: 70, y: 70 }]);
    await tick();
    assert.ok(a.events().some((e) => e.id === aPointer && e.name === 'leave'));
    assert.deepEqual(b.events().filter((e) => e.id === bPointer && e.name === 'enter').map((e) => e.args.slice(2)), [[3, 3]]);
    assert.throws(() => display.input([{ type: 'key', key: 'NoSuchKey', pressed: true }]), { errno: 22 });
    assert.throws(() => display.input([{ type: 'wiggle' } as never]), { errno: 22 });
  });

  it('fires frame callbacks at the frame rate, and answers wl_display.sync at once', async (t) => {
    // Drive the clock deterministically: real timers + setTimeout(2) polling subtract any polling or event-loop
    // delay after fireFrames() from the next frame's wait (scheduleFrames paces from lastFrame, not the next commit).
    const origNow = Object.getOwnPropertyDescriptor(performance, 'now');
    let now = 1000;
    Object.defineProperty(performance, 'now', { value: () => now, configurable: true, writable: true });
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    try {
      const { host } = start({ width: 16, height: 16, frameRate: 20 });
      const c = await connect(host);
      const ids = await c.setup();
      const w = await c.window(host, ids, 4, 4, solid(4, 4, [0, 0, 0, 255]));
      c.events();
      const advance = async (ms: number): Promise<void> => {
        for (let i = 0; i < ms; i++) {
          now += 1;
          t.mock.timers.tick(1);
        }
        await tick();
      };
      // First frame callback fires without waiting a full frame period (lastFrame is -Infinity).
      const first = c.id('wl_callback');
      c.request(w.surface, 'frame', [first]);
      c.request(w.surface, 'commit');
      await tick();
      let got = c.events();
      if (!got.length) {
        await advance(1);
        got = c.events();
      }
      assert.deepEqual(got.map((e) => [e.id, e.name, e.args[0]]), [[first, 'done', now], [1, 'delete_id', first]]);
      // After the first, each waits until lastFrame + 50 ms (whether committed at once or after a 15 ms delay);
      // wl_display.sync still answers immediately while a frame callback is waiting.
      for (const late of [0, 15, 0]) {
        if (late) await advance(late);
        const cb = c.id('wl_callback');
        c.request(w.surface, 'frame', [cb]);
        c.request(w.surface, 'commit');
        await tick();
        const wait = 50 - late;
        await advance(wait - 1);
        assert.deepEqual(c.events(), [], `frame callback fired before ${wait} ms`);
        if (late === 0) {
          const syncCb = c.id('wl_callback');
          c.request(1, 'sync', [syncCb]);
          await tick();
          assert.deepEqual(c.events().map((e) => [e.id, e.name]), [[syncCb, 'done'], [1, 'delete_id']]);
        }
        const expected = now + 1;
        await advance(1);
        assert.deepEqual(c.events().map((e) => [e.id, e.name, e.args[0]]), [[cb, 'done', expected], [1, 'delete_id', cb]]);
      }
      c.conn.close();
    } finally {
      t.mock.timers.reset();
      if (origNow) Object.defineProperty(performance, 'now', origNow);
      else delete (performance as { now?: unknown }).now;
    }
  });

  it('keeps the pointer on the surface a button went down on until all are up; buttons are paired', async () => {
    const { host, display } = start({ width: 100, height: 100 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    await c.window(host, ids, 20, 20, solid(20, 20, [0, 0, 255, 255]));
    c.events();
    const seen = (): string[] => c.events().filter((e) => e.id === pointer && e.name !== 'frame').map((e) => `${e.name}(${e.args.slice(e.name === 'motion' ? 1 : 2).join(',')})`);
    display.input([{ type: 'pointer', x: 5, y: 5 }, { type: 'button', pressed: true }, { type: 'button', pressed: true }, { type: 'button', button: 'right', pressed: true }]);
    // Dragged out: still the window's, at places outside it; the right button up leaves the left one's grab.
    display.input([{ type: 'pointer', x: 50, y: -3 }, { type: 'button', button: 'right', pressed: false }, { type: 'pointer', x: 60, y: 40 }]);
    await tick();
    assert.deepEqual(seen(), ['motion(5,5)', 'button(272,1)', 'button(273,1)', 'motion(50,-3)', 'button(273,0)', 'motion(60,40)']);
    // The last button up: the pointer is where it is, off the window.
    display.input([{ type: 'button', pressed: false }, { type: 'button', pressed: false }, { type: 'pointer', x: 70, y: 40 }]);
    await tick();
    assert.deepEqual(seen(), ['button(272,0)', 'leave()']);
  });
});

/** xdg_toplevel's states (configure's array of uint32). */
const STATE = { maximized: 1, fullscreen: 2, resizing: 3, activated: 4, tiledLeft: 5, tiledRight: 6, tiledTop: 7, tiledBottom: 8 };
const statesOf = (a: Value): number[] => {
  const b = a as Uint8Array;
  return [...new Uint32Array(b.slice().buffer)];
};

/** The configure sequences of toplevel `top` among `events`: its size and states, and the serial that ends it. */
function configures(events: Event[], top: number, xdg: number): { width: number; height: number; states: number[]; serial: number }[] {
  const out: { width: number; height: number; states: number[]; serial: number }[] = [];
  let cur: { width: number; height: number; states: number[] } | null = null;
  for (const e of events) {
    if (e.id === top && e.name === 'configure') cur = { width: e.args[0] as number, height: e.args[1] as number, states: statesOf(e.args[2]) };
    if (e.id === xdg && e.name === 'configure' && cur) {
      out.push({ ...cur, serial: e.args[0] as number });
      cur = null;
    }
  }
  return out;
}

type Win = Awaited<ReturnType<TestClient['window']>>;
type Ids = Awaited<ReturnType<TestClient['setup']>>;

/** Acknowledges configure `serial` of `win` and commits a new buffer of `w` × `h` in one colour, as a client that draws at the size asked. */
async function redraw(c: TestClient, host: FakeHost, ids: Ids, win: Win, serial: number, w: number, h: number, bgra = [0, 0, 255, 255]): Promise<void> {
  c.request(win.xdg, 'ack_configure', [serial]);
  const file = host.file(solid(w, h, bgra));
  const pool = c.id('wl_shm_pool');
  const buffer = c.id('wl_buffer');
  c.request(ids.shm, 'create_pool', [pool, file, w * h * 4], [file]);
  c.request(pool, 'create_buffer', [buffer, 0, w, h, w * 4, 0]);
  c.request(pool, 'destroy');
  c.request(win.surface, 'attach', [buffer, 0, 0]);
  c.request(win.surface, 'commit');
  await tick();
}

/** The default shell's metrics (the frame and the panel it draws), as page.ts gives them when it shows the shell. */
const SHELL = { title: 30, border: 5, panel: 36 };

/** The display attached to a "page" of the test's: its ports, and what came on them. */
function attachPage(display: Display, output = { width: 200, height: 100, scale: 1 }, visible = true, shell: typeof SHELL | null = null, clipboard = false, desktop = false) {
  const page = new MessageChannel();
  const painter = new MessageChannel();
  const toPage: ToPage[] = [];
  const toPainter: ToPainter[] = [];
  page.port1.onmessage = (ev) => toPage.push(ev.data);
  painter.port1.onmessage = (ev) => toPainter.push(ev.data);
  const info = display.attach({ page: page.port2, painter: painter.port2, ...output, visible, shell, clipboard, ...(desktop && { desktop: true }) });
  return {
    info,
    toPage,
    toPainter,
    fromPage: (m: FromPage) => page.port1.postMessage(m),
    fromPainter: (m: FromPainter) => painter.port1.postMessage(m),
    draws: () => toPainter.filter((m): m is Extract<ToPainter, { type: 'draw' }> => m.type === 'draw'),
    close: () => {
      page.port1.close();
      painter.port1.close();
    },
  };
}

/** Waits for `cond`, which is asked once a turn (messages between ports come on later turns). */
async function until(cond: () => boolean, what: string): Promise<void> {
  let met = cond();
  for (let i = 0; i < 500 && !met; i++) {
    await new Promise((r) => setTimeout(r, 2));
    met = cond();
  }
  assert.ok(met, what);
}

describe('display: on a page', () => {
  it('tells the page where the windows are and the painter what to draw, from the client\'s memory; a buffer goes back once drawn', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const pixels = solid(10, 6, [1, 2, 3, 255]);
    const w = await c.window(host, ids, 10, 6, pixels);
    c.events();
    const p = attachPage(display, { width: 300, height: 200, scale: 2 });
    try {
      assert.deepEqual([p.info.width, p.info.height, p.info.scale], [300, 200, 2]);
      await tick();
      // Every wl_output hears of the page's output.
      const output = c.events().filter((e) => e.iface === 'wl_output').map((e) => `${e.name}(${e.name === 'mode' ? e.args.slice(1, 3).join(',') : e.name === 'scale' ? e.args[0] : ''})`);
      assert.deepEqual(output, ['geometry()', 'mode(300,200)', 'scale(2)', 'done()']);
      await until(() => p.toPage.length === 1 && p.draws().length === 1, 'a layout and a draw');
      const [layout] = p.toPage as Extract<ToPage, { type: 'layout' }>[];
      assert.deepEqual({ ...layout.windows[0], info: undefined }, { id: 1, x: 0, y: 0, width: 10, height: 6, hidden: false, frame: null, surfaces: [{ id: 1, x: 0, y: 0, width: 10, height: 6, pw: 10, ph: 6 }], info: undefined });
      assert.deepEqual(layout.windows[0].info, display.windowList()[0]);
      const d = p.draws()[0];
      assert.deepEqual([d.surface, d.width, d.height, d.stride, d.format], [1, 10, 6, 40, 0]);
      assert.deepEqual(d.pixels, pixels);
      assert.equal(host.lent, 1);
      // A second buffer replaces the first while the painter draws it, and more commits come, as fast as a client
      // likes: one draw of a window at a time, then what it shows by then; the first buffer stays the client's to use
      // again only once the painter is done with it.
      const second = c.id('wl_buffer');
      c.request(w.pool, 'create_buffer', [second, 0, 10, 6, 40, 1]);
      c.request(w.surface, 'attach', [second, 0, 0]);
      c.request(w.surface, 'damage_buffer', [0, 0, 10, 6]);
      c.request(w.surface, 'commit');
      for (let i = 0; i < 50; i++) {
        c.request(w.surface, 'damage_buffer', [0, 0, 10, 6]);
        c.request(w.surface, 'commit');
      }
      const synced = c.id('wl_callback');
      c.request(1, 'sync', [synced]);
      let before: ReturnType<typeof c.events> = [];
      await until(() => (before = before.concat(c.events())).some((e) => e.id === synced && e.name === 'done'), 'the commits taken');
      await tick();
      assert.equal(p.draws().length, 1, 'one draw of a window at a time');
      assert.ok(!before.some((e) => e.name === 'release'), 'not released while drawn');
      p.fromPainter({ type: 'drawn', serial: d.serial });
      await until(() => p.draws().length === 2, 'what it shows now, once the first is drawn');
      assert.equal(p.draws()[1].format, 1);
      assert.equal(host.lent, 1);
      assert.deepEqual(c.events().filter((e) => e.name === 'release').map((e) => e.id), [w.buffer]);
      p.fromPainter({ type: 'drawn', serial: p.draws()[1].serial });
      await until(() => host.lent === 0, 'the second draw given back');
      await tick();
      assert.equal(p.draws().length, 2, 'nothing new since');
      // A commit with nothing new draws nothing; damage does.
      c.request(w.surface, 'commit');
      c.request(w.surface, 'damage', [0, 0, 1, 1]);
      c.request(w.surface, 'commit');
      await until(() => p.draws().length === 3, 'the damaged commit drawn');
      await tick();
      assert.equal(p.draws().length, 3);
      assert.deepEqual(p.toPage.length, 1, 'the same layout is not sent again');
      // Screenshots are as before, at the page's output.
      const img = decodePng(await display.screenshot());
      assert.deepEqual([img.width, img.height], [300, 200]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('answers frame callbacks at the page\'s frames while it is shown, at the frame rate while it is hidden', async () => {
    const { host, display } = start({ width: 16, height: 16, frameRate: 1000 / 60 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 4, 4, solid(4, 4, [0, 0, 0, 255]));
    const p = attachPage(display);
    try {
      c.events();
      const frame = (): number => {
        const cb = c.id('wl_callback');
        c.request(w.surface, 'frame', [cb]);
        c.request(w.surface, 'commit');
        return cb;
      };
      const done = (cb: number): boolean => c.events().some((e) => e.id === cb && e.name === 'done');
      let cb = frame();
      await until(() => p.toPainter.some((m) => m.type === 'frame'), 'a tick asked for');
      await new Promise((r) => setTimeout(r, 120));
      assert.ok(!done(cb), 'no callback before the page\'s frame');
      p.fromPainter({ type: 'tick' });
      await until(() => done(cb), 'the callback at the tick');
      // Hidden: the frame rate's timer, without the page.
      p.fromPage({ type: 'visible', visible: false });
      await new Promise((r) => setTimeout(r, 10));
      cb = frame();
      const asked = p.toPainter.filter((m) => m.type === 'frame').length;
      await until(() => done(cb), 'the callback at the frame rate');
      assert.equal(p.toPainter.filter((m) => m.type === 'frame').length, asked);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('takes the page\'s input and output; detached, is headless again and keeps out of reuse what the painter may still read', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const w = await c.window(host, ids, 10, 6, solid(10, 6, [0, 0, 255, 255]));
    const p = attachPage(display, { width: 100, height: 50, scale: 1 });
    assert.throws(() => display.attach({ ...p.info, page: p.info as never, painter: p.info as never, visible: true, shell: null, clipboard: false }), { errno: 16 });
    await tick();
    c.events();
    p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 3, y: 2 }] });
    p.fromPage({ type: 'output', width: 400, height: 300, scale: 2 });
    await until(() => display.width === 400, 'the new output');
    const events = c.events();
    assert.ok(events.some((e) => e.id === pointer && e.name === 'motion' && e.args[1] === 3 && e.args[2] === 2), 'motion from the page');
    assert.deepEqual(events.filter((e) => e.name === 'scale').map((e) => e.args[0]), [2]);
    // An output out of range is not taken.
    p.fromPage({ type: 'output', width: 0, height: 300, scale: 9 });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(display.width, 400);
    await until(() => p.draws().length === 1, 'the window drawn');
    // A new buffer: the first is released once the page is gone, but its memory stays held.
    const second = c.id('wl_buffer');
    c.request(w.pool, 'create_buffer', [second, 0, 10, 6, 40, 1]);
    c.request(w.surface, 'attach', [second, 0, 0]);
    c.request(w.surface, 'commit');
    const synced = c.id('wl_callback');
    c.request(1, 'sync', [synced]);
    let after: ReturnType<typeof c.events> = [];
    await until(() => (after = after.concat(c.events())).some((e) => e.id === synced && e.name === 'done'), 'the commit taken');
    display.detach();
    p.close();
    await tick();
    after = after.concat(c.events());
    assert.deepEqual(after.filter((e) => e.name === 'release').map((e) => e.id), [w.buffer]);
    assert.equal(host.lent, 1);
    assert.deepEqual([display.width, display.height, display.scale], [64, 48, 1]);
    assert.deepEqual(after.filter((e) => e.name === 'mode').map((e) => e.args.slice(1, 3)), [[64, 48]]);
  });

  it('sends the draws the painter could not read again, as copies, and copies from then on', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 4, 2, solid(4, 2, [1, 2, 3, 255]));
    const p = attachPage(display);
    try {
      await until(() => p.draws().length === 1, 'the first draw');
      const first = p.draws()[0];
      // A messageerror where the draw should have come (Firefox, now and then, for a view of shared memory).
      p.fromPainter({ type: 'unreadable' });
      await until(() => p.draws().length === 2, 'the draw again');
      const again = p.draws()[1];
      assert.equal(again.serial, first.serial);
      assert.deepEqual(again.pixels, first.pixels);
      c.request(w.surface, 'attach', [w.buffer, 0, 0]);
      c.request(w.surface, 'damage', [0, 0, 1, 1]);
      c.request(w.surface, 'commit');
      p.fromPainter({ type: 'drawn', serial: first.serial });
      await until(() => p.draws().length === 3, 'the next draw');
      assert.deepEqual(p.draws()[2].pixels, first.pixels);
      p.fromPainter({ type: 'drawn', serial: first.serial });
      p.fromPainter({ type: 'drawn', serial: p.draws()[2].serial });
      await until(() => host.lent === 0, 'both given back');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('converts wl_shm\'s pixels to a canvas\'s: B G R A to R G B A, premultiplied to straight, X to opaque, any stride', () => {
    // Two rows of two pixels, a stride of 12 bytes, starting at an odd offset.
    const src = new Uint8Array(1 + 24).subarray(1);
    src.set([10, 20, 30, 255, 0, 0, 0, 0, 0, 0, 0, 0, 40, 40, 40, 128, 1, 2, 3, 7], 0);
    const out = new Uint8ClampedArray(16);
    convert(src, 2, 2, 12, 0, out);
    // 40 at alpha 128 is 79.7 straight; 1, 2, 3 at alpha 7 are 36.4, 72.9, 109.3.
    assert.deepEqual([...out], [30, 20, 10, 255, 0, 0, 0, 0, 79, 79, 79, 128, 109, 72, 36, 7]);
    convert(src, 2, 2, 12, 1, out);
    assert.deepEqual([...out.subarray(0, 8)], [30, 20, 10, 255, 0, 0, 0, 255]);
    // The usual case: rows one after another, aligned.
    const whole = solid(3, 2, [1, 2, 3, 0x80]);
    const o = new Uint8ClampedArray(24);
    convert(whole, 3, 2, 12, 1, o);
    assert.deepEqual([...o.subarray(20)], [3, 2, 1, 255]);
  });
});

describe('display: windows', () => {
  const RED = [0, 0, 255, 255];
  const GREEN = [0, 255, 0, 255];

  it('raises the window a click lands on and gives it the keyboard; configure says which one is activated', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const c = await connect(host);
    const ids = await c.setup();
    const a = await c.window(host, ids, 50, 50, solid(50, 50, RED));
    const b = await c.window(host, ids, 50, 50, solid(50, 50, GREEN));
    c.events();
    // b (at 32, 32) is on top and has the keyboard; a click on a, where b covers it not, raises a.
    display.input([{ type: 'pointer', x: 10, y: 10 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    await tick();
    assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[2, false], [1, true]]);
    const ev = c.events();
    assert.deepEqual(configures(ev, a.top, a.xdg).map((x) => x.states), [[STATE.activated]]);
    assert.deepEqual(configures(ev, b.top, b.xdg).map((x) => x.states), [[]]);
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 40, 40), [255, 0, 0, 255], 'a is drawn over b');
    // update({ focused: true }) does the same.
    display.update(2, { focused: true });
    assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[1, false], [2, true]]);
    assert.throws(() => display.update(9, { focused: true }), { errno: 2 });
    assert.throws(() => display.update(2, { focused: false as never }), { errno: 22 });
  });

  it('moves a window at once, in output pixels; on a page its canvas moves and nothing is drawn again', async () => {
    const { host, display } = start({ width: 400, height: 400, scale: 2 });
    const c = await connect(host);
    const ids = await c.setup();
    await c.window(host, ids, 20, 20, solid(20, 20, RED));
    const p = attachPage(display, { width: 400, height: 400, scale: 2 });
    try {
      await until(() => p.draws().length === 1, 'the window drawn');
      display.update(1, { x: 100, y: 60 });
      assert.deepEqual(display.windowList().map((w) => [w.x, w.y, w.width, w.height]), [[100, 60, 40, 40]]);
      await until(() => p.toPage.some((m) => m.type === 'layout' && m.windows[0]?.x === 50), 'the new place, in units');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(p.draws().length, 1, 'not drawn again');
      assert.deepEqual(pixel(decodePng(await display.screenshot()), 101, 61), [255, 0, 0, 255]);
      assert.throws(() => display.update(1, { x: Number.NaN }), { errno: 22 });
    } finally {
      p.close();
      display.detach();
    }
  });

  it('resizes through configure, within the client\'s min and max size; the window has the size once the client commits it', async () => {
    const { host, display } = start({ width: 400, height: 300 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 50, 50, solid(50, 50, RED));
    c.request(w.top, 'set_min_size', [20, 10]);
    c.request(w.top, 'set_max_size', [100, 80]);
    c.request(w.surface, 'commit');
    await tick();
    c.events();
    display.update(1, { width: 300, height: 5 });
    await tick();
    const [cf] = configures(c.events(), w.top, w.xdg);
    assert.deepEqual([cf.width, cf.height, cf.states], [100, 10, [STATE.activated]]);
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height]), [[50, 50]], 'not before the client draws');
    await redraw(c, host, ids, w, cf.serial, 100, 10);
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height, x.resizable]), [[100, 10, true]]);
    // Drawn: later configures leave the size to the client.
    display.update(1, { focused: true });
    c.request(w.top, 'set_min_size', [60, 60]);
    c.request(w.top, 'set_max_size', [60, 60]);
    c.request(w.surface, 'commit');
    await tick();
    assert.ok(configures(c.events(), w.top, w.xdg).every((x) => x.width === 0 && x.height === 0));
    assert.equal(display.windowList()[0].resizable, false, 'min and max the same');
    // Sizes that cannot be: negative, a minimum over the maximum.
    for (const [req, args] of [['set_min_size', [-1, 0]], ['set_max_size', [10, 10]]] as const) {
      const d = await connect(host, 9);
      const dIds = await d.setup();
      const dw = await d.window(host, dIds, 20, 20, solid(20, 20, RED));
      d.request(dw.top, 'set_min_size', [30, 30]);
      d.request(dw.top, req, [...args]);
      d.request(dw.surface, 'commit');
      await tick();
      assert.deepEqual(d.events().find((e) => e.name === 'error')?.args.slice(0, 2), [dw.top, 2], req);
    }
  });

  it('moves and resizes a window as its client asks (xdg_toplevel.move, resize), while a button is down on it', async () => {
    const { host, display } = start({ width: 400, height: 300 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const w = await c.window(host, ids, 50, 50, solid(50, 50, RED));
    c.events();
    display.input([{ type: 'pointer', x: 10, y: 10 }, { type: 'button', pressed: true }]);
    await tick();
    const press = c.events().find((e) => e.name === 'button')!;
    c.request(w.top, 'move', [ids.seat, press.args[0]]);
    await tick();
    assert.ok(c.events().some((e) => e.id === pointer && e.name === 'leave'), 'the pointer is the compositor\'s while it moves the window');
    display.input([{ type: 'pointer', x: 40, y: 30 }, { type: 'pointer', x: 50, y: 40 }]);
    assert.deepEqual(display.windowList().map((x) => [x.x, x.y]), [[40, 30]]);
    display.input([{ type: 'button', pressed: false }]);
    await tick();
    const after = c.events().filter((e) => e.id === pointer && e.name !== 'frame');
    assert.deepEqual(after.map((e) => e.name), ['enter'], 'no motion while moved; the pointer back on release');
    assert.deepEqual(after[0].args.slice(2), [10, 10]);
    // From the top left corner: the window grows to the left and up, its right and bottom edges stay.
    display.input([{ type: 'pointer', x: 45, y: 35 }, { type: 'button', pressed: true }]);
    await tick();
    const press2 = c.events().find((e) => e.name === 'button')!;
    c.request(w.top, 'resize', [ids.seat, press2.args[0], 5]);
    await tick();
    display.input([{ type: 'pointer', x: 35, y: 30 }]);
    await tick();
    const [during] = configures(c.events(), w.top, w.xdg);
    assert.deepEqual([during.width, during.height, during.states.sort()], [60, 55, [STATE.resizing, STATE.activated]]);
    await redraw(c, host, ids, w, during.serial, 60, 55);
    assert.deepEqual(display.windowList().map((x) => [x.x, x.y, x.width, x.height]), [[30, 25, 60, 55]]);
    display.input([{ type: 'button', pressed: false }]);
    await tick();
    const [done] = configures(c.events(), w.top, w.xdg);
    assert.deepEqual([done.width, done.height, done.states], [60, 55, [STATE.activated]], 'released: the size without resizing');
    // Without a button down on it, nothing; an edge that is none of the enum's is a protocol error.
    c.request(w.top, 'move', [ids.seat, 0]);
    display.input([{ type: 'pointer', x: 100, y: 100 }]);
    await tick();
    assert.deepEqual(display.windowList().map((x) => [x.x, x.y]), [[30, 25]]);
    c.request(w.top, 'resize', [ids.seat, 0, 3]);
    await tick();
    assert.deepEqual(c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [w.top, 0]);
  });

  it('maximizes, restores, makes fullscreen and minimizes, as the client or update() asks; the state shows once the client commits it', async () => {
    const { host, display } = start({ width: 200, height: 100 });
    const c = await connect(host);
    const ids = await c.setup();
    const other = await c.window(host, ids, 10, 10, solid(10, 10, GREEN));
    const w = await c.window(host, ids, 50, 40, solid(50, 40, RED));
    display.update(2, { x: 20, y: 10 });
    c.events();
    const next = async (): Promise<{ width: number; height: number; states: number[]; serial: number }> => {
      await tick();
      const all = configures(c.events(), w.top, w.xdg);
      return all[all.length - 1];
    };
    const at = () => display.windowList().find((x) => x.id === 2)!;
    c.request(w.top, 'set_maximized');
    let cf = await next();
    assert.deepEqual([cf.width, cf.height, cf.states.sort()], [200, 100, [STATE.maximized, STATE.activated]]);
    assert.equal(at().state, 'normal', 'not before the client commits');
    await redraw(c, host, ids, w, cf.serial, 200, 100);
    assert.deepEqual([at().state, at().x, at().y, at().width], ['maximized', 0, 0, 200]);
    c.request(w.top, 'unset_maximized');
    cf = await next();
    assert.deepEqual([cf.width, cf.height, cf.states], [50, 40, [STATE.activated]], 'back to the size it had');
    await redraw(c, host, ids, w, cf.serial, 50, 40);
    assert.deepEqual([at().state, at().x, at().y], ['normal', 20, 10]);
    // Fullscreen, smaller than the output: in its middle.
    display.update(2, { state: 'fullscreen' });
    cf = await next();
    assert.deepEqual([cf.width, cf.height, cf.states.sort()], [200, 100, [STATE.fullscreen, STATE.activated]]);
    await redraw(c, host, ids, w, cf.serial, 150, 80);
    assert.deepEqual([at().state, at().x, at().y], ['fullscreen', 25, 10]);
    // Minimized: not shown, not under the pointer, no keyboard; the other window gets it.
    c.request(w.top, 'set_minimized');
    await tick();
    assert.deepEqual([at().state, at().focused], ['minimized', false]);
    assert.equal(display.windowList().find((x) => x.id === 1)!.focused, true);
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 100, 50), [0x20, 0x20, 0x20, 255]);
    display.update(2, { focused: true });
    assert.deepEqual([at().state, at().focused], ['fullscreen', true], 'focused again, as it was');
    display.update(2, { state: 'normal' });
    cf = await next();
    assert.deepEqual([cf.width, cf.height, cf.states], [50, 40, [STATE.activated]]);
    assert.throws(() => display.update(2, { state: 'tiled' as never }), { errno: 22 });
    void other;
  });

  it('frames a window (server-side decoration) on a page with a shell: its title bar moves it, two presses maximize, its border resizes, and it is no surface\'s', async () => {
    const { host, display } = start({ width: 400, height: 300 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
    const p = attachPage(display, { width: 400, height: 300, scale: 1 }, true, SHELL);
    try {
      // Mapped at the top left before the page: moved down so that its title bar is on the output.
      assert.deepEqual(display.windowList().map((x) => [x.x, x.y, x.decorated]), [[0, SHELL.title, true]]);
      await until(() => p.toPage.some((m) => m.type === 'layout' && m.windows.length === 1), 'the layout');
      const layout = p.toPage.filter((m) => m.type === 'layout').at(-1)!;
      assert.deepEqual(layout.windows[0].frame, { x: -5, y: -5, width: 110, height: 120, title: 30, border: 5 });
      c.events();
      // The title bar: no client hears of the pointer or the button; a drag moves the window.
      display.input([{ type: 'pointer', x: 50, y: 15 }]);
      await tick();
      assert.ok(!c.events().some((e) => e.id === pointer && e.name !== 'leave' && e.name !== 'frame'));
      display.input([{ type: 'button', pressed: true }, { type: 'pointer', x: 90, y: 35 }, { type: 'button', pressed: false }]);
      await tick();
      assert.deepEqual(display.windowList().map((x) => [x.x, x.y]), [[40, 50]]);
      assert.ok(!c.events().some((e) => e.name === 'button' || e.name === 'motion'));
      // Two presses on the title bar: maximized, in the output less the title bar and the panel.
      for (let i = 0; i < 2; i++) display.input([{ type: 'button', pressed: true }, { type: 'button', pressed: false }]);
      await tick();
      let cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.maximized)], [400, 300 - SHELL.panel - SHELL.title, true]);
      await redraw(c, host, ids, w, cf.serial, 400, 300 - SHELL.panel - SHELL.title);
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y]), [['maximized', 0, SHELL.title]]);
      display.update(1, { state: 'normal' });
      await tick();
      cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      await redraw(c, host, ids, w, cf.serial, 100, 80);
      // The bottom right corner of the border: a resize of both edges.
      display.input([{ type: 'pointer', x: 40 + 100 + 2, y: 50 + 80 + 2 }, { type: 'button', pressed: true }, { type: 'pointer', x: 40 + 100 + 22, y: 50 + 80 + 12 }]);
      await tick();
      cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.resizing)], [120, 90, true]);
      display.input([{ type: 'button', pressed: false }]);
      // update() on a frameless page: no frame.
      p.close();
      display.detach();
      assert.equal(display.windowList()[0].decorated, true, 'still asks for a frame; headless, none is drawn');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('negotiates decorations (zxdg_decoration_manager_v1): the server draws them unless the client asks to', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const c = await connect(host);
    const ids = await c.setup();
    assert.ok(c.globals.has('zxdg_decoration_manager_v1'));
    const manager = c.id('zxdg_decoration_manager_v1');
    c.request(ids.registry, 'bind', [c.globals.get('zxdg_decoration_manager_v1'), 'zxdg_decoration_manager_v1', 1, manager]);
    const s = c.id('wl_surface');
    const x = c.id('xdg_surface');
    const top = c.id('xdg_toplevel');
    const deco = c.id('zxdg_toplevel_decoration_v1');
    c.request(ids.compositor, 'create_surface', [s]);
    c.request(ids.wm, 'get_xdg_surface', [x, s]);
    c.request(x, 'get_toplevel', [top]);
    c.request(manager, 'get_toplevel_decoration', [deco, top]);
    c.request(s, 'commit');
    await tick();
    const order = c.events().filter((e) => e.name === 'configure').map((e) => `${e.iface}(${e.iface === 'zxdg_toplevel_decoration_v1' ? e.args[0] : ''})`);
    assert.deepEqual(order, ['zxdg_toplevel_decoration_v1(2)', 'xdg_toplevel()', 'xdg_surface()']);
    c.request(deco, 'set_mode', [1]);
    await tick();
    const ev = c.events();
    assert.deepEqual(ev.filter((e) => e.id === deco).map((e) => e.args[0]), [1]);
    const [cf] = configures(ev, top, x);
    await redraw(c, host, ids, { surface: s, xdg: x, top } as Win, cf.serial, 20, 20);
    assert.deepEqual(display.windowList().map((w) => w.decorated), [false]);
    c.events();
    c.request(deco, 'unset_mode');
    await tick();
    assert.deepEqual(c.events().filter((e) => e.id === deco).map((e) => e.args[0]), [2]);
    // Errors: a second object for the toplevel, a mode that is none, one for a toplevel that has a buffer.
    c.request(manager, 'get_toplevel_decoration', [c.id('zxdg_toplevel_decoration_v1'), top]);
    await tick();
    assert.deepEqual(c.events().find((e) => e.name === 'error')?.args.slice(1, 2), [1]);
    const d = await connect(host, 3);
    const dIds = await d.setup();
    const dm = d.id('zxdg_decoration_manager_v1');
    d.request(dIds.registry, 'bind', [d.globals.get('zxdg_decoration_manager_v1'), 'zxdg_decoration_manager_v1', 1, dm]);
    const dw = await d.window(host, dIds, 10, 10, solid(10, 10, RED));
    d.request(dm, 'get_toplevel_decoration', [d.id('zxdg_toplevel_decoration_v1'), dw.top]);
    await tick();
    assert.deepEqual(d.events().find((e) => e.name === 'error')?.args.slice(1, 2), [0], 'a toplevel with a buffer');
    const e = await connect(host, 4);
    const eIds = await e.setup();
    const em = e.id('zxdg_decoration_manager_v1');
    e.request(eIds.registry, 'bind', [e.globals.get('zxdg_decoration_manager_v1'), 'zxdg_decoration_manager_v1', 1, em]);
    const es = e.id('wl_surface');
    const ex = e.id('xdg_surface');
    const et = e.id('xdg_toplevel');
    const ed = e.id('zxdg_toplevel_decoration_v1');
    e.request(eIds.compositor, 'create_surface', [es]);
    e.request(eIds.wm, 'get_xdg_surface', [ex, es]);
    e.request(ex, 'get_toplevel', [et]);
    e.request(em, 'get_toplevel_decoration', [ed, et]);
    e.request(ed, 'set_mode', [7]);
    await tick();
    assert.deepEqual(e.events().find((x) => x.name === 'error')?.args.slice(0, 2), [ed, 3], 'a mode that is none');
  });

  it('tells a watcher of the windows when they change, once for each change', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const lists: string[][] = [];
    display.watch((list) => lists.push(list.map((w) => `${w.id} ${w.title} ${w.state} ${w.focused}`)));
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 10, 10, solid(10, 10, RED));
    await tick();
    assert.deepEqual(lists, [['1 t normal true']]);
    c.request(w.top, 'set_title', ['new']);
    c.request(w.surface, 'commit');
    c.request(w.surface, 'commit');
    await tick();
    await tick();
    assert.deepEqual(lists.slice(1), [['1 new normal true']]);
    display.update(1, { state: 'minimized' });
    await tick();
    assert.deepEqual(lists.slice(2), [['1 new minimized false']]);
    display.watch(null);
    display.update(1, { focused: true });
    await tick();
    assert.equal(lists.length, 3);
  });
});

describe('display: clipboard', () => {
  const RED = [0, 0, 255, 255];
  const GREEN = [0, 255, 0, 255];
  const UTF8 = 'text/plain;charset=utf-8';

  /** A client with a keyboard and a data device (wl_data_device_manager), and a window it maps. */
  async function clipClient(host: FakeHost, pid: number, colour: number[]) {
    const c = await connect(host, pid);
    const ids = await c.setup();
    const keyboard = c.id('wl_keyboard');
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    const manager = c.id('wl_data_device_manager');
    c.request(ids.registry, 'bind', [c.globals.get('wl_data_device_manager'), 'wl_data_device_manager', 3, manager]);
    const device = c.id('wl_data_device');
    c.request(manager, 'get_data_device', [device, ids.seat]);
    const win = await c.window(host, ids, 20, 20, solid(20, 20, colour));
    return { c, ids, keyboard, manager, device, win };
  }
  type Clip = Awaited<ReturnType<typeof clipClient>>;

  /** A data source of `k` offering `mimes`, set as the selection; its id. */
  function copy(k: Clip, mimes: string[]): number {
    const s = k.c.id('wl_data_source');
    k.c.request(k.manager, 'create_data_source', [s]);
    for (const m of mimes) k.c.request(s, 'offer', [m]);
    k.c.request(k.device, 'set_selection', [s, 0]);
    return s;
  }

  /** The selections device `device` was sent among `events`: the offer and the types it offers, or null. */
  function selections(events: Event[], device: number): ({ offer: number; mimes: string[] } | null)[] {
    const mimes = new Map<number, string[]>();
    const out: ({ offer: number; mimes: string[] } | null)[] = [];
    for (const e of events) {
      if (e.id === device && e.name === 'data_offer') mimes.set(e.args[0] as number, []);
      if (e.name === 'offer') mimes.get(e.id)?.push(e.args[0] as string);
      if (e.id === device && e.name === 'selection') out.push(e.args[0] ? { offer: e.args[0] as number, mimes: mimes.get(e.args[0] as number)! } : null);
    }
    return out;
  }

  /** Reads the bytes of `offer` as `mime` after the writer closes the pipe. */
  function paste(host: FakeHost, k: { c: TestClient }, offer: number, mime = UTF8): Promise<string> {
    const { read, write } = host.pipe();
    k.c.request(offer, 'receive', [mime, write], [write]);
    return host.drain(read);
  }

  /** Writes `text` into the pipe `source` was sent and returns the requested type. */
  async function answer(host: FakeHost, k: { c: TestClient }, source: number, text: string): Promise<string> {
    let send: Event | undefined;
    for (let i = 0; i < 50 && !send; i++) {
      await tick();
      send = k.c.events().find((e) => e.id === source && e.name === 'send');
    }
    assert.ok(send, 'the source was asked for its data');
    host.feed(send.args[1] as number, text);
    return send.args[0] as string;
  }

  describe('ext_data_control_v1', () => {
    const MANAGER = 'ext_data_control_manager_v1';
    const DEVICE = 'ext_data_control_device_v1';
    const SOURCE = 'ext_data_control_source_v1';
    const OFFER = 'ext_data_control_offer_v1';

    async function controlClient(host: FakeHost, pid: number) {
      const c = await connect(host, pid);
      const { registry, seat } = await c.setup();
      assert.ok(c.globals.has(MANAGER));
      const manager = c.id(MANAGER);
      c.request(registry, 'bind', [c.globals.get(MANAGER), MANAGER, 1, manager]);
      const device = c.id(DEVICE);
      c.request(manager, 'get_data_device', [device, seat]);
      await tick();
      return { c, manager, device };
    }

    type Control = Awaited<ReturnType<typeof controlClient>>;

    function controlSource({ c, manager }: Control, types: string[]): number {
      const source = c.id(SOURCE);
      c.request(manager, 'create_data_source', [source]);
      for (const type of types) c.request(source, 'offer', [type]);
      return source;
    }

    function controlCopy(k: Control, ...types: string[]): number {
      const source = controlSource(k, types);
      k.c.request(k.device, 'set_selection', [source]);
      return source;
    }

    it('shares transfers with wl_data_device and announces the current selection to background clients', async () => {
      const { host } = start();
      const focused = await clipClient(host, 1, RED);
      const setter = await controlClient(host, 2);
      const reader = await controlClient(host, 3);
      focused.c.events();
      assert.deepEqual(selections(setter.c.events(), setter.device), [null]);
      assert.deepEqual(selections(reader.c.events(), reader.device), [null]);

      const types = ['text/html', 'image/png'];
      const source = controlCopy(setter, ...types);
      await tick();
      const [coreOffer] = selections(focused.c.events(), focused.device);
      assert.deepEqual(coreOffer?.mimes, types);
      const events = reader.c.events();
      assert.deepEqual(events.filter((e) => e.id === reader.device || e.iface === OFFER).map((e) => e.name), [
        'data_offer', 'offer', 'offer', 'selection',
      ]);
      const [oldOffer] = selections(events, reader.device);
      assert.deepEqual(oldOffer?.mimes, types);
      const late = await controlClient(host, 4);
      assert.deepEqual(selections(late.c.events(), late.device).map((s) => s?.mimes), [types]);

      const html = paste(host, focused, coreOffer!.offer, 'text/html');
      assert.equal(await answer(host, setter, source, '<b>é</b>'), 'text/html');
      assert.equal(await html, '<b>é</b>');

      const coreSource = copy(focused, [UTF8]);
      await tick();
      assert.ok(setter.c.events().some((e) => e.id === source && e.name === 'cancelled'));
      assert.equal(await paste(host, reader, oldOffer!.offer, 'text/html'), '', 'the old offer is inert');
      assert.ok(!setter.c.events().some((e) => e.id === source && e.name === 'send'));
      const [newOffer] = selections(reader.c.events(), reader.device);
      assert.deepEqual(newOffer?.mimes, [UTF8]);
      const text = paste(host, reader, newOffer!.offer);
      assert.equal(await answer(host, focused, coreSource, 'from the window'), UTF8);
      assert.equal(await text, 'from the window');
      assert.equal(host.pipes.size, 0);
    });

    it('clears the selection on null, source destruction and disconnect', async () => {
      const { host, display } = start();
      const setter = await controlClient(host, 1);
      const reader = await controlClient(host, 2);
      reader.c.events();
      for (const clear of ['null', 'destroy', 'disconnect']) {
        const source = controlCopy(setter, UTF8);
        await tick();
        const [selected] = selections(reader.c.events(), reader.device);
        assert.deepEqual(selected?.mimes, [UTF8]);
        reader.c.request(selected!.offer, 'destroy');
        if (clear === 'null') setter.c.request(setter.device, 'set_selection', [0]);
        if (clear === 'destroy') setter.c.request(source, 'destroy');
        if (clear === 'disconnect') setter.c.conn.close();
        await tick();
        assert.deepEqual(selections(reader.c.events(), reader.device), [null], clear);
        assert.equal(await display.readClipboard(), null);
        if (clear === 'null') assert.ok(setter.c.events().some((e) => e.id === source && e.name === 'cancelled'));
      }
    });

    it('ignores the primary selection and keeps existing devices and sources after the manager is destroyed', async () => {
      const { host, display } = start();
      const k = await controlClient(host, 1);
      const source = controlSource(k, [UTF8]);
      k.c.request(k.manager, 'destroy');
      k.c.request(k.device, 'set_primary_selection', [source]);
      await tick();
      const events = k.c.events();
      assert.deepEqual(selections(events, k.device), [null], 'only the initial selection');
      assert.ok(!events.some((e) => e.name === 'primary_selection'));
      assert.equal(await display.readClipboard(), null);
      k.c.request(k.device, 'set_selection', [source]);
      await tick();
      assert.deepEqual(selections(k.c.events(), k.device).map((s) => s?.mimes), [[UTF8]], 'primary did not consume the source');
      k.c.request(k.device, 'destroy');
      await tick();
      assert.ok(k.c.events().some((e) => e.name === 'delete_id' && e.args[0] === k.device));
      display.writeClipboard('next');
      await tick();
      assert.ok(!k.c.events().some((e) => e.id === k.device));
      assert.equal(await display.readClipboard(), 'next');
    });

    for (const request of ['set_selection', 'offer']) {
      it(`rejects ${request} on an already used data control source`, async () => {
        const { host, display } = start();
        const k = await controlClient(host, 1);
        const src = controlCopy(k, UTF8);
        const on = request === 'offer' ? src : k.device;
        k.c.request(on, request, [request === 'offer' ? 'text/html' : src]);
        await tick();
        assert.deepEqual(k.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [on, 1]);
        assert.ok(k.c.conn.closed);
        assert.equal(await display.readClipboard(), null);
      });
    }

    it('makes page paste available without focus and sends page copy only from the focused process', async () => {
      const { host, display } = start({ width: 200, height: 200 });
      await clipClient(host, 1, RED);
      const background = await controlClient(host, 2);
      const sameProcess = await controlClient(host, 1);
      background.c.events();
      const page = attachPage(display, { width: 200, height: 200, scale: 1 }, true, null, true);
      try {
        page.fromPage({ type: 'paste', text: 'from the page' });
        let offer: number | undefined;
        await until(() => !!(offer = selections(background.c.events(), background.device)[0]?.offer), 'background client receives the page paste');
        assert.equal(await paste(host, background, offer!), 'from the page');

        const bg = controlCopy(background, UTF8);
        await tick();
        assert.ok(!background.c.events().some((e) => e.id === bg && e.name === 'send'), 'background selection does not trigger a page copy');
        const bgText = display.readClipboard();
        assert.equal(await answer(host, background, bg, 'inside the box'), UTF8);
        assert.equal(await bgText, 'inside the box');

        const src = controlCopy(sameProcess, 'text/html', UTF8);
        assert.equal(await answer(host, sameProcess, src, 'focused process'), UTF8);
        await until(() => page.toPage.some((m) => m.type === 'copy'), 'page receives the focused process selection');
        assert.deepEqual(page.toPage.filter((m) => m.type === 'copy'), [{ type: 'copy', text: 'focused process' }]);
      } finally {
        page.close();
        display.detach();
      }
    });

    it('drops only the device client that cannot hold a new offer', async () => {
      const { host, display } = start();
      const crowded = await controlClient(host, 1);
      const reader = await controlClient(host, 2);
      reader.c.events();
      const n = MAX_OBJECTS - crowded.c.kinds.size;
      for (let i = 0; i < n; i++) controlSource(crowded, []);
      await tick();
      assert.ok(!crowded.c.conn.closed);
      display.writeClipboard('for the remaining client');
      await tick();
      assert.deepEqual(crowded.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [1, 2]);
      assert.ok(crowded.c.conn.closed);
      const [selection] = selections(reader.c.events(), reader.device);
      assert.equal(await paste(host, reader, selection!.offer), 'for the remaining client');
    });
  });

  it('copies from one client and pastes into another; a new selection cancels the old source', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    assert.ok(GLOBALS.some(([name, version]) => name === 'wl_data_device_manager' && version === 3));
    const a = await clipClient(host, 1, RED);
    const b = await clipClient(host, 2, GREEN);
    a.c.events();
    b.c.events();
    const src = copy(b, [UTF8, 'text/html']);
    await tick();
    assert.deepEqual(selections(b.c.events(), b.device).map((s) => s?.mimes), [[UTF8, 'text/html']], 'the client with the keyboard hears of it at once');
    // a hears of it as it gets the keyboard, before it gets it.
    display.update(1, { focused: true });
    await tick();
    const ev = a.c.events();
    const [sel] = selections(ev, a.device);
    assert.deepEqual(sel?.mimes, [UTF8, 'text/html']);
    assert.ok(ev.findIndex((e) => e.id === a.device && e.name === 'selection') < ev.findIndex((e) => e.id === a.keyboard && e.name === 'enter'));
    const pasted = paste(host, a, sel!.offer);
    assert.equal(await answer(host, b, src, 'héllo'), UTF8);
    assert.equal(await pasted, 'héllo');
    copy(a, ['UTF8_STRING']);
    await tick();
    assert.ok(b.c.events().some((e) => e.id === src && e.name === 'cancelled'));
  });

  it('gives the embedder the selection\'s text and takes text from it, large too', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await clipClient(host, 1, RED);
    assert.equal(await display.readClipboard(), null, 'no selection');
    const src = copy(a, ['text/html', 'UTF8_STRING']);
    await tick();
    a.c.events();
    const big = `${'x'.repeat(1 << 20)}é`;
    const read = display.readClipboard();
    assert.equal(await answer(host, a, src, big), 'UTF8_STRING', 'a text type the source offers');
    assert.equal(await read, big);
    display.writeClipboard('from the host');
    await tick();
    const ev = a.c.events();
    assert.ok(ev.some((e) => e.id === src && e.name === 'cancelled'));
    const [sel] = selections(ev, a.device);
    assert.deepEqual(sel?.mimes, [UTF8, 'UTF8_STRING', 'text/plain', 'TEXT', 'STRING']);
    assert.equal(await paste(host, a, sel!.offer, 'TEXT'), 'from the host');
    assert.equal(await display.readClipboard(), 'from the host');
    display.writeClipboard(big);
    await tick();
    assert.equal(await paste(host, a, selections(a.c.events(), a.device)[0]!.offer), big);
    assert.throws(() => display.writeClipboard(5 as never), { errno: 22 });
  });

  it('has no text for an empty selection or one without a text type; takes the selection from the client with the keyboard only; refuses what the protocol does', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await clipClient(host, 1, RED);
    const b = await clipClient(host, 2, GREEN);
    copy(b, ['image/png']);
    await tick();
    assert.equal(await display.readClipboard(), null, 'no text type');
    b.c.request(b.device, 'set_selection', [0, 0]);
    await tick();
    assert.deepEqual(selections(b.c.events(), b.device).at(-1), null, 'cleared');
    assert.equal(await display.readClipboard(), null);
    // a has not the keyboard: its source is cancelled, the selection stays.
    const late = copy(a, [UTF8]);
    await tick();
    assert.ok(a.c.events().some((e) => e.id === late && e.name === 'cancelled'));
    assert.equal(await display.readClipboard(), null);
    // No drag and drop: the source is cancelled at once.
    const dnd = b.c.id('wl_data_source');
    b.c.request(b.manager, 'create_data_source', [dnd]);
    b.c.request(b.device, 'start_drag', [dnd, b.win.surface, 0, 0]);
    await tick();
    assert.ok(b.c.events().some((e) => e.id === dnd && e.name === 'cancelled'));
    // A source used again; finish on a selection's offer.
    b.c.request(b.device, 'set_selection', [dnd, 0]);
    await tick();
    assert.deepEqual(b.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [b.device, 1]);
    display.update(1, { focused: true });
    await tick();
    const [sel] = selections(a.c.events(), a.device);
    assert.equal(sel, null);
    const s2 = copy(a, [UTF8]);
    await tick();
    const [mine] = selections(a.c.events(), a.device);
    a.c.request(mine!.offer, 'finish');
    await tick();
    assert.deepEqual(a.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [mine!.offer, 0]);
    void s2;
  });

  it('does not hang on a client that goes midway, and lets go of every pipe', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await clipClient(host, 1, RED);
    const b = await clipClient(host, 2, GREEN);
    copy(b, [UTF8]);
    await tick();
    const read = display.readClipboard();
    await tick();
    b.c.conn.close();
    assert.equal(await read, '', 'what it wrote: nothing');
    await tick();
    // Gone, so is its selection: a (with the keyboard now) hears of none.
    assert.equal(display.windowList().length, 1);
    assert.deepEqual(selections(a.c.events(), a.device).at(-1), null);
    assert.equal(await display.readClipboard(), null);
    // The host's text to a client that does not read: the display lets go of its end.
    display.writeClipboard('unread');
    await tick();
    const [sel] = selections(a.c.events(), a.device);
    const { read: r, write: w } = host.pipe();
    host.release(r);
    a.c.request(sel!.offer, 'receive', [UTF8, w], [w]);
    for (let i = 0; i < 20 && host.pipes.size; i++) await tick();
    assert.equal(host.pipes.size, 0, 'every end of every pipe let go');
  });

  it('on a page with the clipboard: a client\'s copy goes to the page as text, the page\'s paste becomes the selection before the keys that follow it', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await clipClient(host, 1, RED);
    const p = attachPage(display, { width: 200, height: 200, scale: 1 }, true, null, true);
    try {
      const src = copy(a, ['text/html', UTF8]);
      assert.equal(await answer(host, a, src, 'copied'), UTF8);
      await until(() => p.toPage.some((m) => m.type === 'copy'), 'the copy on the page');
      assert.deepEqual(p.toPage.find((m) => m.type === 'copy'), { type: 'copy', text: 'copied' });
      a.c.events();
      p.fromPage({ type: 'paste', text: 'pasted' });
      p.fromPage({ type: 'input', events: [{ type: 'key', key: 'KeyV', pressed: true }] });
      let ev: Event[] = [];
      await until(() => (ev = ev.concat(a.c.events())).some((e) => e.name === 'key'), 'the key');
      const at = ev.findIndex((e) => e.id === a.device && e.name === 'selection');
      assert.ok(at >= 0 && at < ev.findIndex((e) => e.name === 'key'), 'the selection first, then the key');
      assert.equal(await paste(host, a, selections(ev, a.device)[0]!.offer), 'pasted');
    } finally {
      p.close();
      display.detach();
    }
    // Without the clipboard: no copy to the page (its source is not asked), no paste from it.
    const q = attachPage(display, { width: 200, height: 200, scale: 1 }, true, null, false);
    try {
      const src = copy(a, [UTF8]);
      q.fromPage({ type: 'paste', text: 'not taken' });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(!a.c.events().some((e) => e.id === src && e.name === 'send'));
      assert.ok(!q.toPage.some((m) => m.type === 'copy'));
      const read = display.readClipboard();
      await answer(host, a, src, 'still mine');
      assert.equal(await read, 'still mine');
    } finally {
      q.close();
      display.detach();
    }
  });
});

/** Binds global `iface` at `version` through the client's registry. */
function bindGlobal(c: TestClient, ids: Ids, iface: string, version = 1): number {
  const id = c.id(iface);
  c.request(ids.registry, 'bind', [c.globals.get(iface), iface, version, id]);
  return id;
}

/** A surface of the client's with a `w` × `h` buffer of one colour attached (the next commit shows it). */
function surfaceWith(c: TestClient, host: FakeHost, ids: Ids, w: number, h: number, bgra: number[]): { surface: number; buffer: number } {
  const surface = c.id('wl_surface');
  c.request(ids.compositor, 'create_surface', [surface]);
  const file = host.file(solid(w, h, bgra));
  const pool = c.id('wl_shm_pool');
  const buffer = c.id('wl_buffer');
  c.request(ids.shm, 'create_pool', [pool, file, w * h * 4], [file]);
  c.request(pool, 'create_buffer', [buffer, 0, w, h, w * 4, 0]);
  c.request(surface, 'attach', [buffer, 0, 0]);
  return { surface, buffer };
}

const RED = [0, 0, 255, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [255, 0, 0, 255];
/** The same, as a picture has them (R G B A). */
const RED_RGBA = [255, 0, 0, 255];
const GREEN_RGBA = [0, 255, 0, 255];
const BLUE_RGBA = [0, 0, 255, 255];

describe('display: sub-surfaces and cursors', () => {
  it('shows a sub-surface (wl_subcompositor) at its place over its parent, once the parent commits; order, desync, destroy', async () => {
    const { host, display } = start({ width: 32, height: 32 });
    const c = await connect(host);
    const ids = await c.setup();
    const sc = bindGlobal(c, ids, 'wl_subcompositor');
    const w = await c.window(host, ids, 10, 6, solid(10, 6, BLUE));
    const child = surfaceWith(c, host, ids, 4, 2, RED);
    const sub = c.id('wl_subsurface');
    c.request(sc, 'get_subsurface', [sub, child.surface, w.surface]);
    c.request(sub, 'set_position', [3, 2]);
    // Synchronized (the default): its commit waits for its parent's.
    c.request(child.surface, 'commit');
    await tick();
    let img = decodePng(await display.screenshot());
    assert.deepEqual(pixel(img, 4, 3), [0, 0, 255, 255], 'not before the parent commits');
    c.request(w.surface, 'commit');
    await tick();
    img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 3, 2), pixel(img, 6, 3), pixel(img, 7, 3), pixel(img, 2, 2)], [[255, 0, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255], [0, 0, 255, 255]]);
    assert.deepEqual([display.windowList()[0].width, display.windowList()[0].height], [10, 6], 'within the window');
    // Below its parent: hidden where they overlap.
    c.request(sub, 'place_below', [w.surface]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 4, 3), [0, 0, 255, 255]);
    c.request(sub, 'place_above', [w.surface]);
    // Desynchronized: its own commits show at once.
    c.request(sub, 'set_desync');
    const green = c.id('wl_buffer');
    const file = host.file(solid(4, 2, GREEN));
    const pool = c.id('wl_shm_pool');
    c.request(ids.shm, 'create_pool', [pool, file, 32], [file]);
    c.request(pool, 'create_buffer', [green, 0, 4, 2, 16, 0]);
    c.request(child.surface, 'attach', [green, 0, 0]);
    c.request(child.surface, 'commit');
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 4, 3), [0, 255, 0, 255]);
    // Out of its window: a sub-surface past the parent's edge widens the window's geometry.
    c.request(sub, 'set_position', [8, 5]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual([display.windowList()[0].width, display.windowList()[0].height], [12, 7]);
    // Its wl_subsurface gone: unmapped at once.
    c.request(sub, 'destroy');
    await tick();
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 9, 5), [0, 0, 255, 255]);
    assert.deepEqual(pixel(decodePng(await display.screenshot()), 11, 6), [0x20, 0x20, 0x20, 255]);
    assert.ok(!c.conn.closed);
  });

  it('sends the pointer to the sub-surface under it, unless its input region leaves it out', async () => {
    const { host, display } = start({ width: 32, height: 32 });
    const c = await connect(host);
    const ids = await c.setup();
    const sc = bindGlobal(c, ids, 'wl_subcompositor');
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const w = await c.window(host, ids, 10, 10, solid(10, 10, BLUE));
    const child = surfaceWith(c, host, ids, 4, 4, RED);
    const sub = c.id('wl_subsurface');
    c.request(sc, 'get_subsurface', [sub, child.surface, w.surface]);
    c.request(sub, 'set_position', [5, 5]);
    c.request(child.surface, 'commit');
    c.request(w.surface, 'commit');
    await tick();
    c.events();
    display.input([{ type: 'pointer', x: 6, y: 7 }]);
    await tick();
    assert.deepEqual(c.events().filter((e) => e.name === 'enter' && e.id === pointer).map((e) => e.args.slice(1)), [[child.surface, 1, 2]]);
    // An empty input region: the pointer goes through to the parent.
    const region = c.id('wl_region');
    c.request(ids.compositor, 'create_region', [region]);
    c.request(child.surface, 'set_input_region', [region]);
    c.request(region, 'destroy');
    c.request(child.surface, 'commit');
    c.request(w.surface, 'commit');
    await tick();
    display.input([{ type: 'pointer', x: 7, y: 7 }]);
    await tick();
    assert.deepEqual(c.events().filter((e) => e.name === 'enter' && e.id === pointer).map((e) => e.args.slice(1)), [[w.surface, 7, 7]]);
    // A region added and partly taken away.
    const r2 = c.id('wl_region');
    c.request(ids.compositor, 'create_region', [r2]);
    c.request(r2, 'add', [0, 0, 4, 4]);
    c.request(r2, 'subtract', [0, 0, 2, 4]);
    c.request(w.surface, 'set_input_region', [r2]);
    c.request(w.surface, 'commit');
    await tick();
    display.input([{ type: 'pointer', x: 1, y: 1 }, { type: 'pointer', x: 3, y: 1 }]);
    await tick();
    const seen = c.events().filter((e) => e.id === pointer && (e.name === 'enter' || e.name === 'leave')).map((e) => e.name);
    assert.deepEqual(seen, ['leave', 'enter'], 'off the window where taken away, on it where added');
  });

  it('refuses what wl_subcompositor and wl_subsurface do: a surface with a role, its own parent, a stranger to place by', async () => {
    const cases: [string, (c: TestClient, ids: Ids, sc: number, w: Win) => void, number, 'subcompositor' | 'subsurface'][] = [
      ['a window as a sub-surface', (c, ids, sc, w) => {
        const s = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.request(sc, 'get_subsurface', [c.id('wl_subsurface'), w.surface, s]);
      }, 0, 'subcompositor'],
      ['its own parent', (c, ids, sc) => {
        const s = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.request(sc, 'get_subsurface', [c.id('wl_subsurface'), s, s]);
      }, 1, 'subcompositor'],
      ['placed by a stranger', (c, ids, sc, w) => {
        const s = c.id('wl_surface');
        const other = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.request(ids.compositor, 'create_surface', [other]);
        const sub = c.id('wl_subsurface');
        c.request(sc, 'get_subsurface', [sub, s, w.surface]);
        c.request(sub, 'place_above', [other]);
      }, 0, 'subsurface'],
    ];
    for (const [what, act, code, on] of cases) {
      const { host } = start({ width: 16, height: 16 });
      const c = await connect(host);
      const ids = await c.setup();
      const sc = bindGlobal(c, ids, 'wl_subcompositor');
      const w = await c.window(host, ids, 4, 4, solid(4, 4, RED));
      c.events();
      act(c, ids, sc, w);
      await tick();
      const err = c.events().find((e) => e.name === 'error');
      assert.ok(err, `${what}: an error`);
      assert.equal(err.args[1], code, what);
      assert.equal(c.kinds.get(err.args[0] as number), `wl_${on}`, what);
      assert.ok(c.conn.closed, what);
    }
  });

  it('refuses sub-surfaces nested deeper than 64 in a chain, built from the top or the bottom; serves others after (K12)', async () => {
    for (const fromBelow of [false, true]) {
      const { host, display } = start({ width: 16, height: 16 });
      const c = await connect(host);
      const ids = await c.setup();
      const sc = bindGlobal(c, ids, 'wl_subcompositor');
      const w = await c.window(host, ids, 4, 4, solid(4, 4, RED));
      const surface = (): number => {
        const s = c.id('wl_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        return s;
      };
      const nest = (s: number, parent: number): void => c.request(sc, 'get_subsurface', [c.id('wl_subsurface'), s, parent]);
      /** `n` surfaces under `top`, each a sub-surface of the one before: the last. */
      const chain = (top: number, n: number): number => {
        for (let i = 0; i < n; i++) {
          const s = surface();
          nest(s, top);
          top = s;
        }
        return top;
      };
      if (fromBelow) {
        // 32 surfaces not under anything yet, then put under the window's 33: 65.
        const loose = surface();
        chain(loose, 31);
        const under = chain(w.surface, 32);
        await tick();
        assert.ok(!c.conn.closed);
        nest(loose, under);
      } else {
        // The window and 63 below it: as deep as it goes.
        const last = chain(w.surface, 63);
        await tick();
        assert.ok(!c.conn.closed, '64 in a chain');
        chain(last, 1);
      }
      await tick();
      const err = c.events().find((e) => e.name === 'error');
      assert.deepEqual([err?.args[0], err?.args[1]], [1, 2], 'wl_display.error no_memory');
      assert.ok(c.conn.closed);
      // Another client's window is shown, and listed.
      const d = await connect(host);
      await d.window(host, await d.setup(), 4, 4, solid(4, 4, BLUE));
      assert.equal(display.windowList().length, 1);
    }
  });

  it("drops a client whole even when one of its objects fails to go: the others go, the host hears it is gone (K12)", () => {
    const log: string[] = [];
    let gone = 0;
    const conn = { pid: 7, close: () => {}, receive: () => new Promise(() => {}), send: async () => {} } as unknown as ClientConnection;
    const client = new Client(conn, { release: () => {}, gone: () => gone++, log: (m) => log.push(m) });
    const surface = INTERFACES.get('wl_surface')!;
    const destroyed: number[] = [];
    for (const id of [2, 3, 4]) {
      client.create(id, surface, 1).onDestroy = () => {
        destroyed.push(id);
        if (id === 3) throw new RangeError('Maximum call stack size exceeded');
      };
    }
    client.drop();
    assert.deepEqual([destroyed, gone, log.length], [[4, 3, 2], 1, 1]);
  });

  it('on a page: a canvas for each surface of a window, in their order; each drawn', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const sc = bindGlobal(c, ids, 'wl_subcompositor');
    const w = await c.window(host, ids, 10, 6, solid(10, 6, BLUE));
    const p = attachPage(display, { width: 64, height: 48, scale: 1 });
    try {
      await until(() => p.draws().length === 1, 'the window drawn');
      p.fromPainter({ type: 'drawn', serial: p.draws()[0].serial });
      const child = surfaceWith(c, host, ids, 4, 2, RED);
      const sub = c.id('wl_subsurface');
      c.request(sc, 'get_subsurface', [sub, child.surface, w.surface]);
      c.request(sub, 'set_position', [3, 2]);
      c.request(child.surface, 'commit');
      c.request(w.surface, 'commit');
      const layouts = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout');
      await until(() => layouts().some((l) => l.windows[0]?.surfaces.length === 2) && p.draws().length === 2, 'the sub-surface laid out and drawn');
      const [main, top] = layouts().at(-1)!.windows[0].surfaces;
      assert.deepEqual([main.x, main.y, main.width, top.x, top.y, top.width, top.height], [0, 0, 10, 3, 2, 4, 2]);
      assert.deepEqual(p.draws().map((d) => d.surface), [main.id, top.id]);
      assert.deepEqual(p.draws()[1].pixels, solid(4, 2, RED));
      c.request(sub, 'place_below', [w.surface]);
      c.request(w.surface, 'commit');
      await until(() => layouts().at(-1)!.windows[0].surfaces[0].id === top.id, 'below its parent');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('tells the page the cursor: the client\'s image (wl_pointer.set_cursor), a shape (wp_cursor_shape_v1), none; not with a serial before its last enter', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const shapes = bindGlobal(c, ids, 'wp_cursor_shape_manager_v1');
    const device = c.id('wp_cursor_shape_device_v1');
    c.request(shapes, 'get_pointer', [device, pointer]);
    await c.window(host, ids, 10, 10, solid(10, 10, BLUE));
    const p = attachPage(display, { width: 64, height: 48, scale: 1 });
    try {
      const cursors = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'cursor' }> => m.type === 'cursor').map((m) => m.cursor);
      display.input([{ type: 'pointer', x: 40, y: 40 }, { type: 'pointer', x: 5, y: 5 }]);
      await tick();
      const enter = c.events().filter((e) => e.name === 'enter' && e.id === pointer).at(-1)!.args[0] as number;
      // An image: 2 × 2, half-transparent red premultiplied, its hotspot at (1, 0).
      const image = surfaceWith(c, host, ids, 2, 2, [0, 0, 128, 128]);
      c.request(pointer, 'set_cursor', [enter - 1, image.surface, 1, 0]);
      c.request(image.surface, 'commit');
      await tick();
      await tick();
      assert.deepEqual(cursors(), [], 'an old serial does nothing');
      c.request(pointer, 'set_cursor', [enter, image.surface, 1, 0]);
      await until(() => cursors().length === 1, 'the image');
      const img = cursors()[0] as Exclude<ScreenCursor, string>;
      assert.deepEqual([img.width, img.height, img.x, img.y, img.scale, [...img.rgba.subarray(0, 4)]], [2, 2, 1, 0, 1, [255, 0, 0, 128]]);
      // An attach's offset moves the hotspot back.
      c.request(image.surface, 'attach', [image.buffer, 1, 0]);
      c.request(image.surface, 'commit');
      await until(() => cursors().length === 2, 'the hotspot moved');
      assert.equal((cursors()[1] as Exclude<ScreenCursor, string>).x, 0);
      // A later event's serial (as a button's, which foot uses) is good too.
      c.request(device, 'set_shape', [enter + 1, 9]);
      await until(() => cursors().length === 3, 'a shape');
      assert.equal(cursors()[2], 'text');
      c.request(pointer, 'set_cursor', [enter, 0, 0, 0]);
      await until(() => cursors().length === 4, 'hidden');
      assert.equal(cursors()[3], 'none');
      // Off the client's surfaces: the default.
      display.input([{ type: 'pointer', x: 50, y: 40 }]);
      await until(() => cursors().length === 5, 'the default again');
      assert.equal(cursors()[4], 'default');
      c.request(device, 'set_shape', [enter, 35]);
      await tick();
      assert.deepEqual(c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [device, 1], 'a shape version 1 has not');
    } finally {
      p.close();
      display.detach();
    }
  });
  it('sends no cursor image over 256 pixels a side (browsers show none that large): the default instead', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    await c.window(host, ids, 10, 10, solid(10, 10, BLUE));
    const p = attachPage(display, { width: 64, height: 48, scale: 1 });
    try {
      const cursors = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'cursor' }> => m.type === 'cursor').map((m) => m.cursor);
      display.input([{ type: 'pointer', x: 40, y: 40 }, { type: 'pointer', x: 5, y: 5 }]);
      await tick();
      const enter = c.events().filter((e) => e.name === 'enter' && e.id === pointer).at(-1)!.args[0] as number;
      const image = async (width: number) => {
        const s = surfaceWith(c, host, ids, width, 1, RED);
        // The role first, with a serial too old to count; then the image, committed.
        c.request(pointer, 'set_cursor', [enter - 1, s.surface, 0, 0]);
        c.request(s.surface, 'commit');
        await tick();
        c.request(pointer, 'set_cursor', [enter, s.surface, 0, 0]);
      };
      await image(256);
      await until(() => cursors().length === 1, 'the image');
      assert.equal((cursors()[0] as Exclude<ScreenCursor, string>).width, 256);
      await image(257);
      await until(() => cursors().length === 2, 'the default');
      assert.equal(cursors()[1], 'default');
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: where the positioner puts a popup', () => {
  const area = { x: 0, y: 0, width: 200, height: 100 };
  const rules = (r: Partial<Rules> & { anchorRect: Rules['anchorRect'] }): Rules => ({ ...newRules(), width: 50, height: 30, ...r });
  const at = (r: Rules, a = area): number[] => {
    const p = place(r, a);
    return [p.x, p.y, p.width, p.height];
  };
  const [TOP, BOTTOM, LEFT, RIGHT, TOP_LEFT, BOTTOM_LEFT, TOP_RIGHT, BOTTOM_RIGHT] = [1, 2, 3, 4, 5, 6, 7, 8];

  it('goes from the anchor point the way of its gravity, then by the offset', () => {
    const rect = { x: 10, y: 10, width: 20, height: 10 };
    // The anchor point: a corner, the middle of an edge, the middle of the rectangle.
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: BOTTOM_LEFT, gravity: BOTTOM_RIGHT })), [10, 20, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: TOP_RIGHT, gravity: BOTTOM_RIGHT })), [30, 10, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: BOTTOM, gravity: BOTTOM_RIGHT })), [20, 20, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: RIGHT, gravity: BOTTOM_RIGHT })), [30, 15, 50, 30]);
    // The gravity: centred on an axis without one.
    assert.deepEqual(at(rules({ anchorRect: rect })), [-5, 0, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: TOP, gravity: TOP })), [-5, -20, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: LEFT, gravity: LEFT })), [-40, 0, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: TOP_LEFT, gravity: TOP_LEFT })), [-40, -20, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: BOTTOM_RIGHT, gravity: BOTTOM })), [5, 20, 50, 30]);
    // The offset; a point for an anchor rectangle.
    assert.deepEqual(at(rules({ anchorRect: rect, anchor: BOTTOM_LEFT, gravity: BOTTOM_RIGHT, offsetX: 3, offsetY: 4 })), [13, 24, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: { x: 7, y: 8, width: 0, height: 0 }, gravity: BOTTOM_RIGHT })), [7, 8, 50, 30]);
    // Constrained but allowed no adjustment: where the rules put it.
    assert.deepEqual(at(rules({ anchorRect: { x: 190, y: 90, width: 10, height: 10 }, anchor: BOTTOM_RIGHT, gravity: BOTTOM_RIGHT })), [200, 100, 50, 30]);
  });

  it('flips on a constrained axis when that makes it fit, else stays', () => {
    const flip = ADJUST.flipX | ADJUST.flipY;
    assert.deepEqual(at(rules({ anchorRect: { x: 180, y: 10, width: 10, height: 10 }, anchor: TOP_RIGHT, gravity: BOTTOM_RIGHT, adjust: flip })), [130, 10, 50, 30]);
    assert.deepEqual(at(rules({ anchorRect: { x: 10, y: 80, width: 20, height: 10 }, anchor: BOTTOM, gravity: BOTTOM, width: 40, adjust: flip })), [0, 50, 40, 30]);
    // Flipped, still constrained: as it was.
    assert.deepEqual(at(rules({ anchorRect: { x: 30, y: 0, width: 10, height: 10 }, anchor: RIGHT, gravity: RIGHT, adjust: flip }), { x: 0, y: 0, width: 60, height: 100 }), [40, -10, 50, 30]);
    // The offset is not flipped.
    assert.deepEqual(at(rules({ anchorRect: { x: 180, y: 10, width: 10, height: 10 }, anchor: TOP_RIGHT, gravity: BOTTOM_RIGHT, offsetX: 5, adjust: flip })), [135, 10, 50, 30]);
  });

  it('slides towards its gravity, then back, as far as the area lets it; resizes what still does not fit', () => {
    const slide = ADJUST.slideX | ADJUST.slideY;
    assert.deepEqual(at(rules({ anchorRect: { x: 190, y: 0, width: 10, height: 10 }, anchor: TOP_RIGHT, gravity: BOTTOM_RIGHT, height: 20, adjust: slide })), [150, 0, 50, 20]);
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 0, width: 10, height: 10 }, anchor: TOP_LEFT, gravity: BOTTOM_LEFT, height: 20, adjust: slide })), [0, 0, 50, 20]);
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 0, width: 10, height: 10 }, adjust: slide })), [0, 0, 50, 30], 'no gravity: as towards the end');
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 90, width: 10, height: 10 }, anchor: BOTTOM_LEFT, gravity: TOP_RIGHT, adjust: slide })), [0, 70, 50, 30]);
    // Wider than the area: the edge its gravity leaves from stays in.
    const wide = rules({ anchorRect: { x: 0, y: 0, width: 10, height: 10 }, anchor: TOP_LEFT, gravity: BOTTOM_RIGHT, width: 250, height: 20, adjust: slide });
    assert.deepEqual(at(wide), [0, 0, 250, 20]);
    assert.deepEqual(at({ ...wide, adjust: slide | ADJUST.resizeX }), [0, 0, 200, 20]);
    // Resized: cut to the area; not at all if none of it is in.
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 70, width: 10, height: 10 }, anchor: BOTTOM_LEFT, gravity: BOTTOM_RIGHT, height: 40, adjust: ADJUST.resizeY })), [0, 80, 50, 20]);
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 90, width: 10, height: 10 }, anchor: BOTTOM_LEFT, gravity: BOTTOM_RIGHT, height: 40, adjust: ADJUST.resizeY })), [0, 100, 50, 40]);
    // Flip first, then slide: in the corner, both flipped.
    const all = ADJUST.flipX | ADJUST.flipY | slide;
    assert.deepEqual(at(rules({ anchorRect: { x: 190, y: 90, width: 10, height: 10 }, anchor: BOTTOM_RIGHT, gravity: BOTTOM_RIGHT, adjust: all })), [140, 60, 50, 30]);
    // An area that does not start at 0 (the parent is not at the output's corner).
    assert.deepEqual(at(rules({ anchorRect: { x: 0, y: 0, width: 10, height: 10 }, anchor: TOP_LEFT, gravity: BOTTOM_LEFT, height: 20, adjust: slide }), { x: -20, y: -5, width: 200, height: 100 }), [-20, 0, 50, 20]);
  });
});

describe('display: popups (xdg_popup)', () => {
  /** A positioner with `size` and these rules. */
  function positioner(c: TestClient, wm: number, size: [number, number], r: { rect: [number, number, number, number]; anchor?: number; gravity?: number; adjust?: number; offset?: [number, number]; reactive?: boolean }): number {
    const p = c.id('xdg_positioner');
    c.request(wm, 'create_positioner', [p]);
    c.request(p, 'set_size', size);
    c.request(p, 'set_anchor_rect', r.rect);
    if (r.anchor) c.request(p, 'set_anchor', [r.anchor]);
    if (r.gravity) c.request(p, 'set_gravity', [r.gravity]);
    if (r.adjust) c.request(p, 'set_constraint_adjustment', [r.adjust]);
    if (r.offset) c.request(p, 'set_offset', r.offset);
    if (r.reactive) c.request(p, 'set_reactive');
    return p;
  }

  /**
   * A popup of xdg_surface `parent`, `w` × `h` of one colour, by the rules given (anchor top left, gravity bottom right
   * unless said): made, given `grab`'s serial if any, committed, configured, acked and drawn. Its objects, and the
   * popup's configure (x, y, width, height) or undefined if none came.
   */
  async function popup(c: TestClient, host: FakeHost, ids: Ids, wm: number, parent: number | null, w: number, h: number, bgra: number[], r: Parameters<typeof positioner>[3], grab?: number) {
    const pos = positioner(c, wm, [w, h], { anchor: 5, gravity: 8, ...r });
    const surface = c.id('wl_surface');
    const xdg = c.id('xdg_surface');
    const pop = c.id('xdg_popup');
    c.request(ids.compositor, 'create_surface', [surface]);
    c.request(wm, 'get_xdg_surface', [xdg, surface]);
    c.request(xdg, 'get_popup', [pop, parent ?? 0, pos]);
    if (grab !== undefined) c.request(pop, 'grab', [ids.seat, grab]);
    c.request(surface, 'commit');
    await tick();
    const ev = c.events();
    const cf = ev.find((e) => e.id === pop && e.name === 'configure')?.args as number[] | undefined;
    const serial = ev.find((e) => e.id === xdg && e.name === 'configure')?.args[0];
    if (serial !== undefined && !ev.some((e) => e.id === pop && e.name === 'popup_done')) {
      c.request(xdg, 'ack_configure', [serial]);
      const file = host.file(solid(w, h, bgra));
      const pool = c.id('wl_shm_pool');
      const buffer = c.id('wl_buffer');
      c.request(ids.shm, 'create_pool', [pool, file, w * h * 4], [file]);
      c.request(pool, 'create_buffer', [buffer, 0, w, h, w * 4, 0]);
      c.request(surface, 'attach', [buffer, 0, 0]);
      c.request(surface, 'commit');
      await tick();
    }
    return { surface, xdg, popup: pop, positioner: pos, configure: cf, events: ev };
  }

  /** A client with a pointer and a keyboard, and a 100 × 60 red window at 0, 0 of a 200 × 100 output. */
  async function withWindow(options: DisplayOptions = { width: 200, height: 100 }) {
    const { host, display } = start(options);
    const c = await connect(host);
    const ids = await c.setup();
    const wm = bindGlobal(c, ids, 'xdg_wm_base', 3);
    const pointer = c.id('wl_pointer');
    const keyboard = c.id('wl_keyboard');
    c.request(ids.seat, 'get_pointer', [pointer]);
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    const w = await c.window(host, ids, 100, 60, solid(100, 60, RED));
    c.events();
    return { host, display, c, ids, wm, pointer, keyboard, w };
  }

  /** The serial of the button event a press at (x, y) sends; the button is released after. */
  async function click(display: Display, c: TestClient, x: number, y: number): Promise<{ press: number | undefined; events: Event[] }> {
    display.input([{ type: 'pointer', x, y }, { type: 'button', pressed: true }]);
    await tick();
    const ev = c.events();
    display.input([{ type: 'button', pressed: false }]);
    await tick();
    const events = [...ev, ...c.events()];
    return { press: ev.find((e) => e.name === 'button' && e.args[3] === 1)?.args[0] as number | undefined, events };
  }

  it('places a popup by its positioner and shows it over its parent: on no list of windows, in its parent\'s element on a page', async () => {
    const { host, display, c, ids, wm, w } = await withWindow();
    const a = await popup(c, host, ids, wm, w.xdg, 40, 20, GREEN, { rect: [10, 10, 1, 1] });
    assert.deepEqual(a.configure, [10, 10, 40, 20]);
    let img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 10, 10), pixel(img, 49, 29), pixel(img, 50, 30), pixel(img, 9, 9)], [GREEN_RGBA, GREEN_RGBA, RED_RGBA, RED_RGBA]);
    // Past the parent's edge: the window is as it was.
    const b = await popup(c, host, ids, wm, w.xdg, 40, 20, BLUE, { rect: [90, 50, 1, 1] });
    assert.deepEqual(b.configure, [90, 50, 40, 20]);
    assert.deepEqual(display.windowList().map((x) => [x.id, x.x, x.y, x.width, x.height]), [[1, 0, 0, 100, 60]]);
    img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 120, 65), pixel(img, 95, 55)], [BLUE_RGBA, BLUE_RGBA]);
    // In the picture of its window, within the window's geometry.
    assert.deepEqual(pixel(decodePng(await display.screenshot({ window: 1 })), 95, 55), BLUE_RGBA);
    // The pointer lands on it (the topmost surface there).
    display.input([{ type: 'pointer', x: 20, y: 15 }]);
    await tick();
    assert.deepEqual(c.events().filter((e) => e.name === 'enter' && e.iface === 'wl_pointer').map((e) => [e.args[1], e.args[2], e.args[3]]), [[a.surface, 10, 5]]);
    // On a page: the window's element has the popups' canvases, where they are relative to it; no frame of their own.
    const p = attachPage(display, { width: 200, height: 100, scale: 1 }, true, SHELL);
    try {
      await until(() => p.draws().length === 3, 'the window and its popups drawn');
      const layout = p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)!;
      assert.equal(layout.windows.length, 1);
      const win = layout.windows[0];
      assert.deepEqual(win.surfaces.map((s) => [s.x, s.y, s.width, s.height]), [[0, 0, 100, 60], [10, 10, 40, 20], [90, 50, 40, 20]]);
      // Moved with its window.
      display.update(1, { x: 20, y: 40 });
      await until(() => p.toPage.filter((m) => m.type === 'layout').length > 1, 'the new layout');
      img = decodePng(await display.screenshot());
      assert.deepEqual(pixel(img, 30, 50), GREEN_RGBA);
    } finally {
      p.close();
      display.detach();
    }
    assert.ok(!c.conn.closed);
  });

  it('with a grab: has the keyboard while its parent stays activated; a press outside the client dismisses the popups, topmost first, and goes nowhere', async () => {
    const { host, display, c, ids, wm, keyboard, w } = await withWindow();
    // Another client's window, below on the right.
    const d = await connect(host, 8);
    const dIds = await d.setup();
    const dp = d.id('wl_pointer');
    d.request(dIds.seat, 'get_pointer', [dp]);
    await d.window(host, dIds, 60, 40, solid(60, 40, BLUE));
    display.update(2, { x: 140, y: 60 });
    display.update(1, { focused: true });
    await tick();
    c.events();
    d.events();
    // A press on the window, and a popup grabbing with its serial.
    const { press } = await click(display, c, 5, 5);
    assert.ok(press);
    const a = await popup(c, host, ids, wm, w.xdg, 40, 30, GREEN, { rect: [10, 10, 1, 1] }, press);
    let ev = a.events.concat(c.events());
    assert.ok(!ev.some((e) => e.name === 'popup_done'));
    assert.deepEqual(ev.filter((e) => e.id === keyboard && (e.name === 'enter' || e.name === 'leave')).map((e) => [e.name, e.args[1]]), [['leave', w.surface], ['enter', a.surface]]);
    assert.ok(!configures(ev, w.top, w.xdg).some((x) => !x.states.includes(STATE.activated)), 'its parent stays activated');
    assert.equal(display.windowList().find((x) => x.id === 1)!.focused, true);
    // A press on the popup, and a nested popup grabbing with it.
    const inner = await click(display, c, 20, 20);
    assert.ok(inner.events.some((e) => e.name === 'button' && e.args[3] === 1), 'the press on the popup went to it');
    const b = await popup(c, host, ids, wm, a.xdg, 30, 20, BLUE, { rect: [20, 5, 1, 1] }, inner.press);
    ev = b.events.concat(c.events());
    assert.deepEqual(ev.filter((e) => e.id === keyboard && (e.name === 'enter' || e.name === 'leave')).map((e) => [e.name, e.args[1]]), [['leave', a.surface], ['enter', b.surface]]);
    // Keys go to the topmost.
    display.input([{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }]);
    await tick();
    assert.equal(c.events().filter((e) => e.name === 'key').length, 2);
    // A press on the parent (the client's own surface) goes to it as usual; the popups stay.
    const own = await click(display, c, 90, 50);
    assert.ok(own.events.some((e) => e.name === 'button' && e.args[3] === 1));
    assert.ok(!own.events.some((e) => e.name === 'popup_done'));
    // Over the other client's window: no pointer for it.
    display.input([{ type: 'pointer', x: 170, y: 80 }]);
    await tick();
    assert.ok(!d.events().some((e) => e.name === 'enter'), 'no enter for another client during the grab');
    // A press there: both dismissed, topmost first, and the press goes to no one.
    const outside = await click(display, c, 170, 80);
    assert.deepEqual(outside.events.filter((e) => e.name === 'popup_done').map((e) => e.id), [b.popup, a.popup]);
    assert.ok(!outside.events.some((e) => e.name === 'button'));
    assert.ok(!d.events().some((e) => e.name === 'button'), 'the press that dismissed went to no one');
    assert.deepEqual(outside.events.filter((e) => e.id === keyboard && e.name === 'enter').map((e) => e.args[1]), [w.surface], 'the keyboard back to the parent');
    let img = decodePng(await display.screenshot());
    assert.deepEqual(pixel(img, 20, 20), RED_RGBA, 'unmapped');
    // The client destroys them in either order once dismissed.
    c.request(a.popup, 'destroy');
    c.request(b.popup, 'destroy');
    await tick();
    assert.ok(!c.conn.closed);
    // A grab with a serial that is not of the client's last press: denied, dismissed at once.
    const late = await popup(c, host, ids, wm, w.xdg, 10, 10, GREEN, { rect: [1, 1, 1, 1] }, 12345);
    assert.ok(late.events.some((e) => e.id === late.popup && e.name === 'popup_done'));
    img = decodePng(await display.screenshot());
    assert.deepEqual(pixel(img, 2, 2), RED_RGBA);
  });

  it('dismisses the grabbing popups at a press outside also while another button is held (pressed where no surface was)', async () => {
    const { host, display, c, ids, wm, w } = await withWindow();
    display.input([{ type: 'pointer', x: 150, y: 80 }, { type: 'button', button: 'right', pressed: true }]);
    const { press } = await click(display, c, 5, 5);
    assert.ok(press, 'the press on the window went to it');
    const a = await popup(c, host, ids, wm, w.xdg, 20, 10, GREEN, { rect: [5, 5, 1, 1] }, press);
    assert.ok(!a.events.some((e) => e.name === 'popup_done'));
    const outside = await click(display, c, 150, 80);
    assert.deepEqual(outside.events.filter((e) => e.name === 'popup_done').map((e) => e.id), [a.popup]);
    assert.ok(!outside.events.some((e) => e.name === 'button'));
    // Up again, the pointer is on the window once more.
    display.input([{ type: 'pointer', x: 10, y: 10 }, { type: 'button', button: 'right', pressed: false }]);
    await tick();
    assert.ok(c.events().some((e) => e.name === 'enter' && e.args[1] === w.surface));
  });

  it('dismisses the popups of a window minimized or unmapped, and those on a dismissed popup; not those of others', async () => {
    const { host, display, c, ids, wm, w } = await withWindow();
    const a = await popup(c, host, ids, wm, w.xdg, 20, 10, GREEN, { rect: [5, 5, 1, 1] });
    const b = await popup(c, host, ids, wm, a.xdg, 10, 5, BLUE, { rect: [1, 1, 1, 1] });
    display.update(1, { state: 'minimized' });
    await tick();
    assert.deepEqual(c.events().filter((e) => e.name === 'popup_done').map((e) => e.id), [b.popup, a.popup]);
    display.update(1, { focused: true });
    for (const p of [b, a]) c.request(p.popup, 'destroy');
    const t = await popup(c, host, ids, wm, w.xdg, 20, 10, GREEN, { rect: [5, 5, 1, 1] });
    // The parent unmapped (a null buffer committed).
    c.request(w.surface, 'attach', [0, 0, 0]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(c.events().filter((e) => e.name === 'popup_done').map((e) => e.id), [t.popup]);
    assert.ok(!c.conn.closed);
  });

  it('refuses what the protocol forbids: an incomplete positioner, bad input, grabs that cannot be, popups out of order, no parent', async () => {
    const cases: [string, (env: Awaited<ReturnType<typeof withWindow>>) => Promise<number>, number | 'wm'][] = [
      ['an incomplete positioner', async ({ c, ids, wm, w }) => {
        const p = c.id('xdg_positioner');
        c.request(wm, 'create_positioner', [p]);
        c.request(p, 'set_size', [10, 10]);
        const s = c.id('wl_surface');
        const x = c.id('xdg_surface');
        c.request(ids.compositor, 'create_surface', [s]);
        c.request(wm, 'get_xdg_surface', [x, s]);
        c.request(x, 'get_popup', [c.id('xdg_popup'), w.xdg, p]);
        return 5;
      }, 'wm'],
      ['a size of 0', async ({ c, wm }) => {
        const p = c.id('xdg_positioner');
        c.request(wm, 'create_positioner', [p]);
        c.request(p, 'set_size', [0, 5]);
        return 0;
      }, 0],
      ['a gravity not in the enum', async ({ c, wm }) => {
        const p = c.id('xdg_positioner');
        c.request(wm, 'create_positioner', [p]);
        c.request(p, 'set_gravity', [9]);
        return 0;
      }, 0],
      ['a negative anchor rectangle', async ({ c, wm }) => {
        const p = c.id('xdg_positioner');
        c.request(wm, 'create_positioner', [p]);
        c.request(p, 'set_anchor_rect', [0, 0, -1, 4]);
        return 0;
      }, 0],
      ['a grab once mapped', async ({ host, c, ids, wm, w }) => {
        const a = await popup(c, host, ids, wm, w.xdg, 10, 10, GREEN, { rect: [1, 1, 1, 1] });
        c.request(a.popup, 'grab', [ids.seat, 1]);
        return 0;
      }, 0],
      ['a grab on a popup that has none', async ({ host, c, ids, wm, w }) => {
        const a = await popup(c, host, ids, wm, w.xdg, 10, 10, GREEN, { rect: [1, 1, 1, 1] });
        await popup(c, host, ids, wm, a.xdg, 5, 5, BLUE, { rect: [1, 1, 1, 1] }, 1);
        return 0;
      }, 0],
      ['a popup destroyed under a shown one', async ({ host, c, ids, wm, w }) => {
        const a = await popup(c, host, ids, wm, w.xdg, 10, 10, GREEN, { rect: [1, 1, 1, 1] });
        await popup(c, host, ids, wm, a.xdg, 5, 5, BLUE, { rect: [1, 1, 1, 1] });
        c.request(a.popup, 'destroy');
        return 2;
      }, 'wm'],
      ['a grabbing popup mapped on one that is not the topmost', async ({ host, display, c, ids, wm, w }) => {
        const first = (await click(display, c, 5, 5)).press;
        const a = await popup(c, host, ids, wm, w.xdg, 40, 40, GREEN, { rect: [1, 1, 1, 1] }, first);
        const second = (await click(display, c, 10, 10)).press;
        await popup(c, host, ids, wm, a.xdg, 10, 10, BLUE, { rect: [1, 1, 1, 1] }, second);
        const third = (await click(display, c, 12, 12)).press;
        await popup(c, host, ids, wm, a.xdg, 10, 10, BLUE, { rect: [20, 20, 1, 1] }, third);
        return 2;
      }, 'wm'],
      ['no parent', async ({ host, c, ids, wm }) => (await popup(c, host, ids, wm, null, 10, 10, GREEN, { rect: [1, 1, 1, 1] }), 3), 'wm'],
      ['a popup of a toplevel', async ({ c, wm, w }) => {
        c.request(w.xdg, 'get_popup', [c.id('xdg_popup'), w.xdg, positioner(c, wm, [5, 5], { rect: [0, 0, 1, 1] })]);
        return 2;
      }, -1],
    ];
    for (const [what, act, on] of cases) {
      const env = await withWindow();
      const { c, wm, w } = env;
      // Every event, also those the helpers read.
      const all: Event[] = [];
      const read = c.events.bind(c);
      c.events = () => {
        const ev = read();
        all.push(...ev);
        return ev;
      };
      const code = await act(env);
      await tick();
      await tick();
      c.events();
      const error = all.find((e) => e.name === 'error');
      assert.ok(error, `${what}: an error`);
      assert.equal(error.args[1], code, `${what}: ${error.args[2]}`);
      if (on === 'wm') assert.equal(error.args[0], wm, `${what}: on xdg_wm_base`);
      if (on === -1) assert.equal(error.args[0], w.xdg, `${what}: on the xdg_surface`);
      assert.ok(c.conn.closed, what);
    }
  });

  it('repositions (version 3): repositioned with its token, then a configure; a reactive popup follows its moving parent', async () => {
    const { host, display, c, ids, wm, w } = await withWindow();
    const a = await popup(c, host, ids, wm, w.xdg, 40, 20, GREEN, { rect: [50, 10, 1, 1], adjust: ADJUST.slideX, reactive: true });
    assert.deepEqual(a.configure, [50, 10, 40, 20]);
    // The parent moved right: the popup would leave the output (200 wide), and slides back in.
    display.update(1, { x: 140 });
    await tick();
    let ev = c.events();
    const cf = ev.find((e) => e.id === a.popup && e.name === 'configure')?.args;
    assert.deepEqual(cf, [20, 10, 40, 20]);
    const serial = ev.find((e) => e.id === a.xdg && e.name === 'configure')!.args[0];
    // Not there until the client commits the configure that said so.
    let img = decodePng(await display.screenshot());
    assert.deepEqual(pixel(img, 195, 15), GREEN_RGBA, 'still where it was (cut by the output)');
    c.request(a.xdg, 'ack_configure', [serial]);
    c.request(a.surface, 'commit');
    await tick();
    img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 160, 15), pixel(img, 199, 29)], [GREEN_RGBA, GREEN_RGBA]);
    // reposition: repositioned, configure, xdg_surface.configure, in that order.
    const pos = positioner(c, wm, [30, 10], { rect: [0, 0, 1, 1], anchor: 5, gravity: 8, offset: [2, 40] });
    c.request(a.popup, 'reposition', [pos, 77]);
    await tick();
    ev = c.events();
    assert.deepEqual(ev.map((e) => `${e.iface}.${e.name}(${e.iface === 'xdg_surface' ? '' : e.args.join(',')})`), ['xdg_popup.repositioned(77)', 'xdg_popup.configure(2,40,30,10)', 'xdg_surface.configure()']);
    // A version-1 popup has no reposition.
    assert.equal(INTERFACES.get('xdg_popup')!.requests.find((m) => m.name === 'reposition')!.since, 3);
    assert.ok(!c.conn.closed);
  });
});

describe('display: fractional scales (wp_fractional_scale_v1, wp_viewporter)', () => {
  /** `w` × `h` BGRA pixels, the left half red and the right green (the halves split at `split`). */
  function halves(w: number, h: number, split = Math.floor(w / 2)): Uint8Array {
    const out = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out.set(x < split ? RED : GREEN, (y * w + x) * 4);
    return out;
  }

  /** wl_output's scale, as the client was told it on binding. */
  const outputScale = (ev: Event[]): number => ev.filter((e) => e.iface === 'wl_output' && e.name === 'scale').at(-1)!.args[0] as number;

  it('takes scales in 120ths from 1 to 4 (the page\'s, or enable()\'s); clients without fractional scaling are told it rounded', () => {
    for (const scale of [1.25, 1.5, 1.75, 1.1, 2, 4]) assert.equal(new Display(new FakeHost(), { scale }).scale, scale);
    for (const scale of [1.3333, 0.5, 4.5, Number.NaN, '1.5']) assert.throws(() => new Display(new FakeHost(), { scale: scale as number }), { errno: 22 }, String(scale));
  });

  it('draws a client\'s buffer at the scale one for one (its viewport the units, its preferred scale the output\'s); a client at a whole scale is scaled', async () => {
    const { host, display } = start({ width: 300, height: 150, scale: 1.5 });
    const c = await connect(host);
    const ids = await c.setup();
    assert.equal(outputScale(c.events()), 2, 'wl_output: 1.5 rounded');
    const viewporter = bindGlobal(c, ids, 'wp_viewporter');
    const fm = bindGlobal(c, ids, 'wp_fractional_scale_manager_v1');
    const w = await c.window(host, ids, 30, 15, halves(30, 15));
    const fs = c.id('wp_fractional_scale_v1');
    c.request(fm, 'get_fractional_scale', [fs, w.surface]);
    const vp = c.id('wp_viewport');
    c.request(viewporter, 'get_viewport', [vp, w.surface]);
    c.request(vp, 'set_destination', [20, 10]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(c.events().filter((e) => e.id === fs).map((e) => e.args[0]), [180]);
    // 20 × 10 units: 30 × 15 pixels at 1.5, the buffer's own.
    assert.deepEqual(display.windowList().map((x) => [x.x, x.y, x.width, x.height]), [[0, 0, 30, 15]]);
    let img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 14, 7), pixel(img, 15, 7), pixel(img, 29, 14), pixel(img, 30, 7)], [RED_RGBA, GREEN_RGBA, GREEN_RGBA, [0x20, 0x20, 0x20, 255]]);
    // A client at scale 2 (wl_output's): its 40 × 20 buffer is 20 × 10 units, 30 × 15 pixels; at 32 units, 48 pixels.
    const legacy = await c.window(host, ids, 40, 20, halves(40, 20), { scale: 2 });
    assert.deepEqual(display.windowList().map((x) => [x.x, x.y, x.width, x.height])[1], [48, 48, 30, 15]);
    img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 48 + 14, 50), pixel(img, 48 + 15, 50), pixel(img, 48 + 29, 50)], [RED_RGBA, GREEN_RGBA, GREEN_RGBA]);
    // On a page at 1.25: the new scale for the client that asks; the canvases' pixels (its buffer's, one for one where the client draws at the scale).
    const p = attachPage(display, { width: 250, height: 125, scale: 1.25 });
    try {
      await tick();
      const ev = c.events();
      assert.deepEqual(ev.filter((e) => e.id === fs).map((e) => e.args[0]), [150]);
      assert.equal(outputScale(ev), 1, 'wl_output: 1.25 rounded');
      await until(() => p.toPage.some((m) => m.type === 'layout'), 'a layout');
      const layout = p.toPage.find((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout')!;
      assert.deepEqual(layout.windows.map((x) => x.surfaces.map((s) => [s.width, s.height, s.pw, s.ph])), [[[20, 10, 30, 15]], [[20, 10, 40, 20]]]);
      void legacy;
    } finally {
      p.close();
      display.detach();
    }
  });

  it('crops to wp_viewport\'s source and scales it to the destination, on the page too', async () => {
    const { host, display } = start({ width: 60, height: 30, scale: 1 });
    const c = await connect(host);
    const ids = await c.setup();
    const viewporter = bindGlobal(c, ids, 'wp_viewporter');
    // Red up to column 12 of 30: the source from column 10, 5 columns, is 2 red and 3 green, shown 15 units wide.
    const w = await c.window(host, ids, 30, 15, halves(30, 15, 12));
    const vp = c.id('wp_viewport');
    c.request(viewporter, 'get_viewport', [vp, w.surface]);
    c.request(vp, 'set_source', [10, 2, 5, 4]);
    c.request(vp, 'set_destination', [15, 8]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height]), [[15, 8]]);
    const img = decodePng(await display.screenshot());
    assert.deepEqual([pixel(img, 5, 4), pixel(img, 6, 4), pixel(img, 14, 7), pixel(img, 15, 4)], [RED_RGBA, GREEN_RGBA, GREEN_RGBA, [0x20, 0x20, 0x20, 255]]);
    // The source alone (whole units): cropped, not scaled.
    c.request(vp, 'set_destination', [-1, -1]);
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height]), [[5, 4]]);
    const p = attachPage(display, { width: 60, height: 30, scale: 1 });
    try {
      await until(() => p.draws().length === 1, 'drawn');
      assert.deepEqual(p.draws()[0].crop, { x: 10, y: 2, width: 5, height: 4 });
      await until(() => p.toPage.some((m) => m.type === 'layout'), 'a layout');
      const layout = p.toPage.find((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout')!;
      assert.deepEqual(layout.windows[0].surfaces.map((s) => [s.width, s.height, s.pw, s.ph]), [[5, 4, 5, 4]]);
    } finally {
      p.close();
      display.detach();
    }
    // Its viewport gone: the buffer's size again, at the next commit.
    c.request(vp, 'destroy');
    c.request(w.surface, 'commit');
    await tick();
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height]), [[30, 15]]);
  });

  it('refuses what the protocols forbid: a second viewport or fractional scale, bad values, a source not whole or outside the buffer, a surface gone', async () => {
    const cases: [string, (c: TestClient, vp: number, viewporter: number, fm: number, surface: number) => void, 'viewport' | 'viewporter' | 'fm', number][] = [
      ['a second viewport', (c, _vp, viewporter, _fm, surface) => c.request(viewporter, 'get_viewport', [c.id('wp_viewport'), surface]), 'viewporter', 0],
      ['a destination of 0', (c, vp) => c.request(vp, 'set_destination', [0, 5]), 'viewport', 0],
      ['a negative source', (c, vp) => c.request(vp, 'set_source', [-2, 0, 1, 1]), 'viewport', 0],
      ['a source not whole, no destination', (c, vp, _viewporter, _fm, surface) => {
        c.request(vp, 'set_source', [0, 0, 2.5, 3]);
        c.request(surface, 'commit');
      }, 'viewport', 1],
      ['a source outside the buffer', (c, vp, _viewporter, _fm, surface) => {
        c.request(vp, 'set_source', [0, 0, 100, 100]);
        c.request(surface, 'commit');
      }, 'viewport', 2],
      ['its surface gone', (c, vp, _viewporter, _fm, surface) => {
        c.request(surface, 'destroy');
        c.request(vp, 'set_destination', [5, 5]);
      }, 'viewport', 3],
      ['a second fractional scale', (c, _vp, _viewporter, fm, surface) => {
        c.request(fm, 'get_fractional_scale', [c.id('wp_fractional_scale_v1'), surface]);
        c.request(fm, 'get_fractional_scale', [c.id('wp_fractional_scale_v1'), surface]);
      }, 'fm', 0],
    ];
    for (const [what, act, on, code] of cases) {
      const { host } = start({ width: 60, height: 30 });
      const c = await connect(host);
      const ids = await c.setup();
      const viewporter = bindGlobal(c, ids, 'wp_viewporter');
      const fm = bindGlobal(c, ids, 'wp_fractional_scale_manager_v1');
      const w = await c.window(host, ids, 10, 10, solid(10, 10, RED));
      const vp = c.id('wp_viewport');
      c.request(viewporter, 'get_viewport', [vp, w.surface]);
      act(c, vp, viewporter, fm, w.surface);
      await tick();
      await tick();
      const error = c.events().find((e) => e.name === 'error');
      assert.ok(error, `${what}: an error`);
      assert.deepEqual(error.args.slice(0, 2), [{ viewport: vp, viewporter, fm }[on], code], `${what}: ${error.args[2]}`);
    }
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

/** A host whose processes have GPU workers of the test's: what each was told (canvases), and what it gives for a capture. */
class GpuHost extends FakeHost {
  readonly told: { pid: number; key: number; canvas: unknown }[] = [];
  readonly capturedSizes: ({ width: number; height: number } | undefined)[] = [];
  frame: ((key: number) => { width: number; height: number; rgba: Uint8Array } | null) | null = null;
  readonly workers = new Set<number>();
  gpu(pid: number): GpuLink | null {
    if (!this.workers.has(pid)) return null;
    return {
      canvas: (key, canvas) => void this.told.push({ pid, key, canvas }),
      capture: async (key, _ms, size) => {
        this.capturedSizes.push(size);
        return this.frame?.(key) ?? null;
      },
    };
  }
}

/** A toplevel, configured, with an h5box_gpu_surface_v1 of `key` on its surface (as libEGL makes it for a window). */
async function gpuWindow(c: TestClient, ids: Awaited<ReturnType<TestClient['setup']>>, key: number) {
  const gpu = c.id('h5box_gpu_v1');
  c.request(ids.registry, 'bind', [c.globals.get('h5box_gpu_v1'), 'h5box_gpu_v1', 1, gpu]);
  const surface = c.id('wl_surface');
  const xdg = c.id('xdg_surface');
  const top = c.id('xdg_toplevel');
  c.request(ids.compositor, 'create_surface', [surface]);
  c.request(ids.wm, 'get_xdg_surface', [xdg, surface]);
  c.request(xdg, 'get_toplevel', [top]);
  c.request(surface, 'commit');
  await tick();
  const serial = c.events().find((e) => e.name === 'configure' && e.id === xdg)!.args[0];
  c.request(xdg, 'ack_configure', [serial]);
  const gs = c.id('h5box_gpu_surface_v1');
  c.request(gpu, 'get_surface', [gs, surface, key]);
  await tick();
  /** Attaches a buffer of `w` × `h` that stands for the worker's frame, and commits (eglSwapBuffers). */
  const swap = async (w: number, h: number) => {
    const b = c.id('wl_buffer');
    c.request(gs, 'create_buffer', [b, w, h]);
    c.request(surface, 'attach', [b, 0, 0]);
    c.request(surface, 'damage_buffer', [0, 0, w, h]);
    c.request(surface, 'commit');
    await tick();
    return b;
  };
  return { gpu, surface, top, gs, swap };
}

describe('display: surfaces GPU workers draw (h5box_gpu_v1)', () => {
  const startGpu = (options: DisplayOptions = {}) => {
    const host = new GpuHost();
    const logs: string[] = [];
    const display = new Display(host, options, (m) => logs.push(m));
    display.start();
    return { host, display, logs };
  };

  it('is offered only where processes have GPU workers', async () => {
    const plain = start();
    const c = await connect(plain.host);
    const ids = await c.setup();
    assert.ok(!c.globals.has('h5box_gpu_v1'));
    c.request(ids.registry, 'bind', [GLOBALS.findIndex(([n]) => n === 'h5box_gpu_v1') + 1, 'h5box_gpu_v1', 1, c.id('h5box_gpu_v1')]);
    await tick();
    assert.ok(c.conn.closed, 'binding it there is an error');
    const { host } = startGpu();
    const g = await connect(host);
    await g.setup();
    assert.ok(g.globals.has('h5box_gpu_v1'));
  });

  it('headless: the worker hears there is no page canvas; a buffer maps the window at its size, with no pixels to read', async () => {
    const { host, display } = startGpu({ width: 64, height: 48 });
    host.workers.add(7);
    const c = await connect(host, 7);
    const ids = await c.setup();
    const w = await gpuWindow(c, ids, 5);
    assert.deepEqual(host.told, [{ pid: 7, key: 5, canvas: null }]);
    await w.swap(20, 10);
    assert.deepEqual(display.windowList().map((x) => [x.width, x.height]), [[20, 10]]);
    assert.ok(!c.conn.closed, 'no SHM error for a buffer with no memory');
  });

  it('on a page: the page makes the surface\'s canvas before anything is shown, the worker gets it; layouts mark it; no draws', async () => {
    const { host, display } = startGpu({ width: 64, height: 48 });
    host.workers.add(7);
    const c = await connect(host, 7);
    const ids = await c.setup();
    const p = attachPage(display);
    try {
      const w = await gpuWindow(c, ids, 3);
      await until(() => p.toPage.some((m) => m.type === 'gpu'), 'the page asked for a canvas');
      const asked = p.toPage.find((m): m is Extract<ToPage, { type: 'gpu' }> => m.type === 'gpu')!;
      const canvas = { a: 'canvas' } as unknown as OffscreenCanvas;
      p.fromPage({ type: 'canvas', surface: asked.surface, canvas });
      await until(() => host.told.length === 1, 'the worker told');
      assert.deepEqual([host.told[0].pid, host.told[0].key], [7, 3]);
      await w.swap(30, 20);
      await until(() => p.toPage.some((m) => m.type === 'layout' && m.windows.length === 1), 'a layout');
      const layout = p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)!;
      assert.deepEqual(layout.windows[0].surfaces, [{ id: asked.surface, x: 0, y: 0, width: 30, height: 20, pw: 30, ph: 20, gpu: true }]);
      await tick();
      assert.equal(p.draws().length, 0, 'the painter draws nothing of it');
    } finally {
      p.close();
    }
  });

  it('a picture asks the worker for the next frame; a surface that shows none in time is left out', async () => {
    const { host, display, logs } = startGpu({ width: 8, height: 4 });
    host.workers.add(7);
    const c = await connect(host, 7);
    const ids = await c.setup();
    const w = await gpuWindow(c, ids, 1);
    await w.swap(2, 1);
    // The worker's frame: RGBA as GL has it, rows top to bottom.
    host.frame = () => ({ width: 2, height: 1, rgba: Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 255) });
    const img = decodePng(await display.screenshot());
    assert.deepEqual(host.capturedSizes, [{ width: 2, height: 1 }]);
    assert.deepEqual([pixel(img, 0, 0), pixel(img, 1, 0), pixel(img, 2, 0)], [[255, 0, 0, 255], [0, 0, 255, 255], [0x20, 0x20, 0x20, 255]]);
    host.frame = null;
    const none = decodePng(await display.screenshot());
    assert.deepEqual(pixel(none, 0, 0), [0x20, 0x20, 0x20, 255]);
    assert.match(logs.join(), /no frame of a surface it draws with EGL/);
  });

  it('errors: a second object for a surface, a process with no worker, a buffer of no size', async () => {
    const cases: [string, (c: TestClient, w: Awaited<ReturnType<typeof gpuWindow>>) => void][] = [
      ['surface_exists', (c, w) => c.request(w.gpu, 'get_surface', [c.id('h5box_gpu_surface_v1'), w.surface, 9])],
      ['invalid_size', (c, w) => c.request(w.gs, 'create_buffer', [c.id('wl_buffer'), 0, 10])],
    ];
    for (const [what, act] of cases) {
      const { host } = startGpu();
      host.workers.add(7);
      const c = await connect(host, 7);
      const w = await gpuWindow(c, await c.setup(), 1);
      c.events();
      act(c, w);
      await tick();
      assert.ok(c.events().some((e) => e.name === 'error'), what);
      assert.ok(c.conn.closed, what);
    }
    const { host } = startGpu();
    const c = await connect(host, 8);
    const ids = await c.setup();
    const gpu = c.id('h5box_gpu_v1');
    c.request(ids.registry, 'bind', [c.globals.get('h5box_gpu_v1'), 'h5box_gpu_v1', 1, gpu]);
    const s = c.id('wl_surface');
    c.request(ids.compositor, 'create_surface', [s]);
    c.request(gpu, 'get_surface', [c.id('h5box_gpu_surface_v1'), s, 1]);
    await tick();
    const err = c.events().find((e) => e.name === 'error');
    assert.deepEqual(err?.args.slice(0, 2), [gpu, 1], 'no_gpu');
  });
});

describe('display: pointer lock and relative motion (zwp_pointer_constraints_v1, zwp_relative_pointer_manager_v1)', () => {
  const ONESHOT = 1;
  const PERSISTENT = 2;
  /** A client with a pointer, a relative pointer and the constraints global, and its window of 40 × 30 units, focused. */
  async function locking(host: FakeHost, pid = 7) {
    const c = await connect(host, pid);
    const ids = await c.setup();
    const bind = (iface: string): number => {
      const id = c.id(iface);
      c.request(ids.registry, 'bind', [c.globals.get(iface), iface, 1, id]);
      return id;
    };
    const constraints = bind('zwp_pointer_constraints_v1');
    const manager = bind('zwp_relative_pointer_manager_v1');
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    const relative = c.id('zwp_relative_pointer_v1');
    c.request(manager, 'get_relative_pointer', [relative, pointer]);
    const w = await c.window(host, ids, 40, 30, solid(40, 30, RED));
    const lock = (lifetime: number, region: number | null = null, what: 'lock_pointer' | 'confine_pointer' = 'lock_pointer'): number => {
      const id = c.id(what === 'lock_pointer' ? 'zwp_locked_pointer_v1' : 'zwp_confined_pointer_v1');
      c.request(constraints, what, [id, w.surface, pointer, region ?? 0, lifetime]);
      return id;
    };
    /** The pointer's events since the last call, but frames: name(args), the time and serials left out. */
    const seen = async (): Promise<string[]> => {
      await tick();
      return c.events().flatMap((e) => {
        if (e.id === relative) return [`relative(${e.args.slice(2).join(',')})`];
        if (e.iface === 'zwp_locked_pointer_v1' || e.iface === 'zwp_confined_pointer_v1') return [e.name];
        if (e.id !== pointer || e.name === 'frame') return [];
        return [`${e.name}(${e.args.slice(e.name === 'motion' ? 1 : 2).filter((v) => typeof v === 'number').join(',')})`];
      });
    };
    return { c, ids, w, constraints, pointer, relative, lock, seen };
  }

  it('sends relative motion along with absolute motion to the client under the pointer that asked, in units', async () => {
    const { host, display } = start({ width: 200, height: 200, scale: 2 });
    const a = await locking(host);
    display.input([{ type: 'pointer', x: 10, y: 10 }]);
    await a.seen();
    display.input([{ type: 'pointer', x: 16, y: 6 }, { type: 'relative', dx: 4, dy: 2 }]);
    // A relative move moves the pointer by so much, as a mouse does; both are told of it.
    assert.deepEqual(await a.seen(), ['relative(3,-2,3,-2)', 'motion(8,3)', 'relative(2,1,2,1)', 'motion(10,4)']);
    assert.throws(() => display.input([{ type: 'relative', dx: 'x' } as never]), { errno: 22 });
  });

  it('locks the pointer on the surface under it with the keyboard: no motion while locked, relative motion only; buttons as before; a persistent lock again once its window has the keyboard again', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await locking(host);
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    await a.seen();
    const locked = a.lock(PERSISTENT);
    assert.deepEqual(await a.seen(), ['locked']);
    display.input([{ type: 'pointer', x: 30, y: 20 }, { type: 'relative', dx: 7, dy: -3 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
    assert.deepEqual(await a.seen(), ['relative(7,-3,7,-3)', 'button(272,1)', 'button(272,0)']);
    // Another window takes the keyboard: unlocked; back: locked again.
    const b = await connect(host, 8);
    const bIds = await b.setup();
    await b.window(host, bIds, 10, 10, solid(10, 10, GREEN));
    assert.deepEqual((await a.seen()).filter((e) => !e.startsWith('leave') && !e.startsWith('enter')), ['unlocked']);
    display.update(1, { focused: true });
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    assert.ok((await a.seen()).includes('locked'));
    // Destroyed: no event; motion as before.
    a.c.request(locked, 'destroy');
    await tick();
    display.input([{ type: 'pointer', x: 6, y: 6 }]);
    assert.deepEqual(await a.seen(), ['relative(1,1,1,1)', 'motion(6,6)']);
  });

  it('a oneshot lock is done once deactivated; a region keeps it off until the pointer is in it, and set_region waits for the commit', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await locking(host);
    const region = a.c.id('wl_region');
    a.c.request(a.ids.compositor, 'create_region', [region]);
    a.c.request(region, 'add', [20, 0, 20, 30]);
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    await a.seen();
    const locked = a.lock(ONESHOT, region);
    assert.deepEqual(await a.seen(), [], 'the pointer is not in the region');
    display.input([{ type: 'pointer', x: 25, y: 5 }]);
    assert.deepEqual(await a.seen(), ['relative(20,0,20,0)', 'motion(25,5)', 'locked']);
    display.update(1, { state: 'minimized' });
    assert.ok((await a.seen()).includes('unlocked'));
    display.update(1, { focused: true });
    display.input([{ type: 'pointer', x: 26, y: 5 }]);
    assert.ok(!(await a.seen()).includes('locked'), 'a oneshot lock never again');
    a.c.request(locked, 'destroy');
    // A new region applies at the commit.
    const again = a.lock(PERSISTENT, region);
    assert.ok((await a.seen()).includes('locked'));
    a.c.request(again, 'destroy');
    await tick();
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    await a.seen();
    const third = a.lock(PERSISTENT, region);
    const whole = a.c.id('wl_region');
    a.c.request(a.ids.compositor, 'create_region', [whole]);
    a.c.request(whole, 'add', [0, 0, 40, 30]);
    a.c.request(third, 'set_region', [whole]);
    assert.deepEqual(await a.seen(), []);
    a.c.request(a.w.surface, 'commit');
    assert.deepEqual(await a.seen(), ['locked']);
  });

  it('a confinement never activates (browsers cannot confine the pointer); one constraint a surface; a bad lifetime; the surface gone', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await locking(host);
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    await a.seen();
    const confined = a.lock(PERSISTENT, null, 'confine_pointer');
    display.input([{ type: 'pointer', x: 6, y: 5 }]);
    assert.deepEqual(await a.seen(), ['relative(1,0,1,0)', 'motion(6,5)']);
    a.lock(PERSISTENT);
    await tick();
    assert.deepEqual(a.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [a.constraints, 1]);
    // Another client: a lifetime that is neither.
    const b = await locking(host, 8);
    b.lock(3);
    await tick();
    assert.deepEqual(b.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [1, 1]);
    // A third: its surface goes while locked.
    const d = await locking(host, 9);
    display.input([{ type: 'pointer', x: 70, y: 70 }]);
    await d.seen();
    d.lock(PERSISTENT);
    assert.deepEqual(await d.seen(), ['locked']);
    d.c.request(d.w.top, 'destroy');
    d.c.request(d.w.xdg, 'destroy');
    d.c.request(d.w.surface, 'destroy');
    assert.deepEqual((await d.seen()).filter((e) => e === 'locked' || e === 'unlocked'), ['unlocked']);
    void confined;
  });

  it("on a page: the lock waits for the browser's; the page hears whether one is wanted, the browser's refusal goes to the log", async () => {
    const { host, display, logs } = start({ width: 200, height: 200 });
    const a = await locking(host);
    const p = attachPage(display, { width: 200, height: 200, scale: 1 });
    try {
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 5, y: 5 }] });
      await until(() => p.toPage.some((m) => m.type === 'layout'), 'the layout');
      await a.seen();
      const locks = () => p.toPage.filter((m) => m.type === 'lock').map((m) => (m as Extract<ToPage, { type: 'lock' }>).on);
      const locked = a.lock(PERSISTENT);
      await until(() => locks().length === 1, 'a lock wanted');
      assert.deepEqual([locks(), await a.seen()], [[true], []], 'not locked before the browser');
      const sent = a.c.conn.sent.length;
      p.fromPage({ type: 'lock', on: true });
      await until(() => a.c.conn.sent.length > sent, 'locked');
      p.fromPage({ type: 'input', events: [{ type: 'relative', dx: 3, dy: 4 }] });
      await new Promise((r) => setTimeout(r, 20));
      // The browser let it go (Esc): unlocked, still wanted (persistent); the page asks again at the next press.
      p.fromPage({ type: 'lock', on: false });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(await a.seen(), ['locked', 'relative(3,4,3,4)', 'unlocked']);
      assert.deepEqual(locks(), [true]);
      a.c.request(locked, 'destroy');
      await until(() => locks().length === 2, 'no lock wanted');
      assert.deepEqual(locks(), [true, false]);
      // The browser's lock comes after the program gave its own up (the page's request was under way): let it go.
      p.fromPage({ type: 'lock', on: true });
      await until(() => locks().length === 3, 'told to let it go');
      assert.deepEqual([locks(), await a.seen()], [[true, false, false], []]);
      p.fromPage({ type: 'lock', on: false });
      // The page's refusals, to the log: one this document may never have says how a frame gets it; others not.
      p.fromPage({ type: 'refused', what: 'pointer-lock', why: "SecurityError: Blocked pointer lock on an element because the element's frame is sandboxed", blocked: true });
      p.fromPage({ type: 'refused', what: 'pointer-lock', why: 'NotAllowedError: Too many pointer lock requests in a short window of time.', blocked: false });
      p.fromPage({ type: 'refused', what: 'fullscreen', why: 'TypeError: Disallowed by permissions policy', blocked: true });
      p.fromPage({ type: 'refused', what: 'keyboard-lock', why: 'InvalidStateError: lock() must be called from a primary top-level browsing context.', blocked: true });
      await until(() => logs.length === 4, 'four logs');
      assert.deepEqual(logs, [
        "display: the browser did not lock the pointer for a program that asked (SecurityError: Blocked pointer lock on an element because the element's frame is sandboxed): a box in a frame needs boot({ frame: { url, allow: ['pointer-lock'] } })",
        'display: the browser did not lock the pointer for a program that asked (NotAllowedError: Too many pointer lock requests in a short window of time.): asked again at the next press on the screen',
        "display: the browser did not go fullscreen for a program that asked (TypeError: Disallowed by permissions policy): a box in a frame needs boot({ frame: { url, allow: ['fullscreen'] } })",
        'display: the browser did not lock the keyboard for a program that asked (InvalidStateError: lock() must be called from a primary top-level browsing context.): Chromium locks it in a top-level page only, not in a frame',
      ]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("a program's own fullscreen is the page's to go to, in a gesture; leaving it in the browser takes the program out of it", async () => {
    const { host, display } = start({ width: 200, height: 100 });
    const c = await connect(host);
    const ids = await c.setup();
    const w = await c.window(host, ids, 50, 40, solid(50, 40, RED));
    const p = attachPage(display, { width: 200, height: 100, scale: 1 });
    try {
      const fulls = () => p.toPage.filter((m) => m.type === 'fullscreen').map((m) => (m as Extract<ToPage, { type: 'fullscreen' }>).on);
      c.events();
      c.request(w.top, 'set_fullscreen', [0]);
      await until(() => fulls().length === 1, 'fullscreen wanted');
      let cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.sort()], [200, 100, [STATE.fullscreen, STATE.activated]]);
      await redraw(c, host, ids, w, cf.serial, 200, 100);
      assert.equal(display.windowList()[0].state, 'fullscreen');
      // The browser left fullscreen (Esc): the program is configured out of it; the page is told it is no longer wanted.
      p.fromPage({ type: 'fullscreen', on: false });
      await until(() => fulls().length === 2, 'fullscreen no longer wanted');
      cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states], [50, 40, [STATE.activated]]);
      assert.deepEqual(fulls(), [true, false]);
      // update() is the embedder's: no fullscreen of the page for it.
      display.update(1, { state: 'fullscreen' });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(fulls(), [true, false]);
      c.request(w.top, 'set_fullscreen', [0]);
      await until(() => fulls().length === 3, 'wanted again');
      c.request(w.top, 'unset_fullscreen');
      await until(() => fulls().length === 4, 'not wanted');
      assert.deepEqual(fulls(), [true, false, true, false]);
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: text input (zwp_text_input_v3)', () => {
  it('counts UTF-8 bytes of UTF-16 indexes: a surrogate pair is four, an index inside it counts it all; combining marks are code points of their own', () => {
    const s = 'a中😀é́';
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((i) => utf8Length(s, i)), [0, 1, 4, 8, 8, 10, 12]);
    assert.equal(utf8Length(s), new TextEncoder().encode(s).byteLength);
    // A lone surrogate is as TextEncoder writes it, U+FFFD.
    assert.equal(utf8Length('\ud800x'), 4);
    assert.equal(utf8Length('𠮷'), 4);
  });

  it('cuts long text into pieces between code points, a surrogate pair at the limit going whole into the next', () => {
    const text = `${'a'.repeat(1998)}😀${'中'.repeat(700)}`;
    const pieces = utf8Pieces(text);
    assert.deepEqual(pieces.map((p) => utf8Length(p)), [1998, 1999, 105]);
    assert.equal(pieces[1].slice(0, 2), '😀');
    assert.equal(pieces.join(''), text);
    assert.deepEqual(utf8Pieces(''), []);
  });

  /** A client with a text input (and a keyboard), its window of 40 × 30 units mapped (it has the keyboard then). */
  async function typing(host: FakeHost, pid = 7, inputs = 1) {
    const c = await connect(host, pid);
    const ids = await c.setup();
    const manager = bindGlobal(c, ids, 'zwp_text_input_manager_v3');
    const keyboard = c.id('wl_keyboard');
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    const tis = Array.from({ length: inputs }, () => {
      const ti = c.id('zwp_text_input_v3');
      c.request(manager, 'get_text_input', [ti, ids.seat]);
      return ti;
    });
    const w = await c.window(host, ids, 40, 30, solid(40, 30, RED));
    /** The text inputs' events and the keys since the last call: name(args), done's serial with it. */
    const seen = async (): Promise<string[]> => {
      await tick();
      return c.events().flatMap((e) => {
        const n = tis.indexOf(e.id);
        if (n >= 0) return [`${inputs > 1 ? `${n}:` : ''}${e.name}(${e.args.map((v) => (v === w.surface && (e.name === 'enter' || e.name === 'leave') ? 'surface' : String(v))).join(',')})`];
        if (e.id === keyboard && e.name === 'key') return [`key(${e.args[2]},${e.args[3]})`];
        return [];
      });
    };
    const enable = async (ti = tis[0], rect = [10, 20, 2, 18], content = [0, 13]): Promise<void> => {
      c.request(ti, 'enable');
      c.request(ti, 'set_content_type', content);
      c.request(ti, 'set_cursor_rectangle', rect);
      c.request(ti, 'commit');
      await tick();
    };
    return { c, ids, w, tis, ti: tis[0], seen, enable };
  }

  it("types an agent's printable ASCII as keys, with Shift as the Caps Lock asks; other text and the embedder's go to the input method", async () => {
    const { host, display } = start({ width: 200, height: 200 });
    // No program with the keyboard (a web window's, or none): as the embedder's, keys to nobody, "中" no key types.
    display.input([{ type: 'text', text: 'ab' }], { source: 'agent' });
    assert.throws(() => display.input([{ type: 'text', text: '中' }], { source: 'agent' }), { errno: 22, message: /no key types "中"/ });
    const a = await typing(host);
    await a.enable();
    await a.seen();
    // KeyA 30, KeyB 48, ShiftLeft 42, Tab 15, CapsLock 58.
    display.input([{ type: 'text', text: 'aB' }], { source: 'agent' });
    assert.deepEqual(await a.seen(), ['key(30,1)', 'key(30,0)', 'key(42,1)', 'key(48,1)', 'key(48,0)', 'key(42,0)']);
    display.input([{ type: 'text', text: 'a\tb' }], { source: 'agent' });
    display.input([{ type: 'text', text: 'ab' }]);
    assert.deepEqual((await a.seen()).filter((e) => e.startsWith('commit_string')), ['commit_string(a\tb)', 'commit_string(ab)']);
    display.input([{ type: 'key', key: 'CapsLock', pressed: true }, { type: 'key', key: 'CapsLock', pressed: false }]);
    await a.seen();
    display.input([{ type: 'text', text: 'aB' }], { source: 'agent' });
    assert.deepEqual(await a.seen(), ['key(42,1)', 'key(30,1)', 'key(30,0)', 'key(42,0)', 'key(48,1)', 'key(48,0)']);
  });

  it("syncs input that committed text through a text input on a second window commit, within the same bound", async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typing(host);
    await a.enable();
    await a.seen();
    const answer = async () => {
      await tick();
      const ping = a.c.events().findLast((e) => e.id === a.ids.wm && e.name === 'ping');
      assert.ok(ping);
      a.c.request(a.ids.wm, 'pong', [ping.args[0]]);
      a.c.request(a.w.surface, 'commit');
      await tick();
    };
    let resolved = false;
    const synced = display.input([{ type: 'text', text: '中' }], { sync: true }).then(() => (resolved = true));
    await answer();
    assert.equal(resolved, false, 'one commit after an input method\'s text is not enough');
    a.c.request(a.w.surface, 'commit');
    await synced;
    // A client that draws once only: waited for no longer than the bound.
    const t = performance.now();
    const once = display.input([{ type: 'text', text: '文' }], { sync: true });
    const alive = setTimeout(() => {}, 5000); // the bound's timer is unref'd
    await answer();
    await once;
    clearTimeout(alive);
    assert.ok(performance.now() - t >= 400, 'waited for a second commit until the bound');
  });

  it('follows the keyboard: enter and leave; preedit and commit to the one enabled, with done serials that count its commits', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typing(host);
    assert.deepEqual(await a.seen(), ['enter(surface)']);
    // Not enabled: nothing to compose into; text only where keys type it.
    assert.throws(() => display.input([{ type: 'preedit', text: 'ni' }]), { errno: 22 });
    assert.throws(() => display.input([{ type: 'text', text: 'x中' }]), { errno: 22, message: /no key types "中"/ });
    await a.enable();
    display.input([{ type: 'preedit', text: 'ni', cursor: 1 }, { type: 'preedit', text: '你𠮷', cursor: 0, cursorEnd: 1 }, { type: 'text', text: '你好𠮷' }]);
    assert.deepEqual(await a.seen(), ['preedit_string(ni,1,1)', 'done(1)', 'preedit_string(你𠮷,0,3)', 'done(1)', 'commit_string(你好𠮷)', 'done(1)']);
    // Its next commit counts.
    a.c.request(a.ti, 'set_cursor_rectangle', [11, 20, 2, 18]);
    a.c.request(a.ti, 'commit');
    await tick();
    display.input([{ type: 'text', text: '' }, { type: 'text', text: 'ok' }]);
    // Nothing committed: done alone (it ends any composing text). Text of ASCII goes as text too (no keys).
    assert.deepEqual(await a.seen(), ['done(2)', 'commit_string(ok)', 'done(2)']);
    // Another window takes the keyboard: leave; its client has no text input, so text is typed with keys.
    const b = await connect(host, 8);
    const bIds = await b.setup();
    const bKeyboard = b.id('wl_keyboard');
    b.request(bIds.seat, 'get_keyboard', [bKeyboard]);
    await b.window(host, bIds, 10, 10, solid(10, 10, GREEN));
    assert.deepEqual(await a.seen(), ['leave(surface)']);
    b.events();
    display.input([{ type: 'text', text: 'hI' }]);
    await tick();
    assert.deepEqual(b.events().filter((e) => e.name === 'key').map((e) => `${e.args[2]},${e.args[3]}`), ['35,1', '35,0', '42,1', '23,1', '23,0', '42,0']);
    assert.throws(() => display.input([{ type: 'preedit', text: '中' }]), { errno: 22 });
    // Back: enter, and not enabled until it enables again (an enter resets it); requests before do nothing.
    display.update(1, { focused: true });
    assert.deepEqual(await a.seen(), ['enter(surface)']);
    assert.throws(() => display.input([{ type: 'preedit', text: 'x' }]), { errno: 22 });
    await a.enable();
    display.input([{ type: 'text', text: '中' }]);
    assert.deepEqual(await a.seen(), ['commit_string(中)', 'done(3)']);
    // Bad events: refused whole, nothing done.
    for (const bad of [{ type: 'text' }, { type: 'preedit', text: 'ab', cursor: 3 }, { type: 'preedit', text: 'ab', cursor: 2, cursorEnd: 1 }, { type: 'preedit', text: '中'.repeat(700) }]) {
      assert.throws(() => display.input([{ type: 'text', text: 'z' }, bad as never]), { errno: 22 }, JSON.stringify(bad).slice(0, 60));
    }
    assert.deepEqual(await a.seen(), []);
  });

  it('enables one text input on the seat; requests after a leave do nothing but count; disable, destroy', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typing(host, 7, 2);
    assert.deepEqual(await a.seen(), ['0:enter(surface)', '1:enter(surface)']);
    await a.enable(a.tis[0]);
    // The second's enable while the first is enabled is ignored.
    await a.enable(a.tis[1]);
    display.input([{ type: 'text', text: '一' }]);
    assert.deepEqual(await a.seen(), ['0:commit_string(一)', '0:done(1)']);
    a.c.request(a.tis[0], 'disable');
    a.c.request(a.tis[0], 'commit');
    await tick();
    assert.throws(() => display.input([{ type: 'preedit', text: 'x' }]), { errno: 22 });
    await a.enable(a.tis[1]);
    display.input([{ type: 'text', text: '二' }]);
    assert.deepEqual(await a.seen(), ['1:commit_string(二)', '1:done(2)']);
    // Left (the window minimized): enable and commit do nothing, but count.
    display.update(1, { state: 'minimized' });
    assert.deepEqual(await a.seen(), ['0:leave(surface)', '1:leave(surface)']);
    await a.enable(a.tis[0]);
    display.update(1, { focused: true });
    await a.enable(a.tis[0]);
    display.input([{ type: 'text', text: '三' }]);
    assert.deepEqual(await a.seen(), ['0:enter(surface)', '1:enter(surface)', '0:commit_string(三)', '0:done(4)']);
    // Destroyed while enabled: none is.
    a.c.request(a.tis[0], 'destroy');
    await tick();
    assert.throws(() => display.input([{ type: 'preedit', text: 'x' }]), { errno: 22 });
    // A text input made while its client has the keyboard enters at once.
    const late = a.c.id('zwp_text_input_v3');
    a.c.request(bindGlobal(a.c, a.ids, 'zwp_text_input_manager_v3'), 'get_text_input', [late, a.ids.seat]);
    await tick();
    assert.deepEqual(a.c.events().filter((e) => e.id === late).map((e) => e.name), ['enter']);
  });

  it('commits long text in pieces of at most 2000 bytes, each with a done', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typing(host);
    await a.enable();
    await a.seen();
    const text = '中'.repeat(1500);
    display.input([{ type: 'text', text }]);
    const got = await a.seen();
    assert.deepEqual(got.map((e) => e.replace(/\(.*\)/, '')), ['commit_string', 'done', 'commit_string', 'done', 'commit_string', 'done']);
    assert.equal(got.filter((e) => e.startsWith('commit_string')).map((e) => e.slice(14, -1)).join(''), text);
  });

  it('on a page: the field of the text input enabled, where its cursor is on the output (units), its content type; none, and nothing is sent', async () => {
    const { host, display, logs } = start({ width: 400, height: 400, scale: 2 });
    const p = attachPage(display, { width: 400, height: 400, scale: 2 });
    try {
      const a = await typing(host);
      const fields = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'field' }> => m.type === 'field').map((m) => m.field);
      await until(() => p.toPage.some((m) => m.type === 'layout'), 'the layout');
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([fields(), await a.seen()], [[], ['enter(surface)']], 'no text input enabled: no field');
      // The page's text with none enabled is dropped, not typed and not refused.
      p.fromPage({ type: 'input', events: [{ type: 'text', text: 'x中' }, { type: 'preedit', text: 'y' }] });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([await a.seen(), logs], [[], []]);
      await a.enable(a.ti, [10, 20, 2, 18], [0x4 | 0x200, 13]);
      await until(() => fields().length === 1, 'a field');
      const at = display.windowList()[0];
      // The window's place in units (pixels over the scale 2) plus the rectangle, in units.
      assert.deepEqual(fields()[0], { x: at.x / 2 + 10, y: at.y / 2 + 20, width: 2, height: 18, hint: 0x204, purpose: 13 });
      // The window moves: the field with it.
      display.update(1, { x: 100, y: 60 });
      await until(() => fields().length === 2, 'the field moved');
      assert.deepEqual(fields()[1], { x: 60, y: 50, width: 2, height: 18, hint: 0x204, purpose: 13 });
      // The page's composition and text.
      p.fromPage({ type: 'input', events: [{ type: 'preedit', text: 'zhong', cursor: 5 }] });
      p.fromPage({ type: 'input', events: [{ type: 'text', text: '中' }] });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(await a.seen(), ['preedit_string(zhong,5,5)', 'done(1)', 'commit_string(中)', 'done(1)']);
      // Disabled: no field.
      a.c.request(a.ti, 'disable');
      a.c.request(a.ti, 'commit');
      await until(() => fields().length === 3, 'no field');
      assert.equal(fields()[2], null);
    } finally {
      p.close();
      display.detach();
    }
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

describe('display: idle inhibitors (zwp_idle_inhibit_manager_v1)', () => {
  it('marks the window whose surface (or sub-surface) has an inhibitor, while it is shown; the watcher and the page hear of it', async () => {
    const { host, display } = start({ width: 64, height: 48 });
    assert.ok(GLOBALS.some(([name, version]) => name === 'zwp_idle_inhibit_manager_v1' && version === 1));
    const c = await connect(host);
    const ids = await c.setup();
    const idle = bindGlobal(c, ids, 'zwp_idle_inhibit_manager_v1');
    const sc = bindGlobal(c, ids, 'wl_subcompositor');
    const w = await c.window(host, ids, 10, 6, solid(10, 6, BLUE));
    const p = attachPage(display, { width: 64, height: 48, scale: 1 });
    const seen: (true | undefined)[] = [];
    display.watch((list) => seen.push(list[0]?.inhibitsIdle));
    const layouts = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout');
    try {
      assert.equal('inhibitsIdle' in display.windowList()[0], false, 'none: the field is left out');
      const inhibitor = c.id('zwp_idle_inhibitor_v1');
      c.request(idle, 'create_inhibitor', [inhibitor, w.surface]);
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, true);
      await until(() => layouts().at(-1)?.windows[0].info.inhibitsIdle === true, 'the page hears of it');
      // Minimized: not shown, not honoured; shown again: honoured again.
      display.update(1, { state: 'minimized' });
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, undefined);
      display.update(1, { focused: true });
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, true);
      c.request(inhibitor, 'destroy');
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, undefined);
      // On a sub-surface of the window: the window's; the sub-surface gone, no more.
      const child = surfaceWith(c, host, ids, 4, 2, RED);
      const sub = c.id('wl_subsurface');
      c.request(sc, 'get_subsurface', [sub, child.surface, w.surface]);
      c.request(child.surface, 'commit');
      const second = c.id('zwp_idle_inhibitor_v1');
      c.request(idle, 'create_inhibitor', [second, child.surface]);
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, undefined, 'not before its parent commits it');
      c.request(w.surface, 'commit');
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, true);
      c.request(sub, 'destroy');
      c.request(w.surface, 'commit');
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, undefined);
      // On a surface of no window: none; the client gone, its inhibitors with it.
      const lone = c.id('wl_surface');
      c.request(ids.compositor, 'create_surface', [lone]);
      c.request(idle, 'create_inhibitor', [c.id('zwp_idle_inhibitor_v1'), lone]);
      c.request(idle, 'create_inhibitor', [c.id('zwp_idle_inhibitor_v1'), w.surface]);
      await tick();
      assert.equal(display.windowList()[0].inhibitsIdle, true);
      c.conn.close();
      await tick();
      assert.deepEqual(display.windowList(), []);
      assert.deepEqual(seen, [true, undefined, true, undefined, true, undefined, true, undefined]);
    } finally {
      display.watch(null);
      p.close();
      display.detach();
    }
  });

  it("logs the page's refusals of the wake lock, saying how to have it", async () => {
    const { display, logs } = start({ width: 64, height: 48 });
    const p = attachPage(display, { width: 64, height: 48, scale: 1 });
    try {
      p.fromPage({ type: 'refused', what: 'wake-lock', why: "NotAllowedError: Access to Screen Wake Lock features is disallowed by permissions policy", blocked: true });
      p.fromPage({ type: 'refused', what: 'wake-lock', why: 'NotAllowedError: Wake Lock permission request denied', blocked: false });
      p.fromPage({ type: 'refused', what: 'wake-lock', why: 'NotSupportedError: this browser has no navigator.wakeLock', blocked: true });
      await until(() => logs.length === 3, 'three lines');
      assert.deepEqual(logs, [
        "display: the browser did not keep the screen on for a program that asked (NotAllowedError: Access to Screen Wake Lock features is disallowed by permissions policy): a box in a frame needs boot({ frame: { url, allow: ['screen-wake-lock'] } })",
        'display: the browser did not keep the screen on for a program that asked (NotAllowedError: Wake Lock permission request denied): asked again when the page is shown again, or a program asks again',
        'display: the browser did not keep the screen on for a program that asked (NotSupportedError: this browser has no navigator.wakeLock): this browser cannot keep the screen on',
      ]);
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: the clipboard with types (images)', () => {
  const UTF8 = 'text/plain;charset=utf-8';
  const TEXTS = [UTF8, 'UTF8_STRING', 'text/plain', 'TEXT', 'STRING'];
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  /** A client with a keyboard, a data device and a window; selection(): the offer and types it was offered last. */
  async function typedClient(host: FakeHost, pid: number) {
    const c = await connect(host, pid);
    const ids = await c.setup();
    c.request(ids.seat, 'get_keyboard', [c.id('wl_keyboard')]);
    const manager = bindGlobal(c, ids, 'wl_data_device_manager', 3);
    const device = c.id('wl_data_device');
    c.request(manager, 'get_data_device', [device, ids.seat]);
    await c.window(host, ids, 20, 20, solid(20, 20, RED));
    const offers = new Map<number, string[]>();
    let last: { offer: number; mimes: string[] } | null = null;
    const selection = () => {
      for (const e of c.events()) {
        if (e.id === device && e.name === 'data_offer') offers.set(e.args[0] as number, []);
        if (e.iface === 'wl_data_offer' && e.name === 'offer') offers.get(e.id)?.push(e.args[0] as string);
        if (e.id === device && e.name === 'selection') last = e.args[0] ? { offer: e.args[0] as number, mimes: offers.get(e.args[0] as number)! } : null;
      }
      return last;
    };
    return { c, ids, manager, device, selection };
  }

  /** What a client reads from a pipe end until the writers are gone, as bytes; then its close of it. */
  async function drainBytes(host: FakeHost, h: FileHandle): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (;;) {
      const b = await host.readSome(h, 1 << 20, 2000);
      assert.ok(b, 'written and closed in time');
      if (!b.byteLength) break;
      parts.push(b);
    }
    host.release(h);
    const out = new Uint8Array(parts.reduce((n, b) => n + b.byteLength, 0));
    parts.reduce((at, b) => (out.set(b, at), at + b.byteLength), 0);
    return out;
  }

  /** The client receives offer `offer` as `mime`: the bytes. */
  function receive(host: FakeHost, c: TestClient, offer: number, mime: string): Promise<Uint8Array> {
    const { read, write } = host.pipe();
    c.request(offer, 'receive', [mime, write], [write]);
    return drainBytes(host, read);
  }

  it("takes the embedder's bytes by type and gives them to a client; reads a type of the selection; refuses what is not data", async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typedClient(host, 1);
    display.writeClipboard({ 'image/png': PNG, 'text/html': '<b>é</b>' });
    await tick();
    const sel = a.selection()!;
    assert.deepEqual(sel.mimes, ['image/png', 'text/html'], 'those types alone');
    assert.deepEqual(await receive(host, a.c, sel.offer, 'image/png'), PNG);
    assert.equal(new TextDecoder().decode(await receive(host, a.c, sel.offer, 'text/html')), '<b>é</b>');
    assert.equal((await receive(host, a.c, sel.offer, 'image/jpeg')).byteLength, 0, 'a type it does not have: nothing');
    assert.equal(await display.readClipboard(), null, 'no text type');
    assert.deepEqual(await display.readClipboard('image/png'), PNG);
    assert.equal(await display.readClipboard('image/jpeg'), null);
    // A Blob goes into the pipe a piece at a time, all of it.
    const big = Uint8Array.from({ length: 3 * (1 << 20) + 5 }, (_, i) => i % 251);
    display.writeClipboard({ 'application/octet-stream': new Blob([big]) });
    await tick();
    assert.deepEqual(await receive(host, a.c, a.selection()!.offer, 'application/octet-stream'), big);
    assert.deepEqual(await display.readClipboard('application/octet-stream'), big);
    // Text as before: the five text types.
    display.writeClipboard('plain');
    await tick();
    assert.deepEqual(a.selection()!.mimes, TEXTS);
    assert.equal(await display.readClipboard(), 'plain');
    for (const bad of [5, null, [], {}, { '': PNG }, { 'image/png': 5 }, { 'a\nb': PNG }, Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`t/${i}`, 'x']))]) {
      assert.throws(() => display.writeClipboard(bad as never), { errno: 22 }, JSON.stringify(bad));
    }
    assert.throws(() => display.readClipboard('' as never), { errno: 22 });
  });

  it("reads a client's selection as a type it offers", async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const a = await typedClient(host, 1);
    const src = a.c.id('wl_data_source');
    a.c.request(a.manager, 'create_data_source', [src]);
    a.c.request(src, 'offer', ['image/png']);
    a.c.request(a.device, 'set_selection', [src, 0]);
    await tick();
    assert.equal(await display.readClipboard('image/jpeg'), null);
    const read = display.readClipboard('IMAGE/PNG');
    let send: Event | undefined;
    for (let i = 0; i < 50 && !send; i++) {
      await tick();
      send = a.c.events().find((e) => e.id === src && e.name === 'send');
    }
    assert.equal(send?.args[0], 'image/png', 'asked as the source offers it');
    void host.writeAll(send!.args[1] as number, PNG);
    host.release(send!.args[1] as number);
    assert.deepEqual(await read, PNG);
  });

  it("on a page: a paste's image is offered as its type, after the text types where there is text; one past 64 MiB is not, and the log says so", async () => {
    const { host, display, logs } = start({ width: 200, height: 200 });
    const a = await typedClient(host, 1);
    const p = attachPage(display, { width: 200, height: 200, scale: 1 }, true, null, true);
    try {
      const image = new Blob([PNG], { type: 'image/png' });
      p.fromPage({ type: 'paste', text: 'caption', image });
      await until(() => a.selection()?.mimes.length === 6, 'the selection');
      assert.deepEqual(a.selection()!.mimes, [...TEXTS, 'image/png']);
      assert.deepEqual(await receive(host, a.c, a.selection()!.offer, 'image/png'), PNG);
      assert.equal(await display.readClipboard(), 'caption');
      p.fromPage({ type: 'paste', text: '', image });
      await until(() => a.selection()?.mimes.length === 1, 'the image alone');
      assert.deepEqual(a.selection()!.mimes, ['image/png']);
      assert.equal(await display.readClipboard(), null);
      // Too large: not offered (the text types alone, here the empty text).
      const huge = new Blob([new Uint8Array((64 << 20) + 1)], { type: 'image/png' });
      p.fromPage({ type: 'paste', text: '', image: huge });
      await until(() => a.selection()?.mimes.length === 5, 'the text types');
      assert.equal(await display.readClipboard(), '');
      assert.deepEqual(logs, [`display: a pasted image of ${(64 << 20) + 1} bytes is not offered to programs: more than 64 MiB`]);
    } finally {
      p.close();
      display.detach();
    }
  });
});

/** A host that mounts dropped files (as the kernel's does): what is mounted where, and what is in use. */
class DropHost extends FakeHost {
  readonly mounted = new Map<string, { path: string; blob: Blob | null }[]>();
  readonly busy = new Set<string>();
  /** Set: a mount waits for it. */
  hold: Promise<void> | null = null;
  async mountFiles(path: string, files: { path: string; blob: Blob | null }[]): Promise<void> {
    assert.ok(!this.mounted.has(path), `${path} mounted twice`);
    await this.hold;
    this.mounted.set(path, files);
  }
  async unmountFiles(path: string): Promise<boolean> {
    if (this.busy.has(path)) return false;
    return this.mounted.delete(path);
  }
}

describe('display: drags into the box (wl_data_device enter, motion, leave, drop)', () => {
  const URIS = 'text/uri-list';
  const TEXTS = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'TEXT', 'STRING'];

  function startDrops() {
    const host = new DropHost();
    const logs: string[] = [];
    const display = new Display(host, { width: 200, height: 100 }, (m) => logs.push(m));
    display.start();
    return { host, display, logs };
  }

  /**
   * A client with a pointer, a data device of `version` (none: 0) and a 40 × 20 window at `x`: what it hears of drags
   * as lines, and the offer it was last entered with.
   */
  async function dropClient(host: FakeHost, pid: number, version = 3) {
    const c = await connect(host, pid);
    const ids = await c.setup();
    c.request(ids.seat, 'get_pointer', [c.id('wl_pointer')]);
    let device = 0;
    if (version) {
      const manager = bindGlobal(c, ids, 'wl_data_device_manager', version);
      device = c.id('wl_data_device');
      c.request(manager, 'get_data_device', [device, ids.seat]);
    }
    const win = await c.window(host, ids, 40, 20, solid(40, 20, RED));
    const types = new Map<number, string[]>();
    let offer = 0;
    /** Every line so far. */
    const all: string[] = [];
    const heard = (): string[] => {
      const out: string[] = [];
      for (const e of c.events()) {
        if (e.id === device && e.name === 'data_offer') types.set(e.args[0] as number, []);
        else if (e.iface === 'wl_data_offer' && e.name === 'offer') types.get(e.id)?.push(e.args[0] as string);
        else if (e.iface === 'wl_data_offer') out.push(`${e.name} ${e.args.join(' ')}`);
        else if (e.id === device && e.name === 'enter') {
          offer = e.args[4] as number;
          out.push(`enter ${e.args[2]} ${e.args[3]} ${types.get(offer)!.join(',')}`);
        } else if (e.id === device && e.name !== 'selection') out.push(`${e.name}${e.name === 'motion' ? ` ${e.args[1]} ${e.args[2]}` : ''}`);
        else if (e.iface === 'wl_pointer' && (e.name === 'enter' || e.name === 'leave')) out.push(`pointer ${e.name}`);
      }
      all.push(...out);
      return out;
    };
    return { c, ids, device, win, heard, all, offer: () => offer };
  }

  it('drops files of the embedder\'s on a window that takes them: mounted, URIs to receive, finish; the pointer comes back', async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    display.input([{ type: 'pointer', x: 5, y: 5 }]);
    await tick();
    a.heard();
    const files = [
      { path: 'a b.txt', blob: new Blob(['hello']) },
      { path: '中文 dir/x.bin', blob: new Blob([new Uint8Array([1, 2, 3])]) },
      { path: '中文 dir/empty', blob: null },
    ];
    display.input([{ type: 'drop', x: 10, y: 8, files }]);
    await tick();
    assert.deepEqual(a.heard(), ['pointer leave', 'source_actions 1', `enter 10 8 ${URIS}`], 'the pointer is the drag\'s');
    assert.equal(host.mounted.size, 0, 'nothing in the box before the client takes it');
    const offer = a.offer();
    a.c.request(offer, 'accept', [0, URIS]);
    a.c.request(offer, 'set_actions', [1, 1]);
    await until(() => host.mounted.size === 1, 'mounted');
    await until(() => a.heard().includes('drop'), 'the drop');
    assert.deepEqual(host.mounted.get('/run/user/0/drop/1'), files);
    const { read, write } = host.pipe();
    a.c.request(offer, 'receive', [URIS, write], [write]);
    assert.equal(await host.drain(read), 'file:///run/user/0/drop/1/a%20b.txt\r\nfile:///run/user/0/drop/1/%E4%B8%AD%E6%96%87%20dir\r\n');
    a.c.request(offer, 'finish');
    a.c.request(offer, 'destroy');
    await until(() => (a.heard(), a.all.lastIndexOf('pointer enter') > a.all.indexOf('drop')), 'the pointer back on the window');
  });

  it("drops the embedder's text; a client that refuses gets leave at once and nothing is mounted; one without a data device, nothing", async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    display.input([{ type: 'drop', x: 10, y: 8, text: 'some text\nand more' }]);
    await tick();
    assert.deepEqual(a.heard().filter((l) => !l.startsWith('pointer')), ['source_actions 1', `enter 10 8 ${TEXTS.join(',')}`]);
    a.c.request(a.offer(), 'accept', [0, TEXTS[0]]);
    a.c.request(a.offer(), 'set_actions', [1, 1]);
    await until(() => a.heard().includes('drop'), 'the drop');
    const { read, write } = host.pipe();
    a.c.request(a.offer(), 'receive', [TEXTS[0], write], [write]);
    assert.equal(await host.drain(read), 'some text\nand more');
    a.c.request(a.offer(), 'destroy');
    // Refused (SDL's way: no type, no action): leave, not after DECIDE_MS.
    const t0 = performance.now();
    display.input([{ type: 'drop', x: 10, y: 8, files: [{ path: 'f', blob: new Blob(['x']) }] }]);
    await tick();
    a.heard();
    a.c.request(a.offer(), 'accept', [0, null]);
    a.c.request(a.offer(), 'set_actions', [0, 0]);
    await until(() => a.heard().includes('leave'), 'leave');
    assert.ok(performance.now() - t0 < 500, 'at once');
    assert.equal(host.mounted.size, 0);
    // No data device: the drop goes to no one, and is done at once.
    const b = await dropClient(host, 2, 0);
    display.update(2, { x: 100, y: 0 });
    display.input([{ type: 'drop', x: 110, y: 8, files: [{ path: 'f', blob: new Blob(['x']) }] }]);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(b.heard().filter((l) => !l.startsWith('pointer')), []);
    assert.equal(host.mounted.size, 0);
  });

  it("waits for both parts of the answer when a client sends them in two writes: accept, then set_actions a while later, or the other way round", async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    const args = { accept: [0, URIS], set_actions: [1, 1] };
    for (const [n, order] of [[1, ['accept', 'set_actions']], [2, ['set_actions', 'accept']]] as const) {
      const done = display.input([{ type: 'drop', x: 10, y: 8, files: [{ path: `f${n}`, blob: new Blob([String(n)]) }] }]);
      await until(() => (a.heard(), a.all.filter((l) => l.startsWith('enter')).length === n), 'enter');
      a.c.request(a.offer(), order[0], args[order[0]]);
      // The second write in a task of its own, well within the second the embedder's drop waits (a busy machine).
      await new Promise((r) => setTimeout(r, 30));
      a.c.request(a.offer(), order[1], args[order[1]]);
      await done;
      await tick();
      a.heard();
      assert.ok(!a.all.includes('leave'), `drop ${n} not refused: ${a.all.join('; ')}`);
      await until(() => (a.heard(), a.all.filter((l) => l === 'drop').length === n), `drop ${n}`);
      assert.ok(host.mounted.has(`/run/user/0/drop/${n}`));
      a.c.request(a.offer(), 'destroy');
    }
  });

  it('follows a drag of the page\'s from window to window, tells the page its dropEffect, leaves; a version 2 device takes without actions', async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    const b = await dropClient(host, 2, 2);
    display.update(2, { x: 100, y: 0 });
    const p = attachPage(display, { width: 200, height: 100, scale: 1 });
    const effects = () => p.toPage.filter((m) => m.type === 'drag').map((m) => (m as { effect: string }).effect);
    try {
      p.fromPage({ type: 'drag', x: 10, y: 5, files: true });
      await until(() => a.heard().some((l) => l.startsWith('enter')), 'enter a');
      p.fromPage({ type: 'drag', x: 12, y: 6, files: true });
      await until(() => a.heard().includes('motion 12 6'), 'motion');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1 | 2, 1]);
      await until(() => effects().join() === 'copy', 'copy');
      assert.ok(a.heard().includes('action 1'), 'the action: copy, all the source does');
      // To b's window: a hears leave, b enter (version 2: no actions; its accept is enough).
      p.fromPage({ type: 'drag', x: 110, y: 5, files: true });
      await until(() => effects().join() === 'copy,none', 'none on b at first');
      assert.ok(a.heard().includes('leave'));
      await until(() => b.heard().some((l) => l.startsWith('enter 10 5')), 'enter b');
      b.c.request(b.offer(), 'accept', [0, URIS]);
      await until(() => effects().join() === 'copy,none,copy', 'copy on b');
      // Off the windows: none; back and out of the screen: leave.
      p.fromPage({ type: 'drag', x: 80, y: 90, files: true });
      await until(() => effects().join() === 'copy,none,copy,none', 'none off the windows');
      assert.ok(b.heard().includes('leave'));
      p.fromPage({ type: 'dragleave' });
      // The page's drop.
      p.fromPage({ type: 'drag', x: 110, y: 5, files: true });
      await until(() => b.heard().some((l) => l.startsWith('enter')), 'enter b again');
      b.c.request(b.offer(), 'accept', [0, URIS]);
      await until(() => effects().at(-1) === 'copy', 'copy');
      p.fromPage({ type: 'drop', x: 110, y: 5, files: [{ path: 'p.txt', blob: new Blob(['page']) }], text: null });
      await until(() => b.heard().includes('drop'), 'the drop');
      assert.deepEqual([...host.mounted.keys()], ['/run/user/0/drop/1']);
      // What the page could not read: not taken, logged.
      p.fromPage({ type: 'drag', x: 10, y: 5, files: true });
      p.fromPage({ type: 'drop', x: 10, y: 5, files: [], text: null, error: 'NotFoundError: gone' });
      await until(() => a.heard().includes('leave'), 'leave');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('refuses what the protocol does: bad actions, a finish before the drop; refuses a bad drop', async () => {
    const { host, display } = startDrops();
    // Each client's window where the last one's was (that client gone with its error); entered.
    const drop = async (a: Awaited<ReturnType<typeof dropClient>>) => {
      display.update(display.windowList().at(-1)!.id, { x: 0, y: 0 });
      const from = a.all.length;
      void display.input([{ type: 'drop', x: 10, y: 8, text: 't' }]);
      await until(() => (a.heard(), a.all.slice(from).some((l) => l.startsWith('enter'))), 'enter');
    };
    for (const [args, code] of [[[8, 0], 1], [[3, 3], 2], [[1, 2], 2]] as const) {
      const a = await dropClient(host, 1);
      await drop(a);
      a.c.request(a.offer(), 'set_actions', args as never);
      await tick();
      assert.deepEqual(a.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [a.offer(), code], JSON.stringify(args));
    }
    const a = await dropClient(host, 1);
    await drop(a);
    a.c.request(a.offer(), 'finish');
    await tick();
    assert.deepEqual(a.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [a.offer(), 0]);
    const blob = new Blob(['x']);
    for (const files of [[{ path: '', blob }], [{ path: 'a/../b', blob }], [{ path: '/a', blob }], [{ path: 'a', blob }, { path: 'a', blob }], [{ path: 'a', blob: 'x' }], [{ path: 'x'.repeat(256), blob }], Array.from({ length: 4097 }, (_, i) => ({ path: `f${i}`, blob })), 'a']) {
      assert.throws(() => display.input([{ type: 'drop', x: 1, y: 1, files: files as never }]), { errno: 22 }, JSON.stringify(files).slice(0, 60));
    }
    assert.throws(() => display.input([{ type: 'drop', x: 1, y: 1 }]), { errno: 22 }, 'neither files nor text');
  });

  it("drops of the embedder's one after another, each once the one before is done; the page's input ends no drag, and the page moves no drop of the embedder's", async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    // A client that takes each drag as it enters (as SDL does).
    const takes = setInterval(() => {
      for (const l of a.heard()) if (l.startsWith('enter')) for (const [name, args] of [['accept', [0, URIS]], ['set_actions', [1, 1]]] as const) a.c.request(a.offer(), name, args as never);
    }, 2);
    try {
      const first = display.input([{ type: 'drop', x: 10, y: 8, files: [{ path: 'one', blob: new Blob(['1']) }] }]);
      const second = display.input([{ type: 'drop', x: 12, y: 9, files: [{ path: 'two', blob: new Blob(['2']) }] }]);
      await first;
      assert.ok(host.mounted.has('/run/user/0/drop/1'), 'the first is done when its input() resolves');
      await second;
      await until(() => (a.heard(), a.all.filter((l) => l === 'drop').length === 2), 'two drops');
      assert.deepEqual([...host.mounted.keys()], ['/run/user/0/drop/1', '/run/user/0/drop/2']);
      assert.deepEqual(a.all.filter((l) => l.startsWith('enter') || l === 'drop' || l === 'leave'), [`enter 10 8 ${URIS}`, 'drop', `enter 12 9 ${URIS}`, 'drop']);
    } finally {
      clearInterval(takes);
    }
    const p = attachPage(display, { width: 200, height: 100, scale: 1 });
    try {
      // The page's drop comes once its files are read (a folder's entries: tasks later): the pointer moving on the
      // page meanwhile does not end the drag.
      p.fromPage({ type: 'drag', x: 10, y: 5, files: true });
      await until(() => (a.heard(), a.all.filter((l) => l.startsWith('enter')).length === 3), 'enter');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => p.toPage.some((m) => m.type === 'drag' && m.effect === 'copy'), 'copy');
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 20, y: 6 }] });
      p.fromPage({ type: 'drop', x: 10, y: 5, files: [{ path: 'dir', blob: null }, { path: 'dir/three', blob: new Blob(['3']) }], text: null });
      await until(() => (a.heard(), a.all.filter((l) => l === 'drop').length === 3), 'the drop after the pointer moved');
      assert.ok(host.mounted.has('/run/user/0/drop/3'));
      assert.ok(!a.all.includes('leave'), 'no leave');
      // A drop of the embedder's waits for its program's answer: the page's input and drags meanwhile neither end
      // nor move it.
      const from = a.all.length;
      const done = display.input([{ type: 'drop', x: 12, y: 9, files: [{ path: 'four', blob: new Blob(['4']) }] }]);
      await until(() => (a.heard(), a.all.slice(from).some((l) => l.startsWith('enter'))), 'enter');
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 21, y: 7 }] });
      p.fromPage({ type: 'drag', x: 150, y: 50, files: true });
      p.fromPage({ type: 'dragleave' });
      await new Promise((r) => setTimeout(r, 20));
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await done;
      await until(() => (a.heard(), a.all.slice(from).includes('drop')), "the embedder's drop");
      assert.deepEqual(a.all.slice(from).filter((l) => l.startsWith('enter') || l === 'drop' || l === 'leave'), [`enter 12 9 ${URIS}`, 'drop']);
      assert.ok(host.mounted.has('/run/user/0/drop/4'));
    } finally {
      p.close();
      display.detach();
    }
  });

  it('a client that destroys its offer while its files go into the box gets no drop; the next drag enters it afresh', async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    let release = (): void => {};
    host.hold = new Promise((r) => (release = r));
    const done = display.input([{ type: 'drop', x: 10, y: 8, files: [{ path: 'f', blob: new Blob(['x']) }] }]);
    await until(() => (a.heard(), a.all.some((l) => l.startsWith('enter'))), 'enter');
    a.c.request(a.offer(), 'accept', [0, URIS]);
    a.c.request(a.offer(), 'set_actions', [1, 1]);
    await until(() => host.hold !== null && (a.heard(), a.all.includes('action 1')), 'taken');
    await new Promise((r) => setTimeout(r, 10));
    a.c.request(a.offer(), 'destroy');
    await tick();
    release();
    await done;
    host.hold = null;
    await until(() => (a.heard(), a.all.includes('leave')), 'leave');
    assert.ok(!a.all.includes('drop'), 'no drop');
    const from = a.all.length;
    const next = display.input([{ type: 'drop', x: 11, y: 8, text: 't' }]);
    await until(() => (a.heard(), a.all.slice(from).some((l) => l.startsWith('enter 11 8'))), 'a new enter, not motion on the old offer');
    a.c.request(a.offer(), 'accept', [0, null]);
    await next;
  });

  it(`keeps the last ${16} drops' files: an older one goes once it is not in use`, async () => {
    const { host, display } = startDrops();
    const a = await dropClient(host, 1);
    const dropOne = async (n: number) => {
      const from = a.all.length;
      const done = display.input([{ type: 'drop', x: 10, y: 8, files: [{ path: `f${n}`, blob: new Blob([String(n)]) }] }]);
      await until(() => (a.heard(), a.all.slice(from).some((l) => l.startsWith('enter'))), `enter ${n}`);
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await done;
      await until(() => (a.heard(), host.mounted.has(`/run/user/0/drop/${n}`) && a.all.slice(from).includes('drop')), `drop ${n}: ${a.all.slice(from)}`);
      a.c.request(a.offer(), 'destroy');
    };
    for (let n = 1; n <= 16; n++) await dropOne(n);
    host.busy.add('/run/user/0/drop/1');
    await dropOne(17);
    assert.equal(host.mounted.size, 17, 'the oldest is in use: it stays');
    host.busy.clear();
    await dropOne(18);
    assert.deepEqual([...host.mounted.keys()].slice(0, 2), ['/run/user/0/drop/3', '/run/user/0/drop/4']);
    assert.equal(host.mounted.size, 16);
  });

  it('shell drag (in-box paths): offers text/uri-list with COPY only, real paths without mounting, enter/leave order, reject/Esc/finish errors', async () => {
    const { host, display, logs } = startDrops();
    const a = await dropClient(host, 1);
    const b = await dropClient(host, 2);
    display.update(2, { x: 100, y: 0 });
    const p = attachPage(display, { width: 200, height: 100, scale: 1 });
    const effects = () => p.toPage.filter((m) => m.type === 'drag').map((m) => (m as { effect: string }).effect);
    try {
      // Enter client a while pointer was on a: pointer leaves, only text/uri-list offered, source_actions = COPY (1).
      display.input([{ type: 'pointer', x: 5, y: 5 }]);
      await tick();
      a.heard();
      p.fromPage({ type: 'drag', x: 10, y: 5, files: true });
      await until(() => a.heard().some((l) => l.startsWith('enter')), 'enter a');
      assert.deepEqual(a.all.slice(-3), ['pointer leave', 'source_actions 1', `enter 10 5 ${URIS}`]);
      // Client negotiates COPY (even when preferring MOVE=2 with COPY|MOVE=3, source only copies).
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1 | 2, 2]);
      await until(() => effects().at(-1) === 'copy', 'effect copy on a');
      assert.ok(a.heard().includes('action 1'), 'negotiated action is COPY');
      // Motion on same surface, then move to b: a gets leave BEFORE b gets enter, effect resets to none.
      p.fromPage({ type: 'drag', x: 14, y: 7, files: true });
      await until(() => a.heard().includes('motion 14 7'), 'motion on a');
      p.fromPage({ type: 'drag', x: 110, y: 5, files: true });
      await until(() => b.heard().some((l) => l.startsWith('enter 10 5')), 'enter b');
      assert.ok(a.heard().includes('leave'), 'a heard leave');
      assert.equal(effects().at(-1), 'none', 'effect none on b until it accepts');
      // Client b refuses by accepting only MOVE (action=2 -> negotiated action=0): effect stays none, drop does not drop.
      b.c.request(b.offer(), 'accept', [0, URIS]);
      b.c.request(b.offer(), 'set_actions', [2, 2]);
      await tick();
      assert.equal(effects().at(-1), 'none', 'move-only client cannot take copy-only drag');
      p.fromPage({ type: 'drop', x: 110, y: 5, files: [], text: null, paths: ['/root/docs/a.txt'] });
      await until(() => b.heard().includes('leave'), 'refused drop sends leave');
      assert.ok(!b.all.includes('drop'), 'refusing client gets no drop');
      assert.equal(host.mounted.size, 0, 'nothing mounted');
      // Esc / cancel while over accepting client a: leave (no drop) and pointer re-enters a.
      const fromA = a.all.length;
      p.fromPage({ type: 'drag', x: 12, y: 6, files: true });
      await until(() => (a.heard(), a.all.slice(fromA).some((l) => l.startsWith('enter 12 6'))), 'enter a again');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => effects().at(-1) === 'copy', 'copy on a');
      p.fromPage({ type: 'dragleave' });
      await until(() => (a.heard(), a.all.slice(fromA).includes('leave') && a.all.slice(fromA).includes('pointer enter')), 'Esc sends leave and restores pointer');
      assert.ok(!a.all.slice(fromA).includes('drop'), 'Esc does not drop');
      // Moving off a onto a shell window (leave + dragleave): a hears drag leave and does NOT get pointer enter while drag goes on.
      const fromA2 = a.all.length;
      p.fromPage({ type: 'drag', x: 12, y: 6, files: true });
      await until(() => (a.heard(), a.all.slice(fromA2).some((l) => l.startsWith('enter'))), 'enter a for leave test');
      p.fromPage({ type: 'leave' });
      p.fromPage({ type: 'dragleave' });
      await until(() => (a.heard(), a.all.slice(fromA2).includes('leave')), 'drag leave on shell handoff');
      await new Promise((r) => setTimeout(r, 10));
      a.heard();
      assert.ok(!a.all.slice(fromA2).includes('pointer enter'), 'pointer stays off client while shell drag moves over page window');
      // Drop real in-box paths (spaces, CJK, #?%, folder) on accepting client a: paths sent ONCE on first drag,
      // pre-drop receive returns the full URI list, leave clears pre-drop data, drop gives exact URIs with no Blob mount.
      const paths = ['/root/docs/a b.txt', '/root/docs/中文 dir', '/root/docs/#?%.txt'];
      const expectedUris = 'file:///root/docs/a%20b.txt\r\nfile:///root/docs/%E4%B8%AD%E6%96%87%20dir\r\nfile:///root/docs/%23%3F%25.txt\r\n';
      const fromA3 = a.all.length;
      p.fromPage({ type: 'drag', x: 15, y: 8, files: true, shell: true, paths });
      await until(() => (a.heard(), a.all.slice(fromA3).some((l) => l.startsWith('enter 15 8'))), 'enter a for shell drop');
      // Subsequent motion without `paths` keeps the pre-drop URI list.
      p.fromPage({ type: 'drag', x: 16, y: 8, files: true, shell: true });
      await until(() => (a.heard(), a.all.slice(fromA3).includes('motion 16 8')), 'motion without paths');
      const offer = a.offer();
      a.c.request(offer, 'accept', [0, URIS]);
      a.c.request(offer, 'set_actions', [1, 1]);
      await until(() => effects().at(-1) === 'copy', 'copy ready');
      const preInBox = host.pipe();
      a.c.request(offer, 'receive', [URIS, preInBox.write], [preInBox.write]);
      assert.equal(await host.drain(preInBox.read), expectedUris, 'in-box pre-drop receive returns full URI list');
      const preWrong = host.pipe();
      a.c.request(offer, 'receive', ['text/plain', preWrong.write], [preWrong.write]);
      assert.equal(await host.drain(preWrong.read), '', 'pre-drop receive for unoffered MIME closes empty');
      p.fromPage({ type: 'drop', x: 16, y: 8, files: [], text: null, paths });
      await until(() => (a.heard(), a.all.slice(fromA3).includes('drop')), 'a receives drop');
      assert.equal(host.mounted.size, 0, 'in-box paths are never mounted');
      const { read, write } = host.pipe();
      a.c.request(offer, 'receive', [URIS, write], [write]);
      assert.equal(await host.drain(read), expectedUris);
      a.c.request(offer, 'finish');
      a.c.request(offer, 'destroy');
      await until(() => (a.heard(), a.all.slice(fromA3).includes('pointer enter')), 'pointer returns after drop');
      // Leaving clears the pre-drop URI list so a stale offer cannot read it after leave.
      const fromLeave = a.all.length;
      p.fromPage({ type: 'drag', x: 15, y: 8, files: true, shell: true, paths });
      await until(() => (a.heard(), a.all.slice(fromLeave).some((l) => l.startsWith('enter 15 8'))), 'enter a before leave');
      const staleOffer = a.offer();
      p.fromPage({ type: 'dragleave' });
      await until(() => (a.heard(), a.all.slice(fromLeave).includes('leave')), 'leave clears pre');
      const afterLeave = host.pipe();
      a.c.request(staleOffer, 'receive', [URIS, afterLeave.write], [afterLeave.write]);
      assert.equal(await host.drain(afterLeave.read), '', 'receive after leave closes empty');
      a.c.request(staleOffer, 'destroy');
      // External drag (no `paths`): pre-drop receive still closes empty (browser withholds filenames until drop).
      const fromExt = a.all.length;
      p.fromPage({ type: 'drag', x: 15, y: 8, files: true });
      await until(() => (a.heard(), a.all.slice(fromExt).some((l) => l.startsWith('enter 15 8'))), 'enter a for external drag');
      const extOffer = a.offer();
      a.c.request(extOffer, 'accept', [0, URIS]);
      a.c.request(extOffer, 'set_actions', [1, 1]);
      await until(() => effects().at(-1) === 'copy', 'external copy ready');
      const preExt = host.pipe();
      a.c.request(extOffer, 'receive', [URIS, preExt.write], [preExt.write]);
      assert.equal(await host.drain(preExt.read), '', 'external pre-drop receive closes empty');
      p.fromPage({ type: 'dragleave' });
      await until(() => (a.heard(), a.all.slice(fromExt).includes('leave')), 'external leave');
      a.c.request(extOffer, 'destroy');
      // Invalid in-box paths are refused and logged without dropping.
      for (const bad of [[], ['rel.txt'], ['/'], ['/a/../b'], ['/a//b'], ['/a\0b'], ['/a', '/a']]) {
        const beforeLogs = logs.length;
        p.fromPage({ type: 'drag', x: 15, y: 8, files: true });
        await tick();
        p.fromPage({ type: 'drop', x: 15, y: 8, files: [], text: null, paths: bad });
        await until(() => logs.length > beforeLogs, `logged bad paths ${JSON.stringify(bad)}`);
      }
      assert.equal(host.mounted.size, 0);
      // Protocol error: finish before drop on a shell drag offer disconnects with invalid_finish (0).
      const c = await dropClient(host, 3);
      display.update(3, { x: 0, y: 50 });
      p.fromPage({ type: 'drag', x: 10, y: 55, files: true });
      await until(() => c.heard().some((l) => l.startsWith('enter')), 'enter c');
      c.c.request(c.offer(), 'accept', [0, URIS]);
      c.c.request(c.offer(), 'set_actions', [1, 1]);
      c.c.request(c.offer(), 'finish');
      await tick();
      assert.deepEqual(c.c.events().find((e) => e.name === 'error')?.args.slice(0, 2), [c.offer(), 0]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('rejecting unoffered accept MIME treats offer as none; mounting ignores page drag/dragleave; host drop is isolated from shell drag; drop errors do not stick target; CSD shadow reports actual entered window', async () => {
    // 1. dropData validation: distinct 'paths is not a list', unpaired surrogate, PATH_MAX.
    assert.throws(() => dropData([], null, 'not-a-list'), (e: Error & { errno?: number }) => e.errno === 22 && e.message.includes('paths is not a list'));
    assert.throws(() => dropData([], null, []), (e: Error & { errno?: number }) => e.errno === 22 && e.message.includes('paths is not a list'));
    assert.throws(() => dropData([], null, ['/root/\uD800']), { errno: 22 });
    assert.throws(() => dropData([{ path: 'a\uD800.txt', blob: new Blob() }], null), { errno: 22 });
    const tooLong = '/' + Array(21).fill('a'.repeat(200)).join('/');
    assert.throws(() => dropData([], null, [tooLong]), { errno: 22 });

    const { host, display, logs } = startDrops();
    const a = await dropClient(host, 1);
    const b = await dropClient(host, 2);
    const p = attachPage(display, { width: 200, height: 100, scale: 1 });
    const dragMsgs = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'drag' }> => m.type === 'drag');
    try {
      // 2. Client accepts an unoffered MIME type -> treated as none; drop sends leave (not drop).
      const beforeInvalid = a.all.length;
      p.fromPage({ type: 'drag', x: 10, y: 8, files: true, shell: true, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeInvalid).some((l) => l.startsWith('enter'))), 'enter a');
      a.c.request(a.offer(), 'accept', [0, 'image/png']);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await tick();
      assert.notEqual(dragMsgs().at(-1)?.effect, 'copy', 'unoffered MIME does not yield copy');
      p.fromPage({ type: 'drop', x: 10, y: 8, files: [], text: null, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeInvalid).includes('leave')), 'unoffered accept gets leave');
      assert.ok(!a.all.slice(beforeInvalid).includes('drop'), 'no drop for unoffered MIME');
      // Same for text drag accepting text/uri-list.
      const beforeTextInvalid = a.all.length;
      p.fromPage({ type: 'drag', x: 10, y: 8, files: false });
      await until(() => (a.heard(), a.all.slice(beforeTextInvalid).some((l) => l.startsWith('enter'))), 'enter a text');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await tick();
      p.fromPage({ type: 'drop', x: 10, y: 8, files: [], text: 'hello' });
      await until(() => (a.heard(), a.all.slice(beforeTextInvalid).includes('leave')), 'text drag rejects uri-list accept');
      assert.ok(!a.all.slice(beforeTextInvalid).includes('drop'));

      // 3. While external drop is mounting, page drag/dragleave/drop are ignored and do not cancel the drop.
      const beforeMount = a.all.length;
      p.fromPage({ type: 'drag', x: 10, y: 8, files: true });
      await until(() => (a.heard(), a.all.slice(beforeMount).some((l) => l.startsWith('enter'))), 'enter for mount hold');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy', 'copy before mount');
      let release!: () => void;
      host.hold = new Promise<void>((r) => (release = r));
      p.fromPage({ type: 'drop', x: 10, y: 8, files: [{ path: 'held.txt', blob: new Blob(['ok']) }], text: null });
      await tick();
      const logsBefore = logs.length;
      p.fromPage({ type: 'drag', x: 15, y: 8, files: true });
      p.fromPage({ type: 'dragleave' });
      p.fromPage({ type: 'drop', x: 15, y: 8, files: [{ path: 'late.txt', blob: new Blob(['no']) }], text: null });
      await tick();
      assert.ok(logs.length > logsBefore, 'late drop during mount is refused and logged');
      release();
      host.hold = null;
      await until(() => (a.heard(), a.all.slice(beforeMount).includes('drop')), 'held drop still completes');
      a.c.request(a.offer(), 'destroy');

      // 4. Embedder input() drop is isolated from shell drag: cancels active shell drag with effect=none, then emits no ToPage drag.
      const beforeIso = a.all.length;
      p.fromPage({ type: 'drag', x: 10, y: 8, files: true, shell: true, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeIso).some((l) => l.startsWith('enter'))), 'shell enter');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy' && dragMsgs().at(-1)?.shell === true, 'shell copy');
      const countBeforeHost = dragMsgs().length;
      const hostDone = display.input([{ type: 'drop', x: 10, y: 8, text: 'from-host' }]);
      await until(() => (a.heard(), a.all.slice(beforeIso).some((l) => l.includes('text/plain'))), 'host drop enters');
      // Shell drag received a single effect: 'none' cancellation; host drop's accept sends NO ToPage drag.
      assert.equal(dragMsgs().length, countBeforeHost + 1);
      assert.deepEqual(dragMsgs().at(-1), { type: 'drag', effect: 'none', shell: true, window: -1 });
      a.c.request(a.offer(), 'accept', [0, TEXTS[0]]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await hostDone;
      assert.equal(dragMsgs().length, countBeforeHost + 1, 'host drop emitted no ToPage drag');
      a.c.request(a.offer(), 'destroy');
      await tick();
      a.heard();
      // B1: Shell drag continues after host drop with shell: true (no paths) -> still classified as shell, gets copy and drops!
      const beforeRecover = a.all.length;
      p.fromPage({ type: 'drag', x: 12, y: 8, files: true, shell: true });
      await until(() => (a.heard(), a.all.slice(beforeRecover).some((l) => l.startsWith('enter 12 8'))), 'shell recovers enter');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy' && dragMsgs().at(-1)?.shell === true && dragMsgs().at(-1)?.window === 1, 'shell recovers copy with shell: true');
      const recOffer = a.offer();
      p.fromPage({ type: 'drop', x: 12, y: 8, files: [], text: null, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeRecover).includes('drop')), 'recovered shell drop delivered');
      const recPipe = host.pipe();
      a.c.request(recOffer, 'receive', [URIS, recPipe.write], [recPipe.write]);
      assert.equal(await host.drain(recPipe.read), 'file:///root/a.txt\r\n', 'recovered shell drop delivers real URI list');
      a.c.request(recOffer, 'finish');
      a.c.request(recOffer, 'destroy');

      // 5. If drop() throws (e.g. host.mountFiles fails), target is cleared, leave is sent, and next drag is not stuck.
      const origMount = host.mountFiles;
      host.mountFiles = async () => { throw new Error('boom'); };
      const beforeFail = a.all.length;
      p.fromPage({ type: 'drag', x: 10, y: 8, files: true });
      await until(() => (a.heard(), a.all.slice(beforeFail).some((l) => l.startsWith('enter'))), 'enter before fail');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy', 'copy before fail');
      p.fromPage({ type: 'drop', x: 10, y: 8, files: [{ path: 'fail.txt', blob: new Blob(['x']) }], text: null });
      await until(() => (a.heard(), a.all.slice(beforeFail).includes('leave')), 'mount failure sends leave');
      host.mountFiles = origMount;
      // Follow-up drag enters cleanly (target was not stuck).
      const afterFail = a.all.length;
      p.fromPage({ type: 'drag', x: 12, y: 8, files: true, shell: true, paths: ['/root/ok.txt'] });
      await until(() => (a.heard(), a.all.slice(afterFail).some((l) => l.startsWith('enter 12 8'))), 'next drag enters');
      p.fromPage({ type: 'dragleave' });
      await until(() => (a.heard(), a.all.slice(afterFail).includes('leave')), 'next drag leaves');

      // 6. CSD shadow pass-through -> moving into bare body of underlying window a:
      // top window b at x=-15 covers x=0..25 with input region only at x=0..10 (screen x=-15..-5), so screen x=5..24
      // is b's transparent shadow over a, and screen x=30..39 is bare a. Moving from x=5 to x=35 keeps the same
      // entered surface (motion, no leave, no none) and drops cleanly onto a.
      display.update(2, { x: -15, y: 0, focused: true });
      const reg = b.c.id('wl_region');
      b.c.request(b.ids.compositor, 'create_region', [reg]);
      b.c.request(reg, 'add', [0, 0, 10, 20]);
      b.c.request(b.win.surface, 'set_input_region', [reg]);
      b.c.request(b.win.surface, 'commit');
      await tick();
      const beforeShadow = a.all.length;
      p.fromPage({ type: 'drag', x: 5, y: 8, files: true, shell: true, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeShadow).some((l) => l.startsWith('enter 5 8'))), 'shadow hits underlying window a');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy' && dragMsgs().at(-1)?.window === 1, 'ToPage reports actual entered window id 1');
      const msgsAtShadow = dragMsgs().length;
      p.fromPage({ type: 'drag', x: 35, y: 8, files: true, shell: true });
      await until(() => (a.heard(), a.all.slice(beforeShadow).includes('motion 35 8')), 'moving from shadow to bare body keeps same surface');
      assert.equal(dragMsgs().length, msgsAtShadow, 'no redundant none/copy when surface stays on window a');
      const shadowOffer = a.offer();
      p.fromPage({ type: 'drop', x: 35, y: 8, files: [], text: null, paths: ['/root/a.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeShadow).includes('drop')), 'drop after shadow-to-body succeeds');
      const shadowPipe = host.pipe();
      a.c.request(shadowOffer, 'receive', [URIS, shadowPipe.write], [shadowPipe.write]);
      assert.equal(await host.drain(shadowPipe.read), 'file:///root/a.txt\r\n');
      a.c.request(shadowOffer, 'finish');
      a.c.request(shadowOffer, 'destroy');

      // 7. A1: Subsurface with empty input region over window a: moving from parent onto the subsurface stays on
      // parent surface (motion, no leave, no none) and drops cleanly.
      display.update(2, { x: 100, y: 0 });
      const sc = bindGlobal(a.c, a.ids, 'wl_subcompositor');
      const child = surfaceWith(a.c, host, a.ids, 15, 20, BLUE);
      const sub = a.c.id('wl_subsurface');
      a.c.request(sc, 'get_subsurface', [sub, child.surface, a.win.surface]);
      a.c.request(sub, 'set_position', [15, 0]);
      const emptyReg = a.c.id('wl_region');
      a.c.request(a.ids.compositor, 'create_region', [emptyReg]);
      a.c.request(child.surface, 'set_input_region', [emptyReg]);
      a.c.request(child.surface, 'commit');
      a.c.request(a.win.surface, 'commit');
      await tick();
      const beforeSub = a.all.length;
      p.fromPage({ type: 'drag', x: 5, y: 8, files: true, shell: true, paths: ['/root/sub.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeSub).some((l) => l.startsWith('enter 5 8'))), 'enter parent surface');
      a.c.request(a.offer(), 'accept', [0, URIS]);
      a.c.request(a.offer(), 'set_actions', [1, 1]);
      await until(() => dragMsgs().at(-1)?.effect === 'copy' && dragMsgs().at(-1)?.window === 1, 'parent accepted copy');
      const msgsAtParent = dragMsgs().length;
      p.fromPage({ type: 'drag', x: 20, y: 8, files: true, shell: true });
      await until(() => (a.heard(), a.all.slice(beforeSub).includes('motion 20 8')), 'moving over empty-input subsurface keeps parent surface');
      assert.equal(dragMsgs().length, msgsAtParent, 'no none sent over empty-input subsurface');
      const subOffer = a.offer();
      p.fromPage({ type: 'drop', x: 20, y: 8, files: [], text: null, paths: ['/root/sub.txt'] });
      await until(() => (a.heard(), a.all.slice(beforeSub).includes('drop')), 'drop over empty-input subsurface succeeds');
      const subPipe = host.pipe();
      a.c.request(subOffer, 'receive', [URIS, subPipe.write], [subPipe.write]);
      assert.equal(await host.drain(subPipe.read), 'file:///root/sub.txt\r\n');
      a.c.request(subOffer, 'finish');
      a.c.request(subOffer, 'destroy');
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: an agent\'s input and the user\'s (arbiter.ts)', () => {
  /** A display on a page whose agent times are short, a client with a pointer and keyboard on its 20 × 20 window. */
  async function seat(agent = { quietMs: 40, idleMs: 60 }) {
    const { host, display } = start({ width: 100, height: 100 });
    const c = await connect(host);
    const ids = await c.setup();
    const pointer = c.id('wl_pointer');
    const keyboard = c.id('wl_keyboard');
    c.request(ids.seat, 'get_pointer', [pointer]);
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    await c.window(host, ids, 20, 20, solid(20, 20, [0, 0, 255, 255]));
    const page = new MessageChannel();
    const painter = new MessageChannel();
    const toPage: ToPage[] = [];
    page.port1.onmessage = (ev) => toPage.push(ev.data);
    display.attach({ page: page.port2, painter: painter.port2, width: 100, height: 100, scale: 1, visible: true, shell: null, clipboard: false, agent });
    c.events();
    const heard = (): string[] => c.events().filter((e) => (e.id === pointer || e.id === keyboard) && ['button', 'key', 'motion'].includes(e.name)).map((e) => `${e.name}(${e.args.slice(e.name === 'motion' ? 1 : 2).join(',')})`);
    const operators = () => toPage.filter((m): m is Extract<ToPage, { type: 'operator' }> => m.type === 'operator').map((m) => m.operator);
    return { display, heard, operators, fromPage: (m: FromPage) => page.port1.postMessage(m), close: () => (page.port1.close(), painter.port1.close()) };
  }
  const agent = { source: 'agent' } as const;

  it('refuses an agent\'s input whole while the user holds a button, and within the quiet time after; the embedder\'s own goes on', async () => {
    const s = await seat();
    s.fromPage({ type: 'input', events: [{ type: 'pointer', x: 5, y: 5 }, { type: 'button', pressed: true }] });
    let seen: string[] = [];
    await until(() => (seen.push(...s.heard()), seen.includes('button(272,1)')), 'the user\'s press');
    assert.throws(() => s.display.input([{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }], agent), { errno: 16, message: /holds a key or button/ });
    assert.throws(() => s.display.update(1, { state: 'maximized' }, agent), { errno: 16 });
    assert.throws(() => s.display.close(1, agent), { errno: 16 });
    // Input with no source is the embedder's own: as before.
    s.display.input([{ type: 'key', key: 'KeyB', pressed: true }, { type: 'key', key: 'KeyB', pressed: false }]);
    await tick();
    assert.deepEqual(s.heard(), ['key(48,1)', 'key(48,0)'], 'none of the agent\'s keys came');
    s.fromPage({ type: 'input', events: [{ type: 'button', pressed: false }] });
    seen = [];
    await until(() => (seen.push(...s.heard()), seen.includes('button(272,0)')), 'the user\'s release');
    assert.throws(() => s.display.input([{ type: 'pointer', x: 6, y: 6 }], agent), { errno: 16, message: /ms more/ });
    await new Promise((r) => setTimeout(r, 50));
    await s.display.input([{ type: 'pointer', x: 6, y: 6 }], agent);
    await tick();
    assert.deepEqual(s.heard(), ['motion(6,6)']);
    s.close();
  });

  it('releases what the agent holds before the user\'s input, and refuses the agent\'s next call once (ECANCELED)', async () => {
    const s = await seat();
    await s.display.input([{ type: 'pointer', x: 8, y: 8 }, { type: 'button', pressed: true }, { type: 'key', key: 'ShiftLeft', pressed: true }], agent);
    await tick();
    assert.deepEqual(s.heard(), ['motion(8,8)', 'button(272,1)', 'key(42,1)']);
    s.fromPage({ type: 'input', events: [{ type: 'pointer', x: 3, y: 4 }] });
    const seen: string[] = [];
    await until(() => (seen.push(...s.heard()), seen.includes('motion(3,4)')), 'the user\'s move');
    // Released first, last pressed first; then the user's move.
    assert.deepEqual(seen, ['key(42,0)', 'button(272,0)', 'motion(3,4)']);
    assert.throws(() => s.display.input([{ type: 'button', pressed: false }], agent), { errno: 125, message: /released/ });
    // Told once; then the quiet time, then the agent again.
    assert.throws(() => s.display.input([{ type: 'pointer', x: 9, y: 9 }], agent), { errno: 16 });
    await new Promise((r) => setTimeout(r, 50));
    await s.display.input([{ type: 'pointer', x: 9, y: 9 }], agent);
    await tick();
    assert.deepEqual(s.heard(), ['motion(9,9)']);
    s.close();
  });

  it('checks an agent\'s coordinates against the output they were worked out for (ESTALE)', async () => {
    const { display } = start({ width: 64, height: 48, scale: 2 });
    assert.throws(() => display.input([{ type: 'pointer', x: 1, y: 1 }], { source: 'agent', output: { width: 64, height: 48, scale: 1 } }), { errno: 116, message: /64x48 at scale 2 now, not 64x48 at scale 1/ });
    await display.input([{ type: 'pointer', x: 1, y: 1 }], { source: 'agent', output: { width: 64, height: 48, scale: 2 } });
    assert.throws(() => display.input([], { source: 'robot' } as never), { errno: 22 });
  });

  it('tells the page who operates once an agent has, and only then; the agent\'s pointer until its idle time runs out', async () => {
    const s = await seat({ quietMs: 20, idleMs: 60 });
    s.fromPage({ type: 'input', events: [{ type: 'pointer', x: 2, y: 2 }] });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(s.operators(), [], 'no agent yet: nothing is sent');
    await s.display.input([{ type: 'pointer', x: 30, y: 40 }], agent);
    await until(() => s.operators().length === 1, 'the agent operates');
    assert.deepEqual(s.operators()[0], { who: 'agent', pointer: { x: 30, y: 40 }, holding: false, wait: 0 });
    assert.equal(s.display.operator().who, 'agent');
    await until(() => s.operators().length === 2, 'the agent stopped');
    assert.deepEqual(s.operators()[1], { who: null, pointer: null, holding: false, wait: 0 });
    // The user: holding, and then nobody again.
    s.fromPage({ type: 'input', events: [{ type: 'button', pressed: true }] });
    await until(() => s.operators().at(-1)?.holding === true, 'the user holds');
    s.fromPage({ type: 'input', events: [{ type: 'button', pressed: false }] });
    await until(() => s.operators().at(-1)?.who === null, 'quiet again');
    s.close();
  });
});

describe('display: capture()', () => {
  it('scales the output down to fit, averaging; gives a region, a window, and the output and windows with them', async () => {
    const { host, display } = start({ width: 40, height: 20, scale: 2 });
    const c = await connect(host);
    const ids = await c.setup();
    // 10 × 5 units, 20 × 10 pixels, at (0, 0): left half red, right half blue.
    const px = new Uint8Array(20 * 10 * 4);
    for (let i = 0; i < 200; i++) px.set(i % 20 < 10 ? [0, 0, 255, 255] : [255, 0, 0, 255], i * 4);
    await c.window(host, ids, 20, 10, px, { scale: 2 });
    const whole = await display.capture();
    assert.deepEqual([whole.width, whole.height, whole.area, whole.output], [40, 20, { x: 0, y: 0, width: 40, height: 20 }, { width: 40, height: 20, scale: 2 }]);
    assert.deepEqual(whole.windows, display.windowList());
    const half = await display.capture({ maxSide: 20 });
    const img = decodePng(half.png);
    assert.deepEqual([half.width, half.height, img.width, img.height], [20, 10, 20, 10]);
    assert.deepEqual(pixel(img, 0, 0), [255, 0, 0, 255]);
    assert.deepEqual(pixel(img, 7, 0), [0, 0, 255, 255]);
    assert.deepEqual(pixel(img, 12, 7), [0x20, 0x20, 0x20, 255]);
    const few = await display.capture({ maxPixels: 200 });
    assert.deepEqual([few.width, few.height], [20, 10]);
    const region = await display.capture({ region: { x: 8, y: 2, width: 100, height: 4 }, maxSide: 1000 });
    assert.deepEqual([region.width, region.height, region.area], [32, 4, { x: 8, y: 2, width: 32, height: 4 }]);
    assert.deepEqual(pixel(decodePng(region.png), 0, 0), [255, 0, 0, 255]);
    assert.deepEqual(pixel(decodePng(region.png), 4, 0), [0, 0, 255, 255]);
    const win = await display.capture({ window: 1, maxSide: 10 });
    assert.deepEqual([win.width, win.height, win.area], [10, 5, { x: 0, y: 0, width: 20, height: 10 }]);
    await assert.rejects(display.capture({ region: { x: 50, y: 0, width: 4, height: 4 } }), { errno: 22 });
    await assert.rejects(display.capture({ window: 1, region: { x: 0, y: 0, width: 4, height: 4 } }), { errno: 22 });
    await assert.rejects(display.capture({ maxSide: 0 }), { errno: 22 });
  });
});

/**
 * A host whose box has the desktop entries in `entries` (in /usr/share/applications) and the programs in `programs`, for
 * launch(); what it starts is process 99, 100, …, and never quits.
 */
class AppsHost extends FakeHost {
  readonly entries = new Map<string, string>();
  readonly programs = new Set<string>();
  nextPid = 99;
  private readonly dir = '/usr/share/applications';
  private entry(p: string): string | undefined {
    return p.startsWith(`${this.dir}/`) ? this.entries.get(p.slice(this.dir.length + 1)) : undefined;
  }
  readonly boxFiles: NonNullable<DisplayHost['boxFiles']> = {
    list: async (p) => (p === this.dir ? [...this.entries.keys()].map((name) => ({ name, dir: false })) : null),
    stat: async (p) =>
      p === this.dir ? { dir: true, mode: 0o755, size: 0 } : this.programs.has(p) ? { dir: false, mode: 0o755, size: 1 } : this.entry(p) !== undefined ? { dir: false, mode: 0o644, size: this.entry(p)!.length } : null,
    read: async (p) => (this.entry(p) !== undefined ? new TextEncoder().encode(this.entry(p)) : null),
    copyDir: async () => {},
    watch: () => () => {},
  };
  readonly spawned: { argv: string[]; env: Record<string, string> }[] = [];
  readonly spawn = async (_path: string, argv: string[], env: Record<string, string>): Promise<{ pid: number; exited: Promise<{ status: number; stderr: string }>; off(): void }> => {
    this.spawned.push({ argv, env });
    return { pid: this.nextPid++, exited: new Promise(() => {}), off: () => {} };
  };
}

describe('display: web windows (docs/desktop.md 网页窗口)', () => {
  const PLACEHOLDER = [0x3c, 0x44, 0x52, 255];
  const layoutOf = (p: ReturnType<typeof attachPage>) => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)?.windows ?? [];
  /** A Link entry to `url`; the Portal's address of a page of the box's (as the embedder answers). */
  const link = (name: string, url = 'http://localhost:8123/index.html'): string => `[Desktop Entry]\nType=Link\nName=${name}\nURL=${url}\n`;
  const portalOf = (a: WebAsk): string => `http://127.0.0.1:8080/__portal__/b/${a.port}/${a.path.slice(1)}`;
  /**
   * A display with a client that has a keyboard and a pointer, and its 200 × 200 window at (0, 0); a Link to a page of
   * the box's (notes.desktop), which the embedder lets open.
   */
  async function setup() {
    const host = new AppsHost();
    host.entries.set('notes.desktop', link('Notes'));
    const display = new Display(host, { width: 400, height: 300 });
    display.asker = (a) => queueMicrotask(() => display.webAnswer(a.ask, { url: portalOf(a) }));
    display.start();
    const c = await connect(host);
    const ids = await c.setup();
    const keyboard = c.id('wl_keyboard');
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    c.request(ids.seat, 'get_pointer', [pointer]);
    const win = await c.window(host, ids, 200, 200, solid(200, 200, [0, 0, 255, 255]));
    return { host, display, c, keyboard, pointer, win };
  }
  const page = (display: Display) => attachPage(display, { width: 400, height: 300, scale: 1 }, true, SHELL);
  /** The names of the events of object `id` among the client's since the last call. */
  const names = (c: TestClient, id: number): string[] => c.events().filter((e) => e.id === id).map((e) => e.name);

  it("opens only on a page; is in the stack with the clients' windows, on top with the keyboard (the client is told it left); pictures show a placeholder", async () => {
    const { display, c, keyboard } = await setup();
    await assert.rejects(display.launch('notes.desktop'), (err: Error & { errno?: number }) => err.errno === 95 && /needs the display on a page/.test(err.message));
    const p = page(display);
    try {
      c.events();
      assert.equal(await display.launch('notes.desktop'), 2);
      // Placed as the second new window is (32 on, and its frame); its size within the work area: the output less the panel and a title bar.
      const [first, web] = display.windowList();
      assert.deepEqual(web, { id: 2, title: 'Notes', appId: '', x: 5, y: 35, width: 390, height: 224, focused: true, pid: 0, state: 'normal', decorated: true, resizable: true, app: 'notes.desktop', kind: 'web', url: 'http://localhost:8123/index.html' });
      assert.deepEqual([first.id, first.focused, first.kind], [1, false, undefined]);
      await tick();
      assert.deepEqual(names(c, keyboard), ['leave']);
      await until(() => layoutOf(p).length === 2, 'the layout with the web window');
      const [w1, w2] = layoutOf(p);
      assert.deepEqual([w1.id, w2.id, w2.surfaces, w2.hidden], [1, 2, [], false]);
      assert.deepEqual(w2.web, { app: 'notes.desktop', url: 'http://127.0.0.1:8080/__portal__/b/8123/index.html' });
      assert.deepEqual(w2.frame, { x: 0, y: 0, width: 400, height: 264, title: 30, border: 5 });
      // The client's window again: it has the keyboard back and is raised over the web window.
      display.update(1, { focused: true });
      await tick();
      assert.deepEqual(names(c, keyboard), ['enter', 'modifiers']);
      assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[2, false], [1, true]]);
      // The output's picture: the web window's place is a placeholder (what it shows is the page's), the client's window over it.
      const png = decodePng(await display.screenshot());
      assert.deepEqual(pixel(png, 300, 200), PLACEHOLDER);
      assert.deepEqual(pixel(png, 100, 100), [255, 0, 0, 255]);
      // A picture of it alone: not to be had, in the words the agent's tools pass on (src/agent/desktop.ts).
      await assert.rejects(display.screenshot({ window: 2 }), (err: Error & { errno?: number }) => err.errno === 95 && err.message === 'window 2 is a web window: its content is not in pictures');
      const shot = await display.capture({ maxSide: 200 });
      assert.deepEqual([shot.width, shot.windows.map((w) => w.kind ?? 'wayland')], [200, ['web', 'wayland']]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('update() and close() take effect at once: place, size, maximized, fullscreen, minimized; the keyboard goes back', async () => {
    const { display, c, keyboard } = await setup();
    const p = page(display);
    try {
      const id = await display.launch('notes.desktop');
      const web = () => display.windowList().find((w) => w.id === id)!;
      display.update(id, { x: 50, y: 60, width: 150, height: 100 });
      assert.deepEqual([web().x, web().y, web().width, web().height], [50, 60, 150, 100]);
      display.update(id, { state: 'maximized' });
      assert.deepEqual([web().state, web().x, web().y, web().width, web().height], ['maximized', 0, 30, 400, 234]);
      display.update(id, { state: 'fullscreen' });
      assert.deepEqual([web().state, web().x, web().y, web().width, web().height], ['fullscreen', 0, 0, 400, 300]);
      await until(() => layoutOf(p).find((w) => w.id === id)?.frame === null, 'no frame in fullscreen');
      display.update(id, { state: 'normal' });
      assert.deepEqual([web().state, web().x, web().y, web().width, web().height], ['normal', 50, 60, 150, 100]);
      c.events();
      display.update(id, { state: 'minimized' });
      assert.deepEqual([web().state, web().focused, display.windowList()[0].focused], ['minimized', false, true]);
      await tick();
      assert.deepEqual(names(c, keyboard), ['enter', 'modifiers']);
      await until(() => layoutOf(p).find((w) => w.id === id)?.hidden === true, 'hidden on the page');
      display.update(id, { focused: true });
      assert.deepEqual([web().state, web().focused], ['normal', true]);
      assert.throws(() => display.update(id, { state: 'sideways' as never }), { errno: 22 });
      display.close(id);
      assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[1, true]]);
      assert.throws(() => display.close(id), { errno: 2 });
    } finally {
      p.close();
      display.detach();
    }
  });

  it("a press on a web window's frame moves, resizes, maximizes or raises it, and goes to no client under it", async () => {
    const { display, c, pointer } = await setup();
    const p = page(display);
    try {
      const id = await display.launch('notes.desktop');
      display.update(id, { width: 150, height: 100 });
      const web = () => display.windowList().find((w) => w.id === id)!;
      /** The page's press on the frame at (x, y), part `part` (FromPage press, then its input), moves to `to`, and the release. */
      const press = async (part: number, x: number, y: number, to: [number, number][], button: 'left' | 'right' = 'left') => {
        p.fromPage({ type: 'press', window: id, part, x, y });
        p.fromPage({ type: 'input', events: [{ type: 'pointer', x, y }, { type: 'button', button, pressed: true }] });
        for (const [px, py] of to) p.fromPage({ type: 'input', events: [{ type: 'pointer', x: px, y: py }] });
        p.fromPage({ type: 'input', events: [{ type: 'button', button, pressed: false }] });
        await new Promise((r) => setTimeout(r, 20));
      };
      c.events();
      // The title bar, over the client's window (0, 0, 200 × 200): dragged by (50, 30).
      await press(16, 100, 50, [[120, 60], [150, 80]]);
      assert.deepEqual([web().x, web().y, web().width], [55, 65, 150]);
      // Twice in a row: maximized; twice again: back.
      await press(16, 100, 80, []);
      await press(16, 100, 80, []);
      assert.equal(web().state, 'maximized');
      // (Moved no further than 8 units: it stays maximized, docs/display.md 窗口管理 拖离还原.)
      await press(16, 100, 10, [[108, 18]]);
      await press(16, 100, 10, []);
      assert.deepEqual([web().state, web().x, web().y], ['normal', 55, 65]);
      // The left border: 20 wider to the left, its right edge where it was.
      await press(4, 84, 150, [[64, 150]]);
      assert.deepEqual([web().x, web().width, web().x + web().width], [35, 170, 205]);
      // Another button (part 0): raised over the client's window, nothing more.
      display.update(1, { focused: true });
      await press(0, 100, 90, [[150, 150]], 'right');
      assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[1, false], [id, true]]);
      assert.deepEqual([web().x, web().y], [35, 65]);
      // (The pointer's coming and going over the frame is the page's to tell: webwin.ts says it left the clients' windows.)
      const got = names(c, pointer);
      assert.ok(!got.includes('button'), `the client under the frame heard of no press: ${got.join(' ')}`);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("an agent's button held: the user's press on a web window's frame lets it go first, and drags the window", async () => {
    const { display } = await setup();
    const p = page(display);
    try {
      const id = await display.launch('notes.desktop');
      display.update(id, { width: 150, height: 100 });
      const web = () => display.windowList().find((w) => w.id === id)!;
      await display.input([{ type: 'pointer', x: 300, y: 250 }, { type: 'button', button: 'left', pressed: true }], { source: 'agent' });
      p.fromPage({ type: 'press', window: id, part: 16, x: 100, y: 50 });
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 100, y: 50 }, { type: 'button', button: 'left', pressed: true }] });
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 150, y: 80 }] });
      p.fromPage({ type: 'input', events: [{ type: 'button', button: 'left', pressed: false }] });
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([web().x, web().y], [55, 65]);
      assert.equal(display.operator().who, 'user');
    } finally {
      p.close();
      display.detach();
    }
  });

  it("a Link to a page of the box's opens once the embedder says where: refused with no embedder; its answer; other addresses not asked about", async () => {
    const { host, display } = await setup();
    host.entries.set('site.desktop', link('Site', 'https://example.com/a'));
    host.entries.set('outside.desktop', link('Outside', 'http://192.168.1.2:8123/'));
    host.entries.set('tls.desktop', link('TLS', 'https://localhost:8443/'));
    host.entries.set('ftp.desktop', link('Files', 'ftp://localhost/'));
    host.entries.set('user.desktop', link('User', 'http://u:p@localhost:8123/'));
    host.entries.set('query.desktop', link('Query', 'http://app.localhost:3000/a/b?c=1#d'));
    const p = page(display);
    const asked: WebAsk[] = [];
    try {
      display.asker = null;
      await assert.rejects(display.launch('notes.desktop'), (err: Error & { errno?: number }) => err.errno === 13 && /no embedder/.test(err.message));
      let answer: (a: WebAsk) => unknown = (a) => ({ url: portalOf(a) });
      display.asker = (a) => {
        asked.push(a);
        queueMicrotask(() => display.webAnswer(a.ask, answer(a)));
      };
      const id = await display.launch('query.desktop');
      assert.deepEqual(asked, [{ ask: asked[0].ask, app: 'query.desktop', url: 'http://app.localhost:3000/a/b?c=1#d', port: 3000, path: '/a/b?c=1#d' }]);
      const w = display.windowList().find((x) => x.id === id)!;
      assert.deepEqual([w.title, w.app, w.kind, w.url, w.pid], ['Query', 'query.desktop', 'web', 'http://app.localhost:3000/a/b?c=1#d', 0]);
      await until(() => layoutOf(p).some((x) => x.id === id && x.web?.url === 'http://127.0.0.1:8080/__portal__/b/3000/a/b?c=1#d'), "the Portal's address on the page");
      answer = () => ({ error: 'EACCES: not this one', errno: 13 });
      await assert.rejects(display.launch('notes.desktop'), (err: Error & { errno?: number }) => err.errno === 13 && /not this one/.test(err.message));
      answer = () => ({ url: 'javascript:alert(1)' });
      await assert.rejects(display.launch('notes.desktop'), { errno: 13 });
      // Not asked about: not a page of the box's own server (EOPNOTSUPP), a user name, files to open (EINVAL).
      const n = asked.length;
      for (const other of ['site.desktop', 'outside.desktop', 'tls.desktop', 'ftp.desktop']) await assert.rejects(display.launch(other), { errno: 95 }, other);
      await assert.rejects(display.launch('user.desktop'), { errno: 22 });
      await assert.rejects(display.launch('notes.desktop', { files: ['/tmp/x'] }), { errno: 22 });
      assert.equal(asked.length, n);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('at most 16 web windows; detach() closes them all', async () => {
    const { display } = await setup();
    const p = page(display);
    try {
      for (let i = 0; i < 16; i++) await display.launch('notes.desktop');
      await assert.rejects(display.launch('notes.desktop'), { errno: 11 });
      await until(() => layoutOf(p).length === 17, 'the layout with them');
      display.detach();
      assert.deepEqual(display.windowList().map((w) => w.id), [1]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("a desktop's shell (ShellMetrics.left): new windows start right of its icons, of both kinds; without one as before", async () => {
    const host = new AppsHost();
    host.entries.set('notes.desktop', link('Notes'));
    // Room for the web window (800 × 600) 32 on: else it would start the cascade over (where a new window goes, below).
    const display = new Display(host, { width: 1280, height: 800 });
    display.asker = (a) => queueMicrotask(() => display.webAnswer(a.ask, { url: portalOf(a) }));
    display.start();
    const p = attachPage(display, { width: 1280, height: 800, scale: 1 }, true, { ...SHELL, left: 110 } as typeof SHELL);
    try {
      const c = await connect(host);
      const ids = await c.setup();
      await c.window(host, ids, 20, 20, solid(20, 20, [0, 0, 255, 255]));
      await display.launch('notes.desktop');
      // The first a column of icons (110) and its border on; the second 32 more, as ever.
      assert.deepEqual(display.windowList().map((w) => [w.x, w.y]), [[115, 35], [147, 67]]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('input() over a web window has a result of its own', { skip: '注入的输入进网页窗口要靠页面里的脚本（应用包那一步）：现在注入的按下落到它下面的窗口，它有键盘时注入的键没人收（docs/desktop.md）' }, async () => {
    const { display, c, pointer } = await setup();
    const p = page(display);
    try {
      const id = await display.launch('notes.desktop');
      display.update(id, { width: 150, height: 100 });
      c.events();
      // A press inside the web window (at 100, 100, over the client's window) is the web window's, not the client's.
      await display.input([{ type: 'pointer', x: 100, y: 100 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
      const got = names(c, pointer);
      assert.ok(!got.includes('button') && !got.includes('enter'), `the client under the web window heard: ${got.join(' ')}`);
      assert.equal(display.windowList().at(-1)!.kind, 'web', 'the web window stays on top');
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe("display: an agent's new windows while the user operates (docs/display.md 输入的来源与仲裁)", () => {
  const agent = { source: 'agent' } as const;
  const QUIET_MS = 200;
  /**
   * A display on a page (the user's quiet time QUIET_MS) whose box has a program (app.desktop, /usr/bin/app) and a Link
   * (notes.desktop); the user's window (process 7, a group of its own) has the keyboard. Processes 50 and 51 are of one
   * group, which started(50) makes an agent's; so is 52, on a terminal.
   */
  async function setup() {
    const host = new AppsHost();
    host.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host.programs.add('/usr/bin/app');
    host.entries.set('notes.desktop', '[Desktop Entry]\nType=Link\nName=Notes\nURL=http://localhost:8123/\n');
    const group = {};
    host.procs.set(7, { group: {}, terminal: false });
    for (const pid of [50, 51]) host.procs.set(pid, { group, terminal: false });
    host.procs.set(52, { group, terminal: true });
    const display = new Display(host, { width: 400, height: 300 });
    display.asker = (a) => queueMicrotask(() => display.webAnswer(a.ask, { url: `http://127.0.0.1:8080/__portal__/b/${a.port}${a.path}` }));
    display.start();
    const page = new MessageChannel();
    const painter = new MessageChannel();
    page.port1.onmessage = () => {};
    display.attach({ page: page.port2, painter: painter.port2, width: 400, height: 300, scale: 1, visible: true, shell: null, clipboard: false, agent: { quietMs: QUIET_MS, idleMs: 60 } });
    /** A client of process `pid` with a keyboard; its 20 × 20 windows; its keyboard's events since the last call. */
    const client = async (pid: number) => {
      const c = await connect(host, pid);
      const ids = await c.setup();
      const keyboard = c.id('wl_keyboard');
      c.request(ids.seat, 'get_keyboard', [keyboard]);
      await tick();
      const window = () => c.window(host, ids, 20, 20, solid(20, 20, [0, 0, 255, 255]));
      return { c, window, keys: () => c.events().filter((e) => e.id === keyboard).map((e) => (e.name === 'key' ? `key(${e.args[2]},${e.args[3]})` : e.name)) };
    };
    const user = await client(7);
    await user.window();
    user.keys();
    /** The user types a key on the page; resolves once the display heard it (who operates is the user). */
    const type = async (key = 'KeyA') => {
      page.port1.postMessage({ type: 'input', events: [{ type: 'key', key, pressed: true }, { type: 'key', key, pressed: false }] } satisfies FromPage);
      await until(() => display.operator().who === 'user', "the user's key heard");
    };
    const stack = () => display.windowList().map((w) => [w.id, w.focused]);
    const close = () => {
      page.port1.close();
      painter.port1.close();
      display.detach();
    };
    return { host, display, client, user, type, stack, close };
  }
  const quiet = () => new Promise((r) => setTimeout(r, QUIET_MS + 20));

  it("a window of an agent's process maps under the user's, without the keyboard; the agent raises it once they are quiet; when they are, as ever", async () => {
    const s = await setup();
    try {
      s.display.started(50, agent);
      const a = await s.client(51);
      await s.type();
      a.keys();
      await a.window();
      // Under the user's window, which keeps the keyboard: its client hears nothing of it, and gets the next key.
      assert.deepEqual(s.stack(), [[2, false], [1, true]]);
      assert.deepEqual(a.keys(), []);
      s.user.keys();
      await s.type('KeyB');
      await until(() => s.user.keys().includes('key(48,0)'), "the user's next key in their window");
      // The agent's way to it: refused while the user is there (EBUSY), taken once they are quiet.
      assert.throws(() => s.display.update(2, { focused: true }, agent), { errno: 16 });
      await quiet();
      s.display.update(2, { focused: true }, agent);
      assert.deepEqual(s.stack(), [[1, false], [2, true]]);
      await tick();
      assert.deepEqual(a.keys(), ['enter', 'modifiers']);
      // Quiet now: the agent's next window is as any, on top with the keyboard.
      await quiet();
      await a.window();
      assert.deepEqual(s.stack(), [[1, false], [2, false], [3, true]]);
    } finally {
      s.close();
    }
  });

  it("not an agent's, the user operating: on top with the keyboard as ever (the embedder's launch, a process on a terminal, the client with the keyboard)", async () => {
    const s = await setup();
    try {
      s.display.started(50, agent);
      // The embedder's launch() (no source): process 99, a group of its own.
      s.host.procs.set(99, { group: {}, terminal: false });
      assert.equal(await s.display.launch('app.desktop'), 99);
      const e = await s.client(99);
      await s.type();
      await e.window();
      assert.deepEqual(s.stack().at(-1), [2, true]);
      // A process of the agent's group on a terminal (what someone typed in a terminal the agent started).
      const t = await s.client(52);
      await s.type();
      await t.window();
      assert.deepEqual(s.stack().at(-1), [3, true]);
      // The agent's program has the keyboard (the user is in it) and opens another window: theirs, a dialog say.
      const a = await s.client(51);
      await quiet();
      await a.window();
      assert.deepEqual(s.stack().at(-1), [4, true]);
      await s.type();
      await a.window();
      assert.deepEqual(s.stack().at(-1), [5, true]);
    } finally {
      s.close();
    }
  });

  it("launch() with source 'agent': its program's windows and its web window go under the user's; other sources EINVAL; no page, no user", async () => {
    const s = await setup();
    try {
      const group = {};
      s.host.procs.set(99, { group, terminal: false });
      s.host.procs.set(120, { group, terminal: false });
      assert.equal(await s.display.launch('app.desktop', agent), 99);
      // A child of it (its group): under the user's window.
      const a = await s.client(120);
      await s.type();
      await a.window();
      assert.deepEqual(s.stack(), [[2, false], [1, true]]);
      // Its web window, the same; the embedder's on top with the keyboard.
      await s.type();
      const web = await s.display.launch('notes.desktop', agent);
      assert.deepEqual(s.stack(), [[2, false], [web, false], [1, true]]);
      await s.type();
      const own = await s.display.launch('notes.desktop');
      assert.deepEqual(s.stack().at(-1), [own, true]);
      await assert.rejects(s.display.launch('app.desktop', { source: 'robot' } as never), { errno: 22 });
      assert.throws(() => s.display.started(50, {} as never), { errno: 22 });
      assert.throws(() => s.display.started(-1, agent), { errno: 22 });
      // A process that is no more (or never was): nothing to take, nothing said.
      s.display.started(4242, agent);
      // Taken off the page: no user, the agent's windows as any.
      s.close();
      await a.window();
      assert.equal(s.stack().at(-1)![1], true);
    } finally {
      s.close();
    }
  });

  it('lazy-loads display.apps.js only on first apps/launch/watchApps/desktop attach and enforces sync EOPNOTSUPP without boxFiles', async () => {
    const bare = new FakeHost();
    const dBare = new Display(bare, { width: 200, height: 100 });
    dBare.start();
    assert.equal(bare.appsLoads, 0);
    await assert.rejects(dBare.apps(), { errno: 95 });
    assert.throws(() => dBare.watchApps(() => {}), { errno: 95 });
    const pBare = new MessageChannel();
    const ptBare = new MessageChannel();
    assert.throws(
      () => dBare.attach({ page: pBare.port2, painter: ptBare.port2, width: 200, height: 100, scale: 1, visible: true, shell: null, clipboard: false, desktop: true }),
      { errno: 95 },
    );
    pBare.port1.close();
    pBare.port2.close();
    ptBare.port1.close();
    ptBare.port2.close();
    assert.equal(bare.appsLoads, 0);

    const host = new AppsHost();
    host.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host.programs.add('/usr/bin/app');
    const display = new Display(host, { width: 200, height: 100 });
    display.start();
    const p = attachPage(display, { width: 200, height: 100, scale: 1 }, true, null, false, false);
    assert.equal(host.appsLoads, 0, 'non-desktop attach does not load display.apps.js');
    p.close();
    display.detach();
    assert.equal(host.appsLoads, 0);

    // First apps() loads once; subsequent launch() and desktop attach reuse the cached registry.
    await display.apps();
    assert.equal(host.appsLoads, 1);
    await display.launch('app.desktop');
    assert.equal(host.appsLoads, 1);
    const pDesk = attachPage(display, { width: 200, height: 100, scale: 1 }, true, null, false, true);
    try {
      assert.equal(host.appsLoads, 1);
    } finally {
      pDesk.close();
      display.detach();
    }
  });

  it('clears appsLoading on onFulfilled errors (undefined module or Apps ctor throw) so subsequent calls retry', async () => {
    // 1) loadApps() resolves to undefined (e.g. empty 200 script response): retries cleanly on next call.
    const host1 = new AppsHost();
    host1.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host1.programs.add('/usr/bin/app');
    const origLoad1 = host1.loadApps.bind(host1);
    host1.loadApps = async () => {
      if (host1.appsLoads === 0) {
        host1.appsLoads++;
        return undefined as never;
      }
      return origLoad1();
    };
    const d1 = new Display(host1, { width: 200, height: 100 });
    d1.start();
    await assert.rejects(d1.apps(), /did not export Apps/);
    assert.equal(host1.appsLoads, 1);
    const list1 = await d1.apps();
    assert.equal(host1.appsLoads, 2);
    assert.equal(list1.length, 1);

    // 2) new m.Apps(...) throws synchronously inside onFulfilled: retries cleanly on next call.
    const host2 = new AppsHost();
    host2.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host2.programs.add('/usr/bin/app');
    const origLoad2 = host2.loadApps.bind(host2);
    host2.loadApps = async () => {
      if (host2.appsLoads === 0) {
        host2.appsLoads++;
        return {
          Apps: class {
            constructor() {
              throw new Error('boom in Apps ctor');
            }
          },
        } as never;
      }
      return origLoad2();
    };
    const d2 = new Display(host2, { width: 200, height: 100 });
    d2.start();
    await assert.rejects(d2.apps(), /boom in Apps ctor/);
    assert.equal(host2.appsLoads, 1);
    const list2 = await d2.apps();
    assert.equal(host2.appsLoads, 2);
    assert.equal(list2.length, 1);
  });

  it('logs display.apps.js load failures, notifies page/watcher after recovery, and refreshes pre-mapped window app fields', async () => {
    // 1) Transient 503 on attach({ desktop: true }) + watchApps(): logs error, and on retry emits ToPage { type: 'apps' } and calls watcher.
    const host = new AppsHost();
    host.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host.programs.add('/usr/bin/app');
    const origLoad = host.loadApps.bind(host);
    let failNext = true;
    host.loadApps = async () => {
      if (failNext) {
        failNext = false;
        host.appsLoads++;
        throw new Error('network 503');
      }
      return origLoad();
    };
    const logs: string[] = [];
    const display = new Display(host, { width: 300, height: 200 }, (m) => logs.push(m));
    display.start();
    let watchedCalls = 0;
    display.watchApps(() => watchedCalls++);
    const p = attachPage(display, { width: 300, height: 200, scale: 1 }, true, null, false, true);
    try {
      await until(() => logs.some((m) => /display\.apps\.js could not be loaded:.*network 503/.test(m)), 'logs transient load failure');
      assert.equal(p.toPage.filter((m) => m.type === 'apps').length, 0);

      // Network recovers: retry via apps() succeeds, populates desktop via ToPage { type: 'apps' } and notifies watchApps().
      const list = await display.apps();
      assert.equal(list.length, 1);
      await until(() => p.toPage.some((m) => m.type === 'apps'), 'page receives apps notification after recovery');
      assert.ok(watchedCalls >= 1, 'watchApps listener notified after recovery');
    } finally {
      p.close();
      display.detach();
    }

    // 2) Wayland window mapped before display.apps.js finishes loading gets its WindowInfo.app populated via refresh().
    const host2 = new AppsHost();
    host2.entries.set('editor.desktop', '[Desktop Entry]\nType=Application\nName=Editor\nExec=/usr/bin/editor\n');
    host2.programs.add('/usr/bin/editor');
    const origLoad2 = host2.loadApps.bind(host2);
    let releaseLoad!: () => void;
    host2.loadApps = async () => {
      await new Promise<void>((r) => (releaseLoad = r));
      return origLoad2();
    };
    const display2 = new Display(host2, { width: 300, height: 200 });
    display2.start();
    const p2 = attachPage(display2, { width: 300, height: 200, scale: 1 }, true, null, false, true);
    try {
      const c = await connect(host2, 42);
      const ids = await c.setup();
      const w = await c.window(host2, ids, 80, 60, solid(80, 60, RED));
      c.request(w.top, 'set_app_id', ['editor']);
      await until(
        () => p2.toPage.some((m) => m.type === 'layout' && m.windows[0]?.info.appId === 'editor'),
        'initial layout before display.apps.js finishes',
      );
      const firstLayout = p2.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)!;
      assert.equal(firstLayout.windows[0].info.app, undefined, 'app is undefined before display.apps.js loads');

      releaseLoad();
      await until(
        () =>
          p2.toPage
            .filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout')
            .some((m) => m.windows[0]?.info.app === 'editor.desktop'),
        'layout refreshes WindowInfo.app once display.apps.js finishes initial scan',
      );
    } finally {
      p2.close();
      display2.detach();
    }
  });

  it("handoff 'pause', allowResume kernel check, paused launch/writeClipboard/new-window aside, and tellOperator diff", async () => {
    const host = new AppsHost();
    const group = {};
    host.procs.set(7, { group: {}, terminal: false });
    host.procs.set(50, { group, terminal: false });
    host.procs.set(51, { group, terminal: false });
    const display = new Display(host, { width: 400, height: 300 });
    display.start();
    const seen: ReturnType<Display['operator']>[] = [];
    display.watchOperator((op) => seen.push(op));

    const attachWith = (agentInit: { quietMs?: number; idleMs?: number; handoff?: 'quiet' | 'pause'; allowResume?: boolean }) => {
      const page = new MessageChannel();
      const painter = new MessageChannel();
      page.port1.onmessage = () => {};
      painter.port1.onmessage = () => {};
      display.attach({ page: page.port2, painter: painter.port2, width: 400, height: 300, scale: 1, visible: true, shell: null, clipboard: false, agent: agentInit });
      return {
        send: (m: FromPage) => page.port1.postMessage(m),
        close: () => {
          page.port1.close();
          painter.port1.close();
          display.detach();
        },
      };
    };

    // Start with handoff: 'pause' and allowResume: false (pause-only / default).
    const p1 = attachWith({ quietMs: 40, idleMs: 5000, handoff: 'pause', allowResume: false });
    try {
      const cUser = await connect(host, 7);
      const idsUser = await cUser.setup();
      await cUser.window(host, idsUser, 40, 40, solid(40, 40, RED));
      display.started(50, agent);
      const cAgent = await connect(host, 51);
      const idsAgent = await cAgent.setup();

      // setAgentActivity updates operator diff and truncates fields to 80/24/24.
      seen.length = 0;
      display.setAgentActivity({ label: 'L'.repeat(120), badge: 'B'.repeat(40), keys: 'K'.repeat(40), window: 1 });
      assert.equal(seen.length, 1);
      assert.deepEqual(seen[0].activity, { label: 'L'.repeat(80), badge: 'B'.repeat(24), keys: 'K'.repeat(24), window: 1 });

      // User input triggers sticky pause.
      p1.send({ type: 'input', events: [{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }] });
      await until(() => display.operator().paused === true, 'paused by user input');
      assert.equal(display.operator().pausedBy, 'user');
      assert.ok(seen.some((o) => o.paused === true && o.pausedBy === 'user'));

      // Wait past quietMs (who === null, paused === true).
      await new Promise((r) => setTimeout(r, 70));
      assert.deepEqual([display.operator().who, display.operator().paused], [null, true]);

      // Agent's new mapped window goes aside (under user's window, does not steal focus).
      await cAgent.window(host, idsAgent, 30, 30, solid(30, 30, BLUE));
      assert.deepEqual(display.windowList().map((w) => [w.id, w.focused]), [[2, false], [1, true]]);

      // Agent launch() and writeClipboard({ source: 'agent' }) refused with ECANCELED; embedder writeClipboard() succeeds.
      const spawnedBefore = host.spawned.length;
      await assert.rejects(display.launch('app.desktop', agent), { errno: 125 });
      assert.equal(host.spawned.length, spawnedBefore, 'paused launch must not spawn');
      assert.throws(() => display.writeClipboard('nope', agent), { errno: 125 });
      display.writeClipboard('embedder-ok');
      assert.equal(await display.readClipboard(), 'embedder-ok');

      // Kernel-side allowResume check: FromPage resume is ignored when allowResume === false.
      p1.send({ type: 'agent', action: 'resume' });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(display.operator().paused, true, 'resume refused when allowResume is false');

      // Embedder resumeAgent() immediately unblocks with 0 ms delay.
      display.resumeAgent();
      assert.equal(display.operator().paused, undefined);
      display.writeClipboard('agent-ok', agent);
      assert.equal(await display.readClipboard(), 'agent-ok');
    } finally {
      p1.close();
    }

    // Re-attach with allowResume: true: FromPage pause and resume both work.
    const p2 = attachWith({ quietMs: 2000, idleMs: 5000, handoff: 'pause', allowResume: true });
    try {
      p2.send({ type: 'agent', action: 'pause' });
      await until(() => display.operator().paused === true, 'FromPage pause');
      assert.equal(display.operator().pausedBy, 'user');
      p2.send({ type: 'agent', action: 'resume' });
      await until(() => display.operator().paused !== true, 'FromPage resume allowed when allowResume is true');
      display.writeClipboard('resumed-ok', agent);
      assert.equal(await display.readClipboard(), 'resumed-ok');
    } finally {
      p2.close();
    }
  });

  it("handoff 'pause': ignored < 8 px user pointer jitter does not move Wayland pointer or wake syncWaiters, and subsequent click restores user pointer", async () => {
    const { host, display } = start({ width: 700, height: 500 });
    const page = new MessageChannel();
    const painter = new MessageChannel();
    page.port1.onmessage = () => {};
    painter.port1.onmessage = () => {};
    display.attach({ page: page.port2, painter: painter.port2, width: 700, height: 500, scale: 1, visible: true, shell: null, clipboard: false, agent: { quietMs: 2000, idleMs: 5000, handoff: 'pause' } });
    try {
      const c = await connect(host);
      const ids = await c.setup();
      const ptr = c.id('wl_pointer');
      const kb = c.id('wl_keyboard');
      c.request(ids.seat, 'get_pointer', [ptr]);
      c.request(ids.seat, 'get_keyboard', [kb]);
      await c.window(host, ids, 700, 500, solid(700, 500, RED));
      c.events();

      // Agent starts dragging at (100, 100) and waits on a synced input batch.
      await display.input([{ type: 'pointer', x: 100, y: 100 }, { type: 'button', pressed: true }], { source: 'agent' });
      c.events();
      let woken = false;
      const synced = display.input([{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }], { source: 'agent', sync: true }).then(() => {
        woken = true;
      });
      await tick();
      c.events();

      // Page sends 2 px pointer jitter far away at (600, 400) -> (602, 400): must be completely ignored.
      page.port1.postMessage({ type: 'input', events: [{ type: 'pointer', x: 600, y: 400 }] } satisfies FromPage);
      page.port1.postMessage({ type: 'input', events: [{ type: 'pointer', x: 602, y: 400 }] } satisfies FromPage);
      await new Promise((r) => setTimeout(r, 20));
      const duringJitter = c.events().filter((e) => e.id === ptr);
      assert.deepEqual(duringJitter, [], 'ignored jitter must not move Wayland pointer or release agent button');
      assert.equal(woken, false, 'ignored jitter must not wake syncWaiters');
      assert.equal(display.operator().paused, undefined);
      assert.equal(display.operator().who, 'agent');

      // Real user click (without a leading pointer event) pauses, wakes syncWaiters, releases agent button, and puts pointer at (602, 400).
      page.port1.postMessage({ type: 'input', events: [{ type: 'button', pressed: true }, { type: 'button', pressed: false }] } satisfies FromPage);
      await synced;
      assert.equal(woken, true);
      await until(() => display.operator().paused === true, 'real click pauses');
      await tick();
      const ptrEvents = c.events().filter((e) => e.id === ptr);
      const releaseIdx = ptrEvents.findIndex((e) => e.name === 'button' && e.args[3] === 0);
      const motion = ptrEvents.find((e) => e.name === 'motion');
      const pressIdx = ptrEvents.findIndex((e) => e.name === 'button' && e.args[3] === 1);
      assert.ok(releaseIdx >= 0, 'agent held button released first');
      assert.ok(motion && motion.args[1] === 602 && motion.args[2] === 400, `pointer restored to user (602, 400): ${JSON.stringify(motion)}`);
      assert.ok(pressIdx > releaseIdx, 'user press comes after agent button release');
    } finally {
      page.port1.close();
      painter.port1.close();
      display.detach();
    }
  });

  it("paused state ignores setAgentActivity(nonNull) so pushed and pulled operator state never split, while active activity auto-expires via timer", async () => {
    const { display } = start({ width: 200, height: 100 });
    const page = new MessageChannel();
    const painter = new MessageChannel();
    const pageOps: ReturnType<Display['operator']>[] = [];
    page.port1.onmessage = (ev: MessageEvent<ToPage>) => {
      if (ev.data.type === 'operator') pageOps.push(ev.data.operator);
    };
    painter.port1.onmessage = () => {};
    const watched: ReturnType<Display['operator']>[] = [];
    display.watchOperator((op) => watched.push(op));
    display.attach({ page: page.port2, painter: painter.port2, width: 200, height: 100, scale: 1, visible: true, shell: null, clipboard: false, agent: { quietMs: 40, idleMs: 40, handoff: 'pause' } });
    try {
      // Active activity pushes immediately and auto-expires on the idleMs timer.
      display.setAgentActivity({ label: 'Active HUD' });
      await until(() => pageOps.at(-1)?.activity?.label === 'Active HUD', 'pushed active activity');
      await until(() => pageOps.at(-1)?.activity === undefined && display.operator().activity === undefined, 'active activity expires on timer');

      // While paused, late in-flight setAgentActivity(nonNull) must not resurrect activity or split push/pull.
      display.pauseAgent('user');
      await until(() => pageOps.at(-1)?.paused === true, 'pushed pause');
      const countBefore = pageOps.length;
      display.setAgentActivity({ label: 'Stuck HUD' });
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(pageOps.length, countBefore, 'paused setAgentActivity(nonNull) must not push a resurrected activity');
      assert.equal(pageOps.at(-1)?.activity, undefined);
      assert.equal(watched.at(-1)?.activity, undefined);
      assert.equal(display.operator().activity, undefined);
    } finally {
      page.port1.close();
      painter.port1.close();
      display.detach();
    }
  });

  it("launch({ source: 'agent' }) re-checks paused state after await apps_(), webLaunch(), and askLink()", async () => {
    // 1) Paused mid-loadApps(): must reject ECANCELED without spawning.
    const host1 = new AppsHost();
    host1.entries.set('app.desktop', '[Desktop Entry]\nType=Application\nName=App\nExec=/usr/bin/app\n');
    host1.programs.add('/usr/bin/app');
    const origLoad1 = host1.loadApps.bind(host1);
    let releaseLoad!: () => void;
    host1.loadApps = async () => {
      await new Promise<void>((r) => (releaseLoad = r));
      return origLoad1();
    };
    const d1 = new Display(host1, { width: 300, height: 200 });
    d1.start();
    const p1 = d1.launch('app.desktop', agent);
    await tick();
    d1.pauseAgent('user');
    releaseLoad();
    await assert.rejects(p1, { errno: 125 });
    assert.equal(host1.spawned.length, 0, 'paused mid-loadApps must not spawn');

    // 2) Paused mid-webLaunch() scan (after display.apps.js is already loaded): must reject ECANCELED without spawning.
    d1.resumeAgent();
    const origList = host1.boxFiles.list;
    let releaseList!: () => void;
    let blockedOnce = false;
    host1.boxFiles.list = async (dir) => {
      if (!blockedOnce) {
        blockedOnce = true;
        await new Promise<void>((r) => (releaseList = r));
      }
      return origList(dir);
    };
    const p2 = d1.launch('app.desktop', agent);
    await tick();
    d1.pauseAgent('user');
    releaseList();
    await assert.rejects(p2, { errno: 125 });
    assert.equal(host1.spawned.length, 0, 'paused mid-webLaunch must not spawn');

    // 2b) Paused inside apps.launch(), while it looks for the program (which(): a stat): must reject ECANCELED without spawning.
    d1.resumeAgent();
    const origStat = host1.boxFiles.stat;
    let releaseStat!: () => void;
    let statBlocked = false;
    host1.boxFiles.stat = async (p) => {
      if (p === '/usr/bin/app' && !statBlocked) {
        statBlocked = true;
        await new Promise<void>((r) => (releaseStat = r));
      }
      return origStat(p);
    };
    const p2b = d1.launch('app.desktop', agent);
    await until(() => statBlocked, 'which() reached');
    d1.pauseAgent('user');
    releaseStat();
    await assert.rejects(p2b, { errno: 125 });
    assert.equal(host1.spawned.length, 0, 'paused mid-which must not spawn');

    // 3) Paused mid-askLink() for Link entry: must reject ECANCELED without opening a web window.
    const host2 = new AppsHost();
    host2.entries.set('notes.desktop', '[Desktop Entry]\nType=Link\nName=Notes\nURL=http://localhost:8123/\n');
    const d2 = new Display(host2, { width: 300, height: 200 });
    d2.start();
    let pendingAsk: WebAsk | null = null;
    d2.asker = (a) => {
      pendingAsk = a;
    };
    const pg = attachPage(d2, { width: 300, height: 200, scale: 1 });
    try {
      const p3 = d2.launch('notes.desktop', agent);
      await until(() => pendingAsk !== null, 'askLink dispatched');
      d2.pauseAgent('user');
      d2.webAnswer(pendingAsk!.ask, { url: 'http://127.0.0.1:8080/__portal__/b/8123/' });
      await assert.rejects(p3, { errno: 125 });
      assert.equal(d2.windowList().length, 0, 'paused mid-askLink must not open a web window');
    } finally {
      pg.close();
      d2.detach();
    }
  });
});

describe('display: synced input (InputOptions.sync)', () => {
  it('sends xdg_wm_base.ping with the batch and waits until pong is followed by a window surface commit', async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const c = await connect(host);
    const ids = await c.setup();
    const kb = c.id('wl_keyboard');
    c.request(ids.seat, 'get_keyboard', [kb]);
    const w = await c.window(host, ids, 40, 30, solid(40, 30, RED));
    // Also create a cursor surface to ensure cursor commits do not satisfy the frame sync.
    const cursor = c.id('wl_surface');
    c.request(ids.compositor, 'create_surface', [cursor]);
    const ptr = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [ptr]);
    c.events();

    let resolved = false;
    const synced = display.input(
      [{ type: 'key', key: 'ControlLeft', pressed: true }, { type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }, { type: 'key', key: 'ControlLeft', pressed: false }],
      { source: 'agent', sync: true },
    ).then(() => {
      resolved = true;
    });
    await tick();
    const sent = c.events();
    const ping = sent.find((e) => e.id === ids.wm && e.name === 'ping');
    assert.ok(ping, `expected xdg_wm_base.ping in batch: ${JSON.stringify(sent.map((e) => `${e.iface}.${e.name}`))}`);
    const lastKey = sent.findLastIndex((e) => e.id === kb && (e.name === 'key' || e.name === 'modifiers'));
    const pingAt = sent.indexOf(ping);
    assert.ok(pingAt > lastKey, 'ping is sent after the input events');
    assert.equal(resolved, false, 'waits before pong');

    // A stale window commit arriving BEFORE pong must not resolve sync.
    c.request(w.surface, 'commit');
    await tick();
    assert.equal(resolved, false, 'commit before pong does not resolve');

    // Pong alone (e.g., winit waiting for a frame callback before running RedrawRequested) must not resolve sync yet.
    c.request(ids.wm, 'pong', [ping.args[0]]);
    await tick();
    assert.equal(resolved, false, 'pong alone does not resolve before the window commits');

    // A non-window surface commit after pong does not resolve sync.
    c.request(cursor, 'commit');
    await tick();
    assert.equal(resolved, false, 'non-window commit does not resolve');

    // A bare frame-callback request (wl_surface.frame + commit without attach/damage, as winit sends before redrawing)
    // must not satisfy sync before the actual frame commit arrives.
    const cb = c.id('wl_callback');
    c.request(w.surface, 'frame', [cb]);
    c.request(w.surface, 'commit');
    await tick();
    assert.equal(resolved, false, 'bare frame-callback commit without buffer or damage does not resolve sync');

    // Window surface commit after pong resolves sync immediately.
    c.request(w.surface, 'commit');
    await synced;
    assert.equal(resolved, true);

    // A frame-callback commit WITH damage/buffer (real drawn frame, e.g. eglSwapBuffers) resolves sync immediately.
    let resolved2 = false;
    const synced2 = display.input([{ type: 'key', key: 'KeyB', pressed: true }, { type: 'key', key: 'KeyB', pressed: false }], { source: 'agent', sync: true }).then(() => {
      resolved2 = true;
    });
    await tick();
    const ping2 = c.events().find((e) => e.id === ids.wm && e.name === 'ping');
    assert.ok(ping2);
    c.request(ids.wm, 'pong', [ping2.args[0]]);
    const cb2 = c.id('wl_callback');
    c.request(w.surface, 'frame', [cb2]);
    c.request(w.surface, 'damage', [0, 0, 40, 30]);
    c.request(w.surface, 'commit');
    await synced2;
    assert.equal(resolved2, true);

    // A synced pointer click waits for a second commit (for toolkits that settle click focus/selection on the next
    // frame) and resolves immediately when it arrives, or after a short grace cap (< SYNC_MS) for 1-frame clients.
    let clickResolved = false;
    const clickSync = display.input(
      [{ type: 'pointer', x: 10, y: 10 }, { type: 'button', button: 'left', pressed: true }, { type: 'button', button: 'left', pressed: false }],
      { source: 'agent', sync: true },
    ).then(() => {
      clickResolved = true;
    });
    await tick();
    const clickPing = c.events().find((e) => e.id === ids.wm && e.name === 'ping');
    assert.ok(clickPing);
    c.request(ids.wm, 'pong', [clickPing.args[0]]);
    c.request(w.surface, 'commit');
    await tick();
    assert.equal(clickResolved, false, 'click sync waits past first commit for optional second frame');
    c.request(w.surface, 'commit');
    await clickSync;
    assert.equal(clickResolved, true, 'click sync resolves immediately on second commit');

    // Invalid sync option is rejected.
    assert.throws(() => display.input([], { sync: 'yes' as never }), { errno: 22 });
  });

  it('wakes sync immediately when the client disconnects or the user takes over, and bounds silence by timeout', async () => {
    const { host, display, logs } = start({ width: 200, height: 200 });
    const p = attachPage(display);
    try {
      const c = await connect(host);
      const ids = await c.setup();
      await c.window(host, ids, 40, 30, solid(40, 30, RED));
      c.events();

      // User input wakes pending sync immediately without waiting for timeout.
      const t0 = performance.now();
      const s1 = display.input([{ type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }], { source: 'agent', sync: true });
      await tick();
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 5, y: 5 }] });
      await s1;
      assert.ok(performance.now() - t0 < 200, 'user takeover wakes sync promptly');

      // Client disconnect wakes pending sync immediately (use non-agent call so quiet time does not block).
      const t1 = performance.now();
      const s2 = display.input([{ type: 'key', key: 'KeyB', pressed: true }, { type: 'key', key: 'KeyB', pressed: false }], { sync: true });
      await tick();
      c.conn.close();
      await s2;
      assert.ok(performance.now() - t1 < 200, 'client disconnect wakes sync promptly');

      // Silent client that never answers ping resolves cleanly after timeout without hanging.
      const silent = await connect(host, 8);
      const sIds = await silent.setup();
      const wSilent = await silent.window(host, sIds, 40, 30, solid(40, 30, BLUE));
      silent.events();
      const t2 = performance.now();
      await display.input([{ type: 'key', key: 'KeyC', pressed: true }, { type: 'key', key: 'KeyC', pressed: false }], { sync: true });
      assert.ok(performance.now() - t2 >= 200, 'waited for silent client until timeout');
      assert.equal(logs.filter((m) => /process 8\) did not answer a ping within 500 ms; the input goes on/.test(m)).length, 1, logs.join('\n'));

      // A program that answers but does not draw again: waits as long, says nothing.
      const s3 = display.input([{ type: 'key', key: 'KeyD', pressed: true }, { type: 'key', key: 'KeyD', pressed: false }], { sync: true });
      await tick();
      const ping = silent.events().findLast((e) => e.id === sIds.wm && e.name === 'ping');
      assert.ok(ping);
      silent.request(sIds.wm, 'pong', [ping.args[0]]);
      await s3;
      assert.equal(logs.filter((m) => m.includes('did not answer a ping')).length, 1, logs.join('\n'));

      // A 1-frame client after a synced click finishes at the short grace cap (< SYNC_MS) without a ping warning.
      silent.events();
      const tGrace = performance.now();
      const s4 = display.input(
        [{ type: 'pointer', x: 10, y: 10 }, { type: 'button', button: 'left', pressed: true }, { type: 'button', button: 'left', pressed: false }],
        { sync: true },
      );
      await tick();
      const ping4 = silent.events().findLast((e) => e.id === sIds.wm && e.name === 'ping');
      assert.ok(ping4);
      silent.request(sIds.wm, 'pong', [ping4.args[0]]);
      silent.request(wSilent.surface, 'commit');
      await s4;
      assert.ok(performance.now() - tGrace < 350, '1-frame click finishes at short grace cap rather than full SYNC_MS');
      assert.equal(logs.filter((m) => m.includes('did not answer a ping')).length, 1, logs.join('\n'));
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: screen language for launch() (docs/desktop.md 环境)', () => {
  it('validates ScreenInit.lang, gives launch() its POSIX locale (info().lang) without changing info().env, and clears it on detach()', async () => {
    const host = new AppsHost();
    host.programs.add('/usr/bin/foot');
    host.entries.set('foot.desktop', '[Desktop Entry]\nType=Application\nName=Terminal\nName[zh_CN]=终端\nExec=foot --title=%c\n');
    const display = new Display(host, { width: 200, height: 100 });
    display.start();
    // Invalid ScreenInit.lang: EINVAL, and the display stays detached.
    for (const bad of [123, null, 'a'.repeat(65)]) {
      const page = new MessageChannel();
      const painter = new MessageChannel();
      try {
        assert.throws(() => display.attach({ page: page.port2, painter: painter.port2, width: 200, height: 100, scale: 1, visible: true, shell: null, clipboard: false, lang: bad as never }), { errno: 22 });
      } finally {
        page.port1.close();
        page.port2.close();
        painter.port1.close();
        painter.port2.close();
      }
    }
    // Headless: C.UTF-8.
    await display.launch('foot.desktop');
    assert.deepEqual([host.spawned.at(-1)!.env.LANG, host.spawned.at(-1)!.argv], ['C.UTF-8', ['foot', '--title=Terminal']]);
    assert.equal(display.info().lang, undefined);
    // Attached with lang: launch() gets posixLocale(lang), info() says it as lang, its env does not get LANG, caller env overrides it.
    const page = new MessageChannel();
    const painter = new MessageChannel();
    page.port1.onmessage = () => {};
    painter.port1.onmessage = () => {};
    try {
      const info = display.attach({ page: page.port2, painter: painter.port2, width: 200, height: 100, scale: 1, visible: true, shell: null, clipboard: false, desktop: true, lang: 'zh-CN' });
      assert.equal('LANG' in info.env, false, 'info().env stays free of LANG so box.exec is unchanged');
      assert.equal(display.info().lang, 'zh_CN.UTF-8');
      await display.launch('foot.desktop');
      assert.deepEqual([host.spawned.at(-1)!.env.LANG, host.spawned.at(-1)!.argv], ['zh_CN.UTF-8', ['foot', '--title=终端']]);
      await display.launch('foot.desktop', { env: { LANG: 'en_GB.UTF-8' } });
      assert.deepEqual([host.spawned.at(-1)!.env.LANG, host.spawned.at(-1)!.argv], ['en_GB.UTF-8', ['foot', '--title=Terminal']]);
    } finally {
      display.detach();
      page.port1.close();
      painter.port1.close();
    }
    // Detached: back to C.UTF-8.
    assert.equal(display.info().lang, undefined);
    await display.launch('foot.desktop');
    assert.deepEqual([host.spawned.at(-1)!.env.LANG, host.spawned.at(-1)!.argv], ['C.UTF-8', ['foot', '--title=Terminal']]);
  });
});

describe('display: file windows (docs/desktop.md 文件窗口)', () => {
  const PLACEHOLDER = [0x3c, 0x44, 0x52, 255];
  const layoutOf = (p: ReturnType<typeof attachPage>) => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)?.windows ?? [];
  const names = (c: TestClient, id: number): string[] => c.events().filter((e) => e.id === id).map((e) => e.name);
  const errno = (n: number, re = /./) => (err: Error & { errno?: number }): boolean => err.errno === n && re.test(err.message);

  /** A host whose box has the directories in `dirs`, a file, and what the embedder mounted in `mounted`; its watches by directory. */
  class FilesHost extends AppsHost {
    readonly dirs = new Set(['/', '/root', '/root/Desktop', '/root/docs', '/mnt/data']);
    readonly watched = new Map<string, Set<() => void>>();
    readonly mounted = [{ path: '/mnt/data', name: 'data', kind: 'mount' as const, readOnly: false, granted: true }];
    mountsChanged: (() => void) | null = null;
    constructor() {
      super();
      const stat = this.boxFiles.stat;
      this.boxFiles.stat = async (p) => (this.dirs.has(p) ? { dir: true, mode: 0o755, size: 0 } : p === '/root/a.txt' ? { dir: false, mode: 0o644, size: 1 } : stat(p));
      this.boxFiles.watchDir = (path, changed) => {
        const set = this.watched.get(path) ?? new Set();
        this.watched.set(path, set);
        set.add(changed);
        return () => {
          set.delete(changed);
          if (!set.size) this.watched.delete(path);
        };
      };
      this.boxFiles.places = () => this.mounted;
      this.boxFiles.watchMounts = (changed) => {
        this.mountsChanged = changed;
        return () => void (this.mountsChanged = null);
      };
    }
    /** The box changed something in `dir`. */
    touch(dir: string): void {
      for (const changed of [...(this.watched.get(dir) ?? [])]) changed();
    }
  }

  /** A display with a client that has a keyboard and a pointer, and its 200 × 200 window at (0, 0). */
  async function setup() {
    const host = new FilesHost();
    const display = new Display(host, { width: 400, height: 300 });
    display.start();
    const c = await connect(host);
    const ids = await c.setup();
    const keyboard = c.id('wl_keyboard');
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_keyboard', [keyboard]);
    c.request(ids.seat, 'get_pointer', [pointer]);
    await c.window(host, ids, 200, 200, solid(200, 200, [0, 0, 255, 255]));
    return { host, display, c, keyboard, pointer };
  }
  const desktop = (display: Display) => attachPage(display, { width: 400, height: 300, scale: 1 }, true, SHELL, false, true);

  it("opens only on a page with a desktop; is in the stack with the clients' windows, on top with the keyboard; kind 'files' with its directory; pictures show a placeholder", async () => {
    const { display, c, keyboard } = await setup();
    await assert.rejects(display.openFiles(), errno(95, /no page with one/));
    const bare = attachPage(display, { width: 400, height: 300, scale: 1 }, true, SHELL);
    await assert.rejects(display.openFiles(), errno(95, /desktop: true/));
    bare.close();
    display.detach();
    const p = desktop(display);
    try {
      c.events();
      // The home directory by default; titled by the directory's name until the page says how it calls it.
      assert.equal(await display.openFiles(), 2);
      const [first, files] = display.windowList();
      assert.deepEqual(files, { id: 2, title: 'root', appId: '', x: 5, y: 35, width: 390, height: 224, focused: true, pid: 0, state: 'normal', decorated: true, resizable: true, kind: 'files', path: '/root' });
      assert.deepEqual([first.id, first.focused, first.kind], [1, false, undefined]);
      await tick();
      assert.deepEqual(names(c, keyboard), ['leave'], 'the client is told the keyboard left');
      await until(() => layoutOf(p).length === 2, 'the layout with the file window');
      const w = layoutOf(p)[1];
      assert.deepEqual([w.id, w.surfaces, w.hidden, w.files, w.web], [2, [], false, { path: '/root' }, undefined]);
      assert.deepEqual(w.frame, { x: 0, y: 0, width: 400, height: 264, title: 30, border: 5 });
      // A directory given; what is none, or not there, or no directory.
      assert.equal(await display.openFiles('/root/docs'), 3);
      assert.deepEqual([display.windowList()[2].path, display.windowList()[2].title], ['/root/docs', 'docs']);
      assert.equal(await display.openFiles('/'), 4);
      assert.equal(display.windowList().at(-1)!.title, '/');
      // A path is kept as its names say (found in review: "/root/../etc" stayed so).
      for (const [given, kept, title] of [['/root/../root/./docs//', '/root/docs', 'docs'], ['/root/..', '/', '/'], ['/../../root/', '/root', 'root']]) {
        const odd = await display.openFiles(given);
        assert.deepEqual([display.windowList().at(-1)!.path, display.windowList().at(-1)!.title], [kept, title], given);
        display.close(odd);
      }
      // This PC (docs/desktop.md 此电脑): the page's overview of the box's storage, no directory: its path ''.
      const pc = await display.openFiles('');
      assert.deepEqual([display.windowList().at(-1)!.path, display.windowList().at(-1)!.title], ['', 'This PC']);
      display.close(pc);
      for (const bad of ['docs', ' ', 7, '/a\0b', `/${'x'.repeat(4096)}`]) await assert.rejects(display.openFiles(bad), errno(22, /not an absolute path/), String(bad).slice(0, 20));
      await assert.rejects(display.openFiles('/nowhere'), errno(2));
      await assert.rejects(display.openFiles('/root/a.txt'), errno(20, /not a directory/));
      // The output's picture: a placeholder where it is (what it shows is the page's); none of it alone.
      display.update(3, { state: 'minimized' });
      display.update(4, { state: 'minimized' });
      const png = decodePng(await display.screenshot());
      assert.deepEqual(pixel(png, 300, 250), PLACEHOLDER);
      await assert.rejects(display.screenshot({ window: 2 }), errno(95, /^window 2 is a file window: its content is not in pictures$/));
      // As any window: placed, sized, maximized, minimized (the keyboard back to the client), closed.
      display.update(2, { x: 50, y: 60, width: 150, height: 100 });
      const at = () => display.windowList().find((x) => x.id === 2)!;
      assert.deepEqual([at().x, at().y, at().width, at().height], [50, 60, 150, 100]);
      display.update(2, { state: 'maximized' });
      assert.deepEqual([at().state, at().x, at().y, at().width, at().height], ['maximized', 0, 30, 400, 234]);
      c.events();
      display.update(2, { state: 'minimized' });
      await tick();
      assert.deepEqual([at().state, names(c, keyboard)], ['minimized', ['enter', 'modifiers']]);
      display.close(2);
      assert.throws(() => display.close(2), { errno: 2 });
      // Gone with the page.
      assert.deepEqual(display.windowList().map((x) => x.kind ?? 'wayland'), ['wayland', 'files', 'files']);
      p.close();
      display.detach();
      assert.deepEqual(display.windowList().map((x) => x.kind ?? 'wayland'), ['wayland']);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('shares the 16 of the page\'s own windows with web windows (EAGAIN)', async () => {
    const { host, display } = await setup();
    host.entries.set('notes.desktop', '[Desktop Entry]\nType=Link\nName=Notes\nURL=http://localhost:8123/\n');
    display.asker = (a) => queueMicrotask(() => display.webAnswer(a.ask, { url: `http://127.0.0.1:8080/__portal__/b/${a.port}${a.path}` }));
    const p = desktop(display);
    try {
      for (let i = 0; i < 8; i++) await display.openFiles();
      for (let i = 0; i < 8; i++) await display.launch('notes.desktop');
      await assert.rejects(display.openFiles(), errno(11, /16 windows of the page's own .* are open already/));
      await assert.rejects(display.launch('notes.desktop'), errno(11));
      display.close(display.windowList().find((w) => w.kind === 'web')!.id);
      await display.openFiles();
    } finally {
      p.close();
      display.detach();
    }
  });

  it('the page says where a file window went (its path and title), presses its frame, and gives the keyboard to the desktop itself', async () => {
    const { display, c, keyboard, pointer } = await setup();
    const p = desktop(display);
    try {
      const id = await display.openFiles('/root');
      display.update(id, { x: 100, y: 100, width: 200, height: 150 });
      const w = () => display.windowList().find((x) => x.id === id)!;
      const client = display.windowList()[0].title;
      p.fromPage({ type: 'files', window: id, path: '/root/docs', title: '文档' });
      await until(() => w().path === '/root/docs', 'the path the page told');
      assert.equal(w().title, '文档');
      await until(() => layoutOf(p).find((x) => x.id === id)?.info.title === '文档', 'the title on the page');
      // What is no path, another window, or a client's window: nothing.
      p.fromPage({ type: 'files', window: id, path: 'docs', title: 'x' });
      p.fromPage({ type: 'files', window: 1, path: '/', title: 'x' });
      p.fromPage({ type: 'files', window: 99, path: '/', title: 'x' });
      p.fromPage({ type: 'files', window: id, path: '/root', title: 'x'.repeat(1000) });
      await until(() => w().path === '/root', 'the next path');
      assert.equal(w().title.length, 256);
      p.fromPage({ type: 'files', window: id, path: '', title: '此电脑' });
      await until(() => w().path === '', 'This PC, which is no directory');
      p.fromPage({ type: 'files', window: id, path: '/root/docs/../docs/./', title: 'docs' });
      await until(() => w().path === '/root/docs', "kept as the path's names say");
      p.fromPage({ type: 'files', window: id, path: '/root', title: 'x'.repeat(1000) });
      await until(() => w().path === '/root', 'back');
      assert.equal(display.windowList()[0].title, client, "the client's window keeps its own");
      // A press on its title bar, told ahead of the button: it moves with the pointer, and the client under it gets nothing.
      display.update(1, { focused: true });
      await tick();
      c.events();
      const press = (x: number, y: number) => {
        p.fromPage({ type: 'press', window: id, part: 16, x, y });
        p.fromPage({ type: 'input', events: [{ type: 'pointer', x, y }, { type: 'button', button: 'left', pressed: true }] });
      };
      press(150, 85);
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 170, y: 95 }, { type: 'button', button: 'left', pressed: false }] });
      await until(() => w().x === 120, 'moved by its title bar');
      assert.deepEqual([w().y, w().focused, display.windowList().at(-1)!.id], [110, true, id]);
      assert.deepEqual(names(c, pointer).filter((n) => n === 'button'), [], 'no button to the client');
      // The desktop itself takes the keyboard: no window has it; the client hears it leave; it is the user's input.
      display.update(1, { focused: true });
      await tick();
      c.events();
      p.fromPage({ type: 'keyboard', window: null });
      await until(() => display.windowList().every((x) => !x.focused), 'no window with the keyboard');
      await tick();
      assert.deepEqual(names(c, keyboard), ['leave']);
      assert.equal(display.operator().who, 'user');
      // From a file window too, which no client hears of: the page is told that none has it now (its frame shows it,
      // and a press in it later is one the display has to hear of).
      display.update(id, { focused: true });
      await until(() => layoutOf(p).find((x) => x.id === id)?.info.focused === true, 'the file window with the keyboard, on the page');
      p.fromPage({ type: 'keyboard', window: null });
      await until(() => layoutOf(p).every((x) => !x.info.focused), 'none with the keyboard, on the page');
      assert.ok(display.windowList().every((x) => !x.focused));
      // The keyboard into a file window by the page's word (a press in its view): raised, with the keyboard. To the
      // desktop and at once to the window, in that order on the one port: the window has it. A client's window, one
      // that is not there, a number that is none: nothing.
      display.update(1, { focused: true });
      await until(() => display.windowList().at(-1)!.id === 1, "the client's window on top");
      p.fromPage({ type: 'keyboard', window: null });
      p.fromPage({ type: 'keyboard', window: id });
      await until(() => w().focused && display.windowList().at(-1)!.id === id, 'the file window raised, with the keyboard');
      await until(() => layoutOf(p).find((x) => x.id === id)?.info.focused === true, 'and so on the page');
      for (const bad of [1, 99, 'x', undefined]) p.fromPage({ type: 'keyboard', window: bad } as never);
      await tick();
      assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[1, false], [id, true]]);
      assert.equal(display.operator().who, 'user');
      // Each word is answered by a layout that says it had it (by its seq), one that moved nothing too: the page knows the
      // layouts before it are older than its word (desktop.ts keyboard()), whatever the windows were.
      const heard = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)?.heard;
      p.fromPage({ type: 'keyboard', window: id, seq: 7 });
      await until(() => heard() === 7, 'a layout that had the word, though the file window had the keyboard already');
      assert.deepEqual(layoutOf(p).map((x) => [x.id, x.info.focused]), [[1, false], [id, true]]);
      display.update(1, { focused: true });
      await until(() => layoutOf(p).find((x) => x.id === 1)?.info.focused === true, 'a layout of a move of the display own');
      assert.equal(heard(), 7, 'it says the last word it had');
    } finally {
      p.close();
      display.detach();
    }
  });

  it("says in its layouts the last word of the page's of where the keyboard is that it had: of this page only, from 0 on each attach; a word sent before it is attached is had", async () => {
    const { display } = await setup();
    const heard = (p: ReturnType<typeof attachPage>) => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)?.heard;
    // A word on its way as the page attaches (the desktop's focus moved before the display had the port): had, answered.
    const early = new MessageChannel();
    const painter = new MessageChannel();
    const toPage: ToPage[] = [];
    early.port1.onmessage = (ev) => toPage.push(ev.data);
    early.port1.postMessage({ type: 'keyboard', window: null, seq: 1 } satisfies FromPage);
    display.attach({ page: early.port2, painter: painter.port2, width: 400, height: 300, scale: 1, visible: true, shell: SHELL, clipboard: false, desktop: true });
    await until(() => toPage.some((m) => m.type === 'layout' && m.heard === 1), 'the word sent before the attach, had');
    // The notepad's raise and the desktop's words are one count on one port: had in the order sent, the last one stands.
    early.port1.postMessage({ type: 'keyboard', window: 99, seq: 2 } satisfies FromPage);
    early.port1.postMessage({ type: 'keyboard', window: null, seq: 3 } satisfies FromPage);
    await until(() => toPage.filter((m) => m.type === 'layout').at(-1)?.heard === 3, 'the last word');
    assert.deepEqual(toPage.flatMap((m) => (m.type === 'layout' && m.heard ? [m.heard] : [])).filter((h, i, a) => i === 0 || h !== a[i - 1]), [1, 2, 3]);
    early.port1.close();
    painter.port1.close();
    // Detached and attached again (the frame loaded anew, the page's screen made anew: its count from 1 again): the
    // display's from 0, its first layout says so, the new page's first word is had (never one of the old page's).
    display.detach();
    const p = desktop(display);
    try {
      await until(() => p.toPage.some((m) => m.type === 'layout'), 'a layout');
      assert.equal(heard(p), 0);
      p.fromPage({ type: 'keyboard', window: null, seq: 1 });
      await until(() => heard(p) === 1, 'the new page heard from its first word');
      // A page's word after the display left it is had by no one: nor is that page's screen there any more to wait on it.
    } finally {
      p.close();
      display.detach();
    }
  });

  it("tells the page of changes in the directories its views show, settled; of the mounts' changes; the places; none of it without a desktop", async () => {
    const { host, display } = await setup();
    assert.throws(() => display.places(), errno(1, /the desktop's to ask for/));
    assert.throws(() => display.watchFiles(['/root']), errno(1));
    display.watchFiles([]);
    const p = desktop(display);
    const told = () => p.toPage.filter((m): m is Extract<ToPage, { type: 'files' }> => m.type === 'files').map((m) => m.dirs);
    try {
      // The home directory, the desktop, the root, what the embedder mounted.
      assert.deepEqual(await display.places(), [
        { path: '/root', name: '', kind: 'home', readOnly: false, granted: false },
        { path: '/root/Desktop', name: '', kind: 'desktop', readOnly: false, granted: false },
        { path: '/', name: '', kind: 'root', readOnly: false, granted: false },
        { path: '/mnt/data', name: 'data', kind: 'mount', readOnly: false, granted: true },
      ]);
      display.watchFiles(['/root/Desktop', '/root/docs', '/root/docs', 'not a path', 7]);
      assert.deepEqual([...host.watched.keys()], ['/root/Desktop', '/root/docs']);
      // Changes close together are told once, the directories that changed.
      host.touch('/root/Desktop');
      host.touch('/root/Desktop');
      host.touch('/root/docs');
      assert.deepEqual(told(), [], 'not before they settle');
      await until(() => told().length === 1, 'told once they settled');
      assert.deepEqual(told(), [['/root/Desktop', '/root/docs']]);
      // Watched anew after each (the directory may be another by then).
      assert.deepEqual([...host.watched.keys()].sort(), ['/root/Desktop', '/root/docs']);
      host.touch('/root/docs');
      await until(() => told().length === 2, 'the next change');
      assert.deepEqual(told()[1], ['/root/docs']);
      // The set replaced: what is no longer shown is no longer watched, nor told.
      host.touch('/root/Desktop');
      display.watchFiles(['/root/docs']);
      assert.deepEqual([...host.watched.keys()], ['/root/docs']);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(told().length, 2);
      // At most 32.
      display.watchFiles(Array.from({ length: 40 }, (_, i) => `/d${i}`));
      assert.equal(host.watched.size, 32);
      // The mounts.
      host.mountsChanged!();
      await until(() => p.toPage.some((m) => m.type === 'places'), 'told of the mounts');
      // Off the page: nothing watched.
      p.close();
      display.detach();
      assert.deepEqual([host.watched.size, host.mountsChanged], [0, null]);
    } finally {
      p.close();
      display.detach();
    }
  });

  describe('the task manager (docs/desktop.md 任务管理器)', () => {
    it("opens only on a page with a desktop; one at most: again, the one there is raised with the keyboard; kind 'tasks'; a placeholder in pictures; gone with the page", async () => {
      const { display, c, keyboard } = await setup();
      assert.throws(() => display.openTasks(), errno(95, /no page with one/));
      const p = desktop(display);
      try {
        assert.equal(display.openTasks('任务管理器'), 2);
        const at = () => display.windowList().find((x) => x.id === 2)!;
        assert.deepEqual(at(), { id: 2, title: '任务管理器', appId: '', x: 5, y: 35, width: 390, height: 224, focused: true, pid: 0, state: 'normal', decorated: true, resizable: true, kind: 'tasks' });
        await until(() => layoutOf(p).length === 2, 'the layout with it');
        const w = layoutOf(p)[1];
        assert.deepEqual([w.tasks, w.files, w.web, w.surfaces], [true, undefined, undefined, []]);
        // Again (from the launcher, the taskbar's menu): the same one, shown, on top, with the keyboard.
        display.update(2, { state: 'minimized' });
        display.update(1, { focused: true });
        await tick();
        c.events();
        assert.equal(display.openTasks('任务管理器'), 2);
        assert.deepEqual([at().state, at().focused, display.windowList().at(-1)!.id, display.windowList().filter((x) => x.kind === 'tasks').length], ['normal', true, 2, 1]);
        await tick();
        assert.deepEqual(names(c, keyboard), ['leave']);
        // The keyboard given to it by the page (a press in it), as to a file window.
        display.update(1, { focused: true });
        await until(() => !at().focused, 'the client has the keyboard');
        p.fromPage({ type: 'keyboard', window: 2 });
        await until(() => at().focused, 'the page gave it the keyboard');
        // Pictures: a placeholder; none of it alone.
        assert.deepEqual(pixel(decodePng(await display.screenshot()), 300, 250), PLACEHOLDER);
        await assert.rejects(display.screenshot({ window: 2 }), errno(95, /^window 2 is the task manager: its content is not in pictures$/));
        p.close();
        display.detach();
        assert.deepEqual(display.windowList().map((x) => x.kind ?? 'wayland'), ['wayland']);
      } finally {
        p.close();
        display.detach();
      }
    });

    it("is one of the 16 of the page's own windows; the calls of its own are a desktop's; a limit of the box's is told to a desktop", async () => {
      const { display } = await setup();
      assert.throws(() => display.shellTasks(), errno(1, /no page with one/));
      display.limit('memory');
      const p = desktop(display);
      try {
        display.shellTasks();
        for (let i = 0; i < 16; i++) await display.openFiles();
        assert.throws(() => display.openTasks(), errno(11, /16 windows of the page's own/));
        display.close(display.windowList().find((w) => w.kind === 'files')!.id);
        display.openTasks();
        await assert.rejects(display.openFiles(), errno(11));
        display.limit('memory');
        await until(() => p.toPage.some((m) => m.type === 'limit'), 'the limit told');
        assert.deepEqual(p.toPage.filter((m) => m.type === 'limit'), [{ type: 'limit', kind: 'memory' }]);
      } finally {
        p.close();
        display.detach();
      }
    });
  });

  describe('the notepad (docs/desktop.md 记事本)', () => {
    it("opens only on a page with a desktop, on a file; one window a file: again, the one there is raised with the keyboard; kind 'notepad' with its path; the page titles it", async () => {
      const { display } = await setup();
      await assert.rejects(display.openNotepad('/root/a.txt'), errno(95, /no page with one/));
      const p = desktop(display);
      try {
        await assert.rejects(display.openNotepad('a.txt'), errno(22));
        await assert.rejects(display.openNotepad('/root/none.txt'), errno(2));
        await assert.rejects(display.openNotepad('/root/docs'), errno(21));
        assert.equal(await display.openNotepad('/root/./a.txt', 'a.txt - 记事本'), 2);
        const at = () => display.windowList().find((x) => x.id === 2)!;
        assert.deepEqual([at().kind, at().path, at().title, at().pid, at().appId, at().focused], ['notepad', '/root/a.txt', 'a.txt - 记事本', 0, '', true]);
        await until(() => layoutOf(p).length === 2, 'the layout with it');
        assert.deepEqual([layoutOf(p)[1].notepad, layoutOf(p)[1].tasks, layoutOf(p)[1].files], [{ path: '/root/a.txt' }, undefined, undefined]);
        display.update(2, { state: 'minimized' });
        display.update(1, { focused: true });
        assert.equal(await display.openNotepad('/root/a.txt'), 2);
        assert.deepEqual([at().state, at().focused, display.windowList().filter((x) => x.kind === 'notepad').length], ['normal', true, 1]);
        p.fromPage({ type: 'title', window: 2, title: '● a.txt - 记事本' });
        await until(() => at().title === '● a.txt - 记事本', 'the title the page gave');
        await assert.rejects(display.screenshot({ window: 2 }), errno(95, /^window 2 is a notepad/));
      } finally {
        p.close();
        display.detach();
      }
    });

    it("closing it always asks the page, which knows whether it has changes not saved (the display's word of them could come late): it goes once the page says; detach() takes it without asking", async () => {
      const { display } = await setup();
      const p = desktop(display);
      try {
        // No word from the page of any change: asked all the same.
        const id = await display.openNotepad('/root/a.txt');
        display.close(id);
        await until(() => p.toPage.some((m) => m.type === 'closing'), 'asked');
        assert.deepEqual(p.toPage.filter((m) => m.type === 'closing'), [{ type: 'closing', window: id }]);
        assert.ok(display.windowList().some((w) => w.id === id), 'still there while asked');
        // Only a notepad goes by the page's word.
        const files = await display.openFiles();
        p.fromPage({ type: 'close', window: files });
        p.fromPage({ type: 'close', window: id });
        await until(() => !display.windowList().some((w) => w.id === id), 'gone once answered');
        assert.ok(display.windowList().some((w) => w.id === files));
        await display.openNotepad('/root/a.txt');
        p.close();
        display.detach();
        assert.deepEqual(display.windowList().map((x) => x.kind ?? 'wayland'), ['wayland']);
      } finally {
        p.close();
        display.detach();
      }
    });

    it('one window a file by its device and inode: another name of it (a link, a hard link) raises the one there; by what its name leads to now', async () => {
      const { host, display } = await setup();
      const ids = new Map([['/root/a.txt', 5], ['/root/also-a', 5], ['/root/b.txt', 6]]);
      const stat = host.boxFiles.stat;
      host.boxFiles.stat = async (path) => (ids.has(path) ? { dir: false, mode: 0o644, size: 1, dev: 3, ino: ids.get(path)! } : stat(path));
      const p = desktop(display);
      try {
        const a = await display.openNotepad('/root/a.txt');
        display.update(1, { focused: true });
        assert.equal(await display.openNotepad('/root/also-a'), a);
        assert.equal(display.windowList().find((w) => w.id === a)!.focused, true);
        const b = await display.openNotepad('/root/b.txt');
        assert.notEqual(b, a);
        // a.txt saved back where it was (another inode now): also-a is another file, a window of its own.
        ids.set('/root/a.txt', 7);
        assert.notEqual(await display.openNotepad('/root/also-a'), a);
        assert.equal(display.windowList().filter((w) => w.kind === 'notepad').length, 3);
      } finally {
        p.close();
        display.detach();
      }
    });

    it("is one of the 16 of the page's own windows", async () => {
      const { display } = await setup();
      const p = desktop(display);
      try {
        for (let i = 0; i < 16; i++) await display.openFiles();
        await assert.rejects(display.openNotepad('/root/a.txt'), errno(11, /16 windows of the page's own/));
      } finally {
        p.close();
        display.detach();
      }
    });
  });
  describe('the file chooser (docs/desktop.md 选择框)', () => {
    it("pick(): in windows() from the first moment with the title on its title bar: the one asked, else the desktop's language's", async () => {
      const { display } = await setup();
      for (const [lang, titles] of [['zh-CN', ['打开', '另存为', '选择文件夹']], ['en', ['Open', 'Save As', 'Select Folder']]] as const) {
        const page = new MessageChannel();
        const painter = new MessageChannel();
        page.port1.onmessage = () => {};
        painter.port1.onmessage = () => {};
        try {
          display.attach({ page: page.port2, painter: painter.port2, width: 400, height: 300, scale: 1, visible: true, shell: SHELL, clipboard: false, desktop: true, lang });
          const asked = (['open', 'save', 'folder'] as const).map((kind) => (display.pick({ kind }), display.windowList().at(-1)!.title));
          assert.deepEqual(asked, titles, lang);
          void display.pick({ kind: 'open', title: 'Mine' });
          assert.equal(display.windowList().at(-1)!.title, 'Mine');
        } finally {
          display.detach();
          page.port1.close();
          painter.port1.close();
        }
      }
    });

    it("pick(): only on a page with a desktop; each part checked, naming the one that is wrong; kind 'picker'; the page's answer (checked), or nothing chosen where it goes unanswered", async () => {
      const { display } = await setup();
      await assert.rejects(display.pick({ kind: 'open' }), errno(95, /no page with one/));
      const p = desktop(display);
      try {
        for (const [bad, re] of [
          [null, /not an object/],
          [{ kind: 'look' }, /kind/],
          [{ kind: 'open', multiple: 1 }, /multiple/],
          [{ kind: 'open', title: 'é'.repeat(513) }, /title is longer than 1024 bytes/],
          [{ kind: 'save', currentName: 7 }, /currentName is not a string/],
          [{ kind: 'open', filters: Array.from({ length: 257 }, () => ({})) }, /filters has more than 256/],
          [{ kind: 'open', filters: [{ name: 'a', patterns: Array.from({ length: 257 }, () => '*') }] }, /filters\[0\]\.patterns has more than 256/],
          [{ kind: 'open', filters: [{ name: 'a', mimes: ['x'.repeat(256)] }] }, /filters\[0\]\.mimes\[0\] is longer/],
          [{ kind: 'open', filters: [{ name: 'a' }], currentFilter: 1 }, /currentFilter/],
          [{ kind: 'open', window: 1.5 }, /window/],
        ] as const)
          await assert.rejects(display.pick(bad), errno(22, re), JSON.stringify(bad)?.slice(0, 60));
        await assert.rejects(display.pick({ kind: 'open', window: 99 }), errno(2, /no window 99/));
        assert.equal(display.windowList().length, 1, 'none opened');
        // Answered: what the page says, checked (one path but where several are asked for; a filter of its own).
        const asked = display.pick({ kind: 'open', filters: [{ name: 'Text', patterns: ['*.txt'], mimes: [] }] });
        // From the first moment, titled as its title bar is: in the desktop's words where it was asked for none.
        const w = display.windowList()[1];
        assert.deepEqual([w.kind, w.title, w.pid, w.focused], ['picker', 'Open', 0, true]);
        await until(() => layoutOf(p).length === 2, 'the layout with it');
        const sw = layoutOf(p)[1];
        assert.deepEqual([sw.picker?.kind, sw.modal, sw.blocked, sw.info.title], ['open', { owner: null, flash: 0 }, undefined, 'Open']);
        await assert.rejects(display.screenshot({ window: w.id }), errno(95, /a file chooser/));
        p.fromPage({ type: 'picked', window: w.id, answer: { paths: ['/root/a.txt'], filter: 0 } });
        assert.deepEqual(await asked, { paths: ['/root/a.txt'], filter: 0 });
        assert.equal(display.windowList().length, 1, 'gone once answered');
        for (const answer of [{ paths: ['/a', '/b'] }, { paths: ['a'] }, { paths: [] }, { paths: ['/a'], filter: 3 }, 'yes']) {
          const again = display.pick({ kind: 'open' });
          await until(() => display.windowList().length === 2, 'another');
          p.fromPage({ type: 'picked', window: display.windowList()[1].id, answer } as never);
          assert.deepEqual(await again, { cancel: true }, JSON.stringify(answer));
        }
        // Closed, or the page gone: nothing chosen.
        const closed = display.pick({ kind: 'save' });
        await until(() => display.windowList().length === 2, 'to close');
        display.close(display.windowList()[1].id);
        assert.deepEqual(await closed, { cancel: true });
        const left = display.pick({ kind: 'folder' });
        await until(() => display.windowList().length === 2, 'to detach');
        p.close();
        display.detach();
        assert.deepEqual(await left, { cancel: true });
      } finally {
        p.close();
        display.detach();
      }
    });

    it("modal over a client's window: in its middle, kept above it, the keyboard its own; a press on the client or its taskbar button brings it forward (flashing), the client hears neither; it gone with the client's window; the keyboard back to the client", async () => {
      const host = new FilesHost();
      const display = new Display(host, { width: 1200, height: 900 });
      display.start();
      const c = await connect(host);
      const ids = await c.setup();
      const keyboard = c.id('wl_keyboard');
      const pointer = c.id('wl_pointer');
      c.request(ids.seat, 'get_keyboard', [keyboard]);
      c.request(ids.seat, 'get_pointer', [pointer]);
      const win = await c.window(host, ids, 1000, 700, solid(1000, 700, [0, 0, 255, 255]));
      const p = attachPage(display, { width: 1200, height: 900, scale: 1 }, true, SHELL, false, true);
      try {
        display.update(1, { x: 50, y: 60 });
        const asked = display.pick({ kind: 'open', window: 1 });
        await until(() => display.windowList().length === 2, 'the chooser');
        const [owner, w] = display.windowList();
        assert.deepEqual([w.kind, w.focused, owner.focused], ['picker', true, false]);
        assert.deepEqual([w.x + w.width / 2, w.y + w.height / 2], [owner.x + owner.width / 2, owner.y + owner.height / 2], 'in the middle of its owner');
        await assert.rejects(display.pick({ kind: 'open', window: 1 }), errno(16, /modal window over it already/));
        await until(() => layoutOf(p).find((x) => x.id === 1)?.blocked === true, 'the owner blocked on the page');
        assert.deepEqual(layoutOf(p).find((x) => x.id === w.id)?.modal, { owner: 1, flash: 0 });
        await tick();
        c.events();
        // A press and a key on the client, past the chooser: the client hears nothing; the chooser comes forward, flashing.
        display.input([{ type: 'pointer', x: 70, y: 80 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }, { type: 'key', key: 'KeyA', pressed: true }, { type: 'key', key: 'KeyA', pressed: false }]);
        await tick();
        assert.deepEqual([...names(c, pointer), ...names(c, keyboard)].filter((n) => n === 'button' || n === 'key' || n === 'enter'), [], 'the client heard no press, no key');
        await until(() => layoutOf(p).find((x) => x.id === w.id)?.modal?.flash === 1, 'flashed');
        assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[1, false], [w.id, true]]);
        // Its taskbar button (the owner's): the same.
        display.update(1, { focused: true });
        await until(() => layoutOf(p).find((x) => x.id === w.id)?.modal?.flash === 2, 'flashed again');
        assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[1, false], [w.id, true]]);
        // Minimized together, back together.
        display.update(1, { state: 'minimized' });
        assert.deepEqual(display.windowList().map((x) => x.state), ['minimized', 'minimized']);
        display.update(1, { focused: true });
        assert.deepEqual(display.windowList().map((x) => [x.state, x.focused]), [['normal', false], ['normal', true]]);
        // Closed: the keyboard back to the client.
        display.close(w.id);
        assert.deepEqual(await asked, { cancel: true });
        assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[1, true]]);
        await until(() => layoutOf(p).find((x) => x.id === 1)?.blocked === undefined, 'unblocked');
        // The client's window gone: so is the chooser over it.
        const gone = display.pick({ kind: 'open', window: 1 });
        await until(() => display.windowList().length === 2, 'over it again');
        c.request(win.top, 'destroy');
        assert.deepEqual(await gone, { cancel: true });
        assert.deepEqual(display.windowList(), []);
      } finally {
        p.close();
        display.detach();
      }
    });

    it("a window a modal one is over never has the keyboard: given it (the window shown again, the one on top gone), the modal one has it", async () => {
      const host = new FilesHost();
      const display = new Display(host, { width: 1200, height: 900 });
      display.start();
      const c = await connect(host);
      const ids = await c.setup();
      await c.window(host, ids, 800, 600, solid(800, 600, [0, 0, 255, 255]));
      const p = attachPage(display, { width: 1200, height: 900, scale: 1 }, true, SHELL, false, true);
      try {
        const asked = display.pick({ kind: 'open', window: 1 });
        await until(() => display.windowList().length === 2, 'the chooser');
        const chooser = display.windowList()[1].id;
        const other = await c.window(host, ids, 300, 200, solid(300, 200, RED));
        await until(() => display.windowList().length === 3, 'another window, on top');
        display.update(1, { state: 'minimized' });
        // The owner shown again by the embedder: not raised, its chooser shown with it; the window on top goes.
        display.update(1, { state: 'normal' });
        c.request(other.top, 'destroy');
        await until(() => display.windowList().length === 2, 'the other window gone');
        assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[1, false], [chooser, true]]);
        display.close(chooser);
        assert.deepEqual(await asked, { cancel: true });
      } finally {
        p.close();
        display.detach();
      }
    });

    it("minimized and shown again with its owner either way (the owner a client's or a notepad), by the embedder or an agent", async () => {
      const { display } = await setup();
      const p = desktop(display);
      try {
        const np = await display.openNotepad('/root/a.txt');
        for (const owner of [1, np]) {
          const asked = display.pick({ kind: 'open', window: owner });
          await until(() => display.windowList().length === 3, 'the chooser');
          const chooser = display.windowList()[2].id;
          const states = () => display.windowList().filter((x) => x.id === owner || x.id === chooser).map((x) => x.state);
          display.update(owner, { state: 'minimized' });
          assert.deepEqual(states(), ['minimized', 'minimized']);
          display.update(owner, { state: 'normal' });
          assert.deepEqual(states(), ['normal', 'normal'], `owner ${owner} shown again`);
          display.update(chooser, { state: 'minimized' });
          assert.deepEqual(states(), ['minimized', 'minimized']);
          display.update(chooser, { state: 'normal' }, { source: 'agent' });
          assert.deepEqual(states(), ['normal', 'normal'], `chooser over ${owner} shown again`);
          display.close(chooser);
          assert.deepEqual(await asked, { cancel: true });
        }
      } finally {
        p.close();
        display.detach();
      }
    });

    it("hidden with its owner, a chooser has not the keyboard: the window left shown has it (the owner a client's or a notepad)", async () => {
      const { display } = await setup();
      const p = desktop(display);
      try {
        const np = await display.openNotepad('/root/a.txt');
        for (const [owner, other] of [[1, np], [np, 1]]) {
          const asked = display.pick({ kind: 'open', window: owner });
          await until(() => display.windowList().length === 3, 'the chooser');
          const chooser = display.windowList()[2].id;
          display.update(owner, { state: 'minimized' });
          const focused = () => display.windowList().filter((x) => x.focused).map((x) => x.id);
          assert.deepEqual(focused(), [other], `owner ${owner} minimized`);
          display.update(owner, { focused: true });
          assert.deepEqual(focused(), [chooser]);
          display.update(chooser, { state: 'minimized' });
          assert.deepEqual(focused(), [other], `the chooser over ${owner} minimized`);
          display.close(chooser);
          assert.deepEqual(await asked, { cancel: true });
          display.update(other, { focused: true });
        }
      } finally {
        p.close();
        display.detach();
      }
    });

    it("a drop on a window a modal one is over is not that window's: none (the chooser takes none)", async () => {
      const host = new FilesHost();
      const display = new Display(host, { width: 1200, height: 900 });
      display.start();
      const c = await connect(host);
      const ids = await c.setup();
      c.request(ids.seat, 'get_pointer', [c.id('wl_pointer')]);
      const device = c.id('wl_data_device');
      c.request(bindGlobal(c, ids, 'wl_data_device_manager', 3), 'get_data_device', [device, ids.seat]);
      await c.window(host, ids, 1000, 700, solid(1000, 700, [0, 0, 255, 255]));
      const p = attachPage(display, { width: 1200, height: 900, scale: 1 }, true, SHELL, false, true);
      try {
        display.update(1, { x: 50, y: 60 });
        const asked = display.pick({ kind: 'open', window: 1 });
        await until(() => display.windowList().length === 2, 'the chooser');
        await tick();
        c.events();
        // Past the chooser, on the window under it: no drag enters it; the drop goes to no one.
        const done = display.input([{ type: 'drop', x: 70, y: 80, text: 'dropped' }]);
        await tick();
        assert.deepEqual(names(c, device), [], 'the window under the chooser heard no drag');
        await done;
        display.close(display.windowList()[1].id);
        assert.deepEqual(await asked, { cancel: true });
      } finally {
        p.close();
        display.detach();
      }
    });

    it("modal over a window of the page's own (a notepad): the page's presses on it bring the chooser forward; it moves not; closed, the chooser goes first", async () => {
      const { display } = await setup();
      const p = desktop(display);
      try {
        const np = await display.openNotepad('/root/a.txt');
        const asked = display.pick({ kind: 'save', window: np });
        await until(() => display.windowList().length === 3, 'the chooser');
        const w = display.windowList()[2];
        const before = display.windowList().find((x) => x.id === np)!;
        p.fromPage({ type: 'press', window: np, part: 0, x: 10, y: 10 });
        p.fromPage({ type: 'keyboard', window: np });
        await until(() => layoutOf(p).find((x) => x.id === w.id)?.modal?.flash === 2, 'flashed');
        const after = display.windowList().find((x) => x.id === np)!;
        assert.deepEqual([after.x, after.y, after.focused, display.windowList()[2].focused], [before.x, before.y, false, true]);
        assert.equal(layoutOf(p).find((x) => x.id === np)?.blocked, true);
        // Its owner closed (asked of the page, as a notepad is): the chooser has gone already.
        display.close(np);
        assert.deepEqual(await asked, { cancel: true });
        await until(() => p.toPage.some((m) => m.type === 'closing' && m.window === np), 'the page asked to close the notepad');
      } finally {
        p.close();
        display.detach();
      }
    });

    it("on a desktop with no handler the desktop's chooser answers, modal over the caller's window; a handler first; Close closes it; a second for the window 2", async () => {
      const host = new FilesHost();
        const logs: string[] = [];
        const display = new Display(host, { width: 1200, height: 900 }, (m) => logs.push(m));
        display.start();
        const PORTAL = 'org.freedesktop.portal.Desktop';
        const open = (c: Peer) => c.ask(PORTAL, '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.FileChooser', 'OpenFile', 'ssa{sv}', ['', 'Open', new Map()]);
        const response = (c: Peer, path: string) => untilGot(() => c.messages.find((m) => m.member === 'Response' && m.path === path), 'Response');
      const p = attachPage(display, { width: 1200, height: 900, scale: 1 }, true, SHELL, false, true);
      try {
        const w = await connect(host, 7);
        const ids = await w.setup();
        await w.window(host, ids, 300, 200, solid(300, 200, [0, 0, 255, 255]));
        const owner = display.windowList()[0].id;
        const c = new Peer(7);
        host.busConnect(c);
        await c.hello();
        const path = (await open(c)).body[0] as string;
        await until(() => display.windowList().length === 2, 'the chooser');
        const chooser = display.windowList()[1];
        assert.deepEqual([chooser.kind, chooser.focused], ['picker', true]);
        await until(() => layoutOf(p).find((x) => x.id === chooser.id)?.modal?.owner === owner, 'modal over the caller\'s window');
        assert.deepEqual(layoutOf(p).find((x) => x.id === chooser.id)?.picker, { kind: 'open', multiple: false, title: 'Open', acceptLabel: '', filters: [], currentFilter: null, currentName: '', currentFolder: '', window: owner, app: '' });
        // Another for the same window: 2 at once, logged; the page's answer is the program's.
        assert.deepEqual((await response(c, (await open(c)).body[0] as string)).body, [2, new Map()]);
        assert.ok(logs.some((l) => /a file chooser is open for its window already/.test(l)), logs.join('\n'));
        p.fromPage({ type: 'picked', window: chooser.id, answer: { paths: ['/root/新 a.txt'] } });
        assert.deepEqual((await response(c, path)).body, [0, new Map([['uris', { sig: 'as', value: ['file:///root/%E6%96%B0%20a.txt'] }]])]);
        assert.equal(display.windowList().length, 1);
        // Close: the chooser goes, no Response.
        const closing = (await open(c)).body[0] as string;
        await until(() => display.windowList().length === 2, 'another chooser');
        await c.ask(PORTAL, closing, 'org.freedesktop.portal.Request', 'Close');
        await until(() => display.windowList().length === 1, 'closed with its request');
        // A handler: it is asked, no chooser opens.
        const events: FileAskEvent[] = [];
        display.watchFileAsks((e) => events.push(e));
        await open(c);
        await untilGot(() => events.find((e) => e.type === 'fileAsk'), 'the handler asked');
        await tick();
        assert.equal(display.windowList().length, 1);
        assert.equal(c.messages.filter((m) => m.member === 'Response' && m.path === closing).length, 0);
        // The handler gone: the chooser again; the page going, it goes and the program hears 2.
        display.watchFileAsks(null);
        const left = (await open(c)).body[0] as string;
        await until(() => display.windowList().some((x) => x.kind === 'picker'), 'the chooser again');
        display.detach();
        assert.deepEqual((await response(c, left)).body, [2, new Map()]);
        assert.ok(!display.windowList().some((x) => x.kind === 'picker'));
      } finally {
        p.close();
        display.detach();
      }
    });

  });
});

describe('display: the session bus and its file chooser portal (portal.ts)', () => {
  const RED = [0, 0, 255, 255];
  const PORTAL = 'org.freedesktop.portal.Desktop';
  const open = (c: Peer) => c.ask(PORTAL, '/org/freedesktop/portal/desktop', 'org.freedesktop.portal.FileChooser', 'OpenFile', 'ssa{sv}', ['', 'Open', new Map()]);
  const response = (c: Peer, path: string) => untilGot(() => c.messages.find((m) => m.member === 'Response' && m.path === path), 'Response');

  it("listens at $XDG_RUNTIME_DIR/bus; its address in info().env; the portal's name only while a page is attached", async () => {
    const { host, display } = start();
    assert.equal(host.busPath, '/run/user/0/bus');
    // The bus is loaded when the first process connects (bus-gate.ts), once.
    assert.equal(host.busLoads, 0);
    assert.deepEqual(display.info().env, { XDG_RUNTIME_DIR: '/run/user/0', WAYLAND_DISPLAY: 'wayland-0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus' });
    const c = new Peer(5);
    host.busConnect(c);
    await c.hello();
    assert.equal((await open(c)).error, 'org.freedesktop.DBus.Error.ServiceUnknown');
    assert.equal(host.busLoads, 1);
    const page = attachPage(display);
    try {
      assert.deepEqual((await c.bus('NameHasOwner', 's', [PORTAL])).body, [true]);
      // Attached, and no one asked: 2 at once.
      assert.deepEqual((await response(c, (await open(c)).body[0] as string)).body, [2, new Map()]);
      display.detach();
    } finally {
      page.close();
    }
    assert.deepEqual((await c.bus('NameHasOwner', 's', [PORTAL])).body, [false]);
  });

  it("the caller's window: of its windows the one focused last, else its parent's; else none and its program's name", async () => {
    const { host, display } = start({ width: 200, height: 200 });
    const page = attachPage(display);
    const events: FileAskEvent[] = [];
    display.watchFileAsks((e) => events.push(e));
    try {
      const w = await connect(host, 7);
      const ids = await w.setup();
      await w.window(host, ids, 10, 10, solid(10, 10, RED));
      await w.window(host, ids, 10, 10, solid(10, 10, RED));
      const second = display.windowList().find((x) => x.focused)!.id;
      const first = display.windowList().find((x) => !x.focused)!.id;
      // The second minimized: the first gets the keyboard, and is below it in the stack.
      display.update(second, { state: 'minimized' });
      assert.deepEqual(display.windowList().map((x) => [x.id, x.focused]), [[first, true], [second, false]]);
      host.procs.set(8, { group: {}, terminal: false, parent: 7, name: 'child' });
      host.procs.set(9, { group: {}, terminal: false, parent: 1, name: 'tool' });
      const asked: { window: number | null; app: string }[] = [];
      for (const pid of [7, 8, 9]) {
        const c = new Peer(pid);
        host.busConnect(c);
        await c.hello();
        await open(c);
        const e = await untilGot(() => events.find((x) => x.type === 'fileAsk' && x.pid === pid), `the ask of ${pid}`);
        asked.push({ window: (e as { window: number | null }).window, app: (e as { app: string }).app });
      }
      assert.deepEqual(asked, [{ window: first, app: '' }, { window: first, app: 'child' }, { window: null, app: 'tool' }]);
      display.update(second, { focused: true });
      const c = new Peer(7);
      host.busConnect(c);
      await c.hello();
      const path = (await open(c)).body[0] as string;
      const e = await untilGot(() => events.filter((x) => x.type === 'fileAsk').at(3) as { ask: number; window: number } | undefined, 'the fourth ask');
      assert.equal(e.window, second);
      display.fileAnswer(e.ask, { paths: ['/root/a'] });
      assert.deepEqual((await response(c, path)).body[1], new Map([['uris', { sig: 'as', value: ['file:///root/a'] }]]));
    } finally {
      page.close();
    }
  });
});

describe('display: where a new window goes on a page with a shell (docs/display.md 窗口管理)', () => {
  // 400 × 300 with a desktop's icons (left 110): the work area is 400 × 264 (less the panel).
  const DESK = { ...SHELL, left: 110 } as typeof SHELL;
  const WORK = { width: 400, height: 300 - SHELL.panel };

  async function setup() {
    const { host, display } = start({ width: 400, height: 300 });
    const p = attachPage(display, { width: 400, height: 300, scale: 1 }, true, DESK);
    const c = await connect(host);
    return { host, display, p, c, ids: await c.setup() };
  }

  /** The frames the page was last told of: each wholly within the work area. */
  function framesInWork(p: ReturnType<typeof attachPage>, work = WORK): ScreenFrame[] {
    const layout = p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1)!;
    const frames = layout.windows.map((w) => w.frame!);
    for (const f of frames) assert.ok(f.x >= 0 && f.y >= 0 && f.x + f.width <= work.width && f.y + f.height <= work.height, `a frame past the work area: ${JSON.stringify(f)}`);
    return frames;
  }

  /** A toplevel whose client makes requests `before` its first commit: mapped by a buffer of the size its last configure asks (else `w` × `h`). */
  async function early(c: TestClient, host: FakeHost, ids: Ids, before: (top: number) => void, w = 0, h = 0): Promise<Win> {
    const surface = c.id('wl_surface');
    const xdg = c.id('xdg_surface');
    const top = c.id('xdg_toplevel');
    c.request(ids.compositor, 'create_surface', [surface]);
    c.request(ids.wm, 'get_xdg_surface', [xdg, surface]);
    c.request(xdg, 'get_toplevel', [top]);
    before(top);
    c.request(surface, 'commit');
    await tick();
    const cf = configures(c.events(), top, xdg).at(-1)!;
    const win = { surface, xdg, top } as Win;
    await redraw(c, host, ids, win, cf.serial, w || cf.width, h || cf.height);
    return win;
  }

  it('one larger than the work area starts maximized; restored, it is smaller than the work area and wholly in it', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 400, 300, solid(400, 300, RED));
      let cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.maximized)], [400, WORK.height - SHELL.title, true]);
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y, x.width, x.height]), [['maximized', 0, SHELL.title, 400, WORK.height - SHELL.title]]);
      await until(() => framesInWork(p).length === 1, 'the layout');
      display.update(1, { state: 'normal' });
      await tick();
      cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      // Three quarters of the work area within the frame.
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.maximized)], [292, 168, false]);
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      assert.equal(display.windowList()[0].state, 'normal');
      await until(() => framesInWork(p)[0].width === 292 + 2 * SHELL.border, 'the layout restored');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('one that fits but takes 80% of the work area or more starts maximized', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      // Its frame: 370 × 240 of 400 × 264, 84%.
      const w = await c.window(host, ids, 360, 200, solid(360, 200, RED));
      const cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.ok(cf.states.includes(STATE.maximized));
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      assert.equal(display.windowList()[0].state, 'maximized');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('smaller ones cascade from right of the icons, 32 apart, starting over where the next would go past the work area', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      // Frames of 160 × 140: the fifth would reach 268, past 264; it starts over half a step on, not over the first.
      for (let i = 0; i < 5; i++) await c.window(host, ids, 150, 100, solid(150, 100, RED));
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y]), [['normal', 115, 35], ['normal', 147, 67], ['normal', 179, 99], ['normal', 211, 131], ['normal', 131, 51]]);
      await until(() => framesInWork(p).length === 5, 'the layout');
      // One that would go past on the right: the cascade starts over, and it is moved left to fit.
      await c.window(host, ids, 300, 100, solid(300, 100, RED));
      assert.deepEqual(display.windowList().slice(-1).map((x) => [x.state, x.x, x.y]), [['normal', 400 - 300 - SHELL.border, 35]]);
      await until(() => framesInWork(p).length === 6, 'the layout');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('one of a size it cannot change, larger than the work area, is not maximized: at the top left, its title bar on the output', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 500, 400, solid(500, 400, RED), { fixed: true });
      assert.ok(!configures(c.events(), w.top, w.xdg).some((cf) => cf.states.includes(STATE.maximized)));
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y]), [['normal', SHELL.border, SHELL.title + SHELL.border]]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('a client fullscreen before its first frame stays so: its configures and the window list agree', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await early(c, host, ids, (top) => c.request(top, 'set_fullscreen', [0]));
      const all = configures(c.events(), w.top, w.xdg);
      assert.ok(all.every((cf) => cf.states.includes(STATE.fullscreen) && !cf.states.includes(STATE.maximized)), JSON.stringify(all));
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y, x.width, x.height]), [['fullscreen', 0, 0, 400, 300]]);
      // Leaving it: a size whose frame is wholly in the work area.
      c.request(w.top, 'unset_fullscreen');
      await tick();
      const cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.fullscreen)], [292, 168, false]);
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      assert.equal(display.windowList()[0].state, 'normal');
      await until(() => framesInWork(p)[0]?.width === 292 + 2 * SHELL.border, 'the layout out of fullscreen');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('a client maximized before its first frame: maximized in its configures and the window list; restored within the work area', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await early(c, host, ids, (top) => c.request(top, 'set_maximized'));
      const all = configures(c.events(), w.top, w.xdg);
      assert.ok(all.every((cf) => cf.states.includes(STATE.maximized) && !cf.states.includes(STATE.fullscreen)), JSON.stringify(all));
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y, x.width, x.height]), [['maximized', 0, SHELL.title, 400, WORK.height - SHELL.title]]);
      c.request(w.top, 'unset_maximized');
      await tick();
      const cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.maximized)], [292, 168, false]);
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      await until(() => framesInWork(p)[0]?.width === 292 + 2 * SHELL.border, 'the layout restored');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('restored after the output got smaller: smaller again, its frame wholly in the work area then', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 400, 300, solid(400, 300, RED));
      const seen = c.events();
      let cf = configures(seen, w.top, w.xdg).at(-1)!;
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      // 250 × 200: a work area of 250 × 164; the size it went back to (292 × 168) is past it.
      p.fromPage({ type: 'output', width: 250, height: 200, scale: 1 });
      await until(() => (seen.push(...c.events()), configures(seen, w.top, w.xdg).at(-1)!.width === 250), 'maximized to the smaller output');
      cf = configures(seen, w.top, w.xdg).at(-1)!;
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      display.update(1, { state: 'normal' });
      await tick();
      cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      // Three quarters of the work area within the frame (240 × 124).
      assert.deepEqual([cf.width, cf.height, cf.states.includes(STATE.maximized)], [180, 93, false]);
      await redraw(c, host, ids, w, cf.serial, cf.width, cf.height);
      assert.deepEqual(display.windowList().map((x) => [x.state, x.width, x.height]), [['normal', 180, 93]]);
      await until(() => framesInWork(p, { width: 250, height: 164 })[0]?.width === 190, 'the layout restored');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('one whose minimum size is past the work area is not maximized (it could not take that size): at the top left', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await early(c, host, ids, (top) => c.request(top, 'set_min_size', [450, 280]), 450, 280);
      assert.ok(!configures(c.events(), w.top, w.xdg).some((cf) => cf.states.includes(STATE.maximized)));
      assert.deepEqual(display.windowList().map((x) => [x.state, x.x, x.y]), [['normal', SHELL.border, SHELL.title + SHELL.border]]);
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('display: tiled to half the work area, maximized by the top, dragged off (docs/display.md 窗口管理)', () => {
  // 401 × 300 with the default shell: the work area is 401 × 264, the left half 200 wide and the right 201; a framed
  // window's geometry starts under its title bar (30). A new 100 × 80 window goes to (5, 35): its title bar is y 5–35.
  const OUT = { width: 401, height: 300, scale: 1 };
  const LEFT_HALF = { x: 0, y: 0, width: 200, height: 264 };
  const RIGHT_HALF = { x: 200, y: 0, width: 201, height: 264 };
  const WHOLE = { x: 0, y: 0, width: 401, height: 264 };
  const TILED = (side: number) => [STATE.activated, side, STATE.tiledTop, STATE.tiledBottom].sort();

  async function setup(wm = 1) {
    const { host, display } = start({ width: 401, height: 300 });
    const p = attachPage(display, OUT, true, SHELL);
    const c = await connect(host);
    const ids = await c.setup(wm);
    const pointer = c.id('wl_pointer');
    c.request(ids.seat, 'get_pointer', [pointer]);
    return { host, display, p, c, ids, pointer };
  }
  const layout = (p: ReturnType<typeof attachPage>) => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1);
  /** The page has the layout of the windows as they are now. */
  const synced = (p: ReturnType<typeof attachPage>, display: Display) => until(() => JSON.stringify(layout(p)?.windows.map((w) => w.info)) === JSON.stringify(display.windowList()), 'the layout as it is');
  /** The left button down at the first point, the pointer through the others, and (`up`) let go. */
  const drag = (display: Display, path: [number, number][], up = true): void =>
    void display.input([{ type: 'pointer', x: path[0][0], y: path[0][1] }, { type: 'button', pressed: true }, ...path.slice(1).map(([x, y]) => ({ type: 'pointer' as const, x, y })), ...(up ? [{ type: 'button' as const, pressed: false }] : [])]);
  const info = (display: Display, id = 1) => display.windowList().find((x) => x.id === id)!;
  const box = (display: Display, id = 1) => ((w) => [w.state, w.x, w.y, w.width, w.height])(info(display, id));
  /** The last configure, drawn at its size (else `w` × `h`). */
  const drawn = async (c: TestClient, host: FakeHost, ids: Ids, win: Win, w = 0, h = 0) => {
    await tick();
    const cf = configures(c.events(), win.top, win.xdg).at(-1)!;
    await redraw(c, host, ids, win, cf.serial, w || cf.width, h || cf.height);
    return cf;
  };
  /** A press of the client's (its button event's serial), for xdg_toplevel.move. */
  const pressed = async (display: Display, c: TestClient, x: number, y: number) => {
    display.input([{ type: 'pointer', x, y }, { type: 'button', pressed: true }]);
    await tick();
    return c.events().find((e) => e.name === 'button')!.args[0];
  };

  it('let go at the left or right edge (past the output too) or at the top: that half, or maximized; xdg_wm_base 1 gets the size alone, 2 and on the tiled states; the frame has no border', async () => {
    for (const wm of [1, 3]) {
      const { host, display, p, c, ids } = await setup(wm);
      try {
        const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
        assert.deepEqual(box(display), ['normal', 5, 35, 100, 80]);
        c.events();
        drag(display, [[50, 20], [20, 60], [3, 100]]);
        await tick();
        let cf = configures(c.events(), w.top, w.xdg).at(-1)!;
        assert.deepEqual([cf.width, cf.height, cf.states.sort()], [200, 234, wm >= 2 ? TILED(STATE.tiledLeft) : [STATE.activated]], `xdg_wm_base ${wm}`);
        assert.equal(info(display).state, 'normal', 'not before the client commits');
        await redraw(c, host, ids, w, cf.serial, 200, 234);
        assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
        await synced(p, display);
        assert.deepEqual(layout(p)!.windows[0].frame, { x: 0, y: 0, width: 200, height: 264, title: 30, border: 0 });
        // A client's resize is not done (as a maximized window's).
        const serial = await pressed(display, c, 100, 100);
        c.request(w.top, 'resize', [ids.seat, serial, 8]);
        await tick();
        display.input([{ type: 'pointer', x: 150, y: 100 }, { type: 'button', pressed: false }]);
        await tick();
        assert.deepEqual(configures(c.events(), w.top, w.xdg), [], 'no resize');
        // Back to its size and its place from before the drag; then the right edge, let go past the output: the odd unit is the right half's.
        display.update(1, { state: 'normal' });
        cf = await drawn(c, host, ids, w);
        assert.deepEqual([cf.width, cf.height, cf.states], [100, 80, [STATE.activated]]);
        assert.deepEqual(box(display), ['normal', 5, 35, 100, 80]);
        drag(display, [[60, 22], [300, 40], [420, 150]]);
        cf = await drawn(c, host, ids, w);
        assert.deepEqual([cf.width, cf.height, cf.states.sort()], [201, 234, wm >= 2 ? TILED(STATE.tiledRight) : [STATE.activated]]);
        assert.deepEqual(box(display), ['tiled-right', 200, 30, 201, 234]);
        // The top: maximized, no tiled state.
        display.update(1, { state: 'normal' });
        await drawn(c, host, ids, w);
        drag(display, [[70, 24], [200, -20]]);
        cf = await drawn(c, host, ids, w);
        assert.deepEqual([cf.width, cf.height, cf.states.sort()], [401, 234, [STATE.maximized, STATE.activated]]);
        assert.deepEqual(box(display), ['maximized', 0, 30, 401, 234]);
      } finally {
        p.close();
        display.detach();
      }
    }
  });

  it("while moved, the page is told where letting go puts it (the layout's snap, units) while the pointer is at an edge; never with no move", async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      const goes = async (x: number, y: number, want: unknown) => {
        display.input([{ type: 'pointer', x, y }]);
        await synced(p, display);
        await until(() => JSON.stringify(layout(p)!.snap) === JSON.stringify(want), `at ${x}, ${y}: ${JSON.stringify(want)}`);
      };
      await synced(p, display);
      assert.ok(!('snap' in layout(p)!), 'no snap: not a byte of it');
      // A press and a release at the edge, the pointer not moved: no tiling.
      display.update(1, { x: 0 });
      c.events();
      drag(display, [[4, 20], [4, 20]]);
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg), [], 'not asked to tile');
      display.update(1, { x: 5 });
      drag(display, [[50, 20], [150, 100]], false);
      await goes(8, 100, LEFT_HALF);
      await goes(9, 100, undefined);
      await goes(393, 100, RIGHT_HALF);
      await goes(200, 8, WHOLE);
      await goes(2, 2, LEFT_HALF);
      await goes(-50, 500, LEFT_HALF);
      await goes(200, 100, undefined);
      assert.ok(!('snap' in layout(p)!));
      display.input([{ type: 'button', pressed: false }]);
      assert.equal(info(display).state, 'normal');
      assert.ok(!('snap' in info(display)), 'not in windows()');
      // Held by its right end, the window kept on the output (32 of it) does not move as the pointer leaves the edge: the preview goes all the same.
      const a = info(display);
      drag(display, [[a.x + 95, a.y - 10], [2, 100]], false);
      await goes(2, 100, LEFT_HALF);
      const x = info(display).x;
      await goes(9, 100, undefined);
      assert.equal(info(display).x, x);
      display.input([{ type: 'button', pressed: false }]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("dragged off past 8 units, a tiled or maximized window goes back to its size, under the pointer at the same share of its title bar; a client's once it draws at it, or where it was let go", async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      display.update(1, { state: 'tiled-left' });
      await drawn(c, host, ids, w);
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      // 8 units off, and let go: nothing changes.
      drag(display, [[150, 15], [158, 7], [142, 23]]);
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg), []);
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      // Pressed at 0.78 of its title bar, 10 above its geometry; 9 off: its size from before asked for at once, and it
      // stays where it is until its client draws at it, the move going on meanwhile.
      drag(display, [[156, 20], [165, 20]], false);
      await tick();
      const cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states], [100, 80, [STATE.activated]]);
      display.input([{ type: 'pointer', x: 250, y: 120 }]);
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      await redraw(c, host, ids, w, cf.serial, 100, 80);
      assert.deepEqual(box(display), ['normal', 172, 130, 100, 80], 'under the pointer: 78 of 100 to its left, 10 above');
      display.input([{ type: 'pointer', x: 260, y: 130 }, { type: 'button', pressed: false }]);
      assert.deepEqual(box(display), ['normal', 182, 140, 100, 80], 'moved on');
      // Maximized, let go before its client draws at its size: where the pointer was let go, a quarter of 100 left of it, 20 above.
      display.update(1, { state: 'maximized' });
      await drawn(c, host, ids, w);
      drag(display, [[100.25, 10], [300, 100]]);
      await tick();
      const cf2 = configures(c.events(), w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf2.width, cf2.height, cf2.states], [100, 80, [STATE.activated]]);
      assert.equal(info(display).state, 'maximized');
      await redraw(c, host, ids, w, cf2.serial, 100, 80);
      assert.deepEqual(box(display), ['normal', 275, 120, 100, 80]);
      // Its title bar stays where it can be taken (not under the panel).
      display.update(1, { state: 'maximized' });
      await drawn(c, host, ids, w);
      drag(display, [[200, 1], [210, 20], [210, 250]]);
      await drawn(c, host, ids, w);
      assert.deepEqual(box(display), ['normal', 160, 232, 100, 80]);
      // Dragged off and let go at an edge before its client drew at its size: tiled there, its size to go back to the one from before.
      display.update(1, { state: 'tiled-left' });
      await drawn(c, host, ids, w);
      drag(display, [[120, 12], [200, 100], [420, 100]]);
      await drawn(c, host, ids, w);
      assert.deepEqual(box(display), ['tiled-right', 200, 30, 201, 234]);
      display.update(1, { state: 'normal' });
      assert.deepEqual(((x) => [x.width, x.height])(await drawn(c, host, ids, w)), [100, 80]);
      assert.deepEqual(box(display), ['normal', 160, 179, 100, 80], 'where it was, moved up into the work area');
      // Fullscreen: a client's move does nothing.
      display.update(1, { state: 'fullscreen' });
      await drawn(c, host, ids, w);
      c.request(w.top, 'move', [ids.seat, await pressed(display, c, 200, 100)]);
      await tick();
      display.input([{ type: 'pointer', x: 300, y: 200 }, { type: 'button', pressed: false }]);
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg), []);
      assert.deepEqual(box(display), ['fullscreen', 0, 0, 401, 300]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("two presses: tiled to maximized, maximized to normal; update() in and out; minimized and shown, still tiled; the client's requests; the normal size kept once", async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      const next = () => drawn(c, host, ids, w);
      const twice = () => {
        for (let i = 0; i < 2; i++) display.input([{ type: 'pointer', x: 100, y: 15 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
      };
      display.update(1, { state: 'tiled-right' });
      assert.deepEqual((await next()).states.sort(), TILED(STATE.tiledRight));
      display.update(1, { state: 'tiled-left' });
      await next();
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      display.update(1, { state: 'minimized' });
      display.update(1, { focused: true });
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234], 'minimized and shown: tiled');
      // unset_maximized: it is not maximized; fullscreen and back: tiled again.
      c.request(w.top, 'unset_maximized');
      assert.deepEqual((await next()).states.sort(), TILED(STATE.tiledLeft));
      c.request(w.top, 'set_fullscreen', [0]);
      assert.deepEqual((await next()).states.sort(), [STATE.fullscreen, STATE.activated]);
      c.request(w.top, 'unset_fullscreen');
      assert.deepEqual((await next()).states.sort(), TILED(STATE.tiledLeft));
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      // Two presses on its title bar: maximized; two more: normal, at the size and place it had before any of it.
      twice();
      assert.deepEqual((await next()).states.sort(), [STATE.maximized, STATE.activated]);
      twice();
      const cf = await next();
      assert.deepEqual([cf.width, cf.height, cf.states], [100, 80, [STATE.activated]]);
      assert.deepEqual(box(display), ['normal', 5, 35, 100, 80]);
      // set_maximized from tiled: maximized; unset: normal.
      display.update(1, { state: 'tiled-left' });
      await next();
      c.request(w.top, 'set_maximized');
      assert.deepEqual((await next()).states.sort(), [STATE.maximized, STATE.activated]);
      c.request(w.top, 'unset_maximized');
      assert.deepEqual((await next()).states, [STATE.activated]);
      assert.deepEqual(box(display), ['normal', 5, 35, 100, 80]);
      // A size given while tiled is the one it goes back to.
      display.update(1, { state: 'tiled-right' });
      await next();
      display.update(1, { width: 120, height: 90 });
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg), [], 'tiled, not resized');
      display.update(1, { state: 'normal' });
      assert.deepEqual(((x) => [x.width, x.height])(await next()), [120, 90]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('not tiled where it cannot be: a fixed size (nor maximized by the top, nor a preview), a minimum or maximum width that does not fit the half (the top maximizes); update() refuses them the same (EOPNOTSUPP, with why); no shell, no tiling by a drag (update() does)', async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const fixed = await c.window(host, ids, 100, 80, solid(100, 80, RED), { fixed: true });
      c.events();
      const at = info(display);
      drag(display, [[at.x + 40, at.y - 10], [100, 100], [2, 100]], false);
      await synced(p, display);
      assert.equal(layout(p)!.snap, undefined, 'no preview at the edge');
      display.input([{ type: 'pointer', x: 200, y: 2 }]);
      await synced(p, display);
      assert.equal(layout(p)!.snap, undefined, 'no preview at the top');
      display.input([{ type: 'button', pressed: false }]);
      await tick();
      assert.deepEqual(configures(c.events(), fixed.top, fixed.xdg), []);
      assert.equal(info(display).state, 'normal');
      // update(): the same refusal (EOPNOTSUPP), nothing asked of the client.
      assert.throws(() => display.update(1, { state: 'tiled-left' }), { errno: 95 });
      await tick();
      assert.deepEqual(configures(c.events(), fixed.top, fixed.xdg), []);
      assert.equal(info(display).state, 'normal');
    } finally {
      p.close();
      display.detach();
    }
    // Its minimum 202 wide, or its maximum 199: into neither half; maximized by the top.
    for (const [req, size, width] of [['set_min_size', [202, 1], 210], ['set_max_size', [199, 2000], 100]] as const) {
      const { host, display, p, c, ids } = await setup();
      try {
        const surface = c.id('wl_surface');
        const xdg = c.id('xdg_surface');
        const top = c.id('xdg_toplevel');
        c.request(ids.compositor, 'create_surface', [surface]);
        c.request(ids.wm, 'get_xdg_surface', [xdg, surface]);
        c.request(xdg, 'get_toplevel', [top]);
        c.request(top, req, [...size]);
        c.request(surface, 'commit');
        const win = { surface, xdg, top } as Win;
        await drawn(c, host, ids, win, width, 80);
        const a = info(display);
        drag(display, [[a.x + 20, a.y - 10], [a.x + 100, 100], [2, 100]], false);
        await synced(p, display);
        assert.equal(layout(p)!.snap, undefined, `${req}: no preview at the left`);
        display.input([{ type: 'pointer', x: 399, y: 100 }]);
        await synced(p, display);
        assert.equal(layout(p)!.snap, undefined, `${req}: no preview at the right`);
        display.input([{ type: 'pointer', x: 200, y: 3 }]);
        await synced(p, display);
        assert.deepEqual(layout(p)!.snap, WHOLE, `${req}: the top`);
        display.input([{ type: 'button', pressed: false }]);
        await tick();
        assert.ok(configures(c.events(), top, xdg).at(-1)!.states.includes(STATE.maximized), `${req}: maximized`);
        // update(): not a half either, maximized all the same.
        for (const state of ['tiled-left', 'tiled-right'] as const) assert.throws(() => display.update(1, { state }), { errno: 95 }, `${req}: update ${state}`);
        display.update(1, { state: 'maximized' });
      } finally {
        p.close();
        display.detach();
      }
    }
    {
      // Headless (no shell): a client's move to the edge is a move.
      const { host, display } = start({ width: 401, height: 300 });
      const c = await connect(host);
      const ids = await c.setup();
      c.request(ids.seat, 'get_pointer', [c.id('wl_pointer')]);
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      c.request(w.top, 'move', [ids.seat, await pressed(display, c, 10, 10)]);
      await tick();
      display.input([{ type: 'pointer', x: 2, y: 100 }, { type: 'button', pressed: false }]);
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg), []);
      assert.deepEqual(box(display), ['normal', -8, 90, 100, 80]);
      // update() still tiles it: the window can be half the output (the drag alone needs the shell).
      display.update(1, { state: 'tiled-left' });
      await tick();
      assert.deepEqual(configures(c.events(), w.top, w.xdg).map((x) => [x.width, x.height]), [[200, 300]]);
    }
  });

  it('the work area changes (the output; the panel, attached again): a tiled window is configured for its new half', async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      display.update(1, { state: 'tiled-right' });
      await drawn(c, host, ids, w);
      const seen: Event[] = [];
      p.fromPage({ type: 'output', width: 301, height: 200, scale: 1 });
      await until(() => (seen.push(...c.events()), configures(seen, w.top, w.xdg).at(-1)?.width === 151), 'configured for the new half');
      let cf = configures(seen, w.top, w.xdg).at(-1)!;
      assert.deepEqual([cf.width, cf.height, cf.states.sort()], [151, 134, TILED(STATE.tiledRight)]);
      await redraw(c, host, ids, w, cf.serial, 151, 134);
      assert.deepEqual(box(display), ['tiled-right', 150, 30, 151, 134]);
      p.close();
      display.detach();
      cf = await drawn(c, host, ids, w);
      assert.deepEqual([cf.width, cf.height], [201, 300], 'headless: half the output, no title bar, no panel');
      const p2 = attachPage(display, OUT, true, { ...SHELL, panel: 50 });
      p2.close();
      cf = await drawn(c, host, ids, w);
      assert.deepEqual([cf.width, cf.height], [201, 300 - 50 - 30]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('dragged off before its client drew the state asked (two presses, then no answer), and dragged again: its place stays a number', async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      // Two presses on the title bar: maximized asked; the client does not draw it.
      for (let i = 0; i < 2; i++) display.input([{ type: 'pointer', x: 50, y: 20 }, { type: 'button', pressed: true }, { type: 'button', pressed: false }]);
      await tick();
      // Dragged off (back to normal asked, where it goes once drawn), then again before the client drew anything.
      drag(display, [[50, 22], [150, 120]]);
      await tick();
      drag(display, [[90, 24], [200, 150], [210, 160]]);
      await drawn(c, host, ids, w);
      await synced(p, display);
      const [state, x, y] = box(display);
      assert.ok(state === 'normal' && Number.isFinite(x) && Number.isFinite(y), JSON.stringify(box(display)));
      assert.ok(layout(p)!.windows.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y)), 'the layout too');
    } finally {
      p.close();
      display.detach();
    }
  });

  it("a client's move dragged off with the pointer far outside its geometry: the pointer's share of its width kept within it", async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      display.update(1, { state: 'tiled-left' });
      await drawn(c, host, ids, w);
      // Its geometry 1 × 1 at the top left of its surface (200 × 234): a press far right of it, then its move.
      c.request(w.xdg, 'set_window_geometry', [0, 0, 1, 1]);
      c.request(w.surface, 'commit');
      await tick();
      c.request(w.top, 'move', [ids.seat, await pressed(display, c, 150, 200)]);
      await tick();
      display.input([{ type: 'pointer', x: 170, y: 220 }]);
      await tick();
      const cf = configures(c.events(), w.top, w.xdg).at(-1)!;
      c.request(w.xdg, 'set_window_geometry', [0, 0, 100, 80]);
      await redraw(c, host, ids, w, cf.serial, 100, 80);
      const { state, x, width } = info(display);
      assert.ok(state === 'normal' && x <= 170 && 170 <= x + width, `under the pointer: ${JSON.stringify(box(display))}`);
      display.input([{ type: 'button', pressed: false }]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it('its client makes it too wide for a half during the move: let go at the edge, not tiled, the preview gone', async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      const a = info(display);
      drag(display, [[a.x + 20, a.y - 10], [100, 100], [2, 100]], false);
      await synced(p, display);
      assert.deepEqual(layout(p)!.snap, LEFT_HALF);
      c.request(w.top, 'set_min_size', [202, 1]);
      c.request(w.surface, 'commit');
      await tick();
      c.events();
      display.input([{ type: 'button', pressed: false }]);
      await tick();
      await synced(p, display);
      assert.deepEqual([info(display).state, layout(p)!.snap], ['normal', undefined]);
      assert.ok(!configures(c.events(), w.top, w.xdg).some((x) => x.states.includes(STATE.tiledLeft)), 'not asked to tile');
    } finally {
      p.close();
      display.detach();
    }
  });

  it("unset_maximized moves a window back into the work area: the page hears of it at once", async () => {
    const { host, display, p, c, ids } = await setup(3);
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      display.update(1, { x: 380 });
      // Maximized asked and not drawn; then the client's own unset_maximized: back into the work area.
      display.update(1, { state: 'maximized' });
      await tick();
      c.request(w.top, 'unset_maximized');
      await tick();
      assert.equal(info(display).x, 296);
      await synced(p, display);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("the window goes while it is moved (destroyed, its client gone; dragged off and not drawn yet): the preview goes, the move ends, the pointer is the other client's again", async () => {
    for (const how of ['destroy', 'disconnect', 'torn']) {
      const { host, display, p, c, ids } = await setup();
      try {
        const other = await connect(host, 8);
        const oi = await other.setup();
        const op = other.id('wl_pointer');
        other.request(oi.seat, 'get_pointer', [op]);
        await other.window(host, oi, 300, 200, solid(300, 200, GREEN));
        display.update(1, { x: 5, y: 60 });
        const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
        if (how === 'torn') {
          display.update(2, { state: 'tiled-left' });
          await drawn(c, host, ids, w);
          drag(display, [[100, 10], [150, 60]], false);
          await tick();
          assert.equal(info(display, 2).state, 'tiled-left', 'dragged off, not drawn yet');
        } else {
          const a = info(display, 2);
          drag(display, [[a.x + 20, a.y - 10], [150, 100], [3, 100]], false);
          await synced(p, display);
          assert.deepEqual(layout(p)!.snap, LEFT_HALF);
        }
        if (how === 'disconnect') c.conn.close();
        else c.request(w.top, 'destroy');
        await until(() => display.windowList().length === 1, 'gone');
        await synced(p, display);
        assert.equal(layout(p)!.snap, undefined, `${how}: no preview`);
        other.events();
        display.input([{ type: 'pointer', x: 100, y: 150 }, { type: 'pointer', x: 6, y: 150 }, { type: 'button', pressed: false }]);
        await tick();
        const names = other.events().filter((e) => e.id === op).map((e) => e.name);
        assert.ok(names.includes('button'), `${how}: the other client has the pointer: ${names.join(' ')}`);
        assert.deepEqual(box(display), ['normal', 5, 60, 300, 200], `${how}: the other window not moved`);
        await synced(p, display);
        assert.equal(layout(p)!.snap, undefined);
      } finally {
        p.close();
        display.detach();
      }
    }
  });

  it("a client's move (xdg_toplevel.move) tiles at the edge, and drags a tiled one off", async () => {
    const { host, display, p, c, ids } = await setup();
    try {
      const w = await c.window(host, ids, 100, 80, solid(100, 80, RED));
      c.request(w.top, 'move', [ids.seat, await pressed(display, c, 30, 55)]);
      await tick();
      display.input([{ type: 'pointer', x: 2, y: 120 }, { type: 'button', pressed: false }]);
      await drawn(c, host, ids, w);
      assert.deepEqual(box(display), ['tiled-left', 0, 30, 200, 234]);
      // On its surface a quarter of the way along, 40 down: dragged off, 25 of 100 left of the pointer, 40 above it.
      c.request(w.top, 'move', [ids.seat, await pressed(display, c, 50, 70)]);
      await tick();
      display.input([{ type: 'pointer', x: 250, y: 150 }]);
      await drawn(c, host, ids, w);
      display.input([{ type: 'button', pressed: false }]);
      assert.deepEqual(box(display), ['normal', 225, 110, 100, 80]);
    } finally {
      p.close();
      display.detach();
    }
  });

  it("the page's own windows the same, at once; a file chooser is not tiled", async () => {
    const host = new AppsHost();
    const display = new Display(host, { width: 401, height: 300 });
    display.start();
    const p = attachPage(display, OUT, true, SHELL, false, true);
    try {
      const id = display.openTasks('任务管理器');
      display.update(id, { width: 100, height: 80, x: 50, y: 60 });
      // The page's press on its frame (FromPage press), then the input: the port keeps them in order.
      const press = (path: [number, number][], up = true) => {
        p.fromPage({ type: 'press', window: id, part: 16, x: path[0][0], y: path[0][1] });
        p.fromPage({ type: 'input', events: [{ type: 'pointer', x: path[0][0], y: path[0][1] }, { type: 'button', pressed: true }, ...path.slice(1).map(([x, y]) => ({ type: 'pointer' as const, x, y })), ...(up ? [{ type: 'button' as const, pressed: false }] : [])] });
      };
      const settle = (want: unknown[]) => until(() => JSON.stringify(box(display, id)) === JSON.stringify(want), `${JSON.stringify(want)}`);
      press([[80, 40], [200, 100], [400, 100]]);
      await settle(['tiled-right', 200, 30, 201, 234]);
      // Dragged off: at once, at the same share of its title bar (a half), 10 above; again to the left edge.
      press([[300, 20], [300, 200]], false);
      await settle(['normal', 250, 210, 100, 80]);
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: 3, y: 210 }] });
      await until(() => JSON.stringify(layout(p)?.snap) === JSON.stringify(LEFT_HALF), 'the preview');
      p.fromPage({ type: 'input', events: [{ type: 'button', pressed: false }] });
      await settle(['tiled-left', 0, 30, 200, 234]);
      await synced(p, display);
      assert.deepEqual([layout(p)!.snap, layout(p)!.windows[0].frame?.border], [undefined, 0]);
      // Two presses: maximized; restored, where it was before the first drag.
      press([[100, 10]]);
      press([[100, 10]]);
      await settle(['maximized', 0, 30, 401, 234]);
      display.update(id, { state: 'normal' });
      assert.deepEqual(box(display, id), ['normal', 50, 60, 100, 80]);
      // A file chooser: no preview, not tiled.
      void display.pick({ kind: 'open' });
      await until(() => display.windowList().some((w) => w.kind === 'picker'), 'the chooser');
      const pk = display.windowList().find((w) => w.kind === 'picker')!;
      p.fromPage({ type: 'press', window: pk.id, part: 16, x: pk.x + 20, y: pk.y - 10 });
      p.fromPage({ type: 'input', events: [{ type: 'pointer', x: pk.x + 20, y: pk.y - 10 }, { type: 'button', pressed: true }, { type: 'pointer', x: 2, y: 100 }] });
      await until(() => info(display, pk.id).x !== pk.x, 'moved');
      await synced(p, display);
      assert.equal(layout(p)!.snap, undefined);
      p.fromPage({ type: 'input', events: [{ type: 'button', pressed: false }] });
      await until(() => !display.operator().holding, 'let go');
      assert.equal(info(display, pk.id).state, 'normal');
      assert.throws(() => display.update(pk.id, { state: 'tiled-right' }), { errno: 95 });
      assert.equal(info(display, pk.id).state, 'normal');
    } finally {
      p.close();
      display.detach();
    }
  });
});

describe('host-managed app windows (openAppWeb)', () => {
  const OUT = { width: 800, height: 600, scale: 1 };
  const layout = (p: ReturnType<typeof attachPage>) => p.toPage.filter((m): m is Extract<ToPage, { type: 'layout' }> => m.type === 'layout').at(-1);
  const synced = (p: ReturnType<typeof attachPage>, display: Display) => until(() => JSON.stringify(layout(p)?.windows.map((w) => w.info)) === JSON.stringify(display.windowList()), 'the layout as it is');
  const info = (display: Display, id: number) => display.windowList().find((x) => x.id === id)!;

  it('opens chromeless app windows with pid, title/close FromPage messages, hidden/frameless/non-resizable flags, and askClose confirmation', async () => {
    const host = new AppsHost();
    const display = new Display(host, { width: 800, height: 600 });
    display.start();
    assert.throws(() => display.openAppWeb({ hostTab: 't1' }), { errno: 95 });
    const p = attachPage(display, OUT, true, SHELL, false, true);
    try {
      assert.throws(() => display.openAppWeb({}), { errno: 22 });
      const id = display.openAppWeb({
        hostTab: 't-app-1',
        pid: 42,
        app: 'demo.desktop',
        title: 'Demo App',
        url: 'http://localhost:8080/',
        portalUrl: '/__portal__/.auto/t-app-1/box/8080/',
        width: 400,
        height: 300,
        x: 50,
        y: 60,
        resizable: false,
        decorated: false,
        askClose: true,
        bg: '#112233',
      });
      const w = info(display, id);
      assert.equal(w.kind, 'web');
      assert.equal(w.pid, 42);
      assert.equal(w.app, 'demo.desktop');
      assert.equal(w.title, 'Demo App');
      assert.equal(w.decorated, false);
      assert.equal(w.resizable, false);
      assert.equal(w.x, 50);
      assert.equal(w.y, 60);
      assert.equal(w.width, 400);
      assert.equal(w.height, 300);
      await synced(p, display);
      assert.equal(layout(p)!.windows[0].frame, null, 'frameless app window has no shell frame');
      assert.equal(layout(p)!.windows[0].web?.hostTab, 't-app-1');
      assert.equal(layout(p)!.windows[0].web?.bg, '#112233');

      // Dynamic title via FromPage title.
      p.fromPage({ type: 'title', window: id, title: 'Updated Title' });
      await until(() => info(display, id).title === 'Updated Title', 'title updated');

      // Hidden toggle via update({ hidden: true / false }).
      display.update(id, { hidden: true } as never);
      await synced(p, display);
      assert.equal(layout(p)!.windows[0].hidden, true);
      display.update(id, { hidden: false, focused: true } as never);
      await synced(p, display);
      assert.equal(layout(p)!.windows[0].hidden, false);
      assert.equal(info(display, id).focused, true);

      // askClose: display.close() sends ToPage closing instead of destroying immediately; FromPage close finishes it.
      const before = p.toPage.length;
      display.close(id);
      await until(() => p.toPage.slice(before).some((m) => m.type === 'closing' && m.window === id), 'ToPage closing sent');
      assert.equal(display.windowList().some((x) => x.id === id), true, 'window stays open until page confirms');
      p.fromPage({ type: 'close', window: id });
      await until(() => !display.windowList().some((x) => x.id === id), 'window closed after FromPage close');
    } finally {
      p.close();
      display.detach();
    }
  });

  it('openAppWeb({ owner }) creates a true desktop modal over its owner: centered, blocks & flashes, rejects EBUSY/ENOENT, closes with owner', async () => {
    const host = new AppsHost();
    const display = new Display(host, { width: 800, height: 600 });
    display.start();
    const p = attachPage(display, OUT, true, SHELL, false, true);
    try {
      const ownerId = display.openAppWeb({
        hostTab: 't-owner',
        title: 'Owner App',
        width: 300,
        height: 200,
        x: 40,
        y: 50,
      });
      // Missing / invalid owner errors before creating any window.
      assert.throws(() => display.openAppWeb({ hostTab: 'dlg:bad1', owner: 9999 }), /no window 9999/);
      assert.throws(() => display.openAppWeb({ hostTab: 'dlg:bad2', owner: 'nope' }), /owner/);

      const dlgId = display.openAppWeb({
        hostTab: 'dlg:1',
        title: 'Confirm',
        width: 160,
        height: 100,
        resizable: false,
        owner: ownerId,
      });
      // Second modal over the same owner is rejected with EBUSY.
      assert.throws(() => display.openAppWeb({ hostTab: 'dlg:2', owner: ownerId }), /has a modal window over it already/);

      await synced(p, display);
      const lay1 = layout(p)!.windows;
      const ownerWin = lay1.find((w) => w.id === ownerId)!;
      const dlgWin = lay1.find((w) => w.id === dlgId)!;
      assert.equal(ownerWin.blocked, true, 'owner is marked blocked');
      assert.deepEqual(dlgWin.modal, { owner: ownerId, flash: 0 });
      assert.equal(info(display, dlgId).focused, true);
      // Modal is centered over owner within work area.
      assert.equal(dlgWin.x, 40 + (300 - 160) / 2);

      // Focusing the blocked owner flashes the modal titlebar and keeps focus on the modal.
      display.update(ownerId, { focused: true });
      await until(() => layout(p)!.windows.find((w) => w.id === dlgId)?.modal?.flash === 1, 'modal flash increments');
      assert.equal(info(display, dlgId).focused, true);

      // Closing modal returns keyboard focus to owner and unblocks it.
      display.close(dlgId);
      await synced(p, display);
      assert.equal(info(display, ownerId).focused, true);
      assert.equal(layout(p)!.windows.find((w) => w.id === ownerId)?.blocked, undefined);

      // Opening a modal and closing the owner automatically closes the modal too.
      const dlg2 = display.openAppWeb({ hostTab: 'dlg:3', title: 'Alert', width: 160, height: 90, resizable: false, owner: ownerId });
      await synced(p, display);
      assert.equal(display.windowList().some((x) => x.id === dlg2), true);
      display.close(ownerId);
      await synced(p, display);
      assert.equal(display.windowList().some((x) => x.id === ownerId), false);
      assert.equal(display.windowList().some((x) => x.id === dlg2), false);
    } finally {
      p.close();
      display.detach();
    }
  });
});



