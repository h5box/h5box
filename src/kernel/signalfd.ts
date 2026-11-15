// signalfd(2) and sigtimedwait(2): taking pending signals synchronously
// instead of running handlers for them.
//
// A read of a signalfd dequeues pending signals in its mask (they are
// normally blocked) and returns one struct signalfd_siginfo per signal.
// Signals are queued as a bit per signal number, so the sender's pid and uid
// are not known: those fields read 0, and ssi_code is SI_USER.

import { POLLIN, SIGNALFD_SIGINFO_SIZE } from '../shared/abi.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import type { Process, Task } from './task.ts';
import { sleepOn, type WaitQueue } from './wait.ts';

const sigbit = (sig: number): bigint => 1n << BigInt(sig - 1);

/** Signals pending anywhere in the process: for the process, or for any of its threads. */
function pendingIn(proc: Process): bigint {
  let pending = proc.sigpending;
  for (const t of proc.threads.values()) pending |= t.sigpending;
  return pending;
}

/**
 * Removes the lowest-numbered signal in `mask` that is pending for `task`
 * (thread-directed first, then process-directed). Returns 0 if there is none.
 */
export function dequeueSignal(task: Task, mask: bigint): number {
  const proc = task.proc;
  for (const own of [true, false]) {
    const pending = (own ? task.sigpending : proc.sigpending) & mask;
    if (pending === 0n) continue;
    let sig = 1;
    while (!(pending & sigbit(sig))) sig++;
    if (own) task.sigpending &= ~sigbit(sig);
    else proc.sigpending &= ~sigbit(sig);
    return sig;
  }
  return 0;
}

/** Encodes struct signalfd_siginfo (128 bytes): ssi_signo, then ssi_code = SI_USER and zeros. */
function siginfoRecord(sig: number): Uint8Array {
  const out = new Uint8Array(SIGNALFD_SIGINFO_SIZE);
  new DataView(out.buffer).setUint32(0, sig, true);
  return out;
}

export class SignalFile extends File {
  mask: bigint;
  /** The process that created the file: whose signals poll() reports. */
  private readonly owner: Process;
  private readonly recalc: (task: Task) => void;

  constructor(owner: Process, mask: bigint, flags: number, recalc: (task: Task) => void) {
    super(flags);
    this.owner = owner;
    this.mask = mask;
    this.recalc = recalc;
  }

  async read(task: Task | null, len: number): Promise<Uint8Array> {
    if (len < SIGNALFD_SIGINFO_SIZE) throw new KError(E.INVAL);
    if (!task) throw new KError(E.AGAIN);
    const max = Math.floor(len / SIGNALFD_SIGINFO_SIZE);
    const sigs: number[] = [];
    for (;;) {
      while (sigs.length < max) {
        const sig = dequeueSignal(task, this.mask);
        if (!sig) break;
        sigs.push(sig);
      }
      if (sigs.length > 0) break;
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, task.proc.sigWait);
    }
    this.recalc(task);
    const out = new Uint8Array(sigs.length * SIGNALFD_SIGINFO_SIZE);
    sigs.forEach((sig, i) => out.set(siginfoRecord(sig), i * SIGNALFD_SIGINFO_SIZE));
    return out;
  }

  write(): number {
    throw new KError(E.INVAL);
  }

  poll(): number {
    return pendingIn(this.owner) & this.mask ? POLLIN : 0;
  }

  pollQueues(): WaitQueue[] {
    return [this.owner.sigWait];
  }

  protected anonMode(): number {
    return 0o600;
  }

  protected anonName(): string {
    return 'signalfd';
  }
}

/**
 * sigtimedwait(): waits for one of the signals in `mask`. A negative timeout
 * waits forever. Returns the signal number; EAGAIN on timeout.
 */
export async function sigtimedwait(task: Task, mask: bigint, timeoutMs: number, recalc: (task: Task) => void): Promise<number> {
  const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
  for (;;) {
    const sig = dequeueSignal(task, mask);
    if (sig) {
      recalc(task);
      return sig;
    }
    const left = deadline - performance.now();
    if (left <= 0) throw new KError(E.AGAIN);
    try {
      await sleepOn(task, task.proc.sigWait, Number.isFinite(left) ? left : undefined);
    } catch (err) {
      // A waited-for signal that is not blocked interrupts the sleep: take it.
      const caught = dequeueSignal(task, mask);
      if (caught) {
        recalc(task);
        return caught;
      }
      throw err;
    }
  }
}
