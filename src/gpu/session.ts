// One process's GPU in its GPU worker (docs/gui.md GPU Worker、命令环与隔离约束): its EGL contexts and surfaces as the worker has them,
// and the rings of its threads, read in turn. A context is a WebGL 2 context, made when it is first made current,
// on the canvas of the surface it is made current with: a window's canvas from the page, so that its frames go
// straight to the page (or a canvas of the worker's own where no page shows the display, a pbuffer, none for
// surfaceless). A window whose context draws on another canvas (made current with another surface first, or
// shown on a page only later) gets each frame as an ImageBitmap (slower: the minimal prototype measured it).
// webgpu.h's commands (isWebGpu) and surfaces (keys with SURFACE_KEY) go to the session's WebGPU
// (webgpu.ts, gpu.webgpu.js), which the worker loads the first time one comes (SessionHost.webgpu).

import { CONTEXT_ALPHA, CONTEXT_ANTIALIAS, CONTEXT_DEPTH, CONTEXT_PRESERVE, CONTEXT_STENCIL, COMMANDS, DATA_POINTER, OPS, SURFACE_PBUFFER, SURFACE_WINDOW } from './commands.ts';
import { GlesContext, isGl, type FrontBuffer, type ProcessMemory } from './gles.ts';
import { isRingError, RingError, type Command, type RingReader } from './ring.ts';
import type { VulkanSession } from './vulkan.ts';
import { isVulkan } from './vulkan-ops.ts';
import type { WebGpuSession, WebGpuWait } from './webgpu.ts';
import { isWebGpu, SURFACE_KEY } from './webgpu-ops.ts';

/** EGL's errors that h5MakeCurrent answers (0: none). */
export const EGL_BAD_ACCESS = 0x3002;
export const EGL_BAD_ALLOC = 0x3003;
export const EGL_BAD_CONTEXT = 0x3006;
export const EGL_BAD_SURFACE = 0x300d;
/** How long a context waits for the display to say which canvas its window has before drawing into its own. */
export const CANVAS_WAIT_MS = 5000;

/** The process's memory, its buffer taken again when it grew (V8 tells other threads of growth lazily: grow(0) makes it look). */
export class WasmMemory implements ProcessMemory {
  private readonly memory: WebAssembly.Memory;
  private u8: Uint8Array;
  constructor(memory: WebAssembly.Memory) {
    this.memory = memory;
    this.u8 = new Uint8Array(memory.buffer);
  }
  /** The memory's buffer as it is now (a ring may be where it has grown since). */
  buffer(): ArrayBufferLike {
    this.memory.grow(0);
    this.u8 = new Uint8Array(this.memory.buffer);
    return this.u8.buffer;
  }
  bytes(ptr: number, len: number): Uint8Array | null {
    if (!Number.isSafeInteger(ptr) || !Number.isSafeInteger(len) || ptr < 0 || len < 0) return null;
    if (ptr + len > this.u8.byteLength) this.buffer();
    return ptr + len <= this.u8.byteLength ? this.u8.subarray(ptr, ptr + len) : null;
  }
}

/** What the session needs of its worker: canvases of its own, and what goes to the kernel. */
export interface SessionHost {
  canvas(width: number, height: number): OffscreenCanvas;
  capturing?(id: number): void;
  captured(id: number, width: number, height: number, rgba: Uint8Array | null): void;
  ringError(base: number, message: string): void;
  ringClosed?(base: number): void;
  log(message: string): void;
  now(): number;
  /** The session's WebGPU, made (and its script loaded) the first time; RingError if it cannot be (none: no WebGPU). */
  webgpu?(): WebGpuSession;
  /** The session's Vulkan-on-WebGPU backend, made (and gpu.vulkan.js loaded) on first Vulkan command. */
  vulkan?(): VulkanSession;
}

interface Context {
  id: number;
  version: number;
  bits: number;
  samples: number;
  gles: GlesContext | null;
  canvas: OffscreenCanvas | null;
  /** The ring it is current on. */
  ring: Ring | null;
}

interface CaptureReq {
  id: number;
  width?: number;
  height?: number;
}

interface Surface {
  id: number;
  kind: number;
  width: number;
  height: number;
  /** A window's canvas on the page: undefined until the display says, null for none. */
  page: OffscreenCanvas | null | undefined;
  /** Its frames as bitmaps on the page's canvas, when its context draws on another. */
  bitmap: ImageBitmapRenderingContext | null;
  /** The colour buffer of its last swapped frame (in `ctx`), read at once by screenshot(); not valid once resized. */
  front: { ctx: Context; buf: FrontBuffer; valid: boolean } | null;
  /** Captures waiting for a swapped frame (of their expected size, when given). */
  captures: CaptureReq[];
}

/** Why a ring is paused: an EGL window surface canvas wait, or a WebGPU wait (surface canvas or async pipeline). */
export type RingWait =
  | { kind: 'egl'; surface: number; since: number }
  | { kind: 'webgpu'; wait: WebGpuWait; since: number };

/**
 * A thread's ring: what is current on it, what it is paused waiting for (since when), and whether it carried
 * webgpu.h's commands (given up, the futures put after the bad command are never answered: WebGpuSession.lose()).
 */
export interface Ring {
  reader: RingReader;
  context: Context | null;
  draw: Surface | null;
  waiting: RingWait | null;
  webgpu: boolean;
  vulkan: boolean;
}

export class GpuSession {
  private readonly host: SessionHost;
  readonly mem: ProcessMemory;
  readonly rings = new Map<number, Ring>();
  private readonly contexts = new Map<number, Context>();
  private readonly surfaces = new Map<number, Surface>();
  /** Canvases the display gave before their surfaces came. */
  private readonly early = new Map<number, OffscreenCanvas | null>();
  /** Frames swapped, ever: the worker lets the browser show them before it goes on (worker.ts). */
  swaps = 0;
  /** Times a ring stopped at a command that waits for the browser (a fence, a query): the worker lets it have a turn. */
  yields = 0;
  /** webgpu.h's, once a command of it came. */
  private wgpu: WebGpuSession | null = null;
  /** Vulkan-on-WebGPU's, once a Vulkan command came. */
  private vk: VulkanSession | null = null;

  constructor(host: SessionHost, mem: ProcessMemory) {
    this.host = host;
    this.mem = mem;
  }

  /** A thread's ring, to be read; null if the ring there is read already (a ring where a closed one was is another). */
  addRing(reader: RingReader): Ring | null {
    if (this.rings.has(reader.base)) return null;
    const ring: Ring = { reader, context: null, draw: null, waiting: null, webgpu: false, vulkan: false };
    this.rings.set(reader.base, ring);
    return ring;
  }

  /** Carries out what ring `ring` has, up to a frame swapped, `deadline`, or a command that waits (a window's canvas or async Vulkan): false then. */
  serve(ring: Ring, deadline = Infinity): boolean {
    const r = ring.reader;
    try {
      for (;;) {
        if (r.lost) return true;
        if (ring.vulkan && this.vk?.isPending(r.base)) return false;
        // Most commands are GL's, for the current context: it carries them out up to the next of the worker's own.
        const gles = ring.context?.gles;
        const c = gles ? gles.serve(r, this.mem, deadline) : r.next();
        if (!c) {
          if (gles?.waiting) this.yields++;
          return true;
        }
        if (this.mustWait(ring, c)) return false;
        r.advance(c);
        let presented = false;
        if (isVulkan(c.op)) {
          ring.vulkan = true;
          if (this.vulkan().run(r, c)) return false;
        } else {
          presented = this.run(ring, c);
        }
        // A frame swapped: the browser shows it once the worker's task ends, so the next one waits for another.
        if (!this.rings.has(r.base) || c.op === OPS.h5Swap || presented || r.lost) return true;
        if (deadline !== Infinity && this.host.now() >= deadline) {
          this.yields++;
          return true;
        }
      }
    } catch (err) {
      if (!isRingError(err)) throw err;
      this.dropRing(ring, err.message);
      return true;
    } finally {
      if (this.rings.has(r.base) && !r.lost) r.done();
    }
  }

  private dropRing(ring: Ring, why: string): void {
    this.rings.delete(ring.reader.base);
    if (ring.context?.ring === ring) ring.context.ring = null;
    ring.reader.lose();
    if (ring.webgpu) this.wgpu?.lose();
    if (ring.vulkan) this.vk?.dropRing(ring.reader.base);
    this.host.ringError(ring.reader.base, why);
  }

  /** webgpu.h's part of the session, made the first time (the canvases the display gave it before go to it). */
  private webgpu(): WebGpuSession {
    if (this.wgpu) return this.wgpu;
    if (!this.host.webgpu) throw new RingError('a WebGPU command where the worker has no WebGPU');
    const w = (this.wgpu = this.host.webgpu());
    for (const [key, canvas] of this.early) {
      if (!(key & SURFACE_KEY)) continue;
      this.early.delete(key);
      w.canvas(key, canvas);
    }
    return w;
  }

  /** Vulkan-on-WebGPU's part of the session, loaded on demand on first Vulkan command. */
  private vulkan(): VulkanSession {
    if (this.vk) return this.vk;
    if (!this.host.vulkan) throw new RingError('a Vulkan command where the worker has no Vulkan');
    return (this.vk = this.host.vulkan());
  }

  /** The display says which canvas window `id` has (null: none, there is no page). */
  canvas(id: number, canvas: OffscreenCanvas | null): void {
    if (id & SURFACE_KEY && this.wgpu) return this.wgpu.canvas(id, canvas);
    const s = this.surfaces.get(id);
    if (!s) {
      this.early.set(id, canvas);
      return;
    }
    s.page = canvas;
    // Shown on a page only now: its context draws elsewhere already.
    const home = [...this.contexts.values()].some((c) => c.canvas && c.canvas !== canvas && c.ring?.draw === s);
    if (canvas && home) s.bitmap = canvas.getContext('bitmaprenderer');
  }

  /** Rings whose wait condition (canvas from the display, timeout, or async pipeline) is satisfied: to be served again. */
  ready(): Ring[] {
    const now = this.host.now();
    return [...this.rings.values()].filter((r) => {
      if (!r.waiting) return false;
      if (r.waiting.kind === 'webgpu') {
        if (!this.wgpu?.waitReady(r.waiting.wait)) return false;
        r.waiting = null;
        return true;
      }
      const s = this.surfaces.get(r.waiting.surface);
      if (s && s.page === undefined && now - r.waiting.since < CANVAS_WAIT_MS) return false;
      if (s && s.page === undefined) {
        this.host.log(`EGL: the display said nothing of window surface ${s.id}'s canvas in ${CANVAS_WAIT_MS} ms: drawn into the worker's own`);
        s.page = null;
      }
      r.waiting = null;
      return true;
    });
  }

  /**
   * The surface's last swapped frame (matching `width` × `height`, if given), or its next frame if none was swapped at
   * that size yet, for box.display.screenshot().
   */
  capture(id: number, surface: number, width?: number, height?: number): void {
    if (surface & SURFACE_KEY) {
      if (this.wgpu) this.wgpu.captureNext(id, surface, width, height);
      else this.host.captured(id, 0, 0, null);
      return;
    }
    const s = this.surfaces.get(surface);
    if (!s) {
      this.host.captured(id, 0, 0, null);
      return;
    }
    const f = s.front;
    if (f && f.valid && f.ctx.gles && !f.ctx.gles.gl.isContextLost?.() && (!width || (f.buf.width === width && f.buf.height === height))) {
      this.host.capturing?.(id);
      this.host.captured(id, f.buf.width, f.buf.height, this.read(f.ctx.gles, f.buf));
      return;
    }
    s.captures.push({ id, width, height });
  }

  /** Lets go of everything: contexts lost, rings no more read. */
  close(): void {
    this.wgpu?.close();
    this.vk?.close();
    for (const c of this.contexts.values()) c.gles?.destroy();
    for (const s of this.surfaces.values()) {
      s.front = null;
      for (const req of s.captures) this.host.captured(req.id, 0, 0, null);
    }
    this.contexts.clear();
    this.surfaces.clear();
    this.rings.clear();
  }

  private dropFront(s: Surface): void {
    if (!s.front) return;
    s.front.ctx.gles?.deleteFront(s.front.buf);
    s.front = null;
  }

  /** Whether command `c` must pause the ring (waiting for a window canvas or an async WebGPU pipeline condition). */
  private mustWait(ring: Ring, c: Command): boolean {
    if (isWebGpu(c.op)) {
      const wait = this.webgpu().mustWait(ring.reader, c);
      if (wait === null) return false;
      ring.waiting = { kind: 'webgpu', wait, since: this.host.now() };
      return true;
    }
    if (c.op !== OPS.h5MakeCurrent) return false;
    const i32 = ring.reader.i32;
    const ctx = this.contexts.get(i32[c.at]);
    const draw = this.surfaces.get(i32[c.at + 1]);
    if (!ctx || ctx.gles || !draw || draw.kind !== SURFACE_WINDOW || draw.page !== undefined) return false;
    ring.waiting ??= { kind: 'egl', surface: draw.id, since: this.host.now() };
    return true;
  }

  /** Carries out command `c`; true if it presented a WebGPU surface's frame. */
  private run(ring: Ring, c: Command): boolean {
    const r = ring.reader;
    if (isWebGpu(c.op)) {
      ring.webgpu = true;
      const presented = this.webgpu().run(r, c);
      if (presented) this.swaps++;
      return presented;
    }
    this.runGles(ring, c);
    return false;
  }

  private runGles(ring: Ring, c: Command): void {
    const r = ring.reader;
    const spec = COMMANDS[c.op];
    // Not a command of this version: the ring is the process's own doing.
    if (!spec) throw new RingError(`no command of op ${c.op}`);
    if (isGl(c.op)) {
      // No context current (serve() gives the current one its commands): GL calls do nothing (those that answer, with nothing).
      if (spec.answers || (spec.data && r.i32[c.at + spec.args.length] === DATA_POINTER)) r.answer();
      return;
    }
    const w = (n: number): number => r.i32[c.at + n];
    switch (c.op) {
      case OPS.h5Sync:
        return r.answer();
      case OPS.h5CreateContext:
        this.contexts.set(w(0), { id: w(0), version: w(1), bits: w(2), samples: w(3), gles: null, canvas: null, ring: null });
        return;
      case OPS.h5DestroyContext: {
        const ctx = this.contexts.get(w(0));
        if (!ctx) return;
        for (const s of this.surfaces.values()) if (s.front?.ctx === ctx) s.front = null;
        ctx.gles?.destroy();
        this.contexts.delete(ctx.id);
        if (ctx.ring) ctx.ring.context = null;
        return;
      }
      case OPS.h5CreateSurface: {
        const id = w(0);
        const page = this.early.get(id);
        this.early.delete(id);
        this.surfaces.set(id, { id, kind: w(1), width: Math.max(1, w(2)), height: Math.max(1, w(3)), page: w(1) === SURFACE_WINDOW ? page : null, bitmap: null, front: null, captures: [] });
        return;
      }
      case OPS.h5DestroySurface: {
        const s = this.surfaces.get(w(0));
        if (!s) return;
        this.dropFront(s);
        for (const req of s.captures) this.host.captured(req.id, 0, 0, null);
        this.surfaces.delete(s.id);
        for (const x of this.rings.values()) if (x.draw === s) x.draw = null;
        return;
      }
      case OPS.h5ResizeSurface: {
        const s = this.surfaces.get(w(0));
        if (!s) return;
        const width = Math.max(1, w(1));
        const height = Math.max(1, w(2));
        if (s.width !== width || s.height !== height) {
          s.width = width;
          s.height = height;
          if (s.front) s.front.valid = false;
        }
        if (ring.draw === s && ring.context) this.fit(ring.context, s);
        return;
      }
      case OPS.h5MakeCurrent:
        return r.answer([this.makeCurrent(ring, w(0), w(1))]);
      case OPS.h5Swap:
        return this.swap(ring, w(0));
      case OPS.h5CloseRing:
        // The thread frees the ring once it sees all of it read: then it is not read again.
        r.done();
        this.rings.delete(r.base);
        if (ring.context?.ring === ring) ring.context.ring = null;
        this.host.ringClosed?.(r.base);
        return;
      case OPS.h5ClientArray:
      case OPS.h5String: {
        const gles = ring.context?.gles;
        if (gles) return gles.run(c, r, this.mem);
        if (c.op === OPS.h5String) r.answer([-1]);
        return;
      }
      default:
        // Not a command of this version: the ring is the process's own doing.
        throw new RingError(`no command of op ${c.op}`);
    }
  }

  /**
   * The context's canvas and its default framebuffer (GlesContext.size) the size of `s` (setting a size clears them,
   * so only when it changes).
   */
  private fit(ctx: Context, s: Surface): void {
    const canvas = ctx.canvas;
    if (canvas && (canvas.width !== s.width || canvas.height !== s.height)) {
      canvas.width = s.width;
      canvas.height = s.height;
    }
    const b = ctx.bits;
    ctx.gles?.size(s.width, s.height, { alpha: !!(b & CONTEXT_ALPHA), depth: !!(b & CONTEXT_DEPTH), stencil: !!(b & CONTEXT_STENCIL), samples: b & CONTEXT_ANTIALIAS ? ctx.samples : 0 });
  }

  /** h5MakeCurrent: answers 0 or EGL's error. */
  private makeCurrent(ring: Ring, contextId: number, drawId: number): number {
    if (contextId === 0) {
      if (ring.context?.ring === ring) ring.context.ring = null;
      ring.context = null;
      ring.draw = null;
      return 0;
    }
    const ctx = this.contexts.get(contextId);
    if (!ctx) return EGL_BAD_CONTEXT;
    const draw = drawId ? this.surfaces.get(drawId) : null;
    if (draw === undefined) return EGL_BAD_SURFACE;
    if (ctx.ring && ctx.ring !== ring) return EGL_BAD_ACCESS;
    if (!ctx.gles) {
      const canvas = (draw?.kind === SURFACE_WINDOW && draw.page) || this.host.canvas(draw?.width ?? 1, draw?.height ?? 1);
      // The canvas only gets the frames (GlesContext.present): its depth, stencil and samples are the default framebuffer's.
      const gl = canvas.getContext('webgl2', {
        alpha: !!(ctx.bits & CONTEXT_ALPHA),
        depth: false,
        stencil: false,
        antialias: false,
        preserveDrawingBuffer: !!(ctx.bits & CONTEXT_PRESERVE),
        premultipliedAlpha: true,
      }) as WebGL2RenderingContext | null;
      if (!gl) {
        this.host.log('EGL: no WebGL 2 context could be made (too many contexts, or lost)');
        return EGL_BAD_ALLOC;
      }
      ctx.gles = new GlesContext(gl, (m) => this.host.log(m), () => this.host.now());
      ctx.canvas = canvas;
    }
    if (ring.context && ring.context !== ctx && ring.context.ring === ring) ring.context.ring = null;
    ring.context = ctx;
    ring.draw = draw;
    ctx.ring = ring;
    if (draw) {
      // A window shown on a page whose context draws on another canvas: its frames go there as bitmaps.
      if (draw.kind === SURFACE_WINDOW && draw.page && draw.page !== ctx.canvas && !draw.bitmap) draw.bitmap = draw.page.getContext('bitmaprenderer');
      this.fit(ctx, draw);
    }
    return 0;
  }

  /** h5Swap: the frame of window `id` is done: on the page (straight, or as a bitmap), kept as its front, and to captures waiting for it. */
  private swap(ring: Ring, id: number): void {
    const s = this.surfaces.get(id);
    const ctx = ring.context;
    if (!s || !ctx?.gles || ring.draw !== s || s.kind === SURFACE_PBUFFER) return;
    this.swaps++;
    if (s.front && s.front.ctx !== ctx) this.dropFront(s);
    const buf = ctx.gles.present(s.front?.buf ?? null);
    s.front = buf && { ctx, buf, valid: true };
    if (buf && s.captures.length) {
      const { width, height } = buf;
      const ready: number[] = [];
      const keep: CaptureReq[] = [];
      for (const req of s.captures) {
        if (!req.width || (req.width === width && req.height === height)) ready.push(req.id);
        else keep.push(req);
      }
      s.captures = keep;
      if (ready.length) {
        for (const cid of ready) this.host.capturing?.(cid);
        const pixels = this.read(ctx.gles, buf);
        ready.forEach((cid, i) => this.host.captured(cid, width, height, i === ready.length - 1 ? pixels : pixels.slice()));
      }
    }
    if (s.bitmap) s.bitmap.transferFromImageBitmap(ctx.canvas!.transferToImageBitmap());
    // Firefox 155 shows a worker's WebGL frame drawn outside requestAnimationFrame only once it is flushed (the
    // minimal prototype: without it the page stayed blank; Chromium shows it either way).
    else if (s.page && s.page === ctx.canvas) ctx.gles.gl.flush();
  }

  /** The frame in `front`, RGBA, rows top to bottom (GL's are bottom to top). */
  private read(gles: GlesContext, front: FrontBuffer): Uint8Array {
    const gl = gles.gl;
    const { width, height } = front;
    const out = new Uint8Array(width * height * 4);
    // The process's state, as it was afterwards: what it reads from, and how pixels pack.
    const state: [number, unknown][] = [gl.READ_FRAMEBUFFER_BINDING, gl.PIXEL_PACK_BUFFER_BINDING, gl.PACK_ALIGNMENT, gl.PACK_ROW_LENGTH, gl.PACK_SKIP_ROWS, gl.PACK_SKIP_PIXELS].map((p) => [p, gl.getParameter(p)]);
    gles.readFront(front, (fb) => {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      for (const [p, v] of [[gl.PACK_ALIGNMENT, 4], [gl.PACK_ROW_LENGTH, 0], [gl.PACK_SKIP_ROWS, 0], [gl.PACK_SKIP_PIXELS, 0]]) gl.pixelStorei(p, v);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    });
    const [[, rf], [, pb], ...pack] = state;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, rf as WebGLFramebuffer | null);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pb as WebGLBuffer | null);
    for (const [p, v] of pack) gl.pixelStorei(p, v as number);
    const row = width * 4;
    const tmp = new Uint8Array(row);
    for (let y = 0; y < height >> 1; y++) {
      const a = y * row;
      const b = (height - 1 - y) * row;
      tmp.set(out.subarray(a, a + row));
      out.copyWithin(a, b, b + row);
      out.set(tmp, b);
    }
    if (!front.alpha) for (let p = 3; p < out.length; p += 4) out[p] = 255;
    return out;
  }
}
