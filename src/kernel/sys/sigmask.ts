// Temporary signal masks for blocking waits (ppoll, pselect6, epoll_pwait).

import { E, KError } from '../../shared/errno.ts';
import type { Kernel } from '../kernel.ts';
import type { Task } from '../task.ts';

/**
 * Runs `body` with `mask` installed as the signal mask (null: leave the mask
 * alone). When the wait is interrupted, the handler runs with the temporary
 * mask and the original one is restored when it returns.
 */
export async function withSigmask<T>(k: Kernel, task: Task, mask: bigint | null, body: () => Promise<T>): Promise<T> {
  if (mask === null || mask === undefined) return body();
  let oldMask: bigint | null = task.sigmask;
  k.setSigmask(task, mask);
  try {
    return await body();
  } catch (err) {
    if (err instanceof KError && err.errno === E.INTR) {
      task.savedSigmask = oldMask;
      oldMask = null;
    }
    throw err;
  } finally {
    if (oldMask !== null) k.setSigmask(task, oldMask);
  }
}
