// What the box reports as its memory: sysinfo(2) and /proc/meminfo, and so
// BusyBox free, sysconf(_SC_PHYS_PAGES), Python's os.sysconf and Node's
// os.totalmem().
//
// A box has no fixed amount of memory: each process's memory grows on
// demand up to its own limit, and the browser decides when a tab has had
// enough. Programs still size their work by the total they are told, so the
// total is a boot option (KernelOptions.memory). The default, 2 GiB, is as
// much as one program can address with the toolchain's memory limit. A box
// booted with a memory limit (limits.ts) reports that, if it is less. Free
// memory is the total less what the running processes hold (Mm.usedBytes, as
// the limits count it; the memories of finished ones wait to be reused, and
// count as free).

import type { Kernel } from './kernel.ts';

/** The total memory a box reports unless it is booted with another. */
export const DEFAULT_MEMORY = 2 * 1024 * 1024 * 1024;

export interface MemInfo {
  /** Bytes. */
  total: number;
  free: number;
  /** Reclaimable page cache: unchanged image contents currently in memory (MemFs.cachedBytes). */
  cached: number;
  /** Memory available without swapping: total less what running processes hold (cached is reclaimable). */
  available: number;
}

export function memInfo(k: Kernel): MemInfo {
  const total = Math.min(k.memory, k.limits.memoryBytes);
  const available = Math.max(0, total - k.limits.boxMemory());
  const cached = k.rootfs.cachedBytes;
  return { total, free: Math.max(0, available - cached), cached, available };
}
