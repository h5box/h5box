// System calls for processes that can neither fork nor block their worker:
// JavaScript programs (src/nodejs), which run without a linear memory.
//
// spawn(req): posix_spawn. Starts a program as a child of the caller
//   (Kernel.spawnChild) and returns its pid.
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
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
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
import type { Task } from '../task.ts';
import { sleepOn } from '../wait.ts';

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
  /** Set by thread_kill so ended() fires only after the host worker has actually terminated. */
  delayEnd = false;
  /** Resolves once the host worker has actually stopped terminating (if inner.terminate() returns a Promise). */
  terminated: Promise<void> | null = null;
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

  terminate(): Promise<void> | void {
    const p = this.inner.terminate();
    const done = p ? Promise.resolve(p).then(() => undefined, () => undefined) : null;
    this.terminated = done;
    if (this.delayEnd && done) {
      void done.then(() => this.end(THREAD_ENDED));
    } else {
      this.end(THREAD_ENDED);
    }
    return done ?? undefined;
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
}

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
}

export function installSpawnSyscalls(k: Kernel): void {
  const h = k.handlers;
  const platform = k.platform as LimitingPlatform;
  const create = platform.createProcessWorker.bind(platform);
  platform.createProcessWorker = (limits?: WorkerLimits) => new ProcessWorker(k, create(limits));

  h[K.spawn] = (task, req: SpawnRequest) => {
    checkRequest(req);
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

  h[K.thread_kill] = async (task, tid: number) => {
    const target = k.tasks.get(tid);
    if (!target || target.proc !== task.proc) throw new KError(E.SRCH);
    const worker = target.worker as ProcessWorker | null;
    if (target === task || !worker?.ended) throw new KError(E.INVAL);
    worker.delayEnd = true;
    k.dyingTids.add(tid);
    try {
      k.exitThread(target, 1);
      if (worker.terminated) await worker.terminated;
    } finally {
      k.dyingTids.delete(tid);
    }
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
