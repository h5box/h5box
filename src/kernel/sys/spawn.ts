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

import { CH_CANCEL } from '../../shared/channel.ts';
import type { KValue } from '../../shared/codec.ts';
import { E, KError } from '../../shared/errno.ts';
import { K } from '../../shared/kcalls.ts';
import { EpollFile } from '../epoll.ts';
import type { Kernel } from '../kernel.ts';
import { sleepOn } from '../wait.ts';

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

  h[K.spawn] = (task, req: SpawnRequest) => {
    checkRequest(req);
    return k.spawnChild(task, req);
  };

  h[K.wait_events] = async (task, epfd: number, max: number, timeoutMs: number) => {
    const ep = task.proc.fds.get(epfd);
    if (!(ep instanceof EpollFile) || !(max > 0)) throw new KError(E.INVAL);
    const limit = Math.min(max, MAX_EVENTS);
    const hdr = task.server!.channel.hdr;
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    let done = false;
    let cancelled = Atomics.load(hdr, CH_CANCEL) !== 0;
    const cancel = Atomics.waitAsync(hdr, CH_CANCEL, 0);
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
      // Releases our own waitAsync above (notify wakes it whatever the word holds).
      Atomics.notify(hdr, CH_CANCEL);
    }
  };
}
