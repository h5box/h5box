// h5box: a Linux-compatible kernel in a browser tab.
//
//   import { boot } from 'h5box';
//   const box = await boot({ rootfs: '/rootfs.h5img' });
//   const term = await box.createTerminal(xterm);
//   await box.run('/bin/sh', [], { terminal: term });

import { H5Box } from './api/h5box.ts';
import { H5BoxError, WorkerLink, type BootMessage } from './api/link.ts';
import { wispUrl } from './shared/wisp.ts';

export { H5Box, Terminal, Process, BinaryFile, TextFile } from './api/h5box.ts';
export type {
  ExitStatus,
  FileEntry,
  FileStat,
  PortalInfo,
  PortalOptions,
  PortalRequest,
  PortalResponse,
  RunOptions,
  TerminalOptions,
  XtermLike,
} from './api/h5box.ts';
export { H5BoxError } from './api/link.ts';
// --- portals: streams and WebSockets (begin) ---
export { BoxWebSocket } from './api/h5box.ts';
export type { BoxConnection, PortalStreamResponse, WebSocketOptions } from './api/h5box.ts';
// --- portals: streams and WebSockets (end) ---
// --- relay (begin) ---
export type { PortalShare, ShareOptions, ShareState } from './api/h5box.ts';
// --- relay (end) ---
export type { LazyFileSpec, ProcessInfo } from './kernel/service.ts';
export type { ImageInfo } from './kernel/fs/imagefs.ts';

export interface BootOptions {
  /**
   * Where h5box's worker scripts (kernel.worker.js, process.worker.js) are
   * served from. Defaults to the directory this module was loaded from.
   */
  baseUrl?: string | URL;
  /**
   * Download process.worker.js once and start every process from that copy
   * (a blob: URL), so that starting a process never waits on the network.
   * Default: true. Turn it off if the Content-Security-Policy served with
   * kernel.worker.js does not allow blob: workers; the script is then
   * requested for every new process and should be served cacheable.
   */
  cacheWorkerScript?: boolean;
  /**
   * URL of a root filesystem image (*.h5img, built with tools/mkimage.mjs).
   * Booting reads its index only; files are downloaded in ranges when first
   * opened and kept in the Cache API, so a reload downloads nothing again.
   */
  rootfs?: string | URL;
  /**
   * Keep user files across reloads under this key (IndexedDB). Without it
   * every boot starts from a fresh filesystem. One tab per key.
   */
  storageKey?: string;
  /**
   * Directory trees to persist. Default: ["/root", "/home"]. ["/"] keeps all
   * that differs from the system booted (removals too), but /tmp, /run and other mounts.
   */
  persist?: string[];
  hostname?: string;
  /** Log every syscall to the kernel log (slow; for debugging). */
  trace?: boolean;
  /**
   * Network outside the box, through a Wisp server (such as gateway/ in the
   * h5box repository): its ws: or wss: URL, ending in "/", with any token in
   * the path; relative URLs are resolved against the page. Programs in the
   * box then open TCP connections to other hosts and resolve names (DNS
   * server 10.0.2.3). Default: no network beyond the box itself.
   */
  network?: { wisp: string | URL };
  /**
   * Lets JavaScript executables run, such as the experimental Node.js
   * runtime. They are not sandboxed like the WebAssembly programs of a box:
   * their code runs in a worker of this page, with its origin's privileges,
   * and any program in the box can write one and run it. Enable it only for
   * content you trust, or on a page whose origin holds nothing else.
   * Default: false.
   */
  jsExecutables?: boolean;
}

/** Boots a box in the current page. Requires cross-origin isolation. */
export async function boot(options: BootOptions = {}): Promise<H5Box> {
  if (typeof Worker === 'undefined') {
    throw new H5BoxError('boot() needs Web Workers; use h5box/node under Node.js');
  }
  if (!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) {
    throw new H5BoxError(
      'h5box needs a cross-origin isolated page. Serve it with the headers ' +
        '"Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp".',
    );
  }
  const base = new URL(String(options.baseUrl ?? new URL('.', import.meta.url)), location.href);
  const kernelUrl = new URL('kernel.worker.js', base);
  const processUrl = new URL('process.worker.js', base);
  const worker = new Worker(kernelUrl, { name: 'h5box-kernel' });
  const link = new WorkerLink(worker, bootMessage(processUrl, options));
  await link.ready;
  const box = new H5Box(link);
  try {
    if (options.rootfs) await box.mountImage(options.rootfs);
    // Saved user files are restored on top of the system image.
    if (options.storageKey) await box.enablePersistence(options.storageKey, options.persist);
  } catch (err) {
    box.shutdown();
    throw err;
  }
  return box;
}

/** Built while the kernel worker loads, so that fetching the process script costs no extra round trip. */
async function bootMessage(processUrl: URL, options: BootOptions): Promise<BootMessage> {
  return {
    type: 'boot',
    processWorkerUrl: processUrl.href,
    processWorkerSource: options.cacheWorkerScript === false ? undefined : await fetchScript(processUrl),
    hostname: options.hostname,
    trace: options.trace,
    network: options.network && { wisp: wispUrl(options.network.wisp, location.href) },
    jsExecutables: options.jsExecutables,
  };
}

/** The text of a script, or undefined if it cannot be downloaded (the kernel then uses the URL itself). */
async function fetchScript(url: URL): Promise<string | undefined> {
  try {
    const res = await fetch(url);
    return res.ok ? await res.text() : undefined;
  } catch {
    return undefined;
  }
}
