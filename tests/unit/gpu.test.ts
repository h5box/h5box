// The GPU worker's parts that need no WebGL (src/gpu, docs/gui.md OpenGL ES → WebGL 2 桥与命令环): the command ring (encoding, batches, the
// wrap and a full ring, the bell, answers, a ring given up), the C library's generated half of the command list,
// the GLES commands on a WebGL of the test's (GL's errors, names, locations, data inline and by pointer, pointers
// outside the memory), EGL's state in the worker (contexts, surfaces, the canvas a window waits for, frames), and
// the kernel's /dev/gpu sessions (which process a worker serves, the rings it is given, exec and exit).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { DISPATCH, generate, generateDispatch, OUT as COMMANDS_H } from '../../tools/gen-gles.mjs';
import { CONTEXT_ALPHA, CONTEXT_ANTIALIAS, DATA_INLINE, DATA_NONE, DATA_OFFSET, DATA_POINTER, GET_INTEGER, GLES, CONTROL, OPS, SNAPSHOT, STRING_EXTENSIONS, STRING_VERSION, SURFACE_PBUFFER, SURFACE_WINDOW } from '../../src/gpu/commands.ts';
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
    // What the GPU worker counts: commands and bytes read (headers included).
    assert.deepEqual([r.commands, r.read], [3, (5 + 3 + 6) * 4]);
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

  it('gives a long batch\'s room back to the writer as it is read (every eighth of the ring), not only at its end', () => {
    const { w, r } = ring();
    while (w.put(OPS.glUniform4f, [1, 0, 0, 0, 0], undefined, [], false));
    const tail = () => Atomics.load(w.i32, (1024 >> 2) + TAIL) >>> 0;
    let read = 0;
    for (let c = r.next(); c && read * 24 < RING / 8; c = r.next()) {
      r.advance(c);
      read++;
    }
    // The room of the commands read before the last next() (the one it gave is not done with yet).
    assert.equal(tail(), read * 24);
    assert.ok(w.put(OPS.glFlush, [], undefined, [], false), 'the writer has room while the batch is read');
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
  it('tools/toolchain/gles/commands.h and src/gpu/dispatch.ts are what tools/gen-gles.mjs writes', () => {
    assert.equal(fs.readFileSync(COMMANDS_H, 'utf8'), generate(), 'run: node tools/gen-gles.mjs');
    assert.equal(fs.readFileSync(DISPATCH, 'utf8'), generateDispatch(), 'run: node tools/gen-gles.mjs');
  });

  it('gives each op once, the worker\'s below GL\'s', () => {
    const all = [...CONTROL, ...GLES];
    assert.equal(new Set(all.map((c) => c.op)).size, all.length);
    assert.equal(new Set(all.map((c) => c.name)).size, all.length);
    assert.ok(Math.max(...CONTROL.map((c) => c.op)) < Math.min(...GLES.map((c) => c.op)));
    for (const c of all) assert.match(c.args, /^[iufzBTPSFRVMQXYL]*$/, c.name);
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
  assert.equal(ctx.serve(r, mem), null, 'the context carries out the GL command and stops at the end');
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
    ctx.serve(r, mem);
    assert.deepEqual(Array.from(calls[1][1][2] as Uint8Array), [5, 6, 7]);
    assert.equal(Atomics.load(r.i32, (1024 >> 2) + REPLY), Atomics.load(r.i32, (1024 >> 2) + HEAD));
    const out = runOne(ctx, 'glBufferSubData', [0x8892, 0], { byPointer: 2 ** 31, size: 16 });
    assert.ok(out.answered);
    assert.equal(calls.length, 2);
    assert.equal(runOne(ctx, 'glGetError').result[0], GL_INVALID_VALUE);
    // Inline data said to be longer than the command.
    const { buffer: b2, mem: m2, w: w2, r: r2 } = ring();
    w2.put(OPS.glBufferSubData, [0x8892, 0, DATA_INLINE, 400], new Uint8Array(4));
    ctx.serve(r2, m2);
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

  it('turns on WebGL\'s ETC formats where the browser has them: ETC2 and EAC (OpenGL ES 3.0\'s own, no name), ETC1 by its OES name', () => {
    const { gl } = fakeGl();
    const on: string[] = [];
    Object.assign(gl, { getSupportedExtensions: () => ['WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1'], getExtension: (n: string) => (on.push(n), {}) });
    const ctx = new GlesContext(gl);
    assert.deepEqual(on.sort(), ['WEBGL_compressed_texture_etc', 'WEBGL_compressed_texture_etc1']);
    assert.match(ctx.string(STRING_EXTENSIONS)!, /^GL_OES_compressed_ETC1_RGB8_texture GL_OES_element_index_uint /);
  });

  it('names its extensions as OpenGL ES does, and its version as OpenGL ES 3.0', () => {
    const { gl } = fakeGl({ 0x1f02: 'WebGL 2.0' });
    const ctx = new GlesContext(gl);
    assert.match(ctx.string(STRING_EXTENSIONS)!, /^GL_EXT_color_buffer_float .*GL_OES_vertex_array_object/);
    assert.match(ctx.string(STRING_VERSION)!, /^OpenGL ES 3\.0 \(WebGL 2\.0; h5box\)$/);
  });
});

/**
 * One ring for a context of the test's: commands put in by name (data inline, by pointer at `PTR` or at an offset
 * in a bound pixel buffer), served, and their answers.
 */
function stream(ctx: GlesContext) {
  const { buffer, mem, w, r } = ring(1024, 1 << 16);
  const u8 = new Uint8Array(buffer);
  return {
    buffer,
    u8,
    put(name: string, args: number[] = [], opts: { floats?: number[]; data?: Uint8Array; byPointer?: Uint8Array; offset?: number; length?: number; none?: boolean } = {}) {
      const op = OPS[name];
      assert.ok(op, `no command ${name}`);
      let extra: number[] = [];
      if (opts.none) extra = [DATA_NONE];
      else if (opts.data) extra = [DATA_INLINE, opts.data.byteLength];
      else if (opts.byPointer) {
        u8.set(opts.byPointer, PTR);
        extra = [DATA_POINTER, PTR, opts.byPointer.byteLength];
      } else if (opts.offset !== undefined) extra = [3, opts.offset, opts.length ?? 0];
      w.put(op, [...args, ...extra], opts.data, opts.floats ?? []);
    },
    /** Serves what was put in: true if it all was carried out, false if the context stopped at a command that waits for the browser. */
    serve(): boolean {
      ctx.serve(r, mem);
      return r.pending() === 0;
    },
    answered: () => Atomics.load(r.i32, (1024 >> 2) + REPLY) === Atomics.load(r.i32, (1024 >> 2) + HEAD),
    result: () => Array.from(new Int32Array(buffer, 1024 + RESULT * 4, 8)),
    words: (at: number, n: number) => Array.from(new Int32Array(buffer, at, n)),
    error() {
      this.put('glGetError');
      assert.ok(this.serve());
      return this.result()[0];
    },
  };
}
/** Where stream() puts data that goes by pointer, and where tests let the worker write. */
const PTR = 200000;
const OUT = 300000;

describe('gpu: OpenGL ES 3.0 on WebGL 2', () => {
  const names = (calls: [string, unknown[]][]) => calls.map(([n]) => n);

  it('samplers: made at first use, bound, set and asked; glIsSampler; deleted', () => {
    const { gl, calls } = fakeGl();
    let made = 0;
    Object.assign(gl, { createSampler: () => ({ sampler: ++made }), getSamplerParameter: () => 0x2601, isSampler: () => true });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glBindSampler', [1, 5]);
    s.put('glSamplerParameteri', [5, 0x2801, 0x2601]);
    s.put('glSamplerParameterf', [5, 0x813a, 0.5], { floats: [2] });
    assert.ok(s.serve());
    assert.deepEqual(names(calls), ['bindSampler', 'samplerParameteri', 'samplerParameterf']);
    assert.deepEqual([made, calls[0][1][1], calls[1][1][0]], [1, { sampler: 1 }, { sampler: 1 }], 'one sampler, made at first use');
    s.put('glGetSamplerParameter', [5, 0x2801, GET_INTEGER, OUT]);
    assert.ok(s.serve() && s.answered());
    assert.deepEqual([s.result()[0], s.words(OUT, 1)[0]], [1, 0x2601]);
    s.put('glIs', [8, 5]);
    s.serve();
    assert.equal(s.result()[0], 1);
    s.put('glDeleteSamplers', [], { data: new Uint8Array(Uint32Array.of(5).buffer) });
    s.put('glIs', [8, 5]);
    s.serve();
    assert.equal(s.result()[0], 0);
    assert.ok(names(calls).includes('deleteSampler'));
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it('queries: begun and ended; GL_QUERY_RESULT waits (the worker lets the browser have turns) until WebGL has it', () => {
    const { gl, calls } = fakeGl();
    let available = false;
    Object.assign(gl, {
      createQuery: () => ({ query: 1 }),
      getQueryParameter: (_q: unknown, pname: number) => (pname === 0x8867 ? available : 42),
    });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glBeginQuery', [0x8c2f, 6]);
    s.put('glEndQuery', [0x8c2f]);
    s.put('glGetQueryObjectuiv', [6, 0x8867, OUT]);
    assert.ok(s.serve());
    assert.deepEqual(calls, [['beginQuery', [0x8c2f, { query: 1 }]], ['endQuery', [0x8c2f]]]);
    assert.equal(s.words(OUT, 1)[0], 0, 'not available yet');
    s.put('glGetQueryObjectuiv', [6, 0x8866, OUT]);
    assert.equal(s.serve(), false, 'GL_QUERY_RESULT waits');
    assert.equal(ctx.waiting, true);
    assert.equal(s.answered(), false);
    assert.equal(s.serve(), false, 'and waits again');
    available = true;
    assert.ok(s.serve());
    assert.ok(s.answered());
    assert.equal(s.words(OUT, 1)[0], 42);
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it('syncs: names of the library\'s; glClientWaitSync waits (letting the browser have turns) until signalled or its time is up', () => {
    const { gl, calls } = fakeGl();
    let signalled = false;
    Object.assign(gl, {
      fenceSync: () => ({ kind: 'sync' }),
      clientWaitSync: () => (signalled ? 0x911a : 0x911b),
      getSyncParameter: (_s: unknown, p: number) => (p === 0x9114 ? (signalled ? 0x9119 : 0x9118) : 0x9117),
      isSync: () => true,
    });
    let now = 0;
    const ctx = new GlesContext(gl, () => {}, () => now);
    const s = stream(ctx);
    s.put('glFenceSync', [7, 0x9117, 0]);
    // A timeout of 0: answered at once.
    s.put('glClientWaitSync', [7, 0, 0, 0]);
    assert.ok(s.serve());
    assert.equal(s.result()[0], 0x911b, 'GL_TIMEOUT_EXPIRED');
    // 1 s (1e9 ns): waits, flushes once asked to.
    s.put('glClientWaitSync', [7, 1, 1e9 % 2 ** 32, Math.floor(1e9 / 2 ** 32)]);
    assert.equal(s.serve(), false);
    assert.ok(names(calls).includes('flush'));
    now += 10;
    assert.equal(s.serve(), false);
    signalled = true;
    assert.ok(s.serve());
    assert.equal(s.result()[0], 0x911c, 'GL_CONDITION_SATISFIED');
    s.put('glClientWaitSync', [7, 0, 1e6, 0]);
    s.serve();
    assert.equal(s.result()[0], 0x911a, 'GL_ALREADY_SIGNALED');
    // Its time up: GL_TIMEOUT_EXPIRED.
    signalled = false;
    s.put('glClientWaitSync', [7, 0, 2e6, 0]);
    assert.equal(s.serve(), false);
    now += 3;
    assert.ok(s.serve());
    assert.equal(s.result()[0], 0x911b);
    s.put('glGetSynciv', [7, 0x9114, 1, OUT, OUT + 4]);
    s.serve();
    assert.deepEqual(s.words(OUT, 2), [1, 0x9118]);
    s.put('glWaitSync', [7, 0]);
    s.put('glIs', [11, 7]);
    s.serve();
    assert.equal(s.result()[0], 1);
    s.put('glDeleteSync', [7]);
    s.put('glIs', [11, 7]);
    s.serve();
    assert.equal(s.result()[0], 0);
    assert.deepEqual(calls.find(([n]) => n === 'waitSync')?.[1].slice(1), [0, -1]);
    assert.ok(names(calls).includes('deleteSync'));
    // A sync of no fence: GL_INVALID_VALUE, answered.
    s.put('glClientWaitSync', [99, 0, 0, 0]);
    s.serve();
    assert.equal(s.result()[0], 0x911d, 'GL_WAIT_FAILED');
    assert.equal(s.error(), GL_INVALID_VALUE);
  });

  it('a buffer\'s bytes into the process\'s memory (glMapBufferRange); a range beyond the buffer is GL_INVALID_VALUE', () => {
    const { gl } = fakeGl({});
    const calls: string[] = [];
    Object.assign(gl, {
      getBufferParameter: () => 64,
      getBufferSubData: (_t: number, offset: number, view: Uint8Array) => (calls.push('getBufferSubData'), view.fill(offset)),
    });
    const names = (x: string[]) => x;
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('h5GetBufferSubData', [0x8892, 8, OUT, 16]);
    s.serve();
    assert.equal(s.result()[0], 1);
    assert.deepEqual([...s.u8.subarray(OUT, OUT + 17)], [...new Array(16).fill(8), 0]);
    s.put('h5GetBufferSubData', [0x8892, 60, OUT, 16]);
    s.serve();
    assert.equal(s.result()[0], 0);
    assert.equal(names(calls).filter((n) => n === 'getBufferSubData').length, 1);
    assert.equal(s.error(), GL_INVALID_VALUE);
  });

  it('3D and array textures, and pixels at an offset in a bound pixel buffer', () => {
    const { gl, calls } = fakeGl();
    Object.assign(gl, { readPixels: (...a: unknown[]) => calls.push(['readPixels', a]) });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    const px = Uint8Array.from({ length: 16 }, (_, i) => i);
    s.put('glTexImage3D', [0x8c1a, 0, 0x8058, 2, 2, 1, 0, 0x1908, 0x1401], { data: px });
    s.put('glTexImage3D', [0x8c1a, 0, 0x8058, 2, 2, 1, 0, 0x1908, 0x1401], { offset: 64 });
    s.put('glTexSubImage3D', [0x8c1a, 0, 0, 0, 0, 2, 2, 1, 0x1908, 0x1401], { byPointer: px });
    s.put('glCopyTexSubImage3D', [0x8c1a, 0, 1, 2, 3, 4, 5, 6, 7]);
    s.put('glCompressedTexImage3D', [0x8c1a, 0, 0x83f0, 4, 4, 1, 0], { data: px });
    s.put('glCompressedTexSubImage3D', [0x8c1a, 0, 0, 0, 0, 4, 4, 1, 0x83f0], { offset: 32, length: 16 });
    s.put('glTexStorage3D', [0x806f, 1, 0x8058, 4, 4, 4]);
    s.put('glTexImage2D', [0x0de1, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401], { offset: 128 });
    s.put('glTexSubImage2D', [0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401], { offset: 0 });
    s.put('h5ReadPixelsToBuffer', [0, 0, 2, 2, 0x1908, 0x1401, 256]);
    s.put('glFramebufferTextureLayer', [0x8d40, 0x8ce0, 3, 0, 1]);
    assert.ok(s.serve());
    const got = calls.map(([n, a]) => [n, a.map((x) => (ArrayBuffer.isView(x) ? `view of ${x.byteLength}` : typeof x === 'object' && x ? 'object' : x))]);
    assert.deepEqual(got, [
      ['texImage3D', [0x8c1a, 0, 0x8058, 2, 2, 1, 0, 0x1908, 0x1401, 'view of 16']],
      ['texImage3D', [0x8c1a, 0, 0x8058, 2, 2, 1, 0, 0x1908, 0x1401, 64]],
      ['texSubImage3D', [0x8c1a, 0, 0, 0, 0, 2, 2, 1, 0x1908, 0x1401, 'view of 16']],
      ['copyTexSubImage3D', [0x8c1a, 0, 1, 2, 3, 4, 5, 6, 7]],
      ['compressedTexImage3D', [0x8c1a, 0, 0x83f0, 4, 4, 1, 0, 'view of 16']],
      ['compressedTexSubImage3D', [0x8c1a, 0, 0, 0, 0, 4, 4, 1, 0x83f0, 16, 32]],
      ['texStorage3D', [0x806f, 1, 0x8058, 4, 4, 4]],
      ['texImage2D', [0x0de1, 0, 0x1908, 2, 2, 0, 0x1908, 0x1401, 128]],
      ['texSubImage2D', [0x0de1, 0, 0, 0, 2, 2, 0x1908, 0x1401, 0]],
      ['readPixels', [0, 0, 2, 2, 0x1908, 0x1401, 256]],
      ['framebufferTextureLayer', [0x8d40, 0x8ce0, 'object', 0, 1]],
    ]);
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it('transform feedback: made at first use, bound, its varyings by name; begun, paused, resumed, ended; deleted', () => {
    const { gl, calls } = fakeGl();
    Object.assign(gl, { createTransformFeedback: () => ({ feedback: 1 }), getTransformFeedbackVarying: () => ({ name: 'v_out', size: 1, type: 0x8b52 }), isTransformFeedback: () => true });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glCreateProgram', [4]);
    s.put('glTransformFeedbackVaryings', [4, 0x8c8d], { data: new TextEncoder().encode('v_out\0v_two\0') });
    s.put('glBindTransformFeedback', [0x8e22, 9]);
    s.put('glBeginTransformFeedback', [0]);
    s.put('glPauseTransformFeedback');
    s.put('glResumeTransformFeedback');
    s.put('glEndTransformFeedback');
    s.put('glGetTransformFeedbackVarying', [4, 0, 16, OUT, OUT + 4, OUT + 8, OUT + 12]);
    assert.ok(s.serve());
    assert.deepEqual(names(calls), ['transformFeedbackVaryings', 'bindTransformFeedback', 'beginTransformFeedback', 'pauseTransformFeedback', 'resumeTransformFeedback', 'endTransformFeedback']);
    assert.deepEqual(calls[0][1].slice(1), [['v_out', 'v_two'], 0x8c8d]);
    assert.deepEqual(s.words(OUT, 3), [5, 1, 0x8b52]);
    assert.equal(new TextDecoder().decode(s.u8.subarray(OUT + 12, OUT + 17)), 'v_out');
    s.put('glIs', [10, 9]);
    s.serve();
    assert.equal(s.result()[0], 1);
    s.put('glDeleteTransformFeedbacks', [], { data: new Uint8Array(Uint32Array.of(9).buffer) });
    s.serve();
    assert.ok(names(calls).includes('deleteTransformFeedback'));
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it('a program\'s uniform blocks, uniforms by index, outputs, non-square matrices; program binaries are not there', () => {
    const { gl, calls } = fakeGl();
    Object.assign(gl, {
      getUniformIndices: () => [3, 0xffffffff],
      getActiveUniforms: () => [1, 4],
      getActiveUniformBlockParameter: (_p: unknown, _i: number, pname: number) => (pname === 0x8a43 ? Uint32Array.of(2, 5) : 16),
      getActiveUniformBlockName: () => 'Block',
      getFragDataLocation: () => 1,
      getUniformLocation: () => ({ uniform: 'm' }),
      getProgramParameter: () => 7,
    });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glCreateProgram', [4]);
    s.put('glUseProgram', [4]);
    s.put('glGetUniformLocation', [4], { data: new TextEncoder().encode('m\0') });
    assert.ok(s.serve());
    s.put('glGetUniformIndices', [4, OUT], { data: new TextEncoder().encode('a\0b\0') });
    s.serve();
    assert.deepEqual(s.words(OUT, 2), [3, -1]);
    s.put('glGetActiveUniformsiv', [4, 0x8a3b, OUT], { data: new Uint8Array(Uint32Array.of(0, 1).buffer) });
    s.serve();
    assert.deepEqual(s.words(OUT, 2), [1, 4]);
    s.put('glGetActiveUniformBlockiv', [4, 0, 0x8a43, OUT]);
    s.serve();
    assert.deepEqual(s.words(OUT, 2), [2, 5]);
    // The name's length (with its NUL), which WebGL does not answer.
    s.put('glGetActiveUniformBlockiv', [4, 0, 0x8a41, OUT]);
    s.serve();
    assert.deepEqual(s.words(OUT, 1), [6]);
    s.put('glGetActiveUniformBlockName', [4, 0, 16, OUT, OUT + 4]);
    s.serve();
    assert.equal(s.words(OUT, 1)[0], 5);
    s.put('glGetFragDataLocation', [4], { data: new TextEncoder().encode('o\0') });
    s.serve();
    assert.equal(s.result()[0], 1);
    for (let kind = 15; kind <= 20; kind++) s.put('glUniformv', [kind, 1, 1, 0], { data: new Uint8Array(48) });
    s.serve();
    assert.deepEqual(names(calls).filter((n) => n.startsWith('uniformMatrix')), ['uniformMatrix2x3fv', 'uniformMatrix3x2fv', 'uniformMatrix2x4fv', 'uniformMatrix4x2fv', 'uniformMatrix3x4fv', 'uniformMatrix4x3fv']);
    // The retrievable hint is kept; there are no binaries to retrieve.
    s.put('glProgramParameteri', [4, 0x8257, 1]);
    s.put('glGetProgramiv', [4, 0x8257, OUT]);
    s.serve();
    assert.equal(s.words(OUT, 1)[0], 1);
    s.put('glGetProgramiv', [4, 0x8741, OUT]);
    s.serve();
    assert.equal(s.words(OUT, 1)[0], 0);
    assert.equal(s.error(), GL_NO_ERROR);
    s.put('glProgramParameteri', [4, 0x8257, 2]);
    assert.equal(s.error(), GL_INVALID_VALUE);
  });

  it('a binding of nothing is 0, not an error (WebGL says null for it, as for a pname it has not)', () => {
    const { gl } = fakeGl({ 0x8894: null, 0x8919: null });
    Object.assign(gl, { getIndexedParameter: () => null });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.u8.fill(0xff, OUT, OUT + 16);
    s.put('glGet', [0x8894, GET_INTEGER, OUT]); // GL_ARRAY_BUFFER_BINDING
    s.put('glGet', [0x8919, GET_INTEGER, OUT + 4]); // GL_SAMPLER_BINDING
    s.put('glGetIndexed', [0x8a28, 0, GET_INTEGER, OUT + 8]); // GL_UNIFORM_BUFFER_BINDING of binding point 0
    assert.ok(s.serve());
    assert.deepEqual(s.words(OUT, 4), [0, 0, 0, -1]);
    assert.equal(s.error(), GL_NO_ERROR);
    // A pname WebGL has not: GL_INVALID_ENUM, as before.
    s.put('glGet', [0x1234, GET_INTEGER, OUT]);
    s.serve();
    assert.equal(s.error(), GL_INVALID_ENUM);
  });

  it('h5Snapshot: SNAPSHOT\'s values, each word as glGet with GET_INTEGER writes it (what the library answers glGet with)', () => {
    // Values of every kind: numbers, arrays, booleans, objects (named as the process names them), and those WebGL lacks.
    const { gl, calls } = fakeGl();
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glBindTexture', [0x0de1, 9]);
    assert.ok(s.serve());
    const texture = calls.find(([n]) => n === 'bindTexture')![1][1];
    const values: Record<number, unknown> = { 0x8069: texture, 0x0ba2: Int32Array.of(1, 2, 640, 480), 0x0c10: Int32Array.of(0, 0, 8, 8), 0x0be2: true, 0x0c23: [true, false, true, true], 0x0d33: 4096, 0x0d3a: Int32Array.of(8192, 8192) };
    Object.assign(gl, { getParameter: (p: number) => values[p] ?? 7 });
    s.put('h5Snapshot', [OUT]);
    s.serve();
    const total = SNAPSHOT.reduce((n, [, count]) => n + count, 0);
    assert.equal(s.result()[0], total);
    const snapped = s.words(OUT, total);
    let at = 0;
    for (const [pname, count] of SNAPSHOT) {
      s.put('glGet', [pname, GET_INTEGER, OUT + 4096]);
      s.serve();
      assert.equal(s.result()[0], count, `glGet of 0x${pname.toString(16)}`);
      assert.deepEqual(snapped.slice(at, at + count), s.words(OUT + 4096, count), `0x${pname.toString(16)}`);
      at += count;
    }
    assert.deepEqual(snapped.slice(0, 3), [7, 7, 9], 'GL_ACTIVE_TEXTURE, GL_CURRENT_PROGRAM, GL_TEXTURE_BINDING_2D (the process\'s name)');
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it("a capability's glGet is WebGL's isEnabled (Chromium's getParameter of it asks its GPU process); h5Snapshot reads the limits once a context", () => {
    const { gl } = fakeGl();
    const asked: number[] = [];
    const fours = new Set([0x0ba2, 0x0c10, 0x0c23]);
    Object.assign(gl, {
      getParameter: (p: number) => (asked.push(p), fours.has(p) ? Int32Array.of(0, 0, 8, 8) : p === 0x0d3a ? Int32Array.of(8192, 8192) : 7),
      isEnabled: (p: number) => p === 0x0be2,
    });
    const s = stream(new GlesContext(gl));
    for (const [cap, on] of [[0x0be2, 1], [0x0c11, 0]]) {
      s.put('glGet', [cap, GET_INTEGER, OUT]);
      s.serve();
      assert.deepEqual([s.result()[0], s.words(OUT, 1)[0]], [1, on], `glGet of 0x${cap.toString(16)}`);
    }
    assert.deepEqual(asked, []);
    const total = SNAPSHOT.reduce((n, [, count]) => n + count, 0);
    const capabilities = [0x0be2, 0x0b44, 0x0b71, 0x0b90, 0x0c11, 0x0bd0, 0x8037, 0x8c89];
    const limits = SNAPSHOT.filter(([, , limit]) => limit).map(([pname]) => pname);
    const rounds: number[][] = [];
    for (let i = 0; i < 2; i++) {
      asked.length = 0;
      s.put('h5Snapshot', [OUT]);
      s.serve();
      assert.equal(s.result()[0], total);
      rounds.push([...asked]);
    }
    for (const r of rounds) assert.deepEqual(r.filter((p) => capabilities.includes(p)), [], 'no capability by getParameter');
    assert.ok(limits.some((p) => rounds[0].includes(p)), 'the limits read the first time');
    assert.deepEqual(rounds[1].filter((p) => limits.includes(p) || p === 0x86a3), [], 'and not again');
    assert.ok(rounds[1].includes(0x0c10), 'the state read again');
    assert.equal(s.error(), GL_NO_ERROR);
  });

  it('integer attributes, 64-bit and indexed queries, internal formats, part of a framebuffer invalidated', () => {
    const { gl, calls } = fakeGl({ 0x8d6b: 2 ** 40 });
    const buffer = { kind: 'buffer', n: 1 };
    Object.assign(gl, {
      getIndexedParameter: (target: number) => (target === 0x8a28 ? buffer : 256),
      getInternalformatParameter: () => Int32Array.of(4, 2, 1),
      createBuffer: () => buffer,
    });
    const ctx = new GlesContext(gl);
    const s = stream(ctx);
    s.put('glVertexAttribI4i', [1, -1, 2, -3, 4]);
    s.put('glVertexAttribI4ui', [1, 1, 2, 3, 0xffffffff]);
    s.put('glBindBufferBase', [0x8a11, 0, 12]);
    assert.ok(s.serve());
    assert.deepEqual(calls[0], ['vertexAttribI4i', [1, -1, 2, -3, 4]]);
    assert.deepEqual(calls[1], ['vertexAttribI4ui', [1, 1, 2, 3, 0xffffffff]]);
    // GL_MAX_ELEMENT_INDEX as a 64-bit integer.
    s.put('glGet', [0x8d6b, 4, OUT]);
    s.serve();
    assert.equal(new DataView(s.buffer, OUT, 8).getBigInt64(0, true), 2n ** 40n);
    // GL_UNIFORM_BUFFER_BINDING of binding point 0: the process's name; its start, 64-bit.
    s.put('glGetIndexed', [0x8a28, 0, GET_INTEGER, OUT]);
    s.serve();
    assert.equal(s.words(OUT, 1)[0], 12);
    s.put('glGetIndexed', [0x8a29, 0, 4, OUT]);
    s.serve();
    assert.equal(new DataView(s.buffer, OUT, 8).getBigInt64(0, true), 256n);
    // GL_NUM_SAMPLE_COUNTS, which WebGL does not answer, and GL_SAMPLES cut to the room.
    s.put('glGetInternalformativ', [0x8d41, 0x8058, 0x9380, 1, OUT]);
    s.serve();
    assert.equal(s.words(OUT, 1)[0], 3);
    s.put('glGetInternalformativ', [0x8d41, 0x8058, 0x80a9, 2, OUT]);
    s.serve();
    assert.deepEqual(s.words(OUT, 3), [4, 2, 0]);
    s.put('glInvalidateSubFramebuffer', [0x8d40, 1, 2, 3, 4], { data: new Uint8Array(Uint32Array.of(0x8ce0).buffer) });
    s.serve();
    assert.deepEqual(calls.at(-1), ['invalidateSubFramebuffer', [0x8d40, [0x8ce0], 1, 2, 3, 4]]);
    assert.equal(s.error(), GL_NO_ERROR);
  });
});

/**
 * A WebGL 2 context of the test's that records every call, its arguments as text, and answers each query with a
 * fixed value: what a command stream makes the worker do, call by call.
 */
function tracingGl() {
  const calls: string[] = [];
  let made = 0;
  const label = (v: unknown): string => {
    if (v === null || v === undefined) return String(v);
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (typeof v === 'string') return JSON.stringify(v);
    if (ArrayBuffer.isView(v)) return `${v.constructor.name}[${Array.from(v as unknown as ArrayLike<number>).join(',')}]`;
    if (Array.isArray(v)) return `[${v.map(label).join(',')}]`;
    const o = v as { kind?: string; n?: number; uniform?: string };
    if (o.kind) return `${o.kind}#${o.n}`;
    if (o.uniform) return `loc:${o.uniform}`;
    return JSON.stringify(v);
  };
  const object = (kind: string) => ({ kind, n: ++made });
  const answers: Record<string, (...a: unknown[]) => unknown> = {
    getSupportedExtensions: () => ['EXT_color_buffer_float'],
    getExtension: (n) => (n === 'EXT_color_buffer_float' ? {} : null),
    getError: () => 0,
    getParameter: (p) => (p === 0x0c23 ? [true, true, true, true] : p === 0x8d57 ? 4 : p === 0x0ba2 ? Int32Array.of(0, 0, 64, 32) : (p as number) & 0xff),
    createBuffer: () => object('buffer'),
    createTexture: () => object('texture'),
    createFramebuffer: () => object('framebuffer'),
    createRenderbuffer: () => object('renderbuffer'),
    createVertexArray: () => object('vao'),
    createProgram: () => object('program'),
    createShader: () => object('shader'),
    getUniformLocation: (_p, name) => ({ uniform: name }),
    getAttribLocation: () => 3,
    getUniformBlockIndex: () => 2,
    getActiveAttrib: () => ({ name: 'a_pos', size: 1, type: 0x8b52 }),
    getActiveUniform: () => ({ name: 'u_tint', size: 1, type: 0x8b52 }),
    getActiveUniformBlockName: () => 'blk',
    getAttachedShaders: () => [{ kind: 'shader', n: 2 }],
    getProgramParameter: () => 2,
    getShaderParameter: () => 1,
    getProgramInfoLog: () => 'plog',
    getShaderInfoLog: () => 'slog',
    getShaderSource: () => 'src',
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }),
    getTexParameter: () => 0x2601,
    getUniform: () => Float32Array.of(1, 2, 3, 4),
    getVertexAttrib: () => Float32Array.of(0, 0, 0, 1),
    getBufferParameter: () => 64,
    getRenderbufferParameter: () => 32,
    getFramebufferAttachmentParameter: () => 0x1406,
    checkFramebufferStatus: () => 0x8cd5,
    isEnabled: () => false,
    readPixels: (...a) => void (ArrayBuffer.isView(a[6]) && (a[6] as Uint8Array).fill(9)),
    createSampler: () => object('sampler'),
    createQuery: () => object('query'),
    createTransformFeedback: () => object('feedback'),
    fenceSync: () => object('sync'),
    getSamplerParameter: () => 0x2601,
    getQuery: () => null,
    getQueryParameter: (_q, p) => (p === 0x8867 ? true : 42),
    clientWaitSync: () => 0x911a,
    getSyncParameter: () => 0x9119,
    getBufferSubData: (...a) => void (a[2] as Uint8Array).fill(7),
    getTransformFeedbackVarying: () => ({ name: 'v_out', size: 1, type: 0x8b52 }),
    getUniformIndices: (_p, names) => (names as string[]).map((_, i) => i),
    getActiveUniforms: (_p, indices) => (indices as number[]).map((i) => i * 16),
    getActiveUniformBlockParameter: () => 16,
    getFragDataLocation: () => 0,
    getIndexedParameter: () => 128,
    getInternalformatParameter: () => Int32Array.of(4, 1),
  };
  const gl = new Proxy({} as Record<string, unknown>, {
    get(_t, name: string) {
      if (/^[A-Z0-9_]+$/.test(name)) {
        assert.ok(name in GL_CONSTANTS || name in WEBGL_CONSTANTS, `the tracing WebGL has no ${name}`);
        return GL_CONSTANTS[name] ?? WEBGL_CONSTANTS[name];
      }
      if (name === 'then') return undefined;
      return (...args: unknown[]) => {
        const r = answers[name] ? answers[name](...args) : undefined;
        calls.push(`${name}(${args.map(label).join(', ')})${r === undefined ? '' : ` = ${label(r)}`}`);
        return r;
      };
    },
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls };
}

/** WebGL's constants the worker uses by name that the fake above has not. */
const WEBGL_CONSTANTS: Record<string, number> = {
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
  VENDOR: 0x1f00,
  RENDERER: 0x1f01,
  VERSION: 0x1f02,
  SHADING_LANGUAGE_VERSION: 0x8b8c,
  ACTIVE_UNIFORMS: 0x8b86,
  ACTIVE_ATTRIBUTES: 0x8b89,
  ACTIVE_UNIFORM_BLOCKS: 0x8a36,
};

/**
 * The commands of a stream that covers every GL op (and the worker's own that a context carries out): each with
 * arguments made from its letters, its data inline, by pointer and (where it may) none, and the cases a handler
 * tells apart. Labels name each.
 */
function everyCommand(): { label: string; op: number; args: number[]; floats: number[]; bytes?: Uint8Array; pointer?: boolean }[] {
  const out: ReturnType<typeof everyCommand> = [];
  const text = (s: string) => new TextEncoder().encode(`${s}\0`);
  const words = (...w: number[]) => new Uint8Array(Uint32Array.from(w, (x) => x >>> 0).buffer);
  const bytes = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  /** Arguments from the letters: pointers (in commands that answer) 16-byte apart below 1 KiB, names of the stream's objects. */
  /** u_tint's location in program 7: 1, and 2 once the program is linked again (locations are not given twice). */
  let location = 1;
  const make = (spec: (typeof GLES)[number], over: Record<number, number> = {}) => {
    const args: number[] = [];
    const floats: number[] = [];
    [...spec.args].forEach((code, k) => {
      if (code === 'f') floats.push(k);
      const v = code === 'f' ? 0.5 + k : code === 'z' ? 1 : code === 'u' ? 0x0de1 + k : code === 'i' ? (spec.answers ? 16 * (k + 1) : 3 + k) : code === 'P' ? 7 : code === 'S' ? 8 : code === 'L' ? location : 5 + k;
      args.push(over[k] ?? v);
    });
    return { args, floats };
  };
  const textual = new Set(['glBindAttribLocation', 'glGetAttribLocation', 'glGetUniformLocation', 'glGetUniformBlockIndex', 'glShaderSource', 'glTransformFeedbackVaryings', 'glGetUniformIndices', 'glGetFragDataLocation']);
  const dataOf: Record<string, Uint8Array> = {
    glDeleteBuffers: words(5, 6),
    glDeleteFramebuffers: words(5, 6),
    glDeleteRenderbuffers: words(5, 6),
    glDeleteTextures: words(5, 6),
    glDeleteVertexArrays: words(5, 6),
    glDrawBuffers: words(0x0405, 0x8ce1),
    glInvalidateFramebuffer: words(0x1800, 0x1801, 0x8ce0),
  };
  const add = (label: string, spec: (typeof GLES)[number], over: Record<number, number> = {}, how: 'inline' | 'pointer' | 'none' = 'inline') => {
    const { args, floats } = make(spec, over);
    if (!spec.data) return out.push({ label, op: spec.op, args, floats });
    const data = textual.has(spec.name) ? text('u_tint') : (dataOf[spec.name] ?? bytes);
    if (how === 'none') return out.push({ label, op: spec.op, args: [...args, DATA_NONE], floats });
    if (how === 'pointer') return out.push({ label, op: spec.op, args: [...args, DATA_POINTER, 4096, data.byteLength], floats, bytes: data, pointer: true });
    out.push({ label, op: spec.op, args: [...args, DATA_INLINE, data.byteLength], floats, bytes: data });
  };
  const by = (name: string) => [...CONTROL, ...GLES].find((c) => c.name === name)!;
  // Programs and shaders of their own for those that make or delete one: 7 and 8 stay for the rest.
  const own: Record<string, Record<number, number>> = { glCreateProgram: { 0: 9 }, glCreateShader: { 0: 10 }, glDeleteProgram: { 0: 9 }, glDeleteShader: { 0: 10 } };
  for (const spec of [by('h5ClientArray'), by('h5String'), ...GLES]) {
    add(spec.name, spec, own[spec.name]);
    if (spec.data) add(`${spec.name}/pointer`, spec, {}, 'pointer');
    // Linked again, the program's locations name nothing: u_tint is asked for again.
    if (spec.name === 'glLinkProgram') {
      add('glGetUniformLocation/relinked', by('glGetUniformLocation'));
      location = 2;
    }
  }
  for (const name of ['glBufferData', 'glTexImage2D', 'glDrawElements', 'glDrawElementsInstanced', 'glDrawRangeElements']) add(`${name}/none`, by(name), {}, 'none');
  for (let what = 1; what <= 6; what++) add(`h5String/${what}`, by('h5String'), { 0: what, 1: 512, 2: 256 });
  add('h5String/short', by('h5String'), { 0: 3, 1: 512, 2: 4 });
  add('glReadBuffer/back', by('glReadBuffer'), { 0: 0x0405 });
  add('glBindFramebuffer/0', by('glBindFramebuffer'), { 0: 0x8d40, 1: 0 });
  add('glFramebufferTexture2D/0', by('glFramebufferTexture2D'), { 0: 0x8d40 });
  add('glFramebufferRenderbuffer/0', by('glFramebufferRenderbuffer'), { 0: 0x8d40 });
  for (const pname of [0x8b84, 0x8b87, 0x8b8a, 0x8a35, 0x8b82]) add(`glGetProgramiv/${pname.toString(16)}`, by('glGetProgramiv'), { 1: pname });
  for (const pname of [0x8b84, 0x8b88, 0x8b81]) add(`glGetShaderiv/${pname.toString(16)}`, by('glGetShaderiv'), { 1: pname });
  for (const pname of [0x8df9, 0x87fe, 0x8df8, 0x87ff, 0x8dfa, 0x86a2, 0x821b, 0x821c, 0x821d, 0x0ba2, 0x0b21])
    for (const type of [1, 2, 3]) add(`glGet/${pname.toString(16)}/${type}`, by('glGet'), { 0: pname, 1: type });
  for (let kind = 0; kind <= 8; kind++) add(`glIs/${kind}`, by('glIs'), { 0: kind, 1: 5 });
  for (let kind = 9; kind <= 12; kind++) add(`glIs/${kind}`, by('glIs'), { 0: kind, 1: 5 });
  for (let kind = 0; kind <= 15; kind++) add(`glUniformv/${kind}`, by('glUniformv'), { 0: kind });
  for (let kind = 16; kind <= 21; kind++) add(`glUniformv/${kind}`, by('glUniformv'), { 0: kind });
  // A fence of the stream's (name 3) to wait for; a query's result; 64-bit and indexed values; the binary hint.
  add('glFenceSync/3', by('glFenceSync'), { 0: 3 });
  add('glClientWaitSync/3', by('glClientWaitSync'), { 0: 3, 1: 1, 2: 1000, 3: 0 });
  add('glGetSynciv/3', by('glGetSynciv'), { 0: 3, 1: 0x9114, 2: 1 });
  add('glWaitSync/3', by('glWaitSync'), { 0: 3, 1: 0 });
  add('glDeleteSync/3', by('glDeleteSync'), { 0: 3 });
  add('glGetQueryObjectuiv/result', by('glGetQueryObjectuiv'), { 0: 5, 1: 0x8866 });
  add('glGet/8d6b/4', by('glGet'), { 0: 0x8d6b, 1: 4 });
  add('glGetIndexed/4', by('glGetIndexed'), { 2: 4 });
  add('glGetInternalformativ/samples', by('glGetInternalformativ'), { 2: 0x80a9, 3: 4 });
  add('glGetInternalformativ/count', by('glGetInternalformativ'), { 2: 0x9380, 3: 1 });
  add('glProgramParameteri/hint', by('glProgramParameteri'), { 1: 0x8257, 2: 1 });
  add('glGetProgramiv/8257', by('glGetProgramiv'), { 1: 0x8257 });
  add('glGetProgramiv/8741', by('glGetProgramiv'), { 1: 0x8741 });
  add('glGetActiveUniformBlockiv/8a41', by('glGetActiveUniformBlockiv'), { 2: 0x8a41 });
  for (const name of ['glTexImage2D', 'glTexSubImage2D', 'glTexImage3D', 'glTexSubImage3D', 'glCompressedTexImage2D', 'glCompressedTexSubImage2D', 'glCompressedTexImage3D', 'glCompressedTexSubImage3D']) {
    const { args, floats } = make(by(name));
    out.push({ label: `${name}/offset`, op: by(name).op, args: [...args, DATA_OFFSET, 64, 16], floats });
  }
  add('glUniform1f/none', by('glUniform1f'), { 0: -1 });
  add('glUniform1f/bad', by('glUniform1f'), { 0: 9 });
  add('glUseProgram/bad', by('glUseProgram'), { 0: 77 });
  add('glGetUniform/bad', by('glGetUniform'), { 1: 9 });
  return out;
}

describe('gpu: the WebGL calls each command makes', () => {
  it('are, command by command, those recorded in gpu-calls.json (with what each answers and writes)', () => {
    const golden = JSON.parse(fs.readFileSync(new URL('./gpu-calls.json', import.meta.url), 'utf8')) as Record<string, string[]>;
    const { gl, calls } = tracingGl();
    const canvas = { width: 1, height: 1, getContext: () => gl, transferToImageBitmap: () => ({}) };
    const host: SessionHost = { canvas: () => canvas as unknown as OffscreenCanvas, captured() {}, ringError: (_b, m) => assert.fail(m), log() {}, now: () => 0 };
    const { buffer, mem } = memory();
    const u8 = new Uint8Array(buffer);
    const base = 65536;
    const w = new RingWriter(buffer, base, 1 << 16);
    const s = new GpuSession(host, mem);
    const rg = s.addRing(new RingReader(buffer, base))!;
    // A context on a pbuffer; program 7 with shader 8, linked and in use; uniform location 1 is u_tint.
    const setup: [number, number[], Uint8Array?][] = [
      [OPS.h5CreateContext, [1, 3, CONTEXT_ALPHA | 2 | 4, 0]],
      [OPS.h5CreateSurface, [2, SURFACE_PBUFFER, 64, 32]],
      [OPS.h5MakeCurrent, [1, 2, 2]],
      [OPS.glCreateProgram, [7]],
      [OPS.glCreateShader, [8, 0x8b31]],
      [OPS.glLinkProgram, [7]],
      [OPS.glUseProgram, [7]],
      [OPS.glGetUniformLocation, [7, DATA_INLINE, 7], new TextEncoder().encode('u_tint\0')],
    ];
    const got: Record<string, string[]> = {};
    const step = (label: string, op: number, args: number[], floats: number[] = [], bytes?: Uint8Array, pointer = false) => {
      calls.length = 0;
      u8.fill(0, 0, 1024);
      if (bytes && pointer) u8.set(bytes, 4096);
      new Int32Array(buffer, base + RESULT * 4, 8).fill(-7);
      w.put(op, args, pointer ? undefined : bytes, floats);
      s.serve(rg);
      const reply = Atomics.load(w.i32, (base >> 2) + REPLY) === Atomics.load(w.i32, (base >> 2) + HEAD);
      const answer = reply ? Array.from(new Int32Array(buffer, base + RESULT * 4, 8)).join(',') : 'no';
      const written = [...u8.subarray(0, 1024)].map((b, i) => (b ? `${i}:${b}` : '')).filter(Boolean);
      const made = calls.slice();
      w.put(OPS.glGetError);
      s.serve(rg);
      got[label] = [...made, `answered ${answer}`, `memory ${written.join(' ')}`, `error ${w.wait(0)![0]}`];
    };
    setup.forEach(([op, args, bytes], i) => step(`setup ${i}`, op, args, [], bytes));
    for (const c of everyCommand()) step(c.label, c.op, c.args, c.floats, c.bytes, c.pointer);
    if (process.env.GPU_CALLS === 'write') fs.writeFileSync(new URL('./gpu-calls.json', import.meta.url), `${JSON.stringify(got, null, 1)}\n`);
    for (const label of Object.keys(got)) assert.deepEqual(got[label], golden[label], `${label}: not as recorded (GPU_CALLS=write records it anew)`);
    assert.deepEqual(Object.keys(golden).filter((l) => !(l in got)), [], 'commands recorded that the stream no longer has');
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

function session(given: Record<number, unknown> = {}) {
  // The program's colour write mask: a swap writes all of the canvas, then puts it back.
  const { gl, calls } = fakeGl({ 0x0c23: [true, false, true, false], ...given });
  const own: ReturnType<typeof fakeCanvas>[] = [];
  const captured: [number, number, number, Uint8Array | null][] = [];
  const logs: string[] = [];
  let now = 0;
  const capturing: number[] = [];
  const closed: number[] = [];
  const host: SessionHost = {
    canvas: (w, h) => {
      const c = fakeCanvas(gl, `own${own.length}`);
      Object.assign(c, { width: w, height: h });
      own.push(c);
      return c as unknown as OffscreenCanvas;
    },
    capturing: (id) => void capturing.push(id),
    captured: (id, w, h, rgba) => void captured.push([id, w, h, rgba]),
    ringError: (_base, m) => void logs.push(m),
    ringClosed: (base) => void closed.push(base),
    log: (m) => void logs.push(m),
    now: () => now,
  };
  const { buffer, mem, w, r } = ring();
  const s = new GpuSession(host, mem);
  const rg = s.addRing(r)!;
  return { s, w, rg, calls, own, capturing, captured, closed, logs, buffer, advance: (ms: number) => (now += ms) };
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
    const color = calls.find(([n]) => n === 'framebufferRenderbuffer')?.[1][3];
    calls.length = 0;
    w.put(OPS.glBindFramebuffer, [0x8d40, 0]);
    w.put(OPS.glClear, [0x4000]);
    s.serve(rg);
    assert.deepEqual(calls.map(([n, x]) => [n, x[1] ?? x[0]]), [['bindFramebuffer', fb], ['clear', 0x4000]]);
    assert.ok(!calls.some(([n]) => n === 'blitFramebuffer'), 'nothing on the canvas before the swap');
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    // One copy a frame, the canvas's: the colour buffer of the frame stays (screenshot() reads it), another takes its place.
    const blits = calls.filter(([n]) => n === 'blitFramebuffer');
    assert.equal(blits.length, 1);
    assert.deepEqual(blits[0][1].slice(0, 8), [0, 0, 64, 32, 0, 0, 64, 32]);
    const from = calls.findIndex(([n]) => n === 'colorMask');
    const next = calls.find(([n]) => n === 'framebufferRenderbuffer')![1][3];
    assert.ok(next && next !== color, 'another colour buffer for the next frame');
    // Chromium keeps a blit into a shown canvas only after a clear of it (docs/gui.md): all channels, then the mask back.
    assert.deepEqual(calls.slice(from, from + 9).map(([n, x]) => [n, n === 'bindFramebuffer' ? x[1] : x]), [
      ['colorMask', [true, true, true, true]],
      ['bindFramebuffer', fb],
      ['bindFramebuffer', null],
      ['clear', [0x4000]],
      ['blitFramebuffer', blits[0][1]],
      ['bindFramebuffer', fb],
      ['framebufferRenderbuffer', [0x8ca9, 0x8ce0, 0x8d41, next]],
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
    const rg2 = t.s.addRing(new RingReader(buffer, 8192))!;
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
    const { s, w, rg, capturing, captured } = session();
    w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 2, 2]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    s.serve(rg);
    s.capture(7, 2);
    s.capture(8, 99);
    assert.deepEqual(capturing, []);
    assert.deepEqual(captured, [[8, 0, 0, null]]);
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.deepEqual(capturing, [7]);
    assert.deepEqual(captured.slice(1).map(([id, wd, h, px]) => [id, wd, h, px?.length]), [[7, 2, 2, 16]]);
  });

  it('captures that wait for the same swap each get their own pixels (the worker transfers each one\'s buffer)', () => {
    const t = session();
    const host = (t.s as unknown as { host: SessionHost }).host;
    const got: [number, number][] = [];
    // As worker.ts sends them: the buffer is transferred, so a second message of the same one would find it detached.
    host.captured = (id, _w, _h, rgba) => void got.push([id, structuredClone(rgba, { transfer: rgba ? [rgba.buffer] : [] })!.length]);
    t.w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    t.s.canvas(2, null);
    t.w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 2, 2]);
    t.w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    t.s.serve(t.rg);
    t.s.capture(7, 2);
    t.s.capture(8, 2, 2, 2);
    t.w.put(OPS.h5Swap, [2]);
    t.s.serve(t.rg);
    assert.deepEqual(got, [[7, 16], [8, 16]]);
  });

  it('a capture of a static surface returns its last swapped frame at once (even mid-next-frame); resize or size mismatch waits for a new swap', () => {
    const { s, w, rg, calls, capturing, captured } = session();
    w.put(OPS.h5CreateContext, [1, 2, CONTEXT_ALPHA, 0]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 4, 3]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    s.serve(rg);
    const shown = calls.find(([n]) => n === 'framebufferRenderbuffer')![1][3];
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.equal(s.swaps, 1);

    // Next frame starts drawing into the back buffer (glClear), then sits idle without swapping.
    w.put(OPS.glClear, [0x4000]);
    s.serve(rg);
    calls.length = 0;

    // Static capture answers immediately from the colour buffer of the frame shown, not the canvas or the one drawn into now.
    s.capture(21, 2, 4, 3);
    assert.deepEqual(capturing, [21]);
    assert.deepEqual(captured.map(([id, wd, h, px]) => [id, wd, h, px?.length]), [[21, 4, 3, 4 * 3 * 4]]);
    assert.deepEqual(calls.filter(([n]) => n === 'framebufferRenderbuffer').map(([, a]) => a[3]), [shown]);
    assert.equal(calls.filter(([n]) => n === 'deleteFramebuffer').length, 1, 'the framebuffer read through goes');

    // Size mismatch (committed wl_buffer already resized, ring still catching up): waits for matching swap.
    s.capture(22, 2, 8, 6);
    assert.deepEqual(capturing, [21]);
    assert.equal(captured.length, 1);
    // An older-size swap does not fulfill the 8x6 capture.
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.equal(captured.length, 1);
    // Resize invalidates the retained front; capture without explicit size also waits for the next swap.
    w.put(OPS.h5ResizeSurface, [2, 8, 6]);
    s.serve(rg);
    s.capture(23, 2);
    assert.equal(captured.length, 1);
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.deepEqual(capturing, [21, 22, 23]);
    assert.deepEqual(captured.slice(1).map(([id, wd, h, px]) => [id, wd, h, px?.length]), [[22, 8, 6, 8 * 6 * 4], [23, 8, 6, 8 * 6 * 4]]);

    // Destroying the surface frees its front's colour buffer.
    calls.length = 0;
    w.put(OPS.h5DestroySurface, [2]);
    s.serve(rg);
    assert.equal(calls.filter(([n]) => n === 'deleteRenderbuffer').length, 1);
  });

  it('windows sharing a context each keep the colour buffer of their own last frame', () => {
    const { s, w, rg, calls, captured } = session();
    w.put(OPS.h5CreateContext, [1, 2, 0, 0]);
    for (const id of [2, 3]) {
      s.canvas(id, null);
      w.put(OPS.h5CreateSurface, [id, SURFACE_WINDOW, 4, 3]);
    }
    const attached = () => calls.filter(([n]) => n === 'framebufferRenderbuffer').map(([, a]) => a[3]);
    const read = (id: number) => {
      calls.length = 0;
      s.capture(id, id, 4, 3);
      return attached()[0];
    };
    // 2, 3, 2: each swap leaves its frame's buffer with its window and draws on in the one that window had before.
    for (const id of [2, 3, 2]) {
      w.put(OPS.h5MakeCurrent, [1, id, id]);
      w.put(OPS.h5Swap, [id]);
      s.serve(rg);
    }
    const [a, b] = [read(2), read(3)];
    assert.ok(a && b && a !== b);
    w.put(OPS.h5MakeCurrent, [1, 3, 3]);
    w.put(OPS.h5Swap, [3]);
    s.serve(rg);
    assert.equal(read(2), a, 'window 2 still has its frame');
    assert.notEqual(read(3), b, 'window 3 has its new one');
    assert.equal(captured.length, 4);
    calls.length = 0;
    w.put(OPS.h5DestroySurface, [2]);
    w.put(OPS.h5DestroySurface, [3]);
    s.serve(rg);
    assert.equal(calls.filter(([n]) => n === 'deleteRenderbuffer').length, 2);
  });

  it('a capture of a multisampled surface resolves the frame shown into a buffer of its own, then frees it', () => {
    // MAX_SAMPLES 4.
    const { s, w, rg, calls, captured } = session({ 0x8d57: 4 });
    w.put(OPS.h5CreateContext, [1, 2, CONTEXT_ANTIALIAS, 4]);
    s.canvas(2, null);
    w.put(OPS.h5CreateSurface, [2, SURFACE_WINDOW, 4, 3]);
    w.put(OPS.h5MakeCurrent, [1, 2, 2]);
    w.put(OPS.h5Swap, [2]);
    s.serve(rg);
    assert.equal(calls.filter(([n]) => n === 'renderbufferStorageMultisample').length, 2, 'the next frame\'s colour buffer is multisampled too');
    calls.length = 0;
    s.capture(5, 2, 4, 3);
    assert.deepEqual(captured.map(([id, wd, h, px]) => [id, wd, h, px?.length]), [[5, 4, 3, 48]]);
    assert.deepEqual(calls.filter(([n]) => ['blitFramebuffer', 'renderbufferStorage', 'readPixels', 'deleteFramebuffer', 'deleteRenderbuffer'].includes(n)).map(([n]) => n), [
      'renderbufferStorage',
      'blitFramebuffer',
      'readPixels',
      'deleteFramebuffer',
      'deleteFramebuffer',
      'deleteRenderbuffer',
    ]);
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

  it('h5CloseRing (its thread ends): the ring is forgotten, the kernel told, and its writer that all of it was read (it frees the ring then)', () => {
    const { s, w, rg, buffer, closed } = session();
    w.put(OPS.h5Sync);
    w.put(OPS.h5CloseRing);
    assert.equal(s.serve(rg), true);
    assert.equal(s.rings.size, 0);
    assert.deepEqual(closed, [1024]);
    const i32 = new Int32Array(buffer);
    assert.equal(Atomics.load(i32, (1024 >> 2) + TAIL), Atomics.load(i32, (1024 >> 2) + HEAD), 'the writer sees it all read');
  });

  it('a ring where a closed one was (a later thread\'s, its memory freed and had again) is read anew; one being read is not read twice', () => {
    const { s, w, rg, buffer } = session();
    w.put(OPS.h5CloseRing);
    s.serve(rg);
    const again = new RingWriter(buffer, 1024, RING);
    const rg2 = s.addRing(new RingReader(buffer, 1024));
    assert.ok(rg2 && rg2 !== rg);
    assert.ok(s.addRing(new RingReader(buffer, 1024)) === null, 'the same ring again: no second reader');
    again.put(OPS.h5Sync);
    s.serve(rg2);
    assert.ok(again.wait(1), 'answered');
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

  it('takes a ring that lies in the memory, again where one was (the worker reads a ring once); refuses one that is not there or not a ring', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(40);
      const s = await t.gpu.connect(p);
      header(p.memory, 4096);
      s.ring(4096);
      // A later thread's ring where an ended thread's was (freed, then had again): the worker hears of it again.
      s.ring(4096);
      await settle();
      assert.deepEqual(t.workers[0].heard.filter((m) => m.type === 'ring'), [{ type: 'ring', base: 4096 }, { type: 'ring', base: 4096 }]);
      const fails = (base: number, errno: number) => assert.throws(() => s.ring(base), (e: KError) => e.errno === errno);
      fails(4100, E.FAULT);
      fails(8192, E.INVAL);
      fails(4 * 65536 - 64, E.INVAL);
      fails(4 * 65536, E.FAULT);
      header(p.memory, 3 * 65536, 65536);
      fails(3 * 65536, E.FAULT);
      // Defense-in-depth: an arm64 process cannot hand the core region (< 64 KiB) to its GPU worker.
      const a = t.proc(41);
      a.image = { descriptor: { abi: 'arm64' } } as Process['image'];
      const sa = await t.gpu.connect(a);
      header(a.memory, 4096);
      assert.throws(() => sa.ring(4096), (e: KError) => e.errno === E.FAULT);
      assert.throws(() => sa.ring(0xffc0), (e: KError) => e.errno === E.FAULT);
      header(a.memory, 0x10000);
      sa.ring(0x10000);
    } finally {
      t.close();
    }
  });

  it('counts the rings that live: one the worker says closed or given up makes room for another thread\'s', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(42);
      const s = await t.gpu.connect(p);
      const worker = t.workers[0].port;
      const give = (base: number) => {
        header(p.memory, base);
        s.ring(base);
      };
      // Threads come and go, each with its ring where malloc put it: over its life a process has more than it may at once.
      for (let i = 0; i < 300; i++) {
        const base = 4096 + i * 64;
        give(base);
        worker.postMessage(i % 2 ? { type: 'ring-closed', base } : { type: 'ring-error', base, message: 'test' });
        await settle(0);
      }
      await settle();
      const live = Array.from({ length: 256 }, (_, i) => 4096 + (300 + i) * 64);
      live.forEach(give);
      assert.throws(() => give(4096), (e: KError) => e.errno === E.NOSPC);
      worker.postMessage({ type: 'ring-closed', base: live[0] });
      await settle();
      give(4096);
    } finally {
      t.close();
    }
  });

  it('ends a session at exec or exit while a ring is counted twice (a later thread\'s where an ended one\'s was): it is lost once', async () => {
    const t = kernelGpu();
    try {
      const p = t.proc(43);
      const s = await t.gpu.connect(p);
      header(p.memory, 8192);
      s.ring(8192);
      const w = header(p.memory, 8192);
      s.ring(8192);
      const i32 = new Int32Array(p.memory.buffer);
      const reply = Atomics.load(i32, (8192 >> 2) + REPLY);
      t.gpu.release(p);
      assert.equal(w.lost, true);
      // Xor-ed twice its words would be as they were, and a thread waiting on them could miss the wake.
      assert.notEqual(Atomics.load(i32, (8192 >> 2) + REPLY), reply);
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

  it('keeps each canvas it hands on to the worker while the session lasts (Firefox stops showing the frames once it is let go)', async () => {
    const t = kernelGpu();
    const stand = [new MessageChannel(), new MessageChannel()];
    try {
      const p = t.proc(60);
      const s = await t.gpu.connect(p);
      // A transferable for the canvas (Node has no OffscreenCanvas).
      const [a, b] = stand.map((ch) => ch.port1 as unknown as OffscreenCanvas);
      s.canvas(1, a);
      s.canvas(2, b);
      await settle();
      assert.deepEqual(t.workers[0].heard.filter((m) => m.type === 'canvas').map((m) => (m as Extract<ToGpu, { type: 'canvas' }>).key), [1, 2]);
      assert.equal(s.canvases.get(1), a);
      assert.equal(s.canvases.get(2), b);
      s.canvas(1, null);
      assert.equal(s.canvases.has(1), false, 'none: let go');
      t.gpu.release(p);
      assert.equal(s.canvases.size, 0, 'the session ended');
    } finally {
      t.close();
      for (const ch of stand) (ch.port1.close(), ch.port2.close());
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

  it('capture(): times out at ms when no frame arrives; once capturing arrives, waits up to readbackMs (extended once)', async (ctx) => {
    const flushPort = () => new Promise<void>((r) => setImmediate(r));
    const t = kernelGpu();
    try {
      const p = t.proc(61);
      const s = await t.gpu.connect(p);
      const worker = t.workers[0];
      ctx.mock.timers.enable({ apis: ['setTimeout'] });

      // 1. Idle surface (no capturing, no captured): times out at ms.
      const idle = s.capture(1, 1000, { width: 320, height: 240 }, 5000);
      await flushPort();
      const idleReq = worker.heard.at(-1) as Extract<ToGpu, { type: 'capture' }>;
      assert.equal(idleReq.type, 'capture');
      assert.deepEqual([idleReq.width, idleReq.height], [320, 240]);
      ctx.mock.timers.tick(1000);
      assert.equal(await idle, null);

      // 2. Active surface (capturing arrives before ms, readback finishes after ms): succeeds.
      const slow = s.capture(1, 1000, undefined, 5000);
      await flushPort();
      const slowReq = worker.heard.at(-1) as Extract<ToGpu, { type: 'capture' }>;
      ctx.mock.timers.tick(400);
      worker.port.postMessage({ type: 'capturing', id: slowReq.id });
      await flushPort();
      // Past the original 1000 ms frame-wait deadline, still waiting for readback.
      ctx.mock.timers.tick(2000);
      const rgba = Uint8Array.of(115, 140, 153, 255);
      worker.port.postMessage({ type: 'captured', id: slowReq.id, width: 1, height: 1, rgba }, [rgba.buffer]);
      const got = await slow;
      assert.ok(got);
      assert.deepEqual([got.width, got.height, Array.from(got.rgba)], [1, 1, [115, 140, 153, 255]]);

      // 3. Stalled readback: repeated capturing does not extend infinitely; expires after readbackMs.
      const hung = s.capture(1, 1000, undefined, 5000);
      await flushPort();
      const hungReq = worker.heard.at(-1) as Extract<ToGpu, { type: 'capture' }>;
      worker.port.postMessage({ type: 'capturing', id: hungReq.id });
      await flushPort();
      ctx.mock.timers.tick(3000);
      worker.port.postMessage({ type: 'capturing', id: hungReq.id });
      await flushPort();
      ctx.mock.timers.tick(2000);
      assert.equal(await hung, null);
      assert.deepEqual(t.logs, ["gpu: process 61's frame was not read back within 5000 ms: the capture gives none"], 'only the readback that ran out is told');

      // 4. The process goes while a readback is under way: none at once, nothing left to fire.
      const gone = s.capture(1, 1000, undefined, 5000);
      await flushPort();
      const goneReq = worker.heard.at(-1) as Extract<ToGpu, { type: 'capture' }>;
      worker.port.postMessage({ type: 'capturing', id: goneReq.id });
      await flushPort();
      s.close();
      assert.equal(await gone, null);
      ctx.mock.timers.tick(5000);
      assert.equal(t.logs.length, 1, 'its readback timer went with it');
      worker.port.postMessage({ type: 'captured', id: goneReq.id, width: 1, height: 1, rgba: Uint8Array.of(1, 2, 3, 4) });
      await flushPort();
      assert.equal(await s.capture(1, 1000, undefined, 5000), null, 'a closed session captures nothing');
    } finally {
      t.close();
    }
  });
});
