// The kernel's host-facing service: a plain-data, promise-based interface the
// embedder uses to drive a box (start processes, feed terminals, touch files).
//
// In a browser the kernel lives in a dedicated worker and this interface is
// reached through postMessage; in Node it can be called directly.

import * as A from '../shared/abi.ts';
import { handleAccess, portAccess, type DirHandleLike } from '../shared/dir-access.ts';
import { keyedOverlap, type DirOverlap, type KeyedOverlap } from '../shared/dir-overlap.ts';
import { E, KError } from '../shared/errno.ts';
import { IMAGE_CACHE, type ImageFirst } from '../shared/image-head.ts';
import { kcallName, type KStat } from '../shared/kcalls.ts';
import { blobDriver, type BlobFile } from './fs/blobs.ts';
import { ExtFile, ExtFs, placeOverlap, storageWorkOf, type ExtDriver, type LocalDirs, type OverlayEntry } from './fs/extfs.ts';
import { localDirDriver } from './fs/localdir.ts';
import type { File } from './fs/file.ts';
import { baseImageSources, mountImage, savedLocalDirs, type ImageInfo, type ImageSource, type MountedImage } from './fs/imagefs.ts';
import { MemDir, MemFile, MemFs } from './fs/memfs.ts';
import type { Inode } from './fs/inode.ts';
import { mountVolume, openVolume, volumesOf, watchPending, type Volume, type VolumeOptions, type VolumeStatus } from './fs/volume.ts';
import { isVolumeStore, localVolumeError, portStore, type LocalVolume, type VolumeStore } from '../shared/volume-store.ts';
import type { Audit, AuditBatch, AuditEvent, NoteSource } from './audit.ts';
import { serial } from './serial.ts';
import type { SerialPortInfo } from '../serial/port.ts';
import { displayCall, limitTaken, type DropStorage } from './display.ts';
import type { FileAskEvent, Operator, WebAsk, WindowInfo } from '../display/index.ts';
// --- sound (begin) ---
import type { AudioInfo, AudioState } from './dsp.ts';
// --- sound (end) ---
import type { Kernel } from './kernel.ts';
import type { BoxUsage, Grant, GroupLimits, LimitEvent, LimitHit } from './limits.ts';
import { HostConnection, HttpExchange, READ_SIZE, type HttpHead, type HttpRequest } from './net/http.ts';
import type { FetchEvent, FetchReply, PageFetch } from './net/fetch-page.ts';
import type { NetRecord } from './net/backend.ts';
import { Socket } from './net/socket.ts';
import { Pipe, PipeEnd } from './pipe.ts';
import { Snapshots, type ExportInfo, type ExportOptions, type RestoreInfo, type RestoreOptions, type SnapshotInfo } from './snapshot.ts';
import { mountBusy } from './sys/mount.ts';
// --- host commands (begin) ---
import { HostCommands, type HostCommandEvent, type HostCommandInfo } from './hostcmd.ts';
// --- host commands (end) ---
import type { Mount } from './fs/vfs.ts';
import { pageCred, type Cred, type Process } from './task.ts';
import type { Tty } from './tty.ts';
import type { WorkerPoolStats } from './workerpool.ts';

export interface SpawnRequest {
  path: string;
  argv: string[];
  env: string[];
  cwd?: string;
  /** Terminal id from createTty(); without one, stdio is reported as events. */
  tty?: number;
  stdin?: Uint8Array;
  /** Without a terminal: keep stdin open after `stdin`, for stdinWrite() until stdinClose(). */
  openStdin?: boolean;
  /** Limits for the process and everything it starts (limits.ts). */
  limits?: GroupLimits;
  /** Mount points of mounts whose changes need a grant: it and what it starts may change them until it exits. */
  writable?: string[];
}

export interface LazyFileSpec {
  path: string;
  url: string;
  size: number;
  mode?: number;
}

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /** Process group and session. */
  pgid: number;
  sid: number;
  comm: string;
  argv: string[];
  state: string;
  /**
   * Where each thread is, as far as the kernel can tell (what /proc/<pid>/task/<tid>/syscall is for on Linux):
   * the kernel call it is in, if any, and the state of its syscall channel. `idle`: running its own code (or
   * stuck in it); `request`: a call the kernel has not taken up; `response`: an answer the thread has not
   * taken; `waiting`: asleep on its own (a signal wait); `dead`: killed, its worker not gone yet.
   */
  threads: { tid: number; call: string | null; channel: string }[];
}

const CHANNEL_STATES = ['idle', 'request', 'response', 'waiting', 'dead', 'released'];

/** What serves a TCP port (KernelService.portService, H5Box.stopPortal). */
export interface PortService {
  /** Whether a socket listens on the port. */
  listening: boolean;
  /** The processes that hold such a socket: each of those that share one (after a fork), and of a SO_REUSEPORT group. */
  holders: { pid: number; comm: string }[];
  /** The processes of their services, alive, in order: for each holder, its root and what that started (signalTree()'s). */
  pids: number[];
}

/** Cache API cache holding the header, index and chunks read from filesystem images. */

// --- external storage (begin) ---
/**
 * Storage outside the kernel that mount() puts into the box (fs/extfs.ts):
 * Blobs (files the page picked, read-only); a directory of the origin
 * private file system (browsers); a directory of the host (Node).
 */
export type MountSource =
  | { type: 'blobs'; files: BlobFile[] }
  | { type: 'opfs'; directory: string }
  | { type: 'host'; directory: string }
  /**
   * A directory the page picked (fs/localdir.ts): its handle, or for a box in
   * a frame a port to the page, which does the file operations
   * (shared/dir-access.ts); `local`: subdirectories kept in the box's memory,
   * in the volume `localVolume` (its store: the page's behind a port, as a
   * volume's) if given (fs/extfs.ts, LocalDirs.kept).
   * One the page serves has the page's `key`, and `overlaps`: how it lies to
   * the other directories the page serves (shared/dir-overlap.ts).
   */
  | {
      type: 'directory';
      handle?: DirHandleLike;
      port?: MessagePort;
      name?: string;
      local?: string[];
      localVolume?: LocalVolume<VolumeStore | MessagePort>;
      key?: number;
      overlaps?: KeyedOverlap[];
    };

export interface MountInfo {
  path: string;
  /** What /proc/mounts shows: blobfs, opfs, hostfs, localdir or volume. */
  fstype: string;
  /** Who may change it: anyone, only commands with a grant (MountOptions.writable), or none (read-only). */
  writable: 'always' | 'granted' | 'never';
  /**
   * Files, directories and their bytes; for a directory, what its top holds (the rest is read as it is used); for a
   * volume, all it holds (files counts what is not a directory, bytes the contents, read or not).
   */
  files: number;
  directories: number;
  bytes: number;
}

/**
 * How mount() mounts: `readOnly`, or `writable: 'granted'`, whose changes only the commands given a grant for
 * it may make (box.exec's and a shell command's `writable`; docs/local-dir.md). A boolean is `readOnly` (what
 * an older page sends).
 */
export type MountOptions = boolean | { readOnly?: boolean; writable?: 'always' | 'granted' };

/** mkdir -p, waiting for the levels on external storage. */
/** `path` from the root, as the mount table spells it ("." and ".." taken out; symbolic links are not followed). */
function absolute(path: string): string {
  const names: string[] = [];
  for (const name of path.split('/')) {
    if (name === '..') names.pop();
    else if (name !== '' && name !== '.') names.push(name);
  }
  return `/${names.join('/')}`;
}

/**
 * Where the display puts dropped files (DropStorage): read-only Blob mounts whose directories the page's cred makes, as
 * the display's other changes, since a drop may be the box's own pages' doing (kernel/frame-gate.ts).
 */
export function dropStorage(k: Kernel): DropStorage {
  return {
    mount: (path, files) => mountStorage(k, path, { type: 'blobs', files }, true, pageCred()),
    unmount: (path) => unmountStorage(k, path),
  };
}

async function mkdirs(k: Kernel, path: string, mode = 0o755, cred: Cred = k.hostCred): Promise<void> {
  const work: (Promise<void> | null)[] = [];
  let cur = '';
  for (const name of path.split('/').filter((n) => n !== '')) {
    cur += `/${name}`;
    try {
      k.vfs.resolveInode(k.hostCtx, k.vfs.root, cur, true, null);
      continue;
    } catch {
      // Not there yet.
    }
    work.push(storageWorkOf(() => k.vfs.mkdir(k.hostCtx, cred, k.vfs.root, cur, mode, null)));
  }
  await Promise.all(work);
}

/** A mount placed by the embedder (mountStorage() / mountVolume()): identity and its resolved Mount.path when mounted. */
interface MountedRecord {
  mount: Mount;
  atPath: string;
}

/** External storage mounts placed by mountStorage(), by kernel and normalized mount path (K5). */
const storageMounts = new WeakMap<Kernel, Map<string, MountedRecord>>();

function rememberStorageMount(k: Kernel, path: string, mount: Mount): void {
  let map = storageMounts.get(k);
  if (!map) storageMounts.set(k, (map = new Map()));
  map.set(absolute(path), { mount, atPath: mount.path });
}

function forgetStorageMount(k: Kernel, mount: Mount): void {
  const map = storageMounts.get(k);
  if (!map) return;
  for (const [key, reg] of map) if (reg.mount === mount) map.delete(key);
}

/**
 * The mount placed at `path` (normalized) according to `reg`, if that exact mount still sits at `path` now
 * (not covered or replaced by a bind/move mount or a redirected symbolic link).
 */
function verifiedMount(k: Kernel, abs: string, reg: MountedRecord | undefined): Mount | null {
  if (!reg) return null;
  let m: Mount | null = null;
  try {
    m = k.vfs.mountRootedAt(k.vfs.walk(k.hostCtx, k.vfs.root, abs, true, null).path);
  } catch (err) {
    if (!(err instanceof KError)) throw err;
  }
  return m === reg.mount && m.path === reg.atPath ? m : null;
}

/** The external storage mount mountStorage() placed at `path`, if it is still what sits there now. */
function mountedStorageAt(k: Kernel, path: string): Mount | null {
  const abs = absolute(path);
  const m = verifiedMount(k, abs, storageMounts.get(k)?.get(abs));
  return m && m.sb instanceof ExtFs ? m : null;
}

/**
 * The grants `paths` ask for (writable): each must be where external storage
 * is mounted (EINVAL otherwise); those whose changes need none are left out.
 */
export function grantsFor(k: Kernel, paths: unknown): Grant[] {
  if (paths === undefined || paths === null) return [];
  if (!Array.isArray(paths)) throw new KError(E.INVAL, 'writable must be a list of mount points');
  const grants: Grant[] = [];
  for (const p of paths) {
    const path = typeof p === 'string' && p !== '' ? absolute(p) : null;
    const m = path ? mountedStorageAt(k, path) : null;
    if (!m) throw new KError(E.INVAL, `writable: ${String(p)} is not where external storage is mounted`);
    const fs = m.sb as ExtFs;
    if (fs.grants && !grants.some((g) => g.fs === fs)) grants.push({ fs, path: path! });
  }
  return grants;
}

/**
 * The external storage mounted now whose directory `fs` (being mounted) reaches too, and how it lies to each
 * (shared/dir-overlap.ts): told by where both are (handles the kernel has, the host's real paths), or by the page
 * for directories it serves (`told`: what it said, by its keys).
 */
async function overlapping(k: Kernel, fs: ExtFs, told: unknown): Promise<{ other: ExtFs; overlap: DirOverlap }[]> {
  const page = Array.isArray(told) ? told.map(keyedOverlap) : [];
  const others = new Set<ExtFs>();
  for (const m of k.vfs.listMounts()) if (m.sb instanceof ExtFs && m.sb !== fs) others.add(m.sb);
  const found: { other: ExtFs; overlap: DirOverlap }[] = [];
  for (const other of others) {
    const overlap = (fs.place && other.place && (await placeOverlap(fs.place, other.place))) || page.find((o) => o !== null && o.key === other.key) || null;
    if (overlap) found.push({ other, overlap });
  }
  // Not those unmounted meanwhile (the box's own umount).
  const mounted = new Set(k.vfs.listMounts().map((m) => m.sb));
  return found.filter((f) => mounted.has(f.other));
}

/** The mounts of external storage under way, by kernel: one at a time, so that each is told from all before it (overlapping()). */
const mounting = new WeakMap<Kernel, Promise<unknown>>();

/**
 * Mounts storage outside the kernel at `path` (created if missing): its
 * files are read and written in place, never copied into memory.
 */
/** `cred` makes the directories up to `path` that are not there yet (default the embedder's, hostCred). */
export function mountStorage(k: Kernel, path: string, source: MountSource, options: MountOptions = false, cred: Cred = k.hostCred): Promise<MountInfo> {
  const turn = (mounting.get(k) ?? Promise.resolve()).then(() => mountNow(k, path, source, options, cred));
  mounting.set(k, turn.catch(() => {}));
  return turn;
}

async function mountNow(k: Kernel, path: string, source: MountSource, options: MountOptions, cred: Cred): Promise<MountInfo> {
  const { readOnly = false, writable = 'always' } = typeof options === 'object' && options !== null ? options : { readOnly: options === true };
  if (writable !== 'always' && writable !== 'granted') throw new KError(E.INVAL, `writable: ${String(writable)} is not 'always' or 'granted'`);
  if (writable === 'granted' && (readOnly || source.type === 'blobs')) throw new KError(E.INVAL, "a read-only mount cannot be writable: 'granted'");
  const vfs = k.vfs;
  let driver: ExtDriver;
  let label: string;
  let local: LocalDirs | null = null;
  /** The volume `local` keeps the directories in (localVolume), if any. */
  let vol: Volume | null = null;
  if (source.type === 'blobs') {
    driver = blobDriver(source.files);
    label = 'blobs';
  } else if (source.type === 'directory') {
    const kept = source.localVolume;
    const why = kept === undefined ? null : localVolumeError(kept, source.local, (s) => isPort(s) || isVolumeStore(s));
    if (why) throw new KError(E.INVAL, why);
    const access = source.port
      ? portAccess(source.port, source.name ?? 'directory')
      : await handleAccess(source.handle as DirHandleLike, readOnly);
    try {
      driver = await localDirDriver(access, readOnly);
    } catch (err) {
      access.close();
      throw err;
    }
    label = `directory:${access.name}`;
    if (kept) {
      // EBUSY while another box has it, as a volume mounted alone; nothing of the directory is read before.
      vol = await servedVolume(kept.store, (store) => openVolume(k, store, { key: kept.key, compress: kept.compress })).catch((err) => {
        driver.close();
        throw err;
      });
      local = { paths: source.local!, fs: vol.fs, kept: true };
    } else if (source.local?.length) {
      const fs = new MemFs(k, 'tmpfs');
      // What a snapshot saved of them under this path comes back (docs/snapshots.md, "local 子目录").
      local = { paths: source.local, fs, saved: savedLocalDirs(k, absolute(path), fs) };
    }
  } else {
    if (!k.platform.openStorage) throw new KError(E.NODEV, `no ${source.type} storage here`);
    driver = await k.platform.openStorage(source.type, source.directory, readOnly);
    label = `${source.type}:${source.directory}`;
  }
  // A mount that does not come about lets go of its local directories: a volume commits nothing.
  const fs = await ExtFs.mount(driver, local).catch((err) => {
    if (vol) vol.discard();
    else local?.fs.release();
    throw err;
  });
  fs.log = (message) => k.platform.log('warn', `${fs.fstype} on ${path}: ${message}`);
  if (writable === 'granted') fs.grants = new Set();
  if (source.type === 'directory') {
    if (source.handle) fs.place = { handle: source.handle };
    else if (typeof source.key === 'number') fs.key = source.key;
  }
  try {
    await mkdirs(k, path, 0o755, cred);
    const found = await overlapping(k, fs, source.type === 'directory' ? source.overlaps : undefined);
    const at = vfs.walk(k.hostCtx, vfs.root, path, true, null).path;
    if (vfs.mountRootedAt(at)) throw new KError(E.BUSY, `something is mounted on ${path} already`);
    const m = vfs.addMount(at, { sb: fs, source: label, fstype: fs.fstype, flags: A.MS_NOSUID | A.MS_NODEV | A.MS_RELATIME });
    fs.join(found);
    vol?.attach(m);
    rememberStorageMount(k, path, m);
  } catch (err) {
    vol?.discard();
    fs.release();
    throw err;
  }
  // Left by a mount with other rules (docs/volumes.md): what they no longer keep goes, and the volume says so.
  const gone = vol ? fs.prune() : [];
  if (gone.length) vol!.warn(`removed what local no longer keeps: ${gone.join(', ')}`);
  const info: MountInfo = { path, fstype: fs.fstype, writable: fs.readOnly ? 'never' : writable, files: 0, directories: 0, bytes: 0 };
  for (const { node } of fs.root.inside()) {
    if (node instanceof ExtFile) {
      info.files++;
      info.bytes += node.size;
    } else info.directories++;
  }
  return info;
}

/**
 * Unmounts what mountStorage() mounted on `path`; EBUSY, saying why, while something in the box uses it (or `inUse` says what).
 * The volume that keeps its local directories commits what it has first (a commit that fails fails this, and it stays), as a
 * volume's unmount does: once this resolves the store has all of it and the key is free.
 */
export async function unmountStorage(k: Kernel, path: string, inUse: (m: Mount) => string | null = () => null): Promise<void> {
  const m = mountedStorageAt(k, path);
  if (!m) throw new KError(E.INVAL, `no external storage is mounted on ${path}`);
  const free = (): void => {
    const why = inUse(m) ?? mountBusy(k, m);
    if (why) throw new KError(E.BUSY, `${path} is in use: ${why}`);
  };
  free();
  const vol = volumesOf(k).find((v) => v.mounted === m);
  if (vol) {
    await vol.settle();
    if (mountedStorageAt(k, path) !== m) throw new KError(E.INVAL, `no external storage is mounted on ${path}`);
    free();
  }
  // No grant outlives the mount (where a box's own bind mount keeps it alive, its changes need one all the same).
  (m.sb as ExtFs).grants?.clear();
  forgetStorageMount(k, m);
  k.vfs.removeMount(m);
  await Promise.all([(m.sb as ExtFs).closed, vol?.closed]);
}

const isPort = (store: unknown): store is MessagePort => typeof MessagePort === 'function' && store instanceof MessagePort;

/** Opens a volume on `store`: one of this thread as it is, or the page's behind a port (portStore), let go of once the volume is done with it. */
async function servedVolume(store: VolumeStore | MessagePort, open: (store: VolumeStore) => Promise<Volume>): Promise<Volume> {
  const served = isPort(store) ? portStore(store) : null;
  try {
    const v = await open(served ?? (store as VolumeStore));
    if (served) void v.closed.then(() => served.close());
    return v;
  } catch (err) {
    served?.close();
    throw err;
  }
}
// --- external storage (end) ---

export type ServiceEvent =
  | { type: 'tty-output'; tty: number; data: Uint8Array }
  | { type: 'stdio'; pid: number; fd: 1 | 2; data: Uint8Array }
  /**
   * `limits`: those that took effect for the process's group by then (limits.ts); `writeBack`: what it wrote
   * under its grants (SpawnRequest.writable) and could not be written back as they were revoked.
   */
  | { type: 'exit'; pid: number; status: number; limits: LimitHit[]; writeBack?: string[] }
  | { type: 'limit'; event: LimitEvent }
  /** Events of the audit record, while the embedder subscribes (auditWatch). */
  | { type: 'audit'; events: AuditEvent[] }
  /** `pid`: the process that called listen() (0: the host's own socket, or the port stops listening). */
  | { type: 'listen'; port: number; listening: boolean; pid: number }
  | { type: 'log'; level: string; message: string }
  /** A file of a directory mount changed outside the box (the user edited it): its path in the box. */
  | { type: 'outside-change'; path: string }
  /** The display's windows changed, while the embedder watches them (box.display.onWindows). */
  | { type: 'windows'; windows: WindowInfo[] }
  /** The display's applications may have changed, while the embedder watches them (box.display.onApps). */
  | { type: 'apps' }
  /** Who operates the display's seat changed, while the embedder watches it (box.display.onOperator). */
  | { type: 'operator'; operator: Operator }
  /** Does a Link entry's page of the box's own server open in a web window, and where? The embedder answers ask `ask` (display call webAnswer). */
  | ({ type: 'webAsk' } & WebAsk)
  /**
   * A program asks for a file chooser (the session bus's portal), while the embedder answers them (box.display.onFileAsk):
   * the embedder answers ask `ask` (display call fileAnswer); or that ask is void (fileAskGone).
   */
  | FileAskEvent
  // --- sound (begin) ---
  /** The box's sound changed state (box.audio, docs/audio.md). */
  | { type: 'audio'; state: AudioState }
  // --- sound (end) ---
  /** The box's serial ports: one came, went, or was opened or closed by the box (box.serial, docs/serial.md). */
  | { type: 'serial'; ports: SerialPortInfo[] }
  | FetchEvent
  // --- host commands (begin) ---
  | HostCommandEvent
  // --- host commands (end) ---
  | { type: 'net'; record: NetRecord }
  /** Whether a volume has changes not committed, now: to a page that shares no memory with the kernel (watchVolumes). */
  | { type: 'volumes-pending'; pending: boolean };

export class KernelService {
  readonly kernel: Kernel;
  private readonly emit: (event: ServiceEvent) => void;
  private readonly ttys = new Map<number, Tty>();
  private readonly handles = new Map<number, File>();
  private readonly procs = new Map<number, Process>();
  /** The writing ends of the stdin of processes spawned with openStdin. */
  private readonly stdins = new Map<number, PipeEnd>();
  /** Standalone volumes mounted through mountVolume(), by normalized mount path (K5). */
  private readonly volumeMounts = new Map<string, MountedRecord>();
  private nextHandle = 1;
  private snapshotStore: Snapshots | null = null;
  /** Fetches the contents of lazily installed files. */
  fetchFile: (url: string) => Promise<Uint8Array> = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };

  /** Requests of the fetch network that the embedding page makes (net/fetch-page.ts). */
  pageFetch: PageFetch | null = null;

  constructor(kernel: Kernel, emit: (event: ServiceEvent) => void) {
    this.kernel = kernel;
    this.emit = emit;
    kernel.onListen = (port, listening, pid) => emit({ type: 'listen', port, listening, pid });
    kernel.limits.onEvent = (event) => {
      emit({ type: 'limit', event });
      limitTaken(kernel, event);
    };
    // What a group met, as its first process exits (the group may go with it).
    kernel.exitHooks.push((proc) => {
      if (this.procs.get(proc.pid) === proc && proc.group) this.exitLimits.set(proc.pid, kernel.limits.groupHits(proc.group));
    });
    // --- host commands (begin) ---
    this.hostCommands = new HostCommands(kernel, emit);
    // --- host commands (end) ---
    // --- sound (begin) ---
    kernel.audio.onChange = (state) => emit({ type: 'audio', state });
    // --- sound (end) ---
  }

  // --- host commands (begin) ---
  // Commands of the box that the embedder implements (hostcmd.ts, docs/host-commands.md).
  private readonly hostCommands: HostCommands;

  /**
   * Puts `name` on PATH as a host command (again: a new description). Something
   * else at its place is not replaced (EEXIST); `atBoot`: say so in the log
   * and return false instead (a file the user keeps must not stop the box from booting).
   */
  hostCommandRegister(name: string, description?: string, atBoot = false): boolean {
    try {
      this.hostCommands.register(name, description);
      return true;
    } catch (err) {
      if (!atBoot || !(err instanceof KError) || err.errno !== E.EXIST) throw err;
      this.kernel.platform.log('warn', `host command ${name} is not registered: a file of the box is at /usr/local/bin/${name}`);
      return false;
    }
  }

  /** Takes `name` off PATH; calls in progress go on. */
  hostCommandUnregister(name: string): boolean {
    return this.hostCommands.unregister(name);
  }

  hostCommandList(): HostCommandInfo[] {
    return this.hostCommands.list();
  }

  /** How many calls may be in progress at once (default 32); one more fails with EAGAIN. */
  hostCommandMaxCalls(max: number): void {
    if (!Number.isInteger(max) || max < 1) throw new KError(E.INVAL, `not a number of calls: ${max}`);
    this.hostCommands.maxCalls = max;
  }

  /** Up to `max` bytes of call `id`'s stdin, read when asked; empty at its end. */
  hostCommandRead(id: number, max: number): Promise<Uint8Array> {
    return this.hostCommands.call(id).pageRead(max);
  }

  /** Output of call `id` to stdout (1) or stderr (2); resolves once the box has room for more. */
  hostCommandWrite(id: number, fd: number, data: Uint8Array): Promise<void> {
    return this.hostCommands.call(id).pageWrite(fd, data);
  }

  /** Call `id` is done: its process exits with `status` once its output is out. */
  hostCommandExit(id: number, status: number): void {
    this.hostCommands.call(id).pageExit(status);
  }
  // --- host commands (end) ---

  /** The embedding page's answer to a request of the fetch network, one part at a time. */
  fetchReply(id: number, part: FetchReply): Promise<void> {
    return this.pageFetch?.reply(id, part) ?? Promise.resolve();
  }

  private readonly exitLimits = new Map<number, LimitHit[]>();

  // --- terminals -------------------------------------------------------------------

  createTty(cols: number, rows: number): number {
    const tty = this.kernel.createTty();
    tty.winsize = { rows, cols, xpixel: 0, ypixel: 0 };
    const id = tty.index;
    tty.onOutput = (data) => this.emit({ type: 'tty-output', tty: id, data });
    this.ttys.set(id, tty);
    return id;
  }

  private tty(id: number): Tty {
    const tty = this.ttys.get(id);
    if (!tty) throw new KError(E.NXIO, `no such terminal ${id}`);
    return tty;
  }

  ttyInput(id: number, data: Uint8Array): void {
    this.tty(id).input(data);
  }

  ttyResize(id: number, cols: number, rows: number): void {
    this.tty(id).resize(cols, rows);
  }

  // --- processes ---------------------------------------------------------------------

  async spawn(req: SpawnRequest): Promise<number> {
    const k = this.kernel;
    const grants = grantsFor(k, req.writable);
    // Output of what the process started can outlive it: none goes out after its exit (nobody claims it then).
    let exited = false;
    const sink = (fd: 1 | 2) => (data: Uint8Array, pid: number) => {
      if (!exited) this.emit({ type: 'stdio', pid, fd, data });
    };
    let stdinPipe: Pipe | undefined;
    let writer: PipeEnd | undefined;
    if (req.openStdin && req.tty === undefined) {
      stdinPipe = new Pipe(Math.max(65536, req.stdin?.byteLength ?? 0));
      writer = new PipeEnd(stdinPipe, A.O_WRONLY, () => {});
      writer.ref();
    }
    const proc = await k
      .spawn({
        path: req.path,
        argv: req.argv,
        env: req.env,
        cwd: req.cwd,
        tty: req.tty !== undefined ? this.tty(req.tty) : undefined,
        stdin: req.stdin,
        stdinPipe,
        stdout: sink(1),
        stderr: sink(2),
        limits: req.limits,
        grants,
      })
      .catch((err) => {
        writer?.unref();
        throw err;
      });
    const pid = proc.pid;
    this.procs.set(pid, proc);
    if (writer) this.stdins.set(pid, writer);
    void k.waitExit(proc).then(async (status) => {
      this.procs.delete(pid);
      this.stdinClose(pid);
      const limits = this.exitLimits.get(pid) ?? [];
      this.exitLimits.delete(pid);
      // Its grants went with it (limits.ts leave): it has ended once what it wrote is with the storage.
      const writeBack = (await proc.group?.revoked) ?? [];
      exited = true;
      this.emit({ type: 'exit', pid, status, limits, ...(writeBack.length ? { writeBack } : {}) });
    });
    return pid;
  }

  /** Writes to the stdin of a process spawned with openStdin; waits while the pipe is full. */
  async stdinWrite(pid: number, data: Uint8Array): Promise<number> {
    const writer = this.stdins.get(pid);
    if (!writer) throw new KError(E.PIPE, `stdin of ${pid} is not open`);
    return writer.write(null, data);
  }

  /** Closes the stdin of a process spawned with openStdin: it reads end-of-file. */
  stdinClose(pid: number): void {
    this.stdins.get(pid)?.unref();
    this.stdins.delete(pid);
  }

  /** Sends a signal to a process, or with a negative pid to a process group, as kill(2). */
  kill(pid: number, signal: number): void {
    const k = this.kernel;
    if (pid < 0) {
      if (![...k.procs.values()].some((p) => p.pgid === -pid && p.state !== 'zombie')) throw new KError(E.SRCH);
      k.signalProcessGroup(-pid, signal);
      return;
    }
    const proc = k.procs.get(pid);
    if (!proc) throw new KError(E.SRCH);
    k.sendSignal(proc, signal);
  }

  /**
   * Sends `signal` (0: none) to `pid` and what it started: the processes of
   * the group it started (even those whose parents are gone), its descendants,
   * and its process group. Returns how many of them were alive (zombies are not).
   */
  signalTree(pid: number, signal: number): number {
    const k = this.kernel;
    let alive = 0;
    for (const p of this.tree(pid)) {
      if (p.state !== 'running' || p === k.init) continue;
      alive++;
      if (signal) k.sendSignal(p, signal);
    }
    return alive;
  }

  /** What signalTree() signals of: `pid`, the group it started, its process group, and their descendants. */
  private tree(pid: number): Set<Process> {
    const k = this.kernel;
    const tree = new Set<Process>();
    const root = k.procs.get(pid);
    if (root) tree.add(root);
    for (const p of k.limits.groups.get(pid)?.procs ?? []) tree.add(p);
    for (const p of k.procs.values()) if (p.pgid === pid) tree.add(p);
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of k.procs.values()) {
        if (!tree.has(p) && p.parent && tree.has(p.parent)) {
          tree.add(p);
          grew = true;
        }
      }
    }
    return tree;
  }

  /**
   * Processes that `pid` starts from now on go into a group of their own with
   * `limits` (a command a shell runs), until endCommand(pid); they, and the
   * shell itself meanwhile, may change the mounts of `writable` (grantsFor).
   * Returns its id.
   */
  startCommand(pid: number, limits: GroupLimits, writable?: string[]): number {
    const proc = this.kernel.findProcess(pid);
    return this.kernel.limits.startCommand(proc, limits, grantsFor(this.kernel, writable));
  }

  /**
   * Ends startCommand(): resolves, once the command's grants are revoked and what it wrote under them is with
   * the storage, with the limits that took effect for its processes; `details`, as { limitsHit, writeBack }
   * with what could not be written back (a page older than grants asks without it, and gets the limits alone).
   */
  async endCommand(pid: number, details = false): Promise<LimitHit[] | { limitsHit: LimitHit[]; writeBack?: string[] }> {
    const proc = this.kernel.procs.get(pid);
    const group = proc?.childGroup;
    const limitsHit = proc ? this.kernel.limits.endCommand(proc) : [];
    const writeBack = (await group?.revoked) ?? [];
    return details ? { limitsHit, ...(writeBack.length ? { writeBack } : {}) } : limitsHit;
  }

  /** Memory, CPU time and threads of each process, of each group and of the box; what its limits refused (limits.ts). */
  usage(): BoxUsage {
    return this.kernel.limits.usage();
  }

  // --- the audit record --------------------------------------------------------------

  private get audit(): Audit {
    if (!this.kernel.audit) throw new KError(E.INVAL, 'the box keeps no audit record: boot it with { audit: true }');
    return this.kernel.audit;
  }

  auditRead(since: number, limit: number): AuditBatch {
    return this.audit.read(since, limit);
  }

  /**
   * An event of the embedder's, with where it came from (the page's handler
   * says; default the page itself); 0 and nothing recorded if the box keeps
   * no audit record.
   */
  auditNote(event: Record<string, unknown>, from: NoteSource = { source: 'page' }): number {
    if (!this.kernel.audit) return 0;
    const source = from.source === 'remote' ? 'remote' : 'page';
    return this.kernel.audit.note(event, from.connection !== undefined ? { source, connection: String(from.connection) } : { source });
  }

  /** Sends the events recorded from now on as they come (ServiceEvent 'audit'), or stops. */
  auditWatch(on: boolean): void {
    this.audit.onEvents = on ? (events) => this.emit({ type: 'audit', events }) : null;
  }

  ps(): ProcessInfo[] {
    return [...this.kernel.procs.values()].map((p) => ({
      pid: p.pid,
      ppid: p.parent ? p.parent.pid : 0,
      pgid: p.pgid,
      sid: p.sid,
      comm: p.comm,
      argv: p.argv,
      state: p.state === 'zombie' ? 'zombie' : p.stopped ? 'stopped' : 'running',
      threads: [...p.threads.values()]
        .filter((t) => !t.exited)
        .map((t) => ({
          tid: t.tid,
          call: t.inSyscall ? kcallName(t.call) : null,
          channel: t.server ? (CHANNEL_STATES[t.server.state()] ?? String(t.server.state())) : 'none',
        })),
    }));
  }

  /**
   * The kernel's process workers (diagnostics, tests): idle, ready, reused,
   * made, ended, memories their heaps keep alive. `settle`: first as if the
   * pool had been quiet a while.
   */
  workerPool(settle = false): WorkerPoolStats {
    if (settle) this.kernel.workers.settle();
    return this.kernel.workers.stats();
  }

  // --- volumes ------------------------------------------------------------------------------

  /** Commits what the volumes have not yet. Resolves once it is in their stores; rejects as a commit does. */
  async sync(): Promise<void> {
    await Promise.all(volumesOf(this.kernel).map((v) => v.flush()));
  }

  /**
   * Mounts the volume `store` holds on `path`, made if missing (fs/volume.ts, docs/volumes.md): a store of this
   * thread, or a port to the page's (serveStore), which is let go of when the volume goes.
   */
  async mountVolume(path: string, store: VolumeStore | MessagePort, options: VolumeOptions): Promise<MountInfo> {
    const v = await servedVolume(store, async (s) => {
      await mkdirs(this.kernel, path);
      return mountVolume(this.kernel, path, s, options);
    });
    this.volumeMounts.set(absolute(path), { mount: v.mounted!, atPath: v.mounted!.path });
    const info: MountInfo = { path, fstype: 'volume', writable: 'always', files: 0, directories: 0, bytes: v.fs.usedBytes };
    const files = new Set<Inode>();
    const walk = (dir: MemDir): void => {
      for (const node of dir.entries.values()) {
        if (node instanceof MemDir) {
          info.directories++;
          walk(node);
        } else files.add(node);
      }
    };
    walk(v.fs.root);
    info.files = files.size;
    return info;
  }

  /** The volume mounted on `path`, if one is: its own, or the one a directory mounted there keeps its local subdirectories in. */
  private volumeAt(path: string): Volume | null {
    const abs = absolute(path);
    const m = mountedStorageAt(this.kernel, abs) ?? verifiedMount(this.kernel, abs, this.volumeMounts.get(abs));
    return (m && volumesOf(this.kernel).find((v) => v.mounted === m)) ?? null;
  }

  private volume(path: string): Volume {
    const v = this.volumeAt(path);
    if (!v) throw new KError(E.INVAL, `no volume is mounted on ${path}`);
    return v;
  }

  volumeStatus(path: string): VolumeStatus {
    return this.volume(path).status();
  }

  /**
   * Keeps the page told whether a volume has changes not committed (H5Box.volumesPending): `flag[0]` is 1 while one
   * has, in memory the page shares; without a flag (the page is on another origin), as ServiceEvent 'volumes-pending'.
   */
  watchVolumes(flag: Int32Array | null): void {
    watchPending(this.kernel, flag ? (pending) => Atomics.store(flag, 0, pending ? 1 : 0) : (pending) => this.emit({ type: 'volumes-pending', pending }));
  }

  /** Commits what is left and unmounts the volume on `path`; EBUSY, saying why, while something in the box uses it. */
  async unmountVolume(path: string): Promise<void> {
    const v = this.volume(path);
    // A directory whose local subdirectories it keeps goes as external storage does (unmountStorage commits it first).
    if (v.mounted!.sb !== v.fs) return unmountStorage(this.kernel, path, this.embedderUses);
    const m = v.mounted!;
    await v.unmount(this.embedderUses);
    for (const [key, reg] of this.volumeMounts) if (reg.mount === m) this.volumeMounts.delete(key);
  }

  /** Why the embedder keeps mount `m` in use: a file it opened (open()) is on it. */
  private readonly embedderUses = (m: Mount): string | null =>
    [...this.handles.values()].some((f) => f.path && this.kernel.vfs.mountOf(f.path) === m) ? "a file opened through the box's API is on it" : null;

  // --- portals -------------------------------------------------------------------------

  /** TCP ports that currently have a listener inside the box, as the `listen` events told: not those of the kernel's own helpers. */
  listeningPorts(): number[] {
    const { tcp, internalPorts } = this.kernel.net;
    const ports: number[] = [];
    for (const [port, sock] of tcp) if (sock.state === 'listening' && !internalPorts.has(port)) ports.push(port);
    return ports.sort((a, b) => a - b);
  }

  /**
   * What serves TCP port `port` (H5Box.stopPortal): the processes that hold a socket listening on it, and their
   * services. A holder's service is rooted where going up its parents would leave its group (limits.ts: the
   * command it is part of, what box.exec() or one command of a shell session started), reach init, or reach the
   * shell of a terminal (a session leader with one: the jobs it runs share its group); it is that root and what
   * the root started, as signalTree() sees it. EPERM for a port a helper of the kernel's listens on.
   */
  portService(port: number): PortService {
    const k = this.kernel;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new KError(E.INVAL, `not a TCP port: ${port}`);
    if (k.net.internalPorts.has(port)) throw new KError(E.PERM, `port ${port} is the kernel's own (a helper of the fetch network listens there)`);
    const holders = [...k.procs.values()].filter(
      (p) => p.state === 'running' && [...p.fds.entries()].some(([, { file }]) => file instanceof Socket && file.state === 'listening' && k.net.tcp.holds(port, file)),
    );
    const pids = new Set<number>();
    for (const holder of holders) {
      let root = holder;
      for (let p = holder.parent; p && p !== k.init && p.group === holder.group && !(p.ctty && p.sid === p.pid); p = p.parent) root = p;
      for (const p of this.tree(root.pid)) if (p.state === 'running' && p !== k.init) pids.add(p.pid);
    }
    return {
      listening: k.net.tcp.hasListener(port),
      holders: holders.map((p) => ({ pid: p.pid, comm: p.comm })),
      pids: [...pids].sort((a, b) => a - b),
    };
  }

  // --- portals: streams (begin) ---
  // HTTP responses and raw TCP connections are streams with an id. Their
  // data moves only when the embedder asks for it, so a fast server waits for
  // a slow reader instead of filling memory.

  private readonly streams = new Map<number, HostConnection | HttpExchange>();
  private nextStream = 1;

  private hostConnection(port: number): HostConnection {
    const sock = this.kernel.net.connectFromHost(port);
    if (!sock) throw new KError(E.CONNREFUSED, `nothing is listening on port ${port}`);
    return new HostConnection(sock);
  }

  private addStream(stream: HostConnection | HttpExchange): number {
    const id = this.nextStream++;
    this.streams.set(id, stream);
    return id;
  }

  /** Opens a TCP connection to a port in the box. Returns its stream id. */
  connectPort(port: number): number {
    return this.addStream(this.hostConnection(port));
  }

  /** Sends an HTTP request to a port in the box. Returns the stream id of its response. */
  httpOpen(port: number, req: HttpRequest): number {
    return this.addStream(new HttpExchange(this.hostConnection(port), port, req));
  }

  /** Waits for the head of a response opened with httpOpen(). */
  httpHead(id: number): Promise<HttpHead> {
    const stream = this.streams.get(id);
    if (!(stream instanceof HttpExchange)) throw new KError(E.BADF);
    return stream.head;
  }

  /** Up to `max` bytes of a stream (a response body); empty at its end. */
  async streamRead(id: number, max: number = READ_SIZE): Promise<Uint8Array> {
    const stream = this.streams.get(id);
    if (!stream) return new Uint8Array(0);
    const data = await stream.read(Math.max(1, Math.min(max, 1 << 20)));
    if (data.byteLength === 0 && stream instanceof HttpExchange) this.streams.delete(id);
    // A view would carry its whole buffer across the worker boundary.
    return data.byteOffset === 0 && data.byteLength === data.buffer.byteLength ? data : data.slice();
  }

  /** Sends bytes on a connection; resolves once the box has taken them. */
  async streamWrite(id: number, data: Uint8Array): Promise<void> {
    const stream = this.streams.get(id);
    if (!(stream instanceof HostConnection)) throw new KError(E.PIPE);
    await stream.write(data);
  }

  /** Ends what is sent on a connection; the server reads end-of-file. */
  streamShutdown(id: number): void {
    const stream = this.streams.get(id);
    if (stream instanceof HostConnection) stream.shutdown();
  }

  /** Closes a stream: the server sees the connection go away. */
  streamClose(id: number): void {
    this.streams.get(id)?.close();
    this.streams.delete(id);
  }
  // --- portals: streams (end) ---

  // --- filesystem ----------------------------------------------------------------------

  private get ctx() {
    return this.kernel.hostCtx;
  }
  private get cred() {
    return this.kernel.hostCred;
  }
  private get root() {
    return this.kernel.vfs.root;
  }

  async mkdir(path: string, recursive: boolean, mode = 0o755): Promise<void> {
    if (recursive) await mkdirs(this.kernel, path, mode);
    else await storageWorkOf(() => this.kernel.vfs.mkdir(this.ctx, this.cred, this.root, path, mode, null));
  }

  async writeFile(path: string, data: Uint8Array, mode = 0o644): Promise<void> {
    const slash = path.lastIndexOf('/');
    if (slash > 0) await this.mkdir(path.slice(0, slash), true);
    const { dir } = this.kernel.vfs.walkParent(this.ctx, this.root, path, null);
    if (!(dir[dir.length - 1].inode.sb instanceof ExtFs)) return this.kernel.writeFile(path, data, mode);
    // External storage: through a file, as a program writes one.
    const file = await this.kernel.vfs.open(this.ctx, this.cred, this.root, path, A.O_WRONLY | A.O_CREAT | A.O_TRUNC, mode, null);
    file.ref();
    try {
      await file.write(null, data);
      if (file.audit) file.audit.bytes += data.byteLength;
    } finally {
      // As close(2): a directory mount's file is written back by then, and its error is this call's.
      await storageWorkOf(() => file.unref());
    }
  }

  readFile(path: string): Promise<Uint8Array> {
    return this.kernel.readFile(path);
  }

  stat(path: string, followSymlinks = true): KStat {
    return this.kernel.vfs.stat(this.ctx, this.root, path, followSymlinks ? 0 : A.AT_SYMLINK_NOFOLLOW, null);
  }

  exists(path: string): boolean {
    try {
      this.stat(path);
      return true;
    } catch (err) {
      if (err instanceof KError) return false;
      throw err;
    }
  }

  readdir(path: string): { name: string; type: number }[] {
    const inode = this.kernel.vfs.resolveInode(this.ctx, this.root, path, true, null);
    return inode.readdir(null).map((e) => ({ name: e.name, type: A.modeToDtype(e.inode.mode) }));
  }

  async remove(path: string, recursive: boolean): Promise<void> {
    const work: (Promise<void> | null)[] = [];
    const remove = (path: string): void => {
      const vfs = this.kernel.vfs;
      const st = this.stat(path, false);
      if ((st.mode & A.S_IFMT) !== A.S_IFDIR) {
        work.push(storageWorkOf(() => vfs.unlink(this.ctx, this.cred, this.root, path, null)));
        return;
      }
      if (recursive) {
        for (const entry of this.readdir(path)) remove(`${path}/${entry.name}`);
      }
      work.push(storageWorkOf(() => vfs.rmdir(this.ctx, this.cred, this.root, path, null)));
    };
    remove(path);
    await Promise.all(work);
  }

  async rename(from: string, to: string): Promise<void> {
    await storageWorkOf(() => this.kernel.vfs.rename(this.ctx, this.cred, this.root, from, this.root, to, 0, null));
  }

  symlink(target: string, path: string): void {
    this.kernel.symlink(target, path);
  }

  chmod(path: string, mode: number): void {
    this.kernel.chmodPath(path, mode);
  }

  /** Registers files whose contents are fetched from `url` on first use. */
  installLazyFiles(files: LazyFileSpec[]): void {
    for (const f of files) {
      this.kernel.writeLazyFile(f.path, f.size, () => this.fetchFile(f.url), f.mode ?? 0o644);
    }
  }

  // --- snapshots ---------------------------------------------------------------------

  private get snapshots(): Snapshots {
    return (this.snapshotStore ??= new Snapshots(this.kernel));
  }

  /** Records the root filesystem as it is now (snapshot.ts); the audit record marks it. */
  snapshot(): SnapshotInfo {
    const info = this.snapshots.take();
    this.kernel.audit?.mark({ type: 'checkpoint', id: info.id });
    return info;
  }

  listSnapshots(): SnapshotInfo[] {
    return this.snapshots.list();
  }

  restoreSnapshot(id: number, options: RestoreOptions = {}): RestoreInfo {
    const info = this.snapshots.restore(id, options);
    this.kernel.audit?.mark({ type: 'rollback', id, killed: info.killed.length, changed: info.changed });
    return info;
  }

  dropSnapshot(id: number): void {
    this.snapshots.drop(id);
  }

  /** Writes a snapshot (or the filesystem now, for null) as a layer to boot other boxes from. */
  exportSnapshot(id: number | null, options: ExportOptions = {}): Promise<ExportInfo> {
    return this.snapshots.export(id, options);
  }

  /** What the plain images mounted were mounted from, in order, and the digests they were pinned by: a clone mounts them below its snapshot. */
  imageSources(): MountedImage[] {
    return baseImageSources(this.kernel);
  }

  /**
   * Mounts a root filesystem image (or a snapshot over it) from a URL (read in ranges as files are used), a Blob or its bytes;
   * `sha256`: its digest, which every byte read must trace back to (imagefs.ts, MountImageOptions); `first`: for a URL,
   * what the page has read of it already (boot()).
   */
  async mountImage(image: ImageSource, sha256: string | null = null, first?: ImageFirst): Promise<ImageInfo> {
    const platform = this.kernel.platform;
    const cache =
      typeof image === 'string' && platform.openCache ? await platform.openCache(IMAGE_CACHE).catch(() => null) : null;
    return mountImage(this.kernel, image, { cache, sha256, first });
  }

  // --- external storage (begin) ---

  /** See mountStorage(). */
  async mount(path: string, source: MountSource, options: MountOptions = false): Promise<MountInfo> {
    const info = await mountStorage(this.kernel, path, source, options);
    const fs = this.extFs(path);
    if (fs.shared) fs.onOutsideChange = (p) => this.emit({ type: 'outside-change', path: `${path.replace(/\/+$/, '')}/${p.join('/')}` });
    return info;
  }

  /** The external storage mounted on `path`. */
  private extFs(path: string): ExtFs {
    const m = mountedStorageAt(this.kernel, path);
    if (!m) throw new KError(E.INVAL, `no external storage is mounted on ${path}`);
    return m.sb as ExtFs;
  }

  /**
   * Sets the overlay of the directory mounted on `path` (fs/extfs.ts): files
   * that may be executed and symbolic links, which the user's disk cannot
   * hold for the box; kept in memory, never written (H5Box.readGitIndex).
   */
  overlay(path: string, entries: OverlayEntry[], replace = true): void {
    this.extFs(path).seed(entries, replace);
  }

  /**
   * Forgets what the box knows of `path` on a directory mount (ExtFs.invalidate) and, with `recursive`, of
   * all below it, directory mounts there too: the next look asks the storage. Asks it nothing now. Elsewhere
   * there is nothing that could be out of date (memory, images, OPFS and Blobs, which only the box changes):
   * nothing happens. `path` as the mount table spells it ("." and ".." taken out, symbolic links not
   * followed); it need not exist (made outside, the box does not know of it yet).
   */
  invalidate(path: string, recursive = false): void {
    const at = absolute(String(path));
    const within = (p: string, m: string): boolean => m === '/' || p === m || p.startsWith(`${m}/`);
    const registered = storageMounts.get(this.kernel);
    if (!registered) return;
    const mounts = this.kernel.vfs.listMounts();
    // The mount it lies on: the deepest mount point at or above it, the last of those stacked there.
    let on = mounts[0];
    for (const m of mounts) if (within(at, m.path) && m.path.length >= on.path.length) on = m;
    const live = (mountPath: string, reg: MountedRecord): boolean => mountedStorageAt(this.kernel, mountPath) === reg.mount;
    if (on.sb instanceof ExtFs) {
      for (const [mountPath, reg] of registered) {
        if (reg.mount === on && live(mountPath, reg)) {
          on.sb.invalidate(on.root, at.slice(on.path.length).split('/').filter((n) => n !== ''), recursive === true);
          break;
        }
      }
    }
    if (recursive !== true) return;
    for (const [mountPath, reg] of registered) {
      if (reg.atPath !== at && within(reg.atPath, at) && live(mountPath, reg)) {
        (reg.mount.sb as ExtFs).invalidate(reg.mount.root, [], true);
      }
    }
  }

  /** Unmounts external storage mounted with mount(), or a volume (unmountVolume()); EBUSY, saying why, while something in the box uses it. */
  unmount(path: string): Promise<void> {
    if (this.volumeAt(path)) return this.unmountVolume(path);
    // Files the embedder has open count too.
    return unmountStorage(this.kernel, path, this.embedderUses);
  }

  /**
   * A file of the box as a File: on external storage, without reading it where
   * the storage can (OPFS, a Blob; a host directory's file over 64 MiB), the
   * page can hand it to URL.createObjectURL() or a <video>; otherwise (memfs,
   * a host directory's smaller file) a copy of its contents.
   */
  async getFile(path: string): Promise<globalThis.File> {
    const r = this.kernel.vfs.walk(this.ctx, this.root, path, true, null);
    const inode = r.path[r.path.length - 1].inode;
    if (inode.isDir) throw new KError(E.ISDIR);
    if (!inode.isRegular) throw new KError(E.INVAL, `not a regular file: ${path}`);
    const name = r.path[r.path.length - 1].name;
    let blob: Blob;
    if (inode instanceof ExtFile) blob = await inode.blob();
    else if (inode instanceof MemFile) {
      blob = new Blob([(await inode.readAsync(0, inode.size)) as Uint8Array<ArrayBuffer>]);
      inode.sb.trimCache();
    } else blob = new Blob([(await this.kernel.readFile(path)) as Uint8Array<ArrayBuffer>]);
    return new globalThis.File([blob], name, { lastModified: inode.mtime });
  }
  // --- external storage (end) ---

  // --- file handles ----------------------------------------------------------------------

  async open(path: string, flags: number, mode = 0o644): Promise<number> {
    const file = await this.kernel.vfs.open(this.ctx, this.cred, this.root, path, flags, mode, null);
    file.ref();
    const id = this.nextHandle++;
    this.handles.set(id, file);
    return id;
  }

  private handle(id: number): File {
    const f = this.handles.get(id);
    if (!f) throw new KError(E.BADF);
    return f;
  }

  async read(id: number, length: number): Promise<Uint8Array> {
    const data = await this.handle(id).read(null, length);
    return data.slice();
  }

  async write(id: number, data: Uint8Array): Promise<number> {
    return this.handle(id).write(null, data);
  }

  seek(id: number, offset: number, whence: number): number {
    return this.handle(id).seek(offset, whence);
  }

  fileSize(id: number): number {
    return this.handle(id).stat().size;
  }

  close(id: number): void {
    const f = this.handle(id);
    this.handles.delete(id);
    f.unref();
  }

  /** The display (docs/display.md): `op` is one of H5Box.display's calls; its windows come as ServiceEvent 'windows' while watched. */
  display(op: string, ...args: unknown[]): Promise<unknown> {
    const k = this.kernel;
    return displayCall(k, op, args, (event) => this.emit(event), dropStorage(k), this);
  }

  // --- sound (begin) ---
  /** box.audio (docs/audio.md): 'info'; 'resume'; 'gain' with the volume (0 to 1) and whether muted. */
  audio(op: string, ...args: unknown[]): AudioInfo {
    const audio = this.kernel.audio;
    if (op === 'resume') audio.resume();
    else if (op === 'gain') audio.setGain(Number(args[0]), args[1] === true);
    else if (op !== 'info') throw new KError(E.INVAL, `audio: no ${op}`);
    return audio.info();
  }
  // --- sound (end) ---

  /**
   * box.serial (docs/serial.md): `ports`, the box's serial ports; `scan`, after the page's requestPort(), with what
   * it says of the port chosen: that port. Their changes come as ServiceEvent 'serial'. ENODEV on a host without any.
   */
  async serial(op: string, ...args: unknown[]): Promise<unknown> {
    const driver = await serial(this.kernel);
    driver.onChange = (ports) => this.emit({ type: 'serial', ports });
    return driver.call(op, args);
  }

  /** Stops the box, once the volumes have committed what is left. */
  async shutdown(): Promise<void> {
    await Promise.all([
      ...volumesOf(this.kernel).map((v) => v.close()),
      this.kernel.loader.flushArm64Cache(),
    ]);
    for (const f of this.handles.values()) f.unref();
    this.handles.clear();
    this.kernel.stop();
  }

  /** Pre-starts up to `count` idle process workers (clamped by WorkerPool) during host idle time. */
  warmWorkers(count: number): void {
    if (Number.isFinite(count) && count > 0) this.kernel.workers.warm(Math.floor(count));
  }
}

/** Methods callable through the RPC boundary. */
export type ServiceMethod = {
  [K in keyof KernelService]: KernelService[K] extends (...args: any[]) => any ? K : never;
}[keyof KernelService];
