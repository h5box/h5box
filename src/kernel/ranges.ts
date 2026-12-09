// Sets of byte ranges of a linear memory, kept sorted by address and coalesced: what a process may have written
// (mm.ts), what is left to wipe of a pooled memory (mempool.ts). Each operation returns a new array.

export interface Range {
  addr: number;
  len: number;
}

/** `ranges` with [addr, addr+len) added. */
export function addRange(ranges: readonly Range[], addr: number, len: number): Range[] {
  if (len <= 0) return [...ranges];
  let start = addr;
  let end = addr + len;
  const next: Range[] = [];
  let i = 0;
  while (i < ranges.length && ranges[i].addr + ranges[i].len < start) next.push(ranges[i++]);
  for (; i < ranges.length && ranges[i].addr <= end; i++) {
    start = Math.min(start, ranges[i].addr);
    end = Math.max(end, ranges[i].addr + ranges[i].len);
  }
  next.push({ addr: start, len: end - start });
  while (i < ranges.length) next.push(ranges[i++]);
  return next;
}

/** `ranges` without [addr, addr+len). */
export function cutRange(ranges: readonly Range[], addr: number, len: number): Range[] {
  const end = addr + len;
  const next: Range[] = [];
  for (const r of ranges) {
    const rEnd = r.addr + r.len;
    if (rEnd <= addr || r.addr >= end) {
      next.push(r);
      continue;
    }
    if (r.addr < addr) next.push({ addr: r.addr, len: addr - r.addr });
    if (rEnd > end) next.push({ addr: end, len: rEnd - end });
  }
  return next;
}

/** The ranges of `a` that are not in `b`. */
export function subtract(a: readonly Range[], b: readonly Range[]): Range[] {
  let next = [...a];
  for (const r of b) next = cutRange(next, r.addr, r.len);
  return next;
}

/** The ranges of `a` within [addr, addr+len). */
export function within(a: readonly Range[], addr: number, len: number): Range[] {
  const end = addr + len;
  const next: Range[] = [];
  for (const r of a) {
    const from = Math.max(r.addr, addr);
    const to = Math.min(r.addr + r.len, end);
    if (to > from) next.push({ addr: from, len: to - from });
  }
  return next;
}

export function totalBytes(ranges: readonly Range[]): number {
  let n = 0;
  for (const r of ranges) n += r.len;
  return n;
}

/**
 * `ranges` with the gaps between them filled where they are at most `gap` bytes, and then the smallest gaps until
 * there are no more than `most`: one copy or fill over a short gap costs less than two, and the list stays short.
 */
export function bridge(ranges: readonly Range[], gap: number, most: number): Range[] {
  const next: Range[] = [];
  for (const r of ranges) {
    const last = next[next.length - 1];
    if (last && r.addr - (last.addr + last.len) <= gap) last.len = r.addr + r.len - last.addr;
    else next.push({ ...r });
  }
  while (next.length > most) {
    let at = 1;
    for (let i = 2; i < next.length; i++) {
      if (next[i].addr - (next[i - 1].addr + next[i - 1].len) < next[at].addr - (next[at - 1].addr + next[at - 1].len)) at = i;
    }
    next[at - 1].len = next[at].addr + next[at].len - next[at - 1].addr;
    next.splice(at, 1);
  }
  return next;
}
