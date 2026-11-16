// The kernel's host-facing service: a plain-data, promise-based interface the
// embedder uses to drive a box (start processes, feed terminals, touch files).
//
// In a browser the kernel lives in a dedicated worker and this interface is
// reached through postMessage; in Node it can be called directly.

import * as A from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { kcallName, type KStat } from '../shared/kcalls.ts';
import type { File } from './fs/file.ts';
import { mountImage, type ImageInfo } from './fs/imagefs.ts';
import type { Kernel } from './kernel.ts';
import { HostConnection, HttpExchange, READ_SIZE, type HttpHead, type HttpRequest } from './net/http.ts';
import {
  DEFAULT_PERSIST_ROOTS,
  IndexedDbPersistStore,
  Persistence,
  type PersistStore,
} from './persist.ts';
import type { Process } from './task.ts';
import type { Tty } from './tty.ts';

export interface SpawnRequest {
  path: string;
  argv: string[];
  env: string[];
  cwd?: string;
  /** Terminal id from createTty(); without one, stdio is reported as events. */
  tty?: number;
  stdin?: Uint8Array;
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

const CHANNEL_STATES = ['idle', 'request', 'response', 'waiting', 'dead'];

/** Cache API cache holding the header, index and chunks read from filesystem images. */
const IMAGE_CACHE = 'h5box-images';

export type ServiceEvent =
  | { type: 'tty-output'; tty: number; data: Uint8Array }
  | { type: 'stdio'; pid: number; fd: 1 | 2; data: Uint8Array }
  | { type: 'exit'; pid: number; status: number }
  | { type: 'listen'; port: number; listening: boolean }
  | { type: 'log'; level: string; message: string };

export class KernelService {
  readonly kernel: Kernel;
  private readonly emit: (event: ServiceEvent) => void;
  private readonly ttys = new Map<number, Tty>();
  private readonly handles = new Map<number, File>();
  private readonly procs = new Map<number, Process>();
  private nextHandle = 1;
  private persistence: Persistence | null = null;
  /** Creates the store for a storage key (IndexedDB unless overridden). */
  createPersistStore: (storageKey: string) => PersistStore = (key) => new IndexedDbPersistStore(key);
  /** Fetches the contents of lazily installed files. */
  fetchFile: (url: string) => Promise<Uint8Array> = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch ${url}: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  };

  constructor(kernel: Kernel, emit: (event: ServiceEvent) => void) {
    this.kernel = kernel;
    this.emit = emit;
    kernel.onListen = (port, listening) => emit({ type: 'listen', port, listening });
  }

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
    let pid = 0;
    const proc = await k.spawn({
      path: req.path,
      argv: req.argv,
      env: req.env,
      cwd: req.cwd,
      tty: req.tty !== undefined ? this.tty(req.tty) : undefined,
      stdin: req.stdin,
      stdout: (data) => this.emit({ type: 'stdio', pid, fd: 1, data }),
      stderr: (data) => this.emit({ type: 'stdio', pid, fd: 2, data }),
    });
    pid = proc.pid;
    this.procs.set(pid, proc);
    void k.waitExit(proc).then((status) => {
      this.procs.delete(pid);
      this.emit({ type: 'exit', pid, status });
    });
    return pid;
  }

  kill(pid: number, signal: number): void {
    const proc = this.kernel.procs.get(pid);
    if (!proc) throw new KError(E.SRCH);
    this.kernel.sendSignal(proc, signal);
  }

  ps(): ProcessInfo[] {
    return [...this.kernel.procs.values()].map((p) => ({
      pid: p.pid,
      ppid: p.parent ? p.parent.pid : 0,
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

  // --- persistence ---------------------------------------------------------------------

  /**
   * Restores the trees saved under `storageKey` and keeps them saved from now
   * on. Returns the number of restored entries. A key can be used by one box
   * at a time.
   */
  async enablePersistence(storageKey: string, roots: string[] = DEFAULT_PERSIST_ROOTS): Promise<number> {
    if (this.persistence) throw new KError(E.BUSY, 'persistence is already enabled');
    const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
    if (locks) {
      // Wait a moment rather than failing at once: after a reload, the
      // previous page's box may not have been torn down yet.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), 3000);
      const acquired = await new Promise<boolean>((resolve) => {
        locks
          .request(`h5box:${storageKey}`, { signal: abort.signal }, () => {
            resolve(true);
            // Hold the lock for as long as this box lives.
            return new Promise<void>(() => {});
          })
          .catch(() => resolve(false));
      });
      clearTimeout(timer);
      if (!acquired) throw new KError(E.BUSY, `storage key "${storageKey}" is in use by another tab`);
    }
    const persistence = new Persistence(this.kernel, this.createPersistStore(storageKey), roots);
    const restored = await persistence.restore();
    persistence.start();
    this.persistence = persistence;
    return restored;
  }

  /** Saves pending changes now. Resolves once they are durable. */
  async sync(): Promise<{ written: number; removed: number }> {
    if (!this.persistence) return { written: 0, removed: 0 };
    return this.persistence.sync();
  }

  // --- portals -------------------------------------------------------------------------

  /** TCP ports that currently have a listener inside the box. */
  listeningPorts(): number[] {
    const ports: number[] = [];
    for (const [port, sock] of this.kernel.net.tcp) if (sock.state === 'listening') ports.push(port);
    return ports.sort((a, b) => a - b);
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

  mkdir(path: string, recursive: boolean, mode = 0o755): void {
    if (recursive) this.kernel.mkdirp(path, mode);
    else this.kernel.vfs.mkdir(this.ctx, this.cred, this.root, path, mode, null);
  }

  writeFile(path: string, data: Uint8Array, mode = 0o644): void {
    this.kernel.writeFile(path, data, mode);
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

  remove(path: string, recursive: boolean): void {
    const vfs = this.kernel.vfs;
    const st = this.stat(path, false);
    if ((st.mode & A.S_IFMT) !== A.S_IFDIR) {
      vfs.unlink(this.ctx, this.cred, this.root, path, null);
      return;
    }
    if (recursive) {
      for (const entry of this.readdir(path)) this.remove(`${path}/${entry.name}`, true);
    }
    vfs.rmdir(this.ctx, this.cred, this.root, path, null);
  }

  rename(from: string, to: string): void {
    this.kernel.vfs.rename(this.ctx, this.cred, this.root, from, this.root, to, 0, null);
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

  /** Mounts a root filesystem image from a URL (read in ranges as files are used) or from its bytes. */
  async mountImage(image: string | Uint8Array): Promise<ImageInfo> {
    const platform = this.kernel.platform;
    const cache =
      typeof image === 'string' && platform.openCache ? await platform.openCache(IMAGE_CACHE).catch(() => null) : null;
    return mountImage(this.kernel, image, cache);
  }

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

  shutdown(): void {
    this.persistence?.stop();
    for (const f of this.handles.values()) f.unref();
    this.handles.clear();
    this.kernel.stop();
  }
}

/** Methods callable through the RPC boundary. */
export type ServiceMethod = {
  [K in keyof KernelService]: KernelService[K] extends (...args: any[]) => any ? K : never;
}[keyof KernelService];
