// System calls for processes that can neither fork nor block their worker:
// JavaScript programs (src/nodejs), which run without a linear memory.
//
// spawn(req): posix_spawn. Starts a program as a child of the caller
//   (Kernel.spawnChild) and returns its pid. With `posix` (the WALI runtime's
//   SYS_h5box_spawn, which wali-musl's posix_spawn() calls; Kernel.posixSpawn),
//   what POSIX says the child inherits and does before the program starts
//   (posixSpawnSetup): WebAssembly programs start children without fork, and
//   so without Asyncify.
//
// wait_events(epfd, max, timeoutMs): epoll_wait that the caller can cancel
//   while it is in progress. A JavaScript process waits for events
//   asynchronously (Atomics.waitAsync), so that its worker keeps running what
//   the host resolves meanwhile (dynamic import(), WebAssembly.compile()).
//   Code that runs then and needs a synchronous call stores 1 in CH_CANCEL of
//   its channel header and notifies it: the wait returns at once with the
//   events ready by then, possibly none. Signals interrupt it with EINTR, as
//   they do epoll_wait. The caller clears CH_CANCEL before each call.
//
// thread_create(limits): starts a thread of the calling JavaScript program
//   (worker_threads) in a worker of its own, and returns { tid, fd }. The
//   descriptor (close-on-exec, non-blocking, an eventfd) becomes readable
//   when the thread has ended, and reads how (shared/thread.ts). With heap limits
//   (WorkerLimits, or null), the worker is a new one made with them where the
//   host can; a thread that reaches them ends alone, as THREAD_OUT_OF_MEMORY.
//
// thread_kill(tid): ends such a thread of the caller's program at once,
//   wherever it is (worker_threads' terminate()).
//
// Threads hand each other what kernel calls cannot carry (MessagePorts,
// SharedArrayBuffers) as RelayMessages to the kernel, which passes them on
// to the thread named, in the same program.

import * as A from '../../shared/abi.ts';
import { CH_CANCEL } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError, step } from '../../shared/errno.ts';
import { FDOP_CHDIR, FDOP_CLOSE, FDOP_DUP2, FDOP_FCHDIR, FDOP_OPEN, K, SPAWN_MAX_ACTIONS } from '../../shared/kcalls.ts';
import { THREAD_CRASHED, THREAD_ENDED, THREAD_OUT_OF_MEMORY } from '../../shared/thread.ts';
import { EpollFile } from '../epoll.ts';
import { EventFile, u64Bytes } from '../eventfd.ts';
import type { Kernel } from '../kernel.ts';
import {
  WORKER_OUT_OF_MEMORY,
  waitAsync,
  type LimitingPlatform,
  type RelayMessage,
  type TransferringWorker,
  type WorkerLike,
  type WorkerLimits,
} from '../platform.ts';
import type { File } from '../fs/file.ts';
import type { ResourceGroup } from '../limits.ts';
import type { LoadedExecutable } from '../loader.ts';
import { Process, Task, type Cred, type FdTable, type FsContext } from '../task.ts';
import type { Tty } from '../tty.ts';
import { sleepOn, type Waiter } from '../wait.ts';
import { chdir, fchdir } from './fs.ts';
import { setIds } from './process.ts';

const LIMIT_KEYS = ['maxOldGenerationSizeMb', 'maxYoungGenerationSizeMb', 'codeRangeSizeMb', 'stackSizeMb'] as const;

function checkLimits(limits: unknown): WorkerLimits | null {
  if (limits === null) return null;
  if (typeof limits !== 'object') throw new KError(E.INVAL);
  const out: WorkerLimits = {};
  for (const key of LIMIT_KEYS) {
    const v = (limits as Record<string, unknown>)[key];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !(v > 0)) throw new KError(E.INVAL);
    out[key] = v;
  }
  return out;
}

function isRelay(data: unknown): data is RelayMessage {
  return typeof data === 'object' && data !== null && (data as RelayMessage).type === 'relay';
}

/**
 * Every process worker, as the kernel sees it: relays messages between the
 * threads of a program, ends a thread made by thread_create alone when it
 * fails, and turns a worker that ran out of memory into a process killed
 * with SIGKILL, as Linux's OOM killer does.
 */
class ProcessWorker implements TransferringWorker {
  onmessage: ((data: unknown) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  /** The thread in this worker, known once it has created a thread or is one. */
  task: Task | null = null;
  /** For a thread made by thread_create: tells its creator how it ended. */
  ended: ((how: number) => void) | null = null;
  private readonly k: Kernel;
  private readonly inner: WorkerLike;

  constructor(k: Kernel, inner: WorkerLike) {
    this.k = k;
    this.inner = inner;
    inner.onmessage = (data) => {
      if (isRelay(data)) this.relay(data);
      else if (this.ended && (data as { type?: string }).type === 'trap') this.fail(THREAD_CRASHED, (data as { message: string }).message);
      else this.onmessage?.(data);
    };
    inner.onerror = (error) => {
      const message = String((error as Error)?.message ?? error);
      const oom = (error as { code?: string })?.code === WORKER_OUT_OF_MEMORY;
      if (this.ended) this.fail(oom ? THREAD_OUT_OF_MEMORY : THREAD_CRASHED, message);
      else if (oom) this.outOfMemory(message);
      else this.onerror?.(error);
    };
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    (this.inner as TransferringWorker).postMessage(message, transfer);
  }

  terminate(): void {
    this.end(THREAD_ENDED);
    this.inner.terminate();
  }

  private end(how: number): void {
    const ended = this.ended;
    this.ended = null;
    ended?.(how);
  }

  /**
   * Passes a message on to the thread it is for, if that one is still there. The sender may have ended by now: it
   * posted the message while it ran, and its end (a kernel call) can come in before the message does (a message
   * of its worker's); what it posted before it ended still arrives, as in Node.js.
   */
  private relay(msg: RelayMessage): void {
    const from = this.task;
    const to = this.k.tasks.get(msg.tid);
    if (!from || !to || to.proc !== from.proc || !to.worker) return;
    (to.worker as TransferringWorker).postMessage({ type: 'relay', tid: from.tid, data: msg.data, transfer: msg.transfer }, msg.transfer);
  }

  /** A thread made by thread_create failed: it ends alone, as a worker thread does in Node.js. */
  private fail(how: number, message: string): void {
    const task = this.task;
    if (!task || task.exited) return;
    this.k.platform.log('warn', `${task.proc.comm}[${task.proc.pid}] thread ${task.tid}: ${message}`);
    this.end(how);
    this.k.exitThread(task, 1);
  }

  private outOfMemory(message: string): void {
    let task = this.task;
    for (const t of this.k.tasks.values()) if (!task && t.worker === this) task = t;
    if (!task) return this.onerror?.(new Error(message));
    const proc = task.proc;
    const text = `${proc.comm || 'process'}[${proc.pid}]: killed: out of memory (${message})\n`;
    proc.ctty?.write(null, new TextEncoder().encode(text));
    this.k.platform.log('warn', text.trim());
    // Under Node the heap limit follows the box's memory limit (node/index.ts createKernel): that one took effect.
    if (this.k.limits.memoryBytes !== Infinity) this.k.limits.refuse('memory', null, proc, 0);
    this.k.exitProcess(proc, A.wstatusSignaled(A.SIG.KILL));
  }
}

export interface SpawnRequest {
  path: string;
  argv: string[];
  env: string[];
  /** Working directory, relative to the caller's; null: the caller's. */
  cwd: string | null;
  /** The child's descriptors: entry i is the caller's descriptor that becomes the child's i, or -1. */
  fds: number[];
  /** -1: the caller's process group; 0: a new group led by the child; > 0: that group. */
  pgid: number;
  /** Start a new session (a daemon, `detached` in Node.js). */
  setsid: boolean;
  /** Credentials for the child (the caller must be root), or -1. */
  uid: number;
  gid: number;
  // --- posix_spawn (begin) ---
  /**
   * posix_spawn of a WebAssembly program: the child gets a copy of the caller's descriptors, its directory, mask
   * and ignored signals, as after fork and exec (`fds` and `cwd` are then [] and null, `uid` and `gid` -1).
   */
  posix?: PosixSpawn;
  // --- posix_spawn (end) ---
}

// --- posix_spawn (begin) ---
/** One file action: musl's FDOP_* (src/process/fdop.h), the descriptor, srcfd (dup2) or the flags (open), the mode, the path. */
export type SpawnAction = [cmd: number, fd: number, arg: number, mode: number, path: string];

export interface PosixSpawn {
  /** The file actions, in the order they were added. */
  actions: SpawnAction[];
  /** POSIX_SPAWN_SETSIGMASK's mask; null: the calling thread's. */
  sigmask: bigint | null;
  /** POSIX_SPAWN_SETSIGDEF's signals, which the child takes at their default action even where the caller ignores them. */
  sigdef: bigint;
  /** POSIX_SPAWN_RESETIDS: the child's effective ids are the caller's real ones. */
  resetids: boolean;
  /** posix_spawnp: the caller's PATH, in which a name without a slash is looked up; null: posix_spawn. */
  search: string | null;
}

const NAME_MAX = 255;

function checkPosix(p: PosixSpawn): void {
  const action = (a: unknown): boolean =>
    Array.isArray(a) && a.length === 5 && a[0] >= FDOP_CLOSE && a[0] <= FDOP_FCHDIR && a.slice(0, 4).every(Number.isInteger) && typeof a[4] === 'string';
  if (
    typeof p !== 'object' ||
    p === null ||
    !Array.isArray(p.actions) ||
    !(p.sigmask === null || typeof p.sigmask === 'bigint') ||
    typeof p.sigdef !== 'bigint' ||
    typeof p.resetids !== 'boolean' ||
    !(p.search === null || typeof p.search === 'string')
  ) {
    throw new KError(E.INVAL);
  }
  if (p.actions.length > SPAWN_MAX_ACTIONS) throw new KError(E.NOMEM);
  if (!p.actions.every(action)) throw new KError(E.INVAL);
}

/**
 * The thread that does posix_spawn's file actions and looks its program up: the child's, before it runs. Its process
 * stands in for the child: the caller's pid (the child is a copy of the caller until its exec: /proc/self/exe), the
 * child's descriptors, directory, ids and terminal, and the group it joins, by which it may change a mount or not
 * (SuperBlock.ungranted: the caller's own group and its command's together may hold more). It leads a session with
 * POSIX_SPAWN_SETSID only, and so takes the first terminal it opens then (Kernel.maybeAcquireCtty) for the child's
 * session. It sleeps as the caller does: the caller's signals end its sleep (an open of a FIFO), its death above
 * all, which may come while it awaits something else (storage): a sleep begun after it ends at once.
 */
function actingChild(task: Task, fds: FdTable, fs: FsContext, cred: Cred, group: ResourceGroup | null, setsid: boolean): Task {
  const proc = new Process(task.proc.pid, fs, cred);
  proc.fds = fds;
  proc.group = group;
  // /dev/tty is the child's terminal: none after setsid, which musl's child does first. A terminal taken then is no
  // group's until the child is made (Kernel.spawnChild): what it would signal (^C, a resize) reaches no one.
  if (setsid) {
    proc.ctty = null;
    proc.pgid = 0;
  } else {
    proc.ctty = task.proc.ctty;
    proc.sid = 0;
  }
  const t = new Task(task.tid, proc);
  Object.defineProperty(t, 'waiter', {
    get: () => task.waiter,
    set: (w: Waiter | null) => void (task.waiter = w),
  });
  t.interruptCheck = () => task.exited || task.hasInterruptingSignal();
  return t;
}

/** An opened file at the lowest free descriptor, then moved to `fd` as dup2 moves it (musl). */
function placeOpened(fds: FdTable, file: File, flags: number, fd: number): void {
  let at: number;
  try {
    at = fds.alloc(file, (flags & A.O_CLOEXEC) !== 0);
  } catch (err) {
    // Balance the reference so the file goes.
    file.ref();
    file.unref();
    throw err;
  }
  if (at === fd) return;
  fds.install(fd, file);
  fds.close(at);
}

/** One file action, as musl's posix_spawn child did it, by `t` (actingChild). */
function fileAction(k: Kernel, t: Task, [cmd, fd, arg, mode, path]: SpawnAction): unknown {
  const proc = t.proc;
  const fds = proc.fds;
  switch (cmd) {
    case FDOP_CLOSE:
      // musl leaves close's error alone.
      if (fds.has(fd)) fds.close(fd);
      return;
    case FDOP_DUP2:
      // Onto itself: only FD_CLOEXEC goes (Linux and musl).
      if (arg === fd) fds.entry(fd).cloexec = false;
      else fds.install(fd, fds.get(arg));
      return;
    case FDOP_OPEN: {
      const file = k.vfs.openSoon(proc.fs, proc.cred, proc.fs.cwd, path, arg, mode, t);
      return file instanceof Promise ? file.then((f) => placeOpened(fds, f, arg, fd)) : placeOpened(fds, file, arg, fd);
    }
    case FDOP_CHDIR:
      return chdir(k.vfs, t, path);
    default:
      return fchdir(t, fd);
  }
}

/**
 * The program posix_spawn starts: `path`, or for posix_spawnp (`search`) the first of the directories that has it,
 * as musl's __execvpe looks: EACCES is kept and the search goes on, as after ENOENT and ENOTDIR (the last of which
 * is the error when no EACCES came); any other error ends it (ENOEXEC too: no /bin/sh). Each try runs again alone
 * when storage asks it to (Restart).
 */
async function findProgram(
  k: Kernel,
  t: Task,
  path: string,
  argv: string[],
  search: string | null,
  run: <T>(fn: () => T | Promise<T>) => Promise<T>,
): Promise<LoadedExecutable> {
  const { fs, cred } = t.proc;
  const load = (p: string): Promise<LoadedExecutable> => run(() => k.loader.load(fs, cred, fs.cwd, p, argv, t));
  if (search === null || path.includes('/')) return load(path);
  if (path === '') throw new KError(E.NOENT);
  if (path.length > NAME_MAX) throw new KError(E.NAMETOOLONG);
  let denied = false;
  let last: number = E.NOENT;
  for (const dir of search.split(':')) {
    try {
      return await load(dir ? `${dir}/${path}` : path);
    } catch (err) {
      const errno = err instanceof KError ? err.errno : 0;
      if (errno === E.ACCES) denied = true;
      else if (errno === E.NOENT || errno === E.NOTDIR) last = errno;
      else throw err;
    }
  }
  throw new KError(denied ? E.ACCES : last);
}

/** What posixSpawnSetup made for the child: its directory, descriptors and program, and the terminal it took (SETSID). */
export interface PosixChild {
  fs: FsContext;
  fds: FdTable;
  loaded: LoadedExecutable;
  tty: Tty | null;
}

/** Undoes posixSpawnSetup when the child is not started after all: its descriptors close, its terminal is no session's. */
export function abandonChild(c: Pick<PosixChild, 'fds' | 'tty'>): void {
  c.fds.closeAll();
  if (c.tty) c.tty.session = c.tty.fgPgid = 0;
}

/**
 * What posix_spawn does in the child before its program runs (musl's child()), with `cred` the child's: setsid and
 * setpgid (checked here, done when the child is made), POSIX_SPAWN_RESETIDS, then the file actions in the order
 * they were added on a copy of the caller's descriptors and in its directory, then the program, looked up once
 * the actions are done (posix_spawnp). Each action runs again alone when storage asks it to (Restart): those
 * before it are not done twice. A failure leaves nothing but what the actions made, as on Linux; so does the
 * caller's death (SIGKILL), after which nothing more is done, not even an action again.
 */
export async function posixSpawnSetup(
  k: Kernel,
  task: Task,
  req: SpawnRequest,
  fs: FsContext,
  cred: Cred,
): Promise<PosixChild> {
  const posix = req.posix!;
  const parent = task.proc;
  // A session leader may not change its group (setpgid: EPERM), and musl's child does setsid first.
  if (req.setsid && req.pgid >= 0) throw new KError(E.PERM);
  // POSIX_SPAWN_RESETIDS: setgid(getgid()) and setuid(getuid()), as musl's child does them.
  if (posix.resetids) {
    setIds(cred, 'setgid', cred.gid, -1, -1);
    setIds(cred, 'setuid', cred.uid, -1, -1);
  }
  const fds = parent.fds.clone();
  const t = actingChild(task, fds, fs, cred, parent.childGroup ?? parent.group, req.setsid);
  const tty = (): Tty | null => (req.setsid ? t.proc.ctty : null);
  const run = <T>(fn: () => T | Promise<T>): Promise<T> =>
    step(() => {
      if (task.exited) throw new KError(E.INTR);
      return fn();
    });
  try {
    for (const action of posix.actions) await run(() => fileAction(k, t, action));
    fds.closeOnExec();
    const loaded = await findProgram(k, t, req.path, req.argv, posix.search, run);
    return { fs: t.proc.fs, fds, loaded, tty: tty() };
  } catch (err) {
    abandonChild({ fds, tty: tty() });
    throw err;
  }
}
// --- posix_spawn (end) ---

/** Most events one wait_events call returns. */
const MAX_EVENTS = 1024;

function checkRequest(req: SpawnRequest): void {
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === 'string');
  const ints = (v: unknown): boolean => Array.isArray(v) && v.every((n) => Number.isInteger(n));
  if (
    typeof req !== 'object' ||
    req === null ||
    typeof req.path !== 'string' ||
    !strings(req.argv) ||
    !strings(req.env) ||
    !(req.cwd === null || typeof req.cwd === 'string') ||
    !ints(req.fds) ||
    req.fds.length > 1024 ||
    !Number.isInteger(req.pgid) ||
    typeof req.setsid !== 'boolean' ||
    !Number.isInteger(req.uid) ||
    !Number.isInteger(req.gid)
  ) {
    throw new KError(E.INVAL);
  }
  // --- posix_spawn (begin) ---
  if (req.posix !== undefined) {
    // posix_spawn's child has the caller's descriptors, directory and ids, changed only as its attributes say.
    if (req.fds.length > 0 || req.cwd !== null || req.uid !== -1 || req.gid !== -1) throw new KError(E.INVAL);
    checkPosix(req.posix);
  }
  // --- posix_spawn (end) ---
}

export function installSpawnSyscalls(k: Kernel): void {
  const h = k.handlers;
  const platform = k.platform as LimitingPlatform;
  const create = platform.createProcessWorker.bind(platform);
  platform.createProcessWorker = (limits?: WorkerLimits) => new ProcessWorker(k, create(limits));

  h[K.spawn] = (task, req: SpawnRequest) => {
    checkRequest(req);
    // --- posix_spawn (begin) ---
    if (req.posix) return k.posixSpawn(task, req, req.posix);
    // --- posix_spawn (end) ---
    return k.spawnChild(task, req);
  };

  h[K.thread_create] = (task, limits: unknown) => {
    const proc = task.proc;
    if (proc.image?.script === undefined) throw new KError(E.INVAL);
    const heap = checkLimits(limits);
    const file = new EventFile(0, A.EFD_NONBLOCK);
    let fd: number;
    try {
      fd = proc.fds.alloc(file, true);
    } catch (err) {
      file.ref();
      file.unref();
      throw err;
    }
    (task.worker as ProcessWorker).task = task;
    let t: Task;
    try {
      t = k.spawnScriptThread(task, heap ? () => platform.createProcessWorker(heap) : null);
    } catch (err) {
      proc.fds.close(fd);
      throw err;
    }
    const worker = t.worker as ProcessWorker;
    worker.task = t;
    worker.ended = (how) => void file.write(null, u64Bytes(BigInt(how)));
    return { tid: t.tid, fd };
  };

  h[K.thread_kill] = (task, tid: number) => {
    const target = k.tasks.get(tid);
    if (!target || target.proc !== task.proc) throw new KError(E.SRCH);
    if (target === task || !(target.worker as ProcessWorker | null)?.ended) throw new KError(E.INVAL);
    k.exitThread(target, 1);
    return 0;
  };

  h[K.wait_events] = async (task, epfd: number, max: number, timeoutMs: number) => {
    const ep = task.proc.fds.get(epfd);
    if (!(ep instanceof EpollFile) || !(max > 0)) throw new KError(E.INVAL);
    const limit = Math.min(max, MAX_EVENTS);
    const hdr = task.server!.channel.hdr;
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    let done = false;
    const cancel = waitAsync(k.platform, hdr, CH_CANCEL, 0);
    // Not waiting means the word was set already: cancelled before it started.
    let cancelled = !cancel.async || Atomics.load(hdr, CH_CANCEL) !== 0;
    if (cancel.async) {
      void cancel.value.then(() => {
        if (done || Atomics.load(hdr, CH_CANCEL) === 0) return;
        cancelled = true;
        task.waiter?.interrupt();
      });
    }
    try {
      for (;;) {
        const events = ep.collect(limit);
        const remaining = deadline - performance.now();
        if (events.length > 0 || cancelled || remaining <= 0) return events as unknown as KValue;
        try {
          await sleepOn(task, ep.pollQueues(), remaining === Infinity ? undefined : Math.min(remaining, 0x7fffffff));
        } catch (err) {
          if (!cancelled) throw err;
        }
      }
    } finally {
      done = true;
      // Releases our own wait above. A notify alone is lost on a waiting worker
      // (shared/wait-async.ts) that has not begun to wait yet: it would then
      // wait until this thread's next call ended, or for ever once the thread
      // is gone. A word that is no longer 0 ends that wait too; the caller
      // clears it before its next call.
      Atomics.store(hdr, CH_CANCEL, 1);
      Atomics.notify(hdr, CH_CANCEL);
    }
  };
}
