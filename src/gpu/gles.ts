// OpenGL ES on WebGL, in the GPU worker (docs/gui.md OpenGL ES → WebGL 2 桥与命令环): carries out the GL commands of a ring (commands.ts)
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
  DATA_OFFSET,
  DATA_POINTER,
  GET_BOOLEAN,
  GET_FLOAT,
  GET_INTEGER,
  GET_INTEGER64,
  IS_BUFFER,
  IS_FRAMEBUFFER,
  IS_PROGRAM,
  IS_QUERY,
  IS_RENDERBUFFER,
  IS_SAMPLER,
  IS_SHADER,
  IS_SYNC,
  IS_TEXTURE,
  IS_TRANSFORM_FEEDBACK,
  IS_VERTEX_ARRAY,
  OPS,
  STRING_EXTENSIONS,
  STRING_GLSL,
  STRING_RENDERER,
  STRING_VENDOR,
  STRING_VERSION,
  SNAPSHOT,
  UNIFORM_KINDS,
  isPlain,
  type CommandSpec,
} from './commands.ts';
import { dispatch } from './dispatch.ts';
import { isRingError, RingError, type Command, type RingReader } from './ring.ts';

/** The process's memory, as the worker reads and writes it: a view of [ptr, ptr + len), taken again if it grew; null if it is not all there. */
export interface ProcessMemory {
  bytes(ptr: number, len: number): Uint8Array | null;
}

/**
 * The colour buffer of a frame a window surface showed (present()): the default framebuffer's colour buffer of that frame,
 * kept until the surface's next swap, when it becomes the default framebuffer's again.
 */
export interface FrontBuffer {
  color: WebGLRenderbuffer;
  width: number;
  height: number;
  alpha: boolean;
  samples: number;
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
const GL_UNIFORM_BLOCK_NAME_LENGTH = 0x8a41;
const GL_PROGRAM_BINARY_LENGTH = 0x8741;
const GL_PROGRAM_BINARY_RETRIEVABLE_HINT = 0x8257;
const GL_SAMPLES = 0x80a9;
const GL_NUM_SAMPLE_COUNTS = 0x9380;
const GL_BUFFER_SIZE = 0x8764;
/** Queries and syncs. */
const GL_QUERY_RESULT = 0x8866;
const GL_QUERY_RESULT_AVAILABLE = 0x8867;
const GL_SYNC_STATUS = 0x9114;
const GL_SIGNALED = 0x9119;
const GL_SYNC_FLUSH_COMMANDS_BIT = 1;
const GL_ALREADY_SIGNALED = 0x911a;
const GL_TIMEOUT_EXPIRED = 0x911b;
const GL_CONDITION_SATISFIED = 0x911c;
const GL_WAIT_FAILED = 0x911d;
/** WebGL's GL_TIMEOUT_IGNORED (a GLint64 there). */
const TIMEOUT_IGNORED = -1;
/**
 * The pnames of bindings: WebGL answers null for "nothing bound", as it does for a pname it has not; GL answers 0.
 * The indexed ones (glGetIntegeri_v) are GL_UNIFORM_BUFFER_BINDING and GL_TRANSFORM_FEEDBACK_BUFFER_BINDING.
 */
const BINDINGS = new Set([
  0x8894, 0x8895, 0x8b8d, 0x8ca6, 0x8ca7, 0x8caa, 0x8069, 0x8514, 0x806a, 0x8c1d, 0x8919, 0x85b5, 0x8f36, 0x8f37, 0x88ed, 0x88ef, 0x8e25, 0x8c8f, 0x8a28,
]);
/**
 * The capabilities (glEnable's), whose glGet is WebGL's isEnabled: Chromium and Firefox answer that at once, and
 * getParameter of them in 75–140 µs (they ask their GPU process).
 */
const CAPABILITIES = new Set([0x0be2, 0x0b44, 0x0b71, 0x0b90, 0x0c11, 0x0bd0, 0x8037, 0x8c89, 0x809e, 0x80a0]);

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
  ['WEBGL_compressed_texture_etc1', 'GL_OES_compressed_ETC1_RGB8_texture'],
  // ETC2 and EAC are OpenGL ES 3.0's own (no name): WebGL takes them only with this on, where the browser has it.
  ['WEBGL_compressed_texture_etc', ''],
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

/** What the worker's contexts did, for measuring (worker.ts shows it): the snapshots the library asked for (h5Snapshot). */
export const stats = { snapshots: 0 };

/** A context says why a call failed this many times at most (each reason once). */
const MAX_WARNINGS = 32;

type Kind = 'B' | 'T' | 'P' | 'S' | 'F' | 'R' | 'V' | 'M' | 'Q' | 'X' | 'Y';
type GlObject = WebGLBuffer | WebGLTexture | WebGLProgram | WebGLShader | WebGLFramebuffer | WebGLRenderbuffer | WebGLVertexArrayObject | WebGLSampler | WebGLQuery | WebGLTransformFeedback | WebGLSync;
/** The kinds GL makes when a name the library gave is first used (bound): how WebGL makes one. Programs, shaders and syncs are made by commands. */
const MAKE: Partial<Record<Kind, (gl: WebGL2RenderingContext) => GlObject | null>> = {
  B: (gl) => gl.createBuffer(),
  T: (gl) => gl.createTexture(),
  F: (gl) => gl.createFramebuffer(),
  R: (gl) => gl.createRenderbuffer(),
  V: (gl) => gl.createVertexArray(),
  M: (gl) => gl.createSampler(),
  Q: (gl) => gl.createQuery(),
  X: (gl) => gl.createTransformFeedback(),
};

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
  private readonly objects: Record<Kind, Map<number, GlObject>> = { B: new Map(), T: new Map(), P: new Map(), S: new Map(), F: new Map(), R: new Map(), V: new Map(), M: new Map(), Q: new Map(), X: new Map(), Y: new Map() };
  private readonly names = new WeakMap<GlObject, number>();
  private readonly locations = new Map<number, Locations>();
  /** Programs given GL_PROGRAM_BINARY_RETRIEVABLE_HINT (glProgramParameteri), which WebGL does not keep. */
  readonly retrievable = new Set<number>();
  /**
   * serve() stopped for the browser (a fence or a query's result is ready only once the worker has let it have a
   * turn): the worker lets it, then serves again. Since when a glClientWaitSync waits, and what it is to answer.
   */
  waiting = false;
  private waitSince: number | null = null;
  waitResult = 0;
  private readonly now: () => number;
  /** The program in use (glUseProgram), and its locations: the ones glUniform* name. */
  private program = 0;
  private uniforms: (WebGLUniformLocation | null)[] = [];
  /** Buffers of the worker's for client arrays, by attribute; and for client indices. */
  private readonly clientArrays = new Map<number, WebGLBuffer>();
  private indices: WebGLBuffer | null = null;
  /** The extensions glGetString(GL_EXTENSIONS) names. */
  readonly extensions: string[];
  /** SNAPSHOT's limits, once read: a context's do not change. */
  readonly limits = new Map<number, number[]>();
  /** Where to say what went wrong (once per kind of thing). */
  private readonly log: (message: string) => void;
  private readonly warned = new Set<string>();

  constructor(gl: WebGL2RenderingContext, log: (message: string) => void = () => {}, now: () => number = () => performance.now()) {
    this.gl = gl;
    this.log = log;
    this.now = now;
    const have = new Set(gl.getSupportedExtensions() ?? []);
    this.extensions = [...EXTENSIONS.filter(([w]) => have.has(w) && gl.getExtension(w)).map(([, es]) => es).filter(Boolean), ...CORE_EXTENSIONS];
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
    const make = MAKE[kind];
    if (make) {
      o = make(this.gl) ?? undefined;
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
  data(a: Args, n: number, r: RingReader, c: Command, mem: ProcessMemory): { bytes: Uint8Array | null; byPointer: boolean; offset?: number; length?: number } | undefined {
    const how = a.i(n);
    if (how === DATA_NONE) return { bytes: null, byPointer: false };
    // At an offset in the bound pixel unpack (or pack) buffer: WebGL's calls that take one.
    if (how === DATA_OFFSET) return { bytes: null, byPointer: false, offset: a.u(n + 1), length: a.u(n + 2) };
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

  /** Strings in the data after `n` arguments, each NUL-ended. */
  strings(a: Args, n: number, r: RingReader, c: Command, mem: ProcessMemory): string[] | undefined {
    const d = this.data(a, n, r, c, mem);
    if (!d?.bytes) return undefined;
    const all = new TextDecoder().decode(d.bytes.slice());
    return all.endsWith('\0') ? all.slice(0, -1).split('\0') : all.split('\0');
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
    const size = type === GET_BOOLEAN ? 1 : type === GET_INTEGER64 ? 8 : 4;
    const out = mem.bytes(ptr, values.length * size);
    if (!out) {
      this.fail(GL_INVALID_VALUE, `room for ${values.length} values at ${ptr} is outside the process's memory`);
      return false;
    }
    const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let i = 0; i < values.length; i++) {
      const v = Number(values[i]);
      if (type === GET_BOOLEAN) dv.setUint8(i, v ? 1 : 0);
      else if (type === GET_INTEGER64) dv.setBigInt64(i * 8, BigInt(Math.round(Number.isFinite(v) ? v : 0)), true);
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
    if (CAPABILITIES.has(pname)) return [gl.isEnabled(pname) ? 1 : 0];
    const v = gl.getParameter(pname);
    return v === null && BINDINGS.has(pname) ? [0] : this.values(v);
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
  serve(r: RingReader, mem: ProcessMemory, deadline = Infinity): Command | null {
    const gl = this.gl;
    const { i32, f32 } = r;
    this.waiting = false;
    if (r.lost) return null;
    let steps = 0;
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
            if ((++steps & 15) === 0) {
              if (r.lost) return null;
              if (deadline !== Infinity && this.now() >= deadline) {
                this.waiting = true;
                return null;
              }
            }
          } else if (isGl(op) && COMMANDS[op]) {
            // One that waits for the browser and cannot be carried out yet: it stays, read again after its turn.
            if (WAITS[op] && c.words >= 3 && !this.ready(op, i32, c.at)) {
              this.waiting = true;
              return null;
            }
            r.advance(c);
            this.run(c, r, mem);
            // It answered "not yet" (a fence not signalled, a result not available): the browser goes on before another.
            if (this.waiting || r.lost) return null;
            if (deadline !== Infinity && this.now() >= deadline) {
              this.waiting = true;
              return null;
            }
          } else return c;
        }
        return null;
      } catch (err) {
        if (isRingError(err)) throw err;
        this.fail(GL_INVALID_VALUE, `${COMMANDS[c!.op]!.name}: ${(err as Error)?.message ?? err}`);
        if (r.lost) return null;
        if (deadline !== Infinity && this.now() >= deadline) {
          this.waiting = true;
          return null;
        }
      }
    }
  }

  /**
   * Whether command `op` of WAITS (its words from `at` of `i32`) can be carried out now: WebGL's fences and queries
   * have their results only once the browser has had a turn (WebGL 2 §5), so GL's waits for them end a batch.
   */
  private ready(op: number, i32: Int32Array, at: number): boolean {
    try {
      return this.readyNow(op, i32, at);
    } catch {
      // WebGL threw: the command is carried out now, and ends in the GL error its handler finds.
      return true;
    }
  }

  private readyNow(op: number, i32: Int32Array, at: number): boolean {
    const gl = this.gl;
    if (op === OPS.glGetQueryObjectuiv) {
      const q = this.objects.Q.get(i32[at] >>> 0);
      return i32[at + 1] >>> 0 !== GL_QUERY_RESULT || !q || gl.getQueryParameter(q, GL_QUERY_RESULT_AVAILABLE) !== false;
    }
    // glClientWaitSync(sync, flags, timeout in ns: low, high): what it answers is worked out here.
    const sync = this.objects.Y.get(i32[at] >>> 0);
    if (!sync || (i32[at + 1] & ~GL_SYNC_FLUSH_COMMANDS_BIT) !== 0) return true;
    // Flushed whether or not it was asked (GL lets it): a fence of WebGL's not flushed may never be signalled.
    if (this.waitSince === null) gl.flush();
    const status = gl.clientWaitSync(sync, 0, 0);
    if (status !== GL_TIMEOUT_EXPIRED) {
      this.waitResult = this.waitSince !== null && status === GL_ALREADY_SIGNALED ? GL_CONDITION_SATISFIED : status;
      this.waitSince = null;
      return true;
    }
    const ms = ((i32[at + 2] >>> 0) + (i32[at + 3] >>> 0) * 2 ** 32) / 1e6;
    const now = this.now();
    this.waitSince ??= now;
    if (now - this.waitSince < ms) return false;
    this.waitResult = GL_TIMEOUT_EXPIRED;
    this.waitSince = null;
    return true;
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

  glFramebufferTextureLayer(target: number, attachment: number, texture: number, level: number, layer: number): void {
    if (this.boundDefault(target)) return this.fail(GL_INVALID_OPERATION, 'an attachment of the default framebuffer');
    this.gl.framebufferTextureLayer(target, attachment, this.object('T', texture), level, layer);
  }

  // Syncs: the library names each fence; a name of none is GL_INVALID_VALUE.
  glFenceSync(name: number, condition: number, flags: number): void {
    const s = this.gl.fenceSync(condition, flags);
    if (!s) return;
    this.objects.Y.set(name, s);
    this.names.set(s, name);
  }

  glDeleteSync(name: number): void {
    const s = this.forget('Y', name) as WebGLSync | undefined;
    if (s) this.gl.deleteSync(s);
    else if (name) this.fail(GL_INVALID_VALUE, `no sync ${name}`);
  }

  glWaitSync(name: number, flags: number): void {
    const s = this.objects.Y.get(name) as WebGLSync | undefined;
    if (!s) return this.fail(GL_INVALID_VALUE, `no sync ${name}`);
    this.gl.waitSync(s, flags, TIMEOUT_IGNORED);
  }

  /** Only GL_PROGRAM_BINARY_RETRIEVABLE_HINT, which is kept for glGetProgramiv (WebGL has no program binaries). */
  glProgramParameteri(name: number, pname: number, value: number): void {
    if (!this.made('P', name)) return;
    if (pname !== GL_PROGRAM_BINARY_RETRIEVABLE_HINT) return this.fail(GL_INVALID_ENUM);
    if (value !== 0 && value !== 1) return this.fail(GL_INVALID_VALUE);
    if (value) this.retrievable.add(name);
    else this.retrievable.delete(name);
  }

  /** glReadPixels into the bound pixel pack buffer, at `offset` in it. */
  h5ReadPixelsToBuffer(x: number, y: number, width: number, height: number, format: number, type: number, offset: number): void {
    this.gl.readPixels(x, y, width, height, format, type, offset);
  }

  // --- the default framebuffer ---------------------------------------------------------------------

  /**
   * The default framebuffer as the process sees it: a framebuffer of the worker's, of the drawn surface's size and its
   * config's depth, stencil and samples, put on the canvas only by present() (eglSwapBuffers). A browser shows a
   * worker's canvas after any task that drew into it (Chromium), and clears it then: a frame whose commands came in two
   * tasks would be shown half drawn, and its second half drawn over nothing (Emscripten's OFFSCREEN_FRAMEBUFFER is
   * there for the same reason). Name 0 binds it; glGet* name it 0.
   */
  private back: { fb: WebGLFramebuffer; color: WebGLRenderbuffer; depth: WebGLRenderbuffer | null; width: number; height: number; alpha: boolean; samples: number } | null = null;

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
      this.back = { fb, color, depth, width, height, alpha: config.alpha, samples };
    } else {
      storage(b.color, config.alpha ? gl.RGBA8 : gl.RGB8);
      if (b.depth) storage(b.depth, depthFormat);
      b.width = width;
      b.height = height;
      b.alpha = config.alpha;
      b.samples = samples;
    }
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
  }

  /**
   * eglSwapBuffers: the default framebuffer onto the canvas (the process's state stays as it was). Its colour buffer then
   * stays as it is, the frame shown (what is returned; screenshot() reads it), and `next` (that surface's previous one, or a
   * new one) becomes the default framebuffer's: no copy more than the canvas's, and EGL_BUFFER_DESTROYED allows it.
   */
  present(next: FrontBuffer | null): FrontBuffer | null {
    const b = this.back;
    const gl = this.gl;
    if (!b || gl.isContextLost?.()) return null;
    const color = next?.color ?? gl.createRenderbuffer()!;
    if (!next || next.width !== b.width || next.height !== b.height || next.alpha !== b.alpha || next.samples !== b.samples) {
      const rb = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
      gl.bindRenderbuffer(gl.RENDERBUFFER, color);
      const format = b.alpha ? gl.RGBA8 : gl.RGB8;
      if (b.samples > 0) gl.renderbufferStorageMultisample(gl.RENDERBUFFER, b.samples, format, b.width, b.height);
      else gl.renderbufferStorage(gl.RENDERBUFFER, format, b.width, b.height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    }
    const shown: FrontBuffer = { color: b.color, width: b.width, height: b.height, alpha: b.alpha, samples: b.samples };
    // Chromium 153 clears a canvas's drawing buffer, once shown, when it is next drawn into, but a blit does not count:
    // from the third frame on, the blit was cleared away (the minimal prototype; docs/gui.md). A clear first does count.
    this.blitting(b.fb, null, b.width, b.height, () => gl.clear(gl.COLOR_BUFFER_BIT), () => {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, b.fb);
      gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    });
    b.color = color;
    return shown;
  }

  /** `read` with a single-sampled framebuffer of `front`'s frame bound to READ_FRAMEBUFFER (made for it, then deleted). */
  readFront<T>(front: FrontBuffer, read: (fb: WebGLFramebuffer) => T): T {
    const gl = this.gl;
    const draw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const fb = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, front.color);
    let resolved: { fb: WebGLFramebuffer; color: WebGLRenderbuffer } | null = null;
    if (front.samples > 0) {
      // A multisampled buffer is read once resolved into a single-sampled one.
      const rb = gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null;
      resolved = { fb: gl.createFramebuffer()!, color: gl.createRenderbuffer()! };
      gl.bindRenderbuffer(gl.RENDERBUFFER, resolved.color);
      gl.renderbufferStorage(gl.RENDERBUFFER, front.alpha ? gl.RGBA8 : gl.RGB8, front.width, front.height);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, resolved.fb);
      gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, resolved.color);
      this.blitting(fb, resolved.fb, front.width, front.height);
    }
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, draw);
    try {
      return read(resolved?.fb ?? fb);
    } finally {
      gl.deleteFramebuffer(fb);
      if (resolved) {
        gl.deleteFramebuffer(resolved.fb);
        gl.deleteRenderbuffer(resolved.color);
      }
    }
  }

  /** Frees a window surface's front buffer (its surface or the surface's context gone). */
  deleteFront(front: FrontBuffer): void {
    if (!this.gl.isContextLost?.()) this.gl.deleteRenderbuffer(front.color);
  }

  /**
   * `width` × `height` of colour from `from` to `to` (the canvas: null), whatever the process's scissor, rasterizer
   * discard and colour mask (`first` before it, `after` after it); its framebuffer bindings and those stay as they were.
   */
  private blitting(from: WebGLFramebuffer, to: WebGLFramebuffer | null, width: number, height: number, first?: () => void, after?: () => void): void {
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
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, from);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, to);
    first?.();
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    after?.();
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
  (kind: Kind, method: 'deleteBuffer' | 'deleteFramebuffer' | 'deleteRenderbuffer' | 'deleteTexture' | 'deleteVertexArray' | 'deleteSampler' | 'deleteQuery' | 'deleteTransformFeedback'): Special =>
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
    const gl = this.gl;
    if (d?.bytes) gl.compressedTexImage2D(a.u(0), a.i(1), a.u(2), a.i(3), a.i(4), a.i(5), d.bytes);
    else if (d?.offset !== undefined) gl.compressedTexImage2D(a.u(0), a.i(1), a.u(2), a.i(3), a.i(4), a.i(5), d.length!, d.offset);
  },
  glCompressedTexSubImage2D(a, r, c, mem) {
    const d = this.data(a, 7, r, c, mem);
    const gl = this.gl;
    if (d?.bytes) gl.compressedTexSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), d.bytes);
    else if (d?.offset !== undefined) gl.compressedTexSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), d.length!, d.offset);
  },
  glCompressedTexImage3D(a, r, c, mem) {
    const d = this.data(a, 7, r, c, mem);
    const gl = this.gl;
    if (d?.bytes) gl.compressedTexImage3D(a.u(0), a.i(1), a.u(2), a.i(3), a.i(4), a.i(5), a.i(6), d.bytes);
    else if (d?.offset !== undefined) gl.compressedTexImage3D(a.u(0), a.i(1), a.u(2), a.i(3), a.i(4), a.i(5), a.i(6), d.length!, d.offset);
  },
  glCompressedTexSubImage3D(a, r, c, mem) {
    const d = this.data(a, 9, r, c, mem);
    const gl = this.gl;
    if (d?.bytes) gl.compressedTexSubImage3D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.i(6), a.i(7), a.u(8), d.bytes);
    else if (d?.offset !== undefined) gl.compressedTexSubImage3D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.i(6), a.i(7), a.u(8), d.length!, d.offset);
  },
  glDeleteBuffers: deleter('B', 'deleteBuffer'),
  glDeleteFramebuffers: deleter('F', 'deleteFramebuffer'),
  glDeleteRenderbuffers: deleter('R', 'deleteRenderbuffer'),
  glDeleteTextures: deleter('T', 'deleteTexture'),
  glDeleteVertexArrays: deleter('V', 'deleteVertexArray'),
  glDeleteSamplers: deleter('M', 'deleteSampler'),
  glDeleteQueries: deleter('Q', 'deleteQuery'),
  glDeleteTransformFeedbacks: deleter('X', 'deleteTransformFeedback'),
  glGetSamplerParameter(a, _r, _c, mem) {
    const s = this.object('M', a.u(0)) as WebGLSampler | null;
    if (!s) return this.fail(GL_INVALID_OPERATION, `glGetSamplerParameter: no sampler ${a.u(0)}`), [0];
    return written.call(this, a, mem, a.i(2), 3, this.values(this.gl.getSamplerParameter(s, a.u(1))));
  },
  glGetQueryiv(a, _r, _c, mem) {
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(this.gl.getQuery(a.u(0), a.u(1))));
  },
  // Its GL_QUERY_RESULT waited (ready()); "not available" lets the browser have a turn before the next command.
  glGetQueryObjectuiv(a, _r, _c, mem) {
    const q = this.named('Q', a.u(0)) as WebGLQuery | undefined;
    if (!q) return this.fail(GL_INVALID_OPERATION, `glGetQueryObjectuiv: no query ${a.u(0)}`), [0];
    const v = this.gl.getQueryParameter(q, a.u(1));
    if (v === false) this.waiting = true;
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(v));
  },
  // What it answers ready() worked out (it waited there); a sync of none or flags of no meaning: GL_WAIT_FAILED.
  glClientWaitSync(a) {
    if (!this.named('Y', a.u(0))) return this.fail(GL_INVALID_VALUE, `glClientWaitSync: no sync ${a.u(0)}`), [GL_WAIT_FAILED];
    if (a.u(1) & ~GL_SYNC_FLUSH_COMMANDS_BIT) return this.fail(GL_INVALID_VALUE), [GL_WAIT_FAILED];
    return [this.waitResult];
  },
  // (sync, pname, room, pointer to the length, to the values): unsignalled lets the browser have a turn.
  glGetSynciv(a, _r, _c, mem) {
    const s = this.named('Y', a.u(0)) as WebGLSync | undefined;
    if (!s) return this.fail(GL_INVALID_VALUE, `glGetSynciv: no sync ${a.u(0)}`), [0];
    const v = this.gl.getSyncParameter(s, a.u(1));
    if (v === null) return this.fail(GL_INVALID_ENUM), [0];
    if (a.u(1) === GL_SYNC_STATUS && v !== GL_SIGNALED) this.waiting = true;
    const n = a.i(2) > 0 ? 1 : 0;
    if (a.u(3)) this.putWords(mem, a.u(3), [n], GET_INTEGER);
    if (n) this.putWords(mem, a.u(4), [Number(v)], GET_INTEGER);
    return [n];
  },
  h5GetBufferSubData(a, _r, _c, mem) {
    const gl = this.gl;
    const size = Number(gl.getBufferParameter(a.u(0), GL_BUFFER_SIZE) ?? 0);
    const offset = a.i(1);
    const out = mem.bytes(a.u(2), a.u(3));
    if (offset < 0 || offset + a.u(3) > size || !out) return this.fail(GL_INVALID_VALUE, `a range of ${a.u(3)} bytes at ${offset} of a buffer of ${size}`), [0];
    gl.getBufferSubData(a.u(0), offset, out);
    return [1];
  },
  glTexImage3D(a, r, c, mem) {
    const d = this.data(a, 9, r, c, mem);
    if (d === undefined) return;
    const type = a.u(8);
    const args = [a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.i(6), a.u(7), type] as const;
    if (d.offset !== undefined) this.gl.texImage3D(...args, d.offset);
    else this.gl.texImage3D(...args, d.bytes && typed(type, d.bytes));
  },
  glTexSubImage3D(a, r, c, mem) {
    const d = this.data(a, 10, r, c, mem);
    if (d === undefined) return;
    const type = a.u(9);
    const args = [a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.i(6), a.i(7), a.u(8), type] as const;
    if (d.offset !== undefined) this.gl.texSubImage3D(...args, d.offset);
    else if (d.bytes) this.gl.texSubImage3D(...args, typed(type, d.bytes));
    else this.fail(GL_INVALID_VALUE, 'glTexSubImage3D without pixels');
  },
  // (program, bufferMode) + the names, each NUL-ended.
  glTransformFeedbackVaryings(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const names = this.strings(a, 2, r, c, mem);
    if (p && names) this.gl.transformFeedbackVaryings(p, names, a.u(1));
  },
  glGetTransformFeedbackVarying(a, _r, _c, mem) {
    return active.call(this, a, mem, 'varying');
  },
  glGetUniformIndices(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const names = this.strings(a, 2, r, c, mem);
    const indices = p && names ? this.gl.getUniformIndices(p, names) : null;
    if (!indices) return [0];
    this.putWords(mem, a.u(1), indices, GET_INTEGER);
    return [indices.length];
  },
  glGetActiveUniformsiv(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const d = this.data(a, 3, r, c, mem);
    if (!p || !d?.bytes) return [0];
    const v = this.gl.getActiveUniforms(p, Array.from(new Uint32Array(d.bytes.slice().buffer)), a.u(1));
    return written.call(this, a, mem, GET_INTEGER, 2, this.values(v));
  },
  // (program, block, pname, pointer): GL_UNIFORM_BLOCK_NAME_LENGTH, which WebGL does not answer, from the name.
  glGetActiveUniformBlockiv(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    if (!p) return [0];
    const gl = this.gl;
    const v = a.u(2) === GL_UNIFORM_BLOCK_NAME_LENGTH ? byteLength(gl.getActiveUniformBlockName(p, a.u(1))) : gl.getActiveUniformBlockParameter(p, a.u(1), a.u(2));
    return written.call(this, a, mem, GET_INTEGER, 3, this.values(v));
  },
  glGetActiveUniformBlockName(a, _r, _c, mem) {
    const p = this.made('P', a.u(0));
    const name = p ? this.gl.getActiveUniformBlockName(p, a.u(1)) : null;
    if (name === null) return p && this.fail(GL_INVALID_VALUE), [0];
    return [this.putText(mem, name, a.i(2), a.u(3), a.u(4))];
  },
  glGetFragDataLocation(a, r, c, mem) {
    const p = this.made('P', a.u(0));
    const name = this.text(a, 1, r, c, mem);
    return [p && name !== undefined ? this.gl.getFragDataLocation(p, name) : -1];
  },
  // (target, index, GET_*, pointer): glGetIntegeri_v and glGetInteger64i_v; bindings are names.
  glGetIndexed(a, _r, _c, mem) {
    const v = this.gl.getIndexedParameter(a.u(0), a.u(1));
    return written.call(this, a, mem, a.i(2), 3, v === null && BINDINGS.has(a.u(0)) ? [0] : this.values(v));
  },
  // (target, internalformat, pname, room, pointer): GL_NUM_SAMPLE_COUNTS, which WebGL does not answer, from GL_SAMPLES.
  glGetInternalformativ(a, _r, _c, mem) {
    const samples = this.values(this.gl.getInternalformatParameter(a.u(0), a.u(1), GL_SAMPLES));
    const pname = a.u(2);
    const v = pname === GL_NUM_SAMPLE_COUNTS ? (samples && [samples.length]) : pname === GL_SAMPLES ? samples : null;
    if (!v) return this.fail(GL_INVALID_ENUM), [0];
    const n = Math.max(0, Math.min(a.i(3), v.length));
    if (n) this.putWords(mem, a.u(4), v.slice(0, n), GET_INTEGER);
    return [n];
  },
  // SNAPSHOT's values, each as glGet with GET_INTEGER writes it (the library answers glGet of those from them). One
  // WebGL has not, or not as many of: none (answers 0), and the library asks for each as before.
  h5Snapshot(a, _r, _c, mem) {
    stats.snapshots++;
    const words: number[] = [];
    for (const [pname, count, limit] of SNAPSHOT) {
      const v = (limit && this.limits.get(pname)) || this.parameter(pname);
      if (!v || v.length !== count) return [0];
      if (limit) this.limits.set(pname, v);
      words.push(...v);
    }
    return [this.putWords(mem, a.u(0), words, GET_INTEGER) ? words.length : 0];
  },
  glInvalidateSubFramebuffer(a, r, c, mem) {
    const d = this.data(a, 5, r, c, mem);
    if (!d?.bytes) return;
    const target = a.u(0);
    const of = this.boundDefault(target) ? DEFAULT_ATTACHMENTS : null;
    this.gl.invalidateSubFramebuffer(target, Array.from(new Uint32Array(d.bytes.slice().buffer), (x) => of?.[x] ?? x), a.i(1), a.i(2), a.i(3), a.i(4));
  },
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
    } else if (pname === GL_PROGRAM_BINARY_LENGTH) v = 0;
    else if (pname === GL_PROGRAM_BINARY_RETRIEVABLE_HINT) v = this.retrievable.has(a.u(0)) ? 1 : 0;
    else v = gl.getProgramParameter(p, pname);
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
    const kind = (['', 'B', 'F', 'P', 'R', 'S', 'T', 'V', 'M', 'Q', 'X', 'Y'] as const)[a.i(0)];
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
      [IS_SAMPLER]: (o) => gl.isSampler(o),
      [IS_QUERY]: (o) => gl.isQuery(o),
      [IS_TRANSFORM_FEEDBACK]: (o) => gl.isTransformFeedback(o),
      [IS_SYNC]: (o) => gl.isSync(o),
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
    if (d.offset !== undefined) this.gl.texImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, d.offset);
    else this.gl.texImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, d.bytes && typed(type, d.bytes));
  },
  glTexSubImage2D(a, r, c, mem) {
    const d = this.data(a, 8, r, c, mem);
    if (d === undefined) return;
    const type = a.u(7);
    if (d.offset !== undefined) this.gl.texSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, d.offset);
    else if (d.bytes) this.gl.texSubImage2D(a.u(0), a.i(1), a.i(2), a.i(3), a.i(4), a.i(5), a.u(6), type, typed(type, d.bytes));
    else this.fail(GL_INVALID_VALUE, 'glTexSubImage2D without pixels');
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
    case 15:
      return gl.uniformMatrix2x3fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 16:
      return gl.uniformMatrix3x2fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 17:
      return gl.uniformMatrix2x4fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 18:
      return gl.uniformMatrix4x2fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 19:
      return gl.uniformMatrix3x4fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
    case 20:
      return gl.uniformMatrix4x3fv(loc, transpose, typed(GL_FLOAT, bytes) as Float32Array);
  }
}

/** By op: the commands that may wait for the browser (GlesContext.ready). */
const WAITS: boolean[] = [];
WAITS[OPS.glClientWaitSync] = WAITS[OPS.glGetQueryObjectuiv] = true;

/** glGetActiveAttrib, glGetActiveUniform, glGetTransformFeedbackVarying: (program, index, room, length, size, type, name pointers). */
function active(this: GlesContext, a: Args, mem: ProcessMemory, what: 'attrib' | 'uniform' | 'varying'): number[] {
  const p = this.made('P', a.u(0));
  const gl = this.gl;
  const info = p ? (what === 'attrib' ? gl.getActiveAttrib(p, a.u(1)) : what === 'uniform' ? gl.getActiveUniform(p, a.u(1)) : gl.getTransformFeedbackVarying(p, a.u(1))) : null;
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
