// Captured output with a size limit: the start and the end of a stream are
// kept, what lies between them is counted and dropped.

const decoder = new TextDecoder();

/** Keeps at most `limit` bytes of a stream: its first half and its last half. */
export class OutputBuffer {
  readonly limit: number;
  /** Bytes pushed in all. */
  total = 0;
  private readonly headCap: number;
  private readonly tailCap: number;
  private head: Uint8Array[] = [];
  private headLen = 0;
  private tail: Uint8Array[] = [];
  private tailLen = 0;

  constructor(limit = Infinity) {
    this.limit = Math.max(0, limit);
    this.headCap = Math.ceil(this.limit / 2);
    this.tailCap = this.limit - this.headCap;
  }

  push(chunk: Uint8Array): void {
    this.total += chunk.byteLength;
    if (this.headLen < this.headCap) {
      const n = Math.min(chunk.byteLength, this.headCap - this.headLen);
      this.head.push(chunk.subarray(0, n));
      this.headLen += n;
      chunk = chunk.subarray(n);
    }
    if (chunk.byteLength === 0 || this.tailCap === 0) return;
    this.tail.push(chunk);
    this.tailLen += chunk.byteLength;
    while (this.tailLen - this.tail[0].byteLength >= this.tailCap) this.tailLen -= this.tail.shift()!.byteLength;
  }

  /** Bytes between the kept start and end that were dropped. */
  get omitted(): number {
    return Math.max(0, this.total - this.headLen - Math.min(this.tailLen, this.tailCap));
  }

  get truncated(): boolean {
    return this.omitted > 0;
  }

  /** The kept start and end. */
  parts(): { head: Uint8Array; tail: Uint8Array; omitted: number } {
    const tail = concat(this.tail);
    return { head: concat(this.head), tail: tail.subarray(Math.max(0, tail.byteLength - this.tailCap)), omitted: this.omitted };
  }

  /** Everything kept, as bytes (start and end joined when something was dropped). */
  bytes(): Uint8Array {
    const { head, tail } = this.parts();
    return concat([head, tail]);
  }

  /**
   * Everything kept, as UTF-8 text; when something was dropped, a line in
   * its place says how much (cut on character boundaries).
   */
  text(): string {
    let { head, tail, omitted } = this.parts();
    if (omitted === 0) return decoder.decode(concat([head, tail]));
    const h = utf8End(head);
    const t = utf8Start(tail);
    omitted += head.byteLength - h + t;
    const before = decoder.decode(head.subarray(0, h));
    const sep = before === '' || before.endsWith('\n') ? '' : '\n';
    return `${before}${sep}[... ${omitted} bytes omitted ...]\n${decoder.decode(tail.subarray(t))}`;
  }
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Length of `b` without a UTF-8 sequence cut off at its end. */
function utf8End(b: Uint8Array): number {
  for (let i = b.byteLength - 1, k = 0; i >= 0 && k < 4; i--, k++) {
    const c = b[i];
    if ((c & 0xc0) === 0x80) continue;
    const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    return need > b.byteLength - i ? i : b.byteLength;
  }
  return b.byteLength;
}

/** Offset of the first byte of `b` that starts a UTF-8 sequence. */
function utf8Start(b: Uint8Array): number {
  let i = 0;
  while (i < b.byteLength && i < 3 && (b[i] & 0xc0) === 0x80) i++;
  return i;
}
