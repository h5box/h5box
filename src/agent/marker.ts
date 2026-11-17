// The end-of-command marks a shell session prints: found in a byte stream
// that arrives in chunks of any size, and cut out of it.

import { concat } from '../api/output.ts';

/** Data of the stream, or a mark: command `id` ended with status `rc`. */
export type Piece = { data: Uint8Array } | { id: number; rc: number };

const MAX_TAIL = 24; // "<id>:<rc>>>" is shorter
const COLON = 0x3a;
const GT = 0x3e;

/** Splits a stream into data and marks `<prefix><id>:<rc>>>`. */
export class MarkerScanner {
  private readonly prefix: Uint8Array;
  private carry: Uint8Array = new Uint8Array(0);

  constructor(prefix: string) {
    this.prefix = new TextEncoder().encode(prefix);
  }

  /** The text of a mark, as the shell prints it. */
  static mark(prefix: string, id: number, rc: number): string {
    return `${prefix}${id}:${rc}>>`;
  }

  feed(chunk: Uint8Array): Piece[] {
    let buf = this.carry.byteLength ? concat([this.carry, chunk]) : chunk;
    const out: Piece[] = [];
    const data = (b: Uint8Array): void => {
      if (b.byteLength) out.push({ data: b });
    };
    for (;;) {
      const at = indexOf(buf, this.prefix);
      if (at < 0) break;
      const tail = parseTail(buf, at + this.prefix.byteLength);
      if (tail === 'incomplete') {
        data(buf.subarray(0, at));
        this.carry = buf.slice(at);
        return out;
      }
      if (tail === 'invalid') {
        data(buf.subarray(0, at + 1));
        buf = buf.subarray(at + 1);
        continue;
      }
      data(buf.subarray(0, at));
      out.push({ id: tail.id, rc: tail.rc });
      buf = buf.subarray(tail.end);
    }
    // A mark may begin at the end of this chunk: hold that part back.
    const keep = partialPrefix(buf, this.prefix);
    data(buf.subarray(0, buf.byteLength - keep));
    this.carry = buf.slice(buf.byteLength - keep);
    return out;
  }

  /** Whatever was held back, as data (at the end of the stream). */
  flush(): Uint8Array {
    const rest = this.carry;
    this.carry = new Uint8Array(0);
    return rest;
  }
}

function indexOf(buf: Uint8Array, pat: Uint8Array): number {
  const first = pat[0];
  for (let i = buf.indexOf(first); i >= 0 && i + pat.byteLength <= buf.byteLength; i = buf.indexOf(first, i + 1)) {
    let k = 1;
    while (k < pat.byteLength && buf[i + k] === pat[k]) k++;
    if (k === pat.byteLength) return i;
  }
  return -1;
}

/** Length of the longest end of `buf` that is a start of `pat`. */
function partialPrefix(buf: Uint8Array, pat: Uint8Array): number {
  for (let n = Math.min(pat.byteLength - 1, buf.byteLength); n > 0; n--) {
    let k = 0;
    while (k < n && buf[buf.byteLength - n + k] === pat[k]) k++;
    if (k === n) return n;
  }
  return 0;
}

/** Parses "<id>:<rc>>>" at `start`. */
function parseTail(buf: Uint8Array, start: number): { id: number; rc: number; end: number } | 'incomplete' | 'invalid' {
  const nums: number[] = [];
  let n = -1;
  for (let i = start; i < buf.byteLength; i++) {
    if (i - start > MAX_TAIL) return 'invalid';
    const c = buf[i];
    if (c >= 0x30 && c <= 0x39) n = (n < 0 ? 0 : n * 10) + (c - 0x30);
    else if (c === COLON && n >= 0 && nums.length === 0) {
      nums.push(n);
      n = -1;
    } else if (c === GT && n >= 0 && nums.length === 1) {
      if (i + 1 >= buf.byteLength) return 'incomplete';
      if (buf[i + 1] !== GT) return 'invalid';
      return { id: nums[0], rc: n, end: i + 2 };
    } else return 'invalid';
  }
  return buf.byteLength - start > MAX_TAIL ? 'invalid' : 'incomplete';
}
