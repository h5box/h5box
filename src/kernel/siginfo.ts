// Pending signal metadata (siginfo_t fields) and per-target signal queues.
//
// Standard signals (1..31) coalesce: at most one pending entry per signal number
// (keeping the first siginfo unless a synchronous CPU fault overrides it).
// Real-time signals (32..64) are queued FIFO up to MAX_QUEUED_SIGNALS per target.

import type { KValue } from '../shared/codec.ts';
import type { Task } from './task.ts';

// Linux si_code values (include/uapi/asm-generic/siginfo.h).
export const SI_USER = 0;
export const SI_KERNEL = 0x80;
export const SI_QUEUE = -1;
export const SI_TIMER = -2;
export const SI_MESGQ = -3;
export const SI_ASYNCIO = -4;
export const SI_SIGIO = -5;
export const SI_TKILL = -6;
export const SI_ASYNCNL = -60;

// SIGCHLD si_code values.
export const CLD_EXITED = 1;
export const CLD_KILLED = 2;
export const CLD_DUMPED = 3;
export const CLD_TRAPPED = 4;
export const CLD_STOPPED = 5;
export const CLD_CONTINUED = 6;

export const SIGRTMIN = 32;
/** Bound on queued real-time signal metadata per process or thread. */
export const MAX_QUEUED_SIGNALS = 1024;

export interface SigInfo {
  signo: number;
  errno?: number;
  code: number;
  pid?: number;
  uid?: number;
  status?: number;
  value?: bigint;
  addr?: bigint;
}

export interface SigHolder {
  sigpending: bigint;
  sigqueue: Map<number, SigInfo[]> | null;
}

/** SigInfo for a signal originating from `task` with `code` (default SI_USER). */
export function userSigInfo(task: Task, sig: number, code = SI_USER): SigInfo {
  return { signo: sig, code, pid: task.proc.pid, uid: task.proc.cred.uid };
}

/**
 * Queues `info` for `sig` on `holder` and sets its bit in `holder.sigpending`.
 * Returns false only when a real-time signal exceeds MAX_QUEUED_SIGNALS (unless
 * `fallback` is set and `sig` is not yet pending, in which case one entry is
 * retained so non-rt_sigqueueinfo sends such as kill/tgkill are not silently dropped).
 */
export function enqueueSig(holder: SigHolder, sig: number, info: SigInfo, fallback = false): boolean {
  const bit = 1n << BigInt(sig - 1);
  if (sig < SIGRTMIN) {
    if (holder.sigpending & bit) {
      if (info.addr !== undefined) {
        if (!holder.sigqueue) holder.sigqueue = new Map();
        holder.sigqueue.set(sig, [info]);
      }
      return true;
    }
    holder.sigpending |= bit;
    if (!holder.sigqueue) holder.sigqueue = new Map();
    holder.sigqueue.set(sig, [info]);
    return true;
  }
  if (!holder.sigqueue) holder.sigqueue = new Map();
  let total = 0;
  for (const list of holder.sigqueue.values()) total += list.length;
  if (total >= MAX_QUEUED_SIGNALS) {
    if (fallback && !(holder.sigpending & bit)) {
      holder.sigqueue.set(sig, [info]);
      holder.sigpending |= bit;
      return true;
    }
    return false;
  }
  let list = holder.sigqueue.get(sig);
  if (!list) {
    list = [];
    holder.sigqueue.set(sig, list);
  }
  list.push(info);
  holder.sigpending |= bit;
  return true;
}

/** Pops the next pending SigInfo for `sig`, clearing the pending bit once empty. */
export function dequeueSig(holder: SigHolder, sig: number): SigInfo {
  const bit = 1n << BigInt(sig - 1);
  const list = holder.sigqueue?.get(sig);
  if (list && list.length > 0) {
    const info = list.shift()!;
    if (list.length === 0) {
      holder.sigqueue!.delete(sig);
      holder.sigpending &= ~bit;
    }
    return info;
  }
  holder.sigpending &= ~bit;
  return { signo: sig, code: SI_KERNEL, pid: 0, uid: 0 };
}

/** Discards all pending signals in `mask` along with their queued siginfo. */
export function clearSigMask(holder: SigHolder, mask: bigint): void {
  const cleared = holder.sigpending & mask;
  if (cleared === 0n) return;
  holder.sigpending &= ~mask;
  if (!holder.sigqueue) return;
  for (let sig = 1, m = cleared; m !== 0n; sig++, m >>= 1n) {
    if (m & 1n) holder.sigqueue.delete(sig);
  }
}

/** Packs `info` into plain KValue fields for kernel call replies (sig_take, sigtimedwait). */
export function encodeSigInfo(info: SigInfo, into: Record<string, KValue> = {}): Record<string, KValue> {
  into.signo = info.signo;
  into.code = info.code;
  into.pid = info.pid ?? 0;
  into.uid = info.uid ?? 0;
  if (info.errno) into.errno = info.errno;
  if (info.status !== undefined) into.status = info.status;
  if (info.value !== undefined) into.value = info.value;
  if (info.addr !== undefined) into.addr = info.addr;
  return into;
}
