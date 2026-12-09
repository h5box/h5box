// Node.js embedding of the kernel: used by tests and the CLI.

import { readFileSync, readdirSync, lstatSync, readlinkSync } from 'node:fs';
import { LocalLink } from '../api/link.ts';
import { decodeOsBytes } from '../shared/codec.ts';
import { H5Box } from '../api/h5box.ts';
import type { HostCommands } from '../api/hostcmd.ts';
import { mountImage as mountImageBytes, type ImageInfo, type MountedImage } from '../kernel/fs/imagefs.ts';
import { Kernel, type KernelOptions, type SpawnOptions } from '../kernel/kernel.ts';
import { KernelService, mountStorage, unmountStorage, type MountInfo, type MountOptions, type MountSource } from '../kernel/service.ts';
import { networkBackend, networkListener, type NetworkOption } from './net.ts';
import { DEFAULT_MEMORY_LIMIT_MB, createNodePlatform, type NodePlatformOptions } from './platform.ts';

export { H5Box } from '../api/h5box.ts';
export type { CommandLimits } from '../api/h5box.ts';
// --- relay (begin) ---
export type { PortalShare, ShareOptions, ShareState } from '../api/h5box.ts';
// --- relay (end) ---
export { H5BoxError } from '../api/link.ts';
export type { ExecOptions, ExecResult } from '../api/exec.ts';
export type { BoxLimits, BoxUsage, GroupUsage, LimitEvent, LimitHit, LimitKind, ProcessUsage } from '../kernel/limits.ts';
export type { AuditBatch, AuditEvent, AuditOptions, FileOp, NoteEvent } from '../kernel/audit.ts';
export type { Arm64CacheExpect, Arm64CacheMeta, Arm64CacheOption, Arm64CacheStore } from '../kernel/platform.ts';
export type { BoxAudit } from '../api/audit.ts';
export type { AgentActivity, BoxDisplay, DisplayCapture, DisplayInfo, DisplayInput, DisplayInputOptions, DisplayOperator, DisplayOptions, WindowChange, WindowInfo, WindowState } from '../api/display.ts';
export type { AppIcon, AppInfo, AppsOptions, IconOptions, LaunchOptions } from '../api/display.ts';
export type { AudioInfo, AudioState, AudioStreamInfo, BoxAudio } from '../api/audio.ts'; // sound
export type { BoxSerial, SerialPortInfo } from '../api/serial.ts';
export type { HostPort, LineOptions, SerialHost } from '../serial/port.ts';
// --- host commands (begin) ---
export type {
  HostCommand,
  HostCommandContext,
  HostCommandHandler,
  HostCommandInfo,
  HostCommandInput,
  HostCommandOutput,
  HostCommandResult,
  HostCommands,
} from '../api/hostcmd.ts';
// --- host commands (end) ---

export { Kernel } from '../kernel/kernel.ts';
export type { SpawnOptions } from '../kernel/kernel.ts';
export type { ImageInfo } from '../kernel/fs/imagefs.ts';
export type { ExportInfo, ExportOptions, RestoreInfo, RestoreOptions, SnapshotInfo } from '../kernel/snapshot.ts';
export type { MountInfo, MountOptions, MountSource } from '../kernel/service.ts';
export { hostDirVolumeStore } from './volume-store.ts';
export type { VolumeStore } from '../shared/volume-store.ts';
export type { VolumeStatus } from '../kernel/fs/volume.ts';
export { createNodePlatform } from './platform.ts';
export { DirectBackend, NetSet, PortSet, type DirectOptions, type NetworkOption, type NodeFetchOptions } from './net.ts';
export { FetchBackend, type FetchFunction, type FetchNetOptions } from '../kernel/net/fetch.ts';
import { networkDns } from './net.ts';
export { WispBackend, type WispOptions } from '../kernel/net/wisp.ts';
export {
  NetError,
  type DatagramEndpoint,
  type DatagramSink,
  type NetBackend,
  type NetConnection,
  type NetSink,
  type NetRecord,
} from '../kernel/net/backend.ts';

export interface NodeKernelOptions extends Omit<KernelOptions, 'platform' | 'network'>, NodePlatformOptions {
  /**
   * Network outside the box: a Wisp server ({ wisp: "wss://host/token/" }),
   * "direct" (this machine's network, public addresses only),
   * { direct: true, allowPrivate, ... }, or any NetBackend; the object forms
   * may name an upstream DNS resolver (`dns`, as KernelOptions.dns). Default: none.
   */
  network?: NetworkOption;
}

/** Boots a kernel whose processes run in worker threads. */
export function createKernel(opts: NodeKernelOptions = {}): Kernel {
  // A JavaScript program's heap is in no linear memory the kernel counts: with
  // a memory limit for the box, no process worker's heap may outgrow it either.
  const boxMb = opts.limits?.memoryBytes ? Math.ceil(opts.limits.memoryBytes / 2 ** 20) : 0;
  const memoryLimitMb = opts.memoryLimitMb ?? (boxMb > 0 ? Math.min(DEFAULT_MEMORY_LIMIT_MB, boxMb) : undefined);
  const platform = createNodePlatform({ ...opts, memoryLimitMb });
  const kernel = new Kernel({ ...opts, platform, network: networkBackend(opts.network), dns: opts.dns ?? networkDns(opts.network) });
  const listener = networkListener(opts.network);
  // The record alone: the connection it was on is the kernel's (the audit record's).
  if (listener) kernel.net.onRecord((record) => listener(record));
  kernel.start();
  return kernel;
}

export interface NodeBootOptions extends NodeKernelOptions {
  // --- host commands (begin) ---
  /** Commands of the box that functions of this process carry out (BootOptions.commands in h5box); on PATH when this returns. */
  commands?: HostCommands;
  /** Host command calls in progress at once, at most; one more fails (EAGAIN). Default 32. */
  maxCommandCalls?: number;
  // --- host commands (end) ---
}

/**
 * Boots a box under Node and returns the same API object a browser gets
 * from boot(), plus the kernel for direct access.
 */
export function bootH5Box(opts: NodeBootOptions = {}): { box: H5Box; kernel: Kernel } {
  const kernel = createKernel(opts);
  const link = new LocalLink();
  const service = new KernelService(kernel, link.emit);
  link.attach(service);
  // A clone (H5Box.clone()): these options, the caller's, and this box's filesystem.
  const cloneOf = async (images: MountedImage[], snapshot: Blob, overrides: NodeBootOptions): Promise<H5Box> => {
    const { box } = bootH5Box({ ...opts, ...overrides });
    try {
      for (const { image, sha256 } of images) await box.mountImage(image, { sha256: sha256 ?? undefined });
      await box.mountImage(snapshot);
    } catch (err) {
      box.shutdown();
      throw err;
    }
    return box;
  };
  const box = new H5Box(link, undefined, cloneOf, !!opts.audit);
  // --- host commands (begin) ---
  if (opts.maxCommandCalls !== undefined) service.hostCommandMaxCalls(opts.maxCommandCalls);
  // The kernel's part runs before this returns (a local link calls at once): the stubs are on PATH.
  box.hostCommands.boot(opts.commands).catch((err) => kernel.platform.log('error', `host commands: ${(err as Error).message}`));
  // --- host commands (end) ---
  return { box, kernel };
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

/**
 * Mounts a root filesystem image (*.h5img, see tools/mkimage.mjs) held in
 * memory: only its index is read now, each file when it is first opened.
 * `sha256`: its digest, which every byte read must then trace back to
 * (H5Box.mountImage()).
 */
export function mountImage(kernel: Kernel, image: Uint8Array | Blob, options: { sha256?: string } = {}): Promise<ImageInfo> {
  return mountImageBytes(kernel, image, { sha256: options.sha256 });
}

/**
 * Mounts storage outside the kernel at `path`: a directory of the host ({
 * type: 'host', directory }) or Blobs (fs.openAsBlob()'s, for example),
 * whose files are read and written in place (kernel/fs/extfs.ts).
 */
export function mount(kernel: Kernel, path: string, source: MountSource, options: MountOptions = false): Promise<MountInfo> {
  return mountStorage(kernel, path, source, options);
}

/** Unmounts what mount() mounted; EBUSY while a process uses it. */
export function unmount(kernel: Kernel, path: string): Promise<void> {
  return unmountStorage(kernel, path);
}

/** Copies a host file into the kernel's filesystem. */
export function installFile(kernel: Kernel, hostPath: string, path: string, mode = 0o755): void {
  kernel.writeFile(path, new Uint8Array(readFileSync(hostPath)), mode);
}

/** Recursively copies a host directory into the kernel's filesystem. */
export function installTree(kernel: Kernel, hostDir: string, path: string): void {
  // Host paths as bytes: a name that is not UTF-8 comes in as itself (shared/codec.ts).
  const copy = (src: Buffer, dst: string): void => {
    kernel.mkdirp(dst);
    for (const raw of readdirSync(src, { encoding: 'buffer' })) {
      const from = Buffer.concat([src, SLASH, raw]);
      const name = decodeOsBytes(raw);
      const to = dst === '/' ? `/${name}` : `${dst}/${name}`;
      const st = lstatSync(from);
      if (st.isSymbolicLink()) kernel.symlink(decodeOsBytes(readlinkSync(from, { encoding: 'buffer' })), to);
      else if (st.isDirectory()) copy(from, to);
      else if (st.isFile()) kernel.writeFile(to, new Uint8Array(readFileSync(from)), st.mode & 0o777);
    }
  };
  copy(Buffer.from(hostDir), path);
}
const SLASH = Buffer.from('/');
