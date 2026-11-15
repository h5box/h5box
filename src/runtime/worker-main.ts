// Entry logic of a process worker, independent of the host (browser / Node).
//
// The worker is driven by messages from the kernel: an image to start, to
// exec into, to resume as a forked child, or to run as a new thread. While a
// program runs, the worker never returns to its event loop: it blocks inside
// syscalls. Only execve() unwinds back here to pick up the next image.

import type { KernelToWorker, StartMessage, WorkerToKernel } from '../kernel/platform.ts';
import { ProcessRuntime } from './process.ts';

export interface WorkerPort {
  post(message: WorkerToKernel): void;
  onMessage(callback: (message: KernelToWorker) => void): void;
}

export function startProcessWorker(port: WorkerPort, cpuCount: number): void {
  const runtime = new ProcessRuntime((m) => port.post(m), cpuCount);
  let go: (() => void) | null = null;

  const fault = (err: unknown): void => {
    const e = err as Error;
    port.post({ type: 'trap', message: String(e?.message ?? err), stack: e?.stack });
  };

  const runImage = async (msg: StartMessage): Promise<void> => {
    try {
      runtime.load(msg);
      // exec: the previous image is gone for good, so the kernel may reuse
      // its memory. fork: our memory is initialised; wait for the kernel to
      // copy the parent's image over before touching anything.
      if (msg.type === 'exec' || msg.type === 'fork') port.post({ type: 'instantiated' });
      if (msg.type === 'fork') {
        await new Promise<void>((resolve) => (go = resolve));
        runtime.resumeAsForkChild(msg.forkState as Parameters<ProcessRuntime['resumeAsForkChild']>[0]);
      }
      const outcome = runtime.run();
      if (outcome === 'done') {
        // The entry point returned without calling exit.
        if (msg.type === 'thread') runtime.exitThread(0);
        else runtime.exit(0);
      }
      // 'exec': the next message carries the new image.
    } catch (err) {
      fault(err);
    }
  };

  port.onMessage((msg) => {
    if (msg.type === 'go') {
      const resume = go;
      go = null;
      if (resume) resume();
      return;
    }
    void runImage(msg);
  });
}
