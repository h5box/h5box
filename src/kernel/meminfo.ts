// What the box reports as its memory: sysinfo(2) and /proc/meminfo, and so
// BusyBox free, sysconf(_SC_PHYS_PAGES), Python's os.sysconf and Node's
// os.totalmem().
//
// A box has no fixed amount of memory: each process's memory grows on
// demand up to its own limit, and the browser decides when a tab has had
// enough. Programs still size their work by the total they are told, so the
// total is a boot option (KernelOptions.memory). The default, 2 GiB, is as
// much as one program can address with the toolchain's memory limit. Free
// memory is the total less the memories of the running processes (those of
// finished ones wait to be reused, and count as free).

import type { Process } from './task.ts';

/** The total memory a box reports unless it is booted with another. */
export const DEFAULT_MEMORY = 2 * 1024 * 1024 * 1024;

export interface MemInfo {
  /** Bytes. */
  total: number;
  free: number;
}

export function memInfo(total: number, procs: Iterable<Process>): MemInfo {
  let used = 0;
  for (const p of procs) if (p.memory) used += p.memory.buffer.byteLength;
  return { total, free: Math.max(0, total - used) };
}
