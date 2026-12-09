// signalfd(2) and sigtimedwait(2): taking pending signals synchronously
// instead of running handlers for them.
//
// A read of a signalfd dequeues pending signals in its mask (they are
// normally blocked) and returns one struct signalfd_siginfo per signal.

import { POLLIN, SIGNALFD_SIGINFO_SIZE } from '../shared/abi.ts';
import type { KValue } from '../shared/codec.ts';
import { E, KError } from '../shared/errno.ts';
import { File } from './fs/file.ts';
import { dequeueSig, encodeSigInfo, type SigInfo } from './siginfo.ts';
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
 * (thread-directed first, then process-directed). Returns null if there is none.
 */
export function dequeueSignal(task: Task, mask: bigint): SigInfo | null {
  const proc = task.proc;
  for (const own of [true, false]) {
    const pending = (own ? task.sigpending : proc.sigpending) & mask;
    if (pending === 0n) continue;
    let sig = 1;
    while (!(pending & sigbit(sig))) sig++;
    return own ? dequeueSig(task, sig) : dequeueSig(proc, sig);
  }
  return null;
}

/** Encodes struct signalfd_siginfo (128 bytes). */
function siginfoRecord(info: SigInfo): Uint8Array {
  const out = new Uint8Array(SIGNALFD_SIGINFO_SIZE);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, info.signo, true);
  dv.setInt32(4, info.errno ?? 0, true);
  dv.setInt32(8, info.code, true);
  dv.setUint32(12, info.pid ?? 0, true);
  dv.setUint32(16, info.uid ?? 0, true);
  if (info.status !== undefined) dv.setInt32(40, info.status, true);
  if (info.value !== undefined) {
    dv.setInt32(44, Number(BigInt.asIntN(32, info.value)), true);
    dv.setBigUint64(48, BigInt.asUintN(64, info.value), true);
  }
  if (info.addr !== undefined) dv.setBigUint64(72, BigInt.asUintN(64, info.addr), true);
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
    const sigs: SigInfo[] = [];
    for (;;) {
      while (sigs.length < max) {
        const info = dequeueSignal(task, this.mask);
        if (!info) break;
        sigs.push(info);
      }
      if (sigs.length > 0) break;
      if (this.nonblock) throw new KError(E.AGAIN);
      await sleepOn(task, task.proc.sigWait);
    }
    this.recalc(task);
    const out = new Uint8Array(sigs.length * SIGNALFD_SIGINFO_SIZE);
    sigs.forEach((info, i) => out.set(siginfoRecord(info), i * SIGNALFD_SIGINFO_SIZE));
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
 * waits forever. Returns encoded SigInfo; EAGAIN on timeout.
 */
export async function sigtimedwait(task: Task, mask: bigint, timeoutMs: number, recalc: (task: Task) => void): Promise<KValue> {
  const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
  for (;;) {
    const info = dequeueSignal(task, mask);
    if (info) {
      recalc(task);
      return encodeSigInfo(info);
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
        return encodeSigInfo(caught);
      }
      throw err;
    }
  }
}
