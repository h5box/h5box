// linuxkit: a Linux-compatible kernel in a browser tab.
//
//   import { boot } from '@h5box/linuxkit';
//   const kit = await boot({ rootfs: '/rootfs/manifest.json' });
//   const term = await kit.createTerminal(xterm);
//   await kit.run('/bin/sh', [], { terminal: term });

import { LinuxKit } from './api/linuxkit.ts';
import { LinuxKitError, WorkerLink } from './api/link.ts';

export { LinuxKit, Terminal, Process, BinaryFile, TextFile } from './api/linuxkit.ts';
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
} from './api/linuxkit.ts';
export { LinuxKitError } from './api/link.ts';
export type { LazyFileSpec, ProcessInfo } from './kernel/service.ts';

export interface BootOptions {
  /**
   * Where linuxkit's worker scripts (kernel.worker.js, process.worker.js) are
   * served from. Defaults to the directory this module was loaded from.
   */
  baseUrl?: string | URL;
  /** URL of a root filesystem manifest produced by tools/mkrootfs.mjs. */
  rootfs?: string | URL;
  /**
   * Keep user files across reloads under this key (IndexedDB). Without it
   * every boot starts from a fresh filesystem. One tab per key.
   */
  storageKey?: string;
  /** Directory trees to persist. Default: ["/root", "/home"]. */
  persist?: string[];
  hostname?: string;
  /** Log every syscall to the kernel log (slow; for debugging). */
  trace?: boolean;
}

export interface RootfsManifest {
  version: 1;
  dirs?: { path: string; mode?: number }[];
  files?: { path: string; src: string; size: number; mode?: number }[];
  symlinks?: { path: string; target: string }[];
}

/** Boots a pod in the current page. Requires cross-origin isolation. */
export async function boot(options: BootOptions = {}): Promise<LinuxKit> {
  if (typeof Worker === 'undefined') {
    throw new LinuxKitError('boot() needs Web Workers; use @h5box/linuxkit/node under Node.js');
  }
  if (!(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated) {
    throw new LinuxKitError(
      'linuxkit needs a cross-origin isolated page. Serve it with the headers ' +
        '"Cross-Origin-Opener-Policy: same-origin" and "Cross-Origin-Embedder-Policy: require-corp".',
    );
  }
  const base = new URL(String(options.baseUrl ?? new URL('.', import.meta.url)), location.href);
  const kernelUrl = new URL('kernel.worker.js', base);
  const processUrl = new URL('process.worker.js', base);
  const worker = new Worker(kernelUrl, { name: 'linuxkit-kernel' });
  const link = new WorkerLink(worker, {
    type: 'boot',
    processWorkerUrl: processUrl.href,
    hostname: options.hostname,
    trace: options.trace,
  });
  await link.ready;
  const kit = new LinuxKit(link);
  try {
    if (options.rootfs) await installRootfs(kit, new URL(String(options.rootfs), location.href));
    // Saved user files are restored on top of the system image.
    if (options.storageKey) await kit.enablePersistence(options.storageKey, options.persist);
  } catch (err) {
    kit.shutdown();
    throw err;
  }
  return kit;
}

/** Populates the pod's filesystem from a manifest; file contents load lazily. */
export async function installRootfs(kit: LinuxKit, manifestUrl: URL): Promise<void> {
  const res = await fetch(manifestUrl);
  if (!res.ok) throw new LinuxKitError(`cannot load rootfs manifest ${manifestUrl}: HTTP ${res.status}`);
  const manifest = (await res.json()) as RootfsManifest;
  for (const d of manifest.dirs ?? []) await kit.createDirectory(d.path, { recursive: true, mode: d.mode });
  await kit.installFiles(
    (manifest.files ?? []).map((f) => ({
      path: f.path,
      url: new URL(f.src, manifestUrl).href,
      size: f.size,
      mode: f.mode,
    })),
  );
  for (const l of manifest.symlinks ?? []) await kit.symlink(l.target, l.path);
}
