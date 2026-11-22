// OpenGL ES on WebGL, in the GPU worker (docs/gui.md 第 3 节): carries out the GL commands of a ring (commands.ts)
// on a context's WebGL 2 context. The names of objects are the process's (its library makes them up); here they
// map to WebGL's objects, made when first bound. Uniform locations are numbers the process got here, per program.
// What WebGL does not have is made up for where it can be (client vertex arrays, glGet of what WebGL lacks, the
// names of extensions), else the call ends in a GL error. Some of the semantics follow Emscripten's library_webgl.js
// (MIT, https://github.com/emscripten-core/emscripten, src/lib/libwebgl.js): the table of uniform locations per
// program, and the sizes of pixel rows.
//
// Nothing the process sends is trusted: a pointer outside its memory, a name of no object, a location of no
// uniform end in a GL error (GL_INVALID_VALUE, GL_INVALID_OPERATION), never in an exception that stops the worker.

import {
  COMMANDS,
  DATA_INLINE,
  DATA_NONE,
  DATA_POINTER,
  GET_BOOLEAN,
  GET_FLOAT,
  GET_INTEGER,
  IS_BUFFER,
  IS_FRAMEBUFFER,
  IS_PROGRAM,
  IS_RENDERBUFFER,
  IS_SHADER,
  IS_TEXTURE,
  IS_VERTEX_ARRAY,
  OPS,
  STRING_EXTENSIONS,
  STRING_GLSL,
  STRING_RENDERER,
  STRING_VENDOR,
  STRING_VERSION,
  UNIFORM_KINDS,
  isPlain,
  type CommandSpec,
} from './commands.ts';
import { dispatch } from './dispatch.ts';
import { RingError, type Command, type RingReader } from './ring.ts';

/** The process's memory, as the worker reads and writes it: a view of [ptr, ptr + len), taken again if it grew; null if it is not all there. */
export interface ProcessMemory {
  bytes(ptr: number, len: number): Uint8Array | null;
}

/** GL's errors. */
export const GL_NO_ERROR = 0;
export const GL_INVALID_ENUM = 0x0500;
export const GL_INVALID_VALUE = 0x0501;
export const GL_INVALID_OPERATION = 0x0502;
export const GL_OUT_OF_MEMORY = 0x0505;
export const GL_CONTEXT_LOST = 0x0507;
const CONTEXT_LOST_WEBGL = 0x9242;

const GL_ARRAY_BUFFER = 0x8892;
const GL_ELEMENT_ARRAY_BUFFER = 0x8893;
const GL_ARRAY_BUFFER_BINDING = 0x8894;
const GL_ELEMENT_ARRAY_BUFFER_BINDING = 0x8895;
const GL_BACK = 0x0405;
const GL_READ_FRAMEBUFFER = 0x8ca8;
const GL_DRAW_FRAMEBUFFER = 0x8ca9;
const GL_COLOR_ATTACHMENT0 = 0x8ce0;
/** The default framebuffer's buffers (glInvalidateFramebuffer's GL_COLOR, GL_DEPTH, GL_STENCIL) as the worker's framebuffer has them. */
const DEFAULT_ATTACHMENTS: Record<number, number> = { 0x1800: GL_COLOR_ATTACHMENT0, 0x1801: 0x8d00, 0x1802: 0x8d20 };

/** Whether op `op` is one of GL's (not the worker's own, CONTROL). */
export const isGl = (op: number): boolean => op >= OPS.glActiveTexture;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_UNSIGNED_INT = 0x1405;
const GL_FLOAT = 0x1406;
const GL_HALF_FLOAT = 0x140b;
const GL_HALF_FLOAT_OES = 0x8d61;
const GL_BYTE = 0x1400;
const GL_SHORT = 0x1402;
const GL_INT = 0x1404;
const GL_STREAM_DRAW = 0x88e0;
/** glGet pnames WebGL lacks or answers otherwise. */
const GL_NUM_COMPRESSED_TEXTURE_FORMATS = 0x86a2;
const GL_COMPRESSED_TEXTURE_FORMATS = 0x86a3;
const GL_SHADER_BINARY_FORMATS = 0x8df8;
const GL_NUM_SHADER_BINARY_FORMATS = 0x8df9;
const GL_SHADER_COMPILER = 0x8dfa;
const GL_PROGRAM_BINARY_FORMATS = 0x87ff;
const GL_NUM_PROGRAM_BINARY_FORMATS = 0x87fe;
const GL_MAJOR_VERSION = 0x821b;
const GL_MINOR_VERSION = 0x821c;
const GL_NUM_EXTENSIONS = 0x821d;
const GL_SHADER_SOURCE_LENGTH = 0x8b88;
const GL_INFO_LOG_LENGTH = 0x8b84;
const GL_ACTIVE_UNIFORM_MAX_LENGTH = 0x8b87;
const GL_ACTIVE_ATTRIBUTE_MAX_LENGTH = 0x8b8a;
const GL_ACTIVE_UNIFORM_BLOCK_MAX_NAME_LENGTH = 0x8a35;

/**
 * The WebGL extensions turned on when a context is made, and the OpenGL ES names glGetString(GL_EXTENSIONS) gives
 * them; then what WebGL 2 has of its own that ES 2.0 programs look for as extensions.
 */
const EXTENSIONS: [string, string][] = [
  ['EXT_color_buffer_float', 'GL_EXT_color_buffer_float'],
  ['EXT_color_buffer_half_float', 'GL_EXT_color_buffer_half_float'],
  ['EXT_texture_filter_anisotropic', 'GL_EXT_texture_filter_anisotropic'],
  ['OES_texture_float_linear', 'GL_OES_texture_float_linear'],
  ['EXT_float_blend', 'GL_EXT_float_blend'],
  ['EXT_texture_norm16', 'GL_EXT_texture_norm16'],
  ['WEBGL_compressed_texture_s3tc', 'GL_EXT_texture_compression_s3tc'],
  ['WEBGL_compressed_texture_astc', 'GL_KHR_texture_compression_astc_ldr'],
  ['EXT_texture_compression_bptc', 'GL_EXT_texture_compression_bptc'],
  ['EXT_texture_compression_rgtc', 'GL_EXT_texture_compression_rgtc'],
];
const CORE_EXTENSIONS = [
  'GL_OES_element_index_uint',
  'GL_OES_depth_texture',
  'GL_OES_depth24',
  'GL_OES_packed_depth_stencil',
  'GL_OES_rgb8_rgba8',
  'GL_OES_texture_npot',
  'GL_OES_vertex_array_object',
  'GL_EXT_blend_minmax',
];

/** A context says why a call failed this many times at most (each reason once). */
const MAX_WARNINGS = 32;

type Kind = 'B' | 'T' | 'P' | 'S' | 'F' | 'R' | 'V';
type GlObject = WebGLBuffer | WebGLTexture | WebGLProgram | WebGLShader | WebGLFramebuffer | WebGLRenderbuffer | WebGLVertexArrayObject;

/** A program's uniform locations as the process knows them: numbers from 1, given as glGetUniformLocation asks. */
interface Locations {
  list: (WebGLUniformLocation | null)[];
  byName: Map<string, number>;
}

/** How many bytes a pixel of `format` and `type` has (WebGL 2's unpacked formats). */
function pixelBytes(format: number, type: number): number {
  const channels: Record<number, number> = { 0x1906: 1, 0x1909: 1, 0x190a: 2, 0x1907: 3, 0x1908: 4, 0x1903: 1, 0x8227: 2, 0x8d94: 1, 0x8228: 2, 0x8d98: 3, 0x8d99: 4, 0x1902: 1, 0x84f9: 1 };
  switch (type) {
    case 0x8363: // UNSIGNED_SHORT_5_6_5
    case 0x8033: // UNSIGNED_SHORT_4_4_4_4
    case 0x8034: // UNSIGNED_SHORT_5_5_5_1
      return 2;
    case 0x84fa: // UNSIGNED_INT_24_8
    case 0x8c3b: // UNSIGNED_INT_10F_11F_11F_REV
    case 0x8c3e: // UNSIGNED_INT_5_9_9_9_REV
    case 0x8368: // UNSIGNED_INT_2_10_10_10_REV
      return 4;
    case 0x8dad: // FLOAT_32_UNSIGNED_INT_24_8_REV
      return 8;
  }
  const size = type === GL_FLOAT || type === GL_INT || type === GL_UNSIGNED_INT ? 4 : type === GL_HALF_FLOAT || type === GL_HALF_FLOAT_OES || type === GL_SHORT || type === GL_UNSIGNED_SHORT ? 2 : 1;
  return (channels[format] ?? 4) * size;
}

/** `bytes` as the typed array WebGL wants for `type` (a copy where they are not aligned for it). */
function typed(type: number, bytes: Uint8Array): ArrayBufferView {
  const make = (T: { new (b: ArrayBufferLike, o: number, n: number): ArrayBufferView; BYTES_PER_ELEMENT: number }): ArrayBufferView => {
    const n = Math.floor(bytes.byteLength / T.BYTES_PER_ELEMENT);
    if (bytes.byteOffset % T.BYTES_PER_ELEMENT === 0) return new T(bytes.buffer, bytes.byteOffset, n);
    const copy = new Uint8Array(n * T.BYTES_PER_ELEMENT);
    copy.set(bytes.subarray(0, copy.byteLength));
    return new T(copy.buffer, 0, n);
  };
  switch (type) {
    case GL_FLOAT:
      return make(Float32Array);
    case GL_UNSIGNED_INT:
    case 0x84fa:
    case 0x8c3b:
    case 0x8c3e:
    case 0x8368:
      return make(Uint32Array);
    case GL_INT:
      return make(Int32Array);
    case GL_SHORT:
      return make(Int16Array);
    case GL_BYTE:
      return new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    case GL_UNSIGNED_SHORT:
    case GL_HALF_FLOAT:
    case GL_HALF_FLOAT_OES:
    case 0x8363:
    case 0x8033:
    case 0x8034:
      return make(Uint16Array);
    default:
      return bytes;
  }
}

/** A command's arguments and data as read from the ring: word `i`, as an int, unsigned or float. */
class Args {
  r!: RingReader;
  c!: Command;
  /** These arguments are command `c`'s of `r`. */
  at(r: RingReader, c: Command): this {
    this.r = r;
    this.c = c;
    return this;
  }
  i(n: number): number {
    return this.r.i32[this.c.at + n];
  }
  u(n: number): number {
    return this.r.i32[this.c.at + n] >>> 0;
  }
  f(n: number): number {
    return this.r.f32[this.c.at + n];
  }
  get words(): number {
    return this.c.words;
  }
}

/** One EGL context's GL: its WebGL 2 context and what the process's names are there. */
export class GlesContext {
  readonly gl: WebGL2RenderingContext;
  /** The error GL reports next that this side found (WebGL's own come after it). */
  private error = GL_NO_ERROR;
  private readonly objects: Record<Kind, Map<number, GlObject>> = { B: new Map(), T: new Map(), P: new Map(), S: new Map(), F: new Map(), R: new Map(), V: new Map() };
  private readonly names = new WeakMap<GlObject, number>();
  private readonly locations = new Map<number, Locations>();
  /** The program in use (glUseProgram), and its locations: the ones glUniform* name. */
  private program = 0;
  private uniforms: (WebGLUniformLocation | null)[] = [];
  /** Buffers of the worker's for client arrays, by attribute; and for client indices. */
  private readonly clientArrays = new Map<number, WebGLBuffer>();
  private indices: WebGLBuffer | null = null;
  /** The extensions glGetString(GL_EXTENSIONS) names. */
  readonly extensions: string[];
  /** Where to say what went wrong (once per kind of thing). */
  private readonly log: (message: string) => void;
  private readonly warned = new Set<string>();

  constructor(gl: WebGL2RenderingContext, log: (message: string) => void = () => {}) {
    this.gl = gl;
    this.log = log;
    const have = new Set(gl.getSupportedExtensions() ?? []);
    this.extensions = [...EXTENSIONS.filter(([w]) => have.has(w) && gl.getExtension(w)).map(([, es]) => es), ...CORE_EXTENSIONS];
  }

  /** Records `error` if none is (GL keeps the first until glGetError takes it); says why, once per reason. */
  fail(error: number, why?: string): void {
    if (this.error === GL_NO_ERROR) this.error = error;
    if (why && !this.warned.has(why) && this.warned.size < MAX_WARNINGS) {
      this.warned.add(why);
      this.log(`GL: ${why}`);
    }
  }

  /** glGetError: this side's first, else WebGL's (its lost context as GL's). */
  getError(): number {
    const e = this.error;
    if (e !== GL_NO_ERROR) {
      this.error = GL_NO_ERROR;
      return e;
    }
    const w = this.gl.getError();
    return w === CONTEXT_LOST_WEBGL ? GL_CONTEXT_LOST : w;
  }

  /** The WebGL object named `name` of `kind`: made at first use for those GL makes when bound; null for 0 or none. */
  object(kind: Kind, name: number): GlObject | null {
    if (name === 0) return null;
    const map = this.objects[kind];
    let o = map.get(name);
    if (o) return o;
    if (kind === 'B' || kind === 'T' || kind === 'F' || kind === 'R' || kind === 'V') {
      const gl = this.gl;
      o = (kind === 'B' ? gl.createBuffer() : kind === 'T' ? gl.createTexture() : kind === 'F' ? gl.createFramebuffer() : kind === 'R' ? gl.createRenderbuffer() : gl.createVertexArray()) ?? undefined;
      if (o) {
        map.set(name, o);
        this.names.set(o, name);
      }
    }
    return o ?? null;
  }

  /** A program or shader the process named: GL_INVALID_VALUE (and null) for a name of none. */
  made(kind: 'P' | 'S', name: number): WebGLProgram | WebGLShader | null | undefined {
    if (name === 0) return null;
    const o = this.objects[kind].get(name);
    if (!o) this.fail(GL_INVALID_VALUE, `no ${kind === 'P' ? 'program' : 'shader'} ${name}`);
    return o;
  }

  forget(kind: Kind, name: number): GlObject | undefined {
    const map = this.objects[kind];
    const o = map.get(name);
    map.delete(name);
    return o;
  }

  /** The WebGL location of the process's `location` in the program in use; null for -1 and for none. */
  location(location: number, program = this.program): WebGLUniformLocation | null {
    if (location === -1) return null;
    const l = (program === this.program ? this.uniforms : this.locations.get(program)?.list)?.[location - 1];
    if (!l) this.fail(GL_INVALID_OPERATION, `no uniform location ${location} in program ${program}`);
    return l ?? null;
  }

  private nameOf(o: unknown): number {
    return o && typeof o === 'object' ? (this.names.get(o as GlObject) ?? 0) : 0;
  }

  /**
   * The data after a command's `n` arguments (CommandSpec.data): null for none; a view of the ring (inline) or of the
   * process's memory (by pointer); undefined, with a GL error, where it is not there. `byPointer` says the command answers.
   */
  data(a: Args, n: number, r: RingReader, c: Command, mem: ProcessMemory): { bytes: Uint8Array | null; byPointer: boolean } | undefined {
    const how = a.i(n);
    if (how === DATA_NONE) return { bytes: null, byPointer: false };
    if (how === DATA_INLINE) {
      const len = a.u(n + 1);
      if (len > (c.words - n - 2) * 4) {
        this.fail(GL_INVALID_VALUE, `inline data of ${len} bytes in a command of ${c.words} words`);
        return undefined;
      }
      return { bytes: new Uint8Array(r.i32.buffer, (c.at + n + 2) * 4, len), byPointer: false };
    }
    if (how === DATA_POINTER) {
      const bytes = mem.bytes(a.u(n + 1), a.u(n + 2));
      if (!bytes) this.fail(GL_INVALID_VALUE, `data at ${a.u(n + 1)} (${a.u(n + 2)} bytes) is outside the process's memory`);
      return bytes ? { bytes, byPointer: true } : undefined;
    }
    this.fail(GL_INVALID_VALUE, `data sent as ${how}`);
    return undefined;
  }

  /** A string in the data after `n` arguments. */
  text(a: Args, n: number, r: RingReader, c: Command, mem: ProcessMemory): string | undefined {
    const d = this.data(a, n, r, c, mem);
    if (!d?.bytes) return undefined;
    const end = d.bytes.indexOf(0);
    return new TextDecoder().decode((end < 0 ? d.bytes : d.bytes.subarray(0, end)).slice());
  }

  /** Writes `text` (cut to `room` - 1 bytes and NUL-ended, as GL does) at `ptr`, its length at `lengthPtr` (unless 0); returns that length. */
  putText(mem: ProcessMemory, text: string, room: number, lengthPtr: number, ptr: number): number {
    const bytes = new TextEncoder().encode(text);
    const n = room > 0 ? Math.min(bytes.byteLength, room - 1) : 0;
    if (room > 0) {
      const out = mem.bytes(ptr, n + 1);
      if (!out) {
        this.fail(GL_INVALID_VALUE, `room for ${n + 1} bytes at ${ptr} is outside the process's memory`);
        return 0;
      }
      out.set(bytes.subarray(0, n));
      out[n] = 0;
    }
    if (lengthPtr) this.putWords(mem, lengthPtr, [n], GET_INTEGER);
    return n;
  }

  /** Writes `values` at `ptr` as `type` (GET_*): false, with a GL error, if they do not fit in the process's memory. */
  putWords(mem: ProcessMemory, ptr: number, values: ArrayLike<number | boolean>, type: number): boolean {
    const size = type === GET_BOOLEAN ? 1 : 4;
    const out = mem.bytes(ptr, values.length * size);
    if (!out) {
      this.fail(GL_INVALID_VALUE, `room for ${values.length} values at ${ptr} is outside the process's memory`);
      return false;
    }
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (type === GET_BOOLEAN) dv.setUint8(i, v ? 1 : 0);
      else if (type === GET_FLOAT) dv.setFloat32(i * 4, v, true);
      else dv.setInt32(i * 4, Math.round(v), true);
    }
    return true;
  }

  /** What glGet* writes for a value WebGL gave: numbers, from arrays and booleans; names, for objects. */
  values(v: unknown): number[] | null {
    if (v === null || v === undefined) return null;
    if (typeof v === 'number') return [v];
    if (typeof v === 'boolean') return [v ? 1 : 0];
    if (ArrayBuffer.isView(v)) return Array.from(v as unknown as ArrayLike<number>);
    if (Array.isArray(v)) return v.map((x) => Number(x));
    if (typeof v === 'object') return [this.nameOf(v)];
    return null;
  }

  /** glGet of pname: WebGL's, with what WebGL lacks made up. */
  parameter(pname: number): number[] | null {
    const gl = this.gl;
    switch (pname) {
      case GL_NUM_SHADER_BINARY_FORMATS:
      case GL_NUM_PROGRAM_BINARY_FORMATS:
        return [0];
      case GL_SHADER_BINARY_FORMATS:
      case GL_PROGRAM_BINARY_FORMATS:
        return [];
      case GL_SHADER_COMPILER:
        return [1];
      case GL_NUM_COMPRESSED_TEXTURE_FORMATS:
        return [(gl.getParameter(GL_COMPRESSED_TEXTURE_FORMATS) as Uint32Array | null)?.length ?? 0];
      case GL_MAJOR_VERSION:
        return [3];
      case GL_MINOR_VERSION:
        return [0];
      case GL_NUM_EXTENSIONS:
        return [this.extensions.length];
    }
    return this.values(gl.getParameter(pname));
  }

  /** The context's strings (h5String). */
  string(what: number): string | null {
    const gl = this.gl;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    switch (what) {
      case STRING_VENDOR:
        return String(info ? gl.getParameter(info.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR));
      case STRING_RENDERER:
        return String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
      case STRING_VERSION:
        return `OpenGL ES 3.0 (${String(gl.getParameter(gl.VERSION))}; h5box)`;
      case STRING_GLSL:
        return `OpenGL ES GLSL ES 3.00 (${String(gl.getParameter(gl.SHADING_LANGUAGE_VERSION))})`;
      case STRING_EXTENSIONS:
        return this.extensions.join(' ');
      default:
        return null;
    }
  }

  /** The program's uniform locations, made when it is made. */
  private linked(name: number): void {
    const t: Locations = { list: [], byName: new Map() };
    this.locations.set(name, t);
    if (name === this.program) this.uniforms = t.list;
  }

  /**
   * Carries out the GL commands that come next in ring `r`, in order, until one that is not GL's (returned, not read
   * past: the session's) or none is written (null). The worker's time goes into this loop: a command of words alone
   * is one call of dispatch(); one that WebGL throws on (an argument of the wrong kind) is GL_INVALID_VALUE, and the
   * loop goes on.
   */
  serve(r: RingReader, mem: ProcessMemory): Command | null {
    const gl = this.gl;
    const { i32, f32 } = r;
    for (;;) {
      let c: Command | null = null;
      try {
        for (c = r.next(); c !== null; c = r.next()) {
          const op = c.op;
          const n = PLAIN_WORDS[op];
          if (n >= 0) {
            r.advance(c);
            if (c.words < n) this.fail(GL_INVALID_OPERATION, `a command of op ${op} and ${c.words} words`);
            else dispatch(this, gl, op, i32, f32, c.at);
          } else if (isGl(op) && COMMANDS[op]) {
            r.advance(c);
            this.run(c, r, mem);
          } else return c;
        }
        return null;
      } catch (err) {
        if (err instanceof RingError) throw err;
        this.fail(GL_INVALID_VALUE, `${COMMANDS[c!.op]!.name}: ${(err as Error)?.message ?? err}`);
      }
    }
  }

  /**
   * Carries out GL command `c` of ring `r` that has data or answers (already past it: an answer goes at the tail).
   * Commands that answer always do, with what there is, also when they fail.
   */
  run(c: Command, r: RingReader, mem: ProcessMemory): void {
    const h = HANDLERS[c.op];
    const spec = h?.spec;
    if (!h || c.words < spec!.args.length) {
      this.fail(GL_INVALID_OPERATION, `a command of op ${c.op} and ${c.words} words`);
      if (spec?.answers) r.answer();
      return;
    }
    const a = this.args.at(r, c);
    const answers = spec!.answers || (spec!.data && a.i(spec!.args.length) === DATA_POINTER);
    let answer: ArrayLike<number> | void = undefined;
    try {
      answer = h.run.call(this, a, r, c, mem);
    } catch (err) {
      // WebGL threw (an argument of the wrong kind, a view too short): GL's error for a bad value.
      this.fail(GL_INVALID_VALUE, `${spec!.name}: ${(err as Error)?.message ?? err}`);
    } finally {
      if (answers) r.answer(answer ?? []);
    }
  }

  /** The command's arguments, one object for all (run() is never re-entered). */
  private readonly args = new Args();

  // --- the commands of words that do more than call WebGL (CommandSpec.special; dispatch.ts calls them) ----------

  glCreateProgram(name: number): void {
    this.create('P', name, this.gl.createProgram());
  }

  glCreateShader(name: number, type: number): void {
    this.create('S', name, this.gl.createShader(type));
  }

  glDeleteProgram(name: number): void {
    const o = this.forget('P', name);
    if (o) this.gl.deleteProgram(o);
  }

  glDeleteShader(name: number): void {
    const o = this.forget('S', name);
    if (o) this.gl.deleteShader(o);
  }

  glLinkProgram(name: number): void {
    const p = this.made('P', name);
    if (!p) return;
    this.gl.linkProgram(p);
    this.relinked(name);
  }

  glUseProgram(name: number): void {
    const p = this.made('P', name);
    if (p === undefined) return;
    this.gl.useProgram(p);
    this.program = name;
    this.uniforms = this.locations.get(name)?.list ?? [];
  }

  // The default framebuffer is the worker's (size()): name 0 binds it, and its buffers' names are an FBO's.
  glBindFramebuffer(target: number, name: number): void {
    this.gl.bindFramebuffer(target, this.object('F', name) ?? this.defaultFramebuffer);
  }

  glReadBuffer(src: number): void {
    this.gl.readBuffer(src === GL_BACK && this.boundDefault(GL_READ_FRAMEBUFFER) ? GL_COLOR_ATTACHMENT0 : src);
  }

  glFramebufferTexture2D(target: number, attachment: number, textarget: number, texture: number, level: number): void {
    if (this.boundDefault(target)) return this.fail(GL_INVALID_OPERATION, 'an attachment of the default framebuffer');
    this.gl.framebufferTexture2D(target, attachment, textarget, this.object('T', texture), level);
  }

  glFramebufferRenderbuffer(target: number, attachment: number, renderbuffertarget: number, renderbuffer: number): void {
    if (this.boundDefault(target)) return this.fail(GL_INVALID_OPERATION, 'an attachment of the default framebuffer');
    this.gl.framebufferRenderbuffer(target, attachment, renderbuffertarget, this.object('R', renderbuffer));
  }

  // --- the default framebuffer ---------------------------------------------------------------------

  /**
   * The default framebuffer as the process sees it: a framebuffer of the worker's, of the drawn surface's size and its
   * config's depth, stencil and samples, put on the canvas only by present() (eglSwapBuffers). A browser shows a
   * worker's canvas after any task that drew into it (Chromium), and clears it then: a frame whose commands came in two
   * tasks would be shown half drawn, and its second half drawn over nothing (Emscripten's OFFSCREEN_FRAMEBUFFER is
   * there for the same reason). Name 0 binds it; glGet* name it 0.
   */
  private back: { fb: WebGLFramebuffer; color: WebGLRenderbuffer; depth: WebGLRenderbuffer | null; width: number; height: number } | null = null;

  /** The default framebuffer now (null: the canvas's, a surfaceless context). */
  get defaultFramebuffer(): WebGLFramebuffer | null {
    return this.back?.fb ?? null;
  }

  /** The default framebuffer `width` × `height` from now on (its contents go if the size changes), of `config`. */
  size(width: number, height: number, config: { alpha: boolean; depth: boolean; stencil: boolean; samples: number }): void {
    const gl = this.gl;
    const b = this.back;
    if (b && b.width === width && b.height === height) return;
    const rb = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
    const samples = Math.min(config.samples, Number(gl.getParameter(gl.MAX_SAMPLES)) || 0);
    const storage = (r: WebGLRenderbuffer, format: number): void => {
      gl.bindRenderbuffer(gl.RENDERBUFFER, r);
      if (samples > 0) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height);
      else gl.renderbufferStorage(gl.RENDERBUFFER, format, width, height);
    };
    const depthFormat = config.depth && config.stencil ? gl.DEPTH24_STENCIL8 : config.depth ? gl.DEPTH_COMPONENT24 : gl.STENCIL_INDEX8;
    if (!b) {
      const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const fb = gl.createFramebuffer()!;
      const color = gl.createRenderbuffer()!;
      const depth = config.depth || config.stencil ? gl.createRenderbuffer() : null;
      storage(color, config.alpha ? gl.RGBA8 : gl.RGB8);
      if (depth) storage(depth, depthFormat);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
      if (depth) gl.framebufferRenderbuffer(gl.FRAMEBUFFER, config.depth && config.stencil ? gl.DEPTH_STENCIL_ATTACHMENT : config.depth ? gl.DEPTH_ATTACHMENT : gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, depth);
      // What the process had bound as 0 is this one now; what it had bound of its own stays.
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw ?? fb);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read ?? fb);
      this.back = { fb, color, depth, width, height };
    } else {
      storage(b.color, config.alpha ? gl.RGBA8 : gl.RGB8);
      if (b.depth) storage(b.depth, depthFormat);
      b.width = width;
      b.height = height;
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  }

  /** eglSwapBuffers: the default framebuffer onto the canvas (the process's state stays as it was). */
  present(): void {
    const b = this.back;
    if (!b) return;
    const gl = this.gl;
    const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const read = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    // A blit is cut by the scissor and dropped by rasterizer discard: neither for this one.
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    const discard = gl.isEnabled(gl.RASTERIZER_DISCARD);
    const mask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];
    if (scissor) gl.disable(gl.SCISSOR_TEST);
    if (discard) gl.disable(gl.RASTERIZER_DISCARD);
    gl.colorMask(true, true, true, true);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, b.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    // Chromium 153 clears a canvas's drawing buffer, once shown, when it is next drawn into, but a blit does not count:
    // from the third frame on, the blit was cleared away (the minimal prototype; docs/gui.md). A clear first does count.
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.blitFramebuffer(0, 0, b.width, b.height, 0, 0, b.width, b.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, read);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    if (discard) gl.enable(gl.RASTERIZER_DISCARD);
  }

  /** Whether `target`'s framebuffer is the default one (the worker's). */
  boundDefault(target: number): boolean {
    const gl = this.gl;
    const binding = target === gl.READ_FRAMEBUFFER ? gl.READ_FRAMEBUFFER_BINDING : gl.DRAW_FRAMEBUFFER_BINDING;
    return !!this.back && gl.getParameter(binding) === this.back.fb;
  }

  /** The object of `kind` named `name`, if there is one (none is made). */
  named(kind: Kind, name: number): GlObject | undefined {
    return this.objects[kind].get(name);
  }

  /** Program or shader `name` is `o` (glCreateProgram, glCreateShader). */
  create(kind: 'P' | 'S', name: number, o: GlObject | null): void {
    if (!o) return this.fail(GL_OUT_OF_MEMORY, 'WebGL made no object');
    this.objects[kind].set(name, o);
    this.names.set(o, name);
    if (kind === 'P') this.linked(name);
  }

  /** The process's number for uniform `name` of program `p` (-1: none). */
  uniformLocation(p: number, name: string): number {
    const prog = this.made('P', p);
    if (!prog) return -1;
    const loc = this.gl.getUniformLocation(prog, name);
    if (!loc) return -1;
    const t = this.locations.get(p)!;
    let n = t.byName.get(name);
    if (n === undefined) {
      n = t.list.push(loc);
      t.byName.set(name, n);
    } else t.list[n - 1] = loc;
    return n;
  }

  /** Program `p` was linked again: the locations given before name nothing now (GL: they may change). */
  relinked(p: number): void {
    const t = this.locations.get(p);
    if (!t) return;
    t.list.fill(null);
    t.byName.clear();
  }

  /** The worker's buffer for client array `index` (h5ClientArray). */
  clientArray(index: number): WebGLBuffer | null {
    let b = this.clientArrays.get(index);
    if (!b) {
      b = this.gl.createBuffer() ?? undefined;
      if (b) this.clientArrays.set(index, b);
    }
    return b ?? null;
  }

  /** The worker's buffer for client indices. */
  clientIndices(): WebGLBuffer | null {
    return (this.indices ??= this.gl.createBuffer());
  }

  /** Lets go of everything (the context is destroyed). */
  destroy(): void {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

type Special = (this: GlesContext, a: Args, r: RingReader, c: Command, mem: ProcessMemory) => ArrayLike<number> | void;

/** Deletes the names in the data of a glDelete* command. */
const deleter =
  (kind: Kind, method: 'deleteBuffer' | 'deleteFramebuffer' | 'deleteRenderbuffer' | 'deleteTexture' | 'deleteVertexArray'): Special =>
  function (a, r, c, mem) {
    const d = this.data(a, 0, r, c, mem);
    if (!d?.bytes) return;
    const names = new Int32Array(d.bytes.slice().buffer, 0, d.bytes.byteLength >> 2);
    for (const n of names) {
      const o = this.forget(kind, n >>> 0);
      if (o) (this.gl[method] as (o: GlObject) => void)(o);
    }
  };

/**
 * Draws with indices: from the element array buffer (no data after argument `n`: at the offset, argument `offset`),
 * or from the process (into a buffer of the worker's, bound for the draw and unbound after); `draw` makes the call.
 */
function withIndices(this: GlesContext, a: Args, n: number, offset: number, r: RingReader, c: Command, mem: ProcessMemory, draw: (offset: number) => void): void {
  const d = this.data(a, n, r, c, mem);
  if (d === undefined) return;
  if (!d.bytes) return draw(a.i(offset));
  const gl = this.gl;
  const before = gl.getParameter(GL_ELEMENT_ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
  gl.bindBuffer(GL_ELEMENT_ARRAY_BUFFER, this.clientIndices());
  gl.bufferData(GL_ELEMENT_ARRAY_BUFFER, d.bytes, GL_STREAM_DRAW);
  draw(0);
  gl.bindBuffer(GL_ELEMENT_ARRAY_BUFFER, before);
}

/** glGet-like: `values` written at the pointer in argument `p` as `type` (GET_*) says; answers how many (none: GL_INVALID_ENUM). */
function written(this: GlesContext, a: Args, mem: ProcessMemory, type: number, p: number, values: number[] | null): number[] {
  if (values === null) {
    this.fail(GL_INVALID_ENUM);
    return [0];
  }
  return [this.putWords(mem, a.u(p), values, type) ? values.length : 0];
}

const SPECIAL: Record<string, Special> = {
  glBindAttribLocation(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const name = this.text(a, 2, r, c, mem);
    if (p && name !== undefined) this.gl.bindAttribLocation(p, a.u(1), name);
  },
  glBufferData(a, r, c, mem) {
    const d = this.data(a, 3, r, c, mem);
    if (d === undefined) return;
    if (d.bytes) this.gl.bufferData(a.u(0), d.bytes, a.u(2));
    else this.gl.bufferData(a.u(0), a.i(1), a.u(2));
  },
  glBufferSubData(a, r, c, mem) {
    const d = this.data(a, 2, r, c, mem);
    if (d?.bytes) this.gl.bufferSubData(a.u(0), a.i(1), d.bytes);
  },
  glCheckFramebufferStatus(a) {
    return [this.gl.checkFramebufferStatus(a.u(0))];
  },
  glCompressedTexImage2D(a, r, c, mem) {
    const d = this.data(a, 6, r, c, mem);
    if (d?.bytes) this.gl.compressedTexImage2D(a.u(0), a.i(1), a.u(2), a.i(3), a.i(4), a.i(5), d.bytes);
  },
  glCompressedTexSubImage2D(a, r, c, mem) {
    const d = this.data(a, 7, r, c, mem);
    if (d?.bytes) this.gl.compressedTexSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), d.bytes);
  },
  glDeleteBuffers: deleter('B', 'deleteBuffer'),
  glDeleteFramebuffers: deleter('F', 'deleteFramebuffer'),
  glDeleteRenderbuffers: deleter('R', 'deleteRenderbuffer'),
  glDeleteTextures: deleter('T', 'deleteTexture'),
  glDeleteVertexArrays: deleter('V', 'deleteVertexArray'),
  glDrawElements(a, r, c, mem) {
    withIndices.call(this, a, 4, 3, r, c, mem, (offset) => this.gl.drawElements(a.u(0), a.i(1), a.u(2), offset));
  },
  glDrawElementsInstanced(a, r, c, mem) {
    // (mode, count, type, offset, instances): the offset is argument 3, as withIndices takes it before the data.
    const n = a.i(4);
    withIndices.call(this, a, 5, 3, r, c, mem, (offset) => this.gl.drawElementsInstanced(a.u(0), a.i(1), a.u(2), offset, n));
  },
  glDrawRangeElements(a, r, c, mem) {
    withIndices.call(this, a, 6, 5, r, c, mem, (offset) => this.gl.drawRangeElements(a.u(0), a.u(1), a.u(2), a.i(3), a.u(4), offset));
  },
  glGetActiveAttrib(a, _r, _c, mem) {
    return active.call(this, a, mem, 'attrib');
  },
  glGetActiveUniform(a, _r, _c, mem) {
    return active.call(this, a, mem, 'uniform');
  },
  glGetAttachedShaders(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    const names = p ? (this.gl.getAttachedShaders(p) ?? []).map((s) => this.values(s)![0]).slice(0, Math.max(0, a.i(1))) : [];
    if (a.u(2)) this.putWords(mem, a.u(2), [names.length], GET_INTEGER);
    if (names.length) this.putWords(mem, a.u(3), names, GET_INTEGER);
    return [names.length];
  },
  glGetAttribLocation(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const name = this.text(a, 1, r, c, mem);
    return [p && name !== undefined ? this.gl.getAttribLocation(p, name) : -1];
  },
  glGet(a, _r, _c, mem) {
    return written.call(this, a, mem, a.i(1), 2, this.parameter(a.u(0)));
  },
  glGetBufferParameteriv(a, _r, _c, mem) {
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(this.gl.getBufferParameter(a.u(0), a.u(1))));
  },
  glGetError() {
    return [this.getError()];
  },
  glGetFramebufferAttachmentParameteriv(a, _r, _c, mem) {
    return written.call(this, a, mem, GET_INTEGER, 3, this.values(this.gl.getFramebufferAttachmentParameter(a.u(0), a.u(1), a.u(2))));
  },
  glGetProgramiv(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    if (!p) return [0];
    const gl = this.gl;
    const pname = a.u(1);
    let v: unknown;
    if (pname === GL_INFO_LOG_LENGTH) v = byteLength(gl.getProgramInfoLog(p));
    else if (pname === GL_ACTIVE_UNIFORM_MAX_LENGTH || pname === GL_ACTIVE_ATTRIBUTE_MAX_LENGTH) {
      const uniforms = pname === GL_ACTIVE_UNIFORM_MAX_LENGTH;
      const n = gl.getProgramParameter(p, uniforms ? gl.ACTIVE_UNIFORMS : gl.ACTIVE_ATTRIBUTES) as number;
      let max = 0;
      for (let i = 0; i < n; i++) max = Math.max(max, byteLength((uniforms ? gl.getActiveUniform(p, i) : gl.getActiveAttrib(p, i))?.name ?? '') + 1);
      v = max;
    } else if (pname === GL_ACTIVE_UNIFORM_BLOCK_MAX_NAME_LENGTH) {
      const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORM_BLOCKS) as number;
      let max = 0;
      for (let i = 0; i < n; i++) max = Math.max(max, byteLength(gl.getActiveUniformBlockName(p, i) ?? '') + 1);
      v = max;
    } else v = gl.getProgramParameter(p, pname);
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(v));
  },
  glGetProgramInfoLog(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    return [this.putText(mem, p ? (this.gl.getProgramInfoLog(p) ?? '') : '', a.i(1), a.u(2), a.u(3))];
  },
  glGetRenderbufferParameteriv(a, _r, _c, mem) {
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(this.gl.getRenderbufferParameter(a.u(0), a.u(1))));
  },
  glGetShaderiv(a, _r, _c, mem) {
    const s = this.made('S', a.u(0));
    if (!s) return [0];
    const pname = a.u(1);
    const gl = this.gl;
    const v = pname === GL_INFO_LOG_LENGTH ? byteLength(gl.getShaderInfoLog(s)) : pname === GL_SHADER_SOURCE_LENGTH ? byteLength(gl.getShaderSource(s)) : gl.getShaderParameter(s, pname);
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(v));
  },
  glGetShaderInfoLog(a, _r, _c, mem) {
    const s = this.made('S', a.u(0));
    return [this.putText(mem, s ? (this.gl.getShaderInfoLog(s) ?? '') : '', a.i(1), a.u(2), a.u(3))];
  },
  glGetShaderSource(a, _r, _c, mem) {
    const s = this.made('S', a.u(0));
    return [this.putText(mem, s ? (this.gl.getShaderSource(s) ?? '') : '', a.i(1), a.u(2), a.u(3))];
  },
  glGetShaderPrecisionFormat(a, _r, _c, mem) {
    const f = this.gl.getShaderPrecisionFormat(a.u(0), a.u(1));
    if (!f) return [0];
    this.putWords(mem, a.u(2), [f.rangeMin, f.rangeMax], GET_INTEGER);
    this.putWords(mem, a.u(3), [f.precision], GET_INTEGER);
    return [1];
  },
  glGetTexParameter(a, _r, _c, mem) {
    return written.call(this, a, mem, a.i(2), 3, this.values(this.gl.getTexParameter(a.u(0), a.u(1))));
  },
  glGetUniform(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    const l = p ? this.location(a.i(1), a.u(0)) : null;
    if (!p || !l) return [0];
    return written.call(this, a, mem, a.i(2), 3, this.values(this.gl.getUniform(p, l)));
  },
  glGetUniformLocation(a, r, c, mem) {
    const name = this.text(a, 1, r, c, mem);
    return [name === undefined ? -1 : this.uniformLocation(a.u(0), name)];
  },
  glGetUniformBlockIndex(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const name = this.text(a, 1, r, c, mem);
    return [p && name !== undefined ? this.gl.getUniformBlockIndex(p, name) : -1];
  },
  glGetVertexAttrib(a, _r, _c, mem) {
    return written.call(this, a, mem, a.i(2), 3, this.values(this.gl.getVertexAttrib(a.u(0), a.u(1))));
  },
  glIs(a) {
    const kind = (['', 'B', 'F', 'P', 'R', 'S', 'T', 'V'] as const)[a.i(0)];
    const o = kind && this.named(kind, a.u(1));
    if (!o) return [0];
    const gl = this.gl;
    const is: Record<number, (o: GlObject) => boolean> = {
      [IS_BUFFER]: (o) => gl.isBuffer(o),
      [IS_FRAMEBUFFER]: (o) => gl.isFramebuffer(o),
      [IS_PROGRAM]: (o) => gl.isProgram(o),
      [IS_RENDERBUFFER]: (o) => gl.isRenderbuffer(o),
      [IS_SHADER]: (o) => gl.isShader(o),
      [IS_TEXTURE]: (o) => gl.isTexture(o),
      [IS_VERTEX_ARRAY]: (o) => gl.isVertexArray(o),
    };
    return [is[a.i(0)](o) ? 1 : 0];
  },
  glReadPixels(a, _r, _c, mem) {
    const out = mem.bytes(a.u(6), a.u(7));
    if (!out) {
      this.fail(GL_INVALID_VALUE, `glReadPixels: ${a.u(7)} bytes at ${a.u(6)} are outside the process's memory`);
      return [0];
    }
    const view = typed(a.u(5), out);
    this.gl.readPixels(a.i(0), a.i(1), a.i(2), a.i(3), a.u(4), a.u(5), view);
    // Not aligned for its type: read into a copy, which goes where it was asked for.
    if (view.buffer !== out.buffer) out.set(new Uint8Array(view.buffer, view.byteOffset, Math.min(view.byteLength, out.byteLength)));
    return [1];
  },
  glShaderSource(a, r, c, mem) {
    const s = this.made('S', a.u(0));
    const d = this.data(a, 1, r, c, mem);
    if (s && d) this.gl.shaderSource(s, new TextDecoder().decode((d.bytes ?? new Uint8Array()).slice()));
  },
  glTexImage2D(a, r, c, mem) {
    const d = this.data(a, 8, r, c, mem);
    if (d === undefined) return;
    const type = a.u(7);
    this.gl.texImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, d.bytes && typed(type, d.bytes));
  },
  glTexSubImage2D(a, r, c, mem) {
    const d = this.data(a, 8, r, c, mem);
    if (!d?.bytes) return d && this.fail(GL_INVALID_VALUE, 'glTexSubImage2D without pixels');
    const type = a.u(7);
    this.gl.texSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, typed(type, d.bytes));
  },
  glUniformv(a, r, c, mem) {
    const kind = a.i(0);
    const d = this.data(a, 4, r, c, mem);
    if (!(kind >= 0 && kind < UNIFORM_KINDS.length) || !d?.bytes) return;
    const loc = this.location(a.i(1));
    if (loc) uniformv(this.gl, kind, loc, a.i(3) !== 0, d.bytes);
  },
  glClearBufferfv(a, r, c, mem) {
    const d = this.data(a, 2, r, c, mem);
    if (d?.bytes) this.gl.clearBufferfv(a.u(0), a.i(1), new Float32Array(d.bytes.slice().buffer));
  },
  glClearBufferiv(a, r, c, mem) {
    const d = this.data(a, 2, r, c, mem);
    if (d?.bytes) this.gl.clearBufferiv(a.u(0), a.i(1), new Int32Array(d.bytes.slice().buffer));
  },
  glClearBufferuiv(a, r, c, mem) {
    const d = this.data(a, 2, r, c, mem);
    if (d?.bytes) this.gl.clearBufferuiv(a.u(0), a.i(1), new Uint32Array(d.bytes.slice().buffer));
  },
  h5ClientArray(a, r, c, mem) {
    const d = this.data(a, 5, r, c, mem);
    if (!d?.bytes) return;
    const gl = this.gl;
    const before = gl.getParameter(GL_ARRAY_BUFFER_BINDING) as WebGLBuffer | null;
    gl.bindBuffer(GL_ARRAY_BUFFER, this.clientArray(a.u(0)));
    gl.bufferData(GL_ARRAY_BUFFER, d.bytes, GL_STREAM_DRAW);
    gl.vertexAttribPointer(a.u(0), a.i(1), a.u(2), a.i(3) !== 0, a.i(4), 0);
    gl.bindBuffer(GL_ARRAY_BUFFER, before);
  },
  h5String(a, _r, _c, mem) {
    const s = this.string(a.i(0));
    if (s === null) {
      this.fail(GL_INVALID_ENUM);
      return [-1];
    }
    // The whole string (room is what the process has for it, its NUL included): the process asks again with more room.
    const bytes = new TextEncoder().encode(s);
    if (bytes.byteLength + 1 <= a.i(2)) this.putText(mem, s, a.i(2), 0, a.u(1));
    return [bytes.byteLength];
  },
  glDrawBuffers(a, r, c, mem) {
    const d = this.data(a, 0, r, c, mem);
    if (!d?.bytes) return;
    const bufs = Array.from(new Uint32Array(d.bytes.slice().buffer));
    this.gl.drawBuffers(this.boundDefault(GL_DRAW_FRAMEBUFFER) ? bufs.map((b) => (b === GL_BACK ? GL_COLOR_ATTACHMENT0 : b)) : bufs);
  },
  glInvalidateFramebuffer(a, r, c, mem) {
    const d = this.data(a, 1, r, c, mem);
    if (!d?.bytes) return;
    const target = a.u(0);
    const of = this.boundDefault(target) ? DEFAULT_ATTACHMENTS : null;
    this.gl.invalidateFramebuffer(target, Array.from(new Uint32Array(d.bytes.slice().buffer), (x) => of?.[x] ?? x));
  },
};

/** A command's handler of SPECIAL. */
interface Handler {
  spec: CommandSpec;
  run: Special;
}

/** The handlers of the GL commands with data or an answer, by op, and of the worker's own that need its GL. */
const HANDLERS: readonly (Handler | undefined)[] = COMMANDS.filter((s): s is CommandSpec => !!s && ((isGl(s.op) && !isPlain(s)) || s.name === 'h5ClientArray' || s.name === 'h5String')).reduce<Handler[]>((t, spec) => {
  if (!SPECIAL[spec.name]) throw new Error(`gles.ts: no handler for ${spec.name}`);
  t[spec.op] = { spec, run: SPECIAL[spec.name] };
  return t;
}, []);
/** By op: how many argument words a command that dispatch() carries out has; -1 (or nothing) for the rest. */
const PLAIN_WORDS = COMMANDS.reduce((t, s) => (s && isGl(s.op) && isPlain(s) ? ((t[s.op] = s.args.length), t) : t), new Int8Array(COMMANDS.length).fill(-1));

/** glUniform*v of UNIFORM_KINDS' `kind`, the values in `bytes` (a view where they are aligned). */
function uniformv(gl: WebGL2RenderingContext, kind: number, loc: WebGLUniformLocation, transpose: boolean, bytes: Uint8Array): void {
  switch (kind) {
    case 0:
      return gl.uniform1fv(loc, typed(GL_FLOAT, bytes) as Float32Array);
    case 1:
      return gl.uniform2fv(loc, typed(GL_FLOAT, bytes) as Float32Array);
    case 2:
      return gl.uniform3fv(loc, typed(GL_FLOAT, bytes) as Float32Array);
    case 3:
      return gl.uniform4fv(loc, typed(GL_FLOAT, bytes) as Float32Array);
    case 4:
      return gl.uniform1iv(loc, typed(GL_INT, bytes) as Int32Array);
    case 5:
      return gl.uniform2iv(loc, typed(GL_INT, bytes) as Int32Array);
    case 6:
      return gl.uniform3iv(loc, typed(GL_INT, bytes) as Int32Array);
    case 7:
      return gl.uniform4iv(loc, typed(GL_INT, bytes) as Int32Array);
    case 8:
      return gl.uniformMatrix2fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 9:
      return gl.uniformMatrix3fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 10:
      return gl.uniformMatrix4fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 11:
      return gl.uniform1uiv(loc, typed(GL_UNSIGNED_INT, bytes) as Uint32Array);
    case 12:
      return gl.uniform2uiv(loc, typed(GL_UNSIGNED_INT, bytes) as Uint32Array);
    case 13:
      return gl.uniform3uiv(loc, typed(GL_UNSIGNED_INT, bytes) as Uint32Array);
    case 14:
      return gl.uniform4uiv(loc, typed(GL_UNSIGNED_INT, bytes) as Uint32Array);
  }
}

/** glGetActiveAttrib, glGetActiveUniform: (program, index, room, length, size, type, name pointers). */
function active(this: GlesContext, a: Args, mem: ProcessMemory, what: 'attrib' | 'uniform'): number[] {
  const p = this.made('P', a.u(0));
  const info = p ? (what === 'attrib' ? this.gl.getActiveAttrib(p, a.u(1)) : this.gl.getActiveUniform(p, a.u(1))) : null;
  if (!info) {
    if (p) this.fail(GL_INVALID_VALUE);
    return [0];
  }
  this.putText(mem, info.name, a.i(2), a.u(3), a.u(6));
  if (a.u(4)) this.putWords(mem, a.u(4), [info.size], GET_INTEGER);
  if (a.u(5)) this.putWords(mem, a.u(5), [info.type], GET_INTEGER);
  return [1];
}

/** A string's length in UTF-8 with its NUL, as GL's *_LENGTH queries give it (0 for none). */
function byteLength(s: string | null): number {
  return s ? new TextEncoder().encode(s).byteLength + 1 : 0;
}
