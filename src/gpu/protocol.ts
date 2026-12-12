// What goes between the kernel and a process's GPU worker (docs/gui.md, OpenGL ES → WebGL 2 桥与命令环), over the port the page gave the
// worker when the kernel asked it for one (kernel/gpu.ts). The worker gets the process's memory once, and the rings
// of its threads as they come (ring.ts: the commands themselves go through those, not here); the display hands it
// the canvases of the surfaces the process draws with EGL, and asks it for their pictures.
//
// A process asks for its worker through /dev/gpu (its library, tools/toolchain/gles: open, then the ioctls below;
// their numbers are in the library's generated header too).

/**
 * ioctl(fd, GPU_IOC_CONNECT, api): this process's GPU worker, started if it has none; returns 0. ENODEV where there
 * is none of `api` to have (GPU_API_GLES: no WebGL 2 in a worker; GPU_API_WEBGPU: no navigator.gpu in one).
 */
export const GPU_IOC_CONNECT = 0x4801;
/** ioctl(fd, GPU_IOC_RING, base): the ring (ring.ts) at `base` of the process's memory is a thread's, for its worker to read. */
export const GPU_IOC_RING = 0x4802;
/** GPU_IOC_CONNECT's APIs: what the worker looks for when it starts (a process that later uses the other gets no check). */
export const GPU_API_GLES = 0;
export const GPU_API_WEBGPU = 1;

export type ToGpu =
  /**
   * The process's memory; `native`: whether this host's own Atomics.waitAsync can be relied on (shared/wait-async.ts);
   * `api`: what the process first connected for (GPU_API_*), the worker checks it has that.
   */
  | { type: 'start'; memory: WebAssembly.Memory; native: boolean; api: number }
  /** A thread's ring at `base` of the memory (the kernel checked it lies within). */
  | { type: 'ring'; base: number }
  /**
   * The canvas window surface `key` (h5CreateSurface) is drawn into: the page's (an OffscreenCanvas it transferred),
   * or none (no page shows the display: the worker draws into one of its own).
   */
  | { type: 'canvas'; key: number; canvas: OffscreenCanvas | null }
  /**
   * The picture of window surface `key`: its last presented frame if already presented (and matching `width` × `height`
   * when given), else the next frame swapped/presented (Captured), for box.display.screenshot().
   */
  | { type: 'capture'; id: number; key: number; width?: number; height?: number }
  /** The process exec'd or exited: let go of everything; Closed once the memory is no more touched. */
  | { type: 'close' };

export type FromGpu =
  /** Started: WebGL is there (`renderer` names it). */
  | { type: 'ready'; renderer: string }
  /** No WebGL in a worker here (WebKit), or no shared memory: the process gets ENODEV. */
  | { type: 'unsupported'; reason: string }
  /** The ring at `base` was given up: it held a command that made no sense (the process's own doing). */
  | { type: 'ring-error'; base: number; message: string }
  /** The thread closed the ring at `base` (h5CloseRing, read): its place is free for another thread's. */
  | { type: 'ring-closed'; base: number }
  /** Capture `id` has its frame (present/swap arrived) and is now reading pixels back from the GPU. */
  | { type: 'capturing'; id: number }
  /** Capture `id`: RGBA (straight alpha), rows top to bottom; null if the surface is gone. */
  | { type: 'captured'; id: number; width: number; height: number; rgba: Uint8Array | null }
  | { type: 'closed' };

/**
 * What the page gives a GPU worker it starts for the kernel: `gpu-port` hands over the port to the kernel
 * (`url`: the worker's script URL in frame mode; `renderer`: cached WebGL 2 renderer from an earlier probe
 * on this document so the worker skips creating a 1×1 probe context); `gpu-probe` asks a standby worker
 * to run the one-shot WebGL 2 probe during idle time and report `{ type: 'renderer', renderer }`.
 */
export type GpuStart =
  | { type: 'gpu-port'; port: MessagePort; url?: string; renderer?: string }
  | { type: 'gpu-probe' };
