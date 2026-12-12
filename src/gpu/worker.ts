// The GPU worker (dist/gpu.worker.js, docs/gui.md OpenGL ES → WebGL 2 桥与命令环): one for each process that uses OpenGL ES, started by the
// page (or the frame's document) when the kernel asks it for one (kernel/gpu.ts), with a port to the kernel. It
// gets the process's memory and its threads' rings (ring.ts), and carries out their commands on WebGL 2 contexts
// (session.ts, gles.ts); the display gives it the page's canvases of the windows the process draws with EGL. It
// never blocks (a worker that does shows no frames in Chromium and WebKit): it waits for a ring's bell with
// waitAsync, after looking for more work a little while. A process that uses webgpu.h gets the worker's WebGPU too
// (webgpu.ts: gpu.webgpu.js, loaded next to this script the first time it asks), on the same rings.

import { reliableWaitAsync, type WaitAsync } from '../shared/wait-async.ts';
import { stats } from './gles.ts';
import { GPU_API_WEBGPU, type FromGpu, type GpuStart, type ToGpu } from './protocol.ts';
import { isRingError, RingError, RingReader } from './ring.ts';
import { CANVAS_WAIT_MS, GpuSession, WasmMemory, type Ring } from './session.ts';
import type { VulkanSession } from './vulkan.ts';
import type { WebGpuSession } from './webgpu.ts';

declare const self: DedicatedWorkerGlobalScope;

/** How long, in ms, the worker keeps looking at a ring after its last command before it waits for the bell (the kernel's Platform.idleSpinMs). */
const SPIN_MS = 0.5;

/**
 * What it did, for measurements and tests (as the painter's self.h5boxPainter): rings, wake-ups, frames, captures,
 * the snapshots the library asked for (gles.ts, stats); the commands and bytes read, the ms spent on them (busy) and
 * looking for more before it waits (spin).
 */
const counts = { rings: 0, wakes: 0, turns: 0, swaps: 0, captures: 0, snapshots: 0, commands: 0, bytes: 0, busy: 0, spin: 0 };
Object.assign(self, { h5boxGpu: counts });

let port: MessagePort | null = null;
/** This script's address: its own, or where the page got it when it started it from a blob: URL (GpuStart.url). */
let scriptUrl = self.location?.href ?? '';
/** Cached WebGL 2 renderer from an earlier probe on this document or an idle gpu-probe message. */
let cachedRenderer: string | undefined;
let session: GpuSession | null = null;
/** The process's memory. */
let memory: WasmMemory | null = null;
let waitAsync: WaitAsync | null = null;
/** A macrotask soon: a MessageChannel round trip (setTimeout(0) is clamped). */
const soon = (() => {
  const ch = new MessageChannel();
  const queue: (() => void)[] = [];
  ch.port1.onmessage = () => queue.shift()?.();
  return (f: () => void): void => {
    queue.push(f);
    ch.port2.postMessage(0);
  };
})();

const send = (m: FromGpu, transfer: Transferable[] = []): void => port?.postMessage(m, transfer);

/** How long, in ms, the worker serves a ring before it lets the browser have a turn (its frames, messages). */
const TURN_MS = 8;

/**
 * Serves `ring` now, and again whenever its bell rings, until it goes. Commands that come while it looks are served at
 * once, in the same task; a frame swapped, or TURN_MS of work, ends the task first, so that the browser shows the frame.
 */
function loop(ring: Ring): void {
  const s = session;
  const started = performance.now();
  const deadline = started + TURN_MS;
  for (;;) {
    if (!s || s.rings.get(ring.reader.base) !== ring || ring.reader.lost) return;
    const bell = ring.reader.bell();
    const { swaps, yields } = s;
    const { commands, read } = ring.reader;
    const t0 = performance.now();
    const served = s.serve(ring, deadline);
    counts.busy += performance.now() - t0;
    counts.commands += ring.reader.commands - commands;
    counts.bytes += (ring.reader.read - read) >>> 0;
    if (!served) {
      // Only canvas waits (EGL or WebGPU surface present) have a CANVAS_WAIT_MS fallback timeout;
      // async WebGPU pipeline waits and async Vulkan commands wake directly via resume().
      if (ring.waiting && (ring.waiting.kind === 'egl' || ring.waiting.wait.kind === 'surface')) {
        setTimeout(resume, CANVAS_WAIT_MS + 10);
      }
      return;
    }
    if (s.rings.get(ring.reader.base) !== ring || ring.reader.lost) return;
    counts.swaps = s.swaps;
    counts.snapshots = stats.snapshots;
    // A frame swapped, a fence or query that is ready only after the browser's turn, or a long turn: the browser goes first.
    if (s.swaps !== swaps || s.yields !== yields || performance.now() >= deadline) {
      counts.turns++;
      return soon(() => loop(ring));
    }
    let more = false;
    const s0 = performance.now();
    for (const end = s0 + SPIN_MS; !more && performance.now() < end; ) {
      if (ring.reader.lost) return;
      more = ring.reader.bell() !== bell || ring.reader.pending() > 0;
    }
    counts.spin += performance.now() - s0;
    if (more) continue;
    const w = waitAsync!(ring.reader.i32, ring.reader.bellIndex, bell);
    const woken = (): void => {
      counts.wakes++;
      loop(ring);
    };
    if (!w.async) soon(woken);
    else void w.value.then(woken);
    return;
  }
}

/** Rings whose wait condition (canvas or async pipeline) is ready go on. */
function resume(): void {
  for (const ring of session?.ready() ?? []) soon(() => loop(ring));
}

/** Done: the kernel hears it, then the page, and the worker ends. */
function finish(last: FromGpu): void {
  send(last);
  port?.close();
  self.postMessage('closed');
  self.close();
}

/** The worker's navigator.gpu, if this browser has WebGPU in workers. */
const gpu = (): GPU | undefined => (self.navigator as WorkerNavigator & { gpu?: GPU }).gpu;

/** WebGL 2's renderer here, or null for none. */
function webgl(): string | null {
  const probe = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(1, 1).getContext('webgl2') : null;
  if (!probe) return null;
  const info = probe.getExtension('WEBGL_debug_renderer_info');
  const renderer = String(probe.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : probe.RENDERER));
  // A worker has few live contexts (Chromium: 4): the probe's goes at once.
  probe.getExtension('WEBGL_lose_context')?.loseContext();
  return renderer;
}

/** The session's WebGPU (gpu.webgpu.js, next to this script), loaded the first time a process asks for it. */
function webgpu(): WebGpuSession {
  try {
    importScripts(new URL('gpu.webgpu.js', scriptUrl).href);
  } catch (err) {
    throw new RingError(`WebGPU's part of the GPU worker (gpu.webgpu.js) could not be loaded: ${err}`);
  }
  const { WebGpuSession: Session } = (self as unknown as { h5boxWebGpu: typeof import('./webgpu.ts') }).h5boxWebGpu;
  return new Session(
    {
      gpu: gpu(),
      canvas: (w, h) => new OffscreenCanvas(w, h),
      capturing: (id) => send({ type: 'capturing', id }),
      captured: (id, width, height, rgba) => {
        counts.captures++;
        send({ type: 'captured', id, width, height, rgba }, rgba ? [rgba.buffer] : []);
      },
      log: (message) => console.warn(`[h5box gpu] ${message}`),
      now: () => performance.now(),
      resume,
    },
    memory!,
  );
}

/** The session's Vulkan-on-WebGPU backend (gpu.vulkan.js + gpu.naga.wasm), loaded on first Vulkan command. */
function vulkan(): VulkanSession {
  try {
    importScripts(new URL('gpu.vulkan.js', scriptUrl).href);
  } catch (err) {
    throw new RingError(`Vulkan's part of the GPU worker (gpu.vulkan.js) could not be loaded: ${err}`);
  }
  const { VulkanSession: Session } = (self as unknown as { h5boxVulkan: typeof import('./vulkan.ts') }).h5boxVulkan;
  return new Session(
    {
      gpu: gpu(),
      loadNaga: async () => {
        const res = await fetch(new URL('gpu.naga.wasm', scriptUrl).href);
        if (!res.ok) throw new Error(`gpu.naga.wasm HTTP ${res.status}`);
        return res.arrayBuffer();
      },
      resume: (base) => {
        const ring = session?.rings.get(base);
        if (ring && !ring.reader.lost) soon(() => loop(ring));
      },
      log: (message) => console.warn(`[h5box gpu] ${message}`),
    },
    memory!,
  );
}

function start(wasm: WebAssembly.Memory, native: boolean, api: number): void {
  if (!(wasm?.buffer instanceof SharedArrayBuffer)) return finish({ type: 'unsupported', reason: 'the process memory is not shared' });
  // What the process connected for, checked (a process that later uses the other API has it unchecked).
  let renderer: string | null;
  if (api === GPU_API_WEBGPU) {
    if (!gpu()) return finish({ type: 'unsupported', reason: 'this browser has no WebGPU in a worker (navigator.gpu)' });
    renderer = 'WebGPU';
  } else if (cachedRenderer !== undefined) {
    renderer = cachedRenderer;
  } else if (!(renderer = webgl())) {
    return finish({ type: 'unsupported', reason: 'this browser has no WebGL 2 in a worker' });
  } else {
    cachedRenderer = renderer;
    self.postMessage({ type: 'renderer', renderer });
  }
  memory = new WasmMemory(wasm);
  waitAsync = reliableWaitAsync(native);
  session = new GpuSession(
    {
      canvas: (w, h) => new OffscreenCanvas(w, h),
      capturing: (id) => send({ type: 'capturing', id }),
      captured: (id, width, height, rgba) => {
        counts.captures++;
        send({ type: 'captured', id, width, height, rgba }, rgba ? [rgba.buffer] : []);
      },
      ringError: (base, message) => send({ type: 'ring-error', base, message }),
      ringClosed: (base) => send({ type: 'ring-closed', base }),
      log: (message) => console.warn(`[h5box gpu] ${message}`),
      now: () => performance.now(),
      webgpu,
      vulkan,
    },
    memory,
  );
  send({ type: 'ready', renderer });
}

function fromKernel(m: ToGpu): void {
  switch (m.type) {
    case 'start':
      return start(m.memory, m.native, m.api);
    case 'ring': {
      if (!session || !memory) return;
      try {
        counts.rings++;
        // On the memory as it is now: the ring may be where it grew since the start.
        const ring = session.addRing(new RingReader(memory.buffer(), m.base));
        if (ring) loop(ring);
        // The same ring given again while it is read: the kernel counted it twice, its place goes back.
        else send({ type: 'ring-closed', base: m.base });
      } catch (err) {
        if (!isRingError(err)) throw err;
        send({ type: 'ring-error', base: m.base, message: err.message });
      }
      return;
    }
    case 'canvas':
      session?.canvas(m.key, m.canvas);
      return resume();
    case 'capture':
      if (session) session.capture(m.id, m.key, m.width, m.height);
      else send({ type: 'captured', id: m.id, width: 0, height: 0, rgba: null });
      return;
    case 'close':
      session?.close();
      session = null;
      memory = null;
      return finish({ type: 'closed' });
  }
}

self.onmessage = (ev: MessageEvent<GpuStart>) => {
  if (ev.data?.type === 'gpu-probe') {
    if (cachedRenderer === undefined) {
      const r = webgl();
      if (r !== null) {
        cachedRenderer = r;
        self.postMessage({ type: 'renderer', renderer: r });
      }
    }
    return;
  }
  if (ev.data?.type !== 'gpu-port' || port) return;
  port = ev.data.port;
  if (ev.data.url) scriptUrl = ev.data.url;
  if (ev.data.renderer) cachedRenderer = ev.data.renderer;
  port.onmessage = (e: MessageEvent<ToGpu>) => fromKernel(e.data);
};
