// The display (docs/display.md). Its module (src/display, dist/display.js) is loaded through the platform the first
// time the embedder enables it; until then the box has no socket and nothing of it runs. Here is what the module
// gets of the kernel (DisplayHost): a socket of the host's in the box (net/unix-host.ts), the bytes of files where
// the clients keep them (their shared mappings, mm.ts), memfd files of its own (fs/memfd.ts), and pipes, through
// which it reads the clipboard of a client and gives a client the host's (pipe.ts).

import type { BoxFiles, ClientConnection, Display, DisplayHost, FileAskEvent, FileHandle, FilePlace, GpuLink, Listener, Operator, PlaceSpace, ScreenInit, WebAsk, WindowInfo } from '../display/index.ts';
import * as A from '../shared/abi.ts';
import { E, KError, Restart, restarting } from '../shared/errno.ts';
import { ExtFs } from './fs/extfs.ts';
import { MemFs } from './fs/memfs.ts';
import type { File } from './fs/file.ts';
import type { Inode } from './fs/inode.ts';
import { addSeals, createMemfd } from './fs/memfd.ts';
import type { Gpu } from './gpu.ts';
import { InotifyGroup } from './inotify.ts';
import type { Kernel } from './kernel.ts';
import { Mm } from './mm.ts';
import { HostUnixListener } from './net/unix-host.ts';
import { PageFiles } from './page-files.ts';
import { pageCred } from './task.ts';
import { PIPE_BUF, Pipe, PipeEnd } from './pipe.ts';
import { sleepOn } from './wait.ts';

/**
 * Dropped files into the box and out again, as external storage (service.ts dropStorage(): a read-only Blob mount,
 * whose directories are made with pageCred(), so not in a mount whose changes need a grant, however the path leads).
 */
export interface DropStorage {
  mount(path: string, files: { path: string; blob: Blob | null }[]): Promise<unknown>;
  unmount(path: string): Promise<void>;
}

/**
 * Whether a change at `path` needs a grant (a mount's writable: 'granted', docs/local-dir.md): the display holds none, and
 * the screen that asks for its changes (the desktop's default launchers, a drop) may be the box's own pages' doing (the
 * frame's document, kernel/frame-gate.ts), so there it changes nothing, as a program without one (EROFS). Where `path` is
 * not yet, the nearest directory above it decides. Only for a drop's mount (mountFiles()), to say why before mounting:
 * what decides is that its directories are made with pageCred() (DropStorage), as the display's other changes are
 * (PageFiles, unmountFiles()), which the VFS refuses there itself, also where a link leads there meanwhile.
 */
function needsGrant(k: Kernel, path: string): boolean {
  for (let p = path; ; p = p.slice(0, p.lastIndexOf('/')) || '/') {
    try {
      return k.vfs.resolveInode(k.hostCtx, k.vfs.root, p, true, null).sb.grants !== null;
    } catch {
      if (p === '/') return false;
    }
  }
}

/** The home directory (display/home.ts HOME, which is not loaded here). */
const HOME = '/root';

/**
 * The mounts `list` as the shell shows them (docs/desktop.md 此电脑与属性): those the embedder named in `given`
 * (DesktopOptions.places, by mount point: a name, or false), by that name or not at all; the home directory's volume
 * otherwise named by the shell (''); two or more of one name each by its path (but those the embedder named, as named).
 * `given` is the page's (outside the box), checked here too: what is neither a non-empty string nor false is not used.
 */
export function placeNames(list: readonly FilePlace[], given: unknown): FilePlace[] {
  const of = (path: string): string | false | undefined => {
    const v = typeof given === 'object' && given !== null && Object.hasOwn(given, path) ? (given as Record<string, unknown>)[path] : undefined;
    return v === false || (typeof v === 'string' && v) ? v : undefined;
  };
  const out = list.filter((p) => of(p.path) !== false).map((p) => ({ ...p, name: of(p.path) || (p.path === HOME ? '' : p.name) }));
  const count = new Map<string, number>();
  for (const p of out) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  for (const p of out) if (p.name && of(p.path) === undefined && count.get(p.name)! > 1) p.name = p.path;
  return out;
}

/** Where the display mounts dropped files (display/dnd.ts DROP_DIR, which is not loaded here): no places of the embedder's. */
const DROP_DIR = '/run/user/0/drop';

/** Who hears when a kernel's mount table changes (the VFS tells one function, which tells them all). */
const mountWatchers = new WeakMap<Kernel, Set<() => void>>();

/** Calls `changed` when `k`'s mount table changes; returns what stops it. */
function onMounts(k: Kernel, changed: () => void): () => void {
  let watchers = mountWatchers.get(k);
  if (!watchers) {
    const all = (watchers = new Set<() => void>());
    mountWatchers.set(k, all);
    k.vfs.mountsChanged = () => {
      for (const told of [...all]) told();
    };
  }
  watchers.add(changed);
  return () => void watchers.delete(changed);
}

/** The box's files as root has them, for the display's applications (display/apps.ts); any failure is "none". */
class KernelFiles implements BoxFiles {
  private readonly k: Kernel;
  constructor(k: Kernel) {
    this.k = k;
  }

  /**
   * `fn` (a look at the box's files) run again after each Restart (a directory's handle not read yet is no "nothing
   * there": the storage is asked first); null where it fails, or once the box is shut down (not when the storage answers).
   */
  private settled<T>(fn: () => T): Promise<T | null> {
    const stopped = this.k.stopped;
    return new Promise<T | null>((answer) => {
      const off = (): void => answer(null);
      if (stopped.aborted) return off();
      stopped.addEventListener('abort', off, { once: true });
      new Promise<T>((r) => r(restarting(fn))).then(answer, off).finally(() => stopped.removeEventListener('abort', off));
    });
  }

  stat(path: string): Promise<{ dir: boolean; mode: number; size: number; dev: number; ino: number } | null> {
    return this.settled(() => this.statNow(path));
  }

  private statNow(path: string): { dir: boolean; mode: number; size: number; dev: number; ino: number } {
    const st = this.k.vfs.stat(this.k.hostCtx, this.k.vfs.root, path, 0, null);
    return { dir: (st.mode & A.S_IFMT) === A.S_IFDIR, mode: st.mode & 0o7777, size: st.size, dev: st.dev, ino: st.ino };
  }

  /** Each name's stat as well: a directory whose handle is not read yet is one (the storage asked), not "no directory". */
  async list(path: string): Promise<{ name: string; dir: boolean }[] | null> {
    const names = await this.settled(() => {
      const inode = this.k.vfs.resolveInode(this.k.hostCtx, this.k.vfs.root, path, true, null);
      return inode.isDir ? inode.readdir(null).map((e) => e.name).filter((n) => n !== '.' && n !== '..') : null;
    });
    if (!names) return null;
    return Promise.all(names.map(async (name) => ({ name, dir: (await this.stat(`${path}/${name}`))?.dir === true })));
  }

  async read(path: string, max: number): Promise<Uint8Array | null> {
    const st = await this.stat(path);
    if (!st || st.dir || st.size > max) return null;
    try {
      const data = await this.k.readFile(path);
      return data.byteLength > max ? null : data;
    } catch {
      return null;
    }
  }

  /** As a page's changes (PageFiles): the screen that asks for them may be the box's own pages' doing (needsGrant()). */
  async copyDir(from: string, path: string): Promise<void> {
    const files = new PageFiles(this.k);
    await files.mkdir(path, false);
    for (const { name, inode } of this.k.vfs.resolveInode(this.k.hostCtx, this.k.vfs.root, from, true, null).readdir(null)) {
      if (name !== '.' && name !== '..' && !inode.isDir) await files.copy(`${from}/${name}`, `${path}/${name}`, false);
    }
  }

  watch(dirs: string[], changed: () => void): () => void {
    const vfs = this.k.vfs;
    const group = new InotifyGroup();
    const names = A.IN_CREATE | A.IN_DELETE | A.IN_MOVED_FROM | A.IN_MOVED_TO | A.IN_DELETE_SELF | A.IN_MOVE_SELF;
    const unread: Promise<unknown>[] = [];
    for (const dir of dirs) {
      // The directory itself, or the nearest one above it that there is (it may be made).
      for (let p = dir; p; p = p.slice(0, p.lastIndexOf('/'))) {
        try {
          const inode = vfs.resolveInode(this.k.hostCtx, vfs.root, p, true, null);
          if (inode.isDir) group.addWatch(inode, p === dir ? names | A.IN_CLOSE_WRITE | A.IN_ATTRIB : names);
          break;
        } catch (err) {
          // Not read yet: told once it is (what is there is news to whoever watches), who watches it then. Not there: the one above.
          if (err instanceof Restart) unread.push(err.ready);
        }
      }
    }
    let stopped = false;
    const tell = (): void => {
      if (stopped) return;
      if (group.pending) group.read(group.pendingBytes);
      changed();
    };
    group.readWait.add({ wake: tell });
    for (const ready of unread) void ready.then(tell, tell);
    const offMounts = onMounts(this.k, tell);
    return () => {
      stopped = true;
      group.close();
      offMounts();
    };
  }

  /**
   * The directory's names, their files written, their attributes; where it is not there, the nearest directory above it
   * that is (it may be made). And where its path leads: a name that comes, goes or is renamed in a directory above it
   * may be one the path goes by (a parent renamed, a link put in its place), after which the path leads elsewhere, or
   * nowhere.
   */
  watchDir(path: string, changed: () => void): () => void {
    const vfs = this.k.vfs;
    const at = (p: string): Inode | null => {
      try {
        const inode = vfs.resolveInode(this.k.hostCtx, vfs.root, p, true, null);
        return inode.isDir ? inode : null;
      } catch {
        return null;
      }
    };
    const names = A.IN_CREATE | A.IN_DELETE | A.IN_MOVED_FROM | A.IN_MOVED_TO | A.IN_DELETE_SELF | A.IN_MOVE_SELF;
    const own = new InotifyGroup();
    const above = new InotifyGroup();
    const here = at(path);
    let first = true;
    for (let p = path; ; p = p.slice(0, p.lastIndexOf('/')) || '/') {
      const inode = p === path ? here : at(p);
      if (inode) (first ? own : above).addWatch(inode, p === path ? names | A.IN_CLOSE_WRITE | A.IN_MODIFY | A.IN_ATTRIB : names);
      first &&= !inode;
      if (p === '/') break;
    }
    let stopped = false;
    const hear = (group: InotifyGroup, tell: () => void): void =>
      void group.readWait.add({
        wake: () => {
          if (stopped) return;
          if (group.pending) group.read(group.pendingBytes);
          tell();
        },
      });
    hear(own, changed);
    hear(above, () => at(path) !== here && changed());
    return () => {
      stopped = true;
      own.close();
      above.close();
    };
  }

  /**
   * What the embedder mounted of external storage (and volumes): each at its mount point, by the point's last name; each
   * once, where it was first mounted (a bind mount a program of the box makes of one, or of a directory in one, is
   * none: docs/desktop.md 此电脑与属性). Not the drops' mounts (the display's own, DROP_DIR), nor what is mounted on / or on
   * ~/Desktop itself (the desktop).
   * Named as the embedder's `given` says (placeNames()).
   */
  places(given?: unknown): FilePlace[] {
    const out: FilePlace[] = [];
    const seen = new Set<unknown>();
    for (const m of this.k.vfs.listMounts()) {
      if (m.path === '/' || m.path === `${HOME}/Desktop` || m.path.startsWith(`${DROP_DIR}/`) || !(m.sb instanceof ExtFs || m.fstype === 'volume') || m.root !== m.sb.root || seen.has(m.sb) || out.some((p) => p.path === m.path)) continue;
      seen.add(m.sb);
      const sb = m.sb;
      out.push({ path: m.path, name: m.path.slice(m.path.lastIndexOf('/') + 1), kind: 'mount', readOnly: sb.readOnly, granted: !sb.readOnly && sb.grants !== null });
    }
    return placeNames(out, given);
  }

  async space(path: string): Promise<PlaceSpace> {
    const vfs = this.k.vfs;
    const m = vfs.mountOf(vfs.walk(this.k.hostCtx, vfs.root, path, true, null).path);
    const sb = m.sb;
    const storage = STORAGE[m.fstype] ?? (sb instanceof MemFs ? 'memory' : undefined);
    const of = { ...(storage && { storage }) };
    // External storage as its driver says (to the byte: a few files given read-only are less than a block).
    if (sb instanceof ExtFs) {
      const { total, free } = await sb.room();
      return total > 0 ? { ...of, total, free, used: total - free } : of;
    }
    // In memory: what its files hold; a total only where a limit is set (not the nominal size statfs() names otherwise).
    if (!(sb instanceof MemFs)) return of;
    const s = sb.statfs();
    return { ...of, used: sb.usedBytes, ...(sb.sized() && { total: s.blocks * s.bsize, free: s.bavail * s.bsize }) };
  }

  watchMounts(changed: () => void): () => void {
    return onMounts(this.k, changed);
  }
}

/** What a mount's file system is stored on, by its type (BoxFiles.space()); a memory file system of another type: in memory. */
const STORAGE: Record<string, PlaceSpace['storage']> = { volume: 'volume', opfs: 'opfs', localdir: 'local', hostfs: 'local', blobfs: 'files' };

export class KernelDisplayHost implements DisplayHost {
  private readonly k: Kernel;
  private readonly storage: DropStorage;
  private readonly handles = new Map<FileHandle, File>();
  private next = 1;
  readonly boxFiles: BoxFiles;
  /** Who hears of the loading of the programs a process spawn() started executes, by its pid: while its launch waits (no longer: none). */
  private readonly loads = new Map<number, (on: boolean, unfetched?: boolean) => void>();

  constructor(k: Kernel, storage: DropStorage) {
    this.k = k;
    this.storage = storage;
    this.boxFiles = new KernelFiles(k);
  }

  async loadBus(): Promise<typeof import('../display/portal.ts')> {
    if (!this.k.platform.loadBus) throw new Error('this host has no session bus');
    return this.k.platform.loadBus();
  }

  async loadPng(): Promise<typeof import('../display/png.ts')> {
    if (!this.k.platform.loadPng) throw new Error('this host has no PNG encoder');
    return this.k.platform.loadPng();
  }

  async loadApps(): Promise<typeof import('../display/apps.ts')> {
    if (!this.k.platform.loadApps) throw new Error('this host has no applications registry');
    return this.k.platform.loadApps();
  }

  async spawn(
    path: string,
    argv: string[],
    env: Record<string, string>,
    cwd: string,
    loading?: (on: boolean, unfetched?: boolean) => void,
  ): Promise<{ pid: number; exited: Promise<{ status: number; stderr: string }>; off(): void }> {
    let stderr = '';
    const decoder = new TextDecoder();
    // The end of what it says on stderr: why it quit, if it does.
    const proc = await this.k.spawn({ path, argv, env, cwd, stderr: (d) => (stderr = (stderr + decoder.decode(d, { stream: true })).slice(-1024)) });
    if (loading) {
      // What it loads in its place (an exec keeps the pid), until off() or it is gone.
      this.loads.set(proc.pid, loading);
      this.k.onLoad ??= (p, on, unfetched) => this.loads.get(p.pid)?.(on, unfetched);
    }
    // (Its pid maybe another's by then.)
    const off = (): void => void (this.loads.get(proc.pid) === loading && this.loads.delete(proc.pid));
    return { pid: proc.pid, exited: this.k.waitExit(proc).then((status) => (off(), { status, stderr })), off };
  }

  process(pid: number): { group: object | null; terminal: boolean; parent: number; name: string } | null {
    const p = this.k.procs.get(pid);
    return p ? { group: p.group, terminal: p.ctty !== null, parent: p.parent?.pid ?? 0, name: p.exe.slice(p.exe.lastIndexOf('/') + 1) } : null;
  }

  async mountFiles(path: string, files: { path: string; blob: Blob | null }[]): Promise<void> {
    if (needsGrant(this.k, path)) throw new KError(E.ROFS, `${path} needs a grant to change`);
    await this.storage.mount(path, files);
  }

  async unmountFiles(path: string): Promise<boolean> {
    try {
      await this.storage.unmount(path);
    } catch (err) {
      // In use: it stays. Anything else (unmounted by the embedder already): gone.
      if ((err as KError).errno === E.BUSY) return false;
    }
    try {
      // With the page's cred: a box's program may have made `path` lead into a mount whose changes need a grant.
      this.k.vfs.rmdir(this.k.hostCtx, pageCred(), this.k.vfs.root, path, null);
    } catch {
      // Something was put there meanwhile: it stays.
    }
    return true;
  }

  private handle(file: File): FileHandle {
    const h = this.next++;
    this.handles.set(h, file);
    return h;
  }

  private file(h: FileHandle): File {
    const f = this.handles.get(h);
    if (!f) throw new KError(E.BADF, `no file ${h}`);
    return f;
  }

  listen(path: string): Listener {
    const listener = new HostUnixListener(this.k, path);
    return { accept: () => this.accept(listener) };
  }

  private async accept(listener: HostUnixListener): Promise<ClientConnection> {
    const conn = await listener.accept();
    return {
      pid: conn.pid,
      uid: conn.uid,
      receive: async () => {
        const { data, files } = await conn.receive();
        return { data, files: files.map((f) => this.handle(f)) };
      },
      send: (data, files) => conn.send(data, files.map((h) => this.file(h))),
      close: () => conn.close(),
      idle: (ms) => conn.idle(ms),
    };
  }

  read(h: FileHandle, offset: number, length: number): Uint8Array | null {
    const found = this.find(h, offset, length);
    return found && found.bytes;
  }

  lend(h: FileHandle, offset: number, length: number): { bytes: Uint8Array; done(): void } | null {
    const found = this.find(h, offset, length);
    if (!found) return null;
    // A view of a file's contents may be of a larger buffer, which a message would copy whole.
    return found.mm ? { bytes: found.bytes, done: found.mm.hold() } : { bytes: found.bytes.slice(), done: () => {} };
  }

  /** The bytes as the client sees them: in the memory of a process that maps them writable and shared (`mm`), or the file's. */
  private find(h: FileHandle, offset: number, length: number): { bytes: Uint8Array; mm?: Mm } | null {
    const inode = this.file(h).inode;
    if (!inode || offset < 0 || length < 0) return null;
    for (const m of Mm.sharedOf(inode)) {
      if (m.writable && offset >= m.offset && offset + length <= m.offset + m.len) return { bytes: new Uint8Array(m.memory.buffer, m.addr + offset - m.offset, length), mm: m.mm };
    }
    if (offset + length > inode.size) return null;
    try {
      return { bytes: inode.read(offset, length) };
    } catch {
      // Contents not in memory (a file of an image not loaded yet): none to show.
      return null;
    }
  }

  createFile(data: Uint8Array): FileHandle {
    const f = createMemfd(this.k, 'display', A.MFD_ALLOW_SEALING, this.k.hostCred).ref();
    if (data.byteLength > 0) f.pwrite(data, 0);
    addSeals(f, A.F_SEAL_SHRINK | A.F_SEAL_GROW | A.F_SEAL_WRITE | A.F_SEAL_SEAL);
    return this.handle(f);
  }

  pipe(): { read: FileHandle; write: FileHandle } {
    const p = new Pipe();
    return { read: this.handle(new PipeEnd(p, A.O_RDONLY, () => {}).ref()), write: this.handle(new PipeEnd(p, A.O_WRONLY, () => {}).ref()) };
  }

  // Both wait for the file to be ready (poll) rather than in read() or write(), which do not time out.
  async readSome(h: FileHandle, max: number, ms: number): Promise<Uint8Array | null> {
    const f = this.file(h);
    const end = performance.now() + ms;
    while (!(f.poll() & (A.POLLIN | A.POLLHUP | A.POLLERR))) {
      if ((await sleepOn(null, f.pollQueues(), end - performance.now())) && performance.now() >= end) return null;
    }
    return f.read(null, max);
  }

  async writeAll(h: FileHandle, data: Uint8Array, ms: number): Promise<boolean> {
    const f = this.file(h);
    // A client's file on a mount that needs grants (one that held a grant gave it to the display): see needsGrant().
    if (f.inode && f.inode.sb.grants !== null) return false;
    const end = performance.now() + ms;
    for (let at = 0; at < data.byteLength; ) {
      const ready = f.poll();
      if (ready & A.POLLERR) return false;
      if (ready & A.POLLOUT) {
        try {
          // A pipe that says POLLOUT takes PIPE_BUF bytes without waiting.
          at += await f.write(null, data.subarray(at, at + PIPE_BUF));
        } catch {
          return false;
        }
      } else if ((await sleepOn(null, f.pollQueues(), end - performance.now())) && performance.now() >= end) return false;
    }
    return true;
  }

  release(h: FileHandle): void {
    this.handles.get(h)?.unref();
    this.handles.delete(h);
  }
}

/** With GPU workers (a page's kernel): the display hands them their windows' canvases and asks them for pictures. */
class GpuDisplayHost extends KernelDisplayHost {
  private readonly sessions: Gpu;
  constructor(k: Kernel, storage: DropStorage, sessions: Gpu) {
    super(k, storage);
    this.sessions = sessions;
  }
  gpu(pid: number): GpuLink | null {
    return this.sessions.of(pid);
  }
}

const displays = new WeakMap<Kernel, Promise<Display>>();
/** The display of a kernel once it is there (for what the kernel tells it as it happens: limitTaken()). */
const enabled = new WeakMap<Kernel, Display>();
const hosts = new WeakMap<Kernel, KernelDisplayHost>();
const appDrops = new WeakMap<Kernel, { next: number; mounts: string[] }>();

const APP_DROP_DIR = '/run/user/0/drop';
const APP_DROP_MAX = 256;
const APP_DROP_KEEP = 16;

/** Reads the box display's clipboard text for an app window, or null when unset / display disabled. */
export async function readDisplayClipboard(k: Kernel): Promise<string | null> {
  const d = enabled.get(k);
  if (!d) throw new KError(E.NODEV, 'the display is not enabled');
  const v = await d.readClipboard();
  return typeof v === 'string' ? v : null;
}

/** Writes text to the box display's clipboard from an app window. */
export function writeDisplayClipboard(k: Kernel, text: string): void {
  const d = enabled.get(k);
  if (!d) throw new KError(E.NODEV, 'the display is not enabled');
  d.writeClipboard(text);
}

/**
 * Mounts files dropped onto an app window read-only under `/run/user/0/drop/app-<N>` (same Blob storage
 * and eviction policy as Wayland drops) and returns the mount directory and unique top-level box paths.
 */
export async function mountDisplayDrop(
  k: Kernel,
  raw: { path: string; blob: Blob | null }[],
): Promise<{ dir: string; paths: string[] }> {
  const host = hosts.get(k);
  if (!host) throw new KError(E.NODEV, 'the display is not enabled');
  if (!Array.isArray(raw) || raw.length === 0) throw new KError(E.INVAL, 'drop: no files');
  if (raw.length > APP_DROP_MAX) throw new KError(E.INVAL, `drop: more than ${APP_DROP_MAX} files and directories`);
  const seen = new Set<string>();
  const files: { path: string; blob: Blob | null }[] = [];
  const tops: string[] = [];
  const topSeen = new Set<string>();
  const enc = new TextEncoder();
  for (const item of raw) {
    const p = item?.path;
    const blob = item?.blob ?? null;
    if (typeof p !== 'string' || !p) throw new KError(E.INVAL, 'drop: invalid path');
    const parts = p.split('/');
    if (parts.some((n) => n === '' || n === '.' || n === '..' || n.includes('\0') || enc.encode(n).byteLength > 255)) {
      throw new KError(E.INVAL, `drop: invalid path ${JSON.stringify(p)}`);
    }
    if (blob !== null && !(blob instanceof Blob)) throw new KError(E.INVAL, `drop: ${p} is not a Blob`);
    if (seen.has(p)) throw new KError(E.INVAL, `drop: duplicate path ${p}`);
    seen.add(p);
    files.push({ path: p, blob });
    if (!topSeen.has(parts[0])) {
      topSeen.add(parts[0]);
      tops.push(parts[0]);
    }
  }
  let state = appDrops.get(k);
  if (!state) appDrops.set(k, (state = { next: 1, mounts: [] }));
  const dir = `${APP_DROP_DIR}/app-${state.next++}`;
  await host.mountFiles(dir, files);
  state.mounts.push(dir);
  for (const old of state.mounts.slice(0, -APP_DROP_KEEP)) {
    if (await host.unmountFiles(old).catch(() => false)) {
      const idx = state.mounts.indexOf(old);
      if (idx >= 0) state.mounts.splice(idx, 1);
    }
  }
  return { dir, paths: tops.map((n) => `${dir}/${n}`) };
}

/** What the desktop's task manager asks of the box (docs/desktop.md 任务管理器): box.usage(), box.processes(), box.kill(). */
export interface DisplayBox {
  usage(): unknown;
  ps(): unknown;
  kill(pid: number, signal: number): void;
  serial(op: string, ...args: unknown[]): Promise<unknown>;
}

/** One of kernel `k`'s limits took effect (box.onLimit's event): a desktop shown hears of one of the box's. */
export function limitTaken(k: Kernel, event: { kind: string; scope: string }): void {
  if (event.scope === 'box') enabled.get(k)?.limit(event.kind);
}

/** A failure of the display's (DisplayError, from its own bundle), with its errno, as the kernel's. */
function kernelError(err: unknown): unknown {
  const errno = (err as { errno?: unknown })?.errno;
  return typeof errno === 'number' && !(err instanceof KError) ? new KError(errno, (err as Error).message) : err;
}

/**
 * KernelService.display(): `op` is one of H5Box.display's calls, or watch, watchApps, watchOperator; `tell` sends the
 * windows, word that the applications changed, and who operates the seat, while the embedder watches them; `storage`
 * takes dropped files in.
 */
export async function displayCall(
  k: Kernel,
  op: string,
  args: unknown[],
  tell: (event: { type: 'windows'; windows: WindowInfo[] } | { type: 'apps' } | { type: 'operator'; operator: Operator } | ({ type: 'webAsk' } & WebAsk) | FileAskEvent) => void,
  storage: DropStorage,
  box?: DisplayBox,
): Promise<unknown> {
  try {
    let display = displays.get(k);
    if (op === 'enable') {
      const options = args[0] ?? {};
      if (display) {
        const d = await display;
        if (!d.matches(options as object)) throw new KError(E.BUSY, 'the display is enabled already, with other options');
        return d.info();
      }
      const load = k.platform.loadDisplay;
      if (!load) throw new KError(E.OPNOTSUPP, 'this host has no display');
      display = load().then((m) => {
        const host = k.gpu ? new GpuDisplayHost(k, storage, k.gpu) : new KernelDisplayHost(k, storage);
        const d = new m.Display(host, options as object, (message) => k.platform.log('warn', message));
        // Whether a Link's page opens in a web window, and where (the Portal's address), is the embedder's to say.
        d.asker = (ask) => tell({ type: 'webAsk', ...ask });
        d.start();
        enabled.set(k, d);
        hosts.set(k, host);
        return d;
      });
      displays.set(k, display);
      display.catch(() => displays.delete(k));
      return (await display).info();
    }
    if (!display) throw new KError(E.NODEV, 'the display is not enabled (box.display.enable())');
    const d = await display;
    switch (op) {
      case 'windows':
        return d.windowList();
      case 'info':
        return d.info();
      case 'screenshot':
        return await d.screenshot((args[0] ?? {}) as { window?: number });
      case 'capture':
        return await d.capture((args[0] ?? {}) as never);
      case 'input':
        await d.input(args[0] as never, args[1] as never);
        return undefined;
      case 'close':
        d.close(args[0] as number, args[1] as never);
        return undefined;
      case 'update':
        d.update(args[0] as number, args[1] as never, args[2] as never);
        return undefined;
      case 'watch':
        d.watch(args[0] ? (windows) => tell({ type: 'windows', windows }) : null);
        return d.windowList();
      case 'apps':
        return await d.apps(args[0] as never);
      case 'icon':
        return await d.icon(args[0] as string, args[1] as never);
      case 'launch':
        return await d.launch(args[0] as string, args[1] as never);
      case 'started':
        d.started(args[0] as number, args[1] as never);
        return undefined;
      case 'watchApps':
        d.watchApps(args[0] ? () => tell({ type: 'apps' }) : null);
        return undefined;
      case 'operator':
        return d.operator();
      case 'watchOperator':
        d.watchOperator(args[0] ? (operator) => tell({ type: 'operator', operator }) : null);
        return d.operator();
      case 'pauseAgent':
        d.pauseAgent(args[0] as never);
        return undefined;
      case 'resumeAgent':
        d.resumeAgent();
        return undefined;
      case 'setAgentActivity':
        d.setAgentActivity(args[0] as never);
        return undefined;
      case 'webAnswer':
        d.webAnswer(args[0] as number, args[1]);
        return undefined;
      case 'watchFileAsks':
        d.watchFileAsks(args[0] ? tell : null);
        return undefined;
      case 'fileAnswer':
        d.fileAnswer(args[0] as number, args[1]);
        return undefined;
      case 'files':
        // The desktop's own views (the file windows, the desktop): the display says whether a desktop is shown.
        d.shellFiles();
        return await new PageFiles(k).call(args[0], args.slice(1));
      case 'openFiles':
        return await d.openFiles(args[0]);
      case 'places':
        return d.places(args[0]);
      case 'openTasks':
        return d.openTasks(args[0]);
      case 'openBrowser':
        return d.openBrowser(args[0]);
      case 'openAppWeb':
        return d.openAppWeb(args[0]);
      case 'openNotepad':
        return await d.openNotepad(args[0], args[1]);
      case 'keyboard':
        // The page's word of where the keyboard is, ahead of its next call (page.ts ordered): once, by its seq.
        d.keyboardWord(args[0], args[1]);
        return undefined;
      case 'pick':
        return await d.pick(args[0]);
      case 'tasks':
        // The desktop's task manager: the box's processes and what they use, as box.processes() and box.usage() give them.
        d.shellTasks();
        if (!box) throw new KError(E.OPNOTSUPP, 'this kernel has no processes to list here');
        return { usage: box.usage(), processes: box.ps() };
      case 'kill': {
        // Ends a process, as box.kill() does: the page's own, by the kernel (pid 0); SIGTERM or SIGKILL only.
        d.shellTasks();
        const [pid, signal] = args;
        if (!Number.isSafeInteger(pid) || (pid as number) < 1 || (signal !== A.SIG.TERM && signal !== A.SIG.KILL)) throw new KError(E.INVAL, 'kill: a process id, and SIGTERM or SIGKILL');
        if (!box) throw new KError(E.OPNOTSUPP, 'this kernel has no processes to end here');
        // init takes no signal: told so, not a success that did nothing.
        if (pid === 1) throw new KError(E.PERM, 'kill: process 1 (init) takes no signal');
        box.kill(pid as number, signal);
        return undefined;
      }
      case 'watchFiles':
        d.watchFiles(args[0]);
        return undefined;
      case 'serial':
        // The desktop's "connect a serial device": its document's requestPort() granted a port (docs/serial.md).
        return await box?.serial('scan', args[0]);
      case 'readClipboard':
        return await d.readClipboard(args[0] as string | undefined);
      case 'writeClipboard':
        d.writeClipboard(args[0] as never, args[1] as never);
        return undefined;
      case 'attach':
        return d.attach(args[0] as ScreenInit);
      case 'detach':
        d.detach();
        return d.info();
      default:
        throw new KError(E.INVAL, `no display call ${op}`);
    }
  } catch (err) {
    throw kernelError(err);
  }
}
