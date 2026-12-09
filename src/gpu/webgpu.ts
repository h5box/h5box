// The GPU worker's side of webgpu.h (docs/webgpu.md): carries out a process's webgpu.h calls, which its libwebgpu
// (tools/toolchain/webgpu) puts in the ring as commands (webgpu-ops.ts), on the browser's WebGPU. Loaded on demand
// (gpu.webgpu.js, the first time a process asks for WebGPU): a GPU worker of a process that only uses OpenGL ES never
// has it.
//
// The process names every object (ids from 1, its library's count); the worker keeps what each id is. A method with
// a callback carries a future's id: the worker answers it in the process's event ring (an event the library reads
// when it waits or processes events). A surface's frames are drawn into a texture of the worker's own, copied into
// the window's canvas when presented: the canvas's own texture does not outlive the task that drew it (Chromium 153:
// a submit to it after the task ended gives "Destroyed texture used in a submit"), and the worker ends tasks within
// a frame (it waits for the bell, it lets the browser have turns).
//
// Nothing the process put is trusted: a command that makes no sense ends its ring (RingError); what WebGPU throws
// (a type it does not take) goes to the device's uncaptured errors, as its own validation errors do.

import { DATA_INLINE, DATA_NONE, DATA_POINTER } from './commands.ts';
import type { ProcessMemory } from './gles.ts';
import { isRingError, loseRing, RingError, RingWriter, type Command, type RingReader } from './ring.ts';
import { ENUMS, METHODS, STRUCTS } from './webgpu-api.ts';
import { EVENT, EVENT_RING_BYTES, isDirect, MADE, MAX_DYNAMIC_OFFSETS, METHOD_OP, OWN, OWN_ENCODING, SURFACE_KEY, WEBGPU_VERSION } from './webgpu-ops.ts';

/** What the executor needs of its worker. */
export interface WebGpuHost {
  /** The worker's navigator.gpu (none: requestAdapter fails). */
  gpu: GPU | undefined;
  /** A canvas of the worker's own, for a surface no page shows. */
  canvas(width: number, height: number): OffscreenCanvas;
  /** Capture `id` has its frame (present arrived) and is now reading pixels back (mapAsync). */
  capturing?(id: number): void;
  captured(id: number, width: number, height: number, rgba: Uint8Array | null): void;
  log(message: string): void;
  now(): number;
  /** Wakes rings waiting for an asynchronous pipeline compilation to settle (worker.ts resume()). */
  resume?(): void;
}

/** What a WebGPU command is paused waiting for (session.ts RingWait). */
export type WebGpuWait =
  | { kind: 'surface'; id: number }
  | { kind: 'pipeline'; id: number }
  | { kind: 'pipeline-limit' }
  | { kind: 'device-pipelines'; device: GPUDevice };

/** Max concurrent async pipeline compilations in flight per session (bounds Dawn thread-pool / GPU-process load). */
const MAX_PENDING_PIPELINES = 64;
/** Max nested pushErrorScope depth per device (bounds memory on untrusted rings). */
const MAX_ERROR_SCOPES = 1024;

interface ErrorScope {
  filter: GPUErrorFilter;
  /** Earliest-created async pipeline error inside this scope whose type matched `filter`. */
  error: { type: string; message: string; seq: number } | null;
  /** In-flight async pipeline compilations that can deliver an error to this scope (removed on settle). */
  pending: Set<Promise<void>>;
  /** Previous innermost scope on this device with the same filter. */
  prev: ErrorScope | undefined;
}

interface DeviceScopes {
  stack: ErrorScope[];
  top: Partial<Record<GPUErrorFilter, ErrorScope>>;
}

/** The process's memory as the executor reads it: views of its buffer now (it may have grown). */
export interface WebGpuMemory extends ProcessMemory {
  buffer(): ArrayBufferLike;
}

/** How long a surface's present waits for the display to say which canvas it has (session.ts's CANVAS_WAIT_MS). */
const SURFACE_WAIT_MS = 5000;

/** WebGPU's flags the worker uses itself (the same in webgpu.h; a worker that has no WebGPU has no GPUTextureUsage). */
const TEXTURE_COPY_SRC = 1;
const TEXTURE_COPY_DST = 2;
const TEXTURE_RENDER_ATTACHMENT = 0x10;
const BUFFER_MAP_READ = 1;
const BUFFER_COPY_DST = 8;
const MAP_READ = 1;
const EMPTY_I32 = new Int32Array(0);

const value = (e: string, v: string): number => ENUMS[e].indexOf(v);
const camel = (s: string): string => s.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

/** Words of the process's memory, read in turn: a command's (in the ring) or the stream after it. */
class Words {
  i32!: Int32Array;
  u8!: Uint8Array;
  at = 0;
  end = 0;
  private static readonly f64 = new Float64Array(1);
  private static readonly f64i = new Int32Array(Words.f64.buffer);
  private static readonly f32 = new Float32Array(1);
  private static readonly f32i = new Int32Array(Words.f32.buffer);
  private static readonly text = new TextDecoder();

  over(i32: Int32Array, at: number, end: number): this {
    if (this.i32 !== i32) {
      this.i32 = i32;
      this.u8 = new Uint8Array(i32.buffer, i32.byteOffset, i32.length * 4);
    }
    this.at = at;
    this.end = end;
    return this;
  }
  u32(): number {
    if (this.at >= this.end) throw new RingError('a command ends before its arguments');
    return this.i32[this.at++] >>> 0;
  }
  i32v(): number {
    return this.u32() | 0;
  }
  f32(): number {
    Words.f32i[0] = this.u32();
    return Words.f32[0];
  }
  f64(): number {
    Words.f64i[0] = this.u32();
    Words.f64i[1] = this.u32();
    return Words.f64[0];
  }
  /** A u64 as a number; the sentinel (all ones) as undefined. */
  u64(): number | undefined {
    const lo = this.u32();
    const hi = this.u32();
    return lo === 0xffffffff && hi === 0xffffffff ? undefined : hi * 0x100000000 + lo;
  }
  /** A string; null for none. */
  string(): string | null {
    const n = this.u32();
    if (n === 0xffffffff) return null;
    const words = Math.ceil(n / 4);
    if (words > this.end - this.at) throw new RingError(`a string of ${n} bytes past the command's end`);
    const from = this.at * 4;
    this.at += words;
    // TextDecoder takes no views of shared memory.
    return Words.text.decode(this.u8.slice(from, from + n));
  }
  /** A count of elements of at least `min` words each that fit in what is left. */
  count(min: number): number {
    const n = this.u32();
    if (n * min > this.end - this.at) throw new RingError(`${n} elements past the command's end`);
    return n;
  }
}

type Dec = (w: Words) => unknown;

/** A method as the worker carries it out. */
interface Method {
  key: string;
  js: string;
  /** Ids of what it makes (the object it returns first), and whether a future's id follows. */
  made: number;
  future: boolean;
  /** Its arguments as words (true), or as a stream after them. */
  direct: boolean;
  args: Dec[];
  /** The type of the object it returns, if it does. */
  returns: string | null;
  /** WebGPU's method called with the words decoded, for one of words alone that makes nothing (the most often called). */
  fast: ((t: unknown, w: Words) => void) | null;
}

/**
 * Calls method `js` of its object with arguments `d` decoded in turn: a function for each count (no array, no spread).
 * A last argument with no value (webgpu.h's "undefined") is not passed: Chromium 153 throws "cannot be converted to a
 * sequence" for setBindGroup(i, group, undefined) once the call is hot (the first error after 78,273 calls in a minimal
 * prototype; every call from the worker), as it does not for the same call cold.
 */
function invoker(js: string, d: Dec[]): (t: unknown, w: Words) => void {
  type T = Record<string, (...a: unknown[]) => unknown>;
  const [a, b, c, e, f] = d;
  switch (d.length) {
    case 0:
      return (t) => (t as T)[js]();
    case 1:
      return (t, w) => {
        const x = a(w);
        return x === undefined ? (t as T)[js]() : (t as T)[js](x);
      };
    case 2:
      return (t, w) => {
        const x = a(w);
        const y = b(w);
        return y === undefined ? (t as T)[js](x) : (t as T)[js](x, y);
      };
    case 3:
      return (t, w) => {
        const x = a(w);
        const y = b(w);
        const z = c(w);
        return z === undefined ? (t as T)[js](x, y) : (t as T)[js](x, y, z);
      };
    case 4:
      return (t, w) => {
        const x = a(w);
        const y = b(w);
        const z = c(w);
        const u = e(w);
        return u === undefined ? (t as T)[js](x, y, z) : (t as T)[js](x, y, z, u);
      };
    case 5:
      return (t, w) => {
        const x = a(w);
        const y = b(w);
        const z = c(w);
        const u = e(w);
        const v = f(w);
        return v === undefined ? (t as T)[js](x, y, z, u) : (t as T)[js](x, y, z, u, v);
      };
    default:
      return (t, w) => (t as T)[js](...given(d.map((x) => x(w))));
  }
}

/** `args` without the last ones of no value (see invoker). */
function given(args: unknown[]): unknown[] {
  let n = args.length;
  while (n && args[n - 1] === undefined) n--;
  return n === args.length ? args : args.slice(0, n);
}

interface CaptureReq {
  id: number;
  width?: number;
  height?: number;
}

/** A surface (wgpuInstanceCreateSurface on a wl_surface) as the worker has it. */
interface Surface {
  id: number;
  /** The window's canvas on the page: undefined until the display says, null for none (the worker's own then). */
  page: OffscreenCanvas | null | undefined;
  canvas: OffscreenCanvas | null;
  context: GPUCanvasContext | null;
  /** The configuration (wgpuSurfaceConfigure). */
  config: { device: GPUDevice; format: GPUTextureFormat; usage: number; width: number; height: number; viewFormats: GPUTextureFormat[]; alphaMode: string } | null;
  /** Texture acquired for the frame currently being drawn (null between present and the next getCurrentTexture). */
  texture: GPUTexture | null;
  /** Last presented frame's texture (retained untouched until replaced by a later present; read immediately on static screenshot()). */
  presented: GPUTexture | null;
  /** Recycled previous `presented` texture, reused as the next frame's `texture` so multi-frame surfaces allocate at most two textures. */
  spare: GPUTexture | null;
  /** Captures waiting for a presented frame (of their expected size, when given). */
  captures: CaptureReq[];
  /** When a present first waited for the canvas. */
  since: number;
}

export class WebGpuSession {
  private readonly host: WebGpuHost;
  private readonly mem: WebGpuMemory;
  private readonly methods: (Method | undefined)[] = [];
  private readonly decs = new Map<string, Dec>();
  /** What each id is. */
  private readonly objects = new Map<number, unknown>();
  /** The device each object belongs to (where its errors go), and the ids of the devices. */
  private readonly owner = new WeakMap<object, GPUDevice>();
  private readonly deviceIds = new Map<GPUDevice, number>();
  /** Active pushErrorScope stack per device with O(1) innermost-by-filter lookup. */
  private readonly errorScopes = new WeakMap<GPUDevice, DeviceScopes>();
  /** Devices destroyed via device.destroy() or whose device.lost settled. */
  private readonly lostDevices = new WeakSet<GPUDevice>();
  /** Cached native invalid pipeline placeholders per device (created lazily on first async pipeline failure). */
  private readonly invalidPipelines = new WeakMap<GPUDevice, { shader?: GPUShaderModule; Render?: GPURenderPipeline; Compute?: GPUComputePipeline }>();
  /** Pipelines created via create*PipelineAsync transparently for sync create*Pipeline calls, until settled or released. */
  private readonly pendingPipelines = new Map<number, { released: boolean }>();
  /** Explicit create*PipelineAsync calls currently in flight, until settled or released. */
  private readonly pendingAsync = new Map<number, { released: boolean }>();
  /** Total in-flight async pipeline compilations (including released ones) for backpressure capping. */
  private inFlightPipelines = 0;
  /** In-flight transparent async pipeline count per device (so device.destroy waits for them to settle). */
  private readonly devicePending = new WeakMap<GPUDevice, number>();
  /** Monotonic creation sequence for first-error ordering among concurrent async pipelines. */
  private pipelineSeq = 0;
  private readonly surfaces = new Map<number, Surface>();
  /** Canvases the display gave before their surfaces came. */
  private readonly early = new Map<number, OffscreenCanvas | null>();
  private events: RingWriter | null = null;
  /** Events the ring had no room for: put as it empties. */
  private readonly pending: [number, number[], Uint8Array][] = [];
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly words = new Words();
  private readonly stream = new Words();
  /** Frames presented, ever. */
  presents = 0;
  private closed = false;
  /** Dynamic offsets go to setBindGroup through this (WebGPU takes no views of shared memory there). */
  private readonly offsets = new Uint32Array(MAX_DYNAMIC_OFFSETS);

  constructor(host: WebGpuHost, mem: WebGpuMemory) {
    this.host = host;
    this.mem = mem;
    for (const [op, o, m, args, ret, callback] of METHODS) {
      const key = `${o}.${m}`;
      if (OWN_ENCODING.has(key)) continue;
      const direct = isDirect(args);
      const made = (ret?.startsWith('o.') ? 1 : 0) + (MADE[key]?.length ?? 0);
      const decs = args.map((k) => this.dec(k));
      this.methods[op - METHOD_OP] = {
        key,
        js: camel(m),
        made,
        future: callback !== null,
        direct,
        args: decs,
        returns: ret?.startsWith('o.') ? ret.slice(2) : null,
        fast: m === 'set_bind_group' ? (t, w) => this.setBindGroup(t as GPUBindingCommandsMixin, w) : direct && !made && !callback && !OWN_JS[key] && m !== 'set_label' ? invoker(camel(m), decs) : null,
      };
    }
  }

  // --- decoding ------------------------------------------------------------------------------------------------

  /** The decoder of kind `kind` (webgpu-ops.ts), made once. */
  private dec(kind: string): Dec {
    let d = this.decs.get(kind);
    if (d) return d;
    d = this.makeDec(kind);
    this.decs.set(kind, d);
    return d;
  }

  private makeDec(kind: string): Dec {
    const sentinel = kind.endsWith('?');
    const k = sentinel ? kind.slice(0, -1) : kind;
    const ref = k.slice(2);
    // A kind with a reference (e.enum, S.struct, A.kind) by its letter and dot.
    switch (k[1] === '.' ? k.slice(0, 2) : k) {
      case 'u32':
        return sentinel ? undefinedAt(0xffffffff, (w) => w.u32()) : (w) => w.u32();
      case 'usize':
        return undefinedAt(0xffffffff, (w) => w.u32());
      case 'i32':
        return (w) => w.i32v();
      case 'u16':
        return (w) => w.u32() & 0xffff;
      case 'f32':
        return sentinel ? undefinedAt(NaN, (w) => w.f32()) : (w) => w.f32();
      case 'f64':
        return (w) => w.f64();
      case 'u64':
        return (w) => w.u64();
      case 'bool':
        return (w) => w.u32() !== 0;
      case 's':
        return (w) => w.string() ?? '';
      case 'n':
        return (w) => w.string() ?? undefined;
      case 'x':
      case 'p':
        return () => undefined;
      case 'e.': {
        const values = ENUMS[ref];
        return (w) => values[w.u32()] ?? undefined;
      }
      case 'b.':
        return (w) => w.u32();
      case 'o.':
        return (w) => this.object(w.u32());
      case 'S.':
        return this.structDec(ref);
      case 'P.': {
        const s = this.structDec(ref);
        return (w) => (w.u32() ? s(w) : undefined);
      }
      case 'A.': {
        if (ref === 'S.constant_entry') {
          const e = this.structDec('constant_entry');
          // WebGPU's constants are a record.
          return (w) => {
            const n = w.count(3);
            const out: Record<string, number> = {};
            for (let i = 0; i < n; i++) {
              const c = e(w) as { key: string; value: number };
              out[c.key] = c.value;
            }
            return out;
          };
        }
        const e = this.dec(ref);
        return (w) => {
          const n = w.count(1);
          const out = new Array(n);
          for (let i = 0; i < n; i++) out[i] = e(w);
          return out;
        };
      }
      default:
        throw new Error(`no decoder for kind ${kind}`);
    }
  }

  /** A struct's decoder: its members (camelCase, those with no value left out), its chain's merged in, then FIX's. */
  private structDec(name: string): Dec {
    const spec = STRUCTS[name];
    if (!spec) throw new Error(`no struct ${name}`);
    let ms: [string, Dec][] | null = null;
    const fix = FIX[name];
    return (w) => {
      ms ??= spec.members.map(([m, k]) => [camel(m), this.dec(k)]);
      const out: Record<string, unknown> = {};
      for (const [m, d] of ms) {
        const v = d(w);
        if (v !== undefined) out[m] = v;
      }
      if (spec.chain === 'in') {
        for (let sType = w.u32(); sType; sType = w.u32()) {
          const ext = EXTENSIONS[sType];
          if (!ext) throw new RingError(`a chained struct of sType ${sType}`);
          Object.assign(out, this.structDec(ext)(w));
        }
      }
      return fix ? fix(out) : out;
    };
  }

  /** The object of `id` (0: none). */
  private object(id: number): unknown {
    if (id === 0) return undefined;
    const o = this.objects.get(id);
    if (o === undefined) throw new RingError(`no object ${id}`);
    return o;
  }

  /** The stream after command `c`'s first `head` words; whether it came by pointer (then the command answers). */
  private streamOf(r: RingReader, c: Command, head: number): boolean {
    const i = r.i32;
    const at = c.at + head;
    const end = c.at + c.words;
    const how = head < c.words ? i[at] : DATA_NONE;
    if (how === DATA_NONE) {
      this.stream.over(i, at, at);
      return false;
    }
    if (how === DATA_INLINE) {
      const words = Math.ceil((i[at + 1] >>> 0) / 4);
      if (at + 2 + words > end) throw new RingError('inline data past the command\'s end');
      this.stream.over(i, at + 2, at + 2 + words);
      return false;
    }
    if (how !== DATA_POINTER) throw new RingError(`data of kind ${how}`);
    const ptr = i[at + 1] >>> 0;
    const len = i[at + 2] >>> 0;
    if (!this.mem.bytes(ptr, len)) throw new RingError(`data at ${ptr} (${len} bytes) is not in the memory`);
    if (ptr % 4) throw new RingError(`data at ${ptr} (${len} bytes) is not 4-byte aligned`);
    const all = new Int32Array(this.mem.buffer());
    this.stream.over(all, ptr / 4, (ptr + len) / 4);
    return true;
  }

  // --- commands --------------------------------------------------------------------------------------------------

  /** Whether command `c` must wait (surface canvas, pending pipeline, concurrency cap, or device destroy): what it waits for. */
  mustWait(r: RingReader, c: Command): WebGpuWait | null {
    if (c.op === PRESENT) {
      const s = this.surfaces.get(r.i32[c.at] >>> 0);
      if (!s || s.page !== undefined) return null;
      if (!s.since) s.since = this.host.now();
      if (this.host.now() - s.since < SURFACE_WAIT_MS) return { kind: 'surface', id: s.id };
      this.host.log(`WebGPU: the display said nothing of surface ${s.id}'s canvas in ${SURFACE_WAIT_MS} ms: drawn into the worker's own`);
      s.page = null;
      return null;
    }
    if (this.inFlightPipelines === 0) return null;
    if (this.host.resume && this.inFlightPipelines >= MAX_PENDING_PIPELINES && CREATE_PIPELINE.has(c.op)) {
      return { kind: 'pipeline-limit' };
    }
    if (c.op === DEVICE_DESTROY && c.words >= 1) {
      const d = this.objects.get(r.i32[c.at] >>> 0) as GPUDevice | undefined;
      if (d && (this.devicePending.get(d) ?? 0) > 0) return { kind: 'device-pipelines', device: d };
      return null;
    }
    if (this.pendingPipelines.size === 0) return null;
    let id = 0;
    if (SET_PIPELINE.has(c.op) && c.words >= 2) id = r.i32[c.at + 1] >>> 0;
    else if (PIPELINE_SELF.has(c.op) && c.words >= 1) id = r.i32[c.at] >>> 0;
    return id && this.pendingPipelines.has(id) ? { kind: 'pipeline', id } : null;
  }

  /** Whether wait `wait` (surface canvas or async pipeline condition) is ready to resume. */
  waitReady(wait: WebGpuWait): boolean {
    switch (wait.kind) {
      case 'pipeline':
        return !this.pendingPipelines.has(wait.id);
      case 'pipeline-limit':
        return this.inFlightPipelines < MAX_PENDING_PIPELINES;
      case 'device-pipelines':
        return (this.devicePending.get(wait.device) ?? 0) === 0;
      case 'surface': {
        const s = this.surfaces.get(wait.id);
        return !s || s.page !== undefined || this.host.now() - s.since >= SURFACE_WAIT_MS;
      }
    }
  }

  /** Whether surface `key` has its canvas from the display (or waited long enough). */
  canvasKnown(key: number): boolean {
    return this.waitReady({ kind: 'surface', id: (key & ~SURFACE_KEY) >>> 0 });
  }

  /** Carries out command `c` (advanced past); true if it presented a frame (the worker lets the browser show it). */
  run(r: RingReader, c: Command): boolean {
    this.flushEvents();
    if (c.op === OWN.instance) return this.instance(r, c), false;
    if (c.op === OWN.release) {
      this.release(r.i32[c.at] >>> 0);
      return false;
    }
    const m = this.methods[c.op - METHOD_OP];
    if (!m) return this.own(r, c);
    const w = this.words.over(r.i32, c.at, c.at + c.words);
    const self = w.u32();
    if (!self) throw new RingError(`${m.key} of no object`);
    const target = this.object(self);
    if (m.fast) {
      try {
        m.fast(target, w);
      } catch (err) {
        if (isRingError(err)) throw err;
        this.uncaptured(this.deviceOf(target), 'validation', `${m.key}: ${(err as Error)?.message ?? err}`);
      }
      return false;
    }
    const made: number[] = [];
    for (let i = 0; i < m.made; i++) made.push(w.u32());
    const future = m.future ? w.u32() : 0;
    const answers = !m.direct && this.streamOf(r, c, w.at - c.at);
    const from = m.direct ? w : this.stream;
    const args: unknown[] = [];
    for (const d of m.args) args.push(d(from));
    try {
      this.call(m, target, made, future, args);
    } finally {
      if (answers) r.answer();
    }
    return false;
  }

  /**
   * setBindGroup: without dynamic offsets, with two arguments (see invoker for an undefined third one); with them,
   * from a non-shared copy (WebGPU takes no views of shared memory there), no array made. More than MAX_DYNAMIC_OFFSETS
   * (the library puts the count alone): one more than that, which no layout has, so WebGPU gives its own validation
   * error, where webgpu.h reports it (the scope at finish, or the uncaptured callback).
   */
  private setBindGroup(t: GPUBindingCommandsMixin, w: Words): void {
    const index = w.u32();
    const group = this.object(w.u32()) as GPUBindGroup | null;
    const n = w.u32();
    if (!n) return t.setBindGroup(index, group);
    if (n > MAX_DYNAMIC_OFFSETS) return t.setBindGroup(index, group, new Uint32Array(MAX_DYNAMIC_OFFSETS + 1));
    if (n > w.end - w.at) throw new RingError(`${n} dynamic offsets past the command's end`);
    for (let i = 0; i < n; i++) this.offsets[i] = w.u32();
    t.setBindGroup(index, group, this.offsets, 0, n);
  }

  /** Method `m` of `target` with `args`; what it makes gets ids `made`; a future's answer when it is done. */
  private call(m: Method, target: unknown, made: number[], future: number, args: unknown[]): void {
    const own = OWN_JS[m.key];
    try {
      if (own) return own.call(this, target, made, future, args);
      if (m.js === 'setLabel') {
        (target as { label: string }).label = args[0] as string;
        return;
      }
      if (m.returns && this.idInUse(made[0])) throw new RingError(`object ${made[0]} made twice`);
      const t = target as Record<string, (...a: unknown[]) => unknown>;
      const v = t[m.js](...given(args));
      if (m.returns) this.made(made[0], v, target);
    } catch (err) {
      if (isRingError(err)) throw err;
      // What WebGPU throws (a type it does not take): an error of the device's, as its validation errors are.
      if (m.returns && !this.idInUse(made[0])) this.objects.set(made[0], null);
      this.uncaptured(this.deviceOf(target), 'validation', `${m.key}: ${(err as Error)?.message ?? err}`);
    }
  }

  private idInUse(id: number): boolean {
    return this.objects.has(id) || this.pendingPipelines.has(id) || this.pendingAsync.has(id);
  }

  /** `id` is `v`, made by (or with) `parent`: its errors go to the same device. */
  private made(id: number, v: unknown, parent: unknown): void {
    if (this.idInUse(id)) throw new RingError(`object ${id} made twice`);
    this.objects.set(id, v);
    const d = this.deviceOf(parent);
    if (d && v && typeof v === 'object') this.owner.set(v, d);
  }

  private deviceOf(o: unknown): GPUDevice | undefined {
    if (!o || typeof o !== 'object') return undefined;
    return this.deviceIds.has(o as GPUDevice) ? (o as GPUDevice) : this.owner.get(o);
  }

  private release(id: number): void {
    const pending = this.pendingPipelines.get(id);
    if (pending) {
      pending.released = true;
      this.pendingPipelines.delete(id);
      if (!this.closed) this.host.resume?.();
      return;
    }
    const pendingAsync = this.pendingAsync.get(id);
    if (pendingAsync) {
      pendingAsync.released = true;
      this.pendingAsync.delete(id);
      return;
    }
    const o = this.objects.get(id);
    this.objects.delete(id);
    const s = this.surfaces.get(id);
    if (s) {
      s.context?.unconfigure();
      this.dropTextures(s);
      for (const req of s.captures) this.host.captured(req.id, 0, 0, null);
      this.surfaces.delete(id);
    }
    // Its id goes; it stays a device until it is destroyed or the session ends (close()).
    if (this.deviceIds.get(o as GPUDevice) === id) this.deviceIds.set(o as GPUDevice, 0);
  }

  /** The library says which process it is: its event ring, its version. Answers [same version, the worker's, wgslLanguageFeatures bitmask (on match)]. */
  private instance(r: RingReader, c: Command): void {
    const [id, version, base] = [r.i32[c.at] >>> 0, r.i32[c.at + 1], r.i32[c.at + 2] >>> 0];
    if (version !== WEBGPU_VERSION) {
      this.host.log(`WebGPU: the program's libwebgpu is of version ${version}, the worker's ${WEBGPU_VERSION}: no adapter for it`);
      return r.answer([0, WEBGPU_VERSION]);
    }
    if (!this.events) {
      const buffer = this.mem.buffer();
      if (base % 64 || base + 64 + EVENT_RING_BYTES > buffer.byteLength) throw new RingError(`no event ring at ${base}`);
      this.events = new RingWriter(buffer, base, EVENT_RING_BYTES);
    }
    // The instance is the library's: here only a name, what its methods are called on.
    if (this.pendingPipelines.has(id) || this.pendingAsync.has(id)) throw new RingError(`object ${id} made twice`);
    this.objects.set(id, { instance: id });
    // Word 2 carries a bitmask of the browser's WGSL language features (enum values 1..31).
    let wgslMask = 0;
    const wgsl = this.host.gpu?.wgslLanguageFeatures;
    if (wgsl) {
      for (const f of wgsl) {
        const idx = value('WGSL_language_feature_name', f);
        if (idx > 0 && idx < 32) wgslMask |= 1 << idx;
      }
    }
    r.answer([1, WEBGPU_VERSION, wgslMask >>> 0]);
  }

  /** The commands laid out by hand (OWN_ENCODING). */
  private own(r: RingReader, c: Command): boolean {
    const w = this.words.over(r.i32, c.at, c.at + c.words);
    switch (c.op) {
      case MAP_ASYNC: {
        // [buffer, future, mode, offset, size, the library's copy]
        const buffer = this.object(w.u32()) as GPUBuffer;
        const [future, mode, offset, size, ptr] = [w.u32(), w.u32(), w.u32(), w.u32(), w.u32()];
        this.mapAsync(buffer, future, mode, offset, size, ptr);
        return false;
      }
      case UNMAP: {
        // [buffer, offset] + what the process wrote into its copy of a range mapped for writing (none for reading)
        const buffer = this.object(w.u32()) as GPUBuffer;
        const offset = w.u32();
        return this.withData(r, c, 2, buffer, 'buffer.unmap', (bytes) => {
          if (bytes.length) new Uint8Array(buffer.getMappedRange(offset, bytes.length)).set(bytes);
          buffer.unmap();
        });
      }
      case WRITE_BUFFER: {
        // [queue, buffer, offset (two words)] + the data
        const queue = this.object(w.u32()) as GPUQueue;
        const buffer = this.object(w.u32()) as GPUBuffer;
        const offset = w.u64() ?? 0;
        // Inline (the most): straight from the ring, WebGPU takes views of shared memory here (no copy, no view made).
        if (r.i32[c.at + 4] === DATA_INLINE && c.words >= 6) {
          const n = r.i32[c.at + 5] >>> 0;
          if (6 + Math.ceil(n / 4) > c.words) throw new RingError('inline data past the command\'s end');
          try {
            queue.writeBuffer(buffer, offset, r.u8, (c.at + 6) * 4, n);
          } catch (err) {
            this.uncaptured(this.deviceOf(queue), 'validation', `queue.write_buffer: ${(err as Error)?.message ?? err}`);
          }
          return false;
        }
        return this.withData(r, c, 4, queue, 'queue.write_buffer', (bytes) => queue.writeBuffer(buffer, offset, bytes));
      }
      case WRITE_TEXTURE: {
        // [queue, inline] + the destination, the layout and the size as a stream, then the pixels: inline, their
        // length and the bytes; else [pointer, length], and the command answers once they are read.
        const queue = this.object(w.u32()) as GPUQueue;
        const inline = w.u32();
        return this.withData(r, c, 2, queue, 'queue.write_texture', (bytes, words) => {
          const s = this.stream.over(words, 0, words.length);
          const dst = this.dec('P.texel_copy_texture_info')(s) as GPUTexelCopyTextureInfo;
          const layout = this.dec('P.texel_copy_buffer_layout')(s) as GPUTexelCopyBufferLayout;
          const size = this.dec('P.extent_3D')(s) as GPUExtent3DDict;
          let pixels: Uint8Array | null;
          if (inline) {
            const n = s.u32();
            if (s.at * 4 + n > bytes.length) throw new RingError('texture data past the command\'s end');
            pixels = bytes.subarray(s.at * 4, s.at * 4 + n);
          } else pixels = this.mem.bytes(s.u32(), s.u32());
          if (!pixels) throw new RingError('texture data not in the memory');
          queue.writeTexture(dst, pixels, layout, size);
        }, !inline, true);
      }
      case GET_CURRENT_TEXTURE: {
        // [surface, the texture's id]
        const s = this.surfaces.get(w.u32());
        const id = w.u32();
        if (this.pendingPipelines.has(id) || this.pendingAsync.has(id)) throw new RingError(`object ${id} made twice`);
        const t = s ? this.frameTexture(s) : null;
        this.objects.set(id, t);
        if (t && s?.config) this.owner.set(t, s.config.device);
        return false;
      }
      case PRESENT:
        return this.present(w.u32());
      default:
        if (SET_IMMEDIATES.has(c.op)) {
          // [encoder, offset] + the data
          const encoder = this.object(w.u32()) as { setImmediates?: (offset: number, data: Uint8Array) => void };
          const offset = w.u32();
          return this.withData(r, c, 2, encoder, 'set_immediates', (bytes) => {
            if (!encoder.setImmediates) throw new Error('this browser has no immediates (setImmediates)');
            encoder.setImmediates(offset, bytes.slice());
          });
        }
        throw new RingError(`no WebGPU command of op ${c.op}`);
    }
  }

  /**
   * Calls `f` with command `c`'s data after its first `head` words (commands.ts's DATA_*: inline, by pointer, none),
   * as bytes and as words; what WebGPU throws goes to the device of `on` as `what`'s error. Answers the command if its
   * data came by pointer (or, `answers`, anyway): the process waits until it is read.
   */
  private withData(r: RingReader, c: Command, head: number, on: unknown, what: string, f: (bytes: Uint8Array, words: Int32Array) => void, answers = false, aligned = false): boolean {
    const i = r.i32;
    const at = c.at + head;
    const how = head < c.words ? i[at] : DATA_NONE;
    let bytes: Uint8Array | null = new Uint8Array(0);
    if (how === DATA_INLINE) {
      const n = i[at + 1] >>> 0;
      if (at + 2 + Math.ceil(n / 4) > c.at + c.words) throw new RingError('inline data past the command\'s end');
      bytes = r.u8.subarray((at + 2) * 4, (at + 2) * 4 + n);
    } else if (how === DATA_POINTER) {
      answers = true;
      const ptr = i[at + 1] >>> 0;
      const len = i[at + 2] >>> 0;
      bytes = this.mem.bytes(ptr, len);
      if (!bytes) {
        r.answer();
        throw new RingError(`data at ${ptr} (${len} bytes) is not in the memory`);
      }
      if (aligned && bytes.byteOffset % 4) {
        r.answer();
        throw new RingError(`data at ${ptr} (${len} bytes) is not 4-byte aligned`);
      }
    } else if (how !== DATA_NONE) throw new RingError(`data of kind ${how}`);
    try {
      f(bytes, aligned ? new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2) : EMPTY_I32);
    } catch (err) {
      if (isRingError(err)) throw err;
      this.uncaptured(this.deviceOf(on), 'validation', `${what}: ${(err as Error)?.message ?? err}`);
    } finally {
      if (answers) r.answer();
    }
    return false;
  }

  // --- the methods the worker carries out by hand ---------------------------------------------------------------

  requestAdapter(_instance: unknown, [id]: number[], future: number, [options]: unknown[]): void {
    if (this.pendingPipelines.has(id) || this.pendingAsync.has(id)) throw new RingError(`object ${id} made twice`);
    const o = (options ?? {}) as GPURequestAdapterOptions & { backendType?: string; featureLevel?: string; xrCompatible?: boolean };
    const unavailable = value('request_adapter_status', 'unavailable');
    if (o.backendType && o.backendType !== 'webgpu') return this.done(future, unavailable, `the backend ${o.backendType} is not here: only the browser's WebGPU`);
    const gpu = this.host.gpu;
    if (!gpu) return this.done(future, unavailable, 'this browser has no WebGPU in a worker');
    gpu.requestAdapter({ featureLevel: o.featureLevel, powerPreference: o.powerPreference, forceFallbackAdapter: o.forceFallbackAdapter, xrCompatible: o.xrCompatible } as GPURequestAdapterOptions).then(
      (adapter) => {
        if (this.closed) return;
        if (!adapter) return this.done(future, unavailable, 'the browser gave no WebGPU adapter (WebGPU is turned off here, or the GPU is blocked)');
        if (!this.pendingPipelines.has(id) && !this.pendingAsync.has(id)) this.objects.set(id, adapter);
        this.done(future, value('request_adapter_status', 'success'), '', this.described(adapter.info, adapter.features, adapter.limits, gpu));
      },
      (err) => this.done(future, value('request_adapter_status', 'error'), String(err?.message ?? err)),
    );
  }

  requestDevice(adapter: unknown, [id, queueId, lost]: number[], future: number, [descriptor]: unknown[]): void {
    if (this.pendingPipelines.has(id) || this.pendingAsync.has(id)) throw new RingError(`object ${id} made twice`);
    if (this.pendingPipelines.has(queueId) || this.pendingAsync.has(queueId)) throw new RingError(`object ${queueId} made twice`);
    const a = adapter as GPUAdapter;
    const d = (descriptor ?? {}) as GPUDeviceDescriptor & { requiredLimits?: Record<string, number> };
    // Limits the browser does not know are left out (it would reject them), with a word in the log.
    if (d.requiredLimits) {
      for (const k of Object.keys(d.requiredLimits)) {
        if (!(k in a.limits)) {
          this.host.log(`WebGPU: requestDevice: the browser has no limit ${k}: not asked for`);
          delete d.requiredLimits[k];
        }
      }
    }
    a.requestDevice(d).then(
      (device) => {
        if (this.closed) {
          device.destroy();
          return;
        }
        if (!this.pendingPipelines.has(id) && !this.pendingAsync.has(id)) this.objects.set(id, device);
        this.deviceIds.set(device, id);
        if (!this.pendingPipelines.has(queueId) && !this.pendingAsync.has(queueId)) this.objects.set(queueId, device.queue);
        this.owner.set(device.queue, device);
        device.onuncapturederror = (ev) => {
          ev.preventDefault();
          this.uncaptured(device, errorType(ev.error), ev.error.message);
        };
        device.lost.then((info) => {
          this.lostDevices.add(device);
          if (this.closed) return;
          this.done(lost, value('device_lost_reason', info.reason === 'destroyed' ? 'destroyed' : 'unknown'), info.message);
        });
        this.done(future, value('request_device_status', 'success'), '', this.described(device.adapterInfo ?? a.info, device.features, device.limits, this.host.gpu!));
      },
      (err) => {
        this.done(lost, value('device_lost_reason', 'failed-creation'), String(err?.message ?? err));
        this.done(future, value('request_device_status', 'error'), String(err?.message ?? err));
      },
    );
  }

  destroyDevice(device: unknown): void {
    const d = device as GPUDevice;
    this.lostDevices.add(d);
    d.destroy();
  }

  pushErrorScope(device: unknown, _made: number[], _future: number, [filter]: unknown[]): void {
    const d = device as GPUDevice;
    const f = filter as GPUErrorFilter;
    let ds = this.errorScopes.get(d);
    if (ds && ds.stack.length >= MAX_ERROR_SCOPES) throw new RingError(`too many nested error scopes (limit ${MAX_ERROR_SCOPES})`);
    d.pushErrorScope(f);
    if (!ds) this.errorScopes.set(d, (ds = { stack: [], top: {} }));
    const scope: ErrorScope = { filter: f, error: null, pending: new Set(), prev: ds.top[f] };
    ds.stack.push(scope);
    ds.top[f] = scope;
  }

  popErrorScope(device: unknown, _made: number[], future: number): void {
    const d = device as GPUDevice;
    const lostAtPop = this.lostDevices.has(d);
    const ds = this.errorScopes.get(d);
    const scope = ds?.stack.pop();
    if (scope) ds!.top[scope.filter] = scope.prev;
    const native = d.popErrorScope();
    const wait = scope && scope.pending.size ? Promise.all([native, ...scope.pending]).then(([err]) => err) : native;
    wait.then(
      (err) => {
        const reported = lostAtPop ? null : err ? { type: errorType(err), message: err.message } : scope?.error ?? null;
        this.done(future, value('pop_error_scope_status', 'success'), reported?.message ?? '', [], [value('error_type', reported ? reported.type : 'no-error')]);
      },
      (err) => this.done(future, value('pop_error_scope_status', 'error'), String(err?.message ?? err)),
    );
  }

  /** Lazily builds and caches one native invalid GPURenderPipeline / GPUComputePipeline per device so failed async pipelines propagate WebGPU invalidity identically to sync calls. */
  private invalidPipeline(kind: 'Render' | 'Compute', d: GPUDevice): unknown {
    let slot = this.invalidPipelines.get(d);
    if (!slot) this.invalidPipelines.set(d, (slot = {}));
    if (slot[kind]) return slot[kind];
    const make = kind === 'Render' ? d.createRenderPipeline : d.createComputePipeline;
    if (typeof d.createShaderModule === 'function' && typeof make === 'function') {
      let pushed = false;
      try {
        if (typeof d.pushErrorScope === 'function') {
          d.pushErrorScope('validation');
          pushed = true;
        }
        const module = (slot.shader ??= d.createShaderModule({ code: '' }));
        const bad =
          kind === 'Render'
            ? d.createRenderPipeline({ layout: 'auto', vertex: { module, entryPoint: '' } })
            : d.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: '' } });
        slot[kind] = bad;
        return bad;
      } catch {
        // Fall through to inert placeholder for partial test mocks.
      } finally {
        if (pushed) void d.popErrorScope?.().catch(() => {});
      }
    }
    const fallback = { label: '', getBindGroupLayout: () => ({ label: '' }) };
    slot[kind] = fallback as unknown as GPURenderPipeline & GPUComputePipeline;
    return fallback;
  }

  /**
   * Carries out synchronous device.createRenderPipeline / createComputePipeline via create*PipelineAsync when the
   * host can resume paused rings: offloads shader compilation off Chromium's CrGpuMain thread (avoiding multi-second
   * Viz stalls on heavy apps), pausing the ring only if a subsequent command uses the pipeline before it settles.
   * Errors from pipelines started inside active pushErrorScope() calls are routed to the innermost matching scope
   * and awaited before popErrorScope() answers, preserving WebGPU error-scope semantics.
   */
  createPipeline(kind: 'Render' | 'Compute', device: unknown, [id]: number[], _future: number, [descriptor]: unknown[]): void {
    const d = device as GPUDevice;
    if (this.idInUse(id)) throw new RingError(`object ${id} made twice`);
    const sync = (): void => {
      const p = kind === 'Render' ? d.createRenderPipeline(descriptor as GPURenderPipelineDescriptor) : d.createComputePipeline(descriptor as GPUComputePipelineDescriptor);
      this.made(id, p, d);
    };
    if (!this.host.resume) return sync();
    const fn = kind === 'Render' ? d.createRenderPipelineAsync : d.createComputePipelineAsync;
    if (typeof fn !== 'function') return sync();
    const ds = this.errorScopes.get(d);
    const valScope = ds?.top.validation;
    const intScope = ds?.top.internal;
    const seq = ++this.pipelineSeq;
    const made = (fn as (desc: unknown) => Promise<GPURenderPipeline | GPUComputePipeline>).call(d, descriptor);
    const entry = { released: false };
    this.pendingPipelines.set(id, entry);
    this.inFlightPipelines++;
    this.devicePending.set(d, (this.devicePending.get(d) ?? 0) + 1);
    const clearPending = (): void => {
      if (this.pendingPipelines.get(id) === entry) this.pendingPipelines.delete(id);
    };
    const done: Promise<void> = made
      .then(
        (p) => {
          clearPending();
          if (!this.closed && !entry.released) this.made(id, p, d);
        },
        (err: GPUPipelineError | Error) => {
          clearPending();
          if (this.closed) return;
          if (!entry.released) this.made(id, this.invalidPipeline(kind, d), d);
          if (this.lostDevices.has(d)) return;
          const type = (err as GPUPipelineError)?.reason === 'internal' ? 'internal' : 'validation';
          const msg = `device.create_${kind.toLowerCase()}_pipeline: ${String(err?.message ?? err)}`;
          const targetScope = type === 'internal' ? intScope : valScope;
          if (targetScope) {
            if (!targetScope.error || seq < targetScope.error.seq) targetScope.error = { type, message: msg, seq };
            return;
          }
          this.uncaptured(d, type, msg);
        },
      )
      .finally(() => {
        clearPending();
        this.inFlightPipelines--;
        const left = (this.devicePending.get(d) ?? 1) - 1;
        if (left > 0) this.devicePending.set(d, left);
        else this.devicePending.delete(d);
        valScope?.pending.delete(done);
        intScope?.pending.delete(done);
        if (!this.closed) this.host.resume?.();
      });
    valScope?.pending.add(done);
    intScope?.pending.add(done);
  }

  onSubmittedWorkDone(queue: unknown, _made: number[], future: number): void {
    (queue as GPUQueue).onSubmittedWorkDone().then(
      () => this.done(future, value('queue_work_done_status', 'success'), ''),
      (err) => this.done(future, value('queue_work_done_status', 'error'), String(err?.message ?? err)),
    );
  }

  createPipelineAsync(kind: 'Render' | 'Compute', device: unknown, [id]: number[], future: number, [descriptor]: unknown[]): void {
    const d = device as GPUDevice;
    if (this.idInUse(id)) throw new RingError(`object ${id} made twice`);
    const made = kind === 'Render' ? d.createRenderPipelineAsync(descriptor as GPURenderPipelineDescriptor) : d.createComputePipelineAsync(descriptor as GPUComputePipelineDescriptor);
    const entry = { released: false };
    this.pendingAsync.set(id, entry);
    const tracked = !!this.host.resume;
    if (tracked) this.inFlightPipelines++;
    const clearPending = (): void => {
      if (this.pendingAsync.get(id) === entry) this.pendingAsync.delete(id);
    };
    made
      .then(
        (p) => {
          clearPending();
          if (this.closed) return;
          if (!entry.released) this.made(id, p, d);
          this.done(future, value('create_pipeline_async_status', 'success'), '');
        },
        (err: GPUPipelineError | Error) => {
          clearPending();
          if (this.closed) return;
          if (!entry.released) this.objects.set(id, null);
          const status = (err as GPUPipelineError).reason === 'internal' ? 'internal-error' : 'validation-error';
          this.done(future, value('create_pipeline_async_status', status), String(err?.message ?? err));
        },
      )
      .finally(() => {
        clearPending();
        if (tracked) {
          this.inFlightPipelines--;
          if (!this.closed) this.host.resume?.();
        }
      });
  }

  getCompilationInfo(module: unknown, _made: number[], future: number): void {
    (module as GPUShaderModule).getCompilationInfo().then(
      (info) => {
        const p = new Payload();
        p.word(info.messages.length);
        for (const m of info.messages) {
          p.string(m.message);
          p.word(value('compilation_message_type', m.type));
          for (const v of [m.lineNum, m.linePos, m.offset, m.length]) p.word(v).word(0);
        }
        this.done(future, value('compilation_info_request_status', 'success'), '', p.parts);
      },
      () => this.done(future, value('compilation_info_request_status', 'success'), '', new Payload().word(0).parts),
    );
  }

  createSurface(_instance: unknown, [id]: number[]): void {
    if (this.idInUse(id)) throw new RingError(`object ${id} made twice`);
    const s: Surface = { id, page: undefined, canvas: null, context: null, config: null, texture: null, presented: null, spare: null, captures: [], since: 0 };
    const key = (id | SURFACE_KEY) >>> 0;
    if (this.early.has(key)) {
      s.page = this.early.get(key);
      this.early.delete(key);
    }
    this.surfaces.set(id, s);
    this.objects.set(id, s);
  }

  private dropTextures(s: Surface): void {
    s.texture?.destroy();
    s.presented?.destroy();
    s.spare?.destroy();
    s.texture = null;
    s.presented = null;
    s.spare = null;
  }

  configure(surface: unknown, _made: number[], _future: number, [config]: unknown[]): void {
    const s = surface as Surface;
    const c = config as Surface['config'] & { presentMode?: string };
    s.config = { device: c!.device, format: c!.format, usage: c!.usage ?? TEXTURE_RENDER_ATTACHMENT, width: Math.max(1, c!.width), height: Math.max(1, c!.height), viewFormats: c!.viewFormats ?? [], alphaMode: c!.alphaMode ?? 'auto' };
    this.dropTextures(s);
  }

  unconfigure(surface: unknown): void {
    const s = surface as Surface;
    s.config = null;
    this.dropTextures(s);
    s.context?.unconfigure();
  }

  // --- surfaces ----------------------------------------------------------------------------------------------------

  /** The display says which canvas surface `key` has (null: none, there is no page). */
  canvas(key: number, canvas: OffscreenCanvas | null): void {
    const s = this.surfaces.get(key & ~SURFACE_KEY);
    key >>>= 0;
    if (!s) {
      this.early.set(key, canvas);
      return;
    }
    s.page = canvas;
    s.context = null;
    s.canvas = null;
  }

  /**
   * The texture a frame of `s` is drawn into: reuses `spare` (the previous presented texture) when available so
   * multi-frame surfaces ping-pong two textures without per-frame allocation, while keeping `presented` untouched.
   */
  private frameTexture(s: Surface): GPUTexture | null {
    const c = s.config;
    if (!c) return null;
    if (!s.texture) {
      if (s.spare) {
        s.texture = s.spare;
        s.spare = null;
      } else {
        s.texture = c.device.createTexture({
          label: `surface ${s.id}`,
          size: [c.width, c.height],
          format: c.format,
          usage: c.usage | TEXTURE_COPY_SRC,
          viewFormats: c.viewFormats,
        });
      }
    }
    return s.texture;
  }

  /** wgpuSurfacePresent: the frame's texture copied into the window's canvas, retained as `presented`, and given to captures waiting for it. */
  private present(id: number): boolean {
    const s = this.surfaces.get(id);
    const c = s?.config;
    const src = s?.texture ?? s?.presented;
    if (!s || !c || !src) return false;
    try {
      if (!s.context) {
        s.canvas = s.page ?? this.host.canvas(c.width, c.height);
        s.context = s.canvas.getContext('webgpu') as GPUCanvasContext | null;
        if (!s.context) throw new Error('the window\'s canvas has no WebGPU context (it has another kind already)');
      }
      const canvas = s.canvas!;
      if (canvas.width !== c.width || canvas.height !== c.height) {
        canvas.width = c.width;
        canvas.height = c.height;
      }
      const format = c.format.replace('-srgb', '') as GPUTextureFormat;
      const alphaMode = c.alphaMode === 'premultiplied' ? 'premultiplied' : 'opaque';
      const conf = s.context.getConfiguration?.();
      if (!conf || conf.device !== c.device || conf.format !== format || conf.alphaMode !== alphaMode) {
        s.context.configure({ device: c.device, format, usage: TEXTURE_RENDER_ATTACHMENT | TEXTURE_COPY_DST, alphaMode });
      }
      const encoder = c.device.createCommandEncoder({ label: `present ${s.id}` });
      encoder.copyTextureToTexture({ texture: src }, { texture: s.context.getCurrentTexture() }, [c.width, c.height]);
      c.device.queue.submit([encoder.finish()]);
      if (s.texture) {
        const prev = s.presented;
        s.presented = s.texture;
        s.texture = null;
        s.spare = prev;
      }
      if (s.captures.length) {
        const ready: number[] = [];
        const keep: CaptureReq[] = [];
        for (const req of s.captures) {
          if (!req.width || (req.width === c.width && req.height === c.height)) ready.push(req.id);
          else keep.push(req);
        }
        s.captures = keep;
        if (ready.length) this.capture(s, ready);
      }
      this.presents++;
      return true;
    } catch (err) {
      this.uncaptured(c.device, 'validation', `surface.present: ${(err as Error)?.message ?? err}`);
      return false;
    }
  }

  /**
   * The last presented frame of surface `key` (matching `width` × `height`, if given), or its next frame if none was
   * presented at that size yet, for box.display.screenshot().
   */
  captureNext(id: number, key: number, width?: number, height?: number): void {
    const s = this.surfaces.get(key & ~SURFACE_KEY);
    if (!s) {
      this.host.captured(id, 0, 0, null);
      return;
    }
    if (s.presented && s.config && (!width || (s.config.width === width && s.config.height === height))) {
      this.capture(s, [id]);
      return;
    }
    s.captures.push({ id, width, height });
  }

  /** The last presented frame in `s.presented` read back, RGBA rows top to bottom, for captures `ids`. */
  private capture(s: Surface, ids: number[]): void {
    const c = s.config!;
    const texture = s.presented!;
    const bgra = c.format.startsWith('bgra8');
    if (!bgra && !c.format.startsWith('rgba8')) {
      for (const id of ids) this.host.captured(id, 0, 0, null);
      return;
    }
    const row = Math.ceil((c.width * 4) / 256) * 256;
    let buffer: GPUBuffer;
    try {
      buffer = c.device.createBuffer({ size: row * c.height, usage: BUFFER_COPY_DST | BUFFER_MAP_READ });
      const encoder = c.device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: row }, [c.width, c.height]);
      c.device.queue.submit([encoder.finish()]);
    } catch {
      for (const id of ids) this.host.captured(id, 0, 0, null);
      return;
    }
    for (const id of ids) this.host.capturing?.(id);
    const [w, h] = [c.width, c.height];
    buffer.mapAsync(MAP_READ).then(
      () => {
        if (this.closed) {
          buffer.destroy();
          return;
        }
        const src = new Uint8Array(buffer.getMappedRange());
        const out = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) out.set(src.subarray(y * row, y * row + w * 4), y * w * 4);
        buffer.destroy();
        if (bgra) for (let p = 0; p < out.length; p += 4) [out[p], out[p + 2]] = [out[p + 2], out[p]];
        if (c.alphaMode !== 'premultiplied') for (let p = 3; p < out.length; p += 4) out[p] = 255;
        ids.forEach((id, i) => this.host.captured(id, w, h, i === ids.length - 1 ? out : out.slice()));
      },
      () => {
        buffer.destroy();
        if (!this.closed) ids.forEach((id) => this.host.captured(id, 0, 0, null));
      },
    );
  }

  // --- events ------------------------------------------------------------------------------------------------------

  /** Future `future` is done: its status, message, and what else its method gives (`words` before, `parts` after). */
  private done(future: number, status: number, message: string, parts: Payload['parts'] = [], words: number[] = []): void {
    const p = new Payload();
    p.string(message);
    p.parts.push(...parts);
    this.event(EVENT.future, [future, status, words[0] ?? 0, words[1] ?? 0], p.bytes());
  }

  private uncaptured(device: GPUDevice | undefined, type: string, message: string): void {
    const id = device ? this.deviceIds.get(device) : undefined;
    if (!id) {
      this.host.log(`WebGPU: ${message}`);
      return;
    }
    this.event(EVENT.error, [id, value('error_type', type)], new Payload().string(message).bytes());
  }

  private event(op: number, args: number[], bytes: Uint8Array): void {
    if (this.closed) return;
    this.pending.push([op, args, bytes]);
    this.flushEvents();
  }

  /** Puts the events waiting for room; tries again soon while some still wait. */
  private flushEvents(): void {
    const ring = this.events;
    if (!ring || !this.pending.length) return;
    let put = false;
    while (this.pending.length) {
      const [op, args, bytes] = this.pending[0];
      if (!ring.put(op, args, bytes, [], false)) break;
      this.pending.shift();
      put = true;
    }
    if (put) ring.ring();
    if (this.pending.length && !this.retry) {
      this.retry = setTimeout(() => {
        this.retry = null;
        this.flushEvents();
      }, 1);
    }
  }

  /** An adapter's or a device's: its info, features, limits, and the canvas format this browser prefers. */
  private described(info: GPUAdapterInfo, features: GPUSupportedFeatures, limits: GPUSupportedLimits, gpu: GPU): Payload['parts'] {
    const p = new Payload();
    for (const s of [info.vendor, info.architecture, info.device, info.description]) p.string(s ?? '');
    p.word(value('adapter_type', info.isFallbackAdapter ? 'cpu' : 'unknown'));
    p.word(info.subgroupMinSize ?? 0).word(info.subgroupMaxSize ?? 0);
    const fs = [...features].map((f) => value('feature_name', f)).filter((v) => v > 0);
    p.word(fs.length);
    for (const f of fs) p.word(f);
    const ls = STRUCTS.limits.members;
    p.word(ls.length);
    for (const [m] of ls) {
      const v = (limits as unknown as Record<string, number | undefined>)[camel(m)];
      if (v === undefined) p.word(0xffffffff).word(0xffffffff);
      else p.word(v % 0x100000000).word(Math.floor(v / 0x100000000));
    }
    p.word(value('texture_format', gpu.getPreferredCanvasFormat()));
    return p.parts;
  }

  // --- the end -----------------------------------------------------------------------------------------------------

  /**
   * Nothing more will be answered (a ring with webgpu.h's commands was given up: what it held after the bad command is
   * never read; or the session ends): the event ring is lost, and every thread's wait on it ends (WaitAny's error).
   */
  lose(): void {
    if (this.events) loseRing(this.events.i32.buffer, this.events.base);
  }

  /** Lets go of everything: devices destroyed (their memory goes at once), canvases unconfigured. */
  close(): void {
    this.lose();
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    for (const s of this.surfaces.values()) {
      s.context?.unconfigure();
      for (const req of s.captures) this.host.captured(req.id, 0, 0, null);
    }
    for (const d of this.deviceIds.keys()) d.destroy();
    this.surfaces.clear();
    this.objects.clear();
    this.pendingPipelines.clear();
    this.pendingAsync.clear();
    this.deviceIds.clear();
  }

  private mapAsync(buffer: GPUBuffer, future: number, mode: number, offset: number, size: number, ptr: number): void {
    const status = (s: string): number => value('map_async_status', s);
    buffer.mapAsync(mode, offset, size).then(
      () => {
        // The mapped bytes into the library's copy, read or write alike (a write mapping starts with what is there).
        const dst = this.mem.bytes(ptr, size);
        if (!dst) return this.done(future, status('error'), `the buffer's copy at ${ptr} is not in the memory`);
        dst.set(new Uint8Array(buffer.getMappedRange(offset, size)));
        this.done(future, status('success'), '');
      },
      (err) => this.done(future, status(err?.name === 'AbortError' ? 'aborted' : 'error'), String(err?.message ?? err)),
    );
  }
}

/** A decoder whose value `sentinel` (webgpu.h's "undefined": all ones, NaN) means none. */
function undefinedAt(sentinel: number, d: (w: Words) => number): Dec {
  return Number.isNaN(sentinel)
    ? (w) => {
        const v = d(w);
        return Number.isNaN(v) ? undefined : v;
      }
    : (w) => {
        const v = d(w);
        return v === sentinel ? undefined : v;
      };
}

/** WebGPU's error's type, as error_type's value. */
function errorType(err: GPUError): string {
  if (typeof GPUValidationError !== 'undefined' && err instanceof GPUValidationError) return 'validation';
  if (typeof GPUOutOfMemoryError !== 'undefined' && err instanceof GPUOutOfMemoryError) return 'out-of-memory';
  if (typeof GPUInternalError !== 'undefined' && err instanceof GPUInternalError) return 'internal';
  return 'unknown';
}

/** Words and strings for the event ring, as the library reads them. */
class Payload {
  readonly parts: (number | Uint8Array)[] = [];
  private static readonly text = new TextEncoder();
  word(v: number): this {
    this.parts.push(v >>> 0);
    return this;
  }
  string(s: string): this {
    const b = Payload.text.encode(s);
    this.parts.push(b.length, b);
    return this;
  }
  bytes(): Uint8Array {
    let n = 0;
    for (const p of this.parts) n += typeof p === 'number' ? 4 : Math.ceil(p.length / 4) * 4;
    const out = new Uint8Array(n);
    const dv = new DataView(out.buffer);
    let at = 0;
    for (const p of this.parts) {
      if (typeof p === 'number') {
        dv.setUint32(at, p, true);
        at += 4;
      } else {
        out.set(p, at);
        at += Math.ceil(p.length / 4) * 4;
      }
    }
    return out;
  }
}

/** The structs that are in chains, by sType. */
const EXTENSIONS: Record<number, string> = Object.fromEntries(Object.entries(STRUCTS).filter(([, s]) => s.chain === 'ext').map(([n, s]) => [s.sType!, n]));

/** Where webgpu.h's structs and WebGPU's JS dictionaries differ: the decoded struct made WebGPU's. */
const FIX: Record<string, (o: Record<string, unknown>) => unknown> = {
  // A resource: a buffer (with its range), a sampler or a texture view.
  bind_group_entry: ({ binding, buffer, offset, size, sampler, textureView }) => ({ binding, resource: buffer ? { buffer, offset, size } : (sampler ?? textureView) }),
  // The kinds of binding that are not used are left out.
  bind_group_layout_entry: (o) => {
    for (const k of ['buffer', 'sampler', 'texture', 'storageTexture']) {
      const v = o[k] as Record<string, unknown> | undefined;
      if (v && Object.values(v).includes('binding-not-used')) delete o[k];
    }
    return o;
  },
  // WebGPU's buffer copy has the layout's members itself.
  texel_copy_buffer_info: ({ layout, buffer }) => ({ ...(layout as object), buffer }),
  // A hole in the attachments.
  render_pass_color_attachment: (o) => (o.view ? o : null),
  // No layout: the pipeline's own.
  render_pipeline_descriptor: (o) => ({ layout: 'auto', ...o }),
  compute_pipeline_descriptor: (o) => ({ layout: 'auto', ...o }),
  // SPIR-V is not WebGPU's: a shader module without code (its error says so).
  shader_source_SPIRV: () => ({ code: undefined }),
};

const methodOp = (key: string): number => METHODS.find(([, o, m]) => `${o}.${m}` === key)![0];
const MAP_ASYNC = methodOp('buffer.map_async');
const UNMAP = methodOp('buffer.unmap');
const WRITE_BUFFER = methodOp('queue.write_buffer');
const WRITE_TEXTURE = methodOp('queue.write_texture');
const GET_CURRENT_TEXTURE = methodOp('surface.get_current_texture');
const PRESENT = methodOp('surface.present');
const DEVICE_DESTROY = methodOp('device.destroy');
const CREATE_PIPELINE = new Set(['device.create_render_pipeline', 'device.create_compute_pipeline', 'device.create_render_pipeline_async', 'device.create_compute_pipeline_async'].map(methodOp));
const SET_IMMEDIATES = new Set(['render_pass_encoder', 'compute_pass_encoder', 'render_bundle_encoder'].map((o) => methodOp(`${o}.set_immediates`)));
const SET_PIPELINE = new Set(['render_pass_encoder', 'compute_pass_encoder', 'render_bundle_encoder'].map((o) => methodOp(`${o}.set_pipeline`)));
const PIPELINE_SELF = new Set(['render_pipeline.get_bind_group_layout', 'compute_pipeline.get_bind_group_layout', 'render_pipeline.set_label', 'compute_pipeline.set_label'].map(methodOp));

type Own = (this: WebGpuSession, target: unknown, made: number[], future: number, args: unknown[]) => void;
/** The methods the worker carries out by hand (after the generic decoding of their arguments). */
const OWN_JS: Record<string, Own> = {
  'instance.request_adapter': WebGpuSession.prototype.requestAdapter,
  'instance.create_surface': WebGpuSession.prototype.createSurface,
  'adapter.request_device': WebGpuSession.prototype.requestDevice,
  'device.destroy': WebGpuSession.prototype.destroyDevice,
  'device.push_error_scope': WebGpuSession.prototype.pushErrorScope,
  'device.pop_error_scope': WebGpuSession.prototype.popErrorScope,
  'device.create_render_pipeline': function (t, m, f, a) {
    this.createPipeline('Render', t, m, f, a);
  },
  'device.create_compute_pipeline': function (t, m, f, a) {
    this.createPipeline('Compute', t, m, f, a);
  },
  'device.create_render_pipeline_async': function (t, m, f, a) {
    this.createPipelineAsync('Render', t, m, f, a);
  },
  'device.create_compute_pipeline_async': function (t, m, f, a) {
    this.createPipelineAsync('Compute', t, m, f, a);
  },
  'queue.on_submitted_work_done': WebGpuSession.prototype.onSubmittedWorkDone,
  'shader_module.get_compilation_info': WebGpuSession.prototype.getCompilationInfo,
  'surface.configure': WebGpuSession.prototype.configure,
  'surface.unconfigure': WebGpuSession.prototype.unconfigure,
};

