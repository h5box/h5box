// Entry logic of a process worker, independent of the host (browser / Node).
//
// The worker is driven by messages from the kernel: an image to start, to
// exec into, to resume as a forked child, or to run as a new thread. While a
// program runs, the worker never returns to its event loop: it blocks inside
// syscalls. Only execve() unwinds back here to pick up the next image, and
// the end of a process whose worker the kernel reuses (ThreadReleased): the
// worker lets go of the process and says it is ready for another.

import type { KernelToWorker, RelayMessage, StartMessage, WorkerToKernel } from '../kernel/platform.ts';
import { ThreadReleased } from '../shared/channel.ts';
import { unwound } from '../shared/unwind.ts';
import type { WaitAsync } from '../shared/wait-async.ts';
import { ProcessRuntime } from './process.ts';
// --- nodejs (begin) ---
import { runScript, type ScriptCompiler, type ScriptContext } from './script.ts';
// --- nodejs (end) ---

export interface WorkerPort {
  post(message: WorkerToKernel | RelayMessage, transfer?: Transferable[]): void;
  onMessage(callback: (message: KernelToWorker | RelayMessage) => void): void;
  /** Makes Atomics.waitAsync for a JavaScript executable, given whether the host's own works: for hosts where it may not. */
  waitAsync?(native: boolean): WaitAsync;
  // --- nodejs (begin) ---
  /** Compiles a JavaScript executable's own code (ScriptContext.compile). */
  compiler: ScriptCompiler;
  // --- nodejs (end) ---
}

export function startProcessWorker(port: WorkerPort, cpuCount: number): void {
  // The runtime of the image running here: a new one for each process or thread, kept across exec.
  let runtime: ProcessRuntime | null = null;
  let go: (() => void) | null = null;
  // Memories this worker was given that its heap has not collected yet, by id: how many wrappers, and the size
  // when last used here (WorkerPool).
  const held = new Map<number, { wrappers: number; bytes: number }>();
  const memories = new FinalizationRegistry<number>((id) => {
    const h = held.get(id)!;
    if (--h.wrappers === 0) held.delete(id);
  });
  /** The memory the image running here uses: its size is noted when the image is done with it. */
  let current: { id: number; memory: WebAssembly.Memory } | null = null;
  const done = (): void => {
    const h = current && held.get(current.id);
    if (h) h.bytes = current!.memory.buffer.byteLength;
    current = null;
  };
  /** StartMessages with a memory received so far: the kernel counts those it sent. */
  let received = 0;
  const ready = (): void => port.post({ type: 'ready', held: [...held].map(([id, h]) => [id, h.bytes]), received });

  const fault = (thrown: unknown): void => {
    const e = unwound(thrown) as Error;
    port.post({ type: 'trap', message: String(e?.message ?? e), stack: e?.stack });
  };

  // --- nodejs (begin) ---
  // The thread's channel, kept for an exec into a JavaScript executable.
  let channel: SharedArrayBuffer | null = null;
  let doorbell: SharedArrayBuffer | null = null;
  let script: ScriptContext | null = null;
  const startScript = (msg: StartMessage, source: string): void => {
    try {
      // exec: the previous image's memory is free from now on.
      port.post({ type: msg.type === 'exec' ? 'instantiated' : 'started' });
      const { pid, tid, argv, env, bootTime } = msg;
      script = {
        channel: channel!,
        doorbell: doorbell!,
        pid,
        tid,
        argv,
        env,
        bootTime,
        cpuCount,
        log: (message) => port.post({ type: 'log', message }),
        post: (to, data, transfer) => port.post({ type: 'relay', tid: to, data, transfer }, transfer),
        onmessage: null,
        waitAsync: port.waitAsync?.(msg.nativeWaitAsync === true) ?? ((view, index, value) => Atomics.waitAsync(view, index, value)),
        data: '',
        compile: port.compiler.compile,
        started: port.compiler.started,
      };
      runScript(source, script);
    } catch (err) {
      fault(err);
    }
  };
  // --- nodejs (end) ---

  const runImage = async (msg: StartMessage): Promise<void> => {
    // Its memory is in this heap now, run or not.
    if (msg.memoryId !== undefined) {
      memories.register(msg.memory, msg.memoryId);
      const h = held.get(msg.memoryId);
      if (h) h.wrappers++;
      else held.set(msg.memoryId, { wrappers: 1, bytes: msg.memory.buffer.byteLength });
      received++;
    }
    // An exec sent before the process ended, to a worker the kernel has released since: nothing to run.
    if (msg.type === 'exec' && !runtime && !script) return;
    // --- nodejs (begin) ---
    if (msg.channel && msg.doorbell) {
      channel = msg.channel;
      doorbell = msg.doorbell;
    }
    if (msg.script !== undefined) return startScript(msg, msg.script);
    // --- nodejs (end) ---
    if (msg.memoryId !== undefined) {
      if (msg.type === 'exec') done();
      current = { id: msg.memoryId, memory: msg.memory };
    }
    if (msg.type !== 'exec' || !runtime) runtime = new ProcessRuntime((m) => port.post(m), cpuCount);
    const rt = runtime;
    try {
      rt.load(msg);
      // exec: the previous image is gone for good, so the kernel may reuse
      // its memory. fork: our memory is initialised; wait for the kernel to
      // copy the parent's image over before touching anything.
      port.post({ type: msg.type === 'exec' || msg.type === 'fork' ? 'instantiated' : 'started' });
      if (msg.type === 'fork') {
        await new Promise<void>((resolve) => (go = resolve));
        rt.resumeAsForkChild(msg.forkState as Parameters<ProcessRuntime['resumeAsForkChild']>[0]);
      }
      const outcome = rt.run();
      if (outcome === 'done') {
        // The entry point returned without calling exit.
        if (msg.type === 'thread') rt.exitThread(0);
        else rt.exit(0);
      }
      // 'exec': the next message carries the new image.
    } catch (err) {
      if (!(unwound(err) instanceof ThreadReleased)) return fault(err);
      // The process is gone and the kernel reuses this worker: let go of all of it.
      done();
      runtime = null;
      go = null;
      channel = doorbell = null;
      ready();
    }
  };

  port.onMessage((msg) => {
    if (msg.type === 'go') {
      const resume = go;
      go = null;
      if (resume) resume();
      return;
    }
    // --- nodejs (begin) ---
    if (msg.type === 'relay') {
      script?.onmessage?.(msg.tid, msg.data);
      return;
    }
    // --- nodejs (end) ---
    void runImage(msg);
  });
  ready();
}
