// The GPU worker's parts that need no WebGL (src/gpu, docs/gui.md 二期): the command ring (encoding, batches, the
// wrap and a full ring, the bell, answers, a ring given up), the C library's generated half of the command list,
// the GLES commands on a WebGL of the test's (GL's errors, names, locations, data inline and by pointer, pointers
// outside the memory), EGL's state in the worker (contexts, surfaces, the canvas a window waits for, frames), and
// the kernel's /dev/gpu sessions (which process a worker serves, the rings it is given, exec and exit).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { generate, OUT } from '../../tools/gen-gles.mjs';
import { CONTEXT_ALPHA, DATA_INLINE, DATA_NONE, DATA_POINTER, GET_INTEGER, GLES, CONTROL, OPS, STRING_EXTENSIONS, STRING_VERSION, SURFACE_PBUFFER, SURFACE_WINDOW } from '../../src/gpu/commands.ts';
import { GL_CONTEXT_LOST, GL_INVALID_ENUM, GL_INVALID_OPERATION, GL_INVALID_VALUE, GL_NO_ERROR, GlesContext, type ProcessMemory } from '../../src/gpu/gles.ts';
import { BELL, HEAD, loseRing, MAGIC, REPLY, RESULT, RingError, RingReader, RingWriter, STATE, STATE_LOST, TAIL } from '../../src/gpu/ring.ts';
import { CANVAS_WAIT_MS, EGL_BAD_ACCESS, EGL_BAD_CONTEXT, EGL_BAD_SURFACE, GpuSession, WasmMemory, type SessionHost } from '../../src/gpu/session.ts';
import type { ToGpu } from '../../src/gpu/protocol.ts';
import { Gpu } from '../../src/kernel/gpu.ts';
import type { Kernel } from '../../src/kernel/kernel.ts';
import { Mm } from '../../src/kernel/mm.ts';
import type { Process } from '../../src/kernel/task.ts';
import { E, type KError } from '../../src/shared/errno.ts';

const RING = 4096;

function memory(bytes = 1 << 20): { buffer: SharedArrayBuffer; mem: ProcessMemory } {
  const buffer = new SharedArrayBuffer(bytes);
  const u8 = new Uint8Array(buffer);
  return { buffer, mem: { bytes: (p, n) => (Number.isInteger(p) && Number.isInteger(n) && p >= 0 && n >= 0 && p + n <= u8.byteLength ? u8.subarray(p, p + n) : null) } };
}

/** A ring at `base` of a fresh memory: its writer and reader. */
function ring(base = 1024, size = RING) {
  const { buffer, mem } = memory();
  const w = new RingWriter(buffer, base, size);
  return { buffer, mem, w, r: new RingReader(buffer, base) };
}

describe('gpu: the command ring', () => {
  it('reads what was written, in order: ops, words, floats and bytes', () => {
    const { w, r } = ring();
    w.put(OPS.glClearColor, [0.25, 0.5, 0.75, 1], undefined, [0, 1, 2, 3]);
    w.put(OPS.glBindTexture, [0x0de1, 7]);
    w.put(OPS.glShaderSource, [3, DATA_INLINE, 5], new TextEncoder().encode('hello'));
    const a = r.next()!;
    assert.deepEqual([a.op, a.words], [OPS.glClearColor, 4]);
    assert.deepEqual(Array.from(r.f32.subarray(a.at, a.at + 4)), [0.25, 0.5, 0.75, 1]);
    r.advance(a);
    const b = r.next()!;
    assert.deepEqual([b.op, r.i32[b.at], r.i32[b.at + 1]], [OPS.glBindTexture, 0x0de1, 7]);
    r.advance(b);
    const c = r.next()!;
    assert.equal(new TextDecoder().decode(r.u8.subarray((c.at + 3) * 4, (c.at + 3) * 4 + 5)), 'hello');
    r.advance(c);
    assert.equal(r.next(), null);
  });

  it('takes a batch far longer than the ring, the writer waiting for room, and wraps with a pad', () => {
    const { w, r } = ring();
    // 1000 commands of 5 words (20 KiB) through 4 KiB: the reader frees room as a worker would, the writer never waits forever.
    let read = 0;
    let sum = 0;
    for (let i = 0; i < 1000; i++) {
      while (!w.put(OPS.glUniform4f, [1, i, i, i], undefined, [], false)) {
        for (let c = r.next(); c; c = r.next()) {
          sum += r.i32[c.at + 1];
          read++;
          r.advance(c);
        }
        r.done();
      }
    }
    for (let c = r.next(); c; c = r.next()) {
      sum += r.i32[c.at + 1];
      read++;
      r.advance(c);
    }
    assert.equal(read, 1000);
    assert.equal(sum, (999 * 1000) / 2);
    // The head went round the ring several times; commands never straddle its end.
    assert.ok((Atomics.load(w.i32, (1024 >> 2) + HEAD) >>> 0) > 4 * RING);
  });

  it('says when it is full, refuses a command longer than itself', () => {
    const { w } = ring();
    let n = 0;
    while (w.put(OPS.glFlush, [], undefined, [], false)) n++;
    assert.equal(n, RING / 4);
    assert.throws(() => w.put(OPS.glShaderSource, [1, DATA_INLINE, RING], new Uint8Array(RING)), RangeError);
  });

  it('rings the bell: the count changes and a waiter wakes', async () => {
    const { w, r } = ring();
    const before = r.bell();
    const waited = Atomics.waitAsync(r.i32, r.bellIndex, before);
    assert.equal(waited.async, true);
    w.ring();
    assert.equal(await waited.value, 'ok');
    assert.equal(r.bell(), before + 1);
    assert.equal(Atomics.load(w.i32, (1024 >> 2) + BELL), before + 1);
  });

  it('answers: RESULT, then REPLY where the tail is after the command; the writer waits for exactly that', () => {
    const { w, r } = ring();
    w.put(OPS.glGetError);
    const c = r.next()!;
    r.advance(c);
    r.answer([0x502, -1]);
    const h = 1024 >> 2;
    assert.equal(Atomics.load(r.i32, h + REPLY), Atomics.load(r.i32, h + HEAD));
    assert.equal(Atomics.load(r.i32, h + TAIL), Atomics.load(r.i32, h + HEAD));
    assert.deepEqual(Array.from(w.wait(10)!.subarray(0, 2)), [0x502, -1]);
    // A command not answered yet: the writer waits until its time is up.
    w.put(OPS.glGetError);
    assert.equal(w.wait(5), null);
  });

  it('a lost ring ends the writer\'s waits at once', () => {
    const { buffer, w } = ring();
    w.put(OPS.glGetError);
    loseRing(buffer, 1024);
    assert.equal(Atomics.load(w.i32, (1024 >> 2) + STATE), STATE_LOST);
    const t0 = performance.now();
    assert.equal(w.wait(), null);
    assert.ok(performance.now() - t0 < 100);
    assert.equal(w.put(OPS.glFlush, [], undefined, [], false), false);
  });

  it('refuses a ring that is not one, and a command that makes no sense', () => {
    const { buffer } = memory();
    assert.throws(() => new RingReader(buffer, 1000), RingError);
    assert.throws(() => new RingReader(buffer, 1024), /magic/);
    const { buffer: b2, w } = ring();
    new Int32Array(b2)[(1024 >> 2) + 4] = 3000;
    assert.throws(() => new RingReader(b2, 1024), /size/);
    new Int32Array(b2)[(1024 >> 2) + 4] = RING;
    new Int32Array(b2)[(1024 >> 2) + MAGIC] = 0;
    assert.throws(() => new RingReader(b2, 1024), /magic/);
    const bad = (header: number, head: number): void => {
      const { buffer: b, r } = ring();
      const i32 = new Int32Array(b);
      i32[(1024 + 64) >> 2] = header;
      Atomics.store(i32, (1024 >> 2) + HEAD, head);
      assert.throws(() => r.next(), RingError);
    };
    bad(OPS.glFlush, 4); // no words
    bad(OPS.glFlush | (3 << 16), 8); // more words than written
    bad(OPS.glFlush | (1 << 16), 6); // a head not on a word
    bad(OPS.glFlush | (1 << 16), RING + 4); // the head past the room there is
    assert.ok(w);
  });
});

describe('gpu: the C half of the command list', () => {
  it('tools/toolchain/gles/commands.h is what tools/gen-gles.mjs writes', () => {
    assert.equal(fs.readFileSync(OUT, 'utf8'), generate(), 'run: node tools/gen-gles.mjs');
  });

  it('gives each op once, the worker\'s below GL\'s', () => {
    const all = [...CONTROL, ...GLES];
    assert.equal(new Set(all.map((c) => c.op)).size, all.length);
    assert.equal(new Set(all.map((c) => c.name)).size, all.length);
    assert.ok(Math.max(...CONTROL.map((c) => c.op)) < Math.min(...GLES.map((c) => c.op)));
    for (const c of all) assert.match(c.args, /^[iufzBTPSFRVL]*$/, c.name);
  });
});

/** WebGL's constants the worker uses by name. */
const GL_CONSTANTS: Record<string, number> = {
  FRAMEBUFFER: 0x8d40,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  DRAW_FRAMEBUFFER: 0x8ca9,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  MAX_SAMPLES: 0x8d57,
  RGBA8: 0x8058,
  RGB8: 0x8051,
  DEPTH24_STENCIL8: 0x88f0,
  DEPTH_COMPONENT24: 0x81a6,
  STENCIL_INDEX8: 0x8d48,
  COLOR_ATTACHMENT0: 0x8ce0,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  DEPTH_ATTACHMENT: 0x8d00,
  STENCIL_ATTACHMENT: 0x8d20,
  SCISSOR_TEST: 0x0c11,
  RASTERIZER_DISCARD: 0x8c89,
  COLOR_BUFFER_BIT: 0x4000,
  NEAREST: 0x2600,
  COLOR_WRITEMASK: 0x0c23,
};

/** A WebGL 2 context of the test's: it records calls, makes objects, answers parameters from `params`. */
function fakeGl(given: Record<number, unknown> = {}) {
  const params: Record<number, unknown> = { [GL_CONSTANTS.COLOR_WRITEMASK]: [true, true, true, true], ...given };
  const calls: [string, unknown[]][] = [];
  const errors: number[] = [];
  let made = 0;
  const object = (kind: string) => ({ kind, n: ++made });
  const target: Record<string, unknown> = {
    NO_ERROR: 0,
    READ_FRAMEBUFFER: 0x8ca8,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    PIXEL_PACK_BUFFER: 0x88eb,
    PIXEL_PACK_BUFFER_BINDING: 0x88ed,
    PACK_ALIGNMENT: 0x0d05,
    PACK_ROW_LENGTH: 0x0d02,
    PACK_SKIP_ROWS: 0x0d03,
    PACK_SKIP_PIXELS: 0x0d04,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    VERSION: 0x1f02,
    SHADING_LANGUAGE_VERSION: 0x8b8c,
    getSupportedExtensions: () => ['EXT_color_buffer_float', 'WEBGL_debug_renderer_info'],
    getExtension: (n: string) => (n === 'EXT_color_buffer_float' ? {} : null),
    getError: () => errors.shift() ?? 0,
    getParameter: (p: number) => (p in params ? params[p] : null),
    createBuffer: () => object('buffer'),
    createTexture: () => object('texture'),
    createFramebuffer: () => object('framebuffer'),
    createRenderbuffer: () => object('renderbuffer'),
    createVertexArray: () => object('vao'),
    createProgram: () => object('program'),
    createShader: () => object('shader'),
    getUniformLocation: (_p: unknown, name: string) => (name === 'none' ? null : { uniform: name }),
    getAttribLocation: () => 3,
    getShaderInfoLog: () => 'a log',
    getProgramParameter: () => true,
    isTexture: () => true,
    readPixels: (...args: unknown[]) => {
      calls.push(['readPixels', args]);
      (args[6] as Uint8Array).fill(9);
    },
  };
  const gl = new Proxy(target, {
    get(t, name: string) {
      if (name in t) return t[name];
      if (/^[A-Z0-9_]+$/.test(name)) {
        assert.ok(name in GL_CONSTANTS, `the fake WebGL has no ${name}`);
        return GL_CONSTANTS[name];
      }
      return (...args: unknown[]) => void calls.push([name, args]);
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls, errors };
}

/** Puts command `name` with `args` (and `floats` among them) and `data` into a ring and runs it on `ctx`. */
function runOne(ctx: GlesContext, name: string, args: number[] = [], opts: { floats?: number[]; data?: Uint8Array | 'none'; byPointer?: number; size?: number } = {}) {
  const { buffer, mem, w, r } = ring();
  const op = OPS[name];
  let extra: number[] = [];
  let bytes: Uint8Array | undefined;
  if (opts.data === 'none') extra = [DATA_NONE];
  else if (opts.data) {
    extra = [DATA_INLINE, opts.data.byteLength];
    bytes = opts.data;
  } else if (opts.byPointer !== undefined) extra = [DATA_POINTER, opts.byPointer, opts.size ?? 0];
  w.put(op, [...args, ...extra], bytes, opts.floats ?? []);
  const c = r.next()!;
  r.advance(c);
  ctx.run(c, r, mem);
  return { buffer, mem, r, result: Array.from(new Int32Array(buffer, 1024 + RESULT * 4, 8)), answered: Atomics.load(r.i32, (1024 >> 2) + REPLY) === Atomics.load(r.i32, (1024 >> 2) + HEAD) };
}

describe('gpu: OpenGL ES on WebGL', () => {
  it('calls WebGL for a command of words, with the process\'s names made objects at first use', () => {
    const { gl, calls } = fakeGl();
    const ctx = new GlesContext(gl);
    runOne(ctx, 'glBindTexture', [0x0de1, 5]);
    runOne(ctx, 'glBindTexture', [0x0de1, 5]);
    runOne(ctx, 'glClearColor', [0.5, 0, 1, 1], { floats: [0, 1, 2, 3] });
    runOne(ctx, 'glColorMask', [1, 0, 1, 0]);
    runOne(ctx, 'glClearDepthf', [0.5], { floats: [0] });
    assert.deepEqual(calls.map(([n]) => n), ['bindTexture', 'bindTexture', 'clearColor', 'colorMask', 'clearDepth']);
    assert.equal(calls[0][1][1], calls[1][1][1], 'the same texture both times');
    assert.deepEqual(calls[2][1], [0.5, 0, 1, 1]);
    assert.deepEqual(calls[3][1], [true, false, true, false]);
  });

  it('glGetError: the worker\'s own first, then WebGL\'s, one at a time; WebGL\'s lost context is GL\'s', () => {
    const { gl, errors } = fakeGl();
    const ctx = new GlesContext(gl);
    // A program the process never made: GL_INVALID_VALUE here, and no call.
    runOne(ctx, 'glUseProgram', [77]);
    errors.push(GL_INVALID_ENUM, 0x9242);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_ENUM);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_CONTEXT_LOST);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_NO_ERROR);
  });

  it('uniform locations are numbers of the program\'s, made when asked; -1 is none and does nothing', () => {
    const { gl, calls } = fakeGl();
    const ctx = new GlesContext(gl);
    runOne(ctx, 'glCreateProgram', [4]);
    runOne(ctx, 'glLinkProgram', [4]);
    const name = (s: string) => new TextEncoder().encode(`${s}\0`);
    const a = runOne(ctx, 'glGetUniformLocation', [4], { data: name('a') });
    const b = runOne(ctx, 'glGetUniformLocation', [4], { data: name('b') });
    const none = runOne(ctx, 'glGetUniformLocation', [4], { data: name('none') });
    assert.ok(a.answered && b.answered && none.answered);
    assert.deepEqual([a.result[0], b.result[0], none.result[0]], [1, 2, -1]);
    runOne(ctx, 'glUseProgram', [4]);
    runOne(ctx, 'glUniform1f', [2, 0.5], { floats: [1] });
    runOne(ctx, 'glUniform1f', [-1, 0.5], { floats: [1] });
    const uniforms = calls.filter(([n]) => n === 'uniform1f');
    assert.deepEqual(uniforms[0][1], [{ uniform: 'b' }, 0.5]);
    assert.equal(uniforms[1][1][0], null);
    // A location of no uniform: GL_INVALID_OPERATION (WebGL gets null).
    runOne(ctx, 'glUniform1f', [9, 0.5], { floats: [1] });
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_OPERATION);
  });

  it('takes data inline and by pointer (then answers); a pointer outside the memory is GL_INVALID_VALUE, answered, no call', () => {
    const { gl, calls } = fakeGl();
    const ctx = new GlesContext(gl);
    const inline = runOne(ctx, 'glBufferData', [0x8892, 4, 0x88e4], { data: Uint8Array.of(1, 2, 3, 4) });
    assert.equal(inline.answered, false);
    assert.deepEqual(Array.from(calls[0][1][1] as Uint8Array), [1, 2, 3, 4]);
    // By pointer: the worker reads the process's memory (bytes it put at 200 000).
    const { buffer, mem, w, r } = ring();
    new Uint8Array(buffer).set([5, 6, 7], 200000);
    w.put(OPS.glBufferSubData, [0x8892, 8, DATA_POINTER, 200000, 3]);
    const c = r.next()!;
    r.advance(c);
    ctx.run(c, r, mem);
    assert.deepEqual(Array.from(calls[1][1][2] as Uint8Array), [5, 6, 7]);
    assert.equal(Atomics.load(r.i32, (1024 >> 2) + REPLY), Atomics.load(r.i32, (1024 >> 2) + HEAD));
    const out = runOne(ctx, 'glBufferSubData', [0x8892, 0], { byPointer: 2 ** 31, size: 16 });
    assert.ok(out.answered);
    assert.equal(calls.length, 2);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
    // Inline data said to be longer than the command.
    const { buffer: b2, mem: m2, w: w2, r: r2 } = ring();
    w2.put(OPS.glBufferSubData, [0x8892, 0, DATA_INLINE, 400], new Uint8Array(4));
    const c2 = r2.next()!;
    r2.advance(c2);
    ctx.run(c2, r2, m2);
    assert.ok(b2);
    assert.equal(calls.length, 2);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
  });

  it('glGet writes values into the process\'s memory, as asked, with what WebGL lacks made up; bindings are names', () => {
    const { gl } = fakeGl({ 0x0ba2: Int32Array.of(0, 0, 640, 480), 0x8894: null });
    const ctx = new GlesContext(gl);
    runOne(ctx, 'glBindBuffer', [0x8892, 12]);
    const { gl: gl2 } = fakeGl();
    assert.ok(gl2);
    const viewport = runOne(ctx, 'glGet', [0x0ba2, GET_INTEGER, 4096]);
    assert.equal(viewport.result[0], 4);
    assert.deepEqual(Array.from(new Int32Array(viewport.buffer, 4096, 4)), [0, 0, 640, 480]);
    const formats = runOne(ctx, 'glGet', [0x8df9, GET_INTEGER, 4096]);
    assert.deepEqual([formats.result[0], new Int32Array(formats.buffer, 4096, 1)[0]], [1, 0]);
    // WebGL says null for what it does not know: GL_INVALID_ENUM.
    runOne(ctx, 'glGet', [0x1234, GET_INTEGER, 4096]);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_ENUM);
    // Into no memory: an error, not an exception.
    runOne(ctx, 'glGet', [0x0ba2, GET_INTEGER, 2 ** 30]);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
  });

  it('a WebGL call that throws (a wrong argument) is GL_INVALID_VALUE, and a command that answers still does', () => {
    const { gl } = fakeGl();
    (gl as unknown as Record<string, unknown>).checkFramebufferStatus = () => {
      throw new TypeError('bad');
    };
    const ctx = new GlesContext(gl);
    const r = runOne(ctx, 'glCheckFramebufferStatus', [0x8d40]);
    assert.ok(r.answered);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
  });

  it('names its extensions as OpenGL ES does, and its version as OpenGL ES 3.0', () => {
    const { gl } = fakeGl({ 0x1f02: 'WebGL 2.0' });
    const ctx = new GlesContext(gl);
    assert.match(ctx.string(STRING_EXTENSIONS)!, /^GL_EXT_color_buffer_float .*GL_OES_vertex_array_object/);
    assert.match(ctx.string(STRING_VERSION)!, /^OpenGL ES 3\.0 \(WebGL 2\.0; h5box\)$/);
  });
});

/** Canvases of the test's: their size, and the context each gave (of `gl`). */
function fakeCanvas(gl: WebGL2RenderingContext, name: string) {
  const c = {
    name,
    width: 300,
    height: 150,
    contexts: [] as string[],
    getContext(kind: string) {
      c.contexts.push(kind);
      return kind === 'webgl2' ? gl : { kind, frames: 0, transferFromImageBitmap() {} };
    },
    transferToImageBitmap: () => ({}),
  };
  return c;
}

function session() {
  // The program's colour write mask: a swap writes all of the canvas, then puts it back.
  const { gl, calls } = fakeGl({ 0x0c23: [true, false, true, false] });
  const own: ReturnType<typeof fakeCanvas>[] = [];
  const captured: [number, number, number, Uint8Array | null][] = [];
  const logs: string[] = [];
  let now = 0;
  const host: SessionHost = {
    canvas: (w, h) => {
      const c = fakeCanvas(gl, `own${own.length}`);
      Object.assign(c, { width: w, height: h });
      own.push(c);
      return c as unknown as OffscreenCanvas;
    },
    captured: (id, w, h, rgba) => void captured.push([id, w, h, rgba]),
    ringError: (_base, m) => void logs.push(m),
    log: (m) => void logs.push(m),
    now: () => now,
  };
  const { buffer, mem, w, r } = ring();
  const s = new GpuSession(host, mem);
  const rg = s.addRing(r);
  return { s, w, rg, calls, own, captured, logs, buffer, advance: (ms: number) => (now += ms) };
}

describe('gpu: EGL in the worker', () => {
  it('a context is made on its window\'s page canvas, once the display has said which; frames are flushed', () => {
    const { s, w, rg, calls, own } = session();
    w.put(OPS.h5CreateContext, [1, 2, CONTEXT_ALPHA, 0]);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 64, 32]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    // No word from the display yet: the ring waits at h5MakeCurrent (the process waits for its answer).
    assert.equal(s.serve(rg), false);
    assert.equal(w.wait(1), null);
    const { gl, calls: pageCalls } = fakeGl();
    const page = fakeCanvas(gl, 'page');
    s.canvas(2, page as unknown as OffscreenCanvas);
    assert.deepEqual(s.ready(), [rg]);
    assert.equal(s.serve(rg), true);
    assert.equal(w.wait(1)![0], 0);
    assert.deepEqual(page.contexts, ['webgl2']);
    assert.deepEqual([page.width, page.height], [64, 32]);
    assert.equal(own.length, 0);
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    // The frame on the page's canvas is flushed (Firefox shows it only then); nothing went to a canvas of the worker's.
    assert.ok(pageCalls.some(([n]) => n === 'flush'));
    assert.ok(!calls.length);
  });

  it('the default framebuffer is the worker\'s: name 0 binds it, only a swap puts it on the canvas', () => {
    const { s, w, rg, calls } = session();
    w.put(OPS.h5CreateContext, [1, 2, CONTEXT_ALPHA | 2 | 4, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 64, 32]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    s.serve(rg);
    assert.equal(w.wait(1)![0], 0);
    const made = calls.filter(([n]) => n === 'renderbufferStorage').map(([, a]) => a.slice(1));
    // A colour and a depth-and-stencil buffer of the surface's size (RGBA8, DEPTH24_STENCIL8).
    assert.deepEqual(made, [[0x8058, 64, 32], [0x88f0, 64, 32]]);
    const fb = calls.find(([n]) => n === 'bindFramebuffer')?.[1][1];
    assert.ok(fb, 'its framebuffer bound');
    calls.length = 0;
    w.put(OPS.glBindFramebuffer, [0x8d40, 0]);
    w.put(OPS.glClear, [0x4000]);
    s.serve(rg);
    assert.deepEqual(calls.map(([n, x]) => [n, x[1] ?? x[0]]), [['bindFramebuffer', fb], ['clear', 0x4000]]);
    assert.ok(!calls.some(([n]) => n === 'blitFramebuffer'), 'nothing on the canvas before the swap');
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    const blit = calls.find(([n]) => n === 'blitFramebuffer')!;
    assert.deepEqual(blit[1].slice(0, 8), [0, 0, 64, 32, 0, 0, 64, 32]);
    // Chromium keeps a blit into a shown canvas only after a clear of it (docs/gui.md): all channels, then the mask back.
    const from = calls.findIndex(([n]) => n === 'colorMask');
    assert.deepEqual(calls.slice(from, from + 7).map(([n, x]) => [n, n === 'bindFramebuffer' ? x[1] : x]), [
      ['colorMask', [true, true, true, true]],
      ['bindFramebuffer', fb],
      ['bindFramebuffer', null],
      ['clear', [0x4000]],
      ['blitFramebuffer', blit[1]],
      ['bindFramebuffer', null],
      ['bindFramebuffer', null],
    ]);
    assert.deepEqual(calls.findLast(([n]) => n === 'colorMask')?.[1], [true, false, true, false]);
  });

  it('without a page (the display said none, or nothing in time) a window\'s context draws into a canvas of the worker\'s', () => {
    const { s, w, rg, own, logs, advance } = session();
    w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 50, 40]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    assert.equal(s.serve(rg), true);
    assert.equal(w.wait(1)![0], 0);
    assert.deepEqual([own.length, own[0].width, own[0].height], [1, 50, 40]);
    // Another window the display never says anything of: after CANVAS_WAIT_MS, its own too.
    w.put(OPS.h5CreateContext, [3, 2, 0, 0]);
    w.put(OPS.h5CreateSurface, [4, SURFACE_WINDOW, 10, 10]);
    w.put(OPS.h5MakeCurrent, [3, 4, 4]);
    assert.equal(s.serve(rg), false);
    assert.deepEqual(s.ready(), []);
    advance(CANVAS_WAIT_MS);
    assert.deepEqual(s.ready(), [rg]);
    assert.equal(s.serve(rg), true);
    assert.equal(own.length, 2);
    assert.match(logs.join(), /said nothing/);
  });

  it('pbuffers and surfaceless contexts have canvases of their own; EGL\'s errors are answered', () => {
    const { s, w, rg, own } = session();
    w.put(OPS.h5CreateContext, [1, 3, 0, 0]);
    w.put(OPS.h5CreateSurface, [2, SURFACE_PBUFFER, 16, 8]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    s.serve(rg);
    assert.equal(w.wait(1)![0], 0);
    assert.deepEqual([own[0].width, own[0].height], [16, 8]);
    w.put(OPS.h5MakeCurrent, [9, 0, 0]);
    s.serve(rg);
    assert.equal(w.wait(1)![0], EGL_BAD_CONTEXT);
    w.put(OPS.h5MakeCurrent, [1, 9, 9]);
    s.serve(rg);
    assert.equal(w.wait(1)![0], EGL_BAD_SURFACE);
    w.put(OPS.h5CreateContext, [5, 2, 0, 0]);
    w.put(OPS.h5MakeCurrent, [5, 0, 0]);
    s.serve(rg);
    assert.equal(w.wait(1)![0], 0);
    assert.deepEqual([own[1].width, own[1].height], [1, 1]);
  });

  it('a context current on one ring is EGL_BAD_ACCESS on another; GL without a context does nothing', () => {
    const t = session();
    const { buffer } = t;
    const other = new RingWriter(buffer, 8192, RING);
    const rg2 = t.s.addRing(new RingReader(buffer, 8192));
    t.w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    t.w.put(OPS.h5MakeCurrent, [1, 0, 0]);
    t.s.serve(t.rg);
    assert.equal(t.w.wait(1)![0], 0);
    other.put(OPS.h5MakeCurrent, [1, 0, 0]);
    t.s.serve(rg2);
    assert.equal(other.wait(1)![0], EGL_BAD_ACCESS);
    other.put(OPS.glClear, [0x4000]);
    other.put(OPS.glGetError);
    t.s.serve(rg2);
    assert.equal(other.wait(1)![0], 0);
    assert.ok(!t.calls.some(([n]) => n === 'clear'));
  });

  it('a capture is the next frame swapped, read back top to bottom; a gone surface gives none', () => {
    const { s, w, rg, captured } = session();
    w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 2, 2]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    s.serve(rg);
    s.capture(7, 2);
    s.capture(8, 99);
    assert.deepEqual(captured, [[8, 0, 0, null]]);
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.deepEqual(captured.slice(1).map(([id, wd, h, px]) => [id, wd, h, px?.length]), [[7, 2, 2, 16]]);
  });

  it('a command of no op is the process\'s own doing: its ring is given up and its waits end', () => {
    const { s, w, rg, logs } = session();
    w.put(60000, [1]);
    w.put(OPS.glGetError);
    assert.equal(s.serve(rg), true);
    assert.equal(s.rings.size, 0);
    assert.equal(w.lost, true);
    assert.match(logs.join(), /no command of op 60000/);
  });

  it('a frame swapped ends what is served: the browser shows it before the next is drawn (swap interval 0 too)', () => {
    const { s, w, rg } = session();
    w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 64, 32]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    w.put(OPS.glClear, [0x4000]);
    w.put(OPS.h5Swap, [2]);
    w.put(OPS.glClear, [0x4000]);
    w.put(OPS.h5Swap, [2]);
    assert.equal(s.serve(rg), true);
    assert.equal(s.swaps, 1);
    assert.ok(rg.reader.pending() > 0, 'the second frame is still in the ring');
    assert.equal(s.serve(rg), true);
    assert.equal(s.swaps, 2);
    assert.equal(rg.reader.pending(), 0);
  });

  it('a ring the process made after its memory grew is read on the memory as it is now', () => {
    const memory = new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true });
    const mem = new WasmMemory(memory);
    const before = memory.buffer;
    memory.grow(1);
    const base = 65536 + 1024;
    new RingWriter(memory.buffer, base, RING).put(OPS.h5Sync, [], undefined, [], false);
    // The buffer taken before it grew does not reach it.
    assert.throws(() => new RingReader(before, base), RingError);
    const r = new RingReader(mem.buffer(), base);
    assert.equal(r.next()?.op, OPS.h5Sync);
    assert.deepEqual(Array.from(mem.bytes(base + 64, 4)!), [OPS.h5Sync, 0, 1, 0]);
    assert.equal(mem.bytes(4 * 65536, 1), null);
  });
});

/**
 * The kernel's sessions with GPU workers of the test's (one MessagePort each, answering as `answer` says), for
 * processes of the test's: a pid, a shared memory, its Mm.
 */
function kernelGpu(answer: 'ready' | 'unsupported' | 'silent' = 'ready') {
  const workers: { port: MessagePort; heard: ToGpu[] }[] = [];
  const logs: string[] = [];
  const k = { platform: { nativeWaitAsync: () => true, log: (_l: string, m: string) => logs.push(m) } } as unknown as Kernel;
  const gpu = new Gpu(k, (port) => {
    const w = { port, heard: [] as ToGpu[] };
    workers.push(w);
    port.onmessage = (ev: MessageEvent<ToGpu>) => {
      w.heard.push(ev.data);
      if (ev.data.type === 'start' && answer !== 'silent') port.postMessage(answer === 'ready' ? { type: 'ready', renderer: 'test' } : { type: 'unsupported', reason: 'this browser has no WebGL 2 in a worker' });
      if (ev.data.type === 'close') port.postMessage({ type: 'closed' });
    };
  });
  const proc = (pid: number) => {
    const memory = new WebAssembly.Memory({ initial: 4, maximum: 16, shared: true });
    return { pid, memory, mm: new Mm(memory, 0, 16 * 65536) } as unknown as Process & { mm: Mm; memory: WebAssembly.Memory };
  };
  const close = () => workers.forEach((w) => w.port.close());
  return { gpu, workers, logs, proc, close };
}

/** Puts a ring's header at `base` of `memory`, as the C library does before it gives it. */
const header = (memory: WebAssembly.Memory, base: number, size = RING) => new RingWriter(memory.buffer, base, size);

const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe('gpu: the kernel\'s sessions (/dev/gpu)', () => {
  it('starts one worker for a process, with its memory, which stays held until the worker lets go of it', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(20);
      const s = await t.gpu.connect(p);
      assert.equal(await t.gpu.connect(p), s, 'the same session again');
      assert.equal(t.workers.length, 1);
      assert.equal(t.workers[0].heard[0].type, 'start');
      // The process's own memory, shared: what it writes, the worker reads.
      new Int32Array(p.memory.buffer)[100] = 4242;
      assert.equal(new Int32Array((t.workers[0].heard[0] as Extract<ToGpu, { type: 'start' }>).memory.buffer)[100], 4242);
      assert.equal(t.gpu.of(20), s);
      assert.ok(p.mm.held, 'held while the worker has it');
      // A child that inherited the descriptor (fork) is another process: a worker of its own.
      const child = t.proc(21);
      assert.notEqual(await t.gpu.connect(child), s);
      assert.equal(t.workers.length, 2);
      // exec or exit: closed, the worker says it is done, the memory goes back.
      t.gpu.release(p);
      assert.equal(t.gpu.of(20), null);
      await settle();
      assert.equal(t.workers[0].heard.at(-1)!.type, 'close');
      await settle();
      assert.equal(p.mm.held, false);
    } finally {
      t.close();
    }
  });

  it('has at most 8 workers at once (each holds WebGL contexts, of which a page keeps few): EBUSY past them, room again once one ends', async () => {
    const t = kernelGpu();
    try {
      const procs = Array.from({ length: 9 }, (_, i) => t.proc(50 + i));
      for (const p of procs.slice(0, 8)) await t.gpu.connect(p);
      await assert.rejects(t.gpu.connect(procs[8]), (e: KError) => e.errno === E.BUSY);
      assert.equal(t.workers.length, 8, 'no ninth worker');
      t.gpu.release(procs[0]);
      await t.gpu.connect(procs[8]);
      assert.equal(t.workers.length, 9);
    } finally {
      t.close();
    }
  });

  it('a page without WebGL in a worker: ENODEV, and later processes get it at once; the memory is not held', async () => {
    const t = kernelGpu('unsupported');
    try {
      const p = t.proc(30);
      await assert.rejects(t.gpu.connect(p), (e: KError) => e.errno === E.NODEV && /no WebGL 2/.test(e.message));
      await settle();
      assert.equal(p.mm.held, false);
      await assert.rejects(t.gpu.connect(t.proc(31)), (e: KError) => e.errno === E.NODEV);
      assert.equal(t.workers.length, 1, 'no second worker');
    } finally {
      t.close();
    }
  });

  it('takes a ring that lies in the memory, once; refuses one that is not there or not a ring', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(40);
      const s = await t.gpu.connect(p);
      header(p.memory, 4096);
      s.ring(4096);
      s.ring(4096);
      await settle();
      assert.deepEqual(t.workers[0].heard.filter((m) => m.type === 'ring'), [{ type: 'ring', base: 4096 }]);
      const fails = (base: number, errno: number) => assert.throws(() => s.ring(base), (e: KError) => e.errno === errno);
      fails(4100, E.FAULT);
      fails(8192, E.INVAL);
      fails(4 * 65536 - 64, E.INVAL);
      fails(4 * 65536, E.FAULT);
      header(p.memory, 3 * 65536, 65536);
      fails(3 * 65536, E.FAULT);
    } finally {
      t.close();
    }
  });

  it('ends a session at exec or exit: its threads\' waits on their rings end', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(50);
      const s = await t.gpu.connect(p);
      const w = header(p.memory, 8192);
      s.ring(8192);
      w.put(OPS.glGetError);
      t.gpu.release(p);
      assert.equal(w.lost, true);
      assert.equal(w.wait(), null);
    } finally {
      t.close();
    }
  });

  it('a worker that never answers: ENODEV after the wait, and the memory stays held (it may still have it)', async (ctx) => {
    ctx.mock.timers.enable({ apis: ['setTimeout'] });
    const t = kernelGpu('silent');
    try {
      const p = t.proc(60);
      const started = t.gpu.connect(p);
      await Promise.resolve();
      ctx.mock.timers.tick(10_000);
      await assert.rejects(started, (e: KError) => e.errno === E.NODEV && /did not start/.test(e.message));
      assert.ok(p.mm.held);
    } finally {
      t.close();
    }
  });
});
