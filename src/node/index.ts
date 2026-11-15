// Node.js embedding of the kernel: used by tests and the CLI.

import { readFileSync, readdirSync, statSync, lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { LocalLink } from '../api/link.ts';
import { LinuxKit } from '../api/linuxkit.ts';
import { Kernel, type KernelOptions, type SpawnOptions } from '../kernel/kernel.ts';
import { MemoryPersistStore, type PersistStore } from '../kernel/persist.ts';
import { KernelService } from '../kernel/service.ts';
import { createNodePlatform, type NodePlatformOptions } from './platform.ts';

export { LinuxKit } from '../api/linuxkit.ts';
export { LinuxKitError } from '../api/link.ts';
export { MemoryPersistStore } from '../kernel/persist.ts';

export { Kernel } from '../kernel/kernel.ts';
export type { SpawnOptions } from '../kernel/kernel.ts';
export { createNodePlatform } from './platform.ts';

export interface NodeKernelOptions extends Omit<KernelOptions, 'platform'>, NodePlatformOptions {}

/** Boots a kernel whose processes run in worker threads. */
export function createKernel(opts: NodeKernelOptions = {}): Kernel {
  const kernel = new Kernel({ ...opts, platform: createNodePlatform(opts) });
  kernel.start();
  return kernel;
}

export interface NodeBootOptions extends NodeKernelOptions {
  /** Where persisted files are kept when enablePersistence() is used. */
  persistStore?: PersistStore;
}

/**
 * Boots a pod under Node and returns the same API object a browser gets
 * from boot(), plus the kernel for direct access.
 */
export function bootLinuxKit(opts: NodeBootOptions = {}): { kit: LinuxKit; kernel: Kernel } {
  const kernel = createKernel(opts);
  const link = new LocalLink();
  const service = new KernelService(kernel, link.emit);
  const store = opts.persistStore ?? new MemoryPersistStore();
  service.createPersistStore = () => store;
  link.attach(service);
  return { kit: new LinuxKit(link), kernel };
}

export interface RunResult {
  /** wait(2)-style status. */
  status: number;
  /** Exit code if the process exited normally, otherwise null. */
  code: number | null;
  /** Terminating signal, if any. */
  signal: number | null;
  stdout: string;
  stderr: string;
}

/** Runs a program to completion with captured stdio. */
export async function run(
  kernel: Kernel,
  opts: Omit<SpawnOptions, 'stdout' | 'stderr' | 'stdin'> & { stdin?: string | Uint8Array; timeoutMs?: number },
): Promise<RunResult> {
  const out: Uint8Array[] = [];
  const err: Uint8Array[] = [];
  const stdin = typeof opts.stdin === 'string' ? new TextEncoder().encode(opts.stdin) : opts.stdin;
  const proc = await kernel.spawn({
    ...opts,
    stdin,
    stdout: (d) => out.push(d),
    stderr: (d) => err.push(d),
  });
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (opts.timeoutMs) {
    timer = setTimeout(() => kernel.sendSignal(proc, 9), opts.timeoutMs);
  }
  const status = await kernel.waitExit(proc);
  if (timer) clearTimeout(timer);
  const text = (chunks: Uint8Array[]): string => Buffer.concat(chunks).toString('utf8');
  const signal = status & 0x7f;
  return {
    status,
    code: signal === 0 ? (status >> 8) & 0xff : null,
    signal: signal === 0 ? null : signal,
    stdout: text(out),
    stderr: text(err),
  };
}

/** Copies a host file into the kernel's filesystem. */
export function installFile(kernel: Kernel, hostPath: string, path: string, mode = 0o755): void {
  kernel.writeFile(path, new Uint8Array(readFileSync(hostPath)), mode);
}

/** Recursively copies a host directory into the kernel's filesystem. */
export function installTree(kernel: Kernel, hostDir: string, path: string): void {
  kernel.mkdirp(path);
  for (const name of readdirSync(hostDir)) {
    const src = join(hostDir, name);
    const dst = path === '/' ? `/${name}` : `${path}/${name}`;
    const st = lstatSync(src);
    if (st.isSymbolicLink()) kernel.symlink(readlinkSync(src), dst);
    else if (st.isDirectory()) installTree(kernel, src, dst);
    else if (st.isFile()) kernel.writeFile(dst, new Uint8Array(readFileSync(src)), statSync(src).mode & 0o777);
  }
}
