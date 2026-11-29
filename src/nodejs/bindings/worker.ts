// worker_threads (node_worker.cc). A Worker is a thread of this program
// (thread_create, kernel/sys/spawn.ts) in a worker of its own, with the same
// descriptors, cwd and pid, which runs this runtime from the start. Through
// the kernel, the thread that makes it hands it what it starts with
// (ThreadStart): its end of the channel to the Worker object, the program's
// wake table, its environment and options. The kernel tells the maker when
// the thread has ended, however that happened.

import * as A from '../../shared/abi.ts';
import { K } from '../../shared/kcalls.ts';
import { THREAD_OUT_OF_MEMORY } from '../../shared/thread.ts';
import { validateWorkerOptions } from '../cli.ts';
import type { AnyObject, Binding, Runtime } from '../runtime.ts';
import { descriptorTransfer, type Messaging, type PortDescriptor } from './messaging.ts';

/** What a new thread starts with, from the thread that made it. */
export interface ThreadStart {
  threadId: number;
  name: string;
  isInternal: boolean;
  /** The program's wake table (bindings/messaging.ts), and the new thread's word in it. */
  wake: SharedArrayBuffer;
  /** Shared in-flight transferred fd ledger (bindings/messaging.ts). */
  fdLedger: SharedArrayBuffer;
  slot: number;
  /** Its end of the channel to the Worker object (getEnvMessagePort()). */
  port: PortDescriptor;
  /** Where the thread leaves its exit code and its loop's start for the Worker (CONTROL_*). */
  control: SharedArrayBuffer;
  env: string[];
  /** SharedArrayBuffer-backed environment when created with worker_threads.SHARE_ENV. */
  sharedEnv?: SharedArrayBuffer;
  /** Track fs.open/fs.close unmanaged fds and close leftovers on worker exit. */
  trackUnmanagedFds?: boolean;
  argv0: string;
  execArgv: string[];
  /** Resource limits as lib/ passes them (-1: not given). */
  limits: number[];
}

/** Int32 words of the control block, then the time the thread's loop started (Float64, ms since the epoch). */
export const CONTROL_EXITED = 0;
export const CONTROL_EXIT_CODE = 1;
const CONTROL_LOOP_START = 1;
const CONTROL_BYTES = 16;

/** worker.resourceLimits for limits not given: V8's defaults, as near as they go here. */
const DEFAULT_LIMITS = [48, 2048, 0, 4];
const LIMIT_NAMES = ['maxYoungGenerationSizeMb', 'maxOldGenerationSizeMb', 'codeRangeSizeMb', 'stackSizeMb'];

/** The thread's loop has started: what eventLoopUtilization() measures from. */
export function markLoopStart(rt: Runtime): void {
  if (rt.thread) new Float64Array(rt.thread.control)[CONTROL_LOOP_START] = rt.host.timeOrigin + rt.host.now();
}

/** Records how a worker thread exits, for its Worker. */
export function recordExit(rt: Runtime, code: number): void {
  if (!rt.thread) return;
  const control = new Int32Array(rt.thread.control);
  control[CONTROL_EXIT_CODE] = code;
  control[CONTROL_EXITED] = 1;
}

export function createWorkerBinding(rt: Runtime, messaging: () => Messaging): Binding {
  const thread = rt.thread;
  let envPort: AnyObject | null = null;

  class Worker {
    readonly messagePort!: AnyObject;
    readonly threadId: number = 0;
    readonly threadName: string;
    readonly invalidExecArgv?: string[];
    readonly invalidNodeOptions?: string[];
    onexit: ((code: number, customErr?: string, customErrReason?: string) => void) | null = null;
    private readonly child!: AnyObject;
    private readonly env: string[] | null;
    private readonly shareEnv: boolean;
    private readonly trackUnmanagedFds: boolean;
    private readonly execArgv: string[];
    private readonly limits: Float64Array;
    private readonly isInternal: boolean;
    private readonly control = new SharedArrayBuffer(CONTROL_BYTES);
    private tid = 0;
    private fd = -1;
    private slot = -1;
    private refed = true;
    private running = false;
    private alive = true;
    private asyncId = -1;

    constructor(
      _url: unknown,
      env: Record<string, string> | null | undefined,
      execArgv: unknown[] | undefined,
      resourceLimits: Float64Array,
      trackUnmanagedFds: boolean,
      isInternal: boolean,
      name: string,
    ) {
      this.threadName = String(name);
      this.shareEnv = env === undefined;
      this.trackUnmanagedFds = !!trackUnmanagedFds;
      this.env = env ? Object.entries(env).map(([k, v]) => `${k}=${v}`) : null;
      const explicitExecArgv = execArgv !== undefined ? execArgv.map(String) : undefined;
      const nodeOptions = env ? env.NODE_OPTIONS : (rt.process.env as Record<string, string>).NODE_OPTIONS;
      const checked = validateWorkerOptions(explicitExecArgv, nodeOptions);
      if (checked.invalidExecArgv) this.invalidExecArgv = checked.invalidExecArgv;
      if (checked.invalidNodeOptions) this.invalidNodeOptions = checked.invalidNodeOptions;
      this.execArgv = explicitExecArgv ?? [...(rt.process.execArgv as string[])];
      this.limits = Float64Array.from(resourceLimits);
      this.isInternal = !!isInternal;
      if (this.invalidExecArgv || this.invalidNodeOptions) {
        this.alive = false;
        return;
      }
      const ms = messaging();
      [this.messagePort, this.child] = ms.channel();
      this.threadId = ms.table.nextThreadId();
      this.asyncId = (rt.binding('async_wrap') as { emitInit(t: string, r: object): number }).emitInit('WORKER', this);
    }

    startThread(): void {
      const ms = messaging();
      const slot = ms.table.alloc();
      const heap: Record<string, number> = {};
      this.limits.forEach((v, i) => v > 0 && (heap[LIMIT_NAMES[i]] = v));
      const r = slot < 0 ? -11 /* EAGAIN */ : rt.sys.call(K.thread_create, Object.keys(heap).length ? heap : null);
      if (typeof r === 'number') {
        // As a thread that failed to start: the Worker reports it, then exits.
        if (slot >= 0) ms.table.free(slot);
        const reason = rt.uvException(r, 'thread_create').message;
        rt.loop.ref();
        rt.loop.defer(() => {
          rt.loop.unref();
          this.onexit?.(1, 'ERR_WORKER_INIT_FAILED', reason);
          this.finishHandle();
        });
        return;
      }
      const { tid, fd } = r as { tid: number; fd: number };
      ms.table.setTid(slot, tid);
      this.tid = tid;
      this.fd = fd;
      this.slot = slot;
      const port = ms.transfer(this.child, slot);
      const sharedEnv = this.shareEnv ? rt.shareEnv(ms.table.sab) : undefined;
      const env = this.env ?? Object.entries(rt.process.env as Record<string, string>).map(([k, v]) => `${k}=${v}`);
      const start: ThreadStart = {
        threadId: this.threadId,
        name: this.threadName,
        isInternal: this.isInternal,
        wake: ms.table.sab,
        fdLedger: ms.ledger.sab,
        slot,
        port,
        control: this.control,
        env,
        sharedEnv,
        trackUnmanagedFds: this.trackUnmanagedFds,
        argv0: (rt.process.argv as string[])[0] ?? rt.execPath,
        execArgv: this.execArgv,
        limits: [...this.limits],
      };
      rt.ctx.post(tid, start, descriptorTransfer(port));
      rt.loop.watch(fd, A.EPOLLIN, () => this.ended());
      this.running = true;
      if (this.refed) rt.loop.ref();
    }

    stopThread(): void {
      if (this.running) {
        rt.sys.call(K.thread_kill, this.tid);
        if (this.slot >= 0) {
          const ms = messaging();
          ms.table.markDead(this.slot);
          ms.reclaimSlot(this.slot);
        }
      }
    }

    private finishHandle(): void {
      this.alive = false;
      if (this.asyncId > 0) {
        const aw = rt.binding('async_wrap');
        if (aw.async_hook_fields[aw.constants.kDestroy] > 0) aw.queueDestroyAsyncId(this.asyncId);
        this.asyncId = -1;
      }
    }

    /** The kernel says the thread has ended: once what it posted through the host is here, the Worker exits. */
    private ended(): void {
      const data = rt.sys.call(K.read, this.fd, 8);
      const how = data instanceof Uint8Array && data.length === 8 ? data[0] : 0;
      rt.loop.watch(this.fd, 0, () => {});
      rt.sys.call(K.close, this.fd);
      const ms = messaging();
      ms.table.markDead(this.slot);
      ms.reclaimSlot(this.slot);
      ms.orphan(this.slot);
      const deadline = rt.loop.now + 1000;
      const exit = (): void => {
        if (!ms.settled() && rt.loop.now < deadline) return rt.loop.defer(exit);
        ms.table.free(this.slot);
        this.running = false;
        if (this.refed) rt.loop.unref();
        const control = new Int32Array(this.control);
        if (how === THREAD_OUT_OF_MEMORY) this.onexit?.(1, 'ERR_WORKER_OUT_OF_MEMORY', 'JS heap out of memory');
        else this.onexit?.(control[CONTROL_EXITED] ? control[CONTROL_EXIT_CODE] : 1);
        this.finishHandle();
      };
      // Not before the messages that came with it are delivered, and what they started has run.
      rt.loop.defer(exit);
    }

    ref(): void {
      if (!this.refed && this.running) rt.loop.ref();
      this.refed = true;
    }

    unref(): void {
      if (this.refed && this.running) rt.loop.unref();
      this.refed = false;
    }

    hasRef(): boolean | undefined {
      return this.alive ? this.refed : undefined;
    }

    getResourceLimits(): Float64Array {
      return this.limits.map((v, i) => (v > 0 ? v : DEFAULT_LIMITS[i]));
    }

    loopStartTime(): number {
      const start = new Float64Array(this.control)[CONTROL_LOOP_START];
      return start ? start - rt.host.timeOrigin : -1;
    }

    loopIdleTime(): number {
      return 0;
    }

    /** What V8 reports of the thread's heap: the host does not tell (a taker, as lib/ expects). */
    getHeapStatistics(): AnyObject | undefined {
      if (!this.running) return undefined;
      const taker: AnyObject = { ondone: null };
      const stats = Object.fromEntries(
        ['total_heap_size', 'total_heap_size_executable', 'total_physical_size', 'total_available_size', 'used_heap_size',
          'heap_size_limit', 'malloced_memory', 'peak_malloced_memory', 'does_zap_garbage', 'number_of_native_contexts',
          'number_of_detached_contexts', 'total_global_handles_size', 'used_global_handles_size', 'external_memory'].map((k) => [k, 0]),
      );
      rt.loop.defer(() => taker.ondone?.(stats));
      return taker;
    }

    cpuUsage(): AnyObject | undefined {
      if (!this.running) return undefined;
      const taker: AnyObject = { ondone: null };
      rt.loop.defer(() => taker.ondone?.(null, { user: 0, system: 0 }));
      return taker;
    }
  }

  return {
    isMainThread: !thread,
    isInternalThread: thread?.isInternal ?? false,
    ownsProcessState: !thread,
    threadId: thread?.threadId ?? 0,
    threadName: thread?.name ?? 'main',
    resourceLimits: Float64Array.from(thread ? thread.limits.map((v, i) => (v > 0 ? v : DEFAULT_LIMITS[i])) : [0, 0, 0, 0]),
    kMaxYoungGenerationSizeMb: 0,
    kMaxOldGenerationSizeMb: 1,
    kCodeRangeSizeMb: 2,
    kStackSizeMb: 3,
    kTotalResourceLimitCount: 4,
    getEnvMessagePort: () => {
      if (thread && !envPort) envPort = messaging().adopt(thread.port);
      return envPort ?? undefined;
    },
    Worker,
  };
}
